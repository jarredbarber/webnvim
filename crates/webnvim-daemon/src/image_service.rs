use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, RwLock};
use std::time::UNIX_EPOCH;

use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use rmpv::Value;
use serde::Deserialize;
use webnvim_protocol::{IMAGE_ACTION_CLEAR, IMAGE_ACTION_PLACE, IMAGE_ACTION_UPDATE};

use crate::AppState;
use crate::path_guard::{
    PathGuardError, resolve_candidate_within_root, resolve_registered_regular_file,
};

const DEFAULT_CACHE_MAX_BYTES: usize = 64 * 1024 * 1024;
const DEFAULT_CACHE_MAX_ENTRIES: usize = 256;
const IMAGE_CACHE_CONTROL: &str = "private, max-age=60, must-revalidate";
const SVG_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

/// Supported inline image formats served by `/api/images`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageFormat {
    Png,
    Webp,
    Jpeg,
    Svg,
}

impl ImageFormat {
    pub fn from_path(path: &Path) -> Option<Self> {
        let ext = path.extension()?.to_str()?.to_ascii_lowercase();
        match ext.as_str() {
            "png" => Some(Self::Png),
            "webp" => Some(Self::Webp),
            "jpg" | "jpeg" => Some(Self::Jpeg),
            "svg" => Some(Self::Svg),
            _ => None,
        }
    }

    pub fn mime_type(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Webp => "image/webp",
            Self::Jpeg => "image/jpeg",
            Self::Svg => "image/svg+xml",
        }
    }
}

#[derive(Debug, Clone)]
struct RegisteredPlacement {
    canonical_path: PathBuf,
    bufnr: Option<u64>,
    win_id: Option<u64>,
    grid_id: Option<u64>,
}

/// Session-scoped registry of explicitly placed non-workspace/temp image assets.
#[derive(Debug, Default)]
pub struct SessionImageRegistry {
    placements: RwLock<HashMap<String, RegisteredPlacement>>,
}

impl SessionImageRegistry {
    pub fn register_placement(
        &self,
        image_id: impl Into<String>,
        path: &Path,
        bufnr: Option<u64>,
        win_id: Option<u64>,
        grid_id: Option<u64>,
    ) -> Result<PathBuf, PathGuardError> {
        let canonical_path = resolve_registered_regular_file(path)?;
        if ImageFormat::from_path(&canonical_path).is_none() {
            return Err(PathGuardError::InvalidPath);
        }
        let mut guard = self.placements.write().expect("image registry write lock");
        guard.insert(
            image_id.into(),
            RegisteredPlacement {
                canonical_path: canonical_path.clone(),
                bufnr,
                win_id,
                grid_id,
            },
        );
        Ok(canonical_path)
    }

    pub fn is_path_registered(&self, canonical_path: &Path) -> bool {
        let guard = self.placements.read().expect("image registry read lock");
        guard
            .values()
            .any(|entry| entry.canonical_path == canonical_path)
    }

    pub fn get_path_by_id(&self, image_id: &str) -> Option<PathBuf> {
        let guard = self.placements.read().expect("image registry read lock");
        guard.get(image_id).map(|entry| entry.canonical_path.clone())
    }

    pub fn placement_count(&self) -> usize {
        self.placements
            .read()
            .expect("image registry read lock")
            .len()
    }

