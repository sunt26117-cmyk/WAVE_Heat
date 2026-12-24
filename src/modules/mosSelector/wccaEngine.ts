import {
  currentEdge,
  curveValue,
  diagnoseCurrentEdgeFallback,
  moments,
  readCurves,
  resolveMillerEdge,
  shapeAtBus,
  thresholdAt,
  type CurrentEdgeResult,
  type MillerEdgeResult,
} from './physics/switchingCurves';
import { computeDutySample } from '../../shared/modulation';
import { solveRl, dutyForCurrent, integrateRlWindow, usesRl, type RlCycle, type RlInput } from './physics/steadyRl';
import { gateRamp } from './physics/gateRamp';
import {
  resolveHalfBridgeTiming,
  describeHalfBridgeTiming,
  type HalfBridgeTimingResult,
} from './physics/halfBridgeTiming';
import {
  formatSignedRating,
  isPmosDevice,
  normalizeMagnitudeTriplet,
  resolveEffectiveVgsBounds,
} from './polarity';
import {
  hasAsymmetricBridgeGateDrive,
  isBridgeTopology,
  resolveSideGateDrive,
} from './presets';
import type {
  AutomotiveDeratingCheck,
  BridgeSide,
  CalculationStep,
  ChannelResult,
  DualTempSweepResult,
  EvalChannel,
  EvaluationResult,
  GateDriveResult,
  MosfetDevice,
  OperatingConfig,
  ParallelGateDriveMode,
  RdsOnPoint,
  RdsTempPoint,
  ResolvedMosParams,
  ResolvedTriplet,
  ShootThroughResult,
  SweepSeries,
  SweepSeriesPoint,
  ThreePhaseInverterSummary,
  ThreePhaseModulationMetrics,
  TripletValue,
  VerdictStatus,
} from './types';

const SVPWM_CYCLE_STEPS = 144;
const PWM_TIMING_WARN_RATIO = 0.35;

export function resolveParallelGateShareFactor(cfg: OperatingConfig): {
  mode: ParallelGateDriveMode;
  factor: number;
} {
  const nPar = Math.max(1, Math.round(cfg.parallelCount || 1));
  const mode: ParallelGateDriveMode =
    cfg.parallelGateDriveMode === 'PER_MOS_INDEPENDENT' ? 'PER_MOS_INDEPENDENT' : 'SHARED_DRIVER';
  return {
    mode,
    factor: mode === 'SHARED_DRIVER' ? nPar : 1,
  };
}

export function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function f(v: number, digits = 3): string {
  if (!Number.isFinite(v)) return 'N/A';
  return v.toFixed(digits);
}

export function resolveTriplet(
  obj: TripletValue | undefined | null,
  maxFallback: number,
  minFallback: number,
  defaultTyp: number | null = null,
): ResolvedTriplet {
  const rawMin = obj && isNum(obj.min) ? obj.min : null;
  const rawTyp = obj && isNum(obj.typ) ? obj.typ : null;
  const rawMax = obj && isNum(obj.max) ? obj.max : null;

  const typ =
    rawTyp !== null
      ? rawTyp
      : rawMax !== null
        ? rawMax / maxFallback
        : rawMin !== null
          ? rawMin / Math.max(0.1, minFallback)
          : defaultTyp;
  const max =
    rawMax !== null ? rawMax : typ !== null ? typ * maxFallback : null;
  const min =
    rawMin !== null ? rawMin : typ !== null ? typ * minFallback : null;

  return {
    min,
    typ,
    max,
    srcMin: rawMin !== null ? 'orig' : min !== null ? 'derived' : 'missing',
    srcTyp: rawTyp !== null ? 'orig' : typ !== null ? 'derived' : 'missing',
    srcMax: rawMax !== null ? 'orig' : max !== null ? 'derived' : 'missing',
  };
}

export function resolveMosParams(
  mos: MosfetDevice,
  cfg: OperatingConfig,
): ResolvedMosParams {
  const s = mos.static_params || { rds_on_table: [] };
  const d = mos.dynamic_params || {};
  const b = mos.body_diode || {};
  const pmos = isPmosDevice(mos);
  const fMax = Math.max(1, cfg.maxFallback);
  const fMin = Math.min(1, Math.max(0.1, cfg.minFallback));

  const vthNorm = normalizeMagnitudeTriplet(s.vgs_th_V);
  const vplNorm = normalizeMagnitudeTriplet(s.vgs_plateau_V);
  const vsdNorm = normalizeMagnitudeTriplet(b.vsd_V);

  const rawVthTc = isNum(s.vgs_th_temp_coeff_mV_C) ? s.vgs_th_temp_coeff_mV_C : null;
  const vthTc = rawVthTc !== null ? (pmos && rawVthTc > 0 ? -rawVthTc : rawVthTc) : -4.5;
  const rawVsdTc = isNum(b.vsd_temp_coeff_mV_C) ? b.vsd_temp_coeff_mV_C : null;
  const vsdTc = rawVsdTc !== null ? (pmos && rawVsdTc > 0 ? -rawVsdTc : rawVsdTc) : -1.8;

  const testCondDyn = {
    vds_V:
      d.test_cond && isNum(d.test_cond.vds_V) && Math.abs(d.test_cond.vds_V) > 0
        ? Math.abs(d.test_cond.vds_V)
        : 20,
    id_A:
      d.test_cond && isNum(d.test_cond.id_A) && Math.abs(d.test_cond.id_A) > 0
        ? Math.abs(d.test_cond.id_A)
        : 50,
    vgs_V:
      d.test_cond && isNum(d.test_cond.vgs_V) && Math.abs(d.test_cond.vgs_V) > 0
        ? Math.abs(d.test_cond.vgs_V)
        : 10,
  };

  const vth = resolveTriplet(vthNorm, 1.25, 0.75, 2.0);
  const vplRawTyp = isNum(vplNorm.typ) ? vplNorm.typ : null;
  const curves = readCurves(d.switching_curves, { partNumber: mos.meta?.part_number });
  const refVth25 = thresholdAt(curves?.vth_vs_tj, 'typ', 25, vth.typ ?? 0, vthTc).value;
  const refGateSet = shapeAtBus(
    curves?.gate_charge_sets,
    testCondDyn.vds_V,
    testCondDyn.id_A,
    25,
    refVth25,
  );
  const reference = curves?.transfer?.find((row) => row.tj_C === 25)?.points;
  const referencePlateau = curveValue(reference, testCondDyn.id_A);
  const vplFallbackTyp =
    refGateSet?.plateau ?? referencePlateau ?? (vth.typ !== null ? vth.typ + 1.2 : 3.2);
  const vpl = resolveTriplet(vplNorm, 1.2, 0.85, vplFallbackTyp);
  if (vplRawTyp === null) vpl.srcTyp = 'derived';

  const rgInt = resolveTriplet(normalizeMagnitudeTriplet(s.rg_int_Ohm), fMax, fMin, 1.5);
  const qg = resolveTriplet(normalizeMagnitudeTriplet(d.qg_total_nC), fMax, fMin, null);
  const qgs = resolveTriplet(
    normalizeMagnitudeTriplet(d.qgs_nC),
    fMax,
    fMin,
    qg.typ !== null ? qg.typ * 0.25 : null,
  );

  // Qgs2 兜底推算优先级：既有原始 Qgs2 > gate_charge_sets 参考电荷差 > pre_miller_nC 电荷差 > Qgs*(Vpl-Vth)/Vpl
  let qgs2DerivedTyp: number | null = null;
  let qgs2DerivedDesc = '参数缺失（按 0 nC 处理）';
  if (qgs.typ !== null) {
    if (vpl.typ !== null && vth.typ !== null && vpl.typ > vth.typ) {
      qgs2DerivedTyp = (qgs.typ * (vpl.typ - vth.typ)) / vpl.typ;
      qgs2DerivedDesc = `Qgs2_typ 由 Qgs·(Vpl−Vth)/Vpl 推得 ${f(qgs2DerivedTyp, 2)} nC`;
    } else {
      qgs2DerivedTyp = qgs.typ * 0.45;
      qgs2DerivedDesc = `Qgs2_typ 由 0.45·Qgs 推得 ${f(qgs2DerivedTyp, 2)} nC`;
    }
  }
  const thresholdQ = curveValue(curves?.pre_miller_nC, refVth25);
  const plateauQ = curveValue(curves?.pre_miller_nC, vpl.typ ?? 0);
  if (thresholdQ != null && plateauQ != null && plateauQ > thresholdQ) {
    qgs2DerivedTyp = plateauQ - thresholdQ;
    qgs2DerivedDesc = `Qgs2_typ 由 ${f(plateauQ, 2)}−${f(thresholdQ, 2)} 推得 ${f(qgs2DerivedTyp, 2)} nC（pre_miller_nC）`;
  }
  if (refGateSet && refGateSet.chargeNc > 0) {
    qgs2DerivedTyp = refGateSet.chargeNc;
    qgs2DerivedDesc = `Qgs2_typ 由 gate_charge_sets(25°C/${testCondDyn.id_A}A/${testCondDyn.vds_V}V) 参考电荷差推得 ${f(qgs2DerivedTyp, 2)} nC`;
  }
  const rawQgs2Norm = normalizeMagnitudeTriplet(d.qgs2_nC);
  const qgs2 = resolveTriplet(rawQgs2Norm, fMax, fMin, qgs2DerivedTyp);
  const qgs2SourceDesc = isNum(rawQgs2Norm.typ)
    ? `器件参数 Qgs2 原始值（typ=${f(rawQgs2Norm.typ, 2)} nC）`
    : isNum(rawQgs2Norm.max) || isNum(rawQgs2Norm.min)
      ? `器件参数 Qgs2 原始边界推算（typ=${f(qgs2.typ ?? 0, 2)} nC）`
      : qgs2DerivedDesc;

  const qgd = resolveTriplet(normalizeMagnitudeTriplet(d.qgd_nC), fMax, fMin, null);
  // Qoss / Qrr 保持 null 兜底，严格区分“参数缺失未计入”与“已知为 0”
  const qoss = resolveTriplet(normalizeMagnitudeTriplet(d.qoss_nC), fMax, fMin, null);
  const ciss = resolveTriplet(normalizeMagnitudeTriplet(d.ciss_pF), fMax, fMin, null);
  const coss = resolveTriplet(normalizeMagnitudeTriplet(d.coss_pF), fMax, fMin, null);
  const crss = resolveTriplet(normalizeMagnitudeTriplet(d.crss_pF), fMax, fMin, null);
  const tdOn = resolveTriplet(normalizeMagnitudeTriplet(d.td_on_ns), fMax, 0.5, 10);
  const tdOff = resolveTriplet(normalizeMagnitudeTriplet(d.td_off_ns), fMax, fMin, 30);

  const vsd = resolveTriplet(vsdNorm, 1.25, 0.8, 0.9);
  const qrr = resolveTriplet(normalizeMagnitudeTriplet(b.qrr_nC), fMax, fMin, null);
  const trr = resolveTriplet(normalizeMagnitudeTriplet(b.trr_ns), fMax, fMin, null);

  const missingCritical: string[] = [];
  if (!Array.isArray(s.rds_on_table) || s.rds_on_table.length === 0) {
    missingCritical.push('static_params.rds_on_table');
  }
  // PMOS 仅支持 100% 直通/防反接评估，不要求填写 Qg / Qgd 等 PWM 动态开关参数
  if (!pmos) {
    if (qgd.typ === null) missingCritical.push('dynamic_params.qgd_nC');
    if (qg.typ === null) missingCritical.push('dynamic_params.qg_total_nC');
  }

  return {
    curves,
    qgs2SourceDesc,
    vth,
    vpl,
    rgInt,
    qg,
    qgs,
    qgs2,
    qgd,
    qoss,
    ciss,
    coss,
    crss,
    tdOn,
    tdOff,
    vsd,
    qrr,
    trr,
    vthTc,
    vsdTc,
    vthTcSrc: rawVthTc !== null ? 'orig' : 'derived',
    vsdTcSrc: rawVsdTc !== null ? 'orig' : 'derived',
    hasTempCurve: Array.isArray(s.rds_temp_curve) && s.rds_temp_curve.length >= 2,
    testCondDyn,
    testCondDiode: {
      if_A:
        b.test_cond && isNum(b.test_cond.if_A) && Math.abs(b.test_cond.if_A) > 0
          ? Math.abs(b.test_cond.if_A)
          : 50,
    },
    missingCritical,
  };
}

export function interpTempFactor(
  curve: RdsTempPoint[] | undefined,
  tj: number,
): { k: number; derived: boolean; methodDesc: string } {
  if (!Array.isArray(curve) || curve.length < 2) {
    const k = Math.pow(1.0045, tj - 25);
    return {
      k,
      derived: true,
      methodDesc: `经验兜底公式 1.0045^(${f(tj, 1)} - 25) = ${f(k, 4)}`,
    };
  }
  const pts = curve
    .filter((p) => isNum(p.tj_C) && isNum(p.k_norm))
    .sort((a, b) => a.tj_C - b.tj_C);
  if (pts.length < 2) {
    const k = Math.pow(1.0045, tj - 25);
    return {
      k,
      derived: true,
      methodDesc: `经验兜底公式 1.0045^(${f(tj, 1)} - 25) = ${f(k, 4)}`,
    };
  }
  if (tj <= pts[0].tj_C) {
    const dt = pts[1].tj_C - pts[0].tj_C;
    const s = dt > 1e-6 ? (pts[1].k_norm - pts[0].k_norm) / dt : 0;
    const k = Math.max(0.5, pts[0].k_norm + s * (tj - pts[0].tj_C));
    return {
      k,
      derived: false,
      methodDesc: `曲线低温外推 (${pts[0].tj_C}°C:${pts[0].k_norm}, 斜率 ${f(s, 4)}/°C) @ ${f(tj, 1)}°C = ${f(k, 4)}`,
    };
  }
  if (tj >= pts[pts.length - 1].tj_C) {
    const n = pts.length;
    const dt = pts[n - 1].tj_C - pts[n - 2].tj_C;
    const s = dt > 1e-6 ? (pts[n - 1].k_norm - pts[n - 2].k_norm) / dt : 0;
    const k = pts[n - 1].k_norm + s * (tj - pts[n - 1].tj_C);
    return {
      k,
      derived: false,
      methodDesc: `曲线高温外推 (${pts[n - 1].tj_C}°C:${pts[n - 1].k_norm}) @ ${f(tj, 1)}°C = ${f(k, 4)}`,
    };
  }
  for (let i = 0; i < pts.length - 1; i++) {
    if (tj >= pts[i].tj_C && tj <= pts[i + 1].tj_C) {
      const dt = pts[i + 1].tj_C - pts[i].tj_C;
      const t = dt > 1e-6 ? (tj - pts[i].tj_C) / dt : 0;
      const k = pts[i].k_norm + t * (pts[i + 1].k_norm - pts[i].k_norm);
      return {
        k,
        derived: false,
        methodDesc: `曲线插值 [${pts[i].tj_C}°C:${pts[i].k_norm}, ${pts[i + 1].tj_C}°C:${pts[i + 1].k_norm}] @ ${f(tj, 1)}°C = ${f(k, 4)}`,
      };
    }
  }
  return { k: 1.0, derived: false, methodDesc: '1.0000' };
}

/**
 * 对每条 Rds(on) 记录先按 k(Tj) / k(T_test) 修正到目标温度 Tj（并同步归算 25°C 参考值），再按 Vgs 插值。
 * 这样即便同表不同行测试温度不同（如 25°C 与 125°C 混录），也不会重复补温或错配。
 */
export function interpRdsAtTjMOhm(
  rdsTable: RdsOnPoint[] | undefined,
  tempCurve: RdsTempPoint[] | undefined,
  vgs: number,
  tj: number,
  mode: EvalChannel,
  maxFallback = 1.3,
  minFallback = 0.7,
): {
  mOhmAtTj: number;
  mOhmAt25: number;
  kTarget: number;
  kTempDerived: boolean;
  kTempDesc: string;
  warning: string | null;
  hasVgsCoverage: boolean;
  methodDesc: string;
  hasNon25TestRows: boolean;
} {
  const absVgs = Math.abs(vgs);
  const kTargetObj = interpTempFactor(tempCurve, tj);
  const k25Obj = interpTempFactor(tempCurve, 25);

  const rawRows = (rdsTable || [])
    .filter((r) => isNum(r.vgs_V) && (isNum(r.typ_mOhm) || isNum(r.max_mOhm) || isNum(r.min_mOhm)))
    .map((r) => {
      const typBase = isNum(r.typ_mOhm)
        ? r.typ_mOhm
        : isNum(r.max_mOhm)
          ? r.max_mOhm / maxFallback
          : (r.min_mOhm as number) / minFallback;
      const valRaw =
        mode === 'max'
          ? isNum(r.max_mOhm)
            ? r.max_mOhm
            : typBase * maxFallback
          : mode === 'min'
            ? isNum(r.min_mOhm)
              ? r.min_mOhm
              : typBase * minFallback
            : typBase;
      const tTest = isNum(r.tj_test_C) ? r.tj_test_C : 25;
      const kTest = Math.max(0.1, interpTempFactor(tempCurve, tTest).k);
      const valAtTj = valRaw * (kTargetObj.k / kTest);
      const valAt25 = valRaw * (k25Obj.k / kTest);
      return {
        vgs: Math.abs(r.vgs_V),
        tTest,
        valRaw,
        valAtTj,
        valAt25,
      };
    })
    .sort((a, b) => a.vgs - b.vgs);

  // 合并相同 Vgs 档位（如同一 Vgs 录了不同测试温度时，先全部折算到目标温度后取最保守/平均）
  const rows: typeof rawRows = [];
  for (const row of rawRows) {
    const prev = rows[rows.length - 1];
    if (prev && Math.abs(prev.vgs - row.vgs) < 1e-4) {
      if (mode === 'max' ? row.valAtTj > prev.valAtTj : mode === 'min' ? row.valAtTj < prev.valAtTj : false) {
        rows[rows.length - 1] = row;
      } else if (mode === 'typ') {
        rows[rows.length - 1] = {
          ...prev,
          valAtTj: 0.5 * (prev.valAtTj + row.valAtTj),
          valAt25: 0.5 * (prev.valAt25 + row.valAt25),
        };
      }
    } else {
      rows.push(row);
    }
  }

  const hasNon25TestRows = rows.some((r) => Math.abs(r.tTest - 25) > 0.5);

  if (rows.length === 0) {
    return {
      mOhmAtTj: NaN,
      mOhmAt25: NaN,
      kTarget: kTargetObj.k,
      kTempDerived: kTargetObj.derived,
      kTempDesc: kTargetObj.methodDesc,
      warning: '缺少 Rds(on) 数据表',
      hasVgsCoverage: false,
      methodDesc: '缺少 Rds(on) 表',
      hasNon25TestRows: false,
    };
  }

  const rowTag = (r: (typeof rows)[0]) =>
    Math.abs(r.tTest - 25) > 0.5
      ? `${r.vgs}V@${r.tTest}°C(${f(r.valRaw, 2)}→${f(r.valAtTj, 3)}mΩ)`
      : `${r.vgs}V:${f(r.valAtTj, 3)}mΩ`;

  if (rows.length === 1) {
    const uncovered = absVgs < rows[0].vgs - 0.5;
    const warn = uncovered
      ? `当前 |Vgs|=${absVgs.toFixed(2)}V 低于规格书唯一测试点 ${rows[0].vgs}V，缺少可用 Rds(on) 数据，存在低估风险`
      : null;
    return {
      mOhmAtTj: rows[0].valAtTj,
      mOhmAt25: rows[0].valAt25,
      kTarget: kTargetObj.k,
      kTempDerived: kTargetObj.derived,
      kTempDesc: kTargetObj.methodDesc,
      warning: warn,
      hasVgsCoverage: !uncovered,
      methodDesc: `单档位先按 k(${f(tj, 0)}°C)/k(${rows[0].tTest}°C) 补温 [${rowTag(rows[0])}] → ${f(rows[0].valAtTj, 3)} mΩ`,
      hasNon25TestRows,
    };
  }

  if (absVgs >= rows[rows.length - 1].vgs) {
    const last = rows[rows.length - 1];
    return {
      mOhmAtTj: last.valAtTj,
      mOhmAt25: last.valAt25,
      kTarget: kTargetObj.k,
      kTempDerived: kTargetObj.derived,
      kTempDesc: kTargetObj.methodDesc,
      warning: null,
      hasVgsCoverage: true,
      methodDesc: `饱和档位取值 (|Vgs|=${f(absVgs, 2)}V ≥ ${last.vgs}V, ${rowTag(last)}) → ${f(last.valAtTj, 3)} mΩ`,
      hasNon25TestRows,
    };
  }

  if (absVgs < rows[0].vgs - 1e-6) {
    const dv = rows[1].vgs - rows[0].vgs;
    const slopeTj = dv > 0.05 ? (rows[1].valAtTj - rows[0].valAtTj) / dv : 0;
    const slope25 = dv > 0.05 ? (rows[1].valAt25 - rows[0].valAt25) / dv : 0;
    const extrapTj = Math.max(rows[0].valAtTj, rows[0].valAtTj + slopeTj * (absVgs - rows[0].vgs));
    const extrap25 = Math.max(rows[0].valAt25, rows[0].valAt25 + slope25 * (absVgs - rows[0].vgs));
    return {
      mOhmAtTj: extrapTj,
      mOhmAt25: extrap25,
      kTarget: kTargetObj.k,
      kTempDerived: kTargetObj.derived,
      kTempDesc: kTargetObj.methodDesc,
      warning: `|Vgs|=${absVgs.toFixed(2)}V 低于规格书最低表征电压 ${rows[0].vgs}V，已按线性保守外推（实测可能急剧抬升）`,
      hasVgsCoverage: false,
      methodDesc: `低于最低档位线性外推 (${rowTag(rows[0])}) → ${f(extrapTj, 3)} mΩ`,
      hasNon25TestRows,
    };
  }

  for (let i = 0; i < rows.length - 1; i++) {
    if (absVgs >= rows[i].vgs - 1e-6 && absVgs <= rows[i + 1].vgs + 1e-6) {
      const span = rows[i + 1].vgs - rows[i].vgs;
      const t = span > 1e-6 ? Math.min(1, Math.max(0, (absVgs - rows[i].vgs) / span)) : 0;
      const valAtTj = rows[i].valAtTj + t * (rows[i + 1].valAtTj - rows[i].valAtTj);
      const valAt25 = rows[i].valAt25 + t * (rows[i + 1].valAt25 - rows[i].valAt25);
      return {
        mOhmAtTj: valAtTj,
        mOhmAt25: valAt25,
        kTarget: kTargetObj.k,
        kTempDerived: kTargetObj.derived,
        kTempDesc: kTargetObj.methodDesc,
        warning: null,
        hasVgsCoverage: true,
        methodDesc: `先补温后插值 [${rowTag(rows[i])}, ${rowTag(rows[i + 1])}] @ ${f(absVgs, 2)}V → ${f(valAtTj, 3)} mΩ`,
        hasNon25TestRows,
      };
    }
  }

  return {
    mOhmAtTj: rows[0].valAtTj,
    mOhmAt25: rows[0].valAt25,
    kTarget: kTargetObj.k,
    kTempDerived: kTargetObj.derived,
    kTempDesc: kTargetObj.methodDesc,
    warning: null,
    hasVgsCoverage: true,
    methodDesc: `${f(rows[0].valAtTj, 3)} mΩ`,
    hasNon25TestRows,
  };
}

/** 兼容入口：按 25°C 目标温度插值 Rds(on) */
export function interpRds25mOhm(
  rdsTable: RdsOnPoint[] | undefined,
  vgs: number,
  mode: EvalChannel,
  maxFallback = 1.3,
  minFallback = 0.7,
): { mOhm: number; warning: string | null; methodDesc: string } {
  const res = interpRdsAtTjMOhm(rdsTable, undefined, vgs, 25, mode, maxFallback, minFallback);
  return {
    mOhm: res.mOhmAt25,
    warning: res.warning,
    methodDesc: res.methodDesc,
  };
}

/**
 * 计算栅极等效驱动电流：
 * - 'typ': 全部取典型值
 * - 'maxLoss': Vgs_min、Rg_max、Idrive_min。Vpl_max 校核驱动裕量，CC 放电按低平台校核。
 * - 'fastTurnOn' / 'minLoss': 最快开通/最低损耗（高 Vgs_max、低 Vpl_min、低 Rg_min、高 Idrive_max）
 * 当 Vgs_eff 无法越过米勒平台 (Vgs - Vpl <= 0.1V) 时，不再人为保留 0.1V 压差，而是令 iOnEff = 0。
 */
