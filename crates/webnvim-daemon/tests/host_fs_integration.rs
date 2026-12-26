#![deny(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::net::SocketAddr;
use std::path::PathBuf;

use base64::Engine as _;
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use webnvim_daemon::{AppState, DaemonConfig, build_router};
use webnvim_protocol::{
    FS_CHMOD_ROUTE, FS_MKDIR_ROUTE, FS_MKNOD_ROUTE, FS_PREFETCH_ROUTE, FS_READ_ROUTE,
    FS_READDIR_ROUTE, FS_READLINK_ROUTE, FS_RENAME_ROUTE, FS_RMDIR_ROUTE, FS_STAT_ROUTE,
    FS_SYMLINK_ROUTE, FS_TRUNCATE_ROUTE, FS_UNLINK_ROUTE, FS_UTIME_ROUTE, FS_WRITE_ROUTE,
};
use webnvim_system::{HostFsPrefetchResult, PREFETCH_MAX_FILE_BYTES};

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

fn base_url(addr: SocketAddr) -> String {
    format!("http://{addr}")
}

#[tokio::test]
async fn api_fs_crud_binary_permissions_and_errno_mapping() {
    let srv = spawn_daemon(|cfg| {
        cfg.max_file_bytes = 4096;
    })
    .await;
    let client = reqwest::Client::new();
    let root = srv.canon_root.clone();

    // 1. mknod + chmod + stat
    let file_path = root.join("script.sh");
    let resp = client
        .post(format!("{}{FS_MKNOD_ROUTE}", base_url(srv.addr)))
        .json(&json!({ "path": file_path, "mode": 0o100644 }))
        .send()
        .await
        .unwrap_or_else(|e| panic!("mknod: {e}"));
    assert_eq!(resp.status(), reqwest::StatusCode::OK);
    assert_eq!(
        resp.headers()
            .get("cross-origin-opener-policy")
            .and_then(|v| v.to_str().ok()),
        Some("same-origin")
    );
    assert_eq!(
        resp.headers()
            .get("cross-origin-embedder-policy")
            .and_then(|v| v.to_str().ok()),
        Some("require-corp")
    );

    // Duplicate mknod -> EEXIST
    let dup = client
        .post(format!("{}{FS_MKNOD_ROUTE}", base_url(srv.addr)))
        .json(&json!({ "path": file_path, "mode": 0o100644 }))
        .send()
        .await
        .unwrap_or_else(|e| panic!("dup mknod: {e}"));
    assert_eq!(dup.status(), reqwest::StatusCode::CONFLICT);
    let dup_json: Value = dup.json().await.unwrap_or_else(|e| panic!("dup json: {e}"));
    assert_eq!(dup_json.get("errno").and_then(Value::as_str), Some("EEXIST"));

    let chmod_resp = client
        .post(format!("{}{FS_CHMOD_ROUTE}", base_url(srv.addr)))
        .json(&json!({ "path": file_path, "mode": 0o755 }))
        .send()
        .await
        .unwrap_or_else(|e| panic!("chmod: {e}"));
    assert_eq!(chmod_resp.status(), reqwest::StatusCode::OK);

    // 2. write binary payload without trailing newline -> preserves 0755 permissions
    let binary_payload: Vec<u8> = (0u8..=255u8).collect();
    let write_resp = client
        .put(format!("{}{FS_WRITE_ROUTE}", base_url(srv.addr)))
        .query(&[("path", file_path.to_string_lossy().as_ref())])
        .body(binary_payload.clone())
        .send()
        .await
        .unwrap_or_else(|e| panic!("write: {e}"));
    assert_eq!(write_resp.status(), reqwest::StatusCode::OK);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = std::fs::metadata(&file_path)
            .unwrap_or_else(|e| panic!("metadata: {e}"))
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(perms, 0o755);
    }

    // 3. read full + range
    let read_full = client
        .get(format!("{}{FS_READ_ROUTE}", base_url(srv.addr)))
        .query(&[
            ("path", file_path.to_string_lossy().as_ref()),
            ("offset", "0"),
            ("length", "512"),
        ])
        .send()
        .await
        .unwrap_or_else(|e| panic!("read full: {e}"));
    assert_eq!(read_full.status(), reqwest::StatusCode::OK);
    let got_bytes = read_full
        .bytes()
        .await
        .unwrap_or_else(|e| panic!("read bytes: {e}"));
    assert_eq!(got_bytes.as_ref(), binary_payload.as_slice());

    let read_slice = client
        .get(format!("{}{FS_READ_ROUTE}", base_url(srv.addr)))
        .query(&[
            ("path", file_path.to_string_lossy().as_ref()),
            ("offset", "10"),
            ("length", "5"),
        ])
        .send()
        .await
        .unwrap_or_else(|e| panic!("read slice: {e}"));
    assert_eq!(read_slice.status(), reqwest::StatusCode::OK);
    assert_eq!(
        read_slice
            .bytes()
            .await
            .unwrap_or_else(|e| panic!("slice bytes: {e}"))
            .as_ref(),
        &[10, 11, 12, 13, 14]
    );

    // 4. truncate + utime
    let trunc = client
        .post(format!("{}{FS_TRUNCATE_ROUTE}", base_url(srv.addr)))
        .json(&json!({ "path": file_path, "size": 16 }))
        .send()
        .await
        .unwrap_or_else(|e| panic!("truncate: {e}"));
    assert_eq!(trunc.status(), reqwest::StatusCode::OK);
    assert_eq!(
        std::fs::metadata(&file_path)
            .unwrap_or_else(|e| panic!("meta after truncate: {e}"))
            .len(),
        16
    );

    let utime = client
        .post(format!("{}{FS_UTIME_ROUTE}", base_url(srv.addr)))
        .json(&json!({
            "path": file_path,
            "atime_ms": 1_700_000_000_000_i64,
            "mtime_ms": 1_700_000_123_000_i64,
        }))
        .send()
        .await
        .unwrap_or_else(|e| panic!("utime: {e}"));
    assert_eq!(utime.status(), reqwest::StatusCode::OK);
    let stat_after_utime: Value = client
        .get(format!("{}{FS_STAT_ROUTE}", base_url(srv.addr)))
        .query(&[
            ("path", file_path.to_string_lossy().as_ref()),
            ("follow", "1"),
        ])
        .send()
        .await
        .unwrap_or_else(|e| panic!("stat after utime: {e}"))
        .json()
        .await
        .unwrap_or_else(|e| panic!("stat json: {e}"));
    assert_eq!(
        stat_after_utime.get("mtime_ms").and_then(Value::as_i64),
        Some(1_700_000_123_000)
    );

    // 5. mkdir + readdir + rmdir (ENOTEMPTY vs empty)
    let sub_dir = root.join("sub");
    let mk = client
        .post(format!("{}{FS_MKDIR_ROUTE}", base_url(srv.addr)))
        .json(&json!({ "path": sub_dir, "mode": 0o755 }))
        .send()
        .await
        .unwrap_or_else(|e| panic!("mkdir: {e}"));
    assert_eq!(mk.status(), reqwest::StatusCode::OK);

    let kept = sub_dir.join("kept.txt");
    std::fs::write(&kept, "keep").unwrap_or_else(|e| panic!("write kept: {e}"));
    let refused = client
        .post(format!("{}{FS_RENAME_ROUTE}", base_url(srv.addr)))
        .json(&json!({ "old_path": file_path, "new_path": kept, "no_replace": true }))
        .send()
        .await
        .unwrap_or_else(|e| panic!("rename onto kept: {e}"));
    assert_eq!(refused.status(), reqwest::StatusCode::CONFLICT);
    let refused_json: Value = refused
        .json()
        .await
        .unwrap_or_else(|e| panic!("refused json: {e}"));
    assert_eq!(
        refused_json.get("errno").and_then(Value::as_str),
        Some("EEXIST")
    );
    std::fs::remove_file(&kept).unwrap_or_else(|e| panic!("remove kept: {e}"));

    let renamed = sub_dir.join("moved.sh");
    let ren = client
        .post(format!("{}{FS_RENAME_ROUTE}", base_url(srv.addr)))
        .json(&json!({ "old_path": file_path, "new_path": renamed }))
        .send()
        .await
        .unwrap_or_else(|e| panic!("rename: {e}"));
    assert_eq!(ren.status(), reqwest::StatusCode::OK);

    let readdir_resp: Value = client
        .get(format!("{}{FS_READDIR_ROUTE}", base_url(srv.addr)))
        .query(&[("path", sub_dir.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap_or_else(|e| panic!("readdir: {e}"))
        .json()
        .await
        .unwrap_or_else(|e| panic!("readdir json: {e}"));
    let entries = readdir_resp
        .get("entries")
        .and_then(Value::as_array)
        .unwrap_or_else(|| panic!("entries array"));
    assert_eq!(entries.len(), 1);
    assert_eq!(
        entries.first().and_then(|e| e.get("name")).and_then(Value::as_str),
        Some("moved.sh")
    );

    // Non-empty rmdir -> ENOTEMPTY
    let rmdir_nonempty = client
        .delete(format!("{}{FS_RMDIR_ROUTE}", base_url(srv.addr)))
        .query(&[("path", sub_dir.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap_or_else(|e| panic!("rmdir nonempty: {e}"));
    assert_eq!(rmdir_nonempty.status(), reqwest::StatusCode::CONFLICT);
    let rmdir_json: Value = rmdir_nonempty
        .json()
        .await
        .unwrap_or_else(|e| panic!("rmdir json: {e}"));
    assert_eq!(
        rmdir_json.get("errno").and_then(Value::as_str),
        Some("ENOTEMPTY")
    );

    // 6. symlink + stat follow=0|1 + readlink + unlink
    let link_path = root.join("sym.sh");
    let sym = client
        .post(format!("{}{FS_SYMLINK_ROUTE}", base_url(srv.addr)))
        .json(&json!({ "target": "sub/moved.sh", "link_path": link_path }))
        .send()
        .await
        .unwrap_or_else(|e| panic!("symlink: {e}"));
    assert_eq!(sym.status(), reqwest::StatusCode::OK);

    let lstat_json: Value = client
        .get(format!("{}{FS_STAT_ROUTE}", base_url(srv.addr)))
        .query(&[("path", link_path.to_string_lossy().as_ref()), ("follow", "0")])
        .send()
        .await
        .unwrap_or_else(|e| panic!("lstat: {e}"))
        .json()
        .await
        .unwrap_or_else(|e| panic!("lstat json: {e}"));
    assert_eq!(
        lstat_json.get("mode").and_then(Value::as_u64).unwrap_or(0) & 0o170000,
        0o120000
    );

    let stat_follow: Value = client
        .get(format!("{}{FS_STAT_ROUTE}", base_url(srv.addr)))
        .query(&[("path", link_path.to_string_lossy().as_ref()), ("follow", "1")])
        .send()
        .await
        .unwrap_or_else(|e| panic!("stat follow: {e}"))
        .json()
        .await
        .unwrap_or_else(|e| panic!("stat follow json: {e}"));
    assert_eq!(
        stat_follow.get("mode").and_then(Value::as_u64).unwrap_or(0) & 0o170000,
        0o100000
    );

    let readlink_json: Value = client
        .get(format!("{}{FS_READLINK_ROUTE}", base_url(srv.addr)))
        .query(&[("path", link_path.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap_or_else(|e| panic!("readlink: {e}"))
        .json()
        .await
        .unwrap_or_else(|e| panic!("readlink json: {e}"));
    assert_eq!(
        readlink_json.get("target").and_then(Value::as_str),
        Some("sub/moved.sh")
    );

    // Unlink symlink does NOT delete target; ENOENT/EISDIR/ENOTDIR checks
    let unlink_sym = client
        .delete(format!("{}{FS_UNLINK_ROUTE}", base_url(srv.addr)))
        .query(&[("path", link_path.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap_or_else(|e| panic!("unlink sym: {e}"));
    assert_eq!(unlink_sym.status(), reqwest::StatusCode::OK);
    assert!(renamed.exists(), "unlinking symlink must preserve target");

    let unlink_dir = client
        .delete(format!("{}{FS_UNLINK_ROUTE}", base_url(srv.addr)))
        .query(&[("path", sub_dir.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap_or_else(|e| panic!("unlink dir: {e}"));
    assert_eq!(unlink_dir.status(), reqwest::StatusCode::BAD_REQUEST);
    let unlink_dir_json: Value = unlink_dir
        .json()
        .await
        .unwrap_or_else(|e| panic!("unlink dir json: {e}"));
    assert_eq!(
        unlink_dir_json.get("errno").and_then(Value::as_str),
        Some("EISDIR")
    );

    let not_dir = client
        .get(format!("{}{FS_READDIR_ROUTE}", base_url(srv.addr)))
        .query(&[("path", renamed.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap_or_else(|e| panic!("readdir on file: {e}"));
    assert_eq!(not_dir.status(), reqwest::StatusCode::BAD_REQUEST);
    let not_dir_json: Value = not_dir
        .json()
        .await
        .unwrap_or_else(|e| panic!("not_dir json: {e}"));
    assert_eq!(
        not_dir_json.get("errno").and_then(Value::as_str),
        Some("ENOTDIR")
    );

    let missing = client
        .get(format!("{}{FS_STAT_ROUTE}", base_url(srv.addr)))
        .query(&[("path", root.join("missing.txt").to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap_or_else(|e| panic!("stat missing: {e}"));
    assert_eq!(missing.status(), reqwest::StatusCode::NOT_FOUND);
    let missing_json: Value = missing
        .json()
        .await
        .unwrap_or_else(|e| panic!("missing json: {e}"));
    assert_eq!(
        missing_json.get("errno").and_then(Value::as_str),
        Some("ENOENT")
    );

    // Clean up file and dir
    let unlink_file = client
        .delete(format!("{}{FS_UNLINK_ROUTE}", base_url(srv.addr)))
        .query(&[("path", renamed.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap_or_else(|e| panic!("unlink file: {e}"));
    assert_eq!(unlink_file.status(), reqwest::StatusCode::OK);

    let rmdir_empty = client
        .delete(format!("{}{FS_RMDIR_ROUTE}", base_url(srv.addr)))
        .query(&[("path", sub_dir.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap_or_else(|e| panic!("rmdir empty: {e}"));
    assert_eq!(rmdir_empty.status(), reqwest::StatusCode::OK);
}

#[tokio::test]
async fn api_fs_write_never_truncates_on_aborted_oversize_or_readonly_failures() {
    let srv = spawn_daemon(|cfg| {
        cfg.max_file_bytes = 64;
    })
    .await;
    let client = reqwest::Client::new();
    let target = srv.canon_root.join("precious.txt");
    std::fs::write(&target, b"original intact content\n")
        .unwrap_or_else(|e| panic!("seed file: {e}"));

    // 1. Oversized write -> EFBIG, original intact
    let big = client
        .put(format!("{}{FS_WRITE_ROUTE}", base_url(srv.addr)))
        .query(&[("path", target.to_string_lossy().as_ref())])
        .body(vec![b'x'; 128])
        .send()
        .await
        .unwrap_or_else(|e| panic!("big write: {e}"));
    assert_eq!(big.status(), reqwest::StatusCode::PAYLOAD_TOO_LARGE);
    let big_json: Value = big.json().await.unwrap_or_else(|e| panic!("big json: {e}"));
    assert_eq!(big_json.get("errno").and_then(Value::as_str), Some("EFBIG"));
    assert_eq!(
        std::fs::read(&target).unwrap_or_else(|e| panic!("read after big: {e}")),
        b"original intact content\n"
    );

    // 2. Aborted raw TCP HTTP write mid-body -> original intact
    {
        let mut stream = tokio::net::TcpStream::connect(srv.addr)
            .await
            .unwrap_or_else(|e| panic!("tcp connect: {e}"));
        let req = format!(
            "PUT {FS_WRITE_ROUTE}?path={} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 32\r\n\r\npartial",
            target.to_string_lossy()
        );
        stream
            .write_all(req.as_bytes())
            .await
            .unwrap_or_else(|e| panic!("write partial: {e}"));
        stream
            .shutdown()
            .await
            .unwrap_or_else(|e| panic!("shutdown: {e}"));
        let mut buf = [0_u8; 256];
        let _ = stream.read(&mut buf).await;
    }
    assert_eq!(
        std::fs::read(&target).unwrap_or_else(|e| panic!("read after abort: {e}")),
        b"original intact content\n"
    );

    // 3. Read-only file (0444) -> EACCES, original intact
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o444))
            .unwrap_or_else(|e| panic!("chmod 444: {e}"));
        let ro_resp = client
            .put(format!("{}{FS_WRITE_ROUTE}", base_url(srv.addr)))
            .query(&[("path", target.to_string_lossy().as_ref())])
            .body("overwrite attempt\n")
            .send()
            .await
            .unwrap_or_else(|e| panic!("ro write: {e}"));
        assert_eq!(ro_resp.status(), reqwest::StatusCode::FORBIDDEN);
        let ro_json: Value = ro_resp.json().await.unwrap_or_else(|e| panic!("ro json: {e}"));
        assert_eq!(ro_json.get("errno").and_then(Value::as_str), Some("EACCES"));
        assert_eq!(
            std::fs::read(&target).unwrap_or_else(|e| panic!("read after ro: {e}")),
            b"original intact content\n"
        );
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o644))
            .unwrap_or_else(|e| panic!("restore 644: {e}"));
    }
}

#[tokio::test]
async fn api_fs_rejects_cross_origin_and_untrusted_hosts_while_allowing_native_and_same_host() {
    let srv = spawn_daemon(|cfg| {
        cfg.allowed_origins = vec![
            "https://webnvim.example".to_owned(),
            "http://localhost:4173".to_owned(),
        ];
    })
    .await;
    let client = reqwest::Client::new();
    let sample = srv.canon_root.join("note.txt");
    std::fs::write(&sample, b"hi\n").unwrap_or_else(|e| panic!("seed: {e}"));

    // Missing Origin (native client) -> allowed
    let native = client
        .get(format!("{}{FS_STAT_ROUTE}", base_url(srv.addr)))
        .query(&[("path", sample.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap_or_else(|e| panic!("native stat: {e}"));
    assert_eq!(native.status(), reqwest::StatusCode::OK);

    // Loopback Origin -> allowed only on the address in Host
    let port = srv.addr.port();
    let mut cases = vec![
        // Configured allowed_origins -> allowed
        ("https://webnvim.example".to_owned(), format!("127.0.0.1:{port}"), 200),
        ("http://localhost:4173".to_owned(), format!("127.0.0.1:{port}"), 200),
        ("http://127.0.0.1:5173".to_owned(), format!("127.0.0.1:{port}"), 403),
        ("https://localhost".to_owned(), "localhost".to_owned(), 200),
    ];
    for name in ["localhost", "127.0.0.1", "[::1]"] {
        let host = format!("{name}:{port}");
        cases.push((format!("http://{host}"), host.clone(), 200));
        // The OS never assigns port 1 to the test daemon.
        cases.push((format!("http://{name}:1"), host, 403));
    }
    for (origin, host, expected) in cases {
        let resp = client
            .get(format!("{}{FS_STAT_ROUTE}", base_url(srv.addr)))
            .header("Origin", &origin)
            .header("Host", &host)
            .query(&[("path", sample.to_string_lossy().as_ref())])
            .send()
            .await
            .unwrap_or_else(|e| panic!("stat origin={origin} host={host}: {e}"));
        assert_eq!(resp.status().as_u16(), expected, "origin={origin} host={host}");
    }

    // Evil Origin -> 403
    let evil = client
        .post(format!("{}{FS_MKDIR_ROUTE}", base_url(srv.addr)))
        .header("Origin", "https://evil.example")
        .json(&json!({ "path": srv.canon_root.join("evil_dir") }))
        .send()
        .await
        .unwrap_or_else(|e| panic!("evil origin: {e}"));
    assert_eq!(evil.status(), reqwest::StatusCode::FORBIDDEN);
    assert!(!srv.canon_root.join("evil_dir").exists());

    // Null Origin -> 403
    let null_orig = client
        .get(format!("{}{FS_READ_ROUTE}", base_url(srv.addr)))
        .header("Origin", "null")
        .query(&[("path", sample.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap_or_else(|e| panic!("null origin: {e}"));
    assert_eq!(null_orig.status(), reqwest::StatusCode::FORBIDDEN);

    // Sec-Fetch-Site: cross-site -> 403 (even without Origin)
    let cross_site = client
        .put(format!("{}{FS_WRITE_ROUTE}", base_url(srv.addr)))
        .header("Sec-Fetch-Site", "cross-site")
        .query(&[("path", sample.to_string_lossy().as_ref())])
        .body("pwned")
        .send()
        .await
        .unwrap_or_else(|e| panic!("cross-site: {e}"));
    assert_eq!(cross_site.status(), reqwest::StatusCode::FORBIDDEN);
    assert_eq!(
        std::fs::read(&sample).unwrap_or_else(|e| panic!("read sample: {e}")),
        b"hi\n"
    );

    // Untrusted Host -> 403
    let bad_host = client
        .get(format!("{}{FS_STAT_ROUTE}", base_url(srv.addr)))
        .header("Host", "evil.example:3000")
        .query(&[("path", sample.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap_or_else(|e| panic!("bad host: {e}"));
    assert_eq!(bad_host.status(), reqwest::StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn api_fs_read_rejects_no_cors_requests_from_other_local_ports() {
    let srv = spawn_daemon(|cfg| {
        cfg.allowed_origins = vec!["http://localhost:5173".to_owned()];
    })
    .await;
    let file = srv.canon_root.join("secret.js");
    std::fs::write(&file, "var secret = 1;").unwrap_or_else(|e| panic!("write secret.js: {e}"));

    let client = reqwest::Client::new();
    let configured = Some("http://localhost:5173");
    for (site, origin, expected) in [
        (Some("same-site"), None, 403),
        (Some("same-origin"), None, 200),
        (Some("none"), None, 200),
        (None, None, 200),
        (Some("same-site"), configured, 200),
    ] {
        let mut req = client
            .get(format!("{}{FS_READ_ROUTE}", base_url(srv.addr)))
            .query(&[("path", file.to_string_lossy())]);
        if let Some(site) = site {
            req = req.header("Sec-Fetch-Site", site);
        }
        if let Some(origin) = origin {
            req = req.header("Origin", origin);
        }
        let resp = req
            .send()
            .await
            .unwrap_or_else(|e| panic!("read site={site:?} origin={origin:?}: {e}"));
        assert_eq!(
            resp.status().as_u16(),
            expected,
            "site={site:?} origin={origin:?}"
        );
        if expected == 200 {
            assert_eq!(
                resp.headers()
                    .get("x-content-type-options")
                    .and_then(|v| v.to_str().ok()),
                Some("nosniff"),
                "site={site:?} origin={origin:?}"
            );
        }
    }
}

#[cfg(unix)]
#[tokio::test]
async fn api_fs_rename_and_symlink_preserve_nofollow_semantics_on_existing_symlinks() {
    use std::os::unix::fs::symlink;

    let srv = spawn_daemon(|_| {}).await;
    let client = reqwest::Client::new();
    let root = srv.canon_root.clone();

    // 1. Renaming onto a live symlink replaces the symlink entry and preserves target contents
    let src_live = root.join("src_live.txt");
    let target_file = root.join("target.txt");
    let live_link = root.join("live_link");
    std::fs::write(&src_live, b"new-content").unwrap_or_else(|e| panic!("write src_live: {e}"));
    std::fs::write(&target_file, b"original-target")
        .unwrap_or_else(|e| panic!("write target: {e}"));
    symlink(&target_file, &live_link).unwrap_or_else(|e| panic!("symlink live: {e}"));

    let rename_live = client
        .post(format!("{}{FS_RENAME_ROUTE}", base_url(srv.addr)))
        .json(&json!({ "old_path": src_live, "new_path": live_link }))
        .send()
        .await
        .unwrap_or_else(|e| panic!("rename live: {e}"));
    assert_eq!(rename_live.status(), reqwest::StatusCode::OK);
    let live_lmeta =
        std::fs::symlink_metadata(&live_link).unwrap_or_else(|e| panic!("lmeta live: {e}"));
    assert!(!live_lmeta.file_type().is_symlink());
    assert_eq!(
        std::fs::read(&live_link).unwrap_or_else(|e| panic!("read live_link: {e}")),
        b"new-content"
    );
    assert_eq!(
        std::fs::read(&target_file).unwrap_or_else(|e| panic!("read target_file: {e}")),
        b"original-target"
    );

    // 2. Renaming onto a dangling symlink succeeds (200 OK) and replaces the dangling symlink
    let src_dangling = root.join("src_dangling.txt");
    let dangling_link = root.join("dangling_link");
    std::fs::write(&src_dangling, b"dangling-replacement")
        .unwrap_or_else(|e| panic!("write src_dangling: {e}"));
    symlink("missing_target.txt", &dangling_link)
        .unwrap_or_else(|e| panic!("symlink dangling: {e}"));

    let rename_dangling = client
        .post(format!("{}{FS_RENAME_ROUTE}", base_url(srv.addr)))
        .json(&json!({ "old_path": src_dangling, "new_path": dangling_link }))
        .send()
        .await
        .unwrap_or_else(|e| panic!("rename dangling: {e}"));
    assert_eq!(rename_dangling.status(), reqwest::StatusCode::OK);
    let dangling_lmeta =
        std::fs::symlink_metadata(&dangling_link).unwrap_or_else(|e| panic!("lmeta dangling: {e}"));
    assert!(!dangling_lmeta.file_type().is_symlink());
    assert_eq!(
        std::fs::read(&dangling_link).unwrap_or_else(|e| panic!("read dangling_link: {e}")),
        b"dangling-replacement"
    );

    // 3. Creating a symlink at an existing live or dangling symlink returns 409 Conflict / EEXIST
    let existing_live_link = root.join("existing_live_link");
    symlink(&target_file, &existing_live_link)
        .unwrap_or_else(|e| panic!("symlink existing live: {e}"));
    let sym_over_live = client
        .post(format!("{}{FS_SYMLINK_ROUTE}", base_url(srv.addr)))
        .json(&json!({ "target": "target.txt", "link_path": existing_live_link }))
        .send()
        .await
        .unwrap_or_else(|e| panic!("symlink over live: {e}"));
    assert_eq!(sym_over_live.status(), reqwest::StatusCode::CONFLICT);
    let sym_over_live_json: Value = sym_over_live
        .json()
        .await
        .unwrap_or_else(|e| panic!("sym_over_live json: {e}"));
    assert_eq!(
        sym_over_live_json.get("errno").and_then(Value::as_str),
        Some("EEXIST")
    );

    let existing_dangling_link = root.join("existing_dangling_link");
    symlink("nowhere.txt", &existing_dangling_link)
        .unwrap_or_else(|e| panic!("symlink existing dangling: {e}"));
    let sym_over_dangling = client
        .post(format!("{}{FS_SYMLINK_ROUTE}", base_url(srv.addr)))
        .json(&json!({ "target": "target.txt", "link_path": existing_dangling_link }))
        .send()
        .await
        .unwrap_or_else(|e| panic!("symlink over dangling: {e}"));
    assert_eq!(sym_over_dangling.status(), reqwest::StatusCode::CONFLICT);
    let sym_over_dangling_json: Value = sym_over_dangling
        .json()
        .await
        .unwrap_or_else(|e| panic!("sym_over_dangling json: {e}"));
    assert_eq!(
        sym_over_dangling_json.get("errno").and_then(Value::as_str),
        Some("EEXIST")
    );
}

#[tokio::test]
async fn api_fs_serves_paths_outside_workspace_and_rejects_cross_origin() {
    let outside = TempDir::new().unwrap_or_else(|e| panic!("outside tempdir: {e}"));
    let file = outside.path().join("dep.lua");
    std::fs::write(&file, "return 42\n").unwrap_or_else(|e| panic!("write file: {e}"));
    let srv = spawn_daemon(|_| {}).await;
    let client = reqwest::Client::new();
    let read = || {
        client
            .get(format!("{}{FS_READ_ROUTE}", base_url(srv.addr)))
            .query(&[("path", file.to_string_lossy().as_ref())])
    };

    let ok = read().send().await.unwrap_or_else(|e| panic!("read: {e}"));
    assert_eq!(ok.status(), reqwest::StatusCode::OK);
    let bytes = ok.bytes().await.unwrap_or_else(|e| panic!("read bytes: {e}"));
    assert_eq!(bytes.as_ref(), b"return 42\n");

    for request in [
        read().header("Origin", "https://evil.example"),
        read().header("Sec-Fetch-Site", "cross-site"),
    ] {
        let resp = request.send().await.unwrap_or_else(|e| panic!("cross: {e}"));
        assert_eq!(resp.status(), reqwest::StatusCode::FORBIDDEN);
    }
}

#[tokio::test]
async fn api_fs_prefetch_walks_symlink_trees_skips_ignored_dirs_caps_sizes_and_guards_origin() {
    let srv = spawn_daemon(|cfg| {
        cfg.allowed_origins = vec!["https://webnvim.example".to_owned()];
    })
    .await;
    let client = reqwest::Client::new();
    let root = srv.canon_root.clone();

    // Build symlinked config tree:
    // <root>/.config/nvim -> ../dotfiles/nvim/.config/nvim
    let target_nvim = root.join("dotfiles/nvim/.config/nvim");
    let lua_dir = target_nvim.join("lua");
    let git_dir = target_nvim.join(".git/objects");
    let nm_dir = target_nvim.join("node_modules/pkg");
    std::fs::create_dir_all(&lua_dir).unwrap_or_else(|e| panic!("mkdir lua: {e}"));
    std::fs::create_dir_all(&git_dir).unwrap_or_else(|e| panic!("mkdir git: {e}"));
    std::fs::create_dir_all(&nm_dir).unwrap_or_else(|e| panic!("mkdir nm: {e}"));
    std::fs::create_dir_all(root.join(".config")).unwrap_or_else(|e| panic!("mkdir .config: {e}"));

    let init_lua = target_nvim.join("init.lua");
    let mod_lua = lua_dir.join("mod.lua");
    let big_blob = target_nvim.join("big.bin");
    let git_file = git_dir.join("pack.idx");
    let nm_file = nm_dir.join("index.js");

    std::fs::write(&init_lua, b"vim.g.prefetched = true\n")
        .unwrap_or_else(|e| panic!("write init.lua: {e}"));
    std::fs::write(&mod_lua, b"return { ok = true }\n")
        .unwrap_or_else(|e| panic!("write mod.lua: {e}"));
    let oversized_len = usize::try_from(PREFETCH_MAX_FILE_BYTES)
        .unwrap_or_else(|e| panic!("size fit: {e}"))
        + 1;
    std::fs::write(&big_blob, vec![0xAB; oversized_len])
        .unwrap_or_else(|e| panic!("write big.bin: {e}"));
    std::fs::write(&git_file, b"git-ignored").unwrap_or_else(|e| panic!("write git: {e}"));
    std::fs::write(&nm_file, b"nm-ignored").unwrap_or_else(|e| panic!("write nm: {e}"));

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("../dotfiles/nvim/.config/nvim", root.join(".config/nvim"))
            .unwrap_or_else(|e| panic!("symlink config: {e}"));
        // Self-referential symlink loop inside walked tree must not hang
        std::os::unix::fs::symlink(&target_nvim, lua_dir.join("loop_self"))
            .unwrap_or_else(|e| panic!("symlink loop: {e}"));
    }

    let missing_path = root.join(".local/share/nvim");

    let req_paths = vec![
        root.join(".config/nvim").to_string_lossy().into_owned(),
        missing_path.to_string_lossy().into_owned(),
    ];

    let resp = client
        .post(format!("{}{FS_PREFETCH_ROUTE}", base_url(srv.addr)))
        .json(&json!({ "paths": req_paths }))
        .send()
        .await
        .unwrap_or_else(|e| panic!("prefetch: {e}"));
    assert_eq!(resp.status(), reqwest::StatusCode::OK);
    let parsed: HostFsPrefetchResult = resp
        .json()
        .await
        .unwrap_or_else(|e| panic!("prefetch json: {e}"));

    // 1. Ancestors & symlinked config root populated
    let config_nvim_key = root.join(".config/nvim").to_string_lossy().into_owned();
    let target_nvim_key = target_nvim.to_string_lossy().into_owned();
    assert!(parsed.stats.contains_key(&root.to_string_lossy().into_owned()));
    assert!(parsed.stats.contains_key(&root.join(".config").to_string_lossy().into_owned()));
    assert!(parsed.stats.contains_key(&root.join("dotfiles/nvim/.config").to_string_lossy().into_owned()));
    assert!(parsed.stats.contains_key(&target_nvim_key));
    #[cfg(unix)]
    {
        assert!(parsed.lstats.contains_key(&config_nvim_key));
        assert_eq!(
            parsed.symlinks.get(&config_nvim_key).map(String::as_str),
            Some("../dotfiles/nvim/.config/nvim")
        );
        assert!(parsed.stats.contains_key(&config_nvim_key));
    }

    // 2. Dirs and small regular files populated; oversized file has stat/dir entry but no content
    assert!(parsed.dirs.contains_key(&target_nvim_key));
    assert!(parsed.dirs.contains_key(&lua_dir.to_string_lossy().into_owned()));
    let init_b64 = parsed
        .files
        .get(&init_lua.to_string_lossy().into_owned())
        .unwrap_or_else(|| panic!("init.lua missing from prefetch files"));
    let decoded_init = base64::engine::general_purpose::STANDARD
        .decode(init_b64)
        .unwrap_or_else(|e| panic!("decode init.lua: {e}"));
    assert_eq!(decoded_init, b"vim.g.prefetched = true\n");

    let mod_b64 = parsed
        .files
        .get(&mod_lua.to_string_lossy().into_owned())
        .unwrap_or_else(|| panic!("mod.lua missing from prefetch files"));
    let decoded_mod = base64::engine::general_purpose::STANDARD
        .decode(mod_b64)
        .unwrap_or_else(|e| panic!("decode mod.lua: {e}"));
    assert_eq!(decoded_mod, b"return { ok = true }\n");

    let big_key = big_blob.to_string_lossy().into_owned();
    assert!(parsed.stats.contains_key(&big_key));
    assert!(!parsed.files.contains_key(&big_key));

    // 3. .git and node_modules subtrees are skipped
    assert!(!parsed.dirs.contains_key(&target_nvim.join(".git").to_string_lossy().into_owned()));
    assert!(!parsed.dirs.contains_key(&target_nvim.join("node_modules").to_string_lossy().into_owned()));
    assert!(!parsed.files.contains_key(&git_file.to_string_lossy().into_owned()));
    assert!(!parsed.files.contains_key(&nm_file.to_string_lossy().into_owned()));
    assert!(!parsed.stats.contains_key(&git_file.to_string_lossy().into_owned()));
    assert!(!parsed.stats.contains_key(&nm_file.to_string_lossy().into_owned()));

    // 4. Missing paths reported
    let missing_key = missing_path.to_string_lossy().into_owned();
    assert_eq!(parsed.missing, vec![missing_key]);

    // 5. Gzip compression negotiated when Accept-Encoding: gzip is sent
    let gz_resp = client
        .post(format!("{}{FS_PREFETCH_ROUTE}", base_url(srv.addr)))
        .header(reqwest::header::ACCEPT_ENCODING, "gzip")
        .json(&json!({ "paths": req_paths }))
        .send()
        .await
        .unwrap_or_else(|e| panic!("prefetch gzip: {e}"));
    assert_eq!(gz_resp.status(), reqwest::StatusCode::OK);
    assert_eq!(
        gz_resp
            .headers()
            .get(reqwest::header::CONTENT_ENCODING)
            .and_then(|v| v.to_str().ok()),
        Some("gzip")
    );

    // 6. Cross-origin / Sec-Fetch-Site: cross-site rejected with 403
    let evil_origin = client
        .post(format!("{}{FS_PREFETCH_ROUTE}", base_url(srv.addr)))
        .header("Origin", "https://evil.example")
        .json(&json!({ "paths": req_paths }))
        .send()
        .await
        .unwrap_or_else(|e| panic!("evil origin prefetch: {e}"));
    assert_eq!(evil_origin.status(), reqwest::StatusCode::FORBIDDEN);

    let cross_site = client
        .post(format!("{}{FS_PREFETCH_ROUTE}", base_url(srv.addr)))
        .header("Sec-Fetch-Site", "cross-site")
        .json(&json!({ "paths": req_paths }))
        .send()
        .await
        .unwrap_or_else(|e| panic!("cross-site prefetch: {e}"));
    assert_eq!(cross_site.status(), reqwest::StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn api_fs_write_append_preserves_interleaved_host_appends_and_enforces_limits() {
    use std::io::Write as _;

    let srv = spawn_daemon(|cfg| {
        cfg.max_file_bytes = 64;
    })
    .await;
    let client = reqwest::Client::new();
    let target = srv.canon_root.join("app.log");
    std::fs::write(&target, b"host-0\n").unwrap_or_else(|e| panic!("seed log: {e}"));

    // 1. Append first chunk via PUT /api/fs/write?append=1
    let r1 = client
        .put(format!("{}{FS_WRITE_ROUTE}", base_url(srv.addr)))
        .query(&[
            ("path", target.to_string_lossy().as_ref()),
            ("append", "1"),
        ])
        .body("client-1\n")
        .send()
        .await
        .unwrap_or_else(|e| panic!("append 1: {e}"));
    assert_eq!(r1.status(), reqwest::StatusCode::OK);
    let r1_json: Value = r1.json().await.unwrap_or_else(|e| panic!("r1 json: {e}"));
    assert!(r1_json.get("mtime_ms").and_then(Value::as_i64).is_some());

    // 2. Host appends directly while client may hold an open append stream
    let mut host_f = std::fs::OpenOptions::new()
        .append(true)
        .open(&target)
        .unwrap_or_else(|e| panic!("open host append: {e}"));
    host_f
        .write_all(b"host-1\n")
        .unwrap_or_else(|e| panic!("host append: {e}"));
    drop(host_f);

    // 3. Client appends second chunk; host-0 and host-1 must survive
    let r2 = client
        .put(format!("{}{FS_WRITE_ROUTE}", base_url(srv.addr)))
        .query(&[
            ("path", target.to_string_lossy().as_ref()),
            ("append", "1"),
        ])
        .body("client-2\n")
        .send()
        .await
        .unwrap_or_else(|e| panic!("append 2: {e}"));
    assert_eq!(r2.status(), reqwest::StatusCode::OK);

    assert_eq!(
        std::fs::read(&target).unwrap_or_else(|e| panic!("read log: {e}")),
        b"host-0\nclient-1\nhost-1\nclient-2\n"
    );

    // 4. Appending to a missing file creates it
    let created_log = srv.canon_root.join("created.log");
    let rc = client
        .put(format!("{}{FS_WRITE_ROUTE}", base_url(srv.addr)))
        .query(&[
            ("path", created_log.to_string_lossy().as_ref()),
            ("append", "1"),
        ])
        .body("first\n")
        .send()
        .await
        .unwrap_or_else(|e| panic!("append create: {e}"));
    assert_eq!(rc.status(), reqwest::StatusCode::OK);
    assert_eq!(
        std::fs::read(&created_log).unwrap_or_else(|e| panic!("read created: {e}")),
        b"first\n"
    );

    // 5. EFBIG when payload_len > max_file_bytes preserves file intact
    let big_resp = client
        .put(format!("{}{FS_WRITE_ROUTE}", base_url(srv.addr)))
        .query(&[
            ("path", target.to_string_lossy().as_ref()),
            ("append", "1"),
        ])
        .body(vec![b'z'; 65])
        .send()
        .await
        .unwrap_or_else(|e| panic!("append efbig: {e}"));
    assert_eq!(big_resp.status(), reqwest::StatusCode::PAYLOAD_TOO_LARGE);
    let big_json: Value = big_resp
        .json()
        .await
        .unwrap_or_else(|e| panic!("big json: {e}"));
    assert_eq!(big_json.get("errno").and_then(Value::as_str), Some("EFBIG"));
    assert_eq!(
        std::fs::read(&target).unwrap_or_else(|e| panic!("read after efbig: {e}")),
        b"host-0\nclient-1\nhost-1\nclient-2\n"
    );

    // 6. Directory target -> EISDIR
    let sub = srv.canon_root.join("adir");
    std::fs::create_dir(&sub).unwrap_or_else(|e| panic!("mkdir: {e}"));
    let dir_resp = client
        .put(format!("{}{FS_WRITE_ROUTE}", base_url(srv.addr)))
        .query(&[("path", sub.to_string_lossy().as_ref()), ("append", "1")])
        .body("x")
        .send()
        .await
        .unwrap_or_else(|e| panic!("append dir: {e}"));
    assert_eq!(dir_resp.status(), reqwest::StatusCode::BAD_REQUEST);
    let dir_json: Value = dir_resp
        .json()
        .await
        .unwrap_or_else(|e| panic!("dir json: {e}"));
    assert_eq!(dir_json.get("errno").and_then(Value::as_str), Some("EISDIR"));

    // 7. Read-only file (0444) -> EACCES, intact
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o444))
            .unwrap_or_else(|e| panic!("chmod 444: {e}"));
        let ro_resp = client
            .put(format!("{}{FS_WRITE_ROUTE}", base_url(srv.addr)))
            .query(&[
                ("path", target.to_string_lossy().as_ref()),
                ("append", "1"),
            ])
            .body("ro-append\n")
            .send()
            .await
            .unwrap_or_else(|e| panic!("ro append: {e}"));
        assert_eq!(ro_resp.status(), reqwest::StatusCode::FORBIDDEN);
        let ro_json: Value = ro_resp
            .json()
            .await
            .unwrap_or_else(|e| panic!("ro json: {e}"));
        assert_eq!(ro_json.get("errno").and_then(Value::as_str), Some("EACCES"));
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o644))
            .unwrap_or_else(|e| panic!("restore 644: {e}"));
        assert_eq!(
            std::fs::read(&target).unwrap_or_else(|e| panic!("read after ro: {e}")),
            b"host-0\nclient-1\nhost-1\nclient-2\n"
        );
    }
}

#[tokio::test]
async fn api_fs_readdir_returns_metadata_and_read_routes_negotiate_gzip() {
    let srv = spawn_daemon(|_| {}).await;
    let outside = TempDir::new().unwrap_or_else(|e| panic!("outside tempdir: {e}"));
    let outside_secret = outside.path().join("secret.txt");
    std::fs::write(&outside_secret, b"top-secret").unwrap_or_else(|e| panic!("write secret: {e}"));

    let dir = srv.canon_root.join("listing");
    let subdir = dir.join("subdir");
    std::fs::create_dir_all(&subdir).unwrap_or_else(|e| panic!("mkdir subdir: {e}"));

    let file = dir.join("alpha.txt");
    let payload = "alpha-gzip-payload-".repeat(16);
    std::fs::write(&file, payload.as_bytes()).unwrap_or_else(|e| panic!("write alpha: {e}"));

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("alpha.txt", dir.join("link_in_root"))
            .unwrap_or_else(|e| panic!("symlink in root: {e}"));
        std::os::unix::fs::symlink("missing_target.txt", dir.join("link_dangling"))
            .unwrap_or_else(|e| panic!("symlink dangling: {e}"));
        std::os::unix::fs::symlink(&outside_secret, dir.join("link_outside"))
            .unwrap_or_else(|e| panic!("symlink escape: {e}"));
    }

    let client = reqwest::Client::new();

    // 1. GET /api/fs/readdir returns full stat + symlink metadata while preserving legacy fields
    let readdir_resp = client
        .get(format!("{}{FS_READDIR_ROUTE}", base_url(srv.addr)))
        .query(&[("path", dir.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap_or_else(|e| panic!("readdir: {e}"));
    assert_eq!(readdir_resp.status(), reqwest::StatusCode::OK);
    let readdir_json: Value = readdir_resp
        .json()
        .await
        .unwrap_or_else(|e| panic!("readdir json: {e}"));
    let entries = readdir_json
        .get("entries")
        .and_then(Value::as_array)
        .unwrap_or_else(|| panic!("missing entries array: {readdir_json}"));

    let find_entry = |name: &str| -> &Value {
        entries
            .iter()
            .find(|e| e.get("name").and_then(Value::as_str) == Some(name))
            .unwrap_or_else(|| panic!("missing entry {name} in {entries:?}"))
    };

    let alpha_entry = find_entry("alpha.txt");
    assert!(alpha_entry.get("mode").and_then(Value::as_u64).is_some());
    assert!(alpha_entry.get("rdev").and_then(Value::as_u64).is_some());
    let alpha_stat = alpha_entry
        .get("stat")
        .unwrap_or_else(|| panic!("alpha.txt missing stat: {alpha_entry}"));
    assert!(alpha_stat.get("mtime_ms").and_then(Value::as_i64).is_some());
    assert!(alpha_stat.get("nlink").and_then(Value::as_u64).is_some());
    assert!(alpha_entry.get("link_target").is_none());
    assert!(alpha_entry.get("target_stat").is_none());

    let subdir_entry = find_entry("subdir");
    assert!(subdir_entry.get("stat").is_some());
    assert!(subdir_entry.get("link_target").is_none());
    assert!(subdir_entry.get("target_stat").is_none());

    #[cfg(unix)]
    {
        let in_root_entry = find_entry("link_in_root");
        assert!(in_root_entry.get("stat").is_some());
        assert_eq!(
            in_root_entry.get("link_target").and_then(Value::as_str),
            Some("alpha.txt")
        );
        let target_stat = in_root_entry
            .get("target_stat")
            .unwrap_or_else(|| panic!("link_in_root missing target_stat: {in_root_entry}"));
        assert_eq!(
            target_stat.get("size").and_then(Value::as_u64),
            Some(u64::try_from(payload.len()).unwrap_or(0))
        );

        let dangling_entry = find_entry("link_dangling");
        assert!(dangling_entry.get("stat").is_some());
        assert_eq!(
            dangling_entry.get("link_target").and_then(Value::as_str),
            Some("missing_target.txt")
        );
        assert!(dangling_entry.get("target_stat").is_none());

        let outside_entry = find_entry("link_outside");
        assert!(outside_entry.get("stat").is_some());
        assert_eq!(
            outside_entry.get("link_target").and_then(Value::as_str),
            Some(outside_secret.to_string_lossy().as_ref())
        );
        assert!(outside_entry.get("target_stat").is_some());
    }

    // 2. POST /api/fs/prefetch omits optional per-entry stat/link_target/target_stat in dirs
    let prefetch_resp = client
        .post(format!("{}{FS_PREFETCH_ROUTE}", base_url(srv.addr)))
        .json(&json!({ "paths": [dir.to_string_lossy().as_ref()] }))
        .send()
        .await
        .unwrap_or_else(|e| panic!("prefetch: {e}"));
    assert_eq!(prefetch_resp.status(), reqwest::StatusCode::OK);
    let prefetch_json: Value = prefetch_resp
        .json()
        .await
        .unwrap_or_else(|e| panic!("prefetch json: {e}"));
    let prefetch_entries = prefetch_json
        .get("dirs")
        .and_then(|d| d.get(dir.to_string_lossy().as_ref()))
        .and_then(Value::as_array)
        .unwrap_or_else(|| panic!("missing prefetch dir entries: {prefetch_json}"));
    for entry in prefetch_entries {
        assert!(entry.get("stat").is_none(), "prefetch entry should omit stat: {entry}");
        assert!(
            entry.get("link_target").is_none(),
            "prefetch entry should omit link_target: {entry}"
        );
        assert!(
            entry.get("target_stat").is_none(),
            "prefetch entry should omit target_stat: {entry}"
        );
    }

    // 3. GET /api/fs/stat, /api/fs/readdir, /api/fs/read negotiate Content-Encoding: gzip
    let stat_gz = client
        .get(format!("{}{FS_STAT_ROUTE}", base_url(srv.addr)))
        .header(reqwest::header::ACCEPT_ENCODING, "gzip")
        .query(&[("path", file.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap_or_else(|e| panic!("stat gzip: {e}"));
    assert_eq!(stat_gz.status(), reqwest::StatusCode::OK);
    assert_eq!(
        stat_gz
            .headers()
            .get(reqwest::header::CONTENT_ENCODING)
            .and_then(|v| v.to_str().ok()),
        Some("gzip")
    );

    let readdir_gz = client
        .get(format!("{}{FS_READDIR_ROUTE}", base_url(srv.addr)))
        .header(reqwest::header::ACCEPT_ENCODING, "gzip")
        .query(&[("path", dir.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap_or_else(|e| panic!("readdir gzip: {e}"));
    assert_eq!(readdir_gz.status(), reqwest::StatusCode::OK);
    assert_eq!(
        readdir_gz
            .headers()
            .get(reqwest::header::CONTENT_ENCODING)
            .and_then(|v| v.to_str().ok()),
        Some("gzip")
    );

    let read_gz = client
        .get(format!("{}{FS_READ_ROUTE}", base_url(srv.addr)))
        .header(reqwest::header::ACCEPT_ENCODING, "gzip")
        .query(&[("path", file.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap_or_else(|e| panic!("read gzip: {e}"));
    assert_eq!(read_gz.status(), reqwest::StatusCode::OK);
    assert_eq!(
        read_gz
            .headers()
            .get(reqwest::header::CONTENT_ENCODING)
            .and_then(|v| v.to_str().ok()),
        Some("gzip")
    );
}

#[tokio::test]
async fn api_fs_stat_enoent_returns_capped_parent_listing() {
    let srv = spawn_daemon(|_| {}).await;
    let client = reqwest::Client::new();
    let stat = async |path: PathBuf| -> Value {
        let resp = client
            .get(format!("{}{FS_STAT_ROUTE}", base_url(srv.addr)))
            .query(&[("path", path.to_string_lossy().as_ref())])
            .send()
            .await
            .unwrap_or_else(|e| panic!("stat: {e}"));
        resp.json()
            .await
            .unwrap_or_else(|e| panic!("stat json: {e}"))
    };

    let dir = srv.canon_root.join("probe");
    std::fs::create_dir(&dir).unwrap_or_else(|e| panic!("mkdir: {e}"));
    std::fs::write(dir.join("here.lua"), b"x").unwrap_or_else(|e| panic!("write: {e}"));

    let body = stat(dir.join("gone.lua")).await;
    assert_eq!(body.get("errno"), Some(&json!("ENOENT")));
    let entries = body
        .get("parent_dir")
        .and_then(Value::as_array)
        .unwrap_or_else(|| panic!("no parent_dir: {body}"));
    assert_eq!(entries.len(), 1);
    assert_eq!(
        entries.first().and_then(|e| e.pointer("/name")),
        Some(&json!("here.lua"))
    );
    assert_eq!(
        entries.first().and_then(|e| e.pointer("/stat/size")),
        Some(&json!(1))
    );

    for i in 1..500 {
        std::fs::write(dir.join(format!("f{i}")), b"").unwrap_or_else(|e| panic!("write: {e}"));
    }
    let body = stat(dir.join("gone.lua")).await;
    let listed = body.get("parent_dir").and_then(Value::as_array);
    assert_eq!(listed.map(Vec::len), Some(500));
    std::fs::write(dir.join("one_more"), b"").unwrap_or_else(|e| panic!("write: {e}"));

    for path in [
        dir.join("gone.lua"),
        dir.join("no_dir").join("gone.lua"),
    ] {
        let body = stat(path.clone()).await;
        assert!(body.get("errno").is_some(), "{path:?}: {body}");
        assert!(body.get("parent_dir").is_none(), "{path:?}: {body}");
    }
}

#[tokio::test]
async fn api_fs_write_expect_mtime_ms_conflict_and_append() {
    let srv = spawn_daemon(|_| {}).await;
    let client = reqwest::Client::new();
    let file = srv.canon_root.join("mobile.md");
    let backup = srv.canon_root.join("mobile.md~");
    let write_url = format!("{}{FS_WRITE_ROUTE}", base_url(srv.addr));

    // Write without expect_mtime_ms creates the file normally.
    let created: Value = client
        .put(&write_url)
        .query(&[("path", file.to_string_lossy().as_ref())])
        .body("hello")
        .send()
        .await
        .unwrap_or_else(|e| panic!("create: {e}"))
        .json()
        .await
        .unwrap_or_else(|e| panic!("create json: {e}"));
    let initial_mtime = created
        .get("mtime_ms")
        .and_then(Value::as_i64)
        .unwrap_or_else(|| panic!("missing mtime_ms: {created}"));

    // Matching expect_mtime_ms succeeds and returns mtime_ms.
    let ok_resp = client
        .put(&write_url)
        .query(&[
            ("path", file.to_string_lossy().into_owned()),
            ("expect_mtime_ms", initial_mtime.to_string()),
        ])
        .body("updated")
        .send()
        .await
        .unwrap_or_else(|e| panic!("update: {e}"));
    assert_eq!(ok_resp.status(), reqwest::StatusCode::OK);
    let updated: Value = ok_resp.json().await.unwrap_or_else(|e| panic!("json: {e}"));
    let updated_mtime = updated
        .get("mtime_ms")
        .and_then(Value::as_i64)
        .unwrap_or_else(|| panic!("missing mtime_ms: {updated}"));
    assert_eq!(std::fs::read_to_string(&file).ok().as_deref(), Some("updated"));

    // Mismatched expect_mtime_ms returns 409 ESTALE without modifying file or backup.
    let stale_resp = client
        .put(&write_url)
        .query(&[
            ("path", file.to_string_lossy().into_owned()),
            ("backup", backup.to_string_lossy().into_owned()),
            ("expect_mtime_ms", (updated_mtime - 1).to_string()),
        ])
        .body("stale")
        .send()
        .await
        .unwrap_or_else(|e| panic!("stale write: {e}"));
    assert_eq!(stale_resp.status(), reqwest::StatusCode::CONFLICT);
    let stale_json: Value = stale_resp
        .json()
        .await
        .unwrap_or_else(|e| panic!("stale json: {e}"));
    assert_eq!(stale_json.get("errno").and_then(Value::as_str), Some("ESTALE"));
    assert_eq!(std::fs::read_to_string(&file).ok().as_deref(), Some("updated"));
    assert!(!backup.exists());

    // append=1 with expect_mtime_ms returns 400 EINVAL.
    let append_resp = client
        .put(&write_url)
        .query(&[
            ("path", file.to_string_lossy().into_owned()),
            ("append", "1".to_owned()),
            ("expect_mtime_ms", updated_mtime.to_string()),
        ])
        .body("more")
        .send()
        .await
        .unwrap_or_else(|e| panic!("append write: {e}"));
    assert_eq!(append_resp.status(), reqwest::StatusCode::BAD_REQUEST);
    let append_json: Value = append_resp
        .json()
        .await
        .unwrap_or_else(|e| panic!("append json: {e}"));
    assert_eq!(append_json.get("errno").and_then(Value::as_str), Some("EINVAL"));
    assert_eq!(std::fs::read_to_string(&file).ok().as_deref(), Some("updated"));

    // Deleted file with expect_mtime_ms returns 409 ESTALE and does not recreate it.
    std::fs::remove_file(&file).unwrap_or_else(|e| panic!("remove: {e}"));
    let deleted_resp = client
        .put(&write_url)
        .query(&[
            ("path", file.to_string_lossy().into_owned()),
            ("expect_mtime_ms", updated_mtime.to_string()),
        ])
        .body("zombie")
        .send()
        .await
        .unwrap_or_else(|e| panic!("deleted write: {e}"));
    assert_eq!(deleted_resp.status(), reqwest::StatusCode::CONFLICT);
    let deleted_json: Value = deleted_resp
        .json()
        .await
        .unwrap_or_else(|e| panic!("deleted json: {e}"));
    assert_eq!(
        deleted_json.get("errno").and_then(Value::as_str),
        Some("ESTALE")
    );
    assert!(!file.exists());
}

#[tokio::test]
async fn mobile_routes_emit_no_cache_and_coop_coep() {
    let static_dir = TempDir::new().unwrap_or_else(|e| panic!("static tempdir: {e}"));
    let mobile_dir = static_dir.path().join("mobile");
    std::fs::create_dir_all(&mobile_dir).unwrap_or_else(|e| panic!("mkdir mobile: {e}"));
    std::fs::write(static_dir.path().join("index.html"), "<html>desktop</html>")
        .unwrap_or_else(|e| panic!("write index: {e}"));
    std::fs::write(mobile_dir.join("index.html"), "<html>mobile</html>")
        .unwrap_or_else(|e| panic!("write mobile index: {e}"));

    let static_path = static_dir.path().to_path_buf();
    let srv = spawn_daemon(|cfg| {
        cfg.static_dir = Some(static_path);
    })
    .await;

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap_or_else(|e| panic!("client: {e}"));

    for route in ["/mobile", "/mobile/", "/mobile/index.html"] {
        let resp = client
            .get(format!("{}{route}", base_url(srv.addr)))
            .send()
            .await
            .unwrap_or_else(|e| panic!("GET {route}: {e}"));
        let headers = resp.headers();
        assert_eq!(
            headers
                .get(reqwest::header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-cache"),
            "{route} Cache-Control"
        );
        assert_eq!(
            headers
                .get("cross-origin-opener-policy")
                .and_then(|v| v.to_str().ok()),
            Some("same-origin"),
            "{route} COOP"
        );
        assert_eq!(
            headers
                .get("cross-origin-embedder-policy")
                .and_then(|v| v.to_str().ok()),
            Some("require-corp"),
            "{route} COEP"
        );
        if route == "/mobile" {
            assert!(
                resp.status().is_success() || resp.status().is_redirection(),
                "{route} status: {}",
                resp.status()
            );
        } else {
            assert_eq!(resp.status(), reqwest::StatusCode::OK, "{route} status");
            let body = resp.text().await.unwrap_or_else(|e| panic!("body: {e}"));
            assert!(body.contains("mobile"), "{route} body: {body}");
        }
    }
}

#[tokio::test]
async fn revalidate_accepts_gzip_and_plain_json() {
    use flate2::Compression;
    use flate2::write::GzEncoder;
    use std::io::Write;

    let srv = spawn_daemon(|_| {}).await;
    let file = srv._workspace.path().join("check.txt");
    std::fs::write(&file, "v1\n").unwrap_or_else(|e| panic!("write v1: {e}"));

    let client = reqwest::Client::new();
    let stat: Value = client
        .get(format!("{}/api/fs/stat", base_url(srv.addr)))
        .query(&[("path", file.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap_or_else(|e| panic!("stat: {e}"))
        .json()
        .await
        .unwrap_or_else(|e| panic!("stat json: {e}"));

    std::fs::write(&file, "v2-longer\n").unwrap_or_else(|e| panic!("write v2: {e}"));

    let payload = serde_json::json!({
        "claims": [
            {
                "path": file.to_string_lossy(),
                "stat": stat,
            }
        ]
    });
    let raw_body = serde_json::to_vec(&payload).unwrap_or_else(|e| panic!("serialize: {e}"));

    // 1. Plain uncompressed JSON body
    let plain_resp = client
        .post(format!("{}/api/fs/revalidate", base_url(srv.addr)))
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(raw_body.clone())
        .send()
        .await
        .unwrap_or_else(|e| panic!("plain revalidate: {e}"));
    assert_eq!(plain_resp.status(), reqwest::StatusCode::OK);
    let plain_json: Value = plain_resp
        .json()
        .await
        .unwrap_or_else(|e| panic!("plain json: {e}"));
    let plain_changed = plain_json
        .get("changed")
        .and_then(Value::as_array)
        .unwrap_or_else(|| panic!("missing changed: {plain_json}"));
    assert_eq!(plain_changed.len(), 1);
    assert_eq!(
        plain_changed
            .first()
            .and_then(|entry| entry.get("path"))
            .and_then(Value::as_str),
        Some(file.to_string_lossy().as_ref())
    );

    // 2. Gzip-compressed JSON body
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(&raw_body)
        .unwrap_or_else(|e| panic!("gzip write: {e}"));
    let gz_body = encoder.finish().unwrap_or_else(|e| panic!("gzip finish: {e}"));

    let gz_resp = client
        .post(format!("{}/api/fs/revalidate", base_url(srv.addr)))
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header(reqwest::header::CONTENT_ENCODING, "gzip")
        .body(gz_body)
        .send()
        .await
        .unwrap_or_else(|e| panic!("gzip revalidate: {e}"));
    assert_eq!(gz_resp.status(), reqwest::StatusCode::OK);
    let gz_json: Value = gz_resp
        .json()
        .await
        .unwrap_or_else(|e| panic!("gzip json: {e}"));
    assert_eq!(gz_json, plain_json);
}
