import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { parseCssColorToRgba } from '../engine/webglTraceRenderer';
import {
  decodeNativeWaveformPacket,
  isTauriDesktop,
  normalizeTauriBinaryResponse,
  parseLtspiceRawAccelerated,
  pickLocalWaveformFilesNative,
  readLocalFileAsBrowserFile,
  type NativePacketHeaderMeta,
} from './desktopBridge';
import { parseLtspiceRawBuffer } from '../parsers/ltspiceParser';
import {
  analyzeDoublePulseTestAccelerated,
  decodeWaveIpc1,
  deconvolveThermalImpedanceAccelerated,
  encodeWaveIpc1,
  extractTempPowerRomModeAAccelerated,
  readF32Section,
  readF64Section,
  runFocStallSweepAccelerated,
  runNativeBatchSwitchingWindows,
  runNativeCompressPwlRdp,
  runNativeParallelDeskew,
  simulateCauerZohAccelerated,
} from './nativeComputeBridge';
import {
  deconvolveThermalImpedance,
  simulateCauerZohWithDiagnostics,
} from './thermalEngine';
import { analyzeDoublePulseTest, generateDptDemoChannels } from './dptAnalyzer';
import { DEFAULT_FOC_MODEL, runFocStallSweep } from './focThermal';
import { extractTempPowerRomModeA, generateModeADemoTempChannels } from './focThermal/tempPowerRomEngine';

function align8(n: number): number {
  return Math.ceil(n / 8) * 8;
}

function encodeWavebin1Packet(
  meta: NativePacketHeaderMeta,
  payloads: Array<{ t: Float64Array; v: Float32Array }>
): ArrayBuffer {
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta));
  const headerPadded = align8(12 + metaBytes.byteLength);
  let totalBytes = headerPadded;
  for (const p of payloads) {
    totalBytes += align8(p.t.byteLength + p.v.byteLength);
  }

  const out = new ArrayBuffer(totalBytes);
  const u8 = new Uint8Array(out);
  const dv = new DataView(out);

  const magic = 'WAVEBIN1';
  for (let i = 0; i < 8; i++) u8[i] = magic.charCodeAt(i);
  dv.setUint32(8, metaBytes.byteLength, true);
  u8.set(metaBytes, 12);

  let offset = headerPadded;
  for (const p of payloads) {
    for (let i = 0; i < p.t.length; i++) {
      dv.setFloat64(offset + i * 8, p.t[i], true);
    }
    offset += p.t.byteLength;
    for (let i = 0; i < p.v.length; i++) {
      dv.setFloat32(offset + i * 4, p.v[i], true);
    }
    offset = align8(offset + p.v.byteLength);
  }
  return out;
}

function buildSyntheticBinaryRaw(rows: Array<[number, number, number]>): ArrayBuffer {
  const header = [
    'Title: test_accel.asc',
    'Plotname: Transient Analysis',
    'Flags: real forward',
    'No. Variables: 3',
    `No. Points: ${rows.length}`,
    'Variables:',
    '\t0\ttime\ttime',
    '\t1\tV(ds)\tvoltage',
    '\t2\tI(D1)\tdevice_current',
    'Binary:',
    '',
  ].join('\n');

  const headerBytes = new TextEncoder().encode(header);
  const rowBytes = 8 + 4 + 4;
  const buf = new ArrayBuffer(headerBytes.byteLength + rows.length * rowBytes);
  new Uint8Array(buf).set(headerBytes, 0);
  const dv = new DataView(buf, headerBytes.byteLength);
  rows.forEach(([t, v, i], idx) => {
    const off = idx * rowBytes;
    dv.setFloat64(off, t, true);
    dv.setFloat32(off + 8, v, true);
    dv.setFloat32(off + 12, i, true);
  });
  return buf;
}

test('parseCssColorToRgba decodes hex, rgba, and fallback colors accurately', () => {
  const c6 = parseCssColorToRgba('#06b6d4', 0.8);
  assert.ok(Math.abs(c6[0] - 6 / 255) < 1e-4);
  assert.ok(Math.abs(c6[1] - 182 / 255) < 1e-4);
  assert.ok(Math.abs(c6[2] - 212 / 255) < 1e-4);
  assert.ok(Math.abs(c6[3] - 0.8) < 1e-4);

  const c3 = parseCssColorToRgba('#f0a');
  assert.ok(Math.abs(c3[0] - 1) < 1e-4);
  assert.ok(Math.abs(c3[1] - 0) < 1e-4);
  assert.ok(Math.abs(c3[2] - 170 / 255) < 1e-4);

  const cRgba = parseCssColorToRgba('rgba(250, 204, 21, 0.5)', 0.5);
  assert.ok(Math.abs(cRgba[0] - 250 / 255) < 1e-4);
  assert.ok(Math.abs(cRgba[3] - 0.25) < 1e-4);

  const cFallback = parseCssColorToRgba('not-a-color');
  assert.equal(cFallback.length, 4);
});

