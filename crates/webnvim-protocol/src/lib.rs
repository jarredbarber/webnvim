#![deny(clippy::unwrap_used, clippy::expect_used)]

pub mod messages;
pub mod msgpack;
pub mod uri;

pub use messages::{
    BaseRevision, ConflictInfo, ErrorCode, FileMetadata, JSONRPC_VERSION, LspStreamCancel,
    LspStreamChunk, LspStreamExit, LspStreamStart, ProtocolError, RequestId, SearchMatch,
    SearchSubmatch, SpawnExit, SpawnKill, SpawnOutput, SpawnSignal, SpawnStart, SpawnStdin,
    SystemRequest, SystemRequestEnvelope, SystemResponse, SystemResponseEnvelope, WatchEvent,
};
pub use uri::{Uri, UriError, UriScheme};

use serde::{Deserialize, Serialize};

/// Default HTTP/WebSocket bind host.
pub const DEFAULT_HOST: &str = "127.0.0.1";

/// Default HTTP/WebSocket bind port.
pub const DEFAULT_PORT: u16 = 3000;

/// Default initial terminal columns before client viewport measurement.
pub const DEFAULT_COLS: u16 = 80;

/// Default initial terminal rows before client viewport measurement.
pub const DEFAULT_ROWS: u16 = 24;

/// Primary WebSocket endpoint for stateless system capability JSON-RPC.
pub const WS_ROUTE: &str = "/ws";

/// Default WebSocket Ping/Pong heartbeat interval in seconds (stays well under 100s tunnel timeouts).
pub const DEFAULT_WS_HEARTBEAT_SECS: u64 = 25;

/// Primary health check endpoint.
pub const HEALTH_ROUTE: &str = "/health";

/// Legacy health check alias endpoint.
pub const API_HEALTH_ROUTE: &str = "/api/health";

/// Inline images REST endpoint (kept for `web/src/renderer/imageManager.ts` compatibility).
pub const IMAGES_ROUTE: &str = "/api/images";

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

/// Environment variable exposed to Neovim processes (`WEBNVIM=1`).
pub const WEBNVIM_ENV_VAR: &str = "WEBNVIM";

/// Custom webnvim RPC notification identifiers (shared contract with Lua companion).
pub const NOTIFY_CLIPBOARD_SET: &str = "webnvim_clipboard_set";
pub const NOTIFY_IMAGE: &str = "webnvim_image";
pub const NOTIFY_PREVIEW: &str = "webnvim_preview";
pub const NOTIFY_MODE: &str = "webnvim_mode";
pub const NOTIFY_SPLIT_ZOOM: &str = "webnvim_split_zoom";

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

/// Structured RPC payload emitted over `NOTIFY_IMAGE` (`webnvim_image`).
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
export const IMAGES_ROUTE = '{IMAGES_ROUTE}';\n\
export const NOTIFY_CLIPBOARD_SET = '{NOTIFY_CLIPBOARD_SET}';\n\
export const NOTIFY_IMAGE = '{NOTIFY_IMAGE}';\n\
export const REQUEST_CLIPBOARD_GET = '{REQUEST_CLIPBOARD_GET}';\n\
export const IMAGE_ACTION_PLACE = '{IMAGE_ACTION_PLACE}';\n\
export const IMAGE_ACTION_UPDATE = '{IMAGE_ACTION_UPDATE}';\n\
export const IMAGE_ACTION_CLEAR = '{IMAGE_ACTION_CLEAR}';\n\
export const IMAGE_ACTION_SYNC = '{IMAGE_ACTION_SYNC}';\n\n\
export type ImageAction =\n  \
  | typeof IMAGE_ACTION_PLACE\n  \
  | typeof IMAGE_ACTION_UPDATE\n  \
  | typeof IMAGE_ACTION_CLEAR\n  \
  | typeof IMAGE_ACTION_SYNC;\n\n\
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
}}\n"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let json = serde_json::to_string(&payload)
            .unwrap_or_else(|e| panic!("serialize image payload: {e}"));
        let parsed: ImageNotificationPayload = serde_json::from_str(&json)
            .unwrap_or_else(|e| panic!("deserialize image payload: {e}"));
        assert_eq!(payload, parsed);
    }
}
