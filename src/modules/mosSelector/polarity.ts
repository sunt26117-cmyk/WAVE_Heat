import type {
  BoundedParam,
  ChannelType,
  MosfetDevice,
  OperatingConfig,
  TripletValue,
  VgsDriveMode,
} from './types';

export function isPmosChannelType(channelType?: string | null): boolean {
  if (!channelType) return false;
  const s = channelType.trim().toLowerCase();
  if (!s) return false;
  return (
    s === 'p' ||
    s === 'pmos' ||
    s === 'p-ch' ||
    s === 'pch' ||
    s.startsWith('p-ch') ||
    s.startsWith('p ch') ||
    s.includes('p-channel') ||
    s.includes('p channel') ||
    s.includes('pmos')
  );
}

export function normalizeChannelType(
  channelType?: string | null,
  rawVdsMaxV?: number | null,
): ChannelType {
  if (isPmosChannelType(channelType)) return 'P-Channel';
  const trimmed = (channelType ?? '').trim();
  if (!trimmed && typeof rawVdsMaxV === 'number' && Number.isFinite(rawVdsMaxV) && rawVdsMaxV < 0) {
    return 'P-Channel';
  }
  return 'N-Channel';
}

export function isPmosDevice(mos: MosfetDevice | null | undefined): boolean {
  return isPmosChannelType(mos?.meta?.channel_type);
}

export function formatSignedRating(
  mag: number | undefined | null,
  isPmos: boolean | undefined,
  unitOrDigits: string | number = 0,
): string {
  const suffix = typeof unitOrDigits === 'string' ? unitOrDigits : '';
  const digits = typeof unitOrDigits === 'number' ? unitOrDigits : 0;
  if (typeof mag !== 'number' || !Number.isFinite(mag)) return `?${suffix}`;
  const absVal = Math.abs(mag);
  const txt = digits > 0 ? absVal.toFixed(digits) : String(Math.round(absVal * 1000) / 1000);
  return `${isPmos ? '-' : ''}${txt}${suffix}`;
}

/**
 * Normalizes a datasheet triplet (such as Vgs(th), Vgs_plateau, Vsd) to positive magnitudes
 * and guarantees ascending magnitude order (min <= max) regardless of whether a PMOS
 * datasheet listed negative limits in algebraic order (-2.5, -1.7, -1.0) or magnitude order (-1.0, -1.7, -2.5).
 */
export function normalizeMagnitudeTriplet(raw: TripletValue | undefined | null): TripletValue {
  if (!raw) return { min: null, typ: null, max: null };
  const absOrNull = (v: number | null | undefined) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.abs(v) : null;

  let min = absOrNull(raw.min);
  const typ = absOrNull(raw.typ);
  let max = absOrNull(raw.max);

  if (min !== null && max !== null && min > max) {
    const tmp = min;
    min = max;
    max = tmp;
  }
  return { min, typ, max };
}

export interface EffectiveVgsBounds {
  mode: VgsDriveMode;
  /** Minimum effective |Vgs| (used for Max WCCA worst-case loss / cold-crank check). */
  min: number;
  /** Nominal effective |Vgs| (used for Typ channel). */
  typ: number;
  /** Maximum effective |Vgs| (used for Min loss / fast turn-on & overdrive check). */
  max: number;
  /** Peak |Vgs| applied at Vbus_max (for |Vgs_max| rating check). */
  peakAtVbusMax: number;
  /** Unclamped (Vbus_max - Vdrop) * k_div before Zener clamping. */
  unclampedAtVbusMax: number;
  minClamped: boolean;
  typClamped: boolean;
  maxClamped: boolean;
  minNote: string;
  typNote: string;
  maxNote: string;
}

export const DEFAULT_VGS_CLAMP_ZENER: BoundedParam = {
  min: 9.5,
  typ: 10.0,
  max: 10.5,
  tolPct: 5,
  autoFromTol: true,
};

