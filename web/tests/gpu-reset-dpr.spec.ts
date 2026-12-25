import { test, expect } from '@playwright/test';
import { WebGL2Renderer } from '../src/renderer';
import {
  enableReadPixels,
  openEditor,
  sampleCanvasCellRects,
  sampleCanvasUniqueColors,
  startDaemon,
  waitForAnimationFrames,
  waitForAnimationsSettled,
  waitForCanvasText,
} from './helpers';

interface MockGpuHarnessOptions {
  width?: number;
  height?: number;
  withEventTarget?: boolean;
}

function createGpuResetMockHarness(options: MockGpuHarnessOptions = {}) {
  const width = options.width ?? 800;
  const height = options.height ?? 600;
  let nextId = 1;
  let contextLost = false;

  const createdPrograms: Array<{ id: number }> = [];
  const deletedPrograms: Array<{ id: number }> = [];
  const createdVaos: Array<{ id: number }> = [];
  const deletedVaos: Array<{ id: number }> = [];
  const createdBuffers: Array<{ id: number }> = [];
  const deletedBuffers: Array<{ id: number }> = [];
  const createdTextures: Array<{ id: number }> = [];
  const deletedTextures: Array<{ id: number }> = [];
  const createdFramebuffers: Array<{ id: number }> = [];
  const deletedFramebuffers: Array<{ id: number }> = [];
  const texImageCalls: Array<{ w: number; h: number }> = [];
  const bufferDataSizes: number[] = [];
  let clearCalls = 0;
  let drawArraysInstancedCalls = 0;

  const canvasListeners = new Map<string, Set<(ev: Event) => void>>();

  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    DYNAMIC_DRAW: 0x88e8,
    STREAM_DRAW: 0x88e0,
    FLOAT: 0x1406,
    TEXTURE_2D: 0x0de1,
    TEXTURE_2D_ARRAY: 0x8c1a,
    FRAMEBUFFER: 0x8d40,
    COLOR_ATTACHMENT0: 0x8ce0,
    TEXTURE0: 0x84c0,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    NEAREST: 0x2600,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    BLEND: 0x0be2,
    SCISSOR_TEST: 0x0c11,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    COLOR_BUFFER_BIT: 0x4000,
    R8: 0x8229,
    RGBA8: 0x8058,
    RGBA: 0x1908,
    RED: 0x1903,
    UNSIGNED_BYTE: 0x1401,
    UNPACK_ALIGNMENT: 0x0cf5,
    TRIANGLE_STRIP: 0x0005,
    isContextLost: () => contextLost,
    createShader: () => (contextLost ? null : { id: nextId++ }),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => !contextLost,
    getShaderInfoLog: () => '',
    deleteShader: () => {},
    createProgram: () => {
      if (contextLost) return null;
      const p = { id: nextId++ };
      createdPrograms.push(p);
      return p;
    },
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => !contextLost,
    getProgramInfoLog: () => '',
    getUniformLocation: () => (contextLost ? null : { id: nextId++ }),
    useProgram: () => {},
    deleteProgram: (p: { id: number } | null) => {
      if (p) deletedPrograms.push(p);
    },
    createVertexArray: () => {
      if (contextLost) return null;
      const v = { id: nextId++ };
      createdVaos.push(v);
      return v;
    },
    bindVertexArray: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    vertexAttribDivisor: () => {},
    deleteVertexArray: (v: { id: number } | null) => {
      if (v) deletedVaos.push(v);
    },
    createBuffer: () => {
      if (contextLost) return null;
      const b = { id: nextId++ };
      createdBuffers.push(b);
      return b;
    },
    bindBuffer: () => {},
    bufferData: (_target: number, data: ArrayBufferView | number) => {
      bufferDataSizes.push(typeof data === 'number' ? data : data.byteLength);
    },
    bufferSubData: () => {},
    deleteBuffer: (b: { id: number } | null) => {
      if (b) deletedBuffers.push(b);
    },
    createTexture: () => {
      if (contextLost) return null;
      const t = { id: nextId++ };
      createdTextures.push(t);
      return t;
    },
    activeTexture: () => {},
    bindTexture: () => {},
    texParameteri: () => {},
    pixelStorei: () => {},
    texImage2D: (
      _target: number,
      _level: number,
      _internalFormat: number,
      texW: number,
      texH: number,
    ) => {
      texImageCalls.push({ w: texW, h: texH });
    },
    texSubImage2D: () => {},
    texImage3D: (
      _target: number,
      _level: number,
      _internalFormat: number,
      texW: number,
      texH: number,
    ) => {
      texImageCalls.push({ w: texW, h: texH });
    },
    texSubImage3D: () => {},
    deleteTexture: (t: { id: number } | null) => {
      if (t) deletedTextures.push(t);
    },
    createFramebuffer: () => {
      if (contextLost) return null;
      const f = { id: nextId++ };
      createdFramebuffers.push(f);
      return f;
    },
    bindFramebuffer: () => {},
    framebufferTexture2D: () => {},
    deleteFramebuffer: (f: { id: number } | null) => {
      if (f) deletedFramebuffers.push(f);
    },
    enable: () => {},
    disable: () => {},
    blendFunc: () => {},
    viewport: () => {},
    scissor: () => {},
    clearColor: () => {},
    clear: () => {
      clearCalls += 1;
    },
    uniform1f: () => {},
    uniform1i: () => {},
    uniform2f: () => {},
    drawArrays: () => {},
    drawArraysInstanced: () => {
      drawArraysInstancedCalls += 1;
    },
  };

  const canvasBase = {
    width,
    height,
    getBoundingClientRect: () => ({ left: 0, top: 0, width, height }),
    getContext: (kind: string) => (kind === 'webgl2' ? gl : null),
  };

  const canvas = (
    options.withEventTarget === false
      ? canvasBase
      : {
          ...canvasBase,
          addEventListener: (type: string, fn: (ev: Event) => void) => {
            if (!canvasListeners.has(type)) canvasListeners.set(type, new Set());
            canvasListeners.get(type)!.add(fn);
          },
          removeEventListener: (type: string, fn: (ev: Event) => void) => {
            canvasListeners.get(type)?.delete(fn);
          },
        }
  ) as unknown as HTMLCanvasElement;

  const dispatchCanvasEvent = (type: string) => {
    const eventObj = {
      type,
      defaultPrevented: false,
      preventDefault() {
        eventObj.defaultPrevented = true;
      },
    };
    for (const fn of [...(canvasListeners.get(type) ?? [])]) {
      fn(eventObj as unknown as Event);
    }
    return { defaultPrevented: eventObj.defaultPrevented };
  };

  return {
    canvas,
    canvasListeners,
    dispatchCanvasEvent,
    setContextLost: (lost: boolean) => {
      contextLost = lost;
    },
    counts: () => ({
      createdPrograms: createdPrograms.length,
      deletedPrograms: deletedPrograms.length,
      createdVaos: createdVaos.length,
      deletedVaos: deletedVaos.length,
      createdBuffers: createdBuffers.length,
      deletedBuffers: deletedBuffers.length,
      createdTextures: createdTextures.length,
      deletedTextures: deletedTextures.length,
      createdFramebuffers: createdFramebuffers.length,
      deletedFramebuffers: deletedFramebuffers.length,
      clearCalls,
      drawArraysInstancedCalls,
    }),
    texImageCalls,
    bufferDataSizes,
  };
}

