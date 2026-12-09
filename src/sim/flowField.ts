import { BenchSeatPoint, DestinationId, Floorplan, Rect } from './floorplan';

export const ALL_DESTINATIONS: DestinationId[] = [
  'consulat',
  'place_neuve',
  'e1',
  'e2',
  'traiteur',
  'mullers',
  'bar',
  'podium',
  'benches',
  'services',
];

export const DEST_INDEX: Record<DestinationId, number> = {
  consulat: 0,
  place_neuve: 1,
  e1: 2,
  e2: 3,
  traiteur: 4,
  mullers: 5,
  bar: 6,
  podium: 7,
  benches: 8,
  services: 9,
};

export interface SingleFlowField {
  dist: Float32Array;
  vec: Float32Array;
}

export interface FlowFieldSet {
  cols: number;
  rows: number;
  cellSize: number;
  blocked: Uint8Array;
  /** Per destination: flat Float32Array of length cols * rows * 2 (vx, vy) */
  vectors: Record<DestinationId, Float32Array>;
  /** Per destination: distance in meters to target */
  distances: Record<DestinationId, Float32Array>;
  /** Lazily computed per-bench flow fields indexed by floorplan.benches index */
  benchFields: (SingleFlowField | null)[];
}

const SQRT2 = Math.SQRT2;
const DIRS: readonly [number, number, number][] = [
  [1, 0, 1],
  [-1, 0, 1],
  [0, 1, 1],
  [0, -1, 1],
  [1, 1, SQRT2],
  [-1, 1, SQRT2],
  [1, -1, SQRT2],
  [-1, -1, SQRT2],
];

class MinHeap {
  private keys: number[] = [];
  private vals: number[] = [];

  get size(): number {
    return this.keys.length;
  }

  push(key: number, val: number): void {
    const keys = this.keys;
    const vals = this.vals;
    let i = keys.length;
    keys.push(key);
    vals.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= key) break;
      keys[i] = keys[p];
      vals[i] = vals[p];
      i = p;
    }
    keys[i] = key;
    vals[i] = val;
  }

  pop(): number {
    const keys = this.keys;
    const vals = this.vals;
    const top = vals[0];
    const lastK = keys.pop()!;
    const lastV = vals.pop()!;
    const n = keys.length;
    if (n > 0) {
      let i = 0;
      while (true) {
        let l = (i << 1) + 1;
        let r = l + 1;
        let smallest = i;
        if (l < n && keys[l] < lastK) smallest = l;
        if (r < n && keys[r] < (smallest === i ? lastK : keys[l])) smallest = r;
        if (smallest === i) break;
        keys[i] = keys[smallest];
        vals[i] = vals[smallest];
        i = smallest;
      }
      keys[i] = lastK;
      vals[i] = lastV;
    }
    return top;
  }
}

function markRectBlocked(
  blocked: Uint8Array,
  cols: number,
  rows: number,
  cellSize: number,
  rect: Rect,
  margin: number,
): void {
  const c0 = Math.max(0, Math.floor((rect.x - margin) / cellSize));
  const c1 = Math.min(cols - 1, Math.floor((rect.x + rect.w + margin) / cellSize));
  const r0 = Math.max(0, Math.floor((rect.y - margin) / cellSize));
  const r1 = Math.min(rows - 1, Math.floor((rect.y + rect.h + margin) / cellSize));
  for (let r = r0; r <= r1; r++) {
    const rowOff = r * cols;
    for (let c = c0; c <= c1; c++) {
      blocked[rowOff + c] = 1;
    }
  }
}

