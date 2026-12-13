/**
 * Scope Navigation Helpers:
 * 1. Engineering timestamp parser for quick jump-to-time input (`50us`, `1.2ms`, `0.0002`, etc.)
 * 2. LTspice multi-step channel grouping & visibility filtering (`All Steps` vs single step)
 */

import type { TabState, WaveformChannel } from '../types/models';

export const LTSPICE_STEP_FILTER_ALL = '__all__';

export interface LtspiceStepGroup {
  key: string;
  label: string;
  runIndex: number | null;
  channelIds: string[];
}

/**
 * Parses a user-entered timestamp string into seconds.
 * Supported units: ps, ns, us, µs, μs, ms, s (case-insensitive) or bare seconds / scientific notation.
 * Examples: "50us" -> 5e-5, "1.2 ms" -> 1.2e-3, "250ns" -> 2.5e-7, "-10u" -> -1e-5, "2e-4" -> 2e-4.
 */
export function parseTimeInputToSec(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(ps|ns|us|µs|μs|ms|s|p|n|u|µ|μ|m)?$/i.exec(
    trimmed
  );
  if (!match) return null;

  const num = Number(match[1]);
  if (!Number.isFinite(num)) return null;

  const unitRaw = (match[2] || '').toLowerCase();
  let scale = 1;
  switch (unitRaw) {
    case 'ps':
    case 'p':
      scale = 1e-12;
      break;
    case 'ns':
    case 'n':
      scale = 1e-9;
      break;
    case 'us':
    case 'u':
    case 'µs':
    case 'μs':
    case 'µ':
    case 'μ':
      scale = 1e-6;
      break;
    case 'ms':
    case 'm':
      scale = 1e-3;
      break;
    case 's':
    case '':
      scale = 1;
      break;
    default:
      return null;
  }

  const sec = num * scale;
  return Number.isFinite(sec) ? sec : null;
}

/**
 * Resolves a stable LTspice step key & human-readable label for a channel, or null if not a stepped channel.
 */
export function getChannelLtspiceStepMeta(
  ch: WaveformChannel
): { key: string; label: string; runIndex: number | null } | null {
  const runIdx =
    ch.ltspiceRunIndex !== undefined && Number.isFinite(ch.ltspiceRunIndex)
      ? ch.ltspiceRunIndex
      : null;
  const rawStepLabel = (ch.ltspiceStepLabel || '').trim();

  // Also detect bracketed step suffix in channel name such as "V(vds) [temp=25]" or "Id(M1) [Run 2]"
  const bracketMatch = /\[([^\]]+)\]\s*$/.exec(ch.name || '');
  const bracketLabel = bracketMatch ? bracketMatch[1].trim() : '';

  if (runIdx === null && !rawStepLabel && !bracketLabel) {
    return null;
  }

  const label = rawStepLabel || bracketLabel || `Step ${runIdx! + 1}`;
  const key = runIdx !== null ? `run:${runIdx}` : `lbl:${label}`;
  return { key, label, runIndex: runIdx };
}

/**
 * Collects distinct LTspice step groups across the active tab's channels.
 * Returns groups in run/appearance order. Returns empty array if fewer than 2 distinct steps exist.
 */
export function extractLtspiceStepGroups(tab: TabState | null | undefined): LtspiceStepGroup[] {
  if (!tab) return [];
  const map = new Map<string, LtspiceStepGroup>();
  for (const id of tab.drawOrder) {
    const ch = tab.channels[id];
    if (!ch) continue;
    const meta = getChannelLtspiceStepMeta(ch);
    if (!meta) continue;
    let grp = map.get(meta.key);
    if (!grp) {
      grp = {
        key: meta.key,
        label: meta.label,
        runIndex: meta.runIndex,
        channelIds: [],
      };
      map.set(meta.key, grp);
    }
    grp.channelIds.push(id);
  }
  const groups = Array.from(map.values());
  if (groups.length < 2) return [];
  groups.sort((a, b) => {
    if (a.runIndex !== null && b.runIndex !== null) return a.runIndex - b.runIndex;
    return a.label.localeCompare(b.label, undefined, { numeric: true });
  });
  return groups;
}

