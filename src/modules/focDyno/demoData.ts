/**
 * FOC DynoLab V2 - Deterministic 13.5V / 30W Demo Datasets & Motor Baseline Parameters
 */

import {
  MotorParams,
  calcKeFromNoLoad,
  calcKsat,
  calcOmegaM,
  calcP0LossW,
  calcRsAnchorOhm,
} from './motorPhysics';
import { CalibrationReport, RsFitMode, TabularDataset, parseCsvText } from './dynoCalibrator';

export function createEmptyMotorParams(): MotorParams {
  return {
    polePairs: Number.NaN,
    kePrime: Number.NaN,
    rLL25Ohm: Number.NaN,
    tCoilC: Number.NaN,
    lLLmH: Number.NaN,
    n0Rpm: Number.NaN,
    betaSat: Number.NaN,
    p0A: Number.NaN,
    p0B: Number.NaN,
    rsEffOverrideOhm: null,
    iIdleA: Number.NaN,
    etaInv: Number.NaN,
    iDeadbandA: Number.NaN,
    rLineOhm: Number.NaN,
    rdsOnMOhm: Number.NaN,
    tDeadNs: Number.NaN,
    fSwKhz: Number.NaN,
    vSdV: Number.NaN,
  };
}

export function createEmptyTabularDataset(): TabularDataset {
  return {
    fileName: '',
    headers: [],
    rows: [],
  };
}

/**
 * Resolves UI MotorParams for physics solvers without mutating blank user inputs.
 * Returns null if required motor nameplate parameters (p, Ke', R_LL) are blank or invalid.
 * Blank optional parameters fall back to strictly neutral physical values (0 loss / etaInv=1 / 25°C).
 */
export function resolveParamsForSolver(params: MotorParams): MotorParams | null {
  if (
    !Number.isFinite(params.polePairs) ||
    params.polePairs < 1 ||
    !Number.isFinite(params.kePrime) ||
    params.kePrime <= 0 ||
    !Number.isFinite(params.rLL25Ohm) ||
    params.rLL25Ohm <= 0
  ) {
    return null;
  }
  const tCoilC = Number.isFinite(params.tCoilC) ? params.tCoilC : 25;
  const etaInv =
    Number.isFinite(params.etaInv) && params.etaInv > 0 && params.etaInv <= 1 ? params.etaInv : 1;
  const rsEffOverrideOhm =
    params.rsEffOverrideOhm !== null &&
    Number.isFinite(params.rsEffOverrideOhm) &&
    params.rsEffOverrideOhm > 0
      ? params.rsEffOverrideOhm
      : null;
  return {
    polePairs: Math.round(params.polePairs),
    kePrime: params.kePrime,
    rLL25Ohm: params.rLL25Ohm,
    tCoilC,
    lLLmH: Number.isFinite(params.lLLmH) && params.lLLmH >= 0 ? params.lLLmH : 0,
    n0Rpm: Number.isFinite(params.n0Rpm) && params.n0Rpm > 0 ? params.n0Rpm : 1,
    betaSat: Number.isFinite(params.betaSat) && params.betaSat >= 0 ? params.betaSat : 0,
    p0A: Number.isFinite(params.p0A) && params.p0A >= 0 ? params.p0A : 0,
    p0B: Number.isFinite(params.p0B) && params.p0B >= 0 ? params.p0B : 0,
    rsEffOverrideOhm,
    iIdleA: Number.isFinite(params.iIdleA) && params.iIdleA >= 0 ? params.iIdleA : 0,
    etaInv,
    iDeadbandA: Number.isFinite(params.iDeadbandA) && params.iDeadbandA >= 0 ? params.iDeadbandA : 0,
    rLineOhm: Number.isFinite(params.rLineOhm) && params.rLineOhm >= 0 ? params.rLineOhm : 0,
    rdsOnMOhm: Number.isFinite(params.rdsOnMOhm) && params.rdsOnMOhm >= 0 ? params.rdsOnMOhm : 0,
    tDeadNs: Number.isFinite(params.tDeadNs) && params.tDeadNs >= 0 ? params.tDeadNs : 0,
    fSwKhz: Number.isFinite(params.fSwKhz) && params.fSwKhz >= 0 ? params.fSwKhz : 0,
    vSdV: Number.isFinite(params.vSdV) && params.vSdV >= 0 ? params.vSdV : 0,
  };
}

