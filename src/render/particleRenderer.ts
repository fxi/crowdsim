import { CrowdSimulation, MAX_AGENTS } from '../sim/crowdSim';

export type ColorMode = 'mono' | 'density' | 'activity' | 'congestion';

// Perceptual plasma ramp (CET-L8: deep indigo -> violet -> magenta -> amber -> pale gold)
// Precomputed as a 256x3 Float32Array LUT for O(1) zero-allocation per-particle lookup.
const PLASMA_STOPS: [number, number, number][] = [
  [0.20, 0.14, 0.56],
  [0.42, 0.14, 0.72],
  [0.68, 0.18, 0.64],
  [0.88, 0.34, 0.44],
  [0.96, 0.56, 0.28],
  [0.99, 0.78, 0.28],
  [1.00, 0.95, 0.62],
];

const PLASMA_LUT = new Float32Array(256 * 3);
for (let i = 0; i < 256; i++) {
  const scaled = (i / 255) * (PLASMA_STOPS.length - 1);
  const i0 = Math.floor(scaled);
  const i1 = Math.min(PLASMA_STOPS.length - 1, i0 + 1);
  const f = scaled - i0;
  const a = PLASMA_STOPS[i0];
  const b = PLASMA_STOPS[i1];
  PLASMA_LUT[i * 3] = a[0] + (b[0] - a[0]) * f;
  PLASMA_LUT[i * 3 + 1] = a[1] + (b[1] - a[1]) * f;
  PLASMA_LUT[i * 3 + 2] = a[2] + (b[2] - a[2]) * f;
}

const FULLSCREEN_VS = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const FADE_FS = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform float uDecay;
out vec4 outColor;
void main() {
  vec4 c = texelFetch(uTex, ivec2(gl_FragCoord.xy), 0);
  // Multiplicative decay + tiny subtractive floor to avoid 8-bit quantization ghosting
  vec3 faded = max(vec3(0.0), c.rgb * uDecay - vec3(0.0022));
  outColor = vec4(faded, 1.0);
}
`;

const BLIT_FS = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform float uIntensity;
out vec4 outColor;
void main() {
  vec3 raw = texelFetch(uTex, ivec2(gl_FragCoord.xy), 0).rgb * uIntensity;
  // Crisp filmic compression preserving 1px streamline contrast
  vec3 mapped = vec3(1.0) - exp(-raw * 1.55);
  float lum = max(mapped.r, max(mapped.g, mapped.b));
  mapped = mix(mapped, vec3(1.0), smoothstep(0.85, 1.45, lum) * 0.28);
  outColor = vec4(mapped, clamp(lum * 1.25, 0.0, 1.0));
}
`;

const PARTICLE_VS = `#version 300 es
in vec2 aWorldPos;
in vec4 aColor;
in float aSize;
uniform vec2 uWorldSize;
uniform vec2 uResolution;
uniform float uRotated;
out vec4 vColor;
void main() {
  vec2 norm = aWorldPos / uWorldSize;
  vec2 uv = uRotated > 0.5
    ? vec2(1.0 - norm.y, norm.x)
    : vec2(norm.x, norm.y);
  // Snap strictly to integer pixel centers for 100% pixel-perfect 1px rasterization
  vec2 px = floor(uv * uResolution) + 0.5;
  // Flip Y so world y=0 (North/Consulat) is at top of canvas
  vec2 clip = vec2(
    (px.x / uResolution.x) * 2.0 - 1.0,
    (1.0 - px.y / uResolution.y) * 2.0 - 1.0
  );
  gl_Position = vec4(clip, 0.0, 1.0);
  gl_PointSize = aSize;
  vColor = aColor;
}
`;

const PARTICLE_FS = `#version 300 es
precision highp float;
in vec4 vColor;
out vec4 outColor;
void main() {
  outColor = vColor;
}
`;

const NODE_FS = `#version 300 es
precision highp float;
in vec4 vColor;
out vec4 outColor;
void main() {
  // Hard pixel-perfect square node (no antialiased smoothstep halo)
  outColor = vColor;
}
`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)!;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    throw new Error(`Shader compile error: ${gl.getShaderInfoLog(sh)}`);
  }
  return sh;
}

function createProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram()!;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw new Error(`Program link error: ${gl.getProgramInfoLog(prog)}`);
  }
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  return prog;
}

function createTarget(gl: WebGL2RenderingContext, w: number, h: number) {
  const tex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  const fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { tex, fbo };
}

export class ParticleRenderer {
  readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private fallbackCtx: CanvasRenderingContext2D | null = null;

  private width = 1024;
  private height = 910;

  private fadeProg!: WebGLProgram;
  private blitProg!: WebGLProgram;
  private particleProg!: WebGLProgram;
  private nodeProg!: WebGLProgram;

