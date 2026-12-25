import type { WebNvimCore } from '../wasm-pkg/webnvim_wasm';
import type { ImagePayload } from '../net/protocol';
import { FallbackRasterizer } from './fallbackRasterizer';
import {
  ImageStore,
  type ImageInfo,
  type ImageSize,
} from './imageStore';

const QUAD_VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec4 a_rect;
layout(location = 2) in vec4 a_color;

uniform vec2 u_resolution;
uniform float u_scroll_offset;
out vec4 v_color;

void main() {
  vec2 px = a_rect.xy + a_pos * a_rect.zw;
  px.y += u_scroll_offset;
  vec2 clip = (px / u_resolution) * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_color = a_color;
}
`;

const QUAD_FS = `#version 300 es
precision mediump float;
in vec4 v_color;
out vec4 outColor;

void main() {
  outColor = v_color;
}
`;

const GLYPH_VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec4 a_rect;
layout(location = 2) in vec4 a_uv;
layout(location = 3) in vec4 a_color;

uniform vec2 u_resolution;
uniform float u_scroll_offset;
out vec2 v_uv;
out vec4 v_color;
flat out float v_page;
flat out float v_is_color;

void main() {
  vec2 px = a_rect.xy + a_pos * a_rect.zw;
  px.y += u_scroll_offset;
  vec2 clip = (px / u_resolution) * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_uv = mix(a_uv.xy, a_uv.zw, a_pos);
  v_page = floor(a_color.a + 0.25);
  v_is_color = fract(a_color.a) > 0.25 ? 1.0 : 0.0;
  v_color = vec4(a_color.rgb, 1.0);
}
`;

const GLYPH_FS = `#version 300 es
precision mediump float;
precision mediump sampler2DArray;
uniform sampler2DArray u_atlas;
in vec2 v_uv;
in vec4 v_color;
flat in float v_page;
flat in float v_is_color;
out vec4 outColor;

void main() {
  vec4 tex = texture(u_atlas, vec3(v_uv, floor(v_page + 0.5)));
  vec3 rgb = mix(v_color.rgb, tex.rgb, v_is_color);
  outColor = vec4(rgb, v_color.a * tex.a);
}
`;

const IMAGE_VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec4 a_rect;
layout(location = 2) in vec4 a_cell;

uniform vec2 u_resolution;
uniform float u_scroll_offset;
uniform vec2 u_cells;
uniform vec2 u_size;
uniform float u_dpr;
out vec2 v_uv;

void main() {
  vec2 px = a_rect.xy + a_pos * a_rect.zw;
  px.y += u_scroll_offset;
  vec2 clip = (px / u_resolution) * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  // Fit the image into its box of cells without distortion, at most at its natural size.
  vec2 box = u_cells * a_rect.zw;
  float scale = min(u_dpr, min(box.x / u_size.x, box.y / u_size.y));
  v_uv = (a_cell.xy + a_pos) * a_rect.zw / (u_size * scale);
}
`;

const IMAGE_FS = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
in vec2 v_uv;
out vec4 outColor;

void main() {
  if (v_uv.x > 1.0 || v_uv.y > 1.0) {
    discard;
  }
  vec4 tex = texture(u_tex, v_uv);
  outColor = vec4(tex.rgb / max(tex.a, 0.001), tex.a);
}
`;

const PRIMITIVE_VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec4 a_rect;
layout(location = 2) in vec4 a_color;
layout(location = 3) in vec4 a_meta;

uniform vec2 u_resolution;
uniform float u_scroll_offset;
out vec2 v_local;
out vec2 v_size;
out vec4 v_color;
out vec4 v_meta;

void main() {
  vec2 px = a_rect.xy + a_pos * a_rect.zw;
  px.y += u_scroll_offset;
  vec2 clip = (px / u_resolution) * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_local = a_pos;
  v_size = a_rect.zw;
  v_color = a_color;
  v_meta = a_meta;
}
`;

const PRIMITIVE_FS = `#version 300 es
precision highp float;
in vec2 v_local;
in vec2 v_size;
in vec4 v_color;
in vec4 v_meta;
out vec4 outColor;

void main() {
  int kind = int(v_meta.x + 0.5);
  float alpha = 1.0;

  if (kind == 1) {
    // Shade block (░ 25%, ▒ 50%, ▓ 75%)
    vec2 cell = mod(floor(gl_FragCoord.xy), 2.0);
    if (v_meta.y < 0.35) {
      alpha = (cell.x < 0.5 && cell.y < 0.5) ? 1.0 : 0.0;
    } else if (v_meta.y < 0.65) {
      alpha = (abs(cell.x - cell.y) < 0.5) ? 1.0 : 0.0;
    } else {
      alpha = (cell.x < 0.5 && cell.y < 0.5) ? 0.0 : 1.0;
    }
  } else if (kind == 2) {
    // Diagonal box drawing (╱ or ╲)
    vec2 p = v_local * v_size;
    float half_t = max(0.5, v_meta.z * 0.5);
    vec2 a = v_meta.y < 0.5 ? vec2(0.0, v_size.y) : vec2(0.0, 0.0);
    vec2 b = v_meta.y < 0.5 ? vec2(v_size.x, 0.0) : v_size;
    vec2 ab = b - a;
    float t = clamp(dot(p - a, ab) / max(dot(ab, ab), 1e-5), 0.0, 1.0);
    float dist = length(p - (a + ab * t));
    alpha = 1.0 - smoothstep(half_t - 0.55, half_t + 0.55, dist);
  } else if (kind == 3) {
    // Rounded box corners (╭ ╮ ╯ ╰)
    int corner = int(v_meta.y + 0.5);
    vec2 p = v_local * v_size;
    float half_t = max(0.5, v_meta.z * 0.5);
    bool flip_x = (corner == 1 || corner == 2);
    bool flip_y = (corner == 2 || corner == 3);
    vec2 q = vec2(flip_x ? (v_size.x - p.x) : p.x, flip_y ? (v_size.y - p.y) : p.y);
    vec2 mid = v_size * 0.5;
    float r = min(mid.x, mid.y);
    vec2 c = mid + vec2(r);
    float dist;
    if (q.x <= c.x && q.y <= c.y) {
      dist = abs(length(q - c) - r);
    } else {
      float d_h = (q.x >= c.x && q.x <= v_size.x) ? abs(q.y - mid.y) : length(q - vec2(c.x, mid.y));
      float d_v = (q.y >= c.y && q.y <= v_size.y) ? abs(q.x - mid.x) : length(q - vec2(mid.x, c.y));
      dist = min(d_h, d_v);
    }
    alpha = 1.0 - smoothstep(half_t - 0.55, half_t + 0.55, dist);
  } else if (kind == 4) {
    // Undercurl sine wave
    vec2 p = v_local * v_size;
    float period = max(v_meta.y, 2.0);
    float half_t = max(0.5, v_meta.z * 0.5);
    float amp = max(0.5, v_size.y * 0.5 - half_t - 0.5);
    float freq = 6.2831853 / period;
    float phase = (p.x + v_meta.w) * freq;
    float wave_y = v_size.y * 0.5 + amp * sin(phase);
    float slope = amp * freq * cos(phase);
    float dist = abs(p.y - wave_y) / sqrt(1.0 + slope * slope);
    alpha = 1.0 - smoothstep(half_t - 0.55, half_t + 0.55, dist);
  } else if (kind == 5) {
    // Underdotted
    vec2 p = v_local * v_size;
    float pitch = max(v_meta.y, 2.0);
    float radius = max(0.6, v_meta.z);
    float cell_x = mod(p.x + v_meta.w, pitch) - pitch * 0.5;
    float dist = length(vec2(cell_x, p.y - v_size.y * 0.5));
    alpha = 1.0 - smoothstep(radius - 0.5, radius + 0.5, dist);
  } else if (kind == 6) {
    // Underdashed
    vec2 p = v_local * v_size;
    float pitch = max(v_meta.y, 2.0);
    float dash_w = pitch * v_meta.z;
    float local_x = mod(p.x + v_meta.w, pitch);
    float dist = max(local_x - dash_w, -local_x);
    alpha = 1.0 - smoothstep(-0.5, 0.5, dist);
  }

  if (alpha <= 0.0) {
    discard;
  }
  outColor = vec4(v_color.rgb, v_color.a * alpha);
}
`;

const FULLSCREEN_VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;

void main() {
  vec2 clip = a_pos * 2.0 - 1.0;
  gl_Position = vec4(clip.x, clip.y, 0.0, 1.0);
  v_uv = a_pos;
}
`;