export function createIdleCalibrationReport(
  params: MotorParams,
  rsFitMode: RsFitMode
): CalibrationReport {
  const rsAnchorOhm =
    Number.isFinite(params.rLL25Ohm) && params.rLL25Ohm > 0
      ? calcRsAnchorOhm(params.rLL25Ohm, Number.isFinite(params.tCoilC) ? params.tCoilC : 25)
      : Number.NaN;
  const rsEffOhm =
    params.rsEffOverrideOhm !== null &&
    Number.isFinite(params.rsEffOverrideOhm) &&
    params.rsEffOverrideOhm > 0
      ? params.rsEffOverrideOhm
      : rsAnchorOhm;
  return {
    status: 'ok',
    warnings: [],
    kePrime: params.kePrime,
    n0Rpm: params.n0Rpm,
    p0A: params.p0A,
    p0B: params.p0B,
    betaSat: params.betaSat,
    rsAnchorOhm,
    rsEffOhm,
    rsFitMode,
    evaluatedPoints: [],
    metrics: {
      maeTorqueNm: Number.NaN,
      rmseTorqueNm: Number.NaN,
      mapeTorquePct: Number.NaN,
      maeEtaPct: Number.NaN,
      rmseEtaPct: Number.NaN,
      mapeEtaPct: Number.NaN,
    },
    grid2D: {
      speeds: [],
      torques: [],
      zMeasured: [],
      zPredicted: [],
      minEta: 0,
      maxEta: 1,
    },
    fitNotes: [
      '尚未导入开环/闭环测功数据；请填写左侧电机基准并导入实测 CSV/Excel，或点击右上角“载入 13.5V/30W Demo”。',
    ],
  };
}

