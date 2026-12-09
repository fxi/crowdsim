import {
  DAY_SHORT,
  EscaladeTimeline,
  MacroSample,
  TIMELINE_EVENTS,
  TOTAL_MINUTES,
  formatSimClock,
} from '../data/escaladeModel';
import { CrowdSimulation } from '../sim/crowdSim';
import { Floorplan, Rect } from '../sim/floorplan';
import { FlowFieldSet } from '../sim/flowField';
import {
  HeatmapMetric,
  HeatmapPalette,
  HeatmapRenderer,
  PALETTE_LABELS,
} from './heatmapRenderer';
import { ColorMode } from './particleRenderer';

export type AspectMode = '9:16' | '16:9';

export interface RenderOptions {
  aspect: AspectMode;
  rotated90: boolean;
  colorMode: ColorMode;
  heatmapMetric: HeatmapMetric;
  heatmapPalette: HeatmapPalette;
  heatmapOpacity: number;
  showCapacity: boolean;
  showFlowVectors: boolean;
  editMode: boolean;
  hoveredBenchId: string | null;
}

export interface PlanViewport {
  x: number;
  y: number;
  w: number;
  h: number;
  worldW: number;
  worldH: number;
  rotated90: boolean;
}

const FONT_MONO = '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

function fmtNumber(n: number): string {
  return Math.round(n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, "'");
}

/**
 * Perceptual capacity fill ramp (0% -> 100%) harmonized with CET-I3:
 * empty -> cool slate -> technical amber -> alert vermilion at saturation.
 */
function fillRatioColor(ratio: number, alphaScale = 1): string {
  const t = Math.max(0, Math.min(1, ratio));
  if (t < 0.03) return 'rgba(0, 0, 0, 0)';
  let r: number;
  let g: number;
  let b: number;
  if (t < 0.5) {
    const u = t / 0.5;
    r = Math.round(64 + u * (198 - 64));
    g = Math.round(132 + u * (158 - 132));
    b = Math.round(190 + u * (84 - 190));
  } else {
    const u = (t - 0.5) / 0.5;
    r = Math.round(198 + u * (232 - 198));
    g = Math.round(158 + u * (78 - 158));
    b = Math.round(84 + u * (54 - 84));
  }
  const a = (0.18 + t * 0.64) * alphaScale;
  return `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`;
}

export class CadRenderer {
  private hatchPattern: CanvasPattern | null = null;
  lastViewport: PlanViewport = {
    x: 0,
    y: 0,
    w: 100,
    h: 100,
    worldW: 54,
    worldH: 48,
    rotated90: false,
  };

  getCanvasDimensions(aspect: AspectMode): { width: number; height: number } {
    return aspect === '9:16' ? { width: 1080, height: 1920 } : { width: 1600, height: 900 };
  }

  private getHatchPattern(ctx: CanvasRenderingContext2D): CanvasPattern | null {
    if (this.hatchPattern) return this.hatchPattern;
    const pCanvas = document.createElement('canvas');
    pCanvas.width = 12;
    pCanvas.height = 12;
    const pCtx = pCanvas.getContext('2d');
    if (!pCtx) return null;
    pCtx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
    pCtx.lineWidth = 1;
    pCtx.beginPath();
    pCtx.moveTo(0, 12);
    pCtx.lineTo(12, 0);
    pCtx.stroke();
    this.hatchPattern = ctx.createPattern(pCanvas, 'repeat');
    return this.hatchPattern;
  }

  computePlanViewport(
    canvasW: number,
    canvasH: number,
    floorplan: Floorplan,
    aspect: AspectMode,
    rotated90: boolean,
  ): PlanViewport {
    const effW = rotated90 ? floorplan.height : floorplan.width;
    const effH = rotated90 ? floorplan.width : floorplan.height;
    const ratio = effW / effH;

    let boxX: number;
    let boxY: number;
    let boxW: number;
    let boxH: number;

    if (aspect === '9:16') {
      boxX = 44;
      boxY = 330;
      boxW = canvasW - 88; // 992
      boxH = 900;
    } else {
      boxX = 36;
      boxY = 128;
      boxW = 860;
      boxH = canvasH - 244; // 656
    }

    let w = boxW;
    let h = w / ratio;
    if (h > boxH) {
      h = boxH;
      w = h * ratio;
    }

    const x = Math.round(boxX + (boxW - w) * 0.5);
    const y = Math.round(boxY + (boxH - h) * 0.5);

    return {
      x,
      y,
      w: Math.round(w),
      h: Math.round(h),
      worldW: floorplan.width,
      worldH: floorplan.height,
      rotated90,
    };
  }

