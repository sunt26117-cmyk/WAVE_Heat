import { usesRl } from '../../modules/mosSelector/physics/steadyRl';
import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, FileSpreadsheet, Play } from 'lucide-react';
import type {
  DualTempSweepResult,
  EvalChannel,
  OperatingConfig,
  SweepSeries,
  SweepSeriesPoint,
} from '../../modules/mosSelector/types';
import { findCrossoverCurrent } from '../../modules/mosSelector/wccaEngine';
import { fmtNum } from './StatusText';

export const CURVE_PALETTE = [
  '#dc2626',
  '#1d4ed8',
  '#15803d',
  '#9333ea',
  '#d97706',
  '#0891b2',
  '#be185d',
  '#475569',
];

type TempLayout = 'dual' | 'overlay' | 'only25' | 'only125' | 'custom';
type SteadyMode = 'pwm' | 'bypass' | 'both';

interface MultiMosCurvePanelProps {
  committedCfg: OperatingConfig;
  draftSweepRange: { start: number; end: number; step: number };
  dualSweep: DualTempSweepResult;
  customSweep: { currents: number[]; series: SweepSeries[] };
  isDirty: boolean;
  onChangeDraftSweepRange: (range: { start: number; end: number; step: number }) => void;
  onRunCompute: () => void;
  onExportMultiPiExcel: () => void;
}

function getMetricKey(
  channel: EvalChannel,
  mode: 'pwm' | 'bypass',
): keyof Omit<SweepSeriesPoint, 'I'> {
  if (mode === 'bypass') {
    return channel === 'min' ? 'bypassMin' : channel === 'typ' ? 'bypassTyp' : 'bypassMax';
  }
  return channel === 'min' ? 'pwmMin' : channel === 'typ' ? 'pwmTyp' : 'pwmMax';
}

