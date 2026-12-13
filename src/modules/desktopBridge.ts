/**
 * Waveform Viewer Pro - Tauri v2 Desktop Bridge & Accelerated Parser Router
 *
 * Provides a zero-npm-dependency bridge to the native Rust multi-core backend when running
 * inside the portable Windows `.exe` (Tauri v2), while automatically routing large binary
 * LTspice `.raw` files through the inline Web Worker pool when running in a browser or
 * standalone offline HTML file.
 */

import type { SamplingMetadata, WaveformChannel } from '../types/models';
import { analyzeSamplingQuality } from './qualityCheck';
import {
  applyLtspiceLogStepParams,
  parseLtspiceRawBuffer,
  type LtspiceParseOptions,
  type LtspiceParseResult,
} from '../parsers/ltspiceParser';
import {
  computeWorkerPool,
  parseLtspiceRawBinaryInWorker,
} from './computeWorkerPool';

interface TauriInternals {
  invoke: <T = unknown>(
    cmd: string,
    args?: Record<string, unknown> | Uint8Array | ArrayBuffer
  ) => Promise<T>;
}

interface TauriGlobalApi {
  core?: {
    invoke?: <T = unknown>(
      cmd: string,
      args?: Record<string, unknown> | Uint8Array | ArrayBuffer
    ) => Promise<T>;
  };
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
    __TAURI__?: TauriGlobalApi;
  }
}

export interface NativePacketHeaderMeta {
  title: string;
  plotName: string;
  stepCount: number;
  totalRunCount: number;
  loadedRunCount: number;
  truncatedChannelCount: number;
  maxChannelsLimit: number;
  channels: Array<{
    id: string;
    name: string;
    unit: string;
    runIndex: number;
    sampleCount: number;
  }>;
}

export interface NativeRawVariableInfo {
  varIndex: number;
  name: string;
  unit: string;
  varType: string;
}

export interface NativeRawRunInfo {
  runIndex: number;
  pointCount: number;
}

export interface NativeRawInspectResult {
  title: string;
  plotName: string;
  isDouble: boolean;
  totalPoints: number;
  fileSizeBytes: number;
  runs: NativeRawRunInfo[];
  variables: NativeRawVariableInfo[];
}

export interface NativePacketV2HeaderMeta extends NativePacketHeaderMeta {
  runs: NativeRawRunInfo[];
}

export interface NativePickedFileInfo {
  path: string;
  fileName: string;
  ext: string;
  sizeBytes: number;
}

export interface NativeFileStat {
  exists: boolean;
  sizeBytes: number;
  modifiedMs: number;
}

export interface ParseNativeRawOptions {
  maxChannels?: number;
  selectedVars?: number[];
  selectedRuns?: number[];
}

const PACKET_MAGIC_V1 = 'WAVEBIN1';
const PACKET_MAGIC_V2 = 'WAVEBIN2';
const WAVEIPC1_MAGIC = 'WAVEIPC1';

function getTauriInvoker(): TauriInternals['invoke'] | null {
  if (typeof window === 'undefined') return null;
  if (typeof window.__TAURI_INTERNALS__?.invoke === 'function') {
    return window.__TAURI_INTERNALS__.invoke.bind(window.__TAURI_INTERNALS__);
  }
  if (typeof window.__TAURI__?.core?.invoke === 'function') {
    return window.__TAURI__.core.invoke.bind(window.__TAURI__.core);
  }
  return null;
}

/**
 * Returns true when running inside the Tauri v2 Windows/desktop native shell.
 */
export function isTauriDesktop(): boolean {
  return getTauriInvoker() !== null;
}

/**
 * Normalizes binary payloads returned by Tauri v2 IPC (`ArrayBuffer`, `Uint8Array`,
 * other `ArrayBufferView`, or JSON-serialized `number[]`) into a `Uint8Array` whose
 * underlying buffer spans `[0, byteLength)`.
 *
 * Uses ZERO-COPY wrapping for `ArrayBuffer` and full-buffer `Uint8Array` so huge `.raw`
 * transfers never double renderer memory usage.
 */
