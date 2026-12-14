/**
 * WAVE-Test Tab 2 MOSFET Waveform Loss Batch Engine
 *
 * Batch-processes complete PWM cycles inside the selected time gate using
 * `switchingEventCore.ts` to produce:
 * - Per-event Turn-On / Turn-Off exact integration windows [tStart, tEnd],
 *   signed energies, power centroids, and sampling quality flags
 * - Exact energy-conserving partition into 5 physical buckets:
 *   conduction (cond), turn-on (turn_on), turn-off (turn_off),
 *   body-diode freewheeling (freewheel), and unclassified (unclassified)
 * - Display-only min/max envelope helper decoupled from raw-sample integration
 */

import type { WaveformChannel } from '../types/models';
import {
  alignSwitchingChannels,
  detectPassiveVdsTransitions,
  detectVgsHysteresisEdges,
  estimateOffStateVbus,
  evaluatePassiveDiodeReverseRecoveryEvent,
  evaluateSwitchingEvent,
  findIndexAtOrAfterTime,
  findIndexAtOrBeforeTime,
  integratePowerAreaBreakdownExact,
  integrateScalarSeriesExact,
  integrateSignedPowerExact,
  sampleAlignedSeriesLinear,
  type SwitchingEventParams,
  type SwitchingEventQuality,
  type SwitchingEventResult,
  type SwitchingWindowMode,
} from './switchingEventCore';

export type LossIntervalKind = 'cond' | 'turn_on' | 'turn_off' | 'freewheel' | 'unclassified';

export interface MosWaveformLossOptions {
  idsDeskewNs?: number;
  vBusOverrideV?: number;
  tStart?: number;
  tEnd?: number;
  /** Optional complementary gate channel for commutation verification. */
  oppositeVgsCh?: WaveformChannel | null;
  /** Optional direct model power channel P_loss(t) (W) for co-window thermal integration. */
  pLossDirectCh?: WaveformChannel | null;
  /** Enable automatic Ids zero-current offset removal using known off-state segments. */
  autoZeroIds?: boolean;
  /** Optional explicit Ids zero offset to subtract (A). */
  idsZeroOffsetA?: number;
  /** Optional custom event boundary / quality thresholds for Loss page batching. */
  eventParams?: SwitchingEventParams;
  /** Minimum negative current magnitude (A) to classify off-state body-diode freewheeling (default 0.15 A). */
  freewheelCurrentThreshA?: number;
  /** Maximum Vds fraction of Vbus during off-state freewheeling (default 0.25). */
  freewheelVdsMaxFrac?: number;
  /** MOSFET polarity mode: 'auto' (default) inspects channel metadata / negative Vgs+Vds signature; 'pmos' normalizes negative Vgs/Vds/Ids for analysis while keeping raw display arrays. */
  polarity?: 'auto' | 'nmos' | 'pmos';
}

export interface MosWaveformLossInterval {
  kind: LossIntervalKind;
  cycleIndex: number;
  tStart: number;
  tEnd: number;
  energySignedJ: number;
  eventId?: number;
}

export interface MosWaveformLossResult {
  valid: boolean;
  warnings: string[];
  /** Raw un-decimated aligned time axis (s). */
  time: Float64Array;
  vgs: Float32Array;
  vds: Float32Array;
  ids: Float32Array;
  /** Optional aligned direct P_loss(t) waveform (W) when provided. */
  pLossDirectW?: Float32Array;
  windowModeUsed: SwitchingWindowMode;
  appliedIdsZeroOffsetA: number;
  isAdaptiveTimebase: boolean;
  gapThresholdSec: number;
  vBusSteadyV: number;
  vgsHighV: number;
  vgsLowV: number;
  analysisStartT: number;
  analysisEndT: number;
  analysisDurationSec: number;
  completeCycleCount: number;
  detectedFswHz: number | null;
  /** True when MOSFET gate stays continuously OFF (no PWM) and conducts purely via body diode freewheeling. */
  isPassiveBodyDiode?: boolean;
  /** True when MOSFET gate stays continuously ON (100% static conduction, no switching edges). */
  isContinuousStaticOn?: boolean;
  /** Detected or explicitly selected MOSFET channel polarity ('nmos' or 'pmos'). */
  detectedPolarity?: 'nmos' | 'pmos';
  events: SwitchingEventResult[];
  intervals: MosWaveformLossInterval[];
  eTotalSignedJ: number;
  sumBucketsJ: number;
  conservationResidualJ: number;
  eCondJ: number;
  eTurnOnJ: number;
  eTurnOffJ: number;
  eFreewheelJ: number;
  eUnclassifiedJ: number;
  /** Accumulated ΔEoss across turn-on/turn-off windows (J) when shared Coss(V) evaluator is supplied. */
  eDeltaEossTurnOnJ: number | null;
  eDeltaEossTurnOffJ: number | null;
  eTurnOnThermalJ: number | null;
  eTurnOffThermalJ: number | null;
  /** Direct integral of trusted P_loss(t) over [analysisStartT, analysisEndT] when provided. */
  eModelPlossTotalJ: number | null;
  pModelPlossTotalW: number | null;
  pTotalW: number;
  pCondW: number;
  pTurnOnW: number;
  pTurnOffW: number;
  pSwTotalW: number;
  pFreewheelW: number;
  pUnclassifiedW: number;
  qualityCounts: Record<SwitchingEventQuality, number>;
}

export interface DisplayEnvelopePoint {
  t: number;
  v: number;
}

/**
 * Display-only min/max bucket decimation for plotting long waveforms in overview mode.
 * Never used for energy integration (which always runs on the full raw aligned arrays).
 */
