pub mod msgpack;

use serde::{Deserialize, Serialize};

/// Default HTTP/WebSocket bind host.
pub const DEFAULT_HOST: &str = "127.0.0.1";

/// Default HTTP/WebSocket bind port.
pub const DEFAULT_PORT: u16 = 3000;

/// Default initial terminal columns before client viewport measurement.
pub const DEFAULT_COLS: u16 = 80;

/// Default initial terminal rows before client viewport measurement.
pub const DEFAULT_ROWS: u16 = 24;

/// Primary WebSocket endpoint for single-session or active-session Msgpack-RPC.
pub const WS_ROUTE: &str = "/ws";

/// Session-scoped WebSocket endpoint (Axum route pattern).
pub const WS_SESSION_ROUTE: &str = "/ws/session/{id}";

/// Prefix for session-scoped WebSocket URLs.
pub const WS_SESSION_PREFIX: &str = "/ws/session";

/// Default WebSocket Ping/Pong heartbeat interval in seconds (stays well under 100s tunnel timeouts).
pub const DEFAULT_WS_HEARTBEAT_SECS: u64 = 25;

/// Health check endpoint.
pub const HEALTH_ROUTE: &str = "/api/health";

/// Settings REST endpoint.
pub const SETTINGS_ROUTE: &str = "/api/settings";

/// Sessions REST endpoint.
pub const SESSIONS_ROUTE: &str = "/api/sessions";

/// Session item REST endpoint (Axum route pattern).
pub const SESSION_ROUTE: &str = "/api/sessions/{id}";

/// Inline images REST endpoint.
pub const IMAGES_ROUTE: &str = "/api/images";

/// Directory listing REST endpoint.
pub const FILES_ROUTE: &str = "/api/files";

/// Fuzzy file search REST endpoint.
pub const FILES_SEARCH_ROUTE: &str = "/api/files/search";

/// Session buffers REST endpoint (Axum route pattern).
pub const SESSION_BUFFERS_ROUTE: &str = "/api/sessions/{id}/buffers";

/// Open file or switch buffer in an existing session REST endpoint (Axum route pattern).
pub const SESSION_OPEN_ROUTE: &str = "/api/sessions/{id}/open";

/// Preview SPA route prefix and Axum route pattern.
pub const PREVIEW_PAGE_PREFIX: &str = "/p";
pub const PREVIEW_PAGE_ROUTE: &str = "/p/{*path}";

/// Preview content REST endpoint.
pub const PREVIEW_CONTENT_ROUTE: &str = "/api/preview/content";

/// Preview relative asset REST endpoint.
pub const PREVIEW_ASSET_ROUTE: &str = "/api/preview/asset";

/// Preview live-reload Server-Sent Events endpoint.
pub const PREVIEW_EVENTS_ROUTE: &str = "/api/preview/events";

/// Msgpack-RPC message type tags.
pub const RPC_REQUEST: u64 = 0;
pub const RPC_RESPONSE: u64 = 1;
pub const RPC_NOTIFICATION: u64 = 2;

/// Standard Neovim Msgpack-RPC method names.
pub const NVIM_UI_ATTACH: &str = "nvim_ui_attach";
pub const NVIM_UI_DETACH: &str = "nvim_ui_detach";
pub const NVIM_UI_TRY_RESIZE: &str = "nvim_ui_try_resize";
pub const NVIM_INPUT: &str = "nvim_input";
pub const NVIM_INPUT_MOUSE: &str = "nvim_input_mouse";
pub const NVIM_COMMAND: &str = "nvim_command";
pub const NVIM_EVAL: &str = "nvim_eval";
pub const NVIM_EXEC_LUA: &str = "nvim_exec_lua";
pub const NVIM_GET_MODE: &str = "nvim_get_mode";
pub const REDRAW_METHOD: &str = "redraw";

/// Environment variable exposed to every spawned Neovim process (`WEBNVIM=1`).
pub const WEBNVIM_ENV_VAR: &str = "WEBNVIM";

/// Custom webnvim RPC notification identifiers (shared contract with Lua companion).
pub const NOTIFY_CLIPBOARD_SET: &str = "webnvim_clipboard_set";
pub const NOTIFY_IMAGE: &str = "webnvim_image";
pub const NOTIFY_PREVIEW: &str = "webnvim_preview";
pub const NOTIFY_MODE: &str = "webnvim_mode";
pub const NOTIFY_SPLIT_ZOOM: &str = "webnvim_split_zoom";
pub const NOTIFY_BUF_SYNC: &str = "webnvim_buf_sync";

/// Custom webnvim RPC request identifiers (shared contract with Lua companion).
pub const REQUEST_CLIPBOARD_GET: &str = "webnvim_clipboard_get";

