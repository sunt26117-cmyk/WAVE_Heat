import { useMemo, useState } from 'react';
import { Calculator, ChevronDown, ChevronRight, Play } from 'lucide-react';
import type {
  GateDriveResult,
  MosfetDevice,
  OperatingConfig,
} from '../../modules/mosSelector/types';
import { formatSignedRating, isPmosDevice } from '../../modules/mosSelector/polarity';
import { usesRl } from '../../modules/mosSelector/physics/steadyRl';
import { buildSweepCurrents, evaluateDevice } from '../../modules/mosSelector/wccaEngine';
import type { WavePacket } from '../../modules/mosSelector/wavePush';
import { fmtNum, VerdictText } from './StatusText';
import { FormulaAuditSection } from './FormulaAuditSection';
import { ThreePhaseInverterSection } from './ThreePhaseInverterSection';
import { WavePushPanel } from './WavePushPanel';

interface WccaDetailTabProps {
  devices: MosfetDevice[];
  activeIdx: number;
  cfg: OperatingConfig;
  draftCfg: OperatingConfig;
  committedSweepRange: { start: number; end: number; step: number };
  isDirty: boolean;
  onRunCompute: () => void;
  onSelectActive: (idx: number) => void;
  onPushWavePacket?: (packet: WavePacket) => boolean;
  onSwitchToStatic?: () => void;
}

function formatOffCurrents(gd: GateDriveResult) {
  return [gd.iOffDelayEff, gd.iOffFiEff].map((i) => (i * 1000).toFixed(2)).join(' / ');
}

const SEGMENTS = [
  { key: 'pCond', label: '导通 P_cond', color: '#2563eb' },
  { key: 'pSw', label: '开关 P_sw', color: '#ea580c' },
  { key: 'pDead', label: '死区体二极管 P_dead', color: '#9333ea' },
  { key: 'pRr', label: '反向恢复 P_rr', color: '#dc2626' },
  { key: 'pOss', label: '输出电容 P_oss', color: '#0891b2' },
  { key: 'pGateMos', label: '管内栅极 P_gate_mos', color: '#64748b' },
] as const;

