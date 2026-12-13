/**
 * Waveform Viewer Pro - Global High/Low-Side Channel Mapping, Legacy Migration & Strict Unit Filtering
 * Single source of truth for channel role recognition, unit compatibility, topology resolution,
 * and legacy Vgs -> VHgs migration across all 5 MOS Thermal Workbench tabs.
 */

import type { WaveformChannel } from '../types/models';

export type PhysicalUnitKind =
  | 'temperature'
  | 'power'
  | 'voltage'
  | 'current'
  | 'duty'
  | 'angle'
  | 'logic';

export type ThermalTopologyMode = 'high_side' | 'low_side' | 'half_bridge';

export type CanonicalThermalChannelRole =
  | 'vhgs'
  | 'vhds'
  | 'ihds'
  | 'vlgs'
  | 'vlds'
  | 'ilds'
  | 'vbus'
  | 'iload'
  | 'ia'
  | 'ib'
  | 'ic'
  | 'hall1'
  | 'hall2'
  | 'hall3'
  | 'rotor_angle'
  | 'temp'
  | 'power'
  | 'duty_a'
  | 'duty_b'
  | 'duty_c';

/** Backward-compatible role union accepting legacy single-MOS keys (`vgs`/`vds`/`ids`). */
export type ThermalChannelRole = CanonicalThermalChannelRole | 'vgs' | 'vds' | 'ids';

export interface GlobalChannelMapState {
  topology: ThermalTopologyMode;
  vhgs: string;
  vhds: string;
  ihds: string;
  vlgs: string;
  vlds: string;
  ilds: string;
  vbus: string;
  iload: string;
  ia: string;
  ib: string;
  ic: string;
  hall1: string;
  hall2: string;
  hall3: string;
  rotor_angle: string;
  temp: string;
  power: string;
}

export type GlobalChannelMapKey = Exclude<keyof GlobalChannelMapState, 'topology'>;

export const EMPTY_GLOBAL_CHANNEL_MAP: GlobalChannelMapState = {
  topology: 'high_side',
  vhgs: '',
  vhds: '',
  ihds: '',
  vlgs: '',
  vlds: '',
  ilds: '',
  vbus: '',
  iload: '',
  ia: '',
  ib: '',
  ic: '',
  hall1: '',
  hall2: '',
  hall3: '',
  rotor_angle: '',
  temp: '',
  power: '',
};

export function createEmptyGlobalChannelMap(
  topology: ThermalTopologyMode = 'high_side'
): GlobalChannelMapState {
  return { ...EMPTY_GLOBAL_CHANNEL_MAP, topology };
}

export const ROLE_REQUIRED_UNIT: Record<ThermalChannelRole, PhysicalUnitKind> = {
  vhgs: 'voltage',
  vhds: 'voltage',
  ihds: 'current',
  vlgs: 'voltage',
  vlds: 'voltage',
  ilds: 'current',
  // Legacy aliases map identically to high-side
  vgs: 'voltage',
  vds: 'voltage',
  ids: 'current',
  vbus: 'voltage',
  iload: 'current',
  ia: 'current',
  ib: 'current',
  ic: 'current',
  hall1: 'logic',
  hall2: 'logic',
  hall3: 'logic',
  rotor_angle: 'angle',
  temp: 'temperature',
  power: 'power',
  duty_a: 'duty',
  duty_b: 'duty',
  duty_c: 'duty',
};

export const UNIT_KIND_LABEL_ZH: Record<PhysicalUnitKind, string> = {
  temperature: '温度 (℃ / °C)',
  power: '功率 (W / mW / kW)',
  voltage: '电压 (V / mV / kV)',
  current: '电流 (A / mA / kA)',
  duty: '占空比 / PWM',
  angle: '角度 (rad / deg / °)',
  logic: '逻辑 / 电压 (Hall)',
};

/**
 * Normalizes legacy single-MOS role keys (`vgs`/`vds`/`ids`) to canonical high-side keys (`vhgs`/`vhds`/`ihds`).
 */
