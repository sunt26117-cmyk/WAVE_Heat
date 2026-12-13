import { evaluateDynamicSoa, type SoaCurveSet } from '../dynamicSoa';
import type { WaveformChannel } from '../../types/models';
import { parseSiUnitScale } from '../thermalEngine';
import { areTimebasesSynchronized, validateChannelIntegrity } from '../timeSync';
import { computeDutyFromVoltageAngle } from '../focThermal/lossModel';
import { type FocModulationMode, getModulationLinearCeiling } from '../focThermal/types';

export interface PwmTimingInputs {
  fswKhz: number;
  dutyPct: [number, number, number];
  deadUs: number;
  propagationUs: number;
  settlingUs: number;
  apertureUs: number;
  minPulseUs: number;
  bootstrapRefreshUs: number;
}

export interface PwmModulationDutyResult {
  dutyPct: [number, number, number];
  overmodulated: boolean;
  linearCeilingM: number;
}

export interface PwmFullCycleScanResult {
  modulation: FocModulationMode;
  modDepthM: number;
  linearCeilingM: number;
  steps: number;
  worstAngleDeg: number;
  worstDutyPct: [number, number, number];
  minWindowMarginUs: number;
  bestAngleDeg: number;
  bestMinWindowMarginUs: number;
  blindAngleCount: number;
  blindZonePct: number;
  allPulsesOk: boolean;
  allBootstrapOk: boolean;
  anyOvermodulated: boolean;
  maxPulseBootstrapModDepthM: number;
}

export function computeDutiesFromModulation(
  modulation: FocModulationMode,
  modDepthM: number,
  thetaElecDeg: number,
): PwmModulationDutyResult {
  if (!Number.isFinite(modDepthM) || modDepthM < 0 || !Number.isFinite(thetaElecDeg)) {
    throw new Error('调制比 m 必须为非负数，电角度必须为有限数值。');
  }
  const res = computeDutyFromVoltageAngle((thetaElecDeg * Math.PI) / 180, modulation, modDepthM);
  return {
    dutyPct: [res.da * 100, res.db * 100, res.dc * 100],
    overmodulated: res.overmodulated,
    linearCeilingM: res.linearCeilingM,
  };
}

export function scanFullCyclePwmTiming(
  baseInput: Omit<PwmTimingInputs, 'dutyPct'>,
  options: { modulation: FocModulationMode; modDepthM: number; steps?: number },
): PwmFullCycleScanResult {
  const { modulation, modDepthM } = options;
  const steps = Math.max(36, Math.min(720, Math.round(options.steps ?? 360)));
  if (!Number.isFinite(modDepthM) || modDepthM < 0) {
    throw new Error('调制比 m 必须为非负数。');
  }
  const linearCeilingM = getModulationLinearCeiling(modulation);

  let worstAngleDeg = 0;
  let worstDutyPct: [number, number, number] = [50, 50, 50];
  let minWindowMarginUs = Infinity;
  let bestAngleDeg = 0;
  let bestMinWindowMarginUs = -Infinity;
  let blindAngleCount = 0;
  let allPulsesOk = true;
  let allBootstrapOk = true;
  let anyOvermodulated = false;

  for (let i = 0; i < steps; i++) {
    const deg = (i * 360) / steps;
    const dRes = computeDutiesFromModulation(modulation, modDepthM, deg);
    const evalRes = evaluatePwmTiming({ ...baseInput, dutyPct: dRes.dutyPct });
    const angleMinMargin = Math.min(...evalRes.windows.map((w) => w.marginUs));
    const angleBootstrapOk = evalRes.legs.every((leg) => leg.bootstrapOk);

    if (dRes.overmodulated) anyOvermodulated = true;
    if (!evalRes.pulsesOk) allPulsesOk = false;
    if (!angleBootstrapOk) allBootstrapOk = false;
    if (angleMinMargin < 0 || !evalRes.pulsesOk) blindAngleCount++;

    if (angleMinMargin < minWindowMarginUs) {
      minWindowMarginUs = angleMinMargin;
      worstAngleDeg = deg;
      worstDutyPct = dRes.dutyPct;
    }
    if (angleMinMargin > bestMinWindowMarginUs) {
      bestMinWindowMarginUs = angleMinMargin;
      bestAngleDeg = deg;
    }
  }

  // Binary search max modulation depth within [0, linearCeilingM] that satisfies
  // minimum pulse width and high-side bootstrap refresh across the full electrical cycle.
  const checkPulseBootstrapAtM = (testM: number): boolean => {
    const probeSteps = 72;
    for (let i = 0; i < probeSteps; i++) {
      const deg = (i * 360) / probeSteps;
      const dRes = computeDutiesFromModulation(modulation, testM, deg);
      const evalRes = evaluatePwmTiming({ ...baseInput, dutyPct: dRes.dutyPct });
      if (!evalRes.pulsesOk || !evalRes.legs.every((leg) => leg.bootstrapOk)) {
        return false;
      }
    }
    return true;
  };

  let maxPulseBootstrapModDepthM = 0;
  if (checkPulseBootstrapAtM(0)) {
    if (checkPulseBootstrapAtM(linearCeilingM)) {
      maxPulseBootstrapModDepthM = linearCeilingM;
    } else {
      let lo = 0;
      let hi = linearCeilingM;
      for (let iter = 0; iter < 12; iter++) {
        const mid = 0.5 * (lo + hi);
        if (checkPulseBootstrapAtM(mid)) lo = mid;
        else hi = mid;
      }
      maxPulseBootstrapModDepthM = lo;
    }
  }

  return {
    modulation,
    modDepthM,
    linearCeilingM,
    steps,
    worstAngleDeg,
    worstDutyPct,
    minWindowMarginUs,
    bestAngleDeg,
    bestMinWindowMarginUs,
    blindAngleCount,
    blindZonePct: (blindAngleCount / steps) * 100,
    allPulsesOk,
    allBootstrapOk,
    anyOvermodulated,
    maxPulseBootstrapModDepthM,
  };
}

