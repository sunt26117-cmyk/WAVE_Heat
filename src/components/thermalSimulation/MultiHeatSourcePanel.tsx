import {PathMatrix} from './PathMatrix';
import {library,validateLibrary} from '../../integration/thermalLibrary';
import {mapPaths,matrixModel} from '../../modules/thermalSimulation/core/pathMatrix';
import {BoardImport} from './BoardImport';
import {useThermalTask} from './useThermalTask';
import thermalLicense from '../../modules/thermalSimulation/core/numerics/TherMOS-LICENSE.txt?raw';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Copy,
  Cpu,
  Download,
  Gauge,
  Grid,
  Layers,
  Play,
  Plus,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { TabState } from '../../types/models';
import {
  THERMAL_CONTRACTS_SCHEMA_VERSION,
  TOPOLOGY_SOURCE_IDS,
  TOPOLOGY_SOURCE_LABELS,
  type AllowableDurationLookupResult,
  type AllowablePowerLookupResult,
  type CandidateThermalComparisonResult,
  type CoupledRcThermalModel,
  type DynoOperatingPointSnapshot,
  type ExtractedRcSlotPayload,
  type MultiSourceThermalModel,
  type PackageRcModel,
  type PowerTempModel,
  type RcStageSpec,
  type SourcePowerBinding,
  type SteadyMatrixThermalModel,
  type StepResponseThermalModel,
  type ThermalJob,
  type ThermalPowerStage,
  type ThermalResult,
  type ThermalSourceId,
  type ThermalTopologyId,
} from '../../contracts/thermalContracts';
import {
  buildMultiMosBatchScopeTab,
  buildThermalResultScopeTab,
  createDefaultCoupledRcModel,
  createReference4MosMatrixModel,
  DEFAULT_PACKAGE_RC_PRESETS,
  evaluatePowerAtTemp,
  extractMissionStageFromScopeChannels,
  parseSteadyMatrixText,
  parseThermalProject,
  serializeThermalProject,
  thermalSimHub,
  validateThermalJob,
  type MultiMosBatchSimulationResult,
} from '../../integration';
import { PackageRcModal } from './PackageRcModal';

export interface MultiHeatSourcePanelProps {
  getActiveScopeTab?: () => TabState | null;
  getDynoHandoffState?: () => { active: boolean; summary: string };
  onClearDynoHandoff?: () => void;
  onPushTabToScope: (tab: TabState) => void;
  onNotify: (msg: string, level?: 'info' | 'warn' | 'error') => void;
}

const TRACE_COLORS = ['#22d3ee', '#f59e0b', '#34d399', '#f472b6', '#a78bfa', '#fb7185', '#38bdf8', '#facc15'];
const POSITION_DASHES: Array<string | undefined> = [
  undefined,
  '7 3',
  '3 2.5',
  '9 3 2 3',
  '2 2',
  '12 3 3 3',
  '5 2 2 2 2 2',
  '10 4',
];
const POSITION_STYLE_LABELS = ['实线', '长虚线', '短虚线', '点划线', '密点线', '双点划', '短点划', '宽虚线'];

function createDefaultStages(
  sourceIds: readonly ThermalSourceId[],
  preset: 'pulse_cool' | 'feedback_long' | 'stall',
): ThermalPowerStage[] {
  const buildFixed = (val: number): Partial<Record<ThermalSourceId, number>> => {
    const out: Partial<Record<ThermalSourceId, number>> = {};
    for (const id of sourceIds) out[id] = val;
    return out;
  };
  const buildScale = (val: number): Partial<Record<ThermalSourceId, number>> => {
    const out: Partial<Record<ThermalSourceId, number>> = {};
    for (const id of sourceIds) out[id] = val;
    return out;
  };

  if (preset === 'feedback_long') {
    return [
      { id: 'st_heat', label: '持续负载加热', durationSec: 60, fixedPowerW: buildFixed(8), modelScale: buildScale(1.0) },
      { id: 'st_cool', label: '停机自然冷却', durationSec: 20, fixedPowerW: buildFixed(0), modelScale: buildScale(0) },
    ];
  }
  if (preset === 'stall') {
    const stallW: Partial<Record<ThermalSourceId, number>> = {};
    const stallS: Partial<Record<ThermalSourceId, number>> = {};
    sourceIds.forEach((id, idx) => {
      const heavy = idx < 2;
      stallW[id] = heavy ? 16 : 4;
      stallS[id] = heavy ? 1.8 : 0.45;
    });
    return [
      { id: 'st_stall', label: '堵转重相脉冲', durationSec: 10, fixedPowerW: stallW, modelScale: stallS },
      { id: 'st_cool', label: '堵转保护冷却', durationSec: 30, fixedPowerW: buildFixed(0), modelScale: buildScale(0) },
    ];
  }
  return [
    { id: 'st_1', label: '加热阶跃', durationSec: 5, fixedPowerW: buildFixed(10), modelScale: buildScale(1.0) },
    { id: 'st_2', label: '关断冷却', durationSec: 10, fixedPowerW: buildFixed(0), modelScale: buildScale(0) },
  ];
}

function createSteadyMatrixForTopology(topology: ThermalTopologyId): SteadyMatrixThermalModel {
  if (topology === 'full_bridge_4') {
    return createReference4MosMatrixModel('steady_matrix') as SteadyMatrixThermalModel;
  }
  const sourceIds = [...TOPOLOGY_SOURCE_IDS.foc_6];
  const padLabels = sourceIds.map((id) => TOPOLOGY_SOURCE_LABELS[id].defaultPad);
  const matrixKPerW = sourceIds.map((_, r) =>
    sourceIds.map((__, c) => {
      if (r === c) return 11.5;
      const phaseDist = Math.abs(Math.floor(r / 2) - Math.floor(c / 2));
      if (phaseDist === 0) return 2.4;
      if (phaseDist === 1) return 1.4;
      return 0.65;
    }),
  );
  return {
    id: 'default_foc6_steady_matrix',
    schemaVersion: THERMAL_CONTRACTS_SCHEMA_VERSION,
    revision: 1,
    createdAtIso: new Date().toISOString(),
    source: 'DefaultFoc6Preset',
    kind: 'steady_matrix',
    name: '六管 FOC 焊盘稳态热阻矩阵 Rθ (K/W)',
    topology: 'foc_6',
    sourceIds,
    padLabels,
    referencePlane: 'pad',
    matrixKPerW,
  };
}

function renderDualSvgCharts(result: ThermalResult, isJunctionPlaneOnly = false) {
  const { timeSec, sourceIds, tPadSeriesC, tJSeriesC, powerSeriesW } = result;
  if (timeSec.length < 2) return null;

  const hasAnyJunction = sourceIds.some((id) => Boolean(tJSeriesC[id]));
  const maxPowerLiftW = Math.max(
    0,
    ...result.summaries.map((s) => Math.max(0, s.pPeakW - s.pStartW)),
  );
  const tMin = timeSec[0];
  const tMax = Math.max(tMin + 1e-6, timeSec[timeSec.length - 1]);

  let yTMin = result.tAmbC;
  let yTMax = result.tAmbC + 5;
  for (const id of sourceIds) {
    const padArr = isJunctionPlaneOnly ? undefined : tPadSeriesC[id];
    if (padArr) {
      for (let i = 0; i < padArr.length; i++) {
        if (padArr[i] < yTMin) yTMin = padArr[i];
        if (padArr[i] > yTMax) yTMax = padArr[i];
      }
    }
    const jArr = tJSeriesC[id];
    if (jArr) {
      for (let i = 0; i < jArr.length; i++) {
        if (jArr[i] < yTMin) yTMin = jArr[i];
        if (jArr[i] > yTMax) yTMax = jArr[i];
      }
    }
  }
  const tPadMargin = Math.max(2, (yTMax - yTMin) * 0.1);
  yTMin = Math.floor(yTMin - tPadMargin * 0.25);
  yTMax = Math.ceil(yTMax + tPadMargin);

  let yPMax = 1;
  for (const id of sourceIds) {
    const pArr = powerSeriesW[id];
    if (pArr) {
      for (let i = 0; i < pArr.length; i++) {
        if (pArr[i] > yPMax) yPMax = pArr[i];
      }
    }
  }
  yPMax = Math.ceil(yPMax * 1.15);

  const W = 760;
  const H1 = 195;
  const H2 = 125;
  const padL = 48;
  const padR = 16;
  const padT = 14;
  const padB = 22;
  const plotW = W - padL - padR;

  const mapX = (t: number) => padL + ((t - tMin) / (tMax - tMin)) * plotW;
  const mapYT = (v: number) =>
    padT + (1 - (v - yTMin) / Math.max(1e-6, yTMax - yTMin)) * (H1 - padT - padB);
  const mapYP = (v: number) => padT + (1 - v / Math.max(1e-6, yPMax)) * (H2 - padT - padB);

  const buildPolyline = (ys: Float64Array, mapY: (v: number) => number): string => {
    const stride = Math.max(1, Math.floor(timeSec.length / 400));
    const pts: string[] = [];
    for (let i = 0; i < timeSec.length; i += stride) {
      pts.push(`${mapX(timeSec[i]).toFixed(1)},${mapY(ys[i]).toFixed(1)}`);
    }
    const last = timeSec.length - 1;
    if (last % stride !== 0) {
      pts.push(`${mapX(timeSec[last]).toFixed(1)},${mapY(ys[last]).toFixed(1)}`);
    }
    return pts.join(' ');
  };

  const tTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => tMin + f * (tMax - tMin));
  const yTTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => yTMin + f * (yTMax - yTMin));
  const yPTicks = [0, 0.5, 1].map((f) => f * yPMax);

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-fg-secondary px-1">
        <div className="flex flex-wrap items-center gap-3">
          {sourceIds.map((id, idx) => (
            <span key={id} className="inline-flex items-center gap-1">
              <span
                className="inline-block w-2.5 h-2 rounded-[1px]"
                style={{ backgroundColor: TRACE_COLORS[idx % TRACE_COLORS.length] }}
              />
              <span>{id}</span>
            </span>
          ))}
        </div>
        <span className="text-fg-muted">
          {isJunctionPlaneOnly
            ? '实线 = 结温 Tj（结温参考面矩阵）'
            : hasAnyJunction
              ? '实线 = 结温 Tj · 虚线 = 焊盘 Tpad'
              : '实线 = 焊盘 Tpad（未配 4阶结模型）'}
        </span>
      </div>

      <div className="bg-stage border border-line rounded-xs p-1.5">
        <div className="text-[10px] font-mono text-fg-muted px-1 mb-0.5">
          温升响应曲线 (°C) vs 时间 (s)
        </div>
        <svg viewBox={`0 0 ${W} ${H1}`} className="w-full h-[195px] block">
          {yTTicks.map((val, idx) => {
            const y = mapYT(val);
            return (
              <g key={idx}>
                <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="currentColor" strokeOpacity={0.12} strokeDasharray="3 3" />
                <text x={padL - 5} y={y + 3} textAnchor="end" fontSize="9.5" fill="currentColor" fillOpacity={0.6} fontFamily="monospace">
                  {val.toFixed(0)}°
                </text>
              </g>
            );
          })}
          {tTicks.map((tv, idx) => {
            const x = mapX(tv);
            return (
              <g key={idx}>
                <line x1={x} y1={padT} x2={x} y2={H1 - padB} stroke="currentColor" strokeOpacity={0.08} />
                <text x={x} y={H1 - 6} textAnchor="middle" fontSize="9.5" fill="currentColor" fillOpacity={0.6} fontFamily="monospace">
                  {tv.toFixed(1)}s
                </text>
              </g>
            );
          })}
          {sourceIds.map((id, idx) => {
            const color = TRACE_COLORS[idx % TRACE_COLORS.length];
            const padY = isJunctionPlaneOnly ? undefined : tPadSeriesC[id];
            const jY = tJSeriesC[id];
            return (
              <g key={id}>
                {padY && (
                  <polyline
                    fill="none"
                    stroke={color}
                    strokeWidth={jY ? 1.4 : 2}
                    strokeDasharray={jY ? '4 3' : undefined}
                    strokeOpacity={jY ? 0.72 : 0.95}
                    points={buildPolyline(padY, mapYT)}
                  />
                )}
                {jY && (
                  <polyline
                    fill="none"
                    stroke={color}
                    strokeWidth={2.1}
                    points={buildPolyline(jY, mapYT)}
                  />
                )}
              </g>
            );
          })}
        </svg>
      </div>

      <div className="bg-stage border border-line rounded-xs p-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-fg-muted px-1 mb-0.5">
          <span>实时功耗注入 P(t) (W) — 开启电热闭环时随结温动态更新</span>
          {maxPowerLiftW > 0.01 && (
            <span className="text-amber-300 font-semibold tabular-nums">
              闭环温升功耗抬升：+{maxPowerLiftW.toFixed(2)} W
            </span>
          )}
        </div>
        <svg viewBox={`0 0 ${W} ${H2}`} className="w-full h-[125px] block">
          {yPTicks.map((val, idx) => {
            const y = mapYP(val);
            return (
              <g key={idx}>
                <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="currentColor" strokeOpacity={0.12} strokeDasharray="3 3" />
                <text x={padL - 5} y={y + 3} textAnchor="end" fontSize="9.5" fill="currentColor" fillOpacity={0.6} fontFamily="monospace">
                  {val.toFixed(1)}W
                </text>
              </g>
            );
          })}
          {tTicks.map((tv, idx) => {
            const x = mapX(tv);
            return (
              <text key={idx} x={x} y={H2 - 6} textAnchor="middle" fontSize="9.5" fill="currentColor" fillOpacity={0.6} fontFamily="monospace">
                {tv.toFixed(1)}s
              </text>
            );
          })}
          {sourceIds.map((id, idx) => {
            const color = TRACE_COLORS[idx % TRACE_COLORS.length];
            const py = powerSeriesW[id];
            if (!py) return null;
            return (
              <polyline
                key={id}
                fill="none"
                stroke={color}
                strokeWidth={1.7}
                points={buildPolyline(py, mapYP)}
              />
            );
          })}
        </svg>
      </div>
    </div>
  );
}

