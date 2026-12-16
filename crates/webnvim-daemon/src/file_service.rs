use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::Json;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use webnvim_protocol::{
    FileBreadcrumb, FileEntry, FileEntryKind, FileListResponse, FileSearchHit, FileSearchResponse,
};

use crate::path_guard::{
    PathGuardError, canonicalize_root, resolve_child_in_verified_dir, resolve_within_canon_root,
};
use crate::{AppState, json_error, path_guard_error_response};

const SKIPPED_DIRS: &[&str] = &[".git", "node_modules", "target", ".hg", ".svn"];
const MAX_WALK_ENTRIES: usize = 15_000;
const MAX_WALK_DEPTH: usize = 32;
const DEFAULT_SEARCH_LIMIT: usize = 100;
const MAX_SEARCH_LIMIT: usize = 200;
const DEFAULT_SEARCH_CACHE_TTL: Duration = Duration::from_secs(2);
const SEARCH_CACHE_MAX_ROOTS: usize = 8;

#[derive(Debug, Deserialize)]
pub struct FileListQuery {
    pub path: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct FileSearchQuery {
    pub q: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Debug)]
enum FileServiceError {
    Guard(PathGuardError),
    NotDirectory,
    Io(std::io::Error),
}

impl From<PathGuardError> for FileServiceError {
    fn from(err: PathGuardError) -> Self {
        Self::Guard(err)
    }
}

impl From<std::io::Error> for FileServiceError {
    fn from(err: std::io::Error) -> Self {
        Self::Io(err)
    }
}

fn error_response(err: FileServiceError) -> Response {
    match err {
        FileServiceError::Guard(guard_err) => path_guard_error_response(guard_err),
        FileServiceError::NotDirectory => {
            json_error(StatusCode::BAD_REQUEST, "path is not a directory")
        }
        FileServiceError::Io(io_err) => {
            json_error(StatusCode::INTERNAL_SERVER_ERROR, io_err.to_string())
        }
    }
}

/// Converts a relative path into a forward-slash normalized string without `.` segments.
pub(crate) fn normalized_rel_string(rel: &Path) -> String {
    let mut parts = Vec::new();
    for comp in rel.components() {
        if let Component::Normal(seg) = comp {
            parts.push(seg.to_string_lossy().into_owned());
        }
    }
    parts.join("/")
}

fn build_breadcrumbs(canon_base: &Path, rel_path: &str) -> Vec<FileBreadcrumb> {
    let root_name = canon_base
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("/")
        .to_string();

    let mut breadcrumbs = vec![FileBreadcrumb {
        name: root_name,
        path: String::new(),
    }];

    if rel_path.is_empty() {
        return breadcrumbs;
    }

    let mut acc = String::new();
    for seg in rel_path.split('/').filter(|s| !s.is_empty()) {
        if !acc.is_empty() {
            acc.push('/');
        }
        acc.push_str(seg);
        breadcrumbs.push(FileBreadcrumb {
            name: seg.to_string(),
            path: acc.clone(),
        });
    }
    breadcrumbs
}

fn modified_epoch_ms(meta: &std::fs::Metadata) -> Option<u64> {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
}

fn list_directory_blocking(base: PathBuf, raw_rel: String) -> Result<FileListResponse, FileServiceError> {
    let canon_base = canonicalize_root(&base)?;
    let target_dir = resolve_within_canon_root(&canon_base, Path::new(&raw_rel))?;
    let target_meta = std::fs::metadata(&target_dir)?;
    if !target_meta.is_dir() {
        return Err(FileServiceError::NotDirectory);
    }

    let rel_dir = target_dir
        .strip_prefix(&canon_base)
        .map(normalized_rel_string)
        .unwrap_or_default();

    let mut entries = Vec::new();
    for dir_entry_res in std::fs::read_dir(&target_dir)? {
        let Ok(dir_entry) = dir_entry_res else {
            continue;
        };
        let name_os = dir_entry.file_name();
        let name = name_os.to_string_lossy().into_owned();
        if name.is_empty() {
            continue;
        }
        let Ok(lmeta) = dir_entry.metadata() else {
            continue;
        };
        // Enforce strict root containment on every entry without re-canonicalizing non-symlinks.
        let Ok((_canon_entry, meta)) =
            resolve_child_in_verified_dir(&canon_base, &target_dir, &name_os, &lmeta)
        else {
            continue;
        };
        let entry_path = if rel_dir.is_empty() {
            name.clone()
        } else {
            format!("{rel_dir}/{name}")
        };
        let is_dir = meta.is_dir();
        entries.push(FileEntry {
            name,
            path: entry_path,
            kind: if is_dir {
                FileEntryKind::Directory
            } else {
                FileEntryKind::File
            },
            is_dir,
            size: if is_dir { None } else { Some(meta.len()) },
            modified_at: modified_epoch_ms(&meta),
        });
    }

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });

    Ok(FileListResponse {
        root: canon_base.to_string_lossy().into_owned(),
        path: rel_dir.clone(),
        breadcrumbs: build_breadcrumbs(&canon_base, &rel_dir),
        entries,
    })
}

