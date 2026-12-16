use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::time::Duration;

use axum::Json;
use axum::body::Body;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{Html, IntoResponse, Response};
use futures_util::stream;
use rmpv::Value;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;
use webnvim_protocol::{PREVIEW_EVENT_CHANGE, PREVIEW_EVENT_SAVE, PreviewEventKind};

use crate::file_service::normalized_rel_string;
use crate::image_service::{ImageFormat, apply_image_response_headers, map_str};
use crate::path_guard::{resolve_candidate_within_root, resolve_within_root};
use crate::{
    AppState, json_error, missing_static_handler, path_guard_error_response, resolve_static_dir,
};

const PREVIEW_HUB_CAPACITY: usize = 256;

/// Supported document formats served by `/p/<path>` and `/api/preview/content`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PreviewKind {
    Markdown,
    Html,
}

impl PreviewKind {
    pub fn from_path(path: &Path) -> Option<Self> {
        let ext = path.extension()?.to_str()?.to_ascii_lowercase();
        match ext.as_str() {
            "md" | "markdown" | "mdown" | "mkd" => Some(Self::Markdown),
            "html" | "htm" => Some(Self::Html),
            _ => None,
        }
    }
}

/// Live-reload update event broadcast over `/api/preview/events`.
#[derive(Debug, Clone, Serialize)]
pub struct PreviewStreamEvent {
    pub event: PreviewEventKind,
    pub path: String,
    pub kind: PreviewKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip)]
    pub canonical_path: PathBuf,
}

/// Broadcast hub for live-reloading preview events emitted by active Neovim sessions.
#[derive(Debug)]
pub struct PreviewHub {
    tx: broadcast::Sender<PreviewStreamEvent>,
}

impl Default for PreviewHub {
    fn default() -> Self {
        let (tx, _) = broadcast::channel(PREVIEW_HUB_CAPACITY);
        Self { tx }
    }
}

impl PreviewHub {
    pub fn subscribe(&self) -> broadcast::Receiver<PreviewStreamEvent> {
        self.tx.subscribe()
    }

    /// Validates a `webnvim_preview` RPC notification against `base_dir` and broadcasts
    /// matching workspace-contained updates to active preview subscribers.
    pub fn handle_rpc_notification(&self, session_id: &str, base_dir: &Path, payload: &Value) {
        let Some(event_str) = map_str(payload, "event") else {
            return;
        };
        let event = match event_str {
            PREVIEW_EVENT_CHANGE => PreviewEventKind::Change,
            PREVIEW_EVENT_SAVE => PreviewEventKind::Save,
            _ => return,
        };
        let Some(raw_path) = map_str(payload, "path").map(str::trim) else {
            return;
        };
        if raw_path.is_empty() {
            return;
        }

        let Ok(canon_path) = resolve_candidate_within_root(base_dir, Path::new(raw_path)) else {
            return;
        };
        let Some(kind) = PreviewKind::from_path(&canon_path) else {
            return;
        };
        let Ok(Some(rel_path)) = canonical_rel_path(base_dir, &canon_path) else {
            return;
        };

        let mut content = map_str(payload, "content").map(ToOwned::to_owned);
        if content.is_none() && event == PreviewEventKind::Save {
            content = std::fs::read_to_string(&canon_path).ok();
        }

        let _ = self.tx.send(PreviewStreamEvent {
            event,
            path: rel_path,
            kind,
            content,
            session_id: Some(session_id.to_string()),
            canonical_path: canon_path,
        });
    }
}

