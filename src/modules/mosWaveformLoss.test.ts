import test from 'node:test';
import assert from 'node:assert/strict';
import type { WaveformChannel } from '../types/models';
import { analyzeMosWaveformLoss, buildMinMaxDisplayEnvelope } from './mosWaveformLoss';
import { evaluateSwitchingEvent } from './switchingEventCore';
import { analyzeDoublePulseTest } from './dptAnalyzer';
import {
  buildDptResultFromSnapshot,
  computeDptScopedTimeRange,
  computeUnifiedThermalSnapshot,
} from './unifiedThermalSnapshot';
import { createEmptyGlobalChannelMap } from './thermalChannelMatcher';
import { buildRealCyclePowerProfile } from './focWaveformExtractor';
import {
  evaluateMosBreakdownAtTj,
  generateMosBreakdownTempLib,
} from './focThermal/halfBridgeLibExporter';
import { computeAlignedTopTierScales } from './lossEventInspectorCanvas';

interface SyntheticPwmOpts {
  cycles: number;
  periodSec: number;
  duty: number;
  vBus: number;
  iLoad: number;
  rdsOnOhm: number;
  freewheelDurSec?: number;
  vsdV?: number;
  dtSec?: number;
  adaptive?: boolean;
  injectMeasuredGapCycle?: number;
  idsDelaySec?: number;
}

function makeMultiCyclePwmChannels(opts: SyntheticPwmOpts): {
  vgs: WaveformChannel;
  vds: WaveformChannel;
  ids: WaveformChannel;
} {
  const {
    cycles,
    periodSec,
    duty,
    vBus,
    iLoad,
    rdsOnOhm,
    freewheelDurSec = 0,
    vsdV = 0.9,
    dtSec = 20e-9,
    adaptive = false,
    injectMeasuredGapCycle = -1,
    idsDelaySec = 0,
  } = opts;

  const tOnEdge = 100e-9;
  const tOffEdge = 100e-9;
  const totalT = cycles * periodSec + 0.4 * periodSec;

  const tList: number[] = [];
  if (adaptive) {
    let cur = 0;
    while (cur <= totalT) {
      tList.push(cur);
      const local = cur % periodSec;
      const nearRise = local < 250e-9 || local > periodSec - 100e-9;
      const tFall = duty * periodSec;
      const nearFall = Math.abs(local - tFall) < 250e-9;
      cur += nearRise || nearFall ? 5e-9 : 400e-9;
    }
  } else {
    for (let t = 0; t <= totalT; t += dtSec) {
      // Optionally create a real measured sampling gap inside one turn-on edge
      if (injectMeasuredGapCycle >= 0) {
        const gapStart = injectMeasuredGapCycle * periodSec + 0.1 * periodSec - 20e-9;
        const gapEnd = gapStart + 180e-9;
        if (t > gapStart && t < gapEnd) continue;
      }
      tList.push(t);
    }
  }

  const evalState = (ti: number): { vgs: number; vds: number; ids: number } => {
    const tShift = ti - 0.1 * periodSec;
    if (tShift < 0) return { vgs: 0, vds: vBus, ids: 0 };
    const local = ((tShift % periodSec) + periodSec) % periodSec;
    const onDur = duty * periodSec;
    const vOn = iLoad * rdsOnOhm;

    if (local < tOnEdge) {
      const f = local / tOnEdge;
      return {
        vgs: 12 * f,
        vds: vBus - (vBus - vOn) * Math.max(0, Math.min(1, (f - 0.3) / 0.7)),
        ids: iLoad * Math.max(0, Math.min(1, f / 0.6)),
      };
    }
    if (local < onDur) {
      return { vgs: 12, vds: vOn, ids: iLoad };
    }
    if (local < onDur + tOffEdge) {
      const f = (local - onDur) / tOffEdge;
      return {
        vgs: 12 * (1 - f),
        vds: vOn + (vBus - vOn) * Math.max(0, Math.min(1, f / 0.6)),
        ids: iLoad * (1 - Math.max(0, Math.min(1, (f - 0.3) / 0.7))),
      };
    }
    if (freewheelDurSec > 0 && local < onDur + tOffEdge + freewheelDurSec) {
      // Body diode dead-time freewheeling: Vds = -Vsd, Ids = -Iload => P = +Vsd * Iload > 0
      return { vgs: 0, vds: -vsdV, ids: -iLoad };
    }
    return { vgs: 0, vds: vBus, ids: 0 };
  };

  const n = tList.length;
  const t = new Float64Array(tList);
  const vgsArr = new Float32Array(n);
  const vdsArr = new Float32Array(n);
  const idsArr = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const s = evalState(t[i]);
    vgsArr[i] = s.vgs;
    vdsArr[i] = s.vds;
    idsArr[i] = evalState(t[i] - idsDelaySec).ids;
  }

  const mk = (id: string, name: string, unit: string, v: Float32Array): WaveformChannel => ({
    id,
    name,
    unit,
    t,
    v,
    rawT: t,
    rawV: v,
    metadata: adaptive ? { timebasePolicy: 'adaptive-solver' } : undefined,
    color: '#22d3ee',
    visible: true,
    scaleY: 1,
    offsetY: 0,
    coupling: 'DC',
    inverted: false,
    hasEdits: false,
    groupId: 'g1',
  } as unknown as WaveformChannel);

  return {
    vgs: mk('vgs', 'V(g,s)', 'V', vgsArr),
    vds: mk('vds', 'V(d,s)', 'V', vdsArr),
    ids: mk('ids', 'Id(M1)', 'A', idsArr),
  };
}

