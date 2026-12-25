import { expect, test } from '@playwright/test';
import { FallbackRasterizer } from '../src/renderer/fallbackRasterizer';

interface MockCanvasState {
  width: number;
  height: number;
  widthSets: number;
  heightSets: number;
  getImageDataCalls: number;
  fillTextCalls: Array<{ text: string; x: number; y: number; font: string }>;
  clips: Array<{ x: number; y: number; w: number; h: number }>;
}

function installMockOffscreenCanvas(
  onDraw: (
    buf: Uint8ClampedArray,
    canvasW: number,
    text: string,
    x: number,
    y: number,
    clip: { x: number; y: number; w: number; h: number } | null,
    font: string,
  ) => void,
): { instances: MockCanvasState[]; restore: () => void } {
  const original = globalThis.OffscreenCanvas;
  const instances: MockCanvasState[] = [];

  class MockOffscreenCanvas {
    private state: MockCanvasState;
    private pixels: Uint8ClampedArray;
    private activeClip: { x: number; y: number; w: number; h: number } | null = null;
    private pendingRect: { x: number; y: number; w: number; h: number } | null = null;
    private ctx: Record<string, unknown>;

    constructor(w: number, h: number) {
      this.state = {
        width: w,
        height: h,
        widthSets: 0,
        heightSets: 0,
        getImageDataCalls: 0,
        fillTextCalls: [],
        clips: [],
      };
      this.pixels = new Uint8ClampedArray(w * h * 4);
      instances.push(this.state);

      this.ctx = {
        fillStyle: '#ffffff',
        textBaseline: 'alphabetic',
        textAlign: 'left',
        font: '',
        imageSmoothingEnabled: true,
        imageSmoothingQuality: 'high',
        clearRect: () => {
          this.pixels.fill(0);
        },
        save: () => {},
        restore: () => {
          this.activeClip = null;
        },
        beginPath: () => {
          this.pendingRect = null;
        },
        rect: (x: number, y: number, w: number, h: number) => {
          this.pendingRect = { x, y, w, h };
        },
        clip: () => {
          this.activeClip = this.pendingRect;
          if (this.pendingRect) this.state.clips.push(this.pendingRect);
        },
        fillText: (text: string, x: number, y: number) => {
          const font = String(this.ctx.font ?? '');
          this.state.fillTextCalls.push({ text, x, y, font });
          onDraw(this.pixels, this.state.width, text, x, y, this.activeClip, font);
        },
        drawImage: (
          source: MockOffscreenCanvas,
          sx: number,
          sy: number,
          sw: number,
          sh: number,
          dx: number,
          dy: number,
          dw: number,
          dh: number,
        ) => {
          for (let y = 0; y < dh; y += 1) {
            const srcY = Math.min(source.height - 1, sy + Math.floor((y * sh) / Math.max(1, dh)));
            for (let x = 0; x < dw; x += 1) {
              const srcX = Math.min(source.width - 1, sx + Math.floor((x * sw) / Math.max(1, dw)));
              const sOff = (srcY * source.width + srcX) * 4;
              const dOff = ((dy + y) * this.state.width + (dx + x)) * 4;
              this.pixels[dOff] = source.pixels[sOff];
              this.pixels[dOff + 1] = source.pixels[sOff + 1];
              this.pixels[dOff + 2] = source.pixels[sOff + 2];
              this.pixels[dOff + 3] = source.pixels[sOff + 3];
            }
          }
        },
        getImageData: (sx: number, sy: number, sw: number, sh: number) => {
          this.state.getImageDataCalls += 1;
          const out = new Uint8ClampedArray(sw * sh * 4);
          for (let row = 0; row < sh; row += 1) {
            const sOff = ((sy + row) * this.state.width + sx) * 4;
            out.set(this.pixels.subarray(sOff, sOff + sw * 4), row * sw * 4);
          }
          return { data: out, width: sw, height: sh };
        },
      };
    }

    get width(): number {
      return this.state.width;
    }
    set width(v: number) {
      this.state.widthSets += 1;
      this.state.width = v;
      this.pixels = new Uint8ClampedArray(this.state.width * this.state.height * 4);
    }
    get height(): number {
      return this.state.height;
    }
    set height(v: number) {
      this.state.heightSets += 1;
      this.state.height = v;
      this.pixels = new Uint8ClampedArray(this.state.width * this.state.height * 4);
    }
    getContext(): Record<string, unknown> {
      return this.ctx;
    }
  }

  (globalThis as unknown as { OffscreenCanvas: unknown }).OffscreenCanvas = MockOffscreenCanvas;
  return {
    instances,
    restore: () => {
      (globalThis as unknown as { OffscreenCanvas: unknown }).OffscreenCanvas = original;
    },
  };
}

