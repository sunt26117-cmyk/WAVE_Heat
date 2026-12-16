import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MotorParams,
  forwardVerifyPoint,
  processRuntimeLogWithAudit,
  solveSinglePoint,
} from './motorPhysics';
import {
  DEMO_MOTOR_PARAMS,
  buildDemoClosedLoopDataset,
  buildDemoOpenLoopDataset,
} from './demoData';
import {
  CalibrationReport,
  NormalizedDynoPoint,
  autoMapColumns,
  normalizeDynoDataset,
  runStepwiseCalibration,
} from './dynoCalibrator';
import { makeMap } from './benchMap';
import { mechanicalPoint, phaseFromDq, reversePoint, torqueRoot, usable } from './benchSolve';
import { quality } from './benchQuality';
import { badSample, benchEvents, runs } from './benchEvents';

function makePlanePoints(vBusV = 24): Pick<NormalizedDynoPoint, 'nRpm' | 'tNm' | 'iBusA' | 'vBusV'>[] {
  // Exact affine surface: tNm = 0.0001 * nRpm + 0.25 * iBusA
  const speeds = [1000, 2000, 3000];
  const currents = [2, 6, 10];
  const out: Pick<NormalizedDynoPoint, 'nRpm' | 'tNm' | 'iBusA' | 'vBusV'>[] = [];
  for (const nRpm of speeds) {
    for (const iBusA of currents) {
      out.push({ nRpm, iBusA, tNm: 0.0001 * nRpm + 0.25 * iBusA, vBusV });
    }
  }
  return out;
}

test('benchMap: exact hit, interior Delaunay interpolation, reverse axis, and voltage grouping', () => {
  const pts = [
    ...makePlanePoints(24),
    // Out-of-tolerance voltage group (should be ignored for 24V lookup)
    { nRpm: 1500, iBusA: 4, tNm: 99, vBusV: 48 },
  ];

  const fwd = makeMap(pts, 24, 'iBusA');
  assert.equal(fwd.count, 9);

  // Exact hit
  const exact = fwd.find(2000, 6);
  assert.equal(exact.rows.length, 1);
  assert.equal(exact.edge, 0);
  assert.ok(Math.abs(exact.value - (0.0001 * 2000 + 0.25 * 6)) < 1e-12);

  // Interior linear plane recovery
  const mid = fwd.find(1500, 4);
  assert.equal(mid.rows.length, 3);
  const wSum = mid.weights.reduce((s, w) => s + w, 0);
  assert.ok(Math.abs(wSum - 1) < 1e-9);
  assert.ok(Math.abs(mid.value - (0.0001 * 1500 + 0.25 * 4)) < 1e-9);

  // Reverse axis (tNm -> iBusA)
  const rev = makeMap(pts, 24, 'tNm');
  const revHit = rev.find(1500, 0.0001 * 1500 + 0.25 * 4);
  assert.ok(Math.abs(revHit.value - 4) < 1e-9);
});

