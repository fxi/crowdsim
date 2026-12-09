import { MacroSample, ZoneKey } from '../data/escaladeModel';
import {
  BenchSeatPoint,
  DestinationId,
  Floorplan,
  STAND_CAPACITIES,
  StandCapacityKey,
} from './floorplan';
import {
  ALL_DESTINATIONS,
  DEST_INDEX,
  FlowFieldSet,
  getAccessibleBenchSeatPoints,
  hasLineOfSight,
  sampleBenchFlowVector,
  sampleFlowVector,
} from './flowField';

export const MAX_AGENTS = 14000;

export type ActivityChannel = 0 | 1 | 2;

const STAND_KEYS: StandCapacityKey[] = ['traiteur', 'mullers', 'bar', 'podium', 'services'];
const STAND_KEY_TO_IDX: Record<StandCapacityKey, number> = {
  traiteur: 0,
  mullers: 1,
  bar: 2,
  podium: 3,
  services: 4,
};

export interface SimParams {
  exaggeration: number;
  /** Simulated minutes spent waiting/ordering at stands (0..20 min) */
  standWaitMin: number;
  /** Simulated minutes spent seated at benches (5..30 min) */
  seatDurationMin: number;
  /** Boids alignment + Helbing separation strength (0..1.5) */
  flockingStrength: number;
  /** Current macro clock multiplier */
  speedMultiplier: number;
  /** Global multiplier on bench & stand capacities (0.5..2.0) */
  capacityScale: number;
  /** Hydraulic door conductance (0.3..1.8; lower = higher entrance resistance) */
  doorConductance: number;
}

export const DEFAULT_SIM_PARAMS: SimParams = {
  exaggeration: 1.35,
  standWaitMin: 6,
  seatDurationMin: 14,
  flockingStrength: 0.8,
  speedMultiplier: 8640,
  capacityScale: 1.0,
  doorConductance: 1.0,
};

export interface SimMetrics {
  activeAgents: number;
  seatedAgents: number;
  maxDensity: number;
  peakPressure: number;
  fluidity: number; // 0..100
  /** Global percentage of active bench capacity currently occupied (0..100) */
  benchFillPct: number;
  benchOccupied: number;
  benchCapacity: number;
  /** External pressurized reservoir counts waiting outside each entrance */
  extPressureConsulat: number;
  extPressurePlaceNeuve: number;
  /** Agents currently unable to find a free seat/stand slot (capacity spillover) */
  spilloverCount: number;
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
  readonly state = new Uint8Array(MAX_AGENTS); // 0=inactive, 1=walking, 2=stopped/dwelling, 3=queued at saturated stand
  readonly activity = new Uint8Array(MAX_AGENTS); // 0, 1, 2
  readonly hasAnchor = new Uint8Array(MAX_AGENTS);

  // Finite-capacity mini-reservoir reservations per agent
  private readonly claimedBench = new Int16Array(MAX_AGENTS);
  private readonly claimedStand = new Int8Array(MAX_AGENTS);
  private readonly queuedStand = new Int8Array(MAX_AGENTS);
  private readonly stuckTimer = new Float32Array(MAX_AGENTS);
  private readonly lastTargetDist = new Float32Array(MAX_AGENTS);

  // Separate en-route reservations vs actually-seated/waiting occupancy
  private benchReserved: Int16Array;
  private benchSeated: Int16Array;
  private benchFillRatios: Float32Array;
  private readonly standReserved = new Int16Array(STAND_KEYS.length);
  private readonly standWaiting = new Int16Array(STAND_KEYS.length);
  private readonly standQueued = new Int16Array(STAND_KEYS.length);
  private readonly standFillRatios = new Float32Array(STAND_KEYS.length);

  // External pressurized reservoirs (Consulat & Place Neuve) + fractional admission carries
  private extQueueConsulat = 0;
  private extQueuePlaceNeuve = 0;
  private consulatCarry = 0;
  private placeNeuveCarry = 0;
  private stairCarry = 0;

  // Cumulative portal entry counters (diagnostics / tests)
  private doorEntriesConsulat = 0;
  private doorEntriesPlaceNeuve = 0;
  private stairEntries = 0;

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
  private seatPoints: BenchSeatPoint[] = [];
  private seatsByBench: BenchSeatPoint[][] = [];
  private rngState = 16022025;
  private activeCount = 0;
  private simClockSec = 0;
  private spilloverAccum = 0;

  metrics: SimMetrics = {
    activeAgents: 0,
    seatedAgents: 0,
    maxDensity: 0,
    peakPressure: 0,
    fluidity: 100,
    benchFillPct: 0,
    benchOccupied: 0,
    benchCapacity: 0,
    extPressureConsulat: 0,
    extPressurePlaceNeuve: 0,
    spilloverCount: 0,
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

    this.claimedBench.fill(-1);
    this.claimedStand.fill(-1);
    this.queuedStand.fill(-1);
    this.lastTargetDist.fill(1e9);
    this.benchReserved = new Int16Array(floorplan.benches.length);
    this.benchSeated = new Int16Array(floorplan.benches.length);
    this.benchFillRatios = new Float32Array(floorplan.benches.length);

    this.rebuildSeatIndex();
  }

