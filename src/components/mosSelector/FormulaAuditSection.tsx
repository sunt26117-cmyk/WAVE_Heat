import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { EvalChannel, EvaluationResult, MosfetDevice, OperatingConfig } from '../../modules/mosSelector/types';
import { formatAuditReportText } from '../../modules/mosSelector/wccaEngine';

interface FormulaAuditSectionProps {
  mos: MosfetDevice;
  cfg: OperatingConfig;
  res: EvaluationResult;
}

export function FormulaAuditSection({ mos, cfg, res }: FormulaAuditSectionProps) {
  const [channel, setChannel] = useState<EvalChannel>('max');
  const [copied, setCopied] = useState(false);

  const ch = channel === 'max' ? res.max : channel === 'min' ? res.min : res.typ;
  if (!ch) return null;

  const allSteps = [
    ...ch.steps,
    ...(res.st && res.st.applicable ? res.st.steps : []),
  ];

  const handleCopyAudit = async () => {
    const text = formatAuditReportText(mos, cfg, res, channel);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const showDuty =
    cfg.topology === 'HALF_BRIDGE_SYNC' || cfg.topology === 'SINGLE_SWITCH';
  const showDeadTime =
    cfg.topology === 'THREE_PHASE_SVPWM' || cfg.topology === 'HALF_BRIDGE_SYNC';

  return (
    <section
      id="formula_audit_section"
      className="scroll-mt-16 bg-elevated border border-line rounded-lg overflow-hidden"
    >
      <div className="px-4 py-3 border-b border-line flex flex-wrap items-center justify-between gap-2.5">
        <div>
          <h2 className="text-sm font-semibold text-fg">
            功耗计算公式与分步校核明细（{mos.meta.part_number}）
          </h2>
          <p className="text-[11.5px] text-fg-muted mt-0.5">
            每一步均由求解器实时输出标准公式与精确数值代入，可直接用于 WCCA 设计评审校核。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="选择公式校核通道"
            className="flex items-center p-0.5 bg-well rounded-md border border-line"
          >
            {(
              [
                ['min', 'Min 最小'],
                ['typ', 'Typ 典型'],
                ['max', 'Max WCCA'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setChannel(key)}
                className={`px-2.5 py-1 text-xs font-medium rounded-sm transition-colors whitespace-nowrap cursor-pointer ${
                  channel === key
                    ? 'bg-elevated text-fg shadow-xs'
                    : 'text-fg-secondary hover:text-fg'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={handleCopyAudit}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-line-strong bg-elevated hover:bg-hover text-fg-secondary text-xs font-medium whitespace-nowrap cursor-pointer"
          >
            {copied ? (
              <>
                <Check className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
                <span className="text-emerald-700 dark:text-emerald-400">已复制校核清单</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                <span>复制校核清单</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* 本通道参与计算的输入边界一览 */}
      <div className="px-4 py-2 bg-panel border-b border-line flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] font-mono tabular-nums text-fg-secondary">
        <span className="font-sans font-semibold text-fg">本通道输入：</span>
        <span>Vbus={ch.vbus}V</span>
        <span aria-hidden="true">·</span>
        <span>I_load={ch.rl ? ch.iloadInput.toFixed(3) : ch.iloadInput}A</span>
        <span aria-hidden="true">·</span>
        <span>f_sw={cfg.topology === 'STATIC_SWITCH' ? 0 : cfg.fswKhz}kHz</span>
        {showDuty && (
          <>
            <span aria-hidden="true">·</span>
            <span>
              指令D={ch.dutyUsedPct.toFixed(2)}% (有效 {ch.dutyEffPct.toFixed(2)}%)
            </span>
          </>
        )}
        {showDeadTime && (
          <>
            <span aria-hidden="true">·</span>
            <span>t_dead={ch.tdeadUsedNs}ns</span>
          </>
        )}
        <span aria-hidden="true">·</span>
        <span>Vgs_eff={ch.gd.vgsEff.toFixed(2)}V</span>
        <span aria-hidden="true">·</span>
        <span>Tj={ch.tj}°C</span>
        {ch.pwmTimingStatus !== 'N/A' && (
          <>
            <span aria-hidden="true">·</span>
            <span
              className={
                ch.pwmTimingStatus === 'FAIL'
                  ? 'text-rose-700 dark:text-rose-400 font-semibold'
                  : ch.pwmTimingStatus === 'WARN'
                    ? 'text-amber-700 dark:text-amber-400 font-semibold'
                    : 'text-emerald-700 dark:text-emerald-400'
              }
            >
              脉宽时序:{ch.pwmTimingStatus}
            </span>
          </>
        )}
      </div>

      <div className="divide-y divide-line">
        {allSteps.map((step) => {
          const isSummary = step.category === 'summary';
          const isSafety = step.category === 'safety';
          return (
            <div
              key={step.stepNo + step.title}
              className={`px-4 py-3 space-y-1.5 ${
                isSummary ? 'bg-accent/8' : isSafety ? 'bg-well/60' : 'bg-elevated'
              }`}
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div className="flex items-baseline gap-2 min-w-0">
                  <span className="font-mono text-[11.5px] font-semibold text-accent shrink-0">
                    {step.stepNo}
                  </span>
                  <span className="text-xs font-semibold text-fg">
                    {step.title}
                  </span>
                </div>
                <div
                  className={`font-mono text-xs font-bold tabular-nums shrink-0 ${
                    isSummary ? 'text-rose-700 dark:text-rose-400' : 'text-fg'
                  }`}
                >
                  = {step.resultText}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-1 text-[11.5px] leading-relaxed pl-0 sm:pl-14">
                <div className="flex items-baseline gap-2">
                  <span className="text-fg-muted shrink-0 select-none">公式</span>
                  <code className="font-mono text-fg-secondary break-all">{step.formula}</code>
                </div>
                <div className="flex items-baseline gap-2">
                  <span className="text-fg-muted shrink-0 select-none">代入</span>
                  <code className="font-mono tabular-nums text-fg break-all">
                    {step.substitution}
                  </code>
                </div>
                {step.note && (
                  <div className="text-[11px] text-amber-800 dark:text-amber-300 pt-0.5">
                    说明：{step.note}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
