/** The Emscripten filesystem for host paths: its node and stream operations. */
import type { EmscriptenModule, FsAttr, FsNode, FsStream } from './emscripten';
import { HOSTFS_ERRNO } from './errno';
import {
  HostFsCache,
  isLinkMode,
  joinChild,
  namedEntries,
  parentDirOf,
  type HostDirEntry,
  type HostStat,
  type PrefetchData,
} from './hostFsCache';
import { HostFsClient } from './hostFsClient';

// Lua clears HOSTFS caches with `uv.fs_lstat(HOSTFS_CLEAR_MARKER .. suffix)`. The suffix is empty
// (clear everything) or the absolute path to clear.
const HOSTFS_CLEAR_MARKER = '/.webnvim-clear';

// The 'backupext' that the worker gives Neovim. A backup with this suffix stays in memory until
// the file beside it is written, and the daemon makes the host copy in that same request.
// Neovim cuts a long base name to NAME_MAX - 5 bytes, so the suffix must have at most 5 bytes.
export const HOSTFS_BACKUP_SUFFIX = '.wnv~';

const READ_AHEAD_BYTES = 1024 * 1024;
// The daemon returns at most this many bytes per read.
const LOAD_CHUNK_BYTES = 16 * 1024 * 1024;

interface HostNode extends FsNode {
  parent: HostNode;
  _hostChildren?: Map<string, HostNode>;
  _backup?: MemoryBackup;
}

/** A backup that Neovim made, and that is not yet, or only through the daemon, on the host. */
interface MemoryBackup {
  bytes: Uint8Array;
  mode: number;
  mtime: Date;
  /** A write asked the daemon for the host copy. It asks only once. */
  sent: boolean;
  /** The host file that the daemon confirmed. Only that one may be removed or renamed. */
  hostPath?: string;
}

/** The operations of the root node of MEMFS, which `overlayRoot` falls back to. */
interface RootOps {
  getattr(node: FsNode): unknown;
  setattr(node: FsNode, attr: FsAttr): void;
  readdir(node: FsNode): string[];
  unlink(parent: FsNode, name: string): void;
  rmdir(parent: FsNode, name: string): void;
  rename(oldNode: FsNode, newDir: FsNode, newName: string): void;
}

interface ReadWindow {
  start: number;
  bytes: Uint8Array;
  atEof: boolean;
  gen: number;
}

interface HostStream extends FsStream {
  node: HostNode;
  _hostCreated: boolean;
  _hostAppend: boolean;
  _hostLoaded: boolean;
  _hostWriteBuf: Uint8Array | null;
  _hostWriteLen: number;
  _hostDirty: boolean;
  /** Set when a flush failed. Later `fsync` and `close` report it and do not send again. */
  _hostFlushError: unknown;
  /** Writes into an existing file without truncating it, as `uv_fs_copyfile` does. */
  _hostCopyTarget: boolean;
  _hostReadWindow: ReadWindow | null;
}

/** A stream that holds the whole file. */
type LoadedStream = HostStream & { _hostWriteBuf: Uint8Array };

// An inode for a node that the host gave none. It is above the small host inodes and below the
// large ones that the daemon maps to bit 52. An equal real inode makes `uv_fs_copyfile` report
// success without a copy.
const syntheticIno = (node: FsNode): number => 2 ** 51 + node.id;

function errnoOf(err: unknown): number | undefined {
  return (err as { errno?: number } | null | undefined)?.errno;
}

function toMs(val: unknown): number | undefined {
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'number' && Number.isFinite(val)) return Math.trunc(val);
  return undefined;
}

export interface HostFsOptions {
  /** Directories containing plugins (excluded from command-exit revalidation unless referenced). */
  pluginDirs?: readonly string[];
  /** Drains unread frames on the proc ring so arrived revalidation replies apply before reads. */
  pollRing?: () => void;
  /** Runs a full revalidation and blocks until its reply is applied (for `/.webnvim-clear`). */
  revalidateSync?: () => void;
}

