import {InverterMap} from './InverterMap';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Download, PanelLeftClose, PanelLeftOpen, X } from 'lucide-react';
import {
  DEMO_MOTOR_PARAMS,
  RawRuntimeLogEntry,
  buildDemoClosedLoopDataset,
  buildDemoOpenLoopDataset,
  buildDemoRuntimeLog,
  createEmptyMotorParams,
  createEmptyTabularDataset,
  createIdleCalibrationReport,
} from '../../modules/focDyno/demoData';
import {
  DynoColumnMapping,
  EfficiencyFormat,
  KeSourceMode,
  RsFitMode,
  TabularDataset,
  TorqueUnit,
  autoMapColumns,
  normalizeDynoDataset,
  runStepwiseCalibration,
} from '../../modules/focDyno/dynoCalibrator';
import { MotorParams, calcRsAnchorOhm } from '../../modules/focDyno/motorPhysics';
import { PYTHON_BUNDLE_FILES, downloadPythonBundleZip } from '../../modules/focDyno/pythonBundle';
import { FocThermalHandoffPayload } from '../../modules/focDyno/scopeBridge';
import { FocMissionStage } from '../../modules/focThermal';
import {
  LTSPICE_STEP_FILTER_ALL,
  extractLtspiceStepGroups,
  getActiveLtspiceStepKey,
} from '../../modules/scopeNavigation';
import { TabState } from '../../types/models';
import { SidebarParams } from './SidebarParams';
import { Tab1DynoCalib } from './Tab1DynoCalib';
import { Tab2RuntimeEst } from './Tab2RuntimeEst';
import { Tab3ThermalExport } from './Tab3ThermalExport';
import { PwmProtectionPanel, type SyncedModulationPoint } from './PwmProtectionPanel';
import { ScopeBindingsToolbar, ScopeFieldBindingsProvider } from './ScopeBoundNumberField';

export interface FocDynoLabAppProps {
  getActiveScopeTab: () => TabState | null;
  onSetLtspiceStepFilter?: (stepKey: string) => void;
  onPickScopeRange: (onApply: (tab: TabState) => void) => void;
  onSendTabToScope: (tab: TabState) => void;
  onSendToSixMosThermal: (payload: FocThermalHandoffPayload) => void;
  onSendOperatingPointToMosSelector?: () => void;
  onAppendMissionStage?: (stage: FocMissionStage) => void;
  onNotify: (msg: string, level?: 'info' | 'warn' | 'error') => void;
}