/// Buffer sync action identifiers for `NOTIFY_BUF_SYNC` (`webnvim_buf_sync`) notifications.
pub const BUF_SYNC_ACTION_SNAPSHOT: &str = "snapshot";
pub const BUF_SYNC_ACTION_LINES: &str = "lines";
pub const BUF_SYNC_ACTION_DETACH: &str = "detach";
pub const BUF_SYNC_ACTION_RESYNC: &str = "resync";

/// Image placement action identifiers for `NOTIFY_IMAGE` (`webnvim_image`) notifications.
pub const IMAGE_ACTION_PLACE: &str = "place";
pub const IMAGE_ACTION_UPDATE: &str = "update";
pub const IMAGE_ACTION_CLEAR: &str = "clear";
pub const IMAGE_ACTION_SYNC: &str = "sync";

/// Preview event identifiers for `NOTIFY_PREVIEW` (`webnvim_preview`) notifications.
pub const PREVIEW_EVENT_CHANGE: &str = "change";
pub const PREVIEW_EVENT_SAVE: &str = "save";

/// Event kind for `NOTIFY_PREVIEW` (`webnvim_preview`) payloads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PreviewEventKind {
    Change,
    Save,
}

/// Action kind for `NOTIFY_BUF_SYNC` (`webnvim_buf_sync`) payloads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BufSyncAction {
    Snapshot,
    Lines,
    Detach,
    Resync,
}

/// Structured RPC payload emitted by `lua/webnvim/buf_sync.lua` over `NOTIFY_BUF_SYNC` (`webnvim_buf_sync`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BufSyncNotificationPayload {
    pub action: BufSyncAction,
    pub bufnr: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changedtick: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_changedtick: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_line: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_line: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_last_line: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lines: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_client_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edit_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filetype: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modified: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub readonly: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eol: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fileformat: Option<String>,
}

/// Single line or text-range edit passed to `webnvim.buf_sync.apply_edits`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BufSyncTextEdit {
    pub start_row: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_col: Option<u64>,
    pub end_row: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_col: Option<u64>,
    pub replacement: Vec<String>,
}

/// Request payload passed to `webnvim.buf_sync.apply_edits`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BufSyncApplyEditsRequest {
    pub bufnr: u64,
    pub changedtick: u64,
    pub origin_client_id: String,
    pub edit_seq: u64,
    pub edits: Vec<BufSyncTextEdit>,
}

/// Result returned by `webnvim.buf_sync.apply_edits`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BufSyncApplyEditsResult {
    pub ok: bool,
    pub bufnr: u64,
    pub changedtick: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resync: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<BufSyncNotificationPayload>,
}

/// Action kind for `NOTIFY_IMAGE` (`webnvim_image`) payloads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImageAction {
    Place,
    Update,
    Clear,
    Sync,
}

/// Anchor coordinate system for an inline image placement.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ImageAnchor {
    #[default]
    Buffer,
    Grid,
}

/// Scaling mode when both cell width and cell height are specified.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ImageFit {
    #[default]
    Contain,
    Fill,
}

/// Structured RPC payload emitted by `lua/webnvim/image.lua` over `NOTIFY_IMAGE` (`webnvim_image`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ImageNotificationPayload {
    pub action: ImageAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grid_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub win_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bufnr: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub col: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pixel_width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pixel_height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zindex: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub src: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<ImageAnchor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fit: Option<ImageFit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topline: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leftcol: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub textoff: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placements: Option<Vec<ImageNotificationPayload>>,
}

