import { resolveHalfBridgeTiming } from './halfBridgeTiming';

/** Passive series RL, zero back EMF. All currents here refer to the whole load. */
export interface RlInput {
  resistanceOhm: number;
  inductanceH: number;
  busV: number;
  frequencyHz: number;
  duty: number;
  bridge: boolean;
  deadNs: number;
  switchOhm: number; // effective Rds of the parallel bank
  diodeV: number;
}

type Phase = 'high' | 'low' | 'diode';
interface Segment {
  phase: Phase;
  startS: number;
  durationS: number;
  activeS: number;
  startA: number;
  targetA: number;
  tau: number;
}

export interface RlCycle {
  segments: Segment[];
  periodS: number;
  averageA: number;
  rmsA: number;
  valleyA: number;
  peakA: number;
  highRmsA: number;
  lowRmsA: number;
  diodeAvgA: number; // integral over diode intervals divided by the entire period
  idleS: number;
  dcA: number;
}

export function usesRl(cfg: { topology: string; singleSwitchLoadType: string }) {
  return cfg.singleSwitchLoadType === 'RL' &&
    (cfg.topology === 'SINGLE_SWITCH' || cfg.topology === 'HALF_BRIDGE_SYNC');
}

export function solveRl(x: RlInput): RlCycle {
  const { resistanceOhm: r, inductanceH: l, frequencyHz: hz, switchOhm, diodeV, busV } = x;
  const periodS = 1/hz;
  const requestedDeadS = x.bridge ? x.deadNs * 1e-9 : 0;
  if (![r,l,hz,switchOhm,diodeV,busV,requestedDeadS,x.duty,periodS].every(Number.isFinite) ||
      r<=0 || l<=0 || hz<=0 || switchOhm<0 || diodeV<0 || busV<=0 ||
      requestedDeadS<0 || x.duty<0 || x.duty>1) {
    throw new Error('RL 工况无效，请检查 R、L、频率和死区。');
  }
  const bt = x.bridge
    ? resolveHalfBridgeTiming(periodS * 1e9, x.duty, x.deadNs)
    : undefined;
  const dead = bt ? bt.effectiveDeadNs * 1e-9 : 0;
  const high = bt ? bt.hsOnNs * 1e-9 : x.duty * periodS;
  const low = bt ? bt.lsOnNs * 1e-9 : 0;
  const dcA = busV/(r+switchOhm);
  const segments: Segment[] = [];
  let offset = 0;
  function add(phase: Phase, durationS: number) {
    if (durationS<=0) return;
    const ohm = phase==='diode' ? r : r+switchOhm;
    const targetA = phase==='high' ? dcA : phase==='diode' ? -diodeV/r : 0;
    segments.push({ phase, startS:offset, durationS, activeS:durationS, startA:0, targetA, tau:l/ohm });
    offset += durationS;
  }
  if (x.bridge && bt) {
    if (bt.isStaticEndpoint) {
      add('high', high);
      add('low', low);
    } else if (bt.bothSwallowed) {
      add('diode', periodS);
    } else {
      add('diode', dead);
      add('high', high);
      add('diode', dead);
      add('low', low);
    }
  } else {
    add('high', high);
    add('diode', periodS - high);
  }

  // Begin at the high-side rising edge. Before diode clamping the period map
  // is iNext = a*i + b. A negative fixed point means current has reached zero.
  const ordered = segments[0].phase==='diode' && x.bridge ?
    [...segments.slice(1),segments[0]] : segments;
  let b = 0, exponent = 0;
  for (const s of ordered) {
    const z = s.durationS/s.tau;
    b += (s.targetA-b)*(-Math.expm1(-z));
    exponent += z;
  }
  const valleyA = Math.max(0,b / -Math.expm1(-exponent));
  let i = valleyA, peakA = valleyA, averageA = 0, square = 0, highSq = 0, lowSq = 0;
  let diodeAvgA = 0, idleS = 0;
  for (const s of ordered) {
    s.startA = i;
    if (s.phase==='diode' && s.targetA<0) {
      s.activeS = Math.min(s.durationS, s.tau*Math.log1p(i/-s.targetA));
    } else if (s.phase!=='high' && i===0) s.activeS = 0;
    const z = s.activeS/s.tau;
    const k = -Math.expm1(-z);
    const delta = s.targetA-i;
    // Mean and mean square of 1-exp(-t/tau). Series avoid cancellation for large L.
    const m = z<0.001 ? z*(0.5-z/6+z*z/24-z**3/120) : 1-k/z;
    const m2 = z<0.001 ? z*z*(1/3-z/4+7*z*z/60-z**3/24) : m-k*k/(2*z);
    const weight = s.activeS/periodS;
    const mean = (i+delta*m)*weight;
    const sq = Math.max(0,(i*i+2*i*delta*m+delta*delta*m2)*weight);
    averageA += mean;
    square += sq;
    if (s.phase==='high') highSq += sq;
    if (s.phase==='low') lowSq += sq;
    if (s.phase==='diode') diodeAvgA += mean;
    idleS += s.durationS-s.activeS;
    i = s.activeS<s.durationS ? 0 : Math.max(0, i+delta*k);
    peakA = Math.max(peakA,i);
  }
  return { segments, periodS, averageA, valleyA, peakA, rmsA:Math.sqrt(square),
    highRmsA:Math.sqrt(highSq), lowRmsA:Math.sqrt(lowSq), diodeAvgA, idleS, dcA };
}

