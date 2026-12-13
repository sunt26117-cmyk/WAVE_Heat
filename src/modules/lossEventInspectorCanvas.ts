/**
 * Canvas renderer & hit-tester for Single-Leg / Loss MOSFET Switching Event Window Inspector.
 *
 * - Groups switching events into same-pulse pairs (Pulse #N: Turn-On + Turn-Off).
 * - Paired pulse mode renders a DPT-style side-by-side dual-window view (Left: Turn-On, Right: Turn-Off),
 *   each with Top tier (Vgs / Vds / Ids + integration bounds) and Bottom tier (aligned instantaneous power
 *   P(t) = Vds * Ids with E+ / E- shaded areas), switching both ON and OFF edges of the same pulse together.
 * - Overview mode renders the full analysis range with Vgs / Vds / Ids + aligned P(t) power trace and
 *   clickable event bands that jump straight into the corresponding pulse pair.
 */

import { formatEng } from '../engine/canvasRenderer';
import {
  buildMinMaxDisplayEnvelope,
  type MosWaveformLossResult,
} from './mosWaveformLoss';
import {
  findIndexAtOrAfterTime,
  findIndexAtOrBeforeTime,
  type SwitchingEventQuality,
  type SwitchingEventResult,
} from './switchingEventCore';
import { buildDptBoundaryPowerPoints } from './focThermal/singleLegAutoSync';

export type LossEventFilterMode = 'all' | 'turn_on' | 'turn_off' | 'abnormal';

export interface LossInspectorCanvasTheme {
  isLight: boolean;
  bg: string;
  grid: string;
  frame: string;
  axisText: string;
  titleText: string;
  mutedText: string;
  yellow: string;
  cyan: string;
  green: string;
}

export interface EventBandHitRect {
  eventId: number;
  x0: number;
  x1: number;
}

export interface LossPulsePair {
  pulseIndex: number; // 0-based index
  cycleIndex: number;
  onEvent: SwitchingEventResult | null;
  offEvent: SwitchingEventResult | null;
  primaryEventId: number;
  tStart: number;
  tEnd: number;
  eTotalJ: number;
  hasAbnormal: boolean;
}

export function isAbnormalEventQuality(q: SwitchingEventQuality): boolean {
  return q !== 'ok' && q !== 'soft_zvs';
}

/**
 * Pairs chronological Turn-On and Turn-Off switching events belonging to the same PWM pulse
 * (Turn-On rising edge -> subsequent Turn-Off falling edge). Preserves unmatched boundary edges.
 */
export function buildLossPulsePairs(events: SwitchingEventResult[]): LossPulsePair[] {
  if (!events || events.length === 0) return [];
  const sorted = [...events].sort((a, b) => a.tGateCross - b.tGateCross);
  const pairs: LossPulsePair[] = [];
  let i = 0;
  while (i < sorted.length) {
    const cur = sorted[i];
    if (cur.type === 'turn_on') {
      const next = i + 1 < sorted.length ? sorted[i + 1] : null;
      if (next && next.type === 'turn_off') {
        pairs.push({
          pulseIndex: pairs.length,
          cycleIndex: cur.cycleIndex,
          onEvent: cur,
          offEvent: next,
          primaryEventId: cur.id,
          tStart: cur.tStart,
          tEnd: next.tEnd,
          eTotalJ: cur.energySignedJ + next.energySignedJ,
          hasAbnormal: isAbnormalEventQuality(cur.quality) || isAbnormalEventQuality(next.quality),
        });
        i += 2;
      } else {
        pairs.push({
          pulseIndex: pairs.length,
          cycleIndex: cur.cycleIndex,
          onEvent: cur,
          offEvent: null,
          primaryEventId: cur.id,
          tStart: cur.tStart,
          tEnd: cur.tEnd,
          eTotalJ: cur.energySignedJ,
          hasAbnormal: isAbnormalEventQuality(cur.quality),
        });
        i += 1;
      }
    } else {
      pairs.push({
        pulseIndex: pairs.length,
        cycleIndex: cur.cycleIndex,
        onEvent: null,
        offEvent: cur,
        primaryEventId: cur.id,
        tStart: cur.tStart,
        tEnd: cur.tEnd,
        eTotalJ: cur.energySignedJ,
        hasAbnormal: isAbnormalEventQuality(cur.quality),
      });
      i += 1;
    }
  }
  return pairs;
}

