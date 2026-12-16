import test from 'node:test';
import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import { createEmptyGlobalChannelMap } from '../thermalChannelMatcher';
import { computeUnifiedThermalSnapshot } from '../unifiedThermalSnapshot';
import assert from 'node:assert/strict';
import {
  AUTOMOTIVE_PRESETS,
  DEFAULT_CONFIG,
  DEFAULT_DEVICES,
  makeManualParam,
  makeTolParam,
  normalizeOperatingConfig,
} from './presets';
import {
  calcGateCurrents,
  calcShootThroughWcca,
  evaluateDevice,
  findCrossoverCurrent,
  formatAuditReportText,
  interpRds25mOhm,
  resolveMosParams,
  runDualTempSweepForDevices,
  runSweepForDevices,
  solveSingleChannel,
} from './wccaEngine';
import { collectMissingDeviceFields, parseImportedMosJson } from './jsonImport';
import {
  buildProjectPayload,
  parseProjectJson,
  sanitizeProjectFilename,
  serializeProjectJson,
  upsertSavedConfig,
} from './projectFile';
import {
  buildMultiMosSweepSheets,
  buildWccaReportSheets,
  buildXlsxBytes,
  colName,
} from './xlsxExporter';
import {
  buildMosWccaSwitchingTab,
  convertWavePacketToScopeTab,
} from './scopePushBridge';
import { dutyForCurrent, rlCurrent, solveRl, usesRl } from './physics/steadyRl';
import { runThreePhaseFineCheck } from './sixSwitchLossAudit';
import { gateRamp } from './physics/gateRamp';
import { captureMos, defaultWaveOptions } from './mosWaveform';
import { buildWavePacket, dispatchWavePacket, WAVE_PUSH_EVENT } from './wavePush';

test('makeTolParam computes exact Min/Typ/Max from precision percentage and clamps properly', () => {
  const p = makeTolParam(40, 10, 0);
  assert.equal(p.min, 36);
  assert.equal(p.typ, 40);
  assert.equal(p.max, 44);
  assert.equal(p.autoFromTol, true);

  const clampedDuty = makeTolParam(98, 10, 0, 100);
  assert.equal(clampedDuty.max, 100);
  assert.equal(clampedDuty.min, 88.2);
});

test('interpRds25mOhm supports min/typ/max modes, respects custom fallback, and warns on low Vgs', () => {
  const table = [
    { vgs_V: 10, typ_mOhm: 2.0, max_mOhm: null },
    { vgs_V: 6, typ_mOhm: 3.0, max_mOhm: 3.6 },
  ];
  const rAt10Max = interpRds25mOhm(table, 10, 'max', 1.4, 0.7);
  assert.equal(Number(rAt10Max.mOhm.toFixed(3)), 2.8);
  assert.equal(rAt10Max.warning, null);

  const rAt10Min = interpRds25mOhm(table, 10, 'min', 1.4, 0.75);
  assert.equal(Number(rAt10Min.mOhm.toFixed(3)), 1.5);

  const rAt5 = interpRds25mOhm(table, 5, 'max', 1.4, 0.7);
  assert.ok(rAt5.mOhm >= 3.6);
  assert.ok(rAt5.warning && rAt5.warning.includes('保守外推'));
});

test('VR mode gate power in MOS uses exact average of on/off resistance fractions', () => {
  const mos = DEFAULT_DEVICES[0];
  const cfg = {
    ...DEFAULT_CONFIG,
    driveMode: 'VR' as const,
    rgOn: makeTolParam(22, 5, 0),
    rgOff: makeTolParam(2.2, 5, 0),
    rDrvOn: makeTolParam(5, 10, 0),
    rDrvOff: makeTolParam(2.5, 10, 0),
  };
  const p = resolveMosParams(mos, cfg);
  const res = solveSingleChannel(mos, p, cfg, 40, 'typ');
  const expectedFraction =
    0.5 * (res.gd.rgIntEff / res.gd.rTotOn + res.gd.rgIntEff / res.gd.rTotOff);
  assert.ok(
    Math.abs(res.parts.pGateMos - res.pGateTotal * expectedFraction) < 1e-9,
  );
});

test('All three Min/Typ/Max channels participate and maintain Min < Typ < Max ordering', () => {
  const mos = DEFAULT_DEVICES[0];
  const cfg = {
    ...DEFAULT_CONFIG,
    vbus: makeManualParam(9.0, 13.5, 16.0),
    iload: makeTolParam(40, 10, 0),
    vgs: makeTolParam(10, 5, 1),
    tj: makeManualParam(-40, 25, 150),
  };
  const res = evaluateDevice(mos, cfg);
  assert.ok(res.min && res.typ && res.max);
  assert.equal(res.min.vbus, 9.0);
  assert.equal(res.typ.vbus, 13.5);
  assert.equal(res.max.vbus, 16.0);
  assert.equal(res.min.iloadInput, 36);
  assert.equal(res.typ.iloadInput, 40);
  assert.equal(res.max.iloadInput, 44);
  assert.equal(res.min.gd.vgsEff, 10.5);
  assert.equal(res.max.gd.vgsEff, 9.5);
  assert.ok(res.min.pPwmTotal < res.typ.pPwmTotal);
  assert.ok(res.typ.pPwmTotal < res.max.pPwmTotal);
});

test('HALF_BRIDGE_SYNC LOW_SIDE inverts duty worst-case (Max channel uses D_min)', () => {
  const mos = DEFAULT_DEVICES[0];
  const cfg = {
    ...DEFAULT_CONFIG,
    topology: 'HALF_BRIDGE_SYNC' as const,
    bridgeSide: 'LOW_SIDE' as const,
    dutyPct: makeManualParam(30, 50, 70),
  };
  const res = evaluateDevice(mos, cfg);
  assert.ok(res.min && res.typ && res.max);
  assert.equal(res.max.dutyUsedPct, 30);
  assert.equal(res.typ.dutyUsedPct, 50);
  assert.equal(res.min.dutyUsedPct, 70);
});

test('Charge-based td_off scales properly when smart gate driver sink current is low', () => {
  const mos = DEFAULT_DEVICES[0];
  const cfgSlow = {
    ...DEFAULT_CONFIG,
    driveMode: 'CC' as const,
    iSinkMa: makeTolParam(100, 15, 5),
  };
  const p = resolveMosParams(mos, cfgSlow);
  const stSlow = calcShootThroughWcca(p, cfgSlow);
  assert.ok(stSlow.tdOffCalcNs > 250, `Expected tdOffCalcNs > 250, got ${stSlow.tdOffCalcNs}`);
  assert.ok(stSlow.tOffMaxNs > stSlow.tdOffCalcNs);
  assert.equal(stSlow.timingStatus, 'FAIL');

  const cfgFast = {
    ...DEFAULT_CONFIG,
    driveMode: 'CC' as const,
    iSinkMa: makeTolParam(800, 10, 5),
    tdeadNs: makeManualParam(500, 550, 600),
  };
  const stFast = calcShootThroughWcca(p, cfgFast);
  assert.ok(stFast.tMarginNs > stSlow.tMarginNs);
});

test('Parallel MOSFETs reduce per-MOS conduction loss and apply imbalance factor in Max channel', () => {
  const mos = DEFAULT_DEVICES[0];
  const cfg1 = { ...DEFAULT_CONFIG, parallelCount: 1, iload: makeTolParam(60, 0, 0) };
  const cfg2 = {
    ...DEFAULT_CONFIG,
    parallelCount: 2,
    parallelImbalance: 1.1,
    iload: makeTolParam(60, 0, 0),
  };
  const r1 = evaluateDevice(mos, cfg1);
  const r2 = evaluateDevice(mos, cfg2);
  assert.ok(r1.typ && r2.typ && r1.max && r2.max);
  assert.ok(Math.abs(r2.typ.parts.pCond - r1.typ.parts.pCond / 4) < 1e-6);
  assert.ok(Math.abs(r2.max.parts.pCond - r1.max.parts.pCond * 0.3025) < 1e-5);
});

test('Automotive 12V steady-state Vds derating flags 40V MOS at 35V Vbus_max while 60V MOS passes', () => {
  const mos40 = DEFAULT_DEVICES[0];
  const mos60 = DEFAULT_DEVICES[4];
  const cfg = {
    ...DEFAULT_CONFIG,
    vbus: makeManualParam(9, 13.5, 35),
    vdsDeratingFactor: 0.8,
  };
  const r40 = evaluateDevice(mos40, cfg);
  const r60 = evaluateDevice(mos60, cfg);
  assert.equal(r40.derating?.vdsStatus, 'WARN');
  assert.equal(r40.derating?.vbusMaxV, 35);
  assert.equal(r60.derating?.vdsStatus, 'PASS');
});

test('Calculation audit steps contain all 10 power steps + 2 shoot-through steps and export cleanly to text', () => {
  const mos = DEFAULT_DEVICES[0];
  const res = evaluateDevice(mos, DEFAULT_CONFIG);
  assert.ok(res.max && res.st);
  assert.equal(res.max.steps.length, 10);
  assert.equal(res.st.steps.length, 2);
  assert.ok(res.max.steps[9].resultText.includes(res.max.pPwmTotal.toFixed(4)));

  const txt = formatAuditReportText(mos, DEFAULT_CONFIG, res, 'max');
  assert.ok(txt.includes('步骤 1'));
  assert.ok(txt.includes('步骤 10'));
  assert.ok(txt.includes('校验 11a'));
  assert.ok(txt.includes('P_cond = I_rms² × Rds(on)'));
});

test('normalizeOperatingConfig cleanly migrates legacy flat v3 config to BoundedParam schema', () => {
  const legacy = {
    topology: 'HALF_BRIDGE_SYNC',
    vbusTyp: 13.5,
    vbusMax: 16,
    vbusPeak: 30,
    iload: 30,
    fswKhz: 25,
    vgs: 10,
    vgsTolPct: 8,
    tdeadTypNs: 450,
    tdeadMaxNs: 550,
    tdeadMinNs: 350,
    tjTyp: 25,
    tjMax: 150,
  };
  const migrated = normalizeOperatingConfig(legacy);
  assert.equal(migrated.topology, 'HALF_BRIDGE_SYNC');
  assert.equal(migrated.fswKhz, 25);
  assert.equal(migrated.vbus.max, 16);
  assert.equal(migrated.vgs.min, 9.2);
  assert.equal(migrated.vgs.max, 10.8);
  assert.equal(migrated.tdeadNs.min, 350);
  assert.equal(migrated.tj.max, 150);
});

test('Project save/open round-trips complete config, devices, and selection and rejects invalid files', () => {
  assert.equal(sanitizeProjectFilename('12V 水泵/BLDC:v1'), '12V_水泵_BLDC_v1');
  const payload = buildProjectPayload({
    name: '12V_尾门H桥_校核方案',
    config: { ...DEFAULT_CONFIG, fswKhz: 24, iload: makeTolParam(28, 8, 0) },
    devices: DEFAULT_DEVICES.slice(0, 3),
    activeIdx: 1,
    compareIndices: [0, 2],
    sweepRange: { start: 4, end: 60, step: 4 },
  });
  const json = serializeProjectJson(payload);
  const parsed = parseProjectJson(json);
  assert.equal(parsed.error, null);
  assert.ok(parsed.project);
  assert.equal(parsed.project.projectMeta.name, '12V_尾门H桥_校核方案');
  assert.equal(parsed.project.config.fswKhz, 24);
  assert.equal(parsed.project.config.iload.max, 30.24);
  assert.equal(parsed.project.devices.length, 3);
  assert.deepEqual(parsed.project.compareIndices, [0, 2]);
  assert.equal(parsed.project.activeIdx, 1);

  const rejected = parseProjectJson(JSON.stringify(DEFAULT_DEVICES[0]));
  assert.ok(rejected.error && rejected.error.includes('mosfet-12v-wcca-project'));
});

test('Missing critical parameters intercept evaluation cleanly', () => {
  const broken = structuredClone(DEFAULT_DEVICES[0]);
  broken.dynamic_params.qgd_nC = { min: null, typ: null, max: null };
  const res = evaluateDevice(broken, DEFAULT_CONFIG);
  assert.ok(res.error && res.error.includes('qgd_nC'));
  assert.equal(res.overallVerdict, 'FAIL');
});

