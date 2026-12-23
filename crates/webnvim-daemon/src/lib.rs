#![deny(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

pub use webnvim_protocol::{API_HEALTH_ROUTE, DEFAULT_HOST, DEFAULT_PORT, HEALTH_ROUTE, WS_ROUTE};
pub use webnvim_system::{DEFAULT_MAX_FILE_BYTES, HostFsService, path_guard};
pub mod fs_routes;
pub mod ws;

use std::path::{Path, PathBuf};

use axum::extract::{Request, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::json;
use tower_http::services::{ServeDir, ServeFile};

use crate::ws::{validate_host, ws_upgrade_handler};

#[derive(Debug, Clone)]
pub struct DaemonConfig {
    pub workspace_root: PathBuf,
    pub extra_roots: Vec<PathBuf>,
    pub home_dir: Option<PathBuf>,
    pub static_dir: Option<PathBuf>,
    pub allowed_origins: Vec<String>,
    pub max_file_bytes: u64,
}

impl DaemonConfig {
    #[must_use]
    pub fn new(workspace_root: PathBuf) -> Self {
        Self {
            workspace_root,
            extra_roots: Vec::new(),
            home_dir: None,
            static_dir: None,
            allowed_origins: Vec::new(),
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
        }
    }
}

fn canonicalize_dir_root(label: &str, root: &Path) -> anyhow::Result<PathBuf> {
    let canon = path_guard::canonicalize_root(root)
        .map_err(|err| anyhow::anyhow!("failed to canonicalize {label} {}: {err}", root.display()))?;
    let meta = std::fs::metadata(&canon)
        .map_err(|err| anyhow::anyhow!("failed to stat {label} {}: {err}", root.display()))?;
    if !meta.is_dir() {
        anyhow::bail!("{label} {} is not a directory", root.display());
    }
    Ok(canon)
}

#[derive(Clone)]
pub struct AppState {
    pub config: DaemonConfig,
    pub canon_workspace_root: PathBuf,
    pub canon_home_dir: Option<PathBuf>,
    pub host_fs: HostFsService,
}

impl AppState {
    pub fn new(config: DaemonConfig) -> anyhow::Result<Self> {
        let canon_workspace_root = canonicalize_dir_root("workspace_root", &config.workspace_root)?;
        let mut canon_extra_roots = Vec::with_capacity(config.extra_roots.len() + 1);
        let canon_home_dir = match config.home_dir.as_deref() {
            Some(home) if !home.as_os_str().is_empty() => {
                let canon = canonicalize_dir_root("home_dir", home)?;
                canon_extra_roots.push(canon.clone());
                Some(canon)
            }
            _ => None,
        };
        for root in &config.extra_roots {
            if root.as_os_str().is_empty() {
                continue;
            }
            canon_extra_roots.push(canonicalize_dir_root("extra fs root", root)?);
        }
        let host_fs = HostFsService::from_canon_roots(
            canon_workspace_root.clone(),
            canon_extra_roots,
            config.max_file_bytes,
        );
        Ok(Self {
            config,
            canon_workspace_root,
            canon_home_dir,
            host_fs,
        })
    }
}

pub fn build_router(state: AppState) -> Router {
    let mut router = Router::new()
        .route(WS_ROUTE, get(ws_upgrade_handler))
        .route(HEALTH_ROUTE, get(health_handler))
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
    (matches!(path, "/" | "/index.html" | "/nvim-worker.js") || path.starts_with("/api/"))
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
    let fs_roots: Vec<String> = state
        .host_fs
        .canon_roots()
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    Json(json!({
        "status": "ok",
        "workspace_root": state.canon_workspace_root.to_string_lossy(),
        "fs_roots": fs_roots,
        "home_dir": state.canon_home_dir.as_ref().map(|p| p.to_string_lossy()),
        "max_file_bytes": state.host_fs.max_file_bytes(),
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
    async fn app_state_validates_and_deduplicates_extra_roots() {
        let ws = TempDir::new().unwrap_or_else(|e| panic!("ws tempdir: {e}"));
        let ext = TempDir::new().unwrap_or_else(|e| panic!("ext tempdir: {e}"));
        let file_path = ws.path().join("not_a_dir.txt");
        std::fs::write(&file_path, b"hi").unwrap_or_else(|e| panic!("write file: {e}"));

        let home = TempDir::new().unwrap_or_else(|e| panic!("home tempdir: {e}"));
        let mut bad_home = DaemonConfig::new(ws.path().to_path_buf());
        bad_home.home_dir = Some(file_path.clone());
        assert!(AppState::new(bad_home).is_err());

        let mut bad_missing = DaemonConfig::new(ws.path().to_path_buf());
        bad_missing.extra_roots = vec![ws.path().join("does_not_exist")];
        assert!(AppState::new(bad_missing).is_err());

        let mut bad_file = DaemonConfig::new(ws.path().to_path_buf());
        bad_file.extra_roots = vec![file_path];
        assert!(AppState::new(bad_file).is_err());

        let mut dup_cfg = DaemonConfig::new(ws.path().to_path_buf());
        dup_cfg.home_dir = Some(home.path().to_path_buf());
        dup_cfg.extra_roots = vec![
            PathBuf::new(),
            ws.path().to_path_buf(),
            home.path().to_path_buf(),
            ext.path().to_path_buf(),
            ext.path().to_path_buf(),
        ];
        let state = AppState::new(dup_cfg).unwrap_or_else(|e| panic!("app state: {e}"));
        assert_eq!(state.host_fs.canon_roots().len(), 3);
        assert!(state.canon_home_dir.is_some());
    }
}