    /// Updates session-scoped registered assets from an outgoing `webnvim_image` Msgpack-RPC
    /// notification map.
    pub fn handle_rpc_notification(&self, payload: &Value) {
        let Some(action) = map_str(payload, "action") else {
            return;
        };
        let image_id = map_str(payload, "image_id").map(ToOwned::to_owned);
        let bufnr = map_u64(payload, "bufnr");
        let win_id = map_u64(payload, "win_id");
        let grid_id = map_u64(payload, "grid_id");
        let src = map_str(payload, "src");

        match action {
            IMAGE_ACTION_PLACE => {
                if let (Some(id), Some(src_path)) = (image_id, src) {
                    let _ = self.register_placement(
                        id,
                        Path::new(src_path),
                        bufnr,
                        win_id,
                        grid_id,
                    );
                }
            }
            IMAGE_ACTION_UPDATE => {
                if let Some(id) = image_id {
                    if let Some(src_path) = src {
                        let _ = self.register_placement(
                            id,
                            Path::new(src_path),
                            bufnr,
                            win_id,
                            grid_id,
                        );
                    } else {
                        let mut guard = self.placements.write().expect("image registry write lock");
                        if let Some(existing) = guard.get_mut(&id) {
                            if bufnr.is_some() {
                                existing.bufnr = bufnr;
                            }
                            if win_id.is_some() {
                                existing.win_id = win_id;
                            }
                            if grid_id.is_some() {
                                existing.grid_id = grid_id;
                            }
                        }
                    }
                }
            }
            IMAGE_ACTION_CLEAR => {
                let mut guard = self.placements.write().expect("image registry write lock");
                if let Some(id) = image_id {
                    guard.remove(&id);
                } else if bufnr.is_some() || win_id.is_some() || grid_id.is_some() {
                    guard.retain(|_, p| {
                        let buf_match = bufnr.is_some_and(|b| p.bufnr == Some(b));
                        let win_match = win_id.is_some_and(|w| p.win_id == Some(w));
                        let grid_match = grid_id.is_some_and(|g| p.grid_id == Some(g));
                        !(buf_match || win_match || grid_match)
                    });
                } else {
                    guard.clear();
                }
            }
            _ => {}
        }
    }
}

fn map_lookup<'a>(val: &'a Value, key: &str) -> Option<&'a Value> {
    val.as_map()?
        .iter()
        .find(|(k, _)| k.as_str() == Some(key))
        .map(|(_, v)| v)
}

pub(crate) fn map_str<'a>(val: &'a Value, key: &str) -> Option<&'a str> {
    map_lookup(val, key)?.as_str()
}

fn map_u64(val: &Value, key: &str) -> Option<u64> {
    let v = map_lookup(val, key)?;
    v.as_u64()
        .or_else(|| v.as_i64().filter(|&n| n >= 0).map(|n| n as u64))
}

#[derive(Debug, Clone)]
struct CachedImageEntry {
    bytes: Bytes,
    format: ImageFormat,
    etag: String,
    len: u64,
    modified_nanos: u128,
    last_used: u64,
}

#[derive(Debug, Default)]
struct ImageCacheInner {
    entries: HashMap<PathBuf, CachedImageEntry>,
    total_bytes: usize,
}

/// Bounded in-memory cache of served image bytes, invalidated when file metadata changes.
#[derive(Debug)]
pub struct ImageCache {
    max_bytes: usize,
    max_entries: usize,
    access_seq: AtomicU64,
    inner: Mutex<ImageCacheInner>,
}

impl Default for ImageCache {
    fn default() -> Self {
        Self::new(DEFAULT_CACHE_MAX_BYTES, DEFAULT_CACHE_MAX_ENTRIES)
    }
}

impl ImageCache {
    pub fn new(max_bytes: usize, max_entries: usize) -> Self {
        Self {
            max_bytes,
            max_entries,
            access_seq: AtomicU64::new(1),
            inner: Mutex::new(ImageCacheInner::default()),
        }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.inner.lock().expect("image cache lock").entries.len()
    }

    async fn load_or_get(
        &self,
        canonical_path: &Path,
        format: ImageFormat,
    ) -> Result<(CachedImageEntry, bool), StatusCode> {
        let meta = tokio::fs::metadata(canonical_path)
            .await
            .map_err(|err| match err.kind() {
                std::io::ErrorKind::NotFound => StatusCode::NOT_FOUND,
                _ => StatusCode::INTERNAL_SERVER_ERROR,
            })?;
        if !meta.is_file() {
            return Err(StatusCode::FORBIDDEN);
        }

        let len = meta.len();
        let modified_nanos = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos());

        {
            let mut guard = self.inner.lock().expect("image cache lock");
            if let Some(entry) = guard.entries.get_mut(canonical_path) {
                if entry.len == len && entry.modified_nanos == modified_nanos && entry.format == format
                {
                    entry.last_used = self.access_seq.fetch_add(1, Ordering::Relaxed);
                    return Ok((entry.clone(), true));
                }
            }
        }

