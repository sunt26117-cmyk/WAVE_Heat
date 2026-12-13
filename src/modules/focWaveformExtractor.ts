/**
 * WAVE-Test Real-Waveform FOC Parameter Extractor, Dual-Gate Dead-Time,
 * Real Per-PWM-Cycle Power Profile & Multi-Temperature Step Orchestrator
 *
 * Pure TypeScript, zero-DOM module:
 * - Adaptive zero-phase Butterworth low-pass filtering (reusing src/modules/filter.ts)
 *   for clean fundamental extraction of electrical period Te / fe from IA and modulation depth m
 *   from bridge output voltage (VLds or Vbus - VHds) without ever filtering raw switching edges.
 * - Dual-gate dead-time extraction (VHgs + VLgs, high->low and low->high) reusing BLDC PWM analyzer.
 * - Real per-PWM-cycle waveform power profile directly from unified switching/conduction intervals.
 * - Multi-temperature step discovery & lowest-temperature foreground selection (DPT / Single-Leg)
 *   with full multi-temperature breakdown sweep handed to Loss Tab & .lib export.
 */

import type { WaveformChannel } from '../types/models';
import { applyWaveformFilter, createDefaultFilterConfig } from './filter';
import { analyzePwmSwitchingAndDeadTime } from './bldcAnalysis';
import type { GlobalChannelMapState } from './thermalChannelMatcher';
import type {
  ComputeUnifiedThermalSnapshotInput,
  UnifiedMosSideSnapshot,
  UnifiedThermalSnapshot,
} from './unifiedThermalSnapshot';
import { computeUnifiedThermalSnapshot } from './unifiedThermalSnapshot';
import { parseLtspiceStepParams } from '../parsers/ltspiceParser';
import type { MosWaveformLossResult } from './mosWaveformLoss';
import { estimateOffStateVbus, detectVgsHysteresisEdges } from './switchingEventCore';

export interface AdaptiveFilterWaveResult {
  t: Float64Array;
  vRaw: Float32Array;
  vFiltered: Float32Array;
  cutoffHz: number;
  applied: boolean;
}

export interface PhaseCurrentExtractionResult {
  detected: boolean;
  completeCycles: number;
  tElecStart: number;
  tElecEnd: number;
  elecPeriodSec: number | null;
  autoElecFreqHz: number | null;
  effectiveElecFreqHz: number | null;
  iPhasePeakA: number | null;
  iPhaseRmsA: number | null;
  filterCutoffHz: number | null;
  /** Compact decimated filtered IA waveform inside [tStart, tEnd] for canvas overlay. */
  filteredPreviewT: number[];
  filteredPreviewV: number[];
  note: string;
}

export interface ModulationDepthExtractionResult {
  detected: boolean;
  /** Linear SPWM-normalized modulation depth m = 2 * V1_peak / Vbus (SPWM max = 1.0, SVPWM linear max = 1.1547). */
  modDepthM: number | null;
  /** Fundamental phase-to-midpoint peak amplitude V1_peak (V). */
  vFundPeakV: number | null;
  /** SVPWM linear utilization percentage: V1_peak / (Vbus / sqrt(3)) * 100%. */
  svpwmUtilPct: number | null;
  filterCutoffHz: number | null;
  sourceChannelKind: 'vlds' | 'vhds_complement' | 'none';
  sourceLabel: string;
  note: string;
}

export interface DualGateDeadTimeResult {
  valid: boolean;
  tDeadAvgNs: number | null;
  tDeadHighToLowNs: number | null;
  tDeadLowToHighNs: number | null;
  highToLowCount: number;
  lowToHighCount: number;
  /** Dual-threshold (1.6V / 1.0V) dead-time measurements:
   *  UP = Vgs_L falling -> Vgs_H rising (phase rising dead-time)
   *  DN = Vgs_H falling -> Vgs_L rising (phase falling dead-time) */
  dt16UpNs: number | null;
  dt16DnNs: number | null;
  dt10UpNs: number | null;
  dt10DnNs: number | null;
  dt16UpCount: number;
  dt16DnCount: number;
  dt10UpCount: number;
  dt10DnCount: number;
  reliable: boolean;
  summary: string;
}

export interface DualThresholdDeadTimeMetrics {
  dt16UpNs: number | null;
  dt16DnNs: number | null;
  dt10UpNs: number | null;
  dt10DnNs: number | null;
  dt16UpCount: number;
  dt16DnCount: number;
  dt10UpCount: number;
  dt10DnCount: number;
}

export interface RealCyclePowerPoint {
  index: number;
  tStart: number;
  tEnd: number;
  tMid: number;
  /** Electrical angle in [0, 360) degrees when FOC electrical period is known, else null. */
  thetaDeg: number | null;
  pHighCondW: number;
  pHighSwW: number;
  pHighFwW: number;
  pHighUnclW: number;
  pHighTotalW: number;
  pLowCondW: number;
  pLowSwW: number;
  pLowFwW: number;
  pLowUnclW: number;
  pLowTotalW: number;
  pLegTotalW: number;
  dutyHigh: number | null;
  iPhaseFilteredA: number | null;
}

export interface RealCyclePowerProfileResult {
  mode: 'foc_elec_cycle' | 'fixed_duty';
  tStart: number;
  tEnd: number;
  hasHighSide: boolean;
  hasLowSide: boolean;
  hasPhaseCurrentOverlay: boolean;
  elecFreqHz: number | null;
  points: RealCyclePowerPoint[];
}

export interface MultiTempUnifiedStepRow {
  stepIndex: number;
  tjC: number | null;
  stepLabel: string;
  snapshot: UnifiedThermalSnapshot;
  pHighCondW: number;
  pHighTurnOnW: number;
  pHighTurnOffW: number;
  pHighFreewheelW: number;
  pHighUnclassifiedW: number;
  pHighTotalW: number;
  pLowCondW: number;
  pLowTurnOnW: number;
  pLowTurnOffW: number;
  pLowFreewheelW: number;
  pLowUnclassifiedW: number;
  pLowTotalW: number;
  pCombinedTotalW: number;
  /** Real steady-state on-resistance extracted from high-side conduction intervals (mΩ), or null. */
  rdsOnHighMohm: number | null;
  /** Real steady-state on-resistance extracted from low-side conduction intervals (mΩ), or null. */
  rdsOnLowMohm: number | null;
}

export interface RdsOnTempFitResult {
  valid: boolean;
  highPoints: Array<{ tjC: number; rdsMohm: number; label: string }>;
  lowPoints: Array<{ tjC: number; rdsMohm: number; label: string }>;
  /** Combined linear fit Rds(Tj) = rds25 * (1 + alpha * (Tj - 25)) when >= 2 temperature points exist. */
  rds25Mohm: number | null;
  alphaPctPerC: number | null;
  /** Linear slope (mΩ/°C) and intercept at 0°C for plotting fitted line. */
  slopeMohmPerC: number | null;
  intercept0Mohm: number | null;
  /** Maximum percentage difference between HS and LS Rds(on) at matched temperatures (for consistency check). */
  hsLsMaxDiffPct: number | null;
}

export interface MultiTempUnifiedResult {
  valid: boolean;
  hasMultiTemp: boolean;
  lowestTempC: number | null;
  lowestStepIndex: number;
  lowestSnapshot: UnifiedThermalSnapshot;
  steps: MultiTempUnifiedStepRow[];
  errors: string[];
  warnings: string[];
}

function getRawArrays(ch: WaveformChannel): { t: ArrayLike<number>; v: ArrayLike<number> } {
  if (ch.rawT && ch.rawV && ch.rawT.length >= 2 && ch.rawT.length === ch.rawV.length) {
    return { t: ch.rawT, v: ch.rawV };
  }
  return { t: ch.t, v: ch.v };
}

function sliceChannel(
  ch: WaveformChannel,
  tStart?: number,
  tEnd?: number
): { t: Float64Array; v: Float32Array } {
  const { t, v } = getRawArrays(ch);
  const n = Math.min(t.length, v.length);
  if (n < 2) return { t: new Float64Array(0), v: new Float32Array(0) };
  const t0 = tStart !== undefined && Number.isFinite(tStart) ? tStart : t[0];
  const t1 = tEnd !== undefined && Number.isFinite(tEnd) ? tEnd : t[n - 1];
  const ts: number[] = [];
  const vs: number[] = [];
  for (let i = 0; i < n; i++) {
    const ti = t[i];
    const vi = v[i];
    if (ti < t0 || ti > t1 || !Number.isFinite(ti) || !Number.isFinite(vi)) continue;
    ts.push(ti);
    vs.push(vi);
  }
  return { t: Float64Array.from(ts), v: Float32Array.from(vs) };
}

function medianPositiveDt(t: Float64Array): number {
  const n = t.length;
  if (n < 2) return 0;
  const dts: number[] = [];
  const step = Math.max(1, Math.floor((n - 1) / 512));
  for (let i = 1; i < n; i += step) {
    const d = t[i] - t[i - 1];
    if (d > 0 && Number.isFinite(d)) dts.push(d);
  }
  if (dts.length === 0) return 0;
  dts.sort((a, b) => a - b);
  return dts[dts.length >> 1];
}

/**
 * Applies adaptive zero-phase Butterworth low-pass filtering to remove PWM switching ripple
 * while preserving the electrical fundamental (fe). Never used on raw switching edges.
 */
