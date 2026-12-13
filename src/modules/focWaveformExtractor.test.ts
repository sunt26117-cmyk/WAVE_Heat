import test from 'node:test';
import assert from 'node:assert/strict';
import type { WaveformChannel } from '../types/models';
import {
  autoMatchGlobalChannelMap,
  createEmptyGlobalChannelMap,
} from './thermalChannelMatcher';
import {
  buildDptResultFromSnapshot,
  computeUnifiedThermalSnapshot,
} from './unifiedThermalSnapshot';
import {
  buildRealCyclePowerProfile,
  computeMultiTempUnifiedSnapshot,
  extractDualGateDeadTime,
  extractElectricalCycleFromPhaseCurrent,
  extractMeasuredVbusFromChannels,
  extractMeasuredVsdFromChannels,
  extractModulationDepthFromBridge,
  fitMeasuredRdsOnVsTemp,
} from './focWaveformExtractor';
import { generateMosBreakdownTempLib } from './focThermal/halfBridgeLibExporter';

function makeChannel(
  id: string,
  name: string,
  unit: string,
  t: number[],
  v: number[],
  extra?: Partial<WaveformChannel>
): WaveformChannel {
  const ta = Float64Array.from(t);
  const va = Float32Array.from(v);
  const dt = t.length >= 2 ? t[1] - t[0] : 1e-6;
  const fs = dt > 0 ? 1 / dt : null;
  return {
    id,
    name,
    unit,
    color: '#38bdf8',
    t: ta,
    v: va,
    rawT: ta,
    rawV: va,
    visible: true,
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
    ...extra,
  };
}

/**
 * Generates synthetic fixed-duty half-bridge waveforms (VHgs/VHds/IHds + VLgs/VLds/ILds)
 * with configurable Rds(on) (to emulate temperature dependence) and asymmetric dead-times.
 */
function makeHalfBridgePwmSet(opts: {
  idPrefix: string;
  suffix?: string;
  tjC?: number;
  runIndex?: number;
  fswHz?: number;
  cycles?: number;
  duty?: number;
  vBusV?: number;
  iLoadA?: number;
  rdsOhm?: number;
  tDeadH2LNs?: number;
  tDeadL2HNs?: number;
}): {
  vhgs: WaveformChannel;
  vhds: WaveformChannel;
  ihds: WaveformChannel;
  vlgs: WaveformChannel;
  vlds: WaveformChannel;
  ilds: WaveformChannel;
} {
  const fsw = opts.fswHz ?? 20_000;
  const period = 1 / fsw;
  const cycles = opts.cycles ?? 6;
  const duty = opts.duty ?? 0.5;
  const vBus = opts.vBusV ?? 48;
  const iLoad = opts.iLoadA ?? 20;
  const rds = opts.rdsOhm ?? 0.01;
  const dtH2L = (opts.tDeadH2LNs ?? 300) * 1e-9;
  const dtL2H = (opts.tDeadL2HNs ?? 450) * 1e-9;
  const tEdge = 150e-9;
  const dtSample = 50e-9; // 20 MHz sample rate -> crisp edges
  const totalT = cycles * period;
  const n = Math.floor(totalT / dtSample);

  const t: number[] = new Array(n);
  const vhgs: number[] = new Array(n);
  const vhds: number[] = new Array(n);
  const ihds: number[] = new Array(n);
  const vlgs: number[] = new Array(n);
  const vlds: number[] = new Array(n);
  const ilds: number[] = new Array(n);

  const tOnH = duty * period;

  for (let i = 0; i < n; i++) {
    const ti = i * dtSample;
    t[i] = ti;
    const ph = ti % period;

    // High-side gate pulse: [dtL2H, tOnH]
    // Low-side gate pulse: [tOnH + dtH2L, period]
    let gH = 0;
    if (ph >= dtL2H && ph < dtL2H + tEdge) {
      gH = 12 * ((ph - dtL2H) / tEdge);
    } else if (ph >= dtL2H + tEdge && ph < tOnH - tEdge) {
      gH = 12;
    } else if (ph >= tOnH - tEdge && ph < tOnH) {
      gH = 12 * (1 - (ph - (tOnH - tEdge)) / tEdge);
    }

    const lsStart = tOnH + dtH2L;
    let gL = 0;
    if (ph >= lsStart && ph < lsStart + tEdge) {
      gL = 12 * ((ph - lsStart) / tEdge);
    } else if (ph >= lsStart + tEdge && ph < period - tEdge) {
      gL = 12;
    } else if (ph >= period - tEdge && ph < period) {
      gL = 12 * (1 - (ph - (period - tEdge)) / tEdge);
    }

    const hFrac = gH / 12;
    const lFrac = gL / 12;
    const vOn = iLoad * rds;
    const vHighDs = vBus * (1 - hFrac) + vOn * hFrac;
    const iHighDs = iLoad * hFrac;
    // During LS on or dead-time freewheel, current flows through LS
    const vLowDs = lFrac > 0.5 ? -vOn : hFrac > 0.5 ? vBus : -0.8;
    const iLowDs = hFrac > 0.5 ? 0 : -iLoad;

    vhgs[i] = gH;
    vhds[i] = vHighDs;
    ihds[i] = iHighDs;
    vlgs[i] = gL;
    vlds[i] = vLowDs;
    ilds[i] = iLowDs;
  }

  const sfx = opts.suffix ?? '';
  const stepMeta: Partial<WaveformChannel> =
    opts.tjC !== undefined
      ? {
          ltspiceRunIndex: opts.runIndex,
          ltspiceStepLabel: `temp=${opts.tjC}`,
          stepParams: { temp: opts.tjC },
        }
      : {};

  return {
    vhgs: makeChannel(`${opts.idPrefix}_vhgs`, `V(Hg,Hs)${sfx}`, 'V', t, vhgs, stepMeta),
    vhds: makeChannel(`${opts.idPrefix}_vhds`, `V(Hd,Hs)${sfx}`, 'V', t, vhds, stepMeta),
    ihds: makeChannel(`${opts.idPrefix}_ihds`, `Id(M_H)${sfx}`, 'A', t, ihds, stepMeta),
    vlgs: makeChannel(`${opts.idPrefix}_vlgs`, `V(Lg,Ls)${sfx}`, 'V', t, vlgs, stepMeta),
    vlds: makeChannel(`${opts.idPrefix}_vlds`, `V(Ld,Ls)${sfx}`, 'V', t, vlds, stepMeta),
    ilds: makeChannel(`${opts.idPrefix}_ilds`, `Id(M_L)${sfx}`, 'A', t, ilds, stepMeta),
  };
}

