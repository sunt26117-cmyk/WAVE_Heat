import type { GateDriveResult, ResolvedMosParams } from '../types';
import { gateRamp } from './gateRamp';

export type Point = [number, number];
export type Corner = 'min' | 'typ' | 'max';
export type ThresholdRow = { tj_C: number } & Partial<Record<Corner, number | null>>;
export interface GateSet {
  tj_C: number;
  id_A: number;
  vds_V: number;
  plateau_V: number;
  points: Point[];
  qgd_nC?: number | null;
}

export interface SwitchingCurves {
  crss_pF?: Point[];
  coss_pF?: Point[];
  ciss_pF?: Point[];
  qoss_test_V?: number;
  transfer?: { tj_C: number; points: Point[] }[];
  pre_miller_nC?: Point[];
  vth_vs_tj?: ThresholdRow[];
  gate_charge_sets?: GateSet[];
}

export interface ReadCurvesContext {
  partNumber?: string;
}

export interface ThresholdEvalResult {
  value: number;
  source: 'Vth-Tj' | '温漂系数';
  corner: Corner;
  fallbackReason?: string;
}

export interface GateShapeResult {
  shape: Point[];
  chargeNc: number;
  qgd?: number;
  plateau: number;
  lowV: number;
  highV: number;
}

export interface MillerEdgeResult {
  chargeRatio: number;
  chargeSource: 'gate_charge_sets' | 'crss' | 'sqrt';
  chargeDetail: string;
  weight: number;
  resistiveWeight: number;
  weightSource: 'crss' | 'linear';
  weightDetail: string;
  fallbackReasons: string[];
}

export interface TransferEvalResult {
  path?: Point[];
  paddedZero: boolean;
  zeroPadSource?: 'Vth-Tj' | '温漂系数';
  fallbackReason?: string;
}

export interface CurrentEdgeResult {
  drive: GateDriveResult;
  ratio: number;
  spanRatio: number;
  busScale: number;
  useQ: boolean;
  useSets: boolean;
  usesCiss: boolean;
  modelLabel: string;
  shapeSource: 'gate_charge_sets_work' | 'gate_charge_sets_ref' | 'pre_miller_nC' | 'linear';
  refTransferV: number;
  refQgPlateauV?: number;
  refDeltaMv?: number;
  workPlateauDeltaV: number;
  paddedZero: boolean;
  zeroPadSource?: 'Vth-Tj' | '温漂系数';
  notes: string[];
  fallbackReasons: string[];
}

const VALID_CURVE_KEYS = new Set([
  'crss_pF',
  'coss_pF',
  'ciss_pF',
  'transfer',
  'pre_miller_nC',
  'qoss_test_V',
  'vth_vs_tj',
  'gate_charge_sets',
]);

function curveError(path: string, reason: string, ctx?: ReadCurvesContext): Error {
  const prefix = ctx?.partNumber ? `[${ctx.partNumber}] ` : '';
  return new Error(`${prefix}${path}: ${reason}`);
}

function points(
  raw: unknown,
  name: string,
  increasing = false,
  ctx?: ReadCurvesContext,
): Point[] | undefined {
  if (raw === undefined || raw === null) return;
  if (Array.isArray(raw) && !raw.length) return;
  if (!Array.isArray(raw) || raw.length < 2) {
    throw curveError(name, '至少需要两个点', ctx);
  }
  const result: Point[] = [];
  for (const row of raw) {
    if (
      !Array.isArray(row) ||
      row.length !== 2 ||
      !row.every((v) => typeof v === 'number' && Number.isFinite(v)) ||
      row[0] < 0 ||
      row[1] < 0 ||
      (!increasing && !row[1])
    ) {
      throw curveError(name, '需要非负数值对，电容须大于零', ctx);
    }
    result.push([row[0], row[1]]);
  }
  result.sort((a, b) => a[0] - b[0]);
  if (
    result.some(
      ([x, y], i) => i && (x === result[i - 1][0] || (increasing && y <= result[i - 1][1])),
    )
  ) {
    throw curveError(name, '横坐标不能重复，转移及电荷曲线须严格递增', ctx);
  }
  return result;
}

