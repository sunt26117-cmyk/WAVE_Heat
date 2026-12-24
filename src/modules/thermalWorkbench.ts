import {library as rcLibrary} from '../integration/thermalLibrary';
import type {PathModel} from './thermalSimulation/core/pathMatrix';
import {mountLibraryControls} from '../integration/thermalLibraryControls';
import {
  createMosfetSwitchingTemplate, createSoaCurveImportTemplate,
  IMPORTED_SOA_ID, parseMosfetSwitchingImport, parseSoaCurveImport,
} from './thermalInputTemplates';
import { ScopeCursorPicker } from './scopeCursorPicker';
import { checkBenchOperatingPoint, reconcileBenchCsv } from './focDyno/benchReconciliation';
/**
 * Waveform Viewer Pro - MOS Electro-Thermal & Dynamic SOA Workbench (Phase 1)
 * Orchestrates:
 *   Tab 1: Thermal Impedance Deconvolution, Structure Function & LTspice .subckt Validation
 *   Tab 2: Loss Stripping (Deskew + Eoss) & Closed-Loop Cauer Tj(t) Simulation
 *   Tab 3: Dynamic SOA Log-Log Trajectory & Fault Jump Audit
 *   Tab 4: BLDC FOC 6-MOS Thermal Preview (Phase 2)
 */

import { OscilloscopeApp } from '../engine/uiController';
import { formatEng, getTimeBoundsForView } from '../engine/canvasRenderer';
import { TabState, WaveformChannel } from '../types/models';
import { computeChannelMean, getChannelDisplayValue } from './oscilloscopeScale';
import { analyzeSamplingQuality } from './qualityCheck';
import { escapeHtml } from '../utils/html';
import {
  SCOPE_STAT_SHORT,
  SCOPE_QUICK_METRICS,
  ScopeStatMetric,
  computeScopeChannelQuickStats,
  convertScopeStatToTargetUnit,
  formatQuickStatValue,
  formatTimeRangeSummary,
  hasActiveXCursorWindow,
  pickScopeStatValue,
  scopeChannelLabel,
} from './scopeReadoutHelper';
import { refreshDelayedTooltipIfVisible } from './delayedTooltip';
import { ScopeFieldBinderDom } from './scopeFieldBinderDom';
import {
  CauerStage,
  ThermalDeconvResult,
  ThermalInputMode,
  ThermalPathMode,
  ViPowerResult,
  NonlinearEossCurve,
  integrateQossToEossCurve,
  integrateCossToEossCurve,
  parseEossCurveImportJson,
  parseEossCurveCsv,
  createEossCurveImportTemplate,
  detectThermalStepOnset,
  computePowerFromVISources,
  parseSiUnitScale,
  validateTemperatureChannel,
  cauerToSpice,
  validateCauerSpiceNetlist,
} from './thermalEngine';
import {
  SoaCurveSet,
  SoaPulseKey,
  DynamicSoaResult,
  cloneSoaPreset,
  getAllSoaPresets,
  addOrUpdateCustomSoaPreset,
  deleteCustomSoaPreset,
  evaluateDynamicSoa,
} from './dynamicSoa';
import {
  MOS_SWITCH_KEYS,
  DEFAULT_FOC_MODEL,
  FocModulationMode,
  FocMosParams,
  FocControlParams,
  FocThermalModel,
  FocThermalTopologyMode,
  FocSimulationResult,
  FocStallSweepResult,
  FocControlSweepResult,
  FocSteadyOperatingPoint,
  FocSteadyStateResult,
  FocVoltageEnvelopeRow,
  FocMissionStage,
  FocMissionProfileResult,
  FocDeratingCurveResult,
  FocDeratingLimitReason,
  RdsOnTempCurve,
  parseRdsOnTempCurveImportJson,
  splitCauerToFocModel,
  focModelToSpice,
  validateFocSpiceNetlist,
  parsePcbSpatialImportJson,
  createPcbSpatialImportTemplate,
  summarizePcbSpatialNetwork,
  exportPcbSpatialDocumentFromModel,
  simulateFoc6Mos,
  simulateFoc6MosSteadyState,
  simulateFoc6MosVoltageEnvelope,
  runFocControlSweep,
  createAutomotive12VMissionProfilePreset,
  simulateFocMissionProfile,
  computeFocThermalDeratingCurve,
} from './focThermal';
import { BUK7Q6R0_40H_PROFILE, createBuk7Q6R0_40HRdsCurveJson } from './focMosDeviceProfiles';
import {
  DptAnalysisResult,
  DptOperatingPoint,
  computeDptAveragedPowers,
  generateDptDemoChannels,
  interpolateDptSwitchingLoss,
  createDptLutImportTemplate,
  createDptLutImportCsvTemplate,
  parseDptLutImportText,
  summarizeDptLutCoverage,
  serializeDptLutToJson,
} from './dptAnalyzer';
import { computeMeasurements } from './measurements';
import {
  GlobalChannelMapKey,
  GlobalChannelMapState,
  PhysicalUnitKind,
  ThermalTopologyMode,
  UNIT_KIND_LABEL_ZH,
  autoMatchGlobalChannelMap,
  createEmptyGlobalChannelMap,
  filterChannelsByPhysicalUnit,
  isChannelUnitCompatible,
  migrateLegacyGlobalChannelMap,
  resolveActiveMosChannelIds,
} from './thermalChannelMatcher';
import {
  buildConstantCossCurve,
  evaluateSharedCossState,
  type SharedCossEvaluation,
  type SharedCossMode,
  type SharedCossState,
} from './sharedCossController';
import {
  SharedRdsOnTjController,
} from './sharedRdsOnTjController';
import { FocThermalHandoffPayload } from './focDyno/scopeBridge';
import {
  type MosWaveformLossResult,
} from './mosWaveformLoss';
import type { SwitchingWindowMode } from './switchingEventCore';
import {
  buildDptResultFromSnapshot,
  computeDptScopedTimeRange,
  computePulseDutySummary,
  type UnifiedEnergyBasis,
  type UnifiedMosSide,
  type UnifiedMosSideSnapshot,
  type UnifiedThermalSnapshot,
} from './unifiedThermalSnapshot';
import {
  buildRealCyclePowerProfile,
  extractChannelTempC,
  extractDualGateDeadTime,
  extractElectricalCycleFromPhaseCurrent,
  extractMeasuredVbusFromChannels,
  extractMeasuredVsdFromChannels,
  extractModulationDepthFromBridge,
  fitMeasuredRdsOnVsTemp,
  type DualGateDeadTimeResult,
  type ModulationDepthExtractionResult,
  type MultiTempUnifiedResult,
  type MultiTempUnifiedStepRow,
  type PhaseCurrentExtractionResult,
  type RealCyclePowerProfileResult,
} from './focWaveformExtractor';
import {
  generateMosBreakdownTempLib,
  type MosBreakdownLibTopology,
  type MosBreakdownTempSample,
} from './focThermal/halfBridgeLibExporter';
import {
  analyzeDoublePulseTestAccelerated,
  analyzeMosWaveformLossAccelerated,
  computeMultiTempUnifiedSnapshotAccelerated,
  computeUnifiedThermalSnapshotAccelerated,
  deconvolveThermalImpedanceAccelerated,
  runFocStallSweepAccelerated,
} from './nativeComputeBridge';
import {
  buildLossPulsePairs,
  computeAlignedTopTierScales,
  drawLossEventInspectorCanvas,
  drawTopTierAxisLabels,
  filterLossEvents,
  filterLossPulsePairs,
  findPulsePairForEventId,
  formatEnergyEng,
  formatQualityBadgeZh,
  isAbnormalEventQuality,
  type EventBandHitRect,
  type LossEventFilterMode,
} from './lossEventInspectorCanvas';
import {
  buildDptBoundaryPowerPoints,
  computeCenteredDptViewRange,
} from './focThermal/singleLegAutoSync';
import {
  getActiveLtspiceStepKey,
  getStepFilteredChannels,
  LTSPICE_STEP_FILTER_ALL,
  remapChannelIdForStep,
} from './scopeNavigation';
import {
  THERMAL_CONTRACTS_SCHEMA_VERSION,
  type DirectPowerWaveResult,
  type PowerTempModel,
} from '../contracts/thermalContracts';
import {
  createPowerTempModel,
  extractDirectPowerTempModel,
  generateDirectPowerTempSpiceLib,
} from './thermalSimulation';
import { thermalSimHub } from '../integration/hub';
import type { MosSelectorMultiTempImportPayload } from '../integration/mosWccaBridge';

type WorkbenchTabKey = 'deconv' | 'loss' | 'soa' | 'foc' | 'dpt' | 'multisource';
type DeconvSubPlotKey = 'spectrum' | 'structure' | 'residual';
type FocCanvasMode = 'tj' | 'stall' | 'sweep' | 'mission' | 'derating';

const DEFAULT_FALLBACK_CAUER: CauerStage[] = [
  { r: 0.14, c: 0.0035, tauEst: 0.00049, layerLabel: '芯片/焊料 (<10ms)' },
  { r: 0.36, c: 0.045, tauEst: 0.0162, layerLabel: '封装/基板 (10ms~1s)' },
  { r: 0.72, c: 0.58, tauEst: 0.4176, layerLabel: 'PCB/散热器 (>1s)' },
];

function getChannelGateRange(tab: TabState, ch: WaveformChannel, gate: 'entire' | 'view' | 'cursors'): { tStart?: number; tEnd?: number } {
  if (gate === 'entire') return {};
  if (gate === 'cursors' && tab.cursors.enabled && tab.cursors.x1 !== null && tab.cursors.x2 !== null) {
    return {
      tStart: Math.min(tab.cursors.x1, tab.cursors.x2),
      tEnd: Math.max(tab.cursors.x1, tab.cursors.x2),
    };
  }
  const b = getTimeBoundsForView(tab, ch);
  return { tStart: b.tStart, tEnd: b.tEnd };
}

function getSliceAbsTrapezoidalMean(ch: WaveformChannel, tStart?: number, tEnd?: number): number {
  const n = Math.min(ch.t.length, ch.v.length);
  if (n === 0) return 0;
  const meanAc = ch.coupling === 'AC' ? computeChannelMean(ch) : 0;
  let absEnergy = 0;
  let dur = 0;
  let fallbackSum = 0;
  let fallbackCnt = 0;
  let prevT: number | null = null;
  let prevV: number | null = null;

  for (let i = 0; i < n; i++) {
    const ti = ch.t[i];
    if (tStart !== undefined && ti < tStart) continue;
    if (tEnd !== undefined && ti > tEnd) break;
    const val = getChannelDisplayValue(ch, i, meanAc);
    if (!isFinite(val) || !isFinite(ti)) {
      prevT = null;
      prevV = null;
      continue;
    }
    fallbackSum += Math.abs(val);
    fallbackCnt++;
    if (prevT !== null && prevV !== null) {
      const dt = ti - prevT;
      if (dt > 0) {
        if ((prevV >= 0 && val >= 0) || (prevV <= 0 && val <= 0)) {
          absEnergy += 0.5 * (Math.abs(prevV) + Math.abs(val)) * dt;
        } else {
          const a0 = Math.abs(prevV);
          const a1 = Math.abs(val);
          const denom = a0 + a1;
          const frac = denom > 1e-18 ? a0 / denom : 0.5;
          absEnergy += 0.5 * a0 * (dt * frac) + 0.5 * a1 * (dt * (1 - frac));
        }
        dur += dt;
      }
    }
    prevT = ti;
    prevV = val;
  }

  if (dur > 0) return absEnergy / dur;
  return fallbackCnt > 0 ? fallbackSum / fallbackCnt : 0;
}

function prepareHiDpiCanvas(canvas: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; w: number; h: number } | null {
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(240, Math.round(rect.width || canvas.clientWidth || 520));
  const h = Math.max(140, Math.round(rect.height || canvas.clientHeight || 220));
  const dpr = window.devicePixelRatio || 1;
  const targetW = Math.round(w * dpr);
  const targetH = Math.round(h * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

interface TopologyCachedWorkbenchState {
  lastUnifiedSnapshot: UnifiedThermalSnapshot | null;
  lastMultiTempResult: MultiTempUnifiedResult | null;
  lastFullRangeFingerprint: string;
  lastDptSnapshot: UnifiedThermalSnapshot | null;
  lastDptResult: DptAnalysisResult | null;
  lastDptScopeLabel: string;
  lastWaveformLossResult: MosWaveformLossResult | null;
  lastWaveformLossNotice: string;
  selectedLossEventId: number | null;
  lastSlProfile: RealCyclePowerProfileResult | null;
  lastSlIaExtract: PhaseCurrentExtractionResult | null;
  lastSlModExtract: ModulationDepthExtractionResult | null;
  lastDualGateDeadTime: DualGateDeadTimeResult | null;
  slCalcEnabled: boolean;
  lastSoaResult: DynamicSoaResult | null;
  lastSoaVdsChId: string;
  dptSelectedOffEventId: number | null;
  dptSelectedOnEventId: number | null;
  tabInspectSide: Record<'loss' | 'soa' | 'dpt', 'high' | 'low'>;
}

export class ThermalWorkbenchController {
  private app: OscilloscopeApp;
  private activeTab: WorkbenchTabKey = 'deconv';
  private timeScaleMode: 'lin' | 'log' = 'lin';
  private subPlotMode: DeconvSubPlotKey = 'spectrum';

  private lastDeconv: ThermalDeconvResult | null = null;
  private activeCauerStages: CauerStage[] = DEFAULT_FALLBACK_CAUER.map((s) => ({ ...s }));
  private activePathMode: ThermalPathMode = 'junction_ambient';
  private cauerSourceLabel: string = '软件回退 3 阶热网络（1.22 °C/W；非器件数据）';
  private focModelSource: 'fallback_default' | 'default_demo' | 'tab1_extracted' = 'fallback_default';
  private activeTambC: number = 25;

  private lastWaveformLossResult: MosWaveformLossResult | null = null;
  private lastWaveformLossNotice: string = '';
  private selectedLossEventId: number | null = null;
  private lossEventFilterMode: LossEventFilterMode = 'all';
  private lossEventPage: number = 0;
  private lossEventHitRects: EventBandHitRect[] = [];
  private lastViPowerResult: ViPowerResult | null = null;
  private userSetPathMode: boolean = false;
  private userSetPowerMode: boolean = false;
  private lastActiveTabId: string | null = null;
  private allSoaPresets: SoaCurveSet[] = getAllSoaPresets();
  private soaCurveSet: SoaCurveSet = cloneSoaPreset(getAllSoaPresets()[0]);
  private soaEditCurveKey: SoaPulseKey = '1ms';
  private lastSoaResult: DynamicSoaResult | null = null;
  private lastSoaVdsChId: string = '';

  // Phase 2: BLDC FOC 6-MOS State
  private focCanvasMode: FocCanvasMode = 'tj';
  private focAnalysisMode: 'steady' | 'transient' | 'stall' | 'mission' | 'derating' = 'steady';
  private lastFocSim: FocSimulationResult | null = null;
  private lastFocSimFingerprint: string | null = null;
  private lastFocStall: FocStallSweepResult | null = null;
  private lastFocSweep: FocControlSweepResult | null = null;
  private activeFocHandoffNote: string | null = null;
  private activeFocSteadyPoint: FocSteadyOperatingPoint | null = null;
  private lastFocSteadyResult: FocSteadyStateResult | null = null;
  private lastFocVoltageEnvelope: FocVoltageEnvelopeRow[] | null = null;
  private missionStages: FocMissionStage[] = createAutomotive12VMissionProfilePreset();
  private lastMissionResult: FocMissionProfileResult | null = null;
  private lastDeratingResult: FocDeratingCurveResult | null = null;

  // P1: DPT State
  private lastDptResult: DptAnalysisResult | null = null;
  private dptMatrix: DptOperatingPoint[] = [];
  private useDptMatrixInFoc: boolean = false;

  // UI Workbench Chrome State
  private cursorPickActive: boolean = false;
  private isSyncingGlobalMap: boolean = false;
  private lastPopulatedTabId: string | null = null;
  private scopeFieldBinder: ScopeFieldBinderDom;
  private sharedRdsOnTj: SharedRdsOnTjController;
  private dptFieldManualOverride: {
    fsw: boolean;
    duty: boolean;
    deadTime: boolean;
    vbus: boolean;
    vsd: boolean;
  } = {
    fsw: false,
    duty: false,
    deadTime: false,
    vbus: false,
    vsd: false,
  };
  private lastDptMeasuredParams: {
    fswKhz: number | null;
    dutyPct: number | null;
    deadTimeNs: number | null;
    vbusV: number | null;
    vsdV: number | null;
    fswSourceLabel: string;
    dutySourceLabel: string;
    deadTimeSourceLabel: string;
    vbusSourceLabel: string;
    vsdSourceLabel: string;
    deadTimeDetail: string;
  } = {
    fswKhz: null,
    dutyPct: null,
    deadTimeNs: null,
    vbusV: null,
    vsdV: null,
    fswSourceLabel: '全窗 T',
    dutySourceLabel: '波形导通',
    deadTimeSourceLabel: '空',
    vbusSourceLabel: '空',
    vsdSourceLabel: '空',
    deadTimeDetail: '',
  };
  private quickMeasOverrides: Record<'volt' | 'curr', {
    tabId: string; channelId: string; metric: ScopeStatMetric; value: number; source: string;
  } | null> = { volt: null, curr: null };

  private globalChannelMap: GlobalChannelMapState = createEmptyGlobalChannelMap('high_side');
  private tabInspectSide: Record<'loss' | 'soa' | 'dpt', 'high' | 'low'> = { loss: 'high', soa: 'high', dpt: 'high' };
  private lastSharedCossEval: SharedCossEvaluation | null = null;
  /** Full-range unified snapshot computed strictly by Single-Leg / Loss (NEVER overwritten by DPT). */
  private lastUnifiedSnapshot: UnifiedThermalSnapshot | null = null;
  private lastMultiTempResult: MultiTempUnifiedResult | null = null;
  /** Optional MOS Selector WCCA multi-temp batch models imported directly into Tab 4. */
  private importedMosSelectorBatchModels: PowerTempModel[] = [];
  /** Cache key for lastUnifiedSnapshot / lastMultiTempResult to prevent duplicate Single-Leg + Loss calculation. */
  private lastFullRangeFingerprint: string = '';
  /** Scoped DPT snapshot (first 10 pulses in fixed-duty, or 1 electrical cycle in FOC) isolated from Single-Leg/Loss. */
  private lastDptSnapshot: UnifiedThermalSnapshot | null = null;
  private lastDptScopeLabel: string = '';
  private lastStepSyncKey: string = '';
  private stepDirtyTabs: Set<WorkbenchTabKey> = new Set();
  private topologyStateCache: Map<string, TopologyCachedWorkbenchState> = new Map();
  private slCalcEnabled: boolean = false;
  private slRegime: 'fixed_duty' | 'foc_elec_cycle' = 'fixed_duty';
  private slChartView: 'profile' | 'breakdown' = 'profile';
  private slManualOverride: { vbus: boolean; fe: boolean; mod: boolean } = {
    vbus: false,
    fe: false,
    mod: false,
  };
  private lastSlProfile: RealCyclePowerProfileResult | null = null;
  private lastSlIaExtract: PhaseCurrentExtractionResult | null = null;
  private lastSlModExtract: ModulationDepthExtractionResult | null = null;
  private lastDualGateDeadTime: DualGateDeadTimeResult | null = null;
  private sharedWindowMode: SwitchingWindowMode = 'power_tail';
  private sharedAutoZeroIds: boolean = false;
  private dptEnergyBasis: UnifiedEnergyBasis = 'port';
  private dptSelectedOffEventId: number | null = null;
  private dptSelectedOnEventId: number | null = null;
  private confirmedDptWindowKeys: Set<string> = new Set();
  private confirmedLossEventIds: Set<number> = new Set();
  private dptWindowNudgeNs: { offStartNs: number; offEndNs: number; onStartNs: number; onEndNs: number } = {
    offStartNs: 0,
    offEndNs: 0,
    onStartNs: 0,
    onEndNs: 0,
  };
  private lastLossBreakdownLibText: string = '';
  private lastLossBreakdownLibFileName: string = 'MOS_LOSS_BREAKDOWN.lib';
  private userOverrodeLossLibTopo: boolean = false;
  private lastDirectPowerTempResult: DirectPowerWaveResult | null = null;
  private multiSourceMounted: boolean = false;
  private multiSourceMountPromise: Promise<void> | null = null;
  private static readonly GLOBAL_MAP_STORAGE_KEY = 'wvp_thermal_global_map_v2';

  private static readonly GLOBAL_MAP_SPECS: Array<{
    selectId: string;
    role: GlobalChannelMapKey;
    label: string;
    unit: PhysicalUnitKind;
  }> = [
    { selectId: 'thermMapVhgsSelect', role: 'vhgs', label: 'VHgs', unit: 'voltage' },
    { selectId: 'thermMapVhdsSelect', role: 'vhds', label: 'VHds', unit: 'voltage' },
    { selectId: 'thermMapIhdsSelect', role: 'ihds', label: 'IHds', unit: 'current' },
    { selectId: 'thermMapVlgsSelect', role: 'vlgs', label: 'VLgs', unit: 'voltage' },
    { selectId: 'thermMapVldsSelect', role: 'vlds', label: 'VLds', unit: 'voltage' },
    { selectId: 'thermMapIldsSelect', role: 'ilds', label: 'ILds', unit: 'current' },
    { selectId: 'thermMapVbusSelect', role: 'vbus', label: 'Vbus', unit: 'voltage' },
    { selectId: 'thermMapIloadSelect', role: 'iload', label: 'Iload', unit: 'current' },
    { selectId: 'thermMapIaSelect', role: 'ia', label: 'Ia', unit: 'current' },
    { selectId: 'thermMapIbSelect', role: 'ib', label: 'Ib', unit: 'current' },
    { selectId: 'thermMapIcSelect', role: 'ic', label: 'Ic', unit: 'current' },
    { selectId: 'thermMapHall1Select', role: 'hall1', label: 'Hall1', unit: 'logic' },
    { selectId: 'thermMapHall2Select', role: 'hall2', label: 'Hall2', unit: 'logic' },
    { selectId: 'thermMapHall3Select', role: 'hall3', label: 'Hall3', unit: 'logic' },
    { selectId: 'thermMapRotorAngleSelect', role: 'rotor_angle', label: 'θe', unit: 'angle' },
    { selectId: 'thermMapTempSelect', role: 'temp', label: 'T/PCB', unit: 'temperature' },
    { selectId: 'thermMapPowerSelect', role: 'power', label: 'P', unit: 'power' },
  ];

  constructor(app: OscilloscopeApp, private readonly scopeCursorPicker: ScopeCursorPicker) {
    this.app = app;
    this.bindEvents();
    this.populateSoaPresets();
    this.renderSoaBreakpointTable();
    this.renderMissionStageTable();
    this.updateCauerSummaryBox();
    this.refreshFocModelAndSpice();
    this.switchFocAnalysisMode(this.focAnalysisMode);
    this.syncDockHint();
    this.updateTopologyButtonsAndGroups();

    this.sharedRdsOnTj = new SharedRdsOnTjController({
      onSharedStateChanged: (_ev, source) => {
        if (source !== 'external') {
          this.invalidateFocCaches(true);
          this.updateFocDataFlowBar();
        }
      },
      showToast: (msg, level) => this.app.showToast(msg, level || 'info'),
    });

    this.scopeFieldBinder = new ScopeFieldBinderDom({
      getActiveTab: () => this.app.getActiveTab(),
      shouldRefresh: () => !this.cursorPickActive && document.getElementById("thermalModal")?.style.display === "flex",
      onNotify: (msg, level) => this.app.showToast(msg, level || 'info'),
    });
    this.attachCoreScopeFields();
    this.scopeFieldBinder.bindToolbarControls('thermScopeSyncAllBtn', 'thermScopeLiveSyncChk');

    this.bindSharedCossControls();
    this.bindSingleLegRealControls();
    this.syncSharedCossCardUI();
    this.refreshSingleLegIdleOrStatusUI();

    window.addEventListener('wvp-ltspice-step-changed', () => {
      this.handleLtspiceStepChanged();
    });
  }

  private hasRequiredChannelsForTab(tabKey: WorkbenchTabKey): boolean {
    const tab = this.app.getActiveTab();
    if (!tab) return false;
    if (tabKey === 'deconv') {
      const tId = this.getTab1TempId();
      return Boolean(tId && tab.channels[tId]);
    }
    if (tabKey === 'soa') {
      const active = this.getActiveMosIds('soa');
      return Boolean(active.vdsId && active.idsId && tab.channels[active.vdsId] && tab.channels[active.idsId]);
    }
    if (tabKey === 'foc') {
      const hsReady = Boolean(
        this.globalChannelMap.vhgs &&
          this.globalChannelMap.vhds &&
          this.globalChannelMap.ihds &&
          tab.channels[this.globalChannelMap.vhgs] &&
          tab.channels[this.globalChannelMap.vhds] &&
          tab.channels[this.globalChannelMap.ihds]
      );
      const lsReady = Boolean(
        this.globalChannelMap.vlgs &&
          this.globalChannelMap.vlds &&
          this.globalChannelMap.ilds &&
          tab.channels[this.globalChannelMap.vlgs] &&
          tab.channels[this.globalChannelMap.vlds] &&
          tab.channels[this.globalChannelMap.ilds]
      );
      if (this.globalChannelMap.topology === 'high_side') return hsReady;
      if (this.globalChannelMap.topology === 'low_side') return lsReady;
      return hsReady || lsReady;
    }
    const active = this.getActiveMosIds(tabKey === 'dpt' ? 'dpt' : 'loss');
    return Boolean(
      active.vgsId &&
        active.vdsId &&
        active.idsId &&
        tab.channels[active.vgsId] &&
        tab.channels[active.vdsId] &&
        tab.channels[active.idsId]
    );
  }

  private resetDptDisplay(): void {
    this.lastDptResult = null;
    const setText = (id: string, txt: string) => {
      const el = document.getElementById(id);
      if (el) el.innerText = txt;
    };
    setText('dptKpiQrr', '--');
    setText('dptKpiPonAvg', '均功 --');
    setText('dptKpiPoffAvg', '均功 --');
    setText('dptKpiPrecAvg', '均功 --');
    setText('dptKpiPcondAvg', '均功 --');
    setText('dptKpiVdsPeak', '--');
    setText('dptKpiDvDiOff', '--');
    setText('dptKpiDvDiOn', '--');
    setText('dptKpiMiller', '--');
    setText('dptKpiRing', '--');
    document.getElementById('dptBasisStatusBar')?.classList.add('hidden');
    document.getElementById('dptUncertainActionBar')?.classList.add('hidden');
    const warnBox = document.getElementById('dptWarningsBox');
    if (warnBox) {
      warnBox.classList.add('hidden');
      warnBox.innerHTML = '';
    }
    const applyBtn = document.getElementById('dptApplyToFocBtn') as HTMLButtonElement | null;
    if (applyBtn) applyBtn.disabled = true;
    this.drawDptCanvas();
  }

  private resetSoaDisplay(): void {
    this.lastSoaResult = null;
    this.lastSoaVdsChId = '';
    const badge = document.getElementById('thermSoaStatusBadge');
    if (badge) {
      badge.className = 'wvp-alert-warn border px-2.5 py-0.5 font-mono text-xs font-semibold rounded-xs';
      badge.textContent = '待评估';
    }
    for (const id of ['thermSoaMaxUtil', 'thermSoaMinMargin', 'thermSoaWorstPoint']) {
      const field = document.getElementById(id);
      if (field) field.textContent = '—';
    }
    const jump = document.getElementById('thermSoaJumpBtn') as HTMLButtonElement | null;
    if (jump) jump.disabled = true;
    this.drawSoaCanvas();
  }

  private refreshDirtyTabIfNeeded(tabKey: WorkbenchTabKey): boolean {
    if (!this.stepDirtyTabs.has(tabKey)) return false;
    this.stepDirtyTabs.delete(tabKey);
    if (!this.hasRequiredChannelsForTab(tabKey)) {
      if (tabKey === 'dpt') {
        this.resetDptDisplay();
        this.syncDptMeasuredParamsFromScope(false);
      } else if (tabKey === 'soa') {
        this.resetSoaDisplay();
      } else if (tabKey === 'foc') {
        this.refreshSingleLegIdleOrStatusUI();
      } else if (tabKey === 'loss') {
        this.renderLossMultiTempSummaryCard();
        this.renderLossEventInspector();
      }
      return true;
    }
    if (tabKey === 'deconv') {
      this.runDeconvolution();
    } else if (tabKey === 'loss') {
      this.stepDirtyTabs.delete('foc');
      this.runLossAndTjSimulation();
      if (this.lastUnifiedSnapshot?.valid) {
        this.syncSingleLegDisplayFromCachedSnapshot();
      }
    } else if (tabKey === 'soa') {
      this.runDynamicSoa();
    } else if (tabKey === 'dpt') {
      this.syncDptMeasuredParamsFromScope(false);
      this.runDptAnalysis();
    } else if (tabKey === 'foc') {
      this.stepDirtyTabs.delete('loss');
      this.slCalcEnabled = true;
      this.runSingleLegRealAnalysis(true);
    }
    return true;
  }

  private handleLtspiceStepChanged(): void {
    const tab = this.app.getActiveTab();
    if (!tab) return;
    const nextStepKey = `${tab.id}::${getActiveLtspiceStepKey(tab)}`;
    if (nextStepKey === this.lastStepSyncKey) return;
    this.lastStepSyncKey = nextStepKey;

    const hadDeconv = Boolean(this.lastDeconv);
    const hadLoss = Boolean(
      this.lastMultiTempResult?.valid ||
        this.lastWaveformLossResult?.valid ||
        this.lastUnifiedSnapshot?.valid
    );
    const hadSoa = Boolean(this.lastSoaResult);
    const hadDpt = Boolean(this.lastDptResult?.valid || this.lastDptSnapshot?.valid);
    const hadSl = Boolean(this.slCalcEnabled || this.lastSlProfile || this.lastUnifiedSnapshot?.valid);

    if (hadDeconv) this.stepDirtyTabs.add('deconv');
    if (hadLoss) this.stepDirtyTabs.add('loss');
    if (hadSoa) this.stepDirtyTabs.add('soa');
    if (hadDpt) this.stepDirtyTabs.add('dpt');
    if (hadSl) this.stepDirtyTabs.add('foc');

    this.lastUnifiedSnapshot = null;
    this.lastDptSnapshot = null;
    this.lastDptResult = null;
    this.lastFullRangeFingerprint = '';

    this.populateChannelSelectors(false);
    const modal = document.getElementById('thermalModal');
    if (!modal || modal.style.display !== 'flex') return;

    const pMode = (document.getElementById('thermPowerModeSelect') as HTMLSelectElement | null)?.value;
    if (pMode === 'auto_vi') {
      this.computeAndApplyViPower(false);
    } else if (pMode === 'power_ch') {
      this.readAndApplyPowerChannel(false);
    }
    this.scopeFieldBinder.refreshAllStatuses();

    const refreshed = this.refreshDirtyTabIfNeeded(this.activeTab);
    if (!refreshed) {
      if (this.activeTab === 'dpt') {
        this.resetDptDisplay();
        this.syncDptMeasuredParamsFromScope(false);
      } else if (this.activeTab === 'foc') {
        this.refreshSingleLegIdleOrStatusUI();
      }
    }
    this.redrawActivePlots();
  }

  private attachCoreScopeFields(): void {
    this.scopeFieldBinder.attachField('thermSoaVdsMaxInput', {
      label: '器件耐压 Vds_max',
      kind: 'voltage',
      targetUnit: 'V',
      precision: 2,
      gateSelectId: 'thermSoaGateSelect',
    });
    this.scopeFieldBinder.attachField('focVbusConstInput', {
      label: '恒定母线 Vdc',
      kind: 'voltage',
      targetUnit: 'V',
      precision: 3,
      gateSelectId: 'focGateSelect',
    });
    this.scopeFieldBinder.attachField('focLegIqPeakInput', {
      label: '相电流峰值 Iq_pk',
      kind: 'current',
      targetUnit: 'A',
      precision: 2,
    });
    this.scopeFieldBinder.attachField('focFswKhzInput', {
      label: '开关频率 F_sw',
      kind: 'frequency',
      targetUnit: 'kHz',
      precision: 2,
      gateSelectId: 'focGateSelect',
    });
    this.scopeFieldBinder.attachField('focTdeadNsInput', {
      label: '死区时间 t_dead',
      kind: 'duration',
      targetUnit: 'ns',
      precision: 1,
    });
  }

  public openModal(): void {
    const modal = document.getElementById('thermalModal');
    if (!modal) return;
    if (this.cursorPickActive) {
      this.scopeCursorPicker.cancel();
    }
    const activeTab = this.app.getActiveTab();
    const tabChanged = Boolean(activeTab && activeTab.id !== this.lastActiveTabId);
    if (tabChanged && activeTab) {
      this.lastActiveTabId = activeTab.id;
      this.lastStepSyncKey = `${activeTab.id}::${getActiveLtspiceStepKey(activeTab)}`;
      this.stepDirtyTabs.clear();
      this.topologyStateCache.clear();
      this.userSetPathMode = false;
      this.userSetPowerMode = false;
      this.slCalcEnabled = false;
      this.lastSlProfile = null;
      this.lastUnifiedSnapshot = null;
      this.lastMultiTempResult = null;
      this.lastDptSnapshot = null;
      this.lastDptResult = null;
      this.lastWaveformLossResult = null;
      this.lastFullRangeFingerprint = '';
      this.invalidateFocCaches(true);
    } else if (activeTab && !this.lastStepSyncKey) {
      this.lastStepSyncKey = `${activeTab.id}::${getActiveLtspiceStepKey(activeTab)}`;
    }
    this.populateChannelSelectors(true);
    if (this.lastFocSim && this.lastFocSimFingerprint !== this.computeFocInputFingerprint()) {
      this.invalidateFocCaches(true);
    }
    if (document.body.dataset.workspace !== 'thermal') {
      window.dispatchEvent(new CustomEvent('wvp-switch-workspace', { detail: { target: 'thermal', skipEnsureOpen: true } }));
    }
    modal.classList.remove('hidden');
    modal.style.display = 'flex';
    this.switchTab(this.activeTab);
    this.syncDockHint();
    this.updateFocDataFlowBar();
    this.scopeFieldBinder.refreshAllStatuses();
    requestAnimationFrame(() => {
      this.redrawActivePlots();
    });
  }

  public closeModal(): void {
    this.scopeFieldBinder.closePopover();
    this.sharedRdsOnTj.closeModalToFocSlot();
    const modal = document.getElementById('thermalModal');
    if (this.cursorPickActive) {
      this.scopeCursorPicker.cancel();
    }
    if (modal) {
      modal.classList.remove('wvp-thermal-minimized');
      modal.classList.add('hidden');
      modal.style.display = 'none';
    }
    if (document.body.dataset.workspace === 'thermal') {
      window.dispatchEvent(new CustomEvent('wvp-switch-workspace', { detail: { target: 'scope' } }));
    }
  }

  public switchTab(next: WorkbenchTabKey): void {
    this.activeTab = next;
    if (next === 'foc') {
      // Ensure the shared Target MOS Rds(on)-Tj card is docked back in Tab 4 FOC
      this.sharedRdsOnTj.closeModalToFocSlot();
    }
    const map: Array<[WorkbenchTabKey, string, string]> = [
      ['deconv', 'thermalTabDeconvBtn', 'thermalPanelDeconv'],
      ['loss', 'thermalTabLossBtn', 'thermalPanelLoss'],
      ['soa', 'thermalTabSoaBtn', 'thermalPanelSoa'],
      ['foc', 'thermalTabFocBtn', 'thermalPanelFoc'],
      ['dpt', 'thermalTabDptBtn', 'thermalPanelDpt'],
      ['multisource', 'thermalTabMultiSourceBtn', 'thermalPanelMultiSource'],
    ];
    for (const [key, btnId, panelId] of map) {
      const btn = document.getElementById(btnId);
      const panel = document.getElementById(panelId);
      if (btn) {
        btn.setAttribute('aria-selected', key === next ? 'true' : 'false');
      }
      if (panel) panel.classList.toggle('hidden', key !== next);
    }

    if (next === 'multisource') {
      void this.ensureMultiSourcePanelMounted();
      this.syncDockHint();
      return;
    }

    const refreshed = this.refreshDirtyTabIfNeeded(next);
    if (!refreshed) {
      if (next === 'dpt') {
        this.getSharedOperatingRegime();
        if (this.lastDptResult?.valid) {
          this.renderDptKpisAndStatus(this.lastDptResult);
          this.refreshDptAveragedPowerDisplays();
        } else {
          this.syncDptMeasuredParamsFromScope(false);
        }
      } else if (next === 'foc') {
        this.getSharedOperatingRegime();
        this.getSharedAnalysisGate();
        if (this.lastUnifiedSnapshot?.valid) {
          this.syncSingleLegDisplayFromCachedSnapshot();
        } else {
          this.refreshSingleLegIdleOrStatusUI();
        }
      } else if (next === 'loss') {
        this.getSharedAnalysisGate();
        this.syncLossBreakdownLibTopologyWithGlobal(false);
        this.renderLossMultiTempSummaryCard();
        if (this.lastUnifiedSnapshot?.valid || this.lastWaveformLossResult?.valid) {
          this.generateLossBreakdownTempLib(true);
        }
        if (this.lastWaveformLossResult) {
          this.renderLossEventInspector();
        }
      }
    }
    this.updateFocDataFlowBar();
    this.syncDockHint();
    requestAnimationFrame(() => this.redrawActivePlots());
  }

  private redrawActivePlots(): void {
    if (this.activeTab === 'deconv') {
      this.drawDeconvMainCanvas();
      this.drawDeconvSubCanvas();
    } else if (this.activeTab === 'loss') {
      this.drawLossMultiTempCanvas();
      this.drawLossRdsTempCanvas();
    } else if (this.activeTab === 'soa') {
      this.drawSoaCanvas();
    } else if (this.activeTab === 'foc') {
      this.drawSingleLegRealCanvas();
      this.drawLossEventInspector();
    } else if (this.activeTab === 'dpt') {
      this.drawDptCanvas();
    }
  }

  private getSharedOperatingRegime(): 'fixed_duty' | 'foc_elec_cycle' {
    const dptRegimeSel = document.getElementById('dptRegimeSelect') as HTMLSelectElement | null;
    if (dptRegimeSel) {
      this.slRegime = dptRegimeSel.value === 'foc_elec_cycle' ? 'foc_elec_cycle' : 'fixed_duty';
    }
    const modeLabel =
      this.slRegime === 'foc_elec_cycle' ? 'FOC 变化占空比（A 相）' : '固定占空比 PWM';
    const syncedEl = document.getElementById('slSyncedRegimeText');
    if (syncedEl) syncedEl.textContent = modeLabel;
    document.getElementById('slFocParamsWrap')?.classList.toggle('hidden', this.slRegime !== 'foc_elec_cycle');
    this.updateDptAutoScopeNote();
    return this.slRegime;
  }

  private getSharedAnalysisGate(): 'entire' | 'view' | 'cursors' {
    const slGateSel = document.getElementById('slGateSelect') as HTMLSelectElement | null;
    const raw = slGateSel?.value || 'entire';
    const gate: 'entire' | 'view' | 'cursors' =
      raw === 'view' || raw === 'cursors' ? raw : 'entire';
    const gateLabel =
      gate === 'cursors' ? '游标 X1–X2 选区' : gate === 'view' ? '当前视窗' : '全长波形';
    const syncedLossGate = document.getElementById('thermLossSyncedGateText');
    if (syncedLossGate) syncedLossGate.textContent = gateLabel;
    return gate;
  }

  private updateDptAutoScopeNote(customLabel?: string): void {
    const el = document.getElementById('dptAutoScopeNote');
    if (!el) return;
    if (customLabel) {
      el.textContent = `当前自动范围：${customLabel}`;
      return;
    }
    el.textContent =
      this.slRegime === 'foc_elec_cycle'
        ? '自动范围：FOC 变化占空比 → 仅分析 1 个完整电周期（全区间运算请在单桥臂点击开始计算）'
        : '自动范围：固定占空比 → 仅分析前 10 个脉冲上升/下降沿（全区间运算请在单桥臂点击开始计算）';
  }

  private computeFullRangeFingerprint(
    tab: TabState,
    params: {
      gate: 'entire' | 'view' | 'cursors';
      regime: 'fixed_duty' | 'foc_elec_cycle';
      deskewNs: number;
      vBusOverrideV?: number;
      feOverrideHz?: number;
      tStart?: number;
      tEnd?: number;
    }
  ): string {
    const mapSig = JSON.stringify(this.globalChannelMap);
    const chCount = Object.keys(tab.channels).length;
    const tS = params.tStart !== undefined && Number.isFinite(params.tStart) ? params.tStart.toExponential(6) : 'all';
    const tE = params.tEnd !== undefined && Number.isFinite(params.tEnd) ? params.tEnd.toExponential(6) : 'all';
    const cossVal = this.lastSharedCossEval?.eossAtRefUj;
    return [
      tab.id,
      getActiveLtspiceStepKey(tab),
      chCount,
      mapSig,
      params.gate,
      params.regime,
      tS,
      tE,
      params.deskewNs.toFixed(3),
      params.vBusOverrideV ?? '',
      params.feOverrideHz ?? '',
      this.sharedAutoZeroIds ? '1' : '0',
      this.sharedWindowMode,
      cossVal !== undefined && cossVal !== null && Number.isFinite(cossVal) ? cossVal.toFixed(4) : '',
    ].join('|');
  }

  private getActiveMosIds(tabKey?: 'loss' | 'soa' | 'dpt'): {
    side: 'high' | 'low';
    vgsId: string;
    vdsId: string;
    idsId: string;
  } {
    const preferred =
      tabKey && this.globalChannelMap.topology === 'half_bridge'
        ? this.tabInspectSide[tabKey]
        : undefined;
    return resolveActiveMosChannelIds(this.globalChannelMap, preferred);
  }

  private getTab1TempId(): string {
    return this.globalChannelMap.temp || '';
  }

  private getTab1PowerId(): string {
    return this.globalChannelMap.power || '';
  }

  private getTab1VoltId(): string {
    const useConst = (document.getElementById('thermUseConstVoltChk') as HTMLInputElement | null)?.checked ?? false;
    if (useConst) return '__const__';
    const active = this.getActiveMosIds();
    return active.vdsId || this.globalChannelMap.vbus || '';
  }

  private getTab1CurrId(): string {
    const useConst = (document.getElementById('thermUseConstCurrChk') as HTMLInputElement | null)?.checked ?? false;
    if (useConst) return '__const__';
    const active = this.getActiveMosIds();
    return active.idsId || this.globalChannelMap.iload || '';
  }

  private updateSharedCossCrossTabNotes(ev: SharedCossEvaluation): void {
    const lossEl = document.getElementById('thermLossSharedCossSummary');
    if (lossEl) {
      lossEl.textContent = ev.error
        ? `共享 Coss(V)/Eoss：配置待修正（${ev.error}）`
        : `共享 Coss(V)/Eoss：${ev.summaryText}`;
    }
    const dptEl = document.getElementById('dptSharedCossNote');
    if (dptEl) {
      dptEl.textContent = ev.error
        ? `共享 Coss(V)/Eoss：配置待修正`
        : `共享 Coss(V)/Eoss：${ev.summaryText}`;
    }
  }

  private loadSavedGlobalMapForTab(tab: TabState): GlobalChannelMapState | null {
    try {
      const raw = localStorage.getItem(ThermalWorkbenchController.GLOBAL_MAP_STORAGE_KEY);
      if (!raw) return null;
      const store = JSON.parse(raw) as Record<string, unknown>;
      const entry = store?.[tab.fileName];
      if (!entry || typeof entry !== 'object') return null;
      const migrated = migrateLegacyGlobalChannelMap(entry as any);
      // Validate saved channel IDs still exist in current tab (or match by name)
      const validIds = new Set(Object.keys(tab.channels));
      let matchedAny = false;
      for (const spec of ThermalWorkbenchController.GLOBAL_MAP_SPECS) {
        const val = migrated[spec.role];
        if (!val) continue;
        if (validIds.has(val)) {
          matchedAny = true;
        } else {
          migrated[spec.role] = '';
        }
      }
      return matchedAny ? migrated : null;
    } catch {
      return null;
    }
  }

  private saveGlobalMapForTab(tab: TabState): void {
    try {
      const raw = localStorage.getItem(ThermalWorkbenchController.GLOBAL_MAP_STORAGE_KEY);
      const store = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      store[tab.fileName] = this.globalChannelMap;
      localStorage.setItem(ThermalWorkbenchController.GLOBAL_MAP_STORAGE_KEY, JSON.stringify(store));
    } catch {
      // ignore storage quota errors
    }
  }

  private syncGlobalSelectElementsFromState(): void {
    this.isSyncingGlobalMap = true;
    try {
      for (const spec of ThermalWorkbenchController.GLOBAL_MAP_SPECS) {
        const el = document.getElementById(spec.selectId) as HTMLSelectElement | null;
        if (!el) continue;
        const val = this.globalChannelMap[spec.role] || '';
        const hasOpt = Array.from(el.options).some((o) => o.value === val);
        el.value = hasOpt ? val : '';
      }
    } finally {
      this.isSyncingGlobalMap = false;
    }
  }

  private getTopologyCacheKey(): string | null {
    const tab = this.app.getActiveTab();
    if (!tab) return null;
    return `${tab.id}::${getActiveLtspiceStepKey(tab)}::${JSON.stringify(this.globalChannelMap)}`;
  }

  private saveCurrentTopologyStateToCache(): void {
    const key = this.getTopologyCacheKey();
    if (!key) return;
    const hasAny = Boolean(
      this.lastUnifiedSnapshot?.valid ||
        this.lastMultiTempResult?.valid ||
        this.lastDptSnapshot?.valid ||
        this.lastDptResult?.valid ||
        this.lastWaveformLossResult?.valid ||
        this.lastSlProfile ||
        this.lastSoaResult
    );
    if (!hasAny) return;
    this.topologyStateCache.set(key, {
      lastUnifiedSnapshot: this.lastUnifiedSnapshot,
      lastMultiTempResult: this.lastMultiTempResult,
      lastFullRangeFingerprint: this.lastFullRangeFingerprint,
      lastDptSnapshot: this.lastDptSnapshot,
      lastDptResult: this.lastDptResult,
      lastDptScopeLabel: this.lastDptScopeLabel,
      lastWaveformLossResult: this.lastWaveformLossResult,
      lastWaveformLossNotice: this.lastWaveformLossNotice,
      selectedLossEventId: this.selectedLossEventId,
      lastSlProfile: this.lastSlProfile,
      lastSlIaExtract: this.lastSlIaExtract,
      lastSlModExtract: this.lastSlModExtract,
      lastDualGateDeadTime: this.lastDualGateDeadTime,
      slCalcEnabled: this.slCalcEnabled,
      lastSoaResult: this.lastSoaResult,
      lastSoaVdsChId: this.lastSoaVdsChId,
      dptSelectedOffEventId: this.dptSelectedOffEventId,
      dptSelectedOnEventId: this.dptSelectedOnEventId,
      tabInspectSide: { ...this.tabInspectSide },
    });
  }

  private setTopologyMode(topo: ThermalTopologyMode, userInitiated: boolean): void {
    if (userInitiated && topo === this.globalChannelMap.topology) {
      return;
    }

    // Snapshot previously calculated tabs & save current topology results before switching
    const prevCalculatedTabs = new Set<WorkbenchTabKey>(this.stepDirtyTabs);
    if (userInitiated) {
      if (this.lastDeconv) prevCalculatedTabs.add('deconv');
      if (this.lastMultiTempResult?.valid || this.lastWaveformLossResult?.valid || this.lastUnifiedSnapshot?.valid) {
        prevCalculatedTabs.add('loss');
      }
      if (this.lastSoaResult) prevCalculatedTabs.add('soa');
      if (this.lastDptResult?.valid || this.lastDptSnapshot?.valid) prevCalculatedTabs.add('dpt');
      if (this.slCalcEnabled || this.lastSlProfile || this.lastUnifiedSnapshot?.valid) {
        prevCalculatedTabs.add('foc');
      }
      this.saveCurrentTopologyStateToCache();
    }

    this.globalChannelMap.topology = topo;
    this.userOverrodeLossLibTopo = false;
    if (topo === 'low_side') {
      this.tabInspectSide = { loss: 'low', soa: 'low', dpt: 'low' };
    } else if (topo === 'high_side') {
      this.tabInspectSide = { loss: 'high', soa: 'high', dpt: 'high' };
    }
    this.updateTopologyButtonsAndGroups();
    this.syncLossBreakdownLibTopologyWithGlobal(true);

    if (!userInitiated) {
      this.updateGlobalMapSummary();
      return;
    }

    const tab = this.app.getActiveTab();
    if (tab) {
      this.saveGlobalMapForTab(tab);
    }

    const cacheKey = this.getTopologyCacheKey();
    const cached = cacheKey ? this.topologyStateCache.get(cacheKey) : undefined;
    if (cached) {
      this.lastUnifiedSnapshot = cached.lastUnifiedSnapshot;
      this.lastMultiTempResult = cached.lastMultiTempResult;
      this.lastFullRangeFingerprint = cached.lastFullRangeFingerprint;
      this.lastDptSnapshot = cached.lastDptSnapshot;
      this.lastDptResult = cached.lastDptResult;
      this.lastDptScopeLabel = cached.lastDptScopeLabel;
      this.lastWaveformLossResult = cached.lastWaveformLossResult;
      this.lastWaveformLossNotice = cached.lastWaveformLossNotice;
      this.selectedLossEventId = cached.selectedLossEventId;
      this.lastSlProfile = cached.lastSlProfile;
      this.lastSlIaExtract = cached.lastSlIaExtract;
      this.lastSlModExtract = cached.lastSlModExtract;
      this.lastDualGateDeadTime = cached.lastDualGateDeadTime;
      this.slCalcEnabled = cached.slCalcEnabled;
      this.lastSoaResult = cached.lastSoaResult;
      this.lastSoaVdsChId = cached.lastSoaVdsChId;
      this.dptSelectedOffEventId = cached.dptSelectedOffEventId;
      this.dptSelectedOnEventId = cached.dptSelectedOnEventId;
      if (topo === 'half_bridge') {
        this.tabInspectSide = { ...cached.tabInspectSide };
      }

      // Mark any tab that was calculated in the old topology but not yet present in this cached topology
      this.stepDirtyTabs.clear();
      if (prevCalculatedTabs.has('loss') && !(this.lastUnifiedSnapshot?.valid || this.lastWaveformLossResult?.valid)) {
        this.stepDirtyTabs.add('loss');
      }
      if (prevCalculatedTabs.has('foc') && !this.lastUnifiedSnapshot?.valid) {
        this.stepDirtyTabs.add('foc');
      }
      if (prevCalculatedTabs.has('dpt') && !this.lastDptResult?.valid) {
        this.stepDirtyTabs.add('dpt');
      }
      if (prevCalculatedTabs.has('soa') && !this.lastSoaResult) {
        this.stepDirtyTabs.add('soa');
      }

      this.updateTopologyButtonsAndGroups();
      this.syncLossBreakdownLibTopologyWithGlobal(true);
      this.updateGlobalMapSummary();
      this.updateLowestTempNotices();
      this.syncConstViInputsUI();

      // Re-render restored UI across tabs (sync event inspector strictly to active topology/side)
      this.renderLossMultiTempSummaryCard();
      this.syncLossInspectorFromUnifiedSnapshot();
      this.renderFocUnifiedSnapshotCard();
      this.populateDptEventPickers();
      if (this.lastUnifiedSnapshot?.valid) {
        this.syncSingleLegDisplayFromCachedSnapshot();
      } else {
        this.refreshSingleLegIdleOrStatusUI();
      }
      if (this.lastUnifiedSnapshot?.valid || this.lastWaveformLossResult?.valid) {
        this.generateLossBreakdownTempLib(true);
      } else {
        this.resetLossBreakdownLibPreview();
      }
      if (this.lastDptResult?.valid) {
        this.renderDptKpisAndStatus(this.lastDptResult);
        this.refreshDptAveragedPowerDisplays();
      } else {
        this.resetDptDisplay();
      }
      if (!this.lastSoaResult) {
        this.resetSoaDisplay();
      }

      // Auto-refresh active tab if it was calculated before switching and wasn't cached yet
      const refreshed = this.refreshDirtyTabIfNeeded(this.activeTab);
      if (!refreshed && this.activeTab === 'dpt' && !this.lastDptResult?.valid) {
        this.syncDptMeasuredParamsFromScope(false);
      }
      this.redrawActivePlots();
      return;
    }

    // No cached state yet for target topology: clear stale displays, carry dirty tabs forward, and auto-refresh active tab
    this.onGlobalMapChanged({ preserveCache: true, carryDirtyTabs: prevCalculatedTabs });
  }

  private updateTopologyButtonsAndGroups(): void {
    const topo = this.globalChannelMap.topology;
    document.querySelectorAll<HTMLButtonElement>('button[data-therm-topo]').forEach((btn) => {
      const active = btn.dataset.thermTopo === topo;
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      btn.className = active
        ? 'px-1.5 py-0.5 rounded-xs text-[10px] font-semibold bg-cyan-600 text-slate-950 cursor-pointer whitespace-nowrap'
        : 'px-1.5 py-0.5 rounded-xs text-[10px] text-fg-secondary hover:text-fg cursor-pointer whitespace-nowrap';
    });

    const highGroup = document.getElementById('thermMapHighGroup');
    const lowGroup = document.getElementById('thermMapLowGroup');
    const showHigh = topo !== 'low_side';
    const showLow = topo !== 'high_side';
    if (highGroup) {
      highGroup.classList.toggle('hidden', !showHigh);
      highGroup.classList.toggle('flex', showHigh);
      highGroup.classList.toggle('border-r', topo === 'half_bridge');
      highGroup.classList.toggle('pr-2', topo === 'half_bridge');
    }
    if (lowGroup) {
      lowGroup.classList.toggle('hidden', !showLow);
      lowGroup.classList.toggle('flex', showLow);
    }

    const isHalf = topo === 'half_bridge';
    (['loss', 'soa', 'dpt'] as const).forEach((tabKey) => {
      const num = tabKey === 'loss' ? '2' : tabKey === 'soa' ? '3' : '5';
      const wrap = document.getElementById(`tab${num}SideToggleWrap`);
      if (wrap) {
        wrap.classList.toggle('hidden', !isHalf);
        wrap.classList.toggle('inline-flex', isHalf);
      }
      if (tabKey === 'loss') {
        const slInspWrap = document.getElementById('slInspectorSideToggleWrap');
        if (slInspWrap) {
          slInspWrap.classList.toggle('hidden', !isHalf);
          slInspWrap.classList.toggle('inline-flex', isHalf);
        }
      }
      const curSide = this.tabInspectSide[tabKey];
      document.querySelectorAll<HTMLButtonElement>(`button[data-tab${num}-side]`).forEach((btn) => {
        const active = btn.dataset[`tab${num}Side`] === curSide;
        btn.className = active
          ? 'px-1.5 py-0 rounded-xs bg-cyan-600 text-slate-950 font-semibold text-[9.5px] cursor-pointer whitespace-nowrap'
          : 'px-1.5 py-0 rounded-xs text-fg-secondary hover:text-fg text-[9.5px] cursor-pointer whitespace-nowrap';
      });
    });
    this.syncLossBreakdownLibTopologyWithGlobal(false);
  }

  private openGlobalMapDrawer(): void {
    const row = document.getElementById('thermGlobalMapSelectsRow');
    const btn = document.getElementById('thermGlobalMapToggleBtn');
    const bar = document.getElementById('thermGlobalMapBar');
    if (row) row.classList.remove('hidden');
    if (btn) {
      btn.setAttribute('aria-expanded', 'true');
      btn.textContent = '收起映射 ▴';
    }
    bar?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  private autoMapGlobalChannels(): void {
    const tab = this.app.getActiveTab();
    if (!tab) {
      this.app.showToast('请先在示波器中加载波形后再执行一键映射。', 'warn');
      return;
    }
    const chs = getStepFilteredChannels(tab);
    if (chs.length === 0) {
      this.app.showToast('当前示波器标签页暂无可用波形通道。', 'warn');
      return;
    }

    // Refresh <select> option lists first in case waveforms were added/renamed since panel opened
    for (const spec of ThermalWorkbenchController.GLOBAL_MAP_SPECS) {
      const globalEl = document.getElementById(spec.selectId) as HTMLSelectElement | null;
      if (!globalEl) continue;
      const eligible = filterChannelsByPhysicalUnit(chs, spec.unit);
      globalEl.innerHTML = '';
      const unsetOpt = document.createElement('option');
      unsetOpt.value = '';
      unsetOpt.text = eligible.length > 0 ? '-- 未映射 --' : `-- 无${UNIT_KIND_LABEL_ZH[spec.unit]}通道 --`;
      globalEl.appendChild(unsetOpt);
      eligible.forEach((ch) => {
        const opt = document.createElement('option');
        opt.value = ch.id;
        opt.text = scopeChannelLabel(ch);
        globalEl.appendChild(opt);
      });
    }

    const matched = autoMatchGlobalChannelMap(chs);
    const curTopo = this.globalChannelMap.topology;
    const hasHigh = Boolean(matched.vhgs || matched.vhds || matched.ihds);
    const hasLow = Boolean(matched.vlgs || matched.vlds || matched.ilds);

    // Keep user's selected topology whenever that side has matches; otherwise adopt detected topology
    if (curTopo === 'low_side' && hasLow) {
      matched.topology = 'low_side';
    } else if (curTopo === 'high_side' && hasHigh) {
      matched.topology = 'high_side';
    } else if (curTopo === 'half_bridge' && (hasHigh || hasLow)) {
      matched.topology = 'half_bridge';
    } else if (!hasHigh && !hasLow) {
      matched.topology = curTopo;
    }

    this.globalChannelMap = matched;
    if (matched.topology === 'low_side') {
      this.tabInspectSide = { loss: 'low', soa: 'low', dpt: 'low' };
    } else if (matched.topology === 'high_side') {
      this.tabInspectSide = { loss: 'high', soa: 'high', dpt: 'high' };
    }

    this.syncGlobalSelectElementsFromState();
    this.onGlobalMapChanged();

    const roleLabelMap: Array<[keyof Omit<GlobalChannelMapState, 'topology'>, string]> = [
      ['vhgs', 'VHgs'],
      ['vhds', 'VHds'],
      ['ihds', 'IHds'],
      ['vlgs', 'VLgs'],
      ['vlds', 'VLds'],
      ['ilds', 'ILds'],
      ['vbus', 'Vbus'],
      ['iload', 'Iload'],
      ['ia', 'IA'],
      ['ib', 'Ib'],
      ['ic', 'Ic'],
      ['hall1', 'Hall1'],
      ['hall2', 'Hall2'],
      ['hall3', 'Hall3'],
      ['rotor_angle', 'θe'],
      ['temp', 'T'],
      ['power', 'P'],
    ];
    const matchedLabels = roleLabelMap
      .filter(([role]) => Boolean(this.globalChannelMap[role]))
      .map(([, label]) => label);

    if (matchedLabels.length > 0) {
      const preview = matchedLabels.length > 8 ? `${matchedLabels.slice(0, 8).join(' / ')} 等` : matchedLabels.join(' / ');
      this.app.showToast(`一键映射完成：已匹配 ${matchedLabels.length} 个通道（${preview}）`, 'info');
    } else {
      this.openGlobalMapDrawer();
      this.app.showToast('未识别到标准命名通道（如 Vgs / Vds / Ids / Vbus / IA），请展开手动选择。', 'warn');
    }
  }

  private onGlobalMapChanged(opts?: {
    preserveCache?: boolean;
    carryDirtyTabs?: Set<WorkbenchTabKey>;
  }): void {
    const tab = this.app.getActiveTab();
    if (tab) {
      this.saveGlobalMapForTab(tab);
    }

    // Record previously calculated tabs before wiping stale state so manual channel or topology changes auto-refresh smoothly
    const prevCalculated = new Set<WorkbenchTabKey>(opts?.carryDirtyTabs ?? this.stepDirtyTabs);
    if (!opts?.carryDirtyTabs) {
      if (this.lastMultiTempResult?.valid || this.lastWaveformLossResult?.valid || this.lastUnifiedSnapshot?.valid) {
        prevCalculated.add('loss');
      }
      if (this.lastSoaResult) prevCalculated.add('soa');
      if (this.lastDptResult?.valid || this.lastDptSnapshot?.valid) prevCalculated.add('dpt');
      if (this.slCalcEnabled || this.lastSlProfile || this.lastUnifiedSnapshot?.valid) {
        prevCalculated.add('foc');
      }
    }

    if (!opts?.preserveCache) {
      this.topologyStateCache.clear();
    }
    this.stepDirtyTabs.clear();
    for (const tk of prevCalculated) {
      if (tk !== 'deconv') this.stepDirtyTabs.add(tk);
    }

    this.lastUnifiedSnapshot = null;
    this.lastMultiTempResult = null;
    this.lastFullRangeFingerprint = '';
    this.lastDptSnapshot = null;
    this.lastDptScopeLabel = '';
    this.lastWaveformLossResult = null;
    this.selectedLossEventId = null;
    this.lastSlProfile = null;
    this.lastSlIaExtract = null;
    this.lastSlModExtract = null;
    this.lastDualGateDeadTime = null;
    this.dptSelectedOffEventId = null;
    this.dptSelectedOnEventId = null;
    this.slCalcEnabled = false;
    this.userOverrodeLossLibTopo = false;

    this.resetDptDisplay();
    this.resetSoaDisplay();
    this.resetLossBreakdownLibPreview();
    this.renderFocUnifiedSnapshotCard();
    this.renderLossMultiTempSummaryCard();
    this.renderLossEventInspector();
    this.populateDptEventPickers();
    this.updateLowestTempNotices();
    this.updateTopologyButtonsAndGroups();
    this.syncLossBreakdownLibTopologyWithGlobal(true);
    this.updateGlobalMapSummary();
    this.syncConstViInputsUI();

    if (!this.userSetPathMode && tab) {
      const tId = this.getTab1TempId();
      const tCh = tId ? tab.channels[tId] : undefined;
      const pathSel = document.getElementById('thermPathModeSelect') as HTMLSelectElement | null;
      if (tCh && pathSel) {
        const looksLikePadOrPcb = /pcb|pad|board|ntc|case|tc|surf|焊盘|板温/i.test(`${tCh.name}`);
        pathSel.value = looksLikePadOrPcb ? 'pad_ambient' : 'junction_ambient';
        this.syncThermalPathUI();
      }
    }
    const pMode = (document.getElementById('thermPowerModeSelect') as HTMLSelectElement | null)?.value;
    if (pMode === 'auto_vi') {
      this.computeAndApplyViPower(false);
    } else if (pMode === 'power_ch') {
      this.readAndApplyPowerChannel(false);
    }

    // Immediately auto-refresh active tab if it was previously calculated; otherwise show clean idle/synced state
    const refreshed = this.refreshDirtyTabIfNeeded(this.activeTab);
    if (!refreshed) {
      if (this.activeTab === 'dpt') {
        this.syncDptMeasuredParamsFromScope(false);
      }
      this.refreshSingleLegIdleOrStatusUI();
    }
    this.redrawActivePlots();
  }

  private populateChannelSelectors(skipDptSync: boolean = false): void {
    const tab = this.app.getActiveTab();
    if (!tab) {
      this.lastPopulatedTabId = null;
      this.globalChannelMap = createEmptyGlobalChannelMap('high_side');
      for (const spec of ThermalWorkbenchController.GLOBAL_MAP_SPECS) {
        const el = document.getElementById(spec.selectId) as HTMLSelectElement | null;
        if (el) el.innerHTML = '<option value="">无可用通道</option>';
      }
      this.updateTopologyButtonsAndGroups();
      this.syncConstViInputsUI();
      this.refreshEmptyStateGuards(false);
      this.updateGlobalMapSummary();
      this.refreshSingleLegIdleOrStatusUI();
      return;
    }

    const sameTab = this.lastPopulatedTabId === tab.id;
    this.lastPopulatedTabId = tab.id;
    if (!sameTab) {
      this.dptFieldManualOverride = { fsw: false, duty: false, deadTime: false, vbus: false, vsd: false };
      this.slManualOverride = { vbus: false, fe: false, mod: false };
      this.slCalcEnabled = false;
      this.lastMultiTempResult = null;
      this.lastSlProfile = null;
      this.lastFullRangeFingerprint = '';
    }
    const chs = getStepFilteredChannels(tab);

    // Populate all canonical global mapping <select> controls (strictly filtered by physical unit & active LTspice step)
    for (const spec of ThermalWorkbenchController.GLOBAL_MAP_SPECS) {
      const globalEl = document.getElementById(spec.selectId) as HTMLSelectElement | null;
      if (!globalEl) continue;
      const eligible = filterChannelsByPhysicalUnit(chs, spec.unit);
      globalEl.innerHTML = '';
      const unsetOpt = document.createElement('option');
      unsetOpt.value = '';
      unsetOpt.text = eligible.length > 0 ? '-- 未映射 --' : `-- 无${UNIT_KIND_LABEL_ZH[spec.unit]}通道 --`;
      globalEl.appendChild(unsetOpt);
      eligible.forEach((ch) => {
        const opt = document.createElement('option');
        opt.value = ch.id;
        opt.text = scopeChannelLabel(ch);
        globalEl.appendChild(opt);
      });
    }

    const audit = document.getElementById('thermMosAudit');
    if (audit) {
      audit.textContent = tab.mosLossAudit ?? '';
      audit.hidden = !tab.mosLossAudit;
    }

    // Resolve global channel map: remap valid mapping to active step on same tab; otherwise restore saved or auto-match
    if (sameTab) {
      const validIds = new Set(chs.map((c) => c.id));
      let hasAnyMapped = false;
      for (const spec of ThermalWorkbenchController.GLOBAL_MAP_SPECS) {
        const cur = this.globalChannelMap[spec.role];
        if (!cur) continue;
        if (validIds.has(cur)) {
          hasAnyMapped = true;
          continue;
        }
        const remapped = remapChannelIdForStep(tab, cur, { fallbackToFirst: false });
        if (remapped && validIds.has(remapped)) {
          this.globalChannelMap[spec.role] = remapped;
          hasAnyMapped = true;
        } else {
          this.globalChannelMap[spec.role] = '';
        }
      }
      // If waveforms were added to an initially unmapped tab, auto-match while preserving current topology when possible
      if (!hasAnyMapped && chs.length > 0) {
        const curTopo = this.globalChannelMap.topology;
        const fresh = autoMatchGlobalChannelMap(chs);
        const hasHigh = Boolean(fresh.vhgs || fresh.vhds || fresh.ihds);
        const hasLow = Boolean(fresh.vlgs || fresh.vlds || fresh.ilds);
        if (curTopo === 'low_side' && hasLow) fresh.topology = 'low_side';
        else if (curTopo === 'high_side' && hasHigh) fresh.topology = 'high_side';
        else if (curTopo === 'half_bridge' && (hasHigh || hasLow)) fresh.topology = 'half_bridge';
        else if (!hasHigh && !hasLow) fresh.topology = curTopo;
        this.globalChannelMap = fresh;
      }
    } else {
      const saved = this.loadSavedGlobalMapForTab(tab);
      if (saved) {
        const validIds = new Set(chs.map((c) => c.id));
        const remappedSaved = { ...saved };
        for (const spec of ThermalWorkbenchController.GLOBAL_MAP_SPECS) {
          const cur = remappedSaved[spec.role];
          if (cur && !validIds.has(cur)) {
            const remapped = remapChannelIdForStep(tab, cur, { fallbackToFirst: false });
            remappedSaved[spec.role] = remapped && validIds.has(remapped) ? remapped : '';
          }
        }
        this.globalChannelMap = remappedSaved;
      } else {
        this.globalChannelMap = autoMatchGlobalChannelMap(chs);
        if (tab.mosSignalPrefix) {
          const prefix=tab.mosSignalPrefix;
          const ch=(s:string)=>chs.some(c=>c.id===prefix+s)?prefix+s:'';
          const six=!!ch('vgs_ah');
          const hs=six?'ah':'hs', ls=six?'al':'ls';
          if(ch('vgs_'+hs)) this.globalChannelMap={
            ...createEmptyGlobalChannelMap(ch('vgs_'+ls)?'half_bridge':'high_side'),
            vhgs:ch('vgs_'+hs),vhds:ch('vds_'+hs),ihds:ch('id_'+hs),
            vlgs:ch('vgs_'+ls),vlds:ch('vds_'+ls),ilds:ch('id_'+ls),
            ia:ch('i_load_a'),ib:ch('i_load_b'),ic:ch('i_load_c'),iload:ch('i_load'),
          };
        }
      }
      if (this.globalChannelMap.topology === 'low_side' ||
          (this.globalChannelMap.topology === 'half_bridge' && tab.mosSide === 'LOW_SIDE')) {
        this.tabInspectSide = { loss: 'low', soa: 'low', dpt: 'low' };
      } else {
        this.tabInspectSide = { loss: 'high', soa: 'high', dpt: 'high' };
      }
    }

    this.syncGlobalSelectElementsFromState();
    this.updateTopologyButtonsAndGroups();

    // Smart auto-detection of Thermal Path (PCB/Pad vs Junction) & Power Source (Auto V*I vs Power Ch)
    if (!this.userSetPathMode) {
      const tId = this.getTab1TempId();
      const tCh = tId ? tab.channels[tId] : undefined;
      const pathSel = document.getElementById('thermPathModeSelect') as HTMLSelectElement | null;
      if (tCh && pathSel) {
        const looksLikePadOrPcb = /pcb|pad|board|ntc|case|tc|surf|焊盘|板温/i.test(`${tCh.name}`);
        pathSel.value = looksLikePadOrPcb ? 'pad_ambient' : 'junction_ambient';
      }
    }
    this.syncThermalPathUI();

    if (!this.userSetPowerMode) {
      const hasPower = chs.some((c) => isChannelUnitCompatible(c, 'power'));
      const hasV = chs.some((c) => isChannelUnitCompatible(c, 'voltage'));
      const hasI = chs.some((c) => isChannelUnitCompatible(c, 'current'));
      const pModeSel = document.getElementById('thermPowerModeSelect') as HTMLSelectElement | null;
      if (pModeSel) {
        if ((hasV || hasI) && !hasPower) pModeSel.value = 'auto_vi';
        else if (hasPower) pModeSel.value = 'power_ch';
        else if (hasV || hasI) pModeSel.value = 'auto_vi';
        else pModeSel.value = 'manual';
      }
    }
    this.syncPowerSourceUI(true);

    this.refreshEmptyStateGuards(chs.length > 0);
    this.updateGlobalMapSummary();
    if (!skipDptSync && this.activeTab === 'dpt') {
      this.syncDptMeasuredParamsFromScope(false);
    }
  }

  private refreshEmptyStateGuards(hasChannels: boolean): void {
    const guardedButtons: Array<{ id: string; defaultTitle: string }> = [
      { id: 'thermRunDeconvBtn', defaultTitle: '执行热阻抗反演与 Foster/Cauer 转换' },
      { id: 'thermRunLossBtn', defaultTitle: '运行 Deskew、Eoss 剥离与闭环 Tj(t) 仿真' },
      { id: 'thermRunSoaBtn', defaultTitle: '运行 Dynamic SOA 安全边界评估' },
      { id: 'dptRunBtn', defaultTitle: '执行双脉冲 DPT 开关损耗提取' },
    ];
    for (const item of guardedButtons) {
      const btn = document.getElementById(item.id) as HTMLButtonElement | null;
      if (!btn) continue;
      btn.disabled = !hasChannels;
      btn.classList.toggle('opacity-45', !hasChannels);
      btn.classList.toggle('cursor-not-allowed', !hasChannels);
      btn.title = hasChannels
        ? item.defaultTitle
        : '示波器暂无已加载波形：请先导入波形文件，或点击顶部“载入热阻+开关演示数据”';
    }
  }

  private updateGlobalMapSummary(): void {
    const summaryEl = document.getElementById('thermGlobalMapSummary');
    const tab = this.app.getActiveTab();
    const topo = this.globalChannelMap.topology;
    const topoZh = topo === 'half_bridge' ? '半桥' : topo === 'low_side' ? '下管' : '上管';

    const setText = (id: string, txt: string) => {
      const el = document.getElementById(id);
      if (el) el.textContent = txt;
    };

    if (!tab || tab.drawOrder.length === 0) {
      if (summaryEl) {
        summaryEl.textContent = '未加载示波器波形 · 可点击顶部“载入热阻+开关演示数据”或切至 4. 单桥臂功耗';
      }
      setText('tab1ChannelSummaryText', '复用全局映射：待加载示波器波形');
      setText('thermVoltMappedLabel', 'V: 未映射');
      setText('thermCurrMappedLabel', 'I: 未映射');
      setText('thermPowerMappedLabel', 'Power 通道：未映射');
      setText('tab2ChannelSummaryText', '复用全局映射：待加载示波器波形');
      setText('tab3ChannelSummaryText', '复用全局映射：待加载示波器波形');
      setText('tab4ChannelSummaryText', `拓扑 ${topoZh} · 待加载示波器波形（可直接使用参数建模或载入温扫示例）`);
      setText('tab5ChannelSummaryText', '复用全局映射：待加载示波器波形');
      return;
    }

    const chName = (id: string) => (id && tab.channels[id] ? tab.channels[id].name : '');
    const m = this.globalChannelMap;

    const topParts: string[] = [];
    if (topo !== 'low_side') {
      if (chName(m.vhgs)) topParts.push(`VHgs=${chName(m.vhgs)}`);
      if (chName(m.vhds)) topParts.push(`VHds=${chName(m.vhds)}`);
      if (chName(m.ihds)) topParts.push(`IHds=${chName(m.ihds)}`);
    }
    if (topo !== 'high_side') {
      if (chName(m.vlgs)) topParts.push(`VLgs=${chName(m.vlgs)}`);
      if (chName(m.vlds)) topParts.push(`VLds=${chName(m.vlds)}`);
      if (chName(m.ilds)) topParts.push(`ILds=${chName(m.ilds)}`);
    }
    if (chName(m.vbus)) topParts.push(`Vbus=${chName(m.vbus)}`);
    if (chName(m.ia)) topParts.push(`Ia=${chName(m.ia)}`);
    if (chName(m.temp)) topParts.push(`T=${chName(m.temp)}`);
    if (chName(m.power)) topParts.push(`P=${chName(m.power)}`);

    if (summaryEl) {
      summaryEl.textContent =
        topParts.length > 0
          ? `${topParts.join(' · ')} (${tab.drawOrder.length} 通道)`
          : `${topoZh} 模式 · 已加载 ${tab.drawOrder.length} 通道（请展开映射指定通道）`;
    }

    // Tab 1 read-only summary
    const tName = chName(this.getTab1TempId());
    const vRawId = this.getTab1VoltId();
    const iRawId = this.getTab1CurrId();
    const vName = vRawId === '__const__' ? '恒定 V' : chName(vRawId);
    const iName = iRawId === '__const__' ? '恒定 I' : chName(iRawId);
    const pName = chName(this.getTab1PowerId());
    setText(
      'tab1ChannelSummaryText',
      `T=${tName || '未映射'} · V=${vName || '未映射'} · I=${iName || '未映射'}${pName ? ` · P=${pName}` : ''}`
    );
    setText('thermVoltMappedLabel', `V: ${vName || '未映射'}`);
    setText('thermCurrMappedLabel', `I: ${iName || '未映射'}`);
    setText('thermPowerMappedLabel', `Power 通道：${pName || '未映射（请在顶部全局映射指定 P）'}`);

    // Tab 2 Loss read-only summary
    const lossIds = this.getActiveMosIds('loss');
    const lossSideTag = lossIds.side === 'low' ? '下管' : '上管';
    setText(
      'tab2ChannelSummaryText',
      `${lossSideTag} · Vds=${chName(lossIds.vdsId) || '未映射'} · Ids=${chName(lossIds.idsId) || '未映射'} · Vgs=${chName(lossIds.vgsId) || '无'}${pName ? ` · P=${pName}` : ''}`
    );

    // Tab 3 SOA read-only summary
    const soaIds = this.getActiveMosIds('soa');
    const soaSideTag = soaIds.side === 'low' ? '下管' : '上管';
    setText(
      'tab3ChannelSummaryText',
      `${soaSideTag} · Vds=${chName(soaIds.vdsId) || '未映射'} · Ids=${chName(soaIds.idsId) || '未映射'}`
    );

    // Tab 4 Single-Leg read-only summary
    const tab4Parts: string[] = [topoZh];
    if (topo !== 'low_side') {
      const hs = [chName(m.vhgs), chName(m.vhds), chName(m.ihds)].filter(Boolean).join('/');
      if (hs) tab4Parts.push(`HS[${hs}]`);
    }
    if (topo !== 'high_side') {
      const ls = [chName(m.vlgs), chName(m.vlds), chName(m.ilds)].filter(Boolean).join('/');
      if (ls) tab4Parts.push(`LS[${ls}]`);
    }
    const ph = [chName(m.ia), chName(m.ib), chName(m.ic)].filter(Boolean);
    if (ph.length > 0) tab4Parts.push(`相电流(${ph.join(',')})`);
    if (chName(m.hall1) || chName(m.hall2) || chName(m.hall3)) tab4Parts.push('Hall已映射');
    if (chName(m.rotor_angle)) tab4Parts.push(`θe=${chName(m.rotor_angle)}`);
    setText('tab4ChannelSummaryText', tab4Parts.join(' · '));

    // Tab 5 DPT read-only summary
    const dptIds = this.getActiveMosIds('dpt');
    const dptSideTag = dptIds.side === 'low' ? '下管' : '上管';
    setText(
      'tab5ChannelSummaryText',
      `${dptSideTag} · Vgs=${chName(dptIds.vgsId) || '未映射'} · Vds=${chName(dptIds.vdsId) || '未映射'} · Ids=${chName(dptIds.idsId) || '未映射'}`
    );
  }

  private updateThermalTabBadges(): void {
    const badge = document.getElementById('thermTabBadgeFoc');
    if (!badge) return;
    if (this.activeFocHandoffNote) {
      badge.textContent = 'Dyno';
      badge.className = 'ml-1 inline-block align-middle rounded-xs border px-1 text-[9.5px] font-mono wvp-alert-info';
      badge.title = '已接入来自 FOC 测功台的恒定工况交接数据';
    } else {
      badge.textContent = '';
      badge.className = 'hidden';
      badge.title = '';
    }
  }

  private syncDockHint(): void {
    const hint = document.getElementById('thermDockHintText');
    if (!hint) return;
    hint.textContent = '全屏工作区模式 · 可通过顶部菜单在 示波器 / FOC 测功台 / MOS 选型台 / MOS 热损耗 间随时切换';
  }

  private enterCursorPickMode(): void {
    const modal = document.getElementById('thermalModal');
    if (!modal || this.cursorPickActive) return;
    if (!this.app.getActiveTab()?.drawOrder.length) {
      this.app.showToast('请先在示波器中打开波形。', 'warn');
      return;
    }
    this.scopeFieldBinder.closePopover();
    this.cursorPickActive = true;
    window.dispatchEvent(new CustomEvent('wvp-switch-workspace', { detail: { target: 'scope' } }));
    if (!this.scopeCursorPicker.start(tab => {
      this.cursorPickActive = false;
      window.dispatchEvent(new CustomEvent('wvp-switch-workspace', { detail: { target: 'thermal', skipEnsureOpen: true } }));
      modal.classList.remove('hidden', 'wvp-thermal-minimized');
      modal.style.display = 'flex';
      if (tab) {
        const gateIds: Record<WorkbenchTabKey, string> = {
          deconv: 'thermGateSelect', loss: 'slGateSelect', soa: 'thermSoaGateSelect',
          foc: 'slGateSelect', dpt: 'slGateSelect', multisource: 'slGateSelect',
        };
        const gate = document.getElementById(gateIds[this.activeTab]) as HTMLSelectElement | null;
        if (gate) {
          gate.value = 'cursors';
          gate.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      this.scopeFieldBinder.refreshAllStatuses();
      requestAnimationFrame(() => this.redrawActivePlots());
    })) {
      this.cursorPickActive = false;
      window.dispatchEvent(new CustomEvent('wvp-switch-workspace', { detail: { target: 'thermal', skipEnsureOpen: true } }));
      modal.classList.remove('hidden', 'wvp-thermal-minimized');
      modal.style.display = 'flex';
      this.app.showToast('请先打开波形。', 'warn');
    }
  }

  public switchFocAnalysisMode(mode: 'steady' | 'transient' | 'stall' | 'mission' | 'derating'): void {
    this.focAnalysisMode = mode;
    const bar = document.getElementById('focAnalysisTypeBar');
    bar?.querySelectorAll<HTMLButtonElement>('button[data-foc-analysis-mode]').forEach((btn) => {
      const m = btn.dataset.focAnalysisMode;
      btn.setAttribute('aria-selected', m === mode ? 'true' : 'false');
    });
    document.querySelectorAll<HTMLElement>('#thermalPanelFoc [data-foc-mode-panel]').forEach((panel) => {
      panel.classList.toggle('hidden', panel.dataset.focModePanel !== mode);
    });
    const modeToCanvas: Record<typeof mode, FocCanvasMode> = {
      steady: this.focCanvasMode === 'sweep' ? 'sweep' : 'tj',
      transient: this.focCanvasMode === 'sweep' ? 'sweep' : 'tj',
      stall: 'stall',
      mission: 'mission',
      derating: 'derating',
    };
    this.focCanvasMode = modeToCanvas[mode];
    this.syncFocViewButtons();
    if (this.activeTab === 'foc') {
      requestAnimationFrame(() => this.drawFocCanvas());
    }
  }

  private updateFocDataFlowBar(): void {
    this.updateThermalTabBadges();
    const thermEl = document.getElementById('focFlowThermalStatus');
    const swEl = document.getElementById('focFlowSwStatus');
    const rdsEl = document.getElementById('focFlowRdsStatus');
    const provEl = document.getElementById('focProvenanceBadge');
    const rdsConfirmed = (document.getElementById('focRdsConfirmedChk') as HTMLInputElement | null)?.checked ?? false;
    const eswRaw = (document.getElementById('focEswInput') as HTMLInputElement | null)?.value?.trim() || '';

    if (thermEl) {
      if (this.focModelSource === 'tab1_extracted') {
        thermEl.textContent = `✓ 热网络: Tab 1 反演 (${this.activeCauerStages.length}阶)`;
        thermEl.className = 'wvp-text-ok';
      } else if (this.focModelSource === 'default_demo') {
        thermEl.textContent = 'ℹ 热网络: Demo 默认模型';
        thermEl.className = 'wvp-text-info';
      } else {
        thermEl.textContent = '⚠ 热网络: 软件回退';
        thermEl.className = 'wvp-text-warn';
      }
    }
    if (swEl) {
      if (this.useDptMatrixInFoc && this.dptMatrix.length > 0) {
        swEl.textContent = `✓ 开关能量: 4D DPT LUT (${this.dptMatrix.length}点)`;
        swEl.className = 'wvp-text-ok';
      } else if (eswRaw) {
        swEl.textContent = `✓ 开关能量: 单点 Esw (${eswRaw}µJ)`;
        swEl.className = 'wvp-text-info';
      } else {
        swEl.textContent = '⚠ 开关能量: 未填 (计为 0)';
        swEl.className = 'wvp-text-warn';
      }
    }
    if (rdsEl) {
      if (rdsConfirmed) {
        rdsEl.textContent = '✓ Rds25: 已核对';
        rdsEl.className = 'wvp-text-ok';
      } else {
        rdsEl.textContent = '✗ Rds25: 未核对';
        rdsEl.className = 'wvp-text-warn';
      }
    }
    // Note: #focProvenanceBadge is owned by SingleLegDomController (waveform-calibrated vs estimated leg split)
    void provEl;
  }

  private renderFocHandoffBanner(visible: boolean, detailText?: string): void {
    const banner = document.getElementById('focHandoffBanner');
    const detail = document.getElementById('focHandoffDetail');
    if (banner) banner.classList.toggle('hidden', !visible);
    if (detail && detailText) detail.textContent = detailText;
  }

  private applyHandoffHighlight(fieldIds: string[]): void {
    for (const id of fieldIds) {
      const el = document.getElementById(id);
      if (!el) continue;
      el.classList.remove('wvp-handoff-highlight');
      void (el as HTMLElement).offsetWidth;
      el.classList.add('wvp-handoff-highlight');
      setTimeout(() => el.classList.remove('wvp-handoff-highlight'), 2300);
    }
  }

  private syncThermalPathUI(): void {
    const pathMode = ((document.getElementById('thermPathModeSelect') as HTMLSelectElement)?.value || 'junction_ambient') as ThermalPathMode;
    const spreadWrap = document.getElementById('thermPadSpreadWrap');
    const spreadInp = document.getElementById('thermPadSpreadInput') as HTMLInputElement | null;
    if (spreadWrap) spreadWrap.classList.toggle('opacity-50', pathMode !== 'pad_ambient');
    if (spreadInp) spreadInp.disabled = pathMode !== 'pad_ambient';

    const rthLabel = document.getElementById('thermStatRthLabel');
    const spiceTitle = document.getElementById('thermSpiceTitle');
    if (rthLabel && !this.lastDeconv) {
      rthLabel.innerText = pathMode === 'pad_ambient' ? 'Rth,pad-a (焊盘→环境)' : 'Rth Total';
    }
    if (spiceTitle && !this.lastDeconv) {
      spiceTitle.innerText =
        pathMode === 'pad_ambient' ? 'LTspice .subckt PAD_THERM (PAD → TAMB)' : 'LTspice .subckt MOS_THERM';
    }
  }

  private syncLossPathLabels(pathMode: ThermalPathMode): void {
    const isPad = pathMode === 'pad_ambient';
    const maxLbl = document.getElementById('thermLossTjMaxLabel');
    const deltaLbl = document.getElementById('thermLossDeltaTjLabel');
    const titleEl = document.getElementById('thermLossPlotTitle');
    const legendEl = document.getElementById('thermLossTjLegend');
    const isFallback = this.focModelSource === 'fallback_default';
    if (maxLbl) maxLbl.innerText = isPad ? (isFallback ? 'Tpad* Max（回退估算）' : 'Tpad Max (Equiv)') : isFallback ? 'Tj* Max（回退估算）' : 'Tj Max';
    if (deltaLbl) deltaLbl.innerText = isPad ? (isFallback ? 'ΔTpad* Peak（回退估算）' : 'ΔTpad Peak') : isFallback ? 'ΔTj* Peak（回退估算）' : 'ΔTj Peak';
    if (titleEl) {
      titleEl.innerText = isPad
        ? 'Stripped Switching Power P_loss(t) & Pad-Equivalent Temp Tpad(t)'
        : 'Stripped Switching Power P_loss(t) & Closed-Loop Junction Temp Tj(t)';
    }
    if (legendEl) legendEl.innerText = isPad ? '■ Tpad (°C)' : isFallback ? '■ Tj*（回退假设，非器件实测）' : '■ Tj (°C)';
    if (titleEl && isFallback && !isPad) titleEl.title = '当前使用软件回退 Cauer 网络，不对应特定 MOSFET；输出 Tj* 仅用于算法连通性/演示，不可用于器件热设计或 SOA 定型。';
    else if (titleEl) titleEl.title = isPad ? '焊盘到环境的等效热网络，输出为 Tpad，不是真实芯片结温。' : '基于已导入/反演热网络的结温估算；仍需器件数据与实测验证。';
  }

  private resolveQuickMeasOverride(slot: 'volt' | 'curr', tab: TabState | null, channelId: string) {
    const override = this.quickMeasOverrides[slot];
    if (override && (override.tabId !== tab?.id || override.channelId !== channelId || !tab.channels[channelId])) {
      this.quickMeasOverrides[slot] = null;
    }
    return this.quickMeasOverrides[slot];
  }

  private syncQuickMeasButtonUI(slot: 'volt' | 'curr'): void {
    const isVolt = slot === 'volt';
    const tab = this.app.getActiveTab();
    const chId = isVolt ? this.getTab1VoltId() : this.getTab1CurrId();
    const override = this.resolveQuickMeasOverride(slot, tab, chId);
    const btn = document.getElementById(isVolt ? 'thermVoltQuickMeasBtn' : 'thermCurrQuickMeasBtn') as HTMLButtonElement | null;
    const note = document.getElementById(isVolt ? 'thermVoltSourceNote' : 'thermCurrSourceNote');
    if (btn) {
      btn.disabled = !tab?.channels[chId];
      btn.classList.toggle('is-selected', Boolean(override));
      btn.setAttribute('data-tooltip', override?.source || '查看统计量');
      refreshDelayedTooltipIfVisible(btn);
    }
    if (note) {
      note.textContent = override
        ? '恒定 ' + formatQuickStatValue(override.value, isVolt ? 'V' : 'A') + ' · ' + SCOPE_STAT_SHORT[override.metric]
        : tab?.channels[chId] ? '使用波形' : '';
      note.title = override?.source || '';
      note.hidden = !note.textContent;
    }
    const restore = document.getElementById('thermRestoreWavePowerBtn');
    const mode = (document.getElementById('thermPowerModeSelect') as HTMLSelectElement)?.value;
    if (restore) restore.hidden = mode !== 'auto_vi' || !Object.values(this.quickMeasOverrides).some(Boolean);
  }

  private syncConstViInputsUI(): void {
    const vSel = this.getTab1VoltId();
    const iSel = this.getTab1CurrId();
    const vConstWrap = document.getElementById('thermConstVoltWrap');
    const iConstWrap = document.getElementById('thermConstCurrWrap');
    vConstWrap?.classList.toggle('hidden', vSel !== '__const__');
    iConstWrap?.classList.toggle('hidden', iSel !== '__const__');

    this.syncQuickMeasButtonUI('volt');
    this.syncQuickMeasButtonUI('curr');
  }

  private hideQuickMeasurePopover(): void {
    document.getElementById('wvpThermalQuickMeasPopover')?.remove();
  }

  private openChannelQuickMeasurePopover(
    anchorBtn: HTMLElement,
    channelId: string,
    slot: 'volt' | 'curr'
  ): void {
    const existing = document.getElementById('wvpThermalQuickMeasPopover');
    if (existing && existing.dataset.anchorId === anchorBtn.id) {
      existing.remove();
      return;
    }
    this.hideQuickMeasurePopover();

    const tab = this.app.getActiveTab();
    if (!tab || !channelId || channelId === '__const__' || !tab.channels[channelId]) return;
    const gate = ((document.getElementById('thermGateSelect') as HTMLSelectElement | null)?.value || 'entire') as
      | 'entire'
      | 'view'
      | 'cursors';
    const stats = computeScopeChannelQuickStats(tab, channelId, gate);
    const gateLabel = gate === 'cursors' ? '光标区间' : gate === 'view' ? '视口' : '整段';
    const active = this.resolveQuickMeasOverride(slot, tab, channelId);
    const quantity = slot === 'volt' ? 'V' : 'I';
    const unit = slot === 'volt' ? 'V' : 'A';
    const kind = slot === 'volt' ? 'voltage' : 'current';
    const pop = document.createElement('div');
    pop.id = 'wvpThermalQuickMeasPopover';
    pop.dataset.anchorId = anchorBtn.id;
    pop.className = 'wvp-quick-meas-popover';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', '选择恒定 ' + quantity);

    const cards = stats.valid
      ? SCOPE_QUICK_METRICS.map(metric => {
          const label = escapeHtml(SCOPE_STAT_SHORT[metric]);
          const value = escapeHtml(formatQuickStatValue(pickScopeStatValue(stats, metric), stats.unit));
          return '<button type="button" data-qm-metric="' + metric + '" aria-pressed="false" class="wvp-quick-meas-option">' +
            '<span class="block text-fg-muted">' + label + '</span><strong class="font-mono">' + value + '</strong></button>';
        }).join('')
      : '<span class="text-fg-muted">' + escapeHtml(stats.error || '区间无有效数据') + '</span>';

    pop.innerHTML =
      '<div class="flex items-start justify-between gap-2 border-b border-line pb-1.5">' +
        '<div class="min-w-0"><div class="font-semibold truncate text-fg" title="' + escapeHtml(stats.channelName) + '">' +
        escapeHtml(stats.channelName) + '</div><div class="wvp-scope-source">' + gateLabel +
        (stats.valid ? ' · ' + escapeHtml(formatTimeRangeSummary(stats.timeStart, stats.timeEnd)) : '') + '</div></div>' +
        '<button type="button" class="wvp-scope-icon-btn wvp-qm-close" aria-label="关闭统计">✕</button></div>' +
      '<div class="wvp-quick-stat-grid my-2">' + cards + '</div>' +
      '<div class="flex flex-wrap items-center justify-end gap-2">' +
        (active ? '<button type="button" class="wvp-btn rounded px-2 py-1 wvp-qm-clear">恢复此通道波形</button>' : '') +
        '<button type="button" data-qm-confirm class="dyno-btn-primary rounded-xs px-2 py-1 text-[11px]" disabled>设为恒定 ' + quantity + '</button></div>';

    document.body.appendChild(pop);

    // Position clamped inside viewport near anchor button
    const rect = anchorBtn.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    const margin = 8;
    let left = rect.right - popRect.width;
    if (left < margin) left = rect.left;
    left = Math.max(margin, Math.min(left, window.innerWidth - popRect.width - margin));
    let top = rect.bottom + 6;
    if (top + popRect.height + margin > window.innerHeight) {
      top = rect.top - popRect.height - 6;
    }
    top = Math.max(margin, Math.min(top, window.innerHeight - popRect.height - margin));
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;

    let draft: { metric: ScopeStatMetric; value: number } | null = null;
    const confirm = pop.querySelector<HTMLButtonElement>('[data-qm-confirm]')!;
    const buttons = pop.querySelectorAll<HTMLButtonElement>('[data-qm-metric]');
    for (const button of buttons) {
      button.addEventListener('click', () => {
        const metric = button.dataset.qmMetric as ScopeStatMetric;
        const converted = convertScopeStatToTargetUnit(pickScopeStatValue(stats, metric), stats.unit, kind);
        if (!converted.valid || converted.value === null) return;
        draft = { metric, value: converted.value };
        for (const card of buttons) card.setAttribute('aria-pressed', String(card === button));
        confirm.disabled = false;
        confirm.textContent = '设为恒定 ' + quantity + ' · ' + formatQuickStatValue(draft.value, unit);
      });
    }
    confirm.addEventListener('click', () => {
      const curChId = slot === 'volt' ? this.getTab1VoltId() : this.getTab1CurrId();
      if (!draft || this.app.getActiveTab()?.id !== tab.id || curChId !== channelId) return;
      const source = [stats.channelName, SCOPE_STAT_SHORT[draft.metric], gateLabel,
        formatTimeRangeSummary(stats.timeStart, stats.timeEnd), formatQuickStatValue(draft.value, unit)].join(' · ');
      this.quickMeasOverrides[slot] = { tabId: tab.id, channelId, ...draft, source };
      this.hideQuickMeasurePopover();
      this.computeAndApplyViPower(false);
    });
    pop.querySelector('.wvp-qm-clear')?.addEventListener('click', () => {
      this.quickMeasOverrides[slot] = null;
      this.hideQuickMeasurePopover();
      this.computeAndApplyViPower(false);
    });
    pop.querySelector('.wvp-qm-close')?.addEventListener('click', () => this.hideQuickMeasurePopover());
  }

  private syncPowerSourceUI(autoCompute: boolean = false): void {
    const mode = (document.getElementById('thermPowerModeSelect') as HTMLSelectElement)?.value || 'auto_vi';
    const viVoltWrap = document.getElementById('thermViVoltWrap');
    const viCurrWrap = document.getElementById('thermViCurrWrap');
    const pwrChWrap = document.getElementById('thermPowerChWrap');
    const calcViBtn = document.getElementById('thermCalcViPowerBtn');
    const readPBtn = document.getElementById('thermReadPowerChBtn');
    const injectPBtn = document.getElementById('thermInjectViPowerBtn');
    const metaEl = document.getElementById('thermViPowerMeta');
    const powerInp = document.getElementById('thermPowerWInput') as HTMLInputElement | null;

    const isVi = mode === 'auto_vi';
    const isPwrCh = mode === 'power_ch';
    viVoltWrap?.classList.toggle('hidden', !isVi);
    viCurrWrap?.classList.toggle('hidden', !isVi);
    pwrChWrap?.classList.toggle('hidden', !isPwrCh);
    calcViBtn?.classList.toggle('hidden', !isVi);
    injectPBtn?.classList.toggle('hidden', !isVi);
    readPBtn?.classList.toggle('hidden', !isPwrCh);
    if (powerInp) powerInp.readOnly = isVi;
    this.syncConstViInputsUI();

    if (autoCompute) {
      if (isVi) {
        this.computeAndApplyViPower(false);
      } else if (isPwrCh) {
        this.readAndApplyPowerChannel(false);
      } else if (metaEl) {
        metaEl.innerText = 'Manual ΔP: 直接在 Step Power ΔP (W) 输入阶跃热功率。';
      }
    }
  }

  private getDetectedStepOnsetTime(tab: TabState): number | undefined {
    const autoT0 = (document.getElementById('thermAutoT0Chk') as HTMLInputElement)?.checked ?? true;
    if (!autoT0) return undefined;
    const tId = this.getTab1TempId();
    const tCh = tab.channels[tId];
    if (!tCh || tCh.t.length < 6) return undefined;
    const gate = ((document.getElementById('thermGateSelect') as HTMLSelectElement)?.value || 'entire') as 'entire' | 'view' | 'cursors';
    const rng = getChannelGateRange(tab, tCh, gate);
    const meanAc = tCh.coupling === 'AC' ? computeChannelMean(tCh) : 0;
    const tArr: number[] = [];
    const yArr: number[] = [];
    const n = Math.min(tCh.t.length, tCh.v.length);
    for (let i = 0; i < n; i++) {
      const ti = tCh.t[i];
      if (rng.tStart !== undefined && ti < rng.tStart) continue;
      if (rng.tEnd !== undefined && ti > rng.tEnd) break;
      tArr.push(ti);
      yArr.push(getChannelDisplayValue(tCh, i, meanAc));
    }
    if (tArr.length < 6) return undefined;
    const mode = ((document.getElementById('thermModeSelect') as HTMLSelectElement)?.value || 'heating') as ThermalInputMode;
    const onset = detectThermalStepOnset(Float64Array.from(tArr), Float64Array.from(yArr), mode);
    return onset.onsetIdx > 0 ? onset.t0 : undefined;
  }

  private computeAndApplyViPower(showToast: boolean = true): ViPowerResult | null {
    const tab = this.app.getActiveTab();
    const vId = this.getTab1VoltId();
    const iId = this.getTab1CurrId();
    const vIsConst = vId === '__const__';
    const iIsConst = iId === '__const__';
    const vCh = !vIsConst && tab ? tab.channels[vId] || null : null;
    const iCh = !iIsConst && tab ? tab.channels[iId] || null : null;
    const vConstVal = parseFloat((document.getElementById('thermConstVoltInput') as HTMLInputElement)?.value || '');
    const iConstVal = parseFloat((document.getElementById('thermConstCurrInput') as HTMLInputElement)?.value || '');

    const metaEl = document.getElementById('thermViPowerMeta');
    const inp = document.getElementById('thermPowerWInput') as HTMLInputElement | null;
    this.lastViPowerResult = null;
    const fail = (message: string) => {
      if (metaEl) {
        metaEl.textContent = message;
        metaEl.title = '';
      }
      if (inp) inp.value = '';
      if (showToast) this.app.showToast(message, 'warn');
      return null;
    };
    this.syncConstViInputsUI();
    if (!tab) return fail('请先加载波形文件。');
    if (!vIsConst && (!vCh || !convertScopeStatToTargetUnit(1, vCh.unit, 'voltage').valid)) {
      return fail('请选择电压通道（V、mV 等）或恒定 V。');
    }
    if (!iIsConst && (!iCh || !convertScopeStatToTargetUnit(1, iCh.unit, 'current').valid)) {
      return fail('请选择电流通道（A、mA 等）或恒定 I。');
    }
    if ((vIsConst && !Number.isFinite(vConstVal)) || (iIsConst && !Number.isFinite(iConstVal))) {
      return fail('请输入有效的恒定电压或电流。');
    }
    const tId = this.getTab1TempId();
    const gateRefCh = vCh || iCh || (tId ? tab.channels[tId] : undefined);
    const gate = ((document.getElementById('thermGateSelect') as HTMLSelectElement)?.value || 'entire') as 'entire' | 'view' | 'cursors';
    if (gate === 'cursors' && !hasActiveXCursorWindow(tab)) return fail('请先设置有效的 X1–X2 区间。');
    const vOverride = this.resolveQuickMeasOverride('volt', tab, vId);
    const iOverride = this.resolveQuickMeasOverride('curr', tab, iId);
    const fixedV = vIsConst ? vConstVal : vOverride?.value;
    const fixedI = iIsConst ? iConstVal : iOverride?.value;
    const modeLabel = fixedV === undefined && fixedI === undefined
      ? '逐点 V(t) × I(t)'
      : [fixedV === undefined ? 'V(t)' : '恒定 ' + formatQuickStatValue(fixedV, 'V'),
        fixedI === undefined ? 'I(t)' : '恒定 ' + formatQuickStatValue(fixedI, 'A')].join(' × ');

    const rng = gateRefCh ? getChannelGateRange(tab, gateRefCh, gate) : {};
    const stepOnset = this.getDetectedStepOnsetTime(tab);
    try {
      const res = computePowerFromVISources(
        fixedV === undefined ? { channel: vCh } : { constantValue: fixedV },
        fixedI === undefined ? { channel: iCh } : { constantValue: fixedI },
        {
          tStart: rng.tStart,
          tEnd: rng.tEnd,
          stepOnsetTimeSec: stepOnset,
          useAbsPower: true,
        }
      );
      const chosenPower = res.pStepActiveW > 1e-6 ? res.pStepActiveW : res.pGateMeanW;
      if (!Number.isFinite(chosenPower) || chosenPower <= 1e-9) {
        return fail(modeLabel + ' · ΔP 无效，请检查通道与区间。');
      }
      this.lastViPowerResult = res;
      if (inp) inp.value = chosenPower >= 10 ? chosenPower.toFixed(3) : chosenPower.toPrecision(4);
      if (metaEl) {
        const details = [
          '区间均值 ' + res.pGateMeanW.toFixed(3) + ' W',
          '峰值 ' + res.pPeakW.toFixed(2) + ' W',
          '能量 ' + formatEng(res.energyJ, 'J', 3),
          '有效阶跃 ' + (res.activeFraction * 100).toFixed(1) + '%',
        ].join(' · ');
        metaEl.textContent = modeLabel + '  →  ΔP ' + chosenPower.toFixed(3) + ' W';
        metaEl.title = [vOverride?.source || vCh?.name, iOverride?.source || iCh?.name, details].filter(Boolean).join(' · ');
      }
      if (showToast) this.app.showToast(modeLabel + ' · ΔP ' + chosenPower.toFixed(3) + ' W', 'info');
      return res;
    } catch (err) {
      return fail('V×I 计算失败 · ' + (err instanceof Error ? err.message : String(err)));
    }
  }

  private readAndApplyPowerChannel(showToast: boolean = true): number | null {
    const tab = this.app.getActiveTab();
    const chId = this.getTab1PowerId();
    const ch = tab?.channels[chId];
    const metaEl = document.getElementById('thermViPowerMeta');
    if (metaEl) metaEl.title = '';
    const inp = document.getElementById('thermPowerWInput') as HTMLInputElement | null;
    if (!tab || !ch) {
      if (inp) inp.value = '0';
      if (metaEl) metaEl.innerText = 'Power Ch: 未找到有效的功率通道。';
      if (showToast) this.app.showToast('请先选择有效的功率通道。', 'warn');
      return null;
    }
    const gate = ((document.getElementById('thermGateSelect') as HTMLSelectElement)?.value || 'entire') as 'entire' | 'view' | 'cursors';
    const rng = getChannelGateRange(tab, ch, gate);
    const stepOnset = this.getDetectedStepOnsetTime(tab);
    const effStart =
      stepOnset !== undefined && (rng.tStart === undefined || stepOnset > rng.tStart) && (rng.tEnd === undefined || stepOnset < rng.tEnd)
        ? stepOnset
        : rng.tStart;
    const scaleW = parseSiUnitScale(ch.unit, 'W', ch.name);
    const meanDissW = getSliceAbsTrapezoidalMean(ch, effStart, rng.tEnd) * scaleW;
    if (!isFinite(meanDissW) || meanDissW <= 1e-9) {
      if (inp) inp.value = '0';
      if (metaEl) {
        metaEl.innerText = `Power Ch "${ch.name}" 耗散均值 = 0 W (无效或全零区间)，已阻止反演回退。`;
      }
      if (showToast) {
        this.app.showToast(`功率通道「${ch.name}」平均耗散功率 ≤ 0 W。`, 'warn');
      }
      return null;
    }
    if (inp) inp.value = meanDissW >= 10 ? meanDissW.toFixed(3) : meanDissW.toPrecision(4);
    if (metaEl) {
      metaEl.innerText = `Power Ch "${ch.name}" (${ch.unit || 'W'}, ×${scaleW}): 非负耗散均ΔP = ${meanDissW.toFixed(3)} W`;
    }
    if (showToast) {
      this.app.showToast(`已从功率通道「${ch.name}」设定阶跃功率 ΔP = ${meanDissW.toFixed(3)} W。`, 'info');
    }
    return meanDissW;
  }

  private bindThermalJsonTemplates(): void {
    const bind = (prefix: string, fileName: string, template: () => unknown, apply: (text: string) => void) => {
      const input = document.getElementById(prefix + 'File') as HTMLInputElement | null;
      document.getElementById(prefix + 'Template')?.addEventListener('click', () => {
        const url = URL.createObjectURL(new Blob([JSON.stringify(template(), null, 2)], { type: 'application/json' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = fileName;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      });
      document.getElementById(prefix + 'Import')?.addEventListener('click', () => input?.click());
      input?.addEventListener('change', async () => {
        const file = input.files?.[0];
        input.value = '';
        if (!file) return;
        try {
          apply(await file.text());
        } catch (error) {
          this.app.showToast(error instanceof Error ? error.message : '导入 JSON 失败。', 'error');
        }
      });
    };
    bind('thermSoaJson', 'wave-test-soa-curves-template.json', createSoaCurveImportTemplate, text => {
      const imported = parseSoaCurveImport(text);
      this.soaCurveSet = imported;
      this.scopeFieldBinder.clearBinding('thermSoaVdsMaxInput');
      this.lastSoaResult = null;
      this.lastSoaVdsChId = '';
      const badge = document.getElementById('thermSoaStatusBadge');
      if (badge) {
        badge.className = 'wvp-alert-warn border px-2.5 py-0.5 font-mono text-xs font-semibold rounded-xs';
        badge.textContent = '待评估';
      }
      for (const id of ['thermSoaMaxUtil', 'thermSoaMinMargin', 'thermSoaWorstPoint']) {
        const field = document.getElementById(id);
        if (field) field.textContent = '—';
      }
      const jump = document.getElementById('thermSoaJumpBtn') as HTMLButtonElement | null;
      if (jump) jump.disabled = true;
      this.populateSoaPresets();
      this.renderSoaBreakpointTable();
      this.drawSoaCanvas();
      this.app.showToast('已导入 SOA 拐点 · ' + imported.name, 'info');
    });
    bind('focMosJson', 'wave-test-mosfet-switching-template.json', createMosfetSwitchingTemplate, text => {
      const imported = parseMosfetSwitchingImport(text);
      const controls = imported.map(({ id, value }) => {
        const input = document.getElementById(id);
        if (!(input instanceof HTMLInputElement)) throw new Error('找不到对应参数输入框。');
        return { input, value };
      });
      for (const { input, value } of controls) {
        if (typeof value === 'boolean') input.checked = value;
        else input.value = value === null ? '' : String(value);
      }
      const ids = imported.map(field => field.id);
      this.scopeFieldBinder.clearBindings(ids);
      this.onFocParametersChanged(ids);
      this.app.showToast('已导入 ' + imported.length + ' 项 MOSFET 参数', 'info');
    });
  }

  private bindEvents(): void {
    this.bindThermalJsonTemplates();
    document.getElementById('thermCloseTopBtn')?.addEventListener('click', () => this.closeModal());
    document.getElementById('thermCloseBottomBtn')?.addEventListener('click', () => this.closeModal());

    // Floating Cursor-Pick & Viewport Resize Sync
    document.getElementById('thermPickCursorsHeaderBtn')?.addEventListener('click', () => this.enterCursorPickMode());
    window.addEventListener('wvp-scope-hud-sync', () => {
      if (this.quickMeasOverrides.volt) this.syncQuickMeasButtonUI('volt');
      if (this.quickMeasOverrides.curr) this.syncQuickMeasButtonUI('curr');
    });
    window.addEventListener('resize', () => this.syncDockHint());
    document.getElementById('thermGlobalMapAutoBtn')?.addEventListener('click', () => {
      this.autoMapGlobalChannels();
    });
    document.getElementById('thermGlobalMapToggleBtn')?.addEventListener('click', () => {
      const row = document.getElementById('thermGlobalMapSelectsRow');
      const btn = document.getElementById('thermGlobalMapToggleBtn');
      if (!row || !btn) return;
      const willOpen = row.classList.contains('hidden');
      row.classList.toggle('hidden', !willOpen);
      btn.setAttribute('aria-expanded', String(willOpen));
      btn.textContent = willOpen ? '收起映射 ▴' : '展开映射 ▾';
    });

    // Global Topology Segmented Switcher (上管 / 下管 / 半桥)
    document.querySelectorAll<HTMLButtonElement>('button[data-therm-topo]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const topo = btn.dataset.thermTopo as ThermalTopologyMode | undefined;
        if (topo === 'high_side' || topo === 'low_side' || topo === 'half_bridge') {
          this.setTopologyMode(topo, true);
        }
      });
    });

    // Global Canonical Channel Mapping Selects (single source of truth for all 5 tabs)
    for (const spec of ThermalWorkbenchController.GLOBAL_MAP_SPECS) {
      document.getElementById(spec.selectId)?.addEventListener('change', (ev) => {
        if (this.isSyncingGlobalMap) return;
        const val = (ev.target as HTMLSelectElement).value || '';
        this.globalChannelMap[spec.role] = val;
        this.onGlobalMapChanged();
      });
    }

    // "修改映射" quick buttons across all 5 tabs
    document.querySelectorAll<HTMLButtonElement>('button[data-open-global-map="true"]').forEach((btn) => {
      btn.addEventListener('click', () => this.openGlobalMapDrawer());
    });

    // Half-bridge side inspection toggles inside Tab 2 / Tab 3 / Tab 5 (only visible in half_bridge mode)
    (['loss', 'soa', 'dpt'] as const).forEach((tabKey) => {
      const num = tabKey === 'loss' ? '2' : tabKey === 'soa' ? '3' : '5';
      document.querySelectorAll<HTMLButtonElement>(`button[data-tab${num}-side]`).forEach((btn) => {
        btn.addEventListener('click', () => {
          const side = btn.dataset[`tab${num}Side`] as 'high' | 'low' | undefined;
          if (side === 'high' || side === 'low') {
            this.tabInspectSide[tabKey] = side;
            this.updateTopologyButtonsAndGroups();
            this.updateGlobalMapSummary();
            if (tabKey === 'loss' && this.lastUnifiedSnapshot?.valid) {
              this.syncLossInspectorFromUnifiedSnapshot();
            }
            if (tabKey === 'dpt') {
              this.dptSelectedOffEventId = null;
              this.dptSelectedOnEventId = null;
              this.syncDptMeasuredParamsFromScope(false);
              if (this.lastDptSnapshot?.valid) {
                this.populateDptEventPickers();
                this.rebuildDptViewFromUnifiedSnapshot();
              } else {
                this.resetDptDisplay();
              }
            }
          }
        });
      });
    });

    // Tab 4 Unified Snapshot quick jump buttons
    document.getElementById('focUnifiedGoDptBtn')?.addEventListener('click', () => {
      this.switchTab('dpt');
      if (this.lastDptSnapshot?.valid && !this.lastDptResult) {
        this.rebuildDptViewFromUnifiedSnapshot();
      }
    });
    document.getElementById('focUnifiedGoLossBtn')?.addEventListener('click', () => {
      this.switchTab('loss');
      this.renderLossMultiTempSummaryCard();
    });

    // Tab 2 quick link to shared Coss(V) card in Tab 4
    document.getElementById('thermLossGotoCossBtn')?.addEventListener('click', () => {
      this.switchTab('foc');
      document.getElementById('sharedCossModuleCard')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });

    // Tabs + ARIA tablist keyboard navigation (ArrowLeft / ArrowRight / Home / End)
    const thermalTabOrder: Array<[WorkbenchTabKey, string]> = [
      ['deconv', 'thermalTabDeconvBtn'],
      ['dpt', 'thermalTabDptBtn'],
      ['foc', 'thermalTabFocBtn'],
      ['loss', 'thermalTabLossBtn'],
      ['soa', 'thermalTabSoaBtn'],
      ['multisource', 'thermalTabMultiSourceBtn'],
    ];
    thermalTabOrder.forEach(([key, btnId], idx) => {
      const btn = document.getElementById(btnId);
      btn?.addEventListener('click', () => this.switchTab(key));
      btn?.addEventListener('keydown', (e: KeyboardEvent) => {
        let nextIdx = -1;
        if (e.key === 'ArrowRight') nextIdx = (idx + 1) % thermalTabOrder.length;
        else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + thermalTabOrder.length) % thermalTabOrder.length;
        else if (e.key === 'Home') nextIdx = 0;
        else if (e.key === 'End') nextIdx = thermalTabOrder.length - 1;
        if (nextIdx >= 0) {
          e.preventDefault();
          const [nextKey, nextBtnId] = thermalTabOrder[nextIdx];
          this.switchTab(nextKey);
          document.getElementById(nextBtnId)?.focus();
        }
      });
    });
    document.getElementById('thermLossGoTab1Btn')?.addEventListener('click', () => this.switchTab('deconv'));
    document.getElementById('focClearDynoHandoffBtn')?.addEventListener('click', () => {
      this.clearDynoHandoff();
    });
    document.getElementById('focReturnToDynoBtn')?.addEventListener('click', () => {
      window.dispatchEvent(new CustomEvent('wvp-switch-workspace', { detail: { target: 'focDyno' } }));
    });
    document.getElementById('focAnalysisTypeBar')?.querySelectorAll<HTMLButtonElement>('button[data-foc-analysis-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.focAnalysisMode as 'steady' | 'transient' | 'stall' | 'mission' | 'derating' | undefined;
        if (mode) this.switchFocAnalysisMode(mode);
      });
    });

    // Tab 1 controls
    document.getElementById('thermModeSelect')?.addEventListener('change', (e: any) => {
      const wrap = document.getElementById('thermTBlankWrap');
      if (wrap) wrap.classList.toggle('opacity-50', e.target.value !== 'cooling');
    });

    document.getElementById('thermPathModeSelect')?.addEventListener('change', () => {
      this.userSetPathMode = true;
      this.syncThermalPathUI();
      if (this.lastDeconv) this.runDeconvolution();
    });
    document.getElementById('thermPowerModeSelect')?.addEventListener('change', () => {
      this.userSetPowerMode = true;
      this.syncPowerSourceUI(true);
    });
    document.getElementById('thermUseConstVoltChk')?.addEventListener('change', () => {
      this.quickMeasOverrides.volt = null;
      this.syncConstViInputsUI();
      this.updateGlobalMapSummary();
      if ((document.getElementById('thermPowerModeSelect') as HTMLSelectElement)?.value === 'auto_vi') {
        this.computeAndApplyViPower(false);
      }
    });
    document.getElementById('thermUseConstCurrChk')?.addEventListener('change', () => {
      this.quickMeasOverrides.curr = null;
      this.syncConstViInputsUI();
      this.updateGlobalMapSummary();
      if ((document.getElementById('thermPowerModeSelect') as HTMLSelectElement)?.value === 'auto_vi') {
        this.computeAndApplyViPower(false);
      }
    });
    document.getElementById('thermVoltQuickMeasBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const chId = this.getTab1VoltId();
      this.openChannelQuickMeasurePopover(e.currentTarget as HTMLElement, chId, 'volt');
    });
    document.getElementById('thermCurrQuickMeasBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const chId = this.getTab1CurrId();
      this.openChannelQuickMeasurePopover(e.currentTarget as HTMLElement, chId, 'curr');
    });
    document.getElementById('thermRestoreWavePowerBtn')?.addEventListener('click', () => {
      this.quickMeasOverrides.volt = null;
      this.quickMeasOverrides.curr = null;
      this.hideQuickMeasurePopover();
      this.computeAndApplyViPower(false);
    });
    document.addEventListener('mousedown', (e) => {
      const pop = document.getElementById('wvpThermalQuickMeasPopover');
      if (!pop) return;
      const target = e.target as HTMLElement | null;
      if (target && (pop.contains(target) || target.closest('#thermVoltQuickMeasBtn, #thermCurrQuickMeasBtn'))) return;
      this.hideQuickMeasurePopover();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.hideQuickMeasurePopover();
    });
    const onConstViInput = () => {
      if ((document.getElementById('thermPowerModeSelect') as HTMLSelectElement)?.value === 'auto_vi') {
        this.computeAndApplyViPower(false);
      }
    };
    document.getElementById('thermConstVoltInput')?.addEventListener('input', onConstViInput);
    document.getElementById('thermConstCurrInput')?.addEventListener('input', onConstViInput);
    document.getElementById('thermGateSelect')?.addEventListener('change', () => {
      this.syncConstViInputsUI();
      const mode = (document.getElementById('thermPowerModeSelect') as HTMLSelectElement)?.value;
      if (mode === 'auto_vi') this.computeAndApplyViPower(false);
      else if (mode === 'power_ch') this.readAndApplyPowerChannel(false);
    });
    document.getElementById('thermCalcViPowerBtn')?.addEventListener('click', () => {
      this.computeAndApplyViPower(true);
    });
    document.getElementById('thermInjectViPowerBtn')?.addEventListener('click', () => {
      const res = this.computeAndApplyViPower(false);
      if (!res) return;
      const vId = this.getTab1VoltId();
      const iId = this.getTab1CurrId();
      const validSourceIds = [
        vId && vId !== '__const__' ? vId : '',
        iId && iId !== '__const__' ? iId : '',
      ].filter(Boolean);
      const tId = this.getTab1TempId();
      const baseId = validSourceIds[0] || tId;
      this.app.injectThermalTraces(
        [
          {
            replaceKey: 'vi_power',
            name: 'P_vi (V×I)',
            unit: 'W',
            t: res.time,
            values: res.powerW,
            color: '#f59e0b',
            badge: 'PWR',
            expr:
              this.quickMeasOverrides.volt ||
              this.quickMeasOverrides.curr ||
              vId === '__const__' ||
              iId === '__const__'
                ? 'V*I(Const)'
                : 'V(t)*I(t)',
            sourceIds: validSourceIds,
            baseChannelId: baseId,
            pinMetrics: ['average'],
          },
        ],
        {
          separateView: true,
          toastMessage: `Injected P_vi(t) = V×I trace (ΔP_step=${res.pStepActiveW.toFixed(3)} W, E=${formatEng(res.energyJ, 'J', 3)}) onto scope.`,
        }
      );
    });

    document.getElementById('thermReadPowerChBtn')?.addEventListener('click', () => {
      this.readAndApplyPowerChannel(true);
    });

    document.getElementById('thermUseCursorsBtn')?.addEventListener('click', () => {
      const tab = this.app.getActiveTab();
      const gateSel = document.getElementById('thermGateSelect') as HTMLSelectElement | null;
      if (!tab || !tab.cursors.enabled || tab.cursors.x1 === null || tab.cursors.x2 === null) {
        this.enterCursorPickMode();
        return;
      }
      if (gateSel) {
        gateSel.value = 'cursors';
        gateSel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const xMin = Math.min(tab.cursors.x1, tab.cursors.x2);
      const xMax = Math.max(tab.cursors.x1, tab.cursors.x2);
      this.app.showToast(`热门控已锁定至 X1~X2 游标 [${formatEng(xMin, 's', 3)} ~ ${formatEng(xMax, 's', 3)}]`, 'info');
    });

    document.getElementById('thermLoadDemoBtn')?.addEventListener('click', () => {
      this.loadThermalAndSwitchingDemoTab();
    });

    const mount=document.getElementById('rcLibraryMount');
    if(mount)void import('../components/thermalSimulation/PathLibrary').then(({mountLibrary})=>{
      mountLibrary(mount,{
        channels:()=>{
          const tab=this.app.getActiveTab();
          return tab?getStepFilteredChannels(tab).filter(c=>isChannelUnitCompatible(c,'temperature')).map(c=>({id:c.id,name:c.name})):[];
        },
        fit:id=>this.runDeconvolution(id),
        open:()=>this.switchTab('multisource'),
      });
    });
    document.getElementById('thermRunDeconvBtn')?.addEventListener('click', () => {
      void this.runDeconvolution(undefined,true);
    });

    document.getElementById('thermOrderSelect')?.addEventListener('change', () => {
      if (this.lastDeconv) {
        this.runDeconvolution();
      }
    });

    document.getElementById('thermLinTimeBtn')?.addEventListener('click', () => {
      this.timeScaleMode = 'lin';
      this.syncPlotButtons();
      this.drawDeconvMainCanvas();
    });
    document.getElementById('thermLogTimeBtn')?.addEventListener('click', () => {
      this.timeScaleMode = 'log';
      this.syncPlotButtons();
      this.drawDeconvMainCanvas();
    });

    document.getElementById('thermSubSpecBtn')?.addEventListener('click', () => {
      this.subPlotMode = 'spectrum';
      this.syncPlotButtons();
      this.drawDeconvSubCanvas();
    });
    document.getElementById('thermSubStructBtn')?.addEventListener('click', () => {
      this.subPlotMode = 'structure';
      this.syncPlotButtons();
      this.drawDeconvSubCanvas();
    });
    document.getElementById('thermSubResidBtn')?.addEventListener('click', () => {
      this.subPlotMode = 'residual';
      this.syncPlotButtons();
      this.drawDeconvSubCanvas();
    });

    document.getElementById('thermCopySpiceBtn')?.addEventListener('click', async () => {
      const box = document.getElementById('thermSpiceTextarea') as HTMLTextAreaElement | null;
      if (!box || !box.value.trim()) {
        this.app.showToast('请先运行热阻反演以生成 SPICE .subckt 网表。', 'warn');
        return;
      }
      try {
        await navigator.clipboard.writeText(box.value);
        this.app.showToast('已复制 LTspice .subckt MOS_THERM 到剪贴板。', 'info');
      } catch {
        box.select();
        document.execCommand('copy');
        this.app.showToast('已复制 LTspice .subckt 到剪贴板。', 'info');
      }
    });

    document.getElementById('thermDownloadSpiceBtn')?.addEventListener('click', () => {
      const box = document.getElementById('thermSpiceTextarea') as HTMLTextAreaElement | null;
      const subName = this.lastDeconv?.thermalPathMode === 'pad_ambient' ? 'PAD_THERM' : 'MOS_THERM';
      if (!box || !box.value.trim()) {
        this.app.showToast(`请先运行热阻反演以生成 ${subName}.lib。`, 'warn');
        return;
      }
      const blob = new Blob([box.value], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${subName}.lib`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      this.app.showToast(`已下载 LTspice 模型文件 ${subName}.lib。`, 'info');
    });

    document.getElementById('thermApplyToSimBtn')?.addEventListener('click', () => {
      if (!this.lastDeconv) {
        this.app.showToast('请先运行热阻反演。', 'warn');
        return;
      }
      if (this.lastDeconv.physicsAudit.status === 'failed') {
        this.app.showToast('当前热模型未通过物理有效性检验，已阻止应用到闭环结温仿真。', 'error');
        return;
      }
      this.activeCauerStages = this.lastDeconv.reducedCauer.map((s) => ({ ...s }));
      this.activePathMode = this.lastDeconv.thermalPathMode;
      this.activeTambC = this.lastDeconv.tAmbC;
      this.focModelSource = 'tab1_extracted';
      const rthSym = this.lastDeconv.thermalPathMode === 'pad_ambient' ? 'Rth,pad-a' : 'Rth';
      this.cauerSourceLabel = `Tab 1 Extracted (${this.activeCauerStages.length}-Stage, ${rthSym}=${this.lastDeconv.totalRthCauer.toFixed(3)} °C/W)`;
      const tambInp = document.getElementById('thermLossTambInput') as HTMLInputElement | null;
      if (tambInp) {
        tambInp.value = this.lastDeconv.tAmbC.toFixed(1);
      }
      this.updateCauerSummaryBox();
      this.syncLossPathLabels(this.activePathMode);
      this.refreshFocModelAndSpice();
      this.invalidateFocCaches(true);
      this.switchTab('loss');
      this.app.showToast('已将 Cauer RC 热网络应用到闭环结温仿真。', 'info');
    });

    document.getElementById('thermSendRcToMultiSimBtn')?.addEventListener('click', () => {
      if (!this.lastDeconv) {
        this.app.showToast('请先运行热阻反演。', 'warn');
        return;
      }
      if (this.lastDeconv.physicsAudit.status === 'failed') {
        this.app.showToast('当前热模型未通过物理有效性检验，已阻止送入多热源矩阵。', 'error');
        return;
      }
      const tabName = this.app.getActiveTab()?.fileName || '实测热阻波形';
      const pathTag = this.lastDeconv.thermalPathMode === 'pad_ambient' ? '焊盘→环境' : '结→环境';
      thermalSimHub.pushExtractedRcSlot({
        id: `rc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        schemaVersion: THERMAL_CONTRACTS_SCHEMA_VERSION,
        revision: 1,
        createdAtIso: new Date().toISOString(),
        source: 'Tab1_ThermalDeconv',
        label: `${tabName} (${this.lastDeconv.reducedCauer.length}阶 ${pathTag})`,
        cauerStages: this.lastDeconv.reducedCauer.map((s) => ({
          r: s.r,
          c: s.c,
          label: s.layerLabel,
        })),
        fosterStages: this.lastDeconv.reducedFoster.map((s, idx) => ({
          r: s.r,
          c: s.c,
          label: `Foster ${idx + 1}`,
        })),
        totalRthKPerW: this.lastDeconv.totalRthCauer,
        thermalPathMode: this.lastDeconv.thermalPathMode,
        tAmbC: this.lastDeconv.tAmbC,
      });
      this.switchTab('multisource');
      this.app.showToast(
        `已将 ${this.lastDeconv.reducedCauer.length} 阶 Cauer RC (Rth=${this.lastDeconv.totalRthCauer.toFixed(3)} K/W) 送入「5. 多热源仿真」，请在「热耦合矩阵」中一键填入。`,
        'info',
      );
    });

    document.getElementById('thermInjectSmoothBtn')?.addEventListener('click', () => {
      if (!this.lastDeconv) {
        this.app.showToast('请先运行热阻反演。', 'warn');
        return;
      }
      if (this.lastDeconv.physicsAudit.status === 'failed') {
        this.app.showToast('当前热模型未通过物理有效性检验，已阻止注入拟合曲线。', 'error');
        return;
      }
      const chId = this.getTab1TempId();
      const isPad = this.lastDeconv.thermalPathMode === 'pad_ambient';
      this.app.injectThermalTraces(
        [
          {
            replaceKey: 'fit_tj',
            name: `${isPad ? 'Fit T_pad' : 'Fit Tj'} (${this.lastDeconv.reducedCauer.length}-RC)`,
            unit: '°C',
            t: this.lastDeconv.smoothAbsTime,
            values: this.lastDeconv.smoothTemp,
            color: '#22d3ee',
            badge: 'FIT',
            expr: `Cauer(${this.lastDeconv.reducedCauer.length}RC)`,
            sourceIds: chId ? [chId] : [],
            baseChannelId: chId,
          },
        ],
        {
          toastMessage: `Injected 12x monotone smooth thermal fit (${this.lastDeconv.smoothTemp.length} pts) to scope.`,
        }
      );
    });

    document.getElementById('thermTriggerWatchBtn')?.addEventListener('click', () => {
      document.getElementById('watchLtspiceBtn')?.click();
    });

    // Tab 2 controls
    const deskewSlider = document.getElementById('thermLossDeskewSlider') as HTMLInputElement | null;
    const deskewInput = document.getElementById('thermLossDeskewInput') as HTMLInputElement | null;
    deskewSlider?.addEventListener('input', () => {
      if (deskewInput) deskewInput.value = deskewSlider.value;
    });
    deskewInput?.addEventListener('input', () => {
      const val = parseFloat(deskewInput.value);
      if (deskewSlider && isFinite(val)) {
        deskewSlider.value = String(Math.max(-100, Math.min(100, val)));
      }
    });
    const nudgeDeskew = (deltaNs: number) => {
      if (!deskewInput) return;
      const parsed = parseFloat(deskewInput.value);
      const cur = Number.isFinite(parsed) ? parsed : 0;
      const next = Math.max(-100, Math.min(100, Math.round((cur + deltaNs) * 10) / 10));
      deskewInput.value = String(next);
      if (deskewSlider) deskewSlider.value = String(next);
    };
    document.getElementById('thermLossDeskewDecBtn')?.addEventListener('click', (ev) => {
      nudgeDeskew((ev as MouseEvent).shiftKey ? -5.0 : -0.5);
    });
    document.getElementById('thermLossDeskewIncBtn')?.addEventListener('click', (ev) => {
      nudgeDeskew((ev as MouseEvent).shiftKey ? 5.0 : 0.5);
    });
    document.getElementById('thermRunLossBtn')?.addEventListener('click', () => {
      this.runLossAndTjSimulation();
    });

    // Single-Leg Switching Event Paired-Pulse Inspector controls (ON+OFF + P(t))
    document.getElementById('thermLossEventPrevBtn')?.addEventListener('click', () => {
      this.stepLossEvent(-1);
    });
    document.getElementById('thermLossEventNextBtn')?.addEventListener('click', () => {
      this.stepLossEvent(1);
    });
    document.getElementById('thermLossEventOverviewBtn')?.addEventListener('click', () => {
      this.selectLossEvent(null);
    });
    document.getElementById('thermLossEventFilterSelect')?.addEventListener('change', (ev) => {
      const val = (ev.target as HTMLSelectElement).value as LossEventFilterMode;
      this.lossEventFilterMode = val || 'all';
      this.lossEventPage = 0;
      if (this.lastWaveformLossResult && this.selectedLossEventId !== null) {
        const filteredPairs = filterLossPulsePairs(
          buildLossPulsePairs(this.lastWaveformLossResult.events),
          this.lossEventFilterMode
        );
        const stillMatched = filteredPairs.some(
          (p) =>
            p.onEvent?.id === this.selectedLossEventId ||
            p.offEvent?.id === this.selectedLossEventId
        );
        if (!stillMatched) {
          this.selectedLossEventId = filteredPairs[0]?.primaryEventId ?? null;
        }
      }
      this.renderLossEventInspector();
    });
    document.getElementById('thermLossConfirmEventBtn')?.addEventListener('click', () => {
      const res = this.lastWaveformLossResult;
      if (!res || this.selectedLossEventId === null) return;
      const pairs = buildLossPulsePairs(res.events);
      const pair = findPulsePairForEventId(pairs, this.selectedLossEventId);
      if (pair) {
        if (pair.onEvent) this.confirmedLossEventIds.add(pair.onEvent.id);
        if (pair.offEvent) this.confirmedLossEventIds.add(pair.offEvent.id);
        this.renderLossEventInspector();
        this.app.showToast(`已确认脉冲 P#${pair.pulseIndex + 1} 的 ON/OFF 判窗。`, 'info');
      } else {
        this.confirmedLossEventIds.add(this.selectedLossEventId);
        this.renderLossEventInspector();
        this.app.showToast(`已确认开关事件 #${this.selectedLossEventId + 1} 的当前判窗。`, 'info');
      }
    });
    document.getElementById('thermLossJumpNextAbnormalBtn')?.addEventListener('click', () => {
      const res = this.lastWaveformLossResult;
      if (!res || res.events.length === 0) return;
      const pairs = buildLossPulsePairs(res.events);
      const pendingPairs = pairs.filter((p) => {
        const onPending = p.onEvent && isAbnormalEventQuality(p.onEvent.quality) && !this.confirmedLossEventIds.has(p.onEvent.id);
        const offPending = p.offEvent && isAbnormalEventQuality(p.offEvent.quality) && !this.confirmedLossEventIds.has(p.offEvent.id);
        return Boolean(onPending || offPending);
      });
      if (pendingPairs.length === 0) {
        this.app.showToast('当前无待确认的异常开关脉冲。', 'info');
        return;
      }
      const curIdx = pendingPairs.findIndex(
        (p) =>
          p.onEvent?.id === this.selectedLossEventId ||
          p.offEvent?.id === this.selectedLossEventId
      );
      const nextPair = pendingPairs[(curIdx + 1) % pendingPairs.length];
      this.selectLossEvent(nextPair.primaryEventId);
    });
    document.getElementById('thermLossInspectScopeCursorBtn')?.addEventListener('click', () => {
      const res = this.lastWaveformLossResult;
      if (!res || this.selectedLossEventId === null) return;
      const pairs = buildLossPulsePairs(res.events);
      const pair = findPulsePairForEventId(pairs, this.selectedLossEventId);
      if (pair) {
        if (this.app.focusTimeWindowWithCursors(pair.tStart, pair.tEnd)) {
          this.app.showToast(`已在示波器定位脉冲 P#${pair.pulseIndex + 1} (ON+OFF) 并放置 X1–X2 游标复核。`, 'info');
        }
        return;
      }
      const ev = res.events.find((e) => e.id === this.selectedLossEventId) ?? null;
      if (ev && this.app.focusTimeWindowWithCursors(ev.tStart, ev.tEnd)) {
        this.app.showToast(`已在示波器定位事件 #${ev.id + 1} 并放置 X1–X2 游标复核。`, 'info');
      }
    });
    document.getElementById('thermLossAutoZeroIdsChk')?.addEventListener('change', (ev) => {
      this.sharedAutoZeroIds = (ev.target as HTMLInputElement).checked;
      this.lastFullRangeFingerprint = '';
      this.syncSharedWindowControlsUI();
      if (this.lastUnifiedSnapshot || this.lastWaveformLossResult) {
        this.recomputeUnifiedSnapshotFromActiveTab('loss');
      }
    });
    document.getElementById('thermLossRefreshMultiTempBtn')?.addEventListener('click', () => {
      this.lastFullRangeFingerprint = '';
      this.recomputeUnifiedSnapshotFromActiveTab('loss');
    });
    document.getElementById('thermLossBreakdownLibTopoSelect')?.addEventListener('change', () => {
      this.userOverrodeLossLibTopo = true;
      const topoSel = document.getElementById('thermLossBreakdownLibTopoSelect') as HTMLSelectElement | null;
      const subcktInp = document.getElementById('thermLossBreakdownLibSubcktInput') as HTMLInputElement | null;
      if (topoSel && subcktInp) {
        const cur = subcktInp.value.trim();
        if (!cur || cur === 'MOS_LOSS_BREAKDOWN' || cur === 'MOS_LOSS_BREAKDOWN_HB' || cur === 'HB_LOSS_BREAKDOWN') {
          subcktInp.value = topoSel.value === 'half_bridge' ? 'MOS_LOSS_BREAKDOWN_HB' : 'MOS_LOSS_BREAKDOWN';
        }
      }
      if (this.lastLossBreakdownLibText || this.lastUnifiedSnapshot?.valid || this.lastWaveformLossResult?.valid) {
        this.generateLossBreakdownTempLib(true);
      }
    });
    document.getElementById('thermLossBreakdownLibGenBtn')?.addEventListener('click', () => {
      this.generateLossBreakdownTempLib(false);
    });
    document.getElementById('thermLossBreakdownLibCopyBtn')?.addEventListener('click', async () => {
      if (!this.lastLossBreakdownLibText) return;
      try {
        await navigator.clipboard.writeText(this.lastLossBreakdownLibText);
        this.app.showToast('已复制单管/双管分项温扫 .lib 内容到剪贴板。', 'info');
      } catch {
        this.app.showToast('剪贴板复制受限，请直接从预览框复制或点击下载 .lib。', 'warn');
      }
    });
    document.getElementById('thermLossBreakdownLibDownloadBtn')?.addEventListener('click', () => {
      if (!this.lastLossBreakdownLibText) return;
      const blob = new Blob([this.lastLossBreakdownLibText], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = this.lastLossBreakdownLibFileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 600);
      this.app.showToast(`已下载 ${this.lastLossBreakdownLibFileName}`, 'info');
    });
    document.getElementById('thermRunDirectPowerTempBtn')?.addEventListener('click', () => {
      this.runDirectPowerTempExtraction();
    });
    document.getElementById('thermSendDirectPowerToMultiSimBtn')?.addEventListener('click', () => {
      this.sendDirectPowerModelToMultiSim();
    });
    document.getElementById('thermDirectPowerSendCardBtn')?.addEventListener('click', () => {
      this.sendDirectPowerModelToMultiSim();
    });
    document.getElementById('thermSendLossModelToMultiSimBtn')?.addEventListener('click', () => {
      this.sendLossBreakdownModelToMultiSim();
    });
    document.getElementById('thermLossEventPagePrevBtn')?.addEventListener('click', () => {
      if (this.lossEventPage > 0) {
        this.lossEventPage--;
        this.renderLossEventInspector();
      }
    });
    document.getElementById('thermLossEventPageNextBtn')?.addEventListener('click', () => {
      if (!this.lastWaveformLossResult) return;
      const filtered = filterLossEvents(this.lastWaveformLossResult.events, this.lossEventFilterMode);
      const totalPages = Math.max(1, Math.ceil(filtered.length / 50));
      if (this.lossEventPage + 1 < totalPages) {
        this.lossEventPage++;
        this.renderLossEventInspector();
      }
    });
    document.getElementById('thermLossEventTableBody')?.addEventListener('click', (ev) => {
      const target = ev.target as HTMLElement | null;
      const rowOrBtn = target?.closest('[data-loss-event-id]') as HTMLElement | null;
      if (!rowOrBtn) return;
      const id = Number(rowOrBtn.dataset.lossEventId);
      if (Number.isFinite(id)) {
        this.selectLossEvent(id);
      }
    });
    document.getElementById('thermLossEventCanvas')?.addEventListener('click', (ev) => {
      if (!this.lastWaveformLossResult || this.lossEventHitRects.length === 0) return;
      const canvas = ev.currentTarget as HTMLCanvasElement;
      const rect = canvas.getBoundingClientRect();
      const clickX = (ev as MouseEvent).clientX - rect.left;
      let bestId: number | null = null;
      let bestDist = Infinity;
      for (const hit of this.lossEventHitRects) {
        if (clickX >= hit.x0 && clickX <= hit.x1) {
          const mid = 0.5 * (hit.x0 + hit.x1);
          const d = Math.abs(clickX - mid);
          if (d < bestDist) {
            bestDist = d;
            bestId = hit.eventId;
          }
        }
      }
      if (bestId !== null) {
        this.selectLossEvent(bestId);
      }
    });

    // Tab 3 controls (Preset + Custom Device Add / Update / Delete)
    document.getElementById('thermSoaPresetSelect')?.addEventListener('change', (e: any) => {
      this.allSoaPresets = getAllSoaPresets();
      const preset = this.allSoaPresets.find((p) => p.id === e.target.value);
      if (preset) {
        this.soaCurveSet = cloneSoaPreset(preset);
        this.syncSoaDeviceFields();
        this.renderSoaBreakpointTable();
        this.drawSoaCanvas();
      }
    });
    document.getElementById('thermSoaSaveNewBtn')?.addEventListener('click', () => {
      this.saveCurrentSoaDeviceAsNew();
    });
    document.getElementById('thermSoaUpdateBtn')?.addEventListener('click', () => {
      this.updateSelectedSoaDevice();
    });
    document.getElementById('thermSoaDeleteBtn')?.addEventListener('click', () => {
      this.deleteSelectedSoaDevice();
    });
    document.getElementById('thermSoaVdsMaxInput')?.addEventListener('change', () => {
      const vMaxInp = document.getElementById('thermSoaVdsMaxInput') as HTMLInputElement | null;
      const val = parseFloat(vMaxInp?.value || '60');
      if (isFinite(val) && val > 0) {
        this.soaCurveSet.vdsMaxRated = val;
        this.drawSoaCanvas();
      }
    });
    document.getElementById('thermSoaEditCurveSelect')?.addEventListener('change', (e: any) => {
      this.soaEditCurveKey = e.target.value as SoaPulseKey;
      this.renderSoaBreakpointTable();
    });
    document.getElementById('thermSoaAddRowBtn')?.addEventListener('click', () => {
      const pts = this.soaCurveSet.curves[this.soaEditCurveKey];
      const last = pts[pts.length - 1] || { vds: 10, id: 10 };
      pts.push({ vds: Number((last.vds * 1.2).toFixed(2)), id: Number((last.id * 0.8).toFixed(2)) });
      this.renderSoaBreakpointTable();
    });
    document.getElementById('thermSoaApplyTableBtn')?.addEventListener('click', () => {
      this.readSoaBreakpointTable();
      this.runDynamicSoa();
    });
    document.getElementById('thermRunSoaBtn')?.addEventListener('click', () => {
      this.readSoaBreakpointTable();
      this.runDynamicSoa();
    });
    document.getElementById('thermSoaJumpBtn')?.addEventListener('click', () => {
      if (!this.lastSoaResult || this.lastSoaResult.worstIndex === null || !this.lastSoaVdsChId) {
        this.app.showToast('当前没有可跳转的越限或最严苛应力采样点。', 'warn');
        return;
      }
      this.app.jumpToSampleIndex(this.lastSoaVdsChId, this.lastSoaResult.worstIndex);
      this.app.showToast(
        `已跳转至最严苛 SOA 采样点 @ ${formatEng(this.lastSoaResult.worstTime || 0, 's', 4)} (Vds=${this.lastSoaResult.worstVds.toFixed(1)}V, Id=${this.lastSoaResult.worstId.toFixed(1)}A)`,
        this.lastSoaResult.pass ? 'info' : 'warn'
      );
    });

    // Tab 4 controls (BLDC FOC 6-MOS)
    document.getElementById('focLoadDemoBtn')?.addEventListener('click', () => this.loadFoc3PhDemoTab());
    document.getElementById('focApplyStarterBtn')?.addEventListener('click', () => {
      const starterValues: Record<string, string> = {
        focVbusSelect: '__const__',
        focVbusConstInput: '13.5',
        focTambInput: '25',
        focModSelect: 'SVPWM',
        focModDepthInput: '0.85',
        focPfAngleInput: '0',
        focFswKhzInput: '20',
        focTdeadNsInput: '500',
        focAlphaInput: '0.45',
        focVsdInput: '0.9',
      };
      for (const [id, value] of Object.entries(starterValues)) {
        const input = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
        if (input) input.value = value;
      }
      this.sharedRdsOnTj.syncFromExternal(false);
      this.invalidateFocCaches(true);
      this.app.showToast('已应用 12V 汽车供电起算工况（标称 13.5V）；器件损耗参数仍须按实际 MOS/DPT 数据核对。', 'info');
    });
    document.getElementById('focRunSimBtn')?.addEventListener('click', () => this.runFocSimulation());
    const benchFile = document.getElementById('focBenchCsvInput') as HTMLInputElement | null;
    let benchRead = 0;
    benchFile?.addEventListener('change', async () => {
      const request = ++benchRead;
      const file = benchFile.files?.[0];
      const output = document.getElementById('focBenchComparison');
      if (!file || !output) return;
      benchFile.value = '';
      const model = this.lastFocSteadyResult;
      output.textContent = `正在读取 ${file.name}…`;
      try {
        const csv = await file.text();
        if (request !== benchRead || model !== this.lastFocSteadyResult) return;
        const measured = reconcileBenchCsv(csv);
        const mismatch = model ? checkBenchOperatingPoint(measured, model) : ['先计算对应的稳态工况'];
        const comparison = (label: string, value: number | null, prediction: number | null | undefined, unit: string) => {
          if (value === null) return `${label} · 缺少实测`;
          const text = `${label} · 实测 ${value.toFixed(3)} ${unit}`;
          return typeof prediction === 'number' && Number.isFinite(prediction)
            ? `${text} · 模型 ${prediction.toFixed(3)} ${unit} · 实测减模型 ${(value - prediction).toFixed(3)} ${unit}`
            : text;
        };
        const comparable = model && model.steadyConverged && !model.thermalRunaway && mismatch.length === 0
          ? model : null;
        output.textContent = [
          `${file.name} · ${measured.sampleCount} 点 · ${measured.durationSec.toFixed(4)} s · ${model?.resultQualification ?? '无稳态模型'}`,
          ...mismatch,
          comparable ? '窗口工况匹配，显示实测与模型差值。' : '当前仅显示窗口实测统计，模型差值待核对。',
          comparison('逆变器端 Vdc', measured.vdcV, comparable?.vBusConstV, 'V'),
          comparison('转速', measured.speedRpm, comparable?.mechanicalSpeedRpm, 'rpm'),
          comparison('轴端扭矩', measured.torqueNm, comparable?.torqueNm, 'N·m'),
          comparison('逆变器端 DC 功率', measured.dcInputW, null, 'W'),
          comparison('轴功率', measured.shaftW, comparable?.mechanicalPowerW, 'W'),
          comparison('电机输入有功', measured.motorW, comparable?.motorElectricalPowerW, 'W'),
          comparison('电机输入减轴功率', measured.motorLossW, null, 'W'),
          comparison('DC 输入减电机输入 / 模型六管损耗', measured.inverterLossW, comparable?.pInverterTotalW, 'W'),
          '总损耗差包含栅驱、分流器、铜箔等未入模损耗及仪表误差。',
          comparison('PCB 板温', measured.boardC, comparable?.tBoardSteadyC, '°C'),
          ...Object.entries(measured.channelMeans).map(([field, value]) =>
            `${field} ${field.startsWith('I') ? 'RMS' : '均值'} · ${value.toFixed(4)}`),
        ].join('\n');
      } catch (error) {
        if (request === benchRead && model === this.lastFocSteadyResult) {
          output.textContent = error instanceof Error ? error.message : String(error);
        }
      }
    });
    document.getElementById('focRunSteadyBtn')?.addEventListener('click', () => this.runFocSteadyState());
    document.getElementById('focRunVoltageEnvelopeBtn')?.addEventListener('click', () => this.runFocVoltageEnvelope());
    document.getElementById('focInjectBtn')?.addEventListener('click', () => this.injectFocTracesToScope());
    document.getElementById('focRunSweepBtn')?.addEventListener('click', () => this.runFocControlSweepAnalysis());
    document.getElementById('focRunStallBtn')?.addEventListener('click', () => this.runFocStallAnalysis());

    // Mission Profile controls
    document.getElementById('focMissionPresetBtn')?.addEventListener('click', () => {
      try {
        const { ctrl } = this.readFocParams();
        this.missionStages = createAutomotive12VMissionProfilePreset(ctrl);
      } catch {
        this.missionStages = createAutomotive12VMissionProfilePreset();
      }
      this.renderMissionStageTable();
      this.app.showToast('已载入 12V 汽车起动-巡航-堵转-冷却 4 阶段默认任务剖面。', 'info');
    });
    document.getElementById('focMissionAddStageBtn')?.addEventListener('click', () => {
      let baseVbus = 13.5;
      let baseTamb = 25;
      try {
        const { ctrl } = this.readFocParams();
        baseVbus = ctrl.vBusConstV;
        baseTamb = ctrl.tAmbC;
      } catch {
        // fallback defaults
      }
      this.missionStages.push({
        id: `stage_${Date.now().toString(36)}`,
        label: `阶段 ${this.missionStages.length + 1}`,
        mode: 'rotating',
        durationSec: 10,
        iqPeakA: 25,
        electricalFrequencyHz: 150,
        vBusV: baseVbus,
        modDepthM: 0.75,
        pfAngleDeg: 0,
        tAmbC: baseTamb,
      });
      this.renderMissionStageTable();
    });
    document.getElementById('focMissionExportBtn')?.addEventListener('click', () => {
      const payload = {
        schema: 'wave-test-foc-mission-profile-v1',
        repeatCycles: Math.max(1, Math.min(20, Math.round(this.readFiniteInput('focMissionCyclesInput', 3)))),
        tjLimitC: this.readFiniteInput('focMissionTjLimitInput', 150),
        stages: this.missionStages,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'foc-thermal-mission-profile.json';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 600);
      this.app.showToast(`已导出 ${this.missionStages.length} 阶段热任务剖面 JSON。`, 'info');
    });
    const missionFileInp = document.getElementById('focMissionFileInput') as HTMLInputElement | null;
    document.getElementById('focMissionImportBtn')?.addEventListener('click', () => missionFileInp?.click());
    missionFileInp?.addEventListener('change', async () => {
      const file = missionFileInp.files?.[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.stages) ? parsed.stages : null;
        if (!arr || arr.length === 0) throw new Error('JSON 须包含非空 stages 数组');
        this.missionStages = arr.map((raw: any, i: number) => ({
          id: typeof raw.id === 'string' ? raw.id : `imp_${i + 1}`,
          label: String(raw.label || `阶段 ${i + 1}`),
          mode: raw.mode === 'locked_rotor' ? 'locked_rotor' : 'rotating',
          durationSec: Math.max(0.001, Number(raw.durationSec) || 5),
          iqPeakA: Number(raw.iqPeakA) || 0,
          idPeakA: Number.isFinite(Number(raw.idPeakA)) ? Number(raw.idPeakA) : undefined,
          electricalFrequencyHz: Math.max(0, Number(raw.electricalFrequencyHz) || 0),
          electricalAngleDeg: Number.isFinite(Number(raw.electricalAngleDeg)) ? Number(raw.electricalAngleDeg) : undefined,
          vBusV: Math.max(1, Number(raw.vBusV) || 13.5),
          modDepthM: raw.modDepthM == null ? 0.7 : Number(raw.modDepthM),
          modulation: raw.modulation,
          tDeadNs: raw.tDeadNs == null ? undefined : Number(raw.tDeadNs),
          mechanicalSpeedRpm: raw.mechanicalSpeedRpm == null ? undefined : Number(raw.mechanicalSpeedRpm),
          dynoMosReference: raw.dynoMosReference == null ? undefined : {
            rdsOnMohm: Number(raw.dynoMosReference.rdsOnMohm),
            referenceTempC: Number(raw.dynoMosReference.referenceTempC),
            vsdV: Number(raw.dynoMosReference.vsdV),
          },
          pfAngleDeg: Number.isFinite(Number(raw.pfAngleDeg)) ? Number(raw.pfAngleDeg) : 0,
          fswHz: Number.isFinite(Number(raw.fswHz)) ? Number(raw.fswHz) : undefined,
          tAmbC: Number.isFinite(Number(raw.tAmbC)) ? Number(raw.tAmbC) : undefined,
        }));
        if (Number.isFinite(Number(parsed?.repeatCycles))) {
          const cycEl = document.getElementById('focMissionCyclesInput') as HTMLInputElement | null;
          if (cycEl) cycEl.value = String(Math.max(1, Math.min(20, Math.round(Number(parsed.repeatCycles)))));
        }
        if (Number.isFinite(Number(parsed?.tjLimitC))) {
          const limEl = document.getElementById('focMissionTjLimitInput') as HTMLInputElement | null;
          if (limEl) limEl.value = String(Number(parsed.tjLimitC));
        }
        this.renderMissionStageTable();
        this.app.showToast(`已导入 ${this.missionStages.length} 阶段热任务剖面。`, 'info');
      } catch (err: any) {
        this.app.showToast(`任务剖面 JSON 导入失败：${err?.message || err}`, 'error');
      } finally {
        missionFileInp.value = '';
      }
    });
    document.getElementById('focRunMissionBtn')?.addEventListener('click', () => this.runFocMissionProfile());
    document.getElementById('focInjectMissionBtn')?.addEventListener('click', () => this.injectMissionResultToScope());

    // Derating Curve controls
    document.getElementById('focRunDeratingBtn')?.addEventListener('click', () => this.runFocDeratingCurve());
    document.getElementById('focExportDeratingCsvBtn')?.addEventListener('click', () => {
      if (!this.lastDeratingResult) {
        this.app.showToast('请先点击“计算降额曲线”，再导出 CSV 标定表。', 'warn');
        return;
      }
      const blob = new Blob([`\uFEFF${this.lastDeratingResult.csvContent}`], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `foc-thermal-derating-Tj${Math.round(this.lastDeratingResult.tjLimitC)}C.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 600);
      this.app.showToast(`已导出 ${this.lastDeratingResult.points.length} 点温度×电压降额标定 CSV。`, 'info');
    });
    document.getElementById('focTauSplitMsInput')?.addEventListener('change', () => this.refreshFocModelAndSpice());
    document.getElementById('focTambInput')?.addEventListener('change', () => this.refreshFocModelAndSpice());
    document.getElementById('focRjcOverrideInput')?.addEventListener('change', () => this.refreshFocModelAndSpice());
    document.getElementById('focRjcSpreadPctInput')?.addEventListener('change', () => this.refreshFocModelAndSpice());
    document.getElementById('focTopologyModeSelect')?.addEventListener('change', () => {
      this.refreshFocModelAndSpice();
      this.updatePcbSpatialSummaryBar();
    });
    document.getElementById('focPcbCopperOzInput')?.addEventListener('change', () => {
      this.refreshFocModelAndSpice();
      this.updatePcbSpatialSummaryBar();
    });
    document.getElementById('focPcbPitchMmInput')?.addEventListener('change', () => {
      this.refreshFocModelAndSpice();
      this.updatePcbSpatialSummaryBar();
    });
    document.getElementById('focPcbSpatialJsonInput')?.addEventListener('change', () => {
      try {
        this.refreshFocModelAndSpice();
        this.updatePcbSpatialSummaryBar();
      } catch (err) {
        this.updatePcbSpatialSummaryBar(err instanceof Error ? err.message : String(err));
        this.app.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    });
    document.getElementById('focPcbSpatialJsonFileInput')?.addEventListener('change', async (ev) => {
      const file = (ev.target as HTMLInputElement).files?.[0];
      if (!file) return;
      try {
        const raw = await file.text();
        parsePcbSpatialImportJson(raw);
        const target = document.getElementById('focPcbSpatialJsonInput') as HTMLTextAreaElement | null;
        if (target) target.value = raw;
        this.refreshFocModelAndSpice();
        this.updatePcbSpatialSummaryBar();
        this.app.showToast(`已导入 PCB 热网络：${file.name}`, 'info');
      } catch (err) {
        const target = document.getElementById('focPcbSpatialJsonInput') as HTMLTextAreaElement | null;
        if (target) target.value = '';
        this.invalidateFocCaches(true);
        const msg = err instanceof Error ? err.message : String(err);
        this.updatePcbSpatialSummaryBar(msg);
        this.app.showToast(`PCB 热网络导入失败：${msg}`, 'error');
      }
    });
    document.getElementById('focPcbSpatialTemplateBtn')?.addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(createPcbSpatialImportTemplate(), null, 2)], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = 'wave-test-pcb-thermal-template.json';
      document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url);
    });
    document.getElementById('focPcbSpatialExportCurrentBtn')?.addEventListener('click', () => {
      try {
        const model = this.getActiveFocModel();
        const doc = exportPcbSpatialDocumentFromModel(model);
        const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a'); a.href = url; a.download = 'wave-test-pcb-thermal-current.json';
        document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url);
        this.app.showToast('已导出当前六区 PCB 热网络 JSON 档案。', 'info');
      } catch (err) {
        this.app.showToast(`导出当前六区 PCB 热网络失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    });
    mountLibraryControls(()=>{this.sharedRdsOnTj.syncFromExternal(false);this.invalidateFocCaches(true);});
    document.getElementById('focApplyBuk7ProfileBtn')?.addEventListener('click', () => {
      const setValue = (id: string, value: string) => {
        const input = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
        if (input) input.value = value;
      };
      const setChecked = (id: string, checked: boolean) => {
        const input = document.getElementById(id) as HTMLInputElement | null;
        if (input) input.checked = checked;
      };
      setValue('focRdsInput', String(BUK7Q6R0_40H_PROFILE.rdsOn.typicalMohm));
      setValue('focRds25ReferenceVgsInput', String(BUK7Q6R0_40H_PROFILE.rdsOn.referenceGateVoltageV));
      // 10 V is only the datasheet's RDS(on) test condition. The profile deliberately
      // leaves the user's confirmation unchecked until the actual gate waveform is verified.
      setValue('focRdsOperatingVgsInput', String(BUK7Q6R0_40H_PROFILE.rdsOn.referenceGateVoltageV));
      setValue('focRdsTempCurveJsonInput', createBuk7Q6R0_40HRdsCurveJson());
      setValue('focVsdInput', String(BUK7Q6R0_40H_PROFILE.bodyDiode.vsdTypicalV));
      setValue('focEswInput', '');
      setValue('focEossInput', '');
      setValue('focQrrInput', String(BUK7Q6R0_40H_PROFILE.recoveredCharge.qrNc));
      // Esw/Eoss reference conditions are independent from the datasheet Qr test conditions.
      setValue('focVrefInput', '13.5');
      setValue('focQrrIrefInput', String(BUK7Q6R0_40H_PROFILE.recoveredCharge.referenceCurrentA));
      setValue('focQrrReferenceVdsInput', String(BUK7Q6R0_40H_PROFILE.recoveredCharge.testVdsV));
      setValue('focQrrReferenceDiDtInput', String(BUK7Q6R0_40H_PROFILE.recoveredCharge.testDiDtAperUs));
      setValue('focQrrReferenceTjInput', String(BUK7Q6R0_40H_PROFILE.recoveredCharge.testJunctionTemperatureC));
      setValue('focQrrReferenceVgsInput', String(BUK7Q6R0_40H_PROFILE.recoveredCharge.testGateVoltageV));
      setValue('focRjcOverrideInput', String(BUK7Q6R0_40H_PROFILE.thermal.rthJunctionToMountingBaseMaxCPerW));
      setValue('focEossCurveModeSelect', 'scalar');
      setValue('focEossCurveInput', '');
      setValue('focEossCurveJsonInput', '');
      setValue('focEossCurveCsvInput', '');
      setChecked('focRdsConfirmedChk', false);
      setChecked('focEonIncludesQrrChk', false);
      setChecked('focEossIncludedChk', false);
      setChecked('focQrrIncludesQossChk', true);
      const profileNote = document.getElementById('focBuk7ProfileNote');
      if (profileNote) {
        profileNote.classList.remove('hidden');
        profileNote.innerHTML = [
          `<b>${BUK7Q6R0_40H_PROFILE.manufacturer} ${BUK7Q6R0_40H_PROFILE.partNumber}</b> 已载入：RDS(on)=${BUK7Q6R0_40H_PROFILE.rdsOn.typicalMohm.toFixed(1)}mΩ typ（25°C、VGS=10V、ID=20A；max=${BUK7Q6R0_40H_PROFILE.rdsOn.maxMohm.toFixed(1)}mΩ）；VSD=${BUK7Q6R0_40H_PROFILE.bodyDiode.vsdTypicalV.toFixed(1)}V typ；Qr=${BUK7Q6R0_40H_PROFILE.recoveredCharge.qrNc}nC（Is=16A、VDS=20V、di/dt=−100A/µs、VGS=0V、Tj=25°C，包含电容性恢复）；Rθ(j-mb)=${BUK7Q6R0_40H_PROFILE.thermal.rthJunctionToMountingBaseTypicalCPerW.toFixed(2)}°C/W typ / ${BUK7Q6R0_40H_PROFILE.thermal.rthJunctionToMountingBaseMaxCPerW.toFixed(2)}°C/W max。`,
          `<b>重要：</b>Esw/Eon/Eoff 数据手册未给出，保持空白；不要从 td(on)/tr/td(off)/tf 推算能量。Qr=13nC 的参考电流独立设为 16A；其测试 VDS=20V、di/dt=−100A/µs、VGS=0V、Tj=25°C。Esw/Eoss 的 Vref 仍设为 13.5V，绝不复用 Qr 测试 VDS。Qr 已按 Nexperia 定义包含 Qoss，本标量路径禁止再叠加独立 Eoss。温度曲线的表格锚点为精确典型值，其他点为 Fig.12 图线数字化近似。`,
          `<b>必须核实：</b>当前 Vgs,on 暂以 10V（数据手册测试条件）起算，必须与实际 MOS Gate-Source 导通波形核对；Rds 确认框保持未勾选。Rth(j-mb) 使用数据手册最大值 2.3°C/W 作保守的结到安装基准面热阻锚点；只有当热网络 JC 端确实对应器件 mounting base 时才可这样映射，绝不代表 PCB 到环境热阻。`,
          `<b>40V 额定值：</b>9–16V 是直流母线范围，不代表 VDS 峰值一定安全；还必须检查换流尖峰和线束/布局寄生造成的 VDS 过冲。`
        ].map((line) => `<div class="mb-1">${line}</div>`).join('');
      }
      this.activeFocHandoffNote = '已载入 Nexperia BUK7Q6R0-40H 数据手册预设；六管共用该器件参数。DPT LUT 若已启用，请确认其器件型号和测试口径一致。';
      this.sharedRdsOnTj.syncFromExternal(false);
      this.invalidateFocCaches(true);
      this.app.showToast('已载入 BUK7Q6R0-40H 数据手册参数；Eon/Eoff 未伪造，仍需实际 DPT 或波形数据。', 'info');
    });

    // Note: focRdsTempCurveJsonInput / TemplateBtn / FileInput are owned once by SharedRdsOnTjController
    document.getElementById('focEonIncludesQrrChk')?.addEventListener('change', () => this.invalidateFocCaches(true));
    document.getElementById('focEossCurveJsonInput')?.addEventListener('change', () => {
      this.syncSharedCossCardUI();
      this.invalidateFocCaches(true);
    });
    document.getElementById('focEossCurveJsonTemplateBtn')?.addEventListener('click', () => {
      const kind = ((document.getElementById('focEossCsvKindSelect') as HTMLSelectElement | null)?.value || 'qoss_nc') as 'eoss_uj' | 'qoss_nc' | 'coss_pf';
      const template = createEossCurveImportTemplate(kind);
      const target = document.getElementById('focEossCurveJsonInput') as HTMLTextAreaElement | null;
      if (target) target.value = JSON.stringify(template, null, 2);
      const mode = document.getElementById('focEossCurveModeSelect') as HTMLSelectElement | null;
      if (mode) mode.value = 'custom_json';
      this.syncSharedCossCardUI();
      this.invalidateFocCaches(true);
      this.app.showToast(`已生成 ${kind} 器件曲线 JSON 模板；请替换为具体器件数据后导入。`, 'info');
    });
    document.getElementById('focEossCurveJsonFileInput')?.addEventListener('change', async (ev) => {
      const file = (ev.target as HTMLInputElement).files?.[0];
      if (!file) return;
      try {
        const raw = await file.text();
        parseEossCurveImportJson(raw);
        const target = document.getElementById('focEossCurveJsonInput') as HTMLTextAreaElement | null;
        if (target) target.value = raw;
        this.syncSharedCossCardUI();
        this.invalidateFocCaches(true);
        this.app.showToast(`已载入器件 Eoss JSON：${file.name}`, 'info');
      } catch (err) {
        const target = document.getElementById('focEossCurveJsonInput') as HTMLTextAreaElement | null;
        if (target) target.value = '';
        this.syncSharedCossCardUI();
        this.invalidateFocCaches(true);
        this.app.showToast(`Eoss JSON 导入失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    });
    document.getElementById('focEossCurveCsvInput')?.addEventListener('change', () => {
      this.syncSharedCossCardUI();
      this.invalidateFocCaches(true);
    });
    for (const id of ['focEossCsvKindSelect', 'focEossCsvVoltageUnitSelect', 'focEossCsvValueUnitSelect']) {
      document.getElementById(id)?.addEventListener('change', () => {
        this.syncSharedCossCardUI();
        this.invalidateFocCaches(true);
      });
    }
    document.getElementById('focEossCurveCsvFileInput')?.addEventListener('change', async (ev) => {
      const file = (ev.target as HTMLInputElement).files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const target = document.getElementById('focEossCurveCsvInput') as HTMLTextAreaElement | null;
        if (target) target.value = text;
        this.syncSharedCossCardUI();
        this.invalidateFocCaches(true);
        this.app.showToast(`已载入 Eoss CSV：${file.name}；请核对曲线类型和单位后运行。`, 'info');
      } catch (err) {
        this.app.showToast(`Eoss CSV 读取失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    });
    document.getElementById('focEossIncludedChk')?.addEventListener('change', () => this.invalidateFocCaches(true));
    document.getElementById('focEossCurveModeSelect')?.addEventListener('change', (ev) => {
      const mode = (ev.target as HTMLSelectElement).value;
      const inp = document.getElementById('focEossCurveInput') as HTMLInputElement | null;
      if (inp) {
        if (mode === 'preset_si_80v') inp.value = '0:0, 12:18, 24:31, 48:50, 60:58, 80:72';
        else if (mode === 'preset_sic_650v') inp.value = '0:1400, 25:620, 100:240, 200:145, 400:98, 650:78';
      }
      this.syncSharedCossCardUI();
      this.invalidateFocCaches(true);
    });
    document.getElementById('focEossCsvKindSelect')?.addEventListener('change', (ev) => {
      const kind = (ev.target as HTMLSelectElement).value;
      const unitSelect = document.getElementById('focEossCsvValueUnitSelect') as HTMLSelectElement | null;
      if (!unitSelect) return;
      const allowed = kind === 'eoss_uj' ? ['uJ', 'nJ', 'mJ'] : kind === 'qoss_nc' ? ['nC', 'uC'] : ['pF', 'nF'];
      unitSelect.innerHTML = allowed.map((u) => `<option value="${u}">${u}</option>`).join('');
      this.invalidateFocCaches(true);
    });

    // Tab 5 controls (DPT single-pulse switching verifier)
    document.getElementById('dptLoadDemoBtn')?.addEventListener('click', () => this.loadDptDemoTab());
    document.getElementById('dptRunBtn')?.addEventListener('click', () => {
      this.runDptAnalysis();
    });
    document.getElementById('dptRegimeSelect')?.addEventListener('change', () => {
      this.getSharedOperatingRegime();
      this.lastFullRangeFingerprint = '';
      this.dptFieldManualOverride.duty = false;
      this.syncDptMeasuredParamsFromScope(false);
      this.refreshSingleLegIdleOrStatusUI();
      if (this.lastDptResult || this.lastDptSnapshot) {
        this.runDptAnalysis();
      }
    });
    document.getElementById('dptVbusOverrideInput')?.addEventListener('input', () => {
      this.dptFieldManualOverride.vbus = true;
      this.updateDptMeasuredBadges();
    });
    document.getElementById('dptAvgFswInput')?.addEventListener('input', () => {
      this.dptFieldManualOverride.fsw = true;
      this.updateDptMeasuredBadges();
      this.refreshDptAveragedPowerDisplays();
    });
    document.getElementById('dptDutyInput')?.addEventListener('input', () => {
      this.dptFieldManualOverride.duty = true;
      this.updateDptMeasuredBadges();
      this.refreshDptAveragedPowerDisplays();
    });
    document.getElementById('dptVsdInput')?.addEventListener('input', () => {
      this.dptFieldManualOverride.vsd = true;
      this.updateDptMeasuredBadges();
      this.refreshDptAveragedPowerDisplays();
    });
    document.getElementById('dptAutoZeroIdsChk')?.addEventListener('change', (ev) => {
      this.sharedAutoZeroIds = (ev.target as HTMLInputElement).checked;
      this.lastFullRangeFingerprint = '';
      this.syncSharedWindowControlsUI();
      if (this.lastDptResult || this.lastDptSnapshot) {
        this.runDptAnalysis();
      }
    });
    document.getElementById('dptEnergyBasisSelect')?.addEventListener('change', (ev) => {
      const val = (ev.target as HTMLSelectElement).value;
      this.dptEnergyBasis =
        val === 'thermal_deoss' || val === 'model_ploss' ? val : 'port';
      if (this.lastDptResult) {
        this.renderDptKpisAndStatus(this.lastDptResult);
        this.refreshDptAveragedPowerDisplays();
      }
    });
    document.getElementById('dptOnEventSelect')?.addEventListener('change', (ev) => {
      const raw = Number((ev.target as HTMLSelectElement).value);
      this.dptSelectedOnEventId = Number.isFinite(raw) ? raw : null;
      this.dptWindowNudgeNs.onStartNs = 0;
      this.dptWindowNudgeNs.onEndNs = 0;
      this.rebuildDptViewFromUnifiedSnapshot();
    });
    document.getElementById('dptOffEventSelect')?.addEventListener('change', (ev) => {
      const raw = Number((ev.target as HTMLSelectElement).value);
      this.dptSelectedOffEventId = Number.isFinite(raw) ? raw : null;
      this.dptWindowNudgeNs.offStartNs = 0;
      this.dptWindowNudgeNs.offEndNs = 0;
      this.rebuildDptViewFromUnifiedSnapshot();
    });
    document.getElementById('dptPrevPulseBtn')?.addEventListener('click', () => {
      this.stepDptPairedPulse(-1);
    });
    document.getElementById('dptNextPulseBtn')?.addEventListener('click', () => {
      this.stepDptPairedPulse(1);
    });
    document.getElementById('dptConfirmWindowBtn')?.addEventListener('click', () => {
      const key = this.getCurrentDptWindowConfirmKey();
      if (!key) return;
      this.confirmedDptWindowKeys.add(key);
      if (this.lastDptResult) {
        this.renderDptKpisAndStatus(this.lastDptResult);
        this.drawDptCanvas();
      }
      this.app.showToast('已确认当前 DPT 开关判窗，标记已更新为「已人工确认」。', 'info');
    });
    document.getElementById('dptJumpNextOkBtn')?.addEventListener('click', () => {
      this.jumpDptToNextNormalPulse();
    });
    const nudgeDpt = (edge: 'start' | 'end', deltaNs: number) => {
      const targetSel = document.getElementById('dptNudgeTargetSelect') as HTMLSelectElement | null;
      const target = targetSel?.value === 'on' ? 'on' : 'off';
      if (target === 'off') {
        if (edge === 'start') this.dptWindowNudgeNs.offStartNs += deltaNs;
        else this.dptWindowNudgeNs.offEndNs += deltaNs;
      } else {
        if (edge === 'start') this.dptWindowNudgeNs.onStartNs += deltaNs;
        else this.dptWindowNudgeNs.onEndNs += deltaNs;
      }
      this.rebuildDptViewFromUnifiedSnapshot();
    };
    document.getElementById('dptNudgeStartMinusBtn')?.addEventListener('click', () => nudgeDpt('start', -20));
    document.getElementById('dptNudgeStartPlusBtn')?.addEventListener('click', () => nudgeDpt('start', 20));
    document.getElementById('dptNudgeEndMinusBtn')?.addEventListener('click', () => nudgeDpt('end', -20));
    document.getElementById('dptNudgeEndPlusBtn')?.addEventListener('click', () => nudgeDpt('end', 20));
    document.getElementById('dptNudgeResetBtn')?.addEventListener('click', () => {
      this.dptWindowNudgeNs = { offStartNs: 0, offEndNs: 0, onStartNs: 0, onEndNs: 0 };
      this.rebuildDptViewFromUnifiedSnapshot();
    });
    document.getElementById('dptInspectScopeCursorBtn')?.addEventListener('click', () => {
      const res = this.lastDptResult;
      if (!res) return;
      const targetSel = document.getElementById('dptNudgeTargetSelect') as HTMLSelectElement | null;
      const preferOn = targetSel?.value === 'on';
      const win = (preferOn ? res.onWindow : res.offWindow) ?? res.offWindow ?? res.onWindow;
      if (!win) return;
      if (this.app.focusTimeWindowWithCursors(win.startTime, win.endTime)) {
        this.app.showToast('已在示波器定位该 DPT 窗口并放置 X1–X2 游标复核。', 'info');
      }
    });
    document.getElementById('dptResetMeasuredParamsBtn')?.addEventListener('click', () => {
      this.dptFieldManualOverride = { fsw: false, duty: false, deadTime: false, vbus: false, vsd: false };
      this.syncDptMeasuredParamsFromScope(true);
      this.updateDptPulseDutyDisplay();
      this.refreshDptAveragedPowerDisplays();
      this.app.showToast('已恢复波形自动测量的 Vbus、f_sw、Duty 与续流压降 V_SD。', 'info');
    });
    for (const id of ['dptMatrixTjInput', 'dptMatrixRgonInput', 'dptMatrixRgoffInput']) {
      document.getElementById(id)?.addEventListener('input', () => {
        const confirmation = document.getElementById('dptMatrixConditionConfirmedChk') as HTMLInputElement | null;
        if (confirmation) confirmation.checked = false;
      });
    }
    document.getElementById('dptClearMatrixBtn')?.addEventListener('click', () => {
      this.dptMatrix = [];
      this.useDptMatrixInFoc = false;
      this.renderDptMatrixTable();
    });
    document.getElementById('dptImportLutBtn')?.addEventListener('click', () => {
      const fileInput = document.getElementById('dptLutFileInput') as HTMLInputElement | null;
      if (fileInput) {
        fileInput.value = '';
        fileInput.click();
      }
    });
    document.getElementById('dptLutFileInput')?.addEventListener('change', async (ev) => {
      const file = (ev.target as HTMLInputElement).files?.[0];
      if (!file) return;
      try {
        const raw = await file.text();
        const imported = parseDptLutImportText(raw);
        this.dptMatrix = imported.points;
        this.useDptMatrixInFoc = false;
        this.renderDptMatrixTable();
        this.app.showToast(
          `已导入 ${imported.points.length} 条 4D DPT 实测点（${imported.format.toUpperCase()}）· ${imported.summary.statusText}；点击「4D LUT 插值注入 FOC」生效。`,
          imported.summary.coversAutomotive9to16V ? 'success' : 'info'
        );
      } catch (err) {
        this.app.showToast(`4D DPT 导入被拦截：${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    });
    document.getElementById('dptTemplateJsonBtn')?.addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(createDptLutImportTemplate('BUK7Q6R0-40H'), null, 2)], {
        type: 'application/json;charset=utf-8',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'wave-test-dpt-4d-lut-template.json';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      this.app.showToast('已下载 4D DPT JSON 实测模板（空白能量字段为 null，填入实测数据后再导入）。', 'info');
    });
    document.getElementById('dptTemplateCsvBtn')?.addEventListener('click', () => {
      const blob = new Blob([createDptLutImportCsvTemplate('BUK7Q6R0-40H')], {
        type: 'text/csv;charset=utf-8',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'wave-test-dpt-4d-lut-template.csv';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      this.app.showToast('已下载 4D DPT CSV 实测模板（覆盖 9/13.5/16V 骨架，填入实测数据后再导入）。', 'info');
    });
    document.getElementById('dptExportJsonBtn')?.addEventListener('click', () => {
      if (this.dptMatrix.length === 0) {
        this.app.showToast('当前 DPT 矩阵为空，无可导出数据。', 'warn');
        return;
      }
      const blob = new Blob([serializeDptLutToJson(this.dptMatrix, 'BUK7Q6R0-40H')], {
        type: 'application/json;charset=utf-8',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'wave-test-dpt-4d-lut-export.json';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      this.app.showToast(`已导出当前 ${this.dptMatrix.length} 条 4D DPT 矩阵 JSON 档案。`, 'info');
    });

    const stallOnlyInputIds = new Set([
      'focStallIpkInput',
      'focStallLimitInput',
      'focStallRsInput',
      'focStallDutyModeSelect',
    ]);
    const handleFocPanelMutation = (ev: Event) => {
      const target = ev.target as HTMLElement | null;
      if (!target?.id || target === benchFile || target.id === 'focMosJsonFile' ||
          target.closest('#focMissionProfileCard, #focDeratingCurveCard') ||
          target.id.startsWith('focMission') || target.id.startsWith('focDerate')) return;
      this.onFocParametersChanged([target.id], stallOnlyInputIds.has(target.id));
    };
    const focPanel = document.getElementById('thermalPanelFoc');
    focPanel?.addEventListener('input', handleFocPanelMutation);
    focPanel?.addEventListener('change', handleFocPanelMutation);

    document.getElementById('focViewTjBtn')?.addEventListener('click', () => {
      this.focCanvasMode = 'tj';
      this.syncFocViewButtons();
      this.drawFocCanvas();
    });
    document.getElementById('focViewStallBtn')?.addEventListener('click', () => {
      this.focCanvasMode = 'stall';
      this.syncFocViewButtons();
      this.drawFocCanvas();
    });
    document.getElementById('focViewSweepBtn')?.addEventListener('click', () => {
      this.focCanvasMode = 'sweep';
      this.syncFocViewButtons();
      this.drawFocCanvas();
    });
    document.getElementById('focViewMissionBtn')?.addEventListener('click', () => {
      this.focCanvasMode = 'mission';
      this.syncFocViewButtons();
      this.drawFocCanvas();
    });
    document.getElementById('focViewDeratingBtn')?.addEventListener('click', () => {
      this.focCanvasMode = 'derating';
      this.syncFocViewButtons();
      this.drawFocCanvas();
    });

    document.getElementById('focCopySpiceBtn')?.addEventListener('click', async () => {
      const box = document.getElementById('focSpiceTextarea') as HTMLTextAreaElement | null;
      if (!box || !box.value.trim()) return;
      try {
        await navigator.clipboard.writeText(box.value);
        this.app.showToast('已复制 7 端口 .subckt INV_6MOS_THERM 到剪贴板。', 'info');
      } catch {
        box.select();
        document.execCommand('copy');
        this.app.showToast('已复制 INV_6MOS_THERM .subckt 到剪贴板。', 'info');
      }
    });
    document.getElementById('focDownloadSpiceBtn')?.addEventListener('click', () => {
      const box = document.getElementById('focSpiceTextarea') as HTMLTextAreaElement | null;
      if (!box || !box.value.trim()) return;
      const blob = new Blob([box.value], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'INV_6MOS_THERM.lib';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      this.app.showToast('已下载 LTspice 模型文件 INV_6MOS_THERM.lib。', 'info');
    });

    const scheduleRedrawIfVisible = () => {
      const modal = document.getElementById('thermalModal');
      if (modal && getComputedStyle(modal).display !== 'none') {
        requestAnimationFrame(() => this.redrawActivePlots());
      }
    };

    window.addEventListener('wvp-drawer-panel-shown', (ev: Event) => {
      const detail = (ev as CustomEvent<{ id?: string }>).detail;
      if (detail?.id === 'thermalModal') {
        requestAnimationFrame(() => this.redrawActivePlots());
      }
    });

    window.addEventListener('wvp-drawer-resized', (ev: Event) => {
      const detail = (ev as CustomEvent<{ id?: string }>).detail;
      if (!detail?.id || detail.id === 'thermalModal') {
        scheduleRedrawIfVisible();
      }
    });

    window.addEventListener('resize', scheduleRedrawIfVisible);
    window.addEventListener('wvp-theme-changed', scheduleRedrawIfVisible);
  }

  private getCanvasTheme() {
    const preset = this.app.getThemePreset();
    const c = preset.canvas;
    const isLight = c.isLight;
    return {
      isLight,
      bg: c.bg,
      grid: c.grid,
      frame: c.frame,
      axisText: c.axisText,
      titleText: isLight ? '#0f172a' : '#cbd5e1',
      emptyText: isLight ? '#64748b' : '#64748b',
      yellowDot: isLight ? 'rgba(180, 83, 9, 0.85)' : 'rgba(250, 204, 21, 0.82)',
      yellow: isLight ? '#b45309' : '#facc15',
      cyan: isLight ? '#0284c7' : '#22d3ee',
      sky: isLight ? '#0369a1' : '#38bdf8',
      skyFill: isLight ? 'rgba(2, 132, 199, 0.28)' : 'rgba(56, 189, 248, 0.35)',
      green: isLight ? '#059669' : '#4ade80',
      orange: isLight ? '#c2410c' : '#fb923c',
      orangeStroke: isLight ? 'rgba(194, 65, 12, 0.85)' : 'rgba(251, 146, 60, 0.85)',
      orangeMarker: isLight ? 'rgba(234, 88, 12, 0.72)' : 'rgba(251, 146, 60, 0.7)',
      pink: isLight ? '#be185d' : '#f472b6',
      purple: isLight ? '#6d28d9' : '#a78bfa',
      rose: isLight ? '#e11d48' : '#fb7185',
      red: isLight ? '#dc2626' : '#f43f5e',
      redDashed: isLight ? 'rgba(220, 38, 38, 0.72)' : 'rgba(248, 113, 113, 0.75)',
      dashedRef: isLight ? 'rgba(71, 85, 105, 0.45)' : 'rgba(148, 163, 184, 0.35)',
      trajStroke: isLight ? 'rgba(51, 65, 85, 0.45)' : 'rgba(226, 232, 240, 0.45)',
      trajDot: isLight ? 'rgba(2, 132, 199, 0.72)' : 'rgba(34, 211, 238, 0.65)',
      tBoard: isLight ? '#475569' : '#94a3b8',
      focColors: isLight
        ? ['#be185d', '#e11d48', '#0284c7', '#2563eb', '#059669', '#d97706']
        : ['#f472b6', '#fb7185', '#22d3ee', '#38bdf8', '#4ade80', '#facc15'],
    };
  }

  private syncPlotButtons(): void {
    const activeCls = 'px-2 py-0.5 rounded-xs bg-cyan-600 text-slate-950 font-semibold text-[11px] cursor-pointer';
    const idleCls = 'px-2 py-0.5 rounded-xs text-slate-300 hover:text-white text-[11px] cursor-pointer';
    const linBtn = document.getElementById('thermLinTimeBtn');
    const logBtn = document.getElementById('thermLogTimeBtn');
    if (linBtn) linBtn.className = this.timeScaleMode === 'lin' ? activeCls : idleCls;
    if (logBtn) logBtn.className = this.timeScaleMode === 'log' ? activeCls : idleCls;

    const specBtn = document.getElementById('thermSubSpecBtn');
    const structBtn = document.getElementById('thermSubStructBtn');
    const residBtn = document.getElementById('thermSubResidBtn');
    if (specBtn) specBtn.className = this.subPlotMode === 'spectrum' ? activeCls : idleCls;
    if (structBtn) structBtn.className = this.subPlotMode === 'structure' ? activeCls : idleCls;
    if (residBtn) residBtn.className = this.subPlotMode === 'residual' ? activeCls : idleCls;
  }

  private async runDeconvolution(batchId?:string,manual=false): Promise<PathModel|undefined> {
    const tab = this.app.getActiveTab();
    if(!batchId)rcLibrary.current=undefined;
    const chId = batchId ?? this.getTab1TempId();
    const ch = tab?.channels[chId];
    if (!tab || !ch) {
      this.app.showToast('请先选择温度 / PCB / TSEP 通道。', 'warn');
      return;
    }

    const powerSourceMode = (document.getElementById('thermPowerModeSelect') as HTMLSelectElement)?.value || 'manual';
    if (powerSourceMode === 'auto_vi') {
      const viRes = this.computeAndApplyViPower(false);
      if (!viRes) {
        this.app.showToast('Auto V×I 功率计算失败或结果 ≤ 0 W，已阻断热阻反演。', 'error');
        return;
      }
    } else if (powerSourceMode === 'power_ch') {
      const pChVal = this.readAndApplyPowerChannel(false);
      if (pChVal === null || !isFinite(pChVal) || pChVal <= 0) {
        this.app.showToast('Power 通道平均耗散功率无效或 ≤ 0 W，已阻断热阻反演。', 'error');
        return;
      }
    }

    const mode = ((document.getElementById('thermModeSelect') as HTMLSelectElement)?.value || 'heating') as ThermalInputMode;
    const thermalPathMode = ((document.getElementById('thermPathModeSelect') as HTMLSelectElement)?.value || 'junction_ambient') as ThermalPathMode;
    const rawPadSpread = parseFloat((document.getElementById('thermPadSpreadInput') as HTMLInputElement)?.value ?? '0');
    const padSpreadRthCPerW = Number.isFinite(rawPadSpread) ? Math.max(0, rawPadSpread) : 0;
    if ((document.getElementById('thermPowerModeSelect') as HTMLSelectElement)?.value === 'auto_vi' &&
        !this.computeAndApplyViPower(true)) return;
    const powerW = parseFloat((document.getElementById('thermPowerWInput') as HTMLInputElement)?.value || '');
    const gate = ((document.getElementById('thermGateSelect') as HTMLSelectElement)?.value || 'entire') as 'entire' | 'view' | 'cursors';
    const autoT0 = (document.getElementById('thermAutoT0Chk') as HTMLInputElement)?.checked ?? true;
    const tBlankMs = parseFloat((document.getElementById('thermTBlankMsInput') as HTMLInputElement)?.value || '0.15');
    const targetOrder = parseInt((document.getElementById('thermOrderSelect') as HTMLSelectElement)?.value || '4', 10);

    if (!isFinite(powerW) || powerW <= 0) {
      this.app.showToast('Step Power ΔP (W) 必须严格大于 0，已阻断热阻反演。', 'error');
      return;
    }

    const rng = getChannelGateRange(tab, ch, gate);
    try {
      const tempVal = validateTemperatureChannel(ch);
      const meanAc = ch.coupling === 'AC' ? computeChannelMean(ch) : 0;
      const tempArr = new Float64Array(ch.v.length);
      for (let i = 0; i < ch.v.length; i++) {
        tempArr[i] = getChannelDisplayValue(ch, i, meanAc) * tempVal.scale + tempVal.offsetC;
      }
      const res = await deconvolveThermalImpedanceAccelerated(ch.t, tempArr, {
        mode,
        powerW,
        tStart: rng.tStart,
        tEnd: rng.tEnd,
        autoT0,
        tBlankSec: isFinite(tBlankMs) && tBlankMs >= 0 ? tBlankMs * 1e-3 : 0.15e-3,
        targetOrder,
        thermalPathMode,
        padSpreadRthCPerW,
      });
      if (tempVal.warning) {
        res.warnings.unshift(tempVal.warning);
      }

      if(this.app.getActiveTab()!==tab)return;
      const path:PathModel={
        name:'',kind:'Foster',plane:thermalPathMode==='pad_ambient'?'pad':'junction',
        stages:res.reducedFoster.map(({r,c})=>({r,c})),score:res.rSquared,
        origin:`${tab.fileName} · ${ch.name} · ${powerW}W · ${rng.tStart??ch.t[0]}–${rng.tEnd??ch.t[ch.t.length-1]}s · ${res.tAmbC}°C`
      };
      if(batchId)return res.physicsAudit.status==='failed'?undefined:path;
      if(res.physicsAudit.status!=='failed'){
        rcLibrary.current=path;
        if(manual)rcLibrary.auto?.(path);
      }
      this.lastDeconv = res;
      const rthTag = res.thermalPathMode === 'pad_ambient' ? 'Rth,pad-a' : 'Rth';
      const audit = res.physicsAudit;
      if (audit.status !== 'failed') {
        this.activeCauerStages = res.reducedCauer.map((s) => ({ ...s }));
        this.activePathMode = res.thermalPathMode;
        this.activeTambC = res.tAmbC;
        this.focModelSource = 'tab1_extracted';
        this.cauerSourceLabel = `Tab 1 Extracted (${res.reducedCauer.length}-Stage, ${rthTag}=${res.totalRthCauer.toFixed(3)} °C/W)`;
        this.updateCauerSummaryBox();
        this.refreshFocModelAndSpice();
        const tambInp = document.getElementById('thermLossTambInput') as HTMLInputElement | null;
        if (tambInp) tambInp.value = res.tAmbC.toFixed(1);
      }
      this.renderDeconvMetricsAndTables(res);
      this.drawDeconvMainCanvas();
      this.drawDeconvSubCanvas();

      if (audit.status === 'failed') {
        this.app.showToast(`热模型拟合判定失败：${audit.summary}`, 'error');
      } else if (audit.status === 'reduced') {
        this.app.showToast(
          `已自动重拟合并降阶至 ${audit.effectiveOrder} 阶 (${rthTag}=${res.totalRthCauer.toFixed(3)} °C/W, R²=${res.rSquared.toFixed(4)})`,
          'warn'
        );
      } else {
        this.app.showToast(
          `已提取 ${res.reducedCauer.length} 阶 Cauer RC 热网络 (R²=${res.rSquared.toFixed(4)}, ${rthTag}=${res.totalRthCauer.toFixed(3)} °C/W)`,
          'info'
        );
      }
    } catch (err: any) {
      this.app.showToast(`热阻反演失败：${err?.message || err}`, 'error');
    }
  }

  private renderDeconvMetricsAndTables(res: ThermalDeconvResult): void {
    const setText = (id: string, txt: string) => {
      const el = document.getElementById(id);
      if (el) el.innerText = txt;
    };
    const isPad = res.thermalPathMode === 'pad_ambient';
    const audit = res.physicsAudit;
    const isFailed = audit.status === 'failed';
    setText('thermStatRthLabel', isPad ? 'Rth,pad-a (焊盘→环境)' : 'Rth Total (Tj→环境)');
    const rthEl = document.getElementById('thermStatRth');
    if (rthEl) {
      rthEl.innerText = isFailed ? `${res.totalRthCauer.toFixed(4)} °C/W (无效)` : `${res.totalRthCauer.toFixed(4)} °C/W`;
      rthEl.className = isFailed
        ? 'wvp-text-danger font-semibold mt-0.5'
        : audit.status === 'reduced'
        ? 'wvp-text-warn font-semibold mt-0.5'
        : 'wvp-text-ok font-semibold mt-0.5';
    }
    setText('thermStatR2', res.rSquared.toFixed(5));
    setText('thermStatRmse', `${res.rmseC.toFixed(3)} °C`);
    setText('thermStatT0', `${formatEng(res.t0Sec, 's', 3)}`);
    setText('thermStatDt', `${formatEng(res.dtMedSec, 's', 2)} (${res.usedLogBinning ? 'Log-Bin' : 'Raw'})`);
    setText('thermStatLambda', `${res.selectedLambda.toExponential(1)}`);
    setText('thermSpiceTitle', isPad ? 'LTspice .subckt PAD_THERM (PAD → TAMB)' : 'LTspice .subckt MOS_THERM (TJ → TAMB)');

    // Physics Audit banner
    const auditBox = document.getElementById('thermPhysicsAuditBox');
    const physBadge = document.getElementById('thermPhysicsBadge');
    const physSum = document.getElementById('thermPhysicsSummary');
    const physMeta = document.getElementById('thermPhysicsMeta');
    const physChecks = document.getElementById('thermPhysicsChecks');
    if (auditBox) {
      auditBox.classList.remove('hidden');
      auditBox.className =
        audit.status === 'valid'
          ? 'wvp-alert-ok border rounded-sm p-2.5 space-y-1.5 text-[11px]'
          : audit.status === 'reduced'
          ? 'wvp-alert-warn border rounded-sm p-2.5 space-y-1.5 text-[11px]'
          : 'wvp-alert-danger border rounded-sm p-2.5 space-y-1.5 text-[11px]';
    }
    if (physBadge) {
      if (audit.status === 'valid') {
        physBadge.innerText = `PHYSICS VALID (${audit.effectiveOrder}-RC)`;
        physBadge.className =
          'wvp-alert-ok border px-2 py-0.5 font-mono text-[10px] font-semibold rounded-xs shrink-0';
      } else if (audit.status === 'reduced') {
        physBadge.innerText = `AUTO-REDUCED (${audit.requestedOrder}→${audit.effectiveOrder}-RC)`;
        physBadge.className =
          'wvp-alert-warn border px-2 py-0.5 font-mono text-[10px] font-semibold rounded-xs shrink-0';
      } else {
        physBadge.innerText = 'FIT FAILED (拟合失败)';
        physBadge.className =
          'wvp-alert-danger border px-2 py-0.5 font-mono text-[10px] font-semibold rounded-xs shrink-0';
      }
    }
    if (physSum) physSum.innerText = audit.summary;
    if (physMeta) {
      const extTxt = isFinite(audit.extrapolationRatio) ? `${audit.extrapolationRatio.toFixed(2)}×` : '∞';
      physMeta.innerText = `外推 ${extTxt} · Z_end=${audit.zMeasuredEnd.toFixed(3)} °C/W · 重拟 ${audit.refitCount} 次`;
    }
    if (physChecks) {
      physChecks.innerHTML = '';
      for (const ck of audit.checks) {
        const chip = document.createElement('span');
        chip.title = ck.detail;
        chip.className = ck.passed
          ? 'px-1.5 py-0.5 bg-[#12161c] border border-emerald-700/40 text-emerald-300 rounded-xs'
          : 'px-1.5 py-0.5 bg-rose-950/70 border border-rose-500/60 text-rose-200 rounded-xs';
        chip.innerText = `${ck.passed ? '✓' : '✗'} ${ck.label}`;
        physChecks.appendChild(chip);
      }
    }

    const applyBtn = document.getElementById('thermApplyToSimBtn') as HTMLButtonElement | null;
    if (applyBtn) {
      applyBtn.disabled = isFailed;
      applyBtn.classList.toggle('opacity-40', isFailed);
      applyBtn.classList.toggle('cursor-not-allowed', isFailed);
    }
    const sendMultiRcBtn = document.getElementById('thermSendRcToMultiSimBtn') as HTMLButtonElement | null;
    if (sendMultiRcBtn) {
      sendMultiRcBtn.disabled = isFailed;
      sendMultiRcBtn.classList.toggle('opacity-40', isFailed);
      sendMultiRcBtn.classList.toggle('cursor-not-allowed', isFailed);
    }
    const injectSmoothBtn = document.getElementById('thermInjectSmoothBtn') as HTMLButtonElement | null;
    if (injectSmoothBtn) {
      injectSmoothBtn.disabled = isFailed;
      injectSmoothBtn.classList.toggle('opacity-40', isFailed);
      injectSmoothBtn.classList.toggle('cursor-not-allowed', isFailed);
    }

    // Warnings banner (skip duplicating audit.summary already displayed in thermPhysicsAuditBox)
    const warnEl = document.getElementById('thermWarningsBox');
    if (warnEl) {
      const extraWarnings = res.warnings.filter((w) => w !== audit.summary);
      if (extraWarnings.length > 0) {
        warnEl.classList.remove('hidden');
        warnEl.innerText = extraWarnings.join(' | ');
      } else {
        warnEl.classList.add('hidden');
        warnEl.innerText = '';
      }
    }

    // Render the effective order after reduction, independently of the requested order.
    const orderText = audit.requestedOrder === res.reducedCauer.length
      ? `${res.reducedCauer.length} 阶`
      : `请求 ${audit.requestedOrder} 阶 → 实际 ${res.reducedCauer.length} 阶`;
    const rthText = `Σ Cauer R = ${res.totalRthCauer.toFixed(4)} °C/W`;
    setText('thermRcTableSummary', isFailed ? `${orderText} · 拟合未通过 · ${rthText}` : `${orderText} · ${rthText}`);
    const tbody = document.getElementById('thermRcTableBody');
    if (tbody) {
      tbody.replaceChildren();
      res.reducedCauer.forEach((c, i) => {
        const f = res.reducedFoster[i];
        const tr = document.createElement('tr');
        tr.className = `border-t border-line hover:bg-hover ${isFailed ? 'opacity-65' : ''}`;
        tr.innerHTML = `
          <th scope="row" class="px-2 py-1 text-accent font-semibold">RC${i + 1}</th>
          <td class="px-2 py-1">${f ? f.r.toFixed(4) : '—'}</td>
          <td class="px-2 py-1">${f ? f.c.toExponential(2) : '—'}</td>
          <td class="px-2 py-1">${f ? f.tau.toExponential(3) : '—'}</td>
          <td class="px-2 py-1 font-semibold text-accent">${c.r.toFixed(4)}</td>
          <td class="px-2 py-1">${c.c.toExponential(2)}</td>
          <td class="px-2 py-1 text-fg-secondary font-sans">${escapeHtml(c.layerLabel)}</td>
        `;
        tbody.appendChild(tr);
      });
    }

    // SPICE Box + Validation
    const spiceArea = document.getElementById('thermSpiceTextarea') as HTMLTextAreaElement | null;
    if (spiceArea) spiceArea.value = res.spiceNetlist;

    const badge = document.getElementById('thermSpiceValidBadge');
    const detail = document.getElementById('thermSpiceValidDetail');
    const v = res.spiceValidation;
    if (badge) {
      if (isFailed) {
        badge.innerText = 'FIT REJECTED';
        badge.className =
          'px-2 py-0.5 bg-rose-950/80 border border-rose-500/70 text-rose-200 font-mono text-[10px] rounded-xs';
      } else {
        badge.innerText = v.valid ? 'SPICE VALIDATED' : 'NETLIST ERROR';
        badge.className = v.valid
          ? 'px-2 py-0.5 bg-emerald-950/70 border border-emerald-500/60 text-emerald-300 font-mono text-[10px] rounded-xs'
          : 'px-2 py-0.5 bg-red-950/70 border border-red-500/60 text-red-300 font-mono text-[10px] rounded-xs';
      }
    }
    if (detail) {
      detail.innerText = isFailed
        ? `物理审计未通过，请勿直接用于仿真：${audit.summary}`
        : v.valid
        ? `C1@${v.heatNodeName}=${v.firstCapAtTJ} · Ck@Nk->0=${v.allCapsGroundedTo0} · NoTAMBShort=${v.noCapOnTamb} · Rn->TAMB=${v.finalResToTamb} · .ic=${v.hasDefensiveIc} · ΣR=${v.totalSpiceR.toFixed(4)}°C/W`
        : v.errors.join('; ');
    }
  }

  private drawDeconvMainCanvas(): void {
    const canvas = document.getElementById('thermMainCanvas') as HTMLCanvasElement | null;
    if (!canvas) return;
    const prep = prepareHiDpiCanvas(canvas);
    if (!prep) return;
    const { ctx, w, h } = prep;

    const th = this.getCanvasTheme();
    ctx.fillStyle = th.bg;
    ctx.fillRect(0, 0, w, h);

    const res = this.lastDeconv;
    if (!res || res.fitTimeRel.length === 0) {
      ctx.fillStyle = th.emptyText;
      ctx.font = '12px "IBM Plex Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('选择温度 / TSEP 通道后点击「运行反演」', w / 2, h / 2);
      return;
    }

    const pad = { l: 58, r: 16, t: 22, b: 28 };
    const pw = Math.max(20, w - pad.l - pad.r);
    const ph = Math.max(20, h - pad.t - pad.b);

    // Subtle grid
    ctx.strokeStyle = th.grid;
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const y = pad.t + (ph * i) / 4;
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(pad.l + pw, y);
      ctx.stroke();
    }
    for (let i = 0; i <= 5; i++) {
      const x = pad.l + (pw * i) / 5;
      ctx.beginPath();
      ctx.moveTo(x, pad.t);
      ctx.lineTo(x, pad.t + ph);
      ctx.stroke();
    }
    ctx.strokeStyle = th.frame;
    ctx.strokeRect(pad.l, pad.t, pw, ph);

    if (this.timeScaleMode === 'lin') {
      // Linear Time: Plot Absolute Temperature T(t) (°C) with measured dots + 12x smooth curve
      const tAbsMeas = res.fitTimeRel;
      const tMin = res.smoothAbsTime[0];
      const tMax = res.smoothAbsTime[res.smoothAbsTime.length - 1];
      const tSpan = Math.max(1e-9, tMax - tMin);

      let yMin = Infinity;
      let yMax = -Infinity;
      for (let i = 0; i < res.fitTempMeasured.length; i++) {
        if (res.fitTempMeasured[i] < yMin) yMin = res.fitTempMeasured[i];
        if (res.fitTempMeasured[i] > yMax) yMax = res.fitTempMeasured[i];
      }
      for (let i = 0; i < res.smoothTemp.length; i++) {
        if (res.smoothTemp[i] < yMin) yMin = res.smoothTemp[i];
        if (res.smoothTemp[i] > yMax) yMax = res.smoothTemp[i];
      }
      const ySpan = Math.max(0.5, yMax - yMin);
      yMin -= ySpan * 0.08;
      yMax += ySpan * 0.08;
      const effYSpan = yMax - yMin;

      const xOf = (tAbs: number) => pad.l + ((tAbs - tMin) / tSpan) * pw;
      const yOf = (val: number) => pad.t + ph - ((val - yMin) / effYSpan) * ph;

      // t0 vertical marker
      if (res.t0Sec >= tMin && res.t0Sec <= tMax) {
        const xt0 = xOf(res.t0Sec);
        ctx.strokeStyle = th.orangeMarker;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(xt0, pad.t);
        ctx.lineTo(xt0, pad.t + ph);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // Measured points (t0 + fitTimeRel)
      ctx.fillStyle = th.yellowDot;
      const step = Math.max(1, Math.floor(tAbsMeas.length / 400));
      for (let i = 0; i < tAbsMeas.length; i += step) {
        const px = xOf(res.t0Sec + tAbsMeas[i]);
        const py = yOf(res.fitTempMeasured[i]);
        ctx.fillRect(px - 1.5, py - 1.5, 3, 3);
      }

      // 12x Smooth Fit Curve
      ctx.strokeStyle = th.cyan;
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let i = 0; i < res.smoothAbsTime.length; i++) {
        const px = xOf(res.smoothAbsTime[i]);
        const py = yOf(res.smoothTemp[i]);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();

      // Axis labels
      ctx.fillStyle = th.axisText;
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      for (let i = 0; i <= 4; i++) {
        const val = yMax - ((yMax - yMin) * i) / 4;
        ctx.fillText(`${val.toFixed(1)}°C`, pad.l - 6, pad.t + (ph * i) / 4 + 3);
      }
      ctx.textAlign = 'center';
      for (let i = 0; i <= 5; i++) {
        const tVal = tMin + (tSpan * i) / 5;
        ctx.fillText(formatEng(tVal, 's', 2), pad.l + (pw * i) / 5, pad.t + ph + 16);
      }
      ctx.textAlign = 'left';
      ctx.fillStyle = th.titleText;
      const pathTag = res.thermalPathMode === 'pad_ambient' ? 'T_pad(t)' : 'T(t)';
      ctx.fillText(`Lin-t ${pathTag}: Measured (amber) vs ${res.reducedCauer.length}-Stage Smooth Fit (blue) · t0=${formatEng(res.t0Sec, 's', 2)}`, pad.l + 6, pad.t - 6);
    } else {
      // Log-t: Plot Zth(Δt) (°C/W) vs log10(t - t0)
      const pts: Array<{ dt: number; zMeas: number; zPred: number }> = [];
      for (let i = 0; i < res.fitTimeRel.length; i++) {
        if (res.fitTimeRel[i] > 0) {
          pts.push({
            dt: res.fitTimeRel[i],
            zMeas: res.fitZthMeasured[i],
            zPred: res.fitZthPredicted[i],
          });
        }
      }
      if (pts.length < 2) return;
      const lxMin = Math.log10(pts[0].dt);
      const lxMax = Math.log10(pts[pts.length - 1].dt);
      const lxSpan = Math.max(0.5, lxMax - lxMin);

      let yMax = 0.05;
      for (const p of pts) {
        if (p.zMeas > yMax) yMax = p.zMeas;
        if (p.zPred > yMax) yMax = p.zPred;
      }
      yMax *= 1.1;

      const xOf = (dt: number) => pad.l + ((Math.log10(dt) - lxMin) / lxSpan) * pw;
      const yOf = (z: number) => pad.t + ph - (Math.max(0, z) / yMax) * ph;

      ctx.fillStyle = th.yellowDot;
      for (const p of pts) {
        ctx.fillRect(xOf(p.dt) - 1.5, yOf(p.zMeas) - 1.5, 3, 3);
      }

      ctx.strokeStyle = th.cyan;
      ctx.lineWidth = 2;
      ctx.beginPath();
      pts.forEach((p, idx) => {
        const px = xOf(p.dt);
        const py = yOf(p.zPred);
        if (idx === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();

      ctx.fillStyle = th.axisText;
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      for (let i = 0; i <= 4; i++) {
        const val = yMax * (1 - i / 4);
        ctx.fillText(`${val.toFixed(3)}`, pad.l - 6, pad.t + (ph * i) / 4 + 3);
      }
      ctx.textAlign = 'center';
      for (let i = 0; i <= 5; i++) {
        const lx = lxMin + (lxSpan * i) / 5;
        ctx.fillText(formatEng(Math.pow(10, lx), 's', 1), pad.l + (pw * i) / 5, pad.t + ph + 16);
      }
      ctx.textAlign = 'left';
      ctx.fillStyle = th.titleText;
      const zLabel = res.thermalPathMode === 'pad_ambient' ? 'Zth,pad-a(Δt)' : 'Zth(Δt)';
      ctx.fillText(`Log-t: ${zLabel} [°C/W] vs Δt (s)`, pad.l + 6, pad.t - 6);
    }
  }

  private drawDeconvSubCanvas(): void {
    const canvas = document.getElementById('thermSubCanvas') as HTMLCanvasElement | null;
    if (!canvas) return;
    const prep = prepareHiDpiCanvas(canvas);
    if (!prep) return;
    const { ctx, w, h } = prep;

    const th = this.getCanvasTheme();
    ctx.fillStyle = th.bg;
    ctx.fillRect(0, 0, w, h);

    const res = this.lastDeconv;
    if (!res) {
      ctx.fillStyle = th.emptyText;
      ctx.font = '11px "IBM Plex Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Run deconvolution to inspect τ spectrum, Structure Function, or Residuals', w / 2, h / 2);
      return;
    }

    const pad = { l: 58, r: 16, t: 20, b: 26 };
    const pw = Math.max(20, w - pad.l - pad.r);
    const ph = Math.max(20, h - pad.t - pad.b);

    ctx.strokeStyle = th.grid;
    ctx.lineWidth = 1;
    for (let i = 0; i <= 3; i++) {
      const y = pad.t + (ph * i) / 3;
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(pad.l + pw, y);
      ctx.stroke();
    }
    ctx.strokeStyle = th.frame;
    ctx.strokeRect(pad.l, pad.t, pw, ph);

    if (this.subPlotMode === 'spectrum') {
      const bins = res.sparseSpectrum;
      if (bins.length === 0) return;
      const ltMin = Math.log10(Math.max(1e-6, res.tauMinSec));
      const ltMax = Math.log10(Math.max(res.tauMinSec * 10, res.tauMaxSec));
      const ltSpan = Math.max(0.5, ltMax - ltMin);

      let maxR = 1e-4;
      for (const b of bins) if (b.r > maxR) maxR = b.r;
      for (const m of res.reducedFoster) if (m.r > maxR) maxR = m.r;
      maxR *= 1.15;

      const xOfTau = (tau: number) => pad.l + ((Math.log10(Math.max(1e-6, tau)) - ltMin) / ltSpan) * pw;
      const yOfR = (r: number) => pad.t + ph - (r / maxR) * ph;

      // Dense sparse LASSO bins
      ctx.fillStyle = th.skyFill;
      for (const b of bins) {
        if (b.r <= 0) continue;
        const x = xOfTau(b.tau);
        const y = yOfR(b.r);
        ctx.fillRect(x - 2, y, 4, pad.t + ph - y);
      }

      // Reduced Foster poles highlighted
      res.reducedFoster.forEach((p, idx) => {
        const x = xOfTau(p.tau);
        const y = yOfR(p.r);
        ctx.strokeStyle = th.green;
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(x, pad.t + ph);
        ctx.lineTo(x, y);
        ctx.stroke();
        ctx.fillStyle = th.green;
        ctx.beginPath();
        ctx.arc(x, y, 3.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.font = '10px "JetBrains Mono", monospace';
        ctx.textAlign = 'center';
        ctx.fillText(`τ${idx + 1}`, x, Math.max(pad.t + 10, y - 6));
      });

      ctx.fillStyle = th.axisText;
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      ctx.fillText(`${maxR.toFixed(3)}`, pad.l - 6, pad.t + 8);
      ctx.fillText('0', pad.l - 6, pad.t + ph);
      ctx.textAlign = 'center';
      for (let i = 0; i <= 4; i++) {
        const lt = ltMin + (ltSpan * i) / 4;
        ctx.fillText(formatEng(Math.pow(10, lt), 's', 1), pad.l + (pw * i) / 4, pad.t + ph + 15);
      }
      ctx.textAlign = 'left';
      ctx.fillStyle = th.titleText;
      ctx.fillText(`Time-Constant Spectrum R(τ) [°C/W] · ${res.mergedPoles.length} merged -> ${res.reducedFoster.length} poles`, pad.l + 6, pad.t - 5);
    } else if (this.subPlotMode === 'structure') {
      const sf = res.structureFunction;
      if (sf.length === 0) return;
      const rMax = Math.max(1e-4, sf[sf.length - 1].rCum * 1.05);
      const lcMin = Math.log10(Math.max(1e-7, sf[0].cCum * 0.5));
      const lcMax = Math.log10(Math.max(1e-5, sf[sf.length - 1].cCum * 2));
      const lcSpan = Math.max(0.5, lcMax - lcMin);

      const xOf = (r: number) => pad.l + (r / rMax) * pw;
      const yOf = (c: number) => pad.t + ph - ((Math.log10(Math.max(1e-7, c)) - lcMin) / lcSpan) * ph;

      ctx.strokeStyle = th.purple;
      ctx.lineWidth = 2;
      ctx.beginPath();
      sf.forEach((pt, idx) => {
        const px = xOf(pt.rCum);
        const py = yOf(pt.cCum);
        if (idx === 0) ctx.moveTo(pad.l, py);
        ctx.lineTo(px, py);
      });
      ctx.stroke();

      sf.forEach((pt, idx) => {
        const px = xOf(pt.rCum);
        const py = yOf(pt.cCum);
        ctx.fillStyle = th.yellow;
        ctx.beginPath();
        ctx.arc(px, py, 3.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.font = '10px "JetBrains Mono", monospace';
        ctx.fillStyle = th.titleText;
        ctx.textAlign = idx === sf.length - 1 ? 'right' : 'left';
        ctx.fillText(`N${idx + 1}`, px + (idx === sf.length - 1 ? -4 : 4), Math.max(pad.t + 10, py - 5));
      });

      ctx.fillStyle = th.axisText;
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      ctx.fillText(`1e${Math.round(lcMax)}`, pad.l - 6, pad.t + 8);
      ctx.fillText(`1e${Math.round(lcMin)}`, pad.l - 6, pad.t + ph);
      ctx.textAlign = 'center';
      for (let i = 0; i <= 4; i++) {
        ctx.fillText(`${((rMax * i) / 4).toFixed(2)}`, pad.l + (pw * i) / 4, pad.t + ph + 15);
      }
      ctx.textAlign = 'left';
      ctx.fillStyle = th.titleText;
      ctx.fillText('Cumulative Structure Function: log10(CΣ [J/°C]) vs RΣ [°C/W]', pad.l + 6, pad.t - 5);
    } else {
      // Residual
      const r = res.residualTemp;
      if (r.length < 2) return;
      let maxAbs = 0.05;
      for (let i = 0; i < r.length; i++) if (Math.abs(r[i]) > maxAbs) maxAbs = Math.abs(r[i]);
      maxAbs *= 1.15;

      const midY = pad.t + ph / 2;
      ctx.strokeStyle = th.dashedRef;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(pad.l, midY);
      ctx.lineTo(pad.l + pw, midY);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.strokeStyle = th.rose;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      for (let i = 0; i < r.length; i++) {
        const px = pad.l + (i / (r.length - 1)) * pw;
        const py = midY - (r[i] / maxAbs) * (ph / 2);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();

      ctx.fillStyle = th.axisText;
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      ctx.fillText(`+${maxAbs.toFixed(2)}°C`, pad.l - 6, pad.t + 8);
      ctx.fillText(`-${maxAbs.toFixed(2)}°C`, pad.l - 6, pad.t + ph);
      ctx.textAlign = 'left';
      ctx.fillStyle = th.titleText;
      ctx.fillText(`Fit Residual (T_meas − T_pred) · RMSE = ${res.rmseC.toFixed(3)} °C`, pad.l + 6, pad.t - 5);
    }
  }

  private updateCauerSummaryBox(): void {
    const el = document.getElementById('thermLossCauerSummary');
    const isFallback = this.focModelSource === 'fallback_default';
    if (el) {
      const rTot = this.activeCauerStages.reduce((s, st) => s + st.r, 0);
      el.innerText = `${this.cauerSourceLabel} | 阶数=${this.activeCauerStages.length} | Rth=${rTot.toFixed(4)} °C/W`;
      el.classList.remove('text-amber-300', 'text-emerald-300');
      el.classList.toggle('wvp-text-warn', isFallback);
      el.classList.toggle('wvp-text-ok', !isFallback);
      el.title = isFallback
        ? '软件回退 RC 参数，不对应任何具体 MOSFET 或 PCB。仅用于演示和验证计算链路，不可将结果作为真实 Tj、热设计裕量或器件选型结论。请先导入/反演目标器件的 ZthJC(t) 或已验证 Cauer 网络。'
        : '当前网络来源于 Tab 1 热阻抗反演；请确认热路径与测温位置匹配。焊盘到环境模型输出为 Tpad 等效温度，不是芯片真实 Tj。';
    }
    const fallbackBanner = document.getElementById('thermLossFallbackBanner');
    if (fallbackBanner) fallbackBanner.classList.toggle('hidden', !isFallback);
    const provTag = document.getElementById('thermLossProvenanceTag');
    if (provTag) {
      if (isFallback) {
        provTag.textContent = '来源: 软件回退 ⚠ (仅链路验证)';
        provTag.className = 'wvp-alert-warn border px-1.5 py-0.5 rounded-xs font-mono text-[10px]';
      } else if (this.focModelSource === 'tab1_extracted') {
        const isPad = this.activePathMode === 'pad_ambient';
        provTag.textContent = isPad
          ? `来源: Tab 1 反演 (${this.activeCauerStages.length}阶 · 焊盘等效)`
          : `来源: Tab 1 实测反演 (${this.activeCauerStages.length}阶)`;
        provTag.className = 'wvp-alert-ok border px-1.5 py-0.5 rounded-xs font-mono text-[10px]';
      } else {
        provTag.textContent = '来源: Demo 默认模型';
        provTag.className = 'wvp-alert-info border px-1.5 py-0.5 rounded-xs font-mono text-[10px]';
      }
    }
    this.updateFocDataFlowBar();
  }

  private async runLossAndTjSimulation(): Promise<void> {
    const tab = this.app.getActiveTab();
    if (!tab) {
      this.app.showToast('请先载入示波器或仿真波形文件。', 'warn');
      return;
    }

    const lossActive = this.getActiveMosIds('loss');
    const vgsCh = lossActive.vgsId ? tab.channels[lossActive.vgsId] : undefined;
    const vdsCh = lossActive.vdsId ? tab.channels[lossActive.vdsId] : undefined;
    const idsCh = lossActive.idsId ? tab.channels[lossActive.idsId] : undefined;
    if (!vdsCh || !idsCh) {
      this.app.showToast('请先在顶部「全局通道映射」中指定有效的 Vds 与 Ids 通道。', 'warn');
      return;
    }

    const gate = this.getSharedAnalysisGate();
    const regime = this.getSharedOperatingRegime();
    const deskewRaw = (document.getElementById('thermLossDeskewInput') as HTMLInputElement)?.value?.trim() || '';
    const deskewNs = deskewRaw === '' ? 0 : Number(deskewRaw);
    if (!Number.isFinite(deskewNs)) {
      this.app.showToast('探头 Deskew 必须为有限数值 (ns)。', 'error');
      return;
    }

    const rng = getChannelGateRange(tab, vdsCh, gate);
    const slVbusInp = document.getElementById('slVbusOverrideInput') as HTMLInputElement | null;
    const slVbusVal = slVbusInp?.value.trim() ? Number(slVbusInp.value.trim()) : Number.NaN;
    const vbusRaw = (document.getElementById('dptVbusOverrideInput') as HTMLInputElement)?.value?.trim() || '';
    const vbusVal = parseFloat(vbusRaw);
    const vBusOverrideV =
      this.slManualOverride.vbus && Number.isFinite(slVbusVal) && slVbusVal > 0
        ? slVbusVal
        : this.dptFieldManualOverride.vbus && vbusRaw && Number.isFinite(vbusVal) && vbusVal > 0
          ? vbusVal
          : undefined;
    const slFeInp = document.getElementById('slFeOverrideInput') as HTMLInputElement | null;
    const slFeVal = slFeInp?.value.trim() ? Number(slFeInp.value.trim()) : Number.NaN;
    const feOverrideHz =
      regime === 'foc_elec_cycle' && this.slManualOverride.fe && Number.isFinite(slFeVal) && slFeVal > 0
        ? slFeVal
        : undefined;

    const fp = this.computeFullRangeFingerprint(tab, {
      gate,
      regime,
      deskewNs,
      vBusOverrideV,
      feOverrideHz,
      tStart: rng.tStart,
      tEnd: rng.tEnd,
    });

    // Reuse cached full-range calculation from Single-Leg Tab without duplicate heavy computation
    if (
      this.lastMultiTempResult?.valid &&
      this.lastUnifiedSnapshot?.valid &&
      this.lastFullRangeFingerprint === fp
    ) {
      this.generateLossBreakdownTempLib(true);
      this.renderLossMultiTempSummaryCard();
      this.drawLossRdsTempCanvas();
      const multiCount = this.lastMultiTempResult.steps.length;
      const lowRow = this.lastMultiTempResult.steps[0];
      this.app.showToast(
        `已复用单桥臂全区间计算结果（免重复计算）：共 ${multiCount} 个温度点，最低温 (${lowRow?.stepLabel || '单温'}) 总均功=${lowRow ? lowRow.pCombinedTotalW.toFixed(3) : '--'} W，已更新 .lib。`,
        'info'
      );
      return;
    }

    try {
      const snap = await this.computeAndDistributeUnifiedSnapshot({
        gate,
        deskewNs,
        vBusOverrideV,
        feOverrideHz,
        tStartOverride: rng.tStart,
        tEndOverride: rng.tEnd,
        operatingRegime: regime,
        fingerprint: fp,
      });

      const lossWarnBox = document.getElementById('thermLossWarningsBox');
      const warnMsgs: string[] = [];
      if (this.lastMultiTempResult?.errors?.length) {
        for (const e of this.lastMultiTempResult.errors) warnMsgs.push(`✖ ${e}`);
      }
      if (this.lastMultiTempResult?.warnings?.length) {
        for (const w of this.lastMultiTempResult.warnings) warnMsgs.push(`▲ ${w}`);
      }

      const sideSnap = this.getActiveSideSnapshot('loss');
      if (snap && snap.valid && sideSnap) {
        this.lastWaveformLossResult = sideSnap.loss;
        this.lastWaveformLossNotice = '';
        const pairs = buildLossPulsePairs(sideSnap.loss.events);
        this.selectedLossEventId = pairs[0]?.primaryEventId ?? null;
        this.lossEventPage = 0;
        this.generateLossBreakdownTempLib(true);
      } else if (vgsCh && vgsCh.id !== vdsCh.id && vgsCh.id !== idsCh.id) {
        const wfRes = await analyzeMosWaveformLossAccelerated(vgsCh, vdsCh, idsCh, {
          idsDeskewNs: deskewNs,
          tStart: rng.tStart,
          tEnd: rng.tEnd,
          autoZeroIds: this.sharedAutoZeroIds,
          eventParams: {
            windowMode: this.sharedWindowMode,
            evalDeltaEossUj: this.lastSharedCossEval?.evalDeltaEossUj,
          },
        });
        this.lastWaveformLossResult = wfRes;
        this.lastWaveformLossNotice = '';
        const pairs = buildLossPulsePairs(wfRes.events);
        this.selectedLossEventId = pairs[0]?.primaryEventId ?? null;
        this.lossEventPage = 0;
        if (wfRes.valid) {
          this.generateLossBreakdownTempLib(true);
        } else {
          warnMsgs.push(`▲ ${wfRes.warnings[0] || '单管事件分析未识别到有效开关窗口'}`);
        }
      } else {
        this.lastWaveformLossResult = null;
        this.selectedLossEventId = null;
        this.lastWaveformLossNotice = '请在顶部全局通道映射中指定独立的 Vgs 通道后再点击计算，以定位每个开通/关断积分窗口并拆解整周期损耗。';
        warnMsgs.push('▲ 缺少 Vgs 通道，无法按开关事件拆分导通/开通/关断/续流分项。');
      }

      if (lossWarnBox) {
        if (warnMsgs.length > 0) {
          lossWarnBox.classList.remove('hidden');
          lossWarnBox.innerHTML = warnMsgs.map((m) => `<div>${escapeHtml(m)}</div>`).join('');
        } else {
          lossWarnBox.classList.add('hidden');
          lossWarnBox.innerHTML = '';
        }
      }

      this.renderLossEventInspector();
      this.renderLossMultiTempSummaryCard();

      const multiCount = this.lastMultiTempResult?.steps.length ?? 0;
      if (multiCount > 0) {
        const lowRow = this.lastMultiTempResult!.steps[0];
        this.app.showToast(
          `多温损耗同步完成：共 ${multiCount} 个温度点，最低温 (${lowRow.stepLabel}) 总均功=${lowRow.pCombinedTotalW.toFixed(3)} W，已更新 .lib。`,
          'info'
        );
      } else if (this.lastWaveformLossResult?.valid) {
        this.app.showToast(
          `损耗分项完成：总均功=${this.lastWaveformLossResult.pTotalW.toFixed(3)} W，已更新 .lib。`,
          'info'
        );
      } else {
        this.app.showToast(warnMsgs[0]?.replace(/^[✖▲]\s*/, '') || '未能识别到有效开关周期，请检查全局通道映射与时间窗口。', 'warn');
      }
    } catch (err: any) {
      this.app.showToast(`多温损耗同步失败：${err?.message || err}`, 'error');
    }
  }

  private selectLossEvent(eventId: number | null): void {
    this.selectedLossEventId = eventId;
    if (eventId !== null && this.lastWaveformLossResult) {
      const filtered = filterLossEvents(this.lastWaveformLossResult.events, this.lossEventFilterMode);
      const pos = filtered.findIndex((e) => e.id === eventId);
      if (pos >= 0) {
        this.lossEventPage = Math.floor(pos / 50);
      }
    }
    this.renderLossEventInspector();
  }

  private stepLossEvent(delta: number): void {
    const res = this.lastWaveformLossResult;
    if (!res) return;
    const pairs = buildLossPulsePairs(res.events);
    const filteredPairs = filterLossPulsePairs(pairs, this.lossEventFilterMode);
    if (filteredPairs.length === 0) return;
    if (this.selectedLossEventId === null) {
      const target = delta > 0 ? filteredPairs[0] : filteredPairs[filteredPairs.length - 1];
      this.selectLossEvent(target.primaryEventId);
      return;
    }
    const curIdx = filteredPairs.findIndex(
      (p) =>
        p.onEvent?.id === this.selectedLossEventId ||
        p.offEvent?.id === this.selectedLossEventId
    );
    const nextIdx =
      curIdx < 0
        ? 0
        : (curIdx + delta + filteredPairs.length) % filteredPairs.length;
    this.selectLossEvent(filteredPairs[nextIdx].primaryEventId);
  }

  private getActiveLossInspectorSideLabel(): string {
    const isLow =
      this.globalChannelMap.topology === 'low_side' ||
      (this.globalChannelMap.topology === 'half_bridge' && this.tabInspectSide.loss === 'low');
    const base = isLow ? '下管 LS' : '上管 HS';
    return this.lastWaveformLossResult?.isPassiveBodyDiode ? `${base} · 体二极管续流` : base;
  }

  private drawLossEventInspector(): void {
    const canvas = document.getElementById('thermLossEventCanvas') as HTMLCanvasElement | null;
    if (!canvas) return;
    const prep = prepareHiDpiCanvas(canvas);
    if (!prep) return;
    const { ctx, w, h } = prep;
    const th = this.getCanvasTheme();
    this.lossEventHitRects = drawLossEventInspectorCanvas(
      ctx,
      w,
      h,
      this.lastWaveformLossResult,
      this.selectedLossEventId,
      this.lossEventFilterMode,
      {
        isLight: Boolean(th.isLight),
        bg: th.bg,
        grid: th.grid,
        frame: th.frame,
        axisText: th.axisText,
        titleText: th.titleText,
        mutedText: th.emptyText,
        yellow: th.yellow,
        cyan: th.cyan,
        green: th.green,
      },
      this.lastWaveformLossNotice || undefined,
      this.getActiveLossInspectorSideLabel()
    );
  }

  private renderLossEventInspector(): void {
    const res = this.lastWaveformLossResult;
    const setText = (id: string, txt: string) => {
      const el = document.getElementById(id);
      if (el) el.innerText = txt;
    };
    const prevBtn = document.getElementById('thermLossEventPrevBtn') as HTMLButtonElement | null;
    const nextBtn = document.getElementById('thermLossEventNextBtn') as HTMLButtonElement | null;
    const overviewBtn = document.getElementById('thermLossEventOverviewBtn') as HTMLButtonElement | null;
    const tableWrap = document.getElementById('thermLossEventTableWrap');
    const tbody = document.getElementById('thermLossEventTableBody');
    const pagePrevBtn = document.getElementById('thermLossEventPagePrevBtn') as HTMLButtonElement | null;
    const pageNextBtn = document.getElementById('thermLossEventPageNextBtn') as HTMLButtonElement | null;

    if (!res) {
      setText('thermLossEventSummaryBadge', this.lastWaveformLossNotice ? '未启用事件核查' : '等待单桥臂全区间计算');
      setText('thermLossBkCond', '--');
      setText('thermLossBkOn', '--');
      setText('thermLossBkOff', '--');
      setText('thermLossBkUnclass', '--');
      setText('thermLossEventDetailBar', this.lastWaveformLossNotice || '点击上方「开始计算」后，同屏查看同一脉冲的开通 ON / 关断 OFF 波形与瞬时功耗 P(t)');
      if (prevBtn) prevBtn.disabled = true;
      if (nextBtn) nextBtn.disabled = true;
      if (overviewBtn) overviewBtn.disabled = true;
      if (tableWrap) tableWrap.classList.add('hidden');
      if (tbody) tbody.innerHTML = '';
      document.getElementById('thermLossConservationBar')?.classList.add('hidden');
      this.drawLossEventInspector();
      return;
    }

    const isPassive = Boolean(res.isPassiveBodyDiode);
    const sideLabel = this.getActiveLossInspectorSideLabel();
    const fmtBucket = (eJ: number, pW: number) => `${formatEnergyEng(eJ)} · ${pW.toFixed(2)} W`;
    const condDisplay =
      res.pFreewheelW > 1e-4
        ? `${formatEnergyEng(res.eCondJ + res.eFreewheelJ)} · ${(res.pCondW + res.pFreewheelW).toFixed(2)} W (体二极管续流)`
        : fmtBucket(res.eCondJ, res.pCondW);
    setText('thermLossBkCond', condDisplay);
    setText('thermLossBkOn', isPassive ? '0 J · 0.00 W (常闭无开通)' : fmtBucket(res.eTurnOnJ, res.pTurnOnW));
    setText(
      'thermLossBkOff',
      isPassive ? `${fmtBucket(res.eTurnOffJ, res.pTurnOffW)} (反向恢复)` : fmtBucket(res.eTurnOffJ, res.pTurnOffW)
    );
    setText('thermLossBkUnclass', fmtBucket(res.eUnclassifiedJ, res.pUnclassifiedW));

    const consBar = document.getElementById('thermLossConservationBar');
    if (consBar) {
      consBar.classList.remove('hidden');
      const relPct =
        Math.abs(res.eTotalSignedJ) > 1e-12
          ? (Math.abs(res.conservationResidualJ) / Math.abs(res.eTotalSignedJ)) * 100
          : 0;
      const modeZh = res.windowModeUsed === 'threshold' ? '阈值对照' : '功率尾部收敛';
      const basisPrefix = this.lastUnifiedSnapshot?.valid ? `${this.lastUnifiedSnapshot.averagingBasisLabel} · ` : '';
      const consDesc = isPassive
        ? '分项守恒（体二极管续流归入导通，反向恢复归入关断）'
        : '分项守恒（续流已合并至开关）';
      setText(
        'thermLossConservationText',
        `${basisPrefix}${consDesc}：Σ分项=${formatEnergyEng(res.sumBucketsJ)} vs 总积分=${formatEnergyEng(res.eTotalSignedJ)} (残差 ${formatEnergyEng(res.conservationResidualJ)} / ${relPct.toFixed(3)}%) · 判窗:${modeZh}`
      );
      const thermalParts: string[] = [];
      if (res.eTurnOnThermalJ !== null && res.eTurnOffThermalJ !== null) {
        const netDeossUj = ((res.eDeltaEossTurnOnJ ?? 0) + (res.eDeltaEossTurnOffJ ?? 0)) * 1e6;
        thermalParts.push(
          `ΔEoss热修正: 开=${formatEnergyEng(res.eTurnOnThermalJ)} / 关=${formatEnergyEng(res.eTurnOffThermalJ)} (净ΔEoss=${netDeossUj >= 0 ? '+' : ''}${netDeossUj.toFixed(2)} µJ)`
        );
      }
      if (res.pModelPlossTotalW !== null) {
        thermalParts.push(`P_loss同窗直积: ${res.pModelPlossTotalW.toFixed(2)} W`);
      }
      if (Math.abs(res.appliedIdsZeroOffsetA) > 1e-3) {
        thermalParts.push(`Ids校零=${res.appliedIdsZeroOffsetA >= 0 ? '+' : ''}${res.appliedIdsZeroOffsetA.toFixed(3)} A`);
      }
      setText('thermLossThermalBasisText', thermalParts.join(' · '));
    }

    const pairs = buildLossPulsePairs(res.events);
    const filteredPairs = filterLossPulsePairs(pairs, this.lossEventFilterMode);
    const filtered = filterLossEvents(res.events, this.lossEventFilterMode);

    const fswLabel = res.detectedFswHz ? ` · f_sw≈${(res.detectedFswHz / 1e3).toFixed(1)} kHz` : '';
    const badCount = res.events.filter(
      (e) => isAbnormalEventQuality(e.quality) && !this.confirmedLossEventIds.has(e.id)
    ).length;
    const zvsNote = res.qualityCounts.soft_zvs > 0 ? ` · ${res.qualityCounts.soft_zvs} ZVS` : '';
    setText(
      'thermLossEventSummaryBadge',
      `${sideLabel} · ${pairs.length} ${isPassive ? '换流周期' : '脉冲对'} · ${res.events.length} 边沿${fswLabel}${zvsNote}${badCount > 0 ? ` · ⚠ ${badCount} 待核查` : ' · 全部 OK'}`
    );

    const hasPairs = filteredPairs.length > 0;
    if (prevBtn) prevBtn.disabled = !hasPairs;
    if (nextBtn) nextBtn.disabled = !hasPairs;
    if (overviewBtn) overviewBtn.disabled = this.selectedLossEventId === null;

    const activePair = findPulsePairForEventId(pairs, this.selectedLossEventId);
    const lossActionBar = document.getElementById('thermLossUncertainActionBar');
    const lossConfirmBtn = document.getElementById('thermLossConfirmEventBtn') as HTMLButtonElement | null;
    const lossInspectBtn = document.getElementById('thermLossInspectScopeCursorBtn') as HTMLButtonElement | null;

    if (activePair) {
      const onEv = activePair.onEvent;
      const offEv = activePair.offEvent;
      const onConfirmed = onEv ? this.confirmedLossEventIds.has(onEv.id) : true;
      const offConfirmed = offEv ? this.confirmedLossEventIds.has(offEv.id) : true;
      const onNeeds = Boolean(onEv && !onConfirmed && isAbnormalEventQuality(onEv.quality));
      const offNeeds = Boolean(offEv && !offConfirmed && isAbnormalEventQuality(offEv.quality));
      const needsAction = onNeeds || offNeeds;

      const onPart = onEv
        ? `开通 ON E=${formatEnergyEng(onEv.energySignedJ)} (${((onEv.tEnd - onEv.tStart) * 1e9).toFixed(1)}ns, ${onConfirmed ? '已确认' : formatQualityBadgeZh(onEv.quality).label})`
        : isPassive
          ? '门极常闭 (0V · 无主动开通)'
          : '开通 ON --';
      const offPart = offEv
        ? `${isPassive ? '体二极管反向恢复' : '关断 OFF'} E=${formatEnergyEng(offEv.energySignedJ)} (${((offEv.tEnd - offEv.tStart) * 1e9).toFixed(1)}ns, ${offConfirmed ? '已确认' : formatQualityBadgeZh(offEv.quality).label})`
        : isPassive
          ? '反向恢复 --'
          : '关断 OFF --';
      setText(
        'thermLossEventDetailBar',
        `[${sideLabel}] 脉冲 P#${activePair.pulseIndex + 1}/${pairs.length} · ${onPart} ｜ ${offPart} · 下图同步显示 P(t)=Vds·Ids`
      );
      if (lossActionBar) {
        lossActionBar.classList.toggle('hidden', !needsAction && badCount === 0);
        setText(
          'thermLossUncertainActionText',
          needsAction
            ? `脉冲 P#${activePair.pulseIndex + 1} 存在待核查边沿：可确认当前 ON/OFF 判窗或在示波器 X1–X2 复核`
            : `尚有 ${badCount} 个边沿待核查，可点击「下一待确认」逐脉冲复核`
        );
      }
      if (lossConfirmBtn) lossConfirmBtn.disabled = !needsAction;
      if (lossInspectBtn) lossInspectBtn.disabled = false;
    } else {
      setText(
        'thermLossEventDetailBar',
        `全区间总览 (${pairs.length} 脉冲对 · ${filtered.length} 边沿 · 合计 ${formatEnergyEng(res.eTotalSignedJ)} / ${res.pTotalW.toFixed(2)} W) · 点击彩带或「下一脉冲」同屏核查 ON+OFF 与 P(t)`
      );
      if (lossActionBar) {
        lossActionBar.classList.toggle('hidden', badCount === 0);
        setText(
          'thermLossUncertainActionText',
          `检测到 ${badCount} 个待核查/待确认开关边沿：点击「下一待确认」定位核查`
        );
      }
      if (lossConfirmBtn) lossConfirmBtn.disabled = true;
      if (lossInspectBtn) lossInspectBtn.disabled = true;
    }

    // Build quick eventId -> pulseIndex lookup for table
    const eventToPulseIdx = new Map<number, number>();
    for (const p of pairs) {
      if (p.onEvent) eventToPulseIdx.set(p.onEvent.id, p.pulseIndex);
      if (p.offEvent) eventToPulseIdx.set(p.offEvent.id, p.pulseIndex);
    }

    // Paginated table (50 rows / page so long waveforms stay fast and responsive)
    const pageSize = 50;
    const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
    if (this.lossEventPage >= totalPages) this.lossEventPage = totalPages - 1;
    if (this.lossEventPage < 0) this.lossEventPage = 0;

    if (tableWrap && tbody) {
      if (res.events.length === 0) {
        tableWrap.classList.add('hidden');
        tbody.innerHTML = '';
      } else {
        tableWrap.classList.remove('hidden');
        const start = this.lossEventPage * pageSize;
        const slice = filtered.slice(start, start + pageSize);
        if (slice.length === 0) {
          tbody.innerHTML = `<tr><td colspan="8" class="px-2 py-2 text-center text-fg-muted">当前筛选条件下无匹配开关事件</td></tr>`;
        } else {
          tbody.innerHTML = slice
            .map((ev) => {
              const isSel =
                activePair !== null &&
                (activePair.onEvent?.id === ev.id || activePair.offEvent?.id === ev.id);
              const isOn = ev.type === 'turn_on';
              const isConfirmed = this.confirmedLossEventIds.has(ev.id);
              const qInfo = isConfirmed
                ? { label: '已人工确认', toneClass: 'text-emerald-300' }
                : formatQualityBadgeZh(ev.quality);
              const rowCls = isSel
                ? 'bg-cyan-950/60 text-white'
                : 'hover:bg-hover/60 text-fg-secondary';
              const typeCls = isOn ? 'text-emerald-300' : 'text-rose-300';
              const pIdx = eventToPulseIdx.get(ev.id);
              const pLabel = pIdx !== undefined ? `P#${pIdx + 1}` : `C${ev.cycleIndex + 1}`;
              return `<tr data-loss-event-id="${ev.id}" class="${rowCls} cursor-pointer">
                <td class="px-2 py-1"><button type="button" data-loss-event-id="${ev.id}" aria-label="核查开关脉冲 ${pLabel}" class="underline decoration-dotted text-left cursor-pointer">${pLabel} (#${ev.id + 1})</button></td>
                <td class="px-2 py-1">C${ev.cycleIndex + 1}</td>
                <td class="px-2 py-1 ${typeCls}">${isOn ? '开通 On' : isPassive ? '反向恢复 RR' : '关断 Off'}${ev.isZvsSoft ? ' (ZVS)' : ''}</td>
                <td class="px-2 py-1">${escapeHtml(formatEng(ev.tStart, 's', 4))}</td>
                <td class="px-2 py-1">${escapeHtml(formatEng(ev.tEnd, 's', 4))}</td>
                <td class="px-2 py-1">${((ev.tEnd - ev.tStart) * 1e9).toFixed(1)} ns</td>
                <td class="px-2 py-1 text-right font-semibold">${escapeHtml(formatEnergyEng(ev.energySignedJ))}</td>
                <td class="px-2 py-1 text-right ${qInfo.toneClass}" title="${escapeHtml(ev.qualityNotes.join(' '))}">${escapeHtml(qInfo.label)}</td>
              </tr>`;
            })
            .join('');
        }
        setText(
          'thermLossEventPageInfo',
          `第 ${this.lossEventPage + 1} / ${totalPages} 页 · 显示 ${slice.length} / ${filtered.length} 边沿 (${pairs.length} 脉冲)`
        );
        if (pagePrevBtn) pagePrevBtn.disabled = this.lossEventPage <= 0;
        if (pageNextBtn) pageNextBtn.disabled = this.lossEventPage + 1 >= totalPages;
      }
    }

    this.drawLossEventInspector();
  }

  private populateSoaPresets(): void {
    const sel = document.getElementById('thermSoaPresetSelect') as HTMLSelectElement | null;
    if (!sel) return;
    this.allSoaPresets = getAllSoaPresets();
    sel.innerHTML = '';
    this.allSoaPresets.forEach((p) => {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.text = p.isCustom ? `[Custom] ${p.name}` : p.name;
      sel.appendChild(opt);
    });
    if (this.soaCurveSet.id === IMPORTED_SOA_ID) {
      sel.add(new Option(this.soaCurveSet.name + ' · 已导入', IMPORTED_SOA_ID, true, true));
    } else if (this.allSoaPresets.some((p) => p.id === this.soaCurveSet.id)) {
      sel.value = this.soaCurveSet.id;
    } else if (this.allSoaPresets.length > 0) {
      this.soaCurveSet = cloneSoaPreset(this.allSoaPresets[0]);
      sel.value = this.soaCurveSet.id;
    }
    this.syncSoaDeviceFields();
  }

  private syncSoaDeviceFields(): void {
    const nameInp = document.getElementById('thermSoaNameInput') as HTMLInputElement | null;
    const vMaxInp = document.getElementById('thermSoaVdsMaxInput') as HTMLInputElement | null;
    const delBtn = document.getElementById('thermSoaDeleteBtn') as HTMLButtonElement | null;
    if (nameInp) nameInp.value = this.soaCurveSet.name;
    if (vMaxInp) vMaxInp.value = String(this.soaCurveSet.vdsMaxRated);
    if (delBtn) delBtn.disabled = !this.soaCurveSet.isCustom;
  }

  private saveCurrentSoaDeviceAsNew(): void {
    this.readSoaBreakpointTable();
    const nameInp = document.getElementById('thermSoaNameInput') as HTMLInputElement | null;
    const vMaxInp = document.getElementById('thermSoaVdsMaxInput') as HTMLInputElement | null;
    const rawName = (nameInp?.value || '').trim();
    const vMax = parseFloat(vMaxInp?.value || String(this.soaCurveSet.vdsMaxRated));

    const newDevice: SoaCurveSet = {
      ...cloneSoaPreset(this.soaCurveSet),
      id: `custom_soa_${Date.now()}`,
      name:
        rawName && rawName !== this.soaCurveSet.name
          ? rawName
          : `${this.soaCurveSet.name.replace(/\s*\(Custom\)$/i, '')} (Custom)`,
      vdsMaxRated: isFinite(vMax) && vMax > 0 ? vMax : this.soaCurveSet.vdsMaxRated,
      isCustom: true,
    };

    const { saved } = addOrUpdateCustomSoaPreset(newDevice);
    this.soaCurveSet = cloneSoaPreset(saved);
    this.populateSoaPresets();
    this.renderSoaBreakpointTable();
    this.drawSoaCanvas();
    this.app.showToast(`已新增自定义 SOA 器件「${saved.name}」(Vds_max=${saved.vdsMaxRated}V)。`, 'info');
  }

  private updateSelectedSoaDevice(): void {
    this.readSoaBreakpointTable();
    const nameInp = document.getElementById('thermSoaNameInput') as HTMLInputElement | null;
    const vMaxInp = document.getElementById('thermSoaVdsMaxInput') as HTMLInputElement | null;
    const nextName = (nameInp?.value || '').trim() || this.soaCurveSet.name;
    const nextVmax = parseFloat(vMaxInp?.value || String(this.soaCurveSet.vdsMaxRated));

    this.soaCurveSet.name = nextName;
    if (isFinite(nextVmax) && nextVmax > 0) this.soaCurveSet.vdsMaxRated = nextVmax;

    const { saved } = addOrUpdateCustomSoaPreset({
      ...cloneSoaPreset(this.soaCurveSet),
      id: this.soaCurveSet.isCustom ? this.soaCurveSet.id : `custom_soa_${Date.now()}`,
    });
    this.soaCurveSet = cloneSoaPreset(saved);
    this.populateSoaPresets();
    this.renderSoaBreakpointTable();
    this.drawSoaCanvas();
    this.app.showToast(`已保存「${saved.name}」的 SOA 边界曲线。`, 'info');
  }

  private deleteSelectedSoaDevice(): void {
    if (!this.soaCurveSet.isCustom) {
      this.app.showToast('内置器件预设不可删除，请选择自定义器件。', 'warn');
      return;
    }
    const deletedName = this.soaCurveSet.name;
    deleteCustomSoaPreset(this.soaCurveSet.id);
    this.allSoaPresets = getAllSoaPresets();
    this.soaCurveSet = cloneSoaPreset(this.allSoaPresets[0]);
    this.populateSoaPresets();
    this.renderSoaBreakpointTable();
    this.drawSoaCanvas();
    this.app.showToast(`已删除自定义 SOA 器件「${deletedName}」。`, 'info');
  }

  private renderSoaBreakpointTable(): void {
    const tbody = document.getElementById('thermSoaPointsBody');
    if (!tbody) return;
    const pts = this.soaCurveSet.curves[this.soaEditCurveKey] || [];
    tbody.innerHTML = '';
    pts.forEach((pt, idx) => {
      const tr = document.createElement('tr');
      tr.className = 'border-t border-[#222933]';
      tr.innerHTML = `
        <td class="px-1.5 py-1 text-slate-400">#${idx + 1}</td>
        <td class="px-1.5 py-1"><input type="number" step="any" data-soa-col="vds" data-idx="${idx}" value="${pt.vds}" class="w-full bg-[#0c0f13] border border-[#222933] rounded-xs px-1.5 py-0.5 text-slate-100 font-mono text-[11px]" /></td>
        <td class="px-1.5 py-1"><input type="number" step="any" data-soa-col="id" data-idx="${idx}" value="${pt.id}" class="w-full bg-[#0c0f13] border border-[#222933] rounded-xs px-1.5 py-0.5 text-slate-100 font-mono text-[11px]" /></td>
        <td class="px-1.5 py-1 text-center"><button type="button" data-soa-del="${idx}" class="text-slate-500 hover:text-red-300 px-1 cursor-pointer">×</button></td>
      `;
      tbody.appendChild(tr);
    });

    tbody.querySelectorAll('button[data-soa-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.getAttribute('data-soa-del') || '-1', 10);
        if (idx >= 0 && this.soaCurveSet.curves[this.soaEditCurveKey].length > 2) {
          this.soaCurveSet.curves[this.soaEditCurveKey].splice(idx, 1);
          this.renderSoaBreakpointTable();
        }
      });
    });
  }

  private readSoaBreakpointTable(): void {
    const tbody = document.getElementById('thermSoaPointsBody');
    if (!tbody) return;
    const vdsInputs = tbody.querySelectorAll('input[data-soa-col="vds"]') as NodeListOf<HTMLInputElement>;
    const idInputs = tbody.querySelectorAll('input[data-soa-col="id"]') as NodeListOf<HTMLInputElement>;
    const nextPts: Array<{ vds: number; id: number }> = [];
    for (let i = 0; i < vdsInputs.length; i++) {
      const v = parseFloat(vdsInputs[i].value);
      const id = parseFloat(idInputs[i]?.value || '0');
      if (isFinite(v) && v > 0 && isFinite(id) && id > 0) {
        nextPts.push({ vds: v, id });
      }
    }
    if (nextPts.length >= 2) {
      nextPts.sort((a, b) => a.vds - b.vds);
      this.soaCurveSet.curves[this.soaEditCurveKey] = nextPts;
    }
    const vMaxInp = document.getElementById('thermSoaVdsMaxInput') as HTMLInputElement | null;
    const vMaxVal = parseFloat(vMaxInp?.value || '');
    if (isFinite(vMaxVal) && vMaxVal > 0) {
      this.soaCurveSet.vdsMaxRated = vMaxVal;
    }
  }

  private runDynamicSoa(): void {
    const tab = this.app.getActiveTab();
    const soaActive = this.getActiveMosIds('soa');
    const vdsId = soaActive.vdsId;
    const idsId = soaActive.idsId;
    const vdsCh = tab?.channels[vdsId];
    const idsCh = tab?.channels[idsId];
    if (!tab || !vdsCh || !idsCh) {
      this.app.showToast('请先在顶部「全局通道映射」中指定有效的 Vds 与 Ids 通道以评估动态 SOA。', 'warn');
      return;
    }

    const gate = ((document.getElementById('thermSoaGateSelect') as HTMLSelectElement)?.value || 'view') as 'entire' | 'view' | 'cursors';
    const pulseMode = ((document.getElementById('thermSoaPulseSelect') as HTMLSelectElement)?.value || 'auto') as SoaPulseKey | 'auto';
    const rng = getChannelGateRange(tab, vdsCh, gate);

    const res = evaluateDynamicSoa(vdsCh, idsCh, this.soaCurveSet, {
      tStart: rng.tStart,
      tEnd: rng.tEnd,
      forcedPulseKey: pulseMode,
    });
    this.lastSoaResult = res;
    this.lastSoaVdsChId = vdsId;

    const statusBadge = document.getElementById('thermSoaStatusBadge');
    if (statusBadge) {
      if (res.status === 'INVALID') {
        statusBadge.innerText = 'SOA INVALID';
        statusBadge.className =
          'wvp-alert-danger border px-2.5 py-0.5 font-mono text-xs font-semibold rounded-xs';
      } else if (res.status === 'INDETERMINATE') {
        statusBadge.innerText = 'SOA INDETERMINATE';
        statusBadge.className =
          'wvp-alert-warn border px-2.5 py-0.5 font-mono text-xs font-semibold rounded-xs';
      } else {
        statusBadge.innerText = res.pass ? 'SOA PASS' : `SOA FAIL (${res.violationCount} pts)`;
        statusBadge.className = res.pass
          ? 'wvp-alert-ok border px-2.5 py-0.5 font-mono text-xs font-semibold rounded-xs'
          : 'wvp-alert-danger border px-2.5 py-0.5 font-mono text-xs font-semibold rounded-xs';
      }
    }
    const setText = (id: string, txt: string) => {
      const el = document.getElementById(id);
      if (el) el.innerText = txt;
    };
    if (res.status === 'INVALID') {
      setText('thermSoaMaxUtil', '--');
      setText('thermSoaMinMargin', '--');
      setText('thermSoaWorstPoint', res.statusReason || 'Invalid SOA data');
    } else if (res.status === 'INDETERMINATE') {
      setText('thermSoaMaxUtil', res.validSampleCount > 0 ? `${res.maxUtilizationPct.toFixed(1)}% (局部)` : '--');
      setText('thermSoaMinMargin', res.validSampleCount > 0 ? `${res.minMarginPct.toFixed(1)}% (待定)` : '--');
      setText(
        'thermSoaWorstPoint',
        res.worstTime !== null
          ? `[缺口/无效] Vds=${res.worstVds.toFixed(2)}V, Id=${res.worstId.toFixed(2)}A @ ${formatEng(res.worstTime, 's', 3)}`
          : res.statusReason || 'Indeterminate SOA'
      );
    } else {
      setText('thermSoaMaxUtil', `${res.maxUtilizationPct.toFixed(1)}%`);
      setText('thermSoaMinMargin', `${res.minMarginPct.toFixed(1)}%`);
      setText(
        'thermSoaWorstPoint',
        res.worstTime !== null
          ? `Vds=${res.worstVds.toFixed(2)}V, Id=${res.worstId.toFixed(2)}A @ ${formatEng(res.worstTime, 's', 3)}`
          : '--'
      );
    }

    const soaWarnBox = document.getElementById('thermSoaWarningsBox');
    if (soaWarnBox) {
      const msgs = [...res.warnings];
      if (res.statusReason && !msgs.includes(res.statusReason)) msgs.unshift(res.statusReason);
      if (msgs.length > 0) {
        soaWarnBox.classList.remove('hidden');
        soaWarnBox.innerHTML = msgs.map((m) => `<div>▲ ${escapeHtml(m)}</div>`).join('');
      } else {
        soaWarnBox.classList.add('hidden');
        soaWarnBox.innerHTML = '';
      }
    }

    const jumpBtn = document.getElementById('thermSoaJumpBtn') as HTMLButtonElement | null;
    if (jumpBtn) jumpBtn.disabled = res.worstIndex === null || res.status === 'INVALID';

    this.drawSoaCanvas();
  }

  private drawSoaCanvas(): void {
    const canvas = document.getElementById('thermSoaCanvas') as HTMLCanvasElement | null;
    if (!canvas) return;
    const prep = prepareHiDpiCanvas(canvas);
    if (!prep) return;
    const { ctx, w, h } = prep;

    const th = this.getCanvasTheme();
    ctx.fillStyle = th.bg;
    ctx.fillRect(0, 0, w, h);

    const pad = { l: 54, r: 18, t: 22, b: 30 };
    const pw = Math.max(20, w - pad.l - pad.r);
    const ph = Math.max(20, h - pad.t - pad.b);

    let maxCurveId = 1000;
    (Object.keys(this.soaCurveSet.curves) as SoaPulseKey[]).forEach((k) => {
      for (const p of this.soaCurveSet.curves[k]) {
        if (isFinite(p.id) && p.id > maxCurveId) maxCurveId = p.id;
      }
    });
    if (this.lastSoaResult) {
      for (const p of this.lastSoaResult.trajectoryPoints) {
        if (isFinite(p.id) && p.id > maxCurveId) maxCurveId = p.id;
      }
    }
    const yAxisCap = Math.pow(10, Math.ceil(Math.log10(Math.max(1000, maxCurveId * 1.15))));

    const lxMin = Math.log10(0.1);
    const lxMax = Math.log10(Math.max(150, this.soaCurveSet.vdsMaxRated * 1.5));
    const lyMin = Math.log10(0.5);
    const lyMax = Math.log10(yAxisCap);
    const xOf = (v: number) => pad.l + ((Math.log10(Math.max(0.1, v)) - lxMin) / (lxMax - lxMin)) * pw;
    const yOf = (id: number) => pad.t + ph - ((Math.log10(Math.max(0.5, id)) - lyMin) / (lyMax - lyMin)) * ph;

    // Log grid decades
    ctx.strokeStyle = th.grid;
    ctx.lineWidth = 1;
    [0.1, 1, 10, 100, 1000].forEach((d) => {
      const gx = xOf(d);
      if (gx >= pad.l && gx <= pad.l + pw) {
        ctx.beginPath();
        ctx.moveTo(gx, pad.t);
        ctx.lineTo(gx, pad.t + ph);
        ctx.stroke();
      }
    });
    const yDecades = [1, 10, 100, 1000, 10000].filter((d) => d <= yAxisCap);
    yDecades.forEach((d) => {
      const gy = yOf(d);
      if (gy >= pad.t && gy <= pad.t + ph) {
        ctx.beginPath();
        ctx.moveTo(pad.l, gy);
        ctx.lineTo(pad.l + pw, gy);
        ctx.stroke();
      }
    });
    ctx.strokeStyle = th.frame;
    ctx.strokeRect(pad.l, pad.t, pw, ph);

    // Plot SOA boundary curves
    const curveStyles: Array<[SoaPulseKey, string]> = [
      ['10us', th.cyan],
      ['100us', th.sky],
      ['1ms', th.green],
      ['10ms', th.yellow],
      ['DC', th.orange],
    ];

    curveStyles.forEach(([key, color]) => {
      const pts = this.soaCurveSet.curves[key];
      if (!pts || pts.length === 0) return;
      ctx.strokeStyle = color;
      ctx.lineWidth = key === this.soaEditCurveKey ? 2.4 : 1.5;
      ctx.beginPath();
      pts.forEach((p, idx) => {
        const px = xOf(p.vds);
        const py = yOf(p.id);
        if (idx === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();

      const last = pts[pts.length - 1];
      ctx.fillStyle = color;
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'left';
      ctx.fillText(key, Math.min(pad.l + pw - 28, xOf(last.vds) + 3), Math.max(pad.t + 10, yOf(last.id)));
    });

    // BVDSS vertical line
    const xMaxV = xOf(this.soaCurveSet.vdsMaxRated);
    ctx.strokeStyle = th.redDashed;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(xMaxV, pad.t);
    ctx.lineTo(xMaxV, pad.t + ph);
    ctx.stroke();
    ctx.setLineDash([]);

    // Operating trajectory
    if (this.lastSoaResult && this.lastSoaResult.trajectoryPoints.length > 0) {
      const traj = this.lastSoaResult.trajectoryPoints;
      ctx.strokeStyle = th.trajStroke;
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      traj.forEach((p, idx) => {
        const px = xOf(Math.max(0.1, p.vds));
        const py = yOf(Math.max(0.5, p.id));
        if (idx === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();

      for (const p of traj) {
        const px = xOf(Math.max(0.1, p.vds));
        const py = yOf(Math.max(0.5, p.id));
        ctx.fillStyle = p.violated ? th.red : th.trajDot;
        ctx.fillRect(px - (p.violated ? 2.5 : 1.2), py - (p.violated ? 2.5 : 1.2), p.violated ? 5 : 2.4, p.violated ? 5 : 2.4);
      }

      if (this.lastSoaResult.worstTime !== null) {
        const wx = xOf(Math.max(0.1, this.lastSoaResult.worstVds));
        const wy = yOf(Math.max(0.5, this.lastSoaResult.worstId));
        ctx.strokeStyle = th.rose;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(wx, wy, 6, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    ctx.fillStyle = th.axisText;
    ctx.font = '10px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    [0.1, 1, 10, 100, 1000].forEach((d) => {
      const gx = xOf(d);
      if (gx >= pad.l && gx <= pad.l + pw) ctx.fillText(`${d}V`, gx, pad.t + ph + 16);
    });
    ctx.textAlign = 'right';
    yDecades.forEach((d) => {
      const gy = yOf(d);
      if (gy >= pad.t && gy <= pad.t + ph) ctx.fillText(`${d}A`, pad.l - 6, gy + 3);
    });
    ctx.textAlign = 'left';
    ctx.fillStyle = th.titleText;
    ctx.fillText(`Log-Log Dynamic SOA (${this.soaCurveSet.name})`, pad.l + 6, pad.t - 6);
  }

  private loadThermalAndSwitchingDemoTab(): void {
    // 4000 pts across 0..4s (dt=1ms) with step onset at t=0.2s, P=50W, 3-stage thermal step + switching Vds/Ids
    const n = 4000;
    const dt = 0.001;
    const fs = 1 / dt;
    const t = new Float64Array(n);
    const tj = new Float32Array(n);
    const pCh = new Float32Array(n);
    const vds = new Float32Array(n);
    const ids = new Float32Array(n);

    const rF = [0.18, 0.42, 0.85];
    const tauF = [0.008, 0.12, 1.1];
    const pStep = 50;
    const t0 = 0.2;

    for (let i = 0; i < n; i++) {
      const ti = i * dt;
      t[i] = ti;
      if (ti < t0) {
        tj[i] = 25 + 0.04 * Math.sin(i * 0.7);
        pCh[i] = 0;
      } else {
        const rel = ti - t0;
        let zth = 0;
        for (let k = 0; k < 3; k++) zth += rF[k] * (1 - Math.exp(-rel / tauF[k]));
        tj[i] = 25 + pStep * zth + 0.04 * Math.sin(i * 0.7);
        pCh[i] = pStep;
      }
      // Synthetic switching pulse burst inside waveform for Tab 2 & Tab 3 demo
      const cyc = i % 20;
      if (cyc < 10) {
        vds[i] = cyc === 0 ? 32 : 0.45;
        ids[i] = cyc === 0 ? 48 : 38;
      } else {
        vds[i] = cyc === 10 ? 54 : 48;
        ids[i] = cyc === 10 ? 18 : 0.02;
      }
    }

    const meta = analyzeSamplingQuality(t);
    const mkCh = (id: string, name: string, unit: string, color: string, v: Float32Array, vMin: number, vMax: number): WaveformChannel => ({
      id,
      name,
      unit,
      color,
      t,
      v,
      visible: true,
      vMin,
      vMax,
      coupling: 'DC',
      inverted: false,
      isMath: false,
      sourceChannelIds: [],
      fs,
      dt,
      metadata: meta,
    });

    const newTab: TabState = {
      id: `therm_demo_${Date.now()}`,
      fileName: 'Thermal_Step_&_MOS_Demo.csv',
      channels: {
        ch_tj: mkCh('ch_tj', 'Tj_Meas', '°C', '#facc15', tj, 20, 105),
        ch_p: mkCh('ch_p', 'P_Step', 'W', '#22d3ee', pCh, -5, 65),
        ch_vds: mkCh('ch_vds', 'Vds_SW', 'V', '#fb923c', vds, -5, 65),
        ch_ids: mkCh('ch_ids', 'Ids_SW', 'A', '#4ade80', ids, -5, 60),
      },
      drawOrder: ['ch_tj', 'ch_p', 'ch_vds', 'ch_ids'],
      activeChannelId: 'ch_tj',
      separateView: true,
      plotMode: 'time',
      view: { startIndex: 0, endIndex: n },
      cursors: { enabled: false, mode: 'off', x1: null, x2: null, y1: null, y2: null, trackingChannel: 'ch_tj' },
      measurementGate: 'view',
      selectedMeasurements: [],
      triggerConfig: { enabled: false, channelId: 'ch_tj', type: 'rising', level: 30, positionPercent: 10 },
      fftOptions: { window: 'hann', scale: 'db', range: 'view', removeDC: true, zeroPadding: 1 },
      motorConfig: { enabled: false, rpm: null, polePairs: null },
      annotations: [],
      annotationMode: false,
      annotationsVisible: true,
      isOverlap: false,
    };

    this.app.addTab(newTab);
    this.userSetPathMode = false;
    this.userSetPowerMode = false;
    this.populateChannelSelectors();
    const pInp = document.getElementById('thermPowerWInput') as HTMLInputElement | null;
    if (pInp) pInp.value = '50';
    this.runDeconvolution();
  }

  // ==================== Phase 2: BLDC FOC 6-MOS Workbench Methods ====================

  private getActiveFocModel(): FocThermalModel {
    const tauSplitMs = parseFloat((document.getElementById('focTauSplitMsInput') as HTMLInputElement)?.value || '50');
    const tauSplitSec = isFinite(tauSplitMs) && tauSplitMs > 0 ? tauSplitMs * 1e-3 : 0.05;
    const rJcRaw = (document.getElementById('focRjcOverrideInput') as HTMLInputElement | null)?.value?.trim() || '';
    const rJcVal = parseFloat(rJcRaw);
    const rJcDatasheetOhm = rJcRaw && Number.isFinite(rJcVal) && rJcVal > 0 ? rJcVal : undefined;
    const spreadRaw = parseFloat((document.getElementById('focRjcSpreadPctInput') as HTMLInputElement | null)?.value || '0');
    const spreadPct = Number.isFinite(spreadRaw) ? Math.max(0, Math.min(60, spreadRaw)) : 0;

    let baseModel: FocThermalModel;
    if (this.focModelSource === 'default_demo' || this.activeCauerStages.length === 0) {
      baseModel = {
        zthJC: DEFAULT_FOC_MODEL.zthJC.map((s) => ({ ...s })),
        zthBoard: DEFAULT_FOC_MODEL.zthBoard.map((s) => ({ ...s })),
        modelKind: rJcDatasheetOhm ? 'datasheet_constrained' : 'demo_builtin',
        provenanceNote: rJcDatasheetOhm
          ? `FOC Demo 模型已应用手册 RθJC=${rJcDatasheetOhm.toFixed(3)} °C/W 约束。`
          : 'FOC Demo 内置默认 4 阶热网络，非实际器件反演结果。',
      };
      if (rJcDatasheetOhm && baseModel.zthJC.length > 0) {
        const curJc = baseModel.zthJC.reduce((a, s) => a + s.r, 0);
        const scale = curJc > 1e-6 ? rJcDatasheetOhm / curJc : 1;
        baseModel.zthJC = baseModel.zthJC.map((s) => ({ ...s, r: s.r * scale }));
      }
    } else {
      baseModel = splitCauerToFocModel(this.activeCauerStages, tauSplitSec, {
        pathMode: this.activePathMode,
        rJcDatasheetOhm,
      });
      if (this.focModelSource === 'fallback_default' && !rJcDatasheetOhm) {
        baseModel.modelKind = 'fallback_default';
        baseModel.provenanceNote =
          '当前使用的是系统默认 Fallback 热网络，非当前器件真实参数；请先在 Tab 1 反演真实器件。';
      }
    }

    if (spreadPct > 0) {
      const s = spreadPct / 100;
      // Q1(AH), Q2(AL): 1.0 | Q3(BH), Q4(BL): center leg +s | Q5(CH), Q6(CL): edge -0.5s
      baseModel.perSwitchRjcScale = [1, 1, 1 + s, 1 + s, Math.max(0.4, 1 - 0.5 * s), Math.max(0.4, 1 - 0.5 * s)];
      const rBrd = baseModel.zthBoard.reduce((a, c) => a + c.r, 0);
      baseModel.perSwitchPadOffsetCPerW = [0, 0, rBrd * s * 0.5, rBrd * s * 0.5, 0, 0];
    }

    const topoRaw = (document.getElementById('focTopologyModeSelect') as HTMLSelectElement | null)?.value || 'shared_board';
    const topologyMode: FocThermalTopologyMode =
      topoRaw === 'pcb_spatial_coupled' || topoRaw === 'independent' ? topoRaw : 'shared_board';
    const copperOzRaw = parseFloat((document.getElementById('focPcbCopperOzInput') as HTMLInputElement | null)?.value || '2.0');
    const pitchMmRaw = parseFloat((document.getElementById('focPcbPitchMmInput') as HTMLInputElement | null)?.value || '14');
    baseModel.thermalTopologyMode = topologyMode;
    if (topologyMode !== 'shared_board') {
      const pcbJson = (document.getElementById('focPcbSpatialJsonInput') as HTMLTextAreaElement | null)?.value?.trim() || '';
      if (pcbJson) {
        const imported = parsePcbSpatialImportJson(pcbJson);
        baseModel.spatialMatrix = imported.config;
        baseModel.modelKind = imported.config.provenance === 'measured' ? 'datasheet_constrained' : baseModel.modelKind;
        baseModel.provenanceNote = `${baseModel.provenanceNote || ''} PCB 网络来源：${imported.boardName || imported.deviceName || imported.config.sourceLabel || '导入 JSON'}。`;
        baseModel.thermalTopologyMode = 'pcb_spatial_coupled';
      } else {
        baseModel.spatialMatrix = {
          copperOz: Number.isFinite(copperOzRaw) && copperOzRaw > 0 ? copperOzRaw : 2.0,
          layoutPitchMm: Number.isFinite(pitchMmRaw) && pitchMmRaw >= 4 ? pitchMmRaw : 14,
          provenance: 'geometry_estimated',
          sourceLabel: 'UI 几何近邻默认估算；并非实际 PCB 提取数据',
        };
      }
    }

    return baseModel;
  }

  private updatePcbSpatialSummaryBar(errorMsg?: string): void {
    const bar = document.getElementById('focPcbSpatialSummaryBar');
    if (!bar) return;
    if (errorMsg) {
      bar.className = 'mt-1.5 font-mono tabular-nums text-[10px] text-rose-300';
      bar.textContent = `✖ PCB 热矩阵校验阻断：${errorMsg}`;
      return;
    }
    try {
      const model = this.getActiveFocModel();
      const s = summarizePcbSpatialNetwork(model);
      bar.className =
        s.statusGlyph === '●'
          ? 'mt-1.5 font-mono tabular-nums text-[10px] wvp-text-ok'
          : 'mt-1.5 font-mono tabular-nums text-[10px] wvp-text-warn';
      bar.textContent =
        `${s.statusGlyph} ${s.statusText} · ` +
        `Cpcb ${s.cPcbRangeJPerC[0].toFixed(2)}–${s.cPcbRangeJPerC[1].toFixed(2)} J/°C · ` +
        `Rvert ${s.rVertRangeCPerW[0].toFixed(2)}–${s.rVertRangeCPerW[1].toFixed(2)} °C/W (并联 ${s.totalParallelRvertCPerW.toFixed(2)} °C/W) · ` +
        `互耦 ${s.couplingLinkCount} 条 (max G=${s.maxMutualConductanceWPerC.toFixed(3)} W/°C)`;
    } catch (err) {
      bar.className = 'mt-1.5 font-mono tabular-nums text-[10px] text-rose-300';
      bar.textContent = `✖ PCB 热矩阵校验失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  private computeFocInputFingerprint(): string {
    const tab = this.app.getActiveTab();
    const valOf = (id: string) => (document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null)?.value || '';
    const chSig = (chId: string) => {
      const ch = tab?.channels[chId];
      if (!ch) return chId;
      const n = ch.t.length;
      const t0 = n > 0 ? ch.t[0] : 0;
      const t1 = n > 0 ? ch.t[n - 1] : 0;
      return `${ch.id}:${ch.unit}:${ch.coupling}:${n}:${t0}:${t1}`;
    };
    const iaId = valOf('focIaSelect');
    const ibId = valOf('focIbSelect');
    const icId = valOf('focIcSelect');
    const vbusId = valOf('focVbusSelect');
    const daId = valOf('focDaSelect');
    const dbId = valOf('focDbSelect');
    const dcId = valOf('focDcSelect');
    const gate = valOf('focGateSelect');
    const gateInit = valOf('focGateInitSelect');
    const cauerSig = this.activeCauerStages.map((s) => `${s.r.toFixed(6)}:${s.c.toFixed(6)}`).join('|');
    const paramIds = [
      'focVbusConstInput',
      'focTambInput',
      'focModSelect',
      'focModDepthInput',
      'focPfAngleInput',
      'focFswKhzInput',
      'focTdeadNsInput',
      'focRdsInput',
      'focRdsOperatingVgsInput',
      'focRds25ReferenceVgsInput',
      'focRdsConfirmedChk',
      'focAlphaInput',
      'focRdsTempCurveJsonInput',
      'focVsdInput',
      'focEswInput',
      'focEossInput',
      'focQrrInput',
      'focVrefInput',
      'focIrefInput',
      'focQrrIrefInput',
      'focQrrReferenceVdsInput',
      'focQrrReferenceDiDtInput',
      'focQrrReferenceTjInput',
      'focQrrReferenceVgsInput',
      'focTauSplitMsInput',
      'focRjcOverrideInput',
      'focRgonInput',
      'focRgoffInput',
      'focRgDesignConfirmedChk',
      'focTopologyModeSelect',
      'focPcbCopperOzInput',
      'focPcbPitchMmInput',
      'focPcbSpatialJsonInput',
      'focPcbSpatialJsonFileInput',
      'focRjcSpreadPctInput',
      'focEossCurveModeSelect',
      'focEossCurveInput',
      'focEossCurveJsonInput',
      'focEossCurveJsonFileInput',
      'focEossCurveCsvInput',
      'focEossCsvKindSelect',
      'focEossCsvVoltageUnitSelect',
      'focEossCsvValueUnitSelect',
      'focEossCurveCsvFileInput',
    ];
    const eonInclQrr = (document.getElementById('focEonIncludesQrrChk') as HTMLInputElement | null)?.checked ? '1' : '0';
    const eossIncl = (document.getElementById('focEossIncludedChk') as HTMLInputElement | null)?.checked ? '1' : '0';
    const qrrInclQoss = (document.getElementById('focQrrIncludesQossChk') as HTMLInputElement | null)?.checked ? '1' : '0';
    const qrrIref = (document.getElementById('focQrrIrefInput') as HTMLInputElement | null)?.value?.trim() || '';
    const qrrReferenceVds = (document.getElementById('focQrrReferenceVdsInput') as HTMLInputElement | null)?.value?.trim() || '';
    const qrrReferenceDiDt = (document.getElementById('focQrrReferenceDiDtInput') as HTMLInputElement | null)?.value?.trim() || '';
    const qrrReferenceTj = (document.getElementById('focQrrReferenceTjInput') as HTMLInputElement | null)?.value?.trim() || '';
    const qrrReferenceVgs = (document.getElementById('focQrrReferenceVgsInput') as HTMLInputElement | null)?.value?.trim() || '';
    return JSON.stringify({
      tabId: tab?.id || '',
      view: tab?.view?.timeRangeSec
        ? `${tab.view.timeRangeSec.start}:${tab.view.timeRangeSec.end}`
        : tab?.view ? `${tab.view.startIndex}:${tab.view.endIndex}` : '',
      cursors: tab?.cursors ? `${tab.cursors.enabled}:${tab.cursors.x1}:${tab.cursors.x2}` : '',
      chs: [chSig(iaId), chSig(ibId), chSig(icId), chSig(vbusId), chSig(daId), chSig(dbId), chSig(dcId)],
      gate,
      gateInit,
      focModelSource: this.focModelSource,
      activePathMode: this.activePathMode,
      cauerSig,
      eonInclQrr,
      eossIncl,
      qrrInclQoss,
      qrrIref,
      qrrReferenceVds,
      qrrReferenceDiDt,
      qrrReferenceTj,
      qrrReferenceVgs,
      useDptMatrix: this.useDptMatrixInFoc,
      dptMatrixLen: this.dptMatrix.length,
      params: paramIds.map((id) => valOf(id)),
    });
  }

  private invalidateFocCaches(clearSim: boolean = true): void {
    this.lastFocStall = null;
    const stallAngEl = document.getElementById('focKpiStallAngle');
    const stallSafeEl = document.getElementById('focKpiStallSafe');
    if (stallAngEl) stallAngEl.innerText = '--';
    if (stallSafeEl) {
      stallSafeEl.innerText = '--';
      stallSafeEl.className = 'text-emerald-300 font-semibold mt-0.5';
    }
    if (clearSim) {
      this.lastFocSim = null;
      this.lastFocSimFingerprint = null;
      this.lastFocSweep = null;
      this.lastFocSteadyResult = null;
      this.lastFocVoltageEnvelope = null;
      const voltageBox = document.getElementById('focVoltageEnvelopeBox');
      if (voltageBox) voltageBox.classList.add('hidden');
      const steadyBox = document.getElementById('focSteadyResultBox');
      if (steadyBox) steadyBox.classList.add('hidden');
      const hotEl = document.getElementById('focKpiHottest');
      const pwrEl = document.getElementById('focKpiPower');
      if (hotEl) hotEl.innerText = '--';
      if (pwrEl) pwrEl.innerText = '--';
      const tbody = document.getElementById('focSwitchTableBody');
      if (tbody) {
        tbody.innerHTML =
          '<tr><td colspan="8" class="px-2 py-3 text-center text-slate-500 font-sans">参数或通道已变更，请在左侧重新运行评估刷新结果。</td></tr>';
      }
      this.renderFocWarnings();
      this.updateFocDataFlowBar();
    }
    if (this.activeTab === 'foc') {
      this.drawFocCanvas();
    }
  }

  private parseFocRdsOnTempCurve(): RdsOnTempCurve | undefined {
    const raw = (document.getElementById('focRdsTempCurveJsonInput') as HTMLTextAreaElement | null)?.value?.trim() || '';
    if (!raw) return undefined;
    return parseRdsOnTempCurveImportJson(raw);
  }

  private parseFocNonlinearEossCurve(): NonlinearEossCurve | undefined {
    const mode = (document.getElementById('focEossCurveModeSelect') as HTMLSelectElement | null)?.value || 'scalar';
    if (mode === 'scalar') return undefined;
    if (mode === 'const_coss') {
      const rawPf = (document.getElementById('focConstCossPfInput') as HTMLInputElement | null)?.value?.trim() || '';
      const cossPf = Number(rawPf);
      if (!rawPf || !Number.isFinite(cossPf) || cossPf <= 0) {
        throw new Error('请输入有效的单个等效 Coss (pF) 数值以使用常电容近似。');
      }
      const vBus = parseFloat((document.getElementById('focVbusConstInput') as HTMLInputElement | null)?.value || '48');
      const vRef = parseFloat((document.getElementById('focVrefInput') as HTMLInputElement | null)?.value || '48');
      const vMax = Math.max(80, (Number.isFinite(vBus) ? vBus : 48) * 1.5, (Number.isFinite(vRef) ? vRef : 48) * 1.5);
      return buildConstantCossCurve(cossPf, vMax);
    }
    if (mode === 'custom_json') {
      const rawJson = (document.getElementById('focEossCurveJsonInput') as HTMLTextAreaElement | null)?.value?.trim() || '';
      if (!rawJson) throw new Error('请选择或粘贴 Eoss/Qoss/Coss JSON 曲线数据。');
      return parseEossCurveImportJson(rawJson);
    }
    if (mode === 'custom_csv') {
      const csv = (document.getElementById('focEossCurveCsvInput') as HTMLTextAreaElement | null)?.value?.trim() || '';
      if (!csv) throw new Error('请导入或粘贴 Eoss/Qoss/Coss CSV 两列数据。');
      const kind = ((document.getElementById('focEossCsvKindSelect') as HTMLSelectElement | null)?.value || 'eoss_uj') as 'eoss_uj' | 'qoss_nc' | 'coss_pf';
      const voltageUnit = ((document.getElementById('focEossCsvVoltageUnitSelect') as HTMLSelectElement | null)?.value || 'V') as 'V' | 'mV';
      const valueUnit = ((document.getElementById('focEossCsvValueUnitSelect') as HTMLSelectElement | null)?.value || 'uJ') as 'uJ' | 'nJ' | 'mJ' | 'nC' | 'uC' | 'pF' | 'nF';
      return parseEossCurveCsv(csv, kind, voltageUnit, valueUnit, {
        label: 'CSV 导入 Eoss/Qoss/Coss 曲线', provenance: 'user_import',
      });
    }

    if (mode === 'preset_si_80v') {
      return integrateQossToEossCurve(
        [
          { vdsV: 0, val: 0 },
          { vdsV: 12, val: 18 },
          { vdsV: 24, val: 31 },
          { vdsV: 48, val: 50 },
          { vdsV: 60, val: 58 },
          { vdsV: 80, val: 72 },
        ],
        '预设 Si 80V Qoss(V) 积分曲线'
      );
    }
    if (mode === 'preset_sic_650v') {
      return integrateCossToEossCurve(
        [
          { vdsV: 0, val: 1400 },
          { vdsV: 25, val: 620 },
          { vdsV: 100, val: 240 },
          { vdsV: 200, val: 145 },
          { vdsV: 400, val: 98 },
          { vdsV: 650, val: 78 },
        ],
        '预设 SiC 650V Coss(V) 积分曲线'
      );
    }

    const raw = (document.getElementById('focEossCurveInput') as HTMLInputElement | null)?.value?.trim() || '';
    const tokens = raw
      .split(/[,\n;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const pts = tokens.map((tok) => {
      const parts = tok.split(/[:\s/]+/).map((p) => parseFloat(p));
      if (parts.length < 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) {
        throw new Error(`非线性 Eoss/Qoss/Coss 曲线格式错误 ("${tok}")，请使用 "V:val, V:val" 格式。`);
      }
      return { vdsV: parts[0], val: parts[1] };
    });
    if (pts.length < 2) {
      throw new Error('自定义非线性电容曲线至少需要 2 个 (V:val) 数据点。');
    }
    if (mode === 'custom_qoss') return integrateQossToEossCurve(pts, '自定义 Qoss(V) 曲线');
    if (mode === 'custom_coss') return integrateCossToEossCurve(pts, '自定义 Coss(V) 曲线');
    return { kind: 'eoss_uj', points: pts, label: '自定义 Eoss(V) 曲线' };
  }

  private onFocParametersChanged(ids: string[], stallOnly = false): void {
    const manualEsw = ['focEswInput', 'focQrrInput', 'focVrefInput', 'focIrefInput', 'focQrrIrefInput',
      'focQrrReferenceVdsInput', 'focQrrReferenceDiDtInput', 'focQrrReferenceTjInput', 'focQrrReferenceVgsInput'];
    if (this.useDptMatrixInFoc && ids.some(id => manualEsw.includes(id))) {
      this.useDptMatrixInFoc = false;
      this.activeFocHandoffNote = '已修改单点 Esw/Qrr 参数，当前切换回单点标量 V/I 缩放模式。';
    }
    const uncheck = (id: string) => {
      const input = document.getElementById(id) as HTMLInputElement | null;
      if (input) input.checked = false;
    };
    if (ids.some(id => ['focRdsInput', 'focRdsOperatingVgsInput', 'focRds25ReferenceVgsInput', 'focRdsTempCurveJsonInput'].includes(id))) {
      uncheck('focRdsConfirmedChk');
      this.sharedRdsOnTj.syncFromExternal(false);
    }
    if (ids.includes('focRgonInput') || ids.includes('focRgoffInput')) uncheck('focRgDesignConfirmedChk');
    this.invalidateFocCaches(!stallOnly);
    this.renderFocSteadyOperatingPoint();
  }

  private readFocParams(): { mos: FocMosParams; ctrl: FocControlParams; model: FocThermalModel } {
    const fieldLabels: Record<string, string> = {
      focRdsInput: 'Rds(on)@25°C', focAlphaInput: 'Rds 温度系数 α', focVsdInput: '体二极管压降 Vsd',
      focEswInput: 'Eon+Eoff', focEossInput: 'Eoss', focQrrInput: 'Qrr', focVrefInput: '开关能量参考电压 Vref',
      focIrefInput: 'Eon/Eoff 参考电流 Iref', focQrrIrefInput: 'Qr/Qrr 参考电流', focQrrReferenceVdsInput: 'Qr/Qrr 测试 VDS', focQrrReferenceDiDtInput: 'Qr/Qrr 测试 di/dt', focQrrReferenceTjInput: 'Qr/Qrr 测试结温', focQrrReferenceVgsInput: 'Qr/Qrr 测试 Vgs', focFswKhzInput: 'PWM 频率 Fsw', focTdeadNsInput: '死区时间',
      focModDepthInput: '调制度 m', focPfAngleInput: '功率因数角', focTambInput: '环境温度 Tamb',
      focVbusConstInput: '母线电压 Vdc',
    };
    const num = (id: string, fallback: number) => {
      const raw = (document.getElementById(id) as HTMLInputElement | null)?.value?.trim() ?? '';
      if (!raw) return fallback;
      const value = Number(raw);
      if (!Number.isFinite(value)) throw new Error(`${fieldLabels[id] ?? id} 必须填写有限数值，当前输入为“${raw}”。`);
      return value;
    };
    const mod = ((document.getElementById('focModSelect') as HTMLSelectElement)?.value || 'SVPWM') as FocModulationMode;
    const rgOnRaw = (document.getElementById('focRgonInput') as HTMLInputElement | null)?.value?.trim() || '';
    const rgOffRaw = (document.getElementById('focRgoffInput') as HTMLInputElement | null)?.value?.trim() || '';
    const rgOnParsed = parseFloat(rgOnRaw);
    const rgOffParsed = parseFloat(rgOffRaw);
    const rgDesignConfirmed = (document.getElementById('focRgDesignConfirmedChk') as HTMLInputElement | null)?.checked ?? false;
    const eossCurve = this.parseFocNonlinearEossCurve();
    const rdsOnTempCurve = this.parseFocRdsOnTempCurve();
    const rdsOperatingVgsRaw = (document.getElementById('focRdsOperatingVgsInput') as HTMLInputElement | null)?.value?.trim() || '';
    const rdsOperatingVgsV = rdsOperatingVgsRaw ? Number(rdsOperatingVgsRaw) : undefined;
    const rds25ReferenceVgsRaw = (document.getElementById('focRds25ReferenceVgsInput') as HTMLInputElement | null)?.value?.trim() || '';
    const rds25ReferenceVgsV = rds25ReferenceVgsRaw ? Number(rds25ReferenceVgsRaw) : undefined;
    const mos: FocMosParams = {
      rdsOn25Mohm: num('focRdsInput', 4.5),
      rdsDataConfirmed: (document.getElementById('focRdsConfirmedChk') as HTMLInputElement | null)?.checked ?? false,
      tempCoeffAlphaPerC: num('focAlphaInput', 0.45) / 100,
      rdsOnTempCurve,
      rdsOperatingVgsV,
      rds25ReferenceVgsV,
      vsdV: num('focVsdInput', 0.9),
      eonPlusEoffUj: num('focEswInput', 0),
      eossUj: num('focEossInput', 0),
      eossCurve,
      eossAlreadyIncludedInEsw: (document.getElementById('focEossIncludedChk') as HTMLInputElement | null)?.checked ?? false,
      qrrNc: num('focQrrInput', 0),
      vRefV: num('focVrefInput', 13.5),
      iRefA: num('focIrefInput', 30),
      qrrIrefA: num('focQrrIrefInput', num('focIrefInput', 30)),
      qrrReferenceVdsV: (() => { const raw = (document.getElementById('focQrrReferenceVdsInput') as HTMLInputElement | null)?.value?.trim() || ''; return raw ? num('focQrrReferenceVdsInput', 0) : undefined; })(),
      qrrReferenceDiDtAperUs: (() => { const raw = (document.getElementById('focQrrReferenceDiDtInput') as HTMLInputElement | null)?.value?.trim() || ''; return raw ? num('focQrrReferenceDiDtInput', 0) : undefined; })(),
      qrrReferenceTjC: (() => { const raw = (document.getElementById('focQrrReferenceTjInput') as HTMLInputElement | null)?.value?.trim() || ''; return raw ? num('focQrrReferenceTjInput', 25) : undefined; })(),
      qrrReferenceVgsV: (() => { const raw = (document.getElementById('focQrrReferenceVgsInput') as HTMLInputElement | null)?.value?.trim() || ''; return raw ? num('focQrrReferenceVgsInput', 0) : undefined; })(),
      rgOnOhm: rgOnRaw && Number.isFinite(rgOnParsed) && rgOnParsed >= 0 ? rgOnParsed : undefined,
      rgOffOhm: rgOffRaw && Number.isFinite(rgOffParsed) && rgOffParsed >= 0 ? rgOffParsed : undefined,
      // Gate resistors entered in the workbench are design/configuration values,
      // not oscilloscope measurements. The solver additionally requires both Rg_on
      // and Rg_off to be finite before accepting the 4D LUT query.
      rgProvenance:
        rgDesignConfirmed && rgOnRaw && rgOffRaw && Number.isFinite(rgOnParsed) && Number.isFinite(rgOffParsed)
          ? 'design_specified'
          : 'assumed',
      eonIncludesQrr: (document.getElementById('focEonIncludesQrrChk') as HTMLInputElement | null)?.checked ?? false,
      qrrIncludesQoss: (document.getElementById('focQrrIncludesQossChk') as HTMLInputElement | null)?.checked ?? false,
      dptLut: this.useDptMatrixInFoc && this.dptMatrix.length > 0 ? this.dptMatrix.map((pt) => ({ ...pt })) : undefined,
    };
    const ctrl: FocControlParams = {
      modulation: mod,
      fswHz: num('focFswKhzInput', 20) * 1e3,
      tDeadNs: num('focTdeadNsInput', 500),
      modDepthM: num('focModDepthInput', 0.85),
      pfAngleDeg: num('focPfAngleInput', 0),
      tAmbC: num('focTambInput', 25),
      vBusConstV: num('focVbusConstInput', 13.5),
    };
    return { mos, ctrl, model: this.getActiveFocModel() };
  }

  private readFiniteInput(id: string, fallback: number): number {
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (!el) return fallback;
    const raw = el.value.trim();
    if (!raw) return fallback;
    const parsed = parseFloat(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  private renderFocWarnings(extra: string[] = []): void {
    this.updateThermalTabBadges();
    const box = document.getElementById('focSimWarningsBox');
    if (!box) return;
    const msgs: string[] = [];
    const seen = new Set<string>();
    const pushUnique = (line: string) => {
      if (!seen.has(line)) {
        seen.add(line);
        msgs.push(line);
      }
    };
    const model = this.getActiveFocModel();
    if (model.splitFeasible === false) {
      pushUnique(`✖ 物理拆分不可行 (splitFeasible=false): ${model.provenanceNote || 'RθJC 约束超过反演总热阻'}`);
    } else if (model.provenanceNote) {
      pushUnique(`▲ 模型来源: ${model.provenanceNote}`);
    }
    if (model.zthValidation && !model.zthValidation.passed) {
      pushUnique(
        `▲ Cauer Zth 拆分阶跃一致性检验未通过: 最大偏差 ${model.zthValidation.maxRelErrPct.toFixed(1)}% (R_orig=${model.zthValidation.rthOrig.toFixed(3)} vs R_split=${model.zthValidation.rthSplit.toFixed(3)})`
      );
    }
    if (model.splitMeta?.warning && !model.isHeuristicSingleStageSplit) {
      pushUnique(`▲ Cauer 拆分提示: ${model.splitMeta.warning}`);
    }
    if (model.perSwitchRjcScale && model.perSwitchRjcScale.some((v) => Math.abs(v - 1) > 1e-4)) {
      pushUnique(`ℹ 已启用 PCB 空间非对称热阻 (BH/BL 中臂与 CH/CL 边缘臂差异化耦合)。`);
    }
    if (this.activeFocHandoffNote) {
      pushUnique(`ℹ DynoLab 数据传递边界: ${this.activeFocHandoffNote}`);
    }
    const rdsConfirmed = (document.getElementById('focRdsConfirmedChk') as HTMLInputElement | null)?.checked ?? false;
    if (!rdsConfirmed) {
      pushUnique('▲ Rds25 尚未确认为目标器件数据：当前数值 4.5 mΩ 只是界面示例起点，结温结果不能视为器件级已标定结果。');
    }
    const rdsCurveRaw = (document.getElementById('focRdsTempCurveJsonInput') as HTMLTextAreaElement | null)?.value?.trim() || '';
    if (rdsCurveRaw) {
      try {
        const curve = parseRdsOnTempCurveImportJson(rdsCurveRaw);
        const operatingVgs = (document.getElementById('focRdsOperatingVgsInput') as HTMLInputElement | null)?.value?.trim() || '未填写';
        pushUnique(`ℹ Rds(Tj) 使用归一化器件曲线，曲线测试 Vgs=${curve.referenceGateVoltageV.toFixed(2)}V，当前 MOS Vgs,on=${operatingVgs}V；两者必须匹配 ±0.10V。温度范围 ${curve.points[0].tjC}～${curve.points[curve.points.length - 1].tjC}°C，超出范围拒绝计算。${curve.sourceNote ? `曲线来源说明：${curve.sourceNote}` : ''}`);
      } catch (err) {
        pushUnique(`✖ Rds(Tj) 曲线无效：${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      pushUnique('ℹ Rds(Tj) 当前采用常数线性 α 模型；优先使用目标 MOS 在实际 Vgs 条件下的 Rds(on)-Tj 曲线。');
    }
    const eossCurveModeForWarning = (document.getElementById('focEossCurveModeSelect') as HTMLSelectElement | null)?.value || 'scalar';
    if (eossCurveModeForWarning === 'preset_si_80v' || eossCurveModeForWarning === 'preset_sic_650v') {
      pushUnique('▲ 当前选用的是示例 Eoss/Qoss/Coss 曲线，不代表目标器件；工程结论请替换为同型号、对应 Vds 条件的器件曲线。');
    }
    const eswRaw = (document.getElementById('focEswInput') as HTMLInputElement | null)?.value?.trim() || '';
    const eossRaw = (document.getElementById('focEossInput') as HTMLInputElement | null)?.value?.trim() || '';
    const qrrRaw = (document.getElementById('focQrrInput') as HTMLInputElement | null)?.value?.trim() || '';
    const qrrIncludesQoss = (document.getElementById('focQrrIncludesQossChk') as HTMLInputElement | null)?.checked ?? false;
    if (qrrIncludesQoss && qrrRaw) pushUnique('ℹ 当前 Qr 定义包含 Qoss/电容性恢复（Nexperia: Qr=Qs+Qoss）；已禁止再独立添加 Eoss。当前仍以 Qr×Vbus 估算总恢复能量，不等于 DPT 能量积分。');
    const eossCurveMode = (document.getElementById('focEossCurveModeSelect') as HTMLSelectElement | null)?.value || 'scalar';
    const hasEossCurve = eossCurveMode !== 'scalar';
    if (!this.useDptMatrixInFoc && !eswRaw && !qrrRaw && !eossRaw && !hasEossCurve) {
      pushUnique('▲ Esw/Qrr/Eoss 均未提供：当前排除开关能量、反向恢复与零电流 Coss 损耗，只保留导通及已启用的死区修正；结温可能明显偏低。');
    } else {
      if (!this.useDptMatrixInFoc && !eswRaw) pushUnique('▲ Esw 未输入：标量开关能量项为 0；若开关损耗不可忽略，请导入覆盖 Vds/Id/Rg/Tj 工况的 DPT LUT 或填写对应工况 Eon+Eoff。');
      if (!eossRaw && !hasEossCurve && !this.useDptMatrixInFoc && !qrrIncludesQoss) pushUnique('ℹ Eoss 未输入：零电流 Coss 充放电项按 0 处理；只有在 Esw 已含该项或确认该损耗可忽略时才保持空白。');
      if (!qrrRaw && !this.useDptMatrixInFoc && !(document.getElementById('focEonIncludesQrrChk') as HTMLInputElement | null)?.checked) {
        pushUnique('ℹ Qrr 未输入：额外反向恢复损耗按 0 处理；仅当 Esw 已包含 Qrr 或确认该项可忽略时才应保持空白。');
      }
    }
    for (const m of extra) {
      const formatted = m.startsWith('▲') || m.startsWith('ℹ') || m.startsWith('✖') ? m : `▲ ${m}`;
      pushUnique(formatted);
    }
    if (msgs.length === 0) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    box.classList.remove('hidden');
    box.innerHTML = msgs.map((m) => `<div>${escapeHtml(m)}</div>`).join('');
  }

  private refreshFocModelAndSpice(): void {
    const model = this.getActiveFocModel();
    const rJc = model.zthJC.reduce((s, c) => s + c.r, 0);
    const rBrd = model.zthBoard.reduce((s, c) => s + c.r, 0);

    const badgeEl = document.getElementById('focModelSummaryBadge');
    if (badgeEl) {
      badgeEl.innerText = `JC(${model.zthJC.length})=${rJc.toFixed(3)} + Brd(${model.zthBoard.length})=${rBrd.toFixed(3)} °C/W`;
    }

    const zthBadge = document.getElementById('focZthValidBadge');
    if (zthBadge) {
      if (model.splitFeasible === false) {
        zthBadge.innerText = 'SPLIT INFEASIBLE';
        zthBadge.className = 'wvp-alert-danger border px-1.5 py-0.5 font-mono text-[10px] rounded-xs';
      } else if (model.zthValidation) {
        zthBadge.innerText = model.zthValidation.passed
          ? `Zth Split OK (${model.zthValidation.maxRelErrPct.toFixed(1)}%)`
          : `Zth Mismatch (${model.zthValidation.maxRelErrPct.toFixed(1)}%)`;
        zthBadge.className = model.zthValidation.passed
          ? 'wvp-alert-ok border px-1.5 py-0.5 font-mono text-[10px] rounded-xs'
          : 'wvp-alert-warn border px-1.5 py-0.5 font-mono text-[10px] rounded-xs';
      } else {
        zthBadge.innerText = 'Zth Preset';
        zthBadge.className = 'px-1.5 py-0.5 bg-[#12161c] border border-[#222933] text-slate-300 font-mono text-[10px] rounded-xs';
      }
    }

    const srcBadge = document.getElementById('focModelSourceBadge');
    if (srcBadge) {
      if (model.splitFeasible === false) {
        srcBadge.innerText = '来源: RθJC 拆分冲突 (不可信)';
        srcBadge.className = 'wvp-alert-danger border px-1.5 py-0.5 font-mono text-[10px] rounded-xs';
      } else if (this.focModelSource === 'tab1_extracted') {
        srcBadge.innerText = `来源: Tab 1 反演 (${this.activeCauerStages.length} 阶)`;
        srcBadge.className = 'wvp-alert-ok border px-1.5 py-0.5 font-mono text-[10px] rounded-xs';
      } else if (this.focModelSource === 'default_demo') {
        srcBadge.innerText = '来源: Demo 自带默认模型';
        srcBadge.className = 'wvp-alert-info border px-1.5 py-0.5 font-mono text-[10px] rounded-xs';
      } else {
        srcBadge.innerText = '来源: 系统默认 Fallback 模型';
        srcBadge.className = 'wvp-alert-warn border px-1.5 py-0.5 font-mono text-[10px] rounded-xs';
      }
    }

    const singleWarn = document.getElementById('focSingleStageWarning');
    if (singleWarn) {
      singleWarn.classList.toggle('hidden', !model.isHeuristicSingleStageSplit);
    }

    const box = document.getElementById('focSpiceTextarea') as HTMLTextAreaElement | null;
    const spBadge = document.getElementById('focSpiceValidBadge');
    if (model.splitFeasible === false) {
      const reason =
        model.splitMeta?.warning ||
        'JC/Board 热路径拆分未通过物理约束校验（请补充器件手册 RθJC 约束），已阻止生成 6-MOS LTspice 热网络。';
      if (box) box.value = `* [SPICE EXPORT BLOCKED]\n* ${reason}`;
      if (spBadge) {
        spBadge.innerText = 'SPICE BLOCKED';
        spBadge.title = reason;
        spBadge.className = 'px-1.5 py-0.5 bg-red-950/75 border border-red-500/60 text-red-200 font-mono text-[10px] rounded-xs';
      }
      return;
    }

    const tAmb = this.readFiniteInput('focTambInput', 25);
    const netlist = focModelToSpice(model, tAmb, 'INV_6MOS_THERM');
    const val = validateFocSpiceNetlist(netlist, model);
    if (box) box.value = netlist;

    if (spBadge) {
      spBadge.innerText = val.valid
        ? val.nodalMathVerified
          ? 'NETLIST & NODAL VERIFIED'
          : 'SYNTAX VALID'
        : 'NETLIST ERROR';
      spBadge.title = val.valid
        ? `Rjc=${val.rJcParsed.toFixed(4)} °C/W, Rbrd=${val.rBrdParsed.toFixed(4)} °C/W, DC nodal err=${val.dcCommonModeError.toExponential(1)}`
        : val.errors.join('; ');
      spBadge.className = val.valid
        ? 'px-1.5 py-0.5 bg-emerald-950/70 border border-emerald-500/60 text-emerald-300 font-mono text-[10px] rounded-xs'
        : 'px-1.5 py-0.5 bg-red-950/70 border border-red-500/60 text-red-300 font-mono text-[10px] rounded-xs';
    }
    this.updateFocDataFlowBar();
  }

  private syncFocViewButtons(): void {
    const activeCls = 'px-2 py-0.5 rounded-xs bg-cyan-600 text-slate-950 font-semibold text-[11px] cursor-pointer';
    const idleCls = 'px-2 py-0.5 rounded-xs text-slate-300 hover:text-white text-[11px] cursor-pointer';
    const map: Array<[FocCanvasMode, string]> = [
      ['tj', 'focViewTjBtn'],
      ['stall', 'focViewStallBtn'],
      ['sweep', 'focViewSweepBtn'],
      ['mission', 'focViewMissionBtn'],
      ['derating', 'focViewDeratingBtn'],
    ];
    for (const [m, id] of map) {
      const btn = document.getElementById(id);
      if (btn) btn.className = this.focCanvasMode === m ? activeCls : idleCls;
    }
  }

  private getFocSelectedChannels(): {
    tab: TabState;
    iaCh: WaveformChannel;
    ibCh: WaveformChannel;
    icCh: WaveformChannel | null;
    vbusCh: WaveformChannel | null;
    daCh: WaveformChannel | null;
    dbCh: WaveformChannel | null;
    dcCh: WaveformChannel | null;
    gateThermalMode: 'preheat' | 'cold';
    rng: { tStart?: number; tEnd?: number };
  } | null {
    const tab = this.app.getActiveTab();
    const iaId = (document.getElementById('focIaSelect') as HTMLSelectElement)?.value;
    const ibId = (document.getElementById('focIbSelect') as HTMLSelectElement)?.value;
    const icId = (document.getElementById('focIcSelect') as HTMLSelectElement)?.value;
    const vbusId = (document.getElementById('focVbusSelect') as HTMLSelectElement)?.value;
    const daId = (document.getElementById('focDaSelect') as HTMLSelectElement)?.value;
    const dbId = (document.getElementById('focDbSelect') as HTMLSelectElement)?.value;
    const dcId = (document.getElementById('focDcSelect') as HTMLSelectElement)?.value;
    const gate = ((document.getElementById('focGateSelect') as HTMLSelectElement)?.value || 'entire') as 'entire' | 'view' | 'cursors';
    const gateThermalMode = ((document.getElementById('focGateInitSelect') as HTMLSelectElement)?.value || 'preheat') as 'preheat' | 'cold';
    const iaCh = tab?.channels[iaId];
    const ibCh = tab?.channels[ibId];
    if (!tab || !iaCh || !ibCh) return null;
    const icCh = icId && icId !== '__auto__' ? tab.channels[icId] || null : null;
    const vbusCh = vbusId && vbusId !== '__const__' ? tab.channels[vbusId] || null : null;
    const daCh = daId && daId !== '__auto__' ? tab.channels[daId] || null : null;
    const dbCh = dbId && dbId !== '__auto__' ? tab.channels[dbId] || null : null;
    const dcCh = dcId && dcId !== '__auto__' ? tab.channels[dcId] || null : null;
    const rng = getChannelGateRange(tab, iaCh, gate);
    return { tab, iaCh, ibCh, icCh, vbusCh, daCh, dbCh, dcCh, gateThermalMode, rng };
  }

  private renderFocSteadyOperatingPoint(): void {
    const hint = document.getElementById('focSteadyOperatingPointHint');
    if (!hint) return;
    const point = this.activeFocSteadyPoint;
    const angleWrap = document.getElementById('focSteadyAngleWrap');
    if (angleWrap) angleWrap.classList.toggle('hidden', point?.mode !== 'locked_rotor');
    if (!point) {
      hint.textContent = '尚未从 FOC DynoLab 导入固定工况。请先在 DynoLab Tab 3 计算并发送一个稳态工作点。';
      return;
    }
    const modeLabel = point.mode === 'locked_rotor' ? '零速固定电角度' : '恒定 dq 旋转工况';
    const angleInput = document.getElementById('focSteadyAngleInput') as HTMLInputElement | null;
    const electricalAngleDeg = point.mode === 'locked_rotor'
      ? (angleInput && Number.isFinite(Number(angleInput.value)) ? Number(angleInput.value) : (point.electricalAngleDeg ?? 90))
      : point.electricalAngleDeg;
    const read = (id: string, fallback: string): string => {
      const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
      return el?.value || fallback;
    };
    const conditions = [
      `Vdc=${read('focVbusConstInput', '--')} V`,
      `${read('focModSelect', 'SVPWM')} m=${read('focModDepthInput', '--')}`,
      `φ=${read('focPfAngleInput', '--')}°`,
      `fsw=${read('focFswKhzInput', '--')} kHz`,
      `td=${read('focTdeadNsInput', '--')} ns`,
      `Tamb=${read('focTambInput', '--')}°C`,
    ];
    const mechanics = Number.isFinite(point.mechanicalSpeedRpm) && Number.isFinite(point.torqueNm)
      ? ` · n=${point.mechanicalSpeedRpm!.toFixed(0)} rpm · T=${point.torqueNm!.toFixed(3)} N·m`
      : '';
    hint.textContent = `${modeLabel} · Id=${(point.idPeakA ?? 0).toFixed(3)} A(pk) · Iq=${point.iqPeakA.toFixed(3)} A(pk) · fe=${point.electricalFrequencyHz.toFixed(3)} Hz${mechanics} · ${conditions.join(' · ')}${point.mode === 'locked_rotor' ? ` · θe=${(electricalAngleDeg ?? 90).toFixed(1)}°` : ''}`;
  }

  private renderFocSteadyResult(result: FocSteadyStateResult): void {
    const box = document.getElementById('focSteadyResultBox');
    if (!box) return;
    const benchComparison = document.getElementById('focBenchComparison');
    if (benchComparison) benchComparison.textContent = '';
    const qualified = result.resultQualification === 'DEVICE_PARAMETERIZED' && result.steadyConverged && !result.thermalRunaway && result.powerBalanceStatus !== 'EXCEEDS_BUDGET';
    const qualificationEl = document.getElementById('focSteadyQualification');
    const powerEl = document.getElementById('focSteadyPower');
    const boardEl = document.getElementById('focSteadyBoard');
    const tjEl = document.getElementById('focSteadyTjMax');
    if (qualificationEl) {
      qualificationEl.textContent = `${result.resultQualification}${result.steadyConverged ? '' : ' · 未收敛'}${result.thermalRunaway ? ' · 热失控' : ''}`;
      qualificationEl.className = `font-semibold mt-0.5 ${qualified ? 'wvp-text-ok' : 'wvp-text-warn'}`;
    }
    const thermalPointUsable = result.steadyConverged && !result.thermalRunaway;
    if (powerEl) powerEl.textContent = thermalPointUsable ? `${result.pInverterTotalW.toFixed(3)} W` : '--（热稳态无效）';
    if (boardEl) boardEl.textContent = thermalPointUsable ? `${result.tBoardSteadyC.toFixed(2)} °C` : '--（热稳态无效）';
    if (tjEl) tjEl.textContent = thermalPointUsable ? `${result.tjMaxSteadyC.toFixed(2)} °C · ${result.hottestKey}` : '--（不得作为稳态结温）';

    const tbody = document.getElementById('focSteadySwitchTableBody');
    if (tbody) {
      tbody.innerHTML = '';
      for (const row of result.perSwitch) {
        const tr = document.createElement('tr');
        tr.className = `border-t border-[#222933] ${thermalPointUsable && row.key === result.hottestKey ? 'bg-rose-950/25' : ''}`;
        const cells = [
          `${row.key}${thermalPointUsable && row.key === result.hottestKey ? ' ★' : ''}`,
          thermalPointUsable ? row.pCondW.toFixed(4) : '--',
          thermalPointUsable ? row.pSwitchingW.toFixed(4) : '--',
          thermalPointUsable ? row.pDeadTimeW.toFixed(4) : '--',
          thermalPointUsable ? row.pTotalW.toFixed(4) : '--',
          thermalPointUsable ? row.boardSteadyC.toFixed(2) : '--',
          thermalPointUsable ? row.tjSteadyC.toFixed(2) : '--',
        ];
        cells.forEach((value, index) => {
          const td = document.createElement('td');
          td.className = `px-2 py-1 ${index === 0 ? 'font-semibold text-cyan-300' : index === 4 ? 'font-semibold text-fg' : index === 6 ? 'text-pink-300' : 'text-slate-200'}`;
          td.textContent = value;
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      }
    }
    const detail = document.getElementById('focSteadyDetail');
    if (detail) {
      const lines = [
        `固定工况：Vdc=${result.vBusConstV.toFixed(3)} V · ${result.modulation} m=${result.modDepthM.toFixed(4)} · φ=${result.pfAngleDeg.toFixed(2)}° · fsw=${(result.fswHz / 1000).toFixed(3)} kHz · td=${result.tDeadNs.toFixed(1)} ns · Tamb=${result.tAmbC.toFixed(1)}°C`,
        `工作点：Id=${result.idPeakA.toFixed(3)} A(pk) · Iq=${result.iqPeakA.toFixed(3)} A(pk) · fe=${result.electricalFrequencyHz.toFixed(3)} Hz${result.mechanicalSpeedRpm === null ? '' : ` · n=${result.mechanicalSpeedRpm.toFixed(0)} rpm`}${result.torqueNm === null ? '' : ` · T=${result.torqueNm.toFixed(3)} N·m`}`,
        `按 ${result.integrationSamples} 个电角度点计算${result.mode === 'rotating' ? '完整电周期平均损耗' : `固定电角度 ${result.electricalAngleDeg?.toFixed(1)}°`}`,
        thermalPointUsable
          ? `Pcond=${result.pCondTotalW.toFixed(3)} W · Psw=${result.pSwitchingTotalW.toFixed(3)} W · Pdead=${result.pDeadTimeTotalW.toFixed(3)} W`
          : 'Pcond/Psw/Pdead/P6MOS：--（热稳态无效；当前内部值仅为迭代诊断，不作为结果）',
        result.busInputPowerW === null ? '' : `FOC 母线输入功率=${result.busInputPowerW.toFixed(3)} W`,
        result.mechanicalPowerW === null ? '' : `FOC 机械输出功率=${result.mechanicalPowerW.toFixed(3)} W`,
        result.dcLinkPowerW === null ? '' : `DC 链路功率=${result.dcLinkPowerW.toFixed(3)} W · 电机端电功率=${result.motorElectricalPowerW?.toFixed(3) ?? '--'} W`,
        !thermalPointUsable ? '热稳态无效：跳过六管损耗与 FOC 逆变器损耗预算比较。' : result.impliedInverterLossW === null ? '无可用 FOC 逆变器损耗预算，跳过功率平衡校验。' : `FOC 效率模型隐含逆变器损耗预算=${result.impliedInverterLossW.toFixed(3)} W · 六管损耗预算余量=${result.inverterLossBudgetMarginW?.toFixed(3) ?? '--'} W · ${result.powerBalanceStatus}`,
        result.integrationErrorPct === null ? '堵转点计算，不涉及电周期积分误差。' : `粗/细积分差异估计 ${result.integrationErrorPct.toFixed(4)}%。`,
        result.pwmCyclesPerElectricalCycle === null ? '静止转子，无电周期 PWM 比值。' : `fsw/fe=${result.pwmCyclesPerElectricalCycle.toFixed(1)} PWM 周期/电周期。`,
        ...result.qualificationReasons,
        ...result.warnings,
      ];
      detail.textContent = lines.join('\n');
    }
    box.classList.remove('hidden');
  }

  private renderFocVoltageEnvelope(rows: FocVoltageEnvelopeRow[], referenceVoltageV: number): void {
    const box = document.getElementById('focVoltageEnvelopeBox');
    const tbody = document.getElementById('focVoltageEnvelopeBody');
    const note = document.getElementById('focVoltageEnvelopeNote');
    const details = document.getElementById('focVoltageEnvelopeDetails');
    if (!box || !tbody) return;
    tbody.innerHTML = '';
    for (const row of rows) {
      const tr = document.createElement('tr');
      const result = row.result;
      const thermalFailure = row.status === 'THERMAL_NOT_CONVERGED' || row.status === 'THERMAL_RUNAWAY';
      const resultUsable = row.status === 'CALCULATED' && Boolean(result?.steadyConverged) && !result?.thermalRunaway;
      tr.className = `border-t border-[#222933] ${row.status === 'VOLTAGE_LIMITED' || row.status === 'THERMAL_RUNAWAY' ? 'bg-rose-950/20' : row.status === 'MODEL_OUT_OF_RANGE' || row.status === 'INVALID_INPUT' || thermalFailure ? 'bg-amber-950/20' : ''}`;
      const values = [
        `${row.vBusV.toFixed(1)} V`,
        row.requiredModDepthM.toFixed(4),
        resultUsable ? result!.pCondTotalW.toFixed(3) : '--',
        resultUsable ? result!.pSwitchingTotalW.toFixed(3) : '--',
        resultUsable ? result!.pDeadTimeTotalW.toFixed(3) : '--',
        resultUsable ? result!.pInverterTotalW.toFixed(3) : '--',
        resultUsable ? `${result!.tjMaxSteadyC.toFixed(2)} °C` : '--（无有效稳态 Tj）',
        row.status === 'VOLTAGE_LIMITED' ? '电压能力不足' : row.status === 'MODEL_OUT_OF_RANGE'
          ? '模型数据越界' : row.status === 'THERMAL_RUNAWAY' ? '热失控'
            : row.status === 'THERMAL_NOT_CONVERGED' ? '热稳态未收敛'
              : row.status === 'INVALID_INPUT' ? '输入/热模型错误' : `${result!.resultQualification}`, 
      ];
      values.forEach((value, index) => {
        const td = document.createElement('td');
        td.className = `px-2 py-1 ${index === 0 ? 'font-semibold text-cyan-300' : index === 5 ? 'font-semibold text-fg' : index === 6 ? 'text-pink-300' : index === 7 ? (resultUsable ? 'wvp-text-ok' : 'wvp-text-danger') : 'text-slate-200'}`;
        td.textContent = value;
        if (index === 7) td.title = row.note;
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    }
    if (note) {
      note.textContent = `参考母线 ${referenceVoltageV.toFixed(2)}V、参考调制度按 m·Vdc 恒定换算。Id/Iq、fe、Fsw、PF、死区、Tamb、MOS 共用器件参数和热网络保持不变。该评估用于电压边界敏感度；若低压点超过线性调制上限则标记电压能力不足，不伪造该点的损耗/结温。DPT/Eoss 数据超出 9～16V 覆盖范围时对应点会拒绝计算。`;
    }
    if (details) {
      details.textContent = rows.map((row) => `${row.vBusV.toFixed(1)}V · m_required=${row.requiredModDepthM.toFixed(4)} · ${row.note}`).join('\n');
    }
    box.classList.remove('hidden');
  }

  private runFocVoltageEnvelope(): void {
    const sourcePoint = this.activeFocSteadyPoint;
    if (!sourcePoint) {
      this.app.showToast('请先从 FOC DynoLab Tab 3 导入固定工况，再执行 9/13.5/16V 电压边界评估。', 'warn');
      return;
    }
    let point: FocSteadyOperatingPoint = sourcePoint;
    if (sourcePoint.mode === 'locked_rotor') {
      const angleRaw = (document.getElementById('focSteadyAngleInput') as HTMLInputElement | null)?.value.trim() ?? '';
      const angle = Number(angleRaw);
      if (!angleRaw || !Number.isFinite(angle) || angle < 0 || angle > 360) {
        this.app.showToast('零速堵转电压边界评估必须输入实际转子电角度 θe（0°～360°）。', 'error');
        return;
      }
      point = { ...sourcePoint, electricalAngleDeg: angle };
    }
    try {
      this.refreshFocModelAndSpice();
      const { mos, ctrl, model } = this.readFocParams();
      const rows = simulateFoc6MosVoltageEnvelope({
        model, mos, ctrl, operatingPoint: point,
        voltagePoints: [9, 13.5, 16],
        referenceVoltageV: ctrl.vBusConstV,
        integrationSamples: 1440,
      });
      this.lastFocVoltageEnvelope = rows;
      this.renderFocVoltageEnvelope(rows, ctrl.vBusConstV);
      const limited = rows.filter((row) => row.status === 'VOLTAGE_LIMITED').map((row) => `${row.vBusV}V`);
      const failed = rows.filter((row) => ['MODEL_OUT_OF_RANGE', 'INVALID_INPUT', 'THERMAL_NOT_CONVERGED', 'THERMAL_RUNAWAY'].includes(row.status)).map((row) => `${row.vBusV}V(${row.status})`);
      const calculated = rows.filter((row) => row.status === 'CALCULATED');
      this.app.showToast(
        `电压边界评估完成：收敛计算 ${calculated.length}/3；电压能力不足 ${limited.join(', ') || '无'}；模型/热求解异常 ${failed.join(', ') || '无'}。`,
        limited.length || failed.length ? 'warn' : 'info'
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.lastFocVoltageEnvelope = null;
      this.renderFocWarnings([`电压边界评估失败：${message}`]);
      this.app.showToast(`电压边界评估失败：${message}`, 'error');
    }
  }

  private runFocSteadyState(): void {
    const sourcePoint = this.activeFocSteadyPoint;
    if (!sourcePoint) {
      this.app.showToast('请先从 FOC DynoLab Tab 3 导入固定工况；恒定稳态计算不从瞬态波形反推 Id/Iq。', 'warn');
      this.renderFocSteadyOperatingPoint();
      return;
    }
    const angleInput = document.getElementById('focSteadyAngleInput') as HTMLInputElement | null;
    let point: FocSteadyOperatingPoint = sourcePoint;
    if (sourcePoint.mode === 'locked_rotor') {
      const angleRaw = angleInput?.value.trim() ?? '';
      if (!angleRaw) {
        this.app.showToast('零速堵转必须输入实际转子电角度 θe，不能留空。', 'error');
        return;
      }
      const angle = Number(angleRaw);
      if (!Number.isFinite(angle) || angle < 0 || angle > 360) {
        this.app.showToast('转子电角度 θe 必须是 0°～360° 的有限数值。', 'error');
        return;
      }
      point = { ...sourcePoint, electricalAngleDeg: angle };
    }
    try {
      this.refreshFocModelAndSpice();
      const { mos, ctrl, model } = this.readFocParams();
      const result = simulateFoc6MosSteadyState({ model, mos, ctrl, operatingPoint: point, integrationSamples: 1440 });
      this.lastFocSteadyResult = result;
      this.switchFocAnalysisMode('steady');
      this.renderFocSteadyOperatingPoint();
      this.renderFocSteadyResult(result);
      this.renderFocWarnings(result.warnings);
      this.updateFocDataFlowBar();
      const thermalPointUsable = result.steadyConverged && !result.thermalRunaway;
      const isQualified = result.resultQualification === 'DEVICE_PARAMETERIZED' && thermalPointUsable && result.powerBalanceStatus !== 'EXCEEDS_BUDGET';
      const toastMessage = !thermalPointUsable
        ? `恒定工况已执行，但未得到有效热稳态（${result.thermalRunaway ? '热失控' : '热稳态未收敛'}）；不显示中间迭代功耗/结温。`
        : `恒定工况计算完成：P6MOS=${result.pInverterTotalW.toFixed(3)}W，Tj_max=${result.tjMaxSteadyC.toFixed(2)}°C（${result.resultQualification}${result.powerBalanceStatus === 'EXCEEDS_BUDGET' ? ' · 超出逆变器损耗预算' : ''}）`;
      this.app.showToast(toastMessage, isQualified ? 'info' : 'warn');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.lastFocSteadyResult = null;
      this.updateFocDataFlowBar();
      this.renderFocWarnings([`恒定工况计算失败：${message}`]);
      const box = document.getElementById('focSteadyResultBox');
      if (box) box.classList.add('hidden');
      this.app.showToast(`恒定工况计算失败：${message}`, 'error');
    }
  }

  private runFocSimulation(): void {
    const sel = this.getFocSelectedChannels();
    if (!sel) {
      this.app.showToast('请先选择三相电流 Ia 与 Ib 通道（或点击「载入 FOC 三相示例」）。', 'warn');
      return;
    }
    if (sel.iaCh.id === sel.ibCh.id) {
      this.app.showToast(
        'Ia 与 Ib 不能选择同一通道：单电阻 (Single-Shunt) 采样系统需先重构三相相电流 Ia/Ib/Ic 后再仿真。',
        'error'
      );
      return;
    }
    try {
      this.refreshFocModelAndSpice();
      const { mos, ctrl, model } = this.readFocParams();
      const res = simulateFoc6Mos(sel.iaCh, sel.ibCh, model, mos, ctrl, {
        tStart: sel.rng.tStart,
        tEnd: sel.rng.tEnd,
        gateThermalMode: sel.gateThermalMode,
        icCh: sel.icCh,
        vbusCh: sel.vbusCh,
        dutyChs: sel.daCh || sel.dbCh || sel.dcCh ? { da: sel.daCh, db: sel.dbCh, dc: sel.dcCh } : undefined,
      });
      this.lastFocSim = res;
      this.lastFocSimFingerprint = this.computeFocInputFingerprint();
      this.lastFocStall = null;
      this.focCanvasMode = 'tj';
      this.syncFocViewButtons();
      const extraMsgs = [...res.warnings];
      if (res.spatialThermalProvenance) {
        extraMsgs.push(`ℹ 热网络拓扑: ${res.spatialThermalProvenance}`);
      }
      if (res.dptLutDiagnostics) {
        extraMsgs.push(
          `ℹ 4D DPT LUT 状态=${res.dptLutDiagnostics.status} · 有效维度=[${res.dptLutDiagnostics.activeDimensions.join(',') || '无'}] · 退化维度=[${res.dptLutDiagnostics.collapsedDimensions.join(',') || '无'}] (Tj:${res.dptLutDiagnostics.tjProvenance}, Rg:${res.dptLutDiagnostics.rgProvenance})`
        );
      }
      this.renderFocWarnings(extraMsgs);

      const resultIsQualified = res.resultQualification === 'DEVICE_PARAMETERIZED';
      const resultPrefix = resultIsQualified ? '' : res.resultQualification === 'INCOMPLETE_LOSS_MODEL' ? '不完整模型估算* · ' : '假设模型估算* · ';
      const hotEl = document.getElementById('focKpiHottest');
      if (hotEl) {
        hotEl.innerText = `${resultPrefix}${res.hottestKey}: ${res.tjMaxGlobalC.toFixed(2)}°C (${
          res.steadyThermalRunaway ? '稳态热失控!' : `稳态~${res.tjSteadyMaxEstC.toFixed(1)}°C`
        })`;
      }
      const pwrEl = document.getElementById('focKpiPower');
      if (pwrEl) {
        pwrEl.innerText = `${res.pInvMeanW.toFixed(2)}${resultIsQualified ? '' : '*'} W / ${res.tBoardFinalC.toFixed(1)}${resultIsQualified ? '' : '*'}°C (${
          res.steadyThermalRunaway ? '热失控' : `稳态~${res.tBoardSteadyEstC.toFixed(1)}°C`
        }, 保守收敛 ${res.thermalConvergencePct.toFixed(0)}% / 六结 ${res.junctionConvergencePct.toFixed(0)}%)`;
      }

      const tbody = document.getElementById('focSwitchTableBody');
      if (tbody) {
        tbody.innerHTML = '';
        res.summaries.forEach((s) => {
          const isHot = s.key === res.hottestKey;
          const tr = document.createElement('tr');
          tr.className = `border-t border-[#222933] ${isHot ? 'bg-rose-950/25' : ''}`;
          tr.innerHTML = `
            <td class="px-2 py-1 font-semibold ${isHot ? 'text-rose-300' : 'text-cyan-300'}">${s.key}${isHot ? ' ★' : ''}</td>
            <td class="px-2 py-1" title="${resultIsQualified ? '参数化模型输出；仍需实际 PCB/器件数据验证' : '带 * 表示假设或不完整损耗模型估算，不可作为热设计签核值'}">${s.tjAvgC.toFixed(2)}${resultIsQualified ? '' : '*'} °C</td>
            <td class="px-2 py-1 text-pink-300" title="${resultIsQualified ? '参数化模型输出；仍需实际 PCB/器件数据验证' : '带 * 表示假设或不完整损耗模型估算，不可作为热设计签核值'}">${s.tjPeakC.toFixed(2)}${resultIsQualified ? '' : '*'} °C</td>
            <td class="px-2 py-1">${s.tjRippleC.toFixed(2)}${resultIsQualified ? '' : '*'} °C</td>
            <td class="px-2 py-1 font-semibold text-fg">${s.pAvgW.toFixed(2)}${resultIsQualified ? '' : '*'} W</td>
            <td class="px-2 py-1">${s.pCondAvgW.toFixed(2)}${resultIsQualified ? '' : '*'} W</td>
            <td class="px-2 py-1">${s.pSwAvgW.toFixed(2)}${resultIsQualified ? '' : '*'} W</td>
            <td class="px-2 py-1">${s.pDeadAvgW.toFixed(2)}${resultIsQualified ? '' : '*'} W</td>
          `;
          tbody.appendChild(tr);
        });
      }

      this.focCanvasMode = 'tj';
      this.syncFocViewButtons();
      this.updateFocDataFlowBar();
      this.drawFocCanvas();
      const dutyNote = res.dutySource === 'external' ? '外部 Duty_A/B/C' : ctrl.modulation;
      const steadyNote = res.steadyThermalRunaway ? '稳态热失控!' : `稳态~${res.tjSteadyMaxEstC.toFixed(1)}°C`;
      this.app.showToast(
        `6-MOS FOC (${dutyNote})${resultIsQualified ? ' [PARAMETERIZED]' : ` [${res.resultQualification}*]`}: ${res.hottestKey} Peak=${res.tjMaxGlobalC.toFixed(2)}°C (${steadyNote}), P_inv=${res.pInvMeanW.toFixed(2)}W`,
        res.overmodulatedCount > 0 || res.warnings.length > 0 ? 'warn' : 'info'
      );
    } catch (err: any) {
      this.renderFocWarnings([`✖ ${err?.message || err}`]);
      this.app.showToast(`FOC 6-MOS 瞬态仿真失败：${err?.message || err}`, 'error');
    }
  }

  private injectFocTracesToScope(): void {
    if (!this.lastFocSim) {
      this.runFocSimulation();
      if (!this.lastFocSim) return;
    }
    const sim = this.lastFocSim;
    const iaId = (document.getElementById('focIaSelect') as HTMLSelectElement)?.value;
    const colors = ['#f472b6', '#fb7185', '#22d3ee', '#38bdf8', '#4ade80', '#facc15'];
    const specs = MOS_SWITCH_KEYS.map((key, idx) => ({
      replaceKey: `foc_tj_${key.toLowerCase()}`,
      name: `${sim.resultQualification === 'DEVICE_PARAMETERIZED' ? 'Tj' : 'Tj*'}_${key}`,
      unit: '°C',
      t: sim.time,
      values: sim.tj[key],
      color: colors[idx],
      badge: sim.resultQualification === 'DEVICE_PARAMETERIZED' ? 'FOC' : 'FOC*',
      expr: `6MOS(${key})`,
      sourceIds: iaId ? [iaId] : [],
      baseChannelId: iaId,
      pinMetrics: key === sim.hottestKey ? (['max'] as Array<'max' | 'average'>) : undefined,
    }));
    specs.push({
      replaceKey: 'foc_pinv_total',
      name: sim.resultQualification === 'DEVICE_PARAMETERIZED' ? 'P_inv_total' : 'P_inv_total*',
      unit: 'W',
      t: sim.time,
      values: sim.pInvTotal,
      color: '#fb923c',
      badge: sim.resultQualification === 'DEVICE_PARAMETERIZED' ? 'INV' : 'INV*',
      expr: 'Sum(P_Q1..Q6)',
      sourceIds: iaId ? [iaId] : [],
      baseChannelId: iaId,
      pinMetrics: ['average'],
    });
    this.app.injectThermalTraces(specs as any, {
      separateView: true,
      toastMessage: `Injected Tj_AH..CL & P_inv_total (${sim.hottestKey} Peak=${sim.tjMaxGlobalC.toFixed(2)} °C) to scope.`,
    });
  }

  private async runFocStallAnalysis(): Promise<void> {
    try {
      this.refreshFocModelAndSpice();
      const { mos, ctrl, model } = this.readFocParams();
      const iPeakA = Math.max(0.5, this.readFiniteInput('focStallIpkInput', 35));
      const tjLimitC = Math.max(40, this.readFiniteInput('focStallLimitInput', 150));
      const rPhaseOhm = Math.max(0.001, this.readFiniteInput('focStallRsInput', 0.25));
      const stallDutyMode = ((document.getElementById('focStallDutyModeSelect') as HTMLSelectElement)?.value || 'resistive') as 'resistive' | 'user_m';

      const currentFingerprint = this.computeFocInputFingerprint();
      const validHotSim =
        this.lastFocSim && this.lastFocSimFingerprint === currentFingerprint ? this.lastFocSim : null;
      if (!validHotSim && this.lastFocSim) {
        this.lastFocSim = null;
        this.lastFocSimFingerprint = null;
      }

      const res = await runFocStallSweepAccelerated({
        iPeakA,
        tjLimitC,
        tAmbC: ctrl.tAmbC,
        tInitialBoardC: validHotSim ? validHotSim.tBoardFinalC : undefined,
        initialThermalState: validHotSim ? validHotSim.finalThermalState : undefined,
        modulation: ctrl.modulation,
        modDepthM: ctrl.modDepthM,
        pfAngleDeg: ctrl.pfAngleDeg,
        fswHz: ctrl.fswHz,
        tDeadNs: ctrl.tDeadNs,
        mos,
        model,
        vBusV: ctrl.vBusConstV,
        horizonSec: 120,
        stallDutyMode,
        rPhaseOhm,
      });
      this.lastFocStall = res;
      this.focCanvasMode = 'stall';
      this.syncFocViewButtons();

      const stallWarnings: string[] = [
        ...res.warnings,
        `堵转扫描条件: ${res.effectiveStallModulation} (m_eff=${res.effectiveStallModDepthM.toFixed(3)}, PF φ=${res.effectiveStallPfAngleDeg.toFixed(1)}°, R_s=${res.rPhaseUsedOhm.toFixed(3)}Ω), t_safe/I²t 基于宏观 Cauer Tj_limit=${tjLimitC}°C 热稳态/瞬态越限（非数据手册绝热短路 SOA 极限）。`,
      ];
      // inheritedMaxTjC is non-null exactly when inheritedFullThermalState is true
      // (both derive from hasValidInitialState in focThermal.ts), so this extra
      // check is a no-op at runtime but lets TypeScript narrow the nullable field.
      if (res.inheritedFullThermalState && res.inheritedMaxTjC !== null) {
        stallWarnings.push(
          `热态初温继承: 已加载最近一次 6-MOS 瞬态完整热网络节点状态 (T_board_init=${res.inheritedBoardTempC.toFixed(1)}°C, Tj_max_init=${res.inheritedMaxTjC.toFixed(1)}°C)。`
        );
      } else if (res.inheritedHotState) {
        stallWarnings.push(
          `热态初温继承: 仅使用标量 Board 初温 ${res.inheritedBoardTempC.toFixed(1)}°C 初始化所有热网络节点；没有完整 6-MOS 热历史，初始结温 Tj_max 未知，不能代表真实结温梯度。`
        );
      } else {
        stallWarnings.push(
          `冷态初温: 当前无有效 6-MOS 瞬态仿真历史，堵转扫描从环境温度 T_amb=${ctrl.tAmbC.toFixed(1)}°C 冷启动。`
        );
      }
      if (res.stallVoltageLimited) {
        stallWarnings.push(
          `▲ 堵转目标电流 I_pk=${iPeakA.toFixed(1)}A 在 R_s=${res.rPhaseUsedOhm.toFixed(3)}Ω 下所需调制比已触及 SVPWM 线性上限 (${res.effectiveStallModDepthM.toFixed(3)})，实际母线可能受限压能力约束。`
        );
      }
      if (res.stallThermalRunaway) {
        stallWarnings.push(
          `▲ 最热电角度 (${res.worstAngleDeg}°, ${res.worstSwitch}) 在 Rds(on) 正温度反馈下发生热失控或稳态未收敛。`
        );
      }
      this.renderFocWarnings(stallWarnings);

      const angEl = document.getElementById('focKpiStallAngle');
      if (angEl) {
        angEl.innerText = `${res.worstAngleDeg}° (${res.worstSwitch}: ${
          res.stallThermalRunaway ? '热失控!' : `${res.worstSteadyTjC.toFixed(1)}°C`
        })`;
      }
      const safeEl = document.getElementById('focKpiStallSafe');
      if (safeEl) {
        safeEl.innerText = res.tSafeSec !== null
          ? `${res.resultQualification !== 'DEVICE_PARAMETERIZED' ? `仅估算(${res.resultQualification}) · ` : ''}t_safe=${res.tSafeSec.toFixed(2)}s @ θ=${res.tSafeAngleDeg}°/${res.transientWorstSwitch} · 正弦等效 I²t:${res.i2tRmsA2s?.toFixed(0)} / 最不利相 I²t:${res.i2tWorstLegA2s?.toFixed(0)} A²s${res.stallVoltageLimited ? ' · 请求电流超出线性调制电压能力（条件估算）' : ''}`
          : !res.stallSteadyConverged
          ? '稳态求解未收敛（不可判 SAFE）'
          : res.stallThermalRunaway
          ? '热失控（不可判 SAFE）'
          : res.stallVoltageLimited
          ? '请求电流超出线性调制电压能力；热结果仅为强制电流假设，不可判 SAFE'
          : res.resultQualification !== 'DEVICE_PARAMETERIZED'
          ? `模型输入等级 ${res.resultQualification}；仅估算，不可判 SAFE`
          : res.steadySafe
          ? `稳态安全；本时域 ${res.transientTime[res.transientTime.length - 1].toFixed(0)}s 未越限`
          : `稳态超限；本时域未越限`;
        const transientThermalLimitCrossed = res.tSafeSec !== null;
        safeEl.className = res.steadySafe && !transientThermalLimitCrossed
          ? 'wvp-text-ok font-semibold'
          : res.resultQualification !== 'DEVICE_PARAMETERIZED' ? 'wvp-text-warn font-semibold' : 'wvp-text-danger font-semibold';
      }

      this.drawFocCanvas();
      this.app.showToast(
        `堵转扫角完成 [${res.resultQualification}] (${res.effectiveStallModulation}, m=${res.effectiveStallModDepthM.toFixed(3)}, R_s=${res.rPhaseUsedOhm.toFixed(3)}Ω, 初温=${res.inheritedBoardTempC.toFixed(1)}°C)：最热 ${res.worstSwitch} @ θ=${res.worstAngleDeg}° (${res.stallThermalRunaway ? '热失控' : `稳态 ${res.worstSteadyTjC.toFixed(1)}°C`})`,
        res.steadySafe && res.tSafeSec === null && !res.stallVoltageLimited && res.resultQualification === 'DEVICE_PARAMETERIZED' ? 'info' : 'warn'
      );
    } catch (err: any) {
      this.app.showToast(`堵转扫角计算失败：${err?.message || err}`, 'error');
    }
  }

  private runFocControlSweepAnalysis(): void {
    const sel = this.getFocSelectedChannels();
    if (!sel) {
      this.app.showToast('请先选择 Ia 与 Ib 通道（或载入 FOC 三相示例）。', 'warn');
      return;
    }
    if (sel.iaCh.id === sel.ibCh.id) {
      this.app.showToast(
        'Ia 与 Ib 不能选择同一通道：单电阻 (Single-Shunt) 采样系统需先重构三相相电流 Ia/Ib/Ic 后再扫频。',
        'error'
      );
      return;
    }
    try {
      this.refreshFocModelAndSpice();
      const { mos, ctrl, model } = this.readFocParams();
      const res = runFocControlSweep(sel.iaCh, sel.ibCh, model, mos, ctrl, {
        tStart: sel.rng.tStart,
        tEnd: sel.rng.tEnd,
        gateThermalMode: sel.gateThermalMode,
        icCh: sel.icCh,
        vbusCh: sel.vbusCh,
      });
      this.lastFocSweep = res;
      this.focCanvasMode = 'sweep';
      this.syncFocViewButtons();

      const extraNotes = [
        ...res.svpwm.warnings.map((w) => `SVPWM：${w}`),
        ...res.dpwm1.warnings.map((w) => `DPWM1：${w}`),
        ...res.spwm.warnings.map((w) => `SPWM：${w}`),
      ];
      if (sel.daCh && sel.dbCh && sel.dcCh) {
        extraNotes.push('调制策略扫频仅比较理论重构波形 (SVPWM vs DPWM1 vs SPWM)，已忽略外部 Duty_A/B/C 选择。');
      }
      this.renderFocWarnings(extraNotes);
      this.drawFocCanvas();

      const pSave = res.svpwm.pInvMeanW - res.dpwm1.pInvMeanW;
      this.app.showToast(
        `${[res.svpwm, res.dpwm1, res.spwm].some((r) => r.resultQualification !== 'DEVICE_PARAMETERIZED') ? '[ESTIMATE*] ' : '[PARAMETERIZED] '}SVPWM (${res.svpwm.pInvMeanW.toFixed(2)}W, ${res.svpwm.tjMaxGlobalC.toFixed(2)}°C) vs DPWM1 (${res.dpwm1.pInvMeanW.toFixed(2)}W, ${res.dpwm1.tjMaxGlobalC.toFixed(2)}°C) -> Saves ${pSave.toFixed(2)} W`,
        [res.svpwm, res.dpwm1, res.spwm].some((r) => r.resultQualification !== 'DEVICE_PARAMETERIZED') ? 'warn' : 'info'
      );
    } catch (err: any) {
      this.app.showToast(`FOC 调制策略扫频失败：${err?.message || err}`, 'error');
    }
  }

  private drawFocCanvas(): void {
    if (document.getElementById('slMainCanvas')) {
      this.drawSingleLegRealCanvas();
      return;
    }
    const canvas = document.getElementById('focMainCanvas') as HTMLCanvasElement | null;
    if (!canvas) return;
    const prep = prepareHiDpiCanvas(canvas);
    if (!prep) return;
    const { ctx, w, h } = prep;
    const th = this.getCanvasTheme();
    ctx.fillStyle = th.bg;
    ctx.fillRect(0, 0, w, h);

    const pad = { l: 54, r: 18, t: 22, b: 28 };
    const pw = Math.max(20, w - pad.l - pad.r);
    const ph = Math.max(20, h - pad.t - pad.b);

    const drawGrid = () => {
      ctx.strokeStyle = th.grid;
      ctx.lineWidth = 1;
      for (let i = 0; i <= 4; i++) {
        const y = pad.t + (ph * i) / 4;
        ctx.beginPath();
        ctx.moveTo(pad.l, y);
        ctx.lineTo(pad.l + pw, y);
        ctx.stroke();
      }
      for (let i = 0; i <= 5; i++) {
        const x = pad.l + (pw * i) / 5;
        ctx.beginPath();
        ctx.moveTo(x, pad.t);
        ctx.lineTo(x, pad.t + ph);
        ctx.stroke();
      }
      ctx.strokeStyle = th.frame;
      ctx.strokeRect(pad.l, pad.t, pw, ph);
    };

    const titleEl = document.getElementById('focCanvasTitle');

    if (this.focCanvasMode === 'tj') {
      if (titleEl) titleEl.innerText = '6-MOS Coupled Junction Temperature Tj(t)';
      const sim = this.lastFocSim;
      if (!sim || sim.time.length < 2) {
        ctx.fillStyle = th.emptyText;
        ctx.font = '12px "IBM Plex Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('在左侧选择分析类型并运行评估，或点击「载入 FOC 三相示例」', w / 2, h / 2);
        return;
      }
      drawGrid();
      const t0 = sim.time[0];
      const tSpan = Math.max(1e-9, sim.time[sim.time.length - 1] - t0);
      let yMin = Infinity;
      let yMax = -Infinity;
      for (const k of MOS_SWITCH_KEYS) {
        const arr = sim.tj[k];
        for (let i = 0; i < arr.length; i++) {
          if (arr[i] < yMin) yMin = arr[i];
          if (arr[i] > yMax) yMax = arr[i];
        }
      }
      for (let i = 0; i < sim.tBoard.length; i++) {
        if (sim.tBoard[i] < yMin) yMin = sim.tBoard[i];
      }
      const ys = Math.max(0.5, yMax - yMin);
      yMin -= ys * 0.08;
      yMax += ys * 0.1;

      const xOf = (t: number) => pad.l + ((t - t0) / tSpan) * pw;
      const yOf = (v: number) => pad.t + ph - ((v - yMin) / (yMax - yMin)) * ph;

      // T_board dashed
      ctx.strokeStyle = th.tBoard;
      ctx.setLineDash([4, 3]);
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      const step = Math.max(1, Math.floor(sim.time.length / 400));
      for (let i = 0; i < sim.time.length; i += step) {
        const px = xOf(sim.time[i]);
        const py = yOf(sim.tBoard[i]);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
      ctx.setLineDash([]);

      const colors = th.focColors;
      MOS_SWITCH_KEYS.forEach((key, idx) => {
        ctx.strokeStyle = colors[idx];
        ctx.lineWidth = key === sim.hottestKey ? 2.2 : 1.3;
        ctx.beginPath();
        const arr = sim.tj[key];
        for (let i = 0; i < sim.time.length; i += step) {
          const px = xOf(sim.time[i]);
          const py = yOf(arr[i]);
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
      });

      ctx.fillStyle = th.axisText;
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      for (let i = 0; i <= 4; i++) {
        const val = yMax - ((yMax - yMin) * i) / 4;
        ctx.fillText(`${val.toFixed(1)}°C`, pad.l - 6, pad.t + (ph * i) / 4 + 3);
      }
      ctx.textAlign = 'center';
      for (let i = 0; i <= 5; i++) {
        ctx.fillText(formatEng(t0 + (tSpan * i) / 5, 's', 2), pad.l + (pw * i) / 5, pad.t + ph + 15);
      }
      ctx.textAlign = 'left';
      ctx.fillStyle = th.titleText;
      ctx.fillText(`6-MOS Tj(t) + T_board (dashed) · Peak ${sim.hottestKey}=${sim.tjMaxGlobalC.toFixed(2)}°C`, pad.l + 6, pad.t - 6);
    } else if (this.focCanvasMode === 'stall') {
      if (titleEl) titleEl.innerText = 'Locked-Rotor Steady Max Tj vs Electrical Angle (0°..360°)';
      const st = this.lastFocStall;
      if (!st || st.anglesDeg.length === 0) {
        ctx.fillStyle = th.emptyText;
        ctx.font = '12px "IBM Plex Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('Click "Run Stall Sweep & I²t Protection" to inspect 0°..360° thermal hotspots', w / 2, h / 2);
        return;
      }
      drawGrid();
      const tjLimit = Math.max(40, this.readFiniteInput('focStallLimitInput', 150));
      let yMin = Math.min(...st.steadyMaxTjPerAngle);
      let yMax = Math.max(tjLimit * 1.05, ...st.steadyMaxTjPerAngle);
      const ys = Math.max(5, yMax - yMin);
      yMin -= ys * 0.08;
      yMax += ys * 0.08;

      const xOf = (deg: number) => pad.l + (deg / 360) * pw;
      const yOf = (v: number) => pad.t + ph - ((v - yMin) / (yMax - yMin)) * ph;

      // Tj_limit line
      if (tjLimit >= yMin && tjLimit <= yMax) {
        ctx.strokeStyle = th.redDashed;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(pad.l, yOf(tjLimit));
        ctx.lineTo(pad.l + pw, yOf(tjLimit));
        ctx.stroke();
        ctx.setLineDash([]);
      }

      ctx.strokeStyle = th.orange;
      ctx.lineWidth = 2;
      ctx.beginPath();
      st.anglesDeg.forEach((deg, idx) => {
        const px = xOf(deg);
        const py = yOf(st.steadyMaxTjPerAngle[idx]);
        if (idx === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();

      // Highlight worst angle
      ctx.fillStyle = th.red;
      ctx.beginPath();
      ctx.arc(xOf(st.worstAngleDeg), yOf(st.worstSteadyTjC), 5, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = th.axisText;
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      for (let i = 0; i <= 4; i++) {
        ctx.fillText(`${(yMax - ((yMax - yMin) * i) / 4).toFixed(0)}°C`, pad.l - 6, pad.t + (ph * i) / 4 + 3);
      }
      ctx.textAlign = 'center';
      for (let deg = 0; deg <= 360; deg += 60) {
        ctx.fillText(`${deg}°`, xOf(deg), pad.t + ph + 15);
      }
      ctx.textAlign = 'left';
      ctx.fillStyle = th.titleText;
      ctx.fillText(`Steady worst: ${st.worstSwitch} @ ${st.worstAngleDeg}° · t_safe: ${st.tSafeSec === null ? `not crossed within ${st.transientTime[st.transientTime.length - 1].toFixed(2)}s` : `${st.tSafeSec.toFixed(2)}s @ ${st.tSafeAngleDeg}° / ${st.transientWorstSwitch}`} · I² ratio ${st.phaseSquaredRatioAtWorst.toFixed(2)}×`, pad.l + 6, pad.t - 6);
    } else if (this.focCanvasMode === 'sweep') {
      if (titleEl) titleEl.innerText = 'Carrier Frequency Trade-off: SVPWM vs DPWM1 Total Loss (W)';
      const sw = this.lastFocSweep;
      if (!sw || sw.fswListHz.length === 0) {
        ctx.fillStyle = th.emptyText;
        ctx.font = '12px "IBM Plex Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('Click "SVPWM vs DPWM1 扫频" to compare carrier frequency loss curves', w / 2, h / 2);
        return;
      }
      drawGrid();
      const fMin = sw.fswListHz[0];
      const fMax = sw.fswListHz[sw.fswListHz.length - 1];
      const allP = [...sw.pMeanSvpwmByFsw, ...sw.pMeanDpwm1ByFsw];
      const yMin = Math.min(...allP) * 0.9;
      const yMax = Math.max(...allP) * 1.1;

      const xOf = (f: number) => pad.l + ((f - fMin) / Math.max(1, fMax - fMin)) * pw;
      const yOf = (p: number) => pad.t + ph - ((p - yMin) / Math.max(1e-3, yMax - yMin)) * ph;

      const drawSeries = (vals: number[], color: string) => {
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        sw.fswListHz.forEach((f, idx) => {
          const px = xOf(f);
          const py = yOf(vals[idx]);
          if (idx === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        });
        ctx.stroke();
        sw.fswListHz.forEach((f, idx) => {
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.arc(xOf(f), yOf(vals[idx]), 3, 0, Math.PI * 2);
          ctx.fill();
        });
      };

      drawSeries(sw.pMeanSvpwmByFsw, th.cyan);
      drawSeries(sw.pMeanDpwm1ByFsw, th.green);

      ctx.fillStyle = th.axisText;
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      for (let i = 0; i <= 4; i++) {
        ctx.fillText(`${(yMax - ((yMax - yMin) * i) / 4).toFixed(1)}W`, pad.l - 6, pad.t + (ph * i) / 4 + 3);
      }
      ctx.textAlign = 'center';
      sw.fswListHz.forEach((f) => ctx.fillText(`${(f / 1000).toFixed(0)}k`, xOf(f), pad.t + ph + 15));
      ctx.textAlign = 'left';
      ctx.fillStyle = th.titleText;
      ctx.fillText('SVPWM (blue) vs DPWM1 60°-Clamp (green) Inverter Total Loss [W] vs f_sw (Hz)', pad.l + 6, pad.t - 6);
    } else if (this.focCanvasMode === 'mission') {
      if (titleEl) titleEl.innerText = '多阶段任务剖面循环 6-MOS Tj(t) & T_board(t)';
      const mp = this.lastMissionResult;
      if (!mp || mp.time.length < 2) {
        ctx.fillStyle = th.emptyText;
        ctx.font = '12px "IBM Plex Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('请展开“多阶段任务剖面循环”并点击“运行任务剖面”', w / 2, h / 2);
        return;
      }
      const t0 = mp.time[0];
      const tSpan = Math.max(1e-6, mp.time[mp.time.length - 1] - t0);
      let yMin = Infinity;
      let yMax = mp.tjLimitC * 1.04;
      for (const k of MOS_SWITCH_KEYS) {
        const arr = mp.tj[k];
        for (let i = 0; i < arr.length; i++) {
          if (arr[i] < yMin) yMin = arr[i];
          if (arr[i] > yMax) yMax = arr[i];
        }
      }
      for (let i = 0; i < mp.tBoard.length; i++) {
        if (mp.tBoard[i] < yMin) yMin = mp.tBoard[i];
      }
      if (!Number.isFinite(yMin)) yMin = 20;
      const ys = Math.max(5, yMax - yMin);
      yMin -= ys * 0.06;
      yMax += ys * 0.08;

      const xOf = (t: number) => pad.l + ((t - t0) / tSpan) * pw;
      const yOf = (v: number) => pad.t + ph - ((v - yMin) / (yMax - yMin)) * ph;

      // Stage alternating translucent bands
      mp.stageSummaries.forEach((s, idx) => {
        const x1 = xOf(s.tStartSec);
        const x2 = xOf(s.tEndSec);
        ctx.fillStyle = s.mode === 'locked_rotor'
          ? 'rgba(244, 63, 94, 0.10)'
          : idx % 2 === 0
          ? 'rgba(56, 189, 248, 0.05)'
          : 'rgba(148, 163, 184, 0.03)';
        ctx.fillRect(x1, pad.t, Math.max(1, x2 - x1), ph);
        if (x2 - x1 >= 34 && s.cycleIndex === 0) {
          ctx.fillStyle = th.axisText;
          ctx.font = '9px "JetBrains Mono", monospace';
          ctx.textAlign = 'center';
          ctx.fillText(s.label.slice(0, 8), (x1 + x2) / 2, pad.t + 11);
        }
      });

      drawGrid();

      // Tj_limit dashed red line
      if (mp.tjLimitC >= yMin && mp.tjLimitC <= yMax) {
        ctx.strokeStyle = th.redDashed;
        ctx.setLineDash([5, 3]);
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(pad.l, yOf(mp.tjLimitC));
        ctx.lineTo(pad.l + pw, yOf(mp.tjLimitC));
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // T_board dashed
      ctx.strokeStyle = th.tBoard;
      ctx.setLineDash([4, 3]);
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      const step = Math.max(1, Math.floor(mp.time.length / 450));
      for (let i = 0; i < mp.time.length; i += step) {
        const px = xOf(mp.time[i]);
        const py = yOf(mp.tBoard[i]);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
      ctx.setLineDash([]);

      const colors = th.focColors;
      MOS_SWITCH_KEYS.forEach((key, idx) => {
        ctx.strokeStyle = colors[idx];
        ctx.lineWidth = key === mp.hottestKeyGlobal ? 2.2 : 1.2;
        ctx.beginPath();
        const arr = mp.tj[key];
        for (let i = 0; i < mp.time.length; i += step) {
          const px = xOf(mp.time[i]);
          const py = yOf(arr[i]);
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
      });

      ctx.fillStyle = th.axisText;
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      for (let i = 0; i <= 4; i++) {
        const val = yMax - ((yMax - yMin) * i) / 4;
        ctx.fillText(`${val.toFixed(0)}°C`, pad.l - 6, pad.t + (ph * i) / 4 + 3);
      }
      ctx.textAlign = 'center';
      for (let i = 0; i <= 5; i++) {
        ctx.fillText(`${(t0 + (tSpan * i) / 5).toFixed(1)}s`, pad.l + (pw * i) / 5, pad.t + ph + 15);
      }
      ctx.textAlign = 'left';
      ctx.fillStyle = th.titleText;
      const ratchetTxt = mp.ratchetDeltaTjC !== null ? ` · 热棘轮 ΔTj=${mp.ratchetDeltaTjC >= 0 ? '+' : ''}${mp.ratchetDeltaTjC.toFixed(2)}°C` : '';
      ctx.fillText(`Peak ${mp.hottestKeyGlobal}=${mp.tjPeakGlobalC.toFixed(1)}°C / Limit ${mp.tjLimitC}°C${ratchetTxt}`, pad.l + 6, pad.t - 6);
    } else if (this.focCanvasMode === 'derating') {
      if (titleEl) titleEl.innerText = '环境温度 × 母线电压 电流降额曲线 I_rms,max(T_amb)';
      const dr = this.lastDeratingResult;
      if (!dr || dr.points.length === 0) {
        ctx.fillStyle = th.emptyText;
        ctx.font = '12px "IBM Plex Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('请展开“温度 × 电压电流降额曲线”并点击“计算降额曲线”', w / 2, h / 2);
        return;
      }
      drawGrid();
      const xMin = Math.min(...dr.tAmbPointsC);
      const xMax = Math.max(...dr.tAmbPointsC);
      const xSpan = Math.max(1, xMax - xMin);
      const validI = dr.points
        .map((p) => (p.iRmsMaxA !== null ? p.iRmsMaxA : 0))
        .filter((v) => Number.isFinite(v));
      const yMin = 0;
      const yMax = Math.max(10, Math.max(...validI, 10) * 1.12);
      const xOf = (t: number) => pad.l + ((t - xMin) / xSpan) * pw;
      const yOf = (iVal: number) => pad.t + ph - ((iVal - yMin) / Math.max(1e-3, yMax - yMin)) * ph;

      const vColors = ['#f59e0b', '#22d3ee', '#4ade80', '#f472b6', '#a78bfa'];
      dr.vBusPointsV.forEach((vBus, vIdx) => {
        const color = vColors[vIdx % vColors.length];
        const pts = dr.points
          .filter((p) => Math.abs(p.vBusV - vBus) < 1e-6)
          .sort((a, b) => a.tAmbC - b.tAmbC);
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        let started = false;
        for (const pt of pts) {
          if (pt.iRmsMaxA === null) {
            started = false;
            continue;
          }
          const px = xOf(pt.tAmbC);
          const py = yOf(pt.iRmsMaxA);
          if (!started) {
            ctx.moveTo(px, py);
            started = true;
          } else {
            ctx.lineTo(px, py);
          }
        }
        ctx.stroke();

        // Draw markers: filled circle for THERMAL_LIMIT, hollow square for LUT/ceiling, red X for VOLTAGE_LIMITED
        for (const pt of pts) {
          const px = xOf(pt.tAmbC);
          if (pt.iRmsMaxA !== null) {
            const py = yOf(pt.iRmsMaxA);
            ctx.fillStyle = color;
            ctx.strokeStyle = color;
            if (pt.limitReason === 'THERMAL_LIMIT' || pt.limitReason === 'ZERO_MARGIN') {
              ctx.beginPath();
              ctx.arc(px, py, 3.5, 0, Math.PI * 2);
              ctx.fill();
            } else {
              ctx.lineWidth = 1.6;
              ctx.strokeRect(px - 3.5, py - 3.5, 7, 7);
            }
          } else if (pt.limitReason === 'VOLTAGE_LIMITED') {
            const py = yOf(0) - 6;
            ctx.strokeStyle = th.red;
            ctx.lineWidth = 1.8;
            ctx.beginPath();
            ctx.moveTo(px - 3.5, py - 3.5);
            ctx.lineTo(px + 3.5, py + 3.5);
            ctx.moveTo(px + 3.5, py - 3.5);
            ctx.lineTo(px - 3.5, py + 3.5);
            ctx.stroke();
          }
        }

        // Legend label top-right
        ctx.fillStyle = color;
        ctx.font = '10px "JetBrains Mono", monospace';
        ctx.textAlign = 'right';
        ctx.fillText(`● ${vBus}V`, pad.l + pw - 6 - vIdx * 58, pad.t + 12);
      });

      ctx.fillStyle = th.axisText;
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      for (let i = 0; i <= 4; i++) {
        const val = yMax - ((yMax - yMin) * i) / 4;
        ctx.fillText(`${val.toFixed(1)}A`, pad.l - 6, pad.t + (ph * i) / 4 + 3);
      }
      ctx.textAlign = 'center';
      dr.tAmbPointsC.forEach((tAmb) => {
        ctx.fillText(`${tAmb}°C`, xOf(tAmb), pad.t + ph + 15);
      });
      ctx.textAlign = 'left';
      ctx.fillStyle = th.titleText;
      ctx.fillText(`Tj_limit=${dr.tjLimitC}°C · 实心圆=热受限 · 方框=LUT/上限 · 红叉=电压受限`, pad.l + 6, pad.t - 6);
    }
  }

  private renderMissionStageTable(): void {
    const tbody = document.getElementById('focMissionStageTableBody');
    const badge = document.getElementById('focMissionStageCountBadge');
    if (badge) {
      const totalDur = this.missionStages.reduce((a, s) => a + (Number.isFinite(s.durationSec) ? s.durationSec : 0), 0);
      badge.textContent = `${this.missionStages.length} 阶段 · 单循环 ${totalDur.toFixed(1)} s`;
    }
    if (!tbody) return;
    tbody.innerHTML = '';
    this.missionStages.forEach((stage, idx) => {
      const tr = document.createElement('tr');
      tr.className = 'border-t border-[#1b222c]';
      const isLock = stage.mode === 'locked_rotor';
      tr.innerHTML = `
        <td class="px-1.5 py-1 text-slate-500">${idx + 1}</td>
        <td class="px-1.5 py-1"><input data-field="label" type="text" value="${escapeHtml(stage.label)}" class="w-24 bg-[#12161c] border border-[#222933] rounded-xs px-1 py-0.5 text-slate-100" /></td>
        <td class="px-1.5 py-1">
          <select data-field="mode" class="bg-[#12161c] border border-[#222933] rounded-xs px-1 py-0.5 text-cyan-200">
            <option value="rotating" ${!isLock ? 'selected' : ''}>旋转</option>
            <option value="locked_rotor" ${isLock ? 'selected' : ''}>堵转</option>
          </select>
        </td>
        <td class="px-1.5 py-1"><input data-field="durationSec" type="number" step="any" min="0.001" value="${stage.durationSec}" class="w-14 bg-[#12161c] border border-[#222933] rounded-xs px-1 py-0.5 text-white" /></td>
        <td class="px-1.5 py-1"><input data-field="iqPeakA" type="number" step="1" value="${stage.iqPeakA}" class="w-14 bg-[#12161c] border border-[#222933] rounded-xs px-1 py-0.5 text-fg" /></td>
        <td class="px-1.5 py-1">
          ${isLock ? '' : `<input data-field="electricalFrequencyHz" type="number" step="any" min="0" value="${stage.electricalFrequencyHz}" class="w-16 bg-input border border-line px-1 py-0.5" aria-label="电频率 (Hz)" />`}
          <input data-field="electricalAngleDeg" type="number" step="any" min="0" max="360" value="${stage.electricalAngleDeg ?? ''}" placeholder="沿用角度" class="w-16 bg-input border border-line px-1 py-0.5" aria-label="起始电角度 (°)" />
        </td>
        <td class="px-1.5 py-1"><input data-field="vBusV" type="number" step="0.5" min="1" value="${stage.vBusV}" class="w-14 bg-[#12161c] border border-[#222933] rounded-xs px-1 py-0.5 text-cyan-200" /></td>
        <td class="px-1.5 py-1"><input data-field="modDepthM" type="number" step="0.05" min="0" max="1.1547" value="${stage.modDepthM}" class="w-14 bg-[#12161c] border border-[#222933] rounded-xs px-1 py-0.5 text-slate-200" /></td>
        <td class="px-1.5 py-1"><input data-field="tAmbC" type="number" step="5" value="${stage.tAmbC ?? 25}" class="w-12 bg-[#12161c] border border-[#222933] rounded-xs px-1 py-0.5 text-emerald-200" /></td>
        <td class="px-1.5 py-1"><button type="button" data-action="del" class="px-1.5 py-0.5 bg-[#161b22] hover:bg-red-950/60 border border-[#222933] text-slate-400 hover:text-red-300 rounded-xs cursor-pointer">删</button></td>
      `;
      tr.querySelectorAll('input, select').forEach((el) => {
        el.addEventListener('change', (ev) => {
          const t = ev.target as HTMLInputElement | HTMLSelectElement;
          const field = t.dataset.field;
          const cur = this.missionStages[idx];
          if (!cur || !field) return;
          if (field === 'label') cur.label = t.value.trim() || `阶段 ${idx + 1}`;
          else if (field === 'mode') {
            cur.mode = t.value === 'locked_rotor' ? 'locked_rotor' : 'rotating';
            if (cur.mode === 'locked_rotor') {
              cur.electricalFrequencyHz = 0;
            }
            this.renderMissionStageTable();
            return;
          } else if (field === 'durationSec') cur.durationSec = Math.max(0.001, Number(t.value) || 1);
          else if (field === 'iqPeakA') cur.iqPeakA = Number(t.value) || 0;
          else if (field === 'electricalFrequencyHz') cur.electricalFrequencyHz = Number(t.value);
          else if (field === 'electricalAngleDeg') cur.electricalAngleDeg = t.value === '' ? undefined : Number(t.value);
          else if (field === 'vBusV') cur.vBusV = Math.max(1, Number(t.value) || 13.5);
          else if (field === 'modDepthM') cur.modDepthM = Math.max(0, Number(t.value) || 0);
          else if (field === 'tAmbC') cur.tAmbC = Number.isFinite(Number(t.value)) ? Number(t.value) : 25;
          const badgeEl = document.getElementById('focMissionStageCountBadge');
          if (badgeEl) {
            const totalDur = this.missionStages.reduce((a, s) => a + s.durationSec, 0);
            badgeEl.textContent = `${this.missionStages.length} 阶段 · 单循环 ${totalDur.toFixed(1)} s`;
          }
        });
      });
      tr.querySelector('[data-action="del"]')?.addEventListener('click', () => {
        if (this.missionStages.length <= 1) {
          this.app.showToast('任务剖面至少保留 1 个阶段。', 'warn');
          return;
        }
        this.missionStages.splice(idx, 1);
        this.renderMissionStageTable();
      });
      tbody.appendChild(tr);
    });
  }

  private runFocMissionProfile(): void {
    if (this.missionStages.length === 0) {
      this.app.showToast('任务剖面阶段列表为空，请先载入预设或新增阶段。', 'warn');
      return;
    }
    try {
      this.refreshFocModelAndSpice();
      const { mos, ctrl, model } = this.readFocParams();
      const repeatCycles = Math.max(1, Math.min(20, Math.round(this.readFiniteInput('focMissionCyclesInput', 3))));
      const tjLimitC = Math.max(40, this.readFiniteInput('focMissionTjLimitInput', 150));
      const dtSec = Math.max(0.005, Math.min(1, this.readFiniteInput('focMissionDtInput', 0.05)));
      const totalDur = this.missionStages.reduce((a, s) => a + s.durationSec, 0) * repeatCycles;
      const maxTimelinePoints = Math.max(200, Math.min(2400, Math.round(totalDur / dtSec)));

      const res = simulateFocMissionProfile({
        model,
        mos,
        baseCtrl: ctrl,
        stages: this.missionStages,
        repeatCycles,
        tjLimitC,
        maxTimelinePoints,
      });
      this.lastMissionResult = res;
      this.renderMissionProfileResult(res);
      this.renderFocWarnings([...res.qualificationReasons, ...res.warnings]);
      this.focCanvasMode = 'mission';
      this.syncFocViewButtons();
      this.drawFocCanvas();

      const qualified = res.resultQualification === 'DEVICE_PARAMETERIZED';
      const status = res.exceededLimit ? '越限' : qualified ? '在限值内' : '估算值';
      this.app.showToast(
        `任务剖面完成（${repeatCycles} 循环, ${res.totalDurationSec.toFixed(3)} s）：峰值 ${res.hottestKeyGlobal}=${res.tjPeakGlobalC.toFixed(1)}°C · ${status}`,
        res.exceededLimit || !qualified ? 'warn' : 'info'
      );
    } catch (err: any) {
      this.app.showToast(`任务剖面计算失败：${err?.message || err}`, 'error');
    }
  }

  private renderMissionProfileResult(res: FocMissionProfileResult): void {
    const box = document.getElementById('focMissionResultBox');
    if (box) box.classList.remove('hidden');
    const peakEl = document.getElementById('focMissionKpiPeak');
    const boardEl = document.getElementById('focMissionKpiBoard');
    const ratchetEl = document.getElementById('focMissionKpiRatchet');
    const statusEl = document.getElementById('focMissionKpiStatus');
    if (peakEl) peakEl.textContent = `${res.tjPeakGlobalC.toFixed(2)} °C (${res.hottestKeyGlobal})`;
    if (boardEl) boardEl.textContent = `${res.tBoardPeakC.toFixed(2)} °C`;
    if (ratchetEl) {
      ratchetEl.textContent =
        res.ratchetDeltaTjC === null
          ? '单循环 (N/A)'
          : `${res.ratchetDeltaTjC >= 0 ? '+' : ''}${res.ratchetDeltaTjC.toFixed(2)} °C`;
    }
    if (statusEl) {
      statusEl.textContent = res.exceededLimit
        ? `越限 @ ${res.firstExceedTimeSec?.toFixed(2)}s (> ${res.tjLimitC}°C)`
        : `${res.resultQualification === 'DEVICE_PARAMETERIZED' ? '在限值内' : '估算'} (余量 ${(res.tjLimitC - res.tjPeakGlobalC).toFixed(1)}°C)`;
      statusEl.className = `font-semibold mt-0.5 ${res.exceededLimit ? 'wvp-text-danger' :
        res.resultQualification === 'DEVICE_PARAMETERIZED' ? 'wvp-text-ok' : 'wvp-text-warn'}`;
    }

    const tbody = document.getElementById('focMissionSummaryTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';
    res.stageSummaries.forEach((s, idx) => {
      const tr = document.createElement('tr');
      tr.className = `border-t border-[#1b222c] ${s.exceededLimit ? 'bg-rose-950/30' : ''}`;
      const tjStart = idx === 0 ? s.tAmbC : res.stageSummaries[idx - 1].tjEndC;
      tr.innerHTML = `
        <td class="px-2 py-1 text-slate-200">C${s.cycleIndex} · ${escapeHtml(s.label)}</td>
        <td class="px-2 py-1 text-slate-400">${s.tStartSec.toFixed(3)}~${s.tEndSec.toFixed(3)}</td>
        <td class="px-2 py-1 font-semibold text-fg">${s.pInvAvgW.toFixed(2)}</td>
        <td class="px-2 py-1 text-slate-300">${tjStart.toFixed(1)}</td>
        <td class="px-2 py-1 ${s.exceededLimit ? 'text-rose-300 font-semibold' : 'text-pink-300'}">${s.tjPeakC.toFixed(1)}</td>
        <td class="px-2 py-1 text-slate-200">${s.tjEndC.toFixed(1)}</td>
        <td class="px-2 py-1 text-cyan-300">${s.hottestKey}</td>
      `;
      tbody.appendChild(tr);
    });
  }

  private injectMissionResultToScope(): void {
    if (!this.lastMissionResult) {
      this.runFocMissionProfile();
      if (!this.lastMissionResult) return;
    }
    const mp = this.lastMissionResult;
    const colors = ['#f472b6', '#fb7185', '#22d3ee', '#38bdf8', '#4ade80', '#facc15'];
    const specs = MOS_SWITCH_KEYS.map((key, idx) => ({
      replaceKey: `foc_mission_tj_${key.toLowerCase()}`,
      name: `MP_Tj_${key}`,
      unit: '°C',
      t: mp.time,
      values: mp.tj[key],
      color: colors[idx],
      badge: 'MP',
      expr: `Mission(${key})`,
      sourceIds: [] as string[],
      pinMetrics: key === mp.hottestKeyGlobal ? (['max'] as Array<'max' | 'average'>) : undefined,
    }));
    specs.push({
      replaceKey: 'foc_mission_tboard',
      name: 'MP_Tboard',
      unit: '°C',
      t: mp.time,
      values: mp.tBoard,
      color: '#94a3b8',
      badge: 'MP',
      expr: 'Mission(Tboard)',
      sourceIds: [],
      pinMetrics: ['max'],
    });
    this.app.injectThermalTraces(specs as any, {
      separateView: true,
      toastMessage: `已注入任务剖面 6-MOS Tj(t) 与 Tboard (${mp.hottestKeyGlobal} Peak=${mp.tjPeakGlobalC.toFixed(1)}°C) 到示波器。`,
    });
  }

  private runFocDeratingCurve(): void {
    try {
      this.refreshFocModelAndSpice();
      const { mos, ctrl, model } = this.readFocParams();
      const tjLimitC = Math.max(40, this.readFiniteInput('focDerateTjLimitInput', 150));
      const iMaxSearchA = Math.max(5, this.readFiniteInput('focDerateImaxInput', 200));
      const parseList = (id: string, fallback: number[]): number[] => {
        const raw = (document.getElementById(id) as HTMLInputElement | null)?.value || '';
        const nums = raw
          .split(/[,;\s]+/)
          .map((s) => Number(s.trim()))
          .filter((v) => Number.isFinite(v));
        return nums.length > 0 ? nums : fallback;
      };
      const tAmbPointsC = parseList('focDerateTambListInput', [25, 45, 65, 85, 105, 125]);
      const vBusPointsV = parseList('focDerateVbusListInput', [9, 13.5, 16]);
      const template: Omit<FocSteadyOperatingPoint, 'iqPeakA'> & { iqPeakA?: number } = this.activeFocSteadyPoint
        ? {
            mode: this.activeFocSteadyPoint.mode || 'rotating',
            electricalFrequencyHz: this.activeFocSteadyPoint.electricalFrequencyHz || 100,
            electricalAngleDeg: this.activeFocSteadyPoint.electricalAngleDeg,
            idPeakA: this.activeFocSteadyPoint.idPeakA,
          }
        : {
            mode: 'rotating',
            electricalFrequencyHz: 150,
          };

      const res = computeFocThermalDeratingCurve({
        model,
        mos,
        ctrl,
        operatingPointTemplate: template,
        tjLimitC,
        tAmbPointsC,
        vBusPointsV,
        referenceVoltageV: ctrl.vBusConstV,
        iMaxSearchA,
      });
      this.lastDeratingResult = res;
      this.renderDeratingCurveResult(res);
      this.renderFocWarnings(res.warnings);
      this.focCanvasMode = 'derating';
      this.syncFocViewButtons();
      this.drawFocCanvas();
      this.app.showToast(`降额曲线计算完成：共 ${res.points.length} 个 (Tamb × Vbus) 工况点。`, 'info');
    } catch (err: any) {
      this.app.showToast(`降额曲线计算失败：${err?.message || err}`, 'error');
    }
  }

  private renderDeratingCurveResult(res: FocDeratingCurveResult): void {
    const box = document.getElementById('focDeratingResultBox');
    if (box) box.classList.remove('hidden');
    const tbody = document.getElementById('focDeratingTableBody');
    const noteEl = document.getElementById('focDeratingNote');
    const reasonLabel: Record<FocDeratingLimitReason, string> = {
      THERMAL_LIMIT: '结温热受限',
      THERMAL_RUNAWAY_BOUNDARY: '热失控临界边界',
      VOLTAGE_LIMITED: '母线电压调制受限',
      DPT_LUT_BOUND: 'DPT 电流网格边界',
      RDS_CURVE_BOUND: 'Rds(Tj) 曲线边界',
      ZERO_MARGIN: '零热余量 (Tamb≥Tj_limit)',
      SEARCH_CEILING_REACHED: '达搜索上限 (未触及热限)',
      INVALID_INPUT: '输入异常',
    };
    if (tbody) {
      tbody.innerHTML = '';
      for (const pt of res.points) {
        const tr = document.createElement('tr');
        tr.className = 'border-t border-[#1b222c]';
        const isWarn = pt.limitReason === 'VOLTAGE_LIMITED' || pt.limitReason === 'ZERO_MARGIN' || pt.limitReason === 'DPT_LUT_BOUND';
        tr.innerHTML = `
          <td class="px-2 py-1 text-slate-200">${pt.tAmbC.toFixed(0)}</td>
          <td class="px-2 py-1 text-cyan-200">${pt.vBusV.toFixed(1)}</td>
          <td class="px-2 py-1 text-cyan-300 font-semibold">${pt.iRmsMaxA !== null ? pt.iRmsMaxA.toFixed(2) : '--'}</td>
          <td class="px-2 py-1 text-slate-300">${pt.iPeakMaxA !== null ? pt.iPeakMaxA.toFixed(2) : '--'}</td>
          <td class="px-2 py-1 text-pink-300">${pt.tjAtMaxC !== null ? pt.tjAtMaxC.toFixed(1) : '--'}</td>
          <td class="px-2 py-1 font-semibold text-fg">${pt.pInverterAtMaxW !== null ? pt.pInverterAtMaxW.toFixed(2) : '--'}</td>
          <td class="px-2 py-1 ${isWarn ? 'wvp-text-warn' : 'wvp-text-ok'}" title="${escapeHtml(pt.note)}">${reasonLabel[pt.limitReason]}</td>
        `;
        tbody.appendChild(tr);
      }
    }
    if (noteEl) {
      noteEl.textContent = `模型等级: ${res.resultQualification} · 工况模式: ${res.mode === 'locked_rotor' ? '零速堵转' : '旋转稳态'} · 目标上限 Tj_limit=${res.tjLimitC}°C（每个结果均经高精度复算确认 Tj_max ≤ Tj_limit）。`;
    }
  }

  public appendMissionStageFromDyno(stage: FocMissionStage, openModal = true): void {
    this.missionStages.push({ ...stage });
    if (openModal) {
      this.openModal();
      this.switchTab('foc');
      this.switchFocAnalysisMode('mission');
    }
    this.renderMissionStageTable();
    this.app.showToast(
      `已追加任务剖面阶段 #${this.missionStages.length}：${stage.label} (${stage.vBusV.toFixed(1)}V, Iq=${stage.iqPeakA.toFixed(1)}A, ${stage.durationSec.toFixed(1)}s)。`,
      'info'
    );
  }

  private loadFoc3PhDemoTab(): void {
    // 3000 pts across 0..0.15s (50us step, 20 kS/s) -> 30 electrical cycles at 200 Hz, 30 A peak, 48 V Vbus
    const n = 3000;
    const dt = 5e-5;
    const fs = 1 / dt;
    const t = new Float64Array(n);
    const ia = new Float32Array(n);
    const ib = new Float32Array(n);
    const ic = new Float32Array(n);
    const vbus = new Float32Array(n);

    for (let i = 0; i < n; i++) {
      const ti = i * dt;
      t[i] = ti;
      const th = 2 * Math.PI * 200 * ti;
      ia[i] = 30 * Math.cos(th);
      ib[i] = 30 * Math.cos(th - (2 * Math.PI) / 3);
      ic[i] = 30 * Math.cos(th + (2 * Math.PI) / 3);
      vbus[i] = 48 + 0.6 * Math.sin(6 * th);
    }

    const meta = analyzeSamplingQuality(t);
    const mkCh = (id: string, name: string, unit: string, color: string, v: Float32Array, vMin: number, vMax: number): WaveformChannel => ({
      id,
      name,
      unit,
      color,
      t,
      v,
      visible: true,
      vMin,
      vMax,
      coupling: 'DC',
      inverted: false,
      isMath: false,
      sourceChannelIds: [],
      fs,
      dt,
      metadata: meta,
    });

    const newTab: TabState = {
      id: `foc_demo_${Date.now()}`,
      fileName: 'BLDC_FOC_3Ph_48V_30A_Demo.csv',
      channels: {
        ch_ia: mkCh('ch_ia', 'Ia', 'A', '#facc15', ia, -40, 40),
        ch_ib: mkCh('ch_ib', 'Ib', 'A', '#22d3ee', ib, -40, 40),
        ch_ic: mkCh('ch_ic', 'Ic', 'A', '#4ade80', ic, -40, 40),
        ch_vbus: mkCh('ch_vbus', 'Vbus', 'V', '#fb923c', vbus, 0, 60),
      },
      drawOrder: ['ch_ia', 'ch_ib', 'ch_ic', 'ch_vbus'],
      activeChannelId: 'ch_ia',
      separateView: true,
      plotMode: 'time',
      view: { startIndex: 0, endIndex: n },
      cursors: { enabled: false, mode: 'off', x1: null, x2: null, y1: null, y2: null, trackingChannel: 'ch_ia' },
      measurementGate: 'view',
      selectedMeasurements: [],
      triggerConfig: { enabled: false, channelId: 'ch_ia', type: 'rising', level: 0, positionPercent: 10 },
      fftOptions: { window: 'hann', scale: 'db', range: 'view', removeDC: true, zeroPadding: 1 },
      motorConfig: { enabled: false, rpm: 3000, polePairs: 4 },
      annotations: [],
      annotationMode: false,
      annotationsVisible: true,
      isOverlap: false,
    };

    this.app.addTab(newTab);
    this.lastActiveTabId = newTab.id;
    // Do NOT wipe Tab 2's activeCauerStages when loading FOC Demo!
    this.focModelSource = 'default_demo';
    this.activeFocHandoffNote = null;
    this.activeFocSteadyPoint = null;
    this.lastFocSteadyResult = null;
    this.renderFocHandoffBanner(false);
    this.switchFocAnalysisMode('transient');
    this.renderFocSteadyOperatingPoint();
    this.updateCauerSummaryBox();
    this.invalidateFocCaches(true);
    this.populateChannelSelectors();
    this.refreshFocModelAndSpice();
    this.runFocSimulation();
  }

  public loadExternalFocAnalysis(payload: FocThermalHandoffPayload): void {
    this.app.addTab(payload.tab);
    this.lastActiveTabId = payload.tab.id;
    this.openModal();
    this.switchTab('foc');
    this.invalidateFocCaches(true);
    this.populateChannelSelectors();

    const setVal = (id: string, val: string | number) => {
      const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
      if (el) el.value = String(val);
    };

    setVal('focIaSelect', payload.iaChannelId);
    setVal('focIbSelect', payload.ibChannelId);
    setVal('focIcSelect', payload.icChannelId);
    setVal('focVbusSelect', payload.vbusChannelId);
    setVal('focDaSelect', payload.daChannelId || '__auto__');
    setVal('focDbSelect', payload.dbChannelId || '__auto__');
    setVal('focDcSelect', payload.dcChannelId || '__auto__');
    setVal('focGateSelect', 'entire');
    setVal('focVbusConstInput', payload.vBusConstV);
    setVal('focTambInput', payload.tAmbC);
    setVal('focModSelect', payload.modulation || 'SVPWM');
    setVal('focModDepthInput', payload.modDepthM);
    setVal('focPfAngleInput', payload.pfAngleDeg);
    setVal('focFswKhzInput', payload.fswKhz);
    setVal('focTdeadNsInput', payload.tDeadNs);
    this.scopeFieldBinder.clearBindings([
      'focVbusConstInput',
      'focTambInput',
      'focFswKhzInput',
      'focTdeadNsInput',
    ]);
    // Keep the thermal panel's device-specific Rds, Vgs, Vsd and DPT calibration together.
    if (typeof payload.rsPhaseOhm === 'number' && Number.isFinite(payload.rsPhaseOhm) && payload.rsPhaseOhm > 0) {
      setVal('focStallRsInput', payload.rsPhaseOhm.toFixed(4));
    }

    this.activeFocHandoffNote =
      payload.handoffNote ||
      '已从 FOC 测功台同步波形标签页，请确认顶部全局通道映射后开启单桥臂实测计算。';
    this.activeFocSteadyPoint = payload.steadyOperatingPoint;
    this.renderFocHandoffBanner(true, this.activeFocHandoffNote);
    this.refreshSingleLegIdleOrStatusUI();
    this.updateFocDataFlowBar();
    window.dispatchEvent(new Event('wvp-dyno-handoff-change'));
  }

  public getDynoHandoffState(): { active: boolean; summary: string } {
    const active = Boolean(this.activeFocSteadyPoint || this.activeFocHandoffNote);
    const summary = this.activeFocHandoffNote || '';
    return { active, summary };
  }

  public clearDynoHandoff(silent = false): void {
    const hadLocal = Boolean(this.activeFocSteadyPoint || this.activeFocHandoffNote);
    const hadHub = Boolean(thermalSimHub.getSnapshot().latestDynoOperatingPoint);
    this.activeFocSteadyPoint = null;
    this.activeFocHandoffNote = null;
    this.renderFocHandoffBanner(false);
    thermalSimHub.clearDynoOperatingPoint();
    this.invalidateFocCaches(true);
    this.refreshSingleLegIdleOrStatusUI();
    this.updateFocDataFlowBar();
    window.dispatchEvent(new Event('wvp-dyno-handoff-change'));
    if (!silent && (hadLocal || hadHub)) {
      this.app.showToast('已清除来自 FOC 测功台推送的工况与快照数据。', 'info');
    }
  }

  // ==================== P1: Double Pulse Test (DPT) Methods ====================

  private loadDptDemoTab(): void {
    const { vgsCh, vdsCh, idsCh } = generateDptDemoChannels();
    const newTab: TabState = {
      id: `dpt_demo_${Date.now()}`,
      fileName: 'MOS_DPT_48V_45A_Demo.csv',
      channels: {
        [vgsCh.id]: vgsCh,
        [vdsCh.id]: vdsCh,
        [idsCh.id]: idsCh,
      },
      drawOrder: [vgsCh.id, vdsCh.id, idsCh.id],
      activeChannelId: vdsCh.id,
      separateView: true,
      plotMode: 'time',
      view: { startIndex: 0, endIndex: vdsCh.t.length },
      cursors: { enabled: false, mode: 'off', x1: null, x2: null, y1: null, y2: null, trackingChannel: vdsCh.id },
      measurementGate: 'view',
      selectedMeasurements: [],
      triggerConfig: { enabled: false, channelId: vgsCh.id, type: 'rising', level: 5, positionPercent: 10 },
      fftOptions: { window: 'hann', scale: 'db', range: 'view', removeDC: true, zeroPadding: 1 },
      motorConfig: { enabled: false, rpm: null, polePairs: null },
      annotations: [],
      annotationMode: false,
      annotationsVisible: true,
      isOverlap: false,
    };

    this.app.addTab(newTab);
    this.lastActiveTabId = newTab.id;
    this.populateChannelSelectors();
    const setSel = (id: string, val: string) => {
      const el = document.getElementById(id) as HTMLSelectElement | null;
      if (el) el.value = val;
    };
    this.globalChannelMap.topology = 'high_side';
    this.globalChannelMap.vhgs = vgsCh.id;
    this.globalChannelMap.vhds = vdsCh.id;
    this.globalChannelMap.ihds = idsCh.id;
    this.syncGlobalSelectElementsFromState();
    this.updateTopologyButtonsAndGroups();
    this.updateGlobalMapSummary();
    setSel('dptRegimeSelect', 'fixed_duty');
    this.getSharedOperatingRegime();
    const deskewInp = document.getElementById('dptDeskewInput') as HTMLInputElement | null;
    if (deskewInp) deskewInp.value = '0';
    this.dptFieldManualOverride = { fsw: false, duty: false, deadTime: false, vbus: false, vsd: false };
    this.switchTab('dpt');
    this.syncDptMeasuredParamsFromScope(true);
    this.runDptAnalysis();
  }

  private resolveLowestTempSiblingChannel(
    tab: TabState,
    mappedId: string
  ): WaveformChannel | null {
    if (!mappedId) return null;
    const mapped = tab.channels[mappedId];
    if (!mapped) return null;
    // When the user explicitly selected a specific LTspice step, strictly honor that step's channel
    // instead of jumping back to the lowest-temperature step.
    if (getActiveLtspiceStepKey(tab) !== LTSPICE_STEP_FILTER_ALL) {
      return mapped;
    }
    const baseName = mapped.name
      .replace(/\[[^\]]*\]/g, '')
      .replace(/\b(?:temp|tj|t)\s*=\s*-?\d+(?:\.\d+)?\s*(?:°?c|degc|c)?\b/gi, '')
      .replace(/@\s*-?\d+(?:\.\d+)?\s*(?:°?c|degc|c)?\b/gi, '')
      .replace(/\s+/g, '')
      .toLowerCase();
    const candidates = Object.values(tab.channels).filter((ch) => {
      const bn = ch.name
        .replace(/\[[^\]]*\]/g, '')
        .replace(/\b(?:temp|tj|t)\s*=\s*-?\d+(?:\.\d+)?\s*(?:°?c|degc|c)?\b/gi, '')
        .replace(/@\s*-?\d+(?:\.\d+)?\s*(?:°?c|degc|c)?\b/gi, '')
        .replace(/\s+/g, '')
        .toLowerCase();
      return bn === baseName;
    });
    if (candidates.length <= 1) return mapped;
    let best = mapped;
    let bestTemp = extractChannelTempC(mapped).tjC ?? Infinity;
    for (const ch of candidates) {
      const tj = extractChannelTempC(ch).tjC;
      if (tj !== null && tj < bestTemp) {
        bestTemp = tj;
        best = ch;
      }
    }
    return best;
  }

  private computeHighRatioFallbackPct(ch: WaveformChannel, tStart?: number, tEnd?: number): number | null {
    const n = Math.min(ch.t.length, ch.v.length);
    if (n < 4) return null;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (let i = 0; i < n; i++) {
      const ti = ch.t[i];
      if (tStart !== undefined && ti < tStart) continue;
      if (tEnd !== undefined && ti > tEnd) break;
      const vi = ch.v[i];
      if (!Number.isFinite(vi)) continue;
      if (vi < vMin) vMin = vi;
      if (vi > vMax) vMax = vi;
    }
    if (!Number.isFinite(vMin) || !Number.isFinite(vMax) || vMax - vMin < 1e-3) return null;
    const mid = 0.5 * (vMin + vMax);
    let highTime = 0;
    let totalTime = 0;
    for (let i = 1; i < n; i++) {
      const t0 = ch.t[i - 1];
      const t1 = ch.t[i];
      if (tStart !== undefined && t1 < tStart) continue;
      if (tEnd !== undefined && t0 > tEnd) break;
      const dt = t1 - t0;
      if (!(dt > 0)) continue;
      totalTime += dt;
      const v0 = ch.v[i - 1];
      const v1 = ch.v[i];
      if (v0 >= mid && v1 >= mid) {
        highTime += dt;
      } else if ((v0 >= mid) !== (v1 >= mid)) {
        const frac = Math.abs(v1 - v0) > 1e-9 ? Math.abs(mid - v0) / Math.abs(v1 - v0) : 0.5;
        highTime += dt * (v0 >= mid ? frac : 1 - frac);
      }
    }
    if (!(totalTime > 0)) return null;
    return Math.max(0, Math.min(100, (highTime / totalTime) * 100));
  }

  private syncDptMeasuredParamsFromScope(forceReset: boolean): void {
    const tab = this.app.getActiveTab();
    const regime = this.getSharedOperatingRegime();
    const activeIds = this.getActiveMosIds('dpt');
    const vgsCh = tab ? this.resolveLowestTempSiblingChannel(tab, activeIds.vgsId) : null;
    const vdsCh = tab ? this.resolveLowestTempSiblingChannel(tab, activeIds.vdsId) : null;
    const idsCh = tab ? this.resolveLowestTempSiblingChannel(tab, activeIds.idsId) : null;
    const vbusCh = tab ? this.resolveLowestTempSiblingChannel(tab, this.globalChannelMap.vbus) : null;
    const iaCh = tab ? this.resolveLowestTempSiblingChannel(tab, this.globalChannelMap.ia) : null;
    const hallCh = tab ? this.resolveLowestTempSiblingChannel(tab, this.globalChannelMap.hall1) : null;

    let fswKhz: number | null = null;
    let dutyPct: number | null = null;
    let deadTimeNs: number | null = null;
    let vbusV: number | null = null;
    let vsdV: number | null = null;
    let fswSourceLabel = '全窗 T';
    let dutySourceLabel = '波形导通';
    let deadTimeSourceLabel = '空';
    let vbusSourceLabel = '空';
    let vsdSourceLabel = '空';
    let deadTimeDetail = '';

    const oppVgsId =
      activeIds.side === 'low' ? this.globalChannelMap.vhgs : this.globalChannelMap.vlgs;
    const oppVgsCh = tab && oppVgsId ? this.resolveLowestTempSiblingChannel(tab, oppVgsId) : null;

    // Auto-scope DPT measurements according to Operating Regime (first 10 pulses or 1 electrical cycle)
    const scoped = vgsCh
      ? computeDptScopedTimeRange({
          vgsCh,
          regime,
          phaseCh: iaCh,
          hallCh,
          oppositeVgsCh: oppVgsCh,
          vdsCh,
          maxPulses: 10,
        })
      : null;
    const tStart = scoped?.tStart;
    const tEnd = scoped?.tEnd;

    if (tab && vgsCh) {
      const hasScopedWindow =
        tStart !== undefined && tEnd !== undefined && Number.isFinite(tStart) && Number.isFinite(tEnd) && tEnd > tStart;
      const measureCh = (ch: WaveformChannel) =>
        hasScopedWindow
          ? computeMeasurements(ch, 'view', tab.view, tab.cursors, { tStart, tEnd })
          : computeMeasurements(ch, 'entire', tab.view, tab.cursors);
      const m = measureCh(vgsCh);
      const vgsSwingEst =
        m.max !== null && m.min !== null && Number.isFinite(m.max) && Number.isFinite(m.min)
          ? m.max - m.min
          : Infinity;
      const isFlatAlwaysOff = vgsSwingEst < 1.5 && (m.max ?? 0) < 2.5;
      if (!isFlatAlwaysOff && m.frequency !== null && Number.isFinite(m.frequency) && m.frequency > 0) {
        fswKhz = m.frequency / 1e3;
        fswSourceLabel = '自动(实测)';
      } else if (isFlatAlwaysOff) {
        // Passive body-diode MOS (always-OFF gate): infer switching frequency from complementary gate or Vds
        const oppM = oppVgsCh ? measureCh(oppVgsCh) : null;
        if (oppM && oppM.frequency !== null && Number.isFinite(oppM.frequency) && oppM.frequency > 0) {
          fswKhz = oppM.frequency / 1e3;
          fswSourceLabel = '互补门极实测';
        } else if (vdsCh) {
          const vdsM = measureCh(vdsCh);
          if (vdsM.frequency !== null && Number.isFinite(vdsM.frequency) && vdsM.frequency > 0) {
            fswKhz = vdsM.frequency / 1e3;
            fswSourceLabel = 'Vds换流实测';
          }
        }
      }
      if (isFlatAlwaysOff) {
        dutyPct = 0;
        dutySourceLabel = '门极常闭(体二极管)';
      } else if (m.dutyCycle !== null && Number.isFinite(m.dutyCycle) && m.dutyCycle >= 0 && m.dutyCycle <= 100) {
        dutyPct = m.dutyCycle;
        dutySourceLabel = regime === 'foc_elec_cycle' ? '波形均值' : '自动(实测)';
      } else {
        const ratio = this.computeHighRatioFallbackPct(vgsCh, tStart, tEnd);
        if (ratio !== null) {
          dutyPct = ratio;
          dutySourceLabel = regime === 'foc_elec_cycle' ? '高电平比' : '自动(高电平比)';
        }
      }
    }

    // Auto-extract Vbus from Vbus channel or steady OFF-state Vds
    if (tab && (vbusCh || vdsCh)) {
      const vb = extractMeasuredVbusFromChannels(vbusCh, vdsCh, tStart, tEnd);
      if (vb.vbusV !== null && Number.isFinite(vb.vbusV) && vb.vbusV > 0.5) {
        vbusV = vb.vbusV;
        vbusSourceLabel = vb.sourceLabel;
      }
    }

    // Auto-extract body-diode V_SD from freewheeling segments (Vgs low, Vds < -0.25V, Ids < -0.2A)
    if (tab && vgsCh && vdsCh && idsCh) {
      const vsd = extractMeasuredVsdFromChannels(vgsCh, vdsCh, idsCh, tStart, tEnd);
      if (vsd.vsdV !== null && Number.isFinite(vsd.vsdV) && vsd.vsdV > 0.1) {
        vsdV = vsd.vsdV;
        vsdSourceLabel = vsd.sourceLabel;
      }
    }

    // Preserve dual-gate 4-threshold dead-time extraction for the 4 bottom DT_1.6 / DT_1.0 cards
    if (tab) {
      const vhgsCh = this.resolveLowestTempSiblingChannel(tab, this.globalChannelMap.vhgs);
      const vlgsCh = this.resolveLowestTempSiblingChannel(tab, this.globalChannelMap.vlgs);
      if (vhgsCh && vlgsCh) {
        const dtRes = extractDualGateDeadTime(vhgsCh, vlgsCh, tStart, tEnd);
        this.lastDualGateDeadTime = dtRes;
        if (dtRes.valid && dtRes.tDeadAvgNs !== null) {
          deadTimeNs = dtRes.tDeadAvgNs;
          deadTimeSourceLabel = '双门极实测';
          deadTimeDetail = dtRes.summary;
        }
      } else {
        this.lastDualGateDeadTime = null;
      }
    } else {
      this.lastDualGateDeadTime = null;
    }

    this.lastDptMeasuredParams = {
      fswKhz,
      dutyPct,
      deadTimeNs,
      vbusV,
      vsdV,
      fswSourceLabel,
      dutySourceLabel,
      deadTimeSourceLabel,
      vbusSourceLabel,
      vsdSourceLabel,
      deadTimeDetail,
    };

    const vbusInput = document.getElementById('dptVbusOverrideInput') as HTMLInputElement | null;
    if (vbusInput && (forceReset || !this.dptFieldManualOverride.vbus)) {
      vbusInput.value = vbusV !== null ? Number(vbusV.toFixed(2)).toString() : '';
    }
    const fswInput = document.getElementById('dptAvgFswInput') as HTMLInputElement | null;
    if (fswInput && (forceReset || !this.dptFieldManualOverride.fsw)) {
      fswInput.value = fswKhz !== null ? Number(fswKhz.toFixed(2)).toString() : '';
    }
    const dutyInput = document.getElementById('dptDutyInput') as HTMLInputElement | null;
    if (dutyInput && (forceReset || !this.dptFieldManualOverride.duty)) {
      dutyInput.value = dutyPct !== null ? dutyPct.toFixed(1) : '';
    }
    const vsdInput = document.getElementById('dptVsdInput') as HTMLInputElement | null;
    if (vsdInput && (forceReset || !this.dptFieldManualOverride.vsd)) {
      vsdInput.value = vsdV !== null ? vsdV.toFixed(2) : '';
    }
    this.updateDptMeasuredBadges();
  }

  private updateDptPulseDutyDisplay(): void {
    const sideSnap = this.getActiveSideSnapshot('dpt');
    const dutyRangeEl = document.getElementById('dptDutyRangeNote');
    const dutyInput = document.getElementById('dptDutyInput') as HTMLInputElement | null;
    if (!sideSnap || !sideSnap.loss.valid) {
      if (dutyRangeEl) {
        dutyRangeEl.textContent = '';
        dutyRangeEl.classList.add('hidden');
      }
      return;
    }
    const summary = computePulseDutySummary(
      sideSnap.loss,
      this.dptSelectedOnEventId,
      this.dptSelectedOffEventId
    );
    const regime = this.getSharedOperatingRegime();
    const activeDuty = summary.selectedPulseDutyPct ?? summary.avgDutyPct;
    if (activeDuty !== null && Number.isFinite(activeDuty)) {
      this.lastDptMeasuredParams.dutyPct = activeDuty;
      this.lastDptMeasuredParams.dutySourceLabel =
        regime === 'foc_elec_cycle' || summary.isVariableDuty
          ? '当前脉冲'
          : '自动(实测)';
      if (dutyInput && !this.dptFieldManualOverride.duty) {
        dutyInput.value = activeDuty.toFixed(1);
      }
    }
    if (dutyRangeEl) {
      if (
        (regime === 'foc_elec_cycle' || summary.isVariableDuty) &&
        summary.minDutyPct !== null &&
        summary.maxDutyPct !== null
      ) {
        const curDutyStr = activeDuty !== null ? `当前脉冲 ${activeDuty.toFixed(1)}% · ` : '';
        dutyRangeEl.textContent = `${curDutyStr}电周期变占空比范围 ${summary.minDutyPct.toFixed(1)}% ~ ${summary.maxDutyPct.toFixed(1)}%（共 ${summary.pulseCount} 脉冲）`;
        dutyRangeEl.classList.remove('hidden');
      } else {
        dutyRangeEl.textContent = '';
        dutyRangeEl.classList.add('hidden');
      }
    }
    this.updateDptMeasuredBadges();
  }

  private updateDptMeasuredBadges(): void {
    const applyBadge = (
      badgeId: string,
      inputId: string,
      isManual: boolean,
      autoValue: number | null,
      autoLabel: string,
      emptyFallbackLabel: string
    ) => {
      const badge = document.getElementById(badgeId);
      const input = document.getElementById(inputId) as HTMLInputElement | null;
      if (!badge) return;
      const hasVal = Boolean(input?.value?.trim());
      if (isManual) {
        badge.textContent = hasVal ? '手动覆盖' : emptyFallbackLabel;
        badge.className = hasVal
          ? 'text-[9px] font-mono px-1 py-0 rounded-xs border border-amber-500/60 bg-amber-950/50 text-amber-200 shrink-0'
          : 'text-[9px] font-mono px-1 py-0 rounded-xs border border-line bg-panel text-fg-muted shrink-0';
      } else if (autoValue !== null && hasVal) {
        badge.textContent = autoLabel;
        badge.className = 'text-[9px] font-mono px-1 py-0 rounded-xs border border-emerald-600/60 bg-emerald-950/50 text-emerald-200 shrink-0';
      } else {
        badge.textContent = emptyFallbackLabel;
        badge.className = 'text-[9px] font-mono px-1 py-0 rounded-xs border border-line bg-panel text-fg-muted shrink-0';
      }
    };

    applyBadge(
      'dptVbusSourceBadge',
      'dptVbusOverrideInput',
      this.dptFieldManualOverride.vbus,
      this.lastDptMeasuredParams.vbusV,
      this.lastDptMeasuredParams.vbusSourceLabel,
      '空'
    );
    applyBadge(
      'dptFswSourceBadge',
      'dptAvgFswInput',
      this.dptFieldManualOverride.fsw,
      this.lastDptMeasuredParams.fswKhz,
      this.lastDptMeasuredParams.fswSourceLabel,
      '全窗 T'
    );
    applyBadge(
      'dptDutySourceBadge',
      'dptDutyInput',
      this.dptFieldManualOverride.duty,
      this.lastDptMeasuredParams.dutyPct,
      this.lastDptMeasuredParams.dutySourceLabel,
      '波形导通'
    );
    applyBadge(
      'dptVsdSourceBadge',
      'dptVsdInput',
      this.dptFieldManualOverride.vsd,
      this.lastDptMeasuredParams.vsdV,
      this.lastDptMeasuredParams.vsdSourceLabel,
      '空'
    );

    const fmtDt = (val: number | null | undefined): string =>
      val !== null && val !== undefined && Number.isFinite(val) ? `${val.toFixed(1)} ns` : '--';
    const dtRes = this.lastDualGateDeadTime;
    const setDtText = (id: string, val: number | null | undefined) => {
      const el = document.getElementById(id);
      if (el) el.textContent = fmtDt(val);
    };
    setDtText('dptKpiDt16Up', dtRes?.dt16UpNs);
    setDtText('dptKpiDt16Dn', dtRes?.dt16DnNs);
    setDtText('dptKpiDt10Up', dtRes?.dt10UpNs);
    setDtText('dptKpiDt10Dn', dtRes?.dt10DnNs);
  }

  private syncSharedWindowControlsUI(): void {
    this.sharedWindowMode = 'power_tail';
    const dptZeroChk = document.getElementById('dptAutoZeroIdsChk') as HTMLInputElement | null;
    const lossZeroChk = document.getElementById('thermLossAutoZeroIdsChk') as HTMLInputElement | null;
    if (dptZeroChk) dptZeroChk.checked = this.sharedAutoZeroIds;
    if (lossZeroChk) lossZeroChk.checked = this.sharedAutoZeroIds;
    const slWinReadout = document.getElementById('slWindowModeReadout');
    if (slWinReadout) {
      slWinReadout.textContent = '功率尾部收敛';
    }
  }

  private getActiveSideSnapshot(tabKey: 'loss' | 'dpt'): UnifiedMosSideSnapshot | null {
    const snap = tabKey === 'dpt' ? this.lastDptSnapshot : this.lastUnifiedSnapshot;
    if (!snap || !snap.valid) return null;
    const preferred: UnifiedMosSide =
      this.globalChannelMap.topology === 'low_side'
        ? 'low'
        : this.globalChannelMap.topology === 'high_side'
          ? 'high'
          : this.tabInspectSide[tabKey];
    // Strictly honor requested side so selecting Low-Side never silently displays High-Side waveforms
    return preferred === 'low' ? (snap.lowSide ?? null) : (snap.highSide ?? null);
  }

  private async computeAndDistributeUnifiedSnapshot(opts: {
    gate?: 'entire' | 'view' | 'cursors';
    deskewNs?: number;
    vBusOverrideV?: number;
    tStartOverride?: number;
    tEndOverride?: number;
    operatingRegime?: 'auto' | 'fixed_duty' | 'foc_elec_cycle';
    feOverrideHz?: number | null;
    fingerprint?: string;
  } = {}): Promise<UnifiedThermalSnapshot | null> {
    const tab = this.app.getActiveTab();
    if (!tab) return null;
    const channels = Object.values(tab.channels);
    if (channels.length === 0) return null;

    let tStart = opts.tStartOverride;
    let tEnd = opts.tEndOverride;
    if (tStart === undefined && tEnd === undefined && opts.gate) {
      const refIds = this.getActiveMosIds('loss');
      const refCh = tab.channels[refIds.vdsId] || tab.channels[refIds.vgsId] || channels[0];
      if (refCh) {
        const rng = getChannelGateRange(tab, refCh, opts.gate);
        tStart = rng.tStart;
        tEnd = rng.tEnd;
      }
    }

    const multiRes = await computeMultiTempUnifiedSnapshotAccelerated({
      channels,
      globalMap: this.globalChannelMap,
      selectedPhase: 'A',
      operatingRegime: opts.operatingRegime ?? this.getSharedOperatingRegime(),
      windowMode: this.sharedWindowMode,
      idsDeskewNs: Number.isFinite(opts.deskewNs ?? 0) ? (opts.deskewNs ?? 0) : 0,
      autoZeroIds: this.sharedAutoZeroIds,
      vBusOverrideV: opts.vBusOverrideV,
      feOverrideHz: opts.feOverrideHz ?? undefined,
      tStart,
      tEnd,
      evalDeltaEossUj: this.lastSharedCossEval?.evalDeltaEossUj,
    });
    this.lastMultiTempResult = multiRes;
    this.importedMosSelectorBatchModels = [];

    // Respect explicit LTspice step selection for foreground inspection; use lowest-temp step when viewing "__all__".
    const activeStepKey = getActiveLtspiceStepKey(tab);
    let foregroundSnap = multiRes.lowestSnapshot;
    if (activeStepKey !== LTSPICE_STEP_FILTER_ALL) {
      const stepChannels = getStepFilteredChannels(tab);
      const activeSnap = await computeUnifiedThermalSnapshotAccelerated({
        channels: stepChannels,
        globalMap: this.globalChannelMap,
        selectedPhase: 'A',
        operatingRegime: opts.operatingRegime ?? this.getSharedOperatingRegime(),
        windowMode: this.sharedWindowMode,
        idsDeskewNs: Number.isFinite(opts.deskewNs ?? 0) ? (opts.deskewNs ?? 0) : 0,
        autoZeroIds: this.sharedAutoZeroIds,
        vBusOverrideV: opts.vBusOverrideV,
        feOverrideHz: opts.feOverrideHz ?? undefined,
        tStart,
        tEnd,
        evalDeltaEossUj: this.lastSharedCossEval?.evalDeltaEossUj,
      });
      if (activeSnap.valid) {
        foregroundSnap = activeSnap;
      }
    }

    this.lastUnifiedSnapshot = foregroundSnap;
    this.lastSlProfile = null;
    if (opts.fingerprint) {
      this.lastFullRangeFingerprint = opts.fingerprint;
    }

    this.updateLowestTempNotices();
    this.syncLossInspectorFromUnifiedSnapshot();
    this.renderLossMultiTempSummaryCard();
    this.renderFocUnifiedSnapshotCard();
    return foregroundSnap;
  }

  private async recomputeUnifiedSnapshotFromActiveTab(origin: 'loss' | 'dpt'): Promise<void> {
    if (origin === 'dpt') {
      await this.runDptAnalysis();
      return;
    }
    const tab = this.app.getActiveTab();
    const gate = this.getSharedAnalysisGate();
    const regime = this.getSharedOperatingRegime();
    const deskewRaw = (document.getElementById('thermLossDeskewInput') as HTMLInputElement)?.value || '0';
    const deskewNs = Number.isFinite(parseFloat(deskewRaw)) ? parseFloat(deskewRaw) : 0;
    const vbusRaw = (document.getElementById('dptVbusOverrideInput') as HTMLInputElement)?.value?.trim() || '';
    const vbusVal = parseFloat(vbusRaw);
    const vBusOverrideV =
      this.dptFieldManualOverride.vbus && vbusRaw && Number.isFinite(vbusVal) && vbusVal > 0 ? vbusVal : undefined;
    const refIds = this.getActiveMosIds('loss');
    const refCh = tab ? (tab.channels[refIds.vdsId] || tab.channels[refIds.vgsId] || Object.values(tab.channels)[0]) : undefined;
    const rng = tab && refCh ? getChannelGateRange(tab, refCh, gate) : {};
    const fp = tab
      ? this.computeFullRangeFingerprint(tab, {
          gate,
          regime,
          deskewNs,
          vBusOverrideV,
          tStart: rng.tStart,
          tEnd: rng.tEnd,
        })
      : undefined;
    const snap = await this.computeAndDistributeUnifiedSnapshot({
      gate,
      deskewNs,
      vBusOverrideV,
      tStartOverride: rng.tStart,
      tEndOverride: rng.tEnd,
      operatingRegime: regime,
      fingerprint: fp,
    });
    if (snap?.valid) {
      this.generateLossBreakdownTempLib(true);
    }
  }

  private syncLossInspectorFromUnifiedSnapshot(): void {
    this.syncLossBreakdownLibTopologyWithGlobal(false);
    const sideSnap = this.getActiveSideSnapshot('loss');
    if (sideSnap && sideSnap.loss.valid) {
      const sideChanged = this.lastWaveformLossResult !== sideSnap.loss;
      this.lastWaveformLossResult = sideSnap.loss;
      this.lastWaveformLossNotice = '';
      const eventMissing =
        this.selectedLossEventId === null ||
        !sideSnap.loss.events.some((e) => e.id === this.selectedLossEventId);
      if (sideChanged || eventMissing) {
        const pairs = buildLossPulsePairs(sideSnap.loss.events);
        this.selectedLossEventId = pairs[0]?.primaryEventId ?? null;
        this.lossEventPage = 0;
      }
      this.renderLossEventInspector();
    } else {
      this.lastWaveformLossResult = null;
      this.selectedLossEventId = null;
      this.lossEventPage = 0;
      if (this.lastUnifiedSnapshot?.valid) {
        const isLow =
          this.globalChannelMap.topology === 'low_side' ||
          (this.globalChannelMap.topology === 'half_bridge' && this.tabInspectSide.loss === 'low');
        this.lastWaveformLossNotice = `当前所选${isLow ? '下管 LS' : '上管 HS'}尚未映射完整通道或未识别出有效周期，请检查顶部「全局通道映射」。`;
      } else {
        this.lastWaveformLossNotice = '';
      }
      this.renderLossEventInspector();
    }
  }

  private renderFocUnifiedSnapshotCard(): void {
    const card = document.getElementById('focUnifiedSnapshotCard');
    const basisEl = document.getElementById('focUnifiedBasisText');
    const tbody = document.getElementById('focUnifiedTableBody');
    if (!card || !tbody) return;
    const snap = this.lastUnifiedSnapshot;
    if (!snap || !snap.valid) {
      if (basisEl) basisEl.textContent = '待计算';
      tbody.innerHTML =
        '<tr><td colspan="8" class="px-2 py-3 text-center text-fg-muted font-sans">尚未运行单桥臂功耗分析；请选择工况后点击「开始计算」。</td></tr>';
      return;
    }
    card.classList.remove('hidden');
    if (basisEl) {
      const modeZh = snap.windowMode === 'threshold' ? '阈值对照' : '功率尾部收敛';
      const zeroZh = snap.autoZeroIds ? ' · Ids校零' : '';
      basisEl.textContent = `${snap.averagingBasisLabel} · 相位 ${snap.selectedPhase} · 判窗:${modeZh}${zeroZh}`;
    }

    const fmtW = (w: number) => (Number.isFinite(w) ? w.toFixed(3) : '--');
    const formatTrack = (sideSnap: UnifiedMosSideSnapshot): string => {
      const tr = sideSnap.tracking;
      const parts: string[] = [];
      if (sideSnap.loss.isPassiveBodyDiode) {
        parts.push('门极常闭 · 体二极管续流');
      }
      parts.push(`${sideSnap.loss.events.length}事件`);
      if (tr.dutyMin !== null && tr.dutyMax !== null && !sideSnap.loss.isPassiveBodyDiode) {
        if (tr.hasVariableDuty) {
          parts.push(`D ${(tr.dutyMin * 100).toFixed(0)}~${(tr.dutyMax * 100).toFixed(0)}%`);
        } else if (tr.dutyMean !== null) {
          parts.push(`D ${(tr.dutyMean * 100).toFixed(1)}%`);
        }
      }
      if (tr.clamp0Count + tr.clamp100Count > 0) {
        parts.push(`箝位0%/100%:${tr.clamp0Count}/${tr.clamp100Count}`);
      }
      if (tr.hasCurrentReversal) {
        parts.push(`反向/ZVS:${tr.reverseOrZvsEventCount}`);
      }
      return parts.join(' · ');
    };

    const rowsHtml: string[] = [];
    const appendSide = (sideSnap: UnifiedMosSideSnapshot, badgeClass: string) => {
      const l = sideSnap.loss;
      const condCell =
        l.pFreewheelW > 1e-4
          ? `${fmtW(l.pCondW + l.pFreewheelW)} <span class="text-[9px] text-amber-300/90">(续流)</span>`
          : fmtW(l.pCondW);
      rowsHtml.push(
        `<tr>
          <td class="px-1.5 py-1 font-semibold ${badgeClass}">${escapeHtml(sideSnap.label)}</td>
          <td class="px-1.5 py-1">${condCell}</td>
          <td class="px-1.5 py-1 text-emerald-300">${fmtW(l.pTurnOnW)}</td>
          <td class="px-1.5 py-1 text-rose-300">${fmtW(l.pTurnOffW)}</td>
          <td class="px-1.5 py-1 text-amber-300">${fmtW(l.pUnclassifiedW)}</td>
          <td class="px-1.5 py-1 font-semibold text-fg">${fmtW(l.pTotalW)}</td>
          <td class="px-1.5 py-1 text-fg-secondary">${escapeHtml(formatTrack(sideSnap))}</td>
        </tr>`
      );
    };

    if (snap.highSide) appendSide(snap.highSide, 'text-cyan-300');
    if (snap.lowSide) appendSide(snap.lowSide, 'text-amber-300');
    if (snap.highSide && snap.lowSide) {
      const c = snap.combined;
      rowsHtml.push(
        `<tr class="bg-panel/70">
          <td class="px-1.5 py-1 font-semibold text-fg">桥臂合计 (HS+LS)</td>
          <td class="px-1.5 py-1 font-semibold">${fmtW(c.pCondW)}</td>
          <td class="px-1.5 py-1 text-emerald-300 font-semibold">${fmtW(c.pTurnOnW)}</td>
          <td class="px-1.5 py-1 text-rose-300 font-semibold">${fmtW(c.pTurnOffW)}</td>
          <td class="px-1.5 py-1 text-amber-300 font-semibold">${fmtW(c.pUnclassifiedW)}</td>
          <td class="px-1.5 py-1 font-semibold text-cyan-200">${fmtW(c.pTotalW)}</td>
          <td class="px-1.5 py-1 text-fg-muted">最大守恒残差 ${formatEnergyEng(c.conservationMaxAbsResidualJ)}</td>
        </tr>`
      );
    }
    tbody.innerHTML = rowsHtml.join('');
  }

  private populateDptEventPickers(): void {
    const wrap = document.getElementById('dptEventPickerWrap');
    const offSel = document.getElementById('dptOffEventSelect') as HTMLSelectElement | null;
    const onSel = document.getElementById('dptOnEventSelect') as HTMLSelectElement | null;
    if (!wrap || !offSel || !onSel) return;

    const sideSnap = this.getActiveSideSnapshot('dpt');
    if (!sideSnap || sideSnap.loss.events.length === 0) {
      wrap.classList.add('hidden');
      offSel.innerHTML = '';
      onSel.innerHTML = '';
      return;
    }

    const offEvents = sideSnap.loss.events.filter((e) => e.type === 'turn_off');
    const onEvents = sideSnap.loss.events.filter((e) => e.type === 'turn_on');
    wrap.classList.remove('hidden');

    const formatOpt = (ev: (typeof offEvents)[number]) => {
      const q = formatQualityBadgeZh(ev.quality).label;
      return `#${ev.id + 1} · ${formatEng(ev.tStart, 's', 3)} · ${(ev.energySignedJ * 1e6).toFixed(2)}µJ · ${q}`;
    };

    offSel.innerHTML =
      offEvents.length > 0
        ? offEvents.map((e) => `<option value="${e.id}">${escapeHtml(formatOpt(e))}</option>`).join('')
        : '<option value="">无可用关断事件</option>';
    onSel.innerHTML =
      onEvents.length > 0
        ? onEvents.map((e) => `<option value="${e.id}">${escapeHtml(formatOpt(e))}</option>`).join('')
        : '<option value="">无可用开通事件</option>';

    if (this.dptSelectedOffEventId === null || !offEvents.some((e) => e.id === this.dptSelectedOffEventId)) {
      this.dptSelectedOffEventId = sideSnap.defaultOffEventId;
    }
    if (this.dptSelectedOnEventId === null || !onEvents.some((e) => e.id === this.dptSelectedOnEventId)) {
      this.dptSelectedOnEventId = sideSnap.defaultOnEventId;
    }
    if (this.dptSelectedOffEventId !== null) offSel.value = String(this.dptSelectedOffEventId);
    if (this.dptSelectedOnEventId !== null) onSel.value = String(this.dptSelectedOnEventId);
  }

  private getDisplayedDptEnergies(res: DptAnalysisResult): {
    eOffUj: number;
    eOnUj: number;
    eSwUj: number;
    basisTag: string;
    basisAvailable: boolean;
  } {
    if (this.dptEnergyBasis === 'thermal_deoss') {
      const hasThermal = res.eOffThermalUj !== null || res.eOnThermalUj !== null;
      const eOffUj = res.eOffThermalUj ?? res.eOffUj;
      const eOnUj = res.eOnThermalUj ?? res.eOnUj;
      return {
        eOffUj,
        eOnUj,
        eSwUj: eOffUj + eOnUj,
        basisTag: hasThermal ? 'ΔEoss热修正' : '端口基准(未配置Coss)',
        basisAvailable: hasThermal,
      };
    }
    if (this.dptEnergyBasis === 'model_ploss') {
      const hasModel = res.eOffModelPlossUj !== null || res.eOnModelPlossUj !== null;
      const eOffUj = res.eOffModelPlossUj ?? res.eOffUj;
      const eOnUj = res.eOnModelPlossUj ?? res.eOnUj;
      return {
        eOffUj,
        eOnUj,
        eSwUj: eOffUj + eOnUj,
        basisTag: hasModel ? 'P_loss同窗直积' : '端口基准(未映射P通道)',
        basisAvailable: hasModel,
      };
    }
    return {
      eOffUj: res.eOffUj,
      eOnUj: res.eOnUj,
      eSwUj: res.eSwTotalUj,
      basisTag: '端口基准',
      basisAvailable: true,
    };
  }

  private getCurrentDptWindowConfirmKey(): string | null {
    const res = this.lastDptResult;
    if (!res) return null;
    const side = this.getActiveSideSnapshot('dpt')?.side ?? 'single';
    const offId = this.dptSelectedOffEventId ?? (res.offWindow ? Math.round(res.offWindow.startTime * 1e9) : -1);
    const onId = this.dptSelectedOnEventId ?? (res.onWindow ? Math.round(res.onWindow.startTime * 1e9) : -1);
    return `${side}:${offId}:${onId}`;
  }

  private jumpDptToNextNormalPulse(): void {
    const sideSnap = this.getActiveSideSnapshot('dpt');
    if (!sideSnap) return;
    const offOk = sideSnap.loss.events.filter(
      (e) => e.type === 'turn_off' && (e.quality === 'ok' || e.quality === 'soft_zvs')
    );
    const onOk = sideSnap.loss.events.filter(
      (e) => e.type === 'turn_on' && (e.quality === 'ok' || e.quality === 'soft_zvs')
    );
    let switched = false;
    if (offOk.length > 0) {
      const idx = offOk.findIndex((e) => e.id === this.dptSelectedOffEventId);
      const next = offOk[(idx + 1) % offOk.length];
      if (next && next.id !== this.dptSelectedOffEventId) {
        this.dptSelectedOffEventId = next.id;
        const offSel = document.getElementById('dptOffEventSelect') as HTMLSelectElement | null;
        if (offSel) offSel.value = String(next.id);
        switched = true;
      }
    }
    if (onOk.length > 0) {
      const idx = onOk.findIndex((e) => e.id === this.dptSelectedOnEventId);
      const next = onOk[(idx + 1) % onOk.length];
      if (next && next.id !== this.dptSelectedOnEventId) {
        this.dptSelectedOnEventId = next.id;
        const onSel = document.getElementById('dptOnEventSelect') as HTMLSelectElement | null;
        if (onSel) onSel.value = String(next.id);
        switched = true;
      }
    }
    this.dptWindowNudgeNs = { offStartNs: 0, offEndNs: 0, onStartNs: 0, onEndNs: 0 };
    if (switched) {
      this.rebuildDptViewFromUnifiedSnapshot();
      this.app.showToast('已切换至下一组正常判窗脉冲。', 'info');
    } else {
      this.app.showToast('当前捕获中没有其他正常判窗脉冲，可直接微调起止窗口或人工确认。', 'warn');
    }
  }

  private stepDptPairedPulse(delta: -1 | 1): void {
    const sideSnap = this.getActiveSideSnapshot('dpt');
    if (!sideSnap || sideSnap.loss.events.length === 0) return;
    const pairs = buildLossPulsePairs(sideSnap.loss.events);
    if (pairs.length === 0) return;

    let curIdx = pairs.findIndex(
      (p) =>
        (this.dptSelectedOnEventId !== null && p.onEvent?.id === this.dptSelectedOnEventId) ||
        (this.dptSelectedOffEventId !== null && p.offEvent?.id === this.dptSelectedOffEventId)
    );
    if (curIdx < 0) curIdx = 0;
    const nextIdx = (curIdx + delta + pairs.length) % pairs.length;
    const target = pairs[nextIdx];
    if (!target) return;

    if (target.onEvent) {
      this.dptSelectedOnEventId = target.onEvent.id;
      const onSel = document.getElementById('dptOnEventSelect') as HTMLSelectElement | null;
      if (onSel) onSel.value = String(target.onEvent.id);
    }
    if (target.offEvent) {
      this.dptSelectedOffEventId = target.offEvent.id;
      const offSel = document.getElementById('dptOffEventSelect') as HTMLSelectElement | null;
      if (offSel) offSel.value = String(target.offEvent.id);
    }
    this.dptWindowNudgeNs = { offStartNs: 0, offEndNs: 0, onStartNs: 0, onEndNs: 0 };
    this.rebuildDptViewFromUnifiedSnapshot();
  }

  private applyDptWindowNudges(res: DptAnalysisResult): DptAnalysisResult {
    const { offStartNs, offEndNs, onStartNs, onEndNs } = this.dptWindowNudgeNs;
    if (offStartNs === 0 && offEndNs === 0 && onStartNs === 0 && onEndNs === 0) return res;
    if (res.time.length < 4) return res;

    const integrateRange = (t0: number, t1: number) => {
      let eNet = 0;
      let ePos = 0;
      let eNeg = 0;
      const t = res.time;
      const v = res.vds;
      const c = res.ids;
      for (let i = 1; i < t.length; i++) {
        const ta = t[i - 1];
        const tb = t[i];
        if (tb <= t0 || ta >= t1) continue;
        const a = Math.max(ta, t0);
        const b = Math.min(tb, t1);
        const dtSeg = b - a;
        if (!(dtSeg > 0)) continue;
        const fullDt = tb - ta;
        const fa = fullDt > 0 ? (a - ta) / fullDt : 0;
        const fb = fullDt > 0 ? (b - ta) / fullDt : 1;
        const pa = (v[i - 1] + (v[i] - v[i - 1]) * fa) * (c[i - 1] + (c[i] - c[i - 1]) * fa);
        const pb = (v[i - 1] + (v[i] - v[i - 1]) * fb) * (c[i - 1] + (c[i] - c[i - 1]) * fb);
        const dE = 0.5 * (pa + pb) * dtSeg;
        eNet += dE;
        if (dE >= 0) ePos += dE;
        else eNeg += -dE;
      }
      return { eNetUj: eNet * 1e6, ePosUj: ePos * 1e6, eNegUj: eNeg * 1e6 };
    };

    const next: DptAnalysisResult = { ...res };
    if (res.offWindow && (offStartNs !== 0 || offEndNs !== 0)) {
      const s = Math.max(res.time[0], res.offWindow.startTime + offStartNs * 1e-9);
      const e = Math.min(res.time[res.time.length - 1], res.offWindow.endTime + offEndNs * 1e-9);
      if (e > s + 1e-10) {
        const integ = integrateRange(s, e);
        next.offWindow = { ...res.offWindow, startTime: s, endTime: e };
        next.eOffUj = integ.eNetUj;
        next.eOffPositiveUj = integ.ePosUj;
        next.eOffNegativeUj = integ.eNegUj;
      }
    }
    if (res.onWindow && (onStartNs !== 0 || onEndNs !== 0)) {
      const s = Math.max(res.time[0], res.onWindow.startTime + onStartNs * 1e-9);
      const e = Math.min(res.time[res.time.length - 1], res.onWindow.endTime + onEndNs * 1e-9);
      if (e > s + 1e-10) {
        const integ = integrateRange(s, e);
        next.onWindow = { ...res.onWindow, startTime: s, endTime: e };
        next.eOnUj = integ.eNetUj;
        next.eOnPositiveUj = integ.ePosUj;
        next.eOnNegativeUj = integ.eNegUj;
      }
    }
    next.eSwTotalUj = next.eOffUj + next.eOnUj;
    return next;
  }

  private renderDptKpisAndStatus(res: DptAnalysisResult): void {
    const setText = (id: string, txt: string) => {
      const el = document.getElementById(id);
      if (el) el.innerText = txt;
    };
    const disp = this.getDisplayedDptEnergies(res);
    void disp;
    setText(
      'dptKpiVdsPeak',
      res.hasTurnOff
        ? `${res.vdsPeakV.toFixed(1)} V (+${res.overshootV.toFixed(1)}V / ${res.overshootPct.toFixed(1)}%)`
        : `${res.vdsPeakV.toFixed(1)} V`
    );
    setText(
      'dptKpiDvDiOff',
      res.hasTurnOff ? `${(res.dvDtOffVPerUs / 1000).toFixed(2)} V/ns · ${res.diDtOffAPerUs.toFixed(0)} A/µs` : '--'
    );
    setText(
      'dptKpiDvDiOn',
      res.hasTurnOn ? `${(res.dvDtOnVPerUs / 1000).toFixed(2)} V/ns · ${res.diDtOnAPerUs.toFixed(0)} A/µs` : '--'
    );

    const millerParts: string[] = [];
    if (res.vMillerOnV !== null && res.tMillerOnNs !== null) {
      millerParts.push(`开 ${res.vMillerOnV.toFixed(2)}V (${res.tMillerOnNs.toFixed(0)}ns)`);
    }
    if (res.vMillerOffV !== null && res.tMillerOffNs !== null) {
      millerParts.push(`关 ${res.vMillerOffV.toFixed(2)}V (${res.tMillerOffNs.toFixed(0)}ns)`);
    }
    setText('dptKpiMiller', millerParts.length > 0 ? millerParts.join(' · ') : '--');

    setText(
      'dptKpiQrr',
      res.hasTurnOn || (res.isPassiveBodyDiode && (res.iRrPeakA > 0 || res.qRrNc > 0 || res.eRecUj > 0))
        ? `${res.iRrPeakA.toFixed(1)} A / ${res.qRrNc.toFixed(1)} nC`
        : '--'
    );
    const offR = res.fRingOffMHz !== null ? `${res.fRingOffMHz.toFixed(1)} MHz` : '--';
    const onR = res.fRingOnMHz !== null ? `${res.fRingOnMHz.toFixed(1)} MHz` : '--';
    setText('dptKpiRing', `Off: ${offR} · On: ${onR}`);

    const confirmKey = this.getCurrentDptWindowConfirmKey();
    const isConfirmed = confirmKey !== null && this.confirmedDptWindowKeys.has(confirmKey);
    const offQual = res.offWindow?.quality ?? 'ok';
    const onQual = res.onWindow?.quality ?? 'ok';
    const offNeedsConfirm = !isConfirmed && offQual !== 'ok' && offQual !== 'soft_zvs';
    const onNeedsConfirm = !isConfirmed && onQual !== 'ok' && onQual !== 'soft_zvs';
    const hasNudge =
      this.dptWindowNudgeNs.offStartNs !== 0 ||
      this.dptWindowNudgeNs.offEndNs !== 0 ||
      this.dptWindowNudgeNs.onStartNs !== 0 ||
      this.dptWindowNudgeNs.onEndNs !== 0;

    const statusBar = document.getElementById('dptBasisStatusBar');
    if (statusBar) {
      statusBar.classList.remove('hidden');
      const snap = this.lastDptSnapshot;
      const modeZh = '功率主脉冲+尾部收敛';
      const avgBasisZh =
        this.lastDptScopeLabel ||
        (snap?.valid && snap.averagingBasis !== 'double_pulse_window'
          ? snap.averagingBasisLabel
          : res.avgPeriodSource === 'fsw_override'
            ? `双脉冲频率折算 @ ${(res.avgFreqHz / 1e3).toFixed(1)} kHz`
            : `双脉冲窗口实测 T=${this.formatDptPeriodShort(res.windowDurationSec)}`);
      setText('dptBasisStatusPrimary', `口径：${avgBasisZh} · 判窗：${modeZh} · 能量：${disp.basisTag}`);
      const detailParts: string[] = [];
      if (res.offWindow) {
        const offLbl = isConfirmed ? '已人工确认' : formatQualityBadgeZh(offQual).label;
        detailParts.push(`Off[${formatEng(res.offWindow.startTime, 's', 3)}~${formatEng(res.offWindow.endTime, 's', 3)}, ${offLbl}]`);
      }
      if (res.onWindow) {
        const onLbl = isConfirmed ? '已人工确认' : formatQualityBadgeZh(onQual).label;
        detailParts.push(`On[${formatEng(res.onWindow.startTime, 's', 3)}~${formatEng(res.onWindow.endTime, 's', 3)}, ${onLbl}]`);
      }
      if (Math.abs(res.appliedIdsZeroOffsetA) > 1e-3) {
        detailParts.push(`Ids校零=${res.appliedIdsZeroOffsetA >= 0 ? '+' : ''}${res.appliedIdsZeroOffsetA.toFixed(3)}A`);
      }
      if (res.deltaEossOffUj !== null || res.deltaEossOnUj !== null) {
        detailParts.push(`ΔEoss(关/开)=${(res.deltaEossOffUj ?? 0).toFixed(2)}/${(res.deltaEossOnUj ?? 0).toFixed(2)}µJ`);
      }
      setText('dptBasisStatusDetail', detailParts.join(' · '));
    }

    const actionBar = document.getElementById('dptUncertainActionBar');
    if (actionBar) {
      const showAction = offNeedsConfirm || onNeedsConfirm || hasNudge;
      actionBar.classList.toggle('hidden', !showAction);
      if (showAction) {
        const targetSel = document.getElementById('dptNudgeTargetSelect') as HTMLSelectElement | null;
        if (targetSel && !hasNudge) {
          if (offNeedsConfirm && !onNeedsConfirm) targetSel.value = 'off';
          else if (onNeedsConfirm && !offNeedsConfirm) targetSel.value = 'on';
        }
        const pendingNames: string[] = [];
        if (offNeedsConfirm) pendingNames.push(`关断窗(${formatQualityBadgeZh(offQual).label})`);
        if (onNeedsConfirm) pendingNames.push(`开通窗(${formatQualityBadgeZh(onQual).label})`);
        setText(
          'dptUncertainActionText',
          pendingNames.length > 0
            ? `⚠ ${pendingNames.join(' / ')}：可微调起止边界、切换正常脉冲或确认当前判窗`
            : '✓ 当前已应用手动窗口微调（可点击重置恢复自动判窗）'
        );
        const nudgeParts: string[] = [];
        if (this.dptWindowNudgeNs.offStartNs !== 0 || this.dptWindowNudgeNs.offEndNs !== 0) {
          nudgeParts.push(`Off(${this.dptWindowNudgeNs.offStartNs >= 0 ? '+' : ''}${this.dptWindowNudgeNs.offStartNs}/${this.dptWindowNudgeNs.offEndNs >= 0 ? '+' : ''}${this.dptWindowNudgeNs.offEndNs}ns)`);
        }
        if (this.dptWindowNudgeNs.onStartNs !== 0 || this.dptWindowNudgeNs.onEndNs !== 0) {
          nudgeParts.push(`On(${this.dptWindowNudgeNs.onStartNs >= 0 ? '+' : ''}${this.dptWindowNudgeNs.onStartNs}/${this.dptWindowNudgeNs.onEndNs >= 0 ? '+' : ''}${this.dptWindowNudgeNs.onEndNs}ns)`);
        }
        setText('dptNudgeOffsetText', nudgeParts.length > 0 ? `偏移: ${nudgeParts.join(' · ')}` : '');
      }
    }
  }

  private rebuildDptViewFromUnifiedSnapshot(): void {
    const tab = this.app.getActiveTab();
    const snap = this.lastDptSnapshot;
    const sideSnap = this.getActiveSideSnapshot('dpt');
    if (!tab || !snap || !snap.valid || !sideSnap) {
      this.resetDptDisplay();
      return;
    }

    this.updateDptPulseDutyDisplay();
    const periodOv = this.readDptPeriodOverrides();
    const rawRes = buildDptResultFromSnapshot(snap, sideSnap.side, Object.values(tab.channels), {
      offEventId: this.dptSelectedOffEventId,
      onEventId: this.dptSelectedOnEventId,
      evalDeltaEossUj: this.lastSharedCossEval?.evalDeltaEossUj,
      ...periodOv,
    });
    if (!rawRes) {
      this.resetDptDisplay();
      return;
    }
    const res = this.applyDptWindowNudges(rawRes);
    this.lastDptResult = res;
    this.renderDptKpisAndStatus(res);
    const warnBox = document.getElementById('dptWarningsBox');
    if (warnBox) {
      if (res.warnings.length > 0) {
        warnBox.classList.remove('hidden');
        warnBox.innerHTML = res.warnings.map((w) => `<div>▲ ${escapeHtml(w)}</div>`).join('');
      } else {
        warnBox.classList.add('hidden');
        warnBox.innerHTML = '';
      }
    }
    const applyBtn = document.getElementById('dptApplyToFocBtn') as HTMLButtonElement | null;
    if (applyBtn) applyBtn.disabled = !res.valid || (res.eSwTotalUj <= 0 && res.pTotalAvgW <= 0);
    this.refreshDptAveragedPowerDisplays();
  }

  private syncLossBreakdownLibTopologyWithGlobal(forceSync: boolean = false): void {
    if (forceSync) {
      this.userOverrodeLossLibTopo = false;
    }
    if (!forceSync && this.userOverrodeLossLibTopo) return;
    const topoSel = document.getElementById('thermLossBreakdownLibTopoSelect') as HTMLSelectElement | null;
    const subcktInp = document.getElementById('thermLossBreakdownLibSubcktInput') as HTMLInputElement | null;
    if (!topoSel) return;
    const desired: MosBreakdownLibTopology =
      this.globalChannelMap.topology === 'half_bridge' ? 'half_bridge' : 'single_mos';
    topoSel.value = desired;
    if (subcktInp) {
      const cur = subcktInp.value.trim();
      if (!cur || cur === 'MOS_LOSS_BREAKDOWN' || cur === 'MOS_LOSS_BREAKDOWN_HB' || cur === 'HB_LOSS_BREAKDOWN') {
        subcktInp.value = desired === 'half_bridge' ? 'MOS_LOSS_BREAKDOWN_HB' : 'MOS_LOSS_BREAKDOWN';
      }
    }
  }

  private resetLossBreakdownLibPreview(): void {
    this.lastLossBreakdownLibText = '';
    const textareaEl = document.getElementById('thermLossBreakdownLibTextarea') as HTMLTextAreaElement | null;
    const copyBtn = document.getElementById('thermLossBreakdownLibCopyBtn') as HTMLButtonElement | null;
    const dlBtn = document.getElementById('thermLossBreakdownLibDownloadBtn') as HTMLButtonElement | null;
    const badgeEl = document.getElementById('thermLossBreakdownLibValidBadge');
    const summaryEl = document.getElementById('thermLossBreakdownLibSummary');
    if (textareaEl) textareaEl.value = '';
    if (copyBtn) copyBtn.disabled = true;
    if (dlBtn) dlBtn.disabled = true;
    if (badgeEl) {
      badgeEl.textContent = '待生成';
      badgeEl.className = 'text-[10px] font-mono text-fg-muted';
    }
    if (summaryEl) {
      summaryEl.textContent = '点击「同步 / 计算多温损耗与 .lib」后自动按当前拓扑（单管 / 双管半桥）导出分项模型。';
    }
  }

  private generateLossBreakdownTempLib(silent: boolean = false): void {
    this.syncLossBreakdownLibTopologyWithGlobal(false);
    const topoSel = document.getElementById('thermLossBreakdownLibTopoSelect') as HTMLSelectElement | null;
    const subcktInp = document.getElementById('thermLossBreakdownLibSubcktInput') as HTMLInputElement | null;
    const badgeEl = document.getElementById('thermLossBreakdownLibValidBadge');
    const summaryEl = document.getElementById('thermLossBreakdownLibSummary');
    const textareaEl = document.getElementById('thermLossBreakdownLibTextarea') as HTMLTextAreaElement | null;
    const copyBtn = document.getElementById('thermLossBreakdownLibCopyBtn') as HTMLButtonElement | null;
    const dlBtn = document.getElementById('thermLossBreakdownLibDownloadBtn') as HTMLButtonElement | null;
    if (!textareaEl) return;

    const topology: MosBreakdownLibTopology =
      topoSel?.value === 'half_bridge' ? 'half_bridge' : 'single_mos';
    const subcktName =
      subcktInp?.value?.trim() || (topology === 'half_bridge' ? 'MOS_LOSS_BREAKDOWN_HB' : 'MOS_LOSS_BREAKDOWN');

    const tAmbRaw = parseFloat((document.getElementById('thermLossTambInput') as HTMLInputElement | null)?.value || '25');
    const baseTjC = Number.isFinite(tAmbRaw) ? tAmbRaw : 25;
    const alphaPctRaw = parseFloat((document.getElementById('thermLossAlphaInput') as HTMLInputElement | null)?.value || '0.45');
    const rdsAlphaPerC = Number.isFinite(alphaPctRaw) && alphaPctRaw > 0 ? alphaPctRaw / 100 : 0.0045;

    const snap = this.lastUnifiedSnapshot;
    const multiSteps = this.lastMultiTempResult?.steps ?? [];
    const highLoss = snap?.highSide?.loss ?? null;
    const lowLoss = snap?.lowSide?.loss ?? null;

    const buildSamplesFromSide = (
      sideLoss: MosWaveformLossResult | null,
      isLow: boolean
    ): MosBreakdownTempSample[] => {
      // Primary path: exact multi-temperature real-waveform breakdown from shared unified snapshot
      if (multiSteps.length >= 1) {
        const out: MosBreakdownTempSample[] = [];
        for (const row of multiSteps) {
          const targetSnap = isLow ? row.snapshot.lowSide : row.snapshot.highSide;
          if (!targetSnap) continue;
          const tjC = row.tjC ?? baseTjC;
          out.push(
            isLow
              ? {
                  tjC,
                  pCondW: row.pLowCondW,
                  pTurnOnW: row.pLowTurnOnW,
                  pTurnOffW: row.pLowTurnOffW,
                  pFreewheelW: row.pLowFreewheelW,
                  pUnclassifiedW: row.pLowUnclassifiedW,
                  isPassiveBodyDiode: Boolean(targetSnap.loss.isPassiveBodyDiode),
                }
              : {
                  tjC,
                  pCondW: row.pHighCondW,
                  pTurnOnW: row.pHighTurnOnW,
                  pTurnOffW: row.pHighTurnOffW,
                  pFreewheelW: row.pHighFreewheelW,
                  pUnclassifiedW: row.pHighUnclassifiedW,
                  isPassiveBodyDiode: Boolean(targetSnap.loss.isPassiveBodyDiode),
                }
          );
        }
        if (out.length > 0) return out;
      }
      if (sideLoss && sideLoss.valid) {
        return [
          {
            tjC: baseTjC,
            pCondW: sideLoss.pCondW,
            pTurnOnW: sideLoss.pTurnOnW,
            pTurnOffW: sideLoss.pTurnOffW,
            pFreewheelW: sideLoss.pFreewheelW,
            pUnclassifiedW: sideLoss.pUnclassifiedW,
            isPassiveBodyDiode: Boolean(sideLoss.isPassiveBodyDiode),
          },
        ];
      }
      return [];
    };

    const singleTargetIsLow =
      topology === 'single_mos' &&
      (this.globalChannelMap.topology === 'low_side' ||
        (this.globalChannelMap.topology === 'half_bridge' && this.tabInspectSide.loss === 'low') ||
        (!highLoss && Boolean(lowLoss)));
    const singleLoss = singleTargetIsLow
      ? (lowLoss ?? (this.lastWaveformLossResult?.valid ? this.lastWaveformLossResult : null))
      : (highLoss ?? (this.lastWaveformLossResult?.valid ? this.lastWaveformLossResult : null));
    const highSamples =
      topology === 'half_bridge'
        ? buildSamplesFromSide(
            highLoss ?? lowLoss ?? (this.lastWaveformLossResult?.valid ? this.lastWaveformLossResult : null),
            !highLoss && Boolean(lowLoss)
          )
        : buildSamplesFromSide(singleLoss, singleTargetIsLow);
    const lowSamples = topology === 'half_bridge' ? buildSamplesFromSide(lowLoss, true) : undefined;
    if (highSamples.length === 0) {
      if (!silent) {
        this.app.showToast('请先在单桥臂或本页运行实测功耗分析，再生成分项 .lib。', 'warn');
      }
      return;
    }

    const activeSideLabel =
      topology === 'half_bridge'
        ? 'HS + LS Half-Bridge'
        : singleTargetIsLow
          ? 'Low-Side MOS'
          : 'High-Side MOS';
    const exported = generateMosBreakdownTempLib({
      topology,
      subcktName,
      deviceLabel: this.app.getActiveTab()?.fileName || 'MOS_THERMAL_WORKBENCH',
      sideLabel: activeSideLabel,
      highOrSingleSamples: highSamples,
      lowSamples: lowSamples && lowSamples.length > 0 ? lowSamples : undefined,
      rdsAlphaPerC,
      regimeNote: snap?.valid ? snap.averagingBasisLabel : 'Single-MOS Waveform Loss Breakdown',
    });

    this.lastLossBreakdownLibText = exported.netlist;
    this.lastLossBreakdownLibFileName = exported.fileName;
    textareaEl.value = exported.netlist;
    if (copyBtn) copyBtn.disabled = false;
    if (dlBtn) dlBtn.disabled = false;
    if (badgeEl) {
      badgeEl.textContent = exported.validation.valid ? 'VALID (.lib)' : `INVALID (${exported.validation.errors.length})`;
      badgeEl.className = exported.validation.valid
        ? 'text-[10px] font-mono text-emerald-300'
        : 'text-[10px] font-mono text-rose-300';
    }
    if (summaryEl) {
      summaryEl.textContent = exported.summary;
    }
    if (!silent) {
      this.app.showToast(`已生成 ${exported.fileName} (${exported.validation.valid ? '静态语法校验通过' : '存在语法警告'})。`, exported.validation.valid ? 'info' : 'warn');
    }
  }

  private ensureMultiSourcePanelMounted(): Promise<void> {
    if (this.multiSourceMounted) return Promise.resolve();
    if (!this.multiSourceMountPromise) {
      const container = document.getElementById('thermalPanelMultiSource');
      if (!container) return Promise.resolve();
      container.innerHTML =
        '<div class="flex items-center justify-center py-12 text-xs text-fg-muted font-mono">正在加载多热源电热耦合仿真模块...</div>';
      this.multiSourceMountPromise = Promise.all([
        import('react'),
        import('react-dom/client'),
        import('../components/thermalSimulation/MultiHeatSourcePanel'),
      ])
        .then(([ReactMod, ReactDomClient, { MultiHeatSourcePanel }]) => {
          const React = ReactMod.default;
          const root = ReactDomClient.createRoot(container);
          root.render(
            React.createElement(MultiHeatSourcePanel, {
              getActiveScopeTab: () => this.app.getActiveTab(),
              getDynoHandoffState: () => this.getDynoHandoffState(),
              onClearDynoHandoff: () => this.clearDynoHandoff(true),
              onPushTabToScope: (tab: TabState) => {
                this.app.addTab(tab);
                this.closeModal();
              },
              onNotify: (msg: string, level: 'info' | 'warn' | 'error' = 'info') => {
                this.app.showToast(msg, level);
              },
            }),
          );
          this.multiSourceMounted = true;
        })
        .catch((err) => {
          this.multiSourceMountPromise = null;
          container.innerHTML =
            '<div class="p-4 text-xs text-rose-400 font-mono">多热源仿真面板加载失败，请重试。</div>';
          throw err;
        });
    }
    return this.multiSourceMountPromise;
  }

  private runDirectPowerTempExtraction(): void {
    const tab = this.app.getActiveTab();
    if (!tab) {
      this.app.showToast('请先在示波器中导入含功率波形的文件。', 'warn');
      return;
    }

    const allChannels = Object.values(tab.channels);
    const mappedPowerCh = this.globalChannelMap.power ? tab.channels[this.globalChannelMap.power] : undefined;

    const stripTempSuffix = (raw: string): string =>
      raw
        .replace(/@\s*-?\d+(?:\.\d+)?\s*(?:°?c|degc)?/gi, '')
        .replace(/\[\s*(?:temp|tj|t|tcase)\s*=\s*-?\d+(?:\.\d+)?[^\]]*\]/gi, '')
        .replace(/\(?\s*(?:temp|tj)\s*=\s*-?\d+(?:\.\d+)?\s*(?:°?c)?\)?/gi, '')
        .replace(/#(?:step|run)\s*\d+/gi, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();

    let candidates: WaveformChannel[] = [];
    if (mappedPowerCh) {
      const targetBase = stripTempSuffix(mappedPowerCh.name);
      candidates = allChannels.filter(
        (ch) => ch.id === mappedPowerCh.id || stripTempSuffix(ch.name) === targetBase,
      );
    }

    if (candidates.length === 0) {
      const powerOnly = allChannels.filter(
        (ch) =>
          isChannelUnitCompatible(ch, 'power') ||
          /^(?:w|mw|kw|uw)$/i.test((ch.unit || '').trim()) ||
          /(?:^p\(|power|ploss|p_mos|p_sw|p_tot|pw_)/i.test(ch.name),
      );
      const groups = new Map<string, WaveformChannel[]>();
      for (const ch of powerOnly) {
        const key = stripTempSuffix(ch.name) || ch.id;
        const arr = groups.get(key) ?? [];
        arr.push(ch);
        groups.set(key, arr);
      }
      let bestGroup: WaveformChannel[] = [];
      let bestScore = -1;
      for (const grp of groups.values()) {
        const tempCount = new Set(
          grp
            .map((c) => extractChannelTempC(c).tjC)
            .filter((v): v is number => v !== null && Number.isFinite(v)),
        ).size;
        const score = tempCount * 100 + grp.length;
        if (score > bestScore) {
          bestScore = score;
          bestGroup = grp;
        }
      }
      candidates = bestGroup.length > 0 ? bestGroup : powerOnly;
    }

    if (candidates.length === 0) {
      this.app.showToast(
        '当前标签页未找到功率通道（单位 W/mW/kW 或顶部全局映射 P 通道）。请先在顶部映射 P 通道或导入功率波形。',
        'warn',
      );
      return;
    }

    const refTempRaw = parseFloat(
      (document.getElementById('thermDirectPowerRefTempInput') as HTMLInputElement | null)?.value || '25',
    );
    const fallbackTempC = Number.isFinite(refTempRaw) ? refTempRaw : 25;
    const alphaPctRaw = parseFloat(
      (document.getElementById('thermDirectPowerAlphaInput') as HTMLInputElement | null)?.value || '0.45',
    );
    const singlePointAlphaPerC = Number.isFinite(alphaPctRaw) ? alphaPctRaw / 100 : 0.0045;
    const gate = this.getSharedAnalysisGate();
    const firstRange = getChannelGateRange(tab, candidates[0], gate);

    const traces = candidates.map((ch, idx) => {
      const unitScale = parseSiUnitScale(ch.unit || 'W', 'W');
      const n = Math.min(ch.t.length, ch.v.length);
      const meanAc = ch.coupling === 'AC' ? computeChannelMean(ch) : 0;
      const powerW = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        powerW[i] = getChannelDisplayValue(ch, ch.v[i], meanAc) * unitScale;
      }
      const tempInfo = extractChannelTempC(ch);
      return {
        stepKey: tempInfo.stepKey || `step_${idx}`,
        tempC: tempInfo.tjC ?? fallbackTempC,
        channelName: ch.name,
        timeSec: ch.t.subarray(0, n),
        powerW,
      };
    });

    const subcktInp = document.getElementById('thermLossBreakdownLibSubcktInput') as HTMLInputElement | null;
    const subName = (subcktInp?.value?.trim() || 'MOS_DIRECT_POWER_TEMP').replace(/[^A-Za-z0-9_]/g, '_');
    const baseTitle = mappedPowerCh?.name || tab.fileName || 'DirectPowerWave';

    const res = extractDirectPowerTempModel({
      modelName: `${baseTitle} 纯功率 P(T)`,
      traces,
      tStartSec: firstRange.tStart,
      tEndSec: firstRange.tEnd,
      singlePointAlphaPerC,
      subcktName: subName,
    });

    if (!res.valid || !res.model) {
      this.app.showToast(
        `纯功率波形直提失败：${res.errors.join('；') || '未能提取有效功率点'}`,
        'error',
      );
      return;
    }

    this.lastDirectPowerTempResult = res;
    const extractedModel = res.model;

    const card = document.getElementById('thermDirectPowerResultCard');
    const badge = document.getElementById('thermDirectPowerBadge');
    const summary = document.getElementById('thermDirectPowerSummaryText');
    const tbody = document.getElementById('thermDirectPowerTableBody');
    const sendBtn = document.getElementById('thermSendDirectPowerToMultiSimBtn') as HTMLButtonElement | null;

    if (card) card.classList.remove('hidden');
    if (sendBtn) sendBtn.disabled = false;
    if (badge) {
      badge.textContent = `${res.samples.length} 个温度点 · 未拆分项`;
    }
    if (summary) {
      const ptsText = extractedModel.points
        .map((p) => `${p.tempC.toFixed(0)}°C:${p.pTotalW.toFixed(3)}W`)
        .join(' → ');
      summary.textContent = `区间：${gate === 'cursors' ? '游标 X1~X2' : gate === 'view' ? '当前视窗' : '全长波形'} · P(T) 节点：[${ptsText}]${res.warnings.length ? ` · 提示：${res.warnings.join('；')}` : ''}`;
    }
    if (tbody) {
      tbody.innerHTML = res.samples
        .map(
          (s) => `
          <tr>
            <td class="px-2 py-1 text-fg">${escapeHtml(s.channelName)}</td>
            <td class="px-2 py-1 text-right text-amber-200">${s.tempC.toFixed(1)} °C</td>
            <td class="px-2 py-1 text-right text-cyan-300 font-semibold">${s.avgPowerW.toFixed(4)}</td>
            <td class="px-2 py-1 text-right text-fg-secondary">${s.peakPowerW.toFixed(3)}</td>
            <td class="px-2 py-1 text-right text-fg-secondary">${s.energyJ.toExponential(3)}</td>
            <td class="px-2 py-1 text-right text-fg-muted">${s.windowDurationSec.toExponential(2)}</td>
          </tr>`,
        )
        .join('');
    }

    const textareaEl = document.getElementById('thermLossBreakdownLibTextarea') as HTMLTextAreaElement | null;
    const copyBtn = document.getElementById('thermLossBreakdownLibCopyBtn') as HTMLButtonElement | null;
    const dlBtn = document.getElementById('thermLossBreakdownLibDownloadBtn') as HTMLButtonElement | null;
    const libBadge = document.getElementById('thermLossBreakdownLibValidBadge');
    const libSummary = document.getElementById('thermLossBreakdownLibSummary');

    const libText = res.spiceLibText || generateDirectPowerTempSpiceLib(extractedModel, subName);
    this.lastLossBreakdownLibText = libText;
    this.lastLossBreakdownLibFileName = `${subName}.lib`;
    if (textareaEl) textareaEl.value = libText;
    if (copyBtn) copyBtn.disabled = false;
    if (dlBtn) dlBtn.disabled = false;
    if (libBadge) {
      libBadge.textContent = 'VALID (直提总功 .lib)';
      libBadge.className = 'text-[10px] font-mono text-cyan-300';
    }
    if (libSummary) {
      libSummary.textContent = `已由纯功率波形直接生成总功率 P(T) SPICE 模型（${extractedModel.points.length} 温度点，未拆分导通/开关项）。`;
    }

    this.app.showToast(
      `纯功率波形直提 P(T) 完成：${res.samples.length} 个波形 → ${extractedModel.points.length} 个温度点，可一键送入「5. 多热源仿真」。`,
      'info',
    );
  }

  private waveOrigin(): 'synthetic'|'simulation'|undefined {
    const tab=this.app.getActiveTab();
    if (!tab) return undefined;
    if (tab.mosSignalPrefix || Object.values(tab.channels).some(c=>/simulated_switching|synthetic/.test(c.metadata?.dataProvenance??''))) return 'synthetic';
    if (/\.raw$/i.test(tab.fileName)) return 'simulation';
    return undefined;
  }

  private sendDirectPowerModelToMultiSim(): void {
    const model = this.lastDirectPowerTempResult?.model;
    if (!model) {
      this.app.showToast('请先点击「直提功率 P(T)」生成纯功率温度模型。', 'warn');
      return;
    }
    thermalSimHub.pushPowerModel(model);
    const refSample = this.lastDirectPowerTempResult?.samples?.[0];
    if (refSample) {
      thermalSimHub.pushMeasuredLoss({
        id: `meas_direct_${Date.now().toString(36)}`,
        schemaVersion: model.schemaVersion,
        revision: 1,
        createdAtIso: new Date().toISOString(),
        source: 'Tab4_DirectPowerWave',
        origin:this.waveOrigin(),
        label: model.name,
        sourceKind: 'power_wave_direct',
        tempC: refSample.tempC,
        pTotalW: refSample.avgPowerW,
        // Unknown measurement boundaries are left unset until confirmed.
        windowDurationSec: refSample.windowDurationSec,
        energyJ: refSample.energyJ,
      });
    }
    this.switchTab('multisource');
    this.app.showToast(
      `已将「${model.name}」送入「5. 多热源仿真」（并同步波形损耗至 MOS 选型台，待核实来源）。`,
      'info',
    );
  }

  /**
   * Imports multi-temperature WCCA loss breakdown directly from MOS Selector into Tab 4
   * (「4. 多温损耗建模」), replacing LTspice `.step temp` manual extraction.
   */
  public importMosSelectorMultiTempLoss(payload: MosSelectorMultiTempImportPayload): void {
    this.lastMultiTempResult = payload.multiTempResult;
    this.lastUnifiedSnapshot = payload.multiTempResult.lowestSnapshot;
    this.importedMosSelectorBatchModels = [...payload.powerModels];

    const subcktInp = document.getElementById('thermLossBreakdownLibSubcktInput') as HTMLInputElement | null;
    if (subcktInp) {
      const safePart = payload.primaryDeviceName.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'MOS';
      subcktInp.value = `MOS_LOSS_${safePart}`;
    }

    const hintEl = document.getElementById('thermLossMultiTempHint');
    if (hintEl) {
      const batchNote =
        payload.powerModels.length > 1
          ? `（已同时缓存 ${payload.powerModels.length} 颗对比管 P(T)，点下方「发送到多热源仿真」可全部推送）`
          : '';
      const waveNote = payload.generatedWaveTab ? ' · 已同步生成多温波形至示波器' : ' · 仅导入多温功耗数据';
      hintEl.textContent = `已从 MOS 选型台导入「${payload.primaryDeviceName}」${payload.tempGridC.length} 点多温损耗（${payload.conditionLabel}）${waveNote}${batchNote}。`;
    }

    this.openModal();
    this.switchTab('loss');
    this.renderLossMultiTempSummaryCard();
    this.generateLossBreakdownTempLib(true);

    const waveToast = payload.generatedWaveTab ? '并已生成多温波形推到示波器' : '（未生成波形）';
    const batchToast =
      payload.powerModels.length > 1 ? `，共缓存 ${payload.powerModels.length} 颗 MOS 供多热源对比` : '';
    this.app.showToast(
      `已将「${payload.primaryDeviceName}」${payload.tempGridC.length} 点多温损耗导入「4. 多温损耗建模」${waveToast}${batchToast}。`,
      'info',
    );
  }

  private sendLossBreakdownModelToMultiSim(): void {
    if (this.importedMosSelectorBatchModels.length > 0) {
      const batch = [...this.importedMosSelectorBatchModels];
      if (batch.length >= 2) {
        thermalSimHub.pushPowerModelsBatch(batch);
      } else {
        thermalSimHub.pushPowerModel(batch[0]);
      }
      this.switchTab('multisource');
      this.app.showToast(
        batch.length >= 2
          ? `已将选型台多温提取的 ${batch.length} 颗 MOS P(T) 模型批量送入「5. 多热源仿真」。`
          : `已将「${batch[0].name}」送入「5. 多热源仿真」。`,
        'info',
      );
      return;
    }

    const multiSteps = this.lastMultiTempResult?.steps ?? [];
    const snap = this.lastUnifiedSnapshot;
    const isLow =
      this.globalChannelMap.topology === 'low_side' ||
      (this.globalChannelMap.topology === 'half_bridge' && this.tabInspectSide.loss === 'low') ||
      (!snap?.highSide && Boolean(snap?.lowSide));

    const pts: Array<{ tempC: number; pTotalW: number }> = [];
    if (multiSteps.length >= 1) {
      for (const row of multiSteps) {
        const pTotalW = isLow
          ? row.pLowCondW + row.pLowTurnOnW + row.pLowTurnOffW + row.pLowFreewheelW + row.pLowUnclassifiedW
          : row.pHighCondW + row.pHighTurnOnW + row.pHighTurnOffW + row.pHighFreewheelW + row.pHighUnclassifiedW;
        if (Number.isFinite(pTotalW) && pTotalW >= 0) {
          if (row.tjC==null || !Number.isFinite(row.tjC)) {
            this.app.showToast('缺少温度标签，不能生成 P(T)。','warn');return;
          }
          pts.push({ tempC: row.tjC, pTotalW });
        }
      }
    } else {
      const singleLoss = isLow
        ? (snap?.lowSide?.loss ?? (this.lastWaveformLossResult?.valid ? this.lastWaveformLossResult : null))
        : (snap?.highSide?.loss ?? (this.lastWaveformLossResult?.valid ? this.lastWaveformLossResult : null));
      if (singleLoss && singleLoss.valid) {
        const p0 =
          singleLoss.pCondW +
          singleLoss.pTurnOnW +
          singleLoss.pTurnOffW +
          singleLoss.pFreewheelW +
          singleLoss.pUnclassifiedW;
        const testTj=(document.getElementById('lossTestTj') as HTMLInputElement|null)?.valueAsNumber;
        if (testTj===undefined || !Number.isFinite(testTj) || !Number.isFinite(p0) || p0<0) {
          this.app.showToast('单点损耗需填写对应的测试结温并确认耗散非负，不自动推算其它温度。','warn');return;
        }
        pts.push({ tempC:testTj,pTotalW:p0 });
      }
    }

    if (pts.length === 0) {
      if (this.lastDirectPowerTempResult?.model) {
        this.sendDirectPowerModelToMultiSim();
        return;
      }
      this.app.showToast('请先运行损耗计算或「直提功率 P(T)」，再发送到多热源仿真。', 'warn');
      return;
    }

    const tabName = this.app.getActiveTab()?.fileName || 'LossTab';
    const sideStr = isLow ? 'LS下管' : 'HS上管';
    const model = createPowerTempModel({
      name: `${tabName} (${sideStr} 分项汇总 P(T))`,
      sourceKind: 'loss_breakdown',
      source: 'Tab4_LossBreakdown',
      hasBreakdown: true,
      tempDomain: 'junction',
      points: pts,
      conditionLabel: `损耗页 ${pts.length} 个温度点 · ${sideStr} · ${tabName}`,
    });
    thermalSimHub.pushPowerModel(model);
    const firstMulti = multiSteps[0];
    const singleLossForSnap = isLow
      ? (snap?.lowSide?.loss ?? (this.lastWaveformLossResult?.valid ? this.lastWaveformLossResult : null))
      : (snap?.highSide?.loss ?? (this.lastWaveformLossResult?.valid ? this.lastWaveformLossResult : null));
    if (firstMulti) {
      const pCond = isLow ? firstMulti.pLowCondW : firstMulti.pHighCondW;
      const pOn = isLow ? firstMulti.pLowTurnOnW : firstMulti.pHighTurnOnW;
      const pOff = isLow ? firstMulti.pLowTurnOffW : firstMulti.pHighTurnOffW;
      const pFw = isLow ? firstMulti.pLowFreewheelW : firstMulti.pHighFreewheelW;
      const pUn = isLow ? firstMulti.pLowUnclassifiedW : firstMulti.pHighUnclassifiedW;
      thermalSimHub.pushMeasuredLoss({
        id: `meas_brk_${Date.now().toString(36)}`,
        schemaVersion: model.schemaVersion,
        revision: 1,
        createdAtIso: new Date().toISOString(),
        source: 'Tab4_LossBreakdown',
        origin:this.waveOrigin(),side:isLow?'LOW_SIDE':'HIGH_SIDE',
        label: model.name,
        sourceKind: 'loss_breakdown',
        tempC: firstMulti.tjC ?? undefined,
        pTotalW: pCond + pOn + pOff + pFw + pUn,
        pCondW: pCond,
        pTurnOnW: pOn,
        pTurnOffW: pOff,
        pSwTotalW: pOn + pOff,
        pFreewheelW: pFw,
        // Unknown measurement boundaries are left unset until confirmed.
      });
    } else if (singleLossForSnap && singleLossForSnap.valid) {
      let peak=-Infinity;
      singleLossForSnap.time.forEach((t,i)=>{
        if(t>=singleLossForSnap.analysisStartT && t<=singleLossForSnap.analysisEndT)
          peak=Math.max(peak,singleLossForSnap.vds[i]);
      });
      thermalSimHub.pushMeasuredLoss({
        tempC:pts[0].tempC,windowDurationSec:singleLossForSnap.analysisDurationSec,
        vdsPeakV:Number.isFinite(peak)?peak:undefined,
        id: `meas_brk_${Date.now().toString(36)}`,
        schemaVersion: model.schemaVersion,
        revision: 1,
        createdAtIso: new Date().toISOString(),
        source: 'Tab4_LossBreakdown',
        origin:this.waveOrigin(),side:isLow?'LOW_SIDE':'HIGH_SIDE',
        label: model.name,
        sourceKind: 'loss_breakdown',
        pTotalW:
          singleLossForSnap.pCondW +
          singleLossForSnap.pTurnOnW +
          singleLossForSnap.pTurnOffW +
          singleLossForSnap.pFreewheelW +
          singleLossForSnap.pUnclassifiedW,
        pCondW: singleLossForSnap.pCondW,
        pTurnOnW: singleLossForSnap.pTurnOnW,
        pTurnOffW: singleLossForSnap.pTurnOffW,
        pSwTotalW: singleLossForSnap.pTurnOnW + singleLossForSnap.pTurnOffW,
        pFreewheelW: singleLossForSnap.pFreewheelW,
        // Unknown measurement boundaries are left unset until confirmed.
      });
    }
    this.switchTab('multisource');
    this.app.showToast(
      `已将「${model.name}」送入「5. 多热源仿真」（并同步波形损耗至 MOS 选型台，待核实来源）。`,
      'info',
    );
  }

  private async runDptAnalysis(): Promise<void> {
    const tab = this.app.getActiveTab();
    const dptActive = this.getActiveMosIds('dpt');
    const vgsCh = tab ? this.resolveLowestTempSiblingChannel(tab, dptActive.vgsId) : null;
    const vdsCh = tab ? this.resolveLowestTempSiblingChannel(tab, dptActive.vdsId) : null;
    const idsCh = tab ? this.resolveLowestTempSiblingChannel(tab, dptActive.idsId) : null;
    if (!tab || !vgsCh || !vdsCh || !idsCh) {
      this.app.showToast('请先在顶部「全局通道映射」中指定 Vgs、Vds 和 Ids 通道（或点击「载入 DPT 示例」）。', 'warn');
      return;
    }

    const regime = this.getSharedOperatingRegime();
    this.syncDptMeasuredParamsFromScope(false);

    // Build lowest-temp global channel map specifically for DPT scoped inspection
    const resolveLowId = (id: string): string =>
      id ? this.resolveLowestTempSiblingChannel(tab, id)?.id || id : '';
    const dptGlobalMap: GlobalChannelMapState = {
      ...this.globalChannelMap,
      vhgs: resolveLowId(this.globalChannelMap.vhgs),
      vhds: resolveLowId(this.globalChannelMap.vhds),
      ihds: resolveLowId(this.globalChannelMap.ihds),
      vlgs: resolveLowId(this.globalChannelMap.vlgs),
      vlds: resolveLowId(this.globalChannelMap.vlds),
      ilds: resolveLowId(this.globalChannelMap.ilds),
      vbus: resolveLowId(this.globalChannelMap.vbus),
      ia: resolveLowId(this.globalChannelMap.ia),
      ib: resolveLowId(this.globalChannelMap.ib),
      ic: resolveLowId(this.globalChannelMap.ic),
      hall1: resolveLowId(this.globalChannelMap.hall1),
      hall2: resolveLowId(this.globalChannelMap.hall2),
      hall3: resolveLowId(this.globalChannelMap.hall3),
      power: resolveLowId(this.globalChannelMap.power),
    };

    const iaCh = dptGlobalMap.ia ? tab.channels[dptGlobalMap.ia] : null;
    const hallCh = dptGlobalMap.hall1 ? tab.channels[dptGlobalMap.hall1] : null;
    const dptOppVgsId = dptActive.side === 'low' ? dptGlobalMap.vhgs : dptGlobalMap.vlgs;
    const dptOppVgsCh = dptOppVgsId ? tab.channels[dptOppVgsId] : null;
    const scoped = computeDptScopedTimeRange({
      vgsCh,
      regime,
      phaseCh: iaCh,
      hallCh,
      oppositeVgsCh: dptOppVgsCh,
      vdsCh,
      maxPulses: 10,
    });
    this.lastDptScopeLabel = scoped.scopeLabel;
    this.updateDptAutoScopeNote(scoped.scopeLabel);

    const deskewNs = parseFloat((document.getElementById('dptDeskewInput') as HTMLInputElement)?.value || '0');
    const vbusRaw = (document.getElementById('dptVbusOverrideInput') as HTMLInputElement)?.value?.trim() || '';
    const vbusVal = parseFloat(vbusRaw);
    const manualVbusV =
      this.dptFieldManualOverride.vbus && vbusRaw && Number.isFinite(vbusVal) && vbusVal > 0 ? vbusVal : undefined;

    try {
      // STRICT ISOLATION: compute DPT scoped snapshot into this.lastDptSnapshot ONLY.
      // NEVER overwrite this.lastUnifiedSnapshot / this.lastMultiTempResult (Single-Leg / Loss full-range data).
      const snap = await computeUnifiedThermalSnapshotAccelerated({
        channels: Object.values(tab.channels),
        globalMap: dptGlobalMap,
        selectedPhase: 'A',
        operatingRegime: regime,
        windowMode: this.sharedWindowMode,
        idsDeskewNs: Number.isFinite(deskewNs) ? deskewNs : 0,
        autoZeroIds: this.sharedAutoZeroIds,
        vBusOverrideV: manualVbusV,
        tStart: scoped.tStart,
        tEnd: scoped.tEnd,
        evalDeltaEossUj: this.lastSharedCossEval?.evalDeltaEossUj,
      });
      this.lastDptSnapshot = snap;

      // Refresh the 4 preserved DT_1.6 / DT_1.0 dual-gate dead-time cards on the DPT scoped window
      const vhgsLow = dptGlobalMap.vhgs ? tab.channels[dptGlobalMap.vhgs] : null;
      const vlgsLow = dptGlobalMap.vlgs ? tab.channels[dptGlobalMap.vlgs] : null;
      this.lastDualGateDeadTime =
        vhgsLow && vlgsLow
          ? extractDualGateDeadTime(vhgsLow, vlgsLow, scoped.tStart, scoped.tEnd)
          : null;

      this.dptSelectedOffEventId = null;
      this.dptSelectedOnEventId = null;
      this.dptWindowNudgeNs = { offStartNs: 0, offEndNs: 0, onStartNs: 0, onEndNs: 0 };
      this.populateDptEventPickers();
      this.updateDptPulseDutyDisplay();

      const periodOv = this.readDptPeriodOverrides();
      const sideSnap = this.getActiveSideSnapshot('dpt');
      let res: DptAnalysisResult | null = null;
      if (snap && snap.valid && sideSnap) {
        res = buildDptResultFromSnapshot(snap, sideSnap.side, Object.values(tab.channels), {
          offEventId: this.dptSelectedOffEventId,
          onEventId: this.dptSelectedOnEventId,
          evalDeltaEossUj: this.lastSharedCossEval?.evalDeltaEossUj,
          ...periodOv,
          vsdV: this.dptFieldManualOverride.vsd ? periodOv.vsdV : undefined,
        });
      }
      if (!res) {
        res = await analyzeDoublePulseTestAccelerated(vgsCh, vdsCh, idsCh, {
          tStart: scoped.tStart,
          tEnd: scoped.tEnd,
          idsDeskewNs: Number.isFinite(deskewNs) ? deskewNs : 0,
          vBusOverrideV: manualVbusV,
          autoZeroIds: this.sharedAutoZeroIds,
          eventParams: {
            windowMode: this.sharedWindowMode,
            evalDeltaEossUj: this.lastSharedCossEval?.evalDeltaEossUj,
          },
          ...periodOv,
          vsdV: this.dptFieldManualOverride.vsd ? periodOv.vsdV : undefined,
        });
      }

      if (scoped.warning && !res.warnings.includes(scoped.warning)) {
        res.warnings.unshift(scoped.warning);
      }

      // Sync measured Vbus & body-diode V_SD back into DPT parameter box when not manually overridden
      if (!this.dptFieldManualOverride.vbus && res.vBusSteadyV > 0.5 && this.lastDptMeasuredParams.vbusV === null) {
        this.lastDptMeasuredParams.vbusV = res.vBusSteadyV;
        this.lastDptMeasuredParams.vbusSourceLabel = 'Vds关断态';
        const vbusInput = document.getElementById('dptVbusOverrideInput') as HTMLInputElement | null;
        if (vbusInput) vbusInput.value = Number(res.vBusSteadyV.toFixed(2)).toString();
      }
      if (!this.dptFieldManualOverride.vsd && res.measuredVsdV !== null && res.measuredVsdV > 0.1) {
        this.lastDptMeasuredParams.vsdV = res.measuredVsdV;
        this.lastDptMeasuredParams.vsdSourceLabel = '波形续流段';
        const vsdInput = document.getElementById('dptVsdInput') as HTMLInputElement | null;
        if (vsdInput) vsdInput.value = res.measuredVsdV.toFixed(2);
      }
      this.updateDptMeasuredBadges();

      this.lastDptResult = res;
      this.renderDptKpisAndStatus(res);

      const warnBox = document.getElementById('dptWarningsBox');
      if (warnBox) {
        if (res.warnings.length > 0) {
          warnBox.classList.remove('hidden');
          warnBox.innerHTML = res.warnings.map((w) => `<div>▲ ${escapeHtml(w)}</div>`).join('');
        } else {
          warnBox.classList.add('hidden');
          warnBox.innerHTML = '';
        }
      }

      this.refreshDptAveragedPowerDisplays();
      this.app.showToast(
        res.valid
          ? res.isPassiveBodyDiode
            ? `DPT 体二极管续流提取完成 (${scoped.scopeLabel}): 续流均功=${res.pDtAvgW.toFixed(3)}W, 反向恢复 E_rr=${res.eOffUj.toFixed(1)}µJ, Vds_peak=${res.vdsPeakV.toFixed(1)}V`
            : `DPT 提取完成 (${scoped.scopeLabel}): Eon=${res.eOnUj.toFixed(1)}µJ, Eoff=${res.eOffUj.toFixed(1)}µJ, Vds_peak=${res.vdsPeakV.toFixed(1)}V`
          : `DPT 解析异常: ${res.warnings[0] || '无效波形'}`,
        res.valid ? 'info' : 'warn'
      );
    } catch (err: any) {
      this.app.showToast(`DPT 双脉冲分析失败：${err?.message || err}`, 'error');
    }
  }

  private readDptAvgFswHz(): number | undefined {
    const raw = (document.getElementById('dptAvgFswInput') as HTMLInputElement | null)?.value?.trim() || '';
    if (!raw) return undefined;
    const khz = parseFloat(raw);
    return Number.isFinite(khz) && khz > 0 ? khz * 1e3 : undefined;
  }

  private readDptPeriodOverrides(): {
    avgFswHz?: number;
    dutyCycle?: number;
    deadTimeNs?: number;
    vsdV?: number;
  } {
    const avgFswHz = this.readDptAvgFswHz();
    const dutyRaw = (document.getElementById('dptDutyInput') as HTMLInputElement | null)?.value?.trim() || '';
    const dutyPct = dutyRaw === '' ? Number.NaN : parseFloat(dutyRaw);
    const dutyCycle = Number.isFinite(dutyPct) && dutyPct >= 0 && dutyPct <= 100 ? dutyPct / 100 : undefined;

    const vsdRaw = (document.getElementById('dptVsdInput') as HTMLInputElement | null)?.value?.trim() || '';
    const vsdVal = vsdRaw === '' ? Number.NaN : parseFloat(vsdRaw);
    const vsdV = Number.isFinite(vsdVal) && vsdVal > 0 ? vsdVal : undefined;

    return { avgFswHz, dutyCycle, deadTimeNs: undefined, vsdV };
  }

  private formatDptPower(watts: number): string {
    if (!Number.isFinite(watts) || watts < 0) return '--';
    if (watts >= 100) return `${watts.toFixed(1)} W`;
    if (watts >= 1) return `${watts.toFixed(2)} W`;
    if (watts >= 0.01) return `${watts.toFixed(3)} W`;
    if (watts >= 1e-4) return `${(watts * 1e3).toFixed(2)} mW`;
    return `${(watts * 1e6).toFixed(1)} µW`;
  }

  private formatDptPeriodShort(periodSec: number): string {
    if (!Number.isFinite(periodSec) || periodSec <= 0) return '--';
    if (periodSec >= 1e-3) return `${(periodSec * 1e3).toFixed(2)} ms`;
    if (periodSec >= 1e-6) return `${(periodSec * 1e6).toFixed(2)} µs`;
    return `${(periodSec * 1e9).toFixed(1)} ns`;
  }

  private refreshDptAveragedPowerDisplays(): void {
    const res = this.lastDptResult;
    const setText = (id: string, txt: string) => {
      const el = document.getElementById(id);
      if (el) el.innerText = txt;
    };
    if (!res) {
      setText('dptKpiPonAvg', '均功 --');
      setText('dptKpiPoffAvg', '均功 --');
      setText('dptKpiPrecAvg', '恢复均功 --');
      setText('dptKpiPcondAvg', '均功 --');
      return;
    }

    const periodOv = this.readDptPeriodOverrides();
    const useManualVsd =
      this.dptFieldManualOverride.vsd || (res.capturedFreewheelW === undefined && !(res.eDtCapturedUj > 0));
    const avg = computeDptAveragedPowers(
      {
        eOnUj: res.eOnUj,
        eOnSansQrrUj: res.eOnSansQrrUj,
        eOffUj: res.eOffUj,
        eSwTotalUj: res.eSwTotalUj,
        eRecUj: res.eRecUj,
        windowDurationSec: res.windowDurationSec,
        pCondOnInstantW: res.pCondOnInstantW,
        eCondCapturedUj: res.eCondCapturedUj,
        eDtCapturedUj: res.eDtCapturedUj,
        iLoadA: res.iLoadA,
        capturedCondW: res.capturedCondW,
        capturedFreewheelW: res.capturedFreewheelW,
        capturedCycleCount: res.capturedCycleCount,
      },
      {
        ...periodOv,
        vsdV: useManualVsd ? periodOv.vsdV : undefined,
      }
    );
    res.avgPeriodSec = avg.avgPeriodSec;
    res.avgFreqHz = avg.avgFreqHz;
    res.avgPeriodSource = avg.avgPeriodSource;
    res.pOnAvgW = avg.pOnAvgW;
    res.pOnSansQrrAvgW = avg.pOnSansQrrAvgW;
    res.pOffAvgW = avg.pOffAvgW;
    res.pSwTotalAvgW = avg.pSwTotalAvgW;
    res.pRecAvgW = avg.pRecAvgW;
    res.eCondCycleUj = avg.eCondCycleUj;
    res.pCondAvgW = avg.pCondAvgW;
    res.condBasis = avg.condBasis;
    res.dutyCycleUsed = avg.dutyCycleUsed;
    res.eDtCycleUj = avg.eDtCycleUj;
    res.pDtAvgW = avg.pDtAvgW;
    res.dtBasis = avg.dtBasis;
    res.eTotalCycleUj = avg.eTotalCycleUj;
    res.pTotalAvgW = avg.pTotalAvgW;

    setText(
      'dptKpiPonAvg',
      res.hasTurnOn
        ? `均功 ${this.formatDptPower(avg.pOnAvgW)} (净 ${this.formatDptPower(avg.pOnSansQrrAvgW)})`
        : res.isPassiveBodyDiode
          ? '门极常闭(无开通)'
          : '均功 --'
    );
    setText('dptKpiPoffAvg', res.hasTurnOff ? `均功 ${this.formatDptPower(avg.pOffAvgW)}` : '均功 --');
    setText(
      'dptKpiPrecAvg',
      res.hasTurnOn || (res.isPassiveBodyDiode && avg.pRecAvgW > 0)
        ? `恢复均功 ${this.formatDptPower(avg.pRecAvgW)}`
        : '恢复均功 --'
    );

    if (res.isPassiveBodyDiode) {
      setText('dptKpiPcondAvg', `体二极管续流 ${this.formatDptPower(avg.pDtAvgW)}`);
    } else {
      setText('dptKpiPcondAvg', `均功 ${this.formatDptPower(avg.pCondAvgW)}`);
    }

    this.drawDptCanvas();
  }

  private applyDptResultsToFoc(): void {
    const res = this.lastDptResult;
    if (!res || !res.valid) {
      this.app.showToast('请先运行有效的 DPT 分析。', 'warn');
      return;
    }
    this.activeFocHandoffNote = `已同步 Tab 5 双脉冲实测参数 (已自动勾选防重复叠加): Esw=${res.eSwTotalUj.toFixed(2)}µJ (Eon=${res.eOnUj.toFixed(1)} [净 ${res.eOnSansQrrUj.toFixed(1)}] + Eoff=${res.eOffUj.toFixed(1)}), Qrr=${res.qRrNc.toFixed(1)}nC @ Vbus=${res.vBusSteadyV.toFixed(1)}V, Iload=${res.iLoadA.toFixed(1)}A, Vgs=${res.vgsHighV.toFixed(1)}V。`;
    this.invalidateFocCaches(true);
    this.switchTab('foc');
    this.updateFocDataFlowBar();
  }

  private readConfirmedDptPoint(): DptOperatingPoint | null {
    const res = this.lastDptResult;
    if (!res || !res.valid) {
      this.app.showToast('请先在 Tab 5 运行一次有效的 DPT 分析，再保存到矩阵。', 'warn');
      return null;
    }
    const readRequired = (id: string): number | null => {
      const raw = (document.getElementById(id) as HTMLInputElement | null)?.value?.trim() || '';
      if (!raw) return null;
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : null;
    };
    const tjVal = readRequired('dptMatrixTjInput');
    const rgOnOhm = readRequired('dptMatrixRgonInput');
    const rgOffOhm = readRequired('dptMatrixRgoffInput');
    const conditionConfirmed = (document.getElementById('dptMatrixConditionConfirmedChk') as HTMLInputElement | null)?.checked ?? false;
    if (tjVal === null || tjVal < -100 || tjVal > 300 || rgOnOhm === null || rgOnOhm < 0 || rgOffOhm === null || rgOffOhm < 0) {
      this.app.showToast('保存 DPT 点前必须填写有效的测试结温 Tj、Rg_on 和 Rg_off；不再自动填入 25°C / 4.7Ω。', 'error');
      return null;
    }
    if (!conditionConfirmed) {
      this.app.showToast('请先确认 Tj、Rg_on、Rg_off 是本次 DPT 测试的实际工况，不是猜测或占位值。', 'warn');
      return null;
    }
    return {
      id: `dpt_${Date.now()}_${this.dptMatrix.length}`,
      vBusV: res.vBusSteadyV,
      iLoadA: res.iLoadA,
      tjC: tjVal,
      rgOhm: 0.5 * (rgOnOhm + rgOffOhm),
      rgOnOhm,
      rgOffOhm,
      eOnUj: res.eOnUj,
      eOffUj: res.eOffUj,
      qRrNc: res.qRrNc,
      eOnSansQrrUj: res.eOnSansQrrUj,
    };
  }

  private addCurrentDptPointToMatrix(): void {
    const point = this.readConfirmedDptPoint();
    if (!point) return;
    this.dptMatrix.push(point);
    this.renderDptMatrixTable();
    this.app.showToast(
      `已保存已确认的 DPT 工况点到 4D LUT (Vbus=${point.vBusV.toFixed(1)}V, I=${point.iLoadA.toFixed(1)}A, Tj=${point.tjC.toFixed(0)}°C, Rg=${point.rgOnOhm!.toFixed(1)}/${point.rgOffOhm!.toFixed(1)}Ω)。`,
      'info'
    );
  }

  private renderDptMatrixTable(): void {
    const tbody = document.getElementById('dptMatrixTableBody');
    const applyBtn = document.getElementById('dptApplyMatrixToFocBtn') as HTMLButtonElement | null;
    const exportBtn = document.getElementById('dptExportJsonBtn') as HTMLButtonElement | null;
    const covBar = document.getElementById('dptMatrixCoverageBar');
    if (applyBtn) applyBtn.disabled = this.dptMatrix.length === 0;
    if (exportBtn) exportBtn.disabled = this.dptMatrix.length === 0;
    if (covBar) {
      const cov = summarizeDptLutCoverage(this.dptMatrix);
      if (cov.pointCount === 0) {
        covBar.className = 'text-slate-400';
        covBar.textContent = '✖ 暂无实测 DPT 矩阵点 · 请由示波器分析保存或导入 4D 实测模板';
      } else {
        covBar.className = cov.coversAutomotive9to16V ? 'wvp-text-ok' : 'wvp-text-warn';
        covBar.textContent =
          `${cov.statusGlyph} ${cov.statusText} · ` +
          `${cov.pointCount} 点 · ` +
          `Vbus ${cov.vBusRangeV![0].toFixed(1)}–${cov.vBusRangeV![1].toFixed(1)}V (${cov.uniqueVbusCount}) · ` +
          `I ${cov.iLoadRangeA![0].toFixed(0)}–${cov.iLoadRangeA![1].toFixed(0)}A (${cov.uniqueIloadCount}) · ` +
          `Tj ${cov.tjRangeC![0].toFixed(0)}–${cov.tjRangeC![1].toFixed(0)}°C (${cov.uniqueTjCount}) · ` +
          `Rg ${cov.rgRangeOhm![0].toFixed(1)}–${cov.rgRangeOhm![1].toFixed(1)}Ω (${cov.uniqueRgCount})`;
      }
    }
    if (!tbody) return;
    if (this.dptMatrix.length === 0) {
      tbody.innerHTML =
        '<tr><td colspan="9" class="px-2 py-2 text-center text-slate-500 font-sans">尚未保存 DPT 工况点；先运行 DPT 分析后点击「+ 保存当前点到矩阵」或点击「导入 4D DPT (JSON/CSV)」载入实测数据。</td></tr>';
      return;
    }
    tbody.innerHTML = '';
    this.dptMatrix.forEach((pt, idx) => {
      const tr = document.createElement('tr');
      tr.className = 'border-t border-[#222933]';
      const rgOnStr = (pt.rgOnOhm ?? pt.rgOhm).toFixed(1);
      const rgOffStr = (pt.rgOffOhm ?? pt.rgOhm).toFixed(1);
      tr.innerHTML = `
        <td class="px-2 py-1">${pt.vBusV.toFixed(1)}</td>
        <td class="px-2 py-1">${pt.iLoadA.toFixed(1)}</td>
        <td class="px-2 py-1">${pt.tjC.toFixed(0)}</td>
        <td class="px-2 py-1">${rgOnStr} / ${rgOffStr}</td>
        <td class="px-2 py-1 text-emerald-300">${pt.eOnUj.toFixed(2)}</td>
        <td class="px-2 py-1 font-semibold text-fg">${pt.eOffUj.toFixed(2)}</td>
        <td class="px-2 py-1 text-cyan-300">${(pt.eOnUj + pt.eOffUj).toFixed(2)}</td>
        <td class="px-2 py-1 text-pink-300">${pt.qRrNc.toFixed(1)}</td>
        <td class="px-2 py-1 text-center"><button type="button" data-dpt-del="${idx}" class="text-slate-400 hover:text-red-300 px-1 cursor-pointer">×</button></td>
      `;
      tbody.appendChild(tr);
    });
    tbody.querySelectorAll('button[data-dpt-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.getAttribute('data-dpt-del') || '-1', 10);
        if (idx >= 0) {
          this.dptMatrix.splice(idx, 1);
          this.renderDptMatrixTable();
        }
      });
    });
  }

  private applyDptMatrixToFoc(): void {
    if (this.dptMatrix.length === 0) {
      this.app.showToast('DPT 查找表矩阵为空，请先保存至少 1 个工况点。', 'warn');
      return;
    }
    const vTarget = Math.max(1, this.readFiniteInput('focVbusConstInput', 13.5));
    const iTarget = Math.max(1, this.readFiniteInput('focIrefInput', 30));
    const parseOptionalNonNegative = (id: string): number | undefined => {
      const raw = (document.getElementById(id) as HTMLInputElement | null)?.value?.trim() || '';
      if (!raw) return undefined;
      const parsed = Number(raw);
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
    };
    const rgOnTarget = parseOptionalNonNegative('focRgonInput');
    const rgOffTarget = parseOptionalNonNegative('focRgoffInput');
    const hasKnownRg = rgOnTarget !== undefined && rgOffTarget !== undefined;
    const rgDesignConfirmed = (document.getElementById('focRgDesignConfirmedChk') as HTMLInputElement | null)?.checked ?? false;
    const interp = interpolateDptSwitchingLoss(this.dptMatrix, {
      vBusV: vTarget,
      iLoadA: iTarget,
      // Leave Tj unspecified here: interpolation uses the LUT midpoint only for
      // preflight coverage validation. The coupled FOC solver uses its own
      // per-device model-estimated Tj at every switching-loss evaluation.
      rgOnOhm: rgOnTarget,
      rgOffOhm: rgOffTarget,
      tjProvenance: 'assumed',
      rgProvenance: hasKnownRg && rgDesignConfirmed ? 'design_specified' : 'assumed',
    });
    const rgDimensionNeedsConfirmation = !!interp?.activeDimensions.includes('Rg') &&
      (!hasKnownRg || !rgDesignConfirmed || interp.rgProvenance === 'assumed');
    if (!interp || interp.status !== 'VALID' || rgDimensionNeedsConfirmation) {
      const status = interp?.status ?? 'NO_LUT_RESULT';
      const reason = rgDimensionNeedsConfirmation
        ? 'DPT LUT 的 Rg 轴存在变化；请填写实际 Rg_on/Rg_off 并确认与本机原理图/BOM 一致，禁止使用 4.7Ω 隐式默认值。'
        : '请补齐 Vbus/Iload/Tj/Rg 四维数据覆盖，并确保查询点位于实测凸包内。';
      this.app.showToast(
        `DPT LUT 当前状态为 ${status}，不能激活为 FOC 正式热模型：${reason}`,
        'error'
      );
      return;
    }

    const setVal = (id: string, val: string) => {
      const el = document.getElementById(id) as HTMLInputElement | null;
      if (el) el.value = val;
    };
    setVal('focEswInput', interp.eSwTotalUj.toFixed(2));
    setVal('focQrrInput', interp.qRrNc.toFixed(1));
    setVal('focVrefInput', vTarget.toFixed(1));
    const qrrChk = document.getElementById('focEonIncludesQrrChk') as HTMLInputElement | null;
    if (qrrChk) qrrChk.checked = true;
    this.useDptMatrixInFoc = true;
    const extrapNote = interp.extrapolated
      ? `（注：参考点超出 LUT 范围 [${interp.outOfRangeAxes.join('/') || 'V/I'}], status=${interp.status}）`
      : `（status=${interp.status}）`;
    const dimNote = `有效维度=[${interp.activeDimensions.join(',') || '无'}]${interp.collapsedDimensions.length > 0 ? `, 退化维度=[${interp.collapsedDimensions.join(',')}]` : ''}`;
    const tjNote = interp.activeDimensions.includes('Tj')
      ? '预检查 Tj 使用 LUT 范围中值；实际运行逐 MOS 使用热模型迭代 Tj，超出 LUT 范围将拒绝计算'
      : 'Tj 为单值轴，不具备温度依赖性';
    const rgTargetNote = hasKnownRg ? `${rgOnTarget!.toFixed(1)}/${rgOffTarget!.toFixed(1)}Ω` : '未指定（仅单值轴时采用 LUT 中值）';
    this.activeFocHandoffNote = `已激活 Tab 5 的 ${this.dptMatrix.length} 点 DPT LUT 用于 6-MOS 闭环 (Vbus, |I_phase|, Tj, Rg_on/off) 插值${extrapNote}；${dimNote}；${tjNote}；预检查参考标量 @ (${vTarget.toFixed(1)}V, ${iTarget.toFixed(1)}A, Rg=${rgTargetNote}): Esw=${interp.eSwTotalUj.toFixed(2)}µJ, Qrr=${interp.qRrNc.toFixed(1)}nC。`;
    this.invalidateFocCaches(true);
    this.switchTab('foc');
    this.app.showToast(`已激活 ${this.dptMatrix.length} 点 DPT LUT (${interp.status})。`, interp.extrapolated ? 'warn' : 'info');
  }

  private drawDptCanvas(): void {
    const canvas = document.getElementById('dptPreviewCanvas') as HTMLCanvasElement | null;
    if (!canvas) return;
    const prep = prepareHiDpiCanvas(canvas);
    if (!prep) return;
    const { ctx, w, h } = prep;
    const th = this.getCanvasTheme();
    ctx.fillStyle = th.bg;
    ctx.fillRect(0, 0, w, h);

    const headerEl = document.getElementById('dptCanvasHeaderTitle');
    const res = this.lastDptResult;
    if (headerEl) {
      headerEl.textContent = res?.isPassiveBodyDiode
        ? '体二极管关断 / 反向恢复窗口 · 对齐瞬时功率 P(t)（门极常闭 0V · 无主动开通沿）'
        : '开通 + 反向恢复窗口 (左) & 关断窗口 (右) · 对齐瞬时功率 P(t)';
    }

    if (!res || res.time.length < 4 || (!res.offWindow && !res.onWindow)) {
      ctx.fillStyle = th.emptyText;
      ctx.font = '11px "IBM Plex Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(
        res?.isPassiveBodyDiode
          ? '当前下管为体二极管被动续流模式（Vgs 常闭 0V），本区间未捕获到反向恢复关断沿'
          : '点击左侧「载入 DPT 示例」或选择 Vgs/Vds/Ids 后点击「分析 DPT 脉冲」',
        w / 2,
        h / 2
      );
      return;
    }

    const disp = this.getDisplayedDptEnergies(res);
    const panels: Array<{
      title: string;
      win: NonNullable<DptAnalysisResult['offWindow']>;
      eDispUj: number;
      ePosUj: number;
      eNegUj: number;
      eNetUj: number;
      deltaEossUj: number | null;
      pAvgW: number;
    }> = [];
    if (res.onWindow) {
      const onTag = this.dptSelectedOnEventId !== null ? ` #${this.dptSelectedOnEventId + 1}` : '';
      panels.push({
        title: `开通 ON${onTag} @ ${formatEng(res.onWindow.startTime, 's', 3)}`,
        win: res.onWindow,
        eDispUj: disp.eOnUj,
        ePosUj: res.eOnPositiveUj,
        eNegUj: res.eOnNegativeUj,
        eNetUj: res.eOnUj,
        deltaEossUj: res.deltaEossOnUj,
        pAvgW: res.pOnAvgW,
      });
    }
    if (res.offWindow) {
      const offTag = this.dptSelectedOffEventId !== null ? ` #${this.dptSelectedOffEventId + 1}` : '';
      panels.push({
        title: res.isPassiveBodyDiode
          ? `体二极管关断/反向恢复${offTag} @ ${formatEng(res.offWindow.startTime, 's', 3)}`
          : `关断 OFF${offTag} @ ${formatEng(res.offWindow.startTime, 's', 3)}`,
        win: res.offWindow,
        eDispUj: disp.eOffUj,
        ePosUj: res.eOffPositiveUj,
        eNegUj: res.eOffNegativeUj,
        eNetUj: res.eOffUj,
        deltaEossUj: res.deltaEossOffUj,
        pAvgW: res.pOffAvgW,
      });
    }

    const gap = 14;
    const panelW = panels.length === 2 ? Math.floor((w - gap) / 2) : w;

    const findIdxAtTime = (targetT: number): number => {
      let l = 0;
      let r = res.time.length - 1;
      while (l < r) {
        const m = (l + r) >> 1;
        if (res.time[m] < targetT) l = m + 1;
        else r = m;
      }
      return l;
    };

    const fmtPwrAxis = (valW: number): string => {
      const a = Math.abs(valW);
      if (a >= 1000) return `${(valW / 1000).toFixed(1)}kW`;
      return `${valW.toFixed(0)}W`;
    };

    panels.forEach((p, pIdx) => {
      const ox = pIdx * (panelW + gap);
      const pad = { l: 44, r: 16, t: 22, b: 22 };
      const pw = Math.max(24, panelW - pad.l - pad.r);
      const totalH = Math.max(60, h - pad.t - pad.b);
      const tierGap = 8;
      const topH = Math.max(36, Math.round((totalH - tierGap) * 0.60));
      const botTop = pad.t + topH + tierGap;
      const botH = Math.max(28, totalH - topH - tierGap);

      // Center strictly on the geometric midpoint of [startTime, endTime]
      const centeredView = computeCenteredDptViewRange(p.win.startTime, p.win.endTime);
      const { halfView, tView0, tView1, tSpan } = centeredView;

      const rawI0 = findIdxAtTime(tView0);
      const rawI1 = findIdxAtTime(tView1);
      const i0 = Math.max(0, rawI0 - 1);
      const i1 = Math.min(res.time.length - 1, rawI1 + 1);

      let vgsMin = Infinity, vgsMax = -Infinity;
      let vdsMin = Infinity, vdsMax = -Infinity;
      let idsMin = Infinity, idsMax = -Infinity;
      let pwrMin = 0, pwrMax = 0;
      for (let i = i0; i <= i1; i++) {
        const vg = res.vgs[i];
        const vd = res.vds[i];
        const id = res.ids[i];
        const pwVal = vd * id;
        if (vg < vgsMin) vgsMin = vg;
        if (vg > vgsMax) vgsMax = vg;
        if (vd < vdsMin) vdsMin = vd;
        if (vd > vdsMax) vdsMax = vd;
        if (id < idsMin) idsMin = id;
        if (id > idsMax) idsMax = id;
        if (pwVal < pwrMin) pwrMin = pwVal;
        if (pwVal > pwrMax) pwrMax = pwVal;
      }
      const topScales = computeAlignedTopTierScales(
        vgsMin,
        vgsMax,
        vdsMin,
        vdsMax,
        idsMin,
        idsMax,
        pad.t,
        topH
      );
      vgsMin = topScales.vgsMin;
      vgsMax = topScales.vgsMax;
      vdsMin = topScales.vdsMin;
      vdsMax = topScales.vdsMax;
      idsMin = topScales.idsMin;
      idsMax = topScales.idsMax;
      const pAbsMax = Math.max(10, Math.abs(pwrMax), Math.abs(pwrMin));
      const pPlotMax = Math.max(pAbsMax * 0.18, pwrMax * 1.28);
      const pPlotMin = Math.min(-pAbsMax * 0.08, pwrMin * 1.15);

      const xOf = (t: number) => ox + pad.l + ((t - tView0) / tSpan) * pw;
      const yTop = (val: number, minV: number, maxV: number) =>
        pad.t + topH - ((val - minV) / Math.max(1e-6, maxV - minV)) * topH;
      const yBot = (valW: number) =>
        botTop + botH - ((valW - pPlotMin) / Math.max(1e-6, pPlotMax - pPlotMin)) * botH;

      // Grid & Frames (Top: Vgs/Vds/Ids, Bottom: P(t))
      ctx.strokeStyle = th.grid;
      ctx.lineWidth = 1;
      for (let i = 1; i < 4; i++) {
        const y = pad.t + (topH * i) / 4;
        ctx.beginPath();
        ctx.moveTo(ox + pad.l, y);
        ctx.lineTo(ox + pad.l + pw, y);
        ctx.stroke();
      }
      ctx.strokeStyle = th.frame;
      ctx.strokeRect(ox + pad.l, pad.t, pw, topH);
      ctx.strokeRect(ox + pad.l, botTop, pw, botH);

      const wx0 = xOf(p.win.startTime);
      const wx1 = xOf(p.win.endTime);
      const centerX = ox + pad.l + pw * 0.5;

      // --- TOP TIER: Vgs / Vds / Ids + Integration Window Band ---
      ctx.save();
      ctx.beginPath();
      ctx.rect(ox + pad.l, pad.t, pw, topH);
      ctx.clip();

      ctx.fillStyle = th.isLight ? 'rgba(219, 39, 119, 0.10)' : 'rgba(244, 114, 182, 0.12)';
      ctx.fillRect(wx0, pad.t, Math.max(2, wx1 - wx0), topH);

      ctx.save();
      ctx.strokeStyle = th.isLight ? 'rgba(100, 116, 139, 0.45)' : 'rgba(148, 163, 184, 0.38)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(ox + pad.l, topScales.yZero);
      ctx.lineTo(ox + pad.l + pw, topScales.yZero);
      ctx.stroke();
      ctx.strokeStyle = th.isLight ? 'rgba(100, 116, 139, 0.30)' : 'rgba(148, 163, 184, 0.25)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(centerX, pad.t);
      ctx.lineTo(centerX, pad.t + topH);
      ctx.stroke();
      ctx.restore();

      ctx.strokeStyle = th.isLight ? 'rgba(219, 39, 119, 0.55)' : 'rgba(244, 114, 182, 0.55)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(wx0, pad.t);
      ctx.lineTo(wx0, pad.t + topH);
      ctx.moveTo(wx1, pad.t);
      ctx.lineTo(wx1, pad.t + topH);
      ctx.stroke();

      const step = Math.max(1, Math.floor((i1 - i0) / 480));
      const drawTopTrace = (arr: Float32Array, minV: number, maxV: number, color: string, width: number) => {
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.beginPath();
        for (let i = i0; i <= i1; i += step) {
          const px = xOf(res.time[i]);
          const py = yTop(arr[i], minV, maxV);
          if (i === i0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.lineTo(xOf(res.time[i1]), yTop(arr[i1], minV, maxV));
        ctx.stroke();
      };
      drawTopTrace(res.vgs, vgsMin, vgsMax, th.yellow, 1.4);
      drawTopTrace(res.vds, vdsMin, vdsMax, th.cyan, 1.7);
      drawTopTrace(res.ids, idsMin, idsMax, th.green, 1.7);
      ctx.restore();

      // --- BOTTOM TIER: Aligned Instantaneous Power P(t) with E+ / E- Shaded Areas ---
      ctx.save();
      ctx.beginPath();
      ctx.rect(ox + pad.l, botTop, pw, botH);
      ctx.clip();

      const yZero = yBot(0);
      // Zero line
      ctx.strokeStyle = th.isLight ? 'rgba(71, 85, 105, 0.55)' : 'rgba(148, 163, 184, 0.45)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(ox + pad.l, yZero);
      ctx.lineTo(ox + pad.l + pw, yZero);
      ctx.stroke();

      // Shade E+ (emerald above 0) and E- (rose below 0) strictly inside [startTime, endTime]
      // with exact linearly interpolated boundary knots at startTime, endTime, and zero crossings
      const winPts = buildDptBoundaryPowerPoints(res.time, res.vds, res.ids, p.win.startTime, p.win.endTime, 600);
      if (winPts.length >= 2) {
        const fillSignedArea = (positive: boolean, fillStyle: string) => {
          ctx.fillStyle = fillStyle;
          ctx.beginPath();
          const firstPx = xOf(winPts[0].t);
          const firstPv = positive ? Math.max(0, winPts[0].p) : Math.min(0, winPts[0].p);
          ctx.moveTo(firstPx, yZero);
          ctx.lineTo(firstPx, yBot(firstPv));
          for (let i = 1; i < winPts.length; i++) {
            const px = xOf(winPts[i].t);
            const pv = positive ? Math.max(0, winPts[i].p) : Math.min(0, winPts[i].p);
            ctx.lineTo(px, yBot(pv));
          }
          const lastPx = xOf(winPts[winPts.length - 1].t);
          ctx.lineTo(lastPx, yZero);
          ctx.closePath();
          ctx.fill();
        };
        fillSignedArea(true, th.isLight ? 'rgba(5, 150, 105, 0.26)' : 'rgba(16, 185, 129, 0.30)');
        fillSignedArea(false, th.isLight ? 'rgba(225, 29, 72, 0.26)' : 'rgba(244, 63, 94, 0.32)');
      }

      // Vertical window edges on bottom tier too so alignment is visually unambiguous
      ctx.strokeStyle = th.isLight ? 'rgba(219, 39, 119, 0.55)' : 'rgba(244, 114, 182, 0.55)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(wx0, botTop);
      ctx.lineTo(wx0, botTop + botH);
      ctx.moveTo(wx1, botTop);
      ctx.lineTo(wx1, botTop + botH);
      ctx.stroke();

      // Instantaneous Power P(t) trace
      ctx.strokeStyle = th.isLight ? '#d97706' : '#fb923c';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (let i = i0; i <= i1; i += step) {
        const px = xOf(res.time[i]);
        const py = yBot(res.vds[i] * res.ids[i]);
        if (i === i0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.lineTo(xOf(res.time[i1]), yBot(res.vds[i1] * res.ids[i1]));
      ctx.stroke();

      // Compact inline E+ / E- / E_net label in bottom tier top-right
      ctx.font = '9.5px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      ctx.fillStyle = th.axisText;
      const deossTag = p.deltaEossUj !== null ? ` · ΔEoss ${p.deltaEossUj >= 0 ? '+' : ''}${p.deltaEossUj.toFixed(1)}` : '';
      ctx.fillText(
        `P(t) · E+=${p.ePosUj.toFixed(1)} / E-=${p.eNegUj.toFixed(1)} / 净=${p.eNetUj.toFixed(1)} µJ${deossTag}`,
        ox + pad.l + pw - 5,
        botTop + 11
      );
      ctx.restore();

      // Left axis labels (top tier + bottom tier)
      drawTopTierAxisLabels(ctx, ox + pad.l - 4, pad.t, topH, topScales, th);

      ctx.fillStyle = th.axisText;
      ctx.font = '9.5px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      ctx.fillText(fmtPwrAxis(pPlotMax), ox + pad.l - 4, botTop + 9);
      ctx.fillText('0W', ox + pad.l - 4, Math.min(botTop + botH - 2, Math.max(botTop + 17, yZero + 3)));

      // Shared bottom time axis ticks
      ctx.textAlign = 'center';
      const halfNs = halfView * 1e9;
      ctx.fillText(`-${halfNs.toFixed(0)}ns`, ox + pad.l + 18, botTop + botH + 14);
      ctx.fillText('0ns', ox + pad.l + pw * 0.5, botTop + botH + 14);
      ctx.fillText(`+${halfNs.toFixed(0)}ns`, ox + pad.l + pw - 18, botTop + botH + 14);

      // Panel Header Title (with duration & windowing quality status)
      const confirmKey = this.getCurrentDptWindowConfirmKey();
      const isConfirmed = confirmKey !== null && this.confirmedDptWindowKeys.has(confirmKey);
      const qLabel = isConfirmed ? '已人工确认' : formatQualityBadgeZh(p.win.quality ?? 'ok').label;
      const durNs = Math.max(0, (p.win.endTime - p.win.startTime) * 1e9);
      ctx.textAlign = 'left';
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.fillStyle = th.titleText;
      ctx.fillText(
        `${p.title} · E=${p.eDispUj.toFixed(2)} µJ · Δt=${durNs.toFixed(0)}ns · ${qLabel}`,
        ox + pad.l + 4,
        pad.t - 6
      );
    });
  }

  // ==================== Shared Coss(V) -> Eoss(V) Direct Controller ====================

  private bindSharedCossControls(): void {
    const sync = () => this.syncSharedCossCardUI();
    for (const id of [
      'focEossCurveModeSelect',
      'focConstCossPfInput',
      'focEossCurveInput',
      'focEossCurveJsonInput',
      'focEossCurveCsvInput',
      'focEossCsvKindSelect',
      'focEossCsvVoltageUnitSelect',
      'focEossCsvValueUnitSelect',
      'thermLossEossInput',
    ]) {
      const el = document.getElementById(id);
      el?.addEventListener('input', sync);
      el?.addEventListener('change', sync);
    }
  }

  private syncSharedCossCardUI(): void {
    const modeSel = document.getElementById('focEossCurveModeSelect') as HTMLSelectElement | null;
    const mode = (modeSel?.value || 'scalar') as SharedCossMode;

    document.getElementById('focConstCossWrap')?.classList.toggle('hidden', mode !== 'const_coss');
    document
      .getElementById('focEossPairsWrap')
      ?.classList.toggle('hidden', !(mode === 'custom_coss' || mode === 'custom_qoss' || mode === 'custom_eoss'));
    document.getElementById('focEossJsonWrap')?.classList.toggle('hidden', mode !== 'custom_json');
    document.getElementById('focEossCsvWrap')?.classList.toggle('hidden', mode !== 'custom_csv');

    const parseOptPos = (id: string): number | null => {
      const raw = (document.getElementById(id) as HTMLInputElement | null)?.value?.trim() || '';
      if (!raw) return null;
      const v = Number(raw);
      return Number.isFinite(v) && v > 0 ? v : null;
    };

    const snapVbus =
      this.lastUnifiedSnapshot?.highSide?.loss.vBusSteadyV ??
      this.lastUnifiedSnapshot?.lowSide?.loss.vBusSteadyV ??
      null;
    const refV =
      parseOptPos('slVbusOverrideInput') ??
      parseOptPos('dptVbusOverrideInput') ??
      (snapVbus !== null && Number.isFinite(snapVbus) && snapVbus > 0 ? snapVbus : null) ??
      48;

    const state: SharedCossState = {
      mode,
      constCossPf: parseOptPos('focConstCossPfInput'),
      inlinePairsText: (document.getElementById('focEossCurveInput') as HTMLInputElement | null)?.value || '',
      jsonText: (document.getElementById('focEossCurveJsonInput') as HTMLTextAreaElement | null)?.value || '',
      csvText: (document.getElementById('focEossCurveCsvInput') as HTMLTextAreaElement | null)?.value || '',
      csvKind: ((document.getElementById('focEossCsvKindSelect') as HTMLSelectElement | null)?.value || 'coss_pf') as SharedCossState['csvKind'],
      csvVoltageUnit: ((document.getElementById('focEossCsvVoltageUnitSelect') as HTMLSelectElement | null)?.value || 'V') as SharedCossState['csvVoltageUnit'],
      csvValueUnit: ((document.getElementById('focEossCsvValueUnitSelect') as HTMLSelectElement | null)?.value || 'pF') as SharedCossState['csvValueUnit'],
      scalarEossUj: parseOptPos('thermLossEossInput'),
    };

    const ev = evaluateSharedCossState(state, refV);
    this.lastSharedCossEval = ev;

    const tagEl = document.getElementById('sharedCossApproxTag');
    if (tagEl) {
      if (ev.isConstantApprox) {
        tagEl.textContent = '常电容近似';
        tagEl.classList.remove('hidden');
      } else {
        tagEl.textContent = '';
        tagEl.classList.add('hidden');
      }
    }
    const previewEl = document.getElementById('sharedCossLivePreview');
    if (previewEl) {
      previewEl.textContent = ev.error ? `⚠ ${ev.error}` : ev.summaryText;
      previewEl.title = ev.detailTooltip;
      previewEl.className = ev.error
        ? 'text-[10px] font-mono text-amber-300 tabular-nums'
        : 'text-[10px] font-mono text-sky-200 tabular-nums';
    }
    this.updateSharedCossCrossTabNotes(ev);
  }

  // ==================== Tab 4: 100% Real-Waveform Single-Leg Controller ====================

  private bindSingleLegRealControls(): void {
    const gateSel = document.getElementById('slGateSelect') as HTMLSelectElement | null;
    const vbusInp = document.getElementById('slVbusOverrideInput') as HTMLInputElement | null;
    const feInp = document.getElementById('slFeOverrideInput') as HTMLInputElement | null;
    const modInp = document.getElementById('slModOverrideInput') as HTMLInputElement | null;

    const markSingleLegStale = () => {
      this.lastFullRangeFingerprint = '';
      if (this.lastSlProfile) {
        this.setSlBadge('slVbusSourceBadge', this.slManualOverride.vbus ? '手动(待重算)' : '待重算', 'warn');
        const statusEl = document.getElementById('slDataStatusText');
        if (statusEl) {
          statusEl.textContent = '分析区间或参数已变更，请点击「开始计算」更新全区间损耗';
          statusEl.className = 'text-[10px] font-mono text-amber-300';
        }
      } else {
        this.refreshSingleLegIdleOrStatusUI();
      }
    };

    gateSel?.addEventListener('change', () => {
      this.getSharedAnalysisGate();
      markSingleLegStale();
    });

    vbusInp?.addEventListener('input', () => {
      this.slManualOverride.vbus = Boolean(vbusInp.value.trim());
      this.lastFullRangeFingerprint = '';
      this.syncSharedCossCardUI();
    });
    vbusInp?.addEventListener('change', () => {
      markSingleLegStale();
    });

    feInp?.addEventListener('input', () => {
      this.slManualOverride.fe = Boolean(feInp.value.trim());
      this.lastFullRangeFingerprint = '';
    });
    feInp?.addEventListener('change', () => {
      markSingleLegStale();
    });

    modInp?.addEventListener('input', () => {
      this.slManualOverride.mod = Boolean(modInp.value.trim());
    });
    modInp?.addEventListener('change', () => {
      markSingleLegStale();
    });

    document.getElementById('slRunCalcBtn')?.addEventListener('click', () => {
      this.slCalcEnabled = true;
      this.runSingleLegRealAnalysis(false);
    });

    document.getElementById('slResetOverridesBtn')?.addEventListener('click', () => {
      this.slManualOverride = { vbus: false, fe: false, mod: false };
      this.lastFullRangeFingerprint = '';
      if (vbusInp) vbusInp.value = '';
      if (feInp) feInp.value = '';
      if (modInp) modInp.value = '';
      markSingleLegStale();
      this.app.showToast('已清除单桥臂手动覆盖参数，点击「开始计算」按波形自动提取重算。', 'info');
    });

    document.querySelectorAll<HTMLButtonElement>('button[data-sl-chart-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.slChartView === 'breakdown' ? 'breakdown' : 'profile';
        this.slChartView = next;
        document.querySelectorAll<HTMLButtonElement>('button[data-sl-chart-view]').forEach((b) => {
          const active = b.dataset.slChartView === next;
          b.className = active
            ? 'px-2 py-0.5 rounded-xs bg-cyan-600 text-slate-950 font-semibold text-[11px] cursor-pointer'
            : 'px-2 py-0.5 rounded-xs text-fg-secondary hover:text-fg text-[11px] cursor-pointer';
        });
        this.drawSingleLegRealCanvas();
      });
    });
  }

  private setSlBadge(id: string, text: string, tone: 'muted' | 'auto' | 'manual' | 'warn'): void {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    const toneClass =
      tone === 'auto'
        ? 'wvp-alert-ok'
        : tone === 'manual'
          ? 'wvp-alert-warn'
          : tone === 'warn'
            ? 'wvp-alert-danger'
            : 'border-line bg-well text-fg-muted';
    el.className = `text-[9px] font-mono px-1 rounded-xs border shrink-0 ${toneClass}`;
  }

  private setSlStatusAlert(text: string, tone: 'idle' | 'ok' | 'warn' | 'error'): void {
    const el = document.getElementById('slStatusAlertBox');
    if (!el) return;
    el.textContent = text;
    const toneClass =
      tone === 'ok'
        ? 'wvp-alert-ok'
        : tone === 'warn'
          ? 'wvp-alert-warn'
          : tone === 'error'
            ? 'wvp-alert-danger'
            : 'bg-well border-line text-fg-secondary';
    el.className = `border px-2.5 py-2 rounded-sm font-mono text-[10px] ${toneClass}`;
  }

  private resetSingleLegKpisAndTable(tableMsg: string): void {
    const setText = (id: string, txt: string) => {
      const el = document.getElementById(id);
      if (el) el.textContent = txt;
    };
    setText('slKpiTotalW', '--');
    setText('slKpiBasisSub', '待计算');
    setText('slKpiHsW', '--');
    setText('slKpiHsSub', '--');
    setText('slKpiLsW', '--');
    setText('slKpiLsSub', '--');
    setText('slKpiTempLabel', '--');
    setText('slKpiTempSub', '--');
    setText('focUnifiedBasisText', '待计算');
    const tbody = document.getElementById('focUnifiedTableBody');
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="8" class="px-2 py-3 text-center text-fg-muted font-sans">${escapeHtml(tableMsg)}</td></tr>`;
    }
    this.lastSlProfile = null;
    this.drawSingleLegRealCanvas();
  }

  private refreshSingleLegIdleOrStatusUI(): void {
    const tab = this.app.getActiveTab();
    const regime = this.getSharedOperatingRegime();
    this.getSharedAnalysisGate();

    const iaCh = tab && this.globalChannelMap.ia ? tab.channels[this.globalChannelMap.ia] : null;
    if (iaCh) {
      this.setSlBadge('slIaStatusBadge', `IA: ${iaCh.name}`, 'auto');
    } else {
      this.setSlBadge('slIaStatusBadge', '未映射 IA', regime === 'foc_elec_cycle' ? 'warn' : 'muted');
    }

    const slWin = document.getElementById('slWindowModeReadout');
    if (slWin) {
      slWin.textContent = '功率尾部收敛';
    }

    if (!this.slCalcEnabled && !this.lastUnifiedSnapshot?.valid) {
      const modeZh = regime === 'foc_elec_cycle' ? 'FOC 变化占空比 · A 相（需映射 IA）' : '固定占空比 PWM';
      this.setSlStatusAlert(
        `单桥臂全区间功耗分析待运行（工况：${modeZh}，在 DPT 页切换）· 选择下方分析区间后，点击左侧「开始计算」。`,
        'idle'
      );
      if (!this.lastSlProfile) {
        this.resetSingleLegKpisAndTable('尚未运行单桥臂全区间功耗计算；请确认工况与分析区间后点击「开始计算」。');
      }
    } else if (this.lastUnifiedSnapshot?.valid) {
      this.syncSingleLegDisplayFromCachedSnapshot();
    }
  }

  private singleLegPowerReadout(snap: UnifiedThermalSnapshot, fmtW: (w: number) => string) {
    const modelPower = (side: typeof snap.highSide) => {
      const watts = side?.loss.pModelPlossTotalW;
      return side?.pLossDirectChannelId?.match(/^mos_(?:(?:min|typ|max)_)?p_heat_(?:hs|ls)$/)
        && watts != null && Number.isFinite(watts) ? watts : null;
    };
    const heatH = modelPower(snap.highSide), heatL = modelPower(snap.lowSide);
    const heatSum = (!snap.highSide || heatH !== null) && (!snap.lowSide || heatL !== null)
      ? (heatH ?? 0) + (heatL ?? 0) : null;
    const readout = (port: number, heat: number | null) => heat === null
      ? fmtW(port) : `发热 ${fmtW(heat)} · 端口 ${fmtW(port)}`;
    return { heatH, heatL, heatSum, readout };
  }

  private syncSingleLegDisplayFromCachedSnapshot(): void {
    const snap = this.lastUnifiedSnapshot;
    if (!snap || !snap.valid) return;
    if (!this.lastSlProfile) {
      this.lastSlProfile = buildRealCyclePowerProfile(snap, {
        filteredIaT: this.lastSlIaExtract?.filteredPreviewT,
        filteredIaV: this.lastSlIaExtract?.filteredPreviewV,
        elecFreqHz: this.lastSlIaExtract?.effectiveElecFreqHz ?? snap.elecCycleInfo.elecFreqHz,
      });
    }
    const setText = (id: string, txt: string) => {
      const el = document.getElementById(id);
      if (el) el.textContent = txt;
    };
    const multi = this.lastMultiTempResult;
    const fmtW = (w: number) => (Number.isFinite(w) ? `${w.toFixed(3)} W` : '--');
    const { heatH, heatL, heatSum, readout } = this.singleLegPowerReadout(snap, fmtW);
    setText('slKpiTotalW', readout(snap.combined.pTotalW, heatSum));
    setText('slKpiBasisSub', snap.averagingBasisLabel);

    if (snap.highSide) {
      const hl = snap.highSide.loss;
      setText('slKpiHsW', readout(hl.pTotalW, heatH));
      setText(
        'slKpiHsSub',
        hl.isPassiveBodyDiode
          ? `体二极管续流 ${hl.pFreewheelW.toFixed(2)} · 反向恢复 ${hl.pTurnOffW.toFixed(2)}W`
          : `导通 ${(hl.pCondW + hl.pFreewheelW).toFixed(2)} · 开通 ${hl.pTurnOnW.toFixed(2)} · 关断 ${hl.pTurnOffW.toFixed(2)}W`
      );
    } else {
      setText('slKpiHsW', '--');
      setText('slKpiHsSub', '未映射上管');
    }
    if (snap.lowSide) {
      const ll = snap.lowSide.loss;
      setText('slKpiLsW', readout(ll.pTotalW, heatL));
      setText(
        'slKpiLsSub',
        ll.isPassiveBodyDiode
          ? `体二极管续流 ${ll.pFreewheelW.toFixed(2)} · 反向恢复 ${ll.pTurnOffW.toFixed(2)}W`
          : `导通 ${(ll.pCondW + ll.pFreewheelW).toFixed(2)} · 开通 ${ll.pTurnOnW.toFixed(2)} · 关断 ${ll.pTurnOffW.toFixed(2)}W`
      );
    } else {
      setText('slKpiLsW', '--');
      setText('slKpiLsSub', '未映射下管');
    }

    if (multi && multi.hasMultiTemp) {
      const lowestLabel = multi.lowestTempC !== null ? `${multi.lowestTempC}°C (最低温)` : multi.steps[0]?.stepLabel || '最低温步进';
      setText('slKpiTempLabel', lowestLabel);
      setText('slKpiTempSub', `共 ${multi.steps.length} 温步进 → 损耗页看全温`);
    } else if (multi && multi.lowestTempC !== null) {
      setText('slKpiTempLabel', `${multi.lowestTempC}°C`);
      setText('slKpiTempSub', '单温波形');
    } else {
      setText('slKpiTempLabel', '单温波形');
      setText('slKpiTempSub', '未含温度步进标签');
    }

    const modeZh = this.slRegime === 'foc_elec_cycle' ? 'FOC 变化占空比 · A 相' : '固定占空比 PWM';
    this.setSlStatusAlert(
      `✓ 已复用同源实测功耗结果（${modeZh} · ${snap.averagingBasisLabel}）· 与「损耗」页保持同步，切换页面无需重复计算。`,
      'ok'
    );
    this.renderFocUnifiedSnapshotCard();
    this.drawSingleLegRealCanvas();
    this.syncLossInspectorFromUnifiedSnapshot();
  }

  private async runSingleLegRealAnalysis(silent: boolean): Promise<void> {
    const tab = this.app.getActiveTab();
    if (!tab || Object.keys(tab.channels).length === 0) {
      this.setSlStatusAlert('当前无已载入波形，请先导入 CSV / LTspice 波形文件。', 'warn');
      this.resetSingleLegKpisAndTable('请先导入实测或仿真波形文件。');
      return;
    }

    const regime = this.getSharedOperatingRegime();

    const hsReady = Boolean(
      this.globalChannelMap.vhgs &&
        this.globalChannelMap.vhds &&
        this.globalChannelMap.ihds &&
        tab.channels[this.globalChannelMap.vhgs] &&
        tab.channels[this.globalChannelMap.vhds] &&
        tab.channels[this.globalChannelMap.ihds]
    );
    const lsReady = Boolean(
      this.globalChannelMap.vlgs &&
        this.globalChannelMap.vlds &&
        this.globalChannelMap.ilds &&
        tab.channels[this.globalChannelMap.vlgs] &&
        tab.channels[this.globalChannelMap.vlds] &&
        tab.channels[this.globalChannelMap.ilds]
    );

    if (!hsReady && !lsReady) {
      this.setSlStatusAlert(
        '请至少在顶部「全局通道映射」中完成上管 (VHgs / VHds / IHds) 或下管 (VLgs / VLds / ILds) 三条通道映射。',
        'warn'
      );
      this.resetSingleLegKpisAndTable('尚未映射完整的单管或半桥 Vgs / Vds / Ids 通道。');
      if (!silent) this.app.showToast('请先映射至少一颗 MOS 的 Vgs / Vds / Ids 通道。', 'warn');
      return;
    }

    // Strict IA gate for FOC mode (never fabricate FOC from HS drain current)
    const iaCh = this.globalChannelMap.ia ? tab.channels[this.globalChannelMap.ia] : null;
    if (iaCh) {
      this.setSlBadge('slIaStatusBadge', `IA: ${iaCh.name}`, 'auto');
    } else {
      this.setSlBadge('slIaStatusBadge', '未映射 IA', 'warn');
    }
    if (regime === 'foc_elec_cycle' && !iaCh) {
      this.setSlStatusAlert(
        'FOC 变化占空比模式需要映射 A 相相电流 IA；未映射 IA 时拒绝使用单管漏极电流推算 FOC。请在顶部全局映射中指定 IA，或在 DPT 页将运行工况切换为「固定占空比 PWM」。',
        'error'
      );
      const diagEl = document.getElementById('slFilterDiagNote');
      if (diagEl) diagEl.textContent = '缺少 IA 通道：未执行电周期与调制度滤波识别。';
      this.resetSingleLegKpisAndTable('FOC 模式缺少 A 相电流 IA 映射，已拦截计算。');
      if (!silent) this.app.showToast('FOC 模式必须映射相电流 IA，已拦截误算。', 'warn');
      return;
    }

    const gate = this.getSharedAnalysisGate();
    if (gate === 'cursors' && !(tab.cursors.enabled && tab.cursors.x1 !== null && tab.cursors.x2 !== null)) {
      this.setSlStatusAlert('当前分析区间选择了「游标 X1–X2 选区」，但主示波器尚未启用 X1/X2 游标。请先在波形上放置 X1/X2 游标，或切换为「全长波形」。', 'warn');
      this.resetSingleLegKpisAndTable('请先启用示波器 X1–X2 游标或切换分析区间。');
      if (!silent) this.app.showToast('主示波器尚未启用 X1–X2 游标。', 'warn');
      return;
    }

    const refCh =
      (hsReady ? tab.channels[this.globalChannelMap.vhds] : null) ||
      (lsReady ? tab.channels[this.globalChannelMap.vlds] : null) ||
      Object.values(tab.channels)[0];
    const rng = refCh ? getChannelGateRange(tab, refCh, gate) : {};

    const vbusInp = document.getElementById('slVbusOverrideInput') as HTMLInputElement | null;
    const feInp = document.getElementById('slFeOverrideInput') as HTMLInputElement | null;
    const modInp = document.getElementById('slModOverrideInput') as HTMLInputElement | null;

    const parseOptPos = (el: HTMLInputElement | null, isManual: boolean): number | undefined => {
      if (!el || !isManual) return undefined;
      const raw = el.value.trim();
      if (!raw) return undefined;
      const v = Number(raw);
      return Number.isFinite(v) && v > 0 ? v : undefined;
    };

    const vBusManual = parseOptPos(vbusInp, this.slManualOverride.vbus);
    const feManual = regime === 'foc_elec_cycle' ? parseOptPos(feInp, this.slManualOverride.fe) : undefined;
    const modManual = regime === 'foc_elec_cycle' ? parseOptPos(modInp, this.slManualOverride.mod) : undefined;

    const deskewRaw = (document.getElementById('thermLossDeskewInput') as HTMLInputElement | null)?.value ||
      (document.getElementById('dptDeskewInput') as HTMLInputElement | null)?.value || '0';
    const deskewNs = Number.isFinite(parseFloat(deskewRaw)) ? parseFloat(deskewRaw) : 0;

    const fp = this.computeFullRangeFingerprint(tab, {
      gate,
      regime,
      deskewNs,
      vBusOverrideV: vBusManual,
      feOverrideHz: feManual,
      tStart: rng.tStart,
      tEnd: rng.tEnd,
    });

    // Step 1: Run unified multi-temperature FULL-RANGE real-waveform computation (shared with Loss Tab!)
    const snap = await this.computeAndDistributeUnifiedSnapshot({
      gate,
      deskewNs,
      vBusOverrideV: vBusManual,
      feOverrideHz: feManual,
      tStartOverride: rng.tStart,
      tEndOverride: rng.tEnd,
      operatingRegime: regime,
      fingerprint: fp,
    });

    if (!snap || !snap.valid) {
      const errText = snap?.errors?.[0] || '未能从所选波形区间识别出有效开关周期。';
      this.setSlStatusAlert(`计算未通过：${errText}`, 'error');
      this.resetSingleLegKpisAndTable(errText);
      if (!silent) this.app.showToast(`单桥臂实测计算失败：${errText}`, 'warn');
      return;
    }

    // Auto-select first pulse pair in the migrated Event Inspector so ON+OFF+P(t) is immediately visible
    if (this.lastWaveformLossResult && this.lastWaveformLossResult.events.length > 0 && this.selectedLossEventId === null) {
      const pairs = buildLossPulsePairs(this.lastWaveformLossResult.events);
      if (pairs.length > 0) {
        this.selectedLossEventId = pairs[0].primaryEventId;
        this.renderLossEventInspector();
      }
    }

    // Step 2: Real dual-gate dead-time (blank / '--' if either gate missing)
    const vhgsCh = this.globalChannelMap.vhgs ? tab.channels[this.globalChannelMap.vhgs] : null;
    const vlgsCh = this.globalChannelMap.vlgs ? tab.channels[this.globalChannelMap.vlgs] : null;
    const dtRes = extractDualGateDeadTime(vhgsCh, vlgsCh, rng.tStart, rng.tEnd);
    this.lastDualGateDeadTime = dtRes;

    // Step 3: Real FOC adaptive LPF extraction (IA -> Te/fe + bridge Vds -> m) ONLY in FOC mode
    const detectedFswHz = snap.highSide?.loss.detectedFswHz ?? snap.lowSide?.loss.detectedFswHz ?? null;
    const detectedVbusV =
      snap.highSide?.loss.vBusSteadyV ?? snap.lowSide?.loss.vBusSteadyV ?? null;
    let iaRes: PhaseCurrentExtractionResult | null = null;
    let modRes: ModulationDepthExtractionResult | null = null;

    if (this.slRegime === 'foc_elec_cycle' && iaCh) {
      iaRes = extractElectricalCycleFromPhaseCurrent(iaCh, {
        fswHz: detectedFswHz,
        tStart: rng.tStart,
        tEnd: rng.tEnd,
        feOverrideHz: feManual ?? null,
      });
      const vldsCh = this.globalChannelMap.vlds ? tab.channels[this.globalChannelMap.vlds] : null;
      const vhdsCh = this.globalChannelMap.vhds ? tab.channels[this.globalChannelMap.vhds] : null;
      modRes = extractModulationDepthFromBridge({
        vBusV: vBusManual ?? detectedVbusV,
        vldsCh,
        vhdsCh,
        feHz: iaRes.effectiveElecFreqHz ?? snap.elecCycleInfo.elecFreqHz,
        fswHz: detectedFswHz,
        tStart: rng.tStart,
        tEnd: rng.tEnd,
      });
    }
    this.lastSlIaExtract = iaRes;
    this.lastSlModExtract = modRes;

    // Step 4: Populate real extracted readouts (strictly blank / '--' when unavailable)
    if (vbusInp) {
      if (this.slManualOverride.vbus && vBusManual !== undefined) {
        this.setSlBadge('slVbusBadge', '手动', 'manual');
      } else if (detectedVbusV !== null && Number.isFinite(detectedVbusV) && detectedVbusV > 0) {
        vbusInp.value = detectedVbusV.toFixed(2);
        this.setSlBadge('slVbusBadge', '波形提取', 'auto');
      } else {
        vbusInp.value = '';
        this.setSlBadge('slVbusBadge', '空', 'muted');
      }
    }
    this.syncSharedCossCardUI();

    const setText = (id: string, txt: string) => {
      const el = document.getElementById(id);
      if (el) el.textContent = txt;
    };

    setText('slFswReadout', detectedFswHz ? `${(detectedFswHz / 1e3).toFixed(2)} kHz` : '--');

    const primarySide = snap.highSide ?? snap.lowSide;
    const dutyMean = primarySide?.tracking.dutyMean ?? null;
    if (primarySide && dutyMean !== null) {
      const tr = primarySide.tracking;
      if (tr.hasVariableDuty && tr.dutyMin !== null && tr.dutyMax !== null) {
        setText(
          'slDutyReadout',
          `${(tr.dutyMin * 100).toFixed(0)}%~${(tr.dutyMax * 100).toFixed(0)}% (均 ${(dutyMean * 100).toFixed(1)}%)`
        );
      } else {
        setText('slDutyReadout', `${(dutyMean * 100).toFixed(1)}%`);
      }
    } else {
      setText('slDutyReadout', '--');
    }

    if (this.slRegime === 'foc_elec_cycle') {
      if (iaRes && iaRes.iPhasePeakA !== null && iaRes.iPhaseRmsA !== null) {
        setText('slIaReadout', `峰值 ${iaRes.iPhasePeakA.toFixed(2)} A / RMS ${iaRes.iPhaseRmsA.toFixed(2)} A`);
      } else {
        setText('slIaReadout', '--');
      }
      if (feInp) {
        if (this.slManualOverride.fe && feManual !== undefined) {
          this.setSlBadge('slFeBadge', '手动', 'manual');
        } else if (iaRes?.autoElecFreqHz !== null && iaRes?.autoElecFreqHz !== undefined) {
          feInp.value = iaRes.autoElecFreqHz.toFixed(2);
          this.setSlBadge('slFeBadge', 'IA 滤波', 'auto');
        } else {
          feInp.value = '';
          this.setSlBadge('slFeBadge', '空', 'muted');
        }
      }
      if (modInp) {
        if (this.slManualOverride.mod && modManual !== undefined) {
          this.setSlBadge('slModBadge', '手动', 'manual');
        } else if (modRes?.detected && modRes.modDepthM !== null) {
          modInp.value = modRes.modDepthM.toFixed(3);
          this.setSlBadge('slModBadge', 'Vds 滤波', 'auto');
        } else {
          modInp.value = '';
          this.setSlBadge('slModBadge', '空', 'muted');
        }
      }
      const diagParts: string[] = [];
      if (iaRes?.note) diagParts.push(iaRes.note);
      if (modRes?.note) diagParts.push(modRes.note);
      setText('slFilterDiagNote', diagParts.join(' ｜ ') || '已完成 A 相滤波提取。');
    }

    // Step 5: Build 100% REAL per-PWM-cycle waveform power profile & render KPIs + Canvas
    this.lastSlProfile = buildRealCyclePowerProfile(snap, {
      filteredIaT: iaRes?.filteredPreviewT,
      filteredIaV: iaRes?.filteredPreviewV,
      elecFreqHz: iaRes?.effectiveElecFreqHz ?? snap.elecCycleInfo.elecFreqHz,
    });

    const multi = this.lastMultiTempResult;
    const fmtW = (w: number) => (Number.isFinite(w) ? `${w.toFixed(3)} W` : '--');
    const { heatH, heatL, heatSum, readout } = this.singleLegPowerReadout(snap, fmtW);
    setText('slKpiTotalW', readout(snap.combined.pTotalW, heatSum));
    setText('slKpiBasisSub', snap.averagingBasisLabel);

    if (snap.highSide) {
      const hl = snap.highSide.loss;
      setText('slKpiHsW', readout(hl.pTotalW, heatH));
      setText(
        'slKpiHsSub',
        hl.isPassiveBodyDiode
          ? `体二极管续流 ${hl.pFreewheelW.toFixed(2)} · 反向恢复 ${hl.pTurnOffW.toFixed(2)}W`
          : `导通 ${(hl.pCondW + hl.pFreewheelW).toFixed(2)} · 开通 ${hl.pTurnOnW.toFixed(2)} · 关断 ${hl.pTurnOffW.toFixed(2)}W`
      );
    } else {
      setText('slKpiHsW', '--');
      setText('slKpiHsSub', '未映射上管');
    }
    if (snap.lowSide) {
      const ll = snap.lowSide.loss;
      setText('slKpiLsW', readout(ll.pTotalW, heatL));
      setText(
        'slKpiLsSub',
        ll.isPassiveBodyDiode
          ? `体二极管续流 ${ll.pFreewheelW.toFixed(2)} · 反向恢复 ${ll.pTurnOffW.toFixed(2)}W`
          : `导通 ${(ll.pCondW + ll.pFreewheelW).toFixed(2)} · 开通 ${ll.pTurnOnW.toFixed(2)} · 关断 ${ll.pTurnOffW.toFixed(2)}W`
      );
    } else {
      setText('slKpiLsW', '--');
      setText('slKpiLsSub', '未映射下管');
    }

    if (multi && multi.hasMultiTemp) {
      const lowestLabel = multi.lowestTempC !== null ? `${multi.lowestTempC}°C (最低温)` : multi.steps[0]?.stepLabel || '最低温步进';
      setText('slKpiTempLabel', lowestLabel);
      setText('slKpiTempSub', `共 ${multi.steps.length} 温步进 → 损耗页看全温`);
    } else if (multi && multi.lowestTempC !== null) {
      setText('slKpiTempLabel', `${multi.lowestTempC}°C`);
      setText('slKpiTempSub', '单温波形');
    } else {
      setText('slKpiTempLabel', '单温波形');
      setText('slKpiTempSub', '未含温度步进标签');
    }

    const gateZh = gate === 'cursors' ? '游标 X1–X2 选区' : gate === 'view' ? '当前视窗' : '全长波形';
    const modeZh = this.slRegime === 'foc_elec_cycle' ? 'FOC 变化占空比 · A 相' : '固定占空比 PWM';
    this.setSlStatusAlert(
      `✓ 已完成实测功耗计算（${modeZh} · ${gateZh} · ${snap.averagingBasisLabel}）· 同源结果已同步至「损耗」页与 .lib 导出。`,
      'ok'
    );

    this.drawSingleLegRealCanvas();
    this.drawLossEventInspector();
    this.generateLossBreakdownTempLib(true);

    if (!silent) {
      this.app.showToast(
        `单桥臂全区间实测计算完成：总均功 ${snap.combined.pTotalW.toFixed(3)} W (${modeZh})，损耗页将直接复用该结果。`,
        'info'
      );
    }
  }

  private drawSingleLegRealCanvas(): void {
    const canvas = document.getElementById('slMainCanvas') as HTMLCanvasElement | null;
    if (!canvas) return;
    const prep = prepareHiDpiCanvas(canvas);
    if (!prep) return;
    const { ctx, w, h } = prep;
    const th = this.getCanvasTheme();
    ctx.fillStyle = th.bg;
    ctx.fillRect(0, 0, w, h);

    const titleEl = document.getElementById('slCanvasTitle');
    const profile = this.lastSlProfile;
    const snap = this.lastUnifiedSnapshot;

    if (!profile || !snap || !snap.valid || profile.points.length === 0) {
      if (titleEl) titleEl.textContent = '实测逐周期功耗曲线';
      ctx.fillStyle = th.emptyText;
      ctx.font = '11px "IBM Plex Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(
        this.slCalcEnabled
          ? '当前无有效实测功耗结果，请检查顶部通道映射或分析区间。'
          : '单桥臂功耗计算未开启 · 选择「固定占空比 PWM」或「FOC 变化占空比」后点击左侧「开始计算」。',
        w / 2,
        h / 2
      );
      return;
    }

    if (this.slChartView === 'breakdown') {
      if (titleEl) {
        titleEl.textContent = `实测分项均功对比（上管 / 下管 / 桥臂总功按类别并列）· ${snap.averagingBasisLabel}`;
      }
      const pad = { l: 56, r: 22, t: 30, b: 36 };
      const pw = Math.max(40, w - pad.l - pad.r);
      const ph = Math.max(40, h - pad.t - pad.b);

      const seriesDefs: Array<{
        label: string;
        color: string;
        cond: number;
        on: number;
        off: number;
        total: number;
        uncl: number;
      }> = [];
      if (snap.highSide) {
        const l = snap.highSide.loss;
        seriesDefs.push({
          label: '上管 HS',
          color: '#38bdf8',
          cond: Math.max(0, l.pCondW + l.pFreewheelW),
          on: Math.max(0, l.pTurnOnW),
          off: Math.max(0, l.pTurnOffW),
          total: Math.max(0, l.pTotalW),
          uncl: Math.max(0, l.pUnclassifiedW),
        });
      }
      if (snap.lowSide) {
        const l = snap.lowSide.loss;
        seriesDefs.push({
          label: l.isPassiveBodyDiode ? '下管 LS(续流)' : '下管 LS',
          color: '#fbbf24',
          cond: Math.max(0, l.pCondW + l.pFreewheelW),
          on: Math.max(0, l.pTurnOnW),
          off: Math.max(0, l.pTurnOffW),
          total: Math.max(0, l.pTotalW),
          uncl: Math.max(0, l.pUnclassifiedW),
        });
      }
      if (snap.highSide && snap.lowSide) {
        const c = snap.combined;
        seriesDefs.push({
          label: '桥臂合计',
          color: '#34d399',
          cond: Math.max(0, c.pCondW + c.pFreewheelW),
          on: Math.max(0, c.pTurnOnW),
          off: Math.max(0, c.pTurnOffW),
          total: Math.max(0, c.pTotalW),
          uncl: Math.max(0, c.pUnclassifiedW),
        });
      }

      const maxUncl = Math.max(0, ...seriesDefs.map((s) => s.uncl));
      const maxTotal = Math.max(0.01, ...seriesDefs.map((s) => s.total));
      const hasPassiveFw = Boolean(snap.highSide?.loss.pFreewheelW || snap.lowSide?.loss.pFreewheelW);
      const categories: Array<{ key: 'cond' | 'on' | 'off' | 'total' | 'uncl'; label: string }> = [
        { key: 'cond', label: hasPassiveFw ? '导通/续流' : '导通损耗' },
        { key: 'on', label: '开通+续流' },
        { key: 'off', label: hasPassiveFw ? '关断/反恢复' : '关断+续流' },
        { key: 'total', label: '总均功' },
      ];
      if (maxUncl > maxTotal * 0.02) {
        categories.splice(3, 0, { key: 'uncl', label: '未分类' });
      }

      const maxVal =
        Math.max(
          0.01,
          ...categories.flatMap((cat) => seriesDefs.map((s) => s[cat.key]))
        ) * 1.22;

      ctx.strokeStyle = th.grid;
      ctx.lineWidth = 1;
      for (let i = 0; i <= 4; i++) {
        const y = pad.t + (ph * i) / 4;
        ctx.beginPath();
        ctx.moveTo(pad.l, y);
        ctx.lineTo(pad.l + pw, y);
        ctx.stroke();
        ctx.fillStyle = th.axisText;
        ctx.font = '9.5px "JetBrains Mono", monospace';
        ctx.textAlign = 'right';
        ctx.fillText(`${(maxVal * (1 - i / 4)).toFixed(2)}W`, pad.l - 6, y + 3);
      }
      ctx.strokeStyle = th.frame;
      ctx.strokeRect(pad.l, pad.t, pw, ph);

      // Dynamic legend measured with ctx.measureText() so labels never overlap
      let lx = pad.l;
      ctx.font = '10px "IBM Plex Sans", "JetBrains Mono", sans-serif';
      ctx.textAlign = 'left';
      for (const s of seriesDefs) {
        ctx.fillStyle = s.color;
        ctx.fillRect(lx, 9, 10, 10);
        ctx.fillStyle = th.titleText;
        ctx.fillText(s.label, lx + 14, 18);
        lx += Math.ceil(ctx.measureText(s.label).width) + 28;
      }

      const groupW = pw / Math.max(1, categories.length);
      const nSer = Math.max(1, seriesDefs.length);
      const innerGap = 8;
      const maxGroupSpan = Math.min(groupW * 0.84, nSer * 42 + (nSer - 1) * innerGap);
      const barW = Math.max(12, Math.min(36, (maxGroupSpan - (nSer - 1) * innerGap) / nSer));
      const actualSpan = nSer * barW + (nSer - 1) * innerGap;

      categories.forEach((cat, cIdx) => {
        const gxCenter = pad.l + groupW * (cIdx + 0.5);
        const startX = gxCenter - actualSpan / 2;

        seriesDefs.forEach((ser, sIdx) => {
          const val = ser[cat.key];
          const bx = startX + sIdx * (barW + innerGap);
          const bh = Math.max(val > 0 ? 2 : 0, (val / maxVal) * ph);
          const by = pad.t + ph - bh;
          ctx.fillStyle = ser.color;
          ctx.fillRect(bx, by, barW, bh);

          ctx.fillStyle = th.titleText;
          ctx.font = '9px "JetBrains Mono", monospace';
          ctx.textAlign = 'center';
          const valTxt = val >= 100 ? val.toFixed(1) : val >= 10 ? val.toFixed(2) : val.toFixed(3);
          ctx.fillText(valTxt, bx + barW / 2, Math.max(pad.t + 10, by - 4));
        });

        ctx.fillStyle = th.axisText;
        ctx.font = '10px "IBM Plex Sans", "JetBrains Mono", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(cat.label, gxCenter, pad.t + ph + 18);
      });
      return;
    }

    // View: Real per-PWM-cycle waveform power profile (zero synthetic curves!)
    const pts = profile.points;
    const isFoc = profile.mode === 'foc_elec_cycle';
    if (titleEl) {
      titleEl.textContent = isFoc
        ? `A 相实测逐 PWM 周期功耗曲线（共 ${pts.length} 段实测积分${profile.hasPhaseCurrentOverlay ? ' · 虚线为滤波 IA' : ''}）`
        : `固定占空比实测逐周期功耗曲线（共 ${pts.length} 段实测积分）`;
    }

    const pad = { l: 54, r: profile.hasPhaseCurrentOverlay ? 52 : 20, t: 26, b: 32 };
    const pw = Math.max(40, w - pad.l - pad.r);
    const ph = Math.max(40, h - pad.t - pad.b);

    let pMax = 0.01;
    let pMin = 0;
    for (const pt of pts) {
      pMax = Math.max(pMax, pt.pLegTotalW, pt.pHighTotalW, pt.pLowTotalW);
      pMin = Math.min(pMin, pt.pLegTotalW, pt.pHighTotalW, pt.pLowTotalW);
    }
    const yTop = pMax * 1.16;
    const yBot = pMin < 0 ? pMin * 1.15 : 0;
    const ySpan = Math.max(1e-6, yTop - yBot);
    const toY = (val: number) => pad.t + ph * (1 - (val - yBot) / ySpan);
    const tSpan = Math.max(1e-9, profile.tEnd - profile.tStart);
    const toX = (t: number) => pad.l + ((t - profile.tStart) / tSpan) * pw;

    // Grid & Y-axis (Power W)
    ctx.strokeStyle = th.grid;
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const y = pad.t + (ph * i) / 4;
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(pad.l + pw, y);
      ctx.stroke();
      const val = yTop - (ySpan * i) / 4;
      ctx.fillStyle = th.axisText;
      ctx.font = '9.5px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      ctx.fillText(`${val.toFixed(2)}W`, pad.l - 5, y + 3);
    }
    ctx.strokeStyle = th.frame;
    ctx.strokeRect(pad.l, pad.t, pw, ph);

    // Subtle real per-bin bars for total leg power
    const barFill =
      profile.hasLowSide && !profile.hasHighSide
        ? 'rgba(52, 211, 153, 0.16)'
        : 'rgba(56, 189, 248, 0.14)';
    for (const pt of pts) {
      const x0 = toX(pt.tStart);
      const x1 = toX(pt.tEnd);
      const bw = Math.max(1.5, x1 - x0 - 1);
      const y0 = toY(Math.max(0, pt.pLegTotalW));
      const yBase = toY(0);
      ctx.fillStyle = barFill;
      ctx.fillRect(x0 + 0.5, Math.min(y0, yBase), bw, Math.abs(yBase - y0));
    }

    const drawSeries = (getter: (pt: (typeof pts)[number]) => number, color: string, width: number) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      if (pts.length === 1) {
        const y = toY(getter(pts[0]));
        const x0 = toX(pts[0].tStart);
        const x1 = toX(pts[0].tEnd);
        ctx.moveTo(x0, y);
        ctx.lineTo(x1, y);
        ctx.stroke();
        const xm = toX(pts[0].tMid);
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(xm, y, 3.2, 0, Math.PI * 2);
        ctx.fill();
        return;
      }
      pts.forEach((pt, idx) => {
        const x = toX(pt.tMid);
        const y = toY(getter(pt));
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
      if (pts.length <= 32) {
        ctx.fillStyle = color;
        for (const pt of pts) {
          ctx.beginPath();
          ctx.arc(toX(pt.tMid), toY(getter(pt)), 2.2, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    };

    const drawMeanRefLine = (meanW: number, color: string, tag: string) => {
      if (!Number.isFinite(meanW)) return;
      const y = toY(meanW);
      if (y < pad.t || y > pad.t + ph) return;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.globalAlpha = 0.65;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(pad.l + pw, y);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.fillStyle = color;
      ctx.font = '9px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      const valTxt = meanW >= 100 ? meanW.toFixed(1) : meanW >= 10 ? meanW.toFixed(2) : meanW.toFixed(3);
      ctx.fillText(`${tag}均功 ${valTxt}W`, pad.l + pw - 4, Math.max(pad.t + 10, y - 3));
      ctx.restore();
    };

    if (profile.hasHighSide) drawSeries((pt) => pt.pHighTotalW, '#38bdf8', 2);
    if (profile.hasLowSide) drawSeries((pt) => pt.pLowTotalW, '#34d399', 2);
    if (profile.hasHighSide && profile.hasLowSide) {
      drawSeries((pt) => pt.pLegTotalW, '#fbbf24', 1.6);
      drawMeanRefLine(snap.combined.pTotalW, '#fbbf24', '总');
    } else if (profile.hasHighSide && snap.highSide) {
      drawMeanRefLine(snap.highSide.loss.pTotalW, '#38bdf8', 'HS ');
    } else if (profile.hasLowSide && snap.lowSide) {
      drawMeanRefLine(snap.lowSide.loss.pTotalW, '#34d399', 'LS ');
    }

    // Optional filtered IA overlay on right Y-axis (FOC mode)
    if (profile.hasPhaseCurrentOverlay) {
      const iaVals = pts.map((p) => p.iPhaseFilteredA).filter((v): v is number => v !== null && Number.isFinite(v));
      const iAbsMax = Math.max(0.5, ...iaVals.map((v) => Math.abs(v))) * 1.15;
      const toIy = (iVal: number) => pad.t + ph * (0.5 - (iVal / (2 * iAbsMax)));
      ctx.save();
      ctx.strokeStyle = '#c084fc';
      ctx.lineWidth = 1.4;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      let started = false;
      for (const pt of pts) {
        if (pt.iPhaseFilteredA === null) continue;
        const x = toX(pt.tMid);
        const y = toIy(pt.iPhaseFilteredA);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = '#d8b4fe';
      ctx.font = '9.5px "JetBrains Mono", monospace';
      ctx.textAlign = 'left';
      ctx.fillText(`+${iAbsMax.toFixed(1)}A`, pad.l + pw + 5, pad.t + 9);
      ctx.fillText('0A', pad.l + pw + 5, pad.t + ph * 0.5 + 3);
      ctx.fillText(`-${iAbsMax.toFixed(1)}A`, pad.l + pw + 5, pad.t + ph);
    }

    // Legend top bar (measured dynamically so Chinese labels never overlap)
    let lx = pad.l;
    const legends: Array<{ label: string; color: string }> = [];
    if (profile.hasHighSide) legends.push({ label: '上管 HS (W)', color: '#38bdf8' });
    if (profile.hasLowSide) {
      legends.push({
        label: snap.lowSide?.loss.isPassiveBodyDiode ? '下管 LS(续流) (W)' : '下管 LS (W)',
        color: '#34d399',
      });
    }
    if (profile.hasHighSide && profile.hasLowSide) legends.push({ label: '桥臂合计 (W)', color: '#fbbf24' });
    if (profile.hasPhaseCurrentOverlay) legends.push({ label: '滤波 IA (右轴)', color: '#c084fc' });
    ctx.font = '9.5px "IBM Plex Sans", "JetBrains Mono", sans-serif';
    ctx.textAlign = 'left';
    for (const lg of legends) {
      ctx.fillStyle = lg.color;
      ctx.fillRect(lx, 9, 10, 3);
      ctx.fillStyle = th.titleText;
      ctx.fillText(lg.label, lx + 14, 14);
      lx += Math.ceil(ctx.measureText(lg.label).width) + 26;
    }

    // X-axis labels (time or electrical angle)
    ctx.fillStyle = th.axisText;
    ctx.font = '9.5px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    for (let i = 0; i <= 4; i++) {
      const frac = i / 4;
      const x = pad.l + pw * frac;
      const t = profile.tStart + tSpan * frac;
      const label =
        isFoc && profile.elecFreqHz && profile.elecFreqHz > 0
          ? `${((t - profile.tStart) * profile.elecFreqHz * 360).toFixed(0)}°`
          : formatEng(t, 's', 3);
      ctx.fillText(label, x, pad.t + ph + 16);
    }
  }

  // ==================== Multi-Temp Lowest-Temp Notice & Tab 2 Summary + Chart ====================

  private updateLowestTempNotices(): void {
    const multi = this.lastMultiTempResult;
    const dptNotice = document.getElementById('dptLowestTempNotice');
    const slNotice = document.getElementById('slLowestTempNotice');
    if (!multi || !multi.hasMultiTemp || multi.steps.length < 2) {
      dptNotice?.classList.add('hidden');
      slNotice?.classList.add('hidden');
      return;
    }
    const labels = multi.steps.map((s) => s.stepLabel).join(' / ');
    const lowLabel = multi.steps[0]?.stepLabel || (multi.lowestTempC !== null ? `${multi.lowestTempC}°C` : '最低温');
    const msg = `检测到 ${multi.steps.length} 个温度步进（${labels}）；本页仅展示最低温度 ${lowLabel}，全部温度分项已汇总至「损耗」页并用于导出 .lib。`;
    for (const el of [dptNotice, slNotice]) {
      if (!el) continue;
      el.textContent = msg;
      el.classList.remove('hidden');
    }
  }

  private renderLossMultiTempSummaryCard(): void {
    const tbody = document.getElementById('thermLossMultiTempTableBody');
    const badge = document.getElementById('thermLossMultiTempBadge');
    const chartWrap = document.getElementById('thermLossMultiTempChartWrap');
    const pGrid = document.getElementById('thermLossMultiTempPGrid');
    const hsWrap = document.getElementById('thermLossMultiTempHsWrap');
    const lsWrap = document.getElementById('thermLossMultiTempLsWrap');
    if (!tbody) return;

    const multi = this.lastMultiTempResult;
    if (!multi || multi.steps.length === 0) {
      if (badge) {
        badge.textContent = '待计算';
        badge.className = 'text-[10px] font-mono text-fg-muted';
      }
      tbody.innerHTML =
        '<tr><td colspan="8" class="px-2 py-3 text-center text-fg-muted font-sans">运行单桥臂、DPT 或点击「同步 / 计算多温损耗与 .lib」后，将在此列出各温度点分项功耗与实测 Rds(on)。</td></tr>';
      chartWrap?.classList.add('hidden');
      return;
    }

    const steps = multi.steps;
    if (badge) {
      badge.textContent =
        steps.length >= 2
          ? `共 ${steps.length} 个温度步进 (${steps[0].stepLabel} ~ ${steps[steps.length - 1].stepLabel})`
          : `单温点 (${steps[0].stepLabel})`;
      badge.className = 'text-[10px] font-mono text-emerald-300';
    }

    const fmtW = (w: number) => (Number.isFinite(w) ? w.toFixed(3) : '--');
    const fmtRds = (r: number | null) => (r !== null && Number.isFinite(r) ? r.toFixed(2) : '--');
    const rows: string[] = [];
    for (const st of steps) {
      const hasHs = Boolean(st.snapshot.highSide);
      const hasLs = Boolean(st.snapshot.lowSide);
      if (hasHs) {
        const hsCond =
          st.pHighFreewheelW > 1e-4
            ? `${fmtW(st.pHighCondW + st.pHighFreewheelW)} <span class="text-[9px] text-amber-300/90">(续流)</span>`
            : fmtW(st.pHighCondW);
        rows.push(
          `<tr>
            <td class="px-2 py-1 font-semibold text-amber-200">${escapeHtml(st.stepLabel)}</td>
            <td class="px-2 py-1 text-cyan-300">上管 HS</td>
            <td class="px-2 py-1 text-right">${hsCond}</td>
            <td class="px-2 py-1 text-right text-emerald-300">${fmtW(st.pHighTurnOnW)}</td>
            <td class="px-2 py-1 text-right text-rose-300">${fmtW(st.pHighTurnOffW)}</td>
            <td class="px-2 py-1 text-right text-amber-300">${fmtW(st.pHighUnclassifiedW)}</td>
            <td class="px-2 py-1 text-right font-semibold text-fg">${fmtW(st.pHighTotalW)}</td>
            <td class="px-2 py-1 text-right text-sky-300">${fmtRds(st.rdsOnHighMohm)}</td>
          </tr>`
        );
      }
      if (hasLs) {
        const lsPassive = Boolean(st.snapshot.lowSide?.loss.isPassiveBodyDiode);
        const lsCond =
          st.pLowFreewheelW > 1e-4
            ? `${fmtW(st.pLowCondW + st.pLowFreewheelW)} <span class="text-[9px] text-amber-300/90">(续流)</span>`
            : fmtW(st.pLowCondW);
        rows.push(
          `<tr>
            <td class="px-2 py-1 font-semibold text-amber-200">${hasHs ? '' : escapeHtml(st.stepLabel)}</td>
            <td class="px-2 py-1 text-emerald-300">${lsPassive ? '下管 LS (体二极管)' : '下管 LS'}</td>
            <td class="px-2 py-1 text-right">${lsCond}</td>
            <td class="px-2 py-1 text-right text-emerald-300">${fmtW(st.pLowTurnOnW)}</td>
            <td class="px-2 py-1 text-right text-rose-300">${fmtW(st.pLowTurnOffW)}</td>
            <td class="px-2 py-1 text-right text-amber-300">${fmtW(st.pLowUnclassifiedW)}</td>
            <td class="px-2 py-1 text-right font-semibold text-fg">${fmtW(st.pLowTotalW)}</td>
            <td class="px-2 py-1 text-right text-sky-300">${fmtRds(st.rdsOnLowMohm)}</td>
          </tr>`
        );
      }
      if (hasHs && hasLs) {
        rows.push(
          `<tr class="bg-panel/60">
            <td class="px-2 py-1 text-fg-muted"></td>
            <td class="px-2 py-1 font-semibold text-fg">桥臂合计</td>
            <td class="px-2 py-1 text-right font-semibold">${fmtW(st.pHighCondW + st.pHighFreewheelW + st.pLowCondW + st.pLowFreewheelW)}</td>
            <td class="px-2 py-1 text-right text-emerald-300 font-semibold">${fmtW(st.pHighTurnOnW + st.pLowTurnOnW)}</td>
            <td class="px-2 py-1 text-right text-rose-300 font-semibold">${fmtW(st.pHighTurnOffW + st.pLowTurnOffW)}</td>
            <td class="px-2 py-1 text-right text-amber-300 font-semibold">${fmtW(st.pHighUnclassifiedW + st.pLowUnclassifiedW)}</td>
            <td class="px-2 py-1 text-right font-semibold text-cyan-200">${fmtW(st.pCombinedTotalW)}</td>
            <td class="px-2 py-1 text-right text-fg-muted">--</td>
          </tr>`
        );
      }
    }
    tbody.innerHTML = rows.join('');

    const hasHsAny = steps.some((s) => Boolean(s.snapshot.highSide));
    const hasLsAny = steps.some((s) => Boolean(s.snapshot.lowSide));
    chartWrap?.classList.remove('hidden');
    hsWrap?.classList.toggle('hidden', !hasHsAny);
    lsWrap?.classList.toggle('hidden', !hasLsAny);
    if (pGrid) {
      pGrid.classList.toggle('md:grid-cols-2', hasHsAny && hasLsAny);
    }
    requestAnimationFrame(() => {
      this.drawLossMultiTempCanvas();
      this.drawLossRdsTempCanvas();
    });
  }

  private drawSingleSidePowerVsTempCanvas(
    canvasId: string,
    steps: MultiTempUnifiedStepRow[],
    getter: (s: MultiTempUnifiedStepRow) => number,
    color: string,
    sideName: string
  ): void {
    const canvas = document.getElementById(canvasId) as HTMLCanvasElement | null;
    if (!canvas || steps.length === 0) return;
    const prep = prepareHiDpiCanvas(canvas);
    if (!prep) return;
    const { ctx, w, h } = prep;
    const th = this.getCanvasTheme();
    ctx.fillStyle = th.bg;
    ctx.fillRect(0, 0, w, h);

    const pad = { l: 54, r: 20, t: 22, b: 28 };
    const pw = Math.max(40, w - pad.l - pad.r);
    const ph = Math.max(30, h - pad.t - pad.b);

    const xs = steps.map((s, i) => s.tjC ?? i);
    const ys = steps.map((s) => Math.max(0, getter(s)));
    const xMin = Math.min(...xs);
    const xMax = Math.max(...xs);
    const xSpan = Math.max(1e-6, xMax - xMin);
    const pMaxRaw = Math.max(0.01, ...ys);
    const pMin = 0;
    const pMax = pMaxRaw * 1.22;

    const innerPadX = Math.max(20, pw * 0.08);
    const toX = (x: number) =>
      steps.length === 1
        ? pad.l + pw * 0.5
        : pad.l + innerPadX + ((x - xMin) / xSpan) * Math.max(10, pw - 2 * innerPadX);
    const toY = (p: number) => pad.t + ph * (1 - (p - pMin) / Math.max(1e-9, pMax - pMin));

    ctx.strokeStyle = th.grid;
    ctx.lineWidth = 1;
    for (let i = 0; i <= 3; i++) {
      const y = pad.t + (ph * i) / 3;
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(pad.l + pw, y);
      ctx.stroke();
      ctx.fillStyle = th.axisText;
      ctx.font = '9px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      const val = pMax - ((pMax - pMin) * i) / 3;
      ctx.fillText(`${val >= 100 ? val.toFixed(0) : val.toFixed(2)}W`, pad.l - 5, y + 3);
    }
    ctx.strokeStyle = th.frame;
    ctx.strokeRect(pad.l, pad.t, pw, ph);

    if (steps.length >= 2) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      steps.forEach((_s, i) => {
        const cx = toX(xs[i]);
        const cy = toY(ys[i]);
        if (i === 0) ctx.moveTo(cx, cy);
        else ctx.lineTo(cx, cy);
      });
      ctx.stroke();
    }

    ctx.font = '9px "JetBrains Mono", monospace';
    steps.forEach((s, i) => {
      const cx = toX(xs[i]);
      const cy = toY(ys[i]);
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(cx, cy, 3.8, 0, Math.PI * 2);
      ctx.fill();

      ctx.textAlign = 'center';
      ctx.fillStyle = th.titleText;
      ctx.fillText(`${ys[i].toFixed(2)}W`, cx, Math.max(pad.t + 10, cy - 7));

      ctx.fillStyle = th.axisText;
      ctx.fillText(s.stepLabel, cx, pad.t + ph + 16);
    });

    ctx.textAlign = 'left';
    ctx.fillStyle = th.axisText;
    ctx.font = '9px "JetBrains Mono", monospace';
    const note =
      steps.length >= 2
        ? `${sideName}: ${ys[0].toFixed(2)}W → ${ys[ys.length - 1].toFixed(2)}W`
        : `${sideName} 单温点: ${ys[0].toFixed(2)}W（导入多温步进波形后显示完整曲线）`;
    ctx.fillText(note, pad.l + 4, pad.t - 7);
  }

  private drawLossMultiTempCanvas(): void {
    const multi = this.lastMultiTempResult;
    if (!multi || multi.steps.length === 0) return;
    const hsSteps = multi.steps.filter((s) => Boolean(s.snapshot.highSide));
    const lsSteps = multi.steps.filter((s) => Boolean(s.snapshot.lowSide));
    if (hsSteps.length > 0) {
      this.drawSingleSidePowerVsTempCanvas(
        'thermLossMultiTempHsCanvas',
        hsSteps,
        (s) => s.pHighTotalW,
        '#38bdf8',
        '上管 HS 总均功'
      );
    }
    if (lsSteps.length > 0) {
      this.drawSingleSidePowerVsTempCanvas(
        'thermLossMultiTempLsCanvas',
        lsSteps,
        (s) => s.pLowTotalW,
        '#34d399',
        '下管 LS 总均功'
      );
    }
  }

  private drawLossRdsTempCanvas(): void {
    const canvas = document.getElementById('thermLossRdsTempCanvas') as HTMLCanvasElement | null;
    const summaryEl = document.getElementById('thermLossRdsTempSummary');
    const multi = this.lastMultiTempResult;
    if (!canvas || !multi || multi.steps.length === 0) return;

    const tAmbRaw = parseFloat((document.getElementById('thermLossTambInput') as HTMLInputElement | null)?.value || '25');
    const baseTjC = Number.isFinite(tAmbRaw) ? tAmbRaw : 25;
    const fit = fitMeasuredRdsOnVsTemp(multi.steps, baseTjC);
    if (summaryEl) {
      const allCount = fit.highPoints.length + fit.lowPoints.length;
      if (allCount === 0) {
        summaryEl.textContent = '未检测到足够稳态导通样本（需 Vgs 导通稳态且 |Ids| > 0.5 A）';
      } else {
        const parts: string[] = [];
        if (fit.rds25Mohm !== null) parts.push(`拟合 Rds(25°C) = ${fit.rds25Mohm.toFixed(2)} mΩ`);
        if (fit.alphaPctPerC !== null) parts.push(`温漂 α = ${fit.alphaPctPerC.toFixed(3)} %/°C`);
        if (fit.highPoints.length === 1 && fit.lowPoints.length <= 1 && fit.rds25Mohm === null) {
          parts.push(`单温实测 (${fit.highPoints[0].label}) HS=${fit.highPoints[0].rdsMohm.toFixed(2)} mΩ`);
          if (fit.lowPoints[0]) parts.push(`LS=${fit.lowPoints[0].rdsMohm.toFixed(2)} mΩ`);
        } else if (fit.lowPoints.length === 1 && fit.highPoints.length === 0 && fit.rds25Mohm === null) {
          parts.push(`单温实测 (${fit.lowPoints[0].label}) LS=${fit.lowPoints[0].rdsMohm.toFixed(2)} mΩ`);
        }
        if (fit.hsLsMaxDiffPct !== null) {
          parts.push(`HS/LS 最大偏差 ${fit.hsLsMaxDiffPct.toFixed(1)}%`);
        }
        summaryEl.textContent = parts.join(' · ') || '已完成稳态导通 Rds(on) 提取';
      }
    }

    const prep = prepareHiDpiCanvas(canvas);
    if (!prep) return;
    const { ctx, w, h } = prep;
    const th = this.getCanvasTheme();
    ctx.fillStyle = th.bg;
    ctx.fillRect(0, 0, w, h);

    const allPts = [...fit.highPoints, ...fit.lowPoints];
    if (allPts.length === 0) {
      ctx.fillStyle = th.emptyText;
      ctx.font = '11px "IBM Plex Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('未能从稳态导通段提取到有效 Rds(on)（需包含 Vgs 导通稳态且 |Ids| > 0.5 A）', w / 2, h / 2);
      return;
    }

    const pad = { l: 58, r: 22, t: 20, b: 28 };
    const pw = Math.max(40, w - pad.l - pad.r);
    const ph = Math.max(30, h - pad.t - pad.b);

    const xs = allPts.map((p) => p.tjC);
    const ys = allPts.map((p) => p.rdsMohm);
    const xMin = Math.min(...xs);
    const xMax = Math.max(...xs);
    const singleX = Math.abs(xMax - xMin) < 1e-6;
    const xSpan = Math.max(1e-6, xMax - xMin);

    const yMinRaw = Math.min(...ys);
    const yMaxRaw = Math.max(...ys);
    const yPad = Math.max(0.5, (yMaxRaw - yMinRaw) * 0.25, yMaxRaw * 0.12);
    const yMin = Math.max(0, yMinRaw - yPad);
    const yMax = yMaxRaw + yPad;
    const ySpan = Math.max(1e-6, yMax - yMin);

    const innerPadX = Math.max(22, pw * 0.07);
    const toX = (x: number) =>
      singleX
        ? pad.l + pw * 0.5
        : pad.l + innerPadX + ((x - xMin) / xSpan) * Math.max(10, pw - 2 * innerPadX);
    const toY = (r: number) => pad.t + ph * (1 - (r - yMin) / ySpan);

    // Horizontal grid + Y ticks (mΩ)
    ctx.strokeStyle = th.grid;
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const y = pad.t + (ph * i) / 4;
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(pad.l + pw, y);
      ctx.stroke();
      ctx.fillStyle = th.axisText;
      ctx.font = '9px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      const val = yMax - (ySpan * i) / 4;
      ctx.fillText(`${val.toFixed(2)}mΩ`, pad.l - 5, y + 3);
    }
    ctx.strokeStyle = th.frame;
    ctx.strokeRect(pad.l, pad.t, pw, ph);

    // Linear fit line across temperature span
    if (
      !singleX &&
      fit.slopeMohmPerC !== null &&
      fit.intercept0Mohm !== null
    ) {
      const y0 = fit.intercept0Mohm + fit.slopeMohmPerC * xMin;
      const y1 = fit.intercept0Mohm + fit.slopeMohmPerC * xMax;
      ctx.save();
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 1.6;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(toX(xMin), toY(y0));
      ctx.lineTo(toX(xMax), toY(y1));
      ctx.stroke();
      ctx.restore();
    }

    // HS curve + circle markers
    if (fit.highPoints.length >= 2) {
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      fit.highPoints.forEach((p, i) => {
        const cx = toX(p.tjC);
        const cy = toY(p.rdsMohm);
        if (i === 0) ctx.moveTo(cx, cy);
        else ctx.lineTo(cx, cy);
      });
      ctx.stroke();
    }
    ctx.fillStyle = '#38bdf8';
    for (const p of fit.highPoints) {
      const cx = toX(p.tjC);
      const cy = toY(p.rdsMohm);
      ctx.beginPath();
      ctx.arc(cx, cy, 4, 0, Math.PI * 2);
      ctx.fill();
    }

    // LS curve + diamond markers
    if (fit.lowPoints.length >= 2) {
      ctx.strokeStyle = '#34d399';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      fit.lowPoints.forEach((p, i) => {
        const cx = toX(p.tjC);
        const cy = toY(p.rdsMohm);
        if (i === 0) ctx.moveTo(cx, cy);
        else ctx.lineTo(cx, cy);
      });
      ctx.stroke();
    }
    ctx.fillStyle = '#34d399';
    for (const p of fit.lowPoints) {
      const cx = toX(p.tjC);
      const cy = toY(p.rdsMohm);
      const r = 4.5;
      ctx.beginPath();
      ctx.moveTo(cx, cy - r);
      ctx.lineTo(cx + r, cy);
      ctx.lineTo(cx, cy + r);
      ctx.lineTo(cx - r, cy);
      ctx.closePath();
      ctx.fill();
    }

    // X-axis labels (unique temperatures)
    const seenX = new Set<string>();
    ctx.font = '9px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    for (const p of allPts) {
      const key = p.tjC.toFixed(2);
      if (seenX.has(key)) continue;
      seenX.add(key);
      ctx.fillStyle = th.axisText;
      const xText = singleX ? `${p.tjC.toFixed(0)}°C (单温基准)` : p.label;
      ctx.fillText(xText, toX(p.tjC), pad.t + ph + 16);
    }

    // Data value labels for single-point or compact multi-point sets (non-overlapping HS/LS)
    if (seenX.size <= 8) {
      ctx.font = '9px "JetBrains Mono", monospace';
      for (const p of fit.highPoints) {
        const cx = toX(p.tjC);
        const cy = toY(p.rdsMohm);
        ctx.fillStyle = '#38bdf8';
        ctx.textAlign = singleX ? 'right' : 'center';
        ctx.fillText(
          singleX ? `HS ${p.rdsMohm.toFixed(2)} mΩ` : `${p.rdsMohm.toFixed(2)}`,
          singleX ? cx - 10 : cx,
          Math.max(pad.t + 10, cy - (singleX ? 2 : 7))
        );
      }
      for (const p of fit.lowPoints) {
        const cx = toX(p.tjC);
        const cy = toY(p.rdsMohm);
        ctx.fillStyle = '#34d399';
        ctx.textAlign = singleX ? 'left' : 'center';
        ctx.fillText(
          singleX ? `LS ${p.rdsMohm.toFixed(2)} mΩ` : `${p.rdsMohm.toFixed(2)}`,
          singleX ? cx + 10 : cx,
          singleX ? Math.min(pad.t + ph - 4, cy + 4) : Math.min(pad.t + ph - 4, cy + 14)
        );
      }
    }
  }
}

export function initThermalWorkbench(
  app: OscilloscopeApp,
  bindOpenButton: boolean = true,
  cursorPicker = new ScopeCursorPicker(app)
): ThermalWorkbenchController {
  const ctrl = new ThermalWorkbenchController(app, cursorPicker);
  if (bindOpenButton) {
    document.getElementById('openThermalModalBtn')?.addEventListener('click', () => ctrl.openModal());
  }
  return ctrl;
}

export { cauerToSpice, validateCauerSpiceNetlist };
