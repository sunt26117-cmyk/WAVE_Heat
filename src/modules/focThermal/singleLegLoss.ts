/**
 * WAVE-Test Single Half-Bridge Leg Power Loss & HS/LS Switching Attribution Engine
 *
 * Pure TypeScript, zero-DOM module implementing:
 * - Single-phase (A / B / C) half-bridge leg power loss averaged over one full electrical cycle
 *   (or fixed electrical angle in locked-rotor mode), bypassing all thermal-network / Tj-rise solvers
 * - Three-phase SVPWM / DPWM1 / SPWM modulation still determines the selected leg's duty d(θ),
 *   preserving current direction, dead-time subtraction, DPWM clamping (zero switching),
 *   and narrow-pulse validation
 * - Independent user-supplied Tj_HS and Tj_LS directly evaluate Rds(Tj_HS) and Rds(Tj_LS),
 *   and continue reusing 4D DPT LUT / scalar Esw / Eoss / Qrr with strict anti-double-counting
 * - Upgraded HS / LS switching-loss attribution:
 *   - Supports direct calibration/verification against synchronized HS + LS waveforms via
 *     `mosWaveformLoss.ts` / `switchingEventCore.ts` (current reversal, DPWM clamp, dead-time
 *     freewheeling, and Eoss/Qrr non-double-counting audit)
 *   - Supports optional per-switch DPT LUTs
 *   - Explicitly flags single-switch HS/LS split as `estimated_leg_split` ("估算") whenever only
 *     leg-total or single-device switching parameters are available, while preserving exact leg-total conservation.
 */

import type { WaveformChannel } from '../../types/models';
import type { DptOperatingPoint } from '../dptAnalyzer';
import {
  analyzeMosWaveformLoss,
  type MosWaveformLossResult,
} from '../mosWaveformLoss';
import {
  computeDutyFromVoltageAngle,
  computePhaseMosLosses,
  getFocMosRdsFactorAtTj,
  validateMosEnergyAccounting,
} from './lossModel';
import type {
  FocControlParams,
  FocModulationMode,
  FocMosParams,
} from './types';

export type SingleLegPhase = 'A' | 'B' | 'C';

export type SwitchingAttributionProvenance =
  | 'waveform_calibrated'
  | 'per_switch_dpt'
  | 'estimated_leg_split';

export interface SingleLegOperatingPoint {
  mode: 'rotating' | 'locked_rotor';
  iqPeakA: number;
  idPeakA?: number;
  electricalFrequencyHz?: number;
  /** Required when mode === 'locked_rotor' (degrees, 0..360). */
  electricalAngleDeg?: number;
}

export interface SwitchPowerBreakdown {
  tjC: number;
  rdsEffMohm: number;
  pCondW: number;
  pSwW: number;
  pDeadW: number;
  pTotalW: number;
}

export interface SingleLegAngleSample {
  thetaDeg: number;
  iPhaseA: number;
  dutyHigh: number;
  clamped: boolean;
  pHighCondW: number;
  pHighSwW: number;
  pHighDeadW: number;
  pHighTotalW: number;
  pLowCondW: number;
  pLowSwW: number;
  pLowDeadW: number;
  pLowTotalW: number;
}

export interface HalfBridgeSwitchWaveformAudit {
  pCondW: number;
  pTurnOnW: number;
  pTurnOffW: number;
  pSwW: number;
  pFreewheelW: number;
  pUnclassifiedW: number;
  pTotalW: number;
  hardEventCount: number;
  zvsEventCount: number;
  completeCycleCount: number;
  detectedFswHz: number | null;
  clampedDetected: boolean;
  hasNegativeCurrent: boolean;
  hasPositiveCurrent: boolean;
  rawResult: MosWaveformLossResult;
}

export interface HalfBridgeWaveformCalibration {
  provenance: 'waveform_calibrated' | 'estimated_leg_split';
  highSide: HalfBridgeSwitchWaveformAudit | null;
  lowSide: HalfBridgeSwitchWaveformAudit | null;
  legMeasured: {
    pCondW: number;
    pSwW: number;
    pFreewheelW: number;
    pTotalW: number;
  };
  /** Calibrated fraction [0..1] of leg switching loss attributed to the hard-switching active MOSFET. */
  activeSwitchSwShare: number;
  /** Complementary fraction [0..1] attributed to the synchronous/freewheeling MOSFET (e.g. Qrr diode recovery + ZVS). */
  syncSwitchSwShare: number;
  /** Raw measured HS / (HS + LS) switching share over the analyzed waveform window. */
  measuredHsSwShare: number | null;
  dominantPolarity: 'positive_hs_active' | 'negative_ls_active' | 'bidirectional' | 'zero';
  currentReversalDetected: boolean;
  dpwmClampDetected: boolean;
  deadTimeFreewheelDetected: boolean;
  eossQrrDoubleCountAudit: string;
  notes: string[];
  warnings: string[];
}

