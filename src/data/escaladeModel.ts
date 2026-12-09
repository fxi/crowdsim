export type ZoneKey =
  | 'stairs'
  | 'traiteur'
  | 'mullers'
  | 'benches'
  | 'bar'
  | 'podium'
  | 'services';

export interface MacroSample {
  /** Minute index in [0, 2880) — 3 days × 16h (08:00–24:00) */
  t: number;
  dayIndex: 0 | 1 | 2;
  /** Hour of day in [8, 24) */
  hourOfDay: number;
  /** Total entries per minute */
  inflow: number;
  inflowConsulat: number;
  inflowPlaceNeuve: number;
  /** Total exits per minute */
  outflow: number;
  /** Current total stock inside the RDC tent */
  stock: number;
  /** Cumulative entries for the current day */
  cumulativeDayEntries: number;
  /** Target spatial distribution across zones (sums to 1) */
  zoneShares: Record<ZoneKey, number>;
  /** Estimated stock per zone */
  zoneStocks: Record<ZoneKey, number>;
}

export interface TimelineEvent {
  t: number;
  dayIndex: 0 | 1 | 2;
  label: string;
  shortLabel: string;
}

export const DAY_NAMES = ['VENDREDI', 'SAMEDI', 'DIMANCHE'] as const;
export const DAY_SHORT = ['VEN', 'SAM', 'DIM'] as const;
export const MINUTES_PER_DAY = 16 * 60; // 08:00 to 24:00
export const TOTAL_MINUTES = 3 * MINUTES_PER_DAY; // 2880

export const TIMELINE_EVENTS: TimelineEvent[] = [
  { t: 106, dayIndex: 0, label: 'Ouverture & rodage tente', shortLabel: 'RODAGE' },
  { t: 540, dayIndex: 0, label: 'Retrait dossards · pic afterwork', shortLabel: 'DOSSARDS' },
  { t: 1080, dayIndex: 1, label: 'Départ courses adultes', shortLabel: 'ADULTES' },
  { t: 1230, dayIndex: 1, label: 'Rush midi · Restauration', shortLabel: 'MIDI SAM' },
  { t: 1620, dayIndex: 1, label: 'Course de la Marmite', shortLabel: 'MARMITE' },
  { t: 1770, dayIndex: 1, label: 'Pic Bar du Terroir & Podium', shortLabel: 'SOIRÉE' },
  { t: 1980, dayIndex: 2, label: 'Courses parents-enfants & jeunes', shortLabel: 'JEUNES' },
  { t: 2220, dayIndex: 2, label: 'Rush familial · Midi', shortLabel: 'MIDI DIM' },
  { t: 2370, dayIndex: 2, label: 'Escaladélite & remises des prix', shortLabel: 'ÉLITE' },
];

function gaussian(x: number, mu: number, sigma: number): number {
  const z = (x - mu) / sigma;
  return Math.exp(-0.5 * z * z);
}

function rawInflowRate(dayIndex: number, hour: number): number {
  if (dayIndex === 0) {
    // Vendredi: rodage, retrait dossards, afterwork (~2,600 entries, benchmark ~1,745 mid-day)
    const morning = 1.6 * gaussian(hour, 10.5, 1.8);
    const lunch = 3.2 * gaussian(hour, 12.8, 1.3);
    const bibs = 5.8 * gaussian(hour, 17.5, 1.7);
    const evening = 2.6 * gaussian(hour, 20.3, 1.5);
    const taper = hour > 22.2 ? Math.max(0, 1 - (hour - 22.2) / 1.1) : 1;
    return (0.25 + morning + lunch + bibs + evening) * taper;
  }

  if (dayIndex === 1) {
    // Samedi: courses adultes, Walking, Course de la Marmite (~20,500 entries)
    const morning = 26 * gaussian(hour, 11.2, 1.5);
    const lunch = 34 * gaussian(hour, 13.0, 1.4);
    const afternoon = 22 * gaussian(hour, 16.0, 1.6);
    const marmite = 44 * gaussian(hour, 19.6, 1.55);
    const lateBar = 18 * gaussian(hour, 21.8, 1.1);
    const taper = hour > 22.8 ? Math.max(0, 1 - (hour - 22.8) / 0.85) : 1;
    return (1.2 + morning + lunch + afternoon + marmite + lateBar) * taper;
  }

  // Dimanche: courses jeunes / parents-enfants, Escaladélite (~15,800 entries)
  const early = 28 * gaussian(hour, 10.6, 1.3);
  const lunch = 38 * gaussian(hour, 12.8, 1.45);
  const elite = 24 * gaussian(hour, 15.6, 1.5);
  const closing = 6 * gaussian(hour, 18.0, 1.0);
  const taper = hour > 19.2 ? Math.max(0, 1 - (hour - 19.2) / 2.2) : 1;
  return (0.8 + early + lunch + elite + closing) * taper;
}

