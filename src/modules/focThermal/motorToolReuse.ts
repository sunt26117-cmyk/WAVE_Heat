/**
 * WAVE-Test Motor Tool Reuse Layer for Single-Leg / Half-Bridge Auto-Fill
 *
 * Reuses existing verified oscilloscope & motor modules instead of duplicating math:
 * 1. Phase current peak `phaseCurrentPeakA`:
 *    - Selected phase current channel (Ia / Ib / Ic / Iload) over complete electrical cycles when available
 *    - Three-phase Clarke vector magnitude via `computeClarkeFromChannels` (never misassigned to Iq!)
 * 2. True rotor `Id / Iq`:
 *    - ONLY computed via `computeParkFromChannels` when an independent rotor electrical angle channel θe
 *      (plus user-specified zero offset) is provided. Never fabricates Iq from single-phase peak!
 * 3. Dual-gate directional dead-time & PWM frequency:
 *    - Reuses `analyzePwmSwitchingAndDeadTime` (with threshold-interpolated high->low and low->high dead-time).
 * 4. Electrical frequency `feHz`:
 *    - Reuses `analyzeBldcHallCommutation` prioritizing complete, sequence-valid 6-step Hall cycles.
 */

import type { WaveformChannel } from '../../types/models';
import { computeClarkeFromChannels, computeParkFromChannels } from '../transforms';
import { analyzeBldcHallCommutation, analyzePwmSwitchingAndDeadTime } from '../bldcAnalysis';
import { parseSiUnitScale } from '../thermalEngine';
import type { GlobalChannelMapState } from '../thermalChannelMatcher';
import type { SingleLegPhase } from './singleLegLoss';

export interface MotorToolDerivedParams {
  /** Selected phase peak current (A) — strictly separated from Iq! */
  phaseCurrentPeakA: number | null;
  phaseCurrentSource: string | null;
  phaseCurrentTooltip: string | null;
  /** True rotor d-axis current (A) — populated ONLY with independent rotor angle θe + Park transform. */
  idPeakA: number | null;
  /** True rotor q-axis current (A) — populated ONLY with independent rotor angle θe + Park transform. */
  iqPeakA: number | null;
  dqTooltip: string | null;
  /** Electrical frequency (Hz) from complete-cycle Hall decoding or multi-cycle phase current. */
  feHz: number | null;
  feSource: string | null;
  feTooltip: string | null;
  /** PWM switching frequency (kHz) from gate channel via BLDC PWM analyzer. */
  fswKhz: number | null;
  fswTooltip: string | null;
  /** Bidirectional dead-time (ns) from dual-gate VHgs & VLgs via BLDC PWM analyzer. */
  tDeadAvgNs: number | null;
  tDeadHighToLowNs: number | null;
  tDeadLowToHighNs: number | null;
  tDeadHighToLowCount: number;
  tDeadLowToHighCount: number;
  tDeadTooltip: string | null;
  deadTimeReliable: boolean;
}

function makeTempSyntheticChannel(
  id: string,
  name: string,
  unit: string,
  t: Float64Array,
  v: Float32Array
): WaveformChannel {
  const dt = t.length > 1 ? t[1] - t[0] : 1e-6;
  return {
    id,
    name,
    unit,
    color: '#38bdf8',
    visible: false,
    t,
    v,
    rawT: t,
    rawV: v,
    fs: dt > 0 ? 1 / dt : null,
    dt: dt > 0 ? dt : null,
    isMath: true,
    sourceChannelIds: [],
    vMin: -100,
    vMax: 100,
    hasEdits: false,
    metadata: {
      originalSampleCount: t.length,
      originalTimeStart: t.length > 0 ? t[0] : 0,
      originalTimeEnd: t.length > 0 ? t[t.length - 1] : 0,
      isUniformSampling: true,
      nominalDt: dt,
      medianDt: dt,
      meanDt: dt,
      minDt: dt,
      maxDt: dt,
      jitterRms: 0,
      jitterMax: 0,
      droppedSamples: 0,
      invalidSamples: 0,
      sampleRate: dt > 0 ? 1 / dt : null,
      qualityStatus: 'uniform',
      gapCount: 0,
      gapIndices: [],
      timebasePolicy: 'measured-clock',
    },
  };
}