export function normalizeTauriBinaryResponse(rawResp: unknown): Uint8Array {
  if (rawResp instanceof ArrayBuffer) {
    return new Uint8Array(rawResp);
  }
  if (rawResp instanceof Uint8Array) {
    if (rawResp.byteOffset === 0 && rawResp.byteLength === rawResp.buffer.byteLength) {
      return rawResp;
    }
    const owned = new Uint8Array(rawResp.byteLength);
    owned.set(rawResp);
    return owned;
  }
  if (ArrayBuffer.isView(rawResp)) {
    const view = new Uint8Array(rawResp.buffer, rawResp.byteOffset, rawResp.byteLength);
    const owned = new Uint8Array(view.byteLength);
    owned.set(view);
    return owned;
  }
  if (Array.isArray(rawResp)) {
    return Uint8Array.from(rawResp as number[]);
  }
  throw new Error('原生接口返回了非二进制数据类型。');
}

export async function invokeTauri<T>(
  cmd: string,
  args?: Record<string, unknown> | Uint8Array | ArrayBuffer
): Promise<T> {
  const invoke = getTauriInvoker();
  if (!invoke) {
    throw new Error('Not running inside Tauri desktop runtime.');
  }
  return invoke<T>(cmd, args === undefined ? {} : args);
}

/**
 * Hydrates a WaveformChannel object from typed arrays with computed bounds & quality metadata.
 * Accepts an optional precomputed `cachedBaseQuality` for channels sharing the same run timebase
 * so `analyzeSamplingQuality(t)` is computed ONCE per run rather than 24–256 times.
 */
function buildHydratedChannel(
  id: string,
  name: string,
  unit: string,
  color: string,
  t: Float64Array,
  v: Float32Array,
  runIndex?: number,
  visible = true,
  cachedBaseQuality?: SamplingMetadata
): WaveformChannel {
  let vMin = Infinity;
  let vMax = -Infinity;
  let nanCount = 0;
  for (let i = 0; i < v.length; i++) {
    const val = v[i];
    if (Number.isFinite(val)) {
      if (val < vMin) vMin = val;
      if (val > vMax) vMax = val;
    } else {
      nanCount++;
    }
  }
  if (!Number.isFinite(vMin) || !Number.isFinite(vMax)) {
    vMin = -1;
    vMax = 1;
  } else if (vMax - vMin < 1e-12) {
    const pad = Math.max(Math.abs(vMin) * 0.1, 0.5);
    vMin -= pad;
    vMax += pad;
  } else {
    const pad = (vMax - vMin) * 0.1;
    vMin -= pad;
    vMax += pad;
  }

  const baseQuality = cachedBaseQuality
    ? { ...cachedBaseQuality, signalNanCount: nanCount }
    : analyzeSamplingQuality(t, 0, nanCount);
  const metadata = {
    ...baseQuality,
    timebasePolicy: 'adaptive-solver' as const,
  };
  const dt = baseQuality.nominalDt ?? baseQuality.medianDt ?? null;
  const fs = baseQuality.sampleRate ?? (dt && dt > 0 ? 1 / dt : null);

  return {
    id,
    name,
    unit,
    color,
    visible,
    t,
    v,
    fs,
    dt,
    isMath: false,
    channelKind: 'raw',
    ltspiceRunIndex: runIndex,
    ltspiceStepLabel: runIndex !== undefined ? `Run ${runIndex + 1}` : undefined,
    sourceChannelIds: [],
    metadata,
    rawT: t,
    rawV: v,
    vMin,
    vMax,
    dataVersion: 1,
  };
}

/**
 * Decodes binary waveform packets returned by the Rust Tauri backend.
 *
 * Supports both:
 * - `WAVEBIN2` (shared timebase per run — stores `t` ONCE per run, 60–90% smaller)
 * - `WAVEBIN1` (legacy per-channel timebase layout, kept for backwards compatibility)
 */
