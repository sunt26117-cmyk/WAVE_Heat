/**
 * FOC DynoLab - Y (Star) & Delta (Δ) LTspice Behavioral PMSM/BLDC Motor Subcircuit Exporter
 *
 * Generates ready-to-run LTspice `.lib`, matching `.asy` symbol (reusing the shared
 * `generateLtspiceAsySymbol` generator from `focThermal/tempPowerSpiceExporter`), and
 * copyable `.param` operating-point blocks directly from calibrated Dyno parameters.
 *
 * Physics & Terminal Equivalence:
 * - Y (Star):   R_ph = R_LL/2 = Rs_eff,   L_ph = L_LL/2,   E_ph = Ke' * K_sat * omega_m
 * - Δ (Delta):  R_d  = 1.5*R_LL = 3*Rs,   L_d  = 1.5*L_LL, E_d  = sqrt(3) * Ke' * K_sat * omega_m (phase +30°)
 *   Both topologies exhibit identical external terminal impedance (R_LL, L_LL),
 *   copper loss (1.5 * Rs * I_line^2), and shaft torque (1.5 * Ke' * K_sat * Iq),
 *   while Δ accurately models internal phase-branch currents I_ab, I_bc, I_ca = I_line / sqrt(3).
 */

import { generateLtspiceAsySymbol } from '../focThermal/tempPowerSpiceExporter';
import { MotorParams, calcLqH, calcRsAnchorOhm } from './motorPhysics';

export type MotorWindingTopology = 'Y' | 'Delta';

export interface MotorOperatingPointContext {
  vBusV?: number;
  iBusA?: number;
  nRpm?: number;
  iqA?: number;
  tEstNm?: number;
  mCmd?: number;
  phiCmdDeg?: number;
}

export interface LtspiceMotorExportOptions {
  topology: MotorWindingTopology;
  subcktName?: string;
  inertiaKgM2?: number;
  operatingPoint?: MotorOperatingPointContext;
  /** Optional calibration provenance label */
  provenanceNote?: string;
}

export interface LtspiceMotorNetlistValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
  subcktName: string;
  pins: string[];
  asyPinCountMatches: boolean;
  hasNoNanOrInf: boolean;
  hasBalancedSubckt: boolean;
}

export interface LtspiceMotorExportBundle {
  topology: MotorWindingTopology;
  subcktName: string;
  pins: string[];
  libFileName: string;
  asyFileName: string;
  libContent: string;
  asyContent: string;
  paramSnippet: string;
  validation: LtspiceMotorNetlistValidation;
  summary: {
    polePairs: number;
    kePrime: number;
    rsYOhm: number;
    lsYH: number;
    rBranchOhm: number;
    lBranchH: number;
    eBranchConstVsRad: number;
    betaSat: number;
    p0A: number;
    p0B: number;
    inertiaKgM2: number;
    usedFallbackInductance: boolean;
    usedDefaultInertia: boolean;
  };
}

const SQRT3 = Math.sqrt(3);
const DEFAULT_FALLBACK_LS_Y_H = 50e-6; // 50 uH safe fallback when L_LL is unmeasured
const DEFAULT_INERTIA_KG_M2 = 5e-5; // 5e-5 kg·m² typical small BLDC rotor inertia

function fmtVal(v: number, digits = 6): string {
  if (!Number.isFinite(v)) return '0';
  if (Math.abs(v) < 1e-18) return '0';
  if (Math.abs(v) >= 1e-3 && Math.abs(v) < 1e4) {
    return Number(v.toPrecision(digits)).toString();
  }
  return v.toExponential(digits - 1);
}

function sanitizeSubcktName(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, '_').replace(/^_+/, '');
  return cleaned.length > 0 && /^[A-Za-z]/.test(cleaned) ? cleaned : `PMSM_${cleaned || 'MODEL'}`;
}

