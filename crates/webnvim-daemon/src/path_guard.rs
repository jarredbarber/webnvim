use std::fmt;
use std::io;
use std::path::{Component, Path, PathBuf};

/// Errors produced when validating and resolving filesystem paths against a workspace root.
#[derive(Debug)]
pub enum PathGuardError {
    InvalidPath,
    Traversal,
    OutsideRoot,
    NotFound,
    NotRegularFile,
    Io(io::Error),
}

impl fmt::Display for PathGuardError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidPath => write!(f, "path must not contain NUL bytes or invalid components"),
            Self::Traversal => write!(f, "path traversal (`..`) outside root is not allowed"),
            Self::OutsideRoot => write!(f, "path resolves outside allowed root"),
            Self::NotFound => write!(f, "path not found"),
            Self::NotRegularFile => write!(f, "path is not a regular file"),
            Self::Io(err) => write!(f, "path resolution failed: {err}"),
        }
    }
}

impl std::error::Error for PathGuardError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(err) => Some(err),
            _ => None,
        }
    }
}

fn map_canonicalize_err(err: io::Error) -> PathGuardError {
    if err.kind() == io::ErrorKind::NotFound {
        PathGuardError::NotFound
    } else {
        PathGuardError::Io(err)
    }
}

fn ensure_safe_components(path: &Path, allow_absolute: bool) -> Result<PathBuf, PathGuardError> {
    if path.to_string_lossy().contains('\0') {
        return Err(PathGuardError::InvalidPath);
    }

    let mut clean = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(_) | Component::RootDir => {
                if !allow_absolute {
                    return Err(PathGuardError::OutsideRoot);
                }
                clean.push(comp.as_os_str());
            }
            Component::ParentDir => return Err(PathGuardError::Traversal),
            Component::CurDir => {
                if allow_absolute && clean.as_os_str().is_empty() {
                    clean.push(".");
                }
            }
            Component::Normal(seg) => clean.push(seg),
        }
    }

    Ok(clean)
}

fn is_ancestor_within_base(canon_base: &Path, clean_target: &Path) -> bool {
    let mut tail_rev: Vec<&std::ffi::OsStr> = Vec::new();
    let mut cur = clean_target;
    while let Some(parent) = cur.parent() {
        if let Some(name) = cur.file_name() {
            tail_rev.push(name);
        }
        cur = parent;
        if let Ok(canon_anc) = std::fs::canonicalize(cur) {
            let mut reconstructed = canon_anc;
            for seg in tail_rev.iter().rev() {
                reconstructed.push(seg);
            }
            return reconstructed.starts_with(canon_base);
        }
    }
    false
}

fn canonicalize_within_base(
    canon_base: &Path,
    clean_target: &Path,
) -> Result<PathBuf, PathGuardError> {
    match std::fs::canonicalize(clean_target) {
        Ok(canon_target) => {
            if !canon_target.starts_with(canon_base) {
                return Err(PathGuardError::OutsideRoot);
            }
            Ok(canon_target)
        }
        Err(err) => {
            // Avoid leaking filesystem existence (404/ENOTDIR/EACCES) for paths outside `canon_base`.
            if !is_ancestor_within_base(canon_base, clean_target) {
                return Err(PathGuardError::OutsideRoot);
            }
            Err(map_canonicalize_err(err))
        }
    }
}

/// Single source of truth for workspace-root containment (`#15`, `#18`, `#19`).
///
/// Rejects NUL bytes, absolute `rel` paths, lexical `..` traversal, and symlinks that escape
/// `base`, returning the canonicalized path inside `canonicalize(base)`.
pub fn resolve_within_root(base: &Path, rel: &Path) -> Result<PathBuf, PathGuardError> {
    let canon_base = std::fs::canonicalize(base).map_err(map_canonicalize_err)?;
    let clean_rel = ensure_safe_components(rel, false)?;
    let joined = if clean_rel.as_os_str().is_empty() {
        canon_base.clone()
    } else {
        canon_base.join(&clean_rel)
    };
    canonicalize_within_base(&canon_base, &joined)
}

/// Resolves a candidate path that may be either relative to `base` or already absolute inside
/// `base`, always enforcing `resolve_within_root` containment semantics.
pub fn resolve_candidate_within_root(
    base: &Path,
    candidate: &Path,
) -> Result<PathBuf, PathGuardError> {
    if candidate.as_os_str().is_empty() {
        return Err(PathGuardError::InvalidPath);
    }
    if candidate.is_relative() {
        return resolve_within_root(base, candidate);
    }

    let canon_base = std::fs::canonicalize(base).map_err(map_canonicalize_err)?;
    let clean_abs = ensure_safe_components(candidate, true)?;
    canonicalize_within_base(&canon_base, &clean_abs)
}

