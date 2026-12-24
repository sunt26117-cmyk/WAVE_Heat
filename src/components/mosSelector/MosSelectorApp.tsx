import {MeasurementReview} from './MeasurementReview';
import {edgeOverlay} from '../../integration/edgeOverlay';
import {deviceExchange,loadLibrary as loadInitialDevices} from '../../integration/deviceExchange';
import React, { useEffect, useMemo, useState } from 'react';
import { Activity, AlertTriangle, CheckCircle2, Download, Flame, Layers, Scale, Thermometer, X } from 'lucide-react';
import type { TabState } from '../../types/models';
import {
  buildMultiTempLossBundleFromMosWcca,
  buildMultiTempScopeTabFromMosWcca,
  buildPowerTempModelFromMosWcca,
  parseCustomTempGrid,
  previewDynoOperatingPointForMosConfig,
  reconcileMeasuredLossWithWcca,
  thermalSimHub,
  type DynoOperatingPointSnapshot,
  type MeasuredLossSnapshot,
  type MosSelectorMultiTempImportPayload,
  type PowerTempModel,
} from '../../integration';
import type {
  AutomotivePreset,
  MosfetDevice,
  MosfetWccaProject,
  OperatingConfig,
  SavedConfigPreset,
  SavedLocalProjectEntry,
  SweepSeries,
} from '../../modules/mosSelector/types';
import {
  AUTOMOTIVE_PRESETS,
  DEFAULT_CONFIG,
  DEFAULT_DEVICES,
  hasAsymmetricBridgeGateDrive,
  normalizeOperatingConfig,
} from '../../modules/mosSelector/presets';
import {
  runDualTempSweepForDevices,
  runSweepForDevices,
} from '../../modules/mosSelector/wccaEngine';
import {
  exportMultiMosSweepToXlsx,
  exportWccaReportToXlsx,
} from '../../modules/mosSelector/xlsxExporter';
import {
  buildProjectPayload,
  downloadProjectFile,
  loadLocalProjects,
  loadSavedConfigs,
  saveLocalProjects,
  saveSavedConfigs,
  upsertLocalProject,
  upsertSavedConfig,
} from '../../modules/mosSelector/projectFile';
import { convertWavePacketToScopeTab } from '../../modules/mosSelector/scopePushBridge';
import type { WavePacket } from '../../modules/mosSelector/wavePush';
import { ConfigSidebar } from './ConfigSidebar';
import { ProjectToolbar } from './ProjectToolbar';
import { CompareTab } from './CompareTab';
import { WccaDetailTab } from './WccaDetailTab';
import { LibraryTab } from './LibraryTab';


const CONFIG_STORAGE_KEY = 'mosfet_wcca_config_v4';
const LEGACY_CONFIG_STORAGE_KEY = 'mosfet_wcca_config_v3';
const PROJECT_META_STORAGE_KEY = 'mosfet_wcca_active_project_meta_v1';

type ActiveTab = 'compare' | 'wcca' | 'library';

interface SweepRange {
  start: number;
  end: number;
  step: number;
}

export interface MosSelectorAppProps {
  getActiveScopeTab?: () => TabState | null | undefined;
  onSendTabToScope: (tab: TabState) => void;
  onOpenThermalMultiSource?: () => void;
  onImportMultiTempLossToThermal?: (payload: MosSelectorMultiTempImportPayload) => void;
  onNotify: (msg: string, level?: 'info' | 'warn' | 'error') => void;
}

function sanitizeSweepRange(range: SweepRange): SweepRange {
  const start = Number.isFinite(range.start) ? Math.max(0, range.start) : 5;
  const step = Number.isFinite(range.step) ? Math.max(0.5, range.step) : 5;
  const rawEnd = Number.isFinite(range.end) ? range.end : start + step;
  const end = Math.max(start + step, rawEnd);
  return { start, end, step };
}

function loadInitialConfig(): OperatingConfig {
  try {
    const raw =
      localStorage.getItem(CONFIG_STORAGE_KEY) ||
      localStorage.getItem(LEGACY_CONFIG_STORAGE_KEY);
    if (raw) {
      return normalizeOperatingConfig(JSON.parse(raw));
    }
  } catch {
    // ignore storage errors
  }
  return structuredClone(DEFAULT_CONFIG);
}

function loadInitialProjectMeta(): { name: string; updatedAt: string | null } {
  try {
    const raw = localStorage.getItem(PROJECT_META_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.name === 'string') {
        return {
          name: parsed.name || '12V_BLDC_选型工程',
          updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
        };
      }
    }
  } catch {
    // ignore
  }
  return { name: '12V_BLDC_选型工程', updatedAt: null };
}

function findMatchingPresetId(cfg: OperatingConfig): string | null {
  if (cfg.singleSwitchLoadType === 'RL' && ['SINGLE_SWITCH', 'HALF_BRIDGE_SYNC'].includes(cfg.topology)) {
    return null;
  }
  if (hasAsymmetricBridgeGateDrive(cfg)) {
    return null;
  }
  for (const preset of AUTOMOTIVE_PRESETS) {
    const c = preset.config;
    const presetVgsMode = c.vgsDriveMode ?? 'MANUAL';
    if (
      c.topology === cfg.topology &&
      presetVgsMode === cfg.vgsDriveMode &&
      (c.topology === 'STATIC_SWITCH' || c.driveMode === cfg.driveMode) &&
      c.iload?.typ === cfg.iload.typ &&
      c.fswKhz === cfg.fswKhz &&
      (presetVgsMode === 'VBUS_CLAMP'
        ? c.vgsClampZener?.typ === cfg.vgsClampZener?.typ
        : c.vgs?.typ === cfg.vgs.typ)
    ) {
      return preset.id;
    }
  }
  return null;
}

