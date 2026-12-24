import { computeDutySample } from '../../shared/modulation';
import { resolveMosInput, type WaveOptions } from './mosWaveform';
import { averagePower, switchingFractions, type Trace } from './waveform/engine';
import { gateProfile } from './waveform/gate';
import type { MosfetDevice, OperatingConfig } from './types';
import type { WavePacketRun } from './wavePush';

export interface SixOptions extends WaveOptions {
  depth: number;
  phase: number;
  electricalHz: number;
  fullElectricalCycle?: boolean;
}

const TAU = 2 * Math.PI;
export const MAX_ELECTRICAL_CARRIERS = 600;
const phases = ['A', 'B', 'C'];
const MAX_POINTS = 600001;
type Transition = {
  ns: number;
  toHigh: boolean;
  incomingGate: ReturnType<typeof gateProfile>;
  outgoingGate: ReturnType<typeof gateProfile>;
  hardGate: ReturnType<typeof gateProfile>;
  rr?: { chargeNc: number; durationNs: number };
};

// Build transitions on an absolute carrier clock. Adjacent clamped DPWM intervals
// share their gate state; no artificial commutation at a carrier boundary.
function commands(duties: number[], period: number) {
  const edges: { ns: number; toHigh: boolean }[] = [];
  let high = false;
  function set(ns: number, toHigh: boolean) {
    if (high !== toHigh) edges.push({ ns, toHigh });
    high = toHigh;
  }
  duties.forEach((d, j) => {
    const start = (j - 1) * period;
    set(start, d >= 1 - 1e-12);
    if (d > 1e-12 && d < 1 - 1e-12) {
      set(start + ((1 - d) * period) / 2, true);
      set(start + ((1 + d) * period) / 2, false);
    }
  });
  return edges;
}

// One timebase for all 3 legs. Resolve switch instants on both sides of each
// discontinuity while retaining uniform baseline samples for the current sine.
function sampleClock(legs: Transition[][], period: number, end: number, dead: number) {
  const grid: number[] = [];
  const cycles = end / period;
  const count = Math.ceil(Math.max(24 * cycles, 512));
  for (let i = 0; i <= count; i++) grid.push((i * end) / count);
  const density = Math.max(4, Math.min(64, Math.floor(8500 / cycles) - 4));
  function boundary(t: number) {
    grid.push(t - 1e-5, t, t + 1e-5);
  }
  function span(start: number, length: number, n: number) {
    boundary(start);
    if (length <= 0) return;
    for (let j = 1; j < n; j++) grid.push(start + (length * j) / n);
    boundary(start + length);
  }
  for (const leg of legs)
    for (const { ns, incomingGate: gIn, outgoingGate: gOut, rr } of leg) {
      const eOut = gOut.times;
      const eIn = gIn.times;
      for (const t of gIn.onKnots) boundary(ns + dead + t);
      for (const t of gOut.offKnots) boundary(ns + t);
      span(ns, eOut.delayOff, 8);
      span(ns + eOut.delayOff, eOut.riseV, density);
      span(ns + eOut.delayOff + eOut.riseV, eOut.fallI, density);
      span(ns + gOut.off, gOut.tail, 8);
      span(ns + dead, eIn.delayOn, 8);
      span(ns + dead + eIn.delayOn, eIn.riseI, density);
      span(ns + dead + eIn.delayOn + eIn.riseI, eIn.fallV, density);
      span(ns + dead + gIn.on, gIn.top, 8);
      if (rr) span(ns + dead + eIn.delayOn + eIn.riseI, rr.durationNs, 16);
    }
  grid.sort((a, b) => a - b);
  const out = [0];
  for (const t of grid) if (t > out[out.length - 1] + 1e-8 && t < end - 1e-8) out.push(t);
  out.push(end);
  if (out.length > MAX_POINTS) throw Error('六管同步采样超过 60 万点，请改用局部 PWM 周期。');
  return Float64Array.from(out);
}