export function calcGateCurrents(
  p: ResolvedMosParams,
  cfg: OperatingConfig,
  mode: 'typ' | 'maxLoss' | 'fastTurnOn' | 'minLoss',
  sideOverride?: BridgeSide,
  tj?: number,
): GateDriveResult {
  const isSlow = mode === 'maxLoss';
  const isFast = mode === 'fastTurnOn' || mode === 'minLoss';
  const side: BridgeSide =
    sideOverride ?? (isBridgeTopology(cfg.topology) ? cfg.bridgeSide : 'HIGH_SIDE');
  const sideDrive = resolveSideGateDrive(cfg, side);
  const sideTag =
    isBridgeTopology(cfg.topology) && hasAsymmetricBridgeGateDrive(cfg)
      ? side === 'LOW_SIDE'
        ? '[下管 LS] '
        : '[上管 HS] '
      : '';

  const vgsBounds = resolveEffectiveVgsBounds(cfg);
  const vgsEff = isSlow ? vgsBounds.min : isFast ? vgsBounds.max : vgsBounds.typ;
  const vgsSourceNote = isSlow ? vgsBounds.minNote : isFast ? vgsBounds.maxNote : vgsBounds.typNote;
  const vgsClampedByZener = isSlow
    ? vgsBounds.minClamped
    : isFast
      ? vgsBounds.maxClamped
      : vgsBounds.typClamped;
  const cc = cfg.driveMode === 'CC';
  const rgIntEff = (isSlow ? p.rgInt.max : isFast ? p.rgInt.min : p.rgInt.typ) ?? 1.5;
  const vplCheck = (isSlow ? p.vpl.max : isFast ? p.vpl.min : p.vpl.typ) ?? 3.0;
  const margin = vgsEff - vplCheck;
  const vgsTooLow = margin <= 0.1;
  const vgsLowOverdrive = !vgsTooLow && margin < 1.2;
  // With VCP, turn-on current no longer falls as plateau voltage increases.
  // A lower plateau and threshold give the slowest resistive discharge.
  const useSinkCorner = cc && cfg.topology !== 'STATIC_SWITCH' && !vgsTooLow;
  let gateCorner: EvalChannel = isSlow ? 'max' : isFast ? 'min' : 'typ';
  if (useSinkCorner && isSlow) gateCorner = 'min';
  if (useSinkCorner && mode === 'minLoss' && (p.vpl.max ?? 0) < vgsEff - 0.1) gateCorner = 'max';

  const baseVth = p.vth[gateCorner] ?? 2;
  let vthEff = baseVth;
  let vthFromCurve = false;
  let vthSourceDesc = `25°C标称(${gateCorner}列)`;
  if (p.curves?.vth_vs_tj?.length && tj !== undefined) {
    const vthRes = thresholdAt(p.curves.vth_vs_tj, gateCorner, tj, baseVth, p.vthTc);
    if (vthRes.source === 'Vth-Tj') {
      vthEff = vthRes.value;
      vthFromCurve = true;
      vthSourceDesc = `Vth-Tj(${gateCorner}列)@${f(tj, 1)}°C`;
    } else {
      vthSourceDesc = `25°C标称(${gateCorner}列)（${vthRes.fallbackReason ?? 'Vth-Tj 未命中'}）`;
    }
  }

  const vplEff = p.vpl[gateCorner] ?? 3;
  const dvOn = vgsEff - vplEff;
  const resistive = cfg.topology === 'SINGLE_SWITCH' && cfg.singleSwitchLoadType === 'RESISTIVE';
  const preEnd = resistive ? vplEff : vthEff;
  let rTotOn: number;
  let rTotOff: number;
  let source = Infinity;
  let sink = Infinity;
  let usedParamsDesc: string;
  const vgsOriginTag = vgsBounds.mode === 'VBUS_CLAMP' ? ` [${vgsSourceNote}]` : '';
  const { mode: parGateMode, factor: gateShareFactor } = resolveParallelGateShareFactor(cfg);
  const shareNote = gateShareFactor > 1 ? `（${gateShareFactor}并共用驱动）` : '';
  const vthTag = vthFromCurve ? `[${vthSourceDesc}]` : '';
  if (cc) {
    const rgExt = isSlow ? sideDrive.rgExtCC.max : isFast ? sideDrive.rgExtCC.min : sideDrive.rgExtCC.typ;
    // Active current sink uses the gate path. R_pd is the separate off-state pull-down.
    rTotOff = rTotOn = Math.max(0, rgIntEff + rgExt);
    const currentCorner = isSlow ? 'min' : isFast ? 'max' : 'typ';
    const sourceTotal = Math.max(0, sideDrive.iSourceMa[currentCorner]) / 1000;
    const sinkTotal = Math.max(0, sideDrive.iSinkMa[currentCorner]) / 1000;
    source = sourceTotal / gateShareFactor;
    sink = sinkTotal / gateShareFactor;
    const splitDesc =
      gateShareFactor > 1
        ? `总 Isource/Isink=${f(sourceTotal * 1000, 2)}/${f(sinkTotal * 1000, 2)} mA ÷ ${gateShareFactor} → 单管 ${f(source * 1000, 2)}/${f(sink * 1000, 2)} mA`
        : `Isource=${f(source * 1000, 2)} mA, Isink=${f(sink * 1000, 2)} mA`;
    usedParamsDesc = `${sideTag}CC${shareNote} · Vgs=${f(vgsEff, 2)} V${vgsOriginTag}, Vth=${f(vthEff, 3)} V${vthTag}, Vpl=${f(vplEff, 2)} V, ${splitDesc}, Rg=${f(rTotOff, 3)} Ω, 放电转折电压=${f(sink * rTotOff, 3)} V，保持恒流至目标 Vgs 所需 VCP−Vs 至少 ${f(vgsEff + source * rTotOn, 2)} V（未计驱动器压降）`;
  } else {
    const rgOnVal = isSlow ? sideDrive.rgOn.max : isFast ? sideDrive.rgOn.min : sideDrive.rgOn.typ;
    const rgOffVal = isSlow ? sideDrive.rgOff.max : isFast ? sideDrive.rgOff.min : sideDrive.rgOff.typ;
    const rDrvOnVal = isSlow ? sideDrive.rDrvOn.max : isFast ? sideDrive.rDrvOn.min : sideDrive.rDrvOn.typ;
    const rDrvOffVal = isSlow ? sideDrive.rDrvOff.max : isFast ? sideDrive.rDrvOff.min : sideDrive.rDrvOff.typ;

    rTotOn = Math.max(0.1, rgIntEff + rgOnVal + rDrvOnVal * gateShareFactor);
    rTotOff = Math.max(0.1, rgIntEff + rgOffVal + rDrvOffVal * gateShareFactor);
    const rDrvOnExpr = gateShareFactor > 1 ? `${gateShareFactor}×${f(rDrvOnVal, 2)}` : f(rDrvOnVal, 2);
    const rDrvOffExpr = gateShareFactor > 1 ? `${gateShareFactor}×${f(rDrvOffVal, 2)}` : f(rDrvOffVal, 2);
    usedParamsDesc = `${sideTag}VR模式${shareNote}: |Vgs|=${f(vgsEff, 2)}V${vgsOriginTag}, |Vth|=${f(vthEff, 3)}V${vthTag}, |Vpl|=${f(vplEff, 2)}V, Rtot_on=${f(rgIntEff, 2)}+${f(rgOnVal, 2)}+${rDrvOnExpr}=${f(rTotOn, 2)}Ω, Rtot_off=${f(rgIntEff, 2)}+${f(rgOffVal, 2)}+${rDrvOffExpr}=${f(rTotOff, 2)}Ω`;
  }

  const rise = gateRamp(vgsEff - vthEff, dvOn, rTotOn, source, cc);
  const fall = gateRamp(vplEff, vthEff, rTotOff, sink);
  const pre = gateRamp(vgsEff, vgsEff - preEnd, rTotOn, source, cc);
  const over = gateRamp(vgsEff, vplEff, rTotOff, sink);
  return {
    vgsEff, vthEff, vplEff, vplCheck, rgIntEff,
    vthCornerUsed: gateCorner,
    vthFromCurve,
    vthSourceDesc,
    iOnEff: vgsTooLow ? 0 : cc ? source : dvOn / rTotOn,
    iOffEff: Math.min(sink, Math.max(0, vplEff) / rTotOff),
    iOnRiEff: vgsTooLow ? 0 : rise.amps,
    iOffFiEff: fall.amps,
    riseWeight: rise.meanProgress,
    fallWeight: 1 - fall.meanProgress,
    iOnDelayEff: vgsTooLow ? 0 : pre.amps,
    iOffDelayEff: over.amps,
    sinkLimitA: cc ? sink : undefined,
    zeroDriveCurrent: source <= 0 || sink <= 0,
    clampedOn: false,
    clampedOff: cc && sink > vplEff / rTotOff,
    rTotOn,
    rTotOff,
    vgsTooLow,
    vgsLowOverdrive,
    vgsDriveModeUsed: vgsBounds.mode,
    vgsSourceNote,
    vgsClampedByZener,
    parallelGateDriveMode: parGateMode,
    gateShareFactor,
    usedParamsDesc,
  };
}

interface UnifiedTiming {
  hasPwmEdges: boolean;
  periodNs: number;
  dutyEff: number;
  deadDuty: number;
  deadTimeTotalNs: number;
  onWindowNs: number;
  offWindowNs: number;
  oppOnWindowNs: number;
  pulseSwallowed: 'NONE' | 'HS' | 'LS' | 'BOTH';
  periodDeadExceeded: boolean;
  bridgeTiming?: HalfBridgeTimingResult;
  /** 拓扑导通与换流权重 */
  iRms: number;
  iSwAvg: number;
  iDeadAvg: number;
  kComm: number;
  kDead: number;
  kRr: number;
  kOss: number;
  topoFormula: string;
  topoSubst: string;
  commutation?: { conductionNs: number; diodeNs: number; dropV: number };
  rlLowCommutation?: { diodeNs: number; diodeAvgA: number; condRmsA: number };
  /** 三相调制完整电周期采样与统计（仅 THREE_PHASE_SVPWM 有效） */
  gateSwitchFraction?: number;
  threePhaseModulation?: ThreePhaseModulationMetrics;
  threePhaseHardCurrentsA?: number[];
  threePhaseMaxHardCurrentA?: number;
}

/**
 * 统一拓扑时序与换流权重解析：
 * - HALF_BRIDGE_SYNC 中输入 D 明确定义为「PWM 指令占空比」（对称死区前沿插入前），
 *   通过公共函数 resolveHalfBridgeTiming 对超限死区自动限幅（Td_eff = min(Td_set, D·T, (1-D)·T)），
 *   单侧脉宽归零时另一侧继续正常 PWM 开关，且恒满足 D_hs + D_ls + D_dead = 100%。
 */
function resolveTopologyTiming(
  cfg: OperatingConfig,
  iPerMosLoad: number,
  iloadInput: number,
  nPar: number,
  imbalance: number,
  fswHz: number,
  dutyCmd: number,
  tdeadNs: number,
  isSingleResistive: boolean,
): UnifiedTiming {
  const dutyPct = dutyCmd * 100;
  const periodNs = fswHz > 0 ? 1e9 / fswHz : Infinity;

  if (cfg.topology === 'STATIC_SWITCH') {
    return {
      hasPwmEdges: false,
      periodNs: Infinity,
      dutyEff: 1,
      deadDuty: 0,
      deadTimeTotalNs: 0,
      onWindowNs: Infinity,
      offWindowNs: Infinity,
      oppOnWindowNs: Infinity,
      pulseSwallowed: 'NONE',
      periodDeadExceeded: false,
      iRms: iPerMosLoad,
      iSwAvg: 0,
      iDeadAvg: 0,
      kComm: 0,
      kDead: 0,
      kRr: 0,
      kOss: 0,
      topoFormula: 'I_mos = (I_load / N_par) × k_imb; I_rms = I_mos; f_sw = 0 (100% 常通)',
      topoSubst: `I_mos = (${f(iloadInput, 2)} / ${nPar}) × ${f(imbalance, 2)} = ${f(iPerMosLoad, 3)} A; I_rms = ${f(iPerMosLoad, 3)} A`,
    };
  }

  if (cfg.topology === 'SINGLE_SWITCH') {
    const isZero = dutyCmd <= 1e-6;
    const isFull = dutyCmd >= 1 - 1e-6;
    const hasPwmEdges = fswHz > 0 && !isZero && !isFull;
    const dutyEff = isZero ? 0 : isFull ? 1 : dutyCmd;
    const iRms = iPerMosLoad * Math.sqrt(dutyEff);
    const iSwAvg = hasPwmEdges ? iPerMosLoad : 0;
    const onWindowNs = hasPwmEdges ? dutyEff * periodNs : Infinity;
    const offWindowNs = hasPwmEdges ? (1 - dutyEff) * periodNs : Infinity;
    return {
      hasPwmEdges,
      periodNs,
      dutyEff,
      deadDuty: 0,
      deadTimeTotalNs: 0,
      onWindowNs,
      offWindowNs,
      oppOnWindowNs: Infinity,
      pulseSwallowed: 'NONE',
      periodDeadExceeded: false,
      iRms,
      iSwAvg,
      iDeadAvg: 0,
      kComm: hasPwmEdges ? 1 : 0,
      kDead: 0,
      kRr: hasPwmEdges && !isSingleResistive && cfg.singleSwitchHasQrr ? 1 : 0,
      kOss: hasPwmEdges ? 1 : 0,
      topoFormula: isSingleResistive
        ? '单管阻性PWM: I_mos=(I_load/N_par)×k_imb; I_rms=I_mos×√D; 有效窗口 T_on=D·T, T_off=(1-D)·T; 阻性交叠系数 1/6'
        : '单管感性PWM: I_mos=(I_load/N_par)×k_imb; I_rms=I_mos×√D; 有效窗口 T_on=D·T, T_off=(1-D)·T; 感性交叠系数 0.5',
      topoSubst: `I_mos=${f(iPerMosLoad, 3)}A, 指令D=${f(dutyPct, 2)}% → I_rms=${f(iRms, 3)}A${
        hasPwmEdges
          ? `; T_on=${f(onWindowNs / 1000, 3)}µs, T_off=${f(offWindowNs / 1000, 3)}µs`
          : '（静态端点 D=0%/100% 或 f_sw=0，无开关沿）'
      }`,
    };
  }

  if (cfg.topology === 'HALF_BRIDGE_SYNC') {
    const isHs = cfg.bridgeSide === 'HIGH_SIDE';
    if (fswHz <= 0) {
      const dHs = dutyCmd;
      const dLs = 1 - dutyCmd;
      const dEff = isHs ? dHs : dLs;
      const iRms = iPerMosLoad * Math.sqrt(dEff);
      return {
        hasPwmEdges: false,
        periodNs: Infinity,
        dutyEff: dEff,
        deadDuty: 0,
        deadTimeTotalNs: 0,
        onWindowNs: Infinity,
        offWindowNs: Infinity,
        oppOnWindowNs: Infinity,
        pulseSwallowed: 'NONE',
        periodDeadExceeded: false,
        iRms,
        iSwAvg: 0,
        iDeadAvg: 0,
        kComm: 0,
        kDead: 0,
        kRr: 0,
        kOss: 0,
        topoFormula: '半桥静止 (f_sw=0): 无开关沿与死区',
        topoSubst: `f_sw=0, D_eff=${f(dEff * 100, 2)}% → I_rms=${f(iRms, 3)}A`,
      };
    }

    const bt = resolveHalfBridgeTiming(periodNs, dutyCmd, tdeadNs);
    const dEff = isHs ? bt.hsDuty : bt.lsDuty;
    const dOppEff = isHs ? bt.lsDuty : bt.hsDuty;
    const hasPwmEdges = isHs ? bt.hsHasPwmEdges : bt.lsHasPwmEdges;
    const iRms = iPerMosLoad * Math.sqrt(Math.max(0, dEff));
    const swallowed: 'NONE' | 'HS' | 'LS' | 'BOTH' = bt.bothSwallowed
      ? 'BOTH'
      : bt.hsSwallowed
        ? 'HS'
        : bt.lsSwallowed
          ? 'LS'
          : 'NONE';
    const onWindowNs = hasPwmEdges ? dEff * periodNs : Infinity;
    const offWindowNs = hasPwmEdges ? (1 - dEff) * periodNs : Infinity;
    const oppOnWindowNs = dOppEff * periodNs;

    return {
      hasPwmEdges,
      periodNs,
      dutyEff: dEff,
      deadDuty: bt.deadDuty,
      deadTimeTotalNs: bt.totalDeadNs,
      onWindowNs,
      offWindowNs,
      oppOnWindowNs,
      pulseSwallowed: swallowed,
      periodDeadExceeded: false,
      bridgeTiming: bt,
      iRms,
      iSwAvg: isHs && hasPwmEdges ? iPerMosLoad : 0,
      // 正向感性负载电流假设：低边即使没有主动 Gate 脉冲仍可通过体二极管续流
      iDeadAvg: isHs ? 0 : iPerMosLoad,
      kComm: isHs && hasPwmEdges ? 1 : 0,
      kDead: isHs ? 0 : 1,
      kRr: isHs && hasPwmEdges ? 1 : 0,
      kOss: isHs && hasPwmEdges ? 2 : 0,
      topoFormula:
        '半桥对称死区自动限幅：Td_eff=min(Td_set,D·T,(1-D)·T)；D_HS=D-Td_eff/T；D_LS=1-D-Td_eff/T；D_dead=1-D_HS-D_LS',
      topoSubst: `指令D=${f(dutyCmd * 100, 2)}%，设置死区=${f(bt.requestedDeadNs, 1)}ns，最大死区=${f(bt.maxDeadNs, 1)}ns，实际死区=${f(bt.effectiveDeadNs, 1)}ns，D_HS=${f(bt.hsDuty * 100, 2)}%，D_LS=${f(bt.lsDuty * 100, 2)}%，D_dead=${f(bt.deadDuty * 100, 2)}%，本管Irms=${f(iRms, 3)}A`,
    };
  }

  // THREE_PHASE_SVPWM（支持 SVPWM / DPWM1 调制与 144 点全电周期载波积分及真实窄脉宽窗口校验）
  const modMode: 'SVPWM' | 'DPWM1' = cfg.dynoModulation?.mode === 'DPWM1' ? 'DPWM1' : 'SVPWM';
  const modDepth =
    cfg.dynoModulation && Number.isFinite(cfg.dynoModulation.normalizedDepth)
      ? Math.min(1, Math.max(0, cfg.dynoModulation.normalizedDepth))
      : 0.8;
  const phaseOffsetDeg =
    cfg.dynoModulation && Number.isFinite(cfg.dynoModulation.phaseOffsetDeg)
      ? cfg.dynoModulation.phaseOffsetDeg
      : 0;
  const phaseOffsetRad = (phaseOffsetDeg * Math.PI) / 180;

  const rawDeadDuty = fswHz > 0 ? (2 * tdeadNs) / periodNs : 0;
  if (fswHz > 0 && rawDeadDuty >= 1 - 1e-9) {
    return {
      hasPwmEdges: false,
      periodNs,
      dutyEff: 0,
      deadDuty: 1,
      deadTimeTotalNs: periodNs,
      onWindowNs: 0,
      offWindowNs: 0,
      oppOnWindowNs: 0,
      pulseSwallowed: 'NONE',
      periodDeadExceeded: true,
      iRms: 0,
      iSwAvg: 0,
      iDeadAvg: 0,
      kComm: 0,
      kDead: 0,
      kRr: 0,
      kOss: 0,
      gateSwitchFraction: 0,
      topoFormula: '三相 SVPWM 时序越界: 2·t_dead ≥ T_sw',
      topoSubst: `2×${f(tdeadNs, 1)}ns ≥ T=${f(periodNs, 1)}ns`,
    };
  }

  const iPeak = Math.SQRT2 * iPerMosLoad;
  if (fswHz <= 0) {
    const iRmsStatic = iPerMosLoad / Math.SQRT2;
    return {
      hasPwmEdges: false,
      periodNs: Infinity,
      dutyEff: 0.5,
      deadDuty: 0,
      deadTimeTotalNs: 0,
      onWindowNs: Infinity,
      offWindowNs: Infinity,
      oppOnWindowNs: Infinity,
      pulseSwallowed: 'NONE',
      periodDeadExceeded: false,
      iRms: iRmsStatic,
      iSwAvg: 0,
      iDeadAvg: 0,
      kComm: 0,
      kDead: 0,
      kRr: 0,
      kOss: 0,
      gateSwitchFraction: 0,
      threePhaseModulation: {
        mode: modMode,
        normalizedDepth: modDepth,
        phaseOffsetDeg,
        minDutyPct: 50,
        maxDutyPct: 50,
        activeSwitchFraction: 0,
        hardSwitchFraction: 0,
        clampedCarrierCount: 0,
        swallowedCarrierCount: 0,
        totalCarriers: SVPWM_CYCLE_STEPS,
      },
      threePhaseHardCurrentsA: [],
      threePhaseMaxHardCurrentA: 0,
      topoFormula: '三相逆变器静止 (f_sw=0): 单管平均占空比 50%，I_rms = I_mos/√2，无开关沿与死区',
      topoSubst: `f_sw=0, I_mos=${f(iPerMosLoad, 3)}A → 单管 D_eff=50.00%, I_rms=${f(iRmsStatic, 3)}A`,
    };
  }

  let sumHsDuty = 0;
  let sumDeadDuty = 0;
  let sumDeadNs = 0;
  let sumIRmsSq = 0;
  let sumDeadWeightedA = 0;
  let sumHardCurrentA = 0;
  let minDuty = 1;
  let maxDuty = 0;
  let minOnWindowNs = Infinity;
  let minOffWindowNs = Infinity;
  let minOppOnWindowNs = Infinity;
  let activeSwitchCount = 0;
  let hardSwitchCount = 0;
  let clampedCarrierCount = 0;
  let swallowedCarrierCount = 0;
  let maxHardCurrentA = 0;
  const hardCurrentsA: number[] = [];

  for (let k = 0; k < SVPWM_CYCLE_STEPS; k++) {
    const theta = ((k + 0.5) * 2 * Math.PI) / SVPWM_CYCLE_STEPS;
    const sinVal = Math.sin(theta);
    const iInst = iPeak * sinVal;
    const dCmd = computeDutySample(theta + phaseOffsetRad, modDepth, modMode).da;
    if (dCmd < minDuty) minDuty = dCmd;
    if (dCmd > maxDuty) maxDuty = dCmd;

    const bt = resolveHalfBridgeTiming(periodNs, dCmd, tdeadNs);
    sumHsDuty += bt.hsDuty;
    sumDeadDuty += bt.deadDuty;
    sumDeadNs += bt.totalDeadNs;
    sumIRmsSq += iInst * iInst * bt.hsDuty;
    if (iInst < 0) {
      sumDeadWeightedA += -iInst * bt.deadDuty;
    }

    const isClamped = dCmd <= 1e-9 || dCmd >= 1 - 1e-9;
    if (isClamped) {
      clampedCarrierCount++;
    } else if (bt.hsSwallowed || bt.lsSwallowed) {
      swallowedCarrierCount++;
    }

    if (bt.hsHasPwmEdges) {
      activeSwitchCount++;
      if (bt.hsOnNs < minOnWindowNs) minOnWindowNs = bt.hsOnNs;
      const offNs = Math.max(0, periodNs - bt.hsOnNs);
      if (offNs < minOffWindowNs) minOffWindowNs = offNs;
      if (bt.lsHasPwmEdges && bt.lsOnNs < minOppOnWindowNs) {
        minOppOnWindowNs = bt.lsOnNs;
      }
      if (iInst > 0) {
        hardSwitchCount++;
        sumHardCurrentA += iInst;
        hardCurrentsA.push(iInst);
        if (iInst > maxHardCurrentA) maxHardCurrentA = iInst;
      }
    }
  }

  const dutyEff = sumHsDuty / SVPWM_CYCLE_STEPS;
  const deadDuty = sumDeadDuty / SVPWM_CYCLE_STEPS;
  const deadTimeTotalNs = sumDeadNs / SVPWM_CYCLE_STEPS;
  const iRms = Math.sqrt(Math.max(0, sumIRmsSq / SVPWM_CYCLE_STEPS));
  const iDeadWeightedA = sumDeadWeightedA / SVPWM_CYCLE_STEPS;
  const iDeadAvg = deadDuty > 1e-12 ? iDeadWeightedA / deadDuty : 0;
  const iSwAvg = sumHardCurrentA / SVPWM_CYCLE_STEPS;
  const activeSwitchFraction = activeSwitchCount / SVPWM_CYCLE_STEPS;
  const hardSwitchFraction = hardSwitchCount / SVPWM_CYCLE_STEPS;
  const hasPwmEdges = activeSwitchCount > 0;

  const threePhaseModulation: ThreePhaseModulationMetrics = {
    mode: modMode,
    normalizedDepth: modDepth,
    phaseOffsetDeg,
    minDutyPct: minDuty * 100,
    maxDutyPct: maxDuty * 100,
    activeSwitchFraction,
    hardSwitchFraction,
    clampedCarrierCount,
    swallowedCarrierCount,
    totalCarriers: SVPWM_CYCLE_STEPS,
  };

  return {
    hasPwmEdges,
    periodNs,
    dutyEff,
    deadDuty,
    deadTimeTotalNs,
    onWindowNs: Number.isFinite(minOnWindowNs) ? minOnWindowNs : Infinity,
    offWindowNs: Number.isFinite(minOffWindowNs) ? minOffWindowNs : Infinity,
    oppOnWindowNs: Number.isFinite(minOppOnWindowNs) ? minOppOnWindowNs : Infinity,
    pulseSwallowed: swallowedCarrierCount > 0 ? 'BOTH' : 'NONE',
    periodDeadExceeded: false,
    iRms,
    iSwAvg: hasPwmEdges ? iSwAvg : 0,
    iDeadAvg: hasPwmEdges || deadDuty > 0 ? iDeadAvg : 0,
    kComm: hasPwmEdges ? 1 : 0,
    kDead: deadDuty > 0 ? 1 : 0,
    kRr: hasPwmEdges && hardSwitchFraction > 0 ? hardSwitchFraction : 0,
    kOss: hasPwmEdges ? 2 * hardSwitchFraction : 0,
    gateSwitchFraction: activeSwitchFraction,
    threePhaseModulation,
    threePhaseHardCurrentsA: hardCurrentsA,
    threePhaseMaxHardCurrentA: maxHardCurrentA,
    topoFormula:
      `三相${modMode}(${SVPWM_CYCLE_STEPS}点全电周期载波积分): 单管平均占空比 D_eff=mean(D_hs(θ))，I_rms=√mean(i(θ)²·D_hs(θ))，最小有效导通窗 T_on,min=min(D_hs(θ)·T)；仅在非钳位且 i(θ)>0 载波计入硬开关`,
    topoSubst: `调制=${modMode} (M=${f(modDepth, 2)}, φ=${f(phaseOffsetDeg, 1)}°, 指令D∈[${f(minDuty * 100, 1)}%, ${f(maxDuty * 100, 1)}%]), I_mos=(${f(iloadInput, 2)}/${nPar})×${f(imbalance, 2)}=${f(iPerMosLoad, 3)}A (I_pk=${f(iPeak, 2)}A); 单管 D_eff=${f(dutyEff * 100, 2)}%, D_dead=${f(deadDuty * 100, 2)}%, 有效开关载波占比=${f(activeSwitchFraction * 100, 1)}% → I_rms=${f(iRms, 3)}A, 最小脉宽窗=${Number.isFinite(minOnWindowNs) ? `${f(minOnWindowNs / 1000, 2)}µs` : 'N/A'}`,
  };
}

