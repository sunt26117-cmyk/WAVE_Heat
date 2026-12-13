/**
 * Multi-Heat-Source Electro-Thermal Simulation Facade (Zero DOM / React Dependencies)
 *
 * Exposes:
 *   - validateThermalJob(job)
 *   - solveThermalJob(job)
 *   - Built-in default 4-MOS Full Bridge & 6-MOS FOC thermal models (A/B/C) & CSV matrix importers
 */

import {
  THERMAL_CONTRACTS_SCHEMA_VERSION,
  TOPOLOGY_SOURCE_IDS,
  TOPOLOGY_SOURCE_LABELS,
  type CoupledPadRcBranch,
  type CoupledRcThermalModel,
  type MultiSourceThermalModel,
  type SteadyMatrixThermalModel,
  type StepResponseThermalModel,
  type ThermalJob,
  type ThermalResult,
  type ThermalSourceId,
  type ThermalTopologyId,
  type ThermalValidationIssue,
  type ThermalValidationResult,
} from '../../../contracts/thermalContracts';
import { solveSteadyMatrixJob, validateSteadyMatrixModel } from './steadyMatrixSolver';
import { solveStepResponseJob, validateStepResponseModel } from './stepResponseSolver';
import { solveCoupledRcJob, validateCoupledRcModel } from './rcNetworkSolver';