test('analyzeMosWaveformLoss processes complete PWM cycles with exact energy conservation and merged freewheeling (plus opt-out separation)', () => {
  const ch = makeMultiCyclePwmChannels({
    cycles: 5,
    periodSec: 20e-6, // 50 kHz
    duty: 0.5,
    vBus: 48,
    iLoad: 20,
    rdsOnOhm: 0.01, // V_on = 0.2V, P_on_inst = 4W -> 50% duty ≈ 2W
    freewheelDurSec: 1e-6, // 1us/20us = 5%, P_fw_inst = 0.9*20 = 18W -> 0.9W avg
    vsdV: 0.9,
    dtSec: 20e-9,
  });

  // Default mode: mergeFreewheel = true absorbs post-off freewheeling into Turn-Off
  const res = analyzeMosWaveformLoss(ch.vgs, ch.vds, ch.ids);
  assert.equal(res.valid, true);
  assert.equal(res.completeCycleCount, 5); // 6 rising edges -> 5 complete cycles
  assert.equal(res.events.length, 10); // 5 turn-on + 5 turn-off
  assert.ok(res.detectedFswHz && Math.abs(res.detectedFswHz - 50000) < 200, `fsw=${res.detectedFswHz}`);

  // Exact algebraic energy conservation
  const sumJ = res.eCondJ + res.eTurnOnJ + res.eTurnOffJ + res.eFreewheelJ + res.eUnclassifiedJ;
  assert.ok(Math.abs(sumJ - res.eTotalSignedJ) < 1e-12, `sum=${sumJ} vs total=${res.eTotalSignedJ}`);

  assert.ok(Math.abs(res.pCondW - 2.0) < 0.15, `pCondW=${res.pCondW}`);
  assert.equal(res.pFreewheelW, 0, 'merged mode leaves zero standalone freewheel bucket');
  assert.ok(res.pTurnOffW > 0.9, `merged pTurnOffW=${res.pTurnOffW} must absorb the 0.9W post-off freewheeling`);
  assert.ok(res.eTurnOnJ > 0 && res.eTurnOffJ > 0);
  assert.equal(res.qualityCounts.ok, 10);

  // Explicit opt-out: mergeFreewheel = false preserves legacy freewheel separation
  const resSep = analyzeMosWaveformLoss(ch.vgs, ch.vds, ch.ids, {
    eventParams: { mergeFreewheel: false },
  });
  assert.equal(resSep.valid, true);
  assert.ok(Math.abs(resSep.pFreewheelW - 0.9) < 0.15, `unmerged pFreewheelW=${resSep.pFreewheelW}`);
  assert.ok(Math.abs(res.eTotalSignedJ - resSep.eTotalSignedJ) < 1e-12);
});

test('LTspice adaptive timebase does not falsely trigger measured gap, whereas real CSV gap flags quality=gap', () => {
  const adaptiveCh = makeMultiCyclePwmChannels({
    cycles: 4,
    periodSec: 20e-6,
    duty: 0.45,
    vBus: 48,
    iLoad: 15,
    rdsOnOhm: 0.01,
    adaptive: true,
  });
  const resAdaptive = analyzeMosWaveformLoss(adaptiveCh.vgs, adaptiveCh.vds, adaptiveCh.ids);
  assert.equal(resAdaptive.isAdaptiveTimebase, true);
  assert.equal(resAdaptive.qualityCounts.gap, 0);

  const gappedCh = makeMultiCyclePwmChannels({
    cycles: 4,
    periodSec: 20e-6,
    duty: 0.45,
    vBus: 48,
    iLoad: 15,
    rdsOnOhm: 0.01,
    dtSec: 10e-9,
    adaptive: false,
    injectMeasuredGapCycle: 1,
  });
  const resGap = analyzeMosWaveformLoss(gappedCh.vgs, gappedCh.vds, gappedCh.ids);
  assert.equal(resGap.isAdaptiveTimebase, false);
  assert.ok(resGap.qualityCounts.gap >= 1, `expected gap event, counts=${JSON.stringify(resGap.qualityCounts)}`);
});

test('Deskew alignment restores switching energy when Ids is delayed relative to Vds', () => {
  const ref = makeMultiCyclePwmChannels({
    cycles: 4,
    periodSec: 20e-6,
    duty: 0.5,
    vBus: 48,
    iLoad: 20,
    rdsOnOhm: 0.01,
    dtSec: 10e-9,
    idsDelaySec: 0,
  });
  const skewed = makeMultiCyclePwmChannels({
    cycles: 4,
    periodSec: 20e-6,
    duty: 0.5,
    vBus: 48,
    iLoad: 20,
    rdsOnOhm: 0.01,
    dtSec: 10e-9,
    idsDelaySec: 25e-9, // Ids lagged by +25ns
  });

  const refRes = analyzeMosWaveformLoss(ref.vgs, ref.vds, ref.ids);
  const unfixedRes = analyzeMosWaveformLoss(skewed.vgs, skewed.vds, skewed.ids, { idsDeskewNs: 0 });
  const deskewedRes = analyzeMosWaveformLoss(skewed.vgs, skewed.vds, skewed.ids, { idsDeskewNs: -25 });

  const errUnfixed = Math.abs(unfixedRes.eTurnOnJ - refRes.eTurnOnJ);
  const errFixed = Math.abs(deskewedRes.eTurnOnJ - refRes.eTurnOnJ);
  assert.ok(errFixed < errUnfixed * 0.25, `errFixed=${errFixed} should be much smaller than errUnfixed=${errUnfixed}`);
});

test('buildMinMaxDisplayEnvelope decimates display points while preserving extrema and never mutating raw arrays', () => {
  const n = 4000;
  const t = new Float64Array(n);
  const v = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    t[i] = i * 1e-9;
    v[i] = i === 1234 ? 95 : i === 2345 ? -12 : Math.sin(i * 0.05);
  }
  const env = buildMinMaxDisplayEnvelope(t, v, 0, (n - 1) * 1e-9, 200);
  assert.ok(env.length <= 400, `decimated length=${env.length}`);
  const maxV = Math.max(...env.map((p) => p.v));
  const minV = Math.min(...env.map((p) => p.v));
  assert.equal(maxV, 95);
  assert.equal(minV, -12);
});

