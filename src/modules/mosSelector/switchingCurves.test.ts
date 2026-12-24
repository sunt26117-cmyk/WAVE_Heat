import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, DEFAULT_DEVICES, makeManualParam } from './presets';
import { parseImportedMosJson } from './jsonImport';
import { evaluateDevice } from './wccaEngine';
import { mapShape, moments, normalizedShape, readCurves, shapeAtBus, thresholdAt, type GateSet, type SwitchingCurves } from './physics/switchingCurves';
import { buildProjectPayload, parseProjectJson } from './projectFile';
import { resolveMosInput } from './mosWaveform';
import { buildWccaReportSheets } from './xlsxExporter';

const config = { ...DEFAULT_CONFIG, topology: 'SINGLE_SWITCH' as const, vbus: makeManualParam(10,10,10) };
const device = structuredClone(DEFAULT_DEVICES[0]);
const curves: SwitchingCurves = {
  crss_pF: [[0,300],[20,100]],
  coss_pF: [[0,300],[20,100]],
  ciss_pF: [[0,5000],[20,5000]],
  transfer: [
    {tj_C:25, points:[[0,1.7],[20,2.3],[40,2.6],[60,2.8]]},
    {tj_C:125, points:[[0,1.5],[20,2.1],[40,2.4],[60,2.6]]},
  ],
  pre_miller_nC: [[1.5,9],[1.7,10.5],[2.6,16],[2.8,18]],
};
device.dynamic_params.switching_curves = curves;

function close(actual:number, expected:number, tol = 1e-8) {
  assert.ok(Math.abs(actual-expected)<tol, `${actual} vs ${expected}`);
}

test('piecewise C(V) moments and calibration through JSON and WCCA', () => {
  const data = parseImportedMosJson(JSON.stringify(device));
  assert.equal(data.error,null);
  assert.deepEqual(data.devices[0].dynamic_params.switching_curves,curves);
  const result = evaluateDevice(data.devices[0],config).typ!;
  close(result.chargeNc.miller,14*2.5/4);
  close(result.chargeNc.current,7.5*(2.6-1.7)/(2.8-1.7));
  close(result.gd.vplEff,2.6);
  close(result.parts.pOss,(15-10/3)*52/4*20000e-9);
  const t = result.chargeNc.miller*(1/0.15+1/0.25);
  close(result.parts.pSwVoltage,(15-10/3)/2.5*40*t*20000e-9);
  assert.ok(result.gd.riseWeight < 0.5);
  assert.ok(result.steps.some(s=>s.note?.includes('Crss 积分')));
  const hot = evaluateDevice(device,{...config,tj:makeManualParam(25,75,125)}).typ!;
  close(hot.gd.vplEff,2.5);
  close(moments([[0,100],[20,100]],10)!.resistiveWeight,1/6);
});

test('bridge complementary energy, multi-phase integration and invalid curve rejection', () => {
  const bridge = evaluateDevice(device,{...config,topology:'HALF_BRIDGE_SYNC'}).typ!;
  close(bridge.parts.pOss,10*2.5*52/4*20000e-9);
  const phase = evaluateDevice(device,DEFAULT_CONFIG).typ!;
  assert.ok(phase.parts.pSw>0);
  const invalid = structuredClone(device);
  invalid.dynamic_params.switching_curves!.crss_pF = [[1,100],[1,300]];
  assert.match(parseImportedMosJson(JSON.stringify(invalid)).error!,/crss_pF/);
});

test('incomplete coverage falls back to original loss model', () => {
  const partial = structuredClone(device);
  partial.dynamic_params.switching_curves = {crss_pF:[[0,100],[5,50]],transfer:curves.transfer!.slice(1)};
  assert.deepEqual(evaluateDevice(partial,config).typ!.parts,evaluateDevice(DEFAULT_DEVICES[0],config).typ!.parts);
});

