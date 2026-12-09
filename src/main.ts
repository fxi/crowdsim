import './style.css';
import {
  TOTAL_MINUTES,
  buildEscaladeTimeline,
  sampleTimelineAt,
} from './data/escaladeModel';
import {
  ReelRecordHandle,
  downloadCanvasPng,
  exportPngSequence,
  startWebmRecording,
} from './export/recorder';
import { AspectMode, CadRenderer } from './render/cadRenderer';
import {
  HeatmapMetric,
  HeatmapPalette,
  HeatmapRenderer,
} from './render/heatmapRenderer';
import { ColorMode, ParticleRenderer } from './render/particleRenderer';
import { CrowdSimulation, SimParams } from './sim/crowdSim';
import { LayoutPresetId, createFloorplan, hitTestBench } from './sim/floorplan';
import { buildFlowFields } from './sim/flowField';

// 1. Initialize systemic macro model & floorplan
const timeline = buildEscaladeTimeline();
let floorplan = createFloorplan('reference');
let flowFields = buildFlowFields(floorplan);
const sim = new CrowdSimulation(floorplan, flowFields);

// 2. Initialize renderers
const compositeCanvas = document.getElementById('compositeCanvas') as HTMLCanvasElement;
const compositeCtx = compositeCanvas.getContext('2d')!;
const cadRenderer = new CadRenderer();
const particleRenderer = new ParticleRenderer(1024, 910);
const heatmapRenderer = new HeatmapRenderer();

// 3. Simulation & UI state
const state = {
  timeMin: 1200, // Start at Saturday 12:00
  playing: true,
  speedMultiplier: 8640, // Default: full 48h in 20 seconds for clear global overview
  aspect: '9:16' as AspectMode,
  rotated90: false,
  colorMode: 'mono' as ColorMode,
  heatmapMetric: 'density' as HeatmapMetric,
  heatmapPalette: 'cet-i3' as HeatmapPalette,
  heatmapOpacity: 0.55,
  trailDecay: 0.96,
  intensity: 1.15,
  showFlowVectors: false,
  editMode: false,
  hoveredBenchId: null as string | null,
  isExporting: false,
  simParams: {
    exaggeration: 1.35,
    standWaitSec: 3.2,
    seatDurationSec: 5.5,
    flockingStrength: 0.8,
    speedMultiplier: 8640,
  } as SimParams,
};

function syncSpeedToSim(): void {
  state.simParams.speedMultiplier = state.speedMultiplier;
}
syncSpeedToSim();

let activeRecorder: ReelRecordHandle | null = null;

// Seed initial crowd
sim.scrubTo(sampleTimelineAt(timeline, state.timeMin), state.simParams);

function syncParticleResolution(): void {
  const { width, height } = cadRenderer.getCanvasDimensions(state.aspect);
  const vp = cadRenderer.computePlanViewport(width, height, floorplan, state.aspect, state.rotated90);
  particleRenderer.resize(vp.w, vp.h);
}
syncParticleResolution();

// DOM references
const btnPlay = document.getElementById('btnPlay') as HTMLButtonElement;
const btnReset = document.getElementById('btnReset') as HTMLButtonElement;
const timeSlider = document.getElementById('timeSlider') as HTMLInputElement;
const toggleEditMode = document.getElementById('toggleEditMode') as HTMLInputElement;
const toggleFlowVectors = document.getElementById('toggleFlowVectors') as HTMLInputElement;
const editHint = document.getElementById('editHint') as HTMLDivElement;
const exportBadge = document.getElementById('exportBadge') as HTMLDivElement;
const exportStatus = document.getElementById('exportStatus') as HTMLSpanElement;

const sliderStandWait = document.getElementById('sliderStandWait') as HTMLInputElement;
const sliderSeatDur = document.getElementById('sliderSeatDur') as HTMLInputElement;
const sliderFlock = document.getElementById('sliderFlock') as HTMLInputElement;
const sliderExag = document.getElementById('sliderExag') as HTMLInputElement;
const sliderHmOpacity = document.getElementById('sliderHmOpacity') as HTMLInputElement;
const sliderTrail = document.getElementById('sliderTrail') as HTMLInputElement;
const sliderGlow = document.getElementById('sliderGlow') as HTMLInputElement;