function renderMultiMosBatchCharts(
  batch: MultiMosBatchSimulationResult,
  isJunctionPlaneOnly: boolean,
  hiddenMosIds: Set<string>,
  onToggleMos: (id: string) => void,
  focusPosId: ThermalSourceId | 'ALL',
  onChangeFocusPos: (pos: ThermalSourceId | 'ALL') => void,
) {
  const validRuns = batch.runs.filter((r) => r.result.valid);
  if (validRuns.length === 0) return null;
  const visibleRuns = validRuns.filter((r) => !hiddenMosIds.has(r.candidateId));
  const activeRuns = visibleRuns.length > 0 ? visibleRuns : validRuns;
  const sourceIds = validRuns[0].result.sourceIds;
  const visiblePosIds = focusPosId === 'ALL' ? sourceIds : sourceIds.filter((s) => s === focusPosId);

  const W = 720;
  const H1 = 210;
  const H2 = 135;
  const padL = 48;
  const padR = 16;
  const padT = 14;
  const padB = 24;

  let tMin = Infinity;
  let tMax = -Infinity;
  let yTMin = Infinity;
  let yTMax = -Infinity;
  let yPMax = 0.5;
  let hasAnyJunction = false;

  for (const run of activeRuns) {
    const res = run.result;
    if (res.timeSec.length >= 2) {
      tMin = Math.min(tMin, res.timeSec[0]);
      tMax = Math.max(tMax, res.timeSec[res.timeSec.length - 1]);
    }
    yTMin = Math.min(yTMin, res.tAmbC);
    yTMax = Math.max(yTMax, res.tAmbC + 10);
    for (const sid of visiblePosIds) {
      const jArr = res.tJSeriesC[sid];
      const pArr = res.tPadSeriesC[sid];
      const tempArr = jArr ?? pArr;
      if (jArr) hasAnyJunction = true;
      if (tempArr) {
        for (let k = 0; k < tempArr.length; k++) {
          if (tempArr[k] < yTMin) yTMin = tempArr[k];
          if (tempArr[k] > yTMax) yTMax = tempArr[k];
        }
      }
      const pw = res.powerSeriesW[sid];
      if (pw) {
        for (let k = 0; k < pw.length; k++) {
          if (pw[k] > yPMax) yPMax = pw[k];
        }
      }
    }
  }
  if (!Number.isFinite(tMin) || !Number.isFinite(tMax) || tMax <= tMin) {
    tMin = 0;
    tMax = 1;
  }
  const yTSpan = Math.max(5, yTMax - yTMin);
  yTMin = Math.floor(yTMin - yTSpan * 0.05);
  yTMax = Math.ceil(yTMax + yTSpan * 0.08);
  yPMax *= 1.14;

  const mapX = (t: number) => padL + ((t - tMin) / Math.max(1e-12, tMax - tMin)) * (W - padL - padR);
  const mapYT = (v: number) =>
    padT + (1 - (v - yTMin) / Math.max(1e-6, yTMax - yTMin)) * (H1 - padT - padB);
  const mapYP = (v: number) => padT + (1 - v / Math.max(1e-6, yPMax)) * (H2 - padT - padB);

  const buildPolyline = (timeSec: Float64Array, ys: Float64Array, mapY: (v: number) => number): string => {
    const stride = Math.max(1, Math.floor(timeSec.length / 400));
    const pts: string[] = [];
    for (let i = 0; i < timeSec.length; i += stride) {
      pts.push(`${mapX(timeSec[i]).toFixed(1)},${mapY(ys[i]).toFixed(1)}`);
    }
    const last = timeSec.length - 1;
    if (last >= 0 && last % stride !== 0) {
      pts.push(`${mapX(timeSec[last]).toFixed(1)},${mapY(ys[last]).toFixed(1)}`);
    }
    return pts.join(' ');
  };

  const tTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => tMin + f * (tMax - tMin));
  const yTTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => yTMin + f * (yTMax - yTMin));
  const yPTicks = [0, 0.5, 1].map((f) => f * yPMax);
  const sweptSet = new Set(batch.sweptSourceIds);

  return (
    <div className="space-y-2">
      {/* MOS Color Legend (same color = same MOS across all positions) */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px] font-mono px-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-fg-muted font-sans">MOS 配色（同 MOS 全管位同色，点击显隐）：</span>
          {validRuns.map((run) => {
            const hidden = hiddenMosIds.has(run.candidateId);
            const name = run.devicePartNumber || run.label;
            return (
              <button
                key={run.candidateId}
                type="button"
                onClick={() => onToggleMos(run.candidateId)}
                className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-xs border cursor-pointer transition-opacity ${
                  hidden
                    ? 'bg-panel border-line text-fg-muted opacity-45 line-through'
                    : 'bg-panel border-line-strong text-fg'
                }`}
              >
                <span className="inline-block w-3 h-1.5 rounded-[1px]" style={{ backgroundColor: run.color }} />
                <span>{name}</span>
                <span className="text-[9.5px] text-fg-muted">{run.result.hotspotTempC.toFixed(1)}°C</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Position Dash Legend & Filter */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-fg-secondary px-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-fg-muted font-sans">管位线型筛选：</span>
          <button
            type="button"
            onClick={() => onChangeFocusPos('ALL')}
            className={`px-1.5 py-0.5 rounded-xs border cursor-pointer ${
              focusPosId === 'ALL'
                ? 'bg-accent text-accent-fg border-accent font-semibold'
                : 'bg-panel border-line text-fg-secondary hover:text-fg'
            }`}
          >
            全部 ({sourceIds.length})
          </button>
          {sourceIds.map((sid, idx) => {
            const isFixed = !sweptSet.has(sid);
            const styleLabel = POSITION_STYLE_LABELS[idx % POSITION_STYLE_LABELS.length];
            return (
              <button
                key={sid}
                type="button"
                onClick={() => onChangeFocusPos(focusPosId === sid ? 'ALL' : sid)}
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-xs border cursor-pointer ${
                  focusPosId === sid
                    ? 'bg-accent text-accent-fg border-accent font-semibold'
                    : 'bg-panel border-line text-fg-secondary hover:text-fg'
                }`}
              >
                <span>{sid}</span>
                <span className="text-[9px] opacity-75">
                  {styleLabel}
                  {isFixed ? '·固定W' : ''}
                </span>
              </button>
            );
          })}
        </div>
        <span className="text-fg-muted">
          {isJunctionPlaneOnly
            ? '曲线 = 结温 Tj'
            : hasAnyJunction
              ? '曲线 = 结温 Tj（无封装位显示 Tpad）'
              : '曲线 = 焊盘 Tpad'}
        </span>
      </div>

      <div className="bg-stage border border-line rounded-xs p-1.5">
        <div className="text-[10px] font-mono text-fg-muted px-1 mb-0.5">
          多 MOS 对比温升响应曲线 (°C) vs 时间 (s) — 同色为同一 MOS 的各管位波形
        </div>
        <svg viewBox={`0 0 ${W} ${H1}`} className="w-full h-[210px] block">
          {yTTicks.map((val, idx) => {
            const y = mapYT(val);
            return (
              <g key={idx}>
                <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="currentColor" strokeOpacity={0.12} strokeDasharray="3 3" />
                <text x={padL - 5} y={y + 3} textAnchor="end" fontSize="9.5" fill="currentColor" fillOpacity={0.6} fontFamily="monospace">
                  {val.toFixed(0)}°
                </text>
              </g>
            );
          })}
          {tTicks.map((tv, idx) => {
            const x = mapX(tv);
            return (
              <g key={idx}>
                <line x1={x} y1={padT} x2={x} y2={H1 - padB} stroke="currentColor" strokeOpacity={0.08} />
                <text x={x} y={H1 - 6} textAnchor="middle" fontSize="9.5" fill="currentColor" fillOpacity={0.6} fontFamily="monospace">
                  {tv.toFixed(1)}s
                </text>
              </g>
            );
          })}
          {activeRuns.map((run) => {
            const res = run.result;
            return (
              <g key={run.candidateId}>
                {visiblePosIds.map((sid) => {
                  const posIdx = sourceIds.indexOf(sid);
                  const arr = res.tJSeriesC[sid] ?? res.tPadSeriesC[sid];
                  if (!arr || res.timeSec.length < 2) return null;
                  const dash = POSITION_DASHES[posIdx % POSITION_DASHES.length];
                  return (
                    <polyline
                      key={`${run.candidateId}_${sid}`}
                      fill="none"
                      stroke={run.color}
                      strokeWidth={posIdx === 0 || focusPosId === sid ? 2.1 : 1.55}
                      strokeDasharray={dash}
                      strokeOpacity={posIdx === 0 || focusPosId === sid ? 0.96 : 0.82}
                      points={buildPolyline(res.timeSec, arr, mapYT)}
                    >
                      <title>{`${run.devicePartNumber || run.label} · ${sid}`}</title>
                    </polyline>
                  );
                })}
              </g>
            );
          })}
        </svg>
      </div>

      <div className="bg-stage border border-line rounded-xs p-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-fg-muted px-1 mb-0.5">
          <span>多 MOS 对比实时功耗注入 P(t) (W) — 手动固定功耗管位在各 MOS 曲线中完全重合</span>
          {batch.fixedSourceIds.length > 0 && (
            <span className="text-fg-secondary">
              固定功耗位：{batch.fixedSourceIds.join(', ')}
            </span>
          )}
        </div>
        <svg viewBox={`0 0 ${W} ${H2}`} className="w-full h-[135px] block">
          {yPTicks.map((val, idx) => {
            const y = mapYP(val);
            return (
              <g key={idx}>
                <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="currentColor" strokeOpacity={0.12} strokeDasharray="3 3" />
                <text x={padL - 5} y={y + 3} textAnchor="end" fontSize="9.5" fill="currentColor" fillOpacity={0.6} fontFamily="monospace">
                  {val.toFixed(1)}W
                </text>
              </g>
            );
          })}
          {tTicks.map((tv, idx) => {
            const x = mapX(tv);
            return (
              <text key={idx} x={x} y={H2 - 6} textAnchor="middle" fontSize="9.5" fill="currentColor" fillOpacity={0.6} fontFamily="monospace">
                {tv.toFixed(1)}s
              </text>
            );
          })}
          {activeRuns.map((run) => {
            const res = run.result;
            return (
              <g key={`p_${run.candidateId}`}>
                {visiblePosIds.map((sid) => {
                  const posIdx = sourceIds.indexOf(sid);
                  const py = res.powerSeriesW[sid];
                  if (!py || res.timeSec.length < 2) return null;
                  const dash = POSITION_DASHES[posIdx % POSITION_DASHES.length];
                  return (
                    <polyline
                      key={`p_${run.candidateId}_${sid}`}
                      fill="none"
                      stroke={run.color}
                      strokeWidth={1.65}
                      strokeDasharray={dash}
                      strokeOpacity={0.88}
                      points={buildPolyline(res.timeSec, py, mapYP)}
                    >
                      <title>{`${run.devicePartNumber || run.label} · ${sid} P(t)`}</title>
                    </polyline>
                  );
                })}
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

export const MultiHeatSourcePanel: React.FC<MultiHeatSourcePanelProps> = ({
  getActiveScopeTab,
  getDynoHandoffState,
  onClearDynoHandoff,
  onPushTabToScope,
  onNotify,
}) => {
  const projectFileInputRef = useRef<HTMLInputElement>(null);
  const projectRevision = useRef(thermalSimHub.getSnapshot().projectRevision);
  const [powerModels, setPowerModels] = useState<PowerTempModel[]>(
    () => thermalSimHub.getSnapshot().powerModels,
  );
  const [extractedRcSlots, setExtractedRcSlots] = useState<ExtractedRcSlotPayload[]>(
    () => thermalSimHub.getSnapshot().extractedRcSlots,
  );
  const [latestDynoOp, setLatestDynoOp] = useState<DynoOperatingPointSnapshot | null>(
    () => thermalSimHub.getSnapshot().latestDynoOperatingPoint,
  );
  const [dynoHandoff, setDynoHandoff] = useState<{ active: boolean; summary: string }>(
    () => getDynoHandoffState?.() ?? { active: false, summary: '' },
  );

  useEffect(() => {
    return thermalSimHub.subscribe((snap) => {
      if (projectRevision.current !== snap.projectRevision) {
        projectRevision.current=snap.projectRevision;
        // Keep user-authored tasks and board data. A missing model must fail
        // validation until the user rebinds or explicitly chooses fixed watts.
        setBulkPowerModelId(''); setResult(null);
        setMultiMosCompareEnabled(false);
        onNotify('已切换工程，原功率快照已隔离，请核对功率绑定、板级任务和封装。','warn');
      }
      setPowerModels(snap.powerModels);
      setExtractedRcSlots(snap.extractedRcSlots);
      setLatestDynoOp(snap.latestDynoOperatingPoint);
      if (snap.powerPushSeq !== lastSeenPushSeqRef.current) {
        lastSeenPushSeqRef.current = snap.powerPushSeq;
        if (snap.lastPowerPushKind === 'batch' && snap.lastPowerBatchModelIds.length >= 2) {
          setSelectedCompareModelIds(snap.lastPowerBatchModelIds);
          setMultiMosCompareEnabled(true);
        } else {
          // One-by-one single MOS push: never hijack per-position mixed-MOS simulation.
          setMultiMosCompareEnabled(false);
        }
      }
    });
  }, []);

  useEffect(() => {
    const syncDyno = () => {
      setDynoHandoff(getDynoHandoffState?.() ?? { active: false, summary: '' });
    };
    syncDyno();
    window.addEventListener('wvp-dyno-handoff-change', syncDyno);
    return () => window.removeEventListener('wvp-dyno-handoff-change', syncDyno);
  }, [getDynoHandoffState]);

  const [topology, setTopology] = useState<ThermalTopologyId>('full_bridge_4');
  const [modelKind, setModelKind] = useState<'rc_network' | 'step_response' | 'steady_matrix'>('rc_network');
  const [rcModel, setRcModel] = useState<CoupledRcThermalModel>(() =>
    createDefaultCoupledRcModel('full_bridge_4'),
  );
  const [steadyModel, setSteadyModel] = useState<SteadyMatrixThermalModel>(() =>
    createSteadyMatrixForTopology('full_bridge_4'),
  );
  const [stepModel, setStepModel] = useState<StepResponseThermalModel>(
    () => createReference4MosMatrixModel('step_response') as StepResponseThermalModel,
  );

  const activeModel: MultiSourceThermalModel =
    modelKind === 'rc_network'
      ? rcModel
      : modelKind === 'steady_matrix'
        ? steadyModel
        : stepModel;

  const sourceIds = activeModel.sourceIds;

  const [mode, setMode] = useState<'transient' | 'steady'>('transient');
  const [tAmbC, setTAmbC] = useState<number>(25);
  const [savedOptions,setSavedOptions]=useState<Partial<ThermalJob['options']>>({});
  const [cycles, setCycles] = useState<number>(1);
  const [enableElectroThermalFeedback, setEnableElectroThermalFeedback] = useState<boolean>(true);
  const [tempLimitsC, setTempLimitsC] = useState<Partial<Record<ThermalSourceId, number>>>({});
  const [powerBindings, setPowerBindings] = useState<Partial<Record<ThermalSourceId, string>>>({});
  const [packageModels, setPackageModels] = useState<Partial<Record<ThermalSourceId, PackageRcModel | null>>>({});
  const [stages, setStages] = useState<ThermalPowerStage[]>(() =>
    createDefaultStages(TOPOLOGY_SOURCE_IDS.full_bridge_4, 'pulse_cool'),
  );

  const [showMatrixEditor, setShowMatrixEditor] = useState<boolean>(false);
  const [matrixPasteText, setMatrixPasteText] = useState<string>('');
  const [rcAssignTargetId, setRcAssignTargetId] = useState<ThermalSourceId>('Q1');
  const [bulkPowerModelId, setBulkPowerModelId] = useState<string>('');
  const [pkgModalOpen, setPkgModalOpen] = useState<boolean>(false);
  const [pkgModalTarget, setPkgModalTarget] = useState<ThermalSourceId | 'ALL'>('ALL');

  const [allocation,setAllocation]=useState<import('../../integration/reconciliation').ScopeAllocation>('mapped');
  const [powerChannel,setPowerChannel]=useState('');
  const [result, setResult] = useState<ThermalResult | null>(null);
  const [batchResult, setBatchResult] = useState<MultiMosBatchSimulationResult | null>(null);
  const [batchHiddenMosIds, setBatchHiddenMosIds] = useState<Set<string>>(() => new Set());
  const [batchFocusPosId, setBatchFocusPosId] = useState<ThermalSourceId | 'ALL'>('ALL');
  const [multiMosCompareEnabled, setMultiMosCompareEnabled] = useState<boolean>(() => {
    const s = thermalSimHub.getSnapshot();
    return s.lastPowerPushKind === 'batch' && s.lastPowerBatchModelIds.length >= 2;
  });
  const [selectedCompareModelIds, setSelectedCompareModelIds] = useState<string[]>(() => {
    const s = thermalSimHub.getSnapshot();
    return s.lastPowerPushKind === 'batch' && s.lastPowerBatchModelIds.length >= 2
      ? s.lastPowerBatchModelIds
      : s.powerModels.map((m) => m.id);
  });
  const lastSeenPushSeqRef = useRef<number>(thermalSimHub.getSnapshot().powerPushSeq);
  const prevPowerModelIdsRef = useRef<string[]>(
    thermalSimHub.getSnapshot().powerModels.map((m) => m.id),
  );
  const [solveMs, setSolveMs] = useState<number>(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Phase 2 advanced analysis states
  const [showAdvancedTools, setShowAdvancedTools] = useState<boolean>(false);
  const [advancedTab, setAdvancedTab] = useState<'compare' | 'allowable'>('compare');
  const [compareResult, setCompareResult] = useState<CandidateThermalComparisonResult | null>(null);
  const [targetLimitC, setTargetLimitC] = useState<number>(150);
  const [allowablePowerRes, setAllowablePowerRes] = useState<AllowablePowerLookupResult | null>(null);
  const [allowableDurRes, setAllowableDurRes] = useState<AllowableDurationLookupResult | null>(null);

  useEffect(() => {
    if (sourceIds.length > 0 && !sourceIds.includes(rcAssignTargetId)) {
      setRcAssignTargetId(sourceIds[0]);
    }
  }, [sourceIds, rcAssignTargetId]);

  useEffect(() => {
    if (powerModels.length > 0 && (!bulkPowerModelId || !powerModels.some((m) => m.id === bulkPowerModelId))) {
      setBulkPowerModelId(powerModels[0].id);
    }
    const prevIds = new Set(prevPowerModelIdsRef.current);
    const currentIds = powerModels.map((m) => m.id);
    const newlyAdded = currentIds.filter((id) => !prevIds.has(id));
    setSelectedCompareModelIds((prev) => {
      const kept = prev.filter((id) => currentIds.includes(id));
      const merged = [...kept, ...newlyAdded.filter((id) => !kept.includes(id))];
      return merged.length > 0 ? merged : currentIds;
    });
    if (currentIds.length < 2) {
      setMultiMosCompareEnabled(false);
    }
    prevPowerModelIdsRef.current = currentIds;
  }, [powerModels, bulkPowerModelId]);

  const activeCompareModels = useMemo(
    () => powerModels.filter((m) => selectedCompareModelIds.includes(m.id)),
    [powerModels, selectedCompareModelIds],
  );
  const isMultiMosBatchActive = multiMosCompareEnabled && activeCompareModels.length >= 2;

  const effectiveMode: 'transient' | 'steady' =
    modelKind === 'steady_matrix' ? 'steady' : mode;

  const {run,cancel,busy}=useThermalTask(setErrorMsg);
  // Never let a failed or changed job publish a previous result.
  React.useLayoutEffect(()=>{
    cancel();
    setResult(null);
    setBatchResult(null);
    setBatchHiddenMosIds(new Set());
    setBatchFocusPosId('ALL');
    setCompareResult(null);
    setAllowablePowerRes(null);
    setAllowableDurRes(null);
    setErrorMsg(null);
  },[activeModel, packageModels, powerBindings, powerModels, stages, effectiveMode,
    tAmbC, cycles, enableElectroThermalFeedback, tempLimitsC, multiMosCompareEnabled, selectedCompareModelIds]);
  React.useLayoutEffect(()=>{cancel();setAllowablePowerRes(null); setAllowableDurRes(null);},[targetLimitC,cancel]);

  const activatePaths=(model:StepResponseThermalModel)=>{
    const entering=topology!=='matrix';
    setStepModel(model);setModelKind('step_response');setTopology('matrix');setShowMatrixEditor(true);
    if(entering){setAllocation('mapped');setMode('transient')}
    if(entering && topology==='foc_6'){
      setPowerBindings({});setPackageModels({});setTempLimitsC({});
      setStages(createDefaultStages(model.sourceIds,'pulse_cool'));
      onNotify('独立矩阵使用 Q 编号，请重新绑定 FOC 功率与封装。','warn');
    }else if(model.sourceIds.join()!==sourceIds.join()){
      setStages(prev=>prev.map(s=>({...s,fixedPowerW:Object.fromEntries(model.sourceIds.map(id=>[id,s.fixedPowerW[id]??0]))})));
    }
  };
  useEffect(()=>{
    const receive=()=>{
      const batch=library.pending;if(!batch)return;
      library.pending=undefined;
      try{
        const previous=topology==='matrix'?stepModel:undefined;
        const {paths,size}=mapPaths(batch,previous?.paths);
        const n=Math.max(size,previous?.sourceIds.length??0);
        const nextModel = matrixModel(paths,n,previous?.padLabels??[]);
        activatePaths(nextModel);
        const hasExistingPkg = nextModel.sourceIds.some((id) => Boolean(packageModels[id]));
        if (nextModel.referencePlane === 'junction' && hasExistingPkg) {
          onNotify(
            `已映射 ${batch.length} 条热路径（${n}×${n}，结温参考面）。检测到已挂接 4 阶封装 RC，可在左侧一键切换为「焊盘参考面」或清空封装。`,
            'warn',
          );
        } else {
          onNotify(
            `已映射 ${batch.length} 条热路径，矩阵 ${n}×${n}（参考面：${nextModel.referencePlane === 'pad' ? '焊盘 Pad' : '结温 Junction'}）。`,
            'info',
          );
        }
      }catch(e){onNotify(String(e),'error')}
    };
    receive();
    window.addEventListener('wave-rc-push',receive);
    return ()=>window.removeEventListener('wave-rc-push',receive);
  },[stepModel,topology,sourceIds,packageModels]);

  const handleTopologyChange = (nextTopo: ThermalTopologyId) => {
    if (nextTopo === topology) return;
    if(topology==='matrix'){
      if(!confirm('切换拓扑将重置当前独立矩阵与功率阶段，请确认已导出需要保留的工程。'))return;
      setStepModel(createReference4MosMatrixModel('step_response') as StepResponseThermalModel);
      setModelKind('rc_network');
    }
    setAllocation('mapped');
    setSavedOptions({});
    setTopology(nextTopo);
    const nextRc = createDefaultCoupledRcModel(nextTopo);
    const nextSteady = createSteadyMatrixForTopology(nextTopo);
    setRcModel(nextRc);
    setSteadyModel(nextSteady);
    if (modelKind === 'step_response' && nextTopo === 'foc_6') {
      setModelKind('rc_network');
    }
    setPowerBindings({});
    setPackageModels({});
    setTempLimitsC({});
    setStages(createDefaultStages(nextRc.sourceIds, 'pulse_cool'));
    setResult(null);
    setErrorMsg(null);
  };

  const handleModelKindChange = (nextKind: 'rc_network' | 'step_response' | 'steady_matrix') => {
    if (nextKind==='step_response' && topology!=='full_bridge_4') return;
    if (nextKind==='step_response' && !stepModel.plateauVerified) setMode('transient');
    setModelKind(nextKind);
    if (nextKind === 'steady_matrix') setMode('steady');
    setResult(null);
    setErrorMsg(null);
  };

  const handleBindPowerToAll = () => {
    if (!bulkPowerModelId) {
      onNotify('请先在损耗页（纯功率波形或分项）或 MOS 选型台推送 P(T) 模型。', 'warn');
      return;
    }
    const nextBindings: Partial<Record<ThermalSourceId, string>> = {};
    for (const id of sourceIds) nextBindings[id] = bulkPowerModelId;
    setPowerBindings(nextBindings);
    const pm = powerModels.find((m) => m.id === bulkPowerModelId);
    onNotify(`已将「${pm?.name || 'P(T) 模型'}」一键绑定至全部 ${sourceIds.length} 颗 MOS。`, 'info');
  };

  const handleBindPowerToOne = (srcId: ThermalSourceId, modelId: string) => {
    setPowerBindings((prev) => {
      const copy = { ...prev };
      if (!modelId) delete copy[srcId];
      else copy[srcId] = modelId;
      return copy;
    });
  };

  const handleApplyExtractedRcSlot = (slot: ExtractedRcSlotPayload, applyAll: boolean) => {
    if (modelKind !== 'rc_network') setModelKind('rc_network');
    const clonedStages: RcStageSpec[] = slot.cauerStages.map((s) => ({
      r: s.r,
      c: s.c,
      label: s.label,
    }));
    setRcModel((prev) => {
      const nextLadders: Record<string, RcStageSpec[]> = { ...prev.padToAmbientLadders };
      if (applyAll) {
        for (const id of prev.sourceIds) {
          nextLadders[id] = clonedStages.map((s) => ({ ...s }));
        }
      } else if (prev.sourceIds.includes(rcAssignTargetId)) {
        nextLadders[rcAssignTargetId] = clonedStages;
      }
      return {
        ...prev,
        name: applyAll
          ? `${prev.topology === 'foc_6' ? '六管 FOC' : '四管全桥'} 实测耦合 RC（${slot.label}）`
          : prev.name,
        referencePlane: slot.thermalPathMode === 'pad_ambient' ? 'pad' : 'junction',
        padToAmbientLadders: nextLadders,
      };
    });
    onNotify(
      applyAll
        ? `已将热阻页「${slot.label}」填入全部 ${rcModel.sourceIds.length} 个焊盘 RC 梯形网络。`
        : `已将热阻页「${slot.label}」填入 ${rcAssignTargetId} 焊盘 RC 梯形网络。`,
      'info',
    );
  };

  const handleSwitchActiveModelPlane = (nextPlane: 'pad' | 'junction') => {
    if (activeModel.referencePlane === nextPlane) return;
    if (topology === 'matrix' && stepModel.paths) {
      const nextPaths = Object.fromEntries(
        Object.entries(stepModel.paths).map(([k, p]) => [k, { ...p, plane: nextPlane }]),
      );
      setStepModel(matrixModel(nextPaths, stepModel.sourceIds.length, stepModel.padLabels));
    } else if (modelKind === 'rc_network') {
      setRcModel((prev) => ({ ...prev, referencePlane: nextPlane }));
    } else if (modelKind === 'steady_matrix') {
      setSteadyModel((prev) => ({ ...prev, referencePlane: nextPlane }));
    } else {
      setStepModel((prev) => ({ ...prev, referencePlane: nextPlane }));
    }
    setErrorMsg(null);
    onNotify(
      nextPlane === 'pad'
        ? '已将当前热模型参考面切换为「焊盘 Pad」，现在可串联 4 阶结→焊盘 RC 同时查看 T_pad 与 T_j。'
        : '已将当前热模型参考面切换为「结温 Junction」（直接求解 T_j）。',
      'info',
    );
  };

  const handleClearAllPackageModels = () => {
    setPackageModels({});
    setErrorMsg(null);
    onNotify('已清空全部 4 阶结→焊盘封装模型。', 'info');
  };

  const handleClearThermalRcPush = () => {
    const hadSlots = extractedRcSlots.length > 0;
    const hadMatrixPaths = topology === 'matrix' && Object.keys(stepModel.paths ?? {}).length > 0;
    thermalSimHub.clearExtractedRcSlots();
    library.pending = undefined;
    if (hadMatrixPaths) {
      setStepModel(matrixModel({}, stepModel.sourceIds.length, stepModel.padLabels));
    }
    if (topology !== 'matrix' && modelKind === 'rc_network' && rcModel.name.includes('实测耦合 RC')) {
      setRcModel(createDefaultCoupledRcModel(topology));
    }
    setResult(null);
    setErrorMsg(null);
    onNotify(
      hadSlots || hadMatrixPaths
        ? '已清除来自「1. 热阻反演」页推送的实测 RC 模型与矩阵路径。'
        : '已重置热阻推送缓存。',
      'info',
    );
  };

  const handleClearPowerModelPush = () => {
    thermalSimHub.clearPowerModels();
    setPowerBindings({});
    setBulkPowerModelId('');
    setCompareResult(null);
    setResult(null);
    setBatchResult(null);
    setErrorMsg(null);
    onNotify('已清除来自「4. 多温损耗建模」/「MOS 选型台」推送的全部 P(T) 功耗模型并恢复固定功耗输入。', 'info');
  };

  const handleRemoveSinglePowerModel = (modelId: string) => {
    if (!modelId) return;
    thermalSimHub.removePowerModel(modelId);
    setPowerBindings((prev) => {
      const next = { ...prev };
      for (const k of Object.keys(next) as ThermalSourceId[]) {
        if (next[k] === modelId) delete next[k];
      }
      return next;
    });
    if (bulkPowerModelId === modelId) setBulkPowerModelId('');
    onNotify('已移除选中的 P(T) 功耗模型。', 'info');
  };

  const handleClearDynoPush = () => {
    thermalSimHub.clearDynoOperatingPoint();
    onClearDynoHandoff?.();
    setDynoHandoff({ active: false, summary: '' });
    onNotify('已清除来自「FOC 测功台」推送的工况与快照数据。', 'info');
  };

  const handleApplyQuickPackagePreset = () => {
    if (activeModel.referencePlane !== 'pad') {
      handleSwitchActiveModelPlane('pad');
    }
    const preset = DEFAULT_PACKAGE_RC_PRESETS[0];
    const next: Partial<Record<ThermalSourceId, PackageRcModel>> = {};
    for (const id of sourceIds) next[id] = preset;
    setPackageModels(next);
    onNotify(`已一键为全部 ${sourceIds.length} 颗 MOS 载入默认 4阶 Cauer 结→焊盘模型 (${preset.name})。`, 'info');
  };

  const handleParseSteadyMatrix = () => {
    if (!matrixPasteText.trim()) return;
    const parsed = parseSteadyMatrixText(
      matrixPasteText,
      topology,
      `导入 ${sourceIds.length}×${sourceIds.length} 焊盘稳态矩阵 Rθ`,
    );
    if (!parsed.ok || !parsed.model) {
      onNotify(`矩阵解析失败：${parsed.error || '格式无效'}`, 'error');
      return;
    }
    setSteadyModel(parsed.model);
    onNotify(`已导入 ${parsed.model.sourceIds.length}×${parsed.model.sourceIds.length} 稳态热阻矩阵。`, 'info');
  };

  // Preserve explicit scales (including cooling). Only derive missing scales
  // from fixed watts when a reference model is available.
  const stageScale = (stage: ThermalPowerStage, id: ThermalSourceId) => {
    const scale = stage.modelScale?.[id];
    if (scale !== undefined) return scale;
    const watts = stage.fixedPowerW[id];
    if (watts === 0) return 0;
    const reference = powerModels.find(m => m.id === powerBindings[id]);
    if (!reference || watts === undefined) return undefined;
    const baseWatts = evaluatePowerAtTemp(reference, tAmbC).powerW;
    return baseWatts > 0 ? watts / baseWatts : Number.NaN;
  };

  const buildCurrentThermalJob = (jobIdPrefix = 'job'): ThermalJob => {
    const sourceBindings: Record<string, SourcePowerBinding> = {};
    for (const id of sourceIds) {
      const pid = powerBindings[id];
      const pm = pid ? powerModels.find((m) => m.id === pid) : undefined;
      sourceBindings[id] = {
        sourceId: id,
        mode: pid ? 'temp_model' : 'fixed',
        powerModel: pm ?? null,
        tempLimitC: tempLimitsC[id] ?? 150,
      };
    }
    return {
      jobId: `${jobIdPrefix}_${Date.now()}`,
      model: activeModel,
      packageModels,
      sourceBindings,
      stages: stages.map(st=>({...st,modelScale:Object.fromEntries(sourceIds.map(id=>
        [id, powerBindings[id] ? (stageScale(st, id) ?? Number.NaN) : st.modelScale?.[id]]))})),
      options: {
        ...savedOptions,
        mode: effectiveMode,
        tAmbC,
        cycles: effectiveMode === 'steady' ? 1 : Math.max(1, Math.round(cycles)),
        enableElectroThermalFeedback,
      },
    };
  };

  const handleRunSimulation = async () => {
    setResult(null);
    setBatchResult(null);
    setErrorMsg(null);
    const job = buildCurrentThermalJob('job');
    const sweptSourceIds = sourceIds.filter((id) => Boolean(powerBindings[id]));

    if (isMultiMosBatchActive && sweptSourceIds.length > 0) {
      const candidates = activeCompareModels.map((m, idx) => ({
        id: m.id,
        label: m.name,
        devicePartNumber: m.devicePartNumber,
        color: TRACE_COLORS[idx % TRACE_COLORS.length],
        powerModel: m,
      }));
      const t0 = performance.now();
      const reply = await run({
        kind: 'batch_simulate',
        job,
        candidates,
        sweptSourceIds,
      });
      if (reply?.kind !== 'batch_simulate') return;
      const batch = reply.data;
      setSolveMs(performance.now() - t0);
      if (!batch.valid) {
        const msg = batch.errors.join('；') || '多 MOS 批量热仿真失败';
        setErrorMsg(msg);
        onNotify(`多 MOS 仿真失败：${msg}`, 'error');
        return;
      }
      setBatchResult(batch);
      const okCount = batch.runs.filter((r) => r.result.valid).length;
      const fixedNote =
        batch.fixedSourceIds.length > 0
          ? ` · 固定功耗位 ${batch.fixedSourceIds.join('/')} 保持一致`
          : '';
      onNotify(
        `已完成 ${okCount}/${batch.runs.length} 颗 MOS × ${sourceIds.length} 管位多热源对比（替换位 ${batch.sweptSourceIds.join('/')}${fixedNote}）。`,
        batch.warnings.length > 0 ? 'warn' : 'info',
      );
      return;
    }

    const validation = validateThermalJob(job);
    if (!validation.valid) {
      const msg = validation.issues
        .filter((i) => i.severity === 'error')
        .map((i) => i.message)
        .join('；');
      setErrorMsg(msg);
      onNotify(`参数校验未通过：${msg}`, 'error');
      return;
    }

    const t0 = performance.now();
    const reply=await run({kind:'simulate',job});
    if(reply?.kind!=='simulate') return;
    const res=reply.data;
    setSolveMs(performance.now() - t0);
    if (!res.valid) {
      const msg = res.errors.join('；') || '求解失败';
      setErrorMsg(msg);
      onNotify(`热仿真求解失败：${msg}`, 'error');
      return;
    }
    setResult(res);
    if (res.thermalRunawayDetected) {
      onNotify('警告：检测到电热正反馈热失控风险，已安全截断求解。', 'warn');
    } else {
      onNotify(
        `多热源热仿真完成 · 最热点 ${res.hotspotSourceId ?? '--'} (${res.hotspotMetric === 'junction' ? 'Tj' : 'Tpad'}) = ${res.hotspotTempC.toFixed(1)} °C`,
        'info',
      );
    }
  };

  const handleImportStageFromScope = () => {
    const tab = getActiveScopeTab?.();
    if (!tab) {
      onNotify('当前示波器没有打开的波形标签页，请先在示波器加载功率波形。', 'warn');
      return;
    }
    const chList = Object.values(tab.channels);
    if (chList.length === 0) {
      onNotify('当前示波器标签页为空，没有可提取的波形通道。', 'warn');
      return;
    }
    // Priority: X1/X2 cursors if enabled & span > 0 -> current viewport timeRangeSec / index bounds -> full trace range
    let t0 = Number.POSITIVE_INFINITY;
    let t1 = Number.NEGATIVE_INFINITY;
    for (const ch of chList) {
      if (ch.t.length > 0) {
        if (ch.t[0] < t0) t0 = ch.t[0];
        if (ch.t[ch.t.length - 1] > t1) t1 = ch.t[ch.t.length - 1];
      }
    }
    if (!Number.isFinite(t0) || !Number.isFinite(t1)) {
      t0 = 0;
      t1 = 0;
    }

    if (
      tab.cursors.enabled &&
      tab.cursors.mode !== 'off' &&
      tab.cursors.mode !== 'y' &&
      tab.cursors.x1 !== null &&
      tab.cursors.x2 !== null &&
      Math.abs(tab.cursors.x2 - tab.cursors.x1) > 0
    ) {
      t0 = Math.min(tab.cursors.x1, tab.cursors.x2);
      t1 = Math.max(tab.cursors.x1, tab.cursors.x2);
    } else if (
      tab.view.timeRangeSec &&
      Number.isFinite(tab.view.timeRangeSec.start) &&
      Number.isFinite(tab.view.timeRangeSec.end) &&
      tab.view.timeRangeSec.end > tab.view.timeRangeSec.start
    ) {
      t0 = tab.view.timeRangeSec.start;
      t1 = tab.view.timeRangeSec.end;
    } else {
      const refCh = chList.find((c) => c.t.length > 1);
      if (refCh) {
        const sIdx = Math.max(0, Math.min(refCh.t.length - 1, Math.floor(tab.view.startIndex)));
        const eIdx = Math.max(0, Math.min(refCh.t.length - 1, Math.ceil(tab.view.endIndex)));
        if (eIdx > sIdx && refCh.t[eIdx] > refCh.t[sIdx]) {
          t0 = refCh.t[sIdx];
          t1 = refCh.t[eIdx];
        }
      }
    }

    const extracted = extractMissionStageFromScopeChannels({
      channels: chList.map((ch) => ({
        name: ch.name,
        unit: ch.unit,
        t: ch.t,
        v: ch.v,
      })),
      allocation,
      explicitChannelName:allocation==='mapped' ? undefined : powerChannel.trim() || undefined,
      windowStartSec: t0,
      windowEndSec: t1,
      sourceIds,
    });

    if (!extracted.valid || !extracted.stage) {
      onNotify(extracted.errors.join('；') || '未能从示波器选区提取功率阶段。', 'warn');
      return;
    }

    if (extracted.warnings.length) onNotify(extracted.warnings.join(' '),'warn');
    const extractedStage = extracted.stage;
    const adjustedModelScale: Partial<Record<ThermalSourceId, number>> = {
      ...(extractedStage.modelScale || {}),
    };
    for (const sid of sourceIds) {
      const pid = powerBindings[sid];
      const pm = pid ? powerModels.find((m) => m.id === pid) : undefined;
      if (pm) {
        const baseW = evaluatePowerAtTemp(pm, tAmbC).powerW;
        const measuredW = extractedStage.fixedPowerW[sid] ?? 0;
        if (baseW<=0 && measuredW>0) {
          onNotify(sid+' 的参考功率为零，无法推导倍率。请先解除绑定。','error');
          return;
        }
        adjustedModelScale[sid] = measuredW>0 ? measuredW/baseW : 0;
      }
    }
    const finalStage: ThermalPowerStage = {
      ...extractedStage,
      modelScale: adjustedModelScale,
    };

    setStages((prev) => [...prev, finalStage]);
    onNotify(
      `已从示波器选区提取功率阶段「${finalStage.label}」：总能量 ${extracted.totalEnergyJ.toFixed(3)} J（匹配 ${extracted.matchedChannels.length} 路${boundPowerCount > 0 ? '，已按已绑定的 P(T) 模型自动对齐初始倍率' : ''}）。`,
      'info',
    );
  };

  const handleExportProjectJson = () => {
    const job = buildCurrentThermalJob('export');
    const jsonText = serializeThermalProject({
      name: `WAVE_${topology}_${modelKind}`,
      model: job.model,
      packageModels: job.packageModels ?? {},
      sourceBindings: job.sourceBindings,
      stages: job.stages,
      options: job.options,
      library:library.read(),
      savedPowerModels: powerModels,
    });
    const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `wave_thermal_project_${topology}_${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 500);
    onNotify('已导出多热源热仿真工程 JSON（含热模型、4阶封装 RC、任务剖面与 P(T) 曲线）。', 'info');
  };

  const handleImportProjectJson = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseThermalProject(text);
      if (!parsed.ok || !parsed.project) {
        onNotify(`工程导入被拦截：${parsed.errors.join('；')}`, 'error');
        return;
      }
      const proj = parsed.project;
      if(proj.library){
        validateLibrary(proj.library);
        if(library.read().length && JSON.stringify(library.read())!==JSON.stringify(proj.library) &&
          !confirm('用工程内模型库替换当前模型库？取消将中止导入。'))return;
        library.save(proj.library);
      }
      const preset=proj.model.topology==='matrix'?'full_bridge_4':proj.model.topology;
      // Imported thermal jobs replace the current transfer pool, never merge
      // old candidates with an unrelated board using a similar condition.
      thermalSimHub.beginProject();
      if (proj.savedPowerModels && proj.savedPowerModels.length > 0) {
        thermalSimHub.pushPowerModelsBatch(proj.savedPowerModels, { triggerCompare: false });
      }
      setAllocation('mapped');
      // Refresh other model types too, to avoid retaining the previous topology.
      setRcModel(createDefaultCoupledRcModel(preset));
      setSteadyModel(createSteadyMatrixForTopology(preset));
      setStepModel(createReference4MosMatrixModel('step_response') as StepResponseThermalModel);
      setTopology(proj.model.topology);
      setShowMatrixEditor(proj.model.topology==="matrix");
      setModelKind(proj.model.kind);
      if (proj.model.kind === 'rc_network') setRcModel(proj.model);
      else if (proj.model.kind === 'steady_matrix') setSteadyModel(proj.model);
      else setStepModel(proj.model);
      setPackageModels(proj.packageModels || {});
      setStages(proj.stages);
      setSavedOptions(proj.options);
      setMode(proj.options.mode);
      setTAmbC(proj.options.tAmbC);
      setCycles(proj.options.cycles);
      setEnableElectroThermalFeedback(proj.options.enableElectroThermalFeedback);
      const nextBindings: Partial<Record<ThermalSourceId, string>> = {};
      const nextLimits: Partial<Record<ThermalSourceId, number>> = {};
      for (const sid of proj.model.sourceIds) {
        const b = proj.sourceBindings[sid];
        if (b?.mode === 'temp_model' && b.powerModel) {
          thermalSimHub.pushPowerModel(b.powerModel);
          nextBindings[sid] = b.powerModel.id;
        }
        if (b?.tempLimitC !== undefined) {
          nextLimits[sid] = b.tempLimitC;
        }
      }
      setPowerBindings(nextBindings);
      setTempLimitsC(nextLimits);
      setResult(null);
      onNotify(`已成功载入热仿真工程「${proj.name}」（schema ${proj.schemaVersion}）。`, 'info');
    } catch (err) {
      onNotify(`读取工程 JSON 失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      e.target.value = '';
    }
  };

  const handleRunCandidateComparison = async () => {
    if (powerModels.length === 0) {
      onNotify('请先从 MOS 选型台点击「多管送热对比」或从损耗页推送至少 1 个 P(T) 模型。', 'warn');
      return;
    }
    setCompareResult(null);
    const baseJob = buildCurrentThermalJob('cmp');
    const reference = powerModels.find(m=>m.id===powerBindings[sourceIds[0]]);
    const sameCondition = (m: PowerTempModel) =>
      m.sourceKind === reference?.sourceKind && m.tempDomain === reference.tempDomain &&
      (m.conditionKey ?? m.conditionLabel) === (reference.conditionKey ?? reference.conditionLabel);
    if (!reference || !(reference.conditionKey ?? reference.conditionLabel)) {
      onNotify('请为首管绑定带有工况标识的参考功率曲线。','warn');
      return;
    }
    if (sourceIds.some(id => powerBindings[id] !== reference.id)) {
      onNotify('整板换管比较要求各位置使用同一参考 P(T)，请先统一绑定并核对各位置倍率。', 'warn');
      return;
    }
    const items = powerModels.filter(sameCondition).map((m) => ({
      id: m.id,
      label: m.name,
      devicePartNumber: m.devicePartNumber,
      powerModel: m,
    }));
    const reply=await run({kind:'compare',job:baseJob,items});
    if(reply?.kind!=='compare') return;
    const cmp=reply.data;
    setCompareResult(cmp);
    setShowAdvancedTools(true);
    setAdvancedTab('compare');
    const best = cmp.rows.find(r=>r.candidateId===cmp.bestCandidateId);
    if (best) {
      const peakT = best.tJPeakC ?? best.tPadPeakC;
      onNotify(
        `已完成 ${cmp.rows.length} 颗候选 MOS 同板热对比 · 最优：${best.devicePartNumber || best.label}（峰值 ${peakT.toFixed(1)} °C）。`,
        'info',
      );
    } else {
      onNotify(cmp.warnings[0] || '没有满足温度限制且收敛的候选管。', 'warn');
    }
  };

  const handleLookupAllowablePower = async () => {
    const job = buildCurrentThermalJob('allow_p');
    const reply=await run({kind:'power',job,limit:targetLimitC});
    if(reply?.kind!=='power') return;
    const res=reply.data;
    setAllowablePowerRes(res);
    setShowAdvancedTools(true);
    setAdvancedTab('allowable');
    onNotify(res.note, res.valid ? 'info' : 'warn');
  };

  const handleLookupAllowableDuration = async () => {
    const job = buildCurrentThermalJob('allow_t');
    const reply=await run({kind:'duration',job,limit:targetLimitC});
    if(reply?.kind!=='duration') return;
    const res=reply.data;
    setAllowableDurRes(res);
    setShowAdvancedTools(true);
    setAdvancedTab('allowable');
    onNotify(res.note, res.valid ? 'info' : 'warn');
  };

  const handlePushToScope = () => {
    if (batchResult && batchResult.valid) {
      const tab = buildMultiMosBatchScopeTab(batchResult);
      onPushTabToScope(tab);
      onNotify(
        `已推送 ${Object.keys(tab.channels).length} 条多 MOS 对比波形（同 MOS 各管位同色）至示波器新标签页「${tab.fileName}」。`,
        'info',
      );
      return;
    }
    if (!result) {
      onNotify('请先运行热仿真计算。', 'warn');
      return;
    }
    const tab = buildThermalResultScopeTab(result);
    onPushTabToScope(tab);
    onNotify(
      `已推送 ${Object.keys(tab.channels).length} 条多热源温升/功耗波形至示波器新标签页「${tab.fileName}」。`,
      'info',
    );
  };

  const configuredPkgCount = useMemo(
    () => sourceIds.filter((id) => Boolean(packageModels[id])).length,
    [sourceIds, packageModels],
  );

  const boundPowerCount = useMemo(
    () => sourceIds.filter((id) => Boolean(powerBindings[id])).length,
    [sourceIds, powerBindings],
  );

  const modalSources = useMemo(
    () =>
      sourceIds.map((id) => ({
        id,
        label: TOPOLOGY_SOURCE_LABELS[id]?.role || id,
      })),
    [sourceIds],
  );

  const hasAnyJunctionInResult = useMemo(
    () => Boolean(result && result.summaries.some((s) => s.hasJunctionModel && s.tJPeakC !== null)),
    [result],
  );

  const isJunctionPlane = activeModel.referencePlane === 'junction';
  const hasPkgPlaneConflict = isJunctionPlane && configuredPkgCount > 0;

  return (
    <div className="space-y-3 pb-3 text-xs font-sans">
      {/* Top 2-Tier Control Console: Tier 1 = Topology & Primary Run/Push; Tier 2 = Solver Conditions & Model Tools */}
      <div className="bg-well border border-line rounded-sm overflow-hidden">
        {/* Tier 1: Topology, Model Context & Primary Actions */}
        <div className="bg-panel px-3 py-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-line">
          <div className="flex flex-wrap items-center gap-2.5 min-w-0">
            <div className="inline-flex items-center bg-well border border-line-strong rounded-xs p-0.5 gap-0.5">
              <button
                type="button"
                onClick={() => handleTopologyChange('full_bridge_4')}
                className={`px-2.5 py-1 rounded-xs text-[11.5px] whitespace-nowrap cursor-pointer transition-colors ${
                  topology === 'full_bridge_4'
                    ? 'bg-accent text-accent-fg font-semibold'
                    : 'text-fg-secondary hover:text-fg hover:bg-hover/60 font-medium'
                }`}
              >
                四管全桥 (Q1~Q4)
              </button>
              <button
                type="button"
                onClick={() => handleTopologyChange('foc_6')}
                className={`px-2.5 py-1 rounded-xs text-[11.5px] whitespace-nowrap cursor-pointer transition-colors ${
                  topology === 'foc_6'
                    ? 'bg-accent text-accent-fg font-semibold'
                    : 'text-fg-secondary hover:text-fg hover:bg-hover/60 font-medium'
                }`}
              >
                六管 FOC (AH~CL)
              </button>
              <button
                type="button"
                onClick={() => {
                  if (topology === 'matrix') setShowMatrixEditor(true);
                  else activatePaths(matrixModel({}, sourceIds.length, []));
                }}
                className={`px-2.5 py-1 rounded-xs text-[11.5px] whitespace-nowrap cursor-pointer transition-colors ${
                  topology === 'matrix'
                    ? 'bg-accent text-accent-fg font-semibold'
                    : 'text-fg-secondary hover:text-fg hover:bg-hover/60 font-medium'
                }`}
              >
                独立 RC 矩阵
              </button>
            </div>

            {topology !== 'matrix' ? (
              <select
                value={modelKind}
                onChange={(e) =>
                  handleModelKindChange(e.target.value as 'rc_network' | 'step_response' | 'steady_matrix')
                }
                aria-label="热耦合模型类型"
                className="bg-well border border-line rounded-xs px-2 py-1 text-[11.5px] text-fg cursor-pointer"
              >
                <option value="rc_network">物理耦合 RC 网络（含热阻页导入）</option>
                <option disabled={topology !== 'full_bridge_4'} value="step_response">
                  瞬态阶跃响应矩阵 Zθ(t)
                </option>
                <option value="steady_matrix">稳态热阻矩阵 Rθ (K/W)</option>
              </select>
            ) : (
              <div className="inline-flex items-center gap-1.5 text-[11.5px] text-fg-secondary whitespace-nowrap">
                <span className="font-mono font-semibold text-fg tabular-nums">
                  {sourceIds.length}×{sourceIds.length}
                </span>
                <span>独立阶跃矩阵</span>
                <span className="text-fg-muted" aria-hidden="true">·</span>
                <span className={isJunctionPlane ? 'text-amber-300 font-medium' : 'text-emerald-400 font-medium'}>
                  参考面：{isJunctionPlane ? '结温 Junction' : '焊盘 Pad'}
                </span>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={handleExportProjectJson}
              title="导出当前多热源仿真配置为可移植 JSON 工程文件"
              className="inline-flex items-center gap-1 px-2 py-1 bg-well hover:bg-hover border border-line text-fg-secondary hover:text-fg rounded-xs text-[11px] cursor-pointer whitespace-nowrap"
            >
              <Download className="w-3 h-3" />
              <span>导出</span>
            </button>

            <button
              type="button"
              onClick={() => projectFileInputRef.current?.click()}
              title="导入先前保存的多热源仿真工程 JSON（严格校验 schemaVersion）"
              className="inline-flex items-center gap-1 px-2 py-1 bg-well hover:bg-hover border border-line text-fg-secondary hover:text-fg rounded-xs text-[11px] cursor-pointer whitespace-nowrap"
            >
              <Upload className="w-3 h-3" />
              <span>导入</span>
            </button>
            <input
              ref={projectFileInputRef}
              type="file"
              accept=".json,application/json"
              onChange={handleImportProjectJson}
              className="hidden"
            />

            <span className="h-4 w-px bg-line mx-0.5 hidden sm:inline-block" aria-hidden="true" />

            <button
              type="button"
              onClick={handlePushToScope}
              disabled={(!result && !batchResult) || busy}
              className="inline-flex items-center gap-1 px-2.5 py-1 bg-emerald-950/60 hover:bg-emerald-900/70 disabled:opacity-40 border border-emerald-600/60 text-emerald-200 rounded-xs text-[11.5px] font-medium cursor-pointer disabled:cursor-not-allowed whitespace-nowrap"
            >
              <ArrowUpRight className="w-3.5 h-3.5" />
              <span>Push 到示波器</span>
            </button>

            <button
              type="button"
              onClick={busy ? cancel : handleRunSimulation}
              className="wvp-btn-primary inline-flex items-center gap-1.5 px-3.5 py-1 rounded-xs text-[11.5px] font-semibold cursor-pointer whitespace-nowrap"
            >
              <Play className="w-3.5 h-3.5" />
              <span>{busy ? '停止计算' : '运行仿真'}</span>
            </button>
          </div>
        </div>

        {/* Tier 2: Solver Conditions (Left) & Thermal Network / Analysis Drawers (Right) */}
        <div className="px-3 py-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <span className="text-[11px] font-medium text-fg-muted whitespace-nowrap">求解条件</span>

            <label className="inline-flex items-center gap-1 text-[11px] text-fg-secondary whitespace-nowrap">
              <span className="font-mono">Tamb</span>
              <input
                type="number"
                step="1"
                value={tAmbC}
                onChange={(e) => setTAmbC(Number.isFinite(e.target.valueAsNumber) ? e.target.valueAsNumber : 25)}
                className="w-14 bg-panel border border-line rounded-xs px-1.5 py-0.5 font-mono text-[11px] text-fg text-center tabular-nums"
              />
              <span className="font-mono text-fg-muted">°C</span>
            </label>

            <div className="inline-flex items-center bg-panel border border-line rounded-xs p-0.5 gap-0.5 text-[11px]">
              <button
                type="button"
                disabled={modelKind === 'steady_matrix'}
                onClick={() => setMode('transient')}
                className={`px-2 py-0.5 rounded-xs cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap ${
                  effectiveMode === 'transient'
                    ? 'bg-accent text-accent-fg font-semibold'
                    : 'text-fg-secondary hover:text-fg'
                }`}
              >
                瞬态
              </button>
              <button
                type="button"
                disabled={modelKind === 'step_response' && !stepModel.plateauVerified}
                onClick={() => setMode('steady')}
                className={`px-2 py-0.5 rounded-xs cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap ${
                  effectiveMode === 'steady'
                    ? 'bg-accent text-accent-fg font-semibold'
                    : 'text-fg-secondary hover:text-fg'
                }`}
              >
                稳态
              </button>
            </div>

            {effectiveMode === 'transient' && (
              <label className="inline-flex items-center gap-1 text-[11px] text-fg-secondary whitespace-nowrap">
                <span>循环</span>
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={cycles}
                  onChange={(e) => setCycles(Math.max(1, Math.min(20, parseInt(e.target.value, 10) || 1)))}
                  className="w-11 bg-panel border border-line rounded-xs px-1 py-0.5 font-mono text-[11px] text-fg text-center tabular-nums"
                />
              </label>
            )}

            <label
              className="inline-flex items-center gap-1.5 text-[11px] text-fg cursor-pointer select-none whitespace-nowrap"
              title="开启后，在每个求解时间步内根据当前结温/焊盘温度实时查表 P(T) 并迭代收敛，准确模拟 Rds(on) 随温升导致的功耗抬升与热失控"
            >
              <input
                type="checkbox"
                checked={enableElectroThermalFeedback}
                onChange={(e) => setEnableElectroThermalFeedback(e.target.checked)}
                className="accent-accent cursor-pointer"
              />
              <span>电热闭环 P(T)</span>
              {boundPowerCount > 0 && (
                <span className="font-mono text-[10.5px] text-fg-muted tabular-nums">
                  ({boundPowerCount}/{sourceIds.length})
                </span>
              )}
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-medium text-fg-muted whitespace-nowrap mr-0.5 hidden md:inline">
              热网与工具
            </span>

            <button
              type="button"
              onClick={() => setShowMatrixEditor((v) => !v)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 border rounded-xs text-[11px] cursor-pointer whitespace-nowrap transition-colors ${
                showMatrixEditor
                  ? 'bg-accent/15 border-accent text-accent font-semibold'
                  : 'bg-panel hover:bg-hover border-line text-fg-secondary hover:text-fg'
              }`}
            >
              <Grid className="w-3.5 h-3.5" />
              <span>热耦合矩阵</span>
              {extractedRcSlots.length > 0 && (
                <span className="font-mono text-[10px] text-emerald-300">
                  +{extractedRcSlots.length}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => {
                setPkgModalTarget('ALL');
                setPkgModalOpen(true);
              }}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 border rounded-xs text-[11px] font-medium cursor-pointer whitespace-nowrap transition-colors ${
                hasPkgPlaneConflict
                  ? 'wvp-alert-danger'
                  : configuredPkgCount > 0
                    ? 'bg-panel hover:bg-hover border-emerald-500/50 text-fg'
                    : 'bg-panel hover:bg-hover border-line text-fg-secondary hover:text-fg'
              }`}
              title={
                hasPkgPlaneConflict
                  ? '当前矩阵为结温参考面，不能再串联 4 阶封装 RC；请切换矩阵为焊盘参考面或清空封装'
                  : isJunctionPlane
                    ? '当前为结温参考面矩阵（已含封装热阻）；如需串联 4 阶结→焊盘 RC 请先切换为焊盘参考面'
                    : '配置各 MOS 结→焊盘 4 阶 Cauer / Foster 封装热阻网络'
              }
            >
              <Layers className="w-3.5 h-3.5 text-accent" />
              <span>4阶 RC 结-焊盘</span>
              <span className="font-mono text-[10.5px] opacity-80 tabular-nums">
                ·{' '}
                {hasPkgPlaneConflict
                  ? `冲突 ${configuredPkgCount}`
                  : isJunctionPlane
                    ? '已含结温'
                    : configuredPkgCount > 0
                      ? `${configuredPkgCount}/${sourceIds.length}`
                      : '未挂接'}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setShowAdvancedTools((v) => !v)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 border rounded-xs text-[11px] cursor-pointer whitespace-nowrap transition-colors ${
                showAdvancedTools
                  ? 'bg-accent/15 border-accent text-accent font-semibold'
                  : 'bg-panel hover:bg-hover border-line text-fg-secondary hover:text-fg'
              }`}
              title="同板多管热对比 & 目标温度反查许用功率/许用脉冲时长"
            >
              <Gauge className="w-3.5 h-3.5 text-accent" />
              <span>多管对比 / 反查</span>
            </button>
          </div>
        </div>

        {/* Tier 3: Independent 1-Click Clear Strip for External Pushed Data (Thermal RC / Power P(T) / FOC Dyno) */}
        {(() => {
          const matrixPathCount = topology === 'matrix' ? Object.keys(stepModel.paths ?? {}).length : 0;
          const hasThermalPush =
            extractedRcSlots.length > 0 ||
            matrixPathCount > 0 ||
            (topology !== 'matrix' && modelKind === 'rc_network' && rcModel.name.includes('实测耦合 RC'));
          const hasPowerPush = powerModels.length > 0 || boundPowerCount > 0;
          const hasDynoPush = Boolean(latestDynoOp || dynoHandoff.active);
          return (
            <div className="px-3 py-1.5 border-t border-line bg-panel/50 flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <span className="text-fg-muted whitespace-nowrap">外部推送数据清除</span>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={!hasThermalPush}
                  onClick={handleClearThermalRcPush}
                  title="一键清除来自「1. 热阻反演」页推送的 RC 槽位与独立矩阵热路径"
                  className="inline-flex items-center gap-1 px-2 py-0.5 bg-well hover:bg-hover border border-line rounded-xs text-[11px] text-fg-secondary hover:text-rose-400 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>
                    清除热阻推送
                    {extractedRcSlots.length + matrixPathCount > 0
                      ? ` (${extractedRcSlots.length + matrixPathCount})`
                      : ''}
                  </span>
                </button>

                <button
                  type="button"
                  disabled={!hasPowerPush}
                  onClick={handleClearPowerModelPush}
                  title="一键清除来自「4. 多温损耗建模」页或「MOS 选型台」推送的全部 P(T) 功耗模型并解绑"
                  className="inline-flex items-center gap-1 px-2 py-0.5 bg-well hover:bg-hover border border-line rounded-xs text-[11px] text-fg-secondary hover:text-rose-400 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>
                    清除功耗推送{powerModels.length > 0 ? ` (${powerModels.length})` : ''}
                  </span>
                </button>

                <button
                  type="button"
                  disabled={!hasDynoPush}
                  onClick={handleClearDynoPush}
                  title={
                    latestDynoOp
                      ? `清除来自「FOC 测功台」推送的工况快照 (${latestDynoOp.label})`
                      : '清除来自「FOC 测功台」推送的工况与交接横幅'
                  }
                  className="inline-flex items-center gap-1 px-2 py-0.5 bg-well hover:bg-hover border border-line rounded-xs text-[11px] text-fg-secondary hover:text-rose-400 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>
                    清除测功台推送{hasDynoPush ? ' (1)' : ''}
                  </span>
                </button>
              </div>
            </div>
          );
        })()}
      </div>

      {/* Collapsible Thermal Matrix / Coupled RC Editor */}
      {showMatrixEditor && (
        <div className="bg-well border border-line-strong rounded-sm p-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-1.5 border-b border-line">
            <span className="text-[11px] font-semibold text-accent">
              热耦合矩阵与焊盘 RC 网络编辑（当前：{activeModel.name}）
            </span>
            <span className="text-[10px] font-mono text-fg-muted">
              参考测点：{activeModel.referencePlane === 'pad' ? '焊盘 Pad（可叠加 4阶结-焊盘模型）' : '结温 Junction'}
            </span>
          </div>

          {modelKind === 'rc_network' && (
            <div className="space-y-2.5">
              {/* Extracted RC Slots from Tab 1 */}
              <div className="bg-panel border border-line rounded-xs p-2 space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[10.5px] font-semibold text-emerald-300">
                    来自「1. 热阻反演」页反演的实测 RC 模型（{extractedRcSlots.length} 个可用）
                  </span>
                  <div className="flex items-center gap-1.5 text-[10px] font-mono">
                    <span className="text-fg-muted">单管填入目标：</span>
                    <select
                      value={rcAssignTargetId}
                      onChange={(e) => setRcAssignTargetId(e.target.value as ThermalSourceId)}
                      className="bg-well border border-line rounded-xs px-1.5 py-0.5 text-fg"
                    >
                      {sourceIds.map((id) => (
                        <option key={id} value={id}>{id}</option>
                      ))}
                    </select>
                    {extractedRcSlots.length > 0 && (
                      <button
                        type="button"
                        onClick={handleClearThermalRcPush}
                        title="一键清空全部从热阻页推送来的 RC 模型"
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-well hover:bg-hover border border-line text-fg-secondary hover:text-rose-400 rounded-xs font-sans text-[10.5px] cursor-pointer whitespace-nowrap"
                      >
                        <Trash2 className="w-3 h-3" />
                        <span>一键清除</span>
                      </button>
                    )}
                  </div>
                </div>
                {extractedRcSlots.length === 0 ? (
                  <p className="text-[11px] text-fg-muted leading-relaxed">
                    暂无从热阻页送入的 RC 模型。请在「1. 热阻反演」页运行反演后点击「填入耦合 RC 焊盘」，当前默认使用内置实测级 PCB 耦合 RC 网络。
                  </p>
                ) : (
                  <div className="space-y-1">
                    {extractedRcSlots.map((slot) => (
                      <div
                        key={slot.id}
                        className="flex flex-wrap items-center justify-between gap-2 bg-well border border-line rounded-xs px-2 py-1 font-mono text-[10px]"
                      >
                        <div className="min-w-0">
                          <span className="text-fg font-semibold">{slot.label}</span>
                          <span className="text-fg-muted ml-2">
                            {slot.cauerStages.length}阶 Cauer · Rth = {slot.totalRthKPerW.toFixed(3)} K/W ·{' '}
                            {slot.thermalPathMode === 'pad_ambient' ? '焊盘→环境' : '结→环境'}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => handleApplyExtractedRcSlot(slot, true)}
                            className="px-2 py-0.5 bg-emerald-950/60 hover:bg-emerald-900/70 border border-emerald-600/60 text-emerald-200 rounded-xs cursor-pointer"
                          >
                            一键填入全部焊盘
                          </button>
                          <button
                            type="button"
                            onClick={() => handleApplyExtractedRcSlot(slot, false)}
                            className="px-2 py-0.5 bg-elevated hover:bg-hover border border-line text-cyan-300 rounded-xs cursor-pointer"
                          >
                            仅填入 {rcAssignTargetId}
                          </button>
                          <button
                            type="button"
                            onClick={() => thermalSimHub.removeExtractedRcSlot(slot.id)}
                            title="移除此条热阻推送"
                            aria-label="移除此条热阻推送"
                            className="p-0.5 text-fg-muted hover:text-rose-400 cursor-pointer"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Pad Self-Ladders & Lateral Coupling */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-2.5">
                <div className="bg-panel border border-line rounded-xs p-2 space-y-1.5">
                  <div className="text-[10.5px] font-semibold text-fg">各焊盘对地自热阻梯形（Pad → Ambient）</div>
                  <div className="space-y-1 max-h-40 overflow-y-auto font-mono text-[10px]">
                    {rcModel.sourceIds.map((id) => {
                      const ladder = rcModel.padToAmbientLadders[id] ?? [];
                      const sumR = ladder.reduce((acc, s) => acc + s.r, 0);
                      return (
                        <div key={id} className="flex items-center justify-between gap-2 bg-well border border-line/70 rounded-xs px-2 py-1">
                          <span className="font-semibold text-cyan-300 w-10 shrink-0">{id}</span>
                          <span className="text-fg-secondary truncate flex-1">
                            {ladder.map((s, i) => `R${i + 1}=${s.r.toFixed(2)},C${i + 1}=${s.c.toFixed(2)}`).join(' | ')}
                          </span>
                          <span className="text-emerald-300 shrink-0">ΣR={sumR.toFixed(2)} K/W</span>
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div className="bg-panel border border-line rounded-xs p-2 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10.5px] font-semibold text-fg">焊盘间 PCB 横向热耦合电阻 R_ij (K/W)</span>
                    <button
                      type="button"
                      onClick={() => setRcModel(createDefaultCoupledRcModel(topology))}
                      className="text-[10px] font-mono text-cyan-300 hover:underline cursor-pointer"
                    >
                      重置默认耦合
                    </button>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5 max-h-40 overflow-y-auto font-mono text-[10px]">
                    {rcModel.couplingBranches.map((edge, idx) => (
                      <div key={`${edge.from}-${edge.to}-${idx}`} className="flex items-center justify-between gap-1 bg-well border border-line/70 rounded-xs px-2 py-1">
                        <span className="text-fg-secondary whitespace-nowrap">
                          {edge.from} ↔ {edge.to} {edge.midpointCapacity && ' · '+edge.midpointCapacity.toPrecision(3)+' J/K'}
                        </span>
                        <input
                          type="number"
                          step="0.5"
                          min="0.1"
                          value={edge.rKPerW}
                          onChange={(e) => {
                            const val = parseFloat(e.target.value);
                            setRcModel((prev) => ({
                              ...prev,
                              couplingBranches: prev.couplingBranches.map((c, i) =>
                                i === idx ? { ...c, rKPerW: Number.isFinite(val) && val > 0 ? val : c.rKPerW } : c,
                              ),
                            }));
                          }}
                          className="w-16 bg-panel border border-line rounded-xs px-1 py-0.5 text-fg text-right"
                        />
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}

          {modelKind === 'steady_matrix' && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[10.5px] text-fg-secondary">
                  直接编辑 N×N 热阻矩阵 Rθ (K/W)，或粘贴 CSV/TSV（如实测互热阻矩阵）：
                </span>
                <button
                  type="button"
                  onClick={() => setSteadyModel(createSteadyMatrixForTopology(topology))}
                  className="px-2 py-0.5 bg-elevated hover:bg-hover border border-line text-cyan-300 rounded-xs text-[10px] font-mono cursor-pointer"
                >
                  载入默认 {sourceIds.length}×{sourceIds.length} 矩阵
                </button>
              </div>
              <div className="overflow-x-auto border border-line rounded-xs">
                <table className="w-full text-left font-mono text-[10.5px] tabular-nums">
                  <thead className="bg-panel border-b border-line text-fg-muted">
                    <tr>
                      <th className="px-2 py-1">目标 \ 热源</th>
                      {steadyModel.sourceIds.map((id) => (
                        <th key={id} className="px-2 py-1 text-right">{id}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line/60">
                    {steadyModel.sourceIds.map((rowId, r) => (
                      <tr key={rowId}>
                        <td className="px-2 py-1 font-semibold text-cyan-300">{rowId}</td>
                        {steadyModel.sourceIds.map((colId, c) => (
                          <td key={colId} className="px-1.5 py-0.5 text-right">
                            <input
                              type="number"
                              step="0.1"
                              min="0"
                              value={steadyModel.matrixKPerW[r]?.[c] ?? 0}
                              onChange={(e) => {
                                const v = parseFloat(e.target.value);
                                setSteadyModel((prev) => ({
                                  ...prev,
                                  matrixKPerW: prev.matrixKPerW.map((row, ri) =>
                                    ri === r
                                      ? row.map((cell, ci) => (ci === c ? (Number.isFinite(v) ? v : 0) : cell))
                                      : row,
                                  ),
                                }));
                              }}
                              className={`w-16 bg-panel border rounded-xs px-1 py-0.5 text-right ${
                                r === c ? 'border-cyan-600/50 text-fg font-semibold' : 'border-line text-fg-secondary'
                              }`}
                            />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="flex items-start gap-2">
                <textarea
                  rows={2}
                  value={matrixPasteText}
                  onChange={(e) => setMatrixPasteText(e.target.value)}
                  placeholder="粘贴 CSV/TSV 矩阵（可选首行表头 Q1,Q2,Q3,Q4），例如：15,5,3,2 ..."
                  className="flex-1 bg-stage border border-line rounded-xs p-1.5 font-mono text-[10px] text-fg"
                />
                <button
                  type="button"
                  onClick={handleParseSteadyMatrix}
                  className="px-2.5 py-1.5 bg-elevated hover:bg-hover border border-line text-accent rounded-xs text-[10.5px] font-mono cursor-pointer shrink-0"
                >
                  解析导入
                </button>
              </div>
            </div>
          )}

          {topology==='matrix' && <PathMatrix model={stepModel} apply={activatePaths} result={result}/>}
          {modelKind === 'step_response' && topology!=='matrix' && (
            <div className="flex flex-wrap items-center justify-between gap-2 bg-panel border border-line rounded-xs p-2 font-mono text-[10.5px]">
              <span className="text-fg-secondary">
                已加载 {stepModel.name}（{stepModel.sourceIds.length}×{stepModel.sourceIds.length} 自/互阶跃曲线，{stepModel.timeSec.length} 时间点，支持精确加热+冷却叠加）。
              </span>
              <button
                type="button"
                onClick={() =>
                  {setMode('transient');setStepModel(createReference4MosMatrixModel('step_response') as StepResponseThermalModel);}
                }
                className="px-2 py-0.5 bg-elevated hover:bg-hover border border-line text-cyan-300 rounded-xs cursor-pointer"
              >
                重置标准 4管 Zθ(t)
              </button>
              <BoardImport key={stepModel.id} model={stepModel}
                load={(m,w)=>{setStepModel(m);setMode('transient');onNotify(w.join(' ')||'焊盘曲线已加载。',w.length?'warn':'info');}}
                apply={m=>{setRcModel(m);setModelKind('rc_network');setMode('transient');}}/>
            </div>
          )}
        </div>
      )}

      {errorMsg && (
        <div className="flex items-center gap-2 px-3 py-2 wvp-alert-danger border rounded-sm text-[11.5px]">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Main 2-Column Layout */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-3 items-start">
        {/* Left Column: Heat Sources, Power Models & 4-Stage Package RC */}
        <div className="xl:col-span-5 space-y-2.5">
          <div className="bg-well border border-line rounded-sm p-2.5 space-y-2">
            <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-line">
              <div className="flex items-center gap-1.5">
                <Cpu className="w-3.5 h-3.5 text-accent" />
                <span className="text-xs font-semibold text-fg">
                  热源与功耗模型绑定（{sourceIds.length} 管）
                </span>
              </div>
              <div className="flex items-center gap-2">
                <span className="font-mono text-[11px] text-fg-muted tabular-nums">
                  已收 {powerModels.length} 个 P(T)
                </span>
                {(powerModels.length > 0 || boundPowerCount > 0) && (
                  <button
                    type="button"
                    onClick={handleClearPowerModelPush}
                    title="一键清除全部推送的 P(T) 功耗模型并解除绑定"
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-panel hover:bg-hover border border-line text-fg-secondary hover:text-rose-400 rounded-xs text-[10.5px] cursor-pointer whitespace-nowrap"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>清除 P(T)</span>
                  </button>
                )}
              </div>
            </div>

            {powerModels.length > 0 ? (
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5 bg-panel border border-line rounded-xs p-1.5">
                  <select
                    value={bulkPowerModelId}
                    onChange={(e) => setBulkPowerModelId(e.target.value)}
                    className="flex-1 min-w-0 bg-well border border-line rounded-xs px-1.5 py-1 text-[11px] font-mono text-fg"
                  >
                    {powerModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name} ({evaluatePowerAtTemp(m, 25).powerW.toFixed(2)}W@25°C → {evaluatePowerAtTemp(m, 125).powerW.toFixed(2)}W@125°C)
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={handleBindPowerToAll}
                    className="px-2.5 py-1 bg-cyan-950/70 hover:bg-cyan-900/70 border border-cyan-500/60 text-cyan-200 rounded-xs text-[11px] font-medium whitespace-nowrap cursor-pointer shrink-0"
                  >
                    {isMultiMosBatchActive ? `全管位绑对比组 (${activeCompareModels.length})` : '一键绑定全部'}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleRemoveSinglePowerModel(bulkPowerModelId)}
                    title="删除当前选中的这一条 P(T) 模型"
                    aria-label="删除当前选中的 P(T) 模型"
                    className="p-1 bg-well hover:bg-hover border border-line text-fg-muted hover:text-rose-400 rounded-xs cursor-pointer shrink-0"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>

                {powerModels.length >= 2 && (
                  <div className="bg-panel border border-cyan-600/40 rounded-xs p-2 space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-cyan-200 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={multiMosCompareEnabled}
                          onChange={(e) => setMultiMosCompareEnabled(e.target.checked)}
                          className="accent-cyan-400 cursor-pointer"
                        />
                        <span>多 MOS 同步对比（已选 {activeCompareModels.length}/{powerModels.length} 颗）</span>
                      </label>
                      <div className="flex items-center gap-1 text-[10px]">
                        <button
                          type="button"
                          onClick={() => setSelectedCompareModelIds(powerModels.map((m) => m.id))}
                          className="px-1.5 py-0.5 bg-well hover:bg-hover border border-line text-fg-secondary rounded-xs cursor-pointer"
                        >
                          全选
                        </button>
                        <button
                          type="button"
                          onClick={() => setSelectedCompareModelIds(powerModels[0] ? [powerModels[0].id] : [])}
                          className="px-1.5 py-0.5 bg-well hover:bg-hover border border-line text-fg-secondary rounded-xs cursor-pointer"
                        >
                          仅首颗
                        </button>
                      </div>
                    </div>
                    <p className="text-[10px] text-fg-muted leading-snug">
                      {multiMosCompareEnabled
                        ? '已开启多管批量对比：下方任意管位只要选择了推送的 MOS，运行仿真时都会自动仿真已勾选的全部 MOS（同 MOS 各管位同色）；设为「固定功耗」的管位保持不变。'
                        : '当前为单次同板仿真模式：每个管位按各自选定的 MOS 型号分别计算（适合同板不同位置装不同 MOS）。如需多管同板批量对比，请勾选上方开关。'}
                    </p>
                    <div className="flex flex-wrap gap-1">
                      {powerModels.map((m, mIdx) => {
                        const checked = selectedCompareModelIds.includes(m.id);
                        const activeIdx = activeCompareModels.findIndex((x) => x.id === m.id);
                        const color = TRACE_COLORS[(activeIdx >= 0 ? activeIdx : mIdx) % TRACE_COLORS.length];
                        const shortLabel = m.devicePartNumber || m.name;
                        return (
                          <div
                            key={m.id}
                            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-xs border text-[10px] font-mono ${
                              checked && multiMosCompareEnabled
                                ? 'bg-well border-line-strong text-fg'
                                : 'bg-well/50 border-line text-fg-muted opacity-65'
                            }`}
                          >
                            <label className="inline-flex items-center gap-1 cursor-pointer select-none">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) => {
                                  const on = e.target.checked;
                                  setSelectedCompareModelIds((prev) =>
                                    on ? [...prev, m.id] : prev.filter((x) => x !== m.id),
                                  );
                                }}
                                className="accent-cyan-400 cursor-pointer"
                              />
                              <span
                                className="inline-block w-2 h-2 rounded-full shrink-0"
                                style={{ backgroundColor: color }}
                              />
                              <span className="max-w-[140px] truncate" title={m.name}>
                                {shortLabel}
                              </span>
                            </label>
                            <button
                              type="button"
                              onClick={() => handleRemoveSinglePowerModel(m.id)}
                              title={`移除 ${m.name}`}
                              className="text-fg-muted hover:text-rose-400 cursor-pointer"
                            >
                              <X className="w-2.5 h-2.5" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="bg-panel border border-line rounded-xs px-2.5 py-2 text-[11px] text-fg-secondary leading-relaxed">
                提示：可在「4. 多温损耗建模」页提取多温 P(T)，或在「MOS 选型台」点击「送热仿真 P(T)」/「多管送热对比」同步到此列表；未绑定时按右侧固定功耗 (W) 求解。
              </div>
            )}

            {hasPkgPlaneConflict ? (
              <div className="space-y-1.5 wvp-alert-danger border rounded-xs px-2.5 py-2 text-[11px]">
                <div className="leading-snug">
                  当前热矩阵参考面为「结温 Junction」（已含封装热阻），不可再次串联 {configuredPkgCount} 路 4 阶封装 RC。请任选其一：
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => handleSwitchActiveModelPlane('pad')}
                    className="px-2 py-0.5 bg-elevated hover:bg-hover border border-line text-fg rounded-xs text-[11px] font-medium cursor-pointer whitespace-nowrap"
                  >
                    切换矩阵为焊盘参考面（保留封装，同时看 T_pad + T_j）
                  </button>
                  <button
                    type="button"
                    onClick={handleClearAllPackageModels}
                    className="px-2 py-0.5 bg-panel hover:bg-hover border border-line text-fg-secondary hover:text-fg rounded-xs text-[11px] cursor-pointer whitespace-nowrap"
                  >
                    清空 4 阶封装（按结温直接仿真）
                  </button>
                </div>
              </div>
            ) : isJunctionPlane ? (
              <div className="flex flex-wrap items-center justify-between gap-2 bg-panel border border-line rounded-xs px-2.5 py-1.5 text-[11px] text-fg-secondary">
                <span className="leading-snug">
                  当前矩阵参考面为「结温 Junction」，将直接计算 T_j 并支持 P(Tj) 闭环；若实测测温点为焊盘并需串联 4 阶结→焊盘 RC，可一键切换。
                </span>
                <button
                  type="button"
                  onClick={() => handleSwitchActiveModelPlane('pad')}
                  className="px-2 py-0.5 bg-elevated hover:bg-hover border border-line text-accent rounded-xs text-[11px] font-medium whitespace-nowrap cursor-pointer shrink-0"
                >
                  切换为焊盘参考面
                </button>
              </div>
            ) : (
              configuredPkgCount === 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 wvp-alert-warn border rounded-xs px-2.5 py-1.5 text-[11px]">
                  <span>
                    当前矩阵为焊盘参考面（仅算 T_pad，Tj = N/A）；挂接 4 阶结→焊盘 RC 即可同时查看 T_pad 与 Tj。
                  </span>
                  <button
                    type="button"
                    onClick={handleApplyQuickPackagePreset}
                    className="inline-flex items-center gap-1 px-2 py-0.5 bg-elevated hover:bg-hover border border-line text-accent rounded-xs text-[11px] font-medium whitespace-nowrap cursor-pointer shrink-0"
                  >
                    <Sparkles className="w-3 h-3" />
                    一键挂默认 4 阶
                  </button>
                </div>
              )
            )}

            <div className="space-y-1.5">
              {sourceIds.map((id, idx) => {
                const pkg = packageModels[id];
                const boundId = powerBindings[id] || '';
                const boundModel = boundId ? powerModels.find((m) => m.id === boundId) : undefined;
                const boundP25 = boundModel ? evaluatePowerAtTemp(boundModel, 25).powerW : 0;
                const boundP125 = boundModel ? evaluatePowerAtTemp(boundModel, 125).powerW : 0;
                const boundIsDynamic = boundModel ? Math.abs(boundP125 - boundP25) > 1e-4 : false;
                const limitC = tempLimitsC[id] ?? 150;
                const meta = TOPOLOGY_SOURCE_LABELS[id];
                return (
                  <div key={id} className="bg-panel border border-line rounded-xs p-2 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className="w-2 h-2 rounded-full shrink-0"
                          style={{ backgroundColor: TRACE_COLORS[idx % TRACE_COLORS.length] }}
                        />
                        <span className="font-mono font-semibold text-fg text-[11px]">{id}</span>
                        <span className="text-[10px] text-fg-muted truncate">
                          {topology==='matrix'?stepModel.padLabels[idx]:meta ? `${meta.role} · ${meta.defaultPad}` : ''}
                        </span>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={isJunctionPlane && !pkg}
                          onClick={() => {
                            setPkgModalTarget(id);
                            setPkgModalOpen(true);
                          }}
                          title={
                            isJunctionPlane && !pkg
                              ? '当前热矩阵已为结温参考面，如需串联 4 阶结→焊盘 RC 请先切换为焊盘参考面'
                              : isJunctionPlane && pkg
                                ? '当前矩阵为结温参考面，与已挂接的 4 阶封装冲突，点击可清空或修改'
                                : '单独为该 MOS 导入或编辑 4阶 结→焊盘 RC 模型'
                          }
                          className={`px-2 py-0.5 rounded-xs font-mono text-[10.5px] border ${
                            isJunctionPlane && pkg
                              ? 'wvp-alert-danger cursor-pointer'
                              : isJunctionPlane
                                ? 'bg-well border-line text-fg-muted opacity-55 cursor-not-allowed'
                                : pkg
                                  ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300 cursor-pointer'
                                  : 'bg-well border-line text-fg-muted hover:text-fg cursor-pointer'
                          }`}
                        >
                          {isJunctionPlane && pkg
                            ? `冲突 ${pkg.totalRthKPerW.toFixed(2)}K/W`
                            : isJunctionPlane
                              ? '结温已含'
                              : pkg
                                ? `4阶 ${pkg.totalRthKPerW.toFixed(2)}K/W`
                                : '+ 4阶结RC'}
                        </button>
                        <label className="inline-flex items-center gap-1 text-[11px] text-fg-muted">
                          <span>限</span>
                          <input
                            type="number"
                            step="5"
                            value={limitC}
                            onChange={(e) => {
                              const v = parseFloat(e.target.value);
                              setTempLimitsC((prev) => ({
                                ...prev,
                                [id]: Number.isFinite(v) ? v : 150,
                              }));
                            }}
                            className="w-12 bg-well border border-line rounded-xs px-1 py-0.5 font-mono text-fg text-center text-[11px] tabular-nums"
                          />
                          <span className="font-mono">°C</span>
                        </label>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] text-fg-muted shrink-0">功耗源</span>
                      <select
                        value={boundId}
                        onChange={(e) => handleBindPowerToOne(id, e.target.value)}
                        className="flex-1 min-w-0 bg-well border border-line rounded-xs px-1.5 py-0.5 text-[11px] font-mono text-fg"
                      >
                        <option value="">固定功耗（右侧直接填 W）</option>
                        {powerModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            [P(T)] {m.name} ({evaluatePowerAtTemp(m, 25).powerW.toFixed(2)}W→{evaluatePowerAtTemp(m, 125).powerW.toFixed(2)}W)
                          </option>
                        ))}
                      </select>
                    </div>
                    {boundModel ? (
                      <div
                        className={`text-[10.5px] leading-snug ${
                          isMultiMosBatchActive ? 'text-cyan-300' : boundIsDynamic ? 'text-accent' : 'text-amber-300'
                        }`}
                      >
                        {isMultiMosBatchActive ? (
                          <span className="font-mono tabular-nums">
                            多 MOS 对比位：将依次仿真已勾选的 {activeCompareModels.length} 颗 MOS ·{' '}
                            {enableElectroThermalFeedback ? '实时 Tj 闭环' : '闭环已关'} · 右侧填倍率 (1.0×)
                          </span>
                        ) : boundIsDynamic ? (
                          <span className="font-mono tabular-nums">
                            {boundModel.points.length} 温点 · {boundP25.toFixed(2)}W→{boundP125.toFixed(2)}W ·{' '}
                            {enableElectroThermalFeedback ? '已接入实时 Tj 闭环' : '电热闭环已关'} · 右侧填倍率 (1.0×)
                          </span>
                        ) : (
                          <span>
                            仅 {boundModel.points.length} 个温度点且无温漂斜率，功率不会随 Tj 变化（请在「4. 多温损耗建模」页提取多温点）
                          </span>
                        )}
                      </div>
                    ) : (
                      isMultiMosBatchActive && (
                        <div className="text-[10px] text-fg-muted leading-snug">
                          手动固定功耗位：在 {activeCompareModels.length} 颗 MOS 对比仿真中保持同一固定功耗 (W)
                        </div>
                      )
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* Right Column: Mission Stages + Results & Charts */}
        <div className="xl:col-span-7 space-y-2.5">
          {/* Mission Profile Editor */}
          <div className="bg-well border border-line rounded-sm p-2.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-1.5 border-b border-line">
              <div className="flex items-center gap-2">
                <Activity className="w-3.5 h-3.5 text-accent" />
                <span className="text-xs font-semibold text-fg">
                  分段热任务时序（{boundPowerCount > 0 ? '绑 P(T) 管位填倍率 ×，其余填 W' : '各列单位：W'}）
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1 text-[11px]">
                {getActiveScopeTab && (
                  <button
                    type="button"
                    onClick={handleImportStageFromScope}
                    title="从主示波器当前标签页的 X1~X2 选区（或当前视窗）积分功率通道，按焦耳守恒追加为一个热任务阶段"
                    className="inline-flex items-center gap-1 px-2 py-0.5 bg-cyan-950/60 hover:bg-cyan-900/60 border border-cyan-500/60 text-cyan-200 rounded-xs font-medium cursor-pointer"
                  >
                    <Activity className="w-3 h-3" />
                    从示波器选区取功率
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    const last = stages[stages.length - 1];
                    setStages((prev) => [
                      ...prev,
                      {
                        id: `st_${Date.now()}`,
                        label: `阶段 ${prev.length + 1}`,
                        durationSec: 10,
                        fixedPowerW: { ...(last?.fixedPowerW ?? {}) },
                        modelScale: { ...(last?.modelScale ?? {}) },
                      },
                    ]);
                  }}
                  className="inline-flex items-center gap-0.5 px-2 py-0.5 bg-elevated hover:bg-hover border border-line text-accent rounded-xs font-medium cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                  新增阶段
                </button>
              </div>
            </div>

            {getActiveScopeTab && (
              <div className="flex flex-wrap items-center gap-2 bg-panel border border-line rounded-xs px-2.5 py-1.5 text-[11px]">
                <span className="font-medium text-fg-secondary whitespace-nowrap">示波器选区分配</span>
                <select
                  className="bg-well border border-line rounded-xs px-2 py-0.5 text-[11px] text-fg cursor-pointer"
                  value={allocation}
                  onChange={(e) => setAllocation(e.target.value as typeof allocation)}
                >
                  <option value="mapped">按位号逐管匹配（需全通道）</option>
                  <option value="split">整桥总功率等分</option>
                  <option value="replicate">单管复制到全部（总能量 ×{sourceIds.length}）</option>
                  {sourceIds.map((id) => (
                    <option key={id} value={id}>
                      仅 {id} 发热，其余为零
                    </option>
                  ))}
                </select>
                {allocation !== 'mapped' && (
                  <input
                    className="bg-well border border-line rounded-xs px-2 py-0.5 text-[11px] font-mono text-fg w-44"
                    value={powerChannel}
                    onChange={(e) => setPowerChannel(e.target.value)}
                    placeholder="多路时填完整功率通道名"
                  />
                )}
                <span className="text-fg-muted">
                  取公共时间窗；已绑定 P(T) 时按环境温度折算倍率，闭环后能量会随温升变化。
                </span>
              </div>
            )}

            <div className="overflow-x-auto border border-line rounded-xs">
              <table className="w-full text-left font-mono text-[10.5px] tabular-nums">
                <thead className="bg-panel border-b border-line text-fg-muted text-[10px]">
                  <tr>
                    <th className="px-2 py-1">阶段名称</th>
                    <th className="px-1.5 py-1 w-20">时长(s)</th>
                    {sourceIds.map((id) => (
                      <th key={id} className="px-1.5 py-1 text-right">
                        {id}
                        <span className="text-[9px] text-fg-muted ml-0.5">
                          {powerBindings[id] ? '(×)' : '(W)'}
                        </span>
                      </th>
                    ))}
                    <th className="px-1.5 py-1 w-14 text-center">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line/60">
                  {stages.map((st, sIdx) => (
                    <tr key={st.id} className="hover:bg-hover/20">
                      <td className="px-1.5 py-1">
                        <input
                          type="text"
                          value={st.label}
                          onChange={(e) =>
                            setStages((prev) =>
                              prev.map((row, i) => (i === sIdx ? { ...row, label: e.target.value } : row)),
                            )
                          }
                          className="w-28 bg-panel border border-line rounded-xs px-1.5 py-0.5 text-fg text-[10.5px]"
                        />
                      </td>
                      <td className="px-1.5 py-1">
                        <input
                          type="number"
                          step="0.5"
                          min="0.01"
                          value={st.durationSec}
                          onChange={(e) => {
                            const v = parseFloat(e.target.value);
                            setStages((prev) =>
                              prev.map((row, i) =>
                                i === sIdx ? { ...row, durationSec: Number.isFinite(v) && v > 0 ? v : 1 } : row,
                              ),
                            );
                          }}
                          className="w-16 bg-panel border border-line rounded-xs px-1 py-0.5 text-fg text-right"
                        />
                      </td>
                      {sourceIds.map((id) => {
                        const isBound = Boolean(powerBindings[id]);
                        const cellVal = isBound ? stageScale(st, id) : st.fixedPowerW[id];
                        return (
                          <td key={id} className="px-1 py-1 text-right">
                            <input
                              type="number"
                              step="any"
                              min="0"
                              placeholder="必填"
                              value={Number.isFinite(cellVal) ? cellVal : ''}
                              onChange={(e) => {
                                const v = parseFloat(e.target.value);
                                const safeV = Number.isFinite(v) && v >= 0 ? v : 0;
                                setStages((prev) =>
                                  prev.map((row, i) => {
                                    if (i !== sIdx) return row;
                                    if (isBound) {
                                      return {
                                        ...row,
                                        modelScale: { ...(row.modelScale ?? {}), [id]: safeV },
                                      };
                                    }
                                    return {
                                      ...row,
                                      fixedPowerW: { ...row.fixedPowerW, [id]: safeV },
                                      modelScale: { ...row.modelScale, [id]: safeV===0 ? 0 : undefined },
                                    };
                                  }),
                                );
                              }}
                              className={`w-14 bg-panel border rounded-xs px-1 py-0.5 text-right ${
                                isBound ? 'border-cyan-600/50 text-cyan-200' : 'border-line text-fg'
                              }`}
                            />
                          </td>
                        );
                      })}
                      <td className="px-1 py-1 text-center">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            title="复制阶段"
                            onClick={() =>
                              setStages((prev) => [
                                ...prev.slice(0, sIdx + 1),
                                {
                                  ...st,
                                  id: `st_${Date.now()}_${sIdx}`,
                                  label: `${st.label} (副本)`,
                                  fixedPowerW: { ...st.fixedPowerW },
                                  modelScale: { ...(st.modelScale ?? {}) },
                                },
                                ...prev.slice(sIdx + 1),
                              ])
                            }
                            className="p-0.5 text-fg-muted hover:text-fg cursor-pointer"
                          >
                            <Copy className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            title="删除阶段"
                            disabled={stages.length <= 1}
                            onClick={() => setStages((prev) => prev.filter((_, i) => i !== sIdx))}
                            className="p-0.5 text-fg-muted hover:text-rose-300 disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Results Area */}
          {batchResult ? (
            <div className="space-y-2.5">
              {batchResult.warnings.length > 0 && (
                <div className="px-2.5 py-1.5 bg-amber-950/40 border border-amber-600/50 text-amber-200 rounded-sm font-mono text-[10px]">
                  {batchResult.warnings.join(' | ')}
                </div>
              )}

              {/* Multi-MOS KPI Strip */}
              {(() => {
                const okRuns = batchResult.runs.filter((r) => r.result.valid);
                const sorted = [...okRuns].sort((a, b) => a.result.hotspotTempC - b.result.hotspotTempC);
                const coolest = sorted[0];
                const hottest = sorted[sorted.length - 1];
                return (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-xs tabular-nums">
                    <div className="bg-well border border-line rounded-sm px-2.5 py-2">
                      <div className="font-sans text-[11px] text-fg-muted">对比 MOS / 管位数</div>
                      <div className="text-cyan-300 font-semibold text-sm mt-0.5">
                        {okRuns.length} 颗 × {sourceIds.length} 管位
                      </div>
                    </div>
                    <div className="bg-well border border-line rounded-sm px-2.5 py-2">
                      <div className="font-sans text-[11px] text-fg-muted">最低峰值（最优）</div>
                      <div className="text-emerald-300 font-semibold text-sm mt-0.5 truncate" title={coolest?.label}>
                        {coolest ? `${coolest.devicePartNumber || coolest.label} · ${coolest.result.hotspotTempC.toFixed(1)} °C` : '--'}
                      </div>
                    </div>
                    <div className="bg-well border border-line rounded-sm px-2.5 py-2">
                      <div className="font-sans text-[11px] text-fg-muted">最高峰值（最热）</div>
                      <div className="text-amber-300 font-semibold text-sm mt-0.5 truncate" title={hottest?.label}>
                        {hottest ? `${hottest.devicePartNumber || hottest.label} · ${hottest.result.hotspotTempC.toFixed(1)} °C` : '--'}
                      </div>
                    </div>
                    <div className="bg-well border border-line rounded-sm px-2.5 py-2">
                      <div className="font-sans text-[11px] text-fg-muted">温差 / 计算耗时</div>
                      <div className="text-fg font-semibold text-sm mt-0.5">
                        {coolest && hottest
                          ? `${(hottest.result.hotspotTempC - coolest.result.hotspotTempC).toFixed(1)} K · ${solveMs.toFixed(0)} ms`
                          : `${solveMs.toFixed(0)} ms`}
                      </div>
                    </div>
                  </div>
                );
              })()}

              {/* Multi-MOS Same-Color-Per-MOS Dual SVG Plots */}
              {batchResult.runs.some((r) => r.result.valid && r.result.mode === 'transient') && (
                <div className="bg-well border border-line rounded-sm p-2.5">
                  {renderMultiMosBatchCharts(
                    batchResult,
                    isJunctionPlane,
                    batchHiddenMosIds,
                    (id) =>
                      setBatchHiddenMosIds((prev) => {
                        const next = new Set(prev);
                        if (next.has(id)) next.delete(id);
                        else next.add(id);
                        return next;
                      }),
                    batchFocusPosId,
                    setBatchFocusPosId,
                  )}
                </div>
              )}

              {/* Multi-MOS Per-Position Peak Matrix Table */}
              <div className="bg-well border border-line rounded-sm overflow-hidden">
                <div className="px-2.5 py-1.5 bg-elevated border-b border-line flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  <span className="font-semibold text-fg">
                    多 MOS 各管位峰值温度对比（替换位：{batchResult.sweptSourceIds.join('/')}
                    {batchResult.fixedSourceIds.length > 0 ? ` · 固定功耗位：${batchResult.fixedSourceIds.join('/')}` : ''}）
                  </span>
                  <span className="font-mono text-[10px] text-fg-muted">
                    Tamb = {tAmbC.toFixed(1)} °C
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left font-mono text-[10.5px] tabular-nums whitespace-nowrap">
                    <thead className="bg-panel border-b border-line text-fg-muted text-[10px]">
                      <tr>
                        <th className="px-2 py-1">MOS 型号</th>
                        <th className="px-2 py-1 text-right">最热点峰值</th>
                        {sourceIds.map((sid) => {
                          const isSwept = batchResult.sweptSourceIds.includes(sid);
                          return (
                            <th key={sid} className="px-2 py-1 text-right">
                              {sid}
                              <span className="text-[9px] ml-0.5 text-fg-muted">
                                {isSwept ? '(MOS)' : '(固定)'}
                              </span>
                            </th>
                          );
                        })}
                        <th className="px-2 py-1 text-right">最小余量</th>
                        <th className="px-2 py-1 text-right">总能量(J)</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line/60">
                      {batchResult.runs.map((run) => {
                        const res = run.result;
                        const minMargin = res.summaries.reduce<number | null>((acc, s) => {
                          if (s.minMarginC === null) return acc;
                          return acc === null ? s.minMarginC : Math.min(acc, s.minMarginC);
                        }, null);
                        return (
                          <tr key={run.candidateId} className="hover:bg-hover/25">
                            <td className="px-2 py-1 font-semibold text-fg">
                              <span className="inline-flex items-center gap-1.5">
                                <span
                                  className="inline-block w-2.5 h-2.5 rounded-full shrink-0"
                                  style={{ backgroundColor: run.color }}
                                />
                                <span>{run.devicePartNumber || run.label}</span>
                              </span>
                              {!res.valid && (
                                <span className="ml-1.5 text-[9.5px] text-rose-400">
                                  [{res.errors[0] || '失败'}]
                                </span>
                              )}
                            </td>
                            <td className="px-2 py-1 text-right font-semibold text-amber-300">
                              {res.valid ? `${res.hotspotSourceId ?? '--'} · ${res.hotspotTempC.toFixed(1)} °C` : '--'}
                            </td>
                            {sourceIds.map((sid) => {
                              const s = res.summaries.find((x) => x.sourceId === sid);
                              const peak = s ? (s.tJPeakC ?? s.tPadPeakC) : null;
                              return (
                                <td key={sid} className="px-2 py-1 text-right text-fg-secondary">
                                  {res.valid && peak !== null ? `${peak.toFixed(1)} °C` : '--'}
                                </td>
                              );
                            })}
                            <td
                              className={`px-2 py-1 text-right font-semibold ${
                                minMargin === null
                                  ? 'text-fg-muted'
                                  : minMargin < 0
                                    ? 'text-rose-400'
                                    : 'text-emerald-300'
                              }`}
                            >
                              {!res.valid || minMargin === null
                                ? '--'
                                : minMargin >= 0
                                  ? `+${minMargin.toFixed(1)} °C`
                                  : `${minMargin.toFixed(1)} °C`}
                            </td>
                            <td className="px-2 py-1 text-right text-fg-secondary">
                              {res.valid ? res.totalInputEnergyJ.toFixed(1) : '--'}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ) : result ? (
            <div className="space-y-2.5">
              {result.thermalRunawayDetected && (
                <div className="flex items-center gap-2 px-3 py-2 bg-rose-950/70 border border-rose-500/70 text-rose-200 rounded-sm font-mono text-[11px]">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>检测到电热正反馈热失控（超过安全截断温度），求解已安全终止。</span>
                </div>
              )}

              {result.warnings.length > 0 && (
                <div className="px-2.5 py-1.5 bg-amber-950/40 border border-amber-600/50 text-amber-200 rounded-sm font-mono text-[10px]">
                  {result.warnings.join(' | ')}
                </div>
              )}

              {/* KPI Strip */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-xs tabular-nums">
                <div className="bg-well border border-line rounded-sm px-2.5 py-2">
                  <div className="font-sans text-[11px] text-fg-muted">最热节点 / 峰值</div>
                  <div className="text-amber-300 font-semibold text-sm mt-0.5">
                    {result.hotspotSourceId ?? '--'} · {result.hotspotTempC.toFixed(1)} °C
                  </div>
                </div>
                <div className="bg-well border border-line rounded-sm px-2.5 py-2">
                  <div className="font-sans text-[11px] text-fg-muted">最高焊盘 T_pad</div>
                  <div className={`font-semibold text-sm mt-0.5 ${isJunctionPlane ? 'text-fg-muted' : 'text-cyan-300'}`}>
                    {isJunctionPlane
                      ? 'N/A（结温矩阵）'
                      : `${Math.max(...result.summaries.map((s) => s.tPadPeakC)).toFixed(1)} °C`}
                  </div>
                </div>
                <div className="bg-well border border-line rounded-sm px-2.5 py-2">
                  <div className="font-sans text-[11px] text-fg-muted">最高结温 T_j</div>
                  <div className={`font-semibold text-sm mt-0.5 ${hasAnyJunctionInResult ? 'text-rose-300' : 'text-fg-muted'}`}>
                    {hasAnyJunctionInResult
                      ? `${Math.max(
                          ...result.summaries.map((s) => s.tJPeakC ?? -Infinity),
                        ).toFixed(1)} °C`
                      : 'N/A（仅焊盘）'}
                  </div>
                </div>
                <div className="bg-well border border-line rounded-sm px-2.5 py-2">
                  <div className="font-sans text-[11px] text-fg-muted">总能量 / 耗时</div>
                  <div className="text-emerald-300 font-semibold text-sm mt-0.5">
                    {result.totalInputEnergyJ.toFixed(1)} J · {solveMs.toFixed(1)} ms
                  </div>
                </div>
              </div>

              {/* Dual SVG Plots (transient only) */}
              {result.mode === 'transient' && (
                <div className="bg-well border border-line rounded-sm p-2.5">
                  {renderDualSvgCharts(result, isJunctionPlane)}
                </div>
              )}

              {/* Per-Source Summary Table */}
              <div className="bg-well border border-line rounded-sm overflow-hidden">
                <div className="px-2.5 py-1.5 bg-elevated border-b border-line flex items-center justify-between text-[11px]">
                  <span className="font-semibold text-fg">各管位热仿真明细</span>
                  <span className="font-mono text-[10px] text-fg-muted">
                    Tamb = {result.tAmbC.toFixed(1)} °C · {result.modelKind}
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left font-mono text-[10.5px] tabular-nums">
                    <thead className="bg-panel border-b border-line text-fg-muted text-[10px]">
                      <tr>
                        <th className="px-2 py-1">管位</th>
                        <th className="px-2 py-1 text-right">焊盘峰值 T_pad</th>
                        <th className="px-2 py-1 text-right">温升 ΔT_pad</th>
                        <th className="px-2 py-1 text-right">结温峰值 T_j</th>
                        <th className="px-2 py-1 text-right">峰值时刻</th>
                        <th className="px-2 py-1 text-right">功耗(初→峰)</th>
                        <th className="px-2 py-1 text-right">温度余量</th>
                        <th className="px-2 py-1 text-right">能量(J)</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line/60">
                      {result.summaries.map((s) => {
                        const over = s.minMarginC !== null && s.minMarginC < 0;
                        const peakTime = s.tJPeakTimeSec ?? s.tPadPeakTimeSec;
                        return (
                          <tr key={s.sourceId} className="hover:bg-hover/25">
                            <td className="px-2 py-1 font-semibold text-fg">{s.sourceId}</td>
                            <td className={`px-2 py-1 text-right ${isJunctionPlane ? 'text-fg-muted' : 'text-cyan-300'}`}>
                              {isJunctionPlane ? 'N/A' : `${s.tPadPeakC.toFixed(2)} °C`}
                            </td>
                            <td className="px-2 py-1 text-right text-fg-secondary">
                              {isJunctionPlane ? '--' : `+${s.dTPadPeakK.toFixed(2)} K`}
                            </td>
                            <td className="px-2 py-1 text-right text-rose-300">
                              {s.tJPeakC !== null ? `${s.tJPeakC.toFixed(2)} °C` : 'N/A'}
                            </td>
                            <td className="px-2 py-1 text-right text-fg-muted">{peakTime.toFixed(2)} s</td>
                            <td className="px-2 py-1 text-right text-amber-200">
                              {s.pStartW.toFixed(2)} → {s.pPeakW.toFixed(2)} W
                            </td>
                            <td
                              className={`px-2 py-1 text-right font-semibold ${
                                s.minMarginC === null
                                  ? 'text-fg-muted'
                                  : over
                                    ? 'text-rose-400'
                                    : 'text-emerald-300'
                              }`}
                            >
                              {s.minMarginC === null
                                ? '--'
                                : s.minMarginC >= 0
                                  ? `+${s.minMarginC.toFixed(1)} °C`
                                  : `${s.minMarginC.toFixed(1)} °C`}
                            </td>
                            <td className="px-2 py-1 text-right text-fg-secondary">
                              {s.totalEnergyJ.toFixed(2)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ) : (
            <div className="bg-well border border-line border-dashed rounded-sm p-6 text-center space-y-1.5">
              <div className="text-xs font-semibold text-fg">准备就绪 · 点击右上角「运行仿真」</div>
              <p className="text-[11.5px] text-fg-muted max-w-xl mx-auto leading-relaxed">
                支持四管全桥 (Q1~Q4)、六管 FOC (AH~CL) 与任意 N×N 独立 RC 矩阵多热源耦合求解，可直接接入热阻页实测 RC、损耗页直提/分项 P(T) 或 MOS 选型台 WCCA P(T)，并可叠加 4 阶结→焊盘封装模型实现电热闭环。
              </p>
            </div>
          )}

          {/* Phase 2 Advanced Analysis Panel: Identical-PCB Multi-MOS Comparison & Allowable Power/Duration Lookup */}
          {showAdvancedTools && (
            <div className="bg-well border border-accent/40 rounded-sm p-2.5 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-1.5 border-b border-line">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setAdvancedTab('compare')}
                    className={`px-2.5 py-1 rounded-xs text-[11px] font-medium cursor-pointer ${
                      advancedTab === 'compare'
                        ? 'bg-accent text-accent-fg font-semibold'
                        : 'bg-panel text-fg-secondary hover:text-fg border border-line'
                    }`}
                  >
                    同板多管热对比 ({powerModels.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setAdvancedTab('allowable')}
                    className={`px-2.5 py-1 rounded-xs text-[11px] font-medium cursor-pointer ${
                      advancedTab === 'allowable'
                        ? 'bg-accent text-accent-fg font-semibold'
                        : 'bg-panel text-fg-secondary hover:text-fg border border-line'
                    }`}
                  >
                    许用功率 / 时长反查
                  </button>
                </div>

                {advancedTab === 'compare' && (
                  <button
                    type="button"
                    onClick={handleRunCandidateComparison}
                    className="wvp-btn-primary inline-flex items-center gap-1 px-2.5 py-1 rounded-xs text-[11px] font-medium cursor-pointer"
                  >
                    <Play className="w-3 h-3" />
                    <span>同工况 P(T) 对比</span>
                  </button>
                )}
              </div>

              {advancedTab === 'compare' && (
                <div className="space-y-2">
                  <p className="text-[11px] text-fg-muted leading-relaxed">
                    固定当前 PCB 热网络（{activeModel.name}）、4阶封装 RC（{configuredPkgCount}/{sourceIds.length}）、Tamb={tAmbC}°C 与任务剖面，按首管参考曲线的来源、温度域和工况筛选。请确认各管封装匹配、倍率及关断段；全部按最劣单管是假设工况。
                  </p>
                  {compareResult && compareResult.rows.length > 0 ? (
                    <div className="overflow-x-auto border border-line rounded-xs">
                      <table className="w-full text-left font-mono text-[10.5px] tabular-nums">
                        <thead className="bg-panel border-b border-line text-fg-muted text-[10px]">
                          <tr>
                            <th className="px-2 py-1">#</th>
                            <th className="px-2 py-1">候选器件 / 模型</th>
                            <th className="px-2 py-1">最热点</th>
                            <th className="px-2 py-1 text-right">最高 Tj</th>
                            <th className="px-2 py-1 text-right">最高 Tpad</th>
                            <th className="px-2 py-1 text-right">温度余量</th>
                            <th className="px-2 py-1 text-right">整板功耗(初→峰)</th>
                            <th className="px-2 py-1 text-right">总能量</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-line/60">
                          {compareResult.rows.map((row) => (
                            <tr
                              key={row.candidateId}
                              className={row.rank === 1 && row.valid ? 'bg-emerald-950/20' : ''}
                            >
                              <td className="px-2 py-1 font-semibold text-fg-secondary">
                                {!row.valid ? '—' : row.candidateId===compareResult.bestCandidateId ? '★ 1' : row.rank}
                              </td>
                              <td className="px-2 py-1 text-fg font-semibold">
                                {row.devicePartNumber || row.label} {row.error && <span className="text-rose-400">{row.error}</span>}
                                {row.thermalRunawayDetected && (
                                  <span className="ml-1.5 text-[9.5px] text-rose-400">[热失控]</span>
                                )}
                              </td>
                              <td className="px-2 py-1 text-fg-secondary">{row.hotspotSourceId ?? '--'}</td>
                              <td className="px-2 py-1 text-right text-rose-300">
                                {row.tJPeakC !== null ? `${row.tJPeakC.toFixed(1)} °C` : 'N/A'}
                              </td>
                              <td className="px-2 py-1 text-right text-cyan-300">
                                {Number.isFinite(row.tPadPeakC) ? `${row.tPadPeakC.toFixed(1)} °C` : '--'}
                              </td>
                              <td
                                className={`px-2 py-1 text-right font-semibold ${
                                  row.minMarginC === null
                                    ? 'text-fg-muted'
                                    : row.minMarginC < 0
                                      ? 'text-rose-400'
                                      : 'text-emerald-300'
                                }`}
                              >
                                {row.minMarginC === null
                                  ? '--'
                                  : row.minMarginC >= 0
                                    ? `+${row.minMarginC.toFixed(1)} °C`
                                    : `${row.minMarginC.toFixed(1)} °C`}
                              </td>
                              <td className="px-2 py-1 text-right text-amber-200">
                                {row.pStartTotalW.toFixed(1)} → {row.pPeakTotalW.toFixed(1)} W
                              </td>
                              <td className="px-2 py-1 text-right text-fg-secondary">
                                {row.totalEnergyJ.toFixed(1)} J
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div className="text-[11px] text-fg-muted bg-panel border border-line rounded-xs p-2.5">
                      点击右上角「同工况 P(T) 对比」开始对比（可在 MOS 选型台勾选多管后点击「多管送热对比」一键送入）。
                    </div>
                  )}
                </div>
              )}

              {advancedTab === 'allowable' && (
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                    <label className="inline-flex items-center gap-1.5 text-fg-secondary">
                      <span>目标温度上限 T_limit</span>
                      <input
                        type="number"
                        step="5"
                        value={targetLimitC}
                        onChange={(e) => setTargetLimitC(parseFloat(e.target.value) || 150)}
                        className="w-16 bg-panel border border-line rounded-xs px-1.5 py-0.5 text-fg text-center"
                      />
                      <span>°C</span>
                    </label>
                    <button
                      type="button"
                      onClick={handleLookupAllowablePower}
                      className="px-2.5 py-1 bg-cyan-950/70 hover:bg-cyan-900/70 border border-cyan-500/60 text-cyan-200 rounded-xs cursor-pointer"
                    >
                      反查许用功率倍率
                    </button>
                    <button
                      type="button"
                      onClick={handleLookupAllowableDuration}
                      className="px-2.5 py-1 bg-amber-950/70 hover:bg-amber-900/70 border border-amber-500/60 text-amber-200 rounded-xs cursor-pointer"
                    >
                      反查最长许用时长 t_max
                    </button>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2 font-mono text-[10.5px]">
                    {allowablePowerRes && (
                      <div className="bg-panel border border-line rounded-xs p-2 space-y-1">
                        <div className="text-cyan-300 font-semibold">
                          许用功率反查：{allowablePowerRes.valid ? `${allowablePowerRes.scaleFactor.toFixed(3)}×` : '不可用'}
                        </div>
                        <div className="text-fg-secondary leading-relaxed">{allowablePowerRes.note}</div>
                      </div>
                    )}
                    {allowableDurRes && (
                      <div className="bg-panel border border-line rounded-xs p-2 space-y-1">
                        <div className="text-amber-300 font-semibold">
                          许用脉冲时长反查：
                          {allowableDurRes.valid
                            ? allowableDurRes.windowLimited
                              ? `仅验证到 ${allowableDurRes.maxDurationSec}s，未确定上限`
                              : `${allowableDurRes.maxDurationSec.toFixed(3)} s`
                            : '不可用'}
                        </div>
                        <div className="text-fg-secondary leading-relaxed">{allowableDurRes.note}</div>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Quiet Solver Attribution Footer */}
      <details className="pt-1 border-t border-line/70 text-[11px] text-fg-muted">
        <summary className="cursor-pointer select-none hover:text-fg-secondary">
          物理 RC 瞬态求解器 · TherMOS 模态积分 / 零热容隐式欧拉 · MIT 许可说明
        </summary>
        <pre className="mt-1.5 p-2 bg-well border border-line rounded-xs font-mono text-[10.5px] text-fg-secondary whitespace-pre-wrap max-h-48 overflow-y-auto">
          {thermalLicense}
        </pre>
      </details>

      {/* 4-Stage Junction-to-Pad RC Modal */}
      <PackageRcModal
        open={pkgModalOpen}
        sources={modalSources}
        initialTargetId={pkgModalTarget}
        packageModels={packageModels}
        onApplyToAll={(model) => {
          const next: Partial<Record<ThermalSourceId, PackageRcModel>> = {};
          for (const id of sourceIds) next[id] = model;
          setPackageModels(next);
          onNotify(`已一键将 4阶 RC 结→焊盘模型应用到全部 ${sourceIds.length} 颗 MOS。`, 'info');
        }}
        onApplyToOne={(srcId, model) => {
          setPackageModels((prev) => ({ ...prev, [srcId]: model }));
          onNotify(`已将 4阶 RC 结→焊盘模型单独应用到 ${srcId}。`, 'info');
        }}
        onClearOne={(srcId) => {
          setPackageModels((prev) => {
            const copy = { ...prev };
            delete copy[srcId];
            return copy;
          });
        }}
        onClearAll={() => setPackageModels({})}
        onClose={() => setPkgModalOpen(false)}
      />
    </div>
  );
};

export default MultiHeatSourcePanel;
