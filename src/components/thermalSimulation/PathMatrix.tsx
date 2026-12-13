import React, { useRef, useState, useSyncExternalStore } from 'react';
import {
  AlertTriangle,
  Download,
  GitMerge,
  Minus,
  Plus,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { library } from '../../integration/thermalLibrary';
import {
  checkPaths,
  coordinates,
  keyOf,
  mapPaths,
  matrixModel,
  poles,
  resistance,
  type PathModel,
  type Paths,
} from '../../modules/thermalSimulation/core/pathMatrix';
import type { StepResponseThermalModel, ThermalResult } from '../../contracts/thermalContracts';
import { downloadJson } from './PathLibrary';

type Props = {
  model: StepResponseThermalModel;
  apply: (m: StepResponseThermalModel) => void;
  result?: ThermalResult | null;
};

function cleanError(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e).replace(/^Error:\s*/i, '');
}

export function PathMatrix({ model, apply }: Props) {
  const list = useSyncExternalStore(library.subscribe, library.read);
  const importRef = useRef<HTMLInputElement>(null);

  const [edit, setEdit] = useState('');
  const [msg, setMsg] = useState('');
  const [view, setView] = useState('热阻');
  const [sizeInput, setSizeInput] = useState<string | null>(null);
  const [pendingShrink, setPendingShrink] = useState<number | null>(null);
  const [confirmZeroMissing, setConfirmZeroMissing] = useState(false);
  const [renamingRow, setRenamingRow] = useState<number | null>(null);
  const [rowLabelDraft, setRowLabelDraft] = useState('');

  const n = model.sourceIds.length;
  const paths = model.paths!;
  const ids = model.sourceIds;
  const { missing, errors, warnings } = checkPaths(paths, n);
  const configuredCount = n * n - missing.length;

  const update = (next: Paths, size = n, labels = model.padLabels) =>
    apply(matrixModel(next, size, labels));

  function switchAllPlane(nextPlane: PathModel['plane']) {
    if (nextPlane === model.referencePlane) return;
    const entries = Object.entries(paths);
    if (entries.length === 0) {
      setMsg('请先配置至少一条热路径后再切换参考面。');
      return;
    }
    const next: Paths = Object.fromEntries(
      entries.map(([k, p]) => [k, { ...p, plane: nextPlane }]),
    );
    update(next);
    setMsg(
      nextPlane === 'pad'
        ? '已将全矩阵路径切换为「焊盘 Pad」参考面，现在可串联 4 阶结→焊盘 RC 同时计算 T_pad 与 T_j。'
        : '已将全矩阵路径切换为「结温 Junction」参考面（直接输出 T_j，不可重复串接 4 阶封装 RC）。',
    );
  }

  function executeResize(size: number) {
    setEdit('');
    setPendingShrink(null);
    setSizeInput(null);
    update(
      Object.fromEntries(
        Object.entries(paths).filter(([key]) => {
          const { i, j } = coordinates(key);
          return i <= size && j <= size;
        }),
      ),
      size,
    );
  }

  function requestResize(size: number) {
    if (size < 1 || size > 50 || !Number.isInteger(size) || size === n) {
      setSizeInput(null);
      return;
    }
    if (size < n) {
      setPendingShrink(size);
      return;
    }
    executeResize(size);
  }

  function fill(mirror: boolean) {
    const next = { ...paths };
    for (const key of missing) {
      const { i, j } = coordinates(key);
      const other = paths[keyOf(j, i)];
      if (i === j) continue;
      if (mirror && other) {
        next[key] = { ...structuredClone(other), name: key, origin: '对称复制 ' + other.name };
      }
      if (!mirror) {
        next[key] = { name: key, plane: model.referencePlane, kind: 'off', stages: [] };
      }
    }
    setConfirmZeroMissing(false);
    update(next);
  }

  function cellValue(p: PathModel | undefined) {
    if (!p) return '缺失';
    if (p.kind === 'off') return '无耦合';
    if (view === '模型名') return p.name;
    if (view === '最大 τ') return Math.max(0, ...poles(p).map((x) => x.tau)).toPrecision(4) + ' s';
    if (view === '阶数') return p.kind + ' ×' + p.stages.length;
    return resistance(p).toPrecision(4) + ' K/W';
  }

  function cellSubtitle(p: PathModel | undefined) {
    if (!p) return '未配置';
    if (p.kind === 'off') return '已关闭';
    if (p.kind === 'R') return '固定 R';
    return `${p.kind} ×${p.stages.length}`;
  }

  const issueParts: string[] = [];
  if (msg) issueParts.push(msg);
  if (missing.length) {
    issueParts.push('缺少 ' + missing.slice(0, 12).join('、') + (missing.length > 12 ? ' …' : ''));
  }
  if (errors.length || warnings.length) {
    issueParts.push([...errors, ...warnings].slice(0, 6).join(' · '));
  }

  return (
    <section className="rcpaths p-2.5 space-y-2.5">
      {/* Row 1: Matrix Size & Sync Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-line">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-fg">
            {n} × {n} 独立 RC 矩阵
          </span>
          <span className="font-mono text-[11px] text-fg-muted tabular-nums">
            {configuredCount}/{n * n} 已配置
          </span>

          <div className="inline-flex items-center bg-panel border border-line rounded-xs overflow-hidden">
            <button
              type="button"
              onClick={() => requestResize(n - 1)}
              disabled={n <= 1}
              title="减少 1 个热源"
              className="px-1.5 py-1 hover:bg-hover text-fg-secondary hover:text-fg disabled:opacity-35 cursor-pointer"
            >
              <Minus className="w-3 h-3" />
            </button>
            {sizeInput !== null ? (
              <input
                type="number"
                min={1}
                max={50}
                value={sizeInput}
                autoFocus
                onChange={(e) => setSizeInput(e.target.value)}
                onBlur={() => requestResize(Math.floor(Number(sizeInput)))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') requestResize(Math.floor(Number(sizeInput)));
                  if (e.key === 'Escape') setSizeInput(null);
                }}
                aria-label="热源数量"
                className="w-11 bg-stage border-x border-line px-1 py-0.5 text-center font-mono text-[11px] text-fg focus:outline-none"
              />
            ) : (
              <button
                type="button"
                onClick={() => setSizeInput(String(n))}
                title="点击直接输入热源数量 (1–50)"
                className="px-2 py-0.5 border-x border-line font-mono text-[11px] text-fg hover:bg-hover cursor-pointer tabular-nums"
              >
                {n} 源
              </button>
            )}
            <button
              type="button"
              onClick={() => requestResize(n + 1)}
              disabled={n >= 50}
              title="增加 1 个热源"
              className="px-1.5 py-1 hover:bg-hover text-fg-secondary hover:text-fg disabled:opacity-35 cursor-pointer"
            >
              <Plus className="w-3 h-3" />
            </button>
          </div>

          <span className="h-4 w-px bg-line hidden sm:inline-block" aria-hidden="true" />

          <div
            className="inline-flex items-center gap-1.5 text-[11px]"
            title="一键切换整张矩阵所有路径的参考测温面：焊盘 Pad 可串联 4 阶结→焊盘 RC；结温 Junction 直接求 Tj"
          >
            <span className="text-fg-muted whitespace-nowrap">参考面</span>
            <div className="inline-flex items-center bg-panel border border-line rounded-xs p-0.5 gap-0.5">
              <button
                type="button"
                onClick={() => switchAllPlane('pad')}
                className={`px-2 py-0.5 rounded-xs text-[11px] whitespace-nowrap cursor-pointer transition-colors ${
                  model.referencePlane === 'pad'
                    ? 'bg-accent text-accent-fg font-semibold'
                    : 'text-fg-secondary hover:text-fg hover:bg-hover/60'
                }`}
              >
                焊盘 Pad
              </button>
              <button
                type="button"
                onClick={() => switchAllPlane('junction')}
                className={`px-2 py-0.5 rounded-xs text-[11px] whitespace-nowrap cursor-pointer transition-colors ${
                  model.referencePlane === 'junction'
                    ? 'bg-accent text-accent-fg font-semibold'
                    : 'text-fg-secondary hover:text-fg hover:bg-hover/60'
                }`}
              >
                结温 Junction
              </button>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              try {
                library.push(list);
                setMsg('');
              } catch (e) {
                setMsg(cleanError(e));
              }
            }}
            className="inline-flex items-center gap-1 px-2 py-1 bg-elevated hover:bg-hover border border-line rounded-xs text-[11px] text-fg cursor-pointer whitespace-nowrap"
          >
            <GitMerge className="w-3 h-3 text-accent" />
            <span>从模型库合并</span>
          </button>

          <button
            type="button"
            onClick={() => downloadJson(Object.values(paths), 'thermal-matrix')}
            className="inline-flex items-center gap-1 px-2 py-1 bg-elevated hover:bg-hover border border-line rounded-xs text-[11px] text-fg-secondary hover:text-fg cursor-pointer whitespace-nowrap"
          >
            <Download className="w-3 h-3" />
            <span>导出路径</span>
          </button>

          <button
            type="button"
            onClick={() => importRef.current?.click()}
            className="inline-flex items-center gap-1 px-2 py-1 bg-elevated hover:bg-hover border border-line rounded-xs text-[11px] text-fg-secondary hover:text-fg cursor-pointer whitespace-nowrap"
          >
            <Upload className="w-3 h-3" />
            <span>导入路径</span>
          </button>
          <button
            type="button"
            disabled={configuredCount === 0}
            onClick={() => {
              setEdit('');
              update({}, n, model.padLabels);
              setMsg('已清空矩阵内全部热阻路径。');
            }}
            title="一键清空当前矩阵中已导入/推送的全部热路径"
            className="inline-flex items-center gap-1 px-2 py-1 bg-elevated hover:bg-hover border border-line rounded-xs text-[11px] text-fg-secondary hover:text-rose-400 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
          >
            <Trash2 className="w-3 h-3" />
            <span>清空矩阵</span>
          </button>
          <input
            ref={importRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (!f) return;
              try {
                const mapped = mapPaths(JSON.parse(await f.text()), paths);
                update(mapped.paths, Math.max(n, mapped.size));
                setMsg('已合并路径文件：' + f.name);
              } catch (err) {
                setMsg(cleanError(err));
              }
            }}
          />
        </div>
      </div>

      {/* Inline Shrink Confirmation (replaces window.confirm) */}
      {pendingShrink !== null && (
        <div className="px-2.5 py-1.5 rounded-xs border wvp-alert-warn flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <span>
            将矩阵从 {n}×{n} 缩小为 {pendingShrink}×{pendingShrink} 会移除末尾热源及其对应行列，确认继续？
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => executeResize(pendingShrink)}
              className="px-2 py-0.5 wvp-alert-danger border rounded-xs font-medium cursor-pointer"
            >
              确认缩减
            </button>
            <button
              type="button"
              onClick={() => {
                setPendingShrink(null);
                setSizeInput(null);
              }}
              className="px-2 py-0.5 bg-elevated border border-line rounded-xs text-fg-secondary cursor-pointer"
            >
              取消
            </button>
          </div>
        </div>
      )}

      {/* Row 2: Concise Guide, Display Metric Selector & Missing-Path Helpers */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <span className="text-fg-secondary">
          行 = 测温位置，列 = 加热源 · 点击单元格编辑 RC 参数，点击行名重命名（各格独立阶跃响应，合并只覆盖同名路径）
        </span>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <label className="inline-flex items-center gap-1.5 text-fg-muted">
            <span>显示</span>
            <select
              value={view}
              onChange={(e) => setView(e.target.value)}
              className="bg-panel border border-line rounded-xs px-2 py-0.5 text-[11px] text-fg cursor-pointer"
            >
              {['热阻', '模型名', '阶数', '最大 τ'].map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>

          {missing.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => fill(true)}
                className="px-2 py-0.5 bg-elevated hover:bg-hover border border-line rounded-xs text-fg cursor-pointer whitespace-nowrap"
              >
                对称补缺
              </button>
              {confirmZeroMissing ? (
                <span className="inline-flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => fill(false)}
                    className="px-2 py-0.5 wvp-alert-warn border rounded-xs font-medium cursor-pointer"
                  >
                    确认设为无耦合
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmZeroMissing(false)}
                    className="px-1.5 py-0.5 bg-elevated border border-line rounded-xs text-fg-muted cursor-pointer"
                  >
                    取消
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmZeroMissing(true)}
                  className="px-2 py-0.5 bg-elevated hover:bg-hover border border-line rounded-xs text-fg-secondary hover:text-fg cursor-pointer whitespace-nowrap"
                >
                  缺失互热设无耦合
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Conditional Diagnostic Banner */}
      {issueParts.length > 0 && (
        <div className="px-2.5 py-1.5 rounded-xs border wvp-alert-warn flex items-start gap-1.5 text-[11px]">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span className="leading-snug">{issueParts.join(' · ')}</span>
        </div>
      )}

      {/* Matrix Grid Table */}
      <div className="rcpaths-table-scroll border border-line rounded-xs bg-stage">
        <table className="rcpaths-table">
          <thead>
            <tr>
              <th className="text-left w-28">测温 ↓ / 热源 →</th>
              {ids.map((id) => (
                <th key={id} className="text-center font-mono min-w-[132px]">
                  {id}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ids.map((id, i) => (
              <tr key={id}>
                <td className="text-left bg-panel/50">
                  {renamingRow === i ? (
                    <input
                      type="text"
                      value={rowLabelDraft}
                      autoFocus
                      onChange={(e) => setRowLabelDraft(e.target.value)}
                      onBlur={() => {
                        const trimmed = rowLabelDraft.trim();
                        if (trimmed) {
                          update(
                            paths,
                            n,
                            model.padLabels.map((l, k) => (k === i ? trimmed : l)),
                          );
                        }
                        setRenamingRow(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                        if (e.key === 'Escape') setRenamingRow(null);
                      }}
                      className="w-24 bg-stage border border-accent rounded-xs px-1.5 py-0.5 font-mono text-[11px] text-fg focus:outline-none"
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setRenamingRow(i);
                        setRowLabelDraft(model.padLabels[i] || id);
                      }}
                      title="点击重命名该测温点"
                      className="px-2 py-1 bg-elevated hover:bg-hover border border-line rounded-xs font-mono text-[11px] font-semibold text-fg cursor-pointer whitespace-nowrap"
                    >
                      {id}
                      {model.padLabels[i] && model.padLabels[i] !== id ? (
                        <span className="font-sans font-normal text-fg-muted ml-1">
                          {model.padLabels[i]}
                        </span>
                      ) : null}
                    </button>
                  )}
                </td>
                {ids.map((col, j) => {
                  const key = keyOf(i + 1, j + 1);
                  const p = paths[key];
                  const cellTone = !p
                    ? 'rcpaths-cell-missing'
                    : p.kind === 'off'
                      ? 'rcpaths-cell-off'
                      : i === j
                        ? 'rcpaths-cell-self'
                        : 'rcpaths-cell-mutual';
                  const isEditing = key === edit;
                  return (
                    <td key={col} className="text-center">
                      <button
                        type="button"
                        onClick={() => setEdit(isEditing ? '' : key)}
                        className={`w-full max-w-[220px] mx-auto block px-2.5 py-1.5 rounded-xs border text-left transition-colors cursor-pointer ${cellTone} ${
                          isEditing ? 'ring-2 ring-accent border-accent' : 'hover:border-accent'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 text-[10.5px]">
                          <span className="font-mono font-semibold">{key}</span>
                          <span className="font-mono opacity-75">{cellSubtitle(p)}</span>
                        </div>
                        <div className="font-mono text-xs font-semibold tabular-nums mt-0.5 truncate">
                          {cellValue(p)}
                        </div>
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Inline Cell Path Editor */}
      {edit && (
        <Editor
          key={edit + JSON.stringify(paths[edit])}
          id={edit}
          initial={paths[edit]}
          list={list}
          plane={model.referencePlane}
          onClose={() => setEdit('')}
          save={(k, p) => {
            const next = { ...paths };
            if (p) next[k] = p;
            else delete next[k];
            update(next);
            setEdit('');
          }}
        />
      )}
    </section>
  );
}

function Editor({
  id,
  initial,
  list,
  plane,
  onClose,
  save,
}: {
  id: string;
  initial?: PathModel;
  list: PathModel[];
  plane: PathModel['plane'];
  onClose: () => void;
  save: (id: string, p?: PathModel) => void;
}) {
  const { i, j } = coordinates(id);
  const [p, set] = useState<PathModel>(
    initial ?? { name: id, kind: 'Foster', plane, stages: [{ r: 1, c: 1 }] },
  );

  let error = '';
  let preview = '';
  try {
    const terms = poles(p);
    preview = [0.001, 0.1, 1, 10, 100]
      .map(
        (t) =>
          `${t}s: ` +
          terms.reduce((a, x) => a + x.r * (x.tau ? -Math.expm1(-t / x.tau) : 1), 0).toPrecision(4),
      )
      .join('  ·  ');
  } catch (e) {
    error = cleanError(e);
  }

  const commit = (k: string) => save(k, { ...p, name: k, updated: new Date().toISOString() });

  return (
    <div className="bg-panel border border-accent/60 rounded-sm p-2.5 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-1.5 border-b border-line">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-xs font-semibold text-accent">
            编辑 {id}
          </span>
          <span className="text-[11px] text-fg-secondary font-mono">
            Q{j} 加热 → Q{i} 测温
          </span>

          <select
            value=""
            onChange={(e) => {
              if (e.target.value) set(structuredClone(list[+e.target.value]));
            }}
            className="bg-well border border-line rounded-xs px-2 py-0.5 text-[11px] text-fg cursor-pointer"
          >
            <option value="">从模型库套用…</option>
            {list.map((m, k) => (
              <option key={k} value={k}>
                {m.name} ({m.kind} ×{m.stages.length})
              </option>
            ))}
          </select>

          <select
            value={p.kind}
            onChange={(e) => {
              const kind = e.target.value as PathModel['kind'];
              const stages = p.stages.length ? p.stages : [{ r: 1, c: 1 }];
              set({
                ...p,
                kind,
                stages: kind === 'off' ? [] : kind === 'R' ? stages.slice(0, 1) : stages,
              });
            }}
            className="bg-well border border-line rounded-xs px-2 py-0.5 font-mono text-[11px] text-fg cursor-pointer"
          >
            {['Foster', 'Cauer', 'R', ...(i === j ? [] : ['off'])].map((k) => (
              <option key={k} value={k}>
                {k === 'off' ? '无耦合' : k}
              </option>
            ))}
          </select>

          <select
            value={p.plane}
            onChange={(e) => set({ ...p, plane: e.target.value as PathModel['plane'] })}
            className="bg-well border border-line rounded-xs px-2 py-0.5 text-[11px] text-fg cursor-pointer"
          >
            <option value="pad">焊盘 Pad</option>
            <option value="junction">结温 Junction</option>
          </select>

          {['Foster', 'Cauer'].includes(p.kind) && (
            <button
              type="button"
              onClick={() => set({ ...p, stages: [...p.stages, { r: 1, c: 1 }] })}
              className="inline-flex items-center gap-0.5 px-2 py-0.5 bg-elevated hover:bg-hover border border-line rounded-xs text-[11px] text-accent cursor-pointer"
            >
              <Plus className="w-3 h-3" />
              <span>增阶</span>
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={onClose}
          aria-label="关闭路径编辑"
          className="p-0.5 text-fg-muted hover:text-fg cursor-pointer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Stage Inputs */}
      {p.stages.length > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5">
          {p.stages.map((s, k) => {
            const tau = s.r > 0 && s.c > 0 ? s.r * s.c : NaN;
            return (
              <div
                key={k}
                className="flex flex-wrap items-center gap-2 bg-well border border-line rounded-xs px-2 py-1 text-[11px] font-mono"
              >
                <span className="text-fg-muted w-6 shrink-0">#{k + 1}</span>
                <label className="inline-flex items-center gap-1 text-fg-secondary">
                  <span>R</span>
                  <input
                    type="number"
                    step="any"
                    value={s.r || ''}
                    onChange={(e) =>
                      set({
                        ...p,
                        stages: p.stages.map((a, h) =>
                          h === k ? { ...a, r: Number(e.target.value) } : a,
                        ),
                      })
                    }
                    className="w-20 bg-panel border border-line rounded-xs px-1.5 py-0.5 text-fg text-right tabular-nums"
                  />
                  <span className="text-fg-muted text-[10px]">K/W</span>
                </label>

                {p.kind !== 'R' && (
                  <label className="inline-flex items-center gap-1 text-fg-secondary">
                    <span>C</span>
                    <input
                      type="number"
                      step="any"
                      value={s.c || ''}
                      onChange={(e) =>
                        set({
                          ...p,
                          stages: p.stages.map((a, h) =>
                            h === k ? { ...a, c: Number(e.target.value) } : a,
                          ),
                        })
                      }
                      className="w-20 bg-panel border border-line rounded-xs px-1.5 py-0.5 text-fg text-right tabular-nums"
                    />
                    <span className="text-fg-muted text-[10px]">J/K</span>
                  </label>
                )}

                {p.kind !== 'R' && Number.isFinite(tau) && (
                  <span className="text-[10.5px] text-fg-muted tabular-nums ml-auto">
                    τ={tau.toPrecision(3)}s
                  </span>
                )}

                {p.stages.length > 1 && (
                  <button
                    type="button"
                    onClick={() => set({ ...p, stages: p.stages.filter((_, h) => h !== k) })}
                    title="删除此阶"
                    className="p-0.5 text-fg-muted hover:text-rose-400 cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Origin & Zth Step Preview */}
      <div className="space-y-1 text-[11px]">
        {(p.origin || p.boundary) && (
          <div className="text-fg-muted font-mono truncate">
            来源：{[p.origin, p.boundary].filter(Boolean).join(' · ')}
          </div>
        )}
        <div
          className={`px-2 py-1 rounded-xs border font-mono tabular-nums ${
            error
              ? 'wvp-alert-danger'
              : 'bg-well border-line text-fg-secondary'
          }`}
        >
          {error || `Zθ(t) 阶跃预览 (K/W)  |  ${preview}`}
        </div>
      </div>

      {/* Action Buttons */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={!!error}
            onClick={() => commit(id)}
            className="wvp-btn-primary px-3 py-1 rounded-xs text-[11px] font-medium cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
          >
            保存路径
          </button>
          {i !== j && (
            <button
              type="button"
              disabled={!!error}
              onClick={() => commit(keyOf(j, i))}
              className="px-2.5 py-1 bg-elevated hover:bg-hover border border-line rounded-xs text-[11px] text-fg cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
            >
              同步复制到 {keyOf(j, i)}
            </button>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => save(id)}
            className="px-2.5 py-1 bg-elevated hover:bg-hover border border-line rounded-xs text-[11px] text-fg-secondary hover:text-fg cursor-pointer"
          >
            清除此格
          </button>
          <button
            type="button"
            onClick={onClose}
            className="px-2.5 py-1 bg-panel hover:bg-hover border border-line rounded-xs text-[11px] text-fg-muted hover:text-fg cursor-pointer"
          >
            取消
          </button>
        </div>
      </div>
    </div>
  );
}