/**
 * Resolves effective gate-drive magnitude |Vgs| across Min / Typ / Max corners.
 * - MANUAL: directly uses |cfg.vgs.{min,typ,max}|.
 * - VBUS_CLAMP: models 12V high-side PMOS pull-down + Zener clamp:
 *     |Vgs_eff| = min(max(0, (Vbus - V_drop) * k_div), V_zener)
 *   where Max-loss corner uses Vbus_min + V_zener_min to expose cold-crank under-drive.
 */
export function resolveEffectiveVgsBounds(cfg: OperatingConfig): EffectiveVgsBounds {
  const mode: VgsDriveMode = cfg.vgsDriveMode === 'VBUS_CLAMP' ? 'VBUS_CLAMP' : 'MANUAL';
  if (mode === 'MANUAL') {
    const min = Math.max(0, Math.abs(cfg.vgs.min));
    const typ = Math.max(0, Math.abs(cfg.vgs.typ));
    const max = Math.max(0, Math.abs(cfg.vgs.max));
    return {
      mode,
      min,
      typ,
      max,
      peakAtVbusMax: max,
      unclampedAtVbusMax: max,
      minClamped: false,
      typClamped: false,
      maxClamped: false,
      minNote: `手动 |Vgs|_min = ${min.toFixed(2)}V`,
      typNote: `手动 |Vgs|_typ = ${typ.toFixed(2)}V`,
      maxNote: `手动 |Vgs|_max = ${max.toFixed(2)}V`,
    };
  }

  const z = cfg.vgsClampZener ?? DEFAULT_VGS_CLAMP_ZENER;
  const vDrop = Math.max(0, Number.isFinite(cfg.vgsClampDropV) ? (cfg.vgsClampDropV as number) : 0.3);
  const kDiv = Math.min(
    1,
    Math.max(0.05, Number.isFinite(cfg.vgsClampDivider) ? (cfg.vgsClampDivider as number) : 1.0),
  );
  const zMin = Math.max(0, Math.abs(z.min));
  const zTyp = Math.max(0, Math.abs(z.typ));
  const zMax = Math.max(0, Math.abs(z.max));

  const rawMin = Math.max(0, (Math.max(0, cfg.vbus.min) - vDrop) * kDiv);
  const rawTyp = Math.max(0, (Math.max(0, cfg.vbus.typ) - vDrop) * kDiv);
  const rawMax = Math.max(0, (Math.max(0, cfg.vbus.max) - vDrop) * kDiv);

  const minClamped = rawMin > zMin;
  const typClamped = rawTyp > zTyp;
  const maxClamped = rawMax > zMax;

  const min = Math.min(rawMin, zMin);
  const typ = Math.min(rawTyp, zTyp);
  const max = Math.min(rawMax, zMax);

  const divStr = Math.abs(kDiv - 1) > 1e-4 ? `×${kDiv.toFixed(2)}` : '';
  const minNote = minClamped
    ? `Zener_min ${zMin.toFixed(2)}V 钳位 (Vbus_min=${cfg.vbus.min.toFixed(1)}V)`
    : `冷启动低母线受限 (Vbus_min=${cfg.vbus.min.toFixed(1)}V−${vDrop.toFixed(2)}V)${divStr}=${min.toFixed(2)}V`;
  const typNote = typClamped
    ? `Zener_typ ${zTyp.toFixed(2)}V 钳位 (Vbus_typ=${cfg.vbus.typ.toFixed(1)}V)`
    : `母线直拉 (Vbus_typ=${cfg.vbus.typ.toFixed(1)}V−${vDrop.toFixed(2)}V)${divStr}=${typ.toFixed(2)}V`;
  const maxNote = maxClamped
    ? `Zener_max ${zMax.toFixed(2)}V 钳位 (Vbus_max=${cfg.vbus.max.toFixed(1)}V)`
    : `高母线直拉 (Vbus_max=${cfg.vbus.max.toFixed(1)}V−${vDrop.toFixed(2)}V)${divStr}=${max.toFixed(2)}V`;

  return {
    mode,
    min,
    typ,
    max,
    peakAtVbusMax: max,
    unclampedAtVbusMax: rawMax,
    minClamped,
    typClamped,
    maxClamped,
    minNote,
    typNote,
    maxNote,
  };
}
