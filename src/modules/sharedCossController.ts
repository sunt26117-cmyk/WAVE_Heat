/**
 * Waveform Viewer Pro - Shared MOSFET Coss(V) -> Eoss(V) Device Parameter Module
 * Single source of truth for Coss(V) / Qoss(V) / Eoss(V) curve & constant-Coss approximation,
 * shared across Tab 4 (Single-Leg), Tab 2 (Loss), and Tab 5 (DPT), and Phase-B ready for ΔEoss(V0->V1).
 */

import {
  evaluateNonlinearEossUj,
  integrateCossToEossCurve,
  integrateQossToEossCurve,
  parseEossCurveCsv,
  parseEossCurveImportJson,
  validateNonlinearEossCurve,
  type CossCurvePoint,
  type NonlinearEossCurve,
} from './thermalEngine';

export type SharedCossMode =
  | 'const_coss'
  | 'custom_coss'
  | 'custom_qoss'
  | 'custom_eoss'
  | 'preset_si_80v'
  | 'preset_sic_650v'
  | 'custom_json'
  | 'custom_csv'
  | 'scalar';

export interface SharedCossState {
  mode: SharedCossMode;
  /** Single constant Coss value in pF when mode === 'const_coss'. */
  constCossPf: number | null;
  /** Inline V:Val pair text (e.g., "0:2800, 10:1150, 25:680, 48:420, 80:290"). */
  inlinePairsText: string;
  jsonText: string;
  csvText: string;
  csvKind: 'eoss_uj' | 'qoss_nc' | 'coss_pf';
  csvVoltageUnit: 'V' | 'mV';
  csvValueUnit: 'uJ' | 'nJ' | 'mJ' | 'nC' | 'uC' | 'pF' | 'nF';
  /** Legacy scalar Eoss (µJ) at Vref when mode === 'scalar'. */
  scalarEossUj: number | null;
}

export interface SharedCossEvaluation {
  valid: boolean;
  mode: SharedCossMode;
  eossCurve: NonlinearEossCurve | null;
  refVoltageV: number;
  eossAtRefUj: number | null;
  isConstantApprox: boolean;
  badgeLabel: string;
  summaryText: string;
  detailTooltip: string;
  error: string | null;
  /** Evaluates ΔEoss = Eoss(vEnd) - Eoss(vStart) in µJ (Phase B ready). */
  evalDeltaEossUj: (vStartV: number, vEndV: number) => number | null;
}

const PRESET_SI_80V_QOSS: CossCurvePoint[] = [
  { vdsV: 0, val: 0 },
  { vdsV: 12, val: 22 },
  { vdsV: 24, val: 36 },
  { vdsV: 48, val: 55 },
  { vdsV: 80, val: 78 },
];

const PRESET_SIC_650V_COSS: CossCurvePoint[] = [
  { vdsV: 0, val: 1650 },
  { vdsV: 50, val: 420 },
  { vdsV: 100, val: 265 },
  { vdsV: 200, val: 170 },
  { vdsV: 400, val: 112 },
  { vdsV: 650, val: 88 },
];

export function parseInlineVoltagePairs(raw: string): CossCurvePoint[] {
  const pts: CossCurvePoint[] = [];
  const tokens = (raw || '')
    .split(/[\n;]+/)
    .flatMap((line) => line.split(','))
    .map((s) => s.trim())
    .filter(Boolean);
  for (const tok of tokens) {
    const parts = tok.split(/[:\s\t]+/).filter(Boolean);
    if (parts.length < 2) continue;
    const vdsV = parseFloat(parts[0]);
    const val = parseFloat(parts[1]);
    if (Number.isFinite(vdsV) && Number.isFinite(val)) {
      pts.push({ vdsV, val });
    }
  }
  pts.sort((a, b) => a.vdsV - b.vdsV);
  return pts;
}

/**
 * Builds a synthetic Eoss(V) curve for a single constant Coss (pF) approximation:
 * Eoss(V) = 0.5 * Coss_pF * V^2 * 1e-6 µJ.
 */