  worldToScreen(vp: PlanViewport, wx: number, wy: number): [number, number] {
    const nx = wx / vp.worldW;
    const ny = wy / vp.worldH;
    const ux = vp.rotated90 ? 1 - ny : nx;
    const uy = vp.rotated90 ? nx : ny;
    return [vp.x + ux * vp.w, vp.y + uy * vp.h];
  }

  worldRectToScreen(vp: PlanViewport, r: Rect): Rect {
    const [x0, y0] = this.worldToScreen(vp, r.x, r.y);
    const [x1, y1] = this.worldToScreen(vp, r.x + r.w, r.y + r.h);
    const minX = Math.min(x0, x1);
    const minY = Math.min(y0, y1);
    return {
      x: minX,
      y: minY,
      w: Math.abs(x1 - x0),
      h: Math.abs(y1 - y0),
    };
  }

  screenToWorld(canvasX: number, canvasY: number): [number, number] | null {
    const vp = this.lastViewport;
    if (canvasX < vp.x || canvasX > vp.x + vp.w || canvasY < vp.y || canvasY > vp.y + vp.h) {
      return null;
    }
    const ux = (canvasX - vp.x) / vp.w;
    const uy = (canvasY - vp.y) / vp.h;
    if (vp.rotated90) {
      return [uy * vp.worldW, (1 - ux) * vp.worldH];
    }
    return [ux * vp.worldW, uy * vp.worldH];
  }

  render(
    ctx: CanvasRenderingContext2D,
    particleCanvas: HTMLCanvasElement,
    heatmapRenderer: HeatmapRenderer,
    floorplan: Floorplan,
    fields: FlowFieldSet,
    timeline: EscaladeTimeline,
    sample: MacroSample,
    sim: CrowdSimulation,
    opts: RenderOptions,
  ): void {
    const { width: W, height: H } = this.getCanvasDimensions(opts.aspect);
    if (ctx.canvas.width !== W || ctx.canvas.height !== H) {
      ctx.canvas.width = W;
      ctx.canvas.height = H;
    }

    const isVert = opts.aspect === '9:16';

    // 1. Pure black ZARCUBE ground
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, W, H);

    this.drawCornerBrackets(ctx, 18, 18, W - 36, H - 36, 18, 'rgba(255, 255, 255, 0.55)');

    // 2. Compute floorplan viewport
    const vp = this.computePlanViewport(W, H, floorplan, opts.aspect, opts.rotated90);
    this.lastViewport = vp;

    // 3. Fine metric CAD grid
    this.drawFloorGrid(ctx, vp);

    // 4. Optional scientific heatmap layer (underneath particles, isoluminant CET-I3)
    if (opts.heatmapMetric !== 'off') {
      heatmapRenderer.render(
        sim,
        opts.heatmapMetric,
        opts.heatmapPalette,
        opts.rotated90,
        vp.w,
        vp.h,
      );
      ctx.save();
      ctx.globalAlpha = opts.heatmapOpacity;
      ctx.drawImage(heatmapRenderer.canvas, vp.x, vp.y, vp.w, vp.h);
      ctx.restore();
    }

    // 5. Composite WebGL2 particle trails layer (1:1 pixel-perfect, no smoothing)
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.globalCompositeOperation = 'screen';
    ctx.drawImage(particleCanvas, vp.x, vp.y, vp.w, vp.h);
    ctx.restore();

    // 6. Optional debug flow field vectors
    if (opts.showFlowVectors) {
      this.drawFlowVectors(ctx, vp, fields);
    }

    // 7. Crisp CAD architectural plan overlay (+ capacity fill & entrance pressure)
    this.drawArchitecture(
      ctx,
      vp,
      floorplan,
      sim,
      opts.showCapacity,
      opts.editMode,
      opts.hoveredBenchId,
      isVert,
    );

