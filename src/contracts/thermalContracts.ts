/**
 * Shared Versioned Contracts for WAVE Electro-Thermal & Multi-Heat-Source Simulation
 *
 * Pure TypeScript data structures (zero DOM / React / localStorage dependencies).
 * Internal physical units are strictly SI:
 *   s, Hz, V, A, Ohm, W, J, degC (K for delta-T), K/W, J/K.
 */

export const THERMAL_CONTRACTS_SCHEMA_VERSION = '1.1.0' as const;

export type ThermalTopologyId = 'full_bridge_4' | 'foc_6' | 'matrix';

export type FullBridgeSourceId = 'Q1' | 'Q2' | 'Q3' | 'Q4';
export type Foc6SourceId = 'AH' | 'AL' | 'BH' | 'BL' | 'CH' | 'CL';
export type ThermalSourceId = FullBridgeSourceId | Foc6SourceId | `Q${number}`;

export const TOPOLOGY_SOURCE_IDS: Record<ThermalTopologyId, readonly ThermalSourceId[]> = {
  matrix: [],
  full_bridge_4: ['Q1', 'Q2', 'Q3', 'Q4'],
  foc_6: ['AH', 'AL', 'BH', 'BL', 'CH', 'CL'],
};

export const TOPOLOGY_SOURCE_LABELS: Record<ThermalSourceId, { short: string; role: string; defaultPad: string }> = {
  Q1: { short: 'Q1', role: 'A 桥高边 HS', defaultPad: 'PAD1' },
  Q2: { short: 'Q2', role: 'A 桥低边 LS', defaultPad: 'PAD2' },
  Q3: { short: 'Q3', role: 'B 桥高边 HS', defaultPad: 'PAD3' },
  Q4: { short: 'Q4', role: 'B 桥低边 LS', defaultPad: 'PAD4' },
  AH: { short: 'AH', role: 'A 相高边 HS', defaultPad: 'PAD_AH' },
  AL: { short: 'AL', role: 'A 相低边 LS', defaultPad: 'PAD_AL' },
  BH: { short: 'BH', role: 'B 相高边 HS', defaultPad: 'PAD_BH' },
  BL: { short: 'BL', role: 'B 相低边 LS', defaultPad: 'PAD_BL' },
  CH: { short: 'CH', role: 'C 相高边 HS', defaultPad: 'PAD_CH' },
  CL: { short: 'CL', role: 'C 相低边 LS', defaultPad: 'PAD_CL' },
};

export interface ContractEnvelope {
  id: string;
  schemaVersion: string;
  revision: number;
  createdAtIso: string;
  source: string;
  parentIds?: string[];
  notes?: string;
}

/** Single temperature sample of a MOSFET power-vs-temperature model P(T). */
export interface PowerTempPoint {
  tempC: number;
  pTotalW: number;
  /** Optional loss breakdown when available (undefined for direct power-wave extraction). */
  pCondW?: number;
  pTurnOnW?: number;
  pTurnOffW?: number;
  pFreewheelW?: number;
  pUnclassifiedW?: number;
}

export type PowerTempModelSourceKind =
  | 'loss_breakdown'
  | 'power_wave_direct'
  | 'mos_selector_wcca'
  | 'manual_table'
  | 'manual_constant';

export interface PowerTempModel extends ContractEnvelope {
  name: string;
  sourceKind: PowerTempModelSourceKind;
  /** Whether individual conduction/switching breakdown terms are present (false for direct P(t) wave mode). */
  hasBreakdown: boolean;
  /** Temperature variable that this P(T) model is parameterized against. */
  tempDomain: 'junction' | 'pad';
  /** Sorted ascending by tempC. Must have >= 1 finite sample. */
  points: PowerTempPoint[];
  /**
   * Optional relative temperature coefficient alpha (1/degC) used ONLY when points.length === 1.
   * For multi-point curves (points.length >= 2), piecewise-linear interpolation / boundary slope is used.
   */
  singlePointAlphaPerC?: number;
  /** Optional operating condition summary for auditability. */
  conditionLabel?: string;
  /** Machine-readable comparison key. Never render the complete WCCA input as a label. */
  conditionKey?: string;
  packageName?: string;
  devicePartNumber?: string;
}

/** Single RC stage for thermal ladder models (R in K/W, C in J/K). */
export interface RcStageSpec {
  r: number; // K/W
  c: number; // J/K
  label?: string;
}

