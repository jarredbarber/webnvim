/**
 * The HOSTFS caches and every rule that fills or clears them. No Emscripten and no network, so
 * that Node can test it.
 */
import { HOSTFS_ERRNO } from './errno';

export interface HostStat {
  mode: number;
  rdev?: number;
  ino?: number;
  nlink?: number;
  size?: number;
  blksize?: number;
  blocks?: number;
  atime_ms?: number;
  mtime_ms?: number;
  ctime_ms?: number;
}

export interface HostDirEntry {
  name: string;
  mode: number;
  rdev?: number;
  stat?: HostStat | null;
  target_stat?: HostStat | null;
  link_target?: string;
}

/** The body of a `/api/fs/prefetch` response. */
export interface PrefetchData {
  stats?: Record<string, HostStat | null>;
  lstats?: Record<string, HostStat | null>;
  symlinks?: Record<string, string>;
  dirs?: Record<string, HostDirEntry[]>;
  /** File contents in base64. */
  files?: Record<string, string>;
  missing?: string[];
}

type StatResult = { ok: true; stat: HostStat } | { ok: false; errno: number };

interface DirListing {
  entries: HostDirEntry[];
  names: Set<string>;
  /** A complete listing proves that a name which it does not have does not exist. */
  complete: boolean;
}

/** `readdir` responses of this length or more can be truncated. */
const MAX_COMPLETE_ENTRIES = 50_000;

export function isLinkMode(mode: number): boolean {
  return (mode & 0o170000) === 0o120000;
}

export function parentDirOf(path: string): string {
  if (!path || path === '/') return '/';
  const idx = path.lastIndexOf('/');
  return idx <= 0 ? '/' : path.slice(0, idx);
}

