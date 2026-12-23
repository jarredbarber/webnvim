#![deny(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use futures_util::{SinkExt, StreamExt};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::{self, Message};
use webnvim_daemon::{
    API_HEALTH_ROUTE, AppState, DEFAULT_MAX_FILE_BYTES, DaemonConfig, HEALTH_ROUTE, WS_ROUTE,
    build_router,
};
use webnvim_protocol::{
    ErrorCode, RequestId, SpawnExit, SpawnKill, SpawnSignal, SpawnStart, SpawnStdin,
    SystemRequest, SystemRequestEnvelope, SystemResponse, SystemResponseEnvelope, Uri,
};

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct TestServer {
    addr: SocketAddr,
    canon_root: PathBuf,
    _workspace: TempDir,
    _handle: tokio::task::JoinHandle<()>,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self._handle.abort();
    }
}

async fn spawn_daemon(config_fn: impl FnOnce(&mut DaemonConfig)) -> TestServer {
    let workspace = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
    let canon_root = std::fs::canonicalize(workspace.path())
        .unwrap_or_else(|e| panic!("canonicalize tempdir: {e}"));

    let mut cfg = DaemonConfig::new(workspace.path().to_path_buf());
    config_fn(&mut cfg);

    let state = AppState::new(cfg).unwrap_or_else(|e| panic!("app state: {e}"));
    let router = build_router(state);

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .unwrap_or_else(|e| panic!("bind 127.0.0.1:0: {e}"));
    let addr = listener
        .local_addr()
        .unwrap_or_else(|e| panic!("local_addr: {e}"));

    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    TestServer {
        addr,
        canon_root,
        _workspace: workspace,
        _handle: handle,
    }
}

fn file_uri(path: &Path) -> Uri {
    Uri::file(&path.to_string_lossy()).unwrap_or_else(|e| panic!("Uri::file({path:?}): {e}"))
}

fn assert_coop_coep_headers(headers: &reqwest::header::HeaderMap) {
    assert_eq!(
        headers
            .get("cross-origin-opener-policy")
            .and_then(|v| v.to_str().ok()),
        Some("same-origin"),
        "expected Cross-Origin-Opener-Policy: same-origin"
    );
    assert_eq!(
        headers
            .get("cross-origin-embedder-policy")
            .and_then(|v| v.to_str().ok()),
        Some("require-corp"),
        "expected Cross-Origin-Embedder-Policy: require-corp"
    );
}

async fn connect_ws_with_all_headers(
    addr: SocketAddr,
    origin: Option<&str>,
    host: Option<&str>,
    sec_fetch_site: Option<&str>,
) -> Result<WsStream, u16> {
    let url = format!("ws://{addr}{WS_ROUTE}");
    let mut req = url
        .into_client_request()
        .unwrap_or_else(|e| panic!("client request: {e}"));
    if let Some(orig) = origin {
        let val = orig
            .parse()
            .unwrap_or_else(|e| panic!("header value {orig}: {e}"));
        req.headers_mut().insert("Origin", val);
    }
    if let Some(host_val) = host {
        let val = host_val
            .parse()
            .unwrap_or_else(|e| panic!("host header value {host_val}: {e}"));
        req.headers_mut().insert("Host", val);
    }
    if let Some(sfs) = sec_fetch_site {
        let val = sfs
            .parse()
            .unwrap_or_else(|e| panic!("sec-fetch-site header value {sfs}: {e}"));
        req.headers_mut().insert("Sec-Fetch-Site", val);
    }

    match tokio_tungstenite::connect_async(req).await {
        Ok((stream, _resp)) => Ok(stream),
        Err(tungstenite::Error::Http(resp)) => Err(resp.status().as_u16()),
        Err(other) => panic!("unexpected ws connect error: {other}"),
    }
}

async fn connect_ws_with_headers(
    addr: SocketAddr,
    origin: Option<&str>,
    host: Option<&str>,
) -> Result<WsStream, u16> {
    connect_ws_with_all_headers(addr, origin, host, None).await
}

async fn connect_ws(addr: SocketAddr, origin: Option<&str>) -> Result<WsStream, u16> {
    connect_ws_with_headers(addr, origin, None).await
}

async fn rpc_call(ws: &mut WsStream, id: u64, request: SystemRequest) -> SystemResponse {
    let env = SystemRequestEnvelope::new(RequestId::Number(id), request);
    let text = serde_json::to_string(&env).unwrap_or_else(|e| panic!("serialize req: {e}"));
    ws.send(Message::Text(text.into()))
        .await
        .unwrap_or_else(|e| panic!("ws send: {e}"));

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let msg = tokio::time::timeout_at(deadline, ws.next())
            .await
            .unwrap_or_else(|_| panic!("timeout waiting for response id {id}"))
            .unwrap_or_else(|| panic!("ws stream ended"))
            .unwrap_or_else(|e| panic!("ws recv error: {e}"));

        if let Message::Text(txt) = msg {
            let resp_env: SystemResponseEnvelope = serde_json::from_str(&txt)
                .unwrap_or_else(|e| panic!("decode response {txt}: {e}"));
            if resp_env.id == Some(RequestId::Number(id)) {
                return resp_env.response;
            }
        }
    }
}

