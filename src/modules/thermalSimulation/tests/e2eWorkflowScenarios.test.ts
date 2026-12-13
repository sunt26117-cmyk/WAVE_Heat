/**
 * Realistic End-to-End Engineering Verification Suite
 *
 * Exercises realistic automotive power-electronics examples across ALL newly built
 * modules and cross-workspace integrations:
 * 1. Messy multi-element MOSFET JSON import (JSONC comments, arbitrary wrapper keys,
 *    partial devices, mixed arrays, case-insensitive dedup) -> WCCA evaluation
 * 2. Full 48V 6-MOS FOC closed loop: DynoLab -> MOS Selector (RMS bridge) ->
 *    Same-PCB 6-MOS multi-candidate thermal comparison with 4-stage Foster->Cauer RC
 * 3. Direct multi-temperature power waveforms (no Vgs/Vds/Ids) -> 4-MOS H-Bridge
 *    per-MOS custom 4-stage RC + Pad/Junction energy & Rth physics + scope tab export
 * 4. Compact oscilloscope power channel [X1, X2] extraction (PQ1..PQ4) + WCCA
 *    reconciliation with Qrr guard + allowable power (>1x) & duration (0W lead stage)
 *    reverse lookup + thermal runaway guard + Project JSON round-trip
 * 5. Top-level workspace layout & switcher contract verification
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  THERMAL_CONTRACTS_SCHEMA_VERSION,
  type ThermalJob,
  type ThermalPowerStage,
} from '../../../contracts/thermalContracts';
import {
  buildOperatingPointSnapshotFromDyno,
  buildPowerTempModelFromMosWcca,
  buildThermalResultScopeTab,
  createDefaultCoupledRcModel,
  DEFAULT_PACKAGE_RC_PRESETS,
  evaluatePowerAtTemp,
  extractDirectPowerTempModel,
  extractMissionStageFromScopeChannels,
  generateDirectPowerTempSpiceLib,
  lookupAllowablePowerScale,
  lookupAllowablePulseDuration,
  parsePackageRcText,
  parseThermalProject,
  previewDynoOperatingPointForMosConfig,
  reconcileMeasuredLossWithWcca,
  runCandidateThermalComparison,
  serializeThermalProject,
  solveThermalJob,
  thermalSimHub,
} from '../../../integration';
import { parseImportedMosJson } from '../../mosSelector/jsonImport';
import { DEFAULT_CONFIG } from '../../mosSelector/presets';
import { evaluateDevice } from '../../mosSelector/wccaEngine';

function makeRealisticMosJson(spec: {
  part: string;
  vdsMax: number;
  rdsTyp10V: number;
  rdsMax10V: number;
  qgTyp: number;
  qgdTyp: number;
  qrrTyp: number;
}) {
  return {
    schema_version: '2.0.0',
    meta: {
      part_number: spec.part,
      manufacturer: 'Infineon',
      package: 'TOLL',
      channel_type: 'N-Channel',
      vds_max_V: spec.vdsMax,
      id_max_25C_A: 240,
      aec_q101: true,
    },
    static_params: {
      rds_on_table: [
        { vgs_V: 10, id_test_A: 100, tj_test_C: 25, min_mOhm: spec.rdsTyp10V * 0.85, typ_mOhm: spec.rdsTyp10V, max_mOhm: spec.rdsMax10V },
        { vgs_V: 4.5, id_test_A: 50, tj_test_C: 25, min_mOhm: null, typ_mOhm: spec.rdsTyp10V * 1.4, max_mOhm: spec.rdsMax10V * 1.45 },
      ],
      rds_temp_curve: [
        { tj_C: 25, k_norm: 1.0 },
        { tj_C: 85, k_norm: 1.28 },
        { tj_C: 125, k_norm: 1.50 },
        { tj_C: 150, k_norm: 1.66 },
        { tj_C: 175, k_norm: 1.85 },
      ],
      vgs_th_V: { min: 1.4, typ: 1.8, max: 2.3 },
      vgs_th_temp_coeff_mV_C: -4.5,
      vgs_plateau_V: { min: 2.6, typ: 3.1, max: 3.6 },
      rg_int_Ohm: { min: 0.9, typ: 1.3, max: 1.9 },
    },
    dynamic_params: {
      test_cond: { vds_V: spec.vdsMax * 0.5, id_A: 100, vgs_V: 10 },
      qg_total_nC: { min: spec.qgTyp * 0.8, typ: spec.qgTyp, max: spec.qgTyp * 1.3 },
      qgs_nC: { min: null, typ: spec.qgTyp * 0.25, max: null },
      qgs2_nC: { min: null, typ: spec.qgTyp * 0.12, max: null },
      qgd_nC: { min: spec.qgdTyp * 0.75, typ: spec.qgdTyp, max: spec.qgdTyp * 1.35 },
      qoss_nC: { min: null, typ: 48, max: null },
      ciss_pF: { min: null, typ: 4800, max: 6200 },
      coss_pF: { min: null, typ: 1100, max: 1500 },
      crss_pF: { min: null, typ: 95, max: 145 },
      td_on_ns: { min: null, typ: 14, max: 24 },
      td_off_ns: { min: null, typ: 36, max: 58 },
    },
    body_diode: {
      test_cond: { if_A: 100, didt_A_us: 100, vr_V: spec.vdsMax * 0.5 },
      vsd_V: { min: 0.72, typ: 0.86, max: 1.08 },
      vsd_temp_coeff_mV_C: -1.8,
      trr_ns: { min: null, typ: 42, max: 65 },
      qrr_nC: { min: null, typ: spec.qrrTyp, max: spec.qrrTyp * 1.35 },
    },
  };
}

describe('E2E Scenario 1: Messy Multi-Element MOSFET JSON Import -> WCCA Ranking', () => {
  it('imports JSONC comments, arbitrary wrapper keys, partial devices, mixed arrays, and dedups case-insensitively', () => {
    const mLow = makeRealisticMosJson({ part: 'BSC010N04LS', vdsMax: 40, rdsTyp10V: 1.0, rdsMax10V: 1.25, qgTyp: 62, qgdTyp: 12, qrrTyp: 45 });
    const mMid = makeRealisticMosJson({ part: 'IAUC120N04S6N014', vdsMax: 40, rdsTyp10V: 1.4, rdsMax10V: 1.75, qgTyp: 56, qgdTyp: 11, qrrTyp: 40 });
    const mHigh = makeRealisticMosJson({ part: 'NTMFS5C430N', vdsMax: 40, rdsTyp10V: 2.5, rdsMax10V: 3.1, qgTyp: 48, qgdTyp: 10, qrrTyp: 38 });

    // Messy realistic paste: prose + JSONC comments + trailing commas + arbitrary wrapper key + partial device + case duplicate
    const messyPaste = `
以下是 AI 提取的 40V 车规级 MOSFET 候选列表（含备注）：
\`\`\`jsonc
{
  // 自定义外层键名 + 注释
  "my_40v_candidates": [
    ${JSON.stringify(mLow, null, 2).replace('"aec_q101": true', '"aec_q101": true, /* trailing comma */')},
    { "note": "这是一个非器件摘要对象，应当被自动忽略" },
    ${JSON.stringify(mMid, null, 2)},
  ]
}
\`\`\`

另外一颗高阻备选管以及一份小写重复更新：
\`\`\`json
${JSON.stringify(mHigh, null, 2)}
\`\`\`
{
  // 小写型号重复，但 Rds(on) 稍微修正为 0.95 mOhm
  "part_number": "bsc010n04ls",
  "meta": { "part_number": "bsc010n04ls", "vds_max_V": 40 },
  "static_params": ${JSON.stringify({ ...mLow.static_params, rds_on_table: [{ ...mLow.static_params.rds_on_table[0], typ_mOhm: 0.95, max_mOhm: 1.18 }] })},
  "dynamic_params": ${JSON.stringify(mLow.dynamic_params)},
  "body_diode": ${JSON.stringify(mLow.body_diode)}
}
{
  // 缺失 dynamic_params 的不完整器件也应可识别入库并提示缺失项
  "part_number": "PARTIAL_TEST_40V",
  "static_params": {
    "rds_on_table": [{ "vgs_V": 10, "typ_mOhm": 3.2, "max_mOhm": 4.0 }]
  }
}
`;

    const res = parseImportedMosJson(messyPaste);
    assert.equal(res.error, null, `Unexpected parse error: ${res.error}`);
    assert.equal(res.devices.length, 4, 'Should parse 3 full MOSFETs (deduped) + 1 partial MOSFET');

    const names = res.devices.map((d) => d.meta.part_number.toLowerCase());
    assert.deepEqual(names, ['bsc010n04ls', 'iauc120n04s6n014', 'ntmfs5c430n', 'partial_test_40v']);
    // Dedup override applied: later definition (0.95 mOhm) wins
    assert.equal(res.devices[0].static_params.rds_on_table[0].typ_mOhm, 0.95);
    assert.ok(res.warnings.some((w) => w.includes('重复型号')), 'Should warn on duplicate override');
    assert.ok(res.warnings.some((w) => w.includes('PARTIAL_TEST_40V')), 'Should warn on missing fields for partial device');

    // Run WCCA on the 3 complete imported MOSFETs and verify monotonic loss ranking
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.vbus = { ...cfg.vbus, min: 10, typ: 14, max: 16 };
    cfg.iload = { ...cfg.iload, min: 55, typ: 65, max: 75 };
    const w0 = evaluateDevice(res.devices[0], cfg);
    const w1 = evaluateDevice(res.devices[1], cfg);
    const w2 = evaluateDevice(res.devices[2], cfg);
    assert.ok(w0.max && w1.max && w2.max);
    assert.ok(w0.max.pPwmTotal < w1.max.pPwmTotal && w1.max.pPwmTotal < w2.max.pPwmTotal,
      `Expected monotonic WCCA Max loss: ${w0.max.pPwmTotal.toFixed(2)} < ${w1.max.pPwmTotal.toFixed(2)} < ${w2.max.pPwmTotal.toFixed(2)}`);
  });
});