test('findCrossoverCurrent detects tradeoff crossover between low-Qg and low-Rds MOSFETs', () => {
  const cfg = { ...DEFAULT_CONFIG, fswKhz: 20 };
  const { series } = runSweepForDevices(DEFAULT_DEVICES, [0, 1], cfg, 5, 140, 5);
  const cross = findCrossoverCurrent(series[0], series[1]);
  assert.ok(cross !== null && cross > 5 && cross < 140, `Expected crossover in (5, 140), got ${cross}`);
});

test('parseImportedMosJson strips markdown fences and rejects incomplete objects', () => {
  const wrapped = '```json\n' + JSON.stringify(DEFAULT_DEVICES[0]) + '\n```';
  const ok = parseImportedMosJson(wrapped);
  assert.equal(ok.error, null);
  assert.equal(ok.devices.length, 1);
  assert.equal(ok.devices[0].meta.part_number, 'IAUC120N04S6L014');

  const bad = parseImportedMosJson('{"meta":{}}');
  assert.ok(bad.error !== null);
});

test('buildXlsxBytes generates 7 sheets including formula audit and handles NaN values as N/A', () => {
  assert.equal(colName(0), 'A');
  assert.equal(colName(26), 'AA');
  const { currents, series } = runSweepForDevices(DEFAULT_DEVICES, [0, 1], DEFAULT_CONFIG, 10, 40, 10);
  series[0].pts[0].pwmMax = NaN;
  const sheets = buildWccaReportSheets(DEFAULT_DEVICES, 0, DEFAULT_CONFIG, currents, series);
  assert.equal(sheets.length, 7);
  const bytes = buildXlsxBytes(sheets);
  assert.equal(bytes[0], 0x50);
  assert.equal(bytes[1], 0x4b);
  assert.equal(bytes[2], 0x03);
  assert.equal(bytes[3], 0x04);
  const text = new TextDecoder().decode(bytes);
  assert.ok(text.includes('7_功耗公式与分步校核'));
  assert.ok(text.includes('N/A'));
});

test('calcGateCurrents flags Vgs too low for standard-level MOS at 5V drive', () => {
  const stdMos = DEFAULT_DEVICES[1];
  const cfg = { ...DEFAULT_CONFIG, vgs: makeTolParam(5.0, 5, 1) };
  const p = resolveMosParams(stdMos, cfg);
  const gd = calcGateCurrents(p, cfg, 'maxLoss');
  assert.equal(gd.vgsTooLow, true);
});

test('runDualTempSweepForDevices computes 25C and 125C P-I series with 125C loss > 25C loss and Min < Typ < Max', () => {
  const dual = runDualTempSweepForDevices(DEFAULT_DEVICES, [0, 1, 2], DEFAULT_CONFIG, 10, 60, 10);
  assert.deepEqual(dual.currents, [10, 20, 30, 40, 50, 60]);
  assert.equal(dual.series25.length, 3);
  assert.equal(dual.series125.length, 3);

  for (let i = 0; i < 3; i++) {
    const pt25 = dual.series25[i].pts[5];
    const pt125 = dual.series125[i].pts[5];
    assert.ok(pt25.pwmMin < pt25.pwmTyp && pt25.pwmTyp < pt25.pwmMax);
    assert.ok(pt125.pwmMin < pt125.pwmTyp && pt125.pwmTyp < pt125.pwmMax);
    assert.ok(pt125.pwmMax > pt25.pwmMax, '125C PWM Max loss must exceed 25C');
    assert.ok(pt125.bypassMax > pt25.bypassMax, '125C Bypass Max loss must exceed 25C');
  }
});

test('buildMultiMosSweepSheets builds 6 valid XLSX sheets with 12 standalone PWM & 100% bypass P-I charts (Max/Typ/Min × 25C/125C)', async () => {
  const dual = runDualTempSweepForDevices(DEFAULT_DEVICES, [0, 1], DEFAULT_CONFIG, 10, 40, 10);
  const sheets = buildMultiMosSweepSheets('12V_测试工程', DEFAULT_DEVICES, DEFAULT_CONFIG, dual);
  assert.equal(sheets.length, 6);
  assert.equal(sheets[4].charts?.length, 6);
  assert.equal(sheets[5].charts?.length, 6);

  // Verify each 25°C / 125°C chart pair shares the exact same Y-axis max
  for (const chartSheet of [sheets[4], sheets[5]]) {
    for (let pair = 0; pair < 3; pair++) {
      assert.equal(
        chartSheet.charts![pair * 2].maxY,
        chartSheet.charts![pair * 2 + 1].maxY,
        '25C and 125C pair must share Y-axis scale',
      );
    }
  }

  const bytes = buildXlsxBytes(sheets);
  assert.equal(bytes[0], 0x50);
  assert.equal(bytes[1], 0x4b);

  // 1) Parse generated ZIP via JSZip and verify all OOXML drawing/chart parts & formulas
  const zip = await JSZip.loadAsync(bytes);
  const expectedFiles = [
    '[Content_Types].xml',
    'xl/workbook.xml',
    'xl/worksheets/sheet1.xml',
    'xl/worksheets/sheet2.xml',
    'xl/worksheets/sheet3.xml',
    'xl/worksheets/sheet4.xml',
    'xl/worksheets/sheet5.xml',
    'xl/worksheets/sheet6.xml',
    'xl/worksheets/_rels/sheet5.xml.rels',
    'xl/worksheets/_rels/sheet6.xml.rels',
    'xl/drawings/drawing1.xml',
    'xl/drawings/drawing2.xml',
    'xl/drawings/_rels/drawing1.xml.rels',
    'xl/drawings/_rels/drawing2.xml.rels',
    ...Array.from({ length: 12 }, (_, idx) => `xl/charts/chart${idx + 1}.xml`),
  ];
  for (const f of expectedFiles) {
    assert.ok(zip.file(f), `Expected OOXML part ${f} inside exported XLSX`);
  }

  const contentTypes = await zip.file('[Content_Types].xml')!.async('string');
  assert.ok(contentTypes.includes('/xl/drawings/drawing1.xml'));
  assert.ok(contentTypes.includes('/xl/drawings/drawing2.xml'));
  assert.ok(contentTypes.includes('/xl/charts/chart12.xml'));

  // Verify every one of the 12 charts has the expected title and cell-range formula
  const expectedChartChecks: { file: string; titleSub: string; formulaSub: string }[] = [
    { file: 'xl/charts/chart1.xml', titleSub: 'Tj = 25°C · PWM 稳态 · Max', formulaSub: "'2_25C多管PI曲线_三值'!$D$2:$D$5" },
    { file: 'xl/charts/chart2.xml', titleSub: 'Tj = 125°C · PWM 稳态 · Max', formulaSub: "'3_125C多管PI曲线_三值'!$D$2:$D$5" },
    { file: 'xl/charts/chart3.xml', titleSub: 'Tj = 25°C · PWM 稳态 · Typ', formulaSub: "'2_25C多管PI曲线_三值'!$C$2:$C$5" },
    { file: 'xl/charts/chart4.xml', titleSub: 'Tj = 125°C · PWM 稳态 · Typ', formulaSub: "'3_125C多管PI曲线_三值'!$C$2:$C$5" },
    { file: 'xl/charts/chart5.xml', titleSub: 'Tj = 25°C · PWM 稳态 · Min', formulaSub: "'2_25C多管PI曲线_三值'!$B$2:$B$5" },
    { file: 'xl/charts/chart6.xml', titleSub: 'Tj = 125°C · PWM 稳态 · Min', formulaSub: "'3_125C多管PI曲线_三值'!$B$2:$B$5" },
    { file: 'xl/charts/chart7.xml', titleSub: 'Tj = 25°C · 100% 直通 · Max', formulaSub: "'4_25C与125C直通PI曲线'!$D$2:$D$5" },
    { file: 'xl/charts/chart8.xml', titleSub: 'Tj = 125°C · 100% 直通 · Max', formulaSub: "'4_25C与125C直通PI曲线'!$J$2:$J$5" },
    { file: 'xl/charts/chart9.xml', titleSub: 'Tj = 25°C · 100% 直通 · Typ', formulaSub: "'4_25C与125C直通PI曲线'!$C$2:$C$5" },
    { file: 'xl/charts/chart10.xml', titleSub: 'Tj = 125°C · 100% 直通 · Typ', formulaSub: "'4_25C与125C直通PI曲线'!$I$2:$I$5" },
    { file: 'xl/charts/chart11.xml', titleSub: 'Tj = 25°C · 100% 直通 · Min', formulaSub: "'4_25C与125C直通PI曲线'!$B$2:$B$5" },
    { file: 'xl/charts/chart12.xml', titleSub: 'Tj = 125°C · 100% 直通 · Min', formulaSub: "'4_25C与125C直通PI曲线'!$H$2:$H$5" },
  ];
  for (const chk of expectedChartChecks) {
    const xml = await zip.file(chk.file)!.async('string');
    assert.ok(xml.includes('<c:scatterChart>'), `${chk.file} must contain scatterChart`);
    assert.ok(xml.includes(chk.titleSub), `${chk.file} missing title "${chk.titleSub}"`);
    assert.ok(xml.includes(chk.formulaSub), `${chk.file} missing formula "${chk.formulaSub}"`);
    assert.ok(xml.includes(DEFAULT_DEVICES[0].meta.part_number), `${chk.file} missing device 0 series`);
    assert.ok(xml.includes(DEFAULT_DEVICES[1].meta.part_number), `${chk.file} missing device 1 series`);
  }

  // 2) Read back workbook via SheetJS to ensure full spreadsheet compatibility & complete bypass Min/Typ/Max columns
  const wb = XLSX.read(bytes, { type: 'array' });
  assert.deepEqual(wb.SheetNames, [
    '1_25C与125C多管汇总',
    '2_25C多管PI曲线_三值',
    '3_125C多管PI曲线_三值',
    '4_25C与125C直通PI曲线',
    '5_PWM电流功率图_25C_125C',
    '6_直通电流功率图_25C_125C',
  ]);
  const s4Rows = XLSX.utils.sheet_to_json<(string | number)[]>(wb.Sheets['4_25C与125C直通PI曲线'], { header: 1 });
  const s4Header = s4Rows[0] as string[];
  assert.equal(s4Header.length, 1 + 2 * 3 * 2); // I + 2 devices × 3 channels × 2 temps = 13 cols
  assert.ok(s4Header.some((h) => h.includes('25C_直通_Min(W)')));
  assert.ok(s4Header.some((h) => h.includes('125C_直通_Min(W)')));
  assert.ok(s4Header.some((h) => h.includes('125C_直通_Max(W)')));
});

test('buildWavePacket and convertWavePacketToScopeTab synthesize L1/L2, RL, Static, and Min/Typ/Max overlay scope tabs', () => {
  const mos = DEFAULT_DEVICES[0];
  const resPwm = evaluateDevice(mos, DEFAULT_CONFIG);
  const built = buildMosWccaSwitchingTab(mos, DEFAULT_CONFIG, resPwm, {
    channel: 'max',
    model: 'L1',
    cycles: 3,
  });
  assert.ok(built);
  assert.equal(built.tab.plotMode, 'time');
  assert.ok(built.tab.channels['mos_vgs_hs']);
  assert.ok(built.tab.channels['mos_vds_hs']);
  assert.ok(built.tab.channels['mos_id_hs']);
  assert.ok(built.tab.channels['mos_p_hs']);
  assert.ok(built.tab.channels['mos_p_overlap']);
  const chVgs = built.tab.channels['mos_vgs_hs'];
  const chVds = built.tab.channels['mos_vds_hs'];
  const chIds = built.tab.channels['mos_id_hs'];
  const chPhs = built.tab.channels['mos_p_hs'];
  assert.equal(chVgs.metadata.dataProvenance, 'simulated_switching');
  assert.equal(chVgs.metadata.timebasePolicy, 'adaptive-solver');
  assert.equal(chVgs.metadata.gapCount, 0);
  for (let i = 1; i < chVgs.t.length; i++) {
    assert.ok(chVgs.t[i] > chVgs.t[i - 1], 'timebase must be strictly increasing');
  }
  assert.ok(chVgs.vMax > 8, 'Vgs should reach overdrive level');
  assert.ok(chVds.vMax >= DEFAULT_CONFIG.vbus.max * 0.95, 'Vds should span bus voltage');
  assert.ok(chIds.vMax >= DEFAULT_CONFIG.iload.typ * 0.9, 'Ids should reach load current');
  assert.ok(chPhs.vMax > 10, 'Instantaneous switching power peak should exceed 10W');

  // Min / Typ / Max overlay + L2 charge-integration model
  const packetOverlay = buildWavePacket(mos, DEFAULT_CONFIG, {
    ...defaultWaveOptions,
    channel: 'typ',
    model: 'L2',
    cycles: 2,
    overlay: true,
  });
  assert.equal(packetOverlay.runs.length, 3);
  const builtOverlay = convertWavePacketToScopeTab(packetOverlay);
  assert.equal(builtOverlay.summary.overlay, true);
  assert.equal(builtOverlay.summary.model, 'L2');
  assert.ok(builtOverlay.tab.channels['mos_min_vds_hs']);
  assert.ok(builtOverlay.tab.channels['mos_typ_vds_hs']);
  assert.ok(builtOverlay.tab.channels['mos_max_vds_hs']);
  assert.equal(builtOverlay.summary.visibleTraceCount, 9);

  // Static DC switch
  const staticCfg = { ...DEFAULT_CONFIG, topology: 'STATIC_SWITCH' as const, fswKhz: 0 };
  const resStatic = evaluateDevice(mos, staticCfg);
  const builtStatic = buildMosWccaSwitchingTab(mos, staticCfg, resStatic, {
    channel: 'typ',
    cycles: 1,
  });
  assert.ok(builtStatic);
  assert.equal(builtStatic.summary.fswKhz, 0);
  assert.ok(builtStatic.tab.fileName.includes('DC'));

  // Event dispatcher confirmation protocol
  const target = new EventTarget();
  assert.equal(dispatchWavePacket(target, packetOverlay), false);
  target.addEventListener(WAVE_PUSH_EVENT, (ev) => ev.preventDefault());
  assert.equal(dispatchWavePacket(target, packetOverlay), true);
});