test('WebGL2Renderer handles webglcontextlost/restored, forces full atlas re-upload, and cleans up listeners', () => {
  const harness = createGpuResetMockHarness();
  const memory = new WebAssembly.Memory({ initial: 4 });
  const floats = new Float32Array(memory.buffer);
  floats.set([0, 0, 10, 18, 0, 0, 0, 1], 0);
  const atlasOffsetBytes = 1024;
  const atlasW = 32;
  const atlasH = 32;

  let atlasDirty = true;
  let atlasNeedsFull = true;

  const fakeCore = {
    default_bg_r: () => 0.1,
    default_bg_g: () => 0.1,
    default_bg_b: () => 0.1,
    atlas_dirty: () => atlasDirty,
    atlas_width: () => atlasW,
    atlas_height: () => atlasH,
    atlas_page_count: () => 1,
    atlas_page_dirty: () => atlasDirty,
    atlas_page_needs_full_upload: () => atlasNeedsFull,
    atlas_page_dirty_y_min: () => 0,
    atlas_page_dirty_y_max: () => atlasH,
    atlas_page_populated_height: () => atlasH,
    atlas_page_ptr: () => atlasOffsetBytes,
    atlas_page_len: () => atlasW * atlasH * 4,
    clear_atlas_dirty: () => {
      atlasDirty = false;
      atlasNeedsFull = false;
    },
    layer_count: () => 1,
    bg_ptr: () => 0,
    bg_len: () => 8,
    glyph_ptr: () => 0,
    glyph_len: () => 0,
    primitive_ptr: () => 0,
    primitive_len: () => 0,
    image_ptr: () => 0,
    image_len: () => 0,
    overlay_ptr: () => 0,
    overlay_len: () => 0,
    is_cursor_animating: () => false,
    cursor_grid: () => 1,
    layer_kind: () => 0,
    layer_has_blend: () => false,
    layer_grid_id: () => 1,
    layer_clip_x: () => 0,
    layer_clip_y: () => 0,
    layer_clip_w: () => 800,
    layer_clip_h: () => 600,
    layer_msg_scrolled: () => false,
    layer_bg_start: () => 0,
    layer_bg_count: () => 1,
    layer_glyph_start: () => 0,
    layer_glyph_count: () => 0,
    layer_primitive_start: () => 0,
    layer_primitive_count: () => 0,
    layer_image_start: () => 0,
    layer_image_count: () => 0,
    layer_overlay_start: () => 0,
    layer_overlay_count: () => 0,
  } as unknown as Parameters<WebGL2Renderer['render']>[0];

  let lostCount = 0;
  let restoredCount = 0;
  const renderer = new WebGL2Renderer(harness.canvas, memory, {
    onContextLost: () => {
      lostCount += 1;
    },
    onContextRestored: () => {
      restoredCount += 1;
    },
  });

  expect(harness.canvasListeners.get('webglcontextlost')?.size).toBe(1);
  expect(harness.canvasListeners.get('webglcontextrestored')?.size).toBe(1);

  // Initial render uploads atlas and allocates unitQuad (32B) + bg VBO (32B)
  renderer.render(fakeCore);
  expect(atlasDirty).toBe(false);
  expect(harness.texImageCalls).toEqual([{ w: 32, h: 32 }]);
  expect(harness.bufferDataSizes).toEqual([32, 32]);
  expect(harness.counts().clearCalls).toBe(1);
  expect(harness.counts().drawArraysInstancedCalls).toBe(1);

  // Simulate context loss
  harness.setContextLost(true);
  const { defaultPrevented } = harness.dispatchCanvasEvent('webglcontextlost');
  expect(defaultPrevented).toBe(true);
  expect(lostCount).toBe(1);

  // No gl.delete* calls on invalidated handles during context loss
  expect(harness.counts().deletedPrograms).toBe(0);
  expect(harness.counts().deletedVaos).toBe(0);
  expect(harness.counts().deletedBuffers).toBe(0);
  expect(harness.counts().deletedTextures).toBe(0);

  // Calling render() while lost must be a safe no-op
  renderer.render(fakeCore);
  expect(harness.counts().clearCalls).toBe(1);
  expect(harness.counts().drawArraysInstancedCalls).toBe(1);

  // Restore context -> resources recreated, onContextRestored called
  harness.setContextLost(false);
  harness.dispatchCanvasEvent('webglcontextrestored');
  expect(restoredCount).toBe(1);
  expect(harness.counts().createdPrograms).toBe(12);
  expect(harness.counts().createdVaos).toBe(14);
  expect(harness.counts().createdBuffers).toBe(14);
  expect(harness.counts().createdTextures).toBe(2);

  // Next render() must force full atlas upload even though core.atlas_dirty() is false,
  // and must re-allocate VBO bufferData cleanly.
  expect(atlasDirty).toBe(false);
  renderer.render(fakeCore);
  expect(harness.texImageCalls).toEqual([
    { w: 32, h: 32 },
    { w: 32, h: 32 },
  ]);
  expect(harness.bufferDataSizes).toEqual([32, 32, 32, 32]);
  expect(harness.counts().clearCalls).toBe(2);
  expect(harness.counts().drawArraysInstancedCalls).toBe(2);

  // dispose() cleans up context listeners and deletes active GL resources
  renderer.dispose();
  expect(harness.canvasListeners.get('webglcontextlost')?.size ?? 0).toBe(0);
  expect(harness.canvasListeners.get('webglcontextrestored')?.size ?? 0).toBe(0);
  expect(harness.counts().deletedPrograms).toBe(6);
  expect(harness.counts().deletedVaos).toBe(7);
  expect(harness.counts().deletedBuffers).toBe(7);
  expect(harness.counts().deletedTextures).toBe(1);
});