export function captureSix(device: MosfetDevice, cfg: OperatingConfig, o: SixOptions): WavePacketRun {
  const hz = cfg.fswKhz * 1000;
  if (
    cfg.topology !== 'THREE_PHASE_SVPWM' ||
    !(hz > 0) ||
    ![hz, o.depth, o.phase, o.angleDeg, o.electricalHz].every(Number.isFinite) ||
    o.depth < 0 ||
    o.depth > 1 ||
    Math.abs(o.electricalHz) > hz / 2 ||
    !Number.isInteger(o.cycles) ||
    o.cycles < 1 ||
    o.cycles > 20
  )
    throw Error('请检查调制度 (0–1)、相角、电频率和载波周期数。');
  if (o.fullElectricalCycle && !o.electricalHz) throw Error('完整电周期需要非零电频率。');
  const period = 1e9 / hz;
  const end = o.fullElectricalCycle ? 1e9 / Math.abs(o.electricalHz) : period * o.cycles;
  if (end / period > MAX_ELECTRICAL_CARRIERS + 1e-7)
    throw Error('完整电周期超过 600 个载波，请改用局部 PWM 周期。');
  const angle = (ns: number) => TAU * (o.angleDeg / 360 + ns * 1e-9 * o.electricalHz);
  const sine = (i: number, ns: number) => Math.sin(angle(ns) - (i * TAU) / 3);
  const warnings = new Set<string>([
    '理想平衡正弦相电流，未模拟电机纹波。占空比按每个载波中心更新，沿时序按换流时刻的电流估算。',
  ]);
  if (o.electricalHz === 0) warnings.add('0 Hz 固定电角度，三相电流保持不变。');
  if (Math.abs(o.electricalHz) > hz / 10) warnings.add('每电周期少于 10 个载波，开关损耗估算误差可能较大。');

  // Only obtain gate/charge parameters from a symmetric reference bridge.
  // Actual high and low timing budgets are checked against successive commands below.
  function resolve(magnitude: number) {
    const c = cfg.iload;
    const k = Math.SQRT2 * magnitude;
    const r = resolveMosInput(
      device,
      {
        ...cfg,
        topology: 'HALF_BRIDGE_SYNC',
        bridgeSide: 'HIGH_SIDE',
        singleSwitchLoadType: 'INDUCTIVE',
        dutyPct: { ...cfg.dutyPct, min: 50, typ: 50, max: 50, autoFromTol: false },
        iload: { ...c, min: k * c.min, typ: k * c.typ, max: k * c.max },
      },
      o,
    );
    r.warnings.forEach((w) => warnings.add(w.replace(/（裕量 [^）]+）/, '（各沿裕量随电流变化）')));
    return r;
  }
  const { input, reference } = resolve(1);
  const { busV, ron, diodeV, gate, deadNs: dead, currentA: peak } = input;
  if (
    ![busV, ron, diodeV, dead, peak].every(Number.isFinite) ||
    ron <= 0 ||
    peak < 0 ||
    diodeV < 0 ||
    peak * ron >= busV
  )
    throw Error('工况超出分段模型范围，请检查相电流峰值、母线电压和导通电阻。');
  const phasePeak = reference.iloadInput;
  const duties = Array.from({ length: Math.ceil(end / period) + 2 }, (_, j) => {
    const d = computeDutySample(
      angle((j - 0.5) * period) + (o.phase * Math.PI) / 180,
      o.depth,
      cfg.dynoModulation?.mode ?? 'SVPWM',
    );
    return [d.da, d.db, d.dc];
  });
  let referenceOverlapW = 0;
  const legs = phases.map((phase, i) => {
    const edges = commands(
      duties.map((d) => d[i]),
      period,
    );
    const leg: Transition[] = [];
    for (const [j, { ns, toHigh }] of edges.entries()) {
      if (ns >= end) break;
      // At -T the initial state is only a boundary condition.
      if (ns <= -period) continue;
      const window = (edges[j + 1]?.ns ?? end + period) - ns;
      const s = sine(i, ns);
      const r = resolve(Math.abs(s) < 1e-12 ? 0 : Math.abs(s));
      const hsGate = gateProfile(r.input.gate, false, r.input.reference);
      const lsGate = r.input.lowGate
        ? gateProfile(r.input.lowGate, false, r.input.lowReference)
        : hsGate;
      const incomingGate = toHigh ? hsGate : lsGate;
      const outgoingGate = toHigh ? lsGate : hsGate;
      const hardGate = s >= 0 ? hsGate : lsGate;
      const incomingHard = toHigh === s >= 0;
      const rr = incomingHard ? r.input.recovery : undefined;
      const eIn = incomingGate.times;
      if (
        incomingGate.on + dead > window + 1e-5 ||
        outgoingGate.off > dead + eIn.delayOn + 1e-5 ||
        (rr && dead + eIn.delayOn + eIn.riseI + rr.durationNs > window)
      )
        throw Error(phase + ' 相开关时序超出脉宽或死区，请检查调制度、死区和驱动能力。');
      if (incomingGate.on + dead + incomingGate.top > window || outgoingGate.off + outgoingGate.tail > window + dead)
        warnings.add('栅极尾段可能被下一指令截断，平台外的栅压和栅电流仅作示意。');
      if (ns >= 0) {
        const ref = s >= 0 ? r.highReference : r.lowReference;
        const currentNs = incomingHard ? ref.tRiNs * ref.gd.riseWeight : ref.tFiNs * ref.gd.fallWeight;
        const voltageNs = incomingHard ? ref.tFvNs : ref.tRvNs;
        referenceOverlapW += (ref.iPerMosLoad * ((busV + diodeV) * currentNs + (busV * voltageNs) / 2)) / end;
      }
      leg.push({ ns, toHigh, incomingGate, outgoingGate, hardGate, rr });
    }
    return leg;
  });
  const ns = sampleClock(legs, period, end, dead);
  const time = Float64Array.from(ns, (t) => t * 1e-9);
  const traces: Trace[] = [];
  const splitW = { current: 0, voltage: 0 };
  function channel(name: string, unit: string) {
    const v = new Float32Array(ns.length);
    traces.push({ name, unit, v, t: time });
    return v;
  }
  function side(id: string) {
    return {
      pwm: channel('PWM_' + id, 'V'),
      vgs: channel('Vgs_' + id, 'V'),
      ig: channel('Ig_' + id, 'A'),
      vds: channel('Vds_' + id, 'V'),
      id: channel('Id_' + id, 'A'),
      p: channel('P_' + id, 'W'),
    };
  }
  legs.forEach((leg, i) => {
    const phase = phases[i];
    const h = side(phase + 'H'),
      l = side(phase + 'L');
    const load = channel('I_load_' + phase, 'A');
    const branch = cfg.parallelCount > 1 ? channel('I_branch_' + phase, 'A') : undefined;
    const recovery = channel('I_rr_' + phase, 'A'),
      overlap = channel('P_overlap_' + phase, 'W'),
      dt = channel('DeadTime_' + phase, '');
    let pos = -1,
      prevCurrent = 0;
    for (let j = 0; j < ns.length; j++) {
      const t = ns[j];
      while (pos + 1 < leg.length && leg[pos + 1].ns <= t) pos++;
      const edge = leg[pos];
      const toHigh = edge?.toHigh ?? duties[0][i] >= 1 - 1e-12;
      const age = edge ? t - edge.ns : Infinity;
      const on = age >= dead;
      const incoming = edge && on ? edge.incomingGate.sample(true, age - dead) : { v: on ? gate.drive : 0, i: 0 };
      const outgoing = edge ? edge.outgoingGate.sample(false, age) : { v: 0, i: 0 };
      const hs = toHigh ? incoming : outgoing,
        ls = toHigh ? outgoing : incoming;
      h.pwm[j] = toHigh && on ? gate.drive : 0;
      l.pwm[j] = !toHigh && on ? gate.drive : 0;
      dt[j] = Number(!on);
      h.vgs[j] = hs.v;
      l.vgs[j] = ls.v;
      h.ig[j] = hs.i;
      l.ig[j] = ls.i;
      const s = sine(i, t);
      load[j] = phasePeak * s;
      if (branch) branch[j] = peak * s;
      const reverse = s < 0;
      const hardOn = toHigh !== reverse;
      const current = peak * Math.abs(s);
      // For negative phase current the low switch is the hard-commutating device.
      const { iFraction, vFraction } = switchingFractions(edge?.hardGate ?? null, hardOn, hardOn ? age - dead : age);
      const rr = edge?.rr;
      let irr = 0;
      if (rr && hardOn) {
        const x = age - dead - edge.incomingGate.times.delayOn - edge.incomingGate.times.riseI;
        irr = ((2 * rr.chargeNc) / rr.durationNs) * Math.max(0, 1 - Math.abs((2 * x) / rr.durationNs - 1));
      }
      recovery[j] = irr;
      const id = current * iFraction + irr;
      const freeId = id - current;
      const share = Math.max(
        0,
        Math.min(1, ((reverse ? hs : ls).v - gate.threshold) / (gate.plateau - gate.threshold)),
      );
      const clamp = freeId < 0 ? (1 - share) * diodeV + share * Math.min(diodeV, -freeId * ron) : 0;
      const vds = (busV + clamp) * vFraction + (1 - vFraction) * current * ron;
      h.id[j] = reverse ? freeId : id;
      l.id[j] = reverse ? id : freeId;
      h.vds[j] = reverse ? busV - vds : vds;
      l.vds[j] = reverse ? vds : busV - vds;
      h.p[j] = h.id[j] * h.vds[j];
      l.p[j] = l.id[j] * l.vds[j];
      overlap[j] = (busV + clamp) * current * iFraction * vFraction;
      const currentW = vFraction === 1 ? overlap[j] : 0;
      if (j) splitW.current += ((prevCurrent + currentW) * 0.5 * (t - ns[j - 1])) / end;
      prevCurrent = currentW;
    }
  });
  const power = (re: RegExp) =>
    traces.filter((tr) => re.test(tr.name)).reduce((s, tr) => s + averagePower(tr.t, tr.v), 0);
  const overlapW = power(/^P_overlap_/);
  splitW.voltage = overlapW - splitW.current;
  return {
    channel: o.channel,
    reference,
    referenceOverlapW,
    warnings: [...warnings],
    capture: {
      time,
      traces,
      markers: [],
      times: undefined,
      warnings: [...warnings],
      periodS: period * 1e-9,
      metadata: {
        dataProvenance: 'simulated_switching',
        sourceModel: o.model,
        timebasePolicy: 'adaptive-solver',
        sampleRate: null,
      },
      audit: {
        highW: power(/^P_[ABC]H$/),
        lowW: power(/^P_[ABC]L$/),
        overlapW,
        splitW,
        recoveryNc: period * power(/^I_rr_/),
      },
    },
  };
}