describe('E2E Scenario 2: 48V 6-MOS FOC DynoLab -> MOS Selector -> Batch Same-PCB Thermal Comparison', () => {
  it('propagates exact RMS current, parses datasheet 4-stage Foster RC with units, and ranks 3 MOSFETs on identical 6-MOS PCB', () => {
    // 1. DynoLab operating point: 48V, Id=0, Iq=110A peak -> I_phase_RMS = 110 / sqrt(2) = 77.7817 A
    const dynoSnap = buildOperatingPointSnapshotFromDyno({
      vBusV: 48,
      idPeakA: 0,
      iqPeakA: 110,
      isStall: false,
      rpm: 2000,
      feHz: 166.7,
      modulationMode: 'SVPWM',
      modDepthM: 0.72,
      phiCmdDeg: 18,
      fswKhz: 20,
      tDeadNs: 450,
      tAmbC: 45,
      torqueNm: 12.4,
      mechanicalPowerW: 2597,
    });
    assert.ok(Math.abs(dynoSnap.iPhaseRmsA - 110 / Math.SQRT2) < 1e-4);

    // 2. Preview non-mutating handoff into MOS Selector config
    const baseCfg = structuredClone(DEFAULT_CONFIG);
    const baseSnapshot = JSON.stringify(baseCfg);
    const preview = previewDynoOperatingPointForMosConfig(dynoSnap, baseCfg);
    assert.equal(JSON.stringify(baseCfg), baseSnapshot, 'Must NOT mutate original cfg');
    assert.ok(Math.abs(preview.nextCfg.iload.typ - 77.7817) < 0.01);
    assert.equal(preview.nextCfg.vbus.typ, 48);
    assert.equal(preview.nextCfg.fswKhz, 20);

    // 3. Build 3 80V candidate MOSFETs and generate WCCA P(T) models under synced DynoLab config
    const mosA = makeRealisticMosJson({ part: 'IAUT300N08S5N012', vdsMax: 80, rdsTyp10V: 1.2, rdsMax10V: 1.5, qgTyp: 95, qgdTyp: 18, qrrTyp: 75 });
    const mosB = makeRealisticMosJson({ part: 'IAUT240N08S5N019', vdsMax: 80, rdsTyp10V: 1.9, rdsMax10V: 2.35, qgTyp: 80, qgdTyp: 15, qrrTyp: 65 });
    const mosC = makeRealisticMosJson({ part: 'IAUT165N08S5N029', vdsMax: 80, rdsTyp10V: 2.9, rdsMax10V: 3.55, qgTyp: 68, qgdTyp: 13, qrrTyp: 58 });
    const parsed = parseImportedMosJson(JSON.stringify([mosA, mosB, mosC]));
    assert.equal(parsed.error, null);
    assert.equal(parsed.devices.length, 3);

    const ptModels = parsed.devices.map((dev) => {
      const built = buildPowerTempModelFromMosWcca({ device: dev, cfg: preview.nextCfg, channel: 'max' });
      assert.ok(built.ok && built.model, `Failed building P(T) for ${dev.meta.part_number}: ${built.error}`);
      return built.model;
    });

    thermalSimHub.pushPowerModelsBatch(ptModels);
    assert.ok(thermalSimHub.getSnapshot().powerModels.length >= 3);

    // 4. Parse datasheet 4-stage Foster RC with realistic physical unit suffixes (K/W, mF, uF)
    const fosterText = `
      Stage 1: R1=0.045K/W, C1=750uF
      Stage 2: R2=0.115K/W, C2=4.2mF
      Stage 3: R3=0.19K/W,  C3=24mF
      Stage 4: R4=0.23K/W,  C4=115mF
    `;
    const pkgParsed = parsePackageRcText(fosterText, { form: 'foster', secondColMode: 'c', name: 'TOLL-80V-4RC' });
    assert.ok(pkgParsed.ok && pkgParsed.model, `Package RC parse failed: ${pkgParsed.error}`);
    assert.equal(pkgParsed.model.stages.length, 4);
    assert.ok(Math.abs(pkgParsed.model.totalRthKPerW - 0.58) < 1e-6);

    // 5. Run same-PCB 6-MOS FOC comparison with 4-stage Foster->Cauer package RC attached to all 6 MOSFETs
    const pcb6 = createDefaultCoupledRcModel('foc_6');
    const pkgMap = Object.fromEntries(pcb6.sourceIds.map((sid) => [sid, pkgParsed.model!]));
    const baseJob: ThermalJob = {
      jobId: 'e2e_foc6_cmp',
      model: pcb6,
      packageModels: pkgMap,
      sourceBindings: Object.fromEntries(
        pcb6.sourceIds.map((sid) => [sid, { sourceId: sid, mode: 'fixed' as const, tempLimitC: 150 }]),
      ),
      stages: [
        {
          id: 'drive_30s',
          label: '爬坡持续 30s',
          durationSec: 30,
          fixedPowerW: Object.fromEntries(pcb6.sourceIds.map((sid) => [sid, 0])),
          modelScale: Object.fromEntries(pcb6.sourceIds.map((sid) => [sid, 1.0])),
        },
        {
          id: 'cool_10s',
          label: '降载冷却 10s',
          durationSec: 10,
          fixedPowerW: Object.fromEntries(pcb6.sourceIds.map((sid) => [sid, 0])),
          modelScale: Object.fromEntries(pcb6.sourceIds.map((sid) => [sid, 0])),
        },
      ],
      options: {
        mode: 'transient',
        tAmbC: 45,
        cycles: 1,
        enableElectroThermalFeedback: true,
      },
    };

    const hot = runCandidateThermalComparison(
      baseJob,
      ptModels.map((m) => ({
        id: m.id,
        label: m.name,
        devicePartNumber: m.devicePartNumber,
        powerModel: m,
      })),
    );
    assert.equal(hot.bestCandidateId,null,'No recommendation when all devices exceed 150 C');
    assert.ok(hot.rows.every(r=>!r.valid));
    assert.ok(hot.rows.some(r=>r.thermalRunawayDetected));
    // Compare at a lower heating level where all three devices remain below the limit.
    const mild=structuredClone(baseJob);
    mild.stages[0].modelScale=Object.fromEntries(pcb6.sourceIds.map(id=>[id,0.25]));
    const cmp=runCandidateThermalComparison(mild,ptModels.map(m=>({id:m.id,label:m.name, powerModel:m})));
    assert.equal(cmp.valid, true);
    assert.equal(cmp.rows.length, 3);
    // Best (coolest) must be lowest Rds(on) IAUT300N08S5N012, worst must be IAUT165N08S5N029
    assert.equal(cmp.rows[0].devicePartNumber, 'IAUT300N08S5N012');
    assert.equal(cmp.rows[2].devicePartNumber, 'IAUT165N08S5N029');
    for (const row of cmp.rows) {
      assert.ok(row.valid, `Row ${row.devicePartNumber} should remain valid (runaway=${row.thermalRunawayDetected})`);
      assert.ok(row.tJPeakC !== null && row.tJPeakC > row.tPadPeakC, 'Tj must exceed Tpad with 4-stage RC');
      assert.ok(row.pPeakTotalW > row.pStartTotalW, 'Electro-thermal P(Tj) positive feedback must raise power with heating');
    }
    assert.ok((cmp.rows[0].tJPeakC ?? 0) < (cmp.rows[1].tJPeakC ?? 0));
    assert.ok((cmp.rows[1].tJPeakC ?? 0) < (cmp.rows[2].tJPeakC ?? 0));
  });
});

