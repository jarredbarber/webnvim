export interface RasterizedFallbackGlyph {
  width: number;
  height: number;
  left: number;
  top: number;
  isColor: boolean;
  rgba: Uint8Array;
}

type Canvas2DContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;

const EMOJI_SEQUENCE_RE =
  /\p{Extended_Pictographic}|\u{FE0F}|\u{200D}|[\u{1F1E6}-\u{1F1FF}]|[\u{1F3FB}-\u{1F3FF}]/u;

const EMOJI_FONT_FAMILY =
  '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", monospace, sans-serif';
const TEXT_FONT_FAMILY =
  'monospace, "Noto Sans CJK SC", "Noto Sans CJK JP", "Noto Sans CJK KR", "PingFang SC", "Hiragino Sans", sans-serif, "Apple Color Emoji", "Noto Color Emoji"';

function createScratchCanvas(w: number, h: number): { canvas: AnyCanvas; ctx: Canvas2DContext } | null {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx) return { canvas, ctx };
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx) return { canvas, ctx };
  }
  return null;
}

function resizeScratchCanvas(canvas: AnyCanvas, w: number, h: number): void {
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
}

interface PixelBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  isColor: boolean;
}

function scanNonZeroBounds(data: Uint8ClampedArray, w: number, h: number): PixelBounds | null {
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  let isColor = false;

  for (let y = 0; y < h; y += 1) {
    const rowOff = y * w * 4;
    for (let x = 0; x < w; x += 1) {
      const i = rowOff + x * 4;
      const a = data[i + 3];
      if (a === 0) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (!isColor && a >= 32) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        if (
          r < 230 ||
          g < 230 ||
          b < 230 ||
          Math.abs(r - g) > 16 ||
          Math.abs(g - b) > 16
        ) {
          isColor = true;
        }
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return null;
  }
  return { minX, minY, maxX, maxY, isColor };
}

export class FallbackRasterizer {
  private scratch: { canvas: AnyCanvas; ctx: Canvas2DContext } | null = null;
  private downsample: { canvas: AnyCanvas; ctx: Canvas2DContext } | null = null;

  static isSupported(): boolean {
    return typeof OffscreenCanvas !== 'undefined' || typeof document !== 'undefined';
  }

  rasterize(
    text: string,
    fontSizePx: number,
    cellWidth: number,
    cellHeight: number,
    baseline: number,
    spanCols: number,
    bold: boolean,
    italic: boolean,
  ): RasterizedFallbackGlyph {
    const empty: RasterizedFallbackGlyph = {
      width: 0,
      height: 0,
      left: 0,
      top: 0,
      isColor: false,
      rgba: new Uint8Array(0),
    };

    if (!text) return empty;
    const availW = Math.max(1, Math.round(spanCols * cellWidth));
    const availH = Math.max(1, Math.round(cellHeight));
    const baseFontPx = Math.max(4, fontSizePx);

    const isEmoji = EMOJI_SEQUENCE_RE.test(text);
    const fontFamily = isEmoji ? EMOJI_FONT_FAMILY : TEXT_FONT_FAMILY;
    const stylePrefix = `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}`;

    const firstPass = this.drawAndMeasure(
      text,
      stylePrefix,
      fontFamily,
      baseFontPx,
      availW,
      availH,
      baseline,
    );
    if (!firstPass) {
      return empty;
    }

    let chosen = firstPass;
    let rawW = chosen.bounds.maxX - chosen.bounds.minX + 1;
    let rawH = chosen.bounds.maxY - chosen.bounds.minY + 1;

    // If vector glyph exceeds cell bounds, re-draw once at scaled font size for crisp hinting.
    if (rawW > availW || rawH > availH) {
      const scale = Math.min(availW / rawW, availH / rawH);
      const scaledFontPx = Math.max(4, Math.floor(baseFontPx * scale));
      if (scaledFontPx < baseFontPx) {
        const secondPass = this.drawAndMeasure(
          text,
          stylePrefix,
          fontFamily,
          scaledFontPx,
          availW,
          availH,
          baseline,
        );
        if (secondPass) {
          chosen = secondPass;
          rawW = chosen.bounds.maxX - chosen.bounds.minX + 1;
          rawH = chosen.bounds.maxY - chosen.bounds.minY + 1;
        }
      }
    }

    let gw = rawW;
    let gh = rawH;
    let rgba: Uint8Array;
    let isColor = chosen.bounds.isColor;
    let naturalTop = chosen.originY - chosen.bounds.minY;
    let naturalLeft = chosen.bounds.minX - chosen.originX;

    // Bitmap emoji fonts (sbix/CBDT) may ignore small CSS font sizes; downsample cleanly if still oversized.
    if (rawW > availW || rawH > availH) {
      const scale = Math.min(availW / rawW, availH / rawH);
      gw = Math.max(1, Math.min(availW, Math.round(rawW * scale)));
      gh = Math.max(1, Math.min(availH, Math.round(rawH * scale)));
      if (!this.downsample) {
        this.downsample = createScratchCanvas(gw, gh);
      }
      if (!this.downsample) return empty;
      resizeScratchCanvas(this.downsample.canvas, gw, gh);
      const dctx = this.downsample.ctx;
      dctx.clearRect(0, 0, gw, gh);
      dctx.imageSmoothingEnabled = true;
      dctx.imageSmoothingQuality = 'high';
      dctx.drawImage(
        chosen.canvas,
        chosen.bounds.minX,
        chosen.bounds.minY,
        rawW,
        rawH,
        0,
        0,
        gw,
        gh,
      );
      const downData = dctx.getImageData(0, 0, gw, gh).data;
      const downBounds = scanNonZeroBounds(downData, gw, gh);
      if (!downBounds) return empty;
      isColor = isColor || downBounds.isColor;
      rgba = new Uint8Array(downData.buffer, downData.byteOffset, gw * gh * 4).slice();
      naturalTop = Math.round((baseline + gh * 0.5) * 0.5 + gh * 0.25);
      naturalLeft = Math.round((availW - gw) / 2);
    } else {
      rgba = new Uint8Array(gw * gh * 4);
      const src = chosen.data;
      const srcStride = chosen.width * 4;
      const dstStride = gw * 4;
      for (let row = 0; row < gh; row += 1) {
        const sOff = (chosen.bounds.minY + row) * srcStride + chosen.bounds.minX * 4;
        rgba.set(src.subarray(sOff, sOff + dstStride), row * dstStride);
      }
    }

    const left =
      spanCols >= 2
        ? Math.round((availW - gw) / 2)
        : Math.max(0, Math.min(availW - gw, naturalLeft));

    const minTop = Math.ceil(baseline - (availH - gh));
    const maxTop = Math.floor(baseline);
    const top =
      minTop <= maxTop
        ? Math.max(minTop, Math.min(maxTop, naturalTop))
        : Math.floor(baseline);

    return {
      width: gw,
      height: gh,
      left,
      top,
      isColor,
      rgba,
    };
  }

  private drawAndMeasure(
    text: string,
    stylePrefix: string,
    fontFamily: string,
    drawFontPx: number,
    availW: number,
    availH: number,
    baseline: number,
  ): {
    canvas: AnyCanvas;
    width: number;
    height: number;
    originX: number;
    originY: number;
    data: Uint8ClampedArray;
    bounds: PixelBounds;
  } | null {
    const padX = Math.ceil(drawFontPx * 1.5);
    const padTop = Math.ceil(drawFontPx);
    const padBottom = Math.ceil(drawFontPx);
    const scratchW = Math.max(16, Math.ceil(availW + padX * 2));
    const scratchH = Math.max(16, Math.ceil(availH + padTop + padBottom));

    if (!this.scratch) {
      this.scratch = createScratchCanvas(scratchW, scratchH);
    }
    if (!this.scratch) return null;
    const { canvas, ctx } = this.scratch;
    resizeScratchCanvas(canvas, scratchW, scratchH);

    const originX = padX;
    const originY = padTop + Math.round(baseline);

    ctx.clearRect(0, 0, scratchW, scratchH);
    ctx.fillStyle = '#ffffff';
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.font = `${stylePrefix}${drawFontPx}px ${fontFamily}`;
    ctx.fillText(text, originX, originY);

    const img = ctx.getImageData(0, 0, scratchW, scratchH);
    const bounds = scanNonZeroBounds(img.data, scratchW, scratchH);
    if (!bounds) return null;

    return {
      canvas,
      width: scratchW,
      height: scratchH,
      originX,
      originY,
      data: img.data,
      bounds,
    };
  }
}
