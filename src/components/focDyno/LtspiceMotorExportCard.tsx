import React, { useMemo, useState } from 'react';
import { Check, Copy, Cpu, Download } from 'lucide-react';
import {
  MotorOperatingPointContext,
  MotorWindingTopology,
  generateLtspiceMotorModel,
} from '../../modules/focDyno/ltspiceMotorExporter';
import { MotorParams } from '../../modules/focDyno/motorPhysics';
import { SmoothNumberInput } from './SmoothNumberInput';

interface LtspiceMotorExportCardProps {
  params: MotorParams;
  operatingPoint?: MotorOperatingPointContext;
  provenanceNote?: string;
  onNotify: (msg: string) => void;
}

function downloadTextFile(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 500);
}

export const LtspiceMotorExportCard: React.FC<LtspiceMotorExportCardProps> = ({
  params,
  operatingPoint,
  provenanceNote,
  onNotify,
}) => {
  const [topology, setTopology] = useState<MotorWindingTopology>('Y');
  const [inertiaKgM2, setInertiaKgM2] = useState<number>(5e-5);
  const [copiedParam, setCopiedParam] = useState(false);

  const canGenerate =
    Number.isFinite(params.polePairs) &&
    params.polePairs >= 1 &&
    Number.isFinite(params.rLL25Ohm) &&
    params.rLL25Ohm > 0 &&
    Number.isFinite(params.kePrime) &&
    params.kePrime > 0;

  const bundle = useMemo(() => {
    if (!canGenerate) return null;
    return generateLtspiceMotorModel(params, {
      topology,
      inertiaKgM2: Number.isFinite(inertiaKgM2) && inertiaKgM2 > 0 ? inertiaKgM2 : undefined,
      operatingPoint,
      provenanceNote,
    });
  }, [canGenerate, params, topology, inertiaKgM2, operatingPoint, provenanceNote]);

  const handleCopyParam = () => {
    if (!bundle) return;
    navigator.clipboard?.writeText(bundle.paramSnippet);
    setCopiedParam(true);
    setTimeout(() => setCopiedParam(false), 1500);
    onNotify(`已复制 ${bundle.topology === 'Delta' ? 'Δ (三角形)' : 'Y (星形)'} 电机 LTspice .inc / .param 片段`);
  };

  return (
    <div className="dyno-card rounded-md border p-3.5 space-y-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Cpu className="h-4 w-4 shrink-0 dyno-accent-text" />
          <div className="min-w-0">
            <div className="font-semibold dyno-text-primary">生成 LTspice 电机等效模型（支持 Y / Δ 接法）</div>
            <div className="text-[11px] dyno-text-muted">
              基于已标定 Ke&apos;、Rs_eff、磁饱和 β 与随速损 P0(n) 生成 `.lib` 子电路与配套 `.asy` 符号，可直接挂载至 LTspice 三相逆变桥仿真
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-sm border dyno-border p-0.5 dyno-well" role="group" aria-label="电机绕组接法">
            {(
              [
                ['Y', 'Y 接法 (星形)'],
                ['Delta', 'Δ 接法 (三角形)'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => setTopology(val)}
                className={`rounded-xs px-2.5 py-1 font-mono text-[11px] font-medium transition-colors cursor-pointer ${
                  topology === val ? 'dyno-seg-active' : 'dyno-text-secondary hover:dyno-text-primary'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <label className="inline-flex items-center gap-1.5 font-mono text-[11px] dyno-text-muted">
            <span title="转子转动惯量 J，仅影响加减速瞬态响应，稳态损耗与电流不受影响">惯量 J (kg·m²):</span>
            <SmoothNumberInput
              value={inertiaKgM2}
              min={1e-7}
              max={1}
              step={1e-5}
              precision={6}
              onChange={(v) => setInertiaKgM2(Number.isFinite(v) && v > 0 ? v : 5e-5)}
              ariaLabel="转子转动惯量 J"
              className="dyno-input w-24 rounded-sm border px-2 py-1 text-right font-mono text-[11px] tabular-nums"
            />
          </label>
        </div>
      </div>

      {!bundle ? (
        <div className="dyno-well rounded-sm px-3 py-2 text-[11px] dyno-text-muted">
          请先填写或标定左侧核心电机参数（极对数 p、25°C 线电阻 R_LL、空载反电势 Ke&apos;）后即可导出 LTspice 电机模型。
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 font-mono text-[11px] tabular-nums">
            <div className="dyno-well rounded-sm px-2.5 py-1.5">
              <div className="text-[10px] dyno-text-muted">
                {topology === 'Delta' ? 'Δ 支路电阻 R_Δ (=1.5 R_LL)' : 'Y 相电阻 R_ph (=0.5 R_LL)'}
              </div>
              <div className="font-semibold dyno-text-primary">{bundle.summary.rBranchOhm.toFixed(4)} Ω</div>
            </div>
            <div className="dyno-well rounded-sm px-2.5 py-1.5">
              <div className="text-[10px] dyno-text-muted">
                {topology === 'Delta' ? 'Δ 支路电感 L_Δ (=1.5 L_LL)' : 'Y 相电感 L_ph (=0.5 L_LL)'}
              </div>
              <div className="font-semibold dyno-text-primary">
                {(bundle.summary.lBranchH * 1e3).toFixed(3)} mH
                {bundle.summary.usedFallbackInductance && <span className="ml-1 text-[10px] text-amber-400">(默认)</span>}
              </div>
            </div>
            <div className="dyno-well rounded-sm px-2.5 py-1.5">
              <div className="text-[10px] dyno-text-muted">
                {topology === 'Delta' ? 'Δ 线反电势常数 (√3·Ke\')' : 'Y 相反电势常数 Ke\''}
              </div>
              <div className="font-semibold dyno-accent-text">{bundle.summary.eBranchConstVsRad.toFixed(5)} Vp/(rad/s)</div>
            </div>
            <div className="dyno-well rounded-sm px-2.5 py-1.5">
              <div className="text-[10px] dyno-text-muted">网表静态校验</div>
              <div className={`font-semibold ${bundle.validation.valid ? 'dyno-alert-ok' : 'dyno-alert-danger'}`}>
                {bundle.validation.valid ? `✓ 通过 (${bundle.pins.length} 引脚)` : '✖ 校验异常'}
              </div>
            </div>
          </div>

          {bundle.validation.warnings.length > 0 && (
            <div className="dyno-alert-warn rounded-sm border px-2.5 py-1.5 text-[11px] space-y-0.5">
              {bundle.validation.warnings.map((w, i) => (
                <div key={i}>▲ {w}</div>
              ))}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <button
              type="button"
              disabled={!bundle.validation.valid}
              onClick={() => {
                downloadTextFile(bundle.libFileName, bundle.libContent);
                onNotify(`已导出 LTspice 电机子电路 ${bundle.libFileName}`);
              }}
              className="dyno-btn-primary inline-flex items-center gap-1.5 rounded-sm px-3 py-1.5 text-xs font-semibold cursor-pointer disabled:opacity-45"
            >
              <Download className="h-3.5 w-3.5" />
              导出 {bundle.libFileName}
            </button>
            <button
              type="button"
              disabled={!bundle.validation.valid}
              onClick={() => {
                downloadTextFile(bundle.asyFileName, bundle.asyContent);
                onNotify(`已导出 LTspice 配套符号 ${bundle.asyFileName}`);
              }}
              className="dyno-btn-ghost inline-flex items-center gap-1.5 rounded-sm border px-3 py-1.5 text-xs font-medium cursor-pointer disabled:opacity-45"
            >
              <Download className="h-3.5 w-3.5" />
              导出符号 {bundle.asyFileName}
            </button>
            <button
              type="button"
              onClick={handleCopyParam}
              className="dyno-btn-ghost inline-flex items-center gap-1.5 rounded-sm border px-3 py-1.5 text-xs font-medium cursor-pointer"
            >
              {copiedParam ? <Check className="h-3.5 w-3.5 dyno-alert-ok" /> : <Copy className="h-3.5 w-3.5" />}
              复制 .inc / .param 指令
            </button>
          </div>
        </>
      )}
    </div>
  );
};
