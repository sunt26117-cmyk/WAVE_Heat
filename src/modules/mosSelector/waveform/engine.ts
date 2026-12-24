import { rlCurrent, type RlCycle } from '../physics/steadyRl';
import { describeHalfBridgeTiming, resolveHalfBridgeTiming } from '../physics/halfBridgeTiming';
import { gateProfile, type EdgeTimes, type GateInput } from './gate';

export interface WaveInput {
  topology: 'bridge' | 'inductive' | 'resistive' | 'static';
  busV: number;
  currentA: number;
  rl?: RlCycle;
  rlShare?: number;
  frequencyHz: number;
  duty: number;
  deadNs: number;
  ron: number;
  diodeV: number;
  gate: GateInput;
  lowGate?: GateInput;
  reference?: EdgeTimes;
  lowReference?: EdgeTimes;
  recovery?: { chargeNc: number; durationNs: number };
}

export interface Marker {
  startS: number;
  endS: number;
  label: string;
  edge?: 'voltage' | 'current';
  kind: 'on' | 'off' | 'dead' | 'rr';
}

export interface Trace {
  name: string;
  unit: string;
  t: Float64Array;
  v: Float32Array;
}

const units = {
  PWM_HS: 'V', PWM_LS: 'V', Vgs_HS: 'V', Vgs_LS: 'V', Ig_HS: 'A', Ig_LS: 'A',
  Vds_HS: 'V', Vds_LS: 'V', Id_HS: 'A', Id_LS: 'A', Vsw: 'V', I_load: 'A', I_branch: 'A',
  I_rr: 'A', P_HS: 'W', P_LS: 'W', P_overlap: 'W', DeadTime: '',
};

export type Signal = keyof typeof units;

function clock(period: number, cycles: number, knots: number[], rate?: number) {
  const limit = 600000;
  if (rate !== undefined) {
    if (!Number.isFinite(rate) || rate <= 0) throw new Error('采样率无效。');
    const count = Math.round(period * 1e-9 * rate);
    if (count < 32 || count * cycles > limit) throw new Error('等间隔采样需每周期至少 32 点、总计不超过 60 万点。请调整周期数或使用自适应采样。');
    return Float64Array.from({ length: count * cycles + 1 }, (_, i) => i * period / count);
  }
  // Knots include gate transitions and both sides of discontinuities.
  const grid = new Set<number>();
  for (const ns of knots) {
    const t = ns % period;
    grid.add(t);

  }
  const ordered = [...grid].sort((a,b) => a - b).filter((v,i,a) =>
    v < period - 1e-8 && (!i || v - a[i - 1] > 1e-8));
  if (ordered.length * cycles > limit) throw new Error('采样点过多，请减少周期数。');
  const out = new Float64Array(ordered.length * cycles + 1);
  for (let i = 0; i < cycles; i++) {
    ordered.forEach((t,j) => { out[i * ordered.length + j] = i * period + t; });
  }
  out[out.length - 1] = period * cycles;
  return out;
}

export function averagePower(t: Float64Array, p: Float32Array) {
  let energy = 0;
  for (let i = 1; i < t.length; i++) energy += (p[i] + p[i-1]) * 0.5 * (t[i] - t[i-1]);
  return energy / (t[t.length-1] - t[0]);
}

// Switching progress of the hard-commutating device, referenced to its last gate command.
export function switchingFractions(profile: ReturnType<typeof gateProfile> | null, high: boolean, age: number, resistive = false) {
  let iFraction = high ? 1 : 0;
  let vFraction = 1 - iFraction;
  if (profile) {
    const e = profile.times;
    if (high) {
      const x = age - e.delayOn;
      vFraction = 1 - Math.min(1, Math.max(0, (x - e.riseI) / e.fallV));
      iFraction = resistive ? 1 - vFraction : x < 0 ? 0 : profile.ri(x);
    } else {
      const x = age - e.delayOff;
      vFraction = Math.min(1, Math.max(0, x / e.riseV));
      iFraction = resistive ? 1 - vFraction : x < e.riseV ? 1 : 1 - profile.fi(x - e.riseV);
    }
  }
  return { iFraction, vFraction };
}

