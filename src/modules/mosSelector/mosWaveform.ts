import {localDutyPct} from '../../shared/modulation';
import { isPmosDevice } from './polarity';
import { hasAsymmetricBridgeGateDrive } from './presets';
import type { ChannelResult, EvalChannel, MosfetDevice, OperatingConfig } from './types';
import { evaluateDevice } from './wccaEngine';
import { simulate, type WaveInput } from './waveform/engine';

export interface WaveOptions {
  channel: EvalChannel;
  model: 'L1' | 'L2';
  cycles: number;
  rateHz?: number;
  angleDeg: number;
  recovery: boolean;
}

export const defaultWaveOptions: WaveOptions = {
  channel: 'typ', model: 'L1', cycles: 5, angleDeg: 90, recovery: false,
};

function localConfig(cfg: OperatingConfig, { angleDeg }: WaveOptions, lowDuty?: number): OperatingConfig {
  const fixed = (d: number) => ({ ...cfg.dutyPct, min: d, typ: d, max: d, autoFromTol: false });
  if (cfg.topology === 'THREE_PHASE_SVPWM') {
    if (!(angleDeg >= 0 && angleDeg <= 180)) throw new Error('电角度须在正半周 0–180° 之间。');
    const scale = angleDeg === 180 ? 0 : Math.SQRT2 * Math.sin(angleDeg * Math.PI / 180);
    const i = cfg.iload;
    return { ...cfg, topology: 'HALF_BRIDGE_SYNC', singleSwitchLoadType:'INDUCTIVE', bridgeSide: 'HIGH_SIDE',
      dutyPct: fixed(cfg.dynoModulation ? localDutyPct(cfg.dynoModulation,angleDeg) : 50), iload: { ...i, min: scale*i.min, typ: scale*i.typ, max: scale*i.max } };
  }
  // LS corners reverse command duty. Pin the HS commutation reference to that exact point.
  if (lowDuty !== undefined) return { ...cfg, bridgeSide: 'HIGH_SIDE', dutyPct: fixed(lowDuty) };
  return cfg;
}

