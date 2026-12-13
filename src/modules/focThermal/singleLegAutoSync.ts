/**
 * WAVE-Test Single-Leg Auto-Sync & DPT Centering Helpers
 *
 * Pure, deterministic TypeScript module that:
 * 1. Computes strictly symmetric visual view bounds for DPT Turn-Off / Turn-On preview
 *    windows centered on the geometric midpoint of the shaded energy integration region.
 * 2. Resolves all auto-fillable Tab 4 ("单桥臂功耗") parameters from live upstream
 *    sources in priority order:
 *      Tab 5 (DPT) -> Tab 2 (Waveform Loss) -> Active Scope Waveform Channels
 *    while preserving clear provenance tags and never guessing unobservable FOC parameters
 *    (such as Id_pk, power factor angle phi, user-given Tj_HS/Tj_LS, or Rg).
 */

import type { WaveformChannel } from '../../types/models';
import type { DptAnalysisResult } from '../dptAnalyzer';
import type { MosWaveformLossResult } from '../mosWaveformLoss';
import {
  extractLtspiceMosPrefillFromChannels,
  type HalfBridgeTempSweepRow,
  type LtspicePrefillResult,
} from './ltspiceMosPrefill';
import type { HalfBridgeWaveformCalibration, SingleLegPhase } from './singleLegLoss';
import { autoMatchGlobalChannelMap, type GlobalChannelMapState } from '../thermalChannelMatcher';
import { extractMotorToolDerivedParams, type MotorToolDerivedParams } from './motorToolReuse';

export interface CenteredDptViewRange {
  tMid: number;
  halfView: number;
  tView0: number;
  tView1: number;
  tSpan: number;
  /** Normalized [0..1] left edge of shaded integration window inside plot area. */
  shadeStartFrac: number;
  /** Normalized [0..1] right edge of shaded integration window inside plot area. */
  shadeEndFrac: number;
}

/**
 * Centers the DPT preview time axis strictly on the geometric midpoint of the shaded
 * energy integration window [startTime, endTime] so left and right context margins
 * are 1:1 symmetric regardless of asymmetric switching tails or power centroid skew.
 */
export function computeCenteredDptViewRange(
  startTime: number,
  endTime: number
): CenteredDptViewRange {
  const s = Number.isFinite(startTime) ? startTime : 0;
  const e = Number.isFinite(endTime) && endTime >= s ? endTime : s + 20e-9;
  const winDur = Math.max(20e-9, e - s);
  const tMid = 0.5 * (s + e);
  // Window occupies ~36% of total horizontal width (~32% symmetric margin on left and right)
  const halfView = Math.max(1.4 * winDur, 60e-9);
  const tView0 = tMid - halfView;
  const tView1 = tMid + halfView;
  const tSpan = Math.max(1e-12, tView1 - tView0);
  return {
    tMid,
    halfView,
    tView0,
    tView1,
    tSpan,
    shadeStartFrac: (s - tView0) / tSpan,
    shadeEndFrac: (e - tView0) / tSpan,
  };
}

export interface DptPowerSamplePoint {
  t: number;
  p: number;
}

/**
 * Builds the exact piecewise-linear instantaneous power polyline P(t) = Vds(t)*Ids(t) clipped
 * strictly to [tStart, tEnd], inserting exact linearly interpolated boundary knots at tStart,
 * tEnd, and any zero-crossings inside [tStart, tEnd]. This ensures shaded E+/E- polygons align
 * flush with the integration boundary lines even on sparse variable-timestep LTspice waveforms.
 */
