export type LayoutPresetId = 'reference' | 'wide-aisle' | 'horizontal' | 'open-bar';

export type DestinationId =
  | 'consulat'
  | 'place_neuve'
  | 'e1'
  | 'e2'
  | 'traiteur'
  | 'mullers'
  | 'bar'
  | 'podium'
  | 'benches'
  | 'services';

export type StandCapacityKey = 'traiteur' | 'mullers' | 'bar' | 'podium' | 'services';

export const STAND_CAPACITIES: Record<StandCapacityKey, number> = {
  traiteur: 85,
  mullers: 50,
  bar: 150,
  podium: 110,
  services: 35,
};

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface StructureBlock extends Rect {
  id: string;
  label: string;
  shortLabel?: string;
  sublabel?: string;
  /** Secondary/technical blocks keep their CAD outline but omit micro-labels */
  secondary?: boolean;
  /** Solid blocks obstruct movement; dashed zones (queues, landings) are walkable */
  solid: boolean;
  dashed?: boolean;
  category: 'food' | 'bar' | 'stage' | 'stairs' | 'service' | 'queue' | 'tech';
  capacityKey?: StandCapacityKey;
}

export interface BenchBlock extends Rect {
  id: string;
  active: boolean;
  segments: number;
  capacity: number;
  orientation: 'vertical' | 'horizontal';
}

export interface DoorSpec {
  id: 'consulat' | 'place_neuve';
  label: string;
  x: number;
  y: number;
  width: number;
  maxThroughputPerMin: number;
  side: 'north' | 'south';
}

export interface Point2D {
  x: number;
  y: number;
}

export interface BenchSeatPoint extends Point2D {
  benchIndex: number;
}

export interface Floorplan {
  width: number;
  height: number;
  preset: LayoutPresetId;
  presetLabel: string;
  structures: StructureBlock[];
  benches: BenchBlock[];
  doors: DoorSpec[];
  infoPoints: Point2D[];
  /** Target areas (walkable) for Flow Field seeding */
  targets: Record<DestinationId, Rect[]>;
}

export const TENT_WIDTH = 54;
export const TENT_HEIGHT = 48;

const PRESET_LABELS: Record<LayoutPresetId, string> = {
  reference: 'A · PLAN 2025 (RÉF.)',
  'wide-aisle': 'B · ALLÉE CENTRALE +',
  horizontal: 'C · BANCS TRANSVERSAUX',
  'open-bar': 'D · PARVIS BAR & PODIUM',
};

