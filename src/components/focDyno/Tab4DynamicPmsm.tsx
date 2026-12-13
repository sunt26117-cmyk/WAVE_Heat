import React, { useMemo, useRef, useState } from 'react';
import { Activity, AlertTriangle, Download, FileJson, Play, Plus, Trash2 } from 'lucide-react';
import {
  DynamicControlMode,
  DynamicPmsmParams,
  DynamicScenarioStep,
  type PmsmFluxMap,
  buildDynamicPmsmCsv,
  buildDynamicPmsmScopeTab,
  buildDynamicPresetScenario,
  createPmsmFluxMapImportTemplate,
  parsePmsmFluxMapJson,
  kePrimeToPsiF,
  simulateDynamicPmsm,
} from '../../modules/focDyno/dynamicPmsm';
import { MotorParams } from '../../modules/focDyno/motorPhysics';
import { TabState } from '../../types/models';
import { useContainerWidth } from './Charts';
import { SmoothNumberInput } from './SmoothNumberInput';
import { ScopeBoundNumberField, useScopeFieldBindings } from './ScopeBoundNumberField';
import { useFocChartPalette } from './chartTheme';

interface Tab4DynamicPmsmProps {
  baseParams: MotorParams;
  onSendTabToScope: (tab: TabState) => void;
  onNotify: (msg: string) => void;
}

function niceBounds(minVal: number, maxVal: number, minSpan: number): [number, number] {
  const lo = Number.isFinite(minVal) ? minVal : 0;
  const hi = Number.isFinite(maxVal) ? maxVal : minSpan;
  const span = Math.max(minSpan, hi - lo);
  const pad = span * 0.08;
  return [lo - pad, hi + pad];
}

function formatTick(v: number, digits: number): string {
  if (!Number.isFinite(v)) return '0';
  if (Math.abs(v) < 1e-9) return '0';
  return v.toFixed(digits);
}

