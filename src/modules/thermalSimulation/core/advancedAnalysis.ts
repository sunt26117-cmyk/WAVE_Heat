/**
 * Pure Advanced Electro-Thermal Analysis & Project Serialization
 *
 * Zero DOM / React / localStorage dependencies.
 * Provides:
 * 1. Identical-PCB Multi-Candidate MOSFET Thermal Comparison
 * 2. Allowable Power Scale / Watts Reverse Lookup (binary search)
 * 3. Allowable Heating Pulse Duration Reverse Lookup (binary search)
 * 4. Strict Versioned Thermal Simulation Project JSON Serializer / Parser
 */

import {
  THERMAL_CONTRACTS_SCHEMA_VERSION,
  type AllowableDurationLookupResult,
  type AllowablePowerLookupResult,
  type CandidateThermalComparisonItem,
  type CandidateThermalComparisonResult,
  type CandidateThermalComparisonRow,
  type SourcePowerBinding,
  type ThermalJob,
  type ThermalPowerStage,
  type ThermalSimulationProjectFile,
  type ThermalSourceId,
} from '../../../contracts/thermalContracts';
import { solveThermalJob, validateThermalJob } from './solver';

const SUPPORTED_SCHEMA_MAJOR = 1;

/**
 * Evaluates multiple candidate MOSFET P(T) models under the EXACT SAME
 * PCB thermal model, package RC configuration, mission profile, and ambient conditions.
 * Returns candidates ranked from coolest (safest) to hottest.
 */