export function validateThermalJob(job: ThermalJob): ThermalValidationResult {
  const issues: ThermalValidationIssue[] = [];
  const model = job.model;

  if (!model) {
    issues.push({ severity: 'error', field: 'model', message: '未提供热模型。' });
    return { valid: false, supportsSteady: false, supportsTransient: false, supportsElectroThermal: false, issues };
  }

  if (!Number.isFinite(job.options.tAmbC)) {
    issues.push({ severity: 'error', field: 'options.tAmbC', message: '环境温度 Tamb 必须为有效数值。' });
  }

  if (job.stages.length === 0) {
    issues.push({ severity: 'error', field: 'stages', message: '至少需要 1 个功率阶段。' });
  } else if (job.options.mode === 'transient') {
    const totalDur = job.stages.reduce((acc, s) => acc + (Number.isFinite(s.durationSec) ? Math.max(0, s.durationSec) : 0), 0);
    if (!(totalDur > 0)) {
      issues.push({ severity: 'error', field: 'stages', message: '瞬态仿真至少需要一个持续时间 > 0 的阶段。' });
    }
  }

  const reject = (field: string, message: string) => issues.push({severity: 'error', field, message});
  const {cycles, dtMaxSec, mode} = job.options;
  const stages = mode === 'steady' ? job.stages.slice(0,1) : job.stages;
  if (mode === 'transient') {
    const duration = stages.reduce((a,s)=>a+s.durationSec,0)*cycles;
    if (!Number.isSafeInteger(cycles) || cycles < 1 || !Number.isFinite(duration) ||
        stages.some(s=>!Number.isFinite(s.durationSec)||s.durationSec<0)) reject('stages','阶段时长或循环次数无效。');
    if (dtMaxSec !== undefined && !(Number.isFinite(dtMaxSec) && dtMaxSec>0)) reject('dtMaxSec','最大步长须为正数。');
    const budget = model.kind==='step_response' && job.options.enableElectroThermalFeedback &&
      Object.values(job.sourceBindings).some(b=>b.mode==='temp_model') ? 8000 : 200000;
    if (cycles*stages.length*12 + (dtMaxSec ? duration/dtMaxSec : 400)>budget)
      reject('dtMaxSec','求解点数过多，请增大步长或缩短任务。');
    if (model.kind==='step_response' && !model.plateauVerified &&
        duration>model.timeSec[model.timeSec.length-1]*(1+1e-12))
      reject('stages','时长超出 Zθ 数据范围。请缩短任务或补充实测数据，不使用末值外推。');
  }
  if (model.source==='WAVE-BoardFit') {
    issues.push({severity:'warning',field:'model',message:'根据阶跃数据辨识的等效模型，实测范围 '+(model.pcbMeta?.measuredRangeNote??'未知')+'，范围外及稳态预测需独立验证。'});
  }
  if (model.kind==='step_response' && mode==='steady' && !model.plateauVerified)
    reject('model','阶跃曲线末值未确认达到稳态，请使用瞬态模式或 Rθ 矩阵。');
  for (const stage of stages) for (const id of model.sourceIds) {
    const b=job.sourceBindings[id];
    if (b && b.sourceId!==id) reject(id,'热源绑定 ID 不匹配。');
    const value=b?.mode==='temp_model' ? stage.modelScale?.[id] ?? 1 : stage.fixedPowerW[id];
    if (value===undefined || !Number.isFinite(value) || value<0)
      reject(id, stage.label+' / '+id+' 缺少有效功率或倍率，请明确填写零或正值。');
  }

  const canonical = (s:string) => s.trim().toUpperCase().replace(/[ _-]/g,'');
  // A generic package preset may omit dimensions, but two explicit
  // footprints or different lead counts must never be equated.
  const samePackage = (a:string,b:string) => {
    const x=canonical(a),y=canonical(b);
    const footprint=/\(\d+(?:\.\d+)?[X×]\d+(?:\.\d+)?(?:MM)?\)$/;
    return x===y || x.replace(footprint,'')===y || y.replace(footprint,'')===x;
  };
  for (const id of model.sourceIds) {
    const pkg = job.packageModels?.[id];
    if (!pkg) continue;
    const mos = job.sourceBindings[id]?.powerModel;
    if (model.referencePlane !== 'pad') reject(id, id+' 已为结温参考面，不能再次串接封装。');
    if (pkg.devicePartNumber && mos?.devicePartNumber && canonical(pkg.devicePartNumber)!==canonical(mos.devicePartNumber))
      reject(id,id+' 封装模型限定的器件型号与损耗模型不匹配。');
    if (pkg.packageName && mos?.packageName && !samePackage(pkg.packageName,mos.packageName))
      reject(id,id+' 封装不匹配，热模型 '+pkg.packageName+'，器件 '+mos.packageName);
    if (!pkg.packageName || !mos?.packageName)
      issues.push({severity:'warning',field:id,message:id+' 未自动确认封装，请核实结到漏极焊盘路径与装配条件。'});
  }

  // Validate per-source bindings & warn if temp_model is enabled on a pad-only model without package RC
  for (const id of model.sourceIds) {
    const binding = job.sourceBindings[id];
    if (binding && binding.mode === 'temp_model') {
      if (!binding.powerModel || binding.powerModel.points.length === 0) {
        issues.push({
          severity: 'error',
          field: `sourceBindings.${id}.powerModel`,
          message: `热源 ${id} 已选择「随温度功耗模型」，但未绑定有效的 P(T) 模型。`,
        });
      } else if (
        model.referencePlane === 'pad' &&
        binding.powerModel.tempDomain === 'junction' &&
        !job.packageModels?.[id]
      ) {
        issues.push({
          severity: 'warning',
          field: `packageModels.${id}`,
          message: `${id} 绑定了基于结温的 P(Tj) 模型，但尚未配置 4 阶结-焊盘 RC；当前将以焊盘温度近似反馈（建议导入 4 阶 RC 封装模型）。`,
        });
      }
    }
  }

  let supportsTransient = true;
  if (model.kind === 'steady_matrix') {
    supportsTransient = false;
    issues.push(...validateSteadyMatrixModel(model, job));
  } else if (model.kind === 'step_response') {
    issues.push(...validateStepResponseModel(model, job));
  } else if (model.kind === 'rc_network') {
    issues.push(...validateCoupledRcModel(model, job));
  }

  const hasError = issues.some((i) => i.severity === 'error');
  return {
    valid: !hasError,
    supportsSteady: model.kind!=='step_response'||!!model.plateauVerified,
    supportsTransient,
    supportsElectroThermal: true,
    issues,
  };
}