export const Tab4DynamicPmsm: React.FC<Tab4DynamicPmsmProps> = ({
  baseParams,
  onSendTabToScope,
  onNotify,
}) => {
  const { clearBindings } = useScopeFieldBindings();
  const chartPalette = useFocChartPalette();
  const plotContainerRef = useRef<HTMLDivElement>(null);
  const plotW = useContainerWidth(plotContainerRef, 780);
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);

  const [ldMh, setLdMh] = useState<number>(Number.NaN);
  const [lqMh, setLqMh] = useState<number>(Number.NaN);
  const [jKgM2, setJKgM2] = useState<number>(Number.NaN);
  const [bVisc, setBVisc] = useState<number>(Number.NaN);
  const [tCoulomb, setTCoulomb] = useState<number>(Number.NaN);
  const [vBusV, setVBusV] = useState<number>(Number.NaN);
  const [iMaxA, setIMaxA] = useState<number>(Number.NaN);
  const [controlMode, setControlMode] = useState<DynamicControlMode>('mtpa_current_loop');
  const [durationSec, setDurationSec] = useState<number>(Number.NaN);
  const [scenario, setScenario] = useState<DynamicScenarioStep[]>([]);
  const [fluxMap, setFluxMap] = useState<PmsmFluxMap | undefined>(undefined);
  const [fluxMapFileName, setFluxMapFileName] = useState<string>('');
  const [windingTempC, setWindingTempC] = useState<number>(Number.NaN);
  const [magnetTempC, setMagnetTempC] = useState<number>(Number.NaN);
  const [rsTempCoeffPpmPerC, setRsTempCoeffPpmPerC] = useState<number>(Number.NaN);
  const [psiTempCoeffPpmPerC, setPsiTempCoeffPpmPerC] = useState<number>(Number.NaN);

  const handleFluxMapFile = async (file?: File) => {
    if (!file) return;
    try {
      const parsed = parsePmsmFluxMapJson(await file.text());
      setFluxMap(parsed);
      setFluxMapFileName(file.name);
      if (parsed.referenceTemperatureC !== undefined) setMagnetTempC(parsed.referenceTemperatureC);
      onNotify(`已导入 PMSM 非线性磁链 Map：${file.name}`);
    } catch (err) {
      setFluxMap(undefined);
      setFluxMapFileName('');
      onNotify(`磁链 Map 导入失败，已清除旧 Map 防止误用：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const downloadFluxMapTemplate = () => {
    const blob = new Blob([JSON.stringify(createPmsmFluxMapImportTemplate(), null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = 'pmsm-flux-map-template.json';
    document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url);
  };

  const hasBaseNameplate =
    Number.isFinite(baseParams.polePairs) &&
    baseParams.polePairs >= 1 &&
    Number.isFinite(baseParams.kePrime) &&
    baseParams.kePrime > 0 &&
    ((baseParams.rsEffOverrideOhm !== null &&
      Number.isFinite(baseParams.rsEffOverrideOhm) &&
      baseParams.rsEffOverrideOhm > 0) ||
      (Number.isFinite(baseParams.rLL25Ohm) && baseParams.rLL25Ohm > 0));

  const dynParams: DynamicPmsmParams | null = useMemo(() => {
    if (
      !hasBaseNameplate ||
      !Number.isFinite(ldMh) ||
      ldMh <= 0 ||
      !Number.isFinite(lqMh) ||
      lqMh <= 0 ||
      !Number.isFinite(jKgM2) ||
      jKgM2 <= 0 ||
      !Number.isFinite(vBusV) ||
      vBusV < 2 ||
      !Number.isFinite(iMaxA) ||
      iMaxA < 0.5
    ) {
      return null;
    }
    // Normalize Rs back to 25°C so simulateDynamicPmsm applies windingTempC scaling exactly once.
    const baseTCoil = Number.isFinite(baseParams.tCoilC) ? baseParams.tCoilC : 25;
    const rsAt25Ohm =
      baseParams.rsEffOverrideOhm !== null &&
      Number.isFinite(baseParams.rsEffOverrideOhm) &&
      baseParams.rsEffOverrideOhm > 0
        ? baseParams.rsEffOverrideOhm / Math.max(0.2, 1 + 0.00393 * (baseTCoil - 25))
        : Math.max(1e-6, baseParams.rLL25Ohm * 0.5);
    return {
      polePairs: baseParams.polePairs,
      rsOhm: rsAt25Ohm,
      ldH: Math.max(1e-6, ldMh * 1e-3),
      lqH: Math.max(1e-6, lqMh * 1e-3),
      psiFVs: kePrimeToPsiF(baseParams.kePrime, baseParams.polePairs),
      jKgM2: Math.max(1e-7, jKgM2),
      bNmSPerRad: Number.isFinite(bVisc) ? Math.max(0, bVisc) : 0,
      tCoulombNm: Number.isFinite(tCoulomb) ? Math.max(0, tCoulomb) : 0,
      vBusV: Math.max(2, vBusV),
      iMaxA: Math.max(0.5, iMaxA),
      controlMode,
      fluxMap,
      windingTempC: Number.isFinite(windingTempC) ? windingTempC : 25,
      magnetTempC: Number.isFinite(magnetTempC) ? magnetTempC : (fluxMap?.referenceTemperatureC ?? 25),
      referenceTempC: 25,
      rsTempCoeffPerC: Number.isFinite(rsTempCoeffPpmPerC) ? rsTempCoeffPpmPerC * 1e-6 : 0,
      psiTempCoeffPerC: fluxMap ? 0 : (Number.isFinite(psiTempCoeffPpmPerC) ? psiTempCoeffPpmPerC * 1e-6 : 0),
    };
  }, [hasBaseNameplate, baseParams, ldMh, lqMh, jKgM2, bVisc, tCoulomb, vBusV, iMaxA, controlMode, fluxMap, windingTempC, magnetTempC, rsTempCoeffPpmPerC, psiTempCoeffPpmPerC]);

  const scenarioReady =
    scenario.length > 0 &&
    scenario.every(
      (s) =>
        Number.isFinite(s.tStartSec) &&
        Number.isFinite(s.tEndSec) &&
        Number.isFinite(s.tLoadNm) &&
        Number.isFinite(s.speedRefRpm ?? 0)
    );
  const canRunSim = Boolean(dynParams && Number.isFinite(durationSec) && durationSec > 0 && scenarioReady);
  const simInputFp = useMemo(
    () =>
      JSON.stringify([
        dynParams?.polePairs,
        dynParams?.rsOhm,
        dynParams?.ldH,
        dynParams?.lqH,
        dynParams?.psiFVs,
        dynParams?.jKgM2,
        dynParams?.bNmSPerRad,
        dynParams?.tCoulombNm,
        dynParams?.vBusV,
        dynParams?.iMaxA,
        dynParams?.controlMode,
        dynParams?.windingTempC,
        dynParams?.magnetTempC,
        dynParams?.rsTempCoeffPerC,
        dynParams?.psiTempCoeffPerC,
        fluxMapFileName,
        durationSec,
        scenario,
      ]),
    [dynParams, fluxMapFileName, durationSec, scenario]
  );

  const [simState, setSimState] = useState<{
    result: ReturnType<typeof simulateDynamicPmsm> | null;
    error: string;
    runFp: string;
  }>({ result: null, error: '', runFp: '' });

  const handleRunSimulation = () => {
    if (!dynParams || !Number.isFinite(durationSec) || durationSec <= 0 || !scenarioReady) {
      onNotify('请先完善左侧电机核心铭牌（p / Ke\' / R_LL）以及电感、惯量、母线、限流、时长与分段工况。');
      return;
    }
    try {
      const res = simulateDynamicPmsm(dynParams, {
        durationSec,
        dtOutSec: Math.max(1e-4, durationSec / 800),
        initialSpeedRpm: 0,
        scenario,
      });
      setSimState({ result: res, error: '', runFp: simInputFp });
      setHoverIndex(null);
      onNotify('动态 PMSM dq 瞬态仿真已完成');
    } catch (err) {
      setSimState({ result: null, error: err instanceof Error ? err.message : String(err), runFp: simInputFp });
    }
  };

  const simResult = simState.result;
  const simStale = Boolean(simResult && simState.runFp !== simInputFp);
  const simulation = {
    result: simResult,
    error: simState.error,
    isIdle: !simResult && !simState.error,
  };

  const applyPreset = (preset: 'startup_load_step' | 'four_quadrant_regen' | 'ipm_mtpa_fw') => {
    const p = buildDynamicPresetScenario(preset);
    const baseLphMh =
      Number.isFinite(baseParams.lLLmH) && baseParams.lLLmH > 0 ? baseParams.lLLmH * 0.5 : 0.22;
    setLdMh(p.paramsPatch.ldH !== undefined ? p.paramsPatch.ldH * 1e3 : Number.isFinite(ldMh) && ldMh > 0 ? ldMh : baseLphMh);
    setLqMh(p.paramsPatch.lqH !== undefined ? p.paramsPatch.lqH * 1e3 : Number.isFinite(lqMh) && lqMh > 0 ? lqMh : baseLphMh);
    setJKgM2(p.paramsPatch.jKgM2 !== undefined ? p.paramsPatch.jKgM2 : Number.isFinite(jKgM2) && jKgM2 > 0 ? jKgM2 : 5e-5);
    setBVisc(p.paramsPatch.bNmSPerRad !== undefined ? p.paramsPatch.bNmSPerRad : Number.isFinite(bVisc) ? bVisc : 5e-5);
    if (p.paramsPatch.tCoulombNm !== undefined) setTCoulomb(p.paramsPatch.tCoulombNm);
    setVBusV(p.paramsPatch.vBusV !== undefined ? p.paramsPatch.vBusV : Number.isFinite(vBusV) && vBusV >= 2 ? vBusV : 13.5);
    setIMaxA(p.paramsPatch.iMaxA !== undefined ? p.paramsPatch.iMaxA : Number.isFinite(iMaxA) && iMaxA >= 0.5 ? iMaxA : 12);
    clearBindings(['tab4.vBusV', 'tab4.iMaxA', 'tab4.windingTempC', 'tab4.magnetTempC']);
    if (p.paramsPatch.controlMode !== undefined) setControlMode(p.paramsPatch.controlMode);
    if (!Number.isFinite(windingTempC)) setWindingTempC(Number.isFinite(baseParams.tCoilC) ? baseParams.tCoilC : 25);
    if (!Number.isFinite(magnetTempC)) setMagnetTempC(25);
    if (!Number.isFinite(rsTempCoeffPpmPerC)) setRsTempCoeffPpmPerC(3930);
    if (!Number.isFinite(psiTempCoeffPpmPerC)) setPsiTempCoeffPpmPerC(0);
    setDurationSec(p.config.durationSec);
    setScenario(p.config.scenario);
    setHoverIndex(null);
    onNotify(
      hasBaseNameplate
        ? `已载入动态场景预设 (${preset})，点击「开始瞬态仿真」运行`
        : `已载入动态场景预设 (${preset})；请补充左侧电机 p / Ke' / R_LL 后点击「开始瞬态仿真」`
    );
  };

  const handleClearDynamic = () => {
    clearBindings(['tab4.vBusV', 'tab4.iMaxA', 'tab4.windingTempC', 'tab4.magnetTempC']);
    setLdMh(Number.NaN);
    setLqMh(Number.NaN);
    setJKgM2(Number.NaN);
    setBVisc(Number.NaN);
    setTCoulomb(Number.NaN);
    setVBusV(Number.NaN);
    setIMaxA(Number.NaN);
    setDurationSec(Number.NaN);
    setScenario([]);
    setFluxMap(undefined);
    setFluxMapFileName('');
    setWindingTempC(Number.NaN);
    setMagnetTempC(Number.NaN);
    setRsTempCoeffPpmPerC(Number.NaN);
    setPsiTempCoeffPpmPerC(Number.NaN);
    setSimState({ result: null, error: '', runFp: '' });
    setHoverIndex(null);
    onNotify('已清空动态 PMSM 参数与分段场景');
  };

  const handleAddScenarioStep = () => {
    setScenario((prev) => {
      const prevEnd =
        prev.length > 0 && Number.isFinite(prev[prev.length - 1].tEndSec)
          ? prev[prev.length - 1].tEndSec
          : 0;
      const nextEnd =
        Number.isFinite(durationSec) && durationSec > prevEnd
          ? durationSec
          : Number((prevEnd + 0.1).toFixed(3));
      return [
        ...prev,
        { tStartSec: prevEnd, tEndSec: nextEnd, tLoadNm: Number.NaN, speedRefRpm: Number.NaN },
      ];
    });
  };

  const padL = 58;
  const padR = 16;
  const subH = 104;
  const subHBottom = 122;
  const plotInnerW = Math.max(120, plotW - padL - padR);

  const subplotData = useMemo(() => {
    if (!simResult || simResult.time.length < 2) return null;
    const n = simResult.time.length;
    const tMax = Math.max(1e-6, simResult.time[n - 1] ?? 1);
    const stride = Math.max(1, Math.floor(n / 360));

    const findMinMax = (arrays: Float64Array[]): [number, number] => {
      let lo = Infinity;
      let hi = -Infinity;
      for (const arr of arrays) {
        for (let i = 0; i < arr.length; i++) {
          const v = arr[i];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
      return [lo, hi];
    };

    const [nLoRaw, nHiRaw] = findMinMax([simResult.nRpm]);
    const [nMin, nMax] = niceBounds(Math.min(0, nLoRaw), Math.max(50, nHiRaw), 100);

    const [iLoRaw, iHiRaw] = findMinMax([simResult.idA, simResult.iqA]);
    const [iMin, iMax] = niceBounds(Math.min(0, iLoRaw), Math.max(0.5, iHiRaw), 1);

    const [tLoRaw, tHiRaw] = findMinMax([simResult.teNm, simResult.tLoadNm]);
    const [tMin, tMaxVal] = niceBounds(Math.min(0, tLoRaw), Math.max(0.02, tHiRaw), 0.05);

    const buildPath = (arr: Float64Array, minVal: number, maxVal: number, h: number, padT: number, padB: number) => {
      const span = Math.max(1e-9, maxVal - minVal);
      const pts: string[] = [];
      for (let i = 0; i < n; i += stride) {
        const x = padL + (simResult.time[i] / tMax) * plotInnerW;
        const y = h - padB - ((arr[i] - minVal) / span) * (h - padT - padB);
        pts.push(`${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`);
      }
      if ((n - 1) % stride !== 0) {
        const x = padL + (simResult.time[n - 1] / tMax) * plotInnerW;
        const y = h - padB - ((arr[n - 1] - minVal) / span) * (h - padT - padB);
        pts.push(`L${x.toFixed(1)},${y.toFixed(1)}`);
      }
      return pts.join(' ');
    };

    const xTicks = [0, 0.25, 0.5, 0.75, 1].map((frac) => ({
      frac,
      x: padL + frac * plotInnerW,
      tSec: frac * tMax,
    }));

    return {
      n,
      tMax,
      xTicks,
      speed: {
        min: nMin,
        max: nMax,
        path: buildPath(simResult.nRpm, nMin, nMax, subH, 12, 10),
      },
      current: {
        min: iMin,
        max: iMax,
        pathId: buildPath(simResult.idA, iMin, iMax, subH, 12, 10),
        pathIq: buildPath(simResult.iqA, iMin, iMax, subH, 12, 10),
      },
      torque: {
        min: tMin,
        max: tMaxVal,
        pathTe: buildPath(simResult.teNm, tMin, tMaxVal, subHBottom, 12, 26),
        pathTload: buildPath(simResult.tLoadNm, tMin, tMaxVal, subHBottom, 12, 26),
      },
    };
  }, [simResult, plotInnerW]);

  const handlePlotMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!simResult || !subplotData) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const xRel = e.clientX - rect.left - padL;
    const frac = Math.max(0, Math.min(1, xRel / Math.max(1, plotInnerW)));
    const idx = Math.round(frac * (simResult.time.length - 1));
    setHoverIndex(idx);
  };

  const handleDownloadCsv = () => {
    if (!simResult) return;
    const csv = buildDynamicPmsmCsv(simResult);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `dynamic_pmsm_dq_SYNTHETIC_UNCALIBRATED.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 500);
    onNotify('已导出动态 dq 仿真 CSV（含 synthetic_assumed_uncalibrated 来源标记）');
  };

  const activeIdx =
    simResult && hoverIndex !== null && hoverIndex >= 0 && hoverIndex < simResult.time.length
      ? hoverIndex
      : null;

  const hoverX =
    activeIdx !== null && simResult && subplotData
      ? padL + (simResult.time[activeIdx] / subplotData.tMax) * plotInnerW
      : null;

  const mapY = (val: number, minVal: number, maxVal: number, h: number, padT: number, padB: number) =>
    h - padB - ((val - minVal) / Math.max(1e-9, maxVal - minVal)) * (h - padT - padB);

  return (
    <div className="space-y-4">
      <div className="dyno-alert-warn flex flex-wrap items-center justify-between gap-2 rounded-md border px-4 py-2 text-xs">
        <div className="flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>
            <strong>合成假设动态模型 (synthetic_assumed_uncalibrated)</strong> · 独立 dq 轴微分方程 (RK4)，严格隔离于 Tab 1 稳态测功标定器与实测波形。
          </span>
        </div>
        <span className="font-mono text-[11px] tabular-nums">
          {simResult ? `h_rk4=${(simResult.dtInternalSec * 1e6).toFixed(1)} µs · substeps=${simResult.substepsPerOutput}` : '待填写参数与工况分段'}
        </span>
      </div>

      {simulation.error && <div className="dyno-alert-danger rounded-md border px-3 py-2 text-xs"><strong>动态 PMSM 仿真被阻止：</strong>{simulation.error}</div>}

      {/* Controls & Scenario Presets */}
      <div className="dyno-card rounded-md border p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold dyno-text-primary flex items-center gap-2">
            <Activity className="h-4 w-4 dyno-accent-text" />
            独立动态 PMSM dq 瞬态仿真器 (MTPA / 弱磁 / 四象限限幅)
          </h3>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => applyPreset('startup_load_step')} className="dyno-btn-ghost rounded-sm border px-2.5 py-1 text-xs cursor-pointer">
              启动 + 阶跃负载
            </button>
            <button type="button" onClick={() => applyPreset('four_quadrant_regen')} className="dyno-btn-ghost rounded-sm border px-2.5 py-1 text-xs cursor-pointer">
              四象限反转制动
            </button>
            <button type="button" onClick={() => applyPreset('ipm_mtpa_fw')} className="dyno-btn-ghost rounded-sm border px-2.5 py-1 text-xs cursor-pointer">
              IPM MTPA + 高速弱磁
            </button>
            <button type="button" onClick={handleClearDynamic} className="dyno-btn-ghost inline-flex items-center gap-1 rounded-sm border px-2.5 py-1 text-xs cursor-pointer">
              <Trash2 className="h-3.5 w-3.5" />
              清空
            </button>
          </div>
        </div>

        {/* Collapsible optional flux map & thermal coefficients */}
        <details className="dyno-well rounded-md p-3 text-xs">
          <summary className="cursor-pointer select-none flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold dyno-text-secondary">
              高级选项：非线性磁链 Map 与温漂参数（{fluxMap ? `已导入 ${fluxMapFileName}` : '默认线性恒温模型'}）
            </span>
            <span className="font-mono text-[10px] dyno-text-muted">展开配置</span>
          </summary>
          <div className="mt-2.5 pt-2.5 border-t dyno-border space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="dyno-text-muted">导入 ψd(Id,Iq)、ψq(Id,Iq) 网格；超出电流范围或温度不匹配时拒绝外推。</div>
              <div className="flex flex-wrap gap-2">
                <label className="dyno-btn-ghost inline-flex cursor-pointer items-center gap-1 rounded-sm border px-2.5 py-1">
                  <FileJson className="h-3.5 w-3.5" /> 导入 JSON
                  <input type="file" accept=".json,application/json" className="hidden" onChange={(e) => { void handleFluxMapFile(e.target.files?.[0]); e.currentTarget.value = ''; }} />
                </label>
                <button type="button" onClick={downloadFluxMapTemplate} className="dyno-btn-ghost rounded-sm border px-2.5 py-1 cursor-pointer">下载模板</button>
                {fluxMap && <button type="button" onClick={() => { setFluxMap(undefined); setFluxMapFileName(''); }} className="dyno-btn-ghost inline-flex items-center gap-1 rounded-sm border px-2.5 py-1 cursor-pointer"><Trash2 className="h-3.5 w-3.5" />移除 Map</button>}
              </div>
            </div>
            {fluxMap && (
              <div className="font-mono dyno-text-secondary">{fluxMapFileName} · {fluxMap.idAxisA.length}×{fluxMap.iqAxisA.length} 网格 · Id [{fluxMap.idAxisA[0]}, {fluxMap.idAxisA[fluxMap.idAxisA.length - 1]}] A · Iq [{fluxMap.iqAxisA[0]}, {fluxMap.iqAxisA[fluxMap.iqAxisA.length - 1]}] A · 参考温度 {fluxMap.referenceTemperatureC ?? '未指定'}°C</div>
            )}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <label className="block">
                <span className="mb-1 block text-[11px] dyno-text-muted">绕组温度 (°C)</span>
                <ScopeBoundNumberField
                  fieldId="tab4.windingTempC"
                  label="绕组温度"
                  kind="temperature"
                  targetUnit="°C"
                  value={windingTempC}
                  step={5}
                  precision={1}
                  placeholder="选填 (25)"
                  onChange={setWindingTempC}
                  className="dyno-input w-full rounded-sm border px-2 py-1 font-mono text-xs"
                />
              </label>
              <label className="block"><span className="mb-1 block text-[11px] dyno-text-muted">Rs 温度系数 (ppm/°C)</span><SmoothNumberInput value={rsTempCoeffPpmPerC} min={0} step={100} precision={0} placeholder="选填 (0)" onChange={setRsTempCoeffPpmPerC} className="dyno-input w-full rounded-sm border px-2 py-1 font-mono text-xs" /></label>
              <label className="block">
                <span className="mb-1 block text-[11px] dyno-text-muted">磁体温度 (°C)</span>
                <ScopeBoundNumberField
                  fieldId="tab4.magnetTempC"
                  label="磁体温度"
                  kind="temperature"
                  targetUnit="°C"
                  value={magnetTempC}
                  step={5}
                  precision={1}
                  placeholder="选填 (25)"
                  onChange={setMagnetTempC}
                  className="dyno-input w-full rounded-sm border px-2 py-1 font-mono text-xs"
                />
              </label>
              <label className="block"><span className="mb-1 block text-[11px] dyno-text-muted">ψf 温度系数 (ppm/°C)</span><SmoothNumberInput value={psiTempCoeffPpmPerC} step={100} precision={0} placeholder="选填 (0)" onChange={setPsiTempCoeffPpmPerC} disabled={!!fluxMap} className="dyno-input w-full rounded-sm border px-2 py-1 font-mono text-xs disabled:opacity-40" /></label>
            </div>
            {fluxMap && Number.isFinite(magnetTempC) && Math.abs(magnetTempC - (fluxMap.referenceTemperatureC ?? magnetTempC)) > 1e-6 && <div className="dyno-alert-warn rounded-sm border px-2.5 py-1 text-[11px]">磁体温度与 Map 参考温度不一致；当前单温度 Map 不支持温度外推，运行会被拒绝。</div>}
          </div>
        </details>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-8 text-xs">
          <label className="block">
            <span className="mb-1 block text-[11px] dyno-text-muted">d轴电感 Ld (mH)</span>
            <SmoothNumberInput value={ldMh} min={0.005} step={0.02} precision={3} placeholder="--" onChange={setLdMh} className="dyno-input w-full rounded-sm border px-2 py-1 font-mono text-xs" />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] dyno-text-muted">q轴电感 Lq (mH)</span>
            <SmoothNumberInput value={lqMh} min={0.005} step={0.02} precision={3} placeholder="--" onChange={setLqMh} className="dyno-input w-full rounded-sm border px-2 py-1 font-mono text-xs" />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] dyno-text-muted">转动惯量 J (kg·m²)</span>
            <SmoothNumberInput value={jKgM2} min={1e-6} step={1e-5} precision={6} placeholder="--" onChange={setJKgM2} className="dyno-input w-full rounded-sm border px-2 py-1 font-mono text-xs" />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] dyno-text-muted">阻尼 B (N·m·s/rad)</span>
            <SmoothNumberInput value={bVisc} min={0} step={1e-5} precision={6} placeholder="选填 (0)" onChange={setBVisc} className="dyno-input w-full rounded-sm border px-2 py-1 font-mono text-xs" />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] dyno-text-muted">母线 Vbus (V)</span>
            <ScopeBoundNumberField
              fieldId="tab4.vBusV"
              label="母线 Vbus"
              kind="voltage"
              targetUnit="V"
              value={vBusV}
              min={2}
              step={1}
              precision={1}
              placeholder="--"
              onChange={setVBusV}
              className="dyno-input w-full rounded-sm border px-2 py-1 font-mono text-xs"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] dyno-text-muted">电流上限 Imax (A)</span>
            <ScopeBoundNumberField
              fieldId="tab4.iMaxA"
              label="电流上限 Imax"
              kind="current"
              targetUnit="A"
              value={iMaxA}
              min={0.5}
              step={1}
              precision={1}
              placeholder="--"
              onChange={setIMaxA}
              className="dyno-input w-full rounded-sm border px-2 py-1 font-mono text-xs"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] dyno-text-muted">控制律</span>
            <select
              value={controlMode}
              onChange={(e) => setControlMode(e.target.value as DynamicControlMode)}
              className="dyno-input w-full rounded-sm border px-2 py-1 text-xs"
            >
              <option value="mtpa_current_loop">MTPA + 弱磁闭环</option>
              <option value="id_zero">Id = 0 闭环</option>
              <option value="open_loop_vdq">开环 Vd/Vq</option>
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] dyno-text-muted">总时长 (s)</span>
            <SmoothNumberInput value={durationSec} min={0.02} max={5} step={0.05} precision={2} placeholder="--" onChange={setDurationSec} className="dyno-input w-full rounded-sm border px-2 py-1 font-mono text-xs" />
          </label>
        </div>

        {/* Scenario Table */}
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold dyno-text-secondary">分段工况表 ({scenario.length} 段)</span>
            <button
              type="button"
              onClick={handleAddScenarioStep}
              className="dyno-btn-ghost inline-flex items-center gap-1 rounded-sm border px-2 py-0.5 text-[11px] cursor-pointer"
            >
              <Plus className="h-3 w-3" />
              添加分段
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left font-mono text-[11px]">
              <thead>
                <tr className="border-b dyno-border dyno-text-muted">
                  <th className="py-1.5 pr-2">分段</th>
                  <th className="py-1.5 pr-2">t_start (s)</th>
                  <th className="py-1.5 pr-2">t_end (s)</th>
                  <th className="py-1.5 pr-2">负载 T_load (N·m)</th>
                  <th className="py-1.5 pr-2">目标转速 speed_ref (RPM)</th>
                  <th className="py-1.5 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y dyno-divide">
                {scenario.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-4 text-center font-sans text-xs dyno-text-muted">
                      暂无工况分段。请点击右上角「+ 添加分段」手动编辑，或点击上方三个场景预设载入示例。
                    </td>
                  </tr>
                ) : (
                  scenario.map((step, idx) => (
                    <tr key={idx}>
                      <td className="py-1.5 pr-2 dyno-text-muted">#{idx + 1}</td>
                      <td className="py-1.5 pr-2">
                        <SmoothNumberInput
                          value={step.tStartSec}
                          min={0}
                          step={0.05}
                          precision={3}
                          placeholder="--"
                          onChange={(val) =>
                            setScenario((prev) => prev.map((s, i) => (i === idx ? { ...s, tStartSec: val } : s)))
                          }
                          className="dyno-input w-20 rounded-sm border px-2 py-0.5 text-xs tabular-nums"
                        />
                      </td>
                      <td className="py-1.5 pr-2">
                        <SmoothNumberInput
                          value={step.tEndSec}
                          min={0}
                          step={0.05}
                          precision={3}
                          placeholder="--"
                          onChange={(val) =>
                            setScenario((prev) => prev.map((s, i) => (i === idx ? { ...s, tEndSec: val } : s)))
                          }
                          className="dyno-input w-20 rounded-sm border px-2 py-0.5 text-xs tabular-nums"
                        />
                      </td>
                      <td className="py-1.5 pr-2">
                        <SmoothNumberInput
                          value={step.tLoadNm}
                          step={0.02}
                          precision={3}
                          placeholder="--"
                          onChange={(val) =>
                            setScenario((prev) => prev.map((s, i) => (i === idx ? { ...s, tLoadNm: val } : s)))
                          }
                          className="dyno-input w-24 rounded-sm border px-2 py-0.5 text-xs tabular-nums"
                        />
                      </td>
                      <td className="py-1.5 pr-2">
                        <SmoothNumberInput
                          value={step.speedRefRpm ?? Number.NaN}
                          step={100}
                          precision={0}
                          placeholder="--"
                          onChange={(val) =>
                            setScenario((prev) => prev.map((s, i) => (i === idx ? { ...s, speedRefRpm: val } : s)))
                          }
                          className="dyno-input w-28 rounded-sm border px-2 py-0.5 text-xs tabular-nums"
                        />
                      </td>
                      <td className="py-1.5 text-right">
                        <button
                          type="button"
                          onClick={() => setScenario((prev) => prev.filter((_, i) => i !== idx))}
                          className="dyno-btn-ghost inline-flex items-center rounded-sm border px-1.5 py-0.5 text-[11px] cursor-pointer"
                          title="删除该分段"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t dyno-border pt-3">
          <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-[11px] tabular-nums dyno-text-secondary">
            <span>转速范围: <strong className="dyno-text-primary">{simResult ? `${simResult.minSpeedRpm.toFixed(0)}~${simResult.peakSpeedRpm.toFixed(0)} RPM` : '--'}</strong></span>
            <span>峰值相电流: <strong className="dyno-text-primary">{simResult ? `${simResult.peakAbsCurrentA.toFixed(2)} A` : '--'}</strong></span>
            <span>峰值扭矩: <strong className="dyno-text-primary">{simResult ? `${simResult.peakAbsTorqueNm.toFixed(4)} N·m` : '--'}</strong></span>
            <span>电压圆限幅: <strong className="dyno-text-primary">{simResult ? `${simResult.voltageLimitHits} 点` : '--'}</strong></span>
            <span>磁链模型: <strong className="dyno-text-primary">{simResult?.fluxMapProvenance ?? '--'}</strong></span>
            <span>最大电气功率残差: <strong className="dyno-text-primary">{simResult ? Math.max(...Array.from(simResult.pElectricalBalanceResidualW, v => Math.abs(v))).toExponential(2) : '--'} W</strong></span>
            <span>最大机械功率残差: <strong className="dyno-text-primary">{simResult ? Math.max(...Array.from(simResult.pMechanicalBalanceResidualW, v => Math.abs(v))).toExponential(2) : '--'} W</strong></span>
            <span>稳态核验 ΔTe: <strong className="dyno-text-primary">{simResult ? `${simResult.steadyCheck.torqueDiffNm.toExponential(2)} N·m` : '--'}</strong></span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {simStale && (
              <span className="rounded-xs border px-2 py-1 font-mono text-[11px] dyno-alert-warn">
                ● 参数已变更，点击更新
              </span>
            )}
            <button
              type="button"
              disabled={!canRunSim}
              onClick={handleRunSimulation}
              className="dyno-btn-primary inline-flex items-center gap-1.5 rounded-sm px-3.5 py-1.5 text-xs font-semibold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Play className="h-3.5 w-3.5" />
              {simResult ? '重新瞬态仿真' : '开始瞬态仿真'}
            </button>
            <button
              type="button"
              disabled={!simResult}
              onClick={() => {
                if (!simResult) return;
                const tab = buildDynamicPmsmScopeTab(simResult);
                if (tab) {
                  onSendTabToScope(tab);
                  onNotify('已推送动态 dq 合成波形到主示波器（标记 synthetic_assumed_uncalibrated）');
                }
              }}
              className="dyno-btn-ghost inline-flex items-center gap-1.5 rounded-sm border px-3 py-1.5 text-xs font-medium cursor-pointer disabled:opacity-40"
            >
              <Activity className="h-3.5 w-3.5" />
              推送到示波器
            </button>
            <button
              type="button"
              onClick={handleDownloadCsv}
              disabled={!simResult}
              className="dyno-btn-ghost inline-flex items-center gap-1.5 rounded-sm border px-3 py-1.5 text-xs cursor-pointer disabled:opacity-40"
            >
              <Download className="h-3.5 w-3.5" />
              导出 CSV
            </button>
          </div>
        </div>
      </div>

      {/* Synchronized 3-Subplot Transient Response */}
      {simulation.isIdle && (
        <div className="dyno-card rounded-md border px-4 py-6 text-center text-xs dyno-text-muted">
          请填写左侧电机核心铭牌（p / Ke&apos; / R_LL）与上方电感、惯量、母线、限流、时长及分段工况（或载入上方场景预设），随后点击「开始瞬态仿真」运行 RK4 求解。
        </div>
      )}
      {simResult && subplotData && (
        <div className="dyno-card rounded-md border p-4 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold dyno-text-primary">瞬态响应波形（共时间轴三子图 · 独立物理纵轴）</span>
            <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] tabular-nums">
              {activeIdx !== null ? (
                <>
                  <span className="dyno-text-primary font-semibold">t = {simResult.time[activeIdx].toFixed(4)} s</span>
                  <span style={{ color: chartPalette.violet }}>n = {simResult.nRpm[activeIdx].toFixed(1)} RPM</span>
                  <span style={{ color: chartPalette.primary }}>Id = {simResult.idA[activeIdx].toFixed(3)} A</span>
                  <span style={{ color: chartPalette.danger }}>Iq = {simResult.iqA[activeIdx].toFixed(3)} A</span>
                  <span style={{ color: chartPalette.orange }}>Te = {simResult.teNm[activeIdx].toFixed(4)} N·m</span>
                  <span style={{ color: chartPalette.neutral }}>T_load = {simResult.tLoadNm[activeIdx].toFixed(4)} N·m</span>
                </>
              ) : (
                <span className="dyno-text-muted">悬停任意子图查看同步时间游标读数</span>
              )}
            </div>
          </div>

          <div ref={plotContainerRef} className="space-y-1.5">
            {/* Subplot 1: Speed n (RPM) */}
            <div className="dyno-well rounded-sm px-2 py-1.5">
              <div className="mb-0.5 flex items-center justify-between px-1 text-[11px]">
                <span className="font-semibold dyno-text-secondary">转速 n (RPM)</span>
                <span className="font-mono text-[10px]" style={{ color: chartPalette.violet }}>— n (RPM)</span>
              </div>
              <svg
                width="100%"
                height={subH}
                viewBox={`0 0 ${plotW} ${subH}`}
                className="block w-full select-none cursor-crosshair"
                onMouseMove={handlePlotMouseMove}
                onMouseLeave={() => setHoverIndex(null)}
              >
                {subplotData.xTicks.map((xt) => (
                  <line
                    key={xt.frac}
                    x1={xt.x}
                    x2={xt.x}
                    y1={12}
                    y2={subH - 10}
                    stroke={chartPalette.borderSubtle}
                    strokeWidth={0.75}
                  />
                ))}
                {[0, 0.5, 1].map((frac) => {
                  const val = subplotData.speed.min + frac * (subplotData.speed.max - subplotData.speed.min);
                  const y = mapY(val, subplotData.speed.min, subplotData.speed.max, subH, 12, 10);
                  return (
                    <g key={frac}>
                      <line x1={padL} x2={plotW - padR} y1={y} y2={y} stroke={chartPalette.borderSubtle} strokeWidth={0.75} />
                      <text x={padL - 7} y={y + 3} textAnchor="end" fontSize={10} fill={chartPalette.textMuted}>
                        {formatTick(val, 0)}
                      </text>
                    </g>
                  );
                })}
                {subplotData.speed.min < 0 && subplotData.speed.max > 0 && (
                  <line
                    x1={padL}
                    x2={plotW - padR}
                    y1={mapY(0, subplotData.speed.min, subplotData.speed.max, subH, 12, 10)}
                    y2={mapY(0, subplotData.speed.min, subplotData.speed.max, subH, 12, 10)}
                    stroke={chartPalette.textMuted}
                    strokeOpacity={0.45}
                    strokeWidth={0.75}
                  />
                )}
                <path d={subplotData.speed.path} fill="none" stroke={chartPalette.violet} strokeWidth={1.5} />
                {hoverX !== null && activeIdx !== null && (
                  <>
                    <line x1={hoverX} x2={hoverX} y1={12} y2={subH - 10} stroke={chartPalette.crosshair} strokeWidth={1} strokeDasharray="3 2" />
                    <circle
                      cx={hoverX}
                      cy={mapY(simResult.nRpm[activeIdx], subplotData.speed.min, subplotData.speed.max, subH, 12, 10)}
                      r={2.5}
                      fill={chartPalette.violet}
                    />
                  </>
                )}
              </svg>
            </div>

            {/* Subplot 2: dq Currents Id / Iq (A) */}
            <div className="dyno-well rounded-sm px-2 py-1.5">
              <div className="mb-0.5 flex items-center justify-between px-1 text-[11px]">
                <span className="font-semibold dyno-text-secondary">dq 轴电流 Id / Iq (A)</span>
                <div className="flex items-center gap-3 font-mono text-[10px]">
                  <span style={{ color: chartPalette.primary }}>— Id (A)</span>
                  <span style={{ color: chartPalette.danger }}>— Iq (A)</span>
                </div>
              </div>
              <svg
                width="100%"
                height={subH}
                viewBox={`0 0 ${plotW} ${subH}`}
                className="block w-full select-none cursor-crosshair"
                onMouseMove={handlePlotMouseMove}
                onMouseLeave={() => setHoverIndex(null)}
              >
                {subplotData.xTicks.map((xt) => (
                  <line
                    key={xt.frac}
                    x1={xt.x}
                    x2={xt.x}
                    y1={12}
                    y2={subH - 10}
                    stroke={chartPalette.borderSubtle}
                    strokeWidth={0.75}
                  />
                ))}
                {[0, 0.5, 1].map((frac) => {
                  const val = subplotData.current.min + frac * (subplotData.current.max - subplotData.current.min);
                  const y = mapY(val, subplotData.current.min, subplotData.current.max, subH, 12, 10);
                  return (
                    <g key={frac}>
                      <line x1={padL} x2={plotW - padR} y1={y} y2={y} stroke={chartPalette.borderSubtle} strokeWidth={0.75} />
                      <text x={padL - 7} y={y + 3} textAnchor="end" fontSize={10} fill={chartPalette.textMuted}>
                        {formatTick(val, 1)}
                      </text>
                    </g>
                  );
                })}
                {subplotData.current.min < 0 && subplotData.current.max > 0 && (
                  <line
                    x1={padL}
                    x2={plotW - padR}
                    y1={mapY(0, subplotData.current.min, subplotData.current.max, subH, 12, 10)}
                    y2={mapY(0, subplotData.current.min, subplotData.current.max, subH, 12, 10)}
                    stroke={chartPalette.textMuted}
                    strokeOpacity={0.45}
                    strokeWidth={0.75}
                  />
                )}
                <path d={subplotData.current.pathId} fill="none" stroke={chartPalette.primary} strokeWidth={1.5} />
                <path d={subplotData.current.pathIq} fill="none" stroke={chartPalette.danger} strokeWidth={1.5} />
                {hoverX !== null && activeIdx !== null && (
                  <>
                    <line x1={hoverX} x2={hoverX} y1={12} y2={subH - 10} stroke={chartPalette.crosshair} strokeWidth={1} strokeDasharray="3 2" />
                    <circle
                      cx={hoverX}
                      cy={mapY(simResult.idA[activeIdx], subplotData.current.min, subplotData.current.max, subH, 12, 10)}
                      r={2.5}
                      fill={chartPalette.primary}
                    />
                    <circle
                      cx={hoverX}
                      cy={mapY(simResult.iqA[activeIdx], subplotData.current.min, subplotData.current.max, subH, 12, 10)}
                      r={2.5}
                      fill={chartPalette.danger}
                    />
                  </>
                )}
              </svg>
            </div>

            {/* Subplot 3: Electromagnetic & Load Torque Te / T_load (N·m) */}
            <div className="dyno-well rounded-sm px-2 py-1.5">
              <div className="mb-0.5 flex items-center justify-between px-1 text-[11px]">
                <span className="font-semibold dyno-text-secondary">电磁与负载扭矩 Te / T_load (N·m)</span>
                <div className="flex items-center gap-3 font-mono text-[10px]">
                  <span style={{ color: chartPalette.orange }}>— Te (N·m)</span>
                  <span style={{ color: chartPalette.neutral }}>- - T_load (N·m)</span>
                </div>
              </div>
              <svg
                width="100%"
                height={subHBottom}
                viewBox={`0 0 ${plotW} ${subHBottom}`}
                className="block w-full select-none cursor-crosshair"
                onMouseMove={handlePlotMouseMove}
                onMouseLeave={() => setHoverIndex(null)}
              >
                {subplotData.xTicks.map((xt) => (
                  <g key={xt.frac}>
                    <line
                      x1={xt.x}
                      x2={xt.x}
                      y1={12}
                      y2={subHBottom - 26}
                      stroke={chartPalette.borderSubtle}
                      strokeWidth={0.75}
                    />
                    <text
                      x={xt.x}
                      y={subHBottom - 10}
                      textAnchor={xt.frac === 0 ? 'start' : xt.frac === 1 ? 'end' : 'middle'}
                      fontSize={10}
                      fill={chartPalette.textMuted}
                    >
                      {xt.tSec.toFixed(3)} s
                    </text>
                  </g>
                ))}
                {[0, 0.5, 1].map((frac) => {
                  const val = subplotData.torque.min + frac * (subplotData.torque.max - subplotData.torque.min);
                  const y = mapY(val, subplotData.torque.min, subplotData.torque.max, subHBottom, 12, 26);
                  return (
                    <g key={frac}>
                      <line x1={padL} x2={plotW - padR} y1={y} y2={y} stroke={chartPalette.borderSubtle} strokeWidth={0.75} />
                      <text x={padL - 7} y={y + 3} textAnchor="end" fontSize={10} fill={chartPalette.textMuted}>
                        {formatTick(val, 3)}
                      </text>
                    </g>
                  );
                })}
                {subplotData.torque.min < 0 && subplotData.torque.max > 0 && (
                  <line
                    x1={padL}
                    x2={plotW - padR}
                    y1={mapY(0, subplotData.torque.min, subplotData.torque.max, subHBottom, 12, 26)}
                    y2={mapY(0, subplotData.torque.min, subplotData.torque.max, subHBottom, 12, 26)}
                    stroke={chartPalette.textMuted}
                    strokeOpacity={0.45}
                    strokeWidth={0.75}
                  />
                )}
                <path d={subplotData.torque.pathTe} fill="none" stroke={chartPalette.orange} strokeWidth={1.5} />
                <path d={subplotData.torque.pathTload} fill="none" stroke={chartPalette.neutral} strokeWidth={1.25} strokeDasharray="4 3" />
                {hoverX !== null && activeIdx !== null && (
                  <>
                    <line x1={hoverX} x2={hoverX} y1={12} y2={subHBottom - 26} stroke={chartPalette.crosshair} strokeWidth={1} strokeDasharray="3 2" />
                    <circle
                      cx={hoverX}
                      cy={mapY(simResult.teNm[activeIdx], subplotData.torque.min, subplotData.torque.max, subHBottom, 12, 26)}
                      r={2.5}
                      fill={chartPalette.orange}
                    />
                    <circle
                      cx={hoverX}
                      cy={mapY(simResult.tLoadNm[activeIdx], subplotData.torque.min, subplotData.torque.max, subHBottom, 12, 26)}
                      r={2.5}
                      fill={chartPalette.neutral}
                    />
                  </>
                )}
              </svg>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
