import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  buildOperatingPointSnapshotFromDyno,
  buildPowerTempModelFromMosWcca,
  createDefaultCoupledRcModel,
  createPackageRcModel,
  createPowerTempModel,
  createReference4MosMatrixModel,
  DEFAULT_PACKAGE_RC_PRESETS,
  extractMissionStageFromScopeChannels,
  lookupAllowablePowerScale,
  lookupAllowablePulseDuration,
  parseThermalProject,
  previewDynoOperatingPointForMosConfig,
  reconcileMeasuredLossWithWcca,
  runCandidateThermalComparison,
  serializeThermalProject,
  solveThermalJob,
  thermalSimHub,
  type ThermalJob,
} from '../../../integration';
import { DEFAULT_CONFIG, DEFAULT_DEVICES } from '../../mosSelector/presets';
import { evaluateDevice } from '../../mosSelector/wccaEngine';
import { parseImportedMosJson } from '../../mosSelector/jsonImport';

describe('Phase 2: Cross-Workspace Operating Point Bridge (DynoLab -> MOS Selector)', () => {
  it('WAVE-Design-v1.1 Test 4: Id=0, Iq=100A rotating sinusoidal converts strictly to I_phase_RMS = 70.71A (never 100A)', () => {
    const snap = buildOperatingPointSnapshotFromDyno({
      vBusV: 13.5,
      idPeakA: 0,
      iqPeakA: 100,
      isStall: false,
      rpm: 3000,
      feHz: 200,
      modulationMode: 'SVPWM',
      modDepthM: 0.82,
      phiCmdDeg: 18,
      fswKhz: 20,
      tDeadNs: 450,
      tAmbC: 45,
    });

    assert.equal(snap.isStall, false);
    assert.ok(Math.abs(snap.iPhasePeakA - 100) < 1e-4);
    assert.ok(Math.abs(snap.iPhaseRmsA - 100 / Math.SQRT2) < 1e-3, `Expected 70.7107A, got ${snap.iPhaseRmsA}`);
    assert.equal(snap.warnings.length, 0);
  });

  it('handles nonzero Id & Iq peak vector magnitude / sqrt(2) accurately', () => {
    const snap = buildOperatingPointSnapshotFromDyno({
      vBusV: 48,
      idPeakA: -30,
      iqPeakA: 40,
      isStall: false,
      rpm: 4500,
      feHz: 300,
      modulationMode: 'DPWM1',
      modDepthM: 0.95,
      phiCmdDeg: 25,
      fswKhz: 25,
      tDeadNs: 350,
      tAmbC: 60,
    });
    assert.ok(Math.abs(snap.iPhasePeakA - 50) < 1e-4);
    assert.ok(Math.abs(snap.iPhaseRmsA - 50 / Math.SQRT2) < 1e-3);
  });

  it('handles locked-rotor stall with worst-phase DC current and non-mutating MOS config preview', () => {
    const snap = buildOperatingPointSnapshotFromDyno({
      vBusV: 12.0,
      idPeakA: 0,
      iqPeakA: 80,
      isStall: true,
      rpm: 0,
      feHz: 0,
      modulationMode: 'SVPWM',
      modDepthM: 0.12,
      phiCmdDeg: 0,
      fswKhz: 20,
      tDeadNs: 500,
      tAmbC: 25,
    });

    assert.equal(snap.isStall, true);
    assert.ok(Math.abs(snap.iPhaseRmsA - 80) < 1e-4);
    assert.ok(snap.stallPhaseCurrentsA);
    assert.equal(snap.stallPhaseCurrentsA.ia, 80);
    assert.equal(snap.stallPhaseCurrentsA.ib, -40);
    assert.ok(snap.warnings.some((w) => w.includes('堵转')));

    const origCfg = structuredClone(DEFAULT_CONFIG);
    const origIloadTyp = origCfg.iload.typ;
    const preview = previewDynoOperatingPointForMosConfig(snap, origCfg);

    // Must never mutate original config
    assert.equal(origCfg.iload.typ, origIloadTyp);
    assert.equal(preview.nextCfg.topology, 'HALF_BRIDGE_SYNC');
    assert.ok(Math.abs(preview.nextCfg.iload.typ - 80) < 1e-3);
    assert.ok(preview.diffRows.length >= 4);
    assert.ok(preview.warnings.length >= 2);
  });

  it('detects stale operating point when DynoLab parameters change', () => {
    const s1 = buildOperatingPointSnapshotFromDyno({
      vBusV: 12,
      iqPeakA: 50,
      isStall: false,
      rpm: 2000,
      feHz: 133,
      modDepthM: 0.5,
      phiCmdDeg: 10,
      fswKhz: 20,
      tDeadNs: 500,
      tAmbC: 25,
    });
    const s2 = buildOperatingPointSnapshotFromDyno({
      vBusV: 12,
      iqPeakA: 65,
      isStall: false,
      rpm: 2000,
      feHz: 133,
      modDepthM: 0.5,
      phiCmdDeg: 10,
      fswKhz: 20,
      tDeadNs: 500,
      tAmbC: 25,
    });
    assert.notEqual(s1.fingerprint, s2.fingerprint);
  });
});

