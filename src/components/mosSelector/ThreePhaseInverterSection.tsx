import { useEffect, useState } from 'react';
import { Activity, Layers, Play } from 'lucide-react';
import type {
  EvalChannel,
  EvaluationResult,
  MosfetDevice,
  OperatingConfig,
} from '../../modules/mosSelector/types';
import {
  resolveDefaultFineCheckElectricalHz,
  runThreePhaseFineCheck,
  type SixSwitchAuditResult,
} from '../../modules/mosSelector/sixSwitchLossAudit';
import { fmtNum } from './StatusText';

interface ThreePhaseInverterSectionProps {
  mos: MosfetDevice;
  cfg: OperatingConfig;
  res: EvaluationResult;
}

const INV_SEGMENTS = [
  { key: 'pCond', label: '导通 P_cond', color: '#2563eb' },
  { key: 'pSw', label: '开关 P_sw', color: '#ea580c' },
  { key: 'pDead', label: '死区体二极管 P_dead', color: '#9333ea' },
  { key: 'pRr', label: '反向恢复 P_rr', color: '#dc2626' },
  { key: 'pOss', label: '输出电容 P_oss', color: '#0891b2' },
  { key: 'pGateMos', label: '管内栅极 P_gate_mos', color: '#64748b' },
] as const;