export function normalizeChannelRole(role: ThermalChannelRole): CanonicalThermalChannelRole {
  if (role === 'vgs') return 'vhgs';
  if (role === 'vds') return 'vhds';
  if (role === 'ids') return 'ihds';
  return role;
}

/**
 * Migrates any saved / legacy global channel mapping object (containing `vgs`/`vds`/`ids` or `Vgs`/`Vds`/`Ids`)
 * cleanly onto `vhgs`/`vhds`/`ihds`, preserving explicit low-side assignments when present.
 */
export function migrateLegacyGlobalChannelMap(
  raw: Record<string, unknown> | null | undefined
): GlobalChannelMapState {
  const out: GlobalChannelMapState = { ...EMPTY_GLOBAL_CHANNEL_MAP };
  if (!raw || typeof raw !== 'object') return out;

  const str = (k: string): string => {
    const v = raw[k];
    return typeof v === 'string' ? v.trim() : '';
  };

  out.vhgs = str('vhgs') || str('VHgs') || str('vgs') || str('Vgs');
  out.vhds = str('vhds') || str('VHds') || str('vds') || str('Vds');
  out.ihds = str('ihds') || str('IHds') || str('ids') || str('Ids');
  out.vlgs = str('vlgs') || str('VLgs');
  out.vlds = str('vlds') || str('VLds');
  out.ilds = str('ilds') || str('ILds');
  out.vbus = str('vbus') || str('Vbus');
  out.iload = str('iload') || str('Iload');
  out.ia = str('ia') || str('Ia');
  out.ib = str('ib') || str('Ib');
  out.ic = str('ic') || str('Ic');
  out.hall1 = str('hall1') || str('Hall1') || str('ha');
  out.hall2 = str('hall2') || str('Hall2') || str('hb');
  out.hall3 = str('hall3') || str('Hall3') || str('hc');
  out.rotor_angle = str('rotor_angle') || str('rotorAngle') || str('theta');
  out.temp = str('temp') || str('T');
  out.power = str('power') || str('P');

  const topoRaw = str('topology');
  if (topoRaw === 'high_side' || topoRaw === 'low_side' || topoRaw === 'half_bridge') {
    out.topology = topoRaw;
  } else {
    out.topology = inferTopologyFromChannelMap(out);
  }
  return out;
}

/**
 * Infers the most sensible default topology mode from mapped high-side and low-side channels.
 */
export function inferTopologyFromChannelMap(map: Partial<GlobalChannelMapState>): ThermalTopologyMode {
  const hasHigh = Boolean(map.vhgs || map.vhds || map.ihds);
  const hasLow = Boolean(map.vlgs || map.vlds || map.ilds);
  if (hasHigh && hasLow) return 'half_bridge';
  if (hasLow && !hasHigh) return 'low_side';
  return 'high_side';
}

/**
 * Resolves the active single-MOS (Vgs, Vds, Ids) triple for single-device consumers (DPT, Loss, SOA, Thermal),
 * honoring the selected topology (`high_side`, `low_side`, or `half_bridge` with optional side preference).
 */
export function resolveActiveMosChannelIds(
  map: GlobalChannelMapState,
  sidePreference: 'high' | 'low' = 'high'
): { side: 'high' | 'low'; vgsId: string; vdsId: string; idsId: string } {
  const highTriple = { side: 'high' as const, vgsId: map.vhgs, vdsId: map.vhds, idsId: map.ihds };
  const lowTriple = { side: 'low' as const, vgsId: map.vlgs, vdsId: map.vlds, idsId: map.ilds };

  if (map.topology === 'low_side') return lowTriple;
  if (map.topology === 'high_side') return highTriple;
  // Half-bridge mode: respect explicit sidePreference, falling back to whichever side has data
  if (sidePreference === 'low') {
    if (lowTriple.vgsId || lowTriple.vdsId || lowTriple.idsId) return lowTriple;
    return highTriple;
  }
  if (highTriple.vgsId || highTriple.vdsId || highTriple.idsId) return highTriple;
  return lowTriple;
}

/**
 * Normalizes a channel name for tolerant matching:
 * converts full-width ASCII/punctuation to half-width, collapses spaces, lowercases.
 */