async fn recv_next_ws_envelope(ws: &mut WsStream, timeout: Duration) -> SystemResponseEnvelope {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let msg = tokio::time::timeout(remaining, ws.next())
            .await
            .unwrap_or_else(|_| panic!("timeout waiting for ws envelope"))
            .unwrap_or_else(|| panic!("ws stream ended"))
            .unwrap_or_else(|e| panic!("ws recv error: {e}"));
        if let Message::Text(txt) = msg {
            return serde_json::from_str(&txt)
                .unwrap_or_else(|e| panic!("decode response {txt}: {e}"));
        }
    }
}

#[cfg(unix)]
fn is_pid_alive(pid: u32) -> bool {
    std::process::Command::new("kill")
        .args(["-0", &pid.to_string()])
        .output()
        .is_ok_and(|out| out.status.success())
}

#[tokio::test]
async fn health_endpoint_returns_ok_and_workspace_metadata() {
    let srv = spawn_daemon(|_| {}).await;
    for route in [HEALTH_ROUTE, API_HEALTH_ROUTE] {
        let url = format!("http://{}{route}", srv.addr);
        let resp = reqwest::get(&url)
            .await
            .unwrap_or_else(|e| panic!("GET {route}: {e}"));
        assert_eq!(resp.status().as_u16(), 200);
        assert_coop_coep_headers(resp.headers());
        let body: serde_json::Value = resp
            .json()
            .await
            .unwrap_or_else(|e| panic!("health json: {e}"));
        assert_eq!(body.get("status").and_then(|v| v.as_str()), Some("ok"));
        assert_eq!(
            body.get("max_file_bytes").and_then(|v| v.as_u64()),
            Some(DEFAULT_MAX_FILE_BYTES)
        );
        assert_eq!(
            body.get("workspace_root").and_then(|v| v.as_str()),
            Some(srv.canon_root.to_string_lossy().as_ref())
        );
        assert!(
            body.get("home_dir").is_some_and(serde_json::Value::is_null),
            "default daemon health must leave home_dir null so tests stay isolated"
        );
    }

    let removed_cfg = reqwest::get(format!("http://{}/api/nvim-config", srv.addr))
        .await
        .unwrap_or_else(|e| panic!("GET /api/nvim-config: {e}"));
    assert_eq!(removed_cfg.status().as_u16(), 404);
}

#[tokio::test]
async fn ws_origin_guard_rejects_null_evil_and_other_loopback_ports_and_allows_same_host_and_configured() {
    let srv = spawn_daemon(|cfg| {
        cfg.allowed_origins = vec![
            "https://webnvim.jbarb.io".to_owned(),
            "http://localhost:4173".to_owned(),
        ];
    })
    .await;

    assert_eq!(connect_ws(srv.addr, Some("null")).await.err(), Some(403));
    assert_eq!(connect_ws(srv.addr, Some("NULL")).await.err(), Some(403));
    assert_eq!(
        connect_ws(srv.addr, Some("https://evil.example"))
            .await
            .err(),
        Some(403)
    );
    assert_eq!(
        connect_ws(srv.addr, Some("http://localhost.evil.com"))
            .await
            .err(),
        Some(403)
    );
    assert_eq!(
        connect_ws(srv.addr, Some("http://127.0.0.1.evil.com:3000"))
            .await
            .err(),
        Some(403)
    );

    for name in ["localhost", "127.0.0.1", "[::1]"] {
        let host = format!("{name}:{}", srv.addr.port());
        let same = format!("http://{host}");
        assert!(
            connect_ws_with_headers(srv.addr, Some(&same), Some(&host))
                .await
                .is_ok(),
            "{same}"
        );
        // The OS never assigns port 1 to the test daemon.
        let other_port = format!("http://{name}:1");
        assert_eq!(
            connect_ws_with_headers(srv.addr, Some(&other_port), Some(&host))
                .await
                .err(),
            Some(403),
            "{other_port}"
        );
    }
    assert_eq!(
        connect_ws(srv.addr, Some("http://localhost:5173"))
            .await
            .err(),
        Some(403)
    );
    assert!(
        connect_ws_with_headers(srv.addr, Some("https://localhost"), Some("localhost"))
            .await
            .is_ok()
    );
    assert!(connect_ws(srv.addr, Some("http://localhost:4173")).await.is_ok());
    assert!(
        connect_ws(srv.addr, Some("https://webnvim.jbarb.io"))
            .await
            .is_ok()
    );
    assert!(connect_ws(srv.addr, None).await.is_ok());
}

