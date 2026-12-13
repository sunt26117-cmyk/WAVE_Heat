import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { WaveformChannel } from '../types/models';
import {
  alignSwitchingChannels,
  detectVgsHysteresisEdges,
  estimateOffStateVbus,
  evaluateSwitchingEvent,
  integratePowerAreaBreakdownExact,
} from './switchingEventCore';
import { generateDptDemoChannels } from './dptAnalyzer';
import {
  computeUnifiedThermalSnapshot,
  buildDptResultFromSnapshot,
  detectCompleteElectricalCycleWindow,
} from './unifiedThermalSnapshot';
import { createEmptyGlobalChannelMap } from './thermalChannelMatcher';
import {
  generateMosBreakdownTempLib,
  evaluateMosBreakdownAtTj,
  validateMosBreakdownTempLib,
} from './focThermal/halfBridgeLibExporter';

function makeChannel(id: string, name: string, unit: string, t: number[], v: number[]): WaveformChannel {
  const ta = new Float64Array(t);
  const va = new Float32Array(v);
  const dt = t.length >= 2 ? t[1] - t[0] : 1e-6;
  const fs = dt > 0 ? 1 / dt : null;
  return {
    id,
    name,
    unit,
    color: '#22d3ee',
    visible: true,
    t: ta,
    v: va,
    rawT: ta,
    rawV: va,
    fs,
    dt,
    isMath: false,
    sourceChannelIds: [],
    metadata: {
      originalSampleCount: t.length,
      originalTimeStart: t[0] ?? 0,
      originalTimeEnd: t[t.length - 1] ?? 0,
      isUniformSampling: true,
      nominalDt: dt,
      medianDt: dt,
      meanDt: dt,
      minDt: dt,
      maxDt: dt,
      jitterRms: 0,
      jitterMax: 0,
      droppedSamples: 0,
      invalidSamples: 0,
      sampleRate: fs,
      qualityStatus: 'uniform',
      gapCount: 0,
      gapIndices: [],
    },
    inverted: false,
    coupling: 'DC',
    vMin: v.length ? Math.min(...v) : 0,
    vMax: v.length ? Math.max(...v) : 0,
  };
}

/**
 * Generates a Turn-Off + Turn-On waveform with pronounced damped LC ringing on Vds/Ids
 * so instantaneous power P(t) crosses zero and swings negative during the tail.
 */
