/**
 * Waveform Viewer Pro - Multi-Threaded Inline Blob Web Worker Compute Pool
 *
 * Uses a self-contained inline Blob URL worker so multi-core background computation works
 * identically across Vite dev, production web, standalone single-file `file://` offline HTML,
 * and Tauri v2 Windows portable `.exe` without emitting extra asset chunks.
 *
 * Offloads heavy numerical & parsing kernels via zero-copy Transferable ArrayBuffers:
 *   - LTspice binary `.raw` de-interleaving (UTF-16LE / ASCII headers, float32/float64, multi-run `.step`)
 *   - Peak-preserving Min-Max envelope decimation
 *   - Exact trapezoidal instantaneous power & signed energy integration (E+, E-, Etotal, Pavg)
 */

export interface WorkerLtspiceBinaryChannel {
  id: string;
  name: string;
  unit: string;
  runIndex: number;
  t: Float64Array;
  v: Float32Array;
}

export interface WorkerLtspiceBinaryResult {
  title: string;
  plotName: string;
  stepCount: number;
  totalRunCount: number;
  loadedRunCount: number;
  truncatedChannelCount: number;
  maxChannelsLimit: number;
  channels: WorkerLtspiceBinaryChannel[];
}

export interface WorkerPowerIntegrationResult {
  energySignedJ: number;
  energyPositiveJ: number;
  energyNegativeJ: number;
  durationSec: number;
  avgPowerW: number;
}

