import type { GateDriveResult, ResolvedMosParams } from '../types';
import { gateRamp } from './gateRamp';

export type Point = [number, number];
export interface SwitchingCurves {
  crss_pF?: Point[];
  coss_pF?: Point[];
  ciss_pF?: Point[];
  qoss_test_V?: number;
  transfer?: { tj_C: number; points: Point[] }[];
  pre_miller_nC?: Point[];
}

function points(raw: unknown, name: string, increasing = false): Point[] | undefined {
  if (raw == null || (Array.isArray(raw) && !raw.length)) return;
  if (!Array.isArray(raw) || raw.length < 2) throw Error(name + ' 至少需要两个点');
  const result: Point[] = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length !== 2 || !row.every(Number.isFinite) ||
        row[0] < 0 || row[1] < 0 || (!increasing && !row[1])) {
      throw Error(name + ' 需要非负数值对，电容须大于零');
    }
    result.push([row[0], row[1]]);
  }
  result.sort((a,b) => a[0] - b[0]);
  if (result.some(([x,y],i) => i && (x === result[i-1][0] || (increasing && y <= result[i-1][1])))) {
    throw Error(name + ' 横坐标不能重复，转移及电荷曲线须严格递增');
  }
  return result;
}

export function readCurves(raw: unknown): SwitchingCurves | undefined {
  if (raw == null) return;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw Error('switching_curves 应为对象');
  const data = raw as SwitchingCurves;
  for (const name of Object.keys(data)) {
    if (!['crss_pF','coss_pF','ciss_pF','transfer','pre_miller_nC','qoss_test_V'].includes(name)) {
      throw Error('未知曲线字段 ' + name);
    }
  }
  const curves: SwitchingCurves = {};
  for (const key of ['crss_pF','coss_pF','ciss_pF','pre_miller_nC'] as const) {
    const series = points(data[key], key, key === 'pre_miller_nC');
    if (series) curves[key] = series;
  }
  if (data.qoss_test_V != null) {
    if (!(Number.isFinite(data.qoss_test_V) && data.qoss_test_V > 0)) throw Error('Qoss 测试电压须为正数');
    curves.qoss_test_V = data.qoss_test_V;
  }
  if (data.transfer != null) {
    if (!Array.isArray(data.transfer)) throw Error('transfer 应为数组');
    const temperatures = new Set<number>();
    for (const row of data.transfer) {
      const series = points(row?.points, 'transfer', true);
      if (!series || !Number.isFinite(row.tj_C) || temperatures.has(row.tj_C) || series[0][1] <= 0) {
        throw Error('transfer 需要唯一温度与有效的 Id、Vgs 数据');
      }
      temperatures.add(row.tj_C);
      (curves.transfer ??= []).push({tj_C: row.tj_C, points: series});
    }
    curves.transfer?.sort((a,b) => a.tj_C-b.tj_C);
  }
  return Object.keys(curves).length ? curves : undefined;
}

export function curveValue(series: Point[] | undefined, x: number) {
  if (!series || x < series[0][0]) return;
  for (let i=1; i<series.length; i++) {
    const [a,b] = series[i-1];
    const [c,d] = series[i];
    if (x <= c) return b + (d-b)*(x-a)/(c-a);
  }
}

// Integrate piecewise-linear C(V) and its first two voltage moments exactly.
export function moments(series: Point[] | undefined, voltage: number) {
  if (!series || voltage <= 0 || voltage > series[series.length-1][0]) return;
  let q = 0, e = 0, m2 = 0;
  let a = 0, ca = series[0][1];
  for (const [x,c] of series) {
    if (x === 0) continue;
    const b = Math.min(x, voltage);
    const h = b-a;
    const cb = ca+(c-ca)*h/(x-a);
    const mid = (a+b)/2;
    const cm = (ca+cb)/2;
    q += h*(ca+cb)/2;
    e += h*(a*ca+4*mid*cm+b*cb)/6;
    m2 += h*(a*a*ca+4*mid*mid*cm+b*b*cb)/6;
    if (x >= voltage) break;
    a = x;
    ca = c;
  }
  return {charge: q/1000, energy: e/1000, weight: e/(voltage*q),
    resistiveWeight: (e-m2/voltage)/(voltage*q)};
}

export function miller(p: ResolvedMosParams, bus: number) {
  const series = p.curves?.crss_pF;
  const work = moments(series,bus);
  const ref = moments(series,p.testCondDyn.vds_V);
  if (work && ref) return {...work, ratio: work.charge/ref.charge};
}