/**
 * Applies an LTspice step visibility filter to a tab:
 * - `LTSPICE_STEP_FILTER_ALL` (`'__all__'`): shows all stepped channels
 * - Specific step key: shows only stepped channels belonging to that step, hides other steps
 * Non-stepped channels (e.g., Math channels or non-stepped references) are left untouched.
 */
export function applyLtspiceStepFilter(
  tab: TabState | null | undefined,
  selectedKey: string
): boolean {
  if (!tab) return false;
  const groups = extractLtspiceStepGroups(tab);
  if (groups.length < 2) return false;

  const isAll = !selectedKey || selectedKey === LTSPICE_STEP_FILTER_ALL;
  const validKey = isAll || groups.some((g) => g.key === selectedKey);
  if (!validKey) return false;

  tab.ltspiceStepFilter = isAll ? LTSPICE_STEP_FILTER_ALL : selectedKey;

  for (const grp of groups) {
    const show = isAll || grp.key === selectedKey;
    for (const id of grp.channelIds) {
      const ch = tab.channels[id];
      if (ch) ch.visible = show;
    }
  }
  return true;
}

/**
 * Returns the normalized active LTspice step filter key for a tab.
 * Returns `LTSPICE_STEP_FILTER_ALL` when fewer than 2 step groups exist or when the stored key is invalid.
 */
export function getActiveLtspiceStepKey(tab: TabState | null | undefined): string {
  if (!tab) return LTSPICE_STEP_FILTER_ALL;
  const groups = extractLtspiceStepGroups(tab);
  if (groups.length < 2) return LTSPICE_STEP_FILTER_ALL;
  const key = tab.ltspiceStepFilter;
  if (!key || key === LTSPICE_STEP_FILTER_ALL) return LTSPICE_STEP_FILTER_ALL;
  return groups.some((g) => g.key === key) ? key : LTSPICE_STEP_FILTER_ALL;
}

/**
 * Extracts the base signal name of a channel by stripping any trailing LTspice step tag such as
 * `[Tj=25]`, `[Run 2]`, or `(Step 1)` so equivalent signals across steps can be matched reliably.
 */
export function getChannelBaseSignalName(ch: WaveformChannel | null | undefined): string {
  if (!ch) return '';
  let name = (ch.name || '').trim();
  if (ch.ltspiceStepLabel) {
    const escaped = ch.ltspiceStepLabel.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (escaped) {
      name = name.replace(new RegExp(`\\s*\\[${escaped}\\]\\s*$`, 'i'), '').trim();
    }
  }
  name = name.replace(/\s*\[[^\]]+\]\s*$/, '').trim();
  return name.toLowerCase();
}

/**
 * Checks whether a channel belongs to the currently active LTspice step filter.
 * Non-stepped channels (e.g. Math, Filter, Reference) are always included alongside the active step.
 */
export function isChannelInActiveLtspiceStep(
  tab: TabState | null | undefined,
  ch: WaveformChannel | null | undefined,
  stepKeyOverride?: string
): boolean {
  if (!tab || !ch) return false;
  const activeKey = stepKeyOverride ?? getActiveLtspiceStepKey(tab);
  if (activeKey === LTSPICE_STEP_FILTER_ALL) return true;
  const meta = getChannelLtspiceStepMeta(ch);
  if (!meta) return true; // Non-stepped (derived / reference) channels stay available
  return meta.key === activeKey;
}

/**
 * Returns the tab's drawOrder filtered to channels belonging to the active LTspice step
 * (plus non-stepped channels such as Math/Filter/Ref).
 */
export function getStepFilteredDrawOrder(
  tab: TabState | null | undefined,
  stepKeyOverride?: string
): string[] {
  if (!tab) return [];
  const activeKey = stepKeyOverride ?? getActiveLtspiceStepKey(tab);
  if (activeKey === LTSPICE_STEP_FILTER_ALL) {
    return tab.drawOrder.filter((id) => Boolean(tab.channels[id]));
  }
  return tab.drawOrder.filter((id) => isChannelInActiveLtspiceStep(tab, tab.channels[id], activeKey));
}

/**
 * Returns the tab's channels filtered to the active LTspice step (preserving drawOrder).
 */
