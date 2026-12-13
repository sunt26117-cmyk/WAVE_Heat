import test from 'node:test';
import assert from 'node:assert/strict';
import type { TabState, WaveformChannel } from '../../types/models';
import {
  applyLtspiceStepFilter,
  extractLtspiceStepGroups,
  getActiveLtspiceStepKey,
  getChannelBaseSignalName,
  getStepFilteredChannels,
  getStepFilteredDrawOrder,
  remapChannelIdForStep,
  remapMathExpressionForStep,
} from '../scopeNavigation';
import { DEMO_MOTOR_PARAMS } from './demoData';
import { estimateAuxDriverParams } from './dynoCalibrator';
import { generateLtspiceMotorModel } from './ltspiceMotorExporter';
import { computeDutiesFromModulation, scanFullCyclePwmTiming } from './pwmTiming';

function makeTestChannel(id: string, name: string, unit = 'V', isMath = false): WaveformChannel {
  const t = new Float64Array([0, 1e-3, 2e-3]);
  const v = new Float32Array([1, 2, 3]);
  return {
    id,
    name,
    unit,
    color: '#38bdf8',
    visible: true,
    t,
    v,
    fs: 1000,
    dt: 1e-3,
    vMin: 1,
    vMax: 3,
    coupling: 'DC',
    inverted: false,
    isMath,
    sourceChannelIds: [],
    metadata: {
      originalSampleCount: 3,
      originalTimeStart: 0,
      originalTimeEnd: 2e-3,
      isUniformSampling: true,
      nominalDt: 1e-3,
      medianDt: 1e-3,
      meanDt: 1e-3,
      minDt: 1e-3,
      maxDt: 1e-3,
      jitterRms: 0,
      jitterMax: 0,
      droppedSamples: 0,
      invalidSamples: 0,
      sampleRate: 1000,
      qualityStatus: 'uniform',
      gapCount: 0,
      gapIndices: [],
      timebasePolicy: 'measured-clock',
    },
  };
}

function makeSteppedTab(): TabState {
  const ch1 = makeTestChannel('c1', 'V(vbus) [step 1/2: R=10]', 'V');
  const ch2 = makeTestChannel('c2', 'I(L1) [step 1/2: R=10]', 'A');
  const ch3 = makeTestChannel('c3', 'V(vbus) [step 2/2: R=20]', 'V');
  const ch4 = makeTestChannel('c4', 'I(L1) [step 2/2: R=20]', 'A');
  const chMath = makeTestChannel('m1', 'P_bus_math', 'W', true);
  return {
    id: 'tab_step',
    fileName: 'sim.raw',
    channels: { c1: ch1, c2: ch2, c3: ch3, c4: ch4, m1: chMath },
    drawOrder: ['c1', 'c2', 'c3', 'c4', 'm1'],
    activeChannelId: 'c1',
    view: {
      startIndex: 0,
      endIndex: 2,
    },
    cursors: {
      enabled: false,
      mode: 'x',
      x1: 0,
      x2: 1e-3,
      y1: 0,
      y2: 1,
      trackingChannel: 'c1',
    },
    annotations: [],
    annotationMode: false,
    annotationsVisible: true,
    isOverlap: true,
    plotMode: 'time',
    fftOptions: {
      range: 'entire',
      window: 'hann',
      scale: 'magnitude',
      zeroPadding: 1,
      removeDC: true,
    },
    motorConfig: { rpm: null, polePairs: null, enabled: false },
    triggerConfig: { enabled: false, channelId: 'c1', type: 'rising', level: 0, positionPercent: 50 },
    measurementGate: 'entire',
    separateView: false,
    ltspiceStepFilter: 'lbl:step 1/2: R=10',
  };
}

test('scopeNavigation: LTspice step filtering, same-signal remapping, and math expression remapping', () => {
  const tab = makeSteppedTab();
  const groups = extractLtspiceStepGroups(tab);
  assert.equal(groups.length, 2);

  assert.equal(getActiveLtspiceStepKey(tab), 'lbl:step 1/2: R=10');
  assert.equal(getChannelBaseSignalName(tab.channels.c1), 'v(vbus)');
  assert.equal(getChannelBaseSignalName(tab.channels.m1), 'p_bus_math');

  // Step 1 shows step 1 channels + non-stepped/derived channels
  assert.deepEqual(getStepFilteredDrawOrder(tab), ['c1', 'c2', 'm1']);
  assert.deepEqual(getStepFilteredChannels(tab).map((c) => c.id), ['c1', 'c2', 'm1']);

  // Switch to step 2
  const ok = applyLtspiceStepFilter(tab, 'lbl:step 2/2: R=20');
  assert.equal(ok, true);
  assert.equal(tab.ltspiceStepFilter, 'lbl:step 2/2: R=20');
  assert.deepEqual(getStepFilteredDrawOrder(tab), ['c3', 'c4', 'm1']);

  // Same-signal remapping from step 1 -> step 2
  assert.equal(remapChannelIdForStep(tab, 'c1'), 'c3');
  assert.equal(remapChannelIdForStep(tab, 'c2'), 'c4');
  // Non-stepped derived channel stays mapped to itself
  assert.equal(remapChannelIdForStep(tab, 'm1'), 'm1');

  // Math expression variable remapping (names from step 1 -> step 2)
  const exprRes = remapMathExpressionForStep(
    'V(vbus) [step 1/2: R=10] * I(L1) [step 1/2: R=10]',
    tab,
    ['c1', 'c2']
  );
  assert.equal(exprRes.changed, true);
  assert.deepEqual(exprRes.nextSourceIds, ['c3', 'c4']);
  assert.equal(exprRes.expr, 'V(vbus) [step 2/2: R=20] * I(L1) [step 2/2: R=20]');
});