fn should_skip_dir(name: &str) -> bool {
    SKIPPED_DIRS.contains(&name)
}

fn is_word_boundary(prev: Option<char>, curr: char) -> bool {
    match prev {
        None => true,
        Some('/' | '\\' | '_' | '-' | '.' | ' ') => true,
        Some(p) => p.is_ascii_lowercase() && curr.is_ascii_uppercase(),
    }
}

fn char_score(
    path_chars: &[char],
    idx: usize,
    query_char: char,
    filename_start: usize,
    consecutive: bool,
) -> i64 {
    let mut score = 1_i64;
    if consecutive {
        score += 10;
    }
    let prev = idx.checked_sub(1).map(|p| path_chars[p]);
    if is_word_boundary(prev, path_chars[idx]) {
        score += 8;
    }
    if idx >= filename_start {
        score += 6;
    }
    if path_chars[idx] == query_char {
        score += 2;
    }
    score
}

struct PreparedTerm {
    q_chars: Vec<char>,
    q_lower: Vec<char>,
}

struct PreparedQuery {
    terms: Vec<PreparedTerm>,
}

impl PreparedQuery {
    fn new(query: &str) -> Self {
        let terms = query
            .split_whitespace()
            .filter(|t| !t.is_empty())
            .map(|term| {
                let q_chars: Vec<char> = term.chars().collect();
                let q_lower: Vec<char> = q_chars
                    .iter()
                    .map(|c| c.to_lowercase().next().unwrap_or(*c))
                    .collect();
                PreparedTerm { q_chars, q_lower }
            })
            .collect();
        Self { terms }
    }
}

#[derive(Default)]
struct FuzzyScratch {
    match_score: Vec<i64>,
    back_ptr: Vec<usize>,
    term_positions: Vec<usize>,
    all_positions: Vec<usize>,
}

