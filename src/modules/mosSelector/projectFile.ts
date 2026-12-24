import { readCurves } from './physics/switchingCurves';
import type {
  MosfetDevice,
  MosfetWccaProject,
  OperatingConfig,
  SavedConfigPreset,
  SavedLocalProjectEntry,
} from './types';
import { normalizeOperatingConfig } from './presets';
import { saveFileDesktopAware, type SaveFileResult } from '../desktopBridge';

export const PROJECT_FORMAT_ID = 'mosfet-12v-wcca-project' as const;
export const PROJECT_VERSION = '1.0.0' as const;
export const LOCAL_PROJECTS_STORAGE_KEY = 'mosfet_wcca_saved_projects_v1';
export const SAVED_CONFIGS_STORAGE_KEY = 'mosfet_wcca_saved_sidebar_configs_v1';

export function sanitizeProjectFilename(name: string): string {
  const cleaned = (name || 'MOSFET_12V_WCCA_工程')
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return cleaned || 'MOSFET_12V_WCCA_工程';
}

export function buildProjectPayload(params: {
  name: string;
  notes?: string;
  config: OperatingConfig;
  devices: MosfetDevice[];
  activeIdx: number;
  compareIndices: number[];
  sweepRange: { start: number; end: number; step: number };
  savedConfigs?: SavedConfigPreset[];
}): MosfetWccaProject {
  const safeDevices = params.devices.length > 0 ? structuredClone(params.devices) : [];
  const safeActiveIdx = Math.min(Math.max(0, params.activeIdx), Math.max(0, safeDevices.length - 1));
  const safeCompare = params.compareIndices.filter((i) => i >= 0 && i < safeDevices.length);

  return {
    format: PROJECT_FORMAT_ID,
    version: PROJECT_VERSION,
    projectMeta: {
      name: params.name.trim() || '未命名车载12V选型工程',
      notes: params.notes?.trim() || '',
      updatedAt: new Date().toISOString(),
    },
    config: structuredClone(params.config),
    devices: safeDevices,
    activeIdx: safeActiveIdx,
    compareIndices: safeCompare.length > 0 ? safeCompare : [safeActiveIdx],
    sweepRange: { ...params.sweepRange },
    savedConfigs: Array.isArray(params.savedConfigs) ? structuredClone(params.savedConfigs) : undefined,
  };
}

export function serializeProjectJson(project: MosfetWccaProject): string {
  return JSON.stringify(project, null, 2);
}

