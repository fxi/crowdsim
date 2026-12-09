import { describe, expect, it } from 'vitest';
import {
  TOTAL_MINUTES,
  buildEscaladeTimeline,
  sampleTimelineAt,
} from '../data/escaladeModel';
import { CrowdSimulation, DEFAULT_SIM_PARAMS } from './crowdSim';
import { LayoutPresetId, createFloorplan } from './floorplan';
import { ALL_DESTINATIONS, buildFlowFields, sampleFlowVector } from './flowField';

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
      standWaitSec: 2.0,
      seatDurationSec: 4.0,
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
    expect(sim.metrics.fluidity).toBeGreaterThan(0);
    expect(sim.metrics.fluidity).toBeLessThanOrEqual(100);
    expect(Number.isFinite(sim.metrics.maxDensity)).toBe(true);
    expect(Number.isFinite(sim.metrics.peakPressure)).toBe(true);
    expect(sim.metrics.peakPressure).toBeGreaterThanOrEqual(0);
  });
});