export function buildDptBoundaryPowerPoints(
  time: ArrayLike<number>,
  vds: ArrayLike<number>,
  ids: ArrayLike<number>,
  tStart: number,
  tEnd: number,
  maxInteriorPoints = 600
): DptPowerSamplePoint[] {
  const n = Math.min(time.length, vds.length, ids.length);
  if (n < 2 || !Number.isFinite(tStart) || !Number.isFinite(tEnd) || tEnd <= tStart) {
    return [];
  }

  const findFirstAtOrAfter = (target: number): number => {
    let l = 0;
    let r = n - 1;
    while (l < r) {
      const m = (l + r) >> 1;
      if (time[m] < target) l = m + 1;
      else r = m;
    }
    return l;
  };

  const interpPowerAt = (targetT: number): number => {
    if (targetT <= time[0]) return vds[0] * ids[0];
    if (targetT >= time[n - 1]) return vds[n - 1] * ids[n - 1];
    const idx = findFirstAtOrAfter(targetT);
    const t1 = time[idx];
    const p1 = vds[idx] * ids[idx];
    if (idx === 0 || Math.abs(t1 - targetT) <= 1e-18) return p1;
    const t0 = time[idx - 1];
    const p0 = vds[idx - 1] * ids[idx - 1];
    const dt = t1 - t0;
    if (dt <= 0) return p1;
    const frac = Math.max(0, Math.min(1, (targetT - t0) / dt));
    return p0 + frac * (p1 - p0);
  };

  const rawPts: DptPowerSamplePoint[] = [];
  rawPts.push({ t: tStart, p: interpPowerAt(tStart) });

  const idxStart = findFirstAtOrAfter(tStart);
  const idxEnd = findFirstAtOrAfter(tEnd);
  const firstInterior = time[idxStart] > tStart ? idxStart : idxStart + 1;
  const lastInterior = time[idxEnd] < tEnd ? idxEnd : idxEnd - 1;

  if (lastInterior >= firstInterior) {
    const count = lastInterior - firstInterior + 1;
    const stride = count > maxInteriorPoints ? Math.max(1, Math.floor(count / maxInteriorPoints)) : 1;
    for (let i = firstInterior; i <= lastInterior; i += stride) {
      rawPts.push({ t: time[i], p: vds[i] * ids[i] });
    }
    if ((lastInterior - firstInterior) % stride !== 0) {
      rawPts.push({ t: time[lastInterior], p: vds[lastInterior] * ids[lastInterior] });
    }
  }

  rawPts.push({ t: tEnd, p: interpPowerAt(tEnd) });

  // Insert exact zero-crossings so E+ (above 0) and E- (below 0) fills never bleed across 0 W
  const out: DptPowerSamplePoint[] = [rawPts[0]];
  for (let i = 1; i < rawPts.length; i++) {
    const prev = rawPts[i - 1];
    const curr = rawPts[i];
    if ((prev.p > 0 && curr.p < 0) || (prev.p < 0 && curr.p > 0)) {
      const dp = curr.p - prev.p;
      if (Math.abs(dp) > 1e-18) {
        const frac = -prev.p / dp;
        const tz = prev.t + frac * (curr.t - prev.t);
        if (tz > prev.t && tz < curr.t) {
          out.push({ t: tz, p: 0 });
        }
      }
    }
    out.push(curr);
  }
  return out;
}

export type SingleLegAutoFieldKey =
  | 'vBusV'
  | 'fswKhz'
  | 'tDeadNs'
  | 'vsdV'
  | 'eSwUj'
  | 'qRrNc'
  | 'eossUj'
  | 'vRefV'
  | 'iRefA'
  | 'qrrIrefA'
  | 'vgsHighV'
  | 'rds25RefVgsV'
  | 'rdsOn25Mohm'
  | 'alphaPctPerC'
  | 'phaseCurrentPeakA'
  | 'iqPeakA'
  | 'idPeakA'
  | 'feHz'
  | 'modDepthM';

export type SingleLegAutoSourceKind =
  | 'dpt_direct'
  | 'dpt_lut'
  | 'dpt_estimated'
  | 'loss_direct'
  | 'loss_estimated'
  | 'scope_direct'
  | 'scope_estimated';

/** Unified four-category provenance taxonomy shared across Rds25, alpha, and all prefill fields. */
export type UnifiedProvenanceCategory = 'waveform' | 'temp_sweep' | 'device_config' | 'manual';

export const UNIFIED_PROVENANCE_LABEL: Record<UnifiedProvenanceCategory, string> = {
  waveform: '波形提取',
  temp_sweep: '温扫拟合',
  device_config: '器件配置',
  manual: '手填',
};

export interface SingleLegAutoField {
  key: SingleLegAutoFieldKey;
  value: number;
  formatted: string;
  sourceKind: SingleLegAutoSourceKind;
  /** Unified 4-category provenance ('waveform' | 'temp_sweep' | 'device_config' | 'manual'). */
  provenanceCategory: UnifiedProvenanceCategory;
  /** Short unified badge label ('波形提取' | '温扫拟合' | '器件配置' | '手填'). */
  badgeLabel: string;
  /** Full hover explanation describing exact origin & calculation basis. */
  tooltip: string;
  /** True when the value is directly measured rather than estimated/fallback. */
  isDirect: boolean;
}

export interface SingleLegAutoSyncInput {
  dptResult?: DptAnalysisResult | null;
  dptLutActive?: boolean;
  dptLutCount?: number;
  dptOverrides?: {
    avgFswHz?: number;
    measuredFswKhz?: number | null;
    deadTimeNs?: number;
    vsdV?: number;
  };
  lossWaveformResult?: MosWaveformLossResult | null;
  lossEossUj?: number | null;
  scopeChannels?: Record<string, WaveformChannel> | null;
  scopeDrawOrder?: string[];
  existingDptLutActive?: boolean;
  globalMap?: GlobalChannelMapState | null;
  selectedPhase?: SingleLegPhase;
  rotorAngleOffsetDeg?: number;
}

export interface SingleLegAutoSyncResult {
  fields: Partial<Record<SingleLegAutoFieldKey, SingleLegAutoField>>;
  rdsCurveJson: string | null;
  rdsCurveTooltip: string | null;
  /** True when Esw comes from port/DPT measurement that already includes Qrr & reactive Eoss cancellation. */
  eonIncludesQrrRecommended: boolean | null;
  eossIncludedRecommended: boolean | null;
  /** True when Rds25 was directly measured at 25°C from multi-temp sweep. */
  rdsConfirmedRecommended: boolean;
  sweepRows: HalfBridgeTempSweepRow[];
  waveformCalibration: HalfBridgeWaveformCalibration | null;
  motorTools: MotorToolDerivedParams | null;
  sourceChips: string[];
}

