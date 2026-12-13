/**
 * Exact closed-form gate voltage ramp solver for linear Q-V segments under
 * resistive (VR), constant-current VCP (boosted), or current-limited resistive
 * discharge (CC sink: Ig(v) = min(limit, v / R)).
 *
 * Here `startV >= endV >= 0` represent the remaining distance |V_rail - V_gs|
 * as V_gs moves monotonically toward the target rail.
 */
export interface GateRampResult {
  /** Charge-average effective current Q / T (A); 0 when transition cannot complete in finite time */
  amps: number;
  /** Time-average normalized progress ∫_0^1 p(u) du in [0, 1] */
  meanProgress: number;
  /** Charge-average current (1 / Q) ∫ |Ig| dQ (A), used for Rg_int dissipation */
  meanChargeCurrent: number;
  /** Normalized time fraction where CC->resistive knee occurs (0 when no interior knee) */
  kneeFraction: number;
  /** Normalized voltage/charge progress p(u) in [0, 1] at normalized time u in [0, 1] */
  progress: (u: number) => number;
}

function clamp01(u: number): number {
  return u <= 0 ? 0 : u >= 1 ? 1 : u;
}

function pureResistiveMean(v0: number, v1: number): number {
  const rel = (v0 - v1) / v0;
  if (rel < 1e-6) return 0.5 + rel / 12;
  return v0 / (v0 - v1) - 1 / Math.log(v0 / v1);
}

function pureResistiveProgress(v0: number, v1: number, u: number): number {
  const c = clamp01(u);
  const rel = (v0 - v1) / v0;
  if (rel < 1e-6) return c;
  return (v0 * (1 - Math.pow(v1 / v0, c))) / (v0 - v1);
}

export function gateRamp(
  startV: number,
  endV: number,
  resistance: number,
  limit = Infinity,
  boosted = false,
): GateRampResult {
  const lim = limit === undefined ? Infinity : limit;
  const zero: GateRampResult = {
    amps: 0,
    meanProgress: 0.5,
    meanChargeCurrent: 0,
    kneeFraction: 0,
    progress: () => 0,
  };

  if (!Number.isFinite(startV) || !Number.isFinite(endV) || !Number.isFinite(resistance) || resistance < 0) {
    return zero;
  }
  if (lim <= 0) {
    return zero;
  }

  // Boosted VCP constant-current charge source: Ig = limit regardless of R and Vgs
  if (boosted && Number.isFinite(lim)) {
    if (startV <= endV && Math.abs(startV - endV) > 1e-12) return zero;
    return {
      amps: lim,
      meanProgress: 0.5,
      meanChargeCurrent: lim,
      kneeFraction: 0,
      progress: clamp01,
    };
  }

  // Degenerate zero-span segment
  const span = startV - endV;
  if (Math.abs(span) <= 1e-12) {
    if (startV <= 0) return zero;
    const inst = resistance <= 0 ? (Number.isFinite(lim) ? lim : 0) : Math.min(lim, startV / resistance);
    return {
      amps: inst,
      meanProgress: 0.5,
      meanChargeCurrent: inst,
      kneeFraction: 0,
      progress: clamp01,
    };
  }
  if (span < 0 || startV <= 0 || endV < 0) {
    return zero;
  }

  // Zero resistance with finite current limit -> pure constant current
  if (resistance <= 0) {
    if (!Number.isFinite(lim)) return zero;
    return {
      amps: lim,
      meanProgress: 0.5,
      meanChargeCurrent: lim,
      kneeFraction: 0,
      progress: clamp01,
    };
  }

  const vKnee = Number.isFinite(lim) ? lim * resistance : Infinity;

  // Case 1: Pure constant-current segment (vKnee <= endV)
  if (vKnee <= endV + 1e-12 * startV) {
    return {
      amps: lim,
      meanProgress: 0.5,
      meanChargeCurrent: lim,
      kneeFraction: 0,
      progress: clamp01,
    };
  }

  // Case 2: Pure resistive (RC exponential) segment (vKnee >= startV)
  if (vKnee >= startV - 1e-12 * startV) {
    const meanChargeCurrent = (startV + endV) / (2 * resistance);
    if (endV <= 0) {
      return {
        amps: 0,
        meanProgress: 1,
        meanChargeCurrent,
        kneeFraction: 0,
        progress: () => 1,
      };
    }
    const rel = span / startV;
    const lnRatio = rel < 1e-6 ? rel * (1 + rel / 2 + (rel * rel) / 3) : Math.log(startV / endV);
    const amps = span / (resistance * lnRatio);
    return {
      amps,
      meanProgress: pureResistiveMean(startV, endV),
      meanChargeCurrent,
      kneeFraction: 0,
      progress: (u) => pureResistiveProgress(startV, endV, u),
    };
  }

  // Case 3: Mixed CC (startV -> vKnee) followed by resistive RC (vKnee -> endV)
  const alpha = (startV - vKnee) / span;
  const meanChargeCurrent =
    (lim * (startV - vKnee) + (vKnee * vKnee - endV * endV) / (2 * resistance)) / span;

  if (endV <= 0) {
    return {
      amps: 0,
      meanProgress: 1,
      meanChargeCurrent,
      kneeFraction: 0,
      progress: () => 1,
    };
  }

  const tau1 = (startV - vKnee) / vKnee;
  const tau2 = Math.log(vKnee / endV);
  const tauTot = tau1 + tau2;
  const amps = span / (resistance * tauTot);
  const kneeFraction = tau1 / tauTot;
  const rcMean = pureResistiveMean(vKnee, endV);
  const meanProgress = kneeFraction * (alpha * 0.5) + (1 - kneeFraction) * (alpha + (1 - alpha) * rcMean);

  return {
    amps,
    meanProgress,
    meanChargeCurrent,
    kneeFraction,
    progress: (u) => {
      const c = clamp01(u);
      if (c <= kneeFraction) {
        return kneeFraction > 0 ? alpha * (c / kneeFraction) : alpha;
      }
      const rcU = 1 - kneeFraction > 0 ? (c - kneeFraction) / (1 - kneeFraction) : 1;
      return alpha + (1 - alpha) * pureResistiveProgress(vKnee, endV, rcU);
    },
  };
}
