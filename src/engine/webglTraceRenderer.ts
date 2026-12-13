/**
 * Waveform Viewer Pro - WebGL2 GPU-Accelerated Oscilloscope Trace Renderer
 *
 * Renders high-density solid polyline traces via WebGL2 instanced SDF quads on an offscreen
 * hardware-accelerated canvas (DirectX 11/12 via ANGLE on Windows WebView2/Chrome), then
 * composites cleanly onto the main 2D oscilloscope canvas between the graticule and cursors.
 *
 * Key engineering advantages over raw Canvas 2D path stroking & raw GL_LINES:
 * 1. Arbitrary crisp line widths (1.4px - 3.0px) on Windows ANGLE where GL_LINES is clamped to 1px.
 * 2. Smooth analytical SDF edge anti-aliasing & round segment joins in the fragment shader.
 * 3. Float64->pixel projection before Float32 upload eliminates precision jitter on large timestamps.
 * 4. Reusable zero-GC Float32Array staging buffer + 1 instanced draw call per channel.
 * 5. Automatic transparent fallback to Canvas 2D whenever WebGL2 is unavailable or context is lost.
 */

import type { PlotArea } from '../modules/oscilloscopeScale';
import type { DecimatedPoint } from '../modules/decimator';

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;

// Unit quad corner: x in [0, 1] along segment, y in [-1, 1] perpendicular
in vec2 aCorner;
// Per-instance segment endpoints in CSS pixels: (x0, y0, x1, y1)
in vec4 aSeg;

uniform vec2 uViewportCss;
uniform float uHalfWidth;
uniform float uAaPad;

out vec2 vLocalPos;
out float vSegLen;

void main() {
  vec2 p0 = aSeg.xy;
  vec2 p1 = aSeg.zw;
  vec2 delta = p1 - p0;
  float segLen = length(delta);
  vec2 dir = segLen > 1e-4 ? (delta / segLen) : vec2(1.0, 0.0);
  vec2 normal = vec2(-dir.y, dir.x);

  float reach = uHalfWidth + uAaPad;
  // Extend along segment ends by reach so round joins/caps never crack on sharp corners
  float along = mix(-reach, segLen + reach, aCorner.x);
  float across = aCorner.y * reach;

  vec2 posCss = p0 + dir * along + normal * across;

  // CSS pixel space (top-left origin) -> NDC [-1, 1] (bottom-left origin)
  vec2 ndc = vec2(
    (posCss.x / max(1.0, uViewportCss.x)) * 2.0 - 1.0,
    1.0 - (posCss.y / max(1.0, uViewportCss.y)) * 2.0
  );

  gl_Position = vec4(ndc, 0.0, 1.0);
  vLocalPos = vec2(along, across);
  vSegLen = segLen;
}
`;

const FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;

uniform vec4 uColor;
uniform float uHalfWidth;
uniform float uAaPad;

in vec2 vLocalPos;
in float vSegLen;

out vec4 outColor;

void main() {
  // Exact capsule distance to line segment [0, vSegLen] along X
  float clampedX = clamp(vLocalPos.x, 0.0, vSegLen);
  float dist = length(vec2(vLocalPos.x - clampedX, vLocalPos.y));
  float alpha = 1.0 - smoothstep(max(0.0, uHalfWidth - uAaPad), uHalfWidth + uAaPad, dist);
  if (alpha <= 0.002) discard;
  float a = uColor.a * alpha;
  // Premultiplied alpha output for crisp compositing onto Canvas 2D
  outColor = vec4(uColor.rgb * a, a);
}
`;

/**
 * Parses CSS hex/rgb/rgba color strings into normalized linear-ish RGBA [0..1].
 */
export function parseCssColorToRgba(css: string, alphaMul: number = 1): [number, number, number, number] {
  const s = (css || '').trim();
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (hex.length === 3) {
      const r = parseInt(hex[0] + hex[0], 16) / 255;
      const g = parseInt(hex[1] + hex[1], 16) / 255;
      const b = parseInt(hex[2] + hex[2], 16) / 255;
      return [r, g, b, Math.max(0, Math.min(1, alphaMul))];
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16) / 255;
      const g = parseInt(hex.slice(2, 4), 16) / 255;
      const b = parseInt(hex.slice(4, 6), 16) / 255;
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      return [r, g, b, Math.max(0, Math.min(1, a * alphaMul))];
    }
  }
  const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(s);
  if (m) {
    const r = Math.max(0, Math.min(255, Number(m[1]))) / 255;
    const g = Math.max(0, Math.min(255, Number(m[2]))) / 255;
    const b = Math.max(0, Math.min(255, Number(m[3]))) / 255;
    const a = m[4] !== undefined ? Math.max(0, Math.min(1, Number(m[4]))) : 1;
    return [r, g, b, Math.max(0, Math.min(1, a * alphaMul))];
  }
  return [0.98, 0.8, 0.08, Math.max(0, Math.min(1, alphaMul))];
}

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

