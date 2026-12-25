#![deny(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

pub use webnvim_protocol::{API_HEALTH_ROUTE, DEFAULT_HOST, DEFAULT_PORT, WS_ROUTE};
pub use webnvim_system::{DEFAULT_MAX_FILE_BYTES, HostFsService, path_guard};
pub mod fs_routes;
pub mod ws;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::extract::{Request, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::json;
use tokio::sync::watch;
use tower_http::services::{ServeDir, ServeFile};

use crate::ws::{validate_host, ws_upgrade_handler};

#[derive(Debug, Clone)]
pub struct DaemonConfig {
    pub workspace_root: PathBuf,
    pub home_dir: Option<PathBuf>,
    pub static_dir: Option<PathBuf>,
    pub allowed_origins: Vec<String>,
    pub max_file_bytes: u64,
    /// If set, each request must have the cookie `webnvim_token=<token>`.
    pub token: Option<String>,
}

impl DaemonConfig {
    #[must_use]
    pub fn new(workspace_root: PathBuf) -> Self {
        Self {
            workspace_root,
            home_dir: None,
            static_dir: None,
            allowed_origins: Vec::new(),
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            token: None,
        }
    }
}

fn canonicalize_dir_root(label: &str, root: &Path) -> anyhow::Result<PathBuf> {
    let canon = std::fs::canonicalize(root)
        .map_err(|err| anyhow::anyhow!("failed to canonicalize {label} {}: {err}", root.display()))?;
    let meta = std::fs::metadata(&canon)
        .map_err(|err| anyhow::anyhow!("failed to stat {label} {}: {err}", root.display()))?;
    if !meta.is_dir() {
        anyhow::bail!("{label} {} is not a directory", root.display());
    }
    Ok(canon)
}

fn create_runtime_dir() -> Option<Arc<tempfile::TempDir>> {
    if !cfg!(unix) {
        return None;
    }
    let mut builder = tempfile::Builder::new();
    builder.prefix("webnvim-");
    #[cfg(unix)]
    builder.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700));
    builder
        .tempdir_in("/tmp")
        .inspect_err(|err| tracing::warn!("no runtime directory for sockets: {err}"))
        .ok()
        .map(Arc::new)
}

#[derive(Clone)]
pub struct AppState {
    pub config: DaemonConfig,
    pub canon_workspace_root: PathBuf,
    pub canon_home_dir: Option<PathBuf>,
    pub host_fs: HostFsService,
    /// `$XDG_RUNTIME_DIR` of the editor, so that host processes reach its sockets. Private to the
    /// user, short enough for a socket path, and removed when the daemon exits.
    pub runtime_dir: Option<Arc<tempfile::TempDir>>,
    /// Send `true` to make each `/ws` connection clean up. Each one holds a receiver until it has
    /// done so, so `closed()` then waits for all of them.
    pub shutdown: watch::Sender<bool>,
}

impl AppState {
    pub fn new(config: DaemonConfig) -> anyhow::Result<Self> {
        let canon_workspace_root = canonicalize_dir_root("workspace_root", &config.workspace_root)?;
        let canon_home_dir = match config.home_dir.as_deref() {
            Some(home) if !home.as_os_str().is_empty() => {
                Some(canonicalize_dir_root("home_dir", home)?)
            }
            _ => None,
        };
        let host_fs = HostFsService::from_canon_roots(
            canon_workspace_root.clone(),
            // The whole host filesystem: `spawn_*` already runs commands anywhere.
            vec![PathBuf::from("/")],
            config.max_file_bytes,
        );
        Ok(Self {
            config,
            canon_workspace_root,
            canon_home_dir,
            host_fs,
            runtime_dir: create_runtime_dir(),
            shutdown: watch::Sender::new(false),
        })
    }
}

pub fn build_router(state: AppState) -> Router {
    let mut router = Router::new()
        .route(WS_ROUTE, get(ws_upgrade_handler))
        .route(API_HEALTH_ROUTE, get(health_handler))
        .merge(fs_routes::fs_router(state.clone()));

    if let Some(dir) = resolve_static_dir(state.config.static_dir.as_ref()) {
        let manifest_path = dir.join("manifest.webmanifest");
        let icons_dir = dir.join("icons");
        let index_file = dir.join("index.html");
        let assets = ServeDir::new(dir.join("assets"))
            .precompressed_gzip()
            .append_index_html_on_directories(false);
        let serve = ServeDir::new(&dir)
            .precompressed_gzip()
            .fallback(ServeFile::new(index_file).precompressed_gzip());
        let static_router = Router::new()
            .route(
                "/manifest.webmanifest",
                get(move || serve_manifest_file(manifest_path.clone())),
            )
            .nest_service("/icons", ServeDir::new(icons_dir))
            // No SPA fallback: a missing asset must be a 404, not an immutable `index.html`.
            .nest_service("/assets", assets)
            .fallback_service(serve)
            .layer(middleware::map_response(vary_on_encoding));
        router = router.merge(static_router);
    } else {
        router = router.fallback(missing_static_handler);
    }

    router
        .layer(middleware::from_fn_with_state(state.clone(), require_token))
        .layer(middleware::from_fn_with_state(state.clone(), require_allowed_host))
        .layer(middleware::from_fn(coop_coep_headers))
        .with_state(state)
}

