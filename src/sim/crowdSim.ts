import { MacroSample, ZoneKey } from '../data/escaladeModel';
import { DestinationId, Floorplan, Point2D, getBenchSeatPoints } from './floorplan';
import { ALL_DESTINATIONS, DEST_INDEX, FlowFieldSet, sampleFlowVector } from './flowField';

export const MAX_AGENTS = 6000;

/**
 * Activity channel:
 * 0 = transit / stairs / services
 * 1 = food / benches
 * 2 = bar / podium
 */
export type ActivityChannel = 0 | 1 | 2;

export interface SimParams {
  exaggeration: number;
  /** Visual seconds spent queuing/ordering at Traiteur, Müller's, Bar */
  standWaitSec: number;
  /** Visual seconds spent seated at benches */
  seatDurationSec: number;
  /** Boids alignment + Helbing separation strength (0..1.5) */
  flockingStrength: number;
  /** Current macro clock multiplier (e.g. 180 = slow, 8640 = 20s full 48h, 17280 = 10s) */
  speedMultiplier: number;
}

export const DEFAULT_SIM_PARAMS: SimParams = {
  exaggeration: 1.35,
  standWaitSec: 3.2,
  seatDurationSec: 5.5,
  flockingStrength: 0.8,
  speedMultiplier: 8640,
};

export interface SimMetrics {
  activeAgents: number;
  seatedAgents: number;
  maxDensity: number;
  peakPressure: number;
  fluidity: number; // 0..100
}

export class CrowdSimulation {
  readonly x = new Float32Array(MAX_AGENTS);
  readonly y = new Float32Array(MAX_AGENTS);
  readonly prevX = new Float32Array(MAX_AGENTS);
  readonly prevY = new Float32Array(MAX_AGENTS);
  readonly vx = new Float32Array(MAX_AGENTS);
  readonly vy = new Float32Array(MAX_AGENTS);
  readonly speedScale = new Float32Array(MAX_AGENTS);
  readonly speedRatio = new Float32Array(MAX_AGENTS);
  readonly dwellTimer = new Float32Array(MAX_AGENTS);
  readonly phase = new Float32Array(MAX_AGENTS);
  readonly anchorX = new Float32Array(MAX_AGENTS);
  readonly anchorY = new Float32Array(MAX_AGENTS);
  readonly destIdx = new Uint8Array(MAX_AGENTS);
  readonly state = new Uint8Array(MAX_AGENTS); // 0=inactive, 1=walking, 2=stopped/dwelling
  readonly activity = new Uint8Array(MAX_AGENTS); // 0, 1, 2
  readonly hasAnchor = new Uint8Array(MAX_AGENTS);

  // Coarse 1m grid for density, spatial hashing, and Helbing crowd pressure
  readonly densCols: number;
  readonly densRows: number;
  readonly density: Float32Array;
  readonly densitySmooth: Float32Array;
  readonly pressureSmooth: Float32Array;

  private readonly sumVx: Float32Array;
  private readonly sumVy: Float32Array;
  private readonly sumV2: Float32Array;
  private readonly collisionImpulse: Float32Array;

  private readonly cellHead: Int32Array;
  private readonly agentNext: Int32Array;

  private floorplan: Floorplan;
  private fields: FlowFieldSet;
  private seatPoints: Point2D[] = [];
  private rngState = 16022025;
  private activeCount = 0;
  private simClockSec = 0;

  metrics: SimMetrics = {
    activeAgents: 0,
    seatedAgents: 0,
    maxDensity: 0,
    peakPressure: 0,
    fluidity: 100,
  };

  constructor(floorplan: Floorplan, fields: FlowFieldSet) {
    this.floorplan = floorplan;
    this.fields = fields;
    this.densCols = Math.ceil(floorplan.width);
    this.densRows = Math.ceil(floorplan.height);
    const cellCount = this.densCols * this.densRows;

    this.density = new Float32Array(cellCount);
    this.densitySmooth = new Float32Array(cellCount);
    this.pressureSmooth = new Float32Array(cellCount);
    this.sumVx = new Float32Array(cellCount);
    this.sumVy = new Float32Array(cellCount);
    this.sumV2 = new Float32Array(cellCount);
    this.collisionImpulse = new Float32Array(cellCount);

    this.cellHead = new Int32Array(cellCount);
    this.agentNext = new Int32Array(MAX_AGENTS);
    this.seatPoints = getBenchSeatPoints(floorplan);
  }