function setPixel(
  buf: Uint8ClampedArray,
  canvasW: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  a: number,
): void {
  const i = (y * canvasW + x) * 4;
  buf[i] = r;
  buf[i + 1] = g;
  buf[i + 2] = b;
  buf[i + 3] = a;
}

test('rasterizeBatch batches pending glyphs into one getImageData readback and isolates slots', () => {
  const mock = installMockOffscreenCanvas((buf, canvasW, text, x, y) => {
    if (text === '中') {
      // 2x2 white glyph inside slot
      setPixel(buf, canvasW, x, y - 1, 255, 255, 255, 255);
      setPixel(buf, canvasW, x + 1, y, 255, 255, 255, 255);
    } else if (text === '😀') {
      // 1x1 color pixel
      setPixel(buf, canvasW, x + 2, y - 2, 255, 180, 0, 255);
    } else if (text === 'α') {
      // 1x1 white glyph
      setPixel(buf, canvasW, x, y, 255, 255, 255, 255);
    }
  });

  try {
    const r = new FallbackRasterizer();
    const out = r.rasterizeBatch(
      [
        { text: '中', spanCols: 2, bold: false, italic: false },
        { text: '', spanCols: 1, bold: false, italic: false },
        { text: '😀', spanCols: 2, bold: false, italic: false },
        { text: 'α', spanCols: 1, bold: false, italic: false },
      ],
      14,
      9,
      20,
      15,
    );

    expect(mock.instances).toHaveLength(1);
    // All 3 non-empty glyphs read back in a single getImageData call.
    expect(mock.instances[0].getImageDataCalls).toBe(1);
    expect(mock.instances[0].clips).toHaveLength(3);

    expect(out[0].width).toBe(2);
    expect(out[0].height).toBe(2);
    expect(out[0].isColor).toBe(false);

    expect(out[1].width).toBe(0);
    expect(out[1].height).toBe(0);
    expect(out[1].rgba.length).toBe(0);

    expect(out[2].width).toBe(1);
    expect(out[2].height).toBe(1);
    expect(out[2].isColor).toBe(true);
    expect(Array.from(out[2].rgba)).toEqual([255, 180, 0, 255]);

    expect(out[3].width).toBe(1);
    expect(out[3].height).toBe(1);
    expect(out[3].isColor).toBe(false);
  } finally {
    mock.restore();
  }
});

test('scratch canvas grows only and never shrinks across alternating spanCols and smaller batches', () => {
  const mock = installMockOffscreenCanvas((buf, canvasW, _text, x, y) => {
    setPixel(buf, canvasW, x, y, 255, 255, 255, 255);
  });

  try {
    const r = new FallbackRasterizer();
    r.rasterizeBatch(
      [
        { text: '中', spanCols: 2, bold: false, italic: false },
        { text: 'α', spanCols: 1, bold: false, italic: false },
        { text: '日', spanCols: 2, bold: false, italic: false },
      ],
      14,
      9,
      20,
      15,
    );

    const scratch = mock.instances[0];
    const highW = scratch.width;
    const highH = scratch.height;
    expect(scratch.widthSets).toBe(0);
    expect(scratch.heightSets).toBe(0);

    // Subsequent single-glyph 1-col calls must not shrink or reallocate the scratch canvas.
    r.rasterize('α', 14, 9, 20, 15, 1, false, false);
    r.rasterize('中', 14, 9, 20, 15, 2, false, false);
    r.rasterize('β', 14, 9, 20, 15, 1, false, false);

    expect(mock.instances).toHaveLength(1);
    expect(scratch.width).toBe(highW);
    expect(scratch.height).toBe(highH);
    expect(scratch.widthSets).toBe(0);
    expect(scratch.heightSets).toBe(0);
  } finally {
    mock.restore();
  }
});

function fillRectPixels(
  buf: Uint8ClampedArray,
  canvasW: number,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  g: number,
  b: number,
  a: number,
): void {
  for (let row = 0; row < h; row += 1) {
    for (let col = 0; col < w; col += 1) {
      setPixel(buf, canvasW, x + col, y + row, r, g, b, a);
    }
  }
}

