import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_CONFIG,
  DEFAULT_DEVICES,
  extractHighSideGateDrive,
  hasAsymmetricBridgeGateDrive,
  makeManualParam,
  normalizeOperatingConfig,
  resolveSideGateDrive,
} from './presets';
import type { OperatingConfig } from './types';
import { calcGateCurrents, evaluateDevice } from './wccaEngine';
import { captureMos, defaultWaveOptions } from './mosWaveform';
import { captureSix } from './sixSwitch';

const TEST_MOS = DEFAULT_DEVICES[0];

function baseHalfBridgeCC(): OperatingConfig {
  return normalizeOperatingConfig({
    ...DEFAULT_CONFIG,
    topology: 'HALF_BRIDGE_SYNC',
    bridgeSide: 'HIGH_SIDE',
    driveMode: 'CC',
    fswKhz: 20,
    vbus: makeManualParam(12, 13.5, 16),
    iload: makeManualParam(20, 20, 20),
    dutyPct: makeManualParam(50, 50, 50),
    tdeadNs: makeManualParam(800, 1000, 1200),
    vgs: makeManualParam(10, 10, 10),
    iSourceMa: makeManualParam(120, 120, 120),
    iSinkMa: makeManualParam(240, 240, 240),
    rgExtCC: makeManualParam(4.7, 4.7, 4.7),
    rPdCC: makeManualParam(1.5, 1.5, 1.5),
    lowSideGateDrive: undefined,
  });
}

function baseThreePhaseVR(): OperatingConfig {
  return normalizeOperatingConfig({
    ...DEFAULT_CONFIG,
    topology: 'THREE_PHASE_SVPWM',
    bridgeSide: 'HIGH_SIDE',
    driveMode: 'VR',
    fswKhz: 20,
    vbus: makeManualParam(12, 13.5, 16),
    iload: makeManualParam(20, 20, 20),
    tdeadNs: makeManualParam(800, 1000, 1200),
    vgs: makeManualParam(10, 10, 10),
    rgOn: makeManualParam(10, 10, 10),
    rgOff: makeManualParam(4.7, 4.7, 4.7),
    rDrvOn: makeManualParam(2, 2, 2),
    rDrvOff: makeManualParam(1.5, 1.5, 1.5),
    lowSideGateDrive: undefined,
  });
}

test('backward compatibility: legacy config without lowSideGateDrive matches identical explicit lowSideGateDrive', () => {
  const legacy = baseHalfBridgeCC();
  assert.equal(hasAsymmetricBridgeGateDrive(legacy), false);
  const explicitSame: OperatingConfig = {
    ...legacy,
    lowSideGateDrive: extractHighSideGateDrive(legacy),
  };
  assert.equal(hasAsymmetricBridgeGateDrive(explicitSame), false);

  const r1 = evaluateDevice(TEST_MOS, legacy);
  const r2 = evaluateDevice(TEST_MOS, explicitSame);
  assert.equal(r1.typ!.pPwmTotal, r2.typ!.pPwmTotal);
  assert.equal(r1.max!.pPwmTotal, r2.max!.pPwmTotal);
  assert.equal(r1.st!.tMarginNs, r2.st!.tMarginNs);
  assert.equal(r1.st!.vMargin, r2.st!.vMargin);
});

test('HALF_BRIDGE_SYNC CC mode: HS and LS gate-drive parameters resolve and evaluate independently', () => {
  const base = baseHalfBridgeCC();
  const asym: OperatingConfig = {
    ...base,
    lowSideGateDrive: {
      ...extractHighSideGateDrive(base),
      iSourceMa: makeManualParam(40, 40, 40),
      iSinkMa: makeManualParam(60, 60, 60),
      rgExtCC: makeManualParam(15, 15, 15),
      rPdCC: makeManualParam(8, 8, 8),
    },
  };
  assert.equal(hasAsymmetricBridgeGateDrive(asym), true);

  const evalHs = evaluateDevice(TEST_MOS, { ...asym, bridgeSide: 'HIGH_SIDE' });
  const evalLs = evaluateDevice(TEST_MOS, { ...asym, bridgeSide: 'LOW_SIDE' });
  const p = evalHs.p!;

  const gdHs = calcGateCurrents(p, asym, 'typ', 'HIGH_SIDE');
  const gdLs = calcGateCurrents(p, asym, 'typ', 'LOW_SIDE');
  assert.ok(Math.abs(gdHs.iOnEff - 0.12) < 1e-6);
  assert.ok(Math.abs(gdLs.iOnEff - 0.04) < 1e-6);
  assert.ok(gdLs.rTotOff > gdHs.rTotOff);
  assert.match(gdHs.usedParamsDesc, /\[上管 HS\]/);
  assert.match(gdLs.usedParamsDesc, /\[下管 LS\]/);

  // HS single-MOS timing stays anchored to HS drive; LS single-MOS timing slows down significantly
  assert.ok(evalLs.typ!.tDelayOnNs > evalHs.typ!.tDelayOnNs * 2);
  assert.ok(evalLs.typ!.tDelayOffNs > evalHs.typ!.tDelayOffNs);
});

