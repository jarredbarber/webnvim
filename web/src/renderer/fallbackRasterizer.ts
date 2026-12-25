export interface FallbackGlyphRequest {
  text: string;
  spanCols: number;
  bold: boolean;
  italic: boolean;
}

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

const MAX_BATCH_COLS = 16;
const MAX_BATCH_ROWS = 16;
const MAX_BATCH_ITEMS = MAX_BATCH_COLS * MAX_BATCH_ROWS;

const EMOJI_SEQUENCE_RE =
  /\p{Extended_Pictographic}|\u{FE0F}|\u{200D}|[\u{1F1E6}-\u{1F1FF}]|[\u{1F3FB}-\u{1F3FF}]/u;

const EMOJI_FONT_FAMILY =
  '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", monospace, sans-serif';
const TEXT_FONT_FAMILY =
  'monospace, "Noto Sans CJK SC", "Noto Sans CJK JP", "Noto Sans CJK KR", "PingFang SC", "Hiragino Sans", sans-serif, "Apple Color Emoji", "Noto Color Emoji"';

const EMPTY_GLYPH: RasterizedFallbackGlyph = {
  width: 0,
  height: 0,
  left: 0,
  top: 0,
  isColor: false,
  rgba: new Uint8Array(0),
};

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

function growScratchCanvas(canvas: AnyCanvas, w: number, h: number): void {
  if (canvas.width < w) canvas.width = w;
  if (canvas.height < h) canvas.height = h;
}

interface PixelBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  isColor: boolean;
}

