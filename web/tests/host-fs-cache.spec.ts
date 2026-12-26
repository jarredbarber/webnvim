import { test, expect } from '@playwright/test';
import { HOSTFS_ERRNO } from '../src/worker/errno';
import {
  HostFsCache,
  RevalidateFrameAssembler,
  commandTouchesPluginDir,
  type CacheChange,
  type HostStat,
} from '../src/worker/hostFsCache';

const FILE: HostStat = { mode: 0o100644, size: 4, mtime_ms: 1000 };
const FILE_V2: HostStat = { mode: 0o100644, size: 10, mtime_ms: 2000 };
const FILE_LOCAL: HostStat = { mode: 0o100644, size: 7, mtime_ms: 3000 };
const DIR: HostStat = { mode: 0o040755 };
const LINK: HostStat = { mode: 0o120777 };
const ENOENT = { ok: false, errno: HOSTFS_ERRNO.ENOENT };

test('a stat answers both follow values unless the path is a symlink', () => {
  const cache = new HostFsCache();
  cache.putStat('/w/file', true, FILE);
  expect(cache.stat('/w/file', false)).toEqual({ ok: true, stat: FILE });
  cache.putStat('/w/link', false, LINK);
  expect(cache.stat('/w/link', true)).toBeUndefined();

  cache.putStatError('/w/gone', false, HOSTFS_ERRNO.ENOENT);
  expect(cache.stat('/w/gone', true)).toEqual(ENOENT);
  cache.putStatError('/w/dangling', true, HOSTFS_ERRNO.ENOENT);
  expect(cache.stat('/w/dangling', false)).toBeUndefined();
  cache.putStatError('/w/denied', true, HOSTFS_ERRNO.EACCES);
  expect(cache.stat('/w/denied', true)).toBeUndefined();
});

test('a readdir listing seeds its children and proves which names do not exist', () => {
  const cache = new HostFsCache();
  cache.seedListing('/w', [
    { name: 'file', mode: FILE.mode, stat: FILE },
    { name: 'link', mode: LINK.mode, stat: LINK, target_stat: DIR, link_target: 'dir' },
  ]);
  expect(cache.stat('/w/file', true)).toEqual({ ok: true, stat: FILE });
  expect(cache.stat('/w/link', false)).toEqual({ ok: true, stat: LINK });
  expect(cache.stat('/w/link', true)).toEqual({ ok: true, stat: DIR });
  expect(cache.link('/w/link')).toBe('dir');
  expect(cache.stat('/w/other', true)).toEqual(ENOENT);
});

test('a drop removes the path, its descendants on request, and the parent listing', () => {
  const cache = new HostFsCache();
  cache.putStat('/w', false, DIR);
  cache.seedListing('/w', [{ name: 'd', mode: DIR.mode, stat: DIR }]);
  cache.putStat('/w/d/file', true, FILE);
  cache.putStat('/w/dx', true, FILE);
  const before = cache.generation;

  cache.drop('/w/d', true);
  expect(cache.generation).toBeGreaterThan(before);
  expect(cache.stat('/w/d', true)).toBeUndefined();
  expect(cache.stat('/w/d/file', true)).toBeUndefined();
  expect(cache.stat('/w/dx', true)).toEqual({ ok: true, stat: FILE });
  expect(cache.listing('/w')).toBeUndefined();
  expect(cache.stat('/w', true)).toBeUndefined();
  expect(cache.stat('/w', false)).toEqual({ ok: true, stat: DIR });
});

const PREFETCH = {
  lstats: { '/h/file': FILE, '/home/u/.local/share/nvim/lazy/a.lua': FILE },
  stats: { '/h/file': FILE, '/home/u/.local/share/nvim/lazy/a.lua': FILE },
  symlinks: { '/h/link': 'file' },
  dirs: { '/h': [{ name: 'file', mode: FILE.mode }] },
  files: { '/h/file': btoa('text') },
  hashes: { '/h/file': 'abc' },
  missing: ['/m/gone'],
};

