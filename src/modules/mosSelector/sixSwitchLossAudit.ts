import { averagePower, type Capture } from './waveform/engine';
import { captureSix } from './sixSwitch';
import { evaluateDevice } from './wccaEngine';
import type { ChannelResult, EvalChannel, MosfetDevice, OperatingConfig } from './types';

export interface SixSwitchAuditRow {
  key: string;
  label: string;
  wccaW: number;
  waveW: number;
  diffW: number;
  diffPct: number | null;
  note?: string;
}

export interface SixSwitchAuditResult {
  corner: EvalChannel;
  model: 'L1' | 'L2';
  modulationMode: 'SVPWM' | 'DPWM1';
  depth: number;
  phaseDeg: number;
  electricalHz: number;
  carrierCount: number;
  parallelCount: number;
  /** Per-MOS thermal total from WCCA (single MOS) */
  wccaSingleW: number;
  /** Per-MOS thermal total from 6-switch waveform (port + P_gate_mos + P_oss) */
  waveSingleW: number;
  /** Average raw Vds*Id port power per MOS across all 6 switches */
  portPerMosW: number;
  /** High-side vs low-side average raw port power per MOS (symmetry check) */
  highPortPerMosW: number;
  lowPortPerMosW: number;
  /** Total 6-position (6N MOSFET) WCCA & waveform power */
  wccaInverterW: number;
  waveInverterW: number;
  /** True when both Qrr and Qoss are fully accounted for */
  complete: boolean;
  missingRr: boolean;
  missingOss: boolean;
  rows: SixSwitchAuditRow[];
  warnings: string[];
  textReport: string;
}

function fmtW(w: number): string {
  if (!Number.isFinite(w)) return 'N/A'.padStart(10);
  const clean = Math.abs(w) < 0.000005 ? 0 : w;
  return clean.toFixed(5).padStart(10);
}

/**
 * Audit a full-electrical-cycle 6-switch capture against three-phase WCCA results.
 *
 * Energy attribution rules (zero double counting):
 * - Raw port power `P_[ABC][HL] = Vds * Id` already includes conduction, switching overlap
 *   (`P_sw,V + P_sw,I`), dead-time body diode freewheeling (`P_dead`), and the leg-total
 *   reverse recovery energy (`Vbus * I_rr` split across HS & LS terminals).
 * - `P_gate_mos = mean(Ig^2 * Rg_int)` and `P_oss` are not part of drain-source port power,
 *   so they are added once to form single-MOS total thermal power `P_heat`.
 * - Conduction loss from the waveform is extracted by subtracting overlap, diode, and `P_rr`
 *   from raw port power so all 7 breakdown components sum identically to `P_heat`.
 */
