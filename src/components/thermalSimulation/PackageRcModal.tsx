import React, { useEffect, useMemo, useState } from 'react';
import { X, Check, Layers, Trash2, Upload, Sparkles } from 'lucide-react';
import type {
  PackageRcForm,
  PackageRcModel,
  RcStageSpec,
  ThermalSourceId,
} from '../../contracts/thermalContracts';
import {
  DEFAULT_PACKAGE_RC_PRESETS,
  createPackageRcModel,
  normalizePackageRcToCauer,
  parsePackageRcText,
} from '../../modules/thermalSimulation';

export interface PackageRcModalSourceItem {
  id: ThermalSourceId;
  label: string;
}

export interface PackageRcModalProps {
  open: boolean;
  sources: PackageRcModalSourceItem[];
  initialTargetId?: ThermalSourceId | 'ALL';
  packageModels: Partial<Record<ThermalSourceId, PackageRcModel | null>>;
  onApplyToAll: (model: PackageRcModel) => void;
  onApplyToOne: (sourceId: ThermalSourceId, model: PackageRcModel) => void;
  onClearOne: (sourceId: ThermalSourceId) => void;
  onClearAll: () => void;
  onClose: () => void;
}

function padTo4Stages(stages: RcStageSpec[]): RcStageSpec[] {
  const out = stages.slice(0, 4).map((s, i) => ({
    r: s.r,
    c: s.c,
    label: s.label || `Stage ${i + 1}`,
  }));
  while (out.length < 4) {
    out.push({ r: 0.15, c: 0.02, label: `Stage ${out.length + 1}` });
  }
  return out;
}

