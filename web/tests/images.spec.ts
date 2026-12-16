import { expect, test, type Page } from '@playwright/test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  openEditor,
  readCanvasPixel,
  runNvimLua,
  startDaemon,
  waitForAnimationsSettled,
} from './helpers';
import { ImageManager, type DecodedImageAsset } from '../src/renderer/imageManager';
import type { WebNvimCore } from '../src/wasm-pkg/webnvim_wasm';
import {
  IMAGE_ACTION_CLEAR,
  IMAGE_ACTION_PLACE,
  IMAGE_ACTION_SYNC,
  IMAGE_ACTION_UPDATE,
  NOTIFY_IMAGE,
  parseImageNotificationPayload,
} from '../src/net/protocol';

async function createColorImageFiles(
  page: Page,
  dir: string,
): Promise<{ png: string; webp: string; jpeg: string; svg: string }> {
  await page.setContent('<canvas id="gen" width="128" height="128"></canvas>');

  const encoded = await page.evaluate(() => {
    const canvas = document.getElementById('gen') as HTMLCanvasElement;
    const ctx = canvas.getContext('2d')!;

    const renderSolid = (fill: string, mime: string): string => {
      ctx.fillStyle = fill;
      ctx.fillRect(0, 0, 128, 128);
      return canvas.toDataURL(mime, 1.0).split(',')[1];
    };

    return {
      pngB64: renderSolid('rgb(0, 220, 80)', 'image/png'),
      webpB64: renderSolid('rgb(240, 180, 0)', 'image/webp'),
      jpegB64: renderSolid('rgb(220, 40, 180)', 'image/jpeg'),
    };
  });

  const png = path.join(dir, 'sample.png');
  const webp = path.join(dir, 'sample.webp');
  const jpeg = path.join(dir, 'sample.jpg');
  const svg = path.join(dir, 'sample.svg');

  fs.writeFileSync(png, Buffer.from(encoded.pngB64, 'base64'));
  fs.writeFileSync(webp, Buffer.from(encoded.webpB64, 'base64'));
  fs.writeFileSync(jpeg, Buffer.from(encoded.jpegB64, 'base64'));
  fs.writeFileSync(
    svg,
    '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" fill="rgb(40,160,255)"/></svg>',
    'utf8',
  );

  return { png, webp, jpeg, svg };
}

test('parseImageNotificationPayload validates actions and normalizes fields', () => {
  expect(NOTIFY_IMAGE).toBe('webnvim_image');
  expect(parseImageNotificationPayload([])).toBeNull();
  expect(parseImageNotificationPayload([{ action: 'unknown' }])).toBeNull();

  const parsed = parseImageNotificationPayload([
    {
      action: IMAGE_ACTION_PLACE,
      image_id: 'img-1',
      win_id: 1000,
      row: 3,
      col: 5,
      width: 12,
      height: 6,
      src: '/tmp/test.png',
      anchor: 'buffer',
      fit: 'contain',
    },
  ]);
  expect(parsed).toEqual({
    action: 'place',
    image_id: 'img-1',
    grid_id: undefined,
    win_id: 1000,
    bufnr: undefined,
    row: 3,
    col: 5,
    width: 12,
    height: 6,
    pixel_width: undefined,
    pixel_height: undefined,
    zindex: undefined,
    src: '/tmp/test.png',
    hash: undefined,
    anchor: 'buffer',
    fit: 'contain',
    topline: undefined,
    leftcol: undefined,
    textoff: undefined,
  });

  const parsedSync = parseImageNotificationPayload([
    {
      action: IMAGE_ACTION_SYNC,
      placements: [
        { action: IMAGE_ACTION_PLACE, image_id: 'keep-1', src: '/tmp/a.png', row: 1 },
        { action: IMAGE_ACTION_SYNC, image_id: 'nested-ignored' },
        { action: 'bad' },
      ],
    },
  ]);
  expect(parsedSync?.action).toBe(IMAGE_ACTION_SYNC);
  expect(parsedSync?.placements).toHaveLength(1);
  expect(parsedSync?.placements?.[0].image_id).toBe('keep-1');
  expect(parseImageNotificationPayload([{ action: IMAGE_ACTION_SYNC, placements: {} }])?.placements).toEqual([]);
});

test('ImageManager applies smooth scroll offset to buffer-anchored images but not grid-anchored images', () => {
  const manager = new ImageManager({ getTargetRasterScale: () => 1 });
  manager.applyPayload({
    action: IMAGE_ACTION_PLACE,
    image_id: 'buf-img',
    grid_id: 1,
    row: 6,
    col: 2,
    width: 4,
    height: 2,
    src: '/tmp/buf.png',
    anchor: 'buffer',
  });
  manager.applyPayload({
    action: IMAGE_ACTION_PLACE,
    image_id: 'grid-img',
    grid_id: 1,
    row: 6,
    col: 8,
    width: 4,
    height: 2,
    src: '/tmp/grid.png',
    anchor: 'grid',
  });

  const mockCore = {
    layer_grid_id: () => 1,
    layer_win_id: () => 1000,
    cell_width: () => 10,
    cell_height: () => 20,
    layer_clip_x: () => 0,
    layer_clip_y: () => 0,
    layer_clip_w: () => 800,
    layer_clip_h: () => 600,
    layer_margin_top: () => 0,
    layer_margin_bottom: () => 0,
    layer_margin_left: () => 0,
    layer_margin_right: () => 0,
    layer_origin_x: () => 0,
    layer_origin_y: () => 0,
    layer_has_viewport: () => true,
    layer_viewport_topline: () => 4,
    layer_scroll_offset_y: () => 35,
    grid_for_win: () => 1,
  } as unknown as WebNvimCore;

  const resolved = manager.resolveForLayer(mockCore, 0, 1);
  const bufImg = resolved.find((i) => i.imageId === 'buf-img')!;
  const gridImg = resolved.find((i) => i.imageId === 'grid-img')!;

  expect(bufImg.screenY).toBe((6 - 4) * 20 + 35);
  expect(gridImg.screenY).toBe(6 * 20);
  manager.dispose();
});