export function adaptiveLowPassFilterWaveform(
  t: Float64Array,
  v: Float32Array,
  opts: { fswHz?: number | null; feHintHz?: number | null } = {}
): AdaptiveFilterWaveResult {
  const n = Math.min(t.length, v.length);
  if (n < 16) {
    return { t, vRaw: v, vFiltered: new Float32Array(v), cutoffHz: 0, applied: false };
  }
  const dt = medianPositiveDt(t);
  const fsHz = dt > 0 ? 1 / dt : 0;
  const nyq = fsHz * 0.5;
  if (!Number.isFinite(nyq) || nyq <= 10) {
    return { t, vRaw: v, vFiltered: new Float32Array(v), cutoffHz: 0, applied: false };
  }

  const totalSpan = Math.max(1e-9, t[n - 1] - t[0]);
  const fsw = opts.fswHz && Number.isFinite(opts.fswHz) && opts.fswHz > 100 ? opts.fswHz : null;
  const feHint = opts.feHintHz && Number.isFinite(opts.feHintHz) && opts.feHintHz > 0.2 ? opts.feHintHz : null;

  let cutoffHz: number;
  if (fsw) {
    // Sit cleanly below PWM carrier (0.12*fsw) and well above fundamental (4*fe)
    const upperCap = Math.min(fsw * 0.25, nyq * 0.42);
    const lowerFloor = feHint ? Math.max(30, feHint * 4.5) : 40;
    cutoffHz = Math.max(lowerFloor, Math.min(fsw * 0.14, upperCap));
    if (cutoffHz > upperCap) cutoffHz = Math.max(10, upperCap);
  } else if (feHint) {
    cutoffHz = Math.min(nyq * 0.35, Math.max(30, feHint * 6));
  } else {
    // Infer a safe smoothing cutoff from record duration (assume ~1..20 electrical cycles in view)
    const minFreq = Math.max(20, (1 / totalSpan) * 12);
    cutoffHz = Math.min(nyq * 0.12, Math.max(minFreq, 800));
  }

  cutoffHz = Math.max(5, Math.min(cutoffHz, nyq * 0.45));

  const cfg = createDefaultFilterConfig(fsHz);
  cfg.algorithm = 'butterworth';
  cfg.response = 'lowpass';
  cfg.order = 2;
  cfg.zeroPhase = true;
  cfg.regionMode = 'entire';
  cfg.cutoffHz = cutoffHz;

  try {
    const res = applyWaveformFilter(t, v, cfg);
    if (res && res.v.length === n && res.metrics.sampleCountFiltered > 0) {
      return {
        t: res.t,
        vRaw: v,
        vFiltered: res.v,
        cutoffHz: res.metrics.effectiveCutoffHz || cutoffHz,
        applied: true,
      };
    }
  } catch {
    // Fallback below if adaptive filter aborts on extreme edge case
  }

  return { t, vRaw: v, vFiltered: new Float32Array(v), cutoffHz, applied: false };
}

function decimatePreview(t: Float64Array, v: Float32Array, maxPts = 420): { pt: number[]; pv: number[] } {
  const n = Math.min(t.length, v.length);
  if (n <= maxPts) {
    return { pt: Array.from(t.subarray(0, n)), pv: Array.from(v.subarray(0, n)) };
  }
  const pt: number[] = [];
  const pv: number[] = [];
  const stride = (n - 1) / (maxPts - 1);
  for (let k = 0; k < maxPts; k++) {
    const idx = Math.min(n - 1, Math.round(k * stride));
    pt.push(t[idx]);
    pv.push(v[idx]);
  }
  return { pt, pv };
}

/**
 * Extracts electrical period Te, electrical frequency fe, complete electrical cycle window,
 * phase peak and RMS current from IA using adaptive zero-phase low-pass filtering to suppress PWM ripple.
 */
export function extractElectricalCycleFromPhaseCurrent(
  iaCh: WaveformChannel | null | undefined,
  opts: {
    fswHz?: number | null;
    tStart?: number;
    tEnd?: number;
    feOverrideHz?: number | null;
  } = {}
): PhaseCurrentExtractionResult {
  const empty: PhaseCurrentExtractionResult = {
    detected: false,
    completeCycles: 0,
    tElecStart: opts.tStart ?? 0,
    tElecEnd: opts.tEnd ?? 0,
    elecPeriodSec: null,
    autoElecFreqHz: null,
    effectiveElecFreqHz: opts.feOverrideHz && opts.feOverrideHz > 0 ? opts.feOverrideHz : null,
    iPhasePeakA: null,
    iPhaseRmsA: null,
    filterCutoffHz: null,
    filteredPreviewT: [],
    filteredPreviewV: [],
    note: '未映射相电流 IA，无法自动识别电周期与电频率。',
  };
  if (!iaCh) return empty;

  const sliced = sliceChannel(iaCh, opts.tStart, opts.tEnd);
  if (sliced.t.length < 20) {
    return { ...empty, note: '所选时间区间内 IA 采样点不足，无法识别电周期。' };
  }

  const filt = adaptiveLowPassFilterWaveform(sliced.t, sliced.v, {
    fswHz: opts.fswHz,
    feHintHz: opts.feOverrideHz,
  });
  const ts = filt.t;
  const vf = filt.vFiltered;
  const n = Math.min(ts.length, vf.length);

  let vMin = Infinity;
  let vMax = -Infinity;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const val = vf[i];
    if (val < vMin) vMin = val;
    if (val > vMax) vMax = val;
    sum += val;
  }
  const swing = vMax - vMin;
  const preview = decimatePreview(ts, vf);
  if (!Number.isFinite(swing) || swing < 0.2) {
    return {
      ...empty,
      filterCutoffHz: filt.applied ? filt.cutoffHz : null,
      filteredPreviewT: preview.pt,
      filteredPreviewV: preview.pv,
      note: 'IA 波形幅值变化过小（近直流），未检测到交流电周期。',
    };
  }

  // Must be genuinely bipolar AC phase current (not unipolar HS drain current)
  const isBipolar = vMin < -0.12 * swing && vMax > 0.12 * swing;
  if (!isBipolar) {
    return {
      ...empty,
      filterCutoffHz: filt.applied ? filt.cutoffHz : null,
      filteredPreviewT: preview.pt,
      filteredPreviewV: preview.pv,
      note: 'IA 波形未出现正负过零（非双极性相电流），请确认映射的是相电流而非单管漏极电流。',
    };
  }

  const mean = sum / n;
  const center = Math.abs(mean) < 0.12 * swing ? 0 : mean;
  const hyst = 0.18 * swing;
  const loThr = center - hyst;
  const hiThr = center + hyst;

  const rising: number[] = [];
  const falling: number[] = [];
  let state: 'low' | 'high' | 'unknown' =
    vf[0] <= loThr ? 'low' : vf[0] >= hiThr ? 'high' : 'unknown';
  let lastLow = state === 'low' ? 0 : -1;
  let lastHigh = state === 'high' ? 0 : -1;

  for (let i = 1; i < n; i++) {
    if (vf[i] >= hiThr) {
      if (state === 'low') {
        let tCross = ts[i];
        for (let k = Math.max(1, lastLow + 1); k <= i; k++) {
          if (vf[k - 1] <= center && vf[k] > center) {
            const dy = vf[k] - vf[k - 1];
            const frac = Math.abs(dy) > 1e-12 ? Math.max(0, Math.min(1, (center - vf[k - 1]) / dy)) : 0;
            tCross = ts[k - 1] + frac * (ts[k] - ts[k - 1]);
            break;
          }
        }
        rising.push(tCross);
      }
      state = 'high';
      lastHigh = i;
    } else if (vf[i] <= loThr) {
      if (state === 'high') {
        let tCross = ts[i];
        for (let k = Math.max(1, lastHigh + 1); k <= i; k++) {
          if (vf[k - 1] >= center && vf[k] < center) {
            const dy = vf[k - 1] - vf[k];
            const frac = Math.abs(dy) > 1e-12 ? Math.max(0, Math.min(1, (vf[k - 1] - center) / dy)) : 0;
            tCross = ts[k - 1] + frac * (ts[k] - ts[k - 1]);
            break;
          }
        }
        falling.push(tCross);
      }
      state = 'low';
      lastLow = i;
    }
  }

  const anchors = rising.length >= falling.length ? rising : falling;
  let autoElecFreqHz: number | null = null;
  let completeCycles = 0;
  let tElecStart = ts[0];
  let tElecEnd = ts[n - 1];

  if (anchors.length >= 2) {
    completeCycles = anchors.length - 1;
    tElecStart = anchors[0];
    tElecEnd = anchors[anchors.length - 1];
    const span = tElecEnd - tElecStart;
    if (span > 1e-6) {
      autoElecFreqHz = completeCycles / span;
    }
  } else if (rising.length >= 1 && falling.length >= 1) {
    // Half-cycle fallback estimation (cannot mark completeCycles >= 1, but still gives useful fe estimate)
    const halfT = Math.abs(falling[0] - rising[0]);
    if (halfT > 1e-6) autoElecFreqHz = 1 / (2 * halfT);
  }

  const hasOverride =
    opts.feOverrideHz !== undefined &&
    opts.feOverrideHz !== null &&
    Number.isFinite(opts.feOverrideHz) &&
    opts.feOverrideHz > 0;
  const effectiveFe = hasOverride ? opts.feOverrideHz! : autoElecFreqHz;

  // If user manually overrode fe, anchor complete electrical cycles inside [ts[0], ts[n-1]]
  if (hasOverride && effectiveFe) {
    const te = 1 / effectiveFe;
    const avail = ts[n - 1] - ts[0];
    const kCycles = Math.floor(avail / te);
    if (kCycles >= 1) {
      completeCycles = kCycles;
      tElecStart = anchors.length >= 1 && anchors[0] + kCycles * te <= ts[n - 1] ? anchors[0] : ts[0];
      tElecEnd = tElecStart + kCycles * te;
    }
  }

  // Time-weighted RMS and filtered peak over [tElecStart, tElecEnd]
  let sqIntegral = 0;
  let durIntegral = 0;
  let filtAbsPeak = 0;
  for (let i = 0; i < n; i++) {
    if (ts[i] < tElecStart || ts[i] > tElecEnd) continue;
    const a = Math.abs(vf[i]);
    if (a > filtAbsPeak) filtAbsPeak = a;
    if (i > 0 && ts[i - 1] >= tElecStart) {
      const dt = ts[i] - ts[i - 1];
      if (dt > 0) {
        const v0 = sliced.v[i - 1];
        const v1 = sliced.v[i];
        sqIntegral += 0.5 * (v0 * v0 + v1 * v1) * dt;
        durIntegral += dt;
      }
    }
  }
  const iPhaseRmsA = durIntegral > 0 ? Math.sqrt(sqIntegral / durIntegral) : null;
  const iPhasePeakA = filtAbsPeak > 0 ? filtAbsPeak : null;

  const detected = completeCycles >= 1 && effectiveFe !== null && effectiveFe > 0;
  const elecPeriodSec = effectiveFe && effectiveFe > 0 ? 1 / effectiveFe : null;
  const note = detected
    ? `IA 经零相低通滤波 (fc=${filt.cutoffHz >= 1000 ? `${(filt.cutoffHz / 1000).toFixed(2)}kHz` : `${filt.cutoffHz.toFixed(0)}Hz`}) 识别 ${completeCycles} 个完整电周期 · Te=${((elecPeriodSec ?? 0) * 1e3).toFixed(2)}ms · fe=${effectiveFe!.toFixed(2)}Hz`
    : autoElecFreqHz
      ? `IA 区间不足 1 个完整电周期（估算 fe≈${autoElecFreqHz.toFixed(1)}Hz），将按全区间统计；建议拉宽时间窗或导入完整电周期。`
      : '未能从 IA 波形识别出完整电周期。';

  return {
    detected,
    completeCycles,
    tElecStart,
    tElecEnd,
    elecPeriodSec,
    autoElecFreqHz,
    effectiveElecFreqHz: effectiveFe,
    iPhasePeakA,
    iPhaseRmsA,
    filterCutoffHz: filt.applied ? filt.cutoffHz : null,
    filteredPreviewT: preview.pt,
    filteredPreviewV: preview.pv,
    note,
  };
}

