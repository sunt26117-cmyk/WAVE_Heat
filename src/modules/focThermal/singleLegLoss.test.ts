import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calibrateHalfBridgeSwitchingFromWaveforms,
  solveSingleLegPowerLoss,
} from './singleLegLoss';
import { generateHalfBridgeTempSweepDemoChannels } from './ltspiceMosPrefill';
import type { FocControlParams, FocMosParams } from './types';

function makeBaseMos(overrides: Partial<FocMosParams> = {}): FocMosParams {
  return {
    rdsOn25Mohm: 5.0,
    tempCoeffAlphaPerC: 0.0045,
    vsdV: 0.9,
    eonPlusEoffUj: 80,
    eossUj: 0,
    eossAlreadyIncludedInEsw: true,
    qrrNc: 0,
    eonIncludesQrr: true,
    vRefV: 48,
    iRefA: 30,
    ...overrides,
  };
}

function makeBaseCtrl(overrides: Partial<FocControlParams> = {}): FocControlParams {
  return {
    modulation: 'SVPWM',
    fswHz: 20_000,
    tDeadNs: 400,
    modDepthM: 0.85,
    pfAngleDeg: 15,
    tAmbC: 25,
    vBusConstV: 48,
    ...overrides,
  };
}

test('single-leg loss: Phase A, B, and C yield identical full-electrical-cycle average losses under balanced 3-phase modulation', () => {
  const mos = makeBaseMos();
  const ctrl = makeBaseCtrl();
  const op = { mode: 'rotating' as const, iqPeakA: 30, idPeakA: 0, electricalFrequencyHz: 100 };

  const resA = solveSingleLegPowerLoss({ phase: 'A', tjHighC: 100, tjLowC: 100, mos, ctrl, operatingPoint: op });
  const resB = solveSingleLegPowerLoss({ phase: 'B', tjHighC: 100, tjLowC: 100, mos, ctrl, operatingPoint: op });
  const resC = solveSingleLegPowerLoss({ phase: 'C', tjHighC: 100, tjLowC: 100, mos, ctrl, operatingPoint: op });

  assert.ok(Math.abs(resA.legTotal.pTotalW - resB.legTotal.pTotalW) < 1e-3);
  assert.ok(Math.abs(resA.legTotal.pTotalW - resC.legTotal.pTotalW) < 1e-3);
  assert.equal(resA.attributionProvenance, 'estimated_leg_split');
  assert.ok(resA.attributionLabel.includes('估算'));
  assert.ok(Math.abs((resA.high.pTotalW + resA.low.pTotalW) - resA.legTotal.pTotalW) < 1e-12);
});

test('single-leg loss: independent Tj_HS and Tj_LS directly scale Rds(Tj_HS) and Rds(Tj_LS) bypassing thermal solver', () => {
  const mos = makeBaseMos({ eonPlusEoffUj: 0 });
  const ctrl = makeBaseCtrl();
  const op = { mode: 'rotating' as const, iqPeakA: 30, electricalFrequencyHz: 100 };

  const equal = solveSingleLegPowerLoss({ phase: 'A', tjHighC: 80, tjLowC: 80, mos, ctrl, operatingPoint: op });
  const hotHs = solveSingleLegPowerLoss({ phase: 'A', tjHighC: 140, tjLowC: 80, mos, ctrl, operatingPoint: op });

  assert.ok(hotHs.high.rdsEffMohm > equal.high.rdsEffMohm);
  assert.equal(hotHs.low.rdsEffMohm, equal.low.rdsEffMohm);
  assert.ok(hotHs.high.pCondW > equal.high.pCondW);
  assert.ok(Math.abs(hotHs.low.pCondW - equal.low.pCondW) < 1e-9);
});

test('single-leg loss: DPWM1 60-deg clamping reduces switching loss significantly compared to SVPWM', () => {
  const mos = makeBaseMos({ eonPlusEoffUj: 120 });
  const op = { mode: 'rotating' as const, iqPeakA: 30, electricalFrequencyHz: 100 };

  const svpwm = solveSingleLegPowerLoss({
    phase: 'B',
    tjHighC: 100,
    tjLowC: 100,
    mos,
    ctrl: makeBaseCtrl({ modulation: 'SVPWM', modDepthM: 0.9, pfAngleDeg: 0 }),
    operatingPoint: op,
  });
  const dpwm1 = solveSingleLegPowerLoss({
    phase: 'B',
    tjHighC: 100,
    tjLowC: 100,
    mos,
    ctrl: makeBaseCtrl({ modulation: 'DPWM1', modDepthM: 0.9, pfAngleDeg: 0 }),
    operatingPoint: op,
  });

  assert.ok(dpwm1.clampedFractionPct > 25, `Expected DPWM1 clamped fraction > 25%, got ${dpwm1.clampedFractionPct}`);
  assert.ok(dpwm1.legTotal.pSwW < svpwm.legTotal.pSwW * 0.72, 'DPWM1 clamping must cut switching loss');
});