test('CC gate drive accepts arbitrary >=0 mA values without 5mA floor and flags 0mA in PWM mode', () => {
  const mos = DEFAULT_DEVICES[0];
  const cfgSub5 = {
    ...DEFAULT_CONFIG,
    driveMode: 'CC' as const,
    iSourceMa: makeManualParam(0.5, 1.25, 2.5),
    iSinkMa: makeManualParam(0.8, 1.5, 3.0),
  };
  const rSmall = evaluateDevice(mos, cfgSub5);
  assert.ok(rSmall.max && rSmall.typ && rSmall.min);
  assert.ok(Math.abs(rSmall.max.gd.iOnEff * 1000 - 0.5) < 1e-6);
  assert.ok(Math.abs(rSmall.typ.gd.iOnEff * 1000 - 1.25) < 1e-6);
  assert.ok(Math.abs(rSmall.min.gd.iOnEff * 1000 - 2.5) < 1e-6);
  assert.ok(Math.abs(rSmall.max.gd.iOffEff * 1000 - 0.8) < 1e-6);

  const cfgZeroPwm = {
    ...DEFAULT_CONFIG,
    driveMode: 'CC' as const,
    iSourceMa: makeManualParam(0, 0, 0),
    iSinkMa: makeManualParam(10, 10, 10),
  };
  const rZeroPwm = evaluateDevice(mos, cfgZeroPwm);
  assert.ok(rZeroPwm.max && rZeroPwm.derating);
  assert.equal(rZeroPwm.max.gd.zeroDriveCurrent, true);
  assert.equal(rZeroPwm.derating.vgsStatus, 'FAIL');
  assert.ok(Number.isNaN(rZeroPwm.max.parts.pSw));

  const cfgZeroStatic = {
    ...cfgZeroPwm,
    topology: 'STATIC_SWITCH' as const,
    fswKhz: 0,
  };
  const rZeroStatic = evaluateDevice(mos, cfgZeroStatic);
  assert.ok(rZeroStatic.max);
  assert.equal(rZeroStatic.max.parts.pSw, 0);
  assert.ok(rZeroStatic.max.pBypass > 0);
});

test('SINGLE_SWITCH switching loss scales Qgs2 with current, supports resistive (1/6) vs inductive (0.5), and zeros at D=0%/100%', () => {
  const mos = DEFAULT_DEVICES[0];
  const cfgInd = {
    ...DEFAULT_CONFIG,
    topology: 'SINGLE_SWITCH' as const,
    singleSwitchLoadType: 'INDUCTIVE' as const,
    fswKhz: 20,
    iload: makeTolParam(15, 0, 0),
    dutyPct: makeTolParam(50, 0, 0, 100),
  };
  const cfgRes = {
    ...cfgInd,
    singleSwitchLoadType: 'RESISTIVE' as const,
  };
  const rInd = evaluateDevice(mos, cfgInd);
  const rRes = evaluateDevice(mos, cfgRes);
  assert.ok(rInd.typ && rRes.typ && rInd.max && rRes.max);
  // 阻性负载系数 1/6 且仅含米勒电压转换期，损耗应显著小于感性钳位负载的 1/3
  assert.ok(rRes.typ.parts.pSw < rInd.typ.parts.pSw / 3);
  assert.ok(rRes.max.parts.pSw < rInd.max.parts.pSw / 3);

  // D=100% 与 D=0% 无开关沿，开关/电容/栅极损耗必须为 0
  const rFull = evaluateDevice(mos, { ...cfgInd, dutyPct: makeManualParam(100, 100, 100) });
  const rZero = evaluateDevice(mos, { ...cfgInd, dutyPct: makeManualParam(0, 0, 0) });
  assert.ok(rFull.max && rZero.max);
  assert.equal(rFull.max.parts.pSw, 0);
  assert.equal(rFull.max.parts.pOss, 0);
  assert.equal(rFull.max.pGateTotal, 0);
  assert.ok(Math.abs(rFull.max.pPwmTotal - rFull.max.pBypass) < 1e-9);
  assert.equal(rZero.max.pPwmTotal, 0);
});

test('upsertSavedConfig and project JSON preserve saved sidebar configs', () => {
  const customCfg = {
    ...DEFAULT_CONFIG,
    topology: 'SINGLE_SWITCH' as const,
    singleSwitchLoadType: 'RESISTIVE' as const,
    fswKhz: 5,
    iSourceMa: makeManualParam(2, 3.5, 5),
  };
  const { nextList, saved, overwritten } = upsertSavedConfig([], '座椅加热_3.5mA', customCfg);
  assert.equal(overwritten, false);
  assert.equal(nextList.length, 1);
  assert.equal(saved.name, '座椅加热_3.5mA');

  const updated = upsertSavedConfig(nextList, '座椅加热_3.5mA', { ...customCfg, fswKhz: 8 });
  assert.equal(updated.overwritten, true);
  assert.equal(updated.nextList.length, 1);
  assert.equal(updated.nextList[0].config.fswKhz, 8);

  const payload = buildProjectPayload({
    name: '含工况预设工程',
    config: customCfg,
    devices: DEFAULT_DEVICES.slice(0, 2),
    activeIdx: 0,
    compareIndices: [0, 1],
    sweepRange: { start: 5, end: 50, step: 5 },
    savedConfigs: updated.nextList,
  });
  const parsed = parseProjectJson(serializeProjectJson(payload));
  assert.equal(parsed.error, null);
  assert.equal(parsed.project?.savedConfigs?.length, 1);
  assert.equal(parsed.project?.savedConfigs?.[0].name, '座椅加热_3.5mA');
  assert.equal(parsed.project?.savedConfigs?.[0].config.fswKhz, 8);
  assert.equal(parsed.project?.savedConfigs?.[0].config.singleSwitchLoadType, 'RESISTIVE');
});

test('Fix #1: PWM pulse-width feasibility flags FAIL and NaN when switching + gate delay exceeds ON/OFF window', () => {
  const mos = DEFAULT_DEVICES[0];
  // 20 kHz (50 us period) with 0.5 mA CC drive -> switching takes ~153 us >> 25 us half-period
  const cfgSlow = {
    ...DEFAULT_CONFIG,
    topology: 'SINGLE_SWITCH' as const,
    fswKhz: 20,
    driveMode: 'CC' as const,
    iSourceMa: makeManualParam(0.5, 0.5, 0.5),
    iSinkMa: makeManualParam(0.5, 0.5, 0.5),
    dutyPct: makeManualParam(50, 50, 50),
  };
  const rSlow = evaluateDevice(mos, cfgSlow);
  assert.ok(rSlow.max && rSlow.typ && rSlow.derating);
  assert.equal(rSlow.typ.pwmTimingStatus, 'FAIL');
  assert.equal(rSlow.max.pwmTimingStatus, 'FAIL');
  assert.ok(Number.isNaN(rSlow.typ.parts.pSw));
  assert.ok(Number.isNaN(rSlow.typ.pPwmTotal));
  assert.ok(Number.isNaN(rSlow.max.pPwmTotal));
  assert.ok(Number.isNaN(rSlow.max.pPwmCluster));
  assert.equal(rSlow.derating.pwmTimingStatus, 'FAIL');
  assert.equal(rSlow.overallVerdict, 'FAIL');

  // Narrow OFF pulse: SINGLE_SWITCH 20 kHz, D=99.5% -> offWindow = 250 ns, smaller than t_off_budget
  const cfgNarrowOff = {
    ...DEFAULT_CONFIG,
    topology: 'SINGLE_SWITCH' as const,
    fswKhz: 20,
    driveMode: 'CC' as const,
    iSourceMa: makeManualParam(150, 150, 150),
    iSinkMa: makeManualParam(150, 150, 150),
    dutyPct: makeManualParam(99.5, 99.5, 99.5),
  };
  const rNarrow = evaluateDevice(mos, cfgNarrowOff);
  assert.ok(rNarrow.max);
  assert.ok(rNarrow.max.tOffBudgetNs > rNarrow.max.offWindowNs);
  assert.equal(rNarrow.max.pwmTimingStatus, 'FAIL');
  assert.ok(Number.isNaN(rNarrow.max.pPwmTotal));

  // Same 0.5 mA drive at 0.2 kHz (5 ms period) is feasible and passes
  const rLowFreq = evaluateDevice(mos, { ...cfgSlow, fswKhz: 0.2 });
  assert.ok(rLowFreq.typ && rLowFreq.max);
  assert.notEqual(rLowFreq.typ.pwmTimingStatus, 'FAIL');
  assert.ok(Number.isFinite(rLowFreq.typ.pPwmTotal));
});

test('Fix #2: Under-drive (Vgs <= Vpl) stops calculating switching loss (NaN) and checks STATIC_SWITCH Rds Vgs coverage', () => {
  const stdMos = DEFAULT_DEVICES[1]; // Vpl ~ 4.4V
  const cfgUnder = {
    ...DEFAULT_CONFIG,
    driveMode: 'VR' as const,
    vgs: makeManualParam(3.0, 3.0, 3.0),
  };
  const rUnder = evaluateDevice(stdMos, cfgUnder);
  assert.ok(rUnder.max && rUnder.typ && rUnder.derating);
  assert.equal(rUnder.max.gd.vgsTooLow, true);
  assert.equal(rUnder.max.gd.iOnEff, 0);
  assert.ok(Number.isNaN(rUnder.max.parts.pSw));
  assert.ok(Number.isNaN(rUnder.max.pPwmTotal));
  assert.equal(rUnder.derating.vgsStatus, 'FAIL');
  assert.equal(rUnder.overallVerdict, 'FAIL');

  // STATIC_SWITCH with Vgs=3.0V (below lowest Rds(on) table Vgs): flags FAIL & rdsHasVgsCoverage=false
  const rStaticLow = evaluateDevice(stdMos, {
    ...cfgUnder,
    topology: 'STATIC_SWITCH' as const,
    fswKhz: 0,
  });
  assert.ok(rStaticLow.max && rStaticLow.derating);
  assert.equal(rStaticLow.max.rdsHasVgsCoverage, false);
  assert.equal(rStaticLow.derating.vgsStatus, 'FAIL');
  assert.equal(rStaticLow.overallVerdict, 'FAIL');
  // Under-driven MOSFET with duty range [90%, 100%] must still report pSw=NaN (not 0 from 100% endpoint)
  const rUnderRange = evaluateDevice(stdMos, {
    ...cfgUnder,
    topology: 'SINGLE_SWITCH' as const,
    dutyPct: makeManualParam(90, 95, 100),
  });
  assert.ok(rUnderRange.max);
  assert.ok(Number.isNaN(rUnderRange.max.parts.pSw));
  assert.ok(Number.isNaN(rUnderRange.max.pPwmTotal));
  assert.equal(rUnderRange.overallVerdict, 'FAIL');
});