function SingleTempChart({
  title,
  subtitle,
  currents,
  series,
  metricKey,
  maxY,
  refCurrentA,
  hoverIdx,
  onHoverIdx,
  overlaySeries,
  overlayMetricKey,
}: {
  title: string;
  subtitle: string;
  currents: number[];
  series: SweepSeries[];
  metricKey: keyof Omit<SweepSeriesPoint, 'I'>;
  maxY: number;
  refCurrentA: number;
  hoverIdx: number | null;
  onHoverIdx: (idx: number | null) => void;
  /** 若提供，则以虚线叠加第二组曲线（25°C 或 100% 直通） */
  overlaySeries?: SweepSeries[];
  overlayMetricKey?: keyof Omit<SweepSeriesPoint, 'I'>;
}) {
  const W = 540;
  const H = 264;
  const padL = 54;
  const padR = 18;
  const padT = 18;
  const padB = 38;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const minX = currents[0] ?? 0;
  const maxX = Math.max(currents[currents.length - 1] ?? 10, minX + 1);
  const sx = (x: number) => padL + ((x - minX) / (maxX - minX)) * plotW;
  const sy = (y: number) => padT + plotH - (Math.min(Math.max(0, y), maxY) / maxY) * plotH;

  const buildPath = (pts: SweepSeriesPoint[], key: keyof Omit<SweepSeriesPoint, 'I'> = metricKey) => {
    const segs: string[] = [];
    let needMove = true;
    pts.forEach((p) => {
      const val = p[key];
      if (!Number.isFinite(val)) {
        needMove = true;
        return;
      }
      segs.push(`${needMove ? 'M' : 'L'}${sx(p.I).toFixed(1)},${sy(val).toFixed(1)}`);
      needMove = false;
    });
    return segs.join(' ');
  };

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = ((e.clientX - rect.left) / rect.width) * W;
    if (relX < padL || relX > W - padR) {
      onHoverIdx(null);
      return;
    }
    const targetI = minX + ((relX - padL) / plotW) * (maxX - minX);
    let best = 0;
    let bestDist = Infinity;
    currents.forEach((I, idx) => {
      const d = Math.abs(I - targetI);
      if (d < bestDist) {
        bestDist = d;
        best = idx;
      }
    });
    onHoverIdx(best);
  };

  const hoveredI = hoverIdx !== null && hoverIdx < currents.length ? currents[hoverIdx] : null;

  return (
    <div className="border border-line rounded-md bg-elevated overflow-hidden">
      <div className="px-3 py-2 bg-well/75 border-b border-line flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-fg">{title}</h3>
        <span className="text-[11px] font-mono text-fg-muted">{subtitle}</span>
      </div>

      <div className="p-2.5">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="w-full h-auto select-none cursor-crosshair"
          onMouseMove={handleMouseMove}
          onMouseLeave={() => onHoverIdx(null)}
          role="img"
          aria-label={title}
        >
          {/* 水平与垂直网格 */}
          {[0, 1, 2, 3, 4, 5].map((i) => {
            const yv = (maxY * i) / 5;
            const py = sy(yv);
            const xv = minX + ((maxX - minX) * i) / 5;
            const px = sx(xv);
            return (
              <g key={i}>
                <line
                  x1={padL}
                  y1={py}
                  x2={W - padR}
                  y2={py}
                  stroke={i === 0 ? '#94a3b8' : '#e2e8f0'}
                  strokeWidth={i === 0 ? 1.2 : 1}
                />
                <text
                  x={padL - 7}
                  y={py + 3.5}
                  fontSize="10"
                  fill="var(--text-muted)"
                  textAnchor="end"
                  fontFamily="ui-monospace, monospace"
                >
                  {yv.toFixed(1)}W
                </text>
                <line
                  x1={px}
                  y1={padT}
                  x2={px}
                  y2={padT + plotH}
                  stroke="#f1f5f9"
                  strokeWidth={1}
                />
                <text
                  x={px}
                  y={padT + plotH + 15}
                  fontSize="10"
                  fill="var(--text-muted)"
                  textAnchor="middle"
                  fontFamily="ui-monospace, monospace"
                >
                  {xv.toFixed(0)}A
                </text>
              </g>
            );
          })}

          {/* 当前稳态工况参考电流竖线 */}
          {refCurrentA >= minX && refCurrentA <= maxX && (
            <g>
              <line
                x1={sx(refCurrentA)}
                y1={padT}
                x2={sx(refCurrentA)}
                y2={padT + plotH}
                stroke="#2563eb"
                strokeWidth={1.1}
                strokeDasharray="3,3"
                opacity={0.7}
              />
              <text
                x={Math.min(W - padR - 4, sx(refCurrentA) + 4)}
                y={padT + 10}
                fontSize="9.5"
                fill="#1d4ed8"
                fontFamily="ui-monospace, monospace"
              >
                I={refCurrentA}A
              </text>
            </g>
          )}

          {/* 叠加虚线（25°C 或 100% 直通） */}
          {overlaySeries &&
            overlaySeries.map((s, idx) => {
              const col = CURVE_PALETTE[idx % CURVE_PALETTE.length];
              return (
                <path
                  key={`ov_${s.part}_${idx}`}
                  d={buildPath(s.pts, overlayMetricKey ?? metricKey)}
                  fill="none"
                  stroke={col}
                  strokeWidth={1.6}
                  strokeDasharray="5,4"
                  opacity={0.7}
                />
              );
            })}

          {/* 主曲线折线与采样点 */}
          {series.map((s, idx) => {
            const col = CURVE_PALETTE[idx % CURVE_PALETTE.length];
            const showDots = currents.length <= 24;
            return (
              <g key={`main_${s.part}_${idx}`}>
                <path
                  d={buildPath(s.pts)}
                  fill="none"
                  stroke={col}
                  strokeWidth={2.2}
                  strokeLinejoin="round"
                />
                {showDots &&
                  s.pts.map((pt, pIdx) => {
                    const v = pt[metricKey];
                    if (!Number.isFinite(v)) return null;
                    return (
                      <circle
                        key={pIdx}
                        cx={sx(pt.I)}
                        cy={sy(v)}
                        r={hoverIdx === pIdx ? 3.8 : 2.1}
                        fill="var(--canvas-stage)"
                        stroke={col}
                        strokeWidth={1.6}
                      />
                    );
                  })}
              </g>
            );
          })}

          {/* 若当前通道全部器件点位均因时序/欠驱 FAIL 被排除，展示清晰提示 */}
          {!series.some((s) => s.pts.some((pt) => Number.isFinite(pt[metricKey]))) && (
            <text
              x={padL + plotW / 2}
              y={padT + plotH / 2}
              fontSize="11.5"
              fill="#b91c1c"
              textAnchor="middle"
            >
              当前通道所选器件均存在脉宽/欠驱 FAIL（已从曲线排除，可切换 Typ/Min 或调整工况）
            </text>
          )}

          {/* 悬停同步准星 */}
          {hoverIdx !== null && hoveredI !== null && (
            <g>
              <line
                x1={sx(hoveredI)}
                y1={padT}
                x2={sx(hoveredI)}
                y2={padT + plotH}
                stroke="#0f172a"
                strokeWidth={1}
                strokeDasharray="3,3"
              />
              {series.map((s, idx) => {
                const v = s.pts[hoverIdx]?.[metricKey];
                if (!Number.isFinite(v)) return null;
                return (
                  <circle
                    key={`hv_${idx}`}
                    cx={sx(hoveredI)}
                    cy={sy(v)}
                    r={4}
                    fill={CURVE_PALETTE[idx % CURVE_PALETTE.length]}
                    stroke="#ffffff"
                    strokeWidth={1.5}
                  />
                );
              })}
              {overlaySeries &&
                overlaySeries.map((s, idx) => {
                  const v = s.pts[hoverIdx]?.[overlayMetricKey ?? metricKey];
                  if (!Number.isFinite(v)) return null;
                  return (
                    <circle
                      key={`hv_ov_${idx}`}
                      cx={sx(hoveredI)}
                      cy={sy(v)}
                      r={3.2}
                      fill="var(--canvas-stage)"
                      stroke={CURVE_PALETTE[idx % CURVE_PALETTE.length]}
                      strokeWidth={1.5}
                    />
                  );
                })}
            </g>
          )}

          <text
            x={padL + plotW / 2}
            y={H - 5}
            fontSize="10.5"
            fill="var(--text-secondary)"
            textAnchor="middle"
          >
            负载电流 I (A)
          </text>
        </svg>
      </div>
    </div>
  );
}