#[tokio::test]
async fn host_guard_rejects_unknown_domains_on_every_route() {
    let srv = spawn_daemon(|cfg| {
        cfg.allowed_origins = vec!["https://webnvim.example".to_owned()];
    })
    .await;
    let client = reqwest::Client::new();
    let status = |route: &'static str, host: &'static str, upgrade: bool| {
        let mut req = client
            .get(format!("http://{}{route}", srv.addr))
            .header("Host", host);
        if upgrade {
            req = req
                .header("Origin", format!("http://{host}"))
                .header("Connection", "Upgrade")
                .header("Upgrade", "websocket")
                .header("Sec-WebSocket-Version", "13")
                .header("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==");
        }
        async move {
            req.send()
                .await
                .unwrap_or_else(|e| panic!("GET {route}: {e}"))
                .status()
                .as_u16()
        }
    };

    for route in [HEALTH_ROUTE, API_HEALTH_ROUTE, "/api/fs/stat?path=.", "/"] {
        assert_eq!(status(route, "evil.example:3000", false).await, 403, "{route}");
    }
    assert_eq!(status(WS_ROUTE, "evil.example:3000", true).await, 403);
    assert_eq!(status(HEALTH_ROUTE, "webnvim.example", false).await, 200);
    assert_eq!(status(WS_ROUTE, "webnvim.example", true).await, 101);
}

#[tokio::test]
async fn static_dir_serving_returns_index_fallback_and_coop_coep_headers() {
    let static_tmp = TempDir::new().unwrap_or_else(|e| panic!("static tempdir: {e}"));
    let index_html = "<!doctype html><html><body>webnvim</body></html>";
    std::fs::write(static_tmp.path().join("index.html"), index_html)
        .unwrap_or_else(|e| panic!("write index.html: {e}"));
    std::fs::write(
        static_tmp.path().join("nvim-worker.js"),
        "/* worker */\n",
    )
    .unwrap_or_else(|e| panic!("write nvim-worker.js: {e}"));
    std::fs::create_dir_all(static_tmp.path().join("assets"))
        .unwrap_or_else(|e| panic!("mkdir assets: {e}"));
    std::fs::write(
        static_tmp.path().join("assets/app-deadbeef.js"),
        "console.log(1);\n",
    )
    .unwrap_or_else(|e| panic!("write assets js: {e}"));
    std::fs::create_dir_all(static_tmp.path().join("nvim-wasm"))
        .unwrap_or_else(|e| panic!("mkdir nvim-wasm: {e}"));
    std::fs::write(
        static_tmp.path().join("nvim-wasm/nvim.wasm"),
        b"\0asm",
    )
    .unwrap_or_else(|e| panic!("write nvim.wasm: {e}"));
    std::fs::write(
        static_tmp.path().join("manifest.webmanifest"),
        r#"{"name":"webnvim"}"#,
    )
    .unwrap_or_else(|e| panic!("write manifest.webmanifest: {e}"));

    let static_path = static_tmp.path().to_path_buf();
    let srv = spawn_daemon(|cfg| {
        cfg.static_dir = Some(static_path);
    })
    .await;

    let resp = reqwest::get(format!("http://{}/", srv.addr))
        .await
        .unwrap_or_else(|e| panic!("GET /: {e}"));
    assert_eq!(resp.status().as_u16(), 200);
    assert_coop_coep_headers(resp.headers());
    assert_eq!(
        resp.headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("no-cache")
    );
    let body = resp.text().await.unwrap_or_else(|e| panic!("text: {e}"));
    assert_eq!(body, index_html);

    let index_resp = reqwest::get(format!("http://{}/index.html", srv.addr))
        .await
        .unwrap_or_else(|e| panic!("GET /index.html: {e}"));
    assert_eq!(index_resp.status().as_u16(), 200);
    assert_coop_coep_headers(index_resp.headers());
    assert_eq!(
        index_resp
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("no-cache")
    );

    let worker_resp = reqwest::get(format!("http://{}/nvim-worker.js", srv.addr))
        .await
        .unwrap_or_else(|e| panic!("GET /nvim-worker.js: {e}"));
    assert_eq!(worker_resp.status().as_u16(), 200);
    assert_coop_coep_headers(worker_resp.headers());
    assert_eq!(
        worker_resp
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("no-cache")
    );

    let health_resp = reqwest::get(format!("http://{}{API_HEALTH_ROUTE}", srv.addr))
        .await
        .unwrap_or_else(|e| panic!("GET /api/health: {e}"));
    assert_eq!(health_resp.status().as_u16(), 200);
    assert_coop_coep_headers(health_resp.headers());
    assert_eq!(
        health_resp
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("no-cache")
    );

    let asset_resp = reqwest::get(format!("http://{}/assets/app-deadbeef.js", srv.addr))
        .await
        .unwrap_or_else(|e| panic!("GET /assets/app-deadbeef.js: {e}"));
    assert_eq!(asset_resp.status().as_u16(), 200);
    assert_coop_coep_headers(asset_resp.headers());
    assert_eq!(header(&asset_resp, "cache-control"), Some(IMMUTABLE));

    let wasm_resp = reqwest::get(format!("http://{}/nvim-wasm/nvim.wasm", srv.addr))
        .await
        .unwrap_or_else(|e| panic!("GET /nvim-wasm/nvim.wasm: {e}"));
    assert_eq!(wasm_resp.status().as_u16(), 200);
    assert_coop_coep_headers(wasm_resp.headers());
    assert!(wasm_resp.headers().get("cache-control").is_none());

    let fallback = reqwest::get(format!("http://{}/some/spa/route", srv.addr))
        .await
        .unwrap_or_else(|e| panic!("GET fallback: {e}"));
    assert_eq!(fallback.status().as_u16(), 200);
    assert_coop_coep_headers(fallback.headers());
    let fb_body = fallback
        .text()
        .await
        .unwrap_or_else(|e| panic!("fallback text: {e}"));
    assert_eq!(fb_body, index_html);

    let manifest = reqwest::get(format!("http://{}/manifest.webmanifest", srv.addr))
        .await
        .unwrap_or_else(|e| panic!("GET manifest: {e}"));
    assert_eq!(manifest.status().as_u16(), 200);
    assert_coop_coep_headers(manifest.headers());
}