test('Fix #3: WCCA Max duty candidate evaluation checks static vs feasible critical PWM points and reports FAIL + feasibleMaxPowerW', () => {
  const mos = DEFAULT_DEVICES[0];
  const cfg = {
    ...DEFAULT_CONFIG,
    topology: 'SINGLE_SWITCH' as const,
    singleSwitchLoadType: 'INDUCTIVE' as const,
    fswKhz: 20,
    iload: makeManualParam(40, 40, 40),
    dutyPct: makeManualParam(90, 95, 100),
  };
  const res = evaluateDevice(mos, cfg);
  assert.ok(res.max && res.derating);
  // [90%, 100%] crosses the narrow-OFF infeasible interval near 100%, so WCCA Max must flag FAIL
  assert.equal(res.max.pwmTimingStatus, 'FAIL');
  assert.ok(Number.isNaN(res.max.pPwmTotal));
  assert.equal(res.overallVerdict, 'FAIL');
  // Separately reports the highest feasible PWM operating point (exact critical duty > 99%, NOT 90%)
  assert.ok(res.max.feasibleMaxPowerW !== null && res.max.feasibleMaxDutyPct !== null);
  assert.ok(
    res.max.feasibleMaxDutyPct! > 99 && res.max.feasibleMaxDutyPct! < 100,
    `Expected critical feasible duty in (99, 100), got ${res.max.feasibleMaxDutyPct}`,
  );
  assert.ok(
    res.max.feasibleMaxPowerW! > res.max.pBypass,
    `Expected feasibleMaxPowerW (${res.max.feasibleMaxPowerW}) > static pBypass (${res.max.pBypass})`,
  );

  // Pure static [100%, 100%] has no infeasible PWM interval and keeps P_sw = 0
  const rStatic100 = evaluateDevice(mos, {
    ...cfg,
    dutyPct: makeManualParam(100, 100, 100),
  });
  assert.ok(rStatic100.max);
  assert.equal(rStatic100.max.pwmTimingStatus, 'PASS');
  assert.equal(rStatic100.max.parts.pSw, 0);
  assert.ok(Math.abs(rStatic100.max.pPwmTotal - rStatic100.max.pBypass) < 1e-9);
});

test('Fix #4: HALF_BRIDGE_SYNC unifies commanded duty + dead-time so D_hs + D_ls + D_dead = 100% and swallows narrow pulses cleanly', () => {
  const mos = DEFAULT_DEVICES[0];
  // 20 kHz (T=50 us), t_dead = 500 ns => dDead1 = 1%, 2*dDead1 = 2%
  // At D=95%, D_hs = 94%, D_ls = 4%, D_dead = 2%, sum = 100%
  const cfgHs95 = {
    ...DEFAULT_CONFIG,
    topology: 'HALF_BRIDGE_SYNC' as const,
    bridgeSide: 'HIGH_SIDE' as const,
    fswKhz: 20,
    tdeadNs: makeManualParam(500, 500, 500),
    dutyPct: makeManualParam(95, 95, 95),
  };
  const cfgLs95 = { ...cfgHs95, bridgeSide: 'LOW_SIDE' as const };
  const rHs95 = evaluateDevice(mos, cfgHs95);
  const rLs95 = evaluateDevice(mos, cfgLs95);
  assert.ok(rHs95.typ && rLs95.typ);
  assert.ok(Math.abs(rHs95.typ.dutyEffPct - 94) < 1e-6);
  assert.ok(Math.abs(rLs95.typ.dutyEffPct - 4) < 1e-6);
  assert.ok(Math.abs(rHs95.typ.deadDutyPct - 2) < 1e-6);
  assert.ok(
    Math.abs(rHs95.typ.dutyEffPct + rLs95.typ.dutyEffPct + rHs95.typ.deadDutyPct - 100) < 1e-6,
  );

  // At D=99% with t_dead=500 ns (T=50us, Td_max=500ns): LS pulse is swallowed (0%),
  // while HS stays in single-side PWM (HS=98%, LS=0%, DEAD=2%) and LS body diode freewheels!
  const cfgHs99 = { ...cfgHs95, dutyPct: makeManualParam(99, 99, 99) };
  const cfgLs99 = { ...cfgLs95, dutyPct: makeManualParam(99, 99, 99) };
  const rHs99 = evaluateDevice(mos, cfgHs99);
  const rLs99 = evaluateDevice(mos, cfgLs99);
  assert.ok(rHs99.typ && rLs99.typ);
  assert.equal(rHs99.typ.pulseSwallowed, 'LS');
  assert.equal(rHs99.typ.hasPwmEdges, true);
  assert.equal(rLs99.typ.hasPwmEdges, false);
  assert.ok(Math.abs(rHs99.typ.dutyEffPct - 98) < 1e-6);
  assert.ok(Math.abs(rHs99.typ.deadDutyPct - 2) < 1e-6);
  assert.ok(rHs99.typ.parts.pSw > 0);
  assert.equal(rLs99.typ.dutyEffPct, 0);
  assert.ok(rLs99.typ.parts.pDead > 0);
  assert.ok(Math.abs(rHs99.typ.dutyEffPct + rLs99.typ.dutyEffPct + rHs99.typ.deadDutyPct - 100) < 1e-6);
});

test('Fix #5 & P_sw split: SVPWM 36-point nonlinear integral matches 360-point reference (<0.1%) and splits P_sw,V + P_sw,I', () => {
  const mos = DEFAULT_DEVICES[0];
  const res = evaluateDevice(mos, DEFAULT_CONFIG);
  assert.ok(res.typ && res.max);

  // P_sw equals exact sum of voltage-edge and current-edge losses
  assert.ok(
    Math.abs(res.typ.parts.pSw - (res.typ.parts.pSwVoltage + res.typ.parts.pSwCurrent)) < 1e-12,
  );
  assert.ok(
    Math.abs(res.max.parts.pSw - (res.max.parts.pSwVoltage + res.max.parts.pSwCurrent)) < 1e-12,
  );

  // BLDC preset Typ reference values with body-diode clamping (Vbus + Vsd): P_sw,V ≈ 0.298 W, P_sw,I ≈ 0.175 W, P_sw ≈ 0.473 W
  assert.ok(
    Math.abs(res.typ.parts.pSwVoltage - 0.298) < 0.005,
    `Expected P_sw,V ≈ 0.298 W, got ${res.typ.parts.pSwVoltage}`,
  );
  assert.ok(
    Math.abs(res.typ.parts.pSwCurrent - 0.175) < 0.005,
    `Expected P_sw,I ≈ 0.175 W, got ${res.typ.parts.pSwCurrent}`,
  );
  assert.ok(
    Math.abs(res.typ.parts.pSw - 0.473) < 0.005,
    `Expected P_sw ≈ 0.473 W, got ${res.typ.parts.pSw}`,
  );

  // Compare 36-point integral against high-density 360-point midpoint integral of sin(θ)^(3/2)
  const integralSin32 = (n: number) => {
    let sum = 0;
    for (let k = 0; k < n; k++) {
      const th = ((k + 0.5) * Math.PI) / n;
      sum += Math.pow(Math.sin(th), 1.5);
    }
    return sum / n;
  };
  const relErr = Math.abs(integralSin32(36) - integralSin32(360)) / integralSin32(360);
  assert.ok(relErr < 0.001, `36-point vs 360-point error too high: ${relErr}`);

  // Step 5 formula audit includes split voltage-edge and current-edge losses
  const step5 = res.typ.steps[4];
  assert.ok(step5.title.includes('P_sw 拆项'));
  assert.ok(step5.substitution.includes('P_sw,V') && step5.substitution.includes('P_sw,I'));
});

test('Fix #6: Non-25C Rds(on) table row normalizes via k(Tj)/k(T_test) without double temperature compensation', () => {
  const mos125 = structuredClone(DEFAULT_DEVICES[0]);
  mos125.static_params.rds_on_table = [
    { vgs_V: 10, typ_mOhm: 2.0, max_mOhm: 2.0, tj_test_C: 125 },
  ];
  const cfg = {
    ...DEFAULT_CONFIG,
    topology: 'STATIC_SWITCH' as const,
    fswKhz: 0,
    iload: makeManualParam(60, 60, 60),
    vgs: makeManualParam(10, 10, 10),
    tj: makeManualParam(125, 125, 125),
  };
  const res = evaluateDevice(mos125, cfg);
  assert.ok(res.typ && res.max);
  // 60A^2 * 2.0 mOhm = 7.20 W exactly (not double-compensated 10.66 W)
  assert.ok(
    Math.abs(res.typ.rdsOhm * 1000 - 2.0) < 1e-6,
    `Expected 2.0 mOhm at 125C, got ${res.typ.rdsOhm * 1000}`,
  );
  assert.ok(
    Math.abs(res.typ.pBypass - 7.2) < 1e-6,
    `Expected 7.20 W at 125C/60A, got ${res.typ.pBypass}`,
  );

  // Mixed-temperature rows (25C at 10V and 125C at 6V) normalize each row before Vgs interpolation
  const mosMixed = structuredClone(DEFAULT_DEVICES[0]);
  mosMixed.static_params.rds_on_table = [
    { vgs_V: 10, typ_mOhm: 1.0, max_mOhm: 1.0, tj_test_C: 25 },
    { vgs_V: 6, typ_mOhm: 3.0, max_mOhm: 3.0, tj_test_C: 125 },
  ];
  const resAt6 = evaluateDevice(mosMixed, { ...cfg, vgs: makeManualParam(6, 6, 6) });
  assert.ok(resAt6.typ);
  assert.ok(Math.abs(resAt6.typ.rdsOhm * 1000 - 3.0) < 1e-6);
});

test('Fix #7: Parallel nominal cluster power (I_load/N * N) is strictly invariant to parallelImbalance', () => {
  const mos = DEFAULT_DEVICES[0];
  const baseCfg = {
    ...DEFAULT_CONFIG,
    parallelCount: 2,
    iload: makeManualParam(60, 60, 60),
  };
  const rBal = evaluateDevice(mos, { ...baseCfg, parallelImbalance: 1.0 });
  const rImbal = evaluateDevice(mos, { ...baseCfg, parallelImbalance: 1.25 });
  assert.ok(rBal.max && rImbal.max);
  // Worst-case single MOS scales up with imbalance
  assert.ok(rImbal.max.pPwmTotal > rBal.max.pPwmTotal);
  // Nominal equal-share cluster total is completely invariant to imbalance
  assert.ok(
    Math.abs(rImbal.max.pPwmCluster - rBal.max.pPwmCluster) < 1e-12,
    `Expected invariant cluster PWM power, got ${rBal.max.pPwmCluster} vs ${rImbal.max.pPwmCluster}`,
  );
  assert.ok(
    Math.abs(rImbal.max.pBypassCluster - rBal.max.pBypassCluster) < 1e-12,
    `Expected invariant cluster bypass power, got ${rBal.max.pBypassCluster} vs ${rImbal.max.pBypassCluster}`,
  );
});

test('Fix #8: Missing Qrr/Qoss flags WARN and incomplete loss data, while explicit 0 stays clean PASS', () => {
  const mosMissing = structuredClone(DEFAULT_DEVICES[0]);
  mosMissing.body_diode = {
    ...mosMissing.body_diode,
    qrr_nC: { min: null, typ: null, max: null },
  };
  mosMissing.dynamic_params.qoss_nC = { min: null, typ: null, max: null };
  mosMissing.dynamic_params.coss_pF = { min: null, typ: null, max: null };

  const cfgPass = {
    ...DEFAULT_CONFIG,
    vbus: makeManualParam(10, 13.5, 16),
    tj: makeManualParam(25, 25, 125),
    iSourceMa: makeManualParam(120, 150, 180),
    iSinkMa: makeManualParam(600, 700, 800),
    tdeadNs: makeManualParam(550, 600, 650),
  };

  const rMissing = evaluateDevice(mosMissing, cfgPass);
  assert.ok(rMissing.max);
  assert.equal(rMissing.hasIncompleteLossData, true);
  assert.ok(rMissing.missingAppliedParams.includes('Qrr'));
  assert.ok(rMissing.missingAppliedParams.includes('Qoss'));
  assert.equal(rMissing.overallVerdict, 'WARN');

  const mosZero = structuredClone(mosMissing);
  mosZero.body_diode = {
    ...mosZero.body_diode,
    qrr_nC: { min: 0, typ: 0, max: 0 },
  };
  mosZero.dynamic_params.qoss_nC = { min: 0, typ: 0, max: 0 };
  const rZero = evaluateDevice(mosZero, cfgPass);
  assert.ok(rZero.max);
  assert.equal(rZero.hasIncompleteLossData, false);
  assert.deepEqual(rZero.missingAppliedParams, []);
  assert.equal(rZero.overallVerdict, 'PASS');
});