export function solveThermalJob(job: ThermalJob): ThermalResult {
  const check = validateThermalJob(job);
  if (!check.valid) {
    const errs = check.issues.filter((i) => i.severity === 'error').map((i) => i.message);
    const warns = check.issues.filter((i) => i.severity === 'warning').map((i) => i.message);
    return {
      jobId: job.jobId,
      valid: false,
      mode: job.options.mode,
      modelKind: job.model.kind,
      topology: job.model.topology,
      tAmbC: job.options.tAmbC,
      sourceIds: [...job.model.sourceIds],
      timeSec: new Float64Array(0),
      tPadSeriesC: {},
      dTPadSeriesK: {},
      tJSeriesC: {},
      powerSeriesW: {},
      stageBoundariesSec: [],
      summaries: [],
      totalInputEnergyJ: 0,
      hotspotSourceId: null,
      hotspotTempC: job.options.tAmbC,
      hotspotMetric: 'pad',
      thermalRunawayDetected: false,
      feedbackConverged: false,
      maxFeedbackIterUsed: 0,
      warnings: warns,
      errors: errs,
    };
  }

  try {
    let result: ThermalResult;
    if (job.model.kind === 'steady_matrix') {
      result = solveSteadyMatrixJob(job, job.model);
    } else if (job.model.kind === 'step_response') {
      result = solveStepResponseJob(job, job.model);
    } else {
      result = solveCoupledRcJob(job, job.model);
    }
    if (!result.feedbackConverged && !result.thermalRunawayDetected) {
      result.valid = false;
      result.errors.push('电热迭代未收敛，不可用于选型或反查。请减小步长或检查 P(T)。');
    }
    if (result.valid && (!Number.isFinite(result.hotspotTempC) || !Number.isFinite(result.totalInputEnergyJ))) {
      result.valid=false;
      result.errors.push('热求解产生非有限结果。');
    }
    const validationWarns = check.issues.filter((i) => i.severity === 'warning').map((i) => i.message);
    if (validationWarns.length > 0) {
      result.warnings = [...validationWarns, ...result.warnings];
    }
    return result;
  } catch (err) {
    return {
      jobId: job.jobId,
      valid: false,
      mode: job.options.mode,
      modelKind: job.model.kind,
      topology: job.model.topology,
      tAmbC: job.options.tAmbC,
      sourceIds: [...job.model.sourceIds],
      timeSec: new Float64Array(0),
      tPadSeriesC: {},
      dTPadSeriesK: {},
      tJSeriesC: {},
      powerSeriesW: {},
      stageBoundariesSec: [],
      summaries: [],
      totalInputEnergyJ: 0,
      hotspotSourceId: null,
      hotspotTempC: job.options.tAmbC,
      hotspotMetric: 'pad',
      thermalRunawayDetected: false,
      feedbackConverged: false,
      maxFeedbackIterUsed: 0,
      warnings: [],
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }
}

/**
 * Reorders an N x N matrix from an arbitrary input source ID ordering into canonical topology order.
 * Guarantees shuffled column/row inputs yield identical thermal results (Section 07 Test 5).
 */
export function alignSteadyMatrixBySourceId(
  canonicalIds: readonly ThermalSourceId[],
  inputIds: readonly string[],
  inputMatrix: number[][]
): { ok: boolean; matrix?: number[][]; error?: string } {
  const n = canonicalIds.length;
  if (inputIds.length !== n || inputMatrix.length !== n) {
    return { ok: false, error: `输入矩阵维度 (${inputMatrix.length}) 与目标热源数 (${n}) 不一致。` };
  }
  const idxMap = new Map<string, number>();
  for (let i = 0; i < inputIds.length; i++) {
    const key = inputIds[i].trim().toUpperCase();
    if (idxMap.has(key)) return { ok: false, error: `输入热源 ID 重复：${key}` };
    idxMap.set(key, i);
  }
  for (const cid of canonicalIds) {
    if (!idxMap.has(cid)) return { ok: false, error: `缺少热源 ID：${cid}` };
  }

  const aligned: number[][] = [];
  for (let i = 0; i < n; i++) {
    const srcRow = idxMap.get(canonicalIds[i])!;
    const row: number[] = [];
    for (let j = 0; j < n; j++) {
      const srcCol = idxMap.get(canonicalIds[j])!;
      row.push(inputMatrix[srcRow][srcCol]);
    }
    aligned.push(row);
  }
  return { ok: true, matrix: aligned };
}

/** Parses CSV / TSV / space-separated N x N steady resistance matrix (optional header row with source IDs). */
export function parseSteadyMatrixText(
  rawText: string,
  topology: ThermalTopologyId,
  name = '导入的稳态 Rθ 矩阵'
): { ok: boolean; model?: SteadyMatrixThermalModel; error?: string } {
  const canonical = TOPOLOGY_SOURCE_IDS[topology];
  const n = canonical.length;
  const lines = rawText
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('//'));

  if (lines.length < n) {
    return { ok: false, error: `至少需要 ${n} 行矩阵数据（当前 ${lines.length} 行）。` };
  }

  let inputIds: string[] = [...canonical];
  let dataStart = 0;

  // Detect optional header row containing source IDs
  const firstTokens = lines[0].split(/[\s,;\t]+/).filter(Boolean);
  if (firstTokens.some((t) => /^[A-Za-z]/.test(t))) {
    const headerIds = firstTokens.filter((t) => canonical.includes(t.toUpperCase() as ThermalSourceId));
    if (headerIds.length === n) {
      inputIds = headerIds.map((t) => t.toUpperCase());
      dataStart = 1;
    }
  }

  const rows: number[][] = [];
  for (let r = dataStart; r < lines.length && rows.length < n; r++) {
    const toks = lines[r].split(/[\s,;\t]+/).filter(Boolean);
    const nums = toks.map((t) => Number(t)).filter((v) => Number.isFinite(v));
    if (nums.length === n) {
      rows.push(nums);
    }
  }

  if (rows.length !== n) {
    return { ok: false, error: `未能解析出完整的 ${n}×${n} 数值矩阵（解析到 ${rows.length} 行）。` };
  }

  const aligned = alignSteadyMatrixBySourceId(canonical, inputIds, rows);
  if (!aligned.ok || !aligned.matrix) {
    return { ok: false, error: aligned.error };
  }

  return {
    ok: true,
    model: {
      id: `rmat_${Date.now()}`,
      schemaVersion: THERMAL_CONTRACTS_SCHEMA_VERSION,
      revision: 1,
      createdAtIso: new Date().toISOString(),
      source: 'UserCsvImport',
      kind: 'steady_matrix',
      name,
      topology,
      sourceIds: [...canonical],
      padLabels: canonical.map((id) => TOPOLOGY_SOURCE_LABELS[id].defaultPad),
      referencePlane: 'pad',
      matrixKPerW: aligned.matrix,
    },
  };
}