function createBaseStructures(): StructureBlock[] {
  return [
    {
      id: 'traiteur',
      label: 'TRAITEUR DE CHÂTELAINE',
      shortLabel: 'TRAITEUR',
      sublabel: '132 m²',
      x: 0.4,
      y: 0.4,
      w: 14.2,
      h: 12.6,
      solid: true,
      category: 'food',
      capacityKey: 'traiteur',
    },
    {
      id: 'logistique',
      label: 'LOGISTIQUE',
      sublabel: 'VAISSELLE',
      secondary: true,
      x: 14.6,
      y: 0.4,
      w: 4.3,
      h: 9.2,
      solid: true,
      category: 'service',
    },
    {
      id: 'bar-tri',
      label: 'BAR À TRI',
      secondary: true,
      x: 14.6,
      y: 9.6,
      w: 4.3,
      h: 3.4,
      solid: true,
      category: 'service',
    },
    {
      id: 'ligne-traiteur',
      label: 'LIGNE',
      secondary: true,
      x: 1.4,
      y: 13.0,
      w: 13.2,
      h: 2.8,
      solid: false,
      dashed: true,
      category: 'queue',
    },
    {
      id: 'podium',
      label: 'PODIUM',
      shortLabel: 'PODIUM',
      sublabel: '79 m²',
      x: 0.4,
      y: 20.6,
      w: 9.2,
      h: 14.2,
      solid: true,
      category: 'stage',
      capacityKey: 'podium',
    },
    {
      id: 'prepa-podium',
      label: 'PRÉPA',
      sublabel: '27 m²',
      secondary: true,
      x: 0.4,
      y: 34.8,
      w: 3.8,
      h: 12.8,
      solid: true,
      category: 'stage',
    },
    {
      id: 'bar-terroir',
      label: 'BAR DU TERROIR',
      shortLabel: 'BAR',
      sublabel: '168 m²',
      x: 4.2,
      y: 31.8,
      w: 13.2,
      h: 15.8,
      solid: true,
      category: 'bar',
      capacityKey: 'bar',
    },
    {
      id: 'mullers',
      label: "MÜLLER'S FACTORY",
      shortLabel: "MÜLLER'S",
      sublabel: '27 m²',
      x: 32.0,
      y: 1.0,
      w: 12.2,
      h: 4.4,
      solid: true,
      category: 'food',
      capacityKey: 'mullers',
    },
    {
      id: 'ligne-mullers',
      label: 'LIGNE',
      secondary: true,
      x: 33.2,
      y: 5.4,
      w: 11.0,
      h: 2.6,
      solid: false,
      dashed: true,
      category: 'queue',
    },
    {
      id: 'e2',
      label: 'E2',
      shortLabel: 'E2',
      sublabel: '36 m²',
      x: 45.4,
      y: 0.4,
      w: 8.2,
      h: 7.4,
      solid: true,
      category: 'stairs',
    },
    {
      id: 'palier-e2',
      label: 'PALIER E2',
      secondary: true,
      x: 45.4,
      y: 7.8,
      w: 8.2,
      h: 2.6,
      solid: false,
      dashed: true,
      category: 'stairs',
    },
    {
      id: 'regie',
      label: 'RÉGIE',
      secondary: true,
      x: 48.2,
      y: 22.0,
      w: 4.6,
      h: 4.8,
      solid: true,
      dashed: true,
      category: 'tech',
    },
    {
      id: 'services',
      label: 'SERVICES',
      shortLabel: 'SERVICES',
      sublabel: '39 m²',
      x: 31.4,
      y: 42.6,
      w: 14.0,
      h: 5.0,
      solid: true,
      category: 'service',
      capacityKey: 'services',
    },
    {
      id: 'palier-e1',
      label: 'PALIER E1',
      secondary: true,
      x: 45.4,
      y: 37.6,
      w: 8.2,
      h: 2.6,
      solid: false,
      dashed: true,
      category: 'stairs',
    },
    {
      id: 'e1',
      label: 'E1',
      shortLabel: 'E1',
      sublabel: '36 m²',
      x: 45.4,
      y: 40.2,
      w: 8.2,
      h: 7.4,
      solid: true,
      category: 'stairs',
    },
  ];
}

function createBenches(preset: LayoutPresetId): BenchBlock[] {
  const benches: BenchBlock[] = [];

  // Left block (4 vertical columns between Podium and main N-S axis)
  const leftCols = 4;
  for (let c = 0; c < leftCols; c++) {
    const active = preset !== 'open-bar';
    benches.push({
      id: `bench-L-${c}`,
      x: 11.4 + c * 2.35,
      y: 19.8,
      w: 1.25,
      h: 7.8,
      active,
      segments: 2,
      capacity: 16,
      orientation: 'vertical',
    });
  }

  if (preset === 'horizontal') {
    // Reoriented horizontal rows in the central-right zone to test east-west flow
    const rows = [
      { y: 12.2, cols: 4 },
      { y: 15.2, cols: 4 },
      { y: 20.0, cols: 3 },
      { y: 23.2, cols: 3 },
      { y: 26.4, cols: 3 },
      { y: 31.0, cols: 4 },
      { y: 34.0, cols: 4 },
    ];
    rows.forEach((row, rIdx) => {
      for (let c = 0; c < row.cols; c++) {
        benches.push({
          id: `bench-H-${rIdx}-${c}`,
          x: 27.2 + c * 6.2,
          y: row.y,
          w: 4.8,
          h: 1.3,
          active: true,
          segments: 2,
          capacity: 18,
          orientation: 'horizontal',
        });
      }
    });
    return benches;
  }

  // Standard 3-band × 9-column grid faithful to _docs/plan.jpg
  const bands = [
    { key: 'T', y: 11.8, h: 6.2, segs: 2, cols: 9 },
    { key: 'M', y: 19.6, h: 8.6, segs: 3, cols: 8 }, // 9th col occupied by Régie
    { key: 'B', y: 30.0, h: 6.2, segs: 2, cols: 9 },
  ];

  for (const band of bands) {
    for (let c = 0; c < band.cols; c++) {
      let active = true;
      if (preset === 'wide-aisle' && (c === 3 || c === 4)) {
        active = false;
      }
      if (preset === 'open-bar' && band.key === 'B' && c <= 1) {
        active = false;
      }
      benches.push({
        id: `bench-${band.key}-${c}`,
        x: 26.8 + c * 2.78,
        y: band.y,
        w: 1.25,
        h: band.h,
        active,
        segments: band.segs,
        capacity: band.segs * 8,
        orientation: 'vertical',
      });
    }
  }

  return benches;
}