const IMMUTABLE: &str = "public, max-age=31536000, immutable";

fn header<'a>(resp: &'a reqwest::Response, name: &str) -> Option<&'a str> {
    resp.headers().get(name).and_then(|v| v.to_str().ok())
}

/// The `.gz` files hold marker text, not gzip data, so a test can tell which file was sent.
#[tokio::test]
async fn static_assets_are_precompressed_and_cached_by_path() {
    let static_tmp = TempDir::new().unwrap_or_else(|e| panic!("static tempdir: {e}"));
    let root = static_tmp.path().to_path_buf();
    std::fs::create_dir_all(root.join("assets/nvim-wasm-abc"))
        .unwrap_or_else(|e| panic!("mkdir assets: {e}"));
    for (name, contents) in [
        ("index.html", "index"),
        ("index.html.gz", "index gz"),
        ("nvim-worker.js", "worker"),
        ("nvim-worker.js.gz", "worker gz"),
        ("assets/plain.js", "plain"),
        ("assets/nvim-wasm-abc/nvim.wasm", "wasm"),
        ("assets/nvim-wasm-abc/nvim.wasm.gz", "wasm gz"),
    ] {
        std::fs::write(root.join(name), contents).unwrap_or_else(|e| panic!("write {name}: {e}"));
    }
    let srv = spawn_daemon(|cfg| cfg.static_dir = Some(root)).await;
    let client = reqwest::Client::new();
    let get = async |path: &str, headers: &[(&str, &str)]| {
        let mut req = client.get(format!("http://{}{path}", srv.addr));
        for (name, value) in headers {
            req = req.header(*name, *value);
        }
        let resp = req.send().await.unwrap_or_else(|e| panic!("GET {path}: {e}"));
        assert_coop_coep_headers(resp.headers());
        resp
    };
    const GZIP: (&str, &str) = ("accept-encoding", "gzip");
    const WASM: &str = "/assets/nvim-wasm-abc/nvim.wasm";

    // (path, request headers, content-encoding, cache-control, body)
    for (path, headers, encoding, cache, body) in [
        (WASM, &[GZIP][..], Some("gzip"), IMMUTABLE, "wasm gz"),
        (WASM, &[], None, IMMUTABLE, "wasm"),
        ("/assets/plain.js", &[GZIP], None, IMMUTABLE, "plain"),
        ("/", &[GZIP], Some("gzip"), "no-cache", "index gz"),
        ("/", &[], None, "no-cache", "index"),
        ("/index.html", &[GZIP], Some("gzip"), "no-cache", "index gz"),
        ("/index.html", &[], None, "no-cache", "index"),
        ("/nvim-worker.js", &[GZIP], Some("gzip"), "no-cache", "worker gz"),
        ("/nvim-worker.js", &[], None, "no-cache", "worker"),
    ] {
        let resp = get(path, headers).await;
        let ctx = format!("{path} {headers:?}");
        assert_eq!(resp.status().as_u16(), 200, "{ctx}");
        assert_eq!(header(&resp, "content-encoding"), encoding, "{ctx}");
        assert_eq!(header(&resp, "cache-control"), Some(cache), "{ctx}");
        assert_eq!(header(&resp, "vary"), Some("accept-encoding"), "{ctx}");
        if path == WASM {
            assert_eq!(header(&resp, "content-type"), Some("application/wasm"), "{ctx}");
        }

        let modified = header(&resp, "last-modified")
            .unwrap_or_else(|| panic!("{ctx}: no Last-Modified"))
            .to_string();
        assert_eq!(resp.text().await.unwrap_or_else(|e| panic!("{ctx}: {e}")), body, "{ctx}");

        let conditional = [headers, &[("if-modified-since", modified.as_str())]].concat();
        let not_modified = get(path, &conditional).await;
        assert_eq!(not_modified.status().as_u16(), 304, "{ctx}");
        assert_eq!(header(&not_modified, "cache-control"), Some(cache), "{ctx}");
        assert_eq!(header(&not_modified, "vary"), Some("accept-encoding"), "{ctx}");
    }

    for (headers, encoding, body) in
        [(&[GZIP][..], Some("gzip"), "index gz"), (&[], None, "index")]
    {
        let resp = get("/some/spa/route", headers).await;
        assert_eq!(resp.status().as_u16(), 200);
        assert_eq!(header(&resp, "content-encoding"), encoding);
        assert_eq!(header(&resp, "vary"), Some("accept-encoding"));
        assert_eq!(resp.text().await.unwrap_or_else(|e| panic!("spa body: {e}")), body);
    }

    // A missing asset must not return `index.html`, which a browser could then keep for a year.
    for path in ["/assets/x.js", "/assets/nvim-wasm-abc", "/assets/"] {
        let resp = get(path, &[GZIP]).await;
        assert_eq!(resp.status().as_u16(), 404, "{path}");
        assert_eq!(header(&resp, "cache-control"), Some("no-cache"), "{path}");
        assert_eq!(resp.text().await.unwrap_or_else(|e| panic!("{path}: {e}")), "", "{path}");
    }

    let health = get(API_HEALTH_ROUTE, &[GZIP]).await;
    assert_eq!(header(&health, "cache-control"), Some("no-cache"));
    assert_eq!(header(&health, "vary"), None);
}