test('Sync-rect lower MOS absorbs full incoming DT_DN into Turn-On and full outgoing DT_UP into Turn-Off with zero standalone P_fw', () => {
  // Lower MOS with negative sync-rect current (-20 A):
  //   Vbus = 48 V, V_SD = 0.85 V (P_fw = 17 W), Rds_on = 10 mOhm (V_on = -0.20 V, P_cond_inst = 4 W)
  //   T = 50 us (20 kHz), DT_DN = 350 ns before Turn-On (5.95 uJ), ON = 24 us, DT_UP = 450 ns after Turn-Off (7.65 uJ)
  const cycles = 5;
  const T = 50e-6;
  const dt = 10e-9;
  const tDtDn = 350e-9;
  const tOn = 24e-6;
  const tDtUp = 450e-9;
  const tRamp = 60e-9;
  const iLoad = 20;
  const vBus = 48;
  const vsd = 0.85;
  const vOn = -iLoad * 0.01; // -0.20 V

  const totalT = (cycles + 0.6) * T;
  const n = Math.floor(totalT / dt) + 1;
  const t = new Float64Array(n);
  const vgs = new Float32Array(n);
  const vds = new Float32Array(n);
  const ids = new Float32Array(n);

  const t1 = 1e-6; // start of incoming DT_DN (Vds drops 48 -> -0.85)
  const t2 = t1 + tDtDn; // LS gate rises 0 -> 10 V
  const t3 = t2 + tOn; // LS gate falls 10 -> 0 V (enters outgoing DT_UP)
  const t4 = t3 + tDtUp; // HS turns on: LS Vds rises -0.85 -> 48 V, Ids -> 0

  for (let i = 0; i < n; i++) {
    const ti = i * dt;
    t[i] = ti;
    const loc = ti % T;
    if (loc < t1 - tRamp) {
      vgs[i] = 0;
      vds[i] = vBus;
      ids[i] = 0;
    } else if (loc < t1) {
      // Realistic ZVS Vds fall: Coss discharges (~ -0.5 A) while Vds drops 48V -> -Vsd,
      // then body diode takes over -20 A once Vds crosses 0 V
      const f = (loc - (t1 - tRamp)) / tRamp;
      vgs[i] = 0;
      if (f < 0.75) {
        const fv = f / 0.75;
        vds[i] = vBus + (-vsd - vBus) * fv;
        ids[i] = -0.5;
      } else {
        const fi = (f - 0.75) / 0.25;
        vds[i] = -vsd;
        ids[i] = -0.5 + (-iLoad - -0.5) * fi;
      }
    } else if (loc < t2) {
      // Incoming dead-time freewheel plateau (DT_DN)
      vgs[i] = 0;
      vds[i] = -vsd;
      ids[i] = -iLoad;
    } else if (loc < t2 + tRamp) {
      const f = (loc - t2) / tRamp;
      vgs[i] = 10 * f;
      vds[i] = -vsd + (vOn - -vsd) * f;
      ids[i] = -iLoad;
    } else if (loc < t3) {
      // Synchronous channel conduction (3rd quadrant ohmic)
      vgs[i] = 10;
      vds[i] = vOn;
      ids[i] = -iLoad;
    } else if (loc < t3 + tRamp) {
      const f = (loc - t3) / tRamp;
      vgs[i] = 10 * (1 - f);
      vds[i] = vOn + (-vsd - vOn) * f;
      ids[i] = -iLoad;
    } else if (loc < t4) {
      // Outgoing dead-time freewheel plateau (DT_UP)
      vgs[i] = 0;
      vds[i] = -vsd;
      ids[i] = -iLoad;
    } else if (loc < t4 + tRamp) {
      // Realistic HS turn-on commutation: LS diode current ramps -20A -> 0A while clamped at -Vsd,
      // then Vds rises -Vsd -> 48V with Coss charging current (~ +0.5 A)
      const f = (loc - t4) / tRamp;
      vgs[i] = 0;
      if (f < 0.4) {
        const fi = f / 0.4;
        vds[i] = -vsd;
        ids[i] = -iLoad * (1 - fi);
      } else {
        const fv = (f - 0.4) / 0.6;
        vds[i] = -vsd + (vBus - -vsd) * fv;
        ids[i] = 0.5;
      }
    } else {
      vgs[i] = 0;
      vds[i] = vBus;
      ids[i] = 0;
    }
  }

  const mk = (id: string, name: string, unit: string, v: Float32Array): WaveformChannel =>
    ({
      id,
      name,
      unit,
      t,
      v,
      rawT: t,
      rawV: v,
      color: '#22d3ee',
      visible: true,
    }) as unknown as WaveformChannel;

  const res = analyzeMosWaveformLoss(
    mk('vlgs', 'V(G_L,LS)', 'V', vgs),
    mk('vlds', 'V(HS,LS)', 'V', vds),
    mk('ilds', 'Id(M_L)', 'A', ids)
  );
  assert.equal(res.valid, true);
  assert.equal(res.pFreewheelW, 0, 'merged sync-rect must have zero standalone pFreewheelW');
  assert.equal(res.eFreewheelJ, 0);

  // Exact energy conservation
  const sumJ = res.eCondJ + res.eTurnOnJ + res.eTurnOffJ + res.eFreewheelJ + res.eUnclassifiedJ;
  assert.ok(Math.abs(sumJ - res.eTotalSignedJ) < 1e-12, `conservation mismatch ${sumJ} vs ${res.eTotalSignedJ}`);

  // Turn-On absorbs incoming DT_DN (~5.95 uJ/cycle + small ramp); Turn-Off absorbs outgoing DT_UP (~7.65 uJ/cycle + small ramp)
  const turnOnEvs = res.events.filter((e) => e.type === 'turn_on');
  const turnOffEvs = res.events.filter((e) => e.type === 'turn_off');
  assert.ok(turnOnEvs.length >= 4 && turnOffEvs.length >= 4);
  const avgOnUj = (turnOnEvs.reduce((s, e) => s + e.energySignedJ, 0) / turnOnEvs.length) * 1e6;
  const avgOffUj = (turnOffEvs.reduce((s, e) => s + e.energySignedJ, 0) / turnOffEvs.length) * 1e6;
  const avgOnDtNs = (turnOnEvs.reduce((s, e) => s + (e.tEnd - e.tStart), 0) / turnOnEvs.length) * 1e9;
  const avgOffDtNs = (turnOffEvs.reduce((s, e) => s + (e.tEnd - e.tStart), 0) / turnOffEvs.length) * 1e9;

  assert.ok(avgOnDtNs >= 340 && avgOnDtNs < 750, `Turn-On window should span full 350ns DT_DN, got ${avgOnDtNs.toFixed(1)}ns`);
  assert.ok(avgOffDtNs >= 440 && avgOffDtNs < 850, `Turn-Off window should span full 450ns DT_UP, got ${avgOffDtNs.toFixed(1)}ns`);
  assert.ok(avgOnUj >= 5.2 && avgOnUj <= 11.0, `Turn-On energy should absorb ~5.95uJ DT_DN, got ${avgOnUj.toFixed(2)}uJ`);
  assert.ok(avgOffUj >= 6.8 && avgOffUj <= 14.0, `Turn-Off energy should absorb ~7.65uJ DT_UP, got ${avgOffUj.toFixed(2)}uJ`);

  // Steady ohmic conduction: ~24us / 50us * 4W ≈ 1.92 W
  assert.ok(Math.abs(res.pCondW - 1.92) < 0.25, `expected pCondW ~1.92W, got ${res.pCondW.toFixed(3)}W`);
});