test('decodeNativeWaveformPacket decodes 8-byte aligned WAVEBIN1 multi-run packets', () => {
  const meta: NativePacketHeaderMeta = {
    title: 'halfbridge.asc',
    plotName: 'Transient Analysis',
    stepCount: 2,
    totalRunCount: 2,
    loadedRunCount: 2,
    truncatedChannelCount: 0,
    maxChannelsLimit: 256,
    channels: [
      { id: 'lt_r0_v1', name: 'V(ds) [Run 1/2]', unit: 'V', runIndex: 0, sampleCount: 3 },
      { id: 'lt_r1_v1', name: 'V(ds) [Run 2/2]', unit: 'V', runIndex: 1, sampleCount: 3 },
    ],
  };

  const t0 = new Float64Array([0, 1e-6, 2e-6]);
  const v0 = new Float32Array([0, 48.5, 96.0]);
  const t1 = new Float64Array([0, 1e-6, 2e-6]);
  const v1 = new Float32Array([0, 60.0, 120.0]);

  const packet = encodeWavebin1Packet(meta, [
    { t: t0, v: v0 },
    { t: t1, v: v1 },
  ]);

  const parsed = decodeNativeWaveformPacket(packet, ['#facc15', '#38bdf8']);
  assert.equal(parsed.title, 'halfbridge.asc');
  assert.equal(parsed.totalRunCount, 2);
  assert.deepEqual(parsed.drawOrder, ['lt_r0_v1', 'lt_r1_v1']);
  assert.equal(parsed.channels['lt_r0_v1'].ltspiceRunIndex, 0);
  assert.equal(parsed.channels['lt_r1_v1'].ltspiceRunIndex, 1);
  assert.equal(parsed.channels['lt_r0_v1'].ltspiceStepLabel, 'Run 1');
  assert.equal(parsed.channels['lt_r0_v1'].metadata.timebasePolicy, 'adaptive-solver');
  assert.equal(parsed.channels['lt_r0_v1'].unit, 'V');
  assert.ok(Math.abs(parsed.channels['lt_r0_v1'].t[2] - 2e-6) < 1e-12);
  assert.ok(Math.abs(parsed.channels['lt_r1_v1'].v[2] - 120.0) < 1e-4);
});

test('decodeNativeWaveformPacket rejects invalid magic or truncated binary packets', () => {
  const badMagic = new TextEncoder().encode('BADMAGIC00000000').buffer;
  assert.throws(() => decodeNativeWaveformPacket(badMagic, ['#fff']), /格式头/);
  assert.throws(() => decodeNativeWaveformPacket(new ArrayBuffer(8), ['#fff']), /过短/);
});

test('parseLtspiceRawAccelerated matches parseLtspiceRawBuffer output cleanly in Node/Web', async () => {
  assert.equal(isTauriDesktop(), false);
  const raw = buildSyntheticBinaryRaw([
    [0, 0, 0],
    [1e-6, 24, 5],
    [2e-6, 48, 10],
    [0, 0, 0],
    [1e-6, 30, 6],
    [2e-6, 60, 12],
  ]);
  const colors = ['#facc15', '#38bdf8', '#34d399', '#f472b6'];
  const syncRes = parseLtspiceRawBuffer(raw, colors);
  const accelRes = await parseLtspiceRawAccelerated(raw, colors);

  assert.equal(accelRes.totalRunCount, syncRes.totalRunCount);
  assert.equal(accelRes.drawOrder.length, syncRes.drawOrder.length);
  for (const id of syncRes.drawOrder) {
    assert.equal(accelRes.channels[id].name, syncRes.channels[id].name);
    assert.equal(accelRes.channels[id].v.length, syncRes.channels[id].v.length);
    assert.ok(Math.abs(accelRes.channels[id].v[2] - syncRes.channels[id].v[2]) < 1e-4);
  }
});

test('Tauri Windows icon assets exist with valid PNG and ICO binary signatures', () => {
  const iconsDir = path.resolve(import.meta.dirname, '..', '..', 'src-tauri', 'icons');
  for (const pngName of ['32x32.png', '128x128.png', '128x128@2x.png', 'icon.png']) {
    const buf = fs.readFileSync(path.join(iconsDir, pngName));
    assert.equal(buf[0], 0x89, `${pngName} PNG signature byte 0`);
    assert.equal(buf[1], 0x50, `${pngName} PNG signature byte 1`);
    assert.equal(buf[2], 0x4e, `${pngName} PNG signature byte 2`);
    assert.equal(buf[3], 0x47, `${pngName} PNG signature byte 3`);
  }
  const ico = fs.readFileSync(path.join(iconsDir, 'icon.ico'));
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1); // ICO type
  assert.ok(ico.readUInt16LE(4) >= 3, 'ICO should embed multiple resolutions');
});

function toArrayBuffer(u8: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(u8.byteLength);
  new Uint8Array(out).set(u8);
  return out;
}