export type PackageRcForm = 'cauer' | 'foster';

/**
 * 4-stage (or 1..8 stage) Junction-to-Pad package thermal RC model.
 * Power is ALWAYS injected once at the Junction node (J) and exits at the Pad node (PAD).
 * Foster inputs are converted to physical Cauer stages before coupling into the PCB pad network.
 */
export interface PackageRcModel extends ContractEnvelope {
  name: string;
  form: PackageRcForm;
  /** 1..8 stages (UI defaults to 4 stages). */
  stages: RcStageSpec[];
  /** Optional datasheet steady Rth,jc sum (K/W) for quick display. */
  totalRthKPerW: number;
  packageName?: string;
  devicePartNumber?: string;
}

/** Source-level RC entry extracted from Tab 1 deconvolution (self or mutual). */
export interface ExtractedRcSlotPayload extends ContractEnvelope {
  label: string;
  thermalPathMode: 'junction_ambient' | 'pad_ambient';
  totalRthKPerW: number;
  cauerStages: RcStageSpec[];
  fosterStages: RcStageSpec[];
  tAmbC: number;
}

/** Mode A: Complete steady-state thermal resistance matrix R_theta (K/W). */
export interface SteadyMatrixThermalModel extends ContractEnvelope {
  kind: 'steady_matrix';
  name: string;
  topology: ThermalTopologyId;
  /** Ordered heat source IDs matching columns j of matrixKPerW. */
  sourceIds: ThermalSourceId[];
  /** Ordered measurement pad labels matching rows i of matrixKPerW (aligned 1:1 with sourceIds). */
  padLabels: string[];
  /** Reference plane of the imported matrix (typically 'pad' for PCB measurements). */
  referencePlane: 'pad' | 'junction';
  /** N x N matrix where matrixKPerW[i][j] = dT_i / P_j [K/W]. */
  matrixKPerW: number[][];
  pcbMeta?: PcbThermalMetadata;
}

/** Mode B: Transient step-response matrix Z_theta,ij(t) (K/W). */
export interface StepResponseThermalModel extends ContractEnvelope {
  paths?: import("../modules/thermalSimulation/core/pathMatrix").Paths;
  /** Set only when the last sample is independently verified to be a steady plateau. */
  plateauVerified?: boolean;
  kind: 'step_response';
  name: string;
  topology: ThermalTopologyId;
  sourceIds: ThermalSourceId[];
  padLabels: string[];
  referencePlane: 'pad' | 'junction';
  /** Monotonically increasing time grid in seconds (starts at >= 0). */
  timeSec: number[];
  /** N x N x T array: zCurvesKPerW[i][j][k] = Z_ij(timeSec[k]) [K/W]. */
  zCurvesKPerW: number[][][];
  /** Optional analytical exponential parameters if imported/synthetic (used for exact validation). */
  pcbMeta?: PcbThermalMetadata;
}

/**
 * Mode C: Physical coupled RC thermal network for N pads + ambient.
 * Each pad i has a 1..M stage Cauer ladder to ambient (self thermal impedance Z_ii),
 * plus optional lateral pad-to-pad coupling resistances R_couple(i, j) [K/W] (symmetric undirected branches).
 * Also supports arbitrary extra internal nodes/branches for advanced RC netlist imports.
 */
export interface CoupledPadRcBranch {
  from: ThermalSourceId;
  to: ThermalSourceId;
  /** Optional T network: half the resistance on either side of a thermal mass. */
  midpointCapacity?: number;
  rKPerW: number;
}

export interface CoupledRcThermalModel extends ContractEnvelope {
  kind: 'rc_network';
  name: string;
  topology: ThermalTopologyId;
  sourceIds: ThermalSourceId[];
  padLabels: string[];
  referencePlane: 'pad' | 'junction';
  /** Per-source self RC Cauer ladder from pad node i to ambient (at least 1 stage with R > 0). */
  padToAmbientLadders: Record<string, RcStageSpec[]>;
  /** Lateral thermal coupling branches between distinct pad nodes (R > 0 K/W). */
  couplingBranches: CoupledPadRcBranch[];
  pcbMeta?: PcbThermalMetadata;
}

export type MultiSourceThermalModel =
  | SteadyMatrixThermalModel
  | StepResponseThermalModel
  | CoupledRcThermalModel;

