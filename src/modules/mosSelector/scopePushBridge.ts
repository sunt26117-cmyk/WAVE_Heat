/**
 * MOSFET WCCA WavePacket -> WAVE-Test Pro Oscilloscope Bridge
 * Converts high-precision L1 (WCCA timing) and L2 (charge-integration) WavePackets
 * from the MOS Selector waveform engine into lossless in-memory WAVE-Test Pro TabStates
 * with full adaptive-solver / measured-clock metadata, RL load current traces,
 * reverse-recovery spikes, and Min / Typ / Max corner overlay support.
 */

import type { SamplingMetadata, TabState, WaveformChannel } from '../../types/models';
import { analyzeSamplingQuality } from '../qualityCheck';
import { getRawPaletteColor, getSavedThemeId } from '../themeManager';
import type {
  EvalChannel,
  EvaluationResult,
  MosfetDevice,
  OperatingConfig,
} from './types';
import { defaultWaveOptions } from './mosWaveform';
import { buildWavePacket, type PushOptions, type WavePacket, type WavePacketRun } from './wavePush';

export interface MosWccaPushOptions {
  channel: EvalChannel;
  model?: 'L1' | 'L2';
  cycles?: number;
  rateHz?: number;
  angleDeg?: number;
  recovery?: boolean;
  overlay?: boolean;
}

export interface MosWccaPushBuildResult {
  tab: TabState;
  summary: {
    partNumber: string;
    cornerLabel: string;
    model: 'L1' | 'L2';
    overlay: boolean;
    traceCount: number;
    visibleTraceCount: number;
    sampleCount: number;
    fsHz: number | null;
    durationUs: number;
    fswKhz: number;
    vbusV: number;
    iPeakA: number;
    pAvgEstW: number;
    overlapW: number;
    referenceOverlapW: number;
  };
}

const POWER_SIGNALS = new Set(['P_HS', 'P_LS', 'P_overlap']);

function isDefaultVisibleSignal(
  sigName: string,
  packet: WavePacket,
  run: WavePacketRun,
): boolean {
  if (packet.options.six) return /^(Vgs_A[HL]|Vds_AH|I_load_[ABC])$/.test(sigName);
  const isLowSide = packet.side === 'LOW_SIDE';
  if (packet.options.overlay) {
    return isLowSide
      ? sigName === 'Vgs_LS' || sigName === 'Vds_LS' || sigName === 'Id_LS'
      : sigName === 'Vgs_HS' || sigName === 'Vds_HS' || sigName === 'Id_HS';
  }

  const hasRl = Boolean(run.reference.rl);
  const hasRr = Boolean(packet.options.recovery && run.capture.audit.recoveryNc > 0);
  if (isLowSide) {
    if (
      sigName === 'Vgs_LS' ||
      sigName === 'Vds_LS' ||
      sigName === 'Id_LS' ||
      sigName === 'P_LS'
    ) {
      return true;
    }
    if (hasRl && sigName === 'I_load') return true;
    return false;
  }

  if (
    sigName === 'Vgs_HS' ||
    sigName === 'Vds_HS' ||
    sigName === 'Id_HS' ||
    sigName === 'P_HS' ||
    (sigName === 'P_overlap' && packet.topology !== 'STATIC_SWITCH')
  ) {
    return true;
  }
  if (hasRl && sigName === 'I_load') return true;
  if (hasRr && sigName === 'I_rr') return true;
  return false;
}

