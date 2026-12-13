import test from 'node:test';
import assert from 'node:assert/strict';
import { mapPaths, keyOf, coordinates, matrixModel, poles, type PathModel } from '../core/pathMatrix';
import { solveThermalJob } from '../core/solver';
import { parseThermalProject, serializeThermalProject } from '../core/advancedAnalysis';
import { validateLibrary } from '../../../integration/thermalLibrary';
import type { ThermalJob } from '../../../contracts/thermalContracts';

function path(name: string, r: number): PathModel {
  return { name, kind: 'Foster', plane: 'pad', stages: [{ r, c: 1 / r }] };
}
function job(items: PathModel[]): ThermalJob {
  const { paths, size } = mapPaths(items);
  return {
    jobId: 'test',
    model: matrixModel(paths, size, []),
    sourceBindings: {},
    stages: [1, 0].map((w, i) => ({
      id: String(i),
      label: 'step',
      durationSec: 1,
      fixedPowerW: { Q1: 0, Q2: w },
    })),
    options: { cycles: 1, mode: 'transient', tAmbC: 25, enableElectroThermalFeedback: false },
  };
}
test('ordered paths, cooling, contributions and project round trip', () => {
  const items = [path('Q11', 5), path('Q12', 2), path('Q21', 1), path('Q22', 4)];
  const j = job(items);
  const file = parseThermalProject(
    serializeThermalProject({ ...j, packageModels: {}, name: 'board', library: items }),
  );
  assert.ok(file.ok, file.errors.join());
  assert.deepEqual(file.project!.library, items);
  const r = solveThermalJob({ ...j, model: file.project!.model });
  assert.ok(r.valid, r.errors.join());
  const e = Math.exp(-1),
    end = 2 * (1 - e) * e;
  assert.ok(Math.abs(r.tPadSeriesC.Q1.at(-1)! - 25 - end) < 1e-9);
  assert.ok(Math.abs(r.contributions![0][1] - end) < 1e-9);
  assert.equal(r.contributions![0][0], 0);
  assert.equal(solveThermalJob(job(items.slice(1))).valid, false);
  const steady = solveThermalJob({ ...j, options: { ...j.options, mode: 'steady' } });
  assert.equal(steady.tPadSeriesC.Q1[0], 27);
});
test('50 entries, name parsing, conflicts and snapshot isolation', () => {
  const items = Array.from({ length: 49 }, (_, k) => path(keyOf(1 + Math.floor(k / 7), (k % 7) + 1), 1));
  const { paths, size } = mapPaths(items);
  assert.equal(size, 7);
  items[0].stages[0].r = 42;
  assert.equal(paths.Q11.stages[0].r, 1);
  assert.equal(mapPaths([path('Q12', 4)], paths).paths.Q11.stages[0].r, 1);
  assert.equal(coordinates('Q10_12').j, 12);
  assert.throws(() => coordinates('Q111'));
  assert.throws(() => mapPaths([path('Q12', 1), path('Q1_2', 1)]));
  validateLibrary([...items, path('Q88', 1)]);
  assert.throws(() => validateLibrary([...items, path('Q88', 1), path('Q99', 1)]));
});
test('two-stage Cauer driving point matches the ladder at s=1', () => {
  const p = poles({
    ...path('Q11', 1),
    kind: 'Cauer',
    stages: [
      { r: 1, c: 2 },
      { r: 3, c: 4 },
    ],
  });
  assert.ok(
    Math.abs(p.reduce((s, x) => s + x.r / (1 + x.tau), 0) - 1 / (2 + 1 / (1 + 1 / (4 + 1 / 3)))) < 1e-10,
  );
});
