import { describe, expect, it } from 'vitest';
import {
  MacroSample,
  TOTAL_MINUTES,
  buildEscaladeTimeline,
  sampleTimelineAt,
} from '../data/escaladeModel';
import { CrowdSimulation, DEFAULT_SIM_PARAMS, MAX_AGENTS } from './crowdSim';
import { LayoutPresetId, STAND_CAPACITIES, createFloorplan } from './floorplan';
import {
  ALL_DESTINATIONS,
  DEST_INDEX,
  buildFlowFields,
  getAccessibleBenchSeatPoints,
  hasLineOfSight,
  isPointBlocked,
  sampleFlowVector,
} from './flowField';

function makeTestSample(
  overrides: Partial<MacroSample> & { zoneShares?: MacroSample['zoneShares'] },
): MacroSample {
  const defaultShares: MacroSample['zoneShares'] = {
    stairs: 0.1,
    traiteur: 0.2,
    mullers: 0.15,
    benches: 0.35,
    bar: 0.1,
    podium: 0.05,
    services: 0.05,
  };
  const zoneShares = overrides.zoneShares ?? defaultShares;
  const stock = overrides.stock ?? 100;
  return {
    t: overrides.t ?? 1200,
    dayIndex: overrides.dayIndex ?? 1,
    hourOfDay: overrides.hourOfDay ?? 12,
    inflow: overrides.inflow ?? 0,
    inflowConsulat: overrides.inflowConsulat ?? 0,
    inflowPlaceNeuve: overrides.inflowPlaceNeuve ?? 0,
    outflow: overrides.outflow ?? 0,
    stock,
    cumulativeDayEntries: overrides.cumulativeDayEntries ?? 0,
    zoneShares,
    zoneStocks: overrides.zoneStocks ?? {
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

describe('Escalade systemic model', () => {
  it('generates 48h timeline with realistic 3-day peaks and non-negative stock', () => {
    const tl = buildEscaladeTimeline();
    expect(tl.samples).toHaveLength(TOTAL_MINUTES);
    expect(tl.dayTotals[0]).toBeGreaterThan(1500);
    expect(tl.dayTotals[1]).toBeGreaterThan(tl.dayTotals[0] * 4);
    expect(tl.dayTotals[2]).toBeGreaterThan(tl.dayTotals[0] * 3);

    for (const s of tl.samples) {
      expect(s.stock).toBeGreaterThanOrEqual(0);
      const sumShares =
        s.zoneShares.stairs +
        s.zoneShares.traiteur +
        s.zoneShares.mullers +
        s.zoneShares.benches +
        s.zoneShares.bar +
        s.zoneShares.podium +
        s.zoneShares.services;
      expect(sumShares).toBeCloseTo(1, 5);
    }
  });
});

describe('Floorplan & Flow Fields', () => {
  const presets: LayoutPresetId[] = ['reference', 'wide-aisle', 'horizontal', 'open-bar'];

  it.each(presets)('connects entrances to all destinations in preset %s', (preset) => {
    const fp = createFloorplan(preset);
    const fields = buildFlowFields(fp);

    for (const dest of ALL_DESTINATIONS) {
      const [, , dConsulat] = sampleFlowVector(fields, dest, 25.8, 1.5);
      const [, , dPlaceNeuve] = sampleFlowVector(fields, dest, 22.0, fp.height - 1.5);
      expect(dConsulat).toBeLessThan(1e6);
      expect(dPlaceNeuve).toBeLessThan(1e6);
    }
  });
});

describe('CrowdSimulation (Boids + Helbing Pressure)', () => {
  it('scrubs, steps with flocking & computes finite density/pressure under fast timelapse', () => {
    const tl = buildEscaladeTimeline();
    const fp = createFloorplan('reference');
    const fields = buildFlowFields(fp);
    const sim = new CrowdSimulation(fp, fields);

    const params = {
      ...DEFAULT_SIM_PARAMS,
      standWaitMin: 5,
      seatDurationMin: 12,
      flockingStrength: 1.0,
      speedMultiplier: 17280, // 10s full-48h timelapse speed
    };

    const satNoon = sampleTimelineAt(tl, 1200);
    sim.scrubTo(satNoon, params);
    expect(sim.getActiveCount()).toBeGreaterThan(200);

    for (let i = 0; i < 90; i++) {
      const t = (1200 + i * 4.8) % TOTAL_MINUTES;
      sim.step(1 / 60, sampleTimelineAt(tl, t), params);
    }

    expect(sim.metrics.activeAgents).toBeGreaterThan(200);
    expect(sim.metrics.seatedAgents).toBeGreaterThan(20);
    expect(sim.metrics.benchCapacity).toBeGreaterThan(300);
    expect(sim.metrics.benchFillPct).toBeGreaterThanOrEqual(0);
    expect(sim.metrics.benchFillPct).toBeLessThanOrEqual(100);
    expect(sim.metrics.fluidity).toBeGreaterThan(0);
    expect(sim.metrics.fluidity).toBeLessThanOrEqual(100);
    expect(Number.isFinite(sim.metrics.maxDensity)).toBe(true);
    expect(Number.isFinite(sim.metrics.peakPressure)).toBe(true);
    expect(sim.metrics.peakPressure).toBeGreaterThanOrEqual(0);
  });

  it('builds external entrance pressure when door conductance is restricted', () => {
    const tl = buildEscaladeTimeline();
    const fp = createFloorplan('reference');
    const fields = buildFlowFields(fp);
    const sim = new CrowdSimulation(fp, fields);

    const satPeak = sampleTimelineAt(tl, 1230);
    const tightDoorParams = {
      ...DEFAULT_SIM_PARAMS,
      doorConductance: 0.25,
      capacityScale: 0.6,
    };
    sim.scrubTo(satPeak, tightDoorParams);
    for (let i = 0; i < 60; i++) {
      sim.step(1 / 60, satPeak, tightDoorParams);
    }

    expect(sim.metrics.extPressureConsulat + sim.metrics.extPressurePlaceNeuve).toBeGreaterThan(0);
    expect(sim.metrics.benchFillPct).toBeGreaterThan(0);
  });

  it.each(['reference', 'wide-aisle', 'horizontal', 'open-bar'] as LayoutPresetId[])(
    'places all bench seat points on unblocked, reachable cells in preset %s',
    (preset) => {
      const fp = createFloorplan(preset);
      const fields = buildFlowFields(fp);
      const seats = getAccessibleBenchSeatPoints(fp, fields);

      const seatsPerBench = new Map<number, number>();
      for (const pt of seats) {
        expect(isPointBlocked(fields, pt.x, pt.y)).toBe(false);
        const c = Math.floor(pt.x / fields.cellSize);
        const r = Math.floor(pt.y / fields.cellSize);
        const idx = r * fields.cols + c;
        const reachable =
          fields.distances.consulat[idx] < 1e8 || fields.distances.place_neuve[idx] < 1e8;
        expect(reachable).toBe(true);
        seatsPerBench.set(pt.benchIndex, (seatsPerBench.get(pt.benchIndex) ?? 0) + 1);
      }

      fp.benches.forEach((b, idx) => {
        if (b.active) {
          expect(seatsPerBench.get(idx) ?? 0).toBeGreaterThan(0);
        }
      });
    },
  );

  it('routes a single agent around an intervening table to its reserved bench, sits, and releases counters', () => {
    const fp = createFloorplan('reference');
    const fields = buildFlowFields(fp);

    const benchL2Idx = fp.benches.findIndex((b) => b.id === 'bench-L-2');
    expect(benchL2Idx).toBeGreaterThanOrEqual(0);

    const benchesOnlySample = makeTestSample({
      stock: 1,
      zoneShares: {
        stairs: 0,
        traiteur: 0,
        mullers: 0,
        benches: 1,
        bar: 0,
        podium: 0,
        services: 0,
      },
    });

    // Temporarily keep only bench-L-2 and bench-L-3 active so agent reserves bench-L-2 while bench-L-3 blocks straight line
    // Actually keep ALL benches active, and only keep bench-L-2 with seats via capacity, or simply scrubTo with 1 agent
    // and check after placing it at (20.25, 24.675) with bench-L-2 reserved:
    const fpTwo = createFloorplan('reference');
    // Keep bench-L-3 active as obstacle, disable all others except bench-L-2 and bench-L-3,
    // and fill bench-L-3? Even simpler: keep all benches active and find the first seed or disable all except L-2 & L-3.
    const seatsL2 = getAccessibleBenchSeatPoints(fp, fields).filter(
      (p) => p.benchIndex === benchL2Idx,
    );
    expect(seatsL2.length).toBeGreaterThan(0);

    // Put all benches inactive except bench-L-2 (target) and bench-L-3 (blocking obstacle)
    const benchL3Idx = fpTwo.benches.findIndex((b) => b.id === 'bench-L-3');
    fpTwo.benches.forEach((b, idx) => {
      b.active = idx === benchL2Idx || idx === benchL3Idx;
    });
    const fieldsTwo = buildFlowFields(fpTwo);
    const simTwo = new CrowdSimulation(fpTwo, fieldsTwo);

    // Force agent 0 to reserve bench-L-2 by setting bench-L-3 inactive during scrubTo? No, keep both active and
    // verify with direct test params: make bench-L-2 the only bench with capacity during scrubTo? Better:
    // keep both active, scrubTo with stock=1 (params.exaggeration=0.55 -> 1 agent), if it picked L-3 retry with L-3 temporarily inactive then reactivate L-3!
    fpTwo.benches[benchL3Idx].active = false;
    const fieldsInit = buildFlowFields(fpTwo);
    simTwo.setFloorplan(fpTwo, fieldsInit, DEFAULT_SIM_PARAMS);
    simTwo.scrubTo(benchesOnlySample, { ...DEFAULT_SIM_PARAMS, exaggeration: 0.55 });
    // Now reactivate bench-L-3 as a solid obstacle between (20.25, 24.675) and bench-L-2
    fpTwo.benches[benchL3Idx].active = true;
    const fieldsBlocked = buildFlowFields(fpTwo);
    simTwo.setFloorplan(fpTwo, fieldsBlocked, { ...DEFAULT_SIM_PARAMS, exaggeration: 0.55 });

    expect(simTwo.getActiveCount()).toBe(1);
    expect(simTwo.getClaimedBench(0)).toBe(benchL2Idx);
    // Place walker on east side of bench-L-3, aiming at bench-L-2 on the west side of bench-L-3
    simTwo.state[0] = 1;
    simTwo.x[0] = 20.25;
    simTwo.y[0] = 24.675;
    simTwo.prevX[0] = 20.25;
    simTwo.prevY[0] = 24.675;
    simTwo.anchorX[0] = 15.75;
    simTwo.anchorY[0] = 24.675;
    // Sync seated count to 0 since we manually placed agent 0 walking
    const seatedArr = simTwo.getBenchSeatedCounts();
    seatedArr[benchL2Idx] = 0;

    // Verify straight line is indeed blocked by bench-L-3
    expect(hasLineOfSight(fieldsBlocked, 20.25, 24.675, 15.75, 24.675)).toBe(false);

    const testParams = {
      ...DEFAULT_SIM_PARAMS,
      exaggeration: 0.55,
      seatDurationMin: 5,
    };

    let everSeated = false;
    let releasedAfterMeal = false;
    for (let step = 0; step < 1800; step++) {
      simTwo.step(1 / 60, benchesOnlySample, testParams);
      if (simTwo.state[0] === 2 && simTwo.getClaimedBench(0) === benchL2Idx) {
        everSeated = true;
        expect(simTwo.getBenchSeatedCounts()[benchL2Idx]).toBe(1);
        expect(simTwo.getBenchReservedCounts()[benchL2Idx]).toBe(1);
      }
      if (
        everSeated &&
        simTwo.getBenchReservedCounts()[benchL2Idx] === 0 &&
        simTwo.getBenchSeatedCounts()[benchL2Idx] === 0
      ) {
        releasedAfterMeal = true;
        break;
      }
    }

    expect(everSeated).toBe(true);
    expect(releasedAfterMeal).toBe(true);
  });

  it('does not validate bench arrival across a solid table at 2m distance', () => {
    const fp = createFloorplan('reference');
    const fields = buildFlowFields(fp);
    // bench-L-3 is at x=18.45..19.70, y=19.8..27.6
    expect(hasLineOfSight(fields, 20.1, 23.7, 18.0, 23.7)).toBe(false);

    const sim = new CrowdSimulation(fp, fields);
    const benchL2Idx = fp.benches.findIndex((b) => b.id === 'bench-L-2');
    const benchesOnlySample = makeTestSample({
      stock: 1,
      zoneShares: {
        stairs: 0,
        traiteur: 0,
        mullers: 0,
        benches: 1,
        bar: 0,
        podium: 0,
        services: 0,
      },
    });
    sim.scrubTo(benchesOnlySample, { ...DEFAULT_SIM_PARAMS, exaggeration: 0.55 });
    sim.state[0] = 1;
    sim.x[0] = 20.1;
    sim.y[0] = 23.7;
    sim.anchorX[0] = 18.0;
    sim.anchorY[0] = 23.7;
    // Even if benchL2Idx is claimed, 2.1m across bench-L-3 must NOT immediately sit
    expect(benchL2Idx).toBeGreaterThanOrEqual(0);
    sim.step(1 / 60, benchesOnlySample, { ...DEFAULT_SIM_PARAMS, exaggeration: 0.55 });
    expect(sim.state[0]).toBe(1);
  });

  it('admits agents through doors consistently at 30, 60, and 120 FPS and respects doorConductance', () => {
    const fp = createFloorplan('reference');
    const fields = buildFlowFields(fp);

    const lowStockSample = makeTestSample({
      t: 600,
      dayIndex: 0,
      hourOfDay: 18,
      stock: 20,
    });

    const demandSample = makeTestSample({
      t: 600,
      dayIndex: 0,
      hourOfDay: 18,
      stock: 900,
      inflow: 50,
      inflowConsulat: 28,
      inflowPlaceNeuve: 22,
    });

    const runAtFps = (fps: number, doorConductance: number) => {
      const sim = new CrowdSimulation(fp, fields);
      const params = { ...DEFAULT_SIM_PARAMS, doorConductance };
      sim.scrubTo(lowStockSample, params);
      const steps = fps * 2; // 2 real seconds
      for (let i = 0; i < steps; i++) {
        sim.step(1 / fps, demandSample, params);
      }
      return sim.getPortalEntryCounts();
    };

    const e30 = runAtFps(30, 1.0);
    const e60 = runAtFps(60, 1.0);
    const e120 = runAtFps(120, 1.0);
    const e60Low = runAtFps(60, 0.25);

    // All framerates must admit through BOTH doors and stairs
    for (const res of [e30, e60, e120]) {
      expect(res.consulat).toBeGreaterThan(20);
      expect(res.placeNeuve).toBeGreaterThan(20);
      expect(res.stairs).toBeGreaterThan(5);
    }

    // Total door entries should be consistent across 30/60/120 FPS (within 20%)
    const doors30 = e30.consulat + e30.placeNeuve;
    const doors60 = e60.consulat + e60.placeNeuve;
    const doors120 = e120.consulat + e120.placeNeuve;
    expect(Math.abs(doors60 - doors30) / doors60).toBeLessThan(0.2);
    expect(Math.abs(doors120 - doors60) / doors60).toBeLessThan(0.2);

    // Lowering doorConductance to 0.25 must substantially reduce door admissions
    const doors60Low = e60Low.consulat + e60Low.placeNeuve;
    expect(doors60Low).toBeLessThan(doors60 * 0.5);
  });

  it('enforces stand capacity with a waiting queue (state 3) instead of serving overflow agents', () => {
    const fp = createFloorplan('reference');
    const fields = buildFlowFields(fp);
    const sim = new CrowdSimulation(fp, fields);

    const barOnlySample = makeTestSample({
      stock: 400,
      zoneShares: {
        stairs: 0,
        traiteur: 0,
        mullers: 0,
        benches: 0,
        bar: 1,
        podium: 0,
        services: 0,
      },
    });

    const params = {
      ...DEFAULT_SIM_PARAMS,
      capacityScale: 0.4,
      standWaitMin: 12,
    };

    const barIdx = 2; // ['traiteur', 'mullers', 'bar', 'podium', 'services']
    const expectedAgentCap = Math.max(
      10,
      Math.round(Math.max(10, Math.round(STAND_CAPACITIES.bar * params.capacityScale)) * 1.85 * params.exaggeration),
    );

    sim.scrubTo(barOnlySample, params);

    let sawQueued = false;
    for (let s = 0; s < 120; s++) {
      sim.step(1 / 60, barOnlySample, params);
      expect(sim.getStandWaitingCounts()[barIdx]).toBeLessThanOrEqual(expectedAgentCap);
      if (sim.getStandQueuedCounts()[barIdx] > 0) {
        sawQueued = true;
      }
    }

    expect(sawQueued).toBe(true);
  });

  it('preserves seated agents on untouched benches in setFloorplan and redirects cleanly when all benches are disabled', () => {
    const tl = buildEscaladeTimeline();
    const fp = createFloorplan('reference');
    const fields = buildFlowFields(fp);
    const sim = new CrowdSimulation(fp, fields);

    const satNoon = sampleTimelineAt(tl, 1200);
    const params = { ...DEFAULT_SIM_PARAMS, capacityScale: 0.7 };
    sim.scrubTo(satNoon, params);

    // Find two benches with seated agents
    const seatedBefore = Array.from(sim.getBenchSeatedCounts());
    const occupiedIndices = seatedBefore
      .map((count, idx) => ({ count, idx }))
      .filter((x) => x.count > 0);
    expect(occupiedIndices.length).toBeGreaterThanOrEqual(2);

    const keepIdx = occupiedIndices[0].idx;
    const keepSeatedBefore = occupiedIndices[0].count;
    const disableIdx = occupiedIndices[1].idx;

    // Disable only disableIdx
    fp.benches[disableIdx].active = false;
    const fieldsAfterOne = buildFlowFields(fp);
    sim.setFloorplan(fp, fieldsAfterOne, params);

    expect(sim.getBenchSeatedCounts()[keepIdx]).toBe(keepSeatedBefore);
    expect(sim.getBenchReservedCounts()[disableIdx]).toBe(0);
    expect(sim.getBenchSeatedCounts()[disableIdx]).toBe(0);

    // Now disable ALL benches
    for (const b of fp.benches) {
      b.active = false;
    }
    const fieldsNone = buildFlowFields(fp);
    sim.setFloorplan(fp, fieldsNone, params);

    for (let i = 0; i < MAX_AGENTS; i++) {
      if (sim.state[i] !== 0) {
        expect(sim.destIdx[i]).not.toBe(DEST_INDEX.benches);
      }
    }

    for (let s = 0; s < 60; s++) {
      sim.step(1 / 60, satNoon, params);
    }
    expect(sim.metrics.benchOccupied).toBe(0);
    expect(sim.metrics.benchCapacity).toBe(0);
  });

  it('maintains healthy bench occupancy over 1200 frames at peak Saturday noon', () => {
    const tl = buildEscaladeTimeline();
    const fp = createFloorplan('reference');
    const fields = buildFlowFields(fp);
    const sim = new CrowdSimulation(fp, fields);

    const satNoon = sampleTimelineAt(tl, 1200);
    sim.scrubTo(satNoon, DEFAULT_SIM_PARAMS);
    for (let i = 0; i < 1200; i++) {
      sim.step(1 / 60, satNoon, DEFAULT_SIM_PARAMS);
    }

    // Previously collapsed to ~5% because walkers got stuck against intervening benches
    expect(sim.metrics.benchFillPct).toBeGreaterThanOrEqual(15);
  });

  it('fills benches and stands realistically during 20s timelapse Sunday peak', () => {
    const tl = buildEscaladeTimeline();
    const fp = createFloorplan('reference');
    const fields = buildFlowFields(fp);
    const sim = new CrowdSimulation(fp, fields);

    const params = {
      ...DEFAULT_SIM_PARAMS,
      exaggeration: 2.2,
      speedMultiplier: 8640, // 48h in 20s
    };

    // Start Sunday 08:00 (t = 1920) and advance 3.5 real seconds (210 frames at 60fps -> ~13:30-16:00)
    let t = 1920;
    sim.scrubTo(sampleTimelineAt(tl, t), params);
    let maxBenchPct = 0;
    let maxTraiteur = 0;
    let maxBar = 0;
    let maxServices = 0;

    for (let f = 0; f < 240; f++) {
      t = (t + ((1 / 60) * params.speedMultiplier) / 60) % TOTAL_MINUTES;
      const sample = sampleTimelineAt(tl, t);
      sim.step(1 / 60, sample, params);
      if (sim.metrics.benchFillPct > maxBenchPct) maxBenchPct = sim.metrics.benchFillPct;
      const tr = Math.round(sim.getStandFillRatio('traiteur') * 100);
      const ba = Math.round(sim.getStandFillRatio('bar') * 100);
      const sv = Math.round(sim.getStandFillRatio('services') * 100);
      if (tr > maxTraiteur) maxTraiteur = tr;
      if (ba > maxBar) maxBar = ba;
      if (sv > maxServices) maxServices = sv;
    }

    expect(maxBenchPct).toBeGreaterThanOrEqual(45);
    expect(maxTraiteur).toBeGreaterThanOrEqual(45);
    expect(maxBar).toBeGreaterThanOrEqual(20);
    expect(maxServices).toBeGreaterThanOrEqual(55);
  });
});