export function getStepFilteredChannels(
  tab: TabState | null | undefined,
  stepKeyOverride?: string
): WaveformChannel[] {
  if (!tab) return [];
  return getStepFilteredDrawOrder(tab, stepKeyOverride)
    .map((id) => tab.channels[id])
    .filter((ch): ch is WaveformChannel => Boolean(ch));
}

/**
 * Maps an existing channel ID to its same-base-signal counterpart in the active LTspice step.
 * - If `channelId` already belongs to the active step (or is non-stepped), returns `channelId`.
 * - If `channelId` belongs to another step, locates the channel in the active step with the same
 *   base signal name (preferring exact unit match).
 * - If no same-name counterpart exists and `fallbackToFirst` is true, returns the first filtered channel ID.
 */
export function remapChannelIdForStep(
  tab: TabState | null | undefined,
  channelId: string | null | undefined,
  opts?: { stepKeyOverride?: string; fallbackToFirst?: boolean }
): string | null {
  if (!tab) return null;
  const activeKey = opts?.stepKeyOverride ?? getActiveLtspiceStepKey(tab);
  const filteredIds = getStepFilteredDrawOrder(tab, activeKey);
  if (!channelId || !tab.channels[channelId]) {
    return opts?.fallbackToFirst ? (filteredIds[0] ?? null) : null;
  }
  const oldCh = tab.channels[channelId];
  if (isChannelInActiveLtspiceStep(tab, oldCh, activeKey)) {
    return channelId;
  }

  const baseName = getChannelBaseSignalName(oldCh);
  const oldUnit = (oldCh.unit || '').trim().toLowerCase();

  let exactUnitMatch: string | null = null;
  let nameOnlyMatch: string | null = null;

  for (const id of filteredIds) {
    const cand = tab.channels[id];
    if (!cand) continue;
    const candMeta = getChannelLtspiceStepMeta(cand);
    if (activeKey !== LTSPICE_STEP_FILTER_ALL && !candMeta) continue;
    if (getChannelBaseSignalName(cand) !== baseName) continue;
    if ((cand.unit || '').trim().toLowerCase() === oldUnit) {
      exactUnitMatch = id;
      break;
    }
    if (!nameOnlyMatch) nameOnlyMatch = id;
  }

  if (exactUnitMatch) return exactUnitMatch;
  if (nameOnlyMatch) return nameOnlyMatch;
  return opts?.fallbackToFirst ? (filteredIds[0] ?? null) : null;
}

/**
 * Replaces references to stepped channel names/IDs inside a Math expression with their
 * same-signal counterparts in the active step.
 */
export function remapMathExpressionForStep(
  expr: string,
  tab: TabState,
  sourceChannelIds: string[],
  stepKeyOverride?: string
): { expr: string; nextSourceIds: string[]; changed: boolean } {
  const activeKey = stepKeyOverride ?? getActiveLtspiceStepKey(tab);
  let nextExpr = expr;
  const nextSourceIds: string[] = [];
  let changed = false;

  // Build replacements sorted by longest old token first to avoid partial substring replacement
  const pairs: Array<{ oldToken: string; newToken: string }> = [];
  for (const oldId of sourceChannelIds) {
    const mappedId = remapChannelIdForStep(tab, oldId, { stepKeyOverride: activeKey, fallbackToFirst: false });
    const targetId = mappedId ?? oldId;
    nextSourceIds.push(targetId);
    if (mappedId && mappedId !== oldId) {
      changed = true;
      const oldCh = tab.channels[oldId];
      const newCh = tab.channels[mappedId];
      if (oldCh && newCh) {
        if (oldCh.name && newCh.name && oldCh.name !== newCh.name) {
          pairs.push({ oldToken: oldCh.name, newToken: newCh.name });
        }
        if (oldId !== mappedId) {
          pairs.push({ oldToken: oldId, newToken: mappedId });
        }
      }
    }
  }

  pairs.sort((a, b) => b.oldToken.length - a.oldToken.length);
  for (const { oldToken, newToken } of pairs) {
    if (nextExpr.includes(oldToken)) {
      nextExpr = nextExpr.split(oldToken).join(newToken);
    }
  }

  return { expr: nextExpr, nextSourceIds, changed };
}

