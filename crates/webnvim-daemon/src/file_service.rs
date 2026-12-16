use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use axum::Json;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use webnvim_protocol::{
    FileBreadcrumb, FileEntry, FileEntryKind, FileListResponse, FileSearchHit, FileSearchResponse,
};

use crate::path_guard::{PathGuardError, resolve_within_root};
use crate::{AppState, json_error, path_guard_error_response};

const SKIPPED_DIRS: &[&str] = &[".git", "node_modules", "target", ".hg", ".svn"];
const MAX_WALK_ENTRIES: usize = 15_000;
const MAX_WALK_DEPTH: usize = 32;
const DEFAULT_SEARCH_LIMIT: usize = 100;
const MAX_SEARCH_LIMIT: usize = 200;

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
    let canon_base = resolve_within_root(&base, Path::new(""))?;
    let target_dir = resolve_within_root(&canon_base, Path::new(&raw_rel))?;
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
        let name = dir_entry.file_name().to_string_lossy().into_owned();
        if name.is_empty() {
            continue;
        }
        let entry_rel = if rel_dir.is_empty() {
            PathBuf::from(&name)
        } else {
            Path::new(&rel_dir).join(&name)
        };

        // Enforce strict root containment on every entry (filters escaping or broken symlinks).
        let Ok(canon_entry) = resolve_within_root(&canon_base, &entry_rel) else {
            continue;
        };
        let Ok(meta) = std::fs::metadata(&canon_entry) else {
            continue;
        };
        let is_dir = meta.is_dir();
        entries.push(FileEntry {
            name,
            path: normalized_rel_string(&entry_rel),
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

fn match_term_dp(term: &str, path_chars: &[char], filename_start: usize) -> Option<(i64, Vec<usize>)> {
    let q_chars: Vec<char> = term.chars().collect();
    if q_chars.is_empty() {
        return Some((0, Vec::new()));
    }
    let m = q_chars.len();
    let n = path_chars.len();
    if m > n {
        return None;
    }

    // Fall back to greedy subsequence scan for unusually long inputs.
    if m.saturating_mul(n) > 16_384 {
        let mut qi = 0;
        let mut positions = Vec::with_capacity(m);
        let mut score = 0_i64;
        let mut last_match: Option<usize> = None;
        for (pi, &pc) in path_chars.iter().enumerate() {
            let qc = q_chars[qi];
            if pc.to_lowercase().eq(qc.to_lowercase()) {
                let consecutive = last_match.is_some_and(|prev| prev + 1 == pi);
                if let Some(prev) = last_match {
                    score -= (pi - prev - 1) as i64;
                }
                score += char_score(path_chars, pi, qc, filename_start, consecutive);
                positions.push(pi);
                last_match = Some(pi);
                qi += 1;
                if qi == m {
                    return Some((score, positions));
                }
            }
        }
        return None;
    }

    let q_lower: Vec<char> = q_chars
        .iter()
        .map(|c| c.to_lowercase().next().unwrap_or(*c))
        .collect();
    let p_lower: Vec<char> = path_chars
        .iter()
        .map(|c| c.to_lowercase().next().unwrap_or(*c))
        .collect();

    const NEG_INF: i64 = i64::MIN / 4;
    // match_score[i][j] = best score matching q[0..=i] ending with q[i] at p[j]
    let mut match_score = vec![vec![NEG_INF; n]; m];
    let mut back_ptr = vec![vec![usize::MAX; n]; m];

    for j in 0..n {
        if p_lower[j] == q_lower[0] {
            match_score[0][j] = char_score(path_chars, j, q_chars[0], filename_start, false)
                - (j as i64 / 4);
        }
    }

    for i in 1..m {
        let mut best_prev_score = NEG_INF;
        let mut best_prev_idx = usize::MAX;
        for j in i..n {
            let prev_j = j - 1;
            if match_score[i - 1][prev_j] > NEG_INF / 2 {
                // Adjust tracked best with gap penalty per step.
                if best_prev_idx != usize::MAX {
                    best_prev_score -= 1;
                }
                let candidate = match_score[i - 1][prev_j];
                if candidate > best_prev_score {
                    best_prev_score = candidate;
                    best_prev_idx = prev_j;
                }
            } else if best_prev_idx != usize::MAX {
                best_prev_score -= 1;
            }

            if p_lower[j] != q_lower[i] || best_prev_idx == usize::MAX {
                continue;
            }

            let consec_score = if match_score[i - 1][prev_j] > NEG_INF / 2 {
                Some(
                    match_score[i - 1][prev_j]
                        + char_score(path_chars, j, q_chars[i], filename_start, true),
                )
            } else {
                None
            };
            let gap_score = best_prev_score
                + char_score(path_chars, j, q_chars[i], filename_start, best_prev_idx == prev_j);

            if let Some(cs) = consec_score {
                if cs >= gap_score {
                    match_score[i][j] = cs;
                    back_ptr[i][j] = prev_j;
                    continue;
                }
            }
            match_score[i][j] = gap_score;
            back_ptr[i][j] = best_prev_idx;
        }
    }

    let (best_end_j, &best_total) = match_score[m - 1]
        .iter()
        .enumerate()
        .max_by_key(|&(_, s)| *s)?;
    if best_total <= NEG_INF / 2 {
        return None;
    }

    let mut positions = vec![0; m];
    let mut cur_j = best_end_j;
    for i in (0..m).rev() {
        positions[i] = cur_j;
        if i > 0 {
            cur_j = back_ptr[i][cur_j];
            if cur_j == usize::MAX {
                return None;
            }
        }
    }
    Some((best_total, positions))
}

pub(crate) fn fuzzy_match_path(query: &str, rel_path: &str) -> Option<(i64, Vec<usize>)> {
    let terms: Vec<&str> = query.split_whitespace().collect();
    if terms.is_empty() {
        return Some((0, Vec::new()));
    }

    let path_chars: Vec<char> = rel_path.chars().collect();
    let filename_start = rel_path
        .rfind('/')
        .map_or(0, |idx| rel_path[..=idx].chars().count());

    let mut total_score = 0_i64;
    let mut all_positions = Vec::new();
    for term in terms {
        let (score, positions) = match_term_dp(term, &path_chars, filename_start)?;
        total_score += score;
        all_positions.extend(positions);
    }
    all_positions.sort_unstable();
    all_positions.dedup();
    Some((total_score, all_positions))
}

fn search_files_blocking(
    base: PathBuf,
    query: String,
    limit: usize,
) -> Result<FileSearchResponse, FileServiceError> {
    let canon_base = resolve_within_root(&base, Path::new(""))?;
    let mut visited_dirs = HashSet::new();
    visited_dirs.insert(canon_base.clone());

    let mut queue: Vec<(PathBuf, String, usize)> = vec![(canon_base.clone(), String::new(), 0)];
    let mut walked_entries = 0usize;
    let mut truncated = false;
    let mut hits = Vec::new();

    while let Some((dir_abs, dir_rel, depth)) = queue.pop() {
        let Ok(read_dir) = std::fs::read_dir(&dir_abs) else {
            continue;
        };

        let mut dir_entries: Vec<_> = read_dir.filter_map(Result::ok).collect();
        dir_entries.sort_by_key(|e| e.file_name());

        for dir_entry in dir_entries {
            walked_entries += 1;
            if walked_entries > MAX_WALK_ENTRIES {
                truncated = true;
                break;
            }

            let name = dir_entry.file_name().to_string_lossy().into_owned();
            if name.is_empty() {
                continue;
            }

            let entry_rel_str = if dir_rel.is_empty() {
                name.clone()
            } else {
                format!("{dir_rel}/{name}")
            };

            let Ok(canon_entry) = resolve_within_root(&canon_base, Path::new(&entry_rel_str))
            else {
                continue;
            };
            let Ok(meta) = std::fs::metadata(&canon_entry) else {
                continue;
            };

            if meta.is_dir() {
                if should_skip_dir(&name) || depth >= MAX_WALK_DEPTH {
                    continue;
                }
                if visited_dirs.insert(canon_entry.clone()) {
                    queue.push((canon_entry, entry_rel_str, depth + 1));
                }
                continue;
            }

            if !meta.is_file() {
                continue;
            }

            if let Some((score, positions)) = fuzzy_match_path(&query, &entry_rel_str) {
                hits.push(FileSearchHit {
                    name,
                    path: entry_rel_str,
                    score,
                    positions,
                    size: Some(meta.len()),
                    modified_at: modified_epoch_ms(&meta),
                });
            }
        }

        if truncated {
            break;
        }
    }

    if query.trim().is_empty() {
        hits.sort_by(|a, b| a.path.cmp(&b.path));
    } else {
        hits.sort_by(|a, b| {
            b.score
                .cmp(&a.score)
                .then_with(|| a.path.len().cmp(&b.path.len()))
                .then_with(|| a.path.cmp(&b.path))
        });
    }
    if hits.len() > limit {
        hits.truncate(limit);
        truncated = true;
    }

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

    match tokio::task::spawn_blocking(move || search_files_blocking(base, q, limit)).await {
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
}
