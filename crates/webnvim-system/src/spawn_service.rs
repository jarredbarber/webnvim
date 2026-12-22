use std::collections::{BTreeMap, HashMap};
use std::io;
use std::path::PathBuf;
use std::process::{ExitStatus, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use tokio::io::{AsyncRead, AsyncWriteExt};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, oneshot, watch};
use webnvim_protocol::{
    ErrorCode, ProtocolError, SpawnExit, SpawnKill, SpawnOutput, SpawnSignal, SpawnStart,
    SpawnStdin, SystemResponse,
};

use crate::process_guard::{map_spawn_error, resolve_cwd_within_canon_root, validate_command};
use crate::provider::SystemError;
use crate::task_guard::{CANCEL_REAP_TIMEOUT, DoneGuard, TokenCleanupGuard, TrackedTask};
use crate::utf8_stream::{DEFAULT_STREAM_CHUNK_SIZE, read_stream};

const STDIN_CHANNEL_CAP: usize = 256;
const SIGNAL_CHANNEL_CAP: usize = 32;
const TIMEOUT_ESCALATION_GRACE: Duration = Duration::from_millis(500);
const DISCONNECT_REAP_GRACE: Duration = Duration::from_millis(250);

/// Unsolicited streaming events emitted by [`SpawnManager`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpawnEvent {
    Output(SpawnOutput),
    Exit(SpawnExit),
}

impl SpawnEvent {
    #[must_use]
    pub fn into_response(self) -> SystemResponse {
        match self {
            Self::Output(output) => SystemResponse::SpawnOutput(output),
            Self::Exit(exit) => SystemResponse::SpawnExit(exit),
        }
    }
}

struct StdinCommand {
    data: Vec<u8>,
    eof: bool,
    reply_tx: Option<oneshot::Sender<Result<(), SystemError>>>,
}

#[derive(Clone)]
struct ActiveSpawnHandles {
    stdin_tx: Option<mpsc::Sender<StdinCommand>>,
    signal_tx: mpsc::Sender<i32>,
}

type ActiveSpawnTask = TrackedTask<ActiveSpawnHandles>;

/// Manages interactive and batch host child processes within a canonical workspace root.
#[derive(Clone)]
pub struct SpawnManager {
    canon_root: PathBuf,
    events_tx: mpsc::Sender<SpawnEvent>,
    streams: Arc<Mutex<HashMap<u64, ActiveSpawnTask>>>,
    next_token: Arc<AtomicU64>,
}

impl SpawnManager {
    #[must_use]
    pub fn new(canon_root: PathBuf, events_tx: mpsc::Sender<SpawnEvent>) -> Self {
        Self {
            canon_root,
            events_tx,
            streams: Arc::new(Mutex::new(HashMap::new())),
            next_token: Arc::new(AtomicU64::new(1)),
        }
    }

    pub async fn start(&self, req: SpawnStart) -> Result<u64, SystemError> {
        let (stream_id, ready_tx) = self.start_gated(req).await?;
        let _ = ready_tx.send(());
        Ok(stream_id)
    }

