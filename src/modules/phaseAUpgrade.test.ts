import test from 'node:test';
import assert from 'node:assert/strict';
import type { WaveformChannel } from '../types/models';
import {
  autoMatchGlobalChannelMap,
  inferTopologyFromChannelMap,
  migrateLegacyGlobalChannelMap,
  normalizeChannelNameForMatch,
  resolveActiveMosChannelIds,
} from './thermalChannelMatcher';
import { extractMotorToolDerivedParams } from './focThermal/motorToolReuse';
import { evaluateSharedCossState, type SharedCossState } from './sharedCossController';

function makeSyntheticChannel(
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
    rawT: t,
    rawV: v,
    fs: dt > 0 ? 1 / dt : null,
    dt: dt > 0 ? dt : null,
    isMath: false,
    sourceChannelIds: [],
    vMin: -100,
    vMax: 100,
    hasEdits: false,
    metadata: {
      originalSampleCount: t.length,
      originalTimeStart: t.length > 0 ? t[0] : 0,
      originalTimeEnd: t.length > 0 ? t[t.length - 1] : 0,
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
      sampleRate: dt > 0 ? 1 / dt : null,
      qualityStatus: 'uniform',
      gapCount: 0,
      gapIndices: [],
      timebasePolicy: 'measured-clock',
    },
  };
}

function makeDummyWave(len = 64): { t: Float64Array; v: Float32Array } {
  const t = new Float64Array(len);
  const v = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    t[i] = i * 1e-6;
    v[i] = 0;
  }
  return { t, v };
}

test('Phase A1: tolerant channel recognition (V(Hg,Hs), V（lg，ls）, case/space/full-width) + half-bridge topology', () => {
  assert.equal(normalizeChannelNameForMatch('  V（ Hg ， Hs ） '), 'v( hg , hs )');
  const { t, v } = makeDummyWave();

  const chs: WaveformChannel[] = [
    makeSyntheticChannel('c_vhgs', 'V（ Hg ， Hs ）', 'V', t, v),
    makeSyntheticChannel('c_vhds', 'v( hd , hs )', 'V', t, v),
    makeSyntheticChannel('c_ihds', 'IHds', 'A', t, v),
    makeSyntheticChannel('c_vlgs', 'V（lg，ls）', 'V', t, v),
    makeSyntheticChannel('c_vlds', 'V(Lg_d, Ls)', 'V', t, v), // non-exact, check clean V(Ld,Ls) below
    makeSyntheticChannel('c_vlds2', 'V(Ld, Ls)', 'V', t, v),
    makeSyntheticChannel('c_ilds', 'I_Lds', 'A', t, v),
    makeSyntheticChannel('c_vbus', 'Vbus_dc', 'V', t, v),
    makeSyntheticChannel('c_h1', 'Hall1', 'V', t, v),
    makeSyntheticChannel('c_h2', 'Hall2', 'V', t, v),
    makeSyntheticChannel('c_h3', 'Hall3', 'V', t, v),
    makeSyntheticChannel('c_theta', 'theta_e', 'rad', t, v),
  ];

  const mapped = autoMatchGlobalChannelMap(chs);
  assert.equal(mapped.vhgs, 'c_vhgs');
  assert.equal(mapped.vhds, 'c_vhds');
  assert.equal(mapped.ihds, 'c_ihds');
  assert.equal(mapped.vlgs, 'c_vlgs');
  assert.equal(mapped.vlds, 'c_vlds2');
  assert.equal(mapped.ilds, 'c_ilds');
  assert.equal(mapped.vbus, 'c_vbus');
  assert.equal(mapped.hall1, 'c_h1');
  assert.equal(mapped.hall2, 'c_h2');
  assert.equal(mapped.hall3, 'c_h3');
  assert.equal(mapped.rotor_angle, 'c_theta');
  assert.equal(mapped.topology, 'half_bridge');
});

