/**
 * WAVE-Test Unified Single-Source-of-Truth Thermal & Switching Analysis Snapshot
 *
 * One import, one global mapping, one shared calculation consumed identically by:
 * - Tab 5 (DPT): event-level verification (aligned Vgs/Vds/Ids/P(t), exact [tStart, tEnd], Eon/Eoff)
 * - Tab 4 (Single-Leg): per-MOS & combined average power (Fixed-Duty PWM or FOC complete electrical cycles)
 * - Tab 2 (Loss): whole-cycle 5-bucket energy breakdown & conservation check
 *
 * Ironclad Acceptance Invariant:
 * For the same MOS ('high' | 'low') and same event index `k`, DPT, Single-Leg, and Loss
 * consume the exact same `SwitchingEventResult` (`[tStart, tEnd]` and energies).
 */

import type { WaveformChannel } from '../types/models';
import {
  analyzeMosWaveformLoss,
  type MosWaveformLossResult,
} from './mosWaveformLoss';
import {
  analyzeDoublePulseTest,
  type DptAnalysisOptions,
  type DptAnalysisResult,
} from './dptAnalyzer';
import type {
  SwitchingEventParams,
  SwitchingEventResult,
  SwitchingWindowMode,
} from './switchingEventCore';
import type {
  GlobalChannelMapState,
  ThermalTopologyMode,
} from './thermalChannelMatcher';

export type UnifiedMosSide = 'high' | 'low';

export type UnifiedOperatingRegime = 'auto' | 'fixed_duty' | 'foc_elec_cycle';

export type UnifiedAveragingBasis =
  | 'foc_elec_cycle'
  | 'fixed_pwm_cycles'
  | 'double_pulse_window';

export type UnifiedEnergyBasis = 'port' | 'thermal_deoss' | 'model_ploss';

export interface ElectricalCycleWindowDetection {
  detected: boolean;
  source: 'phase_current' | 'hall' | 'ids_envelope' | 'none';
  completeCycles: number;
  tStart: number;
  tEnd: number;
  elecFreqHz: number | null;
}

export interface UnifiedPwmTrackingSummary {
  dutyMin: number | null;
  dutyMax: number | null;
  dutyMean: number | null;
  dutySpan: number;
  hasVariableDuty: boolean;
  clamp0Count: number;
  clamp100Count: number;
  clampedDurationSec: number;
  hasCurrentReversal: boolean;
  forwardEventCount: number;
  reverseOrZvsEventCount: number;
}

export interface UnifiedMosSideSnapshot {
  side: UnifiedMosSide;
  label: string;
  vgsChannelId: string;
  vdsChannelId: string;
  idsChannelId: string;
  oppositeVgsChannelId: string | null;
  pLossDirectChannelId: string | null;
  loss: MosWaveformLossResult;
  tracking: UnifiedPwmTrackingSummary;
  /** Default representative Turn-Off / Turn-On event IDs for DPT inspection. */
  defaultOffEventId: number | null;
  defaultOnEventId: number | null;
}

export interface UnifiedPowerSummary {
  pTotalW: number;
  pCondW: number;
  pTurnOnW: number;
  pTurnOffW: number;
  pSwTotalW: number;
  pFreewheelW: number;
  pUnclassifiedW: number;
  pModelPlossTotalW: number | null;
  conservationMaxAbsResidualJ: number;
}

export interface UnifiedThermalSnapshot {
  valid: boolean;
  computedAtMs: number;
  topology: ThermalTopologyMode;
  selectedPhase: 'A' | 'B' | 'C';
  windowMode: SwitchingWindowMode;
  regimeRequested: UnifiedOperatingRegime;
  regimeResolved: 'fixed_duty' | 'foc_elec_cycle';
  averagingBasis: UnifiedAveragingBasis;
  averagingBasisLabel: string;
  elecCycleInfo: ElectricalCycleWindowDetection;
  activeSides: UnifiedMosSide[];
  primarySide: UnifiedMosSide | null;
  highSide: UnifiedMosSideSnapshot | null;
  lowSide: UnifiedMosSideSnapshot | null;
  combined: UnifiedPowerSummary;
  idsDeskewNs: number;
  autoZeroIds: boolean;
  warnings: string[];
  errors: string[];
}

export interface ComputeUnifiedThermalSnapshotInput {
  channels: WaveformChannel[];
  globalMap: GlobalChannelMapState;
  selectedPhase?: 'A' | 'B' | 'C';
  operatingRegime?: UnifiedOperatingRegime;
  windowMode?: SwitchingWindowMode;
  idsDeskewNs?: number;
  autoZeroIds?: boolean;
  idsZeroOffsetA?: number;
  vBusOverrideV?: number;
  tStart?: number;
  tEnd?: number;
  feOverrideHz?: number;
  evalDeltaEossUj?: (vStartV: number, vEndV: number) => number | null;
  eventParams?: Omit<SwitchingEventParams, 'windowMode' | 'evalDeltaEossUj'>;
}

function getRawTimeAndValues(ch: WaveformChannel): { t: ArrayLike<number>; v: ArrayLike<number> } {
  if (ch.rawT && ch.rawV && ch.rawT.length >= 2 && ch.rawT.length === ch.rawV.length) {
    return { t: ch.rawT, v: ch.rawV };
  }
  return { t: ch.t, v: ch.v };
}

/**
 * Detects complete electrical cycle bounds [tElecStart, tElecEnd] from a phase current or Hall channel
 * inside [tStart, tEnd], using hysteresis rising zero-crossings to stay immune to PWM current ripple.
 */