/// Renders the TypeScript constants and payload contracts consumed by `web/src/net/`
/// from this crate's single source of truth.
pub fn render_ts_protocol_constants() -> String {
    format!(
        "// Generated from crates/webnvim-protocol/src/lib.rs; verified by `cargo test -p webnvim-protocol`.\n\
export const RPC_REQUEST = {RPC_REQUEST};\n\
export const RPC_RESPONSE = {RPC_RESPONSE};\n\
export const RPC_NOTIFICATION = {RPC_NOTIFICATION};\n\
export const NVIM_INPUT_MOUSE = '{NVIM_INPUT_MOUSE}';\n\
export const REDRAW_METHOD = '{REDRAW_METHOD}';\n\
export const SETTINGS_ROUTE = '{SETTINGS_ROUTE}';\n\
export const SESSIONS_ROUTE = '{SESSIONS_ROUTE}';\n\
export const IMAGES_ROUTE = '{IMAGES_ROUTE}';\n\
export const FILES_ROUTE = '{FILES_ROUTE}';\n\
export const FILES_SEARCH_ROUTE = '{FILES_SEARCH_ROUTE}';\n\
export const PREVIEW_PAGE_PREFIX = '{PREVIEW_PAGE_PREFIX}';\n\
export const PREVIEW_CONTENT_ROUTE = '{PREVIEW_CONTENT_ROUTE}';\n\
export const PREVIEW_ASSET_ROUTE = '{PREVIEW_ASSET_ROUTE}';\n\
export const PREVIEW_EVENTS_ROUTE = '{PREVIEW_EVENTS_ROUTE}';\n\
export const NOTIFY_CLIPBOARD_SET = '{NOTIFY_CLIPBOARD_SET}';\n\
export const NOTIFY_IMAGE = '{NOTIFY_IMAGE}';\n\
export const NOTIFY_PREVIEW = '{NOTIFY_PREVIEW}';\n\
export const NOTIFY_SPLIT_ZOOM = '{NOTIFY_SPLIT_ZOOM}';\n\
export const NOTIFY_BUF_SYNC = '{NOTIFY_BUF_SYNC}';\n\
export const REQUEST_CLIPBOARD_GET = '{REQUEST_CLIPBOARD_GET}';\n\
export const BUF_SYNC_ACTION_SNAPSHOT = '{BUF_SYNC_ACTION_SNAPSHOT}';\n\
export const BUF_SYNC_ACTION_LINES = '{BUF_SYNC_ACTION_LINES}';\n\
export const BUF_SYNC_ACTION_DETACH = '{BUF_SYNC_ACTION_DETACH}';\n\
export const BUF_SYNC_ACTION_RESYNC = '{BUF_SYNC_ACTION_RESYNC}';\n\
export const IMAGE_ACTION_PLACE = '{IMAGE_ACTION_PLACE}';\n\
export const IMAGE_ACTION_UPDATE = '{IMAGE_ACTION_UPDATE}';\n\
export const IMAGE_ACTION_CLEAR = '{IMAGE_ACTION_CLEAR}';\n\
export const IMAGE_ACTION_SYNC = '{IMAGE_ACTION_SYNC}';\n\
export const PREVIEW_EVENT_CHANGE = '{PREVIEW_EVENT_CHANGE}';\n\
export const PREVIEW_EVENT_SAVE = '{PREVIEW_EVENT_SAVE}';\n\n\
export type ImageAction =\n  \
  | typeof IMAGE_ACTION_PLACE\n  \
  | typeof IMAGE_ACTION_UPDATE\n  \
  | typeof IMAGE_ACTION_CLEAR\n  \
  | typeof IMAGE_ACTION_SYNC;\n\n\
export type PreviewEventKind =\n  \
  | typeof PREVIEW_EVENT_CHANGE\n  \
  | typeof PREVIEW_EVENT_SAVE;\n\n\
export type BufSyncAction =\n  \
  | typeof BUF_SYNC_ACTION_SNAPSHOT\n  \
  | typeof BUF_SYNC_ACTION_LINES\n  \
  | typeof BUF_SYNC_ACTION_DETACH\n  \
  | typeof BUF_SYNC_ACTION_RESYNC;\n\n\
export interface BufSyncNotificationPayload {{\n  \
  action: BufSyncAction;\n  \
  bufnr: number;\n  \
  changedtick?: number;\n  \
  expected_changedtick?: number;\n  \
  first_line?: number;\n  \
  last_line?: number;\n  \
  new_last_line?: number;\n  \
  lines?: string[];\n  \
  origin_client_id?: string;\n  \
  edit_seq?: number;\n  \
  reason?: string;\n  \
  name?: string;\n  \
  filetype?: string;\n  \
  modified?: boolean;\n  \
  readonly?: boolean;\n  \
  eol?: boolean;\n  \
  fileformat?: string;\n\
}}\n\n\
export interface BufSyncTextEdit {{\n  \
  start_row: number;\n  \
  start_col?: number;\n  \
  end_row: number;\n  \
  end_col?: number;\n  \
  replacement: string[];\n\
}}\n\n\
export interface BufSyncApplyEditsRequest {{\n  \
  bufnr: number;\n  \
  changedtick: number;\n  \
  origin_client_id: string;\n  \
  edit_seq: number;\n  \
  edits: BufSyncTextEdit[];\n\
}}\n\n\
export interface BufSyncApplyEditsResult {{\n  \
  ok: boolean;\n  \
  bufnr: number;\n  \
  changedtick: number;\n  \
  resync?: boolean;\n  \
  reason?: string;\n  \
  snapshot?: BufSyncNotificationPayload;\n\
}}\n\n\
export type ImageAnchor = 'buffer' | 'grid';\n\
export type ImageFit = 'contain' | 'fill';\n\n\
export interface ImageNotificationPayload {{\n  \
  action: ImageAction;\n  \
  image_id?: string;\n  \
  grid_id?: number;\n  \
  win_id?: number;\n  \
  bufnr?: number;\n  \
  row?: number;\n  \
  col?: number;\n  \
  width?: number;\n  \
  height?: number;\n  \
  pixel_width?: number;\n  \
  pixel_height?: number;\n  \
  zindex?: number;\n  \
  src?: string;\n  \
  hash?: string;\n  \
  anchor?: ImageAnchor;\n  \
  fit?: ImageFit;\n  \
  topline?: number;\n  \
  leftcol?: number;\n  \
  textoff?: number;\n  \
  placements?: ImageNotificationPayload[];\n\
}}\n\n\
export type FileEntryKind = 'directory' | 'file';\n\n\
export interface FileBreadcrumb {{\n  \
  name: string;\n  \
  path: string;\n\
}}\n\n\
export interface FileEntry {{\n  \
  name: string;\n  \
  path: string;\n  \
  kind: FileEntryKind;\n  \
  is_dir: boolean;\n  \
  size?: number;\n  \
  modified_at?: number;\n\
}}\n\n\
export interface FileListResponse {{\n  \
  root: string;\n  \
  path: string;\n  \
  breadcrumbs: FileBreadcrumb[];\n  \
  entries: FileEntry[];\n\
}}\n\n\
export interface FileSearchHit {{\n  \
  name: string;\n  \
  path: string;\n  \
  score: number;\n  \
  positions: number[];\n  \
  size?: number;\n  \
  modified_at?: number;\n\
}}\n\n\
export interface FileSearchResponse {{\n  \
  root: string;\n  \
  query: string;\n  \
  truncated: boolean;\n  \
  hits: FileSearchHit[];\n\
}}\n\n\
export interface SessionBufferInfo {{\n  \
  bufnr: number;\n  \
  name: string;\n  \
  display_path: string;\n  \
  rel_path?: string;\n  \
  listed: boolean;\n  \
  loaded: boolean;\n  \
  modified: boolean;\n  \
  current: boolean;\n\
}}\n\n\
export interface SessionBuffersResponse {{\n  \
  session_id: string;\n  \
  buffers: SessionBufferInfo[];\n\
}}\n\n\
export interface OpenInSessionRequest {{\n  \
  path?: string;\n  \
  bufnr?: number;\n\
}}\n\n\
export interface SplitZoomNotificationPayload {{\n  \
  zoomed: boolean;\n  \
  tabpage: number;\n  \
  win_id: number;\n\
}}\n"
    )
}