test('extractElectricalCycleFromPhaseCurrent filters PWM ripple and recovers exact fe, Te, peak & RMS', () => {
  const feTrue = 100; // Hz -> Te = 10 ms
  const fsw = 20_000;
  const fs = 100_000; // 10 us step
  const dur = 0.032; // 3.2 electrical cycles
  const n = Math.floor(dur * fs);
  const t: number[] = new Array(n);
  const ia: number[] = new Array(n);
  const iPeak = 30;

  for (let i = 0; i < n; i++) {
    const ti = i / fs;
    t[i] = ti;
    // Fundamental 100 Hz + strong 20 kHz triangular/sinusoidal PWM ripple (4 A pk)
    ia[i] = iPeak * Math.sin(2 * Math.PI * feTrue * ti) + 4.0 * Math.sin(2 * Math.PI * fsw * ti);
  }
  const iaCh = makeChannel('ia', 'IA', 'A', t, ia);

  const res = extractElectricalCycleFromPhaseCurrent(iaCh, { fswHz: fsw });
  assert.equal(res.detected, true);
  assert.ok(res.completeCycles >= 2, `expected >=2 complete cycles, got ${res.completeCycles}`);
  assert.ok(res.autoElecFreqHz !== null);
  assert.ok(Math.abs(res.autoElecFreqHz! - feTrue) < 1.5, `fe=${res.autoElecFreqHz}`);
  assert.ok(res.iPhasePeakA !== null && Math.abs(res.iPhasePeakA - iPeak) < 1.5, `peak=${res.iPhasePeakA}`);
  assert.ok(res.iPhaseRmsA !== null && Math.abs(res.iPhaseRmsA - iPeak / Math.SQRT2) < 1.5, `rms=${res.iPhaseRmsA}`);
  assert.ok(res.filterCutoffHz !== null && res.filterCutoffHz > feTrue * 3 && res.filterCutoffHz < fsw * 0.3);

  // Manual fe override must be respected
  const ov = extractElectricalCycleFromPhaseCurrent(iaCh, { fswHz: fsw, feOverrideHz: 125 });
  assert.equal(ov.effectiveElecFreqHz, 125);
});