#[tokio::test]
async fn ws_origin_guard_normalizes_default_ports_against_host_header() {
    let srv = spawn_daemon(|cfg| {
        cfg.allowed_origins = vec!["https://editor.example:9999".to_owned()];
    })
    .await;

    assert!(
        connect_ws_with_headers(srv.addr, Some("https://editor.example"), Some("editor.example:443"))
            .await
            .is_ok()
    );
    assert!(
        connect_ws_with_headers(srv.addr, Some("https://editor.example:443"), Some("editor.example"))
            .await
            .is_ok()
    );
    assert!(
        connect_ws_with_headers(srv.addr, Some("http://editor.example"), Some("editor.example:80"))
            .await
            .is_ok()
    );
    assert!(
        connect_ws_with_headers(srv.addr, Some("http://editor.example:80"), Some("editor.example"))
            .await
            .is_ok()
    );
    assert_eq!(
        connect_ws_with_headers(srv.addr, Some("https://editor.example:80"), Some("editor.example"))
            .await
            .err(),
        Some(403)
    );
    assert_eq!(
        connect_ws_with_headers(srv.addr, Some("https://editor.example"), Some("editor.example:8443"))
            .await
            .err(),
        Some(403)
    );
}

#[tokio::test]
async fn ws_origin_guard_rejects_sec_fetch_site_cross_site() {
    let srv = spawn_daemon(|cfg| {
        cfg.allowed_origins = vec!["http://editor.lan:9999".to_owned()];
    })
    .await;

    assert_eq!(
        connect_ws_with_all_headers(srv.addr, None, None, Some("cross-site"))
            .await
            .err(),
        Some(403)
    );
    assert_eq!(
        connect_ws_with_all_headers(
            srv.addr,
            Some("http://localhost:5173"),
            Some("localhost:5173"),
            Some("cross-site"),
        )
        .await
        .err(),
        Some(403)
    );
    assert_eq!(
        connect_ws_with_all_headers(
            srv.addr,
            Some("http://editor.lan:3000"),
            Some("editor.lan:3000"),
            Some("CROSS-SITE"),
        )
        .await
        .err(),
        Some(403)
    );
    assert!(
        connect_ws_with_all_headers(
            srv.addr,
            Some("http://editor.lan:3000"),
            Some("editor.lan:3000"),
            Some("same-origin"),
        )
        .await
        .is_ok()
    );
    assert!(connect_ws_with_all_headers(srv.addr, None, None, None).await.is_ok());
}