function makeScopeChannel(
  id: string,
  name: string,
  unit: string,
  color: string,
  t: Float64Array,
  v: Float32Array,
  fs: number | null,
  dt: number | null,
  meta: SamplingMetadata,
  visible: boolean,
  options?: {
    isMath?: boolean;
    badgeText?: string;
    expr?: string;
    stepLabel?: string;
    runIndex?: number;
    mosPolarity?: 'N' | 'P';
  },
): WaveformChannel {
  let mn = Infinity;
  let mx = -Infinity;
  for (let i = 0; i < v.length; i++) {
    const val = v[i];
    if (!Number.isFinite(val)) continue;
    if (val < mn) mn = val;
    if (val > mx) mx = val;
  }
  if (!Number.isFinite(mn) || !Number.isFinite(mx)) {
    mn = -1;
    mx = 1;
  } else if (Math.abs(mx - mn) < 1e-6) {
    mn -= 0.5;
    mx += 0.5;
  } else {
    const pad = (mx - mn) * 0.12;
    mn -= pad;
    mx += pad;
  }

  return {
    id,
    name,
    unit,
    color,
    t,
    v,
    visible,
    vMin: mn,
    vMax: mx,
    coupling: 'DC',
    inverted: false,
    isMath: options?.isMath ?? false,
    channelKind: options?.isMath ? 'computed' : 'raw',
    derivedKind: options?.isMath ? 'power' : undefined,
    derivedBadge: options?.badgeText,
    mathExpression: options?.expr,
    ltspiceStepLabel: options?.stepLabel,
    ltspiceRunIndex: options?.runIndex,
    mosPolarity: options?.mosPolarity,
    sourceChannelIds: [],
    fs,
    dt,
    metadata: {
      ...meta,
      gapIndices: [...meta.gapIndices],
    },
  };
}

/**
 * Converts a MOS Selector `WavePacket` (single corner or Min/Typ/Max overlay)
 * into a lossless WAVE-Test Pro `TabState` ready for immediate Oscilloscope rendering.
 */