/**
 * Extracts modulation depth `m = 2 * V1_peak / Vbus` from the half-bridge phase node voltage
 * (`VLds` directly, or `Vbus - VHds` when only high-side Vds is present) using adaptive low-pass
 * filtering + coherent 1st-harmonic DFT at `feHz` (immune to SVPWM/DPWM 3rd-harmonic injection).
 */
export function extractModulationDepthFromBridge(input: {
  vBusV: number | null | undefined;
  vldsCh?: WaveformChannel | null;
  vhdsCh?: WaveformChannel | null;
  feHz: number | null | undefined;
  fswHz?: number | null;
  tStart?: number;
  tEnd?: number;
}): ModulationDepthExtractionResult {
  const empty: ModulationDepthExtractionResult = {
    detected: false,
    modDepthM: null,
    vFundPeakV: null,
    svpwmUtilPct: null,
    filterCutoffHz: null,
    sourceChannelKind: 'none',
    sourceLabel: '未提取',
    note: '缺少 Vds 或有效电频率，无法自动提取调制度 m。',
  };
  const vBus = input.vBusV;
  const feHz = input.feHz;
  if (!vBus || !Number.isFinite(vBus) || vBus <= 0.5 || !feHz || !Number.isFinite(feHz) || feHz <= 0.2) {
    return empty;
  }

  let sourceChannelKind: 'vlds' | 'vhds_complement' | 'none' = 'none';
  let sourceCh: WaveformChannel | null = null;
  if (input.vldsCh) {
    sourceChannelKind = 'vlds';
    sourceCh = input.vldsCh;
  } else if (input.vhdsCh) {
    sourceChannelKind = 'vhds_complement';
    sourceCh = input.vhdsCh;
  }
  if (!sourceCh) return empty;

  const sliced = sliceChannel(sourceCh, input.tStart, input.tEnd);
  if (sliced.t.length < 32) {
    return { ...empty, sourceChannelKind, note: '桥臂电压采样点不足，无法提取调制度 m。' };
  }

  // Reconstruct bridge output phase-to-PGND voltage vOut(t)
  const vOut = new Float32Array(sliced.v.length);
  if (sourceChannelKind === 'vlds') {
    vOut.set(sliced.v);
  } else {
    for (let i = 0; i < sliced.v.length; i++) {
      vOut[i] = vBus - sliced.v[i];
    }
  }

  const filt = adaptiveLowPassFilterWaveform(sliced.t, vOut, {
    fswHz: input.fswHz,
    feHintHz: feHz,
  });
  const ts = filt.t;
  const vf = filt.vFiltered;
  const n = Math.min(ts.length, vf.length);

  // Restrict coherent DFT to integer number of electrical periods if available for zero spectral leakage
  const te = 1 / feHz;
  const t0 = ts[0];
  const totalDur = ts[n - 1] - t0;
  const wholeCycles = Math.floor(totalDur / te);
  const tDftEnd = wholeCycles >= 1 ? t0 + wholeCycles * te : ts[n - 1];
  const dftDur = tDftEnd - t0;
  if (dftDur < 0.45 * te) {
    return {
      ...empty,
      sourceChannelKind,
      filterCutoffHz: filt.applied ? filt.cutoffHz : null,
      note: '窗口时长不足半个电周期，无法可靠提取基波调制度。',
    };
  }

  // Remove DC offset first (midpoint ~ Vbus/2) then compute time-weighted coherent 1st harmonic at feHz
  let dcInt = 0;
  let timeInt = 0;
  for (let i = 1; i < n; i++) {
    if (ts[i - 1] >= tDftEnd) break;
    const tA = ts[i - 1];
    const tB = Math.min(ts[i], tDftEnd);
    const dt = tB - tA;
    if (dt <= 0) continue;
    dcInt += 0.5 * (vf[i - 1] + vf[i]) * dt;
    timeInt += dt;
  }
  if (timeInt <= 1e-9) return empty;
  const dcMean = dcInt / timeInt;

  const omega = 2 * Math.PI * feHz;
  let cosInt = 0;
  let sinInt = 0;
  for (let i = 1; i < n; i++) {
    if (ts[i - 1] >= tDftEnd) break;
    const tA = ts[i - 1];
    const tB = Math.min(ts[i], tDftEnd);
    const dt = tB - tA;
    if (dt <= 0) continue;
    const yA = vf[i - 1] - dcMean;
    const yB = vf[i] - dcMean;
    const thA = omega * (tA - t0);
    const thB = omega * (tB - t0);
    cosInt += 0.5 * (yA * Math.cos(thA) + yB * Math.cos(thB)) * dt;
    sinInt += 0.5 * (yA * Math.sin(thA) + yB * Math.sin(thB)) * dt;
  }

  const a1 = (2 / timeInt) * cosInt;
  const b1 = (2 / timeInt) * sinInt;
  const vFundPeakV = Math.hypot(a1, b1);
  if (!Number.isFinite(vFundPeakV) || vFundPeakV < 1e-4) {
    return {
      ...empty,
      sourceChannelKind,
      filterCutoffHz: filt.applied ? filt.cutoffHz : null,
      note: '未检测到显著基波相电压分量（可能为固定占空比工况）。',
    };
  }

  // Linear modulation depth m = 2 * V1_peak / Vbus (SPWM max 1.0, SVPWM linear max 1.1547)
  const modDepthM = (2 * vFundPeakV) / vBus;
  const svpwmUtilPct = (vFundPeakV / (vBus / Math.sqrt(3))) * 100;
  const sourceLabel =
    sourceChannelKind === 'vlds'
      ? `VLds 滤波基波 (fc=${filt.cutoffHz >= 1000 ? `${(filt.cutoffHz / 1000).toFixed(2)}kHz` : `${filt.cutoffHz.toFixed(0)}Hz`})`
      : `Vbus-VHds 滤波基波 (fc=${filt.cutoffHz >= 1000 ? `${(filt.cutoffHz / 1000).toFixed(2)}kHz` : `${filt.cutoffHz.toFixed(0)}Hz`})`;

  return {
    detected: Number.isFinite(modDepthM) && modDepthM > 0.01 && modDepthM <= 1.35,
    modDepthM: Number.isFinite(modDepthM) ? modDepthM : null,
    vFundPeakV,
    svpwmUtilPct: Number.isFinite(svpwmUtilPct) ? svpwmUtilPct : null,
    filterCutoffHz: filt.applied ? filt.cutoffHz : null,
    sourceChannelKind,
    sourceLabel,
    note: `${sourceLabel} · V1_pk=${vFundPeakV.toFixed(2)}V / (Vbus/2=${(vBus / 2).toFixed(2)}V) → m=${modDepthM.toFixed(3)} (SVPWM 利用率 ${svpwmUtilPct.toFixed(1)}%)`,
  };
}

/**
 * Direct linear-interpolated 50%-threshold dual-gate dead-time fallback with 20%/80% hysteresis debounce.
 * Handles short double-pulse captures, variable-step LTspice outputs, and low-cycle captures cleanly.
 */
