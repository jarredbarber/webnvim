use std::collections::BTreeMap;

use crate::Uri;
use serde::{Deserialize, Serialize};

/// JSON-RPC version tag used on all wire envelopes.
pub const JSONRPC_VERSION: &str = "2.0";

/// Signal identifier for `SpawnKill` (either POSIX signal number or signal name).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SpawnSignal {
    Number(i32),
    Name(String),
}

/// Size of a terminal in cells.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PtySize {
    pub cols: u16,
    pub rows: u16,
}

/// Request to spawn a host process with streaming stdin/stdout/stderr.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawnStart {
    pub stream_id: u64,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<Uri>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub clear_env: bool,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub close_stdin: bool,
    #[serde(default)]
    pub stdin_b64: Option<String>,
    /// Run the process as the leader of a new session on a new pseudoterminal. All output is
    /// `stdout`, and stdin `eof` hangs the terminal up. The daemon stops reading after
    /// [`PTY_WINDOW_BYTES`] of output until `spawn_consumed` reports what the client has used.
    #[serde(default)]
    pub pty: Option<PtySize>,
}

/// Output of a pseudoterminal that can be unconsumed, apart from one last chunk.
pub const PTY_WINDOW_BYTES: u32 = 256 * 1024;

/// Request to change the size of the pseudoterminal of a process.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawnResize {
    pub stream_id: u64,
    pub size: PtySize,
}

/// Output bytes of a pseudoterminal that the client has used.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawnConsumed {
    pub stream_id: u64,
    pub bytes: u32,
}

/// Stdin write and/or EOF payload for an active spawned process.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawnStdin {
    pub stream_id: u64,
    #[serde(default)]
    pub data_b64: String,
    #[serde(default)]
    pub eof: bool,
}

/// Request to deliver a signal to an active spawned process.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawnKill {
    pub stream_id: u64,
    #[serde(default)]
    pub signal: Option<SpawnSignal>,
}

/// Request to close the read end of an output of a process. A later write of the process fails
/// with `EPIPE`, as for any pipe without a reader. A pseudoterminal ignores it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawnCloseOutput {
    pub stream_id: u64,
    pub is_stderr: bool,
}

/// Byte-exact base64-encoded stdout or stderr chunk from a spawned process.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawnOutput {
    pub stream_id: u64,
    pub is_stderr: bool,
    pub data_b64: String,
}

/// Notification emitted when a spawned process terminates.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawnExit {
    pub stream_id: u64,
    pub exit_code: Option<i32>,
    pub signal: Option<i32>,
    #[serde(default)]
    pub timed_out: bool,
}

/// Notification that a process on a pseudoterminal stopped or continued.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawnState {
    pub stream_id: u64,
    pub stopped: bool,
}

/// Address of a socket on the host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SockAddr {
    Tcp { host: String, port: u16 },
    Unix { path: String },
}

/// Ids of accepted connections start here. The client chooses ids below for its own sockets.
pub const FIRST_ACCEPTED_SOCK_ID: u64 = 1 << 31;

/// The kind of a socket: a byte stream or datagrams.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SockKind {
    #[default]
    Stream,
    /// UDP. The daemon keeps the boundaries of the datagrams.
    Datagram,
}

/// Bind, listen on, or connect to an address. A `sock_listen` for an id that `sock_bind` has bound
/// listens on that socket, and a `sock_connect` for it connects from that socket. Otherwise they
/// bind and connect or listen at once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SockOpen {
    pub stream_id: u64,
    pub addr: SockAddr,
    #[serde(default)]
    pub kind: SockKind,
}

/// One datagram. Without `addr`, it goes to the address that the socket connected to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SockSend {
    pub stream_id: u64,
    #[serde(default)]
    pub addr: Option<SockAddr>,
    #[serde(default)]
    pub data_b64: String,
}

/// A datagram that a socket received.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SockDatagram {
    pub stream_id: u64,
    pub from: SockAddr,
    #[serde(default)]
    pub data_b64: String,
}

/// A socket option. The values are those that `setsockopt` takes. Seconds for the times.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SockOption {
    KeepAlive(bool),
    KeepIdle(u32),
    KeepInterval(u32),
    KeepCount(u32),
}

/// Bytes for a connection. `eof` shuts down the write side.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SockData {
    pub stream_id: u64,
    #[serde(default)]
    pub data_b64: String,
    #[serde(default)]
    pub eof: bool,
}

/// JSON-RPC request correlation identifier.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RequestId {
    Number(u64),
    Text(String),
}