test('THREE_PHASE_SVPWM VR mode: inverter total sums 3*HS + 3*LS accurately when asymmetric', () => {
  const sym = baseThreePhaseVR();
  const asymHs: OperatingConfig = {
    ...sym,
    bridgeSide: 'HIGH_SIDE',
    lowSideGateDrive: {
      ...extractHighSideGateDrive(sym),
      rgOn: makeManualParam(47, 47, 47),
      rgOff: makeManualParam(33, 33, 33),
      rDrvOn: makeManualParam(5, 5, 5),
      rDrvOff: makeManualParam(4, 4, 4),
    },
  };
  const asymLs: OperatingConfig = {
    ...asymHs,
    bridgeSide: 'LOW_SIDE',
  };

  const resSym = evaluateDevice(TEST_MOS, sym);
  const resHs = evaluateDevice(TEST_MOS, asymHs);
  const resLs = evaluateDevice(TEST_MOS, asymLs);

  assert.ok(resHs.typ!.inverterSummary);
  assert.ok(resLs.typ!.inverterSummary);
  assert.ok(resSym.typ!.inverterSummary);

  // LS has much higher Rg -> much higher switching loss than HS
  assert.ok(resLs.typ!.parts.pSw > resHs.typ!.parts.pSw * 2);
  assert.ok(resLs.typ!.pPwmTotal > resHs.typ!.pPwmTotal);

  // Whether viewing HS or LS detail, the 6-switch inverter total is identically 3*(HS + LS)
  const expectedPhaseLeg = resHs.typ!.pPwmTotal + resLs.typ!.pPwmTotal;
  const expectedTotal = 3 * expectedPhaseLeg;
  assert.ok(Math.abs(resHs.typ!.inverterSummary!.pPhaseLegW - expectedPhaseLeg) < 1e-6);
  assert.ok(Math.abs(resHs.typ!.inverterSummary!.pInverterTotalW - expectedTotal) < 1e-6);
  assert.ok(Math.abs(resLs.typ!.inverterSummary!.pInverterTotalW - expectedTotal) < 1e-6);
  assert.ok(resHs.typ!.inverterSummary!.pInverterTotalW > resSym.typ!.inverterSummary!.pInverterTotalW);
});

test('bidirectional shoot-through check catches worst-case timing and Miller dv/dt in BOTH directions', () => {
  const base = baseHalfBridgeCC();

  // Case A: LS turns off very slowly (low Isink_LS) while HS turns on very fast (high Isource_HS)
  // AND LS has weak off-state pull-down (high R_pd_LS) -> LS_OFF -> HS_ON is the worst direction!
  const lsWeak: OperatingConfig = {
    ...base,
    iSourceMa: makeManualParam(500, 500, 500),
    iSinkMa: makeManualParam(500, 500, 500),
    rPdCC: makeManualParam(1, 1, 1),
    lowSideGateDrive: {
      ...extractHighSideGateDrive(base),
      iSourceMa: makeManualParam(100, 100, 100),
      iSinkMa: makeManualParam(25, 25, 25),
      rgExtCC: makeManualParam(10, 10, 10),
      rPdCC: makeManualParam(25, 25, 25),
    },
  };

  // Case B: exact mirror (HS weak, LS fast) -> HS_OFF -> LS_ON is the worst direction, same numerical margin!
  const hsWeak: OperatingConfig = {
    ...base,
    iSourceMa: makeManualParam(100, 100, 100),
    iSinkMa: makeManualParam(25, 25, 25),
    rgExtCC: makeManualParam(10, 10, 10),
    rPdCC: makeManualParam(25, 25, 25),
    lowSideGateDrive: {
      ...extractHighSideGateDrive(base),
      iSourceMa: makeManualParam(500, 500, 500),
      iSinkMa: makeManualParam(500, 500, 500),
      rgExtCC: makeManualParam(4.7, 4.7, 4.7),
      rPdCC: makeManualParam(1, 1, 1),
    },
  };

  const rLsWeak = evaluateDevice(TEST_MOS, lsWeak);
  const rHsWeak = evaluateDevice(TEST_MOS, hsWeak);

  assert.ok(Math.abs(rLsWeak.st!.tMarginNs - rHsWeak.st!.tMarginNs) < 1e-6);
  assert.ok(Math.abs(rLsWeak.st!.vMargin - rHsWeak.st!.vMargin) < 1e-6);
  assert.match(rLsWeak.st!.steps[0].substitution, /下管关断→上管开通/);
  assert.match(rHsWeak.st!.steps[0].substitution, /上管关断→下管开通/);
  assert.match(rLsWeak.st!.steps[1].substitution, /下管关断→上管开通/);
  assert.match(rHsWeak.st!.steps[1].substitution, /上管关断→下管开通/);
});