/** Creates a ready-to-run default Coupled RC PCB model for 4-MOS Full Bridge or 6-MOS FOC. */
export function createDefaultCoupledRcModel(topology: ThermalTopologyId): CoupledRcThermalModel {
  const sourceIds = [...TOPOLOGY_SOURCE_IDS[topology]];
  const padLabels = sourceIds.map((id) => TOPOLOGY_SOURCE_LABELS[id].defaultPad);
  const padToAmbientLadders: Record<string, { r: number; c: number; label?: string }[]> = {};
  const couplingBranches: CoupledPadRcBranch[] = [];

  if (topology === 'full_bridge_4') {
    // Realistic automotive 4-layer 2oz PCB pad-to-ambient 3-stage Cauer + lateral pad coupling
    for (const id of sourceIds) {
      padToAmbientLadders[id] = [
        { r: 4.2, c: 0.45, label: 'Pad 铜皮扩散' },
        { r: 8.8, c: 2.2, label: 'PCB 基材传热' },
        { r: 11.0, c: 8.5, label: '整板对环境散热' },
      ];
    }
    // Same-leg HS-LS strong thermal coupling (Q1-Q2, Q3-Q4), cross-leg weaker coupling
    couplingBranches.push(
      { from: 'Q1', to: 'Q2', rKPerW: 14 },
      { from: 'Q3', to: 'Q4', rKPerW: 14 },
      { from: 'Q1', to: 'Q3', rKPerW: 28 },
      { from: 'Q2', to: 'Q4', rKPerW: 28 },
      { from: 'Q1', to: 'Q4', rKPerW: 36 },
      { from: 'Q2', to: 'Q3', rKPerW: 36 }
    );
  } else {
    // 6-MOS 3-phase FOC inverter PCB layout (A-B-C legs side by side)
    for (const id of sourceIds) {
      padToAmbientLadders[id] = [
        { r: 3.6, c: 0.52, label: 'Pad 铜皮扩散' },
        { r: 7.4, c: 2.6, label: 'PCB 基材传热' },
        { r: 9.5, c: 10.5, label: '整板对环境散热' },
      ];
    }
    couplingBranches.push(
      { from: 'AH', to: 'AL', rKPerW: 12 },
      { from: 'BH', to: 'BL', rKPerW: 12 },
      { from: 'CH', to: 'CL', rKPerW: 12 },
      { from: 'AH', to: 'BH', rKPerW: 20 },
      { from: 'BH', to: 'CH', rKPerW: 20 },
      { from: 'AL', to: 'BL', rKPerW: 20 },
      { from: 'BL', to: 'CL', rKPerW: 20 }
    );
  }

  return {
    id: `rc_default_${topology}`,
    schemaVersion: THERMAL_CONTRACTS_SCHEMA_VERSION,
    revision: 1,
    createdAtIso: new Date().toISOString(),
    source: 'DefaultPcbPreset',
    kind: 'rc_network',
    name:
      topology === 'full_bridge_4'
        ? '四管全桥 4×4 焊盘耦合 RC 模型（默认板级）'
        : '六管 FOC 6×6 焊盘耦合 RC 模型（默认板级）',
    topology,
    sourceIds,
    padLabels,
    referencePlane: 'pad',
    padToAmbientLadders,
    couplingBranches,
  };
}

