/**
 * Strategy C: Physical Coupled RC Thermal Network Solver (Zero DOM / React Dependencies)
 *
 * Models coupled multi-heat-source PCB + optional per-MOS 4-stage Cauer Junction-to-Pad packages
 * as a single unified physical ODE system in excess temperature theta = T - Tamb:
 *
 *     C * d(theta)/dt + G * theta = B * P(T_j)
 *
 * Key physical & numerical guarantees:
 * - Single power injection: when a MOSFET has a Junction-to-Pad 4-stage Cauer model,
 *   P_i is injected ONLY at junction node J_i, flows through stages 1..4 into pad node PAD_i,
 *   and then couples laterally to neighbor pads via R_couple and to ambient via pad-to-ambient ladder.
 * - TherMOS constant-power modal steps on positive-capacity networks.
 * - Fallback backward Euler implicit integration: (C/dt + G) * theta_{n+1} = (C/dt) * theta_n + B * P_{n+1}
 *   handles zero-capacitance (algebraic) nodes seamlessly and is A-stable across microsecond..minute taus.
 * - Exact switch-time alignment on every stage boundary (no blurred stage transitions).
 * - In-step electro-thermal fixed-point convergence starting from committed theta_n each iteration
 *   (never double-advances time!).
 * - Graph connectivity check: rejects isolated nodes / networks with no path to ambient.
 */

import type {
  CoupledRcThermalModel,
  RcStageSpec,
  ThermalJob,
  ThermalResult,
  ThermalSourceSummary,
  ThermalValidationIssue,
} from '../../../contracts/thermalContracts';
import { evaluatePowerAtTemp } from './powerTempModel';
import { normalizePackageRcToCauer } from './packageRc';
import { buildTransientSummariesAndResult } from './transientResults';

import { solveDenseLinearSystem } from './numerics/linearSolve';
import { thermalModes } from './numerics/thermalModes';

interface AssembledRcSystem {
  nodeCount: number;
  C: Float64Array; // diagonal nodal capacitance [J/K]
  G: Float64Array; // dense N_node x N_node conductance matrix [W/K]
  padNodeIdx: Int32Array; // length nSources
  injectNodeIdx: Int32Array; // length nSources (= junctionNodeIdx if pkg attached, else padNodeIdx)
  hasJunction: boolean[];
  pkgNames: Array<string | undefined>;
  warnings: string[];
}

