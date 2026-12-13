import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, AlertTriangle, CheckCircle2, RefreshCw, RotateCcw, ShieldCheck, Sliders, Trash2, Waves, Zap } from 'lucide-react';
import { getAllSoaPresets } from '../../modules/dynamicSoa';
import { analyzePwmSwitchingAndDeadTime } from '../../modules/bldcAnalysis';
import type { MotorParams } from '../../modules/focDyno/motorPhysics';
import {
  computeDutiesFromModulation,
  evaluatePwmTiming,
  evaluateShutdownSoa,
  scanFullCyclePwmTiming,
} from '../../modules/focDyno/pwmTiming';
import type { FocModulationMode } from '../../modules/focThermal/types';
import { getActiveLtspiceStepKey, getStepFilteredChannels, remapChannelIdForStep } from '../../modules/scopeNavigation';
import type { TabState } from '../../types/models';
import type { ScopeReadTargetKind } from '../../modules/scopeReadoutHelper';
import { ScopeBoundNumberField, useScopeFieldBindings } from './ScopeBoundNumberField';

interface TimingFieldDef {
  key: keyof typeof EMPTY_TIMING;
  label: string;
  scope?: {
    fieldId: string;
    kind: ScopeReadTargetKind;
    targetUnit: string;
    step: number;
    min?: number;
    max?: number;
    precision: number;
  };
}

const timingFields: readonly TimingFieldDef[] = [
  { key: 'fswKhz', label: 'PWM 频率 (kHz)', scope: { fieldId: 'tab5.fswKhz', kind: 'frequency', targetUnit: 'kHz', step: 1, min: 0.01, precision: 2 } },
  { key: 'dutyA', label: 'A 相占空比 (%)', scope: { fieldId: 'tab5.dutyA', kind: 'duty', targetUnit: '%', step: 1, min: 0, max: 100, precision: 2 } },
  { key: 'dutyB', label: 'B 相占空比 (%)', scope: { fieldId: 'tab5.dutyB', kind: 'duty', targetUnit: '%', step: 1, min: 0, max: 100, precision: 2 } },
  { key: 'dutyC', label: 'C 相占空比 (%)', scope: { fieldId: 'tab5.dutyC', kind: 'duty', targetUnit: '%', step: 1, min: 0, max: 100, precision: 2 } },
  { key: 'deadUs', label: '死区 (µs)', scope: { fieldId: 'tab5.deadUs', kind: 'duration', targetUnit: 'µs', step: 0.05, min: 0, precision: 3 } },
  { key: 'propagationUs', label: '开关与驱动延迟 (µs)' },
  { key: 'settlingUs', label: '消隐与采样链建立 (µs)' },
  { key: 'apertureUs', label: 'ADC 采集时间 (µs)' },
  { key: 'minPulseUs', label: '驱动器最小脉宽 (µs)' },
  { key: 'bootstrapRefreshUs', label: '自举最短刷新 (µs)' },
];

const EMPTY_TIMING = {
  fswKhz: '',
  dutyA: '',
  dutyB: '',
  dutyC: '',
  deadUs: '',
  propagationUs: '',
  settlingUs: '',
  apertureUs: '',
  minPulseUs: '',
  bootstrapRefreshUs: '',
};

const DEMO_TIMING = {
  fswKhz: '20',
  dutyA: '70',
  dutyB: '50',
  dutyC: '30',
  deadUs: '0.45',
  propagationUs: '0.2',
  settlingUs: '0.7',
  apertureUs: '0.3',
  minPulseUs: '0.5',
  bootstrapRefreshUs: '1',
};

const inputClass =
  'dyno-input w-full min-w-0 rounded-sm border px-2 py-1 font-mono text-xs tabular-nums focus:outline-none';

interface ProtectionReport {
  tone: 'ok' | 'warn' | 'danger';
  title: string;
  detail?: string;
  warnings?: string[];
}

export interface SyncedModulationPoint {
  modDepthM: number;
  modulation: FocModulationMode;
  label: string;
}

export interface PwmProtectionPanelProps {
  scopeTab: TabState | null;
  motorParams?: MotorParams;
  syncedModPoint?: SyncedModulationPoint | null;
  onNotify?: (msg: string) => void;
}

const MOD_TIMING_FIELDS = timingFields.filter((f) => !['dutyA', 'dutyB', 'dutyC'].includes(f.key));

