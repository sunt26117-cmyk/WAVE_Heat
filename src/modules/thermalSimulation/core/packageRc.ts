/**
 * 4-Stage Junction-to-Pad Package RC Model Kernel (Zero DOM / React Dependencies)
 *
 * Supports:
 * - Physical Cauer 4-stage RC (directly chained Junction -> Pad -> PCB)
 * - Datasheet Foster 4-stage RC (automatically converted to exact equivalent physical Cauer ladder
 *   using time-scale normalized polynomial continued-fraction division)
 * - Parsing quick text / CSV / JSON / SPICE .subckt pastes
 * - Built-in automotive MOSFET package presets (TOLL / TDSON-8 / D2PAK-7)
 */

import {
  THERMAL_CONTRACTS_SCHEMA_VERSION,
  type PackageRcForm,
  type PackageRcModel,
  type RcStageSpec,
} from '../../../contracts/thermalContracts';

export interface NormalizedPackageCauer {
  valid: boolean;
  stages: RcStageSpec[];
  totalRthKPerW: number;
  convertedFromFoster: boolean;
  warnings: string[];
  errors: string[];
}

/**
 * Pure time-scale normalized Foster -> Cauer continued-fraction conversion (zero external imports).
 * Input: Foster stages (R_k > 0 [K/W], C_k > 0 [J/K]), where tau_k = R_k * C_k.
 * Output: Exact equivalent physical Cauer ladder from Junction (node 0) to Pad (grounded reference).
 */