export function validateCoupledRcModel(
  model: CoupledRcThermalModel,
  job: ThermalJob
): ThermalValidationIssue[] {
  const issues: ThermalValidationIssue[] = [];
  const n = model.sourceIds.length;
  if (n === 0) {
    issues.push({ severity: 'error', field: 'model.sourceIds', message: '热源列表为空。' });
    return issues;
  }

  const idSet = new Set<string>();
  for (const id of model.sourceIds) {
    if (idSet.has(id)) {
      issues.push({ severity: 'error', field: 'model.sourceIds', message: `热源 ID 重复：${id}` });
    }
    idSet.add(id);
  }

  let hasAnyAmbientPath = false;
  for (const id of model.sourceIds) {
    const ladder = model.padToAmbientLadders[id];
    if (!Array.isArray(ladder) || ladder.length === 0) {
      issues.push({
        severity: 'error',
        field: `model.padToAmbientLadders.${id}`,
        message: `热源 ${id} 缺少焊盘对环境 RC 支路。`,
      });
      continue;
    }
    let ladderValid = true;
    ladder.forEach((st, idx) => {
      if (!Number.isFinite(st.r) || st.r <= 0) {
        issues.push({
          severity: 'error',
          field: `model.padToAmbientLadders.${id}[${idx}].r`,
          message: `${id} 对环境第 ${idx + 1} 阶热阻 R 必须为正数。`,
        });
        ladderValid = false;
      }
      if (!Number.isFinite(st.c) || st.c < 0) {
        issues.push({
          severity: 'error',
          field: `model.padToAmbientLadders.${id}[${idx}].c`,
          message: `${id} 对环境第 ${idx + 1} 阶热容 C 不能为负数。`,
        });
        ladderValid = false;
      }
    });
    if (ladderValid) hasAnyAmbientPath = true;
  }

  for (let bIdx = 0; bIdx < model.couplingBranches.length; bIdx++) {
    const br = model.couplingBranches[bIdx];
    if (!idSet.has(br.from) || !idSet.has(br.to)) {
      issues.push({
        severity: 'error',
        field: `model.couplingBranches[${bIdx}]`,
        message: `互热耦合支路引用了未知热源 ID (${br.from} ↔ ${br.to})。`,
      });
    } else if (br.from === br.to) {
      issues.push({
        severity: 'error',
        field: `model.couplingBranches[${bIdx}]`,
        message: `互热耦合支路不能自环 (${br.from} ↔ ${br.to})。`,
      });
    }
    if (br.midpointCapacity !== undefined && (!Number.isFinite(br.midpointCapacity) || br.midpointCapacity <= 0)) {
      issues.push({severity:'error', field:'model.couplingBranches',message:'耦合支路中点热容必须为正数。'});
    }
    if (!Number.isFinite(br.rKPerW) || br.rKPerW <= 0) {
      issues.push({
        severity: 'error',
        field: `model.couplingBranches[${bIdx}].rKPerW`,
        message: `互热耦合热阻 R(${br.from}↔${br.to}) 必须为正数。`,
      });
    }
  }

  // Validate attached package models
  if (job.packageModels) {
    for (const id of model.sourceIds) {
      const pkg = job.packageModels[id];
      if (!pkg) continue;
      const norm = normalizePackageRcToCauer(pkg);
      if (!norm.valid) {
        issues.push({
          severity: 'error',
          field: `packageModels.${id}`,
          message: `${id} 结-焊盘封装模型校验失败：${norm.errors.join('；')}`,
        });
      }
    }
  }

  if (!hasAnyAmbientPath) {
    issues.push({
      severity: 'error',
      field: 'model.padToAmbientLadders',
      message: '网络缺少通向环境 (Tamb) 的有效散热路径，无法求解绝对温度。',
    });
  }

  return issues;
}

/**
 * Assembles the exact global (C, G) matrices uniting:
 * - For each source i:
 *     - Optional Junction-to-Pad Cauer ladder (K_i stages): nodes J_i -> ... -> PAD_i
 *     - Pad-to-Ambient Cauer ladder (M_i stages): nodes PAD_i -> ... -> Ambient (theta = 0)
 * - Lateral pad-to-pad coupling resistors R_couple(a, b) between PAD_a and PAD_b
 *
 * Verifies every node has a conductive path to ambient (BFS from ambient-grounded nodes).
 */