function extractDualGateDeadTimeDirect(
  hT: Float64Array,
  hV: Float32Array,
  lT: Float64Array,
  lV: Float32Array
): DualGateDeadTimeResult | null {
  const getMinMax = (arr: Float32Array): [number, number] => {
    let mn = Infinity;
    let mx = -Infinity;
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      if (!Number.isFinite(v)) continue;
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    return [mn, mx];
  };
  const [minH, maxH] = getMinMax(hV);
  const [minL, maxL] = getMinMax(lV);
  const spanH = maxH - minH;
  const spanL = maxL - minL;
  if (!Number.isFinite(spanH) || !Number.isFinite(spanL) || spanH < 1.5 || spanL < 1.5) return null;

  const extractGateEdges = (
    t: Float64Array,
    v: Float32Array,
    vMin: number,
    vMax: number
  ): Array<{ tCross: number; dir: 'rise' | 'fall' }> => {
    const span = vMax - vMin;
    const lo = vMin + 0.25 * span;
    const mid = vMin + 0.5 * span;
    const hi = vMin + 0.75 * span;
    const edges: Array<{ tCross: number; dir: 'rise' | 'fall' }> = [];
    let state: 'low' | 'high' | null = null;
    for (let i = 0; i < v.length; i++) {
      if (!Number.isFinite(v[i])) continue;
      if (v[i] >= hi) {
        state = 'high';
        break;
      }
      if (v[i] <= lo) {
        state = 'low';
        break;
      }
    }
    if (!state) return edges;
    for (let i = 1; i < v.length; i++) {
      const vi = v[i];
      if (!Number.isFinite(vi)) continue;
      if (state === 'low' && vi >= hi) {
        // Walk back to exact 50% crossing
        let k = i;
        while (k > 0 && Number.isFinite(v[k - 1]) && v[k - 1] > mid) k--;
        const v0 = v[Math.max(0, k - 1)];
        const v1 = v[k];
        const t0 = t[Math.max(0, k - 1)];
        const t1 = t[k];
        const dv = v1 - v0;
        const frac = Math.abs(dv) > 1e-12 ? Math.max(0, Math.min(1, (mid - v0) / dv)) : 0.5;
        edges.push({ tCross: t0 + frac * (t1 - t0), dir: 'rise' });
        state = 'high';
      } else if (state === 'high' && vi <= lo) {
        let k = i;
        while (k > 0 && Number.isFinite(v[k - 1]) && v[k - 1] < mid) k--;
        const v0 = v[Math.max(0, k - 1)];
        const v1 = v[k];
        const t0 = t[Math.max(0, k - 1)];
        const t1 = t[k];
        const dv = v1 - v0;
        const frac = Math.abs(dv) > 1e-12 ? Math.max(0, Math.min(1, (mid - v0) / dv)) : 0.5;
        edges.push({ tCross: t0 + frac * (t1 - t0), dir: 'fall' });
        state = 'low';
      }
    }
    return edges;
  };

  const hEdges = extractGateEdges(hT, hV, minH, maxH);
  const lEdges = extractGateEdges(lT, lV, minL, maxL);
  if (hEdges.length === 0 || lEdges.length === 0) return null;

  // Estimate maximum plausible dead-time bound (<= 25% of median PWM period, or <= 50 µs fallback)
  const hRises = hEdges.filter((e) => e.dir === 'rise').map((e) => e.tCross);
  const lRises = lEdges.filter((e) => e.dir === 'rise').map((e) => e.tCross);
  const periods: number[] = [];
  for (let i = 1; i < hRises.length; i++) periods.push(hRises[i] - hRises[i - 1]);
  for (let i = 1; i < lRises.length; i++) periods.push(lRises[i] - lRises[i - 1]);
  periods.sort((a, b) => a - b);
  const medPeriod = periods.length > 0 ? periods[periods.length >> 1] : null;
  const maxDeadSec = medPeriod && medPeriod > 0 ? Math.min(50e-6, 0.35 * medPeriod) : 50e-6;

  // Merge timeline of gate transitions
  const timeline: Array<{ t: number; side: 'H' | 'L'; dir: 'rise' | 'fall' }> = [
    ...hEdges.map((e) => ({ t: e.tCross, side: 'H' as const, dir: e.dir })),
    ...lEdges.map((e) => ({ t: e.tCross, side: 'L' as const, dir: e.dir })),
  ].sort((a, b) => a.t - b.t);

  const h2l: number[] = [];
  const l2h: number[] = [];
  for (let i = 0; i + 1 < timeline.length; i++) {
    const a = timeline[i];
    const b = timeline[i + 1];
    const dt = b.t - a.t;
    if (dt < 0 || dt > maxDeadSec) continue;
    if (a.side === 'H' && a.dir === 'fall' && b.side === 'L' && b.dir === 'rise') {
      h2l.push(dt);
    } else if (a.side === 'L' && a.dir === 'fall' && b.side === 'H' && b.dir === 'rise') {
      l2h.push(dt);
    }
  }

  const all = [...h2l, ...l2h];
  if (all.length === 0) return null;
  const medianNs = (arr: number[]): number | null => {
    if (arr.length === 0) return null;
    const s = [...arr].sort((x, y) => x - y);
    return s[s.length >> 1] * 1e9;
  };
  const h2lNs = medianNs(h2l);
  const l2hNs = medianNs(l2h);
  const avgNs = medianNs(all)!;

  const parts: string[] = [];
  if (h2lNs !== null) parts.push(`高关→低开 ${h2lNs.toFixed(1)}ns`);
  if (l2hNs !== null) parts.push(`低关→高开 ${l2hNs.toFixed(1)}ns`);
  return {
    valid: true,
    tDeadAvgNs: avgNs,
    tDeadHighToLowNs: h2lNs,
    tDeadLowToHighNs: l2hNs,
    highToLowCount: h2l.length,
    lowToHighCount: l2h.length,
    dt16UpNs: null,
    dt16DnNs: null,
    dt10UpNs: null,
    dt10DnNs: null,
    dt16UpCount: 0,
    dt16DnCount: 0,
    dt10UpCount: 0,
    dt10DnCount: 0,
    reliable: all.length >= 2,
    summary: `双门极实测 ${avgNs.toFixed(1)} ns${parts.length > 0 ? ` (${parts.join(' · ')})` : ''}`,
  };
}

/**
 * Measures linear-interpolated dual-gate dead-times at explicit voltage thresholds (1.6 V and 1.0 V):
 * - UP: Vgs_L falling across threshold -> Vgs_H rising across threshold (phase voltage rising edge)
 * - DN: Vgs_H falling across threshold -> Vgs_L rising across threshold (phase voltage falling edge)
 */
export function measureDualThresholdDeadTimes(
  hT: Float64Array,
  hV: Float32Array,
  lT: Float64Array,
  lV: Float32Array
): DualThresholdDeadTimeMetrics {
  const empty: DualThresholdDeadTimeMetrics = {
    dt16UpNs: null,
    dt16DnNs: null,
    dt10UpNs: null,
    dt10DnNs: null,
    dt16UpCount: 0,
    dt16DnCount: 0,
    dt10UpCount: 0,
    dt10DnCount: 0,
  };
  if (hT.length < 4 || lT.length < 4) return empty;

  const getMinMax = (arr: Float32Array): [number, number] => {
    let mn = Infinity;
    let mx = -Infinity;
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      if (!Number.isFinite(v)) continue;
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    return [mn, mx];
  };
  const [minH, maxH] = getMinMax(hV);
  const [minL, maxL] = getMinMax(lV);
  const spanH = maxH - minH;
  const spanL = maxL - minL;
  if (!Number.isFinite(spanH) || !Number.isFinite(spanL) || spanH < 1.5 || spanL < 1.5) return empty;

  const extractThresholdCrossings = (
    t: Float64Array,
    v: Float32Array,
    vMin: number,
    vMax: number,
    thresholdV: number
  ): Array<{ tCross: number; dir: 'rise' | 'fall' }> => {
    if (thresholdV <= vMin + 0.02 || thresholdV >= vMax - 0.02) return [];
    const span = vMax - vMin;
    // Hysteresis arming levels ensure ringing around 1.0V / 1.6V never double-triggers
    const armHigh = Math.max(thresholdV + 0.35, vMin + 0.65 * span);
    const armLow = Math.min(thresholdV - 0.15, vMin + 0.12 * span);
    const effArmHigh = Math.min(vMax - 0.05 * span, armHigh);
    const effArmLow = Math.max(vMin + 0.02 * span, armLow);
    if (effArmHigh <= effArmLow) return [];

    const edges: Array<{ tCross: number; dir: 'rise' | 'fall' }> = [];
    let state: 'low' | 'high' | null = null;
    for (let i = 0; i < v.length; i++) {
      if (!Number.isFinite(v[i])) continue;
      if (v[i] >= effArmHigh) {
        state = 'high';
        break;
      }
      if (v[i] <= effArmLow) {
        state = 'low';
        break;
      }
    }
    if (!state) return edges;

    for (let i = 1; i < v.length; i++) {
      const vi = v[i];
      if (!Number.isFinite(vi)) continue;
      if (state === 'low' && vi >= effArmHigh) {
        // Walk back from confirmed high to the exact upward crossing of thresholdV
        let k = i;
        while (k > 0 && Number.isFinite(v[k - 1]) && v[k - 1] > thresholdV) k--;
        if (k > 0 && Number.isFinite(v[k - 1]) && Number.isFinite(v[k])) {
          const v0 = v[k - 1];
          const v1 = v[k];
          const dv = v1 - v0;
          const frac = Math.abs(dv) > 1e-12 ? Math.max(0, Math.min(1, (thresholdV - v0) / dv)) : 0.5;
          edges.push({ tCross: t[k - 1] + frac * (t[k] - t[k - 1]), dir: 'rise' });
        }
        state = 'high';
      } else if (state === 'high' && vi <= effArmLow) {
        // Walk back from confirmed low to the exact downward crossing of thresholdV
        let k = i;
        while (k > 0 && Number.isFinite(v[k - 1]) && v[k - 1] < thresholdV) k--;
        if (k > 0 && Number.isFinite(v[k - 1]) && Number.isFinite(v[k])) {
          const v0 = v[k - 1];
          const v1 = v[k];
          const dv = v1 - v0;
          const frac = Math.abs(dv) > 1e-12 ? Math.max(0, Math.min(1, (thresholdV - v0) / dv)) : 0.5;
          edges.push({ tCross: t[k - 1] + frac * (t[k] - t[k - 1]), dir: 'fall' });
        }
        state = 'low';
      }
    }
    return edges;
  };

  const measureAtThreshold = (thresholdV: number): { upNs: number | null; dnNs: number | null; upCount: number; dnCount: number } => {
    const hEdges = extractThresholdCrossings(hT, hV, minH, maxH, thresholdV);
    const lEdges = extractThresholdCrossings(lT, lV, minL, maxL, thresholdV);
    if (hEdges.length === 0 || lEdges.length === 0) {
      return { upNs: null, dnNs: null, upCount: 0, dnCount: 0 };
    }

    const hRises = hEdges.filter((e) => e.dir === 'rise').map((e) => e.tCross);
    const lRises = lEdges.filter((e) => e.dir === 'rise').map((e) => e.tCross);
    const periods: number[] = [];
    for (let i = 1; i < hRises.length; i++) periods.push(hRises[i] - hRises[i - 1]);
    for (let i = 1; i < lRises.length; i++) periods.push(lRises[i] - lRises[i - 1]);
    periods.sort((a, b) => a - b);
    const medPeriod = periods.length > 0 ? periods[periods.length >> 1] : null;
    const maxDeadSec = medPeriod && medPeriod > 0 ? Math.min(50e-6, 0.35 * medPeriod) : 50e-6;

    const timeline: Array<{ t: number; side: 'H' | 'L'; dir: 'rise' | 'fall' }> = [
      ...hEdges.map((e) => ({ t: e.tCross, side: 'H' as const, dir: e.dir })),
      ...lEdges.map((e) => ({ t: e.tCross, side: 'L' as const, dir: e.dir })),
    ].sort((a, b) => a.t - b.t);

    const upSamples: number[] = []; // L fall -> H rise
    const dnSamples: number[] = []; // H fall -> L rise
    for (let i = 0; i + 1 < timeline.length; i++) {
      const a = timeline[i];
      const b = timeline[i + 1];
      const dt = b.t - a.t;
      if (dt < 0 || dt > maxDeadSec) continue;
      if (a.side === 'L' && a.dir === 'fall' && b.side === 'H' && b.dir === 'rise') {
        upSamples.push(dt);
      } else if (a.side === 'H' && a.dir === 'fall' && b.side === 'L' && b.dir === 'rise') {
        dnSamples.push(dt);
      }
    }

    const medianNs = (arr: number[]): number | null => {
      if (arr.length === 0) return null;
      const s = [...arr].sort((x, y) => x - y);
      return s[s.length >> 1] * 1e9;
    };

    return {
      upNs: medianNs(upSamples),
      dnNs: medianNs(dnSamples),
      upCount: upSamples.length,
      dnCount: dnSamples.length,
    };
  };

  const m16 = measureAtThreshold(1.6);
  const m10 = measureAtThreshold(1.0);
  return {
    dt16UpNs: m16.upNs,
    dt16DnNs: m16.dnNs,
    dt10UpNs: m10.upNs,
    dt10DnNs: m10.dnNs,
    dt16UpCount: m16.upCount,
    dt16DnCount: m16.dnCount,
    dt10UpCount: m10.upCount,
    dt10DnCount: m10.dnCount,
  };
}