/**
 * Extracts exact peak amplitude over complete electrical cycles (using positive-going zero crossings
 * when >= 1 complete AC cycle is present, otherwise over the full finite span of the phase channel).
 */
export function measureSelectedPhaseCurrentPeak(
  ch: WaveformChannel
): { peakA: number | null; completeCycles: number; feHz: number | null; tooltip: string } {
  const t = !ch.hasEdits && ch.rawT && ch.rawV ? ch.rawT : ch.t;
  const v = !ch.hasEdits && ch.rawT && ch.rawV ? ch.rawV : ch.v;
  const n = Math.min(t.length, v.length);
  if (n < 16) return { peakA: null, completeCycles: 0, feHz: null, tooltip: '' };

  let scale = 1;
  try {
    scale = parseSiUnitScale(ch.unit, 'A', ch.name, { strict: true });
  } catch {
    return { peakA: null, completeCycles: 0, feHz: null, tooltip: '' };
  }

  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < n; i++) {
    const val = v[i] * scale;
    if (!Number.isFinite(val)) continue;
    if (val < minV) minV = val;
    if (val > maxV) maxV = val;
  }
  if (!Number.isFinite(minV) || !Number.isFinite(maxV) || maxV - minV < 0.2) {
    return { peakA: null, completeCycles: 0, feHz: null, tooltip: '' };
  }

  // Smooth with a small moving window to find clean fundamental zero crossings even with PWM ripple
  const win = Math.max(3, Math.min(41, Math.floor(n / 80) | 1));
  const half = win >> 1;
  const smooth = new Float32Array(n);
  let sum = 0;
  let cnt = 0;
  for (let i = 0; i < Math.min(n, half + 1); i++) {
    const val = v[i] * scale;
    if (Number.isFinite(val)) {
      sum += val;
      cnt++;
    }
  }
  for (let i = 0; i < n; i++) {
    if (i + half < n && i > 0) {
      const addV = v[i + half] * scale;
      if (Number.isFinite(addV)) {
        sum += addV;
        cnt++;
      }
    }
    if (i - half - 1 >= 0) {
      const remV = v[i - half - 1] * scale;
      if (Number.isFinite(remV)) {
        sum -= remV;
        cnt--;
      }
    }
    smooth[i] = cnt > 0 ? sum / cnt : 0;
  }

  const isBipolar = minV < -0.15 * Math.abs(maxV) && maxV > 0.15 * Math.abs(minV);
  const upCrossIdx: number[] = [];
  const upCrossT: number[] = [];
  if (isBipolar) {
    const hyst = 0.15 * Math.max(Math.abs(maxV), Math.abs(minV));
    let armed = smooth[0] <= -hyst;
    for (let i = 1; i < n; i++) {
      if (smooth[i] <= -hyst) armed = true;
      if (armed && smooth[i - 1] <= 0 && smooth[i] > 0) {
        const dv = smooth[i] - smooth[i - 1];
        const frac = dv > 1e-12 ? (0 - smooth[i - 1]) / dv : 0.5;
        upCrossIdx.push(i);
        upCrossT.push(t[i - 1] + frac * (t[i] - t[i - 1]));
        armed = false;
      }
    }
  }

  const completeCycles = upCrossT.length >= 2 ? upCrossT.length - 1 : 0;
  const i0 = completeCycles >= 1 ? upCrossIdx[0] : 0;
  const i1 = completeCycles >= 1 ? upCrossIdx[upCrossIdx.length - 1] : n - 1;

  // Use 99.5th percentile of |i| inside the complete electrical cycle span to resist switching spikes
  const absVals: number[] = [];
  const step = Math.max(1, Math.floor((i1 - i0 + 1) / 4000));
  for (let i = i0; i <= i1; i += step) {
    const val = Math.abs(v[i] * scale);
    if (Number.isFinite(val)) absVals.push(val);
  }
  if (absVals.length === 0) return { peakA: null, completeCycles: 0, feHz: null, tooltip: '' };
  absVals.sort((a, b) => a - b);
  const peakA = absVals[Math.min(absVals.length - 1, Math.floor(absVals.length * 0.995))];

  let feHz: number | null = null;
  if (completeCycles >= 1) {
    const spanT = upCrossT[upCrossT.length - 1] - upCrossT[0];
    if (spanT > 1e-9) {
      const f = completeCycles / spanT;
      if (Number.isFinite(f) && f >= 0.5 && f <= 5000) feHz = f;
    }
  }

  const tooltip =
    completeCycles >= 1
      ? `来自所选相电流通道 "${ch.name}" ${completeCycles} 个完整电周期内峰值 Iph_pk=${peakA.toFixed(2)} A${feHz ? `（基波电频率 ${feHz.toFixed(1)} Hz）` : ''}。`
      : `来自通道 "${ch.name}" 峰值幅值 Iph_pk=${peakA.toFixed(2)} A（未满完整电周期，仅作相电流峰值参考）。`;

  return { peakA, completeCycles, feHz, tooltip };
}