export function buildMinMaxDisplayEnvelope(
  time: ArrayLike<number>,
  values: ArrayLike<number>,
  tView0: number,
  tView1: number,
  pixelBuckets: number
): DisplayEnvelopePoint[] {
  const n = Math.min(time.length, values.length);
  if (n === 0 || tView1 <= tView0) return [];
  const i0 = Math.max(0, findIndexAtOrAfterTime(time, tView0, 0, n - 1) - 1);
  const i1 = Math.min(n - 1, findIndexAtOrBeforeTime(time, tView1, 0, n - 1) + 1);
  const count = i1 - i0 + 1;
  const maxBuckets = Math.max(32, Math.floor(pixelBuckets));

  if (count <= maxBuckets * 2) {
    const out: DisplayEnvelopePoint[] = [];
    for (let i = i0; i <= i1; i++) {
      if (Number.isFinite(time[i]) && Number.isFinite(values[i])) {
        out.push({ t: time[i], v: values[i] });
      }
    }
    return out;
  }

  const out: DisplayEnvelopePoint[] = [];
  const span = tView1 - tView0;
  let bIdx = -1;
  let minVal = Infinity;
  let maxVal = -Infinity;
  let minT = 0;
  let maxT = 0;

  const flushBucket = () => {
    if (minVal === Infinity || maxVal === -Infinity) return;
    if (minT <= maxT) {
      out.push({ t: minT, v: minVal });
      if (maxT !== minT || maxVal !== minVal) out.push({ t: maxT, v: maxVal });
    } else {
      out.push({ t: maxT, v: maxVal });
      out.push({ t: minT, v: minVal });
    }
    minVal = Infinity;
    maxVal = -Infinity;
  };

  for (let i = i0; i <= i1; i++) {
    const ti = time[i];
    const vi = values[i];
    if (!Number.isFinite(ti) || !Number.isFinite(vi)) continue;
    const b = Math.max(0, Math.min(maxBuckets - 1, Math.floor(((ti - tView0) / span) * maxBuckets)));
    if (b !== bIdx) {
      flushBucket();
      bIdx = b;
    }
    if (vi < minVal) {
      minVal = vi;
      minT = ti;
    }
    if (vi > maxVal) {
      maxVal = vi;
      maxT = ti;
    }
  }
  flushBucket();
  return out;
}

interface RawGateEdge {
  type: 'turn_on' | 'turn_off';
  gateIdx: number;
}

function classifyNonSwitchingSample(
  vgsVal: number,
  vdsVal: number,
  idsVal: number,
  vgsLoThreshV: number,
  vBusSteadyV: number,
  freewheelCurrentThreshA: number,
  freewheelVdsMaxFrac: number
): 'cond' | 'freewheel' | 'unclassified' {
  if (!Number.isFinite(vgsVal) || !Number.isFinite(vdsVal) || !Number.isFinite(idsVal)) {
    return 'unclassified';
  }
  if (vgsVal >= vgsLoThreshV && vdsVal < 0.35 * vBusSteadyV) {
    return 'cond';
  }
  if (
    vgsVal < vgsLoThreshV &&
    ((vdsVal < -0.15 && (idsVal < -0.05 || vdsVal * idsVal > 0.15)) ||
      (idsVal < -freewheelCurrentThreshA && vdsVal < freewheelVdsMaxFrac * vBusSteadyV))
  ) {
    return 'freewheel';
  }
  return 'unclassified';
}

function partitionNonSwitchingGap(
  time: Float64Array,
  vgs: Float32Array,
  vds: Float32Array,
  ids: Float32Array,
  tA: number,
  tB: number,
  cycleIndex: number,
  vgsLoThreshV: number,
  vBusSteadyV: number,
  isAdaptiveTimebase: boolean,
  gapThresholdSec: number,
  freewheelCurrentThreshA: number,
  freewheelVdsMaxFrac: number
): MosWaveformLossInterval[] {
  if (!Number.isFinite(tA) || !Number.isFinite(tB) || tB <= tA + 1e-15) return [];
  const n = time.length;
  const iFirst = findIndexAtOrAfterTime(time, tA, 0, n - 1);
  const iLast = findIndexAtOrBeforeTime(time, tB, 0, n - 1);

  // Build ordered knot timestamps inside [tA, tB]
  const knots: number[] = [tA];
  for (let i = iFirst; i <= iLast; i++) {
    if (time[i] > tA + 1e-15 && time[i] < tB - 1e-15) {
      knots.push(time[i]);
    }
  }
  knots.push(tB);

  // Classify each elementary sub-interval [knots[k-1], knots[k]] and merge contiguous same-kind runs
  const runs: Array<{ kind: 'cond' | 'freewheel' | 'unclassified'; t0: number; t1: number }> = [];
  for (let k = 1; k < knots.length; k++) {
    const segT0 = knots[k - 1];
    const segT1 = knots[k];
    const dt = segT1 - segT0;
    if (dt <= 0) continue;

    let kind: 'cond' | 'freewheel' | 'unclassified';
    if (!isAdaptiveTimebase && Number.isFinite(gapThresholdSec) && dt > gapThresholdSec) {
      kind = 'unclassified';
    } else {
      const midT = 0.5 * (segT0 + segT1);
      const midIdx = findIndexAtOrBeforeTime(time, midT, Math.max(0, iFirst - 1), Math.min(n - 1, iLast + 1));
      const nextIdx = Math.min(n - 1, midIdx + 1);
      const span = time[nextIdx] - time[midIdx];
      const f = span > 1e-18 ? Math.max(0, Math.min(1, (midT - time[midIdx]) / span)) : 0;
      const vgsMid = vgs[midIdx] + f * (vgs[nextIdx] - vgs[midIdx]);
      const vdsMid = vds[midIdx] + f * (vds[nextIdx] - vds[midIdx]);
      const idsMid = ids[midIdx] + f * (ids[nextIdx] - ids[midIdx]);
      kind = classifyNonSwitchingSample(
        vgsMid,
        vdsMid,
        idsMid,
        vgsLoThreshV,
        vBusSteadyV,
        freewheelCurrentThreshA,
        freewheelVdsMaxFrac
      );
    }

    const lastRun = runs[runs.length - 1];
    if (lastRun && lastRun.kind === kind) {
      lastRun.t1 = segT1;
    } else {
      runs.push({ kind, t0: segT0, t1: segT1 });
    }
  }

  return runs.map((r) => {
    const { energySignedJ, hasNaN } = integrateSignedPowerExact(time, vds, ids, r.t0, r.t1);
    return {
      kind: hasNaN || !Number.isFinite(energySignedJ) ? 'unclassified' : r.kind,
      cycleIndex,
      tStart: r.t0,
      tEnd: r.t1,
      energySignedJ: Number.isFinite(energySignedJ) ? energySignedJ : 0,
    };
  });
}