export class WebGL2TraceRenderer {
  private canvas: HTMLCanvasElement | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private quadVbo: WebGLBuffer | null = null;
  private segVbo: WebGLBuffer | null = null;
  private segVboCapacityFloats = 0;

  private uViewportCss: WebGLUniformLocation | null = null;
  private uHalfWidth: WebGLUniformLocation | null = null;
  private uAaPad: WebGLUniformLocation | null = null;
  private uColor: WebGLUniformLocation | null = null;

  private cssWidth = 0;
  private cssHeight = 0;
  private dpr = 1;
  private hasDrawnThisFrame = false;
  private contextLost = false;
  private enabled = true;

  // Reusable staging buffer (4 floats per segment: x0, y0, x1, y1)
  private staging = new Float32Array(16384 * 4);

  constructor() {
    this.initContext();
  }

  private initContext(): void {
    if (typeof document === 'undefined') return;
    try {
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl2', {
        alpha: true,
        antialias: false, // Analytical SDF AA in fragment shader is sharper & faster than MSAA
        depth: false,
        stencil: false,
        premultipliedAlpha: true,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance',
      });
      if (!gl) return;

      const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
      const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
      if (!vs || !fs) {
        if (vs) gl.deleteShader(vs);
        if (fs) gl.deleteShader(fs);
        return;
      }