const valStandWait = document.getElementById('valStandWait') as HTMLSpanElement;
const valSeatDur = document.getElementById('valSeatDur') as HTMLSpanElement;
const valFlock = document.getElementById('valFlock') as HTMLSpanElement;
const valExag = document.getElementById('valExag') as HTMLSpanElement;
const valHmOpacity = document.getElementById('valHmOpacity') as HTMLSpanElement;
const valTrail = document.getElementById('valTrail') as HTMLSpanElement;
const valGlow = document.getElementById('valGlow') as HTMLSpanElement;

const btnRotate = document.getElementById('btnRotate') as HTMLButtonElement;
const btnRecordReel = document.getElementById('btnRecordReel') as HTMLButtonElement;
const btnSnapPng = document.getElementById('btnSnapPng') as HTMLButtonElement;
const btnExportSeq = document.getElementById('btnExportSeq') as HTMLButtonElement;

const mMaxDensity = document.getElementById('mMaxDensity') as HTMLSpanElement;
const mPeakPressure = document.getElementById('mPeakPressure') as HTMLSpanElement;
const mFluidity = document.getElementById('mFluidity') as HTMLSpanElement;
const mAgents = document.getElementById('mAgents') as HTMLSpanElement;
const mFps = document.getElementById('mFps') as HTMLSpanElement;

function jumpToTime(t: number): void {
  state.timeMin = Math.max(0, Math.min(TOTAL_MINUTES - 1, t));
  timeSlider.value = String(Math.floor(state.timeMin));
  sim.scrubTo(sampleTimelineAt(timeline, state.timeMin), state.simParams);
  particleRenderer.clearTrails();
}

// Transport & Timeline bindings
btnPlay.addEventListener('click', () => {
  state.playing = !state.playing;
  btnPlay.textContent = state.playing ? 'PAUSE' : 'PLAY';
  btnPlay.classList.toggle('active', state.playing);
});

btnReset.addEventListener('click', () => {
  sim.scrubTo(sampleTimelineAt(timeline, state.timeMin), state.simParams);
  particleRenderer.clearTrails();
});

window.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && document.activeElement?.tagName !== 'INPUT') {
    e.preventDefault();
    state.playing = !state.playing;
    btnPlay.textContent = state.playing ? 'PAUSE' : 'PLAY';
    btnPlay.classList.toggle('active', state.playing);
  }
});

document.querySelectorAll<HTMLButtonElement>('#speedGroup button').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.speedMultiplier = Number(btn.dataset.speed);
    syncSpeedToSim();
    document.querySelectorAll('#speedGroup button').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
  });
});

document.querySelectorAll<HTMLButtonElement>('.day-jumps button').forEach((btn) => {
  btn.addEventListener('click', () => {
    jumpToTime(Number(btn.dataset.jump));
  });
});

timeSlider.addEventListener('input', () => {
  jumpToTime(Number(timeSlider.value));
});

// Layout Presets & Direct Bench Editing
document.querySelectorAll<HTMLButtonElement>('#layoutPresets button').forEach((btn) => {
  btn.addEventListener('click', () => {
    const preset = btn.dataset.layout as LayoutPresetId;
    floorplan = createFloorplan(preset);
    flowFields = buildFlowFields(floorplan);
    sim.setFloorplan(floorplan, flowFields);
    sim.clearHeatmaps();
    particleRenderer.clearTrails();

    document.querySelectorAll('#layoutPresets button').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
  });
});

toggleEditMode.addEventListener('change', () => {
  state.editMode = toggleEditMode.checked;
  editHint.hidden = !state.editMode;
  compositeCanvas.style.cursor = state.editMode ? 'crosshair' : 'default';
});

function getCanvasCoords(ev: MouseEvent): [number, number] {
  const rect = compositeCanvas.getBoundingClientRect();
  const scaleX = compositeCanvas.width / rect.width;
  const scaleY = compositeCanvas.height / rect.height;
  return [(ev.clientX - rect.left) * scaleX, (ev.clientY - rect.top) * scaleY];
}

