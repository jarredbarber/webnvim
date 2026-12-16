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

/// Msgpack-RPC message type tags.
pub const RPC_REQUEST: u64 = 0;
pub const RPC_RESPONSE: u64 = 1;
pub const RPC_NOTIFICATION: u64 = 2;

/// Standard Neovim Msgpack-RPC method names.
pub const NVIM_UI_ATTACH: &str = "nvim_ui_attach";
pub const NVIM_UI_DETACH: &str = "nvim_ui_detach";
pub const NVIM_UI_TRY_RESIZE: &str = "nvim_ui_try_resize";
pub const NVIM_INPUT: &str = "nvim_input";
pub const NVIM_COMMAND: &str = "nvim_command";
pub const NVIM_EVAL: &str = "nvim_eval";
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

/// Custom webnvim RPC request identifiers (shared contract with Lua companion).
pub const REQUEST_CLIPBOARD_GET: &str = "webnvim_clipboard_get";

/// Neovim clipboard register names synchronized with the browser OS clipboard.
pub const CLIPBOARD_REGISTER_PLUS: &str = "+";
pub const CLIPBOARD_REGISTER_STAR: &str = "*";

/// Returns `true` for supported clipboard registers (`+` or `*`).
pub fn is_valid_clipboard_register(register: &str) -> bool {
    register == CLIPBOARD_REGISTER_PLUS || register == CLIPBOARD_REGISTER_STAR
}

/// Shared catalog of custom Lua-to-browser Msgpack-RPC methods.
///
/// Reserving all companion notification/request methods in one enum keeps
/// clipboard (#14), inline images (#15), live previews (#19), and mode/split-zoom
/// (#22) aligned on the same RPC channel and naming convention.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CustomRpcMethod {
    ClipboardSet,
    ClipboardGet,
    Image,
    Preview,
    Mode,
    SplitZoom,
}

impl CustomRpcMethod {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ClipboardSet => NOTIFY_CLIPBOARD_SET,
            Self::ClipboardGet => REQUEST_CLIPBOARD_GET,
            Self::Image => NOTIFY_IMAGE,
            Self::Preview => NOTIFY_PREVIEW,
            Self::Mode => NOTIFY_MODE,
            Self::SplitZoom => NOTIFY_SPLIT_ZOOM,
        }
    }

    pub fn from_method(method: &str) -> Option<Self> {
        match method {
            NOTIFY_CLIPBOARD_SET => Some(Self::ClipboardSet),
            REQUEST_CLIPBOARD_GET => Some(Self::ClipboardGet),
            NOTIFY_IMAGE => Some(Self::Image),
            NOTIFY_PREVIEW => Some(Self::Preview),
            NOTIFY_MODE => Some(Self::Mode),
            NOTIFY_SPLIT_ZOOM => Some(Self::SplitZoom),
            _ => None,
        }
    }

    /// Returns `true` when the method uses `RPC_REQUEST` (expects an `RPC_RESPONSE`),
    /// or `false` when it is a fire-and-forget `RPC_NOTIFICATION`.
    pub const fn is_request(self) -> bool {
        matches!(self, Self::ClipboardGet)
    }
}

/// Shared trait implemented by typed custom webnvim RPC payload structs.
pub trait CustomRpcPayload {
    const METHOD: CustomRpcMethod;
}

/// Payload emitted with `NOTIFY_CLIPBOARD_SET` when Neovim yanks/writes to `+` or `*`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClipboardSetPayload {
    pub register: String,
    pub lines: Vec<String>,
    pub regtype: String,
}

impl CustomRpcPayload for ClipboardSetPayload {
    const METHOD: CustomRpcMethod = CustomRpcMethod::ClipboardSet;
}

impl ClipboardSetPayload {
    /// Joins Neovim clipboard lines into plain text for `navigator.clipboard.writeText`.
    pub fn to_text(&self) -> String {
        self.lines.join("\n")
    }
}

/// Request payload emitted with `REQUEST_CLIPBOARD_GET` when Neovim reads `+` or `*`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClipboardGetRequest {
    pub register: String,
}