export function auditSixSwitchCapture(
  capture: Capture,
  wcca: ChannelResult,
  opts: {
    corner: EvalChannel;
    model: 'L1' | 'L2';
    modulationMode: 'SVPWM' | 'DPWM1';
    depth: number;
    phaseDeg: number;
    electricalHz: number;
    parallelCount: number;
    imbalanceScaled?: boolean;
  },
): SixSwitchAuditResult {
  const { time, traces, audit } = capture;
  const signal = (name: string) => traces.find((t) => t.name === name)?.v;
  const mean = (v: Float32Array) => averagePower(time, v);

  const phases = ['A', 'B', 'C'] as const;
  const sides = ['H', 'L'] as const;
  const vth = wcca.gd.vthEff;
  const vplSpan = Math.max(1e-9, wcca.gd.vplEff - vth);
  const vsd = wcca.vsdTj;
  const rgInt = wcca.gd.rgIntEff;
  const vbus = wcca.vbus;

  let gateMosSumW = 0;
  let diodeSumW = 0;
  let rrSumW = 0;

  for (const ph of phases) {
    const irr = signal(`I_rr_${ph}`);
    if (irr) {
      const rrTrace = new Float32Array(time.length);
      for (let i = 0; i < time.length; i++) rrTrace[i] = vbus * irr[i];
      rrSumW += mean(rrTrace);
    }

    for (const side of sides) {
      const id = signal(`Id_${ph}${side}`);
      const ig = signal(`Ig_${ph}${side}`);
      const vgs = signal(`Vgs_${ph}${side}`);

      if (ig) {
        const gTrace = new Float32Array(time.length);
        for (let i = 0; i < time.length; i++) gTrace[i] = ig[i] * ig[i] * rgInt;
        gateMosSumW += mean(gTrace);
      }

      if (id && vgs) {
        const dTrace = new Float32Array(time.length);
        for (let i = 0; i < time.length; i++) {
          const irrVal = irr ? irr[i] : 0;
          const freeDiodeI = Math.max(0, irrVal - id[i]);
          if (freeDiodeI > 0) {
            const share = Math.max(0, Math.min(1, (vgs[i] - vth) / vplSpan));
            dTrace[i] = freeDiodeI * vsd * (1 - share);
          }
        }
        diodeSumW += mean(dTrace);
      }
    }
  }

  const highPortPerMosW = audit.highW / 3;
  const lowPortPerMosW = (audit.lowW ?? 0) / 3;
  const portPerMosW = (audit.highW + (audit.lowW ?? 0)) / 6;
  const overlapPerMosW = audit.overlapW / 6;
  const swVPerMosW = audit.splitW.voltage / 6;
  const swIPerMosW = audit.splitW.current / 6;
  const diodePerMosW = diodeSumW / 6;
  const rrPerMosW = rrSumW / 6;
  const gateMosPerMosW = gateMosSumW / 6;

  const missingRr =
    wcca.missingAppliedParams.includes('Qrr') ||
    (wcca.chargeNc.recovery > 0 && !(audit.recoveryNc > 0));
  const missingOss = wcca.missingAppliedParams.includes('Qoss');
  const pOssPerMosW = missingOss ? 0 : wcca.parts.pOss;

  // Conduction loss = raw port power minus overlap, body diode, and leg-attributed P_rr
  const condPerMosW = Math.max(0, portPerMosW - overlapPerMosW - diodePerMosW - rrPerMosW);
  const complete = !missingRr && !missingOss;
  const waveSingleW = portPerMosW + gateMosPerMosW + pOssPerMosW;
  const wccaSingleW = wcca.pPwmTotal;

  const totalScale = 6 * Math.max(1, opts.parallelCount);
  const wccaInverterW = opts.imbalanceScaled
    ? wccaSingleW * totalScale
    : (wcca.inverterSummary?.pInverterTotalW ?? wccaSingleW * totalScale);
  const waveInverterW = waveSingleW * totalScale;

  const makeRow = (
    key: string,
    label: string,
    wccaW: number,
    waveW: number,
    note?: string,
  ): SixSwitchAuditRow => {
    const diffW = waveW - wccaW;
    const diffPct =
      Number.isFinite(wccaW) && Number.isFinite(waveW) && Math.abs(wccaW) > 1e-6
        ? (diffW / wccaW) * 100
        : null;
    return { key, label, wccaW, waveW, diffW, diffPct, note };
  };

  const rows: SixSwitchAuditRow[] = [
    makeRow('pCond', '导通损耗 P_cond', wcca.parts.pCond, condPerMosW),
    makeRow('pSwV', '米勒电压沿 P_sw,V', wcca.parts.pSwVoltage, swVPerMosW),
    makeRow('pSwI', '电流切换沿 P_sw,I', wcca.parts.pSwCurrent, swIPerMosW),
    makeRow('pDead', '死区体二极管 P_dead', wcca.parts.pDead, diodePerMosW),
    makeRow(
      'pRr',
      '反向恢复 P_rr',
      wcca.missingAppliedParams.includes('Qrr') ? NaN : wcca.parts.pRr,
      missingRr ? NaN : rrPerMosW,
      missingRr ? '未开启反向恢复合成或 Qrr/trr 缺失' : undefined,
    ),
    makeRow(
      'pOss',
      '输出电容 P_oss',
      missingOss ? NaN : wcca.parts.pOss,
      missingOss ? NaN : pOssPerMosW,
      missingOss ? 'Qoss 缺失' : '沿用 WCCA 等效值（端口电流不含 Coss 尖峰）',
    ),
    makeRow('pGateMos', '管内栅阻 P_gate_mos', wcca.parts.pGateMos, gateMosPerMosW),
    makeRow(
      'totalSingle',
      '单管发热合计',
      complete ? wccaSingleW : wccaSingleW - (missingRr ? wcca.parts.pRr : 0),
      waveSingleW,
      complete ? undefined : '按已建模分项口径对比',
    ),
    makeRow(
      'totalInverter',
      `三相整桥合计 (6×${opts.parallelCount}=${totalScale}颗)`,
      complete ? wccaInverterW : wccaInverterW - (missingRr ? wcca.parts.pRr * totalScale : 0),
      waveInverterW,
    ),
  ];

  const durationS = time.length > 1 ? time[time.length - 1] - time[0] : 0;
  const carrierCount = capture.periodS > 0 ? durationS / capture.periodS : 0;

  const warnings: string[] = [...capture.warnings];
  if (missingRr) {
    warnings.push('反向恢复 Qrr 缺失或波形未启用反向恢复合成，P_rr 未计入波形积分。');
  }
  if (missingOss) {
    warnings.push('输出电容电荷 Qoss 缺失，P_oss 未计入。');
  }
  if (opts.imbalanceScaled) {
    warnings.push('Max 通道含并联偏流系数，整桥合计行按单管最劣同比例放大；实际整桥总功耗请参考 WCCA 标称均流值。');
  }

  const rowLine = (r: SixSwitchAuditRow) =>
    `${r.label.padEnd(18, ' ')}${fmtW(r.wccaW)}${fmtW(r.waveW)}${fmtW(r.diffW)}`;

  const lines = [
    `三相六管完整电周期精细互校 · ${opts.corner.toUpperCase()} ${opts.model} · ${opts.modulationMode} M=${opts.depth.toFixed(2)} φ=${opts.phaseDeg.toFixed(0)}° · fe=${opts.electricalHz}Hz (${carrierCount.toFixed(1)}载波)`,
    '单位 W              WCCA    波形积分    积分差值',
    ...rows.map(rowLine),
    `原始 Vds×Id 端口均功（单管平均）：上管 ${fmtW(highPortPerMosW)} W · 下管 ${fmtW(lowPortPerMosW)} W · 六管均值 ${fmtW(portPerMosW)} W`,
    '说明：P_heat = 端口均功 + 管内栅阻 + P_oss（P_rr 已包含在桥臂 Vds×Id 端口功内，不重复叠加）；导通项由端口均功扣除交叠/续流/反向恢复得到。死区项差异源于真实栅极关断过渡期内沟道仍短时导通，使有效体二极管续流时间略短于理想 2×t_dead。',
  ];
  if (warnings.length > 0) {
    lines.push(...warnings.map((w) => `⚠ ${w}`));
  }

  return {
    corner: opts.corner,
    model: opts.model,
    modulationMode: opts.modulationMode,
    depth: opts.depth,
    phaseDeg: opts.phaseDeg,
    electricalHz: opts.electricalHz,
    carrierCount,
    parallelCount: opts.parallelCount,
    wccaSingleW,
    waveSingleW,
    portPerMosW,
    highPortPerMosW,
    lowPortPerMosW,
    wccaInverterW,
    waveInverterW,
    complete,
    missingRr,
    missingOss,
    rows,
    warnings,
    textReport: lines.join('\n'),
  };
}