describe('Phase 2: Loss Reconciliation against MOS Selector WCCA Envelope', () => {
  it('classifies measured loss inside [Min, Max], above Max, and below Min with Qrr guard', () => {
    const dev = DEFAULT_DEVICES[0];
    const cfg = structuredClone(DEFAULT_CONFIG);
    const wcca = evaluateDevice(dev, cfg);
    assert.ok(wcca.min && wcca.typ && wcca.max);

    // 1. Inside envelope
    const inBand = reconcileMeasuredLossWithWcca(
      {
        id: 'm1',
        schemaVersion: '1.1.0',
        revision: 1,
        createdAtIso: new Date().toISOString(),
        source: 'Tab4_LossBreakdown',
        label: '实测标准点',
        sourceKind: 'loss_breakdown',
        pTotalW: wcca.typ.pPwmTotal,
        pCondW: wcca.typ.parts.pCond,
        pSwTotalW: wcca.typ.parts.pSw + wcca.typ.parts.pRr + wcca.typ.parts.pOss,
        pFreewheelW: wcca.typ.parts.pDead,
        vdsPeakV: dev.meta.vds_max_V * 0.65,
        eonIncludesQrr: true, eonIncludesEoss: true,
      },
      dev,
      cfg,
    );
    assert.equal(inBand.valid, true);
    assert.equal(inBand.overallStatus, 'within_envelope');
    assert.equal(inBand.vdsPeakOverDerating, false);
    assert.ok(inBand.qrrDoubleCountGuardNote.includes('不重复叠加 Qrr'));
    const swRow = inBand.rows.find((r) => r.key === 'pSw');
    assert.ok(swRow && Math.abs((swRow.diffVsTypPct ?? 99) - 0) < 0.05);

    // 2. Above Max + Vds over derating
    const above = reconcileMeasuredLossWithWcca(
      {
        id: 'm2',
        schemaVersion: '1.1.0',
        revision: 1,
        createdAtIso: new Date().toISOString(),
        source: 'Tab4_DirectPowerWave',
        label: '实测超限点',
        sourceKind: 'power_wave_direct',
        pTotalW: wcca.max.pPwmTotal * 1.4,
        vdsPeakV: dev.meta.vds_max_V * 0.92,
      },
      dev,
      cfg,
    );
    assert.equal(above.overallStatus, 'above_max');
    assert.equal(above.vdsPeakOverDerating, true);
    assert.ok(above.warnings.length >= 2);

    // 3. Below Min
    const below = reconcileMeasuredLossWithWcca(
      {
        id: 'm3',
        schemaVersion: '1.1.0',
        revision: 1,
        createdAtIso: new Date().toISOString(),
        source: 'Tab4_DirectPowerWave',
        label: '实测偏低点',
        sourceKind: 'power_wave_direct',
        pTotalW: wcca.min.pPwmTotal * 0.5,
      },
      dev,
      cfg,
    );
    assert.equal(below.overallStatus, 'below_min');
  });
});