export function filterLossPulsePairs(
  pairs: LossPulsePair[],
  mode: LossEventFilterMode
): LossPulsePair[] {
  if (mode === 'turn_on') return pairs.filter((p) => p.onEvent !== null);
  if (mode === 'turn_off') return pairs.filter((p) => p.offEvent !== null);
  if (mode === 'abnormal') return pairs.filter((p) => p.hasAbnormal);
  return pairs;
}

export function findPulsePairForEventId(
  pairs: LossPulsePair[],
  eventId: number | null
): LossPulsePair | null {
  if (eventId === null) return null;
  return (
    pairs.find(
      (p) =>
        (p.onEvent && p.onEvent.id === eventId) ||
        (p.offEvent && p.offEvent.id === eventId)
    ) ?? null
  );
}

export function filterLossEvents(
  events: SwitchingEventResult[],
  mode: LossEventFilterMode
): SwitchingEventResult[] {
  if (mode === 'turn_on') return events.filter((e) => e.type === 'turn_on');
  if (mode === 'turn_off') return events.filter((e) => e.type === 'turn_off');
  if (mode === 'abnormal') return events.filter((e) => isAbnormalEventQuality(e.quality));
  return events;
}

export function formatQualityBadgeZh(q: SwitchingEventQuality): { label: string; toneClass: string } {
  switch (q) {
    case 'ok':
      return { label: 'OK', toneClass: 'text-emerald-300' };
    case 'soft_zvs':
      return { label: '软开关 ZVS', toneClass: 'text-cyan-300' };
    case 'narrow_pulse':
      return { label: '窄脉冲', toneClass: 'text-amber-300' };
    case 'uncertain':
      return { label: '判窗待确认', toneClass: 'text-amber-300' };
    case 'coarse_edge':
      return { label: '边沿偏粗', toneClass: 'text-amber-300' };
    case 'gap':
      return { label: '采样缺口', toneClass: 'text-rose-300' };
    case 'truncated':
      return { label: '边界截断', toneClass: 'text-amber-300' };
    case 'negative_net':
      return { label: '负净能量', toneClass: 'text-rose-300' };
    case 'nan':
      return { label: '含NaN', toneClass: 'text-rose-400' };
  }
}

export function formatEnergyEng(energyJ: number): string {
  if (!Number.isFinite(energyJ)) return '--';
  const abs = Math.abs(energyJ);
  if (abs >= 1e-3) return `${(energyJ * 1e3).toFixed(3)} mJ`;
  if (abs >= 1e-6) return `${(energyJ * 1e6).toFixed(2)} µJ`;
  return `${(energyJ * 1e9).toFixed(1)} nJ`;
}

function fmtPowerAxis(valW: number): string {
  const a = Math.abs(valW);
  if (a >= 1e6) return `${(valW / 1e6).toFixed(1)}MW`;
  if (a >= 1000) return `${(valW / 1000).toFixed(1)}kW`;
  if (a >= 10) return `${valW.toFixed(0)}W`;
  return `${valW.toFixed(1)}W`;
}