compositeCanvas.addEventListener('mousemove', (ev) => {
  if (!state.editMode) {
    state.hoveredBenchId = null;
    return;
  }
  const [cx, cy] = getCanvasCoords(ev);
  const world = cadRenderer.screenToWorld(cx, cy);
  if (!world) {
    state.hoveredBenchId = null;
    return;
  }
  const hit = hitTestBench(floorplan, world[0], world[1]);
  state.hoveredBenchId = hit ? hit.id : null;
});

compositeCanvas.addEventListener('click', (ev) => {
  if (!state.editMode) return;
  const [cx, cy] = getCanvasCoords(ev);
  const world = cadRenderer.screenToWorld(cx, cy);
  if (!world) return;
  const hit = hitTestBench(floorplan, world[0], world[1]);
  if (!hit) return;
  hit.active = !hit.active;
  flowFields = buildFlowFields(floorplan);
  sim.setFloorplan(floorplan, flowFields);
});

// Agent behavior controls
sliderStandWait.addEventListener('input', () => {
  state.simParams.standWaitSec = Number(sliderStandWait.value);
  valStandWait.textContent = `${state.simParams.standWaitSec.toFixed(1)} s`;
});

sliderSeatDur.addEventListener('input', () => {
  state.simParams.seatDurationSec = Number(sliderSeatDur.value);
  valSeatDur.textContent = `${state.simParams.seatDurationSec.toFixed(1)} s`;
});

sliderFlock.addEventListener('input', () => {
  state.simParams.flockingStrength = Number(sliderFlock.value);
  valFlock.textContent = state.simParams.flockingStrength.toFixed(2);
});

sliderExag.addEventListener('input', () => {
  state.simParams.exaggeration = Number(sliderExag.value);
  valExag.textContent = `${state.simParams.exaggeration.toFixed(2)}×`;
});

// Heatmap & Display controls
document.querySelectorAll<HTMLButtonElement>('#heatmapMetricGroup button').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.heatmapMetric = btn.dataset.hm as HeatmapMetric;
    document.querySelectorAll('#heatmapMetricGroup button').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
  });
});

document.querySelectorAll<HTMLButtonElement>('#heatmapPaletteGroup button').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.heatmapPalette = btn.dataset.pal as HeatmapPalette;
    document.querySelectorAll('#heatmapPaletteGroup button').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
  });
});

sliderHmOpacity.addEventListener('input', () => {
  state.heatmapOpacity = Number(sliderHmOpacity.value);
  valHmOpacity.textContent = state.heatmapOpacity.toFixed(2);
});

document.querySelectorAll<HTMLButtonElement>('#colorModeGroup button').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.colorMode = btn.dataset.color as ColorMode;
    document.querySelectorAll('#colorModeGroup button').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    particleRenderer.clearTrails();
  });
});

sliderTrail.addEventListener('input', () => {
  state.trailDecay = Number(sliderTrail.value);
  valTrail.textContent = state.trailDecay.toFixed(3);
});

sliderGlow.addEventListener('input', () => {
  state.intensity = Number(sliderGlow.value);
  valGlow.textContent = state.intensity.toFixed(2);
});

toggleFlowVectors.addEventListener('change', () => {
  state.showFlowVectors = toggleFlowVectors.checked;
});

// Aspect ratio & orientation
document.querySelectorAll<HTMLButtonElement>('#aspectGroup button[data-aspect]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.aspect = btn.dataset.aspect as AspectMode;
    document
      .querySelectorAll('#aspectGroup button[data-aspect]')
      .forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    syncParticleResolution();
  });
});

btnRotate.addEventListener('click', () => {
  state.rotated90 = !state.rotated90;
  btnRotate.classList.toggle('active', state.rotated90);
  syncParticleResolution();
});

// Export controls
btnSnapPng.addEventListener('click', () => {
  const name = `escaladexpo_${state.aspect.replace(':', 'x')}_t${Math.floor(state.timeMin)}.png`;
  downloadCanvasPng(compositeCanvas, name);
});