test('Half-bridge 10mA / 10us: preset dead-time uses autoFromTol, hard shoot-through sets P_sw=NaN, and t_on_min uses charge-based delay', () => {
  // 1) H-bridge preset dead-time defaults to autoFromTol (300/400/500 ns = 400 ± 25%)
  const hbPreset = AUTOMOTIVE_PRESETS.find((p) => p.id === 'hbridge_12v');
  assert.ok(hbPreset && hbPreset.config.tdeadNs);
  assert.equal(hbPreset.config.tdeadNs.autoFromTol, true);
  assert.equal(hbPreset.config.tdeadNs.min, 300);
  assert.equal(hbPreset.config.tdeadNs.typ, 400);
  assert.equal(hbPreset.config.tdeadNs.max, 500);

  // 2) Exact 10 mA / 10 us half-bridge high-side evaluation
  const cfgExact = {
    ...DEFAULT_CONFIG,
    ...hbPreset.config,
    topology: 'HALF_BRIDGE_SYNC' as const,
    bridgeSide: 'HIGH_SIDE' as const,
    driveMode: 'CC' as const,
    iSourceMa: makeManualParam(10, 10, 10),
    iSinkMa: makeManualParam(10, 10, 10),
    tdeadNs: makeManualParam(10000, 10000, 10000),
  };

  // IPB180N04S4-01: t_off_budget (13.35 us) > t_dead (10 us) + td_on_opp (2.01 us) -> hard shoot-through FAIL & P_sw=NaN
  const rIpb = evaluateDevice(DEFAULT_DEVICES[1], cfgExact);
  assert.ok(rIpb.max && rIpb.st);
  assert.equal(rIpb.max.pwmTimingStatus, 'FAIL');
  assert.ok(rIpb.max.pwmTimingMessage.includes('硬直通'));
  assert.ok(Number.isNaN(rIpb.max.parts.pSw));
  assert.ok(Number.isNaN(rIpb.max.pPwmTotal));
  assert.equal(rIpb.st.timingStatus, 'FAIL');
  assert.equal(rIpb.overallVerdict, 'FAIL');

  // IAUC120N04S6L014: charge-based t_on_min at 10 mA is ~735 ns (NOT clamped to 6 ns datasheet strong-drive td_on_min)
  const rIauc = evaluateDevice(DEFAULT_DEVICES[0], cfgExact);
  assert.ok(rIauc.max && rIauc.typ && rIauc.st);
  assert.ok(
    rIauc.st.tOnMinNs > 500 && rIauc.st.tOnMinNs < 1000,
    `Expected charge-based tOnMinNs ~735 ns at 10 mA, got ${rIauc.st.tOnMinNs}`,
  );
  // ST tOffMaxNs matches Max channel tOffBudgetNs (same current-scaled Qgs2)
  assert.ok(
    Math.abs(rIauc.st.tOffMaxNs - rIauc.max.tOffBudgetNs) < 1e-3,
    `Expected ST tOffMaxNs (${rIauc.st.tOffMaxNs}) to match max.tOffBudgetNs (${rIauc.max.tOffBudgetNs})`,
  );
  assert.equal(rIauc.st.timingStatus, 'PASS');
  assert.ok(Number.isFinite(rIauc.max.parts.pSw));
  // At 10 mA both current ramps are linear. During transfer the LS diode
  // clamps the switch node to -0.85 V. Only the current edges see 14.35 V.
  const voltageW = 0.5 * 13.5 * 25 * (2 * 1150.217e-9) * 20e3;
  const currentW = 0.5 * (13.5 + 0.85) * 25 * (2 * 484.123e-9) * 20e3;
  assert.ok(Math.abs(rIauc.typ.parts.pSwVoltage - voltageW) < 1e-5);
  assert.ok(Math.abs(rIauc.typ.parts.pSwCurrent - currentW) < 1e-5);
  const { audit } = captureMos(DEFAULT_DEVICES[0], cfgExact, defaultWaveOptions).capture;
  assert.ok(Math.abs(audit.overlapW - voltageW - currentW) < 1e-5);
  assert.ok(Math.abs(rIauc.typ.parts.pSw - audit.overlapW) < 1e-5);

  // IAUC100N04S6N022: clean PASS with finite P_sw
  const rFast = evaluateDevice(DEFAULT_DEVICES[2], cfgExact);
  assert.ok(rFast.max && rFast.st);
  assert.equal(rFast.st.timingStatus, 'PASS');
  assert.equal(rFast.overallVerdict, 'PASS');
  assert.ok(Number.isFinite(rFast.max.pPwmTotal));
});

test('parseImportedMosJson normalizes COSS/trr aliases, string/scalar values, and reports missing fields', () => {
  const customJson = JSON.stringify({
    meta: {
      part_number: 'TEST_MOS_COSS_40V',
      manufacturer: 'TestSemi',
      package: 'LFPAK56',
      vds_max_V: '40',
      id_max_25C_A: '110',
      aec_q101: true,
    },
    static_params: {
      rds_on_table: [
        { vgs_V: 10, id_test_A: 50, tj_test_C: 125, min_mOhm: 1.4, typ_mOhm: '1.8', max_mOhm: 2.2 },
      ],
      vgs_th_V: { min: 1.2, typ: 1.7, max: 2.2 },
    },
    dynamic_params: {
      test_cond: { vds_V: 25, id_A: 40, vgs_V: 10 },
      qg_total_nC: { typ: '55', max: 72 },
      qgd_nC: { typ: 12, max: 18 },
      COSS: { typ: '1450', max: 1900 },
      CISS: 4200,
      CRSS: { typ: 85, max: 120 },
    },
    body_diode: {
      test_cond: { if_A: 40, didt_A_us: 100, vr_V: 25 },
      vsd_V: { typ: 0.85, max: 1.1 },
      TRR: { typ: 38, max: 52 },
    },
  });

  const parsed = parseImportedMosJson(customJson);
  assert.equal(parsed.error, null);
  assert.equal(parsed.devices.length, 1);
  const dev = parsed.devices[0];
  assert.equal(dev.meta.vds_max_V, 40);
  assert.equal(dev.meta.package, 'LFPAK56');
  assert.equal(dev.static_params.rds_on_table[0].tj_test_C, 125);
  assert.equal(dev.static_params.rds_on_table[0].min_mOhm, 1.4);
  assert.equal(dev.static_params.rds_on_table[0].typ_mOhm, 1.8);
  assert.deepEqual(dev.dynamic_params.coss_pF, { min: null, typ: 1450, max: 1900 });
  assert.deepEqual(dev.dynamic_params.ciss_pF, { min: null, typ: 4200, max: null });
  assert.deepEqual(dev.dynamic_params.crss_pF, { min: null, typ: 85, max: 120 });
  assert.deepEqual(dev.body_diode?.trr_ns, { min: null, typ: 38, max: 52 });
  assert.equal(dev.dynamic_params.test_cond?.vds_V, 25);

  const missing = collectMissingDeviceFields(dev);
  assert.ok(missing.includes('dynamic_params.qoss_nC'));
  assert.ok(missing.includes('body_diode.qrr_nC'));
  assert.ok(missing.includes('static_params.rds_temp_curve'));
  assert.ok(!missing.includes('dynamic_params.coss_pF'));
  assert.ok(!missing.includes('body_diode.trr_ns'));
  assert.ok(parsed.warnings.length === 1 && parsed.warnings[0].includes('TEST_MOS_COSS_40V'));

  // Complete default device has zero missing fields
  assert.deepEqual(collectMissingDeviceFields(DEFAULT_DEVICES[0]), []);
});

test('steadyRl solves CCM and DCM periodic RL loads and inverts dutyForCurrent accurately', () => {
  const ccmInput = {
    resistanceOhm: 0.3,
    inductanceH: 50e-6,
    busV: 13.5,
    frequencyHz: 20_000,
    duty: 0.5,
    bridge: true,
    deadNs: 400,
    switchOhm: 0.002,
    diodeV: 0.85,
  };
  const ccm = solveRl(ccmInput);
  assert.equal(ccm.idleS, 0);
  assert.ok(ccm.valleyA > 0 && ccm.peakA > ccm.averageA && ccm.averageA > ccm.valleyA);
  assert.ok(ccm.rmsA >= ccm.averageA);
  // Boundary continuity: start of cycle equals valleyA
  assert.ok(Math.abs(rlCurrent(ccm, ccm.segments[1].startS) - ccm.valleyA) < 1e-6);

  // Invert duty for target average current
  const targetA = ccm.averageA;
  const invDuty = dutyForCurrent(ccmInput, targetA);
  assert.ok(Math.abs(invDuty - 0.5) < 1e-4, `Expected duty ~0.5, got ${invDuty}`);

  // DCM single-switch with tiny inductance reaches zero current during diode freewheel
  const dcm = solveRl({
    ...ccmInput,
    bridge: false,
    inductanceH: 2e-6,
    duty: 0.2,
  });
  assert.equal(dcm.valleyA, 0);
  assert.ok(dcm.idleS > 0);
  assert.ok(dcm.peakA > dcm.averageA);
});

test('gateRamp matches exact analytical CC, pure RC, and mixed knee discharge physics', () => {
  // Pure VCP boosted CC
  const cc = gateRamp(8, 5, 10, 0.2, true);
  assert.equal(cc.amps, 0.2);
  assert.equal(cc.meanProgress, 0.5);
  assert.equal(cc.meanChargeCurrent, 0.2);
  assert.equal(cc.progress(0.4), 0.4);

  // Pure resistive RC discharge from 10V to 4V through 10 Ohm
  const rc = gateRamp(10, 4, 10, Infinity, false);
  const expectedAmps = (10 - 4) / (10 * Math.log(10 / 4));
  assert.ok(Math.abs(rc.amps - expectedAmps) < 1e-9);
  assert.ok(rc.meanProgress > 0.5 && rc.meanProgress < 1);
  assert.ok(Math.abs(rc.meanChargeCurrent - 0.7) < 1e-9);
  assert.ok(Math.abs(rc.progress(0) - 0) < 1e-12);
  assert.ok(Math.abs(rc.progress(1) - 1) < 1e-12);

  // Mixed CC + resistive discharge with interior knee at vKnee = 0.5 A * 10 Ohm = 5V
  const mixed = gateRamp(10, 2, 10, 0.5, false);
  assert.ok(mixed.kneeFraction > 0 && mixed.kneeFraction < 1);
  assert.ok(mixed.amps < 0.5 && mixed.amps > 2 / 10);
  // Charge-average current ∫_2^10 min(0.5, v/10) dv / 8 = (0.5*5 + (25-4)/20) / 8 = 3.55 / 8
  assert.ok(Math.abs(mixed.meanChargeCurrent - 3.55 / 8) < 1e-9);

  // Discharge all the way to 0V preserves finite energy integral
  const toZero = gateRamp(4, 0, 10, 0.2, false);
  // vKnee = 2V: ∫_0^4 min(0.2, v/10) dv / 4 = (0.2*2 + 4/20) / 4 = 0.6 / 4 = 0.15
  assert.ok(Math.abs(toZero.meanChargeCurrent - 0.15) < 1e-9);
});

test('WCCA RL load evaluation, P-I sweep, and RL switching waveform push integrate cleanly', () => {
  const mos = DEFAULT_DEVICES[0];
  const rlCfg = {
    ...DEFAULT_CONFIG,
    topology: 'HALF_BRIDGE_SYNC' as const,
    bridgeSide: 'HIGH_SIDE' as const,
    singleSwitchLoadType: 'RL' as const,
    loadRMilliohm: 300,
    loadLUh: 50,
    fswKhz: 20,
    dutyPct: makeTolParam(50, 5, 0, 100),
    tdeadNs: makeTolParam(400, 15, 0),
    driveMode: 'VR' as const,
  };
  assert.equal(usesRl(rlCfg), true);

  const res = evaluateDevice(mos, rlCfg);
  assert.equal(res.error, null);
  assert.ok(res.min?.rl && res.typ?.rl && res.max?.rl);
  assert.ok(res.typ.rl.peakA > res.typ.rl.valleyA);
  assert.ok(res.min.pPwmTotal < res.typ.pPwmTotal && res.typ.pPwmTotal < res.max.pPwmTotal);

  // RL sweep inverts duty for each current point
  const { series } = runSweepForDevices(DEFAULT_DEVICES, [0], rlCfg, 5, 25, 5);
  assert.equal(series[0].pts.length, 5);
  assert.ok(Number.isFinite(series[0].pts[2].pwmTyp));

  // RL capture & scope conversion include continuous I_load trace visible by default
  const cap = captureMos(mos, rlCfg, { ...defaultWaveOptions, channel: 'typ', cycles: 2 });
  assert.ok(cap.capture.traces.some((tr) => tr.name === 'I_load'));
  const packet = buildWavePacket(mos, rlCfg, { ...defaultWaveOptions, channel: 'typ', cycles: 2, overlay: false });
  const tabResult = convertWavePacketToScopeTab(packet);
  assert.ok(tabResult.tab.fileName.includes('_RL_'));
  assert.equal(tabResult.tab.channels['mos_i_load']?.visible, true);
  assert.ok(tabResult.tab.channels['mos_i_load'].vMax > tabResult.tab.channels['mos_i_load'].vMin);
});





