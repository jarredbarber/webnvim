//! The daemon leaves no process of a spawn behind when it stops.
#![cfg(unix)]

use std::io::{BufRead, BufReader};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite::Message;
use webnvim_protocol::{
    PtySize, RequestId, SpawnStart, SystemRequest, SystemRequestEnvelope, SystemResponse,
    SystemResponseEnvelope,
};

/// A grandchild of the daemon: the shell is the process of the spawn.
const PLAIN: &str = "sleep 60 & echo $!; wait";
/// The grandchild ignores `SIGTERM` from the fork on. The shell does not.
const IGNORES_TERM: &str = "trap '' TERM; sleep 60 & echo $!; trap - TERM; wait";

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct Daemon {
    child: Child,
    address: String,
    _stdout: BufReader<ChildStdout>,
    _workspace: tempfile::TempDir,
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Kills the grandchild if a test fails, so that it does not stay behind.
struct Grandchild(u32);

impl Drop for Grandchild {
    fn drop(&mut self) {
        if alive(self.0) {
            signal(self.0, "KILL");
        }
    }
}

fn signal(pid: u32, name: &str) -> bool {
    Command::new("kill")
        .args([format!("-{name}"), pid.to_string()])
        .output()
        .is_ok_and(|out| out.status.success())
}

fn alive(pid: u32) -> bool {
    signal(pid, "0")
}

fn assert_gone(grandchild: &Grandchild) {
    // An orphan stays a zombie until `init` reaps it.
    let deadline = Instant::now() + Duration::from_secs(3);
    while alive(grandchild.0) {
        assert!(Instant::now() < deadline, "grandchild {} still runs", grandchild.0);
        std::thread::sleep(Duration::from_millis(20));
    }
}

impl Daemon {
    fn start() -> Self {
        let workspace = tempfile::TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let mut child = Command::new(env!("CARGO_BIN_EXE_webnvim-daemon"))
            .args(["--port", "0", "--exit-on-stdin-eof", "--workspace"])
            .arg(workspace.path())
            .env("RUST_LOG", "info")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap_or_else(|e| panic!("spawn: {e}"));
        let mut stdout = BufReader::new(child.stdout.take().unwrap_or_else(|| panic!("stdout")));
        let mut line = String::new();
        while !line.contains("listening on http://") {
            line.clear();
            let read = stdout
                .read_line(&mut line)
                .unwrap_or_else(|e| panic!("read: {e}"));
            assert_ne!(read, 0, "daemon exited before it listened");
        }
        let address = line
            .split("http://")
            .nth(1)
            .unwrap_or_else(|| panic!("address: {line}"))
            .trim_matches(|c: char| !c.is_ascii_digit())
            .to_owned();
        Self {
            child,
            address,
            _stdout: stdout,
            _workspace: workspace,
        }
    }

    /// Opens `/ws`, runs `script`, and reads the pid that it prints.
    async fn spawn(&self, script: &str, pty: bool) -> (WsStream, Grandchild) {
        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{}/ws", self.address))
            .await
            .unwrap_or_else(|e| panic!("connect: {e}"));
        let start = SystemRequest::SpawnStart(SpawnStart {
            stream_id: 1,
            command: "sh".to_owned(),
            args: vec!["-c".to_owned(), script.to_owned()],
            cwd: None,
            env: Default::default(),
            clear_env: false,
            timeout_ms: None,
            stdin_b64: None,
            close_stdin: false,
            pty: pty.then_some(PtySize { cols: 80, rows: 24 }),
        });
        let text = serde_json::to_string(&SystemRequestEnvelope::new(RequestId::Number(1), start))
            .unwrap_or_else(|e| panic!("serialize: {e}"));
        ws.send(Message::Text(text.into()))
            .await
            .unwrap_or_else(|e| panic!("send: {e}"));

        let mut output = Vec::new();
        while !output.contains(&b'\n') {
            let message = tokio::time::timeout(Duration::from_secs(5), ws.next())
                .await
                .unwrap_or_else(|_| panic!("no pid from the spawn"))
                .unwrap_or_else(|| panic!("ws ended"))
                .unwrap_or_else(|e| panic!("ws: {e}"));
            let Message::Text(text) = message else {
                continue;
            };
            let envelope: SystemResponseEnvelope =
                serde_json::from_str(&text).unwrap_or_else(|e| panic!("decode {text}: {e}"));
            match envelope.response {
                SystemResponse::SpawnOutput(chunk) => output.extend(
                    BASE64_STANDARD
                        .decode(chunk.data_b64)
                        .unwrap_or_else(|e| panic!("base64: {e}")),
                ),
                SystemResponse::SpawnStarted { .. } => {}
                other => panic!("unexpected response: {other:?}"),
            }
        }
        let pid = String::from_utf8_lossy(&output)
            .trim()
            .parse()
            .unwrap_or_else(|e| panic!("pid in {output:?}: {e}"));
        assert!(alive(pid));
        (ws, Grandchild(pid))
    }

    fn assert_exits_cleanly(&mut self) {
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            if let Some(status) = self.child.try_wait().unwrap_or_else(|e| panic!("wait: {e}")) {
                assert!(status.success(), "{status}");
                return;
            }
            assert!(Instant::now() < deadline, "daemon still runs");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn close_stdin(&mut self) {
        drop(self.child.stdin.take());
    }
}

/// `stop` is the name of a signal, or `None` to close stdin.
async fn stop_daemon(script: &str, pty: bool, stop: Option<&str>) {
    let mut daemon = Daemon::start();
    let (_ws, grandchild) = daemon.spawn(script, pty).await;
    match stop {
        Some(name) => assert!(signal(daemon.child.id(), name)),
        None => daemon.close_stdin(),
    }
    daemon.assert_exits_cleanly();
    assert_gone(&grandchild);
}

#[tokio::test]
async fn stdin_eof_kills_the_process_group() {
    stop_daemon(PLAIN, false, None).await;
}

#[tokio::test]
async fn sigint_kills_the_process_group() {
    stop_daemon(PLAIN, false, Some("INT")).await;
}

#[tokio::test]
async fn sigterm_kills_the_process_group() {
    stop_daemon(PLAIN, false, Some("TERM")).await;
}

#[tokio::test]
async fn sighup_kills_the_process_group() {
    stop_daemon(PLAIN, false, Some("HUP")).await;
}

#[tokio::test]
async fn stdin_eof_kills_the_processes_of_a_terminal() {
    stop_daemon(PLAIN, true, None).await;
}

#[tokio::test]
async fn stdin_eof_kills_a_grandchild_that_ignores_sigterm() {
    stop_daemon(IGNORES_TERM, false, None).await;
}

#[tokio::test]
async fn ws_close_kills_a_grandchild_that_ignores_sigterm() {
    let mut daemon = Daemon::start();
    let (mut ws, grandchild) = daemon.spawn(IGNORES_TERM, false).await;
    ws.close(None).await.unwrap_or_else(|e| panic!("close: {e}"));
    assert_gone(&grandchild);
    assert!(daemon.child.try_wait().is_ok_and(|status| status.is_none()));
}

#[tokio::test]
async fn ws_close_then_stdin_eof_kills_the_process_group() {
    let mut daemon = Daemon::start();
    let (ws, grandchild) = daemon.spawn(IGNORES_TERM, false).await;
    drop(ws);
    daemon.close_stdin();
    daemon.assert_exits_cleanly();
    assert_gone(&grandchild);
}