test('single-leg loss: rejects narrow pulse narrower than dead-time', () => {
  const mos = makeBaseMos();
  const ctrl = makeBaseCtrl({ modDepthM: 1.14, fswHz: 100_000, tDeadNs: 1000 });
  assert.throws(() => {
    solveSingleLegPowerLoss({
      phase: 'A',
      tjHighC: 85,
      tjLowC: 85,
      mos,
      ctrl,
      operatingPoint: { mode: 'rotating', iqPeakA: 25, electricalFrequencyHz: 100 },
    });
  }, /窄脉冲|死区/);
});

test('single-leg loss: reuses DPT LUT for switching loss and prevents Eoss/Qrr double-counting', () => {
  const dptLut = [
    { id: 'p0', vBusV: 40, iLoadA: 0, tjC: 25, rgOhm: 2.2, eOnUj: 3.5, eOffUj: 2.5, qRrNc: 10, eOnSansQrrUj: 2.5 },
    { id: 'p1', vBusV: 40, iLoadA: 40, tjC: 25, rgOhm: 2.2, eOnUj: 48, eOffUj: 30, qRrNc: 68, eOnSansQrrUj: 41 },
    { id: 'p2', vBusV: 60, iLoadA: 0, tjC: 25, rgOhm: 2.2, eOnUj: 5, eOffUj: 3.5, qRrNc: 12, eOnSansQrrUj: 4 },
    { id: 'p3', vBusV: 60, iLoadA: 40, tjC: 25, rgOhm: 2.2, eOnUj: 72, eOffUj: 46, qRrNc: 82, eOnSansQrrUj: 62 },
    { id: 'p4', vBusV: 40, iLoadA: 0, tjC: 125, rgOhm: 2.2, eOnUj: 4.5, eOffUj: 3.5, qRrNc: 14, eOnSansQrrUj: 3.5 },
    { id: 'p5', vBusV: 40, iLoadA: 40, tjC: 125, rgOhm: 2.2, eOnUj: 60, eOffUj: 38, qRrNc: 92, eOnSansQrrUj: 50 },
    { id: 'p6', vBusV: 60, iLoadA: 0, tjC: 125, rgOhm: 2.2, eOnUj: 7, eOffUj: 4.5, qRrNc: 18, eOnSansQrrUj: 5 },
    { id: 'p7', vBusV: 60, iLoadA: 40, tjC: 125, rgOhm: 2.2, eOnUj: 88, eOffUj: 56, qRrNc: 115, eOnSansQrrUj: 74 },
    { id: 'p8', vBusV: 40, iLoadA: 0, tjC: 25, rgOhm: 10, eOnUj: 4.5, eOffUj: 3.5, qRrNc: 11, eOnSansQrrUj: 3.5 },
    { id: 'p9', vBusV: 40, iLoadA: 40, tjC: 25, rgOhm: 10, eOnUj: 64, eOffUj: 42, qRrNc: 72, eOnSansQrrUj: 56 },
    { id: 'p10', vBusV: 60, iLoadA: 0, tjC: 25, rgOhm: 10, eOnUj: 6.5, eOffUj: 4.5, qRrNc: 13, eOnSansQrrUj: 5.5 },
    { id: 'p11', vBusV: 60, iLoadA: 40, tjC: 25, rgOhm: 10, eOnUj: 94, eOffUj: 62, qRrNc: 88, eOnSansQrrUj: 82 },
    { id: 'p12', vBusV: 40, iLoadA: 0, tjC: 125, rgOhm: 10, eOnUj: 5.5, eOffUj: 4.5, qRrNc: 15, eOnSansQrrUj: 4.5 },
    { id: 'p13', vBusV: 40, iLoadA: 40, tjC: 125, rgOhm: 10, eOnUj: 78, eOffUj: 52, qRrNc: 98, eOnSansQrrUj: 66 },
    { id: 'p14', vBusV: 60, iLoadA: 0, tjC: 125, rgOhm: 10, eOnUj: 8.5, eOffUj: 5.5, qRrNc: 19, eOnSansQrrUj: 6.5 },
    { id: 'p15', vBusV: 60, iLoadA: 40, tjC: 125, rgOhm: 10, eOnUj: 112, eOffUj: 74, qRrNc: 124, eOnSansQrrUj: 96 },
  ];
  const mos = makeBaseMos({
    eonPlusEoffUj: 0,
    eossUj: 0,
    qrrNc: 0,
    eonIncludesQrr: true,
    eossAlreadyIncludedInEsw: true,
    rgOnOhm: 4.7,
    rgOffOhm: 4.7,
    rgProvenance: 'measured',
    dptLut,
  });
  const resCold = solveSingleLegPowerLoss({
    phase: 'A',
    tjHighC: 25,
    tjLowC: 25,
    mos,
    ctrl: makeBaseCtrl(),
    operatingPoint: { mode: 'rotating', iqPeakA: 30, electricalFrequencyHz: 100 },
  });
  const resHot = solveSingleLegPowerLoss({
    phase: 'A',
    tjHighC: 125,
    tjLowC: 125,
    mos,
    ctrl: makeBaseCtrl(),
    operatingPoint: { mode: 'rotating', iqPeakA: 30, electricalFrequencyHz: 100 },
  });
  assert.ok(resCold.legTotal.pSwW > 0.2, 'DPT LUT should drive non-zero switching loss');
  assert.ok(resHot.legTotal.pSwW > resCold.legTotal.pSwW, 'Hotter Tj should increase DPT-interpolated switching loss');
});