test('Phase A1: legacy Vgs/Vds/Ids saved map migrates silently to VHgs/VHds/IHds and low-side-only infers low_side', () => {
  const migrated = migrateLegacyGlobalChannelMap({
    vgs: 'ch_gate',
    vds: 'ch_drain',
    ids: 'ch_curr',
    Vbus: 'ch_bus',
  });
  assert.equal(migrated.vhgs, 'ch_gate');
  assert.equal(migrated.vhds, 'ch_drain');
  assert.equal(migrated.ihds, 'ch_curr');
  assert.equal(migrated.vbus, 'ch_bus');
  assert.equal(migrated.topology, 'high_side');

  const { t, v } = makeDummyWave();
  const lowOnlyChs: WaveformChannel[] = [
    makeSyntheticChannel('ls_g', 'V(Lg,Ls)', 'V', t, v),
    makeSyntheticChannel('ls_d', 'VLds', 'V', t, v),
    makeSyntheticChannel('ls_i', 'ILds', 'A', t, v),
  ];
  const lowMap = autoMatchGlobalChannelMap(lowOnlyChs);
  assert.equal(lowMap.topology, 'low_side');
  assert.equal(inferTopologyFromChannelMap(lowMap), 'low_side');
  const active = resolveActiveMosChannelIds(lowMap, 'high');
  assert.equal(active.side, 'low');
  assert.equal(active.vgsId, 'ls_g');
  assert.equal(active.vdsId, 'ls_d');
  assert.equal(active.idsId, 'ls_i');
});

test('Phase A4: Clarke fills phaseCurrentPeakA without fabricating Iq; Park fills Id/Iq ONLY with independent rotor angle θe', () => {
  // 4 complete 100 Hz electrical cycles with balanced 3-phase currents of amplitude 30A
  // Let rotor angle θe(t) = ωt - pi/2 so Id = 0, Iq = 30 A (standard MTPA q-axis aligned)
  const n = 4000;
  const dur = 0.04;
  const fe = 100;
  const omega = 2 * Math.PI * fe;
  const iPeak = 30;
  const t = new Float64Array(n);
  const iaV = new Float32Array(n);
  const ibV = new Float32Array(n);
  const icV = new Float32Array(n);
  const thetaV = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    const ti = (i / (n - 1)) * dur;
    t[i] = ti;
    const th = omega * ti;
    // Choose Id = -5 A, Iq = 25 A => I_alpha = Id cos(th) - Iq sin(th), I_beta = Id sin(th) + Iq cos(th)
    const idTarget = -5;
    const iqTarget = 25;
    const iAlpha = idTarget * Math.cos(th) - iqTarget * Math.sin(th);
    const iBeta = idTarget * Math.sin(th) + iqTarget * Math.cos(th);
    iaV[i] = iAlpha;
    ibV[i] = -0.5 * iAlpha + (Math.sqrt(3) / 2) * iBeta;
    icV[i] = -0.5 * iAlpha - (Math.sqrt(3) / 2) * iBeta;
    thetaV[i] = th % (2 * Math.PI);
  }
  const expectedMag = Math.hypot(-5, 25);

  const chIa = makeSyntheticChannel('ia', 'Ia', 'A', t, iaV);
  const chIb = makeSyntheticChannel('ib', 'Ib', 'A', t, ibV);
  const chIc = makeSyntheticChannel('ic', 'Ic', 'A', t, icV);
  const chTheta = makeSyntheticChannel('theta', 'theta_e', 'rad', t, thetaV);

  const channelsNoAngle = { ia: chIa, ib: chIb, ic: chIc };
  const mapNoAngle = autoMatchGlobalChannelMap([chIa, chIb, chIc]);
  const resNoAngle = extractMotorToolDerivedParams({
    channels: channelsNoAngle,
    globalMap: mapNoAngle,
    selectedPhase: 'A',
  });
  assert.ok(
    resNoAngle.phaseCurrentPeakA !== null && Math.abs(resNoAngle.phaseCurrentPeakA - expectedMag) < 0.8,
    `expected phaseCurrentPeakA ~ ${expectedMag}, got ${resNoAngle.phaseCurrentPeakA}`
  );
  assert.equal(resNoAngle.iqPeakA, null, 'Without θe, Iq must remain null');
  assert.equal(resNoAngle.idPeakA, null, 'Without θe, Id must remain null');
  assert.ok(resNoAngle.feHz !== null && Math.abs(resNoAngle.feHz - fe) < 2, `expected fe ~ 100Hz, got ${resNoAngle.feHz}`);

  // Now map independent rotor electrical angle θe -> Park must extract Id=-5A, Iq=25A
  const channelsWithAngle = { ia: chIa, ib: chIb, ic: chIc, theta: chTheta };
  const mapWithAngle = autoMatchGlobalChannelMap([chIa, chIb, chIc, chTheta]);
  const resWithAngle = extractMotorToolDerivedParams({
    channels: channelsWithAngle,
    globalMap: mapWithAngle,
    selectedPhase: 'A',
    rotorAngleOffsetDeg: 0,
  });
  assert.ok(resWithAngle.idPeakA !== null && Math.abs(resWithAngle.idPeakA - -5) < 0.8, `got Id=${resWithAngle.idPeakA}`);
  assert.ok(resWithAngle.iqPeakA !== null && Math.abs(resWithAngle.iqPeakA - 25) < 0.8, `got Iq=${resWithAngle.iqPeakA}`);
});