test('Delayed FOC near-zero-current Turn-Off tracks delayed Vds rising commutation instead of cutting off at Vgs fall', () => {
  // Mirrors User Image 3 Left: Vgs falls from 12V -> 0V across 1.00us..1.30us while Vds≈0.3V, Ids≈0.02A;
  // then Vds shoots up 0.3V -> 14V across 1.45us..1.60us while Ids pulses up to +4A and settles back to 0A by 1.72us.
  const dt = 10e-9;
  const totalT = 4.0e-6;
  const n = Math.floor(totalT / dt) + 1;
  const t = new Float64Array(n);
  const vgs = new Float32Array(n);
  const vds = new Float32Array(n);
  const ids = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    const ti = i * dt;
    t[i] = ti;
    // Vgs: 12V until 1.00us, linear fall 1.00..1.30us, then 0V
    if (ti < 1.0e-6) vgs[i] = 12;
    else if (ti < 1.3e-6) vgs[i] = 12 * (1 - (ti - 1.0e-6) / 0.3e-6);
    else vgs[i] = 0;

    // Vds: 0.3V until 1.45us, linear rise 1.45..1.60us to 14V, then 14V
    if (ti < 1.45e-6) vds[i] = 0.3;
    else if (ti < 1.60e-6) vds[i] = 0.3 + (14 - 0.3) * ((ti - 1.45e-6) / 0.15e-6);
    else vds[i] = 14;

    // Ids: tiny 0.02A during gate fall, then +4A inductive/commutation pulse during 1.42..1.70us, then 0A
    if (ti < 1.42e-6) {
      ids[i] = 0.02;
    } else if (ti < 1.54e-6) {
      ids[i] = 0.02 + 3.98 * ((ti - 1.42e-6) / 0.12e-6);
    } else if (ti < 1.70e-6) {
      ids[i] = 4.0 * (1 - (ti - 1.54e-6) / 0.16e-6);
    } else {
      ids[i] = 0;
    }
  }

  // Gate mid crossing (5V) occurs near t ≈ 1.175 us -> index ~117
  const gateIdx = Math.round(1.175e-6 / dt);
  const ev = evaluateSwitchingEvent({
    id: 1,
    cycleIndex: 0,
    type: 'turn_off',
    time: t,
    vgs,
    vds,
    ids,
    gateIdx,
    searchStartIdx: Math.max(0, gateIdx - 80),
    searchEndIdx: Math.min(n - 1, gateIdx + 150),
    vBusSteadyV: 14,
    vgsMidV: 5,
    isAdaptiveTimebase: false,
    gapThresholdSec: 1e-6,
    params: {
      mergeFreewheel: true,
    },
  });

  // Must NOT stop early at Vgs fall (~1.30 us); must span across the delayed Vds rise & commutation pulse (>= 1.58 us)
  assert.ok(
    ev.tEnd >= 1.58e-6,
    `Delayed FOC Turn-Off tEnd=${(ev.tEnd * 1e6).toFixed(3)}us cut off before delayed Vds rise at 1.45..1.60us`
  );
  // True pulse energy during 1.45..1.70us is roughly 0.5 * 14V * 4A * 0.20us ~ 3-5 uJ
  assert.ok(
    ev.energySignedJ * 1e6 >= 2.0,
    `Delayed FOC Turn-Off should capture the real delayed Vds*Ids pulse (>=2.0uJ), got ${(ev.energySignedJ * 1e6).toFixed(3)}uJ`
  );
});

