/**
 * Waveform Viewer Pro - Fast Native LTspice `.raw` Channel & Run Picker Modal
 *
 * Uses the zero-allocation Rust header inspector (`inspect_ltspice_raw_native`) so even
 * 500 MB – 2 GB LTspice `.raw` files open their channel/step picker in < 50 ms, allowing
 * engineers to pick ONLY the exact signals & runs they need before Rust extracts them
 * into a shared-timebase `WAVEBIN2` packet.
 */

import type { NativeRawInspectResult } from './desktopBridge';
import { escapeHtml } from '../utils/html';

export interface NativeRawSelectionResult {
  selectedVars: number[];
  selectedRuns: number[];
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function estimateWaveBin2RamBytes(
  info: NativeRawInspectResult,
  selectedVarCount: number,
  selectedRunIndices: Set<number>
): number {
  let runPointsSum = 0;
  for (const r of info.runs) {
    if (selectedRunIndices.has(r.runIndex)) {
      runPointsSum += r.pointCount;
    }
  }
  // 1 shared f64 timebase (8 B/pt) per selected run + f32 values (4 B/pt) per selected variable
  return runPointsSum * (8 + selectedVarCount * 4);
}

/**
 * Shows a responsive, theme-matched channel & run selector modal for large/multi-channel
 * LTspice `.raw` files in Tauri Desktop EXE. Resolves to `{ selectedVars, selectedRuns }`
 * or `null` if cancelled.
 */
export function openNativeRawChannelPickerModal(
  fileName: string,
  info: NativeRawInspectResult
): Promise<NativeRawSelectionResult | null> {
  return new Promise((resolve) => {
    const existing = document.getElementById('nativeRawPickerOverlay');
    if (existing) existing.remove();

    const selectedVars = new Set<number>();
    const defaultVarCount = Math.min(info.variables.length, 6);
    for (let i = 0; i < defaultVarCount; i++) {
      selectedVars.add(info.variables[i].varIndex);
    }

    const selectedRuns = new Set<number>();
    const defaultRunCount =
      info.runs.length <= 1 ? info.runs.length : Math.min(info.runs.length, info.totalPoints > 2_000_000 ? 4 : info.runs.length);
    for (let i = 0; i < defaultRunCount; i++) {
      selectedRuns.add(info.runs[i].runIndex);
    }

    let searchQuery = '';

    const overlay = document.createElement('div');
    overlay.id = 'nativeRawPickerOverlay';
    overlay.className =
      'fixed inset-0 z-[120] bg-black/60 backdrop-blur-[2px] flex items-center justify-center p-4';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '选择要载入的 LTspice RAW 通道');

    const dialog = document.createElement('div');
    dialog.className =
      'w-full max-w-[740px] max-h-[86vh] bg-panel border border-line rounded-md shadow-2xl flex flex-col overflow-hidden text-fg';

    dialog.innerHTML = `
      <div class="px-4 py-3 border-b border-line bg-elevated flex items-center justify-between gap-3 shrink-0">
        <div class="min-w-0">
          <div class="text-sm font-semibold text-fg truncate">Rust 极速载入 — ${escapeHtml(fileName)}</div>
          <div class="text-[11px] font-mono text-fg-muted mt-0.5">
            体积 ${formatByteSize(info.fileSizeBytes)} · ${info.variables.length} 条信号 · ${info.runs.length} 步 (.step) · 总计 ${info.totalPoints.toLocaleString()} 点${info.isDouble ? ' · Double' : ''}
          </div>
        </div>
        <button type="button" data-action="close" class="wvp-btn px-2 py-1 rounded-xs text-xs cursor-pointer">✕</button>
      </div>

      <div class="px-4 py-2.5 border-b border-line bg-well/60 flex flex-wrap items-center gap-2 shrink-0 text-xs">
        <input
          type="text"
          data-role="search"
          placeholder="搜索通道名（如 V(ds)、I(M1)、P(）..."
          class="flex-1 min-w-[180px] px-2.5 py-1 bg-well border border-line rounded-xs text-xs text-fg placeholder:text-fg-muted focus:outline-none focus:border-accent"
        />
        <button type="button" data-quick="top6" class="wvp-btn px-2 py-1 rounded-xs text-[11px] cursor-pointer">前 6 条</button>
        <button type="button" data-quick="voltage" class="wvp-btn px-2 py-1 rounded-xs text-[11px] cursor-pointer">仅电压 (V)</button>
        <button type="button" data-quick="current" class="wvp-btn px-2 py-1 rounded-xs text-[11px] cursor-pointer">仅电流 (A)</button>
        <button type="button" data-quick="all" class="wvp-btn px-2 py-1 rounded-xs text-[11px] cursor-pointer">全选</button>
        <button type="button" data-quick="none" class="wvp-btn px-2 py-1 rounded-xs text-[11px] cursor-pointer">清空</button>
      </div>

      ${
        info.runs.length > 1
          ? `
        <div class="px-4 py-2 border-b border-line bg-panel flex flex-col gap-1.5 shrink-0 text-xs">
          <div class="flex items-center justify-between gap-2">
            <span class="text-[11px] font-semibold text-fg-secondary">仿真步进 (.step Run) 选择（共 ${info.runs.length} 步）</span>
            <div class="flex items-center gap-1.5">
              <button type="button" data-run-quick="first1" class="wvp-btn px-1.5 py-0.5 rounded-xs text-[10px] cursor-pointer">仅第 1 步</button>
              <button type="button" data-run-quick="all" class="wvp-btn px-1.5 py-0.5 rounded-xs text-[10px] cursor-pointer">全部步进</button>
            </div>
          </div>
          <div data-role="run-list" class="flex flex-wrap gap-1.5 max-h-[76px] overflow-y-auto"></div>
        </div>
      `
          : ''
      }

      <div data-role="var-list" class="flex-1 min-h-[200px] max-h-[42vh] overflow-y-auto px-4 py-2 grid grid-cols-1 sm:grid-cols-2 gap-1.5"></div>

      <div class="px-4 py-3 border-t border-line bg-elevated flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div data-role="summary" class="text-[11px] font-mono text-fg-secondary"></div>
        <div class="flex items-center gap-2">
          <button type="button" data-action="cancel" class="wvp-btn px-3 py-1.5 rounded-sm text-xs cursor-pointer">取消</button>
          <button type="button" data-action="confirm" class="wvp-btn-primary px-4 py-1.5 rounded-sm text-xs font-semibold cursor-pointer">载入所选通道</button>
        </div>
      </div>
    `;

    overlay.appendChild(dialog);
    document.body.appendChild(overlay);

    const searchInput = dialog.querySelector('[data-role="search"]') as HTMLInputElement;
    const varListEl = dialog.querySelector('[data-role="var-list"]') as HTMLElement;
    const runListEl = dialog.querySelector('[data-role="run-list"]') as HTMLElement | null;
    const summaryEl = dialog.querySelector('[data-role="summary"]') as HTMLElement;
    const confirmBtn = dialog.querySelector('[data-action="confirm"]') as HTMLButtonElement;

    const cleanup = (result: NativeRawSelectionResult | null) => {
      window.removeEventListener('keydown', onKeyDown, true);
      overlay.remove();
      resolve(result);
    };

    const updateSummary = () => {
      const totalSelectedChannels = selectedVars.size * selectedRuns.size;
      const estBytes = estimateWaveBin2RamBytes(info, selectedVars.size, selectedRuns);
      const isHeavy = estBytes >= 450 * 1024 * 1024;
      summaryEl.innerHTML = `已选 <strong class="text-accent">${selectedVars.size}</strong> 信号 × <strong>${selectedRuns.size}</strong> 步（共 ${totalSelectedChannels} 条曲线） · 预计内存 <strong class="${isHeavy ? 'text-amber-400' : 'text-emerald-400'}">${formatByteSize(estBytes)}</strong>${isHeavy ? '（建议减少勾选以更流畅）' : '（共享时间轴，零精度损失）'}`;
      confirmBtn.disabled = totalSelectedChannels === 0;
      confirmBtn.style.opacity = totalSelectedChannels === 0 ? '0.5' : '1';
    };

    const renderRuns = () => {
      if (!runListEl) return;
      runListEl.innerHTML = '';
      for (const run of info.runs) {
        const checked = selectedRuns.has(run.runIndex);
        const label = document.createElement('label');
        label.className =
          'inline-flex items-center gap-1 px-2 py-0.5 rounded-xs border border-line bg-well text-[11px] font-mono cursor-pointer select-none hover:border-accent';
        label.innerHTML = `<input type="checkbox" class="accent-accent cursor-pointer" ${checked ? 'checked' : ''} /><span>Run ${run.runIndex + 1}</span><span class="text-fg-muted">(${(run.pointCount / 1000).toFixed(run.pointCount >= 10000 ? 0 : 1)}k)</span>`;
        const cb = label.querySelector('input') as HTMLInputElement;
        cb.addEventListener('change', () => {
          if (cb.checked) selectedRuns.add(run.runIndex);
          else selectedRuns.delete(run.runIndex);
          updateSummary();
        });
        runListEl.appendChild(label);
      }
    };

    const renderVars = () => {
      varListEl.innerHTML = '';
      const q = searchQuery.trim().toLowerCase();
      const filtered = q
        ? info.variables.filter(
            (v) =>
              v.name.toLowerCase().includes(q) ||
              v.unit.toLowerCase().includes(q) ||
              v.varType.toLowerCase().includes(q)
          )
        : info.variables;

      if (filtered.length === 0) {
        varListEl.innerHTML =
          '<div class="col-span-full py-6 text-center text-xs text-fg-muted">没有匹配的通道名称</div>';
        return;
      }

      const frag = document.createDocumentFragment();
      for (const v of filtered) {
        const checked = selectedVars.has(v.varIndex);
        const row = document.createElement('label');
        row.className =
          'flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xs border border-line/70 bg-well/70 hover:border-accent cursor-pointer select-none text-xs';
        row.innerHTML = `
          <span class="flex items-center gap-2 min-w-0">
            <input type="checkbox" class="accent-accent cursor-pointer shrink-0" ${checked ? 'checked' : ''} />
            <span class="font-mono truncate text-fg" title="${escapeHtml(v.name)}">${escapeHtml(v.name)}</span>
          </span>
          <span class="text-[10px] font-mono text-fg-muted shrink-0">${escapeHtml(v.unit || v.varType || '')}</span>
        `;
        const cb = row.querySelector('input') as HTMLInputElement;
        cb.addEventListener('change', () => {
          if (cb.checked) selectedVars.add(v.varIndex);
          else selectedVars.delete(v.varIndex);
          updateSummary();
        });
        frag.appendChild(row);
      }
      varListEl.appendChild(frag);
    };

    searchInput.addEventListener('input', () => {
      searchQuery = searchInput.value;
      renderVars();
    });

    dialog.querySelectorAll('[data-quick]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = (btn as HTMLElement).dataset.quick;
        selectedVars.clear();
        if (mode === 'top6') {
          info.variables.slice(0, 6).forEach((v) => selectedVars.add(v.varIndex));
        } else if (mode === 'voltage') {
          info.variables
            .filter((v) => v.unit === 'V' || v.varType.toLowerCase().includes('voltage'))
            .forEach((v) => selectedVars.add(v.varIndex));
        } else if (mode === 'current') {
          info.variables
            .filter((v) => v.unit === 'A' || v.varType.toLowerCase().includes('current'))
            .forEach((v) => selectedVars.add(v.varIndex));
        } else if (mode === 'all') {
          info.variables.forEach((v) => selectedVars.add(v.varIndex));
        }
        renderVars();
        updateSummary();
      });
    });

    dialog.querySelectorAll('[data-run-quick]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = (btn as HTMLElement).dataset.runQuick;
        selectedRuns.clear();
        if (mode === 'first1' && info.runs.length > 0) {
          selectedRuns.add(info.runs[0].runIndex);
        } else if (mode === 'all') {
          info.runs.forEach((r) => selectedRuns.add(r.runIndex));
        }
        renderRuns();
        updateSummary();
      });
    });

    dialog.querySelector('[data-action="close"]')?.addEventListener('click', () => cleanup(null));
    dialog.querySelector('[data-action="cancel"]')?.addEventListener('click', () => cleanup(null));
    confirmBtn.addEventListener('click', () => {
      if (selectedVars.size === 0 || selectedRuns.size === 0) return;
      cleanup({
        selectedVars: Array.from(selectedVars).sort((a, b) => a - b),
        selectedRuns: Array.from(selectedRuns).sort((a, b) => a - b),
      });
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cleanup(null);
      } else if (e.key === 'Enter' && document.activeElement !== searchInput) {
        e.preventDefault();
        e.stopPropagation();
        if (selectedVars.size > 0 && selectedRuns.size > 0) {
          cleanup({
            selectedVars: Array.from(selectedVars).sort((a, b) => a - b),
            selectedRuns: Array.from(selectedRuns).sort((a, b) => a - b),
          });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);

    renderRuns();
    renderVars();
    updateSummary();
    searchInput.focus();
  });
}