export function detectCompleteElectricalCycleWindow(
  ch: WaveformChannel | null | undefined,
  source: 'phase_current' | 'hall',
  tStart?: number,
  tEnd?: number
): ElectricalCycleWindowDetection {
  const empty: ElectricalCycleWindowDetection = {
    detected: false,
    source: 'none',
    completeCycles: 0,
    tStart: tStart ?? 0,
    tEnd: tEnd ?? 0,
    elecFreqHz: null,
  };
  if (!ch) return empty;
  const { t, v } = getRawTimeAndValues(ch);
  const n = Math.min(t.length, v.length);
  if (n < 20) return empty;

  const t0 = tStart !== undefined && Number.isFinite(tStart) ? tStart : t[0];
  const t1 = tEnd !== undefined && Number.isFinite(tEnd) ? tEnd : t[n - 1];
  if (t1 <= t0) return empty;

  // Gather finite samples inside [t0, t1]
  const ts: number[] = [];
  const vs: number[] = [];
  for (let i = 0; i < n; i++) {
    const ti = t[i];
    const vi = v[i];
    if (ti < t0 || ti > t1 || !Number.isFinite(ti) || !Number.isFinite(vi)) continue;
    ts.push(ti);
    vs.push(vi);
  }
  if (ts.length < 20) return empty;

  let vMin = Infinity;
  let vMax = -Infinity;
  let vSum = 0;
  for (let i = 0; i < vs.length; i++) {
    if (vs[i] < vMin) vMin = vs[i];
    if (vs[i] > vMax) vMax = vs[i];
    vSum += vs[i];
  }
  const swing = vMax - vMin;
  if (!Number.isFinite(swing) || swing < 0.2) return empty;

  // For AC phase current, center around 0 (if truly bipolar); for Hall, center around mid-rail
  const isBipolarAc = source === 'phase_current' && vMin < -0.15 * swing && vMax > 0.15 * swing;
  if (source === 'phase_current' && !isBipolarAc) {
    return empty;
  }
  const center = source === 'hall' ? 0.5 * (vMin + vMax) : (Math.abs(vSum / vs.length) < 0.12 * swing ? 0 : vSum / vs.length);
  const hyst = (source === 'hall' ? 0.25 : 0.18) * swing;
  const loThr = center - hyst;
  const hiThr = center + hyst;

  // Light smoothing (window ~0.5% of samples, capped at 25) to suppress PWM ripple on phase current
  const halfWin = source === 'phase_current' ? Math.max(1, Math.min(25, Math.floor(vs.length * 0.004))) : 0;
  const smooth = new Float64Array(vs.length);
  if (halfWin > 0) {
    let runSum = 0;
    let runCnt = 0;
    for (let i = 0; i < vs.length; i++) {
      const addIdx = i + halfWin;
      if (addIdx < vs.length) {
        runSum += vs[addIdx];
        runCnt++;
      }
      if (i === 0) {
        runSum = 0;
        runCnt = 0;
        for (let j = 0; j <= Math.min(vs.length - 1, halfWin); j++) {
          runSum += vs[j];
          runCnt++;
        }
      } else {
        const remIdx = i - halfWin - 1;
        if (remIdx >= 0) {
          runSum -= vs[remIdx];
          runCnt--;
        }
      }
      smooth[i] = runSum / Math.max(1, runCnt);
    }
  } else {
    for (let i = 0; i < vs.length; i++) smooth[i] = vs[i];
  }

  const risingTimes: number[] = [];
  const fallingTimes: number[] = [];
  let state: 'low' | 'high' | 'unknown' =
    smooth[0] <= loThr ? 'low' : smooth[0] >= hiThr ? 'high' : 'unknown';
  let lastLowIdx = state === 'low' ? 0 : -1;
  let lastHighIdx = state === 'high' ? 0 : -1;

  for (let i = 1; i < smooth.length; i++) {
    if (smooth[i] >= hiThr) {
      if (state === 'low') {
        const startK = Math.max(1, lastLowIdx + 1);
        let tCross = ts[i];
        for (let k = startK; k <= i; k++) {
          if (smooth[k - 1] <= center && smooth[k] > center) {
            const dy = smooth[k] - smooth[k - 1];
            const frac = Math.abs(dy) > 1e-12 ? Math.max(0, Math.min(1, (center - smooth[k - 1]) / dy)) : 0;
            tCross = ts[k - 1] + frac * (ts[k] - ts[k - 1]);
            break;
          }
        }
        risingTimes.push(tCross);
      }
      state = 'high';
      lastHighIdx = i;
    } else if (smooth[i] <= loThr) {
      if (state === 'high') {
        const startK = Math.max(1, lastHighIdx + 1);
        let tCross = ts[i];
        for (let k = startK; k <= i; k++) {
          if (smooth[k - 1] >= center && smooth[k] < center) {
            const dy = smooth[k - 1] - smooth[k];
            const frac = Math.abs(dy) > 1e-12 ? Math.max(0, Math.min(1, (smooth[k - 1] - center) / dy)) : 0;
            tCross = ts[k - 1] + frac * (ts[k] - ts[k - 1]);
            break;
          }
        }
        fallingTimes.push(tCross);
      }
      state = 'low';
      lastLowIdx = i;
    }
  }

  const anchorTimes = risingTimes.length >= fallingTimes.length ? risingTimes : fallingTimes;
  if (anchorTimes.length < 2) return empty;
  const periods: number[] = [];
  for (let i = 1; i < anchorTimes.length; i++) {
    const dp = anchorTimes[i] - anchorTimes[i - 1];
    if (dp > 1e-6) periods.push(dp);
  }
  if (periods.length === 0) return empty;
  const sortedP = [...periods].sort((a, b) => a - b);
  const medP = sortedP[sortedP.length >> 1];
  const completeCycles = anchorTimes.length - 1;
  const tElecStart = anchorTimes[0];
  const tElecEnd = anchorTimes[anchorTimes.length - 1];
  const elecFreqHz = tElecEnd > tElecStart ? completeCycles / (tElecEnd - tElecStart) : 1 / medP;

  return {
    detected: true,
    source,
    completeCycles,
    tStart: tElecStart,
    tEnd: tElecEnd,
    elecFreqHz: Number.isFinite(elecFreqHz) && elecFreqHz > 0 ? elecFreqHz : null,
  };
}