test('WAVEIPC1 binary codec round-trips 8-byte-aligned f64/f32 sections and rejects bad packets', () => {
  const t = new Float64Array([0, 1.25e-6, 2.5e-6]);
  const v = new Float32Array([-12.5, 0.25, 48.75]); // odd count => 12 bytes, must pad to 16 bytes
  const p = new Float64Array([10.5, 20.5]);
  const frame = encodeWaveIpc1({ cmd: 'test', n: 3 }, [t, v, p]);
  assert.equal(frame.byteLength % 8, 0);

  const decoded = decodeWaveIpc1<{ cmd: string; n: number }>(toArrayBuffer(frame));
  assert.deepEqual(decoded.meta, { cmd: 'test', n: 3 });

  const cursor = { offset: 0 };
  const dt = readF64Section(decoded.payload, cursor, 3);
  const dv = readF32Section(decoded.payload, cursor, 3);
  const dp = readF64Section(decoded.payload, cursor, 2);
  assert.deepEqual(Array.from(dt), Array.from(t));
  assert.deepEqual(Array.from(dv), Array.from(v));
  assert.deepEqual(Array.from(dp), Array.from(p));

  const badMagic = new TextEncoder().encode('WRONGMAG00000000').buffer;
  assert.throws(() => decodeWaveIpc1(badMagic), /魔数/);
  assert.throws(() => decodeWaveIpc1(new ArrayBuffer(8)), /过短/);
});

test('Accelerated DPT, thermal deconv, Cauer ODE, FOC stall & ROM Mode A match reference engines in Web/Node', async () => {
  assert.equal(isTauriDesktop(), false);

  // 1. DPT parity
  const dptDemo = generateDptDemoChannels();
  const dptSync = analyzeDoublePulseTest(dptDemo.vgsCh, dptDemo.vdsCh, dptDemo.idsCh, { idsDeskewNs: 0 });
  const dptAccel = await analyzeDoublePulseTestAccelerated(dptDemo.vgsCh, dptDemo.vdsCh, dptDemo.idsCh, { idsDeskewNs: 0 });
  assert.equal(dptAccel.valid, dptSync.valid);
  assert.ok(Math.abs(dptAccel.eOnUj - dptSync.eOnUj) < 1e-6);
  assert.ok(Math.abs(dptAccel.eOffUj - dptSync.eOffUj) < 1e-6);

  // 2. Thermal Deconvolution parity
  const m = 100;
  const tDeconv = new Float64Array(m);
  const tempDeconv = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    const dt = i === 0 ? 0 : 1e-4 * Math.pow(5 / 1e-4, (i - 1) / (m - 2));
    tDeconv[i] = dt;
    tempDeconv[i] = 25 + 10 * (0.5 * (1 - Math.exp(-dt / 0.01)) + 1.5 * (1 - Math.exp(-dt / 0.5)));
  }
  const decSync = deconvolveThermalImpedance(tDeconv, tempDeconv, { mode: 'heating', powerW: 10, autoT0: false, targetOrder: 2 });
  const decAccel = await deconvolveThermalImpedanceAccelerated(tDeconv, tempDeconv, { mode: 'heating', powerW: 10, autoT0: false, targetOrder: 2 });
  assert.ok(Math.abs(decAccel.totalRthCauer - decSync.totalRthCauer) < 1e-6);

  // 3. Cauer ODE parity
  const tCauer = new Float64Array(200);
  const pCauer = new Float32Array(200);
  for (let i = 0; i < 200; i++) {
    tCauer[i] = i * 0.01;
    pCauer[i] = 10;
  }
  const cauerStages = [{ r: 2.0, c: 0.05, tauEst: 0.1, layerLabel: 'Die' }];
  const cSync = simulateCauerZohWithDiagnostics(tCauer, pCauer, cauerStages, 25);
  const cAccel = await simulateCauerZohAccelerated(tCauer, pCauer, cauerStages, 25);
  assert.ok(Math.abs(cAccel.tj[199] - cSync.tj[199]) < 1e-4);

  // 4. Temp-Power ROM Mode A parity
  const romDemo = generateModeADemoTempChannels();
  const romSync = extractTempPowerRomModeA(romDemo.steps, { maxPwlPoints: 60, energyTolerancePct: 0.5 });
  const romAccel = await extractTempPowerRomModeAAccelerated(romDemo.steps, { maxPwlPoints: 60, energyTolerancePct: 0.5 });
  assert.equal(romAccel.runCoverage.participatingRuns, romSync.runCoverage.participatingRuns);
  assert.ok(Math.abs(romAccel.maxIntegralRelErrPct - romSync.maxIntegralRelErrPct) < 1e-6);
});