export interface PcbThermalMetadata {
  boardCode?: string;
  copperOz?: string;
  mounting?: string;
  airflow?: string;
  measuredRangeNote?: string;
}

/** Power binding for a single MOSFET heat source inside a simulation job. */
export interface SourcePowerBinding {
  sourceId: ThermalSourceId;
  /** 'fixed' uses stage watts directly; 'temp_model' evaluates powerModel(T) * stage.scaleBySource[id]. */
  mode: 'fixed' | 'temp_model';
  powerModel?: PowerTempModel | null;
  /** Optional maximum allowed junction/pad temperature limit (degC) for margin & over-limit duration. */
  tempLimitC?: number;
}

/** Single piecewise-constant stage in a thermal mission profile. */
export interface ThermalPowerStage {
  id: string;
  label: string;
  durationSec: number;
  /**
   * Per-source fixed power in Watts (used when source binding mode === 'fixed').
   * Keyed strictly by ThermalSourceId (independent of column display order).
   */
  fixedPowerW: Partial<Record<ThermalSourceId, number>>;
  /**
   * Per-source multiplier (e.g., 1 = heating, 0 = cooling, 1.5 = overload)
   * applied to powerModel(T) when source binding mode === 'temp_model'.
   * Defaults to 1 if omitted.
   */
  modelScale?: Partial<Record<ThermalSourceId, number>>;
}

export interface ThermalSolverOptions {
  /** Simulation mode: 'transient' or 'steady'. */
  mode: 'transient' | 'steady';
  /** Ambient temperature Tamb [degC]. */
  tAmbC: number;
  /** Number of repetitions of the stage sequence (integer >= 1). */
  cycles: number;
  /** Maximum internal integration time step [s] for RC / feedback stepping (auto-chosen if omitted). */
  dtMaxSec?: number;
  /** Auto uses TherMOS modes for positive C and backward Euler for algebraic nodes. */
  rcMethod?: 'auto' | 'backward_euler';
  /** Enable iterative electro-thermal feedback for sources bound to a PowerTempModel. */
  enableElectroThermalFeedback: boolean;
  /** Max fixed-point iterations per time step for electro-thermal convergence (default 24). */
  maxFeedbackIter?: number;
  /** Convergence tolerance in degC for electro-thermal iteration (default 1e-3). */
  feedbackTolC?: number;
  /** Hard runaway temperature cutoff [degC] (default 350). */
  runawayCutoffC?: number;
}

export interface ThermalJob {
  jobId: string;
  model: MultiSourceThermalModel;
  /** Optional per-source 4-stage (or k-stage) Junction-to-Pad RC package models. */
  packageModels?: Partial<Record<ThermalSourceId, PackageRcModel | null>>;
  /** Per-source power bindings (fixed watts or temperature-dependent P(T) model). */
  sourceBindings: Record<string, SourcePowerBinding>;
  /** Piecewise stage sequence (for steady mode, the first active stage is evaluated). */
  stages: ThermalPowerStage[];
  options: ThermalSolverOptions;
}

export interface ThermalValidationIssue {
  severity: 'error' | 'warning';
  field: string;
  message: string;
}

export interface ThermalValidationResult {
  valid: boolean;
  supportsSteady: boolean;
  supportsTransient: boolean;
  supportsElectroThermal: boolean;
  issues: ThermalValidationIssue[];
}

export interface ThermalSourceSummary {
  sourceId: ThermalSourceId;
  padLabel: string;
  hasJunctionModel: boolean;
  packageModelName?: string;
  powerSourceLabel: string;
  tPadStartC: number;
  tPadEndC: number;
  tPadPeakC: number;
  tPadPeakTimeSec: number;
  dTPadPeakK: number;
  /** Null when model is pad-only and no junction-to-pad package RC model is attached. */
  tJStartC: number | null;
  tJEndC: number | null;
  tJPeakC: number | null;
  tJPeakTimeSec: number | null;
  pStartW: number;
  pPeakW: number;
  pEndW: number;
  totalEnergyJ: number;
  tempLimitC: number | null;
  minMarginC: number | null;
  overLimitDurationSec: number;
}