#[derive(Debug, Deserialize)]
pub struct PreviewPathQuery {
    pub path: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct PreviewContentResponse {
    pub path: String,
    pub kind: PreviewKind,
    pub content: String,
}

enum PreviewResolveError {
    NotFound,
    Response(Response),
}

impl PreviewResolveError {
    fn into_response(self) -> Response {
        match self {
            Self::NotFound => json_error(StatusCode::NOT_FOUND, "path not found"),
            Self::Response(resp) => resp,
        }
    }
}

fn canonical_rel_path(base_dir: &Path, canon_path: &Path) -> Result<Option<String>, std::io::Error> {
    let canon_base = std::fs::canonicalize(base_dir)?;
    let Ok(rel) = canon_path.strip_prefix(&canon_base) else {
        return Ok(None);
    };
    let rel_path = normalized_rel_string(rel);
    if rel_path.is_empty() {
        return Ok(None);
    }
    Ok(Some(rel_path))
}

async fn resolve_preview_file(
    state: &AppState,
    raw_path: Option<&str>,
) -> Result<(PathBuf, String, PreviewKind), PreviewResolveError> {
    let trimmed = raw_path.map(str::trim).unwrap_or("");
    if trimmed.is_empty() {
        return Err(PreviewResolveError::Response(json_error(
            StatusCode::BAD_REQUEST,
            "empty path",
        )));
    }

    let base_dir_str = state.settings.get().await.default_base_dir;
    let base_dir = Path::new(&base_dir_str);
    let canon_path = match resolve_within_root(base_dir, Path::new(trimmed)) {
        Ok(p) => p,
        Err(crate::path_guard::PathGuardError::NotFound) => {
            return Err(PreviewResolveError::NotFound);
        }
        Err(err) => return Err(PreviewResolveError::Response(path_guard_error_response(err))),
    };

    let meta = match tokio::fs::metadata(&canon_path).await {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(PreviewResolveError::NotFound);
        }
        Err(err) => {
            return Err(PreviewResolveError::Response(json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                err.to_string(),
            )));
        }
    };
    if !meta.is_file() {
        return Err(PreviewResolveError::Response(json_error(
            StatusCode::FORBIDDEN,
            "path is not a regular file",
        )));
    }

    let Some(kind) = PreviewKind::from_path(&canon_path) else {
        return Err(PreviewResolveError::Response(json_error(
            StatusCode::FORBIDDEN,
            "unsupported preview file type",
        )));
    };

    let rel_path = match canonical_rel_path(base_dir, &canon_path) {
        Ok(Some(rel)) => rel,
        Ok(None) => {
            return Err(PreviewResolveError::Response(json_error(
                StatusCode::FORBIDDEN,
                "path resolves outside allowed root",
            )));
        }
        Err(err) => {
            return Err(PreviewResolveError::Response(json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                err.to_string(),
            )));
        }
    };

    Ok((canon_path, rel_path, kind))
}

async fn read_spa_index_html(state: &AppState) -> Option<String> {
    let dir = resolve_static_dir(state.static_dir.as_ref())?;
    tokio::fs::read_to_string(dir.join("index.html")).await.ok()
}

/// Axum handler for `GET /p/{*path}` — enforces root containment and serves the SPA shell.
pub async fn preview_page_handler(
    AxumPath(raw_path): AxumPath<String>,
    State(state): State<AppState>,
) -> Response {
    let status = match resolve_preview_file(&state, Some(&raw_path)).await {
        Ok(_) => StatusCode::OK,
        Err(PreviewResolveError::NotFound) => StatusCode::NOT_FOUND,
        Err(PreviewResolveError::Response(resp)) => return resp,
    };

    if let Some(html) = read_spa_index_html(&state).await {
        return (status, Html(html)).into_response();
    }
    if status == StatusCode::NOT_FOUND {
        return json_error(StatusCode::NOT_FOUND, "preview file not found");
    }
    missing_static_handler().await.into_response()
}

/// Axum handler for `GET /api/preview/content?path=<rel>`.
pub async fn get_preview_content_handler(
    State(state): State<AppState>,
    Query(query): Query<PreviewPathQuery>,
) -> Response {
    let (canon_path, rel_path, kind) =
        match resolve_preview_file(&state, query.path.as_deref()).await {
            Ok(ok) => ok,
            Err(err) => return err.into_response(),
        };

    let content = match tokio::fs::read_to_string(&canon_path).await {
        Ok(c) => c,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return json_error(StatusCode::NOT_FOUND, "preview file not found");
        }
        Err(err) => {
            return json_error(
                StatusCode::BAD_REQUEST,
                format!("failed to read UTF-8 preview content: {err}"),
            );
        }
    };

    let mut resp = Json(PreviewContentResponse {
        path: rel_path,
        kind,
        content,
    })
    .into_response();
    let h = resp.headers_mut();
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

/// Axum handler for `GET /api/preview/asset?path=<rel>` — serves relative images within `default_base_dir`.
pub async fn get_preview_asset_handler(
    State(state): State<AppState>,
    Query(query): Query<PreviewPathQuery>,
) -> Response {
    let trimmed = query.path.as_deref().map(str::trim).unwrap_or("");
    if trimmed.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "empty path");
    }

    let base_dir_str = state.settings.get().await.default_base_dir;
    let canon_path = match resolve_within_root(Path::new(&base_dir_str), Path::new(trimmed)) {
        Ok(p) => p,
        Err(err) => return path_guard_error_response(err),
    };

    let Ok(meta) = tokio::fs::metadata(&canon_path).await else {
        return json_error(StatusCode::NOT_FOUND, "asset not found");
    };
    if !meta.is_file() {
        return json_error(StatusCode::FORBIDDEN, "asset is not a regular file");
    }

    let Some(format) = ImageFormat::from_path(&canon_path) else {
        return json_error(StatusCode::FORBIDDEN, "unsupported preview asset type");
    };

    let bytes = match tokio::fs::read(&canon_path).await {
        Ok(b) => b,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return json_error(StatusCode::NOT_FOUND, "asset not found");
        }
        Err(err) => {
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string());
        }
    };

    let mut resp = Response::new(Body::from(bytes));
    *resp.status_mut() = StatusCode::OK;
    apply_image_response_headers(resp.headers_mut(), format, "no-store");
    resp
}

