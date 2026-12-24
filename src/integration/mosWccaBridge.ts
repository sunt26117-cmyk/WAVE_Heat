/**
 * Pure Boundary Adapter: MOS Selector WCCA -> PowerTempModel P(Tj),
 * Thermal Workbench Tab 4 Multi-Temp Loss Modeling, & Optional Multi-Temp Scope Waveforms.
 *
 * Evaluates a candidate MosfetDevice under the active OperatingConfig across a custom
 * junction temperature grid (default [25, 50, 75, 100, 125, 150] °C) to build:
 * 1. Auditable electro-thermal PowerTempModel P(Tj) for 「5. 多热源仿真」
 * 2. MultiTempUnifiedResult for 「4. 多温损耗建模」 (table, P(Tj), Rds(on)-Tj, .lib export)
 * 3. Optional multi-temperature stepped TabState for the Oscilloscope (replacing LTspice .step temp)
 */

import type { EvalChannel, MosfetDevice, OperatingConfig } from '../modules/mosSelector/types';
import { evaluateDevice } from '../modules/mosSelector/wccaEngine';
import { defaultWaveOptions } from '../modules/mosSelector/mosWaveform';
import { isPmosDevice } from '../modules/mosSelector/polarity';
import { buildWavePacket } from '../modules/mosSelector/wavePush';
import { convertWavePacketToScopeTab } from '../modules/mosSelector/scopePushBridge';
import type { TabState, WaveformChannel } from '../types/models';
import type { PowerTempModel, PowerTempPoint } from '../contracts/thermalContracts';
import { createPowerTempModel } from '../modules/thermalSimulation/core/powerTempModel';
import type {
  MultiTempUnifiedResult,
  MultiTempUnifiedStepRow,
} from '../modules/focWaveformExtractor';
import type {
  UnifiedMosSide,
  UnifiedMosSideSnapshot,
  UnifiedThermalSnapshot,
} from '../modules/unifiedThermalSnapshot';
import type { MosWaveformLossResult } from '../modules/mosWaveformLoss';

export const DEFAULT_WCCA_TEMP_GRID_C = [25, 50, 75, 100, 125, 150] as const;

export interface MosSelectorMultiTempRow {
  tjC: number;
  pCondW: number;
  pTurnOnW: number;
  pTurnOffW: number;
  pFreewheelW: number;
  pUnclassifiedW: number;
  pTotalW: number;
  rdsOnMohm: number;
}

export interface MosSelectorMultiTempBundleResult {
  ok: boolean;
  rows: MosSelectorMultiTempRow[];
  multiTempResult?: MultiTempUnifiedResult;
  powerModel?: PowerTempModel;
  conditionLabel: string;
  warnings: string[];
  error?: string;
}

export interface MosSelectorMultiTempImportPayload {
  primaryDeviceName: string;
  conditionLabel: string;
  tempGridC: number[];
  channel: EvalChannel;
  useBypass: boolean;
  multiTempResult: MultiTempUnifiedResult;
  powerModels: PowerTempModel[];
  generatedWaveTab?: TabState;
  warnings: string[];
}

/**
 * Parses user-entered temperature points (e.g. "25, 50, 75, 100, 125, 150" or "25 85 125 150").
 * Filters to physically reasonable junction temperatures [-55, 225] °C, deduplicates, and sorts ascending.
 */