test('extractModulationDepthFromBridge recovers m accurately for both SPWM and SVPWM (with 3rd harmonic) from VLds or Vbus-VHds', () => {
  const vBus = 48;
  const fe = 100;
  const fsw = 10_000;
  const fs = 500_000; // 50 samples per PWM carrier period for clean pulse-width resolution
  const dur = 0.025; // 2.5 electrical cycles
  const n = Math.floor(dur * fs);
  const mTarget = 0.85; // linear SPWM/SVPWM fundamental depth m = 2*V1_pk/Vbus

  const t: number[] = new Array(n);
  const vlds: number[] = new Array(n);
  const vhds: number[] = new Array(n);

  for (let i = 0; i < n; i++) {
    const ti = i / fs;
    t[i] = ti;
    const th = 2 * Math.PI * fe * ti;
    // SVPWM duty includes 3rd-harmonic zero-sequence injection (+1/6 * sin(3*th)) which must NOT distort fundamental m
    const modWave = mTarget * (Math.sin(th) + (1 / 6) * Math.sin(3 * th));
    const duty = Math.max(0, Math.min(1, 0.5 + 0.5 * modWave));
    const tri = 2 * Math.abs(2 * ((ti * fsw) % 1) - 1) - 1; // [-1, 1]
    const swHigh = (duty * 2 - 1) >= tri ? 1 : 0;
    vlds[i] = swHigh ? vBus : 0;
    vhds[i] = swHigh ? 0 : vBus;
  }

  const vldsCh = makeChannel('vlds', 'V(Ld,Ls)', 'V', t, vlds);
  const vhdsCh = makeChannel('vhds', 'V(Hd,Hs)', 'V', t, vhds);

  const resLs = extractModulationDepthFromBridge({ vBusV: vBus, vldsCh, feHz: fe, fswHz: fsw });
  assert.equal(resLs.detected, true);
  assert.equal(resLs.sourceChannelKind, 'vlds');
  assert.ok(resLs.modDepthM !== null && Math.abs(resLs.modDepthM - mTarget) < 0.03, `LS m=${resLs.modDepthM}`);

  // High-side only fallback: Vout = Vbus - VHds
  const resHs = extractModulationDepthFromBridge({ vBusV: vBus, vhdsCh, feHz: fe, fswHz: fsw });
  assert.equal(resHs.detected, true);
  assert.equal(resHs.sourceChannelKind, 'vhds_complement');
  assert.ok(resHs.modDepthM !== null && Math.abs(resHs.modDepthM - mTarget) < 0.03, `HS m=${resHs.modDepthM}`);
});

test('extractDualGateDeadTime measures asymmetric high->low and low->high dead-times and returns invalid when LS gate missing', () => {
  // With 150ns linear gate ramps, 50%-to-50% dead time equals gap + 150ns:
  // H->L: 350ns + 150ns = 500ns; L->H: 550ns + 150ns = 700ns; Avg = 600ns
  const hb = makeHalfBridgePwmSet({
    idPrefix: 'dt',
    fswHz: 20_000,
    cycles: 5,
    tDeadH2LNs: 350,
    tDeadL2HNs: 550,
  });

  const dt = extractDualGateDeadTime(hb.vhgs, hb.vlgs);
  assert.equal(dt.valid, true);
  assert.ok(dt.tDeadHighToLowNs !== null && Math.abs(dt.tDeadHighToLowNs - 500) < 25, `h2l=${dt.tDeadHighToLowNs}`);
  assert.ok(dt.tDeadLowToHighNs !== null && Math.abs(dt.tDeadLowToHighNs - 700) < 25, `l2h=${dt.tDeadLowToHighNs}`);
  assert.ok(dt.tDeadAvgNs !== null && Math.abs(dt.tDeadAvgNs - 600) < 25, `avg=${dt.tDeadAvgNs}`);

  // Single-MOS without VLgs must remain invalid (blank, never hardcoded 500ns)
  const missing = extractDualGateDeadTime(hb.vhgs, null);
  assert.equal(missing.valid, false);
  assert.equal(missing.tDeadAvgNs, null);
});

