import {
  IMAGE_ACTION_CLEAR,
  IMAGE_ACTION_PLACE,
  IMAGE_ACTION_SYNC,
  IMAGE_ACTION_UPDATE,
  IMAGES_ROUTE,
  NOTIFY_IMAGE,
  parseImageNotificationPayload,
  type ImageAnchor,
  type ImageFit,
  type ImageNotificationPayload,
} from '../net';
import type { WebNvimCore } from '../wasm-pkg/webnvim_wasm';

function buildImageUrl(
  src: string,
  options?: { sessionId?: string; hash?: string },
): string {
  const params = new URLSearchParams();
  params.set('src', src);
  if (options?.sessionId) {
    params.set('session', options.sessionId);
  }
  if (options?.hash) {
    params.set('hash', options.hash);
  }
  return `${IMAGES_ROUTE}?${params.toString()}`;
}

async function fetchImageBlob(url: string, signal?: AbortSignal): Promise<Blob> {
  const resp = await fetch(url, { signal });
  if (!resp.ok) {
    throw new Error(`Image request failed (${resp.status})`);
  }
  return resp.blob();
}

export type ImageAssetStatus = 'loading' | 'ready' | 'error';

export type ImageSourceDrawable = ImageBitmap | HTMLCanvasElement | HTMLImageElement;

export interface DecodedImageAsset {
  key: string;
  url: string;
  status: ImageAssetStatus;
  version: number;
  naturalWidth: number;
  naturalHeight: number;
  drawable: ImageSourceDrawable | null;
  error?: string;
}

export interface ManagedImagePlacement {
  imageId: string;
  src: string;
  hash?: string;
  gridId?: number;
  winId?: number;
  bufnr?: number;
  row: number;
  col: number;
  width?: number;
  height?: number;
  pixelWidth?: number;
  pixelHeight?: number;
  zindex: number;
  anchor: ImageAnchor;
  fit: ImageFit;
  topline: number;
  leftcol: number;
  textoff: number;
  order: number;
  url: string;
}

export interface ResolvedLayerImage {
  imageId: string;
  src: string;
  gridId: number;
  winId: number;
  row: number;
  col: number;
  width: number;
  height: number;
  zindex: number;
  assetKey: string;
  assetVersion: number;
  drawable: ImageSourceDrawable | null;
  status: ImageAssetStatus;
  naturalWidth: number;
  naturalHeight: number;
  screenX: number;
  screenY: number;
  screenW: number;
  screenH: number;
  clipX: number;
  clipY: number;
  clipW: number;
  clipH: number;
  visible: boolean;
}

export interface ImageManagerOptions {
  sessionId?: string;
  onChange?: () => void;
  getTargetRasterScale?: () => number;
}