export interface ThermalResult {
  contributions?: number[][];
  jobId: string;
  valid: boolean;
  mode: 'transient' | 'steady';
  modelKind: MultiSourceThermalModel['kind'];
  topology: ThermalTopologyId;
  tAmbC: number;
  sourceIds: ThermalSourceId[];
  /** Time vector [s] (length 1 for steady mode, >= 2 for transient). */
  timeSec: Float64Array;
  /** Per-source pad temperature time series [degC]. */
  tPadSeriesC: Record<string, Float64Array>;
  /** Per-source pad temperature rise relative to Tamb [K]. */
  dTPadSeriesK: Record<string, Float64Array>;
  /** Per-source junction temperature time series [degC] — ONLY populated for sources with a valid junction model! */
  tJSeriesC: Record<string, Float64Array>;
  /** Per-source actual injected power time series [W] (shows P(t) drift under electro-thermal feedback). */
  powerSeriesW: Record<string, Float64Array>;
  /** Stage boundary timestamps [s] for markers. */
  stageBoundariesSec: Array<{ timeSec: number; label: string }>;
  summaries: ThermalSourceSummary[];
  totalInputEnergyJ: number;
  hotspotSourceId: ThermalSourceId | null;
  hotspotTempC: number;
  hotspotMetric: 'junction' | 'pad';
  thermalRunawayDetected: boolean;
  feedbackConverged: boolean;
  maxFeedbackIterUsed: number;
  warnings: string[];
  errors: string[];
}

/** Result of direct power-wave P(T) extraction (Tab 2 without Vgs/Vds/Ids). */
export interface DirectPowerWaveStepSample {
  stepKey: string;
  tempC: number;
  avgPowerW: number;
  peakPowerW: number;
  minPowerW: number;
  energyJ: number;
  windowDurationSec: number;
  sampleCount: number;
  channelName: string;
}

export interface DirectPowerWaveResult {
  valid: boolean;
  powerChannelName: string;
  windowStartSec: number;
  windowEndSec: number;
  samples: DirectPowerWaveStepSample[];
  model: PowerTempModel | null;
  spiceLibText: string;
  warnings: string[];
  errors: string[];
}

/* ============================================================================
 * Phase 2 Contracts: Cross-Workspace Operating Point, Loss Reconciliation,
 * Scope Power Extraction, Candidate Comparison, Allowable Lookup & Project JSON
 * ============================================================================ */

/** Immutable operating point snapshot pushed from FOC DynoLab -> MOS Selector. */
export interface DynoOperatingPointSnapshot extends ContractEnvelope {
  /** Stable hash/fingerprint of physical parameters so downstream UI detects staleness. */
  fingerprint: string;
  label: string;
  vBusV: number;
  idPeakA: number;
  iqPeakA: number;
  /** Rotating sinusoidal phase RMS: sqrt(Id^2 + Iq^2) / sqrt(2); stall uses worst-phase DC |Iq|. */
  iPhaseRmsA: number;
  /** Peak phase current sqrt(Id^2 + Iq^2) [A]. */
  iPhasePeakA: number;
  isStall: boolean;
  rpm: number;
  feHz: number;
  electricalAngleDeg?: number;
  modulationMode: 'SVPWM' | 'DPWM1';
  modDepthM: number;
  normalizedDepth?: number;
  phiCmdDeg: number;
  fswKhz: number;
  tDeadNs: number;
  tAmbC: number;
  torqueNm?: number;
  mechanicalPowerW?: number;
  stallPhaseCurrentsA?: { ia: number; ib: number; ic: number };
  warnings: string[];
}

/** Measured / extracted MOSFET loss snapshot from Tab 4 (Loss Breakdown or Direct Power Wave). */
export interface MeasuredLossSnapshot extends ContractEnvelope {
  label: string;
  sourceKind: 'loss_breakdown' | 'power_wave_direct' | 'scope_window';
  origin?: 'measured'|'simulation'|'synthetic';
  board?: string;
  side?: 'HIGH_SIDE'|'LOW_SIDE'|'SINGLE';
  corner?: 'Min'|'Typ'|'Max'|'样机';
  tempC?: number;
  pTotalW: number;
  pCondW?: number;
  pTurnOnW?: number;
  pTurnOffW?: number;
  pFreewheelW?: number;
  pSwTotalW?: number;
  vdsPeakV?: number;
  devicePartNumber?: string;
  /** Keep separate: measurement windows may include only one contribution. */
  eonIncludesEoss?: boolean;
  eonIncludesQrr?: boolean;
  windowDurationSec?: number;
  energyJ?: number;
  conditionNote?: string;
}

export type ReconciliationBandStatus =
  | 'within_envelope'
  | 'above_max'
  | 'below_min'
  | 'not_available';