/**
 * Extracts real dual-gate dead-time (high->low and low->high) from VHgs & VLgs waveforms,
 * including explicit 1.6 V & 1.0 V threshold measurements (DT_1.6_UP, DT_1.6_DN, DT_1.0_UP, DT_1.0_DN),
 * reusing the existing threshold-interpolated BLDC PWM dead-time analyzer with direct
 * 50%-crossing hysteresis fallback for short/variable-step captures.
 */
export function extractDualGateDeadTime(
  vhgsCh: WaveformChannel | null | undefined,
  vlgsCh: WaveformChannel | null | undefined,
  tStart?: number,
  tEnd?: number
): DualGateDeadTimeResult {
  const empty: DualGateDeadTimeResult = {
    valid: false,
    tDeadAvgNs: null,
    tDeadHighToLowNs: null,
    tDeadLowToHighNs: null,
    highToLowCount: 0,
    lowToHighCount: 0,
    dt16UpNs: null,
    dt16DnNs: null,
    dt10UpNs: null,
    dt10DnNs: null,
    dt16UpCount: 0,
    dt16DnCount: 0,
    dt10UpCount: 0,
    dt10DnCount: 0,
    reliable: false,
    summary: '未同时映射上下管门极 VHgs / VLgs，死区保持为空',
  };
  if (!vhgsCh || !vlgsCh) return empty;

  const hS = sliceChannel(vhgsCh, tStart, tEnd);
  const lS = sliceChannel(vlgsCh, tStart, tEnd);
  if (hS.t.length < 10 || lS.t.length < 10) return empty;

  const dualThr = measureDualThresholdDeadTimes(hS.t, hS.v, lS.t, lS.v);
  const thrParts: string[] = [];
  if (dualThr.dt16UpNs !== null) thrParts.push(`DT_1.6_UP ${dualThr.dt16UpNs.toFixed(1)}ns`);
  if (dualThr.dt16DnNs !== null) thrParts.push(`DT_1.6_DN ${dualThr.dt16DnNs.toFixed(1)}ns`);
  if (dualThr.dt10UpNs !== null) thrParts.push(`DT_1.0_UP ${dualThr.dt10UpNs.toFixed(1)}ns`);
  if (dualThr.dt10DnNs !== null) thrParts.push(`DT_1.0_DN ${dualThr.dt10DnNs.toFixed(1)}ns`);

  const hCh: WaveformChannel = tStart === undefined && tEnd === undefined ? vhgsCh : { ...vhgsCh, t: hS.t, v: hS.v, rawT: hS.t, rawV: hS.v };
  const lCh: WaveformChannel = tStart === undefined && tEnd === undefined ? vlgsCh : { ...vlgsCh, t: lS.t, v: lS.v, rawT: lS.t, rawV: lS.v };

  const pwm = analyzePwmSwitchingAndDeadTime(hCh, lCh, { highSignalRole: 'gate_h' });
  if (pwm.valid && pwm.deadTimeCount > 0 && pwm.deadTimeAvgSec !== null && Number.isFinite(pwm.deadTimeAvgSec)) {
    const avgNs = pwm.deadTimeAvgSec * 1e9;
    const h2lNs =
      pwm.deadTimeHighToLowAvgSec !== null && pwm.deadTimeHighToLowAvgSec !== undefined
        ? pwm.deadTimeHighToLowAvgSec * 1e9
        : null;
    const l2hNs =
      pwm.deadTimeLowToHighAvgSec !== null && pwm.deadTimeLowToHighAvgSec !== undefined
        ? pwm.deadTimeLowToHighAvgSec * 1e9
        : null;
    const h2lCnt = pwm.deadTimeHighToLowCount ?? 0;
    const l2hCnt = pwm.deadTimeLowToHighCount ?? 0;

    const fallbackParts: string[] = [];
    if (h2lNs !== null) fallbackParts.push(`高关→低开 ${h2lNs.toFixed(1)}ns`);
    if (l2hNs !== null) fallbackParts.push(`低关→高开 ${l2hNs.toFixed(1)}ns`);
    const summaryDetail = thrParts.length > 0 ? thrParts.join(' · ') : fallbackParts.join(' · ');

    return {
      valid: avgNs >= 0 && Number.isFinite(avgNs),
      tDeadAvgNs: avgNs,
      tDeadHighToLowNs: h2lNs,
      tDeadLowToHighNs: l2hNs,
      highToLowCount: h2lCnt,
      lowToHighCount: l2hCnt,
      ...dualThr,
      reliable: pwm.deadTimeReliable,
      summary: `双门极实测 ${avgNs.toFixed(1)} ns${summaryDetail ? ` (${summaryDetail})` : ''}`,
    };
  }

  // Fallback: direct 50%-crossing hysteresis interpolation (handles short captures & variable-step LTspice)
  const direct = extractDualGateDeadTimeDirect(hS.t, hS.v, lS.t, lS.v);
  if (direct && direct.valid) {
    return {
      ...direct,
      ...dualThr,
      summary:
        thrParts.length > 0
          ? `双门极实测 ${direct.tDeadAvgNs!.toFixed(1)} ns (${thrParts.join(' · ')})`
          : direct.summary,
    };
  }

  // Final fallback: if 1.6V / 1.0V thresholds succeeded directly
  const validThrVals = [dualThr.dt16UpNs, dualThr.dt16DnNs, dualThr.dt10UpNs, dualThr.dt10DnNs].filter(
    (v): v is number => v !== null && Number.isFinite(v)
  );
  if (validThrVals.length > 0) {
    const primaryVals = [dualThr.dt16UpNs, dualThr.dt16DnNs].filter((v): v is number => v !== null);
    const pool = primaryVals.length > 0 ? primaryVals : validThrVals;
    const avgNs = pool.reduce((a, b) => a + b, 0) / pool.length;
    return {
      valid: true,
      tDeadAvgNs: avgNs,
      tDeadHighToLowNs: dualThr.dt16DnNs ?? dualThr.dt10DnNs,
      tDeadLowToHighNs: dualThr.dt16UpNs ?? dualThr.dt10UpNs,
      highToLowCount: dualThr.dt16DnCount || dualThr.dt10DnCount,
      lowToHighCount: dualThr.dt16UpCount || dualThr.dt10UpCount,
      ...dualThr,
      reliable: dualThr.dt16UpCount + dualThr.dt16DnCount >= 2,
      summary: `双门极实测 (${thrParts.join(' · ')})`,
    };
  }

  return {
    ...empty,
    summary: '上下管门极未检出有效非交叠死区边沿',
  };
}

/**
 * Extracts real DC bus voltage Vbus (V) from either a mapped Vbus channel (median)
 * or the steady off-state plateau of Vds. Never fabricates a fallback constant.
 */
export function extractMeasuredVbusFromChannels(
  vbusCh: WaveformChannel | null | undefined,
  vdsCh: WaveformChannel | null | undefined,
  tStart?: number,
  tEnd?: number
): { vbusV: number | null; sourceLabel: string } {
  if (vbusCh) {
    const s = sliceChannel(vbusCh, tStart, tEnd);
    const vals: number[] = [];
    for (let i = 0; i < s.v.length; i++) {
      if (Number.isFinite(s.v[i]) && s.v[i] > 0.5) vals.push(s.v[i]);
    }
    if (vals.length >= 2) {
      vals.sort((a, b) => a - b);
      const med = vals[vals.length >> 1];
      if (Number.isFinite(med) && med > 0.5) {
        return { vbusV: med, sourceLabel: 'Vbus通道' };
      }
    }
  }
  if (vdsCh) {
    const s = sliceChannel(vdsCh, tStart, tEnd);
    if (s.v.length >= 4) {
      const est = estimateOffStateVbus(s.v);
      if (Number.isFinite(est) && est > 1.0) {
        return { vbusV: est, sourceLabel: 'Vds关断态' };
      }
    }
  }
  return { vbusV: null, sourceLabel: '空' };
}

/**
 * Extracts real body-diode forward drop V_SD (V) from off-state reverse-conduction (dead-time) intervals
 * where Vgs <= vgsLoThresh, Vds < -0.25 V, and Ids < -0.2 A. Returns null when no diode freewheeling occurs.
 */
