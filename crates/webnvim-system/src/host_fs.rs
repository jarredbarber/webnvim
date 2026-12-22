use std::collections::HashMap;
use std::fs::{FileTimes, OpenOptions};
use std::io::{self, Read as _, Seek as _, SeekFrom, Write as _};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;

use crate::path_guard::{
    PathGuardError, canonicalize_root, resolve_nofollow_target_within_canon_roots,
    resolve_nofollow_within_canon_roots, resolve_target_within_canon_roots,
    resolve_within_canon_roots,
};

const MAX_READ_CHUNK_BYTES: usize = 16 * 1024 * 1024;
const MAX_READDIR_ENTRIES: usize = 50_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostFsStat {
    pub mode: u32,
    pub size: u64,
    pub ino: u64,
    pub rdev: u64,
    pub nlink: u64,
    pub uid: u32,
    pub gid: u32,
    pub atime_ms: i64,
    pub mtime_ms: i64,
    pub ctime_ms: i64,
    pub blksize: u64,
    pub blocks: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostFsDirEntry {
    pub name: String,
    pub mode: u32,
    pub rdev: u64,
    pub ino: u64,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostFsWriteResult {
    pub written: usize,
    pub size: u64,
    pub mtime_ms: i64,
}

#[derive(Debug)]
pub struct HostFsError {
    pub errno: &'static str,
    pub message: String,
}

impl HostFsError {
    #[must_use]
    pub fn new(errno: &'static str, message: impl Into<String>) -> Self {
        Self {
            errno,
            message: message.into(),
        }
    }

    #[must_use]
    pub fn from_io(err: &io::Error) -> Self {
        Self {
            errno: map_io_error_to_errno(err),
            message: err.to_string(),
        }
    }
}

impl std::fmt::Display for HostFsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.errno, self.message)
    }
}

impl std::error::Error for HostFsError {}

impl From<io::Error> for HostFsError {
    fn from(err: io::Error) -> Self {
        Self::from_io(&err)
    }
}

impl From<PathGuardError> for HostFsError {
    fn from(err: PathGuardError) -> Self {
        match err {
            PathGuardError::NotFound => Self::new("ENOENT", "no such file or directory"),
            PathGuardError::InvalidPath => Self::new("EINVAL", err.to_string()),
            PathGuardError::Traversal | PathGuardError::OutsideRoot => {
                Self::new("EACCES", err.to_string())
            }
            PathGuardError::Io(io_err) => Self::from_io(&io_err),
        }
    }
}

enum AtomicWriteError {
    Io(io::Error),
}

impl From<io::Error> for AtomicWriteError {
    fn from(err: io::Error) -> Self {
        Self::Io(err)
    }
}

impl From<AtomicWriteError> for HostFsError {
    fn from(err: AtomicWriteError) -> Self {
        match err {
            AtomicWriteError::Io(io_err) => Self::from_io(&io_err),
        }
    }
}

fn write_atomic_temp(
    parent_dir: &Path,
    target: &Path,
    bytes: &[u8],
    preserve_permissions: Option<std::fs::Permissions>,
) -> Result<(), AtomicWriteError> {
    let mut tmp = NamedTempFile::new_in(parent_dir)?;
    tmp.write_all(bytes)?;
    tmp.flush()?;
    tmp.as_file().sync_all()?;
    if let Some(perms) = preserve_permissions {
        tmp.as_file().set_permissions(perms)?;
    }
    tmp.persist(target)
        .map_err(|err| AtomicWriteError::Io(err.error))?;
    Ok(())
}

#[derive(Debug, Default)]
struct PathWriteLocks {
    locks: Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>,
}

impl PathWriteLocks {
    fn acquire(&self, path: &Path) -> Arc<Mutex<()>> {
        let mut guard = self
            .locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(existing) = guard.get(path).and_then(Weak::upgrade) {
            return existing;
        }
        let mutex = Arc::new(Mutex::new(()));
        guard.insert(path.to_path_buf(), Arc::downgrade(&mutex));
        mutex
    }

