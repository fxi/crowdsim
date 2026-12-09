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
    pCtx.strokeStyle = 'rgba(255, 255, 255, 0.055)';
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
      boxX = 48;
      boxY = 264;
      boxW = canvasW - 96; // 984
      boxH = 1040;
    } else {
      boxX = 44;
      boxY = 106;
      boxW = 948;
      boxH = canvasH - 196; // 704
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

    // 1. Pure black ZARCUBE ground
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, W, H);

    this.drawCornerBrackets(ctx, 20, 20, W - 40, H - 40, 14, 'rgba(255, 255, 255, 0.55)');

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

    // 5. Composite WebGL2 particle trails layer
    ctx.save();
    ctx.globalCompositeOperation = 'screen';
    ctx.drawImage(particleCanvas, vp.x, vp.y, vp.w, vp.h);
    ctx.restore();

    // 6. Optional debug flow field vectors
    if (opts.showFlowVectors) {
      this.drawFlowVectors(ctx, vp, fields);
    }

    // 7. Crisp 1px monochrome CAD architectural plan overlay (+ capacity fill & entrance pressure)
    this.drawArchitecture(ctx, vp, floorplan, sim, opts.showCapacity, opts.editMode, opts.hoveredBenchId);

    // 8. ZARCUBE-style uniform mono headers, colormap legend & timeline
    if (opts.aspect === '9:16') {
      this.drawHeaderVertical(ctx, W, floorplan, sample);
      this.drawColorbarStrip(
        ctx,
        { x: 48, y: 1330, w: W - 96, h: 46 },
        heatmapRenderer,
        opts.heatmapMetric,
        opts.heatmapPalette,
      );
      this.drawTimelineGraph(ctx, { x: 48, y: 1404, w: W - 96, h: 278 }, timeline, sample);
      this.drawZoneDistribution(ctx, { x: 48, y: 1718, w: W - 96, h: 120 }, sample, sim);
    } else {
      this.drawHeaderHorizontal(ctx, W, floorplan, sample);
      this.drawColorbarStrip(
        ctx,
        { x: vp.x, y: vp.y + vp.h + 24, w: vp.w, h: 40 },
        heatmapRenderer,
        opts.heatmapMetric,
        opts.heatmapPalette,
      );
      const sx = 1024;
      const sw = W - sx - 40;
      this.drawMetricsBoxHorizontal(ctx, { x: sx, y: 106, w: sw, h: 180 }, sample, sim);
      this.drawTimelineGraph(ctx, { x: sx, y: 312, w: sw, h: 296 }, timeline, sample);
      this.drawZoneDistribution(ctx, { x: sx, y: 636, w: sw, h: 170 }, sample, sim);
    }

    // Minimal footer
    ctx.font = `400 11px ${FONT_MONO}`;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.36)';
    ctx.textAlign = 'left';
    ctx.fillText(
      `ESCALADEXPO · PARC DES BASTIONS, GENÈVE · RDC ${floorplan.width}×${floorplan.height}m · REPÈRE 2025`,
      36,
      H - 28,
    );
    ctx.textAlign = 'right';
    ctx.fillText(opts.aspect === '9:16' ? '1080×1920' : '1600×900', W - 36, H - 28);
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
    ctx.lineWidth = 1;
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

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.035)';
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

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.075)';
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
  ): void {
    const hatch = this.getHatchPattern(ctx);
    const benchFills = sim.getBenchFillRatios();

    // Outer tent perimeter (1px crisp white)
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
    ctx.lineWidth = 1;
    ctx.strokeRect(vp.x + 0.5, vp.y + 0.5, vp.w - 1, vp.h - 1);

    // Dimension label
    ctx.font = `400 11px ${FONT_MONO}`;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.42)';
    ctx.textAlign = 'right';
    ctx.fillText(
      vp.rotated90 ? `${floorplan.height}.0 m` : `${floorplan.width}.0 m`,
      vp.x + vp.w,
      vp.y - 8,
    );

    // Structures (+ capacity fill-ratio tint & bottom bar on stands)
    for (const s of floorplan.structures) {
      const r = this.worldRectToScreen(vp, s);
      const rx = Math.round(r.x) + 0.5;
      const ry = Math.round(r.y) + 0.5;
      const rw = Math.round(r.w);
      const rh = Math.round(r.h);
      const fillRatio = showCapacity && s.capacityKey ? sim.getStandFillRatio(s.capacityKey) : 0;

      if (s.solid) {
        ctx.fillStyle = 'rgba(0, 0, 0, 0.84)';
        ctx.fillRect(rx, ry, rw, rh);
        if (hatch) {
          ctx.fillStyle = hatch;
          ctx.fillRect(rx, ry, rw, rh);
        }
        if (fillRatio > 0.03) {
          ctx.fillStyle = fillRatioColor(fillRatio, 0.55);
          ctx.fillRect(rx, ry, rw, rh);
          // Bottom fill gauge bar inside stand
          ctx.fillStyle = fillRatioColor(fillRatio, 1.3);
          ctx.fillRect(rx + 1, ry + rh - 4, Math.max(2, (rw - 2) * fillRatio), 3);
        }
      }

      ctx.save();
      if (s.dashed) {
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.36)';
      } else {
        ctx.strokeStyle =
          fillRatio > 0.88 ? 'rgba(235, 100, 72, 0.92)' : 'rgba(255, 255, 255, 0.65)';
      }
      ctx.lineWidth = 1;
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.restore();

      const cx = rx + rw * 0.5;
      const cy = ry + rh * 0.5;
      const minDim = Math.min(rw, rh);
      const fontSize = minDim < 38 ? 9.5 : 11;
      ctx.font = `400 ${fontSize}px ${FONT_MONO}`;
      ctx.fillStyle = s.dashed ? 'rgba(255, 255, 255, 0.48)' : 'rgba(255, 255, 255, 0.88)';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      const pctText =
        showCapacity && s.capacityKey ? `${Math.round(fillRatio * 100)}%` : '';

      if (s.sublabel && rh > 34) {
        ctx.fillText(s.label, cx, cy - 8);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.54)';
        ctx.fillText(pctText ? `${s.sublabel} · ${pctText}` : s.sublabel, cx, cy + 7);
      } else {
        ctx.fillText(pctText ? `${s.label} ${pctText}` : s.label, cx, cy);
      }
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
        ctx.strokeStyle = isHovered ? '#FFFFFF' : 'rgba(255, 255, 255, 0.18)';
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
          ? 'rgba(240, 108, 78, 0.95)'
          : 'rgba(255, 255, 255, 0.48)';
      ctx.lineWidth = 1;
      ctx.strokeRect(rx, ry, rw, rh);

      if (b.segments > 1) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.24)';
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

    // Info points (i)
    for (const pt of floorplan.infoPoints) {
      const [sx, sy] = this.worldToScreen(vp, pt.x, pt.y);
      ctx.beginPath();
      ctx.arc(sx, sy, 9, 0, Math.PI * 2);
      ctx.fillStyle = '#000000';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.font = `400 10px ${FONT_MONO}`;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.8)';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('i', sx, sy + 0.5);
    }

    // Doors + External Pressure Reservoir Gauges
    for (const d of floorplan.doors) {
      const [sx, sy] = this.worldToScreen(vp, d.x, d.y);
      const halfSpan = (d.width * 0.5) * (vp.w / (vp.rotated90 ? vp.worldH : vp.worldW));
      const extQ =
        d.id === 'consulat' ? sim.metrics.extPressureConsulat : sim.metrics.extPressurePlaceNeuve;
      const pRatio = Math.min(1, extQ / 120);

      ctx.strokeStyle = '#000000';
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

      ctx.strokeStyle = pRatio > 0.55 ? '#E85A3E' : '#FFFFFF';
      ctx.lineWidth = 2;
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
        const barH = 5;
        const barY = d.side === 'north' ? sy - 10 : sy + 5;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
        ctx.lineWidth = 1;
        ctx.strokeRect(sx - halfSpan + 0.5, barY + 0.5, barW - 1, barH);
        if (pRatio > 0.02) {
          ctx.fillStyle = fillRatioColor(pRatio, 1.35);
          ctx.fillRect(sx - halfSpan + 1, barY + 1, Math.max(2, (barW - 2) * pRatio), barH - 1);
        }
      }

      ctx.font = `500 10.5px ${FONT_MONO}`;
      ctx.fillStyle = '#FFFFFF';
      ctx.textBaseline = 'middle';
      const doorLabel = showCapacity ? `${d.label} [P:${extQ}]` : d.label;
      if (!vp.rotated90) {
        ctx.textAlign = 'center';
        const offsetY = d.side === 'north' ? -20 : 20;
        ctx.fillText(doorLabel, sx, sy + offsetY);
      } else {
        ctx.textAlign = d.side === 'north' ? 'right' : 'left';
        const offsetX = d.side === 'north' ? -10 : 10;
        ctx.fillText(doorLabel, sx + offsetX, sy);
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
   * ZARCUBE-inspired uniform monochrome header for 9:16 mobile Reel
   */
  private drawHeaderVertical(
    ctx: CanvasRenderingContext2D,
    W: number,
    floorplan: Floorplan,
    sample: MacroSample,
  ): void {
    const pad = 48;
    const clock = formatSimClock(sample.t);

    // Top bar border
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = 1;
    ctx.strokeRect(pad + 0.5, 42.5, W - pad * 2 - 1, 186);

    // Header bar inside box (ZARCUBE style title strip)
    ctx.beginPath();
    ctx.moveTo(pad, 84.5);
    ctx.lineTo(W - pad, 84.5);
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.font = `500 16px ${FONT_MONO}`;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText('ESCALADEXPO // TENTE RDC (01)', pad + 18, 69);

    // Inverted clock pill on top-right (high legibility on mobile)
    const clockText = `${clock.dayName}  ${clock.clock}`;
    ctx.font = `500 16px ${FONT_MONO}`;
    const pillW = ctx.measureText(clockText).width + 28;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(W - pad - pillW - 1, 43, pillW, 41);
    ctx.fillStyle = '#000000';
    ctx.textAlign = 'center';
    ctx.fillText(clockText, W - pad - pillW * 0.5 - 1, 69);

    // Left metadata column
    const rowY = 114;
    const lh = 26;
    ctx.textAlign = 'left';
    ctx.font = `400 14px ${FONT_MONO}`;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.48)';
    ctx.fillText('Scénario :', pad + 18, rowY);
    ctx.fillText('Phase    :', pad + 18, rowY + lh);
    ctx.fillText('Entrées  :', pad + 18, rowY + lh * 2);
    ctx.fillText('Stock    :', pad + 18, rowY + lh * 3);

    ctx.fillStyle = '#FFFFFF';
    ctx.fillText(floorplan.presetLabel, pad + 124, rowY);
    ctx.fillText(this.getActiveEventLabel(sample.t), pad + 124, rowY + lh);
    ctx.fillText(
      `${fmtNumber(sample.cumulativeDayEntries)} / jour  (+${sample.inflow.toFixed(1)} / -${sample.outflow.toFixed(1)} p/min)`,
      pad + 124,
      rowY + lh * 2,
    );
    ctx.fillText(
      `${fmtNumber(sample.stock)} pers. présentes`,
      pad + 124,
      rowY + lh * 3,
    );
  }

  private drawHeaderHorizontal(
    ctx: CanvasRenderingContext2D,
    W: number,
    floorplan: Floorplan,
    sample: MacroSample,
  ): void {
    const pad = 44;
    const clock = formatSimClock(sample.t);

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad, 82.5);
    ctx.lineTo(W - pad, 82.5);
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.font = `500 15px ${FONT_MONO}`;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText('ESCALADEXPO // TENTE RDC (01)', pad, 50);

    ctx.font = `400 12px ${FONT_MONO}`;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.56)';
    ctx.fillText(
      `${floorplan.presetLabel}   ·   ${this.getActiveEventLabel(sample.t)}`,
      pad,
      70,
    );

    // Right key-value metadata
    const clockText = `${clock.dayName}  ${clock.clock}`;
    ctx.font = `500 14px ${FONT_MONO}`;
    const pillW = ctx.measureText(clockText).width + 24;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(W - pad - pillW, 34, pillW, 34);
    ctx.fillStyle = '#000000';
    ctx.textAlign = 'center';
    ctx.fillText(clockText, W - pad - pillW * 0.5, 56);
  }

  private drawMetricsBoxHorizontal(
    ctx: CanvasRenderingContext2D,
    rect: Rect,
    sample: MacroSample,
    sim: CrowdSimulation,
  ): void {
    const { x, y, w, h } = rect;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);

    ctx.beginPath();
    ctx.moveTo(x, y + 30.5);
    ctx.lineTo(x + w, y + 30.5);
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.font = `400 12px ${FONT_MONO}`;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText('ÉTAT INSTANTANÉ', x + 12, y + 20);

    const rows: [string, string][] = [
      ['Stock', `${fmtNumber(sample.stock)} pers.`],
      ['Flux net', `+${sample.inflow.toFixed(1)} / -${sample.outflow.toFixed(1)} p/min`],
      ['Entrées jour', `${fmtNumber(sample.cumulativeDayEntries)}`],
      ['Densité max', `${sim.metrics.maxDensity.toFixed(1)} p/m²`],
      ['Pression max', `${sim.metrics.peakPressure.toFixed(2)} P  ·  Fluidité ${sim.metrics.fluidity}%`],
    ];

    rows.forEach(([k, v], i) => {
      const ry = y + 54 + i * 24;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.48)';
      ctx.fillText(`${k}:`, x + 12, ry);
      ctx.fillStyle = '#FFFFFF';
      ctx.fillText(v, x + 130, ry);
    });
  }

  private drawColorbarStrip(
    ctx: CanvasRenderingContext2D,
    rect: Rect,
    heatmapRenderer: HeatmapRenderer,
    metric: HeatmapMetric,
    palette: HeatmapPalette,
  ): void {
    const { x, y, w } = rect;
    ctx.font = `400 12px ${FONT_MONO}`;
    ctx.textAlign = 'left';

    if (metric === 'off') {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.42)';
      ctx.fillText('LAYER HEATMAP : OFF   ·   TRAJECTOIRES PARTICULES (MONOCHROME)', x, y + 22);
      return;
    }

    const info = heatmapRenderer.getRange(metric);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.72)';
    const label = `${info.label}  [${PALETTE_LABELS[palette]}]`;
    ctx.fillText(label, x, y + 12);

    const barX = x;
    const barY = y + 20;
    const barW = w;
    const barH = 10;
    heatmapRenderer.drawColorbar(ctx, barX, barY, barW, barH, palette);

    // Ticks
    ctx.font = `400 11px ${FONT_MONO}`;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.52)';
    info.ticks.forEach((tick, i) => {
      const frac = i / (info.ticks.length - 1);
      const tx = barX + frac * barW;
      ctx.textAlign = i === 0 ? 'left' : i === info.ticks.length - 1 ? 'right' : 'center';
      ctx.fillText(tick, tx, barY + barH + 14);
    });
  }

  private drawTimelineGraph(
    ctx: CanvasRenderingContext2D,
    rect: Rect,
    timeline: EscaladeTimeline,
    sample: MacroSample,
  ): void {
    const { x, y, w, h } = rect;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);

    const headerH = 30;
    ctx.beginPath();
    ctx.moveTo(x, y + headerH + 0.5);
    ctx.lineTo(x + w, y + headerH + 0.5);
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.font = `400 12px ${FONT_MONO}`;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText('CHRONOLOGIE — 3 JOURS (08H00–24H00)', x + 12, y + 20);

    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(255, 255, 255, 0.78)';
    ctx.fillText('── STOCK', x + w - 110, y + 20);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.45)';
    ctx.fillText('-- ENTRÉES', x + w - 12, y + 20);

    const padX = 12;
    const plotX = x + padX;
    const plotW = w - padX * 2;
    const plotTop = y + headerH + 14;
    const plotH = h - headerH - 44;
    const plotBottom = plotTop + plotH;

    // Horizontal grid lines
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.beginPath();
    for (let i = 1; i <= 3; i++) {
      const gy = Math.round(plotTop + (plotH * i) / 4) + 0.5;
      ctx.moveTo(plotX, gy);
      ctx.lineTo(plotX + plotW, gy);
    }
    ctx.stroke();

    // Vertical day separators
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    for (let d = 1; d <= 2; d++) {
      const dx = Math.round(plotX + (d / 3) * plotW) + 0.5;
      ctx.beginPath();
      ctx.moveTo(dx, plotTop);
      ctx.lineTo(dx, plotBottom);
      ctx.stroke();
    }

    // Day axis labels
    ctx.font = `400 12px ${FONT_MONO}`;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.58)';
    for (let d = 0; d < 3; d++) {
      const cx = plotX + ((d + 0.5) / 3) * plotW;
      ctx.textAlign = 'center';
      ctx.fillText(`${DAY_SHORT[d]} · 08h–24h`, cx, plotBottom + 20);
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
    ctx.fillStyle = 'rgba(255, 255, 255, 0.12)';
    ctx.fill();

    // Stock 1px white stroke
    ctx.beginPath();
    for (let t = 0; t < TOTAL_MINUTES; t += step) {
      const s = timeline.samples[t];
      const px = plotX + (t / (TOTAL_MINUTES - 1)) * plotW;
      const py = plotBottom - (s.stock / maxStock) * plotH;
      if (t === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 1.25;
    ctx.stroke();

    // Inflow dashed grey-white curve
    ctx.save();
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    for (let t = 0; t < TOTAL_MINUTES; t += step) {
      const s = timeline.samples[t];
      const px = plotX + (t / (TOTAL_MINUTES - 1)) * plotW;
      const py = plotBottom - (s.inflow / maxInflow) * plotH;
      if (t === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.5)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();

    // Playhead
    const curX = plotX + (sample.t / (TOTAL_MINUTES - 1)) * plotW;
    const curStockY = plotBottom - (sample.stock / maxStock) * plotH;

    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(curX) + 0.5, plotTop);
    ctx.lineTo(Math.round(curX) + 0.5, plotBottom);
    ctx.stroke();

    ctx.fillStyle = '#FFFFFF';
    ctx.beginPath();
    ctx.arc(curX, curStockY, 3.5, 0, Math.PI * 2);
    ctx.fill();
  }

  private drawZoneDistribution(
    ctx: CanvasRenderingContext2D,
    rect: Rect,
    sample: MacroSample,
    sim: CrowdSimulation,
  ): void {
    const { x, y, w } = rect;
    const z = sample.zoneShares;

    ctx.textAlign = 'left';
    ctx.font = `400 12px ${FONT_MONO}`;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.72)';
    ctx.fillText('OCCUPATION PAR ZONE', x, y + 12);

    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(255, 255, 255, 0.62)';
    ctx.fillText(
      `BANCS ${sim.metrics.benchFillPct}%  ·  DENSITÉ ${sim.metrics.maxDensity.toFixed(1)} p/m²  ·  FLUIDITÉ ${sim.metrics.fluidity}%`,
      x + w,
      y + 12,
    );

    const segments = [
      { label: 'BANCS', val: z.benches, col: 'rgba(255,255,255,0.90)' },
      { label: 'STANDS', val: z.traiteur + z.mullers, col: 'rgba(255,255,255,0.62)' },
      { label: 'BAR/PODIUM', val: z.bar + z.podium, col: 'rgba(255,255,255,0.38)' },
      { label: 'E1/E2', val: z.stairs + z.services, col: 'rgba(255,255,255,0.18)' },
    ];

    const barY = y + 24;
    const barH = 12;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
    ctx.strokeRect(x + 0.5, barY + 0.5, w - 1, barH - 1);

    let curX = x + 1;
    const innerW = w - 2;
    for (const seg of segments) {
      const segW = Math.max(2, seg.val * innerW);
      ctx.fillStyle = seg.col;
      ctx.fillRect(curX, barY + 1, Math.max(1, segW - 2), barH - 2);
      curX += segW;
    }

    const colW = w / segments.length;
    ctx.textAlign = 'left';
    segments.forEach((seg, idx) => {
      const lx = x + idx * colW;
      const ly = barY + 32;
      ctx.fillStyle = seg.col;
      ctx.fillRect(lx, ly - 9, 8, 8);
      ctx.font = `400 12px ${FONT_MONO}`;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.78)';
      ctx.fillText(`${seg.label} ${Math.round(seg.val * 100)}%`, lx + 14, ly);
    });
  }
}
