// Composition entry only. No import from a solver back into this module.
export * from '../modules/thermalSimulation';
export { buildThermalResultScopeTab, buildMultiMosBatchScopeTab } from './waveAdapter';
export {
  buildPowerTempModelFromMosWcca,
  buildMultiTempLossBundleFromMosWcca,
  buildMultiTempScopeTabFromMosWcca,
  parseCustomTempGrid,
  DEFAULT_WCCA_TEMP_GRID_C,
  type MosSelectorMultiTempRow,
  type MosSelectorMultiTempBundleResult,
  type MosSelectorMultiTempImportPayload,
} from './mosWccaBridge';
export {
  buildOperatingPointSnapshotFromDyno,
  previewDynoOperatingPointForMosConfig,
  type DynoOperatingPointInput,
  type MosConfigPreviewDiffRow,
  type DynoToMosPreviewResult,
} from './dynoToMosBridge';
export {
  reconcileMeasuredLossWithWcca,
  extractMissionStageFromScopeChannels,
  type ScopePowerChannelLike, type ScopeAllocation,
} from './reconciliation';
export { thermalSimHub, type ThermalSimHubSnapshot } from './hub';