    fn release_if_unused(&self, path: &Path, mutex_ptr: *const Mutex<()>) {
        let mut guard = self
            .locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(weak) = guard.get(path) {
            if std::ptr::eq(weak.as_ptr(), mutex_ptr) && weak.strong_count() == 0 {
                guard.remove(path);
            }
        }
    }
}

struct PathWriteLease<'a> {
    table: &'a PathWriteLocks,
    path: PathBuf,
    mutex: Option<Arc<Mutex<()>>>,
}

impl<'a> PathWriteLease<'a> {
    fn lock(table: &'a PathWriteLocks, path: &Path) -> Self {
        let mutex = table.acquire(path);
        Self {
            table,
            path: path.to_path_buf(),
            mutex: Some(mutex),
        }
    }

    fn mutex(&self) -> &Mutex<()> {
        static FALLBACK: Mutex<()> = Mutex::new(());
        self.mutex.as_deref().unwrap_or(&FALLBACK)
    }
}

impl Drop for PathWriteLease<'_> {
    fn drop(&mut self) {
        if let Some(mutex) = self.mutex.take() {
            let ptr = Arc::as_ptr(&mutex);
            drop(mutex);
            self.table.release_if_unused(&self.path, ptr);
        }
    }
}

fn map_io_error_to_errno(err: &io::Error) -> &'static str {
    #[cfg(unix)]
    if let Some(raw) = err.raw_os_error() {
        match raw {
            libc::ENOENT => return "ENOENT",
            libc::EACCES => return "EACCES",
            libc::EPERM => return "EPERM",
            libc::EEXIST => return "EEXIST",
            libc::EISDIR => return "EISDIR",
            libc::ENOTDIR => return "ENOTDIR",
            libc::ENOTEMPTY => return "ENOTEMPTY",
            libc::EINVAL => return "EINVAL",
            libc::EFBIG => return "EFBIG",
            libc::ENOSPC => return "ENOSPC",
            libc::EROFS => return "EROFS",
            libc::EXDEV => return "EXDEV",
            libc::ELOOP => return "ELOOP",
            libc::ENAMETOOLONG => return "ENAMETOOLONG",
            libc::EBUSY => return "EBUSY",
            _ => {}
        }
    }

    match err.kind() {
        io::ErrorKind::NotFound => "ENOENT",
        io::ErrorKind::PermissionDenied => "EACCES",
        io::ErrorKind::AlreadyExists => "EEXIST",
        io::ErrorKind::IsADirectory => "EISDIR",
        io::ErrorKind::NotADirectory => "ENOTDIR",
        io::ErrorKind::DirectoryNotEmpty => "ENOTEMPTY",
        io::ErrorKind::InvalidInput => "EINVAL",
        io::ErrorKind::FileTooLarge => "EFBIG",
        io::ErrorKind::StorageFull => "ENOSPC",
        io::ErrorKind::ReadOnlyFilesystem => "EROFS",
        io::ErrorKind::CrossesDevices => "EXDEV",
        io::ErrorKind::InvalidFilename => "ENAMETOOLONG",
        io::ErrorKind::ResourceBusy => "EBUSY",
        _ => "EIO",
    }
}

fn system_time_to_ms(time: SystemTime) -> i64 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(d) => i64::try_from(d.as_millis()).unwrap_or(i64::MAX),
        Err(err) => -i64::try_from(err.duration().as_millis()).unwrap_or(i64::MAX),
    }
}

fn ms_to_system_time(ms: i64) -> SystemTime {
    if ms >= 0 {
        UNIX_EPOCH + Duration::from_millis(ms.cast_unsigned())
    } else {
        UNIX_EPOCH - Duration::from_millis(ms.unsigned_abs())
    }
}