    pub async fn start_gated(
        &self,
        req: SpawnStart,
    ) -> Result<(u64, oneshot::Sender<()>), SystemError> {
        validate_command(&req.command, &req.args).map_err(SystemError::from_protocol)?;
        validate_env(&req.env).map_err(SystemError::from_protocol)?;

        let initial_stdin = match req.stdin_b64.as_deref() {
            Some(b64) if !b64.is_empty() => Some(decode_b64(b64, "stdin_b64")?),
            Some(_) | None => None,
        };

        let resolved_cwd = resolve_cwd_within_canon_root(&self.canon_root, req.cwd.as_ref())
            .map_err(SystemError::from_protocol)?;

        {
            let guard = self
                .streams
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.contains_key(&req.stream_id) {
                return Err(SystemError::from_protocol(ProtocolError {
                    code: ErrorCode::InvalidRequest,
                    message: format!("spawn stream {} is already active", req.stream_id),
                    retryable: false,
                }));
            }
        }

        let need_stdin_pipe = !req.close_stdin || initial_stdin.is_some();

        let mut cmd = Command::new(&req.command);
        cmd.args(&req.args)
            .current_dir(&resolved_cwd)
            .stdin(if need_stdin_pipe {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        if req.clear_env {
            cmd.env_clear();
        }
        for (key, value) in &req.env {
            cmd.env(key, value);
        }

        #[cfg(unix)]
        cmd.process_group(0);

        let mut child = cmd
            .spawn()
            .map_err(|err| SystemError::from_protocol(map_spawn_error(&req.command, &err)))?;

        let stdin_opt = child.stdin.take();
        let stdout_opt = child.stdout.take();
        let stderr_opt = child.stderr.take();

        let stdin_tx = if need_stdin_pipe {
            let (tx, rx) = mpsc::channel::<StdinCommand>(STDIN_CHANNEL_CAP);
            if let Some(initial_bytes) = initial_stdin {
                let _ = tx.try_send(StdinCommand {
                    data: initial_bytes,
                    eof: req.close_stdin,
                    reply_tx: None,
                });
            }
            tokio::spawn(run_stdin_loop(stdin_opt, rx));
            if req.close_stdin { None } else { Some(tx) }
        } else {
            None
        };

        let (signal_tx, signal_rx) = mpsc::channel::<i32>(SIGNAL_CHANNEL_CAP);
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let (done_tx, done_rx) = watch::channel(false);
        let (ready_tx, ready_rx) = oneshot::channel::<()>();

        let stream_id = req.stream_id;
        let timeout_ms = req.timeout_ms;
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
                message: format!("spawn stream {stream_id} is already active"),
                retryable: false,
            }));
        }

        let join_handle = tokio::spawn(async move {
            let _done = DoneGuard::new(done_tx);
            let _cleanup = TokenCleanupGuard::new(streams_ref, stream_id, token);
            let _ = ready_rx.await;
            run_spawn_stdio_loop(
                stream_id,
                child,
                stdout_opt,
                stderr_opt,
                timeout_ms,
                events_tx,
                signal_rx,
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
                extra: ActiveSpawnHandles {
                    stdin_tx,
                    signal_tx,
                },
            },
        );
        drop(guard);

        Ok((stream_id, ready_tx))
    }

    /// Enqueues a stdin write/EOF command in strict arrival order and returns a
    /// completion receiver that settles once the write/flush/EOF finishes.
    pub fn enqueue_stdin(
        &self,
        req: SpawnStdin,
    ) -> Result<(u64, oneshot::Receiver<Result<(), SystemError>>), SystemError> {
        let data = if req.data_b64.is_empty() {
            Vec::new()
        } else {
            decode_b64(&req.data_b64, "data_b64")?
        };

        let stdin_tx = {
            let guard = self
                .streams
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let entry = guard.get(&req.stream_id).ok_or_else(|| {
                SystemError::from_protocol(ProtocolError {
                    code: ErrorCode::NotFound,
                    message: format!("spawn stream {} not found", req.stream_id),
                    retryable: false,
                })
            })?;
            entry.extra.stdin_tx.clone()
        }
        .ok_or_else(|| stdin_closed_error(req.stream_id))?;

        let (reply_tx, reply_rx) = oneshot::channel();
        stdin_tx
            .try_send(StdinCommand {
                data,
                eof: req.eof,
                reply_tx: Some(reply_tx),
            })
            .map_err(|err| match err {
                mpsc::error::TrySendError::Full(_) => SystemError::from_protocol(ProtocolError {
                    code: ErrorCode::IoError,
                    message: format!("spawn stream {} stdin queue is full", req.stream_id),
                    retryable: true,
                }),
                mpsc::error::TrySendError::Closed(_) => stdin_closed_error(req.stream_id),
            })?;

        if req.eof {
            let mut guard = self
                .streams
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(entry) = guard.get_mut(&req.stream_id) {
                entry.extra.stdin_tx = None;
            }
        }

        Ok((req.stream_id, reply_rx))
    }

    pub async fn send_stdin(&self, req: SpawnStdin) -> Result<u64, SystemError> {
        let (stream_id, reply_rx) = self.enqueue_stdin(req)?;
        match reply_rx.await {
            Ok(Ok(())) => Ok(stream_id),
            Ok(Err(err)) => Err(err),
            Err(_) => Err(stdin_closed_error(stream_id)),
        }
    }

    pub async fn kill(&self, req: SpawnKill) -> Result<u64, SystemError> {
        let sig = resolve_signal(req.signal.as_ref()).map_err(SystemError::from_protocol)?;
        let signal_tx = {
            let guard = self
                .streams
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard
                .get(&req.stream_id)
                .map(|entry| entry.extra.signal_tx.clone())
        }
        .ok_or_else(|| {
            SystemError::from_protocol(ProtocolError {
                code: ErrorCode::NotFound,
                message: format!("spawn stream {} not found", req.stream_id),
                retryable: false,
            })
        })?;

        signal_tx.send(sig).await.map_err(|_| {
            SystemError::from_protocol(ProtocolError {
                code: ErrorCode::NotFound,
                message: format!("spawn stream {} already exited", req.stream_id),
                retryable: false,
            })
        })?;

        Ok(req.stream_id)
    }

    pub async fn shutdown_all(&self) {
        let streams: Vec<ActiveSpawnTask> = {
            let mut guard = self
                .streams
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.drain().map(|(_, s)| s).collect()
        };

        for mut stream in streams {
            stream.extra.stdin_tx = None;
            stream.cancel_and_reap(CANCEL_REAP_TIMEOUT).await;
        }
    }

    #[must_use]
    pub fn active_count(&self) -> usize {
        self.streams
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len()
    }
}