function computeFieldFromSeeds(
  cols: number,
  rows: number,
  cellSize: number,
  blocked: Uint8Array,
  seedIndices: number[],
): SingleFlowField {
  const total = cols * rows;
  const dist = new Float32Array(total);
  dist.fill(1e9);

  const heap = new MinHeap();
  for (let i = 0; i < seedIndices.length; i++) {
    const idx = seedIndices[i];
    if (idx >= 0 && idx < total && !blocked[idx] && dist[idx] > 0) {
      dist[idx] = 0;
      heap.push(0, idx);
    }
  }

  // 8-connected Dijkstra
  while (heap.size > 0) {
    const idx = heap.pop();
    const d0 = dist[idx];
    const r = Math.floor(idx / cols);
    const c = idx - r * cols;

    for (let k = 0; k < DIRS.length; k++) {
      const [dc, dr, stepCost] = DIRS[k];
      const nc = c + dc;
      const nr = r + dr;
      if (nc < 0 || nc >= cols || nr < 0 || nr >= rows) continue;
      const nIdx = nr * cols + nc;
      if (blocked[nIdx]) continue;
      // Prevent diagonal corner-cutting through solid obstacles
      if (dc !== 0 && dr !== 0) {
        if (blocked[r * cols + nc] || blocked[nr * cols + c]) continue;
      }
      const nd = d0 + stepCost * cellSize;
      if (nd < dist[nIdx]) {
        dist[nIdx] = nd;
        heap.push(nd, nIdx);
      }
    }
  }

  // Compute smooth gradient vector field
  const vec = new Float32Array(total * 2);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      if (blocked[idx] || dist[idx] >= 1e8) continue;

      let bestVx = 0;
      let bestVy = 0;

      // Central difference where neighbors are valid
      const dC = dist[idx];
      const dL = c > 0 && !blocked[idx - 1] ? dist[idx - 1] : dC + cellSize;
      const dR = c < cols - 1 && !blocked[idx + 1] ? dist[idx + 1] : dC + cellSize;
      const dU = r > 0 && !blocked[idx - cols] ? dist[idx - cols] : dC + cellSize;
      const dD = r < rows - 1 && !blocked[idx + cols] ? dist[idx + cols] : dC + cellSize;

      bestVx = dL - dR;
      bestVy = dU - dD;

      let len = Math.hypot(bestVx, bestVy);
      if (len < 1e-4) {
        // Fallback: steepest 8-neighbor
        let minD = dC;
        for (let k = 0; k < DIRS.length; k++) {
          const [dc, dr] = DIRS[k];
          const nc = c + dc;
          const nr = r + dr;
          if (nc < 0 || nc >= cols || nr < 0 || nr >= rows) continue;
          const nd = dist[nr * cols + nc];
          if (nd < minD) {
            minD = nd;
            bestVx = dc;
            bestVy = dr;
          }
        }
        len = Math.hypot(bestVx, bestVy);
      }

      if (len > 1e-5) {
        vec[idx * 2] = bestVx / len;
        vec[idx * 2 + 1] = bestVy / len;
      }
    }
  }

  return { dist, vec };
}

function computeSingleField(
  cols: number,
  rows: number,
  cellSize: number,
  blocked: Uint8Array,
  targets: Rect[],
): SingleFlowField {
  const seeds: number[] = [];
  for (const rect of targets) {
    const c0 = Math.max(0, Math.floor(rect.x / cellSize));
    const c1 = Math.min(cols - 1, Math.floor((rect.x + rect.w) / cellSize));
    const r0 = Math.max(0, Math.floor(rect.y / cellSize));
    const r1 = Math.min(rows - 1, Math.floor((rect.y + rect.h) / cellSize));
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const idx = r * cols + c;
        if (!blocked[idx]) {
          seeds.push(idx);
        }
      }
    }
  }
  return computeFieldFromSeeds(cols, rows, cellSize, blocked, seeds);
}

