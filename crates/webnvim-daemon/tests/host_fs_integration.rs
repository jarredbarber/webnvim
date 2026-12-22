#![deny(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::net::SocketAddr;
use std::path::PathBuf;

use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use webnvim_daemon::{AppState, DaemonConfig, build_router};
use webnvim_protocol::{
    FS_CHMOD_ROUTE, FS_MKDIR_ROUTE, FS_MKNOD_ROUTE, FS_READ_ROUTE, FS_READDIR_ROUTE,
    FS_READLINK_ROUTE, FS_RENAME_ROUTE, FS_RMDIR_ROUTE, FS_STAT_ROUTE, FS_SYMLINK_ROUTE,
    FS_TRUNCATE_ROUTE, FS_UNLINK_ROUTE, FS_UTIME_ROUTE, FS_WRITE_ROUTE,
};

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

    // Escaping symlink rejected
    let esc_sym = client
        .post(format!("{}{FS_SYMLINK_ROUTE}", base_url(srv.addr)))
        .json(&json!({ "target": "../../etc/passwd", "link_path": root.join("bad_sym") }))
        .send()
        .await
        .unwrap_or_else(|e| panic!("esc symlink: {e}"));
    assert_eq!(esc_sym.status(), reqwest::StatusCode::FORBIDDEN);
    let esc_json: Value = esc_sym
        .json()
        .await
        .unwrap_or_else(|e| panic!("esc json: {e}"));
    assert_eq!(esc_json.get("errno").and_then(Value::as_str), Some("EACCES"));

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
async fn api_fs_rejects_cross_origin_and_untrusted_hosts_while_allowing_native_and_loopback() {
    let srv = spawn_daemon(|cfg| {
        cfg.allowed_origins = vec!["https://webnvim.example".to_owned()];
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

    // Loopback Origin -> allowed
    let loopback = client
        .get(format!("{}{FS_STAT_ROUTE}", base_url(srv.addr)))
        .header("Origin", "http://127.0.0.1:5173")
        .query(&[("path", sample.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap_or_else(|e| panic!("loopback stat: {e}"));
    assert_eq!(loopback.status(), reqwest::StatusCode::OK);

    // Configured allowed_origins -> allowed
    let configured = client
        .get(format!("{}{FS_STAT_ROUTE}", base_url(srv.addr)))
        .header("Origin", "https://webnvim.example")
        .query(&[("path", sample.to_string_lossy().as_ref())])
        .send()
        .await
        .unwrap_or_else(|e| panic!("configured stat: {e}"));
    assert_eq!(configured.status(), reqwest::StatusCode::OK);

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
