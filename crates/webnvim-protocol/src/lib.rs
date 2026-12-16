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

/// Custom webnvim RPC notification identifiers (shared contract with Lua companion).
pub const NOTIFY_CLIPBOARD_SET: &str = "webnvim_clipboard_set";
pub const NOTIFY_IMAGE: &str = "webnvim_image";
pub const NOTIFY_PREVIEW: &str = "webnvim_preview";
pub const NOTIFY_MODE: &str = "webnvim_mode";
pub const NOTIFY_SPLIT_ZOOM: &str = "webnvim_split_zoom";

/// Persistent user settings shared between daemon, WASM core, and frontend.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ServerSettings {
    pub font_family: String,
    pub font_size: f32,
    pub line_height: f32,
    pub cursor_animation: bool,
    pub scroll_animation: bool,
    pub theme: Option<String>,
}

impl Default for ServerSettings {
    fn default() -> Self {
        Self {
            font_family: "JetBrains Mono".to_string(),
            font_size: 14.0,
            line_height: 1.25,
            cursor_animation: true,
            scroll_animation: true,
            theme: None,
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

/// UI attach capabilities sent to `nvim_ui_attach`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UiAttachOptions {
    pub ext_linegrid: bool,
    pub rgb: bool,
}

impl Default for UiAttachOptions {
    fn default() -> Self {
        Self {
            ext_linegrid: true,
            rgb: true,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_default_roundtrip() {
        let defaults = ServerSettings::default();
        let json = serde_json::to_string(&defaults).expect("serialize settings");
        let parsed: ServerSettings = serde_json::from_str(&json).expect("deserialize settings");
        assert_eq!(defaults, parsed);
        assert_eq!(parsed.font_family, "JetBrains Mono");
        assert!((parsed.font_size - 14.0).abs() < f32::EPSILON);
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
}