fn match_term_dp(
    term: &PreparedTerm,
    path_chars: &[char],
    path_lower: &[char],
    filename_start: usize,
    scratch: &mut FuzzyScratch,
) -> Option<i64> {
    scratch.term_positions.clear();
    let m = term.q_chars.len();
    if m == 0 {
        return Some(0);
    }
    let n = path_chars.len();
    if m > n {
        return None;
    }

    // Fall back to greedy subsequence scan for unusually long inputs.
    if m.saturating_mul(n) > 16_384 {
        let mut qi = 0;
        let mut score = 0_i64;
        let mut last_match: Option<usize> = None;
        for (pi, &pl) in path_lower.iter().enumerate() {
            if pl == term.q_lower[qi] {
                let consecutive = last_match.is_some_and(|prev| prev + 1 == pi);
                if let Some(prev) = last_match {
                    score -= (pi - prev - 1) as i64;
                }
                score += char_score(
                    path_chars,
                    pi,
                    term.q_chars[qi],
                    filename_start,
                    consecutive,
                );
                scratch.term_positions.push(pi);
                last_match = Some(pi);
                qi += 1;
                if qi == m {
                    return Some(score);
                }
            }
        }
        return None;
    }

    const NEG_INF: i64 = i64::MIN / 4;
    let total = m * n;
    scratch.match_score.clear();
    scratch.match_score.resize(total, NEG_INF);
    scratch.back_ptr.clear();
    scratch.back_ptr.resize(total, usize::MAX);

    for (j, &pl) in path_lower.iter().enumerate().take(n) {
        if pl == term.q_lower[0] {
            scratch.match_score[j] =
                char_score(path_chars, j, term.q_chars[0], filename_start, false)
                    - (j as i64 / 4);
        }
    }

    for i in 1..m {
        let prev_row = (i - 1) * n;
        let cur_row = i * n;
        let mut best_prev_score = NEG_INF;
        let mut best_prev_idx = usize::MAX;
        for (j, &pl) in path_lower.iter().enumerate().take(n).skip(i) {
            let prev_j = j - 1;
            let prev_score = scratch.match_score[prev_row + prev_j];
            if prev_score > NEG_INF / 2 {
                // Adjust tracked best with gap penalty per step.
                if best_prev_idx != usize::MAX {
                    best_prev_score -= 1;
                }
                if prev_score > best_prev_score {
                    best_prev_score = prev_score;
                    best_prev_idx = prev_j;
                }
            } else if best_prev_idx != usize::MAX {
                best_prev_score -= 1;
            }

            if pl != term.q_lower[i] || best_prev_idx == usize::MAX {
                continue;
            }

            let consec_score = if prev_score > NEG_INF / 2 {
                Some(
                    prev_score
                        + char_score(path_chars, j, term.q_chars[i], filename_start, true),
                )
            } else {
                None
            };
            let gap_score = best_prev_score
                + char_score(
                    path_chars,
                    j,
                    term.q_chars[i],
                    filename_start,
                    best_prev_idx == prev_j,
                );

            if let Some(cs) = consec_score {
                if cs >= gap_score {
                    scratch.match_score[cur_row + j] = cs;
                    scratch.back_ptr[cur_row + j] = prev_j;
                    continue;
                }
            }
            scratch.match_score[cur_row + j] = gap_score;
            scratch.back_ptr[cur_row + j] = best_prev_idx;
        }
    }

    let last_row = (m - 1) * n;
    let (best_end_j, &best_total) = scratch.match_score[last_row..last_row + n]
        .iter()
        .enumerate()
        .max_by_key(|&(_, s)| *s)?;
    if best_total <= NEG_INF / 2 {
        return None;
    }

    scratch.term_positions.resize(m, 0);
    let mut cur_j = best_end_j;
    for i in (0..m).rev() {
        scratch.term_positions[i] = cur_j;
        if i > 0 {
            cur_j = scratch.back_ptr[i * n + cur_j];
            if cur_j == usize::MAX {
                return None;
            }
        }
    }
    Some(best_total)
}

fn fuzzy_match_prepared(
    query: &PreparedQuery,
    path_chars: &[char],
    path_lower: &[char],
    filename_start: usize,
    scratch: &mut FuzzyScratch,
) -> Option<(i64, Vec<usize>)> {
    if query.terms.is_empty() {
        return Some((0, Vec::new()));
    }

    let mut total_score = 0_i64;
    scratch.all_positions.clear();
    for term in &query.terms {
        let score = match_term_dp(term, path_chars, path_lower, filename_start, scratch)?;
        total_score += score;
        scratch.all_positions.extend_from_slice(&scratch.term_positions);
    }
    scratch.all_positions.sort_unstable();
    scratch.all_positions.dedup();
    Some((total_score, scratch.all_positions.clone()))
}

#[cfg(test)]
pub(crate) fn fuzzy_match_path(query: &str, rel_path: &str) -> Option<(i64, Vec<usize>)> {
    let prepared = PreparedQuery::new(query);
    if prepared.terms.is_empty() {
        return Some((0, Vec::new()));
    }

    let path_chars: Vec<char> = rel_path.chars().collect();
    let path_lower: Vec<char> = path_chars
        .iter()
        .map(|c| c.to_lowercase().next().unwrap_or(*c))
        .collect();
    let filename_start = rel_path
        .rfind('/')
        .map_or(0, |idx| rel_path[..=idx].chars().count());

    let mut scratch = FuzzyScratch::default();
    fuzzy_match_prepared(
        &prepared,
        &path_chars,
        &path_lower,
        filename_start,
        &mut scratch,
    )
}