// Helper: build BUK7Q6R0-40H Section I test device with optional Ciss & extra curves
function makeBuk7Device(extraCurves?: Partial<SwitchingCurves>) {
  const d = structuredClone(DEFAULT_DEVICES[0]);
  d.meta.part_number = 'BUK7Q6R0-40H';
  d.static_params.vgs_th_V = { min: 2.4, typ: 3, max: 3.6 };
  d.static_params.vgs_plateau_V = { min: null, typ: 4.35, max: null };
  d.dynamic_params.test_cond = { vds_V: 20, id_A: 20, vgs_V: 10 };
  d.dynamic_params.qgs_nC = { typ: 6.7, max: 10 };
  d.dynamic_params.qgs2_nC = { min: null, typ: null, max: null };
  d.dynamic_params.qgd_nC = { typ: 3, max: 6 };
  d.dynamic_params.switching_curves = {
    ciss_pF: [[0, 2200], [10, 2050], [20, 2000], [30, 1980]],
    pre_miller_nC: [[0, 0], [1, 1.54], [2, 3.08], [3, 4.62], [4, 6.16], [4.35, 6.7]],
    transfer: [
      { tj_C: -55, points: [[0.5, 3.9], [5, 4.22], [10, 4.35], [20, 4.54], [40, 4.78], [60, 5], [80, 5.18], [100, 5.34]] },
      { tj_C: 25, points: [[0.5, 3.65], [5, 4], [10, 4.2], [20, 4.4], [40, 4.68], [60, 4.92], [80, 5.15], [100, 5.35]] },
      { tj_C: 175, points: [[0.5, 3], [5, 3.55], [10, 3.78], [20, 4.05], [40, 4.48], [60, 4.82], [80, 5.13], [100, 5.38]] },
    ],
    ...extraCurves,
  };
  return d;
}

const buk7Config = {
  ...DEFAULT_CONFIG,
  topology: 'SINGLE_SWITCH' as const,
  singleSwitchLoadType: 'INDUCTIVE' as const,
  driveMode: 'CC' as const,
  vbus: makeManualParam(20, 20, 20),
  iload: makeManualParam(20, 20, 20),
  tj: makeManualParam(25, 25, 25),
  dutyPct: makeManualParam(50, 50, 50),
  fswKhz: 20,
  vgs: makeManualParam(10, 10, 10),
  iSourceMa: makeManualParam(50, 50, 50),
  iSinkMa: makeManualParam(50, 50, 50),
  rgExtCC: makeManualParam(4.7, 4.7, 4.7),
};

test('Section VII.1: BUK7Q6R0-40H normalized Qg shape alignment, Qgs2=2.08 nC, ratio=1, riseWeight≈0.201', () => {
  const buk7 = makeBuk7Device();
  const parsed = parseImportedMosJson(JSON.stringify(buk7));
  assert.equal(parsed.error, null);
  // Direct anchor normalization check: 3.00 V -> 4.35 V maps cleanly onto transfer 3.00 V -> 4.40 V with end fraction = 1
  const norm = normalizedShape(buk7.dynamic_params.switching_curves!.pre_miller_nC!, 3.0, 4.35)!;
  close(norm.chargeNc, 2.08, 1e-6);
  const mapped = mapShape(norm.shape, 3.0, 4.4);
  assert.deepEqual(mapped[0], [3.0, 0]);
  assert.deepEqual(mapped[mapped.length - 1], [4.4, 1]);

  const ev = evaluateDevice(parsed.devices[0], buk7Config);
  assert.equal(ev.error, null);
  const typ = ev.typ!;

  // Qgs2_typ derived from 6.70 - 4.62 = 2.08 nC; at 25°C / 20 A / 20 V, ratio = 1
  close(ev.p.qgs2.typ!, 2.08, 1e-6);
  close(typ.chargeNc.current, 2.08, 1e-6);
  // Rise weight under un-clamped CC with linear Qg shape and BUK7 transfer curve ≈ 0.201 ± 0.002
  assert.ok(Math.abs(typ.gd.riseWeight - 0.201) <= 0.002, `riseWeight=${typ.gd.riseWeight}`);
  // Exact identity P_sw = P_sw,V + P_sw,I
  close(typ.parts.pSw, typ.parts.pSwVoltage + typ.parts.pSwCurrent, 1e-12);

  // Audit step 5 reports model, Qgs2 source separately, and −50 mV reference alignment
  const step5 = typ.steps.find((s) => s.stepNo === '步骤 5')!;
  assert.ok(step5.note?.includes('Id-Vgs + Qg + Ciss'), step5.note);
  assert.ok(step5.note?.includes('Qgs2 参数来源'), step5.note);
  assert.ok(step5.note?.includes('6.70−4.62'), step5.note);
  assert.ok(step5.note?.includes('2.08 nC'), step5.note);
  assert.ok(step5.note?.includes('参考差 −50 mV'), step5.note);
  assert.ok(step5.note?.includes('已按阈值与平台两端归一化'), step5.note);
  // Step 5 substitution shows per-edge Id, V换流, Ig, Qgs2, k, t, P_sw, f_sw
  assert.ok(step5.substitution.includes('f_sw='), step5.substitution);
  assert.ok(step5.substitution.includes('Id(开/关)='), step5.substitution);
  assert.ok(step5.substitution.includes('V换流='), step5.substitution);
  assert.ok(step5.substitution.includes('Qgs2(开/关)='), step5.substitution);

  // Waveform approximation warning and Excel Sheet 7 note column
  const wave = resolveMosInput(parsed.devices[0], buk7Config);
  assert.ok(wave.warnings.some((w) => w.includes('分段线性/等效沿近似重建')));
  const sheets = buildWccaReportSheets(parsed.devices, 0, buk7Config, [10, 20], []);
  const s7 = sheets.find((s) => s.name.startsWith('7_'))!;
  assert.equal(s7.rows[0].length, 7);
  assert.ok(s7.rows.some((r) => String(r[6] ?? '').includes('Id-Vgs + Qg + Ciss')));
});