export interface PhaseEnvelopeEstimate {
  iPeakA: number | null;
  iRmsA: number | null;
  feHz: number | null;
  isMultiCycleElectrical: boolean;
  cyclesObserved: number;
  channelName: string;
}

function isCurrentChannel(ch: WaveformChannel): boolean {
  const u = (ch.unit || '').trim();
  const name = ch.name || '';
  if (/^(A|mA|kA|uA|µA)$/i.test(u)) return true;
  if (/^I\(/i.test(name) || /\b(Id|Ids|Iph|Ia|Ib|Ic|I_?a|I_?b|I_?c|I_?load)\b/i.test(name)) {
    return !/^(V|mV|kV|W|mW|°C|℃|C|s|ms|us|ns)$/i.test(u);
  }
  return false;
}

function currentUnitScaleToA(unit: string): number {
  const u = (unit || '').trim();
  if (u === 'mA') return 1e-3;
  if (u === 'uA' || u === 'µA') return 1e-6;
  if (u === 'kA') return 1e3;
  return 1;
}

/**
 * Inspects scope current channels to detect either:
 * - A multi-cycle low-frequency motor phase current (extracting fundamental peak Iq_pk & electrical frequency fe), OR
 * - A short PWM / switching capture (extracting peak load current as an estimated reference only, without fabricating fe).
 */
export function estimatePhaseCurrentEnvelope(
  channels: Record<string, WaveformChannel> | null | undefined,
  drawOrder: string[] = []
): PhaseEnvelopeEstimate | null {
  if (!channels) return null;
  const ordered = drawOrder.length > 0 ? drawOrder.map((id) => channels[id]).filter(Boolean) : Object.values(channels);
  const currentChs = ordered.filter((ch) => ch && ch.t.length >= 16 && isCurrentChannel(ch));
  if (currentChs.length === 0) return null;

  // Prefer explicit phase-current channel names (Ia/Ib/Ic/Iph/I_phase) over switch drain currents (Id/Ids)
  const phasePref =
    currentChs.find((ch) => /\b(I_?ph|I_?phase|I_?[abc]|I\(L|I_?motor|I_?out)\b/i.test(ch.name)) ??
    currentChs[0];

  const t = phasePref.t;
  const v = phasePref.v;
  const n = Math.min(t.length, v.length);
  if (n < 16) return null;

  const scale = currentUnitScaleToA(phasePref.unit);
  const t0 = t[0];
  const t1 = t[n - 1];
  const dur = t1 - t0;
  if (!Number.isFinite(dur) || dur <= 0) return null;

  // Compute robust RMS, peak (99.5th percentile of |I| to ignore tiny switching spikes), and mean
  let sumSq = 0;
  let sum = 0;
  let validCount = 0;
  const step = Math.max(1, Math.floor(n / 4000));
  const absSamples: number[] = [];
  for (let i = 0; i < n; i += step) {
    const val = v[i] * scale;
    if (!Number.isFinite(val)) continue;
    sum += val;
    sumSq += val * val;
    absSamples.push(Math.abs(val));
    validCount++;
  }
  if (validCount < 8) return null;

  const mean = sum / validCount;
  const iRms = Math.sqrt(sumSq / validCount);
  absSamples.sort((a, b) => a - b);
  const p995 = absSamples[Math.min(absSamples.length - 1, Math.floor(absSamples.length * 0.995))];
  if (!Number.isFinite(p995) || p995 < 0.05) return null;

  // Resample onto a 512-bin uniform grid and smooth with moving average to strip PWM ripple
  // before testing for bipolar sinusoidal electrical cycles.
  const bins = 512;
  const binSum = new Float64Array(bins);
  const binCnt = new Uint32Array(bins);
  for (let i = 0; i < n; i++) {
    const val = v[i] * scale;
    if (!Number.isFinite(val)) continue;
    const bi = Math.min(bins - 1, Math.max(0, Math.floor(((t[i] - t0) / dur) * bins)));
    binSum[bi] += val;
    binCnt[bi]++;
  }
  const grid = new Float64Array(bins);
  let lastVal = mean;
  for (let b = 0; b < bins; b++) {
    if (binCnt[b] > 0) {
      lastVal = binSum[b] / binCnt[b];
    }
    grid[b] = lastVal;
  }

  // Smooth over ~9 bins (~1.8% of total window) to filter PWM carrier ripple
  const smooth = new Float64Array(bins);
  const halfK = 4;
  for (let b = 0; b < bins; b++) {
    let s = 0;
    let c = 0;
    for (let k = -halfK; k <= halfK; k++) {
      const idx = b + k;
      if (idx >= 0 && idx < bins) {
        s += grid[idx];
        c++;
      }
    }
    smooth[b] = c > 0 ? s / c : grid[b];
  }

  let sMin = Infinity;
  let sMax = -Infinity;
  for (let b = 0; b < bins; b++) {
    if (smooth[b] < sMin) sMin = smooth[b];
    if (smooth[b] > sMax) sMax = smooth[b];
  }

  // Only treat as AC electrical phase current if waveform actually crosses zero symmetrically
  // (both significant positive and negative lobes) and duration >= 1 ms (fe <= ~2 kHz electrical).
  const isBipolar = sMax > 0.25 * p995 && sMin < -0.25 * p995 && dur >= 1e-3;
  let feHz: number | null = null;
  let cyclesObserved = 0;

  if (isBipolar) {
    const hyst = 0.15 * Math.max(sMax, -sMin);
    const risingZeroTimes: number[] = [];
    let state: -1 | 0 | 1 = smooth[0] > hyst ? 1 : smooth[0] < -hyst ? -1 : 0;
    const dtBin = dur / bins;
    for (let b = 1; b < bins; b++) {
      if (state <= 0 && smooth[b] > hyst) {
        // Refine zero crossing backwards from b
        let z = b;
        while (z > 0 && smooth[z] > 0) z--;
        risingZeroTimes.push(t0 + (z + 0.5) * dtBin);
        state = 1;
      } else if (state >= 0 && smooth[b] < -hyst) {
        state = -1;
      }
    }
    if (risingZeroTimes.length >= 2) {
      const periods: number[] = [];
      for (let i = 1; i < risingZeroTimes.length; i++) {
        const dt = risingZeroTimes[i] - risingZeroTimes[i - 1];
        if (dt > 0) periods.push(dt);
      }
      periods.sort((a, b) => a - b);
      const medT = periods[Math.floor(periods.length / 2)];
      if (medT > 0) {
        const candFe = 1 / medT;
        cyclesObserved = dur / medT;
        // Sanity check: motor electrical fundamental is typically 0.5 Hz .. 2500 Hz
        if (candFe >= 0.5 && candFe <= 2500 && cyclesObserved >= 1.4) {
          feHz = candFe;
        }
      }
    }
  }

  const iPeak = feHz !== null ? Math.max(sMax, -sMin) : p995;

  return {
    iPeakA: iPeak,
    iRmsA: iRms,
    feHz,
    isMultiCycleElectrical: feHz !== null,
    cyclesObserved,
    channelName: phasePref.name,
  };
}

function fmtByKey(key: SingleLegAutoFieldKey, v: number): string {
  switch (key) {
    case 'rdsOn25Mohm':
      return v.toFixed(3);
    case 'alphaPctPerC':
    case 'vsdV':
      return v.toFixed(3);
    case 'tDeadNs':
      return Math.round(v).toString();
    case 'fswKhz':
    case 'vBusV':
    case 'eSwUj':
    case 'eossUj':
    case 'vgsHighV':
    case 'rds25RefVgsV':
    case 'modDepthM':
      return v.toFixed(2);
    case 'qRrNc':
    case 'vRefV':
    case 'iRefA':
    case 'qrrIrefA':
    case 'phaseCurrentPeakA':
    case 'iqPeakA':
    case 'idPeakA':
    case 'feHz':
      return v.toFixed(1);
    default:
      return v.toFixed(2);
  }
}

function setField(
  fields: Partial<Record<SingleLegAutoFieldKey, SingleLegAutoField>>,
  key: SingleLegAutoFieldKey,
  value: number,
  sourceKind: SingleLegAutoSourceKind,
  provenanceCategory: UnifiedProvenanceCategory,
  tooltip: string,
  isDirect: boolean,
  overwrite: boolean = false
): void {
  if (!Number.isFinite(value)) return;
  if (!overwrite && fields[key]) return;
  fields[key] = {
    key,
    value,
    formatted: fmtByKey(key, value),
    sourceKind,
    provenanceCategory,
    badgeLabel: UNIFIED_PROVENANCE_LABEL[provenanceCategory],
    tooltip,
    isDirect,
  };
}

/**
 * Resolves all auto-fillable Tab 4 Single-Leg parameters by fusing:
 * 1. Tab 5 DPT analysis results & overrides (highest priority for Esw, Qrr, Vref, Iref, Vbus, Vgs,on)
 * 2. Tab 2 Waveform Loss results (vBus, fsw, per-cycle Esw, Vgs,on, Eoss)
 * 3. Current Scope Waveform Channels (LTspice multi-temp prefill + phase current envelope)
 */
export function resolveSingleLegAutoSync(input: SingleLegAutoSyncInput): SingleLegAutoSyncResult {
  const fields: Partial<Record<SingleLegAutoFieldKey, SingleLegAutoField>> = {};
  const sourceChips: string[] = [];
  let rdsCurveJson: string | null = null;
  let rdsCurveTooltip: string | null = null;
  let eonIncludesQrrRecommended: boolean | null = null;
  let eossIncludedRecommended: boolean | null = null;
  let rdsConfirmedRecommended = false;
  let sweepRows: HalfBridgeTempSweepRow[] = [];
  let waveformCalibration: HalfBridgeWaveformCalibration | null = null;
  let motorTools: MotorToolDerivedParams | null = null;

  // --- Layer 3 (Base): Scope Waveform Channels via LTspice Prefill + Motor Tool Reuse ---
  let scopePrefill: LtspicePrefillResult | null = null;
  if (input.scopeChannels && Object.keys(input.scopeChannels).length > 0) {
    try {
      const orderedChs =
        input.scopeDrawOrder && input.scopeDrawOrder.length > 0
          ? input.scopeDrawOrder.map((id) => input.scopeChannels![id]).filter(Boolean)
          : Object.values(input.scopeChannels);
      scopePrefill = extractLtspiceMosPrefillFromChannels(orderedChs, {});
    } catch {
      scopePrefill = null;
    }
  }

  if (scopePrefill) {
    sweepRows = scopePrefill.sweepRows;
    waveformCalibration = scopePrefill.waveformCalibration;
    let scopeDirectHits = 0;

    const mapFromPrefill = (
      pKey: keyof LtspicePrefillResult['fields'],
      targetKey: SingleLegAutoFieldKey,
      allowEstimated: boolean
    ) => {
      const f = scopePrefill!.fields[pKey];
      if (!f || typeof f.value !== 'number' || !Number.isFinite(f.value)) return;
      if (f.status === 'missing') return;
      if (f.status === 'estimated' && !allowEstimated) return;
      const isDirect = f.status === 'direct';
      if (isDirect) scopeDirectHits++;
      const isTempSweepFit =
        scopePrefill!.sweepRows.length >= 2 && (pKey === 'rdsOn25Mohm' || pKey === 'alphaPctPerC');
      const category: UnifiedProvenanceCategory = isTempSweepFit ? 'temp_sweep' : 'waveform';
      setField(
        fields,
        targetKey,
        f.value,
        isDirect ? 'scope_direct' : 'scope_estimated',
        category,
        f.tooltipDetail,
        isDirect
      );
    };

    mapFromPrefill('vBusV', 'vBusV', false);
    mapFromPrefill('fswKhz', 'fswKhz', false);
    mapFromPrefill('tDeadNs', 'tDeadNs', false);
    mapFromPrefill('vsdV', 'vsdV', false);
    mapFromPrefill('vgsHighV', 'vgsHighV', false);
    mapFromPrefill('rdsOn25Mohm', 'rdsOn25Mohm', true);
    mapFromPrefill('alphaPctPerC', 'alphaPctPerC', true);
    mapFromPrefill('eSwUj', 'eSwUj', true);
    mapFromPrefill('qRrNc', 'qRrNc', true);

    if (fields.vgsHighV) {
      setField(
        fields,
        'rds25RefVgsV',
        fields.vgsHighV.value,
        fields.vgsHighV.sourceKind,
        fields.vgsHighV.provenanceCategory,
        `与当前波形实测导通栅压 Vgs,on=${fields.vgsHighV.formatted} V 自动对齐。`,
        fields.vgsHighV.isDirect
      );
    }

    if (scopePrefill.fields.rdsOn25Mohm?.status === 'direct') {
      rdsConfirmedRecommended = true;
    }

    if (scopePrefill.rdsCurveJson) {
      rdsCurveJson = scopePrefill.rdsCurveJson;
      rdsCurveTooltip = scopePrefill.fields.rdsTempCurve?.tooltipDetail ?? '由多温度波形自动归一化提取 Rds(Tj) 曲线。';
    }

    if (fields.eSwUj) {
      eonIncludesQrrRecommended = true;
      eossIncludedRecommended = true;
    }

    // Extract reference Vref/Iref from scope sweep rows if available
    if (scopePrefill.sweepRows.length > 0) {
      const refRow = scopePrefill.sweepRows[0];
      if (refRow.vBusV !== null && refRow.vBusV > 1) {
        setField(
          fields,
          'vRefV',
          refRow.vBusV,
          'scope_direct',
          'waveform',
          `取自当前波形稳态母线 Vbus=${refRow.vBusV.toFixed(1)} V 作为开关能量参考电压 Vref。`,
          true
        );
      }
      if (refRow.iLoadEstA !== null && refRow.iLoadEstA > 0.5) {
        setField(
          fields,
          'iRefA',
          refRow.iLoadEstA,
          'scope_estimated',
          'waveform',
          `取自当前波形导通电流 ${refRow.iLoadEstA.toFixed(1)} A 作为开关能量参考电流 Iref。`,
          false
        );
        setField(
          fields,
          'qrrIrefA',
          refRow.iLoadEstA,
          'scope_estimated',
          'waveform',
          `取自当前波形导通电流 ${refRow.iLoadEstA.toFixed(1)} A 作为 Qr 参考电流。`,
          false
        );
      }
    }

    if (scopeDirectHits > 0) {
      sourceChips.push(`示波器波形 (${scopeDirectHits} 项提取)`);
    }
  }

  // Reuse existing Motor Tools: Selected Phase / Clarke |I_ab|, Park Id/Iq (only with independent rotor angle),
  // BLDC dual-gate interpolated dead-time (HS->LS & LS->HS), and Hall complete-cycle electrical frequency.
  if (input.scopeChannels && Object.keys(input.scopeChannels).length > 0) {
    try {
      const effectiveGlobalMap =
        input.globalMap ?? autoMatchGlobalChannelMap(Object.values(input.scopeChannels));
      motorTools = extractMotorToolDerivedParams({
        channels: input.scopeChannels,
        globalMap: effectiveGlobalMap,
        selectedPhase: input.selectedPhase ?? 'A',
        rotorAngleOffsetDeg: input.rotorAngleOffsetDeg ?? 0,
      });
    } catch {
      motorTools = null;
    }
  }

  if (motorTools) {
    if (motorTools.phaseCurrentPeakA !== null && motorTools.phaseCurrentPeakA > 0.1) {
      setField(
        fields,
        'phaseCurrentPeakA',
        motorTools.phaseCurrentPeakA,
        'scope_direct',
        'waveform',
        motorTools.phaseCurrentTooltip || '由相电流 / Clarke 变换自动提取相电流峰值。',
        true,
        true
      );
    }
    if (motorTools.iqPeakA !== null) {
      setField(
        fields,
        'iqPeakA',
        motorTools.iqPeakA,
        'scope_direct',
        'waveform',
        motorTools.dqTooltip || '由三相电流 + 独立转子电角度 θe 经 Park 变换测得 Iq。',
        true,
        true
      );
    }
    if (motorTools.idPeakA !== null) {
      setField(
        fields,
        'idPeakA',
        motorTools.idPeakA,
        'scope_direct',
        'waveform',
        motorTools.dqTooltip || '由三相电流 + 独立转子电角度 θe 经 Park 变换测得 Id。',
        true,
        true
      );
    }
    if (motorTools.feHz !== null && motorTools.feHz > 0.1) {
      setField(
        fields,
        'feHz',
        motorTools.feHz,
        'scope_direct',
        'waveform',
        motorTools.feTooltip || '由 Hall 解码 / 完整电周期相电流自动测得基波电频率 fe。',
        true,
        true
      );
    }
    if (motorTools.tDeadAvgNs !== null && motorTools.tDeadAvgNs >= 0) {
      setField(
        fields,
        'tDeadNs',
        motorTools.tDeadAvgNs,
        'scope_direct',
        'waveform',
        motorTools.tDeadTooltip || '由双门极门限交点插值自动测得死区时间。',
        true,
        true
      );
    }
    if (motorTools.fswKhz !== null && motorTools.fswKhz > 0.1) {
      setField(
        fields,
        'fswKhz',
        motorTools.fswKhz,
        'scope_direct',
        'waveform',
        motorTools.fswTooltip || '由门极切换周期自动测得 PWM 开关频率 f_sw。',
        true,
        false
      );
    }
  }

  // Fallback phase current envelope from scope channels: ALWAYS fills phaseCurrentPeakA (never Iq!).
  const env = estimatePhaseCurrentEnvelope(input.scopeChannels, input.scopeDrawOrder);
  if (env && env.iPeakA !== null && env.iPeakA > 0.2) {
    if (!fields.phaseCurrentPeakA) {
      setField(
        fields,
        'phaseCurrentPeakA',
        env.iPeakA,
        env.isMultiCycleElectrical ? 'scope_direct' : 'scope_estimated',
        'waveform',
        env.isMultiCycleElectrical
          ? `由通道 ${env.channelName} 跨 ${env.cyclesObserved.toFixed(1)} 个电周期测得相电流峰值 ${env.iPeakA.toFixed(1)} A（RMS=${env.iRmsA?.toFixed(1)} A）。未提供独立转子电角度时，不自动写入 Iq。`
          : `由通道 ${env.channelName} 短窗口测得负载电流峰值 ${env.iPeakA.toFixed(1)} A（填入相电流峰值参考；需独立转子电角度才可计算 Iq/Id）。`,
        env.isMultiCycleElectrical
      );
    }
    if (!fields.feHz && env.feHz !== null && env.isMultiCycleElectrical) {
      setField(
        fields,
        'feHz',
        env.feHz,
        'scope_direct',
        'waveform',
        `由通道 ${env.channelName} 过零周期（${env.cyclesObserved.toFixed(1)} 周期）测得电频率 fe=${env.feHz.toFixed(1)} Hz。`,
        true
      );
    }
  }

  // --- Layer 2: Tab 2 Waveform Loss Analysis ---
  const loss = input.lossWaveformResult;
  if (loss && loss.valid) {
    sourceChips.push(`损耗页 (${loss.completeCycleCount} 周期)`);
    if (loss.vBusSteadyV > 1) {
      setField(
        fields,
        'vBusV',
        loss.vBusSteadyV,
        'loss_direct',
        'waveform',
        `来自损耗页波形测得的稳态母线 Vbus=${loss.vBusSteadyV.toFixed(2)} V。`,
        true,
        true
      );
      setField(
        fields,
        'vRefV',
        loss.vBusSteadyV,
        'loss_direct',
        'waveform',
        `来自损耗页稳态母线 Vbus=${loss.vBusSteadyV.toFixed(1)} V。`,
        true,
        true
      );
    }
    if (loss.detectedFswHz !== null && loss.detectedFswHz > 100) {
      setField(
        fields,
        'fswKhz',
        loss.detectedFswHz / 1e3,
        'loss_direct',
        'waveform',
        `来自损耗页整周期扫描测得的开关频率 f_sw=${(loss.detectedFswHz / 1e3).toFixed(2)} kHz。`,
        true,
        true
      );
    }
    if (loss.vgsHighV > 2) {
      setField(
        fields,
        'vgsHighV',
        loss.vgsHighV,
        'loss_direct',
        'waveform',
        `来自 Tab 2 损耗页实测门极高电平 Vgs,on=${loss.vgsHighV.toFixed(2)} V。`,
        true,
        true
      );
      setField(
        fields,
        'rds25RefVgsV',
        loss.vgsHighV,
        'loss_direct',
        'waveform',
        `与 Tab 2 实测导通栅压 Vgs,on=${loss.vgsHighV.toFixed(2)} V 对齐。`,
        true,
        true
      );
    }
    if (loss.completeCycleCount > 0) {
      const eSwCycleUj = ((loss.eTurnOnJ + loss.eTurnOffJ) / loss.completeCycleCount) * 1e6;
      if (eSwCycleUj > 0.01) {
        setField(
          fields,
          'eSwUj',
          eSwCycleUj,
          'loss_direct',
          'waveform',
          `来自 Tab 2 损耗页 ${loss.completeCycleCount} 个完整 PWM 周期的平均开关能量 Eon+Eoff=${eSwCycleUj.toFixed(2)} µJ（已含 Qrr 与无功 Eoss 抵消）。`,
          true,
          true
        );
        eonIncludesQrrRecommended = true;
        eossIncludedRecommended = true;
      }
    }
    const iLoads = loss.events.map((e) => Math.abs(e.iLoadLocalA)).filter((v) => Number.isFinite(v) && v > 0.5);
    if (iLoads.length > 0) {
      iLoads.sort((a, b) => a - b);
      const medI = iLoads[Math.floor(iLoads.length / 2)];
      setField(
        fields,
        'iRefA',
        medI,
        'loss_direct',
        'waveform',
        `来自 Tab 2 损耗页开关事件中位负载电流 I_load=${medI.toFixed(1)} A。`,
        true,
        true
      );
      setField(
        fields,
        'qrrIrefA',
        medI,
        'loss_direct',
        'waveform',
        `来自 Tab 2 损耗页开关事件中位负载电流 ${medI.toFixed(1)} A。`,
        true,
        true
      );
      if (!fields.phaseCurrentPeakA || !fields.phaseCurrentPeakA.isDirect) {
        setField(
          fields,
          'phaseCurrentPeakA',
          medI,
          'loss_estimated',
          'waveform',
          `取自 Tab 2 损耗页测得的负载电流 ${medI.toFixed(1)} A 作为相电流峰值参考（不自动覆盖 Iq）。`,
          false,
          true
        );
      }
    }
  }

  if (input.lossEossUj !== null && input.lossEossUj !== undefined && Number.isFinite(input.lossEossUj) && input.lossEossUj > 0) {
    setField(
      fields,
      'eossUj',
      input.lossEossUj,
      'loss_direct',
      'device_config',
      `同步共享 Coss(V)/Eoss 器件配置值 Eoss=${input.lossEossUj.toFixed(2)} µJ。`,
      true,
      true
    );
  }

  // --- Layer 1 (Highest Priority for Switching / Bus / Gate / DPT Params): Tab 5 DPT ---
  const dpt = input.dptResult;
  if (dpt && dpt.valid) {
    sourceChips.unshift(
      input.dptLutActive
        ? `Tab 5 DPT LUT (${input.dptLutCount ?? 0} 点)`
        : `Tab 5 DPT (${dpt.vBusSteadyV.toFixed(0)}V/${dpt.iLoadA.toFixed(0)}A)`
    );

    if (dpt.eSwTotalUj > 0) {
      setField(
        fields,
        'eSwUj',
        dpt.eSwTotalUj,
        input.dptLutActive ? 'dpt_lut' : 'dpt_direct',
        input.dptLutActive ? 'device_config' : 'waveform',
        `来自 Tab 5 双脉冲实测：Eon=${dpt.eOnUj.toFixed(2)} µJ (净 ${dpt.eOnSansQrrUj.toFixed(2)} µJ) + Eoff=${dpt.eOffUj.toFixed(2)} µJ = ${dpt.eSwTotalUj.toFixed(2)} µJ（已含 Qrr 与无功 Eoss 抵消）。`,
        true,
        true
      );
      eonIncludesQrrRecommended = true;
      eossIncludedRecommended = true;
    }
    if (dpt.qRrNc > 0) {
      setField(
        fields,
        'qRrNc',
        dpt.qRrNc,
        'dpt_direct',
        'waveform',
        `来自 Tab 5 双脉冲开通反向恢复积分 Qrr=${dpt.qRrNc.toFixed(1)} nC（已配合「Esw 已含 Qrr」防重复叠加）。`,
        true,
        true
      );
    }
    if (dpt.vBusSteadyV > 1) {
      setField(
        fields,
        'vBusV',
        dpt.vBusSteadyV,
        'dpt_direct',
        'waveform',
        `来自 Tab 5 双脉冲稳态关断母线电压 Vbus=${dpt.vBusSteadyV.toFixed(2)} V。`,
        true,
        true
      );
      setField(
        fields,
        'vRefV',
        dpt.vBusSteadyV,
        'dpt_direct',
        'waveform',
        `来自 Tab 5 双脉冲测试母线电压 Vref=${dpt.vBusSteadyV.toFixed(1)} V。`,
        true,
        true
      );
    }
    if (dpt.iLoadA > 0.5) {
      setField(
        fields,
        'iRefA',
        dpt.iLoadA,
        'dpt_direct',
        'waveform',
        `来自 Tab 5 双脉冲实测开关电流 Iref=${dpt.iLoadA.toFixed(1)} A。`,
        true,
        true
      );
      setField(
        fields,
        'qrrIrefA',
        dpt.iLoadA,
        'dpt_direct',
        'waveform',
        `来自 Tab 5 双脉冲实测开关电流 Iref=${dpt.iLoadA.toFixed(1)} A。`,
        true,
        true
      );
      // Only use DPT I_load as phaseCurrentPeakA reference (NEVER overwrite Iq!)
      if (!fields.phaseCurrentPeakA || !fields.phaseCurrentPeakA.isDirect) {
        setField(
          fields,
          'phaseCurrentPeakA',
          dpt.iLoadA,
          'dpt_estimated',
          'waveform',
          `来自 Tab 5 双脉冲实测负载电流 ${dpt.iLoadA.toFixed(1)} A（仅作相电流峰值参考，不自动填入 Iq）。`,
          false,
          true
        );
      }
    }
    if (dpt.vgsHighV > 2) {
      setField(
        fields,
        'vgsHighV',
        dpt.vgsHighV,
        'dpt_direct',
        'waveform',
        `来自 Tab 5 双脉冲实测门极导通高电平 Vgs,on=${dpt.vgsHighV.toFixed(2)} V。`,
        true,
        true
      );
      setField(
        fields,
        'rds25RefVgsV',
        dpt.vgsHighV,
        'dpt_direct',
        'waveform',
        `与 Tab 5 实测导通栅压 Vgs,on=${dpt.vgsHighV.toFixed(2)} V 对齐。`,
        true,
        true
      );
    }

    const dptFswKhz =
      input.dptOverrides?.measuredFswKhz && input.dptOverrides.measuredFswKhz > 0.1
        ? input.dptOverrides.measuredFswKhz
        : input.dptOverrides?.avgFswHz && input.dptOverrides.avgFswHz > 100
          ? input.dptOverrides.avgFswHz / 1e3
          : dpt.avgPeriodSource === 'fsw_override' && dpt.avgFreqHz > 100
            ? dpt.avgFreqHz / 1e3
            : null;
    if (dptFswKhz !== null) {
      setField(
        fields,
        'fswKhz',
        dptFswKhz,
        'dpt_direct',
        'waveform',
        `来自 Tab 5 DPT 折算开关频率 f_sw=${dptFswKhz.toFixed(2)} kHz。`,
        true,
        true
      );
    }

    if (input.dptOverrides?.deadTimeNs && input.dptOverrides.deadTimeNs > 0 && !fields.tDeadNs?.isDirect) {
      setField(
        fields,
        'tDeadNs',
        input.dptOverrides.deadTimeNs,
        'dpt_direct',
        'device_config',
        `来自 Tab 5 DPT 配置的死区时间 t_dead=${Math.round(input.dptOverrides.deadTimeNs)} ns。`,
        true,
        true
      );
    }
    if (input.dptOverrides?.vsdV && input.dptOverrides.vsdV > 0.1 && !fields.vsdV?.isDirect) {
      setField(
        fields,
        'vsdV',
        input.dptOverrides.vsdV,
        'dpt_direct',
        'device_config',
        `来自 Tab 5 DPT 配置的体二极管压降 V_SD=${input.dptOverrides.vsdV.toFixed(3)} V。`,
        true,
        true
      );
    }

    if (dpt.rdsOnEstMohm > 0.1 && dpt.rdsOnEstMohm < 500 && !fields.rdsOn25Mohm?.isDirect) {
      setField(
        fields,
        'rdsOn25Mohm',
        dpt.rdsOnEstMohm,
        'dpt_estimated',
        'waveform',
        `由 Tab 5 双脉冲稳态导通区 Vds/Ids 估测 Rds(on)≈${dpt.rdsOnEstMohm.toFixed(3)} mΩ（注意：若 DPT 测试结温非 25°C，请以器件 25°C 标定值为准）。`,
        false,
        true
      );
    }
  }

  return {
    fields,
    rdsCurveJson,
    rdsCurveTooltip,
    eonIncludesQrrRecommended,
    eossIncludedRecommended,
    rdsConfirmedRecommended,
    sweepRows,
    waveformCalibration,
    motorTools,
    sourceChips,
  };
}