export function simulate(input: WaveInput, cycles = 5, rateHz?: number) {
  const { topology, busV, currentA, duty, ron, diodeV, frequencyHz, gate } = input;
  const lsGate = input.lowGate ?? gate;
  if (!Number.isInteger(cycles) || cycles < 1 || cycles > 20 ||
      ![busV,currentA,duty,ron,diodeV,frequencyHz,input.deadNs,gate.drive,lsGate.drive].every(Number.isFinite) ||
      busV <= 0 || currentA < 0 || duty < 0 || duty > 1 || ron <= 0 || diodeV < 0 ||
      input.deadNs < 0 || frequencyHz < 0 || gate.drive <= 0 || lsGate.drive <= 0 || ron * currentA >= busV) {
    throw new Error('工况超出分段模型范围，请检查电压、电流、导通电阻和时序。');
  }
  if (topology === 'static' && duty !== 0 && duty !== 1) {
    throw new Error('静态工况仅支持 0% 或 100% 占空比。');
  }
  const bridge = topology === 'bridge';
  const resistive = topology === 'resistive';
  const switching = topology !== 'static' && duty > 0 && duty < 1;
  if (switching && !frequencyHz) throw new Error('开关工况需要正的 PWM 频率。');
  const period = frequencyHz ? 1e9 / frequencyHz : 1e6;
  const bt = bridge ? resolveHalfBridgeTiming(period, duty, input.deadNs) : undefined;
  const dead = bt?.effectiveDeadNs ?? 0;
  const split = duty * period;
  const hsActive = bt ? bt.hsHasPwmEdges : switching;
  const lsActive = bt ? bt.lsHasPwmEdges : false;
  const hsProfile = hsActive ? gateProfile(gate, resistive, input.reference) : null;
  const lsRef = input.lowGate ? input.lowReference : input.reference;
  const lsProfile = lsActive ? gateProfile(lsGate, resistive, lsRef) : null;
  const anyProfile = hsProfile || lsProfile;
  const markers: Marker[] = [];
  const warnings: string[] = [];
  if (bt) {
    const message = describeHalfBridgeTiming(bt);
    if (message) warnings.push(message);
  }
  const knots = Array.from({length: 129}, (_, i) => period * i / 128);
  // Bound discontinuities on both sides. Exact segment boundaries can round to
  // either side when subtracting the command time from a large timestamp.
  function boundary(t: number) {
    const epsilon = Math.min(0.00001, period*1e-8);
    knots.push(t, t+epsilon, t >= epsilon ? t-epsilon : period+t-epsilon);
  }
  function span(start: number, width: number, label?: string, kind: Marker['kind'] = 'on', edge?: Marker['edge']) {
    if (width <= 0) return;
    boundary(start);
    boundary(start+width);
    const steps = Math.max(edge ? 512 : 256, Math.min(1024, Math.ceil(width)));
    for (let i = 0; i <= steps; i++) knots.push(start + width * i / steps);
    if (label) markers.push({ startS: start * 1e-9, endS: (start + width) * 1e-9, label, kind, edge });
  }

  // Sample both the exponential boundary layer and any zero-current interval.
  if (input.rl) {
    for (const s of input.rl.segments) {
      const start = s.startS*1e9;
      const duration = s.activeS*1e9;
      boundary(start);
      boundary(start+duration);
      if (duration>0) {
        const spanNs = Math.min(duration,16*s.tau*1e9);
        for (let j=1;j<=512;j++) knots.push(start+spanNs*j/512);
      }
    }
  }
  const recovery = hsActive && !resistive && (!input.rl || input.rl.valleyA > 0) ? input.recovery : undefined;
  let recoveryStart = 0;
  if (anyProfile) {
    let tailTruncated = false;
    const validateSide = (
      p: ReturnType<typeof gateProfile>,
      opp: ReturnType<typeof gateProfile> | null,
      onWin: number,
      oppOnWin: number,
    ) => {
      const offWin = bt
        ? opp
          ? Math.min(dead + opp.times.delayOn, period - onWin)
          : period - onWin
        : period - split;
      if (onWin <= 0 || p.on > onWin + 1e-5 || p.off > offWin + 1e-5) {
        throw new Error(`时序不可行：开通需 ${p.on.toFixed(1)} ns，可用 ${onWin.toFixed(1)} ns；关断需 ${p.off.toFixed(1)} ns，可用 ${offWin.toFixed(1)} ns。`);
      }
      const tailBudget = bt
        ? opp
          ? oppOnWin + 2 * dead
          : offWin
        : offWin;
      if (p.on + p.top > onWin || p.off + p.tail > tailBudget) tailTruncated = true;
    };
    if (hsProfile) {
      validateSide(hsProfile, lsProfile, bt ? bt.hsOnNs : split, bt ? bt.lsOnNs : period - split);
    }
    if (lsProfile && bt) {
      validateSide(lsProfile, hsProfile, bt.lsOnNs, bt.hsOnNs);
    }
    if (tailTruncated) {
      warnings.push('栅极尾段可能被下一指令截断，平台外的栅压和栅电流仅作示意。');
    }
    if (dead > 0) {
      span(0, dead, '死区', 'dead');
      span(split, dead, '死区', 'dead');
    }
    for (const low of bridge ? [false, true] : [false]) {
      const p = low ? lsProfile : hsProfile;
      if (!p) continue;
      const { times: e, on, off } = p;
      const rise = low ? split + dead : dead;
      const fall = low ? 0 : split;
      for (const offset of p.onKnots) boundary(rise + offset);
      for (const offset of p.offKnots) boundary(fall + offset);
      span(rise, e.delayOn, low ? undefined : '开通延时');
      span(rise + e.delayOn, e.riseI, low ? undefined : 'Id 上升', 'on', 'current');
      span(rise + e.delayOn + e.riseI, e.fallV, low ? undefined : 'Vds 下降', 'on', 'voltage');
      span(rise + on, p.top);
      span(fall, e.delayOff, low ? undefined : '关断延时', 'off');
      span(fall + e.delayOff, e.riseV, low ? undefined : 'Vds 上升', 'off', 'voltage');
      span(fall + e.delayOff + e.riseV, e.fallI, low ? undefined : 'Id 下降', 'off', 'current');
      span(fall + off, p.tail);
    }
    if (recovery && hsProfile) {
      const { durationNs, chargeNc } = recovery;
      if (!(durationNs > 0 && chargeNc >= 0 && Number.isFinite(durationNs + chargeNc))) throw new Error('反向恢复参数无效。');
      recoveryStart = dead + hsProfile.times.delayOn + hsProfile.times.riseI;
      if (recoveryStart + durationNs > split) throw new Error('反向恢复时间超出导通窗口。');
      span(recoveryStart, durationNs, '反向恢复', 'rr');
      knots.push(recoveryStart + durationNs / 2);
    }
  }
  const ns = clock(period, cycles, knots, rateHz);
  const time = Float64Array.from(ns, t => t * 1e-9);
  const signals = (Object.keys(units) as Signal[]).filter(k => bridge || (!k.endsWith('_LS') && k !== 'Vsw' && k !== 'DeadTime'));
  if (!input.rl || input.rlShare === 1 || input.rlShare === undefined) {
    signals.splice(signals.indexOf('I_branch'),1);
  }
  const traces: Trace[] = signals.map(name => ({ name, unit: units[name], t: time, v: new Float32Array(time.length) }));
  const data = Object.fromEntries(traces.map(ch => [ch.name,ch.v])) as Partial<Record<Signal,Float32Array>>;
  const dt = rateHz ? period * cycles / (time.length - 1) : 0;
  if (anyProfile && dt && markers.some(m => (m.endS-m.startS)*1e9 < 10*dt)) {
    warnings.push('部分边沿不足 10 个采样间隔，请提高采样率或切换自适应采样。');
  }

  const samplesPerPeriod = (ns.length - 1) / cycles;
  // Steady periodic boundary condition: LS turn-off begins at t=0.
  // Signed currents are drain-to-source. Positive load current exits the midpoint.
  for (let j = 0; j < ns.length; j++) {
    const t = ns[j % samplesPerPeriod];
    const high = bt
      ? bt.isStaticEndpoint
        ? duty === 1
        : hsActive && t >= dead && t < split
      : anyProfile
        ? t >= dead && t < split
        : duty === 1;
    const low = bt
      ? bt.isStaticEndpoint
        ? duty === 0
        : lsActive && t >= split + dead && t < period
      : false;
    const hsAge = high ? t - dead : (t < split ? period : 0) + t - split;
    const lsAge = low ? t - split - dead : t;
    const hs = hsProfile ? hsProfile.sample(high, hsAge) : { v: high ? gate.drive : 0, i: 0 };
    const ls = lsProfile ? lsProfile.sample(low, lsAge) : { v: low ? lsGate.drive : 0, i: 0 };
    const { iFraction, vFraction } = switchingFractions(hsProfile, high, hsAge, resistive);
    const irr = recovery ? 2 * recovery.chargeNc / recovery.durationNs *
      Math.max(0, 1 - Math.abs(2 * (t - recoveryStart) / recovery.durationNs - 1)) : 0;
    const windingA = input.rl ? rlCurrent(input.rl,t*1e-9) : currentA;
    const branchA = windingA*(input.rlShare ?? 1);
    const load = input.rl ? branchA : resistive || (!bridge && !switching && !high) ? currentA * iFraction : currentA;
    const id = branchA * iFraction + irr;
    const idLow = id - load;
    // Approximate diode/channel current sharing from the opposite gate voltage.
    const share = !lsProfile
      ? Number(low)
      : Math.min(1, Math.max(0, (ls.v - lsGate.threshold) / Math.max(1e-9, lsGate.plateau - lsGate.threshold)));
    const clamp = bridge && idLow < 0 ? (1 - share) * diodeV + share * Math.min(diodeV, -idLow * ron) : 0;
    const freewheelV = input.rl && !bridge && branchA>0 ? diodeV : clamp;
    const vds = (busV + freewheelV) * vFraction + (1 - vFraction) * branchA * ron;
    const sample: Record<Signal, number> = {
      PWM_HS: high ? gate.drive : 0, PWM_LS: low ? lsGate.drive : 0,
      Vgs_HS: hs.v, Vgs_LS: ls.v, Ig_HS: hs.i, Ig_LS: ls.i,
      Id_HS: id, Id_LS: idLow, Vds_HS: vds, Vds_LS: busV - vds,
      Vsw: busV - vds, I_load: input.rl ? windingA : load, I_branch: branchA, I_rr: irr,
      P_HS: id * vds, P_LS: idLow * (busV - vds),
      P_overlap: (busV + (bridge && !input.rl ? clamp : 0)) * branchA * iFraction * vFraction,
      DeadTime: Number(!high && !low),
    };
    for (const key of signals) data[key]![j] = sample[key];
  }
  const average = (key: Signal) => averagePower(time, data[key]!);
  // Integrate only within each edge window, interpolating the boundary samples.
  // At coarse fixed rates some area can spill outside these windows.
  const splitW = { current: 0, voltage: 0 };
  const power = data.P_overlap!;
  for (const { startS, endS, edge } of markers) {
    if (!edge) continue;
    for (let i = 1; i <= samplesPerPeriod && time[i-1] < endS; i++) {
      const a = Math.max(time[i-1], startS), b = Math.min(time[i], endS);
      if (b <= a) continue;
      const slope = (power[i] - power[i-1]) / (time[i] - time[i-1]);
      const mean = power[i-1] + slope * ((a+b)/2 - time[i-1]);
      splitW[edge] += mean * (b-a) / (period * 1e-9);
    }
  }
  const audit = {
    splitW,
    overlapW: average('P_overlap'), highW: average('P_HS'), lowW: bridge ? average('P_LS') : null,
    recoveryNc: average('I_rr') * period,
  };
  return {
    time, traces, markers, warnings, audit, times: hsProfile?.times ?? lsProfile?.times, periodS: period * 1e-9,
    metadata: { dataProvenance: 'simulated_switching', sourceModel: input.reference ? 'L1' : 'L2',
      timebasePolicy: rateHz ? 'measured-clock' : 'adaptive-solver', sampleRate: rateHz ? 1e9 / dt : null } as const,
  };
}

export type Capture = ReturnType<typeof simulate>;
