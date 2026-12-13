/**
 * WAVE-Test Half-Bridge Single-Leg Temperature-Power `.lib` Dual-Mode Exporter
 *
 * Pure TypeScript, zero-DOM module offering BOTH export modes from a single selector dropdown:
 * - Mode A (`mode_a_rel_scale`):
 *   Takes real-time junction temperatures (`Tj_H`, `Tj_L`) and reference base powers (`Pbase_H`, `Pbase_L`),
 *   outputting real-time temperature-varying powers (`Ploss_H`, `Ploss_L`) via C1-continuous normalized
 *   polynomial scaling `k(Tj) / k(T_base)` fitted from HS/LS multi-temperature waveforms.
 * - Mode B (`mode_b_parametric`):
 *   Reuses `extractTempPowerRomModeB` + `generateModeBSpiceLib` (`HB_LOSS_ROM`) to export a full
 *   parametric half-bridge behavioral loss subcircuit (`I_ph Duty Fsw Vbus Tj_H Tj_L`) driven by the
 *   extracted Rds(Tj), Vsd(Tj), dead-time, and switching loss parameters.
 *
 * Strictly `.lib` only (no `.asy` or `.cir` generation). Includes built-in static netlist validation.
 */

import type { DptOperatingPoint } from '../dptAnalyzer';
import {
  evalTempMultiplier,
  extractTempPowerRomModeB,
  solveLinearSystemGaussian,
} from './tempPowerRomEngine';
import {
  generateModeBSpiceLib,
  validatePowerRomNetlist,
} from './tempPowerSpiceExporter';
import type { HalfBridgeTempSweepRow } from './ltspiceMosPrefill';

export type HalfBridgeLibExportMode = 'mode_a_rel_scale' | 'mode_b_parametric';

export interface HalfBridgeTempScaleFit {
  tRefC: number;
  tBaseC: number;
  c1PerC: number;
  c2PerC2: number;
  kAtBase: number;
  order: 0 | 1 | 2;
  maxRelErrPct: number;
  downgradedToLinear: boolean;
  sourceNote: string;
}

export interface HalfBridgeLibValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export interface HalfBridgeLibExportResult {
  mode: HalfBridgeLibExportMode;
  subcktName: string;
  fileName: string;
  netlist: string;
  validation: HalfBridgeLibValidation;
  summary: string;
  fitHigh?: HalfBridgeTempScaleFit;
  fitLow?: HalfBridgeTempScaleFit;
}

export interface GenerateHalfBridgeLibInput {
  mode: HalfBridgeLibExportMode;
  deviceLabel?: string;
  subcktName?: string;
  /** Multi-temperature HS/LS sweep rows extracted from waveforms (or single-leg model points). */
  sweepRows: HalfBridgeTempSweepRow[];
  /** Reference base temperature T_base (°C) at which Pbase_H / Pbase_L are defined (default 25°C). */
  baseTempC?: number;
  /** Fallback / parametric MOSFET parameters for Mode B (and single-temp fallback for Mode A). */
  parametric: {
    rdsOn25Mohm: number;
    rdsAlphaPerC: number;
    vsd25V: number;
    tDeadNs: number;
    vBusRefV: number;
    iRefA: number;
    fswHz: number;
    eOnUj: number;
    eOffUj: number;
    qRrNc: number;
    eonIncludesQrr?: boolean;
    dptPoints?: DptOperatingPoint[];
    referenceGateVoltageV?: number;
  };
}

const TEMP_MIN_C = -55;
const TEMP_MAX_C = 200;

function fmtSci(v: number): string {
  if (!Number.isFinite(v)) return '0';
  if (Math.abs(v) < 1e-15) return '0';
  return Number(v.toPrecision(7)).toString();
}

function sanitizeSubcktName(raw: string | undefined, fallback: string): string {
  const cleaned = (raw || fallback).replace(/[^A-Za-z0-9_]/g, '_').replace(/^_+/, '');
  return cleaned || fallback;
}

/**
 * Fits a normalized temperature multiplier `k(T) = 1 + c1*(T-25) + c2*(T-25)^2` from multi-temp power
 * samples, enforcing positivity (`k >= 0.1`) across [-55, 200]°C with automatic linear safeguard.
 */
