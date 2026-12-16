import { usesRl } from '../../modules/mosSelector/physics/steadyRl';
import { formatSignedRating, isPmosDevice, resolveEffectiveVgsBounds } from '../../modules/mosSelector/polarity';
import { useMemo, useState } from 'react';
import { ArrowUpDown, ExternalLink } from 'lucide-react';
import type { DualTempSweepResult, MosfetDevice, OperatingConfig, SweepSeries } from '../../modules/mosSelector/types';
import { evaluateDevice, findCrossoverCurrent, runSweepForDevices } from '../../modules/mosSelector/wccaEngine';
import { fmtNum, VerdictText } from './StatusText';
import { MultiMosCurvePanel } from './MultiMosCurvePanel';

interface CompareTabProps {
  devices: MosfetDevice[];
  activeIdx: number;
  draftCompareIndices: number[];
  committedCompareIndices: number[];
  committedCfg: OperatingConfig;
  draftSweepRange: { start: number; end: number; step: number };
  dualSweep: DualTempSweepResult;
  customSweep: { currents: number[]; series: SweepSeries[] };
  isDirty: boolean;
  onToggleCompare: (idx: number) => void;
  onChangeDraftSweepRange: (range: { start: number; end: number; step: number }) => void;
  onRunCompute: () => void;
  onInspectDevice: (idx: number) => void;
  onExportMultiPiExcel: () => void;
  onSwitchToStatic?: () => void;
}

type SortKey = 'pwmMax' | 'bypassMax' | 'rdsMax' | 'fomQg' | 'verdict';

const TOPOLOGY_LABELS: Record<OperatingConfig['topology'], string> = {
  THREE_PHASE_SVPWM: '三相逆变 SVPWM',
  HALF_BRIDGE_SYNC: '半桥/H桥同步整流',
  SINGLE_SWITCH: '单管硬开关 PWM',
  STATIC_SWITCH: '常通/防反接开关',
};

const LOSS_SEGMENTS = [
  { key: 'pCond', label: '导通 P_cond', color: '#2563eb' },
  { key: 'pSw', label: '开关 P_sw', color: '#ea580c' },
  { key: 'pDead', label: '死区 P_dead', color: '#9333ea' },
  { key: 'pRr', label: '反向恢复 P_rr', color: '#dc2626' },
  { key: 'pOss', label: '电容 P_oss', color: '#0891b2' },
  { key: 'pGateMos', label: '管内栅极 P_gate', color: '#64748b' },
] as const;