export function transferAt(p: ResolvedMosParams, tj: number, amps: number) {
  const rows = p.curves?.transfer;
  if (!rows || amps <= 0) return;
  const hi = rows.findIndex(row => row.tj_C >= tj);
  if (hi < 0) return;
  const upper = rows[hi];
  const lower = tj === upper.tj_C ? upper : rows[hi-1];
  if (!lower) return;
  const fraction = lower === upper ? 0 : (tj-lower.tj_C)/(upper.tj_C-lower.tj_C);
  const axis = [...new Set([0,amps,...lower.points.map(r=>r[0]),...upper.points.map(r=>r[0])])]
    .filter(i=>i<=amps).sort((a,b)=>a-b);
  // Many logarithmic Id plots start above 0 A. Anchor only below the first sample.
  function voltage(row: typeof upper, i: number) {
    const [minA, minV] = row.points[0];
    if (i >= minA) return curveValue(row.points,i);
    const threshold = (p.vth.typ ?? 0) + p.vthTc*(row.tj_C-25)/1000;
    if (threshold > 0 && threshold < minV) return threshold + (minV-threshold)*i/minA;
  }
  const path: Point[] = [];
  for (const i of axis) {
    const loV = voltage(lower,i);
    const hiV = voltage(upper,i);
    if (loV == null || hiV == null) return;
    path.push([i,loV+(hiV-loV)*fraction]);
  }
  return path;
}

// Use the test-point charge as scale. Interpolate pre-plateau Q(Vgs) when
// covered, otherwise assume constant Cgs over the current edge.
export function currentEdge(p: ResolvedMosParams, base: GateDriveResult, bus: number, tj: number,
  amps: number, cc: boolean) {
  if (!p.curves?.transfer) return;
  const path = transferAt(p,tj,amps);
  const ref = transferAt(p,25,p.testCondDyn.id_A);
  if (!path || !ref) return;
  const end = path[path.length-1][1];
  const refEnd = ref[ref.length-1][1];
  const delta = end-refEnd;
  const pl = base.vplEff + delta;
  const th = pl - (end-path[0][1])*(base.vplEff-base.vthEff)/(refEnd-ref[0][1]);
  if (!(th > 0 && pl > th)) return;
  const q = p.curves.pre_miller_nC;
  const q0 = curveValue(q,ref[0][1]), q1 = curveValue(q,refEnd);
  const useQ = q0 != null && q1 != null && curveValue(q,path[0][1]) != null && curveValue(q,end) != null;
  const charge = (v:number) => useQ ? curveValue(q,v)! : v;
  const c = curveValue(p.curves.ciss_pF,bus), cRef = curveValue(p.curves.ciss_pF,p.testCondDyn.vds_V);
  const scale = c && cRef ? c/cRef : 1;
  const ratio = scale*(charge(end)-charge(path[0][1]))/(charge(refEnd)-charge(ref[0][1]));
  let rise=0, fall=0, areaOn=0, areaOff=0;
  const gate = (v:number) => th+(pl-th)*(v-path[0][1])/(end-path[0][1]);
  for (let j=1;j<path.length;j++) {
    const [i0,v0] = path[j-1], [i1,v1] = path[j];
    const knots = useQ ? q!.map(r=>r[0]).filter(v=>v>v0 && v<v1) : [];
    let a=v0;
    for (const b of [...knots,v1]) {
      const dq = (charge(b)-charge(a))/(charge(end)-charge(path[0][1]));
      const on = gateRamp(base.vgsEff-gate(a),base.vgsEff-gate(b),base.rTotOn,cc?base.iOnEff:Infinity,cc);
      const off = gateRamp(gate(b),gate(a),base.rTotOff,base.sinkLimitA);
      const current = (v:number) => (i0+(i1-i0)*(v-v0)/(v1-v0))/amps;
      rise += dq/on.amps;
      fall += dq/off.amps;
      areaOn += current(a+(b-a)*on.meanProgress)*dq/on.amps;
      areaOff += current(b-(b-a)*off.meanProgress)*dq/off.amps;
      a=b;
    }
  }
  const drive: GateDriveResult = {...base, vplEff:pl, vthEff:th, vplCheck:base.vplCheck+delta,
    vgsTooLow:base.vgsEff-base.vplCheck-delta<=0.1 || base.vgsEff<=pl,
    vgsLowOverdrive:base.vgsEff-base.vplCheck-delta<1.2,
    clampedOff:cc && (base.sinkLimitA ?? Infinity)>pl/base.rTotOff,
    iOnEff:cc?base.iOnEff:(base.vgsEff-pl)/base.rTotOn,
    iOffEff:Math.min(base.sinkLimitA??Infinity,pl/base.rTotOff),
    iOnRiEff:1/rise, iOffFiEff:1/fall, riseWeight:areaOn/rise, fallWeight:areaOff/fall,
    iOnDelayEff:gateRamp(base.vgsEff,base.vgsEff-th,base.rTotOn,cc?base.iOnEff:Infinity,cc).amps,
    iOffDelayEff:gateRamp(base.vgsEff,pl,base.rTotOff,base.sinkLimitA).amps,
    usedParamsDesc:base.usedParamsDesc+' · 转移曲线修正后 Vpl='+pl.toFixed(3)+' V'};
  return {drive,ratio,useQ,usesCiss:!!(c && cRef)};
}
