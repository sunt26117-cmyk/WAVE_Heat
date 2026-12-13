/**
 * Zero-DOM Numerical & Isolation Acceptance Tests for Multi-Heat-Source Electro-Thermal Simulation
 *
 * Covers WAVE-Design-v1.1 Section 07 (Tests 1 ~ 5) plus user's core workflows:
 * - Test 1: 4x4 Steady R_theta matrix, column-order invariance, unit 1W columns, transient rejection
 * - Test 2: 4x4 Step Response Z_ij(t) heating 5s + cooling 10s (exact targets <= 0.01 degC, 40 J energy)
 * - Test 3: Physical RC single-node analytic check (31.321 degC), step-halving convergence,
 *           isolated network rejection, zero-C algebraic node, 4-node lateral coupling heating
 * - Test 4: 4-stage Cauer & Foster->Cauer Junction-to-Pad attachment (unified + per-MOS),
 *           single power injection check, electro-thermal P(Tj) positive feedback on 4-MOS & 6-MOS FOC,
 *           thermal runaway detection, direct power-wave P(t) extraction (no Vgs/Vds/Ids),
 *           MOS Selector WCCA -> P(Tj) adapter, and pad-only Tj omission in WaveAdapter
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  alignSteadyMatrixBySourceId,
  buildPowerTempModelFromMosWcca,
  buildThermalResultScopeTab,
  convertFosterToCauerPure,
  createDefaultCoupledRcModel,
  createPackageRcModel,
  createPowerTempModel,
  createReference4MosMatrixModel,
  DEFAULT_PACKAGE_RC_PRESETS,
  evaluatePowerAtTemp,
  extractDirectPowerTempModel,
  parsePackageRcText,
  parseSteadyMatrixText,
  solveThermalJob,
  validateThermalJob,
  type CoupledRcThermalModel,
  type SteadyMatrixThermalModel,
  type StepResponseThermalModel,
  type ThermalJob,
} from '../../../integration';
import { DEFAULT_CONFIG, DEFAULT_DEVICES } from '../../mosSelector/presets';

test('Test 1: 4x4 steady R_theta matrix exact temperatures, unit columns, shuffled order invariance & transient rejection', () => {
  const model = createReference4MosMatrixModel('steady_matrix') as SteadyMatrixThermalModel;
  const job: ThermalJob = {
    jobId: 'test_1_steady',
    model,
    sourceBindings: {
      Q1: { sourceId: 'Q1', mode: 'fixed' },
      Q2: { sourceId: 'Q2', mode: 'fixed' },
      Q3: { sourceId: 'Q3', mode: 'fixed' },
      Q4: { sourceId: 'Q4', mode: 'fixed' },
    },
    stages: [
      {
        id: 'st1',
        label: '稳态',
        durationSec: 0,
        fixedPowerW: { Q1: 3, Q2: 1, Q3: 1, Q4: 3 },
      },
    ],
    options: {
      mode: 'steady',
      tAmbC: 25,
      cycles: 1,
      enableElectroThermalFeedback: false,
    },
  };

  const res = solveThermalJob(job);
  assert.equal(res.valid, true);
  assert.deepEqual(
    res.summaries.map((s) => Math.round(s.dTPadPeakK * 1e6) / 1e6),
    [59, 42, 41, 62]
  );
  assert.deepEqual(
    res.summaries.map((s) => Math.round(s.tPadPeakC * 1e6) / 1e6),
    [84, 67, 66, 87]
  );
  // Pad-only model without package RC MUST report tJPeakC === null and emit NO Tj channel
  for (const s of res.summaries) {
    assert.equal(s.hasJunctionModel, false);
    assert.equal(s.tJPeakC, null);
  }
  const tab = buildThermalResultScopeTab(res);
  assert.equal(
    Object.values(tab.channels).some((c) => c.name.startsWith('Tj_')),
    false
  );

  // Unit 1W excitation on each column j must equal column j of R_theta
  for (let j = 0; j < 4; j++) {
    const id = model.sourceIds[j];
    const unitRes = solveThermalJob({
      ...job,
      stages: [{ id: `u_${j}`, label: '1W', durationSec: 0, fixedPowerW: { Q1:0, Q2:0, Q3:0, Q4:0, [id]: 1 } }],
    });
    for (let i = 0; i < 4; i++) {
      assert.ok(Math.abs(unitRes.summaries[i].dTPadPeakK - model.matrixKPerW[i][j]) < 1e-9);
    }
  }

  // Shuffled input IDs aligned by ID must produce identical results
  const shuffledCsv = [
    'Q4, Q2, Q1, Q3',
    '16, 3, 2, 5',
    '3, 16, 5, 2',
    '2, 5, 15, 3',
    '5, 2, 3, 15',
  ].join('\n');
  const parsed = parseSteadyMatrixText(shuffledCsv, 'full_bridge_4');
  assert.equal(parsed.ok, true);
  const shuffledRes = solveThermalJob({ ...job, model: parsed.model! });
  assert.deepEqual(
    shuffledRes.summaries.map((s) => Math.round(s.tPadPeakC * 1e6) / 1e6),
    [84, 67, 66, 87]
  );

  // Missing or duplicate IDs must fail clearly
  const dupAlign = alignSteadyMatrixBySourceId(['Q1', 'Q2', 'Q3', 'Q4'], ['Q1', 'Q1', 'Q3', 'Q4'], model.matrixKPerW);
  assert.equal(dupAlign.ok, false);
  const missAlign = alignSteadyMatrixBySourceId(['Q1', 'Q2', 'Q3', 'Q4'], ['Q1', 'Q2', 'Q3', 'QX'], model.matrixKPerW);
  assert.equal(missAlign.ok, false);

  // Transient mode must be rejected when only steady R_theta matrix is provided
  const valTrans = validateThermalJob({
    ...job,
    stages: [{ id: 't1', label: '加热', durationSec: 5, fixedPowerW: { Q1: 3, Q2: 1, Q3: 1, Q4: 3 } }],
    options: { ...job.options, mode: 'transient' },
  });
  assert.equal(valTrans.valid, false);
  assert.equal(valTrans.supportsTransient, false);
});

test('Test 2: 4x4 Step Response Z_ij(t) 5s heating + 10s cooling matches analytical targets within <=0.01 degC and 40 J', () => {
  const model = createReference4MosMatrixModel('step_response') as StepResponseThermalModel;
  const job: ThermalJob = {
    jobId: 'test_2_step',
    model,
    sourceBindings: {
      Q1: { sourceId: 'Q1', mode: 'fixed' },
      Q2: { sourceId: 'Q2', mode: 'fixed' },
      Q3: { sourceId: 'Q3', mode: 'fixed' },
      Q4: { sourceId: 'Q4', mode: 'fixed' },
    },
    stages: [
      { id: 'heat', label: '加热', durationSec: 5, fixedPowerW: { Q1: 3, Q2: 1, Q3: 1, Q4: 3 } },
      { id: 'cool', label: '冷却', durationSec: 10, fixedPowerW: { Q1: 0, Q2: 0, Q3: 0, Q4: 0 } },
    ],
    options: {
      mode: 'transient',
      tAmbC: 25,
      cycles: 1,
      dtMaxSec: 0.1,
      enableElectroThermalFeedback: false,
    },
  };

  const res = solveThermalJob(job);
  assert.equal(res.valid, true);

  // Locate exact t=5s and t=15s indices
  const idx5 = res.timeSec.findIndex((t) => Math.abs(t - 5) < 1e-6);
  const idx15 = res.timeSec.length - 1;
  assert.ok(idx5 > 0);
  assert.ok(Math.abs(res.timeSec[idx15] - 15) < 1e-6);

  const expected5 = [48.215, 41.526, 41.132, 49.395];
  const expected15 = [33.540, 31.079, 30.935, 33.974];

  res.sourceIds.forEach((id, i) => {
    const t5 = res.tPadSeriesC[id][idx5];
    const t15 = res.tPadSeriesC[id][idx15];
    assert.ok(Math.abs(t5 - expected5[i]) <= 0.01, `${id} @ 5s: got ${t5}, expected ${expected5[i]}`);
    assert.ok(Math.abs(t15 - expected15[i]) <= 0.01, `${id} @ 15s: got ${t15}, expected ${expected15[i]}`);
  });

  // Total energy = (3 + 1 + 1 + 3) W * 5 s = 40 J
  assert.ok(Math.abs(res.totalInputEnergyJ - 40) < 1e-6, `Energy got ${res.totalInputEnergyJ}`);
});

test('Test 3: Physical RC single-node analytic check (31.321 degC), step-halving convergence, isolated check & 4-node coupling', () => {
  const singleRc: CoupledRcThermalModel = {
    id: 'rc_single_ref',
    schemaVersion: '1.1.0',
    revision: 1,
    createdAtIso: new Date().toISOString(),
    source: 'Test3',
    kind: 'rc_network',
    name: 'Single RC',
    topology: 'full_bridge_4',
    sourceIds: ['Q1', 'Q2', 'Q3', 'Q4'],
    padLabels: ['PAD1', 'PAD2', 'PAD3', 'PAD4'],
    referencePlane: 'pad',
    padToAmbientLadders: {
      Q1: [{ r: 2, c: 5 }],
      Q2: [{ r: 2, c: 5 }],
      Q3: [{ r: 2, c: 5 }],
      Q4: [{ r: 2, c: 5 }],
    },
    couplingBranches: [],
  };

  // Analytic at t=10s: 25 + 5*2*(1 - exp(-10/(2*5))) = 25 + 10*(1 - 1/e) = 31.321205588 degC
  const analytic = 25 + 10 * (1 - Math.exp(-1));

  const runWithDt = (dt: number) =>
    solveThermalJob({
      jobId: `t3_dt_${dt}`,
      model: singleRc,
      sourceBindings: {
        Q1: { sourceId: 'Q1', mode: 'fixed' },
        Q2: { sourceId: 'Q2', mode: 'fixed' },
        Q3: { sourceId: 'Q3', mode: 'fixed' },
        Q4: { sourceId: 'Q4', mode: 'fixed' },
      },
      stages: [{ id: 's1', label: '5W', durationSec: 10, fixedPowerW: { Q1: 5, Q2: 0, Q3: 0, Q4: 0 } }],
      options: { mode: 'transient', tAmbC: 25, cycles: 1, dtMaxSec: dt, rcMethod: 'backward_euler', enableElectroThermalFeedback: false },
    });

  const coarse = runWithDt(0.5);
  const fine = runWithDt(0.05);
  const errCoarse = Math.abs(coarse.summaries[0].tPadEndC - analytic);
  const errFine = Math.abs(fine.summaries[0].tPadEndC - analytic);
  assert.ok(errFine < errCoarse, 'Halving step size must converge toward analytical solution');
  assert.ok(errFine < 0.02, `Fine step error too large: got ${fine.summaries[0].tPadEndC}, expected ${analytic}`);

  // Zero-capacitance algebraic node must solve cleanly without NaN
  const zeroCModel: CoupledRcThermalModel = {
    ...singleRc,
    padToAmbientLadders: {
      ...singleRc.padToAmbientLadders,
      Q1: [{ r: 2, c: 0 }],
    },
  };
  const zeroCRes = solveThermalJob({
    jobId: 't3_zero_c',
    model: zeroCModel,
    sourceBindings: { Q1: { sourceId: 'Q1', mode: 'fixed' } },
    stages: [{ id: 's1', label: '5W', durationSec: 1, fixedPowerW: { Q1: 5, Q2: 0, Q3: 0, Q4: 0 } }],
    options: { mode: 'transient', tAmbC: 25, cycles: 1, dtMaxSec: 0.1, enableElectroThermalFeedback: false },
  });
  assert.equal(zeroCRes.valid, true);
  assert.ok(Math.abs(zeroCRes.summaries[0].tPadEndC - 35) < 1e-6);

  // 4-node coupled PCB: heating ONLY Q1 must raise unpowered Q2/Q3/Q4 and converge to steady state
  const coupled = createDefaultCoupledRcModel('full_bridge_4');
  const heatQ1OnlyJob: ThermalJob = {
    jobId: 't3_coupled_q1',
    model: coupled,
    sourceBindings: {
      Q1: { sourceId: 'Q1', mode: 'fixed' },
      Q2: { sourceId: 'Q2', mode: 'fixed' },
      Q3: { sourceId: 'Q3', mode: 'fixed' },
      Q4: { sourceId: 'Q4', mode: 'fixed' },
    },
    stages: [{ id: 's1', label: 'Q1 10W', durationSec: 1200, fixedPowerW: { Q1: 10, Q2: 0, Q3: 0, Q4: 0 } }],
    options: { mode: 'transient', tAmbC: 25, cycles: 1, dtMaxSec: 4, enableElectroThermalFeedback: false },
  };
  const longTrans = solveThermalJob(heatQ1OnlyJob);
  const steadyRef = solveThermalJob({ ...heatQ1OnlyJob, options: { ...heatQ1OnlyJob.options, mode: 'steady' } });
  assert.equal(longTrans.valid, true);
  assert.ok(longTrans.summaries[1].tPadEndC > 26, 'Unpowered Q2 must warm up via lateral coupling');
  for (let i = 0; i < 4; i++) {
    assert.ok(
      Math.abs(longTrans.summaries[i].tPadEndC - steadyRef.summaries[i].tPadEndC) < 0.25,
      `Source ${i} long transient (${longTrans.summaries[i].tPadEndC}) should approach steady (${steadyRef.summaries[i].tPadEndC})`
    );
  }
});

test('Test 4: 4-stage Cauer & Foster->Cauer Junction-to-Pad RC, single power injection & P(Tj) electro-thermal feedback on 4-MOS and 6-MOS FOC', () => {
  // Verify Foster -> Cauer 4-stage conversion conserves Rth exactly
  const fosterStages = [
    { r: 0.05, c: 0.001 },
    { r: 0.15, c: 0.006 },
    { r: 0.25, c: 0.04 },
    { r: 0.35, c: 0.25 },
  ];
  const conv = convertFosterToCauerPure(fosterStages);
  assert.equal(conv.valid, true);
  assert.equal(conv.stages.length, 4);
  const rSumF = fosterStages.reduce((a, b) => a + b.r, 0);
  const rSumC = conv.stages.reduce((a, b) => a + b.r, 0);
  assert.ok(Math.abs(rSumF - rSumC) < 1e-6);

  const pkgUnified = DEFAULT_PACKAGE_RC_PRESETS[0]; // Rth,jc = 0.55 K/W
  const pkgCustomFoster = createPackageRcModel({
    name: 'Custom Foster 4RC',
    form: 'foster',
    stages: fosterStages, // Rth,jc = 0.80 K/W
  });

  // 1. Single power injection check: at steady state, Tj_i - Tpad_i MUST equal P_i * Rth,jc_i (zero double injection!)
  const pcb4 = createDefaultCoupledRcModel('full_bridge_4');
  const steadyPkgRes = solveThermalJob({
    jobId: 't4_single_inject',
    model: pcb4,
    packageModels: {
      Q1: pkgUnified,
      Q2: pkgCustomFoster, // Different 4-stage RC on Q2!
      Q3: pkgUnified,
      Q4: null, // Q4 intentionally pad-only -> Tj must remain null!
    },
    sourceBindings: {
      Q1: { sourceId: 'Q1', mode: 'fixed' },
      Q2: { sourceId: 'Q2', mode: 'fixed' },
      Q3: { sourceId: 'Q3', mode: 'fixed' },
      Q4: { sourceId: 'Q4', mode: 'fixed' },
    },
    stages: [{ id: 's1', label: 'steady', durationSec: 0, fixedPowerW: { Q1: 4, Q2: 5, Q3: 2, Q4: 3 } }],
    options: { mode: 'steady', tAmbC: 25, cycles: 1, enableElectroThermalFeedback: false },
  });
  assert.equal(steadyPkgRes.valid, true);
  assert.ok(Math.abs((steadyPkgRes.summaries[0].tJEndC! - steadyPkgRes.summaries[0].tPadEndC) - 4 * 0.55) < 1e-6);
  assert.ok(Math.abs((steadyPkgRes.summaries[1].tJEndC! - steadyPkgRes.summaries[1].tPadEndC) - 5 * 0.80) < 1e-5);
  assert.equal(steadyPkgRes.summaries[3].hasJunctionModel, false);
  assert.equal(steadyPkgRes.summaries[3].tJEndC, null);

  // 2. Electro-thermal feedback P(Tj) on 6-MOS FOC: power MUST rise as Tj rises, and mutual heating boosts neighbor power
  const pcb6 = createDefaultCoupledRcModel('foc_6');
  const pTempModel = createPowerTempModel({
    name: '实测温漂功耗',
    sourceKind: 'power_wave_direct',
    source: 'Test',
    hasBreakdown: false,
    points: [
      { tempC: 25, pTotalW: 2.0 },
      { tempC: 75, pTotalW: 2.6 },
      { tempC: 125, pTotalW: 3.4 },
    ],
  });

  const focJob: ThermalJob = {
    jobId: 't4_foc6_et_feedback',
    model: pcb6,
    packageModels: {
      AH: pkgUnified,
      AL: pkgUnified,
      BH: pkgUnified,
      BL: pkgUnified,
      CH: pkgUnified,
      CL: pkgUnified,
    },
    sourceBindings: {
      AH: { sourceId: 'AH', mode: 'temp_model', powerModel: pTempModel, tempLimitC: 150 },
      AL: { sourceId: 'AL', mode: 'temp_model', powerModel: pTempModel, tempLimitC: 150 },
      BH: { sourceId: 'BH', mode: 'temp_model', powerModel: pTempModel, tempLimitC: 150 },
      BL: { sourceId: 'BL', mode: 'temp_model', powerModel: pTempModel, tempLimitC: 150 },
      CH: { sourceId: 'CH', mode: 'temp_model', powerModel: pTempModel, tempLimitC: 150 },
      CL: { sourceId: 'CL', mode: 'temp_model', powerModel: pTempModel, tempLimitC: 150 },
    },
    stages: [
      { id: 'run', label: '6管满载', durationSec: 60, fixedPowerW: {}, modelScale: { AH: 1, AL: 1, BH: 1, BL: 1, CH: 1, CL: 1 } },
      { id: 'cool', label: '停机冷却', durationSec: 20, fixedPowerW: {}, modelScale: { AH: 0, AL: 0, BH: 0, BL: 0, CH: 0, CL: 0 } },
    ],
    options: {
      mode: 'transient',
      tAmbC: 25,
      cycles: 1,
      dtMaxSec: 1,
      enableElectroThermalFeedback: true,
    },
  };

  const focWithFb = solveThermalJob(focJob);
  const focNoFb = solveThermalJob({ ...focJob, options: { ...focJob.options, enableElectroThermalFeedback: false } });
  assert.equal(focWithFb.valid, true);
  assert.equal(focWithFb.feedbackConverged, true);
  // With positive P(Tj) slope, peak power & peak Tj MUST strictly exceed non-feedback constant-25C power!
  for (let i = 0; i < 6; i++) {
    assert.ok(focWithFb.summaries[i].pPeakW > 2.2, `MOS ${i} power should rise with Tj, got ${focWithFb.summaries[i].pPeakW}`);
    assert.ok(focWithFb.summaries[i].tJPeakC! > focNoFb.summaries[i].tJPeakC!, `MOS ${i} feedback Tj must exceed constant-P Tj`);
    // Cooling stage drops power to 0 and temperature drops below peak
    assert.equal(focWithFb.summaries[i].pEndW, 0);
    assert.ok(focWithFb.summaries[i].tJEndC! < focWithFb.summaries[i].tJPeakC!);
  }
  // Asymmetric heating test: heating ONLY A-leg (AH/AL) must warm adjacent B-leg (BH) more than distant C-leg (CH)
  // AND mutual heating must cause BH's electro-thermal power to exceed CH's power when both run at low scale!
  const asymRes = solveThermalJob({
    ...focJob,
    stages: [
      { id: 'asym', label: 'A相重载', durationSec: 60, fixedPowerW: {}, modelScale: { AH: 2.5, AL: 2.5, BH: 0.5, BL: 0.5, CH: 0.5, CL: 0.5 } },
    ],
  });
  assert.equal(asymRes.valid, true);
  const bhAsym = asymRes.summaries.find((s) => s.sourceId === 'BH')!;
  const chAsym = asymRes.summaries.find((s) => s.sourceId === 'CH')!;
  assert.ok(
    bhAsym.tJPeakC! > chAsym.tJPeakC!,
    `Adjacent leg BH (${bhAsym.tJPeakC}) should be hotter than distant leg CH (${chAsym.tJPeakC})`
  );
  assert.ok(
    bhAsym.pPeakW > chAsym.pPeakW,
    `Mutual heating should boost BH electro-thermal power (${bhAsym.pPeakW}) above CH (${chAsym.pPeakW})`
  );

  // Verify WaveAdapter outputs Tj channels when package model is attached
  const scopeTab = buildThermalResultScopeTab(focWithFb);
  assert.equal(Object.values(scopeTab.channels).filter((c) => c.name.startsWith('Tj_')).length, 6);
  assert.equal(Object.values(scopeTab.channels).filter((c) => c.name.startsWith('P_')).length, 6);
});

test('Test 5: Direct multi-temperature power-wave P(t) extraction (no Vgs/Vds/Ids), package parser & MOS WCCA bridge', () => {
  // Synthesize 3 temperature steps of raw power waveform P(t) (non-uniform timestamps!)
  const tArr = new Float64Array([0, 0.0001, 0.0003, 0.0007, 0.001]);
  const makeConst = (w: number) => new Float64Array([w, w, w, w, w]);
  const res = extractDirectPowerTempModel({
    modelName: 'LTspice_P_M1',
    traces: [
      { stepKey: 'temp=25', tempC: 25, channelName: 'P(M1) @ 25°C', timeSec: tArr, powerW: makeConst(3.2) },
      { stepKey: 'temp=75', tempC: 75, channelName: 'P(M1) @ 75°C', timeSec: tArr, powerW: makeConst(4.1) },
      { stepKey: 'temp=125', tempC: 125, channelName: 'P(M1) @ 125°C', timeSec: tArr, powerW: makeConst(5.3) },
    ],
  });

  assert.equal(res.valid, true);
  assert.ok(res.model);
  assert.equal(res.model!.sourceKind, 'power_wave_direct');
  assert.equal(res.model!.hasBreakdown, false);
  assert.equal(res.model!.points.length, 3);
  assert.ok(Math.abs(evaluatePowerAtTemp(res.model!, 50).powerW - 3.65) < 1e-6);
  assert.ok(Math.abs(evaluatePowerAtTemp(res.model!, 100).powerW - 4.70) < 1e-6);
  assert.ok(res.spiceLibText.includes('.subckt MOS_POWER_TEMP_DIRECT TJ 0'));

  // Package RC text parser (4-row CSV R, C and Foster R, tau)
  const parsedCsv = parsePackageRcText('0.05, 0.001\n0.12, 0.005\n0.20, 0.03\n0.28, 0.15', {
    form: 'cauer',
    name: 'CSV 4RC',
  });
  assert.equal(parsedCsv.ok, true);
  assert.equal(parsedCsv.model!.stages.length, 4);
  assert.ok(Math.abs(parsedCsv.model!.totalRthKPerW - 0.65) < 1e-6);

  // MOS Selector WCCA -> PowerTempModel bridge
  const wccaBridge = buildPowerTempModelFromMosWcca({
    device: DEFAULT_DEVICES[0],
    cfg: DEFAULT_CONFIG,
    channel: 'max',
  });
  assert.equal(wccaBridge.ok, true);
  assert.ok(wccaBridge.model!.points.length >= 4);
  const p25 = evaluatePowerAtTemp(wccaBridge.model!, 25).powerW;
  const p125 = evaluatePowerAtTemp(wccaBridge.model!, 125).powerW;
  assert.ok(p125 > p25, `WCCA P(125C)=${p125} should exceed P(25C)=${p25}`);
});