interface SinglePointEval {
  drive: GateDriveResult;
  millerWeight?: number;
  millerEdge: MillerEdgeResult;
  onEdge?: CurrentEdgeResult;
  offEdge?: CurrentEdgeResult;
  currentFallbackReason?: string;
  svpwmModelSummary?: string;
  currentModel?: string;
  iOn: number;
  iOff: number;
  ossEnergy?: number;
  rl?: RlCycle;
  qOffNc: number;
  qOnOverNc: number;
  dutyCmd: number;
  timing: UnifiedTiming;
  tDelayOnNs: number;
  tDelayOffNs: number;
  tRiNs: number;
  tFvNs: number;
  tRvNs: number;
  tFiNs: number;
  tOnNs: number;
  tOffNs: number;
  tOnBudgetNs: number;
  tOffBudgetNs: number;
  pwmTimingStatus: VerdictStatus;
  pwmTimingMessage: string;
  pCond: number;
  pSwVoltage: number;
  pSwCurrent: number;
  pSw: number;
  pDead: number;
  pRr: number;
  pOss: number;
  pGateTotal: number;
  pGateMos: number;
  pPwmTotal: number;
  pBypass: number;
  missingAppliedParams: ('Qrr' | 'Qoss')[];
  qgs1Nc: number;
  qOverNc: number;
  qgdRawNc: number;
  qgdEffNc: number;
  qgs2RawNc: number;
  qgs2EffNc: number;
  vRatio: number;
  iRatioQgs2: number;
  qrrBaseNc: number | null;
  qrrEffNc: number;
  qrrScaleAvg: number;
  hotFactorUsed: number;
  qossBaseNc: number | null;
  qossEffNc: number;
  qgBaseNc: number;
  qgEffNc: number;
  vsd25: number;
  vsdTj: number;
  gateMosFormula: string;
  gateMosSubst: string;
  svpwmIntegralUsed: boolean;
}

/**
 * 计算同型号半桥主动开关侧的物理换流时间，供高边和低边（含低边脉宽被吞没但高边继续开关的场景）复用，
 * 避免低边无主动脉冲时因本侧 t_ri/t_fv/t_rv/t_fi 为 0 而错误跳过换流积分。
 */
function resolveBridgeCommutationTimes(
  gd: GateDriveResult,
  qgdEffNc: number,
  qOnCur: number,
  qOffCur: number,
  tDelayOnNs: number,
  tDelayOffNs: number,
) {
  const validGateLevels = gd.vthEff > 0 && gd.vplEff > gd.vthEff;
  const canSwitch = validGateLevels && !gd.zeroDriveCurrent && !gd.vgsTooLow && gd.iOnEff > 0 && gd.iOffEff > 0;
  if (!canSwitch || !Number.isFinite(tDelayOnNs) || !Number.isFinite(tDelayOffNs)) {
    return null;
  }
  const tRiNs = qOnCur / gd.iOnRiEff;
  const tFvNs = qgdEffNc / gd.iOnEff;
  const tRvNs = qgdEffNc / gd.iOffEff;
  const tFiNs = qOffCur / gd.iOffFiEff;
  const tOnBudgetNs = tDelayOnNs + tRiNs + tFvNs;
  const tOffBudgetNs = tDelayOffNs + tRvNs + tFiNs;
  return { tDelayOnNs, tDelayOffNs, tRiNs, tFvNs, tRvNs, tFiNs, tOnBudgetNs, tOffBudgetNs };
}

/**
 * 计算单颗 MOSFET 在指定单管电流 iPerMosLoad 与指令占空比 dutyCmd 下的完整损耗与脉宽可行性。
 * 单管 Max、并联标称均流整路功耗（I_load/N 再乘 N）、以及 Max 候选占空比搜索全部共用本函数。
 */