function makeRingedSwitchingWaveform(opts: {
  idsDcOffsetA?: number;
  includeDirectPloss?: boolean;
  simultaneousOppositeGate?: boolean;
  zvsTurnOn?: boolean;
  narrowPulseNs?: number;
} = {}): {
  vgsCh: WaveformChannel;
  vdsCh: WaveformChannel;
  idsCh: WaveformChannel;
  oppVgsCh: WaveformChannel;
  pLossCh: WaveformChannel;
} {
  const dt = 1e-9; // 1 ns step
  const totalNs = 4000;
  const t: number[] = [];
  const vgs: number[] = [];
  const vds: number[] = [];
  const ids: number[] = [];
  const oppVgs: number[] = [];
  const pLoss: number[] = [];

  const offT = 1000e-9;
  const onT = opts.narrowPulseNs ? offT + opts.narrowPulseNs * 1e-9 : 2400e-9;
  const offsetA = opts.idsDcOffsetA ?? 0;

  for (let i = 0; i <= totalNs; i++) {
    const ti = i * dt;
    t.push(ti);

    let vg = 12;
    let vd = 0.2;
    let id = 30;
    let ovg = 0;

    if (ti < offT) {
      vg = 12;
      vd = 0.2;
      id = 30;
      ovg = 0;
    } else if (ti < onT) {
      const u = (ti - offT) * 1e9; // ns since Turn-Off start
      vg = u < 20 ? 12 * (1 - u / 20) : 0;
      ovg = opts.simultaneousOppositeGate && u < 80 ? 12 : (u > 140 ? 12 : 0);

      if (u < 35) {
        const f = u / 35;
        vd = 0.2 + 48 * f;
        id = 30 * (1 - f);
      } else if (u < 220) {
        const tau = u - 35;
        const env = Math.exp(-tau / 42);
        const omega = 2 * Math.PI * 0.032; // ~32 MHz ringing (period ~31 ns)
        vd = 48 + 14 * env * Math.sin(omega * tau);
        id = 12 * env * Math.cos(omega * tau);
      } else {
        vd = 48;
        id = 0;
      }
    } else {
      const u = (ti - onT) * 1e9; // ns since Turn-On start
      vg = u < 20 ? 12 * (u / 20) : 12;
      ovg = opts.simultaneousOppositeGate && u < 80 ? 12 : 0;

      if (opts.zvsTurnOn) {
        vd = 0.2;
        id = u < 30 ? 30 * (u / 30) : 30;
      } else if (u < 40) {
        const f = u / 40;
        vd = 48 * (1 - f) + 0.2;
        id = 30 * f + 12 * Math.sin(Math.PI * f);
      } else if (u < 160) {
        const tau = u - 40;
        const env = Math.exp(-tau / 28);
        vd = 0.2 + 3.5 * env * Math.sin(2 * Math.PI * 0.04 * tau);
        id = 30 + 6 * env * Math.cos(2 * Math.PI * 0.04 * tau);
      } else {
        vd = 0.2;
        id = 30;
      }
    }

    vgs.push(vg);
    vds.push(vd);
    ids.push(id + offsetA);
    oppVgs.push(ovg);
    const pTrue = Math.max(0, vd * id * 0.85);
    pLoss.push(opts.includeDirectPloss ? pTrue : 0);
  }

  return {
    vgsCh: makeChannel('vgs', 'V(Hg,Hs)', 'V', t, vgs),
    vdsCh: makeChannel('vds', 'V(Hd,Hs)', 'V', t, vds),
    idsCh: makeChannel('ids', 'I(M1)', 'A', t, ids),
    oppVgsCh: makeChannel('ovgs', 'V(Lg,Ls)', 'V', t, oppVgs),
    pLossCh: makeChannel('ploss', 'P_M1', 'W', t, pLoss),
  };
}

/**
 * Generates a realistic half-bridge (HS + LS) FOC variable-duty waveform across 2 full electrical cycles
 * with sinusoidal phase current (including current reversal) and brief 0%/100% clamping.
 */