fn validate_env(env: &BTreeMap<String, String>) -> Result<(), ProtocolError> {
    for (key, value) in env {
        if key.is_empty() || key.contains('=') || key.contains('\0') || value.contains('\0') {
            return Err(ProtocolError {
                code: ErrorCode::InvalidRequest,
                message: "invalid environment variable name or value".to_owned(),
                retryable: false,
            });
        }
    }
    Ok(())
}

fn decode_b64(raw: &str, field: &str) -> Result<Vec<u8>, SystemError> {
    BASE64_STANDARD.decode(raw).map_err(|err| {
        SystemError::from_protocol(ProtocolError {
            code: ErrorCode::InvalidRequest,
            message: format!("invalid base64 in {field}: {err}"),
            retryable: false,
        })
    })
}

fn stdin_closed_error(stream_id: u64) -> SystemError {
    SystemError::from_protocol(ProtocolError {
        code: ErrorCode::IoError,
        message: format!("spawn stream {stream_id} stdin is closed"),
        retryable: false,
    })
}

fn stdin_io_error(op: &str, err: &io::Error) -> SystemError {
    SystemError::from_protocol(ProtocolError {
        code: ErrorCode::IoError,
        message: format!("failed to {op} spawn stdin: {err}"),
        retryable: false,
    })
}

#[cfg(unix)]
const SIGTERM_NUM: i32 = libc::SIGTERM;
#[cfg(not(unix))]
const SIGTERM_NUM: i32 = 15;

#[cfg(unix)]
const SIGKILL_NUM: i32 = libc::SIGKILL;
#[cfg(not(unix))]
const SIGKILL_NUM: i32 = 9;

fn resolve_signal(signal: Option<&SpawnSignal>) -> Result<i32, ProtocolError> {
    let Some(sig) = signal else {
        return Ok(SIGTERM_NUM);
    };
    match sig {
        SpawnSignal::Number(n) => {
            if *n <= 0 {
                return Err(ProtocolError {
                    code: ErrorCode::InvalidRequest,
                    message: format!("invalid signal number: {n}"),
                    retryable: false,
                });
            }
            Ok(*n)
        }
        SpawnSignal::Name(name) => parse_signal_name(name).ok_or_else(|| ProtocolError {
            code: ErrorCode::InvalidRequest,
            message: format!("unsupported signal name: {name}"),
            retryable: false,
        }),
    }
}

#[cfg(unix)]
fn parse_signal_name(raw: &str) -> Option<i32> {
    let upper = raw.trim().to_ascii_uppercase();
    let norm = upper.strip_prefix("SIG").unwrap_or(&upper);
    match norm {
        "TERM" => Some(libc::SIGTERM),
        "KILL" => Some(libc::SIGKILL),
        "INT" => Some(libc::SIGINT),
        "HUP" => Some(libc::SIGHUP),
        "QUIT" => Some(libc::SIGQUIT),
        "USR1" => Some(libc::SIGUSR1),
        "USR2" => Some(libc::SIGUSR2),
        "STOP" => Some(libc::SIGSTOP),
        "CONT" => Some(libc::SIGCONT),
        _ => None,
    }
}

