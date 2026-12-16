import { bridgeLossAudit } from './bridgeLossAudit';
import { auditSixSwitchCapture } from './sixSwitchLossAudit';
import { evaluateDevice } from './wccaEngine';
import {captureSix} from './sixSwitch';
import { isPmosDevice } from './polarity';
import type { BridgeSide, ChannelResult, EvalChannel, MosfetDevice, OperatingConfig, TopologyType } from './types';
import { captureMos, type WaveOptions } from './mosWaveform';
import type { Capture, Trace } from './waveform/engine';

export interface PushOptions extends WaveOptions {
  /** Whether to push all three Min / Typ / Max corners together for overlay comparison */
  overlay: boolean;
  six?: boolean;
  depth?: number;
  phase?: number;
  electricalHz?: number;
  fullElectricalCycle?: boolean;
  align?: 'Vgs'|'Vds';
  falling?: boolean;
}

export interface WavePacketRun {
  channel: EvalChannel;
  capture: Capture;
  reference: ChannelResult;
  referenceOverlapW: number;
  lossAudit?: string;
  warnings: string[];
}

export interface WavePacket {
  format: 'mos-wcca-wave-packet';
  version: '1.0';
  createdAt: string;
  partNumber: string;
  polarity?: 'N' | 'P';
  topology: TopologyType;
  side?: BridgeSide;
  fswKhz: number;
  options: PushOptions;
  runs: WavePacketRun[];
}

function negateTraceIfPmos(trace: Trace): Trace {
  // Power traces stay positive because (-Vds) * (-Id) = +P.
  if (trace.unit === 'W' || trace.name.startsWith('P_') || trace.name === 'DeadTime') {
    return trace;
  }
  const negated = new Float32Array(trace.v.length);
  for (let i = 0; i < trace.v.length; i++) {
    const val = trace.v[i];
    negated[i] = val === 0 ? 0 : -val;
  }
  return { ...trace, v: negated };
}

export const WAVE_PUSH_EVENT = 'mos-wcca-wave-push';

export function buildWavePacket(
  device: MosfetDevice,
  cfg: OperatingConfig,
  options: PushOptions,
): WavePacket {
  const pmos = isPmosDevice(device);
  if (pmos && cfg.topology !== 'STATIC_SWITCH') {
    throw new Error('PMOS 仅支持常通/防反接（100% 直通）稳态波形推送，请将拓扑切换至「常通电子开关」。');
  }

  const modulation = options.six && cfg.topology === 'THREE_PHASE_SVPWM' ? {
    depth: options.depth ?? cfg.dynoModulation?.normalizedDepth ?? .8,
    phase: options.phase ?? cfg.dynoModulation?.phaseOffsetDeg ?? 0,
    electricalHz: options.electricalHz ?? cfg.dynoModulation?.electricalHz ?? 0,
    rateHz: undefined,
  } : undefined;
  const channels: EvalChannel[] = options.overlay ? ['min', 'typ', 'max'] : [options.channel];
  const runs: WavePacketRun[] = channels.map((ch) => {
    if (modulation) {
      const sixRun = captureSix(device, cfg, { ...options, ...modulation, channel: ch });
      if (options.fullElectricalCycle && modulation.electricalHz !== 0) {
        const modCfg: OperatingConfig = {
          ...cfg,
          dynoModulation: {
            mode: cfg.dynoModulation?.mode ?? 'SVPWM',
            normalizedDepth: modulation.depth,
            phaseOffsetDeg: modulation.phase,
            electricalHz: modulation.electricalHz,
          },
        };
        const wccaCh = evaluateDevice(device, modCfg)[ch];
        if (wccaCh) {
          const audited = auditSixSwitchCapture(sixRun.capture, wccaCh, {
            corner: ch,
            model: options.model,
            modulationMode: modCfg.dynoModulation!.mode,
            depth: modulation.depth,
            phaseDeg: modulation.phase,
            electricalHz: modulation.electricalHz,
            parallelCount: cfg.parallelCount,
            imbalanceScaled: ch === 'max' && cfg.parallelCount > 1 && cfg.parallelImbalance > 1,
          });
          return { ...sixRun, lossAudit: audited.textReport };
        }
      }
      return sixRun;
    }
    const res = captureMos(device, cfg, { ...options, channel: ch });
    let lossAudit: string | undefined;
    if (cfg.topology === 'HALF_BRIDGE_SYNC') {
      // Compare both switches at this physical command, even at reversed LS corners.
      const high = res.highReference;
      const d = high.dutyUsedPct;
      const low = cfg.bridgeSide === 'LOW_SIDE' ? res.reference : evaluateDevice(device, {
        ...cfg, bridgeSide: 'LOW_SIDE', dutyPct: { ...cfg.dutyPct, min: d, typ: d, max: d, autoFromTol: false },
      })[ch];
      if (low) lossAudit = bridgeLossAudit(res.capture, high, low, ch, options.model);
    }
    const capture = pmos
      ? {
          ...res.capture,
          traces: res.capture.traces.map(negateTraceIfPmos),
        }
      : res.capture;
    const warnings = pmos
      ? [...res.warnings, 'PMOS 真实负极性直通稳态波形（Vgs / Vds / Id ≤ 0，瞬时功耗 P ≥ 0）。']
      : res.warnings;
    return {
      lossAudit,
      channel: ch,
      capture,
      reference: res.reference,
      referenceOverlapW: res.reference.parts.pSw,
      warnings,
    };
  });

  return {
    format: 'mos-wcca-wave-packet',
    version: '1.0',
    createdAt: new Date().toISOString(),
    partNumber: device.meta.part_number || 'MOSFET',
    polarity: pmos ? 'P' : 'N',
    topology: cfg.topology,
    side: cfg.topology === 'HALF_BRIDGE_SYNC' ? cfg.bridgeSide : undefined,
    fswKhz: cfg.topology === 'STATIC_SWITCH' ? 0 : cfg.fswKhz,
    options: { ...options, ...modulation },
    runs,
  };
}

/**
 * Dispatches a WavePacket via cancelable CustomEvent on `target`.
 * Returns true if a receiver called `event.preventDefault()` to confirm receipt.
 */
export function dispatchWavePacket(target: EventTarget, packet: WavePacket): boolean {
  if (typeof CustomEvent === 'undefined') return false;
  const ev = new CustomEvent<WavePacket>(WAVE_PUSH_EVENT, {
    detail: packet,
    cancelable: true,
  });
  return !target.dispatchEvent(ev);
}