export function readCurves(raw: unknown, ctx?: ReadCurvesContext): SwitchingCurves | undefined {
  if (raw === undefined || raw === null) return;
  const rootPath = 'dynamic_params.switching_curves';
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw curveError(rootPath, '应为对象', ctx);
  }
  const data = raw as Record<string, unknown>;
  for (const name of Object.keys(data)) {
    if (!VALID_CURVE_KEYS.has(name)) {
      throw curveError(`${rootPath}.${name}`, `未知曲线字段 ${name}`, ctx);
    }
  }
  const curves: SwitchingCurves = {};
  for (const key of ['crss_pF', 'coss_pF', 'ciss_pF', 'pre_miller_nC'] as const) {
    const series = points(data[key], `${rootPath}.${key}`, key === 'pre_miller_nC', ctx);
    if (series) curves[key] = series;
  }
  if (data.qoss_test_V !== undefined && data.qoss_test_V !== null) {
    if (typeof data.qoss_test_V !== 'number' || !Number.isFinite(data.qoss_test_V) || data.qoss_test_V <= 0) {
      throw curveError(`${rootPath}.qoss_test_V`, 'Qoss 测试电压须为正数', ctx);
    }
    curves.qoss_test_V = data.qoss_test_V;
  }
  if (data.transfer !== undefined && data.transfer !== null) {
    if (!Array.isArray(data.transfer)) {
      throw curveError(`${rootPath}.transfer`, 'transfer 应为数组', ctx);
    }
    const temperatures = new Set<number>();
    for (let i = 0; i < data.transfer.length; i++) {
      const row = data.transfer[i] as Record<string, unknown> | null | undefined;
      const rowPath = `${rootPath}.transfer[${i}]`;
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw curveError(rowPath, '每项应为对象', ctx);
      }
      const tj = row.tj_C;
      const series = points(row.points, `${rowPath}.points`, true, ctx);
      if (
        !series ||
        typeof tj !== 'number' ||
        !Number.isFinite(tj) ||
        temperatures.has(tj) ||
        series[0][1] <= 0
      ) {
        throw curveError(rowPath, 'transfer 需要唯一温度与有效的 Id、Vgs 数据', ctx);
      }
      temperatures.add(tj);
      (curves.transfer ??= []).push({ tj_C: tj, points: series });
    }
    curves.transfer?.sort((a, b) => a.tj_C - b.tj_C);
  }
  if (data.vth_vs_tj !== undefined && data.vth_vs_tj !== null) {
    if (!Array.isArray(data.vth_vs_tj)) {
      throw curveError(`${rootPath}.vth_vs_tj`, 'vth_vs_tj 应为数组', ctx);
    }
    const temperatures = new Set<number>();
    for (let i = 0; i < data.vth_vs_tj.length; i++) {
      const row = data.vth_vs_tj[i] as Record<string, unknown> | null | undefined;
      const rowPath = `${rootPath}.vth_vs_tj[${i}]`;
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw curveError(rowPath, '每行应为对象', ctx);
      }
      const tj = row.tj_C;
      if (typeof tj !== 'number' || !Number.isFinite(tj)) {
        throw curveError(`${rowPath}.tj_C`, '温度 tj_C 须为有限数值（允许负数）', ctx);
      }
      if (temperatures.has(tj)) {
        throw curveError(`${rowPath}.tj_C`, `存在重复温度 ${tj}°C`, ctx);
      }
      const out: ThresholdRow = { tj_C: tj };
      let hasPositive = false;
      for (const col of ['min', 'typ', 'max'] as const) {
        const rawVal = row[col];
        if (rawVal === undefined) continue;
        if (rawVal === null) {
          out[col] = null;
          continue;
        }
        if (typeof rawVal !== 'number' || !Number.isFinite(rawVal) || rawVal <= 0) {
          throw curveError(`${rowPath}.${col}`, `${col} 阈值须为有限正数或 null`, ctx);
        }
        out[col] = rawVal;
        hasPositive = true;
      }
      if (!hasPositive) {
        throw curveError(rowPath, '每行至少需要一个正的有限阈值 (min / typ / max)', ctx);
      }
      if (out.min != null && out.typ != null && out.min > out.typ) {
        throw curveError(rowPath, `同一行需满足 min (${out.min}) ≤ typ (${out.typ})`, ctx);
      }
      if (out.typ != null && out.max != null && out.typ > out.max) {
        throw curveError(rowPath, `同一行需满足 typ (${out.typ}) ≤ max (${out.max})`, ctx);
      }
      if (out.min != null && out.max != null && out.min > out.max) {
        throw curveError(rowPath, `同一行需满足 min (${out.min}) ≤ max (${out.max})`, ctx);
      }
      temperatures.add(tj);
      (curves.vth_vs_tj ??= []).push(out);
    }
    curves.vth_vs_tj?.sort((a, b) => a.tj_C - b.tj_C);
  }
  if (data.gate_charge_sets !== undefined && data.gate_charge_sets !== null) {
    if (!Array.isArray(data.gate_charge_sets)) {
      throw curveError(`${rootPath}.gate_charge_sets`, 'gate_charge_sets 应为数组', ctx);
    }
    const seenKeys = new Set<string>();
    for (let i = 0; i < data.gate_charge_sets.length; i++) {
      const item = data.gate_charge_sets[i] as Record<string, unknown> | null | undefined;
      const itemPath = `${rootPath}.gate_charge_sets[${i}]`;
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw curveError(itemPath, '每组应为对象', ctx);
      }
      const tj = item.tj_C;
      const id = item.id_A;
      const vds = item.vds_V;
      const plateau = item.plateau_V;
      if (typeof tj !== 'number' || !Number.isFinite(tj)) {
        throw curveError(`${itemPath}.tj_C`, '温度 tj_C 须为有限数值', ctx);
      }
      if (typeof id !== 'number' || !Number.isFinite(id) || id <= 0) {
        throw curveError(`${itemPath}.id_A`, '电流 id_A 须为有限正数', ctx);
      }
      if (typeof vds !== 'number' || !Number.isFinite(vds) || vds <= 0) {
        throw curveError(`${itemPath}.vds_V`, '电压 vds_V 须为有限正数', ctx);
      }
      if (typeof plateau !== 'number' || !Number.isFinite(plateau) || plateau <= 0) {
        throw curveError(`${itemPath}.plateau_V`, '平台电压 plateau_V 须为有限正数', ctx);
      }
      const key = `${tj}|${id}|${vds}`;
      if (seenKeys.has(key)) {
        throw curveError(itemPath, `存在重复分组 (tj_C=${tj}, id_A=${id}, vds_V=${vds})`, ctx);
      }
      let qgd: number | null | undefined = undefined;
      if (item.qgd_nC !== undefined) {
        if (item.qgd_nC === null) {
          qgd = null;
        } else if (typeof item.qgd_nC !== 'number' || !Number.isFinite(item.qgd_nC) || item.qgd_nC <= 0) {
          throw curveError(`${itemPath}.qgd_nC`, 'qgd_nC 须为有限正数或 null', ctx);
        } else {
          qgd = item.qgd_nC;
        }
      }
      const series = points(item.points, `${itemPath}.points`, true, ctx);
      if (!series) {
        throw curveError(`${itemPath}.points`, '至少需要两个点且横纵坐标严格递增', ctx);
      }
      const lastV = series[series.length - 1][0];
      const tolV = Math.max(0.05, 0.015 * plateau);
      if (Math.abs(lastV - plateau) > tolV) {
        throw curveError(
          `${itemPath}.points`,
          `分组 (Tj=${tj}°C, Id=${id}A, Vds=${vds}V) 末点电压 ${lastV} V 与 plateau_V=${plateau} V 不符（允许差 ±${tolV.toFixed(2)} V；本方案要求平台起点作为曲线末点，请先核实图中端点再录入）`,
          ctx,
        );
      }
      seenKeys.add(key);
      const entry: GateSet = {
        tj_C: tj,
        id_A: id,
        vds_V: vds,
        plateau_V: plateau,
        points: series,
      };
      if (qgd !== undefined) entry.qgd_nC = qgd;
      (curves.gate_charge_sets ??= []).push(entry);
    }
    curves.gate_charge_sets?.sort(
      (a, b) => a.tj_C - b.tj_C || a.id_A - b.id_A || a.vds_V - b.vds_V,
    );
  }
  return Object.keys(curves).length ? curves : undefined;
}

