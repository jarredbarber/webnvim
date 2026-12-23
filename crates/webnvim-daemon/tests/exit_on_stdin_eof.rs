use std::io::{BufRead, BufReader};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[test]
fn daemon_exits_when_stdin_closes() {
    let ws = tempfile::TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
    let mut daemon = Command::new(env!("CARGO_BIN_EXE_webnvim-daemon"))
        .args(["--port", "0", "--exit-on-stdin-eof", "--workspace"])
        .arg(ws.path())
        .env("RUST_LOG", "info")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap_or_else(|e| panic!("spawn: {e}"));
    let mut stdout = BufReader::new(daemon.stdout.take().unwrap_or_else(|| panic!("stdout")));
    let mut line = String::new();
    // The macOS app reads the URL from this line.
    while !line.contains("listening on http://127.0.0.1:") {
        line.clear();
        let read = stdout
            .read_line(&mut line)
            .unwrap_or_else(|e| panic!("read: {e}"));
        assert_ne!(read, 0, "daemon exited before it listened");
    }

    drop(daemon.stdin.take());

    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(status) = daemon.try_wait().unwrap_or_else(|e| panic!("wait: {e}")) {
            assert!(status.success(), "{status}");
            return;
        }
        if Instant::now() > deadline {
            let _ = daemon.kill();
            panic!("daemon still runs after stdin closed");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}
