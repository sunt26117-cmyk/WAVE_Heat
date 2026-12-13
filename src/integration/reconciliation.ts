/**
 * Pure Loss Reconciliation & Oscilloscope Power-Window Extraction Engine
 *
 * Zero DOM / React / localStorage dependencies.
 * Implements WAVE-Design-v1.1 Section 04 & Section 06 Rules #2, #3:
 * 1. Reconcile measured/extracted MOSFET loss against MOS Selector WCCA [Min, Typ, Max] envelope.
 * 2. Guard against double-counting Qrr/Eoss when measured Eon already includes reverse recovery.
 * 3. Extract Joule-conserving mission stage power from oscilloscope power channels over [X1, X2].
 */

import type {
  LossReconciliationMetricRow,
  LossReconciliationReport,
  MeasuredLossSnapshot,
  ReconciliationBandStatus,
  ScopePowerWindowExtraction,
  ThermalPowerStage,
  ThermalSourceId,
} from '../contracts/thermalContracts';
import type { MosfetDevice, OperatingConfig } from '../modules/mosSelector/types';
import { evaluateDevice } from '../modules/mosSelector/wccaEngine';
import { integratePowerWaveformWindow } from '../modules/thermalSimulation/core/powerTempModel';

function classifyAgainstBand(
  measured: number | null | undefined,
  minVal: number | null,
  maxVal: number | null,
): ReconciliationBandStatus {
  if (measured === null || measured === undefined || !Number.isFinite(measured)) {
    return 'not_available';
  }
  if (minVal === null || maxVal === null || !Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
    return 'not_available';
  }
  const lo = Math.min(minVal, maxVal);
  const hi = Math.max(minVal, maxVal);
  const eps = Math.max(1e-6, Math.abs(hi - lo) * 1e-4);
  if (measured > hi + eps) return 'above_max';
  if (measured < lo - eps) return 'below_min';
  return 'within_envelope';
}

function pctDiff(measured: number | null | undefined, typVal: number | null): number | null {
  if (
    measured === null ||
    measured === undefined ||
    !Number.isFinite(measured) ||
    typVal === null ||
    !Number.isFinite(typVal) ||
    Math.abs(typVal) < 1e-9
  ) {
    return null;
  }
  return ((measured - typVal) / Math.abs(typVal)) * 100;
}

/**
 * Reconciles a MeasuredLossSnapshot (from Tab 4 breakdown, direct power wave, or scope window)
 * against the MOS Selector WCCA [Min, Typ, Max] envelope for a given device & operating config.
 */