test('benchMap: rejects out-of-hull, foldback/duplicates, collinear points, sparse edges, and non-motoring queries', () => {
  const pts = makePlanePoints(24);
  const grid = makeMap(pts, 24, 'iBusA');

  assert.throws(() => grid.find(3500, 4), /超出实测范围/);
  assert.throws(() => grid.find(0, 4), /仅正转电动区/);
  assert.throws(() => grid.find(1500, -1), /仅正转电动区/);

  // Foldback at same speed (higher current yields lower or equal torque)
  const foldback = [
    { nRpm: 1000, iBusA: 2, tNm: 0.6, vBusV: 24 },
    { nRpm: 1000, iBusA: 4, tNm: 0.5, vBusV: 24 },
    { nRpm: 2000, iBusA: 2, tNm: 0.7, vBusV: 24 },
  ];
  assert.throws(() => makeMap(foldback, 24, 'iBusA'), /重复或折返/);

  // Collinear points (cannot form a triangle)
  const collinear = [
    { nRpm: 1000, iBusA: 2, tNm: 0.5, vBusV: 24 },
    { nRpm: 2000, iBusA: 4, tNm: 1.0, vBusV: 24 },
    { nRpm: 3000, iBusA: 6, tNm: 1.5, vBusV: 24 },
  ];
  const colGrid = makeMap(collinear, 24, 'iBusA');
  assert.throws(() => colGrid.find(1500, 3), /测点不成面/);

  // Sparse long triangle edge rejection (diagonal > maxEdge)
  const sparse = [
    { nRpm: 1000, iBusA: 1, tNm: 0.2, vBusV: 24 },
    { nRpm: 1000, iBusA: 10, tNm: 2.0, vBusV: 24 },
    { nRpm: 5000, iBusA: 1, tNm: 0.3, vBusV: 24 },
    { nRpm: 5000, iBusA: 10, tNm: 2.1, vBusV: 24 },
  ];
  const sparseGrid = makeMap(sparse, 24, 'iBusA', 0.01, 0.8);
  assert.throws(() => sparseGrid.find(3000, 5.5), /测点间距过大/);

  // Wrong voltage group
  assert.throws(() => makeMap(pts, 48, 'iBusA'), /该电压档没有正转电动测点/);
});

test('benchSolve: phaseFromDq handles running and stall (rpm=0) correctly', () => {
  const run = phaseFromDq(3, 4, 1500, 0.2);
  assert.ok(Math.abs(run.peak - 5) < 1e-12);
  assert.ok(run.rms !== null && Math.abs(run.rms - 5 / Math.SQRT2) < 1e-12);
  assert.ok(Math.abs(run.copper - 1.5 * 0.2 * 25) < 1e-12);

  const stall = phaseFromDq(3, 4, 0, 0.2);
  assert.equal(stall.rms, null);
  assert.ok(Math.abs(stall.peak - 5) < 1e-12);
  assert.ok(Math.abs(stall.copper - 7.5) < 1e-12);

  assert.throws(() => phaseFromDq(NaN, 1, 1000, 0.2), /dq 或相电阻无效/);
  assert.throws(() => phaseFromDq(0, 1, 1000, 0), /dq 或相电阻无效/);
});

test('benchSolve: torqueRoot and mechanicalPoint round-trip with forwardVerifyPoint and solveSinglePoint', () => {
  // Saturated torque root returns low-current root and alternate high-current root
  const root = torqueRoot(0.1, 0.002, 0.5);
  assert.ok(root.iq > 0);
  assert.ok(root.alternate !== null && root.alternate > root.iq);
  const checkT = (0.1 * root.iq) / (1 + 0.002 * root.iq * root.iq);
  assert.ok(Math.abs(checkT - 0.5) < 1e-12);

  // Exceeding saturation peak throws
  assert.throws(() => torqueRoot(0.1, 0.01, 1.0), /超过当前饱和模型范围/);

  // Full mechanicalPoint round-trip on DEMO_MOTOR_PARAMS (13.5V, 1000 RPM, 0.10 Nm)
  const p: MotorParams = { ...DEMO_MOTOR_PARAMS };
  const v = 13.5;
  const n = 1000;
  const targetShaft = 0.1;
  const m = mechanicalPoint(v, n, targetShaft, p);
  assert.ok(Math.abs(m.f.tEstNm - targetShaft) < 1e-9);
  assert.ok(m.phase.rms !== null && Math.abs(m.phase.rms - Math.abs(m.root.iq) / Math.SQRT2) < 1e-9);

  // Feed computed iBus back to reversePoint (confirming motoring branch if dual-root) and recover torque
  const rev = reversePoint(v, m.f.iBusEstA, n, p, m.root.iq);
  assert.equal(usable(rev), true);
  assert.ok(Math.abs(rev.tEstNm - targetShaft) < 1e-6);
  assert.ok(Math.abs(rev.iqA - m.root.iq) < 1e-6);

  // Voltage overlimit rejected in mechanicalPoint
  assert.throws(() => mechanicalPoint(6, 1400, 0.15, p), /所需电压超限/);
  assert.throws(() => mechanicalPoint(13.5, 0, 0.05, p), /需要有效电压、非零转速和轴端扭矩/);
});