function evaluateOperatingPoint(
  p: ResolvedMosParams,
  cfg: OperatingConfig,
  channel: EvalChannel,
  tj: number,
  vbus: number,
  iloadInput: number,
  nPar: number,
  imbalance: number,
  iPerMosLoad: number,
  fswHz: number,
  dutyCmd: number,
  tdeadNs: number,
  baseDrive: GateDriveResult,
  rdsOhm: number,
  rl?: RlCycle,
  scan = false,
): SinglePointEval {
  const isMax = channel === 'max';
  const isMin = channel === 'min';
  const isSingleResistive =
    cfg.topology === 'SINGLE_SWITCH' && cfg.singleSwitchLoadType === 'RESISTIVE';

  const timing = resolveTopologyTiming(
    cfg,
    iPerMosLoad,
    iloadInput,
    nPar,
    imbalance,
    fswHz,
    dutyCmd,
    tdeadNs,
    isSingleResistive,
  );

  const bridgeTiming = timing.bridgeTiming;
  const effectiveDeadNs = bridgeTiming?.effectiveDeadNs ?? tdeadNs;
  const oppositeHasPwmEdges = bridgeTiming
    ? cfg.bridgeSide === 'HIGH_SIDE'
      ? bridgeTiming.lsHasPwmEdges
      : bridgeTiming.hsHasPwmEdges
    : true;
  const bothBridgeEdges =
    !!bridgeTiming && bridgeTiming.hsHasPwmEdges && bridgeTiming.lsHasPwmEdges;

  const share = imbalance/nPar;
  const iOn = rl ? rl.valleyA*share : iPerMosLoad;
  const iOff = rl ? rl.peakA*share : iPerMosLoad;
  if (rl) {
    const low = cfg.topology === 'HALF_BRIDGE_SYNC' && cfg.bridgeSide === 'LOW_SIDE';
    timing.iRms = (low ? rl.lowRmsA : rl.highRmsA)*share;
    timing.iDeadAvg = timing.deadDuty > 0 ? rl.diodeAvgA*share/timing.deadDuty : 0;
    timing.topoFormula = '稳态串联 RL，L·di/dt = U − RΣ·i，i(0)=i(T)。导通 RΣ=R+Rds/N，二极管续流 U=−Vf，电流降至零即停止。';
    timing.topoSubst = `R=${cfg.loadRMilliohm} mΩ，L=${cfg.loadLUh} µH，D=${f(dutyCmd*100,3)}%，负载谷值/平均/峰值=${f(rl.valleyA)}/${f(rl.averageA)}/${f(rl.peakA)} A，单管换流参考=${f(iOn)}/${f(iOff)} A`;
    if (rl.valleyA===0) timing.kRr=0;
  }
  const edgeAt = (amps: number) =>
    isSingleResistive || cfg.topology === 'STATIC_SWITCH'
      ? undefined
      : currentEdge(p, baseDrive, vbus, tj, amps, cfg.driveMode === 'CC');
  const iEdgeRef = timing.threePhaseMaxHardCurrentA ?? iOn;
  const onEdge = edgeAt(iEdgeRef);
  const offEdge = rl ? edgeAt(iOff) : onEdge;
  const currentFallbackReason =
    !onEdge && !isSingleResistive && cfg.topology !== 'STATIC_SWITCH'
      ? diagnoseCurrentEdgeFallback(p, tj, iEdgeRef)
      : undefined;
  const onDrive = onEdge?.drive ?? baseDrive;
  const offDrive = offEdge?.drive ?? baseDrive;
  const gd = !rl
    ? onDrive
    : {
        ...onDrive,
        iOffEff: offDrive.iOffEff,
        iOffFiEff: offDrive.iOffFiEff,
        iOffDelayEff: offDrive.iOffDelayEff,
        fallWeight: offDrive.fallWeight,
        vgsTooLow: onDrive.vgsTooLow || offDrive.vgsTooLow,
        vplCheck: Math.max(onDrive.vplCheck, offDrive.vplCheck),
        usedParamsDesc: onDrive.usedParamsDesc + ' · 关断 Vpl=' + f(offDrive.vplEff, 3) + ' V',
      };
  const bypassA = rl && !scan ? rl.dcA * share : iPerMosLoad;
  const fswActiveHz = timing.hasPwmEdges ? fswHz : 0;
  const pBypass = gd.vgsTooLow ? NaN : bypassA * bypassA * rdsOhm;
  let pCond = iPerMosLoad >= 0 ? timing.iRms * timing.iRms * rdsOhm : 0;

  // 1) 电荷量与栅极延时 (td_on, td_off)
  const vRatio = Math.sqrt(Math.max(0.05, vbus / p.testCondDyn.vds_V));
  const qgdRawNc = (isMax ? p.qgd.max : isMin ? p.qgd.min : p.qgd.typ) ?? 0;
  const millerEdge = resolveMillerEdge(p, vbus);
  const voltageWeight = millerEdge.weight;
  const qgdEffNc = qgdRawNc * millerEdge.chargeRatio;
  const qgsRawNc = (isMax ? p.qgs.max : isMin ? p.qgs.min : p.qgs.typ) ?? 0;
  const qgs2RawNc = (isMax ? p.qgs2.max : isMin ? p.qgs2.min : p.qgs2.typ) ?? 0;
  const qgBaseNc = (isMax ? p.qg.max : isMin ? p.qg.min : p.qg.typ) ?? 0;
  const qgEffNc = qgBaseNc * (gd.vgsEff / p.testCondDyn.vgs_V);
  const qgs1Nc = Math.max(0, qgsRawNc - qgs2RawNc);
  const chargeAt = (amps: number) =>
    qgs2RawNc *
    ((amps === iOff ? offEdge : onEdge)?.ratio ??
      Math.min(2.5, Math.sqrt(amps / Math.max(1, p.testCondDyn.id_A))));
  const qOffNc = rl ? chargeAt(iOff) : 0;
  const qgsOff = rl
    ? qgs1Nc + qOffNc
    : offEdge
      ? qgs1Nc + qgs2RawNc * offEdge.ratio
      : qgsRawNc;
  const qOverNc = Math.max(0, qgEffNc - qgsOff - qgdEffNc);
  const qOnOverNc = rl ? Math.max(0, qgEffNc - qgs1Nc - chargeAt(iOn) - qgdEffNc) : qOverNc;
  const tdOnDs = (isMax ? p.tdOn.max : isMin ? p.tdOn.min : p.tdOn.typ) ?? 0;
  const tdOffDs = (isMax ? p.tdOff.max : isMin ? p.tdOff.min : p.tdOff.typ) ?? 0;

  const tdOnCalcNs =
    gd.vgsTooLow || gd.zeroDriveCurrent || gd.iOnDelayEff <= 0
      ? Infinity
      : (isSingleResistive ? qgsRawNc : qgs1Nc) / gd.iOnDelayEff;
  const tdOffCalcNs =
    gd.zeroDriveCurrent || gd.iOffDelayEff <= 0
      ? Infinity
      : qOverNc / gd.iOffDelayEff;
  const tDelayOnNs = Number.isFinite(tdOnCalcNs) ? Math.max(tdOnCalcNs, tdOnDs) : Infinity;
  const tDelayOffNs = Number.isFinite(tdOffCalcNs) ? Math.max(tdOffCalcNs, tdOffDs) : Infinity;

  // 2) 开关四段时间 & 电压沿/电流沿拆项损耗
  let iRatioQgs2 = 0;
  let qgs2EffNc = 0;
  let tRiNs = 0;
  let tFvNs = 0;
  let tRvNs = 0;
  let tFiNs = 0;
  let tRiBudgetNs = 0;
  let tFiBudgetNs = 0;
  let tOnNs = 0;
  let tOffNs = 0;
  let tOnBudgetNs = 0;
  let tOffBudgetNs = 0;
  let pSwVoltage = 0;
  let pSwCurrent = 0;
  let pSw = 0;
  let svpwmIntegralUsed = false;
  let svpwmModelSummary: string | undefined;

  const validGateLevels = gd.vthEff > 0 && gd.vplEff > gd.vthEff;
  const canSwitch = validGateLevels && !gd.zeroDriveCurrent && !gd.vgsTooLow && gd.iOnEff > 0 && gd.iOffEff > 0;

  const vsd25 = (isMax ? p.vsd.max : isMin ? p.vsd.min : p.vsd.typ) ?? 0.9;
  const vsdTj = Math.max(0.25, vsd25 + (p.vsdTc / 1000) * (tj - 25));

  if (timing.periodDeadExceeded) {
    tOnNs = NaN;
    tOffNs = NaN;
    tOnBudgetNs = Infinity;
    tOffBudgetNs = Infinity;
    pSwVoltage = NaN;
    pSwCurrent = NaN;
    pSw = NaN;
  } else if (!timing.hasPwmEdges) {
    tOnNs = 0;
    tOffNs = 0;
    tOnBudgetNs = 0;
    tOffBudgetNs = 0;
    pSwVoltage = 0;
    pSwCurrent = 0;
    pSw = 0;
  } else if (!canSwitch) {
    // 欠驱动 (Vgs <= Vpl) 或 0mA 驱动电流：停止计算开关损耗与总功耗，不伪造有限数值
    tRiNs = NaN;
    tFvNs = NaN;
    tRvNs = NaN;
    tFiNs = NaN;
    tOnNs = NaN;
    tOffNs = NaN;
    tOnBudgetNs = Infinity;
    tOffBudgetNs = Infinity;
    pSwVoltage = NaN;
    pSwCurrent = NaN;
    pSw = NaN;
  } else {
    tFvNs = qgdEffNc / gd.iOnEff;
    tRvNs = qgdEffNc / gd.iOffEff;

    if (cfg.topology === 'THREE_PHASE_SVPWM') {
      svpwmIntegralUsed = true;
      const hardCurrents = timing.threePhaseHardCurrentsA ?? [];
      const iPeakHard = timing.threePhaseMaxHardCurrentA ?? 0;
      const vClampI = vbus + vsdTj;
      let sumPSwV = 0;
      let sumPSwI = 0;
      const svpwmModelCounts: Record<string, number> = {};

      for (let k = 0; k < hardCurrents.length; k++) {
        const iInst = hardCurrents[k];
        const kIk =
          iInst > 0
            ? Math.min(2.5, Math.sqrt(iInst / Math.max(1, p.testCondDyn.id_A)))
            : 0;
        const edge = edgeAt(iInst);
        const mKey = edge?.modelLabel ?? '平方根缩放';
        svpwmModelCounts[mKey] = (svpwmModelCounts[mKey] ?? 0) + 1;
        const drive = edge?.drive ?? baseDrive;
        const qgs2Inst = qgs2RawNc * (edge?.ratio ?? kIk);
        const tRiInst = drive.iOnRiEff > 0 ? qgs2Inst / drive.iOnRiEff : 0;
        const tFiInst = drive.iOffFiEff > 0 ? qgs2Inst / drive.iOffFiEff : 0;

        sumPSwV +=
          voltageWeight *
          vbus *
          iInst *
          qgdEffNc *
          (1 / drive.iOnEff + 1 / drive.iOffEff) *
          1e-9 *
          fswActiveHz;
        sumPSwI +=
          vClampI *
          iInst *
          (drive.riseWeight * tRiInst + drive.fallWeight * tFiInst) *
          1e-9 *
          fswActiveHz;
      }

      if (hardCurrents.length > 0) {
        svpwmModelSummary =
          `三相硬换流采样共 ${hardCurrents.length}/${SVPWM_CYCLE_STEPS} 点：` +
          Object.entries(svpwmModelCounts)
            .map(([k, n]) => `${k} ${n} 点`)
            .join('，');
      }

      // 对全电周期 SVPWM_CYCLE_STEPS 个载波取平均（已自然扣除钳位/无硬换流载波）
      pSwVoltage = sumPSwV / SVPWM_CYCLE_STEPS;
      pSwCurrent = sumPSwI / SVPWM_CYCLE_STEPS;
      pSw = pSwVoltage + pSwCurrent;

      // 时序预算按非钳位硬开关段最大瞬时电流校核（保证峰值脉冲不越界）
      const kIPk =
        iPeakHard > 0
          ? Math.min(2.5, Math.sqrt(iPeakHard / Math.max(1, p.testCondDyn.id_A)))
          : 0;
      const qgs2PkNc = qgs2RawNc * (onEdge?.ratio ?? kIPk);
      tRiBudgetNs = qgs2PkNc / gd.iOnRiEff;
      tFiBudgetNs = qgs2PkNc / gd.iOffFiEff;

      // Equivalent Qgs2 retains each edge's physical duration and area factor.
      const denom = vClampI * timing.iSwAvg * 1e-9 * fswActiveHz *
        (gd.riseWeight / gd.iOnRiEff + gd.fallWeight / gd.iOffFiEff);
      qgs2EffNc = denom > 0 ? pSwCurrent / denom : 0;
      tRiNs = qgs2EffNc / gd.iOnRiEff;
      tFiNs = qgs2EffNc / gd.iOffFiEff;
      iRatioQgs2 = qgs2RawNc > 1e-9 ? qgs2EffNc / qgs2RawNc : 0;
      tOnNs = tRiNs + tFvNs;
      tOffNs = tRvNs + tFiNs;
      tOnBudgetNs = tDelayOnNs + tRiBudgetNs + tFvNs;
      tOffBudgetNs = tDelayOffNs + tRvNs + tFiBudgetNs;
    } else {
      const iRefForQgs2 = rl ? iOn :
        cfg.topology === 'HALF_BRIDGE_SYNC' && cfg.bridgeSide === 'LOW_SIDE'
          ? iPerMosLoad
          : timing.iSwAvg;
      iRatioQgs2 =
        iRefForQgs2 > 0
          ? Math.min(2.5, Math.sqrt(iRefForQgs2 / Math.max(1, p.testCondDyn.id_A)))
          : 0;
      iRatioQgs2 = onEdge?.ratio ?? iRatioQgs2;
      qgs2EffNc = qgs2RawNc * iRatioQgs2;
      tRiNs = qgs2EffNc / gd.iOnRiEff;
      tFiNs = (rl ? qOffNc : qgs2EffNc) / gd.iOffFiEff;
      tRiBudgetNs = tRiNs;
      tFiBudgetNs = tFiNs;

      if (isSingleResistive) {
        tRiNs = tFiNs = tRiBudgetNs = tFiBudgetNs = 0;
        tOnNs = tFvNs;
        tOffNs = tRvNs;
        tOnBudgetNs = tDelayOnNs + tFvNs;
        tOffBudgetNs = tDelayOffNs + tRvNs;
        pSwVoltage =
          millerEdge.resistiveWeight * vbus * timing.iSwAvg * (tFvNs + tRvNs) * 1e-9 * fswActiveHz * timing.kComm;
        pSwCurrent = 0;
        pSw = pSwVoltage;
      } else {
        tOnNs = tRiNs + tFvNs;
        tOffNs = tRvNs + tFiNs;
        tOnBudgetNs = tDelayOnNs + tRiBudgetNs + tFvNs;
        tOffBudgetNs = tDelayOffNs + tRvNs + tFiBudgetNs;
        pSwVoltage =
          voltageWeight * vbus * (iOn*tFvNs + iOff*tRvNs) * 1e-9 * fswActiveHz * timing.kComm;
        pSwCurrent =
          vbus * (iOn * gd.riseWeight * tRiNs + iOff * gd.fallWeight * tFiNs) * 1e-9 * fswActiveHz * timing.kComm;
        pSw = pSwVoltage + pSwCurrent;
      }
    }
  }

  // 3) PWM 脉宽与开关时序可行性校验（分别对照有效导通窗、有效关断窗、开关周期及互补桥臂死区不直通）
  let pwmTimingStatus: VerdictStatus = 'PASS';
  let pwmTimingMessage = '无 PWM 开关沿（静态模式）';

  const isBridgeTopo =
    cfg.topology === 'HALF_BRIDGE_SYNC' || cfg.topology === 'THREE_PHASE_SVPWM';
  // 对管最快开通延时（电荷法）：互补桥臂本管关断必须在 t_dead + td_on_opp 之前完成，否则发生桥臂硬直通
  let oppTurnOnDelayNs = 0;
  if (isBridgeTopo && timing.hasPwmEdges) {
    const oppSide: BridgeSide = cfg.bridgeSide === 'LOW_SIDE' ? 'HIGH_SIDE' : 'LOW_SIDE';
    const fast = calcGateCurrents(p, cfg, 'fastTurnOn', oppSide, tj);
    const gdFast = currentEdge(p, fast, vbus, tj, iOn, cfg.driveMode === 'CC')?.drive ?? fast;
    const qgs1MinNc = Math.max(0, (p.qgs.min ?? 0) - (p.qgs2.min ?? 0));
    const tdOnFastCalc =
      gdFast.iOnDelayEff > 0 && qgs1MinNc > 0 ? qgs1MinNc / gdFast.iOnDelayEff : NaN;
    oppTurnOnDelayNs =
      Number.isFinite(tdOnFastCalc) && tdOnFastCalc > 0
        ? tdOnFastCalc
        : p.tdOn.min ?? 0;
  }
  const deadTurnOffBudgetNs = isBridgeTopo
    ? bridgeTiming && !oppositeHasPwmEdges
      ? Infinity
      : effectiveDeadNs + oppTurnOnDelayNs
    : Infinity;

  if (cfg.topology === 'STATIC_SWITCH') {
    pwmTimingStatus = 'N/A';
    pwmTimingMessage = '常通/防反接模式无 PWM 开关时序限制';
  } else if (timing.periodDeadExceeded) {
    pwmTimingStatus = 'FAIL';
    pwmTimingMessage = `死区越界：双沿死区 2×${f(tdeadNs, 1)}ns ≥ 开关周期 ${f(timing.periodNs, 1)}ns，无法完成有效 PWM 切换`;
  } else if (timing.hasPwmEdges) {
    // 注：半桥/三相的关断过程发生在死区 t_dead 内，故单周期总时长对比整周期 periodNs（不再错误扣除 2·t_dead），同时单独校核 t_off ≤ t_dead + td_on_opp
    const periodBudgetNs = timing.periodNs;
    const deadShootThrough = isBridgeTopo && tOffBudgetNs > deadTurnOffBudgetNs + 1e-4;
    if (!canSwitch) {
      pwmTimingStatus = 'FAIL';
      pwmTimingMessage = !validGateLevels
        ? `开关参数无效：当前 Vth (${f(gd.vthEff, 3)} V) ≥ Vpl (${f(gd.vplEff, 3)} V) 或非正，需满足 0 < Vth < Vpl，请检查器件参数、温度曲线与容差。`
        : gd.zeroDriveCurrent
        ? '驱动电流为 0 mA，PWM 模式下无法完成开关切换'
        : `欠驱动：Vgs (${f(gd.vgsEff, 2)}V) 无法越过米勒平台 Vpl (${f(Math.max(gd.vplEff, gd.vplCheck), 2)}V)，停止计算开关与总功耗`;
    } else if (
      tOnBudgetNs > timing.onWindowNs + 1e-4 ||
      tOffBudgetNs > timing.offWindowNs + 1e-4 ||
      tOnBudgetNs + tOffBudgetNs > periodBudgetNs + 1e-4 ||
      deadShootThrough
    ) {
      pwmTimingStatus = 'FAIL';
      const reasons: string[] = [];
      if (tOnBudgetNs > timing.onWindowNs + 1e-4) {
        reasons.push(`开通总耗时 ${f(tOnBudgetNs / 1000, 2)}µs > 有效导通窗 ${f(timing.onWindowNs / 1000, 2)}µs`);
      }
      if (tOffBudgetNs > timing.offWindowNs + 1e-4) {
        reasons.push(`关断总耗时 ${f(tOffBudgetNs / 1000, 2)}µs > 有效关断窗 ${f(timing.offWindowNs / 1000, 2)}µs`);
      }
      if (tOnBudgetNs + tOffBudgetNs > periodBudgetNs + 1e-4) {
        reasons.push(
          `单周期开关总耗时 ${f((tOnBudgetNs + tOffBudgetNs) / 1000, 2)}µs > 开关周期 ${f(periodBudgetNs / 1000, 2)}µs`,
        );
      }
      if (deadShootThrough) {
        reasons.push(
          `关断总耗时 ${f(tOffBudgetNs / 1000, 2)}µs > 死区加对管开通延时 ${f(deadTurnOffBudgetNs / 1000, 2)}µs（桥臂硬直通）`,
        );
      }
      pwmTimingMessage = `PWM 时序不可行：${reasons.join('；')}，P_sw 与 PWM 总功耗置为 N/A`;
      pSwVoltage = NaN;
      pSwCurrent = NaN;
      pSw = NaN;
    } else {
      const ratioOn = timing.onWindowNs > 0 ? tOnBudgetNs / timing.onWindowNs : 0;
      const ratioOff = timing.offWindowNs > 0 ? tOffBudgetNs / timing.offWindowNs : 0;
      const ratioTot =
        periodBudgetNs > 0 ? (tOnBudgetNs + tOffBudgetNs) / periodBudgetNs : 0;
      const worstRatio = Math.max(ratioOn, ratioOff, ratioTot);
      const oppNarrow =
        cfg.topology === 'HALF_BRIDGE_SYNC' &&
        oppositeHasPwmEdges &&
        Number.isFinite(timing.oppOnWindowNs) &&
        tOnBudgetNs > timing.oppOnWindowNs + 1e-4;
      const oppNote = oppNarrow
        ? `；注意：同型号对侧${cfg.bridgeSide === 'HIGH_SIDE' ? '低边' : '高边'}有效导通窗仅 ${f(timing.oppOnWindowNs / 1000, 2)}µs < 开通耗时 ${f(tOnBudgetNs / 1000, 2)}µs`
        : '';
      if (worstRatio > PWM_TIMING_WARN_RATIO || oppNarrow) {
        pwmTimingStatus = 'WARN';
        pwmTimingMessage = `PWM 脉宽裕量偏窄：开关耗时占可用窗口 ${(worstRatio * 100).toFixed(1)}%（开通 ${f(tOnBudgetNs / 1000, 2)}/${f(timing.onWindowNs / 1000, 2)}µs，关断 ${f(tOffBudgetNs / 1000, 2)}/${f(timing.offWindowNs / 1000, 2)}µs）${oppNote}`;
      } else {
        pwmTimingStatus = 'PASS';
        pwmTimingMessage = `开关时序可行：开通 ${f(tOnBudgetNs / 1000, 2)}µs ≤ ${f(timing.onWindowNs / 1000, 2)}µs，关断 ${f(tOffBudgetNs / 1000, 2)}µs ≤ ${f(timing.offWindowNs / 1000, 2)}µs（占用 ${(worstRatio * 100).toFixed(1)}%）`;
      }
    }
  } else if (timing.pulseSwallowed !== 'NONE') {
    pwmTimingStatus = 'WARN';
    pwmTimingMessage = bridgeTiming
      ? describeHalfBridgeTiming(bridgeTiming)
      : '当前MOS无有效PWM开关脉冲';
  } else {
    pwmTimingStatus = 'PASS';
    pwmTimingMessage = '静态端点（D=0%/100% 或 f_sw=0），无开关沿';
  }

  if (
    bridgeTiming &&
    (bridgeTiming.deadClamped || bridgeTiming.hsSwallowed || bridgeTiming.lsSwallowed)
  ) {
    const bridgeWarning = describeHalfBridgeTiming(bridgeTiming);
    if (pwmTimingStatus !== 'FAIL') {
      pwmTimingStatus = 'WARN';
    }
    if (bridgeWarning && !pwmTimingMessage.includes(bridgeWarning)) {
      pwmTimingMessage = `${pwmTimingMessage}；${bridgeWarning}`;
    }
  }

  if (
    cfg.topology === 'THREE_PHASE_SVPWM' &&
    timing.threePhaseModulation &&
    timing.threePhaseModulation.swallowedCarrierCount > 0
  ) {
    const tp = timing.threePhaseModulation;
    const swallowNote = `高调制度 ${tp.mode}(M=${f(tp.normalizedDepth, 2)}) 下有 ${tp.swallowedCarrierCount}/${tp.totalCarriers} 个载波的窄脉宽被死区吞没（已按限幅换流计入）`;
    if (pwmTimingStatus !== 'FAIL') {
      pwmTimingStatus = 'WARN';
    }
    if (!pwmTimingMessage.includes(swallowNote)) {
      pwmTimingMessage = `${pwmTimingMessage}；${swallowNote}`;
    }
  }

  // 4) 死区体二极管损耗
  let pDead =
    timing.periodDeadExceeded
      ? NaN
      : vsdTj * timing.iDeadAvg * timing.deadDuty * timing.kDead;

  // Positive constant load, identical synchronous switches. Integrate the gate
  // ramps analytically, leaving the commanded PWM windows intact for safety checks.
  if (
    cfg.topology === 'HALF_BRIDGE_SYNC' &&
    !rl &&
    bothBridgeEdges &&
    pwmTimingStatus !== 'FAIL' &&
    tOffBudgetNs <= effectiveDeadNs + tDelayOnNs
  ) {
    const T = timing.periodNs;
    const low = cfg.bridgeSide === 'LOW_SIDE';
    const gap = effectiveDeadNs + tDelayOnNs + tRiNs * (1 - gd.riseWeight)
      - tDelayOffNs - tRvNs - tFiNs * gd.fallWeight;
    const conductionNs = low ? (1 - dutyCmd) * T - gap
      : dutyCmd * T - effectiveDeadNs - tDelayOnNs - tRiNs - tFvNs / 2 + tDelayOffNs + tRvNs / 2;
    const diodeNs = low ? 2 * Math.max(0, gap) : 0;
    const dropV = low ? Math.min(vsdTj, iPerMosLoad * rdsOhm) : iPerMosLoad * rdsOhm;
    timing.commutation = { conductionNs, diodeNs, dropV };
    pCond = iPerMosLoad * dropV * conductionNs / T;
    pDead = iPerMosLoad * vsdTj * diodeNs / T;
    // While current transfers, the freewheel diode clamps the switch node below ground.
    if (!low) {
      pSwCurrent = (vbus + vsdTj) * iPerMosLoad * (gd.riseWeight*tRiNs + gd.fallWeight*tFiNs) / T;
      pSw = pSwVoltage + pSwCurrent;
    }
  } else if (
    cfg.topology === 'HALF_BRIDGE_SYNC' &&
    !rl &&
    bridgeTiming?.lsSwallowed &&
    bridgeTiming.hsHasPwmEdges &&
    pwmTimingStatus !== 'FAIL'
  ) {
    const T = timing.periodNs;
    const highSide = cfg.bridgeSide === 'HIGH_SIDE';
    const clampNs = (value: number): number => Math.max(0, Math.min(T, value));
    const hsComm = highSide
      ? { tDelayOnNs, tDelayOffNs, tRiNs, tFvNs, tRvNs, tFiNs, tOnBudgetNs, tOffBudgetNs }
      : resolveBridgeCommutationTimes(
          gd, qgdEffNc, chargeAt(iOn), chargeAt(iOff), tDelayOnNs, tDelayOffNs,
        );
    const hsFeasible =
      hsComm !== null &&
      hsComm.tOnBudgetNs <= bridgeTiming.hsOnNs + 1e-4 &&
      hsComm.tOffBudgetNs <= T - bridgeTiming.hsOnNs + 1e-4 &&
      hsComm.tOnBudgetNs + hsComm.tOffBudgetNs <= T + 1e-4;

    if (highSide && hsComm) {
      const conductionNs = clampNs(
        bridgeTiming.hsOnNs -
          hsComm.tDelayOnNs -
          hsComm.tRiNs -
          hsComm.tFvNs / 2 +
          hsComm.tDelayOffNs +
          hsComm.tRvNs / 2,
      );
      const dropV = iPerMosLoad * rdsOhm;
      timing.commutation = { conductionNs, diodeNs: 0, dropV };
      pCond = (iPerMosLoad * dropV * conductionNs) / T;
      pDead = 0;
      pSwCurrent =
        ((vbus + vsdTj) *
          iPerMosLoad *
          (gd.riseWeight * hsComm.tRiNs + gd.fallWeight * hsComm.tFiNs)) /
        T;
      pSw = pSwVoltage + pSwCurrent;
    } else if (!highSide) {
      // 低边无主动 Gate 脉冲：沟道导通为 0，由体二极管在死区及高边换流期间续流
      pCond = 0;
      timing.iRms = 0;
      const diodeEquivalentNs = hsFeasible && hsComm
        ? clampNs(
            T -
              clampNs(
                bridgeTiming.hsCmdNs +
                  hsComm.tDelayOffNs +
                  hsComm.tRvNs +
                  hsComm.tFiNs * gd.fallWeight -
                  (effectiveDeadNs + hsComm.tDelayOnNs + hsComm.tRiNs * (1 - gd.riseWeight)),
              ),
          )
        : bridgeTiming.totalDeadNs;
      timing.commutation = { conductionNs: 0, diodeNs: diodeEquivalentNs, dropV: 0 };
      pDead = (iPerMosLoad * vsdTj * diodeEquivalentNs) / T;
      pSwVoltage = 0;
      pSwCurrent = 0;
      pSw = 0;
    }
  } else if (
    cfg.topology === 'HALF_BRIDGE_SYNC' &&
    !rl &&
    bridgeTiming?.hsSwallowed &&
    bridgeTiming.lsHasPwmEdges &&
    pwmTimingStatus !== 'FAIL'
  ) {
    if (cfg.bridgeSide === 'HIGH_SIDE') {
      pCond = 0;
      pDead = 0;
    } else {
      const dropV = Math.min(vsdTj, iPerMosLoad * rdsOhm);
      pCond = iPerMosLoad * dropV * bridgeTiming.lsDuty;
      pDead = iPerMosLoad * vsdTj * bridgeTiming.deadDuty;
      timing.commutation = {
        conductionNs: bridgeTiming.lsOnNs,
        diodeNs: bridgeTiming.totalDeadNs,
        dropV,
      };
    }
  } else if (
    cfg.topology === 'HALF_BRIDGE_SYNC' &&
    rl &&
    cfg.bridgeSide === 'LOW_SIDE' &&
    bothBridgeEdges &&
    pwmTimingStatus !== 'FAIL' &&
    tOffBudgetNs <= effectiveDeadNs + tDelayOnNs
  ) {
    // Series RL synchronous low-side: integrate RL current over the actual gate-ramp
    // diode and channel windows instead of assuming ideal full 2*t_dead diode conduction.
    const T = rl.periodS;
    const deadS = effectiveDeadNs * 1e-9;
    const splitS = dutyCmd * T;
    const tOffEffNs = tDelayOffNs + tRvNs + tFiNs * gd.fallWeight;
    const tOnEffNs = tDelayOnNs + tRiNs * (1 - gd.riseWeight);
    const gapNs = Math.max(0, effectiveDeadNs + tOnEffNs - tOffEffNs);
    const tOffEffS = tOffEffNs * 1e-9;
    const tOnEffS = tOnEffNs * 1e-9;
    const c1End = Math.min(deadS + tOnEffS, tOffEffS);
    const d1 = integrateRlWindow(rl, tOffEffS, deadS + tOnEffS, share);
    const d2 = integrateRlWindow(rl, splitS + tOffEffS, splitS + deadS + tOnEffS, share);
    const c1 = integrateRlWindow(rl, 0, c1End, share, rdsOhm, vsdTj);
    const c2 = integrateRlWindow(rl, splitS + deadS + tOnEffS, T, share, rdsOhm, vsdTj);
    const diodeAvgA = (d1.meanInt + d2.meanInt) / T;
    const condRmsA = Math.sqrt((c1.sqInt + c2.sqInt) / T);
    pDead = vsdTj * diodeAvgA;
    pCond = (c1.condEnergyJ + c2.condEnergyJ) / T;
    timing.iRms = condRmsA;
    timing.rlLowCommutation = {
      diodeNs: 2 * gapNs,
      diodeAvgA,
      condRmsA,
    };
  } else if (
    cfg.topology === 'HALF_BRIDGE_SYNC' &&
    rl &&
    bridgeTiming?.lsSwallowed &&
    bridgeTiming.hsHasPwmEdges &&
    cfg.bridgeSide === 'LOW_SIDE' &&
    pwmTimingStatus !== 'FAIL'
  ) {
    pCond = 0;
    timing.iRms = 0;
    const T = rl.periodS;
    const hsComm = resolveBridgeCommutationTimes(
      gd, qgdEffNc, chargeAt(iOn), chargeAt(iOff), tDelayOnNs, tDelayOffNs,
    );
    const hsFeasible =
      hsComm !== null &&
      hsComm.tOnBudgetNs <= bridgeTiming.hsOnNs + 1e-4 &&
      hsComm.tOffBudgetNs <= bridgeTiming.periodNs - bridgeTiming.hsOnNs + 1e-4 &&
      hsComm.tOnBudgetNs + hsComm.tOffBudgetNs <= bridgeTiming.periodNs + 1e-4;

    if (hsFeasible && hsComm) {
      const deadS = effectiveDeadNs * 1e-9;
      const splitS = dutyCmd * T;
      const tOnEffNs = hsComm.tDelayOnNs + hsComm.tRiNs * (1 - gd.riseWeight);
      const tOffEffNs = hsComm.tDelayOffNs + hsComm.tRvNs + hsComm.tFiNs * gd.fallWeight;
      const tOnEffS = tOnEffNs * 1e-9;
      const tOffEffS = tOffEffNs * 1e-9;
      const dStart = Math.max(0, splitS + tOffEffS - T);
      const d1 = integrateRlWindow(rl, dStart, Math.min(T, deadS + tOnEffS), share);
      const d2 = integrateRlWindow(rl, Math.min(T, splitS + tOffEffS), T, share);
      const diodeAvgA = (d1.meanInt + d2.meanInt) / T;
      const diodeNs = Math.max(
        0,
        Math.min(bridgeTiming.periodNs, bridgeTiming.totalDeadNs + tOnEffNs - tOffEffNs),
      );
      pDead = vsdTj * diodeAvgA;
      timing.rlLowCommutation = {
        diodeNs,
        diodeAvgA,
        condRmsA: 0,
      };
    } else {
      const diodeAvgA = rl.diodeAvgA * share;
      pDead = vsdTj * diodeAvgA;
      timing.rlLowCommutation = {
        diodeNs: bridgeTiming.totalDeadNs,
        diodeAvgA,
        condRmsA: 0,
      };
    }
  }

  if (bridgeTiming?.bothSwallowed && pwmTimingStatus !== 'FAIL') {
    pCond = 0;
    pSwVoltage = 0;
    pSwCurrent = 0;
    pSw = 0;
    timing.iRms = 0;
    if (!rl) {
      pDead = cfg.bridgeSide === 'LOW_SIDE' ? vsdTj * iPerMosLoad : 0;
    } else {
      pDead = cfg.bridgeSide === 'LOW_SIDE' ? vsdTj * rl.diodeAvgA * share : 0;
    }
  }

  // 5) 反向恢复损耗（区分参数缺失未计入 vs 已知为 0；SVPWM 按 36 点正弦半波换流事件积分）
  const missingAppliedParams: ('Qrr' | 'Qoss')[] = [];
  const qrrRawVal = isMax ? p.qrr.max : isMin ? p.qrr.min : p.qrr.typ;
  const qrrMissing = p.qrr.srcTyp === 'missing' || qrrRawVal === null;
  const qrrBaseNc = qrrMissing ? null : qrrRawVal;
  const hotFactorUsed = isMax && tj > 50 ? Math.max(1, cfg.qrrHotFactor) : 1.0;

  let qrrScaleAvg = 0;
  let qrrEffNc = 0;
  let pRr = 0;

  if (fswActiveHz > 0 && timing.kRr > 0) {
    if (qrrMissing) {
      missingAppliedParams.push('Qrr');
      pRr = 0;
    } else if (cfg.topology === 'THREE_PHASE_SVPWM') {
      const hardCurrents = timing.threePhaseHardCurrentsA ?? [];
      let sumScale = 0;
      for (let k = 0; k < hardCurrents.length; k++) {
        const iInst = hardCurrents[k];
        if (iInst > 0) {
          sumScale += Math.sqrt(iInst / Math.max(1, p.testCondDiode.if_A));
        }
      }
      // 仅在实际发生反向恢复的非钳位硬换流载波上计入（对全周期 SVPWM_CYCLE_STEPS 均摊）
      qrrScaleAvg = hardCurrents.length > 0 ? sumScale / hardCurrents.length : 0;
      qrrEffNc = (qrrBaseNc ?? 0) * qrrScaleAvg * hotFactorUsed;
      pRr = (sumScale / SVPWM_CYCLE_STEPS) * (qrrBaseNc ?? 0) * hotFactorUsed * 1e-9 * vbus * fswActiveHz;
    } else {
      qrrScaleAvg =
        iOn > 0 ? Math.sqrt(iOn / Math.max(1, p.testCondDiode.if_A)) : 0;
      qrrEffNc = (qrrBaseNc ?? 0) * qrrScaleAvg * hotFactorUsed;
      pRr = qrrEffNc * 1e-9 * vbus * fswActiveHz * timing.kRr;
    }
  }

  // 6) 输出电容损耗（区分缺失未计入 vs 已知为 0）
  const qossRawVal = isMax ? p.qoss.max : isMin ? p.qoss.min : p.qoss.typ;
  const qossMissing = p.qoss.srcTyp === 'missing' || qossRawVal === null;
  const qossBaseNc = qossMissing ? null : qossRawVal;
  const oss = moments(p.curves?.coss_pF,vbus);
  const ossRef = moments(p.curves?.coss_pF,p.curves?.qoss_test_V ?? p.testCondDyn.vds_V);
  const ossScale = ossRef && qossBaseNc !== null ? qossBaseNc/ossRef.charge :
    isMax ? Math.max(1,cfg.maxFallback) : isMin ? Math.min(1,Math.max(0.1,cfg.minFallback)) : 1;
  const qossEffNc = oss ? oss.charge*ossScale : (qossBaseNc ?? 0)*vRatio;
  // Identical bridge pair: discharge Eoss plus complementary charge VQoss−Eoss.
  const ossEnergy = oss ? oss.energy*ossScale : undefined;
  let pOss = 0;
  if (fswActiveHz > 0 && timing.kOss > 0) {
    if (ossEnergy !== undefined && cfg.topology === 'SINGLE_SWITCH') {
      pOss = ossEnergy * 1e-9 * fswActiveHz * timing.kOss;
    } else if (qossMissing && !oss) {
      missingAppliedParams.push('Qoss');
      pOss = 0;
    } else {
      pOss = 0.5 * qossEffNc * 1e-9 * vbus * fswActiveHz * timing.kOss;
    }
  }

  // 7) 栅极驱动损耗（三相 DPWM1 钳位区间不发生 Gate 切换，按有效开关载波占比折算）
  const fswGateHz = fswActiveHz * (timing.gateSwitchFraction ?? 1);
  const qgEffC = qgEffNc * 1e-9;
  const pGateTotal = qgEffC * gd.vgsEff * fswGateHz;
  let pGateMos = 0;
  let gateMosFormula = '';
  let gateMosSubst = '';
  if (cfg.driveMode !== 'CC' && timing.commutation) {
    // Charge-weighted gate current for the same piecewise Q-V curve as gateProfile.
    const { vgsEff: drive, vthEff: th, vplEff: pl, rTotOn, rTotOff } = gd;
    const source = (qgs1Nc * (drive - th / 2) + qgs2EffNc * (drive - (th + pl) / 2)
      + qgdEffNc * (drive - pl) + qOnOverNc * (drive - pl) * 0.505) / rTotOn;
    const sink = (qOverNc * (drive + pl) / 2 + qgdEffNc * pl
      + qgs2EffNc * (pl + th) / 2 + qgs1Nc * th * 0.50005) / rTotOff;
    pGateMos = (source + sink) * gd.rgIntEff * 1e-9 * fswGateHz;
    gateMosFormula = 'P_gate_mos = Rg_int·f_sw·∮|Ig|·|dQ|，充电尾段截止于剩余压差 1%，放电尾段截止于 Vth 的 0.01%。';
    gateMosSubst = `充电/放电积分=${f(source, 3)}/${f(sink, 3)} A·nC，Rg_int=${f(gd.rgIntEff, 3)} Ω`;
  } else if (cfg.driveMode === 'CC') {
    // ∫Ig² R dt = R∫|Ig| dQ. The VCP input energy needs its actual supply voltage.
    const sink = gd.sinkLimitA;
    const meanSink = (high: number, low: number) =>
      gateRamp(high, low, gd.rTotOff, sink).meanChargeCurrent;
    const qCurrent = isSingleResistive ? qgs2RawNc : qgs2EffNc;
    const qPre = qgs1Nc + (isSingleResistive ? qCurrent : 0);
    const sinkIntegral = qOverNc * meanSink(gd.vgsEff, gd.vplEff) +
      qgdEffNc * gd.iOffEff + qPre * meanSink(isSingleResistive ? gd.vplEff : gd.vthEff, 0) +
      (isSingleResistive ? 0 : (rl ? qOffNc : qCurrent) * meanSink(gd.vplEff, gd.vthEff));
    const sourceIntegral = (qgs1Nc + qCurrent + qgdEffNc + qOnOverNc) * gd.iOnEff;
    pGateMos = (sourceIntegral + sinkIntegral) * gd.rgIntEff * 1e-9 * fswGateHz;
    gateMosFormula =
      'P_gate_total ≈ Qg_eff·Vgs·f_gate（栅极侧估算，未含 VCP 供电损耗），P_gate_mos = Rg_int·f_gate·∮|Ig|·|dQ|';
    gateMosSubst = `Qg_eff=${f(qgEffNc, 2)} nC，有效开关频=${f(fswGateHz / 1000, 2)} kHz，充电/放电 ∫|Ig|·|dQ|=${f(sourceIntegral, 3)}/${f(sinkIntegral, 3)} A·nC，P_gate_total≈${f(pGateTotal, 4)} W，P_gate_mos=${f(pGateMos, 4)} W`;
  } else {
    const frac =
      0.5 * (gd.rgIntEff / Math.max(0.1, gd.rTotOn) + gd.rgIntEff / Math.max(0.1, gd.rTotOff));
    pGateMos = pGateTotal * frac;
    gateMosFormula =
      'P_gate_total = Qg_eff·Vgs·f_gate; P_gate_mos = 0.5·P_gate_total·(Rg_int/Rtot_on + Rg_int/Rtot_off)';
    gateMosSubst = `Qg_eff=${f(qgEffNc, 2)} nC，有效开关频=${f(fswGateHz / 1000, 2)} kHz → P_gate_total=${f(pGateTotal, 4)} W; 管内分压比=${f(frac * 100, 1)}% → P_gate_mos=${f(pGateMos, 4)} W`;
  }

  // 8) 总功耗汇总（时序不可行或欠驱动时，PWM 总功耗置为 NaN）
  let pPwmTotal: number;
  if (cfg.topology === 'STATIC_SWITCH') {
    pPwmTotal = gd.vgsTooLow ? NaN : pCond;
  } else if (pwmTimingStatus === 'FAIL' || gd.vgsTooLow) {
    pPwmTotal = NaN;
  } else {
    pPwmTotal = pCond + pSw + pDead + pRr + pOss + pGateMos;
  }

  return {
    drive: gd,
    ossEnergy,
    millerWeight:
      millerEdge.weightSource === 'crss'
        ? isSingleResistive
          ? millerEdge.resistiveWeight
          : millerEdge.weight
        : undefined,
    millerEdge,
    onEdge,
    offEdge,
    currentFallbackReason,
    svpwmModelSummary,
    currentModel: [onEdge, offEdge].some(Boolean)
      ? [onEdge, offEdge].map((edge) => edge?.modelLabel ?? '平方根缩放').join(' / ')
      : undefined,
    iOn,
    iOff,
    rl, qOffNc, qOnOverNc,
    dutyCmd,
    timing,
    tDelayOnNs,
    tDelayOffNs,
    tRiNs,
    tFvNs,
    tRvNs,
    tFiNs,
    tOnNs,
    tOffNs,
    tOnBudgetNs,
    tOffBudgetNs,
    pwmTimingStatus,
    pwmTimingMessage,
    pCond,
    pSwVoltage,
    pSwCurrent,
    pSw,
    pDead,
    pRr,
    pOss,
    pGateTotal,
    pGateMos,
    pPwmTotal,
    pBypass,
    missingAppliedParams,
    qgs1Nc,
    qOverNc,
    qgdRawNc,
    qgdEffNc,
    qgs2RawNc,
    qgs2EffNc,
    vRatio,
    iRatioQgs2,
    qrrBaseNc,
    qrrEffNc,
    qrrScaleAvg,
    hotFactorUsed,
    qossBaseNc,
    qossEffNc,
    qgBaseNc,
    qgEffNc,
    vsd25,
    vsdTj,
    gateMosFormula,
    gateMosSubst,
    svpwmIntegralUsed,
  };
}

export function buildHalfBridgeDutyCandidates(
  dMin: number,
  dMax: number,
  periodNs: number,
  requestedDeadNs: number,
): number[] {
  const lo = Math.min(1, Math.max(0, Math.min(dMin, dMax)));
  const hi = Math.min(1, Math.max(0, Math.max(dMin, dMax)));
  if (hi - lo <= 1e-9) return [lo];

  const raw: number[] = [lo, hi];
  const pushInRange = (d: number) => {
    if (Number.isFinite(d) && d >= lo - 1e-9 && d <= hi + 1e-9) {
      raw.push(Math.min(hi, Math.max(lo, d)));
    }
  };

  pushInRange(0);
  pushInRange(0.5);
  pushInRange(1);

  if (Number.isFinite(periodNs) && periodNs > 0) {
    const dSet = Math.max(0, requestedDeadNs) / periodNs;
    const nudges = [-1e-4, 0, 1e-4];
    for (const dn of nudges) {
      pushInRange(0.5 + dn);
      if (dSet > 0 && dSet < 0.5) {
        pushInRange(dSet + dn);
        pushInRange(1 - dSet + dn);
      }
    }
  }

  const steps = 24;
  for (let i = 1; i < steps; i++) {
    raw.push(lo + ((hi - lo) * i) / steps);
  }

  const unique: number[] = [];
  for (const d of raw) {
    const clamped = Math.min(1, Math.max(0, d));
    if (!unique.some((u) => Math.abs(u - clamped) < 1e-7)) {
      unique.push(clamped);
    }
  }
  return unique.sort((a, b) => a - b);
}