function parseFontPx(font: string): number {
  const m = /(\d+(?:\.\d+)?)px/.exec(font);
  return m ? Number(m[1]) : 0;
}

test('rasterizeBatch chunks batches larger than MAX_BATCH_COLS * MAX_BATCH_ROWS and caps scratch height', () => {
  const count = 300;
  const fontSizePx = 14;
  const cellW = 9;
  const cellH = 20;
  const baseline = 15;
  const expectedSlotH = Math.max(16, Math.ceil(Math.round(cellH) + Math.ceil(fontSizePx) * 2));
  const maxChunkItems = 16 * 16;

  const mock = installMockOffscreenCanvas((buf, canvasW, text, x, y) => {
    const id = Number(text);
    const r = (id & 0xff) || 1;
    const g = ((id >> 8) & 0xff) || 2;
    setPixel(buf, canvasW, x, y, r, g, 200, 255);
  });

  try {
    const r = new FallbackRasterizer();
    const requests = Array.from({ length: count }, (_, i) => ({
      text: String(i + 1),
      spanCols: 1,
      bold: false,
      italic: false,
    }));
    const out = r.rasterizeBatch(requests, fontSizePx, cellW, cellH, baseline);

    expect(mock.instances).toHaveLength(1);
    const scratch = mock.instances[0];
    expect(scratch.height).toBe(16 * expectedSlotH);
    expect(scratch.getImageDataCalls).toBe(Math.ceil(count / maxChunkItems));
    expect(out).toHaveLength(count);

    for (let i = 0; i < count; i += 1) {
      const id = i + 1;
      const expectedR = (id & 0xff) || 1;
      const expectedG = ((id >> 8) & 0xff) || 2;
      expect(out[i].width).toBe(1);
      expect(out[i].height).toBe(1);
      expect(Array.from(out[i].rgba)).toEqual([expectedR, expectedG, 200, 255]);
    }
  } finally {
    mock.restore();
  }
});

test('rasterizeBatch runs pass2 with reduced font size when a glyph overflows in pass1', () => {
  const mock = installMockOffscreenCanvas((buf, canvasW, text, x, y, _clip, font) => {
    const px = parseFontPx(font);
    if (text === 'Ω') {
      if (px >= 14) {
        // 18x20 overflows availW=9
        fillRectPixels(buf, canvasW, x, y - 10, 18, 20, 255, 255, 255, 255);
      } else {
        // Fits after scaling down in pass2
        fillRectPixels(buf, canvasW, x, y - 2, 6, 8, 255, 255, 255, 255);
      }
    }
  });

  try {
    const r = new FallbackRasterizer();
    const out = r.rasterizeBatch(
      [{ text: 'Ω', spanCols: 1, bold: false, italic: false }],
      14,
      9,
      20,
      15,
    );

    // Only the scratch canvas should exist; no downsample canvas needed.
    expect(mock.instances).toHaveLength(1);
    const scratch = mock.instances[0];
    expect(scratch.getImageDataCalls).toBe(2);
    expect(scratch.fillTextCalls).toHaveLength(2);
    const px1 = parseFontPx(scratch.fillTextCalls[0].font);
    const px2 = parseFontPx(scratch.fillTextCalls[1].font);
    expect(px1).toBe(14);
    expect(px2).toBeLessThan(px1);
    expect(px2).toBeGreaterThanOrEqual(4);

    expect(out[0].width).toBe(6);
    expect(out[0].height).toBe(8);
    expect(out[0].rgba.length).toBe(6 * 8 * 4);
  } finally {
    mock.restore();
  }
});

