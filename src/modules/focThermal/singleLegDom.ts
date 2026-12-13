/**
 * WAVE-Test Tab 4 「4. 单桥臂功耗」 DOM Controller & Canvas Renderer
 *
 * Encapsulates:
 * - Single-phase (A / B / C) half-bridge leg power loss workflow with user-supplied Tj_HS / Tj_LS
 *   (bypassing all thermal network, Tj rise, heatsink, mission-profile, stall-thermal, and derating UI)
 * - Hover provenance indicators (`直提` / `估算` / `缺数`) next to prefilled MOSFET / operating parameters
 * - LTspice multi-temperature `.raw` + `.log` (or active scope channels / built-in 3-temp demo)
 *   auto-prefill confirmation modal that never silently overwrites user-modified fields or DPT LUTs
 * - Synchronized HS + LS waveform attribution calibration & audit (current reversal, DPWM clamp,
 *   dead-time freewheeling, Eoss/Qrr non-double-counting)
 * - 3-view HiDPI canvas renderer (`P(θ)` electrical cycle, `HS/LS` component bars, `实测 vs 模型校验`)
 * - Dual-mode Half-Bridge Temp-Power `.lib` exporter dropdown (Mode A + Mode B, `.lib` only — no `.asy`/`.cir`)
 */

import type { WaveformChannel, TabState } from '../../types/models';
import type { DptOperatingPoint } from '../dptAnalyzer';
import {
  solveSingleLegPowerLoss,
  calibrateHalfBridgeSwitchingFromWaveforms,
  type SingleLegPhase,
  type SingleLegPowerLossResult,
  type HalfBridgeWaveformCalibration,
  type SingleLegOperatingPoint,
} from './singleLegLoss';
import {
  extractLtspiceMosPrefillFromChannels,
  extractLtspiceMosPrefillFromRawAndLog,
  generateHalfBridgeTempSweepDemoChannels,
  type LtspicePrefillResult,
  type PrefillFieldKey,
  type PrefillFieldResult,
  type HalfBridgeTempSweepRow,
} from './ltspiceMosPrefill';
import {
  generateHalfBridgeTempPowerLib,
  evaluateModeAScaledPower,
  type HalfBridgeLibExportMode,
  type HalfBridgeLibExportResult,
} from './halfBridgeLibExporter';
import type { DptAnalysisResult } from '../dptAnalyzer';
import type { MosWaveformLossResult } from '../mosWaveformLoss';
import {
  resolveSingleLegAutoSync,
  UNIFIED_PROVENANCE_LABEL,
  type SingleLegAutoFieldKey,
  type SingleLegAutoSyncResult,
  type UnifiedProvenanceCategory,
} from './singleLegAutoSync';
import type { GlobalChannelMapState } from '../thermalChannelMatcher';
import {
  evaluateSharedCossState,
  type SharedCossEvaluation,
  type SharedCossMode,
} from '../sharedCossController';
import type { FocControlParams, FocMosParams } from './types';

function makeWaveformTab(
  id: string,
  fileName: string,
  channels: Record<string, WaveformChannel>,
  drawOrder: string[]
): TabState {
  const firstId = drawOrder[0] || '';
  const firstLen = firstId && channels[firstId] ? channels[firstId].t.length : 0;
  return {
    id,
    fileName,
    channels,
    drawOrder,
    activeChannelId: firstId || undefined,
    separateView: true,
    plotMode: 'time',
    view: { startIndex: 0, endIndex: Math.max(1, firstLen) },
    cursors: { enabled: false, mode: 'off', x1: null, x2: null, y1: null, y2: null, trackingChannel: firstId || null },
    measurementGate: 'view',
    selectedMeasurements: [],
    triggerConfig: { enabled: false, channelId: firstId, type: 'rising', level: 5, positionPercent: 10 },
    fftOptions: { window: 'hann', scale: 'db', range: 'view', removeDC: true, zeroPadding: 1 },
    motorConfig: { enabled: false, rpm: null, polePairs: null },
    annotations: [],
    annotationMode: false,
    annotationsVisible: true,
    isOverlap: false,
  };
}

export interface SingleLegDomHost {
  getActiveTab: () => TabState | null;
  addTab: (tab: TabState) => void;
  showToast: (msg: string, type?: 'info' | 'warn' | 'error') => void;
  readMosAndCtrl: () => { mos: FocMosParams; ctrl: FocControlParams };
  isDptLutActive: () => boolean;
  getDptMatrix: () => DptOperatingPoint[];
  getLastDptResult: () => DptAnalysisResult | null;
  getDptOverrides: () => {
    avgFswHz?: number;
    measuredFswKhz?: number | null;
    deadTimeNs?: number;
    vsdV?: number;
  };
  getLastLossWaveformResult: () => MosWaveformLossResult | null;
  getLossEossUj: () => number | null;
  getGlobalChannelMap?: () => GlobalChannelMapState;
  onSharedCossChanged?: (ev: SharedCossEvaluation) => void;
  syncSharedRdsModule: () => void;
  getCanvasTheme: () => {
    bg: string;
    grid: string;
    axis: string;
    text: string;
    muted: string;
    tooltipBg: string;
    tooltipBorder: string;
  };
  onStateChanged: () => void;
}

type SingleLegCanvasView = 'profile' | 'breakdown' | 'calibration';
type ProvenanceFieldKey = PrefillFieldKey | SingleLegAutoFieldKey;

interface FieldProvenanceRecord {
  category: UnifiedProvenanceCategory | 'override' | 'missing';
  label: string;
  tooltip: string;
}

const PREFILL_FIELD_INPUT_MAP: Partial<Record<ProvenanceFieldKey, string>> = {
  rdsOn25Mohm: 'focRdsInput',
  alphaPctPerC: 'focAlphaInput',
  vsdV: 'focVsdInput',
  vgsHighV: 'focRdsOperatingVgsInput',
  rds25RefVgsV: 'focRds25ReferenceVgsInput',
  fswKhz: 'focFswKhzInput',
  tDeadNs: 'focTdeadNsInput',
  vBusV: 'focVbusConstInput',
  eossUj: 'focEossInput',
  eSwUj: 'focEswInput',
  qRrNc: 'focQrrInput',
  vRefV: 'focVrefInput',
  iRefA: 'focIrefInput',
  qrrIrefA: 'focQrrIrefInput',
  phaseCurrentPeakA: 'focLegPhaseCurrentPeakInput',
  iqPeakA: 'focLegIqPeakInput',
  idPeakA: 'focLegIdPeakInput',
  feHz: 'focLegFeHzInput',
  modDepthM: 'focModDepthInput',
};

const PREFILL_PROVENANCE_BADGE_MAP: Partial<Record<ProvenanceFieldKey, string>> = {
  rdsOn25Mohm: 'focProvBadge_rdsOn25Mohm',
  alphaPctPerC: 'focProvBadge_alphaPctPerC',
  vsdV: 'focProvBadge_vsdV',
  vgsHighV: 'focProvBadge_vgsHighV',
  rds25RefVgsV: 'focProvBadge_rds25RefVgsV',
  fswKhz: 'focProvBadge_fswKhz',
  tDeadNs: 'focProvBadge_tDeadNs',
  vBusV: 'focProvBadge_vBusV',
  eossUj: 'focProvBadge_eossUj',
  eSwUj: 'focProvBadge_eSwUj',
  qRrNc: 'focProvBadge_qRrNc',
  vRefV: 'focProvBadge_vRefV',
  iRefA: 'focProvBadge_iRefA',
  qrrIrefA: 'focProvBadge_qrrIrefA',
  phaseCurrentPeakA: 'focProvBadge_phaseCurrentPeakA',
  iqPeakA: 'focProvBadge_iqPeakA',
  idPeakA: 'focProvBadge_idPeakA',
  feHz: 'focProvBadge_feHz',
};

function escHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtW(w: number): string {
  if (!Number.isFinite(w)) return '--';
  if (Math.abs(w) >= 100) return `${w.toFixed(1)} W`;
  if (Math.abs(w) >= 10) return `${w.toFixed(2)} W`;
  return `${w.toFixed(3)} W`;
}

