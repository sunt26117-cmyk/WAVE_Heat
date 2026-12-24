/**
 * Public Entry Point for the Multi-Heat-Source Electro-Thermal Simulation Module
 */

export * from '../../contracts/thermalContracts';
export {
  evaluatePowerAtTemp,
  normalizePowerTempPoints,
  createPowerTempModel,
  integratePowerWaveformWindow,
  extractDirectPowerTempModel,
  generateDirectPowerTempSpiceLib,
  type PowerEvalResult,
  type DirectPowerWaveInputTrace,
} from './core/powerTempModel';
export {
  convertFosterToCauerPure,
  normalizePackageRcToCauer,
  createPackageRcModel,
  parsePackageRcText,
  DEFAULT_PACKAGE_RC_PRESETS,
  type NormalizedPackageCauer,
} from './core/packageRc';
export {
  validateThermalJob,
  solveThermalJob,
  alignSteadyMatrixBySourceId,
  parseSteadyMatrixText,
  createDefaultCoupledRcModel,
  createReference4MosMatrixModel,
} from './core/solver';
export {
  runCandidateThermalComparison,
  runMultiMosBatchSimulation,
  lookupAllowablePowerScale,
  lookupAllowablePulseDuration,
  serializeThermalProject,
  parseThermalProject,
  type MultiMosBatchCandidate,
  type MultiMosBatchRunItem,
  type MultiMosBatchSimulationResult,
} from './core/advancedAnalysis';