export function MultiMosCurvePanel({
  committedCfg,
  draftSweepRange,
  dualSweep,
  customSweep,
  isDirty,
  onChangeDraftSweepRange,
  onRunCompute,
  onExportMultiPiExcel,
}: MultiMosCurvePanelProps) {
  const [channel, setChannel] = useState<EvalChannel>('max');
  const [tempLayout, setTempLayout] = useState<TempLayout>('dual');
  const [steadyMode, setSteadyMode] = useState<SteadyMode>(
    committedCfg.topology === 'STATIC_SWITCH' ? 'bypass' : 'pwm',
  );
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [showDataTable, setShowDataTable] = useState(false);

  const isStaticTopo = committedCfg.topology === 'STATIC_SWITCH';
  // 在 25°C+125°C 同图叠加时虚线已用于 25°C，避免与直通虚线混淆
  const effectiveSteadyMode: SteadyMode = isStaticTopo
    ? 'bypass'
    : tempLayout === 'overlay' && steadyMode === 'both'
      ? 'pwm'
      : steadyMode;
  const pwmKey = getMetricKey(channel, 'pwm');
  const bypassKey = getMetricKey(channel, 'bypass');
  const metricKey = effectiveSteadyMode === 'bypass' ? bypassKey : pwmKey;
  const overlayBypass = effectiveSteadyMode === 'both';

  const { currents, series25, series125 } = dualSweep;
  const seriesCustom = customSweep.series;
  const legendSeries = tempLayout === 'custom' ? seriesCustom : series25;

  // 共享 Y 轴上限（确保 25°C 与 125°C 同标尺直觉对比温升带来的功耗放大）
  const sharedMaxY = useMemo(() => {
    let m = 0.5;
    const pool =
      tempLayout === 'custom'
        ? seriesCustom
        : tempLayout === 'only25'
          ? series25
          : tempLayout === 'only125'
            ? series125
            : [...series25, ...series125];
    const keys: (keyof Omit<SweepSeriesPoint, 'I'>)[] = overlayBypass
      ? [pwmKey, bypassKey]
      : [metricKey];
    for (const s of pool) {
      for (const p of s.pts) {
        for (const k of keys) {
          const v = p[k];
          if (Number.isFinite(v) && v > m) m = v;
        }
      }
    }
    return m * 1.12;
  }, [series25, series125, seriesCustom, metricKey, pwmKey, bypassKey, overlayBypass, tempLayout]);

  const refCurrentA = usesRl(committedCfg)
    ? NaN
    : channel === 'min'
      ? committedCfg.iload.min
      : channel === 'typ'
        ? committedCfg.iload.typ
        : committedCfg.iload.max;

  const crossoverTargetSeries = tempLayout === 'custom' ? seriesCustom : tempLayout === 'only25' ? series25 : series125;
  const crossoverTargetLabel =
    tempLayout === 'custom'
      ? `设定 Tj(${committedCfg.tj.min}/${committedCfg.tj.typ}/${committedCfg.tj.max}°C)`
      : tempLayout === 'only25'
        ? '25°C'
        : '125°C';

  const crossovers = useMemo(() => {
    const found: { pair: string; currentA: number }[] = [];
    for (let i = 0; i < crossoverTargetSeries.length; i++) {
      for (let j = i + 1; j < crossoverTargetSeries.length; j++) {
        const c = findCrossoverCurrent(crossoverTargetSeries[i], crossoverTargetSeries[j], metricKey);
        if (c !== null) {
          found.push({
            pair: `${crossoverTargetSeries[i].part} vs ${crossoverTargetSeries[j].part}`,
            currentA: c,
          });
        }
      }
    }
    return found.slice(0, 3);
  }, [crossoverTargetSeries, metricKey]);

  const channelLabel =
    channel === 'min' ? 'Min 最小' : channel === 'typ' ? 'Typ 典型' : 'Max 最劣 (WCCA)';
  const modeLabel =
    effectiveSteadyMode === 'bypass'
      ? '100% 直通'
      : effectiveSteadyMode === 'both'
        ? 'PWM + 直通叠加'
        : 'PWM 稳态';
  const customTjSubtitle = `Tj=${committedCfg.tj.min}/${committedCfg.tj.typ}/${committedCfg.tj.max}°C`;
  const hoveredI = hoverIdx !== null && hoverIdx < currents.length ? currents[hoverIdx] : null;

  return (
    <section className="bg-elevated border border-line rounded-lg p-4 space-y-3.5">
      {/* 标题栏 + 多管 P-I Excel 导出 */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-line pb-2.5">
        <div>
          <h2 className="text-sm font-semibold text-fg">
            {tempLayout === 'custom'
              ? `多管电流 - 稳态功耗折线图对比（左侧设定 ${customTjSubtitle}）`
              : '多管电流 - 稳态功耗折线图对比（Tj = 25°C & 125°C / 设定 Tj）'}
          </h2>
          <p className="text-[11.5px] text-fg-muted mt-0.5 font-mono tabular-nums">
            {usesRl(committedCfg) && 'RL · 按平均电流反算占空比，不可达处留空。'}
            当前已计算区间：{currents[0] ?? 0}A ~ {currents[currents.length - 1] ?? 0}A（共 {currents.length} 点 · {legendSeries.length} 颗器件）
          </p>
        </div>

        <button
          id="btn_export_multi_excel"
          type="button"
          onClick={onExportMultiPiExcel}
          title="导出 25°C 与 125°C 多管电流-功耗对比工作簿 (.xlsx，含 4 张数据表及 PWM / 100% 直通 Max·Typ·Min 共 12 张独立曲线图)"
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-emerald-700 bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-medium transition-colors whitespace-nowrap cursor-pointer"
        >
          <FileSpreadsheet className="w-3.5 h-3.5" aria-hidden="true" />
          <span>导出多管 P-I 曲线表</span>
        </button>
      </div>

      {/* 电流扫描设置（I_min / I_max / 步进）+ 显式开始计算按钮 */}
      <div className="flex flex-wrap items-end justify-between gap-3 bg-well/75 border border-line rounded-md p-3">
        <div className="grid grid-cols-3 gap-2.5 w-full sm:w-auto sm:min-w-[360px]">
          <div className="flex flex-col gap-1">
            <label htmlFor="compare_sweep_start" className="text-[11px] font-medium text-fg-secondary">
              最小电流 I_min (A)
            </label>
            <input
              id="compare_sweep_start"
              type="number"
              step={1}
              min={0}
              value={draftSweepRange.start}
              onChange={(e) => {
                const v = parseFloat(e.target.value);
                if (Number.isFinite(v)) {
                  onChangeDraftSweepRange({ ...draftSweepRange, start: Math.max(0, v) });
                }
              }}
              className="w-full rounded-md border border-line-strong bg-elevated px-2.5 py-1.5 font-mono text-xs tabular-nums text-fg focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20"
            />
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="compare_sweep_end" className="text-[11px] font-medium text-fg-secondary">
              最大电流 I_max (A)
            </label>
            <input
              id="compare_sweep_end"
              type="number"
              step={1}
              min={1}
              value={draftSweepRange.end}
              onChange={(e) => {
                const v = parseFloat(e.target.value);
                if (Number.isFinite(v)) {
                  onChangeDraftSweepRange({ ...draftSweepRange, end: Math.max(1, v) });
                }
              }}
              className="w-full rounded-md border border-line-strong bg-elevated px-2.5 py-1.5 font-mono text-xs tabular-nums text-fg focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20"
            />
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="compare_sweep_step" className="text-[11px] font-medium text-fg-secondary">
              步进 ΔI (A)
            </label>
            <input
              id="compare_sweep_step"
              type="number"
              step={0.5}
              min={0.5}
              value={draftSweepRange.step}
              onChange={(e) => {
                const v = parseFloat(e.target.value);
                if (Number.isFinite(v)) {
                  onChangeDraftSweepRange({ ...draftSweepRange, step: Math.max(0.5, v) });
                }
              }}
              className="w-full rounded-md border border-line-strong bg-elevated px-2.5 py-1.5 font-mono text-xs tabular-nums text-fg focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {isDirty && (
            <span className="text-xs font-medium text-amber-800 dark:text-amber-300">
              参数或器件已变更，待重新计算
            </span>
          )}
          <button
            id="btn_run_compare_calc"
            type="button"
            onClick={onRunCompute}
            className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-md text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              isDirty
                ? 'bg-accent hover:bg-accent-hover text-accent-fg ring-2 ring-blue-600/25'
                : 'bg-accent hover:bg-accent-hover text-accent-fg'
            }`}
          >
            <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
            <span>开始计算</span>
          </button>
        </div>
      </div>

      {/* 通道（Min / Typ / Max）+ 结温视图 + 稳态模式切换栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 max-w-full">
          <div
            role="group"
            aria-label="WCCA 功耗通道选项"
            className="flex flex-wrap items-center p-0.5 bg-well rounded-md border border-line max-w-full"
          >
            {(
              [
                ['min', 'Min 最小'],
                ['typ', 'Typ 典型'],
                ['max', 'Max 最劣'],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                aria-pressed={channel === k}
                onClick={() => setChannel(k)}
                className={`px-2.5 py-1 text-xs font-medium rounded-sm transition-colors whitespace-nowrap cursor-pointer ${
                  channel === k
                    ? 'bg-elevated text-fg shadow-xs font-semibold'
                    : 'text-fg-secondary hover:text-fg'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div
            role="group"
            aria-label="结温视图切换"
            className="flex flex-wrap items-center p-0.5 bg-well rounded-md border border-line max-w-full"
          >
            {(
              [
                ['dual', '25°C / 125°C 双图'],
                ['overlay', '25°C + 125°C 同图'],
                ['only25', '仅 25°C'],
                ['only125', '仅 125°C'],
                ['custom', '设定 Tj'],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                aria-pressed={tempLayout === k}
                onClick={() => setTempLayout(k)}
                title={k === 'custom' ? `按左侧自定义结温 ${customTjSubtitle} 扫描` : undefined}
                className={`px-2 py-1 text-xs font-medium rounded-sm transition-colors whitespace-nowrap cursor-pointer ${
                  tempLayout === k
                    ? 'bg-elevated text-fg shadow-xs font-semibold'
                    : 'text-fg-secondary hover:text-fg'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {!isStaticTopo && (
            <div
              role="group"
              aria-label="稳态损耗模式"
              className="flex items-center p-0.5 bg-well rounded-md border border-line"
            >
              {(
                [
                  ['pwm', 'PWM 稳态'],
                  ['bypass', '100% 直通'],
                  ['both', 'PWM + 直通叠加'],
                ] as const
              ).map(([k, label]) => {
                const disabled = k === 'both' && tempLayout === 'overlay';
                return (
                  <button
                    key={k}
                    type="button"
                    disabled={disabled}
                    aria-pressed={effectiveSteadyMode === k}
                    title={disabled ? '25°C+125°C 同图模式下请切到双图/单温/设定 Tj 视图使用叠加' : undefined}
                    onClick={() => setSteadyMode(k)}
                    className={`px-2.5 py-1 text-xs font-medium rounded-sm transition-colors whitespace-nowrap ${
                      disabled
                        ? 'opacity-40 cursor-not-allowed text-fg-muted'
                        : effectiveSteadyMode === k
                          ? 'bg-elevated text-fg shadow-xs font-semibold cursor-pointer'
                          : 'text-fg-secondary hover:text-fg cursor-pointer'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* 公共图例 */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        {legendSeries.map((s, idx) => (
          <span key={s.part + idx} className="inline-flex items-center gap-1.5 font-mono text-fg">
            <span
              className="w-3.5 h-1 rounded-xs inline-block"
              style={{ backgroundColor: CURVE_PALETTE[idx % CURVE_PALETTE.length] }}
              aria-hidden="true"
            />
            <span className="font-medium">{s.part}</span>
          </span>
        ))}
        {tempLayout === 'overlay' && (
          <span className="text-[11px] text-fg-muted ml-auto">
            实线 = 125°C · 虚线 = 25°C
          </span>
        )}
        {overlayBypass && (
          <span className="text-[11px] text-fg-muted ml-auto">
            实线 = PWM 稳态 · 虚线 = 100% 直通
          </span>
        )}
      </div>

      {/* 折线图主画布 */}
      {legendSeries.length === 0 ? (
        <div className="py-10 text-center text-xs text-fg-muted border border-dashed border-line-strong rounded-md">
          请在上方勾选至少 1 颗 MOSFET 后点击“开始计算”。
        </div>
      ) : tempLayout === 'dual' ? (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
          <SingleTempChart
            title="Tj = 25°C 电流 - 功耗折线图"
            subtitle={`${channelLabel} · ${modeLabel} · 同纵轴标尺`}
            currents={currents}
            series={series25}
            metricKey={metricKey}
            overlaySeries={overlayBypass ? series25 : undefined}
            overlayMetricKey={overlayBypass ? bypassKey : undefined}
            maxY={sharedMaxY}
            refCurrentA={refCurrentA}
            hoverIdx={hoverIdx}
            onHoverIdx={setHoverIdx}
          />
          <SingleTempChart
            title="Tj = 125°C 电流 - 功耗折线图"
            subtitle={`${channelLabel} · ${modeLabel} · 同纵轴标尺`}
            currents={currents}
            series={series125}
            metricKey={metricKey}
            overlaySeries={overlayBypass ? series125 : undefined}
            overlayMetricKey={overlayBypass ? bypassKey : undefined}
            maxY={sharedMaxY}
            refCurrentA={refCurrentA}
            hoverIdx={hoverIdx}
            onHoverIdx={setHoverIdx}
          />
        </div>
      ) : tempLayout === 'overlay' ? (
        <SingleTempChart
          title="Tj = 25°C（虚线）与 125°C（实线）同图叠加对比"
          subtitle={`${channelLabel} · ${modeLabel}`}
          currents={currents}
          series={series125}
          overlaySeries={series25}
          overlayMetricKey={metricKey}
          metricKey={metricKey}
          maxY={sharedMaxY}
          refCurrentA={refCurrentA}
          hoverIdx={hoverIdx}
          onHoverIdx={setHoverIdx}
        />
      ) : tempLayout === 'only25' ? (
        <SingleTempChart
          title="Tj = 25°C 电流 - 功耗折线图"
          subtitle={`${channelLabel} · ${modeLabel}`}
          currents={currents}
          series={series25}
          metricKey={metricKey}
          overlaySeries={overlayBypass ? series25 : undefined}
          overlayMetricKey={overlayBypass ? bypassKey : undefined}
          maxY={sharedMaxY}
          refCurrentA={refCurrentA}
          hoverIdx={hoverIdx}
          onHoverIdx={setHoverIdx}
        />
      ) : tempLayout === 'only125' ? (
        <SingleTempChart
          title="Tj = 125°C 电流 - 功耗折线图"
          subtitle={`${channelLabel} · ${modeLabel}`}
          currents={currents}
          series={series125}
          metricKey={metricKey}
          overlaySeries={overlayBypass ? series125 : undefined}
          overlayMetricKey={overlayBypass ? bypassKey : undefined}
          maxY={sharedMaxY}
          refCurrentA={refCurrentA}
          hoverIdx={hoverIdx}
          onHoverIdx={setHoverIdx}
        />
      ) : (
        <SingleTempChart
          title={`设定工作结温电流 - 功耗折线图（${customTjSubtitle}）`}
          subtitle={`${channelLabel} · ${modeLabel}`}
          currents={currents}
          series={seriesCustom}
          metricKey={metricKey}
          overlaySeries={overlayBypass ? seriesCustom : undefined}
          overlayMetricKey={overlayBypass ? bypassKey : undefined}
          maxY={sharedMaxY}
          refCurrentA={refCurrentA}
          hoverIdx={hoverIdx}
          onHoverIdx={setHoverIdx}
        />
      )}

      {/* 悬停精确读数条 / 交叉点提示 + 明细表开关 */}
      {hoveredI !== null && hoverIdx !== null ? (
        <div className="bg-panel border border-line rounded-md px-3 py-2 text-xs font-mono tabular-nums flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="font-semibold text-fg">
            I = {hoveredI} A ({channelLabel})
          </span>
          {tempLayout === 'custom'
            ? seriesCustom.map((s, idx) => {
                const vPwm = s.pts[hoverIdx]?.[pwmKey];
                const vByp = s.pts[hoverIdx]?.[bypassKey];
                const col = CURVE_PALETTE[idx % CURVE_PALETTE.length];
                return (
                  <span key={s.part + idx} className="inline-flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-xs inline-block" style={{ backgroundColor: col }} />
                    <span className="font-semibold text-fg">{s.part}:</span>
                    <span className="text-rose-700 dark:text-rose-400 font-semibold">PWM {fmtNum(vPwm, 2)}W</span>
                    <span className="text-fg-muted">/</span>
                    <span className="text-fg-secondary">直通 {fmtNum(vByp, 2)}W</span>
                  </span>
                );
              })
            : series25.map((s25, idx) => {
                const s125 = series125[idx];
                const v25 = s25.pts[hoverIdx]?.[metricKey];
                const v125 = s125?.pts[hoverIdx]?.[metricKey];
                const col = CURVE_PALETTE[idx % CURVE_PALETTE.length];
                return (
                  <span key={s25.part + idx} className="inline-flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-xs inline-block" style={{ backgroundColor: col }} />
                    <span className="font-semibold text-fg">{s25.part}:</span>
                    <span className="text-fg-secondary">25°C {fmtNum(v25, 2)}W</span>
                    <span className="text-fg-muted">/</span>
                    <span className="text-rose-700 dark:text-rose-400 font-semibold">125°C {fmtNum(v125, 2)}W</span>
                  </span>
                );
              })}
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-fg-muted">
          <div>
            {crossovers.length > 0 ? (
              <span className="font-mono tabular-nums text-fg-secondary">
                {crossoverTargetLabel} 曲线交叉点：
                {crossovers.map((c, i) => (
                  <span key={i} className="ml-2">
                    {c.pair} ≈ <strong className="text-fg">{c.currentA.toFixed(1)}A</strong>
                  </span>
                ))}
              </span>
            ) : (
              <span>
                {tempLayout === 'custom'
                  ? `移动鼠标至折线图区，可读取各器件在设定 ${customTjSubtitle} 下的 PWM 与直通功耗`
                  : '移动鼠标至折线图区，可同步读取各器件在 25°C 与 125°C 下的精确功耗'}
              </span>
            )}
          </div>

          <button
            type="button"
            aria-expanded={showDataTable}
            onClick={() => setShowDataTable((v) => !v)}
            className="inline-flex items-center gap-1 text-accent hover:text-accent-hover font-medium cursor-pointer whitespace-nowrap"
          >
            {showDataTable ? (
              <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>
              {showDataTable ? '收起电流-功耗明细表' : `展开多管电流-功耗明细表 (${currents.length} 点)`}
            </span>
          </button>
        </div>
      )}

      {/* 可折叠多管 P-I 明细数值表（紧凑布局 + 冻结首列） */}
      {showDataTable && legendSeries.length > 0 && (
        <div className="border border-line rounded-md overflow-hidden">
          <div className="overflow-x-auto max-h-[300px] overflow-y-auto">
            <table className="w-full border-collapse text-[11px]">
              <thead className="sticky top-0 z-10">
                <tr className="bg-panel border-b border-line text-fg-secondary">
                  <th className="sticky left-0 z-20 bg-panel py-1.5 px-2.5 text-left font-semibold whitespace-nowrap border-r border-line">
                    I (A)
                  </th>
                  {tempLayout === 'custom' ? (
                    <>
                      {seriesCustom.map((s) => (
                        <th key={`hc_pwm_${s.part}`} className="py-1.5 px-1.5 text-right font-semibold whitespace-nowrap font-mono">
                          <div className="truncate max-w-[104px] ml-auto" title={s.part}>{s.part}</div>
                          <div className="text-[10px] font-normal text-fg-muted">设定Tj PWM {channel.toUpperCase()}(W)</div>
                        </th>
                      ))}
                      {seriesCustom.map((s) => (
                        <th key={`hc_byp_${s.part}`} className="py-1.5 px-1.5 text-right font-semibold whitespace-nowrap font-mono">
                          <div className="truncate max-w-[104px] ml-auto" title={s.part}>{s.part}</div>
                          <div className="text-[10px] font-normal text-amber-600 dark:text-amber-400">设定Tj 直通 {channel.toUpperCase()}(W)</div>
                        </th>
                      ))}
                    </>
                  ) : (
                    <>
                      {series25.map((s) => (
                        <th key={`h25_${s.part}`} className="py-1.5 px-1.5 text-right font-semibold whitespace-nowrap font-mono">
                          <div className="truncate max-w-[104px] ml-auto" title={s.part}>{s.part}</div>
                          <div className="text-[10px] font-normal text-fg-muted">25°C {channel.toUpperCase()}(W)</div>
                        </th>
                      ))}
                      {series125.map((s) => (
                        <th key={`h125_${s.part}`} className="py-1.5 px-1.5 text-right font-semibold whitespace-nowrap font-mono">
                          <div className="truncate max-w-[104px] ml-auto" title={s.part}>{s.part}</div>
                          <div className="text-[10px] font-normal text-rose-500 dark:text-rose-400">125°C {channel.toUpperCase()}(W)</div>
                        </th>
                      ))}
                    </>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-line font-mono tabular-nums">
                {currents.map((I, rowIdx) => (
                  <tr key={I} className="hover:bg-hover">
                    <td className="sticky left-0 bg-elevated py-1.5 px-2.5 font-semibold text-fg border-r border-line">
                      {I}
                    </td>
                    {tempLayout === 'custom' ? (
                      <>
                        {seriesCustom.map((s) => (
                          <td key={`cc_pwm_${s.part}_${I}`} className="py-1.5 px-1.5 text-right font-semibold text-fg">
                            {fmtNum(s.pts[rowIdx]?.[pwmKey], 3)}
                          </td>
                        ))}
                        {seriesCustom.map((s) => (
                          <td key={`cc_byp_${s.part}_${I}`} className="py-1.5 px-1.5 text-right text-fg-secondary">
                            {fmtNum(s.pts[rowIdx]?.[bypassKey], 3)}
                          </td>
                        ))}
                      </>
                    ) : (
                      <>
                        {series25.map((s) => (
                          <td key={`c25_${s.part}_${I}`} className="py-1.5 px-1.5 text-right text-fg-secondary">
                            {fmtNum(s.pts[rowIdx]?.[metricKey], 3)}
                          </td>
                        ))}
                        {series125.map((s) => (
                          <td key={`c125_${s.part}_${I}`} className="py-1.5 px-1.5 text-right font-semibold text-rose-700 dark:text-rose-400">
                            {fmtNum(s.pts[rowIdx]?.[metricKey], 3)}
                          </td>
                        ))}
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
