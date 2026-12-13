import { mapPaths, poles, type PathModel } from '../modules/thermalSimulation/core/pathMatrix';
const storageKey = 'wave.thermal.paths.v1';
export function validateLibrary(items: PathModel[]) {
  if (!Array.isArray(items) || items.length > 50) throw Error('模型库最多 50 个，请先导出或整理');
  const names = new Set<string>();
  for (const p of items) {
    poles(p);
    const id = p.name.trim().toUpperCase();
    if (names.has(id)) throw Error(id + ' 名称重复');
    names.add(id);
  }
  return items;
}
function load(): PathModel[] {
  try {
    return validateLibrary(JSON.parse(localStorage.getItem(storageKey) ?? '[]'));
  } catch {
    return [];
  }
}
let items = load();
const listeners = new Set<() => void>();
export const library = {
  read: () => items,
  subscribe: (cb: () => void) => {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  },
  save(next: PathModel[]) {
    validateLibrary(next);
    localStorage.setItem(storageKey, JSON.stringify(next));
    items = next;
    listeners.forEach((cb) => cb());
  },
  current: undefined as PathModel | undefined,
  auto: undefined as ((p: PathModel) => void) | undefined,
  pending: undefined as PathModel[] | undefined,
  push(models: PathModel[]) {
    if (!models.length) throw Error('请先选择热模型');
    mapPaths(models);
    this.pending = structuredClone(models);
    window.dispatchEvent(new Event('wave-rc-push'));
  },
};