function drawPairedEdgeSubPanel(
  ctx: CanvasRenderingContext2D,
  res: MosWaveformLossResult,
  ev: SwitchingEventResult | null,
  ox: number,
  panelW: number,
  h: number,
  panelLabel: string,
  accentColor: string,
  th: LossInspectorCanvasTheme,
  emptyPanelText?: string
): void {
  const pad = { l: 46, r: 14, t: 22, b: 22 };
  const pw = Math.max(24, panelW - pad.l - pad.r);
  const totalH = Math.max(60, h - pad.t - pad.b);
  const tierGap = 8;
  const topH = Math.max(36, Math.round((totalH - tierGap) * 0.58));
  const botTop = pad.t + topH + tierGap;
  const botH = Math.max(28, totalH - topH - tierGap);

  if (!ev) {
    ctx.strokeStyle = th.frame;
    ctx.strokeRect(ox + pad.l, pad.t, pw, totalH);
    ctx.fillStyle = th.titleText;
    ctx.font = '10px "JetBrains Mono", monospace';
    ctx.textAlign = 'left';
    ctx.fillText(panelLabel, ox + pad.l + 4, pad.t - 7);
    ctx.fillStyle = th.mutedText;
    ctx.font = '11px "IBM Plex Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(emptyPanelText || '本脉冲边界无对应开关边沿', ox + pad.l + pw * 0.5, pad.t + totalH * 0.5);
    return;
  }

  // Center strictly on the geometric midpoint of [ev.tStart, ev.tEnd] (matching DPT)
  const winDur = Math.max(20e-9, ev.tEnd - ev.tStart);
  const tCenter = 0.5 * (ev.tStart + ev.tEnd);
  const halfView = Math.max(1.65 * winDur, 70e-9);
  const tView0 = Math.max(res.time[0], tCenter - halfView);
  const tView1 = Math.min(res.time[res.time.length - 1], tCenter + halfView);
  const tSpan = Math.max(1e-12, tView1 - tView0);

  const i0 = Math.max(0, findIndexAtOrAfterTime(res.time, tView0, 0, res.time.length - 1) - 1);
  const i1 = Math.min(res.time.length - 1, findIndexAtOrBeforeTime(res.time, tView1, 0, res.time.length - 1) + 1);

  let vgsMin = Infinity, vgsMax = -Infinity;
  let vdsMin = Infinity, vdsMax = -Infinity;
  let idsMin = Infinity, idsMax = -Infinity;
  let pwrMin = 0, pwrMax = 0;
  for (let i = i0; i <= i1; i++) {
    const vg = res.vgs[i];
    const vd = res.vds[i];
    const id = res.ids[i];
    if (Number.isFinite(vg)) {
      if (vg < vgsMin) vgsMin = vg;
      if (vg > vgsMax) vgsMax = vg;
    }
    if (Number.isFinite(vd)) {
      if (vd < vdsMin) vdsMin = vd;
      if (vd > vdsMax) vdsMax = vd;
    }
    if (Number.isFinite(id)) {
      if (id < idsMin) idsMin = id;
      if (id > idsMax) idsMax = id;
    }
    if (Number.isFinite(vd) && Number.isFinite(id)) {
      const pVal = vd * id;
      if (pVal < pwrMin) pwrMin = pVal;
      if (pVal > pwrMax) pwrMax = pVal;
    }
  }
  if (!Number.isFinite(vgsMin)) { vgsMin = 0; vgsMax = 12; }
  if (!Number.isFinite(vdsMin)) { vdsMin = 0; vdsMax = 50; }
  if (!Number.isFinite(idsMin)) { idsMin = 0; idsMax = 10; }
  vgsMin = Math.min(-2, vgsMin);
  vgsMax = Math.max(12, vgsMax * 1.12);
  vdsMin = Math.min(0, vdsMin);
  vdsMax = Math.max(10, vdsMax * 1.08);
  idsMin = Math.min(0, idsMin * 1.08);
  idsMax = Math.max(5, idsMax * 1.12);

  const pAbsMax = Math.max(5, Math.abs(pwrMax), Math.abs(pwrMin));
  const pPlotMax = Math.max(pAbsMax * 0.2, pwrMax * 1.25);
  const pPlotMin = Math.min(-pAbsMax * 0.1, pwrMin * 1.18);

  const xOf = (t: number) => ox + pad.l + ((t - tView0) / tSpan) * pw;
  const yTop = (val: number, mn: number, mx: number) =>
    pad.t + topH - ((val - mn) / Math.max(1e-6, mx - mn)) * topH;
  const yBot = (valW: number) =>
    botTop + botH - ((valW - pPlotMin) / Math.max(1e-6, pPlotMax - pPlotMin)) * botH;

  // Grid + frames
  ctx.strokeStyle = th.grid;
  ctx.lineWidth = 1;
  for (let g = 1; g < 4; g++) {
    const y = pad.t + (topH * g) / 4;
    ctx.beginPath();
    ctx.moveTo(ox + pad.l, y);
    ctx.lineTo(ox + pad.l + pw, y);
    ctx.stroke();
  }
  ctx.strokeStyle = th.frame;
  ctx.strokeRect(ox + pad.l, pad.t, pw, topH);
  ctx.strokeRect(ox + pad.l, botTop, pw, botH);

  const wx0 = xOf(ev.tStart);
  const wx1 = xOf(ev.tEnd);
  const centerX = ox + pad.l + pw * 0.5;
  const isOn = ev.type === 'turn_on';

  // --- TOP TIER: Vgs / Vds / Ids + integration window band ---
  ctx.save();
  ctx.beginPath();
  ctx.rect(ox + pad.l, pad.t, pw, topH);
  ctx.clip();

  ctx.fillStyle = isOn
    ? th.isLight ? 'rgba(16, 185, 129, 0.13)' : 'rgba(16, 185, 129, 0.15)'
    : th.isLight ? 'rgba(225, 29, 72, 0.12)' : 'rgba(244, 63, 94, 0.15)';
  ctx.fillRect(wx0, pad.t, Math.max(2, wx1 - wx0), topH);

  ctx.save();
  ctx.strokeStyle = th.isLight ? 'rgba(100,116,139,0.28)' : 'rgba(148,163,184,0.25)';
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  ctx.moveTo(centerX, pad.t);
  ctx.lineTo(centerX, pad.t + topH);
  ctx.stroke();
  ctx.restore();

  ctx.strokeStyle = accentColor;
  ctx.lineWidth = 1.1;
  ctx.beginPath();
  ctx.moveTo(wx0, pad.t);
  ctx.lineTo(wx0, pad.t + topH);
  ctx.moveTo(wx1, pad.t);
  ctx.lineTo(wx1, pad.t + topH);
  ctx.stroke();

  const drawTopTrace = (arr: Float32Array, mn: number, mx: number, color: string, lw: number) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.beginPath();
    let started = false;
    for (let i = i0; i <= i1; i++) {
      const val = arr[i];
      if (!Number.isFinite(val)) {
        started = false;
        continue;
      }
      const px = xOf(res.time[i]);
      const py = yTop(val, mn, mx);
      if (!started) {
        ctx.moveTo(px, py);
        started = true;
      } else {
        ctx.lineTo(px, py);
      }
    }
    ctx.stroke();
  };
  drawTopTrace(res.vgs, vgsMin, vgsMax, th.yellow, 1.35);
  drawTopTrace(res.vds, vdsMin, vdsMax, th.cyan, 1.65);
  drawTopTrace(res.ids, idsMin, idsMax, th.green, 1.65);
  ctx.restore();

  // --- BOTTOM TIER: Aligned Instantaneous Power P(t) = Vds * Ids with E+ / E- Shaded Area ---
  ctx.save();
  ctx.beginPath();
  ctx.rect(ox + pad.l, botTop, pw, botH);
  ctx.clip();

  const yZero = yBot(0);
  // Subtle integration window highlight in power tier
  ctx.fillStyle = th.isLight ? 'rgba(148,163,184,0.10)' : 'rgba(148,163,184,0.08)';
  ctx.fillRect(wx0, botTop, Math.max(2, wx1 - wx0), botH);

  // Zero baseline
  ctx.strokeStyle = th.isLight ? 'rgba(100,116,139,0.55)' : 'rgba(148,163,184,0.45)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(ox + pad.l, yZero);
  ctx.lineTo(ox + pad.l + pw, yZero);
  ctx.stroke();

  // Positive (green) & negative (rose) energy fill strictly inside [ev.tStart, ev.tEnd]
  // with exact linearly interpolated boundary knots at tStart, tEnd, and zero crossings
  // so bottom-left / bottom-right corners stay flush with wx0, wx1, and yZero even on steep edges.
  const winPts = buildDptBoundaryPowerPoints(res.time, res.vds, res.ids, ev.tStart, ev.tEnd, 600);
  if (winPts.length >= 2) {
    const fillSignedArea = (positive: boolean, fillStyle: string) => {
      ctx.fillStyle = fillStyle;
      ctx.beginPath();
      const firstPx = xOf(winPts[0].t);
      const firstPv = positive ? Math.max(0, winPts[0].p) : Math.min(0, winPts[0].p);
      ctx.moveTo(firstPx, yZero);
      ctx.lineTo(firstPx, yBot(firstPv));
      for (let i = 1; i < winPts.length; i++) {
        const px = xOf(winPts[i].t);
        const pv = positive ? Math.max(0, winPts[i].p) : Math.min(0, winPts[i].p);
        ctx.lineTo(px, yBot(pv));
      }
      const lastPx = xOf(winPts[winPts.length - 1].t);
      ctx.lineTo(lastPx, yZero);
      ctx.closePath();
      ctx.fill();
    };
    fillSignedArea(true, th.isLight ? 'rgba(5, 150, 105, 0.28)' : 'rgba(16, 185, 129, 0.34)');
    fillSignedArea(false, th.isLight ? 'rgba(225, 29, 72, 0.28)' : 'rgba(244, 63, 94, 0.32)');
  }

  // Crisp P(t) stroke
  ctx.strokeStyle = th.isLight ? '#d97706' : '#fbbf24';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  let pStarted = false;
  for (let i = i0; i <= i1; i++) {
    const pVal = res.vds[i] * res.ids[i];
    if (!Number.isFinite(pVal)) {
      pStarted = false;
      continue;
    }
    const px = xOf(res.time[i]);
    const py = yBot(pVal);
    if (!pStarted) {
      ctx.moveTo(px, py);
      pStarted = true;
    } else {
      ctx.lineTo(px, py);
    }
  }
  ctx.stroke();

  // Window boundary lines in power tier
  ctx.strokeStyle = accentColor;
  ctx.lineWidth = 1.1;
  ctx.beginPath();
  ctx.moveTo(wx0, botTop);
  ctx.lineTo(wx0, botTop + botH);
  ctx.moveTo(wx1, botTop);
  ctx.lineTo(wx1, botTop + botH);
  ctx.stroke();
  ctx.restore();

  // Left Y-axis ticks (top tier & bottom power tier)
  ctx.fillStyle = th.axisText;
  ctx.font = '9px "JetBrains Mono", monospace';
  ctx.textAlign = 'right';
  ctx.fillText(`${vdsMax.toFixed(0)}V`, ox + pad.l - 4, pad.t + 9);
  ctx.fillText(`${idsMax.toFixed(0)}A`, ox + pad.l - 4, pad.t + Math.round(topH * 0.55));
  ctx.fillText(idsMin < -0.5 ? `${idsMin.toFixed(0)}A` : '0', ox + pad.l - 4, pad.t + topH);

  ctx.fillText(fmtPowerAxis(pPlotMax), ox + pad.l - 4, botTop + 9);
  ctx.fillText('0W', ox + pad.l - 4, Math.max(botTop + 18, Math.min(botTop + botH - 2, yZero + 3)));

  // Bottom X-axis labels
  ctx.textAlign = 'left';
  ctx.fillText(formatEng(tView0, 's', 3), ox + pad.l, botTop + botH + 14);
  ctx.textAlign = 'center';
  const durNs = ((ev.tEnd - ev.tStart) * 1e9).toFixed(1);
  ctx.fillText(`Δt=${durNs}ns · ${ev.sampleCount}pts`, ox + pad.l + pw * 0.5, botTop + botH + 14);
  ctx.textAlign = 'right';
  ctx.fillText(formatEng(tView1, 's', 3), ox + pad.l + pw, botTop + botH + 14);

  // Header status line
  const qInfo = formatQualityBadgeZh(ev.quality);
  ctx.textAlign = 'left';
  ctx.fillStyle = th.titleText;
  ctx.font = '10px "JetBrains Mono", monospace';
  ctx.fillText(
    `${panelLabel}${ev.isZvsSoft ? ' (ZVS)' : ''} · E=${formatEnergyEng(ev.energySignedJ)} · ${qInfo.label}`,
    ox + pad.l + 3,
    pad.t - 7
  );
}