test('half-bridge waveform captureMos reflects distinct HS vs LS gate currents when asymmetric', () => {
  const base = baseHalfBridgeCC();
  const asym: OperatingConfig = {
    ...base,
    iSourceMa: makeManualParam(200, 200, 200),
    iSinkMa: makeManualParam(200, 200, 200),
    lowSideGateDrive: {
      ...extractHighSideGateDrive(base),
      iSourceMa: makeManualParam(60, 60, 60),
      iSinkMa: makeManualParam(60, 60, 60),
    },
  };
  const cap = captureMos(TEST_MOS, asym, { ...defaultWaveOptions, cycles: 2 });
  const igHs = cap.capture.traces.find((t) => t.name === 'Ig_HS')!;
  const igLs = cap.capture.traces.find((t) => t.name === 'Ig_LS')!;
  const maxIgHs = Math.max(...igHs.v);
  const maxIgLs = Math.max(...igLs.v);
  assert.ok(maxIgHs > 0.15, `expected HS peak Ig near 0.2A, got ${maxIgHs}`);
  assert.ok(maxIgLs > 0.04 && maxIgLs < 0.09, `expected LS peak Ig near 0.06A, got ${maxIgLs}`);
});

test('3-phase 6-switch waveform captureSix reflects distinct HS vs LS gate currents and power when asymmetric', () => {
  const sym = baseThreePhaseVR();
  const asym: OperatingConfig = {
    ...sym,
    lowSideGateDrive: {
      ...extractHighSideGateDrive(sym),
      rgOn: makeManualParam(47, 47, 47),
      rgOff: makeManualParam(47, 47, 47),
    },
  };
  const run = captureSix(TEST_MOS, asym, {
    ...defaultWaveOptions,
    cycles: 2,
    depth: 0.7,
    phase: 0,
    angleDeg: 30,
    electricalHz: 100,
  });
  const igAH = run.capture.traces.find((t) => t.name === 'Ig_AH')!;
  const igAL = run.capture.traces.find((t) => t.name === 'Ig_AL')!;
  const maxIgAH = Math.max(...igAH.v);
  const maxIgAL = Math.max(...igAL.v);
  assert.ok(maxIgAH > maxIgAL * 2, `expected HS peak Ig (${maxIgAH}) > 2x LS peak Ig (${maxIgAL})`);
});

test('normalizeOperatingConfig preserves lowSideGateDrive and ignores it for non-bridge topologies', () => {
  const raw = {
    ...baseHalfBridgeCC(),
    lowSideGateDrive: {
      iSourceMa: makeManualParam(55, 55, 55),
    },
  };
  const norm = normalizeOperatingConfig(raw);
  assert.equal(resolveSideGateDrive(norm, 'LOW_SIDE').iSourceMa.typ, 55);
  assert.equal(resolveSideGateDrive(norm, 'LOW_SIDE').iSinkMa.typ, 240);

  const singleCfg: OperatingConfig = { ...norm, topology: 'SINGLE_SWITCH' };
  assert.equal(hasAsymmetricBridgeGateDrive(singleCfg), false);
});