export function reconcileMeasuredLossWithWcca(
  measured: MeasuredLossSnapshot,
  device: MosfetDevice,
  cfg: OperatingConfig,
): LossReconciliationReport {
  const warnings: string[] = [];

  // If measured snapshot includes an explicit test temperature, evaluate WCCA at that Tj
  // for Typ while keeping Min/Max temperature corners intact when not overridden, or pin Tj when requested.
  const evalCfg: OperatingConfig =
    measured.tempC !== undefined && Number.isFinite(measured.tempC)
      ? {
          ...cfg,
          tj: {
            ...cfg.tj,
            typ: measured.tempC,
            min: Math.min(cfg.tj.min, measured.tempC),
            max: Math.max(cfg.tj.max, measured.tempC),
          },
        }
      : cfg;

  const wcca = evaluateDevice(device, evalCfg);
  const vdsMaxV = device.meta.vds_max_V;
  const vdsDeratingLimitV = vdsMaxV * (cfg.vdsDeratingFactor || 0.8);

  if (wcca.error || !wcca.min || !wcca.typ || !wcca.max) {
    return {
      valid: false,
      devicePartNumber: device.meta.part_number,
      measuredLabel: measured.label,
      overallStatus: 'not_available',
      rows: [],
      vdsDeratingLimitV,
      vdsPeakOverDerating:
        measured.vdsPeakV !== undefined && Number.isFinite(measured.vdsPeakV)
          ? measured.vdsPeakV > vdsDeratingLimitV
          : null,
      qrrDoubleCountGuardNote: 'WCCA 评估未通过或参数缺失，无法完成对账。',
      warnings: [wcca.error || 'WCCA 计算结果不完整'],
    };
  }

  const pMin = wcca.min;
  const pTyp = wcca.typ;
  const pMax = wcca.max;

  const measuredSw =
    measured.pSwTotalW !== undefined && Number.isFinite(measured.pSwTotalW)
      ? measured.pSwTotalW
      : measured.pTurnOnW !== undefined || measured.pTurnOffW !== undefined
        ? (measured.pTurnOnW ?? 0) + (measured.pTurnOffW ?? 0)
        : null;

  const known = measured.eonIncludesQrr !== undefined && measured.eonIncludesEoss !== undefined;
  const overlap = (parts: typeof pTyp.parts) => !known ? null : parts.pSw
    + (measured.eonIncludesQrr ? parts.pRr : 0) + (measured.eonIncludesEoss ? parts.pOss : 0);
  const [wccaSwMin, wccaSwTyp, wccaSwMax] = [pMin,pTyp,pMax].map(point=>overlap(point.parts));
  const qrrDoubleCountGuardNote = known
    ? `按积分边界对齐，不重复叠加 Qrr。Qrr ${measured.eonIncludesQrr?'已含':'未含'}，Eoss ${measured.eonIncludesEoss?'已含':'未含'}。`
    : 'Qrr 或 Eoss 的积分边界未知，暂停开关分项对账。';
  if (!known) warnings.push(qrrDoubleCountGuardNote);
  if (!measured.devicePartNumber) warnings.push('未关联测量型号，请核对器件、工况和来源。');
  if (measured.tempC===undefined) warnings.push('测量温度未知，当前采用工程温度，仅供参考。');

  const rows: LossReconciliationMetricRow[] = [
    {
      key: 'pTotal',
      label: '单管总损耗 P_total',
      unit: 'W',
      measured: Number.isFinite(measured.pTotalW) ? measured.pTotalW : null,
      wccaMin: pMin.pPwmTotal,
      wccaTyp: pTyp.pPwmTotal,
      wccaMax: pMax.pPwmTotal,
      diffVsTypPct: pctDiff(measured.pTotalW, pTyp.pPwmTotal),
      status: classifyAgainstBand(measured.pTotalW, pMin.pPwmTotal, pMax.pPwmTotal),
    },
    {
      key: 'pCond',
      label: '导通损耗 P_cond',
      unit: 'W',
      measured: measured.pCondW !== undefined && Number.isFinite(measured.pCondW) ? measured.pCondW : null,
      wccaMin: pMin.parts.pCond,
      wccaTyp: pTyp.parts.pCond,
      wccaMax: pMax.parts.pCond,
      diffVsTypPct: pctDiff(measured.pCondW, pTyp.parts.pCond),
      status: classifyAgainstBand(measured.pCondW, pMin.parts.pCond, pMax.parts.pCond),
    },
    {
      key: 'pSw',
      label: '开关损耗（按积分边界）',
      unit: 'W',
      measured: measuredSw,
      wccaMin: wccaSwMin,
      wccaTyp: wccaSwTyp,
      wccaMax: wccaSwMax,
      diffVsTypPct: pctDiff(measuredSw, wccaSwTyp),
      status: classifyAgainstBand(measuredSw, wccaSwMin, wccaSwMax),
      note: qrrDoubleCountGuardNote,
    },
    {
      key: 'pFreewheel',
      label: '死区/续流损耗 P_dead',
      unit: 'W',
      measured:
        measured.pFreewheelW !== undefined && Number.isFinite(measured.pFreewheelW)
          ? measured.pFreewheelW
          : null,
      wccaMin: pMin.parts.pDead,
      wccaTyp: pTyp.parts.pDead,
      wccaMax: pMax.parts.pDead,
      diffVsTypPct: pctDiff(measured.pFreewheelW, pTyp.parts.pDead),
      status: classifyAgainstBand(measured.pFreewheelW, pMin.parts.pDead, pMax.parts.pDead),
    },
  ];

  let vdsPeakOverDerating: boolean | null = null;
  if (measured.vdsPeakV !== undefined && Number.isFinite(measured.vdsPeakV)) {
    vdsPeakOverDerating = measured.vdsPeakV > vdsDeratingLimitV;
    rows.push({
      key: 'vdsPeak',
      label: '实测峰值电压 Vds_peak',
      unit: 'V',
      measured: measured.vdsPeakV,
      wccaMin: evalCfg.vbus.min,
      wccaTyp: evalCfg.vbus.typ,
      wccaMax: vdsDeratingLimitV,
      diffVsTypPct: pctDiff(measured.vdsPeakV, vdsDeratingLimitV),
      status: measured.vdsPeakV > vdsDeratingLimitV ? 'above_max' : 'within_envelope',
      note: `降额上限 = ${(cfg.vdsDeratingFactor * 100).toFixed(0)}% × ${vdsMaxV}V = ${vdsDeratingLimitV.toFixed(1)}V`,
    });
    if (vdsPeakOverDerating) {
      warnings.push(
        `实测 Vds_peak (${measured.vdsPeakV.toFixed(1)}V) 超过降额上限 (${vdsDeratingLimitV.toFixed(1)}V)，存在雪崩/过压风险！`,
      );
    }
  }

  const mismatched = measured.devicePartNumber && measured.devicePartNumber!==device.meta.part_number;
  if (mismatched) warnings.push('测量型号不匹配，禁止作为本器件的标定结果。');
  const totalStatus = mismatched ? 'not_available' : vdsPeakOverDerating ? 'above_max' : rows[0].status;
  if (rows[0].status === 'above_max') {
    warnings.push(
      `实测总损耗 (${measured.pTotalW.toFixed(3)}W) 高于 WCCA Max 包络 (${pMax.pPwmTotal.toFixed(3)}W)，建议检查寄生电感、驱动电流降额、实测结温或电流采样标定。`,
    );
  } else if (totalStatus === 'below_min') {
    warnings.push(
      `实测总损耗 (${measured.pTotalW.toFixed(3)}W) 低于 WCCA Min 包络 (${pMin.pPwmTotal.toFixed(3)}W)，请核查工况电流/占空比或探头延时对齐。`,
    );
  }

  return {
    valid: true,
    devicePartNumber: device.meta.part_number,
    measuredLabel: measured.label,
    overallStatus: totalStatus,
    rows,
    vdsDeratingLimitV,
    vdsPeakOverDerating,
    qrrDoubleCountGuardNote,
    warnings,
  };
}