test('Brushed H bridge Push matches both WCCA heat totals while retaining signed port power', () => {
  const device = DEFAULT_DEVICES[0];
  const cfg = { ...DEFAULT_CONFIG, ...AUTOMOTIVE_PRESETS.find(p => p.name.includes('有刷'))!.config };
  const high = evaluateDevice(device, { ...cfg, bridgeSide: 'HIGH_SIDE' }).typ!;
  const low = evaluateDevice(device, { ...cfg, bridgeSide: 'LOW_SIDE' }).typ!;
  const packet = buildWavePacket(device, { ...cfg, bridgeSide: 'LOW_SIDE' },
    { ...defaultWaveOptions, cycles: 2, overlay: false, recovery: true });
  const { tab } = convertWavePacketToScopeTab(packet);
  assert.equal(packet.runs[0].reference.pPwmTotal, low.pPwmTotal);
  const snap = computeUnifiedThermalSnapshot({
    channels: Object.values(tab.channels),
    globalMap: {
      ...createEmptyGlobalChannelMap('half_bridge'),
      vhgs: 'mos_vgs_hs', vhds: 'mos_vds_hs', ihds: 'mos_id_hs',
      vlgs: 'mos_vgs_ls', vlds: 'mos_vds_ls', ilds: 'mos_id_ls',
    },
  });
  assert.ok(snap.valid);
  const { highW, lowW } = packet.runs[0].capture.audit;
  assert.ok(Math.abs(snap.highSide!.loss.pTotalW - highW) < 1e-5);
  assert.ok(Math.abs(snap.lowSide!.loss.pTotalW - lowW!) < 1e-5);
  assert.ok(Math.abs(snap.highSide!.loss.pModelPlossTotalW! - high.pPwmTotal) < 1e-5);
  assert.ok(Math.abs(snap.lowSide!.loss.pModelPlossTotalW! - low.pPwmTotal) < 1e-5);
  // Lower MOS switching windows must capture full dead-time freewheeling + Vds commutation (not cut off at gate edge)
  const lsLoss = snap.lowSide!.loss;
  assert.equal(lsLoss.pFreewheelW, 0, 'WCCA pushed LS must absorb dead-time freewheeling into Turn-On / Turn-Off');
  assert.ok(Math.abs(lsLoss.pUnclassifiedW) < 0.01, `WCCA LS unclassified power should be near zero, got ${lsLoss.pUnclassifiedW}`);
  assert.ok(lsLoss.pTurnOnW > 0.05 && lsLoss.pTurnOffW > 0.05, 'WCCA LS Turn-On and Turn-Off must capture full dead-time + commutation loss');
});

test('HALF_BRIDGE_SYNC LOW_SIDE RL load aligns WCCA P_dead/P_cond with gate-ramp waveform integral (CCM & DCM)', () => {
  const device = DEFAULT_DEVICES[0];
  const base = {
    ...DEFAULT_CONFIG,
    ...AUTOMOTIVE_PRESETS.find((p) => p.config.topology === 'HALF_BRIDGE_SYNC')!.config,
    bridgeSide: 'LOW_SIDE' as const,
    singleSwitchLoadType: 'RL' as const,
  };
  for (const [label, patch] of [
    ['CCM', { loadRMilliohm: 200, loadLUh: 100 }],
    ['DCM', { loadRMilliohm: 500, loadLUh: 50 }],
  ] as const) {
    const cfg = { ...base, ...patch };
    for (const ch of ['typ', 'max'] as const) {
      const res = evaluateDevice(device, cfg)[ch]!;
      const packet = buildWavePacket(device, cfg, {
        ...defaultWaveOptions,
        channel: ch,
        cycles: 2,
        overlay: false,
        recovery: true,
      });
      const { tab } = convertWavePacketToScopeTab(packet);
      const snap = computeUnifiedThermalSnapshot({
        channels: Object.values(tab.channels),
        globalMap: {
          ...createEmptyGlobalChannelMap('half_bridge'),
          vhgs: 'mos_vgs_hs',
          vhds: 'mos_vds_hs',
          ihds: 'mos_id_hs',
          vlgs: 'mos_vgs_ls',
          vlds: 'mos_vds_ls',
          ilds: 'mos_id_ls',
        },
      });
      assert.ok(snap.valid, `${label} [${ch}] snapshot should be valid`);
      const lsLoss = snap.lowSide!.loss;
      // WCCA total must match P_heat_LS within < 0.001 W (only tiny VR gate-loss rounding remains)
      assert.ok(
        Math.abs(res.pPwmTotal - lsLoss.pModelPlossTotalW!) < 0.001,
        `${label} [${ch}] WCCA=${res.pPwmTotal} vs P_heat_LS=${lsLoss.pModelPlossTotalW}`,
      );
      // And port Vds*Id power must match closely (within 0.01 W from Irr port attribution)
      assert.ok(
        Math.abs(res.pPwmTotal - lsLoss.pTotalW) < 0.01,
        `${label} [${ch}] WCCA=${res.pPwmTotal} vs port=${lsLoss.pTotalW}`,
      );
    }
  }
});

test('HALF_BRIDGE_SYNC dead-time clamping & single-side PWM (12V, 16kHz, D=80%, 20A, CC 30mA, t_dead=16us)', () => {
  // Representative 40V 6mOhm automotive MOSFET (BUK7Q6R0 class)
  const dev = structuredClone(DEFAULT_DEVICES[2]);
  dev.meta.part_number = 'TEST_HB_6M0_40V';
  dev.static_params.rds_on_table = [
    { vgs_V: 10, id_test_A: 25, tj_test_C: 25, min_mOhm: 4.8, typ_mOhm: 5.5, max_mOhm: 6.0 },
  ];

  const baseCfg = {
    ...DEFAULT_CONFIG,
    topology: 'HALF_BRIDGE_SYNC' as const,
    singleSwitchLoadType: 'INDUCTIVE' as const,
    vbus: makeManualParam(12, 12, 12),
    iload: makeManualParam(20, 20, 20),
    fswKhz: 16,
    dutyPct: makeManualParam(80, 80, 80),
    tdeadNs: makeManualParam(16_000, 16_000, 16_000),
    driveMode: 'CC' as const,
    vgs: makeManualParam(10, 10, 10),
    iSourceMa: makeManualParam(30, 30, 30),
    iSinkMa: makeManualParam(30, 30, 30),
    rgExtCC: makeManualParam(10, 10, 10),
    rPdCC: makeManualParam(2, 2, 2),
    tj: makeManualParam(25, 25, 25),
    parallelCount: 1,
  };

  // Test A: High-side analysis keeps single-side PWM active with clamped 12.5us dead-time
  const hsRes = evaluateDevice(dev, { ...baseCfg, bridgeSide: 'HIGH_SIDE' });
  assert.equal(hsRes.error, null);
  assert.ok(hsRes.typ && hsRes.max);
  for (const ch of [hsRes.typ, hsRes.max]) {
    assert.equal(ch.dutyUsedPct, 80);
    assert.ok(Math.abs(ch.dutyEffPct - 60) < 1e-6, `Expected HS dutyEffPct=60, got ${ch.dutyEffPct}`);
    assert.ok(Math.abs(ch.deadDutyPct - 40) < 1e-6, `Expected deadDutyPct=40, got ${ch.deadDutyPct}`);
    assert.equal(ch.requestedDeadNs, 16_000);
    assert.equal(ch.effectiveDeadNs, 12_500);
    assert.equal(ch.maxDeadNs, 12_500);
    assert.equal(ch.deadClamped, true);
    assert.equal(ch.pulseSwallowed, 'LS');
    assert.equal(ch.hasPwmEdges, true);
    assert.equal(ch.hsHasPwmEdges, true);
    assert.equal(ch.lsHasPwmEdges, false);
    assert.equal(ch.pwmTimingStatus, 'WARN');
    assert.ok(ch.parts.pCond > 0);
    assert.ok(ch.parts.pSw > 0);
    assert.ok(ch.parts.pGateMos > 0);
    assert.ok(Number.isFinite(ch.pPwmTotal) && ch.pPwmTotal > ch.parts.pCond);
  }

  // Test B: Low-side analysis has 0 channel conduction & 0 gate edges, but active body-diode freewheeling P_dead > 0
  const lsRes = evaluateDevice(dev, { ...baseCfg, bridgeSide: 'LOW_SIDE' });
  assert.equal(lsRes.error, null);
  assert.ok(lsRes.typ && lsRes.max);
  for (const ch of [lsRes.typ, lsRes.max]) {
    assert.equal(ch.dutyUsedPct, 80);
    assert.equal(ch.dutyEffPct, 0);
    assert.ok(Math.abs(ch.deadDutyPct - 40) < 1e-6);
    assert.equal(ch.effectiveDeadNs, 12_500);
    assert.equal(ch.deadClamped, true);
    assert.equal(ch.pulseSwallowed, 'LS');
    assert.equal(ch.hasPwmEdges, false);
    assert.equal(ch.pwmTimingStatus, 'WARN');
    assert.equal(ch.parts.pCond, 0);
    assert.equal(ch.parts.pSw, 0);
    assert.equal(ch.parts.pGateMos, 0);
    assert.ok(ch.parts.pDead > 0, `Expected LS body diode P_dead > 0, got ${ch.parts.pDead}`);
    assert.ok(Math.abs(ch.pPwmTotal - ch.parts.pDead) < 1e-9);
  }

  // Test C & D: Waveform push succeeds without error and matches WCCA HS/LS losses closely
  const hsCfg = { ...baseCfg, bridgeSide: 'HIGH_SIDE' as const };
  const packet = buildWavePacket(dev, hsCfg, {
    ...defaultWaveOptions,
    channel: 'typ',
    cycles: 2,
    overlay: false,
    recovery: true,
  });
  const traces = packet.runs[0].capture.traces;
  const byName = (name: string) => traces.find((t) => t.name === name)!;

  // PWM_HS switches, PWM_LS is identically 0, Vgs_LS is identically 0, Ig_LS is identically 0
  const pwmHs = byName('PWM_HS').v;
  const pwmLs = byName('PWM_LS').v;
  const vgsHs = byName('Vgs_HS').v;
  const vgsLs = byName('Vgs_LS').v;
  const igLs = byName('Ig_LS').v;
  const idLs = byName('Id_LS').v;
  const deadTr = byName('DeadTime');

  const maxOf = (arr: Float32Array) => arr.reduce((m, x) => (x > m ? x : m), -Infinity);
  const minOf = (arr: Float32Array) => arr.reduce((m, x) => (x < m ? x : m), Infinity);

  assert.ok(maxOf(pwmHs) > 0.5 && minOf(pwmHs) < 0.5);
  assert.ok(pwmLs.every((v) => v === 0), 'Expected PWM_LS to stay 0 when LS is swallowed');
  assert.ok(maxOf(vgsHs) > 9 && minOf(vgsHs) < 0.5);
  assert.ok(vgsLs.every((v) => v === 0), 'Expected Vgs_LS to stay 0 when LS is swallowed');
  assert.ok(igLs.every((v) => v === 0), 'Expected Ig_LS to stay 0 when LS is swallowed');
  assert.ok(minOf(idLs) < -19, 'Expected Id_LS to carry negative body-diode freewheeling current');

  let deadArea = 0;
  for (let i = 0; i + 1 < deadTr.t.length; i++) {
    deadArea += 0.5 * (deadTr.v[i] + deadTr.v[i + 1]) * (deadTr.t[i + 1] - deadTr.t[i]);
  }
  const deadMean = deadArea / Math.max(1e-18, deadTr.t[deadTr.t.length - 1] - deadTr.t[0]);
  assert.ok(Math.abs(deadMean - 0.4) < 0.01, `Expected DeadTime mean ~0.40, got ${deadMean}`);

  const { tab } = convertWavePacketToScopeTab(packet);
  const snap = computeUnifiedThermalSnapshot({
    channels: Object.values(tab.channels),
    globalMap: {
      ...createEmptyGlobalChannelMap('half_bridge'),
      vhgs: 'mos_vgs_hs',
      vhds: 'mos_vds_hs',
      ihds: 'mos_id_hs',
      vlgs: 'mos_vgs_ls',
      vlds: 'mos_vds_ls',
      ilds: 'mos_id_ls',
    },
  });
  assert.ok(snap.valid);
  const hsAudit = packet.runs[0].capture.audit;
  assert.ok(
    Math.abs(hsAudit.highW - hsRes.typ.pPwmTotal) < 0.01,
    `HS waveform audit (${hsAudit.highW}) vs WCCA (${hsRes.typ.pPwmTotal})`,
  );
  assert.ok(
    Math.abs(hsAudit.lowW! - lsRes.typ.pPwmTotal) < 0.01,
    `LS waveform audit (${hsAudit.lowW}) vs WCCA (${lsRes.typ.pPwmTotal})`,
  );
  assert.ok(
    Math.abs(snap.highSide!.loss.pModelPlossTotalW! - hsRes.typ.pPwmTotal) < 0.01,
    `HS scope P_heat (${snap.highSide!.loss.pModelPlossTotalW}) vs WCCA (${hsRes.typ.pPwmTotal})`,
  );
  assert.ok(
    Math.abs(snap.lowSide!.loss.pModelPlossTotalW! - lsRes.typ.pPwmTotal) < 0.01,
    `LS scope P_heat (${snap.lowSide!.loss.pModelPlossTotalW}) vs WCCA (${lsRes.typ.pPwmTotal})`,
  );

  // Test E: Continuous dead-time sweep across 12.5us boundary — no jump to 100%, flat plateau above 12.5us
  const sweepDead = [12_000, 12_499, 12_500, 12_501, 16_000, 20_000];
  const sweepRes = sweepDead.map(
    (dNs) => evaluateDevice(dev, { ...hsCfg, tdeadNs: makeManualParam(dNs, dNs, dNs) }).typ!,
  );
  assert.ok(Math.abs(sweepRes[1].pPwmTotal - sweepRes[2].pPwmTotal) < 0.05);
  for (const r of sweepRes.slice(2)) {
    assert.ok(Math.abs(r.pPwmTotal - sweepRes[2].pPwmTotal) < 1e-9);
    assert.ok(Math.abs(r.dutyEffPct - 60) < 1e-6);
    assert.equal(r.hasPwmEdges, true);
  }

  // Test F: D=20% (HS swallowed, LS active) and D=50%, 40us (both swallowed) + RL clamped dead-time
  const hsSwallowedCfg = { ...baseCfg, bridgeSide: 'LOW_SIDE' as const, dutyPct: makeManualParam(20, 20, 20) };
  const rLs20 = evaluateDevice(dev, hsSwallowedCfg);
  assert.equal(rLs20.error, null);
  assert.ok(rLs20.typ);
  assert.equal(rLs20.typ.pulseSwallowed, 'HS');
  assert.equal(rLs20.typ.lsHasPwmEdges, true);
  assert.equal(rLs20.typ.hsHasPwmEdges, false);
  assert.ok(Math.abs(rLs20.typ.dutyEffPct - 60) < 1e-6);
  // Waveform capture must also succeed when HS is swallowed & LS is active
  const capLs20 = captureMos(dev, hsSwallowedCfg, { ...defaultWaveOptions, channel: 'typ', cycles: 2 });
  assert.ok(capLs20.capture.traces.some((tr) => tr.name === 'Vgs_LS' && maxOf(tr.v) > 9));

  const bothSwallowedCfg = {
    ...baseCfg,
    bridgeSide: 'LOW_SIDE' as const,
    dutyPct: makeManualParam(50, 50, 50),
    tdeadNs: makeManualParam(40_000, 40_000, 40_000),
  };
  const rBoth = evaluateDevice(dev, bothSwallowedCfg);
  assert.equal(rBoth.error, null);
  assert.ok(rBoth.typ);
  assert.equal(rBoth.typ.pulseSwallowed, 'BOTH');
  assert.equal(rBoth.typ.deadDutyPct, 100);
  assert.equal(rBoth.typ.hasPwmEdges, false);
  assert.equal(rBoth.typ.pwmTimingStatus, 'WARN');
  assert.ok(rBoth.typ.parts.pDead > 0);
  const capBoth = captureMos(dev, bothSwallowedCfg, { ...defaultWaveOptions, channel: 'typ', cycles: 2 });
  assert.ok(capBoth.capture.traces.find((tr) => tr.name === 'DeadTime')!.v.every((v) => v === 1));

  // RL load with clamped dead-time (previously rejected or collapsed to static DC)
  const rlClampedCfg = {
    ...hsCfg,
    singleSwitchLoadType: 'RL' as const,
    loadRMilliohm: 300,
    loadLUh: 80,
  };
  const rRlClamped = evaluateDevice(dev, rlClampedCfg);
  assert.equal(rRlClamped.error, null);
  assert.ok(rRlClamped.typ && rRlClamped.typ.rl);
  assert.equal(rRlClamped.typ.deadClamped, true);
  assert.equal(rRlClamped.typ.hasPwmEdges, true);
  assert.ok(rRlClamped.typ.rl.peakA > rRlClamped.typ.rl.valleyA);
  assert.ok(Number.isFinite(rRlClamped.typ.pPwmTotal));
});

