import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { TabState, WaveformChannel } from '../types/models';
import {
  computeSafe125VerticalFit,
  fitChannelTo125,
  syncSameUnitChannelsScale,
} from './oscilloscopeScale';
import { performAutoSet } from './autoSet';
import {
  buildDptResultFromSnapshot,
  computeDptScopedTimeRange,
  computePulseDutySummary,
  computeUnifiedThermalSnapshot,
} from './unifiedThermalSnapshot';
import { buildDptBoundaryPowerPoints } from './focThermal/singleLegAutoSync';
import {
  computeMultiTempUnifiedSnapshot,
  fitMeasuredRdsOnVsTemp,
} from './focWaveformExtractor';
import {
  buildLossPulsePairs,
  filterLossPulsePairs,
  findPulsePairForEventId,
} from './lossEventInspectorCanvas';
import { autoMatchGlobalChannelMap } from './thermalChannelMatcher';

function makeChannel(
  id: string,
  name: string,
  unit: string,
  t: number[],
  v: number[]
): WaveformChannel {
  const dt = t.length > 1 ? t[1] - t[0] : 1e-6;
  return {
    id,
    name,
    unit,
    color: '#38bdf8',
    t: Float64Array.from(t),
    v: Float32Array.from(v),
    dt,
    visible: true,
    voltsPerDiv: 1,
    vOffset: 0,
    vMin: -4,
    vMax: 4,
    timeShift: 0,
    coupling: 'DC',
    inverted: false,
    isMath: false,
  } as unknown as WaveformChannel;
}

function makeMockTab(channels: WaveformChannel[]): TabState {
  const map: Record<string, WaveformChannel> = {};
  for (const ch of channels) map[ch.id] = ch;
  return {
    id: 'tab_test',
    fileName: 'test.txt',
    channels: map,
    drawOrder: channels.map((c) => c.id),
    activeChannelId: channels[0]?.id ?? null,
    view: {
      startIdx: 0,
      endIdx: Math.max(1, (channels[0]?.v.length ?? 2) - 1),
      zoomLevel: 1,
    },
    cursors: {
      enabled: false,
      x1: null,
      x2: null,
      y1: null,
      y2: null,
      yChannelId: null,
      activeDrag: null,
    },
    trigger: {
      enabled: false,
      sourceId: null,
      level: 0,
      slope: 'rising',
    },
    mathFormulas: [],
    measurements: {
      enabled: false,
      gate: 'entire',
      selectedChannelIds: [],
    },
  } as unknown as TabState;
}