function negateFloat32(src: Float32Array): Float32Array {
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) {
    const val = src[i];
    out[i] = val === 0 ? 0 : -val;
  }
  return out;
}

function detectPmosPolarity(
  vgs: Float32Array,
  vds: Float32Array,
  vgsCh: WaveformChannel,
  vdsCh: WaveformChannel,
  idsCh: WaveformChannel,
  explicitPolarity?: 'auto' | 'nmos' | 'pmos',
): boolean {
  if (explicitPolarity === 'pmos') return true;
  if (explicitPolarity === 'nmos') return false;
  if (vgsCh.mosPolarity === 'P' || vdsCh.mosPolarity === 'P' || idsCh.mosPolarity === 'P') return true;
  if (vgsCh.mosPolarity === 'N' || vdsCh.mosPolarity === 'N' || idsCh.mosPolarity === 'N') return false;

  let vgsMin = Infinity;
  let vgsMax = -Infinity;
  let vdsMax = -Infinity;
  for (let i = 0; i < vgs.length; i++) {
    const g = vgs[i];
    if (Number.isFinite(g)) {
      if (g < vgsMin) vgsMin = g;
      if (g > vgsMax) vgsMax = g;
    }
    const d = vds[i];
    if (Number.isFinite(d) && d > vdsMax) {
      vdsMax = d;
    }
  }
  return Number.isFinite(vgsMin) && Number.isFinite(vgsMax) && vgsMax <= 1.0 && vgsMin <= -2.0 && vdsMax <= 1.5;
}

/**
 * Batch-analyzes MOSFET switching events and whole-cycle energy breakdown inside [tStart, tEnd].
 */