export function fitHalfBridgePowerScalePoly(
  samples: Array<{ tjC: number; pW: number }>,
  tBaseC = 25,
  fallbackAlphaPerC = 0.0045
): HalfBridgeTempScaleFit {
  const tRefC = 25;
  const clean = samples.filter((s) => Number.isFinite(s.tjC) && Number.isFinite(s.pW) && s.pW > 1e-9);

  // Group duplicate temperatures
  const grouped = new Map<number, number[]>();
  for (const s of clean) {
    const key = Math.round(s.tjC * 2) / 2;
    const arr = grouped.get(key) ?? [];
    arr.push(s.pW);
    grouped.set(key, arr);
  }
  const pts = Array.from(grouped.entries())
    .map(([tjC, arr]) => ({ tjC, pW: arr.reduce((a, b) => a + b, 0) / arr.length }))
    .sort((a, b) => a.tjC - b.tjC);

  const evalErr = (pRef: number, c1: number, c2: number): number => {
    let maxErr = 0;
    for (const p of pts) {
      const pred = pRef * evalTempMultiplier(p.tjC, tRefC, c1, c2);
      const err = (Math.abs(pred - p.pW) / Math.max(1e-9, Math.abs(p.pW))) * 100;
      if (err > maxErr) maxErr = err;
    }
    return maxErr;
  };

  if (pts.length <= 1) {
    const c1 = Math.max(-0.004, Math.min(0.015, fallbackAlphaPerC));
    const kAtBase = Math.max(0.1, evalTempMultiplier(tBaseC, tRefC, c1, 0));
    return {
      tRefC,
      tBaseC,
      c1PerC: c1,
      c2PerC2: 0,
      kAtBase,
      order: Math.abs(c1) > 1e-9 ? 1 : 0,
      maxRelErrPct: 0,
      downgradedToLinear: false,
      sourceNote:
        pts.length === 1
          ? `单温点 (${pts[0].tjC.toFixed(0)}°C)，沿用 Rds 线性系数 α=${(c1 * 100).toFixed(2)}%/°C`
          : `无多温点波形，沿用 Rds 线性系数 α=${(c1 * 100).toFixed(2)}%/°C`,
    };
  }

  const solveLin = (): { pRef: number; c1: number } | null => {
    let s0 = 0, s1 = 0, s2 = 0, y0 = 0, y1 = 0;
    for (const p of pts) {
      const dT = p.tjC - tRefC;
      s0 += 1;
      s1 += dT;
      s2 += dT * dT;
      y0 += p.pW;
      y1 += dT * p.pW;
    }
    const sol = solveLinearSystemGaussian(
      [
        [s0, s1],
        [s1, s2],
      ],
      [y0, y1]
    );
    if (!sol || sol[0] <= 1e-12) return null;
    return { pRef: sol[0], c1: sol[1] / sol[0] };
  };

  if (pts.length >= 3) {
    let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0, y0 = 0, y1 = 0, y2 = 0;
    for (const p of pts) {
      const dT = p.tjC - tRefC;
      const dT2 = dT * dT;
      s0 += 1;
      s1 += dT;
      s2 += dT2;
      s3 += dT2 * dT;
      s4 += dT2 * dT2;
      y0 += p.pW;
      y1 += dT * p.pW;
      y2 += dT2 * p.pW;
    }
    const qSol = solveLinearSystemGaussian(
      [
        [s0, s1, s2],
        [s1, s2, s3],
        [s2, s3, s4],
      ],
      [y0, y1, y2]
    );
    if (qSol && qSol[0] > 1e-12) {
      const c1 = qSol[1] / qSol[0];
      const c2 = qSol[2] / qSol[0];
      let minK = Infinity;
      for (let T = TEMP_MIN_C; T <= TEMP_MAX_C; T += 5) {
        const k = evalTempMultiplier(T, tRefC, c1, c2);
        if (k < minK) minK = k;
      }
      if (minK > 0.1) {
        const kAtBase = Math.max(0.1, evalTempMultiplier(tBaseC, tRefC, c1, c2));
        return {
          tRefC,
          tBaseC,
          c1PerC: c1,
          c2PerC2: c2,
          kAtBase,
          order: 2,
          maxRelErrPct: evalErr(qSol[0], c1, c2),
          downgradedToLinear: false,
          sourceNote: `${pts.length} 温点实测二次拟合 (${pts[0].tjC.toFixed(0)}~${pts[pts.length - 1].tjC.toFixed(0)}°C)`,
        };
      }
    }
  }

  const lin = solveLin();
  if (lin) {
    let minK = Infinity;
    for (let T = TEMP_MIN_C; T <= TEMP_MAX_C; T += 5) {
      const k = evalTempMultiplier(T, tRefC, lin.c1, 0);
      if (k < minK) minK = k;
    }
    const safeC1 = minK > 0.1 ? lin.c1 : Math.max(-0.003, Math.min(0.012, lin.c1));
    const kAtBase = Math.max(0.1, evalTempMultiplier(tBaseC, tRefC, safeC1, 0));
    return {
      tRefC,
      tBaseC,
      c1PerC: safeC1,
      c2PerC2: 0,
      kAtBase,
      order: 1,
      maxRelErrPct: evalErr(lin.pRef, safeC1, 0),
      downgradedToLinear: pts.length >= 3,
      sourceNote: `${pts.length} 温点线性拟合 (${pts[0].tjC.toFixed(0)}~${pts[pts.length - 1].tjC.toFixed(0)}°C)`,
    };
  }

  return {
    tRefC,
    tBaseC,
    c1PerC: 0,
    c2PerC2: 0,
    kAtBase: 1,
    order: 0,
    maxRelErrPct: 0,
    downgradedToLinear: true,
    sourceNote: '温扫数据退化，保持常值倍率 1.0',
  };
}

/**
 * Evaluates Mode A real-time output power at arbitrary `(tjC, pBaseW)` matching the SPICE behavioral expression.
 */
export function evaluateModeAScaledPower(fit: HalfBridgeTempScaleFit, tjC: number, pBaseW: number): number {
  const tClamped = Math.max(TEMP_MIN_C, Math.min(TEMP_MAX_C, tjC));
  const k = evalTempMultiplier(tClamped, fit.tRefC, fit.c1PerC, fit.c2PerC2);
  const ratio = k / Math.max(0.1, fit.kAtBase);
  return Math.max(0, pBaseW * ratio);
}

/**
 * Static netlist validator for Mode A & Mode B half-bridge `.lib` exports.
 */
