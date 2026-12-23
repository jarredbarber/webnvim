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
  hashes?: Record<string, string>;
  missing?: string[];
}

/** A `stat` result on the wire: the stat, or the errno name of an absent path. */
export type StatClaim = HostStat | string;

/** What is cached for one path, in a `/api/fs/revalidate` request. */
export interface CacheClaim {
  path: string;
  stat?: StatClaim;
  lstat?: StatClaim;
  link?: string;
  /** Name and mode of each directory entry. */
  listing?: [string, number][];
  hash?: string;
}

/** The claims about one path that the host says are no longer true. */
export interface CacheChange {
  path: string;
  stat?: StatClaim;
  lstat?: StatClaim;
  link?: boolean;
  listing?: boolean;
  content?: boolean;
}

/** Returns `null` if the host could not be asked. */
export type Revalidate = (claims: CacheClaim[]) => CacheChange[] | null;

type StatResult = { ok: true; stat: HostStat } | { ok: false; errno: number };

interface DirListing {
  entries: HostDirEntry[];
  names: Set<string>;
  /** A complete listing proves that a name which it does not have does not exist. */
  complete: boolean;
}

/** `readdir` responses of this length or more can be truncated. */
const MAX_COMPLETE_ENTRIES = 50_000;

function statClaim(result: StatResult): StatClaim {
  if (result.ok) return result.stat;
  return result.errno === HOSTFS_ERRNO.ENOTDIR ? 'ENOTDIR' : 'ENOENT';
}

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
  private readonly contents = new Map<string, { bytes: Uint8Array; hash: string }>();
  private readonly all = [
    this.followStats,
    this.leafStats,
    this.links,
    this.listings,
    this.contents,
  ];
  private gen = 0;
  /** Set by `clear`. No entry is returned until the host has confirmed the entries. */
  private stale = false;

  constructor(private readonly revalidate: Revalidate) {}

  /** Changes on every drop or clear, so that open streams drop their read-ahead window. */
  get generation(): number {
    return this.gen;
  }

  /** The cached result, or an ENOENT that a complete parent listing proves. */
  stat(path: string, follow: boolean): StatResult | undefined {
    this.settle();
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
    this.settle();
    return this.links.get(path);
  }

  putLink(path: string, target: string): void {
    this.links.set(path, target);
  }

  listing(dir: string): DirListing | undefined {
    this.settle();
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
    this.settle();
    return this.contents.get(path)?.bytes;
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
      const hash = data.hashes?.[path];
      // Contents without a hash could not be confirmed later.
      if (typeof b64 === 'string' && typeof hash === 'string') {
        this.contents.set(path, { bytes: decodeBase64Bytes(b64), hash });
      }
    }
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

  /** Makes every entry stale. The next read of the cache asks the host which ones still hold. */
  clear(): void {
    this.gen += 1;
    this.stale = true;
  }

  private settle(): void {
    if (!this.stale) return;
    const claims = this.claims();
    const changes = claims.length > 0 ? this.revalidate(claims) : [];
    this.stale = false;
    if (!changes) {
      for (const cache of this.all) cache.clear();
      return;
    }
    for (const change of changes) {
      const { path } = change;
      if (change.stat !== undefined) this.replaceStat(this.followStats, path, change.stat);
      if (change.lstat !== undefined) this.replaceStat(this.leafStats, path, change.lstat);
      if (change.link) this.links.delete(path);
      if (change.listing) this.listings.delete(path);
      if (change.content) this.contents.delete(path);
    }
  }

  private claims(): CacheClaim[] {
    const claims = new Map<string, CacheClaim>();
    const claim = (path: string): CacheClaim => {
      let found = claims.get(path);
      if (!found) {
        found = { path };
        claims.set(path, found);
      }
      return found;
    };
    for (const [path, result] of this.followStats) claim(path).stat = statClaim(result);
    for (const [path, result] of this.leafStats) claim(path).lstat = statClaim(result);
    for (const [path, target] of this.links) claim(path).link = target;
    for (const [path, { entries }] of this.listings) {
      claim(path).listing = entries.map((e) => [e.name, e.mode]);
    }
    for (const [path, { hash }] of this.contents) claim(path).hash = hash;
    return [...claims.values()];
  }

  private replaceStat(stats: Map<string, StatResult>, path: string, now: StatClaim): void {
    if (typeof now !== 'string') {
      stats.set(path, { ok: true, stat: now });
    } else if (now === 'ENOENT' || now === 'ENOTDIR') {
      stats.set(path, { ok: false, errno: HOSTFS_ERRNO[now] });
    } else {
      stats.delete(path);
    }
  }

  private statsFor(follow: boolean): Map<string, StatResult> {
    return follow ? this.followStats : this.leafStats;
  }

  private putListing(dir: string, entries: HostDirEntry[], complete: boolean): void {
    this.listings.set(dir, { entries, names: new Set(entries.map((e) => e.name)), complete });
  }
}