#[tokio::test]
async fn spawn_multi_stdin_eof_and_byte_exact_non_utf8() {
    let srv = spawn_daemon(|_| {}).await;
    let mut ws = connect_ws(srv.addr, None)
        .await
        .unwrap_or_else(|code| panic!("ws connect failed: {code}"));

    let py_script = r#"
import sys
while True:
    hdr = sys.stdin.buffer.read(2)
    if not hdr:
        break
    n = int.from_bytes(hdr, "big")
    data = sys.stdin.buffer.read(n)
    sys.stdout.buffer.write(b"OUT:" + data)
    sys.stdout.buffer.flush()
    sys.stderr.buffer.write(b"ERR:" + data[::-1])
    sys.stderr.buffer.flush()
"#;

    match rpc_call(
        &mut ws,
        1,
        SystemRequest::SpawnStart(SpawnStart {
            stream_id: 501,
            command: "python3".to_owned(),
            args: vec!["-u".to_owned(), "-c".to_owned(), py_script.to_owned()],
            cwd: None,
            env: BTreeMap::new(),
            clear_env: false,
            timeout_ms: None,
            close_stdin: false,
            stdin_b64: None,
        }),
    )
    .await
    {
        SystemResponse::SpawnStarted { stream_id } => assert_eq!(stream_id, 501),
        other => panic!("expected SpawnStarted, got {other:?}"),
    }

    let chunk1: Vec<u8> = vec![0x00, 0x80, 0xff, 0xfe, 0x41, 0x0a];
    let mut frame1 = u16::try_from(chunk1.len())
        .unwrap_or(0)
        .to_be_bytes()
        .to_vec();
    frame1.extend_from_slice(&chunk1);

    match rpc_call(
        &mut ws,
        2,
        SystemRequest::SpawnStdin(SpawnStdin {
            stream_id: 501,
            data_b64: BASE64_STANDARD.encode(&frame1),
            eof: false,
        }),
    )
    .await
    {
        SystemResponse::SpawnStdinAck { stream_id } => assert_eq!(stream_id, 501),
        other => panic!("expected SpawnStdinAck, got {other:?}"),
    }

    let mut stdout_acc = Vec::new();
    let mut stderr_acc = Vec::new();
    let expected_out1: Vec<u8> = [b"OUT:".as_slice(), &chunk1].concat();
    let mut rev1 = chunk1.clone();
    rev1.reverse();
    let expected_err1: Vec<u8> = [b"ERR:".as_slice(), &rev1].concat();

    while stdout_acc.len() < expected_out1.len() || stderr_acc.len() < expected_err1.len() {
        let env = recv_next_ws_envelope(&mut ws, Duration::from_secs(5)).await;
        if let SystemResponse::SpawnOutput(out) = env.response {
            assert_eq!(out.stream_id, 501);
            let bytes = BASE64_STANDARD
                .decode(&out.data_b64)
                .unwrap_or_else(|e| panic!("base64 decode: {e}"));
            if out.is_stderr {
                stderr_acc.extend_from_slice(&bytes);
            } else {
                stdout_acc.extend_from_slice(&bytes);
            }
        }
    }
    assert_eq!(stdout_acc, expected_out1);
    assert_eq!(stderr_acc, expected_err1);

    let chunk2: Vec<u8> = vec![0xc3, 0x28, 0x00, 0x99];
    let mut frame2 = u16::try_from(chunk2.len())
        .unwrap_or(0)
        .to_be_bytes()
        .to_vec();
    frame2.extend_from_slice(&chunk2);

    match rpc_call(
        &mut ws,
        3,
        SystemRequest::SpawnStdin(SpawnStdin {
            stream_id: 501,
            data_b64: BASE64_STANDARD.encode(&frame2),
            eof: true,
        }),
    )
    .await
    {
        SystemResponse::SpawnStdinAck { stream_id } => assert_eq!(stream_id, 501),
        other => panic!("expected SpawnStdinAck 2, got {other:?}"),
    }

    let mut exit_ev: Option<SpawnExit> = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline && exit_ev.is_none() {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let env = recv_next_ws_envelope(&mut ws, remaining).await;
        match env.response {
            SystemResponse::SpawnOutput(out) if out.stream_id == 501 => {
                let bytes = BASE64_STANDARD
                    .decode(&out.data_b64)
                    .unwrap_or_else(|e| panic!("base64 decode: {e}"));
                if out.is_stderr {
                    stderr_acc.extend_from_slice(&bytes);
                } else {
                    stdout_acc.extend_from_slice(&bytes);
                }
            }
            SystemResponse::SpawnExit(exit) if exit.stream_id == 501 => {
                exit_ev = Some(exit);
            }
            _ => {}
        }
    }

    let expected_out_all: Vec<u8> = [expected_out1.as_slice(), b"OUT:", &chunk2].concat();
    let mut rev2 = chunk2.clone();
    rev2.reverse();
    let expected_err_all: Vec<u8> = [expected_err1.as_slice(), b"ERR:", &rev2].concat();
    assert_eq!(stdout_acc, expected_out_all);
    assert_eq!(stderr_acc, expected_err_all);
    assert_eq!(
        exit_ev,
        Some(SpawnExit {
            stream_id: 501,
            exit_code: Some(0),
            signal: None,
            timed_out: false,
        })
    );
}

fn cwd_spawn(stream_id: u64, cwd: &std::path::Path, script: &str) -> SystemRequest {
    SystemRequest::SpawnStart(SpawnStart {
        stream_id,
        command: "sh".to_owned(),
        args: vec!["-c".to_owned(), script.to_owned()],
        cwd: Some(file_uri(cwd)),
        env: BTreeMap::new(),
        clear_env: false,
        timeout_ms: None,
        close_stdin: true,
        stdin_b64: None,
    })
}