/// Default idle timeout in seconds for ephemeral Neovim sessions (30 minutes).
pub const DEFAULT_EPHEMERAL_TTL_SECS: u64 = 1800;

/// Persistent server-side configuration managed by `webnvim-daemon`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ServerSettings {
    /// Default workspace root directory for new sessions and file browsing.
    pub default_base_dir: String,
    /// Idle timeout in seconds before ephemeral sessions are reaped.
    pub ephemeral_ttl_secs: u64,
}

/// Validates that `path` exists on disk and is a directory, returning a descriptive error
/// prefixed with `field_name` when invalid.
#[cfg(not(target_arch = "wasm32"))]
pub fn validate_existing_dir(path: &std::path::Path, field_name: &str) -> Result<(), String> {
    let display = path.display();
    if !path.exists() {
        return Err(format!("{field_name} does not exist: {display}"));
    }
    if !path.is_dir() {
        return Err(format!("{field_name} is not a directory: {display}"));
    }
    Ok(())
}

impl ServerSettings {
    /// Returns a copy with normalized field values (trimmed paths).
    pub fn normalized(&self) -> Self {
        Self {
            default_base_dir: self.default_base_dir.trim().to_string(),
            ephemeral_ttl_secs: self.ephemeral_ttl_secs,
        }
    }

    /// Validates server settings constraints (positive TTL and existing base directory).
    pub fn validate(&self) -> Result<(), String> {
        if self.ephemeral_ttl_secs == 0 {
            return Err("ephemeral_ttl_secs must be greater than 0".to_string());
        }
        let trimmed = self.default_base_dir.trim();
        if trimmed.is_empty() {
            return Err("default_base_dir must not be empty".to_string());
        }
        #[cfg(not(target_arch = "wasm32"))]
        validate_existing_dir(std::path::Path::new(trimmed), "default_base_dir")?;
        Ok(())
    }
}

fn default_base_dir_string() -> String {
    #[cfg(not(target_arch = "wasm32"))]
    {
        if let Ok(cwd) = std::env::current_dir() {
            if cwd.is_dir() {
                return cwd.to_string_lossy().into_owned();
            }
        }
        if let Ok(home) = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")) {
            if !home.trim().is_empty() && std::path::Path::new(&home).is_dir() {
                return home;
            }
        }
    }
    ".".to_string()
}

impl Default for ServerSettings {
    fn default() -> Self {
        Self {
            default_base_dir: default_base_dir_string(),
            ephemeral_ttl_secs: DEFAULT_EPHEMERAL_TTL_SECS,
        }
    }
}

/// Neovim editor mode normalized for session summaries and UI indicators.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum SessionMode {
    #[default]
    Normal,
    Insert,
    Visual,
    Replace,
    Cmdline,
    Terminal,
    Other(String),
}