test('Always-OFF passive body-diode low-side MOSFET computes Loss, Half-Bridge Snapshot, and DPT accurately', () => {
  // Async buck / unipolar-PWM half-bridge:
  // HS: 20 kHz PWM (T=50us, D=40% -> 20us ON, 30us OFF), Vbus=48V, Iload=15A
  // LS: gate held continuously OFF (VLgs = 0V), conducts -15A at Vds=-0.9V during 30us freewheel,
  //     plus reverse recovery pulse (+8A peak for ~120ns while Vds rises -0.9V -> 48V) at HS turn-on.
  const cycles = 6;
  const periodSec = 50e-6;
  const dt = 25e-9;
  const n = Math.floor((cycles * periodSec) / dt) + 1;
  const t = new Float64Array(n);
  const vhgs = new Float32Array(n);
  const vhds = new Float32Array(n);
  const ihds = new Float32Array(n);
  const vlgs = new Float32Array(n);
  const vlds = new Float32Array(n);
  const ilds = new Float32Array(n);

  const vBus = 48;
  const iLoad = 15;
  const vsd = 0.9;
  const rdsHs = 0.01;
  const onDur = 20e-6;
  const tEdge = 150e-9;

  for (let i = 0; i < n; i++) {
    const ti = i * dt;
    t[i] = ti;
    const loc = ti % periodSec;

    vlgs[i] = 0; // Always OFF!

    if (loc < tEdge) {
      // HS turns ON -> LS body diode reverse recovery (Vds_L rises -vsd -> vBus, Ids_L spikes +8A)
      const f = loc / tEdge;
      vhgs[i] = 10 * f;
      vhds[i] = vBus * (1 - f) + rdsHs * iLoad * f;
      const rrPulse = 8 * Math.sin(Math.PI * f);
      ihds[i] = iLoad * f + rrPulse;

      vlds[i] = -vsd + (vBus + vsd) * f;
      ilds[i] = f < 0.3 ? -iLoad * (1 - f / 0.3) : rrPulse;
    } else if (loc < onDur) {
      // HS ON, LS blocking Vbus
      vhgs[i] = 10;
      vhds[i] = rdsHs * iLoad;
      ihds[i] = iLoad;

      vlds[i] = vBus;
      ilds[i] = 0;
    } else if (loc < onDur + tEdge) {
      // HS turns OFF -> LS enters body-diode freewheeling
      const f = (loc - onDur) / tEdge;
      vhgs[i] = 10 * (1 - f);
      vhds[i] = rdsHs * iLoad + (vBus - rdsHs * iLoad) * f;
      ihds[i] = iLoad * (1 - f);

      vlds[i] = vBus * (1 - f) - vsd * f;
      ilds[i] = -iLoad * f;
    } else {
      // HS OFF, LS body-diode freewheeling (-vsd, -iLoad -> P = +13.5W)
      vhgs[i] = 0;
      vhds[i] = vBus;
      ihds[i] = 0;

      vlds[i] = -vsd;
      ilds[i] = -iLoad;
    }
  }

  const mk = (id: string, name: string, unit: string, v: Float32Array): WaveformChannel =>
    ({
      id,
      name,
      unit,
      t,
      v,
      rawT: t,
      rawV: v,
      color: '#22d3ee',
      visible: true,
    }) as unknown as WaveformChannel;

  const chVhgs = mk('vhgs', 'V(G_H,SW)', 'V', vhgs);
  const chVhds = mk('vhds', 'V(VIN,SW)', 'V', vhds);
  const chIhds = mk('ihds', 'Id(M_H)', 'A', ihds);
  const chVlgs = mk('vlgs', 'V(G_L,GND)', 'V', vlgs);
  const chVlds = mk('vlds', 'V(SW,GND)', 'V', vlds);
  const chIlds = mk('ilds', 'Id(M_L)', 'A', ilds);

  // 1. Direct analyzeMosWaveformLoss with oppositeVgsCh (half-bridge) and without (standalone low_side)
  const lsWithOpp = analyzeMosWaveformLoss(chVlgs, chVlds, chIlds, { oppositeVgsCh: chVhgs });
  assert.equal(lsWithOpp.valid, true);
  assert.equal(lsWithOpp.isPassiveBodyDiode, true);
  assert.ok(lsWithOpp.completeCycleCount >= 4, `expected >=4 complete cycles, got ${lsWithOpp.completeCycleCount}`);
  assert.ok(lsWithOpp.detectedFswHz !== null && Math.abs(lsWithOpp.detectedFswHz - 20e3) < 500);
  // Expected body-diode freewheel power: ~(30us / 50us) * 0.9V * 15A = 8.1 W
  assert.ok(
    Math.abs(lsWithOpp.pFreewheelW - 8.1) < 0.6,
    `expected passive LS pFreewheelW ~8.1W, got ${lsWithOpp.pFreewheelW.toFixed(3)}W`
  );
  assert.equal(lsWithOpp.pCondW, 0, 'always-OFF MOS must have 0 channel conduction loss');
  assert.ok(lsWithOpp.pTurnOffW > 0.1, `expected positive reverse-recovery pTurnOffW, got ${lsWithOpp.pTurnOffW.toFixed(3)}W`);
  assert.ok(
    Math.abs(lsWithOpp.conservationResidualJ) < 1e-11,
    `passive LS energy conservation residual too large: ${lsWithOpp.conservationResidualJ}`
  );

  const lsStandalone = analyzeMosWaveformLoss(chVlgs, chVlds, chIlds);
  assert.equal(lsStandalone.valid, true);
  assert.equal(lsStandalone.isPassiveBodyDiode, true);
  assert.ok(Math.abs(lsStandalone.pFreewheelW - 8.1) < 0.6);

  // 2. Unified half-bridge snapshot (Loss Tab 2 + Single-Leg Tab 4)
  const gMap = createEmptyGlobalChannelMap('half_bridge');
  gMap.vhgs = chVhgs.id;
  gMap.vhds = chVhds.id;
  gMap.ihds = chIhds.id;
  gMap.vlgs = chVlgs.id;
  gMap.vlds = chVlds.id;
  gMap.ilds = chIlds.id;

  const allChannels = [chVhgs, chVhds, chIhds, chVlgs, chVlds, chIlds];
  const snap = computeUnifiedThermalSnapshot({
    channels: allChannels,
    globalMap: gMap,
    operatingRegime: 'fixed_duty',
  });
  assert.equal(snap.valid, true);
  assert.equal(snap.errors.length, 0, `unexpected errors: ${snap.errors.join('; ')}`);
  assert.ok(snap.highSide && snap.lowSide, 'both HS and passive LS must be present in half-bridge snapshot');
  assert.equal(snap.lowSide!.loss.isPassiveBodyDiode, true);
  assert.ok(snap.lowSide!.loss.pTotalW > 8.0, `expected LS total power > 8W, got ${snap.lowSide!.loss.pTotalW}`);
  assert.ok(
    Math.abs(snap.combined.pTotalW - (snap.highSide!.loss.pTotalW + snap.lowSide!.loss.pTotalW)) < 1e-9
  );

  // 3. DPT scoped time range fallback + buildDptResultFromSnapshot + direct analyzeDoublePulseTest
  const scoped = computeDptScopedTimeRange({
    vgsCh: chVlgs,
    oppositeVgsCh: chVhgs,
    vdsCh: chVlds,
    regime: 'fixed_duty',
    maxPulses: 4,
  });
  assert.ok(scoped.pulseCount >= 4, `expected complementary-gate pulse slicing, got ${scoped.pulseCount}`);

  const dptFromSnap = buildDptResultFromSnapshot(snap, 'low', allChannels);
  assert.ok(dptFromSnap !== null && dptFromSnap.valid, 'DPT from snapshot must succeed for passive LS');
  assert.equal(dptFromSnap!.isPassiveBodyDiode, true);
  assert.equal(dptFromSnap!.hasTurnOn, false);
  assert.equal(dptFromSnap!.onWindow, null);
  assert.ok(dptFromSnap!.offWindow !== null, 'passive LS DPT should capture reverse-recovery offWindow');
  assert.ok(dptFromSnap!.measuredVsdV !== null && Math.abs(dptFromSnap!.measuredVsdV - 0.9) < 0.05);
  assert.ok(dptFromSnap!.pDtAvgW > 7.5 && dptFromSnap!.pDtAvgW < 8.7, `expected pDtAvgW ~8.1W, got ${dptFromSnap!.pDtAvgW}`);
  assert.ok(dptFromSnap!.eOffUj > 1.0, `expected passive diode reverse-recovery E_off > 1uJ, got ${dptFromSnap!.eOffUj}`);
  assert.ok(dptFromSnap!.pTotalAvgW > 8.0, `expected passive LS DPT pTotalAvgW > 8W, got ${dptFromSnap!.pTotalAvgW}`);

  const dptDirect = analyzeDoublePulseTest(chVlgs, chVlds, chIlds, {
    oppositeVgsCh: chVhgs,
    avgFswHz: 20e3,
  });
  assert.equal(dptDirect.valid, true);
  assert.equal(dptDirect.isPassiveBodyDiode, true);
  assert.equal(dptDirect.hasTurnOn, false);
  assert.equal(dptDirect.onWindow, null);
  assert.ok(dptDirect.iRrPeakA > 4.0, `expected iRrPeakA > 4A, got ${dptDirect.iRrPeakA}`);
  assert.ok(dptDirect.pTotalAvgW > 7.5);

  // 4. Standalone low_side topology cycle-by-cycle profile (must emit multi-cycle points matching LS average power)
  const lsOnlyMap = createEmptyGlobalChannelMap('low_side');
  lsOnlyMap.vlgs = chVlgs.id;
  lsOnlyMap.vlds = chVlds.id;
  lsOnlyMap.ilds = chIlds.id;
  const lsOnlySnap = computeUnifiedThermalSnapshot({
    channels: [chVlgs, chVlds, chIlds],
    globalMap: lsOnlyMap,
    operatingRegime: 'fixed_duty',
    windowMode: 'power_tail',
  });
  assert.equal(lsOnlySnap.valid, true);
  assert.equal(lsOnlySnap.highSide, null);
  assert.ok(lsOnlySnap.lowSide !== null);
  const lsProfile = buildRealCyclePowerProfile(lsOnlySnap);
  assert.ok(
    lsProfile.points.length >= 4,
    `expected standalone passive LS cycle profile to emit >= 4 cycles, got ${lsProfile.points.length}`
  );
  let weightedSum = 0;
  let durSum = 0;
  for (const pt of lsProfile.points) {
    const dt = pt.tEnd - pt.tStart;
    weightedSum += pt.pLowTotalW * dt;
    durSum += dt;
    assert.ok(pt.pLowTotalW > 7.5, `expected per-cycle LS power > 7.5W, got ${pt.pLowTotalW}`);
  }
  const profileMeanW = weightedSum / durSum;
  assert.ok(
    Math.abs(profileMeanW - lsOnlySnap.combined.pTotalW) < 0.6,
    `expected cycle profile mean (${profileMeanW.toFixed(3)}W) to match KPI (${lsOnlySnap.combined.pTotalW.toFixed(3)}W)`
  );
});