export function validateHalfBridgeLib(netlist: string, mode: HalfBridgeLibExportMode): HalfBridgeLibValidation {
  if (mode === 'mode_b_parametric') {
    const res = validatePowerRomNetlist(netlist);
    return {
      valid: res.valid,
      errors: res.errors,
      warnings: res.warnings,
    };
  }

  const errors: string[] = [];
  const warnings: string[] = [];
  const lines = netlist.split(/\r?\n/);
  const hasSubckt = lines.some((l) => /^\.SUBCKT\s+/i.test(l.trim()));
  const hasEnds = lines.some((l) => /^\.ENDS\b/i.test(l.trim()));
  if (!hasSubckt) errors.push('缺少 .SUBCKT 声明。');
  if (!hasEnds) errors.push('缺少 .ENDS 结束符。');
  if (/\bNaN\b|\bInfinity\b/i.test(netlist)) errors.push('网表包含非法 NaN / Infinity 数值。');
  if (!/limit\s*\(\s*V\(Tj_H\)\s*,\s*-55\s*,\s*200\s*\)/i.test(netlist)) {
    errors.push('缺少上管结温安全钳位 limit(V(Tj_H),-55,200)。');
  }
  if (!/limit\s*\(\s*V\(Tj_L\)\s*,\s*-55\s*,\s*200\s*\)/i.test(netlist)) {
    errors.push('缺少下管结温安全钳位 limit(V(Tj_L),-55,200)。');
  }
  if (!/B_Ploss_H\s+Ploss_H\s+0/i.test(netlist) || !/B_Ploss_L\s+Ploss_L\s+0/i.test(netlist)) {
    errors.push('缺少高低边实时输出功率行为源 B_Ploss_H / B_Ploss_L。');
  }

  return { valid: errors.length === 0, errors, warnings };
}

/**
 * Generates an LTspice `.lib` behavioral temperature-power model for a single half-bridge leg
 * in either Mode A (input Tj + Pbase -> real-time scaled Ploss) or Mode B (parametric HB_LOSS_ROM).
 */