describe('Phase 2: Oscilloscope Power-Window Extraction (Joule Conservation)', () => {
  it('integrates per-MOS power channels over [X1, X2] conserving exact Joules', () => {
    const N = 1001;
    const t = new Float64Array(N);
    const pQ1 = new Float32Array(N);
    const pQ2 = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      t[i] = i * 0.01; // 0 .. 10s
      // Linear ramp on Q1 from 0 to 20W -> over [2, 6]s, average is 8W, energy is 32J
      pQ1[i] = 2 * t[i];
      // Constant 5W on Q2 -> over [2, 6]s, average is 5W, energy is 20J
      pQ2[i] = 5;
    }

    const res = extractMissionStageFromScopeChannels({
      channels: [
        { name: 'P_Q1', unit: 'W', t, v: pQ1 },
        { name: 'P_Q2', unit: 'W', t, v: pQ2 },
        { name: 'P_Q3', unit: 'W', t, v: new Float32Array(N) },
        { name: 'P_Q4', unit: 'W', t, v: new Float32Array(N) },
      ],
      windowStartSec: 2,
      windowEndSec: 6,
      sourceIds: ['Q1', 'Q2', 'Q3', 'Q4'],
    });

    assert.equal(res.valid, true);
    assert.ok(res.stage);
    assert.ok(Math.abs(res.durationSec - 4) < 1e-6);
    assert.ok(Math.abs((res.perSourceAvgPowerW.Q1 ?? 0) - 8) < 1e-3);
    assert.ok(Math.abs((res.perSourceEnergyJ.Q1 ?? 0) - 32) < 1e-2);
    assert.ok(Math.abs((res.perSourceAvgPowerW.Q2 ?? 0) - 5) < 1e-3);
    assert.ok(Math.abs((res.perSourceEnergyJ.Q2 ?? 0) - 20) < 1e-2);
    assert.ok(Math.abs(res.totalEnergyJ - 52) < 2e-2);
  });

  it('broadcasts single power channel cleanly when per-MOS channels are absent', () => {
    const t = new Float64Array([0, 1, 2, 3, 4]);
    const p = new Float32Array([10, 10, 10, 10, 10]);
    const res = extractMissionStageFromScopeChannels({
      allocation: 'replicate',
      channels: [{ name: 'P_mos', unit: 'W', t, v: p }],
      windowStartSec: 1,
      windowEndSec: 3,
      sourceIds: ['AH', 'AL', 'BH', 'BL', 'CH', 'CL'],
    });
    assert.equal(res.valid, true);
    assert.equal(res.matchedChannels.length, 6);
    assert.ok(Math.abs((res.stage?.fixedPowerW.AH ?? 0) - 10) < 1e-6);
    assert.ok(Math.abs(res.totalEnergyJ - 120) < 1e-4);
  });
});