export function decodeNativeWaveformPacket(
  buffer: ArrayBuffer,
  colors: string[]
): LtspiceParseResult {
  if (buffer.byteLength < 16) {
    throw new Error('原生波形数据包过短或已损坏。');
  }
  const bytes = new Uint8Array(buffer);
  const magic = String.fromCharCode(...bytes.subarray(0, 8));
  if (magic !== PACKET_MAGIC_V1 && magic !== PACKET_MAGIC_V2) {
    throw new Error(`未知的原生波形数据包格式头: ${magic}`);
  }
  const dv = new DataView(buffer);
  const metaLen = dv.getUint32(8, true);
  if (12 + metaLen > buffer.byteLength) {
    throw new Error('原生波形数据包元数据长度越界。');
  }
  const metaJson = new TextDecoder('utf-8').decode(bytes.subarray(12, 12 + metaLen));
  let offset = Math.ceil((12 + metaLen) / 8) * 8;

  const channels: Record<string, WaveformChannel> = {};
  const drawOrder: string[] = [];

  if (magic === PACKET_MAGIC_V2) {
    const meta = JSON.parse(metaJson) as NativePacketV2HeaderMeta;
    const runTimebases = new Map<number, { t: Float64Array; quality: SamplingMetadata }>();

    for (const runInfo of meta.runs || []) {
      const n = runInfo.pointCount;
      const tByteLen = n * 8;
      if (offset + tByteLen > buffer.byteLength) {
        throw new Error(`Run ${runInfo.runIndex + 1} 时间轴二进制数据截断。`);
      }
      // Owned aligned Float64Array shared across all channels in the same simulation run
      const t = new Float64Array(buffer.slice(offset, offset + tByteLen));
      offset = Math.ceil((offset + tByteLen) / 8) * 8;
      const quality = analyzeSamplingQuality(t, 0, 0);
      runTimebases.set(runInfo.runIndex, { t, quality });
    }

    for (let idx = 0; idx < meta.channels.length; idx++) {
      const chMeta = meta.channels[idx];
      const n = chMeta.sampleCount;
      const vByteLen = n * 4;
      if (offset + vByteLen > buffer.byteLength) {
        throw new Error(`通道 ${chMeta.name} 二进制数据截断。`);
      }
      const sharedRun = runTimebases.get(chMeta.runIndex);
      if (!sharedRun || sharedRun.t.length < n) {
        throw new Error(`通道 ${chMeta.name} 缺少对应的共享时间轴 (Run ${chMeta.runIndex + 1})。`);
      }
      const v = new Float32Array(buffer.slice(offset, offset + vByteLen));
      offset = Math.ceil((offset + vByteLen) / 8) * 8;
      const t = sharedRun.t.length === n ? sharedRun.t : sharedRun.t.subarray(0, n);

      const color = colors[idx % Math.max(1, colors.length)] || '#facc15';
      const defaultVisible =
        meta.channels.length <= 8 ? true : idx < 6;
      channels[chMeta.id] = buildHydratedChannel(
        chMeta.id,
        chMeta.name,
        chMeta.unit,
        color,
        t,
        v,
        meta.totalRunCount > 1 ? chMeta.runIndex : undefined,
        defaultVisible,
        sharedRun.quality
      );
      drawOrder.push(chMeta.id);
    }

    return {
      channels,
      drawOrder,
      plotName: meta.plotName || '',
      title: meta.title || '',
      stepCount: meta.stepCount || 1,
      totalRunCount: meta.totalRunCount || 1,
      loadedRunCount: meta.loadedRunCount || 1,
      truncatedChannelCount: meta.truncatedChannelCount || 0,
      maxChannelsLimit: meta.maxChannelsLimit || 256,
    };
  }

  // Legacy WAVEBIN1 decoding with per-run quality caching
  const meta = JSON.parse(metaJson) as NativePacketHeaderMeta;
  const cachedQualityByRun = new Map<number, SamplingMetadata>();

  for (let idx = 0; idx < meta.channels.length; idx++) {
    const chMeta = meta.channels[idx];
    const n = chMeta.sampleCount;
    const tByteLen = n * 8;
    const vByteLen = n * 4;
    if (offset + tByteLen + vByteLen > buffer.byteLength) {
      throw new Error(`通道 ${chMeta.name} 二进制数据截断。`);
    }
    const t = new Float64Array(buffer.slice(offset, offset + tByteLen));
    offset += tByteLen;
    const v = new Float32Array(buffer.slice(offset, offset + vByteLen));
    offset += vByteLen;
    offset = Math.ceil(offset / 8) * 8;

    let cachedQuality = cachedQualityByRun.get(chMeta.runIndex);
    if (!cachedQuality) {
      cachedQuality = analyzeSamplingQuality(t, 0, 0);
      cachedQualityByRun.set(chMeta.runIndex, cachedQuality);
    }

    const color = colors[idx % Math.max(1, colors.length)] || '#facc15';
    const defaultVisible = meta.channels.length <= 8 ? true : idx < 6;
    channels[chMeta.id] = buildHydratedChannel(
      chMeta.id,
      chMeta.name,
      chMeta.unit,
      color,
      t,
      v,
      meta.totalRunCount > 1 ? chMeta.runIndex : undefined,
      defaultVisible,
      cachedQuality
    );
    drawOrder.push(chMeta.id);
  }

  return {
    channels,
    drawOrder,
    plotName: meta.plotName || '',
    title: meta.title || '',
    stepCount: meta.stepCount || 1,
    totalRunCount: meta.totalRunCount || 1,
    loadedRunCount: meta.loadedRunCount || 1,
    truncatedChannelCount: meta.truncatedChannelCount || 0,
    maxChannelsLimit: meta.maxChannelsLimit || 256,
  };
}

