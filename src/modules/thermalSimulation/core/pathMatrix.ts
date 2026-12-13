import type { StepResponseThermalModel, ThermalSourceId } from '../../../contracts/thermalContracts';

export interface PathModel {
  name: string;
  plane: 'pad' | 'junction';
  kind: 'Foster' | 'Cauer' | 'R' | 'off';
  stages: { r: number; c: number }[];
  version?: number;
  updated?: string;
  origin?: string;
  score?: number;
  boundary?: string;
}
export type Paths = Record<string, PathModel>;
export const keyOf = (i: number, j: number) => (i < 10 && j < 10 ? 'Q' + i + j : 'Q' + i + '_' + j);
export function coordinates(name: string) {
  const m = /^Q(?:([1-9])([1-9])|([1-9]\d*)[_-]([1-9]\d*))(?:[_ -].*)?$/i.exec(name.trim());
  if (!m) throw Error(name + ' 无法识别，请使用 Q12 或 Q10_12');
  const i = Number(m[3] ?? m[1]),
    j = Number(m[4] ?? m[2]);
  if (Math.max(i, j) > 50) throw Error('编号范围为 1–50');
  return { i, j, key: keyOf(i, j) };
}
export const resistance = (p: PathModel) => p.stages.reduce((a, s) => a + s.r, 0);