  private rebuildSeatIndex(): void {
    this.seatPoints = getAccessibleBenchSeatPoints(this.floorplan, this.fields);
    this.seatsByBench = Array.from({ length: this.floorplan.benches.length }, () => []);
    for (const pt of this.seatPoints) {
      this.seatsByBench[pt.benchIndex].push(pt);
    }
  }

  getBenchFillRatios(): Float32Array {
    return this.benchFillRatios;
  }

  getStandFillRatio(key: StandCapacityKey): number {
    return this.standFillRatios[STAND_KEY_TO_IDX[key]];
  }

  getBenchReservedCounts(): Int16Array {
    return this.benchReserved;
  }

  getBenchSeatedCounts(): Int16Array {
    return this.benchSeated;
  }

  getStandWaitingCounts(): Int16Array {
    return this.standWaiting;
  }

  getStandQueuedCounts(): Int16Array {
    return this.standQueued;
  }

  getClaimedBench(agentIndex: number): number {
    return this.claimedBench[agentIndex];
  }

  getPortalEntryCounts(): { consulat: number; placeNeuve: number; stairs: number } {
    return {
      consulat: this.doorEntriesConsulat,
      placeNeuve: this.doorEntriesPlaceNeuve,
      stairs: this.stairEntries,
    };
  }

  setFloorplan(
    floorplan: Floorplan,
    fields: FlowFieldSet,
    params: SimParams = DEFAULT_SIM_PARAMS,
  ): void {
    const oldBenches = this.floorplan.benches;
    this.floorplan = floorplan;
    this.fields = fields;

    const newIndexById = new Map<string, number>();
    for (let b = 0; b < floorplan.benches.length; b++) {
      if (floorplan.benches[b].active) {
        newIndexById.set(floorplan.benches[b].id, b);
      }
    }

    this.benchReserved = new Int16Array(floorplan.benches.length);
    this.benchSeated = new Int16Array(floorplan.benches.length);
    this.benchFillRatios = new Float32Array(floorplan.benches.length);
    this.rebuildSeatIndex();

    const displaced: number[] = [];

    // Pass 1: preserve existing reservations on benches that remain active (seated first, then walking)
    for (let pass = 0; pass < 2; pass++) {
      const targetState = pass === 0 ? 2 : 1;
      for (let i = 0; i < MAX_AGENTS; i++) {
        if (this.state[i] === 0) {
          if (pass === 0) this.claimedBench[i] = -1;
          continue;
        }
        if (pass === 0 && this.isBlocked(this.x[i], this.y[i])) {
          this.nudgeOutOfObstacle(i);
        }
        if (this.state[i] !== targetState) continue;

        const oldBenchIdx = this.claimedBench[i];
        if (this.destIdx[i] !== DEST_INDEX.benches && oldBenchIdx < 0) continue;

        const oldId = oldBenchIdx >= 0 ? oldBenches[oldBenchIdx]?.id : undefined;
        const newBenchIdx = oldId !== undefined ? newIndexById.get(oldId) : undefined;

        if (
          newBenchIdx !== undefined &&
          this.seatsByBench[newBenchIdx].length > 0 &&
          this.benchReserved[newBenchIdx] < this.agentBenchCap(newBenchIdx, params)
        ) {
          this.claimedBench[i] = newBenchIdx;
          this.benchReserved[newBenchIdx]++;
          if (this.isBlocked(this.anchorX[i], this.anchorY[i])) {
            const seat = this.findNearestSeat(newBenchIdx, this.x[i], this.y[i], false);
            if (seat) {
              this.anchorX[i] = seat.x;
              this.anchorY[i] = seat.y;
            }
          }
          if (this.state[i] === 2) {
            this.benchSeated[newBenchIdx]++;
          } else {
            this.stuckTimer[i] = 0;
            this.lastTargetDist[i] = 1e9;
          }
        } else {
          this.claimedBench[i] = -1;
          displaced.push(i);
        }
      }
    }

    // Pass 2: reassign displaced agents into remaining capacity or redirect if no seats remain
    for (let k = 0; k < displaced.length; k++) {
      const i = displaced[k];
      this.state[i] = 1;
      this.stuckTimer[i] = 0;
      this.lastTargetDist[i] = 1e9;
      const ok = this.assignAnchor(i, 'benches', params);
      if (!ok) {
        this.redirectFromFullBenches(i, params);
      }
    }

    this.refreshOccupancyMetrics(params);
  }

