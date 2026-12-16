/**
 * FOC DynoLab V3 - Runtime Log Debounced Event & Alert Engine
 *
 * Identifies continuous alert intervals along the real time axis with configurable
 * hold (pending confirmation) and recovery durations, merging brief dips shorter than
 * `recover` and forcing hard splits across sampling gaps (`gapBoundary`) or bad samples.
 *
 * Conceptual hold/recovery mechanism inspired by Prometheus alerting pending rules;
 * implemented independently in TypeScript.
 */

import type { RuntimeLogRow } from './motorPhysics';

export interface Sample {
  t: number;
  hit: boolean;
  peak: number;
  cut?: boolean;
}

export interface EventRow {
  start: number;
  end: number;
  duration: number;
  peak: number;
  open: boolean;
}

export interface BenchEvent extends EventRow {
  name: string;
}

export function runs(rows: Sample[], hold: number, recover: number): EventRow[] {
  if (![hold, recover].every((x) => Number.isFinite(x) && x >= 0)) {
    throw Error('持续时间无效');
  }
  const out: EventRow[] = [];
  let first = NaN;
  let last = NaN;
  let peak = -Infinity;
  let clear = NaN;
  let prev = -Infinity;

  function close(open = false) {
    if (Number.isFinite(first) && last - first + 1e-9 >= hold) {
      out.push({ start: first, end: last, duration: last - first, peak, open });
    }
    first = NaN;
    last = NaN;
    clear = NaN;
    peak = -Infinity;
  }

  for (const r of rows) {
    if (!Number.isFinite(r.t) || r.t <= prev) {
      throw Error('时间轴必须严格递增');
    }
    prev = r.t;
    if (r.cut) close();
    if (!r.hit) {
      if (!Number.isFinite(first)) continue;
      if (last - first + 1e-9 < hold) {
        close();
        continue;
      }
      if (!Number.isFinite(clear)) clear = r.t;
      if (r.t - clear + 1e-9 >= recover) close();
      continue;
    }
    if (Number.isFinite(clear) && r.t - clear + 1e-9 >= recover) close();
    clear = NaN;
    if (!Number.isFinite(first)) first = r.t;
    last = r.t;
    peak = Math.max(peak, r.peak);
  }
  close(true);
  return out;
}

export function badSample(r: RuntimeLogRow): boolean {
  return (
    r.filterValid === false ||
    !Number.isFinite(r.iBusFilteredA) ||
    !Number.isFinite(r.vMeasV) ||
    !Number.isFinite(r.nRpm)
  );
}

export function benchEvents(rows: RuntimeLogRow[], hold = 0.05, recover = 0.05): BenchEvent[] {
  function event(
    name: string,
    check: (r: RuntimeLogRow) => boolean,
    value: (r: RuntimeLogRow) => number,
    quality = false
  ): BenchEvent[] {
    const a: Sample[] = rows.map((r) => {
      const bad = badSample(r);
      return {
        t: r.timeS,
        cut: !!r.gapBoundary || (!quality && bad),
        hit: quality ? bad : !bad && check(r),
        peak: value(r),
      };
    });
    return runs(a, quality ? 0 : hold, quality ? 0 : recover).map((e) => ({ ...e, name }));
  }

  const current = (r: RuntimeLogRow) => Math.abs(r.iBusFilteredA);

  return [
    ...event('采样无效', badSample, () => NaN, true),
    ...event('母线异常', (r) => r.result.alerts.invalidBus, current),
    ...event('功率方程无解', (r) => r.result.alerts.regenLimit, current),
    ...event('Iq 待确认', (r) => r.result.alerts.iqSignAmbiguous, current),
    ...event('调制超限', (r) => r.result.alerts.cmdSat || r.result.alerts.motorSat, current),
    ...event('低电频提示', (r) => r.result.alerts.lowFreqThermal, current),
  ].sort((a, b) => a.start - b.start);
}
