import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyLtspiceStepFilter,
  extractLtspiceStepGroups,
  LTSPICE_STEP_FILTER_ALL,
  parseTimeInputToSec,
} from './scopeNavigation';
import { buildDptBoundaryPowerPoints } from './focThermal/singleLegAutoSync';
import { extractDualGateDeadTime, measureDualThresholdDeadTimes } from './focWaveformExtractor';
import { generateMosBreakdownTempLib, evaluateMosBreakdownAtTj } from './focThermal/halfBridgeLibExporter';
import type { TabState, WaveformChannel } from '../types/models';

function makeDummyChannel(
  id: string,
  name: string,
  opts: { runIndex?: number; stepLabel?: string; visible?: boolean } = {}
): WaveformChannel {
  const t = new Float64Array([0, 1e-6, 2e-6, 3e-6]);
  const v = new Float32Array([0, 1, 2, 3]);
  return {
    id,
    name,
    unit: 'V',
    color: '#06b6d4',
    visible: opts.visible ?? true,
    t,
    v,
    rawT: t,
    rawV: v,
    dt: 1e-6,
    fs: 1e6,
    scale: 1,
    offset: 0,
    coupling: 'DC',
    inverted: false,
    ltspiceRunIndex: opts.runIndex,
    ltspiceStepLabel: opts.stepLabel,
  } as unknown as WaveformChannel;
}

test('parseTimeInputToSec parses engineering units, plain seconds, negatives, and rejects garbage', () => {
  assert.ok(Math.abs((parseTimeInputToSec('50us') ?? 0) - 50e-6) < 1e-15);
  assert.ok(Math.abs((parseTimeInputToSec('50 µs') ?? 0) - 50e-6) < 1e-15);
  assert.ok(Math.abs((parseTimeInputToSec('1.25ms') ?? 0) - 1.25e-3) < 1e-15);
  assert.ok(Math.abs((parseTimeInputToSec('250ns') ?? 0) - 250e-9) < 1e-15);
  assert.ok(Math.abs((parseTimeInputToSec('400ps') ?? 0) - 400e-12) < 1e-18);
  assert.ok(Math.abs((parseTimeInputToSec('-10u') ?? 0) + 10e-6) < 1e-15);
  assert.ok(Math.abs((parseTimeInputToSec('2e-4') ?? 0) - 2e-4) < 1e-15);
  assert.ok(Math.abs((parseTimeInputToSec('0.5s') ?? 0) - 0.5) < 1e-15);
  assert.equal(parseTimeInputToSec(''), null);
  assert.equal(parseTimeInputToSec('abc'), null);
  assert.equal(parseTimeInputToSec('50kHz'), null);
});

test('extractLtspiceStepGroups and applyLtspiceStepFilter toggle only stepped channels while preserving non-stepped channels', () => {
  const c1 = makeDummyChannel('r0_v', 'V(vds) [Tj=25]', { runIndex: 0, stepLabel: 'Tj=25' });
  const c2 = makeDummyChannel('r0_i', 'Id(M1) [Tj=25]', { runIndex: 0, stepLabel: 'Tj=25' });
  const c3 = makeDummyChannel('r1_v', 'V(vds) [Tj=125]', { runIndex: 1, stepLabel: 'Tj=125' });
  const c4 = makeDummyChannel('r1_i', 'Id(M1) [Tj=125]', { runIndex: 1, stepLabel: 'Tj=125' });
  const mathCh = makeDummyChannel('m1', 'Math Power', { visible: true });

  const tab = {
    id: 'tab1',
    drawOrder: ['r0_v', 'r0_i', 'r1_v', 'r1_i', 'm1'],
    channels: { r0_v: c1, r0_i: c2, r1_v: c3, r1_i: c4, m1: mathCh },
  } as unknown as TabState;

  const groups = extractLtspiceStepGroups(tab);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].label, 'Tj=25');
  assert.equal(groups[1].label, 'Tj=125');

  assert.equal(applyLtspiceStepFilter(tab, groups[1].key), true);
  assert.equal(c1.visible, false);
  assert.equal(c2.visible, false);
  assert.equal(c3.visible, true);
  assert.equal(c4.visible, true);
  assert.equal(mathCh.visible, true); // non-stepped channel preserved

  assert.equal(applyLtspiceStepFilter(tab, LTSPICE_STEP_FILTER_ALL), true);
  assert.equal(c1.visible, true);
  assert.equal(c2.visible, true);
  assert.equal(c3.visible, true);
  assert.equal(c4.visible, true);
});