test('snapshots filter plugin directories unless includePlugins is true', () => {
  const cache = new HostFsCache(['/home/u/.local/share/nvim', '/home/u/.config/nvim/pack']);
  cache.seedPrefetch(PREFETCH);

  const withoutPlugins = cache.requestCheck(false);
  expect(withoutPlugins.snapshot).not.toBeNull();
  expect(withoutPlugins.snapshot!.claims.map((c) => c.path)).not.toContain(
    '/home/u/.local/share/nvim/lazy/a.lua',
  );
  expect(withoutPlugins.snapshot!.claims.map((c) => c.path)).toContain('/h/file');

  cache.completeCheck(withoutPlugins.snapshot!.id, []);

  const withPlugins = cache.requestCheck(true);
  expect(withPlugins.snapshot).not.toBeNull();
  expect(withPlugins.snapshot!.claims.map((c) => c.path)).toContain(
    '/home/u/.local/share/nvim/lazy/a.lua',
  );
});

test('commandTouchesPluginDir detects cwd and argument references to plugin directories', () => {
  const pluginDirs = ['/home/u/.local/share/nvim', '/home/u/.config/nvim/pack'];
  const home = '/home/u';

  expect(commandTouchesPluginDir('/workspace', ['status'], pluginDirs, home)).toBe(false);
  expect(commandTouchesPluginDir('/home/u', ['ls'], pluginDirs, home)).toBe(false);
  expect(commandTouchesPluginDir('/home/u/.local/share/nvim/lazy/foo', ['pull'], pluginDirs, home)).toBe(true);
  expect(commandTouchesPluginDir('/workspace', ['-C', '/home/u/.local/share/nvim/lazy/foo', 'pull'], pluginDirs, home)).toBe(true);
  expect(commandTouchesPluginDir('/workspace', ['-c', 'echo hi > ~/.local/share/nvim/site/a.lua'], pluginDirs, home)).toBe(true);
  expect(commandTouchesPluginDir('/home/u', ['touch', '.local/share/nvim/site/a.lua'], pluginDirs, home)).toBe(true);
  expect(commandTouchesPluginDir('/workspace', ['/home/u/.config/nvim/pack/x'], pluginDirs, home)).toBe(true);
});

test('at most one check is in flight and one is queued, upgrading includePlugins and collecting focusIds', () => {
  const cache = new HostFsCache(['/home/u/.local/share/nvim']);
  cache.seedPrefetch(PREFETCH);

  const first = cache.requestCheck(false);
  expect(first.snapshot?.id).toBe(1);
  expect(first.requiredCheckId).toBe(1);

  const second = cache.requestCheck(false);
  expect(second.snapshot).toBeNull();
  expect(second.requiredCheckId).toBe(2);

  const third = cache.requestCheck(true, 42);
  expect(third.snapshot).toBeNull();
  expect(third.requiredCheckId).toBe(2);

  const done1 = cache.completeCheck(1, []);
  expect(done1.completedId).toBe(1);
  expect(done1.nextSnapshot?.id).toBe(2);
  expect(done1.nextSnapshot?.includePlugins).toBe(true);
  expect(done1.nextFocusIds).toEqual([42]);

  const done2 = cache.completeCheck(2, []);
  expect(done2.completedId).toBe(2);
  expect(done2.nextSnapshot).toBeNull();
});