/**
 * Returns any local waveform files passed to the EXE via CLI args (e.g. drag onto EXE icon).
 */
export async function takeStartupFilesNative(): Promise<NativePickedFileInfo[]> {
  if (!isTauriDesktop()) return [];
  return invokeTauri<NativePickedFileInfo[]>('take_startup_files', {});
}

/**
 * Opens the native OS multi-file picker when running in Tauri desktop mode.
 */
export async function pickLocalWaveformFilesNative(): Promise<NativePickedFileInfo[]> {
  return invokeTauri<NativePickedFileInfo[]>('pick_waveform_files', {});
}

/**
 * Opens the native OS single-file picker for LTspice live watching.
 */
export async function pickSingleWatchFileNative(): Promise<NativePickedFileInfo | null> {
  return invokeTauri<NativePickedFileInfo | null>('pick_single_watch_file', {});
}

/**
 * Reads lightweight file metadata (size & modified timestamp) for native LTspice live watching.
 */
export async function statLocalFileNative(filePath: string): Promise<NativeFileStat> {
  return invokeTauri<NativeFileStat>('stat_local_file', { filePath });
}

/**
 * Fast zero-allocation header & run-boundary inspection for binary LTspice `.raw` files.
 */
export async function inspectLtspiceRawNative(filePath: string): Promise<NativeRawInspectResult> {
  return invokeTauri<NativeRawInspectResult>('inspect_ltspice_raw_native', { filePath });
}

/**
 * Parses an LTspice binary `.raw` file directly from local disk via Rust memmap2 + rayon multi-core engine.
 * Supports optional variable & run subset filtering and `WAVEBIN2` shared-timebase packets.
 */
export async function parseLtspiceRawFromDiskNative(
  filePath: string,
  colors: string[],
  optionsOrMaxChannels?: ParseNativeRawOptions | number
): Promise<LtspiceParseResult> {
  const opts: ParseNativeRawOptions =
    typeof optionsOrMaxChannels === 'number'
      ? { maxChannels: optionsOrMaxChannels }
      : optionsOrMaxChannels ?? {};
  const rawResp = await invokeTauri<unknown>('parse_ltspice_raw_native', {
    filePath,
    maxChannels: opts.maxChannels ?? null,
    selectedVars: opts.selectedVars ?? null,
    selectedRuns: opts.selectedRuns ?? null,
  });
  const normalized = normalizeTauriBinaryResponse(rawResp);
  return decodeNativeWaveformPacket(normalized.buffer as ArrayBuffer, colors);
}

/**
 * Reads a user-selected local file from disk via Tauri backend and wraps it as a standard browser File
 * so existing Excel / WFM / CSV preview modal / .graphx pipelines work seamlessly.
 */
export async function readLocalFileAsBrowserFile(info: NativePickedFileInfo): Promise<File> {
  const rawResp = await invokeTauri<unknown>('read_local_file_bytes', {
    filePath: info.path,
  });
  const normalized = normalizeTauriBinaryResponse(rawResp);
  return new File([normalized.buffer as ArrayBuffer], info.fileName);
}

function encodeRawWriteFrame(filePath: string, payloadBytes: Uint8Array): Uint8Array {
  const metaBytes = new TextEncoder().encode(
    JSON.stringify({ filePath, byteLen: payloadBytes.byteLength })
  );
  const headerPadded = Math.ceil((12 + metaBytes.byteLength) / 8) * 8;
  const payloadPadded = Math.ceil(payloadBytes.byteLength / 8) * 8;
  const out = new Uint8Array(headerPadded + payloadPadded);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) out[i] = WAVEIPC1_MAGIC.charCodeAt(i);
  dv.setUint32(8, metaBytes.byteLength, true);
  out.set(metaBytes, 12);
  out.set(payloadBytes, headerPadded);
  return out;
}

