import test from 'node:test';
import assert from 'node:assert/strict';
import {
  describeHalfBridgeTiming,
  resolveHalfBridgeTiming,
} from './physics/halfBridgeTiming';

const T_16KHZ_NS = 1e9 / 16_000; // 62500 ns

test('resolveHalfBridgeTiming matches all 10 reference acceptance table points at 16 kHz', () => {
  const cases: {
    duty: number;
    deadNs: number;
    effDeadNs: number;
    hsPct: number;
    lsPct: number;
    deadPct: number;
    hsEdge: boolean;
    lsEdge: boolean;
    clamped: boolean;
    swallowed: 'NONE' | 'HS' | 'LS' | 'BOTH';
  }[] = [
    { duty: 0.8, deadNs: 0, effDeadNs: 0, hsPct: 80, lsPct: 20, deadPct: 0, hsEdge: true, lsEdge: true, clamped: false, swallowed: 'NONE' },
    { duty: 0.8, deadNs: 1_000, effDeadNs: 1_000, hsPct: 78.4, lsPct: 18.4, deadPct: 3.2, hsEdge: true, lsEdge: true, clamped: false, swallowed: 'NONE' },
    { duty: 0.8, deadNs: 10_000, effDeadNs: 10_000, hsPct: 64, lsPct: 4, deadPct: 32, hsEdge: true, lsEdge: true, clamped: false, swallowed: 'NONE' },
    { duty: 0.8, deadNs: 12_500, effDeadNs: 12_500, hsPct: 60, lsPct: 0, deadPct: 40, hsEdge: true, lsEdge: false, clamped: false, swallowed: 'LS' },
    { duty: 0.8, deadNs: 16_000, effDeadNs: 12_500, hsPct: 60, lsPct: 0, deadPct: 40, hsEdge: true, lsEdge: false, clamped: true, swallowed: 'LS' },
    { duty: 0.8, deadNs: 20_000, effDeadNs: 12_500, hsPct: 60, lsPct: 0, deadPct: 40, hsEdge: true, lsEdge: false, clamped: true, swallowed: 'LS' },
    { duty: 0.2, deadNs: 16_000, effDeadNs: 12_500, hsPct: 0, lsPct: 60, deadPct: 40, hsEdge: false, lsEdge: true, clamped: true, swallowed: 'HS' },
    { duty: 0.5, deadNs: 40_000, effDeadNs: 31_250, hsPct: 0, lsPct: 0, deadPct: 100, hsEdge: false, lsEdge: false, clamped: true, swallowed: 'BOTH' },
    { duty: 0.0, deadNs: 16_000, effDeadNs: 0, hsPct: 0, lsPct: 100, deadPct: 0, hsEdge: false, lsEdge: false, clamped: false, swallowed: 'NONE' },
    { duty: 1.0, deadNs: 16_000, effDeadNs: 0, hsPct: 100, lsPct: 0, deadPct: 0, hsEdge: false, lsEdge: false, clamped: false, swallowed: 'NONE' },
  ];

  for (const c of cases) {
    const r = resolveHalfBridgeTiming(T_16KHZ_NS, c.duty, c.deadNs);
    const tag = `D=${c.duty * 100}%, dead=${c.deadNs}ns`;
    assert.ok(Math.abs(r.effectiveDeadNs - c.effDeadNs) < 1e-6, `${tag}: effDeadNs=${r.effectiveDeadNs}`);
    assert.ok(Math.abs(r.hsDuty * 100 - c.hsPct) < 1e-6, `${tag}: hsPct=${r.hsDuty * 100}`);
    assert.ok(Math.abs(r.lsDuty * 100 - c.lsPct) < 1e-6, `${tag}: lsPct=${r.lsDuty * 100}`);
    assert.ok(Math.abs(r.deadDuty * 100 - c.deadPct) < 1e-6, `${tag}: deadPct=${r.deadDuty * 100}`);
    assert.equal(r.hsHasPwmEdges, c.hsEdge, `${tag}: hsHasPwmEdges`);
    assert.equal(r.lsHasPwmEdges, c.lsEdge, `${tag}: lsHasPwmEdges`);
    assert.equal(r.deadClamped, c.clamped, `${tag}: deadClamped`);
    const swallowed = r.bothSwallowed
      ? 'BOTH'
      : r.hsSwallowed
        ? 'HS'
        : r.lsSwallowed
          ? 'LS'
          : 'NONE';
    assert.equal(swallowed, c.swallowed, `${tag}: swallowed`);
    assert.ok(Math.abs(r.hsDuty + r.lsDuty + r.deadDuty - 1) < 1e-12, `${tag}: duty sum != 1`);
  }
});