function makeHalfBridgeFocWaveform(cycles: number = 2): {
  channels: WaveformChannel[];
  globalMap: ReturnType<typeof createEmptyGlobalChannelMap>;
} {
  const fElec = 500; // 500 Hz -> 2 ms per electrical cycle
  const fSw = 10000; // 10 kHz -> 20 PWM cycles per electrical cycle
  const tEnd = cycles / fElec;
  const dt = 2e-6; // 2 us step (50 samples per PWM period)
  const n = Math.floor(tEnd / dt) + 1;

  const t: number[] = [];
  const vhgs: number[] = [];
  const vhds: number[] = [];
  const ihds: number[] = [];
  const vlgs: number[] = [];
  const vlds: number[] = [];
  const ilds: number[] = [];
  const ia: number[] = [];

  const vBus = 48;
  const rdsOn = 0.01;
  const iPeak = 40;
  const tDead = 4e-6;

  for (let i = 0; i < n; i++) {
    const ti = i * dt;
    t.push(ti);
    const theta = 2 * Math.PI * fElec * ti;
    const iPhase = iPeak * Math.sin(theta);
    ia.push(iPhase);

    const rawDuty = 0.5 + 0.54 * Math.sin(theta);
    const duty = Math.max(0, Math.min(1, rawDuty));
    const pwmPhase = (ti * fSw) % 1;
    const tInPeriod = pwmPhase / fSw;
    const tOn = duty / fSw;

    let hGate = 0;
    let lGate = 0;
    if (duty >= 0.999) {
      hGate = 12;
      lGate = 0;
    } else if (duty <= 0.001) {
      hGate = 0;
      lGate = 12;
    } else if (tInPeriod < Math.max(0, tOn - tDead)) {
      hGate = 12;
      lGate = 0;
    } else if (tInPeriod < tOn) {
      hGate = 0;
      lGate = 0;
    } else if (tInPeriod < 1 / fSw - tDead) {
      hGate = 0;
      lGate = 12;
    } else {
      hGate = 0;
      lGate = 0;
    }

    const hOn = hGate > 6;
    const lOn = lGate > 6;
    let vdH = vBus;
    let idH = 0;
    let vdL = vBus;
    let idL = 0;

    if (hOn) {
      vdH = iPhase * rdsOn;
      idH = iPhase;
      vdL = vBus;
      idL = 0;
    } else if (lOn) {
      vdH = vBus;
      idH = 0;
      vdL = -iPhase * rdsOn;
      idL = -iPhase;
    } else {
      if (iPhase >= 0) {
        vdH = vBus + 0.9;
        idH = 0;
        vdL = -0.9;
        idL = -iPhase;
      } else {
        vdH = -0.9;
        idH = iPhase;
        vdL = vBus + 0.9;
        idL = 0;
      }
    }

    vhgs.push(hGate);
    vhds.push(vdH);
    ihds.push(idH);
    vlgs.push(lGate);
    vlds.push(vdL);
    ilds.push(idL);
  }

  const chVhgs = makeChannel('vhgs', 'V(Hg,Hs)', 'V', t, vhgs);
  const chVhds = makeChannel('vhds', 'V(Hd,Hs)', 'V', t, vhds);
  const chIhds = makeChannel('ihds', 'I(M_HS)', 'A', t, ihds);
  const chVlgs = makeChannel('vlgs', 'V(Lg,Ls)', 'V', t, vlgs);
  const chVlds = makeChannel('vlds', 'V(Ld,Ls)', 'V', t, vlds);
  const chIlds = makeChannel('ilds', 'I(M_LS)', 'A', t, ilds);
  const chIa = makeChannel('ia', 'I_phase_A', 'A', t, ia);

  const globalMap = createEmptyGlobalChannelMap('half_bridge');
  globalMap.vhgs = chVhgs.id;
  globalMap.vhds = chVhds.id;
  globalMap.ihds = chIhds.id;
  globalMap.vlgs = chVlgs.id;
  globalMap.vlds = chVlds.id;
  globalMap.ilds = chIlds.id;
  globalMap.ia = chIa.id;

  return {
    channels: [chVhgs, chVhds, chIhds, chVlgs, chVlds, chIlds, chIa],
    globalMap,
  };
}