export function runCandidateThermalComparison(
  baseJob: ThermalJob,
  candidates: CandidateThermalComparisonItem[],
): CandidateThermalComparisonResult {
  const warnings: string[] = [];
  if (!candidates || candidates.length === 0) {
    return {
      valid: false,
      topology: baseJob.model.topology,
      modelKind: baseJob.model.kind,
      rows: [],
      bestCandidateId: null,
      warnings: ['没有待对比的候选器件 P(T) 模型。'],
    };
  }

  // A fixed-power task does not say how a different device would be driven.
  // In particular, a missing multiplier must never turn a cooling interval on.
  const stages = baseJob.options.mode==='steady' ? baseJob.stages.slice(0,1) : baseJob.stages;
  if (stages.some(st=>baseJob.model.sourceIds.some(id=>!Number.isFinite(st.modelScale?.[id])))) {
    return {valid:false,topology:baseJob.model.topology,modelKind:baseJob.model.kind,
      rows:[],bestCandidateId:null,warnings:['请明确指定各热源各阶段的 P(T) 倍率（关断为 0）。']};
  }
  const rawRows: Omit<CandidateThermalComparisonRow, 'rank'>[] = [];

  for (const cand of candidates) {
    const nextBindings: Record<string, SourcePowerBinding> = {};
    for (const sid of baseJob.model.sourceIds) {
      const prev = baseJob.sourceBindings[sid];
      nextBindings[sid] = {
        sourceId: sid,
        mode: 'temp_model',
        powerModel: cand.powerModel,
        tempLimitC: prev?.tempLimitC ?? 150,
      };
    }

    const nextPkgModels = cand.packageModel
      ? Object.fromEntries(baseJob.model.sourceIds.map((sid) => [sid, cand.packageModel]))
      : baseJob.packageModels;

    const job: ThermalJob = {
      ...baseJob,
      jobId: `${baseJob.jobId}_cmp_${cand.id}`,
      packageModels: nextPkgModels,
      sourceBindings: nextBindings,
      options: {
        ...baseJob.options,
        enableElectroThermalFeedback: true,
      },
    };

    const res = solveThermalJob(job);
    if (!res.valid || res.thermalRunawayDetected || !res.feedbackConverged) {
      rawRows.push({
        candidateId: cand.id,
        label: cand.label,
        devicePartNumber: cand.devicePartNumber || cand.powerModel.devicePartNumber,
        valid: false,
        hotspotSourceId: null,
        hotspotMetric: 'pad',
        tJPeakC: null,
        tPadPeakC: Number.NaN,
        minMarginC: null,
        overLimitDurationSec: 0,
        pStartTotalW: 0,
        pPeakTotalW: 0,
        totalEnergyJ: 0,
        thermalRunawayDetected: res.thermalRunawayDetected,
        warnings: res.warnings,
        error: res.errors[0] || '求解失败',
      });
      continue;
    }

    let maxTPad = -Infinity;
    let maxTJ: number | null = null;
    let minMargin: number | null = null;
    let maxOverLimit = 0;
    let pStartTotalW = 0;
    let pPeakTotalW = 0;

    for (const s of res.summaries) {
      if (s.tPadPeakC > maxTPad) maxTPad = s.tPadPeakC;
      if (s.tJPeakC !== null && (maxTJ === null || s.tJPeakC > maxTJ)) {
        maxTJ = s.tJPeakC;
      }
      if (s.minMarginC !== null && (minMargin === null || s.minMarginC < minMargin)) {
        minMargin = s.minMarginC;
      }
      if (s.overLimitDurationSec > maxOverLimit) {
        maxOverLimit = s.overLimitDurationSec;
      }
      pStartTotalW += s.pStartW;
    }
    for (let k=0;k<res.timeSec.length;k++) {
      const total=res.sourceIds.reduce((sum,id)=>sum+res.powerSeriesW[id][k],0);
      pPeakTotalW=Math.max(pPeakTotalW,total);
    }

    rawRows.push({
      candidateId: cand.id,
      label: cand.label,
      devicePartNumber: cand.devicePartNumber || cand.powerModel.devicePartNumber,
      valid: minMargin===null || minMargin>=0,
      error: minMargin!==null && minMargin<0 ? '超过设置温度上限' : undefined,
      hotspotSourceId: res.hotspotSourceId,
      hotspotMetric: res.hotspotMetric,
      tJPeakC: maxTJ,
      tPadPeakC: maxTPad,
      minMarginC: minMargin,
      overLimitDurationSec: maxOverLimit,
      pStartTotalW,
      pPeakTotalW,
      totalEnergyJ: res.totalInputEnergyJ,
      thermalRunawayDetected: res.thermalRunawayDetected,
      warnings: res.warnings,
    });
  }

  // Sort: valid & non-runaway first, then by peak hotspot temperature ascending
  rawRows.sort((a, b) => {
    if (a.valid !== b.valid) return a.valid ? -1 : 1;
    if (a.thermalRunawayDetected !== b.thermalRunawayDetected) {
      return a.thermalRunawayDetected ? 1 : -1;
    }
    const ta = a.tJPeakC ?? a.tPadPeakC;
    const tb = b.tJPeakC ?? b.tPadPeakC;
    return ta - tb;
  });

  const rows: CandidateThermalComparisonRow[] = rawRows.map((row, idx) => ({
    ...row,
    rank: idx + 1,
  }));

  const best = rows.find((r) => r.valid && !r.thermalRunawayDetected);
  return {
    valid: rows.some((r) => r.valid),
    topology: baseJob.model.topology,
    modelKind: baseJob.model.kind,
    rows,
    bestCandidateId: best?.candidateId ?? null,
    warnings,
  };
}

export interface MultiMosBatchCandidate {
  id: string;
  label: string;
  devicePartNumber?: string;
  color: string;
  powerModel: import('../../../contracts/thermalContracts').PowerTempModel;
}

export interface MultiMosBatchRunItem {
  candidateId: string;
  label: string;
  devicePartNumber?: string;
  color: string;
  sweptSourceIds: ThermalSourceId[];
  fixedSourceIds: ThermalSourceId[];
  result: import('../../../contracts/thermalContracts').ThermalResult;
}

export interface MultiMosBatchSimulationResult {
  valid: boolean;
  runs: MultiMosBatchRunItem[];
  sweptSourceIds: ThermalSourceId[];
  fixedSourceIds: ThermalSourceId[];
  warnings: string[];
  errors: string[];
}

/**
 * Runs coupled multi-heat-source simulations across K candidate MOSFET P(T) models
 * for ANY number of board heat-source positions (N >= 1):
 * - Positions in `sweptSourceIds` (bound to pushed MOS P(T)) are swept across all K candidates,
 *   preserving each position's own per-stage multiplier (`modelScale`).
 * - Positions NOT in `sweptSourceIds` (manual fixed power in W) keep their exact identical
 *   manual power input across all K runs while remaining thermally coupled on the PCBA.
 */