test('Section VII.2: nonlinear Qg shape changes k while keeping total charge; short endpoint fallback & validation errors', () => {
  // Nonlinear bowed Qg shape between 3.0 V (4.62 nC) and 4.35 V (6.70 nC)
  const linearDev = makeBuk7Device();
  const nonlinearDev = makeBuk7Device({
    pre_miller_nC: [[0, 0], [1, 1.54], [2, 3.08], [3, 4.62], [3.65, 6.2], [4.0, 6.55], [4.35, 6.7]],
  });
  const linRes = evaluateDevice(linearDev, buk7Config).typ!;
  const nlRes = evaluateDevice(nonlinearDev, buk7Config).typ!;
  close(nlRes.chargeNc.current, linRes.chargeNc.current, 1e-6);
  assert.ok(Math.abs(nlRes.gd.riseWeight - linRes.gd.riseWeight) > 0.01);

  // Shortened endpoint 4.0 V < plateau 4.35 V falls back and records explicit reason
  const shortDev = makeBuk7Device({
    pre_miller_nC: [[0, 0], [1, 1.54], [2, 3.08], [3, 4.62], [4.0, 6.16]],
  });
  const shortRes = evaluateDevice(shortDev, buk7Config).typ!;
  const step5 = shortRes.steps.find((s) => s.stepNo === '步骤 5')!;
  assert.ok(step5.note?.includes('Qg 末点 4.00 V 低于平台 4.35 V'), step5.note);
  assert.ok(!step5.note?.includes('Id-Vgs + Qg'), step5.note);

  // Validation checks: empty arrays ok; duplicate points, negative capacitance, invalid temp, row order, endpoint mismatch rejected with part number & path
  const emptyParsed = readCurves({
    crss_pF: [],
    vth_vs_tj: [],
    gate_charge_sets: [],
  }, { partNumber: 'TEST-MOS' });
  assert.equal(emptyParsed, undefined);

  assert.throws(
    () => readCurves({ crss_pF: [[1, 100], [1, 200]] }, { partNumber: 'TEST-MOS' }),
    /\[TEST-MOS\] dynamic_params\.switching_curves\.crss_pF/,
  );
  assert.throws(
    () => readCurves({ ciss_pF: [[0, -10], [10, 100]] }, { partNumber: 'TEST-MOS' }),
    /\[TEST-MOS\] dynamic_params\.switching_curves\.ciss_pF/,
  );
  assert.throws(
    () => readCurves({ vth_vs_tj: [{ tj_C: 25, min: 3.5, typ: 3.0 }] }, { partNumber: 'TEST-MOS' }),
    /\[TEST-MOS\] dynamic_params\.switching_curves\.vth_vs_tj\[0\]/,
  );
  assert.throws(
    () => readCurves({ vth_vs_tj: [{ tj_C: 25, typ: 3 }, { tj_C: 25, typ: 3.1 }] }, { partNumber: 'TEST-MOS' }),
    /重复温度/,
  );
  assert.throws(
    () => readCurves({ vth_vs_tj: [{ tj_C: Number.NaN, typ: 3 }] }, { partNumber: 'TEST-MOS' }),
    /tj_C/,
  );
  assert.throws(
    () =>
      readCurves(
        {
          gate_charge_sets: [
            {
              tj_C: 25,
              id_A: 20,
              vds_V: 20,
              plateau_V: 4.35,
              points: [[0, 0], [3, 4.62], [4.0, 6.16]],
              qgd_nC: 3,
            },
          ],
        },
        { partNumber: 'TEST-MOS' },
      ),
    /末点电压 4 V 与 plateau_V=4\.35 V 不符/,
  );

  // Zero drive current enters FAIL branch
  const zeroDriveCfg = { ...buk7Config, iSourceMa: makeManualParam(0, 0, 0) };
  const zeroRes = evaluateDevice(linearDev, zeroDriveCfg).typ!;
  assert.equal(zeroRes.pwmTimingStatus, 'FAIL');
  assert.ok(Number.isNaN(zeroRes.parts.pSw));
});