  private findNearestSeat(
    benchIndex: number,
    wx: number,
    wy: number,
    requireLineOfSight: boolean,
  ): BenchSeatPoint | null {
    const pts = this.seatsByBench[benchIndex];
    if (!pts || pts.length === 0) return null;
    let best: BenchSeatPoint | null = null;
    let bestD2 = Infinity;
    for (let k = 0; k < pts.length; k++) {
      const p = pts[k];
      const dx = p.x - wx;
      const dy = p.y - wy;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) {
        if (requireLineOfSight && !hasLineOfSight(this.fields, wx, wy, p.x, p.y)) {
          continue;
        }
        bestD2 = d2;
        best = p;
      }
    }
    return best;
  }

  private redirectFromFullBenches(i: number, params: SimParams): void {
    const fallback: DestinationId = this.rand() < 0.65 ? 'bar' : 'podium';
    this.destIdx[i] = DEST_INDEX[fallback];
    this.activity[i] = 2;
    this.state[i] = 1;
    this.stuckTimer[i] = 0;
    this.lastTargetDist[i] = 1e9;
    this.assignAnchor(i, fallback, params);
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

  private releaseReservations(i: number): void {
    const wasStopped = this.state[i] === 2;
    const bIdx = this.claimedBench[i];
    if (bIdx >= 0 && bIdx < this.benchReserved.length) {
      this.benchReserved[bIdx] = Math.max(0, this.benchReserved[bIdx] - 1);
      if (wasStopped) {
        this.benchSeated[bIdx] = Math.max(0, this.benchSeated[bIdx] - 1);
      }
      this.claimedBench[i] = -1;
    }
    const sIdx = this.claimedStand[i];
    if (sIdx >= 0 && sIdx < this.standReserved.length) {
      this.standReserved[sIdx] = Math.max(0, this.standReserved[sIdx] - 1);
      if (wasStopped) {
        this.standWaiting[sIdx] = Math.max(0, this.standWaiting[sIdx] - 1);
      }
      this.claimedStand[i] = -1;
    }
    const qIdx = this.queuedStand[i];
    if (qIdx >= 0 && qIdx < this.standQueued.length) {
      this.standQueued[qIdx] = Math.max(0, this.standQueued[qIdx] - 1);
      this.queuedStand[i] = -1;
    }
  }

  /** Visual agents per 1 physical person (keeps capacity ratios invariant to visual exaggeration) */
  private agentsPerPerson(params: SimParams): number {
    return 1.85 * params.exaggeration;
  }

  private physicalBenchCap(bIdx: number, params: SimParams): number {
    const base = this.floorplan.benches[bIdx]?.capacity ?? 16;
    return Math.max(4, Math.round(base * params.capacityScale));
  }

  private agentBenchCap(bIdx: number, params: SimParams): number {
    return Math.max(4, Math.round(this.physicalBenchCap(bIdx, params) * this.agentsPerPerson(params)));
  }

  private physicalStandCap(key: StandCapacityKey, params: SimParams): number {
    return Math.max(10, Math.round(STAND_CAPACITIES[key] * params.capacityScale));
  }

  private agentStandCap(key: StandCapacityKey, params: SimParams): number {
    return Math.max(10, Math.round(this.physicalStandCap(key, params) * this.agentsPerPerson(params)));
  }

  /** Converts simulated minutes (0..30 min) to visual dwell seconds */
  private minutesToVisualSec(minutes: number): number {
    if (minutes <= 0.05) return 0;
    return minutes * 0.28; // 5 min -> 1.4s visual, 14 min -> 3.9s visual, 20 min -> 5.6s visual
  }

  /**
   * Attempts to reserve a finite-capacity slot on a bench or stand.
   * Returns false if saturated (triggering spillover / rerouting).
   */
  private assignAnchor(i: number, dest: DestinationId, params: SimParams): boolean {
    this.releaseReservations(i);

    if (dest === 'benches') {
      const benches = this.floorplan.benches;
      let bestBench = -1;
      let bestRatio = 1.0;

      for (let tries = 0; tries < 10; tries++) {
        const idx = Math.floor(this.rand() * benches.length);
        if (!benches[idx].active || this.seatsByBench[idx].length === 0) continue;
        const cap = this.agentBenchCap(idx, params);
        const ratio = this.benchReserved[idx] / cap;
        if (ratio < 1.0 && ratio < bestRatio) {
          bestRatio = ratio;
          bestBench = idx;
          if (ratio < 0.45) break;
        }
      }

      if (bestBench === -1) {
        for (let idx = 0; idx < benches.length; idx++) {
          if (!benches[idx].active || this.seatsByBench[idx].length === 0) continue;
          const cap = this.agentBenchCap(idx, params);
          if (this.benchReserved[idx] < cap) {
            bestBench = idx;
            break;
          }
        }
      }

      if (bestBench !== -1 && this.seatsByBench[bestBench].length > 0) {
        this.benchReserved[bestBench]++;
        this.claimedBench[i] = bestBench;
        const pts = this.seatsByBench[bestBench];
        const pt = pts[Math.floor(this.rand() * pts.length)];
        this.anchorX[i] = pt.x;
        this.anchorY[i] = pt.y;
        this.hasAnchor[i] = 1;
        this.stuckTimer[i] = 0;
        this.lastTargetDist[i] = 1e9;
        return true;
      }

      this.spilloverAccum++;
      this.hasAnchor[i] = 0;
      return false;
    }

    if (
      dest === 'traiteur' ||
      dest === 'mullers' ||
      dest === 'bar' ||
      dest === 'podium' ||
      dest === 'services'
    ) {
      const sIdx = STAND_KEY_TO_IDX[dest];
      const cap = this.agentStandCap(dest, params);
      const isFull = this.standReserved[sIdx] >= cap;

      if (!isFull) {
        this.standReserved[sIdx]++;
        this.claimedStand[i] = sIdx;
      } else {
        this.spilloverAccum++;
      }

      const rects = this.floorplan.targets[dest];
      const rect = rects[Math.floor(this.rand() * rects.length)];
      const spillPad = isFull ? 1.4 : 0;
      let ax = rect.x + rect.w * 0.5;
      let ay = rect.y + rect.h * 0.5;
      for (let t = 0; t < 8; t++) {
        const cx = rect.x - spillPad * 0.5 + this.rand() * (rect.w + spillPad);
        const cy = rect.y - spillPad * 0.5 + this.rand() * (rect.h + spillPad);
        if (!this.isBlocked(cx, cy)) {
          ax = cx;
          ay = cy;
          break;
        }
      }
      this.anchorX[i] = ax;
      this.anchorY[i] = ay;
      this.hasAnchor[i] = 1;
      this.stuckTimer[i] = 0;
      this.lastTargetDist[i] = 1e9;
      return !isFull;
    }

    this.hasAnchor[i] = 0;
    return true;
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

  private spawnAgentAtPortal(
    i: number,
    portal: 'consulat' | 'place_neuve' | 'stairs',
    sample: MacroSample,
    params: SimParams,
  ): void {
    this.releaseReservations(i);

    let sx = 25.8;
    let sy = 1.0;

    if (portal === 'stairs') {
      const useE2 = this.rand() < 0.52;
      sx = 46.2 + this.rand() * 6.5;
      sy = useE2 ? 8.4 + this.rand() * 1.4 : 38.2 + this.rand() * 1.4;
    } else {
      const door = portal === 'consulat' ? this.floorplan.doors[0] : this.floorplan.doors[1];
      sx = door.x + (this.rand() - 0.5) * (door.width + 0.6);
      sy = door.side === 'north' ? 0.6 + this.rand() * 1.8 : this.floorplan.height - 2.4 + this.rand() * 1.8;
    }

    const zone = this.pickWeightedZone(sample);
    let { dest, activity } = this.zoneToDestination(zone);

    this.x[i] = sx;
    this.y[i] = sy;
    this.prevX[i] = sx;
    this.prevY[i] = sy;
    this.vx[i] = 0;
    this.vy[i] = portal === 'consulat' ? 3.2 : portal === 'place_neuve' ? -3.2 : 0;
    this.state[i] = 1;
    this.speedScale[i] = 0.82 + this.rand() * 0.38;
    this.speedRatio[i] = 1;
    this.phase[i] = this.rand() * Math.PI * 2;

    const ok = this.assignAnchor(i, dest, params);
    if (!ok && dest === 'benches') {
      // Spillover when all benches are 100% full -> redirect to bar or podium
      dest = this.rand() < 0.65 ? 'bar' : 'podium';
      activity = 2;
      this.assignAnchor(i, dest, params);
    }

    this.destIdx[i] = DEST_INDEX[dest];
    this.activity[i] = activity;
  }

  scrubTo(sample: MacroSample, params: SimParams = DEFAULT_SIM_PARAMS): void {
    const targetCount = Math.min(MAX_AGENTS, Math.round(sample.stock * this.agentsPerPerson(params)));
    this.state.fill(0);
    this.claimedBench.fill(-1);
    this.claimedStand.fill(-1);
    this.queuedStand.fill(-1);
    this.stuckTimer.fill(0);
    this.lastTargetDist.fill(1e9);
    this.benchReserved.fill(0);
    this.benchSeated.fill(0);
    this.standReserved.fill(0);
    this.standWaiting.fill(0);
    this.standQueued.fill(0);
    this.consulatCarry = 0;
    this.placeNeuveCarry = 0;
    this.stairCarry = 0;
    this.doorEntriesConsulat = 0;
    this.doorEntriesPlaceNeuve = 0;
    this.stairEntries = 0;
    this.extQueueConsulat = Math.max(0, (sample.inflowConsulat - 14) * 1.4);
    this.extQueuePlaceNeuve = Math.max(0, (sample.inflowPlaceNeuve - 12) * 1.4);
    this.clearHeatmaps();
    this.activeCount = targetCount;

    for (let i = 0; i < targetCount; i++) {
      const zone = this.pickWeightedZone(sample);
      let { dest, activity } = this.zoneToDestination(zone);
      const ok = this.assignAnchor(i, dest, params);
      if (!ok && dest === 'benches') {
        dest = 'bar';
        activity = 2;
        this.assignAnchor(i, dest, params);
      }

      let px = 24;
      let py = 24;
      let isStopped = false;
      const baseDwellSec = this.minutesToVisualSec(
        dest === 'benches' ? params.seatDurationMin : params.standWaitMin,
      );

      // Probability of starting seated/waiting scales naturally with configured dwell minutes
      const stopProb = Math.min(0.62, baseDwellSec / (baseDwellSec + 4.2));
      if (baseDwellSec > 0 && this.rand() < stopProb && this.hasAnchor[i] === 1) {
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
      const isStandDest =
        dest === 'traiteur' ||
        dest === 'mullers' ||
        dest === 'bar' ||
        dest === 'podium' ||
        dest === 'services';

      if (isStopped && isStandDest && this.claimedStand[i] === -1) {
        // Overflow stand agent starts queued in waiting stock, not in active service
        const qIdx = STAND_KEY_TO_IDX[dest as StandCapacityKey];
        this.state[i] = 3;
        this.queuedStand[i] = qIdx;
        this.standQueued[qIdx]++;
        this.dwellTimer[i] = Math.max(4.0, baseDwellSec * 1.4) * (0.4 + this.rand() * 0.8);
      } else if (isStopped && (this.claimedBench[i] >= 0 || this.claimedStand[i] >= 0)) {
        this.state[i] = 2;
        if (this.claimedBench[i] >= 0) this.benchSeated[this.claimedBench[i]]++;
        if (this.claimedStand[i] >= 0) this.standWaiting[this.claimedStand[i]]++;
        this.dwellTimer[i] = baseDwellSec * (0.2 + this.rand() * 0.9);
      } else {
        this.state[i] = 1;
        this.dwellTimer[i] = 0;
      }
      this.speedScale[i] = 0.82 + this.rand() * 0.38;
      this.speedRatio[i] = this.state[i] === 1 ? 1 : 0;
      this.phase[i] = this.rand() * Math.PI * 2;
    }

    this.refreshOccupancyMetrics(params);
  }

  private sendAgentToExit(i: number): void {
    this.releaseReservations(i);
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

  private transitionAgent(i: number, sample: MacroSample, params: SimParams, shouldDrain: boolean): void {
    if (shouldDrain && this.rand() < 0.65) {
      this.sendAgentToExit(i);
      return;
    }

    const currentDest = ALL_DESTINATIONS[this.destIdx[i]];
    const r = this.rand();

    if (currentDest === 'traiteur' || currentDest === 'mullers') {
      if (r < 0.76 && this.seatPoints.length > 0) {
        const ok = this.assignAnchor(i, 'benches', params);
        if (ok) {
          this.destIdx[i] = DEST_INDEX.benches;
          this.activity[i] = 1;
          this.state[i] = 1;
          return;
        }
        // Benches full -> spillover to bar/podium
        this.destIdx[i] = DEST_INDEX.bar;
        this.activity[i] = 2;
        this.assignAnchor(i, 'bar', params);
        this.state[i] = 1;
        return;
      }
    }

    if (currentDest === 'benches' && r < 0.35 + sample.zoneShares.bar * 0.55) {
      const nextDest: DestinationId = r < 0.24 ? 'podium' : 'bar';
      this.destIdx[i] = DEST_INDEX[nextDest];
      this.activity[i] = 2;
      this.assignAnchor(i, nextDest, params);
      this.state[i] = 1;
      return;
    }

    if (currentDest === 'bar' && r < 0.28) {
      this.destIdx[i] = DEST_INDEX.podium;
      this.activity[i] = 2;
      this.assignAnchor(i, 'podium', params);
      this.state[i] = 1;
      return;
    }

    this.sendAgentToExit(i);
  }

  private measureDoorBackPressure(doorX: number, doorY: number, isNorth: boolean): number {
    const dCols = this.densCols;
    const dRows = this.densRows;
    const x0 = Math.max(0, Math.floor(doorX - 2.5));
    const x1 = Math.min(dCols - 1, Math.floor(doorX + 2.5));
    const y0 = isNorth ? 0 : Math.max(0, Math.floor(doorY - 3.5));
    const y1 = isNorth ? Math.min(dRows - 1, 3) : dRows - 1;

    let sum = 0;
    let cells = 0;
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) {
        sum += this.density[gy * dCols + gx];
        cells++;
      }
    }
    return cells > 0 ? sum / cells : 0;
  }

  private refreshOccupancyMetrics(params: SimParams): void {
    const app = this.agentsPerPerson(params);
    let totalOccPhys = 0;
    let totalCapPhys = 0;
    const benches = this.floorplan.benches;
    for (let b = 0; b < benches.length; b++) {
      if (!benches[b].active) {
        this.benchFillRatios[b] = 0;
        continue;
      }
      const capPhys = this.physicalBenchCap(b, params);
      const occPhys = this.benchSeated[b] / app;
      this.benchFillRatios[b] = Math.min(1, occPhys / capPhys);
      totalOccPhys += Math.min(capPhys, occPhys);
      totalCapPhys += capPhys;
    }

    for (let s = 0; s < STAND_KEYS.length; s++) {
      const capPhys = this.physicalStandCap(STAND_KEYS[s], params);
      const occPhys = this.standWaiting[s] / app;
      this.standFillRatios[s] = Math.min(1, occPhys / capPhys);
    }

    this.metrics.benchOccupied = Math.round(totalOccPhys);
    this.metrics.benchCapacity = totalCapPhys;
    this.metrics.benchFillPct = totalCapPhys > 0 ? Math.round((totalOccPhys / totalCapPhys) * 100) : 0;
    this.metrics.extPressureConsulat = Math.round(this.extQueueConsulat / app);
    this.metrics.extPressurePlaceNeuve = Math.round(this.extQueuePlaceNeuve / app);
  }

  step(dt: number, sample: MacroSample, params: SimParams = DEFAULT_SIM_PARAMS): void {
    const frameDt = Math.min(0.05, Math.max(0.004, dt));
    const speedRatioLog = Math.log2(Math.max(1, params.speedMultiplier / 180));
    const transportScale = 1 + speedRatioLog * 0.56;
    const subSteps = transportScale > 3.2 ? 4 : transportScale > 2.2 ? 3 : transportScale > 1.45 ? 2 : 1;
    const subDt = (frameDt * transportScale) / subSteps;

    for (let i = 0; i < MAX_AGENTS; i++) {
      if (this.state[i] !== 0) {
        this.prevX[i] = this.x[i];
        this.prevY[i] = this.y[i];
      }
    }

    this.spilloverAccum = 0;
    for (let s = 0; s < subSteps; s++) {
      this.stepPhysics(subDt, sample, params, transportScale);
    }

    this.metrics.spilloverCount = this.spilloverAccum;
    this.refreshOccupancyMetrics(params);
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

    // 2. Hydraulic External Pressure Reservoirs + Entrance Resistance
    const app = this.agentsPerPerson(params);
    const targetCount = Math.min(MAX_AGENTS, Math.round(sample.stock * app));
    const shouldDrain = active > targetCount * 1.12 + 30;
    const timelapseBoost = 1 + Math.max(0, transportScale - 1) * 0.9;

    // Feed external reservoirs from macro demand (Consulat & Place Neuve)
    const demandScale = dt * 2.2 * params.exaggeration * timelapseBoost;
    const extQueueCap = 140 * app;
    this.extQueueConsulat = Math.min(extQueueCap, this.extQueueConsulat + sample.inflowConsulat * demandScale);
    this.extQueuePlaceNeuve = Math.min(extQueueCap, this.extQueuePlaceNeuve + sample.inflowPlaceNeuve * demandScale);

    // Natural balking/evaporation when demand is very low (e.g. closing time)
    if (sample.inflow < 2.0) {
      this.extQueueConsulat *= Math.max(0, 1 - dt * 0.9);
      this.extQueuePlaceNeuve *= Math.max(0, 1 - dt * 0.9);
    }

    // Measure interior physical back-pressure (p/m²) right behind each door
    const rhoConsulat =
      this.measureDoorBackPressure(
        this.floorplan.doors[0].x,
        this.floorplan.doors[0].y,
        true,
      ) / app;
    const rhoPlaceNeuve =
      this.measureDoorBackPressure(
        this.floorplan.doors[1].x,
        this.floorplan.doors[1].y,
        false,
      ) / app;

    const doorMaxRate = 40 * params.doorConductance * params.exaggeration * timelapseBoost; // agents/visual-sec
    const conductanceConsulat = doorMaxRate / (1 + 0.18 * Math.pow(rhoConsulat, 1.15));
    const conductancePlaceNeuve = doorMaxRate / (1 + 0.18 * Math.pow(rhoPlaceNeuve, 1.15));

    // If tent is below target stock, accumulate fractional hydraulic door flow + stair arrivals
    if (active < targetCount) {
      const deficit = targetCount - active;

      // Pressure-driven flow across the entrance resistance with fractional carry preservation
      this.consulatCarry = Math.min(
        this.extQueueConsulat,
        this.consulatCarry + conductanceConsulat * dt,
      );
      this.placeNeuveCarry = Math.min(
        this.extQueuePlaceNeuve,
        this.placeNeuveCarry + conductancePlaceNeuve * dt,
      );

      const spawnConsulat = Math.min(deficit, Math.floor(this.consulatCarry));
      const spawnPlaceNeuve = Math.min(
        Math.max(0, deficit - spawnConsulat),
        Math.floor(this.placeNeuveCarry),
      );

      this.consulatCarry = Math.max(0, this.consulatCarry - spawnConsulat);
      this.placeNeuveCarry = Math.max(0, this.placeNeuveCarry - spawnPlaceNeuve);
      this.extQueueConsulat = Math.max(0, this.extQueueConsulat - spawnConsulat);
      this.extQueuePlaceNeuve = Math.max(0, this.extQueuePlaceNeuve - spawnPlaceNeuve);

      this.stairCarry += sample.inflow * 0.25 * demandScale;
      const spawnStairs = Math.min(
        Math.max(0, deficit - spawnConsulat - spawnPlaceNeuve),
        Math.floor(this.stairCarry),
      );
      this.stairCarry = Math.max(0, this.stairCarry - spawnStairs);

      let cRem = spawnConsulat;
      let pRem = spawnPlaceNeuve;
      let sRem = spawnStairs;

      for (let i = 0; i < MAX_AGENTS && (cRem > 0 || pRem > 0 || sRem > 0); i++) {
        if (this.state[i] !== 0) continue;
        if (cRem > 0) {
          this.spawnAgentAtPortal(i, 'consulat', sample, params);
          this.doorEntriesConsulat++;
          cRem--;
        } else if (pRem > 0) {
          this.spawnAgentAtPortal(i, 'place_neuve', sample, params);
          this.doorEntriesPlaceNeuve++;
          pRem--;
        } else if (sRem > 0) {
          this.spawnAgentAtPortal(i, 'stairs', sample, params);
          this.stairEntries++;
          sRem--;
        }
        active++;
      }
    } else {
      // Interior already at/above target -> door resistance backs up into external queue
      this.consulatCarry = 0;
      this.placeNeuveCarry = 0;
      const excess = active - targetCount;
      if (shouldDrain) {
        const nudgeCap = Math.max(1, Math.ceil(excess * 0.012));
        let nudged = 0;
        for (let i = 0; i < MAX_AGENTS && nudged < nudgeCap; i++) {
          if ((this.state[i] === 2 || this.state[i] === 3) && this.rand() < 0.04) {
            this.sendAgentToExit(i);
            nudged++;
          }
        }
      }
    }

    // 3. Step all agents
    const baseWalkSpeed = 4.6 * (0.78 + 0.22 * params.exaggeration);
    const flockW = params.flockingStrength;
    // Scale visual separation radius inversely with sqrt(exaggeration) so visual density
    // doesn't inflate physical floor-space requirements or deadlock entrances/benches
    const sepRadius = 1.05 / Math.sqrt(Math.max(1, params.exaggeration));
    const sepRadiusSq = sepRadius * sepRadius;
    const alignRadiusSq = 2.1 * 2.1;

    let speedRatioSum = 0;
    let walkingCount = 0;

    for (let i = 0; i < MAX_AGENTS; i++) {
      const st = this.state[i];
      if (st === 0) continue;

      const x0 = this.x[i];
      const y0 = this.y[i];

      if (st === 2) {
        this.dwellTimer[i] -= dt / Math.max(1, transportScale * 0.65);
        this.vx[i] = 0;
        this.vy[i] = 0;
        this.speedRatio[i] = 0;

        const dest = ALL_DESTINATIONS[this.destIdx[i]];
        if (dest === 'traiteur' || dest === 'mullers') {
          const stepPulse = Math.sin(this.simClockSec * 1.5 + this.phase[i]);
          if (stepPulse > 0.85) {
            const nx = x0 + 0.12 * dt;
            if (!this.isBlocked(nx, y0)) this.x[i] = nx;
          }
        }

        if (this.dwellTimer[i] <= 0) {
          this.transitionAgent(i, sample, params, shouldDrain);
        }
        continue;
      }

      if (st === 3) {
        // Queued in waiting stock outside a saturated stand
        this.vx[i] = 0;
        this.vy[i] = 0;
        this.speedRatio[i] = 0;
        this.spilloverAccum++;

        const qIdx = this.queuedStand[i];
        if (qIdx >= 0 && qIdx < STAND_KEYS.length) {
          const standKey = STAND_KEYS[qIdx];
          const cap = this.agentStandCap(standKey, params);
          if (this.standReserved[qIdx] < cap) {
            // Slot freed -> promote from waiting queue into active service
            this.standQueued[qIdx] = Math.max(0, this.standQueued[qIdx] - 1);
            this.queuedStand[i] = -1;
            this.standReserved[qIdx]++;
            this.claimedStand[i] = qIdx;

            const baseDwellSec = this.minutesToVisualSec(params.standWaitMin);
            if (baseDwellSec <= 0.05) {
              this.state[i] = 1;
              this.transitionAgent(i, sample, params, shouldDrain);
            } else {
              this.state[i] = 2;
              this.standWaiting[qIdx]++;
              this.dwellTimer[i] = baseDwellSec * (0.65 + this.rand() * 0.7);
            }
            continue;
          }
        }

        this.dwellTimer[i] -= dt / Math.max(1, transportScale * 0.65);
        if (this.dwellTimer[i] <= 0 || (shouldDrain && this.rand() < 0.03)) {
          this.sendAgentToExit(i);
        }
        continue;
      }

      // Walking state
      const dest = ALL_DESTINATIONS[this.destIdx[i]];
      let dirX = 0;
      let dirY = 0;
      let distToTarget = 10;

      const [fx, fy, fd] = sampleFlowVector(this.fields, dest, x0, y0);
      if (dest === 'benches') {
        const bIdx = this.claimedBench[i];
        if (
          bIdx < 0 ||
          bIdx >= this.floorplan.benches.length ||
          !this.floorplan.benches[bIdx].active ||
          this.seatsByBench[bIdx].length === 0
        ) {
          this.releaseReservations(i);
          const ok = this.assignAnchor(i, 'benches', params);
          if (!ok) this.redirectFromFullBenches(i, params);
          continue;
        }

        const [bfx, bfy, bfd] = sampleBenchFlowVector(
          this.fields,
          bIdx,
          this.seatsByBench[bIdx],
          x0,
          y0,
        );

        if (bfd >= 1e8) {
          this.releaseReservations(i);
          const ok = this.assignAnchor(i, 'benches', params);
          if (!ok) this.redirectFromFullBenches(i, params);
          continue;
        }

        let dx = this.anchorX[i] - x0;
        let dy = this.anchorY[i] - y0;
        let dAnchor = Math.hypot(dx, dy);

        // If arrived at an accessible side of the reserved bench while anchor is on the opposite side,
        // snap to the nearest LOS-clear seat on this same bench.
        if (
          bfd < 0.65 &&
          (dAnchor >= 0.85 || !hasLineOfSight(this.fields, x0, y0, this.anchorX[i], this.anchorY[i]))
        ) {
          const nearSeat = this.findNearestSeat(bIdx, x0, y0, true);
          if (nearSeat) {
            this.anchorX[i] = nearSeat.x;
            this.anchorY[i] = nearSeat.y;
            dx = nearSeat.x - x0;
            dy = nearSeat.y - y0;
            dAnchor = Math.hypot(dx, dy);
          }
        }

        // Progress watchdog to release reservations if an agent cannot progress
        if (bfd < this.lastTargetDist[i] - 0.15 || dAnchor < 1.0) {
          this.lastTargetDist[i] = bfd;
          this.stuckTimer[i] = 0;
        } else {
          this.stuckTimer[i] += dt;
          if (this.stuckTimer[i] > 6.0) {
            this.releaseReservations(i);
            const ok = this.assignAnchor(i, 'benches', params);
            if (!ok) this.redirectFromFullBenches(i, params);
            continue;
          }
        }

        if (dAnchor < 1.35 && hasLineOfSight(this.fields, x0, y0, this.anchorX[i], this.anchorY[i])) {
          dirX = dx / Math.max(0.01, dAnchor);
          dirY = dy / Math.max(0.01, dAnchor);
          distToTarget = dAnchor;
        } else {
          dirX = bfx;
          dirY = bfy;
          distToTarget = Math.max(dAnchor, bfd);
        }
      } else if (this.hasAnchor[i] === 1) {
        const dx = this.anchorX[i] - x0;
        const dy = this.anchorY[i] - y0;
        const dAnchor = Math.hypot(dx, dy);

        if (dAnchor < 2.6 && hasLineOfSight(this.fields, x0, y0, this.anchorX[i], this.anchorY[i])) {
          dirX = dx / Math.max(0.01, dAnchor);
          dirY = dy / Math.max(0.01, dAnchor);
          distToTarget = dAnchor;
        } else {
          dirX = fx;
          dirY = fy;
          distToTarget = dAnchor;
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
              // Only separate/align against other walking agents (seated/queued agents
              // must not form a repulsive force field blocking bench seats or stand counters)
              if (j !== i && this.state[j] === 1) {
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

      // Attenuate separation near own target so walkers dock cleanly into seats/counters
      const approachScale = distToTarget < 2.4 ? Math.max(0.15, distToTarget / 2.4) : 1.0;
      const curvePhase = this.phase[i] + this.simClockSec * 0.85;
      const sway = Math.sin(curvePhase) * 0.14 * flockW * approachScale;
      steerX += -dirY * sway + sepX * 0.48 * flockW * approachScale;
      steerY += dirX * sway + sepY * 0.48 * flockW * approachScale;

      const sLen = Math.hypot(steerX, steerY);
      if (sLen > 1e-4) {
        steerX /= sLen;
        steerY /= sLen;
      }

      const localCount = dens[cell];
      const rho = localCount / app;
      const congestionFactor = Math.max(0.36, 1 / (1 + 0.09 * Math.pow(rho, 1.25)));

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

      // Arrival check (verified against real distance & line of sight)
      let arrived = false;
      if (dest === 'benches') {
        const postDist = Math.hypot(this.anchorX[i] - this.x[i], this.anchorY[i] - this.y[i]);
        arrived =
          this.claimedBench[i] >= 0 &&
          postDist < 0.85 &&
          !this.isBlocked(this.x[i], this.y[i]) &&
          hasLineOfSight(this.fields, this.x[i], this.y[i], this.anchorX[i], this.anchorY[i]);
      } else if (this.hasAnchor[i] === 1) {
        const postDist = Math.hypot(this.anchorX[i] - this.x[i], this.anchorY[i] - this.y[i]);
        arrived =
          (postDist < 0.95 &&
            !this.isBlocked(this.x[i], this.y[i]) &&
            hasLineOfSight(this.fields, this.x[i], this.y[i], this.anchorX[i], this.anchorY[i])) ||
          (fd < 0.5 && !this.isBlocked(this.x[i], this.y[i]));
      } else {
        arrived = distToTarget < 1.15;
      }

      if (arrived) {
        if (dest === 'consulat' || dest === 'place_neuve' || dest === 'e1' || dest === 'e2') {
          // Exit cleanly; replacement admissions go through hydraulic door conductance on next step
          this.releaseReservations(i);
          this.state[i] = 0;
          active--;
        } else if (dest === 'benches') {
          const baseDwellSec = this.minutesToVisualSec(params.seatDurationMin);
          if (baseDwellSec <= 0.05) {
            this.transitionAgent(i, sample, params, shouldDrain);
          } else {
            this.state[i] = 2;
            this.vx[i] = 0;
            this.vy[i] = 0;
            this.speedRatio[i] = 0;
            if (this.claimedBench[i] >= 0) this.benchSeated[this.claimedBench[i]]++;
            this.dwellTimer[i] = baseDwellSec * (0.65 + this.rand() * 0.7);
          }
        } else {
          // Stand arrival: enforce finite capacity via waiting queue (state = 3)
          const sIdx = STAND_KEY_TO_IDX[dest];
          const cap = this.agentStandCap(dest, params);
          if (this.claimedStand[i] !== sIdx && this.standReserved[sIdx] < cap) {
            this.standReserved[sIdx]++;
            this.claimedStand[i] = sIdx;
          }

          const baseDwellSec = this.minutesToVisualSec(params.standWaitMin);
          if (this.claimedStand[i] === sIdx) {
            if (baseDwellSec <= 0.05) {
              this.transitionAgent(i, sample, params, shouldDrain);
            } else {
              this.state[i] = 2;
              this.vx[i] = 0;
              this.vy[i] = 0;
              this.speedRatio[i] = 0;
              this.standWaiting[sIdx]++;
              this.dwellTimer[i] = baseDwellSec * (0.65 + this.rand() * 0.7);
            }
          } else {
            // Stand saturated -> enter waiting stock (state = 3) until a slot frees up
            this.state[i] = 3;
            this.queuedStand[i] = sIdx;
            this.standQueued[sIdx]++;
            this.vx[i] = 0;
            this.vy[i] = 0;
            this.speedRatio[i] = 0;
            this.dwellTimer[i] = Math.max(4.0, baseDwellSec * 1.5) * (0.7 + this.rand() * 0.6);
          }
        }
      }
    }

    // 4. Update smoothed density & Helbing crowd pressure heatmaps
    const smoothAlpha = Math.min(1, dt * 2.2);
    const scaleNorm = app;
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
