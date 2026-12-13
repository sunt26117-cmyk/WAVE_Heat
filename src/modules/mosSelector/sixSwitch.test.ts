import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOperatingPointSnapshotFromDyno,
  previewDynoOperatingPointForMosConfig,
} from '../../integration/dynoToMosBridge';
import { DEFAULT_CONFIG as cfg, DEFAULT_DEVICES } from './presets';
import { buildWavePacket } from './wavePush';
import { convertWavePacketToScopeTab } from './scopePushBridge';
import { defaultWaveOptions } from './mosWaveform';

const dev = DEFAULT_DEVICES[0];
const options = { ...defaultWaveOptions, overlay: false, six: true, angleDeg: 0 };
test('Full electrical period: simultaneous sinusoidal A/B/C, device currents, phase reversal and scope view', () => {
  for (const electricalHz of [100, -137]) {
    const packet = buildWavePacket(dev, cfg, {
      ...options,
      fullElectricalCycle: true,
      electricalHz,
      model: electricalHz > 0 ? 'L1' : 'L2',
      recovery: true,
    });
    const { capture, referenceOverlapW } = packet.runs[0];
    const t = capture.time;
    assert.ok(Math.abs(t[t.length - 1] - 1 / Math.abs(electricalHz)) < 1e-12);
    assert.ok(Math.abs(capture.audit.overlapW / referenceOverlapW - 1) < 0.005);
    assert.ok(capture.traces.every((tr) => tr.t === t));
    const v = Object.fromEntries(capture.traces.map((tr) => [tr.name, tr.v]));
    for (let j = 0; j < t.length; j++) {
      assert.ok(!j || t[j] > t[j - 1]);
      assert.ok(Math.abs(v.I_load_A[j] + v.I_load_B[j] + v.I_load_C[j]) < 1e-5);
    }
    for (const [k, p] of ['A', 'B', 'C'].entries()) {
      const current = v['I_load_' + p];
      const [h, l] = [p + 'H', p + 'L'];
      const ih = v['Id_' + h],
        il = v['Id_' + l],
        vh = v['Vds_' + h],
        vl = v['Vds_' + l],
        ph = v['PWM_' + h],
        pl = v['PWM_' + l];
      let integral = 0;
      for (let j = 0; j < t.length; j++) {
        const expected = cfg.iload.typ * Math.SQRT2 * Math.sin(2 * Math.PI * (electricalHz * t[j] - k / 3));
        assert.ok(Math.abs(current[j] - expected) < 1e-5);
        assert.ok(Math.abs(ih[j] - il[j] - current[j]) < 1e-4);
        assert.ok(Math.abs(vh[j] + vl[j] - cfg.vbus.typ) < 1e-4);
        assert.ok(!ph[j] || !pl[j]);
        if (j) integral += (current[j] ** 2 + current[j - 1] ** 2) * 0.5 * (t[j] - t[j - 1]);
      }
      assert.ok(Math.abs(Math.sqrt(integral / t[t.length - 1]) - cfg.iload.typ) < 1e-4);
    }
    const { tab } = convertWavePacketToScopeTab(packet);
    const visible = Object.values(tab.channels).filter((c) => c.visible);
    assert.deepEqual(
      visible.map((c) => c.name),
      ['I_load_A', 'I_load_B', 'I_load_C'],
    );
    assert.equal(new Set(visible.map((c) => c.color)).size, 3);
    assert.equal(tab.separateView, false);
    assert.equal(tab.activeChannelId, 'mos_i_load_a');
  }
});
test('Dyno frequency reaches Push. Short PWM windows evolve continuously and explicit 0 Hz freezes the current', () => {
  const snapshot = buildOperatingPointSnapshotFromDyno({
    vBusV: 13.5,
    iqPeakA: 50,
    isStall: false,
    rpm: 1500,
    feHz: 100,
    modDepthM: 0.4,
    normalizedDepth: 0.65,
    phiCmdDeg: 10,
    fswKhz: 20,
    tDeadNs: 500,
    tAmbC: 25,
  });
  const { nextCfg } = previewDynoOperatingPointForMosConfig(snapshot, cfg);
  const packet = buildWavePacket(dev, nextCfg, { ...options, cycles: 1 });
  assert.equal(packet.options.electricalHz, 100);
  const { traces } = packet.runs[0].capture;
  const a = traces.find((t) => t.name === 'I_load_A')!;
  assert.ok(new Set(a.v).size > 100);
  assert.ok(Math.abs(a.v[a.v.length - 1] - 50 * Math.sin(Math.PI / 100)) < 0.0001);
  const frozen = buildWavePacket(dev, nextCfg, { ...options, electricalHz: 0 });
  assert.equal(new Set(frozen.runs[0].capture.traces.find((t) => t.name === 'I_load_B')!.v).size, 1);
  for (const electricalHz of [0, 1])
    assert.throws(
      () => buildWavePacket(dev, nextCfg, { ...options, fullElectricalCycle: true, electricalHz }),
      /完整电周期/,
    );
});
test('DPWM1 clamping stays continuous, branch currents reflect parallel devices without scaling phase current', () => {
  const packet = buildWavePacket(
    dev,
    { ...cfg, parallelCount: 2, dynoModulation: { normalizedDepth: 0.8, phaseOffsetDeg: 0, mode: 'DPWM1' } },
    { ...options, angleDeg: 90, electricalHz: 100 },
  );
  const v = Object.fromEntries(packet.runs[0].capture.traces.map((tr) => [tr.name, tr.v]));
  assert.ok(v.PWM_AH.every((x) => x > 0));
  assert.ok(v.DeadTime_A.every((x) => x === 0));
  assert.ok(Math.abs(v.I_load_A[0] - Math.SQRT2 * cfg.iload.typ) < 1e-5);
  assert.ok(
    v.I_load_A.every(
      (x, j) => Math.abs(x / 2 - v.I_branch_A[j]) < 1e-5 && Math.abs(x / 2 - v.Id_AH[j] + v.Id_AL[j]) < 1e-5,
    ),
  );
});