fn cache_control(path: &str, status: StatusCode) -> Option<&'static str> {
    if path.starts_with("/assets/") {
        // Vite puts a content hash or the nvim-wasm SHA in every URL under `/assets/`.
        if status.is_success() || status == StatusCode::NOT_MODIFIED {
            return Some("public, max-age=31536000, immutable");
        }
        return Some("no-cache");
    }
    (matches!(
        path,
        "/" | "/index.html" | "/nvim-worker.js" | "/mobile" | "/mobile/" | "/mobile/index.html"
    ) || path.starts_with("/api/"))
        .then_some("no-cache")
}

/// `ServeDir` selects the `.gz` file from `Accept-Encoding`, but does not send `Vary`.
async fn vary_on_encoding(mut resp: Response) -> Response {
    resp.headers_mut()
        .insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    resp
}

/// Rejects untrusted `Host` values on every route, so new endpoints are covered by default.
async fn require_allowed_host(State(state): State<AppState>, req: Request, next: Next) -> Response {
    match validate_host(req.headers(), req.uri(), &state.config.allowed_origins) {
        Ok(()) => next.run(req).await,
        Err(status) => (
            status,
            Json(json!({ "error": "host not allowed; add it with --origin" })),
        )
            .into_response(),
    }
}

/// Rejects requests without the token cookie on every route, if the daemon has a token.
async fn require_token(State(state): State<AppState>, req: Request, next: Next) -> Response {
    let Some(token) = state.config.token.as_deref() else {
        return next.run(req).await;
    };
    let authorized = req
        .headers()
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .any(|pair| pair.trim().strip_prefix("webnvim_token=") == Some(token));
    if authorized {
        next.run(req).await
    } else {
        StatusCode::UNAUTHORIZED.into_response()
    }
}

async fn coop_coep_headers(req: Request, next: Next) -> Response {
    let path = req.uri().path().to_owned();
    let mut resp = next.run(req).await;
    let cache_control = cache_control(&path, resp.status());
    let headers = resp.headers_mut();
    headers.insert(
        header::HeaderName::from_static("cross-origin-opener-policy"),
        HeaderValue::from_static("same-origin"),
    );
    headers.insert(
        header::HeaderName::from_static("cross-origin-embedder-policy"),
        HeaderValue::from_static("require-corp"),
    );
    headers.insert(
        header::HeaderName::from_static("x-webnvim-daemon"),
        HeaderValue::from_static("1"),
    );
    if let Some(value) = cache_control {
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static(value));
    }
    resp
}

pub(crate) fn resolve_static_dir(configured: Option<&PathBuf>) -> Option<PathBuf> {
    if let Some(dir) = configured {
        if dir.exists() {
            return Some(dir.clone());
        }
        return None;
    }
    let default_dist = PathBuf::from("web/dist");
    if default_dist.exists() {
        Some(default_dist)
    } else {
        None
    }
}

async fn health_handler(State(state): State<AppState>) -> impl IntoResponse {
    Json(json!({
        "status": "ok",
        "workspace_root": state.canon_workspace_root.to_string_lossy(),
        "home_dir": state.canon_home_dir.as_ref().map(|p| p.to_string_lossy()),
        // Neovim in the browser searches and extends this, not a `PATH` of its own.
        "path": std::env::var("PATH").ok(),
        // The default of `'shell'`.
        "shell": std::env::var("SHELL").ok(),
        "runtime_dir": state.runtime_dir.as_ref().map(|d| d.path().to_string_lossy()),
    }))
}

async fn serve_manifest_file(path: PathBuf) -> Response {
    match tokio::fs::read(&path).await {
        Ok(bytes) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/manifest+json")],
            bytes,
        )
            .into_response(),
        Err(_) => (StatusCode::NOT_FOUND, "manifest.webmanifest not found").into_response(),
    }
}

async fn missing_static_handler() -> impl IntoResponse {
    (
        StatusCode::NOT_FOUND,
        "webnvim frontend assets not found; pass --static-dir <path> or build web/dist",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[tokio::test]
    async fn app_state_validates_roots() {
        let ws = TempDir::new().unwrap_or_else(|e| panic!("ws tempdir: {e}"));
        let file_path = ws.path().join("not_a_dir.txt");
        std::fs::write(&file_path, b"hi").unwrap_or_else(|e| panic!("write file: {e}"));

        let mut bad_home = DaemonConfig::new(ws.path().to_path_buf());
        bad_home.home_dir = Some(file_path);
        assert!(AppState::new(bad_home).is_err());

        let state = AppState::new(DaemonConfig::new(ws.path().to_path_buf()))
            .unwrap_or_else(|e| panic!("app state: {e}"));
        assert_eq!(
            state.host_fs.canon_roots(),
            [state.canon_workspace_root.clone(), PathBuf::from("/")]
        );
    }
}
