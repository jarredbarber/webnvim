import { FS_ROUTE_PREFIX, type ImagePayload } from '../net/protocol';

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 4096 * 4096;
const TEXTURE_BUDGET_BYTES = 256 * 1024 * 1024;

export interface CellMetrics {
  cellWidth: number;
  cellHeight: number;
  dpr: number;
}

export interface ImageSize {
  cols: number;
  rows: number;
}

export interface ImageTexture {
  texture: WebGLTexture;
  cols: number;
  rows: number;
  /** Size in CSS pixels, before the image is fitted into its cells. */
  width: number;
  height: number;
}

export interface ImageInfo extends ImageSize {
  id: number;
  path: string;
  broken: boolean;
  hasTexture: boolean;
}

interface Entry {
  request: ImagePayload;
  cols: number;
  rows: number;
  width: number;
  height: number;
  broken: boolean;
  texture: WebGLTexture | null;
  bytes: number;
  lastFrame: number;
  loading: Promise<void> | null;
}

interface Decoded {
  source: TexImageSource;
  /** Size in CSS pixels. */
  width: number;
  height: number;
  /** Size of the texture. */
  pixelWidth: number;
  pixelHeight: number;
}

async function decodeImage(path: string, dpr: number, maxSide: number): Promise<Decoded> {
  const resp = await fetch(
    `${FS_ROUTE_PREFIX}/read?path=${encodeURIComponent(path)}&length=${MAX_FILE_BYTES + 1}`,
  );
  if (!resp.ok) throw new Error('cannot read file');
  const bytes = await resp.arrayBuffer();
  if (bytes.byteLength > MAX_FILE_BYTES) throw new Error('file too large');

  // An `<img>` element runs no SVG scripts and loads no external resources.
  const isSvg = path.toLowerCase().endsWith('.svg');
  const url = URL.createObjectURL(new Blob([bytes], { type: isSvg ? 'image/svg+xml' : '' }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode().catch(() => {
      throw new Error('not an image');
    });
    const width = img.naturalWidth || 300;
    const height = img.naturalHeight || 150;
    if (!isSvg) {
      if (width * height > MAX_IMAGE_PIXELS || Math.max(width, height) > maxSide) {
        throw new Error('image too large');
      }
      return { source: img, width, height, pixelWidth: width, pixelHeight: height };
    }
    // Rasterize vectors at device resolution.
    const scale = Math.min(dpr, maxSide / width, maxSide / height);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height);
    return { source: canvas, width, height, pixelWidth: canvas.width, pixelHeight: canvas.height };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** The box that is shown in place of a file that cannot be drawn. */
function brokenImage(reason: string, path: string, dpr: number): Decoded {
  const width = 240;
  const height = 48;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.scale(dpr, dpr);
    ctx.fillStyle = '#3b2a30';
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = '#f38ba8';
    ctx.strokeRect(0.5, 0.5, width - 1, height - 1);
    ctx.fillStyle = '#f38ba8';
    ctx.font = '12px sans-serif';
    ctx.fillText(`Image: ${reason}`, 8, 20, width - 16);
    ctx.fillText(path.slice(path.lastIndexOf('/') + 1), 8, 38, width - 16);
  }
  return { source: canvas, width, height, pixelWidth: canvas.width, pixelHeight: canvas.height };
}

/**
 * Owns the textures of the inline images. Least recently drawn textures are deleted when the
 * budget is exceeded, and are loaded again when a cell shows them.
 */
export class ImageStore {
  private readonly gl: WebGL2RenderingContext;
  private readonly onLoad: () => void;
  private readonly entries = new Map<number, Entry>();
  private totalBytes = 0;
  private frame = 0;
  private dpr = 1;
  private disposed = false;

  constructor(gl: WebGL2RenderingContext, onLoad: () => void) {
    this.gl = gl;
    this.onLoad = onLoad;
  }

  /**
   * Loads an image and returns its size in placeholder cells, or `null` when a newer request
   * took over the ID.
   */
  async register(request: ImagePayload, metrics: CellMetrics): Promise<ImageSize | null> {
    this.dpr = metrics.dpr;
    this.release(this.entries.get(request.id));
    const entry: Entry = {
      request,
      cols: 1,
      rows: 1,
      width: 1,
      height: 1,
      broken: false,
      texture: null,
      bytes: 0,
      lastFrame: this.frame,
      loading: null,
    };
    this.entries.set(request.id, entry);
    await this.load(entry);
    if (this.disposed || this.entries.get(request.id) !== entry) return null;

    const cellW = metrics.cellWidth * request.cellSpan;
    const width = entry.width * metrics.dpr;
    const height = entry.height * metrics.dpr;
    const scale = Math.min(
      1,
      (request.maxCols * cellW) / width,
      (request.maxRows * metrics.cellHeight) / height,
    );
    entry.cols = Math.max(1, Math.ceil((width * scale) / cellW - 0.01));
    entry.rows = Math.max(1, Math.ceil((height * scale) / metrics.cellHeight - 0.01));
    return { cols: entry.cols, rows: entry.rows };
  }

  /** Returns the texture to draw now, and starts a load when the texture is gone. */
  get(id: number): ImageTexture | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    entry.lastFrame = this.frame;
    if (!entry.texture) {
      if (!entry.loading) void this.load(entry).then(this.onLoad);
      return null;
    }
    const { texture, cols, rows, width, height } = entry;
    return { texture, cols, rows, width, height };
  }

  /** Deletes textures that the last frame did not draw, oldest first, down to the budget. */
  endFrame(): void {
    if (this.totalBytes > TEXTURE_BUDGET_BYTES) {
      const unused = [...this.entries.values()]
        .filter((e) => e.texture && e.lastFrame < this.frame)
        .sort((a, b) => a.lastFrame - b.lastFrame);
      for (const entry of unused) {
        if (this.totalBytes <= TEXTURE_BUDGET_BYTES) break;
        this.release(entry);
      }
    }
    this.frame += 1;
  }

  /** Forgets the textures of a lost WebGL context. */
  contextLost(): void {
    for (const entry of this.entries.values()) {
      entry.texture = null;
      entry.bytes = 0;
    }
    this.totalBytes = 0;
  }

  info(): ImageInfo[] {
    return [...this.entries.values()].map((e) => ({
      id: e.request.id,
      path: e.request.path,
      cols: e.cols,
      rows: e.rows,
      broken: e.broken,
      hasTexture: e.texture !== null,
    }));
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.entries.values()) this.release(entry);
    this.entries.clear();
  }

  private release(entry: Entry | undefined): void {
    if (!entry?.texture) return;
    this.gl.deleteTexture(entry.texture);
    this.totalBytes -= entry.bytes;
    entry.texture = null;
    entry.bytes = 0;
  }

  private load(entry: Entry): Promise<void> {
    const { path } = entry.request;
    const gl = this.gl;
    entry.loading = (async () => {
      const maxSide = Math.min(4096, gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096);
      let decoded: Decoded;
      try {
        decoded = await decodeImage(path, this.dpr, maxSide);
        entry.broken = false;
      } catch (err) {
        decoded = brokenImage(err instanceof Error ? err.message : String(err), path, this.dpr);
        entry.broken = true;
      }
      entry.loading = null;
      if (this.disposed || this.entries.get(entry.request.id) !== entry) return;
      try {
        this.upload(entry, decoded);
      } catch (err) {
        // For example, an SVG that taints its canvas cannot become a texture.
        decoded = brokenImage(err instanceof Error ? err.message : String(err), path, this.dpr);
        entry.broken = true;
        this.upload(entry, decoded);
      }
      entry.width = decoded.width;
      entry.height = decoded.height;
    })();
    return entry.loading;
  }

  private upload(entry: Entry, decoded: Decoded): void {
    const gl = this.gl;
    if (gl.isContextLost()) return;
    this.release(entry);
    const texture = gl.createTexture();
    if (!texture) return;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // Premultiplied, so that transparent pixels do not darken the edges when scaled down.
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, decoded.source);
    } catch (err) {
      gl.deleteTexture(texture);
      throw err;
    } finally {
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    }
    gl.generateMipmap(gl.TEXTURE_2D);
    entry.texture = texture;
    // A third more for the mipmaps.
    entry.bytes = Math.ceil((decoded.pixelWidth * decoded.pixelHeight * 16) / 3);
    this.totalBytes += entry.bytes;
  }
}