export interface SolveSingleLegPowerLossOptions {
  phase: SingleLegPhase;
  tjHighC: number;
  tjLowC: number;
  mos: FocMosParams;
  ctrl: FocControlParams;
  operatingPoint: SingleLegOperatingPoint;
  waveformCalibration?: HalfBridgeWaveformCalibration | null;
  perSwitchDpt?: {
    high?: DptOperatingPoint[];
    low?: DptOperatingPoint[];
  } | null;
  integrationSamples?: number;
}

export interface SingleLegPowerLossResult {
  phase: SingleLegPhase;
  mode: 'rotating' | 'locked_rotor';
  modulation: FocModulationMode;
  vBusV: number;
  fswHz: number;
  tDeadNs: number;
  modDepthM: number;
  pfAngleDeg: number;
  iqPeakA: number;
  idPeakA: number;
  iPhasePeakA: number;
  iPhaseRmsA: number;
  electricalFrequencyHz: number;
  electricalAngleDeg: number | null;
  high: SwitchPowerBreakdown;
  low: SwitchPowerBreakdown;
  legTotal: {
    pCondW: number;
    pSwW: number;
    pDeadW: number;
    pTotalW: number;
  };
  clampedFractionPct: number;
  integrationSamples: number;
  integrationErrorPct: number | null;
  attributionProvenance: SwitchingAttributionProvenance;
  attributionLabel: string;
  attributionNote: string;
  activeSwitchSwShareUsed: number;
  syncSwitchSwShareUsed: number;
  waveformCalibration: HalfBridgeWaveformCalibration | null;
  angleProfile: SingleLegAngleSample[];
  warnings: string[];
}

const PHASE_INDEX: Record<SingleLegPhase, 0 | 1 | 2> = {
  A: 0,
  B: 1,
  C: 2,
};

const PHASE_CURRENT_SHIFT_RAD: Record<SingleLegPhase, number> = {
  A: 0,
  B: (-2 * Math.PI) / 3,
  C: (2 * Math.PI) / 3,
};

function getLinearModulationLimit(modulation: FocModulationMode): number {
  return modulation === 'SPWM' ? 1.0 : 2 / Math.sqrt(3);
}

function summarizeSwitchWaveform(res: MosWaveformLossResult): HalfBridgeSwitchWaveformAudit {
  let hardEventCount = 0;
  let zvsEventCount = 0;
  for (const ev of res.events) {
    if (ev.isZvsSoft) zvsEventCount++;
    else hardEventCount++;
  }

  let iPeakAbs = 0;
  for (let i = 0; i < res.ids.length; i++) {
    const a = Math.abs(res.ids[i]);
    if (Number.isFinite(a) && a > iPeakAbs) iPeakAbs = a;
  }
  const polThresh = Math.max(0.5, 0.15 * iPeakAbs);
  let posSamples = 0;
  let negSamples = 0;
  let validSamples = 0;
  for (let i = 0; i < res.ids.length; i++) {
    const val = res.ids[i];
    if (!Number.isFinite(val)) continue;
    validSamples++;
    if (val > polThresh) posSamples++;
    if (val < -polThresh) negSamples++;
  }
  // Require >= 2% sustained dwell in a polarity so 30–60 ns Qrr reverse-recovery spikes
  // on the synchronous MOSFET are not misclassified as bidirectional load current reversal.
  const minSustainedSamples = Math.max(3, Math.floor(validSamples * 0.02));
  const hasPositiveCurrent = posSamples >= minSustainedSamples;
  const hasNegativeCurrent = negSamples >= minSustainedSamples;

  // Detect DPWM clamping: any uninterrupted non-switching gap >= 1.8 * nominal PWM period
  let clampedDetected = false;
  if (res.detectedFswHz && res.detectedFswHz > 100 && res.events.length >= 2) {
    const tPwm = 1 / res.detectedFswHz;
    for (let i = 1; i < res.events.length; i++) {
      if (res.events[i].tStart - res.events[i - 1].tEnd > 1.8 * tPwm) {
        clampedDetected = true;
        break;
      }
    }
  } else if (res.events.length === 0 && res.analysisDurationSec > 0) {
    clampedDetected = true;
  }

  return {
    pCondW: res.pCondW,
    pTurnOnW: res.pTurnOnW,
    pTurnOffW: res.pTurnOffW,
    pSwW: res.pSwTotalW,
    pFreewheelW: res.pFreewheelW,
    pUnclassifiedW: res.pUnclassifiedW,
    pTotalW: res.pTotalW,
    hardEventCount,
    zvsEventCount,
    completeCycleCount: res.completeCycleCount,
    detectedFswHz: res.detectedFswHz,
    clampedDetected,
    hasNegativeCurrent,
    hasPositiveCurrent,
    rawResult: res,
  };
}