describe('Phase B — Shared Switching Window Core (power_tail vs threshold & statuses)', () => {
  it('captures damped LC ringing tail without premature cut at first zero-crossing and preserves E+ + E- = E_signed', () => {
    const wf = makeRingedSwitchingWaveform({ includeDirectPloss: true });
    const aligned = alignSwitchingChannels(wf.vgsCh, wf.vdsCh, wf.idsCh, {
      oppositeVgsCh: wf.oppVgsCh,
      pLossDirectCh: wf.pLossCh,
    });
    const edgeInfo = detectVgsHysteresisEdges(aligned.vgs);
    const vBus = estimateOffStateVbus(aligned.vds);
    assert.ok(edgeInfo.fallingEdges.length >= 1 && edgeInfo.risingEdges.length >= 1);

    const offIdx = edgeInfo.fallingEdges[0];
    const onIdx = edgeInfo.risingEdges[0];
    const midIdx = Math.floor(0.5 * (offIdx + onIdx));
    const cossEval = (v0: number, v1: number) => 0.5 * 800e-12 * (v1 * v1 - v0 * v0) * 1e6;

    const offTail = evaluateSwitchingEvent({
      id: 0,
      cycleIndex: 0,
      type: 'turn_off',
      time: aligned.time,
      vgs: aligned.vgs,
      vds: aligned.vds,
      ids: aligned.ids,
      oppositeVgs: aligned.oppositeVgs,
      pLossDirectW: aligned.pLossDirectW,
      gateIdx: offIdx,
      searchStartIdx: 0,
      searchEndIdx: midIdx,
      vBusSteadyV: vBus,
      vgsMidV: edgeInfo.vgsMidV,
      isAdaptiveTimebase: aligned.isAdaptiveTimebase,
      gapThresholdSec: aligned.gapThresholdSec,
      params: { windowMode: 'power_tail', evalDeltaEossUj: cossEval },
    });

    const onTail = evaluateSwitchingEvent({
      id: 1,
      cycleIndex: 0,
      type: 'turn_on',
      time: aligned.time,
      vgs: aligned.vgs,
      vds: aligned.vds,
      ids: aligned.ids,
      oppositeVgs: aligned.oppositeVgs,
      pLossDirectW: aligned.pLossDirectW,
      gateIdx: onIdx,
      searchStartIdx: midIdx,
      searchEndIdx: aligned.time.length - 1,
      vBusSteadyV: vBus,
      vgsMidV: edgeInfo.vgsMidV,
      isAdaptiveTimebase: aligned.isAdaptiveTimebase,
      gapThresholdSec: aligned.gapThresholdSec,
      params: { windowMode: 'power_tail', evalDeltaEossUj: cossEval },
    });

    const offThresh = evaluateSwitchingEvent({
      id: 0,
      cycleIndex: 0,
      type: 'turn_off',
      time: aligned.time,
      vgs: aligned.vgs,
      vds: aligned.vds,
      ids: aligned.ids,
      gateIdx: offIdx,
      searchStartIdx: 0,
      searchEndIdx: midIdx,
      vBusSteadyV: vBus,
      vgsMidV: edgeInfo.vgsMidV,
      isAdaptiveTimebase: aligned.isAdaptiveTimebase,
      gapThresholdSec: aligned.gapThresholdSec,
      params: { windowMode: 'threshold', evalDeltaEossUj: cossEval },
    });

    assert.equal(offTail.windowModeUsed, 'power_tail');
    assert.equal(offThresh.windowModeUsed, 'threshold');

    // Ringing starts at 1035 ns and first zero-crossing is ~1043 ns; absolute tail convergence must extend beyond first crossing
    assert.ok(offTail.tEnd > 1060e-9, `power_tail should capture ringing tail past first zero-crossing, got tEnd=${(offTail.tEnd * 1e9).toFixed(1)}ns`);
    assert.ok(offTail.energyNegativeJ < -1e-9, `Ringed Turn-Off should exhibit negative reactive power area, got E-=${offTail.energyNegativeJ}`);
    assert.ok(
      Math.abs(offTail.energyPositiveJ + offTail.energyNegativeJ - offTail.energySignedJ) < 1e-12,
      'Exact E+ + E- must equal E_signed'
    );

    // Closed-loop ΔEoss conservation: Turn-Off (+ΔEoss) + Turn-On (-ΔEoss) ≈ 0
    assert.ok(offTail.deltaEossJ !== null && offTail.deltaEossJ > 0);
    assert.ok(onTail.deltaEossJ !== null && onTail.deltaEossJ < 0);
    assert.ok(
      Math.abs((offTail.deltaEossJ ?? 0) + (onTail.deltaEossJ ?? 0)) < 0.25e-6,
      'Closed-loop Turn-Off + Turn-On ΔEoss should nearly cancel'
    );

    // Direct P_loss co-window integration
    assert.ok(offTail.energyModelPlossJ !== null && offTail.energyModelPlossJ > 0);
  });

  it('automatically removes known zero-current DC offset when autoZeroIds is enabled', () => {
    const wfClean = makeRingedSwitchingWaveform({ idsDcOffsetA: 0 });
    const wfBiased = makeRingedSwitchingWaveform({ idsDcOffsetA: 1.85 });

    const alClean = alignSwitchingChannels(wfClean.vgsCh, wfClean.vdsCh, wfClean.idsCh);
    const alBiased = alignSwitchingChannels(wfBiased.vgsCh, wfBiased.vdsCh, wfBiased.idsCh, {
      autoZeroIds: true,
    });

    assert.ok(
      Math.abs(alBiased.appliedIdsZeroOffsetA - 1.85) < 0.15,
      `Expected estimated offset ~1.85A, got ${alBiased.appliedIdsZeroOffsetA.toFixed(3)}A`
    );

    const eClean = detectVgsHysteresisEdges(alClean.vgs);
    const eBiased = detectVgsHysteresisEdges(alBiased.vgs);
    const vBus = estimateOffStateVbus(alClean.vds);
    const offClean = evaluateSwitchingEvent({
      id: 0, cycleIndex: 0, type: 'turn_off',
      time: alClean.time, vgs: alClean.vgs, vds: alClean.vds, ids: alClean.ids,
      gateIdx: eClean.fallingEdges[0], searchStartIdx: 0, searchEndIdx: Math.floor(0.5 * (eClean.fallingEdges[0] + eClean.risingEdges[0])),
      vBusSteadyV: vBus, vgsMidV: eClean.vgsMidV,
      isAdaptiveTimebase: alClean.isAdaptiveTimebase, gapThresholdSec: alClean.gapThresholdSec,
      params: { windowMode: 'power_tail' },
    });
    const offBiased = evaluateSwitchingEvent({
      id: 0, cycleIndex: 0, type: 'turn_off',
      time: alBiased.time, vgs: alBiased.vgs, vds: alBiased.vds, ids: alBiased.ids,
      gateIdx: eBiased.fallingEdges[0], searchStartIdx: 0, searchEndIdx: Math.floor(0.5 * (eBiased.fallingEdges[0] + eBiased.risingEdges[0])),
      vBusSteadyV: vBus, vgsMidV: eBiased.vgsMidV,
      isAdaptiveTimebase: alBiased.isAdaptiveTimebase, gapThresholdSec: alBiased.gapThresholdSec,
      params: { windowMode: 'power_tail' },
    });

    const relErr = Math.abs(offBiased.energySignedJ - offClean.energySignedJ) / Math.max(1e-9, Math.abs(offClean.energySignedJ));
    assert.ok(relErr < 0.08, `Auto-zeroed Eoff should match clean waveform closely (relErr=${(relErr * 100).toFixed(2)}%)`);
  });

  it('classifies soft_zvs, narrow_pulse, and simultaneous-gate uncertain statuses accurately', () => {
    const wfZvs = makeRingedSwitchingWaveform({ zvsTurnOn: true });
    const alZvs = alignSwitchingChannels(wfZvs.vgsCh, wfZvs.vdsCh, wfZvs.idsCh);
    const eZvs = detectVgsHysteresisEdges(alZvs.vgs);
    const onZvs = evaluateSwitchingEvent({
      id: 1, cycleIndex: 0, type: 'turn_on',
      time: alZvs.time, vgs: alZvs.vgs, vds: alZvs.vds, ids: alZvs.ids,
      gateIdx: eZvs.risingEdges[0], searchStartIdx: Math.floor(0.5 * (eZvs.fallingEdges[0] + eZvs.risingEdges[0])), searchEndIdx: alZvs.time.length - 1,
      vBusSteadyV: estimateOffStateVbus(alZvs.vds), vgsMidV: eZvs.vgsMidV,
      isAdaptiveTimebase: alZvs.isAdaptiveTimebase, gapThresholdSec: alZvs.gapThresholdSec,
      params: { windowMode: 'power_tail' },
    });
    assert.equal(onZvs.quality, 'soft_zvs');

    const wfUnc = makeRingedSwitchingWaveform({ simultaneousOppositeGate: true });
    const alUnc = alignSwitchingChannels(wfUnc.vgsCh, wfUnc.vdsCh, wfUnc.idsCh, {
      oppositeVgsCh: wfUnc.oppVgsCh,
    });
    const eUnc = detectVgsHysteresisEdges(alUnc.vgs);
    const offUnc = evaluateSwitchingEvent({
      id: 0, cycleIndex: 0, type: 'turn_off',
      time: alUnc.time, vgs: alUnc.vgs, vds: alUnc.vds, ids: alUnc.ids,
      oppositeVgs: alUnc.oppositeVgs,
      gateIdx: eUnc.fallingEdges[0], searchStartIdx: 0, searchEndIdx: Math.floor(0.5 * (eUnc.fallingEdges[0] + eUnc.risingEdges[0])),
      vBusSteadyV: estimateOffStateVbus(alUnc.vds), vgsMidV: eUnc.vgsMidV,
      isAdaptiveTimebase: alUnc.isAdaptiveTimebase, gapThresholdSec: alUnc.gapThresholdSec,
      params: { windowMode: 'power_tail' },
    });
    assert.equal(offUnc.quality, 'uncertain');

    const wfNar = makeRingedSwitchingWaveform({ narrowPulseNs: 55 });
    const alNar = alignSwitchingChannels(wfNar.vgsCh, wfNar.vdsCh, wfNar.idsCh);
    const eNar = detectVgsHysteresisEdges(alNar.vgs);
    assert.ok(eNar.fallingEdges.length >= 1 && eNar.risingEdges.length >= 1);
    const midNar = Math.floor(0.5 * (eNar.fallingEdges[0] + eNar.risingEdges[0]));
    const offNar = evaluateSwitchingEvent({
      id: 0, cycleIndex: 0, type: 'turn_off',
      time: alNar.time, vgs: alNar.vgs, vds: alNar.vds, ids: alNar.ids,
      gateIdx: eNar.fallingEdges[0], searchStartIdx: 0, searchEndIdx: midNar,
      vBusSteadyV: estimateOffStateVbus(alNar.vds), vgsMidV: eNar.vgsMidV,
      isAdaptiveTimebase: alNar.isAdaptiveTimebase, gapThresholdSec: alNar.gapThresholdSec,
      params: { windowMode: 'power_tail' },
    });
    assert.ok(
      offNar.quality === 'narrow_pulse' || offNar.quality === 'truncated',
      `Expected narrow_pulse or truncated on 55ns pulse, got ${offNar.quality}`
    );
  });

  it('exact power breakdown splits positive and negative triangle crossings identically to signed integral', () => {
    const t = new Float64Array([0, 1e-6, 2e-6]);
    const v = new Float32Array([10, 10, 10]);
    const i = new Float32Array([10, -10, 10]); // P = 100, -100, 100 (crosses 0 at 0.5us and 1.5us)
    const br = integratePowerAreaBreakdownExact(t, v, i, 0, 2e-6);
    assert.ok(Math.abs(br.energyPositiveJ - 50e-6) < 1e-12);
    assert.ok(Math.abs(br.energyNegativeJ + 50e-6) < 1e-12);
    assert.ok(Math.abs(br.energySignedJ) < 1e-12);
  });
});