  private quadVao!: WebGLVertexArrayObject;
  private lineVao!: WebGLVertexArrayObject;
  private lineVbo!: WebGLBuffer;
  private pointVao!: WebGLVertexArrayObject;
  private pointVbo!: WebGLBuffer;
  private staticVao!: WebGLVertexArrayObject;
  private staticVbo!: WebGLBuffer;

  private ping!: { tex: WebGLTexture; fbo: WebGLFramebuffer };
  private pong!: { tex: WebGLTexture; fbo: WebGLFramebuffer };
  private readFromPing = true;

  // Interleaved vertex buffers: [x, y, r, g, b, a, size] = 7 floats/vertex
  private readonly lineData = new Float32Array(MAX_AGENTS * 2 * 7);
  private readonly pointData = new Float32Array(MAX_AGENTS * 7);
  private readonly staticData = new Float32Array(MAX_AGENTS * 7);

  constructor(width = 1024, height = 910) {
    this.canvas = document.createElement('canvas');
    this.width = width;
    this.height = height;
    this.canvas.width = width;
    this.canvas.height = height;

    const gl = this.canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: false,
      antialias: false,
      preserveDrawingBuffer: true,
    });

    if (gl) {
      this.gl = gl;
      this.initGL(gl);
    } else {
      this.fallbackCtx = this.canvas.getContext('2d');
    }
  }

  private initGL(gl: WebGL2RenderingContext): void {
    this.fadeProg = createProgram(gl, FULLSCREEN_VS, FADE_FS);
    this.blitProg = createProgram(gl, FULLSCREEN_VS, BLIT_FS);
    this.particleProg = createProgram(gl, PARTICLE_VS, PARTICLE_FS);
    this.nodeProg = createProgram(gl, PARTICLE_VS, NODE_FS);

    // Fullscreen quad
    this.quadVao = gl.createVertexArray()!;
    gl.bindVertexArray(this.quadVao);
    const quadBuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    // Particle line VAO
    this.lineVao = gl.createVertexArray()!;
    this.lineVbo = gl.createBuffer()!;
    this.setupParticleVao(gl, this.lineVao, this.lineVbo, this.lineData.byteLength);

    // Walking head point VAO
    this.pointVao = gl.createVertexArray()!;
    this.pointVbo = gl.createBuffer()!;
    this.setupParticleVao(gl, this.pointVao, this.pointVbo, this.pointData.byteLength);

    // Stationary / seated / queued crisp node VAO
    this.staticVao = gl.createVertexArray()!;
    this.staticVbo = gl.createBuffer()!;
    this.setupParticleVao(gl, this.staticVao, this.staticVbo, this.staticData.byteLength);

    gl.bindVertexArray(null);

    this.ping = createTarget(gl, this.width, this.height);
    this.pong = createTarget(gl, this.width, this.height);
    this.clearTrails();
  }

  private setupParticleVao(
    gl: WebGL2RenderingContext,
    vao: WebGLVertexArrayObject,
    vbo: WebGLBuffer,
    byteLen: number,
  ): void {
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, byteLen, gl.DYNAMIC_DRAW);

    const stride = 7 * 4;
    const posLoc = gl.getAttribLocation(this.particleProg, 'aWorldPos');
    const colLoc = gl.getAttribLocation(this.particleProg, 'aColor');
    const sizeLoc = gl.getAttribLocation(this.particleProg, 'aSize');

    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, stride, 0);

    gl.enableVertexAttribArray(colLoc);
    gl.vertexAttribPointer(colLoc, 4, gl.FLOAT, false, stride, 2 * 4);

    gl.enableVertexAttribArray(sizeLoc);
    gl.vertexAttribPointer(sizeLoc, 1, gl.FLOAT, false, stride, 6 * 4);
  }

  resize(width: number, height: number): void {
    const w = Math.max(64, Math.round(width));
    const h = Math.max(64, Math.round(height));
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    this.canvas.width = w;
    this.canvas.height = h;

    if (this.gl) {
      const gl = this.gl;
      gl.deleteTexture(this.ping.tex);
      gl.deleteFramebuffer(this.ping.fbo);
      gl.deleteTexture(this.pong.tex);
      gl.deleteFramebuffer(this.pong.fbo);
      this.ping = createTarget(gl, w, h);
      this.pong = createTarget(gl, w, h);
      this.clearTrails();
    }
  }

  clearTrails(): void {
    if (this.gl) {
      const gl = this.gl;
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.ping.fbo);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.pong.fbo);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    } else if (this.fallbackCtx) {
      this.fallbackCtx.clearRect(0, 0, this.width, this.height);
    }
  }

  private getAgentColor(
    mode: ColorMode,
    activity: number,
    speedRatio: number,
    localDensity: number,
    isWalking: boolean,
  ): [number, number, number, number] {
    // Speed-modulated opacity (fast streamlines pop crisply, slow eddies stay subtle)
    const vNorm = Math.max(0, Math.min(1, speedRatio));
    const speedFactor = 0.20 + 0.80 * vNorm;

    if (mode === 'mono') {
      return isWalking ? [0.84, 0.93, 1.0, 0.62 * speedFactor] : [0.56, 0.74, 0.90, 0.30];
    }

    if (mode === 'density') {
      // Density + speed coupled plasma tint (projversor-style perceptual streamlines)
      const dNorm = Math.max(0, Math.min(1, localDensity / 2.6));
      const t = Math.min(1, dNorm * 0.76 + vNorm * 0.24);
      const idx = Math.round(t * 255) * 3;
      const r = PLASMA_LUT[idx];
      const g = PLASMA_LUT[idx + 1];
      const b = PLASMA_LUT[idx + 2];
      return [r, g, b, isWalking ? 0.72 * speedFactor : 0.42];
    }

    if (mode === 'activity') {
      const alpha = isWalking ? 0.64 * speedFactor : 0.32;
      if (activity === 0) return [0.50, 0.88, 1.0, alpha]; // Transit / stairs: icy cyan
      if (activity === 1) return [1.0, 0.72, 0.36, alpha]; // Food / benches: warm amber
      return [1.0, 0.42, 0.62, alpha]; // Bar / podium: coral-magenta
    }

    // Congestion mode: fluent = cool cyan-blue, slow = alert orange-red
    const t = Math.max(0, Math.min(1, (speedRatio - 0.25) / 0.70));
    const r = 1.0 - t * 0.70;
    const g = 0.26 + Math.sin(t * Math.PI) * 0.58 + t * 0.48;
    const b = 0.22 + t * 0.78;
    return [r, Math.min(1, g), b, isWalking ? 0.66 * speedFactor : 0.34];
  }

  render(
    sim: CrowdSimulation,
    worldW: number,
    worldH: number,
    opts: {
      trailDecay: number;
      intensity: number;
      colorMode: ColorMode;
      rotated90: boolean;
    },
  ): void {
    if (!this.gl) {
      this.renderFallback2D(sim, worldW, worldH, opts);
      return;
    }

    const gl = this.gl;
    const readTarget = this.readFromPing ? this.ping : this.pong;
    const writeTarget = this.readFromPing ? this.pong : this.ping;

    // Pack active agents into moving trails (lineBuf + pointBuf) vs stationary nodes (staticBuf)
    let lineVerts = 0;
    let pointVerts = 0;
    let staticVerts = 0;
    const lineBuf = this.lineData;
    const pointBuf = this.pointData;
    const staticBuf = this.staticData;

    const densCols = sim.densCols;
    const densRows = sim.densRows;
    const densField = sim.densitySmooth;

    for (let i = 0; i < MAX_AGENTS; i++) {
      const st = sim.state[i];
      if (st === 0) continue;

      const x = sim.x[i];
      const y = sim.y[i];
      const px = sim.prevX[i];
      const py = sim.prevY[i];
      const isWalking = st === 1;
      const dc = Math.max(0, Math.min(densCols - 1, Math.floor(x)));
      const dr = Math.max(0, Math.min(densRows - 1, Math.floor(y)));
      const localDensity = densField[dr * densCols + dc];
      const [r, g, b, a] = this.getAgentColor(
        opts.colorMode,
        sim.activity[i],
        sim.speedRatio[i],
        localDensity,
        isWalking,
      );

      if (!isWalking) {
        // Seated / queued / stopped at bar: crisp 2×2 pixel-perfect square node
        const os = staticVerts * 7;
        staticBuf[os] = x;
        staticBuf[os + 1] = y;
        staticBuf[os + 2] = opts.colorMode === 'mono' ? 1.0 : r;
        staticBuf[os + 3] = opts.colorMode === 'mono' ? 0.96 : g;
        staticBuf[os + 4] = opts.colorMode === 'mono' ? 0.86 : b;
        staticBuf[os + 5] = 0.85;
        staticBuf[os + 6] = 2.0;
        staticVerts += 1;
        continue;
      }

      const jumpDist = Math.hypot(x - px, y - py);
      if (jumpDist > 0.005 && jumpDist < 4.5) {
        const o0 = lineVerts * 7;
        lineBuf[o0] = px;
        lineBuf[o0 + 1] = py;
        lineBuf[o0 + 2] = r;
        lineBuf[o0 + 3] = g;
        lineBuf[o0 + 4] = b;
        lineBuf[o0 + 5] = a * 0.5;
        lineBuf[o0 + 6] = 1.0;

        const o1 = (lineVerts + 1) * 7;
        lineBuf[o1] = x;
        lineBuf[o1 + 1] = y;
        lineBuf[o1 + 2] = r;
        lineBuf[o1 + 3] = g;
        lineBuf[o1 + 4] = b;
        lineBuf[o1 + 5] = a;
        lineBuf[o1 + 6] = 1.0;

        lineVerts += 2;
      }

      const op = pointVerts * 7;
      pointBuf[op] = x;
      pointBuf[op + 1] = y;
      pointBuf[op + 2] = r;
      pointBuf[op + 3] = g;
      pointBuf[op + 4] = b;
      pointBuf[op + 5] = a;
      pointBuf[op + 6] = 1.0;
      pointVerts += 1;
    }

    gl.viewport(0, 0, this.width, this.height);

    // PASS 1: Decay previous accumulation texture into writeTarget
    gl.bindFramebuffer(gl.FRAMEBUFFER, writeTarget.fbo);
    gl.disable(gl.BLEND);
    gl.useProgram(this.fadeProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, readTarget.tex);
    gl.uniform1i(gl.getUniformLocation(this.fadeProg, 'uTex'), 0);
    gl.uniform1f(gl.getUniformLocation(this.fadeProg, 'uDecay'), opts.trailDecay);
    gl.bindVertexArray(this.quadVao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // PASS 2: Additively stamp new motion segments & particle heads into writeTarget
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
    gl.useProgram(this.particleProg);
    gl.uniform2f(gl.getUniformLocation(this.particleProg, 'uWorldSize'), worldW, worldH);
    gl.uniform2f(gl.getUniformLocation(this.particleProg, 'uResolution'), this.width, this.height);
    gl.uniform1f(gl.getUniformLocation(this.particleProg, 'uRotated'), opts.rotated90 ? 1.0 : 0.0);

    if (lineVerts > 0) {
      gl.bindVertexArray(this.lineVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.lineVbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, lineBuf.subarray(0, lineVerts * 7));
      gl.drawArrays(gl.LINES, 0, lineVerts);
    }

    if (pointVerts > 0) {
      gl.bindVertexArray(this.pointVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.pointVbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, pointBuf.subarray(0, pointVerts * 7));
      gl.drawArrays(gl.POINTS, 0, pointVerts);
    }

    // PASS 3: Tone-mapped blit of moving trails to WebGL canvas
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.BLEND);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.blitProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, writeTarget.tex);
    gl.uniform1i(gl.getUniformLocation(this.blitProg, 'uTex'), 0);
    gl.uniform1f(gl.getUniformLocation(this.blitProg, 'uIntensity'), opts.intensity);
    gl.bindVertexArray(this.quadVao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // PASS 4: Crisp stationary nodes (seated at benches / queued at stands) directly on top
    if (staticVerts > 0) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(this.nodeProg);
      gl.uniform2f(gl.getUniformLocation(this.nodeProg, 'uWorldSize'), worldW, worldH);
      gl.uniform2f(gl.getUniformLocation(this.nodeProg, 'uResolution'), this.width, this.height);
      gl.uniform1f(gl.getUniformLocation(this.nodeProg, 'uRotated'), opts.rotated90 ? 1.0 : 0.0);
      gl.bindVertexArray(this.staticVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.staticVbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, staticBuf.subarray(0, staticVerts * 7));
      gl.drawArrays(gl.POINTS, 0, staticVerts);
    }

    gl.bindVertexArray(null);
    this.readFromPing = !this.readFromPing;
  }

  private renderFallback2D(
    sim: CrowdSimulation,
    worldW: number,
    worldH: number,
    opts: { trailDecay: number; intensity: number; colorMode: ColorMode; rotated90: boolean },
  ): void {
    const ctx = this.fallbackCtx;
    if (!ctx) return;
    ctx.fillStyle = `rgba(5, 6, 8, ${1 - opts.trailDecay})`;
    ctx.fillRect(0, 0, this.width, this.height);

    ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < MAX_AGENTS; i++) {
      if (sim.state[i] === 0) continue;
      const nx = sim.x[i] / worldW;
      const ny = sim.y[i] / worldH;
      const sx = (opts.rotated90 ? 1 - ny : nx) * this.width;
      const sy = (opts.rotated90 ? nx : ny) * this.height;
      const dc = Math.max(0, Math.min(sim.densCols - 1, Math.floor(sim.x[i])));
      const dr = Math.max(0, Math.min(sim.densRows - 1, Math.floor(sim.y[i])));
      const localDensity = sim.densitySmooth[dr * sim.densCols + dc];
      const [r, g, b, a] = this.getAgentColor(
        opts.colorMode,
        sim.activity[i],
        sim.speedRatio[i],
        localDensity,
        sim.state[i] === 1,
      );
      ctx.fillStyle = `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${a})`;
      ctx.fillRect(Math.floor(sx), Math.floor(sy), 1, 1);
    }
    ctx.globalCompositeOperation = 'source-over';
  }
}