/**
 * 为 WCCA Max 通道求解占空比区间 [D_min, D_max] 内的候选工况（静态端点 + 临界可行 PWM 点），
 * 同时检测区间内是否存在窄脉冲不可行子区间。
 */
function solveMaxDutyCandidates(
  p: ResolvedMosParams,
  cfg: OperatingConfig,
  tj: number,
  vbus: number,
  iloadInput: number,
  nPar: number,
  imbalance: number,
  iPerMosLoad: number,
  fswHz: number,
  tdeadNs: number,
  gd: GateDriveResult,
  rdsOhm: number,
): {
  selected: SinglePointEval;
  hasInfeasibleInRange: boolean;
  infeasibleReason: string | null;
  feasibleMaxPowerW: number | null;
  feasibleMaxDutyPct: number | null;
  feasibleMaxNote: string | null;
} {
  const dMin = Math.min(1, Math.max(0, Math.min(cfg.dutyPct.min, cfg.dutyPct.max) / 100));
  const dMax = Math.min(1, Math.max(0, Math.max(cfg.dutyPct.min, cfg.dutyPct.max) / 100));
  const isHsSide = cfg.topology === 'SINGLE_SWITCH' || cfg.bridgeSide === 'HIGH_SIDE';
  const defaultDuty = isHsSide ? dMax : dMin;

  // 若无 PWM 频率、欠驱或 0mA，直接求值；注意欠驱/0mA 时若占空比区间含活动 PWM，须在活动 PWM 点求值以免静态端点掩盖 P_sw=NaN
  if (
    fswHz <= 0 ||
    gd.vgsTooLow ||
    gd.zeroDriveCurrent ||
    (cfg.topology !== 'SINGLE_SWITCH' && cfg.topology !== 'HALF_BRIDGE_SYNC')
  ) {
    let evalDuty = defaultDuty;
    if (
      fswHz > 0 &&
      (gd.vgsTooLow || gd.zeroDriveCurrent) &&
      (cfg.topology === 'SINGLE_SWITCH' || cfg.topology === 'HALF_BRIDGE_SYNC')
    ) {
      if (cfg.topology === 'HALF_BRIDGE_SYNC') {
        const periodNs = 1e9 / fswHz;
        const probeCandidates = buildHalfBridgeDutyCandidates(dMin, dMax, periodNs, tdeadNs);
        const activeDuty = probeCandidates.find((d) => {
          const bt = resolveHalfBridgeTiming(periodNs, d, tdeadNs);
          return isHsSide ? bt.hsHasPwmEdges : bt.lsHasPwmEdges;
        });
        if (activeDuty !== undefined) {
          evalDuty = activeDuty;
        }
      } else {
        if (dMax > 1e-6 && dMin < 1 - 1e-6) {
          evalDuty = 0.5 * (Math.max(dMin, 0) + Math.min(dMax, 1));
        }
      }
    }
    const res = evaluateOperatingPoint(
      p,
      cfg,
      'max',
      tj,
      vbus,
      iloadInput,
      nPar,
      imbalance,
      iPerMosLoad,
      fswHz,
      evalDuty,
      tdeadNs,
      gd,
      rdsOhm,
    );
    return {
      selected: res,
      hasInfeasibleInRange: res.pwmTimingStatus === 'FAIL',
      infeasibleReason: res.pwmTimingStatus === 'FAIL' ? res.pwmTimingMessage : null,
      feasibleMaxPowerW: null,
      feasibleMaxDutyPct: null,
      feasibleMaxNote: null,
    };
  }

  const periodNs = 1e9 / fswHz;
  // 用中间点 (D=0.5, dead=0) 探测本管在当前驱动与负载下的开关总时间预算 (tOnBudgetNs, tOffBudgetNs)，
  // 避免大死区在 D=0.5 处触发双侧吞脉冲导致预算为 0
  const probe = evaluateOperatingPoint(
    p,
    cfg,
    'max',
    tj,
    vbus,
    iloadInput,
    nPar,
    imbalance,
    iPerMosLoad,
    fswHz,
    0.5,
    cfg.topology === 'HALF_BRIDGE_SYNC' ? 0 : tdeadNs,
    gd,
    rdsOhm,
  );

  if (probe.timing.periodDeadExceeded) {
    return {
      selected: probe,
      hasInfeasibleInRange: true,
      infeasibleReason: probe.pwmTimingMessage,
      feasibleMaxPowerW: null,
      feasibleMaxDutyPct: null,
      feasibleMaxNote: null,
    };
  }

  const tOnBudget = probe.tOnBudgetNs;
  const tOffBudget = probe.tOffBudgetNs;
  const candidateDuties: number[] = [];
  let hasInfeasibleInRange = false;
  let infeasibleReason: string | null = null;

  if (cfg.topology === 'SINGLE_SWITCH') {
    const dFeasLow = tOnBudget / periodNs;
    const dFeasHigh = 1 - tOffBudget / periodNs;
    const pwmFeasibleWindowExists =
      Number.isFinite(dFeasLow) &&
      Number.isFinite(dFeasHigh) &&
      dFeasLow <= dFeasHigh + 1e-9 &&
      tOnBudget + tOffBudget <= periodNs + 1e-6;

    // 1. 静态端点（仅当端点处于 [dMin, dMax] 内）
    if (dMin <= 1e-6) candidateDuties.push(0);
    if (dMax >= 1 - 1e-6) candidateDuties.push(1);

    // 2. 检查 [dMin, dMax] 内的活动 PWM 子区间 (0, 1) 是否含不可行窄脉冲
    const hasInteriorPwm = dMax > 1e-6 && dMin < 1 - 1e-6;
    if (hasInteriorPwm) {
      if (!pwmFeasibleWindowExists) {
        hasInfeasibleInRange = true;
        infeasibleReason = `驱动开关总耗时 (${f((tOnBudget + tOffBudget) / 1000, 2)}µs) 超出开关周期 (${f(periodNs / 1000, 2)}µs)，无可行 PWM 占空比`;
      } else {
        const eps = 1e-5;
        const lowInfeas = dMin < dFeasLow - eps;
        const highInfeas = dMax > dFeasHigh + eps;
        if (lowInfeas || highInfeas) {
          hasInfeasibleInRange = true;
          const badSegs: string[] = [];
          if (lowInfeas) {
            badSegs.push(
              `(${f(Math.max(0, dMin) * 100, 2)}%, ${f(Math.min(dMax, dFeasLow) * 100, 2)}%) 窄开通脉冲 < ${f(tOnBudget / 1000, 2)}µs`,
            );
          }
          if (highInfeas) {
            badSegs.push(
              `(${f(Math.max(dMin, dFeasHigh) * 100, 2)}%, ${f(Math.min(1, dMax) * 100, 2)}%) 窄关断脉冲 < ${f(tOffBudget / 1000, 2)}µs`,
            );
          }
          infeasibleReason = `占空比容差 [${f(dMin * 100, 1)}%, ${f(dMax * 100, 1)}%] 包含不可行窄脉冲区间：${badSegs.join('；')}`;
        }

        const pwmLo = Math.max(dMin, dFeasLow);
        const pwmHi = Math.min(dMax, dFeasHigh);
        if (pwmLo <= pwmHi + 1e-9 && pwmHi > 1e-6 && pwmLo < 1 - 1e-6) {
          candidateDuties.push(pwmLo);
          if (Math.abs(pwmHi - pwmLo) > 1e-6) candidateDuties.push(pwmHi);
        }
      }
    }
  } else {
    // HALF_BRIDGE_SYNC：死区按 min(D, 1-D)·T 自动限幅；分别处理互补区与单侧 PWM（对侧吞脉冲）区
    candidateDuties.push(...buildHalfBridgeDutyCandidates(dMin, dMax, periodNs, tdeadNs));

    const dSet = Math.max(0, tdeadNs) / periodNs;
    const oppSide: BridgeSide = cfg.bridgeSide === 'LOW_SIDE' ? 'HIGH_SIDE' : 'LOW_SIDE';
    const fast = calcGateCurrents(p, cfg, 'fastTurnOn', oppSide, tj);
    const gdFast = currentEdge(p,fast,vbus,tj,iPerMosLoad,cfg.driveMode === 'CC')?.drive ?? fast;
    const qgs1MinNc = Math.max(0, (p.qgs.min ?? 0) - (p.qgs2.min ?? 0));
    const tdOnFastCalc =
      gdFast.iOnDelayEff > 0 && qgs1MinNc > 0 ? qgs1MinNc / gdFast.iOnDelayEff : NaN;
    const oppTurnOnDelayNs =
      Number.isFinite(tdOnFastCalc) && tdOnFastCalc > 0 ? tdOnFastCalc : p.tdOn.min ?? 0;

    // 1) 互补区 (dSet, 1 - dSet)（仅当 dSet < 0.5）
    if (dSet < 0.5 - 1e-9) {
      const compLo = Math.max(dMin, dSet);
      const compHi = Math.min(dMax, 1 - dSet);
      const hasInteriorComp = dMax > dSet + 1e-9 && dMin < 1 - dSet - 1e-9;
      if (hasInteriorComp) {
        const deadTurnOffBudgetNs = tdeadNs + oppTurnOnDelayNs;
        const deadShootThrough = tOffBudget > deadTurnOffBudgetNs + 1e-4;
        const dFeasLow = isHsSide
          ? dSet + tOnBudget / periodNs
          : Math.max(dSet + 1e-5, Math.max(0, tOffBudget - tdeadNs) / periodNs);
        const dFeasHigh = isHsSide
          ? Math.min(1 - dSet - 1e-5, 1 + dSet - tOffBudget / periodNs)
          : 1 - dSet - tOnBudget / periodNs;
        const compFeasible =
          !deadShootThrough &&
          Number.isFinite(dFeasLow) &&
          Number.isFinite(dFeasHigh) &&
          dFeasLow <= dFeasHigh + 1e-9 &&
          tOnBudget + tOffBudget <= periodNs + 1e-6;

        if (!compFeasible) {
          hasInfeasibleInRange = true;
          infeasibleReason = deadShootThrough
            ? `关断总耗时 (${f(tOffBudget / 1000, 2)}µs) 超出死区加对管开通延时 (${f(deadTurnOffBudgetNs / 1000, 2)}µs)，发生桥臂硬直通，无可行互补 PWM 占空比`
            : `驱动开关总耗时 (${f((tOnBudget + tOffBudget) / 1000, 2)}µs) 超出开关周期 (${f(periodNs / 1000, 2)}µs)，无可行 PWM 占空比`;
        } else {
          const eps = 1e-5;
          const lowInfeas = compLo < dFeasLow - eps;
          const highInfeas = compHi > dFeasHigh + eps;
          if (lowInfeas || highInfeas) {
            hasInfeasibleInRange = true;
            const badSegs: string[] = [];
            if (lowInfeas) {
              badSegs.push(`(${f(compLo * 100, 2)}%, ${f(Math.min(compHi, dFeasLow) * 100, 2)}%)`);
            }
            if (highInfeas) {
              badSegs.push(`(${f(Math.max(compLo, dFeasHigh) * 100, 2)}%, ${f(compHi * 100, 2)}%)`);
            }
            infeasibleReason = `占空比容差 [${f(dMin * 100, 1)}%, ${f(dMax * 100, 1)}%] 内存在半桥不可行窄脉冲区：${badSegs.join('、')}`;
          }
          const pwmLo = Math.max(compLo, dFeasLow);
          const pwmHi = Math.min(compHi, dFeasHigh);
          if (pwmLo <= pwmHi + 1e-9) {
            candidateDuties.push(pwmLo);
            if (Math.abs(pwmHi - pwmLo) > 1e-6) candidateDuties.push(pwmHi);
          }
        }
      }
    }

    // 2) 低边吞脉冲、高边单侧 PWM 区 (max(0.5, 1 - dSet), 1)
    if (isHsSide) {
      const lsRegLo = Math.max(0.5, 1 - dSet);
      const regLo = Math.max(dMin, lsRegLo);
      const regHi = Math.min(dMax, 1);
      const hasSingleHsPwm = regHi > lsRegLo + 1e-9 && regLo < 1 - 1e-9;
      if (hasSingleHsPwm) {
        const dHsMin = 0.5 + tOnBudget / (2 * periodNs);
        const dHsMax = 1 - tOffBudget / (2 * periodNs);
        if (dHsMin > dHsMax + 1e-9 || tOnBudget + tOffBudget > periodNs + 1e-6) {
          hasInfeasibleInRange = true;
          infeasibleReason =
            infeasibleReason ??
            `单侧高边 PWM 开关总耗时 (${f((tOnBudget + tOffBudget) / 1000, 2)}µs) 超出周期 (${f(periodNs / 1000, 2)}µs)`;
        } else {
          const eps = 1e-5;
          const activeLo = regLo <= 0.5 + 1e-9 ? 0.5 + eps : regLo;
          const activeHi = regHi >= 1 - 1e-9 ? 1 - eps : regHi;
          if (activeLo < dHsMin - eps || activeHi > dHsMax + eps) {
            hasInfeasibleInRange = true;
            infeasibleReason =
              infeasibleReason ??
              `占空比容差 [${f(dMin * 100, 1)}%, ${f(dMax * 100, 1)}%] 在单侧高边 PWM 区包含不可行窄脉冲`;
          }
          const pwmLo = Math.max(regLo, dHsMin);
          const pwmHi = Math.min(regHi, dHsMax);
          if (pwmLo <= pwmHi + 1e-9 && pwmLo < 1 - 1e-6 && pwmHi > 0.5 + 1e-6) {
            candidateDuties.push(pwmLo);
            if (Math.abs(pwmHi - pwmLo) > 1e-6) candidateDuties.push(pwmHi);
          }
        }
      }
    } else {
      // 3) 高边吞脉冲、低边单侧 PWM 区 (0, min(0.5, dSet))
      const hsRegHi = Math.min(0.5, dSet);
      const regLo = Math.max(dMin, 0);
      const regHi = Math.min(dMax, hsRegHi);
      const hasSingleLsPwm = regLo < hsRegHi - 1e-9 && regHi > 1e-9;
      if (hasSingleLsPwm) {
        const dLsMin = tOffBudget / (2 * periodNs);
        const dLsMax = 0.5 - tOnBudget / (2 * periodNs);
        if (dLsMin > dLsMax + 1e-9 || tOnBudget + tOffBudget > periodNs + 1e-6) {
          hasInfeasibleInRange = true;
          infeasibleReason =
            infeasibleReason ??
            `单侧低边 PWM 开关总耗时 (${f((tOnBudget + tOffBudget) / 1000, 2)}µs) 超出周期 (${f(periodNs / 1000, 2)}µs)`;
        } else {
          const eps = 1e-5;
          const activeLo = regLo <= 1e-9 ? eps : regLo;
          const activeHi = regHi >= 0.5 - 1e-9 ? 0.5 - eps : regHi;
          if (activeLo < dLsMin - eps || activeHi > dLsMax + eps) {
            hasInfeasibleInRange = true;
            infeasibleReason =
              infeasibleReason ??
              `占空比容差 [${f(dMin * 100, 1)}%, ${f(dMax * 100, 1)}%] 在单侧低边 PWM 区包含不可行窄脉冲`;
          }
          const pwmLo = Math.max(regLo, dLsMin);
          const pwmHi = Math.min(regHi, dLsMax);
          if (pwmLo <= pwmHi + 1e-9 && pwmLo > 1e-6 && pwmHi < 0.5 - 1e-6) {
            candidateDuties.push(pwmLo);
            if (Math.abs(pwmHi - pwmLo) > 1e-6) candidateDuties.push(pwmHi);
          }
        }
      }
    }
  }

  // 去重并评估全部可行候选工况，找出最大可行功耗点
  const uniqueDuties: number[] = [];
  for (const d of candidateDuties) {
    const clamped = Math.min(1, Math.max(0, d));
    if (!uniqueDuties.some((u) => Math.abs(u - clamped) < 1e-6)) {
      uniqueDuties.push(clamped);
    }
  }

  let bestFeasible: SinglePointEval | null = null;
  for (const d of uniqueDuties) {
    const ev = evaluateOperatingPoint(
      p,
      cfg,
      'max',
      tj,
      vbus,
      iloadInput,
      nPar,
      imbalance,
      iPerMosLoad,
      fswHz,
      d,
      tdeadNs,
      gd,
      rdsOhm,
    );
    if (ev.pwmTimingStatus === 'FAIL') {
      hasInfeasibleInRange = true;
      infeasibleReason = infeasibleReason ?? ev.pwmTimingMessage;
    } else if (Number.isFinite(ev.pPwmTotal)) {
      if (!bestFeasible || ev.pPwmTotal > bestFeasible.pPwmTotal) {
        bestFeasible = ev;
      }
    }
  }

  if (!hasInfeasibleInRange && bestFeasible) {
    return {
      selected: bestFeasible,
      hasInfeasibleInRange: false,
      infeasibleReason: null,
      feasibleMaxPowerW: bestFeasible.pPwmTotal,
      feasibleMaxDutyPct: bestFeasible.dutyCmd * 100,
      feasibleMaxNote: null,
    };
  }

  // 存在不可行工况：WCCA Max 判 FAIL（pSw / pPwmTotal 置 NaN），若区间内有可行工况则另列最大可行功耗
  const fallbackEval =
    bestFeasible ??
    evaluateOperatingPoint(
      p,
      cfg,
      'max',
      tj,
      vbus,
      iloadInput,
      nPar,
      imbalance,
      iPerMosLoad,
      fswHz,
      defaultDuty,
      tdeadNs,
      gd,
      rdsOhm,
    );

  const feasibleMaxPowerW =
    bestFeasible && Number.isFinite(bestFeasible.pPwmTotal)
      ? bestFeasible.pPwmTotal
      : null;
  const feasibleMaxDutyPct =
    bestFeasible && Number.isFinite(bestFeasible.pPwmTotal)
      ? bestFeasible.dutyCmd * 100
      : null;
  const feasibleMaxNote =
    feasibleMaxPowerW !== null && feasibleMaxDutyPct !== null
      ? `可行工况最大功耗 = ${f(feasibleMaxPowerW, 3)} W (@ 指令D = ${f(feasibleMaxDutyPct, 2)}%${bestFeasible?.timing.hasPwmEdges ? '，临界可行 PWM' : '，静态端点'})；因容差区间含不可行窄脉冲，WCCA 仍判 FAIL`
      : null;

  const failedSelected: SinglePointEval = {
    ...fallbackEval,
    pwmTimingStatus: 'FAIL',
    pwmTimingMessage: infeasibleReason || fallbackEval.pwmTimingMessage,
    pSwVoltage: NaN,
    pSwCurrent: NaN,
    pSw: NaN,
    pPwmTotal: NaN,
  };

  return {
    selected: failedSelected,
    hasInfeasibleInRange: true,
    infeasibleReason,
    feasibleMaxPowerW,
    feasibleMaxDutyPct,
    feasibleMaxNote,
  };
}