test('strict FOC IA gate blocks FOC mode when IA unmapped, and fixed_duty never runs FOC decomposition', () => {
  const hb = makeHalfBridgePwmSet({ idPrefix: 'gate', fswHz: 20_000, cycles: 6, duty: 0.45 });
  const map = createEmptyGlobalChannelMap('half_bridge');
  map.vhgs = hb.vhgs.id;
  map.vhds = hb.vhds.id;
  map.ihds = hb.ihds.id;
  map.vlgs = hb.vlgs.id;
  map.vlds = hb.vlds.id;
  map.ilds = hb.ilds.id;
  // Intentionally NO ia mapped!
  const channels = [hb.vhgs, hb.vhds, hb.ihds, hb.vlgs, hb.vlds, hb.ilds];

  const focBlocked = computeUnifiedThermalSnapshot({
    channels,
    globalMap: map,
    selectedPhase: 'A',
    operatingRegime: 'foc_elec_cycle',
  });
  assert.equal(focBlocked.valid, false);
  assert.ok(focBlocked.errors.some((e) => e.includes('IA')));

  // Fixed-duty succeeds cleanly without IA and stays in fixed_duty regime
  const fixedOk = computeUnifiedThermalSnapshot({
    channels,
    globalMap: map,
    selectedPhase: 'A',
    operatingRegime: 'fixed_duty',
  });
  assert.equal(fixedOk.valid, true);
  assert.equal(fixedOk.regimeResolved, 'fixed_duty');
  assert.ok(fixedOk.highSide && fixedOk.lowSide);
  assert.ok(fixedOk.combined.pTotalW > 0);
});

test('computeMultiTempUnifiedSnapshot picks lowest temperature for foreground, computes all steps sorted ascending, and feeds .lib export', () => {
  // Intentionally pass unsorted temperature runs (125°C, 25°C, 75°C) with increasing Rds(on)
  const run125 = makeHalfBridgePwmSet({ idPrefix: 't125', suffix: ' [temp=125]', tjC: 125, runIndex: 2, rdsOhm: 0.018 });
  const run25 = makeHalfBridgePwmSet({ idPrefix: 't25', suffix: ' [temp=25]', tjC: 25, runIndex: 0, rdsOhm: 0.010 });
  const run75 = makeHalfBridgePwmSet({ idPrefix: 't75', suffix: ' [temp=75]', tjC: 75, runIndex: 1, rdsOhm: 0.014 });

  const allChannels = [
    run125.vhgs, run125.vhds, run125.ihds, run125.vlgs, run125.vlds, run125.ilds,
    run25.vhgs, run25.vhds, run25.ihds, run25.vlgs, run25.vlds, run25.ilds,
    run75.vhgs, run75.vhds, run75.ihds, run75.vlgs, run75.vlds, run75.ilds,
  ];
  const map = createEmptyGlobalChannelMap('half_bridge');
  // Map pointing to 125°C channels initially -> orchestrator must still select 25°C as lowest foreground!
  map.vhgs = run125.vhgs.id;
  map.vhds = run125.vhds.id;
  map.ihds = run125.ihds.id;
  map.vlgs = run125.vlgs.id;
  map.vlds = run125.vlds.id;
  map.ilds = run125.ilds.id;

  const multi = computeMultiTempUnifiedSnapshot({
    channels: allChannels,
    globalMap: map,
    selectedPhase: 'A',
    operatingRegime: 'fixed_duty',
  });

  assert.equal(multi.valid, true);
  assert.equal(multi.hasMultiTemp, true);
  assert.equal(multi.lowestTempC, 25);
  assert.deepEqual(
    multi.steps.map((s) => s.tjC),
    [25, 75, 125]
  );
  // Conduction loss must rise monotonically with temperature as Rds(on) increases (10mΩ -> 14mΩ -> 18mΩ)
  assert.ok(multi.steps[0].pHighCondW < multi.steps[1].pHighCondW);
  assert.ok(multi.steps[1].pHighCondW < multi.steps[2].pHighCondW);
  // Foreground lowestSnapshot must match the 25°C step identically
  assert.equal(multi.lowestSnapshot.combined.pTotalW, multi.steps[0].pCombinedTotalW);

  // Feed all 3 temperature steps directly into half-bridge breakdown .lib exporter
  const lib = generateMosBreakdownTempLib({
    topology: 'half_bridge',
    subcktName: 'HB_MULTI_TEMP_TEST',
    deviceLabel: 'TestHB',
    sideLabel: 'HS+LS',
    highOrSingleSamples: multi.steps.map((s) => ({
      tjC: s.tjC!,
      pCondW: s.pHighCondW,
      pTurnOnW: s.pHighTurnOnW,
      pTurnOffW: s.pHighTurnOffW,
      pFreewheelW: s.pHighFreewheelW,
      pUnclassifiedW: s.pHighUnclassifiedW,
    })),
    lowSamples: multi.steps.map((s) => ({
      tjC: s.tjC!,
      pCondW: s.pLowCondW,
      pTurnOnW: s.pLowTurnOnW,
      pTurnOffW: s.pLowTurnOffW,
      pFreewheelW: s.pLowFreewheelW,
      pUnclassifiedW: s.pLowUnclassifiedW,
    })),
  });
  assert.equal(lib.validation.valid, true);
  assert.ok(lib.netlist.includes('.SUBCKT HB_MULTI_TEMP_TEST'));

  // Real per-PWM-cycle profile time-weighted average matches total snapshot power
  const profile = buildRealCyclePowerProfile(multi.lowestSnapshot);
  assert.ok(profile.points.length >= 2);
  let weightedSum = 0;
  let durSum = 0;
  for (const pt of profile.points) {
    const dt = pt.tEnd - pt.tStart;
    weightedSum += pt.pLegTotalW * dt;
    durSum += dt;
  }
  const avgProfileW = weightedSum / durSum;
  assert.ok(
    Math.abs(avgProfileW - multi.lowestSnapshot.combined.pTotalW) / Math.max(0.05, multi.lowestSnapshot.combined.pTotalW) < 0.08,
    `profile avg ${avgProfileW.toFixed(3)}W vs snapshot ${multi.lowestSnapshot.combined.pTotalW.toFixed(3)}W`
  );
});

