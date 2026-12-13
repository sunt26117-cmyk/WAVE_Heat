/**
 * WAVE-Test Shared Switching-Event Core Engine
 *
 * Pure TypeScript, zero-DOM switching transient kernel shared by:
 * - Tab 5 Double Pulse Test (`dptAnalyzer.ts`)
 * - Tab 2 Waveform Loss Analysis & Event Inspector (`mosWaveformLoss.ts`)
 *
 * Design guarantees:
 * - Real non-uniform timestamps (`rawT/rawV`) with strict no-extrapolation Deskew
 * - Explicit distinction between LTspice adaptive solver timebases and real measured sampling gaps
 * - Signed trapezoidal energy integration over exact linearly-interpolated threshold boundaries
 *   (no blind `eEnd + 1` spill into coarse adaptive steady-state plateaus; no pointwise `max(0, p)` bias)
 * - Caller-configurable thresholds for DPT vs Loss page batch processing
 */

import type { WaveformChannel } from '../types/models';
import { parseSiUnitScale } from './thermalEngine';
import {
  alignChannelsToCommonTimebase,
  DEFAULT_SAMPLING_GAP_FACTOR,
  inspectTimebase,
  isAdaptiveSolverChannel,
  sampleSeriesAtTime,
} from './timeSync';
import { computeChannelMean } from './oscilloscopeScale';

export type SwitchingEventType = 'turn_on' | 'turn_off';

export type SwitchingWindowMode = 'power_tail' | 'threshold';

export type SwitchingCommutationState = 'hard' | 'soft_zvs' | 'narrow_pulse' | 'uncertain';

export type SwitchingEventQuality =
  | 'ok'
  | 'soft_zvs'
  | 'narrow_pulse'
  | 'uncertain'
  | 'coarse_edge'
  | 'gap'
  | 'truncated'
  | 'nan'
  | 'negative_net';

export interface SwitchingEventParams {
  /** Shared windowing strategy: 'power_tail' (default: main power pulse + tail abs-energy convergence) or 'threshold' (classic 10%->2%). */
  windowMode?: SwitchingWindowMode;
  /** Tail remaining absolute excess-energy convergence threshold fraction (default 0.02 = 2%). */
  tailAbsEnergyFrac?: number;
  /** Minimum quiet settling hold duration floor (ns) for tail convergence (default 8 ns). */
  minSettleHoldNs?: number;
  /** Vgs hysteresis low threshold fraction (default 0.30). */
  vgsHystLowFrac?: number;
  /** Vgs hysteresis high threshold fraction (default 0.70). */
  vgsHystHighFrac?: number;
  /** Turn-Off start threshold as fraction of Vbus (default 0.10). */
  vStartFrac?: number;
  /** Turn-On start threshold as fraction of Iload (default 0.10). */
  iStartFrac?: number;
  /** Tail termination threshold fraction (Turn-Off Ids / Turn-On Vds, default 0.02). */
  endTailFrac?: number;
  /** Use exact linear crossing timestamps at [tStart, tEnd] instead of integer-index +1 tail (default true). */
  exactBoundaryInterp?: boolean;
  /** Legacy compatibility switch: replicate pre-refactor `eEnd + 1` integer window end (default false). */
  legacyOneStepTail?: boolean;
  /** Minimum forward current (A) to classify hard switching vs ZVS/zero-current edge (default 0.05). */
  minEventCurrentA?: number;
  /** Maximum fraction of event duration occupied by a single local dt before flagging `coarse_edge` (default 0.45). */
  maxLocalDtRatio?: number;
  /** Optional ΔEoss(vStart -> vEnd) evaluator in µJ from shared Coss(V) module for thermal energy correction. */
  evalDeltaEossUj?: (vStartV: number, vEndV: number) => number | null;
  /**
   * When true (default), merge incoming dead-time body-diode freewheeling into Turn-On and
   * outgoing dead-time freewheeling + delayed Vds transitions into Turn-Off using joint Vgs/Vds/P(t) tracking.
   * Set false only for legacy standalone-freewheel separation tests.
   */
  mergeFreewheel?: boolean;
}

export interface SwitchingEventResult {
  id: number;
  cycleIndex: number;
  type: SwitchingEventType;
  windowModeUsed: SwitchingWindowMode;
  commutationState: SwitchingCommutationState;
  isZvsSoft: boolean;
  tGateCross: number;
  gateIdx: number;
  tStart: number;
  tEnd: number;
  startIdx: number;
  endIdx: number;
  /** Instantaneous positive-power centroid inside [tStart, tEnd] for accurate visual centering. */
  tPowerCentroid: number;
  /** Exact signed trapezoidal integral ∫ vds(t)*ids(t) dt over [tStart, tEnd] in Joules (port baseline reading). */
  energySignedJ: number;
  /** Exact positive-power area ∫ max(0, vds*ids) dt over [tStart, tEnd] in Joules. */
  energyPositiveJ: number;
  /** Exact negative-power (reactive/ringing) area ∫ min(0, vds*ids) dt over [tStart, tEnd] in Joules (<= 0). */
  energyNegativeJ: number;
  /** Interpolated Vds at window start tStart (V). */
  vdsStartV: number;
  /** Interpolated Vds at window end tEnd (V). */
  vdsEndV: number;
  /** ΔEoss = Eoss(vdsEndV) - Eoss(vdsStartV) in Joules when shared Coss(V) curve is provided, else null. */
  deltaEossJ: number | null;
  /** Thermal-adjusted switching energy = energySignedJ - deltaEossJ (J) when Coss(V) provided, else null. */
  energyThermalJ: number | null;
  /** Co-window direct integral of trusted model P_loss(t) over the exact same [tStart, tEnd] (J), when provided. */
  energyModelPlossJ: number | null;
  /** Local steady-state baseline powers (W) on left/right sides of the switching event. */
  pBaseLeftW: number;
  pBaseRightW: number;
  /** Peak instantaneous excess power |P(t) - P_base| inside the event window (W). */
  pPeakW: number;
  /** Remaining absolute tail excess-energy fraction at tEnd (0..1) under power_tail mode. */
  tailResidualAbsFrac: number;
  /** Whether opposite-side gate confirmed complementary commutation (null if opposite gate absent). */
  oppositeGateConfirmed: boolean | null;
  vBusLocalV: number;
  iLoadLocalA: number;
  vdsOnFloorV: number;
  /** Reference V90 index (Turn-Off) or peak-transition anchor for downstream dv/dt & Miller checks. */
  v90Idx: number;
  sampleCount: number;
  maxLocalDtSec: number;
  quality: SwitchingEventQuality;
  qualityNotes: string[];
}

export interface AlignedSwitchingChannels {
  time: Float64Array;
  vgs: Float32Array;
  vds: Float32Array;
  ids: Float32Array;
  /** Optional aligned complementary gate voltage (V) for commutation verification. */
  oppositeVgs?: Float32Array;
  /** Optional aligned direct model power P_loss(t) (W) for co-window thermal integration. */
  pLossDirectW?: Float32Array;
  /** Applied Ids zero-current offset correction subtracted from raw Ids (A). */
  appliedIdsZeroOffsetA: number;
  isAdaptiveTimebase: boolean;
  gapThresholdSec: number;
  medianDtSec: number;
  warnings: string[];
}

export interface VgsEdgeDetectionResult {
  vgsLowV: number;
  vgsHighV: number;
  vgsMidV: number;
  vgsLoThreshV: number;
  vgsHiThreshV: number;
  risingEdges: number[];
  fallingEdges: number[];
  /** True when Vgs has no PWM switching swing (< 1.5V) and caller opted into allowFlatGate. */
  isFlatGate?: boolean;
  /** True when isFlatGate && gate voltage remains continuously OFF (e.g., passive body-diode freewheeling MOS). */
  isGateAlwaysOff?: boolean;
}

export function findIndexAtOrAfterTime(
  time: ArrayLike<number>,
  targetT: number,
  lo: number,
  hi: number
): number {
  let l = Math.max(0, lo);
  let r = Math.min(time.length - 1, Math.max(l, hi));
  while (l < r) {
    const m = (l + r) >> 1;
    if (time[m] < targetT) l = m + 1;
    else r = m;
  }
  return l;
}

export function findIndexAtOrBeforeTime(
  time: ArrayLike<number>,
  targetT: number,
  lo: number,
  hi: number
): number {
  let l = Math.max(0, lo);
  let r = Math.min(time.length - 1, Math.max(l, hi));
  while (l < r) {
    const m = (l + r + 1) >> 1;
    if (time[m] > targetT) r = m - 1;
    else l = m;
  }
  return l;
}

/**
 * Linearly interpolates a channel array at continuous timestamp `targetT` inside `[time[0], time[n-1]]`.
 */
export function sampleAlignedSeriesLinear(
  time: ArrayLike<number>,
  arr: ArrayLike<number>,
  targetT: number
): number {
  const n = Math.min(time.length, arr.length);
  if (n === 0) return Number.NaN;
  if (targetT <= time[0]) return arr[0];
  if (targetT >= time[n - 1]) return arr[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if (time[mid] <= targetT) lo = mid;
    else hi = mid;
  }
  const dt = time[hi] - time[lo];
  const frac = dt > 1e-18 ? (targetT - time[lo]) / dt : 0;
  return arr[lo] + frac * (arr[hi] - arr[lo]);
}

/**
 * Computes exact linear threshold-crossing time between sample `idx - 1` and `idx`.
 */
function interpolateSegmentCrossing(
  time: ArrayLike<number>,
  arr: ArrayLike<number>,
  idx: number,
  threshold: number
): number {
  if (idx <= 0) return time[0];
  if (idx >= time.length) return time[time.length - 1];
  const y0 = arr[idx - 1];
  const y1 = arr[idx];
  const t0 = time[idx - 1];
  const t1 = time[idx];
  if (!Number.isFinite(y0) || !Number.isFinite(y1) || !Number.isFinite(t0) || !Number.isFinite(t1)) {
    return t1;
  }
  const dy = y1 - y0;
  if (Math.abs(dy) <= 1e-15) return t1;
  const frac = Math.max(0, Math.min(1, (threshold - y0) / dy));
  return t0 + frac * (t1 - t0);
}

/**
 * Exact signed trapezoidal integral of vds(t) * ids(t) over continuous interval [tStart, tEnd],
 * linearly interpolating endpoints when tStart/tEnd fall between sample timestamps.
 * Does NOT clamp instantaneous negative power to zero, preventing ringing rectification bias.
 */
export function integrateSignedPowerExact(
  time: ArrayLike<number>,
  vds: ArrayLike<number>,
  ids: ArrayLike<number>,
  tStart: number,
  tEnd: number
): { energySignedJ: number; hasNaN: boolean } {
  const n = Math.min(time.length, vds.length, ids.length);
  if (n < 2 || !Number.isFinite(tStart) || !Number.isFinite(tEnd) || tEnd <= tStart) {
    return { energySignedJ: 0, hasNaN: false };
  }
  const clampedStart = Math.max(time[0], tStart);
  const clampedEnd = Math.min(time[n - 1], tEnd);
  if (clampedEnd <= clampedStart) {
    return { energySignedJ: 0, hasNaN: false };
  }

  let iFirstAfter = findIndexAtOrAfterTime(time, clampedStart, 0, n - 1);
  if (time[iFirstAfter] <= clampedStart && iFirstAfter < n - 1) iFirstAfter++;
  const iLastBefore = findIndexAtOrBeforeTime(time, clampedEnd, 0, n - 1);

  const vStart = sampleAlignedSeriesLinear(time, vds, clampedStart);
  const iStartVal = sampleAlignedSeriesLinear(time, ids, clampedStart);
  const vEnd = sampleAlignedSeriesLinear(time, vds, clampedEnd);
  const iEndVal = sampleAlignedSeriesLinear(time, ids, clampedEnd);
  if (
    !Number.isFinite(vStart) ||
    !Number.isFinite(iStartVal) ||
    !Number.isFinite(vEnd) ||
    !Number.isFinite(iEndVal)
  ) {
    return { energySignedJ: Number.NaN, hasNaN: true };
  }

  let prevT = clampedStart;
  let prevV = vStart;
  let prevI = iStartVal;
  let energyJ = 0;

  for (let idx = iFirstAfter; idx <= iLastBefore; idx++) {
    const tk = time[idx];
    if (tk <= prevT || tk >= clampedEnd) continue;
    const vk = vds[idx];
    const ik = ids[idx];
    if (!Number.isFinite(vk) || !Number.isFinite(ik)) {
      return { energySignedJ: Number.NaN, hasNaN: true };
    }
    const dt = tk - prevT;
    // Exact integral of linearly-interpolated V(t)*I(t) on [prevT, tk]: guarantees exact additivity under any interior split
    energyJ += ((2 * prevV * prevI + prevV * ik + vk * prevI + 2 * vk * ik) * dt) / 6;
    prevT = tk;
    prevV = vk;
    prevI = ik;
  }

  if (clampedEnd > prevT) {
    const dt = clampedEnd - prevT;
    energyJ += ((2 * prevV * prevI + prevV * iEndVal + vEnd * prevI + 2 * vEnd * iEndVal) * dt) / 6;
  }
  return { energySignedJ: energyJ, hasNaN: false };
}

/**
 * Exact integral of piecewise-linear V(t)*I(t) decomposed into positive area E+ >= 0 and negative area E- <= 0,
 * splitting segments analytically at any interior V(t)=0 or I(t)=0 root so E+ + E- === energySignedJ exactly.
 */