export function analyzeMosWaveformLoss(
  vgsCh: WaveformChannel,
  vdsCh: WaveformChannel,
  idsCh: WaveformChannel,
  opts: MosWaveformLossOptions = {}
): MosWaveformLossResult {
  const aligned = alignSwitchingChannels(vgsCh, vdsCh, idsCh, {
    idsDeskewNs: opts.idsDeskewNs,
    tStart: opts.tStart,
    tEnd: opts.tEnd,
    minPoints: 20,
    oppositeVgsCh: opts.oppositeVgsCh ?? null,
    pLossDirectCh: opts.pLossDirectCh ?? null,
    autoZeroIds: opts.autoZeroIds,
    idsZeroOffsetA: opts.idsZeroOffsetA,
  });
  const { time, vgs, vds, ids, oppositeVgs, pLossDirectW, appliedIdsZeroOffsetA, isAdaptiveTimebase, gapThresholdSec } = aligned;
  const warnings = [...aligned.warnings];
  const len = time.length;
  const windowModeUsed: SwitchingWindowMode = opts.eventParams?.legacyOneStepTail
    ? 'threshold'
    : (opts.eventParams?.windowMode ?? 'power_tail');

  const isPmos = detectPmosPolarity(vgs, vds, vgsCh, vdsCh, idsCh, opts.polarity);
  // Negate working arrays for PMOS so edge detection, Vbus estimation, and conduction classification operate
  // in positive magnitude convention while keeping instantaneous power (-Vds)*(-Ids) === Vds*Ids invariant.
  const workVgs = isPmos ? negateFloat32(vgs) : vgs;
  const workVds = isPmos ? negateFloat32(vds) : vds;
  const workIds = isPmos ? negateFloat32(ids) : ids;
  const workOppositeVgs =
    isPmos && oppositeVgs && opts.oppositeVgsCh?.mosPolarity === 'P'
      ? negateFloat32(oppositeVgs)
      : oppositeVgs;

  const gateEdges = detectVgsHysteresisEdges(workVgs, {
    vgsHystLowFrac: opts.eventParams?.vgsHystLowFrac,
    vgsHystHighFrac: opts.eventParams?.vgsHystHighFrac,
    allowFlatGate: true,
  });
  const { vgsLowV: workVgsLowV, vgsHighV: workVgsHighV, vgsMidV, vgsLoThreshV, risingEdges, fallingEdges } = gateEdges;
  const vgsSwingV = Math.max(0, workVgsHighV - workVgsLowV);
  const vgsHighV = isPmos ? -workVgsHighV : workVgsHighV;
  const vgsLowV = isPmos ? -workVgsLowV : workVgsLowV;

  const isFlatGate = Boolean(gateEdges.isFlatGate);
  const isGateAlwaysOff = Boolean(gateEdges.isGateAlwaysOff);
  let isPassiveBodyDiode = false;
  let isContinuousStaticOn = false;
  let flatVdsMaxAbs = 0;
  if (isFlatGate) {
    let vdsMin = Infinity;
    let vdsMax = -Infinity;
    let maxAbsIds = 0;
    for (let i = 0; i < len; i++) {
      if (Number.isFinite(workVds[i])) {
        if (workVds[i] < vdsMin) vdsMin = workVds[i];
        if (workVds[i] > vdsMax) vdsMax = workVds[i];
        const aV = Math.abs(workVds[i]);
        if (aV > flatVdsMaxAbs) flatVdsMaxAbs = aV;
      }
      if (Number.isFinite(workIds[i])) {
        const a = Math.abs(workIds[i]);
        if (a > maxAbsIds) maxAbsIds = a;
      }
    }
    const vdsSwing = Number.isFinite(vdsMin) && Number.isFinite(vdsMax) ? vdsMax - vdsMin : 0;
    if (maxAbsIds < 0.05 && vdsSwing < 1.0) {
      throw new Error(`Vgs 门极摆幅仅 ${vgsSwingV.toFixed(2)}V，未能识别到有效开关脉冲。`);
    }
    isPassiveBodyDiode = isGateAlwaysOff;
    isContinuousStaticOn = !isGateAlwaysOff;
  }

  // In 100% static-ON conduction there is no off-state Vbus blocking plateau; avoid throwing on low |Vds_on|.
  const vBusSteadyV = isContinuousStaticOn
    ? (opts.vBusOverrideV !== undefined && Number.isFinite(opts.vBusOverrideV) && opts.vBusOverrideV > 0
        ? opts.vBusOverrideV
        : Math.max(12, flatVdsMaxAbs * 10))
    : estimateOffStateVbus(workVds, opts.vBusOverrideV);

  const freewheelCurrentThreshA = opts.freewheelCurrentThreshA ?? 0.15;
  const freewheelVdsMaxFrac = opts.freewheelVdsMaxFrac ?? 0.25;

  // Build ordered edge sequence and identify complete rising-to-rising PWM cycles (R_k, F_k, R_{k+1})
  const allEdges: RawGateEdge[] = [
    ...risingEdges.map((gateIdx) => ({ type: 'turn_on' as const, gateIdx })),
    ...fallingEdges.map((gateIdx) => ({ type: 'turn_off' as const, gateIdx })),
  ].sort((a, b) => a.gateIdx - b.gateIdx);

  interface CompleteCycleSpec {
    cycleIndex: number;
    rIdx: number;
    fIdx: number;
    nextRIdx: number;
    prevFIdx: number;
  }

  const completeCycles: CompleteCycleSpec[] = [];
  for (let i = 0; i + 1 < risingEdges.length; i++) {
    const r0 = risingEdges[i];
    const r1 = risingEdges[i + 1];
    // Find first falling edge strictly inside (r0, r1)
    let fInside = -1;
    for (let j = 0; j < fallingEdges.length; j++) {
      if (fallingEdges[j] > r0 && fallingEdges[j] < r1) {
        fInside = fallingEdges[j];
        break;
      }
    }
    if (fInside > r0) {
      let prevF = -1;
      for (let j = fallingEdges.length - 1; j >= 0; j--) {
        if (fallingEdges[j] < r0) {
          prevF = fallingEdges[j];
          break;
        }
      }
      completeCycles.push({
        cycleIndex: completeCycles.length,
        rIdx: r0,
        fIdx: fInside,
        nextRIdx: r1,
        prevFIdx: prevF,
      });
    }
  }

  // Decide whole-cycle batch mode (>= 2 complete PWM cycles, or exact 1 complete cycle with no trailing pulse)
  const hasTrailingAfterLastComplete =
    completeCycles.length > 0 &&
    fallingEdges.some((f) => f > completeCycles[completeCycles.length - 1].nextRIdx);
  const useStrictWholeCycles =
    completeCycles.length >= 2 || (completeCycles.length === 1 && !hasTrailingAfterLastComplete);

  const midpointIdx = (idxA: number, idxB: number): number => {
    const tMid = 0.5 * (time[idxA] + time[idxB]);
    return Math.max(idxA, Math.min(idxB, findIndexAtOrAfterTime(time, tMid, idxA, idxB)));
  };

  // For OFF intervals [fallingEdge -> nextRisingEdge], split strictly inside the longest quiet Vbus blocking plateau
  // (Vds >= 0.72 * Vbus) so asymmetric dead-times or high duty cycles NEVER slice through dead-time freewheeling
  // or Vds commutation edges. Falls back to midpointIdx when no blocking plateau exists.
  const offStateSplitIdx = (idxA: number, idxB: number): number => {
    if (idxB <= idxA + 2) return midpointIdx(idxA, idxB);
    const vHighThresh = 0.72 * vBusSteadyV;
    let bestStart = -1;
    let bestEnd = -1;
    let bestDur = 0;
    let runStart = -1;
    for (let j = idxA; j <= idxB; j++) {
      const isBlocking = Number.isFinite(workVds[j]) && workVds[j] >= vHighThresh;
      if (isBlocking) {
        if (runStart < 0) runStart = j;
      } else if (runStart >= 0) {
        const dur = time[j - 1] - time[runStart];
        if (dur > bestDur) {
          bestDur = dur;
          bestStart = runStart;
          bestEnd = j - 1;
        }
        runStart = -1;
      }
    }
    if (runStart >= 0) {
      const dur = time[idxB] - time[runStart];
      if (dur > bestDur) {
        bestDur = dur;
        bestStart = runStart;
        bestEnd = idxB;
      }
    }
    if (bestStart >= 0 && bestEnd > bestStart && bestDur > 1e-11) {
      return midpointIdx(bestStart, bestEnd);
    }
    return midpointIdx(idxA, idxB);
  };

  const events: SwitchingEventResult[] = [];
  let analysisStartT = time[0];
  let analysisEndT = time[len - 1];
  let detectedFswHz: number | null = null;

  let effectiveCompleteCycleCount = completeCycles.length;
  if (useStrictWholeCycles) {
    const periods: number[] = [];
    for (const cyc of completeCycles) {
      const onSearchStart = cyc.prevFIdx >= 0 ? offStateSplitIdx(cyc.prevFIdx, cyc.rIdx) : 0;
      const onSearchEnd = midpointIdx(cyc.rIdx, cyc.fIdx);
      const onEv = evaluateSwitchingEvent({
        id: events.length,
        cycleIndex: cyc.cycleIndex,
        type: 'turn_on',
        time,
        vgs: workVgs,
        vds: workVds,
        ids: workIds,
        oppositeVgs: workOppositeVgs,
        pLossDirectW,
        gateIdx: cyc.rIdx,
        searchStartIdx: onSearchStart,
        searchEndIdx: onSearchEnd,
        vBusSteadyV,
        vgsMidV,
        isAdaptiveTimebase,
        gapThresholdSec,
        params: opts.eventParams,
      });
      events.push(onEv);

      const offSearchStart = onSearchEnd;
      const offSearchEnd = offStateSplitIdx(cyc.fIdx, cyc.nextRIdx);
      const offEv = evaluateSwitchingEvent({
        id: events.length,
        cycleIndex: cyc.cycleIndex,
        type: 'turn_off',
        time,
        vgs: workVgs,
        vds: workVds,
        ids: workIds,
        oppositeVgs: workOppositeVgs,
        pLossDirectW,
        gateIdx: cyc.fIdx,
        searchStartIdx: offSearchStart,
        searchEndIdx: offSearchEnd,
        vBusSteadyV,
        vgsMidV,
        iLoadHintA: onEv.iLoadLocalA,
        isAdaptiveTimebase,
        gapThresholdSec,
        params: opts.eventParams,
      });
      events.push(offEv);

      const pSec = time[cyc.nextRIdx] - time[cyc.rIdx];
      if (pSec > 1e-10) periods.push(pSec);
    }

    // Evaluate closing boundary rising edge R_N solely to determine exact cycle-end timestamp
    const lastCyc = completeCycles[completeCycles.length - 1];
    const nextFallAfterEnd = fallingEdges.find((f) => f > lastCyc.nextRIdx) ?? -1;
    const endSearchStart = offStateSplitIdx(lastCyc.fIdx, lastCyc.nextRIdx);
    const endSearchEnd = nextFallAfterEnd > lastCyc.nextRIdx ? midpointIdx(lastCyc.nextRIdx, nextFallAfterEnd) : len - 1;
    const closingAnchor = evaluateSwitchingEvent({
      id: -1,
      cycleIndex: completeCycles.length,
      type: 'turn_on',
      time,
      vgs: workVgs,
      vds: workVds,
      ids: workIds,
      oppositeVgs: workOppositeVgs,
      pLossDirectW,
      gateIdx: lastCyc.nextRIdx,
      searchStartIdx: endSearchStart,
      searchEndIdx: endSearchEnd,
      vBusSteadyV,
      vgsMidV,
      isAdaptiveTimebase,
      gapThresholdSec,
      params: opts.eventParams,
    });

    analysisStartT = events[0].tStart;
    analysisEndT = Math.min(
      time[len - 1],
      Math.max(events[events.length - 1].tEnd, closingAnchor.tStart)
    );

    if (periods.length > 0) {
      periods.sort((a, b) => a - b);
      const medP = periods[periods.length >> 1];
      if (medP > 1e-10) detectedFswHz = 1 / medP;
    }
  } else if (isPassiveBodyDiode) {
    // Passive body-diode freewheeling MOSFET (gate held continuously OFF, no PWM):
    // Synchronize whole-cycle window & reverse-recovery events to oppositeVgs (preferred) or Vds transitions.
    let syncAnchors: number[] = [];
    let syncSourceLabel = 'Vds 换流周期';
    if (workOppositeVgs && workOppositeVgs.length === len) {
      try {
        const oppEdges = detectVgsHysteresisEdges(workOppositeVgs, { allowFlatGate: true });
        if (!oppEdges.isFlatGate && oppEdges.risingEdges.length >= 1) {
          syncAnchors = oppEdges.risingEdges;
          syncSourceLabel = '互补门极 PWM 周期';
        }
      } catch {
        // fall back to Vds transitions
      }
    }
    const passiveVds = detectPassiveVdsTransitions(workVds, vBusSteadyV);
    if (syncAnchors.length === 0 && passiveVds.risingEdges.length >= 1) {
      syncAnchors = passiveVds.risingEdges;
    }

    // Refine each anchor to the nearest actual Vds rising transition so reverse-recovery window sits squarely on Vds rise
    const rrAnchors: number[] = [];
    if (passiveVds.risingEdges.length > 0) {
      if (syncAnchors.length > 0 && syncAnchors !== passiveVds.risingEdges) {
        for (const aIdx of syncAnchors) {
          let bestIdx = -1;
          let bestDt = Infinity;
          for (const vr of passiveVds.risingEdges) {
            const dt = Math.abs(time[vr] - time[aIdx]);
            if (dt < bestDt) {
              bestDt = dt;
              bestIdx = vr;
            }
          }
          // Match if Vds rise occurs within 20% of period (or 5us) of opposite gate rising edge
          const maxMatchDt = syncAnchors.length >= 2
            ? Math.max(2e-6, 0.25 * Math.abs(time[syncAnchors[1]] - time[syncAnchors[0]]))
            : 5e-6;
          rrAnchors.push(bestIdx >= 0 && bestDt <= maxMatchDt ? bestIdx : aIdx);
        }
      } else {
        rrAnchors.push(...passiveVds.risingEdges);
      }
    }

    const usePassiveWholeCycles = rrAnchors.length >= 2;
    if (usePassiveWholeCycles) {
      const periods: number[] = [];
      const cycleCount = rrAnchors.length - 1;
      for (let c = 0; c < cycleCount; c++) {
        const curIdx = rrAnchors[c];
        const nextIdx = rrAnchors[c + 1];
        const prevIdx = c > 0 ? rrAnchors[c - 1] : -1;
        const w0 = prevIdx >= 0 ? midpointIdx(prevIdx, curIdx) : 0;
        const w1 = midpointIdx(curIdx, nextIdx);
        const rrEv = evaluatePassiveDiodeReverseRecoveryEvent({
          id: events.length,
          cycleIndex: c,
          time,
          vds: workVds,
          ids: workIds,
          pLossDirectW,
          anchorIdx: curIdx,
          searchStartIdx: w0,
          searchEndIdx: w1,
          vBusSteadyV,
          isAdaptiveTimebase,
          gapThresholdSec,
          params: opts.eventParams,
        });
        events.push(rrEv);
        const pSec = time[nextIdx] - time[curIdx];
        if (pSec > 1e-10) periods.push(pSec);
      }
      // Closing anchor to match exact integer PWM cycles
      const lastAnchor = rrAnchors[rrAnchors.length - 1];
      const prevAnchor = rrAnchors[rrAnchors.length - 2];
      const closingEv = evaluatePassiveDiodeReverseRecoveryEvent({
        id: -1,
        cycleIndex: cycleCount,
        time,
        vds: workVds,
        ids: workIds,
        pLossDirectW,
        anchorIdx: lastAnchor,
        searchStartIdx: midpointIdx(prevAnchor, lastAnchor),
        searchEndIdx: len - 1,
        vBusSteadyV,
        isAdaptiveTimebase,
        gapThresholdSec,
        params: opts.eventParams,
      });
      analysisStartT = events[0].tStart;
      analysisEndT = Math.min(time[len - 1], Math.max(events[events.length - 1].tEnd, closingEv.tStart));
      effectiveCompleteCycleCount = cycleCount;
      if (periods.length > 0) {
        periods.sort((a, b) => a - b);
        const medP = periods[periods.length >> 1];
        if (medP > 1e-10) detectedFswHz = 1 / medP;
      }
    } else if (rrAnchors.length === 1) {
      const rrEv = evaluatePassiveDiodeReverseRecoveryEvent({
        id: 0,
        cycleIndex: 0,
        time,
        vds: workVds,
        ids: workIds,
        pLossDirectW,
        anchorIdx: rrAnchors[0],
        searchStartIdx: 0,
        searchEndIdx: len - 1,
        vBusSteadyV,
        isAdaptiveTimebase,
        gapThresholdSec,
        params: opts.eventParams,
      });
      events.push(rrEv);
    }

    warnings.push(
      `门极始终关闭（无 PWM 驱动，Vgs 摆幅 ${vgsSwingV.toFixed(2)}V），已自动按体二极管被动续流模式核算（同步基准：${syncSourceLabel}，共 ${effectiveCompleteCycleCount} 完整周期）：续流导通与反向恢复分项已完整提取。`
    );
  } else if (isFlatGate) {
    warnings.push(
      isPmos
        ? `检测到 PMOS 负极性常通波形（Vgs≈${vgsHighV.toFixed(1)}V，|Vgs|≈${workVgsHighV.toFixed(1)}V，无开关边沿），已按全区间 100% 导通损耗直接积分。`
        : `门极始终处于常通状态（Vgs≈${vgsHighV.toFixed(1)}V，无开关边沿），已按全区间导通损耗直接积分。`
    );
  } else {
    // Fewer than 2 periodic cycles (e.g. 2-pulse DPT or single-pulse capture): evaluate all detected edges
    if (allEdges.length === 0) {
      warnings.push('选区内未检测到有效 Vgs 开关边沿，所有能量已按导通/续流/未分类汇总。');
    } else {
      warnings.push(
        `选区内仅检测到 ${completeCycles.length} 个完整 PWM 周期（共 ${allEdges.length} 个开关边沿），已按完整选区展示全部事件窗口。`
      );
    }
    let cycleCounter = 0;
    for (let eIdx = 0; eIdx < allEdges.length; eIdx++) {
      const edge = allEdges[eIdx];
      const prevEdge = eIdx > 0 ? allEdges[eIdx - 1] : null;
      const nextEdge = eIdx + 1 < allEdges.length ? allEdges[eIdx + 1] : null;
      const w0 = prevEdge
        ? prevEdge.type === 'turn_off' && edge.type === 'turn_on'
          ? offStateSplitIdx(prevEdge.gateIdx, edge.gateIdx)
          : midpointIdx(prevEdge.gateIdx, edge.gateIdx)
        : 0;
      const w1 = nextEdge
        ? edge.type === 'turn_off' && nextEdge.type === 'turn_on'
          ? offStateSplitIdx(edge.gateIdx, nextEdge.gateIdx)
          : midpointIdx(edge.gateIdx, nextEdge.gateIdx)
        : len - 1;
      if (edge.type === 'turn_on' && eIdx > 0) cycleCounter++;
      const ev = evaluateSwitchingEvent({
        id: events.length,
        cycleIndex: cycleCounter,
        type: edge.type,
        time,
        vgs: workVgs,
        vds: workVds,
        ids: workIds,
        oppositeVgs: workOppositeVgs,
        pLossDirectW,
        gateIdx: edge.gateIdx,
        searchStartIdx: w0,
        searchEndIdx: w1,
        vBusSteadyV,
        vgsMidV,
        isAdaptiveTimebase,
        gapThresholdSec,
        params: opts.eventParams,
      });
      events.push(ev);
    }
    if (completeCycles.length === 1) {
      const pSec = time[completeCycles[0].nextRIdx] - time[completeCycles[0].rIdx];
      if (pSec > 1e-10) detectedFswHz = 1 / pSec;
    }
  }

  const reintegrateEvent = (ev: SwitchingEventResult) => {
    const bd = integratePowerAreaBreakdownExact(time, workVds, workIds, ev.tStart, ev.tEnd);
    if (Number.isFinite(bd.energySignedJ)) {
      ev.energySignedJ = bd.energySignedJ;
      ev.energyPositiveJ = bd.energyPositiveJ;
      ev.energyNegativeJ = bd.energyNegativeJ;
    }
    const vs = sampleAlignedSeriesLinear(time, workVds, ev.tStart);
    const ve = sampleAlignedSeriesLinear(time, workVds, ev.tEnd);
    if (Number.isFinite(vs)) ev.vdsStartV = vs;
    if (Number.isFinite(ve)) ev.vdsEndV = ve;
    if (opts.eventParams?.evalDeltaEossUj && Number.isFinite(ev.vdsStartV) && Number.isFinite(ev.vdsEndV)) {
      const dUj = opts.eventParams.evalDeltaEossUj(Math.max(0, ev.vdsStartV), Math.max(0, ev.vdsEndV));
      if (dUj !== null && Number.isFinite(dUj)) {
        ev.deltaEossJ = dUj * 1e-6;
        ev.energyThermalJ = ev.energySignedJ - ev.deltaEossJ;
      }
    }
    if (pLossDirectW && pLossDirectW.length === len) {
      const pl = integrateScalarSeriesExact(time, pLossDirectW, ev.tStart, ev.tEnd);
      if (!pl.hasNaN && Number.isFinite(pl.integral)) ev.energyModelPlossJ = pl.integral;
    }
  };

  // Enforce strict chronological non-overlap within [analysisStartT, analysisEndT]
  events.sort((a, b) => a.tStart - b.tStart);
  for (let k = 0; k < events.length; k++) {
    const ev = events[k];
    ev.id = k;
    let changed = false;
    if (ev.tStart < analysisStartT) {
      ev.tStart = analysisStartT;
      changed = true;
    }
    if (ev.tEnd > analysisEndT) {
      ev.tEnd = analysisEndT;
      changed = true;
    }
    if (k > 0 && ev.tStart < events[k - 1].tEnd) {
      const mid = 0.5 * (events[k - 1].tEnd + ev.tStart);
      events[k - 1].tEnd = mid;
      ev.tStart = mid;
      reintegrateEvent(events[k - 1]);
      changed = true;
    }
    if (ev.tEnd < ev.tStart) {
      ev.tEnd = ev.tStart;
      changed = true;
    }
    if (changed) {
      reintegrateEvent(ev);
    }
  }

  // In passive body-diode mode (always-OFF gate), keep main freewheel conduction in its own `freewheel` bucket
  // so steady-state diode conduction is never absorbed into the reverse-recovery `turn_off` switching window.
  const mergeFreewheel = !isPassiveBodyDiode && opts.eventParams?.mergeFreewheel !== false && !opts.eventParams?.legacyOneStepTail;

  // Build mutually exclusive, collectively exhaustive partition of [analysisStartT, analysisEndT]
  const intervals: MosWaveformLossInterval[] = [];
  let cursorT = analysisStartT;

  const pushGapSegments = (
    gapSegs: MosWaveformLossInterval[],
    prevEv: SwitchingEventResult | null,
    nextEv: SwitchingEventResult | null
  ) => {
    for (const seg of gapSegs) {
      if (mergeFreewheel && seg.kind === 'freewheel' && (prevEv || nextEv)) {
        const distPrev = prevEv ? Math.max(0, seg.tStart - prevEv.tEnd) : Infinity;
        const distNext = nextEv ? Math.max(0, nextEv.tStart - seg.tEnd) : Infinity;
        const preferPrev =
          prevEv !== null &&
          (prevEv.type === 'turn_off'
            ? !nextEv || nextEv.type !== 'turn_on' || distPrev <= distNext
            : !nextEv);

        if (preferPrev && prevEv) {
          // If contiguous with prevEv, expand prevEv directly so DPT/Single-Leg/Loss stay bit-for-bit identical
          if (distPrev <= 1e-12 && intervals.length > 0 && intervals[intervals.length - 1].eventId === prevEv.id) {
            prevEv.tEnd = Math.max(prevEv.tEnd, seg.tEnd);
            reintegrateEvent(prevEv);
            intervals[intervals.length - 1].tEnd = prevEv.tEnd;
            intervals[intervals.length - 1].energySignedJ = Number.isFinite(prevEv.energySignedJ)
              ? prevEv.energySignedJ
              : 0;
            continue;
          }
          intervals.push({ ...seg, kind: prevEv.type, eventId: prevEv.id });
          continue;
        }

        if (nextEv) {
          if (distNext <= 1e-12) {
            nextEv.tStart = Math.min(nextEv.tStart, seg.tStart);
            reintegrateEvent(nextEv);
            continue;
          }
          intervals.push({ ...seg, kind: nextEv.type, eventId: nextEv.id });
          continue;
        }
      }
      intervals.push(seg);
    }
  };

  for (let evIdx = 0; evIdx < events.length; evIdx++) {
    const ev = events[evIdx];
    const prevEv = evIdx > 0 ? events[evIdx - 1] : null;
    if (ev.tStart > cursorT + 1e-15) {
      const gapSegs = partitionNonSwitchingGap(
        time,
        workVgs,
        workVds,
        workIds,
        cursorT,
        ev.tStart,
        ev.cycleIndex,
        vgsLoThreshV,
        vBusSteadyV,
        isAdaptiveTimebase,
        gapThresholdSec,
        freewheelCurrentThreshA,
        freewheelVdsMaxFrac
      );
      pushGapSegments(gapSegs, prevEv, ev);
    }

    const evKind: LossIntervalKind = ev.quality === 'nan' ? 'unclassified' : ev.type;
    intervals.push({
      kind: evKind,
      cycleIndex: ev.cycleIndex,
      tStart: ev.tStart,
      tEnd: ev.tEnd,
      energySignedJ: Number.isFinite(ev.energySignedJ) ? ev.energySignedJ : 0,
      eventId: ev.id,
    });
    cursorT = Math.max(cursorT, ev.tEnd);
  }

  if (analysisEndT > cursorT + 1e-15) {
    const lastEv = events.length > 0 ? events[events.length - 1] : null;
    const tailSegs = partitionNonSwitchingGap(
      time,
      workVgs,
      workVds,
      workIds,
      cursorT,
      analysisEndT,
      lastEv ? lastEv.cycleIndex : 0,
      vgsLoThreshV,
      vBusSteadyV,
      isAdaptiveTimebase,
      gapThresholdSec,
      freewheelCurrentThreshA,
      freewheelVdsMaxFrac
    );
    pushGapSegments(tailSegs, lastEv, null);
  }

  let eCondJ = 0;
  let eTurnOnJ = 0;
  let eTurnOffJ = 0;
  let eFreewheelJ = 0;
  let eUnclassifiedJ = 0;
  for (const seg of intervals) {
    if (seg.kind === 'cond') eCondJ += seg.energySignedJ;
    else if (seg.kind === 'turn_on') eTurnOnJ += seg.energySignedJ;
    else if (seg.kind === 'turn_off') eTurnOffJ += seg.energySignedJ;
    else if (seg.kind === 'freewheel') eFreewheelJ += seg.energySignedJ;
    else eUnclassifiedJ += seg.energySignedJ;
  }

  // ΔEoss thermal correction rollup (prevents double-counting: total cycle ∑ΔEoss ≈ 0 on closed Vds loop)
  let hasDeltaEoss = false;
  let eDeltaOnAcc = 0;
  let eDeltaOffAcc = 0;
  for (const ev of events) {
    if (ev.deltaEossJ !== null && Number.isFinite(ev.deltaEossJ)) {
      hasDeltaEoss = true;
      if (ev.type === 'turn_on') eDeltaOnAcc += ev.deltaEossJ;
      else eDeltaOffAcc += ev.deltaEossJ;
    }
  }
  const eDeltaEossTurnOnJ = hasDeltaEoss ? eDeltaOnAcc : null;
  const eDeltaEossTurnOffJ = hasDeltaEoss ? eDeltaOffAcc : null;
  const eTurnOnThermalJ = hasDeltaEoss ? eTurnOnJ - eDeltaOnAcc : null;
  const eTurnOffThermalJ = hasDeltaEoss ? eTurnOffJ - eDeltaOffAcc : null;

  const totalCheck = integrateSignedPowerExact(time, vds, ids, analysisStartT, analysisEndT);
  const sumBucketsJ = eCondJ + eTurnOnJ + eTurnOffJ + eFreewheelJ + eUnclassifiedJ;
  const eTotalSignedJ =
    !totalCheck.hasNaN && Number.isFinite(totalCheck.energySignedJ) ? totalCheck.energySignedJ : sumBucketsJ;
  const conservationResidualJ = sumBucketsJ - eTotalSignedJ;

  const analysisDurationSec = Math.max(1e-12, analysisEndT - analysisStartT);
  let eModelPlossTotalJ: number | null = null;
  let pModelPlossTotalW: number | null = null;
  if (pLossDirectW && pLossDirectW.length === len) {
    const plTot = integrateScalarSeriesExact(time, pLossDirectW, analysisStartT, analysisEndT);
    if (!plTot.hasNaN && Number.isFinite(plTot.integral)) {
      eModelPlossTotalJ = plTot.integral;
      pModelPlossTotalW = plTot.integral / analysisDurationSec;
    }
  }

  const pTotalW = eTotalSignedJ / analysisDurationSec;
  const pCondW = eCondJ / analysisDurationSec;
  const pTurnOnW = eTurnOnJ / analysisDurationSec;
  const pTurnOffW = eTurnOffJ / analysisDurationSec;
  const pSwTotalW = (eTurnOnJ + eTurnOffJ) / analysisDurationSec;
  const pFreewheelW = eFreewheelJ / analysisDurationSec;
  const pUnclassifiedW = eUnclassifiedJ / analysisDurationSec;

  const qualityCounts: Record<SwitchingEventQuality, number> = {
    ok: 0,
    soft_zvs: 0,
    narrow_pulse: 0,
    uncertain: 0,
    coarse_edge: 0,
    gap: 0,
    truncated: 0,
    nan: 0,
    negative_net: 0,
  };
  for (const ev of events) {
    qualityCounts[ev.quality]++;
  }
  const anomalyCount = events.length - qualityCounts.ok - qualityCounts.soft_zvs;
  if (anomalyCount > 0) {
    warnings.push(
      `共 ${anomalyCount}/${events.length} 个开关事件存在质量异常标记（缺口=${qualityCounts.gap}，偏粗=${qualityCounts.coarse_edge}，截断=${qualityCounts.truncated}，窄脉冲=${qualityCounts.narrow_pulse}，待确认=${qualityCounts.uncertain}，负能量=${qualityCounts.negative_net}，NaN=${qualityCounts.nan}），建议在事件核查图逐个定位检查。`
    );
  }

  return {
    valid: true,
    warnings,
    time,
    vgs,
    vds,
    ids,
    pLossDirectW,
    windowModeUsed,
    appliedIdsZeroOffsetA,
    isAdaptiveTimebase,
    gapThresholdSec,
    vBusSteadyV,
    vgsHighV,
    vgsLowV,
    analysisStartT,
    analysisEndT,
    analysisDurationSec,
    completeCycleCount: effectiveCompleteCycleCount,
    detectedFswHz,
    isPassiveBodyDiode,
    isContinuousStaticOn,
    detectedPolarity: isPmos ? 'pmos' : 'nmos',
    events,
    intervals,
    eTotalSignedJ,
    sumBucketsJ,
    conservationResidualJ,
    eCondJ,
    eTurnOnJ,
    eTurnOffJ,
    eFreewheelJ,
    eUnclassifiedJ,
    eDeltaEossTurnOnJ,
    eDeltaEossTurnOffJ,
    eTurnOnThermalJ,
    eTurnOffThermalJ,
    eModelPlossTotalJ,
    pModelPlossTotalW,
    pTotalW,
    pCondW,
    pTurnOnW,
    pTurnOffW,
    pSwTotalW,
    pFreewheelW,
    pUnclassifiedW,
    qualityCounts,
  };
}
