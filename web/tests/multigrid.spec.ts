import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { WebGL2Renderer } from '../src/renderer/webgl2';
import {
  enableReadPixels,
  openEditor,
  runNvimCommand,
  runNvimLua,
  runNvimRemoteLuaFile,
  startDaemon,
  waitForAnimationsSettled,
} from './helpers';

interface RecordedDraw {
  kind: 'quads' | 'blur' | 'blit';
  count?: number;
  firstRectX?: number;
  scrollOffset?: number;
  texelDir?: [number, number];
  scissorEnabled?: boolean;
  scissorBox?: [number, number, number, number];
}

interface RecordedUpload {
  texImageCalls: Array<{ w: number; h: number }>;
  texSubImageCalls: Array<{ x: number; y: number; w: number; h: number; byteLen: number }>;
  bufferDataSizes: number[];
  bufferSubDataBytes: number[];
}

function createMockWebGL2Harness(width = 800, height = 600) {
  let nextId = 1;
  const programUniforms = new Map<number, string>();
  const uniformLocations = new Map<object, string>();
  let activeProgramId = 0;
  let activeTarget: string = 'screen';
  let activeTexId = 0;
  let activeBufferId = 0;
  const bufferBytes = new Map<number, Uint8Array>();
  const attr1OffsetByBuffer = new Map<number, number>();
  let contextAttrs: WebGLContextAttributes | undefined;
  const texDims = new Map<number, { w: number; h: number }>();
  const fboAttachments = new Map<number, number>();
  let scissorEnabled = false;
  let lastScissorBox: [number, number, number, number] = [0, 0, 0, 0];
  let lastScrollOffset = 0;
  const draws: RecordedDraw[] = [];
  const uploads: RecordedUpload = {
    texImageCalls: [],
    texSubImageCalls: [],
    bufferDataSizes: [],
    bufferSubDataBytes: [],
  };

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
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    TRIANGLE_STRIP: 0x0005,
    createShader: () => ({ id: nextId++ }),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    deleteShader: () => {},
    createProgram: () => ({ id: nextId++ }),
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getUniformLocation: (prog: { id: number }, name: string) => {
      const loc = { id: nextId++ };
      programUniforms.set(prog.id, name);
      uniformLocations.set(loc, name);
      return loc;
    },
    useProgram: (prog: { id: number } | null) => {
      activeProgramId = prog ? prog.id : 0;
    },
    deleteProgram: () => {},
    createVertexArray: () => ({ id: nextId++ }),
    bindVertexArray: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: (
      index: number,
      _size: number,
      _type: number,
      _normalized: boolean,
      _stride: number,
      offset: number,
    ) => {
      if (index === 1 && activeBufferId > 0) {
        attr1OffsetByBuffer.set(activeBufferId, offset);
      }
    },
    vertexAttribDivisor: () => {},
    deleteVertexArray: () => {},
    createBuffer: () => ({ id: nextId++ }),
    bindBuffer: (_target: number, buf: { id: number } | null) => {
      activeBufferId = buf ? buf.id : 0;
    },
    bufferData: (_target: number, data: ArrayBufferView | number) => {
      if (typeof data === 'number') {
        uploads.bufferDataSizes.push(data);
        if (activeBufferId > 0) {
          bufferBytes.set(activeBufferId, new Uint8Array(data));
        }
      } else {
        uploads.bufferDataSizes.push(data.byteLength);
        if (activeBufferId > 0) {
          bufferBytes.set(
            activeBufferId,
            new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)),
          );
        }
      }
    },
    bufferSubData: (_target: number, offset: number, data: ArrayBufferView) => {
      uploads.bufferSubDataBytes.push(data.byteLength);
      if (activeBufferId > 0) {
        const existing = bufferBytes.get(activeBufferId);
        if (existing) {
          const src = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          existing.set(src, offset);
        }
      }
    },
    deleteBuffer: () => {},
    createTexture: () => ({ id: nextId++ }),
    activeTexture: () => {},
    bindTexture: (_target: number, tex: { id: number } | null) => {
      activeTexId = tex ? tex.id : 0;
    },
    texParameteri: () => {},
    pixelStorei: () => {},
    texImage2D: (
      _target: number,
      _level: number,
      _internalFormat: number,
      texW: number,
      texH: number,
    ) => {
      if (activeTexId > 0) {
        texDims.set(activeTexId, { w: texW, h: texH });
      }
      uploads.texImageCalls.push({ w: texW, h: texH });
    },
    texSubImage2D: (
      _target: number,
      _level: number,
      xoffset: number,
      yoffset: number,
      subW: number,
      subH: number,
      _format: number,
      _type: number,
      pixels: ArrayBufferView,
    ) => {
      uploads.texSubImageCalls.push({
        x: xoffset,
        y: yoffset,
        w: subW,
        h: subH,
        byteLen: pixels.byteLength,
      });
    },
    texImage3D: (
      _target: number,
      _level: number,
      _internalFormat: number,
      texW: number,
      texH: number,
    ) => {
      if (activeTexId > 0) {
        texDims.set(activeTexId, { w: texW, h: texH });
      }
      uploads.texImageCalls.push({ w: texW, h: texH });
    },
    texSubImage3D: (
      _target: number,
      _level: number,
      xoffset: number,
      yoffset: number,
      _zoffset: number,
      subW: number,
      subH: number,
      _depth: number,
      _format: number,
      _type: number,
      pixels: ArrayBufferView,
    ) => {
      uploads.texSubImageCalls.push({
        x: xoffset,
        y: yoffset,
        w: subW,
        h: subH,
        byteLen: pixels.byteLength,
      });
    },
    deleteTexture: () => {},
    createFramebuffer: () => ({ id: nextId++ }),
    bindFramebuffer: (_target: number, fbo: { id: number } | null) => {
      activeTarget = fbo ? `fbo:${fbo.id}` : 'screen';
    },
    framebufferTexture2D: (
      _target: number,
      _attachment: number,
      _texTarget: number,
      tex: { id: number } | null,
    ) => {
      if (tex && activeTarget.startsWith('fbo:')) {
        const fboId = Number(activeTarget.slice(4));
        fboAttachments.set(fboId, tex.id);
      }
    },
    deleteFramebuffer: () => {},
    enable: (cap: number) => {
      if (cap === 0x0c11) scissorEnabled = true;
    },
    disable: (cap: number) => {
      if (cap === 0x0c11) scissorEnabled = false;
    },
    blendFunc: () => {},
    viewport: () => {},
    scissor: (x: number, y: number, w: number, h: number) => {
      lastScissorBox = [x, y, w, h];
    },
    clearColor: () => {},
    clear: () => {},
    uniform1i: () => {},
    uniform1f: (loc: object | null, v: number) => {
      if (loc && uniformLocations.get(loc) === 'u_scroll_offset') {
        lastScrollOffset = v;
      }
    },
    uniform2f: (loc: object | null, x: number, y: number) => {
      if (loc && uniformLocations.get(loc) === 'u_texel_dir') {
        draws.push({
          kind: 'blur',
          texelDir: [x, y],
          scissorEnabled,
          scissorBox: [...lastScissorBox] as [number, number, number, number],
        });
      }
    },
    uniform4f: () => {},
    drawArrays: () => {
      if (activeProgramId > 0 && activeTarget === 'screen') {
        draws.push({ kind: 'blit' });
      }
    },
    drawArraysInstanced: (_mode: number, _first: number, _count: number, instanceCount: number) => {
      const buf = activeBufferId > 0 ? bufferBytes.get(activeBufferId) : undefined;
      const offset = attr1OffsetByBuffer.get(activeBufferId) ?? 0;
      const firstRectX =
        buf && buf.byteLength >= offset + 4
          ? new Float32Array(buf.buffer, buf.byteOffset + offset, 1)[0]
          : undefined;
      draws.push({
        kind: 'quads',
        count: instanceCount,
        firstRectX,
        scrollOffset: lastScrollOffset,
      });
    },
  };

  const canvas = {
    width,
    height,
    getBoundingClientRect: () => ({ width: width / 1, height: height / 1 }),
    getContext: (kind: string, attrs?: WebGLContextAttributes) => {
      if (kind !== 'webgl2') return null;
      contextAttrs = attrs;
      return gl;
    },
  } as unknown as HTMLCanvasElement;

  return { canvas, draws, uploads, getContextAttrs: () => contextAttrs };
}