export function buildConstantCossCurve(cossPf: number, maxVoltageV = 1200): NonlinearEossCurve {
  const vMax = Math.max(100, Number.isFinite(maxVoltageV) ? maxVoltageV : 1200);
  const grid = [0, 0.05, 0.1, 0.2, 0.35, 0.5, 0.7, 0.85, 1.0];
  const points: CossCurvePoint[] = grid.map((f) => {
    const v = f * vMax;
    return { vdsV: v, val: 0.5 * cossPf * v * v * 1e-6 };
  });
  return {
    kind: 'eoss_uj',
    points,
    label: `常电容近似 (Coss=${cossPf.toFixed(0)} pF)`,
    provenance: 'assumed',
    sourceNote: '由单个常电容 Coss 按 Eoss=½·Coss·V² 计算（未含 Coss(V) 非线性特性）',
  };
}

export function evaluateSharedCossState(
  state: SharedCossState,
  refVoltageV: number
): SharedCossEvaluation {
  const vRef = Number.isFinite(refVoltageV) && refVoltageV > 0 ? refVoltageV : 48;
  const nullEval = (
    error: string | null,
    badgeLabel = '未配置',
    summaryText = '未配置 Coss(V) / Eoss'
  ): SharedCossEvaluation => ({
    valid: false,
    mode: state.mode,
    eossCurve: null,
    refVoltageV: vRef,
    eossAtRefUj: null,
    isConstantApprox: false,
    badgeLabel,
    summaryText,
    detailTooltip: error || summaryText,
    error,
    evalDeltaEossUj: () => null,
  });

  try {
    let curve: NonlinearEossCurve | null = null;
    let isConstantApprox = false;
    let badgeLabel = '器件配置';

    if (state.mode === 'const_coss') {
      const cPf = state.constCossPf;
      if (cPf === null || !Number.isFinite(cPf) || cPf <= 0) {
        return nullEval(null, '未配置', '输入单个 Coss (pF) 或切换至 Coss(V) 曲线');
      }
      isConstantApprox = true;
      badgeLabel = '常电容近似';
      curve = buildConstantCossCurve(cPf, Math.max(vRef * 2.5, 200));
    } else if (state.mode === 'custom_coss') {
      const pts = parseInlineVoltagePairs(state.inlinePairsText);
      if (pts.length < 2) {
        return nullEval('请至少输入 2 组 V:Coss(pF) 数据点（需包含 0V 起点）', '待补全', 'Coss(V) 至少需 2 点');
      }
      curve = integrateCossToEossCurve(pts, 'Coss(V) 积分 Eoss(V)');
      curve.provenance = 'user_import';
      validateNonlinearEossCurve(curve);
      badgeLabel = 'Coss(V) 积分';
    } else if (state.mode === 'custom_qoss') {
      const pts = parseInlineVoltagePairs(state.inlinePairsText);
      if (pts.length < 2) {
        return nullEval('请至少输入 2 组 V:Qoss(nC) 数据点（需包含 0V 起点）', '待补全', 'Qoss(V) 至少需 2 点');
      }
      curve = integrateQossToEossCurve(pts, 'Qoss(V) 积分 Eoss(V)');
      curve.provenance = 'user_import';
      validateNonlinearEossCurve(curve);
      badgeLabel = 'Qoss(V) 积分';
    } else if (state.mode === 'custom_eoss') {
      const pts = parseInlineVoltagePairs(state.inlinePairsText);
      if (pts.length < 2) {
        return nullEval('请至少输入 2 组 V:Eoss(µJ) 数据点（需包含 0V 起点）', '待补全', 'Eoss(V) 至少需 2 点');
      }
      curve = { kind: 'eoss_uj', points: pts, label: '自定义 Eoss(V) 曲线', provenance: 'user_import' };
      validateNonlinearEossCurve(curve);
      badgeLabel = 'Eoss(V) 曲线';
    } else if (state.mode === 'preset_si_80v') {
      curve = integrateQossToEossCurve(PRESET_SI_80V_QOSS, '预设 Si 80V Qoss(V)');
      curve.provenance = 'preset';
      badgeLabel = '预设曲线';
    } else if (state.mode === 'preset_sic_650v') {
      curve = integrateCossToEossCurve(PRESET_SIC_650V_COSS, '预设 SiC 650V Coss(V)');
      curve.provenance = 'preset';
      badgeLabel = '预设曲线';
    } else if (state.mode === 'custom_json') {
      if (!state.jsonText.trim()) {
        return nullEval(null, '待导入', '粘贴或导入 Coss/Qoss/Eoss JSON 曲线');
      }
      curve = parseEossCurveImportJson(state.jsonText);
      validateNonlinearEossCurve(curve);
      badgeLabel = 'JSON 曲线';
    } else if (state.mode === 'custom_csv') {
      if (!state.csvText.trim()) {
        return nullEval(null, '待导入', '粘贴或导入 Vds,Coss CSV 曲线');
      }
      curve = parseEossCurveCsv(
        state.csvText,
        state.csvKind,
        state.csvVoltageUnit,
        state.csvValueUnit
      );
      validateNonlinearEossCurve(curve);
      badgeLabel = state.csvKind === 'coss_pf' ? 'Coss(V) CSV' : state.csvKind === 'qoss_nc' ? 'Qoss(V) CSV' : 'Eoss(V) CSV';
    } else {
      // scalar Eoss
      const eScalar = state.scalarEossUj;
      if (eScalar === null || !Number.isFinite(eScalar) || eScalar <= 0) {
        return nullEval(null, '未配置', '可输入单值 Coss (pF) 或导入 Coss(V) 曲线');
      }
      const summaryText = `标量 Eoss(${vRef.toFixed(1)}V) = ${eScalar.toFixed(3)} µJ`;
      return {
        valid: true,
        mode: 'scalar',
        eossCurve: null,
        refVoltageV: vRef,
        eossAtRefUj: eScalar,
        isConstantApprox: false,
        badgeLabel: '标量近似',
        summaryText,
        detailTooltip: `${summaryText}（按 Eoss·(V/Vref)² 缩放；建议导入真实 Coss(V) 曲线）。`,
        error: null,
        evalDeltaEossUj: (v0, v1) => {
          const e0 = eScalar * Math.pow(Math.max(0, v0) / vRef, 2);
          const e1 = eScalar * Math.pow(Math.max(0, v1) / vRef, 2);
          return e1 - e0;
        },
      };
    }

    if (!curve) return nullEval(null);

    const evalAtRef = evaluateNonlinearEossUj(curve, vRef, { allowOutOfDomainClamp: true });
    const eRefUj = evalAtRef.eossUj;
    const clampedNote = evalAtRef.outOfRange ? '（超出曲线上限已截断）' : '';
    const summaryText = isConstantApprox
      ? `常电容近似 (Coss=${(state.constCossPf ?? 0).toFixed(0)} pF) → Eoss(${vRef.toFixed(1)}V) = ${eRefUj.toFixed(3)} µJ`
      : `${badgeLabel} → Eoss(${vRef.toFixed(1)}V) = ${eRefUj.toFixed(3)} µJ${clampedNote}`;

    const detailTooltip = isConstantApprox
      ? `使用单一常电容 Coss=${(state.constCossPf ?? 0).toFixed(1)} pF 按 Eoss=½·Coss·V² 近似估算，未反映真实 Coss(V) 非线性特性；当前在 Vref=${vRef.toFixed(1)} V 下 Eoss=${eRefUj.toFixed(3)} µJ。`
      : `由 ${curve.label || badgeLabel}（${curve.points.length} 点单调 PCHIP 积分）自动生成 Eoss(V)；当前参考电压 Vref=${vRef.toFixed(1)} V 下 Eoss=${eRefUj.toFixed(3)} µJ${clampedNote}。`;

    const capturedCurve = curve;
    return {
      valid: true,
      mode: state.mode,
      eossCurve: capturedCurve,
      refVoltageV: vRef,
      eossAtRefUj: eRefUj,
      isConstantApprox,
      badgeLabel,
      summaryText,
      detailTooltip,
      error: null,
      evalDeltaEossUj: (v0, v1) => {
        const r0 = evaluateNonlinearEossUj(capturedCurve, Math.max(0, v0), { allowOutOfDomainClamp: true });
        const r1 = evaluateNonlinearEossUj(capturedCurve, Math.max(0, v1), { allowOutOfDomainClamp: true });
        return r1.eossUj - r0.eossUj;
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return nullEval(msg, '曲线错误', `Coss/Eoss 曲线解析失败：${msg}`);
  }
}