export function normalizeChannelNameForMatch(raw: string | undefined | null): string {
  const s = (raw ?? '').trim();
  if (!s) return '';
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code === 0x3000) {
      out += ' ';
    } else if (code >= 0xff01 && code <= 0xff5e) {
      out += String.fromCharCode(code - 0xfee0);
    } else if (code === 0x3001) {
      out += ',';
    } else {
      out += s[i];
    }
  }
  return out.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Classifies a channel's declared physical unit string strictly.
 * Never guesses from channel name when checking unit eligibility.
 */
export function classifyPhysicalUnit(unitRaw: string | undefined | null): PhysicalUnitKind | null {
  const u = (unitRaw ?? '').trim();
  if (!u) return null;
  if (/^(?:°\s*c|℃|deg\s*c|celsius)$/i.test(u)) return 'temperature';
  if (/^(?:[pnumµμkMG]?W|watt|watts)$/i.test(u)) return 'power';
  if (/^(?:[pnumµμkMG]?V|volt|volts)$/i.test(u)) return 'voltage';
  if (/^(?:[pnumµμkMG]?A|amp|amps|ampere|amperes)$/i.test(u)) return 'current';
  if (/^(?:%|pct|percent|ratio|pu|1|duty)$/i.test(u)) return 'duty';
  if (/^(?:rad|mrad|deg|°|degree|degrees|elec_?deg|elec_?rad)$/i.test(u)) return 'angle';
  return null;
}

/**
 * Strict physical-unit eligibility check for dropdown filtering & validation.
 */
export function isChannelUnitCompatible(
  ch: WaveformChannel | undefined | null,
  required: PhysicalUnitKind
): boolean {
  if (!ch) return false;
  const kind = classifyPhysicalUnit(ch.unit);
  const raw = (ch.unit ?? '').trim();
  if (required === 'duty') {
    return raw === '' || kind === 'duty' || kind === 'voltage';
  }
  if (required === 'logic') {
    return raw === '' || kind === 'voltage' || kind === 'duty';
  }
  if (required === 'angle') {
    return kind === 'angle' || raw === '' || raw === '1' || raw.toLowerCase() === 'pu';
  }
  return kind === required;
}

export function filterChannelsByPhysicalUnit(
  channels: WaveformChannel[],
  required: PhysicalUnitKind
): WaveformChannel[] {
  return channels.filter((ch) => isChannelUnitCompatible(ch, required));
}

function isBusToHsVdsName(compact: string): boolean {
  return /v\((?:v?bus|v?dc|dc_?link|v?in|v?bat|v?sup|pbus|bus\d*)[,;\-:/](?:h_?s|s_?h|hs_?s|high_?s|hs\d*|sw|ph(?:ase)?_?[abcuvw]?|mid)\)/.test(
    compact
  );
}

function isHsToLsVdsName(compact: string): boolean {
  return /v\((?:h_?s|s_?h|hs_?s|high_?s|hs\d*|sw|ph(?:ase)?_?[abcuvw]?|mid)[,;\-:/](?:l_?s|s_?l|ls_?s|low_?s|ls\d*|gnd|0|pgnd|com|neg|bus_?n)\)/.test(
    compact
  );
}

function isExplicitHighSideName(norm: string): boolean {
  const compact = norm.replace(/\s+/g, '');
  if (isHsToLsVdsName(compact)) return false;
  if (
    isBusToHsVdsName(compact) ||
    /v\((?:h_?g|g_?h|hs_?g|high_?g|hg\d*)[,;\-:/](?:h_?s|s_?h|hs_?s|high_?s|hs\d*)\)/.test(compact) ||
    /v\((?:h_?d|d_?h|hs_?d|high_?d|hd\d*)[,;\-:/](?:h_?s|s_?h|hs_?s|high_?s|hs\d*)\)/.test(compact)
  ) {
    return true;
  }
  return /(?:^|[^a-z0-9])(vhgs|vhds|ihds|v_hgs|v_hds|i_hds|vgs_?h|vgs_?hs|vgs_?high|vds_?h|vds_?hs|vds_?high|ids_?h|ids_?hs|ids_?high|id_?h|id_?hs|hs_?vgs|hs_?vds|hs_?ids|high_?vgs|high_?vds|high_?ids|vgsh|vdsh|idsh|hin|gh|q_?h|m_?h|mh\d*|qh\d*|upper|top)(?:$|[^a-z0-9])/.test(
    compact
  );
}