export interface ScopePowerChannelLike {
  name: string;
  unit?: string;
  t: ArrayLike<number>;
  v: ArrayLike<number>;
}

function isLikelyPowerChannel(ch: ScopePowerChannelLike): boolean {
  const unit = (ch.unit || '').trim().toLowerCase();
  if (unit === 'w' || unit === 'watt' || unit === 'watts' || unit === 'kw' || unit === 'mw') {
    return true;
  }
  const name = ch.name.toLowerCase();
  return (
    /(^|[\s_\-(])p([_\-\s]|$)/.test(name) ||
    name.includes('power') ||
    name.includes('loss') ||
    name.includes('功率') ||
    name.includes('损耗') ||
    /^p(q[1-4]|[abc][hl]|_mos|_tot|_all)/i.test(ch.name.trim())
  );
}

function unitScaleToWatts(unit?: string): number {
  const u = (unit || '').trim().toLowerCase();
  if (u === 'kw') return 1000;
  if (u === 'mw') return 1e-3;
  return 1;
}

export type ScopeAllocation = 'mapped' | 'split' | 'replicate' | ThermalSourceId;

/** Default is strict per-device mapping. Broadcasting requires explicit consent. */
export function extractMissionStageFromScopeChannels(params: {
  channels: ScopePowerChannelLike[];
  windowStartSec: number;
  windowEndSec: number;
  sourceIds: readonly ThermalSourceId[];
  stageLabel?: string;
  explicitChannelName?: string;
  allocation?: ScopeAllocation;
}): ScopePowerWindowExtraction {
  const {sourceIds, windowStartSec, windowEndSec, explicitChannelName, allocation='mapped'}=params;
  const warnings:string[]=[];
  const fail=(error:string):ScopePowerWindowExtraction=>({
    valid:false, stage:null, windowStartSec,windowEndSec,durationSec:0,
    perSourceEnergyJ:{},perSourceAvgPowerW:{},matchedChannels:[],totalEnergyJ:0,warnings,errors:[error]
  });
  const channels=params.channels.filter(c=>explicitChannelName ? c.name===explicitChannelName : isLikelyPowerChannel(c));
  if (!channels.length || !sourceIds.length) return fail('没有可用功率通道或目标热源。');
  if (new Set(sourceIds).size!==sourceIds.length) return fail('热源 ID 重复。');
  const mapping=new Map<ThermalSourceId,ScopePowerChannelLike>();
  if (allocation==='mapped') {
    for (const id of sourceIds) {
      const rx=new RegExp('(?:^|[^a-z0-9])p?_?'+id+'(?:[^a-z0-9]|$)','i');
      const found=channels.filter(ch=>rx.test(ch.name));
      if (found.length!==1 || [...mapping.values()].includes(found[0]))
        return fail(id+' 功率通道缺失或不唯一。请按位号绑定，或明确选择单路分配方式。');
      mapping.set(id,found[0]);
    }
  } else {
    if (channels.length!==1) return fail('请选择唯一的输入功率通道。');
    if (allocation!=='split' && allocation!=='replicate' && !sourceIds.includes(allocation))
      return fail('目标热源不存在。');
    for(const id of sourceIds) mapping.set(id,channels[0]);
    if (allocation==='replicate') warnings.push('按单管功率复制到每个位置，整板能量按管数放大。');
  }
  let t0=Math.min(windowStartSec,windowEndSec),t1=Math.max(windowStartSec,windowEndSec);
  const start=t0,end=t1;
  for(const ch of new Set(mapping.values())) {
    if (ch.t.length!==ch.v.length || ch.t.length<2) return fail(ch.name+' 采样点无效。');
    for(let k=0;k<ch.t.length;k++) {
      if (!Number.isFinite(ch.t[k]) || !Number.isFinite(ch.v[k]) || (k>0 && ch.t[k]<=ch.t[k-1]))
        return fail(ch.name+' 存在非有限值或重复、倒序时间戳。');
    }
    t0=Math.max(t0,ch.t[0]);
    t1=Math.min(t1,ch.t[ch.t.length-1]);
  }
  const durationSec=t1-t0;
  if (!(durationSec>0) || !Number.isFinite(durationSec)) return fail('功率通道与选区没有公共时间段。');
  if (t0!==start || t1!==end) warnings.push('已裁至所有通道的公共区间 '+t0+' ~ '+t1+' s。');
  const perSourceEnergyJ:ScopePowerWindowExtraction['perSourceEnergyJ']={};
  const fixedPowerW:ThermalPowerStage['fixedPowerW']={};
  const matchedChannels:ScopePowerWindowExtraction['matchedChannels']=[];
  let totalEnergyJ=0;
  const cache=new Map<ScopePowerChannelLike,number>();
  for (const [sourceId,ch] of mapping) {
    if (!cache.has(ch)) {
      const stats=integratePowerWaveformWindow(Float64Array.from(ch.t),Float64Array.from(ch.v),t0,t1);
      if (!stats.valid || !Number.isFinite(stats.energyJ) || stats.energyJ<0) return fail(ch.name+' 积分无效或平均耗散为负，请检查极性。');
      cache.set(ch,stats.energyJ*unitScaleToWatts(ch.unit));
    }
    const weight=allocation==='split' ? 1/sourceIds.length :
      allocation==='mapped' || allocation==='replicate' || allocation===sourceId ? 1 : 0;
    const energyJ=cache.get(ch)!*weight, avgPowerW=energyJ/durationSec;
    perSourceEnergyJ[sourceId]=energyJ;
    fixedPowerW[sourceId]=avgPowerW;
    totalEnergyJ+=energyJ;
    matchedChannels.push({sourceId,channelName:ch.name,avgPowerW,energyJ});
  }
  const stage:ThermalPowerStage={
    id:'scope_'+Date.now().toString(36),label:params.stageLabel||'示波器 '+allocation,
    durationSec,fixedPowerW
  };
  return {valid:true,windowStartSec:t0,windowEndSec:t1,durationSec,stage,perSourceEnergyJ,
    perSourceAvgPowerW:fixedPowerW,matchedChannels,totalEnergyJ,warnings,errors:[]};
}
