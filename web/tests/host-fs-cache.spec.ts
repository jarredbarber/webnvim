import { test, expect } from '@playwright/test';
import { HOSTFS_ERRNO } from '../src/worker/errno';
import {
  HostFsCache,
  type CacheChange,
  type CacheClaim,
  type HostStat,
} from '../src/worker/hostFsCache';

const FILE: HostStat = { mode: 0o100644 };
const DIR: HostStat = { mode: 0o040755 };
const LINK: HostStat = { mode: 0o120777 };
const ENOENT = { ok: false, errno: HOSTFS_ERRNO.ENOENT };

test('a stat answers both follow values unless the path is a symlink', () => {
  const cache = new HostFsCache(() => null);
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
  const cache = new HostFsCache(() => null);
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
  const cache = new HostFsCache(() => null);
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
  lstats: { '/h/file': FILE },
  stats: { '/h/file': FILE },
  symlinks: { '/h/link': 'file' },
  dirs: { '/h': [{ name: 'file', mode: FILE.mode }] },
  files: { '/h/file': btoa('text') },
  hashes: { '/h/file': 'abc' },
  missing: ['/m/gone'],
};

/** A prefetched cache after a clear, and the claims of each revalidation. */
function staleCache(changes: CacheChange[] | null) {
  const requests: CacheClaim[][] = [];
  const cache = new HostFsCache((claims) => {
    requests.push(claims);
    return changes;
  });
  cache.seedPrefetch(PREFETCH);
  cache.clear();
  cache.clear();
  return { cache, requests };
}

const READS: [string, (cache: HostFsCache) => unknown][] = [
  ['stat', (cache) => cache.stat('/h/file', true)],
  ['link', (cache) => cache.link('/h/link')],
  ['listing', (cache) => cache.listing('/h')],
  ['bytes', (cache) => cache.bytes('/h/file')],
];

for (const [name, read] of READS) {
  test(`the first ${name} after a clear sends every claim in one revalidation`, () => {
    const { cache, requests } = staleCache([]);
    expect(requests).toEqual([]);
    expect(read(cache)).toBeDefined();
    for (const [, other] of READS) expect(other(cache)).toBeDefined();
    expect(requests).toEqual([
      [
        { path: '/h/file', stat: FILE, lstat: FILE, hash: 'abc' },
        { path: '/m/gone', stat: 'ENOENT', lstat: 'ENOENT' },
        { path: '/h/link', link: 'file' },
        { path: '/h', listing: [['file', FILE.mode]] },
      ],
    ]);
  });
}

test('a revalidation replaces changed stats and removes the other changed entries', () => {
  const { cache } = staleCache([
    { path: '/h/file', stat: DIR, lstat: 'EACCES', content: true },
    { path: '/m/gone', stat: FILE, lstat: 'ENOTDIR' },
    { path: '/h/link', link: true },
    { path: '/h', listing: true },
  ]);
  expect(cache.stat('/h/file', true)).toEqual({ ok: true, stat: DIR });
  expect(cache.stat('/h/file', false)).toBeUndefined();
  expect(cache.bytes('/h/file')).toBeUndefined();
  expect(cache.stat('/m/gone', true)).toEqual({ ok: true, stat: FILE });
  expect(cache.stat('/m/gone', false)).toEqual({ ok: false, errno: HOSTFS_ERRNO.ENOTDIR });
  expect(cache.link('/h/link')).toBeUndefined();
  expect(cache.listing('/h')).toBeUndefined();
});

test('nothing stale is returned when the host cannot be asked', () => {
  const { cache } = staleCache(null);
  for (const [, read] of READS) expect(read(cache)).toBeUndefined();
  expect(cache.stat('/m/gone', true)).toBeUndefined();
});