/// Canonical error classification across `system` boundaries.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    InvalidRequest,
    NotFound,
    PermissionDenied,
    Conflict,
    Canceled,
    IoError,
    Internal,
}

/// Structured error response payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProtocolError {
    pub code: ErrorCode,
    pub message: String,
    pub retryable: bool,
}

/// Requests sent from client to `webnvim-daemon` over the `system` WebSocket.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "method", content = "params", rename_all = "snake_case")]
pub enum SystemRequest {
    SpawnStart(SpawnStart),
    SpawnStdin(SpawnStdin),
    SpawnKill(SpawnKill),
    SpawnResize(SpawnResize),
    SpawnConsumed(SpawnConsumed),
    SpawnCloseOutput(SpawnCloseOutput),
    SockBind(SockOpen),
    SockListen(SockOpen),
    SockConnect(SockOpen),
    SockWrite(SockData),
    SockSend(SockSend),
    SockSetOpt {
        stream_id: u64,
        option: SockOption,
    },
    SockClose { stream_id: u64 },
    /// Resolves `host` to every address, and `service` to a port. Either can be `None`.
    SockResolve {
        host: Option<String>,
        service: Option<String>,
    },
}

/// Responses and streamed events sent from `webnvim-daemon` to client.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "result", rename_all = "snake_case")]
pub enum SystemResponse {
    /// `pty_name` is the name of the slave of a pseudoterminal on the host, such as `/dev/pts/3`.
    SpawnStarted {
        stream_id: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pty_name: Option<String>,
    },
    SpawnStdinAck { stream_id: u64 },
    SpawnOutput(SpawnOutput),
    SpawnKillAck { stream_id: u64 },
    /// The process has exited, but another process still holds its stdout or stderr. More
    /// `SpawnOutput` can follow, and then `SpawnExit`. From now on, an empty `SpawnOutput` marks
    /// the end of that output.
    SpawnProcessExit(SpawnExit),
    SpawnExit(SpawnExit),
    /// A process on a pseudoterminal has stopped (`SIGSTOP`) or continued (`SIGCONT`).
    SpawnState(SpawnState),
    SpawnResizeAck { stream_id: u64 },
    SpawnConsumedAck { stream_id: u64 },
    SpawnCloseOutputAck { stream_id: u64 },
    /// A listener or connection is open. `local` is the real address.
    SockOpened {
        stream_id: u64,
        local: SockAddr,
        peer: Option<SockAddr>,
    },
    /// A socket request failed. `errno` is a POSIX name, such as `ECONNREFUSED`.
    SockFailed { stream_id: u64, errno: String },
    /// A listener accepted a connection. Its id is at least [`FIRST_ACCEPTED_SOCK_ID`].
    SockAccept {
        listener_id: u64,
        stream_id: u64,
        local: SockAddr,
        peer: SockAddr,
    },
    /// Bytes from a connection. `eof` is the end of its input.
    SockData(SockData),
    SockWriteAck { stream_id: u64 },
    /// A datagram from a socket of `sock_bind` or `sock_connect` with `kind` `datagram`.
    SockDatagram(SockDatagram),
    SockSetOptAck { stream_id: u64 },
    SockCloseAck { stream_id: u64 },
    /// `addresses` is empty if the host does not resolve. `port` is `None` if the service has no
    /// port, or none was asked for.
    SockResolved {
        addresses: Vec<String>,
        port: Option<u16>,
    },
    Error(ProtocolError),
}

/// JSON-RPC 2.0 request envelope for `SystemRequest`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SystemRequestEnvelope {
    pub jsonrpc: String,
    pub id: RequestId,
    #[serde(flatten)]
    pub request: SystemRequest,
}

impl SystemRequestEnvelope {
    #[must_use]
    pub fn new(id: RequestId, request: SystemRequest) -> Self {
        Self {
            jsonrpc: JSONRPC_VERSION.to_owned(),
            id,
            request,
        }
    }
}

/// JSON-RPC 2.0 response/notification envelope for `SystemResponse`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SystemResponseEnvelope {
    pub jsonrpc: String,
    pub id: Option<RequestId>,
    #[serde(flatten)]
    pub response: SystemResponse,
}

impl SystemResponseEnvelope {
    #[must_use]
    pub fn new(id: Option<RequestId>, response: SystemResponse) -> Self {
        Self {
            jsonrpc: JSONRPC_VERSION.to_owned(),
            id,
            response,
        }
    }
}