export function solveSingleChannel(
  mos: MosfetDevice,
  p: ResolvedMosParams,
  cfg: OperatingConfig,
  iloadOverride: number | null,
  channel: EvalChannel,
): ChannelResult {
  const isMax = channel === 'max';
  const isMin = channel === 'min';
  const pmos = isPmosDevice(mos);
  const pmosBlockedPwm = pmos && cfg.topology !== 'STATIC_SWITCH';
  const effectiveCfg: OperatingConfig = pmosBlockedPwm
    ? { ...cfg, topology: 'STATIC_SWITCH', fswKhz: 0 }
    : cfg;

  const tj = isMax ? effectiveCfg.tj.max : isMin ? effectiveCfg.tj.min : effectiveCfg.tj.typ;
  const vbus = isMax ? effectiveCfg.vbus.max : isMin ? effectiveCfg.vbus.min : effectiveCfg.vbus.typ;
  let iloadInput =
    iloadOverride !== null
      ? Math.max(0, iloadOverride)
      : Math.max(0, isMax ? effectiveCfg.iload.max : isMin ? effectiveCfg.iload.min : effectiveCfg.iload.typ);

  const fswHz = effectiveCfg.topology === 'STATIC_SWITCH' ? 0 : Math.max(0, effectiveCfg.fswKhz) * 1000;
  const fswKhzEff = fswHz / 1000;

  const tdeadUsedNs = Math.max(
    0,
    isMax ? effectiveCfg.tdeadNs.max : isMin ? effectiveCfg.tdeadNs.min : effectiveCfg.tdeadNs.typ,
  );

  const nPar = Math.max(1, Math.round(effectiveCfg.parallelCount || 1));
  const imbalance = nPar > 1 && isMax ? Math.max(1, effectiveCfg.parallelImbalance || 1.1) : 1;
  let iPerMosLoad = (iloadInput / nPar) * imbalance;
  let iNominalPerMos = iloadInput / nPar;

  let gd = calcGateCurrents(
    p,
    effectiveCfg,
    isMax ? 'maxLoss' : isMin ? 'minLoss' : 'typ',
    undefined,
    tj,
  );

  // 1. Rds(on) 先按每条记录的 k(Tj)/k(T_test) 补温到目标 Tj，再按 |Vgs| 插值
  const rdsObj = interpRdsAtTjMOhm(
    mos.static_params.rds_on_table,
    mos.static_params.rds_temp_curve,
    gd.vgsEff,
    tj,
    channel,
    effectiveCfg.maxFallback,
    effectiveCfg.minFallback,
  );
  const rdsOhm = rdsObj.mOhmAtTj * 1e-3;
  const vdsOnDropV = Number.isFinite(rdsOhm) ? iPerMosLoad * rdsOhm : NaN;

  // 2. 确定当前通道占空比并求解单管功耗（Max 通道对有占空比的 PWM 拓扑比较静态端点与可行 PWM 候选点）
  let ev: SinglePointEval;
  let feasibleMaxPowerW: number | null = null;
  let feasibleMaxDutyPct: number | null = null;
  let feasibleMaxNote: string | null = null;

  if (usesRl(effectiveCfg)) {
    const bridge = cfg.topology==='HALF_BRIDGE_SYNC';
    const params: RlInput = {
      resistanceOhm: cfg.loadRMilliohm/1000, inductanceH: cfg.loadLUh*1e-6,
      busV: vbus, frequencyHz: fswHz, deadNs: tdeadUsedNs, bridge,
      switchOhm: rdsOhm/nPar, duty: cfg.dutyPct.typ/100,
      diodeV: Math.max(0.25,(p.vsd[channel] ?? 0.9)+p.vsdTc*(tj-25)/1000),
    };
    const scan = iloadOverride !== null;
    const at = (duty: number) => {
      const cycle = solveRl({ ...params, duty });
      return evaluateOperatingPoint(p,cfg,channel,tj,vbus,cycle.averageA,nPar,imbalance,
        cycle.averageA*imbalance/nPar,fswHz,duty,tdeadUsedNs,gd,rdsOhm,cycle,scan);
    };
    if (scan) {
      ev = at(dutyForCurrent(params,iloadInput));
      if (Math.abs(ev.rl!.averageA-iloadInput)>1e-5*Math.max(1,iloadInput)) {
        ev.pwmTimingStatus='FAIL';
        ev.pwmTimingMessage='RL 目标平均电流超出可达范围。';
        ev.pPwmTotal=ev.pSw=ev.pSwVoltage=ev.pSwCurrent=ev.pBypass=NaN;
      }
    } else if (channel==='typ' || cfg.dutyPct.min===cfg.dutyPct.max) {
      ev = at(cfg.dutyPct[channel]/100);
    } else {
      // Duty changes both current and conduction time. Low-side I²R can peak
      // inside the interval. Probe transition boundaries including dead-time clamping edges.
      const lo = Math.min(cfg.dutyPct.min,cfg.dutyPct.max)/100;
      const hi = Math.max(cfg.dutyPct.min,cfg.dutyPct.max)/100;
      const step = (hi-lo)/32;
      const ds = bridge && fswHz > 0
        ? buildHalfBridgeDutyCandidates(lo, hi, 1e9 / fswHz, tdeadUsedNs)
        : Array.from({length:33},(_,i)=>i===32 ? hi : lo+i*step);
      const points = ds.map(at);
      const invalid = points.find(v=>v.pwmTimingStatus==='FAIL');
      const better = (a: SinglePointEval,b: SinglePointEval) =>
        (isMax ? a.pPwmTotal>b.pPwmTotal : a.pPwmTotal<b.pPwmTotal) ? a : b;
      const feasible = points.filter(v=>Number.isFinite(v.pPwmTotal));
      ev = feasible.length ? feasible.reduce(better) : points[0];
      if (invalid && isMax) ev = invalid;
      else if (!invalid) {
        for (let delta=step/2; delta>1e-7; delta/=2) {
          const mid = ev.dutyCmd;
          for (const d of [mid-delta,mid+delta]) if (d>lo && d<hi) ev=better(ev,at(d));
        }
      }
    }
    iloadInput=ev.rl!.averageA;
    iNominalPerMos=iloadInput/nPar;
    iPerMosLoad=iNominalPerMos*imbalance;
  } else if (
    isMax &&
    (effectiveCfg.topology === 'SINGLE_SWITCH' || effectiveCfg.topology === 'HALF_BRIDGE_SYNC')
  ) {
    const solved = solveMaxDutyCandidates(
      p,
      effectiveCfg,
      tj,
      vbus,
      iloadInput,
      nPar,
      imbalance,
      iPerMosLoad,
      fswHz,
      tdeadUsedNs,
      gd,
      rdsOhm,
    );
    ev = solved.selected;
    feasibleMaxPowerW = solved.feasibleMaxPowerW;
    feasibleMaxDutyPct = solved.feasibleMaxDutyPct;
    feasibleMaxNote = solved.feasibleMaxNote;
  } else {
    const invertDutyForLs =
      effectiveCfg.topology === 'HALF_BRIDGE_SYNC' && effectiveCfg.bridgeSide === 'LOW_SIDE';
    const dutyUsedPct =
      effectiveCfg.topology === 'STATIC_SWITCH'
        ? 100
        : invertDutyForLs
          ? isMax
            ? effectiveCfg.dutyPct.min
            : isMin
              ? effectiveCfg.dutyPct.max
              : effectiveCfg.dutyPct.typ
          : isMax
            ? effectiveCfg.dutyPct.max
            : isMin
              ? effectiveCfg.dutyPct.min
              : effectiveCfg.dutyPct.typ;
    const dutyCmd = Math.min(1, Math.max(0, dutyUsedPct / 100));
    ev = evaluateOperatingPoint(
      p,
      effectiveCfg,
      channel,
      tj,
      vbus,
      iloadInput,
      nPar,
      imbalance,
      iPerMosLoad,
      fswHz,
      dutyCmd,
      tdeadUsedNs,
      gd,
      rdsOhm,
    );
  }

  // 3. 并联标称均流整路功耗：用 I_load / N_par 调用同一套损耗公式，再乘 N_par（完全不受偏流系数影响）
  let pBypassCluster: number;
  let pPwmCluster: number;
  let nomRef: SinglePointEval = ev;
  if (nPar === 1) {
    pBypassCluster = ev.pBypass;
    pPwmCluster = pmosBlockedPwm ? NaN : ev.pPwmTotal;
  } else {
    const nomEval = evaluateOperatingPoint(
      p,
      effectiveCfg,
      channel,
      tj,
      vbus,
      iloadInput,
      nPar,
      1.0,
      iNominalPerMos,
      fswHz,
      ev.dutyCmd,
      tdeadUsedNs,
      gd,
      rdsOhm,
      ev.rl,
      iloadOverride !== null,
    );
    nomRef = nomEval;
    pBypassCluster = Number.isFinite(ev.pBypass) ? nPar * nomEval.pBypass : NaN;
    pPwmCluster =
      pmosBlockedPwm || ev.pwmTimingStatus === 'FAIL' || nomEval.pwmTimingStatus === 'FAIL'
        ? NaN
        : nPar * nomEval.pPwmTotal;
  }
  gd = ev.drive;
  const pGateCluster = pmosBlockedPwm ? NaN : nPar * nomRef.pGateTotal;
  const asymThreePhase =
    effectiveCfg.topology === 'THREE_PHASE_SVPWM' &&
    !pmosBlockedPwm &&
    hasAsymmetricBridgeGateDrive(effectiveCfg);
  let oppNomRef: SinglePointEval = nomRef;
  let oppPwmCluster = pPwmCluster;
  let oppGateCluster = pGateCluster;
  if (asymThreePhase) {
    const oppSide: BridgeSide =
      effectiveCfg.bridgeSide === 'LOW_SIDE' ? 'HIGH_SIDE' : 'LOW_SIDE';
    const oppCfg: OperatingConfig = { ...effectiveCfg, bridgeSide: oppSide };
    const oppGd = calcGateCurrents(
      p,
      oppCfg,
      isMax ? 'maxLoss' : isMin ? 'minLoss' : 'typ',
      oppSide,
      tj,
    );
    oppNomRef = evaluateOperatingPoint(
      p,
      oppCfg,
      channel,
      tj,
      vbus,
      iloadInput,
      nPar,
      1.0,
      iNominalPerMos,
      fswHz,
      ev.dutyCmd,
      tdeadUsedNs,
      oppGd,
      rdsOhm,
      ev.rl,
      iloadOverride !== null,
    );
    oppPwmCluster =
      ev.pwmTimingStatus === 'FAIL' || oppNomRef.pwmTimingStatus === 'FAIL'
        ? NaN
        : nPar * oppNomRef.pPwmTotal;
    oppGateCluster = nPar * oppNomRef.pGateTotal;
  }
  const invValid =
    effectiveCfg.topology === 'THREE_PHASE_SVPWM' &&
    !pmosBlockedPwm &&
    Number.isFinite(pPwmCluster) &&
    Number.isFinite(oppPwmCluster);
  const sum3Pair = (a: number, b: number) =>
    invValid && Number.isFinite(a) && Number.isFinite(b) ? 3 * nPar * (a + b) : NaN;
  const inverterSummary: ThreePhaseInverterSummary | undefined =
    effectiveCfg.topology === 'THREE_PHASE_SVPWM' && !pmosBlockedPwm
      ? {
          mosCountTotal: 6 * nPar,
          parallelCount: nPar,
          pSingleMosW: pmosBlockedPwm ? NaN : ev.pPwmTotal,
          pPositionW: pPwmCluster,
          pPhaseLegW: invValid ? pPwmCluster + oppPwmCluster : NaN,
          pInverterTotalW: invValid ? 3 * (pPwmCluster + oppPwmCluster) : NaN,
          pInverterGateTotalW:
            Number.isFinite(pGateCluster) && Number.isFinite(oppGateCluster)
              ? 3 * (pGateCluster + oppGateCluster)
              : NaN,
          partsTotal: {
            pCond: sum3Pair(nomRef.pCond, oppNomRef.pCond),
            pSw: sum3Pair(nomRef.pSw, oppNomRef.pSw),
            pSwVoltage: sum3Pair(nomRef.pSwVoltage, oppNomRef.pSwVoltage),
            pSwCurrent: sum3Pair(nomRef.pSwCurrent, oppNomRef.pSwCurrent),
            pDead: sum3Pair(nomRef.pDead, oppNomRef.pDead),
            pRr: sum3Pair(nomRef.pRr, oppNomRef.pRr),
            pOss: sum3Pair(nomRef.pOss, oppNomRef.pOss),
            pGateMos: sum3Pair(nomRef.pGateMos, oppNomRef.pGateMos),
          },
        }
      : undefined;

  // 4. 构建 10 步完整校核追踪（与实际计算严格同源）
  const chTag = isMax ? 'Max 最劣 WCCA' : isMin ? 'Min 最小功耗' : 'Typ 典型值';
  const dutyUsedPct = ev.dutyCmd * 100;
  const fswActiveKhz = ev.timing.hasPwmEdges ? fswKhzEff : 0;
  const isSingleResistive =
    cfg.topology === 'SINGLE_SWITCH' && cfg.singleSwitchLoadType === 'RESISTIVE';

  const step1Notes: string[] = [];
  const bypassCurrent = ev.rl && iloadOverride===null ? ev.rl.dcA*imbalance/nPar : iPerMosLoad;
  if (ev.rl) step1Notes.push('RL 按理想 PWM 有效窗口求周期稳态。开关沿使用换流点电流，续流压降用本管 Vsd 近似。Min/Max 在占空比容差内采样寻优。');
  if (nPar > 1) {
    step1Notes.push(
      `共 ${nPar} 颗并联；单管 Max 按 ×${f(imbalance, 2)} 偏流电流 (${f(iPerMosLoad, 2)}A) 评估，整路总功耗按标称均流 I_load/N (${f(iNominalPerMos, 2)}A) 独立调用同公式再 ×${nPar}。`,
    );
  }
  if (feasibleMaxNote) {
    step1Notes.push(feasibleMaxNote);
  }
  if (ev.timing.pulseSwallowed !== 'NONE') {
    step1Notes.push(ev.pwmTimingMessage);
  }

  const step2Notes: string[] = [];
  if (gd.vthSourceDesc) {
    step2Notes.push(
      `Vth 使用 ${gd.vthCornerUsed ?? channel} 列，来源：${gd.vthSourceDesc}（当前生效 Vth=${f(gd.vthEff, 3)} V，Vpl=${f(gd.vplEff, 3)} V）。`,
    );
  }
  if (ev.onEdge && Math.abs(ev.onEdge.workPlateauDeltaV) > 1e-6) {
    step2Notes.push(
      `gate_charge_sets 多组 Vds 平台偏移 ${ev.onEdge.workPlateauDeltaV >= 0 ? '+' : '−'}${f(Math.abs(ev.onEdge.workPlateauDeltaV * 1000), 0)} mV 已计入动态 Vpl 与欠驱校核。`,
    );
  }

  const step5Notes: string[] = [];
  const refEdge = ev.onEdge ?? ev.offEdge;
  const vCommI =
    ev.svpwmIntegralUsed ||
    (cfg.topology === 'HALF_BRIDGE_SYNC' && cfg.bridgeSide === 'HIGH_SIDE' && !!ev.timing.commutation)
      ? vbus + ev.vsdTj
      : vbus;
  const iOnDisplay = ev.svpwmIntegralUsed ? ev.timing.iSwAvg : ev.iOn;
  const iOffDisplay = ev.svpwmIntegralUsed ? ev.timing.iSwAvg : ev.iOff;
  if (ev.timing.hasPwmEdges) {
    step5Notes.push(
      `米勒电压沿：Qgd 电荷比来源 ${ev.millerEdge.chargeDetail}；电压沿系数来源 ${ev.millerEdge.weightDetail}${ev.millerEdge.weightSource === 'crss' ? '（首点以下按首值）' : ''}。`,
    );
    if (ev.millerEdge.fallbackReasons.length > 0) {
      step5Notes.push(`电压沿未启用/回退原因：${ev.millerEdge.fallbackReasons.join('；')}。`);
    }
    if (!isSingleResistive) {
      step5Notes.push(
        `Qgs2 参数来源：${p.qgs2SourceDesc ?? '默认推算'}（${channel} 通道基值 ${f(ev.qgs2RawNc, 2)} nC）。`,
      );
      if (ev.currentModel) {
        step5Notes.push(`电流沿积分曲线模型：开通/关断使用 ${ev.currentModel}（按 25°C 测试点校准）。`);
      } else {
        step5Notes.push(
          ev.currentFallbackReason
            ? `电流沿曲线未启用原因：${ev.currentFallbackReason}，Qgs2 按电流平方根缩放。`
            : '电流沿积分曲线模型：未提供转移曲线，Qgs2 按电流平方根缩放。',
        );
      }
      if (refEdge) {
        if (refEdge.refQgPlateauV != null && refEdge.refDeltaMv != null) {
          const sign = refEdge.refDeltaMv >= 0 ? '+' : '−';
          step5Notes.push(
            `转移参考 25°C / ${p.testCondDyn.id_A} A / ${f(refEdge.refTransferV, 2)} V，Qg 平台 ${f(refEdge.refQgPlateauV, 2)} V，参考差 ${sign}${f(Math.abs(refEdge.refDeltaMv), 0)} mV。已按阈值与平台两端归一化。`,
          );
        }
        if (refEdge.paddedZero) {
          step5Notes.push(
            `转移曲线起点为非零电流，已按 ${refEdge.zeroPadSource ?? '温漂系数'}（Typ 阈值）补零电流点（低电流段为线性近似）。`,
          );
        }
        for (const n of refEdge.notes) step5Notes.push(`${n}。`);
        const curFallbacks = new Set<string>(refEdge.fallbackReasons);
        if (ev.offEdge && ev.offEdge !== refEdge) {
          for (const r of ev.offEdge.fallbackReasons) curFallbacks.add(r);
        }
        if (curFallbacks.size > 0) {
          step5Notes.push(`电流沿未启用/回退原因：${[...curFallbacks].join('；')}。`);
        }
      }
      if (ev.svpwmModelSummary) {
        step5Notes.push(`${ev.svpwmModelSummary}。`);
      }
      step5Notes.push(
        `电流沿按 Id(t) 积分，平均电流系数 k_ri=${f(gd.riseWeight, 5)}、k_fi=${f(gd.fallWeight, 5)}（线性沿为 0.5）。`,
      );
    }
  }
  if (ev.pwmTimingStatus === 'FAIL') {
    step5Notes.push(ev.pwmTimingMessage);
  } else if (ev.pwmTimingStatus === 'WARN') {
    step5Notes.push(ev.pwmTimingMessage);
  } else if (!ev.timing.hasPwmEdges) {
    step5Notes.push('当前工况无 PWM 开关沿（直通、静态端点或脉冲被死区吞没），开关损耗为 0 W。');
  } else if (isMax) {
    if (cfg.driveMode === 'CC') {
      step5Notes.push(
        `VCP 充电假设下，慢关断采用 Vpl_min=${f(gd.vplEff, 2)} V 和 Vth=${f(gd.vthEff, 3)} V（${gd.vthSourceDesc ?? 'min列'}），欠驱校核仍用 Vpl_max=${f(gd.vplCheck, 2)} V。`,
      );
    }
    step5Notes.push(
      'Max 通道采用 WCCA 极端最劣因子叠加（Vbus_max × Id_max × Qgd_max × 最低 Ig_min）；已拆分电压沿 P_sw,V 与电流沿 P_sw,I 便于逐段与手算 tr/tf 对照。',
    );
  }

  const step7Notes: string[] = [];
  if (ev.missingAppliedParams.includes('Qrr')) {
    step7Notes.push('参数缺失未计入：规格书未提供 Qrr，当前按 0 W 计入，结果可能低估实际损耗！');
  }
  if (cfg.topology === 'HALF_BRIDGE_SYNC' && cfg.bridgeSide === 'HIGH_SIDE') {
    step7Notes.push('默认上下桥采用同型号 MOSFET（使用当前器件 Qrr）；若上下桥异构选型，请以对侧低边续流管的 Qrr 核对本项。');
  }
  if (ev.svpwmIntegralUsed && ev.timing.hasPwmEdges && !ev.missingAppliedParams.includes('Qrr')) {
    const tp = ev.timing.threePhaseModulation;
    step7Notes.push(
      `三相 ${tp?.mode ?? 'SVPWM'} 仅在实际发生反向恢复的非钳位硬换流载波（${SVPWM_CYCLE_STEPS}点全周期积分，硬开关载波占比 ${f((tp?.hardSwitchFraction ?? 0.5) * 100, 1)}%）计入 P_rr。`,
    );
  }

  const step8Notes: string[] = [];
  if (ev.missingAppliedParams.includes('Qoss')) {
    step8Notes.push('参数缺失未计入：规格书未提供 Qoss，当前按 0 W 计入，结果可能低估实际损耗！');
  }
  if (cfg.topology === 'HALF_BRIDGE_SYNC' && cfg.bridgeSide === 'HIGH_SIDE' && ev.timing.hasPwmEdges) {
    step8Notes.push('同步半桥高边硬开关按对称桥臂口径 k_oss=2（同时计入本管与对管输出电容能量耗散）。');
  }

  const step10Notes: string[] = [];
  if (inverterSummary && Number.isFinite(inverterSummary.pInverterTotalW)) {
    step10Notes.push(
      `三相整桥汇总（共 ${inverterSummary.mosCountTotal} 颗，标称均流）：单开关位 = ${f(inverterSummary.pPositionW, 3)} W · 单相桥臂 = ${f(inverterSummary.pPhaseLegW, 3)} W · 三相逆变器 MOS 总功耗 = ${f(inverterSummary.pInverterTotalW, 3)} W（整桥预驱栅极总功耗 = ${f(inverterSummary.pInverterGateTotalW, 4)} W）。`,
    );
  } else if (nPar > 1) {
    step10Notes.push(
      `并联 ${nPar} 颗标称均流整路 PWM 总功耗 = ${f(pPwmCluster, 3)} W（按单管 ${f(iNominalPerMos, 2)}A 同公式计算 × ${nPar}，不受偏流系数影响）；整路预驱功耗 = ${f(pGateCluster, 4)} W`,
    );
  }
  if (feasibleMaxNote) {
    step10Notes.push(feasibleMaxNote);
  }
  if (ev.missingAppliedParams.length > 0) {
    step10Notes.push(`注意：${ev.missingAppliedParams.join(' / ')} 缺失未计入，当前总功耗可能低估。`);
  }

  const qgdFormulaPart =
    ev.millerEdge.chargeSource === 'gate_charge_sets'
      ? 'Qgd_eff = Qgd × Qgd_set(Vbus)/Qgd_set(Vds_test)。'
      : ev.millerEdge.chargeSource === 'crss'
        ? 'Qgd_eff = Qgd × ∫Crss dV / ∫测试Crss dV。'
        : 'Qgd_eff = Qgd × √(Vbus/Vds_test)。';
  const kvFormulaPart =
    ev.millerEdge.weightSource === 'crss'
      ? 'kV = ∫V·Crss dV / (Vbus·∫Crss dV)'
      : isSingleResistive
        ? 'kV = 1/6（阻性线性沿）'
        : 'kV = 0.5（线性沿）';

  const steps: CalculationStep[] = [
    {
      stepNo: '步骤 1',
      category: 'current',
      title: `拓扑时序、等效电流与占空比边界 (${chTag})`,
      formula: ev.timing.topoFormula,
      substitution: ev.timing.topoSubst,
      resultText: `I_rms = ${f(ev.timing.iRms, 3)} A · D_eff = ${f(ev.timing.dutyEff * 100, 2)}%`,
      note: step1Notes.length > 0 ? step1Notes.join(' ') : undefined,
    },
    {
      stepNo: '步骤 2',
      category: 'gate',
      title: '栅极等效驱动电流、环路阻值与栅极延时 (td_on / td_off)',
      formula:
        cfg.driveMode === 'CC'
          ? 'VCP 余量充足时 Ig_on=I_source，Rg=Rg_int+Rg_ext，|Ig_off(t)|=min(I_sink,Vgs(t)/Rg)，分段 t=∫dQ/|Ig|，延时取计算值与规格书下限的较大值'
          : 'Ig_on(t)=(Vdrive−Vgs(t))/Rtot_on，|Ig_off(t)|=Vgs(t)/Rtot_off，分段 t=∫dQ/|Ig|，延时取计算值与规格书下限的较大值',
      substitution: `${gd.usedParamsDesc} → Ig_on=${f(gd.iOnEff * 1000, 2)}mA${gd.clampedOn ? '[Rg钳位]' : ''} (电流沿 ${f(gd.iOnRiEff * 1000, 2)}mA), Ig_off=${f(gd.iOffEff * 1000, 2)}mA${gd.clampedOff ? '[Rg钳位]' : ''} (电流沿 ${f(gd.iOffFiEff * 1000, 2)}mA); td_on=${f(ev.tDelayOnNs, 1)}ns, td_off=${f(ev.tDelayOffNs, 1)}ns`,
      resultText: `${f(gd.iOnEff * 1000, 2)} / ${f(gd.iOffEff * 1000, 2)} mA`,
      note: step2Notes.length > 0 ? step2Notes.join(' ') : undefined,
    },
    {
      stepNo: '步骤 3',
      category: 'rds',
      title: 'Rds(on)(Vgs, Tj) 先补温后插值与 100% 直通功耗',
      formula:
        '每行 Rds_i(Tj) = Rds_i(T_test) × k(Tj) / k(T_test) → 按 Vgs_eff 插值; P_bypass = I_mos² × Rds(on)',
      substitution: `${rdsObj.methodDesc}; 温度系数 ${rdsObj.kTempDesc} → Rds(${f(tj, 0)}°C) = ${f(rdsOhm * 1000, 3)} mΩ (25°C归算 ${f(rdsObj.mOhmAt25, 3)} mΩ); P_bypass = ${f(bypassCurrent, 3)}² × ${f(rdsOhm, 6)}`,
      resultText: `Rds=${f(rdsOhm * 1000, 3)} mΩ · P_bypass=${f(ev.pBypass, 3)} W`,
      note:
        [
          rdsObj.warning,
          rdsObj.hasNon25TestRows ? '已识别非 25°C 测试行，按 k(Tj)/k(T_test) 归算避免重复补温。' : null,
        ]
          .filter(Boolean)
          .join(' ') || undefined,
    },
    {
      stepNo: '步骤 4',
      category: 'loss',
      title: 'PWM 稳态导通损耗 P_cond',
      formula: ev.timing.commutation
        ? 'P_cond = I_mos × V_on × t_eq / T，按实际换流时序积分，高边含米勒沿的导通压降分量，低边压降受 Vsd 限制。'
        : ev.timing.rlLowCommutation
        ? 'P_cond = (1/T)∫ i_mos(t)·min(Vsd, i_mos(t)·Rds) dt，RL 同步低边按真实栅压斜坡有效沟道窗口积分。'
        : 'P_cond = I_rms² × Rds(on)',
      substitution: ev.timing.commutation
        ? `P_cond = ${f(iPerMosLoad,3)} A × ${f(ev.timing.commutation.dropV,5)} V × ${f(ev.timing.commutation.conductionNs,2)} / ${f(ev.timing.periodNs,2)} ns`
        : ev.timing.rlLowCommutation
        ? `有效沟道 I_rms=${f(ev.timing.rlLowCommutation.condRmsA, 3)} A，Rds=${f(rdsOhm * 1000, 3)} mΩ，压降受 Vsd=${f(ev.vsdTj, 3)} V 钳位 → P_cond = ${f(ev.pCond, 4)} W`
        : `P_cond = ${f(ev.timing.iRms, 3)}² × ${f(rdsOhm, 6)} Ω`,
      resultText: `${f(ev.pCond, 4)} W`,
    },
    {
      stepNo: '步骤 5',
      category: 'loss',
      title: isSingleResistive
        ? '开关损耗 P_sw 拆项（阻性负载：米勒电压沿 P_sw,V）与脉宽校验'
        : '开关损耗 P_sw 拆项（米勒电压沿 P_sw,V + 电流沿 P_sw,I）与脉宽校验',
      formula:
        qgdFormulaPart +
        (isSingleResistive
          ? `P_sw,V = kV·Vbus·I_sw·(t_fv+t_rv)·f_sw（${kvFormulaPart}，阻性积分另乘 1−V/Vbus）；P_sw,I = 0。`
          : ev.svpwmIntegralUsed
            ? `三相${ev.timing.threePhaseModulation?.mode ?? 'SVPWM'} ${SVPWM_CYCLE_STEPS}点全电周期非钳位硬换流平均：P_sw,V = (1/N)Σ kV·Vbus·i(θ)·(t_fv+t_rv)·f_sw（${kvFormulaPart}）；P_sw,I = (1/N)Σ (Vbus+Vsd)·i(θ)·(k_ri·t_ri(θ)+k_fi·t_fi(θ))·f_sw；P_sw = P_sw,V + P_sw,I。`
            : `P_sw,V = kV·Vbus·(I开·t_fv + I关·t_rv)·f_sw·k_comm（${kvFormulaPart}）；P_sw,I = V换流·(I开·k_ri·t_ri + I关·k_fi·t_fi)·f_sw·k_comm；P_sw = P_sw,V + P_sw,I。`),
      substitution:
        ev.pwmTimingStatus === 'FAIL'
          ? `t_on预算=${f(ev.tOnBudgetNs / 1000, 2)}µs (窗 ${f(ev.timing.onWindowNs / 1000, 2)}µs), t_off预算=${f(ev.tOffBudgetNs / 1000, 2)}µs (窗 ${f(ev.timing.offWindowNs / 1000, 2)}µs) → 判定 FAIL，停止输出开关损耗`
          : !ev.timing.hasPwmEdges
            ? `无有效 PWM 开关沿 (f_sw=${f(fswActiveKhz, 2)} kHz) → P_sw,V = 0 W, P_sw,I = 0 W, P_sw = 0 W`
            : `f_sw=${f(fswActiveKhz, 2)} kHz；米勒电压沿: Id(开/关)=${f(iOnDisplay, 2)}/${f(iOffDisplay, 2)} A, V换流=${f(vbus, 2)} V, Ig(开/关)=${f(gd.iOnEff * 1000, 2)}/${f(gd.iOffEff * 1000, 2)} mA, Qgd_eff=${f(ev.qgdEffNc, 2)} nC, kV=${f(isSingleResistive ? ev.millerEdge.resistiveWeight : ev.millerEdge.weight, 5)} → t_fv=${f(ev.tFvNs, 1)} ns, t_rv=${f(ev.tRvNs, 1)} ns → P_sw,V=${f(ev.pSwVoltage, 4)} W` +
              (isSingleResistive
                ? ''
                : `；电流沿: Id(开/关)=${f(iOnDisplay, 2)}/${f(iOffDisplay, 2)} A, V换流=${f(vCommI, 2)} V, Ig(开/关)=${f(gd.iOnRiEff * 1000, 2)}/${f(gd.iOffFiEff * 1000, 2)} mA, Qgs2(开/关)=${f(ev.qgs2EffNc, 2)}/${f(ev.rl ? ev.qOffNc : ev.qgs2EffNc, 2)} nC, k(开/关)=${f(gd.riseWeight, 5)}/${f(gd.fallWeight, 5)} → t_ri=${f(ev.tRiNs, 1)} ns, t_fi=${f(ev.tFiNs, 1)} ns → P_sw,I=${f(ev.pSwCurrent, 4)} W`) +
              `；脉宽预算: 开通 ${f(ev.tOnBudgetNs / 1000, 2)}/${f(ev.timing.onWindowNs / 1000, 2)} µs, 关断 ${f(ev.tOffBudgetNs / 1000, 2)}/${f(ev.timing.offWindowNs / 1000, 2)} µs`,
      resultText:
        Number.isFinite(ev.pSw)
          ? `${f(ev.pSw, 4)} W (电压沿 ${f(ev.pSwVoltage, 4)} + 电流沿 ${f(ev.pSwCurrent, 4)})`
          : 'N/A (时序/驱动 FAIL)',
      note: step5Notes.length > 0 ? step5Notes.join(' ') : undefined,
    },
    {
      stepNo: '步骤 6',
      category: 'loss',
      title: '死区体二极管续流损耗 P_dead',
      formula: ev.timing.commutation
        ? ev.timing.bridgeTiming?.lsSwallowed
          ? 'P_dead = Vsd × I × t_diode / T。低边脉冲被死区吞没时无主动沟道导通，体二极管承担整个死区与高边换流期间续流；高边为 0。'
          : ev.timing.bridgeTiming?.hsSwallowed
            ? 'P_dead = Vsd × I × t_diode / T。高边脉冲被死区吞没时，低边在全部死区窗口内由体二极管续流；高边为 0。'
            : 'P_dead = Vsd × I × t_diode / T。低边 t_diode = 2 × [t_dead + td_on + (1−k_ri)t_ri − td_off − t_rv − k_fi·t_fi]，高边为 0。'
        : ev.timing.rlLowCommutation
        ? 'P_dead = (Vsd/T)∫ i_mos(t) dt（RL 同步低边按真实栅压斜坡有效二极管续流窗口积分）。'
        : 'Vsd(Tj) = Vsd_25 + TC_vsd × (Tj - 25); P_dead = Vsd(Tj) × I_dead_avg × D_dead × k_dead',
      substitution: ev.timing.commutation
        ? `Vsd=${f(ev.vsdTj,3)} V，I=${f(iPerMosLoad,3)} A，双沿有效死区=${f(ev.timing.deadTimeTotalNs,1)} ns，本管等效二极管续流=${f(ev.timing.commutation.diodeNs,2)} ns`
        : ev.timing.rlLowCommutation
        ? `Vsd=${f(ev.vsdTj,3)} V，双沿有效死区=${f(ev.timing.deadTimeTotalNs,1)} ns，本管等效二极管续流=${f(ev.timing.rlLowCommutation.diodeNs,2)} ns，周期平均续流电流=${f(ev.timing.rlLowCommutation.diodeAvgA,4)} A`
        : `Vsd(${f(tj, 0)}°C) = ${f(ev.vsd25, 3)} + (${p.vsdTc}e-3)×(${f(tj - 25, 1)}) = ${f(ev.vsdTj, 3)} V; D_dead=${f(ev.timing.deadDuty * 100, 2)}% → P_dead = ${f(ev.vsdTj, 3)} × ${f(ev.timing.iDeadAvg, 3)} × ${f(ev.timing.deadDuty, 4)} × ${ev.timing.kDead}`,
      resultText: `${f(ev.pDead, 4)} W`,
    },
    {
      stepNo: '步骤 7',
      category: 'loss',
      title: '体二极管反向恢复损耗 P_rr',
      formula: ev.rl
        ? 'Qrr_eff = Qrr × √(I谷 / If_test) × k_hot，P_rr = Qrr_eff × Vbus × f_sw × k_rr。续流已断时取零。'
        : ev.svpwmIntegralUsed
        ? `三相${ev.timing.threePhaseModulation?.mode ?? 'SVPWM'} ${SVPWM_CYCLE_STEPS}点非钳位硬换流积分: P_rr = (1/N)Σ Qrr·√(i(θ)/If_test)·k_hot·Vbus·f_sw`
        : 'Qrr_eff = Qrr × √(I_mos / If_test) × k_hot; P_rr = Qrr_eff × Vbus × f_sw × k_rr',
      substitution: ev.missingAppliedParams.includes('Qrr')
        ? `器件 Qrr 字段为 null（缺失未计入，区别于已知 0 nC）；k_rr=${ev.timing.kRr} → 暂按 0 W 计入`
        : `Qrr=${f(ev.qrrBaseNc ?? 0, 2)}nC, If_test=${p.testCondDiode.if_A}A → k_I=${f(ev.qrrScaleAvg, 3)}, k_hot=${f(ev.hotFactorUsed, 2)} → Qrr_eff=${f(ev.qrrEffNc, 2)}nC; P_rr=${f(ev.pRr, 4)} W`,
      resultText: ev.missingAppliedParams.includes('Qrr')
        ? '0.0000 W (缺失未计入)'
        : `${f(ev.pRr, 4)} W`,
      note: step7Notes.length > 0 ? step7Notes.join(' ') : undefined,
    },
    {
      stepNo: '步骤 8',
      category: 'loss',
      title: '输出电容充放电损耗 P_oss',
      formula: ev.ossEnergy !== undefined
        ? 'Qoss=∫Coss dV，Eoss=∫V·Coss dV。单管按 Eoss，匹配桥臂每次硬换流按 Eoss+(Vbus·Qoss−Eoss)。'
        : 'Qoss_eff = Qoss × √(Vbus / Vds_test); P_oss = 0.5 × Qoss_eff × Vbus × f_sw × k_oss',
      substitution: ev.ossEnergy !== undefined
        ? `Qoss_eff=${f(ev.qossEffNc,3)} nC，Eoss=${f(ev.ossEnergy,3)} nJ，k_oss=${f(ev.timing.kOss,3)}，首点以下按首值。`
        : ev.missingAppliedParams.includes('Qoss')
        ? `器件 Qoss 字段为 null（缺失未计入，区别于已知 0 nC）；k_oss=${ev.timing.kOss} → 暂按 0 W 计入`
        : `Qoss=${f(ev.qossBaseNc ?? 0, 2)}nC × ${f(ev.vRatio, 3)} = ${f(ev.qossEffNc, 2)}nC; P_oss = 0.5 × ${f(ev.qossEffNc, 2)}e-9 × ${f(vbus, 2)} × ${f(fswActiveKhz, 2)}kHz × ${ev.timing.kOss}`,
      resultText: ev.missingAppliedParams.includes('Qoss')
        ? '0.0000 W (缺失未计入)'
        : `${f(ev.pOss, 4)} W`,
      note: step8Notes.length > 0 ? step8Notes.join(' ') : undefined,
    },
    {
      stepNo: '步骤 9',
      category: 'loss',
      title: '栅极驱动总功耗 P_gate_total 与 MOS 管内功耗 P_gate_mos',
      formula: ev.gateMosFormula,
      substitution: ev.gateMosSubst,
      resultText: `管内 ${f(ev.pGateMos, 4)} W (栅极侧估算 ${f(ev.pGateTotal, 4)} W)`,
    },
    {
      stepNo: '步骤 10',
      category: 'summary',
      title: `单管 PWM 稳态总功耗 P_total (${chTag})`,
      formula: 'P_total = P_cond + (P_sw,V + P_sw,I) + P_dead + P_rr + P_oss + P_gate_mos',
      substitution: Number.isFinite(ev.pPwmTotal)
        ? `${f(ev.pCond, 4)} + (${f(ev.pSwVoltage, 4)} + ${f(ev.pSwCurrent, 4)}) + ${f(ev.pDead, 4)} + ${f(ev.pRr, 4)} + ${f(ev.pOss, 4)} + ${f(ev.pGateMos, 4)}`
        : '本工况存在欠驱动或 PWM 脉宽/时序不可行（FAIL），总功耗置为 N/A',
      resultText: Number.isFinite(ev.pPwmTotal) ? `${f(ev.pPwmTotal, 4)} W` : 'N/A (FAIL)',
      note: step10Notes.length > 0 ? step10Notes.join(' ') : undefined,
    },
  ];

  const pmosStaticSteps: CalculationStep[] | null = pmos
    ? [
        {
          stepNo: '步骤 1',
          category: 'current',
          title: `PMOS 高边直通电流与导通压降 (${chTag})`,
          formula:
            'PMOS 仅评估 100% 直通/防反接（按正幅值求解）：|I_mos| = (|I_load| / N_par) × k_imb；|Vds_on| = |I_mos| × Rds(on)',
          substitution: `|I_mos| = (${f(iloadInput, 2)} / ${nPar}) × ${f(imbalance, 2)} = ${f(iPerMosLoad, 3)} A；|Vds_on| = ${f(iPerMosLoad, 3)} × ${f(rdsOhm * 1000, 3)} mΩ = ${f(vdsOnDropV, 4)} V`,
          resultText: `|I_mos| = ${f(iPerMosLoad, 3)} A · |Vds_on| = ${f(vdsOnDropV, 3)} V`,
          note: pmosBlockedPwm
            ? '当前全局拓扑为 PWM 类拓扑：PMOS 仅支持常通/防反接直通评估，不计算 PWM 开关损耗，仅保留 100% 直通功耗参考。'
            : 'PMOS 高边直通按正幅值求解损耗（功耗恒为正瓦特），推送示波器时按真实负极性（Vgs/Vds/Id ≤ 0）显示。',
        },
        {
          stepNo: '步骤 2',
          category: 'gate',
          title: '栅极驱动幅值 |Vgs_eff| 来源与过驱裕量校核',
          formula:
            gd.vgsDriveModeUsed === 'VBUS_CLAMP'
              ? '|Vgs_eff| = min(max(0, (Vbus − V_drop) × k_div), V_zener)；需满足 |Vgs_eff| > |Vpl| 且覆盖 Rds(on) 表征点'
              : '手动输入 |Vgs_eff|；需满足 |Vgs_eff| > |Vpl| 且覆盖 Rds(on) 表征点',
          substitution: `${gd.vgsSourceNote ?? `|Vgs|=${f(gd.vgsEff, 2)}V`} → 生效 |Vgs_eff| = ${f(gd.vgsEff, 2)} V（实测极性 Vgs = −${f(gd.vgsEff, 2)} V）；|Vth| = ${f(gd.vthEff, 2)} V，|Vpl| 校核基准 = ${f(gd.vplCheck, 2)} V`,
          resultText: `|Vgs_eff| = ${f(gd.vgsEff, 2)} V${gd.vgsClampedByZener ? ' (Zener钳位)' : ''}`,
          note: gd.vgsTooLow
            ? '欠驱失效：当前 |Vgs_eff| 未越过米勒平台，冷启动低压下无法充分增强导通！'
            : undefined,
        },
        {
          stepNo: '步骤 3',
          category: 'rds',
          title: 'Rds(on)(|Vgs_eff|, Tj) 先补温后插值',
          formula: '每行 Rds_i(Tj) = Rds_i(T_test) × k(Tj) / k(T_test) → 按 |Vgs_eff| 线性插值',
          substitution: `${rdsObj.methodDesc}；温度系数 ${rdsObj.kTempDesc} → Rds(${f(tj, 0)}°C) = ${f(rdsOhm * 1000, 3)} mΩ (25°C 归算 ${f(rdsObj.mOhmAt25, 3)} mΩ)`,
          resultText: `${f(rdsOhm * 1000, 3)} mΩ`,
          note: rdsObj.warning || undefined,
        },
        {
          stepNo: '步骤 4',
          category: 'summary',
          title: `PMOS 100% 直通导通损耗 P_bypass (${chTag})`,
          formula: 'P_bypass = |I_mos|² × Rds(on)(|Vgs_eff|, Tj)（f_sw = 0，无 PWM 开关/死区/Qrr/Qoss 损耗）',
          substitution: `P_bypass = ${f(iPerMosLoad, 3)}² × ${f(rdsOhm, 6)} Ω = ${f(ev.pBypass, 4)} W${
            nPar > 1 ? `（并联 ${nPar} 颗标称均流整路 = ${f(pBypassCluster, 4)} W）` : ''
          }`,
          resultText: `${f(ev.pBypass, 4)} W`,
          note: pmosBlockedPwm
            ? 'PMOS 不参与 PWM 开关计算；请将左侧拓扑切至“常通电子开关 / 防反接（100% 直通）”以完整启用选型排名与直通波形推送。'
            : undefined,
        },
      ]
    : null;

  const finalPwmTotal = pmosBlockedPwm ? NaN : ev.pPwmTotal;
  const finalPwmTimingStatus: VerdictStatus = pmosBlockedPwm ? 'N/A' : ev.pwmTimingStatus;
  const finalPwmTimingMessage = pmosBlockedPwm
    ? 'PMOS 仅支持常通/防反接（100% 直通）评估，不做 PWM 开关损耗计算'
    : ev.pwmTimingMessage;

  return {
    channel,
    tj,
    vbus,
    iloadInput,
    dutyUsedPct: effectiveCfg.topology === 'STATIC_SWITCH' ? 100 : dutyUsedPct,
    dutyEffPct: ev.timing.dutyEff * 100,
    deadDutyPct: ev.timing.deadDuty * 100,
    tdeadUsedNs: ev.timing.bridgeTiming?.effectiveDeadNs ?? tdeadUsedNs,
    requestedDeadNs: ev.timing.bridgeTiming?.requestedDeadNs,
    effectiveDeadNs: ev.timing.bridgeTiming?.effectiveDeadNs,
    maxDeadNs: ev.timing.bridgeTiming?.maxDeadNs,
    deadClamped: ev.timing.bridgeTiming?.deadClamped,
    hsDutyEffPct: ev.timing.bridgeTiming ? ev.timing.bridgeTiming.hsDuty * 100 : undefined,
    lsDutyEffPct: ev.timing.bridgeTiming ? ev.timing.bridgeTiming.lsDuty * 100 : undefined,
    hsOnNs: ev.timing.bridgeTiming?.hsOnNs,
    lsOnNs: ev.timing.bridgeTiming?.lsOnNs,
    hsHasPwmEdges: ev.timing.bridgeTiming?.hsHasPwmEdges,
    lsHasPwmEdges: ev.timing.bridgeTiming?.lsHasPwmEdges,
    rds25mOhm: rdsObj.mOhmAt25,
    rdsOhm,
    kTemp: rdsObj.kTarget,
    rdsWarn: rdsObj.warning,
    kTempDerived: rdsObj.kTempDerived,
    rdsHasVgsCoverage: rdsObj.hasVgsCoverage,
    gd,
    iPerMosLoad,
    rl: ev.rl, rlShare: ev.rl ? imbalance/nPar : undefined,
    chargeNc: { oss: ev.qossEffNc, offCurrent: ev.rl ? ev.qOffNc : undefined, onOver: ev.rl ? ev.qOnOverNc : undefined, pre: ev.qgs1Nc, current: isSingleResistive ? ev.qgs2RawNc : ev.qgs2EffNc, miller: ev.qgdEffNc, over: ev.qOverNc, recovery: ev.qrrEffNc },
    tDelayOnNs: ev.tDelayOnNs,
    tDelayOffNs: ev.tDelayOffNs,
    tRiNs: ev.tRiNs,
    tFvNs: ev.tFvNs,
    tRvNs: ev.tRvNs,
    tFiNs: ev.tFiNs,
    tOnNs: ev.tOnNs,
    tOffNs: ev.tOffNs,
    tOnBudgetNs: ev.tOnBudgetNs,
    tOffBudgetNs: ev.tOffBudgetNs,
    onWindowNs: ev.timing.onWindowNs,
    offWindowNs: ev.timing.offWindowNs,
    pwmTimingStatus: finalPwmTimingStatus,
    pwmTimingMessage: finalPwmTimingMessage,
    pulseSwallowed: ev.timing.pulseSwallowed,
    hasPwmEdges: pmosBlockedPwm ? false : ev.timing.hasPwmEdges,
    feasibleMaxPowerW,
    feasibleMaxDutyPct,
    feasibleMaxNote,
    missingAppliedParams: pmos ? [] : ev.missingAppliedParams,
    isPmos: pmos,
    vdsOnDropV,
    vsdTj: ev.vsdTj,
    pBypass: ev.pBypass,
    pBypassCluster,
    pPwmTotal: finalPwmTotal,
    pPwmCluster,
    pGateTotal: pmosBlockedPwm ? NaN : ev.pGateTotal,
    pGateCluster,
    parts: pmosBlockedPwm
      ? {
          pCond: ev.pBypass,
          pSw: NaN,
          pSwVoltage: NaN,
          pSwCurrent: NaN,
          pDead: 0,
          pRr: 0,
          pOss: 0,
          pGateMos: 0,
        }
      : {
          pCond: ev.pCond,
          pSw: ev.pSw,
          pSwVoltage: ev.pSwVoltage,
          pSwCurrent: ev.pSwCurrent,
          pDead: ev.pDead,
          pRr: ev.pRr,
          pOss: ev.pOss,
          pGateMos: ev.pGateMos,
        },
    threePhaseModulation: ev.timing.threePhaseModulation,
    inverterSummary,
    steps: pmosStaticSteps ?? steps,
  };
}