export function integratePowerAreaBreakdownExact(
  time: ArrayLike<number>,
  vds: ArrayLike<number>,
  ids: ArrayLike<number>,
  tStart: number,
  tEnd: number
): { energySignedJ: number; energyPositiveJ: number; energyNegativeJ: number; energyAbsJ: number; hasNaN: boolean } {
  const n = Math.min(time.length, vds.length, ids.length);
  if (n < 2 || !Number.isFinite(tStart) || !Number.isFinite(tEnd) || tEnd <= tStart) {
    return { energySignedJ: 0, energyPositiveJ: 0, energyNegativeJ: 0, energyAbsJ: 0, hasNaN: false };
  }
  const c0 = Math.max(time[0], tStart);
  const c1 = Math.min(time[n - 1], tEnd);
  if (c1 <= c0) {
    return { energySignedJ: 0, energyPositiveJ: 0, energyNegativeJ: 0, energyAbsJ: 0, hasNaN: false };
  }

  let iFirstAfter = findIndexAtOrAfterTime(time, c0, 0, n - 1);
  if (time[iFirstAfter] <= c0 && iFirstAfter < n - 1) iFirstAfter++;
  const iLastBefore = findIndexAtOrBeforeTime(time, c1, 0, n - 1);

  const v0 = sampleAlignedSeriesLinear(time, vds, c0);
  const i0 = sampleAlignedSeriesLinear(time, ids, c0);
  const v1 = sampleAlignedSeriesLinear(time, vds, c1);
  const i1 = sampleAlignedSeriesLinear(time, ids, c1);
  if (!Number.isFinite(v0) || !Number.isFinite(i0) || !Number.isFinite(v1) || !Number.isFinite(i1)) {
    return {
      energySignedJ: Number.NaN,
      energyPositiveJ: Number.NaN,
      energyNegativeJ: Number.NaN,
      energyAbsJ: Number.NaN,
      hasNaN: true,
    };
  }

  let posJ = 0;
  let negJ = 0;

  const accumSegment = (dt: number, va: number, ia: number, vb: number, ib: number) => {
    if (dt <= 0) return;
    // Collect interior roots u in (0, 1) where V(u)=0 or I(u)=0
    const knots = [0, 1];
    const dv = vb - va;
    if ((va < 0 && vb > 0) || (va > 0 && vb < 0)) {
      const uv = -va / dv;
      if (uv > 1e-12 && uv < 1 - 1e-12) knots.push(uv);
    }
    const di = ib - ia;
    if ((ia < 0 && ib > 0) || (ia > 0 && ib < 0)) {
      const ui = -ia / di;
      if (ui > 1e-12 && ui < 1 - 1e-12) knots.push(ui);
    }
    if (knots.length > 2) knots.sort((a, b) => a - b);

    for (let k = 1; k < knots.length; k++) {
      const ua = knots[k - 1];
      const ub = knots[k];
      const du = ub - ua;
      if (du <= 1e-15) continue;
      const vA = va + dv * ua;
      const iA = ia + di * ua;
      const vB = va + dv * ub;
      const iB = ia + di * ub;
      const eSub = ((2 * vA * iA + vA * iB + vB * iA + 2 * vB * iB) * (dt * du)) / 6;
      if (eSub >= 0) posJ += eSub;
      else negJ += eSub;
    }
  };

  let prevT = c0;
  let prevV = v0;
  let prevI = i0;
  for (let idx = iFirstAfter; idx <= iLastBefore; idx++) {
    const tk = time[idx];
    if (tk <= prevT || tk >= c1) continue;
    const vk = vds[idx];
    const ik = ids[idx];
    if (!Number.isFinite(vk) || !Number.isFinite(ik)) {
      return {
        energySignedJ: Number.NaN,
        energyPositiveJ: Number.NaN,
        energyNegativeJ: Number.NaN,
        energyAbsJ: Number.NaN,
        hasNaN: true,
      };
    }
    accumSegment(tk - prevT, prevV, prevI, vk, ik);
    prevT = tk;
    prevV = vk;
    prevI = ik;
  }
  if (c1 > prevT) {
    accumSegment(c1 - prevT, prevV, prevI, v1, i1);
  }

  return {
    energySignedJ: posJ + negJ,
    energyPositiveJ: posJ,
    energyNegativeJ: negJ,
    energyAbsJ: posJ - negJ,
    hasNaN: false,
  };
}

/**
 * Exact trapezoidal integral of a scalar aligned series (e.g. direct model P_loss(t)) over [tStart, tEnd].
 */
export function integrateScalarSeriesExact(
  time: ArrayLike<number>,
  series: ArrayLike<number>,
  tStart: number,
  tEnd: number
): { integral: number; hasNaN: boolean } {
  const n = Math.min(time.length, series.length);
  if (n < 2 || !Number.isFinite(tStart) || !Number.isFinite(tEnd) || tEnd <= tStart) {
    return { integral: 0, hasNaN: false };
  }
  const c0 = Math.max(time[0], tStart);
  const c1 = Math.min(time[n - 1], tEnd);
  if (c1 <= c0) return { integral: 0, hasNaN: false };

  let iFirstAfter = findIndexAtOrAfterTime(time, c0, 0, n - 1);
  if (time[iFirstAfter] <= c0 && iFirstAfter < n - 1) iFirstAfter++;
  const iLastBefore = findIndexAtOrBeforeTime(time, c1, 0, n - 1);

  const y0 = sampleAlignedSeriesLinear(time, series, c0);
  const y1 = sampleAlignedSeriesLinear(time, series, c1);
  if (!Number.isFinite(y0) || !Number.isFinite(y1)) {
    return { integral: Number.NaN, hasNaN: true };
  }

  let prevT = c0;
  let prevY = y0;
  let area = 0;
  for (let idx = iFirstAfter; idx <= iLastBefore; idx++) {
    const tk = time[idx];
    if (tk <= prevT || tk >= c1) continue;
    const yk = series[idx];
    if (!Number.isFinite(yk)) return { integral: Number.NaN, hasNaN: true };
    area += 0.5 * (prevY + yk) * (tk - prevT);
    prevT = tk;
    prevY = yk;
  }
  if (c1 > prevT) {
    area += 0.5 * (prevY + y1) * (c1 - prevT);
  }
  return { integral: area, hasNaN: false };
}

/**
 * Computes instantaneous positive-power centroid ∫ t * max(0, P(t)) dt / ∫ max(0, P(t)) dt
 * across [tStart, tEnd] so preview plots center on actual Vds/Ids switching overlap.
 */
export function computePowerCentroidTime(
  time: ArrayLike<number>,
  vds: ArrayLike<number>,
  ids: ArrayLike<number>,
  tStart: number,
  tEnd: number
): number {
  const fallback = 0.5 * (tStart + tEnd);
  const n = Math.min(time.length, vds.length, ids.length);
  if (n < 2 || !Number.isFinite(tStart) || !Number.isFinite(tEnd) || tEnd <= tStart) {
    return fallback;
  }
  const c0 = Math.max(time[0], tStart);
  const c1 = Math.min(time[n - 1], tEnd);
  if (c1 <= c0) return fallback;

  let iFirstAfter = findIndexAtOrAfterTime(time, c0, 0, n - 1);
  if (time[iFirstAfter] <= c0 && iFirstAfter < n - 1) iFirstAfter++;
  const iLastBefore = findIndexAtOrBeforeTime(time, c1, 0, n - 1);

  const ptsT: number[] = [c0];
  const ptsP: number[] = [
    Math.max(0, sampleAlignedSeriesLinear(time, vds, c0) * sampleAlignedSeriesLinear(time, ids, c0)),
  ];
  for (let idx = iFirstAfter; idx <= iLastBefore; idx++) {
    if (time[idx] > c0 && time[idx] < c1) {
      const p = vds[idx] * ids[idx];
      if (Number.isFinite(p)) {
        ptsT.push(time[idx]);
        ptsP.push(Math.max(0, p));
      }
    }
  }
  ptsT.push(c1);
  ptsP.push(
    Math.max(0, sampleAlignedSeriesLinear(time, vds, c1) * sampleAlignedSeriesLinear(time, ids, c1))
  );

  let weightedT = 0;
  let totalPosE = 0;
  for (let k = 1; k < ptsT.length; k++) {
    const dt = ptsT[k] - ptsT[k - 1];
    if (dt <= 0) continue;
    const p0 = ptsP[k - 1];
    const p1 = ptsP[k];
    const eSeg = 0.5 * (p0 + p1) * dt;
    if (eSeg <= 0) continue;
    // Exact centroid of linear trapezoid on [t0, t1]
    const denom = p0 + p1;
    const tLocalBar =
      denom > 1e-18
        ? ptsT[k - 1] + dt * ((p0 + 2 * p1) / (3 * denom))
        : 0.5 * (ptsT[k - 1] + ptsT[k]);
    weightedT += tLocalBar * eSeg;
    totalPosE += eSeg;
  }

  if (totalPosE <= 1e-18 || !Number.isFinite(weightedT)) return fallback;
  const centroid = weightedT / totalPosE;
  return Math.max(c0, Math.min(c1, centroid));
}

/**
 * Aligns synchronized (Vgs, Vds, Ids) channels onto a common real-timestamp axis,
 * applies strict no-extrapolation Ids Deskew, and determines adaptive-solver vs real-gap policy.
 */
export function alignSwitchingChannels(
  vgsCh: WaveformChannel,
  vdsCh: WaveformChannel,
  idsCh: WaveformChannel,
  opts: {
    idsDeskewNs?: number;
    tStart?: number;
    tEnd?: number;
    minPoints?: number;
    /** Auto-estimate and subtract Ids DC zero-offset from known quiet off-state high-Vds segments. */
    autoZeroIds?: boolean;
    /** Explicit manual Ids zero-current offset to subtract (A); overrides autoZeroIds when finite. */
    idsZeroOffsetA?: number;
    /** Optional complementary gate channel (e.g. VLgs when analyzing HS) for commutation confirmation. */
    oppositeVgsCh?: WaveformChannel | null;
    /** Optional trusted direct power channel P_loss(t) for co-window model heat integration. */
    pLossDirectCh?: WaveformChannel | null;
  } = {}
): AlignedSwitchingChannels {
  if (vgsCh.id === vdsCh.id || vdsCh.id === idsCh.id || vgsCh.id === idsCh.id) {
    throw new Error('开关事件分析需要分别选择独立的 Vgs、Vds 和 Ids 三个通道。');
  }

  const vgsScale = parseSiUnitScale(vgsCh.unit, 'V', vgsCh.name, { strict: true });
  const vdsScale = parseSiUnitScale(vdsCh.unit, 'V', vdsCh.name, { strict: true });
  const idsScale = parseSiUnitScale(idsCh.unit, 'A', idsCh.name, { strict: true });

  const chList: WaveformChannel[] = [vgsCh, vdsCh, idsCh];
  let oppIdx = -1;
  let oppScale = 1;
  if (opts.oppositeVgsCh && opts.oppositeVgsCh.id !== vgsCh.id) {
    try {
      oppScale = parseSiUnitScale(opts.oppositeVgsCh.unit, 'V', opts.oppositeVgsCh.name, { strict: true });
      oppIdx = chList.length;
      chList.push(opts.oppositeVgsCh);
    } catch {
      // Ignore incompatible optional opposite gate channel
    }
  }
  let pLossIdx = -1;
  let pLossScale = 1;
  if (opts.pLossDirectCh) {
    try {
      pLossScale = parseSiUnitScale(opts.pLossDirectCh.unit, 'W', opts.pLossDirectCh.name, { strict: true });
      pLossIdx = chList.length;
      chList.push(opts.pLossDirectCh);
    } catch {
      // Ignore incompatible optional power channel
    }
  }

  const aligned = alignChannelsToCommonTimebase(chList, opts.tStart, opts.tEnd);
  if (!aligned.valid) {
    throw new Error(aligned.invalidReason || aligned.warnings[0] || '通道时间轴无效或无重叠区间，已拒绝分析。');
  }

  const minPoints = opts.minPoints ?? 20;
  const warnings: string[] = [...aligned.warnings];
  let time = aligned.time;
  let len = time.length;
  if (len < minPoints) {
    throw new Error(`开关事件分析需要重叠时间窗内至少 ${minPoints} 个有效同步采样点。`);
  }

  let vgs = new Float32Array(len);
  let vds = new Float32Array(len);
  let ids = new Float32Array(len);
  let oppositeVgs: Float32Array | undefined = oppIdx >= 0 ? new Float32Array(len) : undefined;
  let pLossDirectW: Float32Array | undefined = pLossIdx >= 0 ? new Float32Array(len) : undefined;

  const deskewSec = (opts.idsDeskewNs || 0) * 1e-9;
  const mIds = idsCh.coupling === 'AC' ? computeChannelMean(idsCh) : 0;
  const idsSrcT = !idsCh.hasEdits && idsCh.rawT && idsCh.rawV ? idsCh.rawT : idsCh.t;
  const tbIds = inspectTimebase(idsSrcT);
  if (!tbIds.monotonic) {
    throw new Error('Ids 通道时间轴非严格递增，无法应用 Deskew 插值。');
  }

  if (Math.abs(deskewSec) > 1e-15) {
    const idsMinT = idsSrcT[0];
    const idsMaxT = idsSrcT[idsSrcT.length - 1];
    let kFirst = 0;
    while (kFirst < len && time[kFirst] - deskewSec < idsMinT - 1e-15) kFirst++;
    let kLast = len - 1;
    while (kLast >= kFirst && time[kLast] - deskewSec > idsMaxT + 1e-15) kLast--;

    const validCount = kLast >= kFirst ? kLast - kFirst + 1 : 0;
    const trimmedPts = len - validCount;
    const maxTrimPts = Math.max(4, Math.ceil(len * 0.05));
    if (validCount < minPoints || trimmedPts > maxTrimPts) {
      throw new Error(
        `Ids Deskew 偏移 (${(deskewSec * 1e9).toFixed(1)} ns) 超出 Ids 通道有效时间覆盖范围 (${trimmedPts}/${len} 点越界)，已拒绝首尾钳位或伪外推。`
      );
    }

    if (trimmedPts > 0) {
      warnings.push(
        `Ids Deskew (${(deskewSec * 1e9).toFixed(1)} ns) 已裁去越界边缘 ${trimmedPts} 个采样点，拒绝首尾端点重复钳位。`
      );
      time = time.slice(kFirst, kLast + 1);
      vgs = new Float32Array(validCount);
      vds = new Float32Array(validCount);
      ids = new Float32Array(validCount);
      if (oppIdx >= 0) oppositeVgs = new Float32Array(validCount);
      if (pLossIdx >= 0) pLossDirectW = new Float32Array(validCount);
    }

    for (let k = 0; k < validCount; k++) {
      const srcIdx = kFirst + k;
      vgs[k] = aligned.values[0][srcIdx] * vgsScale;
      vds[k] = aligned.values[1][srcIdx] * vdsScale;
      const tQ = time[k] - deskewSec;
      const iv = sampleSeriesAtTime(idsSrcT, idsCh, tQ, mIds) * idsScale;
      ids[k] = Number.isFinite(iv) ? iv : Number.NaN;
      if (oppositeVgs && oppIdx >= 0) oppositeVgs[k] = aligned.values[oppIdx][srcIdx] * oppScale;
      if (pLossDirectW && pLossIdx >= 0) pLossDirectW[k] = aligned.values[pLossIdx][srcIdx] * pLossScale;
    }
    len = validCount;
  } else {
    for (let k = 0; k < len; k++) {
      vgs[k] = aligned.values[0][k] * vgsScale;
      vds[k] = aligned.values[1][k] * vdsScale;
      ids[k] = aligned.values[2][k] * idsScale;
      if (oppositeVgs && oppIdx >= 0) oppositeVgs[k] = aligned.values[oppIdx][k] * oppScale;
      if (pLossDirectW && pLossIdx >= 0) pLossDirectW[k] = aligned.values[pLossIdx][k] * pLossScale;
    }
  }

  // Known zero-current segment zeroing (or explicit offset removal)
  let appliedIdsZeroOffsetA = 0;
  if (opts.idsZeroOffsetA !== undefined && Number.isFinite(opts.idsZeroOffsetA) && Math.abs(opts.idsZeroOffsetA) > 1e-9) {
    appliedIdsZeroOffsetA = opts.idsZeroOffsetA;
    for (let k = 0; k < len; k++) {
      if (Number.isFinite(ids[k])) ids[k] -= appliedIdsZeroOffsetA;
    }
  } else if (opts.autoZeroIds) {
    const est = estimateIdsZeroCurrentOffset(time, vgs, vds, ids);
    if (est !== null && Number.isFinite(est.offsetA)) {
      appliedIdsZeroOffsetA = est.offsetA;
      if (Math.abs(appliedIdsZeroOffsetA) > 1e-6) {
        for (let k = 0; k < len; k++) {
          if (Number.isFinite(ids[k])) ids[k] -= appliedIdsZeroOffsetA;
        }
        warnings.push(
          `已基于已知关断零电流稳态段（${est.sampleCount} 点）扣除 Ids 零点偏置 ${appliedIdsZeroOffsetA >= 0 ? '+' : ''}${appliedIdsZeroOffsetA.toFixed(3)} A。`
        );
      }
    } else {
      warnings.push('未找到足够干净的高阻关断零电流稳态段，已跳过 Ids 自动校零。');
    }
  }

  const isAdaptiveTimebase =
    isAdaptiveSolverChannel(vgsCh) && isAdaptiveSolverChannel(vdsCh) && isAdaptiveSolverChannel(idsCh);
  const gapFactor = isAdaptiveTimebase ? Infinity : DEFAULT_SAMPLING_GAP_FACTOR;
  const syncTb = inspectTimebase(time, 0, len - 1, gapFactor);

  return {
    time,
    vgs,
    vds,
    ids,
    oppositeVgs,
    pLossDirectW,
    appliedIdsZeroOffsetA,
    isAdaptiveTimebase,
    gapThresholdSec: syncTb.gapThresholdSec,
    medianDtSec: syncTb.dtMedian,
    warnings,
  };
}

