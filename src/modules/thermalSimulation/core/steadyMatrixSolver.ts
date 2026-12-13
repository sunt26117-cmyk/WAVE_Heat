/**
 * Strategy A: Steady-State Thermal Resistance Matrix Solver (Zero DOM / React Dependencies)
 *
 * Physics:
 *   dT_pad,i = sum_j (R_ij * P_j)
 *   T_pad,i  = T_amb + dT_pad,i
 *   If junction-to-pad package RC is attached on source i (power injected once at J_i):
 *   T_j,i    = T_pad,i + R_pkg,i * P_i
 *
 * Strictly rejects transient jobs (heating/cooling durations cannot be predicted from steady R_theta alone).
 * Supports steady-state electro-thermal fixed-point iteration when sources bind P(T) models.
 */

import type {
  SteadyMatrixThermalModel,
  ThermalJob,
  ThermalResult,
  ThermalSourceSummary,
  ThermalValidationIssue,
} from '../../../contracts/thermalContracts';
import { evaluatePowerAtTemp } from './powerTempModel';
import { normalizePackageRcToCauer } from './packageRc';

export function validateSteadyMatrixModel(
  model: SteadyMatrixThermalModel,
  job: ThermalJob
): ThermalValidationIssue[] {
  const issues: ThermalValidationIssue[] = [];
  const n = model.sourceIds.length;

  if (n === 0) {
    issues.push({ severity: 'error', field: 'model.sourceIds', message: '热源列表为空。' });
    return issues;
  }

  const seen = new Set<string>();
  for (const id of model.sourceIds) {
    if (seen.has(id)) {
      issues.push({ severity: 'error', field: 'model.sourceIds', message: `热源 ID 重复：${id}` });
    }
    seen.add(id);
  }

  if (model.matrixKPerW.length !== n) {
    issues.push({
      severity: 'error',
      field: 'model.matrixKPerW',
      message: `稳态矩阵行数 (${model.matrixKPerW.length}) 与热源数 (${n}) 不匹配。`,
    });
  } else {
    for (let i = 0; i < n; i++) {
      const row = model.matrixKPerW[i];
      if (!Array.isArray(row) || row.length !== n) {
        issues.push({
          severity: 'error',
          field: `model.matrixKPerW[${i}]`,
          message: `第 ${i + 1} 行列数与热源数 (${n}) 不匹配。`,
        });
        continue;
      }
      for (let j = 0; j < n; j++) {
        const val = row[j];
        if (!Number.isFinite(val) || val < 0) {
          issues.push({
            severity: 'error',
            field: `model.matrixKPerW[${i}][${j}]`,
            message: `矩阵元素 R(${i + 1},${j + 1}) 必须为有限非负数。`,
          });
        }
      }
      if (Number.isFinite(row[i]) && row[i] <= 0) {
        issues.push({
          severity: 'error',
          field: `model.matrixKPerW[${i}][${i}]`,
          message: `对角自热阻 R(${i + 1},${i + 1}) 必须大于 0。`,
        });
      }
    }
  }

  if (job.options.mode === 'transient') {
    issues.push({
      severity: 'error',
      field: 'options.mode',
      message: '仅导入稳态温升矩阵 Rθ 时不可预测瞬态加热/冷却过程，请切换为「稳态」模式或导入瞬态热模型。',
    });
  }

  return issues;
}