function isExplicitLowSideName(norm: string): boolean {
  const compact = norm.replace(/\s+/g, '');
  if (isBusToHsVdsName(compact)) return false;
  if (
    isHsToLsVdsName(compact) ||
    /v\((?:l_?g|g_?l|ls_?g|low_?g|lg\d*)[,;\-:/](?:l_?s|s_?l|ls_?s|low_?s|ls\d*)\)/.test(compact) ||
    /v\((?:l_?d|d_?l|ls_?d|low_?d|ld\d*)[,;\-:/](?:l_?s|s_?l|ls_?s|low_?s|ls\d*)\)/.test(compact)
  ) {
    return true;
  }
  return /(?:^|[^a-z0-9])(vlgs|vlds|ilds|v_lgs|v_lds|i_lds|vgs_?l|vgs_?ls|vgs_?low|vds_?l|vds_?ls|vds_?low|ids_?l|ids_?ls|ids_?low|id_?l|id_?ls|ls_?vgs|ls_?vds|ls_?ids|low_?vgs|low_?vds|low_?ids|vgsl|vdsl|idsl|lin|gl|q_?l|m_?l|ml\d*|ql\d*|lower|bot|bottom)(?:$|[^a-z0-9])/.test(
    compact
  );
}

function isGenericVdsName(norm: string): boolean {
  const compact = norm.replace(/\s+/g, '');
  return /v\((?:d|drain)[,;\-:/](?:s|source)\)|v_?ds|vds/.test(compact);
}

function isGenericVgsName(norm: string): boolean {
  const compact = norm.replace(/\s+/g, '');
  return /v\((?:g|gate)[,;\-:/](?:s|source)\)|v_?gs|vgs|v_?gate|vgate/.test(compact);
}

function isVbusName(norm: string): boolean {
  const compact = norm.replace(/\s+/g, '');
  return /v\((?:v?bus|v?dc|dc_?link|v?in|v?bat)\)|(?:^|[^a-z0-9])(v_?bus|vbus|v_?dc|vdc|dc_?link|v_?in|v_?bat|vbat)(?:$|[^a-z0-9])/.test(
    compact
  );
}

function isPhaseOrLoadCurrentName(norm: string): boolean {
  const compact = norm.replace(/\s+/g, '');
  return /(?:^|[^a-z0-9])(i_?a|i_?b|i_?c|i_?u|i_?v|i_?w|i_?load|iload|i_?out|iout|i_?ph|phase_?[abcuvw])(?:$|[^a-z0-9])|i\((?:l_?)?[abcuvw]\)|i\(l_?load\)|i\([^)]*(?:rs|shunt)_?[abcuvw]\)/.test(
    compact
  );
}

