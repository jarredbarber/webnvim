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

/// Host filesystem HTTP route prefix and endpoints for mounted `HOSTFS`.
pub const FS_ROUTE_PREFIX: &str = "/api/fs";
pub const FS_STAT_ROUTE: &str = "/api/fs/stat";
pub const FS_READDIR_ROUTE: &str = "/api/fs/readdir";
pub const FS_READ_ROUTE: &str = "/api/fs/read";
pub const FS_WRITE_ROUTE: &str = "/api/fs/write";
pub const FS_TRUNCATE_ROUTE: &str = "/api/fs/truncate";
pub const FS_MKDIR_ROUTE: &str = "/api/fs/mkdir";
pub const FS_MKNOD_ROUTE: &str = "/api/fs/mknod";
pub const FS_CHMOD_ROUTE: &str = "/api/fs/chmod";
pub const FS_UNLINK_ROUTE: &str = "/api/fs/unlink";
pub const FS_RMDIR_ROUTE: &str = "/api/fs/rmdir";
pub const FS_RENAME_ROUTE: &str = "/api/fs/rename";
pub const FS_READLINK_ROUTE: &str = "/api/fs/readlink";
pub const FS_SYMLINK_ROUTE: &str = "/api/fs/symlink";
pub const FS_UTIME_ROUTE: &str = "/api/fs/utime";

/// Environment variable indicating mounted host filesystem mode (`WEBNVIM_HOST_FS=1`).
pub const WEBNVIM_HOST_FS_ENV_VAR: &str = "WEBNVIM_HOST_FS";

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
pub const NVIM_PASTE: &str = "nvim_paste";
pub const NVIM_COMMAND: &str = "nvim_command";
pub const NVIM_EVAL: &str = "nvim_eval";
pub const NVIM_EXEC_LUA: &str = "nvim_exec_lua";
pub const NVIM_GET_MODE: &str = "nvim_get_mode";
pub const REDRAW_METHOD: &str = "redraw";

/// Environment variable exposed to Neovim processes (`WEBNVIM=1`).
pub const WEBNVIM_ENV_VAR: &str = "WEBNVIM";

/// Custom webnvim RPC notification identifiers (shared contract with Lua companion).
pub const NOTIFY_CLIPBOARD_SET: &str = "webnvim_clipboard_set";

/// Custom webnvim RPC request identifiers (shared contract with Lua companion).
pub const REQUEST_CLIPBOARD_GET: &str = "webnvim_clipboard_get";

/// Renders the TypeScript constants and payload contracts consumed by `web/src/net/`
/// from this crate's single source of truth.
pub fn render_ts_protocol_constants() -> String {
    format!(
        "// Generated from crates/webnvim-protocol/src/lib.rs; verified by `cargo test -p webnvim-protocol`.\n\
export const RPC_REQUEST = {RPC_REQUEST};\n\
export const RPC_RESPONSE = {RPC_RESPONSE};\n\
export const RPC_NOTIFICATION = {RPC_NOTIFICATION};\n\
export const NVIM_INPUT_MOUSE = '{NVIM_INPUT_MOUSE}';\n\
export const NVIM_PASTE = '{NVIM_PASTE}';\n\
export const REDRAW_METHOD = '{REDRAW_METHOD}';\n\
export const FS_ROUTE_PREFIX = '{FS_ROUTE_PREFIX}';\n\
export const NOTIFY_CLIPBOARD_SET = '{NOTIFY_CLIPBOARD_SET}';\n\
export const REQUEST_CLIPBOARD_GET = '{REQUEST_CLIPBOARD_GET}';\n"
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
        ];
        for (key, value) in expected_entries {
            let needle = format!("{key} = \"{value}\"");
            assert!(
                lua_src.contains(&needle),
                "expected `{needle}` in {}",
                lua_path.display()
            );
        }

        for removed in [
            "webnvim_image",
            "webnvim_preview",
            "webnvim_mode",
            "webnvim_split_zoom",
            "image_actions",
            "preview_events",
        ] {
            assert!(
                !lua_src.contains(removed),
                "unexpected removed symbol `{removed}` in {}",
                lua_path.display()
            );
        }
    }
}