export function extractMeasuredVsdFromChannels(
  vgsCh: WaveformChannel | null | undefined,
  vdsCh: WaveformChannel | null | undefined,
  idsCh: WaveformChannel | null | undefined,
  tStart?: number,
  tEnd?: number
): { vsdV: number | null; sourceLabel: string } {
  if (!vgsCh || !vdsCh || !idsCh) return { vsdV: null, sourceLabel: '空' };
  const sVds = sliceChannel(vdsCh, tStart, tEnd);
  if (sVds.t.length < 10) return { vsdV: null, sourceLabel: '空' };
  const sVgs = sliceChannel(vgsCh, tStart, tEnd);
  const sIds = sliceChannel(idsCh, tStart, tEnd);
  if (sVgs.t.length < 10 || sIds.t.length < 10) return { vsdV: null, sourceLabel: '空' };

  const edges = detectVgsHysteresisEdges(sVgs.v);
  const vgsLoThresh = edges.vgsLoThreshV;
  const tG = Array.from(sVgs.t);
  const vG = Array.from(sVgs.v);
  const tI = Array.from(sIds.t);
  const vI = Array.from(sIds.v);
  const sameGridG = sVgs.t.length === sVds.t.length && sVgs.t[0] === sVds.t[0] && sVgs.t[sVgs.t.length - 1] === sVds.t[sVds.t.length - 1];
  const sameGridI = sIds.t.length === sVds.t.length && sIds.t[0] === sVds.t[0] && sIds.t[sIds.t.length - 1] === sVds.t[sVds.t.length - 1];

  const samples: number[] = [];
  for (let i = 0; i < sVds.t.length; i++) {
    const vd = sVds.v[i];
    if (!Number.isFinite(vd) || vd >= -0.25 || vd < -5.0) continue;
    const ti = sVds.t[i];
    const vg = sameGridG ? sVgs.v[i] : sampleSeriesLinear(tG, vG, ti);
    if (vg === null || vg > vgsLoThresh) continue;
    const id = sameGridI ? sIds.v[i] : sampleSeriesLinear(tI, vI, ti);
    if (id === null || id >= -0.2) continue;
    samples.push(-vd);
  }
  if (samples.length < 2) return { vsdV: null, sourceLabel: '空' };
  samples.sort((a, b) => a - b);
  const med = samples[samples.length >> 1];
  if (!Number.isFinite(med) || med < 0.2 || med > 5.0) return { vsdV: null, sourceLabel: '空' };
  return { vsdV: med, sourceLabel: '波形续流段' };
}

/**
 * Extracts steady-state MOSFET on-resistance Rds(on) (mΩ) directly from confirmed conduction intervals
 * in a `MosWaveformLossResult`, trimming switching-edge margins and supporting both forward (+Vds,+Ids)
 * and synchronous-rectifier reverse (-Vds,-Ids) conduction.
 */
export function extractMeasuredRdsOnMohm(
  loss: MosWaveformLossResult | null | undefined
): { rdsOnMohm: number | null; sampleCount: number } {
  if (!loss || !loss.valid || loss.time.length < 4) {
    return { rdsOnMohm: null, sampleCount: 0 };
  }
  const { time, vds, ids, intervals, vBusSteadyV } = loss;
  const n = time.length;

  // Estimate peak current magnitude to filter near-zero current noise
  let maxAbsI = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.abs(ids[i]);
    if (Number.isFinite(a) && a > maxAbsI) maxAbsI = a;
  }
  const iMinThresh = Math.max(0.25, maxAbsI * 0.12);
  const vMaxCond = Math.max(1.5, 0.25 * (Number.isFinite(vBusSteadyV) && vBusSteadyV > 0 ? vBusSteadyV : 20));

  const rSamples: number[] = [];
  const findIdx = (tTarget: number): number => {
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (time[mid] < tTarget) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  for (const seg of intervals) {
    if (seg.kind !== 'cond') continue;
    const dur = seg.tEnd - seg.tStart;
    if (dur <= 1e-10) continue;
    // Trim 15% from each end to exclude residual switching tails / ringing
    const innerStart = seg.tStart + 0.15 * dur;
    const innerEnd = seg.tEnd - 0.15 * dur;
    if (innerEnd <= innerStart) continue;
    const i0 = findIdx(innerStart);
    const i1 = Math.min(n - 1, findIdx(innerEnd));
    for (let j = i0; j <= i1; j++) {
      const vd = vds[j];
      const id = ids[j];
      if (!Number.isFinite(vd) || !Number.isFinite(id)) continue;
      if (Math.abs(id) < iMinThresh || Math.abs(vd) > vMaxCond) continue;
      // Require same sign (resistive conduction: +Vds/+Ids or -Vds/-Ids)
      if (vd * id <= 0) continue;
      const rMohm = (vd / id) * 1e3;
      if (Number.isFinite(rMohm) && rMohm > 0.02 && rMohm < 5000) {
        rSamples.push(rMohm);
      }
    }
  }

  if (rSamples.length < 2) {
    return { rdsOnMohm: null, sampleCount: rSamples.length };
  }
  rSamples.sort((a, b) => a - b);
  return {
    rdsOnMohm: rSamples[rSamples.length >> 1],
    sampleCount: rSamples.length,
  };
}

/**
 * Aggregates and fits measured Rds(on) vs junction temperature Tj across all temperature steps,
 * preserving high-side and low-side points separately so engineers can verify HS/LS consistency.
 */
export function fitMeasuredRdsOnVsTemp(
  steps: MultiTempUnifiedStepRow[],
  fallbackTjC: number = 25
): RdsOnTempFitResult {
  const highPoints: Array<{ tjC: number; rdsMohm: number; label: string }> = [];
  const lowPoints: Array<{ tjC: number; rdsMohm: number; label: string }> = [];
  const pooled: Array<{ x: number; y: number }> = [];
  let hsLsMaxDiffPct: number | null = null;
  const safeFallbackTj = Number.isFinite(fallbackTjC) ? fallbackTjC : 25;

  for (const st of steps) {
    const hasExplicitTj = st.tjC !== null && Number.isFinite(st.tjC);
    // Preserve single-temperature waveforms (no .step temp metadata) at fallback reference Tj
    if (!hasExplicitTj && steps.length > 1) continue;
    const effTj = hasExplicitTj ? (st.tjC as number) : safeFallbackTj;
    const effLabel = hasExplicitTj ? st.stepLabel : `${st.stepLabel} (基准 ${effTj.toFixed(0)}°C)`;

    if (st.rdsOnHighMohm !== null && Number.isFinite(st.rdsOnHighMohm) && st.rdsOnHighMohm > 0) {
      highPoints.push({ tjC: effTj, rdsMohm: st.rdsOnHighMohm, label: effLabel });
      pooled.push({ x: effTj, y: st.rdsOnHighMohm });
    }
    if (st.rdsOnLowMohm !== null && Number.isFinite(st.rdsOnLowMohm) && st.rdsOnLowMohm > 0) {
      lowPoints.push({ tjC: effTj, rdsMohm: st.rdsOnLowMohm, label: effLabel });
      pooled.push({ x: effTj, y: st.rdsOnLowMohm });
    }
    if (
      st.rdsOnHighMohm !== null &&
      st.rdsOnLowMohm !== null &&
      st.rdsOnHighMohm > 0 &&
      st.rdsOnLowMohm > 0
    ) {
      const avg = 0.5 * (st.rdsOnHighMohm + st.rdsOnLowMohm);
      const diffPct = (Math.abs(st.rdsOnHighMohm - st.rdsOnLowMohm) / avg) * 100;
      hsLsMaxDiffPct = hsLsMaxDiffPct === null ? diffPct : Math.max(hsLsMaxDiffPct, diffPct);
    }
  }

  if (pooled.length === 0) {
    return {
      valid: false,
      highPoints,
      lowPoints,
      rds25Mohm: null,
      alphaPctPerC: null,
      slopeMohmPerC: null,
      intercept0Mohm: null,
      hsLsMaxDiffPct,
    };
  }

  // Ordinary least-squares linear fit y = a + b*x when >= 2 distinct temperatures exist
  const uniqTemps = new Set(pooled.map((p) => Math.round(p.x * 10)));
  let slope: number | null = null;
  let intercept0: number | null = null;
  let rds25: number | null = null;
  let alphaPct: number | null = null;

  if (uniqTemps.size >= 2) {
    const m = pooled.length;
    const meanX = pooled.reduce((s, p) => s + p.x, 0) / m;
    const meanY = pooled.reduce((s, p) => s + p.y, 0) / m;
    let num = 0;
    let den = 0;
    for (const p of pooled) {
      num += (p.x - meanX) * (p.y - meanY);
      den += (p.x - meanX) * (p.x - meanX);
    }
    if (den > 1e-12) {
      slope = num / den;
      intercept0 = meanY - slope * meanX;
      const r25 = intercept0 + slope * 25;
      if (Number.isFinite(r25) && r25 > 0.01) {
        rds25 = r25;
        alphaPct = (slope / r25) * 100;
      }
    }
  }

  return {
    valid: true,
    highPoints,
    lowPoints,
    rds25Mohm: rds25,
    alphaPctPerC: alphaPct,
    slopeMohmPerC: slope,
    intercept0Mohm: intercept0,
    hsLsMaxDiffPct,
  };
}

/**
 * Extracts numeric junction/ambient temperature (°C) from a channel's LTspice step metadata or name.
 */
export function extractChannelTempC(ch: WaveformChannel): { tjC: number | null; stepKey: string; stepLabel: string } {
  const runIdx = ch.ltspiceRunIndex;
  const params: Record<string, number> = {
    ...(ch.stepParams ?? {}),
    ...parseLtspiceStepParams(ch.ltspiceStepLabel),
    ...parseLtspiceStepParams(ch.name),
  };

  let tjC: number | null = null;
  for (const key of Object.keys(params)) {
    if (/^(temp|tj|t_j|tj_h|tjh|tj_hs|t_amb|tamb|t)$/i.test(key.trim())) {
      const val = params[key];
      if (Number.isFinite(val) && val >= -60 && val <= 250) {
        tjC = val;
        break;
      }
    }
  }
  if (tjC === null) {
    const labelStr = `${ch.ltspiceStepLabel || ''} ${ch.name}`;
    const m = /(?:\b(?:temp|tj|t_j)\s*=\s*|\[\s*)(-?\d+(?:\.\d+)?)\s*(?:°?\s*c|degc)?\s*(?:\]|$|\s|,|;)/i.exec(labelStr);
    if (m) {
      const v = Number(m[1]);
      if (Number.isFinite(v) && v >= -60 && v <= 250) tjC = v;
    }
  }

  const hasStepMeta = runIdx !== undefined || Boolean(ch.ltspiceStepLabel) || tjC !== null;
  const stepKey =
    runIdx !== undefined
      ? `run:${runIdx}`
      : tjC !== null
        ? `temp:${Math.round(tjC * 10) / 10}`
        : ch.ltspiceStepLabel
          ? `lbl:${ch.ltspiceStepLabel.trim()}`
          : 'single';
  const stepLabel =
    tjC !== null
      ? `${Number.isInteger(tjC) ? tjC.toFixed(0) : tjC.toFixed(1)}°C`
      : ch.ltspiceStepLabel
        ? ch.ltspiceStepLabel.trim()
        : hasStepMeta && runIdx !== undefined
          ? `Step #${runIdx}`
          : '单温波形';

  return { tjC, stepKey, stepLabel };
}

