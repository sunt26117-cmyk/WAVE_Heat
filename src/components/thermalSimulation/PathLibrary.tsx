import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  FolderOpen,
  Layers,
  Pencil,
  RefreshCw,
  Save,
  Send,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { library } from '../../integration/thermalLibrary';
import {
  coordinates,
  keyOf,
  poles,
  resistance,
  type PathModel,
} from '../../modules/thermalSimulation/core/pathMatrix';
import './paths.css';

type Props = {
  channels: () => { id: string; name: string }[];
  fit: (id: string) => Promise<PathModel | undefined>;
  open: () => void;
};

type NoteState = { kind: 'info' | 'error'; text: string } | null;

export function mountLibrary(el: HTMLElement, props: Props) {
  createRoot(el).render(<PathLibrary {...props} />);
}

export function downloadJson(data: unknown, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  a.download = name + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function cleanError(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e).replace(/^Error:\s*/i, '');
}

function PathLibrary({ channels, fit, open }: Props) {
  const list = useSyncExternalStore(library.subscribe, library.read);
  const importInputRef = useRef<HTMLInputElement>(null);

  const [name, setName] = useState('Q11');
  const [count, setCount] = useState(4);
  const [countText, setCountText] = useState('4');
  const [col, setCol] = useState(1);
  const [auto, setAuto] = useState(false);
  const [advance, setAdvance] = useState('column');
  const [note, setNote] = useState<NoteState>(null);
  const [selected, select] = useState<string[]>([]);
  const [batch, setBatch] = useState<string[]>([]);
  const [available, setAvailable] = useState<ReturnType<Props['channels']>>([]);
  const [busy, setBusy] = useState(false);
  const [boundary, setBoundary] = useState('');
  const [detail, setDetail] = useState('');

  // Collapsible drawer panels — collapsed by default so primary KPI, RC table, and plots stay above the fold
  const [showManager, setShowManager] = useState(false);
  const [showBatch, setShowBatch] = useState(false);
  const [showOptions, setShowOptions] = useState(false);

  // Inline rename & non-blocking confirmation states (no window.prompt / window.confirm)
  const [renaming, setRenaming] = useState(false);
  const [renameText, setRenameText] = useState('');
  const [confirmAction, setConfirmAction] = useState<'delete' | 'clear' | null>(null);
  const [pathPlane, setPathPlane] = useState<'pad' | 'junction'>(() => {
    const sel = document.getElementById('thermPathModeSelect') as HTMLSelectElement | null;
    return sel?.value === 'pad_ambient' ? 'pad' : 'junction';
  });

  useEffect(() => {
    const sel = document.getElementById('thermPathModeSelect') as HTMLSelectElement | null;
    if (!sel) return;
    const sync = () => setPathPlane(sel.value === 'pad_ambient' ? 'pad' : 'junction');
    sync();
    sel.addEventListener('change', sync);
    return () => sel.removeEventListener('change', sync);
  }, []);

  const switchToPadPath = () => {
    const sel = document.getElementById('thermPathModeSelect') as HTMLSelectElement | null;
    if (!sel) return;
    sel.value = 'pad_ambient';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    setPathPlane('pad');
    reportInfo('已切换为「焊盘 → 环境」提取路径，重新拟合后 Push 到多热源页即可串联 4 阶结→焊盘 RC。');
  };

  const chosen = list.filter((p) => selected.includes(p.name));

  const reportError = (e: unknown) => setNote({ kind: 'error', text: cleanError(e) });
  const reportInfo = (text: string) => setNote({ kind: 'info', text });

  useEffect(() => {
    setConfirmAction(null);
  }, [selected, list.length]);

  function applyCount(raw: string) {
    const parsed = Math.floor(Number(raw));
    if (!Number.isFinite(parsed) || parsed < 1) {
      setCountText(String(count));
      return;
    }
    const clamped = Math.max(1, Math.min(50, parsed));
    setCount(clamped);
    setCountText(String(clamped));
    setCol((prev) => Math.min(clamped, prev));
    setBatch([]);
  }

  function store(models: PathModel[], update = false) {
    const old = library.read();
    const names = models.map((p) => p.name);
    const duplicates = old.filter((p) => names.includes(p.name));
    if (duplicates.length && !update) {
      throw Error('名称已存在 ' + duplicates.map((p) => p.name).join('、') + '，请改名或点击「更新同名」');
    }
    const next = models.map((p) => ({
      ...p,
      boundary,
      updated: new Date().toISOString(),
      version: (old.find((x) => x.name === p.name)?.version ?? 0) + 1,
    }));
    library.save([...old.filter((p) => !names.includes(p.name)), ...next]);
    select([...new Set([...selected, ...names])]);
    reportInfo('已保存 ' + names.join('、'));
    if (advance !== 'off') {
      const order = Array.from({ length: count ** 2 }, (_, k) => {
        const i = (k % count) + 1;
        const j = Math.floor(k / count) + 1;
        return advance === 'column' ? keyOf(i, j) : keyOf(j, i);
      });
      const start = order.indexOf(names[names.length - 1]) + 1;
      const free = [...order.slice(start), ...order.slice(0, start)].find(
        (k) => !library.read().some((x) => x.name === k),
      );
      if (free) setName(free);
    }
  }

  function single(p?: PathModel, update = false) {
    try {
      if (!p) throw Error('请先运行热阻反演并生成有效结果');
      store([{ ...p, name: name.trim() }], update);
    } catch (e) {
      reportError(e);
    }
  }

  useEffect(() => {
    library.auto = auto ? (p) => single(p) : undefined;
    return () => {
      library.auto = undefined;
    };
  });

  function push(items: PathModel[]) {
    try {
      library.push(items);
      open();
    } catch (e) {
      reportError(e);
    }
  }

  async function runBatch() {
    const requested = batch.filter(Boolean);
    if (new Set(requested).size !== requested.length) {
      reportError('多个测温位置选择了同一通道，请检查');
      return;
    }
    if (list.length + requested.length > 50) {
      reportError('模型库容量不足（上限 50），请先整理已有模型');
      return;
    }
    setBusy(true);
    try {
      const results: PathModel[] = [];
      const failed: string[] = [];
      for (const [i, id] of batch.entries()) {
        if (id) {
          const key = keyOf(i + 1, col);
          reportInfo('正在辨识 ' + key + ' …');
          const model = await fit(id);
          if (model) results.push({ ...model, name: key });
          else failed.push(key);
        }
      }
      if (results.length) store(results);
      setNote({
        kind: failed.length ? 'error' : 'info',
        text:
          '已保存 ' +
          results.length +
          ' 个模型' +
          (failed.length ? '，失败未保存：' + failed.join('、') : ''),
      });
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  }

  function startRename() {
    if (!chosen.length) return;
    setRenameText(chosen.map((p) => p.name).join(', '));
    setRenaming(true);
    setConfirmAction(null);
  }

  function commitRename() {
    try {
      const names = renameText
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (names.length !== chosen.length) {
        throw Error(`需输入 ${chosen.length} 个以逗号分隔的名称（当前 ${names.length} 个）`);
      }
      if (new Set(names).size !== names.length) {
        throw Error('新名称中存在重复项');
      }
      const nextList = list.map((p) => (chosen.includes(p) ? { ...p, name: names[chosen.indexOf(p)] } : p));
      library.save(nextList);
      select(names);
      setRenaming(false);
      reportInfo('已重命名为 ' + names.join('、'));
    } catch (e) {
      reportError(e);
    }
  }

  const toggleBatchDrawer = () => {
    setShowBatch((prev) => {
      const next = !prev;
      if (next) setAvailable(channels());
      return next;
    });
  };

  const detailModel = list.find((p) => p.name === detail);

  return (
    <section className="rcpaths overflow-hidden">
      {/* Row 1: Compact Primary Action Strip */}
      <div className="px-2.5 py-2 flex flex-wrap items-center justify-between gap-2 bg-well">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <div className="flex items-center gap-1.5 pr-1">
            <Layers className="w-3.5 h-3.5 text-accent shrink-0" />
            <span className="text-xs font-semibold text-fg whitespace-nowrap">热模型库</span>
            <span className="font-mono text-[11px] text-fg-muted tabular-nums whitespace-nowrap">
              {list.length}/50
            </span>
            <span className="text-fg-muted" aria-hidden="true">·</span>
            <span
              className={`text-[11px] whitespace-nowrap ${
                pathPlane === 'pad' ? 'text-emerald-400 font-medium' : 'text-amber-300 font-medium'
              }`}
              title="与左侧「热阻计算路径」联动：选择焊盘→环境后可在多热源页串联 4 阶结→焊盘 RC 同时查看 T_pad 与 Tj"
            >
              提取参考面：{pathPlane === 'pad' ? '焊盘 Pad' : '结温 Junction'}
            </span>
            {pathPlane === 'junction' && (
              <button
                type="button"
                onClick={switchToPadPath}
                title="切换左侧提取路径为「焊盘 → 环境」，便于在多热源页串联 4 阶结→焊盘 RC"
                className="px-1.5 py-0.5 bg-panel hover:bg-hover border border-line rounded-xs text-[10.5px] text-accent cursor-pointer whitespace-nowrap"
              >
                切为焊盘
              </button>
            )}
          </div>

          <input
            aria-label="模型名称"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="如 Q11"
            title="命名规则：Qij 表示 Qj 加热、Qi 测温；两位数用 Q10_12"
            className="w-20 bg-panel border border-line rounded-xs px-2 py-1 font-mono text-[11px] text-fg focus:outline-none focus:border-accent"
          />

          <button
            type="button"
            onClick={() => single(library.current)}
            className="inline-flex items-center gap-1 px-2 py-1 bg-elevated hover:bg-hover border border-line rounded-xs text-[11px] text-fg cursor-pointer whitespace-nowrap"
          >
            <Save className="w-3 h-3 text-accent" />
            <span>保存拟合</span>
          </button>

          <button
            type="button"
            onClick={() => single(library.current, true)}
            className="px-2 py-1 bg-elevated hover:bg-hover border border-line rounded-xs text-[11px] text-fg-secondary hover:text-fg cursor-pointer whitespace-nowrap"
          >
            更新同名
          </button>

          <button
            type="button"
            onClick={() => setShowOptions((v) => !v)}
            aria-expanded={showOptions}
            className={`inline-flex items-center gap-0.5 px-2 py-1 border rounded-xs text-[11px] cursor-pointer whitespace-nowrap ${
              showOptions
                ? 'bg-accent/12 border-accent text-accent font-medium'
                : 'bg-panel hover:bg-hover border-line text-fg-secondary'
            }`}
            title="设置热源数、自动命名递增规则、自动保存与散热条件备注"
          >
            {showOptions ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
            <span>命名设置</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => push(list)}
            disabled={!list.length}
            title="将模型库全部路径推送到「5. 多热源仿真」的独立 RC 矩阵"
            className="wvp-btn-primary inline-flex items-center gap-1 px-2.5 py-1 rounded-xs text-[11px] font-medium cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
          >
            <Send className="w-3 h-3" />
            <span>全部 Push → 独立 RC 矩阵</span>
          </button>

          <button
            type="button"
            onClick={() => {
              if (library.current) push([{ ...library.current, name: name.trim(), boundary }]);
              else reportError('请先运行热阻反演并生成有效结果');
            }}
            className="px-2 py-1 bg-elevated hover:bg-hover border border-line rounded-xs text-[11px] text-fg cursor-pointer whitespace-nowrap"
          >
            Push 当前
          </button>

          <button
            type="button"
            onClick={() => push(chosen)}
            disabled={!chosen.length}
            className="px-2 py-1 bg-elevated hover:bg-hover border border-line rounded-xs text-[11px] text-fg-secondary hover:text-fg disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
          >
            Push 选中 ({chosen.length})
          </button>

          <span className="h-4 w-px bg-line hidden sm:inline-block" aria-hidden="true" />

          <button
            type="button"
            onClick={toggleBatchDrawer}
            aria-expanded={showBatch}
            className={`inline-flex items-center gap-1 px-2 py-1 border rounded-xs text-[11px] cursor-pointer whitespace-nowrap ${
              showBatch
                ? 'bg-accent/12 border-accent text-accent font-medium'
                : 'bg-panel hover:bg-hover border-line text-fg-secondary'
            }`}
          >
            {showBatch ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
            <span>批量拟合</span>
          </button>

          <button
            type="button"
            onClick={() => setShowManager((v) => !v)}
            aria-expanded={showManager}
            className={`inline-flex items-center gap-1 px-2 py-1 border rounded-xs text-[11px] cursor-pointer whitespace-nowrap ${
              showManager
                ? 'bg-accent/12 border-accent text-accent font-medium'
                : 'bg-panel hover:bg-hover border-line text-fg-secondary'
            }`}
          >
            {showManager ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
            <span>模型管理 ({list.length})</span>
          </button>
        </div>
      </div>

      {/* Collapsible Row: Naming & Auto-Save Options */}
      {showOptions && (
        <div className="px-2.5 py-2 border-t border-line bg-panel flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <label className="inline-flex items-center gap-1.5 text-fg-secondary whitespace-nowrap">
              <span>热源数</span>
              <input
                type="number"
                min={1}
                max={50}
                value={countText}
                onChange={(e) => {
                  const val = e.target.value;
                  setCountText(val);
                  const num = Math.floor(Number(val));
                  if (Number.isFinite(num) && num >= 1 && num <= 50) {
                    setCount(num);
                    setCol((prev) => Math.min(num, prev));
                    setBatch([]);
                  }
                }}
                onBlur={() => applyCount(countText)}
                className="w-14 bg-well border border-line rounded-xs px-1.5 py-0.5 font-mono text-[11px] text-fg text-center"
              />
            </label>

            <label className="inline-flex items-center gap-1.5 text-fg-secondary whitespace-nowrap">
              <span>递增顺序</span>
              <select
                value={advance}
                onChange={(e) => setAdvance(e.target.value)}
                className="bg-well border border-line rounded-xs px-2 py-0.5 text-[11px] text-fg cursor-pointer"
              >
                <option value="column">先递增测温点</option>
                <option value="row">先递增加热源</option>
                <option value="off">手动命名</option>
              </select>
            </label>

            <label className="inline-flex items-center gap-1.5 text-fg-secondary cursor-pointer select-none whitespace-nowrap">
              <input
                type="checkbox"
                checked={auto}
                onChange={(e) => setAuto(e.target.checked)}
                className="accent-accent cursor-pointer"
              />
              <span>手动辨识后自动保存</span>
            </label>

            <label className="inline-flex items-center gap-1.5 text-fg-secondary whitespace-nowrap">
              <span>散热条件</span>
              <input
                placeholder="如 25°C 自然对流 / 水冷板"
                value={boundary}
                onChange={(e) => setBoundary(e.target.value)}
                className="w-40 bg-well border border-line rounded-xs px-2 py-0.5 text-[11px] text-fg"
              />
            </label>
          </div>

          <span className="text-[11px] text-fg-muted">
            命名约定：<span className="font-mono text-fg-secondary">Q12</span> = Q2 加热、Q1 测温；两位数用{' '}
            <span className="font-mono text-fg-secondary">Q10_12</span>
          </span>
        </div>
      )}

      {/* Status / Error Feedback Strip (Only when non-empty) */}
      {note && (
        <div
          className={`px-2.5 py-1.5 border-t border-line flex items-center justify-between gap-2 text-[11px] ${
            note.kind === 'error' ? 'wvp-alert-danger' : 'wvp-alert-ok'
          }`}
        >
          <div className="flex items-center gap-1.5 min-w-0">
            {note.kind === 'error' ? (
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            ) : (
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            )}
            <span className="truncate">{note.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setNote(null)}
            aria-label="关闭提示"
            className="p-0.5 opacity-75 hover:opacity-100 cursor-pointer shrink-0"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      )}

      {/* Collapsible Multi-Channel Batch Fit Drawer */}
      {showBatch && (
        <div className="p-2.5 border-t border-line bg-panel space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-[11px] text-fg-secondary">
              <span className="font-semibold text-fg">多通道批量拟合</span>
              <span className="text-fg-muted ml-2">
                共用本次功率、时间范围与目标阶数，每路独立核验与降阶
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <label className="inline-flex items-center gap-1.5 text-[11px] text-fg-secondary">
                <span>加热源</span>
                <select
                  value={col}
                  onChange={(e) => setCol(+e.target.value)}
                  className="bg-well border border-line rounded-xs px-2 py-0.5 font-mono text-[11px] text-fg"
                >
                  {Array.from({ length: count }, (_, i) => (
                    <option key={i} value={i + 1}>
                      Q{i + 1}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                onClick={() => {
                  setAvailable(channels());
                  setBatch([]);
                }}
                className="inline-flex items-center gap-1 px-2 py-1 bg-elevated hover:bg-hover border border-line rounded-xs text-[11px] text-fg-secondary cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
                <span>刷新通道</span>
              </button>
              <button
                type="button"
                disabled={busy || !batch.some(Boolean)}
                onClick={runBatch}
                className="wvp-btn-primary px-2.5 py-1 rounded-xs text-[11px] font-medium cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                {busy ? '正在批量拟合…' : '批量拟合并保存'}
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1.5">
            {Array.from({ length: count }, (_, i) => (
              <div
                key={i}
                className="flex items-center justify-between gap-1.5 bg-well border border-line rounded-xs px-2 py-1 text-[11px]"
              >
                <span className="font-mono font-medium text-fg whitespace-nowrap">测温 Q{i + 1}</span>
                <select
                  value={batch[i] ?? ''}
                  onChange={(e) => {
                    const copy = batch.slice();
                    copy[i] = e.target.value;
                    setBatch(copy);
                  }}
                  className="flex-1 min-w-0 bg-panel border border-line rounded-xs px-1.5 py-0.5 font-mono text-[11px] text-fg"
                >
                  <option value="">跳过</option>
                  {available.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
                <span className="font-mono text-[11px] text-accent whitespace-nowrap">
                  → {keyOf(i + 1, col)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Collapsible Model Library Management Drawer */}
      {showManager && (
        <div className="p-2.5 border-t border-line bg-panel space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => select(list.map((p) => p.name))}
                disabled={!list.length}
                className="px-2 py-0.5 bg-elevated hover:bg-hover border border-line rounded-xs text-[11px] text-fg-secondary hover:text-fg disabled:opacity-40 cursor-pointer"
              >
                全选
              </button>
              <button
                type="button"
                onClick={() => select(list.filter((p) => !chosen.includes(p)).map((p) => p.name))}
                disabled={!list.length}
                className="px-2 py-0.5 bg-elevated hover:bg-hover border border-line rounded-xs text-[11px] text-fg-secondary hover:text-fg disabled:opacity-40 cursor-pointer"
              >
                反选
              </button>
              <button
                type="button"
                onClick={() =>
                  select(
                    list
                      .filter((p) => {
                        try {
                          coordinates(p.name);
                          return true;
                        } catch {
                          return false;
                        }
                      })
                      .map((p) => p.name),
                  )
                }
                disabled={!list.length}
                className="px-2 py-0.5 bg-elevated hover:bg-hover border border-line rounded-xs text-[11px] text-fg-secondary hover:text-fg disabled:opacity-40 cursor-pointer"
              >
                选择可识别项
              </button>

              <span className="h-3.5 w-px bg-line mx-0.5" aria-hidden="true" />

              <button
                type="button"
                disabled={!chosen.length}
                onClick={startRename}
                className="inline-flex items-center gap-1 px-2 py-0.5 bg-elevated hover:bg-hover border border-line rounded-xs text-[11px] text-fg-secondary hover:text-fg disabled:opacity-40 cursor-pointer"
              >
                <Pencil className="w-3 h-3" />
                <span>重命名</span>
              </button>

              {confirmAction === 'delete' ? (
                <span className="inline-flex items-center gap-1 text-[11px]">
                  <button
                    type="button"
                    onClick={() => {
                      library.save(list.filter((p) => !chosen.includes(p)));
                      select([]);
                      setConfirmAction(null);
                      reportInfo(`已删除 ${chosen.length} 个模型`);
                    }}
                    className="px-2 py-0.5 wvp-alert-danger border rounded-xs font-medium cursor-pointer"
                  >
                    确认删除 ({chosen.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmAction(null)}
                    className="px-1.5 py-0.5 bg-elevated border border-line rounded-xs text-fg-muted hover:text-fg cursor-pointer"
                  >
                    取消
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  disabled={!chosen.length}
                  onClick={() => setConfirmAction('delete')}
                  className="inline-flex items-center gap-1 px-2 py-0.5 bg-elevated hover:bg-hover border border-line rounded-xs text-[11px] text-fg-secondary hover:text-fg disabled:opacity-40 cursor-pointer"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>删除选中</span>
                </button>
              )}

              {confirmAction === 'clear' ? (
                <span className="inline-flex items-center gap-1 text-[11px]">
                  <button
                    type="button"
                    onClick={() => {
                      library.save([]);
                      select([]);
                      setConfirmAction(null);
                      reportInfo('已清空模型库（已推送矩阵保持不变）');
                    }}
                    className="px-2 py-0.5 wvp-alert-danger border rounded-xs font-medium cursor-pointer"
                  >
                    确认清空全部
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmAction(null)}
                    className="px-1.5 py-0.5 bg-elevated border border-line rounded-xs text-fg-muted hover:text-fg cursor-pointer"
                  >
                    取消
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  disabled={!list.length}
                  onClick={() => setConfirmAction('clear')}
                  className="px-2 py-0.5 bg-elevated hover:bg-hover border border-line rounded-xs text-[11px] text-fg-secondary hover:text-fg disabled:opacity-40 cursor-pointer"
                >
                  清空
                </button>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={!list.length}
                onClick={() => downloadJson(list, 'thermal-library')}
                className="inline-flex items-center gap-1 px-2 py-0.5 bg-elevated hover:bg-hover border border-line rounded-xs text-[11px] text-fg-secondary hover:text-fg disabled:opacity-40 cursor-pointer"
              >
                <Download className="w-3 h-3" />
                <span>导出 JSON</span>
              </button>
              <button
                type="button"
                onClick={() => importInputRef.current?.click()}
                className="inline-flex items-center gap-1 px-2 py-0.5 bg-elevated hover:bg-hover border border-line rounded-xs text-[11px] text-fg-secondary hover:text-fg cursor-pointer"
              >
                <Upload className="w-3 h-3" />
                <span>导入追加</span>
              </button>
              <input
                ref={importInputRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={async (e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (!f) return;
                  try {
                    const parsed = JSON.parse(await f.text());
                    if (!Array.isArray(parsed)) throw Error('JSON 文件格式应为模型数组');
                    library.save([...list, ...parsed]);
                    reportInfo(`已从「${f.name}」导入 ${parsed.length} 个模型`);
                  } catch (err) {
                    reportError(err);
                  }
                }}
              />
            </div>
          </div>

          {/* Inline Rename Bar */}
          {renaming && (
            <div className="flex flex-wrap items-center gap-1.5 bg-well border border-accent/50 rounded-xs px-2 py-1.5 text-[11px]">
              <span className="text-fg-secondary whitespace-nowrap">
                按列表顺序重命名 ({chosen.length} 项，逗号分隔)：
              </span>
              <input
                type="text"
                value={renameText}
                onChange={(e) => setRenameText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitRename();
                  if (e.key === 'Escape') setRenaming(false);
                }}
                autoFocus
                className="flex-1 min-w-[160px] bg-panel border border-line rounded-xs px-2 py-0.5 font-mono text-[11px] text-fg"
              />
              <button
                type="button"
                onClick={commitRename}
                className="wvp-btn-primary px-2 py-0.5 rounded-xs text-[11px] cursor-pointer"
              >
                应用
              </button>
              <button
                type="button"
                onClick={() => setRenaming(false)}
                className="px-2 py-0.5 bg-elevated border border-line rounded-xs text-fg-secondary cursor-pointer"
              >
                取消
              </button>
            </div>
          )}

          {/* Model Table */}
          {list.length === 0 ? (
            <div className="bg-well border border-line border-dashed rounded-xs py-4 px-3 text-center text-[11px] text-fg-muted flex items-center justify-center gap-1.5">
              <FolderOpen className="w-3.5 h-3.5 opacity-70" />
              <span>模型库为空。运行热阻反演后，点击上方「保存拟合」即可存入并用于多热源独立 RC 矩阵。</span>
            </div>
          ) : (
            <div className="rcpaths-table-scroll border border-line rounded-xs bg-stage">
              <table className="rcpaths-table">
                <thead>
                  <tr>
                    <th className="w-8 text-center">选</th>
                    <th className="text-left">名称</th>
                    <th className="text-left">参考点</th>
                    <th className="text-left">类型</th>
                    <th className="text-right">Rth (K/W)</th>
                    <th className="text-right">最大 τ (s)</th>
                    <th className="text-right">R²</th>
                    <th className="text-left">来源 / 版本</th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((p) => {
                    const isChecked = chosen.includes(p);
                    const isDetail = p.name === detail;
                    const originText = [p.origin, p.boundary, p.version ? `v${p.version}` : '']
                      .filter(Boolean)
                      .join(' · ');
                    return (
                      <tr key={p.name} className={isDetail ? 'bg-accent/10' : ''}>
                        <td className="text-center">
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={(e) =>
                              select(
                                e.target.checked
                                  ? [...selected, p.name]
                                  : selected.filter((n) => n !== p.name),
                              )
                            }
                            className="accent-accent cursor-pointer"
                          />
                        </td>
                        <td className="text-left">
                          <button
                            type="button"
                            onClick={() => setDetail(isDetail ? '' : p.name)}
                            className={`px-1.5 py-0.5 rounded-xs border font-mono text-[11px] font-semibold cursor-pointer ${
                              isDetail
                                ? 'bg-accent text-accent-fg border-accent'
                                : 'bg-panel hover:bg-hover border-line text-fg'
                            }`}
                            title="点击查看各阶 R / C 参数详情"
                          >
                            {p.name}
                          </button>
                        </td>
                        <td className="text-left text-fg-secondary whitespace-nowrap">
                          {p.plane === 'pad' ? '焊盘' : '结温'}
                        </td>
                        <td className="text-left font-mono text-fg-secondary whitespace-nowrap">
                          {p.kind} ×{p.stages.length}
                        </td>
                        <td className="text-right font-mono font-medium text-fg whitespace-nowrap">
                          {resistance(p).toPrecision(5)}
                        </td>
                        <td className="text-right font-mono text-fg-secondary whitespace-nowrap">
                          {Math.max(0, ...poles(p).map((x) => x.tau)).toPrecision(4)}
                        </td>
                        <td className="text-right font-mono text-fg-secondary whitespace-nowrap">
                          {p.score !== undefined ? p.score.toFixed(4) : '--'}
                        </td>
                        <td
                          className="text-left font-mono text-[11px] text-fg-muted max-w-[220px] truncate"
                          title={originText}
                        >
                          {originText || '--'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Selected Row RC Detail Bar */}
          {detailModel && (
            <div className="bg-well border border-line rounded-xs px-2.5 py-2 space-y-1 text-[11px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono font-semibold text-accent">
                  {detailModel.name} · {detailModel.kind} ×{detailModel.stages.length}
                </span>
                <span className="font-mono text-fg-muted">
                  {detailModel.updated ? new Date(detailModel.updated).toLocaleString() : ''}
                </span>
              </div>
              <div className="flex flex-wrap gap-2 font-mono text-[11px] text-fg-secondary">
                {detailModel.stages.map((s, idx) => (
                  <span key={idx} className="bg-panel border border-line rounded-xs px-1.5 py-0.5 tabular-nums">
                    #{idx + 1}: R={s.r.toPrecision(4)} K/W · C={s.c.toPrecision(4)} J/K
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