/**
 * Estimates DC current-probe zero offset strictly from known off-state blocking segments
 * (Vgs low, Vds >= 70% Vbus plateau, quiet |dVds/dt|), excluding dead-time body-diode conduction.
 */
export function estimateIdsZeroCurrentOffset(
  time: ArrayLike<number>,
  vgs: ArrayLike<number>,
  vds: ArrayLike<number>,
  ids: ArrayLike<number>
): { offsetA: number; sampleCount: number } | null {
  const n = Math.min(time.length, vgs.length, vds.length, ids.length);
  if (n < 20) return null;

  let vgsLowV: number;
  let vgsLoThreshV: number;
  let vgsHighV: number;
  let isGateAlwaysOff = false;
  let vBusEstV: number;
  try {
    const edges = detectVgsHysteresisEdges(vgs, { allowFlatGate: true });
    if (edges.isFlatGate && !edges.isGateAlwaysOff) return null;
    vgsLowV = edges.vgsLowV;
    vgsHighV = edges.vgsHighV;
    vgsLoThreshV = edges.vgsLoThreshV;
    isGateAlwaysOff = Boolean(edges.isGateAlwaysOff);
    vBusEstV = estimateOffStateVbus(vds);
  } catch {
    return null;
  }

  const vdsQuietMin = 0.72 * vBusEstV;
  const vdsQuietMax = 1.25 * vBusEstV;
  const vgsOffMax = isGateAlwaysOff
    ? vgsHighV + 0.5
    : Math.min(vgsLoThreshV, vgsLowV + 0.15 * Math.max(1, vgsLoThreshV - vgsLowV));
  const candidates: number[] = [];
  const step = Math.max(1, Math.floor(n / 8000));

  for (let i = 1; i + 1 < n; i += step) {
    const vg = vgs[i];
    const vd = vds[i];
    const id = ids[i];
    if (!Number.isFinite(vg) || !Number.isFinite(vd) || !Number.isFinite(id)) continue;
    if (vg > vgsOffMax) continue;
    if (vd < vdsQuietMin || vd > vdsQuietMax) continue;
    // Skip active switching/ringing edges where Vds changes steeply between neighbors
    const prevVd = vds[i - 1];
    const nextVd = vds[i + 1];
    if (
      Number.isFinite(prevVd) &&
      Number.isFinite(nextVd) &&
      Math.max(Math.abs(vd - prevVd), Math.abs(nextVd - vd)) > 0.04 * vBusEstV
    ) {
      continue;
    }
    candidates.push(id);
  }

  if (candidates.length < 8) return null;
  candidates.sort((a, b) => a - b);
  // Trim outer 15% and take median for robustness against residual ringing
  const lo = Math.floor(candidates.length * 0.15);
  const hi = Math.max(lo + 1, Math.ceil(candidates.length * 0.85));
  const mid = (lo + hi) >> 1;
  return {
    offsetA: candidates[mid],
    sampleCount: candidates.length,
  };
}

/**
 * Detects Vgs rising and falling edges using hysteresis (default 30% / 70%) so adaptive LTspice
 * steps, narrow pulses, and Miller plateau ringing never split or miss edges.
 */
export function detectVgsHysteresisEdges(
  vgs: ArrayLike<number>,
  opts: { vgsHystLowFrac?: number; vgsHystHighFrac?: number; allowFlatGate?: boolean } = {}
): VgsEdgeDetectionResult {
  const sortedVgs: number[] = [];
  for (let i = 0; i < vgs.length; i++) {
    if (Number.isFinite(vgs[i])) sortedVgs.push(vgs[i]);
  }
  sortedVgs.sort((a, b) => a - b);
  if (sortedVgs.length < 10) {
    throw new Error('Vgs 有效数值点过少，无法定位开关边沿。');
  }

  const vgsLowV = sortedVgs[Math.floor(sortedVgs.length * 0.005)];
  const vgsHighV = sortedVgs[Math.min(sortedVgs.length - 1, Math.floor(sortedVgs.length * 0.995))];
  const vgsSwing = vgsHighV - vgsLowV;
  if (vgsSwing < 1.5) {
    if (!opts.allowFlatGate) {
      throw new Error(`Vgs 门极摆幅仅 ${vgsSwing.toFixed(2)}V，未能识别到有效开关脉冲。`);
    }
    const isGateAlwaysOff = vgsHighV < 2.5;
    return {
      vgsLowV,
      vgsHighV,
      vgsMidV: 0.5 * (vgsLowV + vgsHighV),
      vgsLoThreshV: isGateAlwaysOff ? Infinity : -Infinity,
      vgsHiThreshV: isGateAlwaysOff ? Infinity : -Infinity,
      risingEdges: [],
      fallingEdges: [],
      isFlatGate: true,
      isGateAlwaysOff,
    };
  }

  const loFrac = opts.vgsHystLowFrac ?? 0.30;
  const hiFrac = opts.vgsHystHighFrac ?? 0.70;
  const vgsMidV = 0.5 * (vgsLowV + vgsHighV);
  const vgsLoThreshV = vgsLowV + loFrac * vgsSwing;
  const vgsHiThreshV = vgsLowV + hiFrac * vgsSwing;

  const risingEdges: number[] = [];
  const fallingEdges: number[] = [];
  let gateState: 'unknown' | 'high' | 'low' =
    Number.isFinite(vgs[0])
      ? vgs[0] >= vgsHiThreshV
        ? 'high'
        : vgs[0] <= vgsLoThreshV
          ? 'low'
          : 'unknown'
      : 'unknown';
  let lastHighIdx = gateState === 'high' ? 0 : -1;
  let lastLowIdx = gateState === 'low' ? 0 : -1;

  for (let i = 1; i < vgs.length; i++) {
    if (!Number.isFinite(vgs[i - 1]) || !Number.isFinite(vgs[i])) {
      gateState = 'unknown';
      continue;
    }
    if (vgs[i] >= vgsHiThreshV) {
      if (gateState === 'low') {
        const searchStart = Math.max(1, lastLowIdx + 1);
        let crossIdx = i;
        for (let k = searchStart; k <= i; k++) {
          if (vgs[k - 1] <= vgsMidV && vgs[k] > vgsMidV) {
            crossIdx = k;
            break;
          }
        }
        risingEdges.push(crossIdx);
      }
      gateState = 'high';
      lastHighIdx = i;
    } else if (vgs[i] <= vgsLoThreshV) {
      if (gateState === 'high') {
        const searchStart = Math.max(1, lastHighIdx + 1);
        let crossIdx = i;
        for (let k = searchStart; k <= i; k++) {
          if (vgs[k - 1] >= vgsMidV && vgs[k] < vgsMidV) {
            crossIdx = k;
            break;
          }
        }
        fallingEdges.push(crossIdx);
      }
      gateState = 'low';
      lastLowIdx = i;
    }
  }

  return {
    vgsLowV,
    vgsHighV,
    vgsMidV,
    vgsLoThreshV,
    vgsHiThreshV,
    risingEdges,
    fallingEdges,
    isFlatGate: false,
    isGateAlwaysOff: false,
  };
}

/**
 * Detects Vds rising (diode turn-off / reverse recovery) and falling (diode turn-on / freewheel entry)
 * edges via hysteresis when a MOSFET's own gate is held continuously OFF (passive body-diode mode).
 */
export function detectPassiveVdsTransitions(
  vds: ArrayLike<number>,
  vBusSteadyV: number
): { risingEdges: number[]; fallingEdges: number[]; vdsSwingV: number } {
  let vMin = Infinity;
  let vMax = -Infinity;
  for (let i = 0; i < vds.length; i++) {
    const val = vds[i];
    if (!Number.isFinite(val)) continue;
    if (val < vMin) vMin = val;
    if (val > vMax) vMax = val;
  }
  if (!Number.isFinite(vMin) || !Number.isFinite(vMax)) {
    return { risingEdges: [], fallingEdges: [], vdsSwingV: 0 };
  }
  const vdsSwingV = vMax - vMin;
  const vRef = Math.max(vBusSteadyV, vdsSwingV);
  if (vdsSwingV < Math.max(1.5, 0.25 * vRef)) {
    return { risingEdges: [], fallingEdges: [], vdsSwingV };
  }
  const vLo = Math.max(vMin + 0.20 * vdsSwingV, 0.20 * vBusSteadyV);
  const vHi = Math.min(vMax - 0.15 * vdsSwingV, 0.72 * vBusSteadyV);
  const loThresh = Math.min(vLo, vHi - 0.5);
  const hiThresh = Math.max(vHi, loThresh + 0.5);
  const vMid = 0.5 * (loThresh + hiThresh);

  const risingEdges: number[] = [];
  const fallingEdges: number[] = [];
  let state: 'unknown' | 'high' | 'low' =
    Number.isFinite(vds[0])
      ? vds[0] >= hiThresh
        ? 'high'
        : vds[0] <= loThresh
          ? 'low'
          : 'unknown'
      : 'unknown';
  let lastHighIdx = state === 'high' ? 0 : -1;
  let lastLowIdx = state === 'low' ? 0 : -1;

  for (let i = 1; i < vds.length; i++) {
    const prev = vds[i - 1];
    const curr = vds[i];
    if (!Number.isFinite(prev) || !Number.isFinite(curr)) {
      state = 'unknown';
      continue;
    }
    if (curr >= hiThresh) {
      if (state === 'low') {
        const s0 = Math.max(1, lastLowIdx + 1);
        let crossIdx = i;
        for (let k = s0; k <= i; k++) {
          if (vds[k - 1] <= vMid && vds[k] > vMid) {
            crossIdx = k;
            break;
          }
        }
        risingEdges.push(crossIdx);
      }
      state = 'high';
      lastHighIdx = i;
    } else if (curr <= loThresh) {
      if (state === 'high') {
        const s0 = Math.max(1, lastHighIdx + 1);
        let crossIdx = i;
        for (let k = s0; k <= i; k++) {
          if (vds[k - 1] >= vMid && vds[k] < vMid) {
            crossIdx = k;
            break;
          }
        }
        fallingEdges.push(crossIdx);
      }
      state = 'low';
      lastLowIdx = i;
    }
  }
  return { risingEdges, fallingEdges, vdsSwingV };
}

/**
 * Evaluates a passive body-diode reverse-recovery (diode turn-off) switching transient
 * around a Vds rising transition (typically triggered by opposite-side HS turn-on).
 * Captures the exact reverse-recovery & Coss charging transient [tStart, tEnd] without swallowing
 * the steady-state forward freewheeling plateau.
 */