/**
 * Calibrates and verifies HS vs LS switching-loss attribution directly from synchronized
 * LTspice or oscilloscope waveforms (High-Side Vgs/Vds/Ids and/or Low-Side Vgs/Vds/Ids).
 *
 * - Uses shared `mosWaveformLoss.ts` / `switchingEventCore.ts` signed exact integration.
 * - Audits current reversal, DPWM clamping, dead-time body-diode freewheeling, and
 *   port-measured Eoss/Qrr non-double-counting.
 * - Marks attribution as `waveform_calibrated` ONLY when BOTH HS and LS waveforms are provided;
 *   if only one side is provided, degrades honestly to `estimated_leg_split`.
 */
export function calibrateHalfBridgeSwitchingFromWaveforms(input: {
  highSide?: { vgs: WaveformChannel; vds: WaveformChannel; ids: WaveformChannel } | null;
  lowSide?: { vgs: WaveformChannel; vds: WaveformChannel; ids: WaveformChannel } | null;
  idsDeskewNs?: number;
  vBusOverrideV?: number;
  tStart?: number;
  tEnd?: number;
}): HalfBridgeWaveformCalibration {
  const warnings: string[] = [];
  const notes: string[] = [];

  if (!input.highSide && !input.lowSide) {
    throw new Error('上下管波形校验至少需要提供上管或下管的 (Vgs, Vds, Ids) 通道组。');
  }

  const hsRaw = input.highSide
    ? analyzeMosWaveformLoss(input.highSide.vgs, input.highSide.vds, input.highSide.ids, {
        idsDeskewNs: input.idsDeskewNs,
        vBusOverrideV: input.vBusOverrideV,
        tStart: input.tStart,
        tEnd: input.tEnd,
      })
    : null;

  const lsRaw = input.lowSide
    ? analyzeMosWaveformLoss(input.lowSide.vgs, input.lowSide.vds, input.lowSide.ids, {
        idsDeskewNs: input.idsDeskewNs,
        vBusOverrideV: input.vBusOverrideV,
        tStart: input.tStart,
        tEnd: input.tEnd,
      })
    : null;

  const highSide = hsRaw ? summarizeSwitchWaveform(hsRaw) : null;
  const lowSide = lsRaw ? summarizeSwitchWaveform(lsRaw) : null;

  if (hsRaw) warnings.push(...hsRaw.warnings.map((w) => `[上管波形] ${w}`));
  if (lsRaw) warnings.push(...lsRaw.warnings.map((w) => `[下管波形] ${w}`));

  const pCondW = (highSide?.pCondW ?? 0) + (lowSide?.pCondW ?? 0);
  const pSwW = (highSide?.pSwW ?? 0) + (lowSide?.pSwW ?? 0);
  const pFreewheelW = (highSide?.pFreewheelW ?? 0) + (lowSide?.pFreewheelW ?? 0);
  const pTotalW = (highSide?.pTotalW ?? 0) + (lowSide?.pTotalW ?? 0);

  const dpwmClampDetected = Boolean(highSide?.clampedDetected || lowSide?.clampedDetected);
  const hasOffStateDiodeFreewheel = (res: MosWaveformLossResult | null): boolean => {
    if (!res || res.time.length < 4) return false;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (let i = 0; i < res.vgs.length; i++) {
      const g = res.vgs[i];
      if (!Number.isFinite(g)) continue;
      if (g < vMin) vMin = g;
      if (g > vMax) vMax = g;
    }
    const vgsMid = Number.isFinite(vMin) && Number.isFinite(vMax) && vMax - vMin > 1 ? vMin + 0.5 * (vMax - vMin) : 2.5;
    let hits = 0;
    for (let i = 0; i < res.time.length; i++) {
      if (res.vgs[i] < vgsMid * 0.6 && res.vds[i] < -0.35 && res.ids[i] < -0.25) {
        hits++;
        if (hits >= 3) return true;
      }
    }
    return false;
  };
  const deadTimeFreewheelDetected =
    pFreewheelW > 1e-4 || hasOffStateDiodeFreewheel(hsRaw) || hasOffStateDiodeFreewheel(lsRaw);

  // Determine load current direction & reversal from HS/LS drain current signatures
  const hsPos = Boolean(highSide?.hasPositiveCurrent);
  const hsNeg = Boolean(highSide?.hasNegativeCurrent);
  const lsPos = Boolean(lowSide?.hasPositiveCurrent);
  const lsNeg = Boolean(lowSide?.hasNegativeCurrent);
  const currentReversalDetected = (hsPos && hsNeg) || (lsPos && lsNeg);

  let dominantPolarity: HalfBridgeWaveformCalibration['dominantPolarity'] = 'zero';
  if (currentReversalDetected) {
    dominantPolarity = 'bidirectional';
  } else if (hsPos || lsNeg) {
    dominantPolarity = 'positive_hs_active';
  } else if (lsPos || hsNeg) {
    dominantPolarity = 'negative_ls_active';
  }

  let provenance: 'waveform_calibrated' | 'estimated_leg_split' = 'estimated_leg_split';
  let activeSwitchSwShare = 1.0;
  let syncSwitchSwShare = 0.0;
  let measuredHsSwShare: number | null = null;

  if (highSide && lowSide) {
    const pSwHsPos = Math.max(0, highSide.pSwW);
    const pSwLsPos = Math.max(0, lowSide.pSwW);
    const pSwSum = pSwHsPos + pSwLsPos;

    if (pSwSum > 1e-6) {
      provenance = 'waveform_calibrated';
      measuredHsSwShare = pSwHsPos / pSwSum;

      if (dominantPolarity === 'positive_hs_active') {
        activeSwitchSwShare = Math.max(0.5, Math.min(1.0, pSwHsPos / pSwSum));
        syncSwitchSwShare = 1 - activeSwitchSwShare;
        notes.push(
          `正向相电流工况 (I_ph>0)：实测上管硬开关占比 ${(activeSwitchSwShare * 100).toFixed(1)}% (${highSide.pSwW.toFixed(3)}W)，下管同步/反向恢复占比 ${(syncSwitchSwShare * 100).toFixed(1)}% (${lowSide.pSwW.toFixed(3)}W)。`
        );
      } else if (dominantPolarity === 'negative_ls_active') {
        activeSwitchSwShare = Math.max(0.5, Math.min(1.0, pSwLsPos / pSwSum));
        syncSwitchSwShare = 1 - activeSwitchSwShare;
        notes.push(
          `反向相电流工况 (I_ph<0)：实测下管硬开关占比 ${(activeSwitchSwShare * 100).toFixed(1)}% (${lowSide.pSwW.toFixed(3)}W)，上管同步/反向恢复占比 ${(syncSwitchSwShare * 100).toFixed(1)}% (${highSide.pSwW.toFixed(3)}W)。`
        );
      } else {
        // Bidirectional capture: measure active share from hard-event vs ZVS-event power separation
        let hardE = 0;
        let zvsE = 0;
        for (const ev of hsRaw!.events) {
          if (ev.isZvsSoft) zvsE += Math.max(0, ev.energySignedJ);
          else hardE += Math.max(0, ev.energySignedJ);
        }
        for (const ev of lsRaw!.events) {
          if (ev.isZvsSoft) zvsE += Math.max(0, ev.energySignedJ);
          else hardE += Math.max(0, ev.energySignedJ);
        }
        const totE = hardE + zvsE;
        activeSwitchSwShare = totE > 1e-12 ? Math.max(0.5, Math.min(1.0, hardE / totE)) : 0.92;
        syncSwitchSwShare = 1 - activeSwitchSwShare;
        notes.push(
          `双向电流换向工况：按硬开关事件 (${(activeSwitchSwShare * 100).toFixed(1)}%) 与 ZVS/同步管 (${(syncSwitchSwShare * 100).toFixed(1)}%) 实测能量比例标定单管归属。`
        );
      }
    } else {
      warnings.push('上下管波形中实测开关功率近似为 0（可能处于 DPWM 钳位或纯直流导通），维持默认归属比例。');
    }
  } else {
    warnings.push(
      `当前仅提供了${highSide ? '上管' : '下管'}单侧波形，无法直接交叉核对对管开关损耗，单管归属仍标记为「估算」。`
    );
  }

  if (deadTimeFreewheelDetected) {
    notes.push(
      `死区续流核对：上管体二极管续流=${(highSide?.pFreewheelW ?? 0).toFixed(3)}W，下管体二极管续流=${(lowSide?.pFreewheelW ?? 0).toFixed(3)}W（已从开关窗口中独立剥离）。`
    );
  }
  if (dpwmClampDetected) {
    notes.push('检测到 DPWM 钳位或无开关区间，钳位段开关损耗为 0。');
  }

  const eossQrrDoubleCountAudit =
    '端口积分 ∫Vds·Ids dt 在单周期硬开关 (Eon+Eoff) 内已自然抵消无功 Coss 储能并包含体二极管反向恢复 Qrr 能量；若回填至单桥臂模型，须保持「Esw 已含 Qrr」与「Esw 已含 Eoss」勾选以防重复计入。';

  return {
    provenance,
    highSide,
    lowSide,
    legMeasured: {
      pCondW,
      pSwW,
      pFreewheelW,
      pTotalW,
    },
    activeSwitchSwShare,
    syncSwitchSwShare,
    measuredHsSwShare,
    dominantPolarity,
    currentReversalDetected,
    dpwmClampDetected,
    deadTimeFreewheelDetected,
    eossQrrDoubleCountAudit,
    notes,
    warnings,
  };
}