export function convertFosterToCauerPure(fosterStages: RcStageSpec[]): {
  valid: boolean;
  stages: RcStageSpec[];
  error?: string;
} {
  const cleaned = fosterStages
    .filter((s) => Number.isFinite(s.r) && s.r > 0 && Number.isFinite(s.c) && s.c > 0)
    .map((s) => ({ r: s.r, c: s.c, tau: s.r * s.c, label: s.label }))
    .sort((a, b) => a.tau - b.tau);

  const n = cleaned.length;
  if (n === 0) {
    return { valid: false, stages: [], error: '至少需要 1 阶有效的正值 RC 参数。' };
  }
  if (n === 1) {
    return {
      valid: true,
      stages: [{ r: cleaned[0].r, c: cleaned[0].c, label: cleaned[0].label || 'Stage 1' }],
    };
  }

  // Merge nearly identical time constants to avoid ill-conditioned zero-pole cancellation
  const merged: Array<{ r: number; tau: number; label?: string }> = [];
  for (const st of cleaned) {
    const prev = merged[merged.length - 1];
    if (prev && Math.abs(st.tau - prev.tau) / Math.max(prev.tau, 1e-12) < 1e-4) {
      const rSum = prev.r + st.r;
      prev.tau = (prev.r * prev.tau + st.r * st.tau) / rSum;
      prev.r = rSum;
    } else {
      merged.push({ r: st.r, tau: st.tau, label: st.label });
    }
  }

  const m = merged.length;
  if (m === 1) {
    return {
      valid: true,
      stages: [{ r: merged[0].r, c: merged[0].tau / merged[0].r, label: merged[0].label || 'Stage 1' }],
    };
  }

  // Normalize time by geometric mean of tau for optimal Float64 conditioning
  const logMeanTau = merged.reduce((acc, s) => acc + Math.log(s.tau), 0) / m;
  const tauScale = Math.exp(logMeanTau);
  const poles = merged.map((s) => ({ r: s.r, tau: s.tau / tauScale }));

  // Build Z(s) = Num(s) / Den(s) = sum_k r_k / (1 + tau_k * s)
  // Polynomials stored as ascending powers of s: p[0] + p[1]*s + p[2]*s^2 + ...
  const polyMulLinear = (poly: number[], a: number, b: number): number[] => {
    const out = new Array(poly.length + 1).fill(0);
    for (let i = 0; i < poly.length; i++) {
      out[i] += poly[i] * a;
      out[i + 1] += poly[i] * b;
    }
    return out;
  };

  let den = [1];
  for (const p of poles) {
    den = polyMulLinear(den, 1, p.tau);
  }

  const num = new Array(m).fill(0);
  for (let k = 0; k < m; k++) {
    let term = [poles[k].r];
    for (let j = 0; j < m; j++) {
      if (j === k) continue;
      term = polyMulLinear(term, 1, poles[j].tau);
    }
    for (let i = 0; i < term.length; i++) {
      num[i] += term[i];
    }
  }

  // Cauer I continued-fraction expansion of Y(s) = Den(s) / Num(s) at s -> infinity:
  // Y(s) = C1*s + 1 / (R1 + 1 / (C2*s + 1 / (R2 + ...)))
  let A = [...den]; // degree m
  let B = [...num]; // degree m - 1

  const trimTrailing = (arr: number[]): number[] => {
    const copy = [...arr];
    while (copy.length > 1 && Math.abs(copy[copy.length - 1]) < 1e-14 * Math.max(1, Math.abs(copy[0]))) {
      copy.pop();
    }
    return copy;
  };

  const cauer: RcStageSpec[] = [];
  for (let k = 0; k < m; k++) {
    A = trimTrailing(A);
    B = trimTrailing(B);
    const degA = A.length - 1;
    const degB = B.length - 1;
    if (degA !== degB + 1 || Math.abs(B[degB]) < 1e-18) {
      return { valid: false, stages: [], error: `Foster→Cauer 第 ${k + 1} 阶数值病态，请检查 RC 数值。` };
    }
    const cNorm = A[degA] / B[degB];
    if (!Number.isFinite(cNorm) || cNorm <= 0) {
      return { valid: false, stages: [], error: `Foster→Cauer 转换出现非正热容 (第 ${k + 1} 阶)。` };
    }

    // Remainder A_rem(s) = A(s) - cNorm * s * B(s)
    const Arem = new Array(degA).fill(0);
    for (let i = 0; i < degA; i++) {
      Arem[i] = A[i] - (i >= 1 ? cNorm * B[i - 1] : 0);
    }
    const AremClean = trimTrailing(Arem);

    // Extract R_k: B(s) / Arem(s) = R_k + Brem(s)/Arem(s)
    if (AremClean.length - 1 !== degB || Math.abs(AremClean[degB]) < 1e-18) {
      // Last stage fallback: Z_rem(0) = B[0] / AremClean[0]
      const rLast = B[0] / AremClean[0];
      if (!Number.isFinite(rLast) || rLast <= 0) {
        return { valid: false, stages: [], error: `Foster→Cauer 末阶热阻提取失败。` };
      }
      cauer.push({
        r: rLast,
        c: cNorm * tauScale,
        label: `Cauer ${k + 1}`,
      });
      break;
    }

    const rVal = B[degB] / AremClean[degB];
    if (!Number.isFinite(rVal) || rVal <= 0) {
      return { valid: false, stages: [], error: `Foster→Cauer 转换出现非正热阻 (第 ${k + 1} 阶)。` };
    }
    cauer.push({
      r: rVal,
      c: cNorm * tauScale,
      label: `Cauer ${k + 1}`,
    });

    // Next remainder B_rem(s) = B(s) - rVal * Arem(s) (degree drops by 1)
    const Brem = new Array(degB).fill(0);
    for (let i = 0; i < degB; i++) {
      Brem[i] = B[i] - rVal * AremClean[i];
    }
    A = AremClean;
    B = trimTrailing(Brem);
  }

  // Verify DC Rth conservation
  const rSumFoster = merged.reduce((acc, s) => acc + s.r, 0);
  const rSumCauer = cauer.reduce((acc, s) => acc + s.r, 0);
  if (Math.abs(rSumCauer - rSumFoster) / Math.max(rSumFoster, 1e-9) > 1e-3) {
    return {
      valid: false,
      stages: [],
      error: `Foster→Cauer 稳态热阻守恒校验失败 (${rSumFoster.toFixed(4)} vs ${rSumCauer.toFixed(4)} K/W)。`,
    };
  }

  return { valid: true, stages: cauer };
}

/**
 * Validates and normalizes a PackageRcModel into a physical Cauer ladder ready for Junction -> Pad chaining.
 */
export function normalizePackageRcToCauer(pkg: PackageRcModel | null | undefined): NormalizedPackageCauer {
  if (!pkg) {
    return {
      valid: false,
      stages: [],
      totalRthKPerW: 0,
      convertedFromFoster: false,
      warnings: [],
      errors: ['未提供结-焊盘封装 RC 模型。'],
    };
  }
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!Array.isArray(pkg.stages) || pkg.stages.length === 0) {
    errors.push(`封装模型「${pkg.name}」至少需要 1 阶 RC。`);
  }

  const validStages: RcStageSpec[] = [];
  (pkg.stages || []).forEach((st, idx) => {
    if (!Number.isFinite(st.r) || st.r <= 0) {
      errors.push(`封装模型「${pkg.name}」第 ${idx + 1} 阶热阻 R 必须为正数。`);
      return;
    }
    if (!Number.isFinite(st.c) || st.c < 0) {
      errors.push(`封装模型「${pkg.name}」第 ${idx + 1} 阶热容 C 不能为负数。`);
      return;
    }
    if (pkg.form === 'foster' && st.c <= 0) {
      errors.push(`Foster 封装模型「${pkg.name}」第 ${idx + 1} 阶热容 C 必须大于 0。`);
      return;
    }
    validStages.push({
      r: st.r,
      c: st.c,
      label: st.label || `Stage ${idx + 1}`,
    });
  });

  if (errors.length > 0) {
    return {
      valid: false,
      stages: [],
      totalRthKPerW: 0,
      convertedFromFoster: false,
      warnings,
      errors,
    };
  }

  if (pkg.form === 'foster') {
    const conv = convertFosterToCauerPure(validStages);
    if (!conv.valid) {
      return {
        valid: false,
        stages: [],
        totalRthKPerW: 0,
        convertedFromFoster: true,
        warnings,
        errors: [conv.error || 'Foster 转 Cauer 失败。'],
      };
    }
    const totalRthKPerW = conv.stages.reduce((acc, s) => acc + s.r, 0);
    return {
      valid: true,
      stages: conv.stages,
      totalRthKPerW,
      convertedFromFoster: true,
      warnings,
      errors: [],
    };
  }

  const totalRthKPerW = validStages.reduce((acc, s) => acc + s.r, 0);
  return {
    valid: true,
    stages: validStages,
    totalRthKPerW,
    convertedFromFoster: false,
    warnings,
    errors: [],
  };
}

