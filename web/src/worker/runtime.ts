/** Prepares the in-memory part of Neovim's filesystem. */
import type { EmscriptenModule, FsAttr } from './emscripten';

export const WEBNVIM_RTP_DIR = '/webnvim/rtp';
// Guest scratch is under `/webnvim`, so that `/tmp` is free for the host.
export const MEMFS_CACHE_HOME = '/webnvim/cache';
export const MEMFS_SWAP_DIR = '/webnvim/swap';
export const MEMFS_TMP_DIR = '/webnvim/tmp';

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