test('ltspiceMotorExporter: generates valid Y and Delta models with exact terminal impedance equivalence', () => {
  const yBundle = generateLtspiceMotorModel(DEMO_MOTOR_PARAMS, {
    topology: 'Y',
    operatingPoint: { vBusV: 13.5, iBusA: 1.06, nRpm: 1000, iqA: 1.5, tEstNm: 0.1 },
  });
  const dBundle = generateLtspiceMotorModel(DEMO_MOTOR_PARAMS, {
    topology: 'Delta',
    operatingPoint: { vBusV: 13.5, iBusA: 1.06, nRpm: 1000, iqA: 1.5, tEstNm: 0.1 },
  });

  assert.equal(yBundle.validation.valid, true, yBundle.validation.errors.join('; '));
  assert.equal(dBundle.validation.valid, true, dBundle.validation.errors.join('; '));
  assert.equal(yBundle.validation.asyPinCountMatches, true);
  assert.equal(dBundle.validation.asyPinCountMatches, true);

  // Delta branch resistance & inductance are 3x Y phase values; branch EMF constant is sqrt(3)x
  assert.ok(Math.abs(dBundle.summary.rBranchOhm - 3 * yBundle.summary.rBranchOhm) < 1e-12);
  assert.ok(Math.abs(dBundle.summary.lBranchH - 3 * yBundle.summary.lBranchH) < 1e-12);
  assert.ok(Math.abs(dBundle.summary.eBranchConstVsRad - Math.sqrt(3) * yBundle.summary.eBranchConstVsRad) < 1e-12);

  // Netlist structure checks
  assert.ok(yBundle.libContent.includes('.SUBCKT PMSM_FOC_Y A B C MECH_W MECH_TH T_LOAD'));
  assert.ok(dBundle.libContent.includes('.SUBCKT PMSM_FOC_DELTA A B C MECH_W MECH_TH T_LOAD'));
  assert.ok(dBundle.libContent.includes('Delta Branch R_d = 1.5*R_LL'));
  assert.ok(yBundle.asyContent.includes('SYMATTR Value PMSM_FOC_Y'));
  assert.ok(dBundle.asyContent.includes('SYMATTR Value PMSM_FOC_DELTA'));
});

test('pwmTiming: modulation duty reconstruction and full 360-deg cycle scan', () => {
  const svpwm30 = computeDutiesFromModulation('SVPWM', 0.8, 30);
  assert.equal(svpwm30.overmodulated, false);
  assert.ok(svpwm30.dutyPct.every((d) => d > 0 && d < 100));

  const dpwm = computeDutiesFromModulation('DPWM1', 0.8, 0);
  // DPWM1 clamps one phase to 0% or 100%
  assert.ok(dpwm.dutyPct.some((d) => d <= 1e-6 || d >= 100 - 1e-6));

  const scan = scanFullCyclePwmTiming(
    {
      fswKhz: 20,
      deadUs: 0.45,
      propagationUs: 0.2,
      settlingUs: 0.7,
      apertureUs: 0.3,
      minPulseUs: 0.5,
      bootstrapRefreshUs: 1.0,
    },
    { modulation: 'SVPWM', modDepthM: 0.8, steps: 360 }
  );

  assert.equal(scan.allPulsesOk, true);
  assert.equal(scan.allBootstrapOk, true);
  assert.equal(scan.anyOvermodulated, false);
  assert.ok(scan.bestMinWindowMarginUs > 0, 'sector midpoint should have positive sampling window margin');
  assert.ok(scan.blindZonePct > 0 && scan.blindZonePct < 50, 'blind zone exists around sector crossings');
  assert.ok(scan.maxPulseBootstrapModDepthM > 0.9 && scan.maxPulseBootstrapModDepthM <= scan.linearCeilingM);
});

test('dynoCalibrator: estimates auxiliary I_idle and R_line from imported bench tables', () => {
  const openLoopPoints = [
    { nRpm: 200, tNm: 0, vBusV: 13.494, iBusA: 0.06, pInW: 0.81, pOutW: 0, etaMeas: 0 },
    { nRpm: 400, tNm: 0, vBusV: 13.492, iBusA: 0.08, pInW: 1.08, pOutW: 0, etaMeas: 0 },
    { nRpm: 600, tNm: 0, vBusV: 13.490, iBusA: 0.10, pInW: 1.35, pOutW: 0, etaMeas: 0 },
  ];
  const closedLoopPoints = [
    { nRpm: 500, tNm: 0.05, vBusV: 13.416, iBusA: 0.84, pInW: 11.27, pOutW: 2.62, etaMeas: 0.23 },
    { nRpm: 800, tNm: 0.12, vBusV: 13.296, iBusA: 2.04, pInW: 27.13, pOutW: 10.05, etaMeas: 0.37 },
    { nRpm: 1000, tNm: 0.20, vBusV: 13.146, iBusA: 3.54, pInW: 46.55, pOutW: 20.94, etaMeas: 0.45 },
  ];

  const aux = estimateAuxDriverParams(openLoopPoints, closedLoopPoints);
  assert.ok(aux.iIdleEstA !== null && Math.abs(aux.iIdleEstA - 0.04) < 1e-3);
  assert.ok(aux.rLineEstOhm !== null && Math.abs(aux.rLineEstOhm - 0.10) < 1e-3);
  assert.ok(aux.iIdleNote.includes('线性外推'));
  assert.ok(aux.rLineNote.includes('压降斜率拟合'));
});