/** Only this adapter knows the host MOS schema. No browser state or file format involved. */
export function resolveMosInput(device: MosfetDevice, cfg: OperatingConfig, options = defaultWaveOptions) {
  if (isPmosDevice(device) && cfg.topology !== 'STATIC_SWITCH') {
    throw new Error('PMOS 仅支持常通/防反接（100% 直通）稳态波形推送，请将拓扑切换至「常通电子开关」。');
  }
  const { channel, model } = options;
  const lowSelected = cfg.topology === 'HALF_BRIDGE_SYNC' && cfg.bridgeSide === 'LOW_SIDE';
  const original = lowSelected ? evaluateDevice(device, cfg) : undefined;
  const low = original?.[channel];
  if (lowSelected && (!low || original?.error || low.pwmTimingStatus === 'FAIL')) {
    throw new Error(original?.error || low?.pwmTimingMessage || '低边工况无效。');
  }
  const local = localConfig(cfg, options, low?.dutyUsedPct);
  const result = evaluateDevice(device, local);
  const r = result[channel];
  if (!r || result.error) throw new Error(result.error || '缺少器件参数。');
  const { p, st } = result;
  const { gd, chargeNc: q } = r;
  const bridge = local.topology === 'HALF_BRIDGE_SYNC';
  const dc = local.topology === 'STATIC_SWITCH';
  const anyBridgeEdges = bridge
    ? Boolean(r.hsHasPwmEdges || r.lsHasPwmEdges)
    : r.hasPwmEdges;
  if (gd.vgsTooLow || (gd.zeroDriveCurrent && anyBridgeEdges)) {
    throw new Error('无法越过米勒平台或驱动电流为零，无法计算有效波形。');
  }
  if (r.pwmTimingStatus === 'FAIL') throw new Error(r.pwmTimingMessage);
  const duty = bridge && local.fswKhz > 0
    ? r.dutyUsedPct / 100
    : (r.hasPwmEdges ? r.dutyUsedPct : r.dutyEffPct) / 100;
  if (local.fswKhz <= 0 && duty > 0 && duty < 1) {
    throw new Error('零频率下无法合成部分占空比，请设置 PWM 频率。');
  }
  const asymBridge = bridge && hasAsymmetricBridgeGateDrive(local);
  let lsCh: ChannelResult | undefined;
  if (asymBridge) {
    const lsEval = evaluateDevice(device, { ...local, bridgeSide: 'LOW_SIDE' });
    lsCh = lsEval[channel];
    if (!lsCh || lsEval.error) throw new Error(lsEval.error || '缺少低边器件参数。');
    if (lsCh.gd.vgsTooLow || (lsCh.gd.zeroDriveCurrent && r.lsHasPwmEdges)) {
      throw new Error('下管无法越过米勒平台或驱动电流为零，无法计算有效波形。');
    }
    if (lsCh.pwmTimingStatus === 'FAIL') throw new Error(lsCh.pwmTimingMessage);
  }
  const activeRef = r.hasPwmEdges
    ? r
    : low?.hasPwmEdges
      ? low
      : bridge && r.lsHasPwmEdges
        ? lsCh ?? evaluateDevice(device, { ...local, bridgeSide: 'LOW_SIDE' })[channel]
        : undefined;
  const gateRef = activeRef ?? r;
  const qGate = gateRef.chargeNc;
  const warnings: string[] = [];
  if (anyBridgeEdges && !qGate.over) warnings.push('剩余过驱电荷为零，米勒平台以上的栅压变化无法分辨。');
  if (r.pwmTimingStatus === 'WARN') warnings.push(r.pwmTimingMessage);
  if (lsCh?.pwmTimingStatus === 'WARN' && lsCh.pwmTimingMessage !== r.pwmTimingMessage) {
    warnings.push(`下管：${lsCh.pwmTimingMessage}`);
  }
  if (r.missingAppliedParams.length) warnings.push(r.missingAppliedParams.join('、') + ' 缺失，WCCA 功耗可能低估。');
  if (st?.applicable && anyBridgeEdges && st.overall !== 'PASS') {
    warnings.push(`跨通道最坏情况校核 · 时序 ${st.timingStatus}（裕量 ${st.tMarginNs.toFixed(1)} ns）· 米勒 ${st.millerStatus}。波形未模拟误导通电流。`);
  }
  const sc = p.curves;
  if (
    anyBridgeEdges &&
    sc &&
    (sc.crss_pF?.length ||
      sc.coss_pF?.length ||
      sc.ciss_pF?.length ||
      sc.transfer?.length ||
      sc.pre_miller_nC?.length ||
      sc.gate_charge_sets?.length ||
      sc.vth_vs_tj?.length)
  ) {
    warnings.push(
      '示波器波形按分段线性/等效沿近似重建，仅作时序与形态示意，不作为非线性开关曲线模型的独立精度验证。',
    );
  }
  const buildGate = (ch: ChannelResult): WaveInput['gate'] => ({
    drive: ch.gd.vgsEff,
    threshold: ch.gd.vthEff,
    plateau: ch.gd.vplEff,
    rOn: ch.gd.rTotOn,
    rOff: ch.gd.rTotOff,
    sourceLimit: local.driveMode === 'CC' ? ch.gd.iOnEff : undefined,
    sinkLimit: ch.gd.sinkLimitA,
    qOnOver: ch.chargeNc.onOver,
    qOffCurrent: ch.chargeNc.offCurrent,
    qPre: ch.chargeNc.pre,
    qCurrent: ch.chargeNc.current,
    qMiller: ch.chargeNc.miller,
    qOver: ch.chargeNc.over,
    delayOnFloor: p.tdOn[channel] ?? 0,
    delayOffFloor: p.tdOff[channel] ?? 0,
  });
  const buildRef = (ch: ChannelResult | undefined) =>
    model === 'L1' && ch?.hasPwmEdges
      ? {
          delayOn: ch.tDelayOnNs,
          riseI: ch.tRiNs,
          fallV: ch.tFvNs,
          delayOff: ch.tDelayOffNs,
          riseV: ch.tRvNs,
          fallI: ch.tFiNs,
        }
      : undefined;
  const hsGateSource = r.hasPwmEdges || !asymBridge ? gateRef : r;
  const input: WaveInput = {
    topology: bridge ? 'bridge' : dc ? 'static' : local.singleSwitchLoadType === 'RESISTIVE' ? 'resistive' : 'inductive',
    frequencyHz: dc ? 0 : local.fswKhz * 1000, busV: r.vbus, currentA: r.iPerMosLoad,
    rl: r.rl, rlShare: r.rlShare,
    duty, deadNs: bridge ? (r.requestedDeadNs ?? r.tdeadUsedNs) : 0, ron: r.rdsOhm, diodeV: r.vsdTj,
    gate: buildGate(hsGateSource),
    lowGate: lsCh ? buildGate(lsCh) : undefined,
    reference: buildRef(r.hasPwmEdges ? r : !asymBridge ? activeRef : undefined),
    lowReference: lsCh ? buildRef(lsCh) : undefined,
  };
  if (options.recovery && q.recovery > 0) {
    const durationNs = p.trr[channel];
    if (durationNs && durationNs > 0) input.recovery = { chargeNc: q.recovery, durationNs };
    else warnings.push('没有有效的 trr，未合成反向恢复尖峰。');
  }
  if (r.rl && anyBridgeEdges) {
    warnings.push('RL 采用理想 PWM 窗口。波形沿内电流连续变化，WCCA 按谷值和峰值估算，纹波大或边沿慢时积分可能偏离。');
  }
  return { input, highReference: r, lowReference: lsCh ?? r, reference: low ?? r, warnings };
}

export function captureMos(device: MosfetDevice, cfg: OperatingConfig, options = defaultWaveOptions) {
  const resolved = resolveMosInput(device, cfg, options);
  const {input} = resolved;
  const capture = simulate(input, input.frequencyHz ? options.cycles : 1, options.rateHz);
  return { ...resolved, capture, warnings: [...resolved.warnings, ...capture.warnings] };
}

export type MosCapture = ReturnType<typeof captureMos>;
