import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, AlertTriangle, Check, ChevronDown, Copy, Cpu, Download, Flame, PlusCircle } from 'lucide-react';
import { MotorParams, SVPWM_LINEAR_LIMIT } from '../../modules/focDyno/motorPhysics';
import { resolveParamsForSolver } from '../../modules/focDyno/demoData';
import { MAX_EXPORT_SAMPLES, ExporterModulationMode, synthesizeSixMosWaveform } from '../../modules/focDyno/thermalExporter';
import {
  FocThermalHandoffPayload,
  buildOscilloscopeTabFromSixMos,
  buildThermalHandoffFromSixMos,
  buildDynoMissionStage,
  computeDynoHandoffFingerprint,
} from '../../modules/focDyno/scopeBridge';
import { FocMissionStage, FocMosParams, getFocMosRdsFactorAtTj } from '../../modules/focThermal';
import { buildOperatingPointSnapshotFromDyno } from '../../integration/dynoToMosBridge';
import { thermalSimHub } from '../../integration/hub';
import { TabState } from '../../types/models';
import { MultiChannelWaveChart } from './Charts';
import { SmoothNumberInput } from './SmoothNumberInput';
import { ScopeBoundNumberField, useScopeFieldBindings } from './ScopeBoundNumberField';
import { useFocChartPalette } from './chartTheme';
import { LtspiceMotorExportCard } from './LtspiceMotorExportCard';

interface Tab3Props {
  params: MotorParams;
  onChangeParams: (next: MotorParams) => void;
  exportPoint: { vMeasV: number; iBusA: number; nRpm: number };
  onChangeExportPoint: (pt: { vMeasV: number; iBusA: number; nRpm: number }) => void;
  onSendTabToScope: (tab: TabState) => void;
  onSendToSixMosThermal: (payload: FocThermalHandoffPayload) => void;
  onSendOperatingPointToMosSelector?: () => void;
  onAppendMissionStage?: (stage: FocMissionStage) => void;
  lastHandoffFp?: string | null;
  onHandoffSuccess?: (fp: string) => void;
  onSolvedModDepthChange?: (info: { modDepthM: number; modulation: ExporterModulationMode; label: string } | null) => void;
  onNotify: (msg: string) => void;
}