export const FocDynoLabApp: React.FC<FocDynoLabAppProps> = ({
  getActiveScopeTab,
  onSetLtspiceStepFilter,
  onPickScopeRange,
  onSendTabToScope,
  onSendToSixMosThermal,
  onSendOperatingPointToMosSelector,
  onAppendMissionStage,
  onNotify,
}) => {
  const [activeTab, setActiveTab] = useState<'tab1' | 'tab2' | 'tab3' | 'protection'>('tab1');
  const [syncedModPoint, setSyncedModPoint] = useState<SyncedModulationPoint | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('wvp_foc_sidebar_open_v1');
      if (saved === '0') return false;
    } catch {
      // ignore storage errors
    }
    return true;
  });
  const toggleSidebarOpen = useCallback(() => {
    setSidebarOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('wvp_foc_sidebar_open_v1', next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);
  const [params, setParams] = useState<MotorParams>(() => createEmptyMotorParams());

  // Tab 1 Dyno state (initialized blank — no hardcoded defaults)
  const [openLoopRaw, setOpenLoopRaw] = useState<TabularDataset>(() => createEmptyTabularDataset());
  const [closedLoopRaw, setClosedLoopRaw] = useState<TabularDataset>(() => createEmptyTabularDataset());
  const [openLoopMap, setOpenLoopMap] = useState<DynoColumnMapping>(() => autoMapColumns([]));
  const [closedLoopMap, setClosedLoopMap] = useState<DynoColumnMapping>(() => autoMapColumns([]));
  const [torqueUnit, setTorqueUnit] = useState<TorqueUnit>('Nm');
  const [etaFormat, setEtaFormat] = useState<EfficiencyFormat>('0-1');
  const [keSource, setKeSource] = useState<KeSourceMode>('open_loop_auto');
  const [manualN0Rpm, setManualN0Rpm] = useState<number>(Number.NaN);
  const [manualVTestV, setManualVTestV] = useState<number>(Number.NaN);
  const [manualKv, setManualKv] = useState<number>(Number.NaN);
  const [rsFitMode, setRsFitMode] = useState<RsFitMode>('locked');
  const [openLoopModDepth, setOpenLoopModDepth] = useState<number>(Number.NaN);
  const [calibState, setCalibState] = useState<{
    report: ReturnType<typeof createIdleCalibrationReport>;
    normWarnings: string[];
    executed: boolean;
    fingerprint: string;
  }>(() => ({
    report: createIdleCalibrationReport(createEmptyMotorParams(), 'locked'),
    normWarnings: [],
    executed: false,
    fingerprint: '',
  }));

  // Explicit provenance flags so opt-in demo baselines can never be mistaken for real hardware measurements
  const [isOpenLoopDemo, setIsOpenLoopDemo] = useState(false);
  const [isClosedLoopDemo, setIsClosedLoopDemo] = useState(false);
  const [isParamsDemo, setIsParamsDemo] = useState(false);
  const [isLogDemo, setIsLogDemo] = useState(false);
  const [isExportPointDemo, setIsExportPointDemo] = useState(false);

  // Tab 2 Runtime state (initialized blank)
  const [logRows, setLogRows] = useState<RawRuntimeLogEntry[]>([]);
  const [logFileName, setLogFileName] = useState<string>('');

  // Re-read active scope snapshot when entering FOC Dyno, or on Scope HUD sync while FOC Dyno is visible
  const [scopeTick, setScopeTick] = useState(0);
  useEffect(() => {
    const bump = () => setScopeTick((n) => n + 1);
    const bumpIfVisible = () => {
      if ((document.body.dataset.workspace || 'scope') === 'focDyno') {
        setScopeTick((n) => n + 1);
      }
    };
    window.addEventListener('wvp-workspace-shown', bump);
    window.addEventListener('wvp-ltspice-step-changed', bump);
    window.addEventListener('wvp-scope-hud-sync', bumpIfVisible);
    window.addEventListener('wvp-scope-cursor-sync', bumpIfVisible);
    return () => {
      window.removeEventListener('wvp-workspace-shown', bump);
      window.removeEventListener('wvp-ltspice-step-changed', bump);
      window.removeEventListener('wvp-scope-hud-sync', bumpIfVisible);
      window.removeEventListener('wvp-scope-cursor-sync', bumpIfVisible);
    };
  }, []);

  const activeScopeTab = useMemo(() => {
    void scopeTick;
    const raw = getActiveScopeTab();
    if (!raw) return null;
    const clonedChannels: Record<string, (typeof raw.channels)[string]> = {};
    for (const [id, ch] of Object.entries(raw.channels)) {
      clonedChannels[id] = { ...ch };
    }
    return {
      ...raw,
      drawOrder: [...raw.drawOrder],
      view: { ...raw.view },
      cursors: { ...raw.cursors },
      channels: clonedChannels,
    };
  }, [getActiveScopeTab, scopeTick, activeTab]);

  const ltspiceStepGroups = useMemo(
    () => (activeScopeTab ? extractLtspiceStepGroups(activeScopeTab) : []),
    [activeScopeTab]
  );
  const activeLtspiceStepKey = useMemo(
    () => (activeScopeTab ? getActiveLtspiceStepKey(activeScopeTab) : ''),
    [activeScopeTab]
  );

  // Tab 3 Thermal export point & handoff sync fingerprint (initialized blank)
  const [exportPoint, setExportPoint] = useState({
    vMeasV: Number.NaN,
    iBusA: Number.NaN,
    nRpm: Number.NaN,
  });
  const [lastThermalHandoffFp, setLastThermalHandoffFp] = useState<string | null>(null);

  // Python source bundle modal
  const [showPythonModal, setShowPythonModal] = useState(false);
  const [selectedPyFile, setSelectedPyFile] = useState(PYTHON_BUNDLE_FILES[0].name);

  const showToast = useCallback(
    (msg: string) => {
      onNotify(msg, 'info');
    },
    [onNotify]
  );

  const hasDynoData = openLoopRaw.rows.length > 0 || closedLoopRaw.rows.length > 0;

  const modelAssumptionWarnings = useMemo(() => {
    if (!hasDynoData) return [];
    const warnings: string[] = [];
    if (Number.isFinite(params.betaSat) && params.betaSat <= 0) {
      warnings.push('β=0：当前未计入磁饱和修正；评估高电流区转矩/限扭能力时，应通过多电流点台架数据辨识 β。');
    }
    if (
      Number.isFinite(params.p0A) &&
      params.p0A <= 0 &&
      Number.isFinite(params.p0B) &&
      params.p0B <= 0
    ) {
      warnings.push('P0(a/b)=0：当前未计入铁耗与风摩随速损；高速轻载效率和反推扭矩可能偏乐观。');
    }
    return warnings;
  }, [hasDynoData, params.betaSat, params.p0A, params.p0B]);

  const calibInputFingerprint = useMemo(
    () =>
      JSON.stringify([
        openLoopRaw.fileName,
        openLoopRaw.rows.length,
        closedLoopRaw.fileName,
        closedLoopRaw.rows.length,
        openLoopMap,
        closedLoopMap,
        torqueUnit,
        etaFormat,
        keSource,
        manualN0Rpm,
        manualVTestV,
        manualKv,
        rsFitMode,
        openLoopModDepth,
        params.polePairs,
        params.rLL25Ohm,
        params.tCoilC,
        params.lLLmH,
        params.iIdleA,
        params.etaInv,
        params.iDeadbandA,
        params.rLineOhm,
        params.rdsOnMOhm,
        params.tDeadNs,
        params.fSwKhz,
        params.vSdV,
      ]),
    [
      openLoopRaw,
      closedLoopRaw,
      openLoopMap,
      closedLoopMap,
      torqueUnit,
      etaFormat,
      keSource,
      manualN0Rpm,
      manualVTestV,
      manualKv,
      rsFitMode,
      openLoopModDepth,
      params.polePairs,
      params.rLL25Ohm,
      params.tCoilC,
      params.lLLmH,
      params.iIdleA,
      params.etaInv,
      params.iDeadbandA,
      params.rLineOhm,
      params.rdsOnMOhm,
      params.tDeadNs,
      params.fSwKhz,
      params.vSdV,
    ]
  );

  const executeCalibrationNow = useCallback(
    (overrides?: {
      olRaw?: TabularDataset;
      clRaw?: TabularDataset;
      olMap?: DynoColumnMapping;
      clMap?: DynoColumnMapping;
      tUnit?: TorqueUnit;
      eFmt?: EfficiencyFormat;
      kSrc?: KeSourceMode;
      mN0?: number;
      mVt?: number;
      mKv?: number;
      rMode?: RsFitMode;
      mDepth?: number;
      p?: MotorParams;
      fp?: string;
    }) => {
      const olRaw = overrides?.olRaw ?? openLoopRaw;
      const clRaw = overrides?.clRaw ?? closedLoopRaw;
      const olMap = overrides?.olMap ?? openLoopMap;
      const clMap = overrides?.clMap ?? closedLoopMap;
      const tUnit = overrides?.tUnit ?? torqueUnit;
      const eFmt = overrides?.eFmt ?? etaFormat;
      const kSrc = overrides?.kSrc ?? keSource;
      const mN0 = overrides?.mN0 ?? manualN0Rpm;
      const mVt = overrides?.mVt ?? manualVTestV;
      const mKv = overrides?.mKv ?? manualKv;
      const rMode = overrides?.rMode ?? rsFitMode;
      const mDepth = overrides?.mDepth ?? openLoopModDepth;
      const p = overrides?.p ?? params;
      const fp = overrides?.fp ?? calibInputFingerprint;

      if (olRaw.rows.length === 0 && clRaw.rows.length === 0) {
        setCalibState({
          report: createIdleCalibrationReport(p, rMode),
          normWarnings: [],
          executed: false,
          fingerprint: '',
        });
        return;
      }

      const olRes = normalizeDynoDataset(olRaw, olMap, 'Nm', '0-1', { requireTorque: false });
      const clRes = normalizeDynoDataset(clRaw, clMap, tUnit, eFmt, { requireTorque: true });
      if (
        !Number.isFinite(p.polePairs) ||
        p.polePairs < 1 ||
        !Number.isFinite(p.rLL25Ohm) ||
        p.rLL25Ohm <= 0
      ) {
        const idle = createIdleCalibrationReport(p, rMode);
        const msg = '已导入测功数据；请先在左侧“电机铭牌与绕组基准”填写极对数 p 与 25°C 线电阻 R_LL 后点击「执行分步标定」。';
        setCalibState({
          report: { ...idle, status: 'warn', warnings: [msg], fitNotes: [msg] },
          normWarnings: [...olRes.warnings, ...clRes.warnings, msg],
          executed: false,
          fingerprint: fp,
        });
        return;
      }

      const solverSeedParams: MotorParams = {
        polePairs: Math.round(p.polePairs),
        kePrime: Number.isFinite(p.kePrime) && p.kePrime > 0 ? p.kePrime : 0.05,
        rLL25Ohm: p.rLL25Ohm,
        tCoilC: Number.isFinite(p.tCoilC) ? p.tCoilC : 25,
        lLLmH: Number.isFinite(p.lLLmH) && p.lLLmH >= 0 ? p.lLLmH : 0,
        n0Rpm: Number.isFinite(p.n0Rpm) && p.n0Rpm > 0 ? p.n0Rpm : 1000,
        betaSat: Number.isFinite(p.betaSat) && p.betaSat >= 0 ? p.betaSat : 0,
        p0A: Number.isFinite(p.p0A) && p.p0A >= 0 ? p.p0A : 0,
        p0B: Number.isFinite(p.p0B) && p.p0B >= 0 ? p.p0B : 0,
        rsEffOverrideOhm:
          p.rsEffOverrideOhm !== null && Number.isFinite(p.rsEffOverrideOhm) && p.rsEffOverrideOhm > 0
            ? p.rsEffOverrideOhm
            : null,
        iIdleA: Number.isFinite(p.iIdleA) && p.iIdleA >= 0 ? p.iIdleA : 0,
        etaInv: Number.isFinite(p.etaInv) && p.etaInv > 0 && p.etaInv <= 1 ? p.etaInv : 1,
        iDeadbandA: Number.isFinite(p.iDeadbandA) && p.iDeadbandA >= 0 ? p.iDeadbandA : 0,
        rLineOhm: Number.isFinite(p.rLineOhm) && p.rLineOhm >= 0 ? p.rLineOhm : 0,
        rdsOnMOhm: Number.isFinite(p.rdsOnMOhm) && p.rdsOnMOhm >= 0 ? p.rdsOnMOhm : 0,
        tDeadNs: Number.isFinite(p.tDeadNs) && p.tDeadNs >= 0 ? p.tDeadNs : 0,
        fSwKhz: Number.isFinite(p.fSwKhz) && p.fSwKhz >= 0 ? p.fSwKhz : 0,
        vSdV: Number.isFinite(p.vSdV) && p.vSdV >= 0 ? p.vSdV : 0,
      };
      const report = runStepwiseCalibration(olRes.points, clRes.points, solverSeedParams, {
        keSource: kSrc,
        manualN0Rpm: Number.isFinite(mN0) ? mN0 : 0,
        manualVTestV: Number.isFinite(mVt) ? mVt : 0,
        manualKv: Number.isFinite(mKv) ? mKv : 0,
        rsFitMode: rMode,
        openLoopModDepth: Number.isFinite(mDepth) ? mDepth : 1.0,
      });

      setCalibState({
        report,
        normWarnings: [...olRes.warnings, ...clRes.warnings, ...report.warnings],
        executed: true,
        fingerprint: fp,
      });

      if (report.status !== 'failed') {
        setParams((prev) => {
          const nextRsOverride = rMode === 'locked' ? null : report.rsEffOhm;
          return {
            ...prev,
            kePrime: report.kePrime,
            n0Rpm: report.n0Rpm,
            p0A: report.p0A,
            p0B: report.p0B,
            betaSat: report.betaSat,
            rsEffOverrideOhm: nextRsOverride,
          };
        });
      }
    },
    [
      openLoopRaw,
      closedLoopRaw,
      openLoopMap,
      closedLoopMap,
      torqueUnit,
      etaFormat,
      keSource,
      manualN0Rpm,
      manualVTestV,
      manualKv,
      rsFitMode,
      openLoopModDepth,
      params,
      calibInputFingerprint,
    ]
  );

  const calibReport = hasDynoData
    ? calibState.report
    : createIdleCalibrationReport(params, rsFitMode);
  const normWarnings = hasDynoData ? calibState.normWarnings : [];
  const calibStale = hasDynoData && (!calibState.executed || calibState.fingerprint !== calibInputFingerprint);

  useEffect(() => {
    if (!showPythonModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setShowPythonModal(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [showPythonModal]);

  useEffect(() => {
    const tabLabels: Record<typeof activeTab, string> = {
      tab1: '01. 测功仪标定与 Map',
      tab2: '02. 运行态推算与告警',
      tab3: '03. 稳态评估与交接',
      protection: '04. PWM 与保护',
    };
    const emitStatus = () => {
      const hasCoreParams =
        Number.isFinite(params.polePairs) ||
        Number.isFinite(params.rLL25Ohm) ||
        Number.isFinite(params.kePrime);
      const sourceTag = isParamsDemo
        ? '演示基准参数'
        : hasCoreParams
        ? '自定义电机参数'
        : '待填写参数';
      const pTxt = Number.isFinite(params.polePairs) ? String(params.polePairs) : '--';
      const rTxt = Number.isFinite(params.rLL25Ohm) ? `${params.rLL25Ohm.toFixed(3)} Ω` : '--';
      const keTxt = Number.isFinite(params.kePrime) ? params.kePrime.toFixed(4) : '--';
      const text = `[FOC 测功台] ${tabLabels[activeTab]} · p=${pTxt} · R_LL=${rTxt} · Ke'=${keTxt} · ${sourceTag}`;
      window.dispatchEvent(new CustomEvent('wvp-foc-status-update', { detail: { text } }));
    };
    emitStatus();
    window.addEventListener('wvp-workspace-shown', emitStatus);
    return () => window.removeEventListener('wvp-workspace-shown', emitStatus);
  }, [activeTab, params.polePairs, params.rLL25Ohm, params.kePrime, isParamsDemo]);

  const handleLoadDemo = () => {
    const ol = buildDemoOpenLoopDataset();
    const cl = buildDemoClosedLoopDataset();
    const olMap = autoMapColumns(ol.headers);
    const clMap = autoMapColumns(cl.headers);
    const demoParams = { ...DEMO_MOTOR_PARAMS };
    setParams(demoParams);
    setOpenLoopRaw(ol);
    setClosedLoopRaw(cl);
    setOpenLoopMap(olMap);
    setClosedLoopMap(clMap);
    setTorqueUnit('Nm');
    setEtaFormat('0-1');
    setKeSource('open_loop_auto');
    setManualN0Rpm(1450);
    setManualVTestV(13.5);
    setManualKv(107.4);
    setRsFitMode('locked');
    setOpenLoopModDepth(1.0);
    setLogRows(buildDemoRuntimeLog());
    setLogFileName('demo_runtime_log_13V5_30W.csv');
    setExportPoint({ vMeasV: 13.5, iBusA: 1.06, nRpm: 1000 });
    setIsOpenLoopDemo(true);
    setIsClosedLoopDemo(true);
    setIsParamsDemo(true);
    setIsLogDemo(true);
    setIsExportPointDemo(true);
    const demoFp = JSON.stringify([
      ol.fileName, ol.rows.length, cl.fileName, cl.rows.length, olMap, clMap,
      'Nm', '0-1', 'open_loop_auto', 1450, 13.5, 107.4, 'locked', 1.0,
      demoParams.polePairs, demoParams.rLL25Ohm, demoParams.tCoilC, demoParams.lLLmH,
      demoParams.iIdleA, demoParams.etaInv, demoParams.iDeadbandA, demoParams.rLineOhm,
      demoParams.rdsOnMOhm, demoParams.tDeadNs, demoParams.fSwKhz, demoParams.vSdV,
    ]);
    executeCalibrationNow({
      olRaw: ol,
      clRaw: cl,
      olMap,
      clMap,
      tUnit: 'Nm',
      eFmt: '0-1',
      kSrc: 'open_loop_auto',
      mN0: 1450,
      mVt: 13.5,
      mKv: 107.4,
      rMode: 'locked',
      mDepth: 1.0,
      p: demoParams,
      fp: demoFp,
    });
    showToast('已载入 13.5V / 30W / 1000 RPM / 0.1 N·m 演示数据集并完成分步标定');
  };

  const handleClearAll = () => {
    const emptyP = createEmptyMotorParams();
    setParams(emptyP);
    setOpenLoopRaw(createEmptyTabularDataset());
    setClosedLoopRaw(createEmptyTabularDataset());
    setOpenLoopMap(autoMapColumns([]));
    setClosedLoopMap(autoMapColumns([]));
    setManualN0Rpm(Number.NaN);
    setManualVTestV(Number.NaN);
    setManualKv(Number.NaN);
    setOpenLoopModDepth(Number.NaN);
    setLogRows([]);
    setLogFileName('');
    setExportPoint({ vMeasV: Number.NaN, iBusA: Number.NaN, nRpm: Number.NaN });
    setLastThermalHandoffFp(null);
    setIsOpenLoopDemo(false);
    setIsClosedLoopDemo(false);
    setIsParamsDemo(false);
    setIsLogDemo(false);
    setIsExportPointDemo(false);
    setCalibState({
      report: createIdleCalibrationReport(emptyP, 'locked'),
      normWarnings: [],
      executed: false,
      fingerprint: '',
    });
    showToast('已清空测功台全部参数与数据');
  };

  const activePyContent =
    PYTHON_BUNDLE_FILES.find((f) => f.name === selectedPyFile)?.content ?? PYTHON_BUNDLE_FILES[0].content;
  const rsAnchor =
    Number.isFinite(params.rLL25Ohm) && params.rLL25Ohm > 0
      ? calcRsAnchorOhm(params.rLL25Ohm, Number.isFinite(params.tCoilC) ? params.tCoilC : 25)
      : Number.NaN;
  const rsEff =
    params.rsEffOverrideOhm !== null &&
    Number.isFinite(params.rsEffOverrideOhm) &&
    params.rsEffOverrideOhm > 0
      ? params.rsEffOverrideOhm
      : rsAnchor;

  // Compact Data Provenance Strip: only show when active tab actually uses DEMO data
  const isAllMeasuredOnActiveTab =
    (activeTab === 'tab1' && !isOpenLoopDemo && !isClosedLoopDemo && !isParamsDemo && hasDynoData) ||
    (activeTab === 'tab2' && !isLogDemo && !isParamsDemo && logRows.length > 0);
  const showProvenanceStrip =
    (activeTab === 'tab1' && (isOpenLoopDemo || isClosedLoopDemo || isParamsDemo)) ||
    (activeTab === 'tab2' && (isLogDemo || isParamsDemo)) ||
    (activeTab === 'tab3' && (isExportPointDemo || isParamsDemo));

  return (
    <ScopeFieldBindingsProvider
      activeScopeTab={activeScopeTab}
      onPickScopeRange={onPickScopeRange}
      polePairs={Number.isFinite(params.polePairs) && params.polePairs >= 1 ? Math.round(params.polePairs) : 1}
      onNotify={showToast}
    >
    <div className="dyno-chassis flex min-h-full flex-col">
      {/* Sub-workspace Ribbon (compressed density matching Scope) */}
      <div className="dyno-panel sticky top-0 z-20 flex flex-wrap items-center justify-between gap-3 border-b px-3 py-1">
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={toggleSidebarOpen}
            className="dyno-btn-ghost inline-flex items-center gap-1.5 rounded-sm border px-2 py-1 text-xs whitespace-nowrap cursor-pointer"
          >
            {sidebarOpen ? <PanelLeftClose className="h-3.5 w-3.5" /> : <PanelLeftOpen className="h-3.5 w-3.5" />}
            {sidebarOpen ? '收起面板' : '展开面板'}
          </button>

          <nav className="flex items-center gap-4 text-xs font-medium">
            {(
              [
                ['tab1', '01. 测功仪标定与 Map', isOpenLoopDemo || isClosedLoopDemo || isParamsDemo],
                ['tab2', '02. 运行态推算与告警', isLogDemo || isParamsDemo],
                ['tab3', '03. 稳态评估与交接', isExportPointDemo || isParamsDemo],
                ['protection', '04. PWM 与保护', false],
              ] as const
            ).map(([k, lbl, hasDemo]) => (
              <button
                key={k}
                type="button"
                onClick={() => setActiveTab(k)}
                className={`inline-flex items-center gap-1 border-b-2 py-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                  activeTab === k ? 'dyno-tab-active font-semibold' : 'border-transparent dyno-text-muted hover:dyno-text-primary'
                }`}
                title={hasDemo && (k === 'tab2' || k === 'tab3') ? '当前仍包含演示基准参数或默认工况' : undefined}
              >
                <span>{lbl}</span>
                {hasDemo && (k === 'tab2' || k === 'tab3') && (
                  <span className="text-[10px] leading-none" style={{ color: 'var(--warn)' }} aria-label="包含演示基准">
                    ▲
                  </span>
                )}
              </button>
            ))}
          </nav>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {ltspiceStepGroups.length >= 2 && (
            <label className="inline-flex items-center gap-1.5 rounded-sm border dyno-border px-2 py-0.5 text-[11px]" title="切换 LTspice 步进：FOC 测功台与示波器全局同步，已绑定通道将自动切换到新步进同名信号">
              <span className="dyno-text-muted whitespace-nowrap">LTspice 步进:</span>
              <select
                value={activeLtspiceStepKey}
                onChange={(e) => onSetLtspiceStepFilter?.(e.target.value)}
                className="dyno-input max-w-[180px] rounded-xs border px-1.5 py-0.5 font-mono text-[11px] truncate focus:outline-none"
                aria-label="切换 LTspice 步进"
              >
                <option value={LTSPICE_STEP_FILTER_ALL}>全部步进 ({ltspiceStepGroups.length})</option>
                {ltspiceStepGroups.map((g) => (
                  <option key={g.key} value={g.key}>
                    {g.label} ({g.channelIds.length} ch)
                  </option>
                ))}
              </select>
            </label>
          )}
          {isAllMeasuredOnActiveTab && (
            <span
              className="inline-flex items-center gap-1 rounded-xs border px-2 py-0.5 font-mono text-[11px] dyno-alert-ok whitespace-nowrap"
              title={
                activeTab === 'tab1'
                  ? `用户实测台架表 (${openLoopRaw.fileName || '未导入'} / ${closedLoopRaw.fileName || '未导入'})`
                  : `实测日志 (${logFileName}) + 已标定电机参数`
              }
            >
              ✓ 实测数据
            </span>
          )}
          <span className="hidden 2xl:inline font-mono text-[11px] tabular-nums dyno-text-muted">
            p={Number.isFinite(params.polePairs) ? params.polePairs : '--'} · Ke&apos;={Number.isFinite(params.kePrime) ? params.kePrime.toFixed(5) : '--'} · Rs_eff={Number.isFinite(rsEff) ? `${rsEff.toFixed(4)} Ω` : '--'}
          </span>
          {activeScopeTab && activeScopeTab.drawOrder.length > 0 && <ScopeBindingsToolbar />}
          <button
            type="button"
            onClick={() => setShowPythonModal(true)}
            className="dyno-btn-ghost rounded-sm border px-2 py-1 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer"
            title="查看或下载本地 Python/Streamlit 工程源码包"
          >
            Python 包
          </button>
          <button
            type="button"
            onClick={handleClearAll}
            className="dyno-btn-ghost rounded-sm border px-2 py-1 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer"
            title="清空测功台全部参数、测功表、运行日志与工况点"
          >
            清空全部
          </button>
          <button
            type="button"
            onClick={handleLoadDemo}
            className="dyno-btn-ghost rounded-sm border px-2.5 py-1 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer"
          >
            载入 13.5V/30W Demo
          </button>
        </div>
      </div>

      {/* Explicit Data Provenance Strip (shown when active tab contains DEMO / mixed / synthetic data) */}
      {activeTab !== 'protection' && showProvenanceStrip && !isAllMeasuredOnActiveTab && (
        <div className="dyno-panel border-b px-3 py-1 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="dyno-text-muted font-medium">数据来源追踪:</span>
            {activeTab === 'tab1' && (
              <>
                <span
                  className={`rounded-xs border px-2 py-0.5 font-mono ${
                    isOpenLoopDemo || isClosedLoopDemo ? 'dyno-alert-warn' : 'dyno-alert-ok'
                  }`}
                >
                  {isOpenLoopDemo && isClosedLoopDemo
                    ? 'DEMO 示例测功数据 (13.5V/30W) — 请勿直接作为实机台架结论'
                    : isOpenLoopDemo || isClosedLoopDemo
                    ? `混合数据: 开环[${isOpenLoopDemo ? 'Demo' : openLoopRaw.rows.length > 0 ? '实测' : '未导入'}] · 闭环[${isClosedLoopDemo ? 'Demo' : closedLoopRaw.rows.length > 0 ? '实测' : '未导入'}]`
                    : `用户实测台架表 (${openLoopRaw.fileName || '未导入'} / ${closedLoopRaw.fileName || '未导入'})`}
                </span>
                {isParamsDemo && (
                  <span className="rounded-xs border px-2 py-0.5 dyno-alert-info">
                    电机基准参数为 Demo 示例值
                  </span>
                )}
              </>
            )}
            {activeTab === 'tab2' && (
              <span
                className={`rounded-xs border px-2 py-0.5 font-mono ${
                  isLogDemo || isParamsDemo ? 'dyno-alert-warn' : 'dyno-alert-ok'
                }`}
              >
                日志: {isLogDemo ? `DEMO (${logFileName})` : logFileName ? `实测/示波器 (${logFileName})` : '未导入'} · 电机参数: {isParamsDemo ? 'DEMO 基准' : '用户参数'}
              </span>
            )}
            {activeTab === 'tab3' && (
              <span
                className={`rounded-xs border px-2 py-0.5 font-mono ${
                  isExportPointDemo || isParamsDemo ? 'dyno-alert-warn' : 'dyno-alert-ok'
                }`}
              >
                工况点: {isExportPointDemo ? 'DEMO 额定工况 (13.5V / 1.06A / 1000RPM)' : '用户设定/日志传参'} · 波形属性: 理想对称稳态合成（非实测采样）
              </span>
            )}
          </div>
          <span className="dyno-text-muted hidden md:inline">
            实时辨识与逆向反推基于稳态 Y 型非凸极 Id=0 模型
          </span>
        </div>
      )}

      <InverterMap params={params} apply={patch=>{setParams(prev=>({...prev,...patch}));setIsParamsDemo(false);}}/>
      {/* Main Split Console */}
      <div className="flex flex-1 flex-col lg:flex-row">
        {sidebarOpen && (
          <div className="shrink-0 lg:sticky lg:top-[44px] lg:self-start lg:max-h-[calc(100vh-84px)] lg:overflow-y-auto">
            <SidebarParams
              activeTab={activeTab}
              params={params}
              isParamsDemo={isParamsDemo}
              auxEstimates={calibReport.auxEstimates}
              onChange={(next) => {
                setIsParamsDemo(false);
                setParams(next);
              }}
              onClearParams={() => {
                setParams(createEmptyMotorParams());
                setIsParamsDemo(false);
                showToast('已清空电机与驱动基准参数');
              }}
            />
          </div>
        )}

        <div className="min-w-0 flex-1 p-3 lg:p-4">
          <div className={activeTab === 'tab1' ? '' : 'hidden'} aria-hidden={activeTab !== 'tab1'}>
            <Tab1DynoCalib
              params={params}
              openLoopRaw={openLoopRaw}
              closedLoopRaw={closedLoopRaw}
              openLoopMap={openLoopMap}
              closedLoopMap={closedLoopMap}
              torqueUnit={torqueUnit}
              etaFormat={etaFormat}
              keSource={keSource}
              manualN0Rpm={manualN0Rpm}
              manualVTestV={manualVTestV}
              manualKv={manualKv}
              rsFitMode={rsFitMode}
              openLoopModDepth={openLoopModDepth}
              report={calibReport}
              warnings={[...normWarnings, ...modelAssumptionWarnings]}
              calibStale={calibStale}
              onUpdateOpenLoop={(ds, map) => {
                setOpenLoopRaw(ds);
                setOpenLoopMap(map);
                setIsOpenLoopDemo(false);
                showToast(`已导入开环表 ${ds.fileName}，确认左侧参数后点击「执行分步标定」`);
              }}
              onUpdateClosedLoop={(ds, map, detUnit, detEta) => {
                setClosedLoopRaw(ds);
                setClosedLoopMap(map);
                setIsClosedLoopDemo(false);
                const notes: string[] = [];
                if (detUnit) {
                  setTorqueUnit(detUnit);
                  notes.push(`扭矩单位=${detUnit}`);
                }
                if (detEta) {
                  setEtaFormat(detEta);
                  notes.push(`效率格式=${detEta === 'percent' ? '百分比(0-100%)' : '小数(0-1)'}`);
                }
                showToast(
                  `已导入闭环表 ${ds.fileName}${notes.length ? ` (${notes.join('，')})` : ''}，确认左侧参数后点击「执行分步标定」`
                );
              }}
              onChangeOpenMap={setOpenLoopMap}
              onChangeClosedMap={setClosedLoopMap}
              onChangeTorqueUnit={setTorqueUnit}
              onChangeEtaFormat={setEtaFormat}
              onChangeKeSource={setKeSource}
              onChangeManualKe={(n0, vt, kv) => {
                setManualN0Rpm(n0);
                setManualVTestV(vt);
                setManualKv(kv);
              }}
              onChangeRsFitMode={setRsFitMode}
              onChangeOpenLoopModDepth={setOpenLoopModDepth}
              onRunCalibration={() => {
                executeCalibrationNow();
                showToast('分步标定已执行');
              }}
              onApplyAuxParams={(patch) => {
                setIsParamsDemo(false);
                setParams((prev) => ({ ...prev, ...patch }));
                showToast('已应用测功表反推辅助参数，点击「执行分步标定」可重新拟合');
              }}
              onNotify={showToast}
            />
          </div>

          <div className={activeTab === 'tab2' ? '' : 'hidden'} aria-hidden={activeTab !== 'tab2'}>
            <Tab2RuntimeEst
              params={params}
              report={hasDynoData ? calibReport : null}
              stale={calibStale}
              reportKey={calibInputFingerprint}
              logRows={logRows}
              logFileName={logFileName}
              activeScopeTab={activeScopeTab}
              onUpdateLog={(rows, fname) => {
                setLogRows(rows);
                setLogFileName(fname);
                setIsLogDemo(false);
                showToast(`已载入运行日志 ${fname} (${rows.length} 行)`);
              }}
              onSendPointToExport={(pt) => {
                setExportPoint(pt);
                setIsExportPointDemo(false);
                setActiveTab('tab3');
                showToast('已将该稳态工况点同步至 Tab 3 波形合成区');
              }}
              onSendTabToScope={(tab) => {
                onSendTabToScope(tab);
                showToast(`已推送 ${tab.fileName} 到主示波器画布`);
              }}
              onSolvedModDepthChange={setSyncedModPoint}
              onNotify={showToast}
            />
          </div>

          <div className={activeTab === 'tab3' ? '' : 'hidden'} aria-hidden={activeTab !== 'tab3'}>
            <Tab3ThermalExport
              params={params}
              onChangeParams={(next) => {
                setIsParamsDemo(false);
                setParams(next);
              }}
              exportPoint={exportPoint}
              onChangeExportPoint={(pt) => {
                setIsExportPointDemo(false);
                setExportPoint(pt);
              }}
              onSendTabToScope={(tab) => {
                onSendTabToScope(tab);
                showToast(`已打开 ${tab.fileName} 三相波形`);
              }}
              onSendToSixMosThermal={(payload) => {
                onSendToSixMosThermal(payload);
              }}
              onSendOperatingPointToMosSelector={onSendOperatingPointToMosSelector}
              onAppendMissionStage={onAppendMissionStage}
              lastHandoffFp={lastThermalHandoffFp}
              onHandoffSuccess={(fp) => setLastThermalHandoffFp(fp)}
              onSolvedModDepthChange={setSyncedModPoint}
              onNotify={showToast}
            />
          </div>

          <div className={activeTab === 'protection' ? '' : 'hidden'} aria-hidden={activeTab !== 'protection'}>
            <PwmProtectionPanel
              key={activeScopeTab?.id}
              scopeTab={activeScopeTab}
              motorParams={params}
              syncedModPoint={syncedModPoint}
              onNotify={showToast}
            />
          </div>
        </div>
      </div>

      {/* Python / Streamlit Bundle Modal */}
      {showPythonModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="focPythonModalTitle"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowPythonModal(false);
          }}
        >
          <div className="dyno-card flex max-h-[86vh] w-full max-w-5xl flex-col overflow-hidden rounded-sm border shadow-2xl">
            <div className="flex items-center justify-between border-b dyno-border px-5 py-3">
              <div>
                <h3 id="focPythonModalTitle" className="text-sm font-semibold dyno-text-primary">Python / Streamlit 本地工程源码包 (V2.0)</h3>
                <p className="text-xs dyno-text-muted">
                  含 requirements.txt、motor_physics.py、dyno_calibrator.py、thermal_exporter.py、dynamic_pmsm.py、app.py
                </p>
              </div>
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    void downloadPythonBundleZip();
                    showToast('已开始下载 bldc_foc_dyno_v2_python.zip');
                  }}
                  className="dyno-btn-primary inline-flex items-center gap-1.5 rounded-sm px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap cursor-pointer"
                >
                  <Download className="h-3.5 w-3.5" />
                  一键打包下载 .zip
                </button>
                <button
                  type="button"
                  onClick={() => setShowPythonModal(false)}
                  className="dyno-btn-ghost rounded-sm border p-1.5 cursor-pointer"
                  aria-label="关闭 Python 源码弹窗"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="flex flex-1 overflow-hidden">
              <div className="dyno-panel w-52 shrink-0 space-y-1 border-r p-2">
                {PYTHON_BUNDLE_FILES.map((f) => (
                  <button
                    key={f.name}
                    type="button"
                    onClick={() => setSelectedPyFile(f.name)}
                    className={`w-full rounded-xs px-3 py-1.5 text-left font-mono text-xs transition-colors cursor-pointer ${
                      selectedPyFile === f.name ? 'dyno-seg-active' : 'dyno-text-secondary hover:dyno-text-primary'
                    }`}
                  >
                    {f.name}
                  </button>
                ))}
              </div>
              <pre className="dyno-well flex-1 overflow-auto p-4 font-mono text-xs leading-relaxed dyno-text-secondary">
                {activePyContent}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
    </ScopeFieldBindingsProvider>
  );
};
