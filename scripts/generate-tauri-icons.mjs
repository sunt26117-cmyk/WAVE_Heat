#!/usr/bin/env node
/**
 * Generates crisp oscilloscope-themed RGBA PNG icons (32x32, 128x128, 256x256)
 * and a multi-resolution Windows ICO (32x32 + 48x48 + 256x256 PNG-embedded) in src-tauri/icons/
 * using only Node built-ins (fs, path, zlib) with zero external image dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = path.resolve(import.meta.dirname, '..');
const ICONS_DIR = path.join(ROOT, 'src-tauri', 'icons');
fs.mkdirSync(ICONS_DIR, { recursive: true });

// Precompute CRC32 table for valid PNG chunks
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePngRgba(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // None filter
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function blendPixel(rgba, idx, r, g, b, alpha) {
  const a = clamp01(alpha);
  if (a <= 0) return;
  const inv = 1 - a;
  rgba[idx] = Math.round(rgba[idx] * inv + r * a);
  rgba[idx + 1] = Math.round(rgba[idx + 1] * inv + g * a);
  rgba[idx + 2] = Math.round(rgba[idx + 2] * inv + b * a);
  rgba[idx + 3] = Math.min(255, Math.round(rgba[idx + 3] + (255 - rgba[idx + 3]) * a));
}

function signedRoundedBox(px, py, bx, by, radius) {
  const qx = Math.abs(px) - bx + radius;
  const qy = Math.abs(py) - by + radius;
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inside = Math.min(Math.max(qx, qy), 0);
  return outside + inside - radius;
}

function distToSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const lenSq = vx * vx + vy * vy || 1e-12;
  const t = clamp01((wx * vx + wy * vy) / lenSq);
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function renderScopeIconRgba(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const aa = 1.4 / size;

  // Cyan primary waveform polyline (damped switching oscillation)
  const waveCyan = [];
  const N = 64;
  for (let i = 0; i <= N; i++) {
    const u = i / N; // 0..1
    const x = -0.74 + u * 1.48;
    const env = Math.exp(-Math.pow((u - 0.45) * 3.1, 2));
    const y = -0.02 - 0.44 * env * Math.sin((u - 0.15) * Math.PI * 4.4);
    waveCyan.push([x, y]);
  }

  // Amber secondary PWM gate step polyline
  const waveGold = [
    [-0.74, 0.36],
    [-0.34, 0.36],
    [-0.28, -0.26],
    [0.24, -0.26],
    [0.30, 0.36],
    [0.74, 0.36],
  ];

  for (let py = 0; py < size; py++) {
    const ny = ((py + 0.5) / size) * 2 - 1;
    for (let px = 0; px < size; px++) {
      const nx = ((px + 0.5) / size) * 2 - 1;
      const idx = (py * size + px) * 4;

      // Outer rounded chassis badge
      const dOuter = signedRoundedBox(nx, ny, 0.90, 0.90, 0.24);
      const maskOuter = clamp01(0.5 - dOuter / aa);
      if (maskOuter <= 0) continue;

      // Deep oscilloscope slate gradient background
      const grad = clamp01((ny + 1) * 0.5);
      const bgR = 11 + grad * 8;
      const bgG = 18 + grad * 12;
      const bgB = 32 + grad * 18;
      rgba[idx] = Math.round(bgR);
      rgba[idx + 1] = Math.round(bgG);
      rgba[idx + 2] = Math.round(bgB);
      rgba[idx + 3] = Math.round(maskOuter * 255);

      // Subtle top rim highlight & crisp cyan-slate border
      const borderAlpha = clamp01(1 - Math.abs(dOuter + 0.03) / (0.032 + aa));
      blendPixel(rgba, idx, 56, 189, 248, borderAlpha * 0.55 * maskOuter);

      // Inner scope screen well
      const dScreen = signedRoundedBox(nx, ny, 0.76, 0.74, 0.14);
      const maskScreen = clamp01(0.5 - dScreen / aa);
      if (maskScreen > 0) {
        blendPixel(rgba, idx, 7, 12, 22, 0.78 * maskScreen);

        // Graticule grid lines (4x4 divisions)
        const gx = Math.abs(((nx + 0.76) / 0.38) % 1 - 0.5);
        const gy = Math.abs(((ny + 0.74) / 0.37) % 1 - 0.5);
        const onCenterX = Math.abs(nx) < 0.014;
        const onCenterY = Math.abs(ny) < 0.014;
        const onGrid = gx > 0.47 || gy > 0.47;
        if (onCenterX || onCenterY) {
          blendPixel(rgba, idx, 51, 85, 118, 0.48 * maskScreen);
        } else if (onGrid) {
          blendPixel(rgba, idx, 38, 62, 88, 0.28 * maskScreen);
        }

        // Amber PWM trace
        let minGold = 99;
        for (let i = 0; i < waveGold.length - 1; i++) {
          const d = distToSegment(nx, ny, waveGold[i][0], waveGold[i][1], waveGold[i + 1][0], waveGold[i + 1][1]);
          if (d < minGold) minGold = d;
        }
        const goldGlow = clamp01(1 - minGold / 0.13) * 0.28;
        const goldCore = clamp01(1 - (minGold - 0.022) / (aa * 1.4));
        if (goldGlow > 0) blendPixel(rgba, idx, 250, 204, 21, goldGlow * maskScreen);
        if (goldCore > 0) blendPixel(rgba, idx, 253, 224, 71, goldCore * 0.92 * maskScreen);

        // Cyan primary waveform trace with soft phosphor bloom
        let minCyan = 99;
        for (let i = 0; i < waveCyan.length - 1; i++) {
          const d = distToSegment(nx, ny, waveCyan[i][0], waveCyan[i][1], waveCyan[i + 1][0], waveCyan[i + 1][1]);
          if (d < minCyan) minCyan = d;
        }
        const cyanGlow = clamp01(1 - minCyan / 0.18) * 0.45;
        const cyanCore = clamp01(1 - (minCyan - 0.032) / (aa * 1.5));
        if (cyanGlow > 0) blendPixel(rgba, idx, 6, 182, 212, cyanGlow * maskScreen);
        if (cyanCore > 0) blendPixel(rgba, idx, 103, 232, 249, cyanCore * maskScreen);
      }
    }
  }
  return rgba;
}

function encodeIcoFromPngs(entries) {
  // Windows ICO container with embedded PNG frames (supported since Windows Vista+)
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: 1 = ICO
  header.writeUInt16LE(entries.length, 4);

  const dirEntries = [];
  let offset = 6 + entries.length * 16;
  for (const { size, png } of entries) {
    const dir = Buffer.alloc(16);
    dir[0] = size >= 256 ? 0 : size;
    dir[1] = size >= 256 ? 0 : size;
    dir[2] = 0; // color palette
    dir[3] = 0; // reserved
    dir.writeUInt16LE(1, 4); // planes
    dir.writeUInt16LE(32, 6); // bpp
    dir.writeUInt32LE(png.length, 8);
    dir.writeUInt32LE(offset, 12);
    dirEntries.push(dir);
    offset += png.length;
  }

  return Buffer.concat([header, ...dirEntries, ...entries.map((e) => e.png)]);
}

const png32 = encodePngRgba(32, 32, renderScopeIconRgba(32));
const png48 = encodePngRgba(48, 48, renderScopeIconRgba(48));
const png128 = encodePngRgba(128, 128, renderScopeIconRgba(128));
const png256 = encodePngRgba(256, 256, renderScopeIconRgba(256));
const icoBuf = encodeIcoFromPngs([
  { size: 32, png: png32 },
  { size: 48, png: png48 },
  { size: 128, png: png128 },
  { size: 256, png: png256 },
]);

fs.writeFileSync(path.join(ICONS_DIR, '32x32.png'), png32);
fs.writeFileSync(path.join(ICONS_DIR, '128x128.png'), png128);
fs.writeFileSync(path.join(ICONS_DIR, '128x128@2x.png'), png256);
fs.writeFileSync(path.join(ICONS_DIR, 'icon.png'), png256);
fs.writeFileSync(path.join(ICONS_DIR, 'icon.ico'), icoBuf);

console.log(`Generated Tauri icons in ${ICONS_DIR}: 32x32.png, 128x128.png, 128x128@2x.png, icon.png, icon.ico`);