/** Creates the canonical Section 07 Test 1 & Test 2 steady/step-response 4x4 models. */
export function createReference4MosMatrixModel(kind: 'steady_matrix' | 'step_response'): MultiSourceThermalModel {
  const sourceIds: ThermalSourceId[] = ['Q1', 'Q2', 'Q3', 'Q4'];
  const padLabels = ['PAD1', 'PAD2', 'PAD3', 'PAD4'];
  const R = [
    [15, 5, 3, 2],
    [5, 16, 2, 3],
    [3, 2, 15, 5],
    [2, 3, 5, 16],
  ];

  if (kind === 'steady_matrix') {
    return {
      id: 'ref_4mos_steady_matrix',
      schemaVersion: THERMAL_CONTRACTS_SCHEMA_VERSION,
      revision: 1,
      createdAtIso: new Date().toISOString(),
      source: 'WaveDesignV11Ref',
      kind: 'steady_matrix',
      name: '四管全桥稳态 Rθ 矩阵（参考测试样例）',
      topology: 'full_bridge_4',
      sourceIds,
      padLabels,
      referencePlane: 'pad',
      matrixKPerW: R,
    };
  }

  const timeSec: number[] = [];
  for (let k = 0; k <= 200; k++) {
    timeSec.push((k * 30) / 200);
  }
  const tau = 10;
  const zCurvesKPerW = R.map((row) =>
    row.map((rij) => timeSec.map((t) => rij * (1 - Math.exp(-t / tau))))
  );

  const model: StepResponseThermalModel = {
    id: 'ref_4mos_step_response',
    schemaVersion: THERMAL_CONTRACTS_SCHEMA_VERSION,
    revision: 1,
    createdAtIso: new Date().toISOString(),
    source: 'WaveDesignV11Ref',
    kind: 'step_response',
    name: '四管全桥阶跃响应 Zθ(t)（τ=10s 参考样例）',
    topology: 'full_bridge_4',
    sourceIds,
    padLabels,
    referencePlane: 'pad',
    timeSec,
    zCurvesKPerW,
  };
  return model;
}
