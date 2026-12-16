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

  private readonly unitQuadVbo: WebGLBuffer;
  private readonly atlasTexture: WebGLTexture;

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

    const unitQuad = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);
    this.unitQuadVbo = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.unitQuadVbo);
    gl.bufferData(gl.ARRAY_BUFFER, unitQuad, gl.STATIC_DRAW);

    // Quad VAO (bg + overlay instances: 8 floats = 32 bytes)
    this.quadVao = gl.createVertexArray()!;
    this.quadInstanceVbo = gl.createBuffer()!;
    gl.bindVertexArray(this.quadVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.unitQuadVbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadInstanceVbo);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16);
    gl.vertexAttribDivisor(2, 1);

    // Glyph VAO (glyph instances: 12 floats = 48 bytes)
    this.glyphVao = gl.createVertexArray()!;
    this.glyphInstanceVbo = gl.createBuffer()!;
    gl.bindVertexArray(this.glyphVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.unitQuadVbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.glyphInstanceVbo);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 48, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 48, 16);
    gl.vertexAttribDivisor(2, 1);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.FLOAT, false, 48, 32);
    gl.vertexAttribDivisor(3, 1);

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

    // 3. Overlay quads (vertical/horizontal cursor)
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
}