export function runMultiMosBatchSimulation(
  baseJob: ThermalJob,
  candidates: MultiMosBatchCandidate[],
  sweptSourceIds: ThermalSourceId[],
): MultiMosBatchSimulationResult {
  const warnings: string[] = [];
  const errors: string[] = [];

  if (!candidates || candidates.length === 0) {
    return {
      valid: false,
      runs: [],
      sweptSourceIds: [],
      fixedSourceIds: [...baseJob.model.sourceIds],
      warnings,
      errors: ['没有可用于对比的推送 MOS 功耗模型。'],
    };
  }

  const sweptSet = new Set<ThermalSourceId>(
    sweptSourceIds.filter((id) => baseJob.model.sourceIds.includes(id)),
  );
  const resolvedSwept = baseJob.model.sourceIds.filter((id) => sweptSet.has(id));
  const resolvedFixed = baseJob.model.sourceIds.filter((id) => !sweptSet.has(id));

  if (resolvedSwept.length === 0) {
    return {
      valid: false,
      runs: [],
      sweptSourceIds: [],
      fixedSourceIds: resolvedFixed,
      warnings,
      errors: ['请至少为一个管位选择推送的 MOS 功耗源。'],
    };
  }

  const runs: MultiMosBatchRunItem[] = [];

  for (const cand of candidates) {
    const nextBindings: Record<string, SourcePowerBinding> = {};
    for (const sid of baseJob.model.sourceIds) {
      const prev = baseJob.sourceBindings[sid];
      if (sweptSet.has(sid)) {
        nextBindings[sid] = {
          sourceId: sid,
          mode: 'temp_model',
          powerModel: cand.powerModel,
          tempLimitC: prev?.tempLimitC ?? 150,
        };
      } else {
        nextBindings[sid] = prev
          ? { ...prev, sourceId: sid, mode: 'fixed', powerModel: null }
          : { sourceId: sid, mode: 'fixed', powerModel: null, tempLimitC: 150 };
      }
    }

    const nextStages: ThermalPowerStage[] = baseJob.stages.map((st) => {
      const nextScale: Partial<Record<ThermalSourceId, number>> = { ...(st.modelScale ?? {}) };
      for (const sid of resolvedSwept) {
        if (!Number.isFinite(nextScale[sid])) {
          const fw = st.fixedPowerW[sid];
          nextScale[sid] = fw === 0 ? 0 : 1;
        }
      }
      return {
        ...st,
        fixedPowerW: { ...st.fixedPowerW },
        modelScale: nextScale,
      };
    });

    const job: ThermalJob = {
      ...baseJob,
      jobId: `${baseJob.jobId}_batch_${cand.id}`,
      sourceBindings: nextBindings,
      stages: nextStages,
    };

    const res = solveThermalJob(job);
    if (!res.valid && res.errors.length > 0) {
      warnings.push(`${cand.devicePartNumber || cand.label}：${res.errors[0]}`);
    }
    runs.push({
      candidateId: cand.id,
      label: cand.label,
      devicePartNumber: cand.devicePartNumber || cand.powerModel.devicePartNumber,
      color: cand.color,
      sweptSourceIds: resolvedSwept,
      fixedSourceIds: resolvedFixed,
      result: res,
    });
  }

  const anyValid = runs.some((r) => r.result.valid);
  if (!anyValid) {
    errors.push(warnings[0] || '所有候选 MOS 仿真均未通过校验或求解失败。');
  }

  return {
    valid: anyValid,
    runs,
    sweptSourceIds: resolvedSwept,
    fixedSourceIds: resolvedFixed,
    warnings,
    errors,
  };
}

function scaleJobPower(job: ThermalJob, scale: number): ThermalJob {
  const nextStages: ThermalPowerStage[] = job.stages.map((stg) => {
    const fixedPowerW: Partial<Record<ThermalSourceId, number>> = {};
    const modelScale: Partial<Record<ThermalSourceId, number>> = {};
    for (const sid of job.model.sourceIds) {
      fixedPowerW[sid] = Math.max(0, (stg.fixedPowerW[sid] ?? 0) * scale);
      modelScale[sid] = Math.max(0, (stg.modelScale?.[sid] ?? 1) * scale);
    }
    return {
      ...stg,
      fixedPowerW,
      modelScale,
    };
  });
  return {
    ...job,
    jobId: `${job.jobId}_scale_${scale.toFixed(4)}`,
    stages: nextStages,
  };
}