test('Mocked Tauri Desktop WAVEIPC1 bridge dispatches binary frames to Rust engines and decodes results', async () => {
  const invokedCmds: string[] = [];
  const origWindow = (globalThis as Record<string, unknown>).window;

  const mockInvoke = async (cmd: string, rawFrame: Uint8Array): Promise<ArrayBuffer> => {
    invokedCmds.push(cmd);
    assert.ok(rawFrame instanceof Uint8Array, `${cmd} must transmit raw binary Uint8Array`);
    const frameBuf = toArrayBuffer(rawFrame);

    if (cmd === 'native_parallel_deskew') {
      const { meta, payload } = decodeWaveIpc1<{ targetLen: number; srcLen: number }>(frameBuf);
      const cur = { offset: 0 };
      readF64Section(payload, cur, meta.targetLen);
      readF64Section(payload, cur, meta.srcLen);
      const srcV = readF32Section(payload, cur, meta.srcLen);
      const resp = encodeWaveIpc1(
        { outLen: meta.targetLen, outOfCoverageCount: 0, nonFiniteCount: 0 },
        [srcV.subarray(0, meta.targetLen)]
      );
      return toArrayBuffer(resp);
    }

    if (cmd === 'native_batch_switching_windows') {
      const { meta } = decodeWaveIpc1<{ windows: Array<{ tStart: number; tEnd: number }> }>(frameBuf);
      const resp = encodeWaveIpc1({
        results: meta.windows.map((w) => ({
          energySignedJ: 2.5e-5,
          energyPositiveJ: 2.6e-5,
          energyNegativeJ: -0.1e-5,
          energyModelPlossJ: null,
          pPeakW: 800,
          tPowerCentroid: 0.5 * (w.tStart + w.tEnd),
          vdsStartV: 0,
          vdsEndV: 48,
          vdsPeakV: 55,
          dvDtVPerUs: 500,
          diDtAPerUs: 200,
          hasNan: false,
        })),
      });
      return toArrayBuffer(resp);
    }

    if (cmd === 'native_cauer_zoh_solve') {
      const { meta } = decodeWaveIpc1<{ sampleCount: number; tAmbC: number }>(frameBuf);
      const tj = new Float32Array(meta.sampleCount).fill(meta.tAmbC + 15);
      const resp = encodeWaveIpc1(
        {
          sampleCount: meta.sampleCount,
          maxSubsteps: 4,
          minActualStepSec: 1e-4,
          peakTempErrorC: 1e-4,
          solverStatus: 'CONVERGED',
          finalNodeT: [meta.tAmbC + 15],
        },
        [tj]
      );
      return toArrayBuffer(resp);
    }

    if (cmd === 'native_thermal_deconv_lasso') {
      const { meta } = decodeWaveIpc1<{ tauMaxSec: number }>(frameBuf);
      const resp = encodeWaveIpc1({
        tauMaxUsed: meta.tauMaxSec,
        selectedLambda: 1e-4,
        sparseSpectrum: [
          { tau: 0.01, r: 0.5 },
          { tau: 0.5, r: 1.5 },
        ],
        mergedPoles: [
          { r: 0.5, c: 0.02, tau: 0.01 },
          { r: 1.5, c: 1 / 3, tau: 0.5 },
        ],
      });
      return toArrayBuffer(resp);
    }

    if (cmd === 'native_foc_stall_sweep') {
      const { meta } = decodeWaveIpc1<{ anglesDeg: number[] }>(frameBuf);
      const resp = encodeWaveIpc1({
        points: meta.anglesDeg.map((angleDeg) => ({
          angleDeg,
          hottestSwitchIdx: 0,
          tjMaxHorizonC: angleDeg === 0 ? 185 : 140,
          tBoardHorizonC: 90,
          tSafeSec: angleDeg === 0 ? 12.5 : 40.0,
          i2tLimitA2s: 12000,
          pInvFinalW: 35,
        })),
      });
      return toArrayBuffer(resp);
    }

    if (cmd === 'native_compress_pwl_rdp') {
      const outT = new Float64Array([0, 0.5, 1.0]);
      const outP = new Float64Array([10, 20, 10]);
      const resp = encodeWaveIpc1(
        {
          outLen: 3,
          originalPointCount: 1000,
          energyOrigJ: 15,
          energyPwlJ: 15,
          energyErrorPct: 0,
          meanPowerW: 15,
          peakPowerW: 20,
        },
        [outT, outP]
      );
      return toArrayBuffer(resp);
    }

    throw new Error(`Unexpected mock IPC command: ${cmd}`);
  };

  (globalThis as Record<string, unknown>).window = {
    __TAURI_INTERNALS__: { invoke: mockInvoke },
  };

  try {
    assert.equal(isTauriDesktop(), true);

    // 1. Native Deskew IPC
    const deskewOut = await runNativeParallelDeskew({
      targetT: new Float64Array([0, 1e-6, 2e-6]),
      srcT: new Float64Array([0, 1e-6, 2e-6]),
      srcV: new Float32Array([1, 2, 3]),
      shiftSec: 5e-9,
      scale: 1,
      acMean: 0,
      inverted: false,
      strictBounds: true,
    });
    assert.equal(deskewOut.values.length, 3);

    // 2. Native Batch Switching Windows IPC
    const batchOut = await runNativeBatchSwitchingWindows({
      time: new Float64Array([0, 1e-6, 2e-6]),
      vds: new Float32Array([0, 24, 48]),
      ids: new Float32Array([20, 10, 0]),
      windows: [{ tStart: 0, tEnd: 2e-6, vBusV: 48, iLoadA: 20, isTurnOff: true }],
    });
    assert.equal(batchOut.length, 1);
    assert.equal(batchOut[0].vdsPeakV, 55);

    // 3. Native Cauer ZOH ODE IPC
    const tLong = new Float64Array(1200);
    const pLong = new Float32Array(1200);
    for (let i = 0; i < 1200; i++) {
      tLong[i] = i * 1e-3;
      pLong[i] = 10;
    }
    const cauerOut = await simulateCauerZohAccelerated(
      tLong,
      pLong,
      [{ r: 1.5, c: 0.05, tauEst: 0.075, layerLabel: 'Die' }],
      25
    );
    assert.equal(cauerOut.tj.length, 1200);
    assert.equal(cauerOut.tj[1199], 40);

    // 4. Native Thermal Deconvolution LASSO IPC
    const tD = new Float64Array(40);
    const yD = new Float64Array(40);
    for (let i = 0; i < 40; i++) {
      const dt = i === 0 ? 0 : 1e-4 * Math.pow(5 / 1e-4, (i - 1) / 38);
      tD[i] = dt;
      yD[i] = 25 + 10 * (0.5 * (1 - Math.exp(-dt / 0.01)) + 1.5 * (1 - Math.exp(-dt / 0.5)));
    }
    const deconvOut = await deconvolveThermalImpedanceAccelerated(tD, yD, {
      mode: 'heating',
      powerW: 10,
      autoT0: false,
      targetOrder: 2,
    });
    assert.ok(Math.abs(deconvOut.totalRthCauer - 2.0) < 0.05);

    // 5. Native FOC 360-deg Stall Sweep IPC + pre-screened angle speedup
    const focRes = await runFocStallSweepAccelerated({
      iPeakA: 35,
      tjLimitC: 150,
      tAmbC: 25,
      modulation: 'SVPWM',
      modDepthM: 0.6,
      pfAngleDeg: 0,
      fswHz: 20000,
      tDeadNs: 300,
      vBusV: 48,
      horizonSec: 20,
      mos: {
        rdsOn25Mohm: 6,
        rdsDataConfirmed: true,
        tempCoeffAlphaPerC: 0.0045,
        vsdV: 0.9,
        eonPlusEoffUj: 80,
        vRefV: 48,
        iRefA: 35,
        qrrNc: 30,
      },
      model: DEFAULT_FOC_MODEL,
    });
    const focRef = runFocStallSweep({
      iPeakA: 35,
      tjLimitC: 150,
      tAmbC: 25,
      modulation: 'SVPWM',
      modDepthM: 0.6,
      pfAngleDeg: 0,
      fswHz: 20000,
      tDeadNs: 300,
      vBusV: 48,
      horizonSec: 20,
      mos: {
        rdsOn25Mohm: 6,
        rdsDataConfirmed: true,
        tempCoeffAlphaPerC: 0.0045,
        vsdV: 0.9,
        eonPlusEoffUj: 80,
        vRefV: 48,
        iRefA: 35,
        qrrNc: 30,
      },
      model: DEFAULT_FOC_MODEL,
    });
    assert.equal(focRes.anglesDeg.length, 72);
    assert.equal(focRes.worstAngleDeg, focRef.worstAngleDeg);

    // 6. Native RDP PWL Compression IPC
    const pwlOut = await runNativeCompressPwlRdp({
      t: new Float64Array([0, 0.5, 1.0]),
      p: new Float64Array([10, 20, 10]),
      maxPoints: 50,
      energyTolPct: 0.5,
    });
    assert.equal(pwlOut.t.length, 3);
    assert.equal(pwlOut.energyErrorPct, 0);

    assert.deepEqual(invokedCmds, [
      'native_parallel_deskew',
      'native_batch_switching_windows',
      'native_cauer_zoh_solve',
      'native_thermal_deconv_lasso',
      'native_foc_stall_sweep',
      'native_compress_pwl_rdp',
    ]);
  } finally {
    if (origWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = origWindow;
    }
  }
});