impl CustomRpcPayload for ClipboardGetRequest {
    const METHOD: CustomRpcMethod = CustomRpcMethod::ClipboardGet;
}

/// Msgpack-RPC result tuple `[lines, regtype]` returned in `RPC_RESPONSE` for `REQUEST_CLIPBOARD_GET`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClipboardGetResponse(pub Vec<String>, pub String);

impl ClipboardGetResponse {
    /// Empty clipboard fallback (`[[], "v"]`) when clipboard sync is disabled or unavailable.
    pub fn empty() -> Self {
        Self(Vec::new(), "v".to_string())
    }

    /// Converts plain text from `navigator.clipboard.readText()` into `[lines, regtype]`,
    /// preserving linewise (`"V"`) vs charwise (`"v"`) semantics.
    pub fn from_text(text: &str) -> Self {
        let normalized = text.replace("\r\n", "\n");
        if normalized.is_empty() {
            return Self::empty();
        }
        let regtype = if normalized.ends_with('\n') { "V" } else { "v" };
        let lines = normalized.split('\n').map(str::to_string).collect();
        Self(lines, regtype.to_string())
    }

    pub fn lines(&self) -> &[String] {
        &self.0
    }

    pub fn regtype(&self) -> &str {
        &self.1
    }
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
        {
            let path = std::path::Path::new(trimmed);
            if !path.exists() {
                return Err(format!("default_base_dir does not exist: {trimmed}"));
            }
            if !path.is_dir() {
                return Err(format!("default_base_dir is not a directory: {trimmed}"));
            }
        }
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
        };
        let json = serde_json::to_string(&info).expect("serialize session info");
        let parsed: SessionInfo = serde_json::from_str(&json).expect("deserialize session info");
        assert_eq!(info, parsed);
    }

    #[test]
    fn custom_rpc_method_catalog_maps_all_methods() {
        let methods = [
            (CustomRpcMethod::ClipboardSet, NOTIFY_CLIPBOARD_SET, false),
            (CustomRpcMethod::ClipboardGet, REQUEST_CLIPBOARD_GET, true),
            (CustomRpcMethod::Image, NOTIFY_IMAGE, false),
            (CustomRpcMethod::Preview, NOTIFY_PREVIEW, false),
            (CustomRpcMethod::Mode, NOTIFY_MODE, false),
            (CustomRpcMethod::SplitZoom, NOTIFY_SPLIT_ZOOM, false),
        ];
        for (variant, wire, is_req) in methods {
            assert_eq!(variant.as_str(), wire);
            assert_eq!(CustomRpcMethod::from_method(wire), Some(variant));
            assert_eq!(variant.is_request(), is_req);
        }
        assert_eq!(CustomRpcMethod::from_method("unknown"), None);
    }

    #[test]
    fn clipboard_payloads_and_text_roundtrip() {
        assert!(is_valid_clipboard_register("+"));
        assert!(is_valid_clipboard_register("*"));
        assert!(!is_valid_clipboard_register("\""));

        let set_payload = ClipboardSetPayload {
            register: "+".to_string(),
            lines: vec!["line one".to_string(), "".to_string()],
            regtype: "V".to_string(),
        };
        assert_eq!(set_payload.to_text(), "line one\n");

        let resp_linewise = ClipboardGetResponse::from_text("line one\r\nline two\r\n");
        assert_eq!(resp_linewise.lines(), &["line one", "line two", ""]);
        assert_eq!(resp_linewise.regtype(), "V");
        let json = serde_json::to_string(&resp_linewise).unwrap();
        assert_eq!(json, r#"[["line one","line two",""],"V"]"#);

        let resp_charwise = ClipboardGetResponse::from_text("inline text");
        assert_eq!(resp_charwise.lines(), &["inline text"]);
        assert_eq!(resp_charwise.regtype(), "v");

        let empty = ClipboardGetResponse::from_text("");
        assert_eq!(empty, ClipboardGetResponse::empty());
        assert!(empty.lines().is_empty());
        assert_eq!(empty.regtype(), "v");
    }
}
