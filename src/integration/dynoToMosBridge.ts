import {localDutyPct} from '../shared/modulation';
/**
 * Pure Cross-Workspace Bridge: FOC DynoLab -> MOS Selector
 *
 * Strictly enforces WAVE-Design-v1.1 Section 06 Rule #1 & Section 07 Test 4:
 * - Rotating sinusoidal FOC (dq peak convention):
 *     I_phase_peak = sqrt(Id^2 + Iq^2)
 *     I_phase_RMS  = I_phase_peak / sqrt(2)
 *   Example: Id = 0 A, Iq = 100 A -> I_phase_RMS = 70.7107 A (never 100 A!).
 * - Locked-rotor / Stall (fe ≈ 0 Hz):
 *     Three phases are fixed DC currents (worst phase carries Ia = Iq, Ib = Ic = -Iq/2).
 *     Uses max single-phase steady current |I_phase_worst| and emits an explicit stall warning.
 * - Never silently overwrites OperatingConfig; returns an immutable preview + diff rows.
 */

import {
  THERMAL_CONTRACTS_SCHEMA_VERSION,
  type DynoOperatingPointSnapshot,
} from '../contracts/thermalContracts';
import type { BoundedParam, OperatingConfig } from '../modules/mosSelector/types';

export interface DynoOperatingPointInput {
  label?: string;
  vBusV: number;
  idPeakA?: number;
  iqPeakA: number;
  isStall: boolean;
  rpm: number;
  feHz: number;
  electricalAngleDeg?: number;
  modulationMode?: 'SVPWM' | 'DPWM1';
  modDepthM: number;
  normalizedDepth?: number;
  phiCmdDeg: number;
  fswKhz: number;
  tDeadNs: number;
  tAmbC: number;
  torqueNm?: number;
  mechanicalPowerW?: number;
  notes?: string;
}

export interface MosConfigPreviewDiffRow {
  field: string;
  label: string;
  unit: string;
  beforeText: string;
  afterText: string;
  changed: boolean;
  note?: string;
}

export interface DynoToMosPreviewResult {
  nextCfg: OperatingConfig;
  diffRows: MosConfigPreviewDiffRow[];
  warnings: string[];
}

function roundTo(val: number, digits = 4): number {
  const f = Math.pow(10, digits);
  return Math.round(val * f) / f;
}

function computeBoundedFromTyp(current: BoundedParam, nextTyp: number, minFloor = 0): BoundedParam {
  const safeTyp = Math.max(minFloor, Number.isFinite(nextTyp) ? nextTyp : current.typ);
  if (current.autoFromTol) {
    const tol = Math.max(0, current.tolPct);
    return {
      ...current,
      typ: roundTo(safeTyp, 3),
      min: roundTo(Math.max(minFloor, safeTyp * (1 - tol / 100)), 3),
      max: roundTo(safeTyp * (1 + tol / 100), 3),
    };
  }
  // Manual mode: keep user's relative spread ratio around typ safely clamped
  const prevTyp = Math.abs(current.typ) > 1e-9 ? current.typ : safeTyp || 1;
  const loRatio = Math.min(1, Math.max(0, current.min / prevTyp));
  const hiRatio = Math.max(1, current.max / prevTyp);
  return {
    ...current,
    typ: roundTo(safeTyp, 3),
    min: roundTo(Math.max(minFloor, safeTyp * loRatio), 3),
    max: roundTo(Math.max(safeTyp, safeTyp * hiRatio), 3),
  };
}

/**
 * Computes exact phase current RMS & stall phase breakdown from FOC dq peak values.
 */