export function curveValue(series: Point[] | undefined, x: number): number | undefined {
  if (!series || !series.length || x < series[0][0]) return;
  if (x === series[0][0]) return series[0][1];
  for (let i = 1; i < series.length; i++) {
    const [a, b] = series[i - 1];
    const [c, d] = series[i];
    if (x <= c) return b + ((d - b) * (x - a)) / (c - a);
  }
}

export function thresholdAt(
  rows: ThresholdRow[] | undefined,
  corner: Corner,
  tj: number,
  at25: number,
  tcMv: number,
): ThresholdEvalResult {
  const samples: Point[] = [];
  if (rows?.length) {
    for (const row of rows) {
      const v = row[corner];
      if (v != null && Number.isFinite(v)) samples.push([row.tj_C, v]);
    }
    samples.sort((a, b) => a[0] - b[0]);
  }
  const value = curveValue(samples, tj);
  if (value != null) {
    return { value, source: 'Vth-Tj', corner };
  }
  let fallbackReason: string | undefined;
  if (rows?.length) {
    if (!samples.length) {
      fallbackReason = `Vth-Tj 曲线缺少 ${corner} 列`;
    } else {
      const lo = samples[0][0];
      const hi = samples[samples.length - 1][0];
      fallbackReason = `${tj}°C 超出 Vth-Tj(${corner}) 范围 ${lo}–${hi}°C`;
    }
  }
  return {
    value: at25 + ((tj - 25) * tcMv) / 1000,
    source: '温漂系数',
    corner,
    fallbackReason,
  };
}