function scoreChannelForRole(ch: WaveformChannel, role: CanonicalThermalChannelRole): number {
  const rawName = (ch.name ?? '').trim();
  const norm = normalizeChannelNameForMatch(rawName);
  const compact = norm.replace(/\s+/g, '');
  const hasUppercaseI = rawName.includes('I');
  const isHi = isExplicitHighSideName(norm);
  const isLo = isExplicitLowSideName(norm);

  switch (role) {
    case 'vhgs': {
      // Exact V(Hg,Hs) / V(H_g,H_s) / V(gh,sh) — tolerant of case, spaces & full/half-width punctuation
      if (/v\((?:h_?g|g_?h|hs_?g|high_?g|hg\d*)[,;\-:/](?:h_?s|s_?h|hs_?s|high_?s|hs\d*)\)/.test(compact)) {
        return 125;
      }
      if (/(?:^|[^a-z0-9])(vhgs|v_hgs|vgs_?h|vgs_?hs|vgs_?high|vgsh|hs_?vgs|high_?vgs)(?:$|[^a-z0-9])/.test(compact)) {
        return 115;
      }
      if (isHi && (isGenericVgsName(norm) || /gate|gs|drv|hin/.test(compact))) return 105;
      if (isLo) return 0;
      if (/v\((?:g|gate)[,;\-:/](?:s|source)\)/.test(compact)) return 95;
      if (/(?:^|[^a-z0-9])(v_?gs|vgs|v_?gate|vgate)(?:$|[^a-z0-9])/.test(compact)) return 90;
      if (/gate/.test(compact) && !isGenericVdsName(norm) && !isVbusName(norm)) return 65;
      return 0;
    }

    case 'vlgs': {
      if (/v\((?:l_?g|g_?l|ls_?g|low_?g|lg\d*)[,;\-:/](?:l_?s|s_?l|ls_?s|low_?s|ls\d*)\)/.test(compact)) {
        return 125;
      }
      if (/^v\((?:l_?g|g_?l|ls_?g|low_?g|lg\d*)\)$/.test(compact)) {
        return 118;
      }
      if (/(?:^|[^a-z0-9])(vlgs|v_lgs|vgs_?l|vgs_?ls|vgs_?low|vgsl|ls_?vgs|low_?vgs)(?:$|[^a-z0-9])/.test(compact)) {
        return 115;
      }
      if (isLo && (isGenericVgsName(norm) || /gate|gs|drv|lin/.test(compact))) return 105;
      return 0;
    }

    case 'vhds': {
      if (isHsToLsVdsName(compact)) return 0;
      if (
        isBusToHsVdsName(compact) ||
        /v\((?:h_?d|d_?h|hs_?d|high_?d|hd\d*)[,;\-:/](?:h_?s|s_?h|hs_?s|high_?s|hs\d*)\)/.test(compact)
      ) {
        return 125;
      }
      if (/(?:^|[^a-z0-9])(vhds|v_hds|vds_?h|vds_?hs|vds_?high|vdsh|hs_?vds|high_?vds)(?:$|[^a-z0-9])/.test(compact)) {
        return 115;
      }
      if (isHi && (isGenericVdsName(norm) || /drain|ds/.test(compact))) return 105;
      if (isLo) return 0;
      if (/v\((?:d|drain)[,;\-:/](?:s|source)\)/.test(compact)) return 95;
      if (/(?:^|[^a-z0-9])(v_?ds|vds)(?:$|[^a-z0-9])/.test(compact)) return 90;
      if (/v_?mos|v_?drain|drain/.test(compact) && !isGenericVgsName(norm) && !isVbusName(norm)) return 75;
      return 0;
    }

    case 'vlds': {
      if (isBusToHsVdsName(compact)) return 0;
      if (
        isHsToLsVdsName(compact) ||
        /v\((?:l_?d|d_?l|ls_?d|low_?d|ld\d*)[,;\-:/](?:l_?s|s_?l|ls_?s|low_?s|ls\d*)\)/.test(compact)
      ) {
        return 125;
      }
      if (/(?:^|[^a-z0-9])(vlds|v_lds|vds_?l|vds_?ls|vds_?low|vdsl|ls_?vds|low_?vds)(?:$|[^a-z0-9])/.test(compact)) {
        return 115;
      }
      if (/^v\((?:h_?s|sw|mid|l_?d|ls_?d|low_?d|ld\d*)\)$/.test(compact)) {
        return 110;
      }
      if (isLo && (isGenericVdsName(norm) || /drain|ds/.test(compact))) return 105;
      return 0;
    }

    case 'ihds': {
      if (isLo) return 0;
      if (
        hasUppercaseI &&
        /(?:^|[^a-z0-9])(ihds|i_hds|ids_?h|ids_?hs|ids_?high|idsh|id_?h|id_?hs|hs_?ids|high_?ids)(?:$|[^a-z0-9])/.test(
          compact
        )
      ) {
        return 125;
      }
      if (hasUppercaseI && isHi && (/i\(|id|ids|drain|mos|sw/.test(compact))) return 115;
      if (
        /(?:^|[^a-z0-9])(ihds|i_hds|ids_?h|ids_?hs|ids_?high|idsh|hs_?ids|high_?ids)(?:$|[^a-z0-9])/.test(compact)
      ) {
        return 105;
      }
      if (isPhaseOrLoadCurrentName(norm)) return 0;
      if (
        hasUppercaseI &&
        (/I[ds]\s*\(\s*[MQXU]\s*1\b/i.test(rawName) || /Ix\s*\(\s*[MQXU]\s*1\s*:[DdSs]\s*\)/i.test(rawName))
      ) {
        return 102;
      }
      if (
        hasUppercaseI &&
        (/(?:^|[^A-Za-z])I(?:ds|_ds|d|_d|drain|mos|sw)(?:$|[^A-Za-z])/.test(rawName) ||
          /I[ds]\s*\(|Ix\s*\([^)]*:[DdSs]\)/.test(rawName))
      ) {
        return 98;
      }
      if (hasUppercaseI && /I\s*\(/.test(rawName)) return 88;
      if (hasUppercaseI) return 75;
      if (/(?:^|[^a-z0-9])(i_?ds|ids|idrain|i_?mos)(?:$|[^a-z0-9])/.test(compact)) return 45;
      return 0;
    }

    case 'ilds': {
      if (isHi) return 0;
      if (
        hasUppercaseI &&
        /(?:^|[^a-z0-9])(ilds|i_lds|ids_?l|ids_?ls|ids_?low|idsl|id_?l|id_?ls|ls_?ids|low_?ids)(?:$|[^a-z0-9])/.test(
          compact
        )
      ) {
        return 125;
      }
      if (hasUppercaseI && isLo && (/i\(|id|ids|drain|mos|sw/.test(compact))) return 115;
      if (
        /(?:^|[^a-z0-9])(ilds|i_lds|ids_?l|ids_?ls|ids_?low|idsl|ls_?ids|low_?ids)(?:$|[^a-z0-9])/.test(compact)
      ) {
        return 105;
      }
      if (
        hasUppercaseI &&
        !isPhaseOrLoadCurrentName(norm) &&
        (/I[ds]\s*\(\s*[MQXU]\s*2\b/i.test(rawName) || /Ix\s*\(\s*[MQXU]\s*2\s*:[DdSs]\s*\)/i.test(rawName))
      ) {
        return 102;
      }
      return 0;
    }

    case 'vbus': {
      if (/v\((?:v?bus|v?dc|dc_?link|v?in|v?bat)\)/.test(compact)) return 110;
      if (/(?:^|[^a-z0-9])(v_?bus|vbus|v_?dc|vdc|dc_?link)(?:$|[^a-z0-9])/.test(compact)) return 100;
      if (/(?:^|[^a-z0-9])(v_?in|v_?bat|vbat|v_?sup)(?:$|[^a-z0-9])/.test(compact)) return 80;
      return 0;
    }

    case 'iload': {
      if (isHi || isLo) return 0;
      if (/(?:^|[^a-z0-9])(i_?load|iload|i_?out|iout|i_?ind|i_?ph|iphase)(?:$|[^a-z0-9])|i\(l_?load\)/.test(compact)) {
        return hasUppercaseI ? 110 : 85;
      }
      if (/i\(l\d*\)/.test(compact)) return hasUppercaseI ? 90 : 65;
      return 0;
    }

    case 'ia': {
      const matchA =
        /(?:^|[^a-z0-9])(i_?a|i_?u|phase_?[au]|i_?ph_?[au])(?:$|[^a-z0-9])|i\((?:l_?)?[au]\)|i\([^)]*(?:rs|shunt)_?[au]\)/.test(compact);
      if (matchA) return hasUppercaseI ? 105 : 75;
      return 0;
    }

    case 'ib': {
      const matchB =
        /(?:^|[^a-z0-9])(i_?b|i_?v|phase_?[bv]|i_?ph_?[bv])(?:$|[^a-z0-9])|i\((?:l_?)?[bv]\)|i\([^)]*(?:rs|shunt)_?[bv]\)/.test(compact);
      if (matchB) return hasUppercaseI ? 105 : 75;
      return 0;
    }

    case 'ic': {
      const matchC =
        /(?:^|[^a-z0-9])(i_?c|i_?w|phase_?[cw]|i_?ph_?[cw])(?:$|[^a-z0-9])|i\((?:l_?)?[cw]\)|i\([^)]*(?:rs|shunt)_?[cw]\)/.test(compact);
      if (matchC) return hasUppercaseI ? 105 : 75;
      return 0;
    }

    case 'hall1': {
      if (/(?:^|[^a-z0-9])(hall_?[1au]|h_?[1au]|hu|ha)(?:$|[^a-z0-9])|v\(hall_?[1au]\)/.test(compact)) return 110;
      return 0;
    }

    case 'hall2': {
      if (/(?:^|[^a-z0-9])(hall_?[2bv]|h_?[2bv]|hv|hb)(?:$|[^a-z0-9])|v\(hall_?[2bv]\)/.test(compact)) return 110;
      return 0;
    }

    case 'hall3': {
      if (/(?:^|[^a-z0-9])(hall_?[3cw]|h_?[3cw]|hw|hc)(?:$|[^a-z0-9])|v\(hall_?[3cw]\)/.test(compact)) return 110;
      return 0;
    }

    case 'rotor_angle': {
      if (
        /(?:^|[^a-z0-9])(theta_?e|theta|elec_?ang(?:le)?|rotor_?ang(?:le)?|ang(?:le)?_?e|pos_?e|phi_?e)(?:$|[^a-z0-9])|θe|θ|电角度/.test(
          compact
        )
      ) {
        return 115;
      }
      if (classifyPhysicalUnit(ch.unit) === 'angle') return 80;
      return 0;
    }

    case 'temp': {
      if (/(?:^|[^a-z0-9])(t_?j|tj|t_?mos|t_?sep|temp|t_?pcb|t_?pad|t_?case|ntc|tc)(?:$|[^a-z0-9])/.test(compact)) {
        return 100;
      }
      return 50;
    }

    case 'power': {
      if (/p_?mos|p_?loss|p_?sw|p_?cond|p_?tot|p_?si|power|pwr|^p(?:_|\(|\[|$)/.test(compact)) return 100;
      return 50;
    }

    case 'duty_a':
      return /(?:duty|pwm)[_-]*(?:a|u)(?:$|[_(\[])|^d_?(?:a|u)(?:$|[_(\[])/.test(compact) ? 100 : 0;
    case 'duty_b':
      return /(?:duty|pwm)[_-]*(?:b|v)(?:$|[_(\[])|^d_?(?:b|v)(?:$|[_(\[])/.test(compact) ? 100 : 0;
    case 'duty_c':
      return /(?:duty|pwm)[_-]*(?:c|w)(?:$|[_(\[])|^d_?(?:c|w)(?:$|[_(\[])/.test(compact) ? 100 : 0;
  }
}

/**
 * Picks the best matching channel for a role strictly from unit-compatible candidates.
 * Accepts both canonical (`vhgs`/`vlgs`/...) and legacy (`vgs`/`vds`/`ids`) role keys.
 */
export function matchBestChannelForRole(
  channels: WaveformChannel[],
  role: ThermalChannelRole,
  options?: { excludeIds?: string[]; allowAnyCompatibleFallback?: boolean }
): WaveformChannel | null {
  const canonical = normalizeChannelRole(role);
  const requiredUnit = ROLE_REQUIRED_UNIT[canonical];
  const excludeSet = new Set(options?.excludeIds ?? []);
  const eligible = filterChannelsByPhysicalUnit(channels, requiredUnit).filter((ch) => !excludeSet.has(ch.id));
  if (eligible.length === 0) return null;

  let bestCh: WaveformChannel | null = null;
  let bestScore = -1;
  for (const ch of eligible) {
    const score = scoreChannelForRole(ch, canonical);
    if (score > bestScore) {
      bestScore = score;
      bestCh = ch;
    }
  }

  if (bestScore > 0) return bestCh;
  if (options?.allowAnyCompatibleFallback) return eligible[0];
  return null;
}

/**
 * Auto-populates a complete GlobalChannelMapState from the current oscilloscope channels,
 * preventing duplicate assignment across high/low-side pairs and inferring default topology.
 */
export function autoMatchGlobalChannelMap(
  channels: WaveformChannel[],
  prev?: Partial<GlobalChannelMapState> | null
): GlobalChannelMapState {
  const validIds = new Set(channels.map((c) => c.id));
  const keepIfValid = (id: string | undefined, unit: PhysicalUnitKind): string => {
    if (!id || !validIds.has(id)) return '';
    const ch = channels.find((c) => c.id === id);
    return ch && isChannelUnitCompatible(ch, unit) ? id : '';
  };

  const usedVolt = new Set<string>();
  const usedCurr = new Set<string>();
  const usedHall = new Set<string>();

  const pick = (
    role: CanonicalThermalChannelRole,
    prevId: string | undefined,
    usedSet?: Set<string>,
    allowFallback = false
  ): string => {
    const kept = keepIfValid(prevId, ROLE_REQUIRED_UNIT[role]);
    if (kept && (!usedSet || !usedSet.has(kept))) {
      usedSet?.add(kept);
      return kept;
    }
    const excludeIds = usedSet ? Array.from(usedSet) : undefined;
    const matched = matchBestChannelForRole(channels, role, {
      excludeIds,
      allowAnyCompatibleFallback: allowFallback,
    });
    if (matched) {
      usedSet?.add(matched.id);
      return matched.id;
    }
    return '';
  };

  // Match explicit high/low gate & drain-source channels first so V(Hg,Hs)/V(Lg,Ls) lock cleanly
  const vhgs = pick('vhgs', prev?.vhgs, usedVolt, false);
  const vlgs = pick('vlgs', prev?.vlgs, usedVolt, false);
  const vhds = pick('vhds', prev?.vhds, usedVolt, false);
  const vlds = pick('vlds', prev?.vlds, usedVolt, false);
  const vbus = pick('vbus', prev?.vbus, usedVolt, false);

  const ihds = pick('ihds', prev?.ihds, usedCurr, false);
  const ilds = pick('ilds', prev?.ilds, usedCurr, false);
  const ia = pick('ia', prev?.ia, usedCurr, false);
  const ib = pick('ib', prev?.ib, usedCurr, false);
  const ic = pick('ic', prev?.ic, usedCurr, false);
  const iload = pick('iload', prev?.iload, usedCurr, false);

  const hall1 = pick('hall1', prev?.hall1, usedHall, false);
  const hall2 = pick('hall2', prev?.hall2, usedHall, false);
  const hall3 = pick('hall3', prev?.hall3, usedHall, false);
  const rotor_angle = pick('rotor_angle', prev?.rotor_angle, undefined, false);
  const temp = pick('temp', prev?.temp, undefined, true);
  const power = pick('power', prev?.power, undefined, true);

  const map: GlobalChannelMapState = {
    topology: prev?.topology ?? 'high_side',
    vhgs,
    vhds,
    ihds,
    vlgs,
    vlds,
    ilds,
    vbus,
    iload,
    ia,
    ib,
    ic,
    hall1,
    hall2,
    hall3,
    rotor_angle,
    temp,
    power,
  };

  // Re-infer topology when no explicit previous topology or when current topology has no channels mapped
  const hasHigh = Boolean(vhgs || vhds || ihds);
  const hasLow = Boolean(vlgs || vlds || ilds);
  if (!prev?.topology) {
    map.topology = inferTopologyFromChannelMap(map);
  } else if (prev.topology === 'high_side' && !hasHigh && hasLow) {
    map.topology = 'low_side';
  } else if (prev.topology === 'low_side' && !hasLow && hasHigh) {
    map.topology = 'high_side';
  } else if (prev.topology === 'half_bridge' && !(hasHigh && hasLow)) {
    map.topology = inferTopologyFromChannelMap(map);
  } else if (hasHigh && hasLow && !prev.vlgs && !prev.vlds && !prev.ilds) {
    // Newly detected low-side channels on fresh import -> auto promote to half-bridge
    map.topology = 'half_bridge';
  }

  return map;
}