#[cfg(not(unix))]
fn parse_signal_name(raw: &str) -> Option<i32> {
    let upper = raw.trim().to_ascii_uppercase();
    let norm = upper.strip_prefix("SIG").unwrap_or(&upper);
    match norm {
        "TERM" => Some(15),
        "KILL" => Some(9),
        "INT" => Some(2),
        "HUP" => Some(1),
        "QUIT" => Some(3),
        _ => None,
    }
}

#[cfg(unix)]
fn send_signal_to_child(child: &mut Child, sig: i32) {
    let Some(pid) = child.id() else {
        return;
    };
    let Ok(pid_i32) = i32::try_from(pid) else {
        return;
    };
    if pid_i32 <= 0 {
        return;
    }
    // SAFETY: `pid_i32` is a live child process group leader spawned with `process_group(0)`.
    let pg_res = unsafe { libc::kill(-pid_i32, sig) };
    if pg_res != 0 {
        // SAFETY: fallback to signaling the direct child PID if process group signaling failed.
        let _ = unsafe { libc::kill(pid_i32, sig) };
    }
}

#[cfg(not(unix))]
fn send_signal_to_child(child: &mut Child, _sig: i32) {
    let _ = child.start_kill();
}

#[cfg(unix)]
fn exit_status_parts(status: ExitStatus) -> (Option<i32>, Option<i32>) {
    use std::os::unix::process::ExitStatusExt;
    (status.code(), status.signal())
}

#[cfg(not(unix))]
fn exit_status_parts(status: ExitStatus) -> (Option<i32>, Option<i32>) {
    (status.code(), None)
}

async fn run_stdin_loop(
    mut stdin_opt: Option<ChildStdin>,
    mut stdin_rx: mpsc::Receiver<StdinCommand>,
) {
    while let Some(cmd) = stdin_rx.recv().await {
        let Some(stdin) = stdin_opt.as_mut() else {
            if let Some(reply) = cmd.reply_tx {
                let _ = reply.send(Err(stdin_io_error(
                    "write",
                    &io::Error::new(io::ErrorKind::BrokenPipe, "stdin closed"),
                )));
            }
            continue;
        };

        if !cmd.data.is_empty() {
            if let Err(err) = stdin.write_all(&cmd.data).await {
                if let Some(reply) = cmd.reply_tx {
                    let _ = reply.send(Err(stdin_io_error("write", &err)));
                }
                break;
            }
            if let Err(err) = stdin.flush().await {
                if let Some(reply) = cmd.reply_tx {
                    let _ = reply.send(Err(stdin_io_error("flush", &err)));
                }
                break;
            }
        }

        if cmd.eof {
            let _ = stdin.shutdown().await;
        }

        if let Some(reply) = cmd.reply_tx {
            let _ = reply.send(Ok(()));
        }

        if cmd.eof {
            break;
        }
    }
}

struct RawPipe<R, const BUF_SIZE: usize = DEFAULT_STREAM_CHUNK_SIZE> {
    reader: Option<R>,
    buf: [u8; BUF_SIZE],
}

impl<R, const BUF_SIZE: usize> RawPipe<R, BUF_SIZE> {
    fn new(reader: Option<R>) -> Self {
        Self {
            reader,
            buf: [0_u8; BUF_SIZE],
        }
    }

    const fn is_open(&self) -> bool {
        self.reader.is_some()
    }
}

impl<R: AsyncRead + Unpin, const BUF_SIZE: usize> RawPipe<R, BUF_SIZE> {
    async fn next_chunk(&mut self) -> Option<Vec<u8>> {
        match read_stream(&mut self.reader, &mut self.buf).await {
            Ok(0) | Err(_) => {
                self.reader = None;
                None
            }
            Ok(n) => self.buf.get(..n).map(<[u8]>::to_vec),
        }
    }
}