// 输入为通过校验的升序点列。以参考阈值、平台为两个锚点，提取形状和总电荷。
export function normalizedShape(pointsList: Point[], threshold: number, plateau: number) {
  if (!(plateau > threshold)) return;
  const start = curveValue(pointsList, threshold);
  const end = curveValue(pointsList, plateau);
  if (start == null || end == null || end <= start) return;
  const shape: Point[] = [[0, 0]];
  for (const [v, q] of pointsList) {
    if (v > threshold && v < plateau) {
      shape.push([(v - threshold) / (plateau - threshold), (q - start) / (end - start)]);
    }
  }
  shape.push([1, 1]);
  return { shape, chargeNc: end - start };
}

// 仅对同一温度、同一电流的两条曲线做 Vds 插值。
export function shapeAtBus(
  sets: GateSet[] | undefined,
  bus: number,
  id: number,
  tj: number,
  threshold: number,
): GateShapeResult | undefined {
  if (!sets?.length) return;
  const group = sets
    .filter((s) => s.id_A === id && s.tj_C === tj)
    .sort((a, b) => a.vds_V - b.vds_V);
  const right = group.findIndex((s) => s.vds_V >= bus);
  if (right < 0) return;
  const b = group[right];
  const a = b.vds_V === bus ? b : group[right - 1];
  if (!a) return;
  const lo = normalizedShape(a.points, threshold, a.plateau_V);
  const hi = normalizedShape(b.points, threshold, b.plateau_V);
  if (!lo || !hi) return;
  const w = a === b ? 0 : (bus - a.vds_V) / (b.vds_V - a.vds_V);
  const mix = (x: number, y: number) => x + w * (y - x);
  const axis = [...new Set([...lo.shape, ...hi.shape].map((row) => row[0]))].sort((x, y) => x - y);
  const shape: Point[] = axis.map((u) => [
    u,
    mix(curveValue(lo.shape, u)!, curveValue(hi.shape, u)!),
  ]);
  const qgd = a.qgd_nC != null && b.qgd_nC != null ? mix(a.qgd_nC, b.qgd_nC) : undefined;
  return {
    shape,
    chargeNc: mix(lo.chargeNc, hi.chargeNc),
    qgd,
    plateau: mix(a.plateau_V, b.plateau_V),
    lowV: a.vds_V,
    highV: b.vds_V,
  };
}

// 把电荷形状映射回当次转移曲线电压轴。固定两个端点，避免浮点越界。
export function mapShape(shape: Point[], first: number, last: number): Point[] {
  if (!(last > first)) throw Error('转移曲线电压跨度无效');
  return shape.map(([u, fraction]) => {
    const voltage = u === 0 ? first : u === 1 ? last : first + u * (last - first);
    return [voltage, fraction];
  });
}

function diagnoseGateSetMiss(
  sets: GateSet[] | undefined,
  bus: number,
  id: number,
  tj: number,
  threshold: number,
  label: string,
): string | undefined {
  if (!sets?.length) return undefined;
  const group = sets
    .filter((s) => s.id_A === id && s.tj_C === tj)
    .sort((a, b) => a.vds_V - b.vds_V);
  if (!group.length) {
    return `gate_charge_sets 无 Tj=${tj}°C / Id=${id}A 分组`;
  }
  const loV = group[0].vds_V;
  const hiV = group[group.length - 1].vds_V;
  if (bus < loV || bus > hiV) {
    return `${label} Vds=${bus.toFixed(2)} V 超出 gate_charge_sets 覆盖范围 ${loV}–${hiV} V`;
  }
  return `${label} Vds=${bus.toFixed(2)} V 对应 gate_charge_sets 未覆盖阈值 ${threshold.toFixed(2)} V 至平台起点`;
}

// Integrate piecewise-linear C(V) and its first two voltage moments exactly.
export function moments(series: Point[] | undefined, voltage: number) {
  if (!series || voltage <= 0 || voltage > series[series.length - 1][0]) return;
  let q = 0;
  let e = 0;
  let m2 = 0;
  let a = 0;
  let ca = series[0][1];
  for (const [x, c] of series) {
    if (x === 0) continue;
    const b = Math.min(x, voltage);
    const h = b - a;
    const cb = ca + ((c - ca) * h) / (x - a);
    const mid = (a + b) / 2;
    const cm = (ca + cb) / 2;
    q += (h * (ca + cb)) / 2;
    e += (h * (a * ca + 4 * mid * cm + b * cb)) / 6;
    m2 += (h * (a * a * ca + 4 * mid * mid * cm + b * b * cb)) / 6;
    if (x >= voltage) break;
    a = x;
    ca = c;
  }
  return {
    charge: q / 1000,
    energy: e / 1000,
    weight: e / (voltage * q),
    resistiveWeight: (e - m2 / voltage) / (voltage * q),
  };
}

export function miller(p: ResolvedMosParams, bus: number) {
  const series = p.curves?.crss_pF;
  const work = moments(series, bus);
  const ref = moments(series, p.testCondDyn.vds_V);
  if (work && ref) return { ...work, ratio: work.charge / ref.charge };
}