function scanSubRectBounds(
  data: Uint8ClampedArray,
  strideW: number,
  ox: number,
  oy: number,
  w: number,
  h: number,
): PixelBounds | null {
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  let isColor = false;

  for (let y = 0; y < h; y += 1) {
    const rowOff = ((oy + y) * strideW + ox) * 4;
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

interface BatchItem {
  index: number;
  text: string;
  availW: number;
  availH: number;
  spanCols: number;
  fontFamily: string;
  stylePrefix: string;
  drawFontPx: number;
  slotX: number;
  slotY: number;
  bounds: PixelBounds | null;
}

function extractSubRect(
  src: Uint8ClampedArray,
  srcStrideW: number,
  x: number,
  y: number,
  gw: number,
  gh: number,
): Uint8Array {
  const rgba = new Uint8Array(gw * gh * 4);
  const srcStride = srcStrideW * 4;
  const dstStride = gw * 4;
  for (let row = 0; row < gh; row += 1) {
    const sOff = (y + row) * srcStride + x * 4;
    rgba.set(src.subarray(sOff, sOff + dstStride), row * dstStride);
  }
  return rgba;
}

function buildGlyphResult(
  gw: number,
  gh: number,
  isColor: boolean,
  rgba: Uint8Array,
  availW: number,
  availH: number,
  baseline: number,
  spanCols: number,
  naturalLeft: number,
  naturalTop: number,
): RasterizedFallbackGlyph {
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

  return { width: gw, height: gh, left, top, isColor, rgba };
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
    return this.rasterizeBatch(
      [{ text, spanCols, bold, italic }],
      fontSizePx,
      cellWidth,
      cellHeight,
      baseline,
    )[0];
  }

  rasterizeBatch(
    requests: readonly FallbackGlyphRequest[],
    fontSizePx: number,
    cellWidth: number,
    cellHeight: number,
    baseline: number,
  ): RasterizedFallbackGlyph[] {
    const results: RasterizedFallbackGlyph[] = new Array(requests.length).fill(EMPTY_GLYPH);
    if (requests.length === 0) return results;

    const baseFontPx = Math.max(4, fontSizePx);
    const availH = Math.max(1, Math.round(cellHeight));
    const padX = Math.ceil(baseFontPx * 1.5);
    const padTop = Math.ceil(baseFontPx);
    const padBottom = Math.ceil(baseFontPx);

    let maxAvailW = 1;
    const pass1: BatchItem[] = [];
    for (let i = 0; i < requests.length; i += 1) {
      const req = requests[i];
      if (!req.text) continue;
      const availW = Math.max(1, Math.round(req.spanCols * cellWidth));
      if (availW > maxAvailW) maxAvailW = availW;
      pass1.push({
        index: i,
        text: req.text,
        availW,
        availH,
        spanCols: req.spanCols,
        fontFamily: EMOJI_SEQUENCE_RE.test(req.text) ? EMOJI_FONT_FAMILY : TEXT_FONT_FAMILY,
        stylePrefix: `${req.italic ? 'italic ' : ''}${req.bold ? 'bold ' : ''}`,
        drawFontPx: baseFontPx,
        slotX: 0,
        slotY: 0,
        bounds: null,
      });
    }
    if (pass1.length === 0) return results;

    const slotW = Math.max(16, Math.ceil(maxAvailW + padX * 2));
    const slotH = Math.max(16, Math.ceil(availH + padTop + padBottom));
    const originX = padX;
    const originY = padTop + Math.round(baseline);

    const pass2: BatchItem[] = [];
    for (let start = 0; start < pass1.length; start += MAX_BATCH_ITEMS) {
      const chunk = pass1.slice(start, start + MAX_BATCH_ITEMS);
      const img1 = this.drawBatchPass(chunk, slotW, slotH, originX, originY);
      if (!img1) return results;

      for (const item of chunk) {
        if (!item.bounds) continue;
        const rawW = item.bounds.maxX - item.bounds.minX + 1;
        const rawH = item.bounds.maxY - item.bounds.minY + 1;
        if (rawW > item.availW || rawH > item.availH) {
          const scale = Math.min(item.availW / rawW, item.availH / rawH);
          const scaledFontPx = Math.max(4, Math.floor(baseFontPx * scale));
          if (scaledFontPx < baseFontPx) {
            item.drawFontPx = scaledFontPx;
            pass2.push(item);
          } else {
            const down = this.downsampleItem(item, baseline);
            if (down) results[item.index] = down;
          }
        } else {
          results[item.index] = this.extractItemGlyph(item, img1.data, img1.width, originX, originY, baseline);
        }
      }
    }

    for (let start = 0; start < pass2.length; start += MAX_BATCH_ITEMS) {
      const chunk = pass2.slice(start, start + MAX_BATCH_ITEMS);
      const img2 = this.drawBatchPass(chunk, slotW, slotH, originX, originY);
      if (!img2) return results;

      for (const item of chunk) {
        if (!item.bounds) continue;
        const rawW = item.bounds.maxX - item.bounds.minX + 1;
        const rawH = item.bounds.maxY - item.bounds.minY + 1;
        if (rawW > item.availW || rawH > item.availH) {
          const down = this.downsampleItem(item, baseline);
          if (down) results[item.index] = down;
        } else {
          results[item.index] = this.extractItemGlyph(item, img2.data, img2.width, originX, originY, baseline);
        }
      }
    }

    return results;
  }

  private extractItemGlyph(
    item: BatchItem,
    data: Uint8ClampedArray,
    strideW: number,
    originX: number,
    originY: number,
    baseline: number,
  ): RasterizedFallbackGlyph {
    const bounds = item.bounds!;
    const gw = bounds.maxX - bounds.minX + 1;
    const gh = bounds.maxY - bounds.minY + 1;
    const rgba = extractSubRect(
      data,
      strideW,
      item.slotX + bounds.minX,
      item.slotY + bounds.minY,
      gw,
      gh,
    );
    return buildGlyphResult(
      gw,
      gh,
      bounds.isColor,
      rgba,
      item.availW,
      item.availH,
      baseline,
      item.spanCols,
      bounds.minX - originX,
      originY - bounds.minY,
    );
  }

  // Bitmap emoji fonts (sbix/CBDT) may ignore small CSS font sizes; downsample cleanly if still oversized.
  private downsampleItem(item: BatchItem, baseline: number): RasterizedFallbackGlyph | null {
    if (!item.bounds || !this.scratch) return null;
    const rawW = item.bounds.maxX - item.bounds.minX + 1;
    const rawH = item.bounds.maxY - item.bounds.minY + 1;
    const scale = Math.min(item.availW / rawW, item.availH / rawH);
    const gw = Math.max(1, Math.min(item.availW, Math.round(rawW * scale)));
    const gh = Math.max(1, Math.min(item.availH, Math.round(rawH * scale)));
    if (!this.downsample) {
      this.downsample = createScratchCanvas(gw, gh);
    }
    if (!this.downsample) return null;
    growScratchCanvas(this.downsample.canvas, gw, gh);
    const dctx = this.downsample.ctx;
    dctx.clearRect(0, 0, gw, gh);
    dctx.imageSmoothingEnabled = true;
    dctx.imageSmoothingQuality = 'high';
    dctx.drawImage(
      this.scratch.canvas,
      item.slotX + item.bounds.minX,
      item.slotY + item.bounds.minY,
      rawW,
      rawH,
      0,
      0,
      gw,
      gh,
    );
    const downData = dctx.getImageData(0, 0, gw, gh).data;
    const downBounds = scanSubRectBounds(downData, gw, 0, 0, gw, gh);
    if (!downBounds) return null;
    const rgba = new Uint8Array(downData.buffer, downData.byteOffset, gw * gh * 4).slice();
    return buildGlyphResult(
      gw,
      gh,
      item.bounds.isColor || downBounds.isColor,
      rgba,
      item.availW,
      item.availH,
      baseline,
      item.spanCols,
      Math.round((item.availW - gw) / 2),
      Math.round((baseline + gh * 0.5) * 0.5 + gh * 0.25),
    );
  }

  private drawBatchPass(
    items: BatchItem[],
    slotW: number,
    slotH: number,
    originX: number,
    originY: number,
  ): { data: Uint8ClampedArray; width: number } | null {
    const cols = Math.min(MAX_BATCH_COLS, items.length);
    const rows = Math.ceil(items.length / cols);
    const readW = cols * slotW;
    const readH = rows * slotH;

    if (!this.scratch) {
      this.scratch = createScratchCanvas(readW, readH);
    }
    if (!this.scratch) return null;
    const { canvas, ctx } = this.scratch;
    growScratchCanvas(canvas, readW, readH);

    ctx.clearRect(0, 0, readW, readH);
    ctx.fillStyle = '#ffffff';
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      item.slotX = (i % cols) * slotW;
      item.slotY = Math.floor(i / cols) * slotH;
      ctx.save();
      ctx.beginPath();
      ctx.rect(item.slotX, item.slotY, slotW, slotH);
      ctx.clip();
      ctx.font = `${item.stylePrefix}${item.drawFontPx}px ${item.fontFamily}`;
      ctx.fillText(item.text, item.slotX + originX, item.slotY + originY);
      ctx.restore();
    }

    const img = ctx.getImageData(0, 0, readW, readH);
    for (const item of items) {
      item.bounds = scanSubRectBounds(img.data, readW, item.slotX, item.slotY, slotW, slotH);
    }

    return { data: img.data, width: readW };
  }
}