test('normalizeTauriBinaryResponse & desktop file picker handle all Tauri v2 IPC payload shapes and global fallback', async () => {
  const sample = new TextEncoder().encode('time,Vds\n0,0\n1e-6,48\n');
  const padded = new Uint8Array(sample.byteLength + 4);
  padded.set(sample, 2);
  const subView = padded.subarray(2, 2 + sample.byteLength);

  assert.deepEqual(Array.from(normalizeTauriBinaryResponse(toArrayBuffer(sample))), Array.from(sample));
  assert.deepEqual(Array.from(normalizeTauriBinaryResponse(subView)), Array.from(sample));
  assert.deepEqual(
    Array.from(normalizeTauriBinaryResponse(new Int8Array(subView.buffer, subView.byteOffset, subView.byteLength))),
    Array.from(sample)
  );
  assert.deepEqual(Array.from(normalizeTauriBinaryResponse(Array.from(sample))), Array.from(sample));
  assert.throws(() => normalizeTauriBinaryResponse({ bad: true }), /非二进制/);

  const origWindow = (globalThis as Record<string, unknown>).window;
  const calls: Array<{ cmd: string; args: unknown }> = [];
  (globalThis as Record<string, unknown>).window = {
    __TAURI__: {
      core: {
        invoke: async (cmd: string, args?: unknown) => {
          calls.push({ cmd, args });
          if (cmd === 'pick_waveform_files') {
            return [{ path: 'C:\\测试目录\\demo.csv', fileName: 'demo.csv', ext: 'csv', sizeBytes: sample.byteLength }];
          }
          if (cmd === 'read_local_file_bytes') {
            return Array.from(sample); // verify number[] IPC serialization is decoded cleanly
          }
          throw new Error(`Unexpected command: ${cmd}`);
        },
      },
    },
  };

  try {
    assert.equal(isTauriDesktop(), true);
    const picked = await pickLocalWaveformFilesNative();
    assert.equal(picked.length, 1);
    assert.deepEqual(calls[0], { cmd: 'pick_waveform_files', args: {} });

    const browserFile = await readLocalFileAsBrowserFile(picked[0]);
    assert.equal(browserFile.name, 'demo.csv');
    assert.equal(await browserFile.text(), 'time,Vds\n0,0\n1e-6,48\n');
  } finally {
    if (origWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = origWindow;
    }
  }

  // Verify Tauri desktop config enables drag-and-drop in WebView2 and dialog capability
  const tauriConf = JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'src-tauri', 'tauri.conf.json'), 'utf8')
  );
  assert.equal(tauriConf.app.withGlobalTauri, true);
  assert.equal(tauriConf.app.windows[0].dragDropEnabled, false);

  const capConf = JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'src-tauri', 'capabilities', 'default.json'), 'utf8')
  );
  assert.ok(capConf.permissions.includes('dialog:default'));
});