export function PwmProtectionPanel({ scopeTab, motorParams, syncedModPoint, onNotify }: PwmProtectionPanelProps) {
  const { clearBindings } = useScopeFieldBindings();
  const [dutyMode, setDutyMode] = useState<'modulation' | 'manual'>('modulation');
  const [modulation, setModulation] = useState<FocModulationMode>('SVPWM');
  const [modDepthStr, setModDepthStr] = useState<string>('');
  const [thetaElecDeg, setThetaElecDeg] = useState<number>(30);
  const [timing, setTiming] = useState(EMPTY_TIMING);
  const [adcTriggers, setAdcTriggers] = useState(['', '']);

  // Gate extractor state (reuses BLDC PWM analyzer)
  const [showGateExtractor, setShowGateExtractor] = useState(false);
  const [gateHighId, setGateHighId] = useState('');
  const [gateLowId, setGateLowId] = useState('');

  // Shutdown SOA state
  const [vdsId, setVdsId] = useState('');
  const [idsId, setIdsId] = useState('');
  const [deviceId, setDeviceId] = useState('');
  const [tripUs, setTripUs] = useState('');
  const [delayUs, setDelayUs] = useState('');
  const [ringUs, setRingUs] = useState('');
  const [report, setReport] = useState<ProtectionReport | null>(null);
  const hasEvaluatedSoaRef = useRef(false);

  const presets = useMemo(() => getAllSoaPresets(), []);
  const channels = useMemo(() => (scopeTab ? getStepFilteredChannels(scopeTab) : []), [scopeTab]);
  const parseNum = (value: string) => (value.trim() === '' ? NaN : Number(value));

  const modDepthNum = parseNum(modDepthStr);
  const modDutyCalc = useMemo(() => {
    if (dutyMode !== 'modulation' || !Number.isFinite(modDepthNum) || modDepthNum < 0) return null;
    try {
      return computeDutiesFromModulation(modulation, modDepthNum, thetaElecDeg);
    } catch {
      return null;
    }
  }, [dutyMode, modulation, modDepthNum, thetaElecDeg]);

  const effectiveDutyPct: [number, number, number] =
    dutyMode === 'modulation'
      ? modDutyCalc
        ? modDutyCalc.dutyPct
        : [NaN, NaN, NaN]
      : [parseNum(timing.dutyA), parseNum(timing.dutyB), parseNum(timing.dutyC)];

  const allTimingEmpty =
    dutyMode === 'modulation'
      ? MOD_TIMING_FIELDS.every((f) => timing[f.key].trim() === '') && modDepthStr.trim() === ''
      : Object.values(timing).every((v) => v.trim() === '');

  let check: ReturnType<typeof evaluatePwmTiming> | undefined;
  let fullCycleScan: ReturnType<typeof scanFullCyclePwmTiming> | undefined;
  let error = '';
  if (!allTimingEmpty) {
    try {
      const baseTiming = {
        fswKhz: parseNum(timing.fswKhz),
        deadUs: parseNum(timing.deadUs),
        propagationUs: parseNum(timing.propagationUs),
        settlingUs: parseNum(timing.settlingUs),
        apertureUs: parseNum(timing.apertureUs),
        minPulseUs: parseNum(timing.minPulseUs),
        bootstrapRefreshUs: parseNum(timing.bootstrapRefreshUs),
      };
      if (dutyMode === 'modulation' && (!Number.isFinite(modDepthNum) || modDepthNum < 0)) {
        throw new Error('请填写非负调制比 m（或点击「同步当前工况 m_cmd」/「载入示例」）。');
      }
      check = evaluatePwmTiming({
        ...baseTiming,
        dutyPct: effectiveDutyPct,
      });
      if (dutyMode === 'modulation' && Number.isFinite(modDepthNum) && modDepthNum >= 0) {
        fullCycleScan = scanFullCyclePwmTiming(baseTiming, {
          modulation,
          modDepthM: modDepthNum,
          steps: 360,
        });
      }
    } catch (e) {
      error = (e as Error).message;
    }
  }

  const bootstrapAllOk = check ? check.legs.every((leg) => leg.bootstrapOk) : false;
  const usableWindowCount = check
    ? check.windows.filter((w) => w.marginUs >= 0 && check!.pulsesOk).length
    : 0;
  const minWindowMarginUs = check
    ? Math.min(...check.windows.map((w) => w.marginUs))
    : NaN;

  const canSyncMotorParams = Boolean(
    motorParams && (Number.isFinite(motorParams.fSwKhz) || Number.isFinite(motorParams.tDeadNs))
  );

  const handleSyncFromMotorParams = () => {
    if (!motorParams || !canSyncMotorParams) return;
    clearBindings(['tab5.fswKhz', 'tab5.deadUs']);
    setTiming((prev) => ({
      ...prev,
      fswKhz: Number.isFinite(motorParams.fSwKhz) ? String(Number(motorParams.fSwKhz.toFixed(2))) : prev.fswKhz,
      deadUs: Number.isFinite(motorParams.tDeadNs) ? String(Number((motorParams.tDeadNs / 1000).toFixed(4))) : prev.deadUs,
    }));
    onNotify?.('已从左侧驱动参数同步 PWM 频率与死区时间');
  };

  const handleSyncModPoint = () => {
    if (!syncedModPoint) return;
    setDutyMode('modulation');
    setModulation(syncedModPoint.modulation);
    setModDepthStr(syncedModPoint.modDepthM.toFixed(3));
    onNotify?.(`已同步调制比 m=${syncedModPoint.modDepthM.toFixed(3)} (${syncedModPoint.modulation})`);
  };

  const handleExtractFromGateChannels = () => {
    const chHigh = scopeTab?.channels[gateHighId];
    const chLow = gateLowId && gateLowId !== gateHighId ? scopeTab?.channels[gateLowId] ?? null : null;
    if (!chHigh) {
      onNotify?.('请先选择高边门极驱动通道（低边通道可选，用于同步提取死区）。');
      return;
    }
    const res = analyzePwmSwitchingAndDeadTime(chHigh, chLow, { highSignalRole: 'gate_h' });
    if (!res.valid || res.pwmFreqHz === null || !Number.isFinite(res.pwmFreqHz)) {
      onNotify?.('未能从所选门极波形中检测到有效 PWM 周期，请确认通道包含至少 2 个完整开关周期。');
      return;
    }
    clearBindings(['tab5.fswKhz', 'tab5.deadUs']);
    const nextFswKhz = Number((res.pwmFreqHz / 1000).toFixed(3));
    const hasDead = chLow && res.deadTimeCount > 0 && res.deadTimeAvgSec !== null && Number.isFinite(res.deadTimeAvgSec);
    const nextDeadUs = hasDead ? Number((res.deadTimeAvgSec! * 1e6).toFixed(4)) : null;
    setTiming((prev) => ({
      ...prev,
      fswKhz: String(nextFswKhz),
      deadUs: nextDeadUs !== null ? String(nextDeadUs) : prev.deadUs,
    }));
    onNotify?.(
      hasDead
        ? `已提取 f_sw=${nextFswKhz} kHz、死区=${nextDeadUs} µs（共 ${res.pulseCount} 脉冲 / ${res.deadTimeCount} 次死区）`
        : `已提取 f_sw=${nextFswKhz} kHz（共 ${res.pulseCount} 脉冲；选择低边门极通道可同步提取死区）`
    );
    setShowGateExtractor(false);
  };

  const handleSwitchDutyMode = (nextMode: 'modulation' | 'manual') => {
    if (nextMode === 'manual' && dutyMode === 'modulation' && modDutyCalc) {
      setTiming((prev) => ({
        ...prev,
        dutyA: modDutyCalc.dutyPct[0].toFixed(2),
        dutyB: modDutyCalc.dutyPct[1].toFixed(2),
        dutyC: modDutyCalc.dutyPct[2].toFixed(2),
      }));
    }
    setDutyMode(nextMode);
  };

  const handleLoadDemo = () => {
    clearBindings(['tab5.fswKhz', 'tab5.dutyA', 'tab5.dutyB', 'tab5.dutyC', 'tab5.deadUs']);
    setTiming(DEMO_TIMING);
    setModulation('SVPWM');
    setModDepthStr('0.80');
    setThetaElecDeg(30);
    setAdcTriggers(['', '']);
  };

  const handleClearTiming = () => {
    clearBindings(['tab5.fswKhz', 'tab5.dutyA', 'tab5.dutyB', 'tab5.dutyC', 'tab5.deadUs']);
    setTiming(EMPTY_TIMING);
    setModDepthStr('');
    setAdcTriggers(['', '']);
  };

  const evaluateSoaForChannels = useCallback(
    (targetVdsId: string, targetIdsId: string) => {
      const vds = scopeTab?.channels[targetVdsId];
      const ids = scopeTab?.channels[targetIdsId];
      const device = presets.find((item) => item.id === deviceId);
      if (!vds || !ids || vds === ids || !device) {
        setReport({ tone: 'warn', title: '请选择同一颗 MOS 的 VDS、ID 和对应的 SOA 曲线。' });
        return;
      }
      try {
        const { result, offTimeSec } = evaluateShutdownSoa(
          vds,
          ids,
          device,
          parseNum(tripUs) * 1e-6,
          parseNum(delayUs),
          ringUs.trim() === '' ? 0 : parseNum(ringUs)
        );
        setReport({
          tone: result.status === 'PASS' ? 'ok' : result.status === 'FAIL' ? 'danger' : 'warn',
          title: `SOA ${result.status} · 预计关断 ${(offTimeSec * 1e6).toFixed(3)} µs · ${device.name}`,
          detail:
            result.status === 'PASS' || result.status === 'FAIL'
              ? `最差 SOA 利用率 ${result.maxUtilizationPct.toFixed(1)}% · VDS ${result.worstVds.toFixed(2)} V · ID ${result.worstId.toFixed(2)} A`
              : result.statusReason || '波形不足以判定。',
          warnings: result.warnings,
        });
      } catch (e) {
        setReport({ tone: 'danger', title: (e as Error).message });
      }
    },
    [scopeTab, presets, deviceId, tripUs, delayUs, ringUs]
  );

  const runProtection = () => {
    hasEvaluatedSoaRef.current = true;
    evaluateSoaForChannels(vdsId, idsId);
  };

  // Remap gate & SOA channel selections on LTspice step switch and auto-refresh SOA report
  const prevStepRef = useRef<{ tabId: string; stepKey: string } | null>(null);
  const activeStepKey = scopeTab ? getActiveLtspiceStepKey(scopeTab) : '';
  useEffect(() => {
    if (!scopeTab) {
      prevStepRef.current = null;
      return;
    }
    const prev = prevStepRef.current;
    prevStepRef.current = { tabId: scopeTab.id, stepKey: activeStepKey };
    if (!prev || prev.tabId !== scopeTab.id || prev.stepKey === activeStepKey) {
      return;
    }
    const nextVds = vdsId ? (remapChannelIdForStep(scopeTab, vdsId, { fallbackToFirst: false }) ?? '') : '';
    const nextIds = idsId ? (remapChannelIdForStep(scopeTab, idsId, { fallbackToFirst: false }) ?? '') : '';
    const nextGateH = gateHighId ? (remapChannelIdForStep(scopeTab, gateHighId, { fallbackToFirst: false }) ?? '') : '';
    const nextGateL = gateLowId ? (remapChannelIdForStep(scopeTab, gateLowId, { fallbackToFirst: false }) ?? '') : '';
    if (nextVds !== vdsId) setVdsId(nextVds);
    if (nextIds !== idsId) setIdsId(nextIds);
    if (nextGateH !== gateHighId) setGateHighId(nextGateH);
    if (nextGateL !== gateLowId) setGateLowId(nextGateL);
    if (hasEvaluatedSoaRef.current && nextVds && nextIds && deviceId) {
      evaluateSoaForChannels(nextVds, nextIds);
    }
  }, [scopeTab, activeStepKey, vdsId, idsId, gateHighId, gateLowId, deviceId, evaluateSoaForChannels]);

  return (
    <div className="space-y-4">
      {/* Unified KPI Strip (exact same surface & divider pattern as Tabs 01–04) */}
      <div className="dyno-card grid grid-cols-2 divide-y dyno-divide rounded-sm border font-mono text-xs tabular-nums md:grid-cols-4 md:divide-x md:divide-y-0">
        <div className="px-3.5 py-2.5">
          <div className="font-sans text-[11px] dyno-text-muted">PWM 载波周期</div>
          <div className="mt-1 text-sm font-semibold dyno-text-primary">
            {check ? `${check.periodUs.toFixed(2)} µs` : '--'}
          </div>
          <div className="mt-0.5 text-[11px] dyno-text-muted">
            f_sw = {Number.isFinite(parseNum(timing.fswKhz)) ? `${parseNum(timing.fswKhz).toFixed(2)} kHz` : '--'}
          </div>
        </div>

        <div className="px-3.5 py-2.5">
          <div className="font-sans text-[11px] dyno-text-muted">三相最小有效脉宽</div>
          <div className="mt-1 text-sm font-semibold">
            {check ? (
              check.pulsesOk ? (
                <span className="wvp-text-ok">全部满足</span>
              ) : (
                <span className="wvp-text-danger">存在窄脉宽不足</span>
              )
            ) : (
              <span className="dyno-text-muted">--</span>
            )}
          </div>
          <div className="mt-0.5 text-[11px] dyno-text-muted">
            下限 {timing.minPulseUs || '--'} µs · 死区 {timing.deadUs || '--'} µs
          </div>
        </div>

        <div className="px-3.5 py-2.5">
          <div className="font-sans text-[11px] dyno-text-muted">高边自举刷新裕量</div>
          <div className="mt-1 text-sm font-semibold">
            {check ? (
              bootstrapAllOk ? (
                <span className="wvp-text-ok">三相满足</span>
              ) : (
                <span className="wvp-text-danger">低边刷新不足</span>
              )
            ) : (
              <span className="dyno-text-muted">--</span>
            )}
          </div>
          <div className="mt-0.5 text-[11px] dyno-text-muted">
            最短刷新要求 {timing.bootstrapRefreshUs || '--'} µs
          </div>
        </div>

        <div className="px-3.5 py-2.5">
          <div className="font-sans text-[11px] dyno-text-muted">单分流 ADC 采样窗口</div>
          <div className="mt-1 text-sm font-semibold">
            {check ? (
              <span className={usableWindowCount === check.windows.length ? 'wvp-text-ok' : 'wvp-text-warn'}>
                {usableWindowCount} / {check.windows.length} 可用
              </span>
            ) : (
              <span className="dyno-text-muted">--</span>
            )}
          </div>
          <div className="mt-0.5 text-[11px] dyno-text-muted">
            最小窗口余量 {Number.isFinite(minWindowMarginUs) ? `${minWindowMarginUs.toFixed(3)} µs` : '--'}
          </div>
        </div>
      </div>

      {/* Section 1: Center-Aligned PWM & Single-Shunt Sampling Window */}
      <section aria-labelledby="pwm-timing-title" className="dyno-card rounded-sm border p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 id="pwm-timing-title" className="flex items-center gap-2 text-sm font-semibold dyno-text-primary">
              <Activity aria-hidden="true" className="h-4 w-4 dyno-accent-text" />
              中心对齐 PWM · 单分流采样窗口核算
            </h3>
            <p className="mt-0.5 text-xs dyno-text-muted">
              时间自载波周期起点计，高边有效脉冲关于 T/2 居中对称；未填写前不预填默认数值，可手动录入、绑定示波器或点击「载入示例」。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {channels.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  if (!showGateExtractor && !gateHighId) {
                    const hiGuess = channels.find((c) => /vg|gate|pwm|gh|ho|vhgs/i.test(c.name))?.id || channels[0].id;
                    const loGuess = channels.find((c) => c.id !== hiGuess && /gl|lo|vlgs|low/i.test(c.name))?.id || '';
                    setGateHighId(hiGuess);
                    setGateLowId(loGuess);
                  }
                  setShowGateExtractor((v) => !v);
                }}
                className="dyno-btn-ghost inline-flex items-center gap-1.5 rounded-sm border px-2.5 py-1 text-xs whitespace-nowrap cursor-pointer"
                title="复用 BLDC 门极分析模块，从示波器门极波形自动提取 f_sw 与死区时间"
              >
                <Zap className="h-3.5 w-3.5 dyno-accent-text" />
                门极提取 f_sw / 死区
              </button>
            )}
            {motorParams && (
              <button
                type="button"
                disabled={!canSyncMotorParams}
                onClick={handleSyncFromMotorParams}
                className="dyno-btn-ghost inline-flex items-center gap-1.5 rounded-sm border px-2.5 py-1 text-xs whitespace-nowrap cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                title={
                  canSyncMotorParams
                    ? `同步左侧面板参数：f_sw=${Number.isFinite(motorParams.fSwKhz) ? `${motorParams.fSwKhz} kHz` : '--'}，死区=${Number.isFinite(motorParams.tDeadNs) ? `${(motorParams.tDeadNs / 1000).toFixed(3)} µs` : '--'}`
                    : '左侧 f_sw 与死区均未填写'
                }
              >
                <RefreshCw className="h-3.5 w-3.5" />
                同步左侧 f_sw / 死区
              </button>
            )}
            <button
              type="button"
              onClick={handleLoadDemo}
              className="dyno-btn-ghost inline-flex items-center gap-1.5 rounded-sm border px-2.5 py-1 text-xs whitespace-nowrap cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              载入示例
            </button>
            <button
              type="button"
              onClick={handleClearTiming}
              className="dyno-btn-ghost inline-flex items-center gap-1.5 rounded-sm border px-2.5 py-1 text-xs whitespace-nowrap cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" />
              清空
            </button>
          </div>
        </div>

        {/* Optional Gate Channel Extractor Bar (reuses analyzePwmSwitchingAndDeadTime) */}
        {showGateExtractor && channels.length > 0 && (
          <div className="dyno-well flex flex-wrap items-end gap-2.5 rounded-sm border dyno-border px-3 py-2.5 text-xs">
            <label className="min-w-[160px] flex-1">
              <span className="mb-1 block text-[11px] dyno-text-muted">高边门极通道 (测 f_sw)</span>
              <select className={inputClass} value={gateHighId} onChange={(e) => setGateHighId(e.target.value)}>
                <option value="">选择高边门极通道</option>
                {channels.map((c) => (
                  <option key={c.id} value={c.id}>{c.name} [{c.unit}]</option>
                ))}
              </select>
            </label>
            <label className="min-w-[160px] flex-1">
              <span className="mb-1 block text-[11px] dyno-text-muted">低边门极通道 (选填，测双边死区)</span>
              <select className={inputClass} value={gateLowId} onChange={(e) => setGateLowId(e.target.value)}>
                <option value="">-- 仅测 f_sw --</option>
                {channels.map((c) => (
                  <option key={c.id} value={c.id}>{c.name} [{c.unit}]</option>
                ))}
              </select>
            </label>
            <button
              type="button"
              onClick={handleExtractFromGateChannels}
              className="dyno-btn-primary rounded-sm px-3 py-1.5 text-xs font-semibold whitespace-nowrap cursor-pointer"
            >
              提取并填入
            </button>
          </div>
        )}

        {/* Duty Source Switcher: Modulation Auto-Sweep vs Manual */}
        <div className="dyno-well rounded-sm border dyno-border p-3 space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1 rounded-sm border dyno-border p-0.5">
              <button
                type="button"
                onClick={() => handleSwitchDutyMode('modulation')}
                className={`inline-flex items-center gap-1 rounded-xs px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors ${
                  dutyMode === 'modulation' ? 'dyno-seg-active' : 'dyno-text-muted hover:dyno-text-primary'
                }`}
              >
                <Sliders className="h-3 w-3" />
                调制比自动扫全周期（推荐）
              </button>
              <button
                type="button"
                onClick={() => handleSwitchDutyMode('manual')}
                className={`rounded-xs px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors ${
                  dutyMode === 'manual' ? 'dyno-seg-active' : 'dyno-text-muted hover:dyno-text-primary'
                }`}
              >
                手动 / 示波器三相占空比
              </button>
            </div>

            {dutyMode === 'modulation' && syncedModPoint && (
              <button
                type="button"
                onClick={handleSyncModPoint}
                className="dyno-btn-ghost inline-flex items-center gap-1.5 rounded-sm border px-2.5 py-1 text-[11px] font-medium cursor-pointer"
                title={`来源：${syncedModPoint.label}`}
              >
                <RefreshCw className="h-3 w-3 dyno-accent-text" />
                同步当前工况 m_cmd={syncedModPoint.modDepthM.toFixed(3)} ({syncedModPoint.modulation})
              </button>
            )}
          </div>

          {dutyMode === 'modulation' && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-3 md:grid-cols-12 md:items-end">
                <label className="md:col-span-3 block min-w-0">
                  <span className="mb-1 block text-[11px] dyno-text-muted">调制方式（复用热仿真调制模型）</span>
                  <select
                    className={inputClass}
                    value={modulation}
                    onChange={(e) => setModulation(e.target.value as FocModulationMode)}
                  >
                    <option value="SVPWM">SVPWM (线性上限 1.1547)</option>
                    <option value="DPWM1">DPWM1 60° 钳位 (上限 1.1547)</option>
                    <option value="SPWM">SPWM 正弦 (上限 1.0000)</option>
                  </select>
                </label>

                <label className="md:col-span-3 block min-w-0">
                  <span className="mb-1 block text-[11px] dyno-text-muted">调制比 m (V_ph_pk / (Vbus/2))</span>
                  <input
                    className={inputClass}
                    type="number"
                    step="0.01"
                    min="0"
                    max="1.2"
                    placeholder="如 0.80 或点上方同步"
                    value={modDepthStr}
                    onChange={(e) => setModDepthStr(e.target.value)}
                  />
                </label>

                <div className="md:col-span-6 space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                    <span className="dyno-text-muted">
                      查看电角度 θ_e = <strong className="font-mono dyno-text-primary">{thetaElecDeg.toFixed(0)}°</strong>
                    </span>
                    <div className="flex flex-wrap items-center gap-1">
                      {[
                        { label: '0° 扇区边界', deg: 0 },
                        { label: '15°', deg: 15 },
                        { label: '30° 扇区中点', deg: 30 },
                      ].map((p) => (
                        <button
                          key={p.deg}
                          type="button"
                          onClick={() => setThetaElecDeg(p.deg)}
                          className="dyno-btn-ghost rounded-xs border px-1.5 py-0.5 text-[10px] cursor-pointer"
                        >
                          {p.label}
                        </button>
                      ))}
                      {fullCycleScan && (
                        <button
                          type="button"
                          onClick={() => setThetaElecDeg(Math.round(fullCycleScan!.worstAngleDeg))}
                          className="dyno-btn-ghost rounded-xs border px-1.5 py-0.5 text-[10px] cursor-pointer dyno-accent-text"
                          title="跳转至 360° 全周期内单分流采样窗口余量最小的角度"
                        >
                          定位最恶劣角度 ({fullCycleScan.worstAngleDeg.toFixed(0)}°)
                        </button>
                      )}
                    </div>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={359}
                    step={1}
                    value={thetaElecDeg}
                    onChange={(e) => setThetaElecDeg(Number(e.target.value))}
                    className="w-full accent-[var(--accent)]"
                  />
                </div>
              </div>

              {modDutyCalc && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t dyno-border pt-2 font-mono text-[11px] tabular-nums">
                  <span className="dyno-text-secondary">
                    当前 θ_e={thetaElecDeg.toFixed(0)}° 自动解算占空比：
                    <strong className="ml-1 dyno-text-primary">A={modDutyCalc.dutyPct[0].toFixed(2)}%</strong>
                    {' · '}
                    <strong className="dyno-text-primary">B={modDutyCalc.dutyPct[1].toFixed(2)}%</strong>
                    {' · '}
                    <strong className="dyno-text-primary">C={modDutyCalc.dutyPct[2].toFixed(2)}%</strong>
                  </span>
                  {modDutyCalc.overmodulated && (
                    <span className="rounded-xs border px-1.5 py-0.5 dyno-alert-warn font-sans">
                      ▲ 已超过 {modulation} 线性调制上限 ({modDutyCalc.linearCeilingM.toFixed(4)})
                    </span>
                  )}
                </div>
              )}

              {fullCycleScan && (
                <div className="grid grid-cols-2 gap-2 border-t dyno-border pt-2.5 sm:grid-cols-4 font-mono text-[11px] tabular-nums">
                  <div className="rounded-xs border dyno-border px-2.5 py-1.5">
                    <div className="font-sans text-[10px] dyno-text-muted">全周期单分流盲区占比</div>
                    <div className={`mt-0.5 text-xs font-semibold ${fullCycleScan.blindZonePct > 25 ? 'wvp-text-warn' : 'dyno-text-primary'}`}>
                      {fullCycleScan.blindZonePct.toFixed(1)}% ({fullCycleScan.blindAngleCount}/{fullCycleScan.steps}°)
                    </div>
                  </div>
                  <div className="rounded-xs border dyno-border px-2.5 py-1.5">
                    <div className="font-sans text-[10px] dyno-text-muted">扇区中点最大窗口余量</div>
                    <div className={`mt-0.5 text-xs font-semibold ${fullCycleScan.bestMinWindowMarginUs >= 0 ? 'wvp-text-ok' : 'wvp-text-danger'}`}>
                      {fullCycleScan.bestMinWindowMarginUs.toFixed(3)} µs (@{fullCycleScan.bestAngleDeg.toFixed(0)}°)
                    </div>
                  </div>
                  <div className="rounded-xs border dyno-border px-2.5 py-1.5">
                    <div className="font-sans text-[10px] dyno-text-muted">360° 脉宽 / 自举全周期判定</div>
                    <div className={`mt-0.5 text-xs font-semibold ${fullCycleScan.allPulsesOk && fullCycleScan.allBootstrapOk ? 'wvp-text-ok' : 'wvp-text-danger'}`}>
                      {fullCycleScan.allPulsesOk && fullCycleScan.allBootstrapOk
                        ? '✓ 全周期通过'
                        : !fullCycleScan.allBootstrapOk
                        ? '✕ 高调制自举不足'
                        : '✕ 存在窄脉宽不足'}
                    </div>
                  </div>
                  <div className="rounded-xs border dyno-border px-2.5 py-1.5">
                    <div className="font-sans text-[10px] dyno-text-muted">安全无削波最大调制比 m_max</div>
                    <div className="mt-0.5 text-xs font-semibold dyno-accent-text">
                      {fullCycleScan.maxPulseBootstrapModDepthM.toFixed(3)} / {fullCycleScan.linearCeilingM.toFixed(3)}
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Compact Parameter Grid directly on dyno-card surface */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5 text-xs">
          {(dutyMode === 'modulation' ? MOD_TIMING_FIELDS : timingFields).map(({ key, label, scope }) => (
            <label key={key} className="block min-w-0">
              <span className="mb-1 block text-[11px] dyno-text-muted">{label}</span>
              {scope ? (
                <ScopeBoundNumberField
                  fieldId={scope.fieldId}
                  label={label}
                  kind={scope.kind}
                  targetUnit={scope.targetUnit}
                  value={parseNum(timing[key])}
                  step={scope.step}
                  min={scope.min}
                  max={scope.max}
                  precision={scope.precision}
                  placeholder="--"
                  ariaLabel={label}
                  onChange={(val) =>
                    setTiming((prev) => ({ ...prev, [key]: Number.isFinite(val) ? String(val) : '' }))
                  }
                  className={inputClass}
                />
              ) : (
                <input
                  className={inputClass}
                  type="number"
                  step="any"
                  placeholder="--"
                  value={timing[key]}
                  onChange={(event) => setTiming((prev) => ({ ...prev, [key]: event.target.value }))}
                />
              )}
            </label>
          ))}
        </div>

        {allTimingEmpty && (
          <div className="dyno-well rounded-sm border dyno-border px-3 py-4 text-center text-xs dyno-text-muted">
            请录入中心对齐 PWM 频率、调制比 m（或手动三相占空比）、死区与采样链时间参数（或点击「载入示例」）后自动核算全周期最小脉宽、自举刷新及单分流 ADC 采样窗口。
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="dyno-alert-danger flex items-start gap-2 rounded-sm border px-3 py-2 text-xs"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {check && (
          <div className="grid grid-cols-1 gap-4 border-t dyno-border pt-4 xl:grid-cols-12">
            {/* Left: 3-Phase Pulse Width & Bootstrap Table (transparent on dyno-card) */}
            <div className="rounded-sm border dyno-border overflow-hidden xl:col-span-5">
              <div className="flex items-center justify-between border-b dyno-border px-3 py-2">
                <span className="text-xs font-semibold dyno-text-primary">三相脉宽与自举刷新校验</span>
                <span className="font-mono text-[11px] tabular-nums dyno-text-muted">
                  T = {check.periodUs.toFixed(2)} µs
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs tabular-nums">
                  <thead>
                    <tr className="border-b dyno-border text-[11px] dyno-text-muted">
                      <th scope="col" className="whitespace-nowrap px-3 py-1.5 font-medium">
                        相位
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-1.5 font-medium">
                        高边 (µs)
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-1.5 font-medium">
                        低边 (µs)
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-1.5 font-medium">
                        最小脉宽
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-1.5 font-medium">
                        自举刷新
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y dyno-divide dyno-text-primary">
                    {check.legs.map((leg) => (
                      <tr key={leg.phase}>
                        <th scope="row" className="px-3 py-2 font-medium">
                          {leg.phase} 相
                        </th>
                        <td className="px-3 py-2 font-mono">{leg.highUs.toFixed(3)}</td>
                        <td className="px-3 py-2 font-mono">{leg.lowUs.toFixed(3)}</td>
                        {[leg.pulseOk, leg.bootstrapOk].map((ok, i) => (
                          <td key={i} className="px-3 py-2">
                            <span
                              className={`inline-flex items-center rounded-xs border px-1.5 py-0.5 font-mono text-[11px] ${
                                ok ? 'dyno-alert-ok' : 'dyno-alert-danger'
                              }`}
                            >
                              {ok ? '✓ 满足' : '✕ 不足'}
                            </span>
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Right: Single-Shunt ADC Trigger Windows (transparent on dyno-card) */}
            <div className="rounded-sm border dyno-border p-3 space-y-3 xl:col-span-7">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b dyno-border pb-1.5">
                <h4 className="text-xs font-semibold dyno-text-primary">单分流 ADC 触发窗口分布</h4>
                <span className="font-mono text-[11px] tabular-nums dyno-text-muted">
                  0 · T/2 ({(check.periodUs / 2).toFixed(2)} µs) · T ({check.periodUs.toFixed(2)} µs)
                </span>
              </div>

              {check.windows.map((window, i) => {
                const trigger = parseNum(adcTriggers[i]);
                const canSample = window.marginUs >= 0 && check!.pulsesOk;
                const ranges = [window.firstHalfUs, window.secondHalfUs];
                const triggerOk = canSample && ranges.some(([start, end]) => trigger >= start && trigger <= end);
                return (
                  <div
                    key={i}
                    className={`grid gap-x-3 gap-y-2 sm:grid-cols-[minmax(0,1fr)_9.5rem] sm:items-start ${
                      i > 0 ? 'border-t dyno-border pt-3' : ''
                    }`}
                  >
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 text-xs">
                        <span className="font-semibold dyno-text-primary">
                          窗口 {i + 1} · 高边 {window.highPhases}
                        </span>
                        <span
                          className={`font-mono text-[11px] tabular-nums ${
                            canSample ? 'dyno-text-secondary' : 'wvp-text-warn'
                          }`}
                        >
                          余量 {window.marginUs.toFixed(3)} µs
                        </span>
                      </div>

                      {canSample ? (
                        <>
                          <div
                            className="dyno-well relative h-2.5 overflow-hidden rounded-xs border"
                            aria-hidden="true"
                          >
                            <span className="absolute inset-y-0 left-1/2 border-l border-dashed dyno-border" />
                            {ranges.map(([start, end]) => (
                              <span
                                key={start}
                                className="absolute inset-y-0 min-w-[2px]"
                                style={{
                                  backgroundColor: 'var(--accent)',
                                  left: `${(100 * start) / check!.periodUs}%`,
                                  width: `${(100 * (end - start)) / check!.periodUs}%`,
                                }}
                              />
                            ))}
                          </div>
                          <div className="flex flex-wrap justify-between gap-x-2 gap-y-1 font-mono text-[11px] tabular-nums dyno-text-secondary">
                            {ranges.map(([start, end], rIdx) => (
                              <span key={start}>
                                {rIdx === 0 ? '前半周期' : '后半周期'}: {start.toFixed(3)}–{end.toFixed(3)} µs
                              </span>
                            ))}
                          </div>
                        </>
                      ) : (
                        <p className="dyno-alert-warn inline-block rounded-xs border px-2 py-0.5 text-[11px]">
                          ▲ 无可信 ADC 触发窗口（脉宽或建立余量不足）
                        </p>
                      )}
                    </div>

                    <label className="block text-xs">
                      <span className="mb-1 block text-[11px] dyno-text-muted">实际 ADC 触发 (µs)</span>
                      <input
                        aria-label={`高边 ${window.highPhases} 的实际 ADC 触发 (µs)`}
                        className={inputClass}
                        type="number"
                        step="any"
                        placeholder="选填校核"
                        value={adcTriggers[i]}
                        onChange={(e) =>
                          setAdcTriggers(adcTriggers.map((value, j) => (i === j ? e.target.value : value)))
                        }
                      />
                      {Number.isFinite(trigger) && (
                        <span
                          className={`mt-1.5 inline-block rounded-xs border px-1.5 py-0.5 font-mono text-[10px] ${
                            triggerOk ? 'dyno-alert-ok' : 'dyno-alert-warn'
                          }`}
                          role="status"
                        >
                          {triggerOk ? '✓ 落在窗口内' : '▲ 超出窗口'}
                        </span>
                      )}
                    </label>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>

      {/* Section 2: Overcurrent Shutdown Measured Waveform SOA */}
      <section
        aria-labelledby="pwm-soa-title"
        className="dyno-card rounded-sm border p-4 space-y-4"
        onChange={() => {
          hasEvaluatedSoaRef.current = false;
          setReport(null);
        }}
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 id="pwm-soa-title" className="flex items-center gap-2 text-sm font-semibold dyno-text-primary">
              <ShieldCheck aria-hidden="true" className="h-4 w-4 dyno-accent-text" />
              过流关断 · 实测波形 SOA 核验
            </h3>
            <p className="mt-0.5 text-xs dyno-text-muted leading-relaxed">
              请在示波器载入同一颗 MOS 的同步 VDS / ID 实测波形并完成探头时延校正；波形需覆盖过流触发前应力与关断后振铃，且 SOA 曲线温度应匹配实测结温。
            </p>
          </div>

          <div className="inline-flex items-center gap-2 rounded-sm border dyno-border px-2.5 py-1 text-xs">
            <Waves className="h-3.5 w-3.5 shrink-0 dyno-accent-text" />
            <span className="dyno-text-muted whitespace-nowrap">示波器记录:</span>
            <span className="max-w-[260px] truncate font-mono text-[11px] dyno-text-primary" title={scopeTab?.fileName}>
              {scopeTab?.fileName ?? '当前无活动波形'}
            </span>
            {scopeTab && (
              <span className="font-mono text-[11px] tabular-nums dyno-text-muted whitespace-nowrap">
                ({channels.length} 通道)
              </span>
            )}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6 text-xs">
          <label className="block min-w-0">
            <span className="mb-1 block text-[11px] dyno-text-muted">VDS 通道</span>
            <select className={inputClass} value={vdsId} onChange={(e) => setVdsId(e.target.value)}>
              <option value="">选择通道</option>
              {channels.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  {ch.name} [{ch.unit}]
                </option>
              ))}
            </select>
          </label>

          <label className="block min-w-0">
            <span className="mb-1 block text-[11px] dyno-text-muted">ID 通道</span>
            <select className={inputClass} value={idsId} onChange={(e) => setIdsId(e.target.value)}>
              <option value="">选择通道</option>
              {channels.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  {ch.name} [{ch.unit}]
                </option>
              ))}
            </select>
          </label>

          <label className="block min-w-0">
            <span className="mb-1 block text-[11px] dyno-text-muted">器件 SOA 曲线</span>
            <select className={inputClass} value={deviceId} onChange={(e) => setDeviceId(e.target.value)}>
              <option value="">选择器件曲线</option>
              {presets.map((device) => (
                <option key={device.id} value={device.id}>
                  {device.name}
                </option>
              ))}
            </select>
          </label>

          <label className="block min-w-0">
            <span className="mb-1 block text-[11px] dyno-text-muted">过流阈值跨越 (µs)</span>
            <input
              className={inputClass}
              type="number"
              step="any"
              placeholder="沿用 Time 轴"
              value={tripUs}
              onChange={(e) => setTripUs(e.target.value)}
            />
          </label>

          <label className="block min-w-0">
            <span className="mb-1 block text-[11px] dyno-text-muted">总关断延迟 (µs)</span>
            <input
              className={inputClass}
              type="number"
              step="any"
              placeholder="检测+消隐+驱动"
              value={delayUs}
              onChange={(e) => setDelayUs(e.target.value)}
            />
          </label>

          <label className="block min-w-0">
            <span className="mb-1 block text-[11px] dyno-text-muted">振铃观察窗口 (µs)</span>
            <input
              className={inputClass}
              type="number"
              step="any"
              placeholder="0 (选填)"
              value={ringUs}
              onChange={(e) => setRingUs(e.target.value)}
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t dyno-border pt-3">
          <p className="text-xs dyno-text-muted">
            触发时间沿用示波器记录的 Time 轴；总关断延迟从过流越阈起算，包含检测、消隐及栅极驱动传输延迟。
          </p>
          <button
            className="dyno-btn-primary inline-flex items-center gap-1.5 cursor-pointer rounded-sm px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0"
            type="button"
            onClick={runProtection}
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            核算关断 SOA
          </button>
        </div>

        {report && (
          <div
            className={`rounded-sm border px-3.5 py-2.5 text-xs space-y-1.5 ${
              report.tone === 'ok'
                ? 'dyno-alert-ok'
                : report.tone === 'danger'
                ? 'dyno-alert-danger'
                : 'dyno-alert-warn'
            }`}
            role="status"
          >
            <div className="flex items-center gap-1.5 font-semibold">
              {report.tone === 'ok' ? (
                <CheckCircle2 className="h-4 w-4 shrink-0" />
              ) : (
                <AlertTriangle className="h-4 w-4 shrink-0" />
              )}
              <span>{report.title}</span>
            </div>
            {report.detail && <p className="font-mono text-[11px] tabular-nums dyno-text-primary">{report.detail}</p>}
            {Boolean(report.warnings?.length) && (
              <ul className="list-disc pl-4 text-[11px] dyno-text-secondary space-y-0.5">
                {report.warnings?.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
