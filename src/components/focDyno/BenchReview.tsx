import React, { useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, Compass, Info } from 'lucide-react';
import type { CalibrationReport } from '../../modules/focDyno/dynoCalibrator';
import { getEffectiveRsOhm, type MotorParams, type RuntimeLogRow, type SinglePointResult } from '../../modules/focDyno/motorPhysics';
import { makeMap, type BenchMapGrid, type Hit } from '../../modules/focDyno/benchMap';
import { mechanicalPoint, phaseFromDq, type DqPhaseResult, type MechanicalPointResult } from '../../modules/focDyno/benchSolve';
import { quality } from '../../modules/focDyno/benchQuality';
import { badSample, benchEvents, type BenchEvent } from '../../modules/focDyno/benchEvents';

function val(s: string): number {
  const t = s.trim();
  return t === '' ? Number.NaN : Number(t);
}

function fmt(x: number | null | undefined, d = 4): string {
  return x != null && Number.isFinite(x) ? x.toFixed(d) : '--';
}

export interface BenchReviewProps {
  report: CalibrationReport | null;
  stale: boolean;
  p: MotorParams | null;
  r: SinglePointResult | null;
  v: number;
  n: number;
  i: number;
}

export const BenchReview: React.FC<BenchReviewProps> = ({ report, stale, p, r, v, n, i }) => {
  const [group, setGroup] = useState<CalibrationReport | null>(null);
  const [mode, setMode] = useState<0 | 1>(0);
  const [shaft, setShaft] = useState('');
  const [delta, setDelta] = useState('');
  const [id, setId] = useState('');
  const [iq, setIq] = useState('');

  const confirmed = !!report && group === report && !stale && report.status !== 'failed';
  const forward = mode === 1;
  const torque = val(shaft);
  const deltaA = val(delta);
  const idv = val(id);
  const iqv = val(iq);

  const grid = useMemo<{ grid: BenchMapGrid } | { error: string }>(() => {
    if (!confirmed || !report) return { error: '请先确认同组标定数据' };
    if (!Number.isFinite(v) || v <= 0) return { error: '请输入有效母线电压以匹配台架电压档' };
    try {
      return { grid: makeMap(report.evaluatedPoints, v, forward ? 'tNm' : 'iBusA') };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }, [confirmed, report, v, forward]);

  const lookup = useMemo<{ hit: Hit } | { error: string }>(() => {
    if ('error' in grid) return { error: grid.error };
    const input = forward ? torque : i;
    if (!Number.isFinite(n) || !Number.isFinite(input)) {
      return { error: forward ? '请输入转速与目标轴扭矩' : '请输入上方转速与母线电流' };
    }
    try {
      return { hit: grid.grid.find(n, input) };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }, [grid, forward, n, torque, i]);

  const dq = useMemo<{ ok: DqPhaseResult } | { error: string } | null>(() => {
    if (!Number.isFinite(idv) || !Number.isFinite(iqv) || !p) return null;
    if (!Number.isFinite(n)) return { error: '请输入转速以评估稳态有效值' };
    try {
      return { ok: phaseFromDq(idv, iqv, n, getEffectiveRsOhm(p)) };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }, [idv, iqv, n, p]);

  const mech = useMemo<{ ok: MechanicalPointResult } | { error: string } | null>(() => {
    if (!forward || !p) return null;
    if (!Number.isFinite(torque)) return null;
    try {
      return { ok: mechanicalPoint(v, n, torque, p) };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }, [forward, p, v, n, torque]);

  const review = useMemo(() => {
    if (forward || !r || !p) return null;
    return quality(r, p, report, stale, 'hit' in lookup ? lookup.hit.value : null, deltaA);
  }, [forward, r, p, report, stale, lookup, deltaA]);

  const calibBannerVisible = !report || stale || report.status !== 'ok';
  const checkboxDisabled = !report || stale || report.status === 'failed';

  const qualityBadgeClass =
    review?.label === '可对照台架'
      ? 'dyno-alert-ok'
      : review?.label === '需要复核'
      ? 'dyno-alert-warn'
      : 'dyno-alert-danger';

  return (
    <section aria-label="台架对照与工况复核" className="dyno-card space-y-3 rounded-sm border p-4 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Compass className="h-4 w-4 shrink-0 dyno-accent-text" />
          <div>
            <h4 className="text-sm font-semibold dyno-text-primary">台架对照与工况复核</h4>
            <p className="text-[11px] dyno-text-muted">
              基于同电压档实测 MAP 三角插值、单因素母线电流扰动与功率账复核
            </p>
          </div>
        </div>

        <label
          className={`flex items-center gap-2 rounded-sm border px-2.5 py-1.5 text-xs select-none ${
            checkboxDisabled
              ? 'dyno-well dyno-text-muted cursor-not-allowed opacity-60'
              : confirmed
              ? 'dyno-alert-ok cursor-pointer'
              : 'dyno-well dyno-text-primary cursor-pointer'
          }`}
        >
          <input
            type="checkbox"
            className="h-3.5 w-3.5 accent-current cursor-pointer disabled:cursor-not-allowed"
            disabled={checkboxDisabled}
            checked={confirmed}
            onChange={(e) => setGroup(e.target.checked ? report : null)}
          />
          <span>确认同一电机、温度档和控制策略</span>
        </label>
      </div>

      {calibBannerVisible && (
        <div
          role="alert"
          className={`flex items-center gap-2 rounded-sm border px-3 py-2 text-xs ${
            report?.status === 'failed' ? 'dyno-alert-danger' : 'dyno-alert-warn'
          }`}
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>
            {!report
              ? '标定缺失、过期或有警告，仅供复核（当前无实测标定报告，可继续使用手动参数诊断）'
              : stale
              ? '标定缺失、过期或有警告，仅供复核（Tab 1 输入或参数已修改，请重新执行分步标定）'
              : report.status === 'failed'
              ? '标定失败，仅供复核，已禁止台架对照与下游交接'
              : '标定缺失、过期或有警告，仅供复核（当前标定存在警告项）'}
          </span>
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <label className="block text-xs">
          <span className="mb-1 block dyno-text-muted">对照方向</span>
          <select
            aria-label="对照方向"
            value={mode}
            onChange={(e) => setMode((Number(e.target.value) === 1 ? 1 : 0) as 0 | 1)}
            className="dyno-input w-full rounded-sm border px-2.5 py-1.5 text-xs focus:outline-none cursor-pointer"
          >
            <option value={0}>从母线电流查扭矩</option>
            <option value={1}>从轴扭矩查母线电流</option>
          </select>
        </label>

        <label className="block text-xs">
          <span className="mb-1 block dyno-text-muted">轴扭矩 (N·m)</span>
          <input
            type="number"
            step="any"
            value={shaft}
            placeholder={forward ? '输入轴扭矩' : '正向对照时填写'}
            onChange={(e) => setShaft(e.target.value)}
            className="dyno-input w-full rounded-sm border px-2.5 py-1.5 font-mono text-xs tabular-nums focus:outline-none"
          />
        </label>

        <label className="block text-xs">
          <span className="mb-1 block dyno-text-muted">母线电流误差 (±A)</span>
          <input
            type="number"
            min="0"
            step="any"
            value={delta}
            placeholder="例如 0.2"
            onChange={(e) => setDelta(e.target.value)}
            className="dyno-input w-full rounded-sm border px-2.5 py-1.5 font-mono text-xs tabular-nums focus:outline-none"
          />
        </label>

        <label className="block text-xs">
          <span className="mb-1 block dyno-text-muted">实测 Id 峰值 (A)</span>
          <input
            type="number"
            step="any"
            value={id}
            placeholder="可选"
            onChange={(e) => setId(e.target.value)}
            className="dyno-input w-full rounded-sm border px-2.5 py-1.5 font-mono text-xs tabular-nums focus:outline-none"
          />
        </label>

        <label className="block text-xs">
          <span className="mb-1 block dyno-text-muted">实测 Iq 峰值 (A)</span>
          <input
            type="number"
            step="any"
            value={iq}
            placeholder="可选"
            onChange={(e) => setIq(e.target.value)}
            className="dyno-input w-full rounded-sm border px-2.5 py-1.5 font-mono text-xs tabular-nums focus:outline-none"
          />
        </label>
      </div>

      <div aria-live="polite" className="dyno-well space-y-2.5 rounded-sm border p-3">
        {/* Measured MAP Lookup Row */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b dyno-border pb-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold dyno-text-primary">实测 MAP 对照:</span>
            {'hit' in lookup ? (
              <>
                <span className="dyno-alert-ok rounded-xs border px-1.5 py-0.5 font-mono text-[11px] font-semibold">
                  {lookup.hit.rows.length === 1
                    ? `实测命中（第 ${lookup.hit.rows[0] + 1} 点）`
                    : `三角插值（测点 #${lookup.hit.rows.map((idx) => idx + 1).join('、#')}）`}
                </span>
                <span className="font-mono text-xs font-semibold dyno-accent-text tabular-nums">
                  台架参考 {fmt(lookup.hit.value)} {forward ? 'A' : 'N·m'}
                </span>
              </>
            ) : (
              <span className="dyno-text-muted">{lookup.error}</span>
            )}
          </div>
          {'grid' in grid && (
            <span className="font-mono text-[11px] dyno-text-muted tabular-nums">
              同电压档有效测点 {grid.grid.count} 点
            </span>
          )}
        </div>

        {/* Forward Mechanical Solve Panel */}
        {forward && (
          <div className="space-y-1.5">
            {!p ? (
              <p className="dyno-text-muted">请先在左侧填写完整电机核心参数以执行轴扭矩正向推算。</p>
            ) : !mech ? (
              <p className="dyno-text-muted">请输入目标轴扭矩（N·m），系统将结合上方母线电压与转速推算母线电流及损耗。</p>
            ) : 'error' in mech ? (
              <div className="dyno-alert-danger rounded-sm border px-2.5 py-1.5 text-xs">
                ✖ {mech.error}
              </div>
            ) : (
              <div className="space-y-1.5 font-mono text-xs tabular-nums">
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <div>
                    <div className="font-sans text-[11px] dyno-text-muted">模型母线电流</div>
                    <div className="font-semibold dyno-accent-text">{fmt(mech.ok.f.iBusEstA)} A</div>
                  </div>
                  <div>
                    <div className="font-sans text-[11px] dyno-text-muted">估算相电流 RMS</div>
                    <div className="font-semibold dyno-text-primary">
                      {mech.ok.phase.rms == null ? '堵转无稳态 RMS' : `${fmt(mech.ok.phase.rms)} A`}
                    </div>
                  </div>
                  <div>
                    <div className="font-sans text-[11px] dyno-text-muted">轴功率 / 铜损</div>
                    <div className="dyno-text-secondary">
                      {fmt(mech.ok.f.pOutW, 2)} W / {fmt(mech.ok.phase.copper, 2)} W
                    </div>
                  </div>
                  <div>
                    <div className="font-sans text-[11px] dyno-text-muted">模型减台架</div>
                    <div className="font-semibold dyno-text-primary">
                      {'hit' in lookup ? `${fmt(mech.ok.f.iBusEstA - lookup.hit.value)} A` : '--'}
                    </div>
                  </div>
                </div>
                {mech.ok.root.alternate !== null && (
                  <p className="font-sans text-[11px] dyno-alert-warn rounded-xs border px-2 py-1">
                    ▲ 饱和扭矩方程另存在高电流根 Iq = {fmt(mech.ok.root.alternate)} A（已优先取低电流物理分支）。
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {/* Reverse Quality Assessment Panel */}
        {!forward && (
          <div className="space-y-2">
            {!review || !r ? (
              <p className="dyno-text-muted">完成上方单点逆向推算后，此处自动显示工况可信度分级、留出误差、扰动范围与功率账。</p>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`rounded-xs border px-2 py-0.5 font-semibold ${qualityBadgeClass}`}>
                    {review.label === '可对照台架' ? (
                      <span className="inline-flex items-center gap-1">
                        <CheckCircle2 className="h-3 w-3" />
                        {review.label}
                      </span>
                    ) : (
                      review.label
                    )}
                  </span>
                  <span className="dyno-text-secondary">
                    {review.notes.length > 0 ? review.notes.join('；') : '标定有效且命中实测台架覆盖区间，已完成单因素电流扰动评估'}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2.5 font-mono text-xs tabular-nums sm:grid-cols-4">
                  <div>
                    <div className="font-sans text-[11px] dyno-text-muted">模型扭矩 T_est</div>
                    <div className="font-semibold dyno-text-primary">{fmt(r.tEstNm)} N·m</div>
                  </div>
                  <div>
                    <div className="font-sans text-[11px] dyno-text-muted">模型减台架</div>
                    <div className="font-semibold dyno-accent-text">
                      {review.residual == null ? '--' : `${review.residual >= 0 ? '+' : ''}${fmt(review.residual)} N·m`}
                    </div>
                  </div>
                  <div>
                    <div className="font-sans text-[11px] dyno-text-muted">拟合留出 MAPE</div>
                    <div className="dyno-text-secondary">
                      {review.holdout == null ? '--' : `${fmt(review.holdout, 2)}%`}
                    </div>
                  </div>
                  <div>
                    <div className="font-sans text-[11px] dyno-text-muted">电流扰动三点扭矩范围</div>
                    <div className="dyno-text-secondary">
                      {review.range ? `${fmt(review.range[0])} ~ ${fmt(review.range[1])} N·m` : '--'}
                    </div>
                  </div>
                </div>

                <div className="border-t dyno-border pt-2 font-mono text-[11px] dyno-text-secondary tabular-nums">
                  功率账：输入 {fmt(r.pInW, 2)} W · 电机电功率 {fmt(r.pElecW, 2)} W · 铜损 {fmt(r.pCuW, 2)} W · 随速损耗{' '}
                  {fmt(r.p0W, 2)} W · 轴功率 {fmt(r.pOutW, 2)} W
                </div>
              </>
            )}
          </div>
        )}

        {/* Optional Measured Id/Iq Check */}
        {dq && (
          <div className="border-t dyno-border pt-2">
            {'ok' in dq ? (
              <p className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] dyno-text-secondary tabular-nums">
                <Info className="h-3.5 w-3.5 shrink-0 dyno-accent-text" />
                <span>
                  由实测 Id、Iq 得相电流峰值 {fmt(dq.ok.peak)} A，有效值{' '}
                  {dq.ok.rms == null ? '堵转无稳态 RMS' : `${fmt(dq.ok.rms)} A`}，铜损 {fmt(dq.ok.copper, 2)} W
                </span>
              </p>
            ) : (
              <p className="dyno-alert-warn rounded-xs border px-2 py-1 text-[11px]">▲ {dq.error}</p>
            )}
          </div>
        )}
      </div>
    </section>
  );
};

export interface BenchTimelineProps {
  rows: RuntimeLogRow[];
  timeReconstructed?: boolean;
}

export const BenchTimeline: React.FC<BenchTimelineProps> = ({ rows, timeReconstructed = false }) => {
  const [ms, setMs] = useState('50');
  const [limit, setLimit] = useState(30);

  const badCount = useMemo(() => rows.filter(badSample).length, [rows]);

  const summary = useMemo<{ events?: BenchEvent[]; error?: string }>(() => {
    const hold = val(ms) / 1000;
    try {
      return { events: benchEvents(rows, hold, hold) };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }, [rows, ms]);

  const events = summary.events ?? [];

  return (
    <section aria-label="运行事件复核" className="dyno-card space-y-3 rounded-sm border p-4 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Clock className="h-4 w-4 shrink-0 dyno-accent-text" />
          <div>
            <h4 className="text-sm font-semibold dyno-text-primary">运行事件复核（防抖与缺口切分）</h4>
            <p className="text-[11px] dyno-text-muted">
              沿实测时间轴连续判定事件起止与恢复，遇到采样缺口或无效采样强制断开
            </p>
          </div>
        </div>

        <label className="flex items-center gap-2 text-xs">
          <span className="dyno-text-muted whitespace-nowrap">事件确认和恢复时间 (ms)</span>
          <input
            type="number"
            min="0"
            step="10"
            value={ms}
            onChange={(e) => {
              setMs(e.target.value);
              setLimit(30);
            }}
            className="dyno-input w-24 rounded-sm border px-2 py-1 font-mono text-xs tabular-nums focus:outline-none"
          />
        </label>
      </div>

      {timeReconstructed && (
        <div role="alert" className="dyno-alert-warn flex items-center gap-2 rounded-sm border px-3 py-2 text-xs">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>
            时间为重建值（原始日志缺失时间列，按 500 Sa/s 补造），下方事件起止与持续时间仅供参考，不得当作实测持续时间。
          </span>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] tabular-nums">
        <span className="dyno-text-secondary">
          无效采样 {badCount} 点 · 事件 {events.length} 条
        </span>
        {summary.error && <span className="dyno-alert-danger rounded-xs border px-2 py-0.5">{summary.error}</span>}
      </div>

      {events.length === 0 && !summary.error ? (
        <div className="dyno-well rounded-sm border px-3 py-2.5 text-center text-xs dyno-text-muted">
          当前确认/恢复阈值下未检测到满足持续时间的告警事件。
        </div>
      ) : events.length > 0 ? (
        <div className="overflow-x-auto rounded-sm border dyno-border">
          <table className="w-full border-collapse text-left font-mono text-xs tabular-nums">
            <thead>
              <tr className="dyno-well border-b dyno-border font-sans text-[11px] dyno-text-muted">
                <th className="px-3 py-2 font-medium">事件</th>
                <th className="px-3 py-2 font-medium">起点 (s)</th>
                <th className="px-3 py-2 font-medium">末次 (s)</th>
                <th className="px-3 py-2 font-medium">持续 (s)</th>
                <th className="px-3 py-2 font-medium">峰值 |Ibus| (A)</th>
              </tr>
            </thead>
            <tbody className="divide-y dyno-divide">
              {events.slice(0, limit).map((e, k) => (
                <tr key={`${e.name}-${e.start}-${k}`} className="hover:opacity-90">
                  <td className="px-3 py-1.5 font-sans font-medium dyno-text-primary whitespace-nowrap">
                    {e.name}
                    {e.open ? '（未恢复）' : ''}
                  </td>
                  <td className="px-3 py-1.5 dyno-text-secondary">{fmt(e.start, 3)}</td>
                  <td className="px-3 py-1.5 dyno-text-secondary">{fmt(e.end, 3)}</td>
                  <td className="px-3 py-1.5 dyno-text-primary">{fmt(e.duration, 3)}</td>
                  <td className="px-3 py-1.5 dyno-accent-text">{fmt(e.peak, 3)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {events.length > limit && (
        <div className="flex justify-center">
          <button
            type="button"
            onClick={() => setLimit((x) => x + 50)}
            className="dyno-btn-ghost rounded-sm border px-3 py-1 text-xs font-medium cursor-pointer"
          >
            显示更多 (+50，剩余 {events.length - limit} 条)
          </button>
        </div>
      )}
    </section>
  );
};