test('ImageManager multi-field clear uses AND semantics', () => {
  const manager = new ImageManager({ getTargetRasterScale: () => 1 });
  manager.applyPayload({
    action: IMAGE_ACTION_PLACE,
    image_id: 'p1',
    bufnr: 1,
    win_id: 1000,
    grid_id: 2,
    src: '/tmp/one.png',
  });
  manager.applyPayload({
    action: IMAGE_ACTION_PLACE,
    image_id: 'p2',
    bufnr: 1,
    win_id: 1001,
    grid_id: 3,
    src: '/tmp/two.png',
  });
  manager.applyPayload({
    action: IMAGE_ACTION_PLACE,
    image_id: 'p3',
    bufnr: 2,
    win_id: 1000,
    grid_id: 3,
    src: '/tmp/three.png',
  });

  // Clearing { bufnr: 1, win_id: 1000 } must remove only p1, keeping p2 and p3
  manager.applyPayload({
    action: IMAGE_ACTION_CLEAR,
    bufnr: 1,
    win_id: 1000,
  });
  expect(manager.placementCount()).toBe(2);
  expect(manager.activeAssetKeys().has('/api/images?path=%2Ftmp%2Fone.png&session=default')).toBe(
    false,
  );
  expect(manager.activeAssetKeys().has('/api/images?path=%2Ftmp%2Ftwo.png&session=default')).toBe(
    true,
  );
  expect(manager.activeAssetKeys().has('/api/images?path=%2Ftmp%2Fthree.png&session=default')).toBe(
    true,
  );

  // Clearing { bufnr: 1, grid_id: 3 } must remove only p2, keeping p3
  manager.applyPayload({
    action: IMAGE_ACTION_CLEAR,
    bufnr: 1,
    grid_id: 3,
  });
  expect(manager.placementCount()).toBe(1);
  expect(manager.activeAssetKeys().has('/api/images?path=%2Ftmp%2Ftwo.png&session=default')).toBe(
    false,
  );
  expect(manager.activeAssetKeys().has('/api/images?path=%2Ftmp%2Fthree.png&session=default')).toBe(
    true,
  );

  manager.dispose();
});

