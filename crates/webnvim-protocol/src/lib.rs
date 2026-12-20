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
pub const NOTIFY_SHADOW_SYNC: &str = "webnvim_shadow_sync";

/// Shadow sync frame kind identifiers for `NOTIFY_SHADOW_SYNC` (`webnvim_shadow_sync`).
pub const SHADOW_FRAME_SNAPSHOT: &str = "snapshot";
pub const SHADOW_FRAME_LINE_DELTA: &str = "line_delta";
pub const SHADOW_FRAME_CURSOR: &str = "cursor";
pub const SHADOW_FRAME_KEYMAP: &str = "keymap";
pub const SHADOW_FRAME_ACK: &str = "ack";

/// Custom webnvim RPC request identifiers (shared contract with Lua companion).
pub const REQUEST_CLIPBOARD_GET: &str = "webnvim_clipboard_get";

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
export const NOTIFY_SHADOW_SYNC = '{NOTIFY_SHADOW_SYNC}';\n\
export const SHADOW_FRAME_SNAPSHOT = '{SHADOW_FRAME_SNAPSHOT}';\n\
export const SHADOW_FRAME_LINE_DELTA = '{SHADOW_FRAME_LINE_DELTA}';\n\
export const SHADOW_FRAME_CURSOR = '{SHADOW_FRAME_CURSOR}';\n\
export const SHADOW_FRAME_KEYMAP = '{SHADOW_FRAME_KEYMAP}';\n\
export const SHADOW_FRAME_ACK = '{SHADOW_FRAME_ACK}';\n\
export const REQUEST_CLIPBOARD_GET = '{REQUEST_CLIPBOARD_GET}';\n\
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
}}\n\n\
export interface ShadowCursor {{\n  \
  row: number;\n  \
  col: number;\n\
}}\n\n\
export interface ShadowKeymapEntry {{\n  \
  mode: string;\n  \
  lhs: string;\n  \
  rhs: string;\n  \
  expr?: boolean;\n  \
  nowait?: boolean;\n  \
  silent?: boolean;\n  \
  buffer_local?: boolean;\n  \
  desc?: string;\n\
}}\n\n\
export interface ShadowSnapshot {{\n  \
  kind: typeof SHADOW_FRAME_SNAPSHOT;\n  \
  seq: number;\n  \
  ack_seq: number;\n  \
  bufnr: number;\n  \
  changedtick: number;\n  \
  name: string;\n  \
  lines: string[];\n  \
  cursor: ShadowCursor;\n  \
  mode: string;\n  \
  keymaps: ShadowKeymapEntry[];\n\
}}\n\n\
export interface ShadowLineDelta {{\n  \
  kind: typeof SHADOW_FRAME_LINE_DELTA;\n  \
  seq: number;\n  \
  ack_seq: number;\n  \
  bufnr: number;\n  \
  changedtick: number;\n  \
  firstline: number;\n  \
  lastline: number;\n  \
  new_lastline: number;\n  \
  lines: string[];\n  \
  cursor?: ShadowCursor;\n  \
  mode?: string;\n\
}}\n\n\
export interface ShadowCursorUpdate {{\n  \
  kind: typeof SHADOW_FRAME_CURSOR;\n  \
  seq: number;\n  \
  ack_seq: number;\n  \
  bufnr: number;\n  \
  changedtick: number;\n  \
  cursor: ShadowCursor;\n  \
  mode: string;\n\
}}\n\n\
export interface ShadowKeymapSnapshot {{\n  \
  kind: typeof SHADOW_FRAME_KEYMAP;\n  \
  seq: number;\n  \
  ack_seq: number;\n  \
  bufnr: number;\n  \
  keymaps: ShadowKeymapEntry[];\n\
}}\n\n\
export interface ShadowAck {{\n  \
  kind: typeof SHADOW_FRAME_ACK;\n  \
  seq: number;\n  \
  ack_seq: number;\n  \
  bufnr: number;\n  \
  changedtick: number;\n  \
  cursor: ShadowCursor;\n  \
  mode: string;\n  \
  line_count: number;\n\
}}\n\n\
export type ShadowSyncFrame =\n  \
  | ShadowSnapshot\n  \
  | ShadowLineDelta\n  \
  | ShadowCursorUpdate\n  \
  | ShadowKeymapSnapshot\n  \
  | ShadowAck;\n"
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