function prepareHiDpiCanvas(
  canvas: HTMLCanvasElement
): { ctx: CanvasRenderingContext2D; w: number; h: number } | null {
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(240, Math.floor(rect.width));
  const h = Math.max(160, Math.floor(rect.height));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

export class SingleLegDomController {
  private host: SingleLegDomHost;
  private phase: SingleLegPhase = 'A';
  private canvasView: SingleLegCanvasView = 'profile';
  private lastResult: SingleLegPowerLossResult | null = null;
  private lastError: string | null = null;
  private waveformCalibration: HalfBridgeWaveformCalibration | null = null;
  private sweepRows: HalfBridgeTempSweepRow[] = [];
  private lastLibExport: HalfBridgeLibExportResult | null = null;
  private pendingPrefill: LtspicePrefillResult | null = null;
  private pendingPrefillFileLabel: string = '';
  private pendingRawFile: File | null = null;
  private pendingLogFile: File | null = null;
  private fieldProvenance = new Map<ProvenanceFieldKey, FieldProvenanceRecord>();
  private userEditedInputs = new Set<string>();
  private lastAutoSync: SingleLegAutoSyncResult | null = null;
  private lastAutoSyncFingerprint: string = '';
  private initialized = false;

  constructor(host: SingleLegDomHost) {
    this.host = host;
  }

  public init(): void {
    if (this.initialized) return;
    this.initialized = true;
    this.bindControls();
    this.bindPrefillModal();
    this.bindLibExport();
    this.trackManualEdits();
    this.syncSharedCossCardUI();
    // Initial calculation so Tab 4 always renders immediate, real single-leg results on first open
    this.recalculate();
  }

  public markDeviceConfigFields(keys: ProvenanceFieldKey[], detail: string): void {
    for (const k of keys) {
      const inputId = PREFILL_FIELD_INPUT_MAP[k];
      if (inputId) this.userEditedInputs.delete(inputId);
      this.fieldProvenance.set(k, {
        category: 'device_config',
        label: UNIFIED_PROVENANCE_LABEL.device_config,
        tooltip: detail,
      });
    }
    this.renderAllProvenanceBadges();
    this.syncSharedCossCardUI();
  }

  public getLastResult(): SingleLegPowerLossResult | null {
    return this.lastResult;
  }

  public getWaveformCalibration(): HalfBridgeWaveformCalibration | null {
    return this.waveformCalibration;
  }

  public getSweepRows(): HalfBridgeTempSweepRow[] {
    return this.sweepRows;
  }

  public getPhase(): SingleLegPhase {
    return this.phase;
  }

  public getTjPair(): { tjHighC: number; tjLowC: number } {
    const tjH = this.readNumber('focTjHighInput', 100);
    const sync = (document.getElementById('focTjSyncChk') as HTMLInputElement | null)?.checked ?? true;
    const tjL = sync ? tjH : this.readNumber('focTjLowInput', tjH);
    return { tjHighC: tjH, tjLowC: tjL };
  }

  /**
   * Called when FOC DynoLab hands off an operating point to Tab 4.
   */
  public applyExternalOperatingPoint(op: {
    mode?: 'rotating' | 'locked_rotor';
    iqPeakA: number;
    idPeakA?: number;
    electricalFrequencyHz?: number;
    electricalAngleDeg?: number;
  }): void {
    const setVal = (id: string, val: string | number) => {
      const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
      if (el) el.value = String(val);
    };
    const mode = op.mode ?? ((op.electricalFrequencyHz ?? 0) > 1e-9 ? 'rotating' : 'locked_rotor');
    setVal('focLegOpModeSelect', mode);
    const iqVal = Number.isFinite(op.iqPeakA) ? op.iqPeakA : 30;
    const idVal = Number.isFinite(op.idPeakA ?? 0) ? (op.idPeakA ?? 0) : 0;
    const iMag = Math.hypot(iqVal, idVal);
    setVal('focLegPhaseCurrentPeakInput', iMag.toFixed(2));
    setVal('focLegIqPeakInput', iqVal.toFixed(2));
    setVal('focLegIdPeakInput', idVal.toFixed(2));
    this.fieldProvenance.set('iqPeakA', {
      category: 'waveform',
      label: UNIFIED_PROVENANCE_LABEL.waveform,
      tooltip: '来自 FOC 测功台交轴电流 Iq 传递。',
    });
    this.fieldProvenance.set('idPeakA', {
      category: 'waveform',
      label: UNIFIED_PROVENANCE_LABEL.waveform,
      tooltip: '来自 FOC 测功台直轴电流 Id 传递。',
    });
    setVal(
      'focLegFeHzInput',
      Number.isFinite(op.electricalFrequencyHz ?? 100) ? (op.electricalFrequencyHz ?? 100).toFixed(1) : '100'
    );
    if (op.electricalAngleDeg !== undefined && Number.isFinite(op.electricalAngleDeg)) {
      setVal('focSteadyAngleInput', op.electricalAngleDeg.toFixed(1));
    }
    this.renderAllProvenanceBadges();
    this.syncLockedRotorVisibility();
    this.recalculate();
  }

  public onDptSync(): void {
    this.syncFromUpstreamSources({ reason: 'dpt', force: false, silent: true });
  }

  /**
   * Automatically pulls upstream measurements (Tab 5 DPT -> Tab 2 Loss -> Active Scope channels)
   * when entering Tab 4 if any upstream source has changed since last sync.
   * Never overwrites inputs manually edited by the user unless force=true.
   */
  public autoSyncOnTabEnter(): void {
    const fp = this.computeUpstreamFingerprint();
    if (!fp || fp === this.lastAutoSyncFingerprint) return;
    this.syncFromUpstreamSources({ reason: 'auto', force: false, silent: true });
  }

  private computeUpstreamFingerprint(): string {
    const tab = this.host.getActiveTab();
    const dpt = this.host.getLastDptResult();
    const loss = this.host.getLastLossWaveformResult();
    const lossEoss = this.host.getLossEossUj();
    const ov = this.host.getDptOverrides();
    if (!tab && !dpt && !loss && lossEoss === null) return '';
    return [
      tab ? `${tab.id}:${tab.drawOrder.length}` : 'notab',
      dpt && dpt.valid ? `dpt:${dpt.eSwTotalUj.toFixed(3)}:${dpt.vBusSteadyV.toFixed(2)}:${dpt.iLoadA.toFixed(2)}:${ov.avgFswHz ?? ''}:${ov.deadTimeNs ?? ''}:${ov.vsdV ?? ''}` : 'nodpt',
      this.host.isDptLutActive() ? `lut:${this.host.getDptMatrix().length}` : 'nolut',
      loss && loss.valid ? `loss:${loss.completeCycleCount}:${loss.eTurnOnJ.toFixed(7)}:${loss.eTurnOffJ.toFixed(7)}` : 'noloss',
      lossEoss !== null ? `eoss:${lossEoss}` : 'noeoss',
    ].join('|');
  }

  public syncFromUpstreamSources(opts: {
    reason: 'dpt' | 'loss' | 'scope' | 'auto' | 'manual_sync' | 'reset';
    force?: boolean;
    silent?: boolean;
  }): number {
    const force = Boolean(opts.force);
    const tab = this.host.getActiveTab();
    const synced = resolveSingleLegAutoSync({
      dptResult: this.host.getLastDptResult(),
      dptLutActive: this.host.isDptLutActive(),
      dptLutCount: this.host.getDptMatrix().length,
      dptOverrides: this.host.getDptOverrides(),
      lossWaveformResult: this.host.getLastLossWaveformResult(),
      lossEossUj: this.host.getLossEossUj(),
      scopeChannels: tab?.channels ?? null,
      scopeDrawOrder: tab?.drawOrder ?? [],
      existingDptLutActive: this.host.isDptLutActive(),
      globalMap: this.host.getGlobalChannelMap?.() ?? null,
      selectedPhase: this.phase,
      rotorAngleOffsetDeg: this.readNumber('focRotorAngleOffsetInput', 0),
    });

    this.lastAutoSync = synced;
    this.lastAutoSyncFingerprint = this.computeUpstreamFingerprint();

    if (force) {
      this.userEditedInputs.clear();
    }

    const setVal = (id: string, val: string) => {
      const el = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null;
      if (el) el.value = val;
    };

    let appliedCount = 0;
    let skippedManualCount = 0;

    for (const [k, field] of Object.entries(synced.fields) as Array<
      [SingleLegAutoFieldKey, NonNullable<SingleLegAutoSyncResult['fields'][SingleLegAutoFieldKey]>]
    >) {
      const inputId = PREFILL_FIELD_INPUT_MAP[k];
      if (!inputId) continue;

      if (!force && this.userEditedInputs.has(inputId)) {
        skippedManualCount++;
        this.fieldProvenance.set(k, {
          category: 'override',
          label: '手改',
          tooltip: `已手动覆盖自动测得值（自动值：${field.formatted}，${field.badgeLabel}）。点击上方「恢复自动值」可一键还原。`,
        });
        continue;
      }

      setVal(inputId, field.formatted);
      this.fieldProvenance.set(k, {
        category: field.provenanceCategory,
        label: field.badgeLabel,
        tooltip: field.tooltip,
      });
      appliedCount++;
    }

    // Update directional dual-gate dead-time readout when available
    this.renderDeadTimeDirectionSummary(synced.motorTools);

    // Apply extracted Rds(on)-Tj curve when available and not manually edited
    if (synced.rdsCurveJson && (force || !this.userEditedInputs.has('focRdsTempCurveJsonInput'))) {
      setVal('focRdsTempCurveJsonInput', synced.rdsCurveJson);
    }

    // Apply recommended anti-double-count flags when Esw came from DPT / Loss / Scope port integration
    if (synced.eonIncludesQrrRecommended !== null) {
      const chk = document.getElementById('focEonIncludesQrrChk') as HTMLInputElement | null;
      if (chk) chk.checked = synced.eonIncludesQrrRecommended;
    }
    if (synced.eossIncludedRecommended !== null) {
      const chk = document.getElementById('focEossIncludedChk') as HTMLInputElement | null;
      if (chk) chk.checked = synced.eossIncludedRecommended;
    }
    if (synced.rdsConfirmedRecommended) {
      const chk = document.getElementById('focRdsConfirmedChk') as HTMLInputElement | null;
      if (chk) chk.checked = true;
    }

    if (synced.sweepRows.length > 0) {
      this.sweepRows = synced.sweepRows;
    }
    if (synced.waveformCalibration) {
      this.waveformCalibration = synced.waveformCalibration;
    }

    this.host.syncSharedRdsModule();
    this.renderAllProvenanceBadges();
    this.updateResetAutoButtonVisibility();
    this.renderPrefillSummaryBar();
    this.recalculate();

    if (!opts.silent) {
      if (appliedCount > 0) {
        const skipNote = skippedManualCount > 0 ? `（保留 ${skippedManualCount} 项手改值）` : '';
        this.host.showToast(
          `已自动同步 ${appliedCount} 项实测参数${synced.sourceChips.length ? `（来源：${synced.sourceChips.join(' / ')}）` : ''}${skipNote}。`,
          'info'
        );
      } else {
        this.host.showToast('当前尚无可同步的 DPT、损耗页或示波器实测参数，请先运行分析或载入波形。', 'warn');
      }
    }

    return appliedCount;
  }

  private updateResetAutoButtonVisibility(): void {
    const btn = document.getElementById('focResetAutoSyncBtn');
    if (!btn) return;
    const hasManualOverrideOfAuto =
      this.lastAutoSync !== null &&
      Array.from(this.userEditedInputs).some((inputId) =>
        Object.entries(this.lastAutoSync!.fields).some(([k]) => PREFILL_FIELD_INPUT_MAP[k as SingleLegAutoFieldKey] === inputId)
      );
    btn.classList.toggle('hidden', !hasManualOverrideOfAuto);
  }

  private renderDeadTimeDirectionSummary(mt: SingleLegAutoSyncResult['motorTools']): void {
    const el = document.getElementById('focDeadTimeDirSummary');
    if (!el) return;
    if (!mt || (mt.tDeadHighToLowNs === null && mt.tDeadLowToHighNs === null)) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    const parts: string[] = [];
    if (mt.tDeadHighToLowNs !== null) {
      parts.push(`高关→低开 ${mt.tDeadHighToLowNs.toFixed(0)} ns`);
    }
    if (mt.tDeadLowToHighNs !== null) {
      parts.push(`低关→高开 ${mt.tDeadLowToHighNs.toFixed(0)} ns`);
    }
    el.textContent = `双门极插值死区：${parts.join(' · ')}`;
    el.title = mt.tDeadTooltip || '';
    el.classList.remove('hidden');
  }

  public onMosParamChanged(): void {
    this.syncSharedCossCardUI();
    this.recalculate();
  }

  public syncSharedCossCardUI(): SharedCossEvaluation {
    const mode = ((document.getElementById('focEossCurveModeSelect') as HTMLSelectElement | null)?.value || 'scalar') as SharedCossMode;
    const toggle = (id: string, show: boolean) => {
      const el = document.getElementById(id);
      if (el) el.classList.toggle('hidden', !show);
    };
    toggle('focConstCossWrap', mode === 'const_coss');
    toggle('focEossPairsWrap', mode === 'custom_coss' || mode === 'custom_qoss' || mode === 'custom_eoss' || mode === 'preset_si_80v' || mode === 'preset_sic_650v');
    toggle('focEossJsonWrap', mode === 'custom_json');
    toggle('focEossCsvWrap', mode === 'custom_csv');

    const vRefV = this.readNumber('focVrefInput', this.readNumber('focVbusConstInput', 48));
    const scalarRaw = (document.getElementById('focEossInput') as HTMLInputElement | null)?.value?.trim() || '';
    const scalarVal = scalarRaw ? Number(scalarRaw) : null;
    const constRaw = (document.getElementById('focConstCossPfInput') as HTMLInputElement | null)?.value?.trim() || '';
    const constPf = constRaw ? Number(constRaw) : null;

    const ev = evaluateSharedCossState(
      {
        mode,
        scalarEossUj: scalarVal !== null && Number.isFinite(scalarVal) ? scalarVal : null,
        constCossPf: constPf !== null && Number.isFinite(constPf) ? constPf : null,
        inlinePairsText: (document.getElementById('focEossCurveInput') as HTMLInputElement | null)?.value || '',
        jsonText: (document.getElementById('focEossCurveJsonInput') as HTMLTextAreaElement | null)?.value || '',
        csvText: (document.getElementById('focEossCurveCsvInput') as HTMLTextAreaElement | null)?.value || '',
        csvKind: ((document.getElementById('focEossCsvKindSelect') as HTMLSelectElement | null)?.value || 'coss_pf') as 'eoss_uj' | 'qoss_nc' | 'coss_pf',
        csvVoltageUnit: ((document.getElementById('focEossCsvVoltageUnitSelect') as HTMLSelectElement | null)?.value || 'V') as 'V' | 'mV',
        csvValueUnit: ((document.getElementById('focEossCsvValueUnitSelect') as HTMLSelectElement | null)?.value || 'pF') as 'uJ' | 'nJ' | 'mJ' | 'nC' | 'uC' | 'pF' | 'nF',
      },
      vRefV
    );

    const previewEl = document.getElementById('sharedCossLivePreview');
    if (previewEl) {
      if (ev.error) {
        previewEl.className = 'text-[10px] font-mono text-rose-300 tabular-nums';
        previewEl.textContent = `⚠ ${ev.error}`;
      } else {
        previewEl.className = ev.isConstantApprox
          ? 'text-[10px] font-mono text-amber-200 tabular-nums'
          : 'text-[10px] font-mono text-sky-200 tabular-nums';
        previewEl.textContent = ev.summaryText;
      }
    }
    const approxTag = document.getElementById('sharedCossApproxTag');
    if (approxTag) {
      if (ev.isConstantApprox && ev.eossAtRefUj !== null) {
        approxTag.textContent = '常电容近似';
        approxTag.className = 'font-mono text-[9px] text-amber-300 shrink-0';
        approxTag.classList.remove('hidden');
      } else if (ev.eossCurve && !ev.isConstantApprox) {
        approxTag.textContent = '曲线积分';
        approxTag.className = 'font-mono text-[9px] text-sky-300 shrink-0';
        approxTag.classList.remove('hidden');
      } else {
        approxTag.classList.add('hidden');
      }
    }

    this.host.onSharedCossChanged?.(ev);
    return ev;
  }

  private readNumber(id: string, fallback: number): number {
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (!el) return fallback;
    const raw = el.value.trim();
    if (!raw) return fallback;
    const v = Number(raw);
    return Number.isFinite(v) ? v : fallback;
  }

  private readOptionalNumber(id: string): number | null {
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (!el) return null;
    const raw = el.value.trim();
    if (!raw) return null;
    const v = Number(raw);
    return Number.isFinite(v) ? v : null;
  }

  private readOperatingPoint(): SingleLegOperatingPoint {
    const modeEl = document.getElementById('focLegOpModeSelect') as HTMLSelectElement | null;
    const mode = (modeEl?.value === 'locked_rotor' ? 'locked_rotor' : 'rotating') as 'rotating' | 'locked_rotor';
    const rawIq = this.readOptionalNumber('focLegIqPeakInput');
    const rawId = this.readOptionalNumber('focLegIdPeakInput');
    const phasePeakA = Math.max(0, this.readNumber('focLegPhaseCurrentPeakInput', 30));
    const hasExplicitDq = rawIq !== null || rawId !== null;
    const iqPeakA = hasExplicitDq ? (rawIq ?? 0) : phasePeakA;
    const idPeakA = hasExplicitDq ? (rawId ?? 0) : 0;
    const electricalFrequencyHz = mode === 'locked_rotor' ? 0 : Math.max(0.1, this.readNumber('focLegFeHzInput', 100));
    const electricalAngleDeg = this.readNumber('focSteadyAngleInput', 90);
    return {
      mode,
      iqPeakA,
      idPeakA,
      electricalFrequencyHz,
      electricalAngleDeg,
    };
  }

  private syncLockedRotorVisibility(): void {
    const mode = (document.getElementById('focLegOpModeSelect') as HTMLSelectElement | null)?.value;
    const angleWrap = document.getElementById('focSteadyAngleWrap');
    const feWrap = document.getElementById('focLegFeWrap');
    if (angleWrap) {
      angleWrap.classList.toggle('hidden', mode !== 'locked_rotor');
    }
    if (feWrap) {
      feWrap.classList.toggle('hidden', mode === 'locked_rotor');
    }
  }

  private syncTjInputs(): void {
    const syncChk = document.getElementById('focTjSyncChk') as HTMLInputElement | null;
    const tjH = document.getElementById('focTjHighInput') as HTMLInputElement | null;
    const tjL = document.getElementById('focTjLowInput') as HTMLInputElement | null;
    if (!syncChk || !tjH || !tjL) return;
    if (syncChk.checked) {
      tjL.value = tjH.value;
      tjL.disabled = true;
      tjL.classList.add('opacity-60');
    } else {
      tjL.disabled = false;
      tjL.classList.remove('opacity-60');
    }
  }

  private bindControls(): void {
    // Phase A / B / C segmented switcher
    document.querySelectorAll<HTMLButtonElement>('button[data-single-leg-phase]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = btn.dataset.singleLegPhase as SingleLegPhase | undefined;
        if (p === 'A' || p === 'B' || p === 'C') {
          this.phase = p;
          this.updatePhaseButtons();
          this.recalculate();
        }
      });
    });

    // Operating mode toggle
    document.getElementById('focLegOpModeSelect')?.addEventListener('change', () => {
      this.syncLockedRotorVisibility();
      this.recalculate();
    });

    // Tj sync & inputs
    document.getElementById('focTjSyncChk')?.addEventListener('change', () => {
      this.syncTjInputs();
      this.recalculate();
    });
    document.getElementById('focTjHighInput')?.addEventListener('input', () => {
      this.syncTjInputs();
      this.recalculate();
    });
    document.getElementById('focTjLowInput')?.addEventListener('input', () => {
      this.recalculate();
    });

    // All electrical/operating inputs trigger live recalculation
    const liveIds = [
      'focLegPhaseCurrentPeakInput',
      'focLegIqPeakInput',
      'focLegIdPeakInput',
      'focRotorAngleOffsetInput',
      'focLegFeHzInput',
      'focSteadyAngleInput',
      'focVbusConstInput',
      'focModSelect',
      'focModDepthInput',
      'focPfAngleInput',
      'focFswKhzInput',
      'focTdeadNsInput',
      'focVsdInput',
      'focEswInput',
      'focEossInput',
      'focConstCossPfInput',
      'focQrrInput',
      'focVrefInput',
      'focIrefInput',
      'focQrrIrefInput',
      'focRdsInput',
      'focAlphaInput',
      'focRdsOperatingVgsInput',
      'focRds25ReferenceVgsInput',
      'focRgonInput',
      'focRgoffInput',
      'focEossCurveModeSelect',
      'focEossCurveInput',
      'focEossCurveJsonInput',
      'focEossCurveCsvInput',
      'focEossCsvKindSelect',
      'focEossCsvVoltageUnitSelect',
      'focEossCsvValueUnitSelect',
    ];
    for (const id of liveIds) {
      const el = document.getElementById(id);
      if (!el) continue;
      const evt = el.tagName === 'SELECT' ? 'change' : 'input';
      el.addEventListener(evt, () => {
        if (id === 'focRotorAngleOffsetInput') {
          this.syncFromUpstreamSources({ reason: 'scope', force: false, silent: true });
          return;
        }
        this.syncSharedCossCardUI();
        this.recalculate();
      });
    }

    const chkIds = [
      'focRdsConfirmedChk',
      'focEonIncludesQrrChk',
      'focEossIncludedChk',
      'focQrrIncludesQossChk',
      'focRgDesignConfirmedChk',
    ];
    for (const id of chkIds) {
      document.getElementById(id)?.addEventListener('change', () => this.recalculate());
    }

    document.getElementById('focSingleLegRunBtn')?.addEventListener('click', () => this.recalculate());

    // Canvas view tabs
    document.querySelectorAll<HTMLButtonElement>('button[data-single-leg-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const v = btn.dataset.singleLegView as SingleLegCanvasView | undefined;
        if (v === 'profile' || v === 'breakdown' || v === 'calibration') {
          this.canvasView = v;
          this.updateCanvasViewButtons();
          this.drawCanvas();
        }
      });
    });

    // LTspice prefill / scope scan / demo / waveform calibration buttons
    const rawFileInput = document.getElementById('focPrefillRawFileInput') as HTMLInputElement | null;
    const logFileInput = document.getElementById('focPrefillLogFileInput') as HTMLInputElement | null;

    document.getElementById('focPrefillImportBtn')?.addEventListener('click', () => {
      if (rawFileInput) {
        rawFileInput.value = '';
        rawFileInput.click();
      }
    });

    rawFileInput?.addEventListener('change', async () => {
      const files = rawFileInput.files;
      if (!files || files.length === 0) return;
      let rawFile: File | null = null;
      let logFile: File | null = null;
      for (const f of Array.from(files)) {
        const lower = f.name.toLowerCase();
        if (lower.endsWith('.raw') && !rawFile) rawFile = f;
        else if (lower.endsWith('.log') && !logFile) logFile = f;
      }
      if (!rawFile) {
        this.host.showToast('请选择 LTspice .raw 波形文件（可同时多选对应的 .log 温扫日志）。', 'warn');
        return;
      }
      this.pendingRawFile = rawFile;
      this.pendingLogFile = logFile;
      await this.runPrefillFromFiles(rawFile, logFile);
    });

    logFileInput?.addEventListener('change', async () => {
      const f = logFileInput.files?.[0] ?? null;
      if (!f) return;
      this.pendingLogFile = f;
      if (this.pendingRawFile) {
        await this.runPrefillFromFiles(this.pendingRawFile, this.pendingLogFile);
      } else {
        this.host.showToast('已选择 .log，请继续选择对应的 .raw 文件。', 'info');
      }
    });

    document.getElementById('focPrefillFromScopeBtn')?.addEventListener('click', () => {
      this.runPrefillFromActiveScope();
    });

    document.getElementById('focPrefillDemoBtn')?.addEventListener('click', () => {
      this.runPrefillDemo();
    });

    document.getElementById('focCalibrateWaveformsBtn')?.addEventListener('click', () => {
      this.calibrateFromActiveScope();
    });

    document.getElementById('focAutoSyncAllBtn')?.addEventListener('click', () => {
      this.syncFromUpstreamSources({ reason: 'manual_sync', force: false, silent: false });
    });

    document.getElementById('focResetAutoSyncBtn')?.addEventListener('click', () => {
      this.syncFromUpstreamSources({ reason: 'reset', force: true, silent: false });
    });

    this.syncLockedRotorVisibility();
    this.syncTjInputs();
    this.updatePhaseButtons();
    this.updateCanvasViewButtons();
  }

  private trackManualEdits(): void {
    for (const [key, inputId] of Object.entries(PREFILL_FIELD_INPUT_MAP) as Array<[ProvenanceFieldKey, string]>) {
      const el = document.getElementById(inputId);
      if (!el) continue;
      el.addEventListener('input', () => {
        this.userEditedInputs.add(inputId);
        const autoRec = this.lastAutoSync?.fields[key as SingleLegAutoFieldKey];
        this.fieldProvenance.set(key, {
          category: autoRec ? 'override' : 'manual',
          label: autoRec ? '手改' : UNIFIED_PROVENANCE_LABEL.manual,
          tooltip: autoRec
            ? `已手动覆盖自动测得值（自动值：${autoRec.formatted}，${autoRec.badgeLabel}）。点击上方「恢复自动值」可一键还原。`
            : '用户手动输入或修改的数值。',
        });
        this.renderProvenanceBadge(key);
        this.updateResetAutoButtonVisibility();
      });
    }
  }

  private updatePhaseButtons(): void {
    document.querySelectorAll<HTMLButtonElement>('button[data-single-leg-phase]').forEach((btn) => {
      const active = btn.dataset.singleLegPhase === this.phase;
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      if (active) {
        btn.className = 'py-1 px-2 rounded-xs bg-cyan-600 text-slate-950 font-semibold text-[11px] cursor-pointer';
      } else {
        btn.className = 'py-1 px-2 rounded-xs text-fg-secondary hover:text-fg text-[11px] cursor-pointer';
      }
    });
  }

  private updateCanvasViewButtons(): void {
    document.querySelectorAll<HTMLButtonElement>('button[data-single-leg-view]').forEach((btn) => {
      const active = btn.dataset.singleLegView === this.canvasView;
      if (active) {
        btn.className = 'px-2 py-0.5 rounded-xs bg-cyan-600 text-slate-950 font-semibold text-[11px] cursor-pointer';
      } else {
        btn.className = 'px-2 py-0.5 rounded-xs text-fg-secondary hover:text-fg text-[11px] cursor-pointer';
      }
    });
    const titleEl = document.getElementById('focCanvasTitle');
    if (titleEl) {
      if (this.canvasView === 'profile') {
        titleEl.textContent = `${this.phase}相单桥臂电周期功耗曲线 P(θ) · HS / LS / 合计`;
      } else if (this.canvasView === 'breakdown') {
        titleEl.textContent = `${this.phase}相上下管分项功耗对比（导通 / 开关 / 死区 / 合计）`;
      } else {
        titleEl.textContent = `上下管实测波形 vs 单桥臂模型归属校验`;
      }
    }
  }

  private buildCurrentValueSnapshot(): Record<string, string> {
    const getVal = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.value?.trim() ?? '';
    return {
      rdsOn25Mohm: getVal('focRdsInput'),
      alphaPctPerC: getVal('focAlphaInput'),
      vsdV: getVal('focVsdInput'),
      vgsHighV: getVal('focRdsOperatingVgsInput'),
      fswKhz: getVal('focFswKhzInput'),
      tDeadNs: getVal('focTdeadNsInput'),
      vBusV: getVal('focVbusConstInput'),
      eossUj: getVal('focEossInput'),
      eSwUj: getVal('focEswInput'),
      qRrNc: getVal('focQrrInput'),
      rdsTempCurve: (document.getElementById('focRdsTempCurveJsonInput') as HTMLTextAreaElement | null)?.value?.trim()
        ? '已配置曲线 JSON'
        : '未配置',
    };
  }

  private async runPrefillFromFiles(rawFile: File, logFile: File | null): Promise<void> {
    try {
      const rawBuf = await rawFile.arrayBuffer();
      const logText = logFile ? await logFile.text() : undefined;
      const { parsed, prefill } = extractLtspiceMosPrefillFromRawAndLog(rawBuf, logText, {
        existingDptLut: this.host.isDptLutActive() ? this.host.getDptMatrix() : undefined,
      });

      // Also load parsed channels into main oscilloscope tab so user can inspect the exact waveforms
      const newTab = makeWaveformTab(
        `lt_hb_${Date.now()}`,
        logFile ? `${rawFile.name} (+${logFile.name})` : rawFile.name,
        parsed.channels,
        parsed.drawOrder
      );
      this.host.addTab(newTab);

      this.pendingPrefill = prefill;
      this.pendingPrefillFileLabel = logFile ? `${rawFile.name} + ${logFile.name}` : rawFile.name;
      this.openPrefillModal();
    } catch (err) {
      this.host.showToast(`LTspice 温扫提取失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  }

  private runPrefillFromActiveScope(): void {
    const tab = this.host.getActiveTab();
    if (!tab || tab.drawOrder.length === 0) {
      this.host.showToast('当前示波器无波形通道，请先导入 LTspice .raw/.log 或载入半桥温扫示例。', 'warn');
      return;
    }
    try {
      const channels = tab.drawOrder.map((id) => tab.channels[id]).filter(Boolean);
      const prefill = extractLtspiceMosPrefillFromChannels(channels, {
        existingDptLut: this.host.isDptLutActive() ? this.host.getDptMatrix() : undefined,
      });
      this.pendingPrefill = prefill;
      this.pendingPrefillFileLabel = `当前示波器标签页：${tab.fileName}`;
      this.openPrefillModal();
    } catch (err) {
      this.host.showToast(`通道参数提取失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  }

  private runPrefillDemo(): void {
    try {
      const demo = generateHalfBridgeTempSweepDemoChannels();
      const newTab = makeWaveformTab(
        `hb_sweep_demo_${Date.now()}`,
        demo.fileName || 'HalfBridge_TempSweep_25_85_125C_Demo.raw',
        demo.channels,
        demo.drawOrder
      );
      this.host.addTab(newTab);

      const channels = demo.drawOrder.map((id) => demo.channels[id]).filter(Boolean);
      const prefill = extractLtspiceMosPrefillFromChannels(channels, {
        existingDptLut: this.host.isDptLutActive() ? this.host.getDptMatrix() : undefined,
      });
      this.pendingPrefill = prefill;
      this.pendingPrefillFileLabel = '内置半桥 3 档温扫示例 (25 / 85 / 125°C · HS+LS 完整通道)';
      this.openPrefillModal();
    } catch (err) {
      this.host.showToast(`示例载入失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  }

  private calibrateFromActiveScope(): void {
    const tab = this.host.getActiveTab();
    if (!tab || tab.drawOrder.length === 0) {
      this.host.showToast('当前无已载入的上下管波形，请先导入半桥波形或点击「载入半桥温扫示例」。', 'warn');
      return;
    }
    try {
      const channels = tab.drawOrder.map((id) => tab.channels[id]).filter(Boolean);
      const prefill = extractLtspiceMosPrefillFromChannels(channels, {
        existingDptLut: this.host.isDptLutActive() ? this.host.getDptMatrix() : undefined,
      });
      if (!prefill.waveformCalibration) {
        this.host.showToast('未在当前标签页识别到成套的 Vgs/Vds/Ids 半桥波形通道。', 'warn');
        return;
      }
      this.waveformCalibration = prefill.waveformCalibration;
      if (prefill.sweepRows.length > 0) {
        this.sweepRows = prefill.sweepRows;
      }
      this.canvasView = 'calibration';
      this.updateCanvasViewButtons();
      this.renderPrefillSummaryBar();
      this.recalculate();
      this.host.showToast(
        prefill.waveformCalibration.provenance === 'waveform_calibrated'
          ? '已完成上下管波形交叉校验，单管开关归属已升级为「实测波形校验」。'
          : '仅检测到单侧波形，单管开关归属保持「估算」标记。',
        prefill.waveformCalibration.provenance === 'waveform_calibrated' ? 'info' : 'warn'
      );
    } catch (err) {
      this.host.showToast(`上下管波形校验失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  }

  private bindPrefillModal(): void {
    const modal = document.getElementById('focPrefillConfirmModal');
    const close = () => {
      modal?.classList.add('hidden');
      modal?.classList.remove('flex');
    };
    document.getElementById('focPrefillModalCloseBtn')?.addEventListener('click', close);
    document.getElementById('focPrefillModalCancelBtn')?.addEventListener('click', close);
    modal?.addEventListener('click', (e) => {
      if (e.target === modal) close();
    });

    document.getElementById('focPrefillSelectDirectBtn')?.addEventListener('click', () => {
      const tbody = document.getElementById('focPrefillTableBody');
      if (!tbody) return;
      tbody.querySelectorAll<HTMLInputElement>('input[data-prefill-key]').forEach((chk) => {
        if (!chk.disabled && chk.dataset.prefillStatus === 'direct') {
          chk.checked = true;
        }
      });
    });

    document.getElementById('focPrefillApplyBtn')?.addEventListener('click', () => {
      this.applySelectedPrefillFields();
      close();
    });
  }

  private openPrefillModal(): void {
    const prefill = this.pendingPrefill;
    const modal = document.getElementById('focPrefillConfirmModal');
    const tbody = document.getElementById('focPrefillTableBody');
    const metaEl = document.getElementById('focPrefillModalMeta');
    const warnEl = document.getElementById('focPrefillModalWarnings');
    if (!prefill || !modal || !tbody) return;

    if (metaEl) {
      const runCnt = Math.max(prefill.sweepRows.length, prefill.temperatureCount);
      const tempText =
        prefill.distinctTempsC.length > 0
          ? `${prefill.distinctTempsC.map((t) => `${t.toFixed(0)}°C`).join(' / ')} (${runCnt} 档)`
          : `${runCnt} 档波形`;
      const logPart = prefill.logMatchNote ? ` · ${prefill.logMatchNote}` : '';
      metaEl.textContent = `${this.pendingPrefillFileLabel} · 识别温度档位：${tempText}${logPart}`;
    }

    if (warnEl) {
      const lines = [...prefill.warnings];
      if (prefill.waveformCalibration?.provenance === 'waveform_calibrated') {
        lines.unshift(
          `✓ 已检测到成对上下管波形：应用后将同步启用上下管开关损耗归属校验（主动硬开关 ${(prefill.waveformCalibration.activeSwitchSwShare * 100).toFixed(1)}% / 同步侧 ${(prefill.waveformCalibration.syncSwitchSwShare * 100).toFixed(1)}%）。`
        );
      }
      if (lines.length > 0) {
        warnEl.innerHTML = lines.map((l) => `<div>• ${escHtml(l)}</div>`).join('');
        warnEl.classList.remove('hidden');
      } else {
        warnEl.classList.add('hidden');
      }
    }

    const currentVals = this.buildCurrentValueSnapshot();
    const dptActive = this.host.isDptLutActive() && this.host.getDptMatrix().length > 0;
    tbody.innerHTML = '';

    for (const field of prefill.orderedFields) {
      const inputId = PREFILL_FIELD_INPUT_MAP[field.key];
      const curStr = currentVals[field.key] ?? '--';
      const userModified = inputId ? this.userEditedInputs.has(inputId) : false;
      const isSwConflict = (field.key === 'eSwUj' || field.key === 'qRrNc') && dptActive;
      const hasExtractableValue = field.value !== null && field.status !== 'missing';

      // Default check rule: never auto-check missing fields, user-edited fields, or DPT-conflicting switching fields
      let defaultChecked =
        hasExtractableValue &&
        field.defaultChecked &&
        !userModified &&
        !isSwConflict;

      if (field.key === 'rdsTempCurve') {
        defaultChecked = Boolean(prefill.rdsCurveObj && prefill.rdsCurveObj.points.length >= 3);
      }

      const statusBadge =
        field.status === 'direct'
          ? '<span class="px-1.5 py-0.5 rounded-xs border border-emerald-600/60 bg-emerald-950/40 text-emerald-300 text-[10px]">波形直提</span>'
          : field.status === 'estimated'
            ? '<span class="px-1.5 py-0.5 rounded-xs border border-amber-600/60 bg-amber-950/40 text-amber-300 text-[10px]">估算</span>'
            : '<span class="px-1.5 py-0.5 rounded-xs border border-slate-600/70 bg-slate-900/60 text-slate-400 text-[10px]">仍缺数据</span>';

      let guardNote = '';
      if (isSwConflict) {
        guardNote = '<div class="text-amber-300 text-[9.5px] mt-0.5">⚠ 当前已激活 DPT LUT，默认不勾选以防覆盖或重复计损</div>';
      } else if (field.doubleCountWarning) {
        guardNote = `<div class="text-amber-300 text-[9.5px] mt-0.5">⚠ ${escHtml(field.doubleCountWarning)}</div>`;
      } else if (userModified && hasExtractableValue) {
        guardNote = '<div class="text-cyan-300 text-[9.5px] mt-0.5">ℹ 您已手动修改过此项，默认保留当前值（可勾选覆盖）</div>';
      }

      const tr = document.createElement('tr');
      tr.className = 'border-t border-line hover:bg-hover/40';
      tr.innerHTML = `
        <td class="px-2 py-1.5 text-center">
          <input type="checkbox"
            data-prefill-key="${field.key}"
            data-prefill-status="${field.status}"
            ${defaultChecked ? 'checked' : ''}
            ${!hasExtractableValue ? 'disabled' : ''}
            class="accent-cyan-500 cursor-pointer disabled:opacity-40" />
        </td>
        <td class="px-2 py-1.5 font-semibold text-fg whitespace-nowrap">${escHtml(field.label)}</td>
        <td class="px-2 py-1.5 font-mono text-fg-secondary whitespace-nowrap">${escHtml(curStr || '空')}</td>
        <td class="px-2 py-1.5 font-mono font-semibold ${hasExtractableValue ? 'text-cyan-200' : 'text-fg-muted'} whitespace-nowrap" title="${escHtml(field.tooltipDetail)}">
          ${escHtml(field.displayValue)}
        </td>
        <td class="px-2 py-1.5 whitespace-nowrap" title="${escHtml(field.tooltipDetail)}">${statusBadge}</td>
        <td class="px-2 py-1.5 text-[10px] text-fg-secondary max-w-[280px]" title="${escHtml(field.tooltipDetail)}">
          <div class="truncate">${escHtml(field.sourceSummary)}</div>
          ${guardNote}
        </td>
      `;
      tbody.appendChild(tr);
    }

    modal.classList.remove('hidden');
    modal.classList.add('flex');
  }

  private applySelectedPrefillFields(): void {
    const prefill = this.pendingPrefill;
    const tbody = document.getElementById('focPrefillTableBody');
    if (!prefill || !tbody) return;

    const selectedKeys = new Set<PrefillFieldKey>();
    tbody.querySelectorAll<HTMLInputElement>('input[data-prefill-key]:checked').forEach((chk) => {
      const k = chk.dataset.prefillKey as PrefillFieldKey | undefined;
      if (k) selectedKeys.add(k);
    });

    const setVal = (id: string, val: string) => {
      const el = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null;
      if (el) el.value = val;
    };

    let appliedCount = 0;

    for (const field of prefill.orderedFields) {
      // Always record provenance tooltips for missing fields too so user sees at a glance what is missing
      if (field.status === 'missing') {
        this.fieldProvenance.set(field.key, {
          category: 'missing',
          label: '缺数',
          tooltip: field.tooltipDetail,
        });
        continue;
      }
      if (!selectedKeys.has(field.key)) continue;

      switch (field.key) {
        case 'rdsOn25Mohm':
          if (typeof field.value === 'number') {
            setVal('focRdsInput', field.value.toFixed(3));
            const chk = document.getElementById('focRdsConfirmedChk') as HTMLInputElement | null;
            if (chk) chk.checked = true;
            appliedCount++;
          }
          break;
        case 'rdsTempCurve':
          if (prefill.rdsCurveObj && prefill.rdsCurveObj.points.length >= 3) {
            setVal('focRdsTempCurveJsonInput', JSON.stringify(prefill.rdsCurveObj, null, 2));
            const vgsRef = prefill.rdsCurveObj.referenceGateVoltageV.toFixed(2);
            setVal('focRds25ReferenceVgsInput', vgsRef);
            if (!(document.getElementById('focRdsOperatingVgsInput') as HTMLInputElement | null)?.value?.trim()) {
              setVal('focRdsOperatingVgsInput', vgsRef);
            }
            appliedCount++;
          }
          break;
        case 'alphaPctPerC':
          if (typeof field.value === 'number') {
            setVal('focAlphaInput', field.value.toFixed(3));
            appliedCount++;
          }
          break;
        case 'vsdV':
          if (typeof field.value === 'number') {
            setVal('focVsdInput', field.value.toFixed(3));
            appliedCount++;
          }
          break;
        case 'vgsHighV':
          if (typeof field.value === 'number') {
            setVal('focRdsOperatingVgsInput', field.value.toFixed(2));
            if (prefill.rdsCurveObj) {
              setVal('focRds25ReferenceVgsInput', prefill.rdsCurveObj.referenceGateVoltageV.toFixed(2));
            } else {
              setVal('focRds25ReferenceVgsInput', field.value.toFixed(2));
            }
            appliedCount++;
          }
          break;
        case 'fswKhz':
          if (typeof field.value === 'number') {
            setVal('focFswKhzInput', field.value.toFixed(2));
            appliedCount++;
          }
          break;
        case 'tDeadNs':
          if (typeof field.value === 'number') {
            setVal('focTdeadNsInput', Math.round(field.value).toString());
            appliedCount++;
          }
          break;
        case 'vBusV':
          if (typeof field.value === 'number') {
            setVal('focVbusConstInput', field.value.toFixed(2));
            setVal('focVrefInput', field.value.toFixed(2));
            appliedCount++;
          }
          break;
        case 'eSwUj':
          if (typeof field.value === 'number') {
            setVal('focEswInput', field.value.toFixed(2));
            // Enforce anti-double-counting since port-integrated Esw already includes Qrr & Eoss
            const qrrChk = document.getElementById('focEonIncludesQrrChk') as HTMLInputElement | null;
            const eossChk = document.getElementById('focEossIncludedChk') as HTMLInputElement | null;
            if (qrrChk) qrrChk.checked = true;
            if (eossChk) eossChk.checked = true;
            if (prefill.sweepRows[0]?.iLoadEstA) {
              setVal('focIrefInput', prefill.sweepRows[0].iLoadEstA.toFixed(1));
            }
            appliedCount++;
          }
          break;
        case 'qRrNc':
          if (typeof field.value === 'number') {
            setVal('focQrrInput', field.value.toFixed(1));
            appliedCount++;
          }
          break;
        default:
          break;
      }

      const inputId = PREFILL_FIELD_INPUT_MAP[field.key];
      if (inputId) this.userEditedInputs.delete(inputId);

      const isTempSweepFit =
        prefill.sweepRows.length >= 2 && (field.key === 'rdsOn25Mohm' || field.key === 'alphaPctPerC' || field.key === 'rdsTempCurve');
      const category: UnifiedProvenanceCategory = isTempSweepFit ? 'temp_sweep' : 'waveform';
      this.fieldProvenance.set(field.key, {
        category,
        label: UNIFIED_PROVENANCE_LABEL[category],
        tooltip: field.tooltipDetail,
      });
    }

    // Store multi-temp sweep rows & HS/LS waveform calibration for attribution and `.lib` export
    if (prefill.sweepRows.length > 0) {
      this.sweepRows = prefill.sweepRows;
    }
    if (prefill.waveformCalibration) {
      this.waveformCalibration = prefill.waveformCalibration;
    }

    this.host.syncSharedRdsModule();
    this.renderAllProvenanceBadges();
    this.renderPrefillSummaryBar();
    this.recalculate();

    this.host.showToast(
      `已应用 ${appliedCount} 项预填参数${this.sweepRows.length > 0 ? `，并同步 ${this.sweepRows.length} 档半桥温扫用于归属校验与 .lib 导出` : ''}。`,
      'info'
    );
  }

  private renderAllProvenanceBadges(): void {
    for (const key of Object.keys(PREFILL_PROVENANCE_BADGE_MAP) as ProvenanceFieldKey[]) {
      this.renderProvenanceBadge(key);
    }
  }

  private renderProvenanceBadge(key: ProvenanceFieldKey): void {
    const badgeId = PREFILL_PROVENANCE_BADGE_MAP[key];
    if (!badgeId) return;
    const el = document.getElementById(badgeId);
    if (!el) return;
    const rec = this.fieldProvenance.get(key);
    if (!rec) {
      el.textContent = '';
      el.className = 'hidden shrink-0';
      el.title = '';
      return;
    }
    el.textContent = rec.label;
    el.title = rec.tooltip;
    // Unboxed single-line provenance text — never wraps or pushes input boxes down
    const base = 'shrink-0 whitespace-nowrap font-mono text-[9px] leading-none cursor-help';
    if (rec.category === 'waveform') {
      el.className = `${base} text-emerald-300`;
    } else if (rec.category === 'temp_sweep') {
      el.className = `${base} text-cyan-300`;
    } else if (rec.category === 'device_config') {
      el.className = `${base} text-sky-300`;
    } else if (rec.category === 'override') {
      el.className = `${base} text-amber-300`;
    } else {
      el.className = `${base} text-fg-muted`;
    }
  }

  private renderPrefillSummaryBar(): void {
    const summaryEl = document.getElementById('focPrefillSummaryLine');
    if (!summaryEl) return;
    const parts: string[] = [];
    if (this.lastAutoSync && this.lastAutoSync.sourceChips.length > 0) {
      parts.push(`自动实测源：${this.lastAutoSync.sourceChips.join(' · ')}`);
    }
    if (this.sweepRows.length > 0) {
      const temps = Array.from(new Set(this.sweepRows.map((r) => `${r.tjHighC.toFixed(0)}°C`))).join(' / ');
      parts.push(`温扫档位：${temps}`);
    }
    if (this.waveformCalibration) {
      if (this.waveformCalibration.provenance === 'waveform_calibrated') {
        parts.push(
          `归属：上下管实测校验 (${(this.waveformCalibration.activeSwitchSwShare * 100).toFixed(0)}% / ${(this.waveformCalibration.syncSwitchSwShare * 100).toFixed(0)}%)`
        );
      } else {
        parts.push('归属：单侧波形（单管按模型估算）');
      }
    }
    parts.push('已忽略 Rg / _THC 热网络');
    summaryEl.textContent = parts.join(' · ');
  }

  public recalculate(): void {
    let mosForLib: FocMosParams | null = null;
    let ctrlForLib: FocControlParams | null = null;
    try {
      const { mos, ctrl } = this.host.readMosAndCtrl();
      mosForLib = mos;
      ctrlForLib = ctrl;
      const { tjHighC, tjLowC } = this.getTjPair();
      const operatingPoint = this.readOperatingPoint();

      // If user Tj exceeds an imported Rds(on)-Tj curve range, clamp curve lookup safely
      // and surface an explicit warning instead of blanking out the entire Single-Leg workspace.
      let evalTjHigh = tjHighC;
      let evalTjLow = tjLowC;
      const extraWarnings: string[] = [];
      if (mos.rdsOnTempCurve && mos.rdsOnTempCurve.points.length >= 2) {
        const minCurveTj = mos.rdsOnTempCurve.points[0].tjC;
        const maxCurveTj = mos.rdsOnTempCurve.points[mos.rdsOnTempCurve.points.length - 1].tjC;
        if (tjHighC < minCurveTj || tjHighC > maxCurveTj) {
          evalTjHigh = Math.min(maxCurveTj, Math.max(minCurveTj, tjHighC));
          extraWarnings.push(
            `▲ 上管给定结温 Tj_HS=${tjHighC.toFixed(1)}°C 超出当前 Rds(on)-Tj 实测曲线范围 [${minCurveTj}°C, ${maxCurveTj}°C]；已安全钳位至 ${evalTjHigh.toFixed(1)}°C 查表（禁止无依据线性外推）。`
          );
        }
        if (tjLowC < minCurveTj || tjLowC > maxCurveTj) {
          evalTjLow = Math.min(maxCurveTj, Math.max(minCurveTj, tjLowC));
          extraWarnings.push(
            `▲ 下管给定结温 Tj_LS=${tjLowC.toFixed(1)}°C 超出当前 Rds(on)-Tj 实测曲线范围 [${minCurveTj}°C, ${maxCurveTj}°C]；已安全钳位至 ${evalTjLow.toFixed(1)}°C 查表（禁止无依据线性外推）。`
          );
        }
      }

      const rdsConfirmed = (document.getElementById('focRdsConfirmedChk') as HTMLInputElement | null)?.checked ?? false;
      if (!rdsConfirmed) {
        extraWarnings.push(
          `ℹ Rds(on)@25°C 当前为 ${mos.rdsOn25Mohm.toFixed(2)} mΩ（尚未勾选器件核对）；导入 LTspice 温扫或器件参数后将自动标记核对。`
        );
      }

      const res = solveSingleLegPowerLoss({
        phase: this.phase,
        tjHighC: evalTjHigh,
        tjLowC: evalTjLow,
        mos,
        ctrl,
        operatingPoint,
        waveformCalibration: this.waveformCalibration,
      });
      if (extraWarnings.length > 0) {
        res.warnings = [...extraWarnings, ...res.warnings];
      }
      this.lastResult = res;
      this.lastError = null;
      this.renderResults(res);
      this.refreshLibExport(mos, ctrl, res);
    } catch (err) {
      this.lastResult = null;
      this.lastError = err instanceof Error ? err.message : String(err);
      this.renderError(this.lastError);
      if (mosForLib && ctrlForLib) {
        try {
          this.refreshLibExport(mosForLib, ctrlForLib, null);
        } catch {
          // ignore secondary export error
        }
      }
    }
    this.updateCanvasViewButtons();
    this.drawCanvas();
    this.host.onStateChanged();
  }

  private renderError(msg: string): void {
    const warnBox = document.getElementById('focSimWarningsBox');
    if (warnBox) {
      warnBox.className = 'wvp-alert-danger border px-2.5 py-2 rounded-xs font-mono text-[10px] space-y-1';
      warnBox.innerHTML = `<div>✖ ${escHtml(msg)}</div>`;
    }
    const set = (id: string, text: string) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };
    set('focKpiLegTotal', '--');
    set('focKpiHsTotal', '--');
    set('focKpiLsTotal', '--');
    set('focKpiAttrStatus', '参数校验未通过');
    const tbody = document.getElementById('focSwitchTableBody');
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="8" class="px-2 py-3 text-center text-rose-300 font-mono text-[10px]">${escHtml(msg)}</td></tr>`;
    }
  }

  private renderResults(res: SingleLegPowerLossResult): void {
    const set = (id: string, text: string) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };

    // 4 Sticky KPIs
    set('focKpiLegTotal', `${fmtW(res.legTotal.pTotalW)}`);
    set(
      'focKpiLegSub',
      `Cond ${fmtW(res.legTotal.pCondW)} · Sw ${fmtW(res.legTotal.pSwW)} · DT ${fmtW(res.legTotal.pDeadW)}`
    );
    set('focKpiHsTotal', `${fmtW(res.high.pTotalW)}`);
    set('focKpiHsSub', `Tj=${res.high.tjC.toFixed(0)}°C · Rds=${res.high.rdsEffMohm.toFixed(2)}mΩ`);
    set('focKpiLsTotal', `${fmtW(res.low.pTotalW)}`);
    set('focKpiLsSub', `Tj=${res.low.tjC.toFixed(0)}°C · Rds=${res.low.rdsEffMohm.toFixed(2)}mΩ`);

    const attrText =
      res.attributionProvenance === 'waveform_calibrated'
        ? '上下管波形校验'
        : res.attributionProvenance === 'per_switch_dpt'
          ? '逐管 DPT 校验'
          : '估算 (桥臂守恒)';
    set('focKpiAttrStatus', attrText);
    set(
      'focKpiAttrSub',
      `${res.modulation} · 钳位 ${res.clampedFractionPct.toFixed(1)}% · I_rms=${res.iPhaseRmsA.toFixed(1)}A`
    );

    const attrEl = document.getElementById('focKpiAttrStatus');
    if (attrEl) {
      attrEl.className =
        res.attributionProvenance === 'waveform_calibrated' || res.attributionProvenance === 'per_switch_dpt'
          ? 'text-emerald-300 font-semibold mt-0.5'
          : 'text-amber-300 font-semibold mt-0.5';
    }

    // Data Flow Strip
    const flowPhaseEl = document.getElementById('focFlowPhaseStatus');
    if (flowPhaseEl) {
      flowPhaseEl.textContent = `${res.phase}相半桥 · Tj=${res.high.tjC.toFixed(0)}/${res.low.tjC.toFixed(0)}°C · ${res.mode === 'locked_rotor' ? `锁定 θe=${res.electricalAngleDeg?.toFixed(0)}°` : '完整电周期平均'}`;
    }
    const provBadge = document.getElementById('focProvenanceBadge');
    if (provBadge) {
      provBadge.textContent = res.attributionLabel;
      provBadge.title = res.attributionNote;
      provBadge.className =
        res.attributionProvenance === 'waveform_calibrated'
          ? 'wvp-alert-ok border px-1.5 py-0.5 rounded-xs font-mono text-[10px]'
          : 'wvp-alert-warn border px-1.5 py-0.5 rounded-xs font-mono text-[10px]';
    }

    // Warnings / Audit Banner
    const warnBox = document.getElementById('focSimWarningsBox');
    if (warnBox) {
      const notes = [...res.warnings];
      if (res.attributionProvenance === 'estimated_leg_split') {
        notes.push(`ℹ ${res.attributionNote}`);
      }
      if (notes.length > 0) {
        warnBox.className = 'wvp-alert-warn border px-2.5 py-1.5 rounded-xs font-mono text-[10px] space-y-0.5';
        warnBox.innerHTML = notes.map((n) => `<div>${escHtml(n)}</div>`).join('');
      } else {
        warnBox.className = 'hidden';
        warnBox.innerHTML = '';
      }
    }

    // HS / LS / Leg Breakdown Table
    const tbody = document.getElementById('focSwitchTableBody');
    if (tbody) {
      const pLeg = Math.max(1e-9, res.legTotal.pTotalW);
      const hsSharePct = (res.high.pTotalW / pLeg) * 100;
      const lsSharePct = (res.low.pTotalW / pLeg) * 100;
      const swTag =
        res.attributionProvenance === 'waveform_calibrated'
          ? '<span class="text-emerald-300">波形校验</span>'
          : res.attributionProvenance === 'per_switch_dpt'
            ? '<span class="text-emerald-300">逐管 DPT</span>'
            : '<span class="text-amber-300" title="仅依据桥臂/单管参数估算单管开关分配，桥臂总量守恒">估算</span>';

      tbody.innerHTML = `
        <tr class="border-t border-line">
          <td class="px-2 py-1.5 font-semibold text-cyan-300">${res.phase}H 上管</td>
          <td class="px-2 py-1.5">${res.high.tjC.toFixed(1)}</td>
          <td class="px-2 py-1.5">${res.high.rdsEffMohm.toFixed(2)}</td>
          <td class="px-2 py-1.5 text-fg">${res.high.pCondW.toFixed(3)}</td>
          <td class="px-2 py-1.5 text-sky-300">${res.high.pSwW.toFixed(3)}</td>
          <td class="px-2 py-1.5 text-amber-300">${res.high.pDeadW.toFixed(3)}</td>
          <td class="px-2 py-1.5 font-semibold text-fg">${res.high.pTotalW.toFixed(3)}</td>
          <td class="px-2 py-1.5 text-[10px]">${hsSharePct.toFixed(1)}% · ${swTag}</td>
        </tr>
        <tr class="border-t border-line">
          <td class="px-2 py-1.5 font-semibold text-emerald-300">${res.phase}L 下管</td>
          <td class="px-2 py-1.5">${res.low.tjC.toFixed(1)}</td>
          <td class="px-2 py-1.5">${res.low.rdsEffMohm.toFixed(2)}</td>
          <td class="px-2 py-1.5 text-fg">${res.low.pCondW.toFixed(3)}</td>
          <td class="px-2 py-1.5 text-sky-300">${res.low.pSwW.toFixed(3)}</td>
          <td class="px-2 py-1.5 text-amber-300">${res.low.pDeadW.toFixed(3)}</td>
          <td class="px-2 py-1.5 font-semibold text-fg">${res.low.pTotalW.toFixed(3)}</td>
          <td class="px-2 py-1.5 text-[10px]">${lsSharePct.toFixed(1)}% · ${swTag}</td>
        </tr>
        <tr class="border-t-2 border-line-strong bg-elevated/60 font-semibold">
          <td class="px-2 py-1.5 text-fg">${res.phase}相 桥臂合计</td>
          <td class="px-2 py-1.5 text-fg-muted">${res.high.tjC.toFixed(0)} / ${res.low.tjC.toFixed(0)}</td>
          <td class="px-2 py-1.5 text-fg-muted">--</td>
          <td class="px-2 py-1.5 text-fg">${res.legTotal.pCondW.toFixed(3)}</td>
          <td class="px-2 py-1.5 text-sky-200">${res.legTotal.pSwW.toFixed(3)}</td>
          <td class="px-2 py-1.5 text-amber-200">${res.legTotal.pDeadW.toFixed(3)}</td>
          <td class="px-2 py-1.5 text-cyan-200">${res.legTotal.pTotalW.toFixed(3)}</td>
          <td class="px-2 py-1.5 text-[10px] text-emerald-300">100.0% 守恒</td>
        </tr>
      `;
    }

    // Waveform calibration audit summary box
    const calBox = document.getElementById('focWaveformAuditBox');
    if (calBox) {
      const cal = this.waveformCalibration;
      if (!cal) {
        calBox.classList.add('hidden');
      } else {
        calBox.classList.remove('hidden');
        const polText: Record<typeof cal.dominantPolarity, string> = {
          positive_hs_active: '正向相电流 (上管硬开关 / 下管同步续流)',
          negative_ls_active: '反向相电流 (下管硬开关 / 上管同步续流)',
          bidirectional: '双向电流换向 (含过零换向)',
          zero: '近零电流',
        };
        calBox.innerHTML = `
          <div class="flex flex-wrap items-center justify-between gap-2 text-[10px] font-semibold">
            <span class="text-cyan-200">上下管实测波形核对结果</span>
            <span class="font-mono ${cal.provenance === 'waveform_calibrated' ? 'text-emerald-300' : 'text-amber-300'}">
              ${cal.provenance === 'waveform_calibrated' ? '✓ 实测波形已校验' : '▲ 单侧数据（估算）'}
            </span>
          </div>
          <div class="grid grid-cols-2 sm:grid-cols-4 gap-1.5 text-[10px] font-mono tabular-nums mt-1">
            <div class="bg-panel border border-line rounded-xs px-2 py-1">
              <div class="text-[9px] text-fg-muted">实测上管 (Cond/Sw/FW)</div>
              <div class="text-cyan-200">${cal.highSide ? `${cal.highSide.pCondW.toFixed(2)} / ${cal.highSide.pSwW.toFixed(2)} / ${cal.highSide.pFreewheelW.toFixed(2)} W` : '--'}</div>
            </div>
            <div class="bg-panel border border-line rounded-xs px-2 py-1">
              <div class="text-[9px] text-fg-muted">实测下管 (Cond/Sw/FW)</div>
              <div class="text-emerald-200">${cal.lowSide ? `${cal.lowSide.pCondW.toFixed(2)} / ${cal.lowSide.pSwW.toFixed(2)} / ${cal.lowSide.pFreewheelW.toFixed(2)} W` : '--'}</div>
            </div>
            <div class="bg-panel border border-line rounded-xs px-2 py-1">
              <div class="text-[9px] text-fg-muted">电流极性与换向</div>
              <div class="text-fg truncate" title="${escHtml(polText[cal.dominantPolarity])}">${escHtml(polText[cal.dominantPolarity])}</div>
            </div>
            <div class="bg-panel border border-line rounded-xs px-2 py-1">
              <div class="text-[9px] text-fg-muted">钳位 / 死区续流</div>
              <div class="text-fg">${cal.dpwmClampDetected ? '检测到钳位' : '连续开关'} · ${cal.deadTimeFreewheelDetected ? `${cal.legMeasured.pFreewheelW.toFixed(2)}W 续流` : '无显著续流'}</div>
            </div>
          </div>
          <div class="text-[10px] text-fg-muted mt-1 leading-relaxed">${escHtml(cal.eossQrrDoubleCountAudit)}</div>
        `;
      }
    }
  }

  // ==================== Dual-Mode Half-Bridge `.lib` Exporter (Mode A + Mode B) ====================

  private bindLibExport(): void {
    document.getElementById('focHbLibModeSelect')?.addEventListener('change', () => {
      const mode = this.getSelectedLibMode();
      const subInput = document.getElementById('focHbLibSubcktInput') as HTMLInputElement | null;
      if (subInput && (subInput.value === 'HB_LEG_LOSS_SCALE' || subInput.value === 'HB_LOSS_ROM' || !subInput.value.trim())) {
        subInput.value = mode === 'mode_a_rel_scale' ? 'HB_LEG_LOSS_SCALE' : 'HB_LOSS_ROM';
      }
      this.recalculate();
    });
    document.getElementById('focHbLibSubcktInput')?.addEventListener('input', () => this.recalculate());
    document.getElementById('focHbLibDeviceInput')?.addEventListener('input', () => this.recalculate());

    document.getElementById('focHbLibCopyBtn')?.addEventListener('click', async () => {
      if (!this.lastLibExport || !this.lastLibExport.validation.valid) {
        this.host.showToast('当前 .lib 网表尚未通过静态检查，无法复制。', 'warn');
        return;
      }
      try {
        await navigator.clipboard.writeText(this.lastLibExport.netlist);
        this.host.showToast(`已复制 ${this.lastLibExport.fileName} 到剪贴板。`, 'info');
      } catch {
        this.host.showToast('剪贴板写入受限，请直接点击「下载 .lib」。', 'warn');
      }
    });

    document.getElementById('focHbLibDownloadBtn')?.addEventListener('click', () => {
      if (!this.lastLibExport || !this.lastLibExport.validation.valid) {
        this.host.showToast('当前 .lib 网表尚未通过静态检查，无法下载。', 'warn');
        return;
      }
      const blob = new Blob([this.lastLibExport.netlist], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = this.lastLibExport.fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      this.host.showToast(`已下载 ${this.lastLibExport.fileName}。`, 'info');
    });
  }

  private getSelectedLibMode(): HalfBridgeLibExportMode {
    const val = (document.getElementById('focHbLibModeSelect') as HTMLSelectElement | null)?.value;
    return val === 'mode_b_parametric' ? 'mode_b_parametric' : 'mode_a_rel_scale';
  }

  private refreshLibExport(mos: FocMosParams, ctrl: FocControlParams, res: SingleLegPowerLossResult | null): void {
    const mode = this.getSelectedLibMode();
    const subcktName =
      (document.getElementById('focHbLibSubcktInput') as HTMLInputElement | null)?.value?.trim() ||
      (mode === 'mode_a_rel_scale' ? 'HB_LEG_LOSS_SCALE' : 'HB_LOSS_ROM');
    const deviceLabel =
      (document.getElementById('focHbLibDeviceInput') as HTMLInputElement | null)?.value?.trim() ||
      `PHASE_${res?.phase ?? this.phase}_MOSFET`;

    const op = this.readOperatingPoint();
    const iPeakFallback = Math.hypot(op.iqPeakA ?? 0, op.idPeakA ?? 0);

    // Build synthetic 3-point sweep from current Single-Leg model if no multi-temp waveform sweep is loaded yet
    let rowsForExport = this.sweepRows;
    if (rowsForExport.length < 2) {
      const temps = [25, 85, 125];
      const syntheticRows: HalfBridgeTempSweepRow[] = [];
      for (const tj of temps) {
        try {
          const r = solveSingleLegPowerLoss({
            phase: this.phase,
            tjHighC: tj,
            tjLowC: tj,
            mos,
            ctrl,
            operatingPoint: op,
            waveformCalibration: this.waveformCalibration,
          });
          syntheticRows.push({
            runKey: `model_${tj}C`,
            tjHighC: tj,
            tjLowC: tj,
            tempProvenance: 'single_leg_model',
            vBusV: ctrl.vBusConstV,
            fswHz: ctrl.fswHz,
            tDeadNs: ctrl.tDeadNs,
            rdsHighMohm: r.high.rdsEffMohm,
            rdsLowMohm: r.low.rdsEffMohm,
            vsdV: mos.vsdV,
            vgsHighV: mos.rdsOperatingVgsV ?? 10,
            vgsLowV: 0,
            pCondHsW: r.high.pCondW,
            pSwHsW: r.high.pSwW,
            pDtHsW: r.high.pDeadW,
            pTotalHsW: r.high.pTotalW,
            pCondLsW: r.low.pCondW,
            pSwLsW: r.low.pSwW,
            pDtLsW: r.low.pDeadW,
            pTotalLsW: r.low.pTotalW,
            iLoadEstA: res?.iPhasePeakA ?? iPeakFallback,
            eSwCycleHsUj: ctrl.fswHz > 0 ? (r.high.pSwW / ctrl.fswHz) * 1e6 : null,
            eSwCycleLsUj: ctrl.fswHz > 0 ? (r.low.pSwW / ctrl.fswHz) * 1e6 : null,
            qRrNcEst: mos.qrrNc,
            hasHighSide: true,
            hasLowSide: true,
          });
        } catch {
          // Skip out-of-curve-range temperature points gracefully
        }
      }
      if (syntheticRows.length > 0) rowsForExport = syntheticRows;
    }

    const baseTempC = res?.high.tjC ?? 25;
    const eSwTotal = Math.max(0.01, mos.eonPlusEoffUj);
    const out = generateHalfBridgeTempPowerLib({
      mode,
      subcktName,
      deviceLabel,
      sweepRows: rowsForExport,
      baseTempC,
      parametric: {
        rdsOn25Mohm: mos.rdsOn25Mohm,
        rdsAlphaPerC: mos.tempCoeffAlphaPerC,
        vsd25V: mos.vsdV,
        tDeadNs: ctrl.tDeadNs,
        vBusRefV: ctrl.vBusConstV,
        iRefA: Math.max(0.5, mos.iRefA || res?.iPhasePeakA || iPeakFallback),
        fswHz: ctrl.fswHz,
        eOnUj: eSwTotal * 0.6,
        eOffUj: eSwTotal * 0.4,
        qRrNc: mos.qrrNc,
        eonIncludesQrr: Boolean(mos.eonIncludesQrr),
        referenceGateVoltageV: mos.rdsOperatingVgsV ?? 10,
        dptPoints: this.host.isDptLutActive() ? this.host.getDptMatrix() : undefined,
      },
    });

    this.lastLibExport = out;

    const validBadge = document.getElementById('focHbLibValidBadge');
    if (validBadge) {
      if (out.validation.valid) {
        validBadge.textContent = '✓ .lib 静态验证通过';
        validBadge.className = 'px-1.5 py-0.5 rounded-xs border wvp-alert-ok font-mono text-[10px]';
      } else {
        validBadge.textContent = `✖ 检查未通过 (${out.validation.errors.length})`;
        validBadge.className = 'px-1.5 py-0.5 rounded-xs border wvp-alert-danger font-mono text-[10px]';
      }
    }

    const metaEl = document.getElementById('focHbLibSummary');
    if (metaEl) {
      let extra = '';
      if (out.mode === 'mode_a_rel_scale' && out.fitHigh && out.fitLow && res) {
        const pH125 = evaluateModeAScaledPower(out.fitHigh, 125, res.high.pTotalW);
        const pL125 = evaluateModeAScaledPower(out.fitLow, 125, res.low.pTotalW);
        extra = ` · 基准(${res.high.tjC.toFixed(0)}°C) P_H=${res.high.pTotalW.toFixed(2)}W / P_L=${res.low.pTotalW.toFixed(2)}W → 125°C 实时输出 P_H=${pH125.toFixed(2)}W / P_L=${pL125.toFixed(2)}W`;
      }
      const srcTag = this.sweepRows.length >= 2 ? `温扫波形 (${this.sweepRows.length} 档)` : '当前单桥臂模型 (25/85/125°C 拟合)';
      metaEl.textContent = `${out.summary} · 数据源：${srcTag}${extra}`;
    }

    const ta = document.getElementById('focHbLibTextarea') as HTMLTextAreaElement | null;
    if (ta) {
      ta.value = out.netlist;
    }
  }

  // ==================== HiDPI Canvas Renderer (3 Views) ====================

  public drawCanvas(): void {
    const canvas = document.getElementById('focMainCanvas') as HTMLCanvasElement | null;
    if (!canvas) return;
    const prep = prepareHiDpiCanvas(canvas);
    if (!prep) return;
    const { ctx, w, h } = prep;
    const th = this.host.getCanvasTheme();

    ctx.fillStyle = th.bg;
    ctx.fillRect(0, 0, w, h);

    if (!this.lastResult) {
      ctx.fillStyle = th.muted;
      ctx.font = '12px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(this.lastError ? `参数校验错误：${this.lastError.slice(0, 72)}` : '等待单桥臂功耗计算...', w / 2, h / 2);
      return;
    }

    if (this.canvasView === 'profile') {
      this.drawAngleProfileChart(ctx, w, h, this.lastResult, th);
    } else if (this.canvasView === 'breakdown') {
      this.drawBreakdownBarChart(ctx, w, h, this.lastResult, th);
    } else {
      this.drawCalibrationChart(ctx, w, h, this.lastResult, th);
    }
  }

  private drawAngleProfileChart(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    res: SingleLegPowerLossResult,
    th: ReturnType<SingleLegDomHost['getCanvasTheme']>
  ): void {
    const padL = 52;
    const padR = 18;
    const padT = 26;
    const padB = 30;
    const pw = Math.max(80, w - padL - padR);
    const ph = Math.max(60, h - padT - padB);

    const pts = res.angleProfile;
    if (pts.length < 2) return;

    let maxP = 0.1;
    for (const p of pts) {
      const leg = p.pHighTotalW + p.pLowTotalW;
      if (leg > maxP) maxP = leg;
    }
    maxP *= 1.15;

    const toX = (deg: number) => padL + (deg / 360) * pw;
    const toY = (val: number) => padT + ph - (Math.max(0, val) / maxP) * ph;

    // Grid & Y labels
    ctx.strokeStyle = th.grid;
    ctx.lineWidth = 1;
    ctx.font = '10px monospace';
    ctx.fillStyle = th.muted;
    ctx.textAlign = 'right';
    for (let g = 0; g <= 4; g++) {
      const y = padT + (ph * g) / 4;
      const v = maxP * (1 - g / 4);
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + pw, y);
      ctx.stroke();
      ctx.fillText(`${v >= 10 ? v.toFixed(1) : v.toFixed(2)}W`, padL - 6, y + 3);
    }

    // X ticks (0°..360°)
    ctx.textAlign = 'center';
    for (let deg = 0; deg <= 360; deg += 60) {
      const x = toX(deg);
      ctx.beginPath();
      ctx.moveTo(x, padT);
      ctx.lineTo(x, padT + ph);
      ctx.stroke();
      ctx.fillText(`${deg}°`, x, padT + ph + 14);
    }

    // Shade DPWM clamped sectors
    ctx.fillStyle = 'rgba(251, 191, 36, 0.10)';
    for (let i = 0; i < pts.length; i++) {
      if (!pts[i].clamped) continue;
      const x0 = toX(pts[i].thetaDeg);
      const x1 = i + 1 < pts.length ? toX(pts[i + 1].thetaDeg) : padL + pw;
      ctx.fillRect(x0, padT, Math.max(1.5, x1 - x0), ph);
    }

    // Draw curves: Leg Total, HS Total, LS Total
    const drawLine = (getter: (p: typeof pts[0]) => number, color: string, width: number, dashed = false) => {
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      if (dashed) ctx.setLineDash([4, 3]);
      ctx.beginPath();
      for (let i = 0; i < pts.length; i++) {
        const x = toX(pts[i].thetaDeg);
        const y = toY(getter(pts[i]));
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.restore();
    };

    const isLight = /^#f|^#e|^rgb\(2/i.test(th.bg.trim());
    const colLeg = isLight ? '#1e293b' : '#e2e8f0';
    const colHs = isLight ? '#0284c7' : '#22d3ee';
    const colLs = isLight ? '#059669' : '#34d399';
    const colClampText = isLight ? '#b45309' : '#fcd34d';

    drawLine((p) => p.pHighTotalW + p.pLowTotalW, colLeg, 1.9, false);
    drawLine((p) => p.pHighTotalW, colHs, 1.7, false);
    drawLine((p) => p.pLowTotalW, colLs, 1.7, false);

    // Locked-rotor electrical angle marker
    if (res.mode === 'locked_rotor' && res.electricalAngleDeg !== null) {
      const mx = toX(res.electricalAngleDeg);
      ctx.save();
      ctx.strokeStyle = '#e11d48';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(mx, padT);
      ctx.lineTo(mx, padT + ph);
      ctx.stroke();
      ctx.fillStyle = isLight ? '#be123c' : '#fda4af';
      ctx.textAlign = 'left';
      ctx.fillText(`θe=${res.electricalAngleDeg.toFixed(0)}°`, Math.min(padL + pw - 52, mx + 4), padT + 12);
      ctx.restore();
    }

    // Legend
    const legendItems = [
      { label: `桥臂合计 (${res.legTotal.pTotalW.toFixed(2)}W)`, color: colLeg },
      { label: `${res.phase}H 上管 (${res.high.pTotalW.toFixed(2)}W)`, color: colHs },
      { label: `${res.phase}L 下管 (${res.low.pTotalW.toFixed(2)}W)`, color: colLs },
    ];
    let lx = padL;
    ctx.font = '10px monospace';
    ctx.textAlign = 'left';
    for (const item of legendItems) {
      ctx.fillStyle = item.color;
      ctx.fillRect(lx, 8, 10, 3);
      ctx.fillStyle = th.text;
      ctx.fillText(item.label, lx + 14, 13);
      lx += ctx.measureText(item.label).width + 26;
    }
    if (res.clampedFractionPct > 0.1) {
      ctx.fillStyle = 'rgba(245, 158, 11, 0.35)';
      ctx.fillRect(lx, 6, 10, 7);
      ctx.fillStyle = colClampText;
      ctx.fillText(`钳位 (${res.clampedFractionPct.toFixed(0)}%)`, lx + 14, 13);
    }
  }

  private drawBreakdownBarChart(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    res: SingleLegPowerLossResult,
    th: ReturnType<SingleLegDomHost['getCanvasTheme']>
  ): void {
    const padL = 52;
    const padR = 20;
    const padT = 28;
    const padB = 34;
    const pw = Math.max(80, w - padL - padR);
    const ph = Math.max(60, h - padT - padB);

    const groups = [
      { label: '导通 P_cond', hs: res.high.pCondW, ls: res.low.pCondW, leg: res.legTotal.pCondW },
      { label: '开关 P_sw', hs: res.high.pSwW, ls: res.low.pSwW, leg: res.legTotal.pSwW },
      { label: '死区 P_dt', hs: res.high.pDeadW, ls: res.low.pDeadW, leg: res.legTotal.pDeadW },
      { label: '合计 P_tot', hs: res.high.pTotalW, ls: res.low.pTotalW, leg: res.legTotal.pTotalW },
    ];
    const maxV = Math.max(0.1, ...groups.map((g) => g.leg)) * 1.18;
    const toY = (v: number) => padT + ph - (Math.max(0, v) / maxV) * ph;

    // Grid
    ctx.strokeStyle = th.grid;
    ctx.lineWidth = 1;
    ctx.font = '10px monospace';
    ctx.fillStyle = th.muted;
    ctx.textAlign = 'right';
    for (let i = 0; i <= 4; i++) {
      const y = padT + (ph * i) / 4;
      const v = maxV * (1 - i / 4);
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + pw, y);
      ctx.stroke();
      ctx.fillText(`${v >= 10 ? v.toFixed(1) : v.toFixed(2)}W`, padL - 6, y + 3);
    }

    const groupW = pw / groups.length;
    const barW = Math.min(24, Math.max(10, groupW * 0.22));
    const isLight = /^#f|^#e|^rgb\(2/i.test(th.bg.trim());
    const colors = isLight ? ['#0284c7', '#059669', '#475569'] : ['#22d3ee', '#34d399', '#cbd5e1'];

    groups.forEach((g, idx) => {
      const cx = padL + groupW * (idx + 0.5);
      const vals = [g.hs, g.ls, g.leg];
      vals.forEach((v, bIdx) => {
        const bx = cx + (bIdx - 1.5) * (barW + 3) + 1.5;
        const by = toY(v);
        const bh = Math.max(1, padT + ph - by);
        ctx.fillStyle = colors[bIdx];
        ctx.fillRect(bx, by, barW, bh);
        if (bh > 12 || bIdx === 2) {
          ctx.fillStyle = th.text;
          ctx.textAlign = 'center';
          ctx.font = '9px monospace';
          ctx.fillText(v >= 10 ? v.toFixed(1) : v.toFixed(2), bx + barW / 2, Math.max(padT + 9, by - 3));
        }
      });
      ctx.fillStyle = th.text;
      ctx.font = '10px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(g.label, cx, padT + ph + 16);
    });

    // Legend
    const legend = [
      { label: `${res.phase}H 上管`, color: colors[0] },
      { label: `${res.phase}L 下管`, color: colors[1] },
      { label: '桥臂合计', color: colors[2] },
    ];
    let lx = padL;
    ctx.textAlign = 'left';
    for (const item of legend) {
      ctx.fillStyle = item.color;
      ctx.fillRect(lx, 8, 9, 7);
      ctx.fillStyle = th.text;
      ctx.fillText(item.label, lx + 13, 15);
      lx += ctx.measureText(item.label).width + 24;
    }
  }

  private drawCalibrationChart(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    res: SingleLegPowerLossResult,
    th: ReturnType<SingleLegDomHost['getCanvasTheme']>
  ): void {
    const cal = this.waveformCalibration;
    if (!cal || (!cal.highSide && !cal.lowSide)) {
      ctx.fillStyle = th.muted;
      ctx.font = '11px monospace';
      ctx.textAlign = 'center';
      ctx.fillText('尚未载入上下管实测波形 · 点击左侧「载入半桥温扫示例」或「导入 LTspice .raw/.log」进行校验', w / 2, h / 2);
      return;
    }

    const padL = 56;
    const padR = 20;
    const padT = 28;
    const padB = 34;
    const pw = Math.max(80, w - padL - padR);
    const ph = Math.max(60, h - padT - padB);

    const groups = [
      { label: '上管 Cond', meas: cal.highSide?.pCondW ?? 0, model: res.high.pCondW },
      { label: '上管 Sw', meas: cal.highSide?.pSwW ?? 0, model: res.high.pSwW },
      { label: '下管 Cond', meas: cal.lowSide?.pCondW ?? 0, model: res.low.pCondW },
      { label: '下管 Sw', meas: cal.lowSide?.pSwW ?? 0, model: res.low.pSwW },
      { label: '桥臂续流/死区', meas: cal.legMeasured.pFreewheelW, model: res.legTotal.pDeadW },
      { label: '桥臂总损耗', meas: cal.legMeasured.pTotalW, model: res.legTotal.pTotalW },
    ];
    const maxV = Math.max(0.1, ...groups.flatMap((g) => [g.meas, g.model])) * 1.18;
    const toY = (v: number) => padT + ph - (Math.max(0, v) / maxV) * ph;

    ctx.strokeStyle = th.grid;
    ctx.lineWidth = 1;
    ctx.font = '10px monospace';
    ctx.fillStyle = th.muted;
    ctx.textAlign = 'right';
    for (let i = 0; i <= 4; i++) {
      const y = padT + (ph * i) / 4;
      const v = maxV * (1 - i / 4);
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + pw, y);
      ctx.stroke();
      ctx.fillText(fmtW(v), padL - 6, y + 3);
    }

    const gw = pw / groups.length;
    const bw = Math.min(20, Math.max(8, gw * 0.3));
    groups.forEach((g, idx) => {
      const cx = padL + gw * (idx + 0.5);
      // Measured bar
      const yM = toY(g.meas);
      ctx.fillStyle = '#38bdf8';
      ctx.fillRect(cx - bw - 2, yM, bw, Math.max(1, padT + ph - yM));
      // Model bar
      const yMod = toY(g.model);
      ctx.fillStyle = '#a78bfa';
      ctx.fillRect(cx + 2, yMod, bw, Math.max(1, padT + ph - yMod));

      ctx.fillStyle = th.text;
      ctx.font = '9.5px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(g.label, cx, padT + ph + 16);
    });

    ctx.textAlign = 'left';
    ctx.font = '10px monospace';
    ctx.fillStyle = '#38bdf8';
    ctx.fillRect(padL, 8, 9, 7);
    ctx.fillStyle = th.text;
    ctx.fillText('实测波形积分 (单工况窗口)', padL + 13, 15);
    ctx.fillStyle = '#a78bfa';
    ctx.fillRect(padL + 185, 8, 9, 7);
    ctx.fillStyle = th.text;
    ctx.fillText('单桥臂模型 (电周期平均)', padL + 198, 15);
  }
}
