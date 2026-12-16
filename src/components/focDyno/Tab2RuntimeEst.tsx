import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  FileSpreadsheet,
  Sliders,
  Upload,
} from 'lucide-react';
import {
  MotorParams,
  SVPWM_LINEAR_LIMIT,
  SinglePointResult,
  forwardVerifyPoint,
  isMonotonicTimestamps,
  processRuntimeLogWithAudit,
  solveSinglePoint,
} from '../../modules/focDyno/motorPhysics';
import { RawRuntimeLogEntry, resolveParamsForSolver } from '../../modules/focDyno/demoData';
import {
  CalibrationReport,
  detectHeaderEngineeringScale,
  parseSpreadsheetFile,
} from '../../modules/focDyno/dynoCalibrator';
import { badSample } from '../../modules/focDyno/benchEvents';
import { usable } from '../../modules/focDyno/benchSolve';
import {
  ScopeCurrentUnit,
  ScopeSpeedUnit,
  buildOscilloscopeTabFromBatchLog,
  extractRuntimeLogWithAudit,
} from '../../modules/focDyno/scopeBridge';
import { getStepFilteredChannels, remapChannelIdForStep } from '../../modules/scopeNavigation';
import { TabState } from '../../types/models';
import { BenchReview, BenchTimeline } from './BenchReview';
import { MultiChannelWaveChart } from './Charts';
import { SmoothNumberInput } from './SmoothNumberInput';
import { ScopeBoundNumberField } from './ScopeBoundNumberField';
import { useFocChartPalette } from './chartTheme';

interface Tab2Props {
  params: MotorParams;
  report: CalibrationReport | null;
  stale: boolean;
  reportKey: string;
  logRows: RawRuntimeLogEntry[];
  logFileName: string;
  activeScopeTab: TabState | null;
  onUpdateLog: (rows: RawRuntimeLogEntry[], fileName: string) => void;
  onSendPointToExport: (pt: { vMeasV: number; iBusA: number; nRpm: number }) => void;
  onSendTabToScope: (tab: TabState) => void;
  onSolvedModDepthChange?: (info: { modDepthM: number; modulation: 'SVPWM' | 'DPWM1' | 'SPWM'; label: string } | null) => void;
  onNotify: (msg: string) => void;
}

const MODE_LABELS: Record<SinglePointResult['mode'], string> = {
  motoring: '母线供电 (DC input)',
  regen: '发电制动 (Regen)',
  zero_drift: '空载零漂死区 (Iq=0)',
  regen_limit: '✖ 超发电极限 (Δ<0)',
  invalid_bus: '✖ 母线压降异常',
};