/**
 * Tracks PWM duty variation, 0%/100% clamping intervals, and current reversal from a side's waveform loss result.
 */
function summarizePwmTracking(res: MosWaveformLossResult): UnifiedPwmTrackingSummary {
  const { events, intervals, detectedFswHz } = res;
  const onEvents = events.filter((e) => e.type === 'turn_on');
  const offEvents = events.filter((e) => e.type === 'turn_off');

  const duties: number[] = [];
  const periods: number[] = [];
  for (let k = 0; k + 1 < onEvents.length; k++) {
    const tOn0 = onEvents[k].tGateCross;
    const tOn1 = onEvents[k + 1].tGateCross;
    const period = tOn1 - tOn0;
    if (period <= 1e-10) continue;
    periods.push(period);
    const matchingOff = offEvents.find((off) => off.tGateCross > tOn0 && off.tGateCross < tOn1);
    if (matchingOff) {
      const d = Math.max(0, Math.min(1, (matchingOff.tGateCross - tOn0) / period));
      duties.push(d);
    }
  }

  let dutyMin: number | null = null;
  let dutyMax: number | null = null;
  let dutyMean: number | null = null;
  if (duties.length > 0) {
    dutyMin = Math.min(...duties);
    dutyMax = Math.max(...duties);
    dutyMean = duties.reduce((s, d) => s + d, 0) / duties.length;
  }
  const dutySpan = dutyMin !== null && dutyMax !== null ? dutyMax - dutyMin : 0;

  // Detect 0% and 100% clamping: contiguous non-switching gap longer than 1.8 * T_pwm
  const refPeriodSec =
    detectedFswHz && detectedFswHz > 0
      ? 1 / detectedFswHz
      : periods.length > 0
        ? periods.sort((a, b) => a - b)[periods.length >> 1]
        : null;
  let clamp0Count = 0;
  let clamp100Count = 0;
  let clampedDurationSec = 0;
  if (refPeriodSec && refPeriodSec > 1e-9) {
    const clampThreshSec = 1.8 * refPeriodSec;
    for (const seg of intervals) {
      const dur = seg.tEnd - seg.tStart;
      if (dur >= clampThreshSec) {
        if (seg.kind === 'cond') {
          clamp100Count++;
          clampedDurationSec += dur;
        } else if (seg.kind === 'freewheel' || seg.kind === 'unclassified') {
          clamp0Count++;
          clampedDurationSec += dur;
        }
      }
    }
  }

  let forwardEventCount = 0;
  let reverseOrZvsEventCount = 0;
  let hasPosCurrent = false;
  let hasNegCurrent = false;
  for (const ev of events) {
    if (ev.isZvsSoft || ev.iLoadLocalA < -0.05) {
      reverseOrZvsEventCount++;
      if (ev.iLoadLocalA < -0.05) hasNegCurrent = true;
    } else {
      forwardEventCount++;
      if (ev.iLoadLocalA > 0.05) hasPosCurrent = true;
    }
  }
  // Also check interval freewheeling presence
  const hasFreewheel = intervals.some((seg) => seg.kind === 'freewheel' && seg.tEnd - seg.tStart > 1e-9);
  const hasCurrentReversal = (hasPosCurrent && hasNegCurrent) || (hasPosCurrent && reverseOrZvsEventCount > 0 && hasFreewheel);

  return {
    dutyMin,
    dutyMax,
    dutyMean,
    dutySpan,
    hasVariableDuty: dutySpan >= 0.08 || clamp0Count > 0 || clamp100Count > 0,
    clamp0Count,
    clamp100Count,
    clampedDurationSec,
    hasCurrentReversal,
    forwardEventCount,
    reverseOrZvsEventCount,
  };
}

/**
 * Selects the default representative Turn-Off and Turn-On event IDs from a side's event list
 * (prefers highest forward-load hard-switching Turn-Off/Turn-On pair for DPT inspection).
 */
export function selectRepresentativeDptEvents(events: SwitchingEventResult[]): {
  offEventId: number | null;
  onEventId: number | null;
} {
  const offs = events.filter((e) => e.type === 'turn_off');
  const ons = events.filter((e) => e.type === 'turn_on');
  if (offs.length === 0 && ons.length === 0) return { offEventId: null, onEventId: null };

  // Prefer hard-switching Turn-Off with largest forward load current that has a nearby Turn-On
  const hardOffs = offs.filter((e) => !e.isZvsSoft && e.iLoadLocalA > 0.05);
  const offPool = hardOffs.length > 0 ? hardOffs : offs;
  const bestOff = offPool.length > 0
    ? [...offPool].sort((a, b) => Math.abs(b.iLoadLocalA) - Math.abs(a.iLoadLocalA) || b.pPeakW - a.pPeakW)[0]
    : null;

  let bestOn: SwitchingEventResult | null = null;
  if (bestOff && ons.length > 0) {
    // Prefer Turn-On immediately following bestOff, else same cycle, else highest-load Turn-On
    const afterOff = ons.find((e) => e.tStart >= bestOff.tEnd);
    const sameCycle = ons.find((e) => e.cycleIndex === bestOff.cycleIndex);
    const hardOns = ons.filter((e) => !e.isZvsSoft && e.iLoadLocalA > 0.05);
    if (afterOff && (!afterOff.isZvsSoft || hardOns.length === 0)) {
      bestOn = afterOff;
    } else if (sameCycle && (!sameCycle.isZvsSoft || hardOns.length === 0)) {
      bestOn = sameCycle;
    } else if (hardOns.length > 0) {
      bestOn = [...hardOns].sort((a, b) => Math.abs(b.iLoadLocalA) - Math.abs(a.iLoadLocalA))[0];
    } else {
      bestOn = ons[0];
    }
  } else if (ons.length > 0) {
    const hardOns = ons.filter((e) => !e.isZvsSoft && e.iLoadLocalA > 0.05);
    const onPool = hardOns.length > 0 ? hardOns : ons;
    bestOn = [...onPool].sort((a, b) => Math.abs(b.iLoadLocalA) - Math.abs(a.iLoadLocalA))[0];
  }

  return {
    offEventId: bestOff ? bestOff.id : null,
    onEventId: bestOn ? bestOn.id : null,
  };
}