test('motorPhysics solveSinglePoint root selection & usable() gating preserve motoring sign and clear ambiguity on confirmation', () => {
  // Case 1: Heavily loaded motoring point where motoring root is over-modulated and negative braking root is feasible
  // Must NOT silently flip to negative braking root; must require confirmation and keep over-modulated preview until confirmed
  const resOverMotor = solveSinglePoint(13.5, 10.0, 1000, DEMO_MOTOR_PARAMS);
  assert.ok(resOverMotor.iqA > 0, 'Unconfirmed preview must stay on motoring root rather than silently flipping sign');
  assert.equal(resOverMotor.alerts.cmdSat || resOverMotor.alerts.motorSat, true);
  assert.equal(resOverMotor.alerts.iqSignAmbiguous, true);
  assert.equal(usable(resOverMotor), false);

  // Explicitly confirming the feasible negative dissipative-braking root clears ambiguity and unlocks usable()
  const feasibleNeg = resOverMotor.iqCandidatesA[0];
  assert.ok(feasibleNeg < 0);
  const resConfirmedBraking = solveSinglePoint(13.5, 10.0, 1000, DEMO_MOTOR_PARAMS, feasibleNeg);
  assert.equal(resConfirmedBraking.iqBranchConfirmed, true);
  assert.equal(resConfirmedBraking.alerts.iqSignAmbiguous, false);
  assert.ok(Math.abs(resConfirmedBraking.iqA - feasibleNeg) < 1e-6);
  assert.equal(usable(resConfirmedBraking), true);

  // Case 2: Multi-root feasible regen blocks usable() until confirmed, then clears iqSignAmbiguous
  const pAmbig: MotorParams = {
    ...DEMO_MOTOR_PARAMS,
    kePrime: 0.04,
    rLL25Ohm: 2.0,
    lLLmH: 0.01,
    betaSat: 0,
    p0A: 0,
    p0B: 0,
    rLineOhm: 0,
    iIdleA: 0,
    etaInv: 1,
    iDeadbandA: 0.01,
    rdsOnMOhm: 0,
    tDeadNs: 0,
    vSdV: 0,
  };
  const fwdAmbig = forwardVerifyPoint(-6, 1500, 24, pAmbig);
  const resUnconfirmed = solveSinglePoint(24, fwdAmbig.iBusEstA, 1500, pAmbig);
  assert.ok(resUnconfirmed.iqCandidatesA.length >= 2);
  assert.equal(resUnconfirmed.alerts.iqSignAmbiguous, true);
  assert.equal(usable(resUnconfirmed), false);

  const resConfirmed = solveSinglePoint(24, fwdAmbig.iBusEstA, 1500, pAmbig, -6);
  assert.equal(resConfirmed.iqBranchConfirmed, true);
  assert.equal(resConfirmed.alerts.iqSignAmbiguous, false);
  assert.equal(usable(resConfirmed), true);
  assert.ok(Math.abs(resConfirmed.iqA - -6) < 1e-6);

  // Case 3: All-overvoltage point is blocked by usable()
  const resOver = solveSinglePoint(6, 2.0, 1400, DEMO_MOTOR_PARAMS);
  assert.equal(resOver.alerts.cmdSat || resOver.alerts.motorSat, true);
  assert.equal(usable(resOver), false);
});

