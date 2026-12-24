/**
 * Pure ThermalResult -> WAVE-Test Pro Oscilloscope TabState Adapter
 * (Zero DOM / React dependencies)
 *
 * Emits an independent second-scale oscilloscope tab containing:
 * - Tpad_<ID>_C (pad temperature)
 * - dTpad_<ID>_K (pad rise above Tamb)
 * - Tj_<ID>_C (ONLY when that source has a valid junction model!)
 * - P_<ID>_W (dynamic injected power, showing P(t) drift under electro-thermal feedback)
 * - Tamb_C (reference ambient line)
 */

import type { SamplingMetadata, TabState, WaveformChannel } from '../types/models';
import type { ThermalResult } from '../contracts/thermalContracts';

const TRACE_COLORS = [
  '#38bdf8', // sky
  '#fb7185', // rose
  '#34d399', // emerald
  '#fbbf24', // amber
  '#c084fc', // purple
  '#22d3ee', // cyan
];

const POWER_COLORS = [
  '#0284c7',
  '#e11d48',
  '#059669',
  '#d97706',
  '#9333ea',
  '#0891b2',
];

function buildThermalSamplingMeta(t: Float64Array): SamplingMetadata {
  const n = t.length;
  const tStart = n > 0 ? t[0] : 0;
  const tEnd = n > 1 ? t[n - 1] : tStart + 1;
  const dts: number[] = [];
  for (let i = 1; i < n; i++) {
    const d = t[i] - t[i - 1];
    if (Number.isFinite(d) && d > 0) dts.push(d);
  }
  dts.sort((a, b) => a - b);
  const medianDt = dts.length > 0 ? dts[Math.floor(dts.length / 2)] : null;
  const meanDt = dts.length > 0 ? dts.reduce((a, b) => a + b, 0) / dts.length : null;
  const minDt = dts.length > 0 ? dts[0] : null;
  const maxDt = dts.length > 0 ? dts[dts.length - 1] : null;
  const isUniform = minDt !== null && maxDt !== null && maxDt - minDt <= 1e-6 * Math.max(1, maxDt);

  return {
    dataProvenance: 'simulated_switching',
    sourceModel: 'wave_multi_source_thermal_sim',
    originalSampleCount: n,
    originalTimeStart: tStart,
    originalTimeEnd: tEnd,
    isUniformSampling: isUniform,
    nominalDt: medianDt,
    medianDt,
    meanDt,
    minDt,
    maxDt,
    jitterRms: 0,
    jitterMax: 0,
    droppedSamples: 0,
    invalidSamples: 0,
    sampleRate: medianDt && medianDt > 0 ? 1 / medianDt : null,
    qualityStatus: isUniform ? 'uniform' : 'non-uniform',
    gapCount: 0,
    gapIndices: [],
    signalNanCount: 0,
    timebasePolicy: 'adaptive-solver',
  };
}