function encodeWavebin2Packet(
  meta: {
    title: string;
    plotName: string;
    stepCount: number;
    totalRunCount: number;
    loadedRunCount: number;
    truncatedChannelCount: number;
    maxChannelsLimit: number;
    runs: Array<{ runIndex: number; pointCount: number }>;
    channels: Array<{ id: string; name: string; unit: string; runIndex: number; sampleCount: number }>;
  },
  runTimebases: Float64Array[],
  channelValues: Float32Array[]
): ArrayBuffer {
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta));
  const headerPadded = align8(12 + metaBytes.byteLength);
  let totalBytes = headerPadded;
  for (const t of runTimebases) totalBytes += align8(t.byteLength);
  for (const v of channelValues) totalBytes += align8(v.byteLength);

  const out = new ArrayBuffer(totalBytes);
  const u8 = new Uint8Array(out);
  const dv = new DataView(out);
  const magic = 'WAVEBIN2';
  for (let i = 0; i < 8; i++) u8[i] = magic.charCodeAt(i);
  dv.setUint32(8, metaBytes.byteLength, true);
  u8.set(metaBytes, 12);

  let offset = headerPadded;
  for (const t of runTimebases) {
    for (let i = 0; i < t.length; i++) dv.setFloat64(offset + i * 8, t[i], true);
    offset = align8(offset + t.byteLength);
  }
  for (const v of channelValues) {
    for (let i = 0; i < v.length; i++) dv.setFloat32(offset + i * 4, v[i], true);
    offset = align8(offset + v.byteLength);
  }
  return out;
}