impl SessionMode {
    /// Parses a Neovim mode string (from `mode_change` or `nvim_get_mode`).
    pub fn from_nvim_mode(mode: &str) -> Self {
        let primary = mode.chars().next().unwrap_or('n');
        match primary {
            'n' => Self::Normal,
            'i' => Self::Insert,
            'v' | 'V' | '\x16' | 's' | 'S' | '\x13' => Self::Visual,
            'R' | 'r' => Self::Replace,
            'c' => Self::Cmdline,
            't' => Self::Terminal,
            _ => Self::Other(mode.to_string()),
        }
    }

    pub fn as_str(&self) -> &str {
        match self {
            Self::Normal => "normal",
            Self::Insert => "insert",
            Self::Visual => "visual",
            Self::Replace => "replace",
            Self::Cmdline => "cmdline",
            Self::Terminal => "terminal",
            Self::Other(s) => s.as_str(),
        }
    }
}

/// Metadata describing a live Neovim session managed by the daemon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionInfo {
    pub id: String,
    pub title: String,
    pub cwd: String,
    pub mode: SessionMode,
    pub pid: Option<u32>,
    pub cols: u16,
    pub rows: u16,
    pub pinned: bool,
    pub active: bool,
    pub dirty: bool,
    /// Unix epoch timestamp in milliseconds of last client attach, activity, or detach.
    pub last_active_at: u64,
}

/// Request payload for `POST /api/sessions`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct CreateSessionRequest {
    pub title: Option<String>,
    pub cwd: Option<String>,
    pub file: Option<String>,
    pub pinned: Option<bool>,
}

/// Request payload for `PATCH /api/sessions/:id`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct UpdateSessionRequest {
    pub title: Option<String>,
    pub pinned: Option<bool>,
}

/// Entry kind returned by `GET /api/files`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileEntryKind {
    Directory,
    File,
}

/// Clickable breadcrumb segment for directory navigation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileBreadcrumb {
    pub name: String,
    pub path: String,
}

/// Single directory or file entry returned by `GET /api/files`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub kind: FileEntryKind,
    pub is_dir: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modified_at: Option<u64>,
}

/// Directory listing payload returned by `GET /api/files`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileListResponse {
    pub root: String,
    pub path: String,
    pub breadcrumbs: Vec<FileBreadcrumb>,
    pub entries: Vec<FileEntry>,
}

/// Single fuzzy-matched file hit returned by `GET /api/files/search`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileSearchHit {
    pub name: String,
    pub path: String,
    pub score: i64,
    pub positions: Vec<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modified_at: Option<u64>,
}

/// Fuzzy search response payload returned by `GET /api/files/search`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileSearchResponse {
    pub root: String,
    pub query: String,
    pub truncated: bool,
    pub hits: Vec<FileSearchHit>,
}

/// Metadata for an open Neovim buffer returned by `GET /api/sessions/:id/buffers`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionBufferInfo {
    pub bufnr: u64,
    pub name: String,
    pub display_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rel_path: Option<String>,
    pub listed: bool,
    pub loaded: bool,
    pub modified: bool,
    pub current: bool,
}

/// Open buffers response payload returned by `GET /api/sessions/:id/buffers`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionBuffersResponse {
    pub session_id: String,
    pub buffers: Vec<SessionBufferInfo>,
}

/// Request payload for `POST /api/sessions/:id/open`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct OpenInSessionRequest {
    pub path: Option<String>,
    pub bufnr: Option<u64>,
}