export function parseCustomTempGrid(raw: string): number[] {
  const tokens = raw
    .split(/[\s,，;；/]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const seen = new Set<number>();
  const out: number[] = [];
  for (const tok of tokens) {
    const cleaned = tok.replace(/(?:°?c|degc)$/i, '');
    const v = Number(cleaned);
    if (!Number.isFinite(v) || v < -55 || v > 225) continue;
    const rounded = Math.round(v * 100) / 100;
    if (!seen.has(rounded)) {
      seen.add(rounded);
      out.push(rounded);
    }
  }
  out.sort((a, b) => a - b);
  return out;
}

function makeSyntheticLossResult(params: {
  row: MosSelectorMultiTempRow;
  cfg: OperatingConfig;
  channel: EvalChannel;
  useBypass: boolean;
  isPmos: boolean;
}): MosWaveformLossResult {
  const { row, cfg, channel, useBypass, isPmos } = params;
  const fswHz = useBypass || cfg.topology === 'STATIC_SWITCH' ? null : Math.max(1, cfg.fswKhz * 1e3);
  const durationSec = fswHz ? 1 / fswHz : 1e-3;
  const eCondJ = row.pCondW * durationSec;
  const eTurnOnJ = row.pTurnOnW * durationSec;
  const eTurnOffJ = row.pTurnOffW * durationSec;
  const eFreewheelJ = row.pFreewheelW * durationSec;
  const eUnclassifiedJ = row.pUnclassifiedW * durationSec;
  const eTotalSignedJ = eCondJ + eTurnOnJ + eTurnOffJ + eFreewheelJ + eUnclassifiedJ;

  return {
    valid: true,
    warnings: [],
    time: new Float64Array(0),
    vgs: new Float32Array(0),
    vds: new Float32Array(0),
    ids: new Float32Array(0),
    windowModeUsed: 'power_tail',
    appliedIdsZeroOffsetA: 0,
    isAdaptiveTimebase: false,
    gapThresholdSec: 0,
    vBusSteadyV: cfg.vbus[channel],
    vgsHighV: cfg.vgs[channel],
    vgsLowV: 0,
    analysisStartT: 0,
    analysisEndT: durationSec,
    analysisDurationSec: durationSec,
    completeCycleCount: fswHz ? 1 : 0,
    detectedFswHz: fswHz,
    isPassiveBodyDiode: false,
    isContinuousStaticOn: useBypass || cfg.topology === 'STATIC_SWITCH',
    detectedPolarity: isPmos ? 'pmos' : 'nmos',
    events: [],
    intervals: [],
    eTotalSignedJ,
    sumBucketsJ: eTotalSignedJ,
    conservationResidualJ: 0,
    eCondJ,
    eTurnOnJ,
    eTurnOffJ,
    eFreewheelJ,
    eUnclassifiedJ,
    eDeltaEossTurnOnJ: null,
    eDeltaEossTurnOffJ: null,
    eTurnOnThermalJ: null,
    eTurnOffThermalJ: null,
    eModelPlossTotalJ: eTotalSignedJ,
    pModelPlossTotalW: row.pTotalW,
    pTotalW: row.pTotalW,
    pCondW: row.pCondW,
    pTurnOnW: row.pTurnOnW,
    pTurnOffW: row.pTurnOffW,
    pSwTotalW: row.pTurnOnW + row.pTurnOffW,
    pFreewheelW: row.pFreewheelW,
    pUnclassifiedW: row.pUnclassifiedW,
    qualityCounts: {
      ok: 0,
      soft_zvs: 0,
      narrow_pulse: 0,
      uncertain: 0,
      coarse_edge: 0,
      gap: 0,
      truncated: 0,
      nan: 0,
      negative_net: 0,
    },
  };
}

function makeSyntheticUnifiedSnapshot(params: {
  device: MosfetDevice;
  row: MosSelectorMultiTempRow;
  cfg: OperatingConfig;
  channel: EvalChannel;
  useBypass: boolean;
  side: UnifiedMosSide;
  conditionLabel: string;
}): UnifiedThermalSnapshot {
  const { device, row, cfg, channel, useBypass, side, conditionLabel } = params;
  const isPmos = isPmosDevice(device);
  const loss = makeSyntheticLossResult({ row, cfg, channel, useBypass, isPmos });
  const sideSnap: UnifiedMosSideSnapshot = {
    side,
    label: `${device.meta.part_number} (${side === 'low' ? 'LS' : 'HS'})`,
    vgsChannelId: `mos_wcca_vgs_${side}`,
    vdsChannelId: `mos_wcca_vds_${side}`,
    idsChannelId: `mos_wcca_ids_${side}`,
    oppositeVgsChannelId: null,
    pLossDirectChannelId: null,
    loss,
    tracking: {
      dutyMin: useBypass || cfg.topology === 'STATIC_SWITCH' ? 1 : cfg.dutyPct[channel] / 100,
      dutyMax: useBypass || cfg.topology === 'STATIC_SWITCH' ? 1 : cfg.dutyPct[channel] / 100,
      dutyMean: useBypass || cfg.topology === 'STATIC_SWITCH' ? 1 : cfg.dutyPct[channel] / 100,
      dutySpan: 0,
      hasVariableDuty: false,
      clamp0Count: 0,
      clamp100Count: useBypass || cfg.topology === 'STATIC_SWITCH' ? 1 : 0,
      clampedDurationSec: 0,
      hasCurrentReversal: false,
      forwardEventCount: 0,
      reverseOrZvsEventCount: 0,
    },
    defaultOffEventId: null,
    defaultOnEventId: null,
  };

  return {
    valid: true,
    computedAtMs: Date.now(),
    topology: side === 'low' ? 'low_side' : 'high_side',
    selectedPhase: 'A',
    windowMode: 'power_tail',
    regimeRequested: 'fixed_duty',
    regimeResolved: 'fixed_duty',
    averagingBasis: 'fixed_pwm_cycles',
    averagingBasisLabel: `MOS 选型台 WCCA · ${conditionLabel}`,
    elecCycleInfo: {
      detected: false,
      source: 'none',
      completeCycles: 0,
      tStart: 0,
      tEnd: loss.analysisDurationSec,
      elecFreqHz: null,
    },
    activeSides: [side],
    primarySide: side,
    highSide: side === 'high' ? sideSnap : null,
    lowSide: side === 'low' ? sideSnap : null,
    combined: {
      pTotalW: row.pTotalW,
      pCondW: row.pCondW,
      pTurnOnW: row.pTurnOnW,
      pTurnOffW: row.pTurnOffW,
      pSwTotalW: row.pTurnOnW + row.pTurnOffW,
      pFreewheelW: row.pFreewheelW,
      pUnclassifiedW: row.pUnclassifiedW,
      pModelPlossTotalW: row.pTotalW,
      conservationMaxAbsResidualJ: 0,
    },
    idsDeskewNs: 0,
    autoZeroIds: false,
    warnings: [],
    errors: [],
  };
}

/**
 * Evaluates a MosfetDevice across custom junction temperatures and builds:
 * - Tab 4 MultiTempUnifiedResult (exact breakdown + Rds(on) vs Tj for table, charts, .lib export)
 * - Tab 5 PowerTempModel (with full breakdown points)
 */
export function buildMultiTempLossBundleFromMosWcca(params: {
  device: MosfetDevice;
  cfg: OperatingConfig;
  channel?: EvalChannel;
  tempGridC?: readonly number[];
  useBypass?: boolean;
}): MosSelectorMultiTempBundleResult {
  const channel: EvalChannel = params.channel ?? 'typ';
  const rawGrid =
    params.tempGridC && params.tempGridC.length > 0 ? [...params.tempGridC] : [...DEFAULT_WCCA_TEMP_GRID_C];
  const grid = Array.from(
    new Set(
      rawGrid
        .filter((v) => Number.isFinite(v) && v >= -55 && v <= 225)
        .map((v) => Math.round(v * 100) / 100),
    ),
  ).sort((a, b) => a - b);

  const useBypass = Boolean(params.useBypass || params.cfg.topology === 'STATIC_SWITCH');
  const cornerLabel = channel === 'max' ? 'Max(WCCA)' : channel === 'min' ? 'Min' : 'Typ';
  const modeLabel = useBypass ? '100%直通' : `${params.cfg.topology} ${params.cfg.fswKhz}kHz`;
  const conditionLabel = `${modeLabel} · ${params.cfg.vbus[channel]} V · ${params.cfg.iload[channel]} A · ${cornerLabel}`;

  if (grid.length === 0) {
    return {
      ok: false,
      rows: [],
      conditionLabel,
      warnings: [],
      error: '请至少输入 1 个有效结温点（-55 ~ 225 °C）。',
    };
  }

  const rows: MosSelectorMultiTempRow[] = [];
  const points: PowerTempPoint[] = [];
  const warnings: string[] = [];

  for (const tj of grid) {
    const cfgAtTj: OperatingConfig = {
      ...params.cfg,
      tj: { min: tj, typ: tj, max: tj, tolPct: 0, autoFromTol: false },
    };
    const res = evaluateDevice(params.device, cfgAtTj);
    if (res.error) {
      warnings.push(`Tj=${tj}°C 计算被拦截：${res.error}`);
      continue;
    }
    const chRes = channel === 'min' ? res.min : channel === 'max' ? res.max : res.typ;
    if (!chRes) continue;

    let pCondW: number;
    let pTurnOnW: number;
    let pTurnOffW: number;
    let pFreewheelW: number;
    let pUnclassifiedW: number;
    let pTotalW: number;

    if (useBypass) {
      pCondW = chRes.pBypass;
      pTurnOnW = 0;
      pTurnOffW = 0;
      pFreewheelW = 0;
      pUnclassifiedW = 0;
      pTotalW = chRes.pBypass;
    } else {
      const tSum = chRes.tOnNs + chRes.tOffNs;
      const onShare = tSum > 1e-9 ? chRes.tOnNs / tSum : 0.5;
      pCondW = chRes.parts.pCond;
      pTurnOnW = chRes.parts.pSw * onShare;
      pTurnOffW = chRes.parts.pSw * (1 - onShare);
      pFreewheelW = chRes.parts.pDead + chRes.parts.pRr;
      pUnclassifiedW = chRes.parts.pOss + chRes.parts.pGateMos;
      pTotalW = pCondW + pTurnOnW + pTurnOffW + pFreewheelW + pUnclassifiedW;
    }

    if (!Number.isFinite(pTotalW) || pTotalW < 0) {
      warnings.push(`Tj=${tj}°C 功耗无效 (${String(pTotalW)})，已跳过该温度点。`);
      continue;
    }

    const rdsOnMohm = Number.isFinite(chRes.rdsOhm) ? chRes.rdsOhm * 1000 : 0;
    rows.push({
      tjC: tj,
      pCondW,
      pTurnOnW,
      pTurnOffW,
      pFreewheelW,
      pUnclassifiedW,
      pTotalW,
      rdsOnMohm,
    });
    points.push({
      tempC: tj,
      pTotalW,
      pCondW,
      pTurnOnW,
      pTurnOffW,
      pFreewheelW,
      pUnclassifiedW,
    });
  }

  if (rows.length !== grid.length) {
    return {
      ok: false,
      rows,
      conditionLabel,
      warnings,
      error: `器件 ${params.device.meta.part_number} 在当前工况下部分温度点无效，停止提取（可能存在欠驱动或脉宽不足）。`,
    };
  }

  const side: UnifiedMosSide =
    !useBypass && params.cfg.topology === 'HALF_BRIDGE_SYNC' && params.cfg.bridgeSide === 'LOW_SIDE'
      ? 'low'
      : 'high';

  const steps: MultiTempUnifiedStepRow[] = rows.map((row, idx) => {
    const snapshot = makeSyntheticUnifiedSnapshot({
      device: params.device,
      row,
      cfg: params.cfg,
      channel,
      useBypass,
      side,
      conditionLabel,
    });
    return {
      stepIndex: idx,
      tjC: row.tjC,
      stepLabel: `Tj=${row.tjC}°C`,
      snapshot,
      pHighCondW: side === 'high' ? row.pCondW : 0,
      pHighTurnOnW: side === 'high' ? row.pTurnOnW : 0,
      pHighTurnOffW: side === 'high' ? row.pTurnOffW : 0,
      pHighFreewheelW: side === 'high' ? row.pFreewheelW : 0,
      pHighUnclassifiedW: side === 'high' ? row.pUnclassifiedW : 0,
      pHighTotalW: side === 'high' ? row.pTotalW : 0,
      pLowCondW: side === 'low' ? row.pCondW : 0,
      pLowTurnOnW: side === 'low' ? row.pTurnOnW : 0,
      pLowTurnOffW: side === 'low' ? row.pTurnOffW : 0,
      pLowFreewheelW: side === 'low' ? row.pFreewheelW : 0,
      pLowUnclassifiedW: side === 'low' ? row.pUnclassifiedW : 0,
      pLowTotalW: side === 'low' ? row.pTotalW : 0,
      pCombinedTotalW: row.pTotalW,
      rdsOnHighMohm: side === 'high' ? row.rdsOnMohm : null,
      rdsOnLowMohm: side === 'low' ? row.rdsOnMohm : null,
    };
  });

  const multiTempResult: MultiTempUnifiedResult = {
    valid: true,
    hasMultiTemp: steps.length >= 2,
    lowestTempC: steps[0]?.tjC ?? null,
    lowestStepIndex: 0,
    lowestSnapshot: steps[0].snapshot,
    steps,
    errors: [],
    warnings,
  };

  const powerModel = createPowerTempModel({
    name: `${params.device.meta.part_number} [${cornerLabel} · ${modeLabel}]`,
    sourceKind: 'mos_selector_wcca',
    source: 'MosSelectorWcca',
    hasBreakdown: true,
    tempDomain: 'junction',
    points,
    conditionLabel,
    conditionKey: JSON.stringify({ modeLabel, channel, useBypass, grid, cfg: params.cfg }),
    devicePartNumber: params.device.meta.part_number,
    packageName: params.device.meta.package,
  });

  return {
    ok: true,
    rows,
    multiTempResult,
    powerModel,
    conditionLabel,
    warnings,
  };
}

export function buildPowerTempModelFromMosWcca(params: {
  device: MosfetDevice;
  cfg: OperatingConfig;
  channel?: EvalChannel;
  tempGridC?: readonly number[];
  useBypass?: boolean;
}): { ok: boolean; model?: PowerTempModel; warnings: string[]; error?: string } {
  const bundle = buildMultiTempLossBundleFromMosWcca(params);
  if (!bundle.ok || !bundle.powerModel) {
    return { ok: false, warnings: bundle.warnings, error: bundle.error };
  }
  return { ok: true, model: bundle.powerModel, warnings: bundle.warnings };
}

/**
 * Generates a single LTspice-style stepped multi-temperature Oscilloscope TabState
 * from MOS Selector across `tempGridC`, replacing LTspice `.step temp` waveform sweeps.
 */
export function buildMultiTempScopeTabFromMosWcca(params: {
  device: MosfetDevice;
  cfg: OperatingConfig;
  channel?: EvalChannel;
  tempGridC?: readonly number[];
  useBypass?: boolean;
  cycles?: number;
  model?: 'L1' | 'L2';
}): { ok: boolean; tab?: TabState; warnings: string[]; error?: string } {
  const channel: EvalChannel = params.channel ?? 'typ';
  const rawGrid =
    params.tempGridC && params.tempGridC.length > 0 ? [...params.tempGridC] : [...DEFAULT_WCCA_TEMP_GRID_C];
  const grid = Array.from(
    new Set(
      rawGrid
        .filter((v) => Number.isFinite(v) && v >= -55 && v <= 225)
        .map((v) => Math.round(v * 100) / 100),
    ),
  ).sort((a, b) => a - b);

  if (grid.length === 0) {
    return { ok: false, warnings: [], error: '温度列表为空，无法生成多温波形。' };
  }

  const useBypass = Boolean(params.useBypass || params.cfg.topology === 'STATIC_SWITCH');
  const effBaseCfg: OperatingConfig = useBypass
    ? { ...params.cfg, topology: 'STATIC_SWITCH' }
    : params.cfg;

  const warnings: string[] = [];
  const mergedChannels: Record<string, WaveformChannel> = {};
  const mergedDrawOrder: string[] = [];
  let baseTab: TabState | null = null;
  let maxSamples = 1;

  for (let idx = 0; idx < grid.length; idx++) {
    const tj = grid[idx];
    const cfgAtTj: OperatingConfig = {
      ...effBaseCfg,
      tj: { min: tj, typ: tj, max: tj, tolPct: 0, autoFromTol: false },
    };
    try {
      const packet = buildWavePacket(params.device, cfgAtTj, {
        channel,
        model: params.model ?? defaultWaveOptions.model,
        cycles: useBypass ? 1 : Math.max(1, Math.min(6, Math.round(params.cycles ?? 2))),
        angleDeg: defaultWaveOptions.angleDeg,
        recovery: !useBypass && (effBaseCfg.topology === 'HALF_BRIDGE_SYNC' || defaultWaveOptions.recovery),
        overlay: false,
      });
      const built = convertWavePacketToScopeTab(packet);
      if (!baseTab) baseTab = built.tab;
      const stepLabel = `temp=${tj}`;
      for (const chId of built.tab.drawOrder) {
        const ch = built.tab.channels[chId];
        if (!ch) continue;
        const newId = `t${idx}_${tj}c_${chId}`;
        if (ch.t.length > maxSamples) maxSamples = ch.t.length;
        mergedChannels[newId] = {
          ...ch,
          id: newId,
          name: `${ch.name} [${stepLabel}]`,
          ltspiceStepLabel: stepLabel,
          ltspiceRunIndex: idx,
          // Keep the lowest temperature step's key traces visible by default to avoid cluttering the scope.
          visible: idx === 0 ? ch.visible : false,
        };
        mergedDrawOrder.push(newId);
      }
    } catch (err) {
      warnings.push(`Tj=${tj}°C 波形生成跳过：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (!baseTab || mergedDrawOrder.length === 0) {
    return {
      ok: false,
      warnings,
      error: `器件 ${params.device.meta.part_number} 未能生成任何有效多温波形。`,
    };
  }

  const cornerTag = channel.toUpperCase();
  const modeTag = useBypass ? 'DC' : `${effBaseCfg.fswKhz}kHz`;
  const tempRangeTag =
    grid.length >= 2 ? `${grid[0]}_${grid[grid.length - 1]}C` : `${grid[0]}C`;
  const firstVisible = mergedDrawOrder.find((id) => mergedChannels[id]?.visible) ?? mergedDrawOrder[0];

  const tab: TabState = {
    ...baseTab,
    id: `mos_multitemp_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
    fileName: `WCCA_MultiTemp_${params.device.meta.part_number}_${cornerTag}_${modeTag}_${tempRangeTag}.wcca`,
    channels: mergedChannels,
    drawOrder: mergedDrawOrder,
    activeChannelId: firstVisible,
    view: { startIndex: 0, endIndex: Math.max(1, maxSamples) },
    cursors: {
      ...baseTab.cursors,
      trackingChannel: firstVisible,
    },
    triggerConfig: {
      ...baseTab.triggerConfig,
      channelId: firstVisible,
    },
  };

  return { ok: true, tab, warnings };
}