/** Strips trailing LTspice step suffix like `[Tj=25]`, `(step 1)`, `@ 125C`, `#2` to match sibling signals across temp runs. */
function normalizeBaseSignalName(name: string): string {
  return name
    .replace(/\s*\[[^\]]*\]\s*$/g, '')
    .replace(/\s*\((?:step|run|temp|tj)[^)]*\)\s*$/gi, '')
    .replace(/\s*@\s*-?\d+(?:\.\d+)?\s*°?\s*c\s*$/gi, '')
    .replace(/\s*#\d+\s*$/g, '')
    .trim()
    .toLowerCase();
}

/**
 * Runs the unified single-source thermal snapshot across EVERY temperature step present in the
 * loaded channels (e.g., LTspice `.step temp 25 150 25`), sorting steps ascending by temperature.
 *
 * - `lowestSnapshot` is strictly the lowest-temperature step (used by DPT Tab 5 and Single-Leg Tab 4 foreground).
 * - `steps` contains EVERY temperature step's exact 5-bucket breakdown (consumed by Loss Tab 2 and `.lib` export).
 */
export function computeMultiTempUnifiedSnapshot(
  input: ComputeUnifiedThermalSnapshotInput
): MultiTempUnifiedResult {
  const { channels, globalMap } = input;
  const byId = new Map<string, WaveformChannel>();
  for (const ch of channels) byId.set(ch.id, ch);

  const mappedRoleKeys: Array<Exclude<keyof GlobalChannelMapState, 'topology'>> = [
    'vhgs', 'vhds', 'ihds', 'vlgs', 'vlds', 'ilds', 'vbus', 'iload', 'ia', 'hall1', 'power',
  ];

  // Discover distinct temperature steps across all channels (preferring channels whose base name matches mapped roles)
  const mappedBaseNames = new Set<string>();
  for (const rk of mappedRoleKeys) {
    const id = globalMap[rk];
    const ch = id ? byId.get(id) : undefined;
    if (ch) mappedBaseNames.add(normalizeBaseSignalName(ch.name));
  }

  interface StepBucket {
    stepKey: string;
    tjC: number | null;
    stepLabel: string;
    channels: WaveformChannel[];
  }
  const stepBuckets = new Map<string, StepBucket>();
  const sharedChannels: WaveformChannel[] = [];

  for (const ch of channels) {
    const info = extractChannelTempC(ch);
    if (info.stepKey === 'single') {
      sharedChannels.push(ch);
      continue;
    }
    // Only count step groups that actually carry at least one mapped signal (or if none mapped yet, all)
    let bucket = stepBuckets.get(info.stepKey);
    if (!bucket) {
      bucket = { stepKey: info.stepKey, tjC: info.tjC, stepLabel: info.stepLabel, channels: [] };
      stepBuckets.set(info.stepKey, bucket);
    }
    if (bucket.tjC === null && info.tjC !== null) {
      bucket.tjC = info.tjC;
      bucket.stepLabel = info.stepLabel;
    }
    bucket.channels.push(ch);
  }

  // Keep only buckets that contain at least one mapped signal base name
  const activeBuckets = Array.from(stepBuckets.values()).filter((b) =>
    mappedBaseNames.size === 0
      ? true
      : b.channels.some((ch) => mappedBaseNames.has(normalizeBaseSignalName(ch.name)))
  );

  // If 0 or 1 active step bucket -> standard single-temperature run
  if (activeBuckets.length <= 1) {
    const snap = computeUnifiedThermalSnapshot(input);
    const firstMapped = mappedRoleKeys.map((k) => byId.get(globalMap[k])).find(Boolean);
    const meta = firstMapped ? extractChannelTempC(firstMapped) : { tjC: null, stepLabel: '单温波形' };
    const row = snapshotToMultiTempRow(0, meta.tjC, meta.stepLabel, snap);
    return {
      valid: snap.valid,
      hasMultiTemp: false,
      lowestTempC: meta.tjC,
      lowestStepIndex: 0,
      lowestSnapshot: snap,
      steps: snap.valid ? [row] : [],
      errors: [...snap.errors],
      warnings: [...snap.warnings],
    };
  }

  // Sort ascending by numeric temperature (lowest temperature FIRST!)
  activeBuckets.sort((a, b) => {
    if (a.tjC !== null && b.tjC !== null) return a.tjC - b.tjC;
    if (a.tjC !== null) return -1;
    if (b.tjC !== null) return 1;
    return a.stepKey.localeCompare(b.stepKey);
  });

  const rows: MultiTempUnifiedStepRow[] = [];
  const allErrors: string[] = [];
  const allWarnings: string[] = [];

  for (let idx = 0; idx < activeBuckets.length; idx++) {
    const bucket = activeBuckets[idx];
    const bucketChs = [...bucket.channels, ...sharedChannels];
    const baseToCh = new Map<string, WaveformChannel>();
    for (const ch of bucket.channels) {
      baseToCh.set(normalizeBaseSignalName(ch.name), ch);
    }

    // Remap globalMap IDs to the sibling channels in this temperature step
    const stepMap: GlobalChannelMapState = { ...globalMap };
    for (const rk of mappedRoleKeys) {
      const origId = globalMap[rk];
      if (!origId) continue;
      const origCh = byId.get(origId);
      if (!origCh) continue;
      const matched = baseToCh.get(normalizeBaseSignalName(origCh.name));
      if (matched) {
        stepMap[rk] = matched.id;
      }
    }

    const snap = computeUnifiedThermalSnapshot({
      ...input,
      channels: bucketChs,
      globalMap: stepMap,
    });
    if (snap.valid) {
      rows.push(snapshotToMultiTempRow(idx, bucket.tjC, bucket.stepLabel, snap));
    } else {
      for (const e of snap.errors) allErrors.push(`[${bucket.stepLabel}] ${e}`);
    }
    if (idx === 0) {
      for (const w of snap.warnings) allWarnings.push(w);
    }
  }

  if (rows.length === 0) {
    const fallbackSnap = computeUnifiedThermalSnapshot(input);
    return {
      valid: fallbackSnap.valid,
      hasMultiTemp: false,
      lowestTempC: null,
      lowestStepIndex: 0,
      lowestSnapshot: fallbackSnap,
      steps: fallbackSnap.valid ? [snapshotToMultiTempRow(0, null, '单温波形', fallbackSnap)] : [],
      errors: [...allErrors, ...fallbackSnap.errors],
      warnings: [...allWarnings, ...fallbackSnap.warnings],
    };
  }

  const lowestRow = rows[0];
  return {
    valid: true,
    hasMultiTemp: rows.length >= 2,
    lowestTempC: lowestRow.tjC,
    lowestStepIndex: 0,
    lowestSnapshot: lowestRow.snapshot,
    steps: rows,
    errors: allErrors,
    warnings: allWarnings,
  };
}

function snapshotToMultiTempRow(
  stepIndex: number,
  tjC: number | null,
  stepLabel: string,
  snap: UnifiedThermalSnapshot
): MultiTempUnifiedStepRow {
  const hs = snap.highSide?.loss;
  const ls = snap.lowSide?.loss;
  const rdsHigh = extractMeasuredRdsOnMohm(hs).rdsOnMohm;
  const rdsLow = extractMeasuredRdsOnMohm(ls).rdsOnMohm;
  return {
    stepIndex,
    tjC,
    stepLabel,
    snapshot: snap,
    pHighCondW: hs ? hs.pCondW : 0,
    pHighTurnOnW: hs ? hs.pTurnOnW : 0,
    pHighTurnOffW: hs ? hs.pTurnOffW : 0,
    pHighFreewheelW: hs ? hs.pFreewheelW : 0,
    pHighUnclassifiedW: hs ? hs.pUnclassifiedW : 0,
    pHighTotalW: hs ? hs.pTotalW : 0,
    pLowCondW: ls ? ls.pCondW : 0,
    pLowTurnOnW: ls ? ls.pTurnOnW : 0,
    pLowTurnOffW: ls ? ls.pTurnOffW : 0,
    pLowFreewheelW: ls ? ls.pFreewheelW : 0,
    pLowUnclassifiedW: ls ? ls.pUnclassifiedW : 0,
    pLowTotalW: ls ? ls.pTotalW : 0,
    pCombinedTotalW: snap.combined.pTotalW,
    rdsOnHighMohm: rdsHigh,
    rdsOnLowMohm: rdsLow,
  };
}

function accumulateSidePowerInBin(
  sideSnap: UnifiedMosSideSnapshot | null,
  tA: number,
  tB: number,
  isLastBin: boolean
): { condW: number; swW: number; fwW: number; unclW: number; totalW: number; duty: number | null } {
  const dur = tB - tA;
  if (!sideSnap || dur <= 1e-12) {
    return { condW: 0, swW: 0, fwW: 0, unclW: 0, totalW: 0, duty: null };
  }
  let eCond = 0;
  let eSw = 0;
  let eFw = 0;
  let eUncl = 0;
  let condDur = 0;
  const eps = Math.min(1e-12, dur * 1e-6);

  for (const ev of sideSnap.loss.events) {
    // Assign switching event energy to the exact bin containing its gate crossing (inclusive on final bin)
    const inLower = ev.tGateCross >= tA - eps;
    const inUpper = isLastBin ? ev.tGateCross <= tB + eps : ev.tGateCross < tB - eps;
    if (inLower && inUpper) {
      eSw += ev.energySignedJ;
    }
  }
  for (const seg of sideSnap.loss.intervals) {
    if (seg.kind === 'turn_on' || seg.kind === 'turn_off') continue;
    if (seg.tEnd <= tA || seg.tStart >= tB) continue;
    const segDur = seg.tEnd - seg.tStart;
    if (segDur <= 1e-15) continue;
    const ovStart = Math.max(tA, seg.tStart);
    const ovEnd = Math.min(tB, seg.tEnd);
    const ov = Math.max(0, ovEnd - ovStart);
    if (ov <= 0) continue;
    const frac = ov / segDur;
    const ePart = seg.energySignedJ * frac;
    if (seg.kind === 'cond') {
      eCond += ePart;
      condDur += ov;
    } else if (seg.kind === 'freewheel') {
      eFw += ePart;
    } else {
      eUncl += ePart;
    }
  }

  const condW = eCond / dur;
  const swW = eSw / dur;
  const fwW = eFw / dur;
  const unclW = eUncl / dur;
  return {
    condW,
    swW,
    fwW,
    unclW,
    totalW: condW + swW + fwW + unclW,
    duty: Math.max(0, Math.min(1, condDur / dur)),
  };
}