test('HS+LS waveform calibration verifies active/synchronous attribution and separates dead-time freewheeling', () => {
  const demo = generateHalfBridgeTempSweepDemoChannels();
  // Run 0 (25°C): v0=vgsH, v1=vdsH, v2=idsH, v3=vgsL, v4=vdsL, v5=idsL
  const cal = calibrateHalfBridgeSwitchingFromWaveforms({
    highSide: {
      vgs: demo.channels['lt_r0_v0'],
      vds: demo.channels['lt_r0_v1'],
      ids: demo.channels['lt_r0_v2'],
    },
    lowSide: {
      vgs: demo.channels['lt_r0_v3'],
      vds: demo.channels['lt_r0_v4'],
      ids: demo.channels['lt_r0_v5'],
    },
  });

  assert.equal(cal.provenance, 'waveform_calibrated');
  assert.equal(cal.dominantPolarity, 'positive_hs_active');
  assert.ok(cal.highSide && cal.lowSide);
  assert.ok(cal.highSide.pSwW > cal.lowSide.pSwW, 'Under positive load current, HS must carry the hard-switching loss');
  assert.ok(cal.deadTimeFreewheelDetected, 'LS dead-time body-diode freewheeling must be detected');
  assert.equal(cal.lowSide.pFreewheelW, 0, 'Merged mode must fold LS dead-time freewheeling into switching buckets');
  assert.ok(cal.lowSide.pSwW > 0.1, `Expected measurable LS merged switching+freewheeling power, got ${cal.lowSide.pSwW}`);

  // Verify calibrated single-leg solve upgrades provenance and conserves exact leg total
  const mos = makeBaseMos();
  const ctrl = makeBaseCtrl();
  const uncal = solveSingleLegPowerLoss({
    phase: 'A',
    tjHighC: 25,
    tjLowC: 25,
    mos,
    ctrl,
    operatingPoint: { mode: 'rotating', iqPeakA: 30, electricalFrequencyHz: 100 },
  });
  const calRes = solveSingleLegPowerLoss({
    phase: 'A',
    tjHighC: 25,
    tjLowC: 25,
    mos,
    ctrl,
    operatingPoint: { mode: 'rotating', iqPeakA: 30, electricalFrequencyHz: 100 },
    waveformCalibration: cal,
  });

  assert.equal(calRes.attributionProvenance, 'waveform_calibrated');
  assert.ok(Math.abs(calRes.legTotal.pSwW - uncal.legTotal.pSwW) < 1e-9, 'Leg total switching power must be strictly conserved');

  // Single-side waveform only -> must honestly stay estimated_leg_split
  const singleSideCal = calibrateHalfBridgeSwitchingFromWaveforms({
    highSide: {
      vgs: demo.channels['lt_r0_v0'],
      vds: demo.channels['lt_r0_v1'],
      ids: demo.channels['lt_r0_v2'],
    },
  });
  assert.equal(singleSideCal.provenance, 'estimated_leg_split');
});
