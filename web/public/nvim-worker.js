'use strict';

let cap = 1 << 18;
let state = null;
let ringData = null;
let moduleRef = null;
let stdinFd = 9;
let stderrBuffer = [];
let exitHandled = false;

const WEBNVIM_RTP_DIR = '/webnvim/rtp';
const DEFAULT_HOME_DIR = '/home/user';
const MEMFS_CACHE_HOME = '/tmp/nvim-cache';
const MEMFS_SWAP_DIR = '/tmp/nvim-swap';

// Lua clears HOSTFS caches with `uv.fs_lstat(HOSTFS_CLEAR_MARKER .. suffix)`. The suffix is empty
// (clear everything), HOSTFS_CLEAR_KEEP_PREFETCHED, or the absolute path to clear.
const HOSTFS_CLEAR_MARKER = '/.webnvim-clear';
const HOSTFS_CLEAR_KEEP_PREFETCHED = ':keep-prefetched';

const HOSTFS_ERRNO = {
  EPERM: 63,
  ENOENT: 44,
  ESRCH: 71,
  EINTR: 27,
  EIO: 29,
  ENXIO: 60,
  E2BIG: 1,
  ENOEXEC: 45,
  EBADF: 8,
  ECHILD: 12,
  EAGAIN: 6,
  EWOULDBLOCK: 6,
  ENOMEM: 48,
  EACCES: 2,
  EFAULT: 21,
  EBUSY: 10,
  EEXIST: 20,
  EXDEV: 75,
  ENODEV: 43,
  ENOTDIR: 54,
  EISDIR: 31,
  EINVAL: 28,
  ENFILE: 41,
  EMFILE: 33,
  ENOTTY: 59,
  ETXTBSY: 74,
  EFBIG: 22,
  ENOSPC: 51,
  ESPIPE: 70,
  EROFS: 69,
  EMLINK: 34,
  EPIPE: 64,
  EDOM: 18,
  ERANGE: 68,
  ENOSYS: 52,
  ENOTEMPTY: 55,
  ENAMETOOLONG: 37,
  ELOOP: 32,
  EOPNOTSUPP: 138,
  ENOTSUP: 138,
  EOVERFLOW: 61,
  ECANCELED: 11,
};

function parseHostFsErrno(xhr) {
  try {
    let text = '';
    if (xhr.responseType === 'arraybuffer' && xhr.response instanceof ArrayBuffer) {
      text = new TextDecoder().decode(new Uint8Array(xhr.response));
    } else if (typeof xhr.responseText === 'string') {
      text = xhr.responseText;
    }
    if (text) {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed.errno === 'string' && HOSTFS_ERRNO[parsed.errno] !== undefined) {
        return HOSTFS_ERRNO[parsed.errno];
      }
    }
  } catch {
    // Fall back to HTTP status mapping
  }
  if (xhr.status === 404) return HOSTFS_ERRNO.ENOENT;
  if (xhr.status === 403) return HOSTFS_ERRNO.EACCES;
  if (xhr.status === 409) return HOSTFS_ERRNO.EEXIST;
  if (xhr.status === 413) return HOSTFS_ERRNO.EFBIG;
  if (xhr.status === 400) return HOSTFS_ERRNO.EINVAL;
  if (xhr.status === 501) return HOSTFS_ERRNO.ENOSYS;
  return HOSTFS_ERRNO.EIO;
}