export function buildThermalResultScopeTab(result: ThermalResult): TabState {
  const nPts = result.timeSec.length;
  const isSingle = nPts <= 1;
  const timeArr = isSingle ? new Float64Array([0, 1]) : new Float64Array(result.timeSec);
  const meta = buildThermalSamplingMeta(timeArr);

  const toFloat32 = (src: Float64Array): Float32Array => {
    if (isSingle) {
      const v0 = src[0] ?? 0;
      return new Float32Array([v0, v0]);
    }
    const out = new Float32Array(src.length);
    for (let i = 0; i < src.length; i++) out[i] = src[i];
    return out;
  };

  const channels: Record<string, WaveformChannel> = {};
  const drawOrder: string[] = [];

  const addChannel = (
    key: string,
    name: string,
    unit: string,
    v: Float32Array,
    color: string,
    visible: boolean,
    isPower: boolean,
  ) => {
    let mn = Infinity;
    let mx = -Infinity;
    for (let i = 0; i < v.length; i++) {
      const val = v[i];
      if (!Number.isFinite(val)) continue;
      if (val < mn) mn = val;
      if (val > mx) mx = val;
    }
    if (!Number.isFinite(mn) || !Number.isFinite(mx)) {
      mn = 0;
      mx = 1;
    } else if (Math.abs(mx - mn) < 1e-6) {
      mn -= 0.5;
      mx += 0.5;
    } else {
      const pad = (mx - mn) * 0.12;
      mn -= pad;
      mx += pad;
    }

    const id = `tsim_${key}_${Date.now()}_${drawOrder.length}`;
    channels[id] = {
      id,
      name,
      unit,
      color,
      t: new Float64Array(timeArr),
      v,
      visible,
      vMin: mn,
      vMax: mx,
      coupling: 'DC',
      inverted: false,
      isMath: isPower,
      channelKind: isPower ? 'computed' : 'raw',
      derivedKind: isPower ? 'power' : undefined,
      derivedBadge: isPower ? 'P(T)' : 'THM',
      sourceChannelIds: [],
      fs: meta.sampleRate,
      dt: meta.medianDt,
      metadata: {
        ...meta,
        gapIndices: [],
      },
    };
    drawOrder.push(id);
  };

  result.sourceIds.forEach((id, idx) => {
    const color = TRACE_COLORS[idx % TRACE_COLORS.length];
    const pColor = POWER_COLORS[idx % POWER_COLORS.length];
    const hasJ = Boolean(result.tJSeriesC[id]);

    if (hasJ) {
      addChannel(`tj_${id}`, `Tj_${id}_C`, '°C', toFloat32(result.tJSeriesC[id]), color, true, false);
    }
    addChannel(`tpad_${id}`, `Tpad_${id}_C`, '°C', toFloat32(result.tPadSeriesC[id]), color, !hasJ, false);
    addChannel(`dtpad_${id}`, `dTpad_${id}_K`, 'K', toFloat32(result.dTPadSeriesK[id]), color, false, false);
    addChannel(`p_${id}`, `P_${id}_W`, 'W', toFloat32(result.powerSeriesW[id]), pColor, true, true);
  });

  const ambArr = new Float32Array(timeArr.length).fill(result.tAmbC);
  addChannel('tamb', 'Tamb_C', '°C', ambArr, '#94a3b8', false, false);

  const topoLabel = result.topology === 'foc_6' ? '6管FOC' : '4管全桥';
  const activeChannelId = drawOrder[0] || '';
  const hotspotSummary = result.summaries.find((s) => s.sourceId === result.hotspotSourceId);
  const peakTime = hotspotSummary
    ? (hotspotSummary.tJPeakTimeSec ?? hotspotSummary.tPadPeakTimeSec)
    : (timeArr[timeArr.length - 1] ?? 1);
  const tEnd = timeArr[timeArr.length - 1] ?? 1;

  return {
    id: `tab_tsim_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    fileName: `热仿真_${topoLabel}_${result.hotspotSourceId ?? ''}_${result.hotspotTempC.toFixed(1)}C`,
    channels,
    drawOrder,
    activeChannelId,
    separateView: true,
    plotMode: 'time',
    view: { startIndex: 0, endIndex: Math.max(1, timeArr.length) },
    cursors: {
      enabled: true,
      mode: 'x',
      x1: peakTime,
      x2: tEnd,
      y1: result.tAmbC,
      y2: result.hotspotTempC,
      trackingChannel: activeChannelId,
    },
    measurementGate: 'view',
    selectedMeasurements: [],
    triggerConfig: {
      enabled: false,
      channelId: activeChannelId,
      type: 'rising',
      level: result.tAmbC,
      positionPercent: 15,
    },
    fftOptions: {
      window: 'hann',
      scale: 'db',
      range: 'view',
      removeDC: true,
      zeroPadding: 1,
    },
    motorConfig: { enabled: false, rpm: null, polePairs: null },
    annotations: [],
    annotationMode: false,
    annotationsVisible: true,
    isOverlap: false,
  };
}

export function buildMultiMosBatchScopeTab(
  batch: import('../modules/thermalSimulation/core/advancedAnalysis').MultiMosBatchSimulationResult,
): TabState {
  const validRuns = batch.runs.filter((r) => r.result.valid);
  const firstRun = validRuns[0];
  if (!firstRun) {
    return buildThermalResultScopeTab(batch.runs[0].result);
  }
  const refRes = firstRun.result;
  const channels: Record<string, WaveformChannel> = {};
  const drawOrder: string[] = [];

  const toFloat32 = (src: Float64Array, isSingle: boolean): Float32Array => {
    if (isSingle) {
      const v0 = src[0] ?? 0;
      return new Float32Array([v0, v0]);
    }
    const out = new Float32Array(src.length);
    for (let i = 0; i < src.length; i++) out[i] = src[i];
    return out;
  };

  let maxTimeLen = 1;
  let globalHotspotC = refRes.tAmbC;
  let globalEndSec = 1;

  validRuns.forEach((run, runIdx) => {
    const res = run.result;
    const isSingle = res.timeSec.length <= 1;
    const timeArr = isSingle ? new Float64Array([0, 1]) : new Float64Array(res.timeSec);
    const meta = buildThermalSamplingMeta(timeArr);
    maxTimeLen = Math.max(maxTimeLen, timeArr.length);
    globalHotspotC = Math.max(globalHotspotC, res.hotspotTempC);
    globalEndSec = Math.max(globalEndSec, timeArr[timeArr.length - 1] ?? 1);

    const shortMos = (run.devicePartNumber || run.label)
      .replace(/\s*\[.*?\]\s*/g, '')
      .replace(/[^A-Za-z0-9_\u4e00-\u9fa5-]/g, '_')
      .slice(0, 20) || `MOS${runIdx + 1}`;
    const mosColor = run.color;

    const addCh = (
      key: string,
      name: string,
      unit: string,
      v: Float32Array,
      visible: boolean,
      isPower: boolean,
    ) => {
      let mn = Infinity;
      let mx = -Infinity;
      for (let i = 0; i < v.length; i++) {
        const val = v[i];
        if (!Number.isFinite(val)) continue;
        if (val < mn) mn = val;
        if (val > mx) mx = val;
      }
      if (!Number.isFinite(mn) || !Number.isFinite(mx)) {
        mn = 0;
        mx = 1;
      } else if (Math.abs(mx - mn) < 1e-6) {
        mn -= 0.5;
        mx += 0.5;
      } else {
        const pad = (mx - mn) * 0.12;
        mn -= pad;
        mx += pad;
      }
      const id = `tsim_batch_${runIdx}_${key}_${Date.now()}_${drawOrder.length}`;
      channels[id] = {
        id,
        name,
        unit,
        color: mosColor,
        t: new Float64Array(timeArr),
        v,
        visible,
        vMin: mn,
        vMax: mx,
        coupling: 'DC',
        inverted: false,
        isMath: isPower,
        channelKind: isPower ? 'computed' : 'raw',
        derivedKind: isPower ? 'power' : undefined,
        derivedBadge: isPower ? 'P(T)' : shortMos,
        sourceChannelIds: [],
        fs: meta.sampleRate,
        dt: meta.medianDt,
        metadata: { ...meta, gapIndices: [] },
      };
      drawOrder.push(id);
    };

    res.sourceIds.forEach((sid) => {
      const hasJ = Boolean(res.tJSeriesC[sid]);
      if (hasJ) {
        addCh(`tj_${sid}`, `${shortMos}_Tj_${sid}`, '°C', toFloat32(res.tJSeriesC[sid], isSingle), true, false);
      } else {
        addCh(`tpad_${sid}`, `${shortMos}_Tpad_${sid}`, '°C', toFloat32(res.tPadSeriesC[sid], isSingle), true, false);
      }
      addCh(`p_${sid}`, `${shortMos}_P_${sid}`, 'W', toFloat32(res.powerSeriesW[sid], isSingle), false, true);
    });
  });

  const activeChannelId = drawOrder[0] || '';
  const nPos = refRes.sourceIds.length;
  return {
    id: `tab_tsim_batch_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    fileName: `多MOS热对比_${validRuns.length}管×${nPos}位_${globalHotspotC.toFixed(1)}C`,
    channels,
    drawOrder,
    activeChannelId,
    separateView: true,
    plotMode: 'time',
    view: { startIndex: 0, endIndex: Math.max(1, maxTimeLen) },
    cursors: {
      enabled: true,
      mode: 'x',
      x1: 0,
      x2: globalEndSec,
      y1: refRes.tAmbC,
      y2: globalHotspotC,
      trackingChannel: activeChannelId,
    },
    measurementGate: 'view',
    selectedMeasurements: [],
    triggerConfig: {
      enabled: false,
      channelId: activeChannelId,
      type: 'rising',
      level: refRes.tAmbC,
      positionPercent: 15,
    },
    fftOptions: {
      window: 'hann',
      scale: 'db',
      range: 'view',
      removeDC: true,
      zeroPadding: 1,
    },
    motorConfig: { enabled: false, rpm: null, polePairs: null },
    annotations: [],
    annotationMode: false,
    annotationsVisible: true,
    isOverlap: false,
  };
}