function consulatShare(dayIndex: number, hour: number): number {
  // Consulat (North) connects directly to Parc des Bastions finish & Vieille-Ville
  if (dayIndex === 0) return 0.48 + 0.08 * gaussian(hour, 18.0, 2.0);
  if (dayIndex === 1) return 0.56 + 0.10 * gaussian(hour, 13.0, 2.5) + 0.08 * gaussian(hour, 20.0, 2.0);
  return 0.58 + 0.09 * gaussian(hour, 12.5, 2.2);
}

function meanDwellMinutes(dayIndex: number, hour: number): number {
  if (dayIndex === 0) {
    return 18 + 16 * gaussian(hour, 13.0, 1.8) + 28 * gaussian(hour, 19.5, 2.2);
  }
  if (dayIndex === 1) {
    return 24 + 26 * gaussian(hour, 13.0, 2.0) + 34 * gaussian(hour, 20.5, 2.2);
  }
  return 26 + 28 * gaussian(hour, 13.0, 2.1) + 14 * gaussian(hour, 16.0, 1.5);
}

function computeZoneShares(dayIndex: number, hour: number): Record<ZoneKey, number> {
  const isFri = dayIndex === 0;
  const isSat = dayIndex === 1;

  const stairs =
    (isFri ? 0.48 : 0.34) * gaussian(hour, 11.0, 3.6) +
    (isFri ? 0.24 : 0.14) * gaussian(hour, 16.5, 2.5) +
    0.07;

  const traiteur =
    0.04 +
    (isFri ? 0.12 : 0.24) * gaussian(hour, 12.7, 1.35) +
    (isSat ? 0.23 : 0.08) * gaussian(hour, 19.4, 1.45);

  const mullers =
    0.04 +
    0.11 * gaussian(hour, 11.2, 2.2) +
    0.09 * gaussian(hour, 15.8, 2.1);

  const benches =
    0.14 +
    (isFri ? 0.14 : 0.32) * gaussian(hour, 13.2, 1.8) +
    (isSat ? 0.26 : 0.10) * gaussian(hour, 20.0, 1.8);

  const bar =
    0.04 +
    (isFri ? 0.28 : 0.12) * gaussian(hour, 18.8, 2.2) +
    (isSat ? 0.44 : 0.16) * gaussian(hour, 21.4, 1.85);

  const podium =
    0.03 +
    (isSat ? 0.16 : 0.11) * gaussian(hour, 14.0, 1.2) +
    (isSat ? 0.22 : 0.15) * gaussian(hour, 17.5, 1.3) +
    (isSat ? 0.20 : 0.04) * gaussian(hour, 21.2, 1.3);

  const services = 0.05 + 0.03 * gaussian(hour, 12.0, 3.0);

  const sum = stairs + traiteur + mullers + benches + bar + podium + services;
  return {
    stairs: stairs / sum,
    traiteur: traiteur / sum,
    mullers: mullers / sum,
    benches: benches / sum,
    bar: bar / sum,
    podium: podium / sum,
    services: services / sum,
  };
}

export interface EscaladeTimeline {
  samples: MacroSample[];
  maxStock: number;
  maxInflow: number;
  dayTotals: [number, number, number];
}