export const PackageRcModal: React.FC<PackageRcModalProps> = ({
  open,
  sources,
  initialTargetId = 'ALL',
  packageModels,
  onApplyToAll,
  onApplyToOne,
  onClearOne,
  onClearAll,
  onClose,
}) => {
  const [target, setTarget] = useState<ThermalSourceId | 'ALL'>(initialTargetId);
  const [pkgName,setPkgName] = useState('');
  const [part,setPart] = useState('');
  const [name, setName] = useState<string>(DEFAULT_PACKAGE_RC_PRESETS[0].name);
  const [form, setForm] = useState<PackageRcForm>('cauer');
  const [secondColMode, setSecondColMode] = useState<'c' | 'tau'>('c');
  const [stages, setStages] = useState<RcStageSpec[]>(() =>
    padTo4Stages(DEFAULT_PACKAGE_RC_PRESETS[0].stages),
  );
  const [pasteText, setPasteText] = useState<string>('');
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    if (!open) return;
    setTarget(initialTargetId);
    setFeedback(null);
    const seedModel =
      initialTargetId !== 'ALL'
        ? packageModels[initialTargetId]
        : sources.map((s) => packageModels[s.id]).find(Boolean);
    if (seedModel) {
      setPkgName(seedModel.packageName ?? ''); setPart(seedModel.devicePartNumber ?? ''); setName(seedModel.name);
      setForm(seedModel.form);
      setStages(padTo4Stages(seedModel.stages));
    } else {
      const preset = DEFAULT_PACKAGE_RC_PRESETS[0];
      setPkgName(preset.packageName ?? ''); setPart(preset.devicePartNumber ?? ''); setName(preset.name);
      setForm(preset.form);
      setStages(padTo4Stages(preset.stages));
    }
  }, [open, initialTargetId, packageModels, sources]);

  const previewResult = useMemo(() => {
    const validStages = stages.filter(
      (s) => Number.isFinite(s.r) && s.r > 0 && Number.isFinite(s.c) && (form === 'foster' ? s.c > 0 : s.c >= 0),
    );
    if (validStages.length === 0) {
      return { model: null, cauerStages: [] as RcStageSpec[], error: '至少需要 1 阶有效正值 R / C 参数' };
    }
    const model = createPackageRcModel({
      name: name.trim() || '4阶 结→焊盘 RC',
      form,
      stages: validStages, packageName:pkgName.trim()||undefined, devicePartNumber:part.trim()||undefined,
      source: form === 'foster' ? 'UserFoster4Stage' : 'UserCauer4Stage',
    });
    const norm = normalizePackageRcToCauer(model);
    if (!norm.valid) {
      return { model: null, cauerStages: [] as RcStageSpec[], error: norm.errors.join('；') };
    }
    return { model, cauerStages: norm.stages, error: null };
  }, [name, form, stages, pkgName, part]);

  if (!open) return null;

  const handleSelectTarget = (nextTarget: ThermalSourceId | 'ALL') => {
    setTarget(nextTarget);
    setFeedback(null);
    if (nextTarget !== 'ALL' && packageModels[nextTarget]) {
      const existing = packageModels[nextTarget]!;
      setPkgName(existing.packageName ?? ''); setPart(existing.devicePartNumber ?? ''); setName(existing.name);
      setForm(existing.form);
      setStages(padTo4Stages(existing.stages));
    }
  };

  const handleStageChange = (idx: number, field: 'r' | 'c', raw: string) => {
    const val = parseFloat(raw);
    setStages((prev) =>
      prev.map((st, i) => (i === idx ? { ...st, [field]: Number.isFinite(val) ? val : 0 } : st)),
    );
    setFeedback(null);
  };

  const handleApplyPreset = (presetIdx: number) => {
    const p = DEFAULT_PACKAGE_RC_PRESETS[presetIdx];
    if (!p) return;
    setPkgName(p.packageName ?? ''); setPart(p.devicePartNumber ?? ''); setName(p.name);
    setForm(p.form);
    setStages(padTo4Stages(p.stages));
    setFeedback({ type: 'ok', text: `已载入预设「${p.name}」` });
  };

  const handleParsePaste = () => {
    if (!pasteText.trim()) {
      setFeedback({ type: 'err', text: '请先在下方粘贴 CSV (R,C 或 R,τ)、LTspice .subckt 或 JSON 文本。' });
      return;
    }
    const parsed = parsePackageRcText(pasteText, {
      form,
      secondColMode,
      name: name.trim() || '导入 4阶 结→焊盘 RC',
    });
    if (!parsed.ok || !parsed.model) {
      setFeedback({ type: 'err', text: parsed.error || '解析失败' });
      return;
    }
    setPkgName(parsed.model.packageName ?? ''); setPart(parsed.model.devicePartNumber ?? ''); setName(parsed.model.name);
    setForm(parsed.model.form);
    setStages(padTo4Stages(parsed.model.stages));
    setFeedback({
      type: 'ok',
      text: `解析成功：${parsed.model.stages.length} 阶 ${parsed.model.form.toUpperCase()}（总 Rth,jc = ${parsed.model.totalRthKPerW.toFixed(4)} K/W）`,
    });
  };

  const handleCommitAll = () => {
    if (!previewResult.model) {
      setFeedback({ type: 'err', text: previewResult.error || 'RC 参数无效' });
      return;
    }
    onApplyToAll(previewResult.model);
    setFeedback({
      type: 'ok',
      text: `已一键应用「${previewResult.model.name}」到全部 ${sources.length} 颗 MOS。`,
    });
  };

  const handleCommitOne = () => {
    if (target === 'ALL') {
      handleCommitAll();
      return;
    }
    if (!previewResult.model) {
      setFeedback({ type: 'err', text: previewResult.error || 'RC 参数无效' });
      return;
    }
    onApplyToOne(target, previewResult.model);
    setFeedback({
      type: 'ok',
      text: `已将「${previewResult.model.name}」单独应用到 ${target}。`,
    });
  };

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center p-4 bg-black/60 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-label="4阶 RC 结到焊盘封装热模型配置"
    >
      <div className="bg-panel border border-line-strong rounded-sm shadow-2xl w-full max-w-3xl max-h-[88vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between gap-2 px-4 py-2.5 border-b border-line shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Layers className="w-4 h-4 text-accent shrink-0" />
            <div className="min-w-0">
              <h3 className="text-xs font-semibold text-fg">
                4 阶 RC 封装热模型（结 Junction → 焊盘 Pad）
              </h3>
              <p className="text-[10px] font-mono text-fg-muted truncate">
                实测焊盘矩阵叠加本模型后，功率在结节点 J 注入一次并串联至焊盘节点，自动输出 Tj 与 Tpad。
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭窗口"
            className="p-1 text-fg-muted hover:text-fg rounded-xs cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-4 overflow-y-auto space-y-3 text-xs flex-1 min-h-0">
          <div className="flex flex-wrap gap-2">封装
            <input className="bg-well border border-line" placeholder="与器件库一致" value={pkgName} onChange={e=>setPkgName(e.target.value)}/>
            限定型号 <input className="bg-well border border-line" placeholder="可选" value={part} onChange={e=>setPart(e.target.value)}/>
            <span className="text-amber-300">仅用结到漏极焊盘数据，请勿用结到环境或顶壳热阻。</span></div>
          {/* Target MOS Selector Strip */}
          <div className="bg-well border border-line rounded-sm p-2.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-fg">
                1. 选择目标 MOS（支持一键统一导入，或点击单颗管位导入不同 4阶 RC）
              </span>
              <button
                type="button"
                onClick={() => {
                  onClearAll();
                  setFeedback({ type: 'ok', text: '已清除全部 MOS 的结→焊盘模型（将仅计算焊盘温升）。' });
                }}
                className="inline-flex items-center gap-1 px-2 py-0.5 bg-elevated hover:bg-hover border border-line text-fg-secondary rounded-xs text-[10px] cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
                全部清空（仅算焊盘）
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => handleSelectTarget('ALL')}
                className={`px-2.5 py-1 rounded-xs font-mono text-[11px] border cursor-pointer ${
                  target === 'ALL'
                    ? 'bg-accent/20 border-accent text-fg font-semibold'
                    : 'bg-panel border-line text-fg-secondary hover:bg-hover'
                }`}
              >
                全部 MOS ({sources.length} 颗)
              </button>
              {sources.map((src) => {
                const assigned = packageModels[src.id];
                const active = target === src.id;
                return (
                  <button
                    key={src.id}
                    type="button"
                    onClick={() => handleSelectTarget(src.id)}
                    className={`px-2 py-1 rounded-xs font-mono text-[10.5px] border cursor-pointer flex items-center gap-1.5 ${
                      active
                        ? 'bg-accent/20 border-accent text-fg font-semibold'
                        : 'bg-panel border-line text-fg-secondary hover:bg-hover'
                    }`}
                  >
                    <span>{src.id}</span>
                    <span
                      className={`text-[9.5px] px-1 rounded-xs ${
                        assigned
                          ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                          : 'bg-well text-fg-muted border border-line'
                      }`}
                    >
                      {assigned ? `${assigned.totalRthKPerW.toFixed(2)}K/W` : '仅焊盘'}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Model Form + Presets */}
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end">
            <div className="sm:col-span-5">
              <label className="block text-[10px] text-fg-muted mb-1">模型名称</label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full bg-well border border-line rounded-xs px-2 py-1 text-fg font-mono text-[11px]"
                placeholder="例如 TOLL-40V 4阶结到焊盘"
              />
            </div>
            <div className="sm:col-span-4">
              <label className="block text-[10px] text-fg-muted mb-1">输入网络形式</label>
              <select
                value={form}
                onChange={(e) => setForm(e.target.value === 'foster' ? 'foster' : 'cauer')}
                className="w-full bg-well border border-line rounded-xs px-2 py-1 text-fg font-mono text-[11px]"
              >
                <option value="cauer">Cauer（物理串级，直接串联焊盘）</option>
                <option value="foster">Foster（规格书 Zth 参数，自动转 Cauer）</option>
              </select>
            </div>
            <div className="sm:col-span-3 flex flex-wrap gap-1 justify-end">
              {DEFAULT_PACKAGE_RC_PRESETS.map((preset, idx) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => handleApplyPreset(idx)}
                  title={preset.name}
                  className="inline-flex items-center gap-1 px-1.5 py-1 bg-elevated hover:bg-hover border border-line text-fg-secondary rounded-xs text-[10px] font-mono cursor-pointer"
                >
                  <Sparkles className="w-2.5 h-2.5 text-accent" />
                  {preset.packageName || preset.name.split(' ')[0]}
                </button>
              ))}
            </div>
          </div>

          {/* 4-Stage Table Editor */}
          <div className="border border-line rounded-sm overflow-hidden bg-well">
            <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 bg-elevated border-b border-line">
              <span className="text-[11px] font-semibold text-fg">
                2. 4 阶 RC 参数表（输入形式：{form === 'cauer' ? 'Cauer 梯形' : 'Foster 并联'}）
              </span>
              {previewResult.model ? (
                <span className="font-mono text-[10.5px] text-emerald-300 tabular-nums">
                  ΣRth,j-pad = {previewResult.model.totalRthKPerW.toFixed(4)} K/W · Cauer 等效 {previewResult.cauerStages.length} 阶
                </span>
              ) : (
                <span className="font-mono text-[10.5px] text-rose-300">{previewResult.error}</span>
              )}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left font-mono text-[11px] tabular-nums">
                <thead className="bg-panel text-fg-muted text-[10px] border-b border-line">
                  <tr>
                    <th className="px-2.5 py-1.5">阶数</th>
                    <th className="px-2.5 py-1.5">热阻 R (K/W)</th>
                    <th className="px-2.5 py-1.5">热容 C (J/K)</th>
                    <th className="px-2.5 py-1.5">时间常数 τ = R·C (s)</th>
                    {form === 'foster' && (
                      <th className="px-2.5 py-1.5 text-cyan-300">等效 Cauer (R / C)</th>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-line/60">
                  {stages.map((st, idx) => {
                    const tau = st.r > 0 && st.c > 0 ? st.r * st.c : NaN;
                    const eq = previewResult.cauerStages[idx];
                    return (
                      <tr key={idx} className="hover:bg-hover/30">
                        <td className="px-2.5 py-1.5 text-fg-secondary">{st.label || `Stage ${idx + 1}`}</td>
                        <td className="px-2.5 py-1">
                          <input
                            type="number"
                            step="any"
                            min="0"
                            value={st.r}
                            onChange={(e) => handleStageChange(idx, 'r', e.target.value)}
                            className="w-28 bg-panel border border-line rounded-xs px-2 py-0.5 text-fg font-mono text-[11px]"
                          />
                        </td>
                        <td className="px-2.5 py-1">
                          <input
                            type="number"
                            step="any"
                            min="0"
                            value={st.c}
                            onChange={(e) => handleStageChange(idx, 'c', e.target.value)}
                            className="w-28 bg-panel border border-line rounded-xs px-2 py-0.5 text-fg font-mono text-[11px]"
                          />
                        </td>
                        <td className="px-2.5 py-1.5 text-fg-muted">
                          {Number.isFinite(tau) ? `${tau.toExponential(2)} s` : '--'}
                        </td>
                        {form === 'foster' && (
                          <td className="px-2.5 py-1.5 text-cyan-300 text-[10px]">
                            {eq ? `${eq.r.toFixed(4)} K/W · ${eq.c.toExponential(2)} J/K` : '--'}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Quick Paste / Import Box */}
          <div className="bg-well border border-line rounded-sm p-2.5 space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-fg">
                3. 文本 / CSV / SPICE 网表快速导入
              </span>
              <div className="flex items-center gap-2">
                <select
                  value={secondColMode}
                  onChange={(e) => setSecondColMode(e.target.value === 'tau' ? 'tau' : 'c')}
                  className="bg-panel border border-line rounded-xs px-1.5 py-0.5 text-[10px] font-mono text-fg-secondary"
                >
                  <option value="c">两列格式: R, C</option>
                  <option value="tau">两列格式: R, τ(s)</option>
                </select>
                <button
                  type="button"
                  onClick={handleParsePaste}
                  className="inline-flex items-center gap-1 px-2.5 py-0.5 bg-elevated hover:bg-hover border border-line text-accent rounded-xs text-[10.5px] font-mono cursor-pointer"
                >
                  <Upload className="w-3 h-3" />
                  解析并填入上表
                </button>
              </div>
            </div>
            <textarea
              rows={3}
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              spellCheck={false}
              placeholder={`支持粘贴：\n1) CSV: 每行 R, C (或切换上方为 R, τ)\n   0.04, 0.0008\n   0.11, 0.0045\n2) LTspice .subckt 中的 Rth1 / Cth1 网表片段\n3) JSON: {"form":"foster","stages":[{"r":0.18,"c":0.0025},...]}`}
              className="w-full bg-stage border border-line rounded-xs p-2 font-mono text-[10.5px] text-fg focus:outline-none focus:border-accent"
            />
          </div>

          {feedback && (
            <div
              className={`px-2.5 py-1.5 rounded-xs border font-mono text-[10.5px] ${
                feedback.type === 'ok'
                  ? 'bg-emerald-950/40 border-emerald-600/50 text-emerald-200'
                  : 'bg-rose-950/50 border-rose-500/60 text-rose-200'
              }`}
            >
              {feedback.text}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-t border-line shrink-0">
          <div className="flex items-center gap-2">
            {target !== 'ALL' && packageModels[target] && (
              <button
                type="button"
                onClick={() => {
                  onClearOne(target);
                  setFeedback({ type: 'ok', text: `已清除 ${target} 的封装模型（仅计算焊盘温升）。` });
                }}
                className="px-2.5 py-1 bg-elevated hover:bg-hover border border-line text-fg-secondary rounded-xs text-[11px] cursor-pointer"
              >
                清除 {target} 模型
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleCommitAll}
              disabled={!previewResult.model}
              className="wvp-btn-primary inline-flex items-center gap-1.5 px-3 py-1 rounded-xs text-[11px] font-medium cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Check className="w-3.5 h-3.5" />
              一键应用到全部 {sources.length} 颗 MOS
            </button>
            {target !== 'ALL' && (
              <button
                type="button"
                onClick={handleCommitOne}
                disabled={!previewResult.model}
                className="inline-flex items-center gap-1.5 px-3 py-1 bg-elevated hover:bg-hover border border-accent/60 text-accent rounded-xs text-[11px] font-medium cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                仅应用到 {target}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1 bg-elevated hover:bg-hover border border-line text-fg rounded-xs text-[11px] cursor-pointer"
            >
              完成
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default PackageRcModal;