export function evaluatePwmTiming(input: PwmTimingInputs) {
  const { fswKhz, dutyPct, deadUs, propagationUs, settlingUs, apertureUs, minPulseUs, bootstrapRefreshUs } = input;
  if (!Number.isFinite(fswKhz) || fswKhz <= 0 ||
      dutyPct.some((duty) => !Number.isFinite(duty) || duty < 0 || duty > 100) ||
      [deadUs, propagationUs, settlingUs, minPulseUs, bootstrapRefreshUs].some((t) => !Number.isFinite(t) || t < 0) ||
      !Number.isFinite(apertureUs) || apertureUs <= 0) {
    throw new Error('PWM 频率和 ADC 采集时间必须为正。占空比应在 0–100%，其余时间应为非负数。');
  }
  const periodUs = 1000 / fswKhz;
  if (2 * deadUs >= periodUs) throw new Error('两个死区已占满整个 PWM 周期。');
  const legs = dutyPct.map((duty, i) => {
    const clamped = duty === 0 || duty === 100;
    const highUs = Math.max(0, periodUs * duty / 100 - (clamped ? 0 : deadUs));
    const lowUs = Math.max(0, periodUs * (100 - duty) / 100 - (clamped ? 0 : deadUs));
    return {
      phase: 'ABC'[i],
      highUs, lowUs,
      pulseOk: clamped || (highUs > 0 && lowUs > 0 && Math.min(highUs, lowUs) >= minPulseUs),
      bootstrapOk: duty === 0 || lowUs >= bootstrapRefreshUs,
      edgeUs: (periodUs / 2) * (1 - duty / 100),
    };
  });
  const sorted = [...legs].sort((a, b) => a.edgeUs - b.edgeUs);
  const settlingMarginUs = deadUs + propagationUs + settlingUs;
  const windows = sorted.slice(0, 2).map((leg, i) => {
    const nextEdge = sorted[i + 1].edgeUs;
    const startUs = leg.edgeUs + settlingMarginUs;
    const endUs = nextEdge - apertureUs;
    const mirroredStartUs = periodUs - nextEdge + settlingMarginUs;
    const mirroredEndUs = periodUs - leg.edgeUs - apertureUs;
    return {
      highPhases: sorted.slice(0, i + 1).map((side) => side.phase).join(''),
      marginUs: endUs - startUs,
      firstHalfUs: [startUs, endUs] as const,
      secondHalfUs: [mirroredStartUs, mirroredEndUs] as const,
    };
  });
  return { periodUs, legs, windows, pulsesOk: legs.every((leg) => leg.pulseOk) };
}