export function parseProjectJson(rawText: string): {
  project: MosfetWccaProject | null;
  error: string | null;
} {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { project: null, error: '工程文件内容为空。' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return {
      project: null,
      error: `工程 JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!parsed || typeof parsed !== 'object') {
    return { project: null, error: '无效的工程文件结构。' };
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.format !== PROJECT_FORMAT_ID) {
    return {
      project: null,
      error: '该文件不是 MOSFET 12V WCCA 工程文件（缺少 format: "mosfet-12v-wcca-project" 标识）。若要导入单颗器件，请前往“器件库与导入”页面。',
    };
  }

  if (!Array.isArray(obj.devices) || obj.devices.length === 0) {
    return { project: null, error: '工程文件中缺少有效的 MOSFET 器件列表。' };
  }

  const validDevices = (obj.devices as MosfetDevice[]).filter(
    (d) =>
      d &&
      typeof d === 'object' &&
      d.meta &&
      typeof d.meta.part_number === 'string' &&
      d.meta.part_number.trim().length > 0 &&
      d.static_params &&
      Array.isArray(d.static_params.rds_on_table),
  );

  if (validDevices.length === 0) {
    return { project: null, error: '工程文件中的器件数据格式无效（缺少型号或 Rds(on) 表）。' };
  }

  try {
    for (const device of validDevices) {
      if (device.dynamic_params) {
        device.dynamic_params.switching_curves = readCurves(
          device.dynamic_params.switching_curves,
          { partNumber: device.meta?.part_number },
        );
      }
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { project: null, error: `工程中的开关曲线无效：${msg}` };
  }
  const normalizedConfig = normalizeOperatingConfig(obj.config);
  const metaRaw = (obj.projectMeta || {}) as Record<string, unknown>;
  const sweepRaw = (obj.sweepRange || {}) as Record<string, unknown>;

  const rawActive = typeof obj.activeIdx === 'number' ? Math.round(obj.activeIdx) : 0;
  const activeIdx = Math.min(Math.max(0, rawActive), validDevices.length - 1);

  const rawCompare = Array.isArray(obj.compareIndices)
    ? (obj.compareIndices as unknown[])
        .filter((i): i is number => typeof i === 'number' && Number.isInteger(i))
        .filter((i) => i >= 0 && i < validDevices.length)
    : [];

  const start = typeof sweepRaw.start === 'number' && Number.isFinite(sweepRaw.start) ? Math.max(0, sweepRaw.start) : 5;
  const end = typeof sweepRaw.end === 'number' && Number.isFinite(sweepRaw.end) ? Math.max(start + 1, sweepRaw.end) : 80;
  const step = typeof sweepRaw.step === 'number' && Number.isFinite(sweepRaw.step) ? Math.max(0.5, sweepRaw.step) : 5;

  const savedConfigs: SavedConfigPreset[] | undefined = Array.isArray(obj.savedConfigs)
    ? (obj.savedConfigs as unknown[])
        .filter(
          (item): item is Record<string, unknown> =>
            !!item && typeof item === 'object' && typeof (item as Record<string, unknown>).name === 'string',
        )
        .map((item, i) => ({
          id:
            typeof item.id === 'string' && item.id.trim()
              ? item.id
              : `cfg_imported_${Date.now()}_${i}`,
          name: String(item.name).trim() || `导入工况_${i + 1}`,
          updatedAt:
            typeof item.updatedAt === 'string' ? item.updatedAt : new Date().toISOString(),
          config: normalizeOperatingConfig(item.config),
        }))
    : undefined;

  const project: MosfetWccaProject = {
    format: PROJECT_FORMAT_ID,
    version: PROJECT_VERSION,
    projectMeta: {
      name:
        typeof metaRaw.name === 'string' && metaRaw.name.trim()
          ? metaRaw.name.trim()
          : '导入的车载12V选型工程',
      notes: typeof metaRaw.notes === 'string' ? metaRaw.notes : '',
      updatedAt:
        typeof metaRaw.updatedAt === 'string' ? metaRaw.updatedAt : new Date().toISOString(),
    },
    config: normalizedConfig,
    devices: validDevices,
    activeIdx,
    compareIndices: rawCompare.length > 0 ? Array.from(new Set(rawCompare)).sort((a, b) => a - b) : [activeIdx],
    sweepRange: { start, end, step },
    ...(savedConfigs && savedConfigs.length > 0 ? { savedConfigs } : {}),
  };

  return { project, error: null };
}

export function downloadProjectFile(project: MosfetWccaProject): Promise<SaveFileResult> {
  const json = serializeProjectJson(project);
  const baseName = sanitizeProjectFilename(project.projectMeta.name);
  const filename = `${baseName}.mosproj.json`;

  return saveFileDesktopAware(json, filename, {
    mimeType: 'application/json;charset=utf-8',
    filterName: 'MOSFET WCCA 工程文件',
    extensions: ['json'],
  });
}

export function loadLocalProjects(): SavedLocalProjectEntry[] {
  try {
    const raw = localStorage.getItem(LOCAL_PROJECTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is SavedLocalProjectEntry =>
        !!entry &&
        typeof entry.id === 'string' &&
        !!entry.project &&
        entry.project.format === PROJECT_FORMAT_ID,
    );
  } catch {
    return [];
  }
}

export function saveLocalProjects(entries: SavedLocalProjectEntry[]): void {
  try {
    localStorage.setItem(LOCAL_PROJECTS_STORAGE_KEY, JSON.stringify(entries.slice(0, 20)));
  } catch {
    // ignore quota errors
  }
}

export function upsertLocalProject(
  entries: SavedLocalProjectEntry[],
  project: MosfetWccaProject,
): SavedLocalProjectEntry[] {
  const existingIdx = entries.findIndex(
    (e) => e.project.projectMeta.name === project.projectMeta.name,
  );
  const id =
    existingIdx >= 0
      ? entries[existingIdx].id
      : `proj_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  const nextEntry: SavedLocalProjectEntry = { id, project: structuredClone(project) };
  const filtered = entries.filter((e) => e.id !== id);
  return [nextEntry, ...filtered].slice(0, 20);
}

export function loadSavedConfigs(): SavedConfigPreset[] {
  try {
    const raw = localStorage.getItem(SAVED_CONFIGS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is Record<string, unknown> =>
          !!item &&
          typeof item === 'object' &&
          typeof (item as Record<string, unknown>).id === 'string' &&
          typeof (item as Record<string, unknown>).name === 'string' &&
          !!(item as Record<string, unknown>).config,
      )
      .map((item) => ({
        id: String(item.id),
        name: String(item.name),
        updatedAt:
          typeof item.updatedAt === 'string' ? item.updatedAt : new Date().toISOString(),
        config: normalizeOperatingConfig(item.config),
      }));
  } catch {
    return [];
  }
}

export function saveSavedConfigs(configs: SavedConfigPreset[]): void {
  try {
    localStorage.setItem(SAVED_CONFIGS_STORAGE_KEY, JSON.stringify(configs.slice(0, 50)));
  } catch {
    // ignore quota errors
  }
}

export function upsertSavedConfig(
  list: SavedConfigPreset[],
  name: string,
  config: OperatingConfig,
): { nextList: SavedConfigPreset[]; saved: SavedConfigPreset; overwritten: boolean } {
  const cleanName = name.trim();
  const existingIdx = list.findIndex((item) => item.name === cleanName);
  const id =
    existingIdx >= 0
      ? list[existingIdx].id
      : `cfg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const saved: SavedConfigPreset = {
    id,
    name: cleanName,
    updatedAt: new Date().toISOString(),
    config: structuredClone(config),
  };
  const filtered = list.filter((item) => item.id !== id);
  return {
    nextList: [saved, ...filtered].slice(0, 50),
    saved,
    overwritten: existingIdx >= 0,
  };
}
