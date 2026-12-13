import test from 'node:test';
import assert from 'node:assert/strict';
import type { WaveformChannel } from '../../types/models';
import { generateDptDemoChannels, analyzeDoublePulseTest } from '../dptAnalyzer';
import { analyzeMosWaveformLoss } from '../mosWaveformLoss';
import { generateHalfBridgeTempSweepDemoChannels } from './ltspiceMosPrefill';
import {
  computeCenteredDptViewRange,
  estimatePhaseCurrentEnvelope,
  resolveSingleLegAutoSync,
} from './singleLegAutoSync';

function makeChannel(
  id: string,
  name: string,
  unit: string,
  t: Float64Array,
  v: Float32Array
): WaveformChannel {
  const dt = t.length > 1 ? t[1] - t[0] : 1e-6;
  return {
    id,
    name,
    unit,
    color: '#38bdf8',
    visible: true,
    t,
    v,
    fs: 1 / dt,
    dt,
    isMath: false,
    sourceChannelIds: [],
    vMin: -100,
    vMax: 100,
    metadata: {
      originalSampleCount: t.length,
      originalTimeStart: t[0],
      originalTimeEnd: t[t.length - 1],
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
      sampleRate: 1 / dt,
      qualityStatus: 'uniform',
      gapCount: 0,
      gapIndices: [],
      timebasePolicy: 'measured-clock',
    },
  };
}

test('computeCenteredDptViewRange places shaded integration window strictly symmetric at horizontal center', () => {
  // Simulate asymmetric Turn-On window [1.500us, 1.980us]
  const r = computeCenteredDptViewRange(1.5e-6, 1.98e-6);
  const leftMargin = r.shadeStartFrac;
  const rightMargin = 1 - r.shadeEndFrac;
  assert.ok(Math.abs(leftMargin - rightMargin) < 1e-12, `expected exact symmetry, got L=${leftMargin}, R=${rightMargin}`);
  assert.ok(Math.abs(0.5 * (r.shadeStartFrac + r.shadeEndFrac) - 0.5) < 1e-12);
  assert.ok(leftMargin > 0.25 && leftMargin < 0.4, `expected balanced ~32% context margin, got ${leftMargin}`);

  // Also test ultra-narrow 10ns switching edge respects minimum 60ns halfView
  const rNarrow = computeCenteredDptViewRange(5e-6, 5.01e-6);
  assert.ok(Math.abs(rNarrow.shadeStartFrac - (1 - rNarrow.shadeEndFrac)) < 1e-12);
  assert.ok(rNarrow.halfView >= 60e-9 - 1e-15);
});

test('resolveSingleLegAutoSync pulls all DPT-measured parameters including Vbus, f_sw, Vgs,on, Vref, Iref, Qr Iref, t_dead, Vsd, Rds est', () => {
  const demo = generateDptDemoChannels();
  const dpt = analyzeDoublePulseTest(demo.vgsCh, demo.vdsCh, demo.idsCh, {
    avgFswHz: 20_000,
    deadTimeNs: 320,
    vsdV: 0.85,
  });
  assert.equal(dpt.valid, true);

  const synced = resolveSingleLegAutoSync({
    dptResult: dpt,
    dptOverrides: {
      avgFswHz: 20_000,
      deadTimeNs: 320,
      vsdV: 0.85,
    },
  });

  assert.ok(synced.fields.eSwUj && Math.abs(synced.fields.eSwUj.value - dpt.eSwTotalUj) < 1e-6);
  assert.ok(synced.fields.qRrNc && Math.abs(synced.fields.qRrNc.value - dpt.qRrNc) < 1e-6);
  assert.ok(synced.fields.vBusV && Math.abs(synced.fields.vBusV.value - dpt.vBusSteadyV) < 1e-6);
  assert.ok(synced.fields.vRefV && Math.abs(synced.fields.vRefV.value - dpt.vBusSteadyV) < 1e-6);
  assert.ok(synced.fields.iRefA && Math.abs(synced.fields.iRefA.value - dpt.iLoadA) < 1e-6);
  assert.ok(synced.fields.qrrIrefA && Math.abs(synced.fields.qrrIrefA.value - dpt.iLoadA) < 1e-6);
  assert.ok(synced.fields.fswKhz && Math.abs(synced.fields.fswKhz.value - 20) < 1e-6);
  assert.ok(synced.fields.vgsHighV && synced.fields.vgsHighV.value > 9);
  assert.ok(synced.fields.rds25RefVgsV && synced.fields.rds25RefVgsV.value === synced.fields.vgsHighV!.value);
  assert.ok(synced.fields.tDeadNs && synced.fields.tDeadNs.value === 320);
  assert.ok(synced.fields.vsdV && Math.abs(synced.fields.vsdV.value - 0.85) < 1e-6);
  assert.ok(synced.fields.phaseCurrentPeakA && synced.fields.phaseCurrentPeakA.sourceKind === 'dpt_estimated');
  assert.equal(synced.fields.iqPeakA, undefined, 'DPT capture must not auto-populate Iq without independent rotor angle θe');
  assert.equal(synced.fields.feHz, undefined, 'DPT capture must not hallucinate electrical frequency fe');
  assert.equal(synced.eonIncludesQrrRecommended, true);
  assert.equal(synced.eossIncludedRecommended, true);
});