const WORKER_SCRIPT = `
'use strict';

function inferSpiceUnit(varName, varType) {
  const n = (varName || '').trim().toLowerCase();
  const t = (varType || '').trim().toLowerCase();
  if (t.includes('voltage') || n.startsWith('v(')) return 'V';
  if (t.includes('current') || n.startsWith('i(') || n.startsWith('ix(')) return 'A';
  if (t.includes('power') || n.startsWith('p(')) return 'W';
  if (t.includes('temp') || n.includes('tj') || n.includes('temp')) return '°C';
  if (t.includes('frequency')) return 'Hz';
  if (t.includes('time')) return 's';
  return '';
}

function parseLtspiceRawBinary(buffer, maxChannelsOverride) {
  const bytes = new Uint8Array(buffer);
  const len = bytes.length;
  if (len < 32) throw new Error('LTspice .raw 文件过小，不是有效的二进制仿真文件。');

  // Detect UTF-16LE header (LTspice XVII/24) vs ASCII header (LTspice IV)
  let isUtf16 = false;
  if (len >= 20 && bytes[1] === 0 && bytes[3] === 0 && bytes[5] === 0) {
    isUtf16 = true;
  } else if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    isUtf16 = true;
  }

  let dataOffset = -1;
  let headerText = '';

  if (isUtf16) {
    const startOff = (bytes[0] === 0xff && bytes[1] === 0xfe) ? 2 : 0;
    const scanLimit = Math.min(len, 512 * 1024);
    const marker = 'Binary:\\n';
    const markerCr = 'Binary:\\r\\n';
    const decoder = new TextDecoder('utf-16le');
    const headerChunk = decoder.decode(bytes.subarray(startOff, scanLimit));
    let idx = headerChunk.indexOf(marker);
    let mLen = marker.length;
    if (idx < 0) {
      idx = headerChunk.indexOf(markerCr);
      mLen = markerCr.length;
    }
    if (idx < 0) throw new Error('未识别到二进制 Binary: 标记（可能是 ASCII 格式 .raw）。');
    headerText = headerChunk.slice(0, idx);
    dataOffset = startOff + (idx + mLen) * 2;
  } else {
    const scanLimit = Math.min(len, 512 * 1024);
    const decoder = new TextDecoder('latin1');
    const headerChunk = decoder.decode(bytes.subarray(0, scanLimit));
    let idx = headerChunk.indexOf('Binary:\\n');
    let mLen = 8;
    if (idx < 0) {
      idx = headerChunk.indexOf('Binary:\\r\\n');
      mLen = 9;
    }
    if (idx < 0) throw new Error('未识别到二进制 Binary: 标记（可能是 ASCII 格式 .raw）。');
    headerText = headerChunk.slice(0, idx);
    dataOffset = idx + mLen;
  }

  let title = '';
  let plotName = '';
  let flagsStr = '';
  let numVars = 0;
  let numPoints = 0;
  const vars = [];
  let inVars = false;

  const lines = headerText.split(/\\r?\\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (inVars) {
      const m = /^\\s*(\\d+)\\s+(\\S+)\\s+(.+)$/.exec(line);
      if (m) {
        vars.push({ index: parseInt(m[1], 10), name: m[2].trim(), type: m[3].trim() });
      }
      continue;
    }
    const lower = trimmed.toLowerCase();
    if (lower.startsWith('title:')) title = trimmed.slice(6).trim();
    else if (lower.startsWith('plotname:')) plotName = trimmed.slice(9).trim();
    else if (lower.startsWith('flags:')) flagsStr = trimmed.slice(6).trim().toLowerCase();
    else if (lower.startsWith('no. variables:')) numVars = parseInt(trimmed.slice(14).trim(), 10) || 0;
    else if (lower.startsWith('no. points:')) numPoints = parseInt(trimmed.slice(11).trim(), 10) || 0;
    else if (lower.startsWith('variables:')) inVars = true;
  }

  if (flagsStr.includes('complex')) {
    throw new Error('COMPLEX_RAW_FALLBACK');
  }
  if (numVars < 2 || numPoints < 2 || vars.length < 2) {
    throw new Error('LTspice .raw 变量或采样点元数据不完整。');
  }

  const isDouble = flagsStr.includes('double');
  const valBytes = isDouble ? 8 : 4;
  const rowBytes = 8 + (numVars - 1) * valBytes;
  const availPoints = Math.min(numPoints, Math.floor((len - dataOffset) / rowBytes));
  if (availPoints < 2) throw new Error('LTspice .raw 二进制数据区截断。');

  const dv = new DataView(buffer, dataOffset, availPoints * rowBytes);

  // Pass 1: Read timestamps & split multi-.step runs where time resets backward
  const allT = new Float64Array(availPoints);
  const runRanges = [];
  let runStart = 0;
  for (let i = 0; i < availPoints; i++) {
    const tVal = Math.abs(dv.getFloat64(i * rowBytes, true));
    allT[i] = tVal;
    if (i > runStart && tVal < allT[i - 1] * 0.999999 && (allT[i - 1] - tVal) > 1e-15) {
      if (i - runStart >= 2) runRanges.push([runStart, i]);
      runStart = i;
    }
  }
  if (availPoints - runStart >= 2) runRanges.push([runStart, availPoints]);

  const totalRunCount = Math.max(1, runRanges.length);
  const defaultLimit = totalRunCount > 1 ? 256 : 24;
  const maxChannelsLimit = Math.max(1, maxChannelsOverride || defaultLimit);
  const signalVarCount = numVars - 1;
  const channels = [];
  const transferables = [];
  let truncatedChannelCount = 0;
  let loadedRunSet = new Set();

  for (let rIdx = 0; rIdx < runRanges.length; rIdx++) {
    const r0 = runRanges[rIdx][0];
    const r1 = runRanges[rIdx][1];
    const rLen = r1 - r0;

    for (let vIdx = 1; vIdx < numVars; vIdx++) {
      if (channels.length >= maxChannelsLimit) {
        truncatedChannelCount++;
        continue;
      }
      const tArr = new Float64Array(rLen);
      const vArr = new Float32Array(rLen);
      const colByteOff = 8 + (vIdx - 1) * valBytes;
      for (let i = 0; i < rLen; i++) {
        const srcIdx = r0 + i;
        tArr[i] = allT[srcIdx];
        vArr[i] = isDouble
          ? dv.getFloat64(srcIdx * rowBytes + colByteOff, true)
          : dv.getFloat32(srcIdx * rowBytes + colByteOff, true);
      }
      const vMeta = vars[vIdx] || { name: 'V' + vIdx, type: '' };
      const baseName = vMeta.name;
      const runTag = totalRunCount > 1 ? ' [Run ' + (rIdx + 1) + ']' : '';
      channels.push({
        id: 'lt_r' + rIdx + '_v' + vIdx,
        name: baseName + runTag,
        unit: inferSpiceUnit(baseName, vMeta.type),
        runIndex: rIdx,
        t: tArr,
        v: vArr,
      });
      transferables.push(tArr.buffer, vArr.buffer);
      loadedRunSet.add(rIdx);
    }
  }

  return {
    result: {
      title,
      plotName,
      stepCount: totalRunCount,
      totalRunCount,
      loadedRunCount: loadedRunSet.size,
      truncatedChannelCount,
      maxChannelsLimit,
      channels,
    },
    transferables,
  };
}

function decimateMinMaxWorker(t, v, startIdx, endIdx, bucketCount) {
  const s0 = Math.max(0, startIdx | 0);
  const s1 = Math.min(t.length, Math.min(v.length, endIdx | 0));
  const len = s1 - s0;
  if (len <= 0) return { outT: new Float64Array(0), outV: new Float32Array(0) };

  const bCnt = Math.max(2, bucketCount | 0);
  if (len <= bCnt * 2) {
    const outT = t.slice(s0, s1);
    const outV = v.slice(s0, s1);
    return { outT, outV };
  }

  const t0 = t[s0];
  const span = t[s1 - 1] - t0;
  if (!(span > 0) || !Number.isFinite(span)) {
    const outT = t.slice(s0, s1);
    const outV = v.slice(s0, s1);
    return { outT, outV };
  }

  const maxOut = Math.min(len, bCnt * 4 + 8);
  const outT = new Float64Array(maxOut);
  const outV = new Float32Array(maxOut);
  let outLen = 0;
  const invBin = bCnt / span;

  let curBucket = -1;
  let bFirst = -1, bLast = -1, bMinIdx = -1, bMaxIdx = -1;
  let bMinVal = Infinity, bMaxVal = -Infinity;
  let bCount = 0;

  const pushIdx = (idx) => {
    const ti = t[idx];
    const vi = v[idx];
    if (outLen > 0 && outT[outLen - 1] === ti && outV[outLen - 1] === vi) return;
    if (outLen >= maxOut) return;
    outT[outLen] = ti;
    outV[outLen] = vi;
    outLen++;
  };

  const flush = () => {
    if (bCount <= 0) return;
    if (bCount === 1) { pushIdx(bFirst); return; }
    if (bCount === 2) { pushIdx(bFirst); pushIdx(bLast); return; }
    pushIdx(bFirst);
    if (bMinIdx <= bMaxIdx) {
      if (bMinIdx !== bFirst && bMinIdx !== bLast) pushIdx(bMinIdx);
      if (bMaxIdx !== bFirst && bMaxIdx !== bLast && bMaxIdx !== bMinIdx) pushIdx(bMaxIdx);
    } else {
      if (bMaxIdx !== bFirst && bMaxIdx !== bLast) pushIdx(bMaxIdx);
      if (bMinIdx !== bFirst && bMinIdx !== bLast && bMinIdx !== bMaxIdx) pushIdx(bMinIdx);
    }
    pushIdx(bLast);
  };

  for (let i = s0; i < s1; i++) {
    const vi = v[i];
    if (!Number.isFinite(vi)) continue;
    let b = Math.floor((t[i] - t0) * invBin);
    if (b < 0) b = 0;
    else if (b >= bCnt) b = bCnt - 1;
    if (b !== curBucket) {
      flush();
      curBucket = b;
      bFirst = bLast = bMinIdx = bMaxIdx = i;
      bMinVal = bMaxVal = vi;
      bCount = 1;
    } else {
      bLast = i;
      if (vi < bMinVal) { bMinVal = vi; bMinIdx = i; }
      if (vi > bMaxVal) { bMaxVal = vi; bMaxIdx = i; }
      bCount++;
    }
  }
  flush();

  return {
    outT: outT.slice(0, outLen),
    outV: outV.slice(0, outLen),
  };
}

function integratePowerWorker(time, vds, ids, tStart, tEnd) {
  const n = Math.min(time.length, Math.min(vds.length, ids.length));
  if (n < 2 || !(tEnd > tStart)) {
    return { energySignedJ: 0, energyPositiveJ: 0, energyNegativeJ: 0, durationSec: 0, avgPowerW: 0 };
  }
  let ePos = 0;
  let eNeg = 0;
  let dur = 0;
  for (let i = 1; i < n; i++) {
    const t0 = time[i - 1];
    const t1 = time[i];
    if (t1 <= tStart) continue;
    if (t0 >= tEnd) break;
    const p0 = vds[i - 1] * ids[i - 1];
    const p1 = vds[i] * ids[i];
    if (!Number.isFinite(p0) || !Number.isFinite(p1) || !(t1 > t0)) continue;
    const c0 = Math.max(t0, tStart);
    const c1 = Math.min(t1, tEnd);
    const dt = c1 - c0;
    if (!(dt > 0)) continue;
    const f0 = (c0 - t0) / (t1 - t0);
    const f1 = (c1 - t0) / (t1 - t0);
    const q0 = p0 + f0 * (p1 - p0);
    const q1 = p0 + f1 * (p1 - p0);
    if ((q0 >= 0 && q1 >= 0) || (q0 <= 0 && q1 <= 0)) {
      const area = 0.5 * (q0 + q1) * dt;
      if (area >= 0) ePos += area;
      else eNeg += area;
    } else {
      const denom = Math.abs(q0) + Math.abs(q1);
      const split = denom > 1e-18 ? Math.abs(q0) / denom : 0.5;
      const a0 = 0.5 * q0 * (dt * split);
      const a1 = 0.5 * q1 * (dt * (1 - split));
      if (a0 >= 0) ePos += a0; else eNeg += a0;
      if (a1 >= 0) ePos += a1; else eNeg += a1;
    }
    dur += dt;
  }
  const eSigned = ePos + eNeg;
  return {
    energySignedJ: eSigned,
    energyPositiveJ: ePos,
    energyNegativeJ: eNeg,
    durationSec: dur,
    avgPowerW: dur > 0 ? eSigned / dur : 0,
  };
}

self.onmessage = function (ev) {
  const msg = ev.data;
  if (!msg || typeof msg.id !== 'number') return;
  try {
    if (msg.type === 'parse_ltspice_raw_binary') {
      const out = parseLtspiceRawBinary(msg.buffer, msg.maxChannels);
      self.postMessage({ id: msg.id, ok: true, result: out.result }, out.transferables);
    } else if (msg.type === 'decimate_minmax') {
      const out = decimateMinMaxWorker(msg.t, msg.v, msg.startIdx, msg.endIdx, msg.bucketCount);
      self.postMessage({ id: msg.id, ok: true, result: out }, [out.outT.buffer, out.outV.buffer]);
    } else if (msg.type === 'integrate_power') {
      const res = integratePowerWorker(msg.time, msg.vds, msg.ids, msg.tStart, msg.tEnd);
      self.postMessage({ id: msg.id, ok: true, result: res });
    } else {
      self.postMessage({ id: msg.id, ok: false, error: 'Unknown worker task: ' + msg.type });
    }
  } catch (err) {
    self.postMessage({ id: msg.id, ok: false, error: err && err.message ? err.message : String(err) });
  }
};
`;