test('WebGL2Renderer rebuilds blur FBOs after context loss and skips gl.delete* when disposed while lost', () => {
  const harness = createGpuResetMockHarness();
  const memory = new WebAssembly.Memory({ initial: 4 });
  const floats = new Float32Array(memory.buffer);
  floats.set([0, 0, 800, 600, 0, 0, 0, 1, 10, 10, 100, 100, 0, 0, 1, 1], 0);
  const atlasOffsetBytes = 1024;
  const atlasW = 16;
  const atlasH = 16;
  let atlasDirty = true;

  const fakeCore = {
    default_bg_r: () => 0,
    default_bg_g: () => 0,
    default_bg_b: () => 0,
    atlas_dirty: () => atlasDirty,
    atlas_width: () => atlasW,
    atlas_height: () => atlasH,
    atlas_page_count: () => 1,
    atlas_page_dirty: () => atlasDirty,
    atlas_page_needs_full_upload: () => true,
    atlas_page_dirty_y_min: () => 0,
    atlas_page_dirty_y_max: () => atlasH,
    atlas_page_populated_height: () => atlasH,
    atlas_page_ptr: () => atlasOffsetBytes,
    atlas_page_len: () => atlasW * atlasH * 4,
    clear_atlas_dirty: () => {
      atlasDirty = false;
    },
    layer_count: () => 2,
    bg_ptr: () => 0,
    bg_len: () => 16,
    glyph_ptr: () => 0,
    glyph_len: () => 0,
    primitive_ptr: () => 0,
    primitive_len: () => 0,
    image_ptr: () => 0,
    image_len: () => 0,
    overlay_ptr: () => 0,
    overlay_len: () => 0,
    is_cursor_animating: () => false,
    cursor_grid: () => 1,
    layer_kind: (i: number) => (i === 0 ? 0 : 3),
    layer_has_blend: (i: number) => i === 1,
    layer_grid_id: (i: number) => (i === 0 ? 1 : 5),
    layer_clip_x: (i: number) => (i === 0 ? 0 : 10),
    layer_clip_y: (i: number) => (i === 0 ? 0 : 10),
    layer_clip_w: (i: number) => (i === 0 ? 800 : 100),
    layer_clip_h: (i: number) => (i === 0 ? 600 : 100),
    layer_msg_scrolled: () => false,
    layer_bg_start: (i: number) => i,
    layer_bg_count: () => 1,
    layer_glyph_start: () => 0,
    layer_glyph_count: () => 0,
    layer_primitive_start: () => 0,
    layer_primitive_count: () => 0,
    layer_image_start: () => 0,
    layer_image_count: () => 0,
    layer_overlay_start: () => 0,
    layer_overlay_count: () => 0,
  } as unknown as Parameters<WebGL2Renderer['render']>[0];

  const renderer = new WebGL2Renderer(harness.canvas, memory, { backdropBlur: true });

  // First render allocates 3 blur FBOs + 3 blur textures + 1 atlas texture
  renderer.render(fakeCore);
  expect(harness.counts().createdFramebuffers).toBe(3);
  expect(harness.counts().createdTextures).toBe(4);

  // Context loss clears FBO state without calling gl.delete*
  harness.setContextLost(true);
  harness.dispatchCanvasEvent('webglcontextlost');
  expect(harness.counts().deletedFramebuffers).toBe(0);
  expect(harness.counts().deletedTextures).toBe(0);

  // Restore + render allocates fresh blur FBOs and textures
  harness.setContextLost(false);
  harness.dispatchCanvasEvent('webglcontextrestored');
  renderer.render(fakeCore);
  expect(harness.counts().createdFramebuffers).toBe(6);
  expect(harness.counts().createdTextures).toBe(8);

  // Losing context again and calling dispose() while lost skips gl.delete* and removes listeners
  harness.setContextLost(true);
  harness.dispatchCanvasEvent('webglcontextlost');
  renderer.dispose();
  expect(harness.canvasListeners.get('webglcontextlost')?.size ?? 0).toBe(0);
  expect(harness.canvasListeners.get('webglcontextrestored')?.size ?? 0).toBe(0);
  expect(harness.counts().deletedPrograms).toBe(0);
  expect(harness.counts().deletedFramebuffers).toBe(0);
  expect(harness.counts().deletedTextures).toBe(0);
});