/// Structured RPC payload emitted by `lua/webnvim/split_zoom.lua` over `NOTIFY_SPLIT_ZOOM` (`webnvim_split_zoom`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SplitZoomNotificationPayload {
    pub zoomed: bool,
    pub tabpage: u64,
    pub win_id: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_default_roundtrip() {
        let defaults = ServerSettings::default();
        assert_eq!(defaults.ephemeral_ttl_secs, DEFAULT_EPHEMERAL_TTL_SECS);
        assert!(!defaults.default_base_dir.trim().is_empty());
        defaults.validate().expect("defaults should validate");

        let json = serde_json::to_string(&defaults).expect("serialize settings");
        let parsed: ServerSettings = serde_json::from_str(&json).expect("deserialize settings");
        assert_eq!(defaults, parsed);
    }

    #[test]
    fn settings_partial_json_uses_defaults() {
        let parsed: ServerSettings =
            serde_json::from_str(r#"{"ephemeral_ttl_secs": 900}"#).expect("partial json");
        assert_eq!(parsed.ephemeral_ttl_secs, 900);
        assert_eq!(
            parsed.default_base_dir,
            ServerSettings::default().default_base_dir
        );
    }

    #[test]
    fn settings_validation_rejects_invalid_values() {
        let valid_dir = std::env::temp_dir();
        let valid = ServerSettings {
            default_base_dir: valid_dir.to_string_lossy().into_owned(),
            ephemeral_ttl_secs: 60,
        };
        assert!(valid.validate().is_ok());

        let zero_ttl = ServerSettings {
            ephemeral_ttl_secs: 0,
            ..valid.clone()
        };
        assert!(zero_ttl.validate().is_err());

        let empty_dir = ServerSettings {
            default_base_dir: "   ".to_string(),
            ..valid.clone()
        };
        assert!(empty_dir.validate().is_err());

        let missing_dir = ServerSettings {
            default_base_dir: valid_dir
                .join("webnvim_definitely_missing_dir_12345")
                .to_string_lossy()
                .into_owned(),
            ..valid.clone()
        };
        assert!(missing_dir.validate().is_err());

        let file_path = valid_dir.join(format!("webnvim_protocol_file_{}.txt", std::process::id()));
        std::fs::write(&file_path, "not a dir").unwrap();
        let file_as_dir = ServerSettings {
            default_base_dir: file_path.to_string_lossy().into_owned(),
            ..valid
        };
        let res = file_as_dir.validate();
        let _ = std::fs::remove_file(&file_path);
        assert!(res.is_err());
    }

    #[test]
    fn validate_existing_dir_reports_field_name_for_missing_and_non_dir() {
        let valid_dir = std::env::temp_dir();
        assert!(validate_existing_dir(&valid_dir, "cwd").is_ok());

        let missing = valid_dir.join("webnvim_missing_dir_for_validate_test");
        let err = validate_existing_dir(&missing, "cwd").unwrap_err();
        assert!(err.starts_with("cwd does not exist:"), "unexpected err: {err}");

        let file_path = valid_dir.join(format!("webnvim_validate_file_{}.txt", std::process::id()));
        std::fs::write(&file_path, "not a dir").unwrap();
        let err = validate_existing_dir(&file_path, "default_base_dir").unwrap_err();
        let _ = std::fs::remove_file(&file_path);
        assert!(
            err.starts_with("default_base_dir is not a directory:"),
            "unexpected err: {err}"
        );
    }

    #[test]
    fn session_mode_maps_nvim_modes() {
        assert_eq!(SessionMode::from_nvim_mode("n"), SessionMode::Normal);
        assert_eq!(SessionMode::from_nvim_mode("no"), SessionMode::Normal);
        assert_eq!(SessionMode::from_nvim_mode("i"), SessionMode::Insert);
        assert_eq!(SessionMode::from_nvim_mode("v"), SessionMode::Visual);
        assert_eq!(SessionMode::from_nvim_mode("V"), SessionMode::Visual);
        assert_eq!(SessionMode::from_nvim_mode("R"), SessionMode::Replace);
        assert_eq!(SessionMode::from_nvim_mode("c"), SessionMode::Cmdline);
        assert_eq!(SessionMode::from_nvim_mode("t"), SessionMode::Terminal);
    }

    #[test]
    fn session_info_serializes() {
        let info = SessionInfo {
            id: "default".to_string(),
            title: "main.rs".to_string(),
            cwd: "/tmp".to_string(),
            mode: SessionMode::Normal,
            pid: Some(42),
            cols: 80,
            rows: 24,
            pinned: false,
            active: true,
            dirty: false,
            last_active_at: 1_700_000_000_000,
        };
        let json = serde_json::to_string(&info).expect("serialize session info");
        let parsed: SessionInfo = serde_json::from_str(&json).expect("deserialize session info");
        assert_eq!(info, parsed);
    }

    #[test]
    fn ts_protocol_constants_match_rust_source_of_truth() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let ts_path = root.join("web/src/net/protocol.generated.ts");
        let actual = std::fs::read_to_string(&ts_path)
            .unwrap_or_else(|e| panic!("failed to read {}: {e}", ts_path.display()));
        assert_eq!(actual, render_ts_protocol_constants());
    }

    #[test]
    fn lua_rpc_methods_match_rust_source_of_truth() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let lua_path = root.join("lua/webnvim/lua/webnvim/rpc.lua");
        let lua_src = std::fs::read_to_string(&lua_path)
            .unwrap_or_else(|e| panic!("failed to read {}: {e}", lua_path.display()));

        let expected_entries = [
            ("clipboard_set", NOTIFY_CLIPBOARD_SET),
            ("clipboard_get", REQUEST_CLIPBOARD_GET),
            ("image", NOTIFY_IMAGE),
            ("preview", NOTIFY_PREVIEW),
            ("mode", NOTIFY_MODE),
            ("split_zoom", NOTIFY_SPLIT_ZOOM),
            ("buf_sync", NOTIFY_BUF_SYNC),
        ];
        for (key, value) in expected_entries {
            let needle = format!("{key} = \"{value}\"");
            assert!(
                lua_src.contains(&needle),
                "expected `{needle}` in {}",
                lua_path.display()
            );
        }

        let expected_image_actions = [
            ("place", IMAGE_ACTION_PLACE),
            ("update", IMAGE_ACTION_UPDATE),
            ("clear", IMAGE_ACTION_CLEAR),
            ("sync", IMAGE_ACTION_SYNC),
        ];
        for (key, value) in expected_image_actions {
            let needle = format!("{key} = \"{value}\"");
            assert!(
                lua_src.contains(&needle),
                "expected `{needle}` in {}",
                lua_path.display()
            );
        }

        let expected_preview_events = [
            ("change", PREVIEW_EVENT_CHANGE),
            ("save", PREVIEW_EVENT_SAVE),
        ];
        for (key, value) in expected_preview_events {
            let needle = format!("{key} = \"{value}\"");
            assert!(
                lua_src.contains(&needle),
                "expected `{needle}` in {}",
                lua_path.display()
            );
        }

        let expected_buf_sync_actions = [
            ("snapshot", BUF_SYNC_ACTION_SNAPSHOT),
            ("lines", BUF_SYNC_ACTION_LINES),
            ("detach", BUF_SYNC_ACTION_DETACH),
            ("resync", BUF_SYNC_ACTION_RESYNC),
        ];
        for (key, value) in expected_buf_sync_actions {
            let needle = format!("{key} = \"{value}\"");
            assert!(
                lua_src.contains(&needle),
                "expected `{needle}` in {}",
                lua_path.display()
            );
        }
    }

    #[test]
    fn image_notification_payload_roundtrips() {
        let payload = ImageNotificationPayload {
            action: ImageAction::Place,
            image_id: Some("img-1".to_string()),
            grid_id: Some(2),
            win_id: Some(1000),
            bufnr: Some(1),
            row: Some(3.0),
            col: Some(4.0),
            width: Some(12.0),
            height: Some(6.0),
            pixel_width: Some(480),
            pixel_height: Some(240),
            zindex: Some(10),
            src: Some("assets/diagram.png".to_string()),
            hash: Some("abc123".to_string()),
            anchor: Some(ImageAnchor::Buffer),
            fit: Some(ImageFit::Contain),
            topline: Some(0),
            leftcol: Some(0),
            textoff: Some(2),
            placements: None,
        };
        let json = serde_json::to_string(&payload).expect("serialize image payload");
        let parsed: ImageNotificationPayload =
            serde_json::from_str(&json).expect("deserialize image payload");
        assert_eq!(payload, parsed);
    }

    #[test]
    fn session_crud_payloads_default_and_roundtrip() {
        let empty_create: CreateSessionRequest =
            serde_json::from_str("{}").expect("empty create request");
        assert_eq!(empty_create, CreateSessionRequest::default());

        let create = CreateSessionRequest {
            title: Some("api".to_string()),
            cwd: Some("/srv/app".to_string()),
            file: Some("src/main.rs".to_string()),
            pinned: Some(true),
        };
        let create_json = serde_json::to_string(&create).expect("serialize create");
        assert_eq!(
            serde_json::from_str::<CreateSessionRequest>(&create_json).unwrap(),
            create
        );

        let update = UpdateSessionRequest {
            title: Some("renamed".to_string()),
            pinned: Some(false),
        };
        let update_json = serde_json::to_string(&update).expect("serialize update");
        assert_eq!(
            serde_json::from_str::<UpdateSessionRequest>(&update_json).unwrap(),
            update
        );
    }

    #[test]
    fn file_browser_and_buffer_dtos_roundtrip() {
        let list_resp = FileListResponse {
            root: "/srv/repo".to_string(),
            path: "src/ui".to_string(),
            breadcrumbs: vec![
                FileBreadcrumb {
                    name: "repo".to_string(),
                    path: "".to_string(),
                },
                FileBreadcrumb {
                    name: "src".to_string(),
                    path: "src".to_string(),
                },
                FileBreadcrumb {
                    name: "ui".to_string(),
                    path: "src/ui".to_string(),
                },
            ],
            entries: vec![FileEntry {
                name: "App.ts".to_string(),
                path: "src/ui/App.ts".to_string(),
                kind: FileEntryKind::File,
                is_dir: false,
                size: Some(1234),
                modified_at: Some(1_700_000_000_000),
            }],
        };
        let list_json = serde_json::to_string(&list_resp).unwrap();
        assert_eq!(
            serde_json::from_str::<FileListResponse>(&list_json).unwrap(),
            list_resp
        );

        let search_resp = FileSearchResponse {
            root: "/srv/repo".to_string(),
            query: "app".to_string(),
            truncated: false,
            hits: vec![FileSearchHit {
                name: "App.ts".to_string(),
                path: "src/ui/App.ts".to_string(),
                score: 42,
                positions: vec![7, 8, 9],
                size: Some(1234),
                modified_at: Some(1_700_000_000_000),
            }],
        };
        let search_json = serde_json::to_string(&search_resp).unwrap();
        assert_eq!(
            serde_json::from_str::<FileSearchResponse>(&search_json).unwrap(),
            search_resp
        );

        let buffers_resp = SessionBuffersResponse {
            session_id: "default".to_string(),
            buffers: vec![SessionBufferInfo {
                bufnr: 1,
                name: "/srv/repo/src/ui/App.ts".to_string(),
                display_path: "src/ui/App.ts".to_string(),
                rel_path: Some("src/ui/App.ts".to_string()),
                listed: true,
                loaded: true,
                modified: false,
                current: true,
            }],
        };
        let buffers_json = serde_json::to_string(&buffers_resp).unwrap();
        assert_eq!(
            serde_json::from_str::<SessionBuffersResponse>(&buffers_json).unwrap(),
            buffers_resp
        );

        let open_req = OpenInSessionRequest {
            path: Some("src/ui/App.ts".to_string()),
            bufnr: None,
        };
        let open_json = serde_json::to_string(&open_req).unwrap();
        assert_eq!(
            serde_json::from_str::<OpenInSessionRequest>(&open_json).unwrap(),
            open_req
        );
    }

    #[test]
    fn split_zoom_notification_payload_roundtrips() {
        let payload = SplitZoomNotificationPayload {
            zoomed: true,
            tabpage: 1,
            win_id: 1002,
        };
        let json = serde_json::to_string(&payload).expect("serialize split zoom payload");
        let parsed: SplitZoomNotificationPayload =
            serde_json::from_str(&json).expect("deserialize split zoom payload");
        assert_eq!(payload, parsed);
    }

    #[test]
    fn buf_sync_payloads_roundtrip() {
        let snapshot = BufSyncNotificationPayload {
            action: BufSyncAction::Snapshot,
            bufnr: 3,
            changedtick: Some(7),
            expected_changedtick: None,
            first_line: None,
            last_line: None,
            new_last_line: None,
            lines: Some(vec!["hello".to_string(), "world".to_string()]),
            origin_client_id: None,
            edit_seq: None,
            reason: None,
            name: Some("/tmp/test.txt".to_string()),
            filetype: Some("text".to_string()),
            modified: Some(false),
            readonly: Some(false),
            eol: Some(true),
            fileformat: Some("unix".to_string()),
        };
        let snapshot_json = serde_json::to_string(&snapshot).expect("serialize snapshot");
        assert_eq!(
            serde_json::from_str::<BufSyncNotificationPayload>(&snapshot_json).unwrap(),
            snapshot
        );

        let lines = BufSyncNotificationPayload {
            action: BufSyncAction::Lines,
            bufnr: 3,
            changedtick: Some(8),
            expected_changedtick: None,
            first_line: Some(1),
            last_line: Some(2),
            new_last_line: Some(2),
            lines: Some(vec!["updated".to_string()]),
            origin_client_id: Some("cm-1".to_string()),
            edit_seq: Some(42),
            reason: None,
            name: None,
            filetype: None,
            modified: None,
            readonly: None,
            eol: None,
            fileformat: None,
        };
        let lines_json = serde_json::to_string(&lines).expect("serialize lines");
        assert_eq!(
            serde_json::from_str::<BufSyncNotificationPayload>(&lines_json).unwrap(),
            lines
        );

        let apply_req = BufSyncApplyEditsRequest {
            bufnr: 3,
            changedtick: 7,
            origin_client_id: "cm-1".to_string(),
            edit_seq: 42,
            edits: vec![
                BufSyncTextEdit {
                    start_row: 1,
                    start_col: Some(0),
                    end_row: 1,
                    end_col: Some(5),
                    replacement: vec!["updated".to_string()],
                },
                BufSyncTextEdit {
                    start_row: 2,
                    start_col: None,
                    end_row: 3,
                    end_col: None,
                    replacement: vec!["line3".to_string()],
                },
            ],
        };
        let apply_req_json = serde_json::to_string(&apply_req).expect("serialize apply req");
        assert_eq!(
            serde_json::from_str::<BufSyncApplyEditsRequest>(&apply_req_json).unwrap(),
            apply_req
        );

        let apply_res = BufSyncApplyEditsResult {
            ok: false,
            bufnr: 3,
            changedtick: 9,
            resync: Some(true),
            reason: Some("stale_changedtick".to_string()),
            snapshot: Some(snapshot),
        };
        let apply_res_json = serde_json::to_string(&apply_res).expect("serialize apply res");
        assert_eq!(
            serde_json::from_str::<BufSyncApplyEditsResult>(&apply_res_json).unwrap(),
            apply_res
        );
    }
}