export function extractMotorToolDerivedParams(input: {
  channels: Record<string, WaveformChannel>;
  globalMap: GlobalChannelMapState;
  selectedPhase: SingleLegPhase;
  rotorAngleOffsetDeg?: number;
  hallPolePairs?: number;
}): MotorToolDerivedParams {
  const getCh = (id: string | undefined): WaveformChannel | null =>
    id && input.channels[id] ? input.channels[id] : null;

  const chVhgs = getCh(input.globalMap.vhgs);
  const chVlgs = getCh(input.globalMap.vlgs);
  const chIa = getCh(input.globalMap.ia);
  const chIb = getCh(input.globalMap.ib);
  const chIc = getCh(input.globalMap.ic);
  const chIload = getCh(input.globalMap.iload);
  const chH1 = getCh(input.globalMap.hall1);
  const chH2 = getCh(input.globalMap.hall2);
  const chH3 = getCh(input.globalMap.hall3);
  const chAngle = getCh(input.globalMap.rotor_angle);

  let phaseCurrentPeakA: number | null = null;
  let phaseCurrentSource: string | null = null;
  let phaseCurrentTooltip: string | null = null;
  let idPeakA: number | null = null;
  let iqPeakA: number | null = null;
  let dqTooltip: string | null = null;
  let feHz: number | null = null;
  let feSource: string | null = null;
  let feTooltip: string | null = null;

  // 1. Selected phase current peak directly from selected phase channel (A->Ia, B->Ib, C->Ic)
  const selectedPhaseCh =
    input.selectedPhase === 'A'
      ? chIa
      : input.selectedPhase === 'B'
      ? chIb
      : chIc;
  if (selectedPhaseCh) {
    const phRes = measureSelectedPhaseCurrentPeak(selectedPhaseCh);
    if (phRes.peakA !== null && phRes.peakA > 0.05) {
      phaseCurrentPeakA = phRes.peakA;
      phaseCurrentSource = '波形提取';
      phaseCurrentTooltip = phRes.tooltip;
      if (phRes.feHz !== null) {
        feHz = phRes.feHz;
        feSource = '波形提取';
        feTooltip = `来自所选相电流 "${selectedPhaseCh.name}" ${phRes.completeCycles} 个完整电周期测得 fe=${phRes.feHz.toFixed(2)} Hz。`;
      }
    }
  }

  // 2. Three-phase Clarke vector magnitude via existing computeClarkeFromChannels (and Park ONLY when independent θe exists)
  if (chIa && chIb && chIc) {
    const clarke = computeClarkeFromChannels(chIa, chIb, chIc);
    if (clarke.valid && clarke.time.length >= 16) {
      let unitToA = 1;
      try {
        unitToA = parseSiUnitScale(clarke.unit, 'A', 'Clarke', { strict: true });
      } catch {
        unitToA = 1;
      }
      const mags: number[] = [];
      const step = Math.max(1, Math.floor(clarke.alpha.length / 4000));
      for (let i = 0; i < clarke.alpha.length; i += step) {
        const a = clarke.alpha[i] * unitToA;
        const b = clarke.beta[i] * unitToA;
        if (Number.isFinite(a) && Number.isFinite(b)) {
          mags.push(Math.hypot(a, b));
        }
      }
      if (mags.length >= 8) {
        mags.sort((x, y) => x - y);
        const clarkeMagA = mags[mags.length >> 1];
        if (phaseCurrentPeakA === null && Number.isFinite(clarkeMagA) && clarkeMagA > 0.05) {
          phaseCurrentPeakA = clarkeMagA;
          phaseCurrentSource = '波形提取';
          phaseCurrentTooltip = `复用 Clarke 变换 (Ia/Ib/Ic) 计算三相合成电流幅值 |I_αβ|=${clarkeMagA.toFixed(2)} A（平衡正弦下等于相电流峰值，不自动写入 Iq）。`;
        } else if (phaseCurrentPeakA !== null && phaseCurrentTooltip) {
          phaseCurrentTooltip += `（Clarke 三相合成幅值 |I_αβ|=${clarkeMagA.toFixed(2)} A 交叉核对）`;
        }
      }

      // Park transform ONLY when independent rotor electrical angle channel θe is mapped
      if (chAngle) {
        const alphaCh = makeTempSyntheticChannel('__clarke_a', 'I_alpha', clarke.unit, clarke.time, clarke.alpha);
        const betaCh = makeTempSyntheticChannel('__clarke_b', 'I_beta', clarke.unit, clarke.time, clarke.beta);
        const offsetRad = ((input.rotorAngleOffsetDeg ?? 0) * Math.PI) / 180;
        const park = computeParkFromChannels(alphaCh, betaCh, chAngle, offsetRad);
        if (park.valid && park.frameType === 'rotor_measured' && park.d.length >= 8) {
          let parkToA = 1;
          try {
            parkToA = parseSiUnitScale(park.unit, 'A', 'Park', { strict: true });
          } catch {
            parkToA = 1;
          }
          const dVals: number[] = [];
          const qVals: number[] = [];
          const pStep = Math.max(1, Math.floor(park.d.length / 4000));
          for (let i = 0; i < park.d.length; i += pStep) {
            const dv = park.d[i] * parkToA;
            const qv = park.q[i] * parkToA;
            if (Number.isFinite(dv) && Number.isFinite(qv)) {
              dVals.push(dv);
              qVals.push(qv);
            }
          }
          if (dVals.length >= 4) {
            dVals.sort((x, y) => x - y);
            qVals.sort((x, y) => x - y);
            idPeakA = dVals[dVals.length >> 1];
            iqPeakA = qVals[qVals.length >> 1];
            dqTooltip = `复用 Park 变换（Ia/Ib/Ic + 转子电角度 "${chAngle.name}"，零位偏置 ${(input.rotorAngleOffsetDeg ?? 0).toFixed(1)}°）测得 Id=${idPeakA.toFixed(2)} A, Iq=${iqPeakA.toFixed(2)} A。`;
          }
        }
      }
    }
  } else if (phaseCurrentPeakA === null && chIload) {
    const loadRes = measureSelectedPhaseCurrentPeak(chIload);
    if (loadRes.peakA !== null && loadRes.peakA > 0.05) {
      phaseCurrentPeakA = loadRes.peakA;
      phaseCurrentSource = '波形提取';
      phaseCurrentTooltip = loadRes.tooltip;
      if (loadRes.feHz !== null && feHz === null) {
        feHz = loadRes.feHz;
        feSource = '波形提取';
        feTooltip = `来自负载电流 "${chIload.name}" ${loadRes.completeCycles} 个完整电周期测得 fe=${loadRes.feHz.toFixed(2)} Hz。`;
      }
    }
  }

  // 3. Hall complete-cycle electrical frequency via existing analyzeBldcHallCommutation (prioritized for fe!)
  if (chH1 && chH2 && chH3) {
    const hall = analyzeBldcHallCommutation(chH1, chH2, chH3, input.hallPolePairs ?? 1);
    if (hall.valid) {
      const fHall = hall.completeElecFreqHz ?? hall.avgElecFreqHz;
      if (fHall !== null && Number.isFinite(fHall) && fHall >= 0.5 && fHall <= 5000) {
        feHz = fHall;
        feSource = '波形提取';
        feTooltip =
          (hall.completeElecCycleCount ?? 0) > 0
            ? `复用 BLDC Hall 解码（${hall.completeElecCycleCount} 个完整有效电周期，方向 ${hall.direction}）测得 fe=${fHall.toFixed(2)} Hz。`
            : `复用 BLDC Hall 解码（${hall.commutationCount} 个换相扇区，方向 ${hall.direction}）估算 fe=${fHall.toFixed(2)} Hz。`;
      }
    }
  }

  // 4. Dual-gate dead-time (high->low, low->high, threshold-interpolated) & PWM fsw via existing analyzePwmSwitchingAndDeadTime
  let fswKhz: number | null = null;
  let fswTooltip: string | null = null;
  let tDeadAvgNs: number | null = null;
  let tDeadHighToLowNs: number | null = null;
  let tDeadLowToHighNs: number | null = null;
  let tDeadHighToLowCount = 0;
  let tDeadLowToHighCount = 0;
  let tDeadTooltip: string | null = null;
  let deadTimeReliable = false;

  const primaryGate = chVhgs ?? chVlgs;
  const secondaryGate = chVhgs && chVlgs ? chVlgs : null;
  if (primaryGate) {
    const pwmRes = analyzePwmSwitchingAndDeadTime(primaryGate, secondaryGate, { highSignalRole: 'gate_h' });
    if (pwmRes.valid) {
      if (pwmRes.pwmFreqHz !== null && Number.isFinite(pwmRes.pwmFreqHz) && pwmRes.pwmFreqHz >= 500 && pwmRes.pwmFreqHz <= 2e6) {
        fswKhz = pwmRes.pwmFreqHz / 1000;
        fswTooltip = `复用 BLDC PWM 门极分析 ("${primaryGate.name}", ${pwmRes.pulseCount} 脉冲) 测得 f_sw=${fswKhz.toFixed(2)} kHz。`;
      }
      if (secondaryGate && pwmRes.deadTimeCount > 0 && pwmRes.deadTimeAvgSec !== null) {
        tDeadAvgNs = pwmRes.deadTimeAvgSec * 1e9;
        tDeadHighToLowNs =
          pwmRes.deadTimeHighToLowAvgSec !== null && pwmRes.deadTimeHighToLowAvgSec !== undefined
            ? pwmRes.deadTimeHighToLowAvgSec * 1e9
            : null;
        tDeadLowToHighNs =
          pwmRes.deadTimeLowToHighAvgSec !== null && pwmRes.deadTimeLowToHighAvgSec !== undefined
            ? pwmRes.deadTimeLowToHighAvgSec * 1e9
            : null;
        tDeadHighToLowCount = pwmRes.deadTimeHighToLowCount ?? 0;
        tDeadLowToHighCount = pwmRes.deadTimeLowToHighCount ?? 0;
        deadTimeReliable = pwmRes.deadTimeReliable;

        const dirParts: string[] = [];
        if (tDeadHighToLowNs !== null) {
          dirParts.push(`高关→低开 ${tDeadHighToLowNs.toFixed(1)} ns (${tDeadHighToLowCount}次)`);
        }
        if (tDeadLowToHighNs !== null) {
          dirParts.push(`低关→高开 ${tDeadLowToHighNs.toFixed(1)} ns (${tDeadLowToHighCount}次)`);
        }
        tDeadTooltip = `复用 BLDC 双门极死区（"${primaryGate.name}" / "${secondaryGate.name}" 门限交点插值）：均值 ${tDeadAvgNs.toFixed(1)} ns${dirParts.length > 0 ? ` · ${dirParts.join(' · ')}` : ''}。`;
      }
    }
  }

  return {
    phaseCurrentPeakA,
    phaseCurrentSource,
    phaseCurrentTooltip,
    idPeakA,
    iqPeakA,
    dqTooltip,
    feHz,
    feSource,
    feTooltip,
    fswKhz,
    fswTooltip,
    tDeadAvgNs,
    tDeadHighToLowNs,
    tDeadLowToHighNs,
    tDeadHighToLowCount,
    tDeadLowToHighCount,
    tDeadTooltip,
    deadTimeReliable,
  };
}