test('ImageManager sync reconciles placements without evicting active assets or firing extra updates', () => {
  let changeCount = 0;
  const manager = new ImageManager({
    getTargetRasterScale: () => 1,
    onChange: () => {
      changeCount += 1;
    },
  });

  manager.applyPayload({
    action: IMAGE_ACTION_PLACE,
    image_id: 'keep',
    grid_id: 1,
    row: 1,
    col: 2,
    width: 4,
    height: 2,
    src: '/tmp/keep.png',
  });
  manager.applyPayload({
    action: IMAGE_ACTION_PLACE,
    image_id: 'stale',
    grid_id: 1,
    row: 5,
    col: 2,
    width: 4,
    height: 2,
    src: '/tmp/stale.png',
  });

  const mockCore = {
    layer_grid_id: () => 1,
    layer_win_id: () => 1000,
    cell_width: () => 10,
    cell_height: () => 20,
    layer_clip_x: () => 0,
    layer_clip_y: () => 0,
    layer_clip_w: () => 800,
    layer_clip_h: () => 600,
    layer_margin_top: () => 0,
    layer_margin_bottom: () => 0,
    layer_margin_left: () => 0,
    layer_margin_right: () => 0,
    layer_origin_x: () => 0,
    layer_origin_y: () => 0,
    layer_has_viewport: () => false,
    layer_viewport_topline: () => 0,
    layer_scroll_offset_y: () => 0,
    grid_for_win: () => 1,
  } as unknown as WebNvimCore;

  const beforeKeep = manager.resolveForLayer(mockCore, 0, 1).find((i) => i.imageId === 'keep')!;
  const beforeVersion = beforeKeep.assetVersion;
  changeCount = 0;

  // Sync removes 'stale', updates 'keep' (same src), and adds 'added' in one atomic notification.
  manager.applyPayload({
    action: IMAGE_ACTION_SYNC,
    placements: [
      {
        action: IMAGE_ACTION_PLACE,
        image_id: 'keep',
        grid_id: 1,
        row: 3,
        col: 4,
        width: 4,
        height: 2,
        src: '/tmp/keep.png',
      },
      {
        action: IMAGE_ACTION_PLACE,
        image_id: 'added',
        grid_id: 1,
        row: 8,
        col: 1,
        width: 4,
        height: 2,
        src: '/tmp/added.png',
      },
    ],
  });

  expect(changeCount).toBe(1);
  expect(manager.placementCount()).toBe(2);
  expect(manager.activeAssetKeys().has('/api/images?path=%2Ftmp%2Fstale.png&session=default')).toBe(
    false,
  );
  expect(manager.activeAssetKeys().has('/api/images?path=%2Ftmp%2Fkeep.png&session=default')).toBe(
    true,
  );
  expect(manager.activeAssetKeys().has('/api/images?path=%2Ftmp%2Fadded.png&session=default')).toBe(
    true,
  );

  const afterResolved = manager.resolveForLayer(mockCore, 0, 1);
  expect(afterResolved.some((i) => i.imageId === 'stale')).toBe(false);
  const afterKeep = afterResolved.find((i) => i.imageId === 'keep')!;
  expect(afterKeep.row).toBe(3);
  expect(afterKeep.col).toBe(4);
  expect(afterKeep.assetVersion).toBe(beforeVersion);

  // Empty sync clears all placements.
  manager.applyPayload({ action: IMAGE_ACTION_SYNC, placements: [] });
  expect(manager.placementCount()).toBe(0);
  expect(manager.activeAssetKeys().size).toBe(0);

  manager.dispose();
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function createSimpleMockCore(): WebNvimCore {
  return {
    layer_grid_id: () => 1,
    layer_win_id: () => 1000,
    cell_width: () => 10,
    cell_height: () => 20,
    layer_clip_x: () => 0,
    layer_clip_y: () => 0,
    layer_clip_w: () => 800,
    layer_clip_h: () => 600,
    layer_margin_top: () => 0,
    layer_margin_bottom: () => 0,
    layer_margin_left: () => 0,
    layer_margin_right: () => 0,
    layer_origin_x: () => 0,
    layer_origin_y: () => 0,
    layer_has_viewport: () => false,
    layer_viewport_topline: () => 0,
    layer_scroll_offset_y: () => 0,
    grid_for_win: () => 1,
  } as unknown as WebNvimCore;
}

test('ImageManager retries error assets on place, update with unchanged src/hash, and sync while deduplicating loading and ready', async () => {
  const origFetch = globalThis.fetch;
  const origCreateImageBitmap = globalThis.createImageBitmap;
  const fetchQueues = new Map<string, Array<Deferred<Response>>>();
  const fetchCounts = new Map<string, number>();
  let closedBitmaps = 0;
  let bitmapSeq = 0;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    fetchCounts.set(url, (fetchCounts.get(url) ?? 0) + 1);
    const deferred = createDeferred<Response>();
    const queue = fetchQueues.get(url) ?? [];
    queue.push(deferred);
    fetchQueues.set(url, queue);
    return deferred.promise;
  }) as typeof fetch;

  globalThis.createImageBitmap = (async () => {
    bitmapSeq += 1;
    return {
      width: 64 + bitmapSeq,
      height: 32 + bitmapSeq,
      close: () => {
        closedBitmaps += 1;
      },
    } as unknown as ImageBitmap;
  }) as typeof createImageBitmap;

  let changeCount = 0;
  const manager = new ImageManager({
    getTargetRasterScale: () => 1,
    onChange: () => {
      changeCount += 1;
    },
  });
  const mockCore = createSimpleMockCore();
  const internalAssets = (manager as unknown as { assets: Map<string, DecodedImageAsset> }).assets;

  try {
    const retryUrl = '/api/images?path=%2Ftmp%2Fretry.png&session=default&v=h1';
    manager.applyPayload({
      action: IMAGE_ACTION_PLACE,
      image_id: 'p1',
      grid_id: 1,
      row: 1,
      col: 1,
      width: 4,
      height: 2,
      src: '/tmp/retry.png',
      hash: 'h1',
    });
    expect(fetchCounts.get(retryUrl)).toBe(1);

    // Concurrent place, update, and sync while status === 'loading' must not trigger duplicate fetches.
    manager.applyPayload({
      action: IMAGE_ACTION_PLACE,
      image_id: 'p1',
      grid_id: 1,
      row: 1,
      col: 2,
      width: 4,
      height: 2,
      src: '/tmp/retry.png',
      hash: 'h1',
    });
    manager.applyPayload({
      action: IMAGE_ACTION_UPDATE,
      image_id: 'p1',
      row: 2,
    });
    manager.applyPayload({
      action: IMAGE_ACTION_SYNC,
      placements: [
        {
          action: IMAGE_ACTION_PLACE,
          image_id: 'p1',
          grid_id: 1,
          row: 2,
          col: 2,
          width: 4,
          height: 2,
          src: '/tmp/retry.png',
          hash: 'h1',
        },
      ],
    });
    expect(fetchCounts.get(retryUrl)).toBe(1);

    // Fail the first fetch -> transitions to 'error'.
    fetchQueues.get(retryUrl)!.shift()!.resolve(new Response('upstream error', { status: 500 }));
    await waitFor(() => internalAssets.get(retryUrl)?.status === 'error');

    const failed = manager.resolveForLayer(mockCore, 0, 1).find((i) => i.imageId === 'p1')!;
    expect(failed.status).toBe('error');
    expect(internalAssets.get(retryUrl)?.error).toBe('upstream error');
    const failedVersion = failed.assetVersion;

    // Update with unchanged src/hash must retry the failed asset.
    changeCount = 0;
    manager.applyPayload({
      action: IMAGE_ACTION_UPDATE,
      image_id: 'p1',
      row: 3,
    });
    expect(fetchCounts.get(retryUrl)).toBe(2);
    expect(changeCount).toBe(1);
    expect(internalAssets.get(retryUrl)?.status).toBe('loading');
    expect(internalAssets.get(retryUrl)?.error).toBeUndefined();

    // Another update while retry is in flight must be deduplicated.
    manager.applyPayload({
      action: IMAGE_ACTION_UPDATE,
      image_id: 'p1',
      src: '/tmp/retry.png',
      hash: 'h1',
      row: 4,
    });
    expect(fetchCounts.get(retryUrl)).toBe(2);

    // Fail the second attempt too, then recover via place.
    fetchQueues.get(retryUrl)!.shift()!.reject(new Error('network down'));
    await waitFor(() => internalAssets.get(retryUrl)?.status === 'error');
    expect(internalAssets.get(retryUrl)?.status).toBe('error');
    expect(internalAssets.get(retryUrl)?.error).toBe('network down');

    manager.applyPayload({
      action: IMAGE_ACTION_PLACE,
      image_id: 'p1',
      grid_id: 1,
      row: 4,
      col: 2,
      width: 4,
      height: 2,
      src: '/tmp/retry.png',
      hash: 'h1',
    });
    expect(fetchCounts.get(retryUrl)).toBe(3);

    fetchQueues.get(retryUrl)!.shift()!.resolve(
      new Response(new Blob(['png-bytes'], { type: 'image/png' }), { status: 200 }),
    );
    await waitFor(() => internalAssets.get(retryUrl)?.status === 'ready');

    const recovered = manager.resolveForLayer(mockCore, 0, 1).find((i) => i.imageId === 'p1')!;
    expect(recovered.status).toBe('ready');
    expect(recovered.drawable).not.toBeNull();
    expect(recovered.assetVersion).toBeGreaterThan(failedVersion);
    expect(internalAssets.get(retryUrl)?.error).toBeUndefined();

    // Repeated place, update, and sync while 'ready' must not refetch.
    manager.applyPayload({
      action: IMAGE_ACTION_PLACE,
      image_id: 'p1',
      grid_id: 1,
      row: 4,
      col: 2,
      src: '/tmp/retry.png',
      hash: 'h1',
    });
    manager.applyPayload({
      action: IMAGE_ACTION_UPDATE,
      image_id: 'p1',
      src: '/tmp/retry.png',
      hash: 'h1',
      row: 5,
    });
    manager.applyPayload({
      action: IMAGE_ACTION_SYNC,
      placements: [
        {
          action: IMAGE_ACTION_PLACE,
          image_id: 'p1',
          grid_id: 1,
          row: 5,
          col: 2,
          src: '/tmp/retry.png',
          hash: 'h1',
        },
      ],
    });
    expect(fetchCounts.get(retryUrl)).toBe(3);

    // Sync retries a failed asset once even when multiple placements reference the same URL.
    const syncUrl = '/api/images?path=%2Ftmp%2Fsync-retry.png&session=default';
    manager.applyPayload({
      action: IMAGE_ACTION_PLACE,
      image_id: 's1',
      grid_id: 1,
      row: 1,
      col: 1,
      src: '/tmp/sync-retry.png',
    });
    fetchQueues.get(syncUrl)!.shift()!.resolve(new Response('fail', { status: 503 }));
    await waitFor(() => internalAssets.get(syncUrl)?.status === 'error');
    expect(internalAssets.get(syncUrl)?.status).toBe('error');

    manager.applyPayload({
      action: IMAGE_ACTION_SYNC,
      placements: [
        {
          action: IMAGE_ACTION_PLACE,
          image_id: 'p1',
          grid_id: 1,
          row: 5,
          col: 2,
          src: '/tmp/retry.png',
          hash: 'h1',
        },
        {
          action: IMAGE_ACTION_PLACE,
          image_id: 's1',
          grid_id: 1,
          row: 1,
          col: 1,
          src: '/tmp/sync-retry.png',
        },
        {
          action: IMAGE_ACTION_PLACE,
          image_id: 's2',
          grid_id: 1,
          row: 6,
          col: 1,
          src: '/tmp/sync-retry.png',
        },
      ],
    });
    expect(fetchCounts.get(syncUrl)).toBe(2);
    expect(fetchCounts.get(retryUrl)).toBe(3);
    fetchQueues.get(syncUrl)!.shift()!.resolve(
      new Response(new Blob(['png-bytes'], { type: 'image/png' }), { status: 200 }),
    );
    await waitFor(() => internalAssets.get(syncUrl)?.status === 'ready');

    const resolvedAfterSync = manager.resolveForLayer(mockCore, 0, 1);
    expect(resolvedAfterSync.find((i) => i.imageId === 's1')?.status).toBe('ready');
    expect(resolvedAfterSync.find((i) => i.imageId === 's2')?.status).toBe('ready');

    // Update with explicit unchanged src and hash recovers an error asset to ready.
    const updateUrl = '/api/images?path=%2Ftmp%2Fupdate-retry.png&session=default&v=h2';
    manager.applyPayload({
      action: IMAGE_ACTION_PLACE,
      image_id: 'u1',
      grid_id: 1,
      row: 2,
      col: 2,
      src: '/tmp/update-retry.png',
      hash: 'h2',
    });
    fetchQueues.get(updateUrl)!.shift()!.resolve(new Response('fail', { status: 502 }));
    await waitFor(() => internalAssets.get(updateUrl)?.status === 'error');
    expect(internalAssets.get(updateUrl)?.status).toBe('error');

    manager.applyPayload({
      action: IMAGE_ACTION_UPDATE,
      image_id: 'u1',
      src: '/tmp/update-retry.png',
      hash: 'h2',
    });
    expect(fetchCounts.get(updateUrl)).toBe(2);
    fetchQueues.get(updateUrl)!.shift()!.resolve(
      new Response(new Blob(['png-bytes'], { type: 'image/png' }), { status: 200 }),
    );
    await waitFor(() => internalAssets.get(updateUrl)?.status === 'ready');
    expect(manager.resolveForLayer(mockCore, 0, 1).find((i) => i.imageId === 'u1')?.status).toBe(
      'ready',
    );
  } finally {
    manager.dispose();
    globalThis.fetch = origFetch;
    globalThis.createImageBitmap = origCreateImageBitmap;
  }

  expect(closedBitmaps).toBe(3);
});