const BLUR_FS = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
uniform vec2 u_texel_dir;
in vec2 v_uv;
out vec4 outColor;

void main() {
  vec4 sum = texture(u_tex, v_uv) * 0.227027;
  sum += texture(u_tex, v_uv + u_texel_dir * 1.384615) * 0.316216;
  sum += texture(u_tex, v_uv - u_texel_dir * 1.384615) * 0.316216;
  sum += texture(u_tex, v_uv + u_texel_dir * 3.230769) * 0.070270;
  sum += texture(u_tex, v_uv - u_texel_dir * 3.230769) * 0.070270;
  outColor = vec4(sum.rgb, 1.0);
}
`;

const BLIT_FS = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
in vec2 v_uv;
out vec4 outColor;

void main() {
  outColor = vec4(texture(u_tex, v_uv).rgb, 1.0);
}
`;

function createPrograms(
  gl: WebGL2RenderingContext,
  defs: ReadonlyArray<readonly [string, string]>,
): WebGLProgram[] {
  const entries: Array<{ vs: WebGLShader; fs: WebGLShader; program: WebGLProgram }> = [];
  const cleanupEntries = (): void => {
    for (const e of entries) {
      gl.deleteShader(e.vs);
      gl.deleteShader(e.fs);
      gl.deleteProgram(e.program);
    }
  };

  for (const [vsSource, fsSource] of defs) {
    const vs = gl.createShader(gl.VERTEX_SHADER);
    if (!vs) {
      cleanupEntries();
      throw new Error('Failed to create WebGL shader');
    }
    gl.shaderSource(vs, vsSource);
    gl.compileShader(vs);

    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    if (!fs) {
      gl.deleteShader(vs);
      cleanupEntries();
      throw new Error('Failed to create WebGL shader');
    }
    gl.shaderSource(fs, fsSource);
    gl.compileShader(fs);

    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      cleanupEntries();
      throw new Error('Failed to create WebGL program');
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    entries.push({ vs, fs, program });
  }

  let error: Error | null = null;
  const programs: WebGLProgram[] = [];
  for (const { vs, fs, program } of entries) {
    if (!error && !gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const vsOk = gl.getShaderParameter(vs, gl.COMPILE_STATUS);
      const fsOk = gl.getShaderParameter(fs, gl.COMPILE_STATUS);
      const info = !vsOk
        ? (gl.getShaderInfoLog(vs) ?? 'Unknown vertex shader compile error')
        : !fsOk
          ? (gl.getShaderInfoLog(fs) ?? 'Unknown fragment shader compile error')
          : (gl.getProgramInfoLog(program) ?? 'Unknown link error');
      error = new Error(info);
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (error) {
      gl.deleteProgram(program);
    } else {
      programs.push(program);
    }
  }
  if (error) {
    for (const p of programs) {
      gl.deleteProgram(p);
    }
    throw error;
  }
  return programs;
}

function createInstancedQuadVao(
  gl: WebGL2RenderingContext,
  unitQuadVbo: WebGLBuffer,
  instanceVbo: WebGLBuffer,
  vec4AttrCount: number,
): WebGLVertexArrayObject {
  const vao = gl.createVertexArray()!;
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, unitQuadVbo);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  const strideBytes = vec4AttrCount * 16;
  gl.bindBuffer(gl.ARRAY_BUFFER, instanceVbo);
  for (let i = 0; i < vec4AttrCount; i++) {
    const loc = i + 1;
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, strideBytes, i * 16);
    gl.vertexAttribDivisor(loc, 1);
  }
  return vao;
}

function createRgbaTexture(
  gl: WebGL2RenderingContext,
  width: number,
  height: number,
): WebGLTexture {
  const tex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  return tex;
}

function createFramebufferWithTexture(
  gl: WebGL2RenderingContext,
  width: number,
  height: number,
): { fbo: WebGLFramebuffer; tex: WebGLTexture } {
  const tex = createRgbaTexture(gl, width, height);
  const fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { fbo, tex };
}

export interface GridDimensions {
  cols: number;
  rows: number;
  widthPx: number;
  heightPx: number;
  dpr: number;
  rect: {
    left: number;
    top: number;
    width: number;
    height: number;
  };
}

export interface WebGL2RendererOptions {
  backdropBlur?: boolean;
  /** Test-only option to keep the drawing buffer intact for external `gl.readPixels` calls. Defaults to `false`. */
  preserveDrawingBuffer?: boolean;
  onContextLost?: () => void;
  onContextRestored?: () => void;
  onDprChange?: (dpr: number) => void;
  /** An image texture was loaded again, so the frame must be drawn again. */
  onImageLoad?: () => void;
}

export const MIN_DPR = 0.25;

export function normalizeDpr(rawDpr: number): number {
  return Number.isFinite(rawDpr) && rawDpr > 0 ? Math.max(MIN_DPR, rawDpr) : 1;
}

function readRawDpr(): number {
  return typeof window !== 'undefined' &&
    Number.isFinite(window.devicePixelRatio) &&
    window.devicePixelRatio > 0
    ? window.devicePixelRatio
    : 1;
}

const LAYER_KIND_SPLIT = 1;
const LAYER_KIND_MESSAGE = 2;
const LAYER_KIND_FLOAT = 3;

