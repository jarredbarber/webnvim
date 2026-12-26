/**
 * The HOSTFS caches and every rule that fills, snapshots, or updates them.
 * No Emscripten and no network, so that Node can test it.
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

/** A snapshot of claims sent to `/api/fs/revalidate`. */
export interface CacheSnapshot {
  readonly id: number;
  readonly includePlugins: boolean;
  readonly claims: CacheClaim[];
  readonly byPath: ReadonlyMap<string, CacheClaim>;
}

export interface CheckRequestResult {
  /** Snapshot to send to the page now, or `null` if queued or nothing cached. */
  snapshot: CacheSnapshot | null;
  /** Check id that must complete for this caller (`0` if nothing cached). */
  requiredCheckId: number;
  /** Focus ids that completed immediately because nothing was cached. */
  immediateFocusIds: number[];
}

export interface CheckCompleteResult {
  /** Paths whose cached entries were actually modified or removed. */
  affectedPaths: string[];
  /** Highest check id satisfied by this completion (for releasing withheld exits). */
  completedId: number;
  /** Queued check snapshot to send next, if any. */
  nextSnapshot: CacheSnapshot | null;
  /** Focus ids attached to `nextSnapshot`. */
  nextFocusIds: number[];
  /** Focus ids that must resolve immediately (empty queued check or failure). */
  droppedFocusIds: number[];
  /** True when the check failed and the page should schedule a retry. */
  shouldRetry: boolean;
}

type StatResult = { ok: true; stat: HostStat } | { ok: false; errno: number };

interface DirListing {
  entries: HostDirEntry[];
  names: Set<string>;
  /** A complete listing proves that a name which it does not have does not exist. */
  complete: boolean;
}

interface QueuedCheck {
  includePlugins: boolean;
  focusIds: number[];
}

/** `readdir` responses of this length or more can be truncated. */
const MAX_COMPLETE_ENTRIES = 50_000;

function statClaim(result: StatResult): StatClaim {
  if (result.ok) return result.stat;
  return result.errno === HOSTFS_ERRNO.ENOTDIR ? 'ENOTDIR' : 'ENOENT';
}

function statClaimsEqual(a: StatClaim, b: StatClaim): boolean {
  if (a === b) return true;
  if (typeof a === 'string' || typeof b === 'string') return false;
  return (
    a.mode === b.mode &&
    a.rdev === b.rdev &&
    a.ino === b.ino &&
    a.nlink === b.nlink &&
    a.size === b.size &&
    a.blksize === b.blksize &&
    a.blocks === b.blocks &&
    a.atime_ms === b.atime_ms &&
    a.mtime_ms === b.mtime_ms &&
    a.ctime_ms === b.ctime_ms
  );
}

function listingsEqual(entries: HostDirEntry[], claimed: [string, number][]): boolean {
  if (entries.length !== claimed.length) return false;
  for (let i = 0; i < entries.length; i += 1) {
    if (entries[i].name !== claimed[i][0] || entries[i].mode !== claimed[i][1]) {
      return false;
    }
  }
  return true;
}