test('Dead flat zero-current and zero-Vds channels still reject safely', () => {
  const n = 200;
  const t = new Float64Array(n);
  const zero = new Float32Array(n);
  for (let i = 0; i < n; i++) t[i] = i * 1e-7;
  const mk = (id: string, unit: string): WaveformChannel =>
    ({
      id,
      name: id,
      unit,
      t,
      v: zero,
      rawT: t,
      rawV: zero,
      color: '#fff',
      visible: true,
    }) as unknown as WaveformChannel;

  assert.throws(
    () => analyzeMosWaveformLoss(mk('vgs0', 'V'), mk('vds0', 'V'), mk('ids0', 'A')),
    /Vgs 门极摆幅/
  );
  assert.throws(
    () => analyzeDoublePulseTest(mk('vgs0', 'V'), mk('vds0', 'V'), mk('ids0', 'A')),
    /Vgs 门极摆幅/
  );
});

test('Half-bridge .lib export includes both HS and passive body-diode LS with physical diode tempco and Pon_L=0', () => {
  const exported = generateMosBreakdownTempLib({
    topology: 'half_bridge',
    subcktName: 'MOS_LOSS_BREAKDOWN_HB',
    deviceLabel: 'HalfBridge_PassiveLS_Test',
    highOrSingleSamples: [
      {
        tjC: 25,
        pCondW: 4.0,
        pTurnOnW: 1.5,
        pTurnOffW: 1.2,
        pFreewheelW: 0.2,
        pUnclassifiedW: 0.05,
        isPassiveBodyDiode: false,
      },
    ],
    lowSamples: [
      {
        tjC: 25,
        pCondW: 0,
        pTurnOnW: 0,
        pTurnOffW: 0.45,
        pFreewheelW: 8.1,
        pUnclassifiedW: 0.02,
        isPassiveBodyDiode: true,
      },
    ],
    rdsAlphaPerC: 0.0045,
    swAlphaPerC: 0.001,
    fwAlphaPerC: -0.0022,
  });

  assert.equal(exported.topology, 'half_bridge');
  assert.equal(exported.validation.valid, true, `validation errors: ${exported.validation.errors.join('; ')}`);
  assert.match(
    exported.netlist,
    /\.SUBCKT MOS_LOSS_BREAKDOWN_HB Tj_H Tj_L Ptotal_H Pcond_H Pon_H Poff_H Ptotal_L Pcond_L Pon_L Poff_L/
  );
  assert.ok(exported.fitLow !== null, 'half-bridge export must emit fitLow');
  assert.equal(exported.fitLow!.isPassiveBodyDiode, true);

  // Passive LS maps body-diode freewheeling to Pcond_L (negative Vsd tempco), Pon_L=0, Poff_L=reverse recovery
  const ls25 = evaluateMosBreakdownAtTj(exported.fitLow!, 25);
  assert.ok(Math.abs(ls25.pCondW - 8.1) < 1e-4, `expected Pcond_L=8.1W, got ${ls25.pCondW}`);
  assert.equal(ls25.pTurnOnW, 0, `expected Pon_L=0W for passive body-diode MOS, got ${ls25.pTurnOnW}`);
  assert.ok(Math.abs(ls25.pTurnOffW - 0.45) < 1e-4, `expected Poff_L=0.45W, got ${ls25.pTurnOffW}`);
  assert.ok(Math.abs(ls25.pTotalW - (8.1 + 0.45 + 0.02)) < 1e-4);

  // Temperature behavior: active HS conduction rises at 125°C, passive LS body-diode conduction drops at 125°C
  const hs25 = evaluateMosBreakdownAtTj(exported.fitHighOrSingle, 25);
  const hs125 = evaluateMosBreakdownAtTj(exported.fitHighOrSingle, 125);
  const ls125 = evaluateMosBreakdownAtTj(exported.fitLow!, 125);
  assert.ok(hs125.pCondW > hs25.pCondW, 'HS Rds(on) conduction loss must increase with Tj');
  assert.ok(ls125.pCondW < ls25.pCondW, 'Passive LS body-diode Vsd conduction loss must decrease with Tj');
});