describe('Phase 2: Identical-PCB Multi-Candidate Thermal Comparison', () => {
  it('ranks lower-loss MOSFET ahead of higher-loss MOSFET on identical 6-MOS PCB + 4-stage RC', () => {
    const pcb = createDefaultCoupledRcModel('foc_6');
    const pkg = DEFAULT_PACKAGE_RC_PRESETS[0];
    const baseJob: ThermalJob = {
      jobId: 'cmp_base',
      model: pcb,
      packageModels: Object.fromEntries(pcb.sourceIds.map((id) => [id, pkg])),
      sourceBindings: Object.fromEntries(
        pcb.sourceIds.map((id) => [
          id,
          { sourceId: id, mode: 'fixed', tempLimitC: 150 },
        ]),
      ),
      stages: [
        {
          id: 's1',
          label: '持续加热',
          durationSec: 20,
          fixedPowerW: { AH: 5, AL: 5, BH: 5, BL: 5, CH: 5, CL: 5 },
          modelScale: { AH: 1, AL: 1, BH: 1, BL: 1, CH: 1, CL: 1 },
        },
      ],
      options: {
        mode: 'transient',
        tAmbC: 25,
        cycles: 1,
        enableElectroThermalFeedback: true,
      },
    };

    const coolMos = createPowerTempModel({
      name: 'LowRds_MOS',
      sourceKind: 'mos_selector_wcca',
      source: 'test',
      hasBreakdown: true,
      tempDomain: 'junction',
      devicePartNumber: 'LOW_RDS_40V',
      points: [
        { tempC: 25, pTotalW: 3.0 },
        { tempC: 125, pTotalW: 4.2 },
      ],
    });
    const hotMos = createPowerTempModel({
      name: 'HighRds_MOS',
      sourceKind: 'mos_selector_wcca',
      source: 'test',
      hasBreakdown: true,
      tempDomain: 'junction',
      devicePartNumber: 'HIGH_RDS_40V',
      points: [
        { tempC: 25, pTotalW: 6.5 },
        { tempC: 125, pTotalW: 9.8 },
      ],
    });

    const cmp = runCandidateThermalComparison(baseJob, [
      { id: 'c_hot', label: 'HighRds', devicePartNumber: 'HIGH_RDS_40V', powerModel: hotMos },
      { id: 'c_cool', label: 'LowRds', devicePartNumber: 'LOW_RDS_40V', powerModel: coolMos },
    ]);

    assert.equal(cmp.valid, true);
    assert.equal(cmp.rows.length, 2);
    assert.equal(cmp.bestCandidateId, 'c_cool');
    assert.equal(cmp.rows[0].candidateId, 'c_cool');
    assert.equal(cmp.rows[1].candidateId, 'c_hot');
    assert.ok((cmp.rows[0].tJPeakC ?? 0) < (cmp.rows[1].tJPeakC ?? 0));
    assert.ok((cmp.rows[0].minMarginC ?? -999) > (cmp.rows[1].minMarginC ?? -999));
    // Electro-thermal positive drift verified
    assert.ok(cmp.rows[0].pPeakTotalW > cmp.rows[0].pStartTotalW);
    assert.ok(cmp.rows[1].pPeakTotalW > cmp.rows[1].pStartTotalW);

    // Also verify real WCCA devices batch build & compare
    const realModels = DEFAULT_DEVICES.slice(0, 3)
      .map((d) => buildPowerTempModelFromMosWcca({ device: d, cfg: DEFAULT_CONFIG, channel: 'max' }))
      .filter((r) => r.ok && r.model)
      .map((r) => ({ id: r.model!.id, label: r.model!.name, devicePartNumber: r.model!.devicePartNumber, powerModel: r.model! }));
    assert.ok(realModels.length >= 2);
    const mismatched = runCandidateThermalComparison(baseJob, realModels);
    assert.equal(mismatched.bestCandidateId, null);
    assert.ok(mismatched.rows.every(r=>r.error?.includes('封装不匹配')));
    const tdson = DEFAULT_PACKAGE_RC_PRESETS.find(p=>p.packageName==='TDSON-8')!;
    const realCmp = runCandidateThermalComparison({
      ...baseJob,packageModels:Object.fromEntries(pcb.sourceIds.map(id=>[id,tdson])),
    }, realModels);
    assert.equal(realCmp.valid, true);
    assert.ok(realCmp.rows.some(r=>r.error?.includes('封装不匹配')));
    assert.ok(realCmp.rows.some(r=>r.valid && r.tJPeakC!==null));
    assert.equal(realCmp.rows.length, realModels.length);
  });
});