function normalizeDir(path: string): string {
  if (!path || path === '/') return '/';
  const trimmed = path.replace(/\/+$/, '');
  return trimmed.length === 0 ? '/' : trimmed;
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

export function isPluginPath(path: string, pluginDirs: readonly string[]): boolean {
  for (const dir of pluginDirs) {
    if (isSameOrDescendant(path, dir)) return true;
  }
  return false;
}

/**
 * Whether a host command's `cwd` or any of its `args` names one of `pluginDirs`.
 * Used on command exit to decide whether to include plugin files in revalidation.
 */
export function commandTouchesPluginDir(
  cwd: string,
  args: readonly string[],
  pluginDirs: readonly string[],
  homeDir?: string,
): boolean {
  if (pluginDirs.length === 0) return false;
  const normCwd = normalizeDir(cwd);
  const normHome = homeDir ? normalizeDir(homeDir) : null;
  for (const rawDir of pluginDirs) {
    const dir = normalizeDir(rawDir);
    if (isSameOrDescendant(normCwd, dir)) return true;
    const tildeDir =
      normHome && normHome !== '/' && isSameOrDescendant(dir, normHome)
        ? `~${dir.slice(normHome.length)}`
        : null;
    const relFromCwd =
      dir !== normCwd && isSameOrDescendant(dir, normCwd)
        ? dir.slice(normCwd === '/' ? 1 : normCwd.length + 1)
        : null;
    for (const arg of args) {
      if (arg.includes(dir)) return true;
      if (tildeDir && arg.includes(tildeDir)) return true;
      if (relFromCwd && arg.includes(relFromCwd)) return true;
    }
  }
  return false;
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

/** Reassembles chunked `PROC_REVALIDATE_DATA` frames (which split bodies over 1 MiB). */
export class RevalidateFrameAssembler {
  private readonly chunks = new Map<number, { parts: Uint8Array[]; length: number }>();

  append(id: number, chunk: Uint8Array): void {
    let entry = this.chunks.get(id);
    if (!entry) {
      entry = { parts: [], length: 0 };
      this.chunks.set(id, entry);
    }
    entry.parts.push(chunk);
    entry.length += chunk.length;
  }

  finish(id: number, ok: boolean): CacheChange[] | null {
    const entry = this.chunks.get(id);
    this.chunks.delete(id);
    if (!ok) return null;
    if (!entry || entry.length === 0) return [];
    let body: Uint8Array;
    if (entry.parts.length === 1) {
      body = entry.parts[0];
    } else {
      body = new Uint8Array(entry.length);
      let at = 0;
      for (const part of entry.parts) {
        body.set(part, at);
        at += part.length;
      }
    }
    try {
      const parsed = JSON.parse(new TextDecoder().decode(body)) as unknown;
      return Array.isArray(parsed) ? (parsed as CacheChange[]) : null;
    } catch {
      return null;
    }
  }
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
  private readonly pluginDirs: string[];
  private gen = 0;
  private nextCheckId = 1;
  private inFlight: CacheSnapshot | null = null;
  private queued: QueuedCheck | null = null;
  private stale = false;
  private staleIncludePlugins = false;

  constructor(pluginDirs: readonly string[] = []) {
    this.pluginDirs = pluginDirs.map(normalizeDir);
  }

  /** Changes on every drop or applied change, so that open streams drop their read-ahead window. */
  get generation(): number {
    return this.gen;
  }

  /** True after a failed check or an unchecked connection-loss exit until a check succeeds. */
  get isStale(): boolean {
    return this.stale;
  }

  get hasInFlight(): boolean {
    return this.inFlight !== null;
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

  /** Marks the cache stale after an unchecked exit (e.g. connection loss). */
  markUnchecked(includePlugins = false): void {
    this.stale = true;
    this.staleIncludePlugins ||= includePlugins;
  }

  /**
   * Requests a background revalidation. At most one check is in flight and one is queued.
   * Callers waiting on a command exit receive a `requiredCheckId` that starts at or after now.
   */
  requestCheck(includePlugins: boolean, focusId?: number): CheckRequestResult {
    const wantPlugins = includePlugins || this.staleIncludePlugins;
    if (this.inFlight !== null) {
      if (!this.queued) {
        this.queued = {
          includePlugins: wantPlugins,
          focusIds: focusId !== undefined ? [focusId] : [],
        };
      } else {
        this.queued.includePlugins ||= wantPlugins;
        if (focusId !== undefined) this.queued.focusIds.push(focusId);
      }
      return {
        snapshot: null,
        requiredCheckId: this.nextCheckId,
        immediateFocusIds: [],
      };
    }

    const snapshot = this.takeSnapshot(wantPlugins);
    if (!snapshot) {
      if (wantPlugins || !this.staleIncludePlugins) {
        this.stale = false;
        this.staleIncludePlugins = false;
      }
      return {
        snapshot: null,
        requiredCheckId: 0,
        immediateFocusIds: focusId !== undefined ? [focusId] : [],
      };
    }

    this.inFlight = snapshot;
    return {
      snapshot,
      requiredCheckId: snapshot.id,
      immediateFocusIds: [],
    };
  }

  /** Starts a retry snapshot if the cache is stale and no check is in flight. */
  retryIfStale(): CacheSnapshot | null {
    if (!this.stale || this.inFlight !== null) return null;
    const snapshot = this.takeSnapshot(this.staleIncludePlugins);
    if (!snapshot) {
      this.stale = false;
      this.staleIncludePlugins = false;
      return null;
    }
    this.inFlight = snapshot;
    return snapshot;
  }

  /**
   * Applies the reply for check `id`, or records failure if `changes === null`.
   * Matching entries are replaced/removed; entries changed locally during the check are kept.
   * On failure, cached entries are retained and the cache is marked stale for retry.
   */
  completeCheck(id: number, changes: CacheChange[] | null): CheckCompleteResult {
    if (!this.inFlight || this.inFlight.id !== id) {
      return {
        affectedPaths: [],
        completedId: 0,
        nextSnapshot: null,
        nextFocusIds: [],
        droppedFocusIds: [],
        shouldRetry: false,
      };
    }
    const snapshot = this.inFlight;
    this.inFlight = null;

    if (changes === null) {
      this.stale = true;
      this.staleIncludePlugins ||= snapshot.includePlugins;
      let completedId = id;
      let droppedFocusIds: number[] = [];
      if (this.queued) {
        this.staleIncludePlugins ||= this.queued.includePlugins;
        droppedFocusIds = this.queued.focusIds;
        this.queued = null;
        completedId = this.nextCheckId++;
      }
      return {
        affectedPaths: [],
        completedId,
        nextSnapshot: null,
        nextFocusIds: [],
        droppedFocusIds,
        shouldRetry: true,
      };
    }

    const affectedPaths = this.applyChanges(snapshot.byPath, changes);
    if (affectedPaths.length > 0) {
      this.gen += 1;
    }
    if (snapshot.includePlugins || !this.staleIncludePlugins) {
      this.stale = false;
      this.staleIncludePlugins = false;
    }

    if (this.queued) {
      const queued = this.queued;
      this.queued = null;
      const wantPlugins = queued.includePlugins || this.staleIncludePlugins;
      const nextSnapshot = this.takeSnapshot(wantPlugins);
      if (nextSnapshot) {
        this.inFlight = nextSnapshot;
        return {
          affectedPaths,
          completedId: id,
          nextSnapshot,
          nextFocusIds: queued.focusIds,
          droppedFocusIds: [],
          shouldRetry: false,
        };
      }
      const emptyId = this.nextCheckId++;
      if (wantPlugins || !this.staleIncludePlugins) {
        this.stale = false;
        this.staleIncludePlugins = false;
      }
      return {
        affectedPaths,
        completedId: emptyId,
        nextSnapshot: null,
        nextFocusIds: [],
        droppedFocusIds: queued.focusIds,
        shouldRetry: false,
      };
    }

    return {
      affectedPaths,
      completedId: id,
      nextSnapshot: null,
      nextFocusIds: [],
      droppedFocusIds: [],
      shouldRetry: false,
    };
  }

  private applyChanges(
    claimedByPath: ReadonlyMap<string, CacheClaim>,
    changes: CacheChange[],
  ): string[] {
    const affected: string[] = [];
    for (const change of changes) {
      const { path } = change;
      const claimed = claimedByPath.get(path);
      if (!claimed) continue;
      let applied = false;

      if (change.stat !== undefined && claimed.stat !== undefined) {
        const current = this.followStats.get(path);
        if (current && statClaimsEqual(statClaim(current), claimed.stat)) {
          this.replaceStat(this.followStats, path, change.stat);
          applied = true;
        }
      }
      if (change.lstat !== undefined && claimed.lstat !== undefined) {
        const current = this.leafStats.get(path);
        if (current && statClaimsEqual(statClaim(current), claimed.lstat)) {
          this.replaceStat(this.leafStats, path, change.lstat);
          applied = true;
        }
      }
      if (change.link && claimed.link !== undefined) {
        const current = this.links.get(path);
        if (current !== undefined && current === claimed.link) {
          this.links.delete(path);
          applied = true;
        }
      }
      if (change.listing && claimed.listing !== undefined) {
        const current = this.listings.get(path);
        if (current && listingsEqual(current.entries, claimed.listing)) {
          this.listings.delete(path);
          applied = true;
        }
      }
      if (change.content && claimed.hash !== undefined) {
        const current = this.contents.get(path);
        if (current && current.hash === claimed.hash) {
          this.contents.delete(path);
          applied = true;
        }
      }

      if (applied) {
        affected.push(path);
      }
    }
    return affected;
  }

  private takeSnapshot(includePlugins: boolean): CacheSnapshot | null {
    const byPath = new Map<string, CacheClaim>();
    const include = (path: string): boolean =>
      includePlugins || !isPluginPath(path, this.pluginDirs);
    const claim = (path: string): CacheClaim => {
      let found = byPath.get(path);
      if (!found) {
        found = { path };
        byPath.set(path, found);
      }
      return found;
    };
    for (const [path, result] of this.followStats) {
      if (include(path)) claim(path).stat = statClaim(result);
    }
    for (const [path, result] of this.leafStats) {
      if (include(path)) claim(path).lstat = statClaim(result);
    }
    for (const [path, target] of this.links) {
      if (include(path)) claim(path).link = target;
    }
    for (const [path, { entries }] of this.listings) {
      if (include(path)) claim(path).listing = entries.map((e) => [e.name, e.mode]);
    }
    for (const [path, { hash }] of this.contents) {
      if (include(path)) claim(path).hash = hash;
    }
    if (byPath.size === 0) return null;
    return {
      id: this.nextCheckId++,
      includePlugins,
      claims: [...byPath.values()],
      byPath,
    };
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