export function generateHalfBridgeTempPowerLib(input: GenerateHalfBridgeLibInput): HalfBridgeLibExportResult {
  const deviceLabel = (input.deviceLabel || 'HalfBridge_MOS').trim();
  const baseTempC = Number.isFinite(input.baseTempC) ? input.baseTempC! : 25;

  if (input.mode === 'mode_a_rel_scale') {
    const subcktName = sanitizeSubcktName(input.subcktName, 'HB_LEG_LOSS_SCALE');
    const hsSamples: Array<{ tjC: number; pW: number }> = [];
    const lsSamples: Array<{ tjC: number; pW: number }> = [];

    for (const row of input.sweepRows) {
      if (row.pTotalHsW !== null && row.pTotalHsW > 1e-6) {
        hsSamples.push({ tjC: row.tjHighC, pW: row.pTotalHsW });
      }
      if (row.pTotalLsW !== null && row.pTotalLsW > 1e-6) {
        lsSamples.push({ tjC: row.tjLowC, pW: row.pTotalLsW });
      }
    }

    const fitHigh = fitHalfBridgePowerScalePoly(hsSamples, baseTempC, input.parametric.rdsAlphaPerC);
    const fitLow =
      lsSamples.length > 0
        ? fitHalfBridgePowerScalePoly(lsSamples, baseTempC, input.parametric.rdsAlphaPerC)
        : { ...fitHigh, sourceNote: `${fitHigh.sourceNote}（下管沿用上管温变规律）` };

    const lines: string[] = [
      `* =============================================================================`,
      `* WAVE-Test Half-Bridge Real-Time Temperature-Scaled Power Model (Mode A)`,
      `* Device: ${deviceLabel}`,
      `* Pins: Tj_H Tj_L Pbase_H Pbase_L Ploss_H Ploss_L`,
      `*   Tj_H, Tj_L       : Junction temperatures in degC (1 V = 1 degC, clamped [-55, 200])`,
      `*   Pbase_H, Pbase_L : Reference HS/LS power inputs at T_base=${baseTempC.toFixed(1)} degC (1 V = 1 W)`,
      `*   Ploss_H, Ploss_L : Real-time temperature-adjusted HS/LS power outputs (1 V = 1 W)`,
      `* High-Side Fit : ${fitHigh.sourceNote} (max err ${fitHigh.maxRelErrPct.toFixed(2)}%)`,
      `* Low-Side Fit  : ${fitLow.sourceNote} (max err ${fitLow.maxRelErrPct.toFixed(2)}%)`,
      `* Thermal Coupling Tip: Inject into Cauer thermal pin with B_Heat_H 0 Tj_H I=V(Ploss_H)`,
      `* =============================================================================`,
      `.SUBCKT ${subcktName} Tj_H Tj_L Pbase_H Pbase_L Ploss_H Ploss_L`,
      `.param Tref=25 Tbase=${fmtSci(baseTempC)}`,
      `.param c1_H=${fmtSci(fitHigh.c1PerC)} c2_H=${fmtSci(fitHigh.c2PerC2)} kbase_H=${fmtSci(fitHigh.kAtBase)}`,
      `.param c1_L=${fmtSci(fitLow.c1PerC)} c2_L=${fmtSci(fitLow.c2PerC2)} kbase_L=${fmtSci(fitLow.kAtBase)}`,
      `* Clamped delta-T helper nodes (avoids negative-base exponent issues below Tref across SPICE engines)`,
      `B_dT_H dT_H 0 V=limit(V(Tj_H),-55,200)-Tref`,
      `B_dT_L dT_L 0 V=limit(V(Tj_L),-55,200)-Tref`,
      `* High-Side real-time temperature-scaled power output (V = W)`,
      `B_Ploss_H Ploss_H 0 V=max(0, V(Pbase_H)*((1 + c1_H*V(dT_H) + c2_H*V(dT_H)*V(dT_H))/kbase_H))`,
      `* Low-Side real-time temperature-scaled power output (V = W)`,
      `B_Ploss_L Ploss_L 0 V=max(0, V(Pbase_L)*((1 + c1_L*V(dT_L) + c2_L*V(dT_L)*V(dT_L))/kbase_L))`,
      `* High-impedance input terminations to avoid floating-node singular matrix`,
      `R_tjH Tj_H 0 1G`,
      `R_tjL Tj_L 0 1G`,
      `R_pbH Pbase_H 0 1G`,
      `R_pbL Pbase_L 0 1G`,
      `.ENDS ${subcktName}`,
    ];

    const netlist = lines.join('\n');
    const validation = validateHalfBridgeLib(netlist, 'mode_a_rel_scale');
    const summary = `模式 A (温变倍率缩放) · HS: ${fitHigh.sourceNote} · LS: ${fitLow.sourceNote}`;
    return {
      mode: 'mode_a_rel_scale',
      subcktName,
      fileName: `${subcktName}.lib`,
      netlist,
      validation,
      summary,
      fitHigh,
      fitLow,
    };
  }

  // Mode B: Reuse full parametric HB_LOSS_ROM engine & exporter
  const subcktName = sanitizeSubcktName(input.subcktName, 'HB_LOSS_ROM');
  const rdsTempSamples: Array<{ tjC: number; rdsMohm: number }> = [];
  for (const row of input.sweepRows) {
    if (row.rdsHighMohm !== null && row.rdsHighMohm > 0) {
      rdsTempSamples.push({ tjC: row.tjHighC, rdsMohm: row.rdsHighMohm });
    }
    if (row.rdsLowMohm !== null && row.rdsLowMohm > 0) {
      rdsTempSamples.push({ tjC: row.tjLowC, rdsMohm: row.rdsLowMohm });
    }
  }

  // Build DPT operating points for Mode B (prefer user's DPT LUT, else synthesize from sweep rows or scalar)
  let dptPoints: DptOperatingPoint[] =
    input.parametric.dptPoints && input.parametric.dptPoints.length > 0
      ? input.parametric.dptPoints.map((pt) => ({ ...pt }))
      : [];

  if (dptPoints.length === 0) {
    const fromSweep: DptOperatingPoint[] = [];
    for (let i = 0; i < input.sweepRows.length; i++) {
      const r = input.sweepRows[i];
      const eTot = (r.eSwCycleHsUj ?? 0) + (r.eSwCycleLsUj ?? 0);
      if (eTot > 1e-4 && (r.vBusV ?? input.parametric.vBusRefV) > 1 && (r.iLoadEstA ?? input.parametric.iRefA) > 0.5) {
        const eOnEst = eTot * 0.6;
        const eOffEst = eTot * 0.4;
        fromSweep.push({
          id: `sweep_${i}`,
          vBusV: r.vBusV ?? input.parametric.vBusRefV,
          iLoadA: r.iLoadEstA ?? input.parametric.iRefA,
          tjC: r.tjHighC,
          rgOhm: 4.7,
          eOnUj: eOnEst,
          eOffUj: eOffEst,
          qRrNc: r.qRrNcEst ?? input.parametric.qRrNc,
          eOnSansQrrUj: eOnEst,
        });
      }
    }
    if (fromSweep.length > 0) {
      dptPoints = fromSweep;
    } else {
      const eOn = Math.max(0.01, input.parametric.eOnUj);
      const eOff = Math.max(0.01, input.parametric.eOffUj);
      dptPoints = [
        {
          id: 'scalar_base',
          vBusV: Math.max(1, input.parametric.vBusRefV),
          iLoadA: Math.max(0.5, input.parametric.iRefA),
          tjC: 25,
          rgOhm: 4.7,
          eOnUj: eOn,
          eOffUj: eOff,
          qRrNc: Math.max(0, input.parametric.qRrNc),
          eOnSansQrrUj: input.parametric.eonIncludesQrr ? Math.max(0, eOn - input.parametric.qRrNc * 1e-3 * input.parametric.vBusRefV * 0.5) : eOn,
        },
      ];
    }
  }

  const modeBRes = extractTempPowerRomModeB({
    dptPoints,
    rdsOn25Mohm: Math.max(0.1, input.parametric.rdsOn25Mohm),
    rdsTempSamples: rdsTempSamples.length >= 2 ? rdsTempSamples : undefined,
    rdsAlphaPerC: input.parametric.rdsAlphaPerC,
    vsd25V: Math.max(0, input.parametric.vsd25V),
    vsdTempCoeffVPerC: -0.002,
    vsdSource: input.sweepRows.some((r) => r.vsdV !== null) ? 'waveform_extracted' : 'user_input',
    tDeadNs: Math.max(0, input.parametric.tDeadNs),
    tDeadSource: input.sweepRows.some((r) => r.tDeadNs !== null) ? 'waveform_vgs_non_overlap' : 'user_input',
    vBusRefV: Math.max(1, input.parametric.vBusRefV),
    iRefA: Math.max(0.5, input.parametric.iRefA),
    sampleSource: input.sweepRows.length > 0 ? 'simulation' : 'user_import',
    referenceGateVoltageV: input.parametric.referenceGateVoltageV ?? 10,
    subcktName,
    deviceLabel,
  });

  const { libText: netlist } = generateModeBSpiceLib(modeBRes);
  const validation = validateHalfBridgeLib(netlist, 'mode_b_parametric');
  const summary = `模式 B (参数化半桥 HB_LOSS_ROM) · ${modeBRes.provenanceLabel} · ${rdsTempSamples.length >= 2 ? `${rdsTempSamples.length} 组 Rds(Tj) 样本` : '线性 α'}`;

  return {
    mode: 'mode_b_parametric',
    subcktName: modeBRes.subcktName,
    fileName: `${modeBRes.subcktName}.lib`,
    netlist,
    validation,
    summary,
  };
}