describe('Phase 2: Allowable Power & Allowable Duration Reverse Lookup', () => {
  it('binary-searches max allowable power scale so hotspot lands within ±0.2°C of T_limit', () => {
    const pcb = createDefaultCoupledRcModel('full_bridge_4');
    const pkg = createPackageRcModel({
      name: '4stage_test',
      form: 'cauer',
      stages: [
        { r: 0.25, c: 0.005 },
        { r: 0.45, c: 0.02 },
        { r: 0.55, c: 0.08 },
        { r: 0.75, c: 0.25 },
      ],
    });
    const job: ThermalJob = {
      jobId: 'allow_test',
      model: pcb,
      packageModels: { Q1: pkg, Q2: pkg, Q3: pkg, Q4: pkg },
      sourceBindings: {
        Q1: { sourceId: 'Q1', mode: 'fixed', tempLimitC: 150 },
        Q2: { sourceId: 'Q2', mode: 'fixed', tempLimitC: 150 },
        Q3: { sourceId: 'Q3', mode: 'fixed', tempLimitC: 150 },
        Q4: { sourceId: 'Q4', mode: 'fixed', tempLimitC: 150 },
      },
      stages: [
        {
          id: 'st1',
          label: '稳态负载',
          durationSec: 15,
          fixedPowerW: { Q1: 8, Q2: 8, Q3: 8, Q4: 8 },
        },
      ],
      options: {
        mode: 'transient',
        tAmbC: 25,
        cycles: 1,
        enableElectroThermalFeedback: false,
      },
    };

    const res = lookupAllowablePowerScale(job, 120);
    assert.equal(res.valid, true);
    assert.equal(res.metric, 'junction');
    assert.ok(res.scaleFactor > 0);
    assert.ok(Math.abs(res.achievedPeakTempC - 120) <= 0.2, `Achieved ${res.achievedPeakTempC}°C vs 120°C`);
  });

  it('binary-searches max allowable pulse duration t_max accurately and rejects steady-only matrix', () => {
    const pcb = createDefaultCoupledRcModel('full_bridge_4');
    const job: ThermalJob = {
      jobId: 'dur_test',
      model: pcb,
      sourceBindings: {
        Q1: { sourceId: 'Q1', mode: 'fixed', tempLimitC: 150 },
        Q2: { sourceId: 'Q2', mode: 'fixed', tempLimitC: 150 },
        Q3: { sourceId: 'Q3', mode: 'fixed', tempLimitC: 150 },
        Q4: { sourceId: 'Q4', mode: 'fixed', tempLimitC: 150 },
      },
      stages: [
        {
          id: 'st_heavy',
          label: '过载脉冲',
          durationSec: 5,
          fixedPowerW: { Q1: 20, Q2: 20, Q3: 20, Q4: 20 },
        },
      ],
      options: {
        mode: 'transient',
        tAmbC: 25,
        cycles: 1,
        enableElectroThermalFeedback: false,
      },
    };

    const durRes = lookupAllowablePulseDuration(job, 90, { maxDurationSec: 100 });
    assert.equal(durRes.valid, true);
    assert.equal(durRes.neverReachesLimit, false);
    assert.ok(durRes.maxDurationSec > 0.05 && durRes.maxDurationSec < 100);
    assert.ok(Math.abs(durRes.achievedPeakTempC - 90) <= 0.25, `Achieved ${durRes.achievedPeakTempC}°C vs 90°C`);

    // Steady matrix must cleanly report unsupported
    const steadyJob: ThermalJob = {
      ...job,
      model: createReference4MosMatrixModel('steady_matrix'),
      options: { ...job.options, mode: 'steady' },
    };
    const steadyDur = lookupAllowablePulseDuration(steadyJob, 90);
    assert.equal(steadyDur.valid, false);
  });
});