export function solveSteadyMatrixJob(
  job: ThermalJob,
  model: SteadyMatrixThermalModel
): ThermalResult {
  const n = model.sourceIds.length;
  const tAmbC = job.options.tAmbC;
  const warnings: string[] = [];
  const stage = job.stages[0] ?? { id: 'steady', label: '稳态', durationSec: 0, fixedPowerW: {} };

  // Pre-resolve optional package Rth,jc for each source (only when model referencePlane === 'pad')
  const pkgRth = new Float64Array(n);
  const hasJunction = new Array<boolean>(n).fill(model.referencePlane === 'junction');
  const pkgNames = new Array<string | undefined>(n);

  for (let i = 0; i < n; i++) {
    const id = model.sourceIds[i];
    const pkg = job.packageModels?.[id];
    if (pkg) {
      if (model.referencePlane === 'junction') {
        warnings.push(`${id}：底层热矩阵已处于结温参考面，忽略重复挂载的封装模型「${pkg.name}」。`);
      } else {
        const norm = normalizePackageRcToCauer(pkg);
        if (norm.valid) {
          pkgRth[i] = norm.totalRthKPerW;
          hasJunction[i] = true;
          pkgNames[i] = pkg.name;
        } else {
          warnings.push(`${id} 封装模型无效：${norm.errors.join('；')}`);
        }
      }
    }
  }

  const evalStagePower = (i: number, tempC: number): number => {
    const id = model.sourceIds[i];
    const binding = job.sourceBindings[id];
    if (!binding || binding.mode === 'fixed' || !binding.powerModel) {
      const p = stage.fixedPowerW[id];
      return typeof p === 'number' && Number.isFinite(p) ? Math.max(0, p) : 0;
    }
    const scaleRaw = stage.modelScale?.[id];
    const scale = typeof scaleRaw === 'number' && Number.isFinite(scaleRaw) ? Math.max(0, scaleRaw) : 1;
    if (scale === 0) return 0;
    const ev = evaluatePowerAtTemp(binding.powerModel, tempC);
    return ev.powerW * scale;
  };

  const useFeedback =
    job.options.enableElectroThermalFeedback &&
    model.sourceIds.some((id) => job.sourceBindings[id]?.mode === 'temp_model' && Boolean(job.sourceBindings[id]?.powerModel));

  const maxIter = useFeedback ? Math.max(1, job.options.maxFeedbackIter ?? 40) : 1;
  const tolC = Math.max(1e-6, job.options.feedbackTolC ?? 1e-4);
  const runawayCutoffC = job.options.runawayCutoffC ?? 350;

  const pW = new Float64Array(n);
  const dTPad = new Float64Array(n);
  const tPad = new Float64Array(n).fill(tAmbC);
  const tJ = new Float64Array(n).fill(tAmbC);

  for (let i = 0; i < n; i++) {
    pW[i] = evalStagePower(i, tAmbC);
  }

  let converged = true;
  let runaway = false;
  let iterUsed = 1;

  for (let iter = 1; iter <= maxIter; iter++) {
    iterUsed = iter;
    // Compute dT_pad = R * P
    for (let i = 0; i < n; i++) {
      let sum = 0;
      const row = model.matrixKPerW[i];
      for (let j = 0; j < n; j++) {
        sum += row[j] * pW[j];
      }
      dTPad[i] = sum;
      tPad[i] = tAmbC + sum;
      tJ[i] = hasJunction[i] ? tPad[i] + pkgRth[i] * pW[i] : tPad[i];
      if (tJ[i] > runawayCutoffC || tPad[i] > runawayCutoffC) {
        runaway = true;
      }
    }

    if (!useFeedback || runaway) break;

    let maxDeltaT = 0;
    let maxDeltaP = 0;
    for (let i = 0; i < n; i++) {
      const id = model.sourceIds[i];
      const binding = job.sourceBindings[id];
      const fbTemp =
        binding?.powerModel?.tempDomain === 'pad' || !hasJunction[i] ? tPad[i] : tJ[i];
      const nextP = evalStagePower(i, fbTemp);
      // Gentle under-relaxation after iteration 8 to stabilize stiff positive feedback
      const relax = iter > 8 ? 0.5 : 1.0;
      const updatedP = pW[i] + relax * (nextP - pW[i]);
      maxDeltaP = Math.max(maxDeltaP, Math.abs(updatedP - pW[i]));
      pW[i] = updatedP;
    }

    // Check temperature delta on updated power
    for (let i = 0; i < n; i++) {
      let sum = 0;
      const row = model.matrixKPerW[i];
      for (let j = 0; j < n; j++) sum += row[j] * pW[j];
      const nextPad = tAmbC + sum;
      const nextJ = hasJunction[i] ? nextPad + pkgRth[i] * pW[i] : nextPad;
      maxDeltaT = Math.max(maxDeltaT, Math.abs(nextJ - tJ[i]), Math.abs(nextPad - tPad[i]));
    }

    if (maxDeltaT <= tolC && maxDeltaP <= 1e-4) {
      // Final exact pass with converged pW
      for (let i = 0; i < n; i++) {
        let sum = 0;
        for (let j = 0; j < n; j++) sum += model.matrixKPerW[i][j] * pW[j];
        dTPad[i] = sum;
        tPad[i] = tAmbC + sum;
        tJ[i] = hasJunction[i] ? tPad[i] + pkgRth[i] * pW[i] : tPad[i];
      }
      converged = true;
      break;
    }

    if (iter === maxIter) {
      converged = false;
      warnings.push(`稳态电热迭代达到上限 (${maxIter} 次) 未完全收敛，可能存在强正反馈或热失控趋势。`);
    }
  }

  if (runaway) {
    converged = false;
    warnings.push(`检测到稳态热失控（温度超过 ${runawayCutoffC}°C 上限），已中止迭代。`);
  }

  const timeSec = new Float64Array([0]);
  const tPadSeriesC: Record<string, Float64Array> = {};
  const dTPadSeriesK: Record<string, Float64Array> = {};
  const tJSeriesC: Record<string, Float64Array> = {};
  const powerSeriesW: Record<string, Float64Array> = {};
  const summaries: ThermalSourceSummary[] = [];

  let hotspotId = model.sourceIds[0] ?? null;
  let hotspotTemp = -Infinity;
  let hotspotMetric: 'junction' | 'pad' = 'pad';

  for (let i = 0; i < n; i++) {
    const id = model.sourceIds[i];
    const binding = job.sourceBindings[id];
    tPadSeriesC[id] = new Float64Array([tPad[i]]);
    dTPadSeriesK[id] = new Float64Array([dTPad[i]]);
    powerSeriesW[id] = new Float64Array([pW[i]]);
    if (hasJunction[i]) {
      tJSeriesC[id] = new Float64Array([tJ[i]]);
    }

    const limitC = binding?.tempLimitC ?? null;
    const evalTemp = hasJunction[i] ? tJ[i] : tPad[i];
    if (evalTemp > hotspotTemp) {
      hotspotTemp = evalTemp;
      hotspotId = id;
      hotspotMetric = hasJunction[i] ? 'junction' : 'pad';
    }

    const pStart = evalStagePower(i, tAmbC);
    summaries.push({
      sourceId: id,
      padLabel: model.padLabels[i] || `PAD_${id}`,
      hasJunctionModel: hasJunction[i],
      packageModelName: pkgNames[i],
      powerSourceLabel:
        binding?.mode === 'temp_model' && binding.powerModel
          ? binding.powerModel.name
          : `固定 ${pW[i].toFixed(2)} W`,
      tPadStartC: tPad[i],
      tPadEndC: tPad[i],
      tPadPeakC: tPad[i],
      tPadPeakTimeSec: 0,
      dTPadPeakK: dTPad[i],
      tJStartC: hasJunction[i] ? tJ[i] : null,
      tJEndC: hasJunction[i] ? tJ[i] : null,
      tJPeakC: hasJunction[i] ? tJ[i] : null,
      tJPeakTimeSec: hasJunction[i] ? 0 : null,
      pStartW: pStart,
      pPeakW: pW[i],
      pEndW: pW[i],
      totalEnergyJ: 0,
      tempLimitC: limitC,
      minMarginC: limitC !== null ? limitC - evalTemp : null,
      overLimitDurationSec: 0,
    });
  }

  return {
    jobId: job.jobId,
    valid: !runaway,
    mode: 'steady',
    modelKind: 'steady_matrix',
    topology: model.topology,
    tAmbC,
    sourceIds: [...model.sourceIds],
    timeSec,
    tPadSeriesC,
    dTPadSeriesK,
    tJSeriesC,
    powerSeriesW,
    stageBoundariesSec: [{ timeSec: 0, label: stage.label || '稳态' }],
    summaries,
    totalInputEnergyJ: 0,
    hotspotSourceId: hotspotId,
    hotspotTempC: Number.isFinite(hotspotTemp) ? hotspotTemp : tAmbC,
    hotspotMetric,
    thermalRunawayDetected: runaway,
    feedbackConverged: converged,
    maxFeedbackIterUsed: iterUsed,
    warnings,
    errors: runaway ? [`稳态求解超过热失控上限 (${runawayCutoffC}°C)。`] : [],
  };
}