#[derive(Debug)]
struct CachedWalkEntry {
    name: String,
    path: String,
    path_chars: Vec<char>,
    path_lower: Vec<char>,
    filename_start: usize,
    size: u64,
    modified_at: Option<u64>,
}

#[derive(Debug)]
struct CachedFileTree {
    created_at: Instant,
    dir_mtimes: Vec<(PathBuf, Option<SystemTime>)>,
    walk_truncated: bool,
    entries: Vec<CachedWalkEntry>,
}

/// Short-TTL, directory-mtime-validated file list cache for interactive fuzzy search.
#[derive(Debug)]
pub struct FileSearchCache {
    ttl: Duration,
    roots: RwLock<HashMap<PathBuf, Arc<CachedFileTree>>>,
    hits: AtomicU64,
    misses: AtomicU64,
}

impl Default for FileSearchCache {
    fn default() -> Self {
        Self::with_ttl(DEFAULT_SEARCH_CACHE_TTL)
    }
}

impl FileSearchCache {
    pub fn with_ttl(ttl: Duration) -> Self {
        Self {
            ttl,
            roots: RwLock::new(HashMap::new()),
            hits: AtomicU64::new(0),
            misses: AtomicU64::new(0),
        }
    }

    #[cfg(test)]
    pub(crate) fn stats(&self) -> (u64, u64) {
        (
            self.hits.load(Ordering::Relaxed),
            self.misses.load(Ordering::Relaxed),
        )
    }

    fn get_or_walk(&self, canon_base: &Path) -> Result<Arc<CachedFileTree>, FileServiceError> {
        let cached = {
            let guard = self.roots.read().expect("file search cache read lock");
            guard.get(canon_base).cloned()
        };

        if let Some(tree) = cached {
            if tree.created_at.elapsed() < self.ttl && dir_mtimes_valid(&tree.dir_mtimes) {
                self.hits.fetch_add(1, Ordering::Relaxed);
                return Ok(tree);
            }
        }

        self.misses.fetch_add(1, Ordering::Relaxed);
        let tree = Arc::new(walk_workspace_files(canon_base)?);

        let mut guard = self.roots.write().expect("file search cache write lock");
        if guard.len() >= SEARCH_CACHE_MAX_ROOTS && !guard.contains_key(canon_base) {
            if let Some(oldest_key) = guard
                .iter()
                .min_by_key(|(_, entry)| entry.created_at)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&oldest_key);
            }
        }
        guard.insert(canon_base.to_path_buf(), Arc::clone(&tree));
        Ok(tree)
    }
}

fn dir_mtimes_valid(dir_mtimes: &[(PathBuf, Option<SystemTime>)]) -> bool {
    dir_mtimes.iter().all(|(dir, expected_mtime)| {
        let current_mtime = std::fs::metadata(dir)
            .ok()
            .and_then(|meta| meta.modified().ok());
        current_mtime == *expected_mtime
    })
}