interface PendingJob {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
}

class ComputeWorkerPool {
  private workers: Worker[] = [];
  private workerBlobUrl: string | null = null;
  private nextWorkerIdx = 0;
  private nextJobId = 1;
  private pending = new Map<number, PendingJob>();
  private initFailed = false;

  public isAvailable(): boolean {
    return (
      !this.initFailed &&
      typeof Worker !== 'undefined' &&
      typeof Blob !== 'undefined' &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function'
    );
  }

  private ensureWorkers(): Worker[] {
    if (this.workers.length > 0 || !this.isAvailable()) return this.workers;
    try {
      const blob = new Blob([WORKER_SCRIPT], { type: 'application/javascript' });
      this.workerBlobUrl = URL.createObjectURL(blob);
      const cores = typeof navigator !== 'undefined' && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 4;
      const poolSize = Math.max(1, Math.min(4, cores - 1));
      for (let i = 0; i < poolSize; i++) {
        const w = new Worker(this.workerBlobUrl);
        w.onmessage = (ev: MessageEvent) => {
          const data = ev.data;
          if (!data || typeof data.id !== 'number') return;
          const job = this.pending.get(data.id);
          if (!job) return;
          this.pending.delete(data.id);
          if (data.ok) job.resolve(data.result);
          else job.reject(new Error(data.error || 'Worker computation failed'));
        };
        w.onerror = (ev) => {
          // Reject any pending jobs cleanly on fatal worker error and allow fallback
          const err = new Error(ev.message || 'Compute worker runtime error');
          for (const [id, job] of this.pending.entries()) {
            this.pending.delete(id);
            job.reject(err);
          }
        };
        this.workers.push(w);
      }
    } catch {
      this.initFailed = true;
      this.workers = [];
    }
    return this.workers;
  }