    // 8. High-legibility Social HUD: Header + KPIs + Colorbar + Timeline
    if (isVert) {
      this.drawHeaderVertical(ctx, W, floorplan, sample, sim);
      this.drawColorbarStrip(
        ctx,
        { x: 44, y: 1278, w: W - 88, h: 78 },
        heatmapRenderer,
        opts.heatmapMetric,
        opts.heatmapPalette,
        true,
      );
      this.drawTimelineGraph(
        ctx,
        { x: 44, y: 1384, w: W - 88, h: 296 },
        timeline,
        sample,
        true,
      );
      // y = 1680..1920 intentionally left clear for Instagram Reels / WhatsApp bottom UI safe zone
    } else {
      this.drawHeaderHorizontal(ctx, W, floorplan, sample);
      this.drawColorbarStrip(
        ctx,
        { x: 36, y: 822, w: 860, h: 60 },
        heatmapRenderer,
        opts.heatmapMetric,
        opts.heatmapPalette,
        false,
      );
      const sx = 928;
      const sw = W - sx - 36;
      this.drawMetricsBoxHorizontal(ctx, { x: sx, y: 112, w: sw, h: 266 }, sample, sim);
      this.drawTimelineGraph(ctx, { x: sx, y: 404, w: sw, h: 468 }, timeline, sample, false);
    }
  }

  private drawCornerBrackets(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    len: number,
    color: string,
  ): void {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    const x0 = Math.round(x) + 0.5;
    const y0 = Math.round(y) + 0.5;
    const x1 = Math.round(x + w) - 0.5;
    const y1 = Math.round(y + h) - 0.5;

    ctx.beginPath();
    // Top-left
    ctx.moveTo(x0, y0 + len);
    ctx.lineTo(x0, y0);
    ctx.lineTo(x0 + len, y0);
    // Top-right
    ctx.moveTo(x1 - len, y0);
    ctx.lineTo(x1, y0);
    ctx.lineTo(x1, y0 + len);
    // Bottom-left
    ctx.moveTo(x0, y1 - len);
    ctx.lineTo(x0, y1);
    ctx.lineTo(x0 + len, y1);
    // Bottom-right
    ctx.moveTo(x1 - len, y1);
    ctx.lineTo(x1, y1);
    ctx.lineTo(x1, y1 - len);
    ctx.stroke();
  }

  private drawFloorGrid(ctx: CanvasRenderingContext2D, vp: PlanViewport): void {
    ctx.save();
    ctx.beginPath();
    ctx.rect(vp.x, vp.y, vp.w, vp.h);
    ctx.clip();

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.04)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x <= vp.worldW; x += 2) {
      const [sx0, sy0] = this.worldToScreen(vp, x, 0);
      const [sx1, sy1] = this.worldToScreen(vp, x, vp.worldH);
      ctx.moveTo(Math.round(sx0) + 0.5, Math.round(sy0) + 0.5);
      ctx.lineTo(Math.round(sx1) + 0.5, Math.round(sy1) + 0.5);
    }
    for (let y = 0; y <= vp.worldH; y += 2) {
      const [sx0, sy0] = this.worldToScreen(vp, 0, y);
      const [sx1, sy1] = this.worldToScreen(vp, vp.worldW, y);
      ctx.moveTo(Math.round(sx0) + 0.5, Math.round(sy0) + 0.5);
      ctx.lineTo(Math.round(sx1) + 0.5, Math.round(sy1) + 0.5);
    }
    ctx.stroke();

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
    ctx.beginPath();
    for (let x = 0; x <= vp.worldW; x += 10) {
      const [sx0, sy0] = this.worldToScreen(vp, x, 0);
      const [sx1, sy1] = this.worldToScreen(vp, x, vp.worldH);
      ctx.moveTo(Math.round(sx0) + 0.5, Math.round(sy0) + 0.5);
      ctx.lineTo(Math.round(sx1) + 0.5, Math.round(sy1) + 0.5);
    }
    for (let y = 0; y <= vp.worldH; y += 10) {
      const [sx0, sy0] = this.worldToScreen(vp, 0, y);
      const [sx1, sy1] = this.worldToScreen(vp, vp.worldW, y);
      ctx.moveTo(Math.round(sx0) + 0.5, Math.round(sy0) + 0.5);
      ctx.lineTo(Math.round(sx1) + 0.5, Math.round(sy1) + 0.5);
    }
    ctx.stroke();
    ctx.restore();
  }

  private drawFlowVectors(ctx: CanvasRenderingContext2D, vp: PlanViewport, fields: FlowFieldSet): void {
    const vec = fields.vectors.benches;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    const step = 4;
    for (let r = 2; r < fields.rows; r += step) {
      for (let c = 2; c < fields.cols; c += step) {
        const idx = r * fields.cols + c;
        if (fields.blocked[idx]) continue;
        const wx = (c + 0.5) * fields.cellSize;
        const wy = (r + 0.5) * fields.cellSize;
        const vx = vec[idx * 2];
        const vy = vec[idx * 2 + 1];
        if (vx === 0 && vy === 0) continue;
        const [x0, y0] = this.worldToScreen(vp, wx, wy);
        const [x1, y1] = this.worldToScreen(vp, wx + vx * 1.1, wy + vy * 1.1);
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
      }
    }
    ctx.stroke();
  }

  private drawArchitecture(
    ctx: CanvasRenderingContext2D,
    vp: PlanViewport,
    floorplan: Floorplan,
    sim: CrowdSimulation,
    showCapacity: boolean,
    editMode: boolean,
    hoveredBenchId: string | null,
    isVert: boolean,
  ): void {
    const hatch = this.getHatchPattern(ctx);
    const benchFills = sim.getBenchFillRatios();

    // Outer tent perimeter (crisp 1.5px white for H.264 survival)
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.80)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(vp.x + 0.5, vp.y + 0.5, vp.w - 1, vp.h - 1);

    // Structures (+ capacity fill-ratio tint & bottom bar on stands)
    for (const s of floorplan.structures) {
      const r = this.worldRectToScreen(vp, s);
      const rx = Math.round(r.x) + 0.5;
      const ry = Math.round(r.y) + 0.5;
      const rw = Math.round(r.w);
      const rh = Math.round(r.h);
      const fillRatio = showCapacity && s.capacityKey ? sim.getStandFillRatio(s.capacityKey) : 0;

      if (s.solid) {
        ctx.fillStyle = 'rgba(0, 0, 0, 0.86)';
        ctx.fillRect(rx, ry, rw, rh);
        if (hatch) {
          ctx.fillStyle = hatch;
          ctx.fillRect(rx, ry, rw, rh);
        }
        if (fillRatio > 0.03) {
          ctx.fillStyle = fillRatioColor(fillRatio, 0.58);
          ctx.fillRect(rx, ry, rw, rh);
          // Bottom fill gauge bar inside stand
          const gaugeH = isVert ? 5 : 4;
          ctx.fillStyle = fillRatioColor(fillRatio, 1.35);
          ctx.fillRect(rx + 1, ry + rh - gaugeH - 1, Math.max(3, (rw - 2) * fillRatio), gaugeH);
        }
      }

      ctx.save();
      if (s.dashed) {
        ctx.setLineDash([5, 5]);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.34)';
        ctx.lineWidth = 1;
      } else {
        ctx.strokeStyle =
          fillRatio > 0.88 ? 'rgba(240, 108, 78, 0.96)' : 'rgba(255, 255, 255, 0.76)';
        ctx.lineWidth = s.secondary ? 1 : 1.5;
      }
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.restore();

      // Omit micro-labels on secondary/technical blocks (queues, landings, service strips)
      if (s.secondary) continue;

      const label = s.shortLabel ?? s.label;
      const pctText = showCapacity && s.capacityKey ? `${Math.round(fillRatio * 100)}%` : '';
      const baseFont = isVert ? 22 : 18;
      const minFont = isVert ? 15 : 13;

      ctx.save();
      ctx.font = `600 ${baseFont}px ${FONT_MONO}`;
      const horizLabelW = ctx.measureText(label).width;
      const rotateText = rh > rw * 1.25 && horizLabelW > rw - 14;

      const cx = rx + rw * 0.5;
      const cy = ry + rh * 0.5;
      ctx.translate(cx, cy);
      if (rotateText) {
        ctx.rotate(-Math.PI / 2);
      }

      const availW = (rotateText ? rh : rw) - 12;
      const availH = (rotateText ? rw : rh) - 12;

      let fontSize = baseFont;
      if (horizLabelW > availW && availW > 16) {
        fontSize = Math.max(minFont, Math.floor(baseFont * (availW / horizLabelW)));
      }

      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      if (pctText && availH >= fontSize * 2.15) {
        // Two-line layout: bold name + high-contrast percentage underneath
        ctx.font = `600 ${fontSize}px ${FONT_MONO}`;
        ctx.fillStyle = '#FFFFFF';
        ctx.fillText(label, 0, -fontSize * 0.56);

        const pctSize = Math.max(minFont, fontSize);
        ctx.font = `600 ${pctSize}px ${FONT_MONO}`;
        ctx.fillStyle = fillRatio > 0.85 ? '#FF8F70' : 'rgba(255, 255, 255, 0.86)';
        ctx.fillText(pctText, 0, fontSize * 0.62);
      } else if (pctText) {
        // Single-line compact layout when height is tight
        const combined = `${label} ${pctText}`;
        ctx.font = `600 ${fontSize}px ${FONT_MONO}`;
        const combW = ctx.measureText(combined).width;
        if (combW > availW && availW > 16) {
          fontSize = Math.max(minFont, Math.floor(fontSize * (availW / combW)));
          ctx.font = `600 ${fontSize}px ${FONT_MONO}`;
        }
        ctx.fillStyle = '#FFFFFF';
        ctx.fillText(combined, 0, 0);
      } else {
        ctx.font = `600 ${fontSize}px ${FONT_MONO}`;
        ctx.fillStyle = '#FFFFFF';
        ctx.fillText(label, 0, 0);
      }
      ctx.restore();
    }

    // Benches (mini-reservoirs with live fill-ratio color ramp)
    floorplan.benches.forEach((b, bIdx) => {
      if (!b.active && !editMode) return;
      const r = this.worldRectToScreen(vp, b);
      const rx = Math.round(r.x) + 0.5;
      const ry = Math.round(r.y) + 0.5;
      const rw = Math.round(r.w);
      const rh = Math.round(r.h);
      const isHovered = editMode && hoveredBenchId === b.id;
      const fillRatio = showCapacity ? (benchFills[bIdx] ?? 0) : 0;

      ctx.save();
      if (!b.active) {
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = isHovered ? '#FFFFFF' : 'rgba(255, 255, 255, 0.22)';
        ctx.strokeRect(rx, ry, rw, rh);
        ctx.restore();
        return;
      }

      ctx.fillStyle = isHovered
        ? 'rgba(255, 255, 255, 0.28)'
        : fillRatio > 0.03
          ? fillRatioColor(fillRatio, 0.95)
          : 'rgba(0, 0, 0, 0.86)';
      ctx.fillRect(rx, ry, rw, rh);

      ctx.strokeStyle = isHovered
        ? '#FFFFFF'
        : fillRatio > 0.92
          ? 'rgba(240, 108, 78, 0.96)'
          : 'rgba(255, 255, 255, 0.56)';
      ctx.lineWidth = 1;
      ctx.strokeRect(rx, ry, rw, rh);

      if (b.segments > 1) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.26)';
        ctx.beginPath();
        const isVertOnScreen = rh >= rw;
        for (let s = 1; s < b.segments; s++) {
          const frac = s / b.segments;
          if (isVertOnScreen) {
            const ly = Math.round(ry + rh * frac) + 0.5;
            ctx.moveTo(rx, ly);
            ctx.lineTo(rx + rw, ly);
          } else {
            const lx = Math.round(rx + rw * frac) + 0.5;
            ctx.moveTo(lx, ry);
            ctx.lineTo(lx, ry + rh);
          }
        }
        ctx.stroke();
      }
      ctx.restore();
    });

    // Doors + External Pressure Reservoir Gauges
    const doorFont = isVert ? 21 : 17;
    for (const d of floorplan.doors) {
      const [sx, sy] = this.worldToScreen(vp, d.x, d.y);
      const halfSpan = (d.width * 0.5) * (vp.w / (vp.rotated90 ? vp.worldH : vp.worldW));
      const extQ =
        d.id === 'consulat' ? sim.metrics.extPressureConsulat : sim.metrics.extPressurePlaceNeuve;
      const pRatio = Math.min(1, extQ / 120);

      // Clear wall opening
      ctx.strokeStyle = '#000000';
      ctx.lineWidth = 4;
      ctx.beginPath();
      if (!vp.rotated90) {
        ctx.moveTo(sx - halfSpan, sy);
        ctx.lineTo(sx + halfSpan, sy);
      } else {
        ctx.moveTo(sx, sy - halfSpan);
        ctx.lineTo(sx, sy + halfSpan);
      }
      ctx.stroke();

      // Door threshold bar
      ctx.strokeStyle = pRatio > 0.55 ? '#F06C4E' : '#FFFFFF';
      ctx.lineWidth = 3;
      ctx.beginPath();
      if (!vp.rotated90) {
        ctx.moveTo(sx - halfSpan, sy);
        ctx.lineTo(sx + halfSpan, sy);
      } else {
        ctx.moveTo(sx, sy - halfSpan);
        ctx.lineTo(sx, sy + halfSpan);
      }
      ctx.stroke();

      // External pressure bar right outside door
      if (showCapacity && !vp.rotated90) {
        const barW = halfSpan * 2;
        const barH = 7;
        const barY = d.side === 'north' ? sy - 13 : sy + 6;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
        ctx.lineWidth = 1;
        ctx.strokeRect(sx - halfSpan + 0.5, barY + 0.5, barW - 1, barH);
        if (pRatio > 0.02) {
          ctx.fillStyle = fillRatioColor(pRatio, 1.35);
          ctx.fillRect(sx - halfSpan + 1, barY + 1, Math.max(2, (barW - 2) * pRatio), barH - 1);
        }
      }

      ctx.font = `600 ${doorFont}px ${FONT_MONO}`;
      ctx.fillStyle = pRatio > 0.7 ? '#FF8F70' : '#FFFFFF';
      ctx.textBaseline = 'middle';
      const doorLabel = showCapacity && extQ > 0 ? `${d.label} · ${extQ}` : d.label;

      if (!vp.rotated90) {
        ctx.textAlign = 'center';
        const offsetY = d.side === 'north' ? (isVert ? -28 : -24) : isVert ? 28 : 24;
        ctx.fillText(doorLabel, sx, sy + offsetY);
      } else {
        ctx.save();
        const offsetX = d.side === 'north' ? -24 : 24;
        ctx.translate(sx + offsetX, sy);
        ctx.rotate(-Math.PI / 2);
        ctx.textAlign = 'center';
        ctx.fillText(doorLabel, 0, 0);
        ctx.restore();
      }
    }

    ctx.textBaseline = 'alphabetic';
  }

  private getActiveEventLabel(t: number): string {
    let best = '';
    let bestDist = 85;
    for (const ev of TIMELINE_EVENTS) {
      const d = Math.abs(t - ev.t);
      if (d < bestDist) {
        bestDist = d;
        best = ev.label;
      }
    }
    return best || 'Circulation continue · RDC';
  }

  /**
   * High-legibility Social HUD Header + 3 KPI cards for 9:16 mobile / WhatsApp / Reels
   */
  private drawHeaderVertical(
    ctx: CanvasRenderingContext2D,
    W: number,
    floorplan: Floorplan,
    sample: MacroSample,
    sim: CrowdSimulation,
  ): void {
    const pad = 44;
    const boxW = W - pad * 2;
    const boxY = 40;
    const topH = 68;
    const subH = 46;
    const kpiH = 132;
    const totalH = topH + subH + kpiH; // 246 -> bottom at 286
    const clock = formatSimClock(sample.t);

    // Outer HUD border
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.34)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(pad + 0.5, boxY + 0.5, boxW - 1, totalH);

    // Horizontal dividers
    const ySub = boxY + topH;
    const yKpi = ySub + subH;
    ctx.beginPath();
    ctx.moveTo(pad, ySub + 0.5);
    ctx.lineTo(pad + boxW, ySub + 0.5);
    ctx.moveTo(pad, yKpi + 0.5);
    ctx.lineTo(pad + boxW, yKpi + 0.5);
    ctx.stroke();

    // Title (top-left)
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.font = `600 26px ${FONT_MONO}`;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText('ESCALADEXPO // RDC', pad + 20, boxY + topH * 0.5 + 1);

    // Giant inverted clock pill (top-right)
    const clockText = `${clock.dayName}  ${clock.clock}`;
    ctx.font = `600 34px ${FONT_MONO}`;
    const pillW = ctx.measureText(clockText).width + 40;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(pad + boxW - pillW - 1, boxY + 1, pillW, topH - 1);
    ctx.fillStyle = '#000000';
    ctx.textAlign = 'center';
    ctx.fillText(clockText, pad + boxW - pillW * 0.5 - 1, boxY + topH * 0.5 + 1);

    // Subtitle strip: Scenario · Active phase
    ctx.textAlign = 'left';
    ctx.font = `500 20px ${FONT_MONO}`;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.78)';
    ctx.fillText(
      `${floorplan.presetLabel}  ·  ${this.getActiveEventLabel(sample.t)}`,
      pad + 20,
      ySub + subH * 0.5 + 1,
    );

    // 3 Hero KPI columns
    const colW = boxW / 3;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let c = 1; c <= 2; c++) {
      const cx = Math.round(pad + colW * c) + 0.5;
      ctx.moveTo(cx, yKpi);
      ctx.lineTo(cx, boxY + totalH);
    }
    ctx.stroke();

    const kpis: { label: string; value: string; unit?: string; alert?: boolean }[] = [
      { label: 'STOCK', value: fmtNumber(sample.stock), unit: 'pers.' },
      {
        label: 'BANCS',
        value: `${sim.metrics.benchFillPct}%`,
        alert: sim.metrics.benchFillPct >= 90,
      },
      {
        label: 'DENSITÉ MAX',
        value: sim.metrics.maxDensity.toFixed(1),
        unit: 'p/m²',
        alert: sim.metrics.maxDensity >= 2.5,
      },
    ];

    kpis.forEach((k, idx) => {
      const kx = pad + idx * colW + 20;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      ctx.font = `500 18px ${FONT_MONO}`;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.68)';
      ctx.fillText(k.label, kx, yKpi + 38);

      ctx.font = `600 42px ${FONT_MONO}`;
      ctx.fillStyle = k.alert ? '#FF8F70' : '#FFFFFF';
      ctx.fillText(k.value, kx, yKpi + 98);

      if (k.unit) {
        const valW = ctx.measureText(k.value).width;
        ctx.font = `500 20px ${FONT_MONO}`;
        ctx.fillStyle = 'rgba(255, 255, 255, 0.65)';
        ctx.fillText(k.unit, kx + valW + 10, yKpi + 98);
      }
    });
  }

  private drawHeaderHorizontal(
    ctx: CanvasRenderingContext2D,
    W: number,
    floorplan: Floorplan,
    sample: MacroSample,
  ): void {
    const pad = 36;
    const clock = formatSimClock(sample.t);

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.32)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(pad, 88.5);
    ctx.lineTo(W - pad, 88.5);
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.font = `600 24px ${FONT_MONO}`;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText('ESCALADEXPO // TENTE RDC', pad, 52);

    ctx.font = `500 17px ${FONT_MONO}`;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.74)';
    ctx.fillText(
      `${floorplan.presetLabel}  ·  ${this.getActiveEventLabel(sample.t)}`,
      pad,
      78,
    );

    // Inverted clock pill on top-right
    const clockText = `${clock.dayName}  ${clock.clock}`;
    ctx.font = `600 28px ${FONT_MONO}`;
    const pillW = ctx.measureText(clockText).width + 32;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(W - pad - pillW, 28, pillW, 48);
    ctx.fillStyle = '#000000';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(clockText, W - pad - pillW * 0.5, 53);
    ctx.textBaseline = 'alphabetic';
  }

  private drawMetricsBoxHorizontal(
    ctx: CanvasRenderingContext2D,
    rect: Rect,
    sample: MacroSample,
    sim: CrowdSimulation,
  ): void {
    const { x, y, w, h } = rect;
    const headerH = 40;

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.34)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);

    ctx.beginPath();
    ctx.moveTo(x, y + headerH + 0.5);
    ctx.lineTo(x + w, y + headerH + 0.5);
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.font = `600 18px ${FONT_MONO}`;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText('ÉTAT INSTANTANÉ', x + 18, y + headerH * 0.5 + 1);

    // 2×2 KPI grid
    const gridY = y + headerH;
    const cellW = w * 0.5;
    const cellH = (h - headerH) * 0.5;

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(x + cellW) + 0.5, gridY);
    ctx.lineTo(Math.round(x + cellW) + 0.5, y + h);
    ctx.moveTo(x, Math.round(gridY + cellH) + 0.5);
    ctx.lineTo(x + w, Math.round(gridY + cellH) + 0.5);
    ctx.stroke();

    const cells: { label: string; value: string; unit?: string; alert?: boolean }[] = [
      { label: 'STOCK', value: fmtNumber(sample.stock), unit: 'pers.' },
      {
        label: 'BANCS OCCUPÉS',
        value: `${sim.metrics.benchFillPct}%`,
        alert: sim.metrics.benchFillPct >= 90,
      },
      {
        label: 'DENSITÉ MAX',
        value: sim.metrics.maxDensity.toFixed(1),
        unit: 'p/m²',
        alert: sim.metrics.maxDensity >= 2.5,
      },
      {
        label: 'FLUIDITÉ',
        value: `${sim.metrics.fluidity}%`,
        alert: sim.metrics.fluidity <= 55,
      },
    ];

    ctx.textBaseline = 'alphabetic';
    cells.forEach((c, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const cx = x + col * cellW + 18;
      const cy = gridY + row * cellH;

      ctx.font = `500 16px ${FONT_MONO}`;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.68)';
      ctx.fillText(c.label, cx, cy + 32);

      ctx.font = `600 34px ${FONT_MONO}`;
      ctx.fillStyle = c.alert ? '#FF8F70' : '#FFFFFF';
      ctx.fillText(c.value, cx, cy + 84);

      if (c.unit) {
        const vw = ctx.measureText(c.value).width;
        ctx.font = `500 18px ${FONT_MONO}`;
        ctx.fillStyle = 'rgba(255, 255, 255, 0.65)';
        ctx.fillText(c.unit, cx + vw + 8, cy + 84);
      }
    });
  }

  private drawColorbarStrip(
    ctx: CanvasRenderingContext2D,
    rect: Rect,
    heatmapRenderer: HeatmapRenderer,
    metric: HeatmapMetric,
    palette: HeatmapPalette,
    isVert: boolean,
  ): void {
    const { x, y, w } = rect;
    const labelFont = isVert ? 20 : 16;
    const tickFont = isVert ? 19 : 16;
    const barH = isVert ? 14 : 10;

    ctx.font = `500 ${labelFont}px ${FONT_MONO}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';

    if (metric === 'off') {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.62)';
      ctx.fillText('HEATMAP : OFF  ·  TRAJECTOIRES MONOCHROME', x, y + 28);
      return;
    }

    const info = heatmapRenderer.getRange(metric);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.88)';
    const label = `${info.label}  [${PALETTE_LABELS[palette]}]`;
    ctx.fillText(label, x, y + labelFont);

    const barX = x;
    const barY = y + labelFont + 10;
    const barW = w;
    heatmapRenderer.drawColorbar(ctx, barX, barY, barW, barH, palette);

    // Ticks
    ctx.font = `500 ${tickFont}px ${FONT_MONO}`;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.78)';
    info.ticks.forEach((tick, i) => {
      const frac = i / (info.ticks.length - 1);
      const tx = barX + frac * barW;
      ctx.textAlign = i === 0 ? 'left' : i === info.ticks.length - 1 ? 'right' : 'center';
      ctx.fillText(tick, tx, barY + barH + tickFont + 6);
    });
  }

  private drawTimelineGraph(
    ctx: CanvasRenderingContext2D,
    rect: Rect,
    timeline: EscaladeTimeline,
    sample: MacroSample,
    isVert: boolean,
  ): void {
    const { x, y, w, h } = rect;
    const headerH = isVert ? 44 : 40;
    const titleFont = isVert ? 20 : 18;
    const legendFont = isVert ? 18 : 16;
    const dayFont = isVert ? 22 : 20;

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.34)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);

    ctx.beginPath();
    ctx.moveTo(x, y + headerH + 0.5);
    ctx.lineTo(x + w, y + headerH + 0.5);
    ctx.stroke();

    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.font = `600 ${titleFont}px ${FONT_MONO}`;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText('CHRONOLOGIE · 3 JOURS', x + 18, y + headerH * 0.5 + 1);

    ctx.textAlign = 'right';
    ctx.font = `500 ${legendFont}px ${FONT_MONO}`;
    const inflowTxt = '-- ENTRÉES';
    const inflowW = ctx.measureText(inflowTxt).width;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.68)';
    ctx.fillText(inflowTxt, x + w - 18, y + headerH * 0.5 + 1);
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText('── STOCK', x + w - 36 - inflowW, y + headerH * 0.5 + 1);
    ctx.textBaseline = 'alphabetic';

    const padX = 18;
    const plotX = x + padX;
    const plotW = w - padX * 2;
    const plotTop = y + headerH + 18;
    const bottomAxisH = isVert ? 44 : 40;
    const plotH = h - headerH - 18 - bottomAxisH;
    const plotBottom = plotTop + plotH;

    // Horizontal grid lines
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 1; i <= 3; i++) {
      const gy = Math.round(plotTop + (plotH * i) / 4) + 0.5;
      ctx.moveTo(plotX, gy);
      ctx.lineTo(plotX + plotW, gy);
    }
    ctx.stroke();

    // Vertical day separators
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
    ctx.lineWidth = 1.5;
    for (let d = 1; d <= 2; d++) {
      const dx = Math.round(plotX + (d / 3) * plotW) + 0.5;
      ctx.beginPath();
      ctx.moveTo(dx, plotTop);
      ctx.lineTo(dx, plotBottom);
      ctx.stroke();
    }

    // Day axis labels (short & punchy: VEN / SAM / DIM)
    ctx.font = `600 ${dayFont}px ${FONT_MONO}`;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
    for (let d = 0; d < 3; d++) {
      const cx = plotX + ((d + 0.5) / 3) * plotW;
      ctx.textAlign = 'center';
      ctx.fillText(DAY_SHORT[d], cx, plotBottom + (isVert ? 31 : 28));
    }

    const step = 4;
    const maxStock = timeline.maxStock * 1.12;
    const maxInflow = timeline.maxInflow * 1.18;

    // Stock filled area (monochrome)
    ctx.beginPath();
    ctx.moveTo(plotX, plotBottom);
    for (let t = 0; t < TOTAL_MINUTES; t += step) {
      const s = timeline.samples[t];
      const px = plotX + (t / (TOTAL_MINUTES - 1)) * plotW;
      const py = plotBottom - (s.stock / maxStock) * plotH;
      ctx.lineTo(px, py);
    }
    ctx.lineTo(plotX + plotW, plotBottom);
    ctx.closePath();
    ctx.fillStyle = 'rgba(255, 255, 255, 0.16)';
    ctx.fill();

    // Stock 2.5px crisp white stroke
    ctx.beginPath();
    for (let t = 0; t < TOTAL_MINUTES; t += step) {
      const s = timeline.samples[t];
      const px = plotX + (t / (TOTAL_MINUTES - 1)) * plotW;
      const py = plotBottom - (s.stock / maxStock) * plotH;
      if (t === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 2.5;
    ctx.stroke();

    // Inflow dashed grey-white curve
    ctx.save();
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    for (let t = 0; t < TOTAL_MINUTES; t += step) {
      const s = timeline.samples[t];
      const px = plotX + (t / (TOTAL_MINUTES - 1)) * plotW;
      const py = plotBottom - (s.inflow / maxInflow) * plotH;
      if (t === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.62)';
    ctx.lineWidth = 1.75;
    ctx.stroke();
    ctx.restore();

    // Playhead
    const curX = plotX + (sample.t / (TOTAL_MINUTES - 1)) * plotW;
    const curStockY = plotBottom - (sample.stock / maxStock) * plotH;

    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(Math.round(curX) + 0.5, plotTop);
    ctx.lineTo(Math.round(curX) + 0.5, plotBottom);
    ctx.stroke();

    ctx.fillStyle = '#FFFFFF';
    ctx.beginPath();
    ctx.arc(curX, curStockY, 5.5, 0, Math.PI * 2);
    ctx.fill();
  }
}
