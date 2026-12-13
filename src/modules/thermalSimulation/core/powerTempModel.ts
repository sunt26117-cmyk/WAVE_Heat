/**
 * Pure Power-vs-Temperature P(T) Model Kernel (Zero DOM / React Dependencies)
 *
 * Unifies 3 engineering sources into one canonical PowerTempModel:
 *   1. Direct multi-temperature power waveforms P(t) (Tab 2 without Vgs/Vds/Ids)
 *   2. Multi-temperature loss-breakdown extractions (Tab 2 full breakdown)
 *   3. MOS Selector WCCA analytical sweep over Tj (25..150 degC)
 */

import {
  THERMAL_CONTRACTS_SCHEMA_VERSION,
  type DirectPowerWaveResult,
  type DirectPowerWaveStepSample,
  type PowerTempModel,
  type PowerTempModelSourceKind,
  type PowerTempPoint,
} from '../../../contracts/thermalContracts';

export interface PowerEvalResult {
  powerW: number;
  extrapolated: boolean;
  clampedZero: boolean;
}

/**
 * Evaluates P(T) at temperature `tempC` [degC] using:
 * - Single sample: P(T) = P0 * (1 + alpha * (T - T0))
 * - Multi sample: piecewise-linear interpolation inside [T_min, T_max],
 *   and boundary-segment linear slope extrapolation outside [T_min, T_max].
 */
export function evaluatePowerAtTemp(model: PowerTempModel, tempC: number): PowerEvalResult {
  const pts = model.points;
  if (!pts || pts.length === 0 || !Number.isFinite(tempC)) {
    return { powerW: 0, extrapolated: false, clampedZero: false };
  }

  if (pts.length === 1) {
    const p0 = pts[0];
    const alpha =
      typeof model.singlePointAlphaPerC === 'number' && Number.isFinite(model.singlePointAlphaPerC)
        ? model.singlePointAlphaPerC
        : 0;
    const raw = p0.pTotalW * (1 + alpha * (tempC - p0.tempC));
    const clampedZero = raw < 0;
    return {
      powerW: clampedZero ? 0 : raw,
      extrapolated: Math.abs(tempC - p0.tempC) > 1e-6 && Math.abs(alpha) > 0,
      clampedZero,
    };
  }

  // Ensure sorted copy if caller bypassed builder
  const sorted =
    pts.every((p, i) => i === 0 || p.tempC >= pts[i - 1].tempC)
      ? pts
      : [...pts].sort((a, b) => a.tempC - b.tempC);

  const n = sorted.length;
  if (tempC <= sorted[0].tempC) {
    const dt = sorted[1].tempC - sorted[0].tempC;
    const slope = dt > 1e-9 ? (sorted[1].pTotalW - sorted[0].pTotalW) / dt : 0;
    const raw = sorted[0].pTotalW + slope * (tempC - sorted[0].tempC);
    const clampedZero = raw < 0;
    return {
      powerW: clampedZero ? 0 : raw,
      extrapolated: tempC < sorted[0].tempC - 1e-6,
      clampedZero,
    };
  }

  if (tempC >= sorted[n - 1].tempC) {
    const dt = sorted[n - 1].tempC - sorted[n - 2].tempC;
    const slope = dt > 1e-9 ? (sorted[n - 1].pTotalW - sorted[n - 2].pTotalW) / dt : 0;
    const raw = sorted[n - 1].pTotalW + slope * (tempC - sorted[n - 1].tempC);
    const clampedZero = raw < 0;
    return {
      powerW: clampedZero ? 0 : raw,
      extrapolated: tempC > sorted[n - 1].tempC + 1e-6,
      clampedZero,
    };
  }

  // Piecewise linear interior interpolation
  for (let i = 0; i < n - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (tempC >= a.tempC && tempC <= b.tempC) {
      const span = b.tempC - a.tempC;
      const frac = span > 1e-12 ? (tempC - a.tempC) / span : 0;
      const raw = a.pTotalW + frac * (b.pTotalW - a.pTotalW);
      const clampedZero = raw < 0;
      return {
        powerW: clampedZero ? 0 : raw,
        extrapolated: false,
        clampedZero,
      };
    }
  }

  return { powerW: Math.max(0, sorted[n - 1].pTotalW), extrapolated: false, clampedZero: false };
}

/**
 * Normalizes and deduplicates raw PowerTempPoint samples (averaging duplicates at identical temperature).
 */