test('Section VII.3: gate_charge_sets 14 V & 20 V exact hit, 17 V midpoint, out-of-range fallback, no cross-condition mix, no double Ciss scaling', () => {
  const sets: GateSet[] = [
    {
      tj_C: 25,
      id_A: 20,
      vds_V: 14,
      plateau_V: 4.15,
      points: [[0, 0], [3, 4.5], [3.6, 5.4], [4.15, 6.3]],
      qgd_nC: 2.2,
    },
    {
      tj_C: 25,
      id_A: 20,
      vds_V: 20,
      plateau_V: 4.35,
      points: [[0, 0], [3, 4.62], [3.7, 5.8], [4.35, 6.7]],
      qgd_nC: 3.0,
    },
    // Different current / temperature groups that MUST NOT cross-interpolate
    {
      tj_C: 25,
      id_A: 40,
      vds_V: 30,
      plateau_V: 4.8,
      points: [[0, 0], [3, 4.62], [4.8, 8.0]],
      qgd_nC: 4.5,
    },
    {
      tj_C: 125,
      id_A: 20,
      vds_V: 30,
      plateau_V: 4.0,
      points: [[0, 0], [2.5, 4.0], [4.0, 6.2]],
      qgd_nC: 3.8,
    },
  ];

  // Direct shapeAtBus checks: 14V exact, 20V exact, 17V midpoint, 25V/10V miss (no cross-condition mix)
  const s14 = shapeAtBus(sets, 14, 20, 25, 3.0)!;
  const s20 = shapeAtBus(sets, 20, 20, 25, 3.0)!;
  const s17 = shapeAtBus(sets, 17, 20, 25, 3.0)!;
  close(s14.plateau, 4.15);
  close(s20.plateau, 4.35);
  close(s17.plateau, 4.25);
  close(s17.qgd!, 2.6);
  close(s17.chargeNc, 0.5 * (s14.chargeNc + s20.chargeNc));
  assert.equal(shapeAtBus(sets, 25, 20, 25, 3.0), undefined);
  assert.equal(shapeAtBus(sets, 10, 20, 25, 3.0), undefined);

  // End-to-end WCCA with sloping Ciss to verify Ciss scaling is NOT double-applied when gate_charge_sets hits
  const devWithSets = makeBuk7Device({
    gate_charge_sets: sets,
    ciss_pF: [[0, 3000], [14, 2400], [17, 2200], [20, 2000]],
    crss_pF: [[0, 400], [14, 140], [20, 100]],
  });
  const devSameSetsFlatCiss = makeBuk7Device({
    gate_charge_sets: sets,
    ciss_pF: [[0, 2000], [14, 2000], [17, 2000], [20, 2000]],
    crss_pF: [[0, 400], [14, 140], [20, 100]],
  });
  const cfg17 = { ...buk7Config, vbus: makeManualParam(17, 17, 17) };
  const rSloped = evaluateDevice(devWithSets, cfg17).typ!;
  const rFlat = evaluateDevice(devSameSetsFlatCiss, cfg17).typ!;
  // Current-edge charge must NOT depend on Ciss when gate_charge_sets already covers 17 V & 20 V
  close(rSloped.chargeNc.current, rFlat.chargeNc.current, 1e-10);
  close(rSloped.chargeNc.current, s17.chargeNc, 1e-6);
  // Qgd uses gate_charge_sets ratio (2.6 / 3.0) instead of Crss charge ratio
  close(rSloped.chargeNc.miller, 3.0 * (2.6 / 3.0), 1e-8);
  // Dynamic plateau includes work.plateau - reference.plateau = 4.25 - 4.35 = -0.10 V
  close(rSloped.gd.vplEff, 4.35 - 0.1, 1e-6);
  const step5_17 = rSloped.steps.find((s) => s.stepNo === '步骤 5')!;
  assert.ok(step5_17.note?.includes('Id-Vgs + Qg(多组Vds)'), step5_17.note);
  assert.ok(!step5_17.note?.includes('+ Ciss'), step5_17.note);
  assert.ok(step5_17.note?.includes('多组 Qgd 比'), step5_17.note);
  assert.ok(step5_17.note?.includes('Crss 积分 kV='), step5_17.note);

  // Out-of-range bus 25 V falls back cleanly and records range reason
  const cfg25 = { ...buk7Config, vbus: makeManualParam(25, 25, 25) };
  const r25 = evaluateDevice(devWithSets, cfg25).typ!;
  const step5_25 = r25.steps.find((s) => s.stepNo === '步骤 5')!;
  assert.ok(step5_25.note?.includes('超出 gate_charge_sets 覆盖范围 14–20 V'), step5_25.note);
});

