import { readCurves } from './physics/switchingCurves';
import type { MosfetDevice, RdsOnPoint, RdsTempPoint, TripletValue } from './types';
import {
  isPmosDevice,
  normalizeChannelType,
  normalizeMagnitudeTriplet,
} from './polarity';

export interface ParseResult {
  devices: MosfetDevice[];
  error: string | null;
  warnings: string[];
}

type UnknownRecord = Record<string, unknown>;

function isRecord(v: unknown): v is UnknownRecord {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function toNumOrNull(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!trimmed || /^(null|na|n\/a|-|—|none)$/i.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * 大小写不敏感地按别名顺序查找对象键
 */
function pickKey(obj: UnknownRecord | undefined, aliases: string[]): unknown {
  if (!obj) return undefined;
  for (const key of aliases) {
    if (key in obj && obj[key] !== undefined) return obj[key];
  }
  const lowerMap = new Map<string, string>();
  for (const k of Object.keys(obj)) {
    lowerMap.set(k.toLowerCase(), k);
  }
  for (const key of aliases) {
    const found = lowerMap.get(key.toLowerCase());
    if (found && obj[found] !== undefined) return obj[found];
  }
  return undefined;
}

function normalizeTriplet(raw: unknown): TripletValue {
  if (isRecord(raw)) {
    return {
      min: toNumOrNull(pickKey(raw, ['min', 'Min', 'MIN'])),
      typ: toNumOrNull(pickKey(raw, ['typ', 'Typ', 'TYP', 'typical', 'val', 'value'])),
      max: toNumOrNull(pickKey(raw, ['max', 'Max', 'MAX'])),
    };
  }
  const scalar = toNumOrNull(raw);
  if (scalar !== null) {
    return { min: null, typ: scalar, max: null };
  }
  return { min: null, typ: null, max: null };
}

function hasAnyTripletValue(t: TripletValue | undefined): boolean {
  if (!t) return false;
  return (
    (typeof t.min === 'number' && Number.isFinite(t.min)) ||
    (typeof t.typ === 'number' && Number.isFinite(t.typ)) ||
    (typeof t.max === 'number' && Number.isFinite(t.max))
  );
}

function normalizeRdsTable(raw: unknown): RdsOnPoint[] {
  if (!Array.isArray(raw)) return [];
  const rows: RdsOnPoint[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const rawVgs = toNumOrNull(pickKey(entry, ['vgs_V', 'vgs', 'Vgs']));
    if (rawVgs === null) continue;
    const rawId = toNumOrNull(pickKey(entry, ['id_test_A', 'id_A', 'id_test', 'id']));
    rows.push({
      vgs_V: Math.abs(rawVgs),
      id_test_A: rawId !== null ? Math.abs(rawId) : null,
      tj_test_C: toNumOrNull(pickKey(entry, ['tj_test_C', 'tj_C', 'tj_test', 'tj'])) ?? 25,
      min_mOhm: toNumOrNull(pickKey(entry, ['min_mOhm', 'min'])),
      typ_mOhm: toNumOrNull(pickKey(entry, ['typ_mOhm', 'typ'])),
      max_mOhm: toNumOrNull(pickKey(entry, ['max_mOhm', 'max'])),
    });
  }
  return rows;
}

function normalizeTempCurve(raw: unknown): RdsTempPoint[] {
  if (!Array.isArray(raw)) return [];
  const pts: RdsTempPoint[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const tj = toNumOrNull(pickKey(entry, ['tj_C', 'tj', 'temp_C']));
    const k = toNumOrNull(pickKey(entry, ['k_norm', 'k', 'factor']));
    if (tj !== null && k !== null && k > 0) {
      pts.push({ tj_C: tj, k_norm: k });
    }
  }
  return pts;
}

/**
 * 统计单个器件当前实际缺失的电性/测试条件字段路径，便于导入提示与器件库审计
 */
export function collectMissingDeviceFields(mos: MosfetDevice): string[] {
  const missing: string[] = [];
  const s = mos.static_params;
  const d = mos.dynamic_params;
  const b = mos.body_diode;
  const pmos = isPmosDevice(mos);

  if (!Array.isArray(s?.rds_on_table) || s.rds_on_table.length === 0) {
    missing.push('static_params.rds_on_table');
  }
  if (!Array.isArray(s?.rds_temp_curve) || s.rds_temp_curve.length < 2) {
    missing.push('static_params.rds_temp_curve');
  }
  if (!hasAnyTripletValue(s?.vgs_th_V)) missing.push('static_params.vgs_th_V');
  if (toNumOrNull(s?.vgs_th_temp_coeff_mV_C) === null) missing.push('static_params.vgs_th_temp_coeff_mV_C');

  // PMOS 仅用于 100% 直通/防反接开关，不考核开关动态电荷与体二极管反向恢复缺失项
  if (pmos) {
    return missing;
  }

  if (!hasAnyTripletValue(s?.vgs_plateau_V)) missing.push('static_params.vgs_plateau_V');
  if (!hasAnyTripletValue(s?.rg_int_Ohm)) missing.push('static_params.rg_int_Ohm');

  if (toNumOrNull(d?.test_cond?.vds_V) === null) missing.push('dynamic_params.test_cond.vds_V');
  if (toNumOrNull(d?.test_cond?.id_A) === null) missing.push('dynamic_params.test_cond.id_A');
  if (toNumOrNull(d?.test_cond?.vgs_V) === null) missing.push('dynamic_params.test_cond.vgs_V');
  if (!hasAnyTripletValue(d?.qg_total_nC)) missing.push('dynamic_params.qg_total_nC');
  if (!hasAnyTripletValue(d?.qgs_nC)) missing.push('dynamic_params.qgs_nC');
  if (!hasAnyTripletValue(d?.qgs2_nC)) missing.push('dynamic_params.qgs2_nC');
  if (!hasAnyTripletValue(d?.qgd_nC)) missing.push('dynamic_params.qgd_nC');
  if (!hasAnyTripletValue(d?.qoss_nC)) missing.push('dynamic_params.qoss_nC');
  if (!hasAnyTripletValue(d?.ciss_pF)) missing.push('dynamic_params.ciss_pF');
  if (!hasAnyTripletValue(d?.coss_pF)) missing.push('dynamic_params.coss_pF');
  if (!hasAnyTripletValue(d?.crss_pF)) missing.push('dynamic_params.crss_pF');
  if (!hasAnyTripletValue(d?.td_on_ns)) missing.push('dynamic_params.td_on_ns');
  if (!hasAnyTripletValue(d?.td_off_ns)) missing.push('dynamic_params.td_off_ns');

  if (toNumOrNull(b?.test_cond?.if_A) === null) missing.push('body_diode.test_cond.if_A');
  if (!hasAnyTripletValue(b?.vsd_V)) missing.push('body_diode.vsd_V');
  if (toNumOrNull(b?.vsd_temp_coeff_mV_C) === null) missing.push('body_diode.vsd_temp_coeff_mV_C');
  if (!hasAnyTripletValue(b?.trr_ns)) missing.push('body_diode.trr_ns');
  if (!hasAnyTripletValue(b?.qrr_nC)) missing.push('body_diode.qrr_nC');

  return missing;
}

function absOrNull(n: number | null): number | null {
  return n !== null ? Math.abs(n) : null;
}

export function normalizeMosfetDevice(raw: UnknownRecord): MosfetDevice {
  const rawMeta = isRecord(raw.meta) ? raw.meta : {};
  const rawStatic = isRecord(raw.static_params) ? raw.static_params : {};
  const rawDyn = isRecord(raw.dynamic_params) ? raw.dynamic_params : {};
  const rawDynCond = isRecord(rawDyn.test_cond) ? rawDyn.test_cond : undefined;
  const rawDiode = isRecord(raw.body_diode) ? raw.body_diode : {};
  const rawDiodeCond = isRecord(rawDiode.test_cond) ? rawDiode.test_cond : undefined;
  const rawAudit = isRecord(raw.extraction_audit) ? raw.extraction_audit : {};

  const rawVdsMax = toNumOrNull(pickKey(rawMeta, ['vds_max_V', 'vds_max', 'bvdss_V', 'vds']));
  const rawChannelStr =
    typeof rawMeta.channel_type === 'string'
      ? rawMeta.channel_type.trim()
      : typeof raw.channel_type === 'string'
        ? raw.channel_type.trim()
        : '';
  const channelType = normalizeChannelType(rawChannelStr, rawVdsMax);
  const isPmos = channelType === 'P-Channel';

  const vdsMaxAbs = rawVdsMax !== null && Math.abs(rawVdsMax) > 0 ? Math.abs(rawVdsMax) : 40;
  const rawVgsMax = toNumOrNull(
    pickKey(rawMeta, ['vgs_max_V', 'vgs_max', 'vgss_max_V', 'vgs_abs_max_V']),
  );
  const vgsMaxAbs = rawVgsMax !== null && Math.abs(rawVgsMax) > 0 ? Math.abs(rawVgsMax) : undefined;
  const rawIdMax = toNumOrNull(pickKey(rawMeta, ['id_max_25C_A', 'id_max_A', 'id_25C_A', 'id_max']));
  const idMaxAbs = rawIdMax !== null ? Math.abs(rawIdMax) : undefined;

  const rawAec = pickKey(rawMeta, ['aec_q101', 'aecQ101']);
  const aecQ101 =
    typeof rawAec === 'boolean'
      ? rawAec
      : typeof rawAec === 'string'
        ? /^(true|yes|1)$/i.test(rawAec.trim())
        : undefined;

  const missingFromJson = Array.isArray(rawAudit.missing_fields)
    ? rawAudit.missing_fields.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];

  const topPartNumber = pickKey(raw, ['part_number', 'partNumber', 'part', 'name']);
  const partNumberStr = String(
    pickKey(rawMeta, ['part_number', 'partNumber', 'part', 'name']) ?? topPartNumber ?? '',
  ).trim();

  const rawVthTc = toNumOrNull(
    pickKey(rawStatic, ['vgs_th_temp_coeff_mV_C', 'vth_tc_mV_C', 'vgs_th_tc']),
  );
  // PMOS 规格书若按代数符号把 |Vth| 随温度下降写成正数（如 +4.5 mV/°C），统一归算为幅值负温漂
  const vthTcNorm = isPmos && rawVthTc !== null && rawVthTc > 0 ? -rawVthTc : rawVthTc;

  const rawVsdTc = toNumOrNull(
    pickKey(rawDiode, ['vsd_temp_coeff_mV_C', 'vsd_tc_mV_C', 'vsd_tc']),
  );
  const vsdTcNorm = isPmos && rawVsdTc !== null && rawVsdTc > 0 ? -rawVsdTc : rawVsdTc;

  return {
    schema_version: typeof raw.schema_version === 'string' ? raw.schema_version : '2.0.0',
    meta: {
      part_number: partNumberStr,
      manufacturer:
        typeof rawMeta.manufacturer === 'string'
          ? rawMeta.manufacturer.trim()
          : typeof raw.manufacturer === 'string'
            ? raw.manufacturer.trim()
            : undefined,
      package:
        typeof rawMeta.package === 'string'
          ? rawMeta.package.trim()
          : typeof raw.package === 'string'
            ? raw.package.trim()
            : undefined,
      channel_type: channelType,
      vds_max_V: vdsMaxAbs,
      vgs_max_V: vgsMaxAbs,
      id_max_25C_A: idMaxAbs,
      aec_q101: aecQ101,
    },
    static_params: {
      rds_on_table: normalizeRdsTable(pickKey(rawStatic, ['rds_on_table', 'rds_table'])),
      rds_temp_curve: normalizeTempCurve(pickKey(rawStatic, ['rds_temp_curve', 'temp_curve'])),
      vgs_th_V: normalizeMagnitudeTriplet(
        normalizeTriplet(pickKey(rawStatic, ['vgs_th_V', 'vgs_th', 'vth_V', 'vth'])),
      ),
      vgs_th_temp_coeff_mV_C: vthTcNorm,
      vgs_plateau_V: normalizeMagnitudeTriplet(
        normalizeTriplet(
          pickKey(rawStatic, ['vgs_plateau_V', 'vgs_pl_V', 'vpl_V', 'vgs_plateau']),
        ),
      ),
      rg_int_Ohm: normalizeMagnitudeTriplet(
        normalizeTriplet(pickKey(rawStatic, ['rg_int_Ohm', 'rg_Ohm', 'rg_int', 'rg'])),
      ),
    },
    dynamic_params: {
      switching_curves: readCurves(rawDyn.switching_curves, { partNumber: partNumberStr || undefined }),
      test_cond: {
        vds_V: absOrNull(toNumOrNull(pickKey(rawDynCond, ['vds_V', 'vds', 'Vds']))),
        id_A: absOrNull(toNumOrNull(pickKey(rawDynCond, ['id_A', 'id', 'Id']))),
        vgs_V: absOrNull(toNumOrNull(pickKey(rawDynCond, ['vgs_V', 'vgs', 'Vgs']))),
      },
      qg_total_nC: normalizeMagnitudeTriplet(
        normalizeTriplet(pickKey(rawDyn, ['qg_total_nC', 'qg_nC', 'qg_total', 'qg'])),
      ),
      qgs_nC: normalizeMagnitudeTriplet(normalizeTriplet(pickKey(rawDyn, ['qgs_nC', 'qgs']))),
      qgs2_nC: normalizeMagnitudeTriplet(normalizeTriplet(pickKey(rawDyn, ['qgs2_nC', 'qgs2']))),
      qgd_nC: normalizeMagnitudeTriplet(normalizeTriplet(pickKey(rawDyn, ['qgd_nC', 'qgd']))),
      qoss_nC: normalizeMagnitudeTriplet(normalizeTriplet(pickKey(rawDyn, ['qoss_nC', 'qoss']))),
      ciss_pF: normalizeMagnitudeTriplet(normalizeTriplet(pickKey(rawDyn, ['ciss_pF', 'ciss']))),
      coss_pF: normalizeMagnitudeTriplet(normalizeTriplet(pickKey(rawDyn, ['coss_pF', 'coss']))),
      crss_pF: normalizeMagnitudeTriplet(normalizeTriplet(pickKey(rawDyn, ['crss_pF', 'crss']))),
      td_on_ns: normalizeMagnitudeTriplet(
        normalizeTriplet(pickKey(rawDyn, ['td_on_ns', 'td_on', 'tdon_ns'])),
      ),
      td_off_ns: normalizeMagnitudeTriplet(
        normalizeTriplet(pickKey(rawDyn, ['td_off_ns', 'td_off', 'tdoff_ns'])),
      ),
    },
    body_diode: {
      test_cond: {
        if_A: absOrNull(toNumOrNull(pickKey(rawDiodeCond, ['if_A', 'if', 'If', 'is_A']))),
        didt_A_us: absOrNull(toNumOrNull(pickKey(rawDiodeCond, ['didt_A_us', 'didt', 'di_dt']))),
        vr_V: absOrNull(toNumOrNull(pickKey(rawDiodeCond, ['vr_V', 'vr', 'Vr', 'vrr_V']))),
      },
      vsd_V: normalizeMagnitudeTriplet(
        normalizeTriplet(pickKey(rawDiode, ['vsd_V', 'vsd', 'vf_V'])),
      ),
      vsd_temp_coeff_mV_C: vsdTcNorm,
      trr_ns: normalizeMagnitudeTriplet(normalizeTriplet(pickKey(rawDiode, ['trr_ns', 'trr']))),
      qrr_nC: normalizeMagnitudeTriplet(normalizeTriplet(pickKey(rawDiode, ['qrr_nC', 'qrr']))),
    },
    extraction_audit: {
      source_pdf_name:
        typeof rawAudit.source_pdf_name === 'string' ? rawAudit.source_pdf_name.trim() : undefined,
      missing_fields: missingFromJson,
      notes: typeof rawAudit.notes === 'string' ? rawAudit.notes : undefined,
    },
  };
}

function isMosfetCandidateRecord(item: unknown): item is UnknownRecord {
  if (!isRecord(item)) return false;
  const hasParamsSection =
    isRecord(item.static_params) || isRecord(item.dynamic_params) || isRecord(item.body_diode);
  if (!hasParamsSection) return false;
  const rawMeta = isRecord(item.meta) ? item.meta : undefined;
  const partName = String(
    pickKey(rawMeta, ['part_number', 'partNumber', 'part', 'name']) ??
      pickKey(item, ['part_number', 'partNumber']) ??
      '',
  ).trim();
  return partName.length > 0;
}

/**
 * Strips // line comments and /* block comments *\/ outside JSON string literals.
 */
function stripJsonComments(input: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;
  const n = input.length;

  while (i < n) {
    const c = input[i];
    if (inString) {
      out += c;
      if (escaped) {
        escaped = false;
      } else if (c === '\\') {
        escaped = true;
      } else if (c === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (c === '"') {
      inString = true;
      out += c;
      i += 1;
      continue;
    }

    if (c === '/' && i + 1 < n && input[i + 1] === '/') {
      i += 2;
      while (i < n && input[i] !== '\n' && input[i] !== '\r') i += 1;
      continue;
    }

    if (c === '/' && i + 1 < n && input[i + 1] === '*') {
      i += 2;
      while (i + 1 < n && !(input[i] === '*' && input[i + 1] === '/')) i += 1;
      i = Math.min(n, i + 2);
      continue;
    }

    out += c;
    i += 1;
  }

  return out;
}

function tryParseJsonLenient(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const noComments = stripJsonComments(text);
    const cleaned = noComments.replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(cleaned);
  }
}

/**
 * Unwraps nested device collections such as:
 * - `[dev1, dev2]`
 * - `{ devices: [...] }` / `{ mosfets: [...] }` / `{ library: [...] }` / `{ mosfet_candidates: [...] }`
 * - `{ data: { devices: [...] } }`
 * - Dictionary map `{ "BSC014N04LS": { meta: ... }, "IAUT300N08S5": { meta: ... } }`
 */
function flattenPotentialDeviceItems(parsed: unknown, depth = 0): unknown[] {
  if (depth > 6) return [];
  if (Array.isArray(parsed)) {
    const out: unknown[] = [];
    for (const el of parsed) {
      if (Array.isArray(el)) {
        out.push(...flattenPotentialDeviceItems(el, depth + 1));
      } else if (isRecord(el) && !isMosfetCandidateRecord(el)) {
        const unwrapped = unwrapContainerRecord(el, depth + 1);
        if (unwrapped) out.push(...unwrapped);
        else out.push(el);
      } else {
        out.push(el);
      }
    }
    return out;
  }

  if (isRecord(parsed)) {
    if (isMosfetCandidateRecord(parsed)) {
      return [parsed];
    }
    const unwrapped = unwrapContainerRecord(parsed, depth + 1);
    if (unwrapped) return unwrapped;
    return [parsed];
  }

  return [];
}

function unwrapContainerRecord(rec: UnknownRecord, depth = 0): unknown[] | null {
  if (depth > 6) return null;
  const containerKeys = [
    'devices',
    'mosfets',
    'components',
    'library',
    'items',
    'parts',
    'candidates',
    'mosfet_list',
    'results',
    'list',
    'records',
    'data',
  ];
  for (const key of containerKeys) {
    const val = pickKey(rec, [key]);
    if (Array.isArray(val)) {
      const items = flattenPotentialDeviceItems(val, depth + 1);
      if (items.some((x) => isMosfetCandidateRecord(x))) return items;
    }
    if (isRecord(val)) {
      if (isMosfetCandidateRecord(val)) return [val];
      const nested = unwrapContainerRecord(val, depth + 1);
      if (nested && nested.length > 0) return nested;
    }
  }
  // Check if object is a keyed map of MOSFET records or contains arrays under arbitrary custom keys
  const collected: unknown[] = [];
  for (const val of Object.values(rec)) {
    if (isMosfetCandidateRecord(val)) {
      collected.push(val);
    } else if (Array.isArray(val)) {
      const flat = flattenPotentialDeviceItems(val, depth + 1).filter((x) =>
        isMosfetCandidateRecord(x),
      );
      if (flat.length > 0) collected.push(...flat);
    } else if (isRecord(val)) {
      const nested = unwrapContainerRecord(val, depth + 1);
      if (nested && nested.length > 0) collected.push(...nested);
    }
  }
  return collected.length > 0 ? collected : null;
}

/**
 * String-escape-aware balanced JSON block scanner.
 * Extracts multiple top-level `{...}` or `[...]` JSON blocks even when concatenated back-to-back,
 * separated by newlines/commas/Markdown ```json fences, or mixed with AI prose commentary.
 */
function extractTopLevelJsonBlocks(text: string): { blocks: unknown[]; parseFailures: number } {
  const blocks: unknown[] = [];
  let parseFailures = 0;
  const n = text.length;
  let i = 0;

  while (i < n) {
    const ch = text[i];
    if (ch !== '{' && ch !== '[') {
      i += 1;
      continue;
    }

    const start = i;
    const stack: string[] = [ch === '{' ? '}' : ']'];
    let inString = false;
    let escaped = false;
    let j = i + 1;

    while (j < n && stack.length > 0) {
      const c = text[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (c === '\\') {
          escaped = true;
        } else if (c === '"') {
          inString = false;
        }
      } else {
        if (c === '"') {
          inString = true;
        } else if (c === '{') {
          stack.push('}');
        } else if (c === '[') {
          stack.push(']');
        } else if (c === '}' || c === ']') {
          if (stack[stack.length - 1] === c) {
            stack.pop();
          } else {
            // Mismatched bracket inside prose — abort this candidate start
            break;
          }
        }
      }
      j += 1;
    }

    if (stack.length === 0) {
      const candidate = text.slice(start, j);
      try {
        blocks.push(tryParseJsonLenient(candidate));
        i = j;
        continue;
      } catch {
        parseFailures += 1;
      }
    }

    // Move past this opening bracket and keep scanning
    i = start + 1;
  }

  return { blocks, parseFailures };
}

/**
 * Parses one OR MANY MOSFET JSON definitions from pasted text or uploaded file(s).
 * Supports:
 * - Single JSON object `{ ... }`
 * - JSON array `[ { ... }, { ... } ]`
 * - Wrapped container `{ "devices": [...] }` / project JSON files
 * - Concatenated / NDJSON objects `{ ... }\n{ ... }` or `{ ... }, { ... }`
 * - Multiple Markdown ` ```json ... ``` ` code fences with surrounding text
 */
export function parseImportedMosJson(rawInput: string): ParseResult {
  const trimmedInput = rawInput.replace(/^\uFEFF/, '').trim();
  if (!trimmedInput) {
    return { devices: [], error: '请先粘贴或选择 MOSFET JSON 内容。', warnings: [] };
  }

  // Strip outer markdown fence if the whole input is a single fenced block
  const singleFenceStripped = trimmedInput
    .replace(/^```(?:json|jsonc|jsonl)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();

  let rawItems: unknown[] = [];
  let usedMultiBlockScanner = false;
  let lastSingleParseErr: string | null = null;

  // Step 1: Try parsing as a single standard or lenient (JSONC / trailing-comma) JSON document first
  try {
    const parsed = tryParseJsonLenient(singleFenceStripped);
    rawItems = flattenPotentialDeviceItems(parsed);
  } catch (err) {
    lastSingleParseErr = err instanceof Error ? err.message : String(err);
    // Step 2: Fallback to multi-block balanced scanner (handles multiple ```json blocks,
    // concatenated `{...}{...}`, comma-separated `{...},{...}`, NDJSON, or prose + JSON)
    usedMultiBlockScanner = true;
    const strippedFences = trimmedInput.replace(/```(?:json|jsonc|jsonl)?/gi, '\n');
    const scanned = extractTopLevelJsonBlocks(strippedFences);
    for (const block of scanned.blocks) {
      rawItems.push(...flattenPotentialDeviceItems(block));
    }
  }

  if (rawItems.length === 0) {
    return {
      devices: [],
      error: lastSingleParseErr
        ? `JSON 解析失败（未识别到有效 MOSFET JSON 对象）：${lastSingleParseErr}`
        : 'JSON 内容为空，未包含有效器件数据。',
      warnings: [],
    };
  }

  const validated: MosfetDevice[] = [];
  const warnings: string[] = [];
  const skippedInvalidCount = { count: 0 };
  const seenParts = new Map<string, number>();

  const hasAnyCandidate = rawItems.some((it) => isMosfetCandidateRecord(it));
  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    if (!isMosfetCandidateRecord(item)) {
      if (usedMultiBlockScanner || hasAnyCandidate) {
        // Ignore non-MOSFET JSON fragments or mixed metadata objects when valid devices exist
        skippedInvalidCount.count += 1;
        continue;
      }
      return {
        devices: [],
        error: `第 ${i + 1} 条记录缺少必须字段（meta.part_number 及 static_params / dynamic_params）。`,
        warnings: [],
      };
    }

    let normalized: MosfetDevice;
    try {
      normalized = normalizeMosfetDevice(item);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { devices: [], warnings, error: `第 ${i + 1} 条器件曲线无效：${msg}` };
    }
    const key = normalized.meta.part_number.toLowerCase();
    const existingIdx = seenParts.get(key);
    if (existingIdx !== undefined) {
      validated[existingIdx] = normalized;
      warnings.push(`同批次中存在重复型号 ${normalized.meta.part_number}，已按靠后定义覆盖合并。`);
    } else {
      seenParts.set(key, validated.length);
      validated.push(normalized);
    }

    const missing = collectMissingDeviceFields(normalized);
    if (missing.length > 0) {
      const preview = missing.slice(0, 6).join(', ');
      const suffix = missing.length > 6 ? ` 等共 ${missing.length} 项` : `（共 ${missing.length} 项）`;
      warnings.push(`${normalized.meta.part_number} 缺失参数：${preview}${suffix}`);
    }
  }

  if (validated.length === 0) {
    return {
      devices: [],
      error: '已识别到 JSON 结构，但均缺少 MOSFET 必须字段（meta.part_number / static_params / dynamic_params）。',
      warnings: [],
    };
  }

  if (skippedInvalidCount.count > 0) {
    warnings.unshift(`已自动忽略 ${skippedInvalidCount.count} 段非 MOSFET 器件结构的 JSON 片段。`);
  }

  return { devices: validated, error: null, warnings };
}