/**
 * 统一解析米勒电压沿的 Qgd 电荷缩放比与电压沿波形系数 kV（拆开返回，避免重复电压修正）：
 * 1) 电荷比优先级：gate_charge_sets 双端有效 qgd_nC 比 → Crss 积分比 → √(Vbus/Vds_test)
 * 2) 波形系数 kV 优先级：Crss 覆盖工作母线时的积分 kV → 线性沿 0.5（阻性 1/6）
 */
export function resolveMillerEdge(p: ResolvedMosParams, bus: number): MillerEdgeResult {
  const fallbackReasons: string[] = [];
  const refVth = thresholdAt(p.curves?.vth_vs_tj, 'typ', 25, p.vth.typ ?? 0, p.vthTc).value;
  const sets = p.curves?.gate_charge_sets;
  const workSet = shapeAtBus(sets, bus, p.testCondDyn.id_A, 25, refVth);
  const refSet = shapeAtBus(sets, p.testCondDyn.vds_V, p.testCondDyn.id_A, 25, refVth);

  const crssSeries = p.curves?.crss_pF;
  const crssWork = moments(crssSeries, bus);
  const crssRef = moments(crssSeries, p.testCondDyn.vds_V);

  let chargeRatio: number;
  let chargeSource: MillerEdgeResult['chargeSource'];
  let chargeDetail: string;

  if (workSet?.qgd != null && refSet?.qgd != null && workSet.qgd > 0 && refSet.qgd > 0) {
    chargeRatio = workSet.qgd / refSet.qgd;
    chargeSource = 'gate_charge_sets';
    chargeDetail = `多组 Qgd 比 (${workSet.qgd.toFixed(2)}/${refSet.qgd.toFixed(2)} nC = ${chargeRatio.toFixed(4)})`;
  } else {
    if (sets?.length) {
      if (!workSet) {
        const reason = diagnoseGateSetMiss(sets, bus, p.testCondDyn.id_A, 25, refVth, '工作');
        if (reason) fallbackReasons.push(reason);
      } else if (!refSet) {
        const reason = diagnoseGateSetMiss(
          sets,
          p.testCondDyn.vds_V,
          p.testCondDyn.id_A,
          25,
          refVth,
          '参考',
        );
        if (reason) fallbackReasons.push(reason);
      } else {
        fallbackReasons.push('gate_charge_sets 缺少有效的 qgd_nC，Qgd 电荷比回退');
      }
    }
    if (crssWork && crssRef && crssRef.charge > 0) {
      chargeRatio = crssWork.charge / crssRef.charge;
      chargeSource = 'crss';
      chargeDetail = `Crss 积分比 (${chargeRatio.toFixed(4)})`;
    } else {
      if (crssSeries?.length) {
        const maxV = crssSeries[crssSeries.length - 1][0];
        fallbackReasons.push(
          `Crss 曲线范围 0–${maxV} V 未同时覆盖工作 ${bus.toFixed(1)} V 与测试 ${p.testCondDyn.vds_V} V`,
        );
      }
      chargeRatio = Math.sqrt(Math.max(0.05, bus / p.testCondDyn.vds_V));
      chargeSource = 'sqrt';
      chargeDetail = `√(Vbus/Vds_test) = ${chargeRatio.toFixed(4)}`;
    }
  }

  let weight: number;
  let resistiveWeight: number;
  let weightSource: MillerEdgeResult['weightSource'];
  let weightDetail: string;
  if (crssWork) {
    weight = crssWork.weight;
    resistiveWeight = crssWork.resistiveWeight;
    weightSource = 'crss';
    weightDetail = `Crss 积分 kV=${weight.toFixed(5)}`;
  } else {
    if (crssSeries?.length && bus > crssSeries[crssSeries.length - 1][0]) {
      fallbackReasons.push(
        `工作 Vbus=${bus.toFixed(1)} V 超出 Crss 末点 ${crssSeries[crssSeries.length - 1][0]} V，kV 回退线性 0.5`,
      );
    }
    weight = 0.5;
    resistiveWeight = 1 / 6;
    weightSource = 'linear';
    weightDetail = '线性电压沿 kV=0.5';
  }

  return {
    chargeRatio,
    chargeSource,
    chargeDetail,
    weight,
    resistiveWeight,
    weightSource,
    weightDetail,
    fallbackReasons,
  };
}

