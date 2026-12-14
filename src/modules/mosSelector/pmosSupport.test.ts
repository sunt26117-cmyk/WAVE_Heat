import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTOMOTIVE_PRESETS,
  DEFAULT_CONFIG,
  DEFAULT_DEVICES,
  makeManualParam,
  normalizeOperatingConfig,
} from './presets';
import {
  collectMissingDeviceFields,
  parseImportedMosJson,
} from './jsonImport';
import {
  isPmosDevice,
  resolveEffectiveVgsBounds,
} from './polarity';
import { evaluateDevice } from './wccaEngine';
import { buildWavePacket } from './wavePush';
import { convertWavePacketToScopeTab } from './scopePushBridge';
import { analyzeMosWaveformLoss } from '../mosWaveformLoss';
import type { MosfetDevice, OperatingConfig } from './types';

function getPresetConfig(id: string): OperatingConfig {
  const preset = AUTOMOTIVE_PRESETS.find((p) => p.id === id);
  if (!preset) throw new Error(`Preset ${id} not found`);
  return normalizeOperatingConfig({
    ...DEFAULT_CONFIG,
    ...preset.config,
  });
}

function getDeviceByPart(part: string): MosfetDevice {
  const dev = DEFAULT_DEVICES.find((d) => d.meta.part_number === part);
  if (!dev) throw new Error(`Device ${part} not found`);
  return dev;
}

test('PMOS negative-sign JSON import normalizes ratings, algebraic triplets, temp coeff, and exempts dynamic missing fields', () => {
  const rawJson = JSON.stringify({
    schema_version: '2.0.0',
    meta: {
      part_number: 'TEST-PMOS-40V',
      manufacturer: 'TestSemi',
      package: 'TO-252',
      channel_type: 'P-Ch',
      vds_max_V: -40,
      vgs_max_V: -16,
      id_max_25C_A: -90,
      aec_q101: true,
    },
    static_params: {
      rds_on_table: [
        { vgs_V: -10, id_test_A: -45, tj_test_C: 25, min_mOhm: null, typ_mOhm: 3.8, max_mOhm: 4.5 },
        { vgs_V: -4.5, id_test_A: -45, tj_test_C: 25, min_mOhm: null, typ_mOhm: 5.5, max_mOhm: 6.7 },
      ],
      rds_temp_curve: [
        { tj_C: 25, k_norm: 1.0 },
        { tj_C: 125, k_norm: 1.45 },
        { tj_C: 150, k_norm: 1.58 },
      ],
      vgs_th_V: { min: -2.2, typ: -1.7, max: -1.0 },
      vgs_th_temp_coeff_mV_C: 4.5,
    },
    dynamic_params: {
      test_cond: { vds_V: null, id_A: null, vgs_V: null },
      qg_total_nC: { min: null, typ: null, max: null },
      qgs_nC: { min: null, typ: null, max: null },
      qgs2_nC: { min: null, typ: null, max: null },
      qgd_nC: { min: null, typ: null, max: null },
      qoss_nC: { min: null, typ: null, max: null },
      ciss_pF: { min: null, typ: null, max: null },
      coss_pF: { min: null, typ: null, max: null },
      crss_pF: { min: null, typ: null, max: null },
      td_on_ns: { min: null, typ: null, max: null },
      td_off_ns: { min: null, typ: null, max: null },
    },
    body_diode: {
      test_cond: { if_A: null, didt_A_us: null, vr_V: null },
      vsd_V: { min: null, typ: null, max: null },
      vsd_temp_coeff_mV_C: null,
      trr_ns: { min: null, typ: null, max: null },
      qrr_nC: { min: null, typ: null, max: null },
    },
  });

  const parsed = parseImportedMosJson(rawJson);
  assert.equal(parsed.error, null);
  assert.equal(parsed.devices.length, 1);
  const mos = parsed.devices[0];

  assert.equal(isPmosDevice(mos), true);
  assert.equal(mos.meta.channel_type, 'P-Channel');
  assert.equal(mos.meta.vds_max_V, 40);
  assert.equal(mos.meta.vgs_max_V, 16);
  assert.equal(mos.meta.id_max_25C_A, 90);

  assert.equal(mos.static_params.rds_on_table[0].vgs_V, 10);
  assert.equal(mos.static_params.rds_on_table[0].id_test_A, 45);
  assert.equal(mos.static_params.rds_on_table[1].vgs_V, 4.5);

  assert.deepEqual(mos.static_params.vgs_th_V, { min: 1.0, typ: 1.7, max: 2.2 });
  assert.equal(mos.static_params.vgs_th_temp_coeff_mV_C, -4.5);

  assert.deepEqual(collectMissingDeviceFields(mos), []);
  assert.deepEqual(parsed.warnings, []);
});