/// Axum handler for `GET /api/preview/events?path=<rel>` — live-reload SSE stream.
pub async fn preview_events_handler(
    State(state): State<AppState>,
    Query(query): Query<PreviewPathQuery>,
) -> Response {
    let (canon_path, _rel_path, _kind) =
        match resolve_preview_file(&state, query.path.as_deref()).await {
            Ok(ok) => ok,
            Err(err) => return err.into_response(),
        };

    let rx = state.preview_hub.subscribe();
    let stream = stream::unfold((rx, canon_path), |(mut rx, target)| async move {
        loop {
            match rx.recv().await {
                Ok(ev) => {
                    if ev.canonical_path == target {
                        if let Ok(sse_ev) = Event::default().event("preview").json_data(&ev) {
                            return Some((Ok::<Event, Infallible>(sse_ev), (rx, target)));
                        }
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return None,
            }
        }
    });

    Sse::new(stream)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn preview_kind_detects_markdown_and_html_case_insensitively() {
        assert_eq!(PreviewKind::from_path(Path::new("readme.md")), Some(PreviewKind::Markdown));
        assert_eq!(PreviewKind::from_path(Path::new("DOC.MARKDOWN")), Some(PreviewKind::Markdown));
        assert_eq!(PreviewKind::from_path(Path::new("index.html")), Some(PreviewKind::Html));
        assert_eq!(PreviewKind::from_path(Path::new("page.HTM")), Some(PreviewKind::Html));
        assert_eq!(PreviewKind::from_path(Path::new("secret.env")), None);
        assert_eq!(PreviewKind::from_path(Path::new("notes.txt")), None);
    }

    #[test]
    fn preview_hub_filters_out_of_root_and_broadcasts_contained_events() {
        let root = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let inside_file = root.path().join("docs").join("note.md");
        std::fs::create_dir_all(inside_file.parent().unwrap()).unwrap();
        std::fs::write(&inside_file, "# Hello").unwrap();
        let outside_file = outside.path().join("secret.md");
        std::fs::write(&outside_file, "# Secret").unwrap();

        let hub = PreviewHub::default();
        let mut rx = hub.subscribe();

        let outside_payload = Value::Map(vec![
            (Value::from("event"), Value::from("save")),
            (Value::from("path"), Value::from(outside_file.to_string_lossy().as_ref())),
            (Value::from("content"), Value::from("# Secret")),
        ]);
        hub.handle_rpc_notification("default", root.path(), &outside_payload);
        assert!(rx.try_recv().is_err());

        let inside_payload = Value::Map(vec![
            (Value::from("event"), Value::from("change")),
            (Value::from("path"), Value::from(inside_file.to_string_lossy().as_ref())),
            (Value::from("content"), Value::from("# Updated")),
        ]);
        hub.handle_rpc_notification("default", root.path(), &inside_payload);
        let ev = rx.try_recv().expect("expected contained preview event");
        assert_eq!(ev.event, PreviewEventKind::Change);
        assert_eq!(ev.path, "docs/note.md");
        assert_eq!(ev.kind, PreviewKind::Markdown);
        assert_eq!(ev.content.as_deref(), Some("# Updated"));

        // Save notification without inline content falls back to reading from disk,
        // and explicit Nil optional fields deserialize cleanly.
        let save_no_content = Value::Map(vec![
            (Value::from("event"), Value::from("save")),
            (Value::from("path"), Value::from("docs/note.md")),
            (Value::from("content"), Value::Nil),
            (Value::from("bufnr"), Value::from(4)),
        ]);
        hub.handle_rpc_notification("default", root.path(), &save_no_content);
        let save_ev = rx.try_recv().expect("expected save preview event");
        assert_eq!(save_ev.event, PreviewEventKind::Save);
        assert_eq!(save_ev.path, "docs/note.md");
        assert_eq!(save_ev.content.as_deref(), Some("# Hello"));

        // Unknown event is ignored.
        let bad_event = Value::Map(vec![
            (Value::from("event"), Value::from("unknown")),
            (Value::from("path"), Value::from("docs/note.md")),
        ]);
        hub.handle_rpc_notification("default", root.path(), &bad_event);
        assert!(rx.try_recv().is_err());
    }
}