  setFloorplan(floorplan: Floorplan, fields: FlowFieldSet): void {
    this.floorplan = floorplan;
    this.fields = fields;
    this.seatPoints = getBenchSeatPoints(floorplan);

    for (let i = 0; i < MAX_AGENTS; i++) {
      if (this.state[i] === 0) continue;
      if (this.isBlocked(this.x[i], this.y[i])) {
        this.nudgeOutOfObstacle(i);
      }
      if (this.state[i] === 2 && this.destIdx[i] === DEST_INDEX.benches) {
        this.state[i] = 1;
        this.assignAnchor(i, 'benches');
      }
    }
  }

  clearHeatmaps(): void {
    this.densitySmooth.fill(0);
    this.pressureSmooth.fill(0);
  }

  private rand(): number {
    let s = this.rngState;
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    this.rngState = s >>> 0;
    return this.rngState / 4294967296;
  }

  private isBlocked(wx: number, wy: number): boolean {
    const { cols, rows, cellSize, blocked } = this.fields;
    const c = Math.floor(wx / cellSize);
    const r = Math.floor(wy / cellSize);
    if (c < 0 || c >= cols || r < 0 || r >= rows) return true;
    return blocked[r * cols + c] === 1;
  }

  private nudgeOutOfObstacle(i: number): void {
    const cx = this.x[i];
    const cy = this.y[i];
    for (let radius = 0.6; radius <= 4.0; radius += 0.6) {
      for (let a = 0; a < 8; a++) {
        const ang = (a / 8) * Math.PI * 2;
        const nx = cx + Math.cos(ang) * radius;
        const ny = cy + Math.sin(ang) * radius;
        if (!this.isBlocked(nx, ny)) {
          this.x[i] = nx;
          this.y[i] = ny;
          this.prevX[i] = nx;
          this.prevY[i] = ny;
          return;
        }
      }
    }
  }

  private assignAnchor(i: number, dest: DestinationId): void {
    if (dest === 'benches' && this.seatPoints.length > 0) {
      const pt = this.seatPoints[Math.floor(this.rand() * this.seatPoints.length)];
      this.anchorX[i] = pt.x;
      this.anchorY[i] = pt.y;
      this.hasAnchor[i] = 1;
      return;
    }
    if (
      dest === 'traiteur' ||
      dest === 'mullers' ||
      dest === 'bar' ||
      dest === 'podium' ||
      dest === 'services'
    ) {
      const rects = this.floorplan.targets[dest];
      const rect = rects[Math.floor(this.rand() * rects.length)];
      this.anchorX[i] = rect.x + 0.25 + this.rand() * Math.max(0.2, rect.w - 0.5);
      this.anchorY[i] = rect.y + 0.25 + this.rand() * Math.max(0.2, rect.h - 0.5);
      this.hasAnchor[i] = 1;
      return;
    }
    this.hasAnchor[i] = 0;
  }

  private pickWeightedZone(sample: MacroSample): ZoneKey {
    const r = this.rand();
    const s = sample.zoneShares;
    let acc = s.stairs;
    if (r < acc) return 'stairs';
    acc += s.traiteur;
    if (r < acc) return 'traiteur';
    acc += s.mullers;
    if (r < acc) return 'mullers';
    acc += s.benches;
    if (r < acc) return 'benches';
    acc += s.bar;
    if (r < acc) return 'bar';
    acc += s.podium;
    if (r < acc) return 'podium';
    return 'services';
  }