describe('Phase B — Single-Source Unified Thermal Snapshot (DPT = Single-Leg = Loss)', () => {
  it('guarantees bit-for-bit identical [tStart, tEnd] and energy across DPT, Single-Leg, and Loss for the same MOS and event', () => {
    const { vgsCh, vdsCh, idsCh } = generateDptDemoChannels();
    const gmap = createEmptyGlobalChannelMap('high_side');
    gmap.vhgs = vgsCh.id;
    gmap.vhds = vdsCh.id;
    gmap.ihds = idsCh.id;

    const snap = computeUnifiedThermalSnapshot({
      channels: [vgsCh, vdsCh, idsCh],
      globalMap: gmap,
      windowMode: 'power_tail',
    });

    assert.equal(snap.valid, true);
    assert.ok(snap.highSide !== null);
    assert.equal(snap.lowSide, null);

    const hsLoss = snap.highSide!.loss;
    assert.ok(
      Math.abs(hsLoss.conservationResidualJ) < 1e-12,
      `5-bucket conservation residual should be ~0, got ${hsLoss.conservationResidualJ}`
    );

    const dpt = buildDptResultFromSnapshot(snap, 'high', [vgsCh, vdsCh, idsCh], {
      offEventId: snap.highSide!.defaultOffEventId,
      onEventId: snap.highSide!.defaultOnEventId,
    });
    assert.ok(dpt && dpt.valid);

    const lossOffEv = hsLoss.events.find((e) => e.id === snap.highSide!.defaultOffEventId)!;
    const lossOnEv = hsLoss.events.find((e) => e.id === snap.highSide!.defaultOnEventId)!;

    // Bit-for-bit identity of integration boundaries & energies!
    assert.equal(dpt!.offWindow!.startTime, lossOffEv.tStart);
    assert.equal(dpt!.offWindow!.endTime, lossOffEv.tEnd);
    assert.equal(dpt!.eOffUj, lossOffEv.energySignedJ * 1e6);

    assert.equal(dpt!.onWindow!.startTime, lossOnEv.tStart);
    assert.equal(dpt!.onWindow!.endTime, lossOnEv.tEnd);
    assert.equal(dpt!.eOnUj, lossOnEv.energySignedJ * 1e6);
  });

  it('tracks FOC variable duty, 0%/100% clamping, current reversal, and complete electrical cycles on half-bridge HS + LS', () => {
    const { channels, globalMap } = makeHalfBridgeFocWaveform(2);
    const elec = detectCompleteElectricalCycleWindow(channels[6], 'phase_current');
    assert.equal(elec.detected, true);
    assert.ok(elec.completeCycles >= 1);
    assert.ok(elec.elecFreqHz !== null && Math.abs(elec.elecFreqHz - 500) < 25);

    const snap = computeUnifiedThermalSnapshot({
      channels,
      globalMap,
      selectedPhase: 'A',
      operatingRegime: 'auto',
      windowMode: 'power_tail',
    });

    assert.equal(snap.valid, true);
    assert.equal(snap.regimeResolved, 'foc_elec_cycle');
    assert.equal(snap.averagingBasis, 'foc_elec_cycle');
    assert.ok(snap.highSide && snap.lowSide, 'Half-bridge must compute both HS and LS');
    assert.equal(snap.highSide!.tracking.hasVariableDuty, true);
    assert.ok(snap.highSide!.tracking.clamp0Count + snap.highSide!.tracking.clamp100Count > 0, 'Should track 0%/100% PWM clamping');
    assert.ok(snap.highSide!.loss.pTotalW > 0 && snap.lowSide!.loss.pTotalW > 0);
    assert.ok(
      Math.abs(snap.combined.pTotalW - (snap.highSide!.loss.pTotalW + snap.lowSide!.loss.pTotalW)) < 1e-9,
      'Combined half-bridge power must equal HS + LS'
    );
    assert.ok(snap.combined.conservationMaxAbsResidualJ < 1e-11);
  });
});