fn walk_workspace_files(canon_base: &Path) -> Result<CachedFileTree, FileServiceError> {
    let created_at = Instant::now();
    let mut visited_dirs = HashSet::new();
    visited_dirs.insert(canon_base.to_path_buf());

    let mut dir_mtimes = Vec::new();
    if let Ok(root_meta) = std::fs::metadata(canon_base) {
        dir_mtimes.push((canon_base.to_path_buf(), root_meta.modified().ok()));
    }

    let mut queue: Vec<(PathBuf, String, usize)> = vec![(canon_base.to_path_buf(), String::new(), 0)];
    let mut walked_entries = 0usize;
    let mut walk_truncated = false;
    let mut entries = Vec::new();

    while let Some((dir_abs, dir_rel, depth)) = queue.pop() {
        let Ok(read_dir) = std::fs::read_dir(&dir_abs) else {
            continue;
        };

        let mut dir_entries: Vec<_> = read_dir.filter_map(Result::ok).collect();
        dir_entries.sort_by_key(|e| e.file_name());

        for dir_entry in dir_entries {
            walked_entries += 1;
            if walked_entries > MAX_WALK_ENTRIES {
                walk_truncated = true;
                break;
            }

            let name_os = dir_entry.file_name();
            let name = name_os.to_string_lossy().into_owned();
            if name.is_empty() {
                continue;
            }

            let Ok(lmeta) = dir_entry.metadata() else {
                continue;
            };
            let Ok((canon_entry, meta)) =
                resolve_child_in_verified_dir(canon_base, &dir_abs, &name_os, &lmeta)
            else {
                continue;
            };

            let entry_rel_str = if dir_rel.is_empty() {
                name.clone()
            } else {
                format!("{dir_rel}/{name}")
            };

            if meta.is_dir() {
                if should_skip_dir(&name) || depth >= MAX_WALK_DEPTH {
                    continue;
                }
                if visited_dirs.insert(canon_entry.clone()) {
                    dir_mtimes.push((canon_entry.clone(), meta.modified().ok()));
                    queue.push((canon_entry, entry_rel_str, depth + 1));
                }
                continue;
            }

            if !meta.is_file() {
                continue;
            }

            let path_chars: Vec<char> = entry_rel_str.chars().collect();
            let path_lower: Vec<char> = path_chars
                .iter()
                .map(|c| c.to_lowercase().next().unwrap_or(*c))
                .collect();
            let filename_start = entry_rel_str
                .rfind('/')
                .map_or(0, |idx| entry_rel_str[..=idx].chars().count());

            entries.push(CachedWalkEntry {
                name,
                path: entry_rel_str,
                path_chars,
                path_lower,
                filename_start,
                size: meta.len(),
                modified_at: modified_epoch_ms(&meta),
            });
        }

        if walk_truncated {
            break;
        }
    }

    entries.sort_by(|a, b| a.path.cmp(&b.path));

    Ok(CachedFileTree {
        created_at,
        dir_mtimes,
        walk_truncated,
        entries,
    })
}

fn search_files_blocking_with_cache(
    base: PathBuf,
    query: String,
    limit: usize,
    cache: Option<&FileSearchCache>,
) -> Result<FileSearchResponse, FileServiceError> {
    let canon_base = canonicalize_root(&base)?;
    let tree = match cache {
        Some(cache) => cache.get_or_walk(&canon_base)?,
        None => Arc::new(walk_workspace_files(&canon_base)?),
    };

    let prepared = PreparedQuery::new(&query);
    let mut truncated = tree.walk_truncated;
    let hits = if prepared.terms.is_empty() {
        if tree.entries.len() > limit {
            truncated = true;
        }
        tree.entries
            .iter()
            .take(limit)
            .map(|entry| FileSearchHit {
                name: entry.name.clone(),
                path: entry.path.clone(),
                score: 0,
                positions: Vec::new(),
                size: Some(entry.size),
                modified_at: entry.modified_at,
            })
            .collect()
    } else {
        let mut scratch = FuzzyScratch::default();
        let mut matched = Vec::new();
        for entry in &tree.entries {
            if let Some((score, positions)) = fuzzy_match_prepared(
                &prepared,
                &entry.path_chars,
                &entry.path_lower,
                entry.filename_start,
                &mut scratch,
            ) {
                matched.push(FileSearchHit {
                    name: entry.name.clone(),
                    path: entry.path.clone(),
                    score,
                    positions,
                    size: Some(entry.size),
                    modified_at: entry.modified_at,
                });
            }
        }
        matched.sort_by(|a, b| {
            b.score
                .cmp(&a.score)
                .then_with(|| a.path.len().cmp(&b.path.len()))
                .then_with(|| a.path.cmp(&b.path))
        });
        if matched.len() > limit {
            matched.truncate(limit);
            truncated = true;
        }
        matched
    };

    Ok(FileSearchResponse {
        root: canon_base.to_string_lossy().into_owned(),
        query,
        truncated,
        hits,
    })
}