test('buildDptBoundaryPowerPoints inserts exact interpolated start/end boundary points and zero crossings on sparse samples', () => {
  // Sparse LTspice-like samples where tStart=0.5e-6 lies strictly between t=0 (P=0W) and t=1e-6 (P=100W)
  const time = new Float64Array([0, 1e-6, 2e-6, 3e-6]);
  const vds = new Float32Array([0, 10, 10, 10]);
  const ids = new Float32Array([0, 10, -10, 0]);

  const pts = buildDptBoundaryPowerPoints(time, vds, ids, 0.5e-6, 2.5e-6);
  assert.ok(pts.length >= 5);
  // Start boundary interpolated exactly at t=0.5us -> P=50W (eliminates missing bottom-left fill triangle!)
  assert.ok(Math.abs(pts[0].t - 0.5e-6) < 1e-15);
  assert.ok(Math.abs(pts[0].p - 50) < 1e-6);
  // Exact zero crossing between t=1us (P=100W) and t=2us (P=-100W) -> t=1.5us, P=0W
  const zeroCross = pts.find((pt) => Math.abs(pt.t - 1.5e-6) < 1e-12);
  assert.ok(zeroCross, 'expected exact interpolated zero crossing at 1.5us');
  assert.ok(Math.abs(zeroCross!.p) < 1e-9);
  // End boundary interpolated exactly at t=2.5us -> P=-50W
  const last = pts[pts.length - 1];
  assert.ok(Math.abs(last.t - 2.5e-6) < 1e-15);
  assert.ok(Math.abs(last.p + 50) < 1e-6);
});

test('measureDualThresholdDeadTimes measures asymmetric DT_1.6_UP, DT_1.6_DN, DT_1.0_UP, DT_1.0_DN accurately', () => {
  // Construct 4 PWM cycles at 100 kHz (T = 10 us) with linear 100 ns gate ramps (0V -> 10V at 0.1 V/ns)
  // At 10 ns/V:
  //   0V -> 1.0V takes 10 ns, 0V -> 1.6V takes 16 ns
  //   10V -> 1.6V takes 84 ns, 10V -> 1.0V takes 90 ns
  // If dead gap between 0V ends (fall end -> rise start) is G_dn (H->L) and G_up (L->H):
  //   At threshold V_th (with slope 0.1 V/ns):
  //   DT(V_th) = (V_th / 0.1) + G + (V_th / 0.1) = G + 20 * V_th (ns)
  // Let G_dn = 200 ns, G_up = 320 ns:
  //   DT_1.0_DN = 200 + 20 = 220 ns ; DT_1.6_DN = 200 + 32 = 232 ns
  //   DT_1.0_UP = 320 + 20 = 340 ns ; DT_1.6_UP = 320 + 32 = 352 ns
  const dtStep = 5e-9;
  const T = 10e-6;
  const nCycles = 4;
  const n = Math.floor((nCycles * T) / dtStep);
  const t = new Float64Array(n);
  const vh = new Float32Array(n);
  const vl = new Float32Array(n);

  const ramp = 100e-9;
  const gDn = 200e-9;
  const gUp = 320e-9;
  const hRiseStart = 0.1e-6;
  const hFallStart = 4.5e-6;
  const lRiseStart = hFallStart + ramp + gDn; // 4.8 us
  const lFallStart = T + hRiseStart - gUp - ramp; // 9.68 us (ends at 9.78 us, 320 ns before next hRise at 10.1 us)

  const evalTrap = (tc: number, r0: number, f0: number): number => {
    if (tc < r0) return 0;
    if (tc < r0 + ramp) return (10 * (tc - r0)) / ramp;
    if (tc < f0) return 10;
    if (tc < f0 + ramp) return 10 * (1 - (tc - f0) / ramp);
    return 0;
  };

  for (let i = 0; i < n; i++) {
    const ti = i * dtStep;
    t[i] = ti;
    const tc = ti % T;
    vh[i] = evalTrap(tc, hRiseStart, hFallStart);
    vl[i] = evalTrap(tc, lRiseStart, lFallStart);
  }

  const res = measureDualThresholdDeadTimes(t, vh, t, vl);
  assert.ok(res.dt16UpNs !== null && Math.abs(res.dt16UpNs - 352) < 1.5, `DT_1.6_UP=${res.dt16UpNs}`);
  assert.ok(res.dt16DnNs !== null && Math.abs(res.dt16DnNs - 232) < 1.5, `DT_1.6_DN=${res.dt16DnNs}`);
  assert.ok(res.dt10UpNs !== null && Math.abs(res.dt10UpNs - 340) < 1.5, `DT_1.0_UP=${res.dt10UpNs}`);
  assert.ok(res.dt10DnNs !== null && Math.abs(res.dt10DnNs - 220) < 1.5, `DT_1.0_DN=${res.dt10DnNs}`);

  const hCh = { ...makeDummyChannel('vh', 'VHgs'), t, v: vh, rawT: t, rawV: vh };
  const lCh = { ...makeDummyChannel('vl', 'VLgs'), t, v: vl, rawT: t, rawV: vl };
  const full = extractDualGateDeadTime(hCh, lCh);
  assert.equal(full.valid, true);
  assert.ok(full.summary.includes('DT_1.6_UP'));
  assert.ok(full.summary.includes('DT_1.0_DN'));
});