export function joinChild(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

export function namedEntries(raw: unknown): HostDirEntry[] {
  return Array.isArray(raw)
    ? (raw as HostDirEntry[]).filter((e) => e && typeof e.name === 'string')
    : [];
}

function isSameOrDescendant(path: string, prefix: string): boolean {
  if (prefix === '/') return path.startsWith('/');
  return path === prefix || path.startsWith(`${prefix}/`);
}

function isObject(value: unknown): value is object {
  return Boolean(value) && typeof value === 'object';
}

function recordEntries<T>(value: Record<string, T> | undefined): [string, T][] {
  return isObject(value) ? Object.entries(value) : [];
}

function decodeBase64Bytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

/** Every path is canonical. A "followed" stat follows a leaf symlink, the other one does not. */
export class HostFsCache {
  private readonly followStats = new Map<string, StatResult>();
  private readonly leafStats = new Map<string, StatResult>();
  private readonly links = new Map<string, string>();
  private readonly listings = new Map<string, DirListing>();
  private readonly contents = new Map<string, Uint8Array>();
  /** Paths whose cached entries all come from a prefetch. */
  private readonly prefetched = new Set<string>();
  // `prefetched` is last, because `clear` reads it while it clears the others.
  private readonly all = [
    this.followStats,
    this.leafStats,
    this.links,
    this.listings,
    this.contents,
    this.prefetched,
  ];
  private gen = 0;

  /** Changes on every drop or clear, so that open streams drop their read-ahead window. */
  get generation(): number {
    return this.gen;
  }

  /** The cached result, or an ENOENT that a complete parent listing proves. */
  stat(path: string, follow: boolean): StatResult | undefined {
    const cached = this.statsFor(follow).get(path);
    if (cached) return cached;
    if (path !== '/') {
      const listing = this.listings.get(parentDirOf(path));
      if (listing?.complete && !listing.names.has(path.slice(path.lastIndexOf('/') + 1))) {
        return { ok: false, errno: HOSTFS_ERRNO.ENOENT };
      }
    }
    return undefined;
  }

  /**
   * With `both`, the stat is also the answer for the other value of `follow`. That is true when
   * neither the path nor the result is a symlink.
   */
  putStat(path: string, follow: boolean, stat: HostStat, both = !isLinkMode(stat.mode)): void {
    this.statsFor(follow).set(path, { ok: true, stat });
    if (both) this.statsFor(!follow).set(path, { ok: true, stat });
  }

  /** Records a failed stat. Only errors that say that the path is absent are kept. */
  putStatError(path: string, follow: boolean, errno: number): void {
    if (errno !== HOSTFS_ERRNO.ENOENT && errno !== HOSTFS_ERRNO.ENOTDIR) return;
    this.statsFor(follow).set(path, { ok: false, errno });
    // A path that does not exist itself has no target either.
    if (!follow && errno === HOSTFS_ERRNO.ENOENT) {
      this.followStats.set(path, { ok: false, errno });
    }
  }

  /** Makes the next followed stat ask the host. Open read-ahead windows stay. */
  forgetFollowStat(path: string): void {
    this.followStats.delete(path);
  }

  link(path: string): string | undefined {
    return this.links.get(path);
  }

  putLink(path: string, target: string): void {
    this.links.set(path, target);
  }

  listing(dir: string): DirListing | undefined {
    return this.listings.get(dir);
  }

  /** Records a `readdir` response, and the metadata of each child that came with it. */
  seedListing(dir: string, entries: HostDirEntry[]): void {
    this.putListing(dir, entries, entries.length < MAX_COMPLETE_ENTRIES);
    for (const entry of entries) {
      const child = joinChild(dir, entry.name);
      if (isObject(entry.stat)) {
        this.putStat(child, false, entry.stat);
      }
      if (isObject(entry.target_stat)) {
        this.followStats.set(child, { ok: true, stat: entry.target_stat });
      }
      if (typeof entry.link_target === 'string') {
        this.links.set(child, entry.link_target);
      }
    }
  }

  /** The prefetched contents of a file. */
  bytes(path: string): Uint8Array | undefined {
    return this.contents.get(path);
  }

  seedPrefetch(data: PrefetchData): void {
    const lstats = isObject(data.lstats) ? data.lstats : {};
    for (const [path, stat] of Object.entries(lstats)) {
      if (isObject(stat)) {
        this.leafStats.set(path, { ok: true, stat });
      }
    }
    for (const [path, stat] of recordEntries(data.stats)) {
      if (!isObject(stat)) continue;
      this.followStats.set(path, { ok: true, stat });
      if (!Object.prototype.hasOwnProperty.call(lstats, path) && !isLinkMode(stat.mode)) {
        this.leafStats.set(path, { ok: true, stat });
      }
    }
    for (const [path, target] of recordEntries(data.symlinks)) {
      if (typeof target === 'string') {
        this.links.set(path, target);
      }
    }
    for (const [dir, entries] of recordEntries(data.dirs)) {
      if (!Array.isArray(entries)) continue;
      this.putListing(dir, namedEntries(entries), true);
    }
    for (const [path, b64] of recordEntries(data.files)) {
      if (typeof b64 === 'string') {
        this.contents.set(path, decodeBase64Bytes(b64));
      }
    }
    for (const cache of this.all) {
      for (const path of cache.keys()) this.prefetched.add(path);
    }
    // Missing paths are not marked as prefetched, so every `clear` removes them.
    for (const path of Array.isArray(data.missing) ? data.missing : []) {
      if (typeof path === 'string' && path.length > 0) {
        this.putStatError(path, false, HOSTFS_ERRNO.ENOENT);
      }
    }
  }

  /** Drops what a change at `path` can make wrong. */
  drop(path: string, includeDescendants = false): void {
    this.gen += 1;
    for (const cache of this.all) {
      cache.delete(path);
      if (!includeDescendants) continue;
      for (const key of cache.keys()) {
        if (isSameOrDescendant(key, path)) cache.delete(key);
      }
    }
    // The parent keeps its lstat: lookups only take the file type from it, and dropping it would
    // cost a request for every prefetched sibling.
    const parent = parentDirOf(path);
    this.followStats.delete(parent);
    this.listings.delete(parent);
  }

  clear(keepPrefetched = false): void {
    this.gen += 1;
    for (const cache of this.all) {
      for (const path of cache.keys()) {
        if (!keepPrefetched || !this.prefetched.has(path)) cache.delete(path);
      }
    }
  }

  private statsFor(follow: boolean): Map<string, StatResult> {
    return follow ? this.followStats : this.leafStats;
  }

  private putListing(dir: string, entries: HostDirEntry[], complete: boolean): void {
    this.listings.set(dir, { entries, names: new Set(entries.map((e) => e.name)), complete });
  }
}