#[tokio::test]
async fn spawn_cwd_env_timeout_and_kill_signals() {
    let srv = spawn_daemon(|_| {}).await;
    let outside = TempDir::new().unwrap_or_else(|e| panic!("outside tempdir: {e}"));
    let sub = srv.canon_root.join("sub");
    std::fs::create_dir_all(&sub).unwrap_or_else(|e| panic!("mkdir sub: {e}"));
    let mut ws = connect_ws(srv.addr, None)
        .await
        .unwrap_or_else(|code| panic!("ws connect: {code}"));

    // Any existing directory is a valid cwd, also outside every root.
    let outside_dir =
        std::fs::canonicalize(outside.path()).unwrap_or_else(|e| panic!("canon outside: {e}"));
    let out_file = outside_dir.join("pwd.txt");
    match rpc_call(
        &mut ws,
        9,
        cwd_spawn(600, &outside_dir, "pwd > pwd.txt"),
    )
    .await
    {
        SystemResponse::SpawnStarted { stream_id } => assert_eq!(stream_id, 600),
        other => panic!("expected SpawnStarted outside the workspace, got {other:?}"),
    }
    loop {
        let env = recv_next_ws_envelope(&mut ws, Duration::from_secs(5)).await;
        if let SystemResponse::SpawnExit(exit) = env.response {
            assert_eq!((exit.stream_id, exit.exit_code), (600, Some(0)));
            break;
        }
    }
    let printed =
        std::fs::read_to_string(&out_file).unwrap_or_else(|e| panic!("read pwd.txt: {e}"));
    assert_eq!(printed.trim_end(), outside_dir.to_string_lossy());

    // A missing directory and a regular file are errors that name the path.
    let missing = outside_dir.join("missing");
    for (id, cwd, code) in [
        (7, &missing, ErrorCode::NotFound),
        (8, &out_file, ErrorCode::InvalidRequest),
    ] {
        match rpc_call(&mut ws, id, cwd_spawn(600 + id, cwd, "true")).await {
            SystemResponse::Error(err) => {
                assert_eq!(err.code, code);
                assert!(
                    err.message.contains(&*cwd.to_string_lossy()),
                    "message must name the cwd: {}",
                    err.message
                );
            }
            other => panic!("expected an error for {}, got {other:?}", cwd.display()),
        }
    }

    // 1. cwd + env + clear_env
    let mut env = BTreeMap::new();
    env.insert("WEBNVIM_TEST_VAR".to_owned(), "hello-env".to_owned());
    match rpc_call(
        &mut ws,
        10,
        SystemRequest::SpawnStart(SpawnStart {
            stream_id: 601,
            command: "sh".to_owned(),
            args: vec![
                "-c".to_owned(),
                "printf '%s|%s' \"$(pwd)\" \"$WEBNVIM_TEST_VAR\"".to_owned(),
            ],
            cwd: Some(file_uri(&sub)),
            env,
            clear_env: false,
            timeout_ms: None,
            close_stdin: true,
            stdin_b64: None,
        }),
    )
    .await
    {
        SystemResponse::SpawnStarted { stream_id } => assert_eq!(stream_id, 601),
        other => panic!("expected SpawnStarted, got {other:?}"),
    }

    let mut out601 = Vec::new();
    let mut exit601 = None;
    while exit601.is_none() {
        let ev = recv_next_ws_envelope(&mut ws, Duration::from_secs(5)).await;
        match ev.response {
            SystemResponse::SpawnOutput(o) if o.stream_id == 601 && !o.is_stderr => {
                out601.extend_from_slice(
                    &BASE64_STANDARD
                        .decode(&o.data_b64)
                        .unwrap_or_else(|e| panic!("b64: {e}")),
                );
            }
            SystemResponse::SpawnExit(e) if e.stream_id == 601 => exit601 = Some(e),
            _ => {}
        }
    }
    assert_eq!(
        String::from_utf8_lossy(&out601),
        format!("{}|hello-env", sub.display())
    );
    assert_eq!(exit601.as_ref().and_then(|e| e.exit_code), Some(0));

    // 2. timeout_ms triggers timed_out=true and signal=Some(15)
    match rpc_call(
        &mut ws,
        11,
        SystemRequest::SpawnStart(SpawnStart {
            stream_id: 602,
            command: "sleep".to_owned(),
            args: vec!["30".to_owned()],
            cwd: None,
            env: BTreeMap::new(),
            clear_env: false,
            timeout_ms: Some(120),
            close_stdin: true,
            stdin_b64: None,
        }),
    )
    .await
    {
        SystemResponse::SpawnStarted { stream_id } => assert_eq!(stream_id, 602),
        other => panic!("expected SpawnStarted, got {other:?}"),
    }
    let mut exit602 = None;
    while exit602.is_none() {
        let ev = recv_next_ws_envelope(&mut ws, Duration::from_secs(5)).await;
        if let SystemResponse::SpawnExit(e) = ev.response {
            if e.stream_id == 602 {
                exit602 = Some(e);
            }
        }
    }
    assert_eq!(
        exit602,
        Some(SpawnExit {
            stream_id: 602,
            exit_code: None,
            signal: Some(15),
            timed_out: true,
        })
    );

    // 3. Explicit SIGKILL via SpawnKill
    match rpc_call(
        &mut ws,
        12,
        SystemRequest::SpawnStart(SpawnStart {
            stream_id: 603,
            command: "sleep".to_owned(),
            args: vec!["30".to_owned()],
            cwd: None,
            env: BTreeMap::new(),
            clear_env: false,
            timeout_ms: None,
            close_stdin: true,
            stdin_b64: None,
        }),
    )
    .await
    {
        SystemResponse::SpawnStarted { stream_id } => assert_eq!(stream_id, 603),
        other => panic!("expected SpawnStarted, got {other:?}"),
    }
    match rpc_call(
        &mut ws,
        13,
        SystemRequest::SpawnKill(SpawnKill {
            stream_id: 603,
            signal: Some(SpawnSignal::Name("SIGKILL".to_owned())),
        }),
    )
    .await
    {
        SystemResponse::SpawnKillAck { stream_id } => assert_eq!(stream_id, 603),
        other => panic!("expected SpawnKillAck, got {other:?}"),
    }
    let mut exit603 = None;
    while exit603.is_none() {
        let ev = recv_next_ws_envelope(&mut ws, Duration::from_secs(5)).await;
        if let SystemResponse::SpawnExit(e) = ev.response {
            if e.stream_id == 603 {
                exit603 = Some(e);
            }
        }
    }
    assert_eq!(
        exit603,
        Some(SpawnExit {
            stream_id: 603,
            exit_code: None,
            signal: Some(9),
            timed_out: false,
        })
    );
}