        let raw = tokio::fs::read(canonical_path)
            .await
            .map_err(|err| match err.kind() {
                std::io::ErrorKind::NotFound => StatusCode::NOT_FOUND,
                _ => StatusCode::INTERNAL_SERVER_ERROR,
            })?;
        let bytes = Bytes::from(raw);
        let etag = compute_etag(len, modified_nanos, &bytes);
        let seq = self.access_seq.fetch_add(1, Ordering::Relaxed);
        let entry = CachedImageEntry {
            bytes,
            format,
            etag,
            len,
            modified_nanos,
            last_used: seq,
        };

        self.insert(canonical_path.to_path_buf(), entry.clone());
        Ok((entry, false))
    }

    fn insert(&self, path: PathBuf, entry: CachedImageEntry) {
        let mut guard = self.inner.lock().expect("image cache lock");
        if let Some(prev) = guard.entries.remove(&path) {
            guard.total_bytes = guard.total_bytes.saturating_sub(prev.bytes.len());
        }

        if entry.bytes.len() <= self.max_bytes && self.max_entries > 0 {
            while guard.entries.len() >= self.max_entries
                || guard.total_bytes + entry.bytes.len() > self.max_bytes
            {
                let Some(lru_key) = guard
                    .entries
                    .iter()
                    .min_by_key(|(_, v)| v.last_used)
                    .map(|(k, _)| k.clone())
                else {
                    break;
                };
                if let Some(evicted) = guard.entries.remove(&lru_key) {
                    guard.total_bytes = guard.total_bytes.saturating_sub(evicted.bytes.len());
                }
            }
            guard.total_bytes += entry.bytes.len();
            guard.entries.insert(path, entry);
        }
    }
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

fn compute_etag(len: u64, modified_nanos: u128, bytes: &[u8]) -> String {
    let hash = fnv1a_64(bytes);
    format!("\"{len:x}-{modified_nanos:x}-{hash:016x}\"")
}

fn etag_matches(headers: &HeaderMap, etag: &str) -> bool {
    let Some(raw) = headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let trimmed = raw.trim();
    if trimmed == "*" {
        return true;
    }
    let normalized_target = etag.strip_prefix("W/").unwrap_or(etag);
    trimmed.split(',').any(|candidate| {
        let c = candidate.trim();
        let c_norm = c.strip_prefix("W/").unwrap_or(c);
        c == etag || c_norm == normalized_target
    })
}

#[derive(Debug, Deserialize)]
pub struct ImageQuery {
    pub path: Option<String>,
    pub id: Option<String>,
    pub session: Option<String>,
}

fn map_guard_error_status(err: &PathGuardError) -> StatusCode {
    match err {
        PathGuardError::NotFound => StatusCode::NOT_FOUND,
        PathGuardError::InvalidPath
        | PathGuardError::Traversal
        | PathGuardError::OutsideRoot
        | PathGuardError::NotRegularFile => StatusCode::FORBIDDEN,
        PathGuardError::Io(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

fn apply_cache_headers(headers: &mut HeaderMap, etag: &str, cache_hit: bool) {
    if let Ok(v) = HeaderValue::from_str(etag) {
        headers.insert(header::ETAG, v);
    }
    headers.insert(
        "X-Webnvim-Cache",
        HeaderValue::from_static(if cache_hit { "HIT" } else { "MISS" }),
    );
}

pub(crate) fn apply_image_response_headers(
    headers: &mut HeaderMap,
    format: ImageFormat,
    cache_control: &'static str,
) {
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(format.mime_type()),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache_control));
    if format == ImageFormat::Svg {
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(SVG_CSP),
        );
    }
}

