/**
 * FOC DynoLab V3 - Forward/Reverse Operating Point Solver Adapter
 *
 * Reuses the existing motorPhysics Id=0 steady-state equations (loss, harness drop,
 * magnetic saturation, and SVPWM voltage limit checks).
 * - Shaft torque input is signed [N·m].
 * - d/q currents use amplitude-invariant Clarke/Park peak values [A].
 */

import {
  calcOmegaM,
  calcP0LossW,
  forwardVerifyPoint,
  getEffectiveRsOhm,
  solveSinglePoint,
  validateMotorParams,
  type ForwardVerifyResult,
  type MotorParams,
  type SinglePointResult,
} from './motorPhysics';

export interface DqPhaseResult {
  peak: number;
  rms: number | null;
  copper: number;
}

export interface TorqueRootResult {
  iq: number;
  alternate: number | null;
}

export interface MechanicalPointResult {
  f: ForwardVerifyResult;
  root: TorqueRootResult;
  phase: DqPhaseResult;
}

export function phaseFromDq(id: number, iq: number, rpm: number, rs: number): DqPhaseResult {
  if (![id, iq, rpm, rs].every(Number.isFinite) || rs <= 0) {
    throw Error('dq 或相电阻无效');
  }
  const peak = Math.hypot(id, iq);
  return {
    peak,
    rms: rpm === 0 ? null : peak / Math.SQRT2,
    copper: 1.5 * rs * peak * peak,
  };
}

export function reversePoint(
  v: number,
  i: number,
  n: number,
  p: MotorParams,
  confirmed?: number
): SinglePointResult {
  if (!Number.isFinite(i)) {
    throw Error('缺少母线电流');
  }
  return solveSinglePoint(v, i, n, p, confirmed);
}

export function usable(r: SinglePointResult): boolean {
  const a = r.alerts;
  return (
    Number.isFinite(r.iqA) &&
    Number.isFinite(r.tEstNm) &&
    Number.isFinite(r.mCmd) &&
    !a.invalidBus &&
    !a.regenLimit &&
    !a.cmdSat &&
    !a.motorSat &&
    (!a.iqSignAmbiguous || r.iqBranchConfirmed) &&
    !a.zeroDrift
  );
}

export function torqueRoot(k: number, beta: number, target: number): TorqueRootResult {
  if (![k, beta, target].every(Number.isFinite) || k <= 0 || beta < 0) {
    throw Error('扭矩参数无效');
  }
  const d = k * k - 4 * beta * target * target;
  if (d < 0) {
    throw Error('所需电磁扭矩超过当前饱和模型范围');
  }
  const iq = (2 * target) / (k + Math.sqrt(d));
  return {
    iq,
    alternate: beta > 0 && target !== 0 && d > 0 ? 1 / (beta * iq) : null,
  };
}

export function mechanicalPoint(
  v: number,
  n: number,
  shaft: number,
  p: MotorParams
): MechanicalPointResult {
  validateMotorParams(p);
  if (![v, n, shaft].every(Number.isFinite) || v <= 0 || Math.abs(n) < 1e-6) {
    throw Error('需要有效电压、非零转速和轴端扭矩');
  }
  const target = shaft + calcP0LossW(n, p.p0A, p.p0B) / calcOmegaM(n);
  const root = torqueRoot(1.5 * p.kePrime, p.betaSat, target);
  const f = forwardVerifyPoint(root.iq, n, v, p);
  if (f.alerts.invalidBus || !Number.isFinite(f.iBusEstA)) {
    throw Error('线束或母线模型无解');
  }
  if (f.alerts.cmdSat || f.alerts.motorSat) {
    throw Error('所需电压超限，检查弱磁或电压设置');
  }
  if (!Number.isFinite(f.tEstNm) || Math.abs(f.tEstNm - shaft) > 1e-6 * (1 + Math.abs(shaft))) {
    throw Error('正向回代误差超限');
  }
  return {
    f,
    root,
    phase: phaseFromDq(0, root.iq, n, getEffectiveRsOhm(p)),
  };
}