async fn sleep_until_opt(deadline: Option<tokio::time::Instant>) {
    match deadline {
        Some(t) => tokio::time::sleep_until(t).await,
        None => std::future::pending().await,
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_spawn_stdio_loop(
    stream_id: u64,
    mut child: Child,
    stdout_opt: Option<tokio::process::ChildStdout>,
    stderr_opt: Option<tokio::process::ChildStderr>,
    timeout_ms: Option<u64>,
    events_tx: mpsc::Sender<SpawnEvent>,
    mut signal_rx: mpsc::Receiver<i32>,
    mut cancel_rx: watch::Receiver<bool>,
) {
    let mut stdout: RawPipe<_> = RawPipe::new(stdout_opt);
    let mut stderr: RawPipe<_> = RawPipe::new(stderr_opt);

    let mut timeout_deadline = timeout_ms.map(|ms| tokio::time::Instant::now() + Duration::from_millis(ms));
    let mut escalation_deadline: Option<tokio::time::Instant> = None;
    let mut timed_out = false;
    let mut canceled = *cancel_rx.borrow();
    let mut escalate_break = false;

    while !canceled && !escalate_break && (stdout.is_open() || stderr.is_open()) {
        tokio::select! {
            changed = cancel_rx.changed() => {
                if changed.is_err() || *cancel_rx.borrow() {
                    canceled = true;
                }
            }
            sig_opt = signal_rx.recv() => {
                if let Some(sig) = sig_opt {
                    send_signal_to_child(&mut child, sig);
                }
            }
            () = sleep_until_opt(timeout_deadline), if timeout_deadline.is_some() => {
                timed_out = true;
                timeout_deadline = None;
                send_signal_to_child(&mut child, SIGTERM_NUM);
                escalation_deadline = Some(tokio::time::Instant::now() + TIMEOUT_ESCALATION_GRACE);
            }
            () = sleep_until_opt(escalation_deadline), if escalation_deadline.is_some() => {
                escalation_deadline = None;
                send_signal_to_child(&mut child, SIGKILL_NUM);
                escalate_break = true;
            }
            chunk_opt = stdout.next_chunk(), if stdout.is_open() => {
                if let Some(bytes) = chunk_opt {
                    if events_tx.send(SpawnEvent::Output(SpawnOutput {
                        stream_id,
                        is_stderr: false,
                        data_b64: BASE64_STANDARD.encode(&bytes),
                    })).await.is_err() {
                        canceled = true;
                    }
                }
            }
            chunk_opt = stderr.next_chunk(), if stderr.is_open() => {
                if let Some(bytes) = chunk_opt {
                    if events_tx.send(SpawnEvent::Output(SpawnOutput {
                        stream_id,
                        is_stderr: true,
                        data_b64: BASE64_STANDARD.encode(&bytes),
                    })).await.is_err() {
                        canceled = true;
                    }
                }
            }
        }
    }

    if canceled {
        terminate_and_reap(&mut child).await;
        return;
    }

    let status = wait_for_exit(
        &mut child,
        &mut signal_rx,
        &mut cancel_rx,
        &mut timeout_deadline,
        &mut escalation_deadline,
        &mut timed_out,
        &mut canceled,
    )
    .await;

    if canceled {
        return;
    }

    let (exit_code, signal) = status.map_or((None, None), exit_status_parts);
    let _ = events_tx
        .send(SpawnEvent::Exit(SpawnExit {
            stream_id,
            exit_code,
            signal,
            timed_out,
        }))
        .await;
}

async fn wait_for_exit(
    child: &mut Child,
    signal_rx: &mut mpsc::Receiver<i32>,
    cancel_rx: &mut watch::Receiver<bool>,
    timeout_deadline: &mut Option<tokio::time::Instant>,
    escalation_deadline: &mut Option<tokio::time::Instant>,
    timed_out: &mut bool,
    canceled: &mut bool,
) -> Option<ExitStatus> {
    loop {
        tokio::select! {
            changed = cancel_rx.changed() => {
                if changed.is_err() || *cancel_rx.borrow() {
                    *canceled = true;
                    terminate_and_reap(child).await;
                    return None;
                }
            }
            sig_opt = signal_rx.recv() => {
                if let Some(sig) = sig_opt {
                    send_signal_to_child(child, sig);
                }
            }
            () = sleep_until_opt(*timeout_deadline), if timeout_deadline.is_some() => {
                *timed_out = true;
                *timeout_deadline = None;
                send_signal_to_child(child, SIGTERM_NUM);
                *escalation_deadline = Some(tokio::time::Instant::now() + TIMEOUT_ESCALATION_GRACE);
            }
            () = sleep_until_opt(*escalation_deadline), if escalation_deadline.is_some() => {
                *escalation_deadline = None;
                send_signal_to_child(child, SIGKILL_NUM);
            }
            res = child.wait() => {
                return res.ok();
            }
        }
    }
}

async fn terminate_and_reap(child: &mut Child) {
    send_signal_to_child(child, SIGTERM_NUM);
    if tokio::time::timeout(DISCONNECT_REAP_GRACE, child.wait())
        .await
        .is_ok()
    {
        return;
    }
    send_signal_to_child(child, SIGKILL_NUM);
    let _ = child.kill().await;
    let _ = child.wait().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;
    use webnvim_protocol::Uri;

    #[test]
    fn resolve_signal_accepts_names_and_positive_numbers_and_rejects_invalid() {
        assert_eq!(resolve_signal(None), Ok(SIGTERM_NUM));
        assert_eq!(
            resolve_signal(Some(&SpawnSignal::Name("sigterm".to_owned()))),
            Ok(SIGTERM_NUM)
        );
        assert_eq!(
            resolve_signal(Some(&SpawnSignal::Name("SIGKILL".to_owned()))),
            Ok(SIGKILL_NUM)
        );
        assert_eq!(
            resolve_signal(Some(&SpawnSignal::Number(9))),
            Ok(9)
        );
        assert!(resolve_signal(Some(&SpawnSignal::Number(0))).is_err());
        assert!(resolve_signal(Some(&SpawnSignal::Number(-1))).is_err());
        assert!(resolve_signal(Some(&SpawnSignal::Name("SIGNOPE".to_owned()))).is_err());
    }

    #[tokio::test]
    async fn spawn_manager_streams_non_utf8_stdin_eof_and_cleans_up() {
        let dir = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let canon = std::fs::canonicalize(dir.path()).unwrap_or_else(|e| panic!("canon: {e}"));
        let (tx, mut rx) = mpsc::channel(64);
        let mgr = SpawnManager::new(canon.clone(), tx);

        let stream_id = mgr
            .start(SpawnStart {
                stream_id: 1,
                command: "cat".to_owned(),
                args: Vec::new(),
                cwd: Some(Uri::file(&canon.to_string_lossy()).unwrap_or_else(|e| panic!("uri: {e}"))),
                env: BTreeMap::new(),
                clear_env: false,
                timeout_ms: None,
                close_stdin: false,
                stdin_b64: None,
            })
            .await
            .unwrap_or_else(|e| panic!("start: {e}"));
        assert_eq!(stream_id, 1);

        let raw1 = [0x00_u8, 0x80, 0xff, 0x41];
        mgr.send_stdin(SpawnStdin {
            stream_id: 1,
            data_b64: BASE64_STANDARD.encode(raw1),
            eof: false,
        })
        .await
        .unwrap_or_else(|e| panic!("stdin1: {e}"));

        let raw2 = [0xfe_u8, 0x0a, 0x00];
        mgr.send_stdin(SpawnStdin {
            stream_id: 1,
            data_b64: BASE64_STANDARD.encode(raw2),
            eof: true,
        })
        .await
        .unwrap_or_else(|e| panic!("stdin2: {e}"));

        let mut out = Vec::new();
        let mut exit = None;
        while exit.is_none() {
            match tokio::time::timeout(Duration::from_secs(5), rx.recv()).await {
                Ok(Some(SpawnEvent::Output(o))) => {
                    assert!(!o.is_stderr);
                    let decoded = BASE64_STANDARD
                        .decode(&o.data_b64)
                        .unwrap_or_else(|e| panic!("b64: {e}"));
                    out.extend_from_slice(&decoded);
                }
                Ok(Some(SpawnEvent::Exit(e))) => exit = Some(e),
                other => panic!("unexpected event: {other:?}"),
            }
        }

        assert_eq!(out, [raw1.as_slice(), raw2.as_slice()].concat());
        assert_eq!(
            exit,
            Some(SpawnExit {
                stream_id: 1,
                exit_code: Some(0),
                signal: None,
                timed_out: false,
            })
        );

        // Wait briefly for TokenCleanupGuard to remove completed entry.
        for _ in 0..50 {
            if mgr.active_count() == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(mgr.active_count(), 0);
    }

    #[tokio::test]
    async fn spawn_manager_supports_initial_stdin_clear_env_and_validation() {
        let dir = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let canon = std::fs::canonicalize(dir.path()).unwrap_or_else(|e| panic!("canon: {e}"));
        let (tx, mut rx) = mpsc::channel(64);
        let mgr = SpawnManager::new(canon, tx);

        // Invalid env key rejected
        let mut bad_env = BTreeMap::new();
        bad_env.insert("A=B".to_owned(), "1".to_owned());
        let err = match mgr
            .start(SpawnStart {
                stream_id: 10,
                command: "env".to_owned(),
                args: Vec::new(),
                cwd: None,
                env: bad_env,
                clear_env: false,
                timeout_ms: None,
                close_stdin: true,
                stdin_b64: None,
            })
            .await
        {
            Err(err) => err,
            Ok(id) => panic!("expected InvalidRequest for '=' in env key, got Ok({id})"),
        };
        assert_eq!(err.error_code(), ErrorCode::InvalidRequest);

        // Invalid stdin_b64 rejected
        let err_b64 = match mgr
            .start(SpawnStart {
                stream_id: 11,
                command: "cat".to_owned(),
                args: Vec::new(),
                cwd: None,
                env: BTreeMap::new(),
                clear_env: false,
                timeout_ms: None,
                close_stdin: true,
                stdin_b64: Some("!!!not-base64!!!".to_owned()),
            })
            .await
        {
            Err(err) => err,
            Ok(id) => panic!("expected InvalidRequest for bad base64, got Ok({id})"),
        };
        assert_eq!(err_b64.error_code(), ErrorCode::InvalidRequest);

        // clear_env + env
        let mut clean_env = BTreeMap::new();
        clean_env.insert("ONLY_ME".to_owned(), "yes".to_owned());
        mgr.start(SpawnStart {
            stream_id: 12,
            command: "/usr/bin/env".to_owned(),
            args: Vec::new(),
            cwd: None,
            env: clean_env,
            clear_env: true,
            timeout_ms: None,
            close_stdin: true,
            stdin_b64: None,
        })
        .await
        .unwrap_or_else(|e| panic!("start env: {e}"));

        let mut env_out = Vec::new();
        loop {
            match tokio::time::timeout(Duration::from_secs(5), rx.recv()).await {
                Ok(Some(SpawnEvent::Output(o))) if o.stream_id == 12 => {
                    let bytes = BASE64_STANDARD
                        .decode(&o.data_b64)
                        .unwrap_or_else(|e| panic!("b64: {e}"));
                    env_out.extend_from_slice(&bytes);
                }
                Ok(Some(SpawnEvent::Exit(e))) if e.stream_id == 12 => {
                    assert_eq!(e.exit_code, Some(0));
                    break;
                }
                other => panic!("unexpected env event: {other:?}"),
            }
        }
        assert_eq!(String::from_utf8_lossy(&env_out).trim(), "ONLY_ME=yes");

        // Initial stdin_b64 + close_stdin: true writes and closes stdin immediately
        mgr.start(SpawnStart {
            stream_id: 13,
            command: "cat".to_owned(),
            args: Vec::new(),
            cwd: None,
            env: BTreeMap::new(),
            clear_env: false,
            timeout_ms: None,
            close_stdin: true,
            stdin_b64: Some(BASE64_STANDARD.encode(b"one-shot-\xff\x00")),
        })
        .await
        .unwrap_or_else(|e| panic!("start cat: {e}"));

        // Sending more stdin when close_stdin=true fails cleanly
        let closed_err = match mgr
            .send_stdin(SpawnStdin {
                stream_id: 13,
                data_b64: BASE64_STANDARD.encode(b"more"),
                eof: false,
            })
            .await
        {
            Err(err) => err,
            Ok(id) => panic!("expected stdin closed error, got Ok({id})"),
        };
        assert_eq!(closed_err.error_code(), ErrorCode::IoError);

        let mut cat_out = Vec::new();
        loop {
            match tokio::time::timeout(Duration::from_secs(5), rx.recv()).await {
                Ok(Some(SpawnEvent::Output(o))) if o.stream_id == 13 => {
                    let bytes = BASE64_STANDARD
                        .decode(&o.data_b64)
                        .unwrap_or_else(|e| panic!("b64: {e}"));
                    cat_out.extend_from_slice(&bytes);
                }
                Ok(Some(SpawnEvent::Exit(e))) if e.stream_id == 13 => {
                    assert_eq!(e.exit_code, Some(0));
                    break;
                }
                other => panic!("unexpected cat event: {other:?}"),
            }
        }
        assert_eq!(cat_out, b"one-shot-\xff\x00");
    }
}
