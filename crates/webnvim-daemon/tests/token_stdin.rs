use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

use tokio_tungstenite::tungstenite::client::IntoClientRequest;

const TOKEN: &str = "0123456789abcdef";

fn daemon(dir: &std::path::Path) -> Child {
    Command::new(env!("CARGO_BIN_EXE_webnvim-daemon"))
        .args([
            "--port",
            "0",
            "--token-stdin",
            "--exit-on-stdin-eof",
            "--workspace",
        ])
        .arg(dir)
        .arg("--static-dir")
        .arg(dir)
        .env("RUST_LOG", "info")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap_or_else(|e| panic!("spawn: {e}"))
}

fn wait(daemon: &mut Child) -> ExitStatus {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(status) = daemon.try_wait().unwrap_or_else(|e| panic!("wait: {e}")) {
            return status;
        }
        if Instant::now() > deadline {
            let _ = daemon.kill();
            panic!("daemon still runs");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[tokio::test]
async fn every_route_requires_the_token_cookie() {
    let dir = tempfile::TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
    for file in [
        "index.html",
        "mobile/index.html",
        "manifest.webmanifest",
        "assets/a.js",
        "icons/a.png",
    ] {
        let path = dir.path().join(file);
        std::fs::create_dir_all(path.parent().unwrap_or_else(|| panic!("parent")))
            .unwrap_or_else(|e| panic!("mkdir: {e}"));
        std::fs::write(path, "x").unwrap_or_else(|e| panic!("write: {e}"));
    }
    let mut daemon = daemon(dir.path());
    let mut stdin = daemon.stdin.take().unwrap_or_else(|| panic!("stdin"));
    writeln!(stdin, "{TOKEN}").unwrap_or_else(|e| panic!("token: {e}"));
    let mut stdout = BufReader::new(daemon.stdout.take().unwrap_or_else(|| panic!("stdout")));
    let mut line = String::new();
    let mut log = String::new();
    while !line.contains("listening on http://") {
        line.clear();
        let read = stdout
            .read_line(&mut line)
            .unwrap_or_else(|e| panic!("read: {e}"));
        assert_ne!(read, 0, "daemon exited before it listened");
        log.push_str(&line);
    }
    assert!(!log.contains(TOKEN), "{log}");
    let address = line
        .split("http://")
        .nth(1)
        .unwrap_or_else(|| panic!("address: {line}"))
        .trim_matches(|c: char| !c.is_ascii_digit());

    let client = reqwest::Client::new();
    let written = dir.path().join("written");
    let file = dir.path().join("index.html");
    let stat = format!("/api/fs/stat?path={}", file.display());
    let write = format!("/api/fs/write?path={}&created=1", written.display());
    let routes = [
        "/",
        "/mobile/",
        "/mobile/index.html",
        "/assets/a.js",
        "/manifest.webmanifest",
        "/icons/a.png",
        "/missing",
        "/api/health",
        &stat,
    ];
    let right = format!("a=1; webnvim_token={TOKEN}; b=2");
    let wrong = [
        None,
        Some("webnvim_token=wrong".to_owned()),
        Some(format!("webnvim_token={TOKEN}0")),
        Some(format!("x_webnvim_token={TOKEN}")),
    ];
    for cookie in wrong.iter().chain([&Some(right)]) {
        let ok = cookie.as_deref().is_some_and(|c| c.starts_with("a=1"));
        let send = |mut request: reqwest::RequestBuilder| {
            if let Some(cookie) = cookie {
                request = request.header("cookie", cookie);
            }
            async { request.send().await.unwrap_or_else(|e| panic!("send: {e}")) }
        };
        for route in routes {
            let status = send(client.get(format!("http://{address}{route}")))
                .await
                .status();
            let expected = if ok { 200 } else { 401 };
            assert_eq!(status.as_u16(), expected, "{route} {cookie:?}");
        }
        let request = client.put(format!("http://{address}{write}")).body("data");
        let status = send(request).await.status();
        assert_eq!(status.is_success(), ok, "write {status} {cookie:?}");
        assert!(ok || status.as_u16() == 401, "write {status}");
        assert_eq!(written.exists(), ok, "{cookie:?}");

        let mut upgrade = format!("ws://{address}/ws")
            .into_client_request()
            .unwrap_or_else(|e| panic!("request: {e}"));
        if let Some(cookie) = cookie {
            let value = cookie.parse().unwrap_or_else(|e| panic!("header: {e}"));
            upgrade.headers_mut().insert("cookie", value);
        }
        match tokio_tungstenite::connect_async(upgrade).await {
            Ok(_) => assert!(ok, "/ws {cookie:?}"),
            Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
                assert!(!ok && response.status().as_u16() == 401, "/ws {cookie:?}");
            }
            Err(e) => panic!("/ws: {e}"),
        }
    }

    drop(stdin);
    assert!(wait(&mut daemon).success());
}

#[test]
fn no_token_on_stdin_is_a_startup_error() {
    let dir = tempfile::TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
    for input in ["", "\n"] {
        let mut daemon = daemon(dir.path());
        let mut stdin = daemon.stdin.take().unwrap_or_else(|| panic!("stdin"));
        stdin
            .write_all(input.as_bytes())
            .unwrap_or_else(|e| panic!("write: {e}"));
        drop(stdin);
        assert!(!wait(&mut daemon).success(), "{input:?}");
        let mut output = String::new();
        std::io::Read::read_to_string(
            &mut daemon.stdout.take().unwrap_or_else(|| panic!("stdout")),
            &mut output,
        )
        .unwrap_or_else(|e| panic!("read: {e}"));
        assert!(!output.contains("listening"), "{output}");
    }
}