export function CompareTab({
  devices,
  activeIdx,
  draftCompareIndices,
  committedCompareIndices,
  committedCfg,
  draftSweepRange,
  dualSweep,
  customSweep,
  isDirty,
  onToggleCompare,
  onChangeDraftSweepRange,
  onRunCompute,
  onInspectDevice,
  onExportMultiPiExcel,
  onSwitchToStatic,
}: CompareTabProps) {
  const [sortBy, setSortBy] = useState<SortKey>('pwmMax');
  const [channelFilter, setChannelFilter] = useState<'ALL' | 'N' | 'P'>('ALL');
  const cfg = committedCfg;
  const effVgs = resolveEffectiveVgsBounds(cfg);
  const isStatic = cfg.topology === 'STATIC_SWITCH';

  const evaluated = useMemo(() => {
    const selected = committedCompareIndices
      .filter((i) => i >= 0 && i < devices.length)
      .map((idx) => ({
        idx,
        mos: devices[idx],
        res: evaluateDevice(devices[idx], cfg),
      }));

    const verdictRank = { PASS: 0, WARN: 1, FAIL: 2, 'N/A': 3 } as const;

    const finiteOrInf = (v: number | undefined | null) =>
      typeof v === 'number' && Number.isFinite(v) ? v : Infinity;

    return [...selected].sort((a, b) => {
      if (a.res.error && !b.res.error) return 1;
      if (!a.res.error && b.res.error) return -1;
      if (sortBy === 'pwmMax') {
        return finiteOrInf(a.res.max?.pPwmTotal) - finiteOrInf(b.res.max?.pPwmTotal);
      }
      if (sortBy === 'bypassMax') {
        return finiteOrInf(a.res.max?.pBypass) - finiteOrInf(b.res.max?.pBypass);
      }
      if (sortBy === 'rdsMax') {
        return finiteOrInf(a.res.max?.rdsOhm) - finiteOrInf(b.res.max?.rdsOhm);
      }
      if (sortBy === 'fomQg') {
        return finiteOrInf(a.res.fomQg) - finiteOrInf(b.res.fomQg);
      }
      const dv = verdictRank[a.res.overallVerdict] - verdictRank[b.res.overallVerdict];
      if (dv !== 0) return dv;
      return finiteOrInf(a.res.max?.pPwmTotal) - finiteOrInf(b.res.max?.pPwmTotal);
    });
  }, [devices, committedCompareIndices, cfg, sortBy]);

  const validItems = evaluated.filter((e) => !e.res.error && e.res.max);
  const pmosBlockedCount = validItems.filter((e) => e.res.pmosStaticOnlyBlocked).length;
  const rankablePwmItems = validItems.filter(
    (e) =>
      !e.res.pmosStaticOnlyBlocked &&
      Number.isFinite(e.res.max?.pPwmTotal) &&
      e.res.overallVerdict !== 'FAIL',
  );
  const rankableBypassItems = validItems.filter(
    (e) =>
      Number.isFinite(e.res.max?.pBypass) &&
      e.res.derating?.vgsStatus !== 'FAIL' &&
      e.res.derating?.vdsStatus !== 'FAIL' &&
      e.res.derating?.vgsOverdriveStatus !== 'FAIL',
  );

  const bestPwm = useMemo(() => {
    const passingComplete = rankablePwmItems.filter((e) => !e.res.hasIncompleteLossData);
    const pool = passingComplete.length > 0 ? passingComplete : rankablePwmItems;
    return pool.reduce<(typeof validItems)[0] | null>(
      (best, cur) =>
        !best || (cur.res.max?.pPwmTotal ?? Infinity) < (best.res.max?.pPwmTotal ?? Infinity)
          ? cur
          : best,
      null,
    );
  }, [rankablePwmItems]);

  const bestBypass = useMemo(() => {
    const passing = rankableBypassItems.filter((e) => e.res.derating?.overallStatus !== 'FAIL');
    const pool = passing.length > 0 ? passing : rankableBypassItems;
    return pool.reduce<(typeof validItems)[0] | null>(
      (best, cur) =>
        !best || (cur.res.max?.pBypass ?? Infinity) < (best.res.max?.pBypass ?? Infinity)
          ? cur
          : best,
      null,
    );
  }, [rankableBypassItems]);

  // 自动寻找最优 PWM 管与最优直通管之间的交叉电流点（用于辅助判断选型边界）
  const crossoverInfo = useMemo(() => {
    if (!bestPwm || !bestBypass || bestPwm.idx === bestBypass.idx || cfg.topology === 'STATIC_SWITCH') {
      return null;
    }
    const maxI = Math.max(120, (usesRl(cfg) ? bestPwm.res.max!.iloadInput : cfg.iload.max) * 2.5);
    const { series } = runSweepForDevices(
      devices,
      [bestPwm.idx, bestBypass.idx],
      cfg,
      2,
      maxI,
      2,
    );
    const cross = findCrossoverCurrent(series[0], series[1]);
    return {
      partA: bestPwm.mos.meta.part_number,
      partB: bestBypass.mos.meta.part_number,
      currentA: cross,
    };
  }, [bestPwm, bestBypass, devices, cfg]);

  const maxBarPower = useMemo(() => {
    let m = 0.5;
    for (const item of validItems) {
      const p = item.res.max?.pPwmTotal ?? NaN;
      if (Number.isFinite(p) && p > m) m = p;
    }
    return m;
  }, [validItems]);

  const minPwmVal = Math.min(
    ...rankablePwmItems.map((i) => i.res.max?.pPwmTotal ?? Infinity),
  );
  const minBypassVal = Math.min(
    ...rankableBypassItems.map((i) => i.res.max?.pBypass ?? Infinity),
  );
  const minFomVal = Math.min(
    ...validItems.map((i) => (i.res.fomQg !== null && Number.isFinite(i.res.fomQg) ? i.res.fomQg : Infinity)),
  );

  return (
    <div className="space-y-4 min-w-0">
      {/* 顶部工况摘要与候选器件勾选条 */}
      <section className="bg-elevated border border-line rounded-lg p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2.5">
          <div>
            <h1 className="text-base font-semibold text-fg">
              多管稳态 WCCA 选型与电流-功耗对比
            </h1>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-fg-muted mt-0.5 font-mono tabular-nums">
              <span className="font-sans text-fg-secondary font-medium">{TOPOLOGY_LABELS[cfg.topology]}</span>
              <span aria-hidden="true">·</span>
              <span>稳态 Vbus {cfg.vbus.min}/{cfg.vbus.typ}/{cfg.vbus.max}V</span>
              <span aria-hidden="true">·</span>
              <span>
                {usesRl(cfg)
                  ? `RL · ${cfg.loadRMilliohm} mΩ / ${cfg.loadLUh} µH`
                  : `I=${cfg.iload.min}/${cfg.iload.typ}/${cfg.iload.max}A`}
                {cfg.parallelCount > 1 ? ` (${cfg.parallelCount}颗并联)` : ''}
              </span>
              <span aria-hidden="true">·</span>
              <span>fsw={isStatic ? 0 : cfg.fswKhz}kHz</span>
              <span aria-hidden="true">·</span>
              <span>
                {cfg.vgsDriveMode === 'VBUS_CLAMP'
                  ? `Vbus钳位→|Vgs|=${effVgs.min.toFixed(1)}/${effVgs.typ.toFixed(1)}/${effVgs.max.toFixed(1)}V`
                  : `|Vgs|=${effVgs.min}/${effVgs.typ}/${effVgs.max}V`}
              </span>
              <span aria-hidden="true">·</span>
              <span>Tj={cfg.tj.min}/{cfg.tj.typ}/{cfg.tj.max}°C</span>
            </div>
          </div>

          <div className="flex items-center gap-1.5 text-xs">
            <ArrowUpDown className="w-3.5 h-3.5 text-fg-muted" aria-hidden="true" />
            <label htmlFor="compare_sort" className="text-fg-muted whitespace-nowrap">
              排序：
            </label>
            <select
              id="compare_sort"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SortKey)}
              className="rounded-md border border-line-strong bg-elevated px-2 py-1 text-xs text-fg focus:border-accent focus:outline-none"
            >
              <option value="pwmMax">PWM 稳态 Max 功耗由低到高</option>
              <option value="bypassMax">100% 直通 Max 功耗由低到高</option>
              <option value="rdsMax">高温 Rds(on) 由低到高</option>
              <option value="fomQg">品质因数 FOM(Rds×Qg)</option>
              <option value="verdict">综合 WCCA 校验结论优先</option>
            </select>
          </div>
        </div>

        {/* 候选器件选择器 + N/P 沟道筛选 */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-fg-secondary shrink-0">选择对比 MOSFET：</span>
            <div
              role="group"
              aria-label="按沟道筛选对比 MOSFET"
              className="inline-flex items-center p-0.5 bg-well rounded-md border border-line text-[11px]"
            >
              {(
                [
                  ['ALL', '全部'],
                  ['N', 'N-MOS'],
                  ['P', 'P-MOS'],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={channelFilter === k}
                  onClick={() => setChannelFilter(k)}
                  className={`px-2 py-0.5 rounded-sm font-medium cursor-pointer transition-colors ${
                    channelFilter === k
                      ? 'bg-elevated text-fg font-semibold border border-line-strong'
                      : 'text-fg-secondary hover:text-fg border border-transparent'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {devices.map((dev, idx) => {
              const isPmos = isPmosDevice(dev);
              if (channelFilter === 'N' && isPmos) return null;
              if (channelFilter === 'P' && !isPmos) return null;
              const checked = draftCompareIndices.includes(idx);
              return (
                <label
                  key={dev.meta.part_number + idx}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs cursor-pointer transition-colors ${
                    checked
                      ? 'border-accent bg-accent/12/60 text-fg font-medium'
                      : 'border-line bg-panel text-fg-secondary hover:border-line-strong'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => onToggleCompare(idx)}
                    className="rounded border-line-strong text-accent focus:ring-blue-600"
                  />
                  <span className="font-mono">{dev.meta.part_number}</span>
                  <span className="text-[11px] text-fg-muted font-mono">
                    {isPmos ? 'P-Ch' : 'N-Ch'} · {formatSignedRating(dev.meta.vds_max_V, isPmos, 'V')}
                  </span>
                </label>
              );
            })}
          </div>
        </div>
      </section>

      {pmosBlockedCount > 0 && (
        <div
          role="status"
          className="rounded-md border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-950/35 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900 dark:text-amber-200"
        >
          <span>
            ▲ 当前已选 <strong className="font-mono">{pmosBlockedCount}</strong> 颗 PMOS 器件：PMOS 仅支持 100% 常通/防反接直通评估，不做 PWM 开关损耗计算（直通损耗与耐压/栅压安全校验仍正常展示）。
          </span>
          {onSwitchToStatic && (
            <button
              type="button"
              onClick={onSwitchToStatic}
              className="px-3 py-1 rounded-md border border-amber-600/60 bg-elevated hover:bg-hover text-fg text-xs font-semibold cursor-pointer whitespace-nowrap"
            >
              切换至常通/防反接拓扑
            </button>
          )}
        </div>
      )}

      {/* 多管 25°C / 125°C / 设定 Tj 电流-稳态功耗折线图面板 */}
      <MultiMosCurvePanel
        committedCfg={committedCfg}
        draftSweepRange={draftSweepRange}
        dualSweep={dualSweep}
        customSweep={customSweep}
        isDirty={isDirty}
        onChangeDraftSweepRange={onChangeDraftSweepRange}
        onRunCompute={onRunCompute}
        onExportMultiPiExcel={onExportMultiPiExcel}
      />

      {/* 选型结论速览（3 列结构化指标条） */}
      {validItems.length > 0 && (
        <section className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div className="bg-elevated border border-line rounded-lg p-3.5">
            <div className="text-[11.5px] text-fg-muted">当前稳态工况 PWM 功耗最优</div>
            <div className="mt-1 flex items-baseline justify-between gap-2">
              <span className="font-mono text-sm font-semibold text-fg truncate">
                {bestPwm ? bestPwm.mos.meta.part_number : '无通过 WCCA 校验的可选器件'}
              </span>
              <span className="font-mono text-lg font-bold tabular-nums text-accent shrink-0">
                {bestPwm ? (
                  <>
                    {fmtNum(bestPwm.res.max?.pPwmTotal, 2)}{' '}
                    <span className="text-xs font-normal text-fg-muted">W</span>
                  </>
                ) : (
                  'N/A'
                )}
              </span>
            </div>
            <div className="mt-1 text-[11.5px] text-fg-muted font-mono tabular-nums">
              {bestPwm?.res.max && Number.isFinite(bestPwm.res.max.pPwmTotal)
                ? `Min ${fmtNum(bestPwm.res.min?.pPwmTotal, 2)} · Typ ${fmtNum(bestPwm.res.typ?.pPwmTotal, 2)}W · 导通 ${((bestPwm.res.max.parts.pCond / Math.max(1e-9, bestPwm.res.max.pPwmTotal)) * 100).toFixed(0)}%`
                : '所选器件存在直通、耐压、欠驱或脉宽 FAIL，已从最优推荐排除'}
            </div>
            {bestPwm?.res.hasIncompleteLossData && (
              <div className="mt-1 text-[11px] font-medium text-amber-800 dark:text-amber-300">
                ▲ 数据不完整：缺 {bestPwm.res.missingAppliedParams.join('/')}（未计入，可能低估）
              </div>
            )}
          </div>

          <div className="bg-elevated border border-line rounded-lg p-3.5">
            <div className="text-[11.5px] text-fg-muted">100% 直通 / 大电流导通最优</div>
            <div className="mt-1 flex items-baseline justify-between gap-2">
              <span className="font-mono text-sm font-semibold text-fg truncate">
                {bestBypass ? bestBypass.mos.meta.part_number : '无可排名器件'}
              </span>
              <span className="font-mono text-lg font-bold tabular-nums text-fg shrink-0">
                {bestBypass ? (
                  <>
                    {fmtNum(bestBypass.res.max?.pBypass, 2)}{' '}
                    <span className="text-xs font-normal text-fg-muted">W</span>
                  </>
                ) : (
                  'N/A'
                )}
              </span>
            </div>
            <div className="mt-1 text-[11.5px] text-fg-muted font-mono tabular-nums">
              {bestBypass?.res.max
                ? `Rds(on)@${cfg.tj.max}°C = ${fmtNum(bestBypass.res.max.rdsOhm * 1000, 2)} mΩ`
                : '—'}
            </div>
          </div>

          <div className="bg-elevated border border-line rounded-lg p-3.5">
            <div className="text-[11.5px] text-fg-muted">导通 vs 开关选型分界线</div>
            {crossoverInfo && crossoverInfo.currentA !== null ? (
              <>
                <div className="mt-1 font-mono text-lg font-bold tabular-nums text-fg">
                  ≈ {crossoverInfo.currentA.toFixed(1)} <span className="text-xs font-normal text-fg-muted">A</span>
                </div>
                <div className="mt-1 text-[11.5px] text-fg-secondary leading-snug">
                  低于此电流选 <span className="font-mono font-medium">{crossoverInfo.partA}</span>，高于此电流 <span className="font-mono font-medium">{crossoverInfo.partB}</span> 更省功耗
                </div>
              </>
            ) : (
              <>
                <div className="mt-1 font-mono text-sm font-semibold text-fg">
                  {bestPwm && bestBypass && bestPwm.idx === bestBypass.idx
                    ? `${bestPwm.mos.meta.part_number} 全面占优`
                    : '扫描区间内无交叉点'}
                </div>
                <div className="mt-1 text-[11.5px] text-fg-muted">
                  可在上方多管 P-I 曲线面板切换温度与模式查看完整负载段对比
                </div>
              </>
            )}
          </div>
        </section>
      )}

      {/* 核心多管对比数据表 */}
      <section className="bg-elevated border border-line rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-line flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-fg">
            关键参数、稳态损耗与 WCCA 安全校验对比（单管基准）
          </h2>
          <span className="text-xs text-fg-muted whitespace-nowrap">
            点击器件型号进入单管 WCCA 详评与公式校核
          </span>
        </div>

        {evaluated.length === 0 ? (
          <div className="p-8 text-center text-sm text-fg-muted">
            请至少在上方勾选 1 颗 MOSFET 后点击“开始计算”。
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="bg-panel border-b border-line text-fg-secondary">
                  <th className="py-2.5 px-3 text-left font-semibold whitespace-nowrap">型号 / 封装</th>
                  <th className="py-2.5 px-2 text-right font-semibold whitespace-nowrap">Vds / 稳态占比</th>
                  <th className="py-2.5 px-2 text-right font-semibold whitespace-nowrap">Rds@{cfg.tj.max}°C</th>
                  <th className="py-2.5 px-2 text-right font-semibold whitespace-nowrap">Qg / FOM</th>
                  <th className="py-2.5 px-2 text-right font-semibold whitespace-nowrap">PWM 三值</th>
                  <th className="py-2.5 px-2 text-right font-semibold whitespace-nowrap">直通 Max</th>
                  <th className="py-2.5 px-2 text-right font-semibold whitespace-nowrap">导通 / 开关</th>
                  <th className="py-2.5 px-2 text-center font-semibold whitespace-nowrap">桥臂直通 WCCA</th>
                  <th className="py-2.5 px-2.5 text-center font-semibold whitespace-nowrap">综合判定</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {evaluated.map(({ idx, mos, res }) => {
                  const isActive = idx === activeIdx;
                  if (res.error || !res.max || !res.typ || !res.st || !res.derating) {
                    return (
                      <tr key={mos.meta.part_number + idx} className="bg-rose-50 dark:bg-rose-950/35/40">
                        <td className="py-2.5 px-3 font-mono font-semibold text-fg">
                          <button
                            type="button"
                            onClick={() => onInspectDevice(idx)}
                            className="text-left hover:text-accent hover:underline cursor-pointer"
                          >
                            {mos.meta.part_number}
                          </button>
                        </td>
                        <td colSpan={8} className="py-2.5 px-3 text-rose-700 dark:text-rose-400">
                          {res.error}
                        </td>
                      </tr>
                    );
                  }

                  const pwmValid =
                    Number.isFinite(res.max.pPwmTotal) &&
                    res.overallVerdict !== 'FAIL';
                  const isBestPwm =
                    pwmValid &&
                    Number.isFinite(minPwmVal) &&
                    Math.abs(res.max.pPwmTotal - minPwmVal) < 1e-6 &&
                    rankablePwmItems.length > 1;
                  const isBestBypass =
                    Number.isFinite(res.max.pBypass) &&
                    Number.isFinite(minBypassVal) &&
                    Math.abs(res.max.pBypass - minBypassVal) < 1e-6 &&
                    rankableBypassItems.length > 1;
                  const isBestFom =
                    res.fomQg !== null &&
                    Number.isFinite(minFomVal) &&
                    Math.abs(res.fomQg - minFomVal) < 1e-6 &&
                    validItems.length > 1;

                  const subStatusTags: string[] = [];
                  if (res.pmosStaticOnlyBlocked) subStatusTags.push('仅支持直通');
                  if (res.derating.vdsStatus !== 'PASS') subStatusTags.push('耐压预警');
                  if (res.derating.vgsStatus !== 'PASS') subStatusTags.push(res.derating.vgsStatus === 'FAIL' ? '欠驱FAIL' : '欠驱预警');
                  if (res.derating.vgsOverdriveStatus !== 'PASS') {
                    subStatusTags.push(res.derating.vgsOverdriveStatus === 'FAIL' ? '栅压过驱FAIL' : '栅压预警');
                  }
                  if (res.derating.pwmTimingStatus === 'FAIL') subStatusTags.push('脉宽FAIL');
                  else if (res.derating.pwmTimingStatus === 'WARN') subStatusTags.push('脉宽预警');
                  if (res.hasIncompleteLossData) subStatusTags.push(`缺${res.missingAppliedParams.join('/')}`);

                  return (
                    <tr
                      key={mos.meta.part_number + idx}
                      className={`transition-colors hover:bg-hover/90 ${
                        isActive ? 'bg-accent/12/35' : res.hasIncompleteLossData ? 'bg-amber-50 dark:bg-amber-950/35/35' : ''
                      }`}
                    >
                      <td className="py-2.5 px-3 text-left max-w-[205px]">
                        <button
                          type="button"
                          onClick={() => onInspectDevice(idx)}
                          aria-label={`查看 ${mos.meta.part_number} 详细 WCCA 评估`}
                          className="group inline-flex items-center gap-1 font-mono font-semibold text-accent hover:text-accent cursor-pointer whitespace-nowrap"
                        >
                          <span className="group-hover:underline">{mos.meta.part_number}</span>
                          <ExternalLink className="w-3 h-3 opacity-60 group-hover:opacity-100 shrink-0" aria-hidden="true" />
                        </button>
                        <div className="text-[11px] text-fg-muted truncate font-mono">
                          <span className={res.isPmos ? 'text-accent font-semibold' : ''}>
                            {res.isPmos ? 'P-Ch' : 'N-Ch'}
                          </span>
                          {' · '}
                          <span className="font-sans">{mos.meta.manufacturer || '—'}</span>
                          {' · '}
                          {mos.meta.package || '—'} ·{' '}
                          {mos.meta.id_max_25C_A != null
                            ? formatSignedRating(mos.meta.id_max_25C_A, res.isPmos, 'A')
                            : '?A'}
                        </div>
                        {res.hasIncompleteLossData && (
                          <div className="text-[10.5px] text-amber-800 dark:text-amber-300 font-medium mt-0.5">
                            ▲ 缺 {res.missingAppliedParams.join('/')} 未计入
                          </div>
                        )}
                      </td>

                      <td className="py-2.5 px-2 text-right font-mono tabular-nums whitespace-nowrap">
                        <div className="text-fg font-medium">
                          {formatSignedRating(mos.meta.vds_max_V, res.isPmos, ' V')}
                        </div>
                        <div
                          className={`text-[11px] ${
                            res.derating.vdsStatus === 'FAIL'
                              ? 'text-rose-700 dark:text-rose-400 font-semibold'
                              : res.derating.vdsStatus === 'WARN'
                                ? 'text-amber-700 dark:text-amber-400 font-medium'
                                : 'text-fg-muted'
                          }`}
                        >
                          稳态 {res.derating.vbusMaxRatioPct.toFixed(0)}%
                        </div>
                      </td>

                      <td className="py-2.5 px-2 text-right font-mono tabular-nums whitespace-nowrap">
                        <div className="text-fg font-medium">
                          {fmtNum(res.max.rdsOhm * 1000, 2)} mΩ
                        </div>
                        <div className="text-[11px] text-fg-muted">
                          25°C {fmtNum(res.max.rds25mOhm, 2)}
                        </div>
                      </td>

                      <td className="py-2.5 px-2 text-right font-mono tabular-nums whitespace-nowrap">
                        {res.isPmos ? (
                          <>
                            <div className="text-fg-muted">直通免评</div>
                            <div className="text-[11px] text-fg-muted">
                              |Vds_on| {fmtNum(res.max.vdsOnDropV, 2)}V
                            </div>
                          </>
                        ) : (
                          <>
                            <div className="text-fg">{fmtNum(res.p.qg.typ, 0)} nC</div>
                            <div className={`text-[11px] ${isBestFom ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'text-fg-muted'}`}>
                              FOM {fmtNum(res.fomQg, 0)}
                            </div>
                          </>
                        )}
                      </td>

                      <td className="py-2.5 px-2 text-right font-mono tabular-nums whitespace-nowrap">
                        {res.pmosStaticOnlyBlocked ? (
                          <>
                            <div className="font-medium text-amber-700 dark:text-amber-400">仅支持直通</div>
                            <div className="text-[10.5px] text-fg-muted">不做 PWM 计算</div>
                          </>
                        ) : (
                          <>
                            <div className={`font-semibold ${isBestPwm ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-700 dark:text-rose-400'}`}>
                              {Number.isFinite(res.max.pPwmTotal) ? `${fmtNum(res.max.pPwmTotal, 2)} W` : 'N/A'}
                            </div>
                            <div className="text-[10.5px] text-fg-muted">
                              {res.max.feasibleMaxPowerW !== null && !Number.isFinite(res.max.pPwmTotal)
                                ? `可行 ${fmtNum(res.max.feasibleMaxPowerW, 2)}W`
                                : `${fmtNum(res.min?.pPwmTotal, 2)} / ${fmtNum(res.typ.pPwmTotal, 2)}`}
                            </div>
                          </>
                        )}
                      </td>

                      <td className="py-2.5 px-2 text-right font-mono tabular-nums whitespace-nowrap">
                        <div className={`font-semibold ${isBestBypass ? 'text-emerald-700 dark:text-emerald-400' : 'text-fg'}`}>
                          {Number.isFinite(res.max.pBypass) ? `${fmtNum(res.max.pBypass, 2)} W` : 'N/A'}
                        </div>
                        <div className="text-[11px] text-fg-muted">
                          {isStatic
                            ? `|Vds_on| ${fmtNum(res.max.vdsOnDropV, 2)}V`
                            : `Typ ${fmtNum(res.typ.pBypass, 2)}`}
                        </div>
                      </td>

                      <td
                        className="py-2.5 px-2 text-right font-mono tabular-nums whitespace-nowrap"
                        title={`P_sw Max = 电压沿 ${fmtNum(res.max.parts.pSwVoltage, 3)}W + 电流沿 ${fmtNum(res.max.parts.pSwCurrent, 3)}W`}
                      >
                        <div className="text-fg">导 {fmtNum(res.max.parts.pCond, 2)}W</div>
                        <div className="text-[11px] text-fg-muted">
                          {res.pmosStaticOnlyBlocked
                            ? '直通不计开关'
                            : `开 ${Number.isFinite(res.max.parts.pSw) ? `${fmtNum(res.max.parts.pSw, 2)}W` : 'N/A'}`}
                        </div>
                      </td>

                      <td className="py-2.5 px-2 text-center whitespace-nowrap">
                        <VerdictText status={res.st.overall} compact />
                        {res.st.applicable ? (
                          <div className="text-[10.5px] text-fg-muted font-mono tabular-nums mt-0.5">
                            {fmtNum(res.st.tMarginNs, 0)}ns / {fmtNum(res.st.vMargin, 2)}V
                          </div>
                        ) : (
                          <div className="text-[10.5px] text-fg-muted font-mono mt-0.5">
                            {res.isPmos ? '直通免评' : `Vpl_max ${fmtNum(res.max.gd.vplCheck, 1)}V`}
                          </div>
                        )}
                      </td>

                      <td className="py-2.5 px-2.5 text-center whitespace-nowrap">
                        <VerdictText status={res.overallVerdict} />
                        {subStatusTags.length > 0 && (
                          <div
                            className={`text-[10.5px] mt-0.5 ${
                              res.overallVerdict === 'FAIL' ? 'text-rose-700 dark:text-rose-400 font-medium' : 'text-amber-700 dark:text-amber-400'
                            }`}
                          >
                            {subStatusTags.slice(0, 2).join(' · ')}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 横向堆叠功耗构成对比图 */}
      {validItems.length > 0 && (
        <section className="bg-elevated border border-line rounded-lg p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2">
            <h2 className="text-sm font-semibold text-fg">
              单管 PWM 稳态 Max 功耗构成对比（直观识别导通型 vs 开关型损耗瓶颈）
            </h2>
            <div className="flex flex-wrap items-center gap-3 text-[11.5px] text-fg-secondary">
              {LOSS_SEGMENTS.map((seg) => (
                <span key={seg.key} className="inline-flex items-center gap-1.5">
                  <span
                    className="w-2.5 h-2.5 rounded-xs inline-block shrink-0"
                    style={{ backgroundColor: seg.color }}
                    aria-hidden="true"
                  />
                  <span>{seg.label}</span>
                </span>
              ))}
            </div>
          </div>

          <div className="space-y-2.5 pt-1">
            {validItems.map(({ idx, mos, res }) => {
              const mp = res.max!.parts;
              const tot = res.max!.pPwmTotal;
              const totValid = Number.isFinite(tot) && tot > 1e-9;
              const barPct = totValid ? Math.min(100, (tot / maxBarPower) * 100) : 0;
              return (
                <div key={mos.meta.part_number + idx} className="grid grid-cols-[150px_1fr_80px] items-center gap-3">
                  <button
                    type="button"
                    onClick={() => onInspectDevice(idx)}
                    className="text-left font-mono text-xs font-medium text-fg hover:text-accent truncate cursor-pointer"
                    title={mos.meta.part_number}
                  >
                    {mos.meta.part_number}
                  </button>
                  <div className="w-full h-5 bg-well rounded-xs overflow-hidden flex items-center">
                    {totValid ? (
                      <div
                        className="h-full flex overflow-hidden transition-all duration-150"
                        style={{ width: `${barPct}%` }}
                      >
                        {LOSS_SEGMENTS.map((seg) => {
                          const val = mp[seg.key];
                          const w = Number.isFinite(val) ? (val / tot) * 100 : 0;
                          if (w <= 0.1) return null;
                          return (
                            <div
                              key={seg.key}
                              style={{ width: `${w}%`, backgroundColor: seg.color }}
                              title={`${mos.meta.part_number} · ${seg.label}: ${fmtNum(val, 3)} W (${w.toFixed(1)}%)`}
                              className="h-full"
                            />
                          );
                        })}
                      </div>
                    ) : res.pmosStaticOnlyBlocked ? (
                      <span className="px-2 text-[11px] text-amber-800 dark:text-amber-300 font-medium truncate">
                        PMOS 仅支持 100% 直通评估（直通 Max {fmtNum(res.max!.pBypass, 2)} W，不做 PWM 计算）
                      </span>
                    ) : (
                      <span className="px-2 text-[11px] text-rose-700 dark:text-rose-400 font-medium truncate">
                        时序/欠驱不可行 (N/A){res.max!.feasibleMaxPowerW !== null ? ` · 可行最大 ${fmtNum(res.max!.feasibleMaxPowerW, 2)}W` : ''}
                      </span>
                    )}
                  </div>
                  <div
                    className={`text-right font-mono text-xs font-semibold tabular-nums ${
                      totValid ? 'text-fg' : res.pmosStaticOnlyBlocked ? 'text-amber-700 dark:text-amber-400' : 'text-rose-700 dark:text-rose-400'
                    }`}
                  >
                    {totValid ? `${fmtNum(tot, 2)} W` : res.pmosStaticOnlyBlocked ? '仅直通' : 'N/A'}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