export const DEMO_MOTOR_PARAMS: MotorParams = {
  polePairs: 7,
  kePrime: calcKeFromNoLoad(13.5, 1450),
  rLL25Ohm: 0.72,
  tCoilC: 45,
  lLLmH: 0.44,
  n0Rpm: 1450,
  betaSat: 0.0065,
  p0A: 5.2e-4,
  p0B: 4.8e-7,
  rsEffOverrideOhm: null,
  iIdleA: 0.06,
  etaInv: 0.95,
  iDeadbandA: 0.02,
  rLineOhm: 0.04,
  rdsOnMOhm: 12.0,
  tDeadNs: 450,
  fSwKhz: 20,
  vSdV: 0.85,
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function solveTrueIqForTorque(
  tShaftNm: number,
  nRpm: number,
  kePrime: number,
  betaTrue: number,
  p0A: number,
  p0B: number
): number {
  const omegaM = calcOmegaM(nRpm);
  const p0 = calcP0LossW(nRpm, p0A, p0B);
  const tEm = tShaftNm + (omegaM > 1e-6 ? p0 / omegaM : 0);
  let iq = tEm / (1.5 * kePrime);
  for (let k = 0; k < 20; k++) {
    const ksat = calcKsat(iq, betaTrue);
    iq = tEm / Math.max(1e-6, 1.5 * kePrime * ksat);
  }
  return iq;
}

export function buildDemoOpenLoopDataset(): TabularDataset {
  const rand = mulberry32(13530);
  const speeds = [300, 450, 600, 750, 900, 1050, 1200, 1350, 1450];
  const keTrue = DEMO_MOTOR_PARAMS.kePrime;
  const rsTrue = calcRsAnchorOhm(DEMO_MOTOR_PARAMS.rLL25Ohm, DEMO_MOTOR_PARAMS.tCoilC);
  const lines = ['n_rpm,T_Nm,V_bus,I_bus,P_in,P_out,eta'];

  for (const n of speeds) {
    const omegaM = calcOmegaM(n);
    const vTest = (n / 1450) * 13.5;
    const eq = keTrue * omegaM;
    const p0 = calcP0LossW(n, 5.2e-4, 4.8e-7);
    const iq0 = omegaM > 1e-6 ? p0 / (1.5 * eq) : 0;
    const pElec = 1.5 * (eq * iq0 + rsTrue * iq0 * iq0);
    const iBusTrue = DEMO_MOTOR_PARAMS.iIdleA + pElec / (DEMO_MOTOR_PARAMS.etaInv * Math.max(1.5, vTest));
    const noiseI = (rand() - 0.5) * 0.008;
    const iMeas = Math.max(0.03, iBusTrue + noiseI);
    const vMeas = vTest + iMeas * DEMO_MOTOR_PARAMS.rLineOhm;
    const pIn = vMeas * iMeas;
    lines.push(`${n},0,${vMeas.toFixed(3)},${iMeas.toFixed(4)},${pIn.toFixed(4)},0,0`);
  }

  return parseCsvText(lines.join('\n'), 'demo_open_loop_13V5_30W.csv');
}

export function buildDemoClosedLoopDataset(): TabularDataset {
  const rand = mulberry32(202611);
  const keTrue = DEMO_MOTOR_PARAMS.kePrime;
  const rsTrue = calcRsAnchorOhm(DEMO_MOTOR_PARAMS.rLL25Ohm, DEMO_MOTOR_PARAMS.tCoilC);
  const betaTrue = 0.0065;
  const p0A = 5.2e-4;
  const p0B = 4.8e-7;

  const speedGrid = [300, 500, 750, 1000, 1200, 1350];
  const torqueGrid = [0.03, 0.06, 0.1, 0.15, 0.21, 0.27];
  const lines = ['n_rpm,T_Nm,V_bus,I_bus,P_in,P_out,eta'];

  for (const n of speedGrid) {
    const omegaM = calcOmegaM(n);
    for (const tTarget of torqueGrid) {
      if (n >= 1350 && tTarget > 0.16) continue;
      if (n >= 1200 && tTarget > 0.21) continue;

      const iq = solveTrueIqForTorque(tTarget, n, keTrue, betaTrue, p0A, p0B);
      const eq = keTrue * omegaM * calcKsat(iq, betaTrue);
      const pElec = 1.5 * (eq * iq + rsTrue * iq * iq);
      const vBusCap = 13.5 - 0.04 * (pElec / (13.5 * 0.95));
      const iBusTrue = DEMO_MOTOR_PARAMS.iIdleA + pElec / (DEMO_MOTOR_PARAMS.etaInv * vBusCap);
      const vMeasTrue = vBusCap + iBusTrue * DEMO_MOTOR_PARAMS.rLineOhm;

      const tMeas = tTarget * (1 + (rand() - 0.5) * 0.022);
      const iMeas = iBusTrue * (1 + (rand() - 0.5) * 0.018);
      const vMeas = vMeasTrue + (rand() - 0.5) * 0.03;
      const pIn = vMeas * iMeas;
      const pOut = tMeas * omegaM;
      const eta = pOut / pIn;

      lines.push(
        `${n},${tMeas.toFixed(4)},${vMeas.toFixed(3)},${iMeas.toFixed(4)},${pIn.toFixed(4)},${pOut.toFixed(4)},${eta.toFixed(4)}`
      );
    }
  }

  return parseCsvText(lines.join('\n'), 'demo_closed_loop_13V5_30W.csv');
}

export interface RawRuntimeLogEntry {
  timeS: number;
  vMeasV: number;
  iBusA: number;
  nRpm: number;
}

export function buildDemoRuntimeLog(): RawRuntimeLogEntry[] {
  const rand = mulberry32(9901);
  const dt = 0.002;
  const total = 1200;
  const rows: RawRuntimeLogEntry[] = [];
  const keTrue = DEMO_MOTOR_PARAMS.kePrime;
  const rsTrue = calcRsAnchorOhm(DEMO_MOTOR_PARAMS.rLL25Ohm, DEMO_MOTOR_PARAMS.tCoilC);
  const betaTrue = DEMO_MOTOR_PARAMS.betaSat;

  for (let i = 0; i < total; i++) {
    const t = i * dt;
    let nRpm = 0;
    let iqCmd = 0;
    let forceZeroDrift = false;

    if (t < 0.35) {
      nRpm = 1000;
      forceZeroDrift = true;
    } else if (t < 0.9) {
      nRpm = 1000;
      iqCmd = 1.44;
    } else if (t < 1.35) {
      nRpm = 950;
      iqCmd = 3.55;
    } else if (t < 1.75) {
      nRpm = 1380;
      iqCmd = 2.05;
    } else if (t < 2.1) {
      nRpm = 1100;
      iqCmd = -1.1;
    } else {
      nRpm = 18;
      iqCmd = 2.4;
    }

    let iBus: number;
    let vMeas: number;

    if (forceZeroDrift) {
      iBus = 0.052 + (rand() - 0.5) * 0.018;
      vMeas = 13.52 + (rand() - 0.5) * 0.02;
    } else {
      const omegaM = calcOmegaM(nRpm);
      const eq = keTrue * omegaM * calcKsat(iqCmd, betaTrue);
      const pElec = 1.5 * (eq * iqCmd + rsTrue * iqCmd * iqCmd);
      const pDc = pElec >= 0 ? pElec / DEMO_MOTOR_PARAMS.etaInv : pElec * DEMO_MOTOR_PARAMS.etaInv;
      const vCap = 13.5;
      const iBusTrue = DEMO_MOTOR_PARAMS.iIdleA + pDc / vCap;
      const ripple = 0.08 * Math.sin(2 * Math.PI * 140 * t);
      iBus = iBusTrue + ripple + (rand() - 0.5) * 0.06;
      vMeas = vCap + iBus * DEMO_MOTOR_PARAMS.rLineOhm + (rand() - 0.5) * 0.04;
    }

    rows.push({
      timeS: Number(t.toFixed(4)),
      vMeasV: Number(vMeas.toFixed(4)),
      iBusA: Number(iBus.toFixed(4)),
      nRpm: Number(nRpm.toFixed(1)),
    });
  }

  return rows;
}