describe('Phase B — Single-MOS & Dual-MOS Breakdown Temperature-Sweep .lib Exporter', () => {
  it('generates validated single-MOS breakdown .lib and matches multi-temp sweep samples accurately', () => {
    const samples = [
      { tjC: 25, pCondW: 4.0, pTurnOnW: 1.5, pTurnOffW: 1.2, pFreewheelW: 0.6, pUnclassifiedW: 0.05 },
      { tjC: 85, pCondW: 5.2, pTurnOnW: 1.62, pTurnOffW: 1.32, pFreewheelW: 0.52, pUnclassifiedW: 0.05 },
      { tjC: 150, pCondW: 7.1, pTurnOnW: 1.78, pTurnOffW: 1.48, pFreewheelW: 0.43, pUnclassifiedW: 0.05 },
    ];
    const res = generateMosBreakdownTempLib({
      topology: 'single_mos',
      subcktName: 'HS_BREAKDOWN_TEST',
      highOrSingleSamples: samples,
    });

    assert.equal(res.validation.valid, true, `Validation errors: ${res.validation.errors.join('; ')}`);
    assert.ok(res.netlist.includes('.SUBCKT HS_BREAKDOWN_TEST Tj Ptotal Pcond Pon Poff'));
    assert.ok(res.netlist.includes('limit(V(Tj),-55,200)'));
    assert.equal(/\bpow\s*\(/i.test(res.netlist), false);

    const at85 = evaluateMosBreakdownAtTj(res.fitHighOrSingle, 85);
    assert.ok(Math.abs(at85.pCondW - 5.2) < 0.05, `Expected Pcond@85≈5.2W, got ${at85.pCondW}`);
    assert.ok(Math.abs(at85.pTurnOnW - (1.62 + 0.26)) < 0.04);
    assert.ok(Math.abs(at85.pTurnOffW - (1.32 + 0.26)) < 0.04);
    assert.equal(at85.pFreewheelW, 0);
    assert.ok(
      Math.abs(at85.pTotalW - (at85.pCondW + at85.pTurnOnW + at85.pTurnOffW + at85.pFreewheelW + at85.pUnclassifiedW)) < 1e-12
    );
  });

  it('generates validated dual-MOS half-bridge breakdown .lib with independent Tj_H and Tj_L pins', () => {
    const hsSamples = [
      { tjC: 25, pCondW: 3.0, pTurnOnW: 1.4, pTurnOffW: 1.0, pFreewheelW: 0.3 },
      { tjC: 125, pCondW: 4.8, pTurnOnW: 1.6, pTurnOffW: 1.2, pFreewheelW: 0.24 },
    ];
    const lsSamples = [
      { tjC: 25, pCondW: 3.4, pTurnOnW: 0.6, pTurnOffW: 0.9, pFreewheelW: 0.8 },
      { tjC: 125, pCondW: 5.5, pTurnOnW: 0.7, pTurnOffW: 1.05, pFreewheelW: 0.62 },
    ];
    const res = generateMosBreakdownTempLib({
      topology: 'half_bridge',
      subcktName: 'HB_LEG_BREAKDOWN',
      highOrSingleSamples: hsSamples,
      lowSamples: lsSamples,
    });

    const v = validateMosBreakdownTempLib(res.netlist, 'half_bridge');
    assert.equal(v.valid, true, `Validation errors: ${v.errors.join('; ')}`);
    assert.ok(
      res.netlist.includes('.SUBCKT HB_LEG_BREAKDOWN Tj_H Tj_L Ptotal_H Pcond_H Pon_H Poff_H Ptotal_L Pcond_L Pon_L Poff_L')
    );
    assert.equal(/\bpow\s*\(/i.test(res.netlist), false);
    assert.ok(res.fitLow !== null);
    const hs125 = evaluateMosBreakdownAtTj(res.fitHighOrSingle, 125);
    const ls125 = evaluateMosBreakdownAtTj(res.fitLow!, 125);
    assert.ok(Math.abs(hs125.pCondW - 4.8) < 0.08);
    assert.ok(Math.abs(ls125.pCondW - 5.5) < 0.08);
    const clampedHigh = evaluateMosBreakdownAtTj(res.fitHighOrSingle, 500);
    const at200 = evaluateMosBreakdownAtTj(res.fitHighOrSingle, 200);
    assert.equal(clampedHigh.pTotalW, at200.pTotalW);
  });
});