test('claim-match guard applies matching changes and drops changes superseded by local writes or deletes', () => {
  const cache = new HostFsCache();
  cache.seedPrefetch({
    lstats: { '/w/external': FILE, '/w/written': FILE, '/w/dropped': FILE, '/w/deleted': FILE },
    stats: { '/w/external': FILE, '/w/written': FILE, '/w/dropped': FILE, '/w/deleted': FILE },
    symlinks: { '/w/link-unchanged': 'a', '/w/link-local': 'a' },
    dirs: { '/w/dir-unchanged': [{ name: 'x', mode: FILE.mode }], '/w/dir-local': [{ name: 'x', mode: FILE.mode }] },
    files: { '/w/external': btoa('v1') },
    hashes: { '/w/external': 'h1' },
  });

  const { snapshot } = cache.requestCheck(true);
  expect(snapshot).not.toBeNull();

  // Simulate local operations while the check is in flight:
  cache.drop('/w/written');
  cache.putStat('/w/written', true, FILE_LOCAL);

  cache.drop('/w/dropped');

  cache.drop('/w/deleted');
  cache.putStatError('/w/deleted', false, HOSTFS_ERRNO.ENOENT);

  cache.putLink('/w/link-local', 'b');
  cache.seedListing('/w/dir-local', [{ name: 'y', mode: FILE.mode }]);

  const genBefore = cache.generation;
  const changes: CacheChange[] = [
    { path: '/w/external', stat: FILE_V2, lstat: FILE_V2, content: true },
    { path: '/w/written', stat: FILE_V2, lstat: FILE_V2 },
    { path: '/w/dropped', stat: FILE_V2, lstat: FILE_V2 },
    { path: '/w/deleted', stat: FILE_V2, lstat: FILE_V2 },
    { path: '/w/link-unchanged', link: true },
    { path: '/w/link-local', link: true },
    { path: '/w/dir-unchanged', listing: true },
    { path: '/w/dir-local', listing: true },
  ];

  const res = cache.completeCheck(snapshot!.id, changes);
  expect(cache.generation).toBeGreaterThan(genBefore);
  expect(res.affectedPaths.sort()).toEqual(['/w/dir-unchanged', '/w/external', '/w/link-unchanged']);

  // Matching entries were updated/removed:
  expect(cache.stat('/w/external', true)).toEqual({ ok: true, stat: FILE_V2 });
  expect(cache.bytes('/w/external')).toBeUndefined();
  expect(cache.link('/w/link-unchanged')).toBeUndefined();
  expect(cache.listing('/w/dir-unchanged')).toBeUndefined();

  // Locally modified/deleted/dropped entries were NOT undone:
  expect(cache.stat('/w/written', true)).toEqual({ ok: true, stat: FILE_LOCAL });
  expect(cache.stat('/w/dropped', true)).toBeUndefined();
  expect(cache.stat('/w/deleted', true)).toEqual(ENOENT);
  expect(cache.link('/w/link-local')).toBe('b');
  expect(cache.listing('/w/dir-local')?.entries.map((e) => e.name)).toEqual(['y']);
});

test('a failed check keeps cached entries, marks cache stale, and retries cleanly', () => {
  const cache = new HostFsCache(['/home/u/.local/share/nvim']);
  cache.seedPrefetch(PREFETCH);

  const { snapshot } = cache.requestCheck(true);
  expect(snapshot).not.toBeNull();

  const failRes = cache.completeCheck(snapshot!.id, null);
  expect(failRes.shouldRetry).toBe(true);
  expect(cache.isStale).toBe(true);
  // Entries are retained on failure (not wiped):
  expect(cache.stat('/h/file', true)).toEqual({ ok: true, stat: FILE });
  expect(cache.link('/h/link')).toBe('file');
  expect(cache.listing('/h')).toBeDefined();
  expect(cache.bytes('/h/file')).toBeDefined();

  // Retry preserves includePlugins=true from the failed check:
  const retry = cache.retryIfStale();
  expect(retry).not.toBeNull();
  expect(retry!.includePlugins).toBe(true);

  const okRes = cache.completeCheck(retry!.id, [{ path: '/h/file', stat: FILE_V2 }]);
  expect(okRes.shouldRetry).toBe(false);
  expect(cache.isStale).toBe(false);
  expect(cache.stat('/h/file', true)).toEqual({ ok: true, stat: FILE_V2 });
  expect(cache.retryIfStale()).toBeNull();
});

test('RevalidateFrameAssembler reassembles multi-chunk (> 1 MiB) payloads cleanly', () => {
  const assembler = new RevalidateFrameAssembler();
  const changes: CacheChange[] = [];
  for (let i = 0; i < 20_000; i += 1) {
    changes.push({ path: `/workspace/dir/sub/file-${String(i).padStart(6, '0')}.txt`, stat: FILE_V2 });
  }
  const encoded = new TextEncoder().encode(JSON.stringify(changes));
  expect(encoded.length).toBeGreaterThan(1 << 20);

  const chunkSize = 1 << 20;
  for (let at = 0; at < encoded.length; at += chunkSize) {
    assembler.append(7, encoded.subarray(at, at + chunkSize));
  }
  const parsed = assembler.finish(7, true);
  expect(parsed).toEqual(changes);

  // Empty data + ok=true -> []
  expect(assembler.finish(8, true)).toEqual([]);

  // Failure returns null even if chunks were buffered
  assembler.append(9, encoded.subarray(0, 100));
  expect(assembler.finish(9, false)).toBeNull();
});