export function createHostFs(m: EmscriptenModule, options: HostFsOptions = {}) {
  let deferOpenTruncate = false;
  let inFsOpen = false;
  let pendingOpenTruncNode: HostNode | null = null;
  let pendingCreatedNode: HostNode | null = null;
  // `uv_fs_copyfile` unlinks its destination when a step fails. Neovim copies its backup over the
  // target to restore it, so that unlink would delete the target.
  let keepNode: HostNode | null = null;
  // An open that creates and does not truncate, as `uv_fs_copyfile` does.
  let inCopyCreate = false;
  const backups = new Set<HostNode>();
  // Backup paths that the host reported as free and creatable.
  const freeBackups = new Set<string>();
  // The last file opened for reading only: the source, when `uv_fs_copyfile` opens its destination.
  let lastReadNode: HostNode | null = null;

  const client = new HostFsClient((errno) => new m.FS.ErrnoError(errno));
  const cache = new HostFsCache(options.pluginDirs);
  const mountedRoots = new Set<HostNode>();

  function pollPending(): void {
    options.pollRing?.();
  }

  function findMountedNode(path: string): HostNode | null {
    if (path === '/') return m.FS.root as HostNode;
    const parts = path.split('/').filter(Boolean);
    if (parts.length === 0) return null;
    let cur: HostNode | undefined;
    let startIdx = 0;
    for (const root of mountedRoots) {
      if (m.FS.getPath(root) === `/${parts[0]}`) {
        cur = root;
        startIdx = 1;
        break;
      }
    }
    if (!cur) {
      const root = m.FS.root as HostNode;
      if (mountedRoots.has(root)) {
        cur = root;
        startIdx = 0;
      } else {
        return null;
      }
    }
    for (let i = startIdx; i < parts.length; i += 1) {
      cur = cur._hostChildren?.get(parts[i]);
      if (!cur) return null;
    }
    return cur;
  }

  /** Performs the same backup and node-tree cleanup as `clearAll`, scoped to `affectedPaths`. */
  function applyRevalidateCleanup(affectedPaths: readonly string[]): void {
    if (affectedPaths.length === 0) return;
    if (freeBackups.size > 0) {
      for (const path of affectedPaths) {
        freeBackups.delete(path);
        freeBackups.delete(path + HOSTFS_BACKUP_SUFFIX);
        for (const bp of Array.from(freeBackups)) {
          if (parentDirOf(bp) === path) freeBackups.delete(bp);
        }
      }
    }
    const keepNodes = collectOpenNodeAncestors();
    for (const path of affectedPaths) {
      const node = findMountedNode(path);
      if (!node) continue;
      if (mountedRoots.has(node)) {
        for (const child of Array.from(node._hostChildren?.values() ?? [])) {
          pruneHostNode(child, keepNodes);
        }
      } else {
        pruneHostNode(node, keepNodes);
      }
    }
  }

  function collectOpenNodeAncestors(): Set<HostNode> {
    const keep = new Set<HostNode>();
    const streams = m.FS && Array.isArray(m.FS.streams) ? m.FS.streams : [];
    for (let i = 0; i < streams.length; i += 1) {
      let cur = streams[i]?.node as HostNode | undefined;
      while (cur && !keep.has(cur)) {
        keep.add(cur);
        if (cur.parent === cur) break;
        cur = cur.parent;
      }
    }
    return keep;
  }

  function pruneHostNode(node: HostNode, keepNodes: Set<HostNode>): void {
    for (const child of Array.from(node._hostChildren?.values() ?? [])) {
      pruneHostNode(child, keepNodes);
    }
    if (!keepNodes.has(node)) {
      destroyHostNode(node);
    }
  }

  function clearAll(): void {
    options.revalidateSync?.();
  }

  function lookupDir(dir: string, budget: { steps: number }): HostNode | null {
    const lookup = () => m.FS.lookupPath(dir, { follow: true }).node as HostNode;
    try {
      return lookup();
    } catch {
      if (dir === '/') return null;
    }
    // A cached ENOENT for an ancestor hides everything below it, so clear from the top down.
    clearPath(dir, budget);
    try {
      return lookup();
    } catch {
      return null;
    }
  }

  // Clears `path` and, when it is a symlink, every hop to its final target.
  // `budget` is shared with the recursion through lookupDir, so symlink loops end.
  function clearPath(path: string, budget = { steps: 40 }): void {
    let next: string | undefined = path;
    while (next !== undefined && budget.steps > 0) {
      budget.steps -= 1;
      const current: string = next.replace(/\/+$/, '');
      if (current === '') return;
      const parent = lookupDir(parentDirOf(current), budget);
      if (!parent) return;
      const name = current.slice(current.lastIndexOf('/') + 1);
      const canonical = childPath(parent, name);
      const target = cache.link(canonical);
      cache.drop(canonical);
      const node = parent._hostChildren?.get(name);
      if (node) {
        pruneHostNode(node, collectOpenNodeAncestors());
      }
      next = target === undefined || target.startsWith('/') ? target : childPath(parent, target);
    }
  }

  function wrapLstatForClearMarker(): void {
    const origLstat = m.FS.lstat.bind(m.FS);
    m.FS.lstat = function (path) {
      if (typeof path !== 'string' || !path.startsWith(HOSTFS_CLEAR_MARKER)) {
        return origLstat(path);
      }
      const suffix = path.slice(HOSTFS_CLEAR_MARKER.length);
      if (suffix.startsWith('/')) {
        clearPath(suffix);
      } else {
        clearAll();
      }
      throw new m.FS.ErrnoError(HOSTFS_ERRNO.ENOENT);
    };
  }

  function getCachedStat(path: string, follow: boolean): HostStat {
    pollPending();
    const cached = cache.stat(path, follow);
    if (cached) {
      if (cached.ok) {
        return cached.stat;
      }
      throw new m.FS.ErrnoError(cached.errno);
    }
    try {
      const stat = client.stat(
        path,
        follow,
        HOSTFS_BACKUP_SUFFIX,
        (siblings) => cache.seedListing(parentDirOf(path), siblings),
        // Neovim asks for the backup of a file right after it reads the stat of the file.
        (state) => {
          const backup = path + HOSTFS_BACKUP_SUFFIX;
          if (state === 'free') freeBackups.add(backup);
          else freeBackups.delete(backup);
          if (state !== 'present') {
            cache.putStatError(backup, false, HOSTFS_ERRNO.ENOENT);
          } else if (cache.stat(backup, false)?.ok === false) {
            cache.drop(backup);
          }
        },
      );
      cache.putStat(path, follow, stat);
      return stat;
    } catch (err) {
      const errno = errnoOf(err);
      if (errno !== undefined) cache.putStatError(path, follow, errno);
      throw err;
    }
  }

  function syncReaddirChildren(node: HostNode, entries: HostDirEntry[]): void {
    const seen = new Set<string>();
    if (!node._hostChildren) {
      node._hostChildren = new Map();
    }
    for (const entry of entries) {
      if (!entry || typeof entry.name !== 'string') continue;
      seen.add(entry.name);
      const existing = node._hostChildren.get(entry.name);
      if (existing) {
        if ((existing.mode & 0o170000) !== (entry.mode & 0o170000)) {
          destroyHostNode(existing);
          createHostNode(node, entry.name, entry.mode, entry.rdev || 0);
        } else {
          existing.mode = entry.mode;
          existing.rdev = entry.rdev || 0;
        }
      } else {
        createHostNode(node, entry.name, entry.mode, entry.rdev || 0);
      }
    }
    for (const [childName, childNode] of node._hostChildren.entries()) {
      if (!seen.has(childName)) {
        destroyHostNode(childNode);
      }
    }
  }

  function childPath(parent: HostNode, name: string): string {
    return joinChild(m.FS.getPath(parent), name);
  }

  function createHostNode(
    parent: HostNode | null,
    name: string,
    mode: number,
    rdev?: number,
  ): HostNode {
    const node = m.FS.createNode(parent, name, mode, rdev || 0) as HostNode;
    node.node_ops = HOSTFS.node_ops;
    node.stream_ops = HOSTFS.stream_ops;
    if (m.FS.isDir(mode)) {
      node._hostChildren = new Map();
    }
    if (parent) {
      // `getattr` can turn a file node into a directory, which then has no map yet. `rename`
      // reads the map, so every node must be in it.
      (parent._hostChildren ??= new Map()).set(name, node);
    }
    return node;
  }

  function destroyHostNode(node: HostNode): void {
    backups.delete(node);
    if (node.parent && node.parent._hostChildren && node.parent._hostChildren.get(node.name) === node) {
      node.parent._hostChildren.delete(node.name);
    }
    m.FS.destroyNode(node);
  }

  // A flush sends the whole file, so the load must read the current bytes and must not take its
  // length from a cached stat.
  function ensureHostStreamLoaded(stream: HostStream): asserts stream is LoadedStream {
    if (stream._hostLoaded) {
      return;
    }
    const path = m.FS.getPath(stream.node);
    const chunks: Uint8Array[] = [];
    let size = 0;
    let chunk: Uint8Array;
    do {
      chunk = client.read(path, size, LOAD_CHUNK_BYTES);
      chunks.push(chunk);
      size += chunk.length;
    } while (chunk.length === LOAD_CHUNK_BYTES);
    if (chunks.length === 1) {
      stream._hostWriteBuf = chunk;
    } else {
      stream._hostWriteBuf = new Uint8Array(size);
      let offset = 0;
      for (const part of chunks) {
        stream._hostWriteBuf.set(part, offset);
        offset += part.length;
      }
    }
    stream._hostWriteLen = size;
    stream._hostReadWindow = null;
    stream._hostLoaded = true;
  }

  // The daemon refuses to read a file over its size limit. The open must fail then, so that Neovim
  // does not take the file for an empty one.
  function preloadHostStream(stream: HostStream): void {
    pollPending();
    const path = m.FS.getPath(stream.node);
    if (cache.bytes(path) !== undefined) return;
    try {
      stream._hostReadWindow = readHostWindow(path, 0, READ_AHEAD_BYTES);
    } catch (err) {
      // `FS.open` keeps the descriptor of a stream whose `open` threw.
      m.FS.closeStream(stream.fd);
      throw err;
    }
  }

  function readHostWindow(path: string, start: number, wanted: number): ReadWindow {
    const bytes = client.read(path, start, wanted);
    const atEof = bytes.length > 0 && bytes.length < wanted;
    return { start, bytes, atEof, gen: cache.generation };
  }

  function resizeHostStreamBuf(stream: HostStream, newSize: number): void {
    ensureHostStreamLoaded(stream);
    const targetSize = Math.max(0, Math.trunc(newSize));
    if (targetSize <= stream._hostWriteBuf.length) {
      if (targetSize < stream._hostWriteLen) {
        stream._hostWriteBuf.fill(0, targetSize, stream._hostWriteLen);
      }
      stream._hostWriteLen = targetSize;
    } else {
      const next = new Uint8Array(targetSize);
      if (stream._hostWriteLen > 0) {
        next.set(stream._hostWriteBuf.subarray(0, stream._hostWriteLen), 0);
      }
      stream._hostWriteBuf = next;
      stream._hostWriteLen = targetSize;
    }
    stream._hostDirty = true;
  }

  function applyWriteMtime(stream: HostStream, mtimeMs: number | undefined): void {
    if (mtimeMs !== undefined) {
      stream.node.mtime = new Date(mtimeMs);
    }
  }

  function flushHostWriteStream(stream: HostStream): void {
    const held = stream.node._backup;
    if (held) {
      held.bytes = stream._hostWriteBuf!.slice(0, stream._hostWriteLen);
      stream._hostDirty = false;
      return;
    }
    const path = m.FS.getPath(stream.node);
    const payload = stream._hostWriteBuf
      ? stream._hostWriteBuf.slice(0, stream._hostWriteLen)
      : new Uint8Array(0);
    // The caller sees a failure, so a later retry would change the host file behind its back.
    stream._hostDirty = false;
    stream._hostFlushError = undefined;
    const due = takeBackup(stream.node);
    const backup = due && m.FS.getPath(due);
    try {
      const options = { created: stream._hostCreated, backup };
      const { mtimeMs, backupName } = client.write(path, payload, options);
      if (due && backupName !== undefined) {
        due._backup!.hostPath = joinChild(parentDirOf(backup!), backupName);
        cache.drop(due._backup!.hostPath);
      }
      applyWriteMtime(stream, mtimeMs);
    } catch (err) {
      stream._hostFlushError = err;
      throw err;
    } finally {
      // After a failure the host state is unknown.
      cache.drop(path);
      if (backup !== undefined) cache.drop(backup);
    }
  }

  /** Whether `file` is the path of `node`, possibly through symlinks. */
  function isPathOf(file: string, node: HostNode | null): boolean {
    try {
      return m.FS.lookupPath(file, { follow: true }).node === node;
    } catch {
      return false;
    }
  }

  const backedUpFile = (backup: string): string => backup.slice(0, -HOSTFS_BACKUP_SUFFIX.length);

  /** The held backup whose host copy the next write of `node` must make, once. */
  function takeBackup(node: HostNode): HostNode | undefined {
    for (const held of backups) {
      if (!held._backup!.sent && isPathOf(backedUpFile(m.FS.getPath(held)), node)) {
        held._backup!.sent = true;
        return held;
      }
    }
    return undefined;
  }

  /**
   * Whether the new file `name` is a backup to keep in memory. It must be free on the host, and it
   * must be a copy of the file beside it, so that the next write of that file makes the host copy.
   * Otherwise it is an ordinary host file.
   */
  function isMemoryBackup(parent: HostNode, name: string): boolean {
    const path = childPath(parent, name);
    return (
      inCopyCreate &&
      name.endsWith(HOSTFS_BACKUP_SUFFIX) &&
      freeBackups.has(path) &&
      isPathOf(backedUpFile(path), lastReadNode)
    );
  }

  function syncHostStream(stream: HostStream): void {
    if (stream._hostDirty) {
      flushHostWriteStream(stream);
    } else if (stream._hostFlushError !== undefined) {
      throw stream._hostFlushError;
    }
  }

  function guardCopyTarget(stream: HostStream, action: () => void): void {
    try {
      action();
    } catch (err) {
      if (stream._hostCopyTarget) keepNode = stream.node;
      throw err;
    }
  }

  // Emscripten and the daemon both refuse to truncate a 0444 file. The stream that created it may.
  function wrapTruncateForHostFs(): void {
    const origDoTruncate = m.FS.doTruncate.bind(m.FS);
    m.FS.doTruncate = function (stream, node, len) {
      const mode = node.mode;
      if (!(stream as HostStream | null | undefined)?._hostCreated || mode & 0o200) {
        return origDoTruncate(stream, node, len);
      }
      m.FS.chmod(node, mode | 0o200);
      try {
        return origDoTruncate(stream, node, len);
      } finally {
        m.FS.chmod(node, mode);
      }
    };
  }

  function forgetBackup(path: string): void {
    for (const held of backups) {
      if (isPathOf(path, held)) destroyHostNode(held);
    }
  }

  function wrapOpenForHostFs(): void {
    const origOpen = m.FS.open.bind(m.FS);
    const flagModes: Record<string, number> = {
      r: 0,
      'r+': 2,
      w: 512 | 64 | 1,
      'w+': 512 | 64 | 2,
      a: 1024 | 64 | 1,
      'a+': 1024 | 64 | 2,
    };
    m.FS.open = function (path, flags, mode) {
      const numFlags = typeof flags === 'string' ? flagModes[flags] : flags;
      const prevDefer = deferOpenTruncate;
      const prevInOpen = inFsOpen;
      const prevPendingTrunc = pendingOpenTruncNode;
      const prevPendingCreated = pendingCreatedNode;
      const prevCopyCreate = inCopyCreate;
      // O_CREAT without O_TRUNC or O_APPEND.
      inCopyCreate = typeof numFlags === 'number' && (numFlags & (64 | 512 | 1024)) === 64;
      // A write to a held backup is not Neovim's copy, so it goes to a host file.
      if (typeof path === 'string' && path.endsWith(HOSTFS_BACKUP_SUFFIX) && backups.size > 0) {
        if (typeof numFlags === 'number' && (numFlags & 3) !== 0) forgetBackup(path);
      }
      deferOpenTruncate =
        typeof numFlags === 'number' && (numFlags & 512) !== 0 && (numFlags & 1024) === 0;
      inFsOpen = true;
      pendingOpenTruncNode = null;
      pendingCreatedNode = null;
      try {
        return origOpen(path, flags, mode);
      } finally {
        deferOpenTruncate = prevDefer;
        inFsOpen = prevInOpen;
        pendingOpenTruncNode = prevPendingTrunc;
        pendingCreatedNode = prevPendingCreated;
        inCopyCreate = prevCopyCreate;
      }
    };
  }

  /** Asks the host for a directory listing, and caches it. */
  function fetchListing(path: string): HostDirEntry[] {
    const url = `/api/fs/readdir?path=${encodeURIComponent(path)}`;
    const entries = namedEntries(client.json<{ entries?: unknown }>('GET', url).entries);
    cache.seedListing(path, entries);
    return entries;
  }

  const HOSTFS = {
    /** The host entries of `/`. The cache keeps their stats, so the mounts send no request. */
    listRoot: (): HostDirEntry[] => fetchListing('/'),
    mount(mount: { mountpoint: string }): HostNode {
      const rootPath = mount.mountpoint;
      const stat = getCachedStat(rootPath, true);
      const rootNode = createHostNode(null, '/', stat.mode, stat.rdev || 0);
      mountedRoots.add(rootNode);
      return rootNode;
    },
    node_ops: {
      getattr(node: HostNode) {
        const held = node._backup;
        if (held) {
          return {
            dev: 1,
            ino: syntheticIno(node),
            mode: held.mode,
            nlink: 1,
            uid: 0,
            gid: 0,
            rdev: 0,
            size: held.bytes.length,
            blksize: 4096,
            blocks: Math.ceil(held.bytes.length / 512),
            atime: held.mtime,
            mtime: held.mtime,
            ctime: held.mtime,
          };
        }
        const path = m.FS.getPath(node);
        const follow = !m.FS.isLink(node.mode);
        let stat: HostStat;
        try {
          stat = getCachedStat(path, follow);
        } catch (err) {
          const errno = errnoOf(err);
          if (
            (errno === HOSTFS_ERRNO.ENOENT || errno === HOSTFS_ERRNO.ENOTDIR) &&
            node.parent &&
            node.parent !== node
          ) {
            destroyHostNode(node);
          }
          throw err;
        }
        node.mode = stat.mode;
        node.rdev = stat.rdev || 0;
        return {
          dev: 1,
          ino: stat.ino || syntheticIno(node),
          mode: stat.mode,
          nlink: stat.nlink || 1,
          uid: 0,
          gid: 0,
          rdev: stat.rdev || 0,
          size: stat.size ?? 0,
          blksize: stat.blksize || 4096,
          blocks: stat.blocks || 0,
          atime: new Date(stat.atime_ms ?? 0),
          mtime: new Date(stat.mtime_ms ?? 0),
          ctime: new Date(stat.ctime_ms ?? 0),
        };
      },
      setattr(node: HostNode, attr: FsAttr): void {
        if (
          deferOpenTruncate &&
          attr.size === 0 &&
          attr.mode == null &&
          attr.atime == null &&
          attr.mtime == null
        ) {
          pendingOpenTruncNode = node;
          return;
        }
        const held = node._backup;
        if (held) {
          if (attr.mode != null) held.mode = (held.mode & ~0o7777) | (attr.mode & 0o7777);
          if (attr.mtime != null) held.mtime = new Date(toMs(attr.mtime) ?? Date.now());
          if (attr.size !== undefined) {
            const bytes = new Uint8Array(attr.size);
            bytes.set(held.bytes.subarray(0, attr.size));
            held.bytes = bytes;
          }
          return;
        }
        const path = m.FS.getPath(node);
        const wasLink = m.FS.isLink(node.mode);
        let mutated = false;
        let lastStat: HostStat | null = null;
        let lastFollow = true;
        let succeeded = false;
        try {
          if (attr.mode != null) {
            const follow = !attr.dontFollow;
            const stat = client.json<HostStat>('POST', '/api/fs/chmod', {
              path,
              mode: attr.mode & 0o7777,
              follow,
            });
            node.mode = stat.mode;
            mutated = true;
            lastStat = stat;
            lastFollow = follow;
          }
          if (attr.size !== undefined) {
            lastStat = client.json<HostStat>('POST', '/api/fs/truncate', { path, size: attr.size });
            lastFollow = true;
            mutated = true;
          }
          if (attr.atime != null || attr.mtime != null) {
            const atimeMs = toMs(attr.atime);
            const mtimeMs = toMs(attr.mtime);
            if (atimeMs !== undefined || mtimeMs !== undefined) {
              lastStat = client.json<HostStat>('POST', '/api/fs/utime', {
                path,
                atime_ms: atimeMs ?? null,
                mtime_ms: mtimeMs ?? null,
              });
              lastFollow = true;
              mutated = true;
            }
          }
          succeeded = true;
        } finally {
          if (mutated) {
            cache.drop(path);
            if (succeeded && lastStat && typeof lastStat === 'object') {
              cache.putStat(path, lastFollow, lastStat, !wasLink && !isLinkMode(lastStat.mode));
            }
          }
        }
      },
      lookup(parent: HostNode, name: string): HostNode {
        const path = childPath(parent, name);
        const stat = getCachedStat(path, false);
        return createHostNode(parent, name, stat.mode, stat.rdev || 0);
      },
      mknod(parent: HostNode, name: string, mode: number): HostNode {
        const path = childPath(parent, name);
        const isDir = m.FS.isDir(mode);
        if (!isDir && !m.FS.isFile(mode)) {
          throw new m.FS.ErrnoError(HOSTFS_ERRNO.EINVAL);
        }
        if (!isDir && isMemoryBackup(parent, name)) {
          const node = createHostNode(parent, name, mode, 0);
          node._backup = { bytes: new Uint8Array(0), mode, mtime: new Date(), sent: false };
          backups.add(node);
          return node;
        }
        let stat: HostStat;
        try {
          stat = client.json<HostStat>('POST', isDir ? '/api/fs/mkdir' : '/api/fs/mknod', {
            path,
            mode: mode & 0o777,
          });
        } finally {
          // On EEXIST the host created the path after its ENOENT was cached.
          cache.drop(path);
        }
        cache.putStat(path, true, stat, true);
        const node = createHostNode(parent, name, stat.mode, stat.rdev || 0);
        if (!isDir && inFsOpen) {
          pendingCreatedNode = node;
        }
        return node;
      },
      rename(oldNode: HostNode, newDir: HostNode, newName: string): void {
        const held = oldNode._backup;
        if (held && held.hostPath === undefined) throw new m.FS.ErrnoError(HOSTFS_ERRNO.ENOENT);
        const oldPath = held?.hostPath ?? m.FS.getPath(oldNode);
        const newPath = childPath(newDir, newName);
        // Without a node, the destination is only believed to be absent. The host can have it.
        const noReplace = !newDir._hostChildren?.has(newName);
        try {
          client.json('POST', '/api/fs/rename', {
            old_path: oldPath,
            new_path: newPath,
            no_replace: noReplace,
          });
        } catch (err) {
          if (errnoOf(err) === HOSTFS_ERRNO.EEXIST) cache.drop(newPath);
          throw err;
        }
        // Only a backup that the host has can be renamed. It is a host file from here on.
        backups.delete(oldNode);
        delete oldNode._backup;
        cache.drop(oldPath, true);
        cache.drop(newPath, true);
        if (newDir._hostChildren && newDir._hostChildren.has(newName)) {
          const overwritten = newDir._hostChildren.get(newName);
          if (overwritten && overwritten !== oldNode) {
            destroyHostNode(overwritten);
          }
        }
        if (
          oldNode.parent &&
          oldNode.parent._hostChildren &&
          oldNode.parent._hostChildren.get(oldNode.name) === oldNode
        ) {
          oldNode.parent._hostChildren.delete(oldNode.name);
        }
        oldNode.name = newName;
        if (newDir._hostChildren) {
          newDir._hostChildren.set(newName, oldNode);
        }
      },
      unlink(parent: HostNode, name: string): void {
        const path = childPath(parent, name);
        // The copy can have opened the file through a symlink, so compare the final nodes.
        if (keepNode && isPathOf(path, keepNode)) {
          keepNode = null;
          throw new m.FS.ErrnoError(HOSTFS_ERRNO.EBUSY);
        }
        const node = parent._hostChildren?.get(name);
        const held = node?._backup;
        // A held backup that the daemon did not confirm only leaves memory.
        const hostPath = held ? held.hostPath : path;
        if (hostPath !== undefined) {
          try {
            client.json('DELETE', `/api/fs/unlink?path=${encodeURIComponent(hostPath)}`);
          } finally {
            // A failure also shows that the cache can be wrong.
            cache.drop(hostPath);
          }
        }
        if (node) backups.delete(node);
        parent._hostChildren?.delete(name);
      },
      rmdir(parent: HostNode, name: string): void {
        const path = childPath(parent, name);
        try {
          client.json('DELETE', `/api/fs/rmdir?path=${encodeURIComponent(path)}`);
        } finally {
          cache.drop(path, true);
        }
        if (parent._hostChildren) {
          parent._hostChildren.delete(name);
        }
      },
      readdir(node: HostNode): string[] {
        pollPending();
        const path = m.FS.getPath(node);
        const cached = cache.listing(path);
        if (cached) {
          syncReaddirChildren(node, cached.entries);
          return ['.', '..', ...cached.entries.map((e) => e.name)];
        }
        const entries = fetchListing(path);
        syncReaddirChildren(node, entries);
        return ['.', '..', ...entries.map((e) => e.name)];
      },
      symlink(parent: HostNode, newName: string, oldPath: string): HostNode {
        const linkPath = childPath(parent, newName);
        let stat: HostStat;
        try {
          stat = client.json<HostStat>('POST', '/api/fs/symlink', {
            target: oldPath,
            link_path: linkPath,
          });
        } finally {
          cache.drop(linkPath);
        }
        cache.putStat(linkPath, false, stat, false);
        cache.putLink(linkPath, oldPath);
        return createHostNode(parent, newName, stat.mode, stat.rdev || 0);
      },
      readlink(node: HostNode): string {
        if (!m.FS.isLink(node.mode)) {
          throw new m.FS.ErrnoError(HOSTFS_ERRNO.EINVAL);
        }
        pollPending();
        const path = m.FS.getPath(node);
        const cached = cache.link(path);
        if (cached !== undefined) {
          return cached;
        }
        const res = client.json<{ target: string }>(
          'GET',
          `/api/fs/readlink?path=${encodeURIComponent(path)}`,
        );
        cache.putLink(path, res.target);
        return res.target;
      },
    },
    stream_ops: {
      open(stream: HostStream): void {
        stream._hostCreated = pendingCreatedNode === stream.node;
        if (stream._hostCreated) {
          pendingCreatedNode = null;
        }
        const truncated = pendingOpenTruncNode === stream.node;
        if (truncated) {
          pendingOpenTruncNode = null;
        }
        stream._hostAppend = Boolean(stream.isAppend && stream.isWrite);
        // A file that this open created or truncated is empty, so there is nothing to load.
        const held = stream.node._backup;
        stream._hostLoaded = Boolean(held) || (!stream._hostAppend && (stream._hostCreated || truncated));
        stream._hostWriteBuf = stream._hostLoaded ? new Uint8Array(0) : null;
        stream._hostWriteLen = 0;
        if (held && !truncated) {
          stream._hostWriteBuf = held.bytes.slice();
          stream._hostWriteLen = held.bytes.length;
        }
        stream._hostDirty = !stream._hostAppend && truncated;
        if (!held && !stream.isWrite) lastReadNode = stream.node;
        stream._hostFlushError = undefined;
        stream._hostCopyTarget = Boolean(
          stream.isWrite && !stream._hostAppend && !truncated && !stream._hostCreated && !held,
        );
        // The unlink of a failed copy follows its close at once. A later one is a real delete.
        keepNode = null;
        stream._hostReadWindow = null;
        if (!held && !stream.isWrite && !truncated && m.FS.isFile(stream.node.mode)) {
          preloadHostStream(stream);
        }
      },
      read(
        stream: HostStream,
        buffer: Uint8Array,
        offset: number,
        length: number,
        position: number,
      ): number {
        if (length <= 0) return 0;
        if (stream._hostAppend && position === 0 && stream._hostReadWindow?.start === 0) {
          stream._hostReadWindow = null;
        }
        const copyFrom = (bytes: Uint8Array, start: number, end: number, done = 0) => {
          const size = Math.max(0, Math.min(end - start, length - done));
          buffer.set(bytes.subarray(start, start + size), offset + done);
          return size;
        };
        if (stream._hostLoaded) {
          return copyFrom(stream._hostWriteBuf!, position, stream._hostWriteLen);
        }
        pollPending();
        const path = m.FS.getPath(stream.node);
        const prefetchedBytes = stream._hostAppend ? undefined : cache.bytes(path);
        if (prefetchedBytes !== undefined) {
          return copyFrom(prefetchedBytes, position, prefetchedBytes.length);
        }
        let done = 0;
        // Callers take a short read as EOF, so continue across window borders.
        while (done < length) {
          const pos = position + done;
          let window = stream._hostReadWindow;
          if (window && window.gen !== cache.generation) window = null;
          const windowEnd = window ? window.start + window.bytes.length : 0;
          if (window?.atEof && pos === windowEnd) {
            // Report EOF once from the short read. The next read asks the daemon for appended bytes.
            if (done === 0) stream._hostReadWindow = null;
            break;
          }
          if (!window || pos < window.start || pos >= windowEnd) {
            const wanted = Math.min(Math.max(length - done, READ_AHEAD_BYTES), LOAD_CHUNK_BYTES);
            window = readHostWindow(path, pos, wanted);
            // An append stream must see host appends, so it always asks past the window end.
            if (stream._hostAppend) window.atEof = false;
            stream._hostReadWindow = window;
          }
          const size = copyFrom(window.bytes, pos - window.start, window.bytes.length, done);
          if (size === 0) break;
          done += size;
        }
        return done;
      },
      write(
        stream: HostStream,
        buffer: Uint8Array | Int8Array,
        offset: number,
        length: number,
        position: number,
      ): number {
        if (stream._hostAppend) {
          if (length <= 0) return 0;
          const path = m.FS.getPath(stream.node);
          const payload = buffer.slice(offset, offset + length);
          const { mtimeMs } = client.write(path, payload, {
            append: true,
            created: stream._hostCreated,
          });
          stream._hostReadWindow = null;
          cache.drop(path);
          applyWriteMtime(stream, mtimeMs);
          return length;
        }
        ensureHostStreamLoaded(stream);
        if (length <= 0) return 0;
        const endPos = position + length;
        if (endPos > stream._hostWriteBuf.length) {
          const capNext = Math.max(
            endPos,
            stream._hostWriteBuf.length > 0 ? stream._hostWriteBuf.length * 2 : 256,
          );
          const next = new Uint8Array(capNext);
          if (stream._hostWriteLen > 0) {
            next.set(stream._hostWriteBuf.subarray(0, stream._hostWriteLen), 0);
          }
          stream._hostWriteBuf = next;
        }
        stream._hostWriteBuf.set(buffer.subarray(offset, offset + length), position);
        if (endPos > stream._hostWriteLen) {
          stream._hostWriteLen = endPos;
        }
        stream._hostDirty = true;
        return length;
      },
      getattr(stream: HostStream) {
        if (stream._hostAppend) {
          cache.forgetFollowStat(m.FS.getPath(stream.node));
        }
        const attr = HOSTFS.node_ops.getattr(stream.node);
        if (stream._hostLoaded) {
          attr.size = stream._hostWriteLen;
        }
        return attr;
      },
      setattr(stream: HostStream, attr: FsAttr): void {
        guardCopyTarget(stream, () => {
          if (attr.size !== undefined) {
            if (stream._hostAppend) {
              HOSTFS.node_ops.setattr(stream.node, { size: attr.size });
            } else {
              resizeHostStreamBuf(stream, attr.size);
            }
          }
          if (attr.mode != null || attr.atime != null || attr.mtime != null) {
            HOSTFS.node_ops.setattr(stream.node, {
              mode: attr.mode,
              atime: attr.atime,
              mtime: attr.mtime,
              dontFollow: attr.dontFollow,
            });
          }
        });
      },
      llseek(stream: HostStream, offset: number, whence: number): number {
        if (stream._hostAppend) {
          stream._hostReadWindow = null;
        }
        let position = offset;
        if (whence === 1) {
          position += stream.position;
        } else if (whence === 2) {
          if (m.FS.isFile(stream.node.mode)) {
            if (stream._hostAppend) {
              const attr = HOSTFS.stream_ops.getattr(stream);
              position += attr.size;
            } else if (stream.isWrite) {
              // FS.write seeks to the end before it writes to a non-append write stream.
              ensureHostStreamLoaded(stream);
              position += stream._hostWriteLen;
            } else {
              const attr = HOSTFS.node_ops.getattr(stream.node);
              position += attr.size;
            }
          }
        }
        if (position < 0) {
          throw new m.FS.ErrnoError(HOSTFS_ERRNO.EINVAL);
        }
        return position;
      },
      fsync(stream: HostStream): number {
        syncHostStream(stream);
        return 0;
      },
      close(stream: HostStream): void {
        stream._hostReadWindow = null;
        guardCopyTarget(stream, () => syncHostStream(stream));
      },
    },
    clearAll,
    cache,
    applyRevalidateCleanup,
    /**
     * Shows the host entries of `/` that no mount covers: files, symlinks and directories that
     * are new. Emscripten cannot mount at `/`, so the root node of MEMFS gets the host operations,
     * and keeps its own for the entries that it holds (the mounts and the browser directories).
     */
    overlayRoot(hidden: ReadonlySet<string>): void {
      const root = m.FS.root as HostNode;
      const memfs = root.node_ops as RootOps;
      const isHost = (parent: HostNode, name: string) => parent._hostChildren?.has(name) === true;
      root._hostChildren = new Map();
      mountedRoots.add(root);
      root.node_ops = {
        ...HOSTFS.node_ops,
        getattr: memfs.getattr,
        setattr: memfs.setattr,
        lookup(parent: HostNode, name: string) {
          if (hidden.has(name)) throw new m.FS.ErrnoError(HOSTFS_ERRNO.ENOENT);
          return HOSTFS.node_ops.lookup(parent, name);
        },
        readdir(node: HostNode): string[] {
          pollPending();
          const names = new Set(memfs.readdir(node));
          const entries = cache.listing('/')?.entries ?? fetchListing('/');
          for (const { name } of entries) {
            if (!hidden.has(name)) names.add(name);
          }
          return [...names];
        },
        unlink: (parent: HostNode, name: string) =>
          (isHost(parent, name) ? HOSTFS.node_ops : memfs).unlink(parent, name),
        rmdir: (parent: HostNode, name: string) =>
          (isHost(parent, name) ? HOSTFS.node_ops : memfs).rmdir(parent, name),
        rename: (oldNode: HostNode, newDir: HostNode, newName: string) =>
          (oldNode.node_ops === HOSTFS.node_ops ? HOSTFS.node_ops : memfs).rename(
            oldNode,
            newDir,
            newName,
          ),
      };
    },
    async prefetch(paths: string[]): Promise<void> {
      if (!Array.isArray(paths) || paths.length === 0) {
        return;
      }
      try {
        const resp = await fetch('/api/fs/prefetch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paths }),
        });
        if (!resp.ok) {
          return;
        }
        const data = (await resp.json()) as PrefetchData | null;
        if (!data || typeof data !== 'object') {
          return;
        }
        cache.seedPrefetch(data);
      } catch {
        // Prefetch is best-effort; fall back to normal HOSTFS XHRs
      }
    },
  };

  wrapOpenForHostFs();
  wrapTruncateForHostFs();
  wrapLstatForClearMarker();
  return HOSTFS;
}