export function assembleUnifiedRcSystem(job: Pick<ThermalJob, "packageModels">, model: CoupledRcThermalModel): AssembledRcSystem {
  const nSrc = model.sourceIds.length;
  const warnings: string[] = [];
  const pkgCauer: Array<RcStageSpec[] | null> = new Array(nSrc).fill(null);
  const pkgNames = new Array<string | undefined>(nSrc);
  const hasJunction = new Array<boolean>(nSrc).fill(model.referencePlane === 'junction');

  for (let i = 0; i < nSrc; i++) {
    const id = model.sourceIds[i];
    const pkg = job.packageModels?.[id];
    if (pkg) {
      if (model.referencePlane === 'junction') {
        warnings.push(`${id}：底层 RC 网络已处于结温参考面，忽略重复挂载的封装模型「${pkg.name}」。`);
      } else {
        const norm = normalizePackageRcToCauer(pkg);
        if (norm.valid) {
          pkgCauer[i] = norm.stages;
          pkgNames[i] = pkg.name;
          hasJunction[i] = true;
        }
      }
    }
  }

  // Assign global node indices
  const padNodeIdx = new Int32Array(nSrc);
  const injectNodeIdx = new Int32Array(nSrc);
  const padLadderNodeStarts = new Int32Array(nSrc);
  const pkgLadderNodeStarts = new Int32Array(nSrc).fill(-1);

  let nextNode = 0;
  for (let i = 0; i < nSrc; i++) {
    const id = model.sourceIds[i];
    const padStages = model.padToAmbientLadders[id];
    padLadderNodeStarts[i] = nextNode;
    padNodeIdx[i] = nextNode;
    nextNode += padStages.length;

    const pStages = pkgCauer[i];
    if (pStages && pStages.length > 0) {
      pkgLadderNodeStarts[i] = nextNode;
      injectNodeIdx[i] = nextNode; // Power injected ONCE at Junction node J_i
      nextNode += pStages.length;
    } else {
      injectNodeIdx[i] = padNodeIdx[i]; // Pad-only model: power injected directly at PAD_i
    }
  }

  const nodeCount = nextNode + model.couplingBranches.filter(b => b.midpointCapacity !== undefined).length;
  const C = new Float64Array(nodeCount);
  const G = new Float64Array(nodeCount * nodeCount);

  const stampRes = (u: number, v: number, r: number) => {
    const g = 1 / r;
    G[u * nodeCount + u] += g;
    if (v >= 0) {
      G[v * nodeCount + v] += g;
      G[u * nodeCount + v] -= g;
      G[v * nodeCount + u] -= g;
    }
  };

  const ambientGroundedNodes: number[] = [];

  for (let i = 0; i < nSrc; i++) {
    const id = model.sourceIds[i];
    // 1. Stamp Pad -> Ambient Cauer ladder
    const padStages = model.padToAmbientLadders[id];
    const pStart = padLadderNodeStarts[i];
    for (let m = 0; m < padStages.length; m++) {
      const nodeU = pStart + m;
      const nodeV = m < padStages.length - 1 ? pStart + m + 1 : -1; // -1 = Ambient (theta = 0)
      C[nodeU] += padStages[m].c;
      stampRes(nodeU, nodeV, padStages[m].r);
      if (nodeV === -1) ambientGroundedNodes.push(nodeU);
    }

    // 2. Stamp Junction -> Pad 4-stage Cauer ladder (chaining final stage directly into padNodeIdx[i]!)
    const pkgStages = pkgCauer[i];
    const jStart = pkgLadderNodeStarts[i];
    if (pkgStages && jStart >= 0) {
      for (let m = 0; m < pkgStages.length; m++) {
        const nodeU = jStart + m;
        const nodeV = m < pkgStages.length - 1 ? jStart + m + 1 : padNodeIdx[i];
        C[nodeU] += pkgStages[m].c;
        stampRes(nodeU, nodeV, pkgStages[m].r);
      }
    }
  }

  // 3. Stamp lateral pad-to-pad coupling branches
  const idToIdx = new Map<string, number>();
  model.sourceIds.forEach((id, idx) => idToIdx.set(id, idx));
  for (const br of model.couplingBranches) {
    const ia = idToIdx.get(br.from);
    const ib = idToIdx.get(br.to);
    if (ia !== undefined && ib !== undefined && br.rKPerW > 0) {
      // TherMOS sfNet._matrices cpl=2, symmetric T-section; see numerics/TherMOS-LICENSE.txt.
      if (br.midpointCapacity !== undefined) {
        const middle = nextNode++;
        C[middle] = br.midpointCapacity;
        stampRes(padNodeIdx[ia], middle, br.rKPerW / 2);
        stampRes(middle, padNodeIdx[ib], br.rKPerW / 2);
      } else stampRes(padNodeIdx[ia], padNodeIdx[ib], br.rKPerW);
    }
  }

  // 4. Connectivity audit: every node must reach ambient
  const visited = new Uint8Array(nodeCount);
  const queue: number[] = [...ambientGroundedNodes];
  for (const u of queue) visited[u] = 1;
  while (queue.length > 0) {
    const u = queue.shift()!;
    for (let v = 0; v < nodeCount; v++) {
      if (!visited[v] && Math.abs(G[u * nodeCount + v]) > 1e-18) {
        visited[v] = 1;
        queue.push(v);
      }
    }
  }
  for (let u = 0; u < nodeCount; u++) {
    if (!visited[u]) {
      throw new Error(`热网络存在孤立节点 (node #${u + 1})，未与环境建立散热路径。`);
    }
  }

  return {
    nodeCount,
    C,
    G,
    padNodeIdx,
    injectNodeIdx,
    hasJunction,
    pkgNames,
    warnings,
  };
}