/// Canonicalizes an explicitly registered non-workspace file path and verifies it is a regular
/// file without lexical `..` traversal or NUL bytes.
pub fn resolve_registered_regular_file(path: &Path) -> Result<PathBuf, PathGuardError> {
    if path.as_os_str().is_empty() {
        return Err(PathGuardError::InvalidPath);
    }
    let clean = ensure_safe_components(path, true)?;
    let canon = std::fs::canonicalize(&clean).map_err(map_canonicalize_err)?;
    let meta = std::fs::metadata(&canon).map_err(map_canonicalize_err)?;
    if !meta.is_file() {
        return Err(PathGuardError::NotRegularFile);
    }
    Ok(canon)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn resolve_within_root_allows_nested_paths_and_rejects_traversal_and_absolute() {
        let root = TempDir::new().unwrap();
        let nested = root.path().join("assets").join("diagrams");
        std::fs::create_dir_all(&nested).unwrap();
        let file = nested.join("arch.png");
        std::fs::write(&file, b"png").unwrap();

        let resolved = resolve_within_root(root.path(), Path::new("assets/diagrams/arch.png"))
            .expect("valid nested path");
        assert_eq!(resolved, std::fs::canonicalize(&file).unwrap());

        let root_dot = resolve_within_root(root.path(), Path::new(".")).expect("dot resolves to root");
        assert_eq!(root_dot, std::fs::canonicalize(root.path()).unwrap());

        assert!(matches!(
            resolve_within_root(root.path(), Path::new("../secret.png")),
            Err(PathGuardError::Traversal)
        ));
        assert!(matches!(
            resolve_within_root(root.path(), Path::new("assets/../../etc/passwd")),
            Err(PathGuardError::Traversal)
        ));
        assert!(matches!(
            resolve_within_root(root.path(), Path::new("/etc/passwd")),
            Err(PathGuardError::OutsideRoot)
        ));
        assert!(matches!(
            resolve_within_root(root.path(), Path::new("bad\0.png")),
            Err(PathGuardError::InvalidPath)
        ));
        assert!(matches!(
            resolve_within_root(root.path(), Path::new("assets/missing.png")),
            Err(PathGuardError::NotFound)
        ));
    }

    #[cfg(unix)]
    #[test]
    fn resolve_within_root_rejects_symlink_escapes_and_allows_internal_symlinks() {
        use std::os::unix::fs::symlink;

        let root = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let outside_file = outside.path().join("secret.png");
        std::fs::write(&outside_file, b"secret").unwrap();

        let inside_dir = root.path().join("inside");
        std::fs::create_dir_all(&inside_dir).unwrap();
        let inside_file = inside_dir.join("ok.png");
        std::fs::write(&inside_file, b"ok").unwrap();

        let escape_file_link = root.path().join("escape_file.png");
        symlink(&outside_file, &escape_file_link).unwrap();
        assert!(matches!(
            resolve_within_root(root.path(), Path::new("escape_file.png")),
            Err(PathGuardError::OutsideRoot)
        ));

        let escape_dir_link = root.path().join("escape_dir");
        symlink(outside.path(), &escape_dir_link).unwrap();
        assert!(matches!(
            resolve_within_root(root.path(), Path::new("escape_dir/secret.png")),
            Err(PathGuardError::OutsideRoot)
        ));

        let internal_link = root.path().join("alias.png");
        symlink(&inside_file, &internal_link).unwrap();
        let resolved =
            resolve_within_root(root.path(), Path::new("alias.png")).expect("internal symlink ok");
        assert_eq!(resolved, std::fs::canonicalize(&inside_file).unwrap());
    }

    #[test]
    fn resolve_candidate_within_root_handles_absolute_in_root_and_rejects_out_of_root() {
        let root = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let inside_file = root.path().join("pic.webp");
        let outside_file = outside.path().join("outside.webp");
        std::fs::write(&inside_file, b"webp").unwrap();
        std::fs::write(&outside_file, b"out").unwrap();

        let resolved = resolve_candidate_within_root(root.path(), &inside_file)
            .expect("absolute path inside root should resolve");
        assert_eq!(resolved, std::fs::canonicalize(&inside_file).unwrap());

        assert!(matches!(
            resolve_candidate_within_root(root.path(), &outside_file),
            Err(PathGuardError::OutsideRoot)
        ));

        let nonexistent_outside = outside.path().join("does-not-exist.png");
        assert!(matches!(
            resolve_candidate_within_root(root.path(), &nonexistent_outside),
            Err(PathGuardError::OutsideRoot)
        ));
        assert!(matches!(
            resolve_candidate_within_root(root.path(), Path::new("/nonexistent/outside.png")),
            Err(PathGuardError::OutsideRoot)
        ));
        assert!(matches!(
            resolve_candidate_within_root(root.path(), Path::new("/etc/nonexistent-webnvim.png")),
            Err(PathGuardError::OutsideRoot)
        ));

        let nonexistent_inside = root.path().join("missing.webp");
        assert!(matches!(
            resolve_candidate_within_root(root.path(), &nonexistent_inside),
            Err(PathGuardError::NotFound)
        ));
    }

    #[cfg(unix)]
    #[test]
    fn resolve_within_root_rejects_missing_file_inside_escaping_symlink_dir_as_outside_root() {
        use std::os::unix::fs::symlink;

        let root = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let escape_dir_link = root.path().join("escape_dir");
        symlink(outside.path(), &escape_dir_link).unwrap();

        assert!(matches!(
            resolve_within_root(root.path(), Path::new("escape_dir/missing.png")),
            Err(PathGuardError::OutsideRoot)
        ));
    }
}