export const Tab3ThermalExport: React.FC<Tab3Props> = ({
  params,
  onChangeParams,
  exportPoint,
  onChangeExportPoint,
  onSendTabToScope,
  onSendToSixMosThermal,
  onSendOperatingPointToMosSelector,
  onAppendMissionStage,
  lastHandoffFp,
  onHandoffSuccess,
  onSolvedModDepthChange,
  onNotify,
}) => {
  const { clearBindings } = useScopeFieldBindings();
  const chartPalette = useFocChartPalette();
  const [branch, setBranch] = useState<{ key: string; iq: number }>();
  const branchKey = JSON.stringify([exportPoint, params]);
  const confirmedIqA = branch?.key === branchKey ? branch.iq : undefined;
  const [tAmbC, setTAmbC] = useState<number>(Number.NaN);
  const [fsHz, setFsHz] = useState<number>(Number.NaN);
  const [durationS, setDurationS] = useState<number>(Number.NaN);
  const [modulation, setModulation] = useState<ExporterModulationMode>('SVPWM');
  const [includeDuty, setIncludeDuty] = useState(false);
  const [rdsRefTempC, setRdsRefTempC] = useState<number>(Number.NaN);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showManualCopy, setShowManualCopy] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const exportMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!exportMenuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExportMenuOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [exportMenuOpen]);

  const currentHandoffFp = useMemo(
    () =>
      computeDynoHandoffFingerprint({
        exportPoint: { ...exportPoint, confirmedIqA },
        tAmbC,
        modulation,
        includeDuty,
        rdsRefTempC,
        params,
      }),
    [exportPoint, confirmedIqA, tAmbC, modulation, includeDuty, rdsRefTempC, params]
  );

  const handoffStatus: 'never' | 'synced' | 'stale' = !lastHandoffFp
    ? 'never'
    : lastHandoffFp === currentHandoffFp
    ? 'synced'
    : 'stale';

  const solverParams = useMemo(() => resolveParamsForSolver(params), [params]);

  const synth = useMemo(() => {
    if (
      !solverParams ||
      !Number.isFinite(exportPoint.vMeasV) ||
      exportPoint.vMeasV <= 0 ||
      !Number.isFinite(exportPoint.iBusA) ||
      !Number.isFinite(exportPoint.nRpm) ||
      !Number.isFinite(tAmbC) ||
      !Number.isFinite(fsHz) ||
      fsHz < 1000 ||
      !Number.isFinite(durationS) ||
      durationS < 0.05
    ) {
      return null;
    }
    return synthesizeSixMosWaveform(
      {
        vMeasV: exportPoint.vMeasV,
        iBusA: exportPoint.iBusA,
        nRpm: exportPoint.nRpm,
        tAmbC,
        fsHz,
        durationS,
        modulation,
        includeDuty,
        confirmedIqA,
      },
      solverParams
    );
  }, [exportPoint, confirmedIqA, tAmbC, fsHz, durationS, modulation, includeDuty, solverParams]);

  const previewSamples = useMemo(() => {
    if (!synth) return [];
    const { samples, summary } = synth;
    if (samples.length === 0) return [];
    if (summary.isStall || summary.feHz < 1) {
      return samples.slice(0, Math.min(samples.length, 400));
    }
    const threeCyclesS = Math.min(durationS, Math.max(0.015, 3 / summary.feHz));
    const maxCount = Math.min(samples.length, Math.max(60, Math.round(threeCyclesS * fsHz)));
    return samples.slice(0, maxCount);
  }, [synth, durationS, fsHz]);

  const needsIqConfirmation = Boolean(
    synth && synth.pointResult.alerts.iqSignAmbiguous && !synth.pointResult.iqBranchConfirmed
  );
  const canExport = Boolean(synth && !synth.error && !needsIqConfirmation);

  const handleDownloadCsv = () => {
    if (!synth) return;
    if (needsIqConfirmation) {
      onNotify('请确认 Iq 分支后导出。');
      return;
    }
    if (synth.error || !synth.csvContent) return;
    const blob = new Blob([synth.csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `foc_6mos_${exportPoint.nRpm.toFixed(0)}rpm_${synth.summary.iqPeakA.toFixed(2)}A_${fsHz}Hz.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 500);
  };

  const handleViewInScope = () => {
    if (!synth) return;
    if (needsIqConfirmation) {
      onNotify('请确认 Iq 分支后送入示波器。');
      return;
    }
    const tab = buildOscilloscopeTabFromSixMos(synth, exportPoint.nRpm);
    if (!tab) {
      onNotify(synth.error || '当前工况无物理实数解，无法生成示波器波形。');
      return;
    }
    onSendTabToScope(tab);
  };

  useEffect(() => {
    if (!onSolvedModDepthChange) return;
    if (synth?.summary && Number.isFinite(synth.summary.mCmd) && synth.summary.mCmd > 0) {
      onSolvedModDepthChange({
        modDepthM: synth.summary.mCmd,
        modulation,
        label: `Tab 3 稳态工况 (${exportPoint.nRpm.toFixed(0)} RPM, ${exportPoint.vMeasV.toFixed(1)} V)`,
      });
    }
  }, [synth?.summary?.mCmd, modulation, exportPoint.nRpm, exportPoint.vMeasV, onSolvedModDepthChange]);

  const convertedRds25MOhm = useMemo(() => {
    if (!Number.isFinite(params.rdsOnMOhm) || !Number.isFinite(rdsRefTempC)) return Number.NaN;
    if (rdsRefTempC === 25) return params.rdsOnMOhm;
    // Reuse shared MOS Thermal Rds(on)-Tj temperature scaling factor
    const mosStub = { rdsOn25Mohm: params.rdsOnMOhm, tempCoeffAlphaPerC: 0.0045 } as FocMosParams;
    const factor = getFocMosRdsFactorAtTj(mosStub, rdsRefTempC);
    return params.rdsOnMOhm / factor;
  }, [params.rdsOnMOhm, rdsRefTempC]);

  const handleImportToThermal = () => {
    if (!synth || !solverParams) return;
    const payload = buildThermalHandoffFromSixMos(synth, solverParams, exportPoint.nRpm, tAmbC, {
      rdsRefTempC: Number.isFinite(rdsRefTempC) ? rdsRefTempC : 25,
    });
    if (!payload) {
      onNotify(synth.error || '请依据相电流或电流指令确认 Iq 分支后再送入热仿真。');
      return;
    }
    onSendToSixMosThermal(payload);
    onHandoffSuccess?.(currentHandoffFp);
  };

  const handleAppendMissionStage = () => {
    if (!onAppendMissionStage || !synth || !solverParams) return;
    const stage = buildDynoMissionStage(
      synth,
      solverParams,
      durationS,
      Number.isFinite(rdsRefTempC) ? rdsRefTempC : 25
    );
    if (!stage) {
      onNotify(synth.error || '请依据相电流或电流指令确认 Iq 分支后再追加阶段。');
      return;
    }
    onAppendMissionStage(stage);
  };

  const handleSendToMosSelector = () => {
    if (!synth || !solverParams) return;
    if (needsIqConfirmation) {
      onNotify('存在双根/符号歧义，请先确认 Iq 分支后再发送到 MOS 选型台。');
      return;
    }
    if (synth.error) {
      onNotify(synth.error);
      return;
    }
    const snap = buildOperatingPointSnapshotFromDyno({
      vBusV: synth.summary.vBusCapV,
      idPeakA: 0,
      iqPeakA: synth.summary.iqPeakA,
      isStall: synth.summary.isStall,
      rpm: exportPoint.nRpm,
      feHz: synth.summary.feHz,
      modulationMode: synth.summary.modulationMode,
      modDepthM: synth.summary.mCmd,
      normalizedDepth: synth.summary.mNormCmd,
      phiCmdDeg: synth.summary.phiCmdDeg,
      fswKhz: solverParams.fSwKhz,
      tDeadNs: solverParams.tDeadNs,
      tAmbC: synth.summary.tAmbC,
      torqueNm: synth.pointResult.tEstNm,
      mechanicalPowerW: synth.pointResult.pOutW,
    });
    thermalSimHub.pushDynoOperatingPoint(snap);
    onNotify(
      `已发送当前测功台工况到 MOS 选型台（${snap.isStall ? `堵转最劣相电流 ${snap.iPhaseRmsA.toFixed(2)} A` : `Iq 峰值 ${snap.iqPeakA.toFixed(2)} A → 相电流 RMS ${snap.iPhaseRmsA.toFixed(2)} A`}，Vbus=${snap.vBusV.toFixed(2)} V）。`,
    );
    onSendOperatingPointToMosSelector?.();
  };

  const copyValue = (key: string, val: string) => {
    navigator.clipboard?.writeText(val);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1400);
  };

  const summary = synth?.summary ?? null;
  const pointResult = synth?.pointResult ?? null;
  const fmt = (v: number | undefined, d: number) => (v !== undefined && Number.isFinite(v) ? v.toFixed(d) : '--');

  const summaryRows: Array<{ key: string; label: string; value: string; hint?: string; highlight?: boolean }> = [
    { key: 'ia', label: 'Phase Ia (A)', value: 'Ia', hint: '自动映射 Ia 列' },
    { key: 'ib', label: 'Phase Ib (A)', value: 'Ib', hint: '自动映射 Ib 列' },
    { key: 'ic', label: 'Phase Ic (or -Ia-Ib)', value: 'Ic', hint: 'Auto: Ic = -(Ia + Ib)' },
    { key: 'vbus', label: 'Vbus (V)', value: fmt(summary?.vBusCapV, 3), hint: '自动映射 Vbus_cap 通道与常值备选' },
    { key: 'tamb', label: 'T_amb (°C)', value: fmt(summary?.tAmbC ?? tAmbC, 1) },
    { key: 'fsw', label: 'MOS PWM 开关频率 Fsw (kHz)', value: fmt(params.fSwKhz, 2), hint: '此值来自电机/逆变器参数，直接用于六管稳态开关损耗；与下方辅助波形导出采样率 fs 不同。' },
    { key: 'mod', label: 'Modulation', value: includeDuty ? `${modulation} (含 Duty_A/B/C)` : modulation, hint: summary?.modulationNote },
    {
      key: 'm_cmd',
      label: 'Mod Depth m_cmd [上限 1.1547] (热评估写入值)',
      value: fmt(summary?.mCmd, 4),
      hint: `电机端 m_motor = ${fmt(summary?.mMotor, 4)} · 归一化 m_norm = ${fmt(summary?.mNormCmd, 4)}`,
      highlight: true,
    },
    {
      key: 'phi_cmd',
      label: 'PF Angle φ_cmd (°) [4象限 -180~+180]',
      value: fmt(summary?.phiCmdDeg, 2),
      hint: `电机端 φ_motor = ${fmt(summary?.phiDeg, 2)}°`,
      highlight: true,
    },
    {
      key: 'fe',
      label: '电频率 f_e (Hz)',
      value: fmt(summary?.feHz, 2),
      hint: summary
        ? summary.isStall
          ? '堵转状态: 单相最大直流偏相 (Ia=Iq, Ib=Ic=-Iq/2)'
          : `Iq 峰值 = ${fmt(summary.iqPeakA, 3)} A (RMS ${fmt(summary.iphRmsA, 3)} A)`
        : '待填写工况与电机参数后计算',
    },
  ];

  const writtenThermalRows: Array<{ key: string; label: string; value: string; hint?: string; highlight?: boolean }> = [
    ...summaryRows,
    {
      key: 't_dead',
      label: '死区时间 t_dead (ns)',
      value: fmt(params.tDeadNs, 1),
    },
    {
      key: 'rs_stall',
      label: '绕组相电阻 R_s (Ω)',
      value: fmt(pointResult?.rsOhm, 5),
      hint: '堵转热量估算及闭环核对备选',
    },
  ];

  return (
    <div className="space-y-4">
      {/* Steady-state point & Export Configuration */}
      <div className="dyno-card space-y-4 rounded-md border p-4">
      {pointResult && (pointResult.alerts.iqSignAmbiguous || pointResult.iqCandidatesA.length > 1 || pointResult.iqBranchConfirmed) && (
        <div className="dyno-alert-warn flex flex-wrap items-center justify-between gap-3 rounded-md border px-3.5 py-2.5 text-xs">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <div className="min-w-0">
              <div className="font-semibold">检测到双根/符号歧义，请先确认 Iq 物理分支</div>
              <div className="opacity-85">请依据实测相电流或控制器指令选定正确分支，确认前将锁定热交接与导出操作。</div>
            </div>
          </div>
          <label className="flex items-center gap-2 shrink-0">
            <span className="font-semibold whitespace-nowrap">Iq 分支:</span>
            <select
              aria-label="确认 Iq 物理分支"
              className="dyno-input rounded-sm border px-2.5 py-1 font-mono text-xs font-semibold focus:outline-none cursor-pointer"
              value={confirmedIqA ?? ''}
              onChange={(event) =>
                setBranch(event.target.value === '' ? undefined : { key: branchKey, iq: Number(event.target.value) })
              }
            >
              <option value="">待确认（预览取 |Iq| 最小解）</option>
              {pointResult.iqCandidatesA.map((candidate) => (
                <option key={candidate} value={candidate}>
                  {candidate >= 0 ? '+' : ''}{candidate.toFixed(4)} A
                </option>
              ))}
            </select>
            <span className={`rounded-xs border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${needsIqConfirmation ? 'dyno-alert-warn' : 'dyno-alert-ok'}`}>
              {needsIqConfirmation ? '待确认' : '已确认'}
            </span>
          </label>
        </div>
      )}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold dyno-text-primary">稳态工况求解与 6-MOS 热交接</h3>
            <p className="text-xs dyno-text-muted">
              测功台负责工况求解与电气参数来源；MOS Thermal 负责开关损耗、热网络评估与多阶段任务剖面
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`rounded-xs border px-2 py-1 font-mono text-[11px] whitespace-nowrap ${
                handoffStatus === 'synced'
                  ? 'dyno-alert-ok'
                  : handoffStatus === 'stale'
                  ? 'dyno-alert-warn'
                  : 'dyno-well dyno-text-muted'
              }`}
              title={
                handoffStatus === 'synced'
                  ? '当前工况参数与最近一次导入 MOS Thermal 的版本一致'
                  : handoffStatus === 'stale'
                  ? '参数或工况点已修改，点击右侧主按钮重新导入热仿真'
                  : '尚未向 MOS Thermal 导入当前稳态工况'
              }
            >
              {handoffStatus === 'synced'
                ? '✓ 已同步至热仿真'
                : handoffStatus === 'stale'
                ? '● 参数已变更，需重新导入'
                : '未导入热仿真'}
            </span>

            <button
              type="button"
              disabled={!canExport}
              title={
                !synth
                  ? '请先填写左侧电机核心参数（p、Ke\'、R_LL）及下方工况点、环境温度、采样率与导出时长'
                  : synth.error
                  ? synth.error
                  : needsIqConfirmation
                  ? '存在双根/符号歧义，请先在上方“Iq 分支”下拉框确认物理分支'
                  : '将当前恒定稳态工况导入 MOS Thermal 6-MOS 工作台'
              }
              onClick={handleImportToThermal}
              className="dyno-btn-primary inline-flex items-center gap-1.5 rounded-sm px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
            >
              <Flame className="h-3.5 w-3.5" />
              {!synth
                ? '待填写工况与参数'
                : synth.error
                ? '工况无解'
                : needsIqConfirmation
                ? '请先确认 Iq 分支'
                : '导入恒定工况到 MOS Thermal'}
            </button>

            <button
              type="button"
              disabled={!canExport}
              title={
                canExport
                  ? '将当前测功台稳态工况（严格换算 I_phase_RMS = √(Id²+Iq²)/√2）发送到 MOS 选型台进行多管 WCCA 选型预览'
                  : '请先完成有效稳态工况求解并确认 Iq 分支'
              }
              onClick={handleSendToMosSelector}
              className="dyno-btn-ghost inline-flex items-center gap-1.5 rounded-sm border border-cyan-500/50 px-3 py-1.5 text-xs font-semibold text-cyan-200 whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
            >
              <Cpu className="h-3.5 w-3.5 text-cyan-300" />
              <span>当前工况选管</span>
            </button>

            <div className="relative" ref={exportMenuRef}>
              <button
                type="button"
                aria-expanded={exportMenuOpen}
                aria-haspopup="menu"
                onClick={() => setExportMenuOpen((prev) => !prev)}
                className="dyno-btn-ghost inline-flex items-center gap-1.5 rounded-sm border px-3 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer"
              >
                <span>输出</span>
                <ChevronDown className="h-3.5 w-3.5" />
              </button>

              {exportMenuOpen && (
                <div
                  role="menu"
                  className="dyno-card absolute right-0 top-full z-30 mt-1.5 w-56 rounded-sm border p-1 shadow-xl"
                >
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!canExport}
                    onClick={() => {
                      setExportMenuOpen(false);
                      handleViewInScope();
                    }}
                    className="flex w-full items-center gap-2 rounded-xs px-2.5 py-1.5 text-left text-xs dyno-text-primary hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                  >
                    <Activity className="h-3.5 w-3.5 shrink-0 dyno-accent-text" />
                    <span>在示波器查看三相波形</span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    disabled={!canExport}
                    onClick={() => {
                      setExportMenuOpen(false);
                      handleDownloadCsv();
                    }}
                    className="flex w-full items-center gap-2 rounded-xs px-2.5 py-1.5 text-left text-xs dyno-text-primary hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                  >
                    <Download className="h-3.5 w-3.5 shrink-0" />
                    <span>下载 CSV ({synth?.samples.length ?? 0} 点)</span>
                  </button>

                  {onAppendMissionStage && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={!canExport}
                      onClick={() => {
                        setExportMenuOpen(false);
                        handleAppendMissionStage();
                      }}
                      className="flex w-full items-center gap-2 rounded-xs px-2.5 py-1.5 text-left text-xs dyno-text-primary hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                      title="将当前已标定 FOC 工况点直接追加为 MOS Thermal Tab 4 多阶段任务剖面的一个阶段"
                    >
                      <PlusCircle className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                      <span>+ 追加为热任务剖面阶段</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          <label className="block text-xs">
            <span className="mb-1 block dyno-text-muted">实测 V_meas (V)</span>
            <ScopeBoundNumberField
              fieldId="tab3.vMeas"
              label="导出工况 V_meas"
              kind="voltage"
              targetUnit="V"
              step={0.1}
              value={exportPoint.vMeasV}
              placeholder="--"
              ariaLabel="导出工况 V_meas"
              onChange={(v) => onChangeExportPoint({ ...exportPoint, vMeasV: v })}
              className="dyno-input w-full rounded-sm border px-2 py-1.5 font-mono text-xs tabular-nums focus:outline-none"
            />
          </label>
          <label className="block text-xs">
            <span className="mb-1 block dyno-text-muted">母线 I_bus (A)</span>
            <ScopeBoundNumberField
              fieldId="tab3.iBus"
              label="导出工况 I_bus"
              kind="current"
              targetUnit="A"
              step={0.01}
              value={exportPoint.iBusA}
              placeholder="--"
              ariaLabel="导出工况 I_bus"
              onChange={(v) => onChangeExportPoint({ ...exportPoint, iBusA: v })}
              className="dyno-input w-full rounded-sm border px-2 py-1.5 font-mono text-xs tabular-nums focus:outline-none"
            />
          </label>
          <label className="block text-xs">
            <span className="mb-1 block dyno-text-muted">转速 n (RPM, 0=堵转)</span>
            <ScopeBoundNumberField
              fieldId="tab3.nRpm"
              label="导出工况转速 n"
              kind="speed"
              targetUnit="RPM"
              step={50}
              value={exportPoint.nRpm}
              placeholder="--"
              ariaLabel="导出工况转速 n"
              onChange={(v) => onChangeExportPoint({ ...exportPoint, nRpm: v })}
              className="dyno-input w-full rounded-sm border px-2 py-1.5 font-mono text-xs tabular-nums focus:outline-none"
            />
          </label>
          <label className="block text-xs">
            <span className="mb-1 block dyno-text-muted">环境温度 T_amb (°C)</span>
            <ScopeBoundNumberField
              fieldId="tab3.tAmb"
              label="环境温度 T_amb"
              kind="temperature"
              targetUnit="°C"
              step={1}
              value={tAmbC}
              placeholder="--"
              ariaLabel="环境温度 T_amb"
              onChange={setTAmbC}
              className="dyno-input w-full rounded-sm border px-2 py-1.5 font-mono text-xs tabular-nums focus:outline-none"
            />
          </label>
          <label className="block text-xs">
            <span className="mb-1 block dyno-text-muted" title="仅控制导出/预览 CSV 的采样率，不是 MOS 损耗模型中的 PWM 开关频率">导出采样率 f_s (Hz)</span>
            <SmoothNumberInput
              step={1000}
              min={1000}
              max={200000}
              value={fsHz}
              placeholder="--"
              ariaLabel="采样率 f_s"
              onChange={(v) => setFsHz(Number.isFinite(v) ? Math.max(1000, Math.round(v)) : Number.NaN)}
              className="dyno-input w-full rounded-sm border px-2.5 py-1.5 font-mono text-xs tabular-nums focus:outline-none"
            />
          </label>
          <label className="block text-xs">
            <span className="mb-1 block dyno-text-muted" title="仅控制合成波形导出的记录长度，不影响恒定工况平均损耗与稳态热平衡">导出时长 (s)</span>
            <SmoothNumberInput
              step={0.05}
              min={0.05}
              max={20}
              value={durationS}
              placeholder="--"
              ariaLabel="导出时长"
              onChange={(v) => setDurationS(Number.isFinite(v) ? Math.max(0.05, Math.min(20, v)) : Number.NaN)}
              className="dyno-input w-full rounded-sm border px-2.5 py-1.5 font-mono text-xs tabular-nums focus:outline-none"
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t dyno-border pt-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="dyno-text-muted">采样率快捷:</span>
            {[10000, 20000, 50000].map((rate) => (
              <button
                key={rate}
                type="button"
                onClick={() => setFsHz(rate)}
                className={`rounded-xs border px-2 py-0.5 font-mono text-[11px] transition-colors cursor-pointer ${
                  fsHz === rate ? 'dyno-seg-active border-transparent' : 'dyno-btn-ghost'
                }`}
              >
                {rate / 1000} kHz
              </button>
            ))}
            <span className="mx-1 dyno-text-muted">|</span>
            <select
              aria-label="PWM 调制方式"
              value={modulation}
              onChange={(e) => setModulation(e.target.value as ExporterModulationMode)}
              className="dyno-input rounded-xs border px-1.5 py-0.5 font-mono text-[11px] focus:outline-none"
            >
              <option value="SVPWM">SVPWM</option>
              <option value="DPWM1">DPWM1</option>
            </select>
            <label className="inline-flex items-center gap-1.5 cursor-pointer select-none text-[11px] dyno-text-secondary">
              <input
                type="checkbox"
                checked={includeDuty}
                onChange={(e) => setIncludeDuty(e.target.checked)}
                className="accent-accent cursor-pointer"
              />
              <span title="仅把理想周期平均 Duty 导出到 Scope；恒定损耗求解会由 Vdc、m、PF 和调制方式独立重建平均 Duty">导出辅助 Duty_A/B/C</span>
            </label>
          </div>
          <div className="font-mono text-[11px] tabular-nums dyno-text-muted">
            Iq={fmt(summary?.iqPeakA, 3)} A · T_est={fmt(pointResult?.tEstNm, 4)} N·m · I_idle={fmt(params.iIdleA, 3)} A · η_inv={fmt(params.etaInv, 3)}
            {(pointResult?.alerts.cmdSat || pointResult?.alerts.motorSat) && (
              <span className="ml-2 inline-flex items-center gap-1 text-amber-400">
                <AlertTriangle className="h-3 w-3" />
                调制比超 {SVPWM_LINEAR_LIMIT.toFixed(4)}
              </span>
            )}
          </div>
        </div>

        <details className="border-t dyno-border pt-2 text-xs">
          <summary className="cursor-pointer select-none flex items-center justify-between text-[11px] dyno-text-muted hover:dyno-text-primary">
            <span>高级核对：Dyno Rds 参考结温折算（估算 Rds25 = {Number.isFinite(convertedRds25MOhm) ? `${convertedRds25MOhm.toFixed(2)} mΩ` : '--'}）</span>
            <span className="font-mono text-[10px]">展开</span>
          </summary>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {[25, 85, 100].map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => {
                    clearBindings(['tab3.rdsRefTempC']);
                    setRdsRefTempC(t);
                  }}
                  className={`rounded-xs border px-2 py-0.5 font-mono text-[11px] cursor-pointer ${
                    rdsRefTempC === t ? 'dyno-seg-active border-transparent' : 'dyno-btn-ghost'
                  }`}
                >
                  {t}°C{t === 25 ? ' (Rds25)' : ' (热态)'}
                </button>
              ))}
              <ScopeBoundNumberField
                fieldId="tab3.rdsRefTempC"
                label="Rds 参考结温"
                kind="temperature"
                targetUnit="°C"
                value={rdsRefTempC}
                min={-40}
                max={175}
                step={5}
                placeholder="--"
                ariaLabel="Rds 参考结温"
                onChange={(v) => setRdsRefTempC(Number.isFinite(v) ? Math.max(-40, Math.min(175, v)) : Number.NaN)}
                wrapClassName="!w-auto"
                className="dyno-input !w-16 rounded-sm border px-2 py-0.5 font-mono text-[11px] text-right tabular-nums"
              />
              <span className="font-mono text-[11px] dyno-accent-text">
                → Rds25 = {Number.isFinite(convertedRds25MOhm) ? `${convertedRds25MOhm.toFixed(2)} mΩ` : '--'}
              </span>
            </div>
            <span className="text-[11px] dyno-text-muted">防止热态 Rds 叠加 α 温升系数造成双重放大</span>
          </div>
        </details>

        {synth?.error && <div className="dyno-alert-danger rounded-sm border px-3.5 py-2 text-xs">✖ {synth.error}</div>}
        {synth?.clampedByLimit && (
          <div className="dyno-alert-warn rounded-sm border px-3.5 py-2 text-xs">
            ▲ 请求时长 {synth.requestedDurationS.toFixed(3)} s（需 {synth.requestedSamples.toLocaleString()} 点）超出 {MAX_EXPORT_SAMPLES.toLocaleString()} 点上限，实际仅导出{' '}
            <strong className="font-mono">{synth.actualDurationS.toFixed(3)} s</strong>（{synth.exportedSamples.toLocaleString()} 行），会直接缩短后续热预热与稳态收敛观察窗口。
          </div>
        )}
      </div>

      {/* Main Split: Waveform Preview + Copyable 6-MOS Summary Card */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        <div className="space-y-3 xl:col-span-7">
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-semibold tracking-wide dyno-text-primary">
              导出波形预览 ({!summary ? '待填写工况与导出参数' : summary.isStall ? '堵转单相直流偏相 Ia=Iq, Ib=Ic=-Iq/2' : `三相正弦 Ia, Ib, Ic @ f_e = ${summary.feHz.toFixed(2)} Hz`})
            </h4>
            <span className="font-mono text-[11px] dyno-text-muted">
              预览前 {previewSamples.length} 点 / 全长 {synth?.samples.length ?? 0} 点
            </span>
          </div>

          {previewSamples.length > 0 && synth ? (
            <>
              <MultiChannelWaveChart
                times={previewSamples.map((s) => s.timeS)}
                yLabel="相电流 (A)"
                height={292}
                series={[
                  { label: 'Ia (A)', color: chartPalette.primary, values: previewSamples.map((s) => s.iaA) },
                  { label: 'Ib (A)', color: chartPalette.secondary, values: previewSamples.map((s) => s.ibA) },
                  { label: 'Ic (A)', color: chartPalette.tertiary, values: previewSamples.map((s) => s.icA) },
                ]}
              />
              <div className="dyno-card rounded-md border p-3.5">
                <div className="mb-1.5 text-[11px] dyno-text-muted">CSV 前 4 行格式预览 (UTF-8, Time 单位: s)</div>
                <pre className="overflow-x-auto font-mono text-[11px] leading-relaxed tabular-nums dyno-text-secondary">
                  {synth.csvContent.split('\n').slice(0, 5).join('\n')}
                </pre>
              </div>
            </>
          ) : (
            <div
              className={`dyno-card flex h-64 items-center justify-center rounded-md border px-6 text-center text-sm ${
                synth?.error ? 'text-rose-400' : 'dyno-text-muted'
              }`}
            >
              {synth?.error
                ? '当前输入工况无物理实数解，请调整 V_meas / I_bus / n 后导出。'
                : '请先填写左侧电机核心参数（p、Ke\'、R_LL）以及上方工况点（V_meas / I_bus / n）、环境温度、采样率与导出时长。'}
            </div>
          )}
        </div>

        {/* Handoff Preview Card (Two-group split: Written vs Preserved) */}
        <div className="dyno-card space-y-3 rounded-md border p-3.5 xl:col-span-5">
          <div className="flex flex-wrap items-start justify-between gap-2 border-b dyno-border pb-2">
            <div>
              <h4 className="text-sm font-semibold dyno-text-primary">交接参数预览</h4>
              <p className="mt-0.5 text-[11px] leading-relaxed dyno-text-muted">
                点击“导入恒定工况到 MOS Thermal”时同步左侧工况至热工作台；热网路与开关能量系数仍以热仿真面板为准。
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowManualCopy((prev) => !prev)}
              className={`rounded-xs border px-2 py-1 text-[11px] font-medium whitespace-nowrap cursor-pointer ${
                showManualCopy ? 'dyno-seg-active border-transparent' : 'dyno-btn-ghost'
              }`}
              title="展开/收起逐行复制按钮"
            >
              {showManualCopy ? '收起复制' : '手动复制'}
            </button>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-semibold dyno-accent-text">将写入 MOS Thermal 的工况参数</span>
              <span className="font-mono dyno-text-muted">
                {includeDuty ? '含 Duty_A/B/C' : '不含 Duty'}
              </span>
            </div>
            <div className="divide-y dyno-divide max-h-[340px] overflow-y-auto pr-1">
              {writtenThermalRows.map((row) => (
                <div
                  key={row.key}
                  className={`flex items-center justify-between gap-3 py-1.5 ${
                    row.highlight ? 'dyno-highlight-row -mx-1 rounded-xs px-1.5' : ''
                  }`}
                >
                  <div className="min-w-0">
                    <div className="text-xs font-medium dyno-text-primary">{row.label}</div>
                    {row.hint && <div className="font-mono text-[11px] dyno-text-muted">{row.hint}</div>}
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <span
                      className={`font-mono text-xs font-semibold tabular-nums ${
                        row.highlight ? 'dyno-accent-text' : 'dyno-text-primary'
                      }`}
                    >
                      {row.value}
                    </span>
                    {showManualCopy && (
                      <button
                        type="button"
                        onClick={() => copyValue(row.key, row.value)}
                        className="dyno-btn-ghost rounded-xs border p-1 cursor-pointer"
                        title="复制数值"
                        aria-label={`复制 ${row.label}`}
                      >
                        {copiedKey === row.key ? <Check className="h-3 w-3 dyno-alert-ok" /> : <Copy className="h-3 w-3" />}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="border-t dyno-border pt-2 text-[11px] dyno-text-muted">
            器件参数（Rds(on)、Vsd、α、Esw/Eoss/Qrr、热网络）仍以 MOS Thermal 面板配置为准，交接时不会被覆盖。
          </div>
        </div>
      </div>

      {/* Y / Delta LTspice Motor Model Exporter bound to current steady-state operating point */}
      <LtspiceMotorExportCard
        params={params}
        operatingPoint={{
          vBusV: summary?.vBusCapV ?? exportPoint.vMeasV,
          iBusA: exportPoint.iBusA,
          nRpm: exportPoint.nRpm,
          iqA: summary?.iqPeakA,
          tEstNm: pointResult?.tEstNm,
          mCmd: summary?.mCmd,
          phiCmdDeg: summary?.phiCmdDeg,
        }}
        provenanceNote={`Tab 3 Steady-State Point (${Number.isFinite(exportPoint.nRpm) ? `${exportPoint.nRpm.toFixed(0)} RPM` : '--'}, ${Number.isFinite(exportPoint.vMeasV) ? `${exportPoint.vMeasV.toFixed(2)} V` : '--'})`}
        onNotify={onNotify}
      />
    </div>
  );
};