export function WccaDetailTab({
  devices,
  activeIdx,
  cfg,
  draftCfg,
  committedSweepRange,
  isDirty,
  onRunCompute,
  onSelectActive,
  onPushWavePacket,
  onSwitchToStatic,
}: WccaDetailTabProps) {
  const mos = devices[activeIdx] || devices[0];
  const [showStepSweep, setShowStepSweep] = useState(false);
  const res = useMemo(() => evaluateDevice(mos, cfg), [mos, cfg]);
  const sweepCurrents = useMemo(
    () => buildSweepCurrents(committedSweepRange.start, committedSweepRange.end, committedSweepRange.step),
    [committedSweepRange],
  );
  const stepSweepRows = useMemo(
    () => (showStepSweep ? sweepCurrents.map((I) => ({ I, r: evaluateDevice(mos, cfg, I) })) : []),
    [showStepSweep, sweepCurrents, mos, cfg],
  );
  const isStaticView = res.isPmos || cfg.topology === 'STATIC_SWITCH';

  const warnings: { level: 'err' | 'warn'; text: string }[] = [];
  if (res.error) {
    warnings.push({ level: 'err', text: res.error });
  } else if (res.max && res.derating) {
    if (res.derating.vdsStatus === 'FAIL') {
      warnings.push({ level: 'err', text: res.derating.vdsMessage });
    } else if (res.derating.vdsStatus === 'WARN') {
      warnings.push({ level: 'warn', text: res.derating.vdsMessage });
    }
    if (res.derating.vgsStatus === 'FAIL') {
      warnings.push({ level: 'err', text: res.derating.vgsMessage });
    } else if (res.derating.vgsStatus === 'WARN') {
      warnings.push({ level: 'warn', text: res.derating.vgsMessage });
    }
    if (res.derating.vgsOverdriveStatus === 'FAIL' && res.derating.vgsOverdriveMessage) {
      warnings.push({ level: 'err', text: res.derating.vgsOverdriveMessage });
    } else if (res.derating.vgsOverdriveStatus === 'WARN' && res.derating.vgsOverdriveMessage) {
      warnings.push({ level: 'warn', text: res.derating.vgsOverdriveMessage });
    }
    if (res.derating.pwmTimingStatus === 'FAIL') {
      warnings.push({ level: 'err', text: res.derating.pwmTimingMessage });
    } else if (res.derating.pwmTimingStatus === 'WARN') {
      warnings.push({ level: 'warn', text: res.derating.pwmTimingMessage });
    }
    if (res.max.feasibleMaxNote) {
      warnings.push({ level: 'warn', text: res.max.feasibleMaxNote });
    }
    if (res.hasIncompleteLossData) {
      warnings.push({
        level: 'warn',
        text: `数据不完整：当前工况适用的 ${res.missingAppliedParams.join(' / ')} 在器件规格书中缺失（已按 0 W 计入，区别于已知为 0），总功耗可能低估。`,
      });
    }
    if (res.max.kTempDerived) {
      warnings.push({
        level: 'warn',
        text: '规格书未提供 Rds(on) 温度归一化曲线，当前按经验兜底公式 (1.0045^(Tj-25)) 推算，建议在器件库补录。',
      });
    }
  }

  const maxTotalValid = Boolean(res.max && Number.isFinite(res.max.pPwmTotal) && res.max.pPwmTotal > 1e-9);

  return (
    <div className="space-y-4 min-w-0">
      {isDirty && (
        <div
          role="status"
          className="rounded-md border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-950/35 px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900 dark:text-amber-200"
        >
          <span>左侧工况参数已修改，当前详评与公式步骤仍为上次计算结果。</span>
          <button
            type="button"
            onClick={onRunCompute}
            className="inline-flex items-center gap-1 px-3 py-1 rounded-md bg-accent hover:bg-accent-hover text-accent-fg text-xs font-semibold cursor-pointer whitespace-nowrap"
          >
            <Play className="w-3 h-3 fill-current" aria-hidden="true" />
            <span>开始计算并刷新</span>
          </button>
        </div>
      )}

      {/* 器件切换与基础规格行 */}
      <section className="bg-elevated border border-line rounded-lg p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <label htmlFor="detail_mos_select" className="text-xs font-semibold text-fg-secondary whitespace-nowrap">
              当前评估 MOSFET：
            </label>
            <select
              id="detail_mos_select"
              value={activeIdx}
              onChange={(e) => onSelectActive(parseInt(e.target.value, 10) || 0)}
              className="rounded-md border border-line-strong bg-elevated px-3 py-1.5 font-mono text-xs font-semibold text-fg focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20"
            >
              {devices.map((d, i) => {
                const p = isPmosDevice(d);
                return (
                  <option key={d.meta.part_number + i} value={i}>
                    [{p ? 'P-Ch' : 'N-Ch'}] {d.meta.part_number} ({d.meta.manufacturer || '—'} · {formatSignedRating(d.meta.vds_max_V, p, 'V')})
                  </option>
                );
              })}
            </select>

            <a
              href="#formula_audit_section"
              className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:text-accent-hover hover:underline whitespace-nowrap"
            >
              <Calculator className="w-3.5 h-3.5" aria-hidden="true" />
              <span>查看计算公式与分步校核</span>
            </a>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted font-mono tabular-nums">
            <span className={res.isPmos ? 'text-accent font-semibold' : 'text-fg-secondary'}>
              {res.isPmos ? 'P-Channel' : 'N-Channel'}
            </span>
            <span aria-hidden="true">·</span>
            <span>封装 {mos.meta.package || '—'}</span>
            <span aria-hidden="true">·</span>
            <span>Vds_max {formatSignedRating(mos.meta.vds_max_V, res.isPmos, 'V')}</span>
            {mos.meta.vgs_max_V !== undefined && (
              <>
                <span aria-hidden="true">·</span>
                <span>|Vgs_max| {Math.abs(mos.meta.vgs_max_V)}V</span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span>
              Id_25°C{' '}
              {mos.meta.id_max_25C_A != null
                ? formatSignedRating(mos.meta.id_max_25C_A, res.isPmos, 'A')
                : '—'}
            </span>
            <span aria-hidden="true">·</span>
            <span>综合判定 <VerdictText status={res.overallVerdict} compact /></span>
          </div>
        </div>

        {/* WCCA L1/L2 开关波形推送至示波器主页 */}
        <WavePushPanel
          key={JSON.stringify([draftCfg.topology, draftCfg.dynoModulation, mos.meta.part_number])}
          device={mos}
          cfg={draftCfg}
          dirty={isDirty}
          onCompute={onRunCompute}
          onPushWavePacket={onPushWavePacket}
        />
      </section>

      {res.pmosStaticOnlyBlocked && (
        <div
          role="status"
          className="rounded-md border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-950/35 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900 dark:text-amber-200"
        >
          <span>
            ▲ 当前为 PMOS 器件，选型台仅支持 <strong>100% 常通/防反接直通评估</strong>，不做 PWM 开关损耗计算。下方仍展示 100% 直通功耗、导通压降 |Vds_on| 及耐压/栅压安全校验。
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

      {/* WCCA 告警条 */}
      {warnings.length > 0 && (
        <div className="space-y-2" role="status">
          {warnings.map((w, idx) => (
            <div
              key={idx}
              className={`rounded-md border px-3.5 py-2.5 text-xs leading-relaxed ${
                w.level === 'err'
                  ? 'border-rose-300 dark:border-rose-700/60 bg-rose-50 dark:bg-rose-950/35 text-rose-900 dark:text-rose-200'
                  : 'border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-950/35 text-amber-900 dark:text-amber-200'
              }`}
            >
              <span className="font-semibold mr-1.5">
                {w.level === 'err' ? '✕ 严重越界：' : '▲ 工程预警：'}
              </span>
              {w.text}
            </div>
          ))}
        </div>
      )}

      {res.error || !res.min || !res.typ || !res.max || !res.st || !res.derating ? null : (
        <>
          {res.typ.rl && (
            <section className="bg-elevated border border-line rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-line flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-fg">RL 周期稳态 · 整路负载电流</h2>
                <span className="font-mono text-xs text-accent">
                  R {cfg.loadRMilliohm} mΩ · L {cfg.loadLUh} µH · {cfg.fswKhz} kHz
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full whitespace-nowrap text-xs text-right tabular-nums">
                  <thead className="bg-panel border-b border-line text-fg-secondary">
                    <tr>
                      {['工况', '指令 D', '谷值 A', '平均 A', '峰值 A', '纹波 p-p A', 'RMS A', '状态'].map((h) => (
                        <th className="px-3 py-2 font-medium" key={h}>
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line font-mono">
                    {[res.min, res.typ, res.max].map((ch) => {
                      const rl = ch.rl!;
                      return (
                        <tr
                          className={
                            ch.channel === 'typ'
                              ? 'bg-accent/10 font-semibold text-fg'
                              : 'text-fg-secondary'
                          }
                          key={ch.channel}
                        >
                          <td className="px-3 py-2 capitalize">{ch.channel}</td>
                          <td className="px-3">{ch.dutyUsedPct.toFixed(2)}%</td>
                          {[rl.valleyA, rl.averageA, rl.peakA, rl.peakA - rl.valleyA, rl.rmsA].map((v, i) => (
                            <td className="px-3" key={i}>
                              {fmtNum(v, 3)}
                            </td>
                          ))}
                          <td className="px-3 font-sans">
                            {ch.pwmTimingStatus === 'FAIL'
                              ? '时序无效'
                              : !ch.hasPwmEdges
                                ? '静态'
                                : rl.idleS > 0
                                  ? '断续'
                                  : '连续'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <p className="px-4 py-2 text-[11.5px] text-fg-muted border-t border-line bg-panel/60">
                按理想 PWM 窗口求解，R、L 固定。开通取谷值，关断取峰值。并联按整路电流分摊，100% 直通按同一负载重新求流。Min / Max 按损耗选择占空比。
              </p>
            </section>
          )}
          {/* 3 核心功耗 KPI 卡片（Min / Typ / Max 全三值展示） */}
          <section className="bg-elevated border border-line rounded-lg p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2">
              <h2 className="text-sm font-semibold text-fg">
                {isStaticView
                  ? `直通导通三值边界：Min / Typ / Max（单管${cfg.parallelCount > 1 ? ` · 共 ${cfg.parallelCount} 颗并联` : ''}）`
                  : `核心功耗三值边界：Min / Typ / Max（单管${cfg.parallelCount > 1 ? ` · 共 ${cfg.parallelCount} 颗并联` : ''}）`}
              </h2>
              <span className="text-xs font-mono text-fg-muted tabular-nums">
                {res.isPmos
                  ? `PMOS 100% 直通 · Rds(on)@${cfg.tj.max}°C = ${fmtNum(res.max.rdsOhm * 1000, 2)} mΩ`
                  : `FOM(Rds×Qg) = ${fmtNum(res.fomQg, 1)} mΩ·nC`}
              </span>
            </div>

            {isStaticView ? (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div className="rounded-md border border-line bg-well/75 p-3.5">
                  <div className="text-[11.5px] text-fg-muted">单管 100% 直通导通功耗 (Min / Typ / Max)</div>
                  <div className="mt-1 font-mono text-base xl:text-lg font-bold tabular-nums text-fg">
                    <span className="text-emerald-700 dark:text-emerald-400">{fmtNum(res.min.pBypass, 2)}</span>
                    <span className="text-fg-muted mx-1">/</span>
                    <span>{fmtNum(res.typ.pBypass, 2)}</span>
                    <span className="text-fg-muted mx-1">/</span>
                    <span className="text-rose-700 dark:text-rose-400">{fmtNum(res.max.pBypass, 2)}</span>
                    <span className="text-xs font-normal text-fg-muted ml-1">W</span>
                  </div>
                  <div className="mt-1 text-[11px] text-fg-muted font-mono tabular-nums">
                    {cfg.parallelCount > 1
                      ? `并联标称整路 Max ${fmtNum(res.max.pBypassCluster, 2)} W（单管含 ×${cfg.parallelImbalance} 偏流）`
                      : `Tj ${cfg.tj.min}/${cfg.tj.typ}/${cfg.tj.max}°C · I ${cfg.iload.min}/${cfg.iload.typ}/${cfg.iload.max}A`}
                  </div>
                </div>

                <div className="rounded-md border border-line bg-well/75 p-3.5">
                  <div className="text-[11.5px] text-fg-muted">稳态导通压降 |Vds_on| (Min / Typ / Max)</div>
                  <div className="mt-1 font-mono text-base xl:text-lg font-bold tabular-nums text-fg">
                    <span className="text-emerald-700 dark:text-emerald-400">{fmtNum(res.min.vdsOnDropV, 3)}</span>
                    <span className="text-fg-muted mx-1">/</span>
                    <span>{fmtNum(res.typ.vdsOnDropV, 3)}</span>
                    <span className="text-fg-muted mx-1">/</span>
                    <span className="text-rose-700 dark:text-rose-400">{fmtNum(res.max.vdsOnDropV, 3)}</span>
                    <span className="text-xs font-normal text-fg-muted ml-1">V</span>
                  </div>
                  <div className="mt-1 text-[11px] text-fg-muted font-mono tabular-nums">
                    Rds(on) {fmtNum(res.min.rdsOhm * 1000, 2)} / {fmtNum(res.typ.rdsOhm * 1000, 2)} / {fmtNum(res.max.rdsOhm * 1000, 2)} mΩ
                  </div>
                </div>

                <div className="rounded-md border border-line bg-well/75 p-3.5">
                  <div className="text-[11.5px] text-fg-muted">生效栅极驱动 |Vgs_eff| (最劣低 / Typ / 高)</div>
                  <div className="mt-1 font-mono text-base xl:text-lg font-bold tabular-nums text-fg">
                    <span className={res.derating.vgsStatus === 'FAIL' ? 'text-rose-700 dark:text-rose-400' : 'text-fg'}>
                      {fmtNum(res.max.gd.vgsEff, 2)}
                    </span>
                    <span className="text-fg-muted mx-1">/</span>
                    <span>{fmtNum(res.typ.gd.vgsEff, 2)}</span>
                    <span className="text-fg-muted mx-1">/</span>
                    <span>{fmtNum(res.min.gd.vgsEff, 2)}</span>
                    <span className="text-xs font-normal text-fg-muted ml-1">V</span>
                  </div>
                  <div className="mt-1 text-[11px] text-fg-muted truncate" title={res.max.gd.vgsSourceNote}>
                    {res.max.gd.vgsSourceNote || '手动输入 |Vgs|'}
                  </div>
                </div>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div className="rounded-md border border-line bg-well/75 p-3.5">
                    <div className="text-[11.5px] text-fg-muted">单管 PWM 稳态总功耗 (Min / Typ / Max)</div>
                    <div className="mt-1 font-mono text-base xl:text-lg font-bold tabular-nums text-fg">
                      <span className="text-emerald-700 dark:text-emerald-400">{fmtNum(res.min.pPwmTotal, 2)}</span>
                      <span className="text-fg-muted mx-1">/</span>
                      <span>{fmtNum(res.typ.pPwmTotal, 2)}</span>
                      <span className="text-fg-muted mx-1">/</span>
                      <span className="text-rose-700 dark:text-rose-400">{fmtNum(res.max.pPwmTotal, 2)}</span>
                      <span className="text-xs font-normal text-fg-muted ml-1">W</span>
                    </div>
                    <div className="mt-1 text-[11px] text-fg-muted font-mono tabular-nums">
                      {res.max.feasibleMaxPowerW !== null && !Number.isFinite(res.max.pPwmTotal)
                        ? `可行工况最大 ${fmtNum(res.max.feasibleMaxPowerW, 3)} W (@D=${fmtNum(res.max.feasibleMaxDutyPct, 1)}%)`
                        : cfg.parallelCount > 1
                          ? `并联标称整路 Max ${fmtNum(res.max.pPwmCluster, 2)} W（单管含 ×${cfg.parallelImbalance} 偏流）`
                          : `Tj ${cfg.tj.min}/${cfg.tj.typ}/${cfg.tj.max}°C · I ${cfg.iload.min}/${cfg.iload.typ}/${cfg.iload.max}A`}
                    </div>
                  </div>

                  <div className="rounded-md border border-line bg-well/75 p-3.5">
                    <div className="text-[11.5px] text-fg-muted">单管 100% 直通/常通功耗 (Min / Typ / Max)</div>
                    <div className="mt-1 font-mono text-base xl:text-lg font-bold tabular-nums text-fg">
                      <span className="text-emerald-700 dark:text-emerald-400">{fmtNum(res.min.pBypass, 2)}</span>
                      <span className="text-fg-muted mx-1">/</span>
                      <span>{fmtNum(res.typ.pBypass, 2)}</span>
                      <span className="text-fg-muted mx-1">/</span>
                      <span className="text-rose-700 dark:text-rose-400">{fmtNum(res.max.pBypass, 2)}</span>
                      <span className="text-xs font-normal text-fg-muted ml-1">W</span>
                    </div>
                    <div className="mt-1 text-[11px] text-fg-muted font-mono tabular-nums">
                      {cfg.parallelCount > 1
                        ? `并联标称整路直通 Max ${fmtNum(res.max.pBypassCluster, 2)} W · D=100%, fsw=0`
                        : 'D=100%, fsw=0, 纯 I²·Rds(on) 导通发热'}
                    </div>
                  </div>

                  <div className="rounded-md border border-line bg-well/75 p-3.5">
                    <div className="text-[11.5px] text-fg-muted">预驱总栅极驱动功耗 (Min / Typ / Max)</div>
                    <div className="mt-1 font-mono text-base xl:text-lg font-bold tabular-nums text-fg">
                      <span className="text-fg-secondary">{fmtNum(res.min.pGateCluster, 3)}</span>
                      <span className="text-fg-muted mx-1">/</span>
                      <span>{fmtNum(res.typ.pGateCluster, 3)}</span>
                      <span className="text-fg-muted mx-1">/</span>
                      <span>{fmtNum(res.max.pGateCluster, 3)}</span>
                      <span className="text-xs font-normal text-fg-muted ml-1">W</span>
                    </div>
                    <div className="mt-1 text-[11px] text-fg-muted">
                      {cfg.driveMode === 'CC'
                        ? 'Qg·Vgs·f 估算，不含 VCP 供电损耗'
                        : '用于评估预驱 IC 供电与温升（非 MOS 结内全额）'}
                    </div>
                  </div>
                </div>

                {/* 堆叠占比条 */}
                <div>
                  <div className="text-xs font-medium text-fg-secondary mb-1.5">
                    PWM 稳态 Max 损耗分项占比
                  </div>
                  {maxTotalValid ? (
                    <>
                      <div className="flex h-5 rounded-xs overflow-hidden bg-well border border-line">
                        {SEGMENTS.map((seg) => {
                          const val = res.max!.parts[seg.key];
                          const pct = Number.isFinite(val)
                            ? (val / Math.max(1e-9, res.max!.pPwmTotal)) * 100
                            : 0;
                          if (pct <= 0.1) return null;
                          return (
                            <div
                              key={seg.key}
                              style={{ width: `${pct.toFixed(2)}%`, backgroundColor: seg.color }}
                              title={`${seg.label}: ${fmtNum(val, 3)} W (${pct.toFixed(1)}%)`}
                              className="h-full"
                            />
                          );
                        })}
                      </div>
                      <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-[11.5px] text-fg-secondary">
                        {SEGMENTS.map((seg) => {
                          const val = res.max!.parts[seg.key];
                          const pct = Number.isFinite(val)
                            ? (val / Math.max(1e-9, res.max!.pPwmTotal)) * 100
                            : 0;
                          return (
                            <span key={seg.key} className="inline-flex items-center gap-1.5 font-mono tabular-nums">
                              <span
                                className="w-2.5 h-2.5 rounded-xs inline-block"
                                style={{ backgroundColor: seg.color }}
                                aria-hidden="true"
                              />
                              <span className="font-sans">{seg.label}</span>
                              <span className="text-fg-muted">{pct.toFixed(1)}%</span>
                            </span>
                          );
                        })}
                      </div>
                    </>
                  ) : (
                    <div className="rounded-md border border-rose-200 dark:border-rose-800/60 bg-rose-50 dark:bg-rose-950/35 px-3 py-2 text-xs text-rose-800 dark:text-rose-300">
                      Max 通道 PWM 总功耗无效（N/A）：{res.max.pwmTimingMessage}
                    </div>
                  )}
                </div>
                {/* 半桥双边有效时序与死区限幅说明 */}
                {cfg.topology === 'HALF_BRIDGE_SYNC' && res.max.effectiveDeadNs !== undefined && (
                  <div className="rounded-md border border-line bg-well/60 p-3 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-fg">
                        半桥对称死区与上下管有效导通时序（Typ / Max 通道）
                      </span>
                      <span className="text-[11px] font-mono tabular-nums text-fg-muted">
                        D_hs + D_ls + D_dead ={' '}
                        {fmtNum(
                          (res.typ.hsDutyEffPct ?? 0) +
                            (res.typ.lsDutyEffPct ?? 0) +
                            res.typ.deadDutyPct,
                          1,
                        )}
                        %
                      </span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-2 text-[11.5px] font-mono tabular-nums">
                      <div className="rounded-sm border border-line bg-elevated/80 px-2.5 py-2">
                        <div className="font-sans text-[11px] text-fg-muted">设定死区 / 上限 / 实际</div>
                        <div className="mt-0.5 text-fg font-semibold">
                          {fmtNum((res.typ.requestedDeadNs ?? res.typ.tdeadUsedNs) / 1000, 2)} /{' '}
                          {fmtNum((res.typ.maxDeadNs ?? 0) / 1000, 2)} /{' '}
                          <span className={res.typ.deadClamped ? 'text-amber-700 dark:text-amber-300' : 'text-fg'}>
                            {fmtNum((res.typ.effectiveDeadNs ?? res.typ.tdeadUsedNs) / 1000, 2)} µs
                          </span>
                        </div>
                        <div className="font-sans text-[10.5px] text-fg-muted mt-0.5">
                          Max 通道实际 {fmtNum((res.max.effectiveDeadNs ?? res.max.tdeadUsedNs) / 1000, 2)} µs
                          {res.max.deadClamped ? '（已限幅）' : ''}
                        </div>
                      </div>

                      <div className="rounded-sm border border-line bg-elevated/80 px-2.5 py-2">
                        <div className="font-sans text-[11px] text-fg-muted">高边有效导通 (Typ / Max)</div>
                        <div className="mt-0.5 text-fg font-semibold">
                          {fmtNum(res.typ.hsDutyEffPct ?? 0, 1)}% / {fmtNum(res.max.hsDutyEffPct ?? 0, 1)}%
                        </div>
                        <div className="font-sans text-[10.5px] text-fg-muted mt-0.5">
                          {fmtNum((res.typ.hsOnNs ?? 0) / 1000, 2)} µs ·{' '}
                          {res.typ.hsHasPwmEdges ? 'PWM 开关' : res.typ.hsDutyEffPct === 100 ? '常通' : '无开关沿'}
                        </div>
                      </div>

                      <div className="rounded-sm border border-line bg-elevated/80 px-2.5 py-2">
                        <div className="font-sans text-[11px] text-fg-muted">低边有效导通 (Typ / Max)</div>
                        <div className="mt-0.5 text-fg font-semibold">
                          {fmtNum(res.typ.lsDutyEffPct ?? 0, 1)}% / {fmtNum(res.max.lsDutyEffPct ?? 0, 1)}%
                        </div>
                        <div className="font-sans text-[10.5px] text-fg-muted mt-0.5">
                          {fmtNum((res.typ.lsOnNs ?? 0) / 1000, 2)} µs ·{' '}
                          {res.typ.lsHasPwmEdges ? 'PWM 开关' : res.typ.lsDutyEffPct === 100 ? '常通' : '无开关沿'}
                        </div>
                      </div>

                      <div className="rounded-sm border border-line bg-elevated/80 px-2.5 py-2">
                        <div className="font-sans text-[11px] text-fg-muted">双管关闭死区占比 (Typ / Max)</div>
                        <div className="mt-0.5 text-fg font-semibold">
                          {fmtNum(res.typ.deadDutyPct, 1)}% / {fmtNum(res.max.deadDutyPct, 1)}%
                        </div>
                        <div className="font-sans text-[10.5px] text-fg-muted mt-0.5">
                          单侧吞脉冲时对侧保持 PWM，低边体二极管续流
                        </div>
                      </div>
                    </div>

                    {(res.typ.deadClamped || res.max.deadClamped) && (
                      <div className="rounded-sm border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-950/35 px-2.5 py-1.5 text-[11.5px] text-amber-900 dark:text-amber-200 leading-relaxed">
                        <span className="font-semibold">死区已自动限幅：</span>
                        设定死区（Typ {fmtNum((res.typ.requestedDeadNs ?? 0) / 1000, 2)} µs / Max{' '}
                        {fmtNum((res.max.requestedDeadNs ?? 0) / 1000, 2)} µs）超出当前占空比下最大允许单边死区
                        min(D, 1−D)·T（Typ {fmtNum((res.typ.maxDeadNs ?? 0) / 1000, 2)} µs / Max{' '}
                        {fmtNum((res.max.maxDeadNs ?? 0) / 1000, 2)} µs），已按限幅后死区计算（保留原始输入值）。
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </section>

          {/* 三相逆变器 6 开关位置整桥总功耗 + 按需 360° 精细波形互校 */}
          <ThreePhaseInverterSection mos={mos} cfg={cfg} res={res} />

          {/* 功耗分项明细表（含 Min / Typ / Max 三通道与 P_sw 电压沿/电流沿拆项） */}
          <section className="bg-elevated border border-line rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-line flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-fg">
                {isStaticView
                  ? '直通导通损耗与关键中间量明细（单管基准 · Min / Typ / Max）'
                  : '功耗分项与关键中间量明细（单管基准 · Min / Typ / Max）'}
              </h2>
              <span className="text-[11px] text-fg-muted">
                {isStaticView
                  ? '纯直通导通评估（D=100%, fsw=0），损耗按正幅值核算'
                  : 'P_sw 已拆分米勒电压沿与电流沿及对应切换时间，便于与手算 tr / tf 逐项对照'}
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="bg-panel border-b border-line text-fg-secondary">
                    <th className="py-2 px-3 text-left font-semibold whitespace-nowrap">损耗分量 / 关键中间量</th>
                    <th className="py-2 px-2.5 text-right font-semibold whitespace-nowrap">{isStaticView ? 'Min' : 'PWM Min'}</th>
                    <th className="py-2 px-2.5 text-right font-semibold whitespace-nowrap">{isStaticView ? 'Typ' : 'PWM Typ'}</th>
                    <th className="py-2 px-2.5 text-right font-semibold whitespace-nowrap">{isStaticView ? 'Max (WCCA)' : 'PWM Max (WCCA)'}</th>
                    <th className="py-2 px-2.5 text-right font-semibold whitespace-nowrap">Max 占比</th>
                    <th className="py-2 px-2.5 text-right font-semibold whitespace-nowrap">对应时间 / 直通参考</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line font-mono tabular-nums">
                  {(
                    (isStaticView
                      ? [
                          {
                            label: '100% 直通导通损耗 P_bypass (W)',
                            vMin: res.min.pBypass,
                            vTyp: res.typ.pBypass,
                            vMax: res.max.pBypass,
                            vRef: `I²·Rds(on) · 单管电流 ${fmtNum(res.max.iPerMosLoad, 2)} A`,
                            isTotal: true,
                          },
                          {
                            label: '等效 Rds(on)(|Vgs|,Tj) (mΩ)',
                            vMin: res.min.rdsOhm * 1000,
                            vTyp: res.typ.rdsOhm * 1000,
                            vMax: res.max.rdsOhm * 1000,
                            vRef: `25°C归算 ${fmtNum(res.max.rds25mOhm, 2)} mΩ`,
                            isMeta: true,
                          },
                          {
                            label: '导通压降 |Vds_on| = Id·Rds(on) (V)',
                            vMin: res.min.vdsOnDropV,
                            vTyp: res.typ.vdsOnDropV,
                            vMax: res.max.vdsOnDropV,
                            vRef: res.isPmos ? '示波器负极性显示为 -|Vds_on|' : '单管导通压降',
                            isMeta: true,
                          },
                          {
                            label: '生效栅极驱动 |Vgs_eff| (V)',
                            vMin: res.min.gd.vgsEff,
                            vTyp: res.typ.gd.vgsEff,
                            vMax: res.max.gd.vgsEff,
                            vRef: cfg.vgsDriveMode === 'VBUS_CLAMP' ? '随 Vbus 钳位联动' : '手动设定 |Vgs|',
                            isMeta: true,
                          },
                        ]
                      : [
                          {
                            label: '导通损耗 P_cond (W)',
                            vMin: res.min.parts.pCond,
                            vTyp: res.typ.parts.pCond,
                            vMax: res.max.parts.pCond,
                            vRef: `直通 ${fmtNum(res.min.pBypass, 2)} / ${fmtNum(res.typ.pBypass, 2)} / ${fmtNum(res.max.pBypass, 2)}`,
                          },
                          {
                            label: '开关交叠损耗合计 P_sw (W)',
                            vMin: res.min.parts.pSw,
                            vTyp: res.typ.parts.pSw,
                            vMax: res.max.parts.pSw,
                            vRef: `t_on/t_off ${fmtNum(res.max.tOnNs, 1)}/${fmtNum(res.max.tOffNs, 1)} ns`,
                          },
                          {
                            label: '├─ 米勒电压沿损耗 P_sw,V (W)',
                            vMin: res.min.parts.pSwVoltage,
                            vTyp: res.typ.parts.pSwVoltage,
                            vMax: res.max.parts.pSwVoltage,
                            vRef: `t_fv/t_rv ${fmtNum(res.max.tFvNs, 1)}/${fmtNum(res.max.tRvNs, 1)} ns`,
                            isSub: true,
                          },
                          {
                            label: '└─ 电流切换沿损耗 P_sw,I (W)',
                            vMin: res.min.parts.pSwCurrent,
                            vTyp: res.typ.parts.pSwCurrent,
                            vMax: res.max.parts.pSwCurrent,
                            vRef: `t_ri/t_fi ${fmtNum(res.max.tRiNs, 1)}/${fmtNum(res.max.tFiNs, 1)} ns`,
                            isSub: true,
                          },
                          {
                            label: '死区体二极管损耗 P_dead (W)',
                            vMin: res.min.parts.pDead,
                            vTyp: res.typ.parts.pDead,
                            vMax: res.max.parts.pDead,
                            vRef: `D_dead(Max) ${fmtNum(res.max.deadDutyPct, 2)}%`,
                          },
                          {
                            label: '反向恢复损耗 P_rr (W)',
                            vMin: res.min.parts.pRr,
                            vTyp: res.typ.parts.pRr,
                            vMax: res.max.parts.pRr,
                            vRef: res.max.missingAppliedParams.includes('Qrr') ? '缺失未计入' : '0 (直通)',
                            warnBadge: res.max.missingAppliedParams.includes('Qrr') ? 'Qrr 缺失未计入' : undefined,
                          },
                          {
                            label: '输出电容损耗 P_oss (W)',
                            vMin: res.min.parts.pOss,
                            vTyp: res.typ.parts.pOss,
                            vMax: res.max.parts.pOss,
                            vRef: res.max.missingAppliedParams.includes('Qoss') ? '缺失未计入' : '0 (直通)',
                            warnBadge: res.max.missingAppliedParams.includes('Qoss') ? 'Qoss 缺失未计入' : undefined,
                          },
                          {
                            label: '管内栅极损耗 P_gate_mos (W)',
                            vMin: res.min.parts.pGateMos,
                            vTyp: res.typ.parts.pGateMos,
                            vMax: res.max.parts.pGateMos,
                            vRef: '0 (直通)',
                          },
                          {
                            label: '单管总发热功耗 P_total (W)',
                            vMin: res.min.pPwmTotal,
                            vTyp: res.typ.pPwmTotal,
                            vMax: res.max.pPwmTotal,
                            vRef: `直通 ${fmtNum(res.min.pBypass, 2)} / ${fmtNum(res.typ.pBypass, 2)} / ${fmtNum(res.max.pBypass, 2)}`,
                            isTotal: true,
                          },
                          {
                            label: '等效 Rds(on)(Vgs,Tj) (mΩ)',
                            vMin: res.min.rdsOhm * 1000,
                            vTyp: res.typ.rdsOhm * 1000,
                            vMax: res.max.rdsOhm * 1000,
                            vRef: `25°C归算 ${fmtNum(res.max.rds25mOhm, 2)} mΩ`,
                            isMeta: true,
                          },
                          {
                            label: '四段切换时间 t_ri / t_fv / t_rv / t_fi (ns)',
                            vMin: `${fmtNum(res.min.tRiNs, 1)} / ${fmtNum(res.min.tFvNs, 1)} / ${fmtNum(res.min.tRvNs, 1)} / ${fmtNum(res.min.tFiNs, 1)}`,
                            vTyp: `${fmtNum(res.typ.tRiNs, 1)} / ${fmtNum(res.typ.tFvNs, 1)} / ${fmtNum(res.typ.tRvNs, 1)} / ${fmtNum(res.typ.tFiNs, 1)}`,
                            vMax: `${fmtNum(res.max.tRiNs, 1)} / ${fmtNum(res.max.tFvNs, 1)} / ${fmtNum(res.max.tRvNs, 1)} / ${fmtNum(res.max.tFiNs, 1)}`,
                            vRef: '对照手算 tr / tf',
                            isMeta: true,
                          },
                          {
                            label: '栅极延时 td_on / td_off (ns)',
                            vMin: `${fmtNum(res.min.tDelayOnNs, 1)} / ${fmtNum(res.min.tDelayOffNs, 1)}`,
                            vTyp: `${fmtNum(res.typ.tDelayOnNs, 1)} / ${fmtNum(res.typ.tDelayOffNs, 1)}`,
                            vMax: `${fmtNum(res.max.tDelayOnNs, 1)} / ${fmtNum(res.max.tDelayOffNs, 1)}`,
                            vRef: '计入脉宽时间预算',
                            isMeta: true,
                          },
                          {
                            label: '米勒平台 Ig_on / Ig_off (mA)',
                            vMin: `${(res.min.gd.iOnEff * 1000).toFixed(2)} / ${(res.min.gd.iOffEff * 1000).toFixed(2)}`,
                            vTyp: `${(res.typ.gd.iOnEff * 1000).toFixed(2)} / ${(res.typ.gd.iOffEff * 1000).toFixed(2)}`,
                            vMax: `${(res.max.gd.iOnEff * 1000).toFixed(2)} / ${(res.max.gd.iOffEff * 1000).toFixed(2)}`,
                            vRef: '米勒平台有效电流',
                            isMeta: true,
                          },
                          {
                            label: '关断等效电流 延时 / Id 下降 (mA)',
                            vMin: formatOffCurrents(res.min.gd),
                            vTyp: formatOffCurrents(res.typ.gd),
                            vMax: formatOffCurrents(res.max.gd),
                            vRef: '按分段电荷与时间折算',
                            isMeta: true,
                          },
                        ]) as {
                      label: string;
                      vMin: number | string;
                      vTyp: number | string;
                      vMax: number | string;
                      vRef: string;
                      isTotal?: boolean;
                      isMeta?: boolean;
                      isSub?: boolean;
                      warnBadge?: string;
                    }[]
                  ).map((row, idx) => {
                    const tot = isStaticView ? res.max!.pBypass : res.max!.pPwmTotal;
                    const pct =
                      !row.isMeta &&
                      typeof row.vMax === 'number' &&
                      Number.isFinite(row.vMax) &&
                      Number.isFinite(tot) &&
                      tot > 1e-9
                        ? `${((row.vMax / tot) * 100).toFixed(1)}%`
                        : '—';
                    return (
                      <tr
                        key={idx}
                        className={
                          row.isTotal
                            ? 'bg-panel font-semibold text-fg'
                            : row.isSub
                              ? 'bg-orange-50/40 dark:bg-orange-950/25 text-fg-secondary'
                              : row.warnBadge
                                ? 'bg-amber-50 dark:bg-amber-950/35/80 dark:bg-amber-950/30 text-fg'
                                : 'text-fg'
                        }
                      >
                        <td className={`py-2 px-3 text-left font-sans ${row.isSub ? 'pl-6 text-[11.5px] text-fg-secondary' : ''}`}>
                          <span>{row.label}</span>
                          {row.warnBadge && (
                            <span className="ml-1.5 text-[10.5px] font-medium text-amber-800 dark:text-amber-300 bg-amber-100 dark:bg-amber-900/45 border border-amber-300 dark:border-amber-700/60 px-1.5 py-0.5 rounded-xs">
                              {row.warnBadge}
                            </span>
                          )}
                        </td>
                        <td className="py-2 px-2.5 text-right text-emerald-800 dark:text-emerald-300">
                          {typeof row.vMin === 'number' ? fmtNum(row.vMin, 3) : row.vMin}
                        </td>
                        <td className="py-2 px-2.5 text-right">
                          {typeof row.vTyp === 'number' ? fmtNum(row.vTyp, 3) : row.vTyp}
                        </td>
                        <td className={`py-2 px-2.5 text-right ${row.isTotal ? 'text-rose-700 dark:text-rose-400' : ''}`}>
                          {typeof row.vMax === 'number' ? fmtNum(row.vMax, 3) : row.vMax}
                        </td>
                        <td className="py-2 px-2.5 text-right text-fg-muted">{pct}</td>
                        <td className="py-2 px-2.5 text-right text-fg-secondary text-[11px]">{row.vRef}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="px-4 py-2.5 bg-panel border-t border-line text-xs text-fg-secondary font-mono">
              {isStaticView
                ? `Max 最劣栅极驱动来源：${res.max.gd.vgsSourceNote || `手动 |Vgs|_min = ${res.max.gd.vgsEff.toFixed(2)} V`}`
                : cfg.driveMode === 'CC'
                  ? `Max · ${cfg.parallelCount > 1 ? ((res.max.gd.parallelGateDriveMode ?? 'SHARED_DRIVER') === 'SHARED_DRIVER' ? `并联 ${cfg.parallelCount} 颗共用驱动 (÷${cfg.parallelCount}) · ` : `并联 ${cfg.parallelCount} 颗独立驱动 · `) : ''}VCP 恒流充电 ${fmtNum(res.max.gd.iOnEff * 1000, 2)} mA · 放电 Rg = ${fmtNum(res.max.gd.rTotOff, 3)} Ω，Vgs 低于 ${fmtNum((res.max.gd.sinkLimitA ?? 0) * res.max.gd.rTotOff, 3)} V 后按 Vgs/Rg 放电 · 平台 ${fmtNum(res.max.gd.iOffEff * 1000, 2)} mA（${res.max.gd.clampedOff ? '电阻限流' : '恒流'}）`
                  : `${cfg.parallelCount > 1 ? ((res.max.gd.parallelGateDriveMode ?? 'SHARED_DRIVER') === 'SHARED_DRIVER' ? `并联 ${cfg.parallelCount} 颗共用预驱 (Rdrv×${cfg.parallelCount}) · ` : `并联 ${cfg.parallelCount} 颗独立预驱 · `) : ''}电阻驱动总环路阻值 (Max通道)：Rtot_on = ${res.max.gd.rTotOn.toFixed(2)} Ω · Rtot_off = ${res.max.gd.rTotOff.toFixed(2)} Ω`}
            </div>
          </section>

          {/* 桥臂直通 WCCA 安全校验 + 车规耐压降额校验 + 栅压欠驱/过驱校验 */}
          <section className="bg-elevated border border-line rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-line flex items-center justify-between">
              <h2 className="text-sm font-semibold text-fg">
                {isStaticView
                  ? '车规 12V 稳态耐压降额、冷启动欠驱与栅压 |Vgs_max| 安全边界校验'
                  : '桥臂上下管直通 WCCA、PWM 脉宽时序与车规 12V 安全边界校验'}
              </h2>
              <VerdictText status={res.overallVerdict} />
            </div>

            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="bg-panel border-b border-line text-fg-secondary">
                    <th className="py-2 px-3 text-left font-semibold">校验项目</th>
                    <th className="py-2 px-3 text-right font-semibold">最劣计算值</th>
                    <th className="py-2 px-3 text-right font-semibold">安全边界 / 阈值</th>
                    <th className="py-2 px-3 text-right font-semibold">裕量 Margin</th>
                    <th className="py-2 px-3 text-center font-semibold">结论</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  <tr>
                    <td className="py-2.5 px-3">
                      <div className="font-semibold text-fg">1. 车规 12V 稳态耐压降额校验</div>
                      <div className="text-[11px] text-fg-muted">
                        稳态 Vbus_max ({cfg.vbus.max}V) 对比 {(cfg.vdsDeratingFactor * 100).toFixed(0)}% × |Vds_max| ({formatSignedRating(mos.meta.vds_max_V, res.isPmos, 'V')})
                      </div>
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">{cfg.vbus.max.toFixed(1)} V</td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      ≤ {res.derating.vdsAllowedV.toFixed(1)} V
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums">
                      {(res.derating.vdsAllowedV - cfg.vbus.max).toFixed(1)} V
                    </td>
                    <td className="py-2.5 px-3 text-center">
                      <VerdictText status={res.derating.vdsStatus} compact />
                    </td>
                  </tr>

                  <tr>
                    <td className="py-2.5 px-3">
                      <div className="font-semibold text-fg">2. 栅极驱动欠驱裕量校验（冷启动 / 最劣低栅压）</div>
                      <div className="text-[11px] text-fg-muted">
                        {res.max.gd.vgsSourceNote || `WCCA 最低 |Vgs|_min (${res.max.gd.vgsEff.toFixed(2)}V)`} 对比最劣米勒平台 |Vpl|_max（防欠驱进入线性区）
                      </div>
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      |Vgs|_min = {res.max.gd.vgsEff.toFixed(2)} V
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      |Vpl|_max = {res.max.gd.vplCheck.toFixed(2)} V
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums">
                      {(res.max.gd.vgsEff - res.max.gd.vplCheck).toFixed(2)} V
                    </td>
                    <td className="py-2.5 px-3 text-center">
                      <VerdictText status={res.derating.vgsStatus} compact />
                    </td>
                  </tr>

                  <tr>
                    <td className="py-2.5 px-3">
                      <div className="font-semibold text-fg">3. 栅极最大耐压 |Vgs_max| 过驱安全校验</div>
                      <div className="text-[11px] text-fg-muted">
                        {res.derating.vgsOverdriveMessage ?? '未录入 |Vgs_max|，跳过栅极耐压校核'}
                      </div>
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      |Vgs|_peak = {(res.derating.vgsPeakAppliedV ?? res.min.gd.vgsEff).toFixed(2)} V
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      {res.derating.vgsMaxRatingV != null
                        ? `≤ ${res.derating.vgsMaxRatingV.toFixed(1)} V`
                        : '未录入'}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums">
                      {res.derating.vgsMaxRatingV != null
                        ? `${(res.derating.vgsMaxRatingV - (res.derating.vgsPeakAppliedV ?? res.min.gd.vgsEff)).toFixed(2)} V`
                        : '—'}
                    </td>
                    <td className="py-2.5 px-3 text-center">
                      <VerdictText status={res.derating.vgsOverdriveStatus ?? 'N/A'} compact />
                    </td>
                  </tr>

                  <tr>
                    <td className="py-2.5 px-3">
                      <div className="font-semibold text-fg">4. PWM 有效脉宽与开关时序可行性校验</div>
                      <div className="text-[11px] text-fg-muted">
                        {res.pmosStaticOnlyBlocked
                          ? 'PMOS 仅支持 100% 直通评估，不做 PWM 开关时序校验'
                          : res.derating.pwmTimingMessage}
                      </div>
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      {res.max.hasPwmEdges
                        ? `${fmtNum(res.max.tOnBudgetNs / 1000, 2)} / ${fmtNum(res.max.tOffBudgetNs / 1000, 2)} µs`
                        : '—'}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      {res.max.hasPwmEdges
                        ? `窗 ${fmtNum(res.max.onWindowNs / 1000, 2)} / ${fmtNum(res.max.offWindowNs / 1000, 2)} µs`
                        : '静态/无开关沿'}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums whitespace-nowrap">
                      {res.max.hasPwmEdges && Number.isFinite(res.max.tOnBudgetNs) && Number.isFinite(res.max.tOffBudgetNs)
                        ? (() => {
                            const mNs = Math.min(
                              res.max.onWindowNs - res.max.tOnBudgetNs,
                              res.max.offWindowNs - res.max.tOffBudgetNs,
                            );
                            if (res.derating.pwmTimingStatus === 'FAIL' && mNs >= 0) {
                              const isShootThroughFail = res.derating.pwmTimingMessage.includes('硬直通');
                              return (
                                <span className="text-rose-700 dark:text-rose-400">
                                  {isShootThroughFail ? '< 0 µs (硬直通)' : '< 0 µs (含窄脉宽)'}
                                </span>
                              );
                            }
                            return (
                              <span className={mNs < 0 ? 'text-rose-700 dark:text-rose-400' : ''}>
                                {fmtNum(mNs / 1000, 2)} µs
                              </span>
                            );
                          })()
                        : '—'}
                    </td>
                    <td className="py-2.5 px-3 text-center">
                      <VerdictText status={res.derating.pwmTimingStatus} compact />
                    </td>
                  </tr>

                  {res.st.applicable ? (
                    <>
                      <tr>
                        <td className="py-2.5 px-3">
                          <div className="font-semibold text-fg">5. 时序硬直通校验（电荷法修正 td_off）</div>
                          <div className="text-[11px] text-fg-muted font-mono">
                            td_off_calc={fmtNum(res.st.tdOffCalcNs, 1)}ns → t_off_max={fmtNum(res.st.tOffMaxNs, 1)}ns, t_on_min={fmtNum(res.st.tOnMinNs, 1)}ns
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                          {fmtNum(res.st.tOffMaxNs - res.st.tOnMinNs, 1)} ns
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                          t_dead_min = {fmtNum(res.st.tDeadMinNs, 1)} ns
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums">
                          {fmtNum(res.st.tMarginNs, 1)} ns
                        </td>
                        <td className="py-2.5 px-3 text-center">
                          <VerdictText status={res.st.timingStatus} compact />
                        </td>
                      </tr>

                      <tr>
                        <td className="py-2.5 px-3">
                          <div className="font-semibold text-fg">6. 米勒 dv/dt 寄生直通校验</div>
                          <div className="text-[11px] text-fg-muted font-mono">
                            dv/dt_max={fmtNum(res.st.dvdtMaxVns, 2)} V/ns · R_pull_max={fmtNum(res.st.rPullMax, 2)} Ω
                            {res.st.millerCapRatio !== null ? ` · Crss/Ciss=${(res.st.millerCapRatio * 100).toFixed(1)}%` : ''}
                            {res.st.millerNote ? ` · ${res.st.millerNote}` : ''}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                          V_miller = {fmtNum(res.st.vMiller, 3)} V
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                          V_th({cfg.tj.max}°C) = {fmtNum(res.st.vThWorst, 3)} V
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums">
                          {fmtNum(res.st.vMargin, 3)} V
                        </td>
                        <td className="py-2.5 px-3 text-center">
                          <VerdictText status={res.st.millerStatus} compact />
                        </td>
                      </tr>
                    </>
                  ) : (
                    <tr>
                      <td colSpan={5} className="py-3 px-3 text-fg-muted">
                        {res.st.note}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {/* 可折叠：当前器件电流步进损耗分项明细表（原电流扫描曲线明细） */}
          <section className="bg-elevated border border-line rounded-lg overflow-hidden">
            <button
              type="button"
              aria-expanded={showStepSweep}
              onClick={() => setShowStepSweep((v) => !v)}
              className="w-full px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-left hover:bg-hover transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-2">
                {showStepSweep ? (
                  <ChevronDown className="w-4 h-4 text-fg-muted shrink-0" aria-hidden="true" />
                ) : (
                  <ChevronRight className="w-4 h-4 text-fg-muted shrink-0" aria-hidden="true" />
                )}
                <h2 className="text-sm font-semibold text-fg">
                  当前器件电流步进损耗分项表（<span className="font-mono">{mos.meta.part_number}</span>）
                </h2>
              </div>
              <span className="text-xs text-fg-muted font-mono tabular-nums">
                {committedSweepRange.start}A ~ {committedSweepRange.end}A（步进 {committedSweepRange.step}A · 共 {sweepCurrents.length} 点 · Tj={cfg.tj.min}/{cfg.tj.typ}/{cfg.tj.max}°C）
              </span>
            </button>

            {showStepSweep && (
              <div className="border-t border-line">
                {usesRl(cfg) && (
                  <p className="px-4 py-2 text-xs text-accent border-b border-line bg-well/50">
                    RL 扫描按目标平均电流反算占空比，超出可达范围或时序无效处显示错误信息；直通列按该行电流计算。
                  </p>
                )}
                <div className="overflow-x-auto max-h-[420px] overflow-y-auto">
                  <table className="w-full border-collapse text-xs">
                    <thead className="sticky top-0 z-10">
                      <tr className="bg-panel border-b border-line text-fg-secondary">
                        <th className="py-2 px-3 text-left font-semibold">电流 (A)</th>
                        <th className="py-2 px-2.5 text-right font-semibold">PWM Min (W)</th>
                        <th className="py-2 px-2.5 text-right font-semibold">PWM Typ (W)</th>
                        <th className="py-2 px-2.5 text-right font-semibold">PWM Max (W)</th>
                        <th className="py-2 px-2.5 text-right font-semibold">直通 Typ (W)</th>
                        <th className="py-2 px-2.5 text-right font-semibold">直通 Max (W)</th>
                        <th className="py-2 px-2.5 text-right font-semibold">P_cond Max</th>
                        <th className="py-2 px-2.5 text-right font-semibold">P_sw Max</th>
                        <th className="py-2 px-2.5 text-right font-semibold">P_dead Max</th>
                        <th className="py-2 px-2.5 text-right font-semibold">P_rr+oss+g Max</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line font-mono tabular-nums">
                      {stepSweepRows.map(({ I, r }) => {
                        if (r.error || !r.min || !r.typ || !r.max) {
                          return (
                            <tr key={I}>
                              <td className="py-2 px-3 font-semibold">{I}</td>
                              <td colSpan={9} className="py-2 px-3 text-rose-700 dark:text-rose-400 font-sans">
                                {r.error}
                              </td>
                            </tr>
                          );
                        }
                        const mp = r.max.parts;
                        return (
                          <tr key={I} className="hover:bg-hover">
                            <td className="py-2 px-3 font-semibold text-fg">{I}</td>
                            <td className="py-2 px-2.5 text-right text-emerald-700 dark:text-emerald-400">{fmtNum(r.min.pPwmTotal, 3)}</td>
                            <td className="py-2 px-2.5 text-right">{fmtNum(r.typ.pPwmTotal, 3)}</td>
                            <td className="py-2 px-2.5 text-right font-semibold text-rose-700 dark:text-rose-400">
                              {fmtNum(r.max.pPwmTotal, 3)}
                            </td>
                            <td className="py-2 px-2.5 text-right">{fmtNum(r.typ.pBypass, 3)}</td>
                            <td className="py-2 px-2.5 text-right font-semibold text-amber-800 dark:text-amber-300">
                              {fmtNum(r.max.pBypass, 3)}
                            </td>
                            <td className="py-2 px-2.5 text-right">{fmtNum(mp.pCond, 3)}</td>
                            <td className="py-2 px-2.5 text-right">{fmtNum(mp.pSw, 3)}</td>
                            <td className="py-2 px-2.5 text-right">{fmtNum(mp.pDead, 3)}</td>
                            <td className="py-2 px-2.5 text-right">
                              {fmtNum(mp.pRr + mp.pOss + mp.pGateMos, 3)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>

          {/* 完整公式与分步代入校核区 */}
          <FormulaAuditSection mos={mos} cfg={cfg} res={res} />
        </>
      )}
    </div>
  );
}