export function validateLtspiceMotorBundle(
  libContent: string,
  asyContent: string,
  expectedPins: string[]
): LtspiceMotorNetlistValidation {
  const errors: string[] = [];
  const warnings: string[] = [];

  const hasNoNanOrInf = !/\b(?:NaN|Infinity|-Infinity)\b/i.test(libContent);
  if (!hasNoNanOrInf) {
    errors.push('网表包含 NaN 或 Infinity，无法在 LTspice 中运行。');
  }

  const subcktMatches = [...libContent.matchAll(/^\s*\.SUBCKT\s+(\S+)\s+([^\r\n]+)/gim)];
  const endsMatches = [...libContent.matchAll(/^\s*\.ENDS\b/gim)];
  const hasBalancedSubckt = subcktMatches.length === 1 && endsMatches.length === 1;
  if (!hasBalancedSubckt) {
    errors.push(`.SUBCKT (${subcktMatches.length}) 与 .ENDS (${endsMatches.length}) 未成对匹配。`);
  }

  const subcktName = subcktMatches[0]?.[1] || '';
  const rawPinLine = (subcktMatches[0]?.[2] || '').replace(/\bPARAMS:.*$/i, '').trim();
  const pins = rawPinLine ? rawPinLine.split(/\s+/).filter(Boolean) : [];

  if (pins.length !== expectedPins.length || pins.some((p, i) => p !== expectedPins[i])) {
    errors.push(`.SUBCKT 引脚 (${pins.join(' ')}) 与预期 (${expectedPins.join(' ')}) 不一致。`);
  }

  let asyPinCountMatches = true;
  const asyNames: string[] = [];
  const asyOrders: number[] = [];
  for (const line of asyContent.split(/\r?\n/)) {
    const mName = /^\s*PINATTR\s+PinName\s+(\S+)/i.exec(line);
    if (mName) asyNames.push(mName[1]);
    const mOrder = /^\s*PINATTR\s+SpiceOrder\s+(\d+)/i.exec(line);
    if (mOrder) asyOrders.push(Number.parseInt(mOrder[1], 10));
  }
  if (asyNames.length !== pins.length || asyOrders.length !== pins.length) {
    asyPinCountMatches = false;
    errors.push(`.asy 引脚数 (${asyNames.length}) 与 .SUBCKT 引脚数 (${pins.length}) 不一致。`);
  } else {
    for (let i = 0; i < asyNames.length; i++) {
      const idx = asyOrders[i] - 1;
      if (idx < 0 || idx >= pins.length || pins[idx] !== asyNames[i]) {
        asyPinCountMatches = false;
        errors.push(`.asy 引脚 ${asyNames[i]} (SpiceOrder=${asyOrders[i]}) 与 .SUBCKT 引脚顺序不匹配。`);
        break;
      }
    }
  }
  if (!/SYMATTR\s+ModelFile\s+\S+/i.test(asyContent)) {
    asyPinCountMatches = false;
    errors.push('.asy 缺少 SYMATTR ModelFile 绑定。');
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    subcktName,
    pins,
    asyPinCountMatches,
    hasNoNanOrInf,
    hasBalancedSubckt,
  };
}

/**
 * Generates an LTspice Y-connected or Delta-connected behavioral PMSM/BLDC motor model
 * (.lib + .asy + copyable .param block) from calibrated FOC Dyno parameters.
 */