test('generateMosBreakdownTempLib avoids pow(), differentiates Single vs HB default names, removes Pfw pin, and conserves total power', () => {
  const hsSamples = [
    { tjC: 25, pCondW: 0.25, pTurnOnW: 0.45, pTurnOffW: 0.35, pFreewheelW: 0, pUnclassifiedW: 0.002 },
    { tjC: 85, pCondW: 0.31, pTurnOnW: 0.44, pTurnOffW: 0.34, pFreewheelW: 0, pUnclassifiedW: 0.002 },
    { tjC: 150, pCondW: 0.39, pTurnOnW: 0.43, pTurnOffW: 0.33, pFreewheelW: 0, pUnclassifiedW: 0.002 },
  ];
  const lsSamples = [
    { tjC: 25, pCondW: 0.18, pTurnOnW: 0.01, pTurnOffW: 0.01, pFreewheelW: 0.32, pUnclassifiedW: 0 },
    { tjC: 85, pCondW: 0.23, pTurnOnW: 0.01, pTurnOffW: 0.01, pFreewheelW: 0.28, pUnclassifiedW: 0 },
    { tjC: 150, pCondW: 0.29, pTurnOnW: 0.01, pTurnOffW: 0.01, pFreewheelW: 0.24, pUnclassifiedW: 0 },
  ];

  const single = generateMosBreakdownTempLib({
    topology: 'single_mos',
    highOrSingleSamples: hsSamples,
  });
  assert.equal(single.validation.valid, true);
  assert.equal(single.subcktName, 'MOS_LOSS_BREAKDOWN');
  assert.ok(single.netlist.includes('.SUBCKT MOS_LOSS_BREAKDOWN Tj Ptotal Pcond Pon Poff'));
  assert.equal(/\bpow\s*\(/i.test(single.netlist), false, 'single-MOS .lib must not use pow()');
  assert.ok(single.netlist.includes('V(dT)*V(dT)'));
  assert.equal(/\bPfw\b/.test(single.netlist), false, 'standalone Pfw pin must be omitted');

  const hb = generateMosBreakdownTempLib({
    topology: 'half_bridge',
    highOrSingleSamples: hsSamples,
    lowSamples: lsSamples,
  });
  assert.equal(hb.validation.valid, true);
  assert.equal(hb.subcktName, 'MOS_LOSS_BREAKDOWN_HB');
  assert.ok(
    hb.netlist.includes('.SUBCKT MOS_LOSS_BREAKDOWN_HB Tj_H Tj_L Ptotal_H Pcond_H Pon_H Poff_H Ptotal_L Pcond_L Pon_L Poff_L')
  );
  assert.equal(/\bpow\s*\(/i.test(hb.netlist), false, 'half-bridge .lib must not use pow()');
  assert.ok(hb.netlist.includes('V(dT_H)*V(dT_H)'));
  assert.ok(hb.netlist.includes('V(dT_L)*V(dT_L)'));

  // Verify LS freewheel (0.32 W at 25°C) is strictly conserved inside Pon + Poff
  const lsAt25 = evaluateMosBreakdownAtTj(hb.fitLow!, 25);
  assert.ok(Math.abs(lsAt25.pTotalW - (0.18 + 0.01 + 0.01 + 0.32)) < 0.01, `expected LS total ~0.52W, got ${lsAt25.pTotalW}`);
});