export function evaluatePassiveDiodeReverseRecoveryEvent(opts: {
  id: number;
  cycleIndex: number;
  time: Float64Array;
  vds: Float32Array;
  ids: Float32Array;
  pLossDirectW?: Float32Array;
  anchorIdx: number;
  searchStartIdx: number;
  searchEndIdx: number;
  vBusSteadyV: number;
  isAdaptiveTimebase: boolean;
  gapThresholdSec: number;
  params?: SwitchingEventParams;
}): SwitchingEventResult {
  const {
    id,
    cycleIndex,
    time,
    vds,
    ids,
    pLossDirectW,
    anchorIdx,
    vBusSteadyV,
    isAdaptiveTimebase,
    gapThresholdSec,
    params,
  } = opts;
  const len = time.length;
  const s0 = Math.max(0, Math.min(len - 1, opts.searchStartIdx));
  const s1 = Math.max(s0, Math.min(len - 1, opts.searchEndIdx));
  const aIdx = Math.max(s0, Math.min(s1, anchorIdx));
  const windowModeUsed: SwitchingWindowMode = params?.legacyOneStepTail
    ? 'threshold'
    : (params?.windowMode ?? 'power_tail');

  const vLoCut = Math.max(0.05 * vBusSteadyV, 0.25);
  const vHiCut = Math.max(0.85 * vBusSteadyV, vLoCut + 0.5);

  // Locate Vds rising core near anchorIdx
  let vRiseStartIdx = aIdx;
  while (vRiseStartIdx > s0 && Number.isFinite(vds[vRiseStartIdx]) && vds[vRiseStartIdx] > vLoCut) {
    vRiseStartIdx--;
  }
  // Estimate pre-recovery negative freewheel current & forward-drop voltage plateau
  const preIdsVals: number[] = [];
  const preVdsVals: number[] = [];
  const preScanStart = Math.max(s0, vRiseStartIdx - 60);
  for (let i = preScanStart; i < vRiseStartIdx; i++) {
    if (Number.isFinite(ids[i]) && ids[i] < -0.1 && Number.isFinite(vds[i]) && vds[i] < vLoCut) {
      preIdsVals.push(Math.abs(ids[i]));
      preVdsVals.push(vds[i]);
    }
  }
  preIdsVals.sort((a, b) => a - b);
  preVdsVals.sort((a, b) => a - b);
  const iLoadLocalA = preIdsVals.length > 0 ? preIdsVals[preIdsVals.length >> 1] : 0;
  const vFwPlateauV = preVdsVals.length > 0 ? preVdsVals[preVdsVals.length >> 1] : 0;

  let startIdx = vRiseStartIdx;
  if (iLoadLocalA > 0.2) {
    // Walk back across the entire di/dt ramp-up from negative freewheel plateau (up to 1.5 us cap)
    // and across Vds rising off its negative forward-drop plateau; require 2 consecutive settled freewheel samples to stop.
    const tCap = time[vRiseStartIdx] - 1.5e-6;
    let settledPreCount = 0;
    while (startIdx > s0 && time[startIdx - 1] >= tCap) {
      const iPrev = ids[startIdx - 1];
      const vPrev = vds[startIdx - 1];
      if (!Number.isFinite(iPrev) || !Number.isFinite(vPrev)) break;
      const isBackOnFreewheelPlateau =
        iPrev <= -0.92 * iLoadLocalA &&
        vPrev <= Math.min(vLoCut, vFwPlateauV + 0.25);
      if (isBackOnFreewheelPlateau) {
        settledPreCount++;
        if (settledPreCount >= 2) break;
      } else {
        settledPreCount = 0;
      }
      startIdx--;
    }
  }

  let v90Idx = aIdx;
  while (v90Idx < s1 && (!Number.isFinite(vds[v90Idx]) || vds[v90Idx] < vHiCut)) {
    v90Idx++;
  }

  // Find peak instantaneous |P(t)| inside [startIdx, s1] near the recovery pulse
  const riseDurSec = Math.max(15e-9, time[v90Idx] - time[startIdx]);
  const maxEndCapT = Math.min(time[s1], time[v90Idx] + Math.max(1.5e-6, 8 * riseDurSec));
  const tailScanLimit = findIndexAtOrBeforeTime(time, maxEndCapT, v90Idx, s1);

  let pPeakW = 0;
  let pPeakIdx = v90Idx;
  for (let i = startIdx; i <= tailScanLimit; i++) {
    const p = Math.abs((vds[i] || 0) * (ids[i] || 0));
    if (Number.isFinite(p) && p > pPeakW) {
      pPeakW = p;
      pPeakIdx = i;
    }
  }

  // Prefix sum of absolute power over [startIdx, tailScanLimit] for tail residual energy verification
  // so damped LC ringing zero-crossings never cut off the reverse-recovery tail prematurely.
  const scanLen = tailScanLimit - startIdx + 1;
  const prefAbsP = new Float64Array(scanLen);
  for (let k = 1; k < scanLen; k++) {
    const idx = startIdx + k;
    const dt = Math.max(0, time[idx] - time[idx - 1]);
    const p0 = Math.abs((vds[idx - 1] || 0) * (ids[idx - 1] || 0));
    const p1 = Math.abs((vds[idx] || 0) * (ids[idx] || 0));
    prefAbsP[k] = prefAbsP[k - 1] + 0.5 * (p0 + p1) * dt;
  }
  const eCoreAbsJ = Math.max(
    1e-12,
    prefAbsP[Math.min(scanLen - 1, Math.max(v90Idx, pPeakIdx) - startIdx)],
    pPeakW * riseDurSec * 0.25
  );
  const tailAbsFrac = Math.max(0.005, Math.min(0.15, params?.tailAbsEnergyFrac ?? 0.025));
  const tailHorizonSec = Math.max(250e-9, 5 * riseDurSec);

  const settleHoldSec = Math.max(15e-9, (params?.minSettleHoldNs ?? 8) * 1e-9);
  const pTailThreshW = Math.max(0.012 * pPeakW, 0.005 * vBusSteadyV * Math.max(0.2, iLoadLocalA), 0.05);
  let endIdx = Math.min(tailScanLimit, Math.max(v90Idx, pPeakIdx));
  let quietStartT: number | null = null;
  let foundRight = false;
  for (let i = endIdx; i <= tailScanLimit; i++) {
    const pAbs = Math.abs((vds[i] || 0) * (ids[i] || 0));
    const vSettled = Number.isFinite(vds[i]) && vds[i] >= 0.78 * vBusSteadyV;
    if (vSettled && pAbs <= pTailThreshW) {
      if (quietStartT === null) quietStartT = time[i];
      if (time[i] - quietStartT >= settleHoldSec) {
        const kCur = i - startIdx;
        const tHoriz = Math.min(time[tailScanLimit], time[i] + tailHorizonSec);
        const hIdx = Math.min(scanLen - 1, findIndexAtOrBeforeTime(time, tHoriz, i, tailScanLimit) - startIdx);
        const remAbsJ = Math.max(0, prefAbsP[hIdx] - prefAbsP[kCur]);
        if (remAbsJ / eCoreAbsJ <= tailAbsFrac || i === tailScanLimit) {
          endIdx = i;
          foundRight = true;
          break;
        }
      }
    } else {
      quietStartT = null;
      endIdx = i;
    }
  }
  if (!foundRight) {
    endIdx = tailScanLimit;
  }
  if (endIdx <= startIdx) {
    endIdx = Math.min(s1, startIdx + 1);
  }

  const tStart = time[startIdx];
  const tEnd = time[endIdx];
  const bd = integratePowerAreaBreakdownExact(time, vds, ids, tStart, tEnd);
  const energySignedJ = Number.isFinite(bd.energySignedJ) ? bd.energySignedJ : 0;
  const energyPositiveJ = Number.isFinite(bd.energyPositiveJ) ? bd.energyPositiveJ : 0;
  const energyNegativeJ = Number.isFinite(bd.energyNegativeJ) ? bd.energyNegativeJ : 0;

  let weightedT = 0;
  let weightSum = 0;
  let maxLocalDtSec = 0;
  let hasNaN = false;
  let hasGap = false;
  for (let i = startIdx; i <= endIdx; i++) {
    if (!Number.isFinite(vds[i]) || !Number.isFinite(ids[i])) hasNaN = true;
    if (i > startIdx) {
      const dt = time[i] - time[i - 1];
      if (dt > maxLocalDtSec) maxLocalDtSec = dt;
      if (!isAdaptiveTimebase && Number.isFinite(gapThresholdSec) && dt > gapThresholdSec) hasGap = true;
      const pPos = Math.max(0, 0.5 * ((vds[i - 1] * ids[i - 1]) + (vds[i] * ids[i])));
      weightedT += 0.5 * (time[i - 1] + time[i]) * pPos * dt;
      weightSum += pPos * dt;
    }
  }
  const tPowerCentroid = weightSum > 1e-18 ? weightedT / weightSum : 0.5 * (tStart + tEnd);
  const vdsStartV = Number.isFinite(vds[startIdx]) ? vds[startIdx] : 0;
  const vdsEndV = Number.isFinite(vds[endIdx]) ? vds[endIdx] : vBusSteadyV;
  let deltaEossJ: number | null = null;
  let energyThermalJ: number | null = null;
  if (params?.evalDeltaEossUj) {
    const dUj = params.evalDeltaEossUj(Math.max(0, vdsStartV), Math.max(0, vdsEndV));
    if (dUj !== null && Number.isFinite(dUj)) {
      deltaEossJ = dUj * 1e-6;
      energyThermalJ = energySignedJ - deltaEossJ;
    }
  }
  let energyModelPlossJ: number | null = null;
  if (pLossDirectW && pLossDirectW.length === len) {
    const pl = integrateScalarSeriesExact(time, pLossDirectW, tStart, tEnd);
    if (!pl.hasNaN && Number.isFinite(pl.integral)) energyModelPlossJ = pl.integral;
  }

  let quality: SwitchingEventQuality = 'ok';
  const qualityNotes: string[] = ['体二极管被动反向恢复/关断换流（门极常闭）'];
  if (hasNaN) {
    quality = 'nan';
  } else if (hasGap) {
    quality = 'gap';
  } else if (energySignedJ < -1e-9) {
    quality = 'negative_net';
  }

  return {
    id,
    cycleIndex,
    type: 'turn_off',
    windowModeUsed,
    commutationState: iLoadLocalA > 0.1 ? 'hard' : 'soft_zvs',
    isZvsSoft: iLoadLocalA <= 0.1,
    tGateCross: time[aIdx],
    gateIdx: aIdx,
    tStart,
    tEnd,
    startIdx,
    endIdx,
    tPowerCentroid,
    energySignedJ,
    energyPositiveJ,
    energyNegativeJ,
    vdsStartV,
    vdsEndV,
    deltaEossJ,
    energyThermalJ,
    energyModelPlossJ,
    pBaseLeftW: 0,
    pBaseRightW: 0,
    pPeakW,
    tailResidualAbsFrac: 0,
    oppositeGateConfirmed: null,
    vBusLocalV: vBusSteadyV,
    iLoadLocalA,
    vdsOnFloorV: vdsStartV,
    v90Idx,
    sampleCount: endIdx - startIdx + 1,
    maxLocalDtSec,
    quality,
    qualityNotes,
  };
}

/**
 * Estimates off-state steady Vbus robustly from the median of the upper Vds plateau,
 * immune to 2x-3x inductive turn-off overshoot spikes.
 */
export function estimateOffStateVbus(vds: ArrayLike<number>, overrideV?: number): number {
  if (overrideV !== undefined && Number.isFinite(overrideV) && overrideV > 0) {
    return overrideV;
  }
  const sortedVds: number[] = [];
  for (let i = 0; i < vds.length; i++) {
    if (Number.isFinite(vds[i])) sortedVds.push(vds[i]);
  }
  sortedVds.sort((a, b) => a - b);
  if (sortedVds.length < 10) {
    throw new Error('Vds 有效数值点过少，无法估算关断母线电压。');
  }
  const vdsP02 = sortedVds[Math.floor(sortedVds.length * 0.02)];
  const vdsP98 = sortedVds[Math.min(sortedVds.length - 1, Math.floor(sortedVds.length * 0.98))];
  const vdsRefTop =
    vdsP98 - vdsP02 >= 1.0
      ? vdsP98
      : sortedVds[Math.min(sortedVds.length - 1, Math.floor(sortedVds.length * 0.995))];
  const highVdsSamples = sortedVds.filter((v) => v > vdsP02 + 0.5 * (vdsRefTop - vdsP02));
  const vBusAutoV =
    highVdsSamples.length > 0 ? highVdsSamples[Math.floor(highVdsSamples.length * 0.5)] : vdsRefTop;
  if (!Number.isFinite(vBusAutoV) || vBusAutoV < 1.0) {
    throw new Error(`Vds 关断平台电压 (${Number.isFinite(vBusAutoV) ? vBusAutoV.toFixed(2) : 'NaN'}V) 过低，无法执行开关事件评估。`);
  }
  return vBusAutoV;
}

export interface EvaluateSingleSwitchingEventInput {
  id: number;
  cycleIndex: number;
  type: SwitchingEventType;
  time: ArrayLike<number>;
  vgs: ArrayLike<number>;
  vds: ArrayLike<number>;
  ids: ArrayLike<number>;
  /** Optional aligned complementary gate voltage (V) for commutation verification. */
  oppositeVgs?: ArrayLike<number>;
  /** Optional aligned direct model power P_loss(t) (W) for co-window thermal integration. */
  pLossDirectW?: ArrayLike<number>;
  gateIdx: number;
  /** Left search bound (inclusive) strictly inside the preceding steady state. */
  searchStartIdx: number;
  /** Right search bound (inclusive) strictly before the next opposite gate transition. */
  searchEndIdx: number;
  vBusSteadyV: number;
  vgsMidV: number;
  /** Optional reference load current (A); estimated locally from pre/post steady plateau when omitted. */
  iLoadHintA?: number;
  /** Whether the channels come from an LTspice adaptive solver timebase. */
  isAdaptiveTimebase: boolean;
  /** Gap threshold (s) for non-adaptive measured waveforms (Infinity for adaptive). */
  gapThresholdSec: number;
  params?: SwitchingEventParams;
}