test('WebGL2Renderer detects DPR changes via re-armed matchMedia and window resize fallback, and cleans up on dispose', () => {
  const harness = createGpuResetMockHarness({ withEventTarget: false });
  const memory = new WebAssembly.Memory({ initial: 1 });

  const originalWindow = (globalThis as { window?: unknown }).window;
  const mediaListeners = new Map<string, Set<() => void>>();
  const windowListeners = new Map<string, Set<() => void>>();
  const mockWindow = {
    devicePixelRatio: 1,
    matchMedia: (query: string) => ({
      get matches() {
        return query === `(resolution: ${mockWindow.devicePixelRatio}dppx)`;
      },
      addEventListener: (_type: string, fn: () => void) => {
        if (!mediaListeners.has(query)) mediaListeners.set(query, new Set());
        mediaListeners.get(query)!.add(fn);
      },
      removeEventListener: (_type: string, fn: () => void) => {
        mediaListeners.get(query)?.delete(fn);
      },
    }),
    addEventListener: (type: string, fn: () => void) => {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      windowListeners.get(type)?.delete(fn);
    },
  };

  try {
    (globalThis as { window?: unknown }).window = mockWindow;
    const seenDprs: number[] = [];
    const renderer = new WebGL2Renderer(harness.canvas, memory, {
      onDprChange: (dpr) => seenDprs.push(dpr),
    });

    expect(mediaListeners.get('(resolution: 1dppx)')?.size).toBe(1);
    expect(windowListeners.get('resize')?.size).toBe(1);

    // Window resize without DPR change must not fire onDprChange
    for (const fn of [...(windowListeners.get('resize') ?? [])]) fn();
    expect(seenDprs).toEqual([]);

    // DPR 1 -> 2 via matchMedia change: fires onDprChange(2) and re-arms to 2dppx
    mockWindow.devicePixelRatio = 2;
    for (const fn of [...(mediaListeners.get('(resolution: 1dppx)') ?? [])]) fn();
    expect(seenDprs).toEqual([2]);
    expect(mediaListeners.get('(resolution: 1dppx)')?.size ?? 0).toBe(0);
    expect(mediaListeners.get('(resolution: 2dppx)')?.size).toBe(1);

    // Subsequent window resize at same DPR 2 does not double-fire
    for (const fn of [...(windowListeners.get('resize') ?? [])]) fn();
    expect(seenDprs).toEqual([2]);

    // DPR 2 -> 1.5 via window resize fallback: fires onDprChange(1.5) and re-arms to 1.5dppx
    mockWindow.devicePixelRatio = 1.5;
    for (const fn of [...(windowListeners.get('resize') ?? [])]) fn();
    expect(seenDprs).toEqual([2, 1.5]);
    expect(mediaListeners.get('(resolution: 2dppx)')?.size ?? 0).toBe(0);
    expect(mediaListeners.get('(resolution: 1.5dppx)')?.size).toBe(1);

    // dispose() removes all DPR listeners
    renderer.dispose();
    expect(mediaListeners.get('(resolution: 1.5dppx)')?.size ?? 0).toBe(0);
    expect(windowListeners.get('resize')?.size ?? 0).toBe(0);

    mockWindow.devicePixelRatio = 3;
    for (const fn of [...(windowListeners.get('resize') ?? [])]) fn();
    expect(seenDprs).toEqual([2, 1.5]);
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test('E2E: WebGL context loss and restore redraws editor and renders subsequent edits without page reload', async ({
  page,
}) => {
  const daemon = await startDaemon({
    initialContent: 'alpha beta gamma\nsecond line here\n',
  });
  try {
    await enableReadPixels(page);
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'alpha beta gamma',
      expectedRow: 0,
    });

    let navigationCount = 0;
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) navigationCount += 1;
    });

    const beforeStats = await sampleCanvasUniqueColors(page, {
      x: 0,
      y: 0,
      width: 400,
      height: 120,
    });
    expect(beforeStats.glError).toBe(0);
    expect(beforeStats.uniqueColors).toBeGreaterThan(1);

    const beforeRects = await sampleCanvasCellRects(page, {
      row0: { colStart: 0, rowStart: 0, cols: 16, rows: 1 },
    });
    expect(beforeRects.rects.row0.whitePixels).toBeGreaterThan(0);

    const preRestoreRenderCount = await page.evaluate(
      () => window.__webnvim!.animationState().renderCount,
    );

    // Trigger WebGL context loss and verify preventDefault() was called
    const lossResult = await page.evaluate(
      () =>
        new Promise<{ lostEventFired: boolean; defaultPrevented: boolean; isLost: boolean }>(
          (resolve) => {
            const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement;
            const gl = canvas.getContext('webgl2')!;
            const ext = gl.getExtension('WEBGL_lose_context');
            if (!ext) throw new Error('WEBGL_lose_context unavailable');
            (window as unknown as { __loseExt?: WEBGL_lose_context }).__loseExt = ext;
            canvas.addEventListener(
              'webglcontextlost',
              (ev) => {
                resolve({
                  lostEventFired: true,
                  defaultPrevented: ev.defaultPrevented,
                  isLost: gl.isContextLost(),
                });
              },
              { once: true },
            );
            ext.loseContext();
          },
        ),
    );
    expect(lossResult.lostEventFired).toBe(true);
    expect(lossResult.defaultPrevented).toBe(true);
    expect(lossResult.isLost).toBe(true);

    // Restore context without reloading the page
    const restored = await page.evaluate(
      () =>
        new Promise<{ restoredEventFired: boolean; isLostAfter: boolean }>((resolve) => {
          const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement;
          const gl = canvas.getContext('webgl2')!;
          const ext = (window as unknown as { __loseExt?: WEBGL_lose_context }).__loseExt!;
          canvas.addEventListener(
            'webglcontextrestored',
            () => {
              resolve({
                restoredEventFired: true,
                isLostAfter: gl.isContextLost(),
              });
            },
            { once: true },
          );
          ext.restoreContext();
        }),
    );
    expect(restored.restoredEventFired).toBe(true);
    expect(restored.isLostAfter).toBe(false);

    // Wait for scheduled redraw after context restoration
    await page.waitForFunction(
      (prev) => (window.__webnvim?.animationState().renderCount ?? 0) > prev,
      preRestoreRenderCount,
    );
    await waitForAnimationFrames(page, 2);

    expect(navigationCount).toBe(0);

    const afterRestoreStats = await sampleCanvasUniqueColors(page, {
      x: 0,
      y: 0,
      width: 400,
      height: 120,
    });
    expect(afterRestoreStats.glError).toBe(0);
    expect(afterRestoreStats.uniqueColors).toBeGreaterThan(1);

    const afterRestoreRects = await sampleCanvasCellRects(page, {
      row0: { colStart: 0, rowStart: 0, cols: 16, rows: 1 },
    });
    expect(afterRestoreRects.rects.row0.whitePixels).toBeGreaterThan(0);

    // Type a subsequent edit and verify it renders visibly on screen
    await page.keyboard.type('oTYPED_AFTER_RESTORE');
    await page.keyboard.press('Escape');
    await waitForCanvasText(page, 'TYPED_AFTER_RESTORE');
    await waitForAnimationsSettled(page);

    const editedRow = await page.evaluate(() => window.__webnvim!.cursorRow());
    const afterEditRects = await sampleCanvasCellRects(page, {
      editedRow: { colStart: 0, rowStart: editedRow, cols: 19, rows: 1 },
    });
    expect(afterEditRects.rects.editedRow.whitePixels).toBeGreaterThan(0);
  } finally {
    await daemon.stop();
  }
});