test('resolveHalfBridgeTiming preserves strict time conservation over 1000 duty × dead-time grid points', () => {
  const duties = Array.from({ length: 40 }, (_, i) => i / 39);
  const deadFractions = Array.from({ length: 25 }, (_, j) => (j / 24) * 1.2); // 0 to 1.2*T

  for (const d of duties) {
    for (const df of deadFractions) {
      const deadNs = df * T_16KHZ_NS;
      const r = resolveHalfBridgeTiming(T_16KHZ_NS, d, deadNs);
      assert.ok(r.hsOnNs >= -1e-9, `hsOnNs < 0 at d=${d}, df=${df}`);
      assert.ok(r.lsOnNs >= -1e-9, `lsOnNs < 0 at d=${d}, df=${df}`);
      assert.ok(r.totalDeadNs >= -1e-9, `totalDeadNs < 0 at d=${d}, df=${df}`);
      assert.ok(r.effectiveDeadNs >= 0 && r.effectiveDeadNs <= r.maxDeadNs + 1e-9);
      assert.ok(Math.abs(r.hsOnNs + r.lsOnNs + r.totalDeadNs - T_16KHZ_NS) < 1e-6);
      assert.ok(Math.abs(r.hsDuty + r.lsDuty + r.deadDuty - 1) < 1e-12);
    }
  }
});

test('resolveHalfBridgeTiming transitions continuously across single-side clamping boundary without jumping to 100%', () => {
  const deadValues = [12_000, 12_499, 12_500, 12_501, 16_000, 20_000];
  const results = deadValues.map((deadNs) => resolveHalfBridgeTiming(T_16KHZ_NS, 0.8, deadNs));

  // Monotonically non-increasing hsDuty from 12000ns -> 12500ns, then flat plateau at 60%
  assert.ok(results[0].hsDuty > results[1].hsDuty);
  assert.ok(results[1].hsDuty >= results[2].hsDuty);
  assert.ok(Math.abs(results[1].hsDuty - results[2].hsDuty) < 1e-4);
  for (const r of results.slice(2)) {
    assert.ok(Math.abs(r.hsDuty - 0.6) < 1e-9);
    assert.equal(r.lsDuty, 0);
    assert.ok(Math.abs(r.deadDuty - 0.4) < 1e-9);
    assert.equal(r.hsHasPwmEdges, true);
    assert.equal(r.lsHasPwmEdges, false);
  }
});

test('describeHalfBridgeTiming generates concise diagnostics for clamped and swallowed states', () => {
  const normal = resolveHalfBridgeTiming(T_16KHZ_NS, 0.8, 1_000);
  assert.equal(describeHalfBridgeTiming(normal), '');

  const lsClamped = resolveHalfBridgeTiming(T_16KHZ_NS, 0.8, 16_000);
  const lsText = describeHalfBridgeTiming(lsClamped);
  assert.ok(lsText.includes('自动限幅') && lsText.includes('低边PWM脉冲被吞没') && lsText.includes('高边保持PWM开关'));

  const hsClamped = resolveHalfBridgeTiming(T_16KHZ_NS, 0.2, 16_000);
  const hsText = describeHalfBridgeTiming(hsClamped);
  assert.ok(hsText.includes('自动限幅') && hsText.includes('高边PWM脉冲被吞没') && hsText.includes('低边保持PWM开关'));

  const bothClamped = resolveHalfBridgeTiming(T_16KHZ_NS, 0.5, 40_000);
  const bothText = describeHalfBridgeTiming(bothClamped);
  assert.ok(bothText.includes('高低边PWM脉冲均被吞没') && bothText.includes('100.00%'));
});