test('resolveSingleLegAutoSync pulls Tab 2 Waveform Loss results and Eoss when DPT has not run', () => {
  const sweep = generateHalfBridgeTempSweepDemoChannels();
  // Pick 25C high-side channels from the demo sweep
  const vgs = Object.values(sweep.channels).find((c) => c.name.includes('V(G_H,S_H)') && c.name.includes('25'))!;
  const vds = Object.values(sweep.channels).find((c) => c.name.includes('V(D_H,S_H)') && c.name.includes('25'))!;
  const ids = Object.values(sweep.channels).find((c) => c.name.includes('Id(M_H)') && c.name.includes('25'))!;

  const lossWf = analyzeMosWaveformLoss(vgs, vds, ids, {});
  assert.equal(lossWf.valid, true);

  const synced = resolveSingleLegAutoSync({
    lossWaveformResult: lossWf,
    lossEossUj: 4.5,
  });

  assert.ok(synced.fields.vBusV && Math.abs(synced.fields.vBusV.value - 48) < 2);
  assert.ok(synced.fields.fswKhz && Math.abs(synced.fields.fswKhz.value - 20) < 1);
  assert.ok(synced.fields.eSwUj && synced.fields.eSwUj.value > 10 && synced.fields.eSwUj.sourceKind === 'loss_direct');
  assert.ok(synced.fields.eossUj && Math.abs(synced.fields.eossUj.value - 4.5) < 1e-6);
  assert.ok(synced.fields.vgsHighV && Math.abs(synced.fields.vgsHighV.value - 10) < 0.5);
});

test('estimatePhaseCurrentEnvelope extracts exact Iq_pk and fe from multi-cycle sinusoidal phase current, but skips fe on short pulse', () => {
  // 1) Multi-cycle 100 Hz sinusoidal phase current (50 ms = 5 electrical cycles) with 35A peak + 20kHz ripple
  const n = 20000;
  const dur = 0.05;
  const t = new Float64Array(n);
  const v = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const ti = (i / (n - 1)) * dur;
    t[i] = ti;
    v[i] = 35 * Math.sin(2 * Math.PI * 100 * ti) + 1.5 * Math.sin(2 * Math.PI * 20000 * ti);
  }
  const chPhase = makeChannel('ia', 'Ia_phase', 'A', t, v);
  const env = estimatePhaseCurrentEnvelope({ ia: chPhase }, ['ia']);
  assert.ok(env !== null);
  assert.equal(env!.isMultiCycleElectrical, true);
  assert.ok(env!.iPeakA !== null && Math.abs(env!.iPeakA - 35) < 1.5, `got iPeakA=${env!.iPeakA}`);
  assert.ok(env!.feHz !== null && Math.abs(env!.feHz - 100) < 4, `got feHz=${env!.feHz}`);

  // 2) Short 4 us unidirectional switching pulse must NOT fabricate feHz
  const demo = generateDptDemoChannels();
  const envShort = estimatePhaseCurrentEnvelope({ ids: demo.idsCh }, ['ids']);
  assert.ok(envShort !== null);
  assert.equal(envShort!.isMultiCycleElectrical, false);
  assert.equal(envShort!.feHz, null);
});

test('resolveSingleLegAutoSync preserves direct 25C scope Rds(on) over DPT estimated Rds(on) while taking DPT Esw/Qrr', () => {
  const sweep = generateHalfBridgeTempSweepDemoChannels();
  const demo = generateDptDemoChannels();
  const dpt = analyzeDoublePulseTest(demo.vgsCh, demo.vdsCh, demo.idsCh, { avgFswHz: 25_000 });

  const synced = resolveSingleLegAutoSync({
    dptResult: dpt,
    dptOverrides: { avgFswHz: 25_000 },
    scopeChannels: sweep.channels,
    scopeDrawOrder: sweep.drawOrder,
  });

  // Scope 3-temp sweep gives direct 25C Rds(on)=5.000 mOhm & 3-point curve
  assert.ok(synced.fields.rdsOn25Mohm);
  assert.equal(synced.fields.rdsOn25Mohm!.sourceKind, 'scope_direct');
  assert.ok(Math.abs(synced.fields.rdsOn25Mohm!.value - 5.0) < 0.05);
  assert.ok(synced.rdsCurveJson && synced.rdsCurveJson.includes('"points"'));
  assert.equal(synced.rdsConfirmedRecommended, true);

  // DPT takes precedence for Esw & Qrr & f_sw
  assert.equal(synced.fields.eSwUj?.sourceKind, 'dpt_direct');
  assert.equal(synced.fields.qRrNc?.sourceKind, 'dpt_direct');
  assert.ok(Math.abs(synced.fields.fswKhz!.value - 25) < 1e-6);
});