describe('E2E Scenario 3: Direct Multi-Temp Power Wave -> 4-MOS H-Bridge Per-MOS Custom 4-RC & Physics Audit', () => {
  it('extracts P(T) directly from noisy power waveforms, applies asymmetric per-MOS 4-RC, conserves Rth,jc and converges under step-halving', () => {
    // 1. Synthesize 3 switching-ripple power waveforms at 25C, 85C, 125C (no Vgs/Vds/Ids)
    const buildPowerWave = (avgW: number) => {
      const n = 2001;
      const t = new Float64Array(n);
      const p = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const ti = (i / (n - 1)) * 0.002; // 2ms = 40 switching cycles @ 20kHz
        t[i] = ti;
        p[i] = avgW + 0.35 * avgW * Math.sin(2 * Math.PI * 20000 * ti);
      }
      return { t, p };
    };
    const w25 = buildPowerWave(2.6);
    const w85 = buildPowerWave(3.3);
    const w125 = buildPowerWave(3.9);

    const extracted = extractDirectPowerTempModel({
      modelName: 'HBridge_Direct_P(T)',
      traces: [
        { stepKey: 'Run_25C', tempC: 25, channelName: 'P_MOS', timeSec: w25.t, powerW: w25.p },
        { stepKey: 'Run_85C', tempC: 85, channelName: 'P_MOS', timeSec: w85.t, powerW: w85.p },
        { stepKey: 'Run_125C', tempC: 125, channelName: 'P_MOS', timeSec: w125.t, powerW: w125.p },
      ],
    });
    assert.equal(extracted.valid, true);
    assert.ok(extracted.model);
    assert.equal(extracted.model.hasBreakdown, false);
    assert.ok(Math.abs(evaluatePowerAtTemp(extracted.model, 25).powerW - 2.6) < 0.02);
    assert.ok(Math.abs(evaluatePowerAtTemp(extracted.model, 125).powerW - 3.9) < 0.02);
    const spiceLib = generateDirectPowerTempSpiceLib(extracted.model, 'HBRIDGE_PT');
    assert.ok(spiceLib.toLowerCase().includes('.subckt hbridge_pt'));

    // 2. Build 4-MOS H-Bridge with DIFFERENT 4-stage RC per MOSFET:
    //    Q1, Q2 -> TOLL (0.55 K/W); Q3, Q4 -> TDSON-8 (0.95 K/W)
    const tollPkg = DEFAULT_PACKAGE_RC_PRESETS[0];
    const tdsonPkg = DEFAULT_PACKAGE_RC_PRESETS[1];
    const pcb4 = createDefaultCoupledRcModel('full_bridge_4');

    const baseJob: ThermalJob = {
      jobId: 'e2e_hbridge_steady',
      model: pcb4,
      packageModels: { Q1: tollPkg, Q2: tollPkg, Q3: tdsonPkg, Q4: tdsonPkg },
      sourceBindings: Object.fromEntries(
        pcb4.sourceIds.map((sid) => [
          sid,
          { sourceId: sid, mode: 'temp_model' as const, powerModel: extracted.model!, tempLimitC: 150 },
        ]),
      ),
      stages: [
        {
          id: 'run_20s',
          label: '持续运行',
          durationSec: 20,
          fixedPowerW: { Q1: 0, Q2: 0, Q3: 0, Q4: 0 },
          modelScale: { Q1: 1, Q2: 1, Q3: 1, Q4: 1 },
        },
      ],
      options: {
        mode: 'steady',
        tAmbC: 25,
        cycles: 1,
        enableElectroThermalFeedback: true,
      },
    };

    const steadyRes = solveThermalJob(baseJob);
    assert.equal(steadyRes.valid, true);
    assert.equal(steadyRes.feedbackConverged, true);

    const sQ1 = steadyRes.summaries.find((s) => s.sourceId === 'Q1')!;
    const sQ3 = steadyRes.summaries.find((s) => s.sourceId === 'Q3')!;
    // Single power injection conservation: Tj - Tpad === Rth_jc * P_steady
    const deltaQ1 = sQ1.tJPeakC! - sQ1.tPadPeakC;
    const expectedDeltaQ1 = tollPkg.totalRthKPerW * sQ1.pEndW;
    assert.ok(Math.abs(deltaQ1 - expectedDeltaQ1) < 1e-3, `Q1 dT_jc mismatch: ${deltaQ1} vs ${expectedDeltaQ1}`);

    const deltaQ3 = sQ3.tJPeakC! - sQ3.tPadPeakC;
    const expectedDeltaQ3 = tdsonPkg.totalRthKPerW * sQ3.pEndW;
    assert.ok(Math.abs(deltaQ3 - expectedDeltaQ3) < 1e-3, `Q3 dT_jc mismatch: ${deltaQ3} vs ${expectedDeltaQ3}`);

    // Because Q3 has higher Rth,jc (0.95 vs 0.55 K/W) -> higher Tj -> higher P(Tj) via electro-thermal feedback!
    assert.ok(sQ3.tJPeakC! > sQ1.tJPeakC! + 1.0, `Q3 (${sQ3.tJPeakC}) should be hotter than Q1 (${sQ1.tJPeakC})`);
    assert.ok(sQ3.pEndW > sQ1.pEndW + 0.01, `Q3 power (${sQ3.pEndW}W) should exceed Q1 (${sQ1.pEndW}W) due to P(Tj)`);

    // 3. Transient step-halving convergence + Scope Tab push
    const transCoarse = solveThermalJob({
      ...baseJob,
      jobId: 'e2e_trans_coarse',
      options: { ...baseJob.options, mode: 'transient', dtMaxSec: 0.08 },
    });
    const transFine = solveThermalJob({
      ...baseJob,
      jobId: 'e2e_trans_fine',
      options: { ...baseJob.options, mode: 'transient', dtMaxSec: 0.02 },
    });
    assert.equal(transCoarse.valid, true);
    assert.equal(transFine.valid, true);
    assert.ok(
      Math.abs(transCoarse.hotspotTempC - transFine.hotspotTempC) < 0.2,
      `Step-halving drift too large: coarse=${transCoarse.hotspotTempC} vs fine=${transFine.hotspotTempC}`,
    );

    const scopeTab = buildThermalResultScopeTab(transFine);
    assert.ok(scopeTab.drawOrder.length >= 12, 'Should push Tpad, Tj, and P traces for all 4 MOSFETs');
    for (const cid of scopeTab.drawOrder) {
      const ch = scopeTab.channels[cid];
      assert.ok(ch && ch.t.length === transFine.timeSec.length);
      assert.ok(Number.isFinite(ch.v[ch.v.length - 1]));
    }
  });
});