export function evaluateShutdownSoa(
  vds: WaveformChannel,
  ids: WaveformChannel,
  curveSet: SoaCurveSet,
  tripTimeSec: number,
  shutdownDelayUs: number,
  ringingUs: number,
) {
  if (![tripTimeSec, shutdownDelayUs, ringingUs].every(Number.isFinite) || shutdownDelayUs <= 0 || ringingUs < 0) {
    throw new Error('请填写过流阈值跨越时间和有效关断延迟，振铃观察时长须为非负数。');
  }
  const offTimeSec = tripTimeSec + shutdownDelayUs * 1e-6;
  const endTimeSec = offTimeSec + ringingUs * 1e-6;
  if (!(offTimeSec > tripTimeSec) || !Number.isFinite(endTimeSec)) throw new Error('关断窗口时间无效。');
  const voltageData = validateChannelIntegrity(vds);
  const currentData = validateChannelIntegrity(ids);
  if (!voltageData.valid || !currentData.valid) {
    throw new Error(voltageData.invalidReason ?? currentData.invalidReason ?? '通道数据无效。');
  }
  if (vds.coupling === 'AC' || ids.coupling === 'AC' || !areTimebasesSynchronized(vds.t, ids.t, 0)) {
    throw new Error('关断 SOA 需要同时间轴的直流耦合 VDS 与 ID。');
  }
  const time = vds.t;
  if (time[0] > tripTimeSec || time[time.length - 1] < endTimeSec ||
      ids.t[0] > tripTimeSec || ids.t[ids.t.length - 1] < endTimeSec) {
    throw new Error('波形未覆盖从过流触发到关断振铃结束的整段时间。');
  }
  const scale = parseSiUnitScale(ids.unit, 'A', ids.name, { strict: true });
  const first = time.findIndex((t) => t >= tripTimeSec);
  let last = first;
  let duringDelay = 0;
  let peakA = 0;
  while (last < time.length && time[last] <= endTimeSec) {
    if (time[last] <= offTimeSec) {
      duringDelay++;
      peakA = Math.max(peakA, Math.abs(ids.v[last]) * scale);
    }
    last++;
  }
  if (duringDelay < 2 || !Number.isFinite(peakA) || peakA < 1e-3) {
    throw new Error('过流到关断窗口内的有效应力采样不足，无法判定 SOA。');
  }

  // Reference pulse length to the recorded current, including pre-trigger
  // stress. The off-state samples bracket each pulse conservatively.
  const activeA = Math.max(1e-3, peakA * 0.1);
  const active = (i: number) => Math.abs(ids.v[i]) * scale >= activeA;
  let start = Math.max(0, first - 1);
  let end = Math.min(time.length - 1, last);
  while (start > 0 && active(start)) start--;
  while (end < time.length - 1 && active(end)) end++;
  const gapLimit = Math.min(voltageData.timebase.gapThresholdSec, currentData.timebase.gapThresholdSec);
  for (let i = start; i <= end; i++) {
    if (!Number.isFinite(vds.v[i]) || !Number.isFinite(ids.v[i]) || (i > start && time[i] - time[i - 1] > gapLimit)) {
      throw new Error('应力脉冲内存在采样间隙或无效值，无法判定 SOA。');
    }
  }

  let longestPulseSec = 0;
  let pulseStart = -1;
  for (let i = start; i <= end; i++) {
    if (active(i)) {
      if (pulseStart < 0) pulseStart = i;
    } else if (pulseStart >= 0) {
      longestPulseSec = Math.max(longestPulseSec, time[i] - time[Math.max(start, pulseStart - 1)]);
      pulseStart = -1;
    }
  }
  // Without observed off-state boundaries, a capture cannot support a
  // short-pulse SOA pass. Use the DC curve for this indeterminate pulse length.
  const openPulse = active(start) || pulseStart >= 0;
  const result = evaluateDynamicSoa(vds, ids, curveSet, {
    tStart: time[start],
    tEnd: time[end],
    pulseWidthSec: openPulse ? 1 : longestPulseSec,
  });
  if (openPulse) result.warnings.push('应力脉冲边界未完整采到，已用 DC SOA 曲线保守比较。');
  return { offTimeSec, endTimeSec, result };
}