export function convertWavePacketToScopeTab(packet: WavePacket): MosWccaPushBuildResult {
  const themeId = getSavedThemeId();
  const isOverlay = packet.options.overlay && packet.runs.length > 1;
  const primaryRun =
    packet.runs.find((r) => r.channel === packet.options.channel) ?? packet.runs[0];

  // A complete electrical cycle opens on the three phase currents. All switching
  // channels remain available for thermal analysis and edge inspection.
  const showCurrents = !!(packet.options.six && packet.options.fullElectricalCycle && !packet.options.align);
  const channels: Record<string, WaveformChannel> = {};
  const drawOrder: string[] = [];

  let colorIdx = 0;
  let maxSampleCount = 0;
  let visibleTraceCount = 0;

  packet.runs.forEach((run, runIdx) => {
    const t = run.capture.time;
    if (t.length > maxSampleCount) maxSampleCount = t.length;

    const baseMeta = analyzeSamplingQuality(t);
    const isAdaptive = run.capture.metadata.timebasePolicy === 'adaptive-solver';
    const fs = run.capture.metadata.sampleRate ?? (isAdaptive ? null : baseMeta.sampleRate);
    const dt = fs && fs > 0 ? 1 / fs : isAdaptive ? null : baseMeta.medianDt;

    const meta: SamplingMetadata = {
      ...baseMeta,
      gapCount: isAdaptive ? 0 : baseMeta.gapCount,
      gapIndices: isAdaptive ? [] : [...baseMeta.gapIndices],
      signalNanCount: 0,
      dataProvenance: run.capture.metadata.dataProvenance,
      sourceModel: `mos_wcca_${run.capture.metadata.sourceModel.toLowerCase()}`,
      timebasePolicy: run.capture.metadata.timebasePolicy,
      sampleRate: fs,
    };

    // Each of the three adaptive phase clocks is shared by 16 traces.
    const clocks = new Map<Float64Array,SamplingMetadata>([[t,meta]]);
    const cornerTag = run.channel.toUpperCase();

    for (const trace of run.capture.traces) {
      const id = isOverlay
        ? `mos_${run.channel}_${trace.name.toLowerCase()}`
        : `mos_${trace.name.toLowerCase()}`;
      const displayName = isOverlay ? `[${cornerTag}] ${trace.name}` : trace.name;
      const phase = /^I_load_([ABC])$/.exec(trace.name)?.[1];
      const visible = showCurrents ? !!phase : isDefaultVisibleSignal(trace.name, packet, run);
      if (visible) visibleTraceCount++;

      const isPower = POWER_SIGNALS.has(trace.name) || trace.unit==='W';
      const color = getRawPaletteColor(themeId, phase ? 'ABC'.indexOf(phase) + 3 * runIdx : colorIdx);
      colorIdx++;
      const expr =
        trace.name === 'P_HS'
          ? 'Id_HS(t) * Vds_HS(t)'
          : trace.name === 'P_LS'
            ? 'Id_LS(t) * Vds_LS(t)'
            : trace.name === 'P_overlap'
              ? packet.topology === 'HALF_BRIDGE_SYNC' && !run.reference.rl
                ? '(Vbus + Vclamp) * I_branch(t) * f_I(t) * f_V(t)'
                : 'Vbus * I_branch(t) * f_I(t) * f_V(t)'
              : undefined;

      if (!clocks.has(trace.t)) clocks.set(trace.t,{
        ...meta,...analyzeSamplingQuality(trace.t),gapIndices:[],gapCount:0,
        sampleRate:null,timebasePolicy:'adaptive-solver',dataProvenance:'simulated_switching',
      });
      maxSampleCount=Math.max(maxSampleCount,trace.t.length);
      channels[id] = makeScopeChannel(
        id,
        displayName,
        trace.unit,
        color,
        trace.t,
        trace.v,
        fs,
        dt,
        clocks.get(trace.t)!,
        visible,
        {
          isMath: isPower,
          badgeText: isPower ? packet.options.model : undefined,
          expr,
          stepLabel: isOverlay ? cornerTag : undefined,
          runIndex: isOverlay ? runIdx : undefined,
          mosPolarity: packet.polarity,
        },
      );
      drawOrder.push(id);
    }
  });

  // Choose sensible active & trigger channels
  const sideSuffix = packet.options.six ? 'ah' : packet.side === 'LOW_SIDE' ? 'ls' : 'hs';
  const preferredActive = showCurrents
    ? (isOverlay ? `mos_${primaryRun.channel}_i_load_a` : 'mos_i_load_a')
    : isOverlay
    ? `mos_${primaryRun.channel}_vds_${sideSuffix}`
    : `mos_vds_${sideSuffix}`;
  const activeChannelId = channels[preferredActive]
    ? preferredActive
    : drawOrder[0] || '';

  const preferredTrig = isOverlay
    ? `mos_${primaryRun.channel}_vgs_${sideSuffix}`
    : `mos_vgs_${sideSuffix}`;
  const triggerChannelId = channels[preferredTrig] ? preferredTrig : activeChannelId;

  const isStatic = packet.topology === 'STATIC_SWITCH' || !(packet.fswKhz > 0);
  const freqLabel = isStatic ? 'DC' : `${packet.fswKhz}kHz`;
  const cornerSuffix = isOverlay ? 'ALL' : primaryRun.channel.toUpperCase();
  const rlTag = primaryRun.reference.rl ? '_RL' : '';
  const electricalTag = packet.options.six ? `_fe${packet.options.electricalHz}Hz` : '';
  const fileName = `WCCA_${packet.partNumber}_${packet.options.model}_${cornerSuffix}${rlTag}_${freqLabel}${electricalTag}.wcca`;

  const primaryTime = primaryRun.capture.time;
  const durationSec =
    primaryTime.length > 1 ? primaryTime[primaryTime.length - 1] - primaryTime[0] : 0;

  const idTrace =
    primaryRun.capture.traces.find((tr) => tr.name === (packet.options.six?'Id_AH':packet.side === 'LOW_SIDE' ? 'Id_LS' : 'Id_HS')) ??
    primaryRun.capture.traces.find((tr) => tr.name === 'I_load');
  let iPeakA = 0;
  if (idTrace) {
    for (let i = 0; i < idTrace.v.length; i++) {
      const a = Math.abs(idTrace.v[i]);
      if (Number.isFinite(a) && a > iPeakA) iPeakA = a;
    }
  }

  const pAvgEstW = packet.options.six
    ? primaryRun.capture.audit.highW + (primaryRun.capture.audit.lowW ?? 0)
    : packet.side === 'LOW_SIDE' && primaryRun.capture.audit.lowW !== null
      ? primaryRun.capture.audit.lowW
      : primaryRun.capture.audit.highW;

  const cornerLabel = isOverlay
    ? 'Min / Typ / Max 叠加'
    : primaryRun.channel === 'max'
      ? 'Max 最劣'
      : primaryRun.channel === 'typ'
        ? 'Typ 典型'
        : 'Min 最小';

  const isPmos = packet.polarity === 'P';

  const tab: TabState = {
    id: `mos_wcca_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
    fileName,
    mosSide: packet.side,
    mosPolarity: packet.polarity,
    mosLossAudit: packet.runs.map(run => run.lossAudit).filter(Boolean).join('\n\n') || undefined,
    mosSignalPrefix: isOverlay ? 'mos_'+primaryRun.channel+'_' : 'mos_',
    channels,
    drawOrder,
    activeChannelId,
    separateView: !showCurrents,
    plotMode: 'time',
    view: { startIndex: 0, endIndex: Math.max(1, maxSampleCount) },
    cursors: {
      enabled: false,
      mode: 'off',
      x1: null,
      x2: null,
      y1: null,
      y2: null,
      trackingChannel: activeChannelId,
    },
    measurementGate: 'view',
    selectedMeasurements: [],
    triggerConfig: {
      enabled: false,
      channelId: triggerChannelId,
      type: isPmos ? 'falling' : 'rising',
      level: isPmos ? -primaryRun.reference.gd.vthEff : primaryRun.reference.gd.vthEff,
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

  return {
    tab,
    summary: {
      partNumber: packet.partNumber,
      cornerLabel,
      model: packet.options.model,
      overlay: isOverlay,
      traceCount: drawOrder.length,
      visibleTraceCount,
      sampleCount: primaryTime.length,
      fsHz: primaryRun.capture.metadata.sampleRate,
      durationUs: durationSec * 1e6,
      fswKhz: packet.fswKhz,
      vbusV: primaryRun.reference.vbus,
      iPeakA,
      pAvgEstW,
      overlapW: packet.side === 'LOW_SIDE' ? 0 : primaryRun.capture.audit.overlapW,
      referenceOverlapW: primaryRun.referenceOverlapW,
    },
  };
}

/**
 * Convenience wrapper building a WAVE-Test Pro `TabState` directly from MOSFET + OperatingConfig.
 */
export function buildMosWccaSwitchingTab(
  mos: MosfetDevice,
  cfg: OperatingConfig,
  res: EvaluationResult,
  options: MosWccaPushOptions,
): MosWccaPushBuildResult | null {
  const ch =
    options.channel === 'min'
      ? res.min
      : options.channel === 'typ'
        ? res.typ
        : res.max;
  if (!ch || res.error) return null;

  const dc = cfg.topology === 'STATIC_SWITCH';
  const pushOpts: PushOptions = {
    channel: options.channel,
    model: options.model ?? defaultWaveOptions.model,
    cycles: dc ? 1 : Math.max(1, Math.min(20, Math.round(options.cycles ?? defaultWaveOptions.cycles))),
    rateHz: options.rateHz,
    angleDeg: options.angleDeg ?? defaultWaveOptions.angleDeg,
    recovery: options.recovery ?? (cfg.topology === 'HALF_BRIDGE_SYNC' || defaultWaveOptions.recovery),
    overlay: options.overlay ?? false,
  };

  try {
    const packet = buildWavePacket(mos, cfg, pushOpts);
    return convertWavePacketToScopeTab(packet);
  } catch {
    return null;
  }
}