test('benchQuality: grades calibrated, stale, failed, manual, and boundary-crossing operating points', () => {
  const olDs = buildDemoOpenLoopDataset();
  const clDs = buildDemoClosedLoopDataset();
  const ol = normalizeDynoDataset(olDs, autoMapColumns(olDs.headers), 'Nm', '0-1', { requireTorque: false });
  const cl = normalizeDynoDataset(clDs, autoMapColumns(clDs.headers), 'Nm', '0-1', { requireTorque: true });

  const report = runStepwiseCalibration(ol.points, cl.points, DEMO_MOTOR_PARAMS, {
    keSource: 'open_loop_auto',
    manualN0Rpm: 1450,
    manualVTestV: 13.5,
    manualKv: 107.4,
    rsFitMode: 'locked',
  });

  // Build MAP from calibrated evaluatedPoints
  const grid = makeMap(report.evaluatedPoints, 13.5, 'iBusA');
  assert.ok(grid.count >= 4);

  const calibParams: MotorParams = {
    ...DEMO_MOTOR_PARAMS,
    kePrime: report.kePrime,
    n0Rpm: report.n0Rpm,
    p0A: report.p0A,
    p0B: report.p0B,
    betaSat: report.betaSat,
  };

  // Query an interior point covered by the demo closed-loop dataset
  const samplePt = report.evaluatedPoints[Math.floor(report.evaluatedPoints.length / 2)];
  const rUnconfirmed = solveSinglePoint(samplePt.vBusV, samplePt.iBusA, samplePt.nRpm, calibParams);
  const mapHit = grid.find(samplePt.nRpm, samplePt.iBusA);
  // On high-Rs DEMO_MOTOR_PARAMS, dual feasible roots require explicit confirmation before leaving 仅诊断
  if (rUnconfirmed.alerts.iqSignAmbiguous) {
    const qBlocked = quality(rUnconfirmed, calibParams, report, false, mapHit.value, 0.05);
    assert.equal(qBlocked.blocked, true);
    assert.equal(qBlocked.label, '仅诊断');
  }
  const confirmedIq = rUnconfirmed.iqCandidatesA.find((c) => c > 0) ?? rUnconfirmed.iqA;
  const r = solveSinglePoint(samplePt.vBusV, samplePt.iBusA, samplePt.nRpm, calibParams, confirmedIq);
  const qOk = quality(r, calibParams, report, false, mapHit.value, 0.05);
  assert.equal(qOk.blocked, false);
  assert.ok(qOk.residual !== null && Number.isFinite(qOk.residual));
  assert.ok(qOk.range !== null && qOk.range[0] < qOk.range[1]);
  assert.equal(qOk.label, report.status === 'ok' && qOk.holdout !== null ? '可对照台架' : '需要复核');

  // Stale report blocks downstream use
  const qStale = quality(r, calibParams, report, true, mapHit.value, 0.05);
  assert.equal(qStale.blocked, true);
  assert.equal(qStale.label, '仅诊断');
  assert.ok(qStale.notes.some((x) => x.includes('请重新标定')));

  // Failed report blocks downstream use
  const failedReport: CalibrationReport = { ...report, status: 'failed' };
  const qFailed = quality(r, calibParams, failedReport, false, mapHit.value, 0.05);
  assert.equal(qFailed.blocked, true);
  assert.equal(qFailed.label, '仅诊断');
  assert.ok(qFailed.notes.some((x) => x.includes('标定失败')));

  // Manual parameter mode (null report) allows review without blocking when usable
  const qManual = quality(r, calibParams, null, false, null, 0.05);
  assert.equal(qManual.blocked, false);
  assert.equal(qManual.label, '需要复核');
  assert.ok(qManual.notes.some((x) => x.includes('无实测标定')));

  // Perturbation crossing zero-drift boundary drops range and emits note
  const qCross = quality(r, calibParams, report, false, mapHit.value, samplePt.iBusA + 1.0);
  assert.equal(qCross.range, null);
  assert.ok(qCross.notes.some((x) => x.includes('跨越分支或边界')));
});