export const MosSelectorApp: React.FC<MosSelectorAppProps> = ({
  getActiveScopeTab,
  onSendTabToScope,
  onOpenThermalMultiSource,
  onImportMultiTempLossToThermal,
  onNotify,
}) => {
  const [devices, setDevices] = useState<MosfetDevice[]>(loadInitialDevices);
  const [cfg, setCfg] = useState<OperatingConfig>(loadInitialConfig);
  const [committedCfg, setCommittedCfg] = useState<OperatingConfig>(() =>
    structuredClone(loadInitialConfig()),
  );
  const [activePresetId, setActivePresetId] = useState<string | null>(() =>
    findMatchingPresetId(loadInitialConfig()),
  );
  const [activeTab, setActiveTab] = useState<ActiveTab>('compare');
  const [activeIdx, setActiveIdx] = useState<number>(0);
  const [compareIndices, setCompareIndices] = useState<number[]>(() =>
    loadInitialDevices().map((_, i) => i),
  );
  const [committedCompareIndices, setCommittedCompareIndices] = useState<number[]>(() =>
    loadInitialDevices().map((_, i) => i),
  );
  const [sweepRange, setSweepRange] = useState<SweepRange>({ start: 5, end: 80, step: 5 });
  const [committedSweepRange, setCommittedSweepRange] = useState<SweepRange>({
    start: 5,
    end: 80,
    step: 5,
  });
  const initialMeta = loadInitialProjectMeta();
  const [projectName, setProjectName] = useState<string>(initialMeta.name);
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(initialMeta.updatedAt);
  const [savedProjects, setSavedProjects] = useState<SavedLocalProjectEntry[]>(loadLocalProjects);
  const [savedConfigs, setSavedConfigs] = useState<SavedConfigPreset[]>(loadSavedConfigs);
  const [activeSavedConfigId, setActiveSavedConfigId] = useState<string | null>(null);

  // Phase 2 cross-workspace snapshots from thermalSimHub
  const [dynoSnapshot, setDynoSnapshot] = useState<DynoOperatingPointSnapshot | null>(
    () => thermalSimHub.getSnapshot().latestDynoOperatingPoint,
  );
  const [measuredLossSnap, setMeasuredLossSnap] = useState<MeasuredLossSnapshot | null>(
    () => thermalSimHub.getSnapshot().latestMeasuredLoss,
  );
  const [thermalCorner,setThermalCorner]=useState<'typ'|'min'|'max'>('typ');
  const [appliedDynoFp, setAppliedDynoFp] = useState<string | null>(null);
  const [showDynoPreviewModal, setShowDynoPreviewModal] = useState(false);
  const [showMultiTempModal, setShowMultiTempModal] = useState(false);
  const [multiTempGridText, setMultiTempGridText] = useState('25, 50, 75, 100, 125, 150');
  const [multiTempScope, setMultiTempScope] = useState<'active' | 'compare'>('active');
  const [multiTempUseBypass, setMultiTempUseBypass] = useState(false);
  const [multiTempGenerateWave, setMultiTempGenerateWave] = useState(false);
  const [checkedLoss,setCheckedLoss]=useState<{key:string;value:MeasuredLossSnapshot}>();
  useEffect(()=>{setCheckedLoss(undefined);},[measuredLossSnap?.id,activeIdx,committedCfg,devices]);
  const [showReconcileCard, setShowReconcileCard] = useState(true);

  useEffect(() => {
    const unsub = thermalSimHub.subscribe((snap) => {
      setDynoSnapshot(snap.latestDynoOperatingPoint);
      setMeasuredLossSnap(snap.latestMeasuredLoss);
    });
    return unsub;
  }, []);

  useEffect(() => {
    deviceExchange.publish(devices);
  }, [devices]);

  useEffect(() => {
    try {
      localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(cfg));
    } catch {
      // ignore quota errors
    }
  }, [cfg]);

  useEffect(() => {
    try {
      localStorage.setItem(
        PROJECT_META_STORAGE_KEY,
        JSON.stringify({ name: projectName, updatedAt: lastSavedAt }),
      );
    } catch {
      // ignore
    }
  }, [projectName, lastSavedAt]);

  useEffect(() => {
    saveLocalProjects(savedProjects);
  }, [savedProjects]);

  useEffect(() => {
    saveSavedConfigs(savedConfigs);
  }, [savedConfigs]);

  const safeActiveIdx = Math.min(activeIdx, Math.max(0, devices.length - 1));

  const isDirty = useMemo(() => {
    if (JSON.stringify(cfg) !== JSON.stringify(committedCfg)) return true;
    if (
      sweepRange.start !== committedSweepRange.start ||
      sweepRange.end !== committedSweepRange.end ||
      sweepRange.step !== committedSweepRange.step
    ) {
      return true;
    }
    if (compareIndices.length !== committedCompareIndices.length) return true;
    for (let i = 0; i < compareIndices.length; i++) {
      if (compareIndices[i] !== committedCompareIndices[i]) return true;
    }
    return false;
  }, [cfg, committedCfg, sweepRange, committedSweepRange, compareIndices, committedCompareIndices]);

  const dualSweep = useMemo(() => {
    const valid = committedCompareIndices.filter((i) => i >= 0 && i < devices.length);
    const targetIndices = valid.length > 0 ? valid : [safeActiveIdx];
    return runDualTempSweepForDevices(
      devices,
      targetIndices,
      committedCfg,
      committedSweepRange.start,
      committedSweepRange.end,
      committedSweepRange.step,
    );
  }, [devices, committedCompareIndices, safeActiveIdx, committedCfg, committedSweepRange]);

  const customSweep = useMemo(() => {
    const valid = committedCompareIndices.filter((i) => i >= 0 && i < devices.length);
    const targetIndices = valid.length > 0 ? valid : [safeActiveIdx];
    return runSweepForDevices(
      devices,
      targetIndices,
      committedCfg,
      committedSweepRange.start,
      committedSweepRange.end,
      committedSweepRange.step,
    );
  }, [devices, committedCompareIndices, safeActiveIdx, committedCfg, committedSweepRange]);

  const handleRunCompute = () => {
    const sanitizedRange = sanitizeSweepRange(sweepRange);
    const validCompare = compareIndices.filter((i) => i >= 0 && i < devices.length);
    const nextCompare = validCompare.length > 0 ? validCompare : [safeActiveIdx];
    const nextCfg = structuredClone(cfg);
    setSweepRange(sanitizedRange);
    setCommittedSweepRange(sanitizedRange);
    setCommittedCfg(nextCfg);
    setCompareIndices(nextCompare);
    setCommittedCompareIndices([...nextCompare]);
    onNotify(
      `已完成 MOSFET WCCA 与 25°C/125°C 多管 P-I 计算（${nextCompare.length} 颗器件，${sanitizedRange.start}A ~ ${sanitizedRange.end}A）`,
      'info',
    );
  };

  const handleConfigChange = (patch: Partial<OperatingConfig>) => {
    setAppliedDynoFp(null);
    deviceExchange.send();
    setCfg((prev) => ({ ...prev, ...patch,
      dynoModulation: patch.topology && patch.topology !== prev.topology ? undefined : prev.dynoModulation }));
    setActivePresetId(null);
    setActiveSavedConfigId(null);
  };

  const handleApplyPreset = (preset: AutomotivePreset) => {
    const nextCfg = {
      ...cfg,
      dynoModulation: undefined,
      vgsDriveMode: 'MANUAL' as const,
      lowSideGateDrive: undefined,
      ...structuredClone(preset.config),
    };
    const nextSweep = sanitizeSweepRange(preset.sweep);
    setAppliedDynoFp(null);
    deviceExchange.send();
    setCfg(nextCfg);
    setCommittedCfg(structuredClone(nextCfg));
    setSweepRange(nextSweep);
    setCommittedSweepRange(nextSweep);
    setActivePresetId(preset.id);
    setActiveSavedConfigId(null);
  };

  const handleSwitchToStatic = () => {
    const nextCfg: OperatingConfig = {
      ...cfg,
      topology: 'STATIC_SWITCH',
      fswKhz: 0,
      dynoModulation: undefined,
    };
    setAppliedDynoFp(null);
    deviceExchange.send();
    setCfg(nextCfg);
    setCommittedCfg(structuredClone(nextCfg));
    setActivePresetId(findMatchingPresetId(nextCfg));
    setActiveSavedConfigId(null);
    onNotify('已切换至「常通电子开关 / 防反接（100% 直通）」拓扑并刷新 WCCA 计算', 'info');
  };

  const handleSaveSidebarConfig = (name: string) => {
    const { nextList, saved, overwritten } = upsertSavedConfig(savedConfigs, name, cfg);
    setSavedConfigs(nextList);
    setActiveSavedConfigId(saved.id);
    onNotify(
      overwritten
        ? `已更新已保存工况「${saved.name}」`
        : `已保存工况「${saved.name}」`,
      'info',
    );
  };

  const handleSelectSavedConfig = (id: string) => {
    const found = savedConfigs.find((c) => c.id === id);
    if (!found) return;
    const restored = normalizeOperatingConfig(found.config);
    setAppliedDynoFp(null);
    deviceExchange.send();
    setCfg(restored);
    setCommittedCfg(structuredClone(restored));
    setActiveSavedConfigId(found.id);
    setActivePresetId(null);
    onNotify(`已切换工况「${found.name}」并刷新 WCCA 计算`, 'info');
  };

  const handleDeleteSavedConfig = (id: string) => {
    const found = savedConfigs.find((c) => c.id === id);
    setSavedConfigs((prev) => prev.filter((c) => c.id !== id));
    if (activeSavedConfigId === id) setActiveSavedConfigId(null);
    if (found) onNotify(`已删除已保存工况「${found.name}」`, 'info');
  };

  const handleResetConfig = () => {
    const freshCfg = structuredClone(DEFAULT_CONFIG);
    const freshRange = { start: 5, end: 80, step: 5 };
    setAppliedDynoFp(null);
    deviceExchange.send();
    setCfg(freshCfg);
    setCommittedCfg(structuredClone(freshCfg));
    setSweepRange(freshRange);
    setCommittedSweepRange(freshRange);
    setActivePresetId(AUTOMOTIVE_PRESETS[0].id);
    setActiveSavedConfigId(null);
  };

  const handleToggleCompare = (idx: number) => {
    setCompareIndices((prev) => {
      if (prev.includes(idx)) {
        if (prev.length <= 1) return prev;
        return prev.filter((x) => x !== idx);
      }
      return [...prev, idx].sort((a, b) => a - b);
    });
  };

  const handleInspectDevice = (idx: number) => {
    setActiveIdx(idx);
    setActiveTab('wcca');
  };

  const handleUpdateDevice = (idx: number, updated: MosfetDevice) => {
    setDevices((prev) => prev.map((d, i) => (i === idx ? updated : d)));
  };

  const handleImportDevices = (imported: MosfetDevice[]) => {
    if (imported.length === 0) return;
    const next = [...devices];
    const touchedIndices: number[] = [];
    let latestIdx = safeActiveIdx;
    for (const item of imported) {
      const targetKey = item.meta.part_number.trim().toLowerCase();
      const existIdx = next.findIndex((d) => d.meta.part_number.trim().toLowerCase() === targetKey);
      if (existIdx >= 0) {
        next[existIdx] = item;
        latestIdx = existIdx;
        touchedIndices.push(existIdx);
      } else {
        next.push(item);
        latestIdx = next.length - 1;
        touchedIndices.push(latestIdx);
      }
    }
    const mergedCompare = Array.from(new Set([...compareIndices, ...touchedIndices])).sort((a, b) => a - b);
    setDevices(next);
    setActiveIdx(latestIdx);
    setCompareIndices(mergedCompare);
    setCommittedCompareIndices(mergedCompare);
  };

  const handleAddDevice = (device: MosfetDevice) => {
    const next = [...devices, device];
    const newIdx = next.length - 1;
    const mergedCompare = Array.from(new Set([...compareIndices, newIdx])).sort((a, b) => a - b);
    setDevices(next);
    setActiveIdx(newIdx);
    setCompareIndices(mergedCompare);
    setCommittedCompareIndices(mergedCompare);
  };

  const handleDeleteDevice = (idx: number) => {
    if (devices.length <= 1) return;
    setDevices((prev) => prev.filter((_, i) => i !== idx));
    setActiveIdx((cur) => (cur >= idx ? Math.max(0, cur - 1) : cur));
    const remap = (prev: number[]) => {
      const remapped = prev.filter((x) => x !== idx).map((x) => (x > idx ? x - 1 : x));
      return remapped.length > 0 ? remapped : [0];
    };
    setCompareIndices(remap);
    setCommittedCompareIndices(remap);
  };

  const handleResetLibrary = () => {
    const fresh = structuredClone(DEFAULT_DEVICES);
    const allIdx = fresh.map((_, i) => i);
    setDevices(fresh);
    setActiveIdx(0);
    setCompareIndices(allIdx);
    setCommittedCompareIndices(allIdx);
  };

  const handleSaveProject = async (downloadFile: boolean) => {
    const payload = buildProjectPayload({
      name: projectName,
      config: cfg,
      devices,
      activeIdx: safeActiveIdx,
      compareIndices,
      sweepRange: sanitizeSweepRange(sweepRange),
      savedConfigs,
    });
    setProjectName(payload.projectMeta.name);
    setLastSavedAt(payload.projectMeta.updatedAt);
    setSavedProjects((prev) => upsertLocalProject(prev, payload));
    if (downloadFile) {
      try {
        const res = await downloadProjectFile(payload);
        if (res.canceled) {
          onNotify(`已保存到本地列表（已取消另存为文件）`, 'info');
          return;
        }
        if (res.saved) {
          onNotify(`已保存工程并导出：${res.path || res.fileName}`, 'info');
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        onNotify(`工程已存至本地列表，但导出文件失败：${msg}`, 'warn');
      }
    } else {
      onNotify(`已保存工程「${payload.projectMeta.name}」到本地列表`, 'info');
    }
  };

  const handleOpenParsedProject = (project: MosfetWccaProject) => {
    const clonedDevices = structuredClone(project.devices);
    const normalizedCfg = normalizeOperatingConfig(project.config);
    const sanitizedRange = sanitizeSweepRange(project.sweepRange);
    setDevices(clonedDevices);
    setAppliedDynoFp(null);
    thermalSimHub.beginProject();
    deviceExchange.send();
    setCfg(normalizedCfg);
    setCommittedCfg(structuredClone(normalizedCfg));
    setActivePresetId(findMatchingPresetId(normalizedCfg));
    setActiveSavedConfigId(null);
    setActiveIdx(project.activeIdx);
    setCompareIndices([...project.compareIndices]);
    setCommittedCompareIndices([...project.compareIndices]);
    setSweepRange(sanitizedRange);
    setCommittedSweepRange(sanitizedRange);
    setProjectName(project.projectMeta.name);
    setLastSavedAt(project.projectMeta.updatedAt);
    if (project.savedConfigs && project.savedConfigs.length > 0) {
      setSavedConfigs((prev) => {
        const merged = [...structuredClone(project.savedConfigs!)];
        for (const item of prev) {
          if (!merged.some((m) => m.name === item.name)) merged.push(item);
        }
        return merged.slice(0, 50);
      });
    }
    onNotify(`已打开工程「${project.projectMeta.name}」（${clonedDevices.length} 颗器件）`, 'info');
  };

  const handleDeleteLocalProject = (id: string) => {
    setSavedProjects((prev) => prev.filter((e) => e.id !== id));
  };

  const handleNewProject = () => {
    const freshDevices = structuredClone(DEFAULT_DEVICES);
    const freshCfg = structuredClone(DEFAULT_CONFIG);
    const freshRange = { start: 5, end: 80, step: 5 };
    const allIdx = freshDevices.map((_, i) => i);
    setDevices(freshDevices);
    setAppliedDynoFp(null);
    thermalSimHub.beginProject();
    deviceExchange.send();
    setCfg(freshCfg);
    setCommittedCfg(structuredClone(freshCfg));
    setActivePresetId(AUTOMOTIVE_PRESETS[0].id);
    setActiveIdx(0);
    setCompareIndices(allIdx);
    setCommittedCompareIndices(allIdx);
    setSweepRange(freshRange);
    setCommittedSweepRange(freshRange);
    setProjectName(`12V_选型工程_${new Date().toISOString().slice(5, 10)}`);
    setLastSavedAt(null);
    onNotify('已新建默认车载 12V 选型工程', 'info');
  };

  const handleExportMultiPiExcel = async () => {
    try {
      const res = await exportMultiMosSweepToXlsx(projectName, devices, committedCfg, dualSweep);
      if (res.canceled) return;
      if (res.saved) {
        onNotify(`已导出多管 25°C/125°C P-I 曲线表（含 PWM 与 100% 直通 12 张独立曲线图）：${res.path || res.fileName}`, 'info');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onNotify(`导出多管 P-I 曲线表失败：${msg}`, 'warn');
    }
  };

  const handleExportExcel = async (currentsOverride?: number[], seriesOverride?: SweepSeries[]) => {
    try {
      const validCompare = committedCompareIndices.filter((i) => i >= 0 && i < devices.length);
      const targetIndices = validCompare.length > 0 ? validCompare : [safeActiveIdx];
      const sweepData =
        currentsOverride && seriesOverride
          ? { currents: currentsOverride, series: seriesOverride }
          : runSweepForDevices(
              devices,
              targetIndices,
              committedCfg,
              committedSweepRange.start,
              committedSweepRange.end,
              committedSweepRange.step,
            );
      const res = await exportWccaReportToXlsx(
        devices,
        safeActiveIdx,
        committedCfg,
        sweepData.currents,
        sweepData.series,
      );
      if (res.canceled) return;
      if (res.saved) {
        onNotify(`已导出 WCCA 选型报告：${res.path || res.fileName}`, 'info');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onNotify(`导出 WCCA 选型报告失败：${msg}`, 'warn');
    }
  };

  const handlePushWavePacket = (packet: WavePacket): boolean => {
    const built = convertWavePacketToScopeTab(packet);
    if (packet.options.align) {
      const tab=getActiveScopeTab?.();
      if (!tab) throw Error('请先打开参考波形并选中要对齐的通道。');
      const side=packet.options.six?'ah':packet.side==='LOW_SIDE'?'ls':'hs';
      const id=built.tab.mosSignalPrefix+packet.options.align.toLowerCase()+'_'+side;
      onSendTabToScope(edgeOverlay(tab,built.tab,id,!packet.options.falling));
    } else onSendTabToScope(built.tab);
    onNotify(
      packet.topology === 'STATIC_SWITCH'
        ? `已推送 ${built.summary.partNumber} (${packet.polarity === 'P' ? 'PMOS 负极性直通' : '常通直通'} · ${built.summary.cornerLabel}) ${built.summary.traceCount} 条波形至示波器：导通功耗 ${built.summary.pAvgEstW.toFixed(3)} W`
        : `已推送 ${built.summary.partNumber} (${built.summary.model} · ${built.summary.cornerLabel}) ${built.summary.traceCount} 条波形至示波器：${built.summary.sampleCount.toLocaleString()} 点 · ${packet.options.six?'三相窗口合计':''}交叠 ${built.summary.overlapW.toFixed(3)} W`,
      'info',
    );
    return true;
  };

  const navItems: { id: ActiveTab; label: string }[] = [
    { id: 'compare', label: '多管对比选型' },
    { id: 'wcca', label: '单管 WCCA 详评' },
    { id: 'library', label: '器件库与导入' },
  ];

  return (
    <div className="min-h-full bg-chassis text-fg flex flex-col">
      {/* Integrated Workspace Sub-Bar (matches FOC DynoLab visual rhythm & 3-theme tokens) */}
      <div className="bg-panel border-b border-line sticky top-0 z-20 px-4 py-2 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 min-w-0">
          <span className="text-xs font-semibold tracking-wide text-fg whitespace-nowrap shrink-0">
            MOSFET 车载 12V WCCA 选型台
          </span>
          <div className="flex items-center gap-0.5 wvp-seg-track rounded-sm p-0.5 text-[11px] font-medium overflow-x-auto">
            {navItems.map((item) => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setActiveTab(item.id)}
                  className="wvp-seg-btn wvp-seg-primary px-3 py-1 rounded-xs whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {item.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0 flex-wrap">
          {dynoSnapshot && (
            <button
              type="button"
              onClick={() => setShowDynoPreviewModal(true)}
              title="预览并将 FOC 测功台推送的稳态工况（严格换算 I_phase_RMS）应用到选型台 Typ 工况"
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-sm text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer border ${
                appliedDynoFp === dynoSnapshot.fingerprint
                  ? 'bg-emerald-950/50 border-emerald-500/60 text-emerald-200 hover:bg-emerald-900/50'
                  : 'bg-amber-950/60 border-amber-500/70 text-amber-200 hover:bg-amber-900/60'
              }`}
            >
              <Activity className="w-3.5 h-3.5" aria-hidden="true" />
              <span>
                {appliedDynoFp === dynoSnapshot.fingerprint ? '✓ 测功台工况已同步' : '载入测功台工况'}
              </span>
            </button>
          )}
          <button className="text-xs text-cyan-300 disabled:opacity-50 cursor-pointer" disabled={isDirty || !devices[safeActiveIdx]}
            onClick={()=>{
              deviceExchange.send({device:devices[safeActiveIdx],cfg:committedCfg});
              onNotify('已发送器件与驱动快照。在 FOC 测功台展开器件效率 MAP 查看。','info');
            }}>发送至测功台</button>
          <select className="bg-panel text-fg text-xs" aria-label="送热角点"  value={thermalCorner}
            onChange={e=>setThermalCorner(e.target.value as typeof thermalCorner)}>
            <option value="typ">送热 Typ</option><option value="max">Max 最劣单管</option><option value="min">Min</option>
          </select>
          <button
            type="button"
            disabled={isDirty || !devices[safeActiveIdx]}
            onClick={() => {
              setMultiTempUseBypass(committedCfg.topology === 'STATIC_SWITCH');
              setShowMultiTempModal(true);
            }}
            title="计算 MOSFET 在多个自定义结温下的损耗分项与 Rds(on)，一键导入「4. 多温损耗建模」（可选生成多温波形推到示波器）或直接送入「5. 多热源仿真」"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-elevated hover:bg-hover border border-emerald-500/60 text-emerald-200 rounded-sm text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <Thermometer className="w-3.5 h-3.5 text-emerald-300" aria-hidden="true" />
            <span>多温提损耗</span>
          </button>
          <button
            type="button"
            disabled={isDirty}
            onClick={() => {
              const dev = devices[safeActiveIdx];
              if (!dev) return;
              const built = buildPowerTempModelFromMosWcca({
                device: dev,
                cfg: committedCfg,
                channel: thermalCorner,
              });
              if (!built.ok || !built.model) {
                onNotify(`无法生成 ${dev.meta.part_number} 的 P(T) 曲线：${built.error || '当前工况无有效损耗'}`, 'warn');
                return;
              }
              const model = built.model;
              thermalSimHub.pushPowerModel(model);
              onNotify(
                `已将 ${dev.meta.part_number} 的 WCCA P(T) 功耗曲线送入「5. 多热源仿真」（${model.points[0].pTotalW.toFixed(2)}W@${model.points[0].tempC}°C → ${model.points[model.points.length - 1].pTotalW.toFixed(2)}W@${model.points[model.points.length - 1].tempC}°C）。`,
                'info',
              );
              onOpenThermalMultiSource?.();
            }}
            title="将当前选中 MOSFET 的 WCCA 功耗随温度曲线 P(Tj) 一键送入热工作台「5. 多热源仿真」"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-elevated hover:bg-hover border border-cyan-600/60 text-cyan-200 rounded-sm text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Flame className="w-3.5 h-3.5 text-amber-300" aria-hidden="true" />
            <span>送热仿真 P(T)</span>
          </button>
          <button
            type="button"
            disabled={isDirty}
            onClick={() => {
              const targetIndices =
                committedCompareIndices.length > 0 ? committedCompareIndices : [safeActiveIdx];
              const builtModels: PowerTempModel[] = [];
              const failed: string[] = [];
              for (const idx of targetIndices) {
                const dev = devices[idx];
                if (!dev) continue;
                const built = buildPowerTempModelFromMosWcca({
                  device: dev,
                  cfg: committedCfg,
                  channel: thermalCorner,
                });
                if (built.ok && built.model) {
                  builtModels.push(built.model);
                } else {
                  failed.push(dev.meta.part_number);
                }
              }
              if (builtModels.length === 0) {
                onNotify('选中的候选器件在当前工况下均未能生成有效 P(T) 曲线，请检查驱动或工况配置。', 'warn');
                return;
              }
              thermalSimHub.pushPowerModelsBatch(builtModels);
              onNotify(
                `已将 ${builtModels.length} 颗候选 MOS 的 WCCA P(T) 模型批量送入「5. 多热源仿真」供同板热对比${failed.length ? `（跳过 ${failed.length} 颗无效器件）` : ''}。`,
                'info',
              );
              onOpenThermalMultiSource?.();
            }}
            title="将已勾选的多颗对比 MOSFET 的 P(Tj) 曲线批量送入「5. 多热源仿真」，在相同 PCB 热网与 4 阶封装 RC 下对比最高结温"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-elevated hover:bg-hover border border-indigo-500/60 text-indigo-200 rounded-sm text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Layers className="w-3.5 h-3.5 text-indigo-300" aria-hidden="true" />
            <span>多管送热对比 ({committedCompareIndices.length || 1})</span>
          </button>
          <button
            type="button"
            onClick={() => handleExportExcel()}
            title="导出完整 WCCA 选型报告 (.xlsx，含 7 张明细表：多管对比 / 工况边界 / 电流扫描 / 损耗分项 / 桥臂直通校验 / 多管扫描对比 / 公式校核)"
            className="wvp-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-sm text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            <span>导出 WCCA 选型报告</span>
          </button>
        </div>
      </div>

      <main className="max-w-[1480px] w-full mx-auto px-4 lg:px-5 py-4 flex-1">
        <ProjectToolbar
          projectName={projectName}
          lastSavedAt={lastSavedAt}
          deviceCount={devices.length}
          savedProjects={savedProjects}
          onChangeProjectName={setProjectName}
          onSaveProject={handleSaveProject}
          onOpenParsedProject={handleOpenParsedProject}
          onDeleteLocalProject={handleDeleteLocalProject}
          onNewProject={handleNewProject}
          onNotify={onNotify}
        />

        {/* Phase 2: Real-waveform Measured Loss vs WCCA Envelope Reconciliation Card */}
        {!isDirty && measuredLossSnap && devices[safeActiveIdx] && (
          (() => {
            const activeDev = devices[safeActiveIdx];
            const reviewKey=JSON.stringify([measuredLossSnap.id, measuredLossSnap.revision,activeDev,committedCfg]);
            const accepted=checkedLoss?.key===reviewKey?checkedLoss.value:undefined;
            const report = reconcileMeasuredLossWithWcca(accepted??measuredLossSnap, activeDev, committedCfg);
            if(!accepted) report.overallStatus='not_available';
            if (!report.valid) return null;
            const statusColor = report.vdsPeakOverDerating?'border-rose-600 bg-rose-950/40':
              report.overallStatus === 'within_envelope'
                ? 'border-emerald-600/50 bg-emerald-950/25'
                : report.overallStatus === 'above_max'
                  ? 'border-rose-600/60 bg-rose-950/30'
                  : 'border-amber-600/60 bg-amber-950/25';
            const statusText = report.vdsPeakOverDerating?'⚠ Vds 超过耐压降额上限':!accepted?'工况待确认':
              report.overallStatus === 'within_envelope'
                ? '✓ 落在 WCCA [Min, Max] 包络内'
                : report.overallStatus === 'above_max'
                  ? '⚠ 超出 WCCA Max 上限'
                  : report.overallStatus==='below_min' ? '● 低于 WCCA Min 下限' : '工况待核对';
            return (
              <div className={`mb-3 rounded-sm border px-3 py-2 text-xs ${statusColor}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Scale className="w-3.5 h-3.5 text-cyan-300 shrink-0" />
                    <span className="font-semibold text-fg">
                      波形损耗对账 · {activeDev.meta.part_number}
                    </span>
                    <span className="text-[11px] font-mono text-fg-secondary">
                      来源: {measuredLossSnap.label}
                      {measuredLossSnap.tempC !== undefined ? ` @ ${measuredLossSnap.tempC.toFixed(0)}°C` : ''}
                    </span>
                    <span className="font-mono text-[11px] font-semibold text-cyan-200">{statusText}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowReconcileCard((prev) => !prev)}
                    className="text-[11px] text-fg-muted hover:text-fg underline cursor-pointer"
                  >
                    {showReconcileCard ? '收起明细' : '展开明细'}
                  </button>
                </div>
                {showReconcileCard && (
                  <div className="mt-2 space-y-1.5">
                    <MeasurementReview key={reviewKey} snapshot={measuredLossSnap} device={activeDev} cfg={committedCfg}
                      onApply={value=>setCheckedLoss(value?{key:reviewKey,value}:undefined)}/>
                    {accepted && <div className="overflow-x-auto">
                      <table className="w-full text-[11px] font-mono border-collapse">
                        <thead>
                          <tr className="border-b border-line/60 text-fg-muted text-left">
                            <th className="py-1 pr-2">对账项</th>
                            <th className="py-1 px-2 text-right">实测/提取值</th>
                            <th className="py-1 px-2 text-right">WCCA Min</th>
                            <th className="py-1 px-2 text-right">WCCA Typ</th>
                            <th className="py-1 px-2 text-right">WCCA Max</th>
                            <th className="py-1 px-2 text-right">较 Typ 偏差</th>
                            <th className="py-1 pl-2">落点结论</th>
                          </tr>
                        </thead>
                        <tbody>
                          {report.rows
                            .filter((r) => r.measured !== null)
                            .map((row) => (
                              <tr key={row.key} className="border-b border-line/30">
                                <td className="py-1 pr-2 text-fg">{row.label}</td>
                                <td className="py-1 px-2 text-right font-semibold text-cyan-200">
                                  {row.measured!.toFixed(3)} {row.unit}
                                </td>
                                <td className="py-1 px-2 text-right text-fg-secondary">
                                  {row.wccaMin !== null ? row.wccaMin.toFixed(3) : '--'}
                                </td>
                                <td className="py-1 px-2 text-right text-fg-secondary">
                                  {row.wccaTyp !== null ? row.wccaTyp.toFixed(3) : '--'}
                                </td>
                                <td className="py-1 px-2 text-right text-fg-secondary">
                                  {row.wccaMax !== null ? row.wccaMax.toFixed(3) : '--'}
                                </td>
                                <td className="py-1 px-2 text-right text-fg-secondary">
                                  {row.diffVsTypPct !== null
                                    ? `${row.diffVsTypPct >= 0 ? '+' : ''}${row.diffVsTypPct.toFixed(1)}%`
                                    : '--'}
                                </td>
                                <td
                                  className={`py-1 pl-2 font-semibold ${
                                    row.status === 'within_envelope'
                                      ? 'text-emerald-300'
                                      : row.status === 'above_max'
                                        ? 'text-rose-300'
                                        : 'text-amber-300'
                                  }`}
                                >
                                  {row.status === 'within_envelope'
                                    ? '包络内'
                                    : row.status === 'above_max'
                                      ? '超 Max'
                                      : row.status==='below_min'?'低 Min':'不可核对'}
                                </td>
                              </tr>
                            ))}
                        </tbody>
                      </table>
                    </div>}
                    <div className="text-[11px] text-fg-muted">{accepted && report.qrrDoubleCountGuardNote}</div>
                    {accepted && report.warnings.map((w, idx) => (
                      <div key={idx} className="text-[11px] text-amber-300">
                        ▲ {w}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })()
        )}

        {activeTab === 'library' ? (
          <LibraryTab
            devices={devices}
            activeIdx={safeActiveIdx}
            cfg={committedCfg}
            onSelectActive={(idx) => setActiveIdx(idx)}
            onUpdateDevice={handleUpdateDevice}
            onImportDevices={handleImportDevices}
            onAddDevice={handleAddDevice}
            onDeleteDevice={handleDeleteDevice}
            onResetLibrary={handleResetLibrary}
            onNotify={onNotify}
          />
        ) : (
          <div className="flex flex-col lg:flex-row gap-4 items-start">
            <ConfigSidebar
              cfg={cfg}
              activeDevice={devices[safeActiveIdx]}
              activePresetId={activePresetId}
              savedConfigs={savedConfigs}
              activeSavedConfigId={activeSavedConfigId}
              isDirty={isDirty}
              onChange={handleConfigChange}
              onApplyPreset={handleApplyPreset}
              onSaveSidebarConfig={handleSaveSidebarConfig}
              onSelectSavedConfig={handleSelectSavedConfig}
              onDeleteSavedConfig={handleDeleteSavedConfig}
              onResetConfig={handleResetConfig}
              onRunCompute={handleRunCompute}
            />

            <div className="flex-1 min-w-0 w-full">
              {activeTab === 'compare' && (
                <CompareTab
                  devices={devices}
                  activeIdx={safeActiveIdx}
                  draftCompareIndices={compareIndices}
                  committedCompareIndices={committedCompareIndices}
                  committedCfg={committedCfg}
                  draftSweepRange={sweepRange}
                  dualSweep={dualSweep}
                  customSweep={customSweep}
                  isDirty={isDirty}
                  onToggleCompare={handleToggleCompare}
                  onChangeDraftSweepRange={setSweepRange}
                  onRunCompute={handleRunCompute}
                  onInspectDevice={handleInspectDevice}
                  onExportMultiPiExcel={handleExportMultiPiExcel}
                  onSwitchToStatic={handleSwitchToStatic}
                />
              )}

              {activeTab === 'wcca' && (
                <WccaDetailTab
                  devices={devices}
                  activeIdx={safeActiveIdx}
                  cfg={committedCfg}
                  draftCfg={cfg}
                  committedSweepRange={committedSweepRange}
                  isDirty={isDirty}
                  onRunCompute={handleRunCompute}
                  onSelectActive={(idx) => setActiveIdx(idx)}
                  onPushWavePacket={handlePushWavePacket}
                  onSwitchToStatic={handleSwitchToStatic}
                />
              )}
            </div>
          </div>
        )}
      </main>

      {/* Phase 2: Explicit Non-Mutating Preview Modal for DynoLab Operating Point */}
      {showDynoPreviewModal && dynoSnapshot && (
        (() => {
          const preview = previewDynoOperatingPointForMosConfig(dynoSnapshot, cfg);
          return (
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="dynoToMosPreviewTitle"
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
              onClick={(e) => {
                if (e.target === e.currentTarget) setShowDynoPreviewModal(false);
              }}
            >
              <div className="bg-panel border border-line rounded-sm shadow-2xl w-full max-w-2xl overflow-hidden flex flex-col">
                <div className="flex items-center justify-between px-4 py-3 border-b border-line bg-elevated/60">
                  <div>
                    <h3 id="dynoToMosPreviewTitle" className="text-sm font-semibold text-fg">
                      载入 FOC 测功台工况预览（显式换算确认）
                    </h3>
                    <p className="text-[11px] text-fg-muted mt-0.5">
                      {dynoSnapshot.label} · 仅更新 Typ 并保留您的 Min/Max 容差带，不静默覆盖
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowDynoPreviewModal(false)}
                    className="p-1 text-fg-muted hover:text-fg cursor-pointer"
                    aria-label="关闭测功台工况预览"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <div className="p-4 space-y-3 max-h-[70vh] overflow-y-auto">
                  <div className="grid grid-cols-3 gap-2 text-[11px] font-mono bg-chassis/70 border border-line rounded-xs p-2.5">
                    <div>
                      <div className="text-fg-muted">测功台 dq 峰值</div>
                      <div className="text-fg font-semibold">
                        Id={dynoSnapshot.idPeakA.toFixed(2)}A, Iq={dynoSnapshot.iqPeakA.toFixed(2)}A
                      </div>
                    </div>
                    <div>
                      <div className="text-fg-muted">
                        {dynoSnapshot.isStall ? '堵转最劣相电流' : '换算相电流 RMS'}
                      </div>
                      <div className="text-cyan-300 font-semibold">
                        {dynoSnapshot.iPhaseRmsA.toFixed(3)} A
                      </div>
                    </div>
                    <div>
                      <div className="text-fg-muted">转速 / 电频率</div>
                      <div className="text-fg font-semibold">
                        {dynoSnapshot.rpm.toFixed(0)} rpm · {dynoSnapshot.feHz.toFixed(1)} Hz
                      </div>
                    </div>
                  </div>

                  <table className="w-full text-xs font-mono border-collapse">
                    <thead>
                      <tr className="border-b border-line text-fg-muted text-left">
                        <th className="py-1.5 pr-2">参数</th>
                        <th className="py-1.5 px-2">当前值</th>
                        <th className="py-1.5 px-2">导入后</th>
                        <th className="py-1.5 pl-2">说明</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.diffRows.map((row) => (
                        <tr key={row.field} className="border-b border-line/40">
                          <td className="py-1.5 pr-2 text-fg">{row.label}</td>
                          <td className="py-1.5 px-2 text-fg-muted">{row.beforeText}</td>
                          <td className={`py-1.5 px-2 font-semibold ${row.changed ? 'text-cyan-300' : 'text-fg-secondary'}`}>
                            {row.afterText} {row.unit !== '-' ? row.unit : ''}
                          </td>
                          <td className="py-1.5 pl-2 text-[11px] text-fg-muted">{row.note || ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>

                  {preview.warnings.length > 0 && (
                    <div className="rounded-xs border border-amber-500/50 bg-amber-950/30 p-2.5 space-y-1 text-[11px] text-amber-200">
                      {preview.warnings.map((w, idx) => (
                        <div key={idx} className="flex items-start gap-1.5">
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-400" />
                          <span>{w}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-line bg-elevated/40">
                  <button
                    type="button"
                    onClick={() => setShowDynoPreviewModal(false)}
                    className="px-3 py-1.5 text-xs border border-line rounded-sm text-fg-secondary hover:text-fg cursor-pointer"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCfg(preview.nextCfg);
                      setCommittedCfg(structuredClone(preview.nextCfg));
                      setActivePresetId(null);
                      setActiveSavedConfigId(null);
                      deviceExchange.send();
                      setAppliedDynoFp(dynoSnapshot.fingerprint);
                      setShowDynoPreviewModal(false);
                      onNotify(
                        `已应用测功台工况到 MOS 选型台（Vbus=${preview.nextCfg.vbus.typ}V，I=${preview.nextCfg.iload.typ}A，Fsw=${preview.nextCfg.fswKhz}kHz）并立即重算 WCCA。`,
                        'info',
                      );
                    }}
                    className="wvp-btn-primary inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-sm cursor-pointer"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>应用到选型工况并重算</span>
                  </button>
                </div>
              </div>
            </div>
          );
        })()
      )}
      {showMultiTempModal && devices[safeActiveIdx] && (
        (() => {
          const activeDev = devices[safeActiveIdx];
          const parsedTemps = parseCustomTempGrid(multiTempGridText);
          const previewBundle = buildMultiTempLossBundleFromMosWcca({
            device: activeDev,
            cfg: committedCfg,
            channel: thermalCorner,
            tempGridC: parsedTemps,
            useBypass: multiTempUseBypass,
          });
          const compareCount = committedCompareIndices.length > 0 ? committedCompareIndices.length : 1;

          const handleExecuteImport = (directToMultiSource: boolean) => {
            if (parsedTemps.length === 0) {
              onNotify('请输入至少一个有效结温点（例如 25, 50, 75, 100, 125, 150）。', 'warn');
              return;
            }
            const targetIndices =
              multiTempScope === 'compare' && committedCompareIndices.length > 0
                ? committedCompareIndices
                : [safeActiveIdx];

            const builtBundles: Array<{
              dev: MosfetDevice;
              bundle: ReturnType<typeof buildMultiTempLossBundleFromMosWcca>;
            }> = [];
            const failed: string[] = [];

            for (const idx of targetIndices) {
              const dev = devices[idx];
              if (!dev) continue;
              const bundle = buildMultiTempLossBundleFromMosWcca({
                device: dev,
                cfg: committedCfg,
                channel: thermalCorner,
                tempGridC: parsedTemps,
                useBypass: multiTempUseBypass,
              });
              if (bundle.ok && bundle.multiTempResult && bundle.powerModel) {
                builtBundles.push({ dev, bundle });
              } else {
                failed.push(dev.meta.part_number);
              }
            }

            if (builtBundles.length === 0) {
              onNotify(
                previewBundle.error || '当前工况下未能提取有效多温功耗，请检查驱动/结温配置。',
                'warn',
              );
              return;
            }

            const primaryEntry =
              builtBundles.find((item) => item.dev === activeDev) ?? builtBundles[0];
            const powerModels = builtBundles
              .map((item) => item.bundle.powerModel!)
              .filter(Boolean);

            let generatedWaveTab: TabState | undefined;
            if (multiTempGenerateWave) {
              const waveRes = buildMultiTempScopeTabFromMosWcca({
                device: primaryEntry.dev,
                cfg: committedCfg,
                channel: thermalCorner,
                tempGridC: parsedTemps,
                useBypass: multiTempUseBypass,
              });
              if (waveRes.ok && waveRes.tab) {
                generatedWaveTab = waveRes.tab;
              } else if (waveRes.error) {
                onNotify(`多温波形生成失败（仍将继续导入功耗数据）：${waveRes.error}`, 'warn');
              }
            }

            setShowMultiTempModal(false);

            if (directToMultiSource) {
              if (generatedWaveTab) {
                onSendTabToScope(generatedWaveTab);
              }
              if (powerModels.length >= 2) {
                thermalSimHub.pushPowerModelsBatch(powerModels);
              } else {
                thermalSimHub.pushPowerModel(powerModels[0]);
              }
              onNotify(
                `已将 ${powerModels.length} 颗 MOS 的 ${parsedTemps.length} 点多温 P(T) 模型送入「5. 多热源仿真」${failed.length ? `（跳过 ${failed.length} 颗无效器件）` : ''}。`,
                'info',
              );
              onOpenThermalMultiSource?.();
              return;
            }

            const payload: MosSelectorMultiTempImportPayload = {
              primaryDeviceName: primaryEntry.dev.meta.part_number,
              conditionLabel: primaryEntry.bundle.conditionLabel,
              tempGridC: parsedTemps,
              channel: thermalCorner,
              useBypass: multiTempUseBypass,
              multiTempResult: primaryEntry.bundle.multiTempResult!,
              powerModels,
              generatedWaveTab,
              warnings: primaryEntry.bundle.warnings,
            };
            onImportMultiTempLossToThermal?.(payload);
          };

          return (
            <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4">
              <div className="bg-surface border border-line rounded-sm shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col overflow-hidden">
                <div className="flex items-center justify-between px-4 py-3 border-b border-line bg-elevated/60">
                  <div className="flex items-center gap-2">
                    <Thermometer className="w-4 h-4 text-emerald-400" />
                    <h3 className="text-sm font-semibold text-fg">
                      多温度功耗提取 → 导入「4. 多温损耗建模」/「5. 多热源仿真」
                    </h3>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowMultiTempModal(false)}
                    className="p-1 text-fg-muted hover:text-fg cursor-pointer"
                    aria-label="关闭"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <div className="p-4 overflow-y-auto space-y-3 text-xs">
                  <div className="rounded-xs border border-line bg-panel/60 p-3 space-y-2.5">
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                      <div>
                        <label className="block text-[11px] text-fg-muted mb-1">提取器件范围</label>
                        <div className="flex gap-1.5">
                          <button
                            type="button"
                            onClick={() => setMultiTempScope('active')}
                            className={`flex-1 px-2 py-1 rounded-xs border text-[11px] cursor-pointer ${
                              multiTempScope === 'active'
                                ? 'bg-emerald-500/20 border-emerald-500/70 text-emerald-200 font-semibold'
                                : 'bg-surface border-line text-fg-secondary hover:text-fg'
                            }`}
                          >
                            当前管 ({activeDev.meta.part_number})
                          </button>
                          <button
                            type="button"
                            onClick={() => setMultiTempScope('compare')}
                            className={`px-2 py-1 rounded-xs border text-[11px] cursor-pointer whitespace-nowrap ${
                              multiTempScope === 'compare'
                                ? 'bg-indigo-500/20 border-indigo-500/70 text-indigo-200 font-semibold'
                                : 'bg-surface border-line text-fg-secondary hover:text-fg'
                            }`}
                          >
                            对比管 ({compareCount})
                          </button>
                        </div>
                      </div>

                      <div>
                        <label className="block text-[11px] text-fg-muted mb-1">WCCA 角点</label>
                        <select
                          value={thermalCorner}
                          onChange={(e) => setThermalCorner(e.target.value as 'typ' | 'min' | 'max')}
                          className="w-full bg-surface border border-line rounded-xs px-2 py-1 text-xs text-fg"
                        >
                          <option value="typ">Typ 典型值</option>
                          <option value="max">Max 最劣单管</option>
                          <option value="min">Min 最小值</option>
                        </select>
                      </div>

                      <div>
                        <label className="block text-[11px] text-fg-muted mb-1">工作模式</label>
                        <div className="flex gap-1.5">
                          <button
                            type="button"
                            onClick={() => setMultiTempUseBypass(false)}
                            disabled={committedCfg.topology === 'STATIC_SWITCH'}
                            className={`flex-1 px-2 py-1 rounded-xs border text-[11px] cursor-pointer disabled:opacity-40 ${
                              !multiTempUseBypass
                                ? 'bg-cyan-500/20 border-cyan-500/70 text-cyan-200 font-semibold'
                                : 'bg-surface border-line text-fg-secondary'
                            }`}
                          >
                            PWM 开关
                          </button>
                          <button
                            type="button"
                            onClick={() => setMultiTempUseBypass(true)}
                            className={`flex-1 px-2 py-1 rounded-xs border text-[11px] cursor-pointer ${
                              multiTempUseBypass
                                ? 'bg-amber-500/20 border-amber-500/70 text-amber-200 font-semibold'
                                : 'bg-surface border-line text-fg-secondary'
                            }`}
                          >
                            100% 直通
                          </button>
                        </div>
                      </div>
                    </div>

                    <div>
                      <div className="flex items-center justify-between gap-2 mb-1">
                        <label className="text-[11px] text-fg-muted">
                          结温扫描点 (°C，逗号或空格分隔 · 已解析 {parsedTemps.length} 点)
                        </label>
                        <div className="flex items-center gap-1">
                          {[
                            { label: '标准 6 点', val: '25, 50, 75, 100, 125, 150' },
                            { label: '车规 4 点', val: '25, 85, 125, 150' },
                            { label: '宽温 6 点', val: '-40, 25, 85, 125, 150, 175' },
                          ].map((preset) => (
                            <button
                              key={preset.label}
                              type="button"
                              onClick={() => setMultiTempGridText(preset.val)}
                              className="px-1.5 py-0.5 text-[10px] rounded-xs border border-line bg-surface text-fg-secondary hover:text-fg cursor-pointer"
                            >
                              {preset.label}
                            </button>
                          ))}
                        </div>
                      </div>
                      <input
                        type="text"
                        value={multiTempGridText}
                        onChange={(e) => setMultiTempGridText(e.target.value)}
                        placeholder="25, 50, 75, 100, 125, 150"
                        className="w-full bg-surface border border-line rounded-xs px-2.5 py-1.5 font-mono text-xs text-fg"
                      />
                    </div>

                    <label className="flex items-start gap-2 pt-1 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={multiTempGenerateWave}
                        onChange={(e) => setMultiTempGenerateWave(e.target.checked)}
                        className="mt-0.5 accent-cyan-400"
                      />
                      <span className="text-[11px] text-fg-secondary leading-relaxed">
                        <strong className="text-fg">同时生成多温波形推到示波器</strong>
                        （不勾选时仅导入多温功耗表 / P(Tj) / Rds(on) 曲线与 .lib，无需生成波形；勾选后额外生成包含全部温度步进的示波器标签页，替代 LTspice `.step temp` 提取流程）
                      </span>
                    </label>
                  </div>

                  {previewBundle.ok ? (
                    <div className="rounded-xs border border-line overflow-x-auto">
                      <div className="px-3 py-1.5 bg-elevated/50 border-b border-line flex items-center justify-between text-[11px]">
                        <span className="font-semibold text-fg">
                          预览：{activeDev.meta.part_number} · {previewBundle.conditionLabel}
                        </span>
                        <span className="font-mono text-emerald-300">
                          {previewBundle.rows[0].pTotalW.toFixed(3)} W @ {previewBundle.rows[0].tjC}°C →{' '}
                          {previewBundle.rows[previewBundle.rows.length - 1].pTotalW.toFixed(3)} W @{' '}
                          {previewBundle.rows[previewBundle.rows.length - 1].tjC}°C
                        </span>
                      </div>
                      <table className="w-full text-left border-collapse font-mono text-[11px] tabular-nums">
                        <thead>
                          <tr className="border-b border-line text-fg-muted bg-panel/40">
                            <th className="py-1.5 px-2.5">结温 Tj</th>
                            <th className="py-1.5 px-2 text-right">导通 (W)</th>
                            <th className="py-1.5 px-2 text-right">开通 (W)</th>
                            <th className="py-1.5 px-2 text-right">关断 (W)</th>
                            <th className="py-1.5 px-2 text-right">死区+Qrr (W)</th>
                            <th className="py-1.5 px-2 text-right">Coss+门极 (W)</th>
                            <th className="py-1.5 px-2 text-right font-semibold text-fg">总功耗 (W)</th>
                            <th className="py-1.5 px-2.5 text-right text-sky-300">Rds(on) (mΩ)</th>
                          </tr>
                        </thead>
                        <tbody>
                          {previewBundle.rows.map((r) => (
                            <tr key={r.tjC} className="border-b border-line/40">
                              <td className="py-1 px-2.5 text-amber-200 font-semibold">{r.tjC} °C</td>
                              <td className="py-1 px-2 text-right">{r.pCondW.toFixed(3)}</td>
                              <td className="py-1 px-2 text-right text-emerald-300">{r.pTurnOnW.toFixed(3)}</td>
                              <td className="py-1 px-2 text-right text-rose-300">{r.pTurnOffW.toFixed(3)}</td>
                              <td className="py-1 px-2 text-right text-amber-300">{r.pFreewheelW.toFixed(3)}</td>
                              <td className="py-1 px-2 text-right text-fg-secondary">{r.pUnclassifiedW.toFixed(3)}</td>
                              <td className="py-1 px-2 text-right font-semibold text-fg">{r.pTotalW.toFixed(3)}</td>
                              <td className="py-1 px-2.5 text-right text-sky-300">{r.rdsOnMohm.toFixed(2)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div className="rounded-xs border border-amber-500/50 bg-amber-950/30 p-3 text-amber-200 text-xs flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
                      <span>{previewBundle.error || '当前结温点无法计算出有效功耗，请调整工况或温度列表。'}</span>
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-t border-line bg-elevated/40">
                  <span className="text-[11px] text-fg-muted">
                    {multiTempScope === 'compare' && compareCount > 1
                      ? `主表展示当前管，同时缓存全部 ${compareCount} 颗对比管供多热源仿真对比`
                      : '导入后可直接导出 SPICE .lib 或一键送入「5. 多热源仿真」'}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setShowMultiTempModal(false)}
                      className="px-3 py-1.5 text-xs border border-line rounded-sm text-fg-secondary hover:text-fg cursor-pointer"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={!previewBundle.ok}
                      onClick={() => handleExecuteImport(true)}
                      className="px-3 py-1.5 text-xs border border-cyan-500/60 bg-cyan-500/10 text-cyan-200 hover:bg-cyan-500/20 rounded-sm font-medium cursor-pointer disabled:opacity-40"
                    >
                      直接送入「5. 多热源仿真」
                    </button>
                    <button
                      type="button"
                      disabled={!previewBundle.ok}
                      onClick={() => handleExecuteImport(false)}
                      className="wvp-btn-primary inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-sm cursor-pointer disabled:opacity-40"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>导入到「4. 多温损耗建模」</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          );
        })()
      )}
    </div>
  );
};

export default MosSelectorApp;