test('ImageManager ignores stale async completions and disposes superseded drawables', async () => {
  const origFetch = globalThis.fetch;
  const origCreateImageBitmap = globalThis.createImageBitmap;
  const pendingFetches: Array<Deferred<Response>> = [];
  const pendingDecodes: Array<Deferred<ImageBitmap>> = [];
  const closedIds: number[] = [];

  globalThis.fetch = (async () => {
    const deferred = createDeferred<Response>();
    pendingFetches.push(deferred);
    return deferred.promise;
  }) as typeof fetch;

  globalThis.createImageBitmap = (async () => {
    const deferred = createDeferred<ImageBitmap>();
    pendingDecodes.push(deferred);
    return deferred.promise;
  }) as typeof createImageBitmap;

  const manager = new ImageManager({ getTargetRasterScale: () => 1 });
  const mockCore = createSimpleMockCore();

  try {
    manager.applyPayload({
      action: IMAGE_ACTION_PLACE,
      image_id: 'stale-race',
      grid_id: 1,
      row: 1,
      col: 1,
      src: '/tmp/stale-race.png',
    });
    expect(pendingFetches).toHaveLength(1);

    // Let fetch #1 resolve so decode #1 is in flight when the placement is cleared and re-placed.
    pendingFetches[0].resolve(new Response(new Blob(['old'], { type: 'image/png' }), { status: 200 }));
    await waitFor(() => pendingDecodes.length === 1);
    expect(pendingDecodes).toHaveLength(1);

    manager.applyPayload({ action: IMAGE_ACTION_CLEAR, image_id: 'stale-race' });
    manager.applyPayload({
      action: IMAGE_ACTION_PLACE,
      image_id: 'stale-race',
      grid_id: 1,
      row: 1,
      col: 1,
      src: '/tmp/stale-race.png',
    });
    expect(pendingFetches).toHaveLength(2);

    pendingFetches[1].resolve(new Response(new Blob(['new'], { type: 'image/png' }), { status: 200 }));
    await waitFor(() => pendingDecodes.length === 2);
    expect(pendingDecodes).toHaveLength(2);

    // Resolve decode #2 first so asset is ready with bitmap #2.
    pendingDecodes[1].resolve({
      width: 32,
      height: 32,
      close: () => {
        closedIds.push(2);
      },
    } as unknown as ImageBitmap);
    await waitFor(() => manager.resolveForLayer(mockCore, 0, 1)[0]?.status === 'ready');

    const readyImg = manager.resolveForLayer(mockCore, 0, 1)[0];
    expect(readyImg.status).toBe('ready');
    const currentVersion = readyImg.assetVersion;
    const currentDrawable = readyImg.drawable;

    // Now let the superseded decode #1 resolve; it must be closed without overwriting the current asset.
    pendingDecodes[0].resolve({
      width: 16,
      height: 16,
      close: () => {
        closedIds.push(1);
      },
    } as unknown as ImageBitmap);
    await waitFor(() => closedIds.includes(1));

    const afterImg = manager.resolveForLayer(mockCore, 0, 1)[0];
    expect(afterImg.status).toBe('ready');
    expect(afterImg.assetVersion).toBe(currentVersion);
    expect(afterImg.drawable).toBe(currentDrawable);
    expect(closedIds).toEqual([1]);
  } finally {
    manager.dispose();
    globalThis.fetch = origFetch;
    globalThis.createImageBitmap = origCreateImageBitmap;
  }

  expect(closedIds).toEqual([1, 2]);
});