test('benchEvents: runs debounces hold/recover, handles open events, gap cuts, bad samples, and monotonic guard', () => {
  // Brief glitch (< hold=0.05) ignored; sustained event with short dip (< recover=0.05) merged; long dip splits
  const samples = [
    { t: 0.00, hit: true, peak: 5 },
    { t: 0.02, hit: true, peak: 6 },
    { t: 0.04, hit: false, peak: 1 }, // duration 0.02 < 0.05 -> dropped
    { t: 0.10, hit: true, peak: 8 },
    { t: 0.16, hit: true, peak: 12 }, // duration 0.06 >= 0.05 -> armed
    { t: 0.18, hit: false, peak: 1 }, // brief dip 0.02 < 0.05 -> merged
    { t: 0.20, hit: true, peak: 15 },
    { t: 0.22, hit: false, peak: 1 },
    { t: 0.28, hit: false, peak: 1 }, // recovered (0.28 - 0.22 = 0.06 >= 0.05)
    { t: 0.30, hit: true, peak: 9 },
    { t: 0.36, hit: true, peak: 10 }, // open at end
  ];
  const ev = runs(samples, 0.05, 0.05);
  assert.equal(ev.length, 2);
  assert.ok(Math.abs(ev[0].start - 0.10) < 1e-9);
  assert.ok(Math.abs(ev[0].end - 0.20) < 1e-9);
  assert.equal(ev[0].peak, 15);
  assert.equal(ev[0].open, false);

  assert.ok(Math.abs(ev[1].start - 0.30) < 1e-9);
  assert.ok(Math.abs(ev[1].end - 0.36) < 1e-9);
  assert.equal(ev[1].peak, 10);
  assert.equal(ev[1].open, true);

  // Gap boundary hard-splits continuous hit
  const gapSamples = [
    { t: 0.00, hit: true, peak: 3 },
    { t: 0.06, hit: true, peak: 4 },
    { t: 0.50, hit: true, peak: 7, cut: true },
    { t: 0.56, hit: true, peak: 8 },
  ];
  const gapEv = runs(gapSamples, 0.05, 0.05);
  assert.equal(gapEv.length, 2);
  assert.equal(gapEv[0].end, 0.06);
  assert.equal(gapEv[1].start, 0.50);

  // Non-increasing time throws
  assert.throws(
    () =>
      runs(
        [
          { t: 0.1, hit: true, peak: 1 },
          { t: 0.1, hit: true, peak: 2 },
        ],
        0.05,
        0.05
      ),
    /时间轴必须严格递增/
  );
  assert.throws(() => runs([], -1, 0), /持续时间无效/);
});

test('benchEvents: integrates with processRuntimeLogWithAudit and isolates badSample from physical alerts', () => {
  // Build a log with a low-frequency segment, a large timestamp gap, and a saturated segment
  const raw = [
    { timeS: 0.00, vMeasV: 13.5, iBusA: 2.0, nRpm: 15 },
    { timeS: 0.02, vMeasV: 13.5, iBusA: 2.2, nRpm: 15 },
    { timeS: 0.04, vMeasV: 13.5, iBusA: 2.5, nRpm: 15 },
    { timeS: 0.06, vMeasV: 13.5, iBusA: 2.4, nRpm: 15 },
    // Large sampling gap -> triggers gapBoundary
    { timeS: 2.00, vMeasV: 6.0, iBusA: 1.5, nRpm: 1400 },
    { timeS: 2.02, vMeasV: 6.0, iBusA: 1.6, nRpm: 1400 },
    { timeS: 2.04, vMeasV: 6.0, iBusA: 1.8, nRpm: 1400 },
    { timeS: 2.06, vMeasV: 6.0, iBusA: 1.7, nRpm: 1400 },
  ];

  const audit = processRuntimeLogWithAudit(raw, 0, DEMO_MOTOR_PARAMS);
  const events = benchEvents(audit.rows, 0.05, 0.05);
  assert.ok(events.some((e) => e.name === '低电频提示'));
  assert.ok(events.some((e) => e.name === '调制超限'));

  // Inject an invalid sample (filterValid = false) and ensure badSample detects it and emits '采样无效'
  const modified = audit.rows.map((row, idx) =>
    idx === 1 ? { ...row, filterValid: false, iBusFilteredA: Number.NaN } : row
  );
  assert.equal(badSample(modified[1]), true);
  assert.equal(badSample(modified[0]), false);
  const eventsWithBad = benchEvents(modified, 0.05, 0.05);
  const invalidEv = eventsWithBad.find((e) => e.name === '采样无效');
  assert.ok(invalidEv);
  assert.ok(Number.isNaN(invalidEv.peak));
});