  public dispatch<T>(payload: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> {
    const pool = this.ensureWorkers();
    if (pool.length === 0) {
      return Promise.reject(new Error('Web Worker pool unavailable'));
    }
    const id = this.nextJobId++;
    const worker = pool[this.nextWorkerIdx % pool.length];
    this.nextWorkerIdx = (this.nextWorkerIdx + 1) % pool.length;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ ...payload, id }, transfer);
    });
  }

  public dispose(): void {
    for (const w of this.workers) {
      try {
        w.terminate();
      } catch {
        // ignore
      }
    }
    this.workers = [];
    if (this.workerBlobUrl) {
      try {
        URL.revokeObjectURL(this.workerBlobUrl);
      } catch {
        // ignore
      }
      this.workerBlobUrl = null;
    }
  }
}

export const computeWorkerPool = new ComputeWorkerPool();

/**
 * Offloads binary LTspice `.raw` decoding to a background Web Worker using zero-copy ArrayBuffer transfer.
 * Callers should pass a sliced/owned ArrayBuffer (or accept transfer) and fall back to main-thread
 * `parseLtspiceRawBuffer` on rejection (e.g., ASCII or Complex `.raw` files).
 */
export async function parseLtspiceRawBinaryInWorker(
  buffer: ArrayBuffer,
  maxChannels?: number
): Promise<WorkerLtspiceBinaryResult> {
  const copy = buffer.slice(0);
  return computeWorkerPool.dispatch<WorkerLtspiceBinaryResult>(
    { type: 'parse_ltspice_raw_binary', buffer: copy, maxChannels },
    [copy]
  );
}

