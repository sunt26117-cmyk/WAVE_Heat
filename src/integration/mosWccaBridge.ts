/**
 * Pure Boundary Adapter: MOS Selector WCCA -> PowerTempModel P(Tj)
 *
 * Evaluates a candidate MosfetDevice under the active OperatingConfig across a grid of
 * junction temperatures [25, 50, 75, 100, 125, 150] degC to build an auditable,
 * electro-thermal-ready PowerTempModel for Multi-Heat-Source Simulation.
 */

import type { EvalChannel, MosfetDevice, OperatingConfig } from '../modules/mosSelector/types';
import { evaluateDevice } from '../modules/mosSelector/wccaEngine';
import type { PowerTempModel, PowerTempPoint } from '../contracts/thermalContracts';
import { createPowerTempModel } from '../modules/thermalSimulation/core/powerTempModel';

export const DEFAULT_WCCA_TEMP_GRID_C = [25, 50, 75, 100, 125, 150] as const;

export function buildPowerTempModelFromMosWcca(params: {
  device: MosfetDevice;
  cfg: OperatingConfig;
  channel?: EvalChannel;
  tempGridC?: readonly number[];
  useBypass?: boolean;
}): { ok: boolean; model?: PowerTempModel; warnings: string[]; error?: string } {
  const channel: EvalChannel = params.channel ?? 'typ';
  const grid = params.tempGridC && params.tempGridC.length > 0 ? params.tempGridC : DEFAULT_WCCA_TEMP_GRID_C;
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
    const pTotal = params.useBypass ? chRes.pBypass : chRes.pPwmTotal;
    if (!Number.isFinite(pTotal) || pTotal < 0) {
      warnings.push(`Tj=${tj}°C 功耗无效 (${String(pTotal)})，已跳过该温度点。`);
      continue;
    }
    points.push({
      tempC: tj,
      pTotalW: pTotal,
      pCondW: params.useBypass ? chRes.pBypass : chRes.parts.pCond,
      // Only total overlap is identifiable from this aggregated WCCA value.
      pFreewheelW: params.useBypass ? 0 : chRes.parts.pDead + chRes.parts.pRr,
      pUnclassifiedW: params.useBypass ? 0 : chRes.parts.pSw + chRes.parts.pOss + chRes.parts.pGateMos,
    });
  }

  if (points.length !== grid.length) {
    return {
      ok: false,
      warnings,
      error: `器件 ${params.device.meta.part_number} 在当前工况下部分温度点无效，停止推送（可能存在欠驱动或脉宽不足）。`,
    };
  }

  const cornerLabel = channel === 'max' ? 'Max(WCCA)' : channel === 'min' ? 'Min' : 'Typ';
  const modeLabel = params.useBypass ? '100%直通' : `${params.cfg.topology} ${params.cfg.fswKhz}kHz`;
  const model = createPowerTempModel({
    name: `${params.device.meta.part_number} [${cornerLabel} · ${modeLabel}]`,
    sourceKind: 'mos_selector_wcca',
    source: 'MosSelectorWcca',
    hasBreakdown: true,
    tempDomain: 'junction',
    points,
    conditionLabel: `${modeLabel} · ${params.cfg.vbus[channel]} V · ${params.cfg.iload[channel]} A · ${cornerLabel}`,
    conditionKey: JSON.stringify({ modeLabel, channel, cfg: params.cfg }),
    devicePartNumber: params.device.meta.part_number,
    packageName: params.device.meta.package,
  });

  return { ok: true, model, warnings };
}