  private zoneToDestination(zone: ZoneKey): { dest: DestinationId; activity: ActivityChannel } {
    switch (zone) {
      case 'stairs':
        return { dest: this.rand() < 0.52 ? 'e2' : 'e1', activity: 0 };
      case 'traiteur':
        return { dest: 'traiteur', activity: 1 };
      case 'mullers':
        return { dest: 'mullers', activity: 1 };
      case 'benches':
        return { dest: 'benches', activity: 1 };
      case 'bar':
        return { dest: 'bar', activity: 2 };
      case 'podium':
        return { dest: 'podium', activity: 2 };
      case 'services':
        return { dest: 'services', activity: 0 };
    }
  }

  private spawnAgentAtEntry(i: number, sample: MacroSample): void {
    const fromStairs = this.rand() < 0.22;
    let sx = 25.8;
    let sy = 1.0;

    if (fromStairs) {
      const useE2 = this.rand() < 0.52;
      sx = 46.2 + this.rand() * 6.5;
      sy = useE2 ? 8.4 + this.rand() * 1.4 : 38.2 + this.rand() * 1.4;
    } else {
      const cRatio = sample.inflow > 0.01 ? sample.inflowConsulat / sample.inflow : 0.55;
      const useConsulat = this.rand() < cRatio;
      const door = useConsulat ? this.floorplan.doors[0] : this.floorplan.doors[1];
      sx = door.x + (this.rand() - 0.5) * (door.width - 0.8);
      sy = door.side === 'north' ? 0.8 + this.rand() * 0.8 : this.floorplan.height - 1.6 + this.rand() * 0.8;
    }

    const zone = this.pickWeightedZone(sample);
    const { dest, activity } = this.zoneToDestination(zone);

    this.x[i] = sx;
    this.y[i] = sy;
    this.prevX[i] = sx;
    this.prevY[i] = sy;
    this.vx[i] = 0;
    this.vy[i] = 0;
    this.destIdx[i] = DEST_INDEX[dest];
    this.activity[i] = activity;
    this.state[i] = 1;
    this.speedScale[i] = 0.82 + this.rand() * 0.38;
    this.speedRatio[i] = 1;
    this.phase[i] = this.rand() * Math.PI * 2;
    this.assignAnchor(i, dest);
  }

  scrubTo(sample: MacroSample, params: SimParams = DEFAULT_SIM_PARAMS): void {
    const targetCount = Math.min(MAX_AGENTS, Math.round(sample.stock * 1.85 * params.exaggeration));
    this.state.fill(0);
    this.clearHeatmaps();
    this.activeCount = targetCount;

    for (let i = 0; i < targetCount; i++) {
      const zone = this.pickWeightedZone(sample);
      const { dest, activity } = this.zoneToDestination(zone);
      this.assignAnchor(i, dest);

      let px = 24;
      let py = 24;
      let isStopped = false;

      if (this.rand() < 0.48 && this.hasAnchor[i] === 1) {
        px = this.anchorX[i];
        py = this.anchorY[i];
        isStopped = true;
      } else {
        for (let tries = 0; tries < 12; tries++) {
          const tx = 1.5 + this.rand() * (this.floorplan.width - 3);
          const ty = 1.5 + this.rand() * (this.floorplan.height - 3);
          if (!this.isBlocked(tx, ty)) {
            px = tx;
            py = ty;
            break;
          }
        }
      }

      if (this.isBlocked(px, py)) {
        px = 23.0 + (this.rand() - 0.5) * 3.5;
        py = 6.0 + this.rand() * 34.0;
        isStopped = false;
      }

      this.x[i] = px;
      this.y[i] = py;
      this.prevX[i] = px;
      this.prevY[i] = py;
      this.vx[i] = 0;
      this.vy[i] = 0;
      this.destIdx[i] = DEST_INDEX[dest];
      this.activity[i] = activity;
      this.state[i] = isStopped ? 2 : 1;
      const baseDwell = dest === 'benches' ? params.seatDurationSec : params.standWaitSec;
      this.dwellTimer[i] = isStopped ? baseDwell * (0.2 + this.rand() * 0.9) : 0;
      this.speedScale[i] = 0.82 + this.rand() * 0.38;
      this.speedRatio[i] = isStopped ? 0 : 1;
      this.phase[i] = this.rand() * Math.PI * 2;
    }
  }