export function ThreePhaseInverterSection({ mos, cfg, res }: ThreePhaseInverterSectionProps) {
  const [fineCorner, setFineCorner] = useState<EvalChannel>('typ');
  const [fineModel, setFineModel] = useState<'L1' | 'L2'>('L1');
  const [fineHz, setFineHz] = useState<number>(() => resolveDefaultFineCheckElectricalHz(cfg));
  const [fineState, setFineState] = useState<{
    key: string;
    result?: SixSwitchAuditResult;
    error?: string;
  } | null>(null);

  useEffect(() => {
    setFineHz(resolveDefaultFineCheckElectricalHz(cfg));
  }, [cfg.fswKhz, cfg.dynoModulation?.electricalHz]);

  if (
    cfg.topology !== 'THREE_PHASE_SVPWM' ||
    res.isPmos ||
    !res.min?.inverterSummary ||
    !res.typ?.inverterSummary ||
    !res.max?.inverterSummary
  ) {
    return null;
  }

  const invMin = res.min.inverterSummary;
  const invTyp = res.typ.inverterSummary;
  const invMax = res.max.inverterSummary;
  const modTyp = res.typ.threePhaseModulation;
  const modMax = res.max.threePhaseModulation;
  const nPar = invTyp.parallelCount;
  const totalMos = invTyp.mosCountTotal;
  const maxValid = Number.isFinite(invMax.pInverterTotalW) && invMax.pInverterTotalW > 1e-9;

  const currentKey = JSON.stringify([
    mos.meta.part_number,
    cfg,
    fineCorner,
    fineModel,
    fineHz,
  ]);
  const isStale = Boolean(fineState && fineState.key !== currentKey);

  const handleRunFineCheck = () => {
    try {
      const result = runThreePhaseFineCheck(mos, cfg, {
        channel: fineCorner,
        model: fineModel,
        electricalHz: fineHz,
        recovery: true,
        nominalBalanced: true,
      });
      setFineState({ key: currentKey, result });
    } catch (err) {
      setFineState({ key: currentKey, error: (err as Error).message });
    }
  };

  return (
    <section
      id="three_phase_inverter_summary"
      className="bg-elevated border border-line rounded-lg p-4 space-y-4"
    >
      {/* 标题与调制摘要 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2">
        <div className="inline-flex items-center gap-1.5">
          <Layers className="w-4 h-4 text-accent" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-fg">
            三相逆变器整桥功耗汇总（6 开关位置 · 共 {totalMos} 颗 MOS）
          </h2>
        </div>
        {modTyp && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] font-mono tabular-nums text-fg-secondary">
            <span className="font-semibold text-accent">{modTyp.mode}</span>
            <span aria-hidden="true">·</span>
            <span>M={modTyp.normalizedDepth.toFixed(2)}</span>
            <span aria-hidden="true">·</span>
            <span>φ={modTyp.phaseOffsetDeg.toFixed(0)}°</span>
            <span aria-hidden="true">·</span>
            <span>单管 D_eff={fmtNum(res.typ.dutyEffPct, 2)}%</span>
            <span aria-hidden="true">·</span>
            <span>有效开关载波={(modTyp.activeSwitchFraction * 100).toFixed(1)}%</span>
            {Number.isFinite(res.max.onWindowNs) && (
              <>
                <span aria-hidden="true">·</span>
                <span>最小脉宽窗={fmtNum(res.max.onWindowNs / 1000, 2)} µs</span>
              </>
            )}
          </div>
        )}
      </div>

      {/* 四级功耗层级卡片 */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
        <div className="rounded-md border border-line bg-well/75 p-3">
          <div className="text-[11px] text-fg-muted">
            单颗 MOS（Min / Typ / Max{nPar > 1 ? ` · Max 含 ×${cfg.parallelImbalance}` : ''}）
          </div>
          <div className="mt-1 font-mono text-sm xl:text-base font-bold tabular-nums text-fg">
            <span className="text-emerald-700 dark:text-emerald-400">{fmtNum(res.min.pPwmTotal, 2)}</span>
            <span className="text-fg-muted mx-1">/</span>
            <span>{fmtNum(res.typ.pPwmTotal, 2)}</span>
            <span className="text-fg-muted mx-1">/</span>
            <span className="text-rose-700 dark:text-rose-400">{fmtNum(res.max.pPwmTotal, 2)}</span>
            <span className="text-[11px] font-normal text-fg-muted ml-1">W</span>
          </div>
          <div className="mt-1 text-[10.5px] text-fg-muted font-mono tabular-nums">
            标称均流单管 Max {fmtNum(invMax.pSingleMosW, 2)} W
          </div>
        </div>

        <div className="rounded-md border border-line bg-well/75 p-3">
          <div className="text-[11px] text-fg-muted">
            单开关位置（{nPar} 颗并联 · 标称均流）
          </div>
          <div className="mt-1 font-mono text-sm xl:text-base font-bold tabular-nums text-fg">
            <span className="text-emerald-700 dark:text-emerald-400">{fmtNum(invMin.pPositionW, 2)}</span>
            <span className="text-fg-muted mx-1">/</span>
            <span>{fmtNum(invTyp.pPositionW, 2)}</span>
            <span className="text-fg-muted mx-1">/</span>
            <span className="text-rose-700 dark:text-rose-400">{fmtNum(invMax.pPositionW, 2)}</span>
            <span className="text-[11px] font-normal text-fg-muted ml-1">W</span>
          </div>
          <div className="mt-1 text-[10.5px] text-fg-muted font-mono tabular-nums">
            单相桥臂 1/2 · 整桥 1/6
          </div>
        </div>

        <div className="rounded-md border border-line bg-well/75 p-3">
          <div className="text-[11px] text-fg-muted">
            单相桥臂（上下管共 {2 * nPar} 颗）
          </div>
          <div className="mt-1 font-mono text-sm xl:text-base font-bold tabular-nums text-fg">
            <span className="text-emerald-700 dark:text-emerald-400">{fmtNum(invMin.pPhaseLegW, 2)}</span>
            <span className="text-fg-muted mx-1">/</span>
            <span>{fmtNum(invTyp.pPhaseLegW, 2)}</span>
            <span className="text-fg-muted mx-1">/</span>
            <span className="text-rose-700 dark:text-rose-400">{fmtNum(invMax.pPhaseLegW, 2)}</span>
            <span className="text-[11px] font-normal text-fg-muted ml-1">W</span>
          </div>
          <div className="mt-1 text-[10.5px] text-fg-muted font-mono tabular-nums">
            U / V / W 每相热负荷
          </div>
        </div>

        <div className="rounded-md border border-accent/45 bg-accent/8 p-3">
          <div className="text-[11px] font-semibold text-fg">
            三相逆变器 MOS 总功耗（{totalMos} 颗）
          </div>
          <div className="mt-1 font-mono text-sm xl:text-base font-bold tabular-nums text-fg">
            <span className="text-emerald-700 dark:text-emerald-400">{fmtNum(invMin.pInverterTotalW, 2)}</span>
            <span className="text-fg-muted mx-1">/</span>
            <span>{fmtNum(invTyp.pInverterTotalW, 2)}</span>
            <span className="text-fg-muted mx-1">/</span>
            <span className="text-rose-700 dark:text-rose-400">{fmtNum(invMax.pInverterTotalW, 2)}</span>
            <span className="text-[11px] font-normal text-fg-muted ml-1">W</span>
          </div>
          <div className="mt-1 text-[10.5px] text-fg-secondary font-mono tabular-nums">
            6 路预驱总栅极功耗 {fmtNum(invTyp.pInverterGateTotalW, 3)} / {fmtNum(invMax.pInverterGateTotalW, 3)} W (Typ/Max)
          </div>
        </div>
      </div>

      {/* 整桥 6N 颗 Max 损耗分项堆叠条 + 紧凑分项表 */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-medium text-fg-secondary">
            三相整桥（{totalMos} 颗 MOS）损耗分项汇总
          </span>
          {nPar > 1 && (
            <span className="text-[11px] text-fg-muted">
              整桥总功耗按标称均流核算，不将最热单管（×{cfg.parallelImbalance}）直接乘 {totalMos}
            </span>
          )}
        </div>

        {maxValid && (
          <div className="flex h-4 rounded-xs overflow-hidden bg-well border border-line">
            {INV_SEGMENTS.map((seg) => {
              const val = invMax.partsTotal[seg.key];
              const pct = Number.isFinite(val) ? (val / invMax.pInverterTotalW) * 100 : 0;
              if (pct <= 0.1) return null;
              return (
                <div
                  key={seg.key}
                  style={{ width: `${pct.toFixed(2)}%`, backgroundColor: seg.color }}
                  title={`${seg.label}: ${fmtNum(val, 2)} W (${pct.toFixed(1)}%)`}
                  className="h-full"
                />
              );
            })}
          </div>
        )}

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-xs font-mono tabular-nums">
            <thead>
              <tr className="bg-panel border-y border-line text-fg-secondary font-sans">
                <th className="py-1.5 px-2.5 text-left font-medium">整桥损耗分项 ({totalMos} 颗合计)</th>
                <th className="py-1.5 px-2.5 text-right font-medium">Min (W)</th>
                <th className="py-1.5 px-2.5 text-right font-medium">Typ (W)</th>
                <th className="py-1.5 px-2.5 text-right font-medium">Max (W)</th>
                <th className="py-1.5 px-2.5 text-right font-medium">Max 占比</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {INV_SEGMENTS.map((seg) => {
                const vMin = invMin.partsTotal[seg.key];
                const vTyp = invTyp.partsTotal[seg.key];
                const vMax = invMax.partsTotal[seg.key];
                const pct =
                  maxValid && Number.isFinite(vMax)
                    ? `${((vMax / invMax.pInverterTotalW) * 100).toFixed(1)}%`
                    : '—';
                return (
                  <tr key={seg.key}>
                    <td className="py-1.5 px-2.5 font-sans text-fg-secondary">
                      <span className="inline-flex items-center gap-1.5">
                        <span
                          className="w-2 h-2 rounded-xs inline-block shrink-0"
                          style={{ backgroundColor: seg.color }}
                          aria-hidden="true"
                        />
                        <span>{seg.label}</span>
                      </span>
                    </td>
                    <td className="py-1.5 px-2.5 text-right text-emerald-800 dark:text-emerald-300">
                      {fmtNum(vMin, 2)}
                    </td>
                    <td className="py-1.5 px-2.5 text-right text-fg">{fmtNum(vTyp, 2)}</td>
                    <td className="py-1.5 px-2.5 text-right text-fg">{fmtNum(vMax, 2)}</td>
                    <td className="py-1.5 px-2.5 text-right text-fg-muted">{pct}</td>
                  </tr>
                );
              })}
              <tr className="bg-panel font-semibold text-fg">
                <td className="py-1.5 px-2.5 font-sans">三相整桥 MOS 总发热 ({totalMos} 颗)</td>
                <td className="py-1.5 px-2.5 text-right text-emerald-700 dark:text-emerald-400">
                  {fmtNum(invMin.pInverterTotalW, 2)}
                </td>
                <td className="py-1.5 px-2.5 text-right">{fmtNum(invTyp.pInverterTotalW, 2)}</td>
                <td className="py-1.5 px-2.5 text-right text-rose-700 dark:text-rose-400">
                  {fmtNum(invMax.pInverterTotalW, 2)}
                </td>
                <td className="py-1.5 px-2.5 text-right text-fg-muted">100.0%</td>
              </tr>
            </tbody>
          </table>
        </div>

        {modMax && (modMax.clampedCarrierCount > 0 || modMax.swallowedCarrierCount > 0) && (
          <div className="flex flex-wrap gap-2 text-[11.5px]">
            {modMax.clampedCarrierCount > 0 && (
              <div className="rounded-sm border border-line bg-well px-2.5 py-1 text-fg-secondary">
                {modMax.mode} 钳位载波：{modMax.clampedCarrierCount}/{modMax.totalCarriers} 个电周期采样点处于常通/常断钳位（零开关沿、零死区续流）
              </div>
            )}
            {modMax.swallowedCarrierCount > 0 && (
              <div className="rounded-sm border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-950/35 px-2.5 py-1 text-amber-900 dark:text-amber-200">
                ▲ 高调制度窄脉冲吞没：Max 通道有 {modMax.swallowedCarrierCount}/{modMax.totalCarriers} 个采样点触发对称死区限幅
              </div>
            )}
          </div>
        )}
      </div>

      {/* 六管完整电周期精细波形互校（按需运行） */}
      <div className="border-t border-line pt-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-fg">
            <Activity className="w-3.5 h-3.5 text-accent" aria-hidden="true" />
            <span>六管完整电周期（360°）瞬态波形积分互校</span>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <label className="inline-flex items-center gap-1 text-fg-secondary">
              <span>通道</span>
              <select
                aria-label="互校工况通道"
                value={fineCorner}
                onChange={(e) => setFineCorner(e.target.value as EvalChannel)}
                className="rounded-sm border border-line-strong bg-elevated px-1.5 py-1 text-xs text-fg"
              >
                <option value="typ">Typ</option>
                <option value="max">Max</option>
                <option value="min">Min</option>
              </select>
            </label>
            <label className="inline-flex items-center gap-1 text-fg-secondary">
              <span>模型</span>
              <select
                aria-label="互校波形模型"
                value={fineModel}
                onChange={(e) => setFineModel(e.target.value as 'L1' | 'L2')}
                className="rounded-sm border border-line-strong bg-elevated px-1.5 py-1 text-xs text-fg"
              >
                <option value="L1">L1 时序</option>
                <option value="L2">L2 电荷</option>
              </select>
            </label>
            <label className="inline-flex items-center gap-1 text-fg-secondary">
              <span>电频</span>
              <input
                aria-label="互校电频率 Hz"
                type="number"
                min={1}
                step={10}
                value={fineHz}
                onChange={(e) => {
                  const v = parseFloat(e.target.value);
                  if (Number.isFinite(v) && v > 0) setFineHz(v);
                }}
                className="w-16 rounded-sm border border-line-strong bg-elevated px-1.5 py-1 font-mono text-xs tabular-nums text-fg"
              />
              <span className="font-mono text-[11px] text-fg-muted">Hz</span>
            </label>
            <button
              id="btn_run_three_phase_fine_check"
              type="button"
              onClick={handleRunFineCheck}
              className="inline-flex items-center gap-1 rounded-md bg-accent hover:bg-accent-hover px-2.5 py-1 text-xs font-semibold text-accent-fg transition-colors cursor-pointer whitespace-nowrap"
            >
              <Play className="w-3 h-3 fill-current" aria-hidden="true" />
              <span>运行 360° 互校</span>
            </button>
          </div>
        </div>

        {!fineState && (
          <p className="text-[11.5px] text-fg-muted leading-relaxed">
            按需触发完整 360° 电周期六管同步波形求解（标称均流），直接对所有 6 颗管的瞬时 Vds(t)×Id(t) 端口功率、管内栅阻与死区续流积分，与上方 WCCA 解析结果逐项对账（不拖慢日常批量选型）。
          </p>
        )}

        {fineState?.error && (
          <div className="rounded-md border border-rose-300 dark:border-rose-700/60 bg-rose-50 dark:bg-rose-950/35 px-3 py-2 text-xs text-rose-900 dark:text-rose-200">
            无法完成六管 360° 波形互校：{fineState.error}
          </div>
        )}

        {fineState?.result && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-fg-secondary bg-panel px-2.5 py-1.5 rounded-sm border border-line">
              <span>
                {fineState.result.corner.toUpperCase()} · {fineState.result.model} · {fineState.result.modulationMode} M={fineState.result.depth.toFixed(2)} φ={fineState.result.phaseDeg.toFixed(0)}° · fe={fineState.result.electricalHz} Hz ({fineState.result.carrierCount.toFixed(1)} 载波)
              </span>
              <span>
                原始 Vds×Id 单管均值：上管 {fmtNum(fineState.result.highPortPerMosW, 4)} W · 下管 {fmtNum(fineState.result.lowPortPerMosW, 4)} W
              </span>
            </div>

            {isStale && (
              <div className="text-[11px] text-amber-700 dark:text-amber-300">
                ▲ 工况或互校参数已变化，点击「运行 360° 互校」刷新对账表。
              </div>
            )}

            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-xs font-mono tabular-nums">
                <thead>
                  <tr className="bg-panel border-y border-line text-fg-secondary font-sans">
                    <th className="py-1.5 px-2.5 text-left font-medium">核对项目（单管均值 / 整桥合计）</th>
                    <th className="py-1.5 px-2.5 text-right font-medium">WCCA 解析 (W)</th>
                    <th className="py-1.5 px-2.5 text-right font-medium">六管 360° 积分 (W)</th>
                    <th className="py-1.5 px-2.5 text-right font-medium">差值 (W)</th>
                    <th className="py-1.5 px-2.5 text-right font-medium">相对偏差</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {fineState.result.rows.map((row) => {
                    const isBold = row.key === 'totalSingle' || row.key === 'totalInverter';
                    return (
                      <tr key={row.key} className={isBold ? 'bg-panel font-semibold text-fg' : 'text-fg-secondary'}>
                        <td className="py-1.5 px-2.5 font-sans">
                          <span>{row.label}</span>
                          {row.note && (
                            <span className="ml-1.5 text-[10.5px] text-fg-muted">({row.note})</span>
                          )}
                        </td>
                        <td className="py-1.5 px-2.5 text-right">
                          {Number.isFinite(row.wccaW) ? row.wccaW.toFixed(4) : 'N/A'}
                        </td>
                        <td className="py-1.5 px-2.5 text-right text-fg">
                          {Number.isFinite(row.waveW) ? row.waveW.toFixed(4) : 'N/A'}
                        </td>
                        <td className="py-1.5 px-2.5 text-right">
                          {Number.isFinite(row.diffW)
                            ? `${row.diffW >= 0 ? '+' : ''}${row.diffW.toFixed(4)}`
                            : '—'}
                        </td>
                        <td className="py-1.5 px-2.5 text-right text-fg-muted">
                          {row.diffPct !== null
                            ? `${row.diffPct >= 0 ? '+' : ''}${row.diffPct.toFixed(2)}%`
                            : '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {fineState.result.warnings.length > 0 && (
              <div className="space-y-0.5 text-[11px] text-fg-muted">
                {fineState.result.warnings.map((w, i) => (
                  <div key={i}>· {w}</div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
