import { bridgeLossAudit } from './bridgeLossAudit';
import { evaluateDevice } from './wccaEngine';
import {captureSix} from './sixSwitch';
import type { BridgeSide, ChannelResult, EvalChannel, MosfetDevice, OperatingConfig, TopologyType } from './types';
import { captureMos, type WaveOptions } from './mosWaveform';
import type { Capture } from './waveform/engine';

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
  topology: TopologyType;
  side?: BridgeSide;
  fswKhz: number;
  options: PushOptions;
  runs: WavePacketRun[];
}

export const WAVE_PUSH_EVENT = 'mos-wcca-wave-push';

export function buildWavePacket(
  device: MosfetDevice,
  cfg: OperatingConfig,
  options: PushOptions,
): WavePacket {
  const modulation = options.six && cfg.topology === 'THREE_PHASE_SVPWM' ? {
    depth: options.depth ?? cfg.dynoModulation?.normalizedDepth ?? .8,
    phase: options.phase ?? cfg.dynoModulation?.phaseOffsetDeg ?? 0,
    electricalHz: options.electricalHz ?? cfg.dynoModulation?.electricalHz ?? 0,
    rateHz: undefined,
  } : undefined;
  const channels: EvalChannel[] = options.overlay ? ['min', 'typ', 'max'] : [options.channel];
  const runs: WavePacketRun[] = channels.map((ch) => {
    if (modulation) return captureSix(device, cfg, { ...options, ...modulation, channel: ch });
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
    return {
      lossAudit,
      channel: ch,
      capture: res.capture,
      reference: res.reference,
      referenceOverlapW: res.reference.parts.pSw,
      warnings: res.warnings,
    };
  });

  return {
    format: 'mos-wcca-wave-packet',
    version: '1.0',
    createdAt: new Date().toISOString(),
    partNumber: device.meta.part_number || 'MOSFET',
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
