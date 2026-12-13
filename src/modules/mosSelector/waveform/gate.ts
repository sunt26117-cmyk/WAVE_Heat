import { gateRamp } from '../physics/gateRamp';

/** Gate charge in nC, current in A, times in ns. No UI or host dependencies. */
export interface EdgeTimes {
  delayOn: number;
  riseI: number;
  fallV: number;
  delayOff: number;
  riseV: number;
  fallI: number;
}

export interface GateInput {
  drive: number;
  threshold: number;
  plateau: number;
  sourceLimit?: number;
  sinkLimit?: number;
  rOn: number;
  rOff: number;
  qPre: number;
  qCurrent: number;
  qOffCurrent?: number;
  qOnOver?: number;
  qMiller: number;
  qOver: number;
  delayOnFloor: number;
  delayOffFloor: number;
}

export function gateProfile(g: GateInput, resistive: boolean, reference?: EdgeTimes) {
  if (!(g.drive > g.plateau && g.plateau > g.threshold && g.threshold > 0) ||
      !(g.qMiller > 0 && Number.isFinite(g.qMiller)) ||
      ![g.rOn, g.rOff].every(r => Number.isFinite(r) && r >= 0) ||
      (!g.rOn && !g.sourceLimit) || (!g.rOff && !g.sinkLimit) ||
      ![g.qCurrent, g.qOffCurrent ?? g.qCurrent, g.qOnOver ?? g.qOver, g.qPre, g.qOver, g.delayOnFloor, g.delayOffFloor].every(v => Number.isFinite(v) && v >= 0) ||
      ![g.sourceLimit, g.sinkLimit].every(v => v === undefined || (Number.isFinite(v) && v > 0))) {
    throw new Error('请检查阈值、米勒平台、电荷和驱动电流，当前参数无法合成开关沿。');
  }

  // Integrate dt = dQ / Ig(Vgs) over a linear Q-V segment. In L1 retain
  // prescribed durations. VR top and discharge tail stop at finite RC cutoffs.
  function ramp(a: number, b: number, charge: number, duration?: number, floor = 0) {
    const charging = b > a;
    const rail = charging ? g.drive : 0;
    const resistance = charging ? g.rOn : g.rOff;
    const limit = charging ? g.sourceLimit : g.sinkLimit;
    const boosted = charging && g.sourceLimit !== undefined;
    const curve = gateRamp(Math.abs(rail-a), Math.abs(rail-b), resistance, limit, boosted);
    const physical = charge / curve.amps;
    const ns = duration ?? Math.max(physical, floor);
    // A datasheet minimum delay adds latency before gate current starts.
    const idle = Math.max(0, ns-physical);
    const active = ns-idle;
    function progress(t: number) {
      if (t >= ns) return 1;
      if (t <= idle) return 0;
      return Math.min(1, Math.max(0, curve.progress((t-idle)/active)));
    }
    function at(t: number) {
      const v = a + (b-a)*progress(t);
      const amp = t < idle ? 0 : boosted ? g.sourceLimit! : !resistance ? limit! :
        Math.min(limit ?? Infinity, Math.abs(rail-v)/resistance);
      return { v, i: charging ? amp : -amp };
    }
    const knots = [idle, idle+active*curve.kneeFraction];
    return { ns, at, progress, knots };
  }

  const pre = ramp(0, resistive ? g.plateau : g.threshold,
    g.qPre + (resistive ? g.qCurrent : 0), reference?.delayOn, g.delayOnFloor);
  const ri = ramp(g.threshold, g.plateau, g.qCurrent, reference?.riseI);
  const fi = ramp(g.plateau, g.threshold, g.qOffCurrent ?? g.qCurrent, reference?.fallI);
  const discharge = ramp(g.drive, g.plateau, g.qOver, reference?.delayOff, g.delayOffFloor);
  const top = ramp(g.plateau, g.sourceLimit !== undefined ? g.drive :
    g.drive - (g.drive - g.plateau) * 0.01, g.qOnOver ?? g.qOver);
  const tailStart = resistive ? g.plateau : g.threshold;
  const tail = ramp(tailStart, g.rOff ? tailStart * 0.0001 : 0, g.qPre + (resistive ? g.qCurrent : 0));
  const times: EdgeTimes = {
    delayOn: pre.ns, delayOff: discharge.ns,
    riseI: resistive ? 0 : ri.ns, fallI: resistive ? 0 : fi.ns,
    fallV: reference?.fallV ?? g.qMiller / (g.sourceLimit ?? (g.drive - g.plateau) / g.rOn),
    riseV: reference?.riseV ?? g.qMiller / Math.min(g.sinkLimit ?? Infinity, g.plateau / g.rOff),
  };
  if (!Object.values(times).every(v => Number.isFinite(v) && v >= 0) || !times.fallV || !times.riseV) {
    throw new Error('开关沿时间缺失或越界。');
  }
  const on = times.delayOn + times.riseI + times.fallV;
  const off = times.delayOff + times.riseV + times.fallI;
  function sample(high: boolean, age: number) {
    if (high) {
      if (age < pre.ns) return pre.at(age);
      if (age < pre.ns + times.riseI) return ri.at(age - pre.ns);
      if (age < on) return { v: g.plateau, i: g.qMiller / times.fallV };
      if (age < on + top.ns) return top.at(age - on);
      return { v: g.drive, i: 0 };
    }
    if (age < discharge.ns) return discharge.at(age);
    if (age < discharge.ns + times.riseV) return { v: g.plateau, i: -g.qMiller / times.riseV };
    if (age < off) return fi.at(age - discharge.ns - times.riseV);
    if (age < off + tail.ns) return tail.at(age - off);
    return { v: 0, i: 0 };
  }
  const onKnots = [...pre.knots, ...top.knots.map(t => on+t)];
  const offKnots = [...discharge.knots, ...tail.knots.map(t => off+t)];
  if (!resistive) offKnots.push(...fi.knots.map(t => discharge.ns+times.riseV+t));
  return { times, on, off, onKnots, offKnots, sample, ri: ri.progress, fi: fi.progress, top: top.ns, tail: tail.ns };
}