export class WebGL2Renderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private readonly memory: WebAssembly.Memory;

  private quadProgram: WebGLProgram | null = null;
  private quadResolutionLoc: WebGLUniformLocation | null = null;
  private quadScrollOffsetLoc: WebGLUniformLocation | null = null;
  private bgVao: WebGLVertexArrayObject | null = null;
  private bgInstanceVbo: WebGLBuffer | null = null;
  private overlayVao: WebGLVertexArrayObject | null = null;
  private overlayInstanceVbo: WebGLBuffer | null = null;
  private chromeVao: WebGLVertexArrayObject | null = null;
  private chromeInstanceVbo: WebGLBuffer | null = null;

  private glyphProgram: WebGLProgram | null = null;
  private glyphResolutionLoc: WebGLUniformLocation | null = null;
  private glyphScrollOffsetLoc: WebGLUniformLocation | null = null;
  private glyphAtlasLoc: WebGLUniformLocation | null = null;
  private glyphVao: WebGLVertexArrayObject | null = null;
  private glyphInstanceVbo: WebGLBuffer | null = null;

  private primitiveProgram: WebGLProgram | null = null;
  private primitiveResolutionLoc: WebGLUniformLocation | null = null;
  private primitiveScrollOffsetLoc: WebGLUniformLocation | null = null;
  private primitiveVao: WebGLVertexArrayObject | null = null;
  private primitiveInstanceVbo: WebGLBuffer | null = null;

  private imageProgram: WebGLProgram | null = null;
  private imageResolutionLoc: WebGLUniformLocation | null = null;
  private imageScrollOffsetLoc: WebGLUniformLocation | null = null;
  private imageCellsLoc: WebGLUniformLocation | null = null;
  private imageSizeLoc: WebGLUniformLocation | null = null;
  private imageDprLoc: WebGLUniformLocation | null = null;
  private imageVao: WebGLVertexArrayObject | null = null;
  private imageInstanceVbo: WebGLBuffer | null = null;
  private imageVboCapacityBytes = 0;
  private readonly images: ImageStore;

  private blurProgram: WebGLProgram | null = null;
  private blurTexLoc: WebGLUniformLocation | null = null;
  private blurTexelDirLoc: WebGLUniformLocation | null = null;

  private blitProgram: WebGLProgram | null = null;
  private blitTexLoc: WebGLUniformLocation | null = null;

  private screenQuadVao: WebGLVertexArrayObject | null = null;
  private unitQuadVbo: WebGLBuffer | null = null;
  private atlasTexture: WebGLTexture | null = null;
  private atlasTexWidth = 0;
  private atlasTexHeight = 0;
  private atlasTexDepth = 0;
  private fallbackRasterizer: FallbackRasterizer | null = null;
  private contextLost = false;
  private forceAtlasUpload = false;
  private disposed = false;

  private readonly emptyFloat32 = new Float32Array(0);
  private readonly chromeQuadScratch = new Float32Array(2 * 8);

  private readonly onContextLostCallback?: () => void;
  private readonly onContextRestoredCallback?: () => void;
  private readonly onDprChangeCallback?: (dpr: number) => void;

  private backdropBlurExplicit: boolean | undefined;
  private reducedTransparencyMql: MediaQueryList | null = null;
  private reducedMotionMql: MediaQueryList | null = null;
  private reducedPrefMatched = false;
  private readonly onReducedPrefChange = (): void => {
    this.reducedPrefMatched = Boolean(
      this.reducedTransparencyMql?.matches || this.reducedMotionMql?.matches,
    );
  };
  private dprMql: MediaQueryList | null = null;
  private observedRawDpr = 1;
  private dprResizeListening = false;
  private currentDpr = 1;

  private fboWidth = 0;
  private fboHeight = 0;
  private blurWidth = 0;
  private blurHeight = 0;
  private sceneFbo: WebGLFramebuffer | null = null;
  private sceneTex: WebGLTexture | null = null;
  private blurTempFbo: WebGLFramebuffer | null = null;
  private blurTempTex: WebGLTexture | null = null;
  private blurOutFbo: WebGLFramebuffer | null = null;
  private blurOutTex: WebGLTexture | null = null;

  constructor(
    canvas: HTMLCanvasElement,
    memory: WebAssembly.Memory,
    options: WebGL2RendererOptions = {},
  ) {
    this.canvas = canvas;
    this.memory = memory;
    this.backdropBlurExplicit = options.backdropBlur;
    this.onContextLostCallback = options.onContextLost;
    this.onContextRestoredCallback = options.onContextRestored;
    this.onDprChangeCallback = options.onDprChange;

    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: Boolean(options.preserveDrawingBuffer),
    });
    if (!gl) {
      throw new Error('WebGL2 context unavailable');
    }
    this.gl = gl;
    this.images = new ImageStore(gl, () => options.onImageLoad?.());
    this.contextLost = Boolean(gl.isContextLost?.());
    if (!this.contextLost) {
      this.initGlResources();
    }

    this.canvas.addEventListener?.('webglcontextlost', this.handleContextLost);
    this.canvas.addEventListener?.('webglcontextrestored', this.handleContextRestored);

    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      this.reducedTransparencyMql = window.matchMedia('(prefers-reduced-transparency: reduce)');
      this.reducedMotionMql = window.matchMedia('(prefers-reduced-motion: reduce)');
      this.onReducedPrefChange();
      this.reducedTransparencyMql?.addEventListener?.('change', this.onReducedPrefChange);
      this.reducedMotionMql?.addEventListener?.('change', this.onReducedPrefChange);
    }

    if (this.onDprChangeCallback) {
      this.observedRawDpr = readRawDpr();
      this.currentDpr = normalizeDpr(this.observedRawDpr);
      this.rearmDprMediaQuery(this.observedRawDpr);
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('resize', this.handleWindowResize, { passive: true });
        this.dprResizeListening = true;
      }
    }
  }

  private initGlResources(): void {
    const gl = this.gl;

    const [
      quadProgram,
      glyphProgram,
      primitiveProgram,
      imageProgram,
      blurProgram,
      blitProgram,
    ] = createPrograms(gl, [
      [QUAD_VS, QUAD_FS],
      [GLYPH_VS, GLYPH_FS],
      [PRIMITIVE_VS, PRIMITIVE_FS],
      [IMAGE_VS, IMAGE_FS],
      [FULLSCREEN_VS, BLUR_FS],
      [FULLSCREEN_VS, BLIT_FS],
    ]);

    this.quadProgram = quadProgram;
    this.quadResolutionLoc = gl.getUniformLocation(this.quadProgram, 'u_resolution');
    this.quadScrollOffsetLoc = gl.getUniformLocation(this.quadProgram, 'u_scroll_offset');

    this.glyphProgram = glyphProgram;
    this.glyphResolutionLoc = gl.getUniformLocation(this.glyphProgram, 'u_resolution');
    this.glyphScrollOffsetLoc = gl.getUniformLocation(this.glyphProgram, 'u_scroll_offset');
    this.glyphAtlasLoc = gl.getUniformLocation(this.glyphProgram, 'u_atlas');

    this.primitiveProgram = primitiveProgram;
    this.primitiveResolutionLoc = gl.getUniformLocation(this.primitiveProgram, 'u_resolution');
    this.primitiveScrollOffsetLoc = gl.getUniformLocation(this.primitiveProgram, 'u_scroll_offset');

    this.imageProgram = imageProgram;
    this.imageResolutionLoc = gl.getUniformLocation(this.imageProgram, 'u_resolution');
    this.imageScrollOffsetLoc = gl.getUniformLocation(this.imageProgram, 'u_scroll_offset');
    this.imageCellsLoc = gl.getUniformLocation(this.imageProgram, 'u_cells');
    this.imageSizeLoc = gl.getUniformLocation(this.imageProgram, 'u_size');
    this.imageDprLoc = gl.getUniformLocation(this.imageProgram, 'u_dpr');

    this.blurProgram = blurProgram;
    this.blurTexLoc = gl.getUniformLocation(this.blurProgram, 'u_tex');
    this.blurTexelDirLoc = gl.getUniformLocation(this.blurProgram, 'u_texel_dir');

    this.blitProgram = blitProgram;
    this.blitTexLoc = gl.getUniformLocation(this.blitProgram, 'u_tex');

    const unitQuad = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);
    this.unitQuadVbo = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.unitQuadVbo);
    gl.bufferData(gl.ARRAY_BUFFER, unitQuad, gl.STATIC_DRAW);

    // Simple unit-quad VAO for shadow, blur, and blit passes
    this.screenQuadVao = gl.createVertexArray()!;
    gl.bindVertexArray(this.screenQuadVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.unitQuadVbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    // Quad VAOs (bg, overlay, and split/message chrome instances: 8 floats = 2 vec4)
    this.bgInstanceVbo = gl.createBuffer()!;
    this.bgVao = createInstancedQuadVao(gl, this.unitQuadVbo, this.bgInstanceVbo, 2);

    this.overlayInstanceVbo = gl.createBuffer()!;
    this.overlayVao = createInstancedQuadVao(gl, this.unitQuadVbo, this.overlayInstanceVbo, 2);

    this.chromeInstanceVbo = gl.createBuffer()!;
    this.chromeVao = createInstancedQuadVao(gl, this.unitQuadVbo, this.chromeInstanceVbo, 2);

    // Glyph VAO (glyph instances: 12 floats = 3 vec4)
    this.glyphInstanceVbo = gl.createBuffer()!;
    this.glyphVao = createInstancedQuadVao(gl, this.unitQuadVbo, this.glyphInstanceVbo, 3);

    // Primitive VAO (box-drawing, block elements, text decorations: 12 floats = 3 vec4)
    this.primitiveInstanceVbo = gl.createBuffer()!;
    this.primitiveVao = createInstancedQuadVao(gl, this.unitQuadVbo, this.primitiveInstanceVbo, 3);

    // Image VAO (image instances: 8 floats = 2 vec4)
    this.imageInstanceVbo = gl.createBuffer()!;
    this.imageVao = createInstancedQuadVao(gl, this.unitQuadVbo, this.imageInstanceVbo, 2);
    this.imageVboCapacityBytes = 0;

    gl.bindVertexArray(null);

    this.atlasTexture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.atlasTexture);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.atlasTexWidth = 0;
    this.atlasTexHeight = 0;
    this.atlasTexDepth = 0;

    this.resetBlurTargetState();

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  }

  private resetBlurTargetState(): void {
    this.sceneFbo = null;
    this.sceneTex = null;
    this.blurTempFbo = null;
    this.blurTempTex = null;
    this.blurOutFbo = null;
    this.blurOutTex = null;
    this.fboWidth = 0;
    this.fboHeight = 0;
    this.blurWidth = 0;
    this.blurHeight = 0;
  }

  private resetGpuStateAfterContextLoss(): void {
    this.quadProgram = null;
    this.quadResolutionLoc = null;
    this.quadScrollOffsetLoc = null;
    this.bgVao = null;
    this.bgInstanceVbo = null;
    this.overlayVao = null;
    this.overlayInstanceVbo = null;
    this.chromeVao = null;
    this.chromeInstanceVbo = null;

    this.glyphProgram = null;
    this.glyphResolutionLoc = null;
    this.glyphScrollOffsetLoc = null;
    this.glyphAtlasLoc = null;
    this.glyphVao = null;
    this.glyphInstanceVbo = null;

    this.primitiveProgram = null;
    this.primitiveResolutionLoc = null;
    this.primitiveScrollOffsetLoc = null;
    this.primitiveVao = null;
    this.primitiveInstanceVbo = null;

    this.imageProgram = null;
    this.imageResolutionLoc = null;
    this.imageScrollOffsetLoc = null;
    this.imageCellsLoc = null;
    this.imageSizeLoc = null;
    this.imageDprLoc = null;
    this.imageVao = null;
    this.imageInstanceVbo = null;
    this.imageVboCapacityBytes = 0;
    this.images.contextLost();

    this.blurProgram = null;
    this.blurTexLoc = null;
    this.blurTexelDirLoc = null;

    this.blitProgram = null;
    this.blitTexLoc = null;

    this.screenQuadVao = null;
    this.unitQuadVbo = null;
    this.atlasTexture = null;
    this.atlasTexWidth = 0;
    this.atlasTexHeight = 0;
    this.atlasTexDepth = 0;
    this.resetBlurTargetState();
  }

  private readonly handleContextLost = (event: Event): void => {
    if (this.disposed) return;
    event.preventDefault?.();
    this.contextLost = true;
    this.resetGpuStateAfterContextLoss();
    this.onContextLostCallback?.();
  };

  private readonly handleContextRestored = (): void => {
    if (this.disposed) return;
    if (this.gl.isContextLost?.()) return;
    this.contextLost = false;
    try {
      this.initGlResources();
    } catch (err) {
      if (this.gl.isContextLost?.()) {
        this.contextLost = true;
        this.resetGpuStateAfterContextLoss();
        return;
      }
      throw err;
    }
    this.forceAtlasUpload = true;
    this.onContextRestoredCallback?.();
  };

  private readonly handleDprMediaChange = (): void => {
    if (this.disposed) return;
    const rawDpr = readRawDpr();
    this.observedRawDpr = rawDpr;
    this.rearmDprMediaQuery(rawDpr);
    this.onDprChangeCallback?.(normalizeDpr(rawDpr));
  };

  private readonly handleWindowResize = (): void => {
    if (this.disposed) return;
    const rawDpr = readRawDpr();
    if (rawDpr === this.observedRawDpr) return;
    this.observedRawDpr = rawDpr;
    this.rearmDprMediaQuery(rawDpr);
    this.onDprChangeCallback?.(normalizeDpr(rawDpr));
  };

  private rearmDprMediaQuery(rawDpr: number): void {
    this.dprMql?.removeEventListener?.('change', this.handleDprMediaChange);
    this.dprMql = null;
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      this.dprMql = window.matchMedia(`(resolution: ${rawDpr}dppx)`);
      this.dprMql?.addEventListener?.('change', this.handleDprMediaChange);
    }
  }

  setBackdropBlur(enabled: boolean | undefined): void {
    this.backdropBlurExplicit = enabled;
  }

  isBackdropBlurEnabled(): boolean {
    if (this.backdropBlurExplicit !== undefined) {
      return this.backdropBlurExplicit;
    }
    return !this.reducedPrefMatched;
  }

  measureAndResizeCanvas(core: WebNvimCore, fontSizeCss: number, lineHeight: number): GridDimensions {
    const rawDpr = readRawDpr();
    const dpr = normalizeDpr(rawDpr);
    this.currentDpr = dpr;
    if (this.onDprChangeCallback && rawDpr !== this.observedRawDpr) {
      this.observedRawDpr = rawDpr;
      this.rearmDprMediaQuery(rawDpr);
    }
    const rect = this.canvas.getBoundingClientRect();
    const widthPx = Math.max(1, Math.floor(rect.width * dpr));
    const heightPx = Math.max(1, Math.floor(rect.height * dpr));

    if (this.canvas.width !== widthPx || this.canvas.height !== heightPx) {
      this.canvas.width = widthPx;
      this.canvas.height = heightPx;
    }

    core.set_metrics(fontSizeCss, lineHeight, dpr);
    const cols = Math.max(10, Math.floor(widthPx / core.cell_width()));
    const rows = Math.max(4, Math.floor(heightPx / core.cell_height()));
    return {
      cols,
      rows,
      widthPx,
      heightPx,
      dpr,
      rect: {
        left: rect.left ?? 0,
        top: rect.top ?? 0,
        width: rect.width,
        height: rect.height,
      },
    };
  }

  private ensureBlurTargets(w: number, h: number): boolean {
    const gl = this.gl;
    const bw = Math.max(1, Math.floor(w / 2));
    const bh = Math.max(1, Math.floor(h / 2));
    if (this.fboWidth === w && this.fboHeight === h && this.sceneFbo) {
      return true;
    }
    this.disposeBlurTargets();

    const scene = createFramebufferWithTexture(gl, w, h);
    const temp = createFramebufferWithTexture(gl, bw, bh);
    const out = createFramebufferWithTexture(gl, bw, bh);
    this.sceneFbo = scene.fbo;
    this.sceneTex = scene.tex;
    this.blurTempFbo = temp.fbo;
    this.blurTempTex = temp.tex;
    this.blurOutFbo = out.fbo;
    this.blurOutTex = out.tex;
    this.fboWidth = w;
    this.fboHeight = h;
    this.blurWidth = bw;
    this.blurHeight = bh;
    return true;
  }

  private disposeBlurTargets(): void {
    const gl = this.gl;
    if (this.sceneFbo) gl.deleteFramebuffer(this.sceneFbo);
    if (this.sceneTex) gl.deleteTexture(this.sceneTex);
    if (this.blurTempFbo) gl.deleteFramebuffer(this.blurTempFbo);
    if (this.blurTempTex) gl.deleteTexture(this.blurTempTex);
    if (this.blurOutFbo) gl.deleteFramebuffer(this.blurOutFbo);
    if (this.blurOutTex) gl.deleteTexture(this.blurOutTex);
    this.resetBlurTargetState();
  }

  private resolvePendingFallbackGlyphs(core: WebNvimCore): void {
    if (typeof core.pending_fallback_count !== 'function') return;
    if (core.pending_fallback_count() === 0) return;

    if (!this.fallbackRasterizer) {
      if (!FallbackRasterizer.isSupported()) return;
      this.fallbackRasterizer = new FallbackRasterizer();
    }

    for (let pass = 0; pass < 4; pass += 1) {
      const count = core.pending_fallback_count();
      if (count === 0) break;

      const fontSizePx = core.font_size_px();
      const cellW = core.cell_width();
      const cellH = core.cell_height();
      const baseline = core.baseline();

      const pending: Array<{
        glyphId: number;
        text: string;
        spanCols: number;
        bold: boolean;
        italic: boolean;
      }> = [];
      for (let i = 0; i < count; i += 1) {
        pending.push({
          glyphId: core.pending_fallback_glyph_id(i),
          text: core.pending_fallback_text(i),
          spanCols: core.pending_fallback_span_cols(i),
          bold: core.pending_fallback_bold(i),
          italic: core.pending_fallback_italic(i),
        });
      }

      const glyphs = this.fallbackRasterizer.rasterizeBatch(
        pending,
        fontSizePx,
        cellW,
        cellH,
        baseline,
      );
      for (let i = 0; i < pending.length; i += 1) {
        const req = pending[i];
        const glyph = glyphs[i];
        core.upload_fallback_glyph(
          req.glyphId,
          req.bold,
          req.italic,
          glyph.width,
          glyph.height,
          glyph.left,
          glyph.top,
          glyph.isColor,
          glyph.rgba,
        );
      }

      core.rebuild_if_dirty();
    }
  }

  private uploadAtlasIfDirty(core: WebNvimCore): void {
    if (!this.forceAtlasUpload && !core.atlas_dirty()) return;
    if (!this.atlasTexture) return;
    const gl = this.gl;
    const w = core.atlas_width();
    const h = core.atlas_height();
    const pages = core.atlas_page_count();
    if (w <= 0 || h <= 0 || pages <= 0) {
      this.forceAtlasUpload = false;
      if (core.atlas_dirty()) {
        core.clear_atlas_dirty();
      }
      return;
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.atlasTexture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

    const needsRealloc =
      this.forceAtlasUpload ||
      this.atlasTexWidth !== w ||
      this.atlasTexHeight !== h ||
      this.atlasTexDepth !== pages;

    if (needsRealloc) {
      gl.texImage3D(
        gl.TEXTURE_2D_ARRAY,
        0,
        gl.RGBA8,
        w,
        h,
        pages,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        null,
      );
      this.atlasTexWidth = w;
      this.atlasTexHeight = h;
      this.atlasTexDepth = pages;
    }

    const rowStrideBytes = w * 4;
    for (let p = 0; p < pages; p += 1) {
      if (!needsRealloc && !core.atlas_page_dirty(p)) continue;
      const fullPage = needsRealloc || core.atlas_page_needs_full_upload(p);
      const ptr = core.atlas_page_ptr(p);
      const len = core.atlas_page_len(p);
      if (fullPage) {
        const populatedHeight = Math.min(h, core.atlas_page_populated_height(p));
        if (populatedHeight > 0) {
          const uploadBytes = Math.min(len, populatedHeight * rowStrideBytes);
          const pageBytes = new Uint8Array(this.memory.buffer, ptr, uploadBytes);
          gl.texSubImage3D(
            gl.TEXTURE_2D_ARRAY,
            0,
            0,
            0,
            p,
            w,
            populatedHeight,
            1,
            gl.RGBA,
            gl.UNSIGNED_BYTE,
            pageBytes,
          );
        }
      } else {
        const yMin = core.atlas_page_dirty_y_min(p);
        const yMax = Math.min(h, core.atlas_page_dirty_y_max(p));
        if (yMax > yMin) {
          const rowCount = yMax - yMin;
          const subBytes = new Uint8Array(
            this.memory.buffer,
            ptr + yMin * rowStrideBytes,
            rowCount * rowStrideBytes,
          );
          gl.texSubImage3D(
            gl.TEXTURE_2D_ARRAY,
            0,
            0,
            yMin,
            p,
            w,
            rowCount,
            1,
            gl.RGBA,
            gl.UNSIGNED_BYTE,
            subBytes,
          );
        }
      }
    }

    this.forceAtlasUpload = false;
    if (core.atlas_dirty()) {
      core.clear_atlas_dirty();
    }
  }

  private setScissorTopLeft(x: number, y: number, w: number, h: number, canvasW: number, canvasH: number): void {
    const gl = this.gl;
    const sx = Math.max(0, Math.floor(x));
    const syTop = Math.max(0, Math.floor(y));
    const sxEnd = Math.min(canvasW, Math.ceil(x + w));
    const syBotFromTop = Math.min(canvasH, Math.ceil(y + h));
    const sw = Math.max(0, sxEnd - sx);
    const sh = Math.max(0, syBotFromTop - syTop);
    const sy = Math.max(0, canvasH - syBotFromTop);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(sx, sy, sw, sh);
  }

  private drawInstancedPass(
    program: WebGLProgram,
    resolutionLoc: WebGLUniformLocation | null,
    vao: WebGLVertexArrayObject,
    instanceVbo: WebGLBuffer,
    currentCapBytes: number,
    data: Float32Array,
    w: number,
    h: number,
    count: number,
    configure?: (gl: WebGL2RenderingContext) => void,
  ): number {
    if (count <= 0) return currentCapBytes;
    const gl = this.gl;
    gl.useProgram(program);
    gl.uniform2f(resolutionLoc, w, h);
    configure?.(gl);
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, instanceVbo);
    let nextCap = currentCapBytes;
    const neededBytes = data.byteLength;
    if (neededBytes > nextCap) {
      nextCap = Math.max(neededBytes, nextCap * 2, 1024);
      gl.bufferData(gl.ARRAY_BUFFER, nextCap, gl.DYNAMIC_DRAW);
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    return nextCap;
  }

  private uploadStreamVbo(vbo: WebGLBuffer | null, data: Float32Array): void {
    if (!vbo || data.byteLength === 0) return;
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STREAM_DRAW);
  }

  private drawStreamRange(
    program: WebGLProgram,
    resolutionLoc: WebGLUniformLocation | null,
    scrollOffsetLoc: WebGLUniformLocation | null,
    vao: WebGLVertexArrayObject,
    instanceVbo: WebGLBuffer,
    vec4AttrCount: number,
    startInstance: number,
    count: number,
    w: number,
    h: number,
    scrollOffsetY = 0,
    configure?: (gl: WebGL2RenderingContext) => void,
  ): void {
    if (count <= 0) return;
    const gl = this.gl;
    const strideBytes = vec4AttrCount * 16;
    const baseByteOffset = startInstance * strideBytes;
    gl.useProgram(program);
    gl.uniform2f(resolutionLoc, w, h);
    gl.uniform1f(scrollOffsetLoc, scrollOffsetY);
    configure?.(gl);
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, instanceVbo);
    for (let i = 0; i < vec4AttrCount; i += 1) {
      gl.vertexAttribPointer(i + 1, 4, gl.FLOAT, false, strideBytes, baseByteOffset + i * 16);
    }
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
  }

  private drawSplitRanges(
    start: number,
    count: number,
    scrollStart: number,
    scrollEnd: number,
    scrollOffsetY: number,
    draw: (rangeStart: number, rangeCount: number, offsetY: number) => void,
  ): void {
    if (count <= 0) return;
    const end = start + count;
    if (scrollOffsetY === 0) {
      draw(start, count, 0);
      return;
    }
    const clampedStart = Math.max(start, Math.min(end, scrollStart));
    const clampedEnd = Math.max(clampedStart, Math.min(end, scrollEnd));
    if (clampedStart > start) {
      draw(start, clampedStart - start, 0);
    }
    if (clampedEnd > clampedStart) {
      draw(clampedStart, clampedEnd - clampedStart, scrollOffsetY);
    }
    if (end > clampedEnd) {
      draw(clampedEnd, end - clampedEnd, 0);
    }
  }

  private drawBgRange(
    startInstance: number,
    count: number,
    w: number,
    h: number,
    scrollOffsetY = 0,
  ): void {
    if (!this.quadProgram || !this.bgVao || !this.bgInstanceVbo) return;
    this.drawStreamRange(
      this.quadProgram,
      this.quadResolutionLoc,
      this.quadScrollOffsetLoc,
      this.bgVao,
      this.bgInstanceVbo,
      2,
      startInstance,
      count,
      w,
      h,
      scrollOffsetY,
    );
  }

  private drawOverlayRange(startInstance: number, count: number, w: number, h: number): void {
    if (!this.quadProgram || !this.overlayVao || !this.overlayInstanceVbo) return;
    this.drawStreamRange(
      this.quadProgram,
      this.quadResolutionLoc,
      this.quadScrollOffsetLoc,
      this.overlayVao,
      this.overlayInstanceVbo,
      2,
      startInstance,
      count,
      w,
      h,
      0,
    );
  }

  private drawChromeQuads(data: Float32Array, w: number, h: number, count: number): void {
    if (!this.quadProgram || !this.chromeVao || !this.chromeInstanceVbo || count <= 0) return;
    this.uploadStreamVbo(this.chromeInstanceVbo, data);
    this.drawStreamRange(
      this.quadProgram,
      this.quadResolutionLoc,
      this.quadScrollOffsetLoc,
      this.chromeVao,
      this.chromeInstanceVbo,
      2,
      0,
      count,
      w,
      h,
      0,
    );
  }

  private drawGlyphRange(
    startInstance: number,
    count: number,
    w: number,
    h: number,
    scrollOffsetY = 0,
  ): void {
    if (!this.glyphProgram || !this.glyphVao || !this.glyphInstanceVbo || !this.atlasTexture) return;
    const atlasTexture = this.atlasTexture;
    this.drawStreamRange(
      this.glyphProgram,
      this.glyphResolutionLoc,
      this.glyphScrollOffsetLoc,
      this.glyphVao,
      this.glyphInstanceVbo,
      3,
      startInstance,
      count,
      w,
      h,
      scrollOffsetY,
      (gl) => {
        gl.uniform1i(this.glyphAtlasLoc, 0);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlasTexture);
      },
    );
  }

  private drawPrimitiveRange(
    startInstance: number,
    count: number,
    w: number,
    h: number,
    scrollOffsetY = 0,
  ): void {
    if (!this.primitiveProgram || !this.primitiveVao || !this.primitiveInstanceVbo) return;
    this.drawStreamRange(
      this.primitiveProgram,
      this.primitiveResolutionLoc,
      this.primitiveScrollOffsetLoc,
      this.primitiveVao,
      this.primitiveInstanceVbo,
      3,
      startInstance,
      count,
      w,
      h,
      scrollOffsetY,
    );
  }

  /** Draws `[x, y, w, h, column, row, id, 0]` instances, one call per run of one image. */
  private drawImages(data: Float32Array, w: number, h: number, scrollOffsetY = 0): void {
    if (!this.imageProgram || !this.imageVao || !this.imageInstanceVbo) return;
    for (let start = 0, end = 0; start < data.length; start = end) {
      const id = data[start + 6];
      while (end < data.length && data[end + 6] === id) end += 8;
      const image = this.images.get(id);
      if (!image) continue;
      this.imageVboCapacityBytes = this.drawInstancedPass(
        this.imageProgram,
        this.imageResolutionLoc,
        this.imageVao,
        this.imageInstanceVbo,
        this.imageVboCapacityBytes,
        data.subarray(start, end),
        w,
        h,
        (end - start) / 8,
        (gl) => {
          gl.uniform1f(this.imageScrollOffsetLoc, scrollOffsetY);
          gl.uniform2f(this.imageCellsLoc, image.cols, image.rows);
          gl.uniform2f(this.imageSizeLoc, image.width, image.height);
          gl.uniform1f(this.imageDprLoc, this.currentDpr);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, image.texture);
        },
      );
    }
  }

  /** Loads an inline image and returns its size in cells. */
  loadImage(core: WebNvimCore, request: ImagePayload): Promise<ImageSize | null> {
    return this.images.register(request, {
      cellWidth: core.cell_width(),
      cellHeight: core.cell_height(),
      dpr: this.currentDpr,
    });
  }

  imageInfo(): ImageInfo[] {
    return this.images.info();
  }

  private writeScratchQuad(
    buf: Float32Array,
    quadIdx: number,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
    g: number,
    b: number,
    a: number,
  ): void {
    const off = quadIdx * 8;
    buf[off] = x;
    buf[off + 1] = y;
    buf[off + 2] = w;
    buf[off + 3] = h;
    buf[off + 4] = r;
    buf[off + 5] = g;
    buf[off + 6] = b;
    buf[off + 7] = a;
  }

  private drawLayerChromeBefore(core: WebNvimCore, idx: number, w: number, h: number): void {
    const kind = core.layer_kind(idx);
    const cx = core.layer_clip_x(idx);
    const cy = core.layer_clip_y(idx);
    const cw = core.layer_clip_w(idx);
    const ch = core.layer_clip_h(idx);
    const t = Math.max(1, Math.round(this.currentDpr));
    const q = this.chromeQuadScratch;

    if (kind === LAYER_KIND_SPLIT) {
      let quadCount = 0;
      if (cx > 0.5) {
        this.writeScratchQuad(q, quadCount, cx - t, cy, t, ch, 0.58, 0.6, 0.7, 0.35);
        quadCount += 1;
      }
      if (cy > 0.5) {
        this.writeScratchQuad(q, quadCount, cx, cy - t, cw, t, 0.58, 0.6, 0.7, 0.35);
        quadCount += 1;
      }
      if (quadCount > 0) {
        this.gl.disable(this.gl.SCISSOR_TEST);
        this.drawChromeQuads(q.subarray(0, quadCount * 8), w, h, quadCount);
      }
    } else if (kind === LAYER_KIND_MESSAGE && core.layer_msg_scrolled(idx) && cy > 0.5) {
      this.writeScratchQuad(q, 0, cx, cy - t, cw, t, 0.58, 0.6, 0.7, 0.45);
      this.gl.disable(this.gl.SCISSOR_TEST);
      this.drawChromeQuads(q.subarray(0, 8), w, h, 1);
    }
  }

  private drawDeferredOverlay(
    deferred: { start: number; count: number } | null,
    w: number,
    h: number,
  ): null {
    if (deferred && deferred.count > 0) {
      this.gl.disable(this.gl.SCISSOR_TEST);
      this.drawOverlayRange(deferred.start, deferred.count, w, h);
    }
    return null;
  }

  private drawLayerContents(
    core: WebNvimCore,
    idx: number,
    imageAll: Float32Array,
    w: number,
    h: number,
    deferCursorOverlay = false,
  ): { start: number; count: number } | null {
    const cx = core.layer_clip_x(idx);
    const cy = core.layer_clip_y(idx);
    const cw = core.layer_clip_w(idx);
    const ch = core.layer_clip_h(idx);

    this.setScissorTopLeft(cx, cy, cw, ch, w, h);

    const scrollOffsetY =
      typeof core.layer_scroll_offset_y === 'function' ? core.layer_scroll_offset_y(idx) : 0;

    const bgStart = core.layer_bg_start(idx);
    const bgCount = core.layer_bg_count(idx);
    if (bgCount > 0) {
      const bgScrollStart =
        typeof core.layer_bg_scroll_start === 'function'
          ? core.layer_bg_scroll_start(idx)
          : bgStart;
      const bgScrollEnd =
        typeof core.layer_bg_scroll_end === 'function'
          ? core.layer_bg_scroll_end(idx)
          : bgStart + bgCount;
      this.drawSplitRanges(bgStart, bgCount, bgScrollStart, bgScrollEnd, scrollOffsetY, (s, c, off) =>
        this.drawBgRange(s, c, w, h, off),
      );
    }

    const imageStart = core.layer_image_start(idx);
    const imageCount = core.layer_image_count(idx);
    if (imageCount > 0) {
      const imgScrollStart =
        typeof core.layer_image_scroll_start === 'function'
          ? core.layer_image_scroll_start(idx)
          : imageStart;
      const imgScrollEnd =
        typeof core.layer_image_scroll_end === 'function'
          ? core.layer_image_scroll_end(idx)
          : imageStart + imageCount;
      this.drawSplitRanges(
        imageStart,
        imageCount,
        imgScrollStart,
        imgScrollEnd,
        scrollOffsetY,
        (s, c, off) => this.drawImages(imageAll.subarray(s * 8, (s + c) * 8), w, h, off),
      );
    }

    const glyphStart = core.layer_glyph_start(idx);
    const glyphCount = core.layer_glyph_count(idx);
    if (glyphCount > 0) {
      const glyphScrollStart =
        typeof core.layer_glyph_scroll_start === 'function'
          ? core.layer_glyph_scroll_start(idx)
          : glyphStart;
      const glyphScrollEnd =
        typeof core.layer_glyph_scroll_end === 'function'
          ? core.layer_glyph_scroll_end(idx)
          : glyphStart + glyphCount;
      this.drawSplitRanges(
        glyphStart,
        glyphCount,
        glyphScrollStart,
        glyphScrollEnd,
        scrollOffsetY,
        (s, c, off) => this.drawGlyphRange(s, c, w, h, off),
      );
    }

    const primStart = core.layer_primitive_start(idx);
    const primCount = core.layer_primitive_count(idx);
    if (primCount > 0) {
      const primScrollStart =
        typeof core.layer_primitive_scroll_start === 'function'
          ? core.layer_primitive_scroll_start(idx)
          : primStart;
      const primScrollEnd =
        typeof core.layer_primitive_scroll_end === 'function'
          ? core.layer_primitive_scroll_end(idx)
          : primStart + primCount;
      this.drawSplitRanges(
        primStart,
        primCount,
        primScrollStart,
        primScrollEnd,
        scrollOffsetY,
        (s, c, off) => this.drawPrimitiveRange(s, c, w, h, off),
      );
    }

    const overlayStart = core.layer_overlay_start(idx);
    const overlayCount = core.layer_overlay_count(idx);
    if (overlayCount > 0) {
      if (deferCursorOverlay) {
        return { start: overlayStart, count: overlayCount };
      }
      this.drawOverlayRange(overlayStart, overlayCount, w, h);
    }
    return null;
  }

  private setBlurScissorTopLeft(
    x: number,
    y: number,
    rw: number,
    rh: number,
    fullW: number,
    fullH: number,
    padXFull: number,
    padYFull: number,
  ): boolean {
    const bw = this.blurWidth;
    const bh = this.blurHeight;
    if (bw <= 0 || bh <= 0 || fullW <= 0 || fullH <= 0) return false;
    const scaleX = bw / fullW;
    const scaleY = bh / fullH;
    const x0 = Math.max(0, Math.floor((x - padXFull) * scaleX) - 1);
    const x1 = Math.min(bw, Math.ceil((x + rw + padXFull) * scaleX) + 1);
    const yTop0 = Math.max(0, Math.floor((y - padYFull) * scaleY) - 1);
    const yTop1 = Math.min(bh, Math.ceil((y + rh + padYFull) * scaleY) + 1);
    const sw = Math.max(0, x1 - x0);
    const sh = Math.max(0, yTop1 - yTop0);
    if (sw === 0 || sh === 0) return false;
    const sy = Math.max(0, bh - yTop1);
    this.gl.enable(this.gl.SCISSOR_TEST);
    this.gl.scissor(x0, sy, sw, sh);
    return true;
  }

  private blurSceneToOut(
    w: number,
    h: number,
    clipX: number,
    clipY: number,
    clipW: number,
    clipH: number,
  ): void {
    const gl = this.gl;
    if (
      !this.blurProgram ||
      !this.screenQuadVao ||
      !this.sceneFbo ||
      !this.sceneTex ||
      !this.blurTempFbo ||
      !this.blurTempTex ||
      !this.blurOutFbo
    ) {
      return;
    }
    gl.disable(gl.BLEND);
    gl.bindVertexArray(this.screenQuadVao);
    gl.useProgram(this.blurProgram);
    gl.uniform1i(this.blurTexLoc, 0);

    const blurRadiusPx = 1.5 * normalizeDpr(this.currentDpr);
    const safeW = Math.max(1, w);
    const safeH = Math.max(1, h);
    const padVertFull = Math.ceil(blurRadiusPx * 3.5) + 10;
    const padOutFull = 4;

    // Horizontal pass: sceneTex (full-res w x h) -> blurTempFbo (scissored with vertical tap padding)
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.blurTempFbo);
    gl.viewport(0, 0, this.blurWidth, this.blurHeight);
    if (this.setBlurScissorTopLeft(clipX, clipY, clipW, clipH, safeW, safeH, padOutFull, padVertFull)) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.sceneTex);
      gl.uniform2f(this.blurTexelDirLoc, blurRadiusPx / safeW, 0.0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    // Vertical pass: blurTempTex (covering full-res w x h UV domain) -> blurOutFbo (scissored to float bounds)
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.blurOutFbo);
    if (this.setBlurScissorTopLeft(clipX, clipY, clipW, clipH, safeW, safeH, padOutFull, padOutFull)) {
      gl.bindTexture(gl.TEXTURE_2D, this.blurTempTex);
      gl.uniform2f(this.blurTexelDirLoc, 0.0, blurRadiusPx / safeH);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    // Restore sceneFbo so subsequent layers composite back-to-front into the accumulated scene
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFbo);
    gl.viewport(0, 0, w, h);
    gl.disable(gl.SCISSOR_TEST);
    gl.enable(gl.BLEND);
  }

  private drawFullscreenBlit(tex: WebGLTexture): void {
    if (!this.blitProgram || !this.screenQuadVao) return;
    const gl = this.gl;
    gl.useProgram(this.blitProgram);
    gl.uniform1i(this.blitTexLoc, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.bindVertexArray(this.screenQuadVao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private blitSceneToScreen(w: number, h: number): void {
    const gl = this.gl;
    if (!this.sceneTex) return;
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    this.drawFullscreenBlit(this.sceneTex);
    gl.enable(gl.BLEND);
  }

  private drawBlurredBackdropInRect(x: number, y: number, bw: number, bh: number, w: number, h: number): void {
    if (!this.blurOutTex) return;
    this.setScissorTopLeft(x, y, bw, bh, w, h);
    this.drawFullscreenBlit(this.blurOutTex);
  }

  private wasmFloatSlice(ptr: number, len: number): Float32Array {
    return len > 0 ? new Float32Array(this.memory.buffer, ptr, len) : this.emptyFloat32;
  }

  render(core: WebNvimCore): void {
    if (this.disposed || this.contextLost || this.gl.isContextLost?.()) return;
    const gl = this.gl;
    const w = this.canvas.width;
    const h = this.canvas.height;
    this.resolvePendingFallbackGlyphs(core);
    this.uploadAtlasIfDirty(core);

    const layerCount = core.layer_count();
    const bgAll = this.wasmFloatSlice(core.bg_ptr(), core.bg_len());
    const glyphAll = this.wasmFloatSlice(core.glyph_ptr(), core.glyph_len());
    const primitiveAll = this.wasmFloatSlice(core.primitive_ptr(), core.primitive_len());
    const overlayAll = this.wasmFloatSlice(core.overlay_ptr(), core.overlay_len());
    const imageAll = this.wasmFloatSlice(core.image_ptr(), core.image_len());

    // Upload each flat instance buffer once per frame with STREAM_DRAW orphaning.
    this.uploadStreamVbo(this.bgInstanceVbo, bgAll);
    this.uploadStreamVbo(this.glyphInstanceVbo, glyphAll);
    this.uploadStreamVbo(this.primitiveInstanceVbo, primitiveAll);
    this.uploadStreamVbo(this.overlayInstanceVbo, overlayAll);

    const isTranslucentFloat = (i: number): boolean =>
      core.layer_kind(i) === LAYER_KIND_FLOAT && core.layer_has_blend(i);

    let hasTranslucentFloats = false;
    for (let i = 0; i < layerCount; i += 1) {
      if (isTranslucentFloat(i)) {
        hasTranslucentFloats = true;
        break;
      }
    }

    const useBlur =
      hasTranslucentFloats && this.isBackdropBlurEnabled() && this.ensureBlurTargets(w, h);
    if (!useBlur && this.sceneFbo) {
      this.disposeBlurTargets();
    }

    const cursorAnimating = core.is_cursor_animating();
    const cursorGrid = core.cursor_grid();
    let deferredOverlay: { start: number; count: number } | null = null;

    if (useBlur && this.sceneFbo) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFbo);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    gl.viewport(0, 0, w, h);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(core.default_bg_r(), core.default_bg_g(), core.default_bg_b(), 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    for (let i = 0; i < layerCount; i += 1) {
      const kind = core.layer_kind(i);
      const isFloat = kind === LAYER_KIND_FLOAT;
      const isOverlay = isFloat || kind === LAYER_KIND_MESSAGE;
      const deferOverlay = cursorAnimating && core.layer_grid_id(i) === cursorGrid;

      if (isOverlay) {
        deferredOverlay = this.drawDeferredOverlay(deferredOverlay, w, h);
      }

      const floatClip = isFloat
        ? {
            x: core.layer_clip_x(i),
            y: core.layer_clip_y(i),
            w: core.layer_clip_w(i),
            h: core.layer_clip_h(i),
          }
        : null;
      const translucentFloat = floatClip !== null && isTranslucentFloat(i);

      if (floatClip) {
        if (translucentFloat && useBlur) {
          // Blur the accumulated scene beneath this float (base layers + any lower overlays)
          this.blurSceneToOut(w, h, floatClip.x, floatClip.y, floatClip.w, floatClip.h);
          this.drawBlurredBackdropInRect(floatClip.x, floatClip.y, floatClip.w, floatClip.h, w, h);
        }
      } else {
        this.drawLayerChromeBefore(core, i, w, h);
      }

      const deferred = this.drawLayerContents(core, i, imageAll, w, h, deferOverlay);
      if (deferred) {
        deferredOverlay = deferred;
      }
    }

    this.drawDeferredOverlay(deferredOverlay, w, h);
    if (useBlur && this.sceneFbo) {
      this.blitSceneToScreen(w, h);
    }

    gl.disable(gl.SCISSOR_TEST);
    gl.bindVertexArray(null);
    this.images.endFrame();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.canvas.removeEventListener?.('webglcontextlost', this.handleContextLost);
    this.canvas.removeEventListener?.('webglcontextrestored', this.handleContextRestored);

    this.reducedTransparencyMql?.removeEventListener?.('change', this.onReducedPrefChange);
    this.reducedMotionMql?.removeEventListener?.('change', this.onReducedPrefChange);
    this.reducedTransparencyMql = null;
    this.reducedMotionMql = null;

    this.dprMql?.removeEventListener?.('change', this.handleDprMediaChange);
    this.dprMql = null;
    if (
      this.dprResizeListening &&
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      window.removeEventListener('resize', this.handleWindowResize);
      this.dprResizeListening = false;
    }

    this.images.dispose();

    const canDeleteGl = !this.contextLost && !this.gl.isContextLost?.();
    if (canDeleteGl) {
      const gl = this.gl;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindVertexArray(null);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
      gl.useProgram(null);

      this.disposeBlurTargets();

      for (const vao of [
        this.bgVao,
        this.overlayVao,
        this.chromeVao,
        this.glyphVao,
        this.primitiveVao,
        this.imageVao,
        this.screenQuadVao,
      ]) {
        if (vao) gl.deleteVertexArray(vao);
      }
      for (const buffer of [
        this.unitQuadVbo,
        this.bgInstanceVbo,
        this.overlayInstanceVbo,
        this.chromeInstanceVbo,
        this.glyphInstanceVbo,
        this.imageInstanceVbo,
        this.primitiveInstanceVbo,
      ]) {
        if (buffer) gl.deleteBuffer(buffer);
      }
      if (this.atlasTexture) gl.deleteTexture(this.atlasTexture);
      for (const program of [
        this.quadProgram,
        this.glyphProgram,
        this.primitiveProgram,
        this.imageProgram,
        this.blurProgram,
        this.blitProgram,
      ]) {
        if (program) gl.deleteProgram(program);
      }
    }
    this.resetGpuStateAfterContextLoss();
  }
}