/**
 * Evaluates instantaneous single-leg HS and LS losses at a single electrical angle `thetaDeg`
 * using user-supplied fixed junction temperatures `(tjHighC, tjLowC)`, bypassing all thermal models.
 */
function evaluateSingleLegInstantaneous(params: {
  phase: SingleLegPhase;
  thetaRad: number;
  idPeakA: number;
  iqPeakA: number;
  pfAngleRad: number;
  tjHighC: number;
  tjLowC: number;
  mos: FocMosParams;
  ctrl: FocControlParams;
  activeSwitchSwShare: number;
  syncSwitchSwShare: number;
  perSwitchDpt?: { high?: DptOperatingPoint[]; low?: DptOperatingPoint[] } | null;
}): SingleLegAngleSample {
  const {
    phase,
    thetaRad,
    idPeakA,
    iqPeakA,
    pfAngleRad,
    tjHighC,
    tjLowC,
    mos,
    ctrl,
    activeSwitchSwShare,
    syncSwitchSwShare,
    perSwitchDpt,
  } = params;

  // Match steadySolver.ts inverse amplitude-invariant Park/Clarke convention so
  // locked-rotor θe=90° gives Ia=Iq, Ib=Ic=-Iq/2 and rotating cycle averages match identically.
  const root3 = Math.sqrt(3);
  const iAlpha = idPeakA * Math.cos(thetaRad) + iqPeakA * Math.sin(thetaRad);
  const iBeta = idPeakA * Math.sin(thetaRad) - iqPeakA * Math.cos(thetaRad);
  const ia = iAlpha;
  const ib = -0.5 * iAlpha + (root3 / 2) * iBeta;
  const ic = -0.5 * iAlpha - (root3 / 2) * iBeta;
  const phaseCurrents = [ia, ib, ic] as const;
  const iPhase = phaseCurrents[PHASE_INDEX[phase]];

  const thetaI = Math.hypot(iAlpha, iBeta) >= 1e-9
    ? Math.atan2(iBeta, iAlpha)
    : thetaRad - Math.PI / 2;
  const dutyRes = computeDutyFromVoltageAngle(thetaI + pfAngleRad, ctrl.modulation, ctrl.modDepthM);
  if (dutyRes.overmodulated) {
    throw new Error(
      `单桥臂稳态模型目前仅接受线性调制区：${ctrl.modulation} 请求 m=${ctrl.modDepthM.toFixed(4)}，上限=${dutyRes.linearCeilingM.toFixed(4)}。`
    );
  }
  const duties = [dutyRes.da, dutyRes.db, dutyRes.dc] as const;
  const dRaw = duties[PHASE_INDEX[phase]];

  const clamped = dRaw <= 1e-12 || dRaw >= 1 - 1e-12;

  // Base leg evaluation via validated lossModel primitive (handles dead-time, narrow-pulse guard,
  // Rds(Tj_H) / Rds(Tj_L), DPT LUT, Eoss curve, and Qrr/Eoss anti-double-counting)
  const base = computePhaseMosLosses(
    iPhase,
    dRaw,
    ctrl.vBusConstV,
    tjHighC,
    tjLowC,
    ctrl.modulation,
    ctrl.fswHz,
    ctrl.tDeadNs,
    mos
  );
  let pHighSwW = base.pHighSw;
  let pLowSwW = base.pLowSw;

  if (!clamped) {
    if (perSwitchDpt?.high?.length && perSwitchDpt?.low?.length) {
      // Independent HS & LS DPT lookup: evaluate HS with HS LUT and LS with LS LUT
      const hsLeg = computePhaseMosLosses(
        iPhase,
        dRaw,
        ctrl.vBusConstV,
        tjHighC,
        tjLowC,
        ctrl.modulation,
        ctrl.fswHz,
        ctrl.tDeadNs,
        { ...mos, dptLut: perSwitchDpt.high }
      );
      const lsLeg = computePhaseMosLosses(
        iPhase,
        dRaw,
        ctrl.vBusConstV,
        tjHighC,
        tjLowC,
        ctrl.modulation,
        ctrl.fswHz,
        ctrl.tDeadNs,
        { ...mos, dptLut: perSwitchDpt.low }
      );
      if (Math.abs(iPhase) < 1e-3) {
        const legSw = 0.5 * (hsLeg.pHighSw + hsLeg.pLowSw + lsLeg.pHighSw + lsLeg.pLowSw);
        pHighSwW = 0.5 * legSw;
        pLowSwW = 0.5 * legSw;
      } else if (iPhase > 0) {
        pHighSwW = hsLeg.pHighSw;
        pLowSwW = lsLeg.pLowSw;
      } else {
        pHighSwW = hsLeg.pHighSw;
        pLowSwW = lsLeg.pLowSw;
      }
    } else {
      const pLegSw = base.pHighSw + base.pLowSw;
      if (Math.abs(iPhase) < 1e-3) {
        // Fix zero-current asymmetry: split purely capacitive zero-current switching 50/50
        pHighSwW = 0.5 * pLegSw;
        pLowSwW = 0.5 * pLegSw;
      } else if (activeSwitchSwShare < 0.999999) {
        // Apply waveform-calibrated active/synchronous attribution while conserving exact leg total
        if (iPhase > 0) {
          pHighSwW = pLegSw * activeSwitchSwShare;
          pLowSwW = pLegSw * syncSwitchSwShare;
        } else {
          pHighSwW = pLegSw * syncSwitchSwShare;
          pLowSwW = pLegSw * activeSwitchSwShare;
        }
      }
    }
  }

  const pHighTotalW = base.pHighCond + pHighSwW + base.pHighDead;
  const pLowTotalW = base.pLowCond + pLowSwW + base.pLowDead;

  return {
    thetaDeg: ((thetaRad * 180) / Math.PI + 360) % 360,
    iPhaseA: iPhase,
    dutyHigh: dRaw,
    clamped,
    pHighCondW: base.pHighCond,
    pHighSwW,
    pHighDeadW: base.pHighDead,
    pHighTotalW,
    pLowCondW: base.pLowCond,
    pLowSwW,
    pLowDeadW: base.pLowDead,
    pLowTotalW,
  };
}

