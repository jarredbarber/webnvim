use std::collections::{BTreeMap, HashMap};
use std::io;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::AbortHandle;
use webnvim_protocol::{
    ErrorCode, PTY_WINDOW_BYTES, ProtocolError, PtySize, SpawnCloseOutput, SpawnConsumed, SpawnExit, SpawnKill,
    SpawnOutput, SpawnResize, SpawnSignal, SpawnStart, SpawnState, SpawnStdin, SystemResponse,
};

use crate::process_guard::{map_spawn_error, resolve_cwd, validate_command};
use crate::provider::SystemError;
use crate::task_guard::{CANCEL_REAP_TIMEOUT, DoneGuard, TokenCleanupGuard, TrackedTask};
use crate::utf8_stream::{DEFAULT_STREAM_CHUNK_SIZE, read_stream};

const STDIN_CHANNEL_CAP: usize = 256;
const CONTROL_CHANNEL_CAP: usize = 32;
/// How often the loop of a PTY process looks for a stop or continue of the process.
const PTY_STATE_POLL: Duration = Duration::from_millis(50);
const TIMEOUT_ESCALATION_GRACE: Duration = Duration::from_millis(500);
const DISCONNECT_REAP_GRACE: Duration = Duration::from_millis(250);

/// Output of a PTY that is read after its process has exited. A process in the background can
/// keep the terminal open and write without end.
const PTY_DRAIN_IDLE: Duration = Duration::from_millis(100);

/// After a process with pipes exits, its own output is still in them. Another process that holds
/// them can write without end. `ProcessExit` waits for this much silence, this much output, or
/// this much time apart from the time to send.
const EXIT_DRAIN_IDLE: Duration = Duration::from_millis(50);
const EXIT_DRAIN_MAX: Duration = Duration::from_millis(500);
const EXIT_DRAIN_BYTES: usize = 256 * 1024;

/// Unsolicited streaming events emitted by [`SpawnManager`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpawnEvent {
    Output(SpawnOutput),
    /// The process has exited, and its output is still open. `Exit` follows.
    ProcessExit(SpawnExit),
    Exit(SpawnExit),
    /// A process on a pseudoterminal stopped or continued.
    State(SpawnState),
}

impl SpawnEvent {
    #[must_use]
    pub fn into_response(self) -> SystemResponse {
        match self {
            Self::Output(output) => SystemResponse::SpawnOutput(output),
            Self::ProcessExit(exit) => SystemResponse::SpawnProcessExit(exit),
            Self::Exit(exit) => SystemResponse::SpawnExit(exit),
            Self::State(state) => SystemResponse::SpawnState(state),
        }
    }
}

struct StdinCommand {
    data: Vec<u8>,
    eof: bool,
    reply_tx: Option<oneshot::Sender<Result<(), SystemError>>>,
}

/// What the loop of a process does on request.
enum Control {
    Signal(i32),
    Resize(PtySize),
    Consumed(u32),
    /// Closes the pseudoterminal, so the kernel sends `SIGHUP` to its processes.
    Hangup,
    /// Closes the read end of a pipe.
    CloseOutput { is_stderr: bool },
}

#[derive(Clone)]
struct ActiveSpawnHandles {
    stdin_tx: Option<mpsc::Sender<StdinCommand>>,
    control_tx: mpsc::Sender<Control>,
    pty: bool,
}

type ProcessReader = Box<dyn AsyncRead + Unpin + Send>;
type ProcessWriter = Box<dyn AsyncWrite + Unpin + Send>;

/// The parts of a pseudoterminal that close it when they are dropped.
struct PtyMaster {
    /// The name of the slave on the host.
    name: Option<String>,
    #[cfg(unix)]
    resize_fd: std::os::fd::OwnedFd,
}

struct Spawned {
    child: Child,
    stdin: Option<ProcessWriter>,
    stdout: Option<ProcessReader>,
    stderr: Option<ProcessReader>,
    pty: Option<PtyMaster>,
}

type ActiveSpawnTask = TrackedTask<ActiveSpawnHandles>;