test('VBUS_CLAMP computes cold-crank Vbus-limited |Vgs_eff| and Zener clamping accurately', () => {
  const cfg = getPresetConfig('pmos_revpol_12v');
  assert.equal(cfg.topology, 'STATIC_SWITCH');
  assert.equal(cfg.vgsDriveMode, 'VBUS_CLAMP');

  const bounds = resolveEffectiveVgsBounds({
    ...cfg,
    vbus: makeManualParam(6.0, 13.5, 16.0),
    vgsClampDropV: 0.5,
    vgsClampDivider: 1.0,
    vgsClampZener: makeManualParam(11.4, 12.0, 12.6),
  });

  assert.ok(Math.abs(bounds.min - 5.5) < 1e-6);
  assert.equal(bounds.minClamped, false);
  assert.ok(Math.abs(bounds.typ - 12.0) < 1e-6);
  assert.equal(bounds.typClamped, true);
  assert.ok(Math.abs(bounds.max - 12.6) < 1e-6);
  assert.equal(bounds.maxClamped, true);
  assert.ok(Math.abs(bounds.peakAtVbusMax - 12.6) < 1e-6);
});

test('VBUS_CLAMP cold-crank exposes higher Rds(on) on standard-level PMOS vs logic-level PMOS', () => {
  const cfg: OperatingConfig = {
    ...getPresetConfig('pmos_revpol_12v'),
    vbus: makeManualParam(6.0, 13.5, 16.0),
    vgsClampDropV: 0.5,
    vgsClampDivider: 1.0,
    vgsClampZener: makeManualParam(9.5, 10.0, 10.5),
  };

  const logicPmos = getDeviceByPart('IPD90P04P4L-04');
  const stdPmos = getDeviceByPart('IPB80P04P4-05');

  const rLogic = evaluateDevice(logicPmos, cfg);
  const rStd = evaluateDevice(stdPmos, cfg);

  assert.equal(rLogic.error, null);
  assert.equal(rLogic.isPmos, true);
  assert.equal(rLogic.pmosStaticOnlyBlocked, false);
  assert.ok(rLogic.max);
  assert.ok(Math.abs(rLogic.max.pPwmTotal - rLogic.max.pBypass) < 1e-9);
  assert.ok((rLogic.max.vdsOnDropV ?? 0) > 0);
  assert.notEqual(rLogic.overallVerdict, 'FAIL');

  assert.equal(rStd.error, null);
  assert.ok(rStd.max);
  assert.ok(rStd.max.rdsOhm > rLogic.max.rdsOhm);
});

test('|Vgs_max| overdrive triggers FAIL when applied |Vgs_peak| exceeds device rating', () => {
  const logicPmos = getDeviceByPart('IPD90P04P4L-04');
  const cfg: OperatingConfig = {
    ...getPresetConfig('pmos_revpol_12v'),
    vgsDriveMode: 'MANUAL',
    vgs: makeManualParam(10, 12, 17.5),
  };

  const res = evaluateDevice(logicPmos, cfg);
  assert.ok(res.derating);
  assert.equal(res.derating.vgsOverdriveStatus, 'FAIL');
  assert.equal(res.overallVerdict, 'FAIL');
});

test('PMOS strictly blocks PWM evaluation in non-STATIC_SWITCH topologies while preserving static bypass loss', () => {
  const logicPmos = getDeviceByPart('IPD90P04P4L-04');
  const topologies: OperatingConfig['topology'][] = [
    'SINGLE_SWITCH',
    'HALF_BRIDGE_SYNC',
    'THREE_PHASE_SVPWM',
  ];

  for (const topology of topologies) {
    const cfg: OperatingConfig = {
      ...DEFAULT_CONFIG,
      topology,
      fswKhz: 20,
    };
    const res = evaluateDevice(logicPmos, cfg);
    assert.equal(res.error, null);
    assert.equal(res.isPmos, true);
    assert.equal(res.pmosStaticOnlyBlocked, true);
    assert.ok(res.max);
    assert.ok(Number.isNaN(res.max.pPwmTotal));
    assert.ok(Number.isFinite(res.max.pBypass) && res.max.pBypass > 0);
    assert.equal(res.st?.applicable, false);
    assert.ok(res.overallVerdict === 'N/A' || res.overallVerdict === 'FAIL');
  }
});