describe('Phase 2: Portable Project JSON Round-Trip & Schema Guard (WAVE-Design-v1.1 Test 5)', () => {
  it('round-trips a full thermal project identically and rejects incompatible schemaVersion', () => {
    const pcb = createDefaultCoupledRcModel('full_bridge_4');
    const pkg = DEFAULT_PACKAGE_RC_PRESETS[0];
    const origJob: ThermalJob = {
      jobId: 'proj_orig',
      model: pcb,
      packageModels: { Q1: pkg, Q2: pkg, Q3: pkg, Q4: pkg },
      sourceBindings: {
        Q1: { sourceId: 'Q1', mode: 'fixed', tempLimitC: 150 },
        Q2: { sourceId: 'Q2', mode: 'fixed', tempLimitC: 150 },
        Q3: { sourceId: 'Q3', mode: 'fixed', tempLimitC: 150 },
        Q4: { sourceId: 'Q4', mode: 'fixed', tempLimitC: 150 },
      },
      stages: [
        { id: 's1', label: '加热', durationSec: 5, fixedPowerW: { Q1: 10, Q2: 8, Q3: 6, Q4: 6 } },
        { id: 's2', label: '冷却', durationSec: 5, fixedPowerW: { Q1: 0, Q2: 0, Q3: 0, Q4: 0 } },
      ],
      options: { mode: 'transient', tAmbC: 30, cycles: 1, enableElectroThermalFeedback: false },
    };

    const json = serializeThermalProject({
      name: 'RoundTripTest',
      model: origJob.model,
      packageModels: origJob.packageModels ?? {},
      sourceBindings: origJob.sourceBindings,
      stages: origJob.stages,
      options: origJob.options,
    });
    const parsed = parseThermalProject(json);
    assert.equal(parsed.ok, true);
    assert.ok(parsed.project);

    const r1 = solveThermalJob(origJob);
    const r2 = solveThermalJob({
      jobId: 'proj_reloaded',
      model: parsed.project.model,
      packageModels: parsed.project.packageModels,
      sourceBindings: parsed.project.sourceBindings,
      stages: parsed.project.stages,
      options: parsed.project.options,
    });
    assert.ok(Math.abs(r1.hotspotTempC - r2.hotspotTempC) < 1e-9);

    // Reject incompatible schema major version
    const futureJson = JSON.stringify({ ...JSON.parse(json), schemaVersion: '9.0.0' });
    const badMajor = parseThermalProject(futureJson);
    assert.equal(badMajor.ok, false);
    assert.ok(badMajor.errors[0].includes('9.0.0'));

    // Reject missing schemaVersion
    const noVerObj = JSON.parse(json);
    delete noVerObj.schemaVersion;
    const missingVer = parseThermalProject(JSON.stringify(noVerObj));
    assert.equal(missingVer.ok, false);
  });
});

describe('MOS Selector Multi-Element JSON Import (Concatenated / Multi-Fence / Arrays / Containers)', () => {
  const devA = structuredClone(DEFAULT_DEVICES[0]);
  const devB = structuredClone(DEFAULT_DEVICES[1]);
  const devC = structuredClone(DEFAULT_DEVICES[2]);

  it('parses standard JSON array of multiple MOSFETs', () => {
    const res = parseImportedMosJson(JSON.stringify([devA, devB, devC]));
    assert.equal(res.error, null);
    assert.equal(res.devices.length, 3);
    assert.deepEqual(
      res.devices.map((d) => d.meta.part_number),
      [devA.meta.part_number, devB.meta.part_number, devC.meta.part_number],
    );
  });

  it('parses back-to-back concatenated JSON objects (no outer array)', () => {
    const pasted = `${JSON.stringify(devA, null, 2)}\n\n${JSON.stringify(devB, null, 2)}`;
    const res = parseImportedMosJson(pasted);
    assert.equal(res.error, null);
    assert.equal(res.devices.length, 2);
    assert.deepEqual(
      res.devices.map((d) => d.meta.part_number),
      [devA.meta.part_number, devB.meta.part_number],
    );
  });

  it('parses comma-separated JSON objects without outer array brackets', () => {
    const pasted = `${JSON.stringify(devA)},\n${JSON.stringify(devB)},\n${JSON.stringify(devC)}`;
    const res = parseImportedMosJson(pasted);
    assert.equal(res.error, null);
    assert.equal(res.devices.length, 3);
  });

  it('parses multiple Markdown ```json code blocks mixed with AI prose and trailing commas', () => {
    const devAWithTrailing = JSON.stringify(devA, null, 2).replace(/"aec_q101": true/, '"aec_q101": true,');
    const pasted = [
      '以下是从 3 份 PDF 规格书中提取的 MOSFET 参数：',
      '### 器件 1',
      '```json',
      devAWithTrailing,
      '```',
      '### 器件 2（备注：包含 {测试条件} 说明）',
      '```json',
      JSON.stringify(devB, null, 2),
      '```',
      '最后是第 3 颗：',
      '```',
      JSON.stringify(devC, null, 2),
      '```',
    ].join('\n');
    const res = parseImportedMosJson(pasted);
    assert.equal(res.error, null);
    assert.equal(res.devices.length, 3);
    assert.deepEqual(
      res.devices.map((d) => d.meta.part_number),
      [devA.meta.part_number, devB.meta.part_number, devC.meta.part_number],
    );
  });

  it('unwraps wrapped container objects ({ devices: [...] } / project backups / keyed maps)', () => {
    const wrapped = JSON.stringify({
      schema_version: '2.0.0',
      project_name: 'BatchBackup',
      devices: [devA, devB],
    });
    const res1 = parseImportedMosJson(wrapped);
    assert.equal(res1.error, null);
    assert.equal(res1.devices.length, 2);

    const keyedMap = JSON.stringify({
      [devA.meta.part_number]: devA,
      [devC.meta.part_number]: devC,
    });
    const res2 = parseImportedMosJson(keyedMap);
    assert.equal(res2.error, null);
    assert.equal(res2.devices.length, 2);
  });

  it('deduplicates repeated part_number in the same paste with warning', () => {
    const dupA = structuredClone(devA);
    dupA.meta.vds_max_V = 60;
    const pasted = `${JSON.stringify(devA)}\n${JSON.stringify(dupA)}`;
    const res = parseImportedMosJson(pasted);
    assert.equal(res.error, null);
    assert.equal(res.devices.length, 1);
    assert.equal(res.devices[0].meta.vds_max_V, 60);
    assert.ok(res.warnings.some((w) => w.includes('重复型号')));
  });
});