test('E2E: dynamic display scale change updates canvas resolution, font metrics, grid size, and mouse hit-testing', async ({
  page,
}) => {
  const daemon = await startDaemon({
    initialContent: [
      '0123456789abcdefghij',
      'row1_0123456789abcde',
      'row2_0123456789abcde',
      'row3_0123456789abcde',
      '',
    ].join('\n'),
  });
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1024,
      height: 700,
      deviceScaleFactor: 1,
      mobile: false,
    });

    await enableReadPixels(page);
    await openEditor(page, daemon.url, {
      expectedText: '0123456789abcdefghij',
      expectedRow: 0,
    });

    const initial = await page.evaluate(() => {
      const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement;
      const w = window.__webnvim!;
      return {
        dpr: window.devicePixelRatio,
        width: canvas.width,
        height: canvas.height,
        cssWidth: canvas.getBoundingClientRect().width,
        cssHeight: canvas.getBoundingClientRect().height,
        cellWidth: w.cellWidth(),
        cellHeight: w.cellHeight(),
        cols: w.cols(),
        rows: w.rows(),
      };
    });
    expect(initial.dpr).toBe(1);
    expect(initial.width).toBe(1024);
    expect(initial.height).toBe(700);

    // Verify CSS box ResizeObserver does not fire when only DPR changes at fixed 1024x700
    await page.evaluate(() => {
      const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement;
      let count = 0;
      let initialized = false;
      const ro = new ResizeObserver(() => {
        if (!initialized) {
          initialized = true;
          return;
        }
        count += 1;
      });
      ro.observe(canvas);
      (window as unknown as { __dprTestRoCount: () => number; __dprTestRo: ResizeObserver }).__dprTestRo =
        ro;
      (window as unknown as { __dprTestRoCount: () => number }).__dprTestRoCount = () => count;
    });
    await waitForAnimationFrames(page, 2);

    // Change display scale from 1x to 2x at fixed CSS viewport size (1024x700).
    // CDP Emulation.setDeviceMetricsOverride updates devicePixelRatio & matchMedia.matches
    // without dispatching Blink's change/resize event at fixed viewport size; dispatch a
    // window resize event so WebGL2Renderer's DPR watcher handles the scale change without
    // triggering ResizeObserver.
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1024,
      height: 700,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));

    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement | null;
            const w = window.__webnvim;
            if (!canvas || !w) return null;
            return {
              dpr: window.devicePixelRatio,
              width: canvas.width,
              height: canvas.height,
              cols: w.cols(),
              rows: w.rows(),
              expectedCols: Math.max(10, Math.floor(canvas.width / w.cellWidth())),
              expectedRows: Math.max(4, Math.floor(canvas.height / w.cellHeight())),
            };
          }),
        { timeout: 5000 },
      )
      .toMatchObject({
        dpr: 2,
        width: 2048,
        height: 1400,
      });

    await page.waitForFunction(() => {
      const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement | null;
      const w = window.__webnvim;
      if (!canvas || !w) return false;
      const expectedCols = Math.max(10, Math.floor(canvas.width / w.cellWidth()));
      const expectedRows = Math.max(4, Math.floor(canvas.height / w.cellHeight()));
      return w.cols() === expectedCols && w.rows() === expectedRows;
    });
    await waitForAnimationsSettled(page);

    const scaled = await page.evaluate(() => {
      const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement;
      const w = window.__webnvim!;
      return {
        dpr: window.devicePixelRatio,
        width: canvas.width,
        height: canvas.height,
        cssWidth: canvas.getBoundingClientRect().width,
        cssHeight: canvas.getBoundingClientRect().height,
        cellWidth: w.cellWidth(),
        cellHeight: w.cellHeight(),
        cols: w.cols(),
        rows: w.rows(),
      };
    });

    expect(scaled.dpr).toBe(2);
    expect(scaled.cssWidth).toBe(1024);
    expect(scaled.cssHeight).toBe(700);
    expect(scaled.width).toBe(2048);
    expect(scaled.height).toBe(1400);
    expect(scaled.cellWidth).toBeGreaterThan(initial.cellWidth * 1.5);
    expect(scaled.cellHeight).toBeGreaterThan(initial.cellHeight * 1.5);
    expect(scaled.cols).toBe(Math.floor(2048 / scaled.cellWidth));
    expect(scaled.rows).toBe(Math.floor(1400 / scaled.cellHeight));

    const scaledColors = await sampleCanvasUniqueColors(page, {
      x: 0,
      y: 0,
      width: 400,
      height: 160,
    });
    expect(scaledColors.glError).toBe(0);
    expect(scaledColors.uniqueColors).toBeGreaterThan(1);

    // Click at CSS coordinates corresponding to cell (row=2, col=7) at 2x scale
    const target1 = await page.evaluate(() => {
      const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement;
      const rect = canvas.getBoundingClientRect();
      const w = window.__webnvim!;
      const cw = w.cellWidth();
      const ch = w.cellHeight();
      const xPx = 7.5 * cw;
      const yPx = 2.5 * ch;
      const hit = w.hitTest(xPx, yPx);
      return {
        hit,
        clientX: rect.left + xPx / 2,
        clientY: rect.top + yPx / 2,
      };
    });
    expect(target1.hit.row).toBe(2);
    expect(target1.hit.col).toBe(7);

    await page.mouse.click(target1.clientX, target1.clientY);
    await page.waitForFunction(
      () => window.__webnvim?.cursorRow() === 2 && window.__webnvim?.cursorCol() === 7,
    );

    // Change scale again (2x -> 1.5x) to verify listener re-arming and click accuracy
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1024,
      height: 700,
      deviceScaleFactor: 1.5,
      mobile: false,
    });
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));

    await page.waitForFunction(() => {
      const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement | null;
      const w = window.__webnvim;
      if (!canvas || !w) return false;
      const expectedCols = Math.max(10, Math.floor(canvas.width / w.cellWidth()));
      const expectedRows = Math.max(4, Math.floor(canvas.height / w.cellHeight()));
      return (
        window.devicePixelRatio === 1.5 &&
        canvas.width === 1536 &&
        canvas.height === 1050 &&
        w.cols() === expectedCols &&
        w.rows() === expectedRows
      );
    });
    await waitForAnimationsSettled(page);

    const target2 = await page.evaluate(() => {
      const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement;
      const rect = canvas.getBoundingClientRect();
      const w = window.__webnvim!;
      const cw = w.cellWidth();
      const ch = w.cellHeight();
      const xPx = 11.5 * cw;
      const yPx = 1.5 * ch;
      const hit = w.hitTest(xPx, yPx);
      return {
        hit,
        clientX: rect.left + xPx / 1.5,
        clientY: rect.top + yPx / 1.5,
      };
    });
    expect(target2.hit.row).toBe(1);
    expect(target2.hit.col).toBe(11);

    await page.mouse.click(target2.clientX, target2.clientY);
    await page.waitForFunction(
      () => window.__webnvim?.cursorRow() === 1 && window.__webnvim?.cursorCol() === 11,
    );

    const roCount = await page.evaluate(() => {
      const w = window as unknown as {
        __dprTestRoCount: () => number;
        __dprTestRo: ResizeObserver;
      };
      w.__dprTestRo.disconnect();
      return w.__dprTestRoCount();
    });
    expect(roCount).toBe(0);

    await cdp.detach();
  } finally {
    await daemon.stop();
  }
});