test('autoMatchGlobalChannelMap recognizes V(BUS,HS) as VHds and V(HS,LS) as VLds without misclassifying V(HS,LS) as high-side', () => {
  const t = [0, 1e-6, 2e-6];
  const chs = [
    makeChannel('c_vhgs', 'V(HG,HS)', 'V', t, [0, 12, 0]),
    makeChannel('c_vhds', 'V(BUS,HS)', 'V', t, [48, 0.2, 48]),
    makeChannel('c_ihds', 'Id(M_H)', 'A', t, [0, 20, 0]),
    makeChannel('c_vlgs', 'V(LG,LS)', 'V', t, [12, 0, 12]),
    makeChannel('c_vlds', 'V(HS,LS)', 'V', t, [0.2, 48, 0.2]),
    makeChannel('c_ilds', 'Id(M_L)', 'A', t, [-20, 0, -20]),
  ];
  const matched = autoMatchGlobalChannelMap(chs);
  assert.equal(matched.topology, 'half_bridge');
  assert.equal(matched.vhds, 'c_vhds', 'V(BUS,HS) must match VHds');
  assert.equal(matched.vlds, 'c_vlds', 'V(HS,LS) must match VLds');
  assert.equal(matched.vhgs, 'c_vhgs');
  assert.equal(matched.vlgs, 'c_vlgs');

  // Even when only V(HS,LS) is present (low-side only), it must map to vlds, not vhds
  const lsOnly = autoMatchGlobalChannelMap([
    makeChannel('ls_g', 'V(LG,LS)', 'V', t, [12, 0, 12]),
    makeChannel('ls_d', 'V(HS,LS)', 'V', t, [0.2, 48, 0.2]),
    makeChannel('ls_i', 'Id(M_L)', 'A', t, [-20, 0, -20]),
  ]);
  assert.equal(lsOnly.topology, 'low_side');
  assert.equal(lsOnly.vlds, 'ls_d');
  assert.equal(lsOnly.vhds, '');
});