function findRealFocFixturePath(): string | null {
  for (const rel of [
    'tests/fixtures/PSIM_FOC_IDSimu_1_31d72244.txt',
    'public/assets/aistudio/PSIM_FOC_IDSimu_1_31d72244.txt',
  ]) {
    const candidate = path.resolve(process.cwd(), rel);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function loadRealFocFixture(fixturePath: string): WaveformChannel[] {
  const raw = fs.readFileSync(fixturePath, 'utf8');
  const lines = raw.trim().split(/\r?\n/);
  const headers = lines[0].trim().split(/\s+/);
  const n = lines.length - 1;
  const t = new Float64Array(n);
  const cols = headers.slice(1).map(() => new Float32Array(n));
  for (let i = 0; i < n; i++) {
    const parts = lines[i + 1].trim().split(/\s+/);
    t[i] = Number(parts[0]);
    for (let c = 0; c < cols.length; c++) {
      cols[c][i] = Number(parts[c + 1]);
    }
  }
  const dt = n > 1 ? (t[n - 1] - t[0]) / (n - 1) : 1e-7;
  return headers.slice(1).map((name, idx) => ({
    id: `ch_${idx}`,
    name,
    unit: name.startsWith('I') || name.startsWith('-I') ? 'A' : 'V',
    color: '#38bdf8',
    t,
    v: cols[idx],
    dt,
    visible: true,
    voltsPerDiv: 1,
    vOffset: 0,
    vMin: -4,
    vMax: 4,
    timeShift: 0,
    coupling: 'DC',
    inverted: false,
    isMath: false,
  })) as unknown as WaveformChannel[];
}

test('computeSafe125VerticalFit & fitChannelTo125 never clip top/bottom grid borders', () => {
  const cases: Array<[number, number]> = [
    [0, 16.9],
    [-10.55, 15.96],
    [-0.2, 48.8],
    [11.95, 12.05],
    [-150, 220],
  ];
  for (const [lo, hi] of cases) {
    const fit = computeSafe125VerticalFit(lo, hi, 0.45);
    const topDiv = (hi + fit.vOffset) / fit.voltsPerDiv;
    const botDiv = (lo + fit.vOffset) / fit.voltsPerDiv;
    assert.ok(topDiv <= 3.6, `topDiv=${topDiv} clipped for [${lo}, ${hi}]`);
    assert.ok(botDiv >= -3.6, `botDiv=${botDiv} clipped for [${lo}, ${hi}]`);
    assert.ok(hi < fit.vMax && lo > fit.vMin, `Signal outside [vMin, vMax] for [${lo}, ${hi}]`);

    const ch = makeChannel('c1', 'Vtest', 'V', [0, 1e-6, 2e-6], [lo, (lo + hi) / 2, hi]);
    fitChannelTo125(ch);
    assert.ok(ch.voltsPerDiv !== undefined && ch.vOffset !== undefined);
    const chTop = (hi + ch.vOffset) / ch.voltsPerDiv;
    const chBot = (lo + ch.vOffset) / ch.voltsPerDiv;
    assert.ok(chTop <= 3.65, `fitChannelTo125 top=${chTop} clipped for [${lo}, ${hi}]`);
    assert.ok(chBot >= -3.65, `fitChannelTo125 bot=${chBot} clipped for [${lo}, ${hi}]`);
  }
});

test('syncSameUnitChannelsScale & performAutoSet fit union of same-unit channels without overflow', () => {
  const t = Array.from({ length: 400 }, (_, i) => i * 1e-6);
  const v1 = t.map((_, i) => (i % 20 < 10 ? 15.8 : -4.2));
  const v2 = t.map((_, i) => (i % 20 < 10 ? 48.5 : -1.5));
  const ch1 = makeChannel('v1', 'Vgs', 'V', t, v1);
  const ch2 = makeChannel('v2', 'Vds', 'V', t, v2);
  const tab = makeMockTab([ch1, ch2]);

  const synced = syncSameUnitChannelsScale(tab, 'v1');
  assert.ok(synced);
  assert.equal(ch1.voltsPerDiv, ch2.voltsPerDiv);
  assert.equal(ch1.vOffset, ch2.vOffset);
  for (const [ch, vals] of [
    [ch1, v1],
    [ch2, v2],
  ] as const) {
    assert.ok(ch.voltsPerDiv !== undefined && ch.vOffset !== undefined);
    const maxV = Math.max(...vals);
    const minV = Math.min(...vals);
    assert.ok((maxV + ch.vOffset) / ch.voltsPerDiv <= 3.65);
    assert.ok((minV + ch.vOffset) / ch.voltsPerDiv >= -3.65);
  }

  const autoRes = performAutoSet(tab.channels, tab.drawOrder, tab.view);
  for (const [ch, vals] of [
    [ch1, v1],
    [ch2, v2],
  ] as const) {
    const upd = autoRes.updatedChannels[ch.id];
    assert.ok(upd);
    const maxV = Math.max(...vals);
    const minV = Math.min(...vals);
    assert.ok((maxV + upd.vOffset) / upd.voltsPerDiv <= 3.65);
    assert.ok((minV + upd.vOffset) / upd.voltsPerDiv >= -3.65);
  }
});

test('Real PSIM FOC fixture: DPT auto-scoping, variable pulse duty, paired pulse inspector & single-temp Rds(on)', (t) => {
  const fixturePath = findRealFocFixturePath();
  if (!fixturePath) {
    t.skip('Optional local PSIM FOC fixture not present in tests/fixtures/');
    return;
  }
  const channels = loadRealFocFixture(fixturePath);
  const findId = (exact: string) => channels.find((c) => c.name === exact)?.id ?? '';
  const map = {
    ...autoMatchGlobalChannelMap(channels),
    topology: 'half_bridge' as const,
    vhds: findId('V(BUS,HS)'),
    vhgs: findId('V(HG,HS)'),
    vlds: findId('V(hs)'),
    vlgs: findId('V(lg)'),
    ihds: findId('-Is(M1)'),
    ilds: findId('-Is(M2)'),
    ia: findId('I(C18)-I(RsA)'),
  };

  const vhgs = channels.find((c) => c.id === map.vhgs);
  const ia = channels.find((c) => c.id === map.ia);
  assert.ok(vhgs, 'Expected VHgs channel');
  assert.ok(ia, 'Expected IA phase current channel');

  // 1) DPT fixed_duty auto-scope -> strictly <= 10 pulses
  const fixedScope = computeDptScopedTimeRange({
    vgsCh: vhgs,
    regime: 'fixed_duty',
    phaseCh: ia,
    maxPulses: 10,
  });
  assert.ok(fixedScope.tStart !== undefined && fixedScope.tEnd !== undefined);
  assert.ok(fixedScope.tEnd > fixedScope.tStart);
  assert.ok(
    fixedScope.tEnd - fixedScope.tStart < (vhgs.t[vhgs.t.length - 1] - vhgs.t[0]) * 0.5,
    'Fixed-duty DPT scope should be much shorter than full FOC waveform'
  );
  const fixedSnap = computeUnifiedThermalSnapshot({
    channels,
    globalMap: map,
    operatingRegime: 'fixed_duty',
    tStart: fixedScope.tStart,
    tEnd: fixedScope.tEnd,
  });
  assert.ok(fixedSnap.valid && fixedSnap.highSide);
  assert.ok(
    fixedSnap.highSide.loss.completeCycleCount <= 12,
    `Expected <= 12 PWM cycles in fixed_duty DPT scope, got ${fixedSnap.highSide.loss.completeCycleCount}`
  );

  // 2) DPT foc_elec_cycle auto-scope -> strictly 1 electrical cycle
  const focScope = computeDptScopedTimeRange({
    vgsCh: vhgs,
    regime: 'foc_elec_cycle',
    phaseCh: ia,
    maxPulses: 10,
  });
  assert.ok(focScope.tStart !== undefined && focScope.tEnd !== undefined);
  const focDptSnap = computeUnifiedThermalSnapshot({
    channels,
    globalMap: map,
    operatingRegime: 'foc_elec_cycle',
    tStart: focScope.tStart,
    tEnd: focScope.tEnd,
  });
  assert.ok(focDptSnap.valid && focDptSnap.highSide);

  // 3) Pulse Duty % summary on FOC waveform
  const hsEvents = focDptSnap.highSide.loss.events;
  const onEvents = hsEvents.filter((e) => e.type === 'turn_on');
  assert.ok(onEvents.length >= 4, 'Expected multiple turn-on events in 1 FOC electrical cycle');
  const dutyA = computePulseDutySummary(focDptSnap.highSide.loss, onEvents[0].id, null);
  const dutyB = computePulseDutySummary(
    focDptSnap.highSide.loss,
    onEvents[Math.floor(onEvents.length / 2)].id,
    null
  );
  assert.equal(dutyA.isVariableDuty, true);
  assert.ok(dutyA.minDutyPct !== null && dutyA.maxDutyPct !== null);
  assert.ok(dutyA.maxDutyPct - dutyA.minDutyPct > 10, 'FOC electrical cycle duty should vary > 10%');
  assert.ok(dutyA.selectedPulseDutyPct !== null && dutyB.selectedPulseDutyPct !== null);
  assert.notEqual(
    dutyA.selectedPulseDutyPct.toFixed(1),
    dutyB.selectedPulseDutyPct.toFixed(1),
    'Switching selected pulse in FOC mode should update displayed pulse duty %'
  );

  // 4) Single-temperature Rds(on) extraction on real FOC fixture
  const multiRes = computeMultiTempUnifiedSnapshot({
    channels,
    globalMap: map,
    operatingRegime: 'foc_elec_cycle',
  });
  assert.ok(multiRes.valid && multiRes.steps.length === 1);
  const rdsFit = fitMeasuredRdsOnVsTemp(multiRes.steps, 25);
  assert.equal(rdsFit.valid, true, 'Single-temperature FOC waveform must produce valid Rds(on) fit');
  assert.equal(rdsFit.highPoints.length, 1);
  assert.equal(rdsFit.lowPoints.length, 1);
  assert.ok(
    rdsFit.highPoints[0].rdsMohm > 2.0 && rdsFit.highPoints[0].rdsMohm < 4.0,
    `Expected HS Rds(on) ~2.86 mΩ, got ${rdsFit.highPoints[0].rdsMohm}`
  );
  assert.ok(
    rdsFit.lowPoints[0].rdsMohm > 2.0 && rdsFit.lowPoints[0].rdsMohm < 4.0,
    `Expected LS Rds(on) ~2.86 mΩ, got ${rdsFit.lowPoints[0].rdsMohm}`
  );

  // 5) Paired pulse builder for migrated Single-Leg Event Inspector
  const pairs = buildLossPulsePairs(focDptSnap.highSide.loss.events);
  assert.ok(pairs.length > 0);
  const completePairs = pairs.filter((p) => p.onEvent && p.offEvent);
  assert.ok(completePairs.length >= 4, 'Expected paired ON+OFF pulses');
  const samplePair = completePairs[1];
  assert.equal(
    findPulsePairForEventId(pairs, samplePair.onEvent!.id)?.pulseIndex,
    samplePair.pulseIndex
  );
  assert.equal(
    findPulsePairForEventId(pairs, samplePair.offEvent!.id)?.pulseIndex,
    samplePair.pulseIndex
  );
  const filteredAll = filterLossPulsePairs(pairs, 'all');
  assert.equal(filteredAll.length, pairs.length);

  // 6) Verify DPT pulse switching produces genuinely distinct ON/OFF window timestamps & energies
  const firstPair = completePairs[0];
  const laterPair = completePairs[Math.min(completePairs.length - 1, 3)];
  assert.ok(firstPair.onEvent && firstPair.offEvent && laterPair.onEvent && laterPair.offEvent);
  const dptA = buildDptResultFromSnapshot(focDptSnap, 'high', channels, {
    onEventId: firstPair.onEvent.id,
    offEventId: firstPair.offEvent.id,
  });
  const dptB = buildDptResultFromSnapshot(focDptSnap, 'high', channels, {
    onEventId: laterPair.onEvent.id,
    offEventId: laterPair.offEvent.id,
  });
  assert.ok(dptA && dptB && dptA.valid && dptB.valid);
  assert.ok(dptA.onWindow && dptB.onWindow && dptA.offWindow && dptB.offWindow);
  assert.notEqual(
    dptA.onWindow.startTime,
    dptB.onWindow.startTime,
    'Switching DPT ON event must change onWindow.startTime'
  );
  assert.notEqual(
    dptA.offWindow.startTime,
    dptB.offWindow.startTime,
    'Switching DPT OFF event must change offWindow.startTime'
  );
  assert.notEqual(
    dptA.onWindow.eventId,
    dptB.onWindow.eventId,
    'Switching DPT ON event must update onWindow.eventId'
  );
  assert.notEqual(
    dptA.offWindow.eventId,
    dptB.offWindow.eventId,
    'Switching DPT OFF event must update offWindow.eventId'
  );
});

test('buildDptBoundaryPowerPoints clamps exact tStart/tEnd and zero-crossing knots for complete shading polygons', () => {
  // Sparse switching ramp where tStart and tEnd sit strictly between raw samples, and P(t) crosses zero
  const time = Float64Array.from([0, 10e-9, 20e-9, 30e-9, 40e-9]);
  const vds = Float32Array.from([0, 20, 40, 40, 40]);
  const ids = Float32Array.from([20, 15, 5, -5, -10]);
  const tStart = 5e-9;
  const tEnd = 35e-9;

  const pts = buildDptBoundaryPowerPoints(time, vds, ids, tStart, tEnd, 600);
  assert.ok(pts.length >= 5, `Expected interpolated boundary + interior + zero-crossing points, got ${pts.length}`);
  assert.ok(Math.abs(pts[0].t - tStart) < 1e-15, 'First point must sit flush at tStart');
  assert.ok(Math.abs(pts[pts.length - 1].t - tEnd) < 1e-15, 'Last point must sit flush at tEnd');
  // Linearly interpolated P(t): P(0)=0W, P(10ns)=300W => P(5ns)=150W (flush left boundary -> complete bottom-left corner)
  assert.ok(Math.abs(pts[0].p - 150) < 1e-3, `Expected P(tStart)=150W, got ${pts[0].p}`);
  // Linearly interpolated P(t): P(30ns)=-200W, P(40ns)=-400W => P(35ns)=-300W (flush right boundary -> complete bottom-right corner)
  assert.ok(Math.abs(pts[pts.length - 1].p - -300) < 1e-3, `Expected P(tEnd)=-300W, got ${pts[pts.length - 1].p}`);
  // Zero crossing between 20ns (+200W) and 30ns (-200W) at 25ns must be inserted
  const hasZeroCross = pts.some((pt) => Math.abs(pt.t - 25e-9) < 1e-12 && Math.abs(pt.p) < 1e-6);
  assert.equal(hasZeroCross, true, 'Expected exact zero-crossing knot at 25ns so E+ and E- polygons close cleanly');
});