// ---------------------------------------------------------------------------
// Loss Page: Single-MOS & Dual-MOS Breakdown Temperature-Sweep `.lib` Exporter
// ---------------------------------------------------------------------------

export type MosBreakdownLibTopology = 'single_mos' | 'half_bridge';

export interface MosBreakdownTempSample {
  tjC: number;
  pCondW: number;
  pTurnOnW: number;
  pTurnOffW: number;
  pFreewheelW: number;
  pUnclassifiedW?: number;
  /** True when MOSFET gate stays continuously OFF (0V) and conducts purely via body diode freewheeling. */
  isPassiveBodyDiode?: boolean;
}

export interface MosComponentPolyFit {
  pAtRefW: number;
  c1PerC: number;
  c2PerC2: number;
  order: 0 | 1 | 2;
  maxRelErrPct: number;
}

export interface MosSideBreakdownFit {
  cond: MosComponentPolyFit;
  turnOn: MosComponentPolyFit;
  turnOff: MosComponentPolyFit;
  freewheel: MosComponentPolyFit;
  pUnclassifiedConstW: number;
  sampleCount: number;
  tempRangeC: [number, number] | null;
  sourceNote: string;
  isPassiveBodyDiode?: boolean;
}

export interface GenerateMosBreakdownLibInput {
  topology: MosBreakdownLibTopology;
  subcktName?: string;
  deviceLabel?: string;
  sideLabel?: string;
  /** High-side (or single-MOS) breakdown temperature sweep samples (1 or more temperatures). */
  highOrSingleSamples: MosBreakdownTempSample[];
  /** Low-side breakdown temperature sweep samples (required when topology === 'half_bridge'; falls back to HS if empty). */
  lowSamples?: MosBreakdownTempSample[];
  /** Fallback Rds(on) linear tempco (1/°C, default 0.0045) for single-temp conduction scaling. */
  rdsAlphaPerC?: number;
  /** Fallback switching loss linear tempco (1/°C, default 0.0010) for single-temp Eon/Eoff scaling. */
  swAlphaPerC?: number;
  /** Fallback body-diode freewheeling linear tempco (1/°C, default -0.0022) for single-temp Vsd(Tj) scaling. */
  fwAlphaPerC?: number;
  /** Operating regime & energy basis note written into .lib header comments. */
  regimeNote?: string;
}

export interface MosBreakdownLibExportResult {
  topology: MosBreakdownLibTopology;
  subcktName: string;
  fileName: string;
  netlist: string;
  validation: HalfBridgeLibValidation;
  summary: string;
  fitHighOrSingle: MosSideBreakdownFit;
  fitLow: MosSideBreakdownFit | null;
}

function fitComponentPowerCurve(
  samples: Array<{ tjC: number; pW: number }>,
  fallbackAlphaPerC: number
): MosComponentPolyFit {
  const clean = samples.filter((s) => Number.isFinite(s.tjC) && Number.isFinite(s.pW));
  if (clean.length === 0) {
    return { pAtRefW: 0, c1PerC: 0, c2PerC2: 0, order: 0, maxRelErrPct: 0 };
  }
  const avgP = clean.reduce((acc, s) => acc + s.pW, 0) / clean.length;
  if (avgP <= 1e-9) {
    return { pAtRefW: 0, c1PerC: 0, c2PerC2: 0, order: 0, maxRelErrPct: 0 };
  }
  const positive = clean.filter((s) => s.pW > 1e-9);
  const scaleFit = fitHalfBridgePowerScalePoly(positive, 25, fallbackAlphaPerC);

  // Compute reference power at Tref = 25°C via least-squares ratio to k(Tj)
  let num = 0;
  let den = 0;
  for (const s of positive) {
    const k = Math.max(0.1, evalTempMultiplier(s.tjC, 25, scaleFit.c1PerC, scaleFit.c2PerC2));
    num += s.pW * k;
    den += k * k;
  }
  const pAtRefW = den > 1e-12 ? Math.max(0, num / den) : Math.max(0, avgP);

  return {
    pAtRefW,
    c1PerC: scaleFit.c1PerC,
    c2PerC2: scaleFit.c2PerC2,
    order: scaleFit.order,
    maxRelErrPct: scaleFit.maxRelErrPct,
  };
}