fn metadata_to_stat(meta: &std::fs::Metadata) -> HostFsStat {
    let atime_ms = meta.accessed().map(system_time_to_ms).unwrap_or(0);
    let mtime_ms = meta.modified().map(system_time_to_ms).unwrap_or(0);

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let ctime_ms = meta
            .ctime()
            .saturating_mul(1000)
            .saturating_add(meta.ctime_nsec().div_euclid(1_000_000));
        HostFsStat {
            mode: meta.mode(),
            size: if meta.is_dir() { 4096 } else { meta.len() },
            ino: meta.ino().max(1),
            rdev: meta.rdev(),
            nlink: meta.nlink(),
            uid: 0,
            gid: 0,
            atime_ms,
            mtime_ms,
            ctime_ms,
            blksize: meta.blksize().max(512),
            blocks: meta.blocks(),
        }
    }

    #[cfg(not(unix))]
    {
        let mode = if meta.is_dir() {
            0o040_755
        } else if meta.file_type().is_symlink() {
            0o120_777
        } else if meta.permissions().readonly() {
            0o100_444
        } else {
            0o100_644
        };
        let size = if meta.is_dir() { 4096 } else { meta.len() };
        HostFsStat {
            mode,
            size,
            ino: 1,
            rdev: 0,
            nlink: 1,
            uid: 0,
            gid: 0,
            atime_ms,
            mtime_ms,
            ctime_ms: mtime_ms,
            blksize: 4096,
            blocks: size.div_ceil(512),
        }
    }
}

fn lexically_normalize(path: &Path) -> Result<PathBuf, HostFsError> {
    if path.to_string_lossy().contains('\0') {
        return Err(HostFsError::new("EINVAL", "path contains NUL byte"));
    }
    let mut parts: Vec<Component<'_>> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(_) | Component::RootDir => {
                parts.clear();
                parts.push(comp);
            }
            Component::CurDir => {}
            Component::ParentDir => match parts.last() {
                Some(Component::Normal(_)) => {
                    parts.pop();
                }
                Some(Component::RootDir | Component::Prefix(_)) => {
                    return Err(HostFsError::new("EACCES", "path traversal outside root"));
                }
                _ => parts.push(Component::ParentDir),
            },
            Component::Normal(_) => parts.push(comp),
        }
    }
    let mut out = PathBuf::new();
    for part in parts {
        out.push(part.as_os_str());
    }
    Ok(out)
}

/// Multi-root host filesystem service backing `/api/fs/*` endpoints for `HOSTFS`.
#[derive(Debug, Clone)]
pub struct HostFsService {
    canon_roots: Vec<PathBuf>,
    max_file_bytes: u64,
    write_locks: Arc<PathWriteLocks>,
}

impl HostFsService {
    pub fn new(
        workspace_root: &Path,
        extra_roots: &[PathBuf],
        max_file_bytes: u64,
    ) -> Result<Self, HostFsError> {
        let canon_ws = canonicalize_root(workspace_root)?;
        if !std::fs::metadata(&canon_ws)?.is_dir() {
            return Err(HostFsError::new("ENOTDIR", "workspace root is not a directory"));
        }
        let mut canon_extra = Vec::with_capacity(extra_roots.len());
        for root in extra_roots {
            if root.as_os_str().is_empty() {
                continue;
            }
            let canon = canonicalize_root(root)?;
            if !std::fs::metadata(&canon)?.is_dir() {
                return Err(HostFsError::new("ENOTDIR", "extra root is not a directory"));
            }
            canon_extra.push(canon);
        }
        Ok(Self::from_canon_roots(canon_ws, canon_extra, max_file_bytes))
    }

    #[must_use]
    pub fn from_canon_roots(
        canon_workspace_root: PathBuf,
        extra_roots: Vec<PathBuf>,
        max_file_bytes: u64,
    ) -> Self {
        let mut canon_roots = vec![canon_workspace_root];
        for root in extra_roots {
            if !canon_roots.contains(&root) {
                canon_roots.push(root);
            }
        }
        Self {
            canon_roots,
            max_file_bytes,
            write_locks: Arc::new(PathWriteLocks::default()),
        }
    }

