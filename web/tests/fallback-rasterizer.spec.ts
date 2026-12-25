import { expect, test } from '@playwright/test';
import { FallbackRasterizer } from '../src/renderer/fallbackRasterizer';

interface MockCanvasState {
  width: number;
  height: number;
  widthSets: number;
  heightSets: number;
  getImageDataCalls: number;
  fillTextCalls: Array<{ text: string; x: number; y: number }>;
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
          this.state.fillTextCalls.push({ text, x, y });
          onDraw(this.pixels, this.state.width, text, x, y, this.activeClip);
        },
        drawImage: () => {},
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