test('WAVEBIN2 decoder shares f64 timebase per run, caps default visible traces, and normalizeTauriBinaryResponse is zero-copy', () => {
  // Zero-copy check for ArrayBuffer and full-buffer Uint8Array
  const origBuf = new ArrayBuffer(32);
  const fullView = new Uint8Array(origBuf);
  fullView[0] = 0x55;
  fullView[31] = 0xaa;
  assert.equal(normalizeTauriBinaryResponse(origBuf).buffer, origBuf);
  assert.equal(normalizeTauriBinaryResponse(fullView).buffer, origBuf);

  // Build 10 channels across 2 runs (5 channels per run) to test shared t & >8 visibility cap
  const tRun0 = new Float64Array([0, 1e-6, 2e-6, 3e-6]);
  const tRun1 = new Float64Array([0, 2e-6, 4e-6]);
  const channelsMeta = [];
  const channelValues: Float32Array[] = [];
  for (let r = 0; r < 2; r++) {
    const len = r === 0 ? tRun0.length : tRun1.length;
    for (let vIdx = 1; vIdx <= 5; vIdx++) {
      channelsMeta.push({
        id: `lt_r${r}_v${vIdx}`,
        name: `V(n${vIdx}) [Run ${r + 1}]`,
        unit: 'V',
        runIndex: r,
        sampleCount: len,
      });
      const vals = new Float32Array(len);
      for (let k = 0; k < len; k++) vals[k] = (r + 1) * 10 + vIdx + k;
      channelValues.push(vals);
    }
  }

  const pkt = encodeWavebin2Packet(
    {
      title: 'huge_power.asc',
      plotName: 'Transient Analysis',
      stepCount: 2,
      totalRunCount: 2,
      loadedRunCount: 2,
      truncatedChannelCount: 0,
      maxChannelsLimit: 256,
      runs: [
        { runIndex: 0, pointCount: tRun0.length },
        { runIndex: 1, pointCount: tRun1.length },
      ],
      channels: channelsMeta,
    },
    [tRun0, tRun1],
    channelValues
  );

  const parsed = decodeNativeWaveformPacket(pkt, ['#facc15', '#38bdf8', '#34d399', '#f472b6']);
  assert.equal(parsed.drawOrder.length, 10);
  // Channels within the same run MUST share the exact same Float64Array timebase reference
  assert.equal(parsed.channels['lt_r0_v1'].t, parsed.channels['lt_r0_v2'].t);
  assert.equal(parsed.channels['lt_r0_v1'].t, parsed.channels['lt_r0_v5'].t);
  assert.equal(parsed.channels['lt_r1_v1'].t, parsed.channels['lt_r1_v3'].t);
  assert.notEqual(parsed.channels['lt_r0_v1'].t, parsed.channels['lt_r1_v1'].t);
  assert.ok(Math.abs(parsed.channels['lt_r1_v3'].v[2] - 25) < 1e-4);

  // Default visibility cap: when >8 channels loaded, first 6 visible and remaining hidden
  const visibleCount = parsed.drawOrder.filter((id) => parsed.channels[id].visible).length;
  assert.equal(visibleCount, 6);
  assert.equal(parsed.channels[parsed.drawOrder[5]].visible, true);
  assert.equal(parsed.channels[parsed.drawOrder[6]].visible, false);
});

test('Desktop bridge handles inspect_ltspice_raw_native, selective parse, save-as WAVEIPC1 write, fullscreen, and startup files', async () => {
  const {
    inspectLtspiceRawNative,
    parseLtspiceRawFromDiskNative,
    saveFileDesktopAware,
    toggleAppFullscreen,
    getAppFullscreenState,
    takeStartupFilesNative,
  } = await import('./desktopBridge');

  const origWindow = (globalThis as Record<string, unknown>).window;
  let fullscreenState = false;
  let writtenFileMeta: { filePath: string; byteLen: number } | null = null;
  let writtenText = '';
  let lastParseArgs: Record<string, unknown> | null = null;

  (globalThis as Record<string, unknown>).window = {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args?: unknown) => {
        if (cmd === 'inspect_ltspice_raw_native') {
          return {
            title: 'sim.asc',
            plotName: 'Transient Analysis',
            isDouble: false,
            totalPoints: 200000,
            fileSizeBytes: 80 * 1024 * 1024,
            runs: [{ runIndex: 0, pointCount: 200000 }],
            variables: [
              { varIndex: 1, name: 'V(ds)', unit: 'V', varType: 'voltage' },
              { varIndex: 2, name: 'I(D1)', unit: 'A', varType: 'device_current' },
            ],
          };
        }
        if (cmd === 'parse_ltspice_raw_native') {
          lastParseArgs = args as Record<string, unknown>;
          return encodeWavebin2Packet(
            {
              title: 'sim.asc',
              plotName: 'Transient Analysis',
              stepCount: 1,
              totalRunCount: 1,
              loadedRunCount: 1,
              truncatedChannelCount: 0,
              maxChannelsLimit: 24,
              runs: [{ runIndex: 0, pointCount: 2 }],
              channels: [{ id: 'lt_r0_v1', name: 'V(ds)', unit: 'V', runIndex: 0, sampleCount: 2 }],
            },
            [new Float64Array([0, 1e-6])],
            [new Float32Array([0, 48])]
          );
        }
        if (cmd === 'pick_save_file_path') {
          return 'C:\\Exports\\result.csv';
        }
        if (cmd === 'write_local_file_raw') {
          const frameBuf = toArrayBuffer(args as Uint8Array);
          const decoded = decodeWaveIpc1<{ filePath: string; byteLen: number }>(frameBuf);
          writtenFileMeta = decoded.meta;
          writtenText = new TextDecoder().decode(decoded.payload.subarray(0, decoded.meta.byteLen));
          return decoded.meta.byteLen;
        }
        if (cmd === 'toggle_window_fullscreen') {
          fullscreenState = !fullscreenState;
          return fullscreenState;
        }
        if (cmd === 'is_window_fullscreen') {
          return fullscreenState;
        }
        if (cmd === 'take_startup_files') {
          return [{ path: 'C:\\Work\\boot.raw', fileName: 'boot.raw', ext: 'raw', sizeBytes: 1024 }];
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
    },
  };

  try {
    const inspected = await inspectLtspiceRawNative('C:\\Work\\big.raw');
    assert.equal(inspected.variables.length, 2);
    assert.equal(inspected.totalPoints, 200000);

    const parsed = await parseLtspiceRawFromDiskNative('C:\\Work\\big.raw', ['#facc15'], {
      selectedVars: [1],
      selectedRuns: [0],
    });
    assert.deepEqual(lastParseArgs, {
      filePath: 'C:\\Work\\big.raw',
      maxChannels: null,
      selectedVars: [1],
      selectedRuns: [0],
    });
    assert.deepEqual(parsed.drawOrder, ['lt_r0_v1']);

    const saveRes = await saveFileDesktopAware('time,Vds\n0,48\n', 'result.csv', {
      mimeType: 'text/csv',
      filterName: 'CSV 表格',
      extensions: ['csv'],
    });
    assert.equal(saveRes.saved, true);
    assert.equal(saveRes.path, 'C:\\Exports\\result.csv');
    assert.deepEqual(writtenFileMeta, { filePath: 'C:\\Exports\\result.csv', byteLen: 14 });
    assert.equal(writtenText, 'time,Vds\n0,48\n');

    assert.equal(await getAppFullscreenState(), false);
    assert.equal(await toggleAppFullscreen(), true);
    assert.equal(await getAppFullscreenState(), true);

    const startupFiles = await takeStartupFilesNative();
    assert.equal(startupFiles.length, 1);
    assert.equal(startupFiles[0].fileName, 'boot.raw');
  } finally {
    if (origWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = origWindow;
    }
  }
});