/**
 * Offloads peak-preserving Min-Max decimation to the background worker pool.
 */
export async function decimateMinMaxInWorker(
  t: Float64Array,
  v: Float32Array,
  startIdx: number,
  endIdx: number,
  bucketCount: number
): Promise<{ outT: Float64Array; outV: Float32Array }> {
  const tSlice = t.slice(Math.max(0, startIdx), Math.min(t.length, endIdx));
  const vSlice = v.slice(Math.max(0, startIdx), Math.min(v.length, endIdx));
  return computeWorkerPool.dispatch<{ outT: Float64Array; outV: Float32Array }>(
    {
      type: 'decimate_minmax',
      t: tSlice,
      v: vSlice,
      startIdx: 0,
      endIdx: Math.min(tSlice.length, vSlice.length),
      bucketCount,
    },
    [tSlice.buffer, vSlice.buffer]
  );
}

/**
 * Offloads exact trapezoidal instantaneous power integration `Vds(t) * Ids(t)` to the background worker pool.
 */
export async function integratePowerInWorker(
  time: Float64Array,
  vds: Float32Array,
  ids: Float32Array,
  tStart: number,
  tEnd: number
): Promise<WorkerPowerIntegrationResult> {
  const tCopy = time.slice();
  const vCopy = vds.slice();
  const iCopy = ids.slice();
  return computeWorkerPool.dispatch<WorkerPowerIntegrationResult>(
    { type: 'integrate_power', time: tCopy, vds: vCopy, ids: iCopy, tStart, tEnd },
    [tCopy.buffer, vCopy.buffer, iCopy.buffer]
  );
}