    #[must_use]
    pub const fn max_file_bytes(&self) -> u64 {
        self.max_file_bytes
    }

    #[must_use]
    pub fn canon_roots(&self) -> &[PathBuf] {
        &self.canon_roots
    }

    fn is_root(&self, path: &Path) -> bool {
        self.canon_roots.iter().any(|root| root == path)
    }

    pub fn stat(&self, path: &Path, follow: bool) -> Result<HostFsStat, HostFsError> {
        let resolved = if follow {
            resolve_within_canon_roots(&self.canon_roots, path)?
        } else {
            resolve_nofollow_within_canon_roots(&self.canon_roots, path)?
        };
        let meta = if follow {
            std::fs::metadata(&resolved)?
        } else {
            std::fs::symlink_metadata(&resolved)?
        };
        Ok(metadata_to_stat(&meta))
    }

    pub fn readdir(&self, path: &Path) -> Result<Vec<HostFsDirEntry>, HostFsError> {
        let canon_dir = resolve_within_canon_roots(&self.canon_roots, path)?;
        let meta = std::fs::metadata(&canon_dir)?;
        if !meta.is_dir() {
            return Err(HostFsError::new("ENOTDIR", "not a directory"));
        }

        let mut entries = Vec::new();
        for item in std::fs::read_dir(&canon_dir)? {
            if entries.len() >= MAX_READDIR_ENTRIES {
                break;
            }
            let dir_entry = match item {
                Ok(entry) => entry,
                Err(_) => continue,
            };
            let Ok(name) = dir_entry.file_name().into_string() else {
                continue;
            };
            if name.is_empty() {
                continue;
            }
            let Ok(lmeta) = std::fs::symlink_metadata(dir_entry.path()) else {
                continue;
            };
            let stat = metadata_to_stat(&lmeta);
            entries.push(HostFsDirEntry {
                name,
                mode: stat.mode,
                rdev: stat.rdev,
                ino: stat.ino,
                size: stat.size,
            });
        }
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(entries)
    }

    pub fn read(
        &self,
        path: &Path,
        offset: u64,
        length: Option<usize>,
    ) -> Result<Vec<u8>, HostFsError> {
        let canon_path = resolve_within_canon_roots(&self.canon_roots, path)?;
        let mut file = std::fs::File::open(&canon_path)?;
        let meta = file.metadata()?;
        if meta.is_dir() {
            return Err(HostFsError::new("EISDIR", "is a directory"));
        }
        if !meta.is_file() {
            return Err(HostFsError::new("EINVAL", "not a regular file"));
        }
        if meta.len() > self.max_file_bytes {
            return Err(HostFsError::new("EFBIG", "file exceeds max_file_bytes"));
        }
        if offset >= meta.len() {
            return Ok(Vec::new());
        }

        let max_len = usize::try_from(self.max_file_bytes)
            .unwrap_or(MAX_READ_CHUNK_BYTES)
            .min(MAX_READ_CHUNK_BYTES);
        let requested = length.unwrap_or(max_len).min(max_len);
        if requested == 0 {
            return Ok(Vec::new());
        }

        file.seek(SeekFrom::Start(offset))?;
        let cap = usize::try_from(meta.len().saturating_sub(offset))
            .unwrap_or(requested)
            .min(requested);
        let mut buf = Vec::with_capacity(cap);
        file.take(u64::try_from(requested).unwrap_or(u64::MAX))
            .read_to_end(&mut buf)?;
        Ok(buf)
    }