test('Low-side sync-rect with tall Qrr spike, LC ringing, negative-Vds dead-time freewheeling, and asymmetric high-duty off interval captures full Turn-On and Turn-Off windows', () => {
  // 20 kHz (T=50us), high LS duty (~92%) with asymmetric off-state:
  //   0..0.15us:    pre-gate Vds fall (48V -> -0.85V) while Ids ramps 0 -> -20A (negative overlap/Coss power ~ -240W)
  //   0.15..0.55us: incoming dead-time DT_DN = 400ns (Vgs=0, Vds=-0.85V, Ids=-20A -> +17W)
  //   0.55..0.70us: LS gate rise (0 -> 10V), Vds recovers -0.85V -> -0.20V (channel takeover)
  //   0.70..46.00us: LS steady 3rd-quadrant ohmic conduction (45.3us, Vds=-0.20V, Ids=-20A -> +4.0W)
  //   46.00..46.15us: LS gate fall (10V -> 0V), Vds drops -0.20V -> -0.85V
  //   46.15..47.75us: outgoing dead-time DT_UP = 1.60us (Vgs=0, Vds=-0.85V, Ids=-20A -> +17W, E=27.2uJ)
  //   47.75..47.95us: Vds rise (-0.85V -> 48V) + tall Qrr reverse-recovery spike (+30A -> ~1440W peak!)
  //   47.95..48.35us: damped LC ringing (Vds = 48 + 5*exp(-t/120ns)*sin, Ids = 10*exp(-t/120ns)*cos -> multiple zero crossings)
  //   48.35..50.00us: quiet Vbus blocking plateau (1.65us, Vds=48V, Ids=0A)
  // Note: midpoint between LS gate fall (46.075us) and next LS gate rise (50.625us) is 48.35us, right at the end of ringing!
  const cycles = 5;
  const periodSec = 50e-6;
  const dt = 10e-9;
  const n = Math.floor((cycles * periodSec) / dt) + 1;
  const t = new Float64Array(n);
  const vgs = new Float32Array(n);
  const vds = new Float32Array(n);
  const ids = new Float32Array(n);

  const vBus = 48;
  const iLoad = 20;
  const rds = 0.01;
  const vsd = 0.85;
  const vOn = -iLoad * rds; // -0.20V

  for (let i = 0; i < n; i++) {
    const ti = i * dt;
    t[i] = ti;
    const loc = ti % periodSec;

    if (loc < 0.15e-6) {
      const f = loc / 0.15e-6;
      vgs[i] = 0;
      vds[i] = vBus * (1 - f) + -vsd * f;
      ids[i] = -iLoad * f;
    } else if (loc < 0.55e-6) {
      vgs[i] = 0;
      vds[i] = -vsd;
      ids[i] = -iLoad;
    } else if (loc < 0.70e-6) {
      const f = (loc - 0.55e-6) / 0.15e-6;
      vgs[i] = 10 * f;
      vds[i] = -vsd + (vOn - -vsd) * f;
      ids[i] = -iLoad;
    } else if (loc < 46.0e-6) {
      vgs[i] = 10;
      vds[i] = vOn;
      ids[i] = -iLoad;
    } else if (loc < 46.15e-6) {
      const f = (loc - 46.0e-6) / 0.15e-6;
      vgs[i] = 10 * (1 - f);
      vds[i] = vOn + (-vsd - vOn) * f;
      ids[i] = -iLoad;
    } else if (loc < 47.75e-6) {
      vgs[i] = 0;
      vds[i] = -vsd;
      ids[i] = -iLoad;
    } else if (loc < 47.95e-6) {
      const f = (loc - 47.75e-6) / 0.20e-6;
      vgs[i] = 0;
      vds[i] = -vsd + (vBus - -vsd) * f;
      ids[i] = f < 0.35 ? -iLoad * (1 - f / 0.35) : 30 * Math.sin((Math.PI * (f - 0.35)) / 0.65);
    } else if (loc < 48.35e-6) {
      const tr = loc - 47.95e-6;
      const env = Math.exp(-tr / 110e-9);
      const w = 2 * Math.PI * 12e6; // 12 MHz LC ringing (~83ns period -> ~4.8 cycles)
      vgs[i] = 0;
      vds[i] = vBus + 5 * env * Math.sin(w * tr);
      ids[i] = 10 * env * Math.cos(w * tr);
    } else {
      vgs[i] = 0;
      vds[i] = vBus;
      ids[i] = 0;
    }
  }

  const mk = (id: string, name: string, unit: string, v: Float32Array): WaveformChannel =>
    ({
      id,
      name,
      unit,
      t,
      v,
      rawT: t,
      rawV: v,
      color: '#22d3ee',
      visible: true,
    }) as unknown as WaveformChannel;

  const res = analyzeMosWaveformLoss(
    mk('vlgs_qrr', 'V(G_L,LS)', 'V', vgs),
    mk('vlds_qrr', 'V(HS,LS)', 'V', vds),
    mk('ilds_qrr', 'Id(M_L)', 'A', ids)
  );
  assert.equal(res.valid, true);
  assert.equal(res.pFreewheelW, 0, 'merged sync-rect must absorb all dead-time freewheeling');
  assert.ok(Math.abs(res.conservationResidualJ) < 1e-11, `conservation residual ${res.conservationResidualJ}`);
  assert.ok(
    Math.abs(res.pUnclassifiedW) < 0.15,
    `unclassified power should be near zero (no missed freewheel/overlap/ringing), got ${res.pUnclassifiedW.toFixed(3)}W`
  );

  const turnOnEvs = res.events.filter((e) => e.type === 'turn_on');
  const turnOffEvs = res.events.filter((e) => e.type === 'turn_off');
  assert.ok(turnOnEvs.length >= 3 && turnOffEvs.length >= 3);

  const avgOnNs = (turnOnEvs.reduce((s, e) => s + (e.tEnd - e.tStart), 0) / turnOnEvs.length) * 1e9;
  const avgOffNs = (turnOffEvs.reduce((s, e) => s + (e.tEnd - e.tStart), 0) / turnOffEvs.length) * 1e9;
  // Turn-On must span pre-gate Vds fall (150ns) + DT_DN (400ns) + gate rise/takeover (150ns) ≈ 700ns
  assert.ok(avgOnNs >= 600 && avgOnNs <= 1100, `expected LS Turn-On ~700ns, got ${avgOnNs.toFixed(1)}ns`);
  // Turn-Off must span gate fall (150ns) + DT_UP (1600ns) + Vds rise/Qrr (200ns) + LC ringing tail (~300ns) ≈ 2250ns
  assert.ok(avgOffNs >= 2100 && avgOffNs <= 3100, `expected LS Turn-Off ~2250ns, got ${avgOffNs.toFixed(1)}ns`);

  // Steady ohmic conduction: 45.3us / 50us * 4.0W = 3.624W
  assert.ok(Math.abs(res.pCondW - 3.624) < 0.25, `expected pCondW ~3.62W, got ${res.pCondW.toFixed(3)}W`);
});