/**
 * Solves single half-bridge leg (Phase A, B, or C) power loss at user-specified HS & LS
 * junction temperatures `(tjHighC, tjLowC)`, averaged across one complete electrical cycle
 * (or evaluated at a single fixed electrical angle for locked-rotor mode).
 *
 * Completely bypasses thermal-network / temperature-rise / heatsink / derating solvers.
 */
export function solveSingleLegPowerLoss(options: SolveSingleLegPowerLossOptions): SingleLegPowerLossResult {
  const { phase, tjHighC, tjLowC, mos, ctrl, operatingPoint, waveformCalibration, perSwitchDpt } = options;

  if (!Number.isFinite(tjHighC) || tjHighC < -60 || tjHighC > 250) {
    throw new Error(`上管给定结温 Tj_HS (${tjHighC}°C) 超出合理物理范围 (-60~250°C)。`);
  }
  if (!Number.isFinite(tjLowC) || tjLowC < -60 || tjLowC > 250) {
    throw new Error(`下管给定结温 Tj_LS (${tjLowC}°C) 超出合理物理范围 (-60~250°C)。`);
  }
  if (!Number.isFinite(ctrl.vBusConstV) || ctrl.vBusConstV <= 0) {
    throw new Error('母线电压 Vbus 必须为正数。');
  }
  if (!Number.isFinite(ctrl.fswHz) || ctrl.fswHz <= 0) {
    throw new Error('开关频率 f_sw 必须为正数。');
  }
  if (!Number.isFinite(ctrl.tDeadNs) || ctrl.tDeadNs < 0) {
    throw new Error('死区时间 t_dead 不能为负数。');
  }
  const modLimit = getLinearModulationLimit(ctrl.modulation);
  if (!Number.isFinite(ctrl.modDepthM) || ctrl.modDepthM < 0 || ctrl.modDepthM > modLimit + 1e-9) {
    throw new Error(
      `调制度 m=${ctrl.modDepthM} 超出 ${ctrl.modulation} 线性调制范围 [0, ${modLimit.toFixed(4)}]。`
    );
  }
  if (!Number.isFinite(mos.rdsOn25Mohm) || mos.rdsOn25Mohm <= 0) {
    throw new Error('Rds(on)@25°C 必须为正数。');
  }

  validateMosEnergyAccounting(mos);

  const iqPeakA = Number.isFinite(operatingPoint.iqPeakA) ? operatingPoint.iqPeakA : 0;
  const idPeakA = Number.isFinite(operatingPoint.idPeakA) ? operatingPoint.idPeakA! : 0;
  const iPhasePeakA = Math.hypot(idPeakA, iqPeakA);
  const iPhaseRmsA = iPhasePeakA / Math.SQRT2;
  const pfAngleRad = ((Number.isFinite(ctrl.pfAngleDeg) ? ctrl.pfAngleDeg : 0) * Math.PI) / 180;
  const electricalFrequencyHz = Math.max(0, Number.isFinite(operatingPoint.electricalFrequencyHz) ? operatingPoint.electricalFrequencyHz! : 100);

  // Evaluate Rds(Tj) directly at user-given Tj_HS and Tj_LS (throws if outside curve domain or Vgs mismatch)
  const rdsHighMohm = mos.rdsOn25Mohm * getFocMosRdsFactorAtTj(mos, tjHighC);
  const rdsLowMohm = mos.rdsOn25Mohm * getFocMosRdsFactorAtTj(mos, tjLowC);

  const warnings: string[] = [];

  // Determine switching-loss attribution provenance & split ratios
  let attributionProvenance: SwitchingAttributionProvenance = 'estimated_leg_split';
  let activeSwitchSwShare = 1.0;
  let syncSwitchSwShare = 0.0;
  let attributionLabel = '单管开关归属：估算 (仅桥臂/单管数据)';
  let attributionNote =
    '当前仅依据单管标量或单组 DPT 数据，按相电流方向将硬开关主体归属主导通管、Coss 均分；桥臂总开关损耗守恒，但上下管单管分配为模型估算。导入上下管实测波形可升级为波形校验。';

  if (waveformCalibration && waveformCalibration.provenance === 'waveform_calibrated') {
    attributionProvenance = 'waveform_calibrated';
    activeSwitchSwShare = waveformCalibration.activeSwitchSwShare;
    syncSwitchSwShare = waveformCalibration.syncSwitchSwShare;
    attributionLabel = `单管开关归属：上下管波形校验 (${(activeSwitchSwShare * 100).toFixed(0)}% / ${(syncSwitchSwShare * 100).toFixed(0)}%)`;
    attributionNote =
      `已按同工况上下管实测波形校准单管开关分配（硬开关主动管 ${(activeSwitchSwShare * 100).toFixed(1)}%，同步/体二极管侧 ${(syncSwitchSwShare * 100).toFixed(1)}%），并保持桥臂总开关损耗严格守恒。`;
    warnings.push(...waveformCalibration.warnings);
  } else if (perSwitchDpt?.high?.length && perSwitchDpt?.low?.length) {
    attributionProvenance = 'per_switch_dpt';
    attributionLabel = '单管开关归属：逐管 DPT 查表校验';
    attributionNote = '上下管分别使用独立的 DPT 开关损耗 LUT 查表计算。';
  } else if (waveformCalibration) {
    warnings.push(...waveformCalibration.warnings);
  }

  if (mos.dptLut && mos.dptLut.length > 0) {
    warnings.push(
      `已复用 DPT 开关损耗 LUT (${mos.dptLut.length} 点)，分别按给定结温 Tj_HS=${tjHighC.toFixed(1)}°C / Tj_LS=${tjLowC.toFixed(1)}°C 参与查表。`
    );
  }

  const evaluateAtGrid = (nSamples: number) => {
    let hCond = 0;
    let hSw = 0;
    let hDead = 0;
    let lCond = 0;
    let lSw = 0;
    let lDead = 0;
    let clampedCnt = 0;
    const profile: SingleLegAngleSample[] = [];
    const profileStride = Math.max(1, Math.floor(nSamples / 180));

    for (let i = 0; i < nSamples; i++) {
      const thetaRad = ((i + 0.5) / nSamples) * 2 * Math.PI;
      const sample = evaluateSingleLegInstantaneous({
        phase,
        thetaRad,
        idPeakA,
        iqPeakA,
        pfAngleRad,
        tjHighC,
        tjLowC,
        mos,
        ctrl,
        activeSwitchSwShare,
        syncSwitchSwShare,
        perSwitchDpt,
      });
      hCond += sample.pHighCondW;
      hSw += sample.pHighSwW;
      hDead += sample.pHighDeadW;
      lCond += sample.pLowCondW;
      lSw += sample.pLowSwW;
      lDead += sample.pLowDeadW;
      if (sample.clamped) clampedCnt++;
      if (i % profileStride === 0) profile.push(sample);
    }

    const inv = 1 / nSamples;
    return {
      high: {
        tjC: tjHighC,
        rdsEffMohm: rdsHighMohm,
        pCondW: hCond * inv,
        pSwW: hSw * inv,
        pDeadW: hDead * inv,
        pTotalW: (hCond + hSw + hDead) * inv,
      },
      low: {
        tjC: tjLowC,
        rdsEffMohm: rdsLowMohm,
        pCondW: lCond * inv,
        pSwW: lSw * inv,
        pDeadW: lDead * inv,
        pTotalW: (lCond + lSw + lDead) * inv,
      },
      clampedFractionPct: (clampedCnt / nSamples) * 100,
      profile,
    };
  };

  let high: SwitchPowerBreakdown;
  let low: SwitchPowerBreakdown;
  let clampedFractionPct = 0;
  let angleProfile: SingleLegAngleSample[] = [];
  let integrationSamples = 1;
  let integrationErrorPct: number | null = null;
  let electricalAngleDeg: number | null = null;

  if (operatingPoint.mode === 'locked_rotor') {
    const rawDeg = operatingPoint.electricalAngleDeg;
    if (rawDeg === undefined || !Number.isFinite(rawDeg)) {
      throw new Error('固定电角度模式必须输入 0°～360° 的有效电角度 θe。');
    }
    electricalAngleDeg = ((rawDeg % 360) + 360) % 360;
    const sample = evaluateSingleLegInstantaneous({
      phase,
      thetaRad: (electricalAngleDeg * Math.PI) / 180,
      idPeakA,
      iqPeakA,
      pfAngleRad,
      tjHighC,
      tjLowC,
      mos,
      ctrl,
      activeSwitchSwShare,
      syncSwitchSwShare,
      perSwitchDpt,
    });
    high = {
      tjC: tjHighC,
      rdsEffMohm: rdsHighMohm,
      pCondW: sample.pHighCondW,
      pSwW: sample.pHighSwW,
      pDeadW: sample.pHighDeadW,
      pTotalW: sample.pHighTotalW,
    };
    low = {
      tjC: tjLowC,
      rdsEffMohm: rdsLowMohm,
      pCondW: sample.pLowCondW,
      pSwW: sample.pLowSwW,
      pDeadW: sample.pLowDeadW,
      pTotalW: sample.pLowTotalW,
    };
    clampedFractionPct = sample.clamped ? 100 : 0;
    // Also build a 180-point reference sweep curve so the plot remains informative with marker at θe
    angleProfile = evaluateAtGrid(180).profile;
  } else {
    let nFine = Math.max(180, Math.round(options.integrationSamples ?? 720));
    let fine = evaluateAtGrid(nFine);
    const coarse = evaluateAtGrid(Math.max(90, Math.round(nFine / 2)));
    const pFine = fine.high.pTotalW + fine.low.pTotalW;
    const pCoarse = coarse.high.pTotalW + coarse.low.pTotalW;
    let relErrPct = pFine > 1e-9 ? (Math.abs(pFine - pCoarse) / pFine) * 100 : 0;
    if (relErrPct > 0.2 && nFine < 2880) {
      nFine *= 2;
      const refined = evaluateAtGrid(nFine);
      const pRef = refined.high.pTotalW + refined.low.pTotalW;
      relErrPct = pRef > 1e-9 ? (Math.abs(pRef - pFine) / pRef) * 100 : 0;
      fine = refined;
    }
    high = fine.high;
    low = fine.low;
    clampedFractionPct = fine.clampedFractionPct;
    angleProfile = fine.profile;
    integrationSamples = nFine;
    integrationErrorPct = relErrPct;
  }

  const legTotal = {
    pCondW: high.pCondW + low.pCondW,
    pSwW: high.pSwW + low.pSwW,
    pDeadW: high.pDeadW + low.pDeadW,
    pTotalW: high.pTotalW + low.pTotalW,
  };

  return {
    phase,
    mode: operatingPoint.mode,
    modulation: ctrl.modulation,
    vBusV: ctrl.vBusConstV,
    fswHz: ctrl.fswHz,
    tDeadNs: ctrl.tDeadNs,
    modDepthM: ctrl.modDepthM,
    pfAngleDeg: ctrl.pfAngleDeg,
    iqPeakA,
    idPeakA,
    iPhasePeakA,
    iPhaseRmsA,
    electricalFrequencyHz,
    electricalAngleDeg,
    high,
    low,
    legTotal,
    clampedFractionPct,
    integrationSamples,
    integrationErrorPct,
    attributionProvenance,
    attributionLabel,
    attributionNote,
    activeSwitchSwShareUsed: activeSwitchSwShare,
    syncSwitchSwShareUsed: syncSwitchSwShare,
    waveformCalibration: waveformCalibration ?? null,
    angleProfile,
    warnings,
  };
}