/// Axum handler for `GET /api/files?path=...`.
pub async fn list_files_handler(
    State(state): State<AppState>,
    Query(query): Query<FileListQuery>,
) -> Response {
    let settings = state.settings.get().await;
    let base = PathBuf::from(&settings.default_base_dir);
    let rel = query.path.unwrap_or_default().trim().to_string();

    match tokio::task::spawn_blocking(move || list_directory_blocking(base, rel)).await {
        Ok(Ok(payload)) => (StatusCode::OK, Json(payload)).into_response(),
        Ok(Err(err)) => error_response(err),
        Err(join_err) => json_error(StatusCode::INTERNAL_SERVER_ERROR, join_err.to_string()),
    }
}

/// Axum handler for `GET /api/files/search?q=...`.
pub async fn search_files_handler(
    State(state): State<AppState>,
    Query(query): Query<FileSearchQuery>,
) -> Response {
    let settings = state.settings.get().await;
    let base = PathBuf::from(&settings.default_base_dir);
    let q = query.q.unwrap_or_default().trim().to_string();
    let limit = query
        .limit
        .unwrap_or(DEFAULT_SEARCH_LIMIT)
        .clamp(1, MAX_SEARCH_LIMIT);

    let cache = Arc::clone(&state.file_search_cache);

    match tokio::task::spawn_blocking(move || {
        search_files_blocking_with_cache(base, q, limit, Some(&cache))
    })
    .await
    {
        Ok(Ok(payload)) => (StatusCode::OK, Json(payload)).into_response(),
        Ok(Err(err)) => error_response(err),
        Err(join_err) => json_error(StatusCode::INTERNAL_SERVER_ERROR, join_err.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fuzzy_match_prefers_contiguous_filename_matches() {
        let (score_direct, pos_direct) =
            fuzzy_match_path("app", "src/ui/App.ts").expect("direct match");
        let (score_scattered, _) =
            fuzzy_match_path("app", "alpha/beta/placeholder/file.txt").expect("scattered match");
        assert!(score_direct > score_scattered);
        assert_eq!(pos_direct, vec![7, 8, 9]);

        assert!(fuzzy_match_path("zzz", "src/ui/App.ts").is_none());
    }

    #[test]
    fn fuzzy_match_supports_multi_term_queries() {
        let (_, positions) =
            fuzzy_match_path("ui app", "src/ui/App.ts").expect("multi-term match");
        assert_eq!(positions, vec![4, 5, 7, 8, 9]);
    }

    #[cfg(unix)]
    #[test]
    fn list_directory_and_search_reject_nested_symlink_escapes() {
        use std::os::unix::fs::symlink;
        use tempfile::TempDir;

        let root = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let outside_file = outside.path().join("secret.txt");
        std::fs::write(&outside_file, "top-secret\n").unwrap();

        let sub = root.path().join("src").join("sub");
        let target_ok = root.path().join("docs");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::create_dir_all(&target_ok).unwrap();
        std::fs::write(sub.join("App.ts"), "export const app = 1;\n").unwrap();
        std::fs::write(target_ok.join("guide.md"), "# Guide\n").unwrap();

        symlink(&outside_file, sub.join("escape_file.txt")).unwrap();
        symlink(outside.path(), sub.join("escape_dir")).unwrap();
        symlink(root.path().join("nonexistent"), sub.join("broken.txt")).unwrap();
        symlink(&target_ok, sub.join("internal_docs")).unwrap();

        let listed = list_directory_blocking(root.path().to_path_buf(), "src/sub".to_string())
            .expect("list src/sub");
        let listed_names: Vec<&str> = listed.entries.iter().map(|e| e.name.as_str()).collect();
        assert!(listed_names.contains(&"App.ts"));
        assert!(listed_names.contains(&"internal_docs"));
        assert!(!listed_names.contains(&"escape_file.txt"));
        assert!(!listed_names.contains(&"escape_dir"));
        assert!(!listed_names.contains(&"broken.txt"));

        let cache = FileSearchCache::default();
        let searched = search_files_blocking_with_cache(
            root.path().to_path_buf(),
            String::new(),
            100,
            Some(&cache),
        )
        .expect("search files");
        let searched_paths: Vec<&str> = searched.hits.iter().map(|h| h.path.as_str()).collect();
        assert!(searched_paths.contains(&"src/sub/App.ts"));
        assert!(searched_paths.contains(&"docs/guide.md"));
        assert!(!searched_paths.iter().any(|p| p.contains("escape")));
        assert!(!searched_paths.iter().any(|p| p.contains("secret")));
        assert!(!searched_paths.iter().any(|p| p.contains("broken")));
    }

    #[test]
    fn file_search_cache_hits_and_invalidates_on_dir_change_and_ttl() {
        use tempfile::TempDir;

        let root = TempDir::new().unwrap();
        let src = root.path().join("src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("App.ts"), "export const app = 1;\n").unwrap();
        std::fs::write(src.join("Other.ts"), "export const other = 2;\n").unwrap();

        let cache = FileSearchCache::with_ttl(Duration::from_secs(10));

        // 1. Initial search is a miss and populates the cache.
        let r1 = search_files_blocking_with_cache(
            root.path().to_path_buf(),
            "app".to_string(),
            50,
            Some(&cache),
        )
        .unwrap();
        assert_eq!(r1.hits.len(), 1);
        assert_eq!(cache.stats(), (0, 1));

        // 2. Subsequent search with a different query hits the cached walk.
        let r2 = search_files_blocking_with_cache(
            root.path().to_path_buf(),
            "other".to_string(),
            50,
            Some(&cache),
        )
        .unwrap();
        assert_eq!(r2.hits.len(), 1);
        assert_eq!(cache.stats(), (1, 1));

        // 3. Empty query respects limit clamping and truncated flag using cached tree.
        let r_empty = search_files_blocking_with_cache(
            root.path().to_path_buf(),
            String::new(),
            1,
            Some(&cache),
        )
        .unwrap();
        assert_eq!(r_empty.hits.len(), 1);
        assert!(r_empty.truncated);
        assert_eq!(cache.stats(), (2, 1));

        // 4. Adding a file updates the subdirectory mtime and invalidates the cache immediately.
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(src.join("Added.ts"), "export const added = 3;\n").unwrap();
        let r3 = search_files_blocking_with_cache(
            root.path().to_path_buf(),
            "added".to_string(),
            50,
            Some(&cache),
        )
        .unwrap();
        assert_eq!(r3.hits.len(), 1);
        assert_eq!(r3.hits[0].path, "src/Added.ts");
        assert_eq!(cache.stats(), (2, 2));

        // 5. TTL expiration invalidates even without directory mtime changes.
        let short_cache = FileSearchCache::with_ttl(Duration::from_millis(30));
        search_files_blocking_with_cache(
            root.path().to_path_buf(),
            "app".to_string(),
            50,
            Some(&short_cache),
        )
        .unwrap();
        assert_eq!(short_cache.stats(), (0, 1));

        search_files_blocking_with_cache(
            root.path().to_path_buf(),
            "app".to_string(),
            50,
            Some(&short_cache),
        )
        .unwrap();
        assert_eq!(short_cache.stats(), (1, 1));

        std::thread::sleep(Duration::from_millis(45));
        search_files_blocking_with_cache(
            root.path().to_path_buf(),
            "app".to_string(),
            50,
            Some(&short_cache),
        )
        .unwrap();
        assert_eq!(short_cache.stats(), (1, 2));
    }

    #[test]
    fn match_term_dp_scratch_reuse_matches_across_varied_lengths() {
        let prepared = PreparedQuery::new("app");
        let mut scratch = FuzzyScratch::default();

        // Short match followed by a longer non-match and a long greedy-fallback path (> 16384 cells).
        for path in [
            "src/ui/App.ts",
            "x",
            &format!("{}/App.ts", "nested/".repeat(900)),
            "alpha/beta/placeholder/file.txt",
        ] {
            let chars: Vec<char> = path.chars().collect();
            let lower: Vec<char> = chars
                .iter()
                .map(|c| c.to_lowercase().next().unwrap_or(*c))
                .collect();
            let fname_start = path.rfind('/').map_or(0, |i| path[..=i].chars().count());
            let via_scratch =
                fuzzy_match_prepared(&prepared, &chars, &lower, fname_start, &mut scratch);
            let via_fresh = fuzzy_match_path("app", path);
            assert_eq!(via_scratch, via_fresh, "mismatch for path len {}", path.len());
        }
    }
}
