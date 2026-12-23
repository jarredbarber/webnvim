import { test, expect } from '@playwright/test';
import { HOSTFS_ERRNO } from '../src/worker/errno';
import { HostFsCache, type HostStat } from '../src/worker/hostFsCache';

const FILE: HostStat = { mode: 0o100644 };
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

test('a clear can keep the prefetched entries, but not the prefetched missing paths', () => {
  const cache = new HostFsCache();
  cache.seedPrefetch({
    lstats: { '/h/file': FILE },
    stats: { '/h/file': FILE },
    symlinks: { '/h/link': 'file' },
    dirs: { '/h': [{ name: 'file', mode: FILE.mode }] },
    files: { '/h/file': btoa('text') },
    missing: ['/m/gone'],
  });
  cache.putStat('/w/file', true, FILE);

  cache.clear(true);
  expect(cache.stat('/h/file', true)).toEqual({ ok: true, stat: FILE });
  expect(cache.link('/h/link')).toBe('file');
  expect(cache.listing('/h')?.complete).toBe(true);
  expect(new TextDecoder().decode(cache.bytes('/h/file'))).toBe('text');
  expect(cache.stat('/m/gone', true)).toBeUndefined();
  expect(cache.stat('/w/file', true)).toBeUndefined();

  cache.clear();
  expect(cache.stat('/h/file', true)).toBeUndefined();
  expect(cache.bytes('/h/file')).toBeUndefined();
});