export interface LossReconciliationMetricRow {
  key: 'pTotal' | 'pCond' | 'pSw' | 'pFreewheel' | 'vdsPeak';
  label: string;
  unit: 'W' | 'V';
  measured: number | null;
  wccaMin: number | null;
  wccaTyp: number | null;
  wccaMax: number | null;
  diffVsTypPct: number | null;
  status: ReconciliationBandStatus;
  note?: string;
}

export interface LossReconciliationReport {
  valid: boolean;
  devicePartNumber: string;
  measuredLabel: string;
  overallStatus: ReconciliationBandStatus;
  rows: LossReconciliationMetricRow[];
  vdsDeratingLimitV: number;
  vdsPeakOverDerating: boolean | null;
  qrrDoubleCountGuardNote: string;
  warnings: string[];
}

/** Result of integrating oscilloscope power channel(s) over a selected time window into a mission stage. */
export interface ScopePowerWindowExtraction {
  valid: boolean;
  windowStartSec: number;
  windowEndSec: number;
  durationSec: number;
  stage: ThermalPowerStage | null;
  perSourceEnergyJ: Partial<Record<ThermalSourceId, number>>;
  perSourceAvgPowerW: Partial<Record<ThermalSourceId, number>>;
  matchedChannels: Array<{ sourceId: ThermalSourceId; channelName: string; avgPowerW: number; energyJ: number }>;
  totalEnergyJ: number;
  warnings: string[];
  errors: string[];
}

/** Input candidate entry for identical-PCB multi-MOSFET thermal comparison. */
export interface CandidateThermalComparisonItem {
  id: string;
  label: string;
  devicePartNumber?: string;
  powerModel: PowerTempModel;
  /** Optional candidate-specific 4-stage Junction-to-Pad RC override (uses base job packageModels if omitted). */
  packageModel?: PackageRcModel | null;
}

export interface CandidateThermalComparisonRow {
  rank: number;
  candidateId: string;
  label: string;
  devicePartNumber?: string;
  valid: boolean;
  hotspotSourceId: ThermalSourceId | null;
  hotspotMetric: 'junction' | 'pad';
  tJPeakC: number | null;
  tPadPeakC: number;
  minMarginC: number | null;
  overLimitDurationSec: number;
  pStartTotalW: number;
  pPeakTotalW: number;
  totalEnergyJ: number;
  thermalRunawayDetected: boolean;
  warnings: string[];
  error?: string;
}

export interface CandidateThermalComparisonResult {
  valid: boolean;
  topology: ThermalTopologyId;
  modelKind: MultiSourceThermalModel['kind'];
  rows: CandidateThermalComparisonRow[];
  bestCandidateId: string | null;
  warnings: string[];
}

/** Reverse lookup result: max allowable power scale / Watts for target temperature limit. */
export interface AllowablePowerLookupResult {
  valid: boolean;
  targetLimitC: number;
  metric: 'junction' | 'pad';
  scaleFactor: number;
  hotspotSourceId: ThermalSourceId | null;
  hotspotBasePowerW: number;
  hotspotAllowablePowerW: number;
  achievedPeakTempC: number;
  iterations: number;
  converged: boolean;
  note: string;
}

/** Reverse lookup result: max allowable heating pulse duration before hitting target temperature limit. */
export interface AllowableDurationLookupResult {
  valid: boolean;
  targetLimitC: number;
  metric: 'junction' | 'pad';
  /** Kept for compatibility. A finite search never proves infinite safe operation. */
  neverReachesLimit: boolean;
  windowLimited?: boolean;
  maxDurationSec: number;
  hotspotSourceId: ThermalSourceId | null;
  achievedPeakTempC: number;
  iterations: number;
  converged: boolean;
  note: string;
}

/** Portable versioned project file for saving/restoring Multi-Heat-Source setups. */
export interface ThermalSimulationProjectFile {
  library?: import("../modules/thermalSimulation/core/pathMatrix").PathModel[];
  schemaVersion: string;
  exportedAtIso: string;
  name: string;
  model: MultiSourceThermalModel;
  packageModels: Partial<Record<ThermalSourceId, PackageRcModel | null>>;
  sourceBindings: Record<string, SourcePowerBinding>;
  stages: ThermalPowerStage[];
  options: ThermalSolverOptions;
  savedPowerModels?: PowerTempModel[];
}