/**
 * Binary-searches the maximum power multiplier `scale` (applied proportionally to all active stages)
 * so that the hottest node stays <= targetLimitC.
 */
export function lookupAllowablePowerScale(
  job: ThermalJob,
  targetLimitC: number,
  options?: { maxIter?: number; tolC?: number; maxScale?: number },
): AllowablePowerLookupResult {
  const maxIter = options?.maxIter ?? 28;
  const tolC = options?.tolC ?? 0.05;
  const maxScale = options?.maxScale ?? 20;

  if (!Number.isFinite(targetLimitC) || targetLimitC <= job.options.tAmbC + 0.1) {
    return {
      valid: false,
      targetLimitC,
      metric: 'pad',
      scaleFactor: 0,
      hotspotSourceId: null,
      hotspotBasePowerW: 0,
      hotspotAllowablePowerW: 0,
      achievedPeakTempC: job.options.tAmbC,
      iterations: 0,
      converged: false,
      note: `目标上限温度 (${targetLimitC}°C) 必须高于环境温度 (${job.options.tAmbC}°C)。`,
    };
  }

  const baseRes = solveThermalJob(job);
  if (!baseRes.valid && !baseRes.thermalRunawayDetected) {
    return {
      valid: false,
      targetLimitC,
      metric: 'pad',
      scaleFactor: 0,
      hotspotSourceId: null,
      hotspotBasePowerW: 0,
      hotspotAllowablePowerW: 0,
      achievedPeakTempC: Number.NaN,
      iterations: 0,
      converged: false,
      note: baseRes.errors[0] || '基础热仿真求解失败，无法反查许用功率。',
    };
  }

  const baseHotSummary =
    baseRes.summaries.find((s) => s.sourceId === baseRes.hotspotSourceId) ?? baseRes.summaries[0];
  const baseHotPowerW = baseHotSummary ? baseHotSummary.pPeakW : 0;

  // Bracket [lo, hi] where T(lo) <= targetLimitC and T(hi) >= targetLimitC
  let lo = 0;
  let hi = 1;
  let loRes: typeof baseRes | null = null;
  let hiRes = baseRes;
  let iter = 0;

  while (hi < maxScale && !hiRes.thermalRunawayDetected && hiRes.hotspotTempC < targetLimitC) {
    lo = hi;
    loRes = hiRes;
    hi = Math.min(maxScale, hi * 2);
    hiRes = solveThermalJob(scaleJobPower(job, hi));
    iter += 1;
    if (!hiRes.valid && !hiRes.thermalRunawayDetected) return {
      valid:false,targetLimitC,metric:hiRes.hotspotMetric,scaleFactor:0,hotspotBasePowerW:0,
      hotspotAllowablePowerW:0,hotspotSourceId:null,achievedPeakTempC:NaN,iterations:iter,
      converged:false,note:hiRes.errors[0] || '功率反查求解失败。'};
  }

  if (hi >= maxScale && !hiRes.thermalRunawayDetected && hiRes.hotspotTempC < targetLimitC) {
    return {
      valid: true,
      targetLimitC,
      metric: hiRes.hotspotMetric,
      scaleFactor: hi,
      hotspotSourceId: hiRes.hotspotSourceId,
      hotspotBasePowerW: baseHotPowerW,
      hotspotAllowablePowerW: hiRes.summaries.find(s=>s.sourceId===hiRes.hotspotSourceId)?.pPeakW ?? 0,
      achievedPeakTempC: hiRes.hotspotTempC,
      iterations: iter,
      converged: false,
      note: `即使放大 ${maxScale}× 仍未触及 ${targetLimitC}°C（峰值 ${hiRes.hotspotTempC.toFixed(2)}°C），已到搜索边界，未确定上限。`,
    };
  }

  let bestScale = lo;
  let bestRes = lo === 0 ? solveThermalJob(scaleJobPower(job, 0)) : (loRes ?? baseRes);
  let converged = false;

  for (let i = 0; i < maxIter; i++) {
    const mid = 0.5 * (lo + hi);
    const midRes = solveThermalJob(scaleJobPower(job, mid));
    iter += 1;
    if (!midRes.valid && !midRes.thermalRunawayDetected) {
      return {valid:false,targetLimitC,metric:midRes.hotspotMetric,
        scaleFactor:0,hotspotBasePowerW:0,hotspotAllowablePowerW:0,
        hotspotSourceId:null,achievedPeakTempC:NaN,iterations:iter,converged:false,
        note:midRes.errors[0] || '反查过程中求解无效。'};
    }
    const over = midRes.thermalRunawayDetected || midRes.hotspotTempC > targetLimitC;
    if (over) {
      hi = mid;
    } else {
      lo = mid;
      bestScale = mid;
      bestRes = midRes;
      if (Math.abs(targetLimitC - midRes.hotspotTempC) <= tolC) {
        converged = true;
        break;
      }
    }
    if (hi - lo <= 1e-4) {
      converged = true;
      break;
    }
  }

  const hotSummary =
    bestRes.summaries.find((s) => s.sourceId === bestRes.hotspotSourceId) ?? bestRes.summaries[0];

  return {
    valid: converged,
    targetLimitC,
    metric: bestRes.hotspotMetric,
    scaleFactor: bestScale,
    hotspotSourceId: bestRes.hotspotSourceId,
    hotspotBasePowerW: baseHotPowerW,
    hotspotAllowablePowerW: hotSummary ? hotSummary.pPeakW : baseHotPowerW * bestScale,
    achievedPeakTempC: bestRes.hotspotTempC,
    iterations: iter,
    converged,
    note: `在 ${targetLimitC.toFixed(1)}°C 限制下，允许功率倍率 ${bestScale.toFixed(3)}×（热点 ${bestRes.hotspotSourceId ?? '-'} 峰值功耗约 ${(hotSummary?.pPeakW ?? 0).toFixed(2)} W，对应峰值 ${bestRes.hotspotTempC.toFixed(2)}°C）。`,
  };
}