test('WebGL2Renderer batches shader compile/link before status checks and cleans up on error', () => {
  const ops: string[] = [];
  let deletedPrograms = 0;
  let deletedShaders = 0;
  let linkCalls = 0;
  let failLinkAt = -1;

  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    TEXTURE_2D_ARRAY: 0x8c1a,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    NEAREST: 0x2600,
    CLAMP_TO_EDGE: 0x812f,
    BLEND: 0x0be2,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    isContextLost: () => false,
    createShader: () => ({}),
    shaderSource: () => {},
    compileShader: () => {
      ops.push('compileShader');
    },
    getShaderParameter: () => {
      ops.push('getShaderParameter');
      return true;
    },
    getShaderInfoLog: () => 'shader error',
    deleteShader: () => {
      deletedShaders += 1;
    },
    createProgram: () => ({}),
    attachShader: () => {},
    linkProgram: () => {
      ops.push('linkProgram');
      linkCalls += 1;
    },
    getProgramParameter: () => {
      ops.push('getProgramParameter');
      return failLinkAt < 0 || ops.filter((o) => o === 'getProgramParameter').length !== failLinkAt;
    },
    getProgramInfoLog: () => 'forced link failure',
    getUniformLocation: () => ({}),
    deleteProgram: () => {
      deletedPrograms += 1;
    },
    createVertexArray: () => ({}),
    bindVertexArray: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    vertexAttribDivisor: () => {},
    createBuffer: () => ({}),
    bindBuffer: () => {},
    bufferData: () => {},
    createTexture: () => ({}),
    bindTexture: () => {},
    texParameteri: () => {},
    bindFramebuffer: () => {},
    useProgram: () => {},
    deleteVertexArray: () => {},
    deleteBuffer: () => {},
    deleteTexture: () => {},
    enable: () => {},
    blendFunc: () => {},
  };

  const canvas = {
    width: 800,
    height: 600,
    getContext: () => gl,
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as HTMLCanvasElement;

  const renderer = new WebGL2Renderer(canvas, new WebAssembly.Memory({ initial: 1 }));
  expect(linkCalls).toBe(6);

  const firstStatusIdx = ops.findIndex(
    (op) => op === 'getShaderParameter' || op === 'getProgramParameter',
  );
  const lastLinkIdx = ops.lastIndexOf('linkProgram');
  expect(firstStatusIdx).toBeGreaterThan(lastLinkIdx);
  expect(ops.filter((op) => op === 'getShaderParameter').length).toBe(0);
  expect(deletedShaders).toBe(12);
  renderer.dispose();

  // Failure path: throws visibly with link log and deletes all 6 programs and 12 shaders
  ops.length = 0;
  deletedPrograms = 0;
  deletedShaders = 0;
  failLinkAt = 3;
  expect(() => new WebGL2Renderer(canvas, new WebAssembly.Memory({ initial: 1 }))).toThrow(
    'forced link failure',
  );
  expect(deletedShaders).toBe(12);
  expect(deletedPrograms).toBe(6);
});