test('WebGL2Renderer blurSceneToOut uses isotropic DPR-scaled offsets and disposeBlurTargets resets dimensions', () => {
  const { canvas, draws } = createMockWebGL2Harness(800, 600);
  const memory = new WebAssembly.Memory({ initial: 1 });
  const memoryFloats = new Float32Array(memory.buffer);
  // Layer 0 bg: [0, 0, 800, 600, 0, 0, 0, 1]; Layer 1 float bg: [10, 10, 100, 100, 0, 0, 1, 1]
  memoryFloats.set([0, 0, 800, 600, 0, 0, 0, 1, 10, 10, 100, 100, 0, 0, 1, 1], 0);

  const fakeCore = {
    default_bg_r: () => 0,
    default_bg_g: () => 0,
    default_bg_b: () => 0,
    atlas_dirty: () => false,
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
    set_metrics: () => {},
    cell_width: () => 9,
    cell_height: () => 18,
  } as unknown as Parameters<WebGL2Renderer['render']>[0];

  const renderer = new WebGL2Renderer(canvas, memory, { backdropBlur: true });

  const originalWindow = (globalThis as { window?: unknown }).window;
  try {
    const testCases = [
      { dpr: 1.0, w: 800, h: 600 },
      { dpr: 2.0, w: 1600, h: 1200 },
      { dpr: 0.5, w: 400, h: 300 },
    ];
    for (const tc of testCases) {
      (globalThis as { window?: unknown }).window = { devicePixelRatio: tc.dpr };
      (canvas as unknown as { getBoundingClientRect: () => { width: number; height: number } })
        .getBoundingClientRect = () => ({ width: 800, height: 600 });
      renderer.measureAndResizeCanvas(fakeCore, 14, 1.25);
      draws.length = 0;
      renderer.render(fakeCore);

      const blurCalls = draws.filter((d) => d.kind === 'blur');
      expect(blurCalls).toHaveLength(2);
      for (const bc of blurCalls) {
        expect(bc.scissorEnabled).toBe(true);
        // Float is 100x100 inside 800x600; blur FBO is half-res (w/2 x h/2),
        // so scissored width/height must stay tightly bounded around the float, never full-viewport.
        expect(bc.scissorBox![2]).toBeLessThan(Math.floor(tc.w / 2));
        expect(bc.scissorBox![3]).toBeLessThan(Math.floor(tc.h / 2));
      }
      const [hX, hY] = blurCalls[0].texelDir!;
      const [vX, vY] = blurCalls[1].texelDir!;
      expect(hY).toBe(0);
      expect(vX).toBe(0);
      // Equal logical-pixel blur radius (1.5 CSS px) horizontally and vertically
      expect(hX * tc.w).toBeCloseTo(1.5 * tc.dpr, 5);
      expect(vY * tc.h).toBeCloseTo(1.5 * tc.dpr, 5);
    }

    const internal = renderer as unknown as {
      fboWidth: number;
      fboHeight: number;
      blurWidth: number;
      blurHeight: number;
    };
    expect(internal.fboWidth).toBe(400);
    expect(internal.fboHeight).toBe(300);
    expect(internal.blurWidth).toBe(200);
    expect(internal.blurHeight).toBe(150);

    // Resizing canvas dimensions while backdropBlur is enabled reallocates FBO targets
    (globalThis as { window?: unknown }).window = { devicePixelRatio: 1.0 };
    (canvas as unknown as { getBoundingClientRect: () => { width: number; height: number } })
      .getBoundingClientRect = () => ({ width: 640, height: 420 });
    renderer.measureAndResizeCanvas(fakeCore, 14, 1.25);
    renderer.render(fakeCore);
    expect(internal.fboWidth).toBe(640);
    expect(internal.fboHeight).toBe(420);
    expect(internal.blurWidth).toBe(320);
    expect(internal.blurHeight).toBe(210);

    renderer.dispose();
    expect(internal.fboWidth).toBe(0);
    expect(internal.fboHeight).toBe(0);
    expect(internal.blurWidth).toBe(0);
    expect(internal.blurHeight).toBe(0);

    // Opaque float (layer_has_blend = false) runs zero blur passes
    const opaqueRenderer = new WebGL2Renderer(canvas, memory, { backdropBlur: true });
    const opaqueCore = {
      ...fakeCore,
      layer_has_blend: () => false,
    } as unknown as Parameters<WebGL2Renderer['render']>[0];
    draws.length = 0;
    opaqueRenderer.render(opaqueCore);
    expect(draws.filter((d) => d.kind === 'blur')).toHaveLength(0);
    opaqueRenderer.dispose();
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test('WebGL2Renderer.render composites interleaved Message and Float layers with deferred cursor order', () => {
  const { canvas, draws } = createMockWebGL2Harness(800, 600);
  const memory = new WebAssembly.Memory({ initial: 1 });
  const f = new Float32Array(memory.buffer);
  // 4 bg quads (each tagged with unique x = 10, 20, 30, 40)
  f.set([10, 0, 100, 100, 0, 0, 0, 1], 0);
  f.set([20, 0, 100, 100, 1, 0, 0, 1], 8);
  f.set([30, 0, 100, 100, 0, 0, 1, 1], 16);
  f.set([40, 0, 100, 100, 0, 1, 0, 1], 24);
  // 1 deferred cursor overlay quad tagged at x = 999
  f.set([999, 0, 10, 18, 1, 1, 1, 1], 32);

  // Layers: Root(1, kind=0), Float(10, kind=3, z=50), Message(3, kind=2, z=200), Float(11, kind=3, z=250)
  const kinds = [0, 3, 2, 3];
  const gridIds = [1, 10, 3, 11];

  const fakeCore = {
    default_bg_r: () => 0,
    default_bg_g: () => 0,
    default_bg_b: () => 0,
    atlas_dirty: () => false,
    layer_count: () => 4,
    bg_ptr: () => 0,
    bg_len: () => 32,
    glyph_ptr: () => 0,
    glyph_len: () => 0,
    primitive_ptr: () => 0,
    primitive_len: () => 0,
    image_ptr: () => 0,
    image_len: () => 0,
    overlay_ptr: () => 32 * 4,
    overlay_len: () => 8,
    is_cursor_animating: () => true,
    cursor_grid: () => 10, // cursor animating on Float(10, z=50)
    layer_kind: (i: number) => kinds[i],
    layer_has_blend: (i: number) => kinds[i] === 3,
    layer_grid_id: (i: number) => gridIds[i],
    layer_clip_x: () => 0,
    layer_clip_y: () => 20,
    layer_clip_w: () => 100,
    layer_clip_h: () => 100,
    layer_msg_scrolled: (i: number) => kinds[i] === 2,
    layer_bg_start: (i: number) => i,
    layer_bg_count: () => 1,
    layer_glyph_start: () => 0,
    layer_glyph_count: () => 0,
    layer_primitive_start: () => 0,
    layer_primitive_count: () => 0,
    layer_image_start: () => 0,
    layer_image_count: () => 0,
    layer_overlay_start: () => 0,
    layer_overlay_count: (i: number) => (gridIds[i] === 10 ? 1 : 0),
  } as unknown as Parameters<WebGL2Renderer['render']>[0];

  const renderer = new WebGL2Renderer(canvas, memory, { backdropBlur: true });
  renderer.render(fakeCore);

  const quadDraws = draws.filter((d) => d.kind === 'quads');
  // Root(10) -> Float50(20) -> Float50 cursor(999) -> Msg200 sep + Msg200(30) -> Float250(40)
  const cursorIdx = quadDraws.findIndex((d) => d.firstRectX === 999);
  const float50Idx = quadDraws.findIndex((d) => d.firstRectX === 20);
  const msg200Idx = quadDraws.findIndex((d) => d.firstRectX === 30);
  const float250Idx = quadDraws.findIndex((d) => d.firstRectX === 40);

  expect(float50Idx).toBeGreaterThan(-1);
  expect(cursorIdx).toBeGreaterThan(float50Idx);
  expect(msg200Idx).toBeGreaterThan(cursorIdx);
  expect(float250Idx).toBeGreaterThan(msg200Idx);
  // Each translucent float blurs once (2 passes) right before its own quads; the message layer never does.
  const sequence = draws.flatMap((d) => {
    if (d.kind === 'blur') return ['blur'];
    return [10, 20, 30, 40, 999].includes(d.firstRectX ?? -1) ? [String(d.firstRectX)] : [];
  });
  expect(sequence).toEqual(['10', 'blur', 'blur', '20', '999', '30', 'blur', 'blur', '40']);
});

test('WebGL2Renderer.measureAndResizeCanvas unifies sub-1x DPR clamping with MIN_DPR = 0.25', () => {
  const { canvas } = createMockWebGL2Harness(800, 600);
  const memory = new WebAssembly.Memory({ initial: 1 });
  const renderer = new WebGL2Renderer(canvas, memory);

  const seenMetricsDpr: number[] = [];
  const fakeCore = {
    set_metrics: (_font: number, _lh: number, dpr: number) => {
      seenMetricsDpr.push(dpr);
    },
    cell_width: () => 5,
    cell_height: () => 10,
  } as unknown as Parameters<WebGL2Renderer['measureAndResizeCanvas']>[0];

  const originalWindow = (globalThis as { window?: unknown }).window;
  try {
    (globalThis as { window?: unknown }).window = { devicePixelRatio: 0.5 };
    const halfDims = renderer.measureAndResizeCanvas(fakeCore, 14, 1.25);
    expect(halfDims.dpr).toBe(0.5);
    expect(halfDims.widthPx).toBe(400);
    expect(halfDims.heightPx).toBe(300);

    (globalThis as { window?: unknown }).window = { devicePixelRatio: 0.1 };
    const clampedDims = renderer.measureAndResizeCanvas(fakeCore, 14, 1.25);
    expect(clampedDims.dpr).toBe(0.25);
    expect(clampedDims.widthPx).toBe(200);
    expect(clampedDims.heightPx).toBe(150);

    expect(seenMetricsDpr).toEqual([0.5, 0.25]);
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test('NormalFloat renders opaque by default under backdropBlur and honors winblend translucency', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const luaPath = path.join(daemon.workdir, 'normalfloat_opacity.lua');
    fs.writeFileSync(
      luaPath,
      [
        'vim.opt.termguicolors = true',
        'vim.opt.cursorline = false',
        'vim.api.nvim_set_hl(0, "Normal", { bg = "#e00000", fg = "#ffffff" })',
        'vim.api.nvim_set_hl(0, "GreenBackdrop", { bg = "#00e000", fg = "#ffffff" })',
        'vim.api.nvim_set_hl(0, "BlueFloat", { bg = "#0000e0", fg = "#ffffff" })',
        'local root_buf = vim.api.nvim_get_current_buf()',
        'local lines = {}',
        'for i = 1, 20 do',
        '  lines[i] = string.rep(" ", 50)',
        'end',
        'vim.api.nvim_buf_set_lines(root_buf, 0, -1, true, lines)',
        'local ns = vim.api.nvim_create_namespace("green_bg")',
        'for r = 0, 19 do',
        '  vim.api.nvim_buf_add_highlight(root_buf, ns, "GreenBackdrop", r, 0, 50)',
        'end',
        'local fbuf = vim.api.nvim_create_buf(false, true)',
        'local flines = {}',
        'for i = 1, 10 do',
        '  flines[i] = (i == 2) and "  FLOAT_TEXT            " or "                        "',
        'end',
        'vim.api.nvim_buf_set_lines(fbuf, 0, -1, true, flines)',
        'local fwin = vim.api.nvim_open_win(fbuf, false, {',
        '  relative = "editor", width = 24, height = 10, row = 4, col = 8,',
        '  anchor = "NW", border = "none", zindex = 50,',
        '})',
        'vim.wo[fwin].winhighlight = "NormalFloat:BlueFloat"',
        '_G.test_fwin = fwin',
      ].join('\n'),
      'utf8',
    );

    await page.setViewportSize({ width: 1024, height: 700 });
    await enableReadPixels(page);
    await openEditor(page, daemon.url);
    await page.evaluate(() => window.__webnvim!.setBackdropBlur(true));
    await page.waitForFunction(() => window.__webnvim?.isBackdropBlurEnabled() === true);

    await runNvimRemoteLuaFile(page, luaPath);
    await page.waitForFunction(() => {
      const api = window.__webnvim;
      if (!api) return false;
      const f = api.getLayers().find((l) => l.isFloating && l.zindex === 50);
      return f !== undefined && api.getGridRowText(f.gridId, 1).includes('FLOAT_TEXT');
    });
    await waitForAnimationsSettled(page);

    const sampleFloatRect = () =>
      page.evaluate(() => {
        const api = window.__webnvim!;
        const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement;
        const gl = canvas.getContext('webgl2')!;
        const cw = api.cellWidth();
        const ch = api.cellHeight();
        const x = Math.floor(14 * cw);
        const yTop = Math.floor(8 * ch);
        const w = Math.max(1, Math.floor(8 * cw));
        const h = Math.max(1, Math.floor(3 * ch));
        const yBottom = Math.max(0, canvas.height - (yTop + h));
        const buf = new Uint8Array(w * h * 4);
        gl.readPixels(x, yBottom, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);

        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        const count = w * h;
        for (let i = 0; i < buf.length; i += 4) {
          sumR += buf[i];
          sumG += buf[i + 1];
          sumB += buf[i + 2];
        }
        return {
          glError: gl.getError(),
          avgR: sumR / count,
          avgG: sumG / count,
          avgB: sumB / count,
        };
      });

    // With winblend = 0 (default), NormalFloat renders fully opaque even with backdropBlur enabled
    const defaultOpaqueStats = await sampleFloatRect();
    expect(defaultOpaqueStats.glError).toBe(0);
    expect(defaultOpaqueStats.avgR).toBeLessThan(10);
    expect(defaultOpaqueStats.avgG).toBeLessThan(10);
    expect(defaultOpaqueStats.avgB).toBeGreaterThan(205);

    // Setting winblend = 15 yields single-pass (1 - 0.85) * 224 green bleed and 0.85 * 224 blue
    await runNvimLua(page, 'vim.wo[_G.test_fwin].winblend = 15; vim.cmd("redraw")');
    await waitForAnimationsSettled(page);
    const blurStats = await sampleFloatRect();
    expect(blurStats.glError).toBe(0);
    expect(blurStats.avgR).toBeLessThan(10);
    expect(blurStats.avgG).toBeGreaterThan(22);
    expect(blurStats.avgG).toBeLessThan(55);
    expect(blurStats.avgB).toBeGreaterThan(170);
    expect(blurStats.avgB).toBeLessThan(215);

    // Resetting winblend = 0 restores opaque blue
    await runNvimLua(page, 'vim.wo[_G.test_fwin].winblend = 0; vim.cmd("redraw")');
    await waitForAnimationsSettled(page);
    const restoredOpaqueStats = await sampleFloatRect();
    expect(restoredOpaqueStats.glError).toBe(0);
    expect(restoredOpaqueStats.avgG).toBeLessThan(10);
    expect(restoredOpaqueStats.avgB).toBeGreaterThan(205);
  } finally {
    await daemon.stop();
  }
});

test('ZenMode fullscreen backdrop + centered editor float render opaque with zero bleed, shadow, or synthetic border', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const luaPath = path.join(daemon.workdir, 'zenmode_floats.lua');
    fs.writeFileSync(
      luaPath,
      [
        'vim.opt.termguicolors = true',
        'vim.opt.cursorline = false',
        'vim.api.nvim_set_hl(0, "Normal", { bg = "#00e000", fg = "#ffffff" })',
        'vim.api.nvim_set_hl(0, "GreenRoot", { bg = "#00e000", fg = "#ffffff" })',
        'vim.api.nvim_set_hl(0, "ZenBgDark", { bg = "#1a1b26", fg = "#c0caf5" })',
        'local root_buf = vim.api.nvim_get_current_buf()',
        'local cols = vim.o.columns',
        'local lines_count = vim.o.lines',
        'local root_lines = {}',
        'for i = 1, lines_count do',
        '  root_lines[i] = string.rep("X", cols)',
        'end',
        'vim.api.nvim_buf_set_lines(root_buf, 0, -1, true, root_lines)',
        'local ns = vim.api.nvim_create_namespace("green_root")',
        'for r = 0, lines_count - 1 do',
        '  vim.api.nvim_buf_add_highlight(root_buf, ns, "GreenRoot", r, 0, cols)',
        'end',
        'local bg_buf = vim.api.nvim_create_buf(false, true)',
        'local bg_win = vim.api.nvim_open_win(bg_buf, false, {',
        '  relative = "editor", width = cols, height = lines_count, row = 0, col = 0,',
        '  anchor = "NW", border = "none", zindex = 40,',
        '})',
        'vim.wo[bg_win].winhighlight = "NormalFloat:ZenBgDark"',
        'vim.wo[bg_win].winblend = 0',
        'local zen_buf = vim.api.nvim_create_buf(false, true)',
        'local zen_lines = {}',
        'for i = 1, lines_count - 2 do',
        '  zen_lines[i] = (i == 3) and "  ZEN_MODE_ACTIVE" or ""',
        'end',
        'vim.api.nvim_buf_set_lines(zen_buf, 0, -1, true, zen_lines)',
        'local zen_col = math.floor((cols - 40) / 2)',
        'local zen_win = vim.api.nvim_open_win(zen_buf, false, {',
        '  relative = "editor", width = 40, height = lines_count - 2, row = 1, col = zen_col,',
        '  anchor = "NW", border = "none", zindex = 50,',
        '})',
        'vim.wo[zen_win].winhighlight = "NormalFloat:ZenBgDark"',
        'vim.wo[zen_win].winblend = 0',
        '_G.test_zen_col = zen_col',
      ].join('\n'),
      'utf8',
    );

    await page.setViewportSize({ width: 1024, height: 700 });
    await enableReadPixels(page);
    await openEditor(page, daemon.url);
    await page.evaluate(() => window.__webnvim!.setBackdropBlur(true));
    await page.waitForFunction(() => window.__webnvim?.isBackdropBlurEnabled() === true);

    await runNvimRemoteLuaFile(page, luaPath);
    await page.waitForFunction(() => {
      const api = window.__webnvim;
      if (!api) return false;
      const bg = api.getLayers().find((l) => l.isFloating && l.zindex === 40);
      const zen = api.getLayers().find((l) => l.isFloating && l.zindex === 50);
      return (
        bg !== undefined &&
        zen !== undefined &&
        api.getGridRowText(zen.gridId, 2).includes('ZEN_MODE_ACTIVE')
      );
    });
    await waitForAnimationsSettled(page);

    const stats = await page.evaluate(() => {
      const api = window.__webnvim!;
      const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement;
      const gl = canvas.getContext('webgl2')!;
      const zen = api.getLayers().find((l) => l.isFloating && l.zindex === 50)!;
      const dpr = Math.max(1, window.devicePixelRatio || 1);
      const cw = api.cellWidth();
      const ch = api.cellHeight();

      const sampleRect = (x: number, yTop: number, w: number, h: number) => {
        const yBottom = Math.max(0, canvas.height - (yTop + h));
        const buf = new Uint8Array(w * h * 4);
        gl.readPixels(x, yBottom, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        let maxR = 0;
        let maxG = 0;
        let maxB = 0;
        let minB = 255;
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        const count = w * h;
        for (let i = 0; i < buf.length; i += 4) {
          sumR += buf[i];
          sumG += buf[i + 1];
          sumB += buf[i + 2];
          if (buf[i] > maxR) maxR = buf[i];
          if (buf[i + 1] > maxG) maxG = buf[i + 1];
          if (buf[i + 2] > maxB) maxB = buf[i + 2];
          if (buf[i + 2] < minB) minB = buf[i + 2];
        }
        return {
          avgR: sumR / count,
          avgG: sumG / count,
          avgB: sumB / count,
          maxR,
          maxG,
          maxB,
          minB,
        };
      };

      const margin = sampleRect(
        Math.floor(2 * cw),
        Math.floor(5 * ch),
        Math.max(4, Math.floor(6 * cw)),
        Math.max(4, Math.floor(4 * ch)),
      );
      const zenOriginX = Math.round(zen.clipX);
      const zenOriginY = Math.round(zen.clipY);
      const borderBand = Math.max(2, Math.round(dpr * 2));
      const leftPerimeter = sampleRect(
        Math.max(0, zenOriginX - borderBand),
        zenOriginY + Math.floor(ch),
        borderBand,
        Math.max(4, Math.floor(4 * ch)),
      );
      const rightShadowBand = sampleRect(
        Math.min(canvas.width - 8, zenOriginX + Math.round(zen.clipW)),
        zenOriginY + Math.floor(2 * ch),
        Math.max(4, Math.round(8 * dpr)),
        Math.max(4, Math.floor(4 * ch)),
      );
      return { glError: gl.getError(), margin, leftPerimeter, rightShadowBand };
    });

    expect(stats.glError).toBe(0);
    // ZenBgDark is #1a1b26 -> rgb(26, 27, 38): zero blurred green (#00e000) bleed in outer margin
    expect(stats.margin.avgR).toBeGreaterThan(22);
    expect(stats.margin.avgR).toBeLessThan(31);
    expect(stats.margin.avgG).toBeGreaterThan(23);
    expect(stats.margin.avgG).toBeLessThan(32);
    expect(stats.margin.avgB).toBeGreaterThan(34);
    expect(stats.margin.avgB).toBeLessThan(43);

    // No synthetic light border or dark shadow on centered ZenMode window perimeter
    expect(stats.leftPerimeter.maxR).toBeLessThan(34);
    expect(stats.leftPerimeter.maxG).toBeLessThan(35);
    expect(stats.leftPerimeter.maxB).toBeLessThan(46);
    expect(stats.leftPerimeter.minB).toBeGreaterThan(32);
    expect(stats.rightShadowBand.minB).toBeGreaterThan(32);
    expect(stats.rightShadowBand.maxB).toBeLessThan(46);
  } finally {
    await daemon.stop();
  }
});

test('msg_set_pos (zindex=200) renders and hit-tests above a zindex=50 float and below a zindex=250 float', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const luaPath = path.join(daemon.workdir, 'msg_over_float.lua');
    fs.writeFileSync(
      luaPath,
      [
        'vim.opt.termguicolors = true',
        'vim.opt.cmdheight = 1',
        'vim.api.nvim_set_hl(0, "Normal", { bg = "#080818", fg = "#ffffff" })',
        'vim.api.nvim_set_hl(0, "RedFloat", { bg = "#e00000", fg = "#ffffff" })',
        'vim.api.nvim_set_hl(0, "GreenTopFloat", { bg = "#00e000", fg = "#ffffff" })',
        'vim.api.nvim_set_hl(0, "MsgBlue", { bg = "#0000e0", fg = "#ffffff" })',
        'local rows = vim.o.lines',
        'local b1 = vim.api.nvim_create_buf(false, true)',
        'local l1 = {}',
        'for i = 1, rows do l1[i] = string.rep(" ", 40) end',
        'vim.api.nvim_buf_set_lines(b1, 0, -1, true, l1)',
        'local w1 = vim.api.nvim_open_win(b1, false, {',
        '  relative = "editor", width = 40, height = rows, row = 0, col = 0,',
        '  anchor = "NW", border = "none", zindex = 50,',
        '})',
        'vim.wo[w1].winhighlight = "NormalFloat:RedFloat"',
        'local b2 = vim.api.nvim_create_buf(false, true)',
        'vim.api.nvim_buf_set_lines(b2, 0, -1, true, { string.rep(" ", 14), string.rep(" ", 14) })',
        'local w2 = vim.api.nvim_open_win(b2, false, {',
        '  relative = "editor", width = 14, height = 2, row = rows - 2, col = 50,',
        '  anchor = "NW", border = "none", zindex = 250,',
        '})',
        'vim.wo[w2].winhighlight = "NormalFloat:GreenTopFloat"',
        'vim.defer_fn(function()',
        '  vim.api.nvim_echo({',
        '    { "MSG_L1" .. string.rep(" ", 60) .. "\\n" .. "MSG_L2" .. string.rep(" ", 60) .. "\\n" .. "MSG_L3" .. string.rep(" ", 60), "MsgBlue" }',
        '  }, false, {})',
        'end, 30)',
      ].join('\n'),
      'utf8',
    );

    await page.setViewportSize({ width: 1024, height: 700 });
    await enableReadPixels(page);
    await openEditor(page, daemon.url);
    await page.evaluate(() => window.__webnvim!.setBackdropBlur(false));
    await runNvimRemoteLuaFile(page, luaPath);

    await page.waitForFunction(() => {
      const layers = window.__webnvim?.getLayers() ?? [];
      return (
        layers.some((l) => l.kind === 3 && l.zindex === 50) &&
        layers.some((l) => l.kind === 2) &&
        layers.some((l) => l.kind === 3 && l.zindex === 250)
      );
    });
    await waitForAnimationsSettled(page);

    const result = await page.evaluate(() => {
      const api = window.__webnvim!;
      const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement;
      const gl = canvas.getContext('webgl2')!;
      const cw = api.cellWidth();
      const ch = api.cellHeight();
      const layers = api.getLayers();
      const float50Idx = layers.findIndex((l) => l.kind === 3 && l.zindex === 50);
      const msgIdx = layers.findIndex((l) => l.kind === 2);
      const float250Idx = layers.findIndex((l) => l.kind === 3 && l.zindex === 250);
      const msgLayer = layers[msgIdx];
      // Message grid spans from msgLayer.row down to api.rows() - 1; row api.rows() - 2 overlaps
      // Float(50) (0..rows), Message(200), and Float(250) (rows-2..rows).
      const msgRow = api.rows() - 2;

      const hitMsg = api.hitTest(10 * cw + 2, msgRow * ch + 2);
      const hitTopFloat = api.hitTest(55 * cw + 2, msgRow * ch + 2);

      const sampleCell = (col: number, row: number) => {
        const x = Math.floor(col * cw) + 2;
        const yTop = Math.floor(row * ch) + 2;
        const w = Math.max(1, Math.floor(cw) - 4);
        const h = Math.max(1, Math.floor(ch) - 4);
        const yBottom = Math.max(0, canvas.height - (yTop + h));
        const buf = new Uint8Array(w * h * 4);
        gl.readPixels(x, yBottom, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        let r = 0;
        let g = 0;
        let b = 0;
        const n = w * h;
        for (let i = 0; i < buf.length; i += 4) {
          r += buf[i];
          g += buf[i + 1];
          b += buf[i + 2];
        }
        return { avgR: r / n, avgG: g / n, avgB: b / n };
      };

      return {
        float50Idx,
        msgIdx,
        float250Idx,
        msgZindex: msgLayer.zindex,
        hitMsg,
        hitTopFloat,
        msgOverFloat50Px: sampleCell(10, msgRow),
        float250OverMsgPx: sampleCell(55, msgRow),
      };
    });

    expect(result.msgZindex).toBe(200);
    expect(result.float50Idx).toBeLessThan(result.msgIdx);
    expect(result.msgIdx).toBeLessThan(result.float250Idx);
    expect(result.hitMsg.isFloating).toBe(false);
    expect(result.hitTopFloat.isFloating).toBe(true);
    // Message blue renders above zindex=50 red float
    expect(result.msgOverFloat50Px.avgB).toBeGreaterThan(150);
    expect(result.msgOverFloat50Px.avgR).toBeLessThan(40);
    // zindex=250 green float renders above Message blue
    expect(result.float250OverMsgPx.avgG).toBeGreaterThan(150);
    expect(result.float250OverMsgPx.avgB).toBeLessThan(40);
  } finally {
    await daemon.stop();
  }
});

test('backdrop blur spreads isotropically horizontally and vertically in Chromium WebGL2', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const luaPath = path.join(daemon.workdir, 'isotropic_blur.lua');
    fs.writeFileSync(
      luaPath,
      [
        'vim.opt.termguicolors = true',
        'vim.opt.cursorline = false',
        'vim.api.nvim_set_hl(0, "Normal", { bg = "#000000", fg = "#ffffff" })',
        'vim.api.nvim_set_hl(0, "WhiteBlock", { bg = "#ffffff", fg = "#ffffff" })',
        'vim.api.nvim_set_hl(0, "BlackFloat", { bg = "#000000", fg = "#ffffff" })',
        'local root_buf = vim.api.nvim_get_current_buf()',
        'local lines = {}',
        'for i = 1, 24 do lines[i] = string.rep(" ", 60) end',
        'vim.api.nvim_buf_set_lines(root_buf, 0, -1, true, lines)',
        'local ns = vim.api.nvim_create_namespace("white_square")',
        'for r = 6, 9 do',
        '  vim.api.nvim_buf_add_highlight(root_buf, ns, "WhiteBlock", r, 15, 25)',
        'end',
        'local fbuf = vim.api.nvim_create_buf(false, true)',
        'local flines = {}',
        'for i = 1, 14 do flines[i] = string.rep(" ", 30) end',
        'vim.api.nvim_buf_set_lines(fbuf, 0, -1, true, flines)',
        'local fwin = vim.api.nvim_open_win(fbuf, false, {',
        '  relative = "editor", width = 30, height = 14, row = 2, col = 5,',
        '  anchor = "NW", border = "none", zindex = 50,',
        '})',
        'vim.wo[fwin].winhighlight = "NormalFloat:BlackFloat"',
        'vim.wo[fwin].winblend = 15',
      ].join('\n'),
      'utf8',
    );

    await page.setViewportSize({ width: 1024, height: 700 });
    await enableReadPixels(page);
    await openEditor(page, daemon.url);
    await page.evaluate(() => window.__webnvim!.setBackdropBlur(true));
    await page.waitForFunction(() => window.__webnvim?.isBackdropBlurEnabled() === true);
    await runNvimRemoteLuaFile(page, luaPath);
    await page.waitForFunction(() =>
      (window.__webnvim?.getLayers() ?? []).some((l) => l.isFloating && l.zindex === 50),
    );
    await waitForAnimationsSettled(page);

    const spread = await page.evaluate(() => {
      const api = window.__webnvim!;
      const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement;
      const gl = canvas.getContext('webgl2')!;
      const cw = api.cellWidth();
      const ch = api.cellHeight();

      const samplePx = (x: number, yTop: number) => {
        const yBottom = canvas.height - 1 - Math.floor(yTop);
        const buf = new Uint8Array(4);
        gl.readPixels(Math.floor(x), yBottom, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        return buf[0];
      };

      // Right edge of white block is at x = 25 * cw, center y = 8 * ch
      // Bottom edge of white block is at y = 10 * ch, center x = 20 * cw
      const rightEdgeX = 25 * cw;
      const midY = 8 * ch;
      const bottomEdgeY = 10 * ch;
      const midX = 20 * cw;

      const horiz = [1, 2, 3, 4].map((d) => samplePx(rightEdgeX + d, midY));
      const vert = [1, 2, 3, 4].map((d) => samplePx(midX, bottomEdgeY + d));
      return { horiz, vert };
    });

    // At equal 1..4px distances outside the white rectangle, horizontal and vertical blur tails are non-zero and symmetric
    expect(spread.horiz[0]).toBeGreaterThan(3);
    expect(spread.vert[0]).toBeGreaterThan(3);
    // Old bug had 2:1 vertical bias so vert[2]/vert[3] stayed bright while horiz dropped off twice as fast.
    for (let i = 0; i < 4; i += 1) {
      expect(Math.abs(spread.horiz[i] - spread.vert[i])).toBeLessThanOrEqual(6);
    }
  } finally {
    await daemon.stop();
  }
});

test('sub-1x devicePixelRatio keeps GlyphAtlas cell metrics aligned with canvas pixels', async ({
  browser,
}) => {
  const daemon = await startDaemon();
  let ctx1x: Awaited<ReturnType<typeof browser.newContext>> | null = null;
  let ctxHalf: Awaited<ReturnType<typeof browser.newContext>> | null = null;
  try {
    ctx1x = await browser.newContext({
      viewport: { width: 1000, height: 700 },
      deviceScaleFactor: 1,
    });
    const p1 = await ctx1x.newPage();
    await openEditor(p1, daemon.url);
    await waitForAnimationsSettled(p1);
    const readMetrics = async (page: typeof p1) =>
      page.evaluate(() => {
        const canvas = document.getElementById('editor-canvas') as HTMLCanvasElement;
        const cw = window.__webnvim!.cellWidth();
        const ch = window.__webnvim!.cellHeight();
        return {
          dpr: window.devicePixelRatio,
          cw,
          ch,
          cols: window.__webnvim!.cols(),
          rows: window.__webnvim!.rows(),
          canvasW: canvas.width,
          canvasH: canvas.height,
          expectedCols: Math.floor(canvas.width / cw),
          expectedRows: Math.floor(canvas.height / ch),
        };
      });

    await expect
      .poll(async () => {
        const m = await readMetrics(p1);
        return m.cols === m.expectedCols && m.rows === m.expectedRows;
      })
      .toBe(true);
    const metrics1x = await readMetrics(p1);
    // Wipe the buffer and close ctx1x before opening ctxHalf so only one UI attaches cleanly.
    await runNvimCommand(p1, ':bwipeout!');
    await ctx1x.close();
    ctx1x = null;

    ctxHalf = await browser.newContext({
      viewport: { width: 1000, height: 700 },
      deviceScaleFactor: 0.5,
    });
    const pHalf = await ctxHalf.newPage();
    await openEditor(pHalf, daemon.url);
    await waitForAnimationsSettled(pHalf);
    await expect
      .poll(async () => {
        const m = await readMetrics(pHalf);
        return m.cols === m.expectedCols && m.rows === m.expectedRows;
      })
      .toBe(true);
    const metricsHalf = await readMetrics(pHalf);

    expect(metrics1x.dpr).toBe(1);
    expect(metricsHalf.dpr).toBe(0.5);
    expect(metricsHalf.canvasW).toBe(Math.floor(metrics1x.canvasW * 0.5));
    expect(metricsHalf.canvasH).toBe(Math.floor(metrics1x.canvasH * 0.5));
    expect(metricsHalf.cw).toBeLessThan(metrics1x.cw);
    expect(metricsHalf.ch).toBeLessThan(metrics1x.ch);
    expect(metricsHalf.cols).toBe(metricsHalf.expectedCols);
    expect(metricsHalf.rows).toBe(metricsHalf.expectedRows);
    // Grid cols/rows at 0.5x stay close to 1.0x rather than halving
    expect(metricsHalf.cols).toBeGreaterThan(metrics1x.cols * 0.8);
  } finally {
    await ctx1x?.close();
    await ctxHalf?.close();
    await daemon.stop();
  }
});

test('WebGL2Renderer defaults preserveDrawingBuffer/depth/stencil false, uploads flat VBOs once per frame, and uploads populated atlas rows', () => {
  const { canvas, uploads, getContextAttrs } = createMockWebGL2Harness(800, 600);
  const memory = new WebAssembly.Memory({ initial: 4 });
  const floats = new Float32Array(memory.buffer);
  // 2 bg quads starting at byte 0
  floats.set([0, 0, 10, 18, 0, 0, 0, 1, 10, 0, 10, 18, 1, 0, 0, 1], 0);
  const atlasOffsetBytes = 1024;
  const atlasW = 64;
  const atlasH = 64;

  let dirty = true;
  let needsFull = true;
  let populatedHeight = 20;
  let yMin = 0;
  let yMax = atlasH;
  let bgCount = 1;
  let layerCount = 1;

  const fakeCore = {
    default_bg_r: () => 0,
    default_bg_g: () => 0,
    default_bg_b: () => 0,
    atlas_dirty: () => dirty,
    atlas_width: () => atlasW,
    atlas_height: () => atlasH,
    atlas_page_count: () => 1,
    atlas_page_dirty: () => dirty,
    atlas_page_needs_full_upload: () => needsFull,
    atlas_page_dirty_y_min: () => yMin,
    atlas_page_dirty_y_max: () => yMax,
    atlas_page_populated_height: () => populatedHeight,
    atlas_page_ptr: () => atlasOffsetBytes,
    atlas_page_len: () => atlasW * atlasH * 4,
    clear_atlas_dirty: () => {
      dirty = false;
      needsFull = false;
      yMin = 0;
      yMax = 0;
    },
    layer_count: () => layerCount,
    bg_ptr: () => 0,
    bg_len: () => bgCount * 8,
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
    layer_bg_start: (i: number) => i,
    layer_bg_count: () => (layerCount > 1 ? 1 : bgCount),
    layer_glyph_start: () => 0,
    layer_glyph_count: () => 0,
    layer_primitive_start: () => 0,
    layer_primitive_count: () => 0,
    layer_image_start: () => 0,
    layer_image_count: () => 0,
    layer_overlay_start: () => 0,
    layer_overlay_count: () => 0,
  } as unknown as Parameters<WebGL2Renderer['render']>[0];

  let matchMediaCalls = 0;
  const listeners = new Map<string, Set<() => void>>();
  const queries = new Map<string, { matches: boolean }>();
  const originalWindow = (globalThis as { window?: unknown }).window;

  try {
    (globalThis as { window?: unknown }).window = {
      matchMedia: (query: string) => {
        matchMediaCalls += 1;
        const state = { matches: false };
        queries.set(query, state);
        return {
          get matches() {
            return state.matches;
          },
          addEventListener: (_type: string, fn: () => void) => {
            if (!listeners.has(query)) listeners.set(query, new Set());
            listeners.get(query)!.add(fn);
          },
          removeEventListener: (_type: string, fn: () => void) => {
            listeners.get(query)?.delete(fn);
          },
        };
      },
    };

    const renderer = new WebGL2Renderer(canvas, memory);
    expect(getContextAttrs()).toEqual({
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
    });
    expect(matchMediaCalls).toBe(2);
    expect(renderer.isBackdropBlurEnabled()).toBe(true);

    // Frame 1: initial allocation uploads only populated rows (0..20) and orphans bg VBO once
    uploads.texImageCalls.length = 0;
    uploads.texSubImageCalls.length = 0;
    uploads.bufferDataSizes.length = 0;
    uploads.bufferSubDataBytes.length = 0;
    renderer.render(fakeCore);
    expect(uploads.texImageCalls).toEqual([{ w: 64, h: 64 }]);
    expect(uploads.texSubImageCalls).toEqual([
      { x: 0, y: 0, w: 64, h: 20, byteLen: 64 * 20 * 4 },
    ]);
    expect(uploads.bufferDataSizes).toEqual([32]);
    expect(uploads.bufferSubDataBytes).toEqual([]);

    // Frame 2: partial dirty-row atlas update [12..28) -> texSubImage3D only, 2 layers share 1 STREAM_DRAW upload
    dirty = true;
    needsFull = false;
    yMin = 12;
    yMax = 28;
    bgCount = 2;
    layerCount = 2;
    renderer.render(fakeCore);
    expect(uploads.texImageCalls).toHaveLength(1);
    expect(uploads.texSubImageCalls).toEqual([
      { x: 0, y: 0, w: 64, h: 20, byteLen: 64 * 20 * 4 },
      { x: 0, y: 12, w: 64, h: 16, byteLen: 64 * 16 * 4 },
    ]);
    expect(uploads.bufferDataSizes).toEqual([32, 64]);
    expect(uploads.bufferSubDataBytes).toEqual([]);

    // Frame 3: full-page upload with populatedHeight === 0 skips texSubImage3D
    dirty = true;
    needsFull = true;
    populatedHeight = 0;
    renderer.render(fakeCore);
    expect(uploads.texSubImageCalls).toHaveLength(2);

    // matchMedia is never polled inside render() and reacts to change events
    expect(matchMediaCalls).toBe(2);
    queries.get('(prefers-reduced-motion: reduce)')!.matches = true;
    for (const fn of listeners.get('(prefers-reduced-motion: reduce)') ?? []) {
      fn();
    }
    expect(renderer.isBackdropBlurEnabled()).toBe(false);

    renderer.dispose();
    expect(listeners.get('(prefers-reduced-motion: reduce)')?.size ?? 0).toBe(0);
    expect(listeners.get('(prefers-reduced-transparency: reduce)')?.size ?? 0).toBe(0);

    // Explicit opt-in preserveDrawingBuffer works for tests
    const optIn = createMockWebGL2Harness(800, 600);
    const optInRenderer = new WebGL2Renderer(optIn.canvas, memory, {
      preserveDrawingBuffer: true,
    });
    expect(optIn.getContextAttrs()).toEqual({
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
    });
    optInRenderer.dispose();
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test('WebGL2Renderer applies u_scroll_offset only to scrollable range and keeps backdrop/margins at 0', () => {
  const { canvas, draws } = createMockWebGL2Harness(800, 600);
  const memory = new WebAssembly.Memory({ initial: 1 });
  const floats = new Float32Array(memory.buffer);
  // 4 bg quads: [0]=backdrop(x=1), [1]=scroll row(x=2), [2]=scroll row(x=3), [3]=pinned margin(x=4)
  floats.set(
    [
      1, 0, 100, 100, 0, 0, 0, 1,
      2, 20, 100, 20, 0, 0, 0, 1,
      3, 40, 100, 20, 0, 0, 0, 1,
      4, 0, 100, 20, 0, 0, 0, 1,
    ],
    0,
  );
  const fakeCore = {
    default_bg_r: () => 0,
    default_bg_g: () => 0,
    default_bg_b: () => 0,
    atlas_dirty: () => false,
    layer_count: () => 1,
    layer_kind: () => 1, // split
    layer_has_blend: () => false,
    layer_msg_scrolled: () => false,
    layer_grid_id: () => 2,
    layer_clip_x: () => 0,
    layer_clip_y: () => 0,
    layer_clip_w: () => 800,
    layer_clip_h: () => 600,
    layer_scroll_offset_y: () => 12.5,
    layer_bg_start: () => 0,
    layer_bg_count: () => 4,
    layer_bg_scroll_start: () => 1,
    layer_bg_scroll_end: () => 3,
    layer_glyph_start: () => 0,
    layer_glyph_count: () => 0,
    layer_primitive_start: () => 0,
    layer_primitive_count: () => 0,
    layer_image_start: () => 0,
    layer_image_count: () => 0,
    layer_overlay_start: () => 0,
    layer_overlay_count: () => 0,
    is_cursor_animating: () => false,
    cursor_grid: () => 1,
    bg_ptr: () => 0,
    bg_len: () => 32,
    glyph_ptr: () => 0,
    glyph_len: () => 0,
    primitive_ptr: () => 0,
    primitive_len: () => 0,
    overlay_ptr: () => 0,
    overlay_len: () => 0,
    image_ptr: () => 0,
    image_len: () => 0,
    pending_fallback_count: () => 0,
  } as unknown as Parameters<WebGL2Renderer['render']>[0];

  const renderer = new WebGL2Renderer(canvas, memory);
  renderer.render(fakeCore);
  const quadDraws = draws.filter((d) => d.kind === 'quads');
  expect(quadDraws).toEqual([
    { kind: 'quads', count: 1, firstRectX: 1, scrollOffset: 0 },
    { kind: 'quads', count: 2, firstRectX: 2, scrollOffset: 12.5 },
    { kind: 'quads', count: 1, firstRectX: 4, scrollOffset: 0 },
  ]);
  renderer.dispose();
});