export function solveCoupledRcJob(
  job: ThermalJob,
  model: CoupledRcThermalModel
): ThermalResult {
  const nSrc = model.sourceIds.length;
  const tAmbC = job.options.tAmbC;
  const sys = assembleUnifiedRcSystem(job, model);
  const warnings = [...sys.warnings];

  const evalStagePower = (i: number, st: ThermalJob['stages'][number], tempC: number): number => {
    const id = model.sourceIds[i];
    const binding = job.sourceBindings[id];
    if (!binding || binding.mode === 'fixed' || !binding.powerModel) {
      const p = st.fixedPowerW[id];
      return typeof p === 'number' && Number.isFinite(p) ? Math.max(0, p) : 0;
    }
    const scaleRaw = st.modelScale?.[id];
    const scale = typeof scaleRaw === 'number' && Number.isFinite(scaleRaw) ? Math.max(0, scaleRaw) : 1;
    if (scale === 0) return 0;
    return evaluatePowerAtTemp(binding.powerModel, tempC).powerW * scale;
  };

  const useFeedback =
    job.options.enableElectroThermalFeedback &&
    model.sourceIds.some((id) => job.sourceBindings[id]?.mode === 'temp_model' && Boolean(job.sourceBindings[id]?.powerModel));
  const maxFeedbackIter = useFeedback ? Math.max(1, job.options.maxFeedbackIter ?? 28) : 1;
  const feedbackTolC = Math.max(1e-6, job.options.feedbackTolC ?? 1e-4);
  const runawayCutoffC = job.options.runawayCutoffC ?? 350;

  // Steady-state mode: G * theta = B * P(T_j)
  if (job.options.mode === 'steady') {
    const st = job.stages[0] ?? { id: 'steady', label: '稳态', durationSec: 0, fixedPowerW: {} };
    const pW = new Float64Array(nSrc);
    for (let i = 0; i < nSrc; i++) pW[i] = evalStagePower(i, st, tAmbC);

    let theta: Float64Array = new Float64Array(sys.nodeCount);
    let converged = true;
    let runaway = false;
    let iterUsed = 1;

    for (let iter = 1; iter <= maxFeedbackIter; iter++) {
      iterUsed = iter;
      const rhs = new Float64Array(sys.nodeCount);
      for (let i = 0; i < nSrc; i++) rhs[sys.injectNodeIdx[i]] += pW[i];
      const nextTheta = solveDenseLinearSystem(sys.G, rhs, sys.nodeCount);

      let maxDeltaT = 0;
      for (let i = 0; i < nSrc; i++) {
        const jTemp = tAmbC + nextTheta[sys.injectNodeIdx[i]];
        const padTemp = tAmbC + nextTheta[sys.padNodeIdx[i]];
        maxDeltaT = Math.max(
          maxDeltaT,
          Math.abs(nextTheta[sys.injectNodeIdx[i]] - theta[sys.injectNodeIdx[i]]),
          Math.abs(nextTheta[sys.padNodeIdx[i]] - theta[sys.padNodeIdx[i]])
        );
        if (jTemp > runawayCutoffC || padTemp > runawayCutoffC) runaway = true;
      }
      theta = nextTheta;

      if (!useFeedback || runaway) break;

      let maxDeltaP = 0;
      for (let i = 0; i < nSrc; i++) {
        const id = model.sourceIds[i];
        const binding = job.sourceBindings[id];
        const fbTemp =
          binding?.powerModel?.tempDomain === 'pad' || !sys.hasJunction[i]
            ? tAmbC + theta[sys.padNodeIdx[i]]
            : tAmbC + theta[sys.injectNodeIdx[i]];
        const nextP = evalStagePower(i, st, fbTemp);
        const relax = iter > 8 ? 0.5 : 1.0;
        const updP = pW[i] + relax * (nextP - pW[i]);
        maxDeltaP = Math.max(maxDeltaP, Math.abs(updP - pW[i]));
        pW[i] = updP;
      }

      if (maxDeltaT <= feedbackTolC && maxDeltaP <= 1e-4) break;
      if (iter === maxFeedbackIter) {
        converged = false;
        warnings.push(`稳态电热迭代达到上限 (${maxFeedbackIter} 次) 未完全收敛。`);
      }
    }

    if (runaway) {
      converged = false;
      warnings.push(`检测到稳态热失控（温度超过 ${runawayCutoffC}°C 上限）。`);
    }

    const tPadSeriesC: Record<string, Float64Array> = {};
    const dTPadSeriesK: Record<string, Float64Array> = {};
    const tJSeriesC: Record<string, Float64Array> = {};
    const powerSeriesW: Record<string, Float64Array> = {};
    const summaries: ThermalSourceSummary[] = [];
    let hotspotId = model.sourceIds[0] ?? null;
    let hotspotTemp = -Infinity;
    let hotspotMetric: 'junction' | 'pad' = 'pad';

    for (let i = 0; i < nSrc; i++) {
      const id = model.sourceIds[i];
      const binding = job.sourceBindings[id];
      const dTPad = theta[sys.padNodeIdx[i]];
      const tPad = tAmbC + dTPad;
      const tJ = tAmbC + theta[sys.injectNodeIdx[i]];
      tPadSeriesC[id] = new Float64Array([tPad]);
      dTPadSeriesK[id] = new Float64Array([dTPad]);
      powerSeriesW[id] = new Float64Array([pW[i]]);
      if (sys.hasJunction[i]) tJSeriesC[id] = new Float64Array([tJ]);

      const metricVal = sys.hasJunction[i] ? tJ : tPad;
      if (metricVal > hotspotTemp) {
        hotspotTemp = metricVal;
        hotspotId = id;
        hotspotMetric = sys.hasJunction[i] ? 'junction' : 'pad';
      }
      const limitC = binding?.tempLimitC ?? null;
      summaries.push({
        sourceId: id,
        padLabel: model.padLabels[i] || `PAD_${id}`,
        hasJunctionModel: sys.hasJunction[i],
        packageModelName: sys.pkgNames[i],
        powerSourceLabel:
          binding?.mode === 'temp_model' && binding.powerModel
            ? binding.powerModel.name
            : `固定 ${pW[i].toFixed(2)} W`,
        tPadStartC: tPad,
        tPadEndC: tPad,
        tPadPeakC: tPad,
        tPadPeakTimeSec: 0,
        dTPadPeakK: dTPad,
        tJStartC: sys.hasJunction[i] ? tJ : null,
        tJEndC: sys.hasJunction[i] ? tJ : null,
        tJPeakC: sys.hasJunction[i] ? tJ : null,
        tJPeakTimeSec: sys.hasJunction[i] ? 0 : null,
        pStartW: evalStagePower(i, st, tAmbC),
        pPeakW: pW[i],
        pEndW: pW[i],
        totalEnergyJ: 0,
        tempLimitC: limitC,
        minMarginC: limitC !== null ? limitC - metricVal : null,
        overLimitDurationSec: 0,
      });
    }

    return {
      jobId: job.jobId,
      valid: !runaway,
      mode: 'steady',
      modelKind: 'rc_network',
      topology: model.topology,
      tAmbC,
      sourceIds: [...model.sourceIds],
      timeSec: new Float64Array([0]),
      tPadSeriesC,
      dTPadSeriesK,
      tJSeriesC,
      powerSeriesW,
      stageBoundariesSec: [{ timeSec: 0, label: st.label || '稳态' }],
      summaries,
      totalInputEnergyJ: 0,
      hotspotSourceId: hotspotId,
      hotspotTempC: hotspotTemp,
      hotspotMetric,
      thermalRunawayDetected: runaway,
      feedbackConverged: converged,
      maxFeedbackIterUsed: iterUsed,
      warnings,
      errors: runaway ? [`稳态 RC 求解超过热失控上限 (${runawayCutoffC}°C)。`] : [],
    };
  }

  // Transient mode: Backward Euler with exact stage switch landing
  const cycles = Math.max(1, Math.round(job.options.cycles || 1));
  interface ExpandedStage {
    tStart: number;
    tEnd: number;
    label: string;
    stage: ThermalJob['stages'][number];
  }
  const expanded: ExpandedStage[] = [];
  const stageBoundariesSec: Array<{ timeSec: number; label: string }> = [];
  let cursor = 0;
  for (let c = 0; c < cycles; c++) {
    for (const st of job.stages) {
      if (!(st.durationSec > 0)) continue;
      stageBoundariesSec.push({
        timeSec: cursor,
        label: cycles > 1 ? `C${c + 1} · ${st.label}` : st.label,
      });
      expanded.push({ tStart: cursor, tEnd: cursor + st.durationSec, label: st.label, stage: st });
      cursor += st.durationSec;
    }
  }
  const totalTimeSec = cursor;
  stageBoundariesSec.push({ timeSec: totalTimeSec, label: '结束' });

  const dtMax =
    job.options.dtMaxSec && job.options.dtMaxSec > 0
      ? job.options.dtMaxSec
      : Math.max(totalTimeSec / 400, 1e-4);

  const timeList: number[] = [0];
  const stageIdxAtStep: number[] = [0];
  for (let sIdx = 0; sIdx < expanded.length; sIdx++) {
    const seg = expanded[sIdx];
    const dur = seg.tEnd - seg.tStart;
    // Grade the start of each stage with a few fine sub-steps to capture fast junction RC rise accurately
    const fineSpan = Math.min(dur * 0.05, 0.05);
    let tLocal = 0;
    if (fineSpan > 1e-5 && sys.hasJunction.some(Boolean)) {
      const fineSteps = Math.max(10, Math.ceil(fineSpan / dtMax));
      for (let f = 1; f <= fineSteps; f++) {
        tLocal = (fineSpan * f) / fineSteps;
        timeList.push(seg.tStart + tLocal);
        stageIdxAtStep.push(sIdx);
      }
    }
    const remDur = dur - tLocal;
    const remSteps = Math.max(1, Math.ceil(remDur / dtMax));
    for (let k = 1; k <= remSteps; k++) {
      const t = k === remSteps ? seg.tEnd : seg.tStart + tLocal + (remDur * k) / remSteps;
      timeList.push(t);
      stageIdxAtStep.push(sIdx);
    }
  }

  const numPts = timeList.length;
  const timeSec = Float64Array.from(timeList);
  const tPadSeriesC: Record<string, Float64Array> = {};
  const dTPadSeriesK: Record<string, Float64Array> = {};
  const tJSeriesC: Record<string, Float64Array> = {};
  const powerSeriesW: Record<string, Float64Array> = {};

  for (let i = 0; i < nSrc; i++) {
    const id = model.sourceIds[i];
    tPadSeriesC[id] = new Float64Array(numPts);
    dTPadSeriesK[id] = new Float64Array(numPts);
    powerSeriesW[id] = new Float64Array(numPts);
    tPadSeriesC[id][0] = tAmbC;
    dTPadSeriesK[id][0] = 0;
    if (sys.hasJunction[i]) {
      tJSeriesC[id] = new Float64Array(numPts);
      tJSeriesC[id][0] = tAmbC;
    }
    if (expanded.length > 0) {
      powerSeriesW[id][0] = evalStagePower(i, expanded[0].stage, tAmbC);
    }
  }

  let theta: Float64Array = new Float64Array(sys.nodeCount); // Initial thermal equilibrium: theta = 0
  const A = new Float64Array(sys.nodeCount * sys.nodeCount);
  const rhs = new Float64Array(sys.nodeCount);
  const pStep = new Float64Array(nSrc);
  const modal = job.options.rcMethod === 'backward_euler' ? null :
    thermalModes(sys.G, sys.C, sys.injectNodeIdx);
  if (!modal && job.options.rcMethod !== 'backward_euler') {
    warnings.push('含零热容节点或不适合模态分解，已使用隐式欧拉法。');
  }
  const advance = (dt: number) => {
    if (modal) return modal(theta, pStep, dt);
    for (let u=0; u<sys.nodeCount; u++) rhs[u] = (sys.C[u] / dt) * theta[u];
    for (let i=0; i<nSrc; i++) rhs[sys.injectNodeIdx[i]] += pStep[i];
    return solveDenseLinearSystem(A, rhs, sys.nodeCount);
  };

  let runaway = false;
  let allConverged = true;
  let maxIterUsed = 1;

  for (let k = 1; k < numPts; k++) {
    const dt = timeSec[k] - timeSec[k - 1];
    const st = expanded[stageIdxAtStep[k]].stage;

    // Build A = C/dt + G once per time step
    if (!modal) A.set(sys.G);
    if (!modal) for (let u = 0; u < sys.nodeCount; u++) {
      A[u * sys.nodeCount + u] += sys.C[u] / dt;
    }

    // Initial power guess from committed theta at t_{k-1}
    for (let i = 0; i < nSrc; i++) {
      const id = model.sourceIds[i];
      const binding = job.sourceBindings[id];
      const fbTemp =
        binding?.powerModel?.tempDomain === 'pad' || !sys.hasJunction[i]
          ? tAmbC + theta[sys.padNodeIdx[i]]
          : tAmbC + theta[sys.injectNodeIdx[i]];
      pStep[i] = evalStagePower(i, st, useFeedback ? fbTemp : tAmbC);
    }

    let thetaTrial: Float64Array = theta;
    for (let iter = 1; iter <= maxFeedbackIter; iter++) {
      if (iter > maxIterUsed) maxIterUsed = iter;

      const solved = advance(dt);

      let maxDeltaT = 0;
      for (let i = 0; i < nSrc; i++) {
        const jTemp = tAmbC + solved[sys.injectNodeIdx[i]];
        const padTemp = tAmbC + solved[sys.padNodeIdx[i]];
        if (iter > 1) {
          maxDeltaT = Math.max(
            maxDeltaT,
            Math.abs(solved[sys.injectNodeIdx[i]] - thetaTrial[sys.injectNodeIdx[i]]),
            Math.abs(solved[sys.padNodeIdx[i]] - thetaTrial[sys.padNodeIdx[i]])
          );
        }
        if (jTemp > runawayCutoffC || padTemp > runawayCutoffC) runaway = true;
      }
      thetaTrial = solved;

      if (!useFeedback || runaway) break;

      let maxDeltaP = 0;
      for (let i = 0; i < nSrc; i++) {
        const id = model.sourceIds[i];
        const binding = job.sourceBindings[id];
        const fbTemp =
          binding?.powerModel?.tempDomain === 'pad' || !sys.hasJunction[i]
            ? tAmbC + thetaTrial[sys.padNodeIdx[i]]
            : tAmbC + thetaTrial[sys.injectNodeIdx[i]];
        const targetP = evalStagePower(i, st, fbTemp);
        const relax = iter > 6 ? 0.5 : 1.0;
        const updP = pStep[i] + relax * (targetP - pStep[i]);
        maxDeltaP = Math.max(maxDeltaP, Math.abs(updP - pStep[i]));
        pStep[i] = updP;
      }

      if (maxDeltaP <= 1e-4 && (iter === 1 || maxDeltaT <= feedbackTolC)) {
        // One final solve with the converged pStep so state & power match tightly
        if (maxDeltaP > 1e-9) {
          thetaTrial = advance(dt);
        }
        break;
      }
      if (iter === maxFeedbackIter) {
        allConverged = false;
      }
    }

    // Commit converged state ONCE
    theta = thetaTrial;

    for (let i = 0; i < nSrc; i++) {
      const id = model.sourceIds[i];
      const dTPad = theta[sys.padNodeIdx[i]];
      tPadSeriesC[id][k] = tAmbC + dTPad;
      dTPadSeriesK[id][k] = dTPad;
      powerSeriesW[id][k] = pStep[i];
      if (sys.hasJunction[i]) {
        tJSeriesC[id][k] = tAmbC + theta[sys.injectNodeIdx[i]];
      }
    }

    if (runaway) {
      warnings.push(`在 t=${timeSec[k].toFixed(3)} s 检测到热失控（温度超过 ${runawayCutoffC}°C 上限），已中止仿真。`);
      // Truncate output arrays cleanly to index k+1
      const cutLen = k + 1;
      const cutTime = timeSec.subarray(0, cutLen);
      const cutPad: Record<string, Float64Array> = {};
      const cutDt: Record<string, Float64Array> = {};
      const cutJ: Record<string, Float64Array> = {};
      const cutP: Record<string, Float64Array> = {};
      for (let i = 0; i < nSrc; i++) {
        const id = model.sourceIds[i];
        cutPad[id] = tPadSeriesC[id].subarray(0, cutLen);
        cutDt[id] = dTPadSeriesK[id].subarray(0, cutLen);
        cutP[id] = powerSeriesW[id].subarray(0, cutLen);
        if (sys.hasJunction[i]) cutJ[id] = tJSeriesC[id].subarray(0, cutLen);
      }
      return buildTransientSummariesAndResult({
        job,
        modelKind: 'rc_network',
        topology: model.topology,
        sourceIds: model.sourceIds,
        padLabels: model.padLabels,
        hasJunction: sys.hasJunction,
        pkgNames: sys.pkgNames,
        timeSec: cutTime,
        tPadSeriesC: cutPad,
        dTPadSeriesK: cutDt,
        tJSeriesC: cutJ,
        powerSeriesW: cutP,
        stageBoundariesSec,
        runaway: true,
        feedbackConverged: false,
        maxFeedbackIterUsed: maxIterUsed,
        warnings,
        errors: [`在 t=${timeSec[k].toFixed(3)} s 触发热失控保护（>${runawayCutoffC}°C）。`],
      });
    }
  }

  if (!allConverged) {
    warnings.push('部分时间步电热迭代未完全收敛，建议减小时间步长或检查功耗温度曲线斜率。');
  }

  return buildTransientSummariesAndResult({
    job,
    modelKind: 'rc_network',
    topology: model.topology,
    sourceIds: model.sourceIds,
    padLabels: model.padLabels,
    hasJunction: sys.hasJunction,
    pkgNames: sys.pkgNames,
    timeSec,
    tPadSeriesC,
    dTPadSeriesK,
    tJSeriesC,
    powerSeriesW,
    stageBoundariesSec,
    runaway: false,
    feedbackConverged: allConverged,
    maxFeedbackIterUsed: maxIterUsed,
    warnings,
    errors: [],
  });
}