#[cfg(unix)]
#[tokio::test]
async fn spawn_ws_disconnect_terminates_and_reaps_children() {
    let srv = spawn_daemon(|_| {}).await;
    let pid_file = srv.canon_root.join("spawn_disconnect.pid");

    let mut ws = connect_ws(srv.addr, None)
        .await
        .unwrap_or_else(|code| panic!("ws connect: {code}"));

    let script = format!("echo $$ > \"{}\"; exec sleep 30", pid_file.display());
    match rpc_call(
        &mut ws,
        1,
        SystemRequest::SpawnStart(SpawnStart {
            stream_id: 701,
            command: "sh".to_owned(),
            args: vec!["-c".to_owned(), script],
            cwd: None,
            env: BTreeMap::new(),
            clear_env: false,
            timeout_ms: None,
            close_stdin: true,
            stdin_b64: None,
        }),
    )
    .await
    {
        SystemResponse::SpawnStarted { stream_id } => assert_eq!(stream_id, 701),
        other => panic!("expected SpawnStarted, got {other:?}"),
    }

    let mut child_pid = None;
    for _ in 0..100 {
        if let Ok(raw) = std::fs::read_to_string(&pid_file) {
            if let Ok(pid) = raw.trim().parse::<u32>() {
                child_pid = Some(pid);
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let pid = child_pid.unwrap_or_else(|| panic!("child never wrote pid file"));

    let _ = ws.close(None).await;
    drop(ws);

    let mut alive = true;
    for _ in 0..100 {
        if !is_pid_alive(pid) {
            alive = false;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(!alive, "spawned child pid {pid} still alive after WS close");
}

#[tokio::test]
async fn daemon_optional_home_dir_mounts_extra_root_for_host_fs_while_preserving_isolation() {
    let home_tmp = TempDir::new().unwrap_or_else(|e| panic!("home tempdir: {e}"));
    let canon_home = std::fs::canonicalize(home_tmp.path())
        .unwrap_or_else(|e| panic!("canon home: {e}"));
    let outside_tmp = TempDir::new().unwrap_or_else(|e| panic!("outside tempdir: {e}"));
    let canon_outside = std::fs::canonicalize(outside_tmp.path())
        .unwrap_or_else(|e| panic!("canon outside: {e}"));

    std::fs::create_dir_all(canon_home.join(".config/nvim"))
        .unwrap_or_else(|e| panic!("mkdir home config: {e}"));
    std::fs::write(
        canon_home.join(".config/nvim/init.lua"),
        "vim.g.from_home = true\n",
    )
    .unwrap_or_else(|e| panic!("write init.lua: {e}"));
    std::fs::write(canon_outside.join("secret.txt"), "secret\n")
        .unwrap_or_else(|e| panic!("write outside: {e}"));

    let srv = spawn_daemon(|cfg| {
        cfg.home_dir = Some(canon_home.clone());
    })
    .await;

    let health: serde_json::Value = reqwest::get(format!("http://{}{API_HEALTH_ROUTE}", srv.addr))
        .await
        .unwrap_or_else(|e| panic!("GET health: {e}"))
        .json()
        .await
        .unwrap_or_else(|e| panic!("health json: {e}"));
    assert_eq!(
        health.get("home_dir").and_then(|v| v.as_str()),
        Some(canon_home.to_string_lossy().as_ref())
    );

    let home_init = canon_home.join(".config/nvim/init.lua");
    let stat_resp = reqwest::get(format!(
        "http://{}/api/fs/stat?path={}&follow=1",
        srv.addr,
        urlencoding_encode(&home_init.to_string_lossy())
    ))
    .await
    .unwrap_or_else(|e| panic!("GET /api/fs/stat home: {e}"));
    assert_eq!(stat_resp.status().as_u16(), 200);

    let outside_file = canon_outside.join("secret.txt");
    let outside_resp = reqwest::get(format!(
        "http://{}/api/fs/stat?path={}&follow=1",
        srv.addr,
        urlencoding_encode(&outside_file.to_string_lossy())
    ))
    .await
    .unwrap_or_else(|e| panic!("GET /api/fs/stat outside: {e}"));
    assert_eq!(outside_resp.status().as_u16(), 403);
}

fn urlencoding_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(byte as char);
            }
            _ => {
                out.push_str(&format!("%{byte:02X}"));
            }
        }
    }
    out
}
