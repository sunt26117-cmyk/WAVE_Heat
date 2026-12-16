import { MAX_ELECTRICAL_CARRIERS } from '../../modules/mosSelector/sixSwitch';
import { isPmosDevice } from '../../modules/mosSelector/polarity';
import {localDutyPct} from '../../shared/modulation';
import { useState } from 'react';
import { Activity, Send } from 'lucide-react';
import type { EvalChannel, MosfetDevice, OperatingConfig } from '../../modules/mosSelector/types';
import { defaultWaveOptions } from '../../modules/mosSelector/mosWaveform';
import {
  buildWavePacket,
  dispatchWavePacket,
  type PushOptions,
  type WavePacket,
} from '../../modules/mosSelector/wavePush';

const selectCls =
  'rounded-md border border-line-strong bg-elevated py-1 px-1.5 text-xs font-medium text-fg focus:border-accent focus:outline-none';

interface WavePushPanelProps {
  device: MosfetDevice;
  cfg: OperatingConfig;
  dirty: boolean;
  onCompute: () => void;
  onPushWavePacket?: (packet: WavePacket) => boolean;
}

export function WavePushPanel({
  device,
  cfg,
  dirty,
  onCompute,
  onPushWavePacket,
}: WavePushPanelProps) {
  const [options, setOptions] = useState<PushOptions>({ ...defaultWaveOptions, overlay: false });
  const [recoveryOverride, setRecoveryOverride] = useState<boolean>();
  const recovery = recoveryOverride ?? (cfg.topology === 'HALF_BRIDGE_SYNC' || options.recovery);
  const [status, setStatus] = useState<{
    key: string;
    message: string;
    notes?: string[];
    audit?: string;
    error?: boolean;
  }>();

  const key = JSON.stringify([device, cfg, options, recovery]);
  const update = (patch: Partial<PushOptions>) => setOptions((prev) => ({ ...prev, ...patch }));
  const three = cfg.topology === 'THREE_PHASE_SVPWM';
  const six = three && (options.six ?? true);
  const electricalHz = options.electricalHz ?? cfg.dynoModulation?.electricalHz ?? 100;
  const carriers = cfg.fswKhz * 1000 / Math.abs(electricalHz);
  const canShowFull = electricalHz !== 0 && carriers <= MAX_ELECTRICAL_CARRIERS + 1e-7;
  const fullElectricalCycle = six && canShowFull && (options.fullElectricalCycle ?? true);
  const dc = cfg.topology === 'STATIC_SWITCH';
  const pmos = isPmosDevice(device);
  const pmosBlocked = pmos && !dc;
  const canRecover =
    !pmos &&
    (three ||
      cfg.topology === 'HALF_BRIDGE_SYNC' ||
      (!dc && cfg.singleSwitchLoadType !== 'RESISTIVE' && cfg.singleSwitchHasQrr));

  function push() {
    try {
      if (dirty) onCompute();
      const packet = buildWavePacket(device, cfg, {
        ...options,
        six, fullElectricalCycle,
        electricalHz: six ? electricalHz : undefined,
        rateHz: six ? undefined : options.rateHz,
        cycles: dc ? 1 : options.cycles,
        recovery: canRecover && recovery,
      });
      const notes = [...new Set(packet.runs.flatMap((r) => r.warnings))];
      const count = packet.runs.reduce((n, r) => n + r.capture.traces.length, 0);
      const selected = packet.runs.find((r) => r.channel === options.channel) ?? packet.runs[0];
      const { overlapW, highW, lowW } = selected.capture.audit;
      const side =
        packet.side === 'LOW_SIDE' ? '低边' : dc || (!three && !packet.side) ? '本管' : '高边';
      const watts = packet.side === 'LOW_SIDE' && lowW !== null ? lowW : highW;
      const detail = packet.options.six
        ? selected.lossAudit
          ? `${selected.channel.toUpperCase()} · 完整电周期六管波形均功已与 WCCA 逐项互校（见下方明细）`
          : '三相局部窗口交叠合计 ' + overlapW.toFixed(4) + ' W · 局部窗口不能直接与 WCCA 全周期平均值比较'
        : dc
          ? `${selected.channel.toUpperCase()} · ${pmos ? 'PMOS 负极性直通' : '常通直通'} · 导通功耗 ${watts.toFixed(4)} W`
          : `${selected.channel.toUpperCase()} · ${side}端口 ${watts.toFixed(4)} W · ${
              side
            }交叠积分 ${(packet.side === 'LOW_SIDE' ? 0 : overlapW).toFixed(4)} W · 同工况参考 ${selected.referenceOverlapW.toFixed(4)} W`;

      const eventAccepted = dispatchWavePacket(window, packet);
      const scopeAccepted = onPushWavePacket ? onPushWavePacket(packet) : false;
      const accepted = scopeAccepted || eventAccepted;

      setStatus({
        key,
        message: `${
          accepted ? '已推送至示波器主页' : '本地已生成'
        } ${count} 条波形。${detail}`,
        audit: selected.lossAudit,
        notes,
      });
    } catch (e) {
      setStatus({ key, error: true, message: '未推送 · ' + (e as Error).message });
    }
  }

  return (
    <div className="w-full border-t border-line pt-3 space-y-2 text-xs text-fg-secondary">
      <div className="flex flex-wrap gap-x-3 gap-y-2 items-center">
        <div className="inline-flex items-center gap-1.5 text-fg font-semibold">
          <Activity className="w-4 h-4 text-accent" aria-hidden="true" />
          <span>波形推送 (示波器主页)</span>
        </div>

        <label className="inline-flex items-center gap-1">
          <span>工况</span>
          <select
            aria-label="波形工况"
            className={selectCls}
            value={options.channel}
            onChange={(e) => update({ channel: e.target.value as EvalChannel })}
          >
            <option value="min">Min</option>
            <option value="typ">Typ</option>
            <option value="max">Max</option>
          </select>
        </label>

        {!dc && (
          <label className="inline-flex items-center gap-1">
            <span>模型</span>
            <select
              aria-label="波形模型"
              className={selectCls}
              value={options.model}
              onChange={(e) => update({ model: e.target.value as PushOptions['model'] })}
            >
              <option value="L1">L1 · WCCA 时序</option>
              <option value="L2">L2 · 电荷积分</option>
            </select>
          </label>
        )}

        {!dc && (
          <label className="inline-flex items-center gap-1">
            <span>{six ? '时间窗口' : '周期'}</span>
            <select
              aria-label="周期数"
              className={selectCls}
              value={fullElectricalCycle ? 'full' : options.cycles}
              onChange={(e) => update(e.target.value === 'full'
                ? { fullElectricalCycle: true }
                : { cycles: +e.target.value, ...(six && {fullElectricalCycle: false}) })}
            >
              {six && <option value="full" disabled={!canShowFull}>完整电周期 · 360°</option>}
              {[1, 2, 3, 5, 10].map((n) => (
                <option key={n} value={n}>
                  {n}{six ? " 个 PWM 周期" : ""}
                </option>
              ))}
            </select>
          </label>
        )}

        <label className="inline-flex items-center gap-1">
          <span>采样</span>
          <select
            disabled={six || pmosBlocked}
            aria-label="波形采样"
            className={selectCls}
            value={six ? 0 : options.rateHz ?? 0}
            onChange={(e) => update({ rateHz: +e.target.value || undefined })}
          >
            <option value={0}>自适应</option>
            {[100, 500, 1000].map((n) => (
              <option key={n} value={n * 1e6}>
                {n} MS/s
              </option>
            ))}
          </select>
        </label>

        <button
          type="button"
          id="btn_push_wave"
          disabled={pmosBlocked}
          onClick={push}
          title={
            pmosBlocked
              ? 'PMOS 仅支持常通/防反接（100% 直通）稳态波形推送，请先切换拓扑'
              : dirty
                ? '先应用左侧参数并计算，再推送当前器件波形到示波器主页'
                : '生成波形并推送到示波器主页'
          }
          className="ml-auto inline-flex items-center gap-1.5 rounded-md bg-accent hover:bg-accent-hover disabled:opacity-45 disabled:cursor-not-allowed py-1.5 px-3.5 font-semibold text-accent-fg transition-colors cursor-pointer whitespace-nowrap"
        >
          <Send className="w-3.5 h-3.5" aria-hidden="true" />
          <span>{pmos && dc ? 'Push 负极性直通波形' : 'Push 波形'}</span>
        </button>
      </div>

      {pmosBlocked ? (
        <div className="text-[11.5px] text-amber-800 dark:text-amber-300">
          ▲ PMOS 仅支持「常通电子开关 / 防反接（100% 直通）」真实负极性稳态波形推送，不做 PWM 开关波形合成。
        </div>
      ) : (
        <div className="flex flex-wrap gap-x-4 gap-y-2 items-center">
          <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={options.overlay}
              onChange={(e) => update({ overlay: e.target.checked })}
              className="rounded border-line-strong accent-[var(--accent)]"
            />
            <span>Min / Typ / Max 叠加</span>
          </label>

          {pmos && dc && (
            <span className="font-mono text-[11px] text-fg-muted">
              真实负极性输出 · Vgs / Vds / Id ≤ 0 · 瞬时功耗 P ≥ 0
            </span>
          )}

          {canRecover && (
            <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={recovery}
                onChange={(e) => setRecoveryOverride(e.target.checked)}
                className="rounded border-line-strong accent-[var(--accent)]"
              />
              <span>反向恢复估算</span>
            </label>
          )}

          {three && (
            <label className="inline-flex items-center gap-2">
              <span>电角度</span>
              <input
                type="range"
                min="0"
                max={six?360:180}
                step="1"
                className="w-24 accent-[var(--accent)]"
                value={options.angleDeg}
                onChange={(e) => update({ angleDeg: +e.target.value })}
              />
              <span className="font-mono tabular-nums text-fg">{options.angleDeg}°</span>
            </label>
          )}

          {!dc && (
            <label>对齐当前示波器活动通道
              <select className={selectCls} value={options.align??''} onChange={e=>update({align:(e.target.value||undefined) as PushOptions['align']})}>
                <option value="">关闭</option><option>Vgs</option><option>Vds</option>
              </select>
            </label>
          )}
          {!dc && options.align && <label><input type="checkbox" checked={!!options.falling} onChange={e=>update({falling:e.target.checked})}/> 下降沿（默认上升沿）· 新标签叠加</label>}
          {three && <label><input type="checkbox" checked={six} onChange={e=>update({six:e.target.checked,angleDeg:e.target.checked?options.angleDeg:Math.min(options.angleDeg,180),rateHz:undefined})}/> 六管同步 · 自适应</label>}
          {six && <>
            <label>调制度 <input className={selectCls+' w-16'} type="number" min="0" max="1" step=".01" value={options.depth??cfg.dynoModulation?.normalizedDepth??.8} onChange={e=>update({depth:+e.target.value})}/></label>
            <label>电压超前电流 ° <input className={selectCls+' w-16'} type="number" value={options.phase??cfg.dynoModulation?.phaseOffsetDeg??0} onChange={e=>update({phase:+e.target.value})}/></label>
            <label>电频率 Hz <input className={selectCls+' w-20'} type="number" step="any" value={options.electricalHz ?? cfg.dynoModulation?.electricalHz ?? ''} placeholder="100" onChange={e=>update({electricalHz:e.target.value===''?undefined:+e.target.value})}/></label>
            <span className="text-fg-muted">
              {options.electricalHz === undefined && (cfg.dynoModulation?.electricalHz == null ? '示例 100 Hz，请按实际电频率修改。' : '已载入测功台电频率。')}
              {electricalHz === 0 ? '0 Hz 冻结电角度，相电流为直线。' : fullElectricalCycle
                ? `完整电周期 ${(1000/Math.abs(electricalHz)).toFixed(3)} ms（${carriers.toFixed(1)} 个载波）。`
                : `${options.cycles} 个 PWM 周期仅覆盖 ${(360*options.cycles/carriers).toFixed(2)}°。${!canShowFull?'完整电周期超过 600 个载波，已切至局部。':''}`}
              <br/>I_load_A/B/C 为理想三相正弦电流（不含 PWM 纹波），Id 为单管脉冲电流。负频率反转相序。
            </span>
          </>}
          {three && !six && <span className="text-fg-muted">{cfg.dynoModulation
            ? `测功台 ${cfg.dynoModulation.mode} · 相电流正半周 D = ${localDutyPct(cfg.dynoModulation, options.angleDeg).toFixed(2)}%`
            : '局部半桥示意 D = 50%，仅比较所选角度'}</span>}
          {dirty && <span className="text-accent font-medium">推送时自动应用最新工况</span>}
        </div>
      )}

      {status?.key === key && (
        <div
          role="status"
          className={
            status.error
              ? 'wvp-alert-danger rounded-md border px-2.5 py-2 text-xs'
              : 'wvp-alert-info rounded-md border px-2.5 py-2 text-xs space-y-1'
          }
        >
          <p className="font-medium">{status.message}</p>
          {status.audit && <pre className="overflow-x-auto text-[11px]">{status.audit}</pre>}
          {status.notes?.map((note) => (
            <p className="text-amber-500 text-[11.5px]" key={note}>
              ▲ {note}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