describe('Architecture Isolation & Hub Integrity (Zero-DOM Core)', () => {
  it('thermalSimulation/core/ contains ZERO DOM, React, or localStorage dependencies', () => {
    const coreDir = path.resolve(process.cwd(), 'src/modules/thermalSimulation/core');
    const files = fs.readdirSync(coreDir,{recursive:true,encoding:'utf8'}).filter(f=>f.endsWith('.ts'));
    assert.ok(files.length >= 9, `Expected >= 9 pure core files, found ${files.length}`);

    const forbidden = [
      /\bdocument\./,
      /\bwindow\./,
      /\blocalStorage\b/,
      /from\s+['"]react['"]/,
      /from\s+['"]react-dom/,
      /from\s+['"][^'"]*(?:integration|mosSelector|focDyno|types\/models)/,
    ];
    for (const file of files) {
      const rawContent = fs.readFileSync(path.join(coreDir, file), 'utf-8');
      const codeOnly = rawContent
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      for (const rx of forbidden) {
        assert.equal(
          rx.test(codeOnly),
          false,
          `Core file ${file} violated zero-DOM isolation matching ${rx}`,
        );
      }
    }
  });

  it('thermalSimHub manages immutable snapshots for Phase 1 & Phase 2 flows', () => {
    thermalSimHub.clearForTests();
    const rev0 = thermalSimHub.getSnapshot().revision;

    const op = buildOperatingPointSnapshotFromDyno({
      vBusV: 12,
      iqPeakA: 100,
      isStall: false,
      rpm: 3000,
      feHz: 200,
      modDepthM: 0.7,
      phiCmdDeg: 12,
      fswKhz: 20,
      tDeadNs: 500,
      tAmbC: 25,
    });
    thermalSimHub.pushDynoOperatingPoint(op);
    assert.equal(thermalSimHub.getSnapshot().latestDynoOperatingPoint?.fingerprint, op.fingerprint);
    assert.ok(thermalSimHub.getSnapshot().revision > rev0);

    thermalSimHub.pushMeasuredLoss({
      id: 'ml_1',
      schemaVersion: '1.1.0',
      revision: 1,
      createdAtIso: new Date().toISOString(),
      source: 'test',
      label: 'test_loss',
      sourceKind: 'power_wave_direct',
      pTotalW: 4.5,
    });
    assert.equal(thermalSimHub.getSnapshot().latestMeasuredLoss?.pTotalW, 4.5);
    thermalSimHub.clearForTests();
  });
});