  private sendAgentToExit(i: number): void {
    const leaveRoll = this.rand();
    if (leaveRoll < 0.44) {
      this.destIdx[i] = DEST_INDEX.consulat;
    } else if (leaveRoll < 0.80) {
      this.destIdx[i] = DEST_INDEX.place_neuve;
    } else {
      this.destIdx[i] = leaveRoll < 0.90 ? DEST_INDEX.e2 : DEST_INDEX.e1;
    }
    this.activity[i] = 0;
    this.hasAnchor[i] = 0;
    this.state[i] = 1;
  }

  private transitionAgent(i: number, sample: MacroSample, shouldDrain: boolean): void {
    if (shouldDrain && this.rand() < 0.65) {
      this.sendAgentToExit(i);
      return;
    }

    const currentDest = ALL_DESTINATIONS[this.destIdx[i]];
    const r = this.rand();

    if (currentDest === 'traiteur' || currentDest === 'mullers') {
      if (r < 0.74 && this.seatPoints.length > 0) {
        this.destIdx[i] = DEST_INDEX.benches;
        this.activity[i] = 1;
        this.assignAnchor(i, 'benches');
        this.state[i] = 1;
        return;
      }
    }

    if (currentDest === 'benches' && r < 0.35 + sample.zoneShares.bar * 0.55) {
      const nextDest: DestinationId = r < 0.24 ? 'podium' : 'bar';
      this.destIdx[i] = DEST_INDEX[nextDest];
      this.activity[i] = 2;
      this.assignAnchor(i, nextDest);
      this.state[i] = 1;
      return;
    }

    if (currentDest === 'bar' && r < 0.28) {
      this.destIdx[i] = DEST_INDEX.podium;
      this.activity[i] = 2;
      this.assignAnchor(i, 'podium');
      this.state[i] = 1;
      return;
    }

    this.sendAgentToExit(i);
  }

  /**
   * Advances the crowd physics with adaptive sub-stepping so even ultra-fast 10s/20s
   * timelapses maintain a continuous, dense, non-resetting flow across the tent.
   */
  step(dt: number, sample: MacroSample, params: SimParams = DEFAULT_SIM_PARAMS): void {
    const frameDt = Math.min(0.05, Math.max(0.004, dt));

    // Gentle logarithmic transport acceleration with macro clock speed:
    // ×180 -> 1.0x | 60s -> 1.8x | 30s -> 2.2x | 20s -> 2.5x | 10s -> 3.0x
    const speedRatioLog = Math.log2(Math.max(1, params.speedMultiplier / 180));
    const transportScale = 1 + speedRatioLog * 0.32;
    const subSteps = transportScale > 2.2 ? 3 : transportScale > 1.45 ? 2 : 1;
    const subDt = (frameDt * transportScale) / subSteps;

    // Record start-of-frame positions so WebGL trail segments span the visual frame cleanly
    for (let i = 0; i < MAX_AGENTS; i++) {
      if (this.state[i] !== 0) {
        this.prevX[i] = this.x[i];
        this.prevY[i] = this.y[i];
      }
    }

    for (let s = 0; s < subSteps; s++) {
      this.stepPhysics(subDt, sample, params, transportScale);
    }
  }