function inferSaveFilterFromName(fileName: string): { filterName: string; extensions: string[] } {
  const ext = fileName.split('.').pop()?.toLowerCase() || '';
  switch (ext) {
    case 'png':
      return { filterName: 'PNG 图片', extensions: ['png'] };
    case 'svg':
      return { filterName: 'SVG 矢量图', extensions: ['svg'] };
    case 'csv':
      return { filterName: 'CSV 表格文件', extensions: ['csv'] };
    case 'xlsx':
      return { filterName: 'Excel 工作簿', extensions: ['xlsx'] };
    case 'json':
      return { filterName: 'JSON 数据文件', extensions: ['json'] };
    case 'graphx':
      return { filterName: 'WAVE-Test 工程文件', extensions: ['graphx'] };
    case 'html':
      return { filterName: 'HTML 报告文件', extensions: ['html'] };
    case 'lib':
    case 'sub':
    case 'cir':
    case 'txt':
      return { filterName: 'SPICE / 文本文件', extensions: [ext] };
    case 'zip':
      return { filterName: 'ZIP 压缩包', extensions: ['zip'] };
    default:
      return ext ? { filterName: `${ext.toUpperCase()} 文件`, extensions: [ext] } : { filterName: '所有文件', extensions: [] };
  }
}

export interface SaveFileResult {
  saved: boolean;
  canceled?: boolean;
  path?: string;
  fileName: string;
}

function triggerBrowserAnchorDownload(href: string, downloadName: string): void {
  const link = document.createElement('a');
  link.download = downloadName;
  link.href = href;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    document.body.removeChild(link);
  }
}

/**
 * Desktop-aware file saver:
 * - In Tauri Windows EXE: opens a native OS Save-As dialog and writes raw bytes directly via Rust IPC.
 * - In Web / Standalone HTML: triggers a standard Blob download with DOM-attached anchor & guaranteed URL cleanup.
 */
export async function saveFileDesktopAware(
  content: Blob | Uint8Array | string,
  defaultFileName: string,
  opts?: { filterName?: string; extensions?: string[]; mimeType?: string }
): Promise<SaveFileResult> {
  if (isTauriDesktop()) {
    const inferred = inferSaveFilterFromName(defaultFileName);
    const chosenPath = await invokeTauri<string | null>('pick_save_file_path', {
      defaultName: defaultFileName,
      filterName: opts?.filterName || inferred.filterName,
      extensions: opts?.extensions ?? inferred.extensions,
    });
    if (!chosenPath) {
      return { saved: false, canceled: true, fileName: defaultFileName };
    }
    let bytes: Uint8Array;
    if (content instanceof Uint8Array) {
      bytes = content;
    } else if (typeof content === 'string') {
      bytes = new TextEncoder().encode(content);
    } else {
      bytes = new Uint8Array(await content.arrayBuffer());
    }
    const frame = encodeRawWriteFrame(chosenPath, bytes);
    await invokeTauri<number>('write_local_file_raw', frame);
    return { saved: true, path: chosenPath, fileName: defaultFileName };
  }

  // Standard Web / Offline HTML download
  let blob: Blob;
  if (content instanceof Blob) {
    blob = content;
  } else if (typeof content === 'string') {
    blob = new Blob([content], { type: opts?.mimeType || 'text/plain;charset=utf-8' });
  } else {
    const copy = new Uint8Array(content.byteLength);
    copy.set(content);
    blob = new Blob([copy.buffer], { type: opts?.mimeType || 'application/octet-stream' });
  }
  const url = URL.createObjectURL(blob);
  triggerBrowserAnchorDownload(url, defaultFileName);
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return { saved: true, fileName: defaultFileName };
}

/**
 * Decodes a data URL (e.g. PNG canvas export) and saves via native Save-As dialog in EXE or download in Web.
 */
export async function saveDataUrlDesktopAware(
  dataUrl: string,
  defaultFileName: string,
  opts?: { filterName?: string; extensions?: string[] }
): Promise<SaveFileResult> {
  if (isTauriDesktop()) {
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx < 0) {
      throw new Error('无效的图像 Data URL。');
    }
    const b64 = dataUrl.slice(commaIdx + 1);
    const binStr = atob(b64);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) {
      bytes[i] = binStr.charCodeAt(i);
    }
    return saveFileDesktopAware(bytes, defaultFileName, opts);
  }
  triggerBrowserAnchorDownload(dataUrl, defaultFileName);
  return { saved: true, fileName: defaultFileName };
}