test('Phase A4: dual-gate interpolated directional dead-time (high->low vs low->high) and complete-cycle Hall fe', () => {
  // 1) Dual-gate 20 kHz PWM (T=50us) with asymmetric dead-time: H->L = 240 ns, L->H = 420 ns
  const fsw = 20_000;
  const period = 1 / fsw;
  const dt = 20e-9; // 20 ns sampling -> linear interpolation should nail sub-sample crossings
  const nPwm = Math.round((8 * period) / dt);
  const tPwm = new Float64Array(nPwm);
  const vh = new Float32Array(nPwm);
  const vl = new Float32Array(nPwm);
  const dtHL = 240e-9;
  const dtLH = 420e-9;
  const highOnEnd = 0.45 * period;

  for (let i = 0; i < nPwm; i++) {
    const ti = i * dt;
    tPwm[i] = ti;
    const ph = ti % period;
    // High gate ON during [dtLH, highOnEnd], Low gate ON during [highOnEnd + dtHL, period]
    vh[i] = ph >= dtLH && ph < highOnEnd ? 12 : 0;
    vl[i] = ph >= highOnEnd + dtHL ? 12 : 0;
  }

  const chVh = makeSyntheticChannel('vh', 'V(Hg,Hs)', 'V', tPwm, vh);
  const chVl = makeSyntheticChannel('vl', 'V(Lg,Ls)', 'V', tPwm, vl);
  const pwmMap = autoMatchGlobalChannelMap([chVh, chVl]);
  const pwmRes = extractMotorToolDerivedParams({
    channels: { vh: chVh, vl: chVl },
    globalMap: pwmMap,
    selectedPhase: 'A',
  });
  assert.ok(pwmRes.fswKhz !== null && Math.abs(pwmRes.fswKhz - 20) < 0.2, `got fswKhz=${pwmRes.fswKhz}`);
  assert.ok(
    pwmRes.tDeadHighToLowNs !== null && Math.abs(pwmRes.tDeadHighToLowNs - 240) < 25,
    `expected H->L ~240ns, got ${pwmRes.tDeadHighToLowNs}`
  );
  assert.ok(
    pwmRes.tDeadLowToHighNs !== null && Math.abs(pwmRes.tDeadLowToHighNs - 420) < 25,
    `expected L->H ~420ns, got ${pwmRes.tDeadLowToHighNs}`
  );

  // 2) Hall 6-step sequence at fe = 150 Hz over 3.5 electrical cycles -> exact complete-cycle fe
  const feHall = 150;
  const nHall = 3500;
  const durHall = 3.5 / feHall;
  const tH = new Float64Array(nHall);
  const h1 = new Float32Array(nHall);
  const h2 = new Float32Array(nHall);
  const h3 = new Float32Array(nHall);
  // Standard valid 6-step sequence: 101 (5) -> 100 (4) -> 110 (6) -> 010 (2) -> 011 (3) -> 001 (1)
  const seq = [5, 4, 6, 2, 3, 1];
  for (let i = 0; i < nHall; i++) {
    const ti = (i / (nHall - 1)) * durHall;
    tH[i] = ti;
    const stepIdx = Math.floor((ti * feHall * 6)) % 6;
    const code = seq[stepIdx];
    h1[i] = code & 4 ? 5 : 0;
    h2[i] = code & 2 ? 5 : 0;
    h3[i] = code & 1 ? 5 : 0;
  }
  const chH1 = makeSyntheticChannel('h1', 'Hall1', 'V', tH, h1);
  const chH2 = makeSyntheticChannel('h2', 'Hall2', 'V', tH, h2);
  const chH3 = makeSyntheticChannel('h3', 'Hall3', 'V', tH, h3);
  const hallMap = autoMatchGlobalChannelMap([chH1, chH2, chH3]);
  const hallRes = extractMotorToolDerivedParams({
    channels: { h1: chH1, h2: chH2, h3: chH3 },
    globalMap: hallMap,
    selectedPhase: 'A',
  });
  assert.ok(
    hallRes.feHz !== null && Math.abs(hallRes.feHz - feHall) < 2.5,
    `expected Hall complete-cycle fe ~ 150Hz, got ${hallRes.feHz}`
  );
});