export function buildOperatingPointSnapshotFromDyno(
  input: DynoOperatingPointInput,
): DynoOperatingPointSnapshot {
  const idPeakA = Number.isFinite(input.idPeakA) ? Number(input.idPeakA) : 0;
  const iqPeakA = Number.isFinite(input.iqPeakA) ? Number(input.iqPeakA) : 0;
  const iPhasePeakA = Math.hypot(idPeakA, iqPeakA);
  const warnings: string[] = [];

  let iPhaseRmsA: number;
  let stallPhaseCurrentsA: { ia: number; ib: number; ic: number } | undefined;

  if (input.isStall) {
    // Locked-rotor (0 RPM / fe ≈ 0): electrical angle is stationary.
    // Default worst-case alignment puts full magnitude on Phase A (Ia = Iq, Ib = Ic = -Iq/2)
    // unless a specific electrical angle is supplied.
    if (Number.isFinite(input.electricalAngleDeg)) {
      const th = (Number(input.electricalAngleDeg) * Math.PI) / 180;
      const twoPi3 = (2 * Math.PI) / 3;
      const ia = iPhasePeakA * Math.cos(th);
      const ib = iPhasePeakA * Math.cos(th - twoPi3);
      const ic = iPhasePeakA * Math.cos(th + twoPi3);
      stallPhaseCurrentsA = {
        ia: roundTo(ia, 4),
        ib: roundTo(ib, 4),
        ic: roundTo(ic, 4),
      };
      iPhaseRmsA = Math.max(Math.abs(ia), Math.abs(ib), Math.abs(ic));
    } else {
      stallPhaseCurrentsA = {
        ia: roundTo(iPhasePeakA, 4),
        ib: roundTo(-0.5 * iPhasePeakA, 4),
        ic: roundTo(-0.5 * iPhasePeakA, 4),
      };
      iPhaseRmsA = iPhasePeakA;
    }
    warnings.push(
      `堵转工况 (fe=${input.feHz.toFixed(2)} Hz)：三相不再正弦旋转，按最劣单相直流电流 ${iPhaseRmsA.toFixed(2)} A（Ia=${stallPhaseCurrentsA.ia.toFixed(2)} A, Ib=${stallPhaseCurrentsA.ib.toFixed(2)} A, Ic=${stallPhaseCurrentsA.ic.toFixed(2)} A）导入，请注意单相热偏置！`,
    );
  } else {
    // Strict sinusoidal rotating RMS: sqrt(Id^2 + Iq^2) / sqrt(2)
    iPhaseRmsA = iPhasePeakA / Math.SQRT2;
  }

  const vBusV = Math.max(0.1, Number.isFinite(input.vBusV) ? input.vBusV : 12);
  const fswKhz = Math.max(0.5, Number.isFinite(input.fswKhz) ? input.fswKhz : 20);
  const tDeadNs = Math.max(0, Number.isFinite(input.tDeadNs) ? input.tDeadNs : 500);
  const tAmbC = Number.isFinite(input.tAmbC) ? input.tAmbC : 25;
  const modulationMode = input.modulationMode === 'DPWM1' ? 'DPWM1' : 'SVPWM';
  const modDepthM = Number.isFinite(input.modDepthM) ? input.modDepthM : 0;
  const phiCmdDeg = Number.isFinite(input.phiCmdDeg) ? input.phiCmdDeg : 0;

  const fingerprint = [
    vBusV.toFixed(3),
    idPeakA.toFixed(3),
    iqPeakA.toFixed(3),
    input.isStall ? 'STALL' : 'ROT',
    input.rpm.toFixed(1),
    fswKhz.toFixed(2),
    tDeadNs.toFixed(1),
    tAmbC.toFixed(1),
    modulationMode, modDepthM, input.normalizedDepth, input.feHz, phiCmdDeg, input.electricalAngleDeg ?? 'worst',
  ].join('|');

  const label =
    input.label ||
    (input.isStall
      ? `测功台堵转 ${vBusV.toFixed(1)}V · I_worst=${iPhaseRmsA.toFixed(1)}A`
      : `测功台 ${input.rpm.toFixed(0)}rpm · ${vBusV.toFixed(1)}V · I_rms=${iPhaseRmsA.toFixed(1)}A`);

  return {
    id: `dyno_op_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    schemaVersion: THERMAL_CONTRACTS_SCHEMA_VERSION,
    revision: 1,
    createdAtIso: new Date().toISOString(),
    source: 'FocDynoLab',
    fingerprint,
    label,
    vBusV: roundTo(vBusV, 4),
    idPeakA: roundTo(idPeakA, 4),
    iqPeakA: roundTo(iqPeakA, 4),
    iPhasePeakA: roundTo(iPhasePeakA, 4),
    iPhaseRmsA: roundTo(iPhaseRmsA, 4),
    isStall: input.isStall,
    rpm: roundTo(input.rpm, 2),
    feHz: roundTo(input.feHz, 3),
    electricalAngleDeg: input.electricalAngleDeg,
    modulationMode,
    modDepthM: roundTo(modDepthM, 4),
    normalizedDepth: input.normalizedDepth,
    phiCmdDeg: roundTo(phiCmdDeg, 2),
    fswKhz: roundTo(fswKhz, 3),
    tDeadNs: roundTo(tDeadNs, 2),
    tAmbC: roundTo(tAmbC, 2),
    torqueNm: input.torqueNm,
    mechanicalPowerW: input.mechanicalPowerW,
    stallPhaseCurrentsA,
    warnings,
    notes: input.notes,
  };
}

/**
 * Generates a non-mutating preview of applying a DynoLab OperatingPointSnapshot
 * onto the MOS Selector OperatingConfig.
 *
 * Per WAVE-Design-v1.1 Section 04/06:
 * - Actual solved/measured operating values enter the `Typ` corner.
 * - `Min` / `Max` keep the user's tolerance band so WCCA envelope remains intact.
 * - Rotating FOC targets `THREE_PHASE_SVPWM` with I_phase_RMS; stall warns about single-phase DC bias.
 */
export function previewDynoOperatingPointForMosConfig(
  snapshot: DynoOperatingPointSnapshot,
  currentCfg: OperatingConfig,
): DynoToMosPreviewResult {
  const warnings = [...snapshot.warnings];
  const nextTopology = snapshot.isStall ? 'HALF_BRIDGE_SYNC' : 'THREE_PHASE_SVPWM';

  const nextVbus = computeBoundedFromTyp(currentCfg.vbus, snapshot.vBusV, 0.5);
  const nextIload = computeBoundedFromTyp(currentCfg.iload, snapshot.iPhaseRmsA, 0.1);
  const nextTdead = computeBoundedFromTyp(currentCfg.tdeadNs, snapshot.tDeadNs, 0);
  const nextFswKhz = roundTo(Math.max(0.5, snapshot.fswKhz), 3);

  const modulation = snapshot.normalizedDepth !== undefined && Number.isFinite(snapshot.normalizedDepth)
    ? {normalizedDepth:snapshot.normalizedDepth, phaseOffsetDeg:snapshot.phiCmdDeg, mode:snapshot.modulationMode,
        electricalHz: Number.isFinite(snapshot.feHz) ? snapshot.feHz : undefined}
    : undefined;
  const targetDutyPct = !snapshot.isStall ? 50 : modulation
    ? localDutyPct(modulation, snapshot.iqPeakA<0 ? 270 : 90)
    : Math.min(95, Math.max(5, 50+50*Math.abs(snapshot.modDepthM)));
  const nextDuty = computeBoundedFromTyp(currentCfg.dutyPct,targetDutyPct,0);
  nextDuty.max=Math.min(100,nextDuty.max);

  if (snapshot.modulationMode === 'DPWM1') {
    warnings.push(
      '测功台采用 DPWM1 调制（有效开关次数约降 1/3）；MOS 选型台 THREE_PHASE_SVPWM 按连续 SVPWM 评估，开关损耗偏保守（安全裕量）。',
    );
  }
  if (snapshot.isStall) {
    warnings.push(
      '堵转工况已切换建议拓扑为 HALF_BRIDGE_SYNC（单相最劣支路直流量评估），使用测功台电流，不继承 RL。高边占空比为近似，需按实际桥臂核对。',
    );
  }

  const nextCfg: OperatingConfig = {
    ...currentCfg,
    topology: nextTopology,
    ...(snapshot.isStall ? { singleSwitchLoadType: 'INDUCTIVE' as const,
      bridgeSide: snapshot.iqPeakA<0 ? 'LOW_SIDE' as const : 'HIGH_SIDE' as const } : {}),
    fswKhz: nextFswKhz,
    vbus: nextVbus,
    iload: nextIload,
    tdeadNs: nextTdead,
    dutyPct: nextDuty,
    dynoModulation: snapshot.isStall ? undefined : modulation,
  };

  const diffRows: MosConfigPreviewDiffRow[] = [
    {
      field: 'topology',
      label: '拓扑模式',
      unit: '-',
      beforeText: currentCfg.topology,
      afterText: nextCfg.topology,
      changed: currentCfg.topology !== nextCfg.topology,
      note: snapshot.isStall ? '堵转按单相最劣桥臂评估' : '三相 FOC 旋转工况',
    },
    {
      field: 'vbus',
      label: '母线电压 Vbus (Typ)',
      unit: 'V',
      beforeText: `${currentCfg.vbus.typ.toFixed(2)} [${currentCfg.vbus.min.toFixed(1)}~${currentCfg.vbus.max.toFixed(1)}]`,
      afterText: `${nextCfg.vbus.typ.toFixed(2)} [${nextCfg.vbus.min.toFixed(1)}~${nextCfg.vbus.max.toFixed(1)}]`,
      changed: Math.abs(currentCfg.vbus.typ - nextCfg.vbus.typ) > 1e-3,
      note: '实测/求解工况写入 Typ，保留原容差带',
    },
    {
      field: 'iload',
      label: snapshot.isStall ? '最劣相电流 I_worst (Typ)' : '相电流有效值 I_rms (Typ)',
      unit: 'A',
      beforeText: `${currentCfg.iload.typ.toFixed(2)} [${currentCfg.iload.min.toFixed(1)}~${currentCfg.iload.max.toFixed(1)}]`,
      afterText: `${nextCfg.iload.typ.toFixed(2)} [${nextCfg.iload.min.toFixed(1)}~${nextCfg.iload.max.toFixed(1)}]`,
      changed: Math.abs(currentCfg.iload.typ - nextCfg.iload.typ) > 1e-3,
      note: snapshot.isStall
        ? `堵转 Ia=${snapshot.stallPhaseCurrentsA?.ia.toFixed(2) ?? snapshot.iPhaseRmsA.toFixed(2)} A`
        : `由 Id=${snapshot.idPeakA.toFixed(2)}A, Iq=${snapshot.iqPeakA.toFixed(2)}A 峰值严格换算为 √(Id²+Iq²)/√2`,
    },
    {
      field: 'fswKhz',
      label: 'PWM 开关频率 Fsw',
      unit: 'kHz',
      beforeText: `${currentCfg.fswKhz.toFixed(2)}`,
      afterText: `${nextCfg.fswKhz.toFixed(2)}`,
      changed: Math.abs(currentCfg.fswKhz - nextCfg.fswKhz) > 1e-3,
    },
    {
      field: 'tdeadNs',
      label: '死区时间 t_dead (Typ)',
      unit: 'ns',
      beforeText: `${currentCfg.tdeadNs.typ.toFixed(1)}`,
      afterText: `${nextCfg.tdeadNs.typ.toFixed(1)}`,
      changed: Math.abs(currentCfg.tdeadNs.typ - nextCfg.tdeadNs.typ) > 1e-2,
    },
  ];

  return {
    nextCfg,
    diffRows,
    warnings,
  };
}