    pub fn write(
        &self,
        path: &Path,
        offset: u64,
        bytes: &[u8],
        allow_readonly_created: bool,
    ) -> Result<HostFsWriteResult, HostFsError> {
        let payload_len = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        let end_offset = offset.checked_add(payload_len).ok_or_else(|| {
            HostFsError::new("EFBIG", "write offset overflows maximum file size")
        })?;
        if end_offset > self.max_file_bytes {
            return Err(HostFsError::new("EFBIG", "write exceeds max_file_bytes"));
        }

        let target = resolve_target_within_canon_roots(&self.canon_roots, path)?;
        if self.is_root(&target) {
            return Err(HostFsError::new("EISDIR", "cannot overwrite root directory"));
        }
        let parent_dir = target
            .parent()
            .ok_or_else(|| HostFsError::new("EINVAL", "target has no parent directory"))?;

        let lease = PathWriteLease::lock(&self.write_locks, &target);
        let _guard = lease
            .mutex()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let (preserve_permissions, existing_bytes) = match std::fs::metadata(&target) {
            Ok(meta) => {
                if meta.is_dir() {
                    return Err(HostFsError::new("EISDIR", "is a directory"));
                }
                if !meta.is_file() {
                    return Err(HostFsError::new("EINVAL", "not a regular file"));
                }
                if meta.permissions().readonly() && !allow_readonly_created {
                    return Err(HostFsError::new("EACCES", "permission denied"));
                }
                let existing = if offset > 0 {
                    if meta.len() > self.max_file_bytes {
                        return Err(HostFsError::new("EFBIG", "file exceeds max_file_bytes"));
                    }
                    Some(std::fs::read(&target)?)
                } else {
                    None
                };
                (Some(meta.permissions()), existing)
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => (None, None),
            Err(err) => return Err(HostFsError::from_io(&err)),
        };

        let final_bytes_owned;
        let final_slice = if offset == 0 {
            bytes
        } else {
            let offset_usize = usize::try_from(offset)
                .map_err(|_| HostFsError::new("EFBIG", "offset exceeds addressable range"))?;
            let end_usize = offset_usize
                .checked_add(bytes.len())
                .ok_or_else(|| HostFsError::new("EFBIG", "write size overflow"))?;
            let mut merged = existing_bytes.unwrap_or_default();
            if merged.len() < end_usize {
                merged.resize(end_usize, 0);
            }
            if let Some(dst) = merged.get_mut(offset_usize..end_usize) {
                dst.copy_from_slice(bytes);
            } else {
                return Err(HostFsError::new("EFBIG", "write range out of bounds"));
            }
            final_bytes_owned = merged;
            &final_bytes_owned
        };

        write_atomic_temp(parent_dir, &target, final_slice, preserve_permissions)?;

        let new_meta = std::fs::metadata(&target)?;
        let stat = metadata_to_stat(&new_meta);
        Ok(HostFsWriteResult {
            written: bytes.len(),
            size: new_meta.len(),
            mtime_ms: stat.mtime_ms,
        })
    }

    pub fn truncate(&self, path: &Path, size: u64) -> Result<HostFsStat, HostFsError> {
        if size > self.max_file_bytes {
            return Err(HostFsError::new("EFBIG", "truncate exceeds max_file_bytes"));
        }
        let canon_path = resolve_within_canon_roots(&self.canon_roots, path)?;
        let lease = PathWriteLease::lock(&self.write_locks, &canon_path);
        let _guard = lease
            .mutex()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let meta = std::fs::metadata(&canon_path)?;
        if meta.is_dir() {
            return Err(HostFsError::new("EISDIR", "is a directory"));
        }
        if !meta.is_file() {
            return Err(HostFsError::new("EINVAL", "not a regular file"));
        }
        if meta.permissions().readonly() {
            return Err(HostFsError::new("EACCES", "permission denied"));
        }

        let file = OpenOptions::new().write(true).open(&canon_path)?;
        file.set_len(size)?;
        file.sync_all()?;

        let new_meta = file.metadata()?;
        Ok(metadata_to_stat(&new_meta))
    }

    pub fn mkdir(&self, path: &Path, mode: Option<u32>) -> Result<HostFsStat, HostFsError> {
        let target = resolve_target_within_canon_roots(&self.canon_roots, path)?;
        std::fs::create_dir(&target)?;
        #[cfg(unix)]
        if let Some(m) = mode {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&target, std::fs::Permissions::from_mode(m & 0o777));
        }
        #[cfg(not(unix))]
        let _ = mode;

        let meta = std::fs::metadata(&target)?;
        Ok(metadata_to_stat(&meta))
    }