export function calcShootThroughWcca(
  p: ResolvedMosParams,
  cfg: OperatingConfig,
): ShootThroughResult {
  if (cfg.topology === 'SINGLE_SWITCH' || cfg.topology === 'STATIC_SWITCH') {
    return {
      applicable: false,
      overall: 'N/A',
      note:
        cfg.topology === 'STATIC_SWITCH'
          ? '常通/防反接开关无互补上下桥臂，不适用桥臂直通校验。'
          : '单管硬开关拓扑无互补上下管桥臂，不适用桥臂直通校验。',
      timingStatus: 'N/A',
      tdOffCalcNs: 0,
      tdOffUsedNs: 0,
      tOffMaxNs: 0,
      tdOnCalcNs: 0,
      tOnMinNs: 0,
      tDeadMinNs: cfg.tdeadNs.min,
      tMarginNs: 0,
      millerStatus: 'N/A',
      tVfMinNs: 0,
      dvdtMaxVns: 0,
      rPullMax: 0,
      vMiller: NaN,
      vThWorst: NaN,
      vMargin: NaN,
      millerCapRatio: null,
      millerNote: '',
      steps: [],
    };
  }

  const millerMax = resolveMillerEdge(p, cfg.vbus.max);
  const vRatioMax = millerMax.chargeRatio;
  const qgdMaxEffNc = (p.qgd.max ?? 0) * vRatioMax;
  const qgdMinEffNc = (p.qgd.min ?? 0) * vRatioMax;
  const qgsMaxNc = p.qgs.max ?? 0;
  const qgs1MinNc = Math.max(0, (p.qgs.min ?? 0) - (p.qgs2.min ?? 0));
  const nPar = Math.max(1, Math.round(cfg.parallelCount || 1));
  const imbalance = nPar > 1 ? Math.max(1, cfg.parallelImbalance || 1.1) : 1;
  const iMaxPerMos = (Math.max(0, cfg.iload.max) / nPar) * imbalance;
  const iRefForQgs2 =
    cfg.topology === 'THREE_PHASE_SVPWM' ? Math.SQRT2 * iMaxPerMos : iMaxPerMos;
  const iRatioQgs2Max =
    iRefForQgs2 > 0
      ? Math.min(2.5, Math.sqrt(iRefForQgs2 / Math.max(1, p.testCondDyn.id_A)))
      : 0;
  const tDeadMinNs = Math.max(0, cfg.tdeadNs.min);
  const { factor: gateShareFactor } = resolveParallelGateShareFactor(cfg);
  const vthWorstRes = thresholdAt(
    p.curves?.vth_vs_tj,
    'min',
    cfg.tj.max,
    p.vth.min ?? 1.0,
    p.vthTc,
  );
  const vthWorstSourceText =
    vthWorstRes.source === 'Vth-Tj'
      ? `Vth-Tj(min列)@${cfg.tj.max}°C`
      : `温漂系数(${p.vthTc} mV/°C，min列)${vthWorstRes.fallbackReason ? `（${vthWorstRes.fallbackReason}）` : ''}`;

  const evalDirection = (offSide: BridgeSide, onSide: BridgeSide) => {
    const label = offSide === 'HIGH_SIDE' ? '上管关断→下管开通' : '下管关断→上管开通';
    let gdSlow = calcGateCurrents(p, cfg, 'maxLoss', offSide, cfg.tj.max);
    const fast = calcGateCurrents(p, cfg, 'fastTurnOn', onSide, cfg.tj.max);
    const edge = currentEdge(p, gdSlow, cfg.vbus.max, cfg.tj.max, iRefForQgs2, cfg.driveMode === 'CC');
    gdSlow = edge?.drive ?? gdSlow;
    const gdFast =
      currentEdge(p, fast, cfg.vbus.max, cfg.tj.max, iRefForQgs2, cfg.driveMode === 'CC')?.drive ??
      fast;
    const qgs2MaxEffNc = (p.qgs2.max ?? 0) * (edge?.ratio ?? iRatioQgs2Max);
    const qgMaxEffNc = (p.qg.max ?? 0) * (gdSlow.vgsEff / p.testCondDyn.vgs_V);

    const qgsOff =
      usesRl(cfg) || edge
        ? Math.max(0, qgsMaxNc - (p.qgs2.max ?? 0)) + qgs2MaxEffNc
        : qgsMaxNc;
    const qOverMaxNc = Math.max(0, qgMaxEffNc - qgsOff - qgdMaxEffNc);
    const iOffDelayA = gdSlow.iOffDelayEff;
    const tdOffCalcNs = iOffDelayA > 0 ? qOverMaxNc / iOffDelayA : Infinity;
    const tdOffUsedNs = Number.isFinite(tdOffCalcNs)
      ? Math.max(tdOffCalcNs, p.tdOff.max ?? 0)
      : Infinity;
    const tFallMaxNs =
      gdSlow.iOffEff > 0 && gdSlow.iOffFiEff > 0
        ? qgdMaxEffNc / gdSlow.iOffEff + qgs2MaxEffNc / gdSlow.iOffFiEff
        : Infinity;
    const tOffMaxNs = tdOffUsedNs + tFallMaxNs;

    // 对管最快开通延时：按实际最快驱动电流对 Qgs1_min 充电计算，不再用强驱动规格书 td_on_min 错压弱驱动延时
    const iOnDelayFastA = gdFast.iOnDelayEff;
    const tdOnCalcNs = iOnDelayFastA > 0 && qgs1MinNc > 0 ? qgs1MinNc / iOnDelayFastA : Infinity;
    const tOnMinNs =
      Number.isFinite(tdOnCalcNs) && tdOnCalcNs > 0 ? tdOnCalcNs : p.tdOn.min ?? 5;

    const tMarginNs = Number.isFinite(tOffMaxNs) ? tDeadMinNs - (tOffMaxNs - tOnMinNs) : -Infinity;
    const timingStatus: VerdictStatus =
      !Number.isFinite(tMarginNs) || tMarginNs <= 0 ? 'FAIL' : tMarginNs < 50 ? 'WARN' : 'PASS';

    // 米勒 dv/dt 寄生直通校验：对管最快开通 (onSide) vs 关断管最劣高温阈值 & 最大下拉阻抗 (offSide)
    const tVfMinNs = gdFast.iOnEff > 0 ? Math.max(1.0, qgdMinEffNc / gdFast.iOnEff) : Infinity;
    const dvdtMaxVns = Number.isFinite(tVfMinNs) ? cfg.vbus.max / tVfMinNs : 0;
    const offDrive = resolveSideGateDrive(cfg, offSide);
    const rPullMax =
      cfg.driveMode === 'CC'
        ? (p.rgInt.max ?? 1.5) + offDrive.rgExtCC.max + offDrive.rPdCC.max * gateShareFactor
        : (p.rgInt.max ?? 1.5) + offDrive.rgOff.max + offDrive.rDrvOff.max * gateShareFactor;

    let millerStatus: VerdictStatus = 'N/A';
    let vMiller = NaN;
    let vThWorst = NaN;
    let vMargin = NaN;
    let millerCapRatio: number | null = null;
    let millerNote = '';
    let tauNs = NaN;
    let vSs = NaN;

    if (p.crss.max !== null && p.ciss.min !== null && p.ciss.min > 0) {
      tauNs = Math.max(0.01, rPullMax * p.ciss.min * 1e-3);
      vSs = rPullMax * p.crss.max * 1e-3 * dvdtMaxVns;
      vMiller = Number.isFinite(tVfMinNs) ? vSs * (1 - Math.exp(-tVfMinNs / tauNs)) : 0;
      vThWorst = Math.max(0.2, vthWorstRes.value);
      vMargin = vThWorst - vMiller;
      millerCapRatio = p.crss.max / p.ciss.min;
      millerStatus = vMargin <= 0 ? 'FAIL' : vMargin < 0.3 ? 'WARN' : 'PASS';
    } else {
      millerStatus = 'WARN';
      millerNote = '缺少 Crss 或 Ciss 参数，无法完成米勒 dv/dt 校验';
    }

    return {
      label,
      edgeModel: edge?.modelLabel ?? '平方根缩放',
      vthSlowDesc: gdSlow.vthSourceDesc,
      qOverMaxNc,
      iOffDelayA,
      tdOffCalcNs,
      tdOffUsedNs,
      tFallMaxNs,
      tOffMaxNs,
      tdOnCalcNs,
      tOnMinNs,
      tMarginNs,
      timingStatus,
      tVfMinNs,
      dvdtMaxVns,
      rPullMax,
      tauNs,
      vSs,
      vMiller,
      vThWorst,
      vMargin,
      millerCapRatio,
      millerStatus,
      millerNote,
    };
  };

  const isAsym = hasAsymmetricBridgeGateDrive(cfg);
  const hsOffLsOn = evalDirection('HIGH_SIDE', 'LOW_SIDE');
  const lsOffHsOn = isAsym ? evalDirection('LOW_SIDE', 'HIGH_SIDE') : hsOffLsOn;

  const timingKey = (v: number) => (Number.isFinite(v) ? v : -Infinity);
  const worstTiming =
    isAsym && timingKey(lsOffHsOn.tMarginNs) < timingKey(hsOffLsOn.tMarginNs)
      ? lsOffHsOn
      : hsOffLsOn;
  const otherTiming = worstTiming === hsOffLsOn ? lsOffHsOn : hsOffLsOn;

  const millerKey = (v: number) => (Number.isFinite(v) ? v : Infinity);
  const worstMiller =
    isAsym && millerKey(lsOffHsOn.vMargin) < millerKey(hsOffLsOn.vMargin)
      ? lsOffHsOn
      : hsOffLsOn;
  const otherMiller = worstMiller === hsOffLsOn ? lsOffHsOn : hsOffLsOn;

  const {
    qOverMaxNc,
    iOffDelayA,
    tdOffCalcNs,
    tdOffUsedNs,
    tFallMaxNs,
    tOffMaxNs,
    tdOnCalcNs,
    tOnMinNs,
    tMarginNs,
    timingStatus,
  } = worstTiming;
  const {
    tVfMinNs,
    dvdtMaxVns,
    rPullMax,
    tauNs,
    vSs,
    vMiller,
    vThWorst,
    vMargin,
    millerCapRatio,
    millerStatus,
    millerNote,
  } = worstMiller;

  let overall: VerdictStatus = 'PASS';
  if (timingStatus === 'FAIL' || millerStatus === 'FAIL') overall = 'FAIL';
  else if (timingStatus === 'WARN' || millerStatus === 'WARN') overall = 'WARN';

  const timingAsymPrefix = isAsym ? `【双向最劣：${worstTiming.label}】` : '';
  const timingAsymAlt = isAsym
    ? `；反向 (${otherTiming.label}) 裕量 ${f(otherTiming.tMarginNs, 1)} ns`
    : '';
  const millerAsymPrefix = isAsym ? `【双向最劣：${worstMiller.label}】` : '';
  const millerAsymAlt =
    isAsym && Number.isFinite(otherMiller.vMargin)
      ? `；反向 (${otherMiller.label}) 裕量 ${f(otherMiller.vMargin, 3)} V`
      : '';

  const millerFallbackText =
    millerMax.fallbackReasons.length > 0
      ? `；回退说明：${millerMax.fallbackReasons.join('；')}`
      : '';

  const steps: CalculationStep[] = [
    {
      stepNo: '校验 11a',
      category: 'safety',
      title: '桥臂时序硬直通校验（最慢关断 vs 最快开通 vs t_dead_min）',
      formula:
        (usesRl(cfg) ? 'RL 关断 Qgs_max 取 Qgs1 + Qgs2(I峰)。' : '') +
        'Q_over = max(0, Qg_max - Qgs_max - Qgd_max); td_off = max(Q_over / I_off_delay, td_off_ds_max); t_off_max = td_off + Qgd_max/Ig_off + Qgs2_max/Ig_fi; t_margin = t_dead_min - (t_off_max - t_on_min)',
      substitution: `${timingAsymPrefix}Qgd_max_eff=${f(qgdMaxEffNc, 2)} nC, Q_over=${f(qOverMaxNc, 2)} nC, I_off_delay=${f(iOffDelayA * 1000, 1)} mA → td_off_calc=${f(tdOffCalcNs, 1)} ns (取max后 ${f(tdOffUsedNs, 1)} ns); t_off_max = ${f(tdOffUsedNs, 1)} + ${f(tFallMaxNs, 1)} = ${f(tOffMaxNs, 1)} ns; t_on_min = ${f(tOnMinNs, 1)} ns; t_margin = ${f(tDeadMinNs, 1)} - (${f(tOffMaxNs, 1)} - ${f(tOnMinNs, 1)})${timingAsymAlt}`,
      resultText: `${f(tMarginNs, 1)} ns (${timingStatus})`,
      note: `Qgd_max 电荷比来源：${millerMax.chargeDetail}${millerFallbackText}；慢关断电流沿模型：${worstTiming.edgeModel}${worstTiming.vthSlowDesc ? `；关断侧 Vth 来源：${worstTiming.vthSlowDesc}` : ''}。`,
    },
    {
      stepNo: '校验 11b',
      category: 'safety',
      title: '米勒 dv/dt 寄生直通校验（对管最快开通 vs 关断管高温 Vth_min）',
      formula:
        'dv/dt_max = Vbus_max / max(1, Qgd_min_eff / Ig_on_max); τ = R_pull_max·Ciss_min; V_miller = R_pull_max·Crss_max·(dv/dt_max)·(1 - e^(-t_vf/τ)); V_margin = Vth(Tj_max) - V_miller',
      substitution:
        Number.isFinite(vMiller)
          ? `${millerAsymPrefix}Qgd_min_eff=${f(qgdMinEffNc, 2)} nC, t_vf_min=${f(tVfMinNs, 2)} ns → dv/dt_max=${f(dvdtMaxVns, 2)} V/ns; R_pull_max=${f(rPullMax, 2)} Ω, τ=${f(tauNs, 2)} ns; V_miller=${f(vSs, 3)}×(1-e^(-${f(tVfMinNs / tauNs, 2)}))=${f(vMiller, 3)} V; Vth(${cfg.tj.max}°C)=${f(vThWorst, 3)} V${millerAsymAlt}`
          : millerNote,
      resultText: Number.isFinite(vMargin) ? `${f(vMargin, 3)} V (${millerStatus})` : millerStatus,
      note: `Qgd_min 电荷比来源：${millerMax.chargeDetail}${millerFallbackText}；高温阈值来源：${vthWorstSourceText}（下限 0.20 V）。`,
    },
  ];

  return {
    applicable: true,
    overall,
    timingStatus,
    tdOffCalcNs,
    tdOffUsedNs,
    tOffMaxNs,
    tdOnCalcNs,
    tOnMinNs,
    tDeadMinNs,
    tMarginNs,
    millerStatus,
    tVfMinNs,
    dvdtMaxVns,
    rPullMax,
    vMiller,
    vThWorst,
    vMargin,
    millerCapRatio,
    millerNote,
    steps,
  };
}

