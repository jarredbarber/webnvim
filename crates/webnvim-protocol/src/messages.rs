use crate::Uri;
use serde::{Deserialize, Serialize};

/// JSON-RPC version tag used on all wire envelopes.
pub const JSONRPC_VERSION: &str = "2.0";

/// Compare-and-swap content identity for a file on disk.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct BaseRevision {
    pub byte_len: u64,
    pub sha256: String,
}

impl BaseRevision {
    #[must_use]
    pub fn new(byte_len: u64, sha256: impl Into<String>) -> Self {
        Self {
            byte_len,
            sha256: sha256.into(),
        }
    }
}

/// Metadata returned for `stat`, `read`, `write_cas`, `list`, and `watch` events.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileMetadata {
    pub uri: Uri,
    pub byte_len: u64,
    pub modified_unix_ms: Option<u64>,
    pub base_revision: Option<BaseRevision>,
    pub is_dir: bool,
    pub readonly: bool,
}

/// Filesystem watcher events emitted by `webnvim-daemon`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WatchEvent {
    Created {
        uri: Uri,
        metadata: Option<FileMetadata>,
    },
    Modified {
        uri: Uri,
        metadata: Option<FileMetadata>,
    },
    Removed {
        uri: Uri,
    },
}

impl WatchEvent {
    #[must_use]
    pub const fn uri(&self) -> &Uri {
        match self {
            Self::Created { uri, .. }
            | Self::Modified { uri, .. }
            | Self::Removed { uri } => uri,
        }
    }
}

/// Metadata returned when `write_cas` detects a base revision mismatch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConflictInfo {
    pub uri: Uri,
    pub expected_base: Option<BaseRevision>,
    pub current_base: Option<BaseRevision>,
    pub exists: bool,
    pub message: String,
}

/// Byte submatch range within `SearchMatch::line_text`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchSubmatch {
    pub start: u32,
    pub end: u32,
}

/// Streaming search match returned by `webnvim-daemon`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchMatch {
    pub uri: Uri,
    pub line_number: u64,
    pub column: u32,
    pub byte_offset: u64,
    pub line_text: String,
    pub submatches: Vec<SearchSubmatch>,
}

/// Request to spawn a host language server stdio stream.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LspStreamStart {
    pub stream_id: u64,
    pub language_id: String,
    pub command: String,
    pub args: Vec<String>,
    pub root_uri: Option<Uri>,
}

/// Bidirectional stdio payload chunk for an active LSP stream.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LspStreamChunk {
    pub stream_id: u64,
    pub payload: String,
    pub is_stderr: bool,
}

/// Request to terminate an active LSP stream.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LspStreamCancel {
    pub stream_id: u64,
}

/// Notification emitted when an LSP stream process exits.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LspStreamExit {
    pub stream_id: u64,
    pub exit_code: Option<i32>,
    pub reason: Option<String>,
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
    PathOutsideRoot,
    BinaryFile,
    FileTooLarge,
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
    Stat {
        uri: Uri,
    },
    Read {
        uri: Uri,
    },
    WriteCas {
        uri: Uri,
        expected_base: Option<BaseRevision>,
        content: String,
    },
    List {
        uri: Uri,
        recursive: bool,
    },
    Rename {
        from: Uri,
        to: Uri,
    },
    Remove {
        uri: Uri,
    },
    Watch {
        uri: Uri,
        recursive: bool,
    },
    Unwatch {
        uri: Uri,
    },
    Search {
        query: String,
        root: Option<Uri>,
        case_sensitive: bool,
        max_results: Option<u32>,
    },
    Exec {
        command: String,
        args: Vec<String>,
        cwd: Option<Uri>,
    },
    LspStreamStart(LspStreamStart),
    LspStreamChunk(LspStreamChunk),
    LspStreamCancel(LspStreamCancel),
    Cancel {
        target_id: RequestId,
    },
}

/// Responses and streamed events sent from `webnvim-daemon` to client.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "result", rename_all = "snake_case")]
pub enum SystemResponse {
    Stat(FileMetadata),
    Read {
        uri: Uri,
        content: String,
        base_revision: BaseRevision,
        metadata: FileMetadata,
    },
    WriteCasOk {
        uri: Uri,
        base_revision: BaseRevision,
        metadata: FileMetadata,
    },
    WriteCasConflict(ConflictInfo),
    List {
        uri: Uri,
        entries: Vec<FileMetadata>,
    },
    RenameOk {
        from: Uri,
        to: Uri,
    },
    RemoveOk {
        uri: Uri,
    },
    WatchAck {
        uri: Uri,
    },
    UnwatchAck {
        uri: Uri,
    },
    WatchEvent(WatchEvent),
    SearchMatch(SearchMatch),
    SearchDone {
        total_matches: u64,
        truncated: bool,
    },
    ExecOutput {
        stdout: String,
        stderr: String,
    },
    ExecDone {
        exit_code: Option<i32>,
    },
    LspStreamStarted {
        stream_id: u64,
    },
    LspStreamChunk(LspStreamChunk),
    LspStreamCanceled {
        stream_id: u64,
    },
    LspStreamExit(LspStreamExit),
    Canceled {
        target_id: RequestId,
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
