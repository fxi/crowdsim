import { CrowdSimulation } from '../sim/crowdSim';

export type HeatmapMetric = 'off' | 'density' | 'pressure';
export type HeatmapPalette = 'cet-i3' | 'cet-l8' | 'turbo';

type RGB = [number, number, number];

/**
 * Peter Kovesi CET-I3 (isoluminant diverging blue -> neutral grey -> terracotta/red, L* ~ 60)
 * Keeps perceptual luminance flat so white particle trails remain crisp on top.
 */
const CET_I3_STOPS: RGB[] = [
  [54, 144, 216],
  [88, 149, 198],
  [121, 149, 174],
  [146, 146, 146],
  [175, 138, 119],
  [200, 127, 94],
  [222, 112, 70],
];

/**
 * Perceptual sequential CET-L8 (deep indigo -> magenta -> amber -> pale gold)
 */
const CET_L8_STOPS: RGB[] = [
  [24, 16, 68],
  [78, 22, 124],
  [142, 34, 136],
  [196, 68, 108],
  [234, 124, 68],
  [248, 188, 62],
  [252, 240, 148],
];

/**
 * Google Turbo colormap (as in ZARCUBE reference)
 */
const TURBO_STOPS: RGB[] = [
  [48, 18, 59],
  [65, 69, 171],
  [41, 140, 232],
  [36, 204, 176],
  [136, 234, 88],
  [236, 200, 44],
  [245, 112, 30],
  [180, 26, 18],
];

const PALETTE_STOPS: Record<HeatmapPalette, RGB[]> = {
  'cet-i3': CET_I3_STOPS,
  'cet-l8': CET_L8_STOPS,
  turbo: TURBO_STOPS,
};

export const PALETTE_LABELS: Record<HeatmapPalette, string> = {
  'cet-i3': 'CET-I3 (ISOLUM.)',
  'cet-l8': 'CET-L8 (PERCEPT.)',
  turbo: 'TURBO',
};

function sampleStops(stops: RGB[], t: number): RGB {
  const clamped = Math.max(0, Math.min(1, t));
  const scaled = clamped * (stops.length - 1);
  const i0 = Math.floor(scaled);
  const i1 = Math.min(stops.length - 1, i0 + 1);
  const f = scaled - i0;
  const a = stops[i0];
  const b = stops[i1];
  return [
    Math.round(a[0] + (b[0] - a[0]) * f),
    Math.round(a[1] + (b[1] - a[1]) * f),
    Math.round(a[2] + (b[2] - a[2]) * f),
  ];
}

function buildLut(palette: HeatmapPalette): Uint8Array {
  const stops = PALETTE_STOPS[palette];
  const lut = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const [r, g, b] = sampleStops(stops, i / 255);
    lut[i * 3] = r;
    lut[i * 3 + 1] = g;
    lut[i * 3 + 2] = b;
  }
  return lut;
}

export class HeatmapRenderer {
  private readonly rawCanvas: HTMLCanvasElement;
  private readonly rawCtx: CanvasRenderingContext2D;
  private readonly outCanvas: HTMLCanvasElement;
  private readonly outCtx: CanvasRenderingContext2D;
  private imageData: ImageData | null = null;
  private readonly luts: Record<HeatmapPalette, Uint8Array>;

  constructor() {
    this.rawCanvas = document.createElement('canvas');
    this.rawCtx = this.rawCanvas.getContext('2d')!;
    this.outCanvas = document.createElement('canvas');
    this.outCtx = this.outCanvas.getContext('2d')!;
    this.luts = {
      'cet-i3': buildLut('cet-i3'),
      'cet-l8': buildLut('cet-l8'),
      turbo: buildLut('turbo'),
    };
  }

  get canvas(): HTMLCanvasElement {
    return this.outCanvas;
  }

  getRange(metric: HeatmapMetric): { max: number; unit: string; label: string; ticks: string[] } {
    if (metric === 'pressure') {
      return {
        max: 2.4,
        unit: 'P',
        label: 'PRESSION / COLLISIONS (HELBING)',
        ticks: ['0.0', '0.8', '1.6', '2.4'],
      };
    }
    return {
      max: 4.2,
      unit: 'p/m²',
      label: 'DENSITÉ LOCALE (p/m²)',
      ticks: ['0.0', '1.4', '2.8', '4.2'],
    };
  }

  render(
    sim: CrowdSimulation,
    metric: HeatmapMetric,
    palette: HeatmapPalette,
    rotated90: boolean,
    targetW: number,
    targetH: number,
  ): void {
    if (metric === 'off') return;

    const cols = sim.densCols;
    const rows = sim.densRows;
    const srcW = rotated90 ? rows : cols;
    const srcH = rotated90 ? cols : rows;

    if (this.rawCanvas.width !== srcW || this.rawCanvas.height !== srcH || !this.imageData) {
      this.rawCanvas.width = srcW;
      this.rawCanvas.height = srcH;
      this.imageData = this.rawCtx.createImageData(srcW, srcH);
    }

    const field = metric === 'pressure' ? sim.pressureSmooth : sim.densitySmooth;
    const maxVal = this.getRange(metric).max;
    const lut = this.luts[palette];
    const data = this.imageData.data;

    for (let r = 0; r < rows; r++) {
      const rowOff = r * cols;
      for (let c = 0; c < cols; c++) {
        const val = field[rowOff + c];
        const norm = Math.max(0, Math.min(1, val / maxVal));

        const dx = rotated90 ? rows - 1 - r : c;
        const dy = rotated90 ? c : r;
        const pIdx = (dy * srcW + dx) * 4;

        if (norm < 0.025) {
          data[pIdx] = 0;
          data[pIdx + 1] = 0;
          data[pIdx + 2] = 0;
          data[pIdx + 3] = 0;
          continue;
        }

        // Smooth alpha onset so low-level noise stays pure black
        const alpha = Math.min(1, Math.pow((norm - 0.025) / 0.35, 0.75)) * 255;
        const lutIdx = Math.min(255, Math.floor(norm * 255)) * 3;
        data[pIdx] = lut[lutIdx];
        data[pIdx + 1] = lut[lutIdx + 1];
        data[pIdx + 2] = lut[lutIdx + 2];
        data[pIdx + 3] = Math.round(alpha);
      }
    }

    this.rawCtx.putImageData(this.imageData, 0, 0);

    const outW = Math.max(64, Math.round(targetW * 0.5));
    const outH = Math.max(64, Math.round(targetH * 0.5));
    if (this.outCanvas.width !== outW || this.outCanvas.height !== outH) {
      this.outCanvas.width = outW;
      this.outCanvas.height = outH;
    }

    const ctx = this.outCtx;
    ctx.clearRect(0, 0, outW, outH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.filter = 'blur(5px)';
    ctx.drawImage(this.rawCanvas, 0, 0, outW, outH);
    ctx.filter = 'none';
  }

  drawColorbar(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    palette: HeatmapPalette,
  ): void {
    const stops = PALETTE_STOPS[palette];
    const grad = ctx.createLinearGradient(x, y, x + w, y);
    stops.forEach((rgb, i) => {
      grad.addColorStop(i / (stops.length - 1), `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`);
    });
    ctx.fillStyle = grad;
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  }
}