describe('E2E Scenario 4: Compact Scope Channel Extraction, WCCA Reconciliation, Reverse Lookup & Project Round-Trip', () => {
  it('matches PQ1..PQ4 individually, verifies Qrr guard & Vds derating, passes >1x power & lead-zero duration lookups, detects runaway, and round-trips project JSON', () => {
    // 1. Compact oscilloscope power channel names PQ1..PQ4 over [0.2s, 1.2s]
    const n = 1001;
    const t = new Float64Array(n);
    const pq1 = new Float64Array(n);
    const pq2 = new Float64Array(n);
    const pq3 = new Float64Array(n);
    const pq4 = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      t[i] = (i / (n - 1)) * 2.0; // 0..2s
      pq1[i] = 10.0;
      pq2[i] = 8.0;
      pq3[i] = 12.0;
      pq4[i] = 6.0;
    }

    const scopeExt = extractMissionStageFromScopeChannels({
      channels: [
        { name: 'PQ1', unit: 'W', t, v: pq1 },
        { name: 'PQ2', unit: 'W', t, v: pq2 },
        { name: 'PQ3', unit: 'W', t, v: pq3 },
        { name: 'PQ4', unit: 'W', t, v: pq4 },
      ],
      windowStartSec: 0.2,
      windowEndSec: 1.2,
      sourceIds: ['Q1', 'Q2', 'Q3', 'Q4'],
    });
    assert.equal(scopeExt.valid, true);
    assert.equal(scopeExt.matchedChannels.length, 4);
    assert.ok(Math.abs((scopeExt.perSourceAvgPowerW.Q1 ?? 0) - 10.0) < 1e-6);
    assert.ok(Math.abs((scopeExt.perSourceAvgPowerW.Q2 ?? 0) - 8.0) < 1e-6);
    assert.ok(Math.abs((scopeExt.perSourceAvgPowerW.Q3 ?? 0) - 12.0) < 1e-6);
    assert.ok(Math.abs((scopeExt.perSourceAvgPowerW.Q4 ?? 0) - 6.0) < 1e-6);
    // Exact Joule conservation: (10 + 8 + 12 + 6) W * 1.0 s = 36.0 J
    assert.ok(Math.abs(scopeExt.totalEnergyJ - 36.0) < 1e-5);

    // 2. WCCA Reconciliation with Qrr guard + Vds over-derating alert
    const devParsed = parseImportedMosJson(
      JSON.stringify(makeRealisticMosJson({ part: 'BSC014N04LS', vdsMax: 40, rdsTyp10V: 1.4, rdsMax10V: 1.75, qgTyp: 56, qgdTyp: 11, qrrTyp: 42 })),
    );
    const dev = devParsed.devices[0];
    const cfg = structuredClone(DEFAULT_CONFIG);
    const wccaRef = evaluateDevice(dev, cfg);
    assert.ok(wccaRef.typ && wccaRef.max);

    const recon = reconcileMeasuredLossWithWcca(
      {
        id: 'm1',
        schemaVersion: THERMAL_CONTRACTS_SCHEMA_VERSION,
        revision: 1,
        createdAtIso: new Date().toISOString(),
        source: 'Tab4_LossBreakdown',
        label: 'Bench_100C',
        sourceKind: 'loss_breakdown',
        tempC: cfg.tj.typ,
        pTotalW: wccaRef.typ.pPwmTotal,
        pCondW: wccaRef.typ.parts.pCond,
        pSwTotalW: wccaRef.typ.parts.pSw + wccaRef.typ.parts.pRr + wccaRef.typ.parts.pOss,
        pFreewheelW: wccaRef.typ.parts.pDead,
        vdsPeakV: 35.5, // > 0.8 * 40V = 32V!
        eonIncludesQrr: true, eonIncludesEoss: true,
      },
      dev,
      cfg,
    );
    assert.equal(recon.valid, true);
    assert.equal(recon.overallStatus, 'above_max', 'Overvoltage overrides the loss envelope');
    assert.equal(recon.vdsPeakOverDerating, true);
    assert.ok(recon.qrrDoubleCountGuardNote.includes('Qrr'));
    const swRow = recon.rows.find((r) => r.key === 'pSw')!;
    assert.equal(swRow.status, 'within_envelope');

    // 3. Allowable power reverse lookup when scale > 1x (tests loRes tracking fix!)
    const pcb4 = createDefaultCoupledRcModel('full_bridge_4');
    const mildStages: ThermalPowerStage[] = [
      {
        id: 'idle_lead',
        label: '前置空载 1s',
        durationSec: 1,
        fixedPowerW: { Q1: 0, Q2: 0, Q3: 0, Q4: 0 },
      },
      {
        id: 'heat_20s',
        label: '轻载加热 20s',
        durationSec: 20,
        fixedPowerW: { Q1: 3.5, Q2: 3.5, Q3: 3.5, Q4: 3.5 },
      },
    ];
    const mildJob: ThermalJob = {
      jobId: 'e2e_allow_test',
      model: pcb4,
      packageModels: { Q1: DEFAULT_PACKAGE_RC_PRESETS[0], Q2: DEFAULT_PACKAGE_RC_PRESETS[0], Q3: DEFAULT_PACKAGE_RC_PRESETS[0], Q4: DEFAULT_PACKAGE_RC_PRESETS[0] },
      sourceBindings: Object.fromEntries(pcb4.sourceIds.map((sid) => [sid, { sourceId: sid, mode: 'fixed' as const, tempLimitC: 150 }])),
      stages: mildStages,
      options: { mode: 'transient', tAmbC: 25, cycles: 1, enableElectroThermalFeedback: false },
    };

    const allowP = lookupAllowablePowerScale(mildJob, 150);
    assert.equal(allowP.valid, true);
    assert.ok(allowP.scaleFactor > 1.5, `Expected scaleFactor > 1.5x, got ${allowP.scaleFactor}`);
    assert.ok(Math.abs(allowP.achievedPeakTempC - 150) <= 0.25, `Expected peak ~150C, got ${allowP.achievedPeakTempC}`);

    // 4. Allowable pulse duration reverse lookup with a 0W lead stage (must auto-select heat_20s!)
    const heavyJob: ThermalJob = {
      ...mildJob,
      stages: [
        mildStages[0], // 0 W lead stage!
        { id: 'heavy', label: '重脉冲', durationSec: 10, fixedPowerW: { Q1: 22, Q2: 22, Q3: 22, Q4: 22 } },
      ],
    };
    const allowT = lookupAllowablePulseDuration(heavyJob, 150);
    assert.equal(allowT.valid, true);
    assert.equal(allowT.neverReachesLimit, false);
    assert.ok(allowT.maxDurationSec > 0.05 && allowT.maxDurationSec < 100, `Unexpected t_max=${allowT.maxDurationSec}`);
    assert.ok(Math.abs(allowT.achievedPeakTempC - 150) <= 0.35, `Expected peak ~150C, got ${allowT.achievedPeakTempC}`);

    // 5. Thermal runaway detection under extreme positive electro-thermal slope
    const runawayRes = solveThermalJob({
      ...mildJob,
      jobId: 'e2e_runaway',
      sourceBindings: Object.fromEntries(
        pcb4.sourceIds.map((sid) => [
          sid,
          {
            sourceId: sid,
            mode: 'temp_model' as const,
            powerModel: {
              id: 'pm_runaway',
              schemaVersion: THERMAL_CONTRACTS_SCHEMA_VERSION,
              revision: 1,
              createdAtIso: new Date().toISOString(),
              source: 'Test',
              name: 'Extreme Slope P(T)',
              sourceKind: 'power_wave_direct',
              hasBreakdown: false,
              tempDomain: 'junction',
              points: [
                { tempC: 25, pTotalW: 25 },
                { tempC: 125, pTotalW: 95 },
              ],
            },
            tempLimitC: 150,
          },
        ]),
      ),
      stages: [{ id: 's1', label: '极重载', durationSec: 30, fixedPowerW: {}, modelScale: { Q1: 1, Q2: 1, Q3: 1, Q4: 1 } }],
      options: { mode: 'transient', tAmbC: 45, cycles: 1, enableElectroThermalFeedback: true },
    });
    assert.equal(runawayRes.thermalRunawayDetected, true, 'Must detect electro-thermal runaway');
    assert.ok(Number.isFinite(runawayRes.hotspotTempC), 'Runaway cutoff must preserve finite numbers');

    // 6. Portable Project JSON export -> strict parse -> bit-accurate identical re-solve
    const beforeRes = solveThermalJob(mildJob);
    const jsonText = serializeThermalProject({
      name: 'E2E_4MOS_Project',
      model: mildJob.model,
      packageModels: mildJob.packageModels ?? {},
      sourceBindings: mildJob.sourceBindings,
      stages: mildJob.stages,
      options: mildJob.options,
    });
    const parsedProj = parseThermalProject(jsonText);
    assert.equal(parsedProj.ok, true);
    assert.ok(parsedProj.project);
    const afterRes = solveThermalJob({
      jobId: 'e2e_after_roundtrip',
      model: parsedProj.project.model,
      packageModels: parsedProj.project.packageModels,
      sourceBindings: parsedProj.project.sourceBindings,
      stages: parsedProj.project.stages,
      options: parsedProj.project.options,
    });
    assert.equal(afterRes.valid, true);
    assert.ok(Math.abs(beforeRes.hotspotTempC - afterRes.hotspotTempC) < 1e-9);
  });
});

describe('E2E Scenario 5: Top-Level Full-Screen Workspace Contract Verification', () => {
  it('index.html exposes all 4 top workspace buttons without English brand prefix and mounts thermalModal as full-screen section', () => {
    const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
    assert.ok(!html.includes('<span>Waveform Viewer Pro</span>'), 'English title next to 示波器 must be removed');
    assert.ok(html.includes('id="wsScopeBtn"'));
    assert.ok(html.includes('id="wsFocDynoBtn"'));
    assert.ok(html.includes('id="wsMosSelectorBtn"'));
    assert.ok(html.includes('id="wsThermalBtn"'));
    assert.ok(html.includes('<section id="thermalModal" class="hidden flex-1 min-h-0 flex-col bg-chassis overflow-hidden">'));
    assert.ok(html.includes('<footer class="order-last'));
  });
});