export function normalizePowerTempPoints(rawPoints: PowerTempPoint[]): PowerTempPoint[] {
  const valid = rawPoints.filter(
    (p) => Number.isFinite(p.tempC) && Number.isFinite(p.pTotalW) && p.pTotalW >= 0
  );
  if (valid.length === 0) return [];
  const sorted = [...valid].sort((a, b) => a.tempC - b.tempC);
  const merged: PowerTempPoint[] = [];
  for (const pt of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && Math.abs(prev.tempC - pt.tempC) < 1e-4) {
      prev.pTotalW = 0.5 * (prev.pTotalW + pt.pTotalW);
      if (prev.pCondW !== undefined && pt.pCondW !== undefined) prev.pCondW = 0.5 * (prev.pCondW + pt.pCondW);
      if (prev.pTurnOnW !== undefined && pt.pTurnOnW !== undefined) prev.pTurnOnW = 0.5 * (prev.pTurnOnW + pt.pTurnOnW);
      if (prev.pTurnOffW !== undefined && pt.pTurnOffW !== undefined) prev.pTurnOffW = 0.5 * (prev.pTurnOffW + pt.pTurnOffW);
      if (prev.pFreewheelW !== undefined && pt.pFreewheelW !== undefined) prev.pFreewheelW = 0.5 * (prev.pFreewheelW + pt.pFreewheelW);
      if (prev.pUnclassifiedW !== undefined && pt.pUnclassifiedW !== undefined) prev.pUnclassifiedW = 0.5 * (prev.pUnclassifiedW + pt.pUnclassifiedW);
    } else {
      merged.push({ ...pt });
    }
  }
  return merged;
}

