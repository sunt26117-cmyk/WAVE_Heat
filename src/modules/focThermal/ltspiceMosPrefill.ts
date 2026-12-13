/**
 * WAVE-Test LTspice Multi-Temperature Waveform Auto-Prefill Engine (Tab 4 Single-Leg Power Loss)
 *
 * Pure TypeScript, zero-DOM module that extracts MOSFET electrical & switching parameters
 * from multi-temperature LTspice `.raw` + optional `.log` sweeps (or already-loaded scope channels).
 *
 * Scope & explicit exclusions:
 * - Priority direct extractions: Rds(on)@25°C, Rds(Tj) normalized curve / α, body-diode Vsd,
 *   actual Vgs_high / Vgs_low, PWM frequency f_sw, dead-time t_dead (when both HS & LS Vgs exist),
 *   and bus voltage Vbus (from Vbus channel or off-state Vds plateau).
 * - Explicitly IGNORES gate resistance (Rg) and thermal network (_THC) per user directive.
 * - Eoss/Coss is flagged as missing/existing-curve (cannot be separated cleanly from port waveforms alone).
 * - Switching energies reuse existing DPT LUT if active, or provide waveform-integrated estimates with
 *   strict anti-double-count flags (`eonIncludesQrr=true`, `eossAlreadyIncludedInEsw=true`).
 * - Every field carries explicit 3-tier provenance (`direct` | `estimated` | `missing`) and hover tooltip
 *   text so users review and selectively apply in a confirmation modal without overwriting existing entries.
 */

import type { WaveformChannel } from '../../types/models';
import {
  applyLtspiceLogStepParams,
  parseLtspiceRawBuffer,
  type LtspiceParseResult,
} from '../../parsers/ltspiceParser';
import {
  alignSwitchingChannels,
  detectVgsHysteresisEdges,
  estimateOffStateVbus,
} from '../switchingEventCore';
import { analyzeMosWaveformLoss } from '../mosWaveformLoss';
import { analyzeDoublePulseTest, type DptOperatingPoint } from '../dptAnalyzer';
import { parseSiUnitScale } from '../thermalEngine';
import { inferTemperaturesFromChannel, solveLinearSystemGaussian } from './tempPowerRomEngine';
import { waveformRunKey } from './tempPowerRomInputs';
import {
  calibrateHalfBridgeSwitchingFromWaveforms,
  type HalfBridgeWaveformCalibration,
} from './singleLegLoss';
import type { RdsOnTempCurve } from './types';

export type PrefillFieldStatus = 'direct' | 'estimated' | 'missing';

export type PrefillFieldKey =
  | 'rdsOn25Mohm'
  | 'rdsTempCurve'
  | 'alphaPctPerC'
  | 'vsdV'
  | 'vgsHighV'
  | 'vgsLowV'
  | 'fswKhz'
  | 'tDeadNs'
  | 'vBusV'
  | 'eossUj'
  | 'eSwUj'
  | 'qRrNc';

export interface PrefillFieldResult<T = number | string | null> {
  key: PrefillFieldKey;
  label: string;
  unit: string;
  value: T;
  displayValue: string;
  status: PrefillFieldStatus;
  statusLabel: string;
  /** Short badge/inline source label. */
  sourceSummary: string;
  /** Rich hover tooltip provenance explaining exact extraction basis & caveats. */
  tooltipDetail: string;
  /** Whether applying this field could conflict with DPT LUT or double-count switching losses. */
  doubleCountWarning?: string;
  /** Default selection state in the confirmation modal (false for missing or DPT-conflicting fields). */
  defaultChecked: boolean;
}

export interface HalfBridgeTempSweepRow {
  runKey: string;
  tjHighC: number;
  tjLowC: number;
  tempProvenance: string;
  vBusV: number | null;
  fswHz: number | null;
  tDeadNs: number | null;
  rdsHighMohm: number | null;
  rdsLowMohm: number | null;
  vsdV: number | null;
  vgsHighV: number | null;
  vgsLowV: number | null;
  pCondHsW: number | null;
  pSwHsW: number | null;
  pDtHsW: number | null;
  pTotalHsW: number | null;
  pCondLsW: number | null;
  pSwLsW: number | null;
  pDtLsW: number | null;
  pTotalLsW: number | null;
  iLoadEstA: number | null;
  eSwCycleHsUj: number | null;
  eSwCycleLsUj: number | null;
  qRrNcEst: number | null;
  hasHighSide: boolean;
  hasLowSide: boolean;
}

export interface LtspicePrefillResult {
  fields: Record<PrefillFieldKey, PrefillFieldResult>;
  orderedFields: PrefillFieldResult[];
  rdsCurveObj: RdsOnTempCurve | null;
  rdsCurveJson: string | null;
  /** Set to true when waveform-extracted Esw already includes Qrr & reactive Eoss cancellation. */
  recommendEonIncludesQrr: boolean;
  recommendEossIncludedInEsw: boolean;
  sweepRows: HalfBridgeTempSweepRow[];
  /** HS/LS switching attribution calibration from the representative run (closest to 25°C or highest-current run). */
  waveformCalibration: HalfBridgeWaveformCalibration | null;
  hasHighAndLowSide: boolean;
  temperatureCount: number;
  distinctTempsC: number[];
  logMatchNote?: string;
  warnings: string[];
}

export interface LtspicePrefillOptions {
  /** Existing DPT LUT currently active in Tab 4 (prevents overwriting / double-counting switching loss). */
  existingDptLut?: DptOperatingPoint[];
  /** Whether an Eoss curve or scalar Eoss is already configured in Tab 4. */
  hasExistingEossConfig?: boolean;
  idsDeskewNs?: number;
}

interface ClassifiedRunChannels {
  runKey: string;
  tjHighC: number;
  tjLowC: number;
  tempProvenance: string;
  vbus: WaveformChannel | null;
  hs: { vgs: WaveformChannel | null; vds: WaveformChannel | null; ids: WaveformChannel | null };
  ls: { vgs: WaveformChannel | null; vds: WaveformChannel | null; ids: WaveformChannel | null };
  single: { vgs: WaveformChannel | null; vds: WaveformChannel | null; ids: WaveformChannel | null };
}

function stripRunSuffix(name: string): string {
  return (name || '')
    .replace(/\s*\[[^\]]+\]\s*$/, '')
    .replace(/(?:[\s_@-]*(?:tj|temp)[\s_:=]*|[\s_@]+)([+-]?\d+(?:\.\d+)?)\s*(?:°c|degc|c)?$/i, '')
    .trim();
}

function isVoltageChannel(ch: WaveformChannel): boolean {
  try {
    parseSiUnitScale(ch.unit, 'V', ch.name, { strict: true });
    return true;
  } catch {
    return false;
  }
}

function isCurrentChannel(ch: WaveformChannel): boolean {
  try {
    parseSiUnitScale(ch.unit, 'A', ch.name, { strict: true });
    return true;
  } catch {
    return false;
  }
}

function detectSideTag(cleanName: string): 'hs' | 'ls' | 'none' {
  const s = cleanName.toLowerCase();
  if (
    /(^|[^a-z0-9])(hs|high|hi|top|upper|uh|ah|bh|ch|q1|q3|q5|m1|mh|m_h|d_h|g_h)([^a-z0-9]|$)/i.test(s) ||
    /_h\b|vds_?h\b|vgs_?h\b|ids_?h\b|id_?h\b|i\(.*h\)/i.test(s)
  ) {
    return 'hs';
  }
  if (
    /(^|[^a-z0-9])(ls|low|lo|bot|bottom|lower|ul|al|bl|cl|q2|q4|q6|m2|ml|m_l|d_l|g_l)([^a-z0-9]|$)/i.test(s) ||
    /_l\b|vds_?l\b|vgs_?l\b|ids_?l\b|id_?l\b|i\(.*l\)/i.test(s)
  ) {
    return 'ls';
  }
  return 'none';
}