function sampleSeriesLinear(t: number[], v: number[], tQuery: number): number | null {
  const n = t.length;
  if (n < 2) return null;
  if (tQuery <= t[0]) return v[0];
  if (tQuery >= t[n - 1]) return v[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (t[mid] <= tQuery) lo = mid;
    else hi = mid;
  }
  const dt = t[hi] - t[lo];
  const f = dt > 1e-15 ? (tQuery - t[lo]) / dt : 0;
  return v[lo] + f * (v[hi] - v[lo]);
}

/**
 * Builds the 100% REAL per-PWM-cycle waveform power profile directly from the unified snapshot's
 * integrated switching events and conduction/freewheel intervals (zero synthetic/analytical formulas).
 *
 * Strictly aligns bins to COMPLETE PWM cycles (`[T_k, T_{k+1}]` inside `analysisStartT..analysisEndT`,
 * merging integer groups of cycles when >48 cycles exist and never emitting fractional edge stubs) so
 * the plotted HS / LS / Leg power curves match the KPI and 5-bucket breakdown table faithfully.
 */
export function buildRealCyclePowerProfile(
  snapshot: UnifiedThermalSnapshot,
  opts: {
    filteredIaT?: number[];
    filteredIaV?: number[];
    elecFreqHz?: number | null;
  } = {}
): RealCyclePowerProfileResult {
  const hs = snapshot.highSide;
  const ls = snapshot.lowSide;
  const primary = hs ?? ls;
  const mode: 'foc_elec_cycle' | 'fixed_duty' =
    snapshot.regimeResolved === 'foc_elec_cycle' ? 'foc_elec_cycle' : 'fixed_duty';

  if (!primary || primary.loss.time.length < 2) {
    return {
      mode,
      tStart: 0,
      tEnd: 0,
      hasHighSide: Boolean(hs),
      hasLowSide: Boolean(ls),
      hasPhaseCurrentOverlay: false,
      elecFreqHz: opts.elecFreqHz ?? snapshot.elecCycleInfo.elecFreqHz ?? null,
      points: [],
    };
  }

  // Use the exact whole-cycle analysis span of the snapshot so profile average matches KPI average
  const rawStart =
    hs && ls
      ? Math.max(hs.loss.analysisStartT, ls.loss.analysisStartT)
      : primary.loss.analysisStartT;
  const rawEnd =
    hs && ls
      ? Math.min(hs.loss.analysisEndT, ls.loss.analysisEndT)
      : primary.loss.analysisEndT;
  const tStart = rawEnd > rawStart + 1e-12 ? rawStart : primary.loss.analysisStartT;
  const tEnd = rawEnd > rawStart + 1e-12 ? rawEnd : primary.loss.analysisEndT;
  const totalSpan = Math.max(1e-9, tEnd - tStart);

  // Collect natural PWM cycle boundaries inside [tStart, tEnd]:
  // 1) Primary side's Turn-On crossings (normal active-gate HS / LS / half-bridge),
  // 2) Opposite side's Turn-On crossings if primary is passive body-diode in half-bridge,
  // 3) Primary side's Turn-Off / reverse-recovery crossings (standalone always-OFF body-diode LS),
  // 4) Uniform completeCycleCount boundaries if complete cycles were detected via complementary gate / Vds.
  const collectEventTimes = (
    sideSnap: UnifiedMosSideSnapshot | null,
    evType: 'turn_on' | 'turn_off'
  ): number[] =>
    sideSnap
      ? sideSnap.loss.events
          .filter((e) => e.type === evType)
          .map((e) => e.tGateCross)
          .filter((t) => t >= tStart - 1e-12 && t <= tEnd + 1e-12)
          .sort((a, b) => a - b)
      : [];

  let anchorTimes = collectEventTimes(primary, 'turn_on');
  if (anchorTimes.length < 2) {
    const otherSide = primary === hs ? ls : hs;
    const otherOn = collectEventTimes(otherSide, 'turn_on');
    if (otherOn.length >= 2) anchorTimes = otherOn;
  }
  if (anchorTimes.length < 2) {
    const primaryOff = collectEventTimes(primary, 'turn_off');
    if (primaryOff.length >= 2) anchorTimes = primaryOff;
  }

  // Also include the closing analysisEndT as the final cycle boundary if completeCycleCount >= 1
  const cycleAnchors: number[] = [];
  if (anchorTimes.length >= 2) {
    if (anchorTimes[0] - tStart >= 0.85 * ((anchorTimes[anchorTimes.length - 1] - anchorTimes[0]) / Math.max(1, anchorTimes.length - 1))) {
      cycleAnchors.push(tStart);
    }
    for (const te of anchorTimes) cycleAnchors.push(te);
    const medP = (anchorTimes[anchorTimes.length - 1] - anchorTimes[0]) / Math.max(1, anchorTimes.length - 1);
    if (tEnd - anchorTimes[anchorTimes.length - 1] >= 0.85 * medP) {
      cycleAnchors.push(tEnd);
    }
  } else if (primary.loss.completeCycleCount >= 2 && totalSpan > 1e-9) {
    const nCyc = Math.max(2, Math.floor(primary.loss.completeCycleCount));
    for (let k = 0; k <= nCyc; k++) {
      cycleAnchors.push(tStart + (totalSpan * k) / nCyc);
    }
  } else if (primary.loss.completeCycleCount === 1) {
    cycleAnchors.push(tStart, tEnd);
  }

  const binEdges: number[] = [];
  if (cycleAnchors.length >= 2) {
    const numCycles = cycleAnchors.length - 1;
    // Group integer number of complete PWM cycles when many cycles exist (never split a PWM cycle!)
    const maxBins = mode === 'foc_elec_cycle' ? 40 : 48;
    const stride = numCycles > maxBins ? Math.ceil(numCycles / maxBins) : 1;
    for (let k = 0; k < numCycles; k += stride) {
      binEdges.push(cycleAnchors[k]);
    }
    if (binEdges[binEdges.length - 1] < cycleAnchors[numCycles] - 1e-12) {
      binEdges.push(cycleAnchors[numCycles]);
    }
  } else {
    // Sub-cycle / double-pulse capture (no complete periodic PWM cycle):
    // emit 1 exact whole-window bin so plotted height equals KPI average (never invent fake sub-window spikes)
    binEdges.push(tStart, tEnd);
  }

  const hasIaOverlay =
    Boolean(opts.filteredIaT && opts.filteredIaV && opts.filteredIaT.length >= 2);
  const feHz = opts.elecFreqHz ?? snapshot.elecCycleInfo.elecFreqHz ?? null;
  const teSec = feHz && feHz > 0 ? 1 / feHz : null;

  const points: RealCyclePowerPoint[] = [];
  const totalBins = binEdges.length - 1;
  for (let i = 0; i < totalBins; i++) {
    const tA = binEdges[i];
    const tB = binEdges[i + 1];
    if (tB <= tA + 1e-12) continue;
    const tMid = 0.5 * (tA + tB);
    const isLast = i === totalBins - 1;
    const hBin =
      totalBins === 1 && hs
        ? {
            condW: hs.loss.pCondW,
            swW: hs.loss.pSwTotalW,
            fwW: hs.loss.pFreewheelW,
            unclW: hs.loss.pUnclassifiedW,
            totalW: hs.loss.pTotalW,
            duty: hs.tracking.dutyMean,
          }
        : accumulateSidePowerInBin(hs, tA, tB, isLast);
    const lBin =
      totalBins === 1 && ls
        ? {
            condW: ls.loss.pCondW,
            swW: ls.loss.pSwTotalW,
            fwW: ls.loss.pFreewheelW,
            unclW: ls.loss.pUnclassifiedW,
            totalW: ls.loss.pTotalW,
            duty: ls.tracking.dutyMean,
          }
        : accumulateSidePowerInBin(ls, tA, tB, isLast);
    const thetaDeg =
      mode === 'foc_elec_cycle' && teSec
        ? (((tMid - tStart) / teSec) * 360) % 360
        : mode === 'foc_elec_cycle'
          ? ((tMid - tStart) / totalSpan) * 360
          : null;
    const iPhaseFilteredA = hasIaOverlay
      ? sampleSeriesLinear(opts.filteredIaT!, opts.filteredIaV!, tMid)
      : null;

    points.push({
      index: i + 1,
      tStart: tA,
      tEnd: tB,
      tMid,
      thetaDeg,
      pHighCondW: hBin.condW,
      pHighSwW: hBin.swW,
      pHighFwW: hBin.fwW,
      pHighUnclW: hBin.unclW,
      pHighTotalW: hBin.totalW,
      pLowCondW: lBin.condW,
      pLowSwW: lBin.swW,
      pLowFwW: lBin.fwW,
      pLowUnclW: lBin.unclW,
      pLowTotalW: lBin.totalW,
      pLegTotalW: hBin.totalW + lBin.totalW,
      dutyHigh: hBin.duty,
      iPhaseFilteredA,
    });
  }

  return {
    mode,
    tStart: binEdges[0],
    tEnd: binEdges[binEdges.length - 1],
    hasHighSide: Boolean(hs),
    hasLowSide: Boolean(ls),
    hasPhaseCurrentOverlay: hasIaOverlay,
    elecFreqHz: feHz,
    points,
  };
}