export function buildEscaladeTimeline(): EscaladeTimeline {
  const samples: MacroSample[] = [];
  let stock = 0;
  let maxStock = 1;
  let maxInflow = 1;
  const dayTotals: [number, number, number] = [0, 0, 0];

  for (let t = 0; t < TOTAL_MINUTES; t++) {
    const dayIndex = Math.floor(t / MINUTES_PER_DAY) as 0 | 1 | 2;
    const minInDay = t % MINUTES_PER_DAY;
    const hourOfDay = 8 + minInDay / 60;

    if (minInDay === 0) {
      stock = 0;
    }

    const inflow = rawInflowRate(dayIndex, hourOfDay);
    const cShare = consulatShare(dayIndex, hourOfDay);
    const inflowConsulat = inflow * cShare;
    const inflowPlaceNeuve = inflow * (1 - cShare);

    // Closing flush after 23:05 so the tent empties cleanly before midnight
    let dwell = meanDwellMinutes(dayIndex, hourOfDay);
    if (hourOfDay > 23.0) {
      const flushFactor = Math.max(0.12, 1 - (hourOfDay - 23.0) * 0.95);
      dwell *= flushFactor;
    }

    const outflow = Math.min(stock + inflow, stock / Math.max(2.5, dwell));
    stock = Math.max(0, stock + inflow - outflow);

    dayTotals[dayIndex] += inflow;
    if (stock > maxStock) maxStock = stock;
    if (inflow > maxInflow) maxInflow = inflow;

    const zoneShares = computeZoneShares(dayIndex, hourOfDay);
    const zoneStocks: Record<ZoneKey, number> = {
      stairs: stock * zoneShares.stairs,
      traiteur: stock * zoneShares.traiteur,
      mullers: stock * zoneShares.mullers,
      benches: stock * zoneShares.benches,
      bar: stock * zoneShares.bar,
      podium: stock * zoneShares.podium,
      services: stock * zoneShares.services,
    };

    samples.push({
      t,
      dayIndex,
      hourOfDay,
      inflow,
      inflowConsulat,
      inflowPlaceNeuve,
      outflow,
      stock,
      cumulativeDayEntries: dayTotals[dayIndex],
      zoneShares,
      zoneStocks,
    });
  }

  return { samples, maxStock, maxInflow, dayTotals };
}

export function sampleTimelineAt(timeline: EscaladeTimeline, timeMin: number): MacroSample {
  const clamped = Math.max(0, Math.min(TOTAL_MINUTES - 1.001, timeMin));
  const i0 = Math.floor(clamped);
  const i1 = Math.min(TOTAL_MINUTES - 1, i0 + 1);
  const f = clamped - i0;
  const a = timeline.samples[i0];
  const b = timeline.samples[i1];

  if (f < 0.001 || a.dayIndex !== b.dayIndex) return a;

  const lerp = (u: number, v: number) => u + (v - u) * f;
  const zoneShares: Record<ZoneKey, number> = {
    stairs: lerp(a.zoneShares.stairs, b.zoneShares.stairs),
    traiteur: lerp(a.zoneShares.traiteur, b.zoneShares.traiteur),
    mullers: lerp(a.zoneShares.mullers, b.zoneShares.mullers),
    benches: lerp(a.zoneShares.benches, b.zoneShares.benches),
    bar: lerp(a.zoneShares.bar, b.zoneShares.bar),
    podium: lerp(a.zoneShares.podium, b.zoneShares.podium),
    services: lerp(a.zoneShares.services, b.zoneShares.services),
  };
  const stock = lerp(a.stock, b.stock);

  return {
    t: clamped,
    dayIndex: a.dayIndex,
    hourOfDay: lerp(a.hourOfDay, b.hourOfDay),
    inflow: lerp(a.inflow, b.inflow),
    inflowConsulat: lerp(a.inflowConsulat, b.inflowConsulat),
    inflowPlaceNeuve: lerp(a.inflowPlaceNeuve, b.inflowPlaceNeuve),
    outflow: lerp(a.outflow, b.outflow),
    stock,
    cumulativeDayEntries: lerp(a.cumulativeDayEntries, b.cumulativeDayEntries),
    zoneShares,
    zoneStocks: {
      stairs: stock * zoneShares.stairs,
      traiteur: stock * zoneShares.traiteur,
      mullers: stock * zoneShares.mullers,
      benches: stock * zoneShares.benches,
      bar: stock * zoneShares.bar,
      podium: stock * zoneShares.podium,
      services: stock * zoneShares.services,
    },
  };
}

export function formatSimClock(timeMin: number): {
  dayName: string;
  dayShort: string;
  clock: string;
  full: string;
} {
  const clamped = Math.max(0, Math.min(TOTAL_MINUTES - 0.01, timeMin));
  const dayIndex = Math.floor(clamped / MINUTES_PER_DAY) as 0 | 1 | 2;
  const minInDay = Math.floor(clamped % MINUTES_PER_DAY);
  const h = 8 + Math.floor(minInDay / 60);
  const m = minInDay % 60;
  const hh = String(h).padStart(2, '0');
  const mm = String(m).padStart(2, '0');
  return {
    dayName: DAY_NAMES[dayIndex],
    dayShort: DAY_SHORT[dayIndex],
    clock: `${hh}h${mm}`,
    full: `${DAY_NAMES[dayIndex]} · ${hh}h${mm}`,
  };
}