test('Phase A3: shared Coss(V) -> Eoss(V) controller supports constant Coss approx and nonlinear curve integral + ΔEoss', () => {
  const baseState: SharedCossState = {
    mode: 'const_coss',
    constCossPf: 800,
    inlinePairsText: '0:2800, 10:1150, 25:680, 48:420, 80:290',
    jsonText: '',
    csvText: '',
    csvKind: 'coss_pf',
    csvVoltageUnit: 'V',
    csvValueUnit: 'pF',
    scalarEossUj: null,
  };

  // 1) Constant Coss = 800 pF at Vref = 48 V => 0.5 * 800 * 48^2 * 1e-6 = 0.9216 uJ
  const constEval = evaluateSharedCossState(baseState, 48);
  assert.equal(constEval.valid, true);
  assert.equal(constEval.isConstantApprox, true);
  assert.equal(constEval.badgeLabel, '常电容近似');
  const expectedConstUj = 0.5 * 800 * 48 * 48 * 1e-6;
  assert.ok(
    constEval.eossAtRefUj !== null && Math.abs(constEval.eossAtRefUj - expectedConstUj) < 0.02,
    `expected ${expectedConstUj}, got ${constEval.eossAtRefUj}`
  );

  // 2) Nonlinear Coss(V) curve integration + ΔEoss(10V -> 48V)
  const curveEval = evaluateSharedCossState({ ...baseState, mode: 'custom_coss' }, 48);
  assert.equal(curveEval.valid, true);
  assert.equal(curveEval.isConstantApprox, false);
  assert.ok(curveEval.eossCurve !== null && curveEval.eossCurve.points.length >= 2);
  assert.ok(curveEval.eossAtRefUj !== null && curveEval.eossAtRefUj > 0.3 && curveEval.eossAtRefUj < 3);

  const deltaUp = curveEval.evalDeltaEossUj(10, 48);
  const deltaDown = curveEval.evalDeltaEossUj(48, 10);
  assert.ok(deltaUp !== null && deltaUp > 0);
  assert.ok(deltaDown !== null && Math.abs(deltaDown + deltaUp) < 1e-9);
});
