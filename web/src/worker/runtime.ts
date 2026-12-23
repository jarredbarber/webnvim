/** Prepares the in-memory part of Neovim's filesystem. */
import type { EmscriptenModule, FsAttr } from './emscripten';
import { HOSTFS_ERRNO } from './errno';

export const WEBNVIM_RTP_DIR = '/webnvim/rtp';
// Guest scratch is under `/webnvim`, so that `/tmp` is free for the host.
export const MEMFS_CACHE_HOME = '/webnvim/cache';
export const MEMFS_SWAP_DIR = '/webnvim/swap';
export const MEMFS_TMP_DIR = '/webnvim/tmp';

/** Entries of `/` that stay in memory when the host is mounted. */
export const GUEST_ROOT_NAMES = new Set(['dev', 'proc', 'runtime', 'webnvim']);

function sanitizeAttr(attr: FsAttr): FsAttr {
  attr.dev = attr.dev ?? 1;
  attr.ino = attr.ino ?? 1;
  attr.mode = attr.mode ?? 0o666;
  attr.nlink = attr.nlink ?? 1;
  attr.uid = attr.uid ?? 0;
  attr.gid = attr.gid ?? 0;
  attr.rdev = attr.rdev ?? 0;
  attr.size = typeof attr.size === 'number' && !Number.isNaN(attr.size) ? attr.size : 0;
  attr.blksize = attr.blksize ?? 4096;
  attr.blocks = attr.blocks ?? 0;
  const validDate = (d: unknown): d is Date => d instanceof Date && !Number.isNaN(d.getTime());
  attr.atime = validDate(attr.atime) ? attr.atime : new Date(0);
  attr.mtime = validDate(attr.mtime) ? attr.mtime : new Date(0);
  attr.ctime = validDate(attr.ctime) ? attr.ctime : new Date(0);
  return attr;
}

function isStdinLike(path: unknown): boolean {
  const p = (path || '') as string;
  return p.startsWith('pipe[') || p.includes('my_stdin') || p === '/dev/stdin';
}

export function patchFsStat(m: EmscriptenModule): void {
  const fs = m.FS as unknown as Record<string, ((...args: unknown[]) => FsAttr) | undefined>;
  (['fstat', 'stat', 'lstat'] as const).forEach((name) => {
    const current = fs[name];
    if (typeof current !== 'function') return;
    const orig = current.bind(m.FS);
    fs[name] = function (...args) {
      const attr = orig(...args);
      const path = name === 'fstat' ? m.FS.streams[args[0] as number]?.path : args[0];
      if (isStdinLike(path)) {
        attr.mode = 0o010666;
      }
      return sanitizeAttr(attr);
    };
  });
}

export function ensureRuntimeDirsAndParserStubs(m: EmscriptenModule, extraDirs: string[]): void {
  [
    ...extraDirs,
    MEMFS_CACHE_HOME,
    `${MEMFS_CACHE_HOME}/nvim`,
    MEMFS_SWAP_DIR,
    MEMFS_TMP_DIR,
    '/runtime/parser',
    WEBNVIM_RTP_DIR,
  ].forEach((dir) => {
    try {
      m.FS.mkdirTree(dir);
    } catch {
      // Ignore if directory already exists
    }
  });
  ['lua', 'c', 'vim', 'vimdoc', 'query', 'markdown', 'markdown_inline'].forEach((lang) => {
    const path = `/runtime/parser/${lang}.so`;
    try {
      m.FS.writeFile(path, '');
    } catch {
      // Ignore if already present
    }
  });
}

export function installWebnvimRtp(m: EmscriptenModule, rtpFiles: unknown): boolean {
  if (!rtpFiles || typeof rtpFiles !== 'object') {
    return false;
  }
  let wroteAny = false;
  for (const [rawRel, content] of Object.entries(rtpFiles)) {
    if (typeof content !== 'string') continue;
    const rel = String(rawRel).replace(/^\/+/, '');
    if (!rel || rel.includes('..')) continue;
    const target = `${WEBNVIM_RTP_DIR}/${rel}`;
    const slash = target.lastIndexOf('/');
    const parent = slash > 0 ? target.slice(0, slash) : WEBNVIM_RTP_DIR;
    try {
      m.FS.mkdirTree(parent);
      m.FS.writeFile(target, content);
      wroteAny = true;
    } catch {
      // Ignore individual file write failure
    }
  }
  return wroteAny;
}

/**
 * Makes writes to the memory-only directories fail, except in Neovim's scratch directories.
 * Such a write never reaches the host. These checks get resolved nodes, so a host symlink into
 * such a directory fails too. Not a `chmod`: `:w!` makes a read-only file writable.
 */
export function refuseGuestWrites(m: EmscriptenModule): void {
  const scratch = [MEMFS_CACHE_HOME, MEMFS_SWAP_DIR, MEMFS_TMP_DIR];
  const isGuestOnly = (path: string): boolean =>
    GUEST_ROOT_NAMES.has(path.split('/')[1]) &&
    !scratch.some((dir) => path.startsWith(`${dir}/`));

  const mayCreate = m.FS.mayCreate.bind(m.FS);
  m.FS.mayCreate = (dir, name) =>
    mayCreate(dir, name) ||
    (isGuestOnly(`${m.FS.getPath(dir)}/${name}`) ? HOSTFS_ERRNO.EROFS : 0);

  const mayOpen = m.FS.mayOpen.bind(m.FS);
  m.FS.mayOpen = (node, flags) => {
    const errno = mayOpen(node, flags);
    // Access mode or O_TRUNC. A device such as `/dev/null` keeps nothing.
    const writes = (flags & (3 | 512)) !== 0;
    if (errno || !writes || m.FS.isChrdev(node.mode)) return errno;
    return isGuestOnly(m.FS.getPath(node)) ? HOSTFS_ERRNO.EROFS : 0;
  };
}