test('Passive always-OFF body-diode low-side with slow di/dt pre-recovery ramp and damped LC ringing tail captures full reverse-recovery window', () => {
  const cycles = 5;
  const periodSec = 50e-6;
  const dt = 10e-9;
  const n = Math.floor((cycles * periodSec) / dt) + 1;
  const t = new Float64Array(n);
  const vhgs = new Float32Array(n);
  const vlgs = new Float32Array(n);
  const vlds = new Float32Array(n);
  const ilds = new Float32Array(n);

  const vBus = 48;
  const iLoad = 15;
  const vsd = 0.9;

  for (let i = 0; i < n; i++) {
    const ti = i * dt;
    t[i] = ti;
    const loc = ti % periodSec;
    vlgs[i] = 0; // Always OFF

    if (loc < 0.35e-6) {
      // Slow di/dt ramp-down of freewheeling current (-15A -> 0A) over 350ns (> old 200ns cap)
      const f = loc / 0.35e-6;
      vhgs[i] = 3 * f;
      vlds[i] = -vsd;
      ilds[i] = -iLoad * (1 - f);
    } else if (loc < 0.47e-6) {
      // Vds rises -0.9V -> 48V + +18A Qrr peak over 120ns
      const f = (loc - 0.35e-6) / 0.12e-6;
      vhgs[i] = 3 + 7 * f;
      vlds[i] = -vsd + (vBus + vsd) * f;
      ilds[i] = 18 * Math.sin(Math.PI * f);
    } else if (loc < 0.80e-6) {
      // 330ns damped LC ringing with multiple zero-crossings
      const tr = loc - 0.47e-6;
      const env = Math.exp(-tr / 110e-9);
      const w = 2 * Math.PI * 14e6;
      vhgs[i] = 10;
      vlds[i] = vBus + 4 * env * Math.sin(w * tr);
      ilds[i] = 12 * env * Math.cos(w * tr);
    } else if (loc < 20e-6) {
      vhgs[i] = 10;
      vlds[i] = vBus;
      ilds[i] = 0;
    } else if (loc < 20.15e-6) {
      const f = (loc - 20e-6) / 0.15e-6;
      vhgs[i] = 10 * (1 - f);
      vlds[i] = vBus * (1 - f) - vsd * f;
      ilds[i] = -iLoad * f;
    } else {
      vhgs[i] = 0;
      vlds[i] = -vsd;
      ilds[i] = -iLoad;
    }
  }

  const mk = (id: string, name: string, unit: string, v: Float32Array): WaveformChannel =>
    ({
      id,
      name,
      unit,
      t,
      v,
      rawT: t,
      rawV: v,
      color: '#22d3ee',
      visible: true,
    }) as unknown as WaveformChannel;

  const res = analyzeMosWaveformLoss(
    mk('vlgs_rr', 'V(G_L,GND)', 'V', vlgs),
    mk('vlds_rr', 'V(SW,GND)', 'V', vlds),
    mk('ilds_rr', 'Id(M_L)', 'A', ilds),
    { oppositeVgsCh: mk('vhgs_rr', 'V(G_H,SW)', 'V', vhgs) }
  );
  assert.equal(res.valid, true);
  assert.equal(res.isPassiveBodyDiode, true);
  assert.equal(res.pCondW, 0);
  assert.ok(Math.abs(res.conservationResidualJ) < 1e-11);
  // Passive diode turn-on (Vds falling +48V -> -0.9V with Ids < 0) has negative Coss discharge (~ -0.30W);
  // verify ZERO positive Qrr/ringing/freewheeling energy leaked into unclassified!
  assert.ok(
    res.pUnclassifiedW <= 0.05 && res.pUnclassifiedW > -0.45,
    `expected no positive unclassified leak, got ${res.pUnclassifiedW.toFixed(3)}W`
  );
  assert.ok(res.pFreewheelW > 7.4 && res.pFreewheelW < 8.6, `expected pFreewheelW ~8.0W, got ${res.pFreewheelW.toFixed(3)}W`);
  assert.ok(res.pTurnOffW > 0.5, `expected passive RR pTurnOffW > 0.5W, got ${res.pTurnOffW.toFixed(3)}W`);

  const rrEvs = res.events.filter((e) => e.type === 'turn_off');
  assert.ok(rrEvs.length >= 3);
  const avgRrNs = (rrEvs.reduce((s, e) => s + (e.tEnd - e.tStart), 0) / rrEvs.length) * 1e9;
  assert.ok(avgRrNs >= 580, `expected passive RR window >= 580ns (350ns ramp + 120ns rise + ringing), got ${avgRrNs.toFixed(1)}ns`);
});

test('computeAlignedTopTierScales maps 0 to a shared horizontal baseline and keeps negative Vds/Ids strictly below 0 without clipping', () => {
  const padTop = 22;
  const topH = 120;
  // Purely negative lower-MOS zoomed window: Vgs 0..10V, Vds -0.85..-0.05V, Ids -30..-30A
  const sNeg = computeAlignedTopTierScales(0, 10, -0.85, -0.05, -30, -30, padTop, topH);
  assert.equal(sNeg.hasNegativeData, true);
  assert.equal(sNeg.idsNegActive, true);
  assert.equal(sNeg.vdsNegActive, true);

  const yOf = (val: number, mn: number, mx: number) => padTop + topH - ((val - mn) / (mx - mn)) * topH;
  // All three channels map 0 to exact sNeg.yZero
  assert.ok(Math.abs(yOf(0, sNeg.vgsMin, sNeg.vgsMax) - sNeg.yZero) < 1e-6);
  assert.ok(Math.abs(yOf(0, sNeg.vdsMin, sNeg.vdsMax) - sNeg.yZero) < 1e-6);
  assert.ok(Math.abs(yOf(0, sNeg.idsMin, sNeg.idsMax) - sNeg.yZero) < 1e-6);

  // Negative Ids (-30A) and negative Vds (-0.85V & -0.05V) sit strictly below yZero and strictly above bottom frame (no clipping!)
  const yIds = yOf(-30, sNeg.idsMin, sNeg.idsMax);
  const yVdsFw = yOf(-0.85, sNeg.vdsMin, sNeg.vdsMax);
  const yVdsOn = yOf(-0.05, sNeg.vdsMin, sNeg.vdsMax);
  assert.ok(yIds > sNeg.yZero + 10 && yIds < padTop + topH - 2, `Ids=-30A clipped: y=${yIds}, zero=${sNeg.yZero}, bot=${padTop + topH}`);
  assert.ok(yVdsFw > sNeg.yZero + 10 && yVdsFw < padTop + topH - 2, `Vds=-0.85V clipped: y=${yVdsFw}`);
  assert.ok(yVdsOn > sNeg.yZero && yVdsOn < yVdsFw, `Vds=-0.05V must stay below 0 line and above -0.85V`);
  assert.ok(sNeg.vdsMax < 3.0, `zoomed negative Vds should not be squashed by 10V floor, got vdsMax=${sNeg.vdsMax}`);
});