function classifyChannelsByRun(channels: WaveformChannel[]): ClassifiedRunChannels[] {
  const byRun = new Map<string, WaveformChannel[]>();
  for (const ch of channels) {
    const key = waveformRunKey(ch) ?? '__single__';
    const arr = byRun.get(key) ?? [];
    arr.push(ch);
    byRun.set(key, arr);
  }

  const runs: ClassifiedRunChannels[] = [];
  for (const [runKey, group] of byRun.entries()) {
    let tjHighC = 25;
    let tjLowC = 25;
    let tempProvenance = '默认 25°C (未带步进温度标签)';
    for (const ch of group) {
      const inf = inferTemperaturesFromChannel(ch);
      if (inf.tjC !== null && Number.isFinite(inf.tjC)) {
        tjHighC = inf.tjC;
        tjLowC = inf.tjLowC !== undefined && Number.isFinite(inf.tjLowC) ? inf.tjLowC : inf.tjC;
        tempProvenance = inf.provenance === 'step_param' ? 'LTspice .step/.log' : '通道名温度标签';
        break;
      }
    }

    const run: ClassifiedRunChannels = {
      runKey,
      tjHighC,
      tjLowC,
      tempProvenance,
      vbus: null,
      hs: { vgs: null, vds: null, ids: null },
      ls: { vgs: null, vds: null, ids: null },
      single: { vgs: null, vds: null, ids: null },
    };

    for (const ch of group) {
      const clean = stripRunSuffix(ch.name);
      // Explicitly ignore gate resistor / thermal node channels (_THC, R_g, Tj, etc.)
      if (/_thc\b|r_?g|temp|tj\b/i.test(clean) && !/vgs|vds|ids|vbus/i.test(clean)) {
        continue;
      }
      const side = detectSideTag(clean);
      const isV = isVoltageChannel(ch);
      const isI = isCurrentChannel(ch);

      if (isV) {
        if (/v_?bus|v_?dc|v_?in|v_?bat|v\(vbus|v\(vdc|v\(bus/i.test(clean)) {
          if (!run.vbus) run.vbus = ch;
          continue;
        }
        const isVgs = /v_?gs|v\(g|gate|drv/i.test(clean);
        const isVds = /v_?ds|v\(d\s*,\s*s|v\(d|drain|sw_?node/i.test(clean);
        if (isVgs) {
          if (side === 'hs' && !run.hs.vgs) run.hs.vgs = ch;
          else if (side === 'ls' && !run.ls.vgs) run.ls.vgs = ch;
          else if (!run.single.vgs) run.single.vgs = ch;
        } else if (isVds) {
          if (side === 'hs' && !run.hs.vds) run.hs.vds = ch;
          else if (side === 'ls' && !run.ls.vds) run.ls.vds = ch;
          else if (!run.single.vds) run.single.vds = ch;
        }
      } else if (isI) {
        // Current rule: name contains uppercase 'I' (or explicit id/ids) and current unit
        const hasUpperI = /I/.test(clean) || /\bi_?d[s]?\b/i.test(clean);
        if (!hasUpperI) continue;
        if (side === 'hs' && !run.hs.ids) run.hs.ids = ch;
        else if (side === 'ls' && !run.ls.ids) run.ls.ids = ch;
        else if (!run.single.ids) run.single.ids = ch;
      }
    }

    // If only single-side signals were matched, promote them into hs slot for uniform processing
    if (!run.hs.vgs && !run.hs.vds && !run.hs.ids && (run.single.vgs || run.single.vds || run.single.ids)) {
      run.hs = { ...run.single };
    }

    runs.push(run);
  }

  runs.sort((a, b) => a.tjHighC - b.tjHighC);
  return runs;
}

function median(vals: number[]): number | null {
  const clean = vals.filter(Number.isFinite).sort((a, b) => a - b);
  if (clean.length === 0) return null;
  const mid = clean.length >> 1;
  return clean.length % 2 === 1 ? clean[mid] : 0.5 * (clean[mid - 1] + clean[mid]);
}

function extractSwitchStaticParams(
  vgsCh: WaveformChannel,
  vdsCh: WaveformChannel,
  idsCh: WaveformChannel,
  idsDeskewNs = 0
): {
  rdsMohm: number | null;
  vsdV: number | null;
  vgsHighV: number;
  vgsLowV: number;
  vBusOffV: number;
  fswHz: number | null;
  iLoadEstA: number | null;
  pCondW: number;
  pSwW: number;
  pDtW: number;
  pTotalW: number;
  eSwCycleUj: number | null;
  qRrNcEst: number | null;
} {
  const lossRes = analyzeMosWaveformLoss(vgsCh, vdsCh, idsCh, { idsDeskewNs });
  const { time, vgs, vds, ids, vBusSteadyV, vgsHighV, vgsLowV, detectedFswHz } = lossRes;
  const vgsSwing = Math.max(1e-3, vgsHighV - vgsLowV);
  const vgsOnThresh = vgsLowV + 0.85 * vgsSwing;
  const vgsOffThresh = vgsLowV + 0.15 * vgsSwing;

  // Mask out switching event intervals so Rds(on) and Vsd are measured strictly in settled conduction/freewheeling
  const inSwEvent = (t: number): boolean => {
    for (const ev of lossRes.events) {
      if (t >= ev.tStart && t <= ev.tEnd) return true;
    }
    return false;
  };

  let maxAbsI = 0;
  for (let i = 0; i < ids.length; i++) {
    const ai = Math.abs(ids[i]);
    if (Number.isFinite(ai) && ai > maxAbsI) maxAbsI = ai;
  }
  const minOnCurrent = Math.max(0.5, 0.18 * maxAbsI);

  const rdsSamplesMohm: number[] = [];
  const vsdSamplesV: number[] = [];
  const onCurrents: number[] = [];

  for (let i = 0; i < time.length; i++) {
    const t = time[i];
    if (inSwEvent(t)) continue;
    const vg = vgs[i];
    const vd = vds[i];
    const id = ids[i];
    if (!Number.isFinite(vg) || !Number.isFinite(vd) || !Number.isFinite(id)) continue;

    // Settled channel conduction: either 1st quadrant (Vds > 0, Ids > 0) or 3rd quadrant (Vds < 0, Ids < 0)
    if (vg >= vgsOnThresh && Math.abs(id) >= minOnCurrent && Math.abs(vd) < 0.25 * vBusSteadyV) {
      const ratioOhm = vd / id;
      if (Number.isFinite(ratioOhm) && ratioOhm > 1e-5 && ratioOhm < 2.0) {
        rdsSamplesMohm.push(ratioOhm * 1e3);
        onCurrents.push(Math.abs(id));
      }
    }

    // Body-diode freewheeling: gate OFF, reverse current flowing, negative Vds drop
    if (vg <= vgsOffThresh && id < -0.5 && vd < -0.15 && vd > -4.0) {
      vsdSamplesV.push(Math.abs(vd));
    }
  }

  let eSwCycleUj: number | null = null;
  let qRrNcEst: number | null = null;
  if (lossRes.completeCycleCount > 0) {
    eSwCycleUj = ((lossRes.eTurnOnJ + lossRes.eTurnOffJ) / lossRes.completeCycleCount) * 1e6;
  } else if (lossRes.events.length > 0) {
    eSwCycleUj = (lossRes.eTurnOnJ + lossRes.eTurnOffJ) * 1e6;
  }

  // Try extracting Qrr from DPT analyzer silently if waveform has clean hard turn-on
  try {
    const dpt = analyzeDoublePulseTest(vgsCh, vdsCh, idsCh, { idsDeskewNs });
    if (dpt.valid && Number.isFinite(dpt.qRrNc) && dpt.qRrNc > 0) {
      qRrNcEst = dpt.qRrNc;
    }
  } catch {
    // Non-DPT or synchronous-only channel: ignore cleanly
  }

  return {
    rdsMohm: median(rdsSamplesMohm),
    vsdV: median(vsdSamplesV),
    vgsHighV,
    vgsLowV,
    vBusOffV: vBusSteadyV,
    fswHz: detectedFswHz,
    iLoadEstA: median(onCurrents),
    pCondW: lossRes.pCondW,
    pSwW: lossRes.pSwTotalW,
    pDtW: lossRes.pFreewheelW,
    pTotalW: lossRes.pTotalW,
    eSwCycleUj,
    qRrNcEst,
  };
}

/**
 * Directly measures dead-time (ns) from synchronized HS and LS Vgs waveforms as the median
 * non-overlap duration where BOTH gates are below their mid-thresholds around switching transitions.
 */
function measureDeadTimeFromHsLsVgs(
  vgsHCh: WaveformChannel,
  vgsLCh: WaveformChannel,
  vdsRefCh: WaveformChannel
): number | null {
  try {
    const aligned = alignSwitchingChannels(vgsHCh, vgsLCh, vdsRefCh, { minPoints: 20 });
    const { time, vgs: vgsH, vds: vgsL } = aligned;
    const eH = detectVgsHysteresisEdges(vgsH);
    const eL = detectVgsHysteresisEdges(vgsL);
    const midH = eH.vgsMidV;
    const midL = eL.vgsMidV;

    const gapsNs: number[] = [];
    let inBothLow = false;
    let gapStartT = 0;

    const crossTime = (arr: Float32Array, idx: number, level: number): number => {
      if (idx <= 0) return time[0];
      const d = arr[idx] - arr[idx - 1];
      const frac = Math.abs(d) > 1e-12 ? Math.max(0, Math.min(1, (level - arr[idx - 1]) / d)) : 0.5;
      return time[idx - 1] + frac * (time[idx] - time[idx - 1]);
    };

    for (let i = 1; i < time.length; i++) {
      const prevBothLow = vgsH[i - 1] < midH && vgsL[i - 1] < midL;
      const currBothLow = vgsH[i] < midH && vgsL[i] < midL;
      if (!prevBothLow && currBothLow) {
        // Entered dead-time gap: whichever gate just fell below mid
        const tFallH = vgsH[i - 1] >= midH && vgsH[i] < midH ? crossTime(vgsH, i, midH) : null;
        const tFallL = vgsL[i - 1] >= midL && vgsL[i] < midL ? crossTime(vgsL, i, midL) : null;
        gapStartT = tFallH ?? tFallL ?? time[i];
        inBothLow = true;
      } else if (inBothLow && !currBothLow) {
        const tRiseH = vgsH[i - 1] < midH && vgsH[i] >= midH ? crossTime(vgsH, i, midH) : null;
        const tRiseL = vgsL[i - 1] < midL && vgsL[i] >= midL ? crossTime(vgsL, i, midL) : null;
        const gapEndT = tRiseH ?? tRiseL ?? time[i];
        const dtNs = (gapEndT - gapStartT) * 1e9;
        if (dtNs >= 10 && dtNs <= 20_000) {
          gapsNs.push(dtNs);
        }
        inBothLow = false;
      }
    }
    return median(gapsNs);
  } catch {
    return null;
  }
}

/**
 * Extracts MOSFET & operating parameters from loaded multi-temperature channels
 * (e.g. imported from LTspice `.raw` + `.log` or active oscilloscope tab).
 */
export function extractLtspiceMosPrefillFromChannels(
  channels: WaveformChannel[],
  options: LtspicePrefillOptions = {}
): LtspicePrefillResult {
  const warnings: string[] = [];
  const runs = classifyChannelsByRun(channels);
  if (runs.length === 0) {
    throw new Error('未识别到可解析的 MOSFET 波形通道（至少需要 Vds / Vgs / Ids）。');
  }

  const sweepRows: HalfBridgeTempSweepRow[] = [];
  const vBusDirectSamples: number[] = [];
  const vBusPlateauSamples: number[] = [];
  const vgsHighSamples: number[] = [];
  const vgsLowSamples: number[] = [];
  const fswSamplesHz: number[] = [];
  const tDeadSamplesNs: number[] = [];
  const vsd25Samples: Array<{ tjC: number; vsdV: number }> = [];
  const rdsByTemp: Array<{ tjC: number; rdsMohm: number }> = [];
  const eSwCycleSamplesUj: number[] = [];
  const qRrSamplesNc: number[] = [];

  let bestCalibrationRun: ClassifiedRunChannels | null = null;
  let bestCalibrationTempDist = Infinity;
  let hasHighAndLowSide = false;

  for (const run of runs) {
    let vBusRunDirect: number | null = null;
    if (run.vbus) {
      const vScale = parseSiUnitScale(run.vbus.unit, 'V', run.vbus.name);
      const rawV = !run.vbus.hasEdits && run.vbus.rawV ? run.vbus.rawV : run.vbus.v;
      const samples: number[] = [];
      const step = Math.max(1, Math.floor(rawV.length / 400));
      for (let i = 0; i < rawV.length; i += step) {
        if (Number.isFinite(rawV[i])) samples.push(rawV[i] * vScale);
      }
      vBusRunDirect = median(samples);
      if (vBusRunDirect !== null && vBusRunDirect > 1) vBusDirectSamples.push(vBusRunDirect);
    }

    const hasHs = Boolean(run.hs.vgs && run.hs.vds && run.hs.ids);
    const hasLs = Boolean(run.ls.vgs && run.ls.vds && run.ls.ids);
    if (hasHs && hasLs) hasHighAndLowSide = true;

    let hsMetrics: ReturnType<typeof extractSwitchStaticParams> | null = null;
    let lsMetrics: ReturnType<typeof extractSwitchStaticParams> | null = null;

    if (hasHs) {
      try {
        hsMetrics = extractSwitchStaticParams(run.hs.vgs!, run.hs.vds!, run.hs.ids!, options.idsDeskewNs ?? 0);
      } catch (err) {
        warnings.push(`温度点 ${run.tjHighC}°C 上管提取跳过：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (hasLs) {
      try {
        lsMetrics = extractSwitchStaticParams(run.ls.vgs!, run.ls.vds!, run.ls.ids!, options.idsDeskewNs ?? 0);
      } catch (err) {
        warnings.push(`温度点 ${run.tjLowC}°C 下管提取跳过：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (hasHs || hasLs) {
      const tempDist = Math.abs(run.tjHighC - 25);
      const preferThis =
        !bestCalibrationRun ||
        (hasHs && hasLs && !(bestCalibrationRun.hs.vds && bestCalibrationRun.ls.vds)) ||
        (hasHs && hasLs === Boolean(bestCalibrationRun.hs.vds && bestCalibrationRun.ls.vds) && tempDist < bestCalibrationTempDist);
      if (preferThis) {
        bestCalibrationRun = run;
        bestCalibrationTempDist = tempDist;
      }
    }

    // Measure dead-time directly if both HS Vgs and LS Vgs exist in this run
    let tDeadRunNs: number | null = null;
    if (run.hs.vgs && run.ls.vgs) {
      const dummyI = run.hs.ids || run.ls.ids;
      if (dummyI) {
        tDeadRunNs = measureDeadTimeFromHsLsVgs(run.hs.vgs, run.ls.vgs, dummyI);
        if (tDeadRunNs !== null) tDeadSamplesNs.push(tDeadRunNs);
      }
    }

    const rdsList: number[] = [];
    if (hsMetrics?.rdsMohm !== null && hsMetrics?.rdsMohm !== undefined) {
      rdsList.push(hsMetrics.rdsMohm);
      rdsByTemp.push({ tjC: run.tjHighC, rdsMohm: hsMetrics.rdsMohm });
    }
    if (lsMetrics?.rdsMohm !== null && lsMetrics?.rdsMohm !== undefined) {
      rdsList.push(lsMetrics.rdsMohm);
      rdsByTemp.push({ tjC: run.tjLowC, rdsMohm: lsMetrics.rdsMohm });
    }

    const vsdRun = lsMetrics?.vsdV ?? hsMetrics?.vsdV ?? null;
    if (vsdRun !== null) vsd25Samples.push({ tjC: run.tjLowC, vsdV: vsdRun });

    if (hsMetrics) {
      vgsHighSamples.push(hsMetrics.vgsHighV);
      vgsLowSamples.push(hsMetrics.vgsLowV);
      vBusPlateauSamples.push(hsMetrics.vBusOffV);
      if (hsMetrics.fswHz) fswSamplesHz.push(hsMetrics.fswHz);
      if (hsMetrics.eSwCycleUj !== null && hsMetrics.eSwCycleUj > 0) eSwCycleSamplesUj.push(hsMetrics.eSwCycleUj);
      if (hsMetrics.qRrNcEst !== null && hsMetrics.qRrNcEst > 0) qRrSamplesNc.push(hsMetrics.qRrNcEst);
    }
    if (lsMetrics) {
      vgsHighSamples.push(lsMetrics.vgsHighV);
      vgsLowSamples.push(lsMetrics.vgsLowV);
      vBusPlateauSamples.push(lsMetrics.vBusOffV);
      if (lsMetrics.fswHz) fswSamplesHz.push(lsMetrics.fswHz);
    }

    if (hsMetrics || lsMetrics) {
      const vBusVal = vBusRunDirect ?? hsMetrics?.vBusOffV ?? lsMetrics?.vBusOffV ?? null;
      const fswVal = hsMetrics?.fswHz ?? lsMetrics?.fswHz ?? null;
      sweepRows.push({
        runKey: run.runKey,
        tjHighC: run.tjHighC,
        tjLowC: run.tjLowC,
        tempProvenance: run.tempProvenance,
        vBusV: vBusVal,
        fswHz: fswVal,
        tDeadNs: tDeadRunNs,
        rdsHighMohm: hsMetrics?.rdsMohm ?? null,
        rdsLowMohm: lsMetrics?.rdsMohm ?? null,
        vsdV: vsdRun,
        vgsHighV: hsMetrics?.vgsHighV ?? lsMetrics?.vgsHighV ?? null,
        vgsLowV: hsMetrics?.vgsLowV ?? lsMetrics?.vgsLowV ?? null,
        pCondHsW: hsMetrics?.pCondW ?? null,
        pSwHsW: hsMetrics?.pSwW ?? null,
        pDtHsW: hsMetrics?.pDtW ?? null,
        pTotalHsW: hsMetrics?.pTotalW ?? null,
        pCondLsW: lsMetrics?.pCondW ?? null,
        pSwLsW: lsMetrics?.pSwW ?? null,
        pDtLsW: lsMetrics?.pDtW ?? null,
        pTotalLsW: lsMetrics?.pTotalW ?? null,
        iLoadEstA: hsMetrics?.iLoadEstA ?? lsMetrics?.iLoadEstA ?? null,
        eSwCycleHsUj: hsMetrics?.eSwCycleUj ?? null,
        eSwCycleLsUj: lsMetrics?.eSwCycleUj ?? null,
        qRrNcEst: hsMetrics?.qRrNcEst ?? lsMetrics?.qRrNcEst ?? null,
        hasHighSide: Boolean(hsMetrics),
        hasLowSide: Boolean(lsMetrics),
      });
    }
  }

  // Run HS/LS waveform calibration on the representative run
  let waveformCalibration: HalfBridgeWaveformCalibration | null = null;
  if (bestCalibrationRun) {
    const hsReady = Boolean(bestCalibrationRun.hs.vgs && bestCalibrationRun.hs.vds && bestCalibrationRun.hs.ids);
    const lsReady = Boolean(bestCalibrationRun.ls.vgs && bestCalibrationRun.ls.vds && bestCalibrationRun.ls.ids);
    if (hsReady || lsReady) {
      try {
        waveformCalibration = calibrateHalfBridgeSwitchingFromWaveforms({
          highSide: hsReady
            ? {
                vgs: bestCalibrationRun.hs.vgs!,
                vds: bestCalibrationRun.hs.vds!,
                ids: bestCalibrationRun.hs.ids!,
              }
            : null,
          lowSide: lsReady
            ? {
                vgs: bestCalibrationRun.ls.vgs!,
                vds: bestCalibrationRun.ls.vds!,
                ids: bestCalibrationRun.ls.ids!,
              }
            : null,
          idsDeskewNs: options.idsDeskewNs ?? 0,
        });
      } catch (err) {
        warnings.push(`上下管开关归属校验失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // Group Rds(Tj) by distinct temperature (within 0.5°C)
  const tempBuckets = new Map<number, number[]>();
  for (const s of rdsByTemp) {
    const roundedT = Math.round(s.tjC * 2) / 2;
    const arr = tempBuckets.get(roundedT) ?? [];
    arr.push(s.rdsMohm);
    tempBuckets.set(roundedT, arr);
  }
  const averagedRdsPts = Array.from(tempBuckets.entries())
    .map(([tjC, vals]) => ({ tjC, rdsMohm: median(vals)! }))
    .filter((p) => Number.isFinite(p.rdsMohm) && p.rdsMohm > 0)
    .sort((a, b) => a.tjC - b.tjC);

  const distinctTempsC = Array.from(new Set(sweepRows.map((r) => r.tjHighC))).sort((a, b) => a - b);

  // Estimate Rds(on)@25°C, alpha (%/°C), and normalized Rds(Tj) curve
  let rdsOn25Mohm: number | null = null;
  let rds25Status: PrefillFieldStatus = 'missing';
  let rds25Source = '缺少导通段 Vds/Ids';
  let rds25Tooltip = '未在稳态导通区提取到有效 Vds/Ids 比值。';

  let alphaPctPerC: number | null = null;
  let alphaStatus: PrefillFieldStatus = 'missing';
  let alphaSource = '需 >=2 温度点';
  let alphaTooltip = '至少需要 2 个不同结温档位的导通波形才能拟合 Rds 温度系数 α。';

  let rdsCurveObj: RdsOnTempCurve | null = null;
  let rdsCurveJson: string | null = null;
  let rdsCurveStatus: PrefillFieldStatus = 'missing';
  let rdsCurveSource = '需 >=2 温度点';
  let rdsCurveTooltip = '导入 2 档以上温扫波形后，将自动生成以 25°C=1.0 归一化的 Rds(on)-Tj 曲线 JSON。';

  const vgsHighMed = median(vgsHighSamples);
  const vgsLowMed = median(vgsLowSamples);

  if (averagedRdsPts.length === 1) {
    const pt = averagedRdsPts[0];
    if (Math.abs(pt.tjC - 25) <= 2.0) {
      rdsOn25Mohm = pt.rdsMohm;
      rds25Status = 'direct';
      rds25Source = `波形直提 @${pt.tjC.toFixed(0)}°C`;
      rds25Tooltip = `从 ${pt.tjC.toFixed(1)}°C 稳态导通段直接测得中位 Vds/Ids = ${pt.rdsMohm.toFixed(3)} mΩ。`;
    } else {
      rdsOn25Mohm = pt.rdsMohm / Math.max(0.5, 1 + 0.0045 * (pt.tjC - 25));
      rds25Status = 'estimated';
      rds25Source = `由 ${pt.tjC.toFixed(0)}°C 反推 (假设 α=0.45%/°C)`;
      rds25Tooltip = `仅检测到单温点 ${pt.tjC.toFixed(1)}°C (测得 ${pt.rdsMohm.toFixed(3)} mΩ)，按默认硅 α=0.45%/°C 折算回 25°C，建议补充 25°C 温扫档。`;
    }
  } else if (averagedRdsPts.length >= 2) {
    // Fit linear Rds(T) = r0 + r1*(T - 25) for alpha and 25°C anchor if 25°C is absent
    let s0 = 0, s1 = 0, s2 = 0, y0 = 0, y1 = 0;
    for (const p of averagedRdsPts) {
      const dT = p.tjC - 25;
      s0 += 1;
      s1 += dT;
      s2 += dT * dT;
      y0 += p.rdsMohm;
      y1 += dT * p.rdsMohm;
    }
    const linSol = solveLinearSystemGaussian(
      [
        [s0, s1],
        [s1, s2],
      ],
      [y0, y1]
    );
    const exact25 = averagedRdsPts.find((p) => Math.abs(p.tjC - 25) <= 1.5);
    if (exact25) {
      rdsOn25Mohm = exact25.rdsMohm;
      rds25Status = 'direct';
      rds25Source = `波形直提 @25°C (${averagedRdsPts.length} 温点)`;
      rds25Tooltip = `在 25°C 温扫档稳态导通区直接测得 Rds(on)=${exact25.rdsMohm.toFixed(3)} mΩ。`;
    } else if (linSol && linSol[0] > 0) {
      rdsOn25Mohm = linSol[0];
      rds25Status = 'estimated';
      rds25Source = `多温点线性折算 @25°C`;
      rds25Tooltip = `温扫覆盖 ${averagedRdsPts.map((p) => `${p.tjC}°C`).join('/')}（不含 25°C 实测档），由多温点线性拟合折算 Rds(25°C)=${linSol[0].toFixed(3)} mΩ。`;
    }

    if (linSol && linSol[0] > 0 && rdsOn25Mohm && rdsOn25Mohm > 0) {
      alphaPctPerC = (linSol[1] / rdsOn25Mohm) * 100;
      alphaStatus = exact25 ? 'direct' : 'estimated';
      alphaSource = `${averagedRdsPts.length} 温点拟合 (${averagedRdsPts[0].tjC}~${averagedRdsPts[averagedRdsPts.length - 1].tjC}°C)`;
      alphaTooltip = `基于 ${averagedRdsPts.map((p) => `${p.tjC}°C:${p.rdsMohm.toFixed(2)}mΩ`).join(', ')} 线性最小二乘拟合得到 α = ${alphaPctPerC.toFixed(3)} %/°C。`;

      // Build normalized Rds(on)-Tj curve ensuring exact 25°C=1.0 anchor
      const normPts: Array<{ tjC: number; ratioTo25C: number }> = [];
      let has25 = false;
      for (const p of averagedRdsPts) {
        if (Math.abs(p.tjC - 25) <= 1.5) {
          normPts.push({ tjC: 25, ratioTo25C: 1.0 });
          has25 = true;
        } else {
          normPts.push({ tjC: p.tjC, ratioTo25C: Number((p.rdsMohm / rdsOn25Mohm).toFixed(4)) });
        }
      }
      if (!has25) {
        normPts.push({ tjC: 25, ratioTo25C: 1.0 });
      }
      normPts.sort((a, b) => a.tjC - b.tjC);

      // Deduplicate temperatures strictly
      const strictPts: Array<{ tjC: number; ratioTo25C: number }> = [];
      for (const pt of normPts) {
        if (strictPts.length === 0 || pt.tjC - strictPts[strictPts.length - 1].tjC > 0.5) {
          strictPts.push(pt);
        }
      }

      if (strictPts.length >= 2) {
        const refVgs = vgsHighMed !== null && vgsHighMed > 1 ? Number(vgsHighMed.toFixed(2)) : 10;
        const builtCurve: RdsOnTempCurve = {
          schema: 'wave-test-rdson-temperature',
          schemaVersion: 1,
          referenceTemperatureC: 25,
          referenceGateVoltageV: refVgs,
          provenance: 'measured',
          partNumber: 'LTspice 温扫提取',
          sourceNote: `由 LTspice ${strictPts.map((p) => `${p.tjC}°C`).join('/')} 温扫波形自动归一化提取 (Vgs≈${refVgs}V)`,
          points: strictPts,
        };
        rdsCurveObj = builtCurve;
        rdsCurveJson = JSON.stringify(builtCurve, null, 2);
        rdsCurveStatus = exact25 ? 'direct' : 'estimated';
        rdsCurveSource = `${strictPts.length} 温点归一化曲线`;
        rdsCurveTooltip = `已自动归一化生成 Rds(Tj)/Rds(25°C)：${strictPts.map((p) => `${p.tjC}°C→${p.ratioTo25C.toFixed(3)}×`).join('，')}（参考 Vgs=${refVgs}V）。`;
      }
    }
  }

  // Body diode Vsd (prefer 25°C run if present)
  let vsdVal: number | null = null;
  let vsdStatus: PrefillFieldStatus = 'missing';
  let vsdSource = '未检测到体二极管续流段';
  let vsdTooltip = '波形中未检测到门极关断且反向续流 (Ids < -0.5A, Vds < -0.15V) 的区间，无法直接提取 Vsd。';
  if (vsd25Samples.length > 0) {
    const sorted = [...vsd25Samples].sort((a, b) => Math.abs(a.tjC - 25) - Math.abs(b.tjC - 25));
    vsdVal = sorted[0].vsdV;
    vsdStatus = 'direct';
    vsdSource = `体二极管续流直提 @${sorted[0].tjC.toFixed(0)}°C`;
    vsdTooltip = `在门极关断且反向电流续流期间测得中位 |Vds| = ${vsdVal.toFixed(3)} V（参考结温 ${sorted[0].tjC.toFixed(0)}°C）。`;
  }

  // Vgs_high & Vgs_low
  const vgsHighField: PrefillFieldResult<number | null> = {
    key: 'vgsHighV',
    label: '实际导通 Vgs,high',
    unit: 'V',
    value: vgsHighMed !== null ? Number(vgsHighMed.toFixed(2)) : null,
    displayValue: vgsHighMed !== null ? `${vgsHighMed.toFixed(2)} V` : '缺少 Vgs',
    status: vgsHighMed !== null ? 'direct' : 'missing',
    statusLabel: vgsHighMed !== null ? '波形直提' : '仍缺数据',
    sourceSummary: vgsHighMed !== null ? 'Vgs 导通高电平 99.5%分位' : '未提供 Vgs 通道',
    tooltipDetail:
      vgsHighMed !== null
        ? `直接读取门极 Vgs 导通稳态高电平 ${vgsHighMed.toFixed(2)} V，将同步用于 Rds(on)-Tj 曲线 Vgs 匹配校验。`
        : '未识别到门极驱动 Vgs 波形，需手动确认 Vgs,on。',
    defaultChecked: vgsHighMed !== null,
  };

  const vgsLowField: PrefillFieldResult<number | null> = {
    key: 'vgsLowV',
    label: '实际关断 Vgs,low',
    unit: 'V',
    value: vgsLowMed !== null ? Number(vgsLowMed.toFixed(2)) : null,
    displayValue: vgsLowMed !== null ? `${vgsLowMed.toFixed(2)} V` : '缺少 Vgs',
    status: vgsLowMed !== null ? 'direct' : 'missing',
    statusLabel: vgsLowMed !== null ? '波形直提' : '仍缺数据',
    sourceSummary: vgsLowMed !== null ? 'Vgs 关断低电平 0.5%分位' : '未提供 Vgs 通道',
    tooltipDetail:
      vgsLowMed !== null
        ? `直接读取门极 Vgs 关断低电平 ${vgsLowMed.toFixed(2)} V（记录用于核对负压关断或 0V 驱动条件）。`
        : '未识别到门极驱动 Vgs 波形。',
    defaultChecked: false,
  };

  // PWM Frequency f_sw
  const fswMedHz = median(fswSamplesHz);
  const fswKhzVal = fswMedHz !== null ? Number((fswMedHz / 1e3).toFixed(3)) : null;
  const fswField: PrefillFieldResult<number | null> = {
    key: 'fswKhz',
    label: 'PWM 开关频率 f_sw',
    unit: 'kHz',
    value: fswKhzVal,
    displayValue: fswKhzVal !== null ? `${fswKhzVal.toFixed(2)} kHz` : '周期不足',
    status: fswKhzVal !== null ? 'direct' : 'missing',
    statusLabel: fswKhzVal !== null ? '波形直提' : '仍缺数据',
    sourceSummary: fswKhzVal !== null ? 'Vgs 上升沿中位周期反推' : '缺少 >=2 个完整 PWM 周期',
    tooltipDetail:
      fswKhzVal !== null
        ? `从 Vgs 连续上升沿中位周期测得 f_sw = ${fswKhzVal.toFixed(3)} kHz。`
        : '当前波形包含的完整开关周期不足 2 个，无法自动读取 PWM 频率。',
    defaultChecked: fswKhzVal !== null,
  };

  // Dead-time t_dead (only when both HS & LS Vgs exist)
  const tDeadMedNs = median(tDeadSamplesNs);
  const tDeadField: PrefillFieldResult<number | null> = {
    key: 'tDeadNs',
    label: '死区时间 t_dead',
    unit: 'ns',
    value: tDeadMedNs !== null ? Number(tDeadMedNs.toFixed(1)) : null,
    displayValue: tDeadMedNs !== null ? `${tDeadMedNs.toFixed(1)} ns` : '需上下管 Vgs',
    status: tDeadMedNs !== null ? 'direct' : 'missing',
    statusLabel: tDeadMedNs !== null ? '波形直提' : '仍缺数据',
    sourceSummary: tDeadMedNs !== null ? '上下管 Vgs 互锁非重叠间隔' : '缺少成对上下管 Vgs',
    tooltipDetail:
      tDeadMedNs !== null
        ? `直接测量上管 Vgs_H 与下管 Vgs_L 同时低于中位阈值的死区间隔，中位数 = ${tDeadMedNs.toFixed(1)} ns。`
        : '仅存在单管 Vgs 波形，必须同时提供上下管 Vgs 才可直接提取死区时间。',
    defaultChecked: tDeadMedNs !== null,
  };

  // Bus Voltage Vbus (prefer dedicated Vbus channel, else off-state Vds plateau)
  const vBusDirectMed = median(vBusDirectSamples);
  const vBusPlatMed = median(vBusPlateauSamples);
  const vBusVal = vBusDirectMed ?? vBusPlatMed;
  const vBusStatus: PrefillFieldStatus = vBusDirectMed !== null ? 'direct' : vBusPlatMed !== null ? 'estimated' : 'missing';
  const vBusField: PrefillFieldResult<number | null> = {
    key: 'vBusV',
    label: '母线电压 Vbus',
    unit: 'V',
    value: vBusVal !== null ? Number(vBusVal.toFixed(2)) : null,
    displayValue: vBusVal !== null ? `${vBusVal.toFixed(2)} V` : '缺少电压波形',
    status: vBusStatus,
    statusLabel: vBusStatus === 'direct' ? '波形直提' : vBusStatus === 'estimated' ? '估算' : '仍缺数据',
    sourceSummary: vBusDirectMed !== null ? 'Vbus 通道中位数直读' : vBusPlatMed !== null ? '关断态 Vds 平台中位数' : '无 Vbus/Vds',
    tooltipDetail:
      vBusDirectMed !== null
        ? `直接读取独立 Vbus 通道中位电压 ${vBusDirectMed.toFixed(2)} V。`
        : vBusPlatMed !== null
          ? `未提供独立 Vbus 通道，由关断态 Vds 稳态平台中位数估算 Vbus ≈ ${vBusPlatMed.toFixed(2)} V（已剔除过冲尖峰）。`
          : '未识别到 Vbus 或 Vds 电压通道。',
    defaultChecked: vBusVal !== null,
  };

  // Eoss / Coss: explicitly flagged missing or reusing existing device curve
  const eossField: PrefillFieldResult<number | null> = {
    key: 'eossUj',
    label: '电容能量 Eoss / Coss',
    unit: 'µJ',
    value: null,
    displayValue: options.hasExistingEossConfig ? '沿用现有曲线/配置' : '仍缺数据（需器件曲线）',
    status: 'missing',
    statusLabel: '仍缺数据',
    sourceSummary: options.hasExistingEossConfig ? '保持现有器件曲线' : '需器件手册 Coss(V) 或专项仿真',
    tooltipDetail:
      '端口波形 ∫Vds·Ids dt 无法独立分离非线性 Coss(V) 储能，Eoss 应使用器件曲线或专项仿真数据；若 Esw 来自波形积分，已自动勾选防重复计损。',
    defaultChecked: false,
  };

  // Switching Energy Esw & Qrr: guard against overwriting active DPT LUT or double-counting
  const hasActiveDpt = Boolean(options.existingDptLut && options.existingDptLut.length > 0);
  const eSwMedUj = median(eSwCycleSamplesUj);
  const qRrMedNc = median(qRrSamplesNc);

  const eSwField: PrefillFieldResult<number | null> = {
    key: 'eSwUj',
    label: '单周期开关能量 Eon+Eoff',
    unit: 'µJ',
    value: !hasActiveDpt && eSwMedUj !== null ? Number(eSwMedUj.toFixed(2)) : null,
    displayValue: hasActiveDpt
      ? `复用现有 DPT LUT (${options.existingDptLut!.length} 点)`
      : eSwMedUj !== null
        ? `${eSwMedUj.toFixed(2)} µJ`
        : '仍缺数据',
    status: hasActiveDpt ? 'direct' : eSwMedUj !== null ? 'estimated' : 'missing',
    statusLabel: hasActiveDpt ? '复用 DPT' : eSwMedUj !== null ? '估算' : '仍缺数据',
    sourceSummary: hasActiveDpt
      ? '优先沿用已同步 DPT LUT'
      : eSwMedUj !== null
        ? '端口波形积分 (已含 Qrr/Eoss)'
        : '无有效开关事件',
    tooltipDetail: hasActiveDpt
      ? `当前已激活 ${options.existingDptLut!.length} 点 DPT LUT，默认不覆盖开关能量以防破坏四维查表。`
      : eSwMedUj !== null
        ? `由端口波形 ∫Vds·Ids dt 提取单周期开关能量 ${eSwMedUj.toFixed(2)} µJ（应用时将自动勾选「Esw 已含 Qrr」和「Esw 已含 Eoss」防重复叠加）。建议高置信度标定仍采用专用 DPT。`
        : '未能从波形中提取有效单周期开关能量，建议同步 Tab 5 DPT 实测数据。',
    doubleCountWarning: hasActiveDpt
      ? '已启用 DPT LUT，跳过标量 Esw 覆盖以防重复/降级。'
      : eSwMedUj !== null
        ? '端口波形 Esw 已包含 Qrr 与无功 Eoss 抵消；应用时自动勾选防重复叠加开关。'
        : undefined,
    defaultChecked: !hasActiveDpt && eSwMedUj !== null,
  };

  const qRrField: PrefillFieldResult<number | null> = {
    key: 'qRrNc',
    label: '反向恢复电荷 Qrr',
    unit: 'nC',
    value: !hasActiveDpt && qRrMedNc !== null ? Number(qRrMedNc.toFixed(1)) : null,
    displayValue: hasActiveDpt
      ? '复用现有 DPT LUT'
      : qRrMedNc !== null
        ? `${qRrMedNc.toFixed(1)} nC`
        : '仍缺数据',
    status: hasActiveDpt ? 'direct' : qRrMedNc !== null ? 'estimated' : 'missing',
    statusLabel: hasActiveDpt ? '复用 DPT' : qRrMedNc !== null ? '估算' : '仍缺数据',
    sourceSummary: hasActiveDpt
      ? '沿用 DPT 查表 Qrr'
      : qRrMedNc !== null
        ? '开通尖峰超调估算 (仅作参考)'
        : '需专用 DPT 或手册 Qr',
    tooltipDetail: hasActiveDpt
      ? '已启用 DPT LUT，Qrr 由 DPT 表内随工况查表给出。'
      : qRrMedNc !== null
        ? `由开通电流尖峰面积估算 Qrr ≈ ${qRrMedNc.toFixed(1)} nC；因端口 Eon 已含反向恢复能量，应用 Esw 时将自动勾选「Esw 已含 Qrr」防重复计损。`
        : '未识别到明显反向恢复电流尖峰，建议使用 Tab 5 DPT 提取或手工填写数据手册 Qr。',
    doubleCountWarning:
      !hasActiveDpt && eSwMedUj !== null && qRrMedNc !== null
        ? '已与端口 Esw 联动勾选「Esw 已含 Qrr」，不会重复计入损耗。'
        : undefined,
    defaultChecked: false,
  };

  const fields: Record<PrefillFieldKey, PrefillFieldResult> = {
    rdsOn25Mohm: {
      key: 'rdsOn25Mohm',
      label: '导通电阻 Rds(on)@25°C',
      unit: 'mΩ',
      value: rdsOn25Mohm !== null ? Number(rdsOn25Mohm.toFixed(3)) : null,
      displayValue: rdsOn25Mohm !== null ? `${rdsOn25Mohm.toFixed(3)} mΩ` : '仍缺数据',
      status: rds25Status,
      statusLabel: rds25Status === 'direct' ? '波形直提' : rds25Status === 'estimated' ? '估算' : '仍缺数据',
      sourceSummary: rds25Source,
      tooltipDetail: rds25Tooltip,
      defaultChecked: rdsOn25Mohm !== null,
    },
    rdsTempCurve: {
      key: 'rdsTempCurve',
      label: 'Rds(Tj) 归一化曲线',
      unit: 'JSON',
      value: rdsCurveJson,
      displayValue: rdsCurveObj ? `${rdsCurveObj.points.length} 温点 (${rdsCurveObj.points.map((p) => `${p.tjC}°C`).join('/')})` : '仍缺多温点',
      status: rdsCurveStatus,
      statusLabel: rdsCurveStatus === 'direct' ? '波形直提' : rdsCurveStatus === 'estimated' ? '估算' : '仍缺数据',
      sourceSummary: rdsCurveSource,
      tooltipDetail: rdsCurveTooltip,
      defaultChecked: rdsCurveObj !== null,
    },
    alphaPctPerC: {
      key: 'alphaPctPerC',
      label: 'Rds 温度系数 α',
      unit: '%/°C',
      value: alphaPctPerC !== null ? Number(alphaPctPerC.toFixed(3)) : null,
      displayValue: alphaPctPerC !== null ? `${alphaPctPerC.toFixed(3)} %/°C` : '需 >=2 温点',
      status: alphaStatus,
      statusLabel: alphaStatus === 'direct' ? '波形直提' : alphaStatus === 'estimated' ? '估算' : '仍缺数据',
      sourceSummary: alphaSource,
      tooltipDetail: alphaTooltip,
      defaultChecked: alphaPctPerC !== null,
    },
    vsdV: {
      key: 'vsdV',
      label: '体二极管压降 Vsd',
      unit: 'V',
      value: vsdVal !== null ? Number(vsdVal.toFixed(3)) : null,
      displayValue: vsdVal !== null ? `${vsdVal.toFixed(3)} V` : '仍缺数据',
      status: vsdStatus,
      statusLabel: vsdStatus === 'direct' ? '波形直提' : '仍缺数据',
      sourceSummary: vsdSource,
      tooltipDetail: vsdTooltip,
      defaultChecked: vsdVal !== null,
    },
    vgsHighV: vgsHighField,
    vgsLowV: vgsLowField,
    fswKhz: fswField,
    tDeadNs: tDeadField,
    vBusV: vBusField,
    eossUj: eossField,
    eSwUj: eSwField,
    qRrNc: qRrField,
  };

  const orderedFields: PrefillFieldResult[] = [
    fields.rdsOn25Mohm,
    fields.rdsTempCurve,
    fields.alphaPctPerC,
    fields.vsdV,
    fields.vgsHighV,
    fields.vgsLowV,
    fields.fswKhz,
    fields.tDeadNs,
    fields.vBusV,
    fields.eossUj,
    fields.eSwUj,
    fields.qRrNc,
  ];

  return {
    fields,
    orderedFields,
    rdsCurveObj,
    rdsCurveJson,
    recommendEonIncludesQrr: !hasActiveDpt && eSwMedUj !== null,
    recommendEossIncludedInEsw: !hasActiveDpt && eSwMedUj !== null,
    sweepRows,
    waveformCalibration,
    hasHighAndLowSide,
    temperatureCount: distinctTempsC.length,
    distinctTempsC,
    warnings,
  };
}

/**
 * Parses an LTspice `.raw` buffer + optional `.log` text (for `.step temp` matching)
 * and extracts Tab 4 MOSFET auto-prefill parameters + multi-temp half-bridge sweep data.
 * Explicitly ignores Rg and _THC thermal network nodes.
 */
export function extractLtspiceMosPrefillFromRawAndLog(
  rawBuffer: ArrayBuffer,
  logText?: string,
  options: LtspicePrefillOptions = {}
): { parsed: LtspiceParseResult; prefill: LtspicePrefillResult } {
  const defaultColors = ['#38bdf8', '#fbbf24', '#34d399', '#f472b6', '#a78bfa', '#fb923c', '#22d3ee', '#e879f9'];
  const parsed = parseLtspiceRawBuffer(rawBuffer, defaultColors, { maxChannelsPerFile: 256 });
  let logMatchNote: string | undefined;
  if (logText && logText.trim()) {
    const applied = applyLtspiceLogStepParams(parsed, logText);
    logMatchNote = applied.matched
      ? `.log 步进匹配成功：共对齐 ${applied.matchedRuns} 档温扫参数。`
      : `.log 步进未完全匹配：${applied.reason ?? '请核对步进数'}`;
  }
  const channels = parsed.drawOrder.map((id) => parsed.channels[id]).filter(Boolean);
  const prefill = extractLtspiceMosPrefillFromChannels(channels, options);
  if (logMatchNote) {
    prefill.logMatchNote = logMatchNote;
    if (logMatchNote.includes('未完全匹配')) {
      prefill.warnings.unshift(logMatchNote);
    }
  }
  return { parsed, prefill };
}

/**
 * Deterministic multi-temperature (25°C / 85°C / 125°C) Half-Bridge LTspice-style demo dataset
 * containing synchronized High-Side (Vgs_H, Vds_H, Ids_H), Low-Side (Vgs_L, Vds_L, Ids_L), and Vbus
 * across 4 full 20 kHz PWM cycles (Vbus=48V, Iload=30A, t_dead=350ns, Rds(25°C)=5.0mΩ, α=0.48%/°C,
 * body-diode Vsd=0.88V@-2mV/°C, realistic hard-HS switching + ZVS-LS synchronous freewheeling).
 */
export function generateHalfBridgeTempSweepDemoChannels(): {
  channels: Record<string, WaveformChannel>;
  drawOrder: string[];
  fileName: string;
} {
  const temps = [25, 85, 125];
  const fsw = 20_000;
  const period = 1 / fsw; // 50 us
  const duty = 0.52;
  const tDead = 350e-9;
  const nCycles = 4;
  const totalT = nCycles * period;
  const dt = 25e-9; // 25 ns uniform grid (8000 points per channel)
  const nPts = Math.floor(totalT / dt) + 1;
  const vBus = 48.0;
  const iLoad = 30.0;
  const vgsHigh = 10.0;
  const vgsLow = 0.0;
  const tSwOn = 95e-9;
  const tSwOff = 80e-9;
  const rds25Ohm = 5.0e-3;
  const alphaPerC = 0.0048;
  const c2PerC2 = 1.2e-5;
  const vsd25 = 0.88;

  const channels: Record<string, WaveformChannel> = {};
  const drawOrder: string[] = [];
  const palette = ['#fbbf24', '#38bdf8', '#34d399', '#f472b6', '#a78bfa', '#fb923c', '#94a3b8'];

  temps.forEach((tjC, runIdx) => {
    const dT = tjC - 25;
    const rdsOhm = rds25Ohm * (1 + alphaPerC * dT + c2PerC2 * dT * dT);
    const vsdT = Math.max(0.45, vsd25 - 0.002 * dT);
    const qrrFactor = 1 + 0.003 * dT;

    const tArr = new Float64Array(nPts);
    const vgsH = new Float32Array(nPts);
    const vdsH = new Float32Array(nPts);
    const idsH = new Float32Array(nPts);
    const vgsL = new Float32Array(nPts);
    const vdsL = new Float32Array(nPts);
    const idsL = new Float32Array(nPts);
    const vBusArr = new Float32Array(nPts);

    const tOnDur = duty * period - tDead;
    const tRiseH = 2.0e-6; // start first pulse at 2 us inside each period
    const tFallH = tRiseH + tOnDur;
    const tRiseL = tFallH + tDead;
    const tFallL = period + tRiseH - tDead;

    for (let i = 0; i < nPts; i++) {
      const t = i * dt;
      tArr[i] = t;
      vBusArr[i] = vBus;
      const tau = t % period;

      // HS gate drive (10V during [tRiseH, tFallH])
      let vgH = vgsLow;
      if (tau >= tRiseH && tau < tRiseH + tSwOn) {
        vgH = vgsLow + ((tau - tRiseH) / tSwOn) * (vgsHigh - vgsLow);
      } else if (tau >= tRiseH + tSwOn && tau < tFallH) {
        vgH = vgsHigh;
      } else if (tau >= tFallH && tau < tFallH + tSwOff) {
        vgH = vgsHigh - ((tau - tFallH) / tSwOff) * (vgsHigh - vgsLow);
      }

      // LS gate drive (10V during [tRiseL, tFallL] wrapped mod period)
      const inLsOnStart = tau >= tRiseL || tau < tRiseH - tDead;
      const tauSinceRiseL = tau >= tRiseL ? tau - tRiseL : tau + period - tRiseL;
      const lsOnDur = period - tOnDur - 2 * tDead;
      let vgL = vgsLow;
      if (tauSinceRiseL >= 0 && tauSinceRiseL < 60e-9) {
        vgL = vgsLow + (tauSinceRiseL / 60e-9) * (vgsHigh - vgsLow);
      } else if (tauSinceRiseL >= 60e-9 && tauSinceRiseL < lsOnDur) {
        vgL = vgsHigh;
      } else if (tauSinceRiseL >= lsOnDur && tauSinceRiseL < lsOnDur + 60e-9) {
        vgL = vgsHigh - ((tauSinceRiseL - lsOnDur) / 60e-9) * (vgsHigh - vgsLow);
      } else if (!inLsOnStart) {
        vgL = vgsLow;
      }

      // HS hard Turn-On [tRiseH, tRiseH + tSwOn] with Qrr peak & LS body diode reverse recovery
      let vdH = vBus;
      let idH = 0;
      let vdL = -vsdT;
      let idL = -iLoad;

      if (tau >= tRiseH && tau < tRiseH + tSwOn) {
        const u = (tau - tRiseH) / tSwOn;
        const iPeakRr = 6.5 * qrrFactor * Math.sin(Math.PI * Math.min(1, Math.max(0, (u - 0.15) / 0.65)));
        if (u < 0.45) {
          const fracI = u / 0.45;
          idH = iLoad * fracI + Math.max(0, iPeakRr);
          vdH = vBus * (1 - 0.15 * fracI);
        } else {
          const fracV = (u - 0.45) / 0.55;
          idH = iLoad + Math.max(0, iPeakRr);
          vdH = vBus * 0.85 * (1 - fracV) + iLoad * rdsOhm * fracV;
        }
        // Complementary LS sees Vds rise from -Vsd to Vbus with small reverse-recovery dissipation
        vdL = Math.max(-vsdT, vBus - vdH);
        idL = -(iLoad - idH);
      } else if (tau >= tRiseH + tSwOn && tau < tFallH) {
        // HS settled ON-state conduction
        vdH = iLoad * rdsOhm;
        idH = iLoad;
        vdL = vBus - vdH;
        idL = 0;
      } else if (tau >= tFallH && tau < tFallH + tSwOff) {
        // HS hard Turn-Off [tFallH, tFallH + tSwOff]
        const u = (tau - tFallH) / tSwOff;
        if (u < 0.5) {
          const fracV = u / 0.5;
          vdH = iLoad * rdsOhm + (vBus - iLoad * rdsOhm) * fracV;
          idH = iLoad * (1 - 0.1 * fracV);
        } else {
          const fracI = (u - 0.5) / 0.5;
          vdH = vBus;
          idH = iLoad * 0.9 * (1 - fracI);
        }
        vdL = vBus - vdH;
        idL = -(iLoad - idH);
      } else if (tau >= tFallH + tSwOff && tau < tRiseL) {
        // Dead-time 1: both gates OFF, LS body diode freewheels (-Iload, Vds_L = -Vsd)
        vdH = vBus + vsdT;
        idH = 0;
        vdL = -vsdT;
        idL = -iLoad;
      } else if (tauSinceRiseL >= 0 && tauSinceRiseL < lsOnDur) {
        // LS ZVS synchronous conduction (3rd quadrant: Ids_L = -Iload, Vds_L = -Iload * Rds)
        vdL = -iLoad * rdsOhm;
        idL = -iLoad;
        vdH = vBus - vdL;
        idH = 0;
      } else {
        // Dead-time 2 (before next HS turn-on): LS gate OFF, LS body diode freewheels (-Iload, -Vsd)
        vdH = vBus + vsdT;
        idH = 0;
        vdL = -vsdT;
        idL = -iLoad;
      }

      vgsH[i] = vgH;
      vdsH[i] = vdH;
      idsH[i] = idH;
      vgsL[i] = vgL;
      vdsL[i] = vdL;
      idsL[i] = idL;
    }

    const stepLabel = `temp=${tjC}`;
    const stepParams = { temp: tjC };
    const defs: Array<{ key: string; name: string; unit: string; arr: Float32Array; colorIdx: number }> = [
      { key: 'vgs_h', name: `V(G_H,S_H) [${stepLabel}]`, unit: 'V', arr: vgsH, colorIdx: 0 },
      { key: 'vds_h', name: `V(D_H,S_H) [${stepLabel}]`, unit: 'V', arr: vdsH, colorIdx: 1 },
      { key: 'ids_h', name: `Id(M_H) [${stepLabel}]`, unit: 'A', arr: idsH, colorIdx: 2 },
      { key: 'vgs_l', name: `V(G_L,S_L) [${stepLabel}]`, unit: 'V', arr: vgsL, colorIdx: 3 },
      { key: 'vds_l', name: `V(D_L,S_L) [${stepLabel}]`, unit: 'V', arr: vdsL, colorIdx: 4 },
      { key: 'ids_l', name: `Id(M_L) [${stepLabel}]`, unit: 'A', arr: idsL, colorIdx: 5 },
      { key: 'vbus', name: `V(Vbus) [${stepLabel}]`, unit: 'V', arr: vBusArr, colorIdx: 6 },
    ];

    defs.forEach((d, vIdx) => {
      const id = `lt_r${runIdx}_v${vIdx}`;
      let vMin = Infinity;
      let vMax = -Infinity;
      for (let k = 0; k < d.arr.length; k++) {
        const val = d.arr[k];
        if (val < vMin) vMin = val;
        if (val > vMax) vMax = val;
      }
      if (!Number.isFinite(vMin) || !Number.isFinite(vMax)) {
        vMin = -1;
        vMax = 1;
      } else if (vMax - vMin < 1e-6) {
        vMin -= 1;
        vMax += 1;
      }
      const pad = (vMax - vMin) * 0.1;
      channels[id] = {
        id,
        name: d.name,
        unit: d.unit,
        color: palette[d.colorIdx % palette.length],
        visible: runIdx === 0 && vIdx < 3,
        t: tArr,
        v: d.arr,
        rawT: tArr,
        rawV: d.arr,
        fs: 1 / dt,
        dt,
        isMath: false,
        sourceChannelIds: [],
        vMin: vMin - pad,
        vMax: vMax + pad,
        vOffset: 0,
        inverted: false,
        coupling: 'DC',
        metadata: {
          dataProvenance: 'simulated_switching',
          sourceModel: 'HalfBridge_TempSweep_Demo',
          originalSampleCount: tArr.length,
          originalTimeStart: tArr[0] ?? 0,
          originalTimeEnd: tArr[tArr.length - 1] ?? 0,
          isUniformSampling: true,
          nominalDt: dt,
          medianDt: dt,
          meanDt: dt,
          minDt: dt,
          maxDt: dt,
          jitterRms: 0,
          jitterMax: 0,
          droppedSamples: 0,
          invalidSamples: 0,
          sampleRate: 1 / dt,
          qualityStatus: 'uniform',
          gapCount: 0,
          gapIndices: [],
          timebasePolicy: 'adaptive-solver',
        },
        ltspiceRunIndex: runIdx,
        ltspiceStepLabel: stepLabel,
        stepParams,
      };
      drawOrder.push(id);
    });
  });

  return {
    channels,
    drawOrder,
    fileName: 'HalfBridge_TempSweep_25_85_125C_Demo.raw',
  };
}