export function transferAtDetailed(
  p: ResolvedMosParams,
  tj: number,
  amps: number,
): TransferEvalResult {
  const rows = p.curves?.transfer;
  if (!rows?.length || amps <= 0) return { paddedZero: false };
  const hi = rows.findIndex((row) => row.tj_C >= tj);
  if (hi < 0) {
    return {
      paddedZero: false,
      fallbackReason: `${tj}°C 超出转移曲线范围 ${rows[0].tj_C}–${rows[rows.length - 1].tj_C}°C`,
    };
  }
  const upper = rows[hi];
  const lower = tj === upper.tj_C ? upper : rows[hi - 1];
  if (!lower) {
    return {
      paddedZero: false,
      fallbackReason: `${tj}°C 超出转移曲线范围 ${rows[0].tj_C}–${rows[rows.length - 1].tj_C}°C`,
    };
  }
  const fraction = lower === upper ? 0 : (tj - lower.tj_C) / (upper.tj_C - lower.tj_C);
  const axis = [
    ...new Set([0, amps, ...lower.points.map((r) => r[0]), ...upper.points.map((r) => r[0])]),
  ]
    .filter((i) => i <= amps)
    .sort((a, b) => a - b);

  let paddedZero = false;
  let zeroPadSource: 'Vth-Tj' | '温漂系数' | undefined;
  let padFailReason: string | undefined;

  // 逐温度行用同一 thresholdAt(typ) 补零电流点，再做温度插值
  function voltage(row: typeof upper, i: number) {
    const [minA, minV] = row.points[0];
    if (i >= minA) return curveValue(row.points, i);
    const thRes = thresholdAt(p.curves?.vth_vs_tj, 'typ', row.tj_C, p.vth.typ ?? 0, p.vthTc);
    const threshold = thRes.value;
    if (!(threshold > 0 && threshold < minV)) {
      padFailReason = `Tj=${row.tj_C}°C 补零点阈值 ${threshold.toFixed(3)} V（${thRes.source}）≥ 转移曲线首点 ${minV.toFixed(3)} V，避免反向斜率`;
      return;
    }
    paddedZero = true;
    zeroPadSource = zeroPadSource === '温漂系数' ? '温漂系数' : thRes.source;
    return threshold + ((minV - threshold) * i) / minA;
  }

  const path: Point[] = [];
  for (const i of axis) {
    const loV = voltage(lower, i);
    const hiV = voltage(upper, i);
    if (loV == null || hiV == null) {
      const maxIdLo = lower.points[lower.points.length - 1][0];
      const maxIdHi = upper.points[upper.points.length - 1][0];
      const maxId = Math.min(maxIdLo, maxIdHi);
      return {
        paddedZero: false,
        fallbackReason:
          padFailReason ??
          (amps > maxId
            ? `电流 ${amps.toFixed(2)} A 超出转移曲线上限 ${maxId} A`
            : `转移曲线在 ${tj}°C / ${amps.toFixed(2)} A 未覆盖`),
      };
    }
    path.push([i, loV + (hiV - loV) * fraction]);
  }
  return { path, paddedZero, zeroPadSource };
}

export function transferAt(p: ResolvedMosParams, tj: number, amps: number): Point[] | undefined {
  return transferAtDetailed(p, tj, amps).path;
}

export function diagnoseCurrentEdgeFallback(
  p: ResolvedMosParams,
  tj: number,
  amps: number,
): string | undefined {
  if (!p.curves?.transfer?.length) return undefined;
  const work = transferAtDetailed(p, tj, amps);
  if (!work.path) return work.fallbackReason;
  const ref = transferAtDetailed(p, 25, p.testCondDyn.id_A);
  if (!ref.path) return `25°C 测试点 (${p.testCondDyn.id_A} A) ${ref.fallbackReason ?? '转移曲线未覆盖'}`;
  return undefined;
}