export function calcAutomotiveDerating(
  mos: MosfetDevice,
  cfg: OperatingConfig,
  maxCh: ChannelResult,
): AutomotiveDeratingCheck {
  const pmos = isPmosDevice(mos);
  const vdsMaxV = Math.abs(mos.meta.vds_max_V || 0);
  const derating = Math.min(1, Math.max(0.5, cfg.vdsDeratingFactor || 0.8));
  const vdsAllowedV = vdsMaxV * derating;
  const vbusMaxV = cfg.vbus.max;
  const vbusMaxRatioPct = vdsMaxV > 0 ? (vbusMaxV / vdsMaxV) * 100 : 999;
  const vdsSym = pmos ? '|Vds_max|' : 'Vds_max';
  const vgsSym = pmos ? '|Vgs|' : 'Vgs';

  let vdsStatus: VerdictStatus = 'PASS';
  let vdsMessage = `稳态母线 Vbus_max ${vbusMaxV.toFixed(1)}V ≤ ${(derating * 100).toFixed(0)}% 降额限值 ${vdsAllowedV.toFixed(1)}V`;

  if (vbusMaxV > vdsMaxV) {
    vdsStatus = 'FAIL';
    vdsMessage = `电压超限：稳态 Vbus_max (${vbusMaxV.toFixed(1)}V) 超出额定 ${vdsSym} (${vdsMaxV}V)`;
  } else if (vbusMaxV > vdsAllowedV) {
    vdsStatus = 'WARN';
    vdsMessage = `降额不足：稳态 Vbus_max ${vbusMaxV.toFixed(1)}V 占 ${vdsSym} 的 ${vbusMaxRatioPct.toFixed(0)}%，超过 ${(derating * 100).toFixed(0)}% 降额红线 (${vdsAllowedV.toFixed(1)}V)`;
  }

  const vgsBounds = resolveEffectiveVgsBounds(cfg);
  const vgsMaxRatingV = Math.abs(mos.meta.vgs_max_V ?? 20);
  const vgsPeakAppliedV = vgsBounds.peakAtVbusMax;
  let vgsOverdriveStatus: VerdictStatus = 'PASS';
  let vgsOverdriveMessage = `峰值 ${vgsSym}_max ${vgsPeakAppliedV.toFixed(2)}V ≤ 器件额定 |Vgs_max| ${vgsMaxRatingV.toFixed(0)}V`;
  if (vgsPeakAppliedV > vgsMaxRatingV + 1e-6) {
    vgsOverdriveStatus = 'FAIL';
    vgsOverdriveMessage = `栅压超限：高母线/最大驱动峰值 ${vgsSym} (${vgsPeakAppliedV.toFixed(2)}V) 超出器件绝对最大额定 |Vgs_max| (${vgsMaxRatingV.toFixed(0)}V)，需加装或降低稳压管钳位电压`;
  } else if (vgsPeakAppliedV > vgsMaxRatingV * 0.9) {
    vgsOverdriveStatus = 'WARN';
    vgsOverdriveMessage = `栅压裕量偏紧：峰值 ${vgsSym} (${vgsPeakAppliedV.toFixed(2)}V) 已达额定 |Vgs_max| (${vgsMaxRatingV.toFixed(0)}V) 的 ${((vgsPeakAppliedV / vgsMaxRatingV) * 100).toFixed(0)}%`;
  }

  const vgsOriginPrefix =
    vgsBounds.mode === 'VBUS_CLAMP' && maxCh.gd.vgsSourceNote ? `（${maxCh.gd.vgsSourceNote}）` : '';

  let vgsStatus: VerdictStatus = 'PASS';
  let vgsMessage = `${vgsSym}_min ${maxCh.gd.vgsEff.toFixed(2)}V${vgsOriginPrefix} 充分高于米勒平台 ${maxCh.gd.vplCheck.toFixed(2)}V`;

  const staticCheck = cfg.topology === 'STATIC_SWITCH' || pmos;
  if (staticCheck) {
    // 常通/PMOS 直通模式：重点检查冷启动低母线 Vgs_min 欠驱与 Rds(on) 档位覆盖
    if (maxCh.gd.vgsTooLow) {
      vgsStatus = 'FAIL';
      vgsMessage = `常通欠驱失效：${vgsSym}_min (${maxCh.gd.vgsEff.toFixed(2)}V)${vgsOriginPrefix} ≤ 米勒平台 (${maxCh.gd.vplCheck.toFixed(2)}V)，无法可靠增强导通`;
    } else if (!maxCh.rdsHasVgsCoverage) {
      vgsStatus = 'WARN';
      vgsMessage =
        (maxCh.rdsWarn ? `${maxCh.rdsWarn}${vgsOriginPrefix}` : null) ||
        `常通 ${vgsSym}_min (${maxCh.gd.vgsEff.toFixed(2)}V)${vgsOriginPrefix} 缺少规格书对应档位 Rds(on) 数据，已按保守外推估算`;
    } else if (maxCh.gd.vgsLowOverdrive) {
      vgsStatus = 'WARN';
      vgsMessage = `常通过驱裕量偏窄：${vgsSym}_min (${maxCh.gd.vgsEff.toFixed(2)}V)${vgsOriginPrefix} 仅高出米勒平台 ${(maxCh.gd.vgsEff - maxCh.gd.vplCheck).toFixed(2)}V`;
    }
  } else {
    if (maxCh.gd.zeroDriveCurrent && cfg.fswKhz > 0 && maxCh.hasPwmEdges) {
      vgsStatus = 'FAIL';
      vgsMessage = '驱动电流为 0 mA：拉电流或灌电流为 0，PWM 模式下无法正常驱动 MOSFET 开关';
    } else if (maxCh.gd.vgsTooLow) {
      vgsStatus = 'FAIL';
      vgsMessage = `欠驱失效：${vgsSym}_min (${maxCh.gd.vgsEff.toFixed(2)}V)${vgsOriginPrefix} ≤ 米勒平台 (${maxCh.gd.vplCheck.toFixed(2)}V)，已停止计算开关与总功耗`;
    } else if (maxCh.gd.vgsLowOverdrive || maxCh.rdsWarn) {
      vgsStatus = 'WARN';
      vgsMessage =
        maxCh.rdsWarn ||
        `过驱裕量偏窄：${vgsSym}_min (${maxCh.gd.vgsEff.toFixed(2)}V)${vgsOriginPrefix} 仅高出米勒平台 ${(maxCh.gd.vgsEff - maxCh.gd.vplCheck).toFixed(2)}V`;
    }
  }

  // 合并高母线 |Vgs_max| 过驱校核结论
  if (vgsOverdriveStatus === 'FAIL') {
    vgsMessage = vgsStatus === 'FAIL' ? `${vgsMessage}；${vgsOverdriveMessage}` : vgsOverdriveMessage;
    vgsStatus = 'FAIL';
  } else if (vgsOverdriveStatus === 'WARN' && vgsStatus === 'PASS') {
    vgsStatus = 'WARN';
    vgsMessage = vgsOverdriveMessage;
  } else if (vgsOverdriveStatus === 'WARN' && vgsStatus === 'WARN') {
    vgsMessage = `${vgsMessage}；${vgsOverdriveMessage}`;
  }

  const pwmTimingStatus = maxCh.pwmTimingStatus;
  const pwmTimingMessage = maxCh.pwmTimingMessage;

  let overallStatus: VerdictStatus = 'PASS';
  if (vdsStatus === 'FAIL' || vgsStatus === 'FAIL' || pwmTimingStatus === 'FAIL') {
    overallStatus = 'FAIL';
  } else if (vdsStatus === 'WARN' || vgsStatus === 'WARN' || pwmTimingStatus === 'WARN') {
    overallStatus = 'WARN';
  }

  return {
    vdsMaxV,
    vdsAllowedV,
    vbusMaxV,
    vbusMaxRatioPct,
    vdsStatus,
    vdsMessage,
    vgsStatus,
    vgsMessage,
    vgsMaxRatingV,
    vgsPeakAppliedV,
    vgsOverdriveStatus,
    vgsOverdriveMessage,
    pwmTimingStatus,
    pwmTimingMessage,
    overallStatus,
  };
}

export function evaluateDevice(
  mos: MosfetDevice,
  cfg: OperatingConfig,
  iloadOverride: number | null = null,
): EvaluationResult {
  const pmos = isPmosDevice(mos);
  const pmosStaticOnlyBlocked = pmos && cfg.topology !== 'STATIC_SWITCH';
  const p = resolveMosParams(mos, cfg);

  const corners: EvalChannel[] = ['min','typ','max'];
  const badRl = !pmosStaticOnlyBlocked && usesRl(cfg) && (
    ![cfg.loadRMilliohm,cfg.loadLUh,cfg.fswKhz].every(v => Number.isFinite(v) && v>0) ||
    corners.some(k => !(cfg.vbus[k]>0 && cfg.dutyPct[k]>=0 && cfg.dutyPct[k]<=100) ||
      (cfg.topology==='HALF_BRIDGE_SYNC' && !(Number.isFinite(cfg.tdeadNs[k]) && cfg.tdeadNs[k]>=0))));

  if (badRl || p.missingCritical.length > 0) {
    return {
      error: badRl ? '稳态 RL 要求 R、L、母线电压、频率均大于零，D 在 0–100% 内，死区时间非负。' : `关键参数缺失，已拦截计算：${p.missingCritical.join(', ')}`,
      isPmos: pmos,
      pmosStaticOnlyBlocked,
      p,
      missingAppliedParams: [],
      hasIncompleteLossData: true,
      fomQg: null,
      fomQgd: null,
      overallVerdict: 'FAIL',
    };
  }

  const min = solveSingleChannel(mos, p, cfg, iloadOverride, 'min');
  const typ = solveSingleChannel(mos, p, cfg, iloadOverride, 'typ');
  const max = solveSingleChannel(mos, p, cfg, iloadOverride, 'max');
  // Low-side worst dissipation can occur below Dmax. Check turn-off
  // separately at the highest commanded duty and shortest dead time.
  let stCfg = pmos ? { ...cfg, topology: 'STATIC_SWITCH' as const } : cfg;
  if (!pmos && max.rl && cfg.topology === 'HALF_BRIDGE_SYNC') {
    const highDuty = Math.max(cfg.dutyPct.min,cfg.dutyPct.max)/100;
    const peak = iloadOverride !== null ? max.rl.peakA : solveRl({
      resistanceOhm:cfg.loadRMilliohm/1000, inductanceH:cfg.loadLUh*1e-6, busV:max.vbus,
      frequencyHz:cfg.fswKhz*1000, duty:highDuty, bridge:true, deadNs:cfg.tdeadNs.min,
      switchOhm:Math.min(min.rdsOhm,typ.rdsOhm,max.rdsOhm)/Math.max(1,cfg.parallelCount),
      diodeV:Math.min(min.vsdTj,typ.vsdTj,max.vsdTj),
    }).peakA;
    stCfg = { ...cfg, iload:{...cfg.iload,max:Math.max(peak,min.rl!.peakA,typ.rl!.peakA,max.rl.peakA)} };
  }
  const st = calcShootThroughWcca(p, stCfg);
  if (pmos) {
    st.note = 'PMOS 仅用于 100% 直通/防反接开关，不适用桥臂直通校验。';
  }
  const derating = calcAutomotiveDerating(mos, cfg, max);

  const missingSet = new Set<'Qrr' | 'Qoss'>([
    ...min.missingAppliedParams,
    ...typ.missingAppliedParams,
    ...max.missingAppliedParams,
  ]);
  const missingAppliedParams = pmos ? [] : Array.from(missingSet);
  const hasIncompleteLossData = missingAppliedParams.length > 0;

  const fomQg =
    Number.isFinite(max.rds25mOhm) && p.qg.typ !== null
      ? max.rds25mOhm * p.qg.typ
      : null;
  const fomQgd =
    Number.isFinite(max.rds25mOhm) && p.qgd.typ !== null
      ? max.rds25mOhm * p.qgd.typ
      : null;

  let overallVerdict: VerdictStatus = 'PASS';
  if (derating.overallStatus === 'FAIL' || st.overall === 'FAIL') {
    overallVerdict = 'FAIL';
  } else if (pmosStaticOnlyBlocked) {
    overallVerdict = 'N/A';
  } else if (
    derating.overallStatus === 'WARN' ||
    st.overall === 'WARN' ||
    hasIncompleteLossData
  ) {
    overallVerdict = 'WARN';
  }

  return {
    error: null,
    isPmos: pmos,
    pmosStaticOnlyBlocked,
    p,
    min,
    typ,
    max,
    st,
    derating,
    missingAppliedParams,
    hasIncompleteLossData,
    fomQg,
    fomQgd,
    overallVerdict,
  };
}

export function buildSweepCurrents(
  iStart: number,
  iEnd: number,
  iStep: number,
): number[] {
  const start = Math.max(0, iStart);
  const end = Math.max(start, iEnd);
  const step = Math.max(0.1, iStep);

  const currents: number[] = [];
  for (let cur = start; cur <= end + 1e-9 && currents.length < 400; cur += step) {
    currents.push(Math.round(cur * 1000) / 1000);
  }
  if (currents.length === 0) currents.push(start);
  return currents;
}

export function runSweepForDevices(
  devices: MosfetDevice[],
  indices: number[],
  cfg: OperatingConfig,
  iStart: number,
  iEnd: number,
  iStep: number,
): { currents: number[]; series: SweepSeries[] } {
  const currents = buildSweepCurrents(iStart, iEnd, iStep);

  const series: SweepSeries[] = indices
    .filter((i) => i >= 0 && i < devices.length)
    .map((idx) => {
      const m = devices[idx];
      const pts = currents.map((I) => {
        const r = evaluateDevice(m, cfg, I);
        return {
          I,
          pwmMin: r.error || !r.min ? NaN : r.min.pPwmTotal,
          pwmTyp: r.error || !r.typ ? NaN : r.typ.pPwmTotal,
          pwmMax: r.error || !r.max ? NaN : r.max.pPwmTotal,
          bypassMin: r.error || !r.min ? NaN : r.min.pBypass,
          bypassTyp: r.error || !r.typ ? NaN : r.typ.pBypass,
          bypassMax: r.error || !r.max ? NaN : r.max.pBypass,
          pwmClusterMax: r.error || !r.max ? NaN : r.max.pPwmCluster,
          bypassClusterMax: r.error || !r.max ? NaN : r.max.pBypassCluster,
        };
      });
      return { idx, part: m.meta.part_number, pts };
    });

  return { currents, series };
}

/** 多管 25°C 与 125°C 双结温稳态电流-功耗扫描（保留全部其他三值容差边界） */
export function runDualTempSweepForDevices(
  devices: MosfetDevice[],
  indices: number[],
  cfg: OperatingConfig,
  iStart: number,
  iEnd: number,
  iStep: number,
): DualTempSweepResult {
  const cfg25: OperatingConfig = {
    ...cfg,
    tj: { min: 25, typ: 25, max: 25, tolPct: 0, autoFromTol: false },
  };
  const cfg125: OperatingConfig = {
    ...cfg,
    tj: { min: 125, typ: 125, max: 125, tolPct: 0, autoFromTol: false },
  };
  const r25 = runSweepForDevices(devices, indices, cfg25, iStart, iEnd, iStep);
  const r125 = runSweepForDevices(devices, indices, cfg125, iStart, iEnd, iStep);
  return {
    currents: r25.currents,
    series25: r25.series,
    series125: r125.series,
  };
}

/** 查找两个器件指定通道损耗曲线的交叉电流点 */
export function findCrossoverCurrent(
  seriesA: SweepSeries,
  seriesB: SweepSeries,
  metric: keyof Omit<SweepSeriesPoint, 'I'> = 'pwmMax',
): number | null {
  const n = Math.min(seriesA.pts.length, seriesB.pts.length);
  for (let i = 0; i < n - 1; i++) {
    const d1 = seriesA.pts[i][metric] - seriesB.pts[i][metric];
    const d2 = seriesA.pts[i + 1][metric] - seriesB.pts[i + 1][metric];
    if (!Number.isFinite(d1) || !Number.isFinite(d2)) continue;
    if (d1 === 0) return seriesA.pts[i].I;
    if ((d1 < 0 && d2 > 0) || (d1 > 0 && d2 < 0)) {
      const t = Math.abs(d1) / (Math.abs(d1) + Math.abs(d2));
      return seriesA.pts[i].I + t * (seriesA.pts[i + 1].I - seriesA.pts[i].I);
    }
  }
  return null;
}

/** 生成可直接复制到 WCCA 评审文档的纯文本校核步骤 */
export function formatAuditReportText(
  mos: MosfetDevice,
  cfg: OperatingConfig,
  res: EvaluationResult,
  channel: EvalChannel,
): string {
  const ch = channel === 'max' ? res.max : channel === 'min' ? res.min : res.typ;
  if (!ch) return '计算未完成或缺少必要参数。';

  const chName =
    channel === 'max'
      ? 'Max 最劣 WCCA 通道'
      : channel === 'min'
        ? 'Min 最小功耗通道'
        : 'Typ 典型通道';

  const pmos = isPmosDevice(mos);
  const lines: string[] = [
    `=== MOSFET 功耗 WCCA 计算校核清单 ===`,
    `器件型号: ${mos.meta.part_number} (${mos.meta.manufacturer || '-'} · ${mos.meta.package || '-'} · ${pmos ? 'P-Channel' : 'N-Channel'} · ${formatSignedRating(mos.meta.vds_max_V, pmos)}V)`,
    `校核通道: ${chName}`,
    `拓扑与频率: ${cfg.topology}${cfg.topology === 'HALF_BRIDGE_SYNC' ? ` (${cfg.bridgeSide})` : ''} · f_sw = ${cfg.topology === 'STATIC_SWITCH' || pmos ? 0 : cfg.fswKhz} kHz`,
    `工况输入: Vbus=${ch.vbus}V · I_load=${f(ch.iloadInput,3)}A · Tj=${ch.tj}°C · ${pmos ? '|Vgs_eff|' : 'Vgs_eff'}=${ch.gd.vgsEff.toFixed(2)}V${ch.gd.vgsSourceNote ? ` (${ch.gd.vgsSourceNote})` : ''}${pmos ? ` · |Vds_on|=${f(ch.vdsOnDropV ?? NaN, 4)}V` : ` · t_dead=${f(ch.tdeadUsedNs, 1)}ns${ch.deadClamped && ch.requestedDeadNs !== undefined ? ` (设定${f(ch.requestedDeadNs, 1)}ns限幅)` : ''}`}`,
    `时序/模式状态: ${ch.pwmTimingStatus} (${ch.pwmTimingMessage})`,
  ];
  if (ch.feasibleMaxNote) {
    lines.push(`可行工况参考: ${ch.feasibleMaxNote}`);
  }
  if (ch.missingAppliedParams.length > 0) {
    lines.push(`缺失参数告警: ${ch.missingAppliedParams.join(', ')} 未计入（可能低估实际损耗）`);
  }
  lines.push('');

  const allSteps = [...ch.steps, ...(res.st && res.st.applicable ? res.st.steps : [])];
  for (const s of allSteps) {
    lines.push(`[${s.stepNo}] ${s.title}`);
    lines.push(`  公式: ${s.formula}`);
    lines.push(`  代入: ${s.substitution}`);
    lines.push(`  结果: ${s.resultText}`);
    if (s.note) lines.push(`  备注: ${s.note}`);
    lines.push('');
  }
  return lines.join('\n');
}