export function generateLtspiceMotorModel(
  params: MotorParams,
  options: LtspiceMotorExportOptions
): LtspiceMotorExportBundle {
  const topology: MotorWindingTopology = options.topology === 'Delta' ? 'Delta' : 'Y';
  const polePairs =
    Number.isFinite(params.polePairs) && params.polePairs >= 1 ? Math.round(params.polePairs) : 4;
  const tCoilC = Number.isFinite(params.tCoilC) ? params.tCoilC : 25;
  const rLL25Ohm = Number.isFinite(params.rLL25Ohm) && params.rLL25Ohm > 0 ? params.rLL25Ohm : 0.2;
  const rsAnchor = calcRsAnchorOhm(rLL25Ohm, tCoilC);
  const rsYOhm =
    params.rsEffOverrideOhm !== null &&
    Number.isFinite(params.rsEffOverrideOhm) &&
    params.rsEffOverrideOhm > 0
      ? params.rsEffOverrideOhm
      : rsAnchor;

  const kePrime =
    Number.isFinite(params.kePrime) && params.kePrime > 0 ? params.kePrime : 0.05;
  const rawLsYH = Number.isFinite(params.lLLmH) && params.lLLmH > 0 ? calcLqH(params.lLLmH) : 0;
  const usedFallbackInductance = rawLsYH <= 0;
  const lsYH = usedFallbackInductance ? DEFAULT_FALLBACK_LS_Y_H : rawLsYH;

  const betaSat = Number.isFinite(params.betaSat) && params.betaSat >= 0 ? params.betaSat : 0;
  const p0A = Number.isFinite(params.p0A) && params.p0A >= 0 ? params.p0A : 0;
  const p0B = Number.isFinite(params.p0B) && params.p0B >= 0 ? params.p0B : 0;

  const usedDefaultInertia = !(options.inertiaKgM2 !== undefined && Number.isFinite(options.inertiaKgM2) && options.inertiaKgM2 > 0);
  const inertiaKgM2 = usedDefaultInertia ? DEFAULT_INERTIA_KG_M2 : options.inertiaKgM2!;

  // Exact Y <-> Delta terminal-equivalent branch conversion:
  // Y:     R_branch = Rs_Y = R_LL/2,      L_branch = Ls_Y = L_LL/2,      E_const = Ke'
  // Delta: R_branch = 3*Rs_Y = 1.5*R_LL,  L_branch = 3*Ls_Y = 1.5*L_LL,  E_const = sqrt(3)*Ke'
  const rBranchOhm = topology === 'Delta' ? 3 * rsYOhm : rsYOhm;
  const lBranchH = topology === 'Delta' ? 3 * lsYH : lsYH;
  const eBranchConstVsRad = topology === 'Delta' ? SQRT3 * kePrime : kePrime;

  const defaultSubckt = topology === 'Delta' ? 'PMSM_FOC_DELTA' : 'PMSM_FOC_Y';
  const subcktName = sanitizeSubcktName(options.subcktName || defaultSubckt);
  const pins = ['A', 'B', 'C', 'MECH_W', 'MECH_TH', 'T_LOAD'];
  const libFileName = `${subcktName}.lib`;
  const asyFileName = `${subcktName}.asy`;

  const op = options.operatingPoint;
  const wInitRadS =
    op?.nRpm !== undefined && Number.isFinite(op.nRpm) ? (op.nRpm * 2 * Math.PI) / 60 : 0;
  const tLoadInitNm =
    op?.tEstNm !== undefined && Number.isFinite(op.tEstNm) ? op.tEstNm : 0;

  // Convert P0(n) = a*|n| + b*n^2 [W] to drag torque T_loss(w) [N·m]:
  // n = (30/pi) * |w| => P0 = c1*|w| + c2*w^2 => T_loss = sgn(w)*(c1 + c2*|w|)
  const rpmPerRadS = 30 / Math.PI;
  const tLossC1Nm = p0A * rpmPerRadS;
  const tLossC2NmSPerRad = p0B * rpmPerRadS * rpmPerRadS;

  const headerLines = [
    `* ==============================================================================`,
    `* FOC DynoLab - Behavioral 3-Phase PMSM/BLDC Motor Model (${topology === 'Delta' ? 'Delta / 三角形接法' : 'Y / 星形接法'})`,
    `* Subcircuit : ${subcktName}  |  Pins: ${pins.join(' ')}`,
    `* Provenance : ${options.provenanceNote || 'Calibrated from FOC DynoLab steady-state bench data'}`,
    `* ------------------------------------------------------------------------------`,
    `* Calibrated / Locked Parameters:`,
    `*   Pole Pairs p       = ${polePairs} (User nameplate - verify)`,
    `*   R_LL @ 25C         = ${fmtVal(rLL25Ohm, 5)} Ohm | T_coil = ${fmtVal(tCoilC, 4)} C => Rs_Y = ${fmtVal(rsYOhm, 5)} Ohm`,
    `*   Ke' (Y phase peak) = ${fmtVal(kePrime, 5)} Vp/(rad/s_mech)`,
    `*   Sat coeff beta     = ${fmtVal(betaSat, 5)} 1/A^2  (K_sat = 1 / (1 + beta * Iq^2))`,
    `*   Speed loss P0(n)   = ${fmtVal(p0A, 5)}*|n| + ${fmtVal(p0B, 5)}*n^2 [W]`,
    `* Uncalibrated / User-Verified Parameters (adjust in .SUBCKT PARAMS if measured):`,
    `*   L_LL               = ${usedFallbackInductance ? `${fmtVal(lsYH * 2e3, 4)} mH (FALLBACK - measure with LCR!)` : `${fmtVal(params.lLLmH, 4)} mH (User input)`}`,
    `*   Rotor Inertia J    = ${fmtVal(inertiaKgM2, 4)} kg*m^2 (${usedDefaultInertia ? 'DEFAULT - adjust for transient dynamics' : 'User input'})`,
    `* Topology Conversion (${topology}):`,
    topology === 'Delta'
      ? `*   Delta Branch R_d = 1.5*R_LL = 3*Rs_Y = ${fmtVal(rBranchOhm, 5)} Ohm`
      : `*   Star Phase   R_s = 0.5*R_LL = Rs_Y   = ${fmtVal(rBranchOhm, 5)} Ohm`,
    topology === 'Delta'
      ? `*   Delta Branch L_d = 1.5*L_LL = 3*Ls_Y = ${fmtVal(lBranchH, 5)} H`
      : `*   Star Phase   L_s = 0.5*L_LL = Ls_Y   = ${fmtVal(lBranchH, 5)} H`,
    topology === 'Delta'
      ? `*   Delta Branch E_d = sqrt(3)*Ke'       = ${fmtVal(eBranchConstVsRad, 5)} Vp/(rad/s_mech) (+30 deg lead)`
      : `*   Star Phase   E_s = Ke'               = ${fmtVal(eBranchConstVsRad, 5)} Vp/(rad/s_mech)`,
    `* Port Conventions:`,
    `*   A, B, C  : 3-phase inverter output terminals`,
    `*   MECH_W   : Shaft mechanical angular speed omega_m [1V = 1 rad/s; RPM = V(MECH_W)*9.5493]`,
    `*   MECH_TH  : Shaft mechanical angle theta_m [1V = 1 rad; electrical angle = PP*V(MECH_TH)]`,
    `*   T_LOAD   : External load torque input [1V = 1 N*m; tie to GND for no-load or V-source]`,
    `* ==============================================================================`,
  ];

  const paramLine =
    `.SUBCKT ${subcktName} A B C MECH_W MECH_TH T_LOAD ` +
    `PARAMS: PP=${polePairs} KE=${fmtVal(kePrime, 6)} R_BR=${fmtVal(rBranchOhm, 6)} ` +
    `L_BR=${fmtVal(lBranchH, 6)} BETA=${fmtVal(betaSat, 6)} ` +
    `TL_C1=${fmtVal(tLossC1Nm, 6)} TL_C2=${fmtVal(tLossC2NmSPerRad, 6)} ` +
    `J_ROT=${fmtVal(inertiaKgM2, 6)} W_INIT=${fmtVal(wInitRadS, 5)}`;

  const bodyLines: string[] = [];
  if (topology === 'Y') {
    bodyLines.push(
      `* --- Y (Star) 3-Phase Winding Network ---`,
      `V_SA A A1 0`,
      `V_SB B B1 0`,
      `V_SC C C1 0`,
      `R_A A1 A2 {R_BR}`,
      `L_A A2 A3 {L_BR} Rser=0`,
      `B_EA A3 N_STAR V={KE}*V(K_SAT)*V(MECH_W)*sin({PP}*V(MECH_TH))`,
      `R_B B1 B2 {R_BR}`,
      `L_B B2 B3 {L_BR} Rser=0`,
      `B_EB B3 N_STAR V={KE}*V(K_SAT)*V(MECH_W)*sin({PP}*V(MECH_TH)-2.0943951024)`,
      `R_C C1 C2 {R_BR}`,
      `L_C C2 C3 {L_BR} Rser=0`,
      `B_EC C3 N_STAR V={KE}*V(K_SAT)*V(MECH_W)*sin({PP}*V(MECH_TH)+2.0943951024)`,
      `R_STAR_BLEED N_STAR 0 100Meg`,
      ``,
      `* --- Saturation Factor K_sat(Iq) via Instantaneous Line Current Magnitude ---`,
      `B_IQ2 IQ2_NODE 0 V=max(0, (2/3)*(I(V_SA)**2 + I(V_SB)**2 + I(V_SC)**2))`,
      `B_KSAT K_SAT 0 V=1/(1 + {BETA}*V(IQ2_NODE))`,
      `R_IQ2 IQ2_NODE 0 1Meg`,
      `R_KSAT K_SAT 0 1Meg`,
      ``,
      `* --- Exact Analytical Electromagnetic Torque (Zero-Speed Singularity Free) ---`,
      `B_TEM TEM_NODE 0 V={KE}*V(K_SAT)*(I(V_SA)*sin({PP}*V(MECH_TH)) + I(V_SB)*sin({PP}*V(MECH_TH)-2.0943951024) + I(V_SC)*sin({PP}*V(MECH_TH)+2.0943951024))`,
      `R_TEM TEM_NODE 0 1Meg`
    );
  } else {
    // Delta branches: A->B (+pi/6), B->C (-pi/2), C->A (+5*pi/6)
    // Line currents: I_A = I_AB - I_CA, I_B = I_BC - I_AB, I_C = I_CA - I_BC
    bodyLines.push(
      `* --- Delta (Δ) 3-Phase Winding Network (A-B, B-C, C-A Branches) ---`,
      `V_SAB A AB1 0`,
      `R_AB AB1 AB2 {R_BR}`,
      `L_AB AB2 AB3 {L_BR} Rser=0`,
      `B_EAB AB3 B V={1.7320508076*KE}*V(K_SAT)*V(MECH_W)*sin({PP}*V(MECH_TH)+0.5235987756)`,
      ``,
      `V_SBC B BC1 0`,
      `R_BC BC1 BC2 {R_BR}`,
      `L_BC BC2 BC3 {L_BR} Rser=0`,
      `B_EBC BC3 C V={1.7320508076*KE}*V(K_SAT)*V(MECH_W)*sin({PP}*V(MECH_TH)-1.5707963268)`,
      ``,
      `V_SCA C CA1 0`,
      `R_CA CA1 CA2 {R_BR}`,
      `L_CA CA2 CA3 {L_BR} Rser=0`,
      `B_ECA CA3 A V={1.7320508076*KE}*V(K_SAT)*V(MECH_W)*sin({PP}*V(MECH_TH)+2.6179938780)`,
      `R_DELTA_BLEED A 0 100Meg`,
      ``,
      `* --- Saturation Factor K_sat(Iq) via Equivalent Line Currents ---`,
      `B_IQ2 IQ2_NODE 0 V=max(0, (2/3)*((I(V_SAB)-I(V_SCA))**2 + (I(V_SBC)-I(V_SAB))**2 + (I(V_SCA)-I(V_SBC))**2))`,
      `B_KSAT K_SAT 0 V=1/(1 + {BETA}*V(IQ2_NODE))`,
      `R_IQ2 IQ2_NODE 0 1Meg`,
      `R_KSAT K_SAT 0 1Meg`,
      ``,
      `* --- Exact Analytical Electromagnetic Torque (Power-Conserving Delta Form) ---`,
      `B_TEM TEM_NODE 0 V={1.7320508076*KE}*V(K_SAT)*(I(V_SAB)*sin({PP}*V(MECH_TH)+0.5235987756) + I(V_SBC)*sin({PP}*V(MECH_TH)-1.5707963268) + I(V_SCA)*sin({PP}*V(MECH_TH)+2.6179938780))`,
      `R_TEM TEM_NODE 0 1Meg`
    );
  }

  const mechLines = [
    ``,
    `* --- Mechanical Rotor Dynamics (J*dw/dt = T_em - T_loss(w) - T_load) ---`,
    `B_TLOSS TLOSS_NODE 0 V=tanh(V(MECH_W)/0.5)*({TL_C1} + {TL_C2}*abs(V(MECH_W)))`,
    `R_TLOSS TLOSS_NODE 0 1Meg`,
    `B_ACCEL 0 MECH_W I=V(TEM_NODE) - V(TLOSS_NODE) - V(T_LOAD)`,
    `C_J MECH_W 0 {J_ROT} IC={W_INIT}`,
    `R_W_BLEED MECH_W 0 1G`,
    `B_THETA 0 MECH_TH I=V(MECH_W)`,
    `C_TH MECH_TH 0 1 IC=0`,
    `R_TH_BLEED MECH_TH 0 1G`,
    `R_TLOAD_IN T_LOAD 0 1Meg`,
    `.ENDS ${subcktName}`,
  ];

  const libContent = [...headerLines, paramLine, ...bodyLines, ...mechLines].join('\n') + '\n';

  // Reuse shared LTspice `.asy` generator from `focThermal/tempPowerSpiceExporter`
  const asyContent = generateLtspiceAsySymbol({
    subcktName,
    libFileName,
    pins,
    description: `FOC DynoLab ${topology === 'Delta' ? 'Delta-Connected' : 'Y-Connected'} PMSM Motor (${polePairs}pp, Rs_Y=${fmtVal(rsYOhm, 4)}ohm)`,
  });

  const validation = validateLtspiceMotorBundle(libContent, asyContent, pins);
  if (usedFallbackInductance) {
    validation.warnings.push(
      `线电感 L_LL 未填写（当前按回退值 L_s=${(lsYH * 1e6).toFixed(0)} µH 生成），请用 LCR 实测后替换 L_BR。`
    );
  }
  if (usedDefaultInertia) {
    validation.warnings.push(
      `转子转动惯量 J 未单独辨识（当前按默认 ${inertiaKgM2.toExponential(1)} kg·m² 生成），稳态电流/损耗不受影响，做加减速瞬态时请按实机惯量微调 J_ROT。`
    );
  }

  const paramSnippetLines = [
    `* FOC DynoLab ${topology === 'Delta' ? 'Delta (Δ)' : 'Y (Star)'} Motor Operating Point & Spice Directive`,
    `.inc ${libFileName}`,
    `* Instantiate in schematic (A B C = 3-phase bridge outputs, T_LOAD = load torque voltage source):`,
    `X_MOTOR A B C MECH_W MECH_TH T_LOAD ${subcktName} PP=${polePairs} KE=${fmtVal(kePrime, 5)} R_BR=${fmtVal(rBranchOhm, 5)} L_BR=${fmtVal(lBranchH, 5)} BETA=${fmtVal(betaSat, 5)} J_ROT=${fmtVal(inertiaKgM2, 4)} W_INIT=${fmtVal(wInitRadS, 4)}`,
    `V_TLOAD T_LOAD 0 ${fmtVal(tLoadInitNm, 5)}`,
  ];
  if (op?.vBusV !== undefined && Number.isFinite(op.vBusV)) {
    paramSnippetLines.push(
      `.param V_BUS=${fmtVal(op.vBusV, 4)} N_RPM=${fmtVal(op.nRpm ?? 0, 5)} IQ_PK=${fmtVal(op.iqA ?? 0, 4)} T_LOAD_NM=${fmtVal(tLoadInitNm, 5)}` +
        (op.mCmd !== undefined && Number.isFinite(op.mCmd) ? ` M_CMD=${fmtVal(op.mCmd, 4)}` : '') +
        (Number.isFinite(params.fSwKhz) && params.fSwKhz > 0 ? ` F_SW=${fmtVal(params.fSwKhz * 1e3, 5)}` : '') +
        (Number.isFinite(params.tDeadNs) && params.tDeadNs > 0 ? ` T_DEAD=${fmtVal(params.tDeadNs * 1e-9, 4)}` : '')
    );
  }

  return {
    topology,
    subcktName,
    pins,
    libFileName,
    asyFileName,
    libContent,
    asyContent,
    paramSnippet: paramSnippetLines.join('\n'),
    validation,
    summary: {
      polePairs,
      kePrime,
      rsYOhm,
      lsYH,
      rBranchOhm,
      lBranchH,
      eBranchConstVsRad,
      betaSat,
      p0A,
      p0B,
      inertiaKgM2,
      usedFallbackInductance,
      usedDefaultInertia,
    },
  };
}