export function drawLossEventInspectorCanvas(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  res: MosWaveformLossResult | null,
  selectedEventId: number | null,
  filterMode: LossEventFilterMode,
  th: LossInspectorCanvasTheme,
  emptyReason?: string,
  sideLabel?: string
): EventBandHitRect[] {
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = th.bg;
  ctx.fillRect(0, 0, w, h);

  if (!res || res.time.length < 2) {
    ctx.fillStyle = th.mutedText;
    ctx.font = '11px "IBM Plex Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(
      emptyReason || '在左侧选择分析区间并点击「开始计算」，即可按脉冲核查同脉冲 ON/OFF 边沿与瞬时功耗 P(t)',
      w / 2,
      h / 2
    );
    return [];
  }

  const pairs = buildLossPulsePairs(res.events);
  const selectedPair = findPulsePairForEventId(pairs, selectedEventId);
  const sidePrefix = sideLabel ? `[${sideLabel}] ` : '';

  // --- PAIRED PULSE DUAL-WINDOW VIEW (DPT-STYLE: LEFT = TURN-ON, RIGHT = TURN-OFF, EACH WITH Vgs/Vds/Ids + P(t)) ---
  if (selectedPair) {
    const gap = 12;
    const panelW = Math.floor((w - gap) / 2);
    const pulseTag = `脉冲 #${selectedPair.pulseIndex + 1}/${pairs.length}`;
    const isPassive = Boolean(res.isPassiveBodyDiode);
    drawPairedEdgeSubPanel(
      ctx,
      res,
      selectedPair.onEvent,
      0,
      panelW,
      h,
      isPassive ? `${sidePrefix}${pulseTag} · 门极常闭 (0V)` : `${sidePrefix}${pulseTag} · 开通 ON`,
      '#10b981',
      th,
      isPassive ? '门极始终关闭 (Vgs≈0V) · 无主动开通沿（体二极管续流）' : undefined
    );
    drawPairedEdgeSubPanel(
      ctx,
      res,
      selectedPair.offEvent,
      panelW + gap,
      w - (panelW + gap),
      h,
      isPassive ? `${sidePrefix}${pulseTag} · 体二极管关断/反向恢复` : `${sidePrefix}${pulseTag} · 关断 OFF`,
      isPassive ? '#f59e0b' : '#f43f5e',
      th
    );
    return [];
  }

  // --- OVERVIEW MODE: TOP = Vgs / Vds / Ids + CLICKABLE EVENT BANDS, BOTTOM = INSTANTANEOUS POWER P(t) ---
  const pad = { l: 46, r: 16, t: 24, b: 24 };
  const pw = Math.max(40, w - pad.l - pad.r);
  const totalH = Math.max(60, h - pad.t - pad.b);
  const tierGap = 8;
  const topH = Math.max(36, Math.round((totalH - tierGap) * 0.62));
  const botTop = pad.t + topH + tierGap;
  const botH = Math.max(28, totalH - topH - tierGap);

  const visibleEvents = filterLossEvents(res.events, filterMode);
  let tView0 = res.analysisStartT;
  let tView1 = res.analysisEndT;
  if (tView1 <= tView0) {
    tView0 = res.time[0];
    tView1 = res.time[res.time.length - 1];
  }
  const tSpan = Math.max(1e-12, tView1 - tView0);

  // Grid + frames
  ctx.strokeStyle = th.grid;
  ctx.lineWidth = 1;
  for (let i = 1; i < 4; i++) {
    const y = pad.t + (topH * i) / 4;
    ctx.beginPath();
    ctx.moveTo(pad.l, y);
    ctx.lineTo(pad.l + pw, y);
    ctx.stroke();
  }
  ctx.strokeStyle = th.frame;
  ctx.strokeRect(pad.l, pad.t, pw, topH);
  ctx.strokeRect(pad.l, botTop, pw, botH);

  const i0 = Math.max(0, findIndexAtOrAfterTime(res.time, tView0, 0, res.time.length - 1) - 1);
  const i1 = Math.min(res.time.length - 1, findIndexAtOrBeforeTime(res.time, tView1, 0, res.time.length - 1) + 1);

  const pArr = new Float32Array(res.time.length);
  let vgsMin = Infinity, vgsMax = -Infinity;
  let vdsMin = Infinity, vdsMax = -Infinity;
  let idsMin = Infinity, idsMax = -Infinity;
  let pwrMin = 0, pwrMax = 0;
  for (let i = i0; i <= i1; i++) {
    const vg = res.vgs[i];
    const vd = res.vds[i];
    const id = res.ids[i];
    const pVal = Number.isFinite(vd) && Number.isFinite(id) ? vd * id : 0;
    pArr[i] = pVal;
    if (Number.isFinite(vg)) {
      if (vg < vgsMin) vgsMin = vg;
      if (vg > vgsMax) vgsMax = vg;
    }
    if (Number.isFinite(vd)) {
      if (vd < vdsMin) vdsMin = vd;
      if (vd > vdsMax) vdsMax = vd;
    }
    if (Number.isFinite(id)) {
      if (id < idsMin) idsMin = id;
      if (id > idsMax) idsMax = id;
    }
    if (pVal < pwrMin) pwrMin = pVal;
    if (pVal > pwrMax) pwrMax = pVal;
  }
  if (!Number.isFinite(vgsMin)) { vgsMin = 0; vgsMax = 12; }
  if (!Number.isFinite(vdsMin)) { vdsMin = 0; vdsMax = 50; }
  if (!Number.isFinite(idsMin)) { idsMin = 0; idsMax = 10; }
  vgsMin = Math.min(-2, vgsMin);
  vgsMax = Math.max(12, vgsMax * 1.12);
  vdsMin = Math.min(0, vdsMin);
  vdsMax = Math.max(10, vdsMax * 1.08);
  idsMin = Math.min(0, idsMin * 1.08);
  idsMax = Math.max(5, idsMax * 1.12);
  const pAbsMax = Math.max(5, Math.abs(pwrMax), Math.abs(pwrMin));
  const pPlotMax = Math.max(pAbsMax * 0.2, pwrMax * 1.2);
  const pPlotMin = Math.min(-pAbsMax * 0.1, pwrMin * 1.15);

  const xOf = (t: number) => pad.l + ((t - tView0) / tSpan) * pw;
  const yTop = (val: number, mn: number, mx: number) =>
    pad.t + topH - ((val - mn) / Math.max(1e-6, mx - mn)) * topH;
  const yBot = (valW: number) =>
    botTop + botH - ((valW - pPlotMin) / Math.max(1e-6, pPlotMax - pPlotMin)) * botH;

  // Top tier: clickable event bands + traces
  ctx.save();
  ctx.beginPath();
  ctx.rect(pad.l, pad.t, pw, topH);
  ctx.clip();

  const hitRects: EventBandHitRect[] = [];
  for (const ev of visibleEvents) {
    if (ev.tEnd < tView0 || ev.tStart > tView1) continue;
    const bx0 = Math.max(pad.l, xOf(ev.tStart));
    const bx1 = Math.min(pad.l + pw, xOf(ev.tEnd));
    const bw = Math.max(2, bx1 - bx0);
    const isOn = ev.type === 'turn_on';
    ctx.fillStyle = isOn
      ? th.isLight ? 'rgba(16, 185, 129, 0.18)' : 'rgba(16, 185, 129, 0.22)'
      : th.isLight ? 'rgba(225, 29, 72, 0.18)' : 'rgba(244, 63, 94, 0.22)';
    ctx.fillRect(bx0, pad.t, bw, topH);
    ctx.fillStyle = isOn ? '#10b981' : '#f43f5e';
    ctx.fillRect(bx0, pad.t, bw, 3);
    hitRects.push({ eventId: ev.id, x0: bx0 - 4, x1: bx0 + bw + 4 });
  }

  const drawEnv = (arr: Float32Array, mn: number, mx: number, color: string, lw: number) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.beginPath();
    const env = buildMinMaxDisplayEnvelope(res.time, arr, tView0, tView1, Math.max(240, Math.floor(pw)));
    for (let k = 0; k < env.length; k++) {
      const px = xOf(env[k].t);
      const py = yTop(env[k].v, mn, mx);
      if (k === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();
  };
  drawEnv(res.vgs, vgsMin, vgsMax, th.yellow, 1.3);
  drawEnv(res.vds, vdsMin, vdsMax, th.cyan, 1.6);
  drawEnv(res.ids, idsMin, idsMax, th.green, 1.6);
  ctx.restore();

  // Bottom tier: overview instantaneous power P(t) envelope
  ctx.save();
  ctx.beginPath();
  ctx.rect(pad.l, botTop, pw, botH);
  ctx.clip();
  const yZero = yBot(0);
  ctx.strokeStyle = th.isLight ? 'rgba(100,116,139,0.55)' : 'rgba(148,163,184,0.45)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(pad.l, yZero);
  ctx.lineTo(pad.l + pw, yZero);
  ctx.stroke();

  const pEnv = buildMinMaxDisplayEnvelope(res.time, pArr, tView0, tView1, Math.max(240, Math.floor(pw)));
  ctx.strokeStyle = th.isLight ? '#d97706' : '#fbbf24';
  ctx.lineWidth = 1.35;
  ctx.beginPath();
  for (let k = 0; k < pEnv.length; k++) {
    const px = xOf(pEnv[k].t);
    const py = yBot(pEnv[k].v);
    if (k === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.stroke();
  ctx.restore();

  // Axes & Header
  ctx.fillStyle = th.axisText;
  ctx.font = '9px "JetBrains Mono", monospace';
  ctx.textAlign = 'right';
  ctx.fillText(`${vdsMax.toFixed(0)}V`, pad.l - 5, pad.t + 9);
  ctx.fillText(`${idsMax.toFixed(0)}A`, pad.l - 5, pad.t + Math.round(topH * 0.55));
  ctx.fillText('0', pad.l - 5, pad.t + topH);
  ctx.fillText(fmtPowerAxis(pPlotMax), pad.l - 5, botTop + 9);
  ctx.fillText('0W', pad.l - 5, Math.max(botTop + 18, Math.min(botTop + botH - 2, yZero + 3)));

  ctx.textAlign = 'left';
  ctx.fillText(formatEng(tView0, 's', 3), pad.l, botTop + botH + 14);
  ctx.textAlign = 'center';
  ctx.fillText('总览（点击任意彩带或「下一脉冲」切入同脉冲 ON+OFF 双窗与 P(t) 核查）', pad.l + pw * 0.5, botTop + botH + 14);
  ctx.textAlign = 'right';
  ctx.fillText(formatEng(tView1, 's', 3), pad.l + pw, botTop + botH + 14);

  ctx.textAlign = 'left';
  ctx.fillStyle = th.titleText;
  ctx.font = '10px "JetBrains Mono", monospace';
  ctx.fillText(
    `${sidePrefix}全区间总览 · ${pairs.length} 脉冲对 · ${visibleEvents.length}/${res.events.length} 事件 · ${res.isAdaptiveTimebase ? 'LTspice 自适应步长' : '定步长/实测时基'}`,
    pad.l + 4,
    pad.t - 7
  );

  return hitRects;
}
