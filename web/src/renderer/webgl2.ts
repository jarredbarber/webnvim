import type { WebNvimCore } from '../wasm-pkg/webnvim_wasm';

const QUAD_VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec4 a_rect;
layout(location = 2) in vec4 a_color;

uniform vec2 u_resolution;
out vec4 v_color;

void main() {
  vec2 px = a_rect.xy + a_pos * a_rect.zw;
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
out vec2 v_uv;
out vec4 v_color;

void main() {
  vec2 px = a_rect.xy + a_pos * a_rect.zw;
  vec2 clip = (px / u_resolution) * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_uv = mix(a_uv.xy, a_uv.zw, a_pos);
  v_color = a_color;
}
`;

const GLYPH_FS = `#version 300 es
precision mediump float;
uniform sampler2D u_atlas;
in vec2 v_uv;
in vec4 v_color;
out vec4 outColor;

void main() {
  float alpha = texture(u_atlas, v_uv).r;
  outColor = vec4(v_color.rgb, v_color.a * alpha);
}
`;

const PRIMITIVE_VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec4 a_rect;
layout(location = 2) in vec4 a_color;
layout(location = 3) in vec4 a_meta;

uniform vec2 u_resolution;
out vec2 v_local;
out vec2 v_size;
out vec4 v_color;
out vec4 v_meta;

void main() {
  vec2 px = a_rect.xy + a_pos * a_rect.zw;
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

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) {
    throw new Error('Failed to create WebGL shader');
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader) ?? 'Unknown shader compile error';
    gl.deleteShader(shader);
    throw new Error(info);
  }
  return shader;
}

function createProgram(
  gl: WebGL2RenderingContext,
  vsSource: string,
  fsSource: string,
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSource);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSource);
  const program = gl.createProgram();
  if (!program) {
    throw new Error('Failed to create WebGL program');
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(program) ?? 'Unknown link error';
    gl.deleteProgram(program);
    throw new Error(info);
  }
  return program;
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

export interface GridDimensions {
  cols: number;
  rows: number;
  widthPx: number;
  heightPx: number;
  dpr: number;
}

export class WebGL2Renderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private readonly memory: WebAssembly.Memory;

  private readonly quadProgram: WebGLProgram;
  private readonly quadResolutionLoc: WebGLUniformLocation | null;
  private readonly quadVao: WebGLVertexArrayObject;
  private readonly quadInstanceVbo: WebGLBuffer;

  private readonly glyphProgram: WebGLProgram;
  private readonly glyphResolutionLoc: WebGLUniformLocation | null;
  private readonly glyphAtlasLoc: WebGLUniformLocation | null;
  private readonly glyphVao: WebGLVertexArrayObject;
  private readonly glyphInstanceVbo: WebGLBuffer;

  private readonly primitiveProgram: WebGLProgram;
  private readonly primitiveResolutionLoc: WebGLUniformLocation | null;
  private readonly primitiveVao: WebGLVertexArrayObject;
  private readonly primitiveInstanceVbo: WebGLBuffer;

  private readonly unitQuadVbo: WebGLBuffer;
  private readonly atlasTexture: WebGLTexture;
  private disposed = false;

  constructor(canvas: HTMLCanvasElement, memory: WebAssembly.Memory) {
    this.canvas = canvas;
    this.memory = memory;

    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      preserveDrawingBuffer: true,
    });
    if (!gl) {
      throw new Error('WebGL2 context unavailable');
    }
    this.gl = gl;

    this.quadProgram = createProgram(gl, QUAD_VS, QUAD_FS);
    this.quadResolutionLoc = gl.getUniformLocation(this.quadProgram, 'u_resolution');

    this.glyphProgram = createProgram(gl, GLYPH_VS, GLYPH_FS);
    this.glyphResolutionLoc = gl.getUniformLocation(this.glyphProgram, 'u_resolution');
    this.glyphAtlasLoc = gl.getUniformLocation(this.glyphProgram, 'u_atlas');

    this.primitiveProgram = createProgram(gl, PRIMITIVE_VS, PRIMITIVE_FS);
    this.primitiveResolutionLoc = gl.getUniformLocation(this.primitiveProgram, 'u_resolution');

    const unitQuad = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);
    this.unitQuadVbo = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.unitQuadVbo);
    gl.bufferData(gl.ARRAY_BUFFER, unitQuad, gl.STATIC_DRAW);

    // Quad VAO (bg + overlay instances: 8 floats = 2 vec4)
    this.quadInstanceVbo = gl.createBuffer()!;
    this.quadVao = createInstancedQuadVao(gl, this.unitQuadVbo, this.quadInstanceVbo, 2);

    // Glyph VAO (glyph instances: 12 floats = 3 vec4)
    this.glyphInstanceVbo = gl.createBuffer()!;
    this.glyphVao = createInstancedQuadVao(gl, this.unitQuadVbo, this.glyphInstanceVbo, 3);

    // Primitive VAO (box-drawing, block elements, text decorations: 12 floats = 3 vec4)
    this.primitiveInstanceVbo = gl.createBuffer()!;
    this.primitiveVao = createInstancedQuadVao(gl, this.unitQuadVbo, this.primitiveInstanceVbo, 3);

    gl.bindVertexArray(null);

    this.atlasTexture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  }

  measureAndResizeCanvas(core: WebNvimCore, fontSizeCss: number, lineHeight: number): GridDimensions {
    const dpr = window.devicePixelRatio || 1;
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
    return { cols, rows, widthPx, heightPx, dpr };
  }

  render(core: WebNvimCore): void {
    if (this.disposed) return;
    const gl = this.gl;
    const w = this.canvas.width;
    const h = this.canvas.height;
    gl.viewport(0, 0, w, h);

    gl.clearColor(core.default_bg_r(), core.default_bg_g(), core.default_bg_b(), 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    if (core.atlas_dirty()) {
      const atlasBytes = new Uint8Array(this.memory.buffer, core.atlas_ptr(), core.atlas_len());
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.atlasTexture);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.R8,
        core.atlas_width(),
        core.atlas_height(),
        0,
        gl.RED,
        gl.UNSIGNED_BYTE,
        atlasBytes,
      );
      core.clear_atlas_dirty();
    }

    // 1. Background quads + block cursor
    const bgCount = core.bg_count();
    if (bgCount > 0) {
      const bgData = new Float32Array(this.memory.buffer, core.bg_ptr(), core.bg_len());
      gl.useProgram(this.quadProgram);
      gl.uniform2f(this.quadResolutionLoc, w, h);
      gl.bindVertexArray(this.quadVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadInstanceVbo);
      gl.bufferData(gl.ARRAY_BUFFER, bgData, gl.DYNAMIC_DRAW);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, bgCount);
    }

    // 2. Glyphs from R8 atlas
    const glyphCount = core.glyph_count();
    if (glyphCount > 0) {
      const glyphData = new Float32Array(this.memory.buffer, core.glyph_ptr(), core.glyph_len());
      gl.useProgram(this.glyphProgram);
      gl.uniform2f(this.glyphResolutionLoc, w, h);
      gl.uniform1i(this.glyphAtlasLoc, 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.atlasTexture);
      gl.bindVertexArray(this.glyphVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.glyphInstanceVbo);
      gl.bufferData(gl.ARRAY_BUFFER, glyphData, gl.DYNAMIC_DRAW);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, glyphCount);
    }

    // 3. Procedural GPU primitives (box-drawing, block elements, underlines, undercurls, strikethroughs)
    const primitiveCount = core.primitive_count();
    if (primitiveCount > 0) {
      const primitiveData = new Float32Array(
        this.memory.buffer,
        core.primitive_ptr(),
        core.primitive_len(),
      );
      gl.useProgram(this.primitiveProgram);
      gl.uniform2f(this.primitiveResolutionLoc, w, h);
      gl.bindVertexArray(this.primitiveVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.primitiveInstanceVbo);
      gl.bufferData(gl.ARRAY_BUFFER, primitiveData, gl.DYNAMIC_DRAW);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, primitiveCount);
    }

    // 4. Overlay quads (vertical/horizontal cursor)
    const overlayCount = core.overlay_count();
    if (overlayCount > 0) {
      const overlayData = new Float32Array(
        this.memory.buffer,
        core.overlay_ptr(),
        core.overlay_len(),
      );
      gl.useProgram(this.quadProgram);
      gl.uniform2f(this.quadResolutionLoc, w, h);
      gl.bindVertexArray(this.quadVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadInstanceVbo);
      gl.bufferData(gl.ARRAY_BUFFER, overlayData, gl.DYNAMIC_DRAW);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, overlayCount);
    }

    gl.bindVertexArray(null);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    const gl = this.gl;
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.useProgram(null);

    for (const vao of [this.quadVao, this.glyphVao, this.primitiveVao]) {
      gl.deleteVertexArray(vao);
    }
    for (const buffer of [
      this.unitQuadVbo,
      this.quadInstanceVbo,
      this.glyphInstanceVbo,
      this.primitiveInstanceVbo,
    ]) {
      gl.deleteBuffer(buffer);
    }
    gl.deleteTexture(this.atlasTexture);
    for (const program of [this.quadProgram, this.glyphProgram, this.primitiveProgram]) {
      gl.deleteProgram(program);
    }
  }
}