export function rlCurrent(cycle: RlCycle, t: number) {
  const time = t % cycle.periodS;
  const s = cycle.segments.find(part => time < part.startS+part.durationS) ?? cycle.segments[0];
  const age = time-s.startS;
  if (age>=s.activeS) return 0;
  return Math.max(0,s.startA+(s.targetA-s.startA)*(-Math.expm1(-age/s.tau)));
}

/**
 * Closed-form integral of scaled RL current i_mos(t) = scale * rlCurrent(cycle, t)
 * over [startS, endS] within [0, cycle.periodS]. Optionally computes diode-clamped
 * synchronous channel energy ∫ i_mos(t) * min(clampVsdV, i_mos(t) * clampRdsOhm) dt.
 */
export function integrateRlWindow(
  cycle: RlCycle,
  startS: number,
  endS: number,
  scale = 1,
  clampRdsOhm?: number,
  clampVsdV?: number,
) {
  let meanInt = 0;
  let sqInt = 0;
  let condEnergyJ = 0;
  if (!(endS > startS) || !(scale > 0)) return { meanInt, sqInt, condEnergyJ };

  const evalSub = (i0: number, targetA: number, tau: number, dur: number) => {
    const z = dur / tau;
    const k = -Math.expm1(-z);
    const delta = targetA - i0;
    const m = z < 0.001 ? z * (0.5 - z / 6 + z * z / 24 - z ** 3 / 120) : 1 - k / z;
    const m2 = z < 0.001 ? z * z * (1 / 3 - z / 4 + 7 * z * z / 60 - z ** 3 / 24) : m - (k * k) / (2 * z);
    const mean = (i0 + delta * m) * dur;
    const sq = Math.max(0, (i0 * i0 + 2 * i0 * delta * m + delta * delta * m2) * dur);
    return { mean, sq };
  };

  const hasClamp = clampRdsOhm !== undefined && clampRdsOhm > 0 && clampVsdV !== undefined && clampVsdV > 0;
  const iClamp = hasClamp ? clampVsdV / (scale * clampRdsOhm) : Infinity;

  for (const s of cycle.segments) {
    const lo = Math.max(startS, s.startS);
    const hi = Math.min(endS, s.startS + s.activeS);
    if (hi <= lo) continue;
    const dur = hi - lo;
    const i0 = rlCurrent(cycle, lo);
    const full = evalSub(i0, s.targetA, s.tau, dur);
    meanInt += full.mean * scale;
    sqInt += full.sq * scale * scale;

    if (!hasClamp) continue;
    const i1 = Math.max(0, i0 + (s.targetA - i0) * (-Math.expm1(-dur / s.tau)));
    if (Math.max(i0, i1) <= iClamp) {
      condEnergyJ += full.sq * scale * scale * clampRdsOhm;
    } else if (Math.min(i0, i1) >= iClamp) {
      condEnergyJ += full.mean * scale * clampVsdV;
    } else {
      const ratio = (s.targetA - i0) / (s.targetA - iClamp);
      const tCross = ratio > 0 ? Math.max(0, Math.min(dur, s.tau * Math.log(ratio))) : dur / 2;
      const a = evalSub(i0, s.targetA, s.tau, tCross);
      const b = evalSub(iClamp, s.targetA, s.tau, dur - tCross);
      if (i0 <= iClamp) {
        condEnergyJ += a.sq * scale * scale * clampRdsOhm + b.mean * scale * clampVsdV;
      } else {
        condEnergyJ += a.mean * scale * clampVsdV + b.sq * scale * scale * clampRdsOhm;
      }
    }
  }
  return { meanInt, sqInt, condEnergyJ };
}

/** Existing P-I scans specify mean load current. Invert the monotone duty map. */
export function dutyForCurrent(x: RlInput, target: number) {
  if (target<=0) return 0;
  const max = x.busV/(x.resistanceOhm+x.switchOhm);
  if (target>=max) return 1;
  let lo=0, hi=1;
  for (let n=0; n<30; n++) {
    const duty=(lo+hi)/2;
    if (solveRl({...x,duty}).averageA<target) lo=duty;
    else hi=duty;
  }
  return (lo+hi)/2;
}