test.describe('inline images E2E', () => {
  test.use({ deviceScaleFactor: 2 });

  test('renders retina PNG, WebP, JPEG, and SVG images, tracks scrolling, updates, and clears', async ({
    page,
  }) => {
    const lines = Array.from({ length: 60 }, (_, i) => `line_${String(i).padStart(2, '0')}`).join(
      '\n',
    );
    const daemon = await startDaemon({ initialContent: `${lines}\n` });
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-img-tmp-'));
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    try {
      const assets = await createColorImageFiles(page, daemon.workdir);
      const tempSvg = path.join(tempDir, 'temp-diagram.svg');
      fs.copyFileSync(assets.svg, tempSvg);

      await openEditor(page, daemon.url, { width: 1024, height: 700, expectedText: 'line_00' });

      // Hide ruler/statusline so buffer rows map cleanly and cursor does not cover image centers
      await runNvimLua(
        page,
        [
          'vim.opt.ruler = false; vim.opt.showcmd = false; vim.opt.laststatus = 0;',
          `local img = require('webnvim.image');`,
          `img.place({ id = 'png1', path = '${assets.png.replace(/'/g, "''")}', row = 2, col = 12, width = 8, height = 4 });`,
          `img.place({ id = 'webp1', path = '${assets.webp.replace(/'/g, "''")}', row = 2, col = 24, width = 8, height = 4 });`,
          `img.place({ id = 'jpeg1', path = '${assets.jpeg.replace(/'/g, "''")}', row = 8, col = 12, width = 8, height = 4 });`,
          `img.adapters.snacks_image.place({ id = 'svg1', file = '${tempSvg.replace(/'/g, "''")}', pos = { 9, 24 }, width = 8, height = 4 });`,
        ].join(' '),
      );

      await page.waitForFunction(() => {
        const w = window.__webnvim;
        if (!w || w.animationState().hasActiveAnimations) return false;
        const imgs = w.getImages();
        return (
          imgs.length === 4 && imgs.every((i) => i.status === 'ready' && i.visible === true)
        );
      });

      const initialImages = await page.evaluate(() => ({
        images: window.__webnvim!.getImages(),
        cellHeight: window.__webnvim!.cellHeight(),
        cellWidth: window.__webnvim!.cellWidth(),
      }));

      const byId = new Map(initialImages.images.map((i) => [i.imageId, i]));
      expect(byId.get('png1')!.naturalWidth).toBeGreaterThanOrEqual(128);
      expect(byId.get('webp1')!.naturalWidth).toBeGreaterThanOrEqual(128);
      expect(byId.get('jpeg1')!.naturalWidth).toBeGreaterThanOrEqual(128);
      expect(byId.get('svg1')!.naturalWidth).toBeGreaterThanOrEqual(256);

      // Verify PNG (green), WebP (amber), JPEG (magenta), SVG (cyan) pixels on WebGL2 canvas
      const pngInfo = byId.get('png1')!;
      const pngPx = await readCanvasPixel(
        page,
        pngInfo.screenX + pngInfo.screenW * 0.5,
        pngInfo.screenY + pngInfo.screenH * 0.5,
      );
      expect(pngPx[1]).toBeGreaterThan(190);
      expect(pngPx[0]).toBeLessThan(40);

      const webpInfo = byId.get('webp1')!;
      const webpPx = await readCanvasPixel(
        page,
        webpInfo.screenX + webpInfo.screenW * 0.5,
        webpInfo.screenY + webpInfo.screenH * 0.5,
      );
      expect(webpPx[0]).toBeGreaterThan(200);
      expect(webpPx[1]).toBeGreaterThan(140);
      expect(webpPx[2]).toBeLessThan(50);

      const jpegInfo = byId.get('jpeg1')!;
      const jpegPx = await readCanvasPixel(
        page,
        jpegInfo.screenX + jpegInfo.screenW * 0.5,
        jpegInfo.screenY + jpegInfo.screenH * 0.5,
      );
      expect(jpegPx[0]).toBeGreaterThan(180);
      expect(jpegPx[1]).toBeLessThan(80);
      expect(jpegPx[2]).toBeGreaterThan(140);

      const svgInfo = byId.get('svg1')!;
      const svgPx = await readCanvasPixel(
        page,
        svgInfo.screenX + svgInfo.screenW * 0.5,
        svgInfo.screenY + svgInfo.screenH * 0.5,
      );
      expect(svgPx[0]).toBeLessThan(80);
      expect(svgPx[1]).toBeGreaterThan(130);
      expect(svgPx[2]).toBeGreaterThan(210);

      // Scroll down 4 lines and verify images track viewport topline smoothly
      const prevPngY = pngInfo.screenY;
      const prevJpegY = jpegInfo.screenY;
      await page.keyboard.press('4');
      await page.keyboard.press('Control+e');
      await page.waitForFunction(() => {
        const layers = window.__webnvim?.getLayers() ?? [];
        const splitOrRoot = layers.find((l) => l.gridId === 2) ?? layers[0];
        return splitOrRoot !== undefined && splitOrRoot.viewportTopline >= 4;
      });

      // Wait for smooth scroll animation to settle at the new scroll offset
      await page.waitForFunction(
        ({ id, oldY }) => {
          const w = window.__webnvim;
          if (!w || w.animationState().hasActiveAnimations) return false;
          const img = w.getImages().find((i) => i.imageId === id);
          return img !== undefined && img.screenY < oldY - 10;
        },
        { id: 'jpeg1', oldY: prevJpegY },
      );

      const scrolledImages = await page.evaluate(() => window.__webnvim!.getImages());
      const scrolledJpeg = scrolledImages.find((i) => i.imageId === 'jpeg1')!;
      const scrolledPng = scrolledImages.find((i) => i.imageId === 'png1')!;
      expect(scrolledPng.screenY).toBeLessThan(prevPngY);
      expect(scrolledJpeg.screenY).toBeLessThan(prevJpegY);

      // Verify JPEG pixel moved to the new screenY and old bottom region no longer has magenta
      const movedJpegPx = await readCanvasPixel(
        page,
        scrolledJpeg.screenX + scrolledJpeg.screenW * 0.5,
        scrolledJpeg.screenY + scrolledJpeg.screenH * 0.5,
      );
      expect(movedJpegPx[0]).toBeGreaterThan(180);
      expect(movedJpegPx[2]).toBeGreaterThan(140);

      // Scroll further so png1 (row 2) scrolls completely off the top of the viewport
      await page.keyboard.press('6');
      await page.keyboard.press('Control+e');
      await page.waitForFunction(() => {
        const w = window.__webnvim;
        if (!w || w.animationState().hasActiveAnimations) return false;
        const png = w.getImages().find((i) => i.imageId === 'png1');
        return png !== undefined && png.visible === false;
      });

      // Update placement position and confirm pixel rendering moves accordingly
      await runNvimLua(page, `require('webnvim.image').update('jpeg1', { row = 14, col = 16 })`);
      await page.waitForFunction(() => {
        const w = window.__webnvim;
        if (!w || w.animationState().hasActiveAnimations) return false;
        const j = w.getImages().find((i) => i.imageId === 'jpeg1');
        return j !== undefined && j.row === 14 && j.col === 16 && j.visible === true;
      });
      const updatedJpeg = await page.evaluate(
        () => window.__webnvim!.getImages().find((i) => i.imageId === 'jpeg1')!,
      );
      const updatedJpegPx = await readCanvasPixel(
        page,
        updatedJpeg.screenX + updatedJpeg.screenW * 0.5,
        updatedJpeg.screenY + updatedJpeg.screenH * 0.5,
      );
      expect(updatedJpegPx[0]).toBeGreaterThan(180);
      expect(updatedJpegPx[2]).toBeGreaterThan(140);

      // Clear individual image and confirm removal from canvas
      await runNvimLua(page, `require('webnvim.image').clear('jpeg1')`);
      await page.waitForFunction(
        () => !window.__webnvim?.getImages().some((i) => i.imageId === 'jpeg1'),
      );
      await waitForAnimationsSettled(page);
      const clearedSpot = await readCanvasPixel(
        page,
        updatedJpeg.screenX + updatedJpeg.screenW * 0.5,
        updatedJpeg.screenY + updatedJpeg.screenH * 0.5,
      );
      expect(clearedSpot[2]).toBeLessThan(100);

      // Buffer teardown (:enew + :bdelete!) automatically clears remaining images in that buffer
      await page.keyboard.type(':bdelete!', { delay: 5 });
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => window.__webnvim?.imageCount() === 0);

      expect(pageErrors).toEqual([]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
      await daemon.stop();
    }
  });

  test('clips images cleanly inside split boundaries and composites floating windows in z-order', async ({
    page,
  }) => {
    const lines = Array.from({ length: 30 }, (_, i) => `split_line_${i}`).join('\n');
    const daemon = await startDaemon({ initialContent: `${lines}\n` });
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    try {
      const assets = await createColorImageFiles(page, daemon.workdir);
      await openEditor(page, daemon.url, {
        width: 1024,
        height: 700,
        expectedText: 'split_line_0',
      });

      // Disable backdrop blur for deterministic opaque float pixel check, and create a vertical split
      await page.evaluate(() => window.__webnvim?.setBackdropBlur(false));
      await runNvimLua(
        page,
        [
          'vim.opt.ruler = false; vim.opt.showcmd = false; vim.opt.laststatus = 0;',
          'vim.cmd("vsplit");',
        ].join(' '),
      );

      await page.waitForFunction(() => {
        const layers = window.__webnvim?.getLayers() ?? [];
        return layers.filter((l) => l.kind === 1).length >= 2;
      });

      // Focus left split (`wincmd h`) and place a wide green PNG that intentionally exceeds left split width
      await runNvimLua(
        page,
        [
          'vim.cmd("wincmd h");',
          'local left_win = vim.api.nvim_get_current_win();',
          'vim.g.test_left_win = left_win;',
          'local left_w = vim.api.nvim_win_get_width(left_win);',
          `require('webnvim.image').place({ id = 'wide_split', path = '${assets.png.replace(/'/g, "''")}', win = left_win, row = 2, col = math.max(0, left_w - 8), width = 20, height = 8, fit = 'fill' });`,
        ].join(' '),
      );

      await page.waitForFunction(() => {
        const w = window.__webnvim;
        if (!w || w.animationState().hasActiveAnimations) return false;
        const imgs = w.getImages();
        return imgs.length === 1 && imgs[0].status === 'ready' && imgs[0].visible === true;
      });

      const splitInfo = await page.evaluate(() => {
        const layers = window.__webnvim!.getLayers().filter((l) => l.kind === 1);
        layers.sort((a, b) => a.col - b.col);
        const left = layers[0];
        const right = layers[1];
        const img = window.__webnvim!.getImages()[0];
        return { left, right, img };
      });

      // Image extends past left split's clipX + clipW into right split
      expect(splitInfo.img.screenX + splitInfo.img.screenW).toBeGreaterThan(
        splitInfo.right.clipX + 20,
      );

      // Inside left split: green PNG pixel is rendered
      const insideLeft = await readCanvasPixel(
        page,
        splitInfo.left.clipX + splitInfo.left.clipW - 10,
        splitInfo.img.screenY + splitInfo.img.screenH * 0.5,
      );
      expect(insideLeft[1]).toBeGreaterThan(190);
      expect(insideLeft[0]).toBeLessThan(40);

      // Inside right split (over the clipped overflow region): MUST NOT bleed green PNG!
      const insideRight = await readCanvasPixel(
        page,
        splitInfo.right.clipX + 12,
        splitInfo.img.screenY + splitInfo.img.screenH * 0.5,
      );
      expect(insideRight[1]).toBeLessThan(120);

      // Open a floating window overlapping the left half of `wide_split` and place an SVG inside the float
      await runNvimLua(
        page,
        [
          'local fbuf = vim.api.nvim_create_buf(false, true);',
          'vim.api.nvim_buf_set_lines(fbuf, 0, -1, false, {"FLOAT_TOP", "", "", "", "", ""});',
          'local left_win = vim.g.test_left_win;',
          'local left_w = vim.api.nvim_win_get_width(left_win);',
          'local fwin = vim.api.nvim_open_win(fbuf, false, { relative = "win", win = left_win, row = 1, col = math.max(0, left_w - 10), width = 12, height = 6, zindex = 50 });',
          'vim.g.test_float_win = fwin;',
          `require('webnvim.image').place({ id = 'float_svg', path = '${assets.svg.replace(/'/g, "''")}', win = fwin, row = 2, col = 2, width = 8, height = 3, fit = 'fill' });`,
        ].join(' '),
      );

      await page.waitForFunction(() => {
        const w = window.__webnvim;
        if (!w || w.animationState().hasActiveAnimations) return false;
        const imgs = w.getImages();
        const floatLayer = w.getLayers().find((l) => l.isFloating);
        return (
          floatLayer !== undefined &&
          imgs.length === 2 &&
          imgs.every((i) => i.status === 'ready' && i.visible === true)
        );
      });

      const floatInfo = await page.evaluate(() => {
        const imgs = window.__webnvim!.getImages();
        const floatImg = imgs.find((i) => i.imageId === 'float_svg')!;
        const splitImg = imgs.find((i) => i.imageId === 'wide_split')!;
        return { floatImg, splitImg };
      });

      // Where float SVG overlaps the split PNG, blue/cyan SVG must win in z-order
      const overFloat = await readCanvasPixel(
        page,
        floatInfo.floatImg.screenX + floatInfo.floatImg.screenW * 0.5,
        floatInfo.floatImg.screenY + floatInfo.floatImg.screenH * 0.5,
      );
      expect(overFloat[2]).toBeGreaterThan(200);
      expect(overFloat[0]).toBeLessThan(80);

      // Below the floating window, the unoccluded part of the split's green PNG remains visible
      const belowFloat = await readCanvasPixel(
        page,
        floatInfo.splitImg.clipX + floatInfo.splitImg.clipW - 10,
        floatInfo.splitImg.screenY + floatInfo.splitImg.screenH - 6,
      );
      expect(belowFloat[1]).toBeGreaterThan(190);
      expect(belowFloat[0]).toBeLessThan(40);

      // Close floating window -> float image clears automatically and covered split region shows green PNG again
      await runNvimLua(page, 'vim.api.nvim_win_close(vim.g.test_float_win, true)');
      await page.waitForFunction(
        () => !window.__webnvim?.getImages().some((i) => i.imageId === 'float_svg'),
      );
      await waitForAnimationsSettled(page);

      const uncovered = await readCanvasPixel(
        page,
        floatInfo.floatImg.screenX + floatInfo.floatImg.screenW * 0.5,
        floatInfo.floatImg.screenY + floatInfo.floatImg.screenH * 0.5,
      );
      expect(uncovered[1]).toBeGreaterThan(190);
      expect(uncovered[0]).toBeLessThan(40);

      expect(pageErrors).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });

  test('resyncs active inline images across WebSocket reconnect and browser reload', async ({
    page,
  }) => {
    const lines = Array.from({ length: 60 }, (_, i) => `persist_line_${String(i).padStart(2, '0')}`).join(
      '\n',
    );
    const daemon = await startDaemon({ initialContent: `${lines}\n` });
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-img-resync-'));
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const parsed = new URL(daemon.url);
    const targetHost = parsed.hostname;
    const targetPort = Number(parsed.port);
    let accepting = true;
    const sockets = new Set<net.Socket>();
    const proxyServer = net.createServer((clientSocket) => {
      if (!accepting) {
        clientSocket.destroy();
        return;
      }
      const upstream = net.connect(targetPort, targetHost);
      sockets.add(clientSocket);
      sockets.add(upstream);
      const cleanup = (): void => {
        sockets.delete(clientSocket);
        sockets.delete(upstream);
        clientSocket.destroy();
        upstream.destroy();
      };
      clientSocket.on('error', cleanup);
      upstream.on('error', cleanup);
      clientSocket.on('close', cleanup);
      upstream.on('close', cleanup);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    await new Promise<void>((resolve) => {
      proxyServer.listen(0, '127.0.0.1', () => resolve());
    });
    const proxyPort = (proxyServer.address() as net.AddressInfo).port;
    const proxyUrl = `http://127.0.0.1:${proxyPort}`;

    try {
      const assets = await createColorImageFiles(page, daemon.workdir);
      const tempSvg = path.join(tempDir, 'persist-diagram.svg');
      fs.copyFileSync(assets.svg, tempSvg);

      await openEditor(page, proxyUrl, {
        width: 1024,
        height: 700,
        expectedText: 'persist_line_00',
      });

      await runNvimLua(
        page,
        [
          'vim.opt.ruler = false; vim.opt.showcmd = false; vim.opt.laststatus = 0;',
          `local img = require('webnvim.image');`,
          `img.place({ id = 'persist_png', path = '${assets.png.replace(/'/g, "''")}', row = 2, col = 12, width = 8, height = 4 });`,
          `img.adapters.snacks_image.place({ id = 'persist_svg', file = '${tempSvg.replace(/'/g, "''")}', pos = { 13, 12 }, width = 8, height = 4 });`,
        ].join(' '),
      );

      await page.waitForFunction(() => {
        const w = window.__webnvim;
        if (!w || w.animationState().hasActiveAnimations) return false;
        const imgs = w.getImages();
        return imgs.length === 2 && imgs.every((i) => i.status === 'ready' && i.visible === true);
      });

      // Scroll down 6 lines: persist_png moves off-screen, persist_svg stays visible
      await page.keyboard.press('6');
      await page.keyboard.press('Control+e');
      await page.waitForFunction(() => {
        const w = window.__webnvim;
        if (!w || w.animationState().hasActiveAnimations) return false;
        const imgs = w.getImages();
        const png = imgs.find((i) => i.imageId === 'persist_png');
        const svg = imgs.find((i) => i.imageId === 'persist_svg');
        return png?.visible === false && svg?.visible === true && svg.status === 'ready';
      });

      // 1. Simulate WebSocket drop and automatic reconnect without evicting/refetching active assets
      const imageRequestsDuringReconnect: string[] = [];
      const onRequest = (req: { url: () => string }): void => {
        if (req.url().includes('/api/images')) {
          imageRequestsDuringReconnect.push(req.url());
        }
      };
      page.on('request', onRequest);

      accepting = false;
      for (const s of [...sockets]) {
        s.destroy();
      }
      sockets.clear();
      await page.waitForFunction(() => window.__webnvim?.isConnected() === false);

      // While disconnected, existing rendered placement and decoded asset must stay visible
      const whileDisconnected = await page.evaluate(
        () => window.__webnvim!.getImages().find((i) => i.imageId === 'persist_svg')!,
      );
      expect(whileDisconnected.status).toBe('ready');
      expect(whileDisconnected.visible).toBe(true);

      accepting = true;
      await page.waitForFunction(() => window.__webnvim?.isConnected() === true, {
        timeout: 5000,
      });

      await page.waitForFunction(() => {
        const imgs = window.__webnvim?.getImages() ?? [];
        const svg = imgs.find((i) => i.imageId === 'persist_svg');
        return imgs.length === 2 && svg?.visible === true && svg.status === 'ready';
      });
      page.off('request', onRequest);

      expect(imageRequestsDuringReconnect).toEqual([]);

      // 2. Reload browser page -> creates fresh ImageManager -> UIEnter must resync placements
      await page.reload();
      await page.waitForFunction(() => window.__webnvim?.isConnected() === true);
      await page.waitForFunction(() => {
        const w = window.__webnvim;
        if (!w) return false;
        for (let r = 0; r < w.rows(); r += 1) {
          if (w.getRowText(r).includes('persist_line_06')) return true;
        }
        return false;
      });

      await page.waitForFunction(() => {
        const w = window.__webnvim;
        if (!w || w.animationState().hasActiveAnimations) return false;
        const imgs = w.getImages();
        const png = imgs.find((i) => i.imageId === 'persist_png');
        const svg = imgs.find((i) => i.imageId === 'persist_svg');
        return (
          imgs.length === 2 &&
          png?.status === 'ready' &&
          png.visible === false &&
          svg?.status === 'ready' &&
          svg.visible === true
        );
      });

      const reloadedSvg = await page.evaluate(
        () => window.__webnvim!.getImages().find((i) => i.imageId === 'persist_svg')!,
      );
      const reloadedSvgPx = await readCanvasPixel(
        page,
        reloadedSvg.screenX + reloadedSvg.screenW * 0.5,
        reloadedSvg.screenY + reloadedSvg.screenH * 0.5,
      );
      expect(reloadedSvgPx[0]).toBeLessThan(80);
      expect(reloadedSvgPx[1]).toBeGreaterThan(130);
      expect(reloadedSvgPx[2]).toBeGreaterThan(210);

      // Scroll back to top and confirm persist_png becomes visible and renders green pixels
      await page.locator('#editor-canvas').click();
      await page.keyboard.press('6');
      await page.keyboard.press('Control+y');
      await page.waitForFunction(() => {
        const w = window.__webnvim;
        if (!w || w.animationState().hasActiveAnimations) return false;
        const png = w.getImages().find((i) => i.imageId === 'persist_png');
        return png?.status === 'ready' && png.visible === true;
      });

      const topPng = await page.evaluate(
        () => window.__webnvim!.getImages().find((i) => i.imageId === 'persist_png')!,
      );
      const topPngPx = await readCanvasPixel(
        page,
        topPng.screenX + topPng.screenW * 0.5,
        topPng.screenY + topPng.screenH * 0.5,
      );
      expect(topPngPx[1]).toBeGreaterThan(190);
      expect(topPngPx[0]).toBeLessThan(40);

      expect(pageErrors).toEqual([]);
    } finally {
      for (const s of [...sockets]) {
        s.destroy();
      }
      sockets.clear();
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      fs.rmSync(tempDir, { recursive: true, force: true });
      await daemon.stop();
    }
  });

  test('retries failed /api/images assets on subsequent update and resync until ready and rendered', async ({
    page,
  }) => {
    const lines = Array.from({ length: 30 }, (_, i) => `retry_line_${String(i).padStart(2, '0')}`).join(
      '\n',
    );
    const daemon = await startDaemon({ initialContent: `${lines}\n` });
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    try {
      const assets = await createColorImageFiles(page, daemon.workdir);
      const failPaths = new Set<string>([assets.png, assets.webp]);
      const requestCounts = new Map<string, number>();

      await page.route('**/api/images**', async (route) => {
        const reqUrl = new URL(route.request().url());
        const imgPath = reqUrl.searchParams.get('path') ?? '';
        requestCounts.set(imgPath, (requestCounts.get(imgPath) ?? 0) + 1);
        if (failPaths.has(imgPath)) {
          await route.fulfill({
            status: 500,
            contentType: 'text/plain',
            body: 'simulated transient failure',
          });
          return;
        }
        await route.continue();
      });

      await openEditor(page, daemon.url, {
        width: 1024,
        height: 700,
        expectedText: 'retry_line_00',
      });

      await runNvimLua(
        page,
        [
          'vim.opt.ruler = false; vim.opt.showcmd = false; vim.opt.laststatus = 0;',
          `require('webnvim.image').place({ id = 'retry_png', path = '${assets.png.replace(/'/g, "''")}', row = 2, col = 12, width = 8, height = 4 });`,
        ].join(' '),
      );

      await page.waitForFunction(() => {
        const imgs = window.__webnvim?.getImages() ?? [];
        const img = imgs.find((i) => i.imageId === 'retry_png');
        return img !== undefined && img.status === 'error';
      });
      expect(requestCounts.get(assets.png)).toBe(1);

      // Clear the simulated failure and recover via update with unchanged src/hash.
      failPaths.delete(assets.png);
      await runNvimLua(page, `require('webnvim.image').update('retry_png', { row = 3 })`);

      await page.waitForFunction(() => {
        const w = window.__webnvim;
        if (!w || w.animationState().hasActiveAnimations) return false;
        const img = w.getImages().find((i) => i.imageId === 'retry_png');
        return img !== undefined && img.row === 3 && img.status === 'ready' && img.visible === true;
      });
      expect(requestCounts.get(assets.png)).toBe(2);

      const recoveredPng = await page.evaluate(
        () => window.__webnvim!.getImages().find((i) => i.imageId === 'retry_png')!,
      );
      const pngPx = await readCanvasPixel(
        page,
        recoveredPng.screenX + recoveredPng.screenW * 0.5,
        recoveredPng.screenY + recoveredPng.screenH * 0.5,
      );
      expect(pngPx[1]).toBeGreaterThan(190);
      expect(pngPx[0]).toBeLessThan(40);

      // Place a second image that initially fails, then recover via Lua resync().
      await runNvimLua(
        page,
        `require('webnvim.image').place({ id = 'resync_webp', path = '${assets.webp.replace(/'/g, "''")}', row = 9, col = 12, width = 8, height = 4 });`,
      );

      await page.waitForFunction(() => {
        const imgs = window.__webnvim?.getImages() ?? [];
        const img = imgs.find((i) => i.imageId === 'resync_webp');
        return img !== undefined && img.status === 'error';
      });
      expect(requestCounts.get(assets.webp)).toBe(1);

      failPaths.delete(assets.webp);
      await runNvimLua(page, `require('webnvim.image').resync()`);

      await page.waitForFunction(() => {
        const w = window.__webnvim;
        if (!w || w.animationState().hasActiveAnimations) return false;
        const img = w.getImages().find((i) => i.imageId === 'resync_webp');
        return img !== undefined && img.status === 'ready' && img.visible === true;
      });
      expect(requestCounts.get(assets.webp)).toBe(2);

      const recoveredWebp = await page.evaluate(
        () => window.__webnvim!.getImages().find((i) => i.imageId === 'resync_webp')!,
      );
      const webpPx = await readCanvasPixel(
        page,
        recoveredWebp.screenX + recoveredWebp.screenW * 0.5,
        recoveredWebp.screenY + recoveredWebp.screenH * 0.5,
      );
      expect(webpPx[0]).toBeGreaterThan(200);
      expect(webpPx[1]).toBeGreaterThan(140);
      expect(webpPx[2]).toBeLessThan(50);

      // Calling resync() again while both assets are ready must not re-fetch either asset.
      await runNvimLua(page, `require('webnvim.image').resync()`);
      await page.waitForFunction(() => {
        const imgs = window.__webnvim?.getImages() ?? [];
        return imgs.length === 2 && imgs.every((i) => i.status === 'ready');
      });
      expect(requestCounts.get(assets.png)).toBe(2);
      expect(requestCounts.get(assets.webp)).toBe(2);

      expect(pageErrors).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });
});
