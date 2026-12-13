import test from 'node:test';
import assert from 'node:assert/strict';
import type { WaveformChannel } from '../types/models';
import { analyzeDoublePulseTest, generateDptDemoChannels } from './dptAnalyzer';
import {
  computePowerCentroidTime,
  integrateSignedPowerExact,
} from './switchingEventCore';

function makeAdaptiveDptChannels(): {
  vgs: WaveformChannel;
  vds: WaveformChannel;
  ids: WaveformChannel;
} {
  // Build an LTspice-style adaptive-timestep 2-pulse capture:
  // dense 1ns steps during switching edges, coarse 200ns steps on steady plateaus!
  const tList: number[] = [];
  const pushSpan = (t0: number, t1: number, dt: number) => {
    for (let t = t0; t < t1 - 1e-13; t += dt) tList.push(t);
  };
  pushSpan(0, 480e-9, 120e-9);
  pushSpan(480e-9, 540e-9, 2e-9);   // Pulse 1 rising (500ns)
  pushSpan(540e-9, 1470e-9, 150e-9);
  pushSpan(1470e-9, 1570e-9, 2e-9); // Pulse 1 turn-off (1500ns)
  pushSpan(1570e-9, 2580e-9, 200e-9); // Coarse adaptive off plateau (200ns step!)
  pushSpan(2580e-9, 2720e-9, 2e-9); // Pulse 2 turn-on (2620ns)
  pushSpan(2720e-9, 3480e-9, 200e-9); // Coarse adaptive on plateau (200ns step!)
  pushSpan(3480e-9, 3600e-9, 5e-9);
  tList.push(3600e-9);

  const n = tList.length;
  const t = new Float64Array(tList);
  const vgsArr = new Float32Array(n);
  const vdsArr = new Float32Array(n);
  const idsArr = new Float32Array(n);

  const vBus = 48;
  const iLoad = 40;
  const vOn = 0.25;

  for (let i = 0; i < n; i++) {
    const ti = t[i];
    if (ti < 500e-9) {
      vgsArr[i] = 0;
      vdsArr[i] = vBus;
      idsArr[i] = 0;
    } else if (ti < 520e-9) {
      const f = (ti - 500e-9) / 20e-9;
      vgsArr[i] = 12 * f;
      vdsArr[i] = vBus - (vBus - vOn) * f;
      idsArr[i] = 10 * f;
    } else if (ti < 1500e-9) {
      const f = (ti - 520e-9) / (1500e-9 - 520e-9);
      vgsArr[i] = 12;
      vdsArr[i] = vOn;
      idsArr[i] = 10 + (iLoad - 10) * f;
    } else if (ti < 1540e-9) {
      // Turn-off: Vds rises 1500..1524ns, Ids falls 1520..1540ns
      const u = (ti - 1500e-9) / 40e-9;
      vgsArr[i] = u < 0.2 ? 12 - 7.5 * (u / 0.2) : u < 0.75 ? 4.5 : 4.5 * (1 - (u - 0.75) / 0.25);
      const fv = Math.max(0, Math.min(1, (ti - 1500e-9) / 24e-9));
      vdsArr[i] = vOn + (vBus - vOn) * fv;
      const fi = Math.max(0, Math.min(1, (ti - 1520e-9) / 20e-9));
      idsArr[i] = iLoad * (1 - fi);
    } else if (ti < 2610e-9) {
      vgsArr[i] = 0;
      vdsArr[i] = vBus;
      idsArr[i] = 0;
    } else if (ti < 2670e-9) {
      // Turn-on: Ids rises 2610..2635ns (with Qrr bump), Vds falls 2630..2670ns
      const u = (ti - 2610e-9) / 60e-9;
      vgsArr[i] = u < 0.2 ? 4.5 * (u / 0.2) : u < 0.75 ? 4.5 : 4.5 + 7.5 * ((u - 0.75) / 0.25);
      const fi = Math.max(0, Math.min(1, (ti - 2610e-9) / 25e-9));
      const rr = ti > 2625e-9 && ti < 2650e-9 ? 14 * Math.sin(((ti - 2625e-9) / 25e-9) * Math.PI) : 0;
      idsArr[i] = iLoad * fi + rr;
      const fv = Math.max(0, Math.min(1, (ti - 2630e-9) / 40e-9));
      vdsArr[i] = vBus - (vBus - vOn) * fv;
    } else if (ti < 3500e-9) {
      vgsArr[i] = 12;
      vdsArr[i] = vOn;
      idsArr[i] = iLoad;
    } else {
      vgsArr[i] = 0;
      vdsArr[i] = vBus;
      idsArr[i] = 0;
    }
  }

  const mk = (id: string, name: string, unit: string, v: Float32Array): WaveformChannel => ({
    id,
    name,
    unit,
    t,
    v,
    rawT: t,
    rawV: v,
    metadata: { timebasePolicy: 'adaptive-solver' },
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

test('DPT demo baseline regression: exact boundary interpolation matches pre-refactor energies within ~1% and tightens tail', () => {
  const { vgsCh, vdsCh, idsCh } = generateDptDemoChannels();
  const legacy = analyzeDoublePulseTest(vgsCh, vdsCh, idsCh, {
    eventParams: { legacyOneStepTail: true },
  });
  const exact = analyzeDoublePulseTest(vgsCh, vdsCh, idsCh);

  // Legacy mode reproduces exact recorded pre-refactor baseline (33.7585 uJ / 92.1342 uJ)
  assert.ok(Math.abs(legacy.eOffUj - 33.7585) < 0.05, `legacy eOffUj=${legacy.eOffUj}`);
  assert.ok(Math.abs(legacy.eOnUj - 92.1342) < 0.05, `legacy eOnUj=${legacy.eOnUj}`);

  // Exact linear threshold crossing removes the 1-sample steady-state tail spill while preserving energy accuracy
  assert.ok(Math.abs(exact.eOffUj - legacy.eOffUj) < 0.6, `exact eOffUj=${exact.eOffUj} vs legacy=${legacy.eOffUj}`);
  assert.ok(Math.abs(exact.eOnUj - legacy.eOnUj) < 1.0, `exact eOnUj=${exact.eOnUj} vs legacy=${legacy.eOnUj}`);
  assert.ok(exact.offWindow && legacy.offWindow);
  assert.ok(exact.onWindow && legacy.onWindow);
  assert.ok(exact.offWindow.endTime <= legacy.offWindow.endTime);
  assert.ok(exact.onWindow.endTime <= legacy.onWindow.endTime);

  // Power centroid sits strictly inside [startTime, endTime] and tracks the switching overlap (not tail)
  assert.ok(exact.offWindow.tCenter! >= exact.offWindow.startTime && exact.offWindow.tCenter! <= exact.offWindow.endTime);
  assert.ok(exact.onWindow.tCenter! >= exact.onWindow.startTime && exact.onWindow.tCenter! <= exact.onWindow.endTime);
});

test('LTspice adaptive timestep: exact boundaries eliminate 200ns coarse-step right-tail bleed present in legacy eEnd+1', () => {
  const ch = makeAdaptiveDptChannels();
  const legacy = analyzeDoublePulseTest(ch.vgs, ch.vds, ch.ids, {
    eventParams: { legacyOneStepTail: true },
  });
  const exact = analyzeDoublePulseTest(ch.vgs, ch.vds, ch.ids);

  assert.ok(legacy.offWindow && exact.offWindow);
  assert.ok(legacy.onWindow && exact.onWindow);

  const legacyOffDurNs = (legacy.offWindow.endTime - legacy.offWindow.startTime) * 1e9;
  const exactOffDurNs = (exact.offWindow.endTime - exact.offWindow.startTime) * 1e9;
  const legacyOnDurNs = (legacy.onWindow.endTime - legacy.onWindow.startTime) * 1e9;
  const exactOnDurNs = (exact.onWindow.endTime - exact.onWindow.startTime) * 1e9;

  // Both actual transitions are ~40-60 ns; exact boundaries must NOT spill into the 200 ns steady plateau
  assert.ok(exactOffDurNs < 55, `exactOffDurNs=${exactOffDurNs}`);
  assert.ok(exactOnDurNs < 75, `exactOnDurNs=${exactOnDurNs}`);
  assert.ok(exactOffDurNs <= legacyOffDurNs + 1e-6);
  assert.ok(exactOnDurNs <= legacyOnDurNs + 1e-6);

  // Power centroid is tightly aligned near the Vds/Ids crossing (~1520ns for Turn-Off, ~2635ns for Turn-On)
  assert.ok(Math.abs(exact.offWindow.tCenter! * 1e9 - 1522) < 10, `off centroid=${exact.offWindow.tCenter! * 1e9}ns`);
  assert.ok(Math.abs(exact.onWindow.tCenter! * 1e9 - 2642) < 12, `on centroid=${exact.onWindow.tCenter! * 1e9}ns`);
});

test('integrateSignedPowerExact preserves algebraic additivity and signed negative power without rectification', () => {
  const t = new Float64Array([0, 1e-6, 2e-6, 3e-6]);
  const v = new Float32Array([10, 10, -10, -10]);
  const i = new Float32Array([2, 2, 2, 2]);
  // [0, 1us]: +20W * 1us = +20 uJ; [1, 2us]: linear +20W -> -20W = 0 uJ; [2, 3us]: -20W * 1us = -20 uJ -> net 0
  const total = integrateSignedPowerExact(t, v, i, 0, 3e-6);
  assert.ok(Math.abs(total.energySignedJ) < 1e-12, `expected 0, got ${total.energySignedJ}`);

  // Splitting at arbitrary interior non-sample timestamps preserves exact sum
  const p1 = integrateSignedPowerExact(t, v, i, 0.25e-6, 1.37e-6).energySignedJ;
  const p2 = integrateSignedPowerExact(t, v, i, 1.37e-6, 2.81e-6).energySignedJ;
  const whole = integrateSignedPowerExact(t, v, i, 0.25e-6, 2.81e-6).energySignedJ;
  assert.ok(Math.abs(p1 + p2 - whole) < 1e-15);

  const centroid = computePowerCentroidTime(t, v, i, 0, 3e-6);
  assert.ok(centroid > 0 && centroid < 1.5e-6, `centroid=${centroid}`);
});