    pub fn mknod(&self, path: &Path, mode: Option<u32>) -> Result<HostFsStat, HostFsError> {
        let target = resolve_target_within_canon_roots(&self.canon_roots, path)?;
        if self.is_root(&target) {
            return Err(HostFsError::new("EEXIST", "file exists"));
        }
        let raw_mode = mode.unwrap_or(0o100_644);
        let file_type = raw_mode & 0o170_000;
        if file_type != 0 && file_type != 0o100_000 {
            return Err(HostFsError::new("EINVAL", "unsupported node type for mknod"));
        }

        let lease = PathWriteLease::lock(&self.write_locks, &target);
        let _guard = lease
            .mutex()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(raw_mode & 0o777))?;
        }
        file.sync_all()?;

        let meta = file.metadata()?;
        Ok(metadata_to_stat(&meta))
    }

    pub fn chmod(&self, path: &Path, mode: u32, follow: bool) -> Result<HostFsStat, HostFsError> {
        let resolved = if follow {
            resolve_within_canon_roots(&self.canon_roots, path)?
        } else {
            resolve_nofollow_within_canon_roots(&self.canon_roots, path)?
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&resolved, std::fs::Permissions::from_mode(mode & 0o777))?;
        }
        #[cfg(not(unix))]
        {
            let mut perms = std::fs::metadata(&resolved)?.permissions();
            perms.set_readonly((mode & 0o222) == 0);
            std::fs::set_permissions(&resolved, perms)?;
        }
        let meta = if follow {
            std::fs::metadata(&resolved)?
        } else {
            std::fs::symlink_metadata(&resolved)?
        };
        Ok(metadata_to_stat(&meta))
    }

    pub fn utime(
        &self,
        path: &Path,
        atime_ms: Option<i64>,
        mtime_ms: Option<i64>,
    ) -> Result<HostFsStat, HostFsError> {
        let resolved = resolve_within_canon_roots(&self.canon_roots, path)?;
        let mut times = FileTimes::new();
        if let Some(a) = atime_ms {
            times = times.set_accessed(ms_to_system_time(a));
        }
        if let Some(m) = mtime_ms {
            times = times.set_modified(ms_to_system_time(m));
        }

        let file = match std::fs::File::open(&resolved) {
            Ok(f) => f,
            Err(err) if err.kind() == io::ErrorKind::PermissionDenied => {
                OpenOptions::new().write(true).open(&resolved)?
            }
            Err(err) => return Err(HostFsError::from_io(&err)),
        };
        file.set_times(times)?;
        let meta = file.metadata()?;
        Ok(metadata_to_stat(&meta))
    }

    pub fn unlink(&self, path: &Path) -> Result<(), HostFsError> {
        let target = resolve_nofollow_within_canon_roots(&self.canon_roots, path)?;
        if self.is_root(&target) {
            return Err(HostFsError::new("EBUSY", "cannot unlink root directory"));
        }
        let lmeta = std::fs::symlink_metadata(&target)?;
        if lmeta.is_dir() {
            return Err(HostFsError::new("EISDIR", "is a directory"));
        }
        std::fs::remove_file(&target)?;
        Ok(())
    }

    pub fn rmdir(&self, path: &Path) -> Result<(), HostFsError> {
        let target = resolve_nofollow_within_canon_roots(&self.canon_roots, path)?;
        if self.is_root(&target) {
            return Err(HostFsError::new("EBUSY", "cannot remove root directory"));
        }
        std::fs::remove_dir(&target)?;
        Ok(())
    }

    pub fn rename(&self, old_path: &Path, new_path: &Path) -> Result<(), HostFsError> {
        let old_resolved = resolve_nofollow_within_canon_roots(&self.canon_roots, old_path)?;
        if self.is_root(&old_resolved) {
            return Err(HostFsError::new("EBUSY", "cannot rename root directory"));
        }
        let new_resolved =
            resolve_nofollow_target_within_canon_roots(&self.canon_roots, new_path)?;
        if self.is_root(&new_resolved) {
            return Err(HostFsError::new("EBUSY", "cannot overwrite root directory"));
        }
        std::fs::rename(&old_resolved, &new_resolved)?;
        Ok(())
    }

    pub fn readlink(&self, path: &Path) -> Result<String, HostFsError> {
        let resolved = resolve_nofollow_within_canon_roots(&self.canon_roots, path)?;
        let lmeta = std::fs::symlink_metadata(&resolved)?;
        if !lmeta.file_type().is_symlink() {
            return Err(HostFsError::new("EINVAL", "not a symbolic link"));
        }
        let target = std::fs::read_link(&resolved)?;
        Ok(target.to_string_lossy().into_owned())
    }

    pub fn symlink(&self, target: &Path, link_path: &Path) -> Result<HostFsStat, HostFsError> {
        if target.as_os_str().is_empty() || target.to_string_lossy().contains('\0') {
            return Err(HostFsError::new("EINVAL", "invalid symlink target"));
        }
        let link_resolved =
            resolve_nofollow_target_within_canon_roots(&self.canon_roots, link_path)?;
        if self.is_root(&link_resolved) {
            return Err(HostFsError::new("EEXIST", "file exists"));
        }

        let joined_target = if target.is_absolute() {
            target.to_path_buf()
        } else {
            let parent = link_resolved
                .parent()
                .ok_or_else(|| HostFsError::new("EINVAL", "link path has no parent"))?;
            parent.join(target)
        };
        let normalized_target = lexically_normalize(&joined_target)?;
        resolve_target_within_canon_roots(&self.canon_roots, &normalized_target)?;

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, &link_resolved)?;
        }
        #[cfg(not(unix))]
        {
            return Err(HostFsError::new(
                "ENOSYS",
                "symlinks not supported on this platform",
            ));
        }

        let lmeta = std::fs::symlink_metadata(&link_resolved)?;
        Ok(metadata_to_stat(&lmeta))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn make_service(root: &Path) -> HostFsService {
        HostFsService::new(root, &[], 1024 * 1024)
            .unwrap_or_else(|e| panic!("host fs service: {e}"))
    }

    #[cfg(unix)]
    #[test]
    fn rename_replaces_live_and_dangling_symlinks_without_dereferencing() {
        use std::os::unix::fs::symlink;

        let root = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let svc = make_service(root.path());
        let canon = std::fs::canonicalize(root.path()).unwrap_or_else(|e| panic!("canon: {e}"));

        let src_live = canon.join("src_live.txt");
        let target_file = canon.join("precious_target.txt");
        let live_link = canon.join("live_link");
        std::fs::write(&src_live, b"replacement-live").unwrap_or_else(|e| panic!("write src: {e}"));
        std::fs::write(&target_file, b"keep-me").unwrap_or_else(|e| panic!("write target: {e}"));
        symlink(&target_file, &live_link).unwrap_or_else(|e| panic!("symlink live: {e}"));

        svc.rename(&src_live, &live_link)
            .unwrap_or_else(|e| panic!("rename onto live symlink: {e}"));

        assert!(!src_live.exists(), "source should be moved");
        let live_lmeta =
            std::fs::symlink_metadata(&live_link).unwrap_or_else(|e| panic!("lmeta: {e}"));
        assert!(
            !live_lmeta.file_type().is_symlink(),
            "destination symlink must be replaced by regular file"
        );
        assert_eq!(
            std::fs::read(&live_link).unwrap_or_else(|e| panic!("read replaced: {e}")),
            b"replacement-live"
        );
        assert_eq!(
            std::fs::read(&target_file).unwrap_or_else(|e| panic!("read target: {e}")),
            b"keep-me"
        );

        let src_dangling = canon.join("src_dangling.txt");
        let dangling_link = canon.join("dangling_link");
        std::fs::write(&src_dangling, b"replacement-dangling")
            .unwrap_or_else(|e| panic!("write src dangling: {e}"));
        symlink("nonexistent.txt", &dangling_link)
            .unwrap_or_else(|e| panic!("symlink dangling: {e}"));

        svc.rename(&src_dangling, &dangling_link)
            .unwrap_or_else(|e| panic!("rename onto dangling symlink: {e}"));

        assert!(!src_dangling.exists(), "source should be moved");
        let dangling_lmeta =
            std::fs::symlink_metadata(&dangling_link).unwrap_or_else(|e| panic!("lmeta: {e}"));
        assert!(!dangling_lmeta.file_type().is_symlink());
        assert_eq!(
            std::fs::read(&dangling_link).unwrap_or_else(|e| panic!("read dangling: {e}")),
            b"replacement-dangling"
        );
    }

    #[cfg(unix)]
    #[test]
    fn symlink_onto_live_or_dangling_symlink_returns_eexist() {
        use std::os::unix::fs::symlink;

        let root = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let svc = make_service(root.path());
        let canon = std::fs::canonicalize(root.path()).unwrap_or_else(|e| panic!("canon: {e}"));

        let real_file = canon.join("real.txt");
        std::fs::write(&real_file, b"hi").unwrap_or_else(|e| panic!("write real: {e}"));

        let live_link = canon.join("live_sym");
        symlink(&real_file, &live_link).unwrap_or_else(|e| panic!("symlink live: {e}"));
        let err_live = svc
            .symlink(Path::new("real.txt"), &live_link)
            .err()
            .unwrap_or_else(|| panic!("expected EEXIST for live symlink"));
        assert_eq!(err_live.errno, "EEXIST");

        let dangling_link = canon.join("dangling_sym");
        symlink("missing.txt", &dangling_link).unwrap_or_else(|e| panic!("symlink dangling: {e}"));
        let err_dangling = svc
            .symlink(Path::new("real.txt"), &dangling_link)
            .err()
            .unwrap_or_else(|| panic!("expected EEXIST for dangling symlink"));
        assert_eq!(err_dangling.errno, "EEXIST");
    }

    #[cfg(unix)]
    #[test]
    fn rename_and_symlink_reject_parent_escape_and_protect_root() {
        use std::os::unix::fs::symlink;

        let root = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let outside = TempDir::new().unwrap_or_else(|e| panic!("outside: {e}"));
        let svc = make_service(root.path());
        let canon = std::fs::canonicalize(root.path()).unwrap_or_else(|e| panic!("canon: {e}"));

        let src = canon.join("src.txt");
        std::fs::write(&src, b"data").unwrap_or_else(|e| panic!("write src: {e}"));

        symlink(outside.path(), canon.join("esc_dir"))
            .unwrap_or_else(|e| panic!("symlink esc_dir: {e}"));

        let rename_esc = svc
            .rename(&src, &canon.join("esc_dir/out.txt"))
            .err()
            .unwrap_or_else(|| panic!("expected EACCES on parent escape rename"));
        assert_eq!(rename_esc.errno, "EACCES");

        let symlink_esc = svc
            .symlink(Path::new("src.txt"), &canon.join("esc_dir/link"))
            .err()
            .unwrap_or_else(|| panic!("expected EACCES on parent escape symlink"));
        assert_eq!(symlink_esc.errno, "EACCES");

        let rename_root = svc
            .rename(&src, &canon)
            .err()
            .unwrap_or_else(|| panic!("expected EBUSY on rename onto root"));
        assert_eq!(rename_root.errno, "EBUSY");

        let symlink_root = svc
            .symlink(Path::new("src.txt"), &canon)
            .err()
            .unwrap_or_else(|| panic!("expected EEXIST on symlink onto root"));
        assert_eq!(symlink_root.errno, "EEXIST");
    }
}