export function createFloorplan(preset: LayoutPresetId = 'reference'): Floorplan {
  const structures = createBaseStructures();
  const benches = createBenches(preset);

  const doors: DoorSpec[] = [
    {
      id: 'consulat',
      label: 'CONSULAT',
      x: 25.8,
      y: 0.0,
      width: 4.8,
      maxThroughputPerMin: 44,
      side: 'north',
    },
    {
      id: 'place_neuve',
      label: 'PLACE NEUVE',
      x: 22.0,
      y: TENT_HEIGHT,
      width: 4.8,
      maxThroughputPerMin: 44,
      side: 'south',
    },
  ];

  const infoPoints: Point2D[] = [
    { x: 21.8, y: 6.2 },
    { x: 20.2, y: 37.8 },
  ];

  const targets: Record<DestinationId, Rect[]> = {
    consulat: [{ x: 23.6, y: 0.4, w: 4.4, h: 1.6 }],
    place_neuve: [{ x: 19.8, y: TENT_HEIGHT - 2.0, w: 4.4, h: 1.6 }],
    e2: [{ x: 45.6, y: 8.0, w: 7.6, h: 2.2 }],
    e1: [{ x: 45.6, y: 37.8, w: 7.6, h: 2.2 }],
    traiteur: [{ x: 1.8, y: 13.2, w: 12.4, h: 2.4 }],
    mullers: [{ x: 33.4, y: 5.6, w: 10.6, h: 2.2 }],
    bar: [
      { x: 17.8, y: 32.2, w: 3.4, h: 13.4 },
      { x: 9.8, y: 29.2, w: 7.8, h: 2.2 },
    ],
    podium: [{ x: 9.9, y: 21.2, w: 1.4, h: 9.5 }],
    benches: [
      { x: 26.8, y: 11.8, w: 23.5, h: 24.4 },
      { x: 11.4, y: 19.8, w: 8.8, h: 7.8 },
    ],
    services: [{ x: 32.0, y: 40.4, w: 12.6, h: 1.8 }],
  };

  return {
    width: TENT_WIDTH,
    height: TENT_HEIGHT,
    preset,
    presetLabel: PRESET_LABELS[preset],
    structures,
    benches,
    doors,
    infoPoints,
    targets,
  };
}

export function getBenchSeatPoints(floorplan: Floorplan): BenchSeatPoint[] {
  const pts: BenchSeatPoint[] = [];
  floorplan.benches.forEach((b, benchIndex) => {
    if (!b.active) return;
    if (b.orientation === 'vertical') {
      const steps = Math.max(3, b.segments * 2);
      for (let i = 0; i < steps; i++) {
        const y = b.y + ((i + 0.5) / steps) * b.h;
        pts.push({ x: b.x - 0.35, y, benchIndex });
        pts.push({ x: b.x + b.w + 0.35, y, benchIndex });
      }
    } else {
      const steps = 4;
      for (let i = 0; i < steps; i++) {
        const x = b.x + ((i + 0.5) / steps) * b.w;
        pts.push({ x, y: b.y - 0.35, benchIndex });
        pts.push({ x, y: b.y + b.h + 0.35, benchIndex });
      }
    }
  });
  return pts;
}

export function getTotalBenchCapacity(floorplan: Floorplan): number {
  let sum = 0;
  for (const b of floorplan.benches) {
    if (b.active) sum += b.capacity;
  }
  return sum;
}

export function hitTestBench(floorplan: Floorplan, wx: number, wy: number): BenchBlock | null {
  for (const b of floorplan.benches) {
    const pad = 0.45;
    if (wx >= b.x - pad && wx <= b.x + b.w + pad && wy >= b.y - pad && wy <= b.y + b.h + pad) {
      return b;
    }
  }
  return null;
}