/// 0-indexed buffer cursor position `(row, col)` where `col` is a 0-indexed byte offset.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ShadowCursor {
    pub row: u32,
    pub col: u32,
}

/// Exported Neovim keymap entry so the local shadow knows custom mappings and fallback triggers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShadowKeymapEntry {
    pub mode: String,
    pub lhs: String,
    #[serde(default)]
    pub rhs: String,
    #[serde(default)]
    pub expr: bool,
    #[serde(default)]
    pub nowait: bool,
    #[serde(default)]
    pub silent: bool,
    #[serde(default)]
    pub buffer_local: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desc: Option<String>,
}

/// Authoritative full buffer, cursor, mode, and keymap snapshot emitted over `NOTIFY_SHADOW_SYNC`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShadowSnapshot {
    pub seq: u64,
    #[serde(default)]
    pub ack_seq: u64,
    pub bufnr: u64,
    pub changedtick: u64,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub lines: Vec<String>,
    pub cursor: ShadowCursor,
    pub mode: String,
    #[serde(default)]
    pub keymaps: Vec<ShadowKeymapEntry>,
}

/// Incremental `nvim_buf_attach` `on_lines` delta replacing `[firstline, lastline)` with `lines`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShadowLineDelta {
    pub seq: u64,
    #[serde(default)]
    pub ack_seq: u64,
    pub bufnr: u64,
    pub changedtick: u64,
    pub firstline: u32,
    pub lastline: u32,
    pub new_lastline: u32,
    #[serde(default)]
    pub lines: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<ShadowCursor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
}

/// Authoritative cursor and mode update emitted on `CursorMoved` / `CursorMovedI` / `ModeChanged`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShadowCursorUpdate {
    pub seq: u64,
    #[serde(default)]
    pub ack_seq: u64,
    pub bufnr: u64,
    pub changedtick: u64,
    pub cursor: ShadowCursor,
    pub mode: String,
}

/// Authoritative keymap snapshot exported for the current buffer and global modes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShadowKeymapSnapshot {
    pub seq: u64,
    #[serde(default)]
    pub ack_seq: u64,
    pub bufnr: u64,
    #[serde(default)]
    pub keymaps: Vec<ShadowKeymapEntry>,
}

/// Explicit sequence-acked state confirmation emitted by `shadow_sync.lua`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShadowAck {
    pub seq: u64,
    pub ack_seq: u64,
    pub bufnr: u64,
    pub changedtick: u64,
    pub cursor: ShadowCursor,
    pub mode: String,
    pub line_count: u32,
}

/// Sequence-acked shadow-sync RPC notification payload emitted over `NOTIFY_SHADOW_SYNC`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ShadowSyncFrame {
    Snapshot(ShadowSnapshot),
    LineDelta(ShadowLineDelta),
    Cursor(ShadowCursorUpdate),
    Keymap(ShadowKeymapSnapshot),
    Ack(ShadowAck),
}

impl ShadowSyncFrame {
    /// Monotonic remote emission sequence number.
    pub fn seq(&self) -> u64 {
        match self {
            Self::Snapshot(v) => v.seq,
            Self::LineDelta(v) => v.seq,
            Self::Cursor(v) => v.seq,
            Self::Keymap(v) => v.seq,
            Self::Ack(v) => v.seq,
        }
    }

