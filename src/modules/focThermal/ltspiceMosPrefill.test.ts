import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractLtspiceMosPrefillFromChannels,
  generateHalfBridgeTempSweepDemoChannels,
} from './ltspiceMosPrefill';

test('LTspice multi-temp half-bridge prefill extracts Rds@25C, Rds(Tj) curve, Vsd, Vgs, fsw, t_dead, and Vbus with direct provenance', () => {
  const demo = generateHalfBridgeTempSweepDemoChannels();
  const channels = demo.drawOrder.map((id) => demo.channels[id]);
  const res = extractLtspiceMosPrefillFromChannels(channels);

  assert.equal(res.temperatureCount, 3);
  assert.deepEqual(res.distinctTempsC, [25, 85, 125]);
  assert.equal(res.hasHighAndLowSide, true);

  // Rds(on)@25°C should match synthetic 5.0 mΩ closely
  assert.equal(res.fields.rdsOn25Mohm.status, 'direct');
  assert.ok(
    Math.abs((res.fields.rdsOn25Mohm.value as number) - 5.0) < 0.25,
    `Expected Rds@25C ~ 5.0 mΩ, got ${res.fields.rdsOn25Mohm.value}`
  );

  // Normalized Rds(Tj) curve with 25°C = 1.0 anchor
  assert.equal(res.fields.rdsTempCurve.status, 'direct');
  assert.ok(res.rdsCurveObj && res.rdsCurveObj.points.length === 3);
  assert.equal(res.rdsCurveObj.points[0].tjC, 25);
  assert.equal(res.rdsCurveObj.points[0].ratioTo25C, 1.0);
  assert.ok(res.rdsCurveObj.points[2].ratioTo25C > 1.5, '125°C Rds ratio should exceed 1.5x');

  // Body-diode Vsd ~ 0.88 V
  assert.equal(res.fields.vsdV.status, 'direct');
  assert.ok(
    Math.abs((res.fields.vsdV.value as number) - 0.88) < 0.08,
    `Expected Vsd ~ 0.88V, got ${res.fields.vsdV.value}`
  );

  // Actual Vgs_high ~ 10V, Vgs_low ~ 0V
  assert.equal(res.fields.vgsHighV.status, 'direct');
  assert.ok(Math.abs((res.fields.vgsHighV.value as number) - 10.0) < 0.3);
  assert.equal(res.fields.vgsLowV.status, 'direct');
  assert.ok(Math.abs((res.fields.vgsLowV.value as number) - 0.0) < 0.3);

  // PWM frequency ~ 20 kHz
  assert.equal(res.fields.fswKhz.status, 'direct');
  assert.ok(Math.abs((res.fields.fswKhz.value as number) - 20.0) < 0.5);

  // Dead-time ~ 350 ns from HS+LS Vgs non-overlap
  assert.equal(res.fields.tDeadNs.status, 'direct');
  assert.ok(
    Math.abs((res.fields.tDeadNs.value as number) - 350) < 40,
    `Expected t_dead ~ 350 ns, got ${res.fields.tDeadNs.value}`
  );

  // Bus voltage ~ 48 V directly from V(Vbus)
  assert.equal(res.fields.vBusV.status, 'direct');
  assert.ok(Math.abs((res.fields.vBusV.value as number) - 48.0) < 0.5);

  // Eoss must explicitly report missing (needs device curve)
  assert.equal(res.fields.eossUj.status, 'missing');
  assert.equal(res.fields.eossUj.defaultChecked, false);

  // Waveform calibration should be verified from HS + LS channels
  assert.equal(res.waveformCalibration?.provenance, 'waveform_calibrated');
  assert.equal(res.sweepRows.length, 3);
});

test('LTspice prefill respects existing DPT LUT without overwriting or double-counting switching loss', () => {
  const demo = generateHalfBridgeTempSweepDemoChannels();
  const channels = demo.drawOrder.map((id) => demo.channels[id]);
  const res = extractLtspiceMosPrefillFromChannels(channels, {
    existingDptLut: [
      { id: 'd1', vBusV: 48, iLoadA: 30, tjC: 25, rgOhm: 4.7, eOnUj: 45, eOffUj: 30, qRrNc: 50 },
    ],
  });

  assert.equal(res.fields.eSwUj.defaultChecked, false);
  assert.equal(res.fields.eSwUj.value, null);
  assert.ok(res.fields.eSwUj.displayValue.includes('DPT LUT'));
  assert.equal(res.recommendEonIncludesQrr, false);
});

test('LTspice prefill with only high-side channels flags t_dead as missing and keeps single-side attribution estimated', () => {
  const demo = generateHalfBridgeTempSweepDemoChannels();
  const hsOnly = demo.drawOrder
    .map((id) => demo.channels[id])
    .filter((ch) => /_H\b|Vbus/i.test(ch.name));
  const res = extractLtspiceMosPrefillFromChannels(hsOnly);

  assert.equal(res.fields.tDeadNs.status, 'missing');
  assert.equal(res.fields.tDeadNs.value, null);
  assert.equal(res.hasHighAndLowSide, false);
  assert.equal(res.waveformCalibration?.provenance, 'estimated_leg_split');
});