export function buildFlowFields(floorplan: Floorplan, cellSize = 0.5): FlowFieldSet {
  const cols = Math.ceil(floorplan.width / cellSize);
  const rows = Math.ceil(floorplan.height / cellSize);
  const blocked = new Uint8Array(cols * rows);

  // Solid architectural structures
  for (const s of floorplan.structures) {
    if (s.solid) {
      markRectBlocked(blocked, cols, rows, cellSize, s, 0.15);
    }
  }

  // Active benches
  for (const b of floorplan.benches) {
    if (b.active) {
      markRectBlocked(blocked, cols, rows, cellSize, b, 0.08);
    }
  }

  // Keep entrances guaranteed open
  for (const d of floorplan.doors) {
    const c0 = Math.max(0, Math.floor((d.x - d.width * 0.5) / cellSize));
    const c1 = Math.min(cols - 1, Math.floor((d.x + d.width * 0.5) / cellSize));
    const rStart = d.side === 'north' ? 0 : rows - 3;
    const rEnd = d.side === 'north' ? 2 : rows - 1;
    for (let r = rStart; r <= rEnd; r++) {
      for (let c = c0; c <= c1; c++) {
        blocked[r * cols + c] = 0;
      }
    }
  }

  const vectors = {} as Record<DestinationId, Float32Array>;
  const distances = {} as Record<DestinationId, Float32Array>;

  for (const dest of ALL_DESTINATIONS) {
    const { dist, vec } = computeSingleField(cols, rows, cellSize, blocked, floorplan.targets[dest]);
    vectors[dest] = vec;
    distances[dest] = dist;
  }

  const benchFields: (SingleFlowField | null)[] = new Array(floorplan.benches.length).fill(null);

  return { cols, rows, cellSize, blocked, vectors, distances, benchFields };
}

export function isPointBlocked(fields: FlowFieldSet, wx: number, wy: number): boolean {
  const { cols, rows, cellSize, blocked } = fields;
  const c = Math.floor(wx / cellSize);
  const r = Math.floor(wy / cellSize);
  if (c < 0 || c >= cols || r < 0 || r >= rows) return true;
  return blocked[r * cols + c] === 1;
}

export function hasLineOfSight(
  fields: FlowFieldSet,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): boolean {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dist = Math.hypot(dx, dy);
  if (dist < 1e-4) return !isPointBlocked(fields, x1, y1);
  const step = fields.cellSize * 0.4;
  const steps = Math.max(1, Math.ceil(dist / step));
  for (let s = 1; s <= steps; s++) {
    const t = s / steps;
    if (isPointBlocked(fields, x0 + dx * t, y0 + dy * t)) {
      return false;
    }
  }
  return true;
}

export function getAccessibleBenchSeatPoints(
  floorplan: Floorplan,
  fields: FlowFieldSet,
): BenchSeatPoint[] {
  const { cols, rows, cellSize, blocked } = fields;
  const distConsulat = fields.distances.consulat;
  const distPlaceNeuve = fields.distances.place_neuve;
  const pts: BenchSeatPoint[] = [];
  const offsets = [0.35, 0.5, 0.65, 0.8, 0.95];

  const tryPushSeat = (
    edgeX: number,
    edgeY: number,
    nx: number,
    ny: number,
    benchIndex: number,
  ): void => {
    for (let k = 0; k < offsets.length; k++) {
      const px = edgeX + nx * offsets[k];
      const py = edgeY + ny * offsets[k];
      const c = Math.floor(px / cellSize);
      const r = Math.floor(py / cellSize);
      if (c < 0 || c >= cols || r < 0 || r >= rows) continue;
      const idx = r * cols + c;
      if (blocked[idx]) continue;
      if (distConsulat[idx] < 1e8 || distPlaceNeuve[idx] < 1e8) {
        pts.push({ x: px, y: py, benchIndex });
        return;
      }
    }
  };

  floorplan.benches.forEach((b, benchIndex) => {
    if (!b.active) return;
    if (b.orientation === 'vertical') {
      const steps = Math.max(3, b.segments * 2);
      for (let i = 0; i < steps; i++) {
        const y = b.y + ((i + 0.5) / steps) * b.h;
        tryPushSeat(b.x, y, -1, 0, benchIndex);
        tryPushSeat(b.x + b.w, y, 1, 0, benchIndex);
      }
    } else {
      const steps = 4;
      for (let i = 0; i < steps; i++) {
        const x = b.x + ((i + 0.5) / steps) * b.w;
        tryPushSeat(x, b.y, 0, -1, benchIndex);
        tryPushSeat(x, b.y + b.h, 0, 1, benchIndex);
      }
    }
  });

  return pts;
}