/// Manages interactive and batch host child processes. The workspace root is the default cwd.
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
        let (stream_id, _, ready_tx) = self.start_gated(req).await?;
        let _ = ready_tx.send(());
        Ok(stream_id)
    }

    /// Returns the stream id, the name of the slave of a pseudoterminal, and the gate that lets the
    /// process loop run.
    pub async fn start_gated(
        &self,
        req: SpawnStart,
    ) -> Result<(u64, Option<String>, oneshot::Sender<()>), SystemError> {
        validate_command(&req.command, &req.args).map_err(SystemError::from_protocol)?;
        validate_env(&req.env).map_err(SystemError::from_protocol)?;

        let initial_stdin = match req.stdin_b64.as_deref() {
            Some(b64) if !b64.is_empty() => Some(decode_b64(b64, "stdin_b64")?),
            Some(_) | None => None,
        };

        let resolved_cwd = resolve_cwd(&self.canon_root, req.cwd.as_ref())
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

        let spawned = match req.pty {
            Some(size) => spawn_on_pty(&req, size, &resolved_cwd)?,
            None => spawn_on_pipes(&req, need_stdin_pipe, &resolved_cwd)?,
        };

        let Spawned {
            child,
            stdin,
            stdout,
            stderr,
            pty,
        } = spawned;
        let is_pty = pty.is_some();
        let pty_name = pty.as_ref().and_then(|pty| pty.name.clone());
        let mut stdin_task = None;
        let stdin_tx = if need_stdin_pipe {
            let (tx, rx) = mpsc::channel::<StdinCommand>(STDIN_CHANNEL_CAP);
            if let Some(initial_bytes) = initial_stdin {
                let _ = tx.try_send(StdinCommand {
                    data: initial_bytes,
                    eof: req.close_stdin,
                    reply_tx: None,
                });
            }
            stdin_task = Some(tokio::spawn(run_stdin_loop(stdin, rx)).abort_handle());
            if req.close_stdin { None } else { Some(tx) }
        } else {
            None
        };

        let (control_tx, control_rx) = mpsc::channel::<Control>(CONTROL_CHANNEL_CAP);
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
            let process = ProcessLoop {
                stream_id,
                pid: child.id(),
                child,
                stdout: RawPipe::new(stdout),
                stderr: RawPipe::new(stderr),
                pty,
                stdin_task,
                credit: i64::from(PTY_WINDOW_BYTES),
                events_tx,
                control_rx,
                cancel_rx,
                timeout_deadline: timeout_ms
                    .map(|ms| tokio::time::Instant::now() + Duration::from_millis(ms)),
                escalation_deadline: None,
                timed_out: false,
            };
            process.run()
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
                    control_tx,
                    pty: is_pty,
                },
            },
        );
        drop(guard);

        Ok((stream_id, pty_name, ready_tx))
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

        let handles = self.handles(req.stream_id)?;
        if handles.pty && req.eof {
            // Not through the stdin queue, which waits while the process does not read.
            handles.control_tx.try_send(Control::Hangup).map_err(|_| {
                stdin_closed_error(req.stream_id)
            })?;
            let (reply_tx, reply_rx) = oneshot::channel();
            let _ = reply_tx.send(Ok(()));
            return Ok((req.stream_id, reply_rx));
        }
        let stdin_tx = handles
            .stdin_tx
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
        self.control(req.stream_id, Control::Signal(sig)).await
    }

    pub async fn resize(&self, req: SpawnResize) -> Result<u64, SystemError> {
        validate_pty_size(req.size).map_err(SystemError::from_protocol)?;
        self.control(req.stream_id, Control::Resize(req.size)).await
    }

    pub async fn consumed(&self, req: SpawnConsumed) -> Result<u64, SystemError> {
        self.control(req.stream_id, Control::Consumed(req.bytes))
            .await
    }

    pub async fn close_output(&self, req: SpawnCloseOutput) -> Result<u64, SystemError> {
        let control = Control::CloseOutput {
            is_stderr: req.is_stderr,
        };
        self.control(req.stream_id, control).await
    }

    fn handles(&self, stream_id: u64) -> Result<ActiveSpawnHandles, SystemError> {
        self.streams
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&stream_id)
            .map(|entry| entry.extra.clone())
            .ok_or_else(|| {
                SystemError::from_protocol(ProtocolError {
                    code: ErrorCode::NotFound,
                    message: format!("spawn stream {stream_id} not found"),
                    retryable: false,
                })
            })
    }

    async fn control(&self, stream_id: u64, control: Control) -> Result<u64, SystemError> {
        let control_tx = self.handles(stream_id)?.control_tx;
        control_tx.send(control).await.map_err(|_| {
            SystemError::from_protocol(ProtocolError {
                code: ErrorCode::NotFound,
                message: format!("spawn stream {stream_id} already exited"),
                retryable: false,
            })
        })?;
        Ok(stream_id)
    }

    pub async fn shutdown_all(&self) {
        let streams: Vec<ActiveSpawnTask> = {
            let mut guard = self
                .streams
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.drain().map(|(_, s)| s).collect()
        };

        // Cancel all first, so that their grace periods run at the same time.
        for stream in &streams {
            let _ = stream.cancel_tx.send(true);
        }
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
        "WINCH" => Some(libc::SIGWINCH),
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
fn send_signal_to_child(child: &mut Child, pid: Option<u32>, sig: i32) {
    let Some(pid) = pid else {
        return;
    };
    let Ok(pid_i32) = i32::try_from(pid) else {
        return;
    };
    if pid_i32 <= 0 {
        return;
    }
    // SAFETY: `pid_i32` is the group of a child spawned with `process_group(0)` or on a new
    // session. The child can be reaped while other members of the group still hold its pipes.
    let pg_res = unsafe { libc::kill(-pid_i32, sig) };
    if pg_res != 0 && child.id().is_some() {
        // SAFETY: fallback to signaling the direct child PID if process group signaling failed.
        let _ = unsafe { libc::kill(pid_i32, sig) };
    }
}

#[cfg(not(unix))]
fn send_signal_to_child(child: &mut Child, _pid: Option<u32>, _sig: i32) {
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

fn spawn_on_pipes(
    req: &SpawnStart,
    need_stdin_pipe: bool,
    cwd: &Path,
) -> Result<Spawned, SystemError> {
    let mut cmd = Command::new(&req.command);
    cmd.args(&req.args)
        .current_dir(cwd)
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
    cmd.envs(&req.env);

    #[cfg(unix)]
    cmd.process_group(0);

    let mut child = cmd
        .spawn()
        .map_err(|err| SystemError::from_protocol(map_spawn_error(&req.command, &err)))?;

    Ok(Spawned {
        stdin: child.stdin.take().map(|s| Box::new(s) as ProcessWriter),
        stdout: child.stdout.take().map(|s| Box::new(s) as ProcessReader),
        stderr: child.stderr.take().map(|s| Box::new(s) as ProcessReader),
        child,
        pty: None,
    })
}

fn validate_pty_size(size: PtySize) -> Result<(), ProtocolError> {
    if size.cols == 0 || size.rows == 0 {
        return Err(ProtocolError {
            code: ErrorCode::InvalidRequest,
            message: "a terminal needs at least one column and one row".to_owned(),
            retryable: false,
        });
    }
    Ok(())
}

/// Variables that describe the terminal of the daemon, not the new one. This is the list that
/// Neovim removes for a `pty` job. The client sets the ones that it wants.
#[cfg(unix)]
const PTY_IGNORED_ENV: [&str; 5] = ["COLUMNS", "LINES", "TERMCAP", "COLORTERM", "COLORFGBG"];

#[cfg(unix)]
fn spawn_on_pty(req: &SpawnStart, size: PtySize, cwd: &Path) -> Result<Spawned, SystemError> {
    use std::os::fd::AsFd as _;

    validate_pty_size(size).map_err(SystemError::from_protocol)?;
    let pty_error = |err: &dyn std::fmt::Display| {
        SystemError::from_protocol(ProtocolError {
            code: ErrorCode::IoError,
            message: format!("failed to open a pseudoterminal: {err}"),
            retryable: false,
        })
    };
    let (pty, pts) = pty_process::open().map_err(|e| pty_error(&e))?;
    pty.resize(pty_process::Size::new(size.rows, size.cols))
        .map_err(|e| pty_error(&e))?;
    // So that erase in canonical mode removes a whole UTF-8 character.
    let mut termios = rustix::termios::tcgetattr(&pts).map_err(|e| pty_error(&e))?;
    termios.input_modes |= rustix::termios::InputModes::IUTF8;
    rustix::termios::tcsetattr(&pts, rustix::termios::OptionalActions::Now, &termios)
        .map_err(|e| pty_error(&e))?;
    let resize_fd = pty
        .as_fd()
        .try_clone_to_owned()
        .map_err(|e| pty_error(&e))?;
    let pty_name = rustix::pty::ptsname(&resize_fd, Vec::new())
        .ok()
        .and_then(|name| name.into_string().ok());

    let mut cmd = pty_process::Command::new(&req.command)
        .args(&req.args)
        .current_dir(cwd)
        .kill_on_drop(true);
    if req.clear_env {
        cmd = cmd.env_clear();
    }
    for key in PTY_IGNORED_ENV {
        cmd = cmd.env_remove(key);
    }
    // Reset `SIGHUP` so a parent with `SIG_IGN` (such as a background runner or `nohup`) does not
    // prevent PTY hangup when the master fd closes.
    // SAFETY: `libc::signal` with `SIG_DFL` is async-signal-safe and does not allocate or touch
    // locks between `fork` and `exec`.
    cmd = unsafe {
        cmd.pre_exec(|| {
            if libc::signal(libc::SIGHUP, libc::SIG_DFL) == libc::SIG_ERR {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        })
    };
    let child = cmd.envs(&req.env).spawn(pts).map_err(|err| match err {
        pty_process::Error::Io(err) => {
            SystemError::from_protocol(map_spawn_error(&req.command, &err))
        }
        err => pty_error(&err),
    })?;

    let (reader, writer) = pty.into_split();
    Ok(Spawned {
        child,
        stdin: Some(Box::new(writer)),
        stdout: Some(Box::new(reader)),
        stderr: None,
        pty: Some(PtyMaster {
            name: pty_name,
            resize_fd,
        }),
    })
}

#[cfg(not(unix))]
fn spawn_on_pty(_: &SpawnStart, _: PtySize, _: &Path) -> Result<Spawned, SystemError> {
    Err(SystemError::from_protocol(ProtocolError {
        code: ErrorCode::InvalidRequest,
        message: "pseudoterminals need a Unix host".to_owned(),
        retryable: false,
    }))
}

async fn run_stdin_loop(
    mut stdin_opt: Option<ProcessWriter>,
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

    fn close(&mut self) {
        self.reader = None;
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

/// Streams the output of one process and reports its exit.
struct ProcessLoop {
    stream_id: u64,
    /// Also the process group, which can outlive the reaped child while it holds a pipe.
    pid: Option<u32>,
    child: Child,
    stdout: RawPipe<ProcessReader>,
    stderr: RawPipe<ProcessReader>,
    pty: Option<PtyMaster>,
    stdin_task: Option<AbortHandle>,
    /// PTY output that the client can still take. See [`PTY_WINDOW_BYTES`].
    credit: i64,
    events_tx: mpsc::Sender<SpawnEvent>,
    control_rx: mpsc::Receiver<Control>,
    cancel_rx: watch::Receiver<bool>,
    timeout_deadline: Option<tokio::time::Instant>,
    escalation_deadline: Option<tokio::time::Instant>,
    timed_out: bool,
}

impl ProcessLoop {
    async fn run(mut self) {
        let is_pty = self.pty.is_some();
        let mut canceled = *self.cancel_rx.borrow();
        let mut status: Option<ExitStatus> = None;
        let mut exited = false;
        let mut drain_budget = i64::from(PTY_WINDOW_BYTES);
        let mut drain: Option<Drain> = None;
        // `ProcessExit` is sent. An empty output then marks the end of a pipe.
        let mut reported = false;

        // A process with pipes ends when they close and it exits. A PTY ends when its leader exits.
        while !canceled && (!exited || self.stdout.is_open() || self.stderr.is_open()) {
            let readable = !is_pty || self.credit > 0;
            tokio::select! {
                changed = self.cancel_rx.changed() => {
                    if changed.is_err() || *self.cancel_rx.borrow() {
                        canceled = true;
                    }
                }
                Some(control) = self.control_rx.recv() => self.control(control),
                () = sleep_until_opt(self.timeout_deadline), if self.timeout_deadline.is_some() => {
                    self.timed_out = true;
                    self.timeout_deadline = None;
                    send_signal_to_child(&mut self.child, self.pid, SIGTERM_NUM);
                    self.escalation_deadline =
                        Some(tokio::time::Instant::now() + TIMEOUT_ESCALATION_GRACE);
                }
                () = sleep_until_opt(self.escalation_deadline), if self.escalation_deadline.is_some() => {
                    self.escalation_deadline = None;
                    send_signal_to_child(&mut self.child, self.pid, SIGKILL_NUM);
                    // Another process can keep a pipe open.
                    self.stdout.close();
                    self.stderr.close();
                }
                // A new sleep for each turn, as for `PTY_DRAIN_IDLE`. Output does not delay it long.
                () = tokio::time::sleep(PTY_STATE_POLL), if is_pty && !exited => {
                    for stopped in self.take_state_changes() {
                        let state = SpawnState { stream_id: self.stream_id, stopped };
                        canceled |= self.events_tx.send(SpawnEvent::State(state)).await.is_err();
                    }
                }
                res = self.child.wait(), if !exited => {
                    exited = true;
                    status = res.ok();
                    if !is_pty {
                        drain = Some(Drain::new());
                    }
                }
                () = sleep_until_opt(drain.as_ref().map(Drain::deadline)), if drain.is_some() => {
                    drain = None;
                    reported = true;
                    let exit = self.exit(status);
                    canceled |= self.events_tx.send(SpawnEvent::ProcessExit(exit)).await.is_err();
                    for (is_stderr, open) in
                        [(false, self.stdout.is_open()), (true, self.stderr.is_open())]
                    {
                        if !open {
                            canceled |= !self.send(is_stderr, &[]).await;
                        }
                    }
                }
                // A new sleep for each turn of the loop, so it counts only idle time in which
                // the output can be read.
                () = tokio::time::sleep(PTY_DRAIN_IDLE), if exited && is_pty && readable => {
                    self.stdout.close();
                }
                chunk = self.stdout.next_chunk(), if readable && self.stdout.is_open() => {
                    let bytes = chunk.unwrap_or_default();
                    if reported || !bytes.is_empty() {
                        let used = i64::try_from(bytes.len()).unwrap_or(i64::MAX);
                        self.credit = self.credit.saturating_sub(used);
                        if exited && is_pty {
                            drain_budget = drain_budget.saturating_sub(used);
                            if drain_budget <= 0 {
                                self.stdout.close();
                            }
                        }
                        let start = tokio::time::Instant::now();
                        canceled |= !self.send(false, &bytes).await;
                        if let Some(drain) = &mut drain {
                            drain.sent(bytes.len(), start);
                        }
                    }
                }
                chunk = self.stderr.next_chunk(), if self.stderr.is_open() => {
                    let bytes = chunk.unwrap_or_default();
                    if reported || !bytes.is_empty() {
                        let start = tokio::time::Instant::now();
                        canceled |= !self.send(true, &bytes).await;
                        if let Some(drain) = &mut drain {
                            drain.sent(bytes.len(), start);
                        }
                    }
                }
            }
        }

        if canceled {
            self.hangup();
            terminate_and_reap(&mut self.child, self.pid).await;
            return;
        }

        self.hangup();
        let exit = self.exit(status);
        let _ = self.events_tx.send(SpawnEvent::Exit(exit)).await;
    }

    /// Takes the stops and continues of the process since the last call. This is a poll and not a
    /// blocking wait, because a blocked `waitid` does not wake for `SIGCONT` on macOS, and a
    /// blocked thread cannot be canceled.
    #[cfg(unix)]
    fn take_state_changes(&self) -> Vec<bool> {
        use rustix::process::{Pid, WaitId, WaitIdOptions, waitid};

        let Some(pid) = self.pid.and_then(|pid| i32::try_from(pid).ok()).and_then(Pid::from_raw)
        else {
            return Vec::new();
        };
        // Without `EXITED`, this call leaves the exit for the reaper of tokio.
        let options = WaitIdOptions::STOPPED | WaitIdOptions::CONTINUED | WaitIdOptions::NOHANG;
        let mut changes = Vec::new();
        while let Ok(Some(status)) = waitid(WaitId::Pid(pid), options) {
            if status.stopped() || status.continued() {
                changes.push(status.stopped());
            } else {
                break;
            }
        }
        changes
    }

    #[cfg(not(unix))]
    fn take_state_changes(&self) -> Vec<bool> {
        Vec::new()
    }

    fn exit(&self, status: Option<ExitStatus>) -> SpawnExit {
        let (exit_code, signal) = status.map_or((None, None), exit_status_parts);
        SpawnExit {
            stream_id: self.stream_id,
            exit_code,
            signal,
            timed_out: self.timed_out,
        }
    }

    async fn send(&mut self, is_stderr: bool, bytes: &[u8]) -> bool {
        self.events_tx
            .send(SpawnEvent::Output(SpawnOutput {
                stream_id: self.stream_id,
                is_stderr,
                data_b64: BASE64_STANDARD.encode(bytes),
            }))
            .await
            .is_ok()
    }

    fn control(&mut self, control: Control) {
        match control {
            Control::Signal(sig) => send_signal_to_child(&mut self.child, self.pid, sig),
            Control::Resize(size) => {
                #[cfg(unix)]
                if let Some(pty) = &self.pty {
                    // The kernel sends `SIGWINCH`. There is nothing to do if this fails.
                    let _ = rustix::termios::tcsetwinsize(
                        &pty.resize_fd,
                        rustix::termios::Winsize {
                            ws_row: size.rows,
                            ws_col: size.cols,
                            ws_xpixel: 0,
                            ws_ypixel: 0,
                        },
                    );
                }
                #[cfg(not(unix))]
                let _ = size;
            }
            Control::Consumed(bytes) => {
                self.credit = self
                    .credit
                    .saturating_add(i64::from(bytes))
                    .min(i64::from(PTY_WINDOW_BYTES));
            }
            Control::Hangup => self.hangup(),
            Control::CloseOutput { is_stderr } if self.pty.is_none() => {
                if is_stderr {
                    self.stderr.close();
                } else {
                    self.stdout.close();
                }
            }
            Control::CloseOutput { .. } => {}
        }
    }

    /// Drops every handle of the pseudoterminal master. Does nothing for pipes.
    fn hangup(&mut self) {
        if self.pty.take().is_none() {
            return;
        }
        self.stdout.close();
        if let Some(task) = self.stdin_task.take() {
            task.abort();
        }
    }
}

/// The read of the last output of a process with pipes, before `ProcessExit`.
struct Drain {
    idle_end: tokio::time::Instant,
    end: tokio::time::Instant,
    bytes_left: usize,
}

impl Drain {
    fn new() -> Self {
        let now = tokio::time::Instant::now();
        Self {
            idle_end: now + EXIT_DRAIN_IDLE,
            end: now + EXIT_DRAIN_MAX,
            bytes_left: EXIT_DRAIN_BYTES,
        }
    }

    fn deadline(&self) -> tokio::time::Instant {
        self.idle_end.min(self.end)
    }

    /// Counts output whose send began at `start`. A slow client does not shorten the read.
    fn sent(&mut self, len: usize, start: tokio::time::Instant) {
        // The deadline must not move again after the byte limit.
        if self.bytes_left == 0 {
            return;
        }
        let now = tokio::time::Instant::now();
        self.idle_end = now + EXIT_DRAIN_IDLE;
        self.end += now - start;
        self.bytes_left = self.bytes_left.saturating_sub(len);
        if self.bytes_left == 0 {
            self.end = now;
        }
    }
}

async fn terminate_and_reap(child: &mut Child, pid: Option<u32>) {
    send_signal_to_child(child, pid, SIGTERM_NUM);
    // Not `wait`: other members of the group can outlive the leader, and an unreaped leader keeps
    // the group ID reserved.
    tokio::time::sleep(DISCONNECT_REAP_GRACE).await;
    send_signal_to_child(child, pid, SIGKILL_NUM);
    let _ = child.kill().await;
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
                pty: None,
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
                pty: None,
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
                pty: None,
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
            pty: None,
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
            pty: None,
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

    #[tokio::test]
    async fn spawn_manager_reports_exit_while_output_is_held_and_closes_read_ends() {
        // A holder that is never silent for `EXIT_DRAIN_IDLE`, and one that never pauses.
        report_exit_while_output_is_held("while echo x; do sleep 0.02; done").await;
        report_exit_while_output_is_held("exec yes").await;
    }

    async fn report_exit_while_output_is_held(holder: &str) {
        let dir = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let canon = std::fs::canonicalize(dir.path()).unwrap_or_else(|e| panic!("canon: {e}"));
        let (tx, mut rx) = mpsc::channel(64);
        let mgr = SpawnManager::new(canon, tx);
        // The background child holds stdout and writes to it until a write fails. Its stderr is
        // closed, so the end of stderr comes first.
        mgr.start(SpawnStart {
            stream_id: 1,
            command: "sh".to_owned(),
            args: vec![
                "-c".to_owned(),
                format!("(exec 2>&-; {holder}) & exit 3"),
            ],
            cwd: None,
            env: BTreeMap::new(),
            clear_env: false,
            timeout_ms: None,
            close_stdin: true,
            stdin_b64: None,
            pty: None,
        })
        .await
        .unwrap_or_else(|e| panic!("start: {e}"));

        // Output never stops, so a bound on each event alone would not end the test.
        let end = tokio::time::Instant::now() + Duration::from_secs(5);
        let mut next = async || {
            assert!(tokio::time::Instant::now() < end, "too slow");
            tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap_or_else(|e| panic!("no event: {e}"))
        };
        let status = SpawnExit {
            stream_id: 1,
            exit_code: Some(3),
            signal: None,
            timed_out: false,
        };
        let mut reported = false;
        let mut stderr_end = false;
        while !(reported && stderr_end) {
            match next().await {
                Some(SpawnEvent::ProcessExit(exit)) => {
                    assert_eq!(exit, status);
                    reported = true;
                }
                Some(SpawnEvent::Output(o)) if o.is_stderr => {
                    assert!(reported && o.data_b64.is_empty());
                    stderr_end = true;
                }
                Some(SpawnEvent::Output(_)) => {}
                other => panic!("unexpected event: {other:?}"),
            }
        }

        mgr.close_output(SpawnCloseOutput {
            stream_id: 1,
            is_stderr: false,
        })
        .await
        .unwrap_or_else(|e| panic!("close: {e}"));
        loop {
            match next().await {
                Some(SpawnEvent::Exit(exit)) => {
                    assert_eq!(exit, status);
                    break;
                }
                Some(SpawnEvent::Output(_)) => {}
                other => panic!("unexpected event: {other:?}"),
            }
        }
    }

    #[cfg(unix)]
    fn pty_start(stream_id: u64, script: &str) -> SpawnStart {
        SpawnStart {
            stream_id,
            command: "sh".to_owned(),
            args: vec!["-c".to_owned(), script.to_owned()],
            cwd: None,
            env: BTreeMap::new(),
            clear_env: false,
            timeout_ms: None,
            close_stdin: false,
            stdin_b64: None,
            pty: Some(PtySize { cols: 80, rows: 24 }),
        }
    }

    #[cfg(unix)]
    async fn next_event(rx: &mut mpsc::Receiver<SpawnEvent>) -> SpawnEvent {
        tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .unwrap_or_else(|e| panic!("no event: {e}"))
            .unwrap_or_else(|| panic!("events ended"))
    }

    /// The next event that is not output.
    #[cfg(unix)]
    async fn next_state_or_exit(rx: &mut mpsc::Receiver<SpawnEvent>) -> SpawnEvent {
        loop {
            match next_event(rx).await {
                SpawnEvent::Output(_) => {}
                other => return other,
            }
        }
    }

    #[cfg(unix)]
    async fn kill_with(mgr: &SpawnManager, stream_id: u64, name: &str) {
        mgr.kill(SpawnKill {
            stream_id,
            signal: Some(SpawnSignal::Name(name.to_owned())),
        })
        .await
        .unwrap_or_else(|e| panic!("kill {name}: {e}"));
    }

    #[cfg(unix)]
    async fn pid_of(rx: &mut mpsc::Receiver<SpawnEvent>) -> i32 {
        let mut text = String::new();
        loop {
            if let SpawnEvent::Output(o) = next_event(rx).await {
                let bytes = BASE64_STANDARD.decode(&o.data_b64).unwrap_or_default();
                text.push_str(&String::from_utf8_lossy(&bytes));
                if let Some(line) = text.lines().next().filter(|_| text.contains('\n')) {
                    return line.trim().parse().unwrap_or_else(|e| panic!("pid {line:?}: {e}"));
                }
            }
        }
    }

    #[cfg(unix)]
    async fn wait_until_gone(pid: i32) {
        for _ in 0..100 {
            // SAFETY: signal 0 only checks that the process exists.
            if unsafe { libc::kill(pid, 0) } != 0 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("process {pid} is still there");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pty_spawn_reports_the_slave_name_and_each_stop_and_continue_once() {
        let tmp = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let canon = tmp.path().canonicalize().unwrap_or_else(|e| panic!("canon: {e}"));
        let (tx, mut rx) = mpsc::channel(64);
        let mgr = SpawnManager::new(canon, tx);

        let (_, name, ready) = mgr
            .start_gated(pty_start(1, "echo $$; read x"))
            .await
            .unwrap_or_else(|e| panic!("start: {e}"));
        let _ = ready.send(());
        let name = name.unwrap_or_else(|| panic!("no pty name"));
        assert!(name.starts_with('/') && Path::new(&name).exists(), "{name}");
        pid_of(&mut rx).await;

        let state = |stopped| SpawnEvent::State(SpawnState { stream_id: 1, stopped });
        for _ in 0..2 {
            kill_with(&mgr, 1, "STOP").await;
            assert_eq!(next_state_or_exit(&mut rx).await, state(true));
            kill_with(&mgr, 1, "CONT").await;
            assert_eq!(next_state_or_exit(&mut rx).await, state(false));
        }

        // Nothing repeats, and the exit still arrives with its signal.
        tokio::time::sleep(PTY_STATE_POLL * 4).await;
        kill_with(&mgr, 1, "TERM").await;
        match next_state_or_exit(&mut rx).await {
            SpawnEvent::Exit(exit) => assert_eq!(exit.signal, Some(SIGTERM_NUM)),
            other => panic!("unexpected event: {other:?}"),
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_process_without_a_pty_has_no_name_and_no_state_events() {
        let tmp = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let canon = tmp.path().canonicalize().unwrap_or_else(|e| panic!("canon: {e}"));
        let (tx, mut rx) = mpsc::channel(64);
        let mgr = SpawnManager::new(canon, tx);
        let mut start = pty_start(2, "exec sleep 30");
        start.pty = None;
        let (_, name, ready) = mgr
            .start_gated(start)
            .await
            .unwrap_or_else(|e| panic!("start: {e}"));
        let _ = ready.send(());
        assert_eq!(name, None);
        kill_with(&mgr, 2, "STOP").await;
        tokio::time::sleep(PTY_STATE_POLL * 4).await;
        kill_with(&mgr, 2, "CONT").await;
        tokio::time::sleep(PTY_STATE_POLL * 4).await;
        kill_with(&mgr, 2, "TERM").await;
        loop {
            match next_event(&mut rx).await {
                SpawnEvent::State(state) => panic!("unexpected {state:?}"),
                SpawnEvent::Exit(exit) => {
                    assert_eq!(exit.signal, Some(SIGTERM_NUM));
                    break;
                }
                _ => {}
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn hangup_and_shutdown_end_a_stopped_pty_process() {
        let tmp = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let canon = tmp.path().canonicalize().unwrap_or_else(|e| panic!("canon: {e}"));
        let (tx, mut rx) = mpsc::channel(64);
        let mgr = SpawnManager::new(canon, tx);
        // A shell that waits in `read` has no `exec` that a stop could meet on macOS.
        let script = "trap '' TERM; echo $$; read x";

        // Closing the terminal sends `SIGHUP` and `SIGCONT` to the session leader.
        mgr.start(pty_start(3, script))
            .await
            .unwrap_or_else(|e| panic!("start: {e}"));
        let pid = pid_of(&mut rx).await;
        kill_with(&mgr, 3, "STOP").await;
        assert!(matches!(next_state_or_exit(&mut rx).await, SpawnEvent::State(_)));
        mgr.send_stdin(SpawnStdin {
            stream_id: 3,
            data_b64: String::new(),
            eof: true,
        })
        .await
        .unwrap_or_else(|e| panic!("hangup: {e}"));
        loop {
            if let SpawnEvent::Exit(exit) = next_event(&mut rx).await {
                assert_eq!(exit.signal, Some(libc::SIGHUP));
                break;
            }
        }
        wait_until_gone(pid).await;

        // A stop of the daemon kills it.
        mgr.start(pty_start(4, script))
            .await
            .unwrap_or_else(|e| panic!("start: {e}"));
        let pid = pid_of(&mut rx).await;
        kill_with(&mgr, 4, "STOP").await;
        assert!(matches!(next_state_or_exit(&mut rx).await, SpawnEvent::State(_)));
        mgr.shutdown_all().await;
        wait_until_gone(pid).await;
        assert_eq!(mgr.active_count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn pty_hangup_succeeds_when_parent_ignores_sighup() {
        use std::os::unix::process::CommandExt as _;

        let exe = std::env::current_exe().unwrap_or_else(|e| panic!("current_exe: {e}"));
        let test_name = "spawn_service::tests::hangup_and_shutdown_end_a_stopped_pty_process";
        let mut cmd = std::process::Command::new(exe);
        cmd.args(["--exact", test_name]);
        // SAFETY: `libc::signal` with `SIG_IGN` is async-signal-safe and runs only in the forked
        // child before `exec`, leaving this test runner's signal dispositions unchanged.
        unsafe {
            cmd.pre_exec(|| {
                if libc::signal(libc::SIGHUP, libc::SIG_IGN) == libc::SIG_ERR {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let output = cmd.output().unwrap_or_else(|e| panic!("run child test: {e}"));
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success(),
            "child test failed ({}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
            output.status
        );
        assert!(
            stdout.contains(&format!("test {test_name} ... ok")),
            "expected child test to run and pass:\nstdout:\n{stdout}\nstderr:\n{stderr}"
        );
    }
}