// Use the test-point charge as scale. Normalize pre-plateau Q(Vgs) shape between
// reference Vth and Vpl and map onto the transfer voltage span [first, end].
export function currentEdge(
  p: ResolvedMosParams,
  base: GateDriveResult,
  bus: number,
  tj: number,
  amps: number,
  cc: boolean,
): CurrentEdgeResult | undefined {
  if (!p.curves?.transfer?.length) return;
  const workTransfer = transferAtDetailed(p, tj, amps);
  const refTransfer = transferAtDetailed(p, 25, p.testCondDyn.id_A);
  const path = workTransfer.path;
  const ref = refTransfer.path;
  if (!path || !ref) return;

  const first = path[0][1];
  const end = path[path.length - 1][1];
  const refFirst = ref[0][1];
  const refEnd = ref[ref.length - 1][1];
  if (!(end > first && refEnd > refFirst)) return;

  const notes: string[] = [];
  const fallbackReasons: string[] = [];

  // 25°C 测试点 Typ 阈值（优先 Vth-Tj 曲线，缺失则用 p.vth.typ）
  const refVthRes = thresholdAt(p.curves.vth_vs_tj, 'typ', 25, p.vth.typ ?? 0, p.vthTc);
  const refVth = refVthRes.value;

  const sets = p.curves.gate_charge_sets;
  const reference = shapeAtBus(sets, p.testCondDyn.vds_V, p.testCondDyn.id_A, 25, refVth);
  const work = shapeAtBus(sets, bus, p.testCondDyn.id_A, 25, refVth);

  let selected: { shape: Point[]; chargeNc: number } | undefined;
  let shapeSource: CurrentEdgeResult['shapeSource'] = 'linear';
  let refQgPlateauV: number | undefined;

  if (work && reference) {
    selected = work;
    shapeSource = 'gate_charge_sets_work';
    refQgPlateauV = reference.plateau;
    if (work.lowV !== work.highV) {
      notes.push(`Qg 形状由 gate_charge_sets ${work.lowV}–${work.highV} V 线性插值至 ${bus.toFixed(2)} V`);
    } else {
      notes.push(`Qg 形状精确命中 gate_charge_sets ${work.lowV} V`);
    }
  } else if (reference) {
    selected = reference;
    shapeSource = 'gate_charge_sets_ref';
    refQgPlateauV = reference.plateau;
    const miss = diagnoseGateSetMiss(sets, bus, p.testCondDyn.id_A, 25, refVth, '工作');
    if (miss) fallbackReasons.push(`${miss}，改用参考组形状近似`);
  } else {
    if (sets?.length) {
      const miss = diagnoseGateSetMiss(sets, p.testCondDyn.vds_V, p.testCondDyn.id_A, 25, refVth, '参考');
      if (miss) fallbackReasons.push(miss);
    }
    const legacyQ = p.curves.pre_miller_nC;
    const legacyPl = p.vpl.typ;
    if (legacyQ?.length && legacyPl != null && legacyPl > refVth) {
      const norm = normalizedShape(legacyQ, refVth, legacyPl);
      if (norm) {
        selected = norm;
        shapeSource = 'pre_miller_nC';
        refQgPlateauV = legacyPl;
      } else {
        const minV = legacyQ[0][0];
        const maxV = legacyQ[legacyQ.length - 1][0];
        if (maxV < legacyPl) {
          fallbackReasons.push(`Qg 末点 ${maxV.toFixed(2)} V 低于平台 ${legacyPl.toFixed(2)} V`);
        } else if (minV > refVth) {
          fallbackReasons.push(`Qg 起点 ${minV.toFixed(2)} V 高于参考阈值 ${refVth.toFixed(2)} V`);
        } else {
          fallbackReasons.push('pre_miller_nC 未覆盖参考阈值至平台区间');
        }
      }
    } else if (legacyQ?.length) {
      fallbackReasons.push('缺少可信的平台电压 Vpl_typ 或 Vpl_typ ≤ Vth_ref，跳过 Qg 形状积分');
    }
  }

  // 动态平台：沿用基线 (end - refEnd)，多组平台均有效时再叠加 (work.plateau - reference.plateau)
  const workPlateauDeltaV = work && reference ? work.plateau - reference.plateau : 0;
  const delta = end - refEnd + workPlateauDeltaV;
  const pl = base.vplEff + delta;
  const vplCheck = base.vplCheck + delta;
  // 若已启用 Vth-Tj 温度曲线，则直接保留该温度角点阈值，不再被线性比例覆盖
  const th = base.vthFromCurve
    ? base.vthEff
    : pl - ((end - first) * (base.vplEff - base.vthEff)) / (refEnd - refFirst);

  const useQ = selected != null;
  const q: Point[] = selected ? mapShape(selected.shape, first, end) : [[first, 0], [end, 1]];
  const charge = (v: number) => curveValue(q, v)!;
  const spanRatio = (end - first) / (refEnd - refFirst);
  const c = curveValue(p.curves.ciss_pF, bus);
  const cRef = curveValue(p.curves.ciss_pF, p.testCondDyn.vds_V);
  const useSets = !!(work && reference);
  const usesCiss = !useSets && c != null && cRef != null && cRef > 0;
  const busScale = useSets ? work!.chargeNc / reference!.chargeNc : usesCiss ? c! / cRef! : 1;
  const ratio = spanRatio * busScale;

  const refDeltaMv = refQgPlateauV != null ? (refQgPlateauV - refEnd) * 1000 : undefined;
  const modelLabel =
    'Id-Vgs' +
    (useSets ? ' + Qg(多组Vds)' : useQ ? ' + Qg' : '') +
    (usesCiss ? ' + Ciss' : '');

  const vgsTooLow = base.vgsTooLow || base.vgsEff - vplCheck <= 0.1 || base.vgsEff <= pl;
  const vgsLowOverdrive = !vgsTooLow && base.vgsEff - vplCheck < 1.2;
  const invalidLevels = !(th > 0 && pl > th);

  if (invalidLevels || vgsTooLow || base.zeroDriveCurrent) {
    const diag = invalidLevels
      ? `转移/温度修正后 Vth(${th.toFixed(3)}V) ≥ Vpl(${pl.toFixed(3)}V)`
      : base.zeroDriveCurrent
        ? '驱动电流为 0 mA'
        : `转移修正后欠驱 Vgs(${base.vgsEff.toFixed(2)}V) ≤ Vpl(${Math.max(pl, vplCheck).toFixed(2)}V)`;
    const drive: GateDriveResult = {
      ...base,
      vplEff: pl,
      vthEff: th,
      vplCheck,
      vgsTooLow: vgsTooLow || invalidLevels,
      vgsLowOverdrive,
      clampedOff: cc && (base.sinkLimitA ?? Infinity) > pl / base.rTotOff,
      iOnEff: 0,
      iOffEff: invalidLevels ? 0 : Math.min(base.sinkLimitA ?? Infinity, Math.max(0, pl) / base.rTotOff),
      iOnRiEff: 0,
      iOffFiEff: invalidLevels ? 0 : base.iOffFiEff,
      iOnDelayEff: 0,
      iOffDelayEff: invalidLevels ? 0 : base.iOffDelayEff,
      usedParamsDesc: `${base.usedParamsDesc} · ${diag}`,
    };
    return {
      drive,
      ratio,
      spanRatio,
      busScale,
      useQ,
      useSets,
      usesCiss,
      modelLabel,
      shapeSource,
      refTransferV: refEnd,
      refQgPlateauV,
      refDeltaMv,
      workPlateauDeltaV,
      paddedZero: workTransfer.paddedZero,
      zeroPadSource: workTransfer.zeroPadSource,
      notes,
      fallbackReasons,
    };
  }

  let rise = 0;
  let fall = 0;
  let areaOn = 0;
  let areaOff = 0;
  const gate = (v: number) => th + ((pl - th) * (v - first)) / (end - first);
  for (let j = 1; j < path.length; j++) {
    const [i0, v0] = path[j - 1];
    const [i1, v1] = path[j];
    const knots = q.map((row) => row[0]).filter((v) => v > v0 && v < v1);
    let a = v0;
    for (const b of [...knots, v1]) {
      const dq = charge(b) - charge(a);
      if (dq <= 0) {
        a = b;
        continue;
      }
      const on = gateRamp(
        base.vgsEff - gate(a),
        base.vgsEff - gate(b),
        base.rTotOn,
        cc ? base.iOnEff : Infinity,
        cc,
      );
      const off = gateRamp(gate(b), gate(a), base.rTotOff, base.sinkLimitA);
      const current = (v: number) => (i0 + ((i1 - i0) * (v - v0)) / (v1 - v0)) / amps;
      rise += dq / on.amps;
      fall += dq / off.amps;
      areaOn += (current(a + (b - a) * on.meanProgress) * dq) / on.amps;
      areaOff += (current(b - (b - a) * off.meanProgress) * dq) / off.amps;
      a = b;
    }
  }

  const riseWeight = rise > 0 ? Math.min(1, Math.max(0, areaOn / rise)) : base.riseWeight;
  const fallWeight = fall > 0 ? Math.min(1, Math.max(0, areaOff / fall)) : base.fallWeight;
  const busShiftDesc =
    Math.abs(workPlateauDeltaV) > 1e-6
      ? `（含 Vds 平台偏移 ${workPlateauDeltaV >= 0 ? '+' : ''}${(workPlateauDeltaV * 1000).toFixed(0)} mV）`
      : '';
  const drive: GateDriveResult = {
    ...base,
    vplEff: pl,
    vthEff: th,
    vplCheck,
    vgsTooLow,
    vgsLowOverdrive,
    clampedOff: cc && (base.sinkLimitA ?? Infinity) > pl / base.rTotOff,
    iOnEff: cc ? base.iOnEff : (base.vgsEff - pl) / base.rTotOn,
    iOffEff: Math.min(base.sinkLimitA ?? Infinity, pl / base.rTotOff),
    iOnRiEff: rise > 0 ? 1 / rise : 0,
    iOffFiEff: fall > 0 ? 1 / fall : 0,
    riseWeight,
    fallWeight,
    iOnDelayEff: gateRamp(
      base.vgsEff,
      base.vgsEff - th,
      base.rTotOn,
      cc ? base.iOnEff : Infinity,
      cc,
    ).amps,
    iOffDelayEff: gateRamp(base.vgsEff, pl, base.rTotOff, base.sinkLimitA).amps,
    usedParamsDesc: `${base.usedParamsDesc} · 转移曲线修正后 Vpl=${pl.toFixed(3)} V${busShiftDesc}`,
  };

  return {
    drive,
    ratio,
    spanRatio,
    busScale,
    useQ,
    useSets,
    usesCiss,
    modelLabel,
    shapeSource,
    refTransferV: refEnd,
    refQgPlateauV,
    refDeltaMv,
    workPlateauDeltaV,
    paddedZero: workTransfer.paddedZero,
    zeroPadSource: workTransfer.zeroPadSource,
    notes,
    fallbackReasons,
  };
}