  private stepPhysics(
    dt: number,
    sample: MacroSample,
    params: SimParams,
    transportScale: number,
  ): void {
    this.simClockSec += dt;

    const dCols = this.densCols;
    const dRows = this.densRows;
    const dens = this.density;
    const cellHead = this.cellHead;
    const agentNext = this.agentNext;

    // 1. Rebuild O(N) spatial hash & density grid
    dens.fill(0);
    cellHead.fill(-1);
    this.sumVx.fill(0);
    this.sumVy.fill(0);
    this.sumV2.fill(0);
    this.collisionImpulse.fill(0);

    let active = 0;
    let seated = 0;
    for (let i = 0; i < MAX_AGENTS; i++) {
      const st = this.state[i];
      if (st === 0) continue;
      active++;
      if (st === 2) seated++;
      const gx = Math.max(0, Math.min(dCols - 1, Math.floor(this.x[i])));
      const gy = Math.max(0, Math.min(dRows - 1, Math.floor(this.y[i])));
      const cell = gy * dCols + gx;
      dens[cell] += 1;
      agentNext[i] = cellHead[cell];
      cellHead[cell] = i;

      const vxi = this.vx[i];
      const vyi = this.vy[i];
      this.sumVx[cell] += vxi;
      this.sumVy[cell] += vyi;
      this.sumV2[cell] += vxi * vxi + vyi * vyi;
    }

    // 2. Continuous inflow / natural outflow (never abruptly deletes walking agents mid-room!)
    const targetCount = Math.min(MAX_AGENTS, Math.round(sample.stock * 1.85 * params.exaggeration));
    const shouldDrain = active > targetCount * 1.12 + 30;

    if (active < targetCount) {
      const deficit = targetCount - active;
      const spawnCap = Math.max(6, Math.ceil(deficit * 0.14));
      let spawned = 0;
      for (let i = 0; i < MAX_AGENTS && spawned < spawnCap && active < targetCount; i++) {
        if (this.state[i] === 0) {
          this.spawnAgentAtEntry(i, sample);
          spawned++;
          active++;
        }
      }
    } else if (shouldDrain) {
      // Gently ask a small fraction of excess stopped agents to stand up and walk out
      const excess = active - targetCount;
      const nudgeCap = Math.max(1, Math.ceil(excess * 0.012));
      let nudged = 0;
      for (let i = 0; i < MAX_AGENTS && nudged < nudgeCap; i++) {
        if (this.state[i] === 2 && this.rand() < 0.04) {
          this.sendAgentToExit(i);
          nudged++;
        }
      }
    }

    // 3. Step all agents
    const baseWalkSpeed = 4.6 * (0.78 + 0.22 * params.exaggeration);
    const flockW = params.flockingStrength;
    const sepRadius = 1.15;
    const sepRadiusSq = sepRadius * sepRadius;
    const alignRadiusSq = 2.25 * 2.25;

    let speedRatioSum = 0;
    let walkingCount = 0;

    for (let i = 0; i < MAX_AGENTS; i++) {
      const st = this.state[i];
      if (st === 0) continue;

      const x0 = this.x[i];
      const y0 = this.y[i];

      if (st === 2) {
        // Truly stopped at bench / stand / bar / podium!
        // Keep dwellTimer in visual-time (normalized by transportScale so user sliders stay intuitive)
        this.dwellTimer[i] -= dt / Math.max(1, transportScale * 0.65);
        this.vx[i] = 0;
        this.vy[i] = 0;
        this.speedRatio[i] = 0;

        const dest = ALL_DESTINATIONS[this.destIdx[i]];
        if (dest === 'traiteur' || dest === 'mullers') {
          // Slow, subtle step forward in queue line (clearly waiting, not flying)
          const stepPulse = Math.sin(this.simClockSec * 1.5 + this.phase[i]);
          if (stepPulse > 0.85) {
            const nx = x0 + 0.12 * dt;
            if (!this.isBlocked(nx, y0)) this.x[i] = nx;
          }
        }

        if (this.dwellTimer[i] <= 0) {
          this.transitionAgent(i, sample, shouldDrain);
        }
        continue;
      }

      // Walking state
      const dest = ALL_DESTINATIONS[this.destIdx[i]];
      let dirX = 0;
      let dirY = 0;
      let distToTarget = 10;

      const [fx, fy, fd] = sampleFlowVector(this.fields, dest, x0, y0);
      if (this.hasAnchor[i] === 1) {
        const dx = this.anchorX[i] - x0;
        const dy = this.anchorY[i] - y0;
        const dAnchor = Math.hypot(dx, dy);

        if (dest === 'benches') {
          // Follow flow field into the bench zone, then glide along aisles toward seat
          if (dAnchor < 1.8) {
            dirX = dx / Math.max(0.01, dAnchor);
            dirY = dy / Math.max(0.01, dAnchor);
            distToTarget = dAnchor;
          } else if (fd < 0.9) {
            // Inside bench zone: steer along aisle toward seat, and sit if close to any bench edge
            dirX = dx / Math.max(0.01, dAnchor);
            dirY = dy / Math.max(0.01, dAnchor);
            distToTarget = dAnchor < 2.6 ? 0.5 : dAnchor;
          } else {
            dirX = fx;
            dirY = fy;
            distToTarget = fd;
          }
        } else {
          // Stands (Traiteur / Müller's / Bar / Podium / Services)
          if (dAnchor < 2.8) {
            dirX = dx / Math.max(0.01, dAnchor);
            dirY = dy / Math.max(0.01, dAnchor);
            distToTarget = dAnchor;
          } else {
            dirX = fx;
            dirY = fy;
            distToTarget = fd < 0.6 ? 0.5 : dAnchor;
          }
        }
      } else {
        dirX = fx;
        dirY = fy;
        distToTarget = fd;
      }

      const gx = Math.max(0, Math.min(dCols - 1, Math.floor(x0)));
      const gy = Math.max(0, Math.min(dRows - 1, Math.floor(y0)));
      const cell = gy * dCols + gx;

      let sepX = 0;
      let sepY = 0;
      let alignX = 0;
      let alignY = 0;
      let alignCount = 0;
      let localCollision = 0;

      if (flockW > 0.01) {
        const vxi = this.vx[i];
        const vyi = this.vy[i];
        let checked = 0;

        for (let oy = -1; oy <= 1 && checked < 14; oy++) {
          const ny = gy + oy;
          if (ny < 0 || ny >= dRows) continue;
          const rowOff = ny * dCols;
          for (let ox = -1; ox <= 1 && checked < 14; ox++) {
            const nx = gx + ox;
            if (nx < 0 || nx >= dCols) continue;
            let j = cellHead[rowOff + nx];
            while (j !== -1 && checked < 14) {
              if (j !== i) {
                const rx = x0 - this.x[j];
                const ry = y0 - this.y[j];
                const d2 = rx * rx + ry * ry;
                if (d2 > 1e-5 && d2 < alignRadiusSq) {
                  checked++;
                  const vxj = this.vx[j];
                  const vyj = this.vy[j];
                  const dot = vxi * vxj + vyi * vyj;

                  if (d2 < sepRadiusSq) {
                    const d = Math.sqrt(d2);
                    const push = (1 - d / sepRadius) / d;
                    sepX += rx * push;
                    sepY += ry * push;

                    if (dot < 0.2) {
                      sepX += -ry * push * 0.28;
                      sepY += rx * push * 0.28;
                      const relSpeed = Math.hypot(vxi - vxj, vyi - vyj);
                      localCollision += (1 - d / sepRadius) * (0.5 + relSpeed * 0.25);
                    }
                  } else if (dot > 0.35 && this.state[j] === 1) {
                    alignX += vxj;
                    alignY += vyj;
                    alignCount++;
                  }
                }
              }
              j = agentNext[j];
            }
          }
        }
      }

      if (localCollision > 0) {
        this.collisionImpulse[cell] += localCollision;
      }

      let steerX = dirX;
      let steerY = dirY;

      if (alignCount > 0) {
        const aLen = Math.hypot(alignX, alignY);
        if (aLen > 1e-4) {
          const wAlign = 0.28 * flockW;
          steerX = steerX * (1 - wAlign) + (alignX / aLen) * wAlign;
          steerY = steerY * (1 - wAlign) + (alignY / aLen) * wAlign;
        }
      }

      const curvePhase = this.phase[i] + this.simClockSec * 0.85;
      const sway = Math.sin(curvePhase) * 0.14 * flockW;
      steerX += -dirY * sway + sepX * 0.56 * flockW;
      steerY += dirX * sway + sepY * 0.56 * flockW;

      const sLen = Math.hypot(steerX, steerY);
      if (sLen > 1e-4) {
        steerX /= sLen;
        steerY /= sLen;
      }

      // Weidmann congestion braking
      const localCount = dens[cell];
      const rho = localCount / Math.max(0.8, 1.35 * params.exaggeration);
      const congestionFactor = Math.max(0.20, 1 / (1 + 0.14 * Math.pow(rho, 1.35)));

      const desiredSpeed = baseWalkSpeed * this.speedScale[i] * congestionFactor;
      const tvx = steerX * desiredSpeed;
      const tvy = steerY * desiredSpeed;

      const blend = Math.min(1, dt * 5.2);
      const nvx = this.vx[i] + (tvx - this.vx[i]) * blend;
      const nvy = this.vy[i] + (tvy - this.vy[i]) * blend;
      this.vx[i] = nvx;
      this.vy[i] = nvy;

      const nx = x0 + nvx * dt;
      const ny = y0 + nvy * dt;

      if (!this.isBlocked(nx, ny)) {
        this.x[i] = nx;
        this.y[i] = ny;
      } else if (!this.isBlocked(nx, y0)) {
        this.x[i] = nx;
        this.vy[i] *= -0.25;
      } else if (!this.isBlocked(x0, ny)) {
        this.y[i] = ny;
        this.vx[i] *= -0.25;
      } else {
        this.vx[i] *= -0.4;
        this.vy[i] *= -0.4;
      }

      this.speedRatio[i] = congestionFactor;
      speedRatioSum += congestionFactor;
      walkingCount++;

      // Arrival check
      const arriveDist = this.hasAnchor[i] === 1 ? 0.85 : 1.15;
      if (distToTarget < arriveDist) {
        if (dest === 'consulat' || dest === 'place_neuve' || dest === 'e1' || dest === 'e2') {
          if (active <= targetCount) {
            this.spawnAgentAtEntry(i, sample);
          } else {
            this.state[i] = 0;
            active--;
          }
        } else {
          // Stop cleanly at seat / stand / bar / podium
          this.state[i] = 2;
          this.vx[i] = 0;
          this.vy[i] = 0;
          this.speedRatio[i] = 0;
          const baseDwell = dest === 'benches' ? params.seatDurationSec : params.standWaitSec;
          this.dwellTimer[i] = Math.max(0.4, baseDwell * (0.6 + this.rand() * 0.8));
        }
      }
    }

    // 4. Update smoothed density & Helbing crowd pressure heatmaps
    const smoothAlpha = Math.min(1, dt * 2.2);
    const scaleNorm = Math.max(0.8, 1.35 * params.exaggeration);
    let maxRawDens = 0;
    let peakPressure = 0;

    for (let k = 0; k < dens.length; k++) {
      const count = dens[k];
      const rho = count / scaleNorm;
      if (count > maxRawDens) maxRawDens = count;

      let pressure = 0;
      if (count >= 2) {
        const meanVx = this.sumVx[k] / count;
        const meanVy = this.sumVy[k] / count;
        const meanV2 = this.sumV2[k] / count;
        const velVar = Math.max(0, meanV2 - (meanVx * meanVx + meanVy * meanVy));
        pressure = rho * velVar * 0.12 + this.collisionImpulse[k] * 0.35;
      } else if (this.collisionImpulse[k] > 0) {
        pressure = this.collisionImpulse[k] * 0.35;
      }

      this.densitySmooth[k] += (rho - this.densitySmooth[k]) * smoothAlpha;
      this.pressureSmooth[k] += (pressure - this.pressureSmooth[k]) * smoothAlpha;
      if (this.pressureSmooth[k] > peakPressure) peakPressure = this.pressureSmooth[k];
    }

    this.activeCount = active;
    this.metrics.activeAgents = active;
    this.metrics.seatedAgents = seated;
    this.metrics.maxDensity = maxRawDens / scaleNorm;
    this.metrics.peakPressure = peakPressure;
    this.metrics.fluidity = walkingCount > 0 ? Math.round((speedRatioSum / walkingCount) * 100) : 100;
  }

  getActiveCount(): number {
    return this.activeCount;
  }
}