test('Section VII.4: vth_vs_tj exact hit, interpolation, negative temp sort, missing column & out-of-range fallback, CC slow vs VR & shoot-through', () => {
  // Unsorted rows including negative temperature; missing min at 100°C to test column-specific interpolation
  const vthRows = [
    { tj_C: 175, min: 1.55, typ: 2.1, max: 2.65 },
    { tj_C: -55, min: 2.9, typ: 3.5, max: 4.1 },
    { tj_C: 25, min: 2.4, typ: 3.0, max: 3.6 },
  ];
  const validated = readCurves({ vth_vs_tj: vthRows })!;
  assert.deepEqual(
    validated.vth_vs_tj!.map((r) => r.tj_C),
    [-55, 25, 175],
  );

  // Exact hit, interpolation, missing column, out-of-range
  const exact = thresholdAt(validated.vth_vs_tj, 'typ', -55, 3.0, -4.5);
  assert.equal(exact.source, 'Vth-Tj');
  close(exact.value, 3.5);

  const interp = thresholdAt(validated.vth_vs_tj, 'min', 100, 2.4, -4.5);
  assert.equal(interp.source, 'Vth-Tj');
  close(interp.value, 2.4 + ((1.55 - 2.4) * (100 - 25)) / (175 - 25));

  const missingCol = thresholdAt([{ tj_C: 25, typ: 3.0 }, { tj_C: 175, typ: 2.1 }], 'max', 100, 3.6, -4.5);
  assert.equal(missingCol.source, '温漂系数');
  assert.match(missingCol.fallbackReason!, /缺少 max 列/);

  const outRange = thresholdAt(validated.vth_vs_tj, 'min', 200, 2.4, -4.5);
  assert.equal(outRange.source, '温漂系数');
  assert.match(outRange.fallbackReason!, /超出 Vth-Tj\(min\) 范围 -55–175°C/);

  // Device with vth_vs_tj in half-bridge: shoot-through 11b uses min column at Tj_max=150°C
  const devVth = makeBuk7Device({ vth_vs_tj: vthRows });
  const hbCcCfg = {
    ...DEFAULT_CONFIG,
    topology: 'HALF_BRIDGE_SYNC' as const,
    driveMode: 'CC' as const,
    vbus: makeManualParam(14, 16, 20),
    iload: makeManualParam(20, 20, 20),
    tj: makeManualParam(-40, 25, 150),
    dutyPct: makeManualParam(50, 50, 50),
    fswKhz: 20,
    tdeadNs: makeManualParam(500, 500, 500),
    iSourceMa: makeManualParam(150, 150, 150),
    iSinkMa: makeManualParam(250, 250, 250),
  };
  const evCc = evaluateDevice(devVth, hbCcCfg);
  const expectedVthMin150 = 2.4 + ((1.55 - 2.4) * (150 - 25)) / (175 - 25);
  const expectedVthMax150 = 3.6 + ((2.65 - 3.6) * (150 - 25)) / (175 - 25);
  close(evCc.st!.vThWorst, expectedVthMin150, 1e-6);
  const st11b = evCc.st!.steps.find((s) => s.stepNo === '校验 11b')!;
  assert.ok(st11b.note?.includes('Vth-Tj(min列)@150°C'), st11b.note);
  // CC maxLoss slow turn-off selects min corner from Vth-Tj at 150°C
  assert.equal(evCc.max!.gd.vthCornerUsed, 'min');
  close(evCc.max!.gd.vthEff, expectedVthMin150, 1e-6);

  // VR maxLoss selects max corner from Vth-Tj at 150°C
  const hbVrCfg = { ...hbCcCfg, driveMode: 'VR' as const };
  const evVr = evaluateDevice(devVth, hbVrCfg);
  assert.equal(evVr.max!.gd.vthCornerUsed, 'max');
  close(evVr.max!.gd.vthEff, expectedVthMax150, 1e-6);

  // Legacy JSON without new fields still parses and runs cleanly
  const legacyJson = JSON.stringify(DEFAULT_DEVICES[0]);
  const legacyParsed = parseImportedMosJson(legacyJson);
  assert.equal(legacyParsed.error, null);
  const legacyEval = evaluateDevice(legacyParsed.devices[0], DEFAULT_CONFIG);
  assert.equal(legacyEval.error, null);
  assert.ok(Number.isFinite(legacyEval.typ!.pPwmTotal));
});