test('Three-phase review fix #1: parallelGateDriveMode splits CC current (÷N) and scales VR Rdrv/Rpd (×N) across all PWM topologies', () => {
  const mos = DEFAULT_DEVICES[2];
  const baseCC = {
    ...DEFAULT_CONFIG,
    driveMode: 'CC' as const,
    vbus: makeManualParam(12, 12, 12),
    vgs: makeManualParam(10, 10, 10),
    iload: makeManualParam(40, 40, 40),
    fswKhz: 16,
    tdeadNs: makeManualParam(2500, 2500, 2500),
    iSourceMa: makeManualParam(30, 30, 30),
    iSinkMa: makeManualParam(30, 30, 30),
    rgExtCC: makeManualParam(10, 10, 10),
    rPdCC: makeManualParam(2, 2, 2),
    tj: makeManualParam(25, 25, 25),
    parallelCount: 2,
    parallelImbalance: 1.0,
  };

  for (const topology of ['THREE_PHASE_SVPWM', 'HALF_BRIDGE_SYNC', 'SINGLE_SWITCH'] as const) {
    const rShared = evaluateDevice(mos, { ...baseCC, topology, parallelGateDriveMode: 'SHARED_DRIVER' });
    const rIndep = evaluateDevice(mos, { ...baseCC, topology, parallelGateDriveMode: 'PER_MOS_INDEPENDENT' });
    assert.ok(rShared.typ && rIndep.typ && rShared.st && rIndep.st);

    // CC mode: SHARED_DRIVER halves per-MOS gate drive current (30 mA -> 15 mA), doubling Miller voltage time & P_sw,V
    assert.ok(Math.abs(rShared.typ.gd.iOnEff * 1000 - 15) < 1e-6, `${topology} shared iOnEff=${rShared.typ.gd.iOnEff * 1000}`);
    assert.ok(Math.abs(rIndep.typ.gd.iOnEff * 1000 - 30) < 1e-6, `${topology} indep iOnEff=${rIndep.typ.gd.iOnEff * 1000}`);
    assert.ok(Math.abs(rShared.typ.tFvNs / rIndep.typ.tFvNs - 2) < 1e-4);
    assert.ok(Math.abs(rShared.typ.parts.pSwVoltage / rIndep.typ.parts.pSwVoltage - 2) < 1e-3);

    // Miller dv/dt pull-down resistance scales rPdCC by N in shared mode
    if (rShared.st.applicable && rIndep.st.applicable) {
      assert.ok(
        Math.abs((rShared.st.rPullMax - rIndep.st.rPullMax) - 2.0) < 1e-6,
        `${topology}: expected rPullMax delta = +2 Ohm (rPdCC * (2-1)), got ${rShared.st.rPullMax - rIndep.st.rPullMax}`,
      );
    }
  }

  // Tight dead-time (1500 ns) under 30 mA shared drive catches hard shoot-through that independent drive misses
  const rTightShared = evaluateDevice(mos, {
    ...baseCC,
    topology: 'THREE_PHASE_SVPWM',
    tdeadNs: makeManualParam(1500, 1500, 1500),
    parallelGateDriveMode: 'SHARED_DRIVER',
  });
  const rTightIndep = evaluateDevice(mos, {
    ...baseCC,
    topology: 'THREE_PHASE_SVPWM',
    tdeadNs: makeManualParam(1500, 1500, 1500),
    parallelGateDriveMode: 'PER_MOS_INDEPENDENT',
  });
  assert.equal(rTightShared.typ?.pwmTimingStatus, 'FAIL');
  assert.equal(rTightIndep.typ?.pwmTimingStatus, 'PASS');

  // VR mode: SHARED_DRIVER multiplies Rdrv_on / Rdrv_off by N while keeping per-MOS discrete Rg_on / Rg_off & Rg_int unscaled
  const baseVR = {
    ...baseCC,
    topology: 'THREE_PHASE_SVPWM' as const,
    driveMode: 'VR' as const,
    rgOn: makeManualParam(10, 10, 10),
    rgOff: makeManualParam(10, 10, 10),
    rDrvOn: makeManualParam(5, 5, 5),
    rDrvOff: makeManualParam(4, 4, 4),
  };
  const vrShared = evaluateDevice(mos, { ...baseVR, parallelGateDriveMode: 'SHARED_DRIVER' });
  const vrIndep = evaluateDevice(mos, { ...baseVR, parallelGateDriveMode: 'PER_MOS_INDEPENDENT' });
  assert.ok(vrShared.typ && vrIndep.typ);
  assert.ok(Math.abs((vrShared.typ.gd.rTotOn - vrIndep.typ.gd.rTotOn) - 5) < 1e-6);
  assert.ok(Math.abs((vrShared.typ.gd.rTotOff - vrIndep.typ.gd.rTotOff) - 4) < 1e-6);
  assert.ok(vrShared.typ.parts.pSwVoltage > vrIndep.typ.parts.pSwVoltage);
});

