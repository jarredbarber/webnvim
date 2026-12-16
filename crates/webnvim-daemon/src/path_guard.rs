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

/// Canonicalizes a workspace root directory once for repeated containment checks.
pub fn canonicalize_root(base: &Path) -> Result<PathBuf, PathGuardError> {
    std::fs::canonicalize(base).map_err(map_canonicalize_err)
}

/// Resolves `rel` against an already-canonicalized `canon_base` without re-canonicalizing `base`.
pub fn resolve_within_canon_root(canon_base: &Path, rel: &Path) -> Result<PathBuf, PathGuardError> {
    let clean_rel = ensure_safe_components(rel, false)?;
    if clean_rel.as_os_str().is_empty() {
        return Ok(canon_base.to_path_buf());
    }
    let joined = canon_base.join(&clean_rel);
    canonicalize_within_base(canon_base, &joined)
}

/// Single source of truth for workspace-root containment (`#15`, `#18`, `#19`).
///
/// Rejects NUL bytes, absolute `rel` paths, lexical `..` traversal, and symlinks that escape
/// `base`, returning the canonicalized path inside `canonicalize(base)`.
pub fn resolve_within_root(base: &Path, rel: &Path) -> Result<PathBuf, PathGuardError> {
    let canon_base = canonicalize_root(base)?;
    resolve_within_canon_root(&canon_base, rel)
}

/// Resolves a candidate path (relative or absolute) against an already-canonicalized `canon_base`.
pub fn resolve_candidate_within_canon_root(
    canon_base: &Path,
    candidate: &Path,
) -> Result<PathBuf, PathGuardError> {
    if candidate.as_os_str().is_empty() {
        return Err(PathGuardError::InvalidPath);
    }
    if candidate.is_relative() {
        return resolve_within_canon_root(canon_base, candidate);
    }

    let clean_abs = ensure_safe_components(candidate, true)?;
    canonicalize_within_base(canon_base, &clean_abs)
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
    let canon_base = canonicalize_root(base)?;
    resolve_candidate_within_canon_root(&canon_base, candidate)
}

/// Resolves a direct child `name` inside `verified_canon_parent` (which must already be canonical
/// and contained in `canon_base`) using its `lstat` metadata (`lmeta`).
///
/// Non-symlink entries avoid `canonicalize()` syscalls while symlinks are strictly canonicalized
/// against `canon_base` to prevent symlink escapes.
pub fn resolve_child_in_verified_dir(
    canon_base: &Path,
    verified_canon_parent: &Path,
    name: &std::ffi::OsStr,
    lmeta: &std::fs::Metadata,
) -> Result<(PathBuf, std::fs::Metadata), PathGuardError> {
    if !verified_canon_parent.starts_with(canon_base) {
        return Err(PathGuardError::OutsideRoot);
    }
    let name_lossy = name.to_string_lossy();
    if name.is_empty()
        || name_lossy.contains('\0')
        || name_lossy.chars().any(std::path::is_separator)
    {
        return Err(PathGuardError::InvalidPath);
    }
    let mut comps = Path::new(name).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => {}
        (Some(Component::ParentDir), _) => return Err(PathGuardError::Traversal),
        _ => return Err(PathGuardError::InvalidPath),
    }

    let child_path = verified_canon_parent.join(name);
    if lmeta.file_type().is_symlink() {
        let canon_child = canonicalize_within_base(canon_base, &child_path)?;
        let target_meta = std::fs::metadata(&canon_child).map_err(map_canonicalize_err)?;
        Ok((canon_child, target_meta))
    } else {
        Ok((child_path, lmeta.clone()))
    }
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

    #[cfg(unix)]
    #[test]
    fn resolve_child_in_verified_dir_allows_regular_and_internal_symlinks_and_rejects_escapes() {
        use std::ffi::OsStr;
        use std::os::unix::fs::symlink;

        let root = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let canon_root = canonicalize_root(root.path()).unwrap();
        let canon_outside = canonicalize_root(outside.path()).unwrap();

        let sub = canon_root.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        let ok_file = sub.join("ok.txt");
        std::fs::write(&ok_file, b"ok").unwrap();

        let outside_file = canon_outside.join("secret.txt");
        std::fs::write(&outside_file, b"secret").unwrap();

        symlink(&outside_file, sub.join("escape_file")).unwrap();
        symlink(&canon_outside, sub.join("escape_dir")).unwrap();
        symlink(canon_root.join("missing"), sub.join("broken_inside")).unwrap();
        symlink(&ok_file, sub.join("alias_ok")).unwrap();

        let ok_lmeta = std::fs::symlink_metadata(&ok_file).unwrap();
        let (resolved_ok, meta_ok) =
            resolve_child_in_verified_dir(&canon_root, &sub, OsStr::new("ok.txt"), &ok_lmeta)
                .expect("regular child resolves");
        assert_eq!(resolved_ok, ok_file);
        assert!(meta_ok.is_file());

        let alias_lmeta = std::fs::symlink_metadata(sub.join("alias_ok")).unwrap();
        let (resolved_alias, meta_alias) =
            resolve_child_in_verified_dir(&canon_root, &sub, OsStr::new("alias_ok"), &alias_lmeta)
                .expect("internal symlink resolves");
        assert_eq!(resolved_alias, ok_file);
        assert!(meta_alias.is_file());

        let esc_file_lmeta = std::fs::symlink_metadata(sub.join("escape_file")).unwrap();
        assert!(matches!(
            resolve_child_in_verified_dir(
                &canon_root,
                &sub,
                OsStr::new("escape_file"),
                &esc_file_lmeta
            ),
            Err(PathGuardError::OutsideRoot)
        ));

        let esc_dir_lmeta = std::fs::symlink_metadata(sub.join("escape_dir")).unwrap();
        assert!(matches!(
            resolve_child_in_verified_dir(
                &canon_root,
                &sub,
                OsStr::new("escape_dir"),
                &esc_dir_lmeta
            ),
            Err(PathGuardError::OutsideRoot)
        ));

        let broken_lmeta = std::fs::symlink_metadata(sub.join("broken_inside")).unwrap();
        assert!(matches!(
            resolve_child_in_verified_dir(
                &canon_root,
                &sub,
                OsStr::new("broken_inside"),
                &broken_lmeta
            ),
            Err(PathGuardError::NotFound)
        ));

        assert!(matches!(
            resolve_child_in_verified_dir(&canon_root, &sub, OsStr::new(".."), &ok_lmeta),
            Err(PathGuardError::Traversal)
        ));
        assert!(matches!(
            resolve_child_in_verified_dir(&canon_root, &sub, OsStr::new("a/b"), &ok_lmeta),
            Err(PathGuardError::InvalidPath)
        ));
        assert!(matches!(
            resolve_child_in_verified_dir(&canon_root, &sub, OsStr::new("escape_dir/"), &ok_lmeta),
            Err(PathGuardError::InvalidPath)
        ));
        assert!(matches!(
            resolve_child_in_verified_dir(
                &canon_root,
                &sub,
                OsStr::new("escape_dir/."),
                &ok_lmeta
            ),
            Err(PathGuardError::InvalidPath)
        ));
        assert!(matches!(
            resolve_child_in_verified_dir(
                &canon_root,
                &canon_outside,
                OsStr::new("secret.txt"),
                &ok_lmeta
            ),
            Err(PathGuardError::OutsideRoot)
        ));
    }
}