export function createPackageRcModel(params: {
  id?: string;
  name: string;
  form: PackageRcForm;
  stages: RcStageSpec[];
  source?: string;
  packageName?: string;
  devicePartNumber?: string;
}): PackageRcModel {
  const totalRthKPerW = params.stages.reduce((acc, s) => acc + (Number.isFinite(s.r) ? s.r : 0), 0);
  return {
    id: params.id || `pkg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    schemaVersion: THERMAL_CONTRACTS_SCHEMA_VERSION,
    revision: 1,
    createdAtIso: new Date().toISOString(),
    source: params.source || 'UserPackageImport',
    name: params.name,
    form: params.form,
    stages: params.stages.map((s, i) => ({ r: s.r, c: s.c, label: s.label || `Stage ${i + 1}` })),
    totalRthKPerW,
    packageName: params.packageName,
    devicePartNumber: params.devicePartNumber,
  };
}

/**
 * Parses a pasted 4-stage (or 1..8 stage) RC text block in any of these formats:
 * - JSON: { name, form, stages: [{r, c}] } or [{r, c}]
 * - CSV / TSV / whitespace rows: "R1, C1" (or "R1, tau1" when secondColMode === 'tau')
 * - SPICE snippet containing R1..Rn and C1..Cn lines (with optional m/u/n/k suffixes)
 */
export function parsePackageRcText(
  rawText: string,
  opts: { form: PackageRcForm; secondColMode?: 'c' | 'tau'; name?: string }
): { ok: boolean; model?: PackageRcModel; error?: string } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, error: '粘贴内容为空。' };
  }

  // 1. JSON format
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      const form: PackageRcForm =
        parsed?.form === 'foster' || parsed?.form === 'cauer' ? parsed.form : opts.form;
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.stages) ? parsed.stages : null;
      if (!arr || arr.length === 0) {
        return { ok: false, error: 'JSON 中未找到 stages 数组。' };
      }
      const stages: RcStageSpec[] = arr.map((item: any, idx: number) => {
        const r = Number(item.r ?? item.R ?? item.rth);
        const c =
          item.c !== undefined || item.C !== undefined || item.cth !== undefined
            ? Number(item.c ?? item.C ?? item.cth)
            : Number(item.tau) / r;
        return { r, c, label: item.label || `Stage ${idx + 1}` };
      });
      const model = createPackageRcModel({
        name: parsed?.name || opts.name || '导入的 4 阶封装 RC',
        form,
        stages,
      });
      const check = normalizePackageRcToCauer(model);
      if (!check.valid) return { ok: false, error: check.errors.join('；') };
      return { ok: true, model };
    } catch (e) {
      return { ok: false, error: `JSON 解析失败：${e instanceof Error ? e.message : String(e)}` };
    }
  }

  // Helper for engineering suffixes (m, u, n, p, k) with optional physical units (F, s, K/W, J/K, Ohm)
  const parseEngNum = (tok: string): number => {
    const cleaned = tok.trim().replace(/^[a-zA-Z_][a-zA-Z0-9_]*\s*[:=]\s*/, '');
    const m = cleaned.match(
      /^([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)(meg|k|m|u|µ|n|p)?(?:f|s|j\/k|k\/w|ohm|Ω|ws\/k)?$/i,
    );
    if (!m) return NaN;
    const base = parseFloat(m[1]);
    const suf = (m[2] || '').toLowerCase();
    const mult: Record<string, number> = {
      meg: 1e6,
      k: 1e3,
      m: 1e-3,
      u: 1e-6,
      µ: 1e-6,
      n: 1e-9,
      p: 1e-12,
    };
    return base * (mult[suf] ?? 1);
  };

  // 2. SPICE lines check (R_th1 n1 n2 0.12 / C_th1 n1 0 2.5m)
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('//') && !l.startsWith('*'));

  const spiceRs: number[] = [];
  const spiceCs: number[] = [];
  for (const line of lines) {
    const parts = line.split(/[\s,;]+/).filter(Boolean);
    if (parts.length >= 4 && /^r/i.test(parts[0])) {
      const val = parseEngNum(parts[3]);
      if (Number.isFinite(val) && val > 0) spiceRs.push(val);
    } else if (parts.length >= 4 && /^c/i.test(parts[0])) {
      const val = parseEngNum(parts[3]);
      if (Number.isFinite(val) && val >= 0) spiceCs.push(val);
    }
  }
  if (spiceRs.length >= 1 && spiceRs.length === spiceCs.length) {
    const stages = spiceRs.map((r, i) => ({ r, c: spiceCs[i], label: `Stage ${i + 1}` }));
    const model = createPackageRcModel({
      name: opts.name || `SPICE ${stages.length}阶封装 RC`,
      form: opts.form,
      stages,
    });
    const check = normalizePackageRcToCauer(model);
    if (!check.valid) return { ok: false, error: check.errors.join('；') };
    return { ok: true, model };
  }

  // 3. CSV / TSV / Space-separated / key=value 2-column rows: R, C (or R, tau)
  const stages: RcStageSpec[] = [];
  for (const line of lines) {
    // Strip leading stage label like "Stage 1:" or "1." before parsing values
    const strippedLine = line.replace(/^(?:stage|阶|第)\s*\d+\s*[:：\-]?\s*/i, '');
    const tokens = strippedLine
      .split(/[\s,;\t]+/)
      .map((t) => parseEngNum(t))
      .filter((v) => Number.isFinite(v));
    if (tokens.length >= 2) {
      const r = tokens[0];
      const second = tokens[1];
      const c = opts.secondColMode === 'tau' ? (r > 0 ? second / r : NaN) : second;
      stages.push({ r, c, label: `Stage ${stages.length + 1}` });
    }
  }

  if (stages.length === 0) {
    return { ok: false, error: '未识别到有效的 (R, C) 数值行。支持每行 “R, C”、SPICE 网表或 JSON。' };
  }

  const model = createPackageRcModel({
    name: opts.name || `导入 ${stages.length} 阶封装 RC`,
    form: opts.form,
    stages,
  });
  const check = normalizePackageRcToCauer(model);
  if (!check.valid) return { ok: false, error: check.errors.join('；') };
  return { ok: true, model };
}

/** Built-in typical 4-stage automotive MOSFET Junction-to-Pad RC presets for fast setup. */
export const DEFAULT_PACKAGE_RC_PRESETS: PackageRcModel[] = [
  createPackageRcModel({
    id: 'preset_toll_4rc',
    name: 'TOLL / H-PSOF8L 典型 4阶 (Rth,jc≈0.55 K/W)',
    form: 'cauer',
    packageName: 'TOLL',
    stages: [
      { r: 0.04, c: 0.0008, label: 'Die / 芯片表层' },
      { r: 0.11, c: 0.0045, label: 'Die Attach / 焊料' },
      { r: 0.18, c: 0.025, label: 'Leadframe / 铜框架' },
      { r: 0.22, c: 0.12, label: 'Case→Pad / 焊盘界面' },
    ],
  }),
  createPackageRcModel({
    id: 'preset_tdson8_4rc',
    name: 'TDSON-8 典型 4阶 (Rth,jc≈0.95 K/W)',
    form: 'cauer',
    packageName: 'TDSON-8',
    stages: [
      { r: 0.07, c: 0.0005, label: 'Die / 芯片表层' },
      { r: 0.18, c: 0.003, label: 'Die Attach / 焊料' },
      { r: 0.32, c: 0.018, label: 'Leadframe / 铜框架' },
      { r: 0.38, c: 0.085, label: 'Case→Pad / 焊盘界面' },
    ],
  }),
  createPackageRcModel({
    id: 'preset_d2pak7_4rc',
    name: 'D2PAK-7 / TO-263 典型 4阶 (Rth,jc≈0.42 K/W)',
    form: 'cauer',
    packageName: 'D2PAK-7',
    stages: [
      { r: 0.03, c: 0.0012, label: 'Die / 芯片表层' },
      { r: 0.08, c: 0.007, label: 'Die Attach / 焊料' },
      { r: 0.14, c: 0.045, label: 'Leadframe / 铜基板' },
      { r: 0.17, c: 0.22, label: 'Case→Pad / 焊盘界面' },
    ],
  }),
];
