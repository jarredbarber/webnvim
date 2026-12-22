use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use tokio::io::AsyncWriteExt;
use tokio::process::{ChildStdin, Command};
use tokio::sync::{Mutex as AsyncMutex, broadcast, oneshot, watch};
use webnvim_protocol::{
    ErrorCode, LspStreamCancel, LspStreamChunk, LspStreamExit, LspStreamStart, ProtocolError,
};

use crate::process_guard::{map_spawn_error, resolve_cwd_within_canon_root, validate_command};
use crate::provider::{SystemError, SystemEvent};
use crate::task_guard::{
    CANCEL_REAP_TIMEOUT, DoneGuard, TokenCleanupGuard, TrackedTask, cancel_all_tracked_sync,
};
use crate::utf8_stream::{PipeRead, Utf8Pipe};

type ActiveLspStream = TrackedTask<Arc<AsyncMutex<Option<ChildStdin>>>>;

/// Manages local language-server stdio subprocesses within a canonical workspace root.
#[derive(Clone)]
pub struct LspStreamManager {
    canon_root: std::path::PathBuf,
    events_tx: broadcast::Sender<SystemEvent>,
    streams: Arc<Mutex<HashMap<u64, ActiveLspStream>>>,
    next_token: Arc<AtomicU64>,
}

impl LspStreamManager {
    #[must_use]
    pub fn new(canon_root: std::path::PathBuf, events_tx: broadcast::Sender<SystemEvent>) -> Self {
        Self {
            canon_root,
            events_tx,
            streams: Arc::new(Mutex::new(HashMap::new())),
            next_token: Arc::new(AtomicU64::new(1)),
        }
    }

    pub async fn start(&self, req: LspStreamStart) -> Result<u64, SystemError> {
        let (stream_id, ready_tx) = self.start_gated(req).await?;
        let _ = ready_tx.send(());
        Ok(stream_id)
    }