/**
 * Pick a safe default electrical frequency for full-360° six-switch verification
 * so the carrier count stays well below MAX_ELECTRICAL_CARRIERS (600) while
 * keeping >= 120 carriers per electrical cycle when possible.
 */
export function resolveDefaultFineCheckElectricalHz(cfg: OperatingConfig): number {
  const fswHz = cfg.fswKhz * 1000;
  const fromDyno = cfg.dynoModulation?.electricalHz;
  if (fromDyno && Number.isFinite(fromDyno) && Math.abs(fromDyno) > 0) {
    const carriers = fswHz / Math.abs(fromDyno);
    if (carriers >= 10 && carriers <= 500) return Math.abs(fromDyno);
  }
  if (!(fswHz > 0)) return 100;
  const minHzForBudget = Math.ceil(fswHz / 360);
  return Math.max(100, minHzForBudget);
}

/**
 * Run an on-demand full-electrical-cycle 6-switch waveform simulation and
 * compare its integrated per-MOS and 6N inverter losses directly against WCCA.
 */
export function runThreePhaseFineCheck(
  device: MosfetDevice,
  cfg: OperatingConfig,
  opts: {
    channel?: EvalChannel;
    model?: 'L1' | 'L2';
    electricalHz?: number;
    recovery?: boolean;
    /** When true (default), evaluates balanced equal-share bridge (`parallelImbalance: 1`) */
    nominalBalanced?: boolean;
  } = {},
): SixSwitchAuditResult {
  if (cfg.topology !== 'THREE_PHASE_SVPWM') {
    throw new Error('完整电周期六管互校仅适用于三相逆变器 (SVPWM / FOC) 拓扑。');
  }
  const channel: EvalChannel = opts.channel ?? 'typ';
  const model: 'L1' | 'L2' = opts.model ?? 'L1';
  const electricalHz = opts.electricalHz ?? resolveDefaultFineCheckElectricalHz(cfg);
  const depth = cfg.dynoModulation?.normalizedDepth ?? 0.8;
  const phaseDeg = cfg.dynoModulation?.phaseOffsetDeg ?? 0;
  const modulationMode = cfg.dynoModulation?.mode ?? 'SVPWM';
  const nominalBalanced = opts.nominalBalanced ?? true;

  const evalCfg: OperatingConfig =
    nominalBalanced && cfg.parallelCount > 1 && cfg.parallelImbalance > 1
      ? { ...cfg, parallelImbalance: 1 }
      : cfg;

  const wccaRes = evaluateDevice(device, evalCfg);
  const wccaCh = wccaRes[channel];
  if (wccaRes.error || !wccaCh) {
    throw new Error(wccaRes.error || 'WCCA 通道计算不可用，无法执行六管互校。');
  }

  const recovery = opts.recovery ?? true;
  const run = captureSix(device, evalCfg, {
    channel,
    model,
    cycles: 1,
    angleDeg: 0,
    recovery,
    depth,
    phase: phaseDeg,
    electricalHz,
    fullElectricalCycle: true,
  });

  return auditSixSwitchCapture(run.capture, wccaCh, {
    corner: channel,
    model,
    modulationMode,
    depth,
    phaseDeg,
    electricalHz,
    parallelCount: evalCfg.parallelCount,
    imbalanceScaled: !nominalBalanced && channel === 'max' && cfg.parallelCount > 1 && cfg.parallelImbalance > 1,
  });
}