function isSvgMimeOrUrl(blobType: string, url: string): boolean {
  if (blobType.toLowerCase().includes('svg')) {
    return true;
  }
  return /\.svg(?:$|[?#])/i.test(url);
}

async function decodeSvgToCanvas(
  blob: Blob,
  targetMinWidth: number,
  targetMinHeight: number,
): Promise<{ drawable: HTMLCanvasElement; naturalWidth: number; naturalHeight: number }> {
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Failed to decode SVG image'));
      img.src = objectUrl;
    });

    const natW = Math.max(1, img.naturalWidth || 300);
    const natH = Math.max(1, img.naturalHeight || 150);
    const scaleX = targetMinWidth > 0 ? targetMinWidth / natW : 1;
    const scaleY = targetMinHeight > 0 ? targetMinHeight / natH : 1;
    const scale = Math.max(1, Math.min(8, Math.max(scaleX, scaleY)));
    const rasterW = Math.max(1, Math.min(4096, Math.ceil(natW * scale)));
    const rasterH = Math.max(1, Math.min(4096, Math.ceil(natH * scale)));

    const canvas = document.createElement('canvas');
    canvas.width = rasterW;
    canvas.height = rasterH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('2D canvas unavailable for SVG rasterization');
    }
    ctx.clearRect(0, 0, rasterW, rasterH);
    ctx.drawImage(img, 0, 0, rasterW, rasterH);
    return { drawable: canvas, naturalWidth: rasterW, naturalHeight: rasterH };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function decodeRasterBitmap(
  blob: Blob,
): Promise<{ drawable: ImageSourceDrawable; naturalWidth: number; naturalHeight: number }> {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob);
    return {
      drawable: bitmap,
      naturalWidth: bitmap.width,
      naturalHeight: bitmap.height,
    };
  }
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Failed to decode raster image'));
      img.src = objectUrl;
    });
    return {
      drawable: img,
      naturalWidth: img.naturalWidth,
      naturalHeight: img.naturalHeight,
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function disposeDrawable(drawable: ImageSourceDrawable | null): void {
  if (drawable && 'close' in drawable && typeof drawable.close === 'function') {
    drawable.close();
  }
}

export class ImageManager {
  private readonly placements = new Map<string, ManagedImagePlacement>();
  private readonly assets = new Map<string, DecodedImageAsset>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly sessionId: string;
  private readonly onChange?: () => void;
  private readonly getTargetRasterScale: () => number;
  private nextOrder = 1;
  private assetVersion = 1;
  private disposed = false;

  constructor(options: ImageManagerOptions = {}) {
    this.sessionId = options.sessionId ?? 'default';
    this.onChange = options.onChange;
    this.getTargetRasterScale = options.getTargetRasterScale ?? (() => window.devicePixelRatio || 1);
  }

  handleNotification(method: string, params: unknown[]): boolean {
    if (this.disposed || method !== NOTIFY_IMAGE) {
      return false;
    }
    const payload = parseImageNotificationPayload(params);
    if (!payload) {
      return true;
    }
    this.applyPayload(payload);
    return true;
  }

  private upsertPlacement(payload: ImageNotificationPayload, explicitId?: string): void {
    if (!payload.src) return;
    const imageId = explicitId ?? payload.image_id ?? `webnvim_img_${this.nextOrder}`;
    const url = buildImageUrl(payload.src, {
      sessionId: this.sessionId,
      hash: payload.hash,
    });
    const placement: ManagedImagePlacement = {
      imageId,
      src: payload.src,
      hash: payload.hash,
      gridId: payload.grid_id,
      winId: payload.win_id,
      bufnr: payload.bufnr,
      row: payload.row ?? 0,
      col: payload.col ?? 0,
      width: payload.width,
      height: payload.height,
      pixelWidth: payload.pixel_width,
      pixelHeight: payload.pixel_height,
      zindex: payload.zindex ?? 0,
      anchor: payload.anchor ?? 'buffer',
      fit: payload.fit ?? 'contain',
      topline: payload.topline ?? 0,
      leftcol: payload.leftcol ?? 0,
      textoff: payload.textoff ?? 0,
      order: this.nextOrder++,
      url,
    };
    this.placements.set(imageId, placement);
    this.ensureAssetLoaded(url);
  }

  applyPayload(payload: ImageNotificationPayload): void {
    if (this.disposed) return;

    if (payload.action === IMAGE_ACTION_PLACE) {
      if (!payload.src) return;
      this.upsertPlacement(payload);
      this.pruneUnusedAssets();
      this.onChange?.();
      return;
    }

    if (payload.action === IMAGE_ACTION_SYNC) {
      const keepIds = new Set<string>();
      for (const entry of payload.placements ?? []) {
        if (!entry.src || !entry.image_id) continue;
        keepIds.add(entry.image_id);
        this.upsertPlacement(entry, entry.image_id);
      }
      for (const id of [...this.placements.keys()]) {
        if (!keepIds.has(id)) {
          this.placements.delete(id);
        }
      }
      this.pruneUnusedAssets();
      this.onChange?.();
      return;
    }

    if (payload.action === IMAGE_ACTION_UPDATE) {
      const imageId = payload.image_id;
      if (!imageId) return;
      const existing = this.placements.get(imageId);
      if (!existing) {
        if (payload.src) {
          this.applyPayload({ ...payload, action: IMAGE_ACTION_PLACE });
        }
        return;
      }
      if (payload.src) existing.src = payload.src;
      if (payload.hash !== undefined) existing.hash = payload.hash;
      if (payload.grid_id !== undefined) existing.gridId = payload.grid_id;
      if (payload.win_id !== undefined) existing.winId = payload.win_id;
      if (payload.bufnr !== undefined) existing.bufnr = payload.bufnr;
      if (payload.row !== undefined) existing.row = payload.row;
      if (payload.col !== undefined) existing.col = payload.col;
      if (payload.width !== undefined) existing.width = payload.width;
      if (payload.height !== undefined) existing.height = payload.height;
      if (payload.pixel_width !== undefined) existing.pixelWidth = payload.pixel_width;
      if (payload.pixel_height !== undefined) existing.pixelHeight = payload.pixel_height;
      if (payload.zindex !== undefined) existing.zindex = payload.zindex;
      if (payload.anchor !== undefined) existing.anchor = payload.anchor;
      if (payload.fit !== undefined) existing.fit = payload.fit;
      if (payload.topline !== undefined) existing.topline = payload.topline;
      if (payload.leftcol !== undefined) existing.leftcol = payload.leftcol;
      if (payload.textoff !== undefined) existing.textoff = payload.textoff;

      const nextUrl = buildImageUrl(existing.src, {
        sessionId: this.sessionId,
        hash: existing.hash,
      });
      const urlChanged = nextUrl !== existing.url;
      if (urlChanged) {
        existing.url = nextUrl;
      }
      this.ensureAssetLoaded(nextUrl);
      if (urlChanged) {
        this.pruneUnusedAssets();
      }
      this.onChange?.();
      return;
    }

    if (payload.action === IMAGE_ACTION_CLEAR) {
      if (payload.image_id) {
        this.placements.delete(payload.image_id);
      } else if (
        payload.bufnr !== undefined ||
        payload.win_id !== undefined ||
        payload.grid_id !== undefined
      ) {
        for (const [id, p] of this.placements) {
          const matches =
            (payload.bufnr === undefined || p.bufnr === payload.bufnr) &&
            (payload.win_id === undefined || p.winId === payload.win_id) &&
            (payload.grid_id === undefined || p.gridId === payload.grid_id);
          if (matches) {
            this.placements.delete(id);
          }
        }
      } else {
        this.placements.clear();
      }
      this.pruneUnusedAssets();
      this.onChange?.();
    }
  }

  private ensureAssetLoaded(url: string): void {
    const existing = this.assets.get(url);
    if (existing && existing.status !== 'error') {
      return;
    }
    if (existing) {
      disposeDrawable(existing.drawable);
    }
    this.controllers.get(url)?.abort();

    const asset: DecodedImageAsset = {
      key: url,
      url,
      status: 'loading',
      version: this.assetVersion++,
      naturalWidth: 0,
      naturalHeight: 0,
      drawable: null,
    };
    this.assets.set(url, asset);

    const controller = new AbortController();
    this.controllers.set(url, controller);

    const scale = Math.max(1, this.getTargetRasterScale());

    void (async () => {
      try {
        const blob = await fetchImageBlob(url, controller.signal);
        if (this.disposed || controller.signal.aborted || this.assets.get(url) !== asset) return;

        const decoded = isSvgMimeOrUrl(blob.type, url)
          ? await decodeSvgToCanvas(blob, 256 * scale, 256 * scale)
          : await decodeRasterBitmap(blob);

        if (this.disposed || controller.signal.aborted || this.assets.get(url) !== asset) {
          disposeDrawable(decoded.drawable);
          return;
        }

        disposeDrawable(asset.drawable);
        asset.drawable = decoded.drawable;
        asset.naturalWidth = decoded.naturalWidth;
        asset.naturalHeight = decoded.naturalHeight;
        asset.error = undefined;
        asset.status = 'ready';
        asset.version = this.assetVersion++;
        this.onChange?.();
      } catch (err) {
        if (this.disposed || controller.signal.aborted || this.assets.get(url) !== asset) return;
        asset.status = 'error';
        asset.error = err instanceof Error ? err.message : String(err);
        this.onChange?.();
      } finally {
        if (this.controllers.get(url) === controller) {
          this.controllers.delete(url);
        }
      }
    })();
  }

  private pruneUnusedAssets(): void {
    const activeUrls = new Set<string>();
    for (const p of this.placements.values()) {
      activeUrls.add(p.url);
    }
    for (const [url, controller] of this.controllers) {
      if (!activeUrls.has(url)) {
        controller.abort();
        this.controllers.delete(url);
      }
    }
    for (const [url, asset] of this.assets) {
      if (!activeUrls.has(url)) {
        disposeDrawable(asset.drawable);
        this.assets.delete(url);
      }
    }
  }

  activeAssetKeys(): Set<string> {
    const keys = new Set<string>();
    for (const asset of this.assets.values()) {
      keys.add(asset.key);
    }
    return keys;
  }

  resolveForLayer(core: WebNvimCore, layerIdx: number, dpr: number): ResolvedLayerImage[] {
    if (this.placements.size === 0) {
      return [];
    }

    const layerGridId = core.layer_grid_id(layerIdx);
    const layerWinId = core.layer_win_id(layerIdx);
    const cellW = core.cell_width();
    const cellH = core.cell_height();
    const cx = core.layer_clip_x(layerIdx);
    const cy = core.layer_clip_y(layerIdx);
    const cw = core.layer_clip_w(layerIdx);
    const ch = core.layer_clip_h(layerIdx);
    const mTop = core.layer_margin_top(layerIdx);
    const mBot = core.layer_margin_bottom(layerIdx);
    const mLeft = core.layer_margin_left(layerIdx);
    const mRight = core.layer_margin_right(layerIdx);

    const vpClipX = cx + mLeft * cellW;
    const vpClipY = cy + mTop * cellH;
    const vpClipW = Math.max(0, cw - (mLeft + mRight) * cellW);
    const vpClipH = Math.max(0, ch - (mTop + mBot) * cellH);

    const originX = core.layer_origin_x(layerIdx);
    const originY = core.layer_origin_y(layerIdx);
    const hasVp = core.layer_has_viewport(layerIdx);
    const vpTopline = core.layer_viewport_topline(layerIdx);
    const scrollOffsetY = core.layer_scroll_offset_y(layerIdx);

    const matched: Array<{ order: number; resolved: ResolvedLayerImage }> = [];

    for (const p of this.placements.values()) {
      let belongs = false;
      if (p.gridId !== undefined && p.gridId > 0) {
        belongs = layerGridId === p.gridId;
      } else if (p.winId !== undefined && p.winId > 0) {
        const resolvedGrid = core.grid_for_win(p.winId);
        belongs = resolvedGrid > 0 ? layerGridId === resolvedGrid : layerWinId === p.winId;
      } else {
        belongs = layerGridId === 1;
      }

      if (!belongs) {
        continue;
      }

      const asset = this.assets.get(p.url);
      const natW = asset?.naturalWidth ?? 0;
      const natH = asset?.naturalHeight ?? 0;

      const effectiveTopline = hasVp ? vpTopline : p.topline;
      const isBufferAnchored = p.anchor === 'buffer';
      const localRow = isBufferAnchored ? mTop + (p.row - effectiveTopline) : mTop + p.row;
      const localCol = mLeft + p.col + p.textoff - p.leftcol;

      const screenX = originX + localCol * cellW;
      const screenY = originY + localRow * cellH + (isBufferAnchored ? scrollOffsetY : 0);

      let screenW: number;
      let screenH: number;
      if (p.pixelWidth !== undefined && p.pixelHeight !== undefined) {
        screenW = p.pixelWidth * dpr;
        screenH = p.pixelHeight * dpr;
      } else if (p.width !== undefined && p.height !== undefined) {
        const boxW = p.width * cellW;
        const boxH = p.height * cellH;
        if (p.fit === 'fill' || natW <= 0 || natH <= 0) {
          screenW = boxW;
          screenH = boxH;
        } else {
          const scale = Math.min(boxW / natW, boxH / natH);
          screenW = natW * scale;
          screenH = natH * scale;
        }
      } else if (p.width !== undefined) {
        screenW = p.width * cellW;
        screenH = natW > 0 ? screenW * (natH / natW) : p.width * cellH;
      } else if (p.height !== undefined) {
        screenH = p.height * cellH;
        screenW = natH > 0 ? screenH * (natW / natH) : p.height * cellW;
      } else {
        screenW = natW > 0 ? natW : cellW * 4;
        screenH = natH > 0 ? natH : cellH * 4;
      }

      const visible =
        vpClipW > 0 &&
        vpClipH > 0 &&
        screenW > 0 &&
        screenH > 0 &&
        screenX + screenW > vpClipX &&
        screenX < vpClipX + vpClipW &&
        screenY + screenH > vpClipY &&
        screenY < vpClipY + vpClipH;

      matched.push({
        order: p.order,
        resolved: {
          imageId: p.imageId,
          src: p.src,
          gridId: layerGridId,
          winId: p.winId ?? layerWinId,
          row: p.row,
          col: p.col,
          width: p.width ?? screenW / Math.max(1, cellW),
          height: p.height ?? screenH / Math.max(1, cellH),
          zindex: p.zindex,
          assetKey: asset?.key ?? p.url,
          assetVersion: asset?.version ?? 0,
          drawable: asset?.drawable ?? null,
          status: asset?.status ?? 'loading',
          naturalWidth: natW,
          naturalHeight: natH,
          screenX,
          screenY,
          screenW,
          screenH,
          clipX: vpClipX,
          clipY: vpClipY,
          clipW: vpClipW,
          clipH: vpClipH,
          visible,
        },
      });
    }

    matched.sort((a, b) => a.resolved.zindex - b.resolved.zindex || a.order - b.order);
    return matched.map((m) => m.resolved);
  }

  resolveAllLayers(core: WebNvimCore, dpr: number): ResolvedLayerImage[] {
    const out: ResolvedLayerImage[] = [];
    const layerCount = core.layer_count();
    for (let i = 0; i < layerCount; i += 1) {
      out.push(...this.resolveForLayer(core, i, dpr));
    }
    return out;
  }

  placementCount(): number {
    return this.placements.size;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const controller of this.controllers.values()) {
      controller.abort();
    }
    this.controllers.clear();
    for (const asset of this.assets.values()) {
      disposeDrawable(asset.drawable);
    }
    this.assets.clear();
    this.placements.clear();
  }
}
