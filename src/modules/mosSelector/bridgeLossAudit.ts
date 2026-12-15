import { averagePower, type Capture } from './waveform/engine';
import type { ChannelResult, EvalChannel } from './types';

/**
 * Add optional heat traces to a new Push capture. Port currents and voltages stay
 * independent of the WCCA wattages. Positive load, HS hard switching, LS synchronous.
 */
export function bridgeLossAudit(c: Capture, hs: ChannelResult, ls: ChannelResult,
                                corner: EvalChannel, model: string): string {
  const { time, traces, audit } = c;
  const signal = (name: string) => traces.find(t => t.name === name)!.v;
  const trace = (name: string, value: (i: number) => number) => {
    const v = new Float32Array(time.length);
    for (let i = 0; i < v.length; i++) v[i] = value(i);
    traces.push({ name, unit: 'W', t: time, v });
    return v;
  };
  const mean = (v: Float32Array) => averagePower(time, v);
  const igH = signal('Ig_HS'), igL = signal('Ig_LS'), gateL = signal('Vgs_LS');
  const portH = signal('P_HS'), portL = signal('P_LS'), idL = signal('Id_LS');
  const irr = signal('I_rr'), vdsL = signal('Vds_LS');
  const gateH = trace('P_gate_HS', i => igH[i] ** 2 * hs.gd.rgIntEff);
  const gateLow = trace('P_gate_LS', i => igL[i] ** 2 * ls.gd.rgIntEff);
  const diode = trace('P_dead_LS', i => {
    const share = (gateL[i] - ls.gd.vthEff) / Math.max(1e-9, ls.gd.vplEff - ls.gd.vthEff);
    return Math.max(0, irr[i] - idL[i]) * ls.vsdTj * (1 - Math.max(0, Math.min(1, share)));
  });
  // Both terminals already include Irr. Move only the LS share to HS, keeping
  // the bridge sum unchanged. P_rr is diagnostic, never added a second time.
  const rr = trace('P_rr', i => hs.vbus * irr[i]);
  const missingRr = hs.missingAppliedParams.includes('Qrr') ||
    (hs.chargeNc.recovery > 0 && !(audit.recoveryNc > 0));
  const missingOss = hs.missingAppliedParams.includes('Qoss');
  // Two identical equivalent Coss. Each dissipates 1/2 Qoss V per hard turn-on.
  const fall = c.markers.find(m => m.edge === 'voltage' && m.kind === 'on');
  const oss = missingOss ? undefined : trace('P_oss', i => {
    if (!fall) return 0;
    const width = fall.endS - fall.startS;
    const x = (time[i] % c.periodS - fall.startS) / width;
    return x >= 0 && x < 1 ? 2 * hs.vbus * (hs.chargeNc.oss ?? 0) * 1e-9 * (1-x) / width : 0;
  });
  const complete = !missingRr && !missingOss;
  const heatH = trace(complete ? 'P_heat_HS' : 'P_heat_partial_HS', i => portH[i] + irr[i]*vdsL[i] + gateH[i] + (oss?.[i] ?? 0));
  const heatL = trace('P_heat_LS', i => portL[i] - irr[i]*vdsL[i] + gateLow[i]);
  const h = hs.parts, l = ls.parts;
  const fmt = (w: number) => (Number.isFinite(w) ? (Math.abs(w) < 0.000005 ? 0 : w).toFixed(5) : 'N/A').padStart(10);
  const row = (title: string, ref: number, w: number) => title + fmt(ref) + fmt(w) + fmt(w-ref);
  const highW = mean(heatH), lowW = mean(heatL);
  const lines = [
    `Push 原始整周期 · ${corner.toUpperCase()} ${model} · D=${hs.dutyUsedPct.toFixed(3)}% · 单桥臂每侧单管`,
    '单位 W         WCCA    波形积分    积分差值',
    row('高边合计', complete ? hs.pPwmTotal : NaN, complete ? highW : NaN),
    row('低边合计', ls.pPwmTotal, lowW),
    row('高边导通', h.pCond, highW - mean(gateH) - (oss ? mean(oss) : 0) - mean(rr) - audit.overlapW),
    row('电压交叠', h.pSwVoltage, audit.splitW.voltage),
    row('电流交叠', h.pSwCurrent, audit.splitW.current),
    row('反向恢复', hs.missingAppliedParams.includes('Qrr') ? NaN : h.pRr, missingRr ? NaN : mean(rr)),
    row('输出电容', missingOss ? NaN : h.pOss, oss ? mean(oss) : NaN),
    row('高边栅阻', h.pGateMos, mean(gateH)),
    row('低边导通', l.pCond, lowW - mean(gateLow) - mean(diode)),
    row('低边续流', l.pDead, mean(diode)),
    row('低边栅阻', l.pGateMos, mean(gateLow)),
    `原始 Vds×Id 端口均功　高边 ${fmt(audit.highW)} W　低边 ${fmt(audit.lowW!)} W`,
    'P_heat 计入管内栅阻，双管等效 Qoss 和恢复损耗归高边。端口均功保留原始分摊。',
    '此处固定为推送时的完整周期，不随选区变化。导通项由积分扣除其他分项得到。',
  ];
  if (!complete) lines.push('⚠ ' + [missingRr && 'Qrr 缺失或未合成', missingOss && 'Qoss 缺失'].filter(Boolean).join('，') +
    '。高边 P_heat_partial 仅含已建模分项，不能核对总功耗。');
  if (c.warnings.length) lines.push(...c.warnings);
  if (hs.rl) lines.push('RL 沿内电流连续变化，WCCA 按峰谷值估算，分项可能偏离。');
  return lines.join('\n');
}