test('Section VII.5: half-bridge HS/LS, RL valley/peak, 3-phase SVPWM model counts, PWM timing FAIL, parallel N=2, and projectFile round-trip', () => {
  const dev = makeBuk7Device({
    vth_vs_tj: [
      { tj_C: -55, min: 2.9, typ: 3.5, max: 4.1 },
      { tj_C: 25, min: 2.4, typ: 3.0, max: 3.6 },
      { tj_C: 175, min: 1.55, typ: 2.1, max: 2.65 },
    ],
    gate_charge_sets: [
      {
        tj_C: 25,
        id_A: 20,
        vds_V: 14,
        plateau_V: 4.15,
        points: [[0, 0], [3, 4.5], [4.15, 6.3]],
        qgd_nC: 2.2,
      },
      {
        tj_C: 25,
        id_A: 20,
        vds_V: 20,
        plateau_V: 4.35,
        points: [[0, 0], [3, 4.62], [4.35, 6.7]],
        qgd_nC: 3.0,
      },
    ],
    crss_pF: [[0, 400], [14, 140], [20, 100]],
  });

  // 1) Half-bridge HS & LS
  const hbBase = {
    ...DEFAULT_CONFIG,
    topology: 'HALF_BRIDGE_SYNC' as const,
    vbus: makeManualParam(14, 16, 20),
    iload: makeManualParam(20, 20, 20),
    tj: makeManualParam(25, 25, 125),
    dutyPct: makeManualParam(50, 50, 50),
    fswKhz: 20,
    tdeadNs: makeManualParam(500, 500, 500),
  };
  const hbHs = evaluateDevice(dev, { ...hbBase, bridgeSide: 'HIGH_SIDE' }).typ!;
  const hbLs = evaluateDevice(dev, { ...hbBase, bridgeSide: 'LOW_SIDE' }).typ!;
  close(hbHs.parts.pSw, hbHs.parts.pSwVoltage + hbHs.parts.pSwCurrent, 1e-12);
  assert.ok(hbHs.parts.pSw > 0);
  // Sync low-side keeps 0 hard-switching loss
  assert.equal(hbLs.parts.pSw, 0);

  // 2) Series RL: valley & peak edges evaluated separately
  const rlCfg = {
    ...buk7Config,
    topology: 'SINGLE_SWITCH' as const,
    singleSwitchLoadType: 'RL' as const,
    loadRMilliohm: 400,
    loadLUh: 80,
    vbus: makeManualParam(16, 16, 16),
    dutyPct: makeManualParam(50, 50, 50),
    fswKhz: 20,
  };
  const rlRes = evaluateDevice(dev, rlCfg).typ!;
  assert.ok(rlRes.rl && rlRes.rl.peakA > rlRes.rl.valleyA);
  close(rlRes.parts.pSw, rlRes.parts.pSwVoltage + rlRes.parts.pSwCurrent, 1e-12);
  assert.ok(rlRes.chargeNc.offCurrent != null && rlRes.chargeNc.offCurrent > rlRes.chargeNc.current);

  // 3) 3-phase SVPWM: reports actual per-model point counts and satisfies P_sw = P_sw,V + P_sw,I
  const tpCfg = {
    ...DEFAULT_CONFIG,
    topology: 'THREE_PHASE_SVPWM' as const,
    vbus: makeManualParam(14, 16, 20),
    iload: makeManualParam(20, 20, 20),
    tj: makeManualParam(25, 25, 125),
    fswKhz: 20,
    tdeadNs: makeManualParam(500, 500, 500),
  };
  const tpRes = evaluateDevice(dev, tpCfg).typ!;
  close(tpRes.parts.pSw, tpRes.parts.pSwVoltage + tpRes.parts.pSwCurrent, 1e-12);
  const tpStep5 = tpRes.steps.find((s) => s.stepNo === '步骤 5')!;
  assert.ok(tpStep5.note?.includes('三相硬换流采样共'), tpStep5.note);

  // 4) PWM timing FAIL (very weak gate drive + high frequency)
  const failCfg = {
    ...buk7Config,
    fswKhz: 500,
    iSourceMa: makeManualParam(2, 2, 2),
    iSinkMa: makeManualParam(2, 2, 2),
  };
  const failRes = evaluateDevice(dev, failCfg).max!;
  assert.equal(failRes.pwmTimingStatus, 'FAIL');
  assert.ok(Number.isNaN(failRes.parts.pSw));
  assert.ok(Number.isNaN(failRes.pPwmTotal));

  // 5) Parallel N=2
  const parCfg = {
    ...buk7Config,
    parallelCount: 2,
    parallelImbalance: 1.15,
    iload: makeManualParam(40, 40, 40),
  };
  const parRes = evaluateDevice(dev, parCfg).max!;
  close(parRes.parts.pSw, parRes.parts.pSwVoltage + parRes.parts.pSwCurrent, 1e-12);
  assert.ok(Number.isFinite(parRes.pPwmCluster) && parRes.pPwmCluster > parRes.pPwmTotal);

  // 6) projectFile round-trip preserves vth_vs_tj & gate_charge_sets
  const payload = buildProjectPayload({
    name: 'TestProject',
    devices: [dev],
    activeIdx: 0,
    compareIndices: [0],
    config: buk7Config,
    sweepRange: { start: 5, end: 80, step: 5 },
  });
  const reopened = parseProjectJson(JSON.stringify(payload));
  assert.equal(reopened.error, null);
  assert.deepEqual(
    reopened.project!.devices[0].dynamic_params.switching_curves?.vth_vs_tj,
    dev.dynamic_params.switching_curves?.vth_vs_tj,
  );
  assert.deepEqual(
    reopened.project!.devices[0].dynamic_params.switching_curves?.gate_charge_sets,
    dev.dynamic_params.switching_curves?.gate_charge_sets,
  );
});