test('PMOS wave push rejects non-STATIC_SWITCH topologies', () => {
  const logicPmos = getDeviceByPart('IPD90P04P4L-04');
  const pwmCfg: OperatingConfig = {
    ...DEFAULT_CONFIG,
    topology: 'SINGLE_SWITCH',
    fswKhz: 10,
  };

  assert.throws(
    () =>
      buildWavePacket(logicPmos, pwmCfg, {
        channel: 'max',
        model: 'L1',
        cycles: 2,
        overlay: false,
        angleDeg: 0,
        recovery: false,
      }),
    /直通/,
  );
});

test('PMOS STATIC_SWITCH push outputs real negative polarity and downstream waveform loss analyzes 100% static conduction accurately', () => {
  const logicPmos = getDeviceByPart('IPD90P04P4L-04');
  const cfg = getPresetConfig('pmos_revpol_12v');
  const wcca = evaluateDevice(logicPmos, cfg);
  assert.equal(wcca.error, null);
  assert.ok(wcca.max);

  const packet = buildWavePacket(logicPmos, cfg, {
    channel: 'max',
    model: 'L1',
    cycles: 1,
    overlay: false,
    angleDeg: 0,
    recovery: false,
  });
  assert.equal(packet.polarity, 'P');

  const { tab } = convertWavePacketToScopeTab(packet);
  assert.equal(tab.mosPolarity, 'P');
  assert.equal(tab.triggerConfig.type, 'falling');
  assert.ok(tab.triggerConfig.level < 0);

  const vgsCh = tab.channels['mos_vgs_hs'];
  const vdsCh = tab.channels['mos_vds_hs'];
  const idCh = tab.channels['mos_id_hs'];
  const pCh = tab.channels['mos_p_hs'];
  const pOverlapCh = tab.channels['mos_p_overlap'];

  assert.ok(vgsCh);
  assert.ok(vdsCh);
  assert.ok(idCh);
  assert.ok(pCh);
  if (pOverlapCh) {
    assert.equal(pOverlapCh.visible, false);
  }

  assert.ok(vgsCh.v[0] < -2);
  assert.ok(vdsCh.v[0] < 0);
  assert.ok(idCh.v[0] < 0);
  assert.ok(pCh.v[0] > 0);

  const lossWithMeta = analyzeMosWaveformLoss(vgsCh, vdsCh, idCh, {
    autoZeroIds: true,
    polarity: 'auto',
  });
  assert.equal(lossWithMeta.valid, true);
  assert.equal(lossWithMeta.detectedPolarity, 'pmos');
  assert.equal(lossWithMeta.isContinuousStaticOn, true);
  assert.equal(lossWithMeta.events.length, 0);
  assert.ok(Math.abs(lossWithMeta.pCondW - lossWithMeta.pTotalW) < 1e-6);
  assert.ok(Math.abs(lossWithMeta.conservationResidualJ) < 1e-9);

  const expectedP = wcca.max.pBypass;
  assert.ok(Math.abs(lossWithMeta.pTotalW - expectedP) / expectedP < 0.01);
  assert.ok(lossWithMeta.vgs[0] < 0);
  assert.ok(lossWithMeta.vds[0] < 0);
  assert.ok(lossWithMeta.ids[0] < 0);

  // Pure auto-detection without mosPolarity metadata
  const strippedVgs = { ...vgsCh, mosPolarity: undefined };
  const strippedVds = { ...vdsCh, mosPolarity: undefined };
  const strippedId = { ...idCh, mosPolarity: undefined };
  const lossAuto = analyzeMosWaveformLoss(strippedVgs, strippedVds, strippedId, {
    autoZeroIds: true,
    polarity: 'auto',
  });
  assert.equal(lossAuto.valid, true);
  assert.equal(lossAuto.detectedPolarity, 'pmos');
  assert.equal(lossAuto.isContinuousStaticOn, true);
  assert.ok(Math.abs(lossAuto.pCondW - lossWithMeta.pCondW) < 1e-6);
});