    pub async fn start_gated(
        &self,
        req: LspStreamStart,
    ) -> Result<(u64, oneshot::Sender<()>), SystemError> {
        validate_command(&req.command, &req.args).map_err(SystemError::from_protocol)?;

        let resolved_cwd =
            resolve_cwd_within_canon_root(&self.canon_root, req.root_uri.as_ref())?;

        {
            let guard = self
                .streams
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.contains_key(&req.stream_id) {
                return Err(SystemError::from_protocol(ProtocolError {
                    code: ErrorCode::InvalidRequest,
                    message: format!("LSP stream {} is already active", req.stream_id),
                    retryable: false,
                }));
            }
        }

        let mut cmd = Command::new(&req.command);
        cmd.args(&req.args)
            .current_dir(&resolved_cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd
            .spawn()
            .map_err(|err| SystemError::from_protocol(map_spawn_error(&req.command, &err)))?;

        let stdin = Arc::new(AsyncMutex::new(child.stdin.take()));
        let stdout_opt = child.stdout.take();
        let stderr_opt = child.stderr.take();

        let (cancel_tx, cancel_rx) = watch::channel(false);
        let (done_tx, done_rx) = watch::channel(false);
        let (ready_tx, ready_rx) = oneshot::channel::<()>();

        let stream_id = req.stream_id;
        let token = self.next_token.fetch_add(1, Ordering::Relaxed);
        let events_tx = self.events_tx.clone();
        let streams_ref = Arc::clone(&self.streams);

        let mut guard = self
            .streams
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.contains_key(&stream_id) {
            return Err(SystemError::from_protocol(ProtocolError {
                code: ErrorCode::InvalidRequest,
                message: format!("LSP stream {stream_id} is already active"),
                retryable: false,
            }));
        }

        let join_handle = tokio::spawn(async move {
            let _done = DoneGuard::new(done_tx);
            let _cleanup = TokenCleanupGuard::new(streams_ref, stream_id, token);
            let _ = ready_rx.await;
            run_lsp_stdio_loop(
                stream_id,
                child,
                stdout_opt,
                stderr_opt,
                events_tx,
                cancel_rx,
            )
            .await;
        });

        guard.insert(
            stream_id,
            TrackedTask {
                token,
                cancel_tx,
                done_rx,
                abort_handle: join_handle.abort_handle(),
                extra: stdin,
            },
        );
        drop(guard);

        Ok((stream_id, ready_tx))
    }

    pub async fn send_chunk(&self, chunk: LspStreamChunk) -> Result<(), SystemError> {
        if chunk.is_stderr {
            return Err(SystemError::from_protocol(ProtocolError {
                code: ErrorCode::InvalidRequest,
                message: "inbound LSP stdin chunk cannot have is_stderr=true".to_owned(),
                retryable: false,
            }));
        }

        let stdin_arc = {
            let guard = self
                .streams
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard
                .get(&chunk.stream_id)
                .map(|entry| Arc::clone(&entry.extra))
        }
        .ok_or_else(|| {
            SystemError::from_protocol(ProtocolError {
                code: ErrorCode::NotFound,
                message: format!("LSP stream {} not found", chunk.stream_id),
                retryable: false,
            })
        })?;

        let mut stdin_guard = stdin_arc.lock().await;
        let Some(stdin) = stdin_guard.as_mut() else {
            return Err(SystemError::from_protocol(ProtocolError {
                code: ErrorCode::IoError,
                message: format!("LSP stream {} stdin is closed", chunk.stream_id),
                retryable: false,
            }));
        };

        stdin
            .write_all(chunk.payload.as_bytes())
            .await
            .map_err(|err| {
                SystemError::from_protocol(ProtocolError {
                    code: ErrorCode::IoError,
                    message: format!("failed writing to LSP stdin: {err}"),
                    retryable: false,
                })
            })?;
        stdin.flush().await.map_err(|err| {
            SystemError::from_protocol(ProtocolError {
                code: ErrorCode::IoError,
                message: format!("failed flushing LSP stdin: {err}"),
                retryable: false,
            })
        })?;

        Ok(())
    }

    pub async fn cancel(&self, cancel: LspStreamCancel) -> Result<u64, SystemError> {
        let entry = {
            let mut guard = self
                .streams
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.remove(&cancel.stream_id)
        };

        let Some(mut stream) = entry else {
            return Err(SystemError::from_protocol(ProtocolError {
                code: ErrorCode::NotFound,
                message: format!("LSP stream {} not found", cancel.stream_id),
                retryable: false,
            }));
        };

        {
            let mut stdin_guard = stream.extra.lock().await;
            *stdin_guard = None;
        }
        stream.cancel_and_reap(CANCEL_REAP_TIMEOUT).await;

        Ok(cancel.stream_id)
    }

    pub async fn shutdown_all(&self) {
        let streams: Vec<ActiveLspStream> = {
            let mut guard = self
                .streams
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.drain().map(|(_, s)| s).collect()
        };

        for mut stream in streams {
            {
                let mut stdin_guard = stream.extra.lock().await;
                *stdin_guard = None;
            }
            stream.cancel_and_reap(CANCEL_REAP_TIMEOUT).await;
        }
    }

    pub fn cancel_all_sync(&self) {
        cancel_all_tracked_sync(&self.streams);
    }

    #[must_use]
    pub fn active_count(&self) -> usize {
        self.streams
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len()
    }
}

async fn run_lsp_stdio_loop(
    stream_id: u64,
    mut child: tokio::process::Child,
    stdout_opt: Option<tokio::process::ChildStdout>,
    stderr_opt: Option<tokio::process::ChildStderr>,
    events_tx: broadcast::Sender<SystemEvent>,
    mut cancel_rx: watch::Receiver<bool>,
) {
    let mut stdout: Utf8Pipe<_> = Utf8Pipe::new(stdout_opt);
    let mut stderr: Utf8Pipe<_> = Utf8Pipe::new(stderr_opt);
    let mut canceled = *cancel_rx.borrow();

    while !canceled && (stdout.is_open() || stderr.is_open()) {
        tokio::select! {
            changed = cancel_rx.changed() => {
                if changed.is_err() || *cancel_rx.borrow() {
                    canceled = true;
                }
            }
            read = stdout.next_chunk(), if stdout.is_open() => {
                emit_lsp_pipe_read(&events_tx, stream_id, false, read);
            }
            read = stderr.next_chunk(), if stderr.is_open() => {
                emit_lsp_pipe_read(&events_tx, stream_id, true, read);
            }
        }
    }

    let (exit_code, reason) = if canceled {
        let _ = child.kill().await;
        let code = child.wait().await.ok().and_then(|s| s.code());
        (code, Some("canceled".to_owned()))
    } else {
        tokio::select! {
            changed = cancel_rx.changed() => {
                if changed.is_err() || *cancel_rx.borrow() {
                    let _ = child.kill().await;
                    let code = child.wait().await.ok().and_then(|s| s.code());
                    (code, Some("canceled".to_owned()))
                } else {
                    let code = child.wait().await.ok().and_then(|s| s.code());
                    (code, None)
                }
            }
            status = child.wait() => {
                (status.ok().and_then(|s| s.code()), None)
            }
        }
    };

    let _ = events_tx.send(SystemEvent::LspStreamExit(LspStreamExit {
        stream_id,
        exit_code,
        reason,
    }));
}

fn emit_lsp_pipe_read(
    events_tx: &broadcast::Sender<SystemEvent>,
    stream_id: u64,
    is_stderr: bool,
    read: PipeRead,
) {
    let payload = match read {
        PipeRead::Data {
            text: Some(text), ..
        }
        | PipeRead::Closed { tail: Some(text) } => text,
        PipeRead::Data { text: None, .. } | PipeRead::Closed { tail: None } => return,
    };
    let _ = events_tx.send(SystemEvent::LspStreamChunk(LspStreamChunk {
        stream_id,
        payload,
        is_stderr,
    }));
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::time::Duration;

    use tempfile::TempDir;
    use tokio::sync::broadcast;
    use webnvim_protocol::LspStreamStart;

    use super::LspStreamManager;
    use crate::provider::SystemEvent;

    async fn recv_lsp_exit(
        rx: &mut broadcast::Receiver<SystemEvent>,
        stream_id: u64,
        timeout: Duration,
    ) -> Option<webnvim_protocol::LspStreamExit> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return None;
            }
            match tokio::time::timeout(remaining, rx.recv()).await {
                Ok(Ok(SystemEvent::LspStreamExit(exit))) if exit.stream_id == stream_id => {
                    return Some(exit);
                }
                Ok(Ok(_)) | Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
                _ => return None,
            }
        }
    }

    async fn wait_for_pid(pid_file: &Path) -> String {
        for _ in 0..40 {
            if let Ok(content) = std::fs::read_to_string(pid_file) {
                let trimmed = content.trim();
                if !trimmed.is_empty() {
                    return trimmed.to_owned();
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("child never wrote pid file {}", pid_file.display());
    }

    #[cfg(unix)]
    fn is_pid_alive(pid: &str) -> bool {
        std::process::Command::new("kill")
            .args(["-0", pid])
            .output()
            .is_ok_and(|out| out.status.success())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn lsp_manager_fast_exiting_streams_reset_active_count_and_allow_reuse() {
        let dir = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let canon_root = std::fs::canonicalize(dir.path()).unwrap_or_else(|e| panic!("canon: {e}"));
        let (events_tx, mut events_rx) = broadcast::channel(64);
        let mgr = LspStreamManager::new(canon_root, events_tx);

        for _ in 0..20 {
            let started_id = mgr
                .start(LspStreamStart {
                    stream_id: 42,
                    language_id: "rust".to_owned(),
                    command: "sh".to_owned(),
                    args: vec!["-c".to_owned(), "exit 0".to_owned()],
                    root_uri: None,
                })
                .await
                .unwrap_or_else(|e| panic!("start fast-exit stream: {e}"));
            assert_eq!(started_id, 42);

            let exit = recv_lsp_exit(&mut events_rx, 42, Duration::from_secs(5)).await;
            assert!(exit.is_some(), "expected LspStreamExit for stream 42");

            for _ in 0..40 {
                if mgr.active_count() == 0 {
                    break;
                }
                tokio::task::yield_now().await;
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            assert_eq!(
                mgr.active_count(),
                0,
                "fast-exiting LSP stream must not leak active_count"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn lsp_manager_cancel_all_sync_and_shutdown_all_cleanup_active_streams() {
        let dir = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let canon_root = std::fs::canonicalize(dir.path()).unwrap_or_else(|e| panic!("canon: {e}"));
        let (events_tx, _events_rx) = broadcast::channel(64);
        let mgr = LspStreamManager::new(canon_root.clone(), events_tx);

        let pid_file_sync = canon_root.join("sync_drop.pid");
        let script_sync = format!("echo $$ > \"{}\"; exec sleep 30", pid_file_sync.display());
        mgr.start(LspStreamStart {
            stream_id: 10,
            language_id: "rust".to_owned(),
            command: "sh".to_owned(),
            args: vec!["-c".to_owned(), script_sync],
            root_uri: None,
        })
        .await
        .unwrap_or_else(|e| panic!("start stream 10: {e}"));
        assert_eq!(mgr.active_count(), 1);
        let pid_sync = wait_for_pid(&pid_file_sync).await;

        mgr.cancel_all_sync();
        assert_eq!(mgr.active_count(), 0);
        for _ in 0..40 {
            if !is_pid_alive(&pid_sync) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(
            !is_pid_alive(&pid_sync),
            "pid {pid_sync} must be reaped after cancel_all_sync"
        );

        let pid_file_shutdown = canon_root.join("shutdown.pid");
        let script_shutdown = format!(
            "echo $$ > \"{}\"; exec sleep 30",
            pid_file_shutdown.display()
        );
        mgr.start(LspStreamStart {
            stream_id: 11,
            language_id: "rust".to_owned(),
            command: "sh".to_owned(),
            args: vec!["-c".to_owned(), script_shutdown],
            root_uri: None,
        })
        .await
        .unwrap_or_else(|e| panic!("start stream 11: {e}"));
        assert_eq!(mgr.active_count(), 1);
        let pid_shutdown = wait_for_pid(&pid_file_shutdown).await;

        mgr.shutdown_all().await;
        assert_eq!(mgr.active_count(), 0);
        assert!(
            !is_pid_alive(&pid_shutdown),
            "pid {pid_shutdown} must be reaped after shutdown_all"
        );
    }
}