function createHostFs(m) {
  let deferOpenTruncate = false;
  let inFsOpen = false;
  let pendingOpenTruncNode = null;
  let pendingCreatedNode = null;

  // Every cache is keyed by canonical path. `statCache` follows a leaf symlink, `lstatCache` does not.
  const statCache = new Map();
  const lstatCache = new Map();
  const readlinkCache = new Map();
  const readdirCache = new Map();
  const readCache = new Map();
  // Paths whose cached entries all come from prefetch()
  const prefetched = new Set();
  const pathCaches = [statCache, lstatCache, readlinkCache, readdirCache, readCache, prefetched];
  const mountedRoots = new Set();
  const READ_AHEAD_BYTES = 1024 * 1024;
  // Changes on every clear or local mutation, so that open streams drop their read-ahead window.
  let windowGen = 0;
  // The daemon returns at most this many bytes per read.
  const LOAD_CHUNK_BYTES = 16 * 1024 * 1024;

  function parentDirOf(path) {
    if (!path || path === '/') return '/';
    const idx = path.lastIndexOf('/');
    return idx <= 0 ? '/' : path.slice(0, idx);
  }

  function isSameOrDescendant(path, prefix) {
    if (prefix === '/') return path.startsWith('/');
    return path === prefix || path.startsWith(`${prefix}/`);
  }

  function isCacheableStatError(err) {
    return Boolean(
      err && (err.errno === HOSTFS_ERRNO.ENOENT || err.errno === HOSTFS_ERRNO.ENOTDIR),
    );
  }

  function dropEntries(path, includeDescendants = false) {
    windowGen += 1;
    for (const cache of pathCaches) {
      cache.delete(path);
      if (!includeDescendants) continue;
      for (const key of cache.keys()) {
        if (isSameOrDescendant(key, path)) cache.delete(key);
      }
    }
    // The parent keeps its lstat: lookups only take the file type from it, and dropping it would
    // cost a request for every prefetched sibling.
    const parent = parentDirOf(path);
    statCache.delete(parent);
    readdirCache.delete(parent);
  }

  function collectOpenNodeAncestors() {
    const keep = new Set();
    const streams = m.FS && Array.isArray(m.FS.streams) ? m.FS.streams : [];
    for (let i = 0; i < streams.length; i += 1) {
      let cur = streams[i] && streams[i].node;
      while (cur && !keep.has(cur)) {
        keep.add(cur);
        if (cur.parent === cur) break;
        cur = cur.parent;
      }
    }
    return keep;
  }

  function pruneHostNode(node, keepNodes) {
    for (const child of Array.from(node._hostChildren?.values() ?? [])) {
      pruneHostNode(child, keepNodes);
    }
    if (!keepNodes.has(node)) {
      destroyHostNode(node);
    }
  }

  function clearAll(keepPrefetched = false) {
    windowGen += 1;
    for (const cache of pathCaches) {
      for (const path of cache.keys()) {
        if (!keepPrefetched || !prefetched.has(path)) cache.delete(path);
      }
    }
    const keepNodes = collectOpenNodeAncestors();
    for (const rootNode of mountedRoots) {
      for (const child of Array.from(rootNode._hostChildren.values())) {
        pruneHostNode(child, keepNodes);
      }
    }
  }

  function lookupDir(dir, budget) {
    const lookup = () => m.FS.lookupPath(dir, { follow: true }).node;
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
  function clearPath(path, budget = { steps: 40 }) {
    let next = path;
    while (next !== undefined && budget.steps > 0) {
      budget.steps -= 1;
      const current = next.replace(/\/+$/, '');
      if (current === '') return;
      const parent = lookupDir(parentDirOf(current), budget);
      if (!parent) return;
      const name = current.slice(current.lastIndexOf('/') + 1);
      const canonical = childPath(parent, name);
      const target = readlinkCache.get(canonical);
      dropEntries(canonical);
      const node = parent._hostChildren?.get(name);
      if (node) {
        pruneHostNode(node, collectOpenNodeAncestors());
      }
      next = target === undefined || target.startsWith('/') ? target : childPath(parent, target);
    }
  }

  function wrapLstatForClearMarker() {
    const origLstat = m.FS.lstat.bind(m.FS);
    m.FS.lstat = function (path) {
      if (typeof path !== 'string' || !path.startsWith(HOSTFS_CLEAR_MARKER)) {
        return origLstat(path);
      }
      const suffix = path.slice(HOSTFS_CLEAR_MARKER.length);
      if (suffix.startsWith('/')) {
        clearPath(suffix);
      } else {
        clearAll(suffix === HOSTFS_CLEAR_KEEP_PREFETCHED);
      }
      throw new m.FS.ErrnoError(HOSTFS_ERRNO.ENOENT);
    };
  }

  function cacheNewStat(path, stat) {
    statCache.set(path, { ok: true, stat });
    lstatCache.set(path, { ok: true, stat });
  }

  function getCachedStat(path, follow) {
    const cache = follow ? statCache : lstatCache;
    const cached = cache.get(path);
    if (cached) {
      if (cached.ok) {
        return cached.stat;
      }
      throw new m.FS.ErrnoError(cached.errno);
    }
    if (path !== '/') {
      const listing = readdirCache.get(parentDirOf(path));
      if (listing?.complete && !listing.names.has(path.slice(path.lastIndexOf('/') + 1))) {
        throw new m.FS.ErrnoError(HOSTFS_ERRNO.ENOENT);
      }
    }
    try {
      const stat = hostFsJson(
        'GET',
        `/api/fs/stat?path=${encodeURIComponent(path)}&follow=${follow ? 1 : 0}`,
      );
      cache.set(path, { ok: true, stat });
      if (!m.FS.isLink(stat.mode)) {
        (follow ? lstatCache : statCache).set(path, { ok: true, stat });
      }
      return stat;
    } catch (err) {
      if (isCacheableStatError(err)) {
        cache.set(path, { ok: false, errno: err.errno });
        if (!follow && err.errno === HOSTFS_ERRNO.ENOENT) {
          statCache.set(path, { ok: false, errno: err.errno });
        }
      }
      throw err;
    }
  }

  function syncReaddirChildren(node, entries) {
    const seen = new Set();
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

  function hostFsXhr(method, url, body, responseType) {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url, false);
    if (responseType) {
      xhr.responseType = responseType;
    }
    if (body !== undefined && body !== null) {
      if (body instanceof Uint8Array) {
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      } else if (typeof body === 'string') {
        xhr.setRequestHeader('Content-Type', 'application/json');
      }
    }
    try {
      xhr.send(body ?? null);
    } catch {
      throw new m.FS.ErrnoError(HOSTFS_ERRNO.EIO);
    }
    if (xhr.status >= 200 && xhr.status < 300) {
      return xhr;
    }
    throw new m.FS.ErrnoError(parseHostFsErrno(xhr));
  }

  function hostFsJson(method, url, payload) {
    const body = payload !== undefined ? JSON.stringify(payload) : null;
    const xhr = hostFsXhr(method, url, body, '');
    if (!xhr.responseText) {
      return {};
    }
    return JSON.parse(xhr.responseText);
  }

  function fetchHostBytes(path, offset, length) {
    const url =
      `/api/fs/read?path=${encodeURIComponent(path)}` +
      `&offset=${encodeURIComponent(String(offset))}` +
      `&length=${encodeURIComponent(String(length))}`;
    const xhr = hostFsXhr('GET', url, null, 'arraybuffer');
    return new Uint8Array(xhr.response instanceof ArrayBuffer ? xhr.response : 0);
  }

  function decodeBase64Bytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  }

  function childPath(parent, name) {
    const base = m.FS.getPath(parent);
    return base === '/' ? `/${name}` : `${base}/${name}`;
  }

  function createHostNode(parent, name, mode, rdev) {
    const node = m.FS.createNode(parent, name, mode, rdev || 0);
    node.node_ops = HOSTFS.node_ops;
    node.stream_ops = HOSTFS.stream_ops;
    if (m.FS.isDir(mode)) {
      node._hostChildren = new Map();
    }
    if (parent && parent._hostChildren) {
      parent._hostChildren.set(name, node);
    }
    return node;
  }

  function destroyHostNode(node) {
    if (node.parent && node.parent._hostChildren && node.parent._hostChildren.get(node.name) === node) {
      node.parent._hostChildren.delete(node.name);
    }
    m.FS.destroyNode(node);
  }

  function toMs(val) {
    if (val instanceof Date) return val.getTime();
    if (typeof val === 'number' && Number.isFinite(val)) return Math.trunc(val);
    return undefined;
  }

  // A flush sends the whole file, so the load must read the current bytes and must not take its
  // length from a cached stat.
  function ensureHostStreamLoaded(stream) {
    if (stream._hostLoaded) {
      return;
    }
    const path = m.FS.getPath(stream.node);
    const chunks = [];
    let size = 0;
    let chunk;
    do {
      chunk = fetchHostBytes(path, size, LOAD_CHUNK_BYTES);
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

  function resizeHostStreamBuf(stream, newSize) {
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

  function applyWriteResponseMtime(stream, xhr) {
    try {
      const res = JSON.parse(xhr.responseText || '{}');
      if (typeof res.mtime_ms === 'number') {
        stream.node.mtime = new Date(res.mtime_ms);
      }
    } catch {
      // Ignore metadata parse failure after successful write
    }
  }

  function flushHostWriteStream(stream) {
    const path = m.FS.getPath(stream.node);
    const payload = stream._hostWriteBuf
      ? stream._hostWriteBuf.slice(0, stream._hostWriteLen)
      : new Uint8Array(0);
    const createdParam = stream._hostCreated ? '&created=1' : '';
    const xhr = hostFsXhr(
      'PUT',
      `/api/fs/write?path=${encodeURIComponent(path)}${createdParam}`,
      payload,
      '',
    );
    stream._hostDirty = false;
    dropEntries(path);
    applyWriteResponseMtime(stream, xhr);
  }

  // Emscripten and the daemon both refuse to truncate a 0444 file. The stream that created it may.
  function wrapTruncateForHostFs() {
    const origDoTruncate = m.FS.doTruncate.bind(m.FS);
    m.FS.doTruncate = function (stream, node, len) {
      const mode = node.mode;
      if (!stream?._hostCreated || mode & 0o200) {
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

  function wrapOpenForHostFs() {
    const origOpen = m.FS.open.bind(m.FS);
    const flagModes = {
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
      }
    };
  }

  const HOSTFS = {
    mount(mount) {
      const rootPath = mount.mountpoint;
      const stat = getCachedStat(rootPath, true);
      const rootNode = createHostNode(null, '/', stat.mode, stat.rdev || 0);
      mountedRoots.add(rootNode);
      return rootNode;
    },
    node_ops: {
      getattr(node) {
        const path = m.FS.getPath(node);
        const follow = !m.FS.isLink(node.mode);
        let stat;
        try {
          stat = getCachedStat(path, follow);
        } catch (err) {
          if (
            err &&
            (err.errno === HOSTFS_ERRNO.ENOENT || err.errno === HOSTFS_ERRNO.ENOTDIR) &&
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
          ino: stat.ino || node.id,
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
      setattr(node, attr) {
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
        const path = m.FS.getPath(node);
        const wasLink = m.FS.isLink(node.mode);
        let mutated = false;
        let lastStat = null;
        let lastFollow = true;
        let succeeded = false;
        try {
          if (attr.mode != null) {
            const follow = !attr.dontFollow;
            const stat = hostFsJson('POST', '/api/fs/chmod', {
              path,
              mode: attr.mode & 0o777,
              follow,
            });
            node.mode = stat.mode;
            mutated = true;
            lastStat = stat;
            lastFollow = follow;
          }
          if (attr.size !== undefined) {
            lastStat = hostFsJson('POST', '/api/fs/truncate', { path, size: attr.size });
            lastFollow = true;
            mutated = true;
          }
          if (attr.atime != null || attr.mtime != null) {
            const atimeMs = toMs(attr.atime);
            const mtimeMs = toMs(attr.mtime);
            if (atimeMs !== undefined || mtimeMs !== undefined) {
              lastStat = hostFsJson('POST', '/api/fs/utime', {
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
            dropEntries(path);
            if (succeeded && lastStat && typeof lastStat === 'object') {
              (lastFollow ? statCache : lstatCache).set(path, { ok: true, stat: lastStat });
              if (!wasLink && !m.FS.isLink(lastStat.mode)) {
                (lastFollow ? lstatCache : statCache).set(path, { ok: true, stat: lastStat });
              }
            }
          }
        }
      },
      lookup(parent, name) {
        const path = childPath(parent, name);
        const stat = getCachedStat(path, false);
        return createHostNode(parent, name, stat.mode, stat.rdev || 0);
      },
      mknod(parent, name, mode) {
        const path = childPath(parent, name);
        const isDir = m.FS.isDir(mode);
        if (!isDir && !m.FS.isFile(mode)) {
          throw new m.FS.ErrnoError(HOSTFS_ERRNO.EINVAL);
        }
        let stat;
        try {
          stat = hostFsJson('POST', isDir ? '/api/fs/mkdir' : '/api/fs/mknod', {
            path,
            mode: mode & 0o777,
          });
        } finally {
          // On EEXIST the host created the path after its ENOENT was cached.
          dropEntries(path);
        }
        cacheNewStat(path, stat);
        const node = createHostNode(parent, name, stat.mode, stat.rdev || 0);
        if (!isDir && inFsOpen) {
          pendingCreatedNode = node;
        }
        return node;
      },
      rename(oldNode, newDir, newName) {
        const oldPath = m.FS.getPath(oldNode);
        const newPath = childPath(newDir, newName);
        hostFsJson('POST', '/api/fs/rename', { old_path: oldPath, new_path: newPath });
        dropEntries(oldPath, true);
        dropEntries(newPath, true);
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
      unlink(parent, name) {
        const path = childPath(parent, name);
        hostFsJson('DELETE', `/api/fs/unlink?path=${encodeURIComponent(path)}`);
        dropEntries(path);
        if (parent._hostChildren) {
          parent._hostChildren.delete(name);
        }
      },
      rmdir(parent, name) {
        const path = childPath(parent, name);
        hostFsJson('DELETE', `/api/fs/rmdir?path=${encodeURIComponent(path)}`);
        dropEntries(path, true);
        if (parent._hostChildren) {
          parent._hostChildren.delete(name);
        }
      },
      readdir(node) {
        const path = m.FS.getPath(node);
        const cached = readdirCache.get(path);
        if (cached) {
          syncReaddirChildren(node, cached.entries);
          return ['.', '..', ...cached.entries.map((e) => e.name)];
        }
        const res = hostFsJson('GET', `/api/fs/readdir?path=${encodeURIComponent(path)}`);
        const entries = Array.isArray(res.entries)
          ? res.entries.filter((e) => e && typeof e.name === 'string')
          : [];
        const names = new Set(entries.map((e) => e.name));
        const isComplete = entries.length < 50_000;
        readdirCache.set(path, {
          entries,
          names,
          complete: isComplete,
        });
        for (const entry of entries) {
          const child = childPath(node, entry.name);
          if (entry.stat && typeof entry.stat === 'object') {
            lstatCache.set(child, { ok: true, stat: entry.stat });
            if (!m.FS.isLink(entry.stat.mode)) {
              statCache.set(child, { ok: true, stat: entry.stat });
            }
          }
          if (entry.target_stat && typeof entry.target_stat === 'object') {
            statCache.set(child, { ok: true, stat: entry.target_stat });
          }
          if (typeof entry.link_target === 'string') {
            readlinkCache.set(child, entry.link_target);
          }
        }
        syncReaddirChildren(node, entries);
        return ['.', '..', ...entries.map((e) => e.name)];
      },
      symlink(parent, newName, oldPath) {
        const linkPath = childPath(parent, newName);
        const stat = hostFsJson('POST', '/api/fs/symlink', {
          target: oldPath,
          link_path: linkPath,
        });
        dropEntries(linkPath);
        lstatCache.set(linkPath, { ok: true, stat });
        readlinkCache.set(linkPath, oldPath);
        return createHostNode(parent, newName, stat.mode, stat.rdev || 0);
      },
      readlink(node) {
        if (!m.FS.isLink(node.mode)) {
          throw new m.FS.ErrnoError(HOSTFS_ERRNO.EINVAL);
        }
        const path = m.FS.getPath(node);
        if (readlinkCache.has(path)) {
          return readlinkCache.get(path);
        }
        const res = hostFsJson('GET', `/api/fs/readlink?path=${encodeURIComponent(path)}`);
        readlinkCache.set(path, res.target);
        return res.target;
      },
    },
    stream_ops: {
      open(stream) {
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
        stream._hostLoaded = !stream._hostAppend && (stream._hostCreated || truncated);
        stream._hostWriteBuf = stream._hostLoaded ? new Uint8Array(0) : null;
        stream._hostWriteLen = 0;
        stream._hostDirty = !stream._hostAppend && truncated;
        stream._hostReadWindow = null;
      },
      read(stream, buffer, offset, length, position) {
        if (length <= 0) return 0;
        if (stream._hostAppend && position === 0 && stream._hostReadWindow?.start === 0) {
          stream._hostReadWindow = null;
        }
        const copyFrom = (bytes, start, end, done = 0) => {
          const size = Math.max(0, Math.min(end - start, length - done));
          buffer.set(bytes.subarray(start, start + size), offset + done);
          return size;
        };
        if (stream._hostLoaded) {
          return copyFrom(stream._hostWriteBuf, position, stream._hostWriteLen);
        }
        const path = m.FS.getPath(stream.node);
        const prefetchedBytes = stream._hostAppend ? undefined : readCache.get(path);
        if (prefetchedBytes !== undefined) {
          return copyFrom(prefetchedBytes, position, prefetchedBytes.length);
        }
        let done = 0;
        // Callers take a short read as EOF, so continue across window borders.
        while (done < length) {
          const pos = position + done;
          let window = stream._hostReadWindow;
          if (window && window.gen !== windowGen) window = null;
          const windowEnd = window ? window.start + window.bytes.length : 0;
          if (window?.atEof && pos === windowEnd) {
            // Report EOF once from the short read. The next read asks the daemon for appended bytes.
            if (done === 0) stream._hostReadWindow = null;
            break;
          }
          if (!window || pos < window.start || pos >= windowEnd) {
            const wanted = Math.min(Math.max(length - done, READ_AHEAD_BYTES), LOAD_CHUNK_BYTES);
            const bytes = fetchHostBytes(path, pos, wanted);
            window = {
              start: pos,
              bytes,
              // An append stream must see host appends, so it always asks past the window end.
              atEof: !stream._hostAppend && bytes.length > 0 && bytes.length < wanted,
              gen: windowGen,
            };
            stream._hostReadWindow = window;
          }
          const size = copyFrom(window.bytes, pos - window.start, window.bytes.length, done);
          if (size === 0) break;
          done += size;
        }
        return done;
      },
      write(stream, buffer, offset, length, position) {
        if (stream._hostAppend) {
          if (length <= 0) return 0;
          const path = m.FS.getPath(stream.node);
          const payload = buffer.slice(offset, offset + length);
          const createdParam = stream._hostCreated ? '&created=1' : '';
          const xhr = hostFsXhr(
            'PUT',
            `/api/fs/write?path=${encodeURIComponent(path)}&append=1${createdParam}`,
            payload,
            '',
          );
          stream._hostReadWindow = null;
          dropEntries(path);
          applyWriteResponseMtime(stream, xhr);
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
      getattr(stream) {
        if (stream._hostAppend) {
          statCache.delete(m.FS.getPath(stream.node));
        }
        const attr = HOSTFS.node_ops.getattr(stream.node);
        if (stream._hostLoaded) {
          attr.size = stream._hostWriteLen;
        }
        return attr;
      },
      setattr(stream, attr) {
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
      },
      llseek(stream, offset, whence) {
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
      fsync(stream) {
        if (stream._hostDirty) {
          flushHostWriteStream(stream);
        }
        return 0;
      },
      close(stream) {
        stream._hostReadWindow = null;
        if (stream._hostDirty) {
          flushHostWriteStream(stream);
        }
      },
    },
  };

  async function prefetch(paths) {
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
      const data = await resp.json();
      if (!data || typeof data !== 'object') {
        return;
      }
      const lstats = data.lstats && typeof data.lstats === 'object' ? data.lstats : {};
      const stats = data.stats && typeof data.stats === 'object' ? data.stats : {};
      for (const [path, stat] of Object.entries(lstats)) {
        if (stat && typeof stat === 'object') {
          lstatCache.set(path, { ok: true, stat });
        }
      }
      for (const [path, stat] of Object.entries(stats)) {
        if (!stat || typeof stat !== 'object') continue;
        statCache.set(path, { ok: true, stat });
        if (!Object.prototype.hasOwnProperty.call(lstats, path) && !m.FS.isLink(stat.mode)) {
          lstatCache.set(path, { ok: true, stat });
        }
      }
      const symlinks = data.symlinks && typeof data.symlinks === 'object' ? data.symlinks : {};
      for (const [path, target] of Object.entries(symlinks)) {
        if (typeof target === 'string') {
          readlinkCache.set(path, target);
        }
      }
      const dirs = data.dirs && typeof data.dirs === 'object' ? data.dirs : {};
      for (const [dirPath, rawEntries] of Object.entries(dirs)) {
        if (!Array.isArray(rawEntries)) continue;
        const entries = rawEntries.filter((e) => e && typeof e.name === 'string');
        const names = new Set(entries.map((e) => e.name));
        readdirCache.set(dirPath, {
          entries,
          names,
          complete: true,
        });
      }
      const files = data.files && typeof data.files === 'object' ? data.files : {};
      for (const [filePath, b64] of Object.entries(files)) {
        if (typeof b64 === 'string') {
          readCache.set(filePath, decodeBase64Bytes(b64));
        }
      }
      for (const cache of pathCaches) {
        for (const path of cache.keys()) prefetched.add(path);
      }
      const missing = Array.isArray(data.missing) ? data.missing : [];
      for (const missingPath of missing) {
        if (typeof missingPath === 'string' && missingPath.length > 0) {
          lstatCache.set(missingPath, { ok: false, errno: HOSTFS_ERRNO.ENOENT });
          statCache.set(missingPath, { ok: false, errno: HOSTFS_ERRNO.ENOENT });
        }
      }
    } catch {
      // Prefetch is best-effort; fall back to normal HOSTFS XHRs
    }
  }

  HOSTFS.prefetch = prefetch;
  wrapOpenForHostFs();
  wrapTruncateForHostFs();
  wrapLstatForClearMarker();
  return HOSTFS;
}

function normalizeMountPath(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/')) return '';
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') || '/' : trimmed;
}

function pathsOverlap(a, b) {
  if (!a || !b) return false;
  if (a === b || a === '/' || b === '/') return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function joinPath(base, rel) {
  const cleanRel = String(rel).replace(/^\/+/, '');
  if (!base || base === '/') {
    return `/${cleanRel}`;
  }
  return `${base.replace(/\/+$/, '')}/${cleanRel}`;
}

function getRuntimeXdgDirs(homeDir) {
  return [
    joinPath(homeDir, '.config/nvim'),
    joinPath(homeDir, '.local/share/nvim'),
    joinPath(homeDir, '.local/state/nvim'),
  ];
}

function getDefaultPrefetchPaths(homeDir) {
  return [
    joinPath(homeDir, '.config/nvim'),
    joinPath(homeDir, '.local/share/nvim'),
    joinPath(homeDir, '.local/state/nvim/shada'),
  ];
}

function unreadCount() {
  if (!state) return 0;
  const head = Atomics.load(state, 0);
  const tail = Atomics.load(state, 1);
  return (head - tail + cap) % cap;
}

function markReadable() {
  if (!moduleRef) return;
  const n = unreadCount();
  try {
    if (typeof moduleRef._uv_browser_set_readable === 'function') {
      moduleRef._uv_browser_set_readable(stdinFd, n);
    } else {
      moduleRef.ccall('uv_browser_set_readable', null, ['number', 'number'], [stdinFd, n]);
    }
  } catch (e) {
    postMessage({ type: 'status', text: 'uv_browser_set_readable failed: ' + e });
  }
}

function popByte() {
  const head = Atomics.load(state, 0);
  const tail = Atomics.load(state, 1);
  if (head === tail) return -1;
  const b = ringData[tail];
  const nextTail = (tail + 1) % cap;
  Atomics.store(state, 1, nextTail);
  if ((nextTail & 0x3fff) === 0) {
    Atomics.notify(state, 1, 1);
  }
  return b;
}

function flushStderr() {
  if (stderrBuffer.length === 0) return;
  const bytes = new Uint8Array(stderrBuffer);
  stderrBuffer = [];
  postMessage({ type: 'stderr', bytes }, [bytes.buffer]);
}

function writeStderr(c) {
  stderrBuffer.push(c & 0xff);
  if (c === 10 || stderrBuffer.length >= 256) {
    flushStderr();
  }
}

function makeArgv(m, args) {
  const ptrs = args.map((s) => {
    const len = m.lengthBytesUTF8(s) + 1;
    const p = m._malloc(len);
    m.stringToUTF8(s, p, len);
    return p;
  });
  const argv = m._malloc((ptrs.length + 1) * 4);
  ptrs.forEach((p, i) => m.setValue(argv + i * 4, p, '*'));
  m.setValue(argv + ptrs.length * 4, 0, '*');
  return { argc: ptrs.length, argv };
}

function installStdoutWrite(stdoutStream) {
  if (!stdoutStream?.stream_ops || typeof stdoutStream.stream_ops.write !== 'function') {
    throw new Error('stdout stream has no stream_ops.write');
  }
  stdoutStream.stream_ops.write = function (_stream, buffer, offset, length) {
    if (length > 0) {
      const view = new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length);
      const chunk = view.slice();
      postMessage({ type: 'stdout', bytes: chunk }, [chunk.buffer]);
    }
    return length;
  };
}

function installStdinGetChar(stdinStream) {
  if (!stdinStream?.tty?.ops) {
    throw new Error('stdin stream has no .tty.ops');
  }
  stdinStream.tty.ops.get_char = function () {
    const b = popByte();
    if (b !== -1) {
      markReadable();
      return b;
    }
    markReadable();
    Atomics.notify(state, 1, 1);
    if (Atomics.load(state, 2) === 1) {
      return null;
    }
    return undefined;
  };
}

function sanitizeAttr(attr) {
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
  const validDate = (d) => d instanceof Date && !Number.isNaN(d.getTime());
  attr.atime = validDate(attr.atime) ? attr.atime : new Date(0);
  attr.mtime = validDate(attr.mtime) ? attr.mtime : new Date(0);
  attr.ctime = validDate(attr.ctime) ? attr.ctime : new Date(0);
  return attr;
}

function isStdinLike(path) {
  const p = path || '';
  return p.startsWith('pipe[') || p.includes('my_stdin') || p === '/dev/stdin';
}

function patchFsStat(m) {
  ['fstat', 'stat', 'lstat'].forEach((name) => {
    if (typeof m.FS[name] !== 'function') return;
    const orig = m.FS[name].bind(m.FS);
    m.FS[name] = function (...args) {
      const attr = orig(...args);
      const path =
        name === 'fstat' ? m.FS.streams[args[0]] && m.FS.streams[args[0]].path : args[0];
      if (isStdinLike(path)) {
        attr.mode = 0o010666;
      }
      return sanitizeAttr(attr);
    };
  });
}

function ensureRuntimeDirsAndParserStubs(m, extraDirs) {
  [
    ...extraDirs,
    MEMFS_CACHE_HOME,
    `${MEMFS_CACHE_HOME}/nvim`,
    MEMFS_SWAP_DIR,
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

function installWebnvimRtp(m, rtpFiles) {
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

function parseExitStatusCode(err) {
  if (typeof err === 'string') {
    const match = err.match(/Program terminated with exit\((-?\d+)\)/);
    return match ? Number(match[1]) : null;
  }
  if (!err || typeof err !== 'object') {
    return null;
  }
  const candidate = err.error && typeof err.error === 'object' ? err.error : err;
  if (candidate.name === 'ExitStatus' || typeof candidate.status === 'number') {
    return typeof candidate.status === 'number' ? candidate.status : 0;
  }
  if (typeof candidate.message === 'string') {
    const match = candidate.message.match(/Program terminated with exit\((-?\d+)\)/);
    if (match) {
      return Number(match[1]);
    }
  }
  if (typeof err.message === 'string') {
    const match = err.message.match(/Program terminated with exit\((-?\d+)\)/);
    if (match) {
      return Number(match[1]);
    }
  }
  return null;
}

async function handleNvimExit(exitCode) {
  if (exitHandled) {
    return;
  }
  exitHandled = true;
  flushStderr();
  postMessage({ type: 'exited', code: exitCode });
  try {
    moduleRef?.ccall('emscripten_force_exit', null, ['number'], [exitCode]);
  } catch {
    // Ignore if runtime already exited
  }
}

self.addEventListener('error', (e) => {
  const exitCode = parseExitStatusCode(e);
  if (exitCode !== null) {
    e.preventDefault?.();
    void handleNvimExit(exitCode);
    return;
  }
  postMessage({ type: 'error', message: e.message || 'Worker error' });
});

self.addEventListener('unhandledrejection', (e) => {
  const exitCode = parseExitStatusCode(e.reason);
  if (exitCode !== null) {
    e.preventDefault?.();
    void handleNvimExit(exitCode);
    return;
  }
  const reason = e.reason;
  const info =
    reason && typeof reason === 'object'
      ? `${reason.name || 'Error'}: ${reason.message || String(reason)}`
      : String(reason);
  postMessage({ type: 'error', message: info });
});

function computeHostFsMountRoots(roots) {
  const unique = [];
  for (const raw of roots) {
    const normalized = normalizeMountPath(raw);
    if (normalized.length === 0) continue;
    if (!unique.includes(normalized)) {
      unique.push(normalized);
    }
  }
  unique.sort((a, b) => a.length - b.length);
  const minimal = [];
  for (const candidate of unique) {
    if (!minimal.some((ancestor) => pathsOverlap(candidate, ancestor))) {
      minimal.push(candidate);
    }
  }
  return minimal;
}

self.onmessage = async (ev) => {
  const msg = ev.data;
  if (!msg || typeof msg.type !== 'string') return;

  if (msg.type === 'init') {
    cap = typeof msg.cap === 'number' && msg.cap > 0 ? msg.cap : 1 << 18;
    state = new Int32Array(msg.sab, 0, 3);
    ringData = new Uint8Array(msg.sab, 12, cap);

    const rawBase = typeof msg.wasmBaseUrl === 'string' && msg.wasmBaseUrl.length > 0
      ? msg.wasmBaseUrl
      : '/nvim-wasm/';
    const wasmBaseUrl = rawBase.endsWith('/') ? rawBase : rawBase + '/';

    const workspaceRoot = normalizeMountPath(msg.workspaceRoot);
    const explicitHomeDir = normalizeMountPath(msg.homeDir);
    const hasWorkspace = workspaceRoot.length > 0;
    const homeDir = hasWorkspace
      ? explicitHomeDir.length > 0
        ? explicitHomeDir
        : workspaceRoot
      : DEFAULT_HOME_DIR;
    const runtimeXdgDirs = getRuntimeXdgDirs(homeDir);

    try {
      importScripts(wasmBaseUrl + 'nvim.js');

      const m = await createNvim({
        locateFile: (p) => wasmBaseUrl + p,
        noInitialRun: true,
        interactive: false,
        stdout: () => {},
        stderr: (c) => writeStderr(c),
        tty: false,
        print: (t) => postMessage({ type: 'status', text: String(t) }),
        printErr: (t) => postMessage({ type: 'status', text: '[err] ' + String(t) }),
        preRun: [
          (mod) => {
            mod.ENV.TERM = 'xterm-256color';
            mod.ENV.HOME = homeDir;
            mod.ENV.XDG_CONFIG_HOME = `${homeDir}/.config`;
            mod.ENV.XDG_DATA_HOME = `${homeDir}/.local/share`;
            mod.ENV.XDG_STATE_HOME = `${homeDir}/.local/state`;
            mod.ENV.XDG_CACHE_HOME = MEMFS_CACHE_HOME;
            mod.ENV.VIMRUNTIME = '/runtime';
            mod.ENV.WEBNVIM = '1';
            if (hasWorkspace) {
              mod.ENV.WEBNVIM_WORKSPACE_ROOT = workspaceRoot;
            }
          },
        ],
      });

      moduleRef = m;

      const stdinStream = m.FS.streams[0];
      const stdoutStream = m.FS.streams[1];
      installStdinGetChar(stdinStream);
      installStdoutWrite(stdoutStream);

      ensureRuntimeDirsAndParserStubs(m, hasWorkspace ? [] : runtimeXdgDirs);
      const hasWebnvimRtp = installWebnvimRtp(m, msg.rtpFiles);
      patchFsStat(m);
      if (hasWorkspace) {
        const reservedRoots = ['/runtime', '/webnvim', '/dev', '/proc'];
        const requiredRoots = [workspaceRoot, homeDir];
        const validExtraRoots = (Array.isArray(msg.fsRoots) ? msg.fsRoots : [])
          .map(normalizeMountPath)
          .filter(
            (r) =>
              r.length > 0 &&
              !reservedRoots.some((reserved) => pathsOverlap(r, reserved)),
          );
        const mountRoots = computeHostFsMountRoots([
          ...requiredRoots,
          ...validExtraRoots,
        ]);
        const hostFs = createHostFs(m);
        await hostFs.prefetch(getDefaultPrefetchPaths(homeDir));
        for (const mountRoot of mountRoots) {
          const isRequired = requiredRoots.some((req) => pathsOverlap(mountRoot, req));
          try {
            m.FS.mkdirTree(mountRoot);
            m.FS.mount(hostFs, { root: mountRoot }, mountRoot);
          } catch (err) {
            if (isRequired) {
              postMessage({
                type: 'error',
                message: `[hostfs] mount ${mountRoot} failed: ${err && err.message ? err.message : err}`,
              });
              throw err;
            }
            postMessage({
              type: 'status',
              text: `[hostfs] mount extra root ${mountRoot} skipped: ${err && err.message ? err.message : err}`,
            });
          }
        }
        try {
          m.FS.chdir(workspaceRoot);
        } catch (err) {
          postMessage({ type: 'status', text: `[fs] chdir ${workspaceRoot} skipped: ${err}` });
        }
      }

      const baseArgs =
        Array.isArray(msg.args) && msg.args.length > 0
          ? [...msg.args]
          : [
              'nvim',
              '--embed',
              '--cmd',
              'set noautoread',
              '--cmd',
              `set directory=${MEMFS_SWAP_DIR}//`,
            ];
      if (
        hasWorkspace &&
        !baseArgs.some((a) => typeof a === 'string' && a.includes('WEBNVIM_WORKSPACE_ROOT'))
      ) {
        baseArgs.push('--cmd', 'lua pcall(vim.cmd.cd, vim.env.WEBNVIM_WORKSPACE_ROOT)');
      }
      if (hasWebnvimRtp) {
        if (!baseArgs.some((a) => typeof a === 'string' && a.includes(WEBNVIM_RTP_DIR))) {
          baseArgs.push('--cmd', `set rtp^=${WEBNVIM_RTP_DIR}`);
        }
        if (
          !baseArgs.some((a) => typeof a === 'string' && a.includes('require("webnvim").setup()'))
        ) {
          baseArgs.push('--cmd', 'lua require("webnvim").setup()');
        }
      }
      const { argc, argv } = makeArgv(m, baseArgs);

      const statePtr = m.ccall('uv_browser_get_shared_state_ptr', 'number', [], []);
      postMessage({
        type: 'shared-info',
        memory: m.HEAPU8.buffer,
        statePtr,
        stdinFd,
      });
      postMessage({ type: 'ready' });

      let exitCode = 0;
      try {
        exitCode = await m._nvim_main(argc, argv);
      } catch (e) {
        flushStderr();
        const parsedCode = parseExitStatusCode(e);
        if (parsedCode !== null) {
          exitCode = parsedCode;
        } else {
          postMessage({
            type: 'error',
            message: (e && e.message) || String(e),
          });
          throw e;
        }
      }

      await handleNvimExit(exitCode);
    } catch (e) {
      flushStderr();
      postMessage({
        type: 'error',
        message: (e && e.message) || String(e),
      });
    }
    return;
  }

  if (msg.type === 'readable-hint') {
    markReadable();
    return;
  }

  if (msg.type === 'shutdown') {
    if (state) {
      Atomics.store(state, 2, 1);
      Atomics.notify(state, 1);
      Atomics.notify(state, 0);
      markReadable();
    }
  }
};
