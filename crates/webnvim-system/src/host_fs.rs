use std::collections::{HashMap, HashSet};
use std::fs::{FileTimes, OpenOptions};
use std::hash::{DefaultHasher, Hasher as _};
use std::io::{self, Read as _, Seek as _, SeekFrom, Write as _};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;

use crate::path_guard::{
    PathGuardError, resolve_nofollow_target_within_canon_roots,
    resolve_nofollow_within_canon_roots, resolve_target_within_canon_roots,
    resolve_within_canon_roots,
};

const MAX_READDIR_ENTRIES: usize = 50_000;
const MAX_PARENT_LISTING_ENTRIES: usize = 500;
const MAX_BACKUP_NAMES: usize = 8;
pub const PREFETCH_MAX_FILE_BYTES: u64 = 256 * 1024;
/// The most that one `read` returns. The client reads a larger file in ranges.
pub const MAX_READ_BYTES: usize = 16 * 1024 * 1024;
pub const PREFETCH_MAX_TOTAL_BYTES: usize = 256 * 1024 * 1024;
pub const PREFETCH_MAX_ENTRIES: usize = 20_000;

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stat: Option<HostFsStat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link_target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_stat: Option<HostFsStat>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostFsWriteResult {
    pub mtime_ms: i64,
    /// The name of the backup that this write made.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backup_name: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostFsPrefetchResult {
    pub stats: HashMap<String, HostFsStat>,
    pub lstats: HashMap<String, HostFsStat>,
    pub symlinks: HashMap<String, String>,
    pub dirs: HashMap<String, Vec<HostFsDirEntry>>,
    pub files: HashMap<String, String>,
    /// The content hash of each entry of `files`.
    pub hashes: HashMap<String, String>,
    pub missing: Vec<String>,
}

/// A cached `stat` result: the stat, or the errno of a path that is absent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum HostFsStatClaim {
    Stat(HostFsStat),
    Errno(String),
}

/// What a client has cached for one path. An absent field means that nothing is cached.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostFsClaim {
    pub path: String,
    /// The followed stat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stat: Option<HostFsStatClaim>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lstat: Option<HostFsStatClaim>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
    /// Name and mode of each directory entry, in `readdir` order.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listing: Option<Vec<(String, u32)>>,
    /// The hash of the cached file contents, as `prefetch` sent it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
}

/// The claims about one path that are no longer true. A stat carries its new value.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostFsChange {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stat: Option<HostFsStatClaim>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lstat: Option<HostFsStatClaim>,
    #[serde(default)]
    pub link: bool,
    #[serde(default)]
    pub listing: bool,
    #[serde(default)]
    pub content: bool,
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

fn write_atomic_temp(
    parent_dir: &Path,
    target: &Path,
    bytes: &[u8],
    original: Option<&std::fs::Metadata>,
) -> io::Result<()> {
    let mut tmp = NamedTempFile::new_in(parent_dir)?;
    tmp.write_all(bytes)?;
    tmp.flush()?;
    if let Some(meta) = original {
        // The owner goes first, because a change of owner clears the setuid and setgid bits.
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let new = tmp.as_file().metadata()?;
            if (new.uid(), new.gid()) != (meta.uid(), meta.gid()) {
                std::os::unix::fs::fchown(tmp.as_file(), Some(meta.uid()), Some(meta.gid()))?;
            }
        }
        tmp.as_file().set_permissions(meta.permissions())?;
    }
    tmp.as_file().sync_all()?;
    tmp.persist(target)
        .map_err(|err| err.error)?;
    Ok(())
}

/// Copies the content that `target` has now to a new file and returns its name. That is `backup`,
/// or `backup` with more `~` if something exists there: no entry is ever replaced. The copy keeps
/// the mode and the mtime.
fn write_backup(target: &Path, backup: &Path, meta: &std::fs::Metadata) -> io::Result<String> {
    let parent = backup
        .parent()
        .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput))?;
    let mut tmp = NamedTempFile::new_in(parent)?;
    io::copy(&mut std::fs::File::open(target)?, &mut tmp)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let mut mode = meta.mode() & 0o777;
        // As Neovim does: if the group cannot be kept, it gets no more access than others.
        if std::os::unix::fs::fchown(tmp.as_file(), None, Some(meta.gid())).is_err() {
            mode = (mode & 0o707) | ((mode & 0o007) << 3);
        }
        tmp.as_file()
            .set_permissions(std::fs::Permissions::from_mode(mode))?;
    }
    if let Ok(modified) = meta.modified() {
        tmp.as_file().set_modified(modified)?;
    }
    tmp.as_file().sync_all()?;
    // Not `persist_noclobber`, which fails on exFAT. A failed or unused temporary file is removed
    // on drop.
    let tmp = tmp.into_temp_path();
    let mut free = backup.as_os_str().to_os_string();
    for _ in 0..MAX_BACKUP_NAMES {
        match rename_no_replace(&tmp, Path::new(&free)) {
            Ok(()) => {
                return Ok(Path::new(&free)
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned());
            }
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
            Err(err) => return Err(err),
        }
        free.push("~");
    }
    Err(io::ErrorKind::AlreadyExists.into())
}

fn can_create_in(dir: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let Ok(dir) = std::ffi::CString::new(dir.as_os_str().as_bytes()) else {
            return false;
        };
        // SAFETY: the pointer is a NUL-terminated string that outlives the call.
        unsafe { libc::access(dir.as_ptr(), libc::W_OK | libc::X_OK) == 0 }
    }
    #[cfg(not(unix))]
    {
        std::fs::metadata(dir).is_ok_and(|meta| !meta.permissions().readonly())
    }
}

fn overwrite(mut file: &std::fs::File, bytes: &[u8]) -> io::Result<()> {
    file.seek(SeekFrom::Start(0))?;
    file.write_all(bytes)?;
    file.set_len(u64::try_from(bytes.len()).unwrap_or(u64::MAX))?;
    file.sync_all()
}

/// Keeps the inode, so hard links and extended attributes survive. A failed write restores the old
/// bytes, but a crash during the write can leave a partial file.
fn write_in_place(target: &Path, bytes: &[u8]) -> io::Result<()> {
    write_in_place_with(target, bytes, overwrite)
}

fn write_in_place_with(
    target: &Path,
    bytes: &[u8],
    write: impl FnOnce(&std::fs::File, &[u8]) -> io::Result<()>,
) -> io::Result<()> {
    let mut file = OpenOptions::new().read(true).write(true).open(target)?;
    let mut old = Vec::new();
    file.read_to_end(&mut old)?;
    write(&file, bytes).inspect_err(|_| {
        // Free the added length first, so that a full disk has room for the old bytes.
        let _ = file.set_len(u64::try_from(old.len()).unwrap_or(u64::MAX));
        let _ = overwrite(&file, &old);
    })
}

fn append_to_file(target: &Path, bytes: &[u8]) -> io::Result<std::fs::Metadata> {
    let mut file = OpenOptions::new().create(true).append(true).open(target)?;
    if !bytes.is_empty() {
        file.write_all(bytes)?;
    }
    file.sync_all()?;
    file.metadata()
}

fn set_owner_writable(target: &Path, orig_perms: &std::fs::Permissions) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = orig_perms.clone();
        perms.set_mode(perms.mode() | 0o200);
        std::fs::set_permissions(target, perms)
    }
    #[cfg(not(unix))]
    {
        let mut perms = orig_perms.clone();
        perms.set_readonly(false);
        std::fs::set_permissions(target, perms)
    }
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

/// Detects changed file contents without a timestamp. A different hasher in a later build only
/// makes clients read the file again.
fn content_hash(bytes: &[u8]) -> String {
    let mut hasher = DefaultHasher::new();
    hasher.write(bytes);
    format!("{:016x}", hasher.finish())
}