// Diagonalize C^(-1/2) G C^(-1/2) for a Cauer ladder driven at node zero.
// The driving-point residues are squared projections, not individual ladder R*C.
export function poles(p: PathModel) {
  const s = p.stages,
    n = s.length;
  if (
    [p.boundary, p.origin, p.updated].some((x) => x !== undefined && typeof x !== 'string') ||
    (p.score != null && !Number.isFinite(p.score)) ||
    (p.version != null && !Number.isSafeInteger(p.version))
  )
    throw Error('模型元数据无效');
  if (
    !['pad', 'junction'].includes(p.plane) ||
    typeof p.name !== 'string' ||
    !p.name.trim() ||
    !Array.isArray(s) ||
    n > 32 ||
    !['off', 'R', 'Foster', 'Cauer'].includes(p.kind)
  )
    throw Error('模型格式无效');
  if (p.kind === 'off') {
    if (n) throw Error('无耦合不能带 RC 参数');
    return [];
  }
  if (
    !n ||
    (p.kind === 'R' && n !== 1) ||
    s.some(
      (x) =>
        !(x.r > 0 && Number.isFinite(x.r)) ||
        (p.kind !== 'R' && !(x.c > 0 && Number.isFinite(x.c) && x.r * x.c > 0 && Number.isFinite(x.r * x.c))),
    )
  )
    throw Error(p.name + ' 的 R/C 应为有限正数');
  if (p.kind !== 'Cauer') return s.map((x) => ({ r: x.r, tau: p.kind === 'R' ? 0 : x.r * x.c }));
  const a = Array.from({ length: n }, () => new Float64Array(n)),
    v = new Float64Array(n);
  v[0] = 1;
  s.forEach(({ r, c }, i) => {
    a[i][i] = (1 / r + (i ? 1 / s[i - 1].r : 0)) / c;
    if (i + 1 < n) a[i][i + 1] = a[i + 1][i] = -1 / r / Math.sqrt(c * s[i + 1].c);
  });
  for (let k = 0; k < 60; k++) {
    let done = true;
    for (let i = 0; i < n; i++)
      for (let j = i + 1; j < n; j++) {
        const b = a[i][j];
        if (Math.abs(b) <= 1e-14 * Math.sqrt(a[i][i] * a[j][j])) continue;
        done = false;
        const angle = 0.5 * Math.atan2(2 * b, a[j][j] - a[i][i]),
          c = Math.cos(angle),
          d = Math.sin(angle);
        const rotate = (x: Float64Array) => {
          const u = x[i];
          x[i] = c * u - d * x[j];
          x[j] = d * u + c * x[j];
        };
        rotate(v);
        a.forEach(rotate);
        for (let h = 0; h < n; h++) {
          const u = a[i][h];
          a[i][h] = c * u - d * a[j][h];
          a[j][h] = d * u + c * a[j][h];
        }
        a[i][j] = a[j][i] = 0;
      }
    if (done) break;
  }
  const out = s.map((_, i) => ({ tau: 1 / a[i][i], r: v[i] ** 2 / s[0].c / a[i][i] }));
  if (
    out.some((x) => !(x.tau > 0 && Number.isFinite(x.tau + x.r))) ||
    Math.abs(out.reduce((t, x) => t + x.r, 0) / resistance(p) - 1) > 1e-6
  )
    throw Error('Cauer 转换精度不足');
  return out;
}
export function mapPaths(models: PathModel[], previous: Paths = {}) {
  const paths = { ...previous },
    seen = new Set<string>();
  let size = 0;
  for (const m of models) {
    const { i, j, key } = coordinates(m.name);
    if (seen.has(key)) throw Error(key + ' 映射重复，请先重命名');
    seen.add(key);
    poles(m);
    paths[key] = structuredClone(m);
  }
  for (const name of Object.keys(paths)) {
    const { i, j } = coordinates(name);
    size = Math.max(size, i, j);
  }
  return { paths, size };
}
export function checkPaths(paths: Paths, n: number) {
  const missing: string[] = [],
    errors: string[] = [],
    warnings: string[] = [];
  const planes = new Set<string>(),
    conditions = new Set<string>();
  for (let i = 1; i <= n; i++)
    for (let j = 1; j <= n; j++) {
      const key = keyOf(i, j),
        p = paths[key];
      if (!p) {
        missing.push(key);
        continue;
      }
      try {
        poles(p);
      } catch (e) {
        errors.push(key + ' ' + String(e));
        continue;
      }
      if (p.kind === 'off') {
        if (i === j) errors.push(key + ' 自热不能关闭');
        continue;
      }
      planes.add(p.plane);
      if (p.boundary) conditions.add(p.boundary);
      const q = paths[keyOf(j, i)];
      if (
        j > i &&
        q &&
        Math.abs(resistance(p) - resistance(q)) > 0.2 * Math.max(resistance(p), resistance(q))
      )
        warnings.push(key + ' 与反向热阻相差超过 20%');
    }
  if (planes.size > 1) errors.push('不能混用焊盘与结温响应');
  if (conditions.size > 1) warnings.push('散热边界条件不同，请核实');
  return { missing, errors, warnings };
}
export function matrixModel(paths: Paths, n: number, labels: string[]): StepResponseThermalModel {
  const sourceIds = Array.from({ length: n }, (_, i) => ('Q' + (i + 1)) as ThermalSourceId);
  const terms = sourceIds.map((_, i) =>
    sourceIds.map((_, j) => {
      const path = paths[keyOf(i + 1, j + 1)];
      return path ? poles(path) : [];
    }),
  );
  const taus = terms
    .flat(2)
    .map((x) => x.tau)
    .filter((x) => x > 0);
  const end = 40 * (taus.length ? Math.max(...taus) : 1);
  const start = taus.length ? Math.min(...taus) / 100 : 0.01;
  const timeSec = [
    0,
    ...Array.from({ length: 48 }, (_, i) =>
      Math.exp(Math.log(start) + ((Math.log(end) - Math.log(start)) * i) / 47),
    ),
  ];
  const plane = Object.values(paths).find((p) => p.kind !== 'off')?.plane ?? 'pad';
  return {
    id: 'rc-path-matrix',
    source: 'WAVE-RC',
    schemaVersion: '1.1.0',
    revision: 1,
    createdAtIso: new Date().toISOString(),
    kind: 'step_response',
    topology: 'matrix',
    name: n + ' × ' + n + ' 独立 RC 热矩阵',
    sourceIds,
    paths,
    padLabels: sourceIds.map((id, i) => labels[i] || id),
    referencePlane: plane,
    plateauVerified: true,
    // Export real response samples as well as analytical paths for other viewers.
    timeSec,
    zCurvesKPerW: terms.map((row) =>
      row.map((cell) =>
        timeSec.map((t) => cell.reduce((a, x) => a + x.r * (x.tau ? -Math.expm1(-t / x.tau) : 1), 0)),
      ),
    ),
  };
}