test('WebGL2Renderer releases idle blur FBOs when translucent floats close and reallocates when reopened', () => {
  const harness = createGpuResetMockHarness();
  const memory = new WebAssembly.Memory({ initial: 4 });
  const floats = new Float32Array(memory.buffer);
  floats.set([0, 0, 800, 600, 0, 0, 0, 1, 10, 10, 100, 100, 0, 0, 1, 1], 0);
  let hasFloat = true;

  const fakeCore = {
    default_bg_r: () => 0,
    default_bg_g: () => 0,
    default_bg_b: () => 0,
    atlas_dirty: () => false,
    layer_count: () => (hasFloat ? 2 : 1),
    bg_ptr: () => 0,
    bg_len: () => (hasFloat ? 16 : 8),
    glyph_ptr: () => 0,
    glyph_len: () => 0,
    primitive_ptr: () => 0,
    primitive_len: () => 0,
    image_ptr: () => 0,
    image_len: () => 0,
    overlay_ptr: () => 0,
    overlay_len: () => 0,
    is_cursor_animating: () => false,
    cursor_grid: () => 1,
    layer_kind: (i: number) => (i === 0 ? 0 : 3),
    layer_has_blend: (i: number) => i === 1,
    layer_grid_id: (i: number) => (i === 0 ? 1 : 5),
    layer_clip_x: (i: number) => (i === 0 ? 0 : 10),
    layer_clip_y: (i: number) => (i === 0 ? 0 : 10),
    layer_clip_w: (i: number) => (i === 0 ? 800 : 100),
    layer_clip_h: (i: number) => (i === 0 ? 600 : 100),
    layer_msg_scrolled: () => false,
    layer_bg_start: (i: number) => i,
    layer_bg_count: () => 1,
    layer_glyph_start: () => 0,
    layer_glyph_count: () => 0,
    layer_primitive_start: () => 0,
    layer_primitive_count: () => 0,
    layer_image_start: () => 0,
    layer_image_count: () => 0,
    layer_overlay_start: () => 0,
    layer_overlay_count: () => 0,
  } as unknown as Parameters<WebGL2Renderer['render']>[0];

  const renderer = new WebGL2Renderer(harness.canvas, memory, { backdropBlur: true });

  // Render with translucent float allocates 3 blur FBOs + 3 blur textures (+1 atlas texture)
  renderer.render(fakeCore);
  expect(harness.counts().createdFramebuffers).toBe(3);
  expect(harness.counts().deletedFramebuffers).toBe(0);
  expect(harness.counts().createdTextures).toBe(4);
  expect(harness.counts().deletedTextures).toBe(0);

  // Closing the translucent float releases all 3 blur FBOs and 3 blur textures immediately
  hasFloat = false;
  renderer.render(fakeCore);
  expect(harness.counts().deletedFramebuffers).toBe(3);
  expect(harness.counts().deletedTextures).toBe(3);

  // Subsequent idle frames do not double-delete or reallocate
  renderer.render(fakeCore);
  expect(harness.counts().createdFramebuffers).toBe(3);
  expect(harness.counts().deletedFramebuffers).toBe(3);

  // Reopening a translucent float cleanly reallocates fresh blur FBOs and textures
  hasFloat = true;
  renderer.render(fakeCore);
  expect(harness.counts().createdFramebuffers).toBe(6);
  expect(harness.counts().createdTextures).toBe(7);

  // Dispose frees the active FBOs + atlas texture with zero leaks
  renderer.dispose();
  expect(harness.counts().deletedFramebuffers).toBe(6);
  expect(harness.counts().deletedTextures).toBe(7);
});