test('Desktop frontend patch IPC helpers and anti-AV Windows build config are properly wired', async () => {
  const {
    getDesktopPatchStatusNative,
    installFrontendPatchNative,
    removeFrontendPatchNative,
  } = await import('./desktopBridge');

  const origWindow = (globalThis as Record<string, unknown>).window;
  let activeSource: 'builtin' | 'patch-html' = 'builtin';

  (globalThis as Record<string, unknown>).window = {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string) => {
        if (cmd === 'get_desktop_patch_status') {
          return {
            coreApiVersion: 1,
            activeSource,
            patchVersion: activeSource === 'patch-html' ? '1.0.0+patch.test' : null,
            patchPath: activeSource === 'patch-html' ? 'C:\\App\\wave-patch.html' : null,
            fallbackReason: null,
            safeMode: false,
            exeDir: 'C:\\App',
          };
        }
        if (cmd === 'install_frontend_patch_dialog') {
          activeSource = 'patch-html';
          return {
            coreApiVersion: 1,
            activeSource,
            patchVersion: '1.0.0+patch.test',
            patchPath: 'C:\\App\\wave-patch.html',
            fallbackReason: null,
            safeMode: false,
            exeDir: 'C:\\App',
          };
        }
        if (cmd === 'remove_frontend_patch') {
          activeSource = 'builtin';
          return {
            coreApiVersion: 1,
            activeSource,
            patchVersion: null,
            patchPath: null,
            fallbackReason: null,
            safeMode: false,
            exeDir: 'C:\\App',
          };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
    },
  };

  try {
    const s0 = await getDesktopPatchStatusNative();
    assert.equal(s0?.activeSource, 'builtin');
    assert.equal(s0?.coreApiVersion, 1);

    const s1 = await installFrontendPatchNative();
    assert.equal(s1?.activeSource, 'patch-html');
    assert.equal(s1?.patchVersion, '1.0.0+patch.test');

    const s2 = await removeFrontendPatchNative();
    assert.equal(s2?.activeSource, 'builtin');
  } finally {
    if (origWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = origWindow;
    }
  }

  // Verify free AV false-positive reduction configs & wavepatch capabilities
  const cargoToml = fs.readFileSync(
    path.resolve(import.meta.dirname, '..', '..', 'src-tauri', 'Cargo.toml'),
    'utf8'
  );
  assert.ok(cargoToml.includes('strip = false'), 'Release profile should disable strip to reduce AV false positives');
  assert.ok(!cargoToml.includes('panic = "abort"'), 'Release profile should avoid panic=abort to keep standard unwind tables');

  const manifestXml = fs.readFileSync(
    path.resolve(import.meta.dirname, '..', '..', 'src-tauri', 'app.manifest'),
    'utf8'
  );
  assert.ok(manifestXml.includes('asInvoker'));
  assert.ok(manifestXml.includes('PerMonitorV2'));

  const capConf = JSON.parse(
    fs.readFileSync(
      path.resolve(import.meta.dirname, '..', '..', 'src-tauri', 'capabilities', 'default.json'),
      'utf8'
    )
  );
  assert.equal(capConf.local, true);
  assert.ok(capConf.remote.urls.includes('http://wavepatch.localhost/*'));
  assert.ok(capConf.remote.urls.includes('wavepatch://*'));
});