test('rasterizeBatch chunks pass2 and bounds scratch canvas height across overflowing batches', () => {
  const count = 300;
  const fontSizePx = 14;
  const cellW = 9;
  const cellH = 20;
  const baseline = 15;
  const expectedSlotH = Math.max(16, Math.ceil(Math.round(cellH) + Math.ceil(fontSizePx) * 2));
  const maxChunkItems = 16 * 16;

  const mock = installMockOffscreenCanvas((buf, canvasW, text, x, y, _clip, font) => {
    const id = Number(text);
    const px = parseFontPx(font);
    if (px >= fontSizePx) {
      // Oversized in pass1 -> queued for pass2
      fillRectPixels(buf, canvasW, x, y - 5, 18, 10, 255, 255, 255, 255);
    } else {
      // Unique pixel in pass2
      setPixel(buf, canvasW, x, y, (id & 0xff) || 1, ((id >> 8) & 0xff) || 2, 180, 255);
    }
  });

  try {
    const r = new FallbackRasterizer();
    const requests = Array.from({ length: count }, (_, i) => ({
      text: String(i + 1),
      spanCols: 1,
      bold: false,
      italic: false,
    }));
    const out = r.rasterizeBatch(requests, fontSizePx, cellW, cellH, baseline);

    expect(mock.instances).toHaveLength(1);
    const scratch = mock.instances[0];
    expect(scratch.height).toBe(16 * expectedSlotH);
    expect(scratch.getImageDataCalls).toBe(Math.ceil(count / maxChunkItems) * 2);

    for (let i = 0; i < count; i += 1) {
      const id = i + 1;
      expect(out[i].width).toBe(1);
      expect(out[i].height).toBe(1);
      expect(Array.from(out[i].rgba)).toEqual([(id & 0xff) || 1, ((id >> 8) & 0xff) || 2, 180, 255]);
    }
  } finally {
    mock.restore();
  }
});

test('rasterizeBatch downsamples glyphs that still overflow after pass2', () => {
  const mock = installMockOffscreenCanvas((buf, canvasW, text, x, y) => {
    if (text === '😀') {
      // Always oversized regardless of CSS font size (simulates bitmap emoji font)
      fillRectPixels(buf, canvasW, x, y - 12, 24, 24, 255, 180, 0, 255);
    }
  });

  try {
    const r = new FallbackRasterizer();
    const out = r.rasterizeBatch(
      [{ text: '😀', spanCols: 1, bold: false, italic: false }],
      14,
      9,
      20,
      15,
    );

    // Scratch canvas + downsample canvas
    expect(mock.instances).toHaveLength(2);
    expect(mock.instances[0].getImageDataCalls).toBe(2);
    expect(mock.instances[1].getImageDataCalls).toBe(1);
    expect(out[0].width).toBe(9);
    expect(out[0].height).toBe(9);
    expect(out[0].isColor).toBe(true);
    expect(Array.from(out[0].rgba.subarray(0, 4))).toEqual([255, 180, 0, 255]);
  } finally {
    mock.restore();
  }
});

test('rasterizeBatch downsamples pass1 overflow immediately per chunk when font cannot shrink', () => {
  const count = 260;
  const mock = installMockOffscreenCanvas((buf, canvasW, text, x, y) => {
    const id = Number(text);
    const r = id === 1 ? 255 : id === 260 ? 10 : 120;
    const b = id === 1 ? 20 : id === 260 ? 240 : 120;
    // Fits inside slot (padX=6, slotW=20, slotH=28) while overflowing availW=8 with baseFontPx=4
    fillRectPixels(buf, canvasW, x, y - 6, 12, 12, r, 100, b, 255);
  });

  try {
    const r = new FallbackRasterizer();
    const requests = Array.from({ length: count }, (_, i) => ({
      text: String(i + 1),
      spanCols: 1,
      bold: false,
      italic: false,
    }));
    // fontSizePx=4 means scaledFontPx cannot shrink below baseFontPx
    const out = r.rasterizeBatch(requests, 4, 8, 20, 15);

    expect(mock.instances).toHaveLength(2);
    // 2 pass1 chunk readbacks; no pass2 readbacks
    expect(mock.instances[0].getImageDataCalls).toBe(2);
    expect(mock.instances[1].getImageDataCalls).toBe(count);

    // Item 0 from chunk 0 must be downsampled before chunk 1 overwrites scratch.canvas
    expect(out[0].width).toBe(8);
    expect(out[0].height).toBe(8);
    expect(out[0].isColor).toBe(true);
    expect(Array.from(out[0].rgba.subarray(0, 4))).toEqual([255, 100, 20, 255]);

    // Item 259 from chunk 1 must also be downsampled correctly
    expect(out[259].width).toBe(8);
    expect(out[259].height).toBe(8);
    expect(out[259].isColor).toBe(true);
    expect(Array.from(out[259].rgba.subarray(0, 4))).toEqual([10, 100, 240, 255]);
  } finally {
    mock.restore();
  }
});