    /// Highest client input sequence number acknowledged by this frame.
    pub fn ack_seq(&self) -> u64 {
        match self {
            Self::Snapshot(v) => v.ack_seq,
            Self::LineDelta(v) => v.ack_seq,
            Self::Cursor(v) => v.ack_seq,
            Self::Keymap(v) => v.ack_seq,
            Self::Ack(v) => v.ack_seq,
        }
    }

    /// Buffer number associated with this frame.
    pub fn bufnr(&self) -> u64 {
        match self {
            Self::Snapshot(v) => v.bufnr,
            Self::LineDelta(v) => v.bufnr,
            Self::Cursor(v) => v.bufnr,
            Self::Keymap(v) => v.bufnr,
            Self::Ack(v) => v.bufnr,
        }
    }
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
            ("shadow_sync", NOTIFY_SHADOW_SYNC),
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

        let expected_shadow_frames = [
            ("snapshot", SHADOW_FRAME_SNAPSHOT),
            ("line_delta", SHADOW_FRAME_LINE_DELTA),
            ("cursor", SHADOW_FRAME_CURSOR),
            ("keymap", SHADOW_FRAME_KEYMAP),
            ("ack", SHADOW_FRAME_ACK),
        ];
        for (key, value) in expected_shadow_frames {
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
    fn shadow_sync_frames_and_ack_roundtrip() {
        let cursor = ShadowCursor { row: 2, col: 5 };
        let keymap = ShadowKeymapEntry {
            mode: "n".to_string(),
            lhs: " ff".to_string(),
            rhs: "<Cmd>Telescope find_files<CR>".to_string(),
            expr: false,
            nowait: true,
            silent: true,
            buffer_local: false,
            desc: Some("Find files".to_string()),
        };

        let frames = vec![
            ShadowSyncFrame::Snapshot(ShadowSnapshot {
                seq: 1,
                ack_seq: 0,
                bufnr: 3,
                changedtick: 7,
                name: "src/main.rs".to_string(),
                lines: vec!["fn main() {}".to_string(), "let x = 1;".to_string()],
                cursor,
                mode: "n".to_string(),
                keymaps: vec![keymap.clone()],
            }),
            ShadowSyncFrame::LineDelta(ShadowLineDelta {
                seq: 2,
                ack_seq: 1,
                bufnr: 3,
                changedtick: 8,
                firstline: 1,
                lastline: 2,
                new_lastline: 3,
                lines: vec!["let x = 2;".to_string(), "println!(\"{x}\");".to_string()],
                cursor: Some(ShadowCursor { row: 2, col: 14 }),
                mode: Some("i".to_string()),
            }),
            ShadowSyncFrame::Cursor(ShadowCursorUpdate {
                seq: 3,
                ack_seq: 2,
                bufnr: 3,
                changedtick: 8,
                cursor: ShadowCursor { row: 0, col: 0 },
                mode: "n".to_string(),
            }),
            ShadowSyncFrame::Keymap(ShadowKeymapSnapshot {
                seq: 4,
                ack_seq: 2,
                bufnr: 3,
                keymaps: vec![keymap],
            }),
            ShadowSyncFrame::Ack(ShadowAck {
                seq: 5,
                ack_seq: 2,
                bufnr: 3,
                changedtick: 8,
                cursor: ShadowCursor { row: 0, col: 0 },
                mode: "n".to_string(),
                line_count: 3,
            }),
        ];

        for frame in &frames {
            let json = serde_json::to_string(frame).expect("serialize shadow sync frame");
            let parsed: ShadowSyncFrame =
                serde_json::from_str(&json).expect("deserialize shadow sync frame");
            assert_eq!(frame, &parsed);
            assert_eq!(parsed.seq(), frame.seq());
            assert_eq!(parsed.ack_seq(), frame.ack_seq());
            assert_eq!(parsed.bufnr(), 3);
        }
        assert_eq!(NOTIFY_SHADOW_SYNC, "webnvim_shadow_sync");
        assert_eq!(SessionMode::from_nvim_mode("no"), SessionMode::Normal);
    }
}