      const program = gl.createProgram();
      if (!program) {
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        return;
      }
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);

      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        gl.deleteProgram(program);
        return;
      }

      const vao = gl.createVertexArray();
      const quadVbo = gl.createBuffer();
      const segVbo = gl.createBuffer();
      if (!vao || !quadVbo || !segVbo) {
        gl.deleteProgram(program);
        return;
      }

      gl.bindVertexArray(vao);

      // Static unit quad strip: (0,-1), (0,1), (1,-1), (1,1)
      const quadVerts = new Float32Array([0, -1, 0, 1, 1, -1, 1, 1]);
      gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo);
      gl.bufferData(gl.ARRAY_BUFFER, quadVerts, gl.STATIC_DRAW);
      const locCorner = gl.getAttribLocation(program, 'aCorner');
      gl.enableVertexAttribArray(locCorner);
      gl.vertexAttribPointer(locCorner, 2, gl.FLOAT, false, 0, 0);

      // Instanced segment endpoints buffer
      gl.bindBuffer(gl.ARRAY_BUFFER, segVbo);
      const locSeg = gl.getAttribLocation(program, 'aSeg');
      gl.enableVertexAttribArray(locSeg);
      gl.vertexAttribPointer(locSeg, 4, gl.FLOAT, false, 16, 0);
      gl.vertexAttribDivisor(locSeg, 1);

      gl.bindVertexArray(null);

      this.uViewportCss = gl.getUniformLocation(program, 'uViewportCss');
      this.uHalfWidth = gl.getUniformLocation(program, 'uHalfWidth');
      this.uAaPad = gl.getUniformLocation(program, 'uAaPad');
      this.uColor = gl.getUniformLocation(program, 'uColor');

      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.enable(gl.SCISSOR_TEST);

      canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        this.contextLost = true;
      });
      canvas.addEventListener('webglcontextrestored', () => {
        this.contextLost = false;
        this.initContext();
      });

      this.canvas = canvas;
      this.gl = gl;
      this.program = program;
      this.vao = vao;
      this.quadVbo = quadVbo;
      this.segVbo = segVbo;
      this.segVboCapacityFloats = 0;
    } catch {
      this.gl = null;
      this.canvas = null;
    }
  }

  public isAvailable(): boolean {
    return Boolean(this.enabled && this.gl && this.canvas && this.program && this.vao && !this.contextLost);
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  /**
   * Begins a new GPU trace frame matching the main 2D oscilloscope canvas dimensions.
   */
  public beginFrame(cssWidth: number, cssHeight: number, dpr: number): boolean {
    if (!this.isAvailable() || !this.gl || !this.canvas) return false;
    const gl = this.gl;
    const safeW = Math.max(1, Math.round(cssWidth));
    const safeH = Math.max(1, Math.round(cssHeight));
    const safeDpr = Math.max(1, dpr || 1);
    const backingW = Math.max(1, Math.round(safeW * safeDpr));
    const backingH = Math.max(1, Math.round(safeH * safeDpr));

    if (this.canvas.width !== backingW || this.canvas.height !== backingH) {
      this.canvas.width = backingW;
      this.canvas.height = backingH;
    }
    this.cssWidth = safeW;
    this.cssHeight = safeH;
    this.dpr = safeDpr;
    this.hasDrawnThisFrame = false;

    gl.viewport(0, 0, backingW, backingH);
    gl.scissor(0, 0, backingW, backingH);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    gl.uniform2f(this.uViewportCss, safeW, safeH);
    return true;
  }

  /**
   * Queues and draws all polyline segments for a channel inside its hardware-scissored plot rect.
   */
  public drawPolylineSegments(
    segments: DecimatedPoint[][],
    area: PlotArea,
    viewStartTime: number,
    viewDuration: number,
    vMin: number,
    vRange: number,
    colorCss: string,
    lineWidthCss: number,
    alpha: number = 1.0
  ): boolean {
    if (!this.isAvailable() || !this.gl || !this.segVbo) return false;
    if (!segments || segments.length === 0 || viewDuration <= 0 || vRange === 0) return true;

    // Count total segment instances
    let segCount = 0;
    for (let s = 0; s < segments.length; s++) {
      const len = segments[s].length;
      if (len >= 2) segCount += len - 1;
    }
    if (segCount === 0) return true;

    const neededFloats = segCount * 4;
    if (this.staging.length < neededFloats) {
      let nextCap = this.staging.length;
      while (nextCap < neededFloats) nextCap *= 2;
      this.staging = new Float32Array(nextCap);
    }

    const invDur = area.width / viewDuration;
    const invRange = area.height / vRange;
    const ax = area.x;
    const ayBottom = area.y + area.height;
    const buf = this.staging;

    let offset = 0;
    let writtenSegs = 0;
    for (let s = 0; s < segments.length; s++) {
      const pts = segments[s];
      if (pts.length < 2) continue;
      let prevX = ax + (pts[0].time - viewStartTime) * invDur;
      let prevY = ayBottom - (pts[0].value - vMin) * invRange;
      for (let i = 1; i < pts.length; i++) {
        const curX = ax + (pts[i].time - viewStartTime) * invDur;
        const curY = ayBottom - (pts[i].value - vMin) * invRange;
        if (
          Number.isFinite(prevX) &&
          Number.isFinite(prevY) &&
          Number.isFinite(curX) &&
          Number.isFinite(curY)
        ) {
          buf[offset++] = prevX;
          buf[offset++] = prevY;
          buf[offset++] = curX;
          buf[offset++] = curY;
          writtenSegs++;
        }
        prevX = curX;
        prevY = curY;
      }
    }
    if (writtenSegs === 0) return true;

    const gl = this.gl;
    // Hardware scissor rect in WebGL bottom-left backing pixel coordinates
    const sx = Math.max(0, Math.floor(area.x * this.dpr));
    const syTop = Math.floor(area.y * this.dpr);
    const sw = Math.max(1, Math.ceil(area.width * this.dpr));
    const sh = Math.max(1, Math.ceil(area.height * this.dpr));
    const sy = Math.max(0, Math.round(this.cssHeight * this.dpr) - syTop - sh);
    gl.scissor(sx, sy, sw, sh);

    const [r, g, b, a] = parseCssColorToRgba(colorCss, alpha);
    gl.uniform4f(this.uColor, r, g, b, a);
    gl.uniform1f(this.uHalfWidth, Math.max(0.55, lineWidthCss * 0.5));
    gl.uniform1f(this.uAaPad, Math.max(0.55, 0.85 / this.dpr));

    gl.bindBuffer(gl.ARRAY_BUFFER, this.segVbo);
    const viewSlice = buf.subarray(0, writtenSegs * 4);
    if (writtenSegs * 4 > this.segVboCapacityFloats) {
      this.segVboCapacityFloats = this.staging.length;
      gl.bufferData(gl.ARRAY_BUFFER, this.segVboCapacityFloats * 4, gl.STREAM_DRAW);
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, viewSlice);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, writtenSegs);
    this.hasDrawnThisFrame = true;
    return true;
  }

  /**
   * Composites the GPU-rendered trace layer cleanly onto the 2D oscilloscope canvas.
   */
  public compositeOnto(ctx: CanvasRenderingContext2D): void {
    if (!this.hasDrawnThisFrame || !this.canvas || !this.gl) return;
    this.gl.bindVertexArray(null);
    ctx.save();
    ctx.drawImage(this.canvas, 0, 0, this.cssWidth, this.cssHeight);
    ctx.restore();
  }

  public dispose(): void {
    if (this.gl) {
      if (this.quadVbo) this.gl.deleteBuffer(this.quadVbo);
      if (this.segVbo) this.gl.deleteBuffer(this.segVbo);
      if (this.vao) this.gl.deleteVertexArray(this.vao);
      if (this.program) this.gl.deleteProgram(this.program);
    }
    this.gl = null;
    this.canvas = null;
  }
}