/// JavaScript rounds integers above 2^53 - 1, and exFAT on macOS has inodes near 2^64. Rounded
/// inodes are equal for different files. A larger inode keeps its low 52 bits and gets bit 52.
#[cfg(unix)]
fn safe_ino(ino: u64) -> u64 {
    const BIT_52: u64 = 1 << 52;
    if ino < BIT_52 << 1 {
        ino.max(1)
    } else {
        BIT_52 | (ino & (BIT_52 - 1))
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
            ino: safe_ino(meta.ino()),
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

/// Atomic where the file system supports it. Otherwise a host process can create `new` between
/// the check and the rename.
fn rename_no_replace(old: &Path, new: &Path) -> io::Result<()> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        use std::os::unix::ffi::OsStrExt;

        let old_c = std::ffi::CString::new(old.as_os_str().as_bytes())?;
        let new_c = std::ffi::CString::new(new.as_os_str().as_bytes())?;
        // SAFETY: both pointers are NUL-terminated strings that outlive the call.
        #[cfg(target_os = "linux")]
        let status = unsafe {
            // musl has no `renameat2` wrapper.
            libc::syscall(
                libc::SYS_renameat2,
                libc::AT_FDCWD,
                old_c.as_ptr(),
                libc::AT_FDCWD,
                new_c.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        };
        // SAFETY: as above.
        #[cfg(target_os = "macos")]
        let status = unsafe { libc::renamex_np(old_c.as_ptr(), new_c.as_ptr(), libc::RENAME_EXCL) };
        if status == 0 {
            return Ok(());
        }
        let err = io::Error::last_os_error();
        // These say that the file system does not have the flag. Some Linux network and FUSE
        // file systems give EINVAL.
        if !matches!(err.raw_os_error(), Some(libc::EINVAL | libc::ENOTSUP)) {
            return Err(err);
        }
    }
    rename_if_absent(old, new)
}

/// The non-atomic form of `rename_no_replace`.
fn rename_if_absent(old: &Path, new: &Path) -> io::Result<()> {
    if let Ok(found) = std::fs::symlink_metadata(new) {
        // A host that ignores case finds the source under the new name of a case-only rename.
        #[cfg(unix)]
        let is_source = {
            use std::os::unix::fs::MetadataExt;
            let source = std::fs::symlink_metadata(old)?;
            (source.dev(), source.ino()) == (found.dev(), found.ino())
        };
        #[cfg(not(unix))]
        let is_source = false;
        if !is_source {
            return Err(io::ErrorKind::AlreadyExists.into());
        }
    }
    std::fs::rename(old, new)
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
            let entry_path = dir_entry.path();
            let Ok(lmeta) = std::fs::symlink_metadata(&entry_path) else {
                continue;
            };
            let stat = metadata_to_stat(&lmeta);
            let (link_target, target_stat) = if lmeta.file_type().is_symlink() {
                let link_target = std::fs::read_link(&entry_path)
                    .ok()
                    .map(|target| target.to_string_lossy().into_owned());
                let target_stat = resolve_within_canon_roots(&self.canon_roots, &entry_path)
                    .ok()
                    .and_then(|canon_target| std::fs::metadata(&canon_target).ok())
                    .map(|target_meta| metadata_to_stat(&target_meta));
                (link_target, target_stat)
            } else {
                (None, None)
            };
            entries.push(HostFsDirEntry {
                name,
                mode: stat.mode,
                rdev: stat.rdev,
                stat: Some(stat),
                link_target,
                target_stat,
            });
        }
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(entries)
    }

    /// `None` if something exists at `path`, or if that cannot be told. Otherwise whether the
    /// daemon can create it.
    pub fn absent_entry_is_creatable(&self, path: &Path) -> Option<bool> {
        if self.stat(path, false).err()?.errno != "ENOENT" {
            return None;
        }
        let parent = resolve_within_canon_roots(&self.canon_roots, path.parent()?).ok()?;
        Some(can_create_in(&parent))
    }

    /// The complete listing of the parent of `path`, unless it has too many entries to send
    /// along with a failed `stat`.
    pub fn parent_listing(&self, path: &Path) -> Option<Vec<HostFsDirEntry>> {
        let parent = path.parent()?;
        let canon_dir = resolve_within_canon_roots(&self.canon_roots, parent).ok()?;
        // Count first, so that a large directory costs no `stat` for each entry.
        let count = std::fs::read_dir(canon_dir)
            .ok()?
            .take(MAX_PARENT_LISTING_ENTRIES + 1)
            .count();
        if count > MAX_PARENT_LISTING_ENTRIES {
            return None;
        }
        self.readdir(parent).ok()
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
        if offset >= meta.len() {
            return Ok(Vec::new());
        }

        let requested = length.unwrap_or(MAX_READ_BYTES).min(MAX_READ_BYTES);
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

    fn resolve_writable_target(&self, path: &Path) -> Result<(PathBuf, PathBuf), HostFsError> {
        let target = resolve_target_within_canon_roots(&self.canon_roots, path)?;
        if self.is_root(&target) {
            return Err(HostFsError::new("EISDIR", "cannot overwrite root directory"));
        }
        let parent_dir = target
            .parent()
            .ok_or_else(|| HostFsError::new("EINVAL", "target has no parent directory"))?
            .to_path_buf();
        Ok((target, parent_dir))
    }

    fn validate_writable_metadata(
        meta: &std::fs::Metadata,
        allow_readonly_created: bool,
    ) -> Result<(), HostFsError> {
        if meta.is_dir() {
            return Err(HostFsError::new("EISDIR", "is a directory"));
        }
        if !meta.is_file() {
            return Err(HostFsError::new("EINVAL", "not a regular file"));
        }
        if meta.permissions().readonly() && !allow_readonly_created {
            return Err(HostFsError::new("EACCES", "permission denied"));
        }
        Ok(())
    }

    /// With `backup`, an existing file is copied there before it changes. If the copy fails, the
    /// file is not written. With `expect_mtime_ms`, the file must exist and have that millisecond
    /// modification time after the write lock is acquired; otherwise `ESTALE` is returned without
    /// modifying the file or creating a backup.
    pub fn write(
        &self,
        path: &Path,
        bytes: &[u8],
        allow_readonly_created: bool,
        backup: Option<&Path>,
        expect_mtime_ms: Option<i64>,
    ) -> Result<HostFsWriteResult, HostFsError> {
        if u64::try_from(bytes.len()).unwrap_or(u64::MAX) > self.max_file_bytes {
            return Err(HostFsError::new("EFBIG", "write exceeds max_file_bytes"));
        }

        let (target, parent_dir) = self.resolve_writable_target(path)?;

        let lease = PathWriteLease::lock(&self.write_locks, &target);
        let _guard = lease
            .mutex()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let original = match std::fs::metadata(&target) {
            Ok(meta) => Some(meta),
            Err(err) if err.kind() == io::ErrorKind::NotFound => None,
            Err(err) => return Err(HostFsError::from_io(&err)),
        };
        if let Some(expected) = expect_mtime_ms {
            let Some(meta) = original.as_ref() else {
                return Err(HostFsError::new("ESTALE", "file no longer exists"));
            };
            let actual = system_time_to_ms(meta.modified()?);
            if actual != expected {
                return Err(HostFsError::new(
                    "ESTALE",
                    format!("file modified (expected mtime_ms {expected}, found {actual})"),
                ));
            }
        }
        if let Some(meta) = original.as_ref() {
            Self::validate_writable_metadata(meta, allow_readonly_created)?;
        }
        let hard_linked = original
            .as_ref()
            .is_some_and(|meta| metadata_to_stat(meta).nlink > 1);

        let mut backup_name = None;
        if let (Some(backup), Some(meta)) = (backup, original.as_ref()) {
            let backup = resolve_nofollow_target_within_canon_roots(&self.canon_roots, backup)?;
            if backup == target {
                return Err(HostFsError::new("EINVAL", "backup is the file itself"));
            }
            backup_name = Some(write_backup(&target, &backup, meta)?);
        }

        if hard_linked {
            write_in_place(&target, bytes)?;
        } else {
            let exists = original.is_some();
            match write_atomic_temp(&parent_dir, &target, bytes, original.as_ref()) {
                // The directory does not allow a new file, or the new file cannot get the owner of
                // the target, but the target itself can be writable.
                Err(err)
                    if exists && err.kind() == io::ErrorKind::PermissionDenied =>
                {
                    write_in_place(&target, bytes)?;
                }
                result => result?,
            }
        }

        let new_meta = std::fs::metadata(&target)?;
        let stat = metadata_to_stat(&new_meta);
        Ok(HostFsWriteResult {
            mtime_ms: stat.mtime_ms,
            backup_name,
        })
    }

    pub fn append(
        &self,
        path: &Path,
        bytes: &[u8],
        allow_readonly_created: bool,
    ) -> Result<HostFsWriteResult, HostFsError> {
        let payload_len = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        if payload_len > self.max_file_bytes {
            return Err(HostFsError::new("EFBIG", "write exceeds max_file_bytes"));
        }

        let (target, _parent_dir) = self.resolve_writable_target(path)?;

        let lease = PathWriteLease::lock(&self.write_locks, &target);
        let _guard = lease
            .mutex()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let restore_perms = match std::fs::metadata(&target) {
            Ok(meta) => {
                Self::validate_writable_metadata(&meta, allow_readonly_created)?;
                if meta.permissions().readonly() {
                    Some(meta.permissions())
                } else {
                    None
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => None,
            Err(err) => return Err(HostFsError::from_io(&err)),
        };

        if let Some(ref orig_perms) = restore_perms {
            set_owner_writable(&target, orig_perms)?;
        }
        let write_res = append_to_file(&target, bytes);
        if let Some(orig_perms) = restore_perms {
            let _ = std::fs::set_permissions(&target, orig_perms);
        }
        let new_meta = write_res?;
        let stat = metadata_to_stat(&new_meta);
        Ok(HostFsWriteResult {
            mtime_ms: stat.mtime_ms,
            backup_name: None,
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
            std::fs::set_permissions(&resolved, std::fs::Permissions::from_mode(mode & 0o7777))?;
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

    /// With `no_replace`, fails with EEXIST if `new_path` exists.
    pub fn rename(
        &self,
        old_path: &Path,
        new_path: &Path,
        no_replace: bool,
    ) -> Result<(), HostFsError> {
        let old_resolved = resolve_nofollow_within_canon_roots(&self.canon_roots, old_path)?;
        if self.is_root(&old_resolved) {
            return Err(HostFsError::new("EBUSY", "cannot rename root directory"));
        }
        let new_resolved =
            resolve_nofollow_target_within_canon_roots(&self.canon_roots, new_path)?;
        if self.is_root(&new_resolved) {
            return Err(HostFsError::new("EBUSY", "cannot overwrite root directory"));
        }
        if no_replace {
            rename_no_replace(&old_resolved, &new_resolved)?;
        } else {
            std::fs::rename(&old_resolved, &new_resolved)?;
        }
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

    /// Returns the claims that do not match the host now.
    #[must_use]
    pub fn revalidate(&self, claims: &[HostFsClaim]) -> Vec<HostFsChange> {
        claims
            .iter()
            .filter_map(|claim| {
                let path = Path::new(&claim.path);
                let change = HostFsChange {
                    path: claim.path.clone(),
                    stat: self.changed_stat(path, true, claim.stat.as_ref()),
                    lstat: self.changed_stat(path, false, claim.lstat.as_ref()),
                    link: claim.link.as_ref().is_some_and(|target| {
                        self.readlink(path).ok().as_ref() != Some(target)
                    }),
                    listing: claim.listing.as_ref().is_some_and(|listing| {
                        !self.readdir(path).is_ok_and(|entries| {
                            entries
                                .iter()
                                .map(|e| (e.name.as_str(), e.mode))
                                .eq(listing.iter().map(|(name, mode)| (name.as_str(), *mode)))
                        })
                    }),
                    content: claim
                        .hash
                        .as_ref()
                        .is_some_and(|hash| self.hash_file(path).as_ref() != Some(hash)),
                };
                let changed = change.stat.is_some()
                    || change.lstat.is_some()
                    || change.link
                    || change.listing
                    || change.content;
                changed.then_some(change)
            })
            .collect()
    }

    /// The current result, if it differs from the claim. Reads change `atime`, so it is ignored.
    fn changed_stat(
        &self,
        path: &Path,
        follow: bool,
        claim: Option<&HostFsStatClaim>,
    ) -> Option<HostFsStatClaim> {
        let claim = claim?;
        let now = match self.stat(path, follow) {
            Ok(stat) => HostFsStatClaim::Stat(stat),
            Err(err) => HostFsStatClaim::Errno(err.errno.to_string()),
        };
        let same = match (claim, &now) {
            (HostFsStatClaim::Stat(old), HostFsStatClaim::Stat(new)) => {
                HostFsStat {
                    atime_ms: old.atime_ms,
                    ..new.clone()
                } == *old
            }
            _ => *claim == now,
        };
        (!same).then_some(now)
    }

    /// `None` if the path is not a file that `prefetch` could have sent.
    fn hash_file(&self, path: &Path) -> Option<String> {
        let canon = resolve_within_canon_roots(&self.canon_roots, path).ok()?;
        let meta = std::fs::metadata(&canon).ok()?;
        if !meta.is_file() || meta.len() > PREFETCH_MAX_FILE_BYTES {
            return None;
        }
        read_at_most(&canon, PREFETCH_MAX_FILE_BYTES).map(|bytes| content_hash(&bytes))
    }

    #[must_use]
    pub fn prefetch(&self, paths: &[String]) -> HostFsPrefetchResult {
        let mut walker = PrefetchWalker::new(&self.canon_roots);
        for raw_path in paths {
            if raw_path.is_empty() {
                continue;
            }
            walker.prefetch_path(Path::new(raw_path));
        }
        walker.result
    }
}

fn outermost_matching_root<'a>(canon_roots: &'a [PathBuf], path: &Path) -> Option<&'a PathBuf> {
    canon_roots
        .iter()
        .filter(|root| path.starts_with(root))
        .min_by_key(|root| root.as_os_str().len())
}

fn should_skip_prefetch_dir(name: &str) -> bool {
    name == ".git" || name == "node_modules"
}

struct PrefetchWalker<'a> {
    canon_roots: &'a [PathBuf],
    result: HostFsPrefetchResult,
    visited_dirs: HashSet<PathBuf>,
    missing_set: HashSet<String>,
    entry_count: usize,
    total_file_bytes: usize,
}

impl<'a> PrefetchWalker<'a> {
    fn new(canon_roots: &'a [PathBuf]) -> Self {
        Self {
            canon_roots,
            result: HostFsPrefetchResult::default(),
            visited_dirs: HashSet::new(),
            missing_set: HashSet::new(),
            entry_count: 0,
            total_file_bytes: 0,
        }
    }

    fn path_key(path: &Path) -> String {
        path.to_string_lossy().into_owned()
    }

    fn record_missing(&mut self, path: &Path) {
        let key = Self::path_key(path);
        if self.missing_set.insert(key.clone()) {
            self.result.missing.push(key);
        }
    }

    fn record_non_symlink_stat(&mut self, path: &Path, meta: &std::fs::Metadata) {
        let key = Self::path_key(path);
        self.result
            .stats
            .entry(key)
            .or_insert_with(|| metadata_to_stat(meta));
    }

    fn record_symlink_and_maybe_target(
        &mut self,
        logical_path: &Path,
        actual_path: &Path,
        lmeta: &std::fs::Metadata,
    ) -> Option<PathBuf> {
        let logical_key = Self::path_key(logical_path);
        let lstat = metadata_to_stat(lmeta);
        self.result
            .lstats
            .entry(logical_key.clone())
            .or_insert_with(|| lstat.clone());
        if actual_path != logical_path {
            self.result
                .lstats
                .entry(Self::path_key(actual_path))
                .or_insert(lstat);
        }

        if let Ok(target) = std::fs::read_link(actual_path) {
            let target_str = target.to_string_lossy().into_owned();
            self.result
                .symlinks
                .entry(logical_key.clone())
                .or_insert_with(|| target_str.clone());
            if actual_path != logical_path {
                self.result
                    .symlinks
                    .entry(Self::path_key(actual_path))
                    .or_insert(target_str);
            }
        }

        let Ok(canon_target) = resolve_within_canon_roots(self.canon_roots, actual_path) else {
            return None;
        };
        if let Ok(target_meta) = std::fs::metadata(&canon_target) {
            let target_stat = metadata_to_stat(&target_meta);
            self.result
                .stats
                .entry(logical_key)
                .or_insert_with(|| target_stat.clone());
            self.result
                .stats
                .entry(Self::path_key(&canon_target))
                .or_insert(target_stat);
        }
        self.record_canon_ancestors(&canon_target);
        Some(canon_target)
    }

    fn record_root_stat(&mut self, root: &Path) {
        if let std::collections::hash_map::Entry::Vacant(entry) =
            self.result.stats.entry(Self::path_key(root))
        {
            if let Ok(meta) = std::fs::metadata(root) {
                entry.insert(metadata_to_stat(&meta));
            }
        }
    }

    fn record_canon_ancestors(&mut self, canon_path: &Path) {
        let Some(root) = outermost_matching_root(self.canon_roots, canon_path).cloned() else {
            return;
        };
        self.record_root_stat(&root);
        let mut cur = root.clone();
        let Ok(rel) = canon_path.strip_prefix(&root) else {
            return;
        };
        for comp in rel.components() {
            cur.push(comp);
            let key = Self::path_key(&cur);
            if self.result.stats.contains_key(&key) {
                continue;
            }
            let Ok(lmeta) = std::fs::symlink_metadata(&cur) else {
                break;
            };
            if lmeta.file_type().is_symlink() {
                let _ = self.record_symlink_and_maybe_target(&cur, &cur, &lmeta);
            } else {
                self.record_non_symlink_stat(&cur, &lmeta);
            }
        }
    }

    fn prefetch_path(&mut self, raw_path: &Path) {
        let Ok(normalized) = lexically_normalize(raw_path) else {
            return;
        };
        let abs_req = if normalized.is_relative() {
            let Some(first_root) = self.canon_roots.first() else {
                return;
            };
            first_root.join(normalized)
        } else {
            normalized
        };

        if let Some(root) = outermost_matching_root(self.canon_roots, &abs_req).cloned() {
            self.record_root_stat(&root);
            if let Ok(rel) = abs_req.strip_prefix(&root) {
                let mut cur_logical = root;
                for comp in rel.components() {
                    cur_logical.push(comp);
                    match resolve_nofollow_within_canon_roots(self.canon_roots, &cur_logical) {
                        Ok(actual_path) => {
                            let Ok(lmeta) = std::fs::symlink_metadata(&actual_path) else {
                                break;
                            };
                            if lmeta.file_type().is_symlink() {
                                let _ = self.record_symlink_and_maybe_target(
                                    &cur_logical,
                                    &actual_path,
                                    &lmeta,
                                );
                            } else {
                                self.record_non_symlink_stat(&cur_logical, &lmeta);
                                if actual_path != cur_logical {
                                    self.record_non_symlink_stat(&actual_path, &lmeta);
                                }
                            }
                        }
                        Err(PathGuardError::NotFound) => break,
                        Err(_) => return,
                    }
                }
            }
        }

        match resolve_within_canon_roots(self.canon_roots, &abs_req) {
            Ok(canon_target) => {
                self.record_canon_ancestors(&canon_target);
                let Ok(meta) = std::fs::metadata(&canon_target) else {
                    return;
                };
                if meta.is_dir() {
                    self.walk_dir(&canon_target);
                } else if meta.is_file() {
                    self.try_read_regular_file(&canon_target, &meta);
                }
            }
            Err(PathGuardError::NotFound) => {
                self.record_missing(&abs_req);
            }
            Err(_) => {}
        }
    }

    fn try_read_regular_file(&mut self, canon_file: &Path, meta: &std::fs::Metadata) {
        if !meta.is_file() || meta.len() > PREFETCH_MAX_FILE_BYTES {
            return;
        }
        let Ok(expected_len) = usize::try_from(meta.len()) else {
            return;
        };
        if self.total_file_bytes.saturating_add(expected_len) > PREFETCH_MAX_TOTAL_BYTES {
            return;
        }
        let key = Self::path_key(canon_file);
        if self.result.files.contains_key(&key) {
            return;
        }
        let Some(bytes) = read_at_most(canon_file, PREFETCH_MAX_FILE_BYTES) else {
            return;
        };
        if self.total_file_bytes.saturating_add(bytes.len()) > PREFETCH_MAX_TOTAL_BYTES {
            return;
        }
        self.total_file_bytes = self.total_file_bytes.saturating_add(bytes.len());
        let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
        self.result.hashes.insert(key.clone(), content_hash(&bytes));
        self.result.files.insert(key, encoded);
    }

    fn walk_dir(&mut self, canon_dir: &Path) {
        if self.entry_count >= PREFETCH_MAX_ENTRIES {
            return;
        }
        if canon_dir
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(should_skip_prefetch_dir)
        {
            return;
        }
        if !self.visited_dirs.insert(canon_dir.to_path_buf()) {
            return;
        }
        let Ok(read_dir) = std::fs::read_dir(canon_dir) else {
            return;
        };

        let mut entries = Vec::new();
        let mut child_dirs = Vec::new();
        let mut child_files = Vec::new();
        let mut truncated = false;

        for item in read_dir {
            if self.entry_count >= PREFETCH_MAX_ENTRIES {
                truncated = true;
                break;
            }
            let Ok(dir_entry) = item else {
                continue;
            };
            let Ok(name) = dir_entry.file_name().into_string() else {
                continue;
            };
            if name.is_empty() {
                continue;
            }
            let entry_path = dir_entry.path();
            let Ok(lmeta) = std::fs::symlink_metadata(&entry_path) else {
                continue;
            };
            self.entry_count = self.entry_count.saturating_add(1);
            let stat = metadata_to_stat(&lmeta);
            entries.push(HostFsDirEntry {
                name: name.clone(),
                mode: stat.mode,
                rdev: stat.rdev,
                stat: None,
                link_target: None,
                target_stat: None,
            });

            if lmeta.file_type().is_symlink() {
                if let Some(canon_target) =
                    self.record_symlink_and_maybe_target(&entry_path, &entry_path, &lmeta)
                {
                    if let Ok(target_meta) = std::fs::metadata(&canon_target) {
                        if target_meta.is_dir() && !should_skip_prefetch_dir(&name) {
                            child_dirs.push(canon_target);
                        } else if target_meta.is_file() {
                            child_files.push((canon_target, target_meta));
                        }
                    }
                }
            } else if lmeta.is_dir() {
                self.record_non_symlink_stat(&entry_path, &lmeta);
                if !should_skip_prefetch_dir(&name) {
                    child_dirs.push(entry_path);
                }
            } else if lmeta.is_file() {
                self.record_non_symlink_stat(&entry_path, &lmeta);
                child_files.push((entry_path, lmeta));
            }
        }

        if !truncated {
            entries.sort_by(|a, b| a.name.cmp(&b.name));
            self.result.dirs.insert(Self::path_key(canon_dir), entries);
        }

        for (file_path, file_meta) in child_files {
            self.try_read_regular_file(&file_path, &file_meta);
        }
        for sub_dir in child_dirs {
            self.walk_dir(&sub_dir);
        }
    }
}

/// `None` if the file has more than `limit` bytes, also when it grew after `stat`.
fn read_at_most(path: &Path, limit: u64) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    let file = std::fs::File::open(path).ok()?;
    file.take(limit.saturating_add(1))
        .read_to_end(&mut bytes)
        .ok()?;
    (u64::try_from(bytes.len()).ok()? <= limit).then_some(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn read_at_most_refuses_a_longer_file() {
        let tmp = TempDir::new().unwrap_or_else(|e| panic!("{e}"));
        let path = tmp.path().join("f");
        std::fs::write(&path, "abc").unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(read_at_most(&path, 3), Some(b"abc".to_vec()));
        assert_eq!(read_at_most(&path, 2), None);
    }

    #[cfg(unix)]
    #[test]
    fn inodes_stay_exact_and_distinct_in_javascript() {
        const MAX_SAFE: u64 = (1 << 53) - 1;
        for (ino, expected) in [(0, 1), (1, 1), (42, 42), (1 << 52, 1 << 52), (MAX_SAFE, MAX_SAFE)] {
            assert_eq!(safe_ino(ino), expected, "{ino}");
        }
        // exFAT on macOS gives inodes near u64::MAX.
        let large = [1 << 53, u64::MAX - 2, u64::MAX - 1, u64::MAX];
        let mapped = large.map(safe_ino);
        assert!(mapped.iter().all(|ino| *ino <= MAX_SAFE), "{mapped:?}");
        assert_eq!(HashSet::<u64>::from_iter(mapped).len(), large.len(), "{mapped:?}");
    }

    fn make_service(root: &Path) -> HostFsService {
        service_with_limit(root, 1024 * 1024)
    }

    fn service_with_limit(root: &Path, max_file_bytes: u64) -> HostFsService {
        let canon = std::fs::canonicalize(root).unwrap_or_else(|e| panic!("canon: {e}"));
        HostFsService::from_canon_roots(canon, Vec::new(), max_file_bytes)
    }

    #[test]
    fn a_file_over_the_limit_can_be_read_in_ranges_replaced_truncated_and_renamed() {
        let root = tempfile::tempdir().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let file = root.path().join("big");
        std::fs::write(&file, b"12345678").unwrap_or_else(|e| panic!("seed: {e}"));
        let svc = service_with_limit(root.path(), 4);

        let range = svc.read(&file, 2, Some(3)).unwrap_or_else(|e| panic!("read: {e}"));
        assert_eq!(range, b"345");
        let all = svc.read(&file, 0, None).unwrap_or_else(|e| panic!("read: {e}"));
        assert_eq!(all, b"12345678");

        let too_long = svc.write(&file, b"12345", false, None, None).map(|_| ());
        assert_eq!(too_long.err().map(|e| e.errno), Some("EFBIG"));
        assert_eq!(std::fs::read(&file).ok().as_deref(), Some(&b"12345678"[..]));

        svc.write(&file, b"x", false, None, None)
            .unwrap_or_else(|e| panic!("replace: {e}"));
        std::fs::write(&file, b"12345678").unwrap_or_else(|e| panic!("seed: {e}"));
        svc.truncate(&file, 0)
            .unwrap_or_else(|e| panic!("truncate: {e}"));
        std::fs::write(&file, b"12345678").unwrap_or_else(|e| panic!("seed: {e}"));
        let moved = root.path().join("big~");
        svc.rename(&file, &moved, false)
            .unwrap_or_else(|e| panic!("rename: {e}"));
        assert_eq!(std::fs::read(&moved).ok().as_deref(), Some(&b"12345678"[..]));
    }

    #[cfg(unix)]
    #[test]
    fn revalidate_reports_only_what_changed() {
        let root = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let svc = make_service(root.path());
        let canon = std::fs::canonicalize(root.path()).unwrap_or_else(|e| panic!("canon: {e}"));
        let at = |name: &str| canon.join(name).to_string_lossy().into_owned();
        std::fs::write(canon.join("a"), "before").unwrap_or_else(|e| panic!("write: {e}"));
        std::os::unix::fs::symlink("a", canon.join("l")).unwrap_or_else(|e| panic!("link: {e}"));

        let prefetched = svc.prefetch(&[canon.to_string_lossy().into_owned()]);
        let claim = |name: &str| {
            let path = at(name);
            let stat = |follow| match svc.stat(Path::new(&path), follow) {
                Ok(stat) => Some(HostFsStatClaim::Stat(stat)),
                Err(err) => Some(HostFsStatClaim::Errno(err.errno.to_string())),
            };
            HostFsClaim {
                stat: stat(true),
                lstat: stat(false),
                link: svc.readlink(Path::new(&path)).ok(),
                listing: svc.readdir(&canon.join(name)).ok().map(|entries| {
                    entries.into_iter().map(|e| (e.name, e.mode)).collect()
                }),
                hash: prefetched.hashes.get(&path).cloned(),
                path,
            }
        };
        let dir = HostFsClaim {
            path: canon.to_string_lossy().into_owned(),
            ..claim("")
        };
        let mut claims = [claim("a"), claim("l"), claim("new"), dir];
        let hash = claims.first().and_then(|a| a.hash.clone());
        assert!(hash.is_some());
        assert_eq!(svc.revalidate(&claims), Vec::new());

        // A read changes only atime.
        if let Some(HostFsStatClaim::Stat(stat)) = claims.first_mut().and_then(|a| a.stat.as_mut()) {
            stat.atime_ms -= 1000;
        }
        assert_eq!(svc.revalidate(&claims), Vec::new());

        // Same size, and every timestamp claim matches: only the hash can tell.
        std::fs::write(canon.join("a"), "after!").unwrap_or_else(|e| panic!("write: {e}"));
        let mut same_stat = claim("a");
        same_stat.hash = hash;
        let changes = svc.revalidate(&[same_stat]);
        assert!(matches!(
            changes.as_slice(),
            [HostFsChange { content: true, stat: None, .. }]
        ));

        std::fs::write(canon.join("new"), "n").unwrap_or_else(|e| panic!("write: {e}"));
        std::fs::remove_file(canon.join("l")).unwrap_or_else(|e| panic!("rm: {e}"));
        let changes = svc.revalidate(&claims);
        let change = |path: &str| {
            changes
                .iter()
                .find(|c| c.path == path)
                .unwrap_or_else(|| panic!("no change for {path}"))
        };
        assert!(matches!(
            change(&at("new")).stat,
            Some(HostFsStatClaim::Stat(_))
        ));
        let link = change(&at("l"));
        assert!(link.link);
        assert_eq!(link.lstat, Some(HostFsStatClaim::Errno("ENOENT".into())));
        assert!(change(&canon.to_string_lossy()).listing);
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

        svc.rename(&src_live, &live_link, false)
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

        svc.rename(&src_dangling, &dangling_link, false)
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
    fn rename_no_replace_keeps_an_existing_destination() {
        use std::os::unix::fs::symlink;

        let root = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let svc = make_service(root.path());
        let canon = std::fs::canonicalize(root.path()).unwrap_or_else(|e| panic!("canon: {e}"));
        let src = canon.join("src");
        let file = canon.join("file");
        let dangling = canon.join("dangling");
        let dir = canon.join("dir");
        std::fs::write(&src, b"src").unwrap_or_else(|e| panic!("write src: {e}"));
        std::fs::write(&file, b"keep").unwrap_or_else(|e| panic!("write file: {e}"));
        symlink("missing", &dangling).unwrap_or_else(|e| panic!("symlink: {e}"));
        std::fs::create_dir(&dir).unwrap_or_else(|e| panic!("mkdir: {e}"));

        // An empty directory is the one that a plain rename of a directory replaces.
        let empty_src = canon.join("empty_src");
        std::fs::create_dir(&empty_src).unwrap_or_else(|e| panic!("mkdir: {e}"));
        for (from, to) in [(&src, &file), (&src, &dangling), (&empty_src, &dir)] {
            let err = svc
                .rename(from, to, true)
                .err()
                .unwrap_or_else(|| panic!("expected EEXIST for {}", to.display()));
            assert_eq!(err.errno, "EEXIST");
            assert!(from.exists(), "source stays");
        }
        assert_eq!(
            std::fs::read(&file).unwrap_or_else(|e| panic!("read: {e}")),
            b"keep"
        );
        assert!(std::fs::read_link(&dangling).is_ok());

        svc.rename(&src, &canon.join("new"), true)
            .unwrap_or_else(|e| panic!("rename to an absent name: {e}"));
        // A host that ignores case sees the destination as the source.
        svc.rename(&dir, &canon.join("DIR"), true)
            .unwrap_or_else(|e| panic!("case-only rename: {e}"));
    }

    #[cfg(unix)]
    #[test]
    fn rename_if_absent_refuses_another_file_and_allows_a_case_only_rename() {
        let root = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let src = root.path().join("Name");
        let other = root.path().join("other");
        std::fs::write(&src, b"src").unwrap_or_else(|e| panic!("write src: {e}"));
        std::fs::write(&other, b"keep").unwrap_or_else(|e| panic!("write other: {e}"));

        let err = rename_if_absent(&src, &other)
            .err()
            .unwrap_or_else(|| panic!("expected EEXIST"));
        assert_eq!(err.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(
            std::fs::read(&other).unwrap_or_else(|e| panic!("read: {e}")),
            b"keep"
        );

        rename_if_absent(&src, &root.path().join("name"))
            .unwrap_or_else(|e| panic!("case-only rename: {e}"));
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
            .rename(&src, &canon.join("esc_dir/out.txt"), false)
            .err()
            .unwrap_or_else(|| panic!("expected EACCES on parent escape rename"));
        assert_eq!(rename_esc.errno, "EACCES");

        let symlink_esc = svc
            .symlink(Path::new("src.txt"), &canon.join("esc_dir/link"))
            .err()
            .unwrap_or_else(|| panic!("expected EACCES on parent escape symlink"));
        assert_eq!(symlink_esc.errno, "EACCES");

        let rename_root = svc
            .rename(&src, &canon, false)
            .err()
            .unwrap_or_else(|| panic!("expected EBUSY on rename onto root"));
        assert_eq!(rename_root.errno, "EBUSY");

        let symlink_root = svc
            .symlink(Path::new("src.txt"), &canon)
            .err()
            .unwrap_or_else(|| panic!("expected EEXIST on symlink onto root"));
        assert_eq!(symlink_root.errno, "EEXIST");
    }

    #[cfg(unix)]
    #[test]
    fn write_keeps_hard_links_and_renames_other_files() {
        use std::os::unix::fs::MetadataExt;

        let root = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let svc = make_service(root.path());
        let (a, b) = (root.path().join("a.txt"), root.path().join("b.txt"));
        let single = root.path().join("single.txt");
        std::fs::write(&a, b"a long first version").unwrap_or_else(|e| panic!("write: {e}"));
        std::fs::hard_link(&a, &b).unwrap_or_else(|e| panic!("link: {e}"));
        std::fs::write(&single, b"old").unwrap_or_else(|e| panic!("write: {e}"));
        let ino = |p: &Path| std::fs::metadata(p).map_or(0, |m| m.ino());
        let single_ino = ino(&single);

        for bytes in [b"short".as_slice(), b"short+more".as_slice()] {
            svc.write(&a, bytes, false, None, None)
                .unwrap_or_else(|e| panic!("write: {e}"));
        }
        assert_eq!(ino(&a), ino(&b));
        assert_eq!(std::fs::read(&b).ok().as_deref(), Some(b"short+more".as_slice()));

        svc.write(&single, b"new", false, None, None)
            .unwrap_or_else(|e| panic!("write single: {e}"));
        assert_ne!(ino(&single), single_ino, "single-link files use the atomic rename");
    }

    #[cfg(unix)]
    #[test]
    fn write_updates_writable_file_in_read_only_directory() {
        use std::os::unix::fs::PermissionsExt;

        let root = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let svc = make_service(root.path());
        let dir = root.path().join("ro");
        let file = dir.join("f.txt");
        std::fs::create_dir(&dir).unwrap_or_else(|e| panic!("mkdir: {e}"));
        std::fs::write(&file, b"old content").unwrap_or_else(|e| panic!("write: {e}"));
        let chmod = |mode| {
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(mode))
                .unwrap_or_else(|e| panic!("chmod: {e}"));
        };
        chmod(0o555);
        let saved = svc.write(&file, b"new", false, None, None);
        let created = svc.write(&dir.join("other.txt"), b"x", false, None, None);
        chmod(0o755);

        saved.unwrap_or_else(|e| panic!("save: {e}"));
        assert_eq!(std::fs::read(&file).ok().as_deref(), Some(b"new".as_slice()));
        assert_eq!(created.err().map(|e| e.errno), Some("EACCES"));
    }

    #[cfg(unix)]
    #[test]
    fn write_preserves_mode_and_group() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let root = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let svc = make_service(root.path());
        let file = root.path().join("f.sh");
        std::fs::write(&file, b"old").unwrap_or_else(|e| panic!("write: {e}"));
        let inherited = std::fs::metadata(&file).map_or(0, |m| m.gid());
        let groups = std::process::Command::new("id")
            .arg("-G")
            .output()
            .unwrap_or_else(|e| panic!("id: {e}"));
        let Some(gid) = String::from_utf8_lossy(&groups.stdout)
            .split_whitespace()
            .filter_map(|g| g.parse::<u32>().ok())
            .find(|&g| g != inherited && std::os::unix::fs::chown(&file, None, Some(g)).is_ok())
        else {
            return; // No supplementary group.
        };
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o2750))
            .unwrap_or_else(|e| panic!("chmod: {e}"));

        svc.write(&file, b"new", false, None, None)
            .unwrap_or_else(|e| panic!("save: {e}"));
        let meta = std::fs::metadata(&file).unwrap_or_else(|e| panic!("stat: {e}"));
        assert_eq!((meta.gid(), meta.mode() & 0o7777), (gid, 0o2750));

        let stat = svc
            .chmod(&file, 0o4755, true)
            .unwrap_or_else(|e| panic!("chmod: {e}"));
        assert_eq!(stat.mode & 0o7777, 0o4755);
    }

    #[cfg(unix)]
    #[test]
    fn failure_before_rename_keeps_the_original_and_no_temp_file() {
        use std::os::unix::fs::MetadataExt;

        let root = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let file = root.path().join("f.txt");
        std::fs::write(&file, b"old content").unwrap_or_else(|e| panic!("write: {e}"));
        // A file of root as the original: only root can give the temp file that owner.
        let foreign = std::fs::metadata("/").unwrap_or_else(|e| panic!("stat: {e}"));
        if std::fs::metadata(&file).map_or(0, |m| m.uid()) == foreign.uid() {
            return;
        }

        let err = write_atomic_temp(root.path(), &file, b"new", Some(&foreign))
            .err()
            .unwrap_or_else(|| panic!("expected EPERM"));
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(std::fs::read(&file).ok().as_deref(), Some(b"old content".as_slice()));
        assert_eq!(std::fs::read_dir(root.path()).map_or(0, Iterator::count), 1);
    }

    #[test]
    fn failed_in_place_write_restores_the_old_content() {
        let root = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let file = root.path().join("f.txt");
        std::fs::write(&file, b"old content").unwrap_or_else(|e| panic!("write: {e}"));

        // One failure after the file got longer, one after it got shorter.
        for partial in [b"NEW BYTES THAT GO PAST THE OLD END".as_slice(), b"x"] {
            let err = write_in_place_with(&file, partial, |f, bytes| {
                overwrite(f, bytes)?;
                Err(io::Error::from(io::ErrorKind::StorageFull))
            })
            .err()
            .unwrap_or_else(|| panic!("expected the simulated failure"));
            assert_eq!(err.kind(), io::ErrorKind::StorageFull);
            assert_eq!(std::fs::read(&file).ok().as_deref(), Some(b"old content".as_slice()));
        }
    }

    #[cfg(unix)]
    #[test]
    fn write_backup_keeps_the_original_and_guards_the_path() {
        use std::os::unix::fs::PermissionsExt;

        let root = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let outside = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let svc = make_service(root.path());
        let file = root.path().join("f.sh");
        let backup = root.path().join("f.sh.bak~");
        let victim = root.path().join("victim");
        let read = |p: &Path| std::fs::read(p).ok();
        std::fs::write(&file, b"original").unwrap_or_else(|e| panic!("write: {e}"));
        std::fs::write(&victim, b"keep").unwrap_or_else(|e| panic!("write: {e}"));
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o750))
            .unwrap_or_else(|e| panic!("chmod: {e}"));

        let link = root.path().join("link~");
        std::os::unix::fs::symlink(&victim, &link).unwrap_or_else(|e| panic!("link: {e}"));
        let via_link = svc
            .write(&file, b"original", false, Some(&link), None)
            .unwrap_or_else(|e| panic!("write: {e}"));
        assert_eq!(via_link.backup_name.as_deref(), Some("link~~"));
        assert_eq!(read(&victim).as_deref(), Some(b"keep".as_slice()));

        svc.write(&file, b"new", false, Some(&backup), None)
            .unwrap_or_else(|e| panic!("write: {e}"));
        assert_eq!(read(&file).as_deref(), Some(b"new".as_slice()));
        assert_eq!(read(&backup).as_deref(), Some(b"original".as_slice()));
        assert_eq!(read(&victim).as_deref(), Some(b"keep".as_slice()));
        let mode = std::fs::symlink_metadata(&backup).map_or(0, |m| m.permissions().mode());
        assert_eq!(mode & 0o170_777, 0o100_750);

        // A second write leaves the first backup, and takes another name.
        let second = svc
            .write(&file, b"newer", false, Some(&backup), None)
            .unwrap_or_else(|e| panic!("write: {e}"));
        assert_eq!(second.backup_name.as_deref(), Some("f.sh.bak~~"));
        assert_eq!(read(&backup).as_deref(), Some(b"original".as_slice()));
        assert_eq!(read(&root.path().join("f.sh.bak~~")).as_deref(), Some(b"new".as_slice()));

        // A backup that cannot be written leaves the file as it was.
        let missing = root.path().join("no-dir").join("f~");
        for bad in [missing, outside.path().join("o~"), file.clone()] {
            let res = svc.write(&file, b"lost", false, Some(&bad), None);
            assert!(res.is_err(), "{bad:?}");
            assert_eq!(read(&file).as_deref(), Some(b"newer".as_slice()), "{bad:?}");
        }
        assert!(!outside.path().join("o~").exists());
    }

    /// Set `WEBNVIM_TEST_FS_DIR` to run this on another file system. exFAT has neither an
    /// exclusive rename nor hard links.
    #[test]
    fn write_backup_places_new_files_and_replaces_none() {
        let root = std::env::var_os("WEBNVIM_TEST_FS_DIR")
            .map_or_else(TempDir::new, TempDir::new_in)
            .unwrap_or_else(|e| panic!("tempdir: {e}"));
        let svc = make_service(root.path());
        let file = root.path().join("f.txt");
        let backup = root.path().join("f.txt.bak~");
        let read = |name: &str| std::fs::read(root.path().join(name)).ok();
        std::fs::write(&file, b"one").unwrap_or_else(|e| panic!("write: {e}"));

        for (bytes, name) in [(b"two", "f.txt.bak~"), (b"six", "f.txt.bak~~")] {
            let res = svc
                .write(&file, bytes, false, Some(&backup), None)
                .unwrap_or_else(|e| panic!("write: {e}"));
            assert_eq!(res.backup_name.as_deref(), Some(name));
        }
        assert_eq!(read("f.txt").as_deref(), Some(b"six".as_slice()));
        assert_eq!(read("f.txt.bak~").as_deref(), Some(b"one".as_slice()));
        assert_eq!(read("f.txt.bak~~").as_deref(), Some(b"two".as_slice()));
        // No temporary file stays. macOS adds `._` files on exFAT.
        let left = std::fs::read_dir(root.path()).map_or(0, |dir| {
            dir.flatten()
                .filter(|e| !e.file_name().to_string_lossy().starts_with("._"))
                .count()
        });
        assert_eq!(left, 3);
    }

    #[test]
    fn write_expect_mtime_ms_guards_overwrite_backup_and_deleted_file() {
        let root = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let svc = make_service(root.path());
        let file = root.path().join("note.md");
        let backup = root.path().join("note.md~");

        // Writing a missing file with expect_mtime_ms returns ESTALE and does not create it.
        let missing_err = svc
            .write(&file, b"should not exist", false, Some(&backup), Some(1234))
            .err();
        assert_eq!(missing_err.map(|e| e.errno), Some("ESTALE"));
        assert!(!file.exists());
        assert!(!backup.exists());

        // Writing without expect_mtime_ms still creates the file.
        let created = svc
            .write(&file, b"v1", false, None, None)
            .unwrap_or_else(|e| panic!("create: {e}"));

        // Mismatched mtime returns ESTALE without changing the file or creating a backup.
        let stale_err = svc
            .write(
                &file,
                b"stale",
                false,
                Some(&backup),
                Some(created.mtime_ms - 1),
            )
            .err();
        assert_eq!(stale_err.map(|e| e.errno), Some("ESTALE"));
        assert_eq!(std::fs::read(&file).ok().as_deref(), Some(b"v1".as_slice()));
        assert!(!backup.exists());

        // Matching mtime succeeds and creates the backup.
        let updated = svc
            .write(&file, b"v2", false, Some(&backup), Some(created.mtime_ms))
            .unwrap_or_else(|e| panic!("update: {e}"));
        assert_eq!(std::fs::read(&file).ok().as_deref(), Some(b"v2".as_slice()));
        assert_eq!(std::fs::read(&backup).ok().as_deref(), Some(b"v1".as_slice()));

        // Deleting the file after stat causes ESTALE instead of recreating it.
        std::fs::remove_file(&file).unwrap_or_else(|e| panic!("remove: {e}"));
        let deleted_err = svc
            .write(&file, b"zombie", false, None, Some(updated.mtime_ms))
            .err();
        assert_eq!(deleted_err.map(|e| e.errno), Some("ESTALE"));
        assert!(!file.exists());
    }

    #[test]
    fn read_returns_at_most_one_chunk_of_a_file_above_16_mib() {
        let root = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let len = MAX_READ_BYTES + 1024;
        let svc = service_with_limit(root.path(), 1024);
        let file = root.path().join("big.bin");
        std::fs::write(&file, vec![b'x'; len]).unwrap_or_else(|e| panic!("write: {e}"));

        for length in [None, Some(len)] {
            let data = svc
                .read(&file, 0, length)
                .unwrap_or_else(|e| panic!("read: {e}"));
            assert_eq!(data.len(), MAX_READ_BYTES);
        }
        let tail = svc
            .read(&file, u64::try_from(MAX_READ_BYTES).unwrap_or(0), None)
            .unwrap_or_else(|e| panic!("read tail: {e}"));
        assert_eq!(tail.len(), 1024);
    }

    #[test]
    fn append_preserves_existing_bytes_and_enforces_limits_and_permissions() {
        let root = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let svc = service_with_limit(root.path(), 16);
        let file = root.path().join("log.txt");

        svc.append(&file, b"one\n", false)
            .unwrap_or_else(|e| panic!("append create: {e}"));

        svc.append(&file, b"", false)
            .unwrap_or_else(|e| panic!("append empty: {e}"));

        let mut ext = OpenOptions::new()
            .append(true)
            .open(&file)
            .unwrap_or_else(|e| panic!("open ext: {e}"));
        ext.write_all(b"host\n")
            .unwrap_or_else(|e| panic!("ext write: {e}"));
        drop(ext);

        svc.append(&file, b"two\n", false)
            .unwrap_or_else(|e| panic!("append two: {e}"));
        assert_eq!(
            std::fs::read(&file).ok().as_deref(),
            Some(b"one\nhost\ntwo\n".as_slice())
        );

        let efbig = svc
            .append(&file, &[b'z'; 17], false)
            .err()
            .unwrap_or_else(|| panic!("expected EFBIG"));
        assert_eq!(efbig.errno, "EFBIG");
        assert_eq!(
            std::fs::read(&file).ok().as_deref(),
            Some(b"one\nhost\ntwo\n".as_slice())
        );

        let sub = root.path().join("dir");
        std::fs::create_dir(&sub).unwrap_or_else(|e| panic!("mkdir: {e}"));
        let eisdir = svc
            .append(&sub, b"x", false)
            .err()
            .unwrap_or_else(|| panic!("expected EISDIR"));
        assert_eq!(eisdir.errno, "EISDIR");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let ro = root.path().join("ro.txt");
            std::fs::write(&ro, b"seed").unwrap_or_else(|e| panic!("write ro: {e}"));
            std::fs::set_permissions(&ro, std::fs::Permissions::from_mode(0o444))
                .unwrap_or_else(|e| panic!("chmod 444: {e}"));

            let eacces = svc
                .append(&ro, b"+more", false)
                .err()
                .unwrap_or_else(|| panic!("expected EACCES"));
            assert_eq!(eacces.errno, "EACCES");

            svc.append(&ro, b"+more", true)
                .unwrap_or_else(|e| panic!("append allow_readonly_created: {e}"));
            assert_eq!(
                std::fs::metadata(&ro)
                    .unwrap_or_else(|e| panic!("meta: {e}"))
                    .permissions()
                    .mode()
                    & 0o777,
                0o444
            );
            assert_eq!(
                std::fs::read(&ro).ok().as_deref(),
                Some(b"seed+more".as_slice())
            );
            std::fs::set_permissions(&ro, std::fs::Permissions::from_mode(0o644))
                .unwrap_or_else(|e| panic!("restore 644: {e}"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn readdir_returns_full_stat_and_bounded_symlink_metadata() {
        use std::os::unix::fs::symlink;

        let root = TempDir::new().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let outside = TempDir::new().unwrap_or_else(|e| panic!("outside tempdir: {e}"));
        let outside_file = outside.path().join("secret.txt");
        std::fs::write(&outside_file, b"secret-content").unwrap_or_else(|e| panic!("write: {e}"));

        let svc = make_service(root.path());
        let canon = std::fs::canonicalize(root.path()).unwrap_or_else(|e| panic!("canon: {e}"));
        let dir = canon.join("dir");
        let subdir = dir.join("subdir");
        std::fs::create_dir_all(&subdir).unwrap_or_else(|e| panic!("mkdir: {e}"));

        let file = dir.join("file.txt");
        std::fs::write(&file, b"hello world").unwrap_or_else(|e| panic!("write file: {e}"));

        symlink("file.txt", dir.join("link_ok")).unwrap_or_else(|e| panic!("symlink ok: {e}"));
        symlink("missing.txt", dir.join("link_dangling"))
            .unwrap_or_else(|e| panic!("symlink dangling: {e}"));
        symlink("link_loop_b", dir.join("link_loop_a"))
            .unwrap_or_else(|e| panic!("symlink loop a: {e}"));
        symlink("link_loop_a", dir.join("link_loop_b"))
            .unwrap_or_else(|e| panic!("symlink loop b: {e}"));
        symlink(&outside_file, dir.join("link_escape"))
            .unwrap_or_else(|e| panic!("symlink escape: {e}"));

        let entries = svc
            .readdir(&dir)
            .unwrap_or_else(|e| panic!("readdir: {e}"));
        let find = |name: &str| {
            entries
                .iter()
                .find(|e| e.name == name)
                .unwrap_or_else(|| panic!("missing {name}"))
        };

        let file_entry = find("file.txt");
        let expected_file_stat = svc.stat(&file, false).unwrap_or_else(|e| panic!("stat: {e}"));
        assert_eq!(file_entry.stat.as_ref(), Some(&expected_file_stat));
        assert_eq!(file_entry.link_target, None);
        assert_eq!(file_entry.target_stat, None);

        let dir_entry = find("subdir");
        let expected_dir_stat = svc.stat(&subdir, false).unwrap_or_else(|e| panic!("stat: {e}"));
        assert_eq!(dir_entry.stat.as_ref(), Some(&expected_dir_stat));
        assert_eq!(dir_entry.link_target, None);
        assert_eq!(dir_entry.target_stat, None);

        let ok_entry = find("link_ok");
        assert!(ok_entry.stat.is_some());
        assert_eq!(ok_entry.link_target.as_deref(), Some("file.txt"));
        assert_eq!(ok_entry.target_stat.as_ref(), Some(&expected_file_stat));

        let dangling_entry = find("link_dangling");
        assert!(dangling_entry.stat.is_some());
        assert_eq!(dangling_entry.link_target.as_deref(), Some("missing.txt"));
        assert_eq!(dangling_entry.target_stat, None);

        let loop_entry = find("link_loop_a");
        assert!(loop_entry.stat.is_some());
        assert_eq!(loop_entry.link_target.as_deref(), Some("link_loop_b"));
        assert_eq!(loop_entry.target_stat, None);

        let escape_entry = find("link_escape");
        assert!(escape_entry.stat.is_some());
        assert_eq!(
            escape_entry.link_target.as_deref(),
            Some(outside_file.to_string_lossy().as_ref())
        );
        assert_eq!(escape_entry.target_stat, None);

        let prefetched = svc.prefetch(&[dir.to_string_lossy().into_owned()]);
        let prefetched_entries = prefetched
            .dirs
            .get(dir.to_string_lossy().as_ref())
            .unwrap_or_else(|| panic!("missing prefetched dir"));
        for entry in prefetched_entries {
            assert_eq!(entry.stat, None);
            assert_eq!(entry.link_target, None);
            assert_eq!(entry.target_stat, None);
        }
    }
}