function sampleField(
  fields: FlowFieldSet,
  vec: Float32Array,
  distArr: Float32Array,
  wx: number,
  wy: number,
): [number, number, number] {
  const { cols, rows, cellSize, blocked } = fields;
  const gx = wx / cellSize - 0.5;
  const gy = wy / cellSize - 0.5;
  const c0 = Math.max(0, Math.min(cols - 1, Math.floor(gx)));
  const r0 = Math.max(0, Math.min(rows - 1, Math.floor(gy)));
  const c1 = Math.min(cols - 1, c0 + 1);
  const r1 = Math.min(rows - 1, r0 + 1);
  const fx = Math.max(0, Math.min(1, gx - c0));
  const fy = Math.max(0, Math.min(1, gy - r0));

  // Bilinear interpolation across non-blocked neighbors for smooth curved streamlines
  const id00 = r0 * cols + c0;
  const id10 = r0 * cols + c1;
  const id01 = r1 * cols + c0;
  const id11 = r1 * cols + c1;

  const w00 = blocked[id00] ? 0 : (1 - fx) * (1 - fy);
  const w10 = blocked[id10] ? 0 : fx * (1 - fy);
  const w01 = blocked[id01] ? 0 : (1 - fx) * fy;
  const w11 = blocked[id11] ? 0 : fx * fy;
  const wSum = w00 + w10 + w01 + w11;

  if (wSum > 1e-4) {
    const vx =
      (vec[id00 * 2] * w00 +
        vec[id10 * 2] * w10 +
        vec[id01 * 2] * w01 +
        vec[id11 * 2] * w11) /
      wSum;
    const vy =
      (vec[id00 * 2 + 1] * w00 +
        vec[id10 * 2 + 1] * w10 +
        vec[id01 * 2 + 1] * w01 +
        vec[id11 * 2 + 1] * w11) /
      wSum;
    const dist =
      (distArr[id00] * w00 +
        distArr[id10] * w10 +
        distArr[id01] * w01 +
        distArr[id11] * w11) /
      wSum;
    const len = Math.hypot(vx, vy);
    if (len > 1e-4) {
      return [vx / len, vy / len, dist];
    }
    return [0, 0, dist];
  }

  const c = Math.max(0, Math.min(cols - 1, Math.floor(wx / cellSize)));
  const r = Math.max(0, Math.min(rows - 1, Math.floor(wy / cellSize)));
  const idx = r * cols + c;
  return [vec[idx * 2], vec[idx * 2 + 1], distArr[idx]];
}

export function sampleFlowVector(
  fields: FlowFieldSet,
  dest: DestinationId,
  wx: number,
  wy: number,
): [number, number, number] {
  return sampleField(fields, fields.vectors[dest], fields.distances[dest], wx, wy);
}

export function sampleBenchFlowVector(
  fields: FlowFieldSet,
  benchIndex: number,
  seatPoints: BenchSeatPoint[],
  wx: number,
  wy: number,
): [number, number, number] {
  let bf = fields.benchFields[benchIndex];
  if (!bf) {
    const { cols, rows, cellSize, blocked } = fields;
    const seeds: number[] = [];
    for (let i = 0; i < seatPoints.length; i++) {
      const c = Math.floor(seatPoints[i].x / cellSize);
      const r = Math.floor(seatPoints[i].y / cellSize);
      if (c >= 0 && c < cols && r >= 0 && r < rows) {
        const idx = r * cols + c;
        if (!blocked[idx]) seeds.push(idx);
      }
    }
    bf = computeFieldFromSeeds(cols, rows, cellSize, blocked, seeds);
    fields.benchFields[benchIndex] = bf;
  }
  return sampleField(fields, bf.vec, bf.dist, wx, wy);
}