test('DPT low-side negative-current sync-rect matches Single-Leg without multi-cycle dead-time blowup, and auto-extracts Vbus & V_SD', () => {
  const hb = makeHalfBridgePwmSet({
    idPrefix: 'dpt_ls',
    fswHz: 20_000,
    cycles: 10,
    duty: 0.5,
    vBusV: 48,
    iLoadA: 20,
    rdsOhm: 0.01,
    tDeadH2LNs: 350,
    tDeadL2HNs: 550,
  });
  const channels = [hb.vhgs, hb.vhds, hb.ihds, hb.vlgs, hb.vlds, hb.ilds];
  const map = createEmptyGlobalChannelMap('half_bridge');
  map.vhgs = hb.vhgs.id;
  map.vhds = hb.vhds.id;
  map.ihds = hb.ihds.id;
  map.vlgs = hb.vlgs.id;
  map.vlds = hb.vlds.id;
  map.ilds = hb.ilds.id;

  const snap = computeUnifiedThermalSnapshot({
    channels,
    globalMap: map,
    selectedPhase: 'A',
    operatingRegime: 'fixed_duty',
  });
  assert.equal(snap.valid, true);
  assert.ok(snap.lowSide && snap.lowSide.loss.valid);

  // Build DPT view on low-side with 20 kHz & 50% duty auto-measured overrides
  const dptLs = buildDptResultFromSnapshot(snap, 'low', channels, {
    avgFswHz: 20_000,
    dutyCycle: 0.48,
    deadTimeNs: 600,
  });
  assert.ok(dptLs && dptLs.valid, 'Low-side DPT result must be valid');
  // Freewheeling is merged directly into Turn-On / Turn-Off switching windows (no standalone P_fw / DT bucket)
  assert.equal(snap.lowSide!.loss.pFreewheelW, 0, 'merged mode must have zero standalone pFreewheelW');
  assert.equal(dptLs!.pDtAvgW, 0, 'DPT LS must not double-count dead-time freewheeling separately');
  const expectedSwW = snap.lowSide!.loss.pSwTotalW;
  assert.ok(expectedSwW > 0.05 && expectedSwW < 2.5, `expected realistic merged SW+FW power, got ${expectedSwW}`);
  assert.ok(
    Math.abs(dptLs!.pSwTotalAvgW - expectedSwW) < 0.05,
    `DPT LS pSwTotalAvgW=${dptLs!.pSwTotalAvgW.toFixed(4)}W should match Single-Leg pSwTotalW=${expectedSwW.toFixed(4)}W`
  );
  // Conduction power must match Single-Leg lowSide.loss.pCondW (sync-rect negative Vds * negative Ids > 0)
  const expectedCondW = snap.lowSide!.loss.pCondW;
  assert.ok(expectedCondW > 1.0 && expectedCondW < 3.5, `expected realistic sync-rect cond power, got ${expectedCondW}`);
  assert.ok(
    Math.abs(dptLs!.pCondAvgW - expectedCondW) < 0.2,
    `DPT LS pCondAvgW=${dptLs!.pCondAvgW.toFixed(4)}W should match Single-Leg pCondW=${expectedCondW.toFixed(4)}W`
  );

  // Auto-extracted Vbus & body-diode V_SD
  const vb = extractMeasuredVbusFromChannels(null, hb.vlds);
  assert.ok(vb.vbusV !== null && Math.abs(vb.vbusV - 48) < 1.5, `vbus=${vb.vbusV}`);
  const vsd = extractMeasuredVsdFromChannels(hb.vlgs, hb.vlds, hb.ilds);
  assert.ok(vsd.vsdV !== null && Math.abs(vsd.vsdV - 0.8) < 0.08, `vsd=${vsd.vsdV}`);
  assert.ok(dptLs!.measuredVsdV !== null && Math.abs(dptLs!.measuredVsdV - 0.8) < 0.08, `dpt vsd=${dptLs!.measuredVsdV}`);
});