export function createPowerTempModel(params: {
  id?: string;
  name: string;
  sourceKind: PowerTempModelSourceKind;
  source: string;
  hasBreakdown: boolean;
  tempDomain?: 'junction' | 'pad';
  points: PowerTempPoint[];
  singlePointAlphaPerC?: number;
  conditionLabel?: string;
  /** Machine-readable comparison key. Never render the complete WCCA input as a label. */
  conditionKey?: string;
  packageName?: string;
  devicePartNumber?: string;
  notes?: string;
  parentIds?: string[];
}): PowerTempModel {
  const points = normalizePowerTempPoints(params.points);
  return {
    id: params.id || `ptm_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    schemaVersion: THERMAL_CONTRACTS_SCHEMA_VERSION,
    revision: 1,
    createdAtIso: new Date().toISOString(),
    source: params.source,
    parentIds: params.parentIds,
    notes: params.notes,
    name: params.name,
    sourceKind: params.sourceKind,
    hasBreakdown: params.hasBreakdown,
    tempDomain: params.tempDomain ?? 'junction',
    points,
    singlePointAlphaPerC: params.singlePointAlphaPerC,
    conditionLabel: params.conditionLabel,
    conditionKey: params.conditionKey,
    packageName: params.packageName,
    devicePartNumber: params.devicePartNumber,
  };
}

/**
 * Integrates a power waveform P(t) [W] over [tStart, tEnd] using exact trapezoidal integration
 * on the real timestamps (immune to non-uniform SPICE solver step sizes).
 */
export function integratePowerWaveformWindow(
  timeSec: Float64Array | number[],
  powerW: Float64Array | number[],
  tStartSec?: number,
  tEndSec?: number
): {
  valid: boolean;
  avgPowerW: number;
  energyJ: number;
  peakPowerW: number;
  minPowerW: number;
  windowStartSec: number;
  windowEndSec: number;
  durationSec: number;
  sampleCount: number;
  error?: string;
} {
  const n = Math.min(timeSec.length, powerW.length);
  if (n < 2) {
    return {
      valid: false,
      avgPowerW: 0,
      energyJ: 0,
      peakPowerW: 0,
      minPowerW: 0,
      windowStartSec: 0,
      windowEndSec: 0,
      durationSec: 0,
      sampleCount: n,
      error: '功率波形采样点数不足（至少需要 2 个点）。',
    };
  }

  const t0All = timeSec[0];
  const t1All = timeSec[n - 1];
  const winStart = tStartSec !== undefined && Number.isFinite(tStartSec) ? Math.max(t0All, tStartSec) : t0All;
  const winEnd = tEndSec !== undefined && Number.isFinite(tEndSec) ? Math.min(t1All, tEndSec) : t1All;

  if (!(winEnd > winStart)) {
    return {
      valid: false,
      avgPowerW: 0,
      energyJ: 0,
      peakPowerW: 0,
      minPowerW: 0,
      windowStartSec: winStart,
      windowEndSec: winEnd,
      durationSec: 0,
      sampleCount: 0,
      error: '分析时间窗无效（结束时间必须大于开始时间）。',
    };
  }

  // Locate indices spanning [winStart, winEnd] with exact linear interpolation at boundary cuts
  let energyJ = 0;
  let peakW = -Infinity;
  let minW = Infinity;
  let count = 0;

  for (let i = 0; i < n - 1; i++) {
    const ta = timeSec[i];
    const tb = timeSec[i + 1];
    if (!Number.isFinite(ta) || !Number.isFinite(tb) || tb <= ta) continue;
    if (tb <= winStart || ta >= winEnd) continue;

    const pa = powerW[i];
    const pb = powerW[i + 1];
    if (!Number.isFinite(pa) || !Number.isFinite(pb)) continue;

    const segStart = Math.max(ta, winStart);
    const segEnd = Math.min(tb, winEnd);
    const dt = segEnd - segStart;
    if (dt <= 0) continue;

    const span = tb - ta;
    const pSegA = pa + ((segStart - ta) / span) * (pb - pa);
    const pSegB = pa + ((segEnd - ta) / span) * (pb - pa);

    energyJ += 0.5 * (pSegA + pSegB) * dt;
    if (pSegA > peakW) peakW = pSegA;
    if (pSegB > peakW) peakW = pSegB;
    if (pSegA < minW) minW = pSegA;
    if (pSegB < minW) minW = pSegB;
    count++;
  }

  const durationSec = winEnd - winStart;
  if (count === 0 || !(durationSec > 0)) {
    return {
      valid: false,
      avgPowerW: 0,
      energyJ: 0,
      peakPowerW: 0,
      minPowerW: 0,
      windowStartSec: winStart,
      windowEndSec: winEnd,
      durationSec: 0,
      sampleCount: 0,
      error: '选定时间窗内没有有效的功率波形数据。',
    };
  }

  return {
    valid: true,
    avgPowerW: energyJ / durationSec,
    energyJ,
    peakPowerW: peakW,
    minPowerW: minW,
    windowStartSec: winStart,
    windowEndSec: winEnd,
    durationSec,
    sampleCount: count + 1,
  };
}

export interface DirectPowerWaveInputTrace {
  stepKey: string;
  tempC: number;
  channelName: string;
  timeSec: Float64Array | number[];
  powerW: Float64Array | number[];
}

/**
 * Generates a pure total-power-vs-temperature model P(T) directly from one or more
 * power waveforms P(t) at different temperatures (without requiring Vgs/Vds/Ids decomposition).
 */
export function extractDirectPowerTempModel(params: {
  modelName: string;
  traces: DirectPowerWaveInputTrace[];
  tStartSec?: number;
  tEndSec?: number;
  singlePointAlphaPerC?: number;
  subcktName?: string;
}): DirectPowerWaveResult {
  const warnings: string[] = [];
  const errors: string[] = [];
  const samples: DirectPowerWaveStepSample[] = [];

  if (!params.traces || params.traces.length === 0) {
    return {
      valid: false,
      powerChannelName: '',
      windowStartSec: 0,
      windowEndSec: 0,
      samples: [],
      model: null,
      spiceLibText: '',
      warnings,
      errors: ['未提供功率波形通道，请在全局通道映射中指定功率通道 P。'],
    };
  }

  let winStart = Infinity;
  let winEnd = -Infinity;

  for (const tr of params.traces) {
    if (!Number.isFinite(tr.tempC)) {
      warnings.push(`跳过无效温度标签的功率波形：${tr.channelName}`);
      continue;
    }
    const integ = integratePowerWaveformWindow(tr.timeSec, tr.powerW, params.tStartSec, params.tEndSec);
    if (!integ.valid) {
      warnings.push(`温度 ${tr.tempC}°C (${tr.channelName}) 积分失败：${integ.error || '无有效数据'}`);
      continue;
    }
    if (integ.avgPowerW < 0) {
      warnings.push(
        `温度 ${tr.tempC}°C 平均功率为负值 (${integ.avgPowerW.toFixed(4)} W)，请确认探头/电流参考方向；已取绝对值前请核查。`
      );
    }
    winStart = Math.min(winStart, integ.windowStartSec);
    winEnd = Math.max(winEnd, integ.windowEndSec);
    samples.push({
      stepKey: tr.stepKey,
      tempC: tr.tempC,
      avgPowerW: Math.max(0, integ.avgPowerW),
      peakPowerW: integ.peakPowerW,
      minPowerW: integ.minPowerW,
      energyJ: integ.energyJ,
      windowDurationSec: integ.durationSec,
      sampleCount: integ.sampleCount,
      channelName: tr.channelName,
    });
  }

  if (samples.length === 0) {
    errors.push('所有温度步的功率波形积分均失败，无法生成 P(T) 模型。');
    return {
      valid: false,
      powerChannelName: params.traces[0]?.channelName || '',
      windowStartSec: 0,
      windowEndSec: 0,
      samples: [],
      model: null,
      spiceLibText: '',
      warnings,
      errors,
    };
  }

  samples.sort((a, b) => a.tempC - b.tempC);

  if (samples.length === 1) {
    const alpha = params.singlePointAlphaPerC ?? 0;
    warnings.push(
      alpha > 0
        ? `仅检测到 1 个温度点 (${samples[0].tempC}°C)，将按手动温漂系数 ${(alpha * 100).toFixed(2)} %/°C 外推 P(T)；建议导入多温度步（如 .step temp）以提高准确度。`
        : `仅检测到 1 个温度点 (${samples[0].tempC}°C)，当前按恒定功率 ${samples[0].avgPowerW.toFixed(3)} W 建模；如需随温升变化，请导入多温度功率波形或设置温漂系数。`
    );
  }

  const points: PowerTempPoint[] = samples.map((s) => ({
    tempC: s.tempC,
    pTotalW: s.avgPowerW,
  }));

  const model = createPowerTempModel({
    name: params.modelName || `功率波形直提_${params.traces[0].channelName}`,
    sourceKind: 'power_wave_direct',
    source: 'Tab2_DirectPowerWave',
    hasBreakdown: false,
    tempDomain: 'junction',
    points,
    singlePointAlphaPerC: samples.length === 1 ? (params.singlePointAlphaPerC ?? 0) : undefined,
    conditionLabel:
      samples.length >= 2
        ? `直提总功率 · ${samples[0].tempC}°C~${samples[samples.length - 1].tempC}°C (${samples.length} 点, 未拆分项)`
        : `直提总功率 · ${samples[0].tempC}°C (单点, 未拆分项)`,
  });

  const spiceLibText = generateDirectPowerTempSpiceLib(
    model,
    params.subcktName || 'MOS_POWER_TEMP_DIRECT'
  );

  return {
    valid: true,
    powerChannelName: params.traces[0].channelName,
    windowStartSec: Number.isFinite(winStart) ? winStart : 0,
    windowEndSec: Number.isFinite(winEnd) ? winEnd : 0,
    samples,
    model,
    spiceLibText,
    warnings,
    errors,
  };
}

/**
 * Generates a clean LTspice behavioral subcircuit `.subckt` for a P(T) model
 * (injects current I = P(V(TJ)) in Amperes into node TJ to represent thermal power in Watts).
 */
export function generateDirectPowerTempSpiceLib(
  model: PowerTempModel,
  subcktName = 'MOS_POWER_TEMP_DIRECT'
): string {
  const safeName = subcktName.replace(/[^A-Za-z0-9_]/g, '_') || 'MOS_POWER_TEMP_DIRECT';
  const pts = model.points;
  const header = [
    `* WAVE-Test Pro — Direct Power-vs-Temperature Model P(Tj)`,
    `* Model: ${model.name}`,
    `* Source: ${model.sourceKind} (${model.hasBreakdown ? 'Breakdown' : 'Total Power Direct / No Split'})`,
    `* Pins: TJ (Junction temp node, 1V = 1degC), GND (0V thermal reference)`,
    `.subckt ${safeName} TJ 0`,
  ];

  if (pts.length === 0) {
    header.push(`B_PLOSS 0 TJ I=0`);
  } else if (pts.length === 1) {
    const p0 = pts[0];
    const alpha = model.singlePointAlphaPerC ?? 0;
    header.push(
      `B_PLOSS 0 TJ I=max(0, ${p0.pTotalW.toFixed(6)}*(1 + ${alpha.toFixed(6)}*(V(TJ)-${p0.tempC.toFixed(2)})))`
    );
  } else {
    const pairs = pts.map((p) => `${p.tempC.toFixed(2)},${p.pTotalW.toFixed(6)}`).join(', ');
    header.push(`B_PLOSS 0 TJ I=max(0, table(V(TJ), ${pairs}))`);
  }

  header.push(`.ends ${safeName}`);
  return header.join('\n');
}
