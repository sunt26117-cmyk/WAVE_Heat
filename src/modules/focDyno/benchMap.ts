/**
 * FOC DynoLab V3 - Measured 2D MAP Interpolation Engine (Delaunay Triangulation)
 *
 * Uses Delaunator (ISC License, https://github.com/mapbox/delaunator) to triangulate
 * voltage-grouped, strictly monotone forward-motoring dynamometer measurements in
 * span-normalized (RPM, I_bus or T_shaft) coordinates.
 *
 * Units: SI (torque in N·m, current in A, voltage in V); speed in RPM.
 * `rows` in `Hit` are 0-based indices into the input `data` (e.g. CalibrationReport.evaluatedPoints).
 */

import Delaunator from 'delaunator';
import type { NormalizedDynoPoint } from './dynoCalibrator';

type Point = Pick<NormalizedDynoPoint, 'nRpm' | 'tNm' | 'iBusA' | 'vBusV'>;

export type Axis = 'iBusA' | 'tNm';

export interface Hit {
  value: number;
  rows: number[];
  weights: number[];
  edge: number;
}

export interface BenchMapGrid {
  find: (rpm: number, input: number) => Hit;
  count: number;
}

export function makeMap(
  data: readonly Point[],
  voltage: number,
  axis: Axis,
  tolerance = 0.01,
  maxEdge = 0.8
): BenchMapGrid {
  if (
    ![voltage, tolerance, maxEdge].every(Number.isFinite) ||
    voltage <= 0 ||
    tolerance < 0 ||
    tolerance >= 1 ||
    maxEdge <= 0
  ) {
    throw Error('电压或网格设置无效');
  }

  const points = data
    .map((p, row) => ({
      x: p.nRpm,
      y: p[axis],
      v: p.vBusV,
      row,
      z: axis === 'iBusA' ? p.tNm : p.iBusA,
    }))
    .filter(
      (p) =>
        [p.x, p.y, p.v, p.z].every(Number.isFinite) &&
        p.x > 0 &&
        p.y > 0 &&
        p.z > 0 &&
        Math.abs(p.v - voltage) <= voltage * tolerance
    )
    .sort((a, b) => a.x - b.x || a.y - b.y);

  if (!points.length) {
    throw Error('该电压档没有正转电动测点');
  }

  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (a.x === b.x && (a.y === b.y || a.z >= b.z)) {
      throw Error('同转速重复或折返，请检查重复记录和控制分支');
    }
  }

  const x0 = points[0].x;
  const dx = points[points.length - 1].x - x0 || 1;
  let y0 = Infinity;
  let ymax = -Infinity;
  for (const p of points) {
    y0 = Math.min(y0, p.y);
    ymax = Math.max(ymax, p.y);
  }
  const dy = ymax - y0 || 1;
  const uv = points.map((p) => [(p.x - x0) / dx, (p.y - y0) / dy]);
  const tri = points.length >= 3 ? Delaunator.from(uv).triangles : new Uint32Array();
  const len = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  function find(rpm: number, input: number): Hit {
    if (![rpm, input].every(Number.isFinite) || rpm <= 0 || input <= 0) {
      throw Error('仅正转电动区');
    }
    const same = points.find((p) => p.x === rpm && p.y === input);
    if (same) {
      return { value: same.z, rows: [same.row], weights: [1], edge: 0 };
    }
    const u = (rpm - x0) / dx;
    const v = (input - y0) / dy;
    let sparse = false;
    for (let j = 0; j < tri.length; j += 3) {
      const ids = [tri[j], tri[j + 1], tri[j + 2]];
      const [a, b, c] = ids.map((i) => uv[i]);
      const d = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
      if (Math.abs(d) < 1e-10) continue;
      const s = ((b[1] - c[1]) * (u - c[0]) + (c[0] - b[0]) * (v - c[1])) / d;
      const t = ((c[1] - a[1]) * (u - c[0]) + (a[0] - c[0]) * (v - c[1])) / d;
      const weights = [s, t, 1 - s - t];
      if (!weights.every((w) => Number.isFinite(w) && w >= -1e-9 && w <= 1 + 1e-9)) continue;
      const edge = Math.max(len(a, b), len(b, c), len(c, a));
      if (edge > maxEdge) {
        sparse = true;
        continue;
      }
      return {
        rows: ids.map((i) => points[i].row),
        weights,
        edge,
        value: ids.reduce((z, i, k) => z + weights[k] * points[i].z, 0),
      };
    }
    throw Error(sparse ? '测点间距过大' : '测点不成面或查询超出实测范围');
  }

  return { find, count: points.length };
}