export const Tab2RuntimeEst: React.FC<Tab2Props> = ({
  params,
  report,
  stale,
  reportKey,
  logRows,
  logFileName,
  activeScopeTab,
  onUpdateLog,
  onSendPointToExport,
  onSendTabToScope,
  onSolvedModDepthChange,
  onNotify,
}) => {
  const chartPalette = useFocChartPalette();
  const [subMode, setSubMode] = useState<'reverse' | 'forward' | 'batch'>('reverse');

  // Single point inverse state (initialized blank)
  const [vMeas, setVMeas] = useState<number>(Number.NaN);
  const [iBus, setIBus] = useState<number>(Number.NaN);
  const [nRpm, setNRpm] = useState<number>(Number.NaN);
  const [branchSelection, setBranchSelection] = useState<{ key: string; iq: number } | undefined>(undefined);

  // Forward verification state (initialized blank)
  const [fwdIq, setFwdIq] = useState<number>(Number.NaN);
  const [fwdN, setFwdN] = useState<number>(Number.NaN);
  const [fwdV, setFwdV] = useState<number>(Number.NaN);

  // Batch runtime filter (optional, blank = no filtering)
  const [filterMs, setFilterMs] = useState<number>(Number.NaN);
  const [batchChartView, setBatchChartView] = useState<'currents' | 'mod' | 'voltages'>('currents');

  // Oscilloscope channel import drawer state
  const [showScopePicker, setShowScopePicker] = useState(false);
  const scopeChannels = useMemo(() => {
    if (!activeScopeTab) return [];
    return getStepFilteredChannels(activeScopeTab);
  }, [activeScopeTab]);

  const [selVbusId, setSelVbusId] = useState<string>('__const__');
  const [constVbusV, setConstVbusV] = useState<number>(Number.NaN);
  const [selIbusId, setSelIbusId] = useState<string>('');
  const [currentUnit, setCurrentUnit] = useState<ScopeCurrentUnit>('A');
  const [selSpeedId, setSelSpeedId] = useState<string>('__const__');
  const [constSpeedRpm, setConstSpeedRpm] = useState<number>(Number.NaN);
  const [speedUnit, setSpeedUnit] = useState<ScopeSpeedUnit>('rpm');
  const [scopeExtractWarnings, setScopeExtractWarnings] = useState<string[]>([]);
  const [scopeVbusScaleNote, setScopeVbusScaleNote] = useState<string | null>(null);
  const [reconstructedLogKey, setReconstructedLogKey] = useState<string | null>(null);
  const logTimeReconstructed = logRows.length > 0 && reconstructedLogKey === logFileName;

  useEffect(() => {
    if (!activeScopeTab) return;
    setSelVbusId((prev) =>
      prev === '__const__' || !prev
        ? prev
        : remapChannelIdForStep(activeScopeTab, prev, { fallbackToFirst: false }) || '__const__'
    );
    setSelIbusId((prev) =>
      !prev ? prev : (remapChannelIdForStep(activeScopeTab, prev, { fallbackToFirst: true }) ?? '')
    );
    setSelSpeedId((prev) =>
      prev === '__const__' || !prev
        ? prev
        : remapChannelIdForStep(activeScopeTab, prev, { fallbackToFirst: false }) || '__const__'
    );
  }, [activeScopeTab?.id, activeScopeTab?.ltspiceStepFilter]);

  const solverParams = useMemo(() => resolveParamsForSolver(params), [params]);

  const branchKey = `${vMeas}|${iBus}|${nRpm}`;
  const confirmedIqA = branchSelection?.key === branchKey ? branchSelection.iq : undefined;

  const singleRes = useMemo(() => {
    if (!solverParams || !Number.isFinite(vMeas) || vMeas <= 0 || !Number.isFinite(iBus) || !Number.isFinite(nRpm)) {
      return null;
    }
    return solveSinglePoint(vMeas, iBus, nRpm, solverParams, confirmedIqA);
  }, [vMeas, iBus, nRpm, solverParams, confirmedIqA]);

  const canUsePoint = !!singleRes && usable(singleRes) && !stale && report?.status !== 'failed';

  useEffect(() => {
    if (!onSolvedModDepthChange) return;
    if (subMode !== 'reverse' || !canUsePoint || !singleRes || !(singleRes.mCmd > 0)) {
      onSolvedModDepthChange(null);
      return;
    }
    onSolvedModDepthChange({
      modDepthM: singleRes.mCmd,
      modulation: 'SVPWM',
      label: `Tab 2 稳态 ${Math.round(singleRes.nRpm)} RPM`,
    });
  }, [onSolvedModDepthChange, subMode, canUsePoint, singleRes]);

  const fwdRes = useMemo(() => {
    if (!solverParams || !Number.isFinite(fwdIq) || !Number.isFinite(fwdN) || !Number.isFinite(fwdV) || fwdV <= 0) {
      return null;
    }
    return forwardVerifyPoint(fwdIq, fwdN, fwdV, solverParams);
  }, [fwdIq, fwdN, fwdV, solverParams]);

  const logAudit = useMemo(() => {
    if (logRows.length === 0 || !solverParams) {
      return {
        rows: [],
        filterDiagnostics: {
          gapCount: 0,
          gapThresholdSec: 0,
          segmentCount: 0,
          isolatedIndices: [] as number[],
          lowCoverageIndices: [] as number[],
        },
      };
    }
    const effectiveFilterMs = Number.isFinite(filterMs) && filterMs > 0 ? filterMs : 0;
    return processRuntimeLogWithAudit(logRows, effectiveFilterMs, solverParams);
  }, [logRows, filterMs, solverParams]);
  const logProcessed = logAudit.rows;
  const logFilterDiag = logAudit.filterDiagnostics;

  const batchAlertsSummary = useMemo(() => {
    let invalidSample = 0;
    let lowSpeed = 0;
    let cmdSat = 0;
    let motorSat = 0;
    let lowFreq = 0;
    let regenLimit = 0;
    let zeroDrift = 0;
    let invalidBus = 0;
    let iqSignAmbiguous = 0;
    for (const r of logProcessed) {
      if (badSample(r)) {
        invalidSample++;
        continue;
      }
      if (r.result.alerts.lowSpeed) lowSpeed++;
      if (r.result.alerts.cmdSat) cmdSat++;
      if (r.result.alerts.motorSat) motorSat++;
      if (r.result.alerts.lowFreqThermal) lowFreq++;
      if (r.result.alerts.regenLimit) regenLimit++;
      if (r.result.alerts.zeroDrift) zeroDrift++;
      if (r.result.alerts.invalidBus) invalidBus++;
      if (r.result.alerts.iqSignAmbiguous) iqSignAmbiguous++;
    }
    return { invalidSample, lowSpeed, cmdSat, motorSat, lowFreq, regenLimit, zeroDrift, invalidBus, iqSignAmbiguous };
  }, [logProcessed]);

  const isLogTimeMonotonic = useMemo(
    () => (logRows.length < 2 ? true : isMonotonicTimestamps(logRows.map((r) => r.timeS))),
    [logRows]
  );

  const handleLogUpload = async (file: File | undefined) => {
    if (!file) return;
    try {
      const ds = await parseSpreadsheetFile(file);
      const find = (re: RegExp) => ds.headers.find((h) => re.test(h.trim().toLowerCase())) || '';
      const tCol = find(/^(time|t(_?(s|ms|us|µs|μs|ns|min))?(\s*[\[(（].*[\])）])?)$|time|timestamp|t_?sec|时间/);
      const vCol = find(/v_?bus|v_?meas|vbus|volt|电压/);
      const iCol = find(/i_?bus|ibus|curr|电流/);
      const nCol = find(/n_?rpm|rpm|speed|转速/);

      if (!vCol || !iCol || !nCol) {
        onNotify('运行日志必须至少包含 V_bus/V_meas、I_bus、n_rpm 三列。');
        return;
      }

      const detectTimeMultiplier = (header: string): number => {
        const lower = header.toLowerCase();
        if (/(\bms\b|msec|\(ms\)|\[ms\]|_ms$|毫秒)/.test(lower)) return 1e-3;
        if (/(\bus\b|usec|µs|μs|\(us\)|\[us\]|_us$|微秒)/.test(lower)) return 1e-6;
        if (/(\bns\b|nsec|\(ns\)|\[ns\]|_ns$|纳秒)/.test(lower)) return 1e-9;
        if (/(\bmin\b|\(min\)|\[min\]|分钟)/.test(lower)) return 60;
        return 1;
      };
      const tMult = tCol ? detectTimeMultiplier(tCol) : 1;
      const vScale = detectHeaderEngineeringScale(vCol, 'voltage');
      const iScale = detectHeaderEngineeringScale(iCol, 'current');
      const nScale = detectHeaderEngineeringScale(nCol, 'speed');
      const badUnit = [vScale, iScale, nScale].find((u) => u.invalidToken);
      if (badUnit?.invalidToken) {
        onNotify(`运行日志单位「${badUnit.invalidToken}」无法安全换算，请将列单位改为 V/mV、A/mA、RPM/krpm 或 rad/s。`);
        return;
      }

      const parseTimeStringSec = (raw: unknown): number => {
        if (typeof raw !== 'string') return Number.NaN;
        const m = raw.trim().match(/^(\d{1,2}):(\d{2}):(\d{2}(?:\.\d+)?)$/);
        if (!m) return Number.NaN;
        return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
      };

      let tStrBase = Number.NaN;
      const parsed: RawRuntimeLogEntry[] = [];
      for (let idx = 0; idx < ds.rows.length; idx++) {
        const row = ds.rows[idx];
        const vRaw = Number(row[vCol]);
        const iRaw = Number(row[iCol]);
        const nRaw = Number(row[nCol]);
        if (!Number.isFinite(vRaw) || !Number.isFinite(iRaw) || !Number.isFinite(nRaw)) continue;

        let t = idx * 0.002;
        if (tCol) {
          const rawT = row[tCol];
          const numT = Number(rawT);
          if (Number.isFinite(numT) && String(rawT).trim() !== '') {
            t = numT * tMult;
          } else {
            const hms = parseTimeStringSec(rawT);
            if (Number.isFinite(hms)) {
              if (!Number.isFinite(tStrBase)) tStrBase = hms;
              t = hms - tStrBase;
            } else {
              throw new Error(`第 ${idx + 2} 行 Time 单元格无效；检测到 Time 列后禁止回退到合成 2 ms 时间轴。`);
            }
          }
        }

        const v = vRaw * vScale.scale;
        const i = iRaw * iScale.scale;
        const n = nRaw * nScale.scale;
        if (!Number.isFinite(v) || v <= 0 || !Number.isFinite(i) || !Number.isFinite(n)) {
          throw new Error(`第 ${idx + 2} 行 V_bus/I_bus/n_rpm 转换后无效（V_bus 必须大于 0）。`);
        }
        if (parsed.length > 0 && t <= parsed[parsed.length - 1].timeS) {
          throw new Error(`第 ${idx + 2} 行 Time 重复或倒退；请先按时间升序整理运行日志。`);
        }
        parsed.push({ timeS: t, vMeasV: v, iBusA: i, nRpm: n });
      }

      if (parsed.length === 0) {
        onNotify('未解析出有效的运行日志数值行。');
        return;
      }
      const importWarnings: string[] = [];
      if (!tCol) importWarnings.push('文件未包含 Time 列，按原始行号以 500 Sa/s（2 ms）重建时间轴。');
      if (!vScale.unit) importWarnings.push('V_bus 列未声明单位，按 V 处理。');
      if (!iScale.unit) importWarnings.push('I_bus 列未声明单位，按 A 处理。');
      if (!nScale.unit) importWarnings.push('n_rpm 列未声明单位，按 RPM 处理。');
      setScopeExtractWarnings(importWarnings);
      setScopeVbusScaleNote(null);
      setReconstructedLogKey(!tCol ? ds.fileName : null);
      onUpdateLog(parsed, ds.fileName);
    } catch (err) {
      onNotify(`读取运行日志失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const detectUnitFromChannel = (chId: string): ScopeCurrentUnit => {
    const ch = activeScopeTab?.channels[chId];
    return ch && /\bma\b/i.test((ch.unit || '').trim()) ? 'mA' : 'A';
  };

  const openScopeChannelImporter = () => {
    if (!activeScopeTab || scopeChannels.length === 0) {
      onNotify('当前示波器无已加载通道，请先在示波器打开波形文件。');
      return;
    }
    const guess = (re: RegExp) => scopeChannels.find((c) => re.test(c.name.toLowerCase()))?.id || '';
    const vGuess = guess(/v_?bus|vbus|v_?meas|bat|dc/);
    const iGuess = guess(/i_?bus|ibus|idc|i_?bat|i_?in/) || scopeChannels[0].id;
    const sGuess = guess(/rpm|speed|omega|freq/);

    setSelVbusId(vGuess || '__const__');
    setSelIbusId(iGuess);
    setCurrentUnit(detectUnitFromChannel(iGuess));
    setSelSpeedId(sGuess || '__const__');
    setShowScopePicker(true);
  };

  const confirmScopeImport = () => {
    if (!activeScopeTab) return;
    const ibusCh = activeScopeTab.channels[selIbusId];
    if (!ibusCh) {
      onNotify('请选择有效的母线电流通道。');
      return;
    }
    const vbusCh = selVbusId !== '__const__' ? activeScopeTab.channels[selVbusId] || null : null;
    const speedCh = selSpeedId !== '__const__' ? activeScopeTab.channels[selSpeedId] || null : null;
    if (!vbusCh && (!Number.isFinite(constVbusV) || constVbusV <= 0)) {
      onNotify('请填写大于 0 的固定母线电压，或选择示波器 Vbus 通道。');
      return;
    }
    if (!speedCh && !Number.isFinite(constSpeedRpm)) {
      onNotify('请填写固定转速 RPM，或选择示波器转速通道。');
      return;
    }
    const polePairsSafe = Number.isFinite(params.polePairs) && params.polePairs >= 1 ? Math.round(params.polePairs) : 1;
    const audit = extractRuntimeLogWithAudit({
      vbusCh,
      vbusConstV: constVbusV,
      ibusCh,
      currentUnit,
      speedCh,
      speedConstRpm: constSpeedRpm,
      speedUnit,
      polePairs: polePairsSafe,
      maxPoints: 4000,
    });
    if (audit.rows.length < 2) {
      onNotify('提取到的有效采样点少于 2 个，无法生成运行日志。');
      return;
    }
    setScopeExtractWarnings(audit.warnings);
    setScopeVbusScaleNote(
      vbusCh && audit.vbusScaleV !== 1
        ? `已按 Vbus 通道单位 "${vbusCh.unit}" 自动乘以 ${audit.vbusScaleV} 换算为 V`
        : null
    );
    setReconstructedLogKey(null);
    onUpdateLog(audit.rows, `Scope_${activeScopeTab.fileName}`);
    setShowScopePicker(false);
  };

  const handlePushBatchToScope = () => {
    const tab = buildOscilloscopeTabFromBatchLog(logProcessed, logFileName);
    if (!tab) {
      onNotify('日志不足或时间戳无效（NaN、重复、倒退），无法生成可靠时间轴；请检查日志时间列。');
      return;
    }
    onSendTabToScope(tab);
  };

  const renderAlertsBar = (res: SinglePointResult, sp: MotorParams) => {
    const hasAnyWarn =
      res.alerts.lowSpeed ||
      res.alerts.cmdSat ||
      res.alerts.motorSat ||
      res.alerts.lowFreqThermal ||
      res.alerts.regenLimit ||
      res.alerts.invalidBus ||
      res.alerts.iqSignAmbiguous;

    return (
      <div className="dyno-card rounded-sm border p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-xs font-semibold tracking-wide dyno-text-primary">物理安全状态与工程边界实时诊断</h4>
          <div className="flex items-center gap-2 font-mono text-xs tabular-nums">
            <span className="dyno-text-muted">工况判别:</span>
            <span
              className={
                res.mode === 'invalid_bus' || res.mode === 'regen_limit'
                  ? 'font-semibold'
                  : res.mode === 'zero_drift'
                  ? 'dyno-accent-text font-semibold'
                  : 'dyno-alert-ok font-semibold'
              }
              style={res.mode === 'invalid_bus' || res.mode === 'regen_limit' ? { color: 'var(--danger)' } : undefined}
            >
              {MODE_LABELS[res.mode]}
            </span>
          </div>
        </div>

        {(res.alerts.invalidBus || res.alerts.regenLimit) && (
          <div className="dyno-alert-danger rounded-sm border px-3.5 py-2 text-xs">
            {res.alerts.invalidBus
              ? `✖ 母线端有效电压塌陷：V_meas (${res.vMeasV.toFixed(2)}V) - I_bus·R_line <= 0.1V，物理无解。`
              : `✖ 该工况超出发电回馈最大制动功率极限 (Δ < 0)，控制器已无法反推有效相电流，已严格阻止全零输出。`}
          </div>
        )}

        {(res.alerts.iqSignAmbiguous || res.iqCandidatesA.length > 1 || res.iqBranchConfirmed) && (
          <div className="dyno-alert-warn flex flex-wrap items-center justify-between gap-2 rounded-sm border px-3.5 py-2 text-xs">
            <span>
              ▲ 该输入存在多个 Iq 解。当前仅预览候选解，需确认，请依据实测相电流或控制指令确认分支。
            </span>
            <label className="flex items-center gap-2 shrink-0">
              <span className="font-semibold whitespace-nowrap">Iq 分支:</span>
              <select
                aria-label="确认 Tab 2 Iq 物理分支"
                className="dyno-input rounded-sm border px-2 py-0.5 font-mono text-xs font-semibold focus:outline-none cursor-pointer"
                value={confirmedIqA ?? ''}
                onChange={(event) =>
                  setBranchSelection(
                    event.target.value === '' ? undefined : { key: branchKey, iq: Number(event.target.value) }
                  )
                }
              >
                <option value="">待确认（预览候选解）</option>
                {res.iqCandidatesA.map((candidate) => (
                  <option key={candidate} value={candidate}>
                    {candidate >= 0 ? '+' : ''}
                    {candidate.toFixed(4)} A
                  </option>
                ))}
              </select>
              <span
                className={`rounded-xs border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                  res.iqBranchConfirmed ? 'dyno-alert-ok' : 'dyno-alert-warn'
                }`}
              >
                {res.iqBranchConfirmed ? '已确认' : '待确认'}
              </span>
            </label>
          </div>
        )}

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
          <div
            className={`flex items-start gap-2 rounded-sm border px-3 py-2 text-xs ${
              res.alerts.zeroDrift ? 'dyno-alert-info' : 'dyno-well dyno-text-muted'
            }`}
          >
            <Sliders className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div>
              <div className="font-medium dyno-text-primary">微电流零漂保护 (|I_net| &lt; {sp.iDeadbandA.toFixed(3)} A)</div>
              <div className="mt-0.5 font-mono text-[11px] tabular-nums">
                {res.alerts.zeroDrift
                  ? `零漂死区 (I_net=${res.iNetA.toFixed(3)}A)，Iq=0 空载滑行 (-P0)`
                  : `正常区间 (I_net=${res.iNetA.toFixed(3)} A)`}
              </div>
            </div>
          </div>

          <div
            className={`flex items-start gap-2 rounded-sm border px-3 py-2 text-xs ${
              res.alerts.lowSpeed ? 'dyno-alert-warn' : 'dyno-well dyno-text-muted'
            }`}
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div>
              <div className="font-medium dyno-text-primary">低速信噪比告警 (|n| &lt; 0.08·n0)</div>
              <div className="mt-0.5 font-mono text-[11px] tabular-nums">
                {res.alerts.lowSpeed
                  ? `▲ |n|=${Math.abs(res.nRpm).toFixed(0)} < ${(0.08 * sp.n0Rpm).toFixed(0)} RPM，反推误差放大`
                  : `正常 (|n|=${Math.abs(res.nRpm).toFixed(0)} ≥ ${(0.08 * sp.n0Rpm).toFixed(0)} RPM)`}
              </div>
            </div>
          </div>

          <div
            className={`flex items-start gap-2 rounded-sm border px-3 py-2 text-xs ${
              res.alerts.motorSat || res.alerts.cmdSat ? 'dyno-alert-warn' : 'dyno-well dyno-text-muted'
            }`}
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div>
              <div className="font-medium dyno-text-primary">双调制比饱和 (&gt; {SVPWM_LINEAR_LIMIT.toFixed(4)})</div>
              <div className="mt-0.5 font-mono text-[11px] tabular-nums">
                m_mot={Number.isFinite(res.mMotor) ? res.mMotor.toFixed(3) : '--'}
                {res.alerts.motorSat ? '[饱和]' : ''} · m_cmd={Number.isFinite(res.mCmd) ? res.mCmd.toFixed(3) : '--'}
                {res.alerts.cmdSat ? '[饱和]' : ''}
              </div>
            </div>
          </div>

          <div
            className={`flex items-start gap-2 rounded-sm border px-3 py-2 text-xs ${
              res.alerts.lowFreqThermal ? 'dyno-alert-info' : 'dyno-well dyno-text-muted'
            }`}
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div>
              <div className="font-medium dyno-text-primary">低电频，需结合负载判断 (f_e &lt; 3 Hz)</div>
              <div className="mt-0.5 font-mono text-[11px] tabular-nums">
                {res.alerts.lowFreqThermal
                  ? `ⓘ f_e=${res.feHz.toFixed(2)} Hz，请结合实测相电流与持续时间评估温升`
                  : `正常 (f_e=${res.feHz.toFixed(1)} Hz)`}
              </div>
            </div>
          </div>
        </div>

        {!hasAnyWarn && !res.alerts.zeroDrift && (
          <div className="flex items-center gap-1.5 text-[11px] dyno-text-muted">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span>未触发当前模型阈值，仍需核实实测范围。</span>
          </div>
        )}
      </div>
    );
  };

  const activeDiagAlerts = subMode === 'forward' ? fwdRes?.alerts ?? null : singleRes?.alerts ?? null;
  const activeDiagSummary =
    subMode === 'forward'
      ? !fwdRes
        ? '待填写参数与工况'
        : fwdRes.alerts.invalidBus
        ? '母线压降异常'
        : '正向校验闭环'
      : !singleRes
      ? '待填写参数与工况'
      : MODE_LABELS[singleRes.mode];

  return (
    <div className="space-y-4">
      {/* Sub-mode switcher */}
      <div className="dyno-card flex flex-wrap items-center justify-between gap-3 rounded-sm border px-4 py-2.5">
        <div className="dyno-well flex items-center gap-1 rounded-sm border p-0.5">
          <button
            type="button"
            onClick={() => setSubMode('reverse')}
            className={`rounded-xs px-3 py-1 text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
              subMode === 'reverse' ? 'dyno-seg-active' : 'dyno-text-muted hover:dyno-text-primary'
            }`}
          >
            逆向推算
          </button>
          <button
            type="button"
            onClick={() => setSubMode('forward')}
            className={`rounded-xs px-3 py-1 text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
              subMode === 'forward' ? 'dyno-seg-active' : 'dyno-text-muted hover:dyno-text-primary'
            }`}
          >
            正向校验
          </button>
          <button
            type="button"
            onClick={() => setSubMode('batch')}
            className={`rounded-xs px-3 py-1 text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
              subMode === 'batch' ? 'dyno-seg-active' : 'dyno-text-muted hover:dyno-text-primary'
            }`}
          >
            批量日志
          </button>
        </div>

        {subMode === 'reverse' && (
          <button
            type="button"
            disabled={!canUsePoint}
            onClick={() => onSendPointToExport({ vMeasV: vMeas, iBusA: iBus, nRpm })}
            className="dyno-btn-ghost inline-flex items-center gap-1.5 rounded-sm border px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-45"
          >
            发送上方反推点至 Tab 3
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {subMode !== 'batch' ? (
        <div className="space-y-4">
          {/* Top Compact Safety Diagnostic Summary Strip */}
          <div className="dyno-card flex flex-wrap items-center justify-between gap-2 rounded-sm border px-4 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-2 font-mono tabular-nums">
              <span className="font-sans text-[11px] dyno-text-muted">安全诊断摘要:</span>
              <span
                className={`rounded-xs border px-2 py-0.5 font-semibold ${
                  !activeDiagAlerts
                    ? 'dyno-well dyno-text-muted'
                    : activeDiagAlerts.invalidBus || activeDiagAlerts.regenLimit
                    ? 'dyno-alert-danger'
                    : activeDiagAlerts.zeroDrift
                    ? 'dyno-alert-info'
                    : 'dyno-alert-ok'
                }`}
              >
                {activeDiagSummary}
              </span>
              {activeDiagAlerts?.lowSpeed && (
                <span className="rounded-xs border px-2 py-0.5 dyno-alert-warn">▲ 低速 SNR</span>
              )}
              {(activeDiagAlerts?.cmdSat || activeDiagAlerts?.motorSat) && (
                <span className="rounded-xs border px-2 py-0.5 dyno-alert-warn">▲ 调制比饱和</span>
              )}
              {activeDiagAlerts?.lowFreqThermal && (
                <span className="rounded-xs border px-2 py-0.5 dyno-alert-info">ⓘ 低电频，需结合负载判断</span>
              )}
              {activeDiagAlerts?.iqSignAmbiguous && (
                <span className="rounded-xs border px-2 py-0.5 dyno-alert-warn">▲ 双根/符号歧义</span>
              )}
            </div>
            <span className="font-mono text-[11px] tabular-nums dyno-text-muted">
              {subMode === 'reverse'
                ? singleRes
                  ? `m_mot=${Number.isFinite(singleRes.mMotor) ? singleRes.mMotor.toFixed(3) : '--'} · m_cmd=${Number.isFinite(singleRes.mCmd) ? singleRes.mCmd.toFixed(3) : '--'} · fe=${singleRes.feHz.toFixed(1)} Hz`
                  : '请填写左侧电机核心参数与工况点'
                : fwdRes
                ? `m_mot=${Number.isFinite(fwdRes.mMotor) ? fwdRes.mMotor.toFixed(3) : '--'} · m_cmd=${Number.isFinite(fwdRes.mCmd) ? fwdRes.mCmd.toFixed(3) : '--'} · Iq=${fwdIq.toFixed(2)} A`
                : '请填写左侧电机核心参数与校验点'}
            </span>
          </div>

          {subMode === 'reverse' ? (
            <>
              {/* Reverse Estimation Card */}
              <div className="dyno-card space-y-4 rounded-sm border p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold dyno-text-primary">逆向推算：实测 (V_meas, I_bus, n) → Iq &amp; 双 Vq</h3>
                  <p className="text-xs dyno-text-muted">支持正/反转、发电制动、零漂死区与堵转</p>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <label className="block text-xs">
                  <span className="mb-1 block dyno-text-muted">实测母线 V_meas (V)</span>
                  <ScopeBoundNumberField
                    fieldId="tab2.rev.vMeas"
                    label="实测母线 V_meas"
                    kind="voltage"
                    targetUnit="V"
                    step={0.1}
                    value={vMeas}
                    placeholder="--"
                    ariaLabel="实测母线 V_meas"
                    onChange={setVMeas}
                    className="dyno-input w-full rounded-sm border px-2.5 py-1.5 font-mono text-sm tabular-nums focus:outline-none"
                  />
                </label>
                <label className="block text-xs">
                  <span className="mb-1 block dyno-text-muted">实测电流 I_bus (A)</span>
                  <ScopeBoundNumberField
                    fieldId="tab2.rev.iBus"
                    label="实测电流 I_bus"
                    kind="current"
                    targetUnit="A"
                    step={0.01}
                    value={iBus}
                    placeholder="--"
                    ariaLabel="实测电流 I_bus"
                    onChange={setIBus}
                    className="dyno-input w-full rounded-sm border px-2.5 py-1.5 font-mono text-sm tabular-nums focus:outline-none"
                  />
                </label>
                <label className="block text-xs">
                  <span className="mb-1 block dyno-text-muted">转速 n (RPM)</span>
                  <ScopeBoundNumberField
                    fieldId="tab2.rev.nRpm"
                    label="转速 n"
                    kind="speed"
                    targetUnit="RPM"
                    step={25}
                    value={nRpm}
                    placeholder="--"
                    ariaLabel="转速 n"
                    onChange={setNRpm}
                    className="dyno-input w-full rounded-sm border px-2.5 py-1.5 font-mono text-sm tabular-nums focus:outline-none"
                  />
                </label>
              </div>

              <div className="grid grid-cols-2 gap-3 border-t dyno-border pt-3 sm:grid-cols-3 font-mono tabular-nums">
                <div>
                  <div className="font-sans text-[11px] dyno-text-muted">相电流峰值 Iq</div>
                  <div className="text-lg font-semibold dyno-accent-text">
                    {singleRes && Number.isFinite(singleRes.iqA) ? singleRes.iqA.toFixed(4) : '--'}{' '}
                    {singleRes && Number.isFinite(singleRes.iqA) && <span className="text-xs font-normal dyno-text-muted">A</span>}
                  </div>
                </div>
                <div>
                  <div className="font-sans text-[11px] dyno-text-muted">相电流有效值 Iph_rms</div>
                  <div className="text-lg font-semibold dyno-text-primary">
                    {singleRes && Number.isFinite(singleRes.iphRmsA) ? singleRes.iphRmsA.toFixed(4) : '--'}{' '}
                    {singleRes && Number.isFinite(singleRes.iphRmsA) && <span className="text-xs font-normal dyno-text-muted">A</span>}
                  </div>
                </div>
                <div>
                  <div className="font-sans text-[11px] dyno-text-muted">估算轴扭矩 T_est</div>
                  <div className="text-lg font-semibold dyno-text-primary">
                    {singleRes && Number.isFinite(singleRes.tEstNm) ? singleRes.tEstNm.toFixed(4) : '--'}{' '}
                    {singleRes && Number.isFinite(singleRes.tEstNm) && <span className="text-xs font-normal dyno-text-muted">N·m</span>}
                  </div>
                </div>
                <div>
                  <div className="font-sans text-[11px] dyno-text-muted">电机端 Vq_motor / Vd</div>
                  <div className="text-sm font-medium dyno-text-secondary">
                    {singleRes && Number.isFinite(singleRes.vqMotorV) ? singleRes.vqMotorV.toFixed(3) : '--'} /{' '}
                    {singleRes && Number.isFinite(singleRes.vdV) ? singleRes.vdV.toFixed(3) : '--'} V
                  </div>
                </div>
                <div>
                  <div className="font-sans text-[11px] dyno-text-muted">逆变器指令端 Vq_cmd</div>
                  <div className="text-sm font-semibold" style={{ color: 'var(--warn)' }}>
                    {singleRes && Number.isFinite(singleRes.vqCmdV) ? singleRes.vqCmdV.toFixed(3) : '--'} V
                  </div>
                </div>
                <div>
                  <div className="font-sans text-[11px] dyno-text-muted">电容端 Vbus_cap / η_est</div>
                  <div className="text-sm font-medium dyno-text-secondary">
                    {singleRes && Number.isFinite(singleRes.vBusCapV) ? singleRes.vBusCapV.toFixed(3) : '--'} V /{' '}
                    {singleRes && Number.isFinite(singleRes.etaEst) ? `${(singleRes.etaEst * 100).toFixed(1)}%` : '--'}
                  </div>
                </div>
              </div>
            </div>

            {singleRes && solverParams ? (
              renderAlertsBar(singleRes, solverParams)
            ) : (
              <div className="dyno-card rounded-sm border px-4 py-3 text-xs dyno-text-muted">
                请先在左侧填写电机核心参数（极对数 p、空载反电势 Ke&apos;、25°C 线电阻 R_LL）并输入上方 V_meas / I_bus / n，即可执行单点逆向推算与边界诊断。
              </div>
            )}

            <BenchReview
              key={reportKey}
              report={report}
              stale={stale}
              p={solverParams}
              r={singleRes}
              v={vMeas}
              n={nRpm}
              i={iBus}
            />
            </>
          ) : (
            <>
              {/* Forward Verification Card */}
              <div className="dyno-card space-y-4 rounded-sm border p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold dyno-text-primary">正向校验：给定 (Iq, n, V_meas) → 反算 I_bus</h3>
                  <p className="text-xs dyno-text-muted">与逆向二次求解闭环互验，核对母线压降与端电压一致性</p>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <label className="block text-xs">
                  <span className="mb-1 block dyno-text-muted">给定相电流 Iq (A)</span>
                  <ScopeBoundNumberField
                    fieldId="tab2.fwd.iq"
                    label="给定相电流 Iq"
                    kind="current"
                    targetUnit="A"
                    step={0.1}
                    value={fwdIq}
                    placeholder="--"
                    ariaLabel="给定相电流 Iq"
                    onChange={setFwdIq}
                    className="dyno-input w-full rounded-sm border px-2.5 py-1.5 font-mono text-sm tabular-nums focus:outline-none"
                  />
                </label>
                <label className="block text-xs">
                  <span className="mb-1 block dyno-text-muted">转速 n (RPM)</span>
                  <ScopeBoundNumberField
                    fieldId="tab2.fwd.nRpm"
                    label="正向校验转速 n"
                    kind="speed"
                    targetUnit="RPM"
                    step={25}
                    value={fwdN}
                    placeholder="--"
                    ariaLabel="正向校验转速 n"
                    onChange={setFwdN}
                    className="dyno-input w-full rounded-sm border px-2.5 py-1.5 font-mono text-sm tabular-nums focus:outline-none"
                  />
                </label>
                <label className="block text-xs">
                  <span className="mb-1 block dyno-text-muted">母线 V_meas (V)</span>
                  <ScopeBoundNumberField
                    fieldId="tab2.fwd.vMeas"
                    label="正向校验母线电压"
                    kind="voltage"
                    targetUnit="V"
                    step={0.1}
                    value={fwdV}
                    placeholder="--"
                    ariaLabel="正向校验母线电压"
                    onChange={setFwdV}
                    className="dyno-input w-full rounded-sm border px-2.5 py-1.5 font-mono text-sm tabular-nums focus:outline-none"
                  />
                </label>
              </div>

              <div className="grid grid-cols-2 gap-3 border-t dyno-border pt-3 sm:grid-cols-3 font-mono tabular-nums">
                <div>
                  <div className="font-sans text-[11px] dyno-text-muted">正算母线电流 I_bus_est</div>
                  <div className="text-lg font-semibold dyno-accent-text">
                    {!fwdRes ? '--' : Number.isFinite(fwdRes.iBusEstA) ? fwdRes.iBusEstA.toFixed(4) : '母线塌陷'}{' '}
                    {fwdRes && Number.isFinite(fwdRes.iBusEstA) && <span className="text-xs font-normal dyno-text-muted">A</span>}
                  </div>
                </div>
                <div>
                  <div className="font-sans text-[11px] dyno-text-muted">轴输出扭矩 T_est</div>
                  <div className="text-lg font-semibold dyno-text-primary">
                    {fwdRes && Number.isFinite(fwdRes.tEstNm) ? fwdRes.tEstNm.toFixed(4) : '--'}{' '}
                    {fwdRes && Number.isFinite(fwdRes.tEstNm) && <span className="text-xs font-normal dyno-text-muted">N·m</span>}
                  </div>
                </div>
                <div>
                  <div className="font-sans text-[11px] dyno-text-muted">系统效率 η_est</div>
                  <div className="text-lg font-semibold dyno-text-primary">
                    {fwdRes && Number.isFinite(fwdRes.etaEst) ? (fwdRes.etaEst * 100).toFixed(1) : '--'}{' '}
                    {fwdRes && Number.isFinite(fwdRes.etaEst) && <span className="text-xs font-normal dyno-text-muted">%</span>}
                  </div>
                </div>
                <div>
                  <div className="font-sans text-[11px] dyno-text-muted">Vq_motor / Vq_cmd</div>
                  <div className="text-sm font-medium dyno-text-secondary">
                    {fwdRes && Number.isFinite(fwdRes.vqMotorV) ? fwdRes.vqMotorV.toFixed(3) : '--'} /{' '}
                    {fwdRes && Number.isFinite(fwdRes.vqCmdV) ? fwdRes.vqCmdV.toFixed(3) : '--'} V
                  </div>
                </div>
                <div>
                  <div className="font-sans text-[11px] dyno-text-muted">m_motor / m_cmd</div>
                  <div className="text-sm font-medium dyno-text-secondary">
                    {fwdRes && Number.isFinite(fwdRes.mMotor) ? fwdRes.mMotor.toFixed(4) : '--'} /{' '}
                    {fwdRes && Number.isFinite(fwdRes.mCmd) ? fwdRes.mCmd.toFixed(4) : '--'}
                  </div>
                </div>
                <div>
                  <div className="font-sans text-[11px] dyno-text-muted">闭环互验</div>
                  <button
                    type="button"
                    disabled={!fwdRes || fwdRes.alerts.invalidBus || !Number.isFinite(fwdRes.iBusEstA)}
                    onClick={() => {
                      if (!fwdRes) return;
                      setVMeas(fwdV);
                      setIBus(Number(fwdRes.iBusEstA.toFixed(5)));
                      setNRpm(fwdN);
                      setSubMode('reverse');
                      onNotify('已填入正向反算工况并切换至逆向推算');
                    }}
                    className="dyno-btn-ghost mt-0.5 rounded-sm border px-2.5 py-1 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    填入逆向推算验证
                  </button>
                </div>
              </div>
            </div>
            </>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          <div className="dyno-card flex flex-wrap items-center justify-between gap-4 rounded-sm border p-4">
            <div>
              <h3 className="text-sm font-semibold dyno-text-primary">批量运行日志动态推算 &amp; 示波器通道联动</h3>
              <p className="text-xs dyno-text-muted">
                当前日志: <span className="font-mono dyno-text-primary">{logFileName || '未导入'}</span> · 样本数{' '}
                <span className="font-mono tabular-nums dyno-accent-text">{logProcessed.length}</span>
                {logRows.length > 0 && !solverParams && (
                  <span className="ml-2 text-amber-400">（已载入 {logRows.length} 行，请补充左侧电机 p / Ke&apos; / R_LL 参数）</span>
                )}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-2 text-xs">
                <span className="dyno-text-secondary">滤波窗口:</span>
                <SmoothNumberInput
                  min={0}
                  max={50}
                  step={1}
                  precision={0}
                  value={filterMs}
                  placeholder="不滤波"
                  ariaLabel="滤波窗口 ms"
                  onChange={(v) => setFilterMs(Number.isFinite(v) ? Math.max(0, Math.min(50, v)) : Number.NaN)}
                  className="dyno-input w-20 rounded-sm border px-2 py-1 text-right font-mono text-xs tabular-nums focus:outline-none"
                />
                <span className="font-mono text-xs dyno-text-muted">ms</span>
              </label>

              <button
                type="button"
                onClick={openScopeChannelImporter}
                className="dyno-btn-ghost inline-flex items-center gap-1.5 rounded-sm border px-3 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer"
              >
                <FileSpreadsheet className="h-3.5 w-3.5 dyno-accent-text" />
                从示波器读取通道
              </button>

              <label className="dyno-btn-ghost inline-flex cursor-pointer items-center gap-1.5 rounded-sm border px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors">
                <Upload className="h-3.5 w-3.5 dyno-accent-text" />
                上传运行日志 CSV
                <input
                  type="file"
                  accept=".csv,.xlsx,.xls,.txt"
                  className="hidden"
                  onChange={(e) => {
                    void handleLogUpload(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
              </label>

              <button
                type="button"
                disabled={logProcessed.length === 0}
                onClick={handlePushBatchToScope}
                className="dyno-btn-primary inline-flex items-center gap-1.5 rounded-sm px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap cursor-pointer disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Activity className="h-3.5 w-3.5" />
                发送批次波形到示波器
              </button>
            </div>
          </div>

          {showScopePicker && (
            <div className="dyno-card rounded-sm border p-4 space-y-3">
              <div className="flex items-center justify-between border-b dyno-border pb-2">
                <span className="text-xs font-semibold dyno-text-primary">
                  从示波器导入运行日志 · 当前标签页：{activeScopeTab?.fileName}
                </span>
                <button
                  type="button"
                  onClick={() => setShowScopePicker(false)}
                  className="dyno-btn-ghost rounded-xs border px-2 py-0.5 text-[11px] cursor-pointer"
                >
                  取消
                </button>
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3 text-xs">
                <div className="space-y-1.5">
                  <label className="block dyno-text-muted">母线电压通道 Vbus</label>
                  <select
                    value={selVbusId}
                    onChange={(e) => setSelVbusId(e.target.value)}
                    title={
                      selVbusId === '__const__'
                        ? '-- 使用固定常值 --'
                        : (() => {
                            const ch = activeScopeTab?.channels[selVbusId];
                            return ch ? `${ch.name} (${ch.unit || '无单位'})` : '';
                          })()
                    }
                    className="dyno-input w-full rounded-sm border px-2 py-1 font-mono text-xs truncate"
                  >
                    <option value="__const__" title="-- 使用固定常值 --">-- 使用固定常值 --</option>
                    {scopeChannels.map((c) => {
                      const label = `${c.name} (${c.unit || '无单位'})`;
                      return (
                        <option key={c.id} value={c.id} title={label}>
                          {label}
                        </option>
                      );
                    })}
                  </select>
                  {selVbusId === '__const__' && (
                    <SmoothNumberInput
                      value={constVbusV}
                      step={0.1}
                      min={1}
                      placeholder="输入电压 (V)"
                      ariaLabel="固定母线电压 V"
                      onChange={setConstVbusV}
                      className="dyno-input w-full rounded-sm border px-2 py-1 font-mono text-xs"
                    />
                  )}
                </div>

                <div className="space-y-1.5">
                  <label className="block dyno-text-muted">母线电流通道 Ibus &amp; 单位</label>
                  <div className="flex gap-1.5">
                    <select
                      value={selIbusId}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        setSelIbusId(nextId);
                        setCurrentUnit(detectUnitFromChannel(nextId));
                      }}
                      title={(() => {
                        const ch = activeScopeTab?.channels[selIbusId];
                        return ch ? `${ch.name} (${ch.unit || '?'})` : '';
                      })()}
                      className="dyno-input flex-1 min-w-0 rounded-sm border px-2 py-1 font-mono text-xs truncate"
                    >
                      {scopeChannels.map((c) => {
                        const label = `${c.name} (${c.unit || '?'})`;
                        return (
                          <option key={c.id} value={c.id} title={label}>
                            {label}
                          </option>
                        );
                      })}
                    </select>
                    <select
                      value={currentUnit}
                      onChange={(e) => setCurrentUnit(e.target.value as ScopeCurrentUnit)}
                      className="dyno-input w-20 rounded-sm border px-2 py-1 font-mono text-xs"
                    >
                      <option value="A">A</option>
                      <option value="mA">mA</option>
                    </select>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label className="block dyno-text-muted">转速通道 Speed &amp; 单位 (p={Number.isFinite(params.polePairs) ? params.polePairs : '--'})</label>
                  <div className="flex gap-1.5">
                    <select
                      value={selSpeedId}
                      onChange={(e) => setSelSpeedId(e.target.value)}
                      title={
                        selSpeedId === '__const__'
                          ? '-- 固定 RPM --'
                          : (() => {
                              const ch = activeScopeTab?.channels[selSpeedId];
                              return ch ? `${ch.name} (${ch.unit || '?'})` : '';
                            })()
                      }
                      className="dyno-input flex-1 min-w-0 rounded-sm border px-2 py-1 font-mono text-xs truncate"
                    >
                      <option value="__const__" title="-- 固定 RPM --">-- 固定 RPM --</option>
                      {scopeChannels.map((c) => {
                        const label = `${c.name} (${c.unit || '?'})`;
                        return (
                          <option key={c.id} value={c.id} title={label}>
                            {label}
                          </option>
                        );
                      })}
                    </select>
                    {selSpeedId === '__const__' ? (
                      <SmoothNumberInput
                        value={constSpeedRpm}
                        step={50}
                        placeholder="输入 RPM"
                        ariaLabel="固定转速 RPM"
                        onChange={setConstSpeedRpm}
                        className="dyno-input w-24 rounded-sm border px-2 py-1 font-mono text-xs"
                      />
                    ) : (
                      <select
                        value={speedUnit}
                        onChange={(e) => setSpeedUnit(e.target.value as ScopeSpeedUnit)}
                        className="dyno-input w-24 rounded-sm border px-2 py-1 font-mono text-xs"
                      >
                        <option value="rpm">RPM</option>
                        <option value="rad_s">rad/s</option>
                        <option value="elec_hz">电频率 Hz</option>
                      </select>
                    )}
                  </div>
                </div>
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={confirmScopeImport}
                  className="dyno-btn-primary rounded-sm px-4 py-1.5 text-xs font-semibold cursor-pointer"
                >
                  提取并执行批量逆向反推
                </button>
              </div>
            </div>
          )}

          {!isLogTimeMonotonic && (
            <div className="dyno-alert-warn rounded-sm border px-4 py-2 text-xs">
              ▲ 检测到日志时间戳非严格单调递增（可能拼接了多段采集或存在时间戳回绕），滑动窗口已自动降级为按正中位步长点数滤波。
            </div>
          )}

          {scopeVbusScaleNote && (
            <div className="dyno-alert-info rounded-sm border px-4 py-2 text-xs">
              ⓘ {scopeVbusScaleNote}
            </div>
          )}

          {scopeExtractWarnings.length > 0 && (
            <div className="dyno-alert-warn rounded-sm border px-4 py-2 text-xs space-y-1">
              {scopeExtractWarnings.map((w, idx) => (
                <div key={idx}>▲ {w}</div>
              ))}
            </div>
          )}

          <div className="dyno-well rounded-sm border px-3.5 py-1.5 text-[11px] dyno-text-muted">
            离线分析说明：填写滤波窗口（ms）时，I_bus 采用零相位双向中心时间窗 [t−W/2, t+W/2] 平滑；留空或 0 表示直接按原始采样反推。
          </div>

          {logFilterDiag.gapCount > 0 && (
            <div className="dyno-alert-warn rounded-sm border px-4 py-2 text-xs">
              ▲ 检测到 {logFilterDiag.gapCount} 处时间缺口（&gt;{(logFilterDiag.gapThresholdSec * 1e3).toFixed(2)} ms），已拆分为 {logFilterDiag.segmentCount} 个连续片段并在缺口边界重置滤波状态
              {logFilterDiag.isolatedIndices.length > 0
                ? `；其中 ${logFilterDiag.isolatedIndices.length} 个缺口孤立单点已置为 NaN（无跨缺口伪平滑）。`
                : '。'}
            </div>
          )}
          {logFilterDiag.lowCoverageIndices.length > 0 && (
            <div className="dyno-alert-warn rounded-sm border px-4 py-2 text-xs">
              ▲ {logFilterDiag.lowCoverageIndices.length} 个日志点在当前滤波窗口内的有效时间覆盖不足 50%（居中窗口至少需要半窗有效支撑），已标记为 LOW_COVERAGE 并从有效电流反算/统计中剔除；图表会在这些点留白，不使用前值伪造数据。
            </div>
          )}

          {(batchAlertsSummary.regenLimit > 0 || batchAlertsSummary.invalidBus > 0 || batchAlertsSummary.iqSignAmbiguous > 0) && (
            <div className="dyno-alert-warn rounded-sm border px-4 py-2 text-xs">
              ▲ 日志检测到 {batchAlertsSummary.regenLimit} 个超发电极限点、{batchAlertsSummary.invalidBus} 个母线压降异常点（在波形中断点留白），以及 {batchAlertsSummary.iqSignAmbiguous} 个多根/符号歧义点。
            </div>
          )}

          {/* Unified Batch Alert Summary Strip */}
          <div className="dyno-card grid grid-cols-2 divide-y dyno-divide rounded-sm border font-mono text-xs tabular-nums md:grid-cols-6 md:divide-x md:divide-y-0">
            <div className="p-3">
              <div className="font-sans text-[11px] dyno-text-muted">无效采样</div>
              <div className="mt-1 text-base font-semibold dyno-text-secondary">
                {logProcessed.length > 0 ? `${batchAlertsSummary.invalidSample} 点` : '--'}
              </div>
            </div>
            <div className="p-3">
              <div className="font-sans text-[11px] dyno-text-muted">空载零漂区样本</div>
              <div className="mt-1 text-base font-semibold dyno-accent-text">{logProcessed.length > 0 ? `${batchAlertsSummary.zeroDrift} 点` : '--'}</div>
            </div>
            <div className="p-3">
              <div className="font-sans text-[11px] dyno-text-muted">低速告警 (&lt;0.08·n0)</div>
              <div className="mt-1 text-base font-semibold" style={{ color: 'var(--warn)' }}>{logProcessed.length > 0 ? `${batchAlertsSummary.lowSpeed} 点` : '--'}</div>
            </div>
            <div className="p-3">
              <div className="font-sans text-[11px] dyno-text-muted">指令饱和 (m_cmd&gt;1.1547)</div>
              <div className="mt-1 text-base font-semibold" style={{ color: 'var(--warn)' }}>{logProcessed.length > 0 ? `${batchAlertsSummary.cmdSat} 点` : '--'}</div>
            </div>
            <div className="p-3">
              <div className="font-sans text-[11px] dyno-text-muted">电机弱磁 (m_motor&gt;1.1547)</div>
              <div className="mt-1 text-base font-semibold" style={{ color: 'var(--warn)' }}>{logProcessed.length > 0 ? `${batchAlertsSummary.motorSat} 点` : '--'}</div>
            </div>
            <div className="p-3">
              <div className="font-sans text-[11px] dyno-text-muted">低电频，需结合负载判断 (&lt;3 Hz)</div>
              <div className="mt-1 text-base font-semibold dyno-accent-text">{logProcessed.length > 0 ? `${batchAlertsSummary.lowFreq} 点` : '--'}</div>
            </div>
          </div>

          {logProcessed.length > 0 && (
            <BenchTimeline rows={logProcessed} timeReconstructed={logTimeReconstructed} />
          )}

          {logProcessed.length === 0 ? (
            <div className="dyno-card flex h-44 items-center justify-center rounded-sm border px-6 text-center text-xs dyno-text-muted">
              {logRows.length === 0
                ? '尚未导入运行日志；请上传包含 V_bus / I_bus / n_rpm 的 CSV/Excel，从示波器读取通道，或点击右上角“载入 13.5V/30W Demo”。'
                : '已导入运行日志，请先在左侧填写电机核心参数（p、Ke\'、R_LL）后自动计算批量相电流与调制比。'}
            </div>
          ) : (
            <>
              {/* Chart selector */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="dyno-well flex items-center gap-1 rounded-sm border p-0.5">
                  {(
                    [
                      ['currents', '电流通道 (I_bus / Iq)'],
                      ['mod', '双调制比 (m_motor / m_cmd)'],
                      ['voltages', '双端电压 (Vq_motor / Vq_cmd)'],
                    ] as const
                  ).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setBatchChartView(k)}
                      className={`rounded-xs px-3 py-1 text-xs font-medium whitespace-nowrap cursor-pointer ${
                        batchChartView === k ? 'dyno-seg-active' : 'dyno-text-muted hover:dyno-text-primary'
                      }`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                <span className="text-xs dyno-text-muted">悬停可探针查看任意时刻反推值，或点击上方推送到主示波器做 FFT/游标分析</span>
              </div>

              {batchChartView === 'currents' && (
                <MultiChannelWaveChart
                  times={logProcessed.map((r) => r.timeS)}
                  yLabel="电流 (A)"
                  series={[
                    { label: 'I_bus_raw (A)', color: chartPalette.neutral, values: logProcessed.map((r) => r.iBusRawA), dashed: true },
                    { label: 'I_bus_filt (A)', color: chartPalette.secondary, values: logProcessed.map((r) => r.iBusFilteredA) },
                    { label: 'Iq_est (A)', color: chartPalette.primary, values: logProcessed.map((r) => r.result.iqA) },
                  ]}
                />
              )}

              {batchChartView === 'mod' && (
                <MultiChannelWaveChart
                  times={logProcessed.map((r) => r.timeS)}
                  yLabel="调制比 m"
                  referenceLine={{ value: SVPWM_LINEAR_LIMIT, label: 'SVPWM 线性极限', color: chartPalette.secondary }}
                  series={[
                    { label: 'm_motor', color: chartPalette.primary, values: logProcessed.map((r) => r.result.mMotor) },
                    { label: 'm_cmd', color: chartPalette.danger, values: logProcessed.map((r) => r.result.mCmd) },
                  ]}
                />
              )}

              {batchChartView === 'voltages' && (
                <MultiChannelWaveChart
                  times={logProcessed.map((r) => r.timeS)}
                  yLabel="q轴电压 (V)"
                  series={[
                    { label: 'Vq_motor (V)', color: chartPalette.primary, values: logProcessed.map((r) => r.result.vqMotorV) },
                    { label: 'Vq_cmd (V)', color: chartPalette.secondary, values: logProcessed.map((r) => r.result.vqCmdV) },
                  ]}
                />
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
};