/**
 * Runs the single-source-of-truth analysis across the selected topology (High-Side, Low-Side, or Half-Bridge),
 * producing one shared snapshot consumed by DPT (Tab 5), Single-Leg (Tab 4), and Loss (Tab 2).
 */
export function computeUnifiedThermalSnapshot(
  input: ComputeUnifiedThermalSnapshotInput
): UnifiedThermalSnapshot {
  const {
    channels,
    globalMap,
    selectedPhase = 'A',
    operatingRegime = 'auto',
    windowMode = 'power_tail',
    idsDeskewNs = 0,
    autoZeroIds = false,
    idsZeroOffsetA,
    vBusOverrideV,
    tStart,
    tEnd,
    feOverrideHz,
    evalDeltaEossUj,
    eventParams,
  } = input;

  const byId = new Map<string, WaveformChannel>();
  for (const ch of channels) byId.set(ch.id, ch);
  const getCh = (id: string | undefined): WaveformChannel | null => (id ? byId.get(id) ?? null : null);

  const warnings: string[] = [];
  const errors: string[] = [];

  // Phase current channel (strictly IA / IB / IC — never substitute HS drain current!)
  const mappedPhaseChId =
    selectedPhase === 'B'
      ? globalMap.ib || globalMap.ia
      : selectedPhase === 'C'
        ? globalMap.ic || globalMap.ia
        : globalMap.ia || globalMap.ib || globalMap.ic;
  const phaseCh = getCh(mappedPhaseChId);
  const hallCh = getCh(globalMap.hall1);

  // Strict FOC Gate: FOC regime MUST have at least one mapped phase current (default IA)
  if (operatingRegime === 'foc_elec_cycle' && !phaseCh) {
    return {
      valid: false,
      computedAtMs: Date.now(),
      topology: globalMap.topology,
      selectedPhase,
      windowMode,
      regimeRequested: operatingRegime,
      regimeResolved: 'foc_elec_cycle',
      averagingBasis: 'foc_elec_cycle',
      averagingBasisLabel: '缺少相电流 IA（未计算）',
      elecCycleInfo: {
        detected: false,
        source: 'none',
        completeCycles: 0,
        tStart: tStart ?? 0,
        tEnd: tEnd ?? 0,
        elecFreqHz: null,
      },
      activeSides: [],
      primarySide: null,
      highSide: null,
      lowSide: null,
      combined: {
        pTotalW: 0,
        pCondW: 0,
        pTurnOnW: 0,
        pTurnOffW: 0,
        pSwTotalW: 0,
        pFreewheelW: 0,
        pUnclassifiedW: 0,
        pModelPlossTotalW: null,
        conservationMaxAbsResidualJ: 0,
      },
      idsDeskewNs,
      autoZeroIds,
      warnings: [],
      errors: [
        '未映射 A 相电流 IA：FOC 工况至少需要一路相电流（默认 IA），请先在顶部全局映射指定 IA，或切换为「固定占空比」工况。',
      ],
    };
  }

  let elecCycleInfo: ElectricalCycleWindowDetection = {
    detected: false,
    source: 'none',
    completeCycles: 0,
    tStart: tStart ?? 0,
    tEnd: tEnd ?? 0,
    elecFreqHz: null,
  };
  if (operatingRegime !== 'fixed_duty') {
    if (phaseCh) {
      elecCycleInfo = detectCompleteElectricalCycleWindow(phaseCh, 'phase_current', tStart, tEnd);
    }
    if (!elecCycleInfo.detected && hallCh && phaseCh) {
      elecCycleInfo = detectCompleteElectricalCycleWindow(hallCh, 'hall', tStart, tEnd);
    }
    // Apply manual electrical frequency override when provided in FOC mode
    if (
      feOverrideHz !== undefined &&
      Number.isFinite(feOverrideHz) &&
      feOverrideHz > 0 &&
      phaseCh
    ) {
      const { t } = getRawTimeAndValues(phaseCh);
      if (t.length >= 2) {
        const wStart = tStart !== undefined && Number.isFinite(tStart) ? Math.max(t[0], tStart) : t[0];
        const wEnd = tEnd !== undefined && Number.isFinite(tEnd) ? Math.min(t[t.length - 1], tEnd) : t[t.length - 1];
        const te = 1 / feOverrideHz;
        const kCycles = Math.floor((wEnd - wStart) / te);
        if (kCycles >= 1) {
          const anchor =
            elecCycleInfo.detected && elecCycleInfo.tStart + kCycles * te <= wEnd
              ? elecCycleInfo.tStart
              : wStart;
          elecCycleInfo = {
            detected: true,
            source: 'phase_current',
            completeCycles: kCycles,
            tStart: anchor,
            tEnd: anchor + kCycles * te,
            elecFreqHz: feOverrideHz,
          };
        } else {
          elecCycleInfo = { ...elecCycleInfo, elecFreqHz: feOverrideHz };
        }
      }
    }
  }

  const useElecWindow =
    operatingRegime !== 'fixed_duty' &&
    Boolean(phaseCh) &&
    elecCycleInfo.detected;
  const effTStart = useElecWindow ? elecCycleInfo.tStart : tStart;
  const effTEnd = useElecWindow ? elecCycleInfo.tEnd : tEnd;

  const pLossDirectCh = getCh(globalMap.power);
  const sharedEventParams: SwitchingEventParams = {
    ...(eventParams ?? {}),
    windowMode,
    evalDeltaEossUj,
  };

  const wantHigh = globalMap.topology === 'high_side' || globalMap.topology === 'half_bridge';
  const wantLow = globalMap.topology === 'low_side' || globalMap.topology === 'half_bridge';

  const vhgsCh = getCh(globalMap.vhgs);
  const vhdsCh = getCh(globalMap.vhds);
  const ihdsCh = getCh(globalMap.ihds);
  const vlgsCh = getCh(globalMap.vlgs);
  const vldsCh = getCh(globalMap.vlds);
  const ildsCh = getCh(globalMap.ilds);

  const runSide = (
    side: UnifiedMosSide,
    vgsCh: WaveformChannel | null,
    vdsCh: WaveformChannel | null,
    idsCh: WaveformChannel | null,
    oppVgsCh: WaveformChannel | null
  ): UnifiedMosSideSnapshot | null => {
    const label = side === 'high' ? '上管 HS' : '下管 LS';
    if (!vgsCh || !vdsCh || !idsCh) {
      return null;
    }
    try {
      // The pushed bridge has one independent heat waveform per switch. Bind
      // only a complete same-corner triplet. Never change raw port integration.
      const suffix = side === 'high' ? 'hs' : 'ls';
      const prefix = /^(mos_(?:(?:min|typ|max)_)?)/.exec(vdsCh.id)?.[1];
      const modelChannel = prefix && vgsCh.id === prefix+'vgs_'+suffix &&
        vdsCh.id === prefix+'vds_'+suffix && idsCh.id === prefix+'id_'+suffix
        ? getCh(prefix+'p_heat_'+suffix) : null;
      const pushed = modelChannel && [vgsCh, vdsCh, idsCh, modelChannel].every(ch =>
        ch.metadata?.dataProvenance === 'simulated_switching' &&
        ch.metadata.sourceModel?.startsWith('mos_wcca_') && ch.metadata.sourceModel === vdsCh.metadata?.sourceModel);
      const sidePlossCh = globalMap.topology !== 'half_bridge' && pLossDirectCh
        ? pLossDirectCh : pushed ? modelChannel : null;
      const loss = analyzeMosWaveformLoss(vgsCh, vdsCh, idsCh, {
        idsDeskewNs,
        vBusOverrideV,
        tStart: effTStart,
        tEnd: effTEnd,
        oppositeVgsCh: oppVgsCh,
        pLossDirectCh: sidePlossCh,
        autoZeroIds,
        idsZeroOffsetA,
        eventParams: sharedEventParams,
      });
      const tracking = summarizePwmTracking(loss);
      const rep = selectRepresentativeDptEvents(loss.events);
      for (const w of loss.warnings) warnings.push(`[${label}] ${w}`);
      return {
        side,
        label,
        vgsChannelId: vgsCh.id,
        vdsChannelId: vdsCh.id,
        idsChannelId: idsCh.id,
        oppositeVgsChannelId: oppVgsCh ? oppVgsCh.id : null,
        pLossDirectChannelId: sidePlossCh ? sidePlossCh.id : null,
        loss,
        tracking,
        defaultOffEventId: rep.offEventId,
        defaultOnEventId: rep.onEventId,
      };
    } catch (err) {
      errors.push(`[${label}] ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };

  const highSide = wantHigh ? runSide('high', vhgsCh, vhdsCh, ihdsCh, vlgsCh) : null;
  const lowSide = wantLow ? runSide('low', vlgsCh, vldsCh, ildsCh, vhgsCh) : null;

  const activeSides: UnifiedMosSide[] = [];
  if (highSide) activeSides.push('high');
  if (lowSide) activeSides.push('low');
  const primarySide: UnifiedMosSide | null = activeSides.length > 0 ? activeSides[0] : null;

  const sideSnaps = [highSide, lowSide].filter((s): s is UnifiedMosSideSnapshot => s !== null);
  const maxCompleteCycles = sideSnaps.reduce((m, s) => Math.max(m, s.loss.completeCycleCount), 0);

  // In 'auto' mode, only enter FOC when phase current IA is actually mapped AND electrical cycle detected
  const regimeResolved: 'fixed_duty' | 'foc_elec_cycle' =
    operatingRegime === 'foc_elec_cycle'
      ? 'foc_elec_cycle'
      : operatingRegime === 'fixed_duty'
        ? 'fixed_duty'
        : useElecWindow
          ? 'foc_elec_cycle'
          : 'fixed_duty';

  let averagingBasis: UnifiedAveragingBasis = 'double_pulse_window';
  let averagingBasisLabel = '双脉冲 / 单脉冲选区';
  if (useElecWindow) {
    averagingBasis = 'foc_elec_cycle';
    const durMs = (elecCycleInfo.tEnd - elecCycleInfo.tStart) * 1e3;
    averagingBasisLabel = `FOC A相完整电周期累计 (${elecCycleInfo.completeCycles} 电周期 · ${durMs.toFixed(2)} ms${elecCycleInfo.elecFreqHz ? ` · fe=${elecCycleInfo.elecFreqHz.toFixed(1)} Hz` : ''})`;
  } else if (regimeResolved === 'foc_elec_cycle') {
    averagingBasis = 'foc_elec_cycle';
    averagingBasisLabel = `FOC A相选区逐事件累计 (${maxCompleteCycles} PWM 周期 · 不足完整电周期)`;
  } else if (maxCompleteCycles >= 2) {
    averagingBasis = 'fixed_pwm_cycles';
    averagingBasisLabel = `固定占空比完整 PWM 周期均功 (${maxCompleteCycles} 周期)`;
  } else if (maxCompleteCycles === 1) {
    averagingBasis = 'fixed_pwm_cycles';
    averagingBasisLabel = '固定占空比单完整 PWM 周期均功 (1 周期)';
  }

  let pTotalW = 0;
  let pCondW = 0;
  let pTurnOnW = 0;
  let pTurnOffW = 0;
  let pSwTotalW = 0;
  let pFreewheelW = 0;
  let pUnclassifiedW = 0;
  let pModelPlossAcc = 0;
  let hasModelPloss = false;
  let conservationMaxAbsResidualJ = 0;

  for (const s of sideSnaps) {
    pTotalW += s.loss.pTotalW;
    pCondW += s.loss.pCondW;
    pTurnOnW += s.loss.pTurnOnW;
    pTurnOffW += s.loss.pTurnOffW;
    pSwTotalW += s.loss.pSwTotalW;
    pFreewheelW += s.loss.pFreewheelW;
    pUnclassifiedW += s.loss.pUnclassifiedW;
    conservationMaxAbsResidualJ = Math.max(conservationMaxAbsResidualJ, Math.abs(s.loss.conservationResidualJ));
    if (s.loss.pModelPlossTotalW !== null && Number.isFinite(s.loss.pModelPlossTotalW)) {
      pModelPlossAcc += s.loss.pModelPlossTotalW;
      hasModelPloss = true;
    }
  }

  return {
    valid: sideSnaps.length > 0,
    computedAtMs: Date.now(),
    topology: globalMap.topology,
    selectedPhase,
    windowMode,
    regimeRequested: operatingRegime,
    regimeResolved,
    averagingBasis,
    averagingBasisLabel,
    elecCycleInfo,
    activeSides,
    primarySide,
    highSide,
    lowSide,
    combined: {
      pTotalW,
      pCondW,
      pTurnOnW,
      pTurnOffW,
      pSwTotalW,
      pFreewheelW,
      pUnclassifiedW,
      pModelPlossTotalW: hasModelPloss ? pModelPlossAcc : null,
      conservationMaxAbsResidualJ,
    },
    idsDeskewNs,
    autoZeroIds,
    warnings,
    errors,
  };
}

/**
 * Builds a DPT view result directly anchored to the exact SwitchingEventResult objects inside a
 * `UnifiedThermalSnapshot`, guaranteeing bit-for-bit identical [tStart, tEnd] and energy across
 * DPT (Tab 5), Single-Leg (Tab 4), and Loss (Tab 2) for the same MOS and event index.
 */
export function buildDptResultFromSnapshot(
  snapshot: UnifiedThermalSnapshot,
  side: UnifiedMosSide,
  channels: WaveformChannel[],
  opts: {
    offEventId?: number | null;
    onEventId?: number | null;
    avgFswHz?: number;
    dutyCycle?: number;
    deadTimeNs?: number;
    vsdV?: number;
    evalDeltaEossUj?: (vStartV: number, vEndV: number) => number | null;
  } = {}
): DptAnalysisResult | null {
  const sideSnap = side === 'high' ? snapshot.highSide : snapshot.lowSide;
  if (!sideSnap) return null;

  const byId = new Map<string, WaveformChannel>();
  for (const ch of channels) byId.set(ch.id, ch);
  const vgsCh = byId.get(sideSnap.vgsChannelId);
  const vdsCh = byId.get(sideSnap.vdsChannelId);
  const idsCh = byId.get(sideSnap.idsChannelId);
  if (!vgsCh || !vdsCh || !idsCh) return null;

  const offId = opts.offEventId !== undefined ? opts.offEventId : sideSnap.defaultOffEventId;
  const onId = opts.onEventId !== undefined ? opts.onEventId : sideSnap.defaultOnEventId;

  const offEv =
    offId !== null
      ? sideSnap.loss.events.find((e) => e.id === offId && e.type === 'turn_off') ?? null
      : null;
  const onEv =
    onId !== null
      ? sideSnap.loss.events.find((e) => e.id === onId && e.type === 'turn_on') ?? null
      : null;

  const dptOpts: DptAnalysisOptions = {
    idsDeskewNs: snapshot.idsDeskewNs,
    autoZeroIds: snapshot.autoZeroIds,
    vBusOverrideV: sideSnap.loss.vBusSteadyV,
    tStart: sideSnap.loss.time[0],
    tEnd: sideSnap.loss.time[sideSnap.loss.time.length - 1],
    oppositeVgsCh: sideSnap.oppositeVgsChannelId ? byId.get(sideSnap.oppositeVgsChannelId) ?? null : null,
    pLossDirectCh: sideSnap.pLossDirectChannelId ? byId.get(sideSnap.pLossDirectChannelId) ?? null : null,
    avgFswHz: opts.avgFswHz ?? (sideSnap.loss.isPassiveBodyDiode ? sideSnap.loss.detectedFswHz ?? undefined : undefined),
    dutyCycle: opts.dutyCycle,
    deadTimeNs: opts.deadTimeNs,
    vsdV: opts.vsdV,
    eventParams: {
      windowMode: snapshot.windowMode,
      evalDeltaEossUj: opts.evalDeltaEossUj,
    },
    overrideOffEvent: offEv,
    overrideOnEvent: onEv,
    snapshotCondW: sideSnap.loss.pCondW,
    snapshotFreewheelW: sideSnap.loss.pFreewheelW,
    snapshotCycleCount: sideSnap.loss.completeCycleCount >= 1 ? sideSnap.loss.completeCycleCount : undefined,
  };

  return analyzeDoublePulseTest(vgsCh, vdsCh, idsCh, dptOpts);
}

export interface DptScopedTimeRangeResult {
  tStart?: number;
  tEnd?: number;
  regime: 'fixed_duty' | 'foc_elec_cycle';
  scopeLabel: string;
  pulseCount: number;
  elecFreqHz: number | null;
  warning?: string;
}

/**
 * Automatically scopes DPT pulse analysis by operating regime so DPT stays fast and focused
 * without processing an entire multi-cycle capture:
 *  - fixed_duty: first `maxPulses` (default 10) PWM pulses (rising & falling edges with edge margins).
 *  - foc_elec_cycle: strictly 1 complete electrical cycle (using IA or Hall zero-crossings).
 */
export function computeDptScopedTimeRange(opts: {
  vgsCh: WaveformChannel;
  regime: 'fixed_duty' | 'foc_elec_cycle';
  phaseCh?: WaveformChannel | null;
  hallCh?: WaveformChannel | null;
  oppositeVgsCh?: WaveformChannel | null;
  vdsCh?: WaveformChannel | null;
  maxPulses?: number;
}): DptScopedTimeRangeResult {
  const { vgsCh, regime, phaseCh, hallCh, oppositeVgsCh, vdsCh } = opts;
  const maxPulses = Math.max(1, Math.floor(opts.maxPulses ?? 10));

  // Choose pulse-slicing trigger channel: prefer vgsCh; if vgsCh is flat (always-OFF passive body diode),
  // gracefully fall back to oppositeVgsCh (e.g. HS PWM) or vdsCh transitions.
  const measureSpan = (ch: WaveformChannel | null | undefined): number => {
    if (!ch) return 0;
    const raw = getRawTimeAndValues(ch);
    const len = Math.min(raw.t.length, raw.v.length);
    if (len < 8) return 0;
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < len; i++) {
      const val = raw.v[i];
      if (!Number.isFinite(val)) continue;
      if (val < lo) lo = val;
      if (val > hi) hi = val;
    }
    return Number.isFinite(lo) && Number.isFinite(hi) ? hi - lo : 0;
  };

  let triggerCh = vgsCh;
  let triggerSuffix = '';
  if (measureSpan(vgsCh) <= 0.5) {
    if (oppositeVgsCh && measureSpan(oppositeVgsCh) > 1.0) {
      triggerCh = oppositeVgsCh;
      triggerSuffix = ' (互补门极同步)';
    } else if (vdsCh && measureSpan(vdsCh) > 1.5) {
      triggerCh = vdsCh;
      triggerSuffix = ' (Vds换流同步)';
    }
  }

  const { t, v } = getRawTimeAndValues(triggerCh);
  const n = Math.min(t.length, v.length);
  if (n < 8) {
    return {
      regime,
      scopeLabel: '波形采样点不足',
      pulseCount: 0,
      elecFreqHz: null,
    };
  }

  const sliceFirstNPulses = (limit: number, prefix: string): DptScopedTimeRangeResult => {
    const labelPrefix = `${prefix}${triggerSuffix}`;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (let i = 0; i < n; i++) {
      const val = v[i];
      if (!Number.isFinite(val)) continue;
      if (val < vMin) vMin = val;
      if (val > vMax) vMax = val;
    }
    const span = vMax - vMin;
    if (!(span > 0.5)) {
      return {
        tStart: t[0],
        tEnd: t[n - 1],
        regime,
        scopeLabel: `${labelPrefix} · 全长`,
        pulseCount: 0,
        elecFreqHz: null,
      };
    }
    const vMid = vMin + 0.5 * span;
    const vHi = vMid + 0.15 * span;
    const vLo = vMid - 0.15 * span;
    let state: 'low' | 'high' = v[0] >= vMid ? 'high' : 'low';
    const risingTimes: number[] = [];
    const fallingTimes: number[] = [];
    for (let i = 1; i < n; i++) {
      const val = v[i];
      if (!Number.isFinite(val)) continue;
      if (state === 'low' && val >= vHi) {
        risingTimes.push(t[i]);
        state = 'high';
      } else if (state === 'high' && val <= vLo) {
        fallingTimes.push(t[i]);
        state = 'low';
      }
    }

    const totalPulses = Math.min(risingTimes.length, fallingTimes.length);
    if (totalPulses === 0) {
      return {
        tStart: t[0],
        tEnd: t[n - 1],
        regime,
        scopeLabel: `${labelPrefix} · 全长`,
        pulseCount: 0,
        elecFreqHz: null,
      };
    }
    if (totalPulses <= limit && risingTimes.length <= limit + 1) {
      return {
        tStart: t[0],
        tEnd: t[n - 1],
        regime,
        scopeLabel: `${labelPrefix} · 共 ${totalPulses} 脉冲 (≤${limit})`,
        pulseCount: totalPulses,
        elecFreqHz: null,
      };
    }

    // Estimate nominal PWM period from detected rising edges
    const periods: number[] = [];
    for (let k = 1; k < Math.min(risingTimes.length, limit + 3); k++) {
      const p = risingTimes[k] - risingTimes[k - 1];
      if (p > 0) periods.push(p);
    }
    periods.sort((a, b) => a - b);
    const nomPeriod = periods.length > 0 ? periods[periods.length >> 1] : (t[n - 1] - t[0]) / Math.max(1, totalPulses);

    // Pair first `limit` full pulses: start slightly before 1st rising edge, end slightly after limit-th falling edge (after 1st rising edge)
    const firstRise = risingTimes[0];
    const fallsAfterFirstRise = fallingTimes.filter((tf) => tf > firstRise);
    const targetCount = Math.min(limit, fallsAfterFirstRise.length);
    const lastFall = targetCount > 0 ? fallsAfterFirstRise[targetCount - 1] : fallingTimes[Math.min(limit - 1, fallingTimes.length - 1)];
    // Cap end before the next rising edge (if any) so we never include pulse #(limit+1)
    const nextRiseIdx = risingTimes.findIndex((tr) => tr > lastFall);
    const nextRise = nextRiseIdx >= 0 ? risingTimes[nextRiseIdx] : t[n - 1];

    const preMargin = Math.min(0.25 * nomPeriod, Math.max(0, firstRise - t[0]));
    const postGap = Math.max(0, nextRise - lastFall);
    const postMargin = nextRiseIdx >= 0 ? 0.45 * postGap : Math.min(0.35 * nomPeriod, Math.max(0, t[n - 1] - lastFall));

    const tStart = Math.max(t[0], firstRise - preMargin);
    const tEnd = Math.min(t[n - 1], lastFall + postMargin);
    return {
      tStart,
      tEnd,
      regime,
      scopeLabel: `${prefix} · 自动截取前 ${targetCount} 脉冲`,
      pulseCount: targetCount,
      elecFreqHz: null,
    };
  };

  if (regime === 'fixed_duty') {
    return sliceFirstNPulses(maxPulses, '固定占空比');
  }

  // FOC variable-duty mode: strictly 1 complete electrical cycle
  let elecInfo: ElectricalCycleWindowDetection | null = null;
  if (phaseCh) {
    elecInfo = detectCompleteElectricalCycleWindow(phaseCh, 'phase_current');
  }
  if ((!elecInfo || !elecInfo.detected) && hallCh && phaseCh) {
    elecInfo = detectCompleteElectricalCycleWindow(hallCh, 'hall');
  }

  if (elecInfo && elecInfo.detected && elecInfo.completeCycles >= 1 && elecInfo.elecFreqHz && elecInfo.elecFreqHz > 0) {
    const oneTe = 1 / elecInfo.elecFreqHz;
    const tStart = Math.max(t[0], elecInfo.tStart);
    const tEnd = Math.min(t[n - 1], elecInfo.tEnd, tStart + oneTe);
    return {
      tStart,
      tEnd,
      regime,
      scopeLabel: `FOC 变占空比 · 自动截取 1 个电周期 (fe≈${elecInfo.elecFreqHz.toFixed(1)} Hz)`,
      pulseCount: 0,
      elecFreqHz: elecInfo.elecFreqHz,
    };
  }

  // Fallback when IA is unmapped or waveform has < 1 electrical cycle: slice first 10 pulses with clear warning
  const fb = sliceFirstNPulses(maxPulses, 'FOC 回退');
  return {
    ...fb,
    warning: phaseCh
      ? 'FOC 工况未在相电流波形中检测到完整 1 个电周期，DPT 已自动回退为截取前 10 个脉冲。'
      : 'FOC 工况未映射相电流 IA，DPT 已自动回退为截取前 10 个脉冲（如需按 1 个电周期分析，请先在顶部映射 IA）。',
  };
}

export interface PulseDutySummary {
  avgDutyPct: number | null;
  minDutyPct: number | null;
  maxDutyPct: number | null;
  selectedPulseDutyPct: number | null;
  isVariableDuty: boolean;
  pulseCount: number;
}

/**
 * Computes per-pulse duty cycles from a `MosWaveformLossResult`, returning both the
 * sweep range (min/max) and the exact duty cycle of the currently inspected pulse.
 */
export function computePulseDutySummary(
  loss: MosWaveformLossResult | null | undefined,
  selectedOnEventId: number | null,
  selectedOffEventId: number | null
): PulseDutySummary {
  if (!loss || !loss.valid || loss.events.length < 2) {
    return {
      avgDutyPct: null,
      minDutyPct: null,
      maxDutyPct: null,
      selectedPulseDutyPct: null,
      isVariableDuty: false,
      pulseCount: 0,
    };
  }

  const onEvents = loss.events
    .filter((e) => e.type === 'turn_on')
    .sort((a, b) => a.tGateCross - b.tGateCross);
  const offEvents = loss.events
    .filter((e) => e.type === 'turn_off')
    .sort((a, b) => a.tGateCross - b.tGateCross);

  if (onEvents.length === 0 || offEvents.length === 0) {
    return {
      avgDutyPct: null,
      minDutyPct: null,
      maxDutyPct: null,
      selectedPulseDutyPct: null,
      isVariableDuty: false,
      pulseCount: 0,
    };
  }

  const nomPeriod =
    loss.detectedFswHz && loss.detectedFswHz > 0
      ? 1 / loss.detectedFswHz
      : onEvents.length >= 2
        ? (onEvents[onEvents.length - 1].tGateCross - onEvents[0].tGateCross) / (onEvents.length - 1)
        : 0;

  if (!(nomPeriod > 0)) {
    return {
      avgDutyPct: null,
      minDutyPct: null,
      maxDutyPct: null,
      selectedPulseDutyPct: null,
      isVariableDuty: false,
      pulseCount: 0,
    };
  }

  const duties: Array<{ onId: number; offId: number; dutyPct: number }> = [];
  let offCursor = 0;
  for (let i = 0; i < onEvents.length; i++) {
    const onEv = onEvents[i];
    const nextOnT = i + 1 < onEvents.length ? onEvents[i + 1].tGateCross : onEv.tGateCross + nomPeriod;
    const localPeriod = nextOnT - onEv.tGateCross;
    const effPeriod = localPeriod > 0.5 * nomPeriod && localPeriod < 1.5 * nomPeriod ? localPeriod : nomPeriod;
    while (offCursor < offEvents.length && offEvents[offCursor].tGateCross <= onEv.tGateCross) {
      offCursor++;
    }
    if (offCursor >= offEvents.length) break;
    const offEv = offEvents[offCursor];
    const ton = offEv.tGateCross - onEv.tGateCross;
    if (ton > 0 && ton < effPeriod * 1.02) {
      const dutyPct = Math.max(0, Math.min(100, (ton / effPeriod) * 100));
      duties.push({ onId: onEv.id, offId: offEv.id, dutyPct });
    }
  }

  if (duties.length === 0) {
    return {
      avgDutyPct: null,
      minDutyPct: null,
      maxDutyPct: null,
      selectedPulseDutyPct: null,
      isVariableDuty: false,
      pulseCount: 0,
    };
  }

  let minD = Infinity;
  let maxD = -Infinity;
  let sumD = 0;
  for (const d of duties) {
    if (d.dutyPct < minD) minD = d.dutyPct;
    if (d.dutyPct > maxD) maxD = d.dutyPct;
    sumD += d.dutyPct;
  }

  const matched =
    duties.find((d) => selectedOnEventId !== null && d.onId === selectedOnEventId) ??
    duties.find((d) => selectedOffEventId !== null && d.offId === selectedOffEventId) ??
    duties[0];

  return {
    avgDutyPct: sumD / duties.length,
    minDutyPct: minD,
    maxDutyPct: maxD,
    selectedPulseDutyPct: matched.dutyPct,
    isVariableDuty: maxD - minD > 3.0,
    pulseCount: duties.length,
  };
}