/**
 * Binary-searches the maximum single heating pulse duration `t_max` (seconds)
 * under the first stage's power excitation before the hotspot hits `targetLimitC`.
 */
export function lookupAllowablePulseDuration(
  job: ThermalJob,
  targetLimitC: number,
  options?: { maxDurationSec?: number; minDurationSec?: number; maxIter?: number; tolC?: number },
): AllowableDurationLookupResult {
  const requested = options?.maxDurationSec ?? 600;
  const maxDurationSec = job.model.kind==='step_response' && !job.model.plateauVerified
    ? Math.min(requested,job.model.timeSec.at(-1) ?? 0) : requested;
  const minDurationSec = options?.minDurationSec ?? 1e-3;
  const maxIter = options?.maxIter ?? 28;
  const tolC = options?.tolC ?? 0.1;

  if (job.model.kind === 'steady_matrix') {
    return {
      valid: false,
      targetLimitC,
      metric: 'pad',
      neverReachesLimit: false,
      maxDurationSec: 0,
      hotspotSourceId: null,
      achievedPeakTempC: Number.NaN,
      iterations: 0,
      converged: false,
      note: '稳态热阻矩阵（模式 A）不含热容时间常数，无法反查瞬态许用时长；请切换至物理 RC 网络或阶跃响应模式。',
    };
  }

  if (!Number.isFinite(targetLimitC) || targetLimitC <= job.options.tAmbC + 0.1) {
    return {
      valid: false,
      targetLimitC,
      metric: 'pad',
      neverReachesLimit: false,
      maxDurationSec: 0,
      hotspotSourceId: null,
      achievedPeakTempC: job.options.tAmbC,
      iterations: 0,
      converged: false,
      note: `目标上限温度 (${targetLimitC}°C) 必须高于环境温度 (${job.options.tAmbC}°C)。`,
    };
  }

  const activeStage =
    job.stages.find((stg) =>
      job.model.sourceIds.some((sid) => {
        const b = job.sourceBindings[sid];
        if (b?.mode === 'temp_model' && b.powerModel) {
          return (stg.modelScale?.[sid] ?? 1) > 0;
        }
        return (stg.fixedPowerW[sid] ?? 0) > 0;
      }),
    ) ?? job.stages[0];
  if (!activeStage || !(maxDurationSec >= minDurationSec)) {
    return {
      valid: false,
      targetLimitC,
      metric: 'pad',
      neverReachesLimit: false,
      maxDurationSec: 0,
      hotspotSourceId: null,
      achievedPeakTempC: Number.NaN,
      iterations: 0,
      converged: false,
      note: '任务剖面为空，无法反查许用时长。',
    };
  }

  const evalAtDuration = (durSec: number) =>
    solveThermalJob({
      ...job,
      jobId: `${job.jobId}_dur_${durSec.toFixed(4)}`,
      stages: [{ ...activeStage, durationSec: durSec }],
      options: {
        ...job.options,
        mode: 'transient',
        cycles: 1,
      },
    });

  // Check upper bound first (note: hitting thermalRunawayDetected means it definitely exceeded targetLimitC!)
  const resMax = evalAtDuration(maxDurationSec);
  if (!resMax.valid && !resMax.thermalRunawayDetected) {
    return {
      valid: false,
      targetLimitC,
      metric: 'pad',
      neverReachesLimit: false,
      maxDurationSec: 0,
      hotspotSourceId: null,
      achievedPeakTempC: Number.NaN,
      iterations: 1,
      converged: false,
      note: resMax.errors[0] || '瞬态求解失败。',
    };
  }

  if (!resMax.thermalRunawayDetected && resMax.hotspotTempC <= targetLimitC) {
    return {
      valid: true,
      targetLimitC,
      metric: resMax.hotspotMetric,
      neverReachesLimit: false,
      windowLimited: true,
      maxDurationSec,
      hotspotSourceId: resMax.hotspotSourceId,
      achievedPeakTempC: resMax.hotspotTempC,
      iterations: 1,
      converged: false,
      note: `单脉冲「${activeStage.label}」在 ${maxDurationSec} s 内峰值 ${resMax.hotspotTempC.toFixed(2)}°C。已到${maxDurationSec < requested ? '曲线有效期' : '搜索上限'}，无法推断连续运行。`,
    };
  }

  let lo = minDurationSec;
  let hi = maxDurationSec;
  let bestDur = lo;
  let bestRes = evalAtDuration(lo);
  let iter = 2;
  let converged = false;

  if (!bestRes.valid || bestRes.thermalRunawayDetected || bestRes.hotspotTempC >= targetLimitC) {
    return {
      valid: false,
      targetLimitC,
      metric: bestRes.hotspotMetric,
      neverReachesLimit: false,
      maxDurationSec: 0,
      hotspotSourceId: bestRes.hotspotSourceId,
      achievedPeakTempC: bestRes.hotspotTempC,
      iterations: iter,
      converged: true,
      note: `脉冲时长 <= ${lo} s 即达到 ${targetLimitC.toFixed(1)}°C，当前功耗严重超限。`,
    };
  }

  for (let i = 0; i < maxIter; i++) {
    const mid = 0.5 * (lo + hi);
    const midRes = evalAtDuration(mid);
    iter += 1;
    if (!midRes.valid && !midRes.thermalRunawayDetected) {
      return {valid:false,targetLimitC,metric:midRes.hotspotMetric,neverReachesLimit:false,
        maxDurationSec:0,
        hotspotSourceId:null,achievedPeakTempC:NaN,iterations:iter,converged:false,
        note:midRes.errors[0] || '反查过程中求解无效。'};
    }
    const over = midRes.thermalRunawayDetected || midRes.hotspotTempC > targetLimitC;
    if (over) {
      hi = mid;
    } else {
      lo = mid;
      bestDur = mid;
      bestRes = midRes;
      if (Math.abs(targetLimitC - midRes.hotspotTempC) <= tolC) {
        converged = true;
        break;
      }
    }
    if ((hi - lo) / Math.max(1e-6, hi) <= 1e-4) {
      converged = true;
      break;
    }
  }

  return {
    valid: converged,
    targetLimitC,
    metric: bestRes.hotspotMetric,
    neverReachesLimit: false,
    maxDurationSec: bestDur,
    hotspotSourceId: bestRes.hotspotSourceId,
    achievedPeakTempC: bestRes.hotspotTempC,
    iterations: iter,
    converged,
    note: `在阶段「${activeStage.label}」功耗下，最长允许持续 ${bestDur.toFixed(3)} s（热点 ${bestRes.hotspotSourceId ?? '-'} 达 ${bestRes.hotspotTempC.toFixed(2)}°C）。`,
  };
}

