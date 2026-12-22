pub mod path_guard;

use std::path::PathBuf;

use axum::extract::ws::Message;
use axum::extract::{Request, State, WebSocketUpgrade};
use axum::http::{HeaderValue, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::json;
use tower_http::services::{ServeDir, ServeFile};
use webnvim_protocol::{HEALTH_ROUTE, WS_ROUTE};

#[derive(Clone, Debug, Default)]
pub struct AppState {
    pub static_dir: Option<PathBuf>,
}

impl AppState {
    pub fn new(static_dir: Option<PathBuf>) -> Self {
        Self { static_dir }
    }
}

pub fn build_router(state: AppState) -> Router {
    let mut router = Router::new()
        .route(WS_ROUTE, get(ws_stub_handler))
        .route(HEALTH_ROUTE, get(health_handler));

    if let Some(dir) = resolve_static_dir(state.static_dir.as_ref()) {
        let manifest_path = dir.join("manifest.webmanifest");
        let icons_dir = dir.join("icons");
        let index_file = dir.join("index.html");
        let serve = ServeDir::new(&dir).fallback(ServeFile::new(index_file));
        router = router
            .route(
                "/manifest.webmanifest",
                get(move || serve_manifest_file(manifest_path.clone())),
            )
            .nest_service("/icons", ServeDir::new(icons_dir))
            .fallback_service(serve);
    } else {
        router = router.fallback(missing_static_handler);
    }

    router
        .layer(middleware::from_fn(coop_coep_headers))
        .with_state(state)
}

async fn coop_coep_headers(req: Request, next: Next) -> Response {
    let mut resp = next.run(req).await;
    let headers = resp.headers_mut();
    headers.insert(
        header::HeaderName::from_static("cross-origin-opener-policy"),
        HeaderValue::from_static("same-origin"),
    );
    headers.insert(
        header::HeaderName::from_static("cross-origin-embedder-policy"),
        HeaderValue::from_static("require-corp"),
    );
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

async fn ws_stub_handler(ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(|mut socket| async move {
        let _ = socket.send(Message::Close(None)).await;
    })
    .into_response()
}

async fn health_handler(State(_state): State<AppState>) -> impl IntoResponse {
    Json(json!({
        "status": "ok",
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

pub(crate) async fn missing_static_handler() -> impl IntoResponse {
    (
        StatusCode::NOT_FOUND,
        "webnvim frontend assets not found; pass --static-dir <path> or build web/dist",
    )
}