/**
 * Toggles fullscreen mode natively in Tauri Desktop EXE, or via standard Fullscreen API in browsers.
 */
export async function toggleAppFullscreen(): Promise<boolean> {
  if (isTauriDesktop()) {
    return invokeTauri<boolean>('toggle_window_fullscreen', {});
  }
  if (typeof document === 'undefined') return false;
  if (document.fullscreenElement) {
    await document.exitFullscreen();
    return false;
  }
  if (typeof document.documentElement.requestFullscreen === 'function') {
    await document.documentElement.requestFullscreen();
    return true;
  }
  return false;
}

export async function getAppFullscreenState(): Promise<boolean> {
  if (isTauriDesktop()) {
    try {
      return await invokeTauri<boolean>('is_window_fullscreen', {});
    } catch {
      return false;
    }
  }
  return typeof document !== 'undefined' && Boolean(document.fullscreenElement);
}

export interface DesktopPatchStatus {
  coreApiVersion: number;
  activeSource: 'builtin' | 'patch-dir' | 'patch-html';
  patchVersion: string | null;
  patchPath: string | null;
  fallbackReason: string | null;
  safeMode: boolean;
  exeDir: string;
}

export async function getDesktopPatchStatusNative(): Promise<DesktopPatchStatus | null> {
  if (!isTauriDesktop()) return null;
  try {
    return await invokeTauri<DesktopPatchStatus>('get_desktop_patch_status');
  } catch {
    return null;
  }
}

export async function installFrontendPatchNative(): Promise<DesktopPatchStatus | null> {
  if (!isTauriDesktop()) return null;
  return invokeTauri<DesktopPatchStatus | null>('install_frontend_patch_dialog');
}

export async function removeFrontendPatchNative(): Promise<DesktopPatchStatus | null> {
  if (!isTauriDesktop()) return null;
  return invokeTauri<DesktopPatchStatus>('remove_frontend_patch');
}

/**
 * Accelerated LTspice `.raw` parser for Web & Standalone HTML:
 * Routes large binary `.raw` buffers (>= 1.5 MB) to the inline Web Worker pool so the UI
 * stays responsive, transparently falling back to synchronous `parseLtspiceRawBuffer` for
 * small files, ASCII `.raw`, or Complex AC `.raw` files.
 */
export async function parseLtspiceRawAccelerated(
  buf: ArrayBuffer,
  colors: string[],
  opts?: LtspiceParseOptions
): Promise<LtspiceParseResult> {
  if (buf.byteLength >= 1_500_000 && computeWorkerPool.isAvailable()) {
    try {
      const workerRes = await parseLtspiceRawBinaryInWorker(buf, opts?.maxChannelsPerFile);
      const channels: Record<string, WaveformChannel> = {};
      const drawOrder: string[] = [];
      const cachedQualityByRun = new Map<number, SamplingMetadata>();
      for (let i = 0; i < workerRes.channels.length; i++) {
        const wc = workerRes.channels[i];
        let cachedQuality = cachedQualityByRun.get(wc.runIndex);
        if (!cachedQuality) {
          cachedQuality = analyzeSamplingQuality(wc.t, 0, 0);
          cachedQualityByRun.set(wc.runIndex, cachedQuality);
        }
        const color = colors[i % Math.max(1, colors.length)] || '#facc15';
        const defaultVisible = workerRes.channels.length <= 8 ? true : i < 6;
        channels[wc.id] = buildHydratedChannel(
          wc.id,
          wc.name,
          wc.unit,
          color,
          wc.t,
          wc.v,
          workerRes.totalRunCount > 1 ? wc.runIndex : undefined,
          defaultVisible,
          cachedQuality
        );
        drawOrder.push(wc.id);
      }
      const parsed: LtspiceParseResult = {
        channels,
        drawOrder,
        plotName: workerRes.plotName,
        title: workerRes.title,
        stepCount: workerRes.stepCount,
        totalRunCount: workerRes.totalRunCount,
        loadedRunCount: workerRes.loadedRunCount,
        truncatedChannelCount: workerRes.truncatedChannelCount,
        maxChannelsLimit: workerRes.maxChannelsLimit,
      };
      if (opts?.logText) {
        applyLtspiceLogStepParams(parsed, opts.logText);
      }
      return parsed;
    } catch {
      // Fall back cleanly to full main-thread parser (handles ASCII / Complex .raw)
    }
  }
  return parseLtspiceRawBuffer(buf, colors, opts);
}