function medianOfFinite(values: number[], fallback = 0): number {
  const valid = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (valid.length === 0) return fallback;
  return valid[valid.length >> 1];
}

/**
 * Evaluates one switching transition (Turn-Off or Turn-On) within phase-bounded indices
 * `[searchStartIdx, searchEndIdx]`, supporting both:
 * - `'power_tail'` (default): main instantaneous power pulse + local steady-state baseline +
 *   real settling hold duration + remaining **absolute** tail excess-energy convergence
 *   (preventing positive/negative LC ringing lobes from cancelling out and prematurely cutting the window),
 * - `'threshold'`: classic 10% -> 2% Vds/Ids crossing window for IEC/datasheet comparison.
 *
 * Returns exact linearly-interpolated boundaries [tStart, tEnd], signed/positive/negative energy areas,
 * optional ΔEoss thermal correction, optional co-window P_loss(t) direct integral, and status flags.
 */
export function evaluateSwitchingEvent(input: EvaluateSingleSwitchingEventInput): SwitchingEventResult {
  const {
    id,
    cycleIndex,
    type,
    time,
    vgs,
    vds,
    ids,
    oppositeVgs,
    pLossDirectW,
    gateIdx,
    vBusSteadyV,
    vgsMidV,
    isAdaptiveTimebase,
    gapThresholdSec,
  } = input;
  const len = time.length;
  const w0 = Math.max(0, Math.min(len - 1, input.searchStartIdx));
  const w1 = Math.max(w0, Math.min(len - 1, input.searchEndIdx));

  const p = input.params ?? {};
  const legacyOneStepTail = Boolean(p.legacyOneStepTail);
  const mergeFreewheel = p.mergeFreewheel !== false && !legacyOneStepTail;
  const windowMode: SwitchingWindowMode = legacyOneStepTail ? 'threshold' : (p.windowMode ?? 'power_tail');
  const vStartFrac = p.vStartFrac ?? 0.10;
  const iStartFrac = p.iStartFrac ?? 0.10;
  const endTailFrac = p.endTailFrac ?? 0.02;
  const tailAbsEnergyFrac = Math.max(0.002, Math.min(0.25, p.tailAbsEnergyFrac ?? 0.025));
  const minSettleHoldSec = Math.max(1e-9, (p.minSettleHoldNs ?? 8) * 1e-9);
  const exactBoundaryInterp = p.exactBoundaryInterp !== false && !legacyOneStepTail;
  const minEventCurrentA = p.minEventCurrentA ?? 0.05;
  const maxLocalDtRatio = p.maxLocalDtRatio ?? 0.45;

  const tGateCross = interpolateSegmentCrossing(time, vgs, gateIdx, vgsMidV);

  // 1) Classic threshold anchor + joint Vds edge & dead-time freewheel detection
  let thrStartIdx = gateIdx;
  let thrEndIdx = gateIdx;
  let thrTStart = time[gateIdx];
  let thrTEnd = time[gateIdx];
  let v90Idx = gateIdx;
  let iLoadLocalA = Math.max(0, input.iLoadHintA ?? 0);
  let vdsOnFloorV = 0;
  let isZvsSoft = false;
  let hasRealVdsRise = false;
  let hasOutgoingFreewheel = false;
  let hasPreGateVdsFall = false;
  let hasIncomingFreewheel = false;
  let truncated = false;
  const qualityNotes: string[] = [];

  if (type === 'turn_off') {
    let vdsOnFloor = Infinity;
    for (let j = w0; j <= gateIdx; j++) {
      if (Number.isFinite(vds[j]) && vds[j] < vdsOnFloor) vdsOnFloor = vds[j];
    }
    if (!Number.isFinite(vdsOnFloor)) vdsOnFloor = 0;
    const vdsOnSafe = Math.max(0, Math.min(vdsOnFloor, 0.35 * vBusSteadyV));
    const v10Thresh = Math.max(
      vStartFrac * vBusSteadyV,
      vdsOnSafe + 0.08 * Math.max(0, vBusSteadyV - vdsOnSafe)
    );

    if (Number.isFinite(vds[gateIdx]) && vds[gateIdx] < v10Thresh) {
      let j = gateIdx;
      while (j < w1 && (!Number.isFinite(vds[j]) || vds[j] < v10Thresh)) j++;
      thrStartIdx = Math.max(w0, j - 1);
    } else {
      let j = gateIdx;
      while (j > w0 && (!Number.isFinite(vds[j]) || vds[j] >= v10Thresh)) j--;
      thrStartIdx = j;
    }

    const preIdsStartT = time[w0] + 0.70 * Math.max(0, time[thrStartIdx] - time[w0]);
    const preIdsIdx0 = Math.max(w0, Math.min(thrStartIdx, findIndexAtOrAfterTime(time, preIdsStartT, w0, thrStartIdx)));
    let iSumPre = 0;
    let iCntPre = 0;
    const preOnVdsVals: number[] = [];
    for (let j = preIdsIdx0; j <= thrStartIdx; j++) {
      if (
        Number.isFinite(ids[j]) &&
        Number.isFinite(vds[j]) &&
        vds[j] <= Math.max(v10Thresh, 0.15 * vBusSteadyV)
      ) {
        iSumPre += ids[j];
        iCntPre++;
        if (vds[j] >= 0) preOnVdsVals.push(vds[j]);
      }
    }
    if (iCntPre === 0) {
      for (let j = Math.max(w0, thrStartIdx - 4); j <= thrStartIdx; j++) {
        if (Number.isFinite(ids[j])) {
          iSumPre += ids[j];
          iCntPre++;
        }
      }
    }
    if (iCntPre >= 1) {
      const preMean = iSumPre / iCntPre;
      if (Math.abs(preMean) > minEventCurrentA) iLoadLocalA = preMean;
    }
    if (preOnVdsVals.length > 0) {
      preOnVdsVals.sort((a, b) => a - b);
      vdsOnFloorV = preOnVdsVals[preOnVdsVals.length >> 1];
    } else {
      vdsOnFloorV = vdsOnSafe;
    }

    const iRefOff = Math.max(0.1, Math.abs(iLoadLocalA));
    const isForwardLoad = iLoadLocalA >= minEventCurrentA;

    v90Idx = thrStartIdx;
    while (v90Idx < w1 && (!Number.isFinite(vds[v90Idx]) || vds[v90Idx] < 0.90 * vBusSteadyV)) v90Idx++;
    if (v90Idx >= w1 && Number.isFinite(vds[w1]) && vds[w1] < 0.90 * vBusSteadyV) {
      let maxV = -Infinity;
      v90Idx = thrStartIdx;
      for (let j = thrStartIdx; j <= w1; j++) {
        if (Number.isFinite(vds[j]) && vds[j] > maxV) {
          maxV = vds[j];
          v90Idx = j;
        }
      }
      if (isForwardLoad && maxV < 0.65 * vBusSteadyV) {
        truncated = true;
        qualityNotes.push('关断窗口内 Vds 未达到稳态母线平台（可能截断或为非硬关断）。');
      }
    }

    // Joint Vds rising-edge detection after gateIdx (catches delayed FOC commutation & post-dead-time commutation)
    let vdsRiseAfterGate90Idx = gateIdx;
    while (
      vdsRiseAfterGate90Idx < w1 &&
      (!Number.isFinite(vds[vdsRiseAfterGate90Idx]) || vds[vdsRiseAfterGate90Idx] < 0.90 * vBusSteadyV)
    ) {
      vdsRiseAfterGate90Idx++;
    }
    if (
      vdsRiseAfterGate90Idx >= w1 &&
      (!Number.isFinite(vds[w1]) || vds[w1] < 0.90 * vBusSteadyV)
    ) {
      let maxV = -Infinity;
      let maxIdx = gateIdx;
      for (let j = gateIdx; j <= w1; j++) {
        if (Number.isFinite(vds[j]) && vds[j] > maxV) {
          maxV = vds[j];
          maxIdx = j;
        }
      }
      if (maxV >= 0.70 * vBusSteadyV) {
        let k90 = gateIdx;
        while (k90 < maxIdx && (!Number.isFinite(vds[k90]) || vds[k90] < 0.90 * maxV)) k90++;
        vdsRiseAfterGate90Idx = k90;
      } else {
        vdsRiseAfterGate90Idx = maxIdx;
      }
    }
    hasRealVdsRise =
      Number.isFinite(vds[vdsRiseAfterGate90Idx]) && vds[vdsRiseAfterGate90Idx] >= 0.70 * vBusSteadyV;

    // Check for outgoing dead-time body-diode freewheeling between gate fall and Vds rising commutation
    const fwScanEnd = hasRealVdsRise ? vdsRiseAfterGate90Idx : w1;
    for (let j = gateIdx; j <= fwScanEnd; j++) {
      if (
        Number.isFinite(vds[j]) &&
        Number.isFinite(ids[j]) &&
        ((vds[j] < -0.15 && ids[j] < -0.05) ||
          (vds[j] < 0.25 * vBusSteadyV && ids[j] < -0.15))
      ) {
        hasOutgoingFreewheel = true;
        break;
      }
    }

    const tailThreshA = endTailFrac * iRefOff;
    let rawEndIdx = v90Idx;
    if (isForwardLoad) {
      while (rawEndIdx < w1 && (!Number.isFinite(ids[rawEndIdx]) || ids[rawEndIdx] > tailThreshA)) {
        rawEndIdx++;
      }
      if (rawEndIdx >= w1 && Number.isFinite(ids[w1]) && ids[w1] > tailThreshA) {
        let altEnd = v90Idx;
        while (altEnd < w1 && ids[altEnd] > 0.05 * iRefOff) altEnd++;
        if (altEnd < w1) {
          rawEndIdx = altEnd;
        } else {
          let minI = ids[v90Idx];
          let minIdx = v90Idx;
          for (let j = v90Idx; j <= w1; j++) {
            if (Number.isFinite(ids[j]) && ids[j] < minI) {
              minI = ids[j];
              minIdx = j;
            }
          }
          rawEndIdx = minIdx;
          if (rawEndIdx >= w1) {
            truncated = true;
            qualityNotes.push('关断电流尾部在右边界前未降至 2% 阈值，窗口可能受选区或下一边沿截断。');
          }
        }
      }
    } else {
      isZvsSoft = true;
      let gStart = gateIdx;
      while (gStart > w0 && Number.isFinite(vgs[gStart]) && vgs[gStart] < vgsMidV * 1.35) gStart--;
      let gEnd = gateIdx;
      while (gEnd < w1 && Number.isFinite(vgs[gEnd]) && vgs[gEnd] > Math.max(0.1 * vgsMidV, vgsMidV * 0.25)) {
        gEnd++;
      }

      if (mergeFreewheel && hasRealVdsRise) {
        // Joint Vgs + Vds 10%-90% tracking: absorb outgoing dead-time freewheel plateau OR delayed FOC Vds rise
        v90Idx = vdsRiseAfterGate90Idx;
        thrStartIdx = Math.max(w0, Math.min(gateIdx, gStart));
        const absTailA = Math.max(0.08, endTailFrac * Math.max(1, iRefOff));
        // Require sustained quiet settling (Vds settled at bus & |Ids| <= absTailA for minSettleHoldSec)
        // so LC ringing zero-crossings during reverse recovery never prematurely cut off the window.
        let settleIdx = vdsRiseAfterGate90Idx;
        let quietSinceT: number | null = null;
        let settledOk = false;
        for (let j = vdsRiseAfterGate90Idx; j <= w1; j++) {
          const vOk = Number.isFinite(vds[j]) && vds[j] >= 0.78 * vBusSteadyV;
          const iOk = Number.isFinite(ids[j]) && Math.abs(ids[j]) <= absTailA;
          if (vOk && iOk) {
            if (quietSinceT === null) quietSinceT = time[j];
            if (time[j] - quietSinceT >= minSettleHoldSec || j === w1) {
              settleIdx = j;
              settledOk = true;
              break;
            }
          } else {
            quietSinceT = null;
            settleIdx = j;
          }
        }
        if (!settledOk) {
          let minAbs = Infinity;
          let minAbsIdx = vdsRiseAfterGate90Idx;
          for (let j = vdsRiseAfterGate90Idx; j <= w1; j++) {
            if (Number.isFinite(vds[j]) && vds[j] >= 0.70 * vBusSteadyV && Number.isFinite(ids[j]) && Math.abs(ids[j]) < minAbs) {
              minAbs = Math.abs(ids[j]);
              minAbsIdx = j;
            }
          }
          settleIdx = minAbsIdx;
        }
        rawEndIdx = Math.min(w1, Math.max(gEnd, settleIdx, thrStartIdx + 1));

        // If Vds rose with significant positive forward current (delayed FOC inductive turn-off), classify as hard commutation
        let maxPosDuringVdsRise = 0;
        for (let j = gateIdx; j <= rawEndIdx; j++) {
          if (
            Number.isFinite(vds[j]) &&
            Number.isFinite(ids[j]) &&
            vds[j] >= 0.15 * vBusSteadyV &&
            ids[j] > maxPosDuringVdsRise
          ) {
            maxPosDuringVdsRise = ids[j];
          }
        }
        if (!hasOutgoingFreewheel && maxPosDuringVdsRise > Math.max(0.25, 2 * minEventCurrentA)) {
          isZvsSoft = false;
          iLoadLocalA = Math.max(iLoadLocalA, maxPosDuringVdsRise);
        }
      } else if (
        mergeFreewheel &&
        hasOutgoingFreewheel &&
        Number.isFinite(vds[w1]) &&
        Number.isFinite(ids[w1]) &&
        vds[w1] < 0.25 * vBusSteadyV &&
        ids[w1] < -0.15
      ) {
        // Ultra-high duty where freewheeling extends to midpoint w1 before next Turn-On
        thrStartIdx = Math.max(w0, Math.min(gateIdx, gStart));
        rawEndIdx = w1;
      } else if (Number.isFinite(vds[gateIdx]) && vds[gateIdx] < 0.15 * vBusSteadyV) {
        thrStartIdx = Math.max(w0, Math.min(gateIdx, gStart));
        rawEndIdx = Math.min(w1, Math.max(thrStartIdx + 1, gEnd));
      } else {
        rawEndIdx = Math.min(w1, Math.max(thrStartIdx + 1, v90Idx));
      }
    }

    if (legacyOneStepTail) {
      thrEndIdx = Math.min(w1, Math.max(thrStartIdx + 2, rawEndIdx + 1));
      thrTStart = time[thrStartIdx];
      thrTEnd = time[thrEndIdx];
    } else if (exactBoundaryInterp) {
      const startCrossIdx = Math.min(w1, thrStartIdx + 1);
      thrTStart =
        startCrossIdx > thrStartIdx &&
        Number.isFinite(vds[thrStartIdx]) &&
        Number.isFinite(vds[startCrossIdx]) &&
        vds[thrStartIdx] < v10Thresh &&
        vds[startCrossIdx] >= v10Thresh
          ? interpolateSegmentCrossing(time, vds, startCrossIdx, v10Thresh)
          : time[thrStartIdx];
      if (
        isForwardLoad &&
        rawEndIdx > v90Idx &&
        Number.isFinite(ids[rawEndIdx - 1]) &&
        Number.isFinite(ids[rawEndIdx]) &&
        ids[rawEndIdx - 1] > tailThreshA &&
        ids[rawEndIdx] <= tailThreshA
      ) {
        thrTEnd = interpolateSegmentCrossing(time, ids, rawEndIdx, tailThreshA);
      } else {
        thrTEnd = time[rawEndIdx];
      }
      thrEndIdx = Math.min(w1, Math.max(thrStartIdx + 1, rawEndIdx));
      if (thrTEnd <= thrTStart) {
        thrTStart = time[thrStartIdx];
        thrTEnd = time[thrEndIdx];
      }
    } else {
      thrEndIdx = Math.min(w1, Math.max(thrStartIdx + 1, rawEndIdx));
      thrTStart = time[thrStartIdx];
      thrTEnd = time[thrEndIdx];
    }
  } else {
    // Turn-On
    const tailStartT = time[gateIdx] + 0.55 * Math.max(0, time[w1] - time[gateIdx]);
    const tail0 = Math.max(gateIdx, findIndexAtOrAfterTime(time, tailStartT, gateIdx, w1));
    const tailIds: number[] = [];
    const tailVds: number[] = [];
    for (let j = tail0; j <= w1; j++) {
      if (Number.isFinite(vds[j]) && vds[j] < 0.20 * vBusSteadyV && Number.isFinite(ids[j])) {
        tailIds.push(ids[j]);
        tailVds.push(vds[j]);
      }
    }
    let vdsOnSettled = 0;
    if (tailIds.length >= 3) {
      tailIds.sort((a, b) => a - b);
      tailVds.sort((a, b) => a - b);
      const medLoad = tailIds[tailIds.length >> 1];
      vdsOnSettled = Math.max(0, tailVds[tailVds.length >> 1]);
      vdsOnFloorV = vdsOnSettled;
      if (Math.abs(medLoad) > minEventCurrentA) {
        iLoadLocalA = medLoad;
      }
    }

    const isForwardTurnOn = iLoadLocalA > minEventCurrentA;
    // True ZVS Turn-On requires Vds to already be collapsed (<15% Vbus) BEFORE the gate starts rising
    // (NOT merely at vgsMidV, which can occur after Vds has fallen during a low-Vgp Miller plateau).
    let preGateIdx = gateIdx;
    while (preGateIdx > w0 && Number.isFinite(vgs[preGateIdx]) && vgs[preGateIdx] > vgsMidV * 0.25) {
      preGateIdx--;
    }
    const preGateCheckIdx = Math.max(w0, preGateIdx - 1);
    const isZeroVoltagePreOn =
      Number.isFinite(vds[gateIdx]) &&
      vds[gateIdx] < 0.15 * vBusSteadyV &&
      Number.isFinite(vds[preGateCheckIdx]) &&
      vds[preGateCheckIdx] < 0.15 * vBusSteadyV;
    const iRefOn = Math.max(0.1, Math.abs(iLoadLocalA));
    const i10Thresh = iStartFrac * iRefOn;

    let v90FallIdx = gateIdx;
    while (v90FallIdx > w0 && Number.isFinite(vds[v90FallIdx]) && vds[v90FallIdx] < 0.90 * vBusSteadyV) {
      v90FallIdx--;
    }
    if (v90FallIdx <= w0 && (!Number.isFinite(vds[w0]) || vds[w0] < 0.90 * vBusSteadyV)) {
      let alt90 = gateIdx;
      while (alt90 > w0 && (!Number.isFinite(vds[alt90]) || vds[alt90] < 0.70 * vBusSteadyV)) {
        alt90--;
      }
      if (Number.isFinite(vds[alt90]) && vds[alt90] >= 0.70 * vBusSteadyV) {
        v90FallIdx = alt90;
      }
    }
    if (v90FallIdx <= w0 && Number.isFinite(vds[gateIdx]) && vds[gateIdx] >= 0.90 * vBusSteadyV) {
      v90FallIdx = gateIdx;
      while (v90FallIdx < w1 && Number.isFinite(vds[v90FallIdx]) && vds[v90FallIdx] >= 0.90 * vBusSteadyV) {
        v90FallIdx++;
      }
      v90FallIdx = Math.max(w0, v90FallIdx - 1);
    }

    hasPreGateVdsFall =
      v90FallIdx >= w0 &&
      v90FallIdx < gateIdx &&
      Number.isFinite(vds[v90FallIdx]) &&
      vds[v90FallIdx] >= 0.70 * vBusSteadyV;

    // Detect incoming dead-time body-diode freewheeling between Vds fall and gate rising edge
    const fwPreStart = hasPreGateVdsFall ? v90FallIdx : w0;
    const pCondEstW = Math.abs(vdsOnSettled * iLoadLocalA);
    for (let j = fwPreStart; j <= gateIdx; j++) {
      if (!Number.isFinite(vds[j]) || !Number.isFinite(ids[j])) continue;
      if (
        (vds[j] < -0.15 && ids[j] < -0.05) ||
        (vds[j] < 0.25 * vBusSteadyV && ids[j] < -0.15) ||
        (vds[j] < 0.25 * vBusSteadyV && vds[j] * ids[j] > Math.max(0.5, 2.0 * pCondEstW))
      ) {
        hasIncomingFreewheel = true;
        break;
      }
    }

    const v2Thresh = Math.max(
      endTailFrac * vBusSteadyV,
      vdsOnSettled > 0 ? vdsOnSettled * 1.15 + 0.01 * vBusSteadyV : endTailFrac * vBusSteadyV
    );

    if (isForwardTurnOn && !isZeroVoltagePreOn) {
      if (Number.isFinite(ids[gateIdx]) && ids[gateIdx] < i10Thresh) {
        let j = gateIdx;
        while (j < w1 && (!Number.isFinite(ids[j]) || ids[j] < i10Thresh)) j++;
        thrStartIdx = Math.max(w0, j - 1);
      } else {
        let j = gateIdx;
        while (j > w0 && (!Number.isFinite(ids[j]) || ids[j] >= i10Thresh)) j--;
        thrStartIdx = j;
      }
    } else {
      isZvsSoft = true;
      if (mergeFreewheel && hasPreGateVdsFall && hasIncomingFreewheel) {
        // Sync-rect / ZVS Turn-On preceded by dead-time body-diode freewheeling:
        // start at Vds 90% falling edge so the entire incoming freewheel plateau is absorbed into Turn-On
        thrStartIdx = Math.max(w0, v90FallIdx);
      } else if (
        mergeFreewheel &&
        hasIncomingFreewheel &&
        !hasPreGateVdsFall &&
        Number.isFinite(vds[w0]) &&
        Number.isFinite(ids[w0]) &&
        vds[w0] < 0.25 * vBusSteadyV &&
        ids[w0] < -0.15
      ) {
        thrStartIdx = w0;
      } else if (Number.isFinite(vds[gateIdx]) && vds[gateIdx] < 0.15 * vBusSteadyV) {
        let gStart = gateIdx;
        while (gStart > w0 && Number.isFinite(vgs[gStart]) && vgs[gStart] > Math.max(0.1 * vgsMidV, vgsMidV * 0.25)) {
          gStart--;
        }
        thrStartIdx = Math.max(w0, Math.min(gateIdx, gStart));
      } else {
        thrStartIdx = Math.max(w0, v90FallIdx);
      }
    }

    let rawEndIdx = thrStartIdx;
    if (isZvsSoft && Number.isFinite(vds[gateIdx]) && vds[gateIdx] < 0.15 * vBusSteadyV) {
      rawEndIdx = gateIdx;
      while (rawEndIdx < w1 && Number.isFinite(vgs[rawEndIdx]) && vgs[rawEndIdx] < vgsMidV * 1.35) {
        rawEndIdx++;
      }
      // If incoming body-diode freewheeling occurred (negative Vds = -Vsd), ensure the window does not stop
      // before Vds recovers from the diode forward drop up to the ohmic 3rd-quadrant conduction plateau.
      if (mergeFreewheel && hasIncomingFreewheel) {
        let settledOhmicVds = vdsOnSettled;
        if (tailVds.length >= 3) {
          settledOhmicVds = tailVds[tailVds.length >> 1]; // preserve signed ohmic Vds (may be slightly negative)
        }
        const recoveryThreshV = Math.min(-0.12, settledOhmicVds - 0.15);
        const recoveryCapT = Math.min(time[w1], time[rawEndIdx] + 2e-6);
        while (
          rawEndIdx < w1 &&
          time[rawEndIdx] < recoveryCapT &&
          Number.isFinite(vds[rawEndIdx]) &&
          vds[rawEndIdx] < recoveryThreshV
        ) {
          rawEndIdx++;
        }
      }
      rawEndIdx = Math.min(w1, Math.max(thrStartIdx + 1, rawEndIdx));
    } else {
      while (rawEndIdx < w1 && (!Number.isFinite(vds[rawEndIdx]) || vds[rawEndIdx] > v2Thresh)) {
        rawEndIdx++;
      }
      if (isForwardTurnOn && rawEndIdx >= w1 && Number.isFinite(vds[w1]) && vds[w1] > v2Thresh) {
        truncated = true;
        qualityNotes.push('开通窗口内 Vds 未在右边界前降至 2% 阈值，窗口可能被截断。');
      }
    }
    v90Idx = v90FallIdx;

    if (!isZvsSoft) {
      let maxForwardDuringFall = -Infinity;
      const checkEnd = Math.min(w1, rawEndIdx);
      for (let j = thrStartIdx; j <= checkEnd; j++) {
        if (Number.isFinite(ids[j]) && ids[j] > maxForwardDuringFall) {
          maxForwardDuringFall = ids[j];
        }
      }
      if (maxForwardDuringFall <= minEventCurrentA) {
        isZvsSoft = true;
      }
    }

    if (legacyOneStepTail) {
      thrEndIdx = Math.min(w1, Math.max(thrStartIdx + 2, rawEndIdx + 1));
      thrTStart = time[thrStartIdx];
      thrTEnd = time[thrEndIdx];
    } else if (exactBoundaryInterp) {
      const startCrossIdx = Math.min(w1, thrStartIdx + 1);
      if (
        isForwardTurnOn &&
        startCrossIdx > thrStartIdx &&
        Number.isFinite(ids[thrStartIdx]) &&
        Number.isFinite(ids[startCrossIdx]) &&
        ids[thrStartIdx] < i10Thresh &&
        ids[startCrossIdx] >= i10Thresh
      ) {
        thrTStart = interpolateSegmentCrossing(time, ids, startCrossIdx, i10Thresh);
      } else {
        thrTStart = time[thrStartIdx];
      }
      if (
        !isZvsSoft &&
        rawEndIdx > thrStartIdx &&
        Number.isFinite(vds[rawEndIdx - 1]) &&
        Number.isFinite(vds[rawEndIdx]) &&
        vds[rawEndIdx - 1] > v2Thresh &&
        vds[rawEndIdx] <= v2Thresh
      ) {
        thrTEnd = interpolateSegmentCrossing(time, vds, rawEndIdx, v2Thresh);
      } else {
        thrTEnd = time[rawEndIdx];
      }
      thrEndIdx = Math.min(w1, Math.max(thrStartIdx + 1, rawEndIdx));
      if (thrTEnd <= thrTStart) {
        thrTStart = time[thrStartIdx];
        thrTEnd = time[thrEndIdx];
      }
    } else {
      thrEndIdx = Math.min(w1, Math.max(thrStartIdx + 1, rawEndIdx));
      thrTStart = time[thrStartIdx];
      thrTEnd = time[thrEndIdx];
    }
  }

  // 2) Estimate local steady-state baseline powers (pBaseLeftW / pBaseRightW) strictly in settled ON / OFF plateaus
  const leftBaseSamples: number[] = [];
  const leftEnd = Math.max(w0, Math.min(thrStartIdx, gateIdx));
  const leftSpan = Math.max(0, leftEnd - w0);
  const leftStop = w0 + Math.max(2, Math.floor(leftSpan * 0.45));
  for (let j = w0; j <= Math.min(leftEnd, leftStop); j++) {
    if (!Number.isFinite(vds[j]) || !Number.isFinite(ids[j])) continue;
    if (type === 'turn_off') {
      if (Number.isFinite(vgs[j]) && vgs[j] >= vgsMidV && vds[j] < 0.25 * vBusSteadyV) {
        leftBaseSamples.push(vds[j] * ids[j]);
      }
    } else {
      if (vds[j] > 0.65 * vBusSteadyV && Math.abs(ids[j]) < 0.15 * Math.max(0.5, Math.abs(iLoadLocalA))) {
        leftBaseSamples.push(vds[j] * ids[j]);
      }
    }
  }
  const pBaseLeftW =
    leftBaseSamples.length > 0
      ? medianOfFinite(leftBaseSamples, 0)
      : type === 'turn_off'
        ? Math.max(0, vdsOnFloorV * iLoadLocalA)
        : 0;

  const rightBaseSamples: number[] = [];
  const rightStart = Math.min(w1, Math.max(thrEndIdx, gateIdx));
  const rightSpan = Math.max(0, w1 - rightStart);
  const rightFrom = w1 - Math.max(2, Math.floor(rightSpan * 0.45));
  for (let j = Math.max(rightStart, rightFrom); j <= w1; j++) {
    if (!Number.isFinite(vds[j]) || !Number.isFinite(ids[j])) continue;
    if (type === 'turn_off') {
      if (vds[j] > 0.65 * vBusSteadyV && Math.abs(ids[j]) < 0.15 * Math.max(0.5, Math.abs(iLoadLocalA))) {
        rightBaseSamples.push(vds[j] * ids[j]);
      }
    } else {
      if (Number.isFinite(vgs[j]) && vgs[j] >= vgsMidV && vds[j] < 0.25 * vBusSteadyV) {
        rightBaseSamples.push(vds[j] * ids[j]);
      }
    }
  }
  const pBaseRightW =
    rightBaseSamples.length > 0
      ? medianOfFinite(rightBaseSamples, 0)
      : type === 'turn_on'
        ? Math.max(0, vdsOnFloorV * iLoadLocalA)
        : 0;

  // 3) Complementary gate verification (when opposite-side gate channel is provided)
  let oppositeGateConfirmed: boolean | null = null;
  if (oppositeVgs && oppositeVgs.length === len) {
    let oppMin = Infinity;
    let oppMax = -Infinity;
    for (let j = w0; j <= w1; j++) {
      const ov = oppositeVgs[j];
      if (Number.isFinite(ov)) {
        if (ov < oppMin) oppMin = ov;
        if (ov > oppMax) oppMax = ov;
      }
    }
    const oppSwing = oppMax - oppMin;
    if (Number.isFinite(oppSwing) && oppSwing >= 1.5) {
      const oppHi = oppMin + 0.70 * oppSwing;
      const ovAtGate = oppositeVgs[gateIdx];
      // During active commutation around gateIdx, opposite gate should NOT be simultaneously latched high (shoot-through / wrong mapping)
      let overlapHighCount = 0;
      const chk0 = Math.max(w0, thrStartIdx);
      const chk1 = Math.min(w1, thrEndIdx);
      for (let j = chk0; j <= chk1; j++) {
        if (Number.isFinite(oppositeVgs[j]) && oppositeVgs[j] >= oppHi) {
          overlapHighCount++;
        }
      }
      const totalChk = Math.max(1, chk1 - chk0 + 1);
      oppositeGateConfirmed = !(
        Number.isFinite(ovAtGate) &&
        ovAtGate >= oppHi &&
        overlapHighCount >= Math.max(2, totalChk * 0.35)
      );
      if (!oppositeGateConfirmed) {
        qualityNotes.push('对管门极在本管换流期间同时处于高电平，请核查上下管通道映射或死区。');
      }
    } else if (Number.isFinite(oppMax)) {
      // Opposite gate stayed low (e.g. clamped or diode freewheeling) — compatible with normal switching
      oppositeGateConfirmed = oppMax < 6.0;
    }
  }

  // 4) Main power pulse & peak excess power evaluation (covers delayed Vds commutation, negative Coss/overlap & merged freewheel)
  const searchPeak0 = Math.max(w0, Math.min(thrStartIdx, gateIdx, v90Idx) - 4);
  const searchPeak1 = Math.min(w1, Math.max(thrEndIdx, gateIdx, v90Idx) + 4);
  let peakIdx = Math.max(w0, Math.min(w1, Math.round(0.5 * (thrStartIdx + thrEndIdx))));
  let pPeakW = 0;
  let pPeakAbsW = 0;
  let peakAbsIdx = peakIdx;
  let pFreewheelPeakW = 0;
  for (let j = searchPeak0; j <= searchPeak1; j++) {
    if (!Number.isFinite(vds[j]) || !Number.isFinite(ids[j])) continue;
    const pj = vds[j] * ids[j];
    const exc = Math.max(pj - pBaseLeftW, pj - pBaseRightW, pj);
    if (exc > pPeakW) {
      pPeakW = exc;
      peakIdx = j;
    }
    const excAbs = Math.max(Math.abs(pj - pBaseLeftW), Math.abs(pj - pBaseRightW), Math.abs(pj));
    if (excAbs > pPeakAbsW) {
      pPeakAbsW = excAbs;
      peakAbsIdx = j;
    }
    if (
      Number.isFinite(vgs[j]) &&
      vgs[j] < vgsMidV * 0.7 &&
      vds[j] < -0.15 &&
      ids[j] < -0.05 &&
      pj > pFreewheelPeakW
    ) {
      pFreewheelPeakW = pj;
    }
  }
  const effectivePeakW = Math.max(pPeakW, pPeakAbsW);
  if (pPeakW < 0.25 && pPeakAbsW > pPeakW) {
    peakIdx = peakAbsIdx;
  }

  const pNominalScaleW = vBusSteadyV * Math.max(0.1, Math.abs(iLoadLocalA));
  const pPeakMinW = Math.max(0.5, 0.02 * pNominalScaleW);
  const weakPulseUncertain = !isZvsSoft && pPeakW < pPeakMinW;

  let eStart = thrStartIdx;
  let eEnd = thrEndIdx;
  let tStart = thrTStart;
  let tEnd = thrTEnd;
  let tailResidualAbsFrac = 0;
  let powerTailUncertain = false;

  const hasMergedFreewheelOrVds =
    mergeFreewheel &&
    ((type === 'turn_off' && (hasRealVdsRise || hasOutgoingFreewheel)) ||
      (type === 'turn_on' && (hasIncomingFreewheel || hasPreGateVdsFall)));
  const runPowerTail =
    windowMode === 'power_tail' &&
    w1 > w0 + 1 &&
    ((!isZvsSoft && !weakPulseUncertain) ||
      (hasMergedFreewheelOrVds &&
        effectivePeakW >= Math.max(0.25, 0.35 * Math.max(Math.abs(pBaseLeftW), Math.abs(pBaseRightW)))));

  // 5) Power main-pulse + absolute tail-energy convergence windowing (`power_tail` mode)
  if (runPowerTail) {
    const pThreshBase = isZvsSoft
      ? Math.max(0.03 * effectivePeakW, 0.12)
      : Math.max(0.03 * pPeakW, 0.005 * pNominalScaleW, 0.15);

    // Separate left/right thresholds when dead-time freewheeling coexists with a tall reverse-recovery or Vds-fall spike,
    // so a 500W Qrr spike NEVER raises the threshold above a 15W negative-Vds dead-time freewheel plateau or low-amplitude tail.
    let pThreshLeft = pThreshBase;
    let pThreshRight = pThreshBase;
    if (mergeFreewheel && isZvsSoft) {
      const fwRefW = Math.max(pFreewheelPeakW, Math.abs(pBaseLeftW), Math.abs(pBaseRightW), 1.0);
      if (type === 'turn_off') {
        if (hasOutgoingFreewheel) {
          pThreshLeft = Math.min(pThreshBase, Math.max(0.08 * fwRefW, 0.12 * Math.abs(pBaseLeftW), 0.15));
        }
        if (hasRealVdsRise) {
          pThreshRight = Math.min(pThreshBase, Math.max(0.015 * effectivePeakW, 0.006 * pNominalScaleW, 0.12));
        }
      } else {
        if (hasPreGateVdsFall || hasIncomingFreewheel) {
          pThreshLeft = Math.min(pThreshBase, Math.max(0.02 * effectivePeakW, 0.006 * pNominalScaleW, 0.12));
        }
        if (hasIncomingFreewheel) {
          pThreshRight = Math.min(pThreshBase, Math.max(0.08 * fwRefW, 0.12 * Math.abs(pBaseRightW), 0.15));
        }
      }
    }
    const deadbandLeft = 0.5 * pThreshLeft;
    const deadbandRight = 0.5 * pThreshRight;

    // Physical-state non-termination locks: never stop a switching window mid-Vds-transition or mid-dead-time-freewheel
    const isVdsMidTransition = (idx: number): boolean => {
      const vd = vds[idx];
      return Number.isFinite(vd) && vd > Math.max(0.10 * vBusSteadyV, 0.4) && vd < 0.82 * vBusSteadyV;
    };
    const isNegativeFreewheelPoint = (idx: number): boolean => {
      const vg = vgs[idx];
      const vd = vds[idx];
      const idVal = ids[idx];
      return (
        Number.isFinite(vg) &&
        Number.isFinite(vd) &&
        Number.isFinite(idVal) &&
        vg < vgsMidV * 0.7 &&
        ((vd < -0.15 && idVal < -0.05) || (vd < 0.25 * vBusSteadyV && idVal < -0.15))
      );
    };

    // When legacy mergeFreewheel=false, stop before third-quadrant freewheeling;
    // under default mergeFreewheel=true, let power_tail seamlessly include the entire dead-time freewheel plateau!
    let effW0 = w0;
    let effW1 = w1;
    if (!mergeFreewheel) {
      if (type === 'turn_off') {
        for (let j = Math.max(peakIdx + 1, v90Idx); j <= w1; j++) {
          if (Number.isFinite(vds[j]) && Number.isFinite(ids[j]) && vds[j] < -0.15 && ids[j] < -0.15) {
            effW1 = Math.max(peakIdx, j - 1);
            break;
          }
        }
      } else {
        for (let j = peakIdx - 1; j >= w0; j--) {
          if (
            Number.isFinite(vgs[j]) &&
            Number.isFinite(vds[j]) &&
            Number.isFinite(ids[j]) &&
            vgs[j] < vgsMidV * 0.6 &&
            vds[j] < -0.15 &&
            ids[j] < -0.15
          ) {
            effW0 = Math.min(peakIdx, j + 1);
            break;
          }
        }
      }
    }

    const spanLen = effW1 - effW0 + 1;
    const excLeftArr = new Float64Array(spanLen);
    const excRightArr = new Float64Array(spanLen);
    const absDeadLeft = new Float64Array(spanLen);
    const absDeadRight = new Float64Array(spanLen);
    for (let j = effW0; j <= effW1; j++) {
      const k = j - effW0;
      const pj = Number.isFinite(vds[j]) && Number.isFinite(ids[j]) ? vds[j] * ids[j] : 0;
      const eL = pj - pBaseLeftW;
      const eR = pj - pBaseRightW;
      excLeftArr[k] = eL;
      excRightArr[k] = eR;
      absDeadLeft[k] = Math.max(0, Math.abs(eL) - deadbandLeft);
      absDeadRight[k] = Math.max(0, Math.abs(eR) - deadbandRight);
    }

    // Prefix sums of absolute deadbanded excess energy (Joules) for O(1) horizon queries
    const prefAbsL = new Float64Array(spanLen);
    const prefAbsR = new Float64Array(spanLen);
    for (let k = 1; k < spanLen; k++) {
      const dt = Math.max(0, time[effW0 + k] - time[effW0 + k - 1]);
      prefAbsL[k] = prefAbsL[k - 1] + 0.5 * (absDeadLeft[k - 1] + absDeadLeft[k]) * dt;
      prefAbsR[k] = prefAbsR[k - 1] + 0.5 * (absDeadRight[k - 1] + absDeadRight[k]) * dt;
    }

    const isLowSideOrFreewheel = isZvsSoft || hasOutgoingFreewheel || hasIncomingFreewheel;
    const thrCoreSigned = integrateSignedPowerExact(time, vds, ids, thrTStart, thrTEnd).energySignedJ;
    const thrCoreDur = Math.max(15e-9, thrTEnd - thrTStart);
    const ePulseRefJ = Math.max(
      1e-12,
      Math.abs(thrCoreSigned),
      (isLowSideOrFreewheel ? effectivePeakW : pPeakW) * thrCoreDur * 0.25
    );
    const tailHorizonSec = Math.max(isLowSideOrFreewheel ? 250e-9 : 200e-9, 5 * thrCoreDur);
    const rightSettleHoldSec =
      mergeFreewheel && isZvsSoft && type === 'turn_off' && hasRealVdsRise
        ? Math.max(minSettleHoldSec, 15e-9)
        : minSettleHoldSec;

    const peakLocal = Math.max(0, Math.min(spanLen - 1, peakIdx - effW0));

    // Anchor left walk so a tall Qrr/ringing spike can never stop short of a flat dead-time freewheel plateau
    // or cut inside a Vds falling edge.
    let leftWalkStart = peakLocal;
    if (mergeFreewheel) {
      if (type === 'turn_off' && (hasOutgoingFreewheel || isZvsSoft)) {
        leftWalkStart = Math.max(0, Math.min(peakLocal, thrStartIdx - effW0, gateIdx - effW0));
      } else if (type === 'turn_on' && (hasPreGateVdsFall || hasIncomingFreewheel)) {
        leftWalkStart = Math.max(
          0,
          Math.min(peakLocal, thrStartIdx - effW0, hasPreGateVdsFall ? v90Idx - effW0 : peakLocal)
        );
      }
    }

    const isLeftSampleForbidden = (globalIdx: number): boolean => {
      if (!mergeFreewheel || !isLowSideOrFreewheel) return false;
      if (type === 'turn_off' && (hasOutgoingFreewheel || isZvsSoft)) {
        if (isNegativeFreewheelPoint(globalIdx) || isVdsMidTransition(globalIdx)) return true;
      }
      if (type === 'turn_on' && hasPreGateVdsFall) {
        const vd = vds[globalIdx];
        if (Number.isFinite(vd) && vd < 0.85 * vBusSteadyV) return true;
      }
      return false;
    };

    // Left boundary: walk left from leftWalkStart until |excL| <= pThreshLeft holds for minSettleHoldSec
    // (or across an adaptive coarse quiet step), physical state is settled, AND remaining left horizon absolute energy <= tailAbsEnergyFrac.
    let ptStartIdx = Math.max(effW0, Math.min(peakIdx, thrStartIdx));
    let ptTStart = thrTStart;
    let foundLeft = false;
    for (let k = leftWalkStart; k >= 0; k--) {
      if (isLeftSampleForbidden(effW0 + k)) continue;
      if (Math.abs(excLeftArr[k]) > pThreshLeft) continue;
      // Check quiet hold walking further left from k
      const tAtK = time[effW0 + k];
      let quietHoldOk = k === 0;
      if (!quietHoldOk) {
        const dtPrev = tAtK - time[effW0 + k - 1];
        if (dtPrev >= minSettleHoldSec && Math.abs(excLeftArr[k - 1]) <= pThreshLeft && !isLeftSampleForbidden(effW0 + k - 1)) {
          quietHoldOk = true;
        } else {
          let m = k - 1;
          while (m >= 0 && Math.abs(excLeftArr[m]) <= pThreshLeft && !isLeftSampleForbidden(effW0 + m)) {
            if (tAtK - time[effW0 + m] >= minSettleHoldSec || m === 0) {
              quietHoldOk = true;
              break;
            }
            m--;
          }
        }
      }
      if (!quietHoldOk) continue;

      const tHorizL = Math.max(time[effW0], tAtK - tailHorizonSec);
      const hIdxL = Math.max(0, findIndexAtOrAfterTime(time, tHorizL, effW0, effW0 + k) - effW0);
      const remLeftAbsJ = Math.max(0, prefAbsL[k] - prefAbsL[hIdxL]);
      if (remLeftAbsJ / ePulseRefJ <= tailAbsEnergyFrac || k === 0) {
        ptStartIdx = effW0 + k;
        if (k < leftWalkStart && Math.abs(excLeftArr[k + 1]) > pThreshLeft) {
          const y0 = Math.abs(excLeftArr[k]);
          const y1 = Math.abs(excLeftArr[k + 1]);
          const frac = Math.abs(y1 - y0) > 1e-12 ? Math.max(0, Math.min(1, (pThreshLeft - y0) / (y1 - y0))) : 0;
          ptTStart = time[effW0 + k] + frac * (time[effW0 + k + 1] - time[effW0 + k]);
        } else {
          ptTStart = time[ptStartIdx];
        }
        foundLeft = true;
        break;
      }
    }
    if (!foundLeft) {
      ptStartIdx = effW0;
      ptTStart = time[effW0];
    }

    // Right boundary: must pass main Vds commutation / channel takeover first
    let minRightLocal = peakLocal;
    if (type === 'turn_off') {
      minRightLocal = Math.max(peakLocal, Math.min(spanLen - 1, v90Idx - effW0));
    } else if (isZvsSoft) {
      minRightLocal = Math.max(
        peakLocal,
        Math.min(spanLen - 1, Math.max(gateIdx, hasIncomingFreewheel ? thrEndIdx : gateIdx) - effW0)
      );
    } else {
      let v25Local = peakLocal;
      while (v25Local < spanLen - 1 && (!Number.isFinite(vds[effW0 + v25Local]) || vds[effW0 + v25Local] > 0.25 * vBusSteadyV)) {
        v25Local++;
      }
      minRightLocal = Math.max(peakLocal, v25Local);
    }

    const isRightSampleForbidden = (globalIdx: number): boolean => {
      if (!mergeFreewheel || !isLowSideOrFreewheel) return false;
      if (type === 'turn_off' && hasRealVdsRise) {
        const vd = vds[globalIdx];
        if ((Number.isFinite(vd) && vd < 0.78 * vBusSteadyV) || isNegativeFreewheelPoint(globalIdx)) {
          return true;
        }
      }
      if (type === 'turn_on' && isZvsSoft && hasIncomingFreewheel) {
        if (isNegativeFreewheelPoint(globalIdx) || isVdsMidTransition(globalIdx)) return true;
        const vg = vgs[globalIdx];
        if (Number.isFinite(vg) && vg < vgsMidV) return true;
      }
      return false;
    };

    let ptEndIdx = Math.min(effW1, Math.max(ptStartIdx + 1, thrEndIdx));
    let ptTEnd = thrTEnd;
    let foundRight = false;
    for (let k = minRightLocal; k < spanLen; k++) {
      if (isRightSampleForbidden(effW0 + k)) continue;
      if (Math.abs(excRightArr[k]) > pThreshRight) continue;
      const tAtK = time[effW0 + k];
      let quietHoldOk = k === spanLen - 1;
      if (!quietHoldOk) {
        const dtNext = time[effW0 + k + 1] - tAtK;
        if (dtNext >= rightSettleHoldSec && Math.abs(excRightArr[k + 1]) <= pThreshRight && !isRightSampleForbidden(effW0 + k + 1)) {
          quietHoldOk = true;
        } else {
          let m = k + 1;
          while (m < spanLen && Math.abs(excRightArr[m]) <= pThreshRight && !isRightSampleForbidden(effW0 + m)) {
            if (time[effW0 + m] - tAtK >= rightSettleHoldSec || m === spanLen - 1) {
              quietHoldOk = true;
              break;
            }
            m++;
          }
        }
      }
      if (!quietHoldOk) continue;

      const tHorizR = Math.min(time[effW1], tAtK + tailHorizonSec);
      const hIdxR = Math.min(spanLen - 1, findIndexAtOrBeforeTime(time, tHorizR, effW0 + k, effW1) - effW0);
      const remRightAbsJ = Math.max(0, prefAbsR[hIdxR] - prefAbsR[k]);
      const remFrac = remRightAbsJ / ePulseRefJ;
      if (remFrac <= tailAbsEnergyFrac || k === spanLen - 1) {
        ptEndIdx = effW0 + k;
        tailResidualAbsFrac = remFrac;
        if (k > minRightLocal && Math.abs(excRightArr[k - 1]) > pThreshRight) {
          const y0 = Math.abs(excRightArr[k - 1]);
          const y1 = Math.abs(excRightArr[k]);
          const frac = Math.abs(y1 - y0) > 1e-12 ? Math.max(0, Math.min(1, (pThreshRight - y0) / (y1 - y0))) : 1;
          ptTEnd = time[effW0 + k - 1] + frac * (time[effW0 + k] - time[effW0 + k - 1]);
        } else {
          ptTEnd = time[ptEndIdx];
        }
        foundRight = true;
        break;
      }
    }

    if (!foundRight) {
      ptEndIdx = effW1;
      ptTEnd = time[effW1];
      const remLast = Math.abs(excRightArr[spanLen - 1]) / Math.max(1e-9, effectivePeakW);
      tailResidualAbsFrac = Math.min(1, remLast);
      if (effW1 === w1 && Math.abs(excRightArr[spanLen - 1]) > pThreshRight * 1.5) {
        truncated = true;
        qualityNotes.push('尾部功率在相邻事件约束边界前尚未收敛回稳，积分窗口可能受相邻脉冲截断。');
      }
    } else if (tailResidualAbsFrac > tailAbsEnergyFrac * 1.8) {
      powerTailUncertain = true;
      qualityNotes.push(`尾部剩余绝对能量占比 ${(tailResidualAbsFrac * 100).toFixed(1)}% 偏高，建议检查振铃阻尼或窗口范围。`);
    }

    if (ptTEnd > ptTStart) {
      eStart = Math.max(w0, Math.min(w1, ptStartIdx));
      eEnd = Math.max(eStart + 1, Math.min(w1, ptEndIdx));
      tStart = ptTStart;
      tEnd = ptTEnd;
    }
  }

  // 6) Sampling quality audit strictly inside [eStart, eEnd]
  let hasNaN = false;
  let hasGap = false;
  let maxLocalDtSec = 0;
  for (let j = eStart; j <= eEnd; j++) {
    if (!Number.isFinite(vgs[j]) || !Number.isFinite(vds[j]) || !Number.isFinite(ids[j])) {
      hasNaN = true;
    }
    if (j > eStart) {
      const dt = time[j] - time[j - 1];
      if (dt > maxLocalDtSec) maxLocalDtSec = dt;
      if (!isAdaptiveTimebase && Number.isFinite(gapThresholdSec) && dt > gapThresholdSec) {
        hasGap = true;
      }
    }
  }

  // 7) Exact signed + positive/negative power area integration on original timestamps
  const breakdown = integratePowerAreaBreakdownExact(time, vds, ids, tStart, tEnd);
  const energySignedJ = breakdown.energySignedJ;
  const energyPositiveJ = breakdown.energyPositiveJ;
  const energyNegativeJ = breakdown.energyNegativeJ;
  if (breakdown.hasNaN || !Number.isFinite(energySignedJ)) {
    hasNaN = true;
  }

  // 8) Endpoint Vds, optional ΔEoss thermal correction, and optional co-window P_loss(t) direct integral
  const vdsStartV = sampleAlignedSeriesLinear(time, vds, tStart);
  const vdsEndV = sampleAlignedSeriesLinear(time, vds, tEnd);
  let deltaEossJ: number | null = null;
  let energyThermalJ: number | null = null;
  if (p.evalDeltaEossUj && Number.isFinite(vdsStartV) && Number.isFinite(vdsEndV)) {
    const dUj = p.evalDeltaEossUj(Math.max(0, vdsStartV), Math.max(0, vdsEndV));
    if (dUj !== null && Number.isFinite(dUj)) {
      deltaEossJ = dUj * 1e-6;
      energyThermalJ = energySignedJ - deltaEossJ;
    }
  }

  let energyModelPlossJ: number | null = null;
  if (pLossDirectW && pLossDirectW.length === len) {
    const plInteg = integrateScalarSeriesExact(time, pLossDirectW, tStart, tEnd);
    if (!plInteg.hasNaN && Number.isFinite(plInteg.integral)) {
      energyModelPlossJ = plInteg.integral;
    }
  }

  const sampleCount = Math.max(0, eEnd - eStart + 1);
  const durSec = Math.max(0, tEnd - tStart);
  const phaseSpanSec = Math.max(1e-12, time[w1] - time[w0]);
  const isNarrowPulse =
    !isZvsSoft &&
    phaseSpanSec < 300e-9 &&
    durSec >= 0.80 * phaseSpanSec &&
    (eStart <= w0 + 1 || eEnd >= w1 - 1);
  const isUncertain =
    weakPulseUncertain || powerTailUncertain || oppositeGateConfirmed === false;
  const isCoarseEdge =
    !isZvsSoft &&
    (sampleCount < 4 || (durSec > 1e-12 && maxLocalDtSec > maxLocalDtRatio * durSec));

  const commutationState: SwitchingCommutationState = isZvsSoft
    ? 'soft_zvs'
    : isNarrowPulse
      ? 'narrow_pulse'
      : isUncertain
        ? 'uncertain'
        : 'hard';

  let quality: SwitchingEventQuality = 'ok';
  if (hasNaN) {
    quality = 'nan';
    qualityNotes.push('事件积分窗口内存在缺失值 (NaN/Inf)。');
  } else if (hasGap) {
    quality = 'gap';
    qualityNotes.push(
      `实测波形事件窗内存在采样缺口 (max Δt=${(maxLocalDtSec * 1e9).toFixed(1)} ns > ${(gapThresholdSec * 1e9).toFixed(1)} ns)。`
    );
  } else if (truncated) {
    quality = 'truncated';
  } else if (isCoarseEdge) {
    quality = 'coarse_edge';
    qualityNotes.push(
      `${isAdaptiveTimebase ? 'LTspice 自适应步长' : '采样'}在该开关边沿偏粗（${sampleCount} 点，最大步长 ${(maxLocalDtSec * 1e9).toFixed(1)} ns），积分能量精度受限。`
    );
  } else if (energySignedJ < -1e-9 && !isZvsSoft) {
    quality = 'negative_net';
    qualityNotes.push(
      `带符号开关能量为负 (${(energySignedJ * 1e6).toFixed(3)} µJ)，请核查探头 Deskew 或 Ids 极性。`
    );
  } else if (isNarrowPulse) {
    quality = 'narrow_pulse';
    qualityNotes.push(
      `窄脉冲工况（可用相位跨度 ${(phaseSpanSec * 1e9).toFixed(0)} ns），事件窗口贴近相邻开关边沿。`
    );
  } else if (isUncertain) {
    quality = 'uncertain';
    if (weakPulseUncertain) {
      qualityNotes.push(`主功率脉冲幅值偏弱 (${pPeakW.toFixed(1)} W)，判窗置信度较低，建议人工复核。`);
    }
  } else if (isZvsSoft) {
    quality = 'soft_zvs';
    qualityNotes.push(
      mergeFreewheel
        ? '识别为软开关 / ZVS 或同步整流换流事件（已联合 Vds 边沿将关联死区续流合并至开关窗）。'
        : '识别为软开关 / ZVS 或反向电流换流事件，已收窄至门极切换窗避免吞并续流损耗。'
    );
  }

  const tPowerCentroid = computePowerCentroidTime(time, vds, ids, tStart, tEnd);

  return {
    id,
    cycleIndex,
    type,
    windowModeUsed: windowMode,
    commutationState,
    isZvsSoft,
    tGateCross,
    gateIdx,
    tStart,
    tEnd,
    startIdx: eStart,
    endIdx: eEnd,
    tPowerCentroid,
    energySignedJ,
    energyPositiveJ,
    energyNegativeJ,
    vdsStartV: Number.isFinite(vdsStartV) ? vdsStartV : 0,
    vdsEndV: Number.isFinite(vdsEndV) ? vdsEndV : 0,
    deltaEossJ,
    energyThermalJ,
    energyModelPlossJ,
    pBaseLeftW,
    pBaseRightW,
    pPeakW,
    tailResidualAbsFrac,
    oppositeGateConfirmed,
    vBusLocalV: vBusSteadyV,
    iLoadLocalA,
    vdsOnFloorV,
    v90Idx,
    sampleCount,
    maxLocalDtSec,
    quality,
    qualityNotes,
  };
}