btnRecordReel.addEventListener('click', () => {
  if (activeRecorder) {
    activeRecorder.stop();
    return;
  }

  // Record the full 3 days (48h) in 20 seconds (×8640)
  const prevSpeed = state.speedMultiplier;
  const prevPlaying = state.playing;
  state.playing = true;
  state.speedMultiplier = 8640;
  syncSpeedToSim();
  jumpToTime(30);

  exportBadge.hidden = false;
  exportStatus.textContent = 'REC 20s · 0%';
  btnRecordReel.textContent = 'STOP REC';
  btnRecordReel.classList.add('active');

  activeRecorder = startWebmRecording(
    compositeCanvas,
    20_000,
    (pct) => {
      exportStatus.textContent = `REC 20s · ${pct}%`;
    },
    () => {
      activeRecorder = null;
      state.speedMultiplier = prevSpeed;
      syncSpeedToSim();
      state.playing = prevPlaying;
      exportBadge.hidden = true;
      btnRecordReel.textContent = 'REC WEBM 20s (48H)';
      btnRecordReel.classList.remove('active');
    },
  );
});

btnExportSeq.addEventListener('click', async () => {
  if (state.isExporting) return;
  state.isExporting = true;
  const prevPlaying = state.playing;
  state.playing = false;
  exportBadge.hidden = false;
  exportStatus.textContent = 'PNG · 0/360';

  const totalFrames = 360;
  const fixedDt = 1 / 60;

  await exportPngSequence(
    compositeCanvas,
    totalFrames,
    () => {
      state.timeMin = (state.timeMin + (fixedDt * state.speedMultiplier) / 60) % TOTAL_MINUTES;
      const sample = sampleTimelineAt(timeline, state.timeMin);
      sim.step(fixedDt, sample, state.simParams);
      renderFrame(sample);
    },
    (done, total) => {
      exportStatus.textContent = `PNG · ${done}/${total}`;
    },
  );

  exportBadge.hidden = true;
  state.playing = prevPlaying;
  state.isExporting = false;
});

function renderFrame(sample = sampleTimelineAt(timeline, state.timeMin)): void {
  particleRenderer.render(sim, floorplan.width, floorplan.height, {
    trailDecay: state.trailDecay,
    intensity: state.intensity,
    colorMode: state.colorMode,
    rotated90: state.rotated90,
  });

  cadRenderer.render(
    compositeCtx,
    particleRenderer.canvas,
    heatmapRenderer,
    floorplan,
    flowFields,
    timeline,
    sample,
    sim,
    {
      aspect: state.aspect,
      rotated90: state.rotated90,
      colorMode: state.colorMode,
      heatmapMetric: state.heatmapMetric,
      heatmapPalette: state.heatmapPalette,
      heatmapOpacity: state.heatmapOpacity,
      showFlowVectors: state.showFlowVectors,
      editMode: state.editMode,
      hoveredBenchId: state.hoveredBenchId,
    },
  );
}

// 4. Main animation loop (micro physics decoupled from macro clock!)
let lastTs = performance.now();
let fpsAcc = 0;
let fpsFrames = 0;
let lastHudUpdate = 0;

function loop(now: number): void {
  const dt = Math.min(0.05, (now - lastTs) / 1000);
  lastTs = now;

  if (!state.isExporting) {
    if (state.playing) {
      state.timeMin = (state.timeMin + (dt * state.speedMultiplier) / 60) % TOTAL_MINUTES;
      timeSlider.value = String(Math.floor(state.timeMin));
    }

    const sample = sampleTimelineAt(timeline, state.timeMin);
    if (state.playing) {
      sim.step(dt, sample, state.simParams);
    }
    renderFrame(sample);

    fpsAcc += dt;
    fpsFrames++;
    if (now - lastHudUpdate > 250) {
      const fps = fpsAcc > 0 ? Math.round(fpsFrames / fpsAcc) : 60;
      mFps.textContent = String(fps);
      mAgents.textContent = String(sim.metrics.activeAgents);
      mMaxDensity.textContent = `${sim.metrics.maxDensity.toFixed(1)} p/m²`;
      mPeakPressure.textContent = `${sim.metrics.peakPressure.toFixed(2)} P`;
      mFluidity.textContent = `${sim.metrics.fluidity}%`;
      fpsAcc = 0;
      fpsFrames = 0;
      lastHudUpdate = now;
    }
  }

  requestAnimationFrame(loop);
}

requestAnimationFrame(loop);