function fitSideBreakdown(
  samples: MosBreakdownTempSample[],
  rdsAlphaPerC: number,
  swAlphaPerC: number,
  fwAlphaPerC: number
): MosSideBreakdownFit {
  const valid = samples.filter((s) => Number.isFinite(s.tjC));
  const isPassiveBodyDiode =
    valid.length > 0 &&
    (valid.some((s) => s.isPassiveBodyDiode === true) ||
      valid.every(
        (s) =>
          Math.max(0, s.pFreewheelW) > 1e-6 &&
          Math.max(0, s.pCondW) <= 1e-6 &&
          Math.max(0, s.pTurnOnW) <= 1e-6
      ));

  const cond = isPassiveBodyDiode
    ? fitComponentPowerCurve(
        valid.map((s) => ({
          tjC: s.tjC,
          pW: Math.max(0, s.pCondW) + Math.max(0, s.pFreewheelW),
        })),
        fwAlphaPerC
      )
    : fitComponentPowerCurve(
        valid.map((s) => ({ tjC: s.tjC, pW: Math.max(0, s.pCondW) })),
        rdsAlphaPerC
      );

  // For active-PWM MOSFETs, fold dead-time freewheel power symmetrically into Pon / Poff so
  // Ptotal = Pcond + Pon + Poff + Puncl is strictly conserved without exporting a separate Pfw pin.
  // For passive body-diode freewheeling MOSFETs (Vgs held OFF), body-diode conduction maps to Pcond
  // (with negative Vsd tempco), Pon stays 0 W, and Poff captures reverse recovery strictly.
  const turnOn = isPassiveBodyDiode
    ? fitComponentPowerCurve(
        valid.map((s) => ({ tjC: s.tjC, pW: Math.max(0, s.pTurnOnW) })),
        swAlphaPerC
      )
    : fitComponentPowerCurve(
        valid.map((s) => ({
          tjC: s.tjC,
          pW: Math.max(0, s.pTurnOnW) + 0.5 * Math.max(0, s.pFreewheelW),
        })),
        swAlphaPerC
      );
  const turnOff = isPassiveBodyDiode
    ? fitComponentPowerCurve(
        valid.map((s) => ({ tjC: s.tjC, pW: Math.max(0, s.pTurnOffW) })),
        swAlphaPerC
      )
    : fitComponentPowerCurve(
        valid.map((s) => ({
          tjC: s.tjC,
          pW: Math.max(0, s.pTurnOffW) + 0.5 * Math.max(0, s.pFreewheelW),
        })),
        swAlphaPerC
      );
  const freewheel: MosComponentPolyFit = {
    pAtRefW: 0,
    c1PerC: 0,
    c2PerC2: 0,
    order: 0,
    maxRelErrPct: 0,
  };
  const unclVals = valid
    .map((s) => s.pUnclassifiedW ?? 0)
    .filter((v) => Number.isFinite(v));
  const pUnclassifiedConstW =
    unclVals.length > 0 ? unclVals.reduce((a, b) => a + b, 0) / unclVals.length : 0;

  const temps = Array.from(new Set(valid.map((s) => Math.round(s.tjC * 10) / 10))).sort((a, b) => a - b);
  const tempRangeC: [number, number] | null =
    temps.length > 0 ? [temps[0], temps[temps.length - 1]] : null;
  const sourceNote =
    temps.length >= 3
      ? `${temps.length} 温点实测/温扫多项式拟合 (${temps[0]}~${temps[temps.length - 1]}°C)${isPassiveBodyDiode ? ' · 体二极管续流' : ''}`
      : temps.length === 2
        ? `2 温点线性拟合 (${temps[0]}~${temps[1]}°C)${isPassiveBodyDiode ? ' · 体二极管续流' : ''}`
        : temps.length === 1
          ? isPassiveBodyDiode
            ? `单温点 (${temps[0]}°C) · 体二极管续流 (α_Vsd=${(fwAlphaPerC * 100).toFixed(2)}%/°C)`
            : `单温点 (${temps[0]}°C) + 物理温漂外推 (α_Rds=${(rdsAlphaPerC * 100).toFixed(2)}%/°C)`
          : '空样本默认零功率';

  return {
    cond,
    turnOn,
    turnOff,
    freewheel,
    pUnclassifiedConstW,
    sampleCount: temps.length,
    tempRangeC,
    sourceNote,
    isPassiveBodyDiode,
  };
}

/**
 * Evaluates a fitted side's breakdown & total power at arbitrary Tj (°C), matching the SPICE `.lib` math.
 */
export function evaluateMosBreakdownAtTj(
  fit: MosSideBreakdownFit,
  tjC: number
): {
  pCondW: number;
  pTurnOnW: number;
  pTurnOffW: number;
  pFreewheelW: number;
  pUnclassifiedW: number;
  pTotalW: number;
} {
  const tClamped = Math.max(TEMP_MIN_C, Math.min(TEMP_MAX_C, tjC));
  const evalComp = (c: MosComponentPolyFit) =>
    Math.max(0, c.pAtRefW * evalTempMultiplier(tClamped, 25, c.c1PerC, c.c2PerC2));
  const pCondW = evalComp(fit.cond);
  const pTurnOnW = evalComp(fit.turnOn);
  const pTurnOffW = evalComp(fit.turnOff);
  const pFreewheelW = evalComp(fit.freewheel);
  const pUnclassifiedW = fit.pUnclassifiedConstW;
  const pTotalW = Math.max(0, pCondW + pTurnOnW + pTurnOffW + pFreewheelW + pUnclassifiedW);
  return { pCondW, pTurnOnW, pTurnOffW, pFreewheelW, pUnclassifiedW, pTotalW };
}

/**
 * Static validator for single-MOS and dual-MOS breakdown `.lib` subcircuits.
 */
