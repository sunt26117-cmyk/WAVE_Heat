import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractLtspiceMosPrefillFromChannels,
  generateHalfBridgeTempSweepDemoChannels,
} from './ltspiceMosPrefill';
import {
  evaluateModeAScaledPower,
  generateHalfBridgeTempPowerLib,
} from './halfBridgeLibExporter';

test('Half-Bridge .lib Mode A outputs Tj + Pbase real-time scaling subcircuit and passes static validation', () => {
  const demo = generateHalfBridgeTempSweepDemoChannels();
  const channels = demo.drawOrder.map((id) => demo.channels[id]);
  const prefill = extractLtspiceMosPrefillFromChannels(channels);

  const exported = generateHalfBridgeTempPowerLib({
    mode: 'mode_a_rel_scale',
    deviceLabel: 'Demo_HB_48V',
    sweepRows: prefill.sweepRows,
    baseTempC: 25,
    parametric: {
      rdsOn25Mohm: 5.0,
      rdsAlphaPerC: 0.0048,
      vsd25V: 0.88,
      tDeadNs: 350,
      vBusRefV: 48,
      iRefA: 30,
      fswHz: 20_000,
      eOnUj: 45,
      eOffUj: 30,
      qRrNc: 50,
      eonIncludesQrr: true,
    },
  });

  assert.equal(exported.validation.valid, true, `Validation errors: ${exported.validation.errors.join('; ')}`);
  assert.ok(exported.netlist.includes('.SUBCKT HB_LEG_LOSS_SCALE Tj_H Tj_L Pbase_H Pbase_L Ploss_H Ploss_L'));
  assert.ok(exported.netlist.includes('limit(V(Tj_H),-55,200)'));
  assert.ok(exported.netlist.includes('limit(V(Tj_L),-55,200)'));
  assert.ok(exported.fitHigh && exported.fitLow);

  // Verify real-time scaling behavior: at T_base=25°C output equals Pbase; at 125°C HS power rises
  const p25 = evaluateModeAScaledPower(exported.fitHigh, 25, 10);
  const p125 = evaluateModeAScaledPower(exported.fitHigh, 125, 10);
  assert.ok(Math.abs(p25 - 10) < 1e-6, `Expected 10W at T_base, got ${p25}`);
  assert.ok(p125 > p25 * 1.1, `Expected scaled power at 125C > 11W, got ${p125}`);

  // Verify clamp at extreme temperatures never produces NaN or negative power
  const pNeg = evaluateModeAScaledPower(exported.fitHigh, -120, 10);
  const pExtreme = evaluateModeAScaledPower(exported.fitHigh, 400, 10);
  assert.ok(Number.isFinite(pNeg) && pNeg >= 0);
  assert.ok(Number.isFinite(pExtreme) && pExtreme > 0);
});

test('Half-Bridge .lib Mode B reuses parametric HB_LOSS_ROM exporter and passes static validation', () => {
  const demo = generateHalfBridgeTempSweepDemoChannels();
  const channels = demo.drawOrder.map((id) => demo.channels[id]);
  const prefill = extractLtspiceMosPrefillFromChannels(channels);

  const exported = generateHalfBridgeTempPowerLib({
    mode: 'mode_b_parametric',
    deviceLabel: 'Demo_HB_48V',
    sweepRows: prefill.sweepRows,
    parametric: {
      rdsOn25Mohm: 5.0,
      rdsAlphaPerC: 0.0048,
      vsd25V: 0.88,
      tDeadNs: 350,
      vBusRefV: 48,
      iRefA: 30,
      fswHz: 20_000,
      eOnUj: 45,
      eOffUj: 30,
      qRrNc: 50,
      eonIncludesQrr: true,
    },
  });

  assert.equal(exported.validation.valid, true, `Validation errors: ${exported.validation.errors.join('; ')}`);
  assert.ok(exported.netlist.includes('.SUBCKT HB_LOSS_ROM'));
  assert.ok(exported.netlist.includes('Tj_H'));
  assert.ok(exported.netlist.includes('Tj_L'));
});