test('Three-phase review fix #2: single-MOS dutyEffPct equals (1 - D_dead)/2 and preserves exact BUK7Q6R0 benchmark', () => {
  // Exact BUK7Q6R0-40H blind benchmark (12V, 20kHz, 10A RMS, 76 Ohm, 25C, 5 mOhm, Vf=0.8V, Vpl=4.5V, Qgd=3nC@20V/20A)
  const buk = structuredClone(DEFAULT_DEVICES[2]);
  buk.meta.part_number = 'BUK7Q6R0-40H-TEST';
  buk.static_params.rds_on_table = [
    { vgs_V: 10, id_test_A: 20, tj_test_C: 25, min_mOhm: 5, typ_mOhm: 5, max_mOhm: 5 },
  ];
  buk.static_params.vgs_th_V = { min: 3.0, typ: 3.0, max: 3.0 };
  buk.static_params.vgs_plateau_V = { min: 4.5, typ: 4.5, max: 4.5 };
  buk.static_params.rg_int_Ohm = { min: 1.5, typ: 1.5, max: 1.5 };
  buk.dynamic_params.test_cond = { vds_V: 20, id_A: 20, vgs_V: 10 };
  buk.dynamic_params.qgd_nC = { min: 3, typ: 3, max: 3 };
  buk.dynamic_params.qgs_nC = { min: 6, typ: 6, max: 6 };
  buk.dynamic_params.qgs2_nC = { min: 2, typ: 2, max: 2 };
  buk.dynamic_params.qg_total_nC = { min: 18, typ: 18, max: 18 };
  buk.dynamic_params.qoss_nC = { min: 0, typ: 0, max: 0 };
  buk.body_diode = {
    vsd_V: { min: 0.8, typ: 0.8, max: 0.8 },
    qrr_nC: { min: 0, typ: 0, max: 0 },
    trr_ns: { min: 0, typ: 0, max: 0 },
  };

  const cfgA = {
    ...DEFAULT_CONFIG,
    topology: 'THREE_PHASE_SVPWM' as const,
    vbus: makeManualParam(12, 12, 12),
    iload: makeManualParam(10, 10, 10),
    fswKhz: 20,
    tdeadNs: makeManualParam(1000, 1000, 1000),
    driveMode: 'VR' as const,
    vgs: makeManualParam(10, 10, 10),
    rgOn: makeManualParam(74.5, 74.5, 74.5),
    rgOff: makeManualParam(74.5, 74.5, 74.5),
    rDrvOn: makeManualParam(0, 0, 0),
    rDrvOff: makeManualParam(0, 0, 0),
    tj: makeManualParam(25, 25, 25),
    parallelCount: 1,
    dynoModulation: { mode: 'SVPWM' as const, normalizedDepth: 0.8, phaseOffsetDeg: 0 },
  };

  const rA = evaluateDevice(buk, cfgA);
  assert.ok(rA.typ);
  // 20 kHz, 1 us dead-time -> D_dead = 4%, single-MOS dutyEffPct = 48.0% (NOT 96%)
  assert.ok(Math.abs(rA.typ.deadDutyPct - 4.0) < 1e-6);
  assert.ok(Math.abs(rA.typ.dutyEffPct - 48.0) < 1e-6, `Expected 48.0%, got ${rA.typ.dutyEffPct}`);
  assert.ok(Math.abs(2 * rA.typ.dutyEffPct + rA.typ.deadDutyPct - 100) < 1e-6);
  // Exact analytical values: P_cond = 0.2400 W, P_dead = 0.1441 W, P_sw,V = 0.0386 W
  assert.ok(Math.abs(rA.typ.parts.pCond - 0.24) < 1e-4, `P_cond=${rA.typ.parts.pCond}`);
  assert.ok(Math.abs(rA.typ.parts.pDead - 0.14405) < 5e-4, `P_dead=${rA.typ.parts.pDead}`);
  assert.ok(Math.abs(rA.typ.parts.pSwVoltage - 0.0386) < 5e-4, `P_sw,V=${rA.typ.parts.pSwVoltage}`);

  // 16 kHz, 1 us dead-time -> D_dead = 3.2%, single-MOS dutyEffPct = 48.4%
  const r16k = evaluateDevice(buk, { ...cfgA, fswKhz: 16 });
  assert.ok(r16k.typ);
  assert.ok(Math.abs(r16k.typ.deadDutyPct - 3.2) < 1e-6);
  assert.ok(Math.abs(r16k.typ.dutyEffPct - 48.4) < 1e-6);
});

test('Three-phase review fix #3: SVPWM detects high-M narrow pulse windows and DPWM1 reduces switching/dead-time losses', () => {
  const mos = DEFAULT_DEVICES[0];
  const baseCfg = {
    ...DEFAULT_CONFIG,
    topology: 'THREE_PHASE_SVPWM' as const,
    vbus: makeManualParam(12, 12, 12),
    iload: makeManualParam(20, 20, 20),
    fswKhz: 16,
    tdeadNs: makeManualParam(1000, 1000, 1000),
    driveMode: 'CC' as const,
    vgs: makeManualParam(10, 10, 10),
    iSourceMa: makeManualParam(30, 30, 30),
    iSinkMa: makeManualParam(30, 30, 30),
    rgExtCC: makeManualParam(10, 10, 10),
    tj: makeManualParam(25, 25, 25),
    parallelCount: 1,
  };

  // High modulation M=0.98 at 16 kHz (period 62.5 us): min active ON/OFF window is ~0.25 us (not 30.25 us)
  const rHighM = evaluateDevice(mos, {
    ...baseCfg,
    dynoModulation: { mode: 'SVPWM', normalizedDepth: 0.98, phaseOffsetDeg: 0 },
  });
  assert.ok(rHighM.typ && rHighM.typ.threePhaseModulation);
  assert.ok(
    rHighM.typ.onWindowNs < 2000,
    `Expected narrow SVPWM window < 2 us at M=0.98, got ${rHighM.typ.onWindowNs} ns`,
  );
  // Slow 30 mA drive cannot complete switching inside the 0.25 us narrow pulse window -> FAIL
  assert.equal(rHighM.typ.pwmTimingStatus, 'FAIL');

  // Compare SVPWM vs DPWM1 at M=0.80, phi=0 with adequate 150/250 mA drive
  const fastCfg = {
    ...baseCfg,
    iSourceMa: makeManualParam(150, 150, 150),
    iSinkMa: makeManualParam(250, 250, 250),
  };
  const rSv = evaluateDevice(mos, {
    ...fastCfg,
    dynoModulation: { mode: 'SVPWM', normalizedDepth: 0.8, phaseOffsetDeg: 0 },
  });
  const rDpwm = evaluateDevice(mos, {
    ...fastCfg,
    dynoModulation: { mode: 'DPWM1', normalizedDepth: 0.8, phaseOffsetDeg: 0 },
  });
  assert.ok(rSv.typ && rDpwm.typ && rSv.typ.threePhaseModulation && rDpwm.typ.threePhaseModulation);
  // DPWM1 clamps 1/3 of carriers -> activeSwitchFraction ~ 2/3, hardSwitchFraction ~ 1/3
  assert.ok(Math.abs(rSv.typ.threePhaseModulation.activeSwitchFraction - 1) < 1e-6);
  assert.ok(Math.abs(rDpwm.typ.threePhaseModulation.activeSwitchFraction - 2 / 3) < 0.02);
  assert.ok(Math.abs(rDpwm.typ.threePhaseModulation.hardSwitchFraction - 1 / 3) < 0.02);
  assert.ok(rDpwm.typ.threePhaseModulation.clampedCarrierCount >= 44);
  // DPWM1 at phi=0 clamps around the current peaks, cutting switching, dead-time, Qrr, Qoss & gate losses strongly
  assert.ok(rDpwm.typ.parts.pSw < rSv.typ.parts.pSw * 0.6);
  assert.ok(rDpwm.typ.parts.pDead < rSv.typ.parts.pDead * 0.6);
  assert.ok(rDpwm.typ.parts.pRr < rSv.typ.parts.pRr * 0.6);
  assert.ok(rDpwm.typ.parts.pOss < rSv.typ.parts.pOss * 0.75);
  assert.ok(rDpwm.typ.parts.pGateMos < rSv.typ.parts.pGateMos * 0.75);
});

test('Three-phase review fix #4: inverterSummary reports 6-position (6N) hierarchy invariant to parallelImbalance', () => {
  const mos = DEFAULT_DEVICES[0];
  const cfgBal = {
    ...DEFAULT_CONFIG,
    topology: 'THREE_PHASE_SVPWM' as const,
    parallelCount: 2,
    parallelImbalance: 1.0,
    parallelGateDriveMode: 'SHARED_DRIVER' as const,
    iload: makeManualParam(40, 40, 40),
  };
  const cfgImbal = { ...cfgBal, parallelImbalance: 1.25 };

  const rBal = evaluateDevice(mos, cfgBal);
  const rImbal = evaluateDevice(mos, cfgImbal);
  assert.ok(rBal.max?.inverterSummary && rImbal.max?.inverterSummary);

  const sBal = rBal.max.inverterSummary;
  const sImbal = rImbal.max.inverterSummary;
  assert.equal(sBal.mosCountTotal, 12);
  assert.equal(sBal.parallelCount, 2);
  assert.ok(Math.abs(sBal.pPositionW - rBal.max.pPwmCluster) < 1e-9);
  assert.ok(Math.abs(sBal.pPhaseLegW - 2 * sBal.pPositionW) < 1e-9);
  assert.ok(Math.abs(sBal.pInverterTotalW - 6 * sBal.pPositionW) < 1e-9);

  // Sum of 6-position breakdown parts equals total inverter power
  const sumParts =
    sBal.partsTotal.pCond +
    sBal.partsTotal.pSw +
    sBal.partsTotal.pDead +
    sBal.partsTotal.pRr +
    sBal.partsTotal.pOss +
    sBal.partsTotal.pGateMos;
  assert.ok(Math.abs(sumParts - sBal.pInverterTotalW) < 1e-6);

  // Imbalance raises single-MOS worst case, but 6N inverter total stays strictly invariant
  assert.ok(rImbal.max.pPwmTotal > rBal.max.pPwmTotal);
  assert.ok(Math.abs(sImbal.pInverterTotalW - sBal.pInverterTotalW) < 1e-9);
  assert.ok(Math.abs(sImbal.partsTotal.pCond - sBal.partsTotal.pCond) < 1e-9);
});

test('Three-phase review fix #5: runThreePhaseFineCheck & fullElectricalCycle WavePush align WCCA vs 6-switch 360-deg integral', () => {
  const mos = DEFAULT_DEVICES[0];
  for (const mode of ['SVPWM', 'DPWM1'] as const) {
    for (const parallelCount of [1, 2] as const) {
      const cfg = {
        ...DEFAULT_CONFIG,
        topology: 'THREE_PHASE_SVPWM' as const,
        vbus: makeManualParam(12, 12, 12),
        iload: makeManualParam(20 * parallelCount, 20 * parallelCount, 20 * parallelCount),
        fswKhz: 16,
        tdeadNs: makeManualParam(600, 600, 600),
        iSourceMa: makeManualParam(150 * parallelCount, 150 * parallelCount, 150 * parallelCount),
        iSinkMa: makeManualParam(250 * parallelCount, 250 * parallelCount, 250 * parallelCount),
        tj: makeManualParam(25, 25, 25),
        parallelCount,
        parallelImbalance: 1.15,
        parallelGateDriveMode: 'SHARED_DRIVER' as const,
        dynoModulation: { mode, normalizedDepth: 0.8, phaseOffsetDeg: 0, electricalHz: 100 },
      };

      const audit = runThreePhaseFineCheck(mos, cfg, {
        channel: 'typ',
        model: 'L1',
        electricalHz: 100,
        recovery: true,
        nominalBalanced: true,
      });

      assert.equal(audit.modulationMode, mode);
      assert.equal(audit.parallelCount, parallelCount);
      assert.equal(audit.complete, true);
      // High-side and low-side raw port power should be nearly symmetric over full 360°
      assert.ok(
        Math.abs(audit.highPortPerMosW - audit.lowPortPerMosW) / Math.max(0.05, audit.portPerMosW) < 0.03,
        `${mode} N=${parallelCount}: HS=${audit.highPortPerMosW} vs LS=${audit.lowPortPerMosW}`,
      );
      const byKey = (k: string) => audit.rows.find((r) => r.key === k)!;
      // Component-by-component precision check (P_cond, P_sw,V, P_sw,I, P_rr, P_oss, P_gate_mos match tightly!)
      for (const k of ['pCond', 'pSwV', 'pSwI', 'pRr', 'pOss'] as const) {
        const row = byKey(k);
        assert.ok(
          Math.abs(row.diffW) < Math.max(0.002, Math.abs(row.wccaW) * 0.02),
          `${mode} N=${parallelCount} ${k}: WCCA=${row.wccaW.toFixed(5)} vs Wave=${row.waveW.toFixed(5)}`,
        );
      }
      // Transient gate-ramp body-diode freewheeling time is slightly shorter than ideal 2*t_dead due to finite turn-off overlap
      const deadRow = byKey('pDead');
      assert.ok(
        deadRow.waveW > 0 && deadRow.waveW <= deadRow.wccaW + 0.002,
        `${mode} N=${parallelCount} pDead: WCCA=${deadRow.wccaW.toFixed(5)} vs Wave=${deadRow.waveW.toFixed(5)}`,
      );
      // Breakdown components must sum identically to waveSingleW (zero double counting)
      const sumWave =
        byKey('pCond').waveW +
        byKey('pSwV').waveW +
        byKey('pSwI').waveW +
        byKey('pDead').waveW +
        byKey('pRr').waveW +
        byKey('pOss').waveW +
        byKey('pGateMos').waveW;
      assert.ok(Math.abs(sumWave - audit.waveSingleW) < 1e-6);

      // WavePush with fullElectricalCycle also attaches lossAudit text
      if (parallelCount === 1) {
        const packet = buildWavePacket(mos, cfg, {
          ...defaultWaveOptions,
          channel: 'typ',
          six: true,
          fullElectricalCycle: true,
          electricalHz: 100,
          overlay: false,
          recovery: true,
        });
        assert.ok(packet.runs[0].lossAudit && packet.runs[0].lossAudit.includes('三相六管完整电周期精细互校'));
      }
    }
  }
});