export function validateMosBreakdownTempLib(
  netlist: string,
  topology: MosBreakdownLibTopology
): HalfBridgeLibValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const lines = netlist.split(/\r?\n/);
  const hasSubckt = lines.some((l) => /^\.SUBCKT\s+/i.test(l.trim()));
  const hasEnds = lines.some((l) => /^\.ENDS\b/i.test(l.trim()));
  if (!hasSubckt) errors.push('缺少 .SUBCKT 声明。');
  if (!hasEnds) errors.push('缺少 .ENDS 结束符。');
  if (/\bNaN\b|\bInfinity\b/i.test(netlist)) errors.push('网表包含非法 NaN / Infinity 数值。');
  const nonCommentNetlist = lines
    .filter((l) => !l.trim().startsWith('*'))
    .join('\n');
  if (/\bpow\s*\(/i.test(nonCommentNetlist)) {
    warnings.push('检测到 pow() 表达式，低温负底数可能在其他 SPICE 引擎中报 NaN。');
  }

  if (topology === 'single_mos') {
    if (!/limit\s*\(\s*V\(Tj\)\s*,\s*-55\s*,\s*200\s*\)/i.test(netlist)) {
      errors.push('缺少单管结温安全钳位 limit(V(Tj),-55,200)。');
    }
    for (const pin of ['Pcond', 'Pon', 'Poff', 'Ptotal']) {
      if (!new RegExp(`B_${pin}\\s+${pin}\\s+0`, 'i').test(netlist)) {
        errors.push(`缺少单管输出行为源 B_${pin}。`);
      }
    }
  } else {
    if (!/limit\s*\(\s*V\(Tj_H\)\s*,\s*-55\s*,\s*200\s*\)/i.test(netlist)) {
      errors.push('缺少上管结温安全钳位 limit(V(Tj_H),-55,200)。');
    }
    if (!/limit\s*\(\s*V\(Tj_L\)\s*,\s*-55\s*,\s*200\s*\)/i.test(netlist)) {
      errors.push('缺少下管结温安全钳位 limit(V(Tj_L),-55,200)。');
    }
    for (const suffix of ['H', 'L']) {
      for (const base of ['Pcond', 'Pon', 'Poff', 'Ptotal']) {
        const pin = `${base}_${suffix}`;
        if (!new RegExp(`B_${pin}\\s+${pin}\\s+0`, 'i').test(netlist)) {
          errors.push(`缺少半桥输出行为源 B_${pin}。`);
        }
      }
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

function buildSideBreakdownSpiceLines(
  fit: MosSideBreakdownFit,
  tjPin: string,
  suffix: '' | '_H' | '_L'
): string[] {
  const s = suffix;
  const p = (name: string) => `${name}${s}`;
  const dtNode = p('dT');
  const expr = (key: string) =>
    `max(0, ${p(`P${key}25`)}*(1 + ${p(`c1_${key}`)}*V(${dtNode}) + ${p(`c2_${key}`)}*V(${dtNode})*V(${dtNode})))`;
  const lines: string[] = [
    `.param ${p('Pcond25')}=${fmtSci(fit.cond.pAtRefW)} ${p('c1_cond')}=${fmtSci(fit.cond.c1PerC)} ${p('c2_cond')}=${fmtSci(fit.cond.c2PerC2)}`,
    `.param ${p('Pon25')}=${fmtSci(fit.turnOn.pAtRefW)} ${p('c1_on')}=${fmtSci(fit.turnOn.c1PerC)} ${p('c2_on')}=${fmtSci(fit.turnOn.c2PerC2)}`,
    `.param ${p('Poff25')}=${fmtSci(fit.turnOff.pAtRefW)} ${p('c1_off')}=${fmtSci(fit.turnOff.c1PerC)} ${p('c2_off')}=${fmtSci(fit.turnOff.c2PerC2)}`,
    `.param ${p('Puncl')}=${fmtSci(fit.pUnclassifiedConstW)}`,
    `B_${dtNode} ${dtNode} 0 V=limit(V(${tjPin}),-55,200)-Tref`,
    `B_${p('Pcond')} ${p('Pcond')} 0 V=${expr('cond')}`,
    `B_${p('Pon')} ${p('Pon')} 0 V=${expr('on')}`,
    `B_${p('Poff')} ${p('Poff')} 0 V=${expr('off')}`,
    `B_${p('Ptotal')} ${p('Ptotal')} 0 V=max(0, V(${p('Pcond')}) + V(${p('Pon')}) + V(${p('Poff')}) + ${p('Puncl')})`,
    `R_${tjPin} ${tjPin} 0 1G`,
  ];
  return lines;
}

/**
 * Generates an LTspice `.lib` behavioral loss-breakdown model for either a single MOSFET or a
 * half-bridge (dual-MOS) leg: external thermal network supplies Tj (or Tj_H, Tj_L) and the
 * subcircuit outputs Ptotal, Pcond, Pon (turn-on + pre-on dead-time), and Poff (turn-off + post-off dead-time).
 */
export function generateMosBreakdownTempLib(
  input: GenerateMosBreakdownLibInput
): MosBreakdownLibExportResult {
  const rdsAlpha = input.rdsAlphaPerC ?? 0.0045;
  const swAlpha = input.swAlphaPerC ?? 0.0010;
  const fwAlpha = input.fwAlphaPerC ?? -0.0022;
  const deviceLabel = (input.deviceLabel || 'MOSFET_Loss_Model').trim();

  const fitHighOrSingle = fitSideBreakdown(input.highOrSingleSamples, rdsAlpha, swAlpha, fwAlpha);

  if (input.topology === 'single_mos') {
    const subcktName = sanitizeSubcktName(input.subcktName, 'MOS_LOSS_BREAKDOWN');
    const lines: string[] = [
      `* =============================================================================`,
      `* WAVE-Test Single-MOS Temperature-Dependent Loss Breakdown Model (.lib)`,
      `* Device: ${deviceLabel}${input.sideLabel ? ` (${input.sideLabel})` : ''}`,
      ...(input.regimeNote ? [`* Basis : ${input.regimeNote}`] : []),
      `* Fit   : ${fitHighOrSingle.sourceNote}`,
      `* Scope : Fixed-operating-point thermal loss model (re-export if Vbus / Iload / f_sw / Duty changes)`,
      `* Note  : Connect Tj to an external Cauer/Foster thermal network with Tamb; floating Tj pulls to 0 degC via 1G.`,
      `* Note  : Quadratic term uses V(dT)*V(dT) for negative-dT safety below 25 degC.`,
      `* Pins  : Tj Ptotal Pcond Pon Poff`,
      `*   Tj     : Junction temperature input from external thermal network (1 V = 1 degC, clamped [-55, 200])`,
      `*   Ptotal : Total MOSFET dissipation output (1 V = 1 W; couple via B_Heat 0 Tj I=V(Ptotal))`,
      `*   Pcond  : Conduction loss output (1 V = 1 W)`,
      `*   Pon    : Turn-on switching + pre-on dead-time freewheeling loss output (1 V = 1 W)`,
      `*   Poff   : Turn-off switching + post-off dead-time freewheeling loss output (1 V = 1 W)`,
      `* =============================================================================`,
      `.SUBCKT ${subcktName} Tj Ptotal Pcond Pon Poff`,
      `.param Tref=25`,
      ...buildSideBreakdownSpiceLines(fitHighOrSingle, 'Tj', ''),
      `.ENDS ${subcktName}`,
    ];
    const netlist = lines.join('\n');
    const validation = validateMosBreakdownTempLib(netlist, 'single_mos');
    return {
      topology: 'single_mos',
      subcktName,
      fileName: `${subcktName}.lib`,
      netlist,
      validation,
      summary: `单管分项温扫 .lib (${subcktName}) · ${fitHighOrSingle.sourceNote}`,
      fitHighOrSingle,
      fitLow: null,
    };
  }

  const subcktName = sanitizeSubcktName(input.subcktName, 'MOS_LOSS_BREAKDOWN_HB');
  const lowSamples =
    input.lowSamples && input.lowSamples.length > 0
      ? input.lowSamples
      : input.highOrSingleSamples;
  const fitLow = fitSideBreakdown(lowSamples, rdsAlpha, swAlpha, fwAlpha);

  const lines: string[] = [
    `* =============================================================================`,
    `* WAVE-Test Half-Bridge Dual-MOS Temperature-Dependent Loss Breakdown Model (.lib)`,
    `* Device: ${deviceLabel}`,
    ...(input.regimeNote ? [`* Basis : ${input.regimeNote}`] : []),
    `* HS Fit: ${fitHighOrSingle.sourceNote}`,
    `* LS Fit: ${fitLow.sourceNote}${!input.lowSamples || input.lowSamples.length === 0 ? ' (沿用上管温扫)' : ''}`,
    ...(fitLow.isPassiveBodyDiode
      ? [`* LS Mode: Passive Body-Diode Freewheeling (Vgs held OFF) -> Pcond_L=Diode Conduction, Pon_L=0, Poff_L=Reverse Recovery`]
      : []),
    `* Scope : Fixed-operating-point thermal loss model (re-export if Vbus / Iload / f_sw / Duty changes)`,
    `* Note  : Connect Tj_H / Tj_L to external Cauer/Foster thermal networks with Tamb; floating Tj pulls to 0 degC via 1G.`,
    `* Note  : Quadratic term uses V(dT)*V(dT) for negative-dT safety below 25 degC.`,
    `* Pins  : Tj_H Tj_L Ptotal_H Pcond_H Pon_H Poff_H Ptotal_L Pcond_L Pon_L Poff_L`,
    `*   Tj_H, Tj_L : High/Low-side junction temperature inputs (1 V = 1 degC, clamped [-55, 200])`,
    `*   P*_H, P*_L : Per-MOS total, conduction, turn-on(+freewheel), turn-off(+freewheel/Qrr) outputs (1 V = 1 W)`,
    `*   Thermal Coupling: B_Heat_H 0 Tj_H I=V(Ptotal_H) ; B_Heat_L 0 Tj_L I=V(Ptotal_L)`,
    `* =============================================================================`,
    `.SUBCKT ${subcktName} Tj_H Tj_L Ptotal_H Pcond_H Pon_H Poff_H Ptotal_L Pcond_L Pon_L Poff_L`,
    `.param Tref=25`,
    `* --- High-Side MOS Breakdown ---`,
    ...buildSideBreakdownSpiceLines(fitHighOrSingle, 'Tj_H', '_H'),
    `* --- Low-Side MOS Breakdown${fitLow.isPassiveBodyDiode ? ' (Passive Body-Diode Freewheeling)' : ''} ---`,
    ...buildSideBreakdownSpiceLines(fitLow, 'Tj_L', '_L'),
    `.ENDS ${subcktName}`,
  ];
  const netlist = lines.join('\n');
  const validation = validateMosBreakdownTempLib(netlist, 'half_bridge');
  return {
    topology: 'half_bridge',
    subcktName,
    fileName: `${subcktName}.lib`,
    netlist,
    validation,
    summary: `半桥双管分项温扫 .lib (${subcktName}) · HS: ${fitHighOrSingle.sourceNote} · LS: ${fitLow.sourceNote}`,
    fitHighOrSingle,
    fitLow,
  };
}