/**
 * Serializes a Multi-Heat-Source simulation setup to a portable versioned JSON string.
 */
export function serializeThermalProject(project: Omit<ThermalSimulationProjectFile, 'schemaVersion' | 'exportedAtIso'> & {
  schemaVersion?: string;
  exportedAtIso?: string;
}): string {
  const payload: ThermalSimulationProjectFile = {
    schemaVersion: project.schemaVersion || THERMAL_CONTRACTS_SCHEMA_VERSION,
    exportedAtIso: project.exportedAtIso || new Date().toISOString(),
    name: project.name || 'WAVE_Thermal_Project',
    model: project.model,
    packageModels: project.packageModels || {},
    sourceBindings: project.sourceBindings,
    stages: project.stages,
    options: project.options,
    library: project.library,
    savedPowerModels: project.savedPowerModels,
  };
  return JSON.stringify(payload, null, 2);
}

/**
 * Parses and strictly validates a portable ThermalSimulationProjectFile JSON string.
 * Rejects unknown/unsupported schema major versions and malformed structures cleanly
 * (WAVE-Design-v1.1 Section 07 Test 5).
 */
export function parseThermalProject(jsonText: string): {
  ok: boolean;
  project?: ThermalSimulationProjectFile;
  errors: string[];
  warnings: string[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!jsonText || !jsonText.trim()) {
    return { ok: false, errors: ['工程 JSON 内容为空。'], warnings };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch (err) {
    return {
      ok: false,
      errors: [`JSON 解析失败：${err instanceof Error ? err.message : String(err)}`],
      warnings,
    };
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['工程文件顶层必须是 JSON 对象。'], warnings };
  }

  const obj = raw as Record<string, unknown>;
  const verStr = typeof obj.schemaVersion === 'string' ? obj.schemaVersion.trim() : '';
  if (!verStr) {
    return { ok: false, errors: ['缺少必需字段 schemaVersion，拒绝导入不兼容文件。'], warnings };
  }
  const majorMatch = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(verStr);
  if (!majorMatch) {
    return { ok: false, errors: [`schemaVersion 格式非法 ("${verStr}")，拒绝导入。`], warnings };
  }
  const major = Number(majorMatch[1]);
  if (major !== SUPPORTED_SCHEMA_MAJOR) {
    return {
      ok: false,
      errors: [`不支持的工程架构版本 schemaVersion="${verStr}"（当前仅支持 ${SUPPORTED_SCHEMA_MAJOR}.x）。`],
      warnings,
    };
  }

  if (!obj.model || typeof obj.model !== 'object') {
    errors.push('缺少热模型定义 (model)。');
  }
  if (!Array.isArray(obj.stages) || obj.stages.length === 0) {
    errors.push('缺少任务剖面阶段列表 (stages)。');
  }
  if (!obj.options || typeof obj.options !== 'object') {
    errors.push('缺少求解器配置 (options)。');
  }
  if (errors.length > 0) {
    return { ok: false, errors, warnings };
  }

  const project = obj as unknown as ThermalSimulationProjectFile;
  // Validate via core job validator
  const validation = validateThermalJob({
    jobId: 'import_validation',
    model: project.model,
    packageModels: project.packageModels || {},
    sourceBindings: project.sourceBindings || {},
    stages: project.stages,
    options: project.options,
  });

  for (const issue of validation.issues) {
    if (issue.severity === 'error') errors.push(`${issue.field}: ${issue.message}`);
    else warnings.push(`${issue.field}: ${issue.message}`);
  }

  if (!validation.valid) {
    return { ok: false, errors, warnings };
  }

  return {
    ok: true,
    project: {
      ...project,
      packageModels: project.packageModels || {},
      sourceBindings: project.sourceBindings || {},
    },
    errors,
    warnings,
  };
}