test('buildRealCyclePowerProfile aligns strictly to complete PWM cycles so plotted HS/LS/Leg curves match KPI totals with zero edge-stub spikes', () => {
  const hb = makeHalfBridgePwmSet({
    idPrefix: 'parity',
    fswHz: 20_000,
    cycles: 8,
    duty: 0.5,
    vBusV: 48,
    iLoadA: 25,
    rdsOhm: 0.012,
  });
  const channels = [hb.vhgs, hb.vhds, hb.ihds, hb.vlgs, hb.vlds, hb.ilds];
  const map = createEmptyGlobalChannelMap('half_bridge');
  map.vhgs = hb.vhgs.id;
  map.vhds = hb.vhds.id;
  map.ihds = hb.ihds.id;
  map.vlgs = hb.vlgs.id;
  map.vlds = hb.vlds.id;
  map.ilds = hb.ilds.id;

  const snap = computeUnifiedThermalSnapshot({
    channels,
    globalMap: map,
    selectedPhase: 'A',
    operatingRegime: 'fixed_duty',
  });
  assert.equal(snap.valid, true);
  const profile = buildRealCyclePowerProfile(snap);
  assert.ok(profile.points.length >= 4, `expected >=4 complete cycle bins, got ${profile.points.length}`);

  const kpiHigh = snap.highSide!.loss.pTotalW;
  const kpiLow = snap.lowSide!.loss.pTotalW;
  const kpiLeg = snap.combined.pTotalW;
  for (const pt of profile.points) {
    assert.ok(
      Math.abs(pt.pHighTotalW - kpiHigh) / Math.max(0.1, kpiHigh) < 0.15,
      `HS bin ${pt.pHighTotalW.toFixed(3)}W diverged from KPI ${kpiHigh.toFixed(3)}W`
    );
    assert.ok(
      Math.abs(pt.pLowTotalW - kpiLow) / Math.max(0.1, kpiLow) < 0.15,
      `LS bin ${pt.pLowTotalW.toFixed(3)}W diverged from KPI ${kpiLow.toFixed(3)}W`
    );
    assert.ok(
      Math.abs(pt.pLegTotalW - kpiLeg) / Math.max(0.1, kpiLeg) < 0.15,
      `Leg bin ${pt.pLegTotalW.toFixed(3)}W diverged from KPI ${kpiLeg.toFixed(3)}W`
    );
  }
});

test('fitMeasuredRdsOnVsTemp extracts consistent HS and LS Rds(on) across temperatures and fits Rds25 & alpha', () => {
  const run25 = makeHalfBridgePwmSet({ idPrefix: 'r25', suffix: ' [temp=25]', tjC: 25, runIndex: 0, rdsOhm: 0.010 });
  const run75 = makeHalfBridgePwmSet({ idPrefix: 'r75', suffix: ' [temp=75]', tjC: 75, runIndex: 1, rdsOhm: 0.014 });
  const run125 = makeHalfBridgePwmSet({ idPrefix: 'r125', suffix: ' [temp=125]', tjC: 125, runIndex: 2, rdsOhm: 0.018 });

  const allChannels = [
    run25.vhgs, run25.vhds, run25.ihds, run25.vlgs, run25.vlds, run25.ilds,
    run75.vhgs, run75.vhds, run75.ihds, run75.vlgs, run75.vlds, run75.ilds,
    run125.vhgs, run125.vhds, run125.ihds, run125.vlgs, run125.vlds, run125.ilds,
  ];
  const map = createEmptyGlobalChannelMap('half_bridge');
  map.vhgs = run25.vhgs.id;
  map.vhds = run25.vhds.id;
  map.ihds = run25.ihds.id;
  map.vlgs = run25.vlgs.id;
  map.vlds = run25.vlds.id;
  map.ilds = run25.ilds.id;

  const multi = computeMultiTempUnifiedSnapshot({
    channels: allChannels,
    globalMap: map,
    selectedPhase: 'A',
    operatingRegime: 'fixed_duty',
  });
  assert.equal(multi.valid, true);
  assert.equal(multi.steps.length, 3);

  const fit = fitMeasuredRdsOnVsTemp(multi.steps);
  assert.equal(fit.highPoints.length, 3);
  assert.equal(fit.lowPoints.length, 3);
  // True Rds(on): 10 mΩ @ 25°C, 14 mΩ @ 75°C, 18 mΩ @ 125°C -> Rds25 = 10 mΩ, slope = 0.08 mΩ/°C -> α = 0.80 %/°C
  assert.ok(fit.rds25Mohm !== null && Math.abs(fit.rds25Mohm - 10.0) < 0.4, `rds25=${fit.rds25Mohm}`);
  assert.ok(fit.alphaPctPerC !== null && Math.abs(fit.alphaPctPerC - 0.80) < 0.08, `alpha=${fit.alphaPctPerC}`);
  assert.ok(fit.hsLsMaxDiffPct !== null && fit.hsLsMaxDiffPct < 5.0, `hsLsMaxDiffPct=${fit.hsLsMaxDiffPct}`);
});