/// Axum handler for `GET /api/images`.
pub async fn get_image_handler(
    State(state): State<AppState>,
    Query(query): Query<ImageQuery>,
    headers: HeaderMap,
) -> Response {
    let session_id = query.session.as_deref().unwrap_or("default");
    let Some(session) = state.sessions.get_session(session_id).await else {
        return (StatusCode::NOT_FOUND, "unknown session").into_response();
    };

    let canonical_path = if let Some(req_path) = query.path.as_deref() {
        let req_path = req_path.trim();
        if req_path.is_empty() {
            return (StatusCode::BAD_REQUEST, "empty path").into_response();
        }
        let req = Path::new(req_path);
        match resolve_candidate_within_root(&session.workdir, req) {
            Ok(p) => p,
            Err(PathGuardError::OutsideRoot) if req.is_absolute() => {
                // Non-workspace absolute paths (such as /tmp rendered diagrams) are permitted
                // ONLY when explicitly registered to an active session placement. Return 403
                // uniformly for any unregistered or unresolvable out-of-workspace path to avoid
                // leaking filesystem existence via 403 vs 404.
                match resolve_registered_regular_file(req) {
                    Ok(canon) if session.image_registry.is_path_registered(&canon) => canon,
                    _ => {
                        return (
                            StatusCode::FORBIDDEN,
                            "image path is outside workspace and not registered in session",
                        )
                            .into_response();
                    }
                }
            }
            Err(err) => {
                return (map_guard_error_status(&err), err.to_string()).into_response();
            }
        }
    } else if let Some(image_id) = query.id.as_deref() {
        let Some(p) = session.image_registry.get_path_by_id(image_id) else {
            return (StatusCode::NOT_FOUND, "image placement not found").into_response();
        };
        p
    } else {
        return (StatusCode::BAD_REQUEST, "missing path or id query parameter").into_response();
    };

    let Some(format) = ImageFormat::from_path(&canonical_path) else {
        return (StatusCode::FORBIDDEN, "unsupported image format").into_response();
    };

    let (entry, cache_hit) = match state.image_cache.load_or_get(&canonical_path, format).await {
        Ok(ok) => ok,
        Err(status) => return (status, "failed to load image").into_response(),
    };

    if etag_matches(&headers, &entry.etag) {
        let mut resp = Response::new(Body::empty());
        *resp.status_mut() = StatusCode::NOT_MODIFIED;
        let h = resp.headers_mut();
        h.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static(IMAGE_CACHE_CONTROL),
        );
        h.insert(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        );
        apply_cache_headers(h, &entry.etag, cache_hit);
        return resp;
    }

    let mut resp = Response::new(Body::from(entry.bytes));
    *resp.status_mut() = StatusCode::OK;
    let h = resp.headers_mut();
    apply_image_response_headers(h, entry.format, IMAGE_CACHE_CONTROL);
    apply_cache_headers(h, &entry.etag, cache_hit);
    resp
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn image_format_detects_supported_extensions_case_insensitively() {
        assert_eq!(ImageFormat::from_path(Path::new("a.png")), Some(ImageFormat::Png));
        assert_eq!(ImageFormat::from_path(Path::new("a.PNG")), Some(ImageFormat::Png));
        assert_eq!(ImageFormat::from_path(Path::new("a.webp")), Some(ImageFormat::Webp));
        assert_eq!(ImageFormat::from_path(Path::new("a.jpg")), Some(ImageFormat::Jpeg));
        assert_eq!(ImageFormat::from_path(Path::new("a.jpeg")), Some(ImageFormat::Jpeg));
        assert_eq!(ImageFormat::from_path(Path::new("a.svg")), Some(ImageFormat::Svg));
        assert_eq!(ImageFormat::from_path(Path::new("a.txt")), None);
        assert_eq!(ImageFormat::from_path(Path::new("passwd")), None);
    }

    #[test]
    fn session_image_registry_tracks_place_update_and_clear_notifications() {
        let dir = TempDir::new().unwrap();
        let img1 = dir.path().join("one.png");
        let img2 = dir.path().join("two.svg");
        std::fs::write(&img1, b"png").unwrap();
        std::fs::write(&img2, b"<svg/>").unwrap();

        let reg = SessionImageRegistry::default();
        let place1 = Value::Map(vec![
            (Value::from("action"), Value::from("place")),
            (Value::from("image_id"), Value::from("id1")),
            (Value::from("src"), Value::from(img1.to_string_lossy().as_ref())),
            (Value::from("bufnr"), Value::from(10)),
            (Value::from("win_id"), Value::from(1000)),
        ]);
        reg.handle_rpc_notification(&place1);
        assert_eq!(reg.placement_count(), 1);
        let canon1 = std::fs::canonicalize(&img1).unwrap();
        assert!(reg.is_path_registered(&canon1));

        let place2 = Value::Map(vec![
            (Value::from("action"), Value::from("place")),
            (Value::from("image_id"), Value::from("id2")),
            (Value::from("src"), Value::from(img2.to_string_lossy().as_ref())),
            (Value::from("bufnr"), Value::from(11)),
            (Value::from("win_id"), Value::from(1001)),
        ]);
        reg.handle_rpc_notification(&place2);
        assert_eq!(reg.placement_count(), 2);

        // Clear by bufnr removes id1 only
        let clear_buf = Value::Map(vec![
            (Value::from("action"), Value::from("clear")),
            (Value::from("bufnr"), Value::from(10)),
        ]);
        reg.handle_rpc_notification(&clear_buf);
        assert_eq!(reg.placement_count(), 1);
        assert!(!reg.is_path_registered(&canon1));

        // Clear by image_id removes id2
        let clear_id = Value::Map(vec![
            (Value::from("action"), Value::from("clear")),
            (Value::from("image_id"), Value::from("id2")),
        ]);
        reg.handle_rpc_notification(&clear_id);
        assert_eq!(reg.placement_count(), 0);
    }

    #[tokio::test]
    async fn image_cache_evicts_lru_on_max_entries_and_refreshes_last_used_on_hit() {
        let dir = TempDir::new().unwrap();
        let a = dir.path().join("a.png");
        let b = dir.path().join("b.png");
        let c = dir.path().join("c.png");
        std::fs::write(&a, b"aaaa").unwrap();
        std::fs::write(&b, b"bbbb").unwrap();
        std::fs::write(&c, b"cccc").unwrap();
        let a = std::fs::canonicalize(a).unwrap();
        let b = std::fs::canonicalize(b).unwrap();
        let c = std::fs::canonicalize(c).unwrap();

        let cache = ImageCache::new(1024, 2);

        let (_, hit_a1) = cache.load_or_get(&a, ImageFormat::Png).await.unwrap();
        assert!(!hit_a1);
        assert_eq!(cache.len(), 1);

        let (_, hit_b1) = cache.load_or_get(&b, ImageFormat::Png).await.unwrap();
        assert!(!hit_b1);
        assert_eq!(cache.len(), 2);

        // Hitting `a` refreshes its `last_used`, making `b` the least recently used entry.
        let (_, hit_a2) = cache.load_or_get(&a, ImageFormat::Png).await.unwrap();
        assert!(hit_a2);

        // Inserting `c` evicts `b` while retaining `a` and `c`.
        let (_, hit_c1) = cache.load_or_get(&c, ImageFormat::Png).await.unwrap();
        assert!(!hit_c1);
        assert_eq!(cache.len(), 2);

        let (_, hit_a3) = cache.load_or_get(&a, ImageFormat::Png).await.unwrap();
        assert!(hit_a3, "recently hit entry `a` should still be cached");
        let (_, hit_c2) = cache.load_or_get(&c, ImageFormat::Png).await.unwrap();
        assert!(hit_c2, "newly inserted entry `c` should still be cached");

        let (_, hit_b2) = cache.load_or_get(&b, ImageFormat::Png).await.unwrap();
        assert!(!hit_b2, "evicted LRU entry `b` should miss on reload");
    }

    #[tokio::test]
    async fn image_cache_evicts_lru_for_max_bytes_and_bypasses_oversized_entries() {
        let dir = TempDir::new().unwrap();
        let a = dir.path().join("a.png");
        let b = dir.path().join("b.png");
        let c = dir.path().join("c.png");
        let d = dir.path().join("d.png");
        let huge = dir.path().join("huge.png");
        std::fs::write(&a, b"aaaaaa").unwrap(); // 6 bytes
        std::fs::write(&b, b"bbbb").unwrap(); // 4 bytes
        std::fs::write(&c, b"cccc").unwrap(); // 4 bytes
        std::fs::write(&d, b"ddddd").unwrap(); // 5 bytes
        std::fs::write(&huge, b"0123456789a").unwrap(); // 11 bytes (> max_bytes)
        let a = std::fs::canonicalize(a).unwrap();
        let b = std::fs::canonicalize(b).unwrap();
        let c = std::fs::canonicalize(c).unwrap();
        let d = std::fs::canonicalize(d).unwrap();
        let huge = std::fs::canonicalize(huge).unwrap();

        let cache = ImageCache::new(10, 10);

        let (_, hit_a1) = cache.load_or_get(&a, ImageFormat::Png).await.unwrap();
        assert!(!hit_a1);
        let (_, hit_b1) = cache.load_or_get(&b, ImageFormat::Png).await.unwrap();
        assert!(!hit_b1);
        assert_eq!(cache.len(), 2); // 6 + 4 = 10 bytes

        // Refresh `a` so `b` is the LRU entry.
        assert!(cache.load_or_get(&a, ImageFormat::Png).await.unwrap().1);

        // Inserting `c` (4B) exceeds 10B (6 + 4 + 4 = 14) and evicts `b` (4B), leaving `a` + `c` (10B).
        assert!(!cache.load_or_get(&c, ImageFormat::Png).await.unwrap().1);
        assert_eq!(cache.len(), 2);
        assert!(cache.load_or_get(&a, ImageFormat::Png).await.unwrap().1);
        assert!(cache.load_or_get(&c, ImageFormat::Png).await.unwrap().1);

        // Oversized entry bypasses cache without evicting `a` or `c`.
        let (huge_entry, hit_huge1) = cache.load_or_get(&huge, ImageFormat::Png).await.unwrap();
        assert!(!hit_huge1);
        assert_eq!(huge_entry.bytes.len(), 11);
        assert_eq!(cache.len(), 2);
        assert!(!cache.load_or_get(&huge, ImageFormat::Png).await.unwrap().1);
        // Check `c` first then `a`, so `c` (4B) becomes LRU and `a` (6B) is MRU.
        assert!(cache.load_or_get(&c, ImageFormat::Png).await.unwrap().1);
        assert!(cache.load_or_get(&a, ImageFormat::Png).await.unwrap().1);

        // Inserting `d` (5B) evicts `c` (4B -> 11B > 10B) and then `a` (6B -> 5B <= 10B).
        assert!(!cache.load_or_get(&d, ImageFormat::Png).await.unwrap().1);
        assert_eq!(cache.len(), 1);
        assert!(cache.load_or_get(&d, ImageFormat::Png).await.unwrap().1);
    }

    #[tokio::test]
    async fn image_cache_invalidates_on_file_metadata_change() {
        let dir = TempDir::new().unwrap();
        let img = dir.path().join("mutable.png");
        std::fs::write(&img, b"png-v1").unwrap();
        let img = std::fs::canonicalize(img).unwrap();

        let cache = ImageCache::default();
        let (entry1, hit1) = cache.load_or_get(&img, ImageFormat::Png).await.unwrap();
        assert!(!hit1);
        let (entry2, hit2) = cache.load_or_get(&img, ImageFormat::Png).await.unwrap();
        assert!(hit2);
        assert_eq!(entry2.etag, entry1.etag);

        // Length + content change invalidates cached entry.
        std::fs::write(&img, b"png-version-2").unwrap();
        let (entry3, hit3) = cache.load_or_get(&img, ImageFormat::Png).await.unwrap();
        assert!(!hit3, "modified file size must produce a cache MISS");
        assert_ne!(entry3.etag, entry1.etag);
        assert_eq!(entry3.bytes.as_ref(), b"png-version-2");

        // Same-length rewrite with updated mtime also invalidates cached entry.
        let prev_mtime = std::fs::metadata(&img).unwrap().modified().unwrap();
        std::fs::write(&img, b"png-version-3").unwrap();
        let file = std::fs::File::options().write(true).open(&img).unwrap();
        file.set_modified(prev_mtime + std::time::Duration::from_secs(5))
            .unwrap();
        drop(file);

        let (entry4, hit4) = cache.load_or_get(&img, ImageFormat::Png).await.unwrap();
        assert!(!hit4, "modified mtime must produce a cache MISS");
        assert_ne!(entry4.etag, entry3.etag);
        assert_eq!(entry4.bytes.as_ref(), b"png-version-3");
        assert!(cache.load_or_get(&img, ImageFormat::Png).await.unwrap().1);
    }
}
