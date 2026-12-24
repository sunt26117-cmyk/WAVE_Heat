import type {
  AutomotivePreset,
  BoundedParam,
  BridgeSide,
  MosfetDevice,
  OperatingConfig,
  SideGateDriveParams,
  TopologyType,
} from './types';

export function isBridgeTopology(topology: TopologyType): boolean {
  return topology === 'HALF_BRIDGE_SYNC' || topology === 'THREE_PHASE_SVPWM';
}

export function extractHighSideGateDrive(cfg: OperatingConfig): SideGateDriveParams {
  return {
    iSourceMa: { ...cfg.iSourceMa },
    iSinkMa: { ...cfg.iSinkMa },
    rgExtCC: { ...cfg.rgExtCC },
    rPdCC: { ...cfg.rPdCC },
    rgOn: { ...cfg.rgOn },
    rgOff: { ...cfg.rgOff },
    rDrvOn: { ...cfg.rDrvOn },
    rDrvOff: { ...cfg.rDrvOff },
  };
}

export function resolveSideGateDrive(
  cfg: OperatingConfig,
  side: BridgeSide,
): SideGateDriveParams {
  if (side === 'LOW_SIDE' && isBridgeTopology(cfg.topology) && cfg.lowSideGateDrive) {
    return cfg.lowSideGateDrive;
  }
  return {
    iSourceMa: cfg.iSourceMa,
    iSinkMa: cfg.iSinkMa,
    rgExtCC: cfg.rgExtCC,
    rPdCC: cfg.rPdCC,
    rgOn: cfg.rgOn,
    rgOff: cfg.rgOff,
    rDrvOn: cfg.rDrvOn,
    rDrvOff: cfg.rDrvOff,
  };
}

function boundedEqual(a: BoundedParam, b: BoundedParam): boolean {
  return (
    Math.abs(a.min - b.min) <= 1e-9 &&
    Math.abs(a.typ - b.typ) <= 1e-9 &&
    Math.abs(a.max - b.max) <= 1e-9
  );
}

/**
 * Returns true when half-bridge or 3-phase topology has distinct HS and LS gate-drive parameters
 * in the active driveMode (CC or VR).
 */
export function hasAsymmetricBridgeGateDrive(cfg: OperatingConfig): boolean {
  if (!isBridgeTopology(cfg.topology) || !cfg.lowSideGateDrive) return false;
  const ls = cfg.lowSideGateDrive;
  if (cfg.driveMode === 'CC') {
    return !(
      boundedEqual(cfg.iSourceMa, ls.iSourceMa) &&
      boundedEqual(cfg.iSinkMa, ls.iSinkMa) &&
      boundedEqual(cfg.rgExtCC, ls.rgExtCC) &&
      boundedEqual(cfg.rPdCC, ls.rPdCC)
    );
  }
  return !(
    boundedEqual(cfg.rgOn, ls.rgOn) &&
    boundedEqual(cfg.rgOff, ls.rgOff) &&
    boundedEqual(cfg.rDrvOn, ls.rDrvOn) &&
    boundedEqual(cfg.rDrvOff, ls.rDrvOff)
  );
}

/**
 * 按典型值与精度百分比 (±%) 生成三值参数，自动规整小数位
 */
export function makeTolParam(
  typ: number,
  tolPct: number,
  clampMin = 0,
  clampMax = Infinity,
): BoundedParam {
  const safeTyp = Math.min(clampMax, Math.max(clampMin, typ));
  const safeTol = Math.max(0, tolPct);
  const delta = Math.abs(safeTyp) * (safeTol / 100);
  const round4 = (v: number) => Math.round(v * 10000) / 10000;
  return {
    min: round4(Math.min(clampMax, Math.max(clampMin, safeTyp - delta))),
    typ: round4(safeTyp),
    max: round4(Math.min(clampMax, Math.max(clampMin, safeTyp + delta))),
    tolPct: round4(safeTol),
    autoFromTol: true,
  };
}

/**
 * 手动指定非对称 Min / Typ / Max 参数
 */
export function makeManualParam(
  min: number,
  typ: number,
  max: number,
): BoundedParam {
  const round4 = (v: number) => Math.round(v * 10000) / 10000;
  const rawTol =
    min < 0 || Math.abs(typ) <= 1e-9
      ? 0
      : (Math.max(Math.abs(max - typ), Math.abs(typ - min)) / Math.abs(typ)) * 100;
  const approxTol = Math.min(100, Math.round(rawTol * 10) / 10);
  return {
    min: round4(min),
    typ: round4(typ),
    max: round4(max),
    tolPct: approxTol,
    autoFromTol: false,
  };
}

export const AI_EXTRACTION_PROMPT = `你是一名资深汽车电子硬件工程师。请从我提供的 MOSFET PDF 规格书中提取关键电性参数，严格输出为下方 JSON 格式（只输出合法 JSON 代码块，不要输出额外解释）。

【强制防幻觉规则】
1. 规格书中未给出的数值（尤其是 min 或 max）必须严格填 null，严禁猜测或自行乘系数！
2. 严禁修改字段名，所有数值必须严格换算为字段名后缀指定的物理单位（V、A、mOhm、Ohm、nC、pF、ns、mV_C）。
3. rds_on_table 必须提取所有给出的 Vgs 档位（如 10V、4.5V、6V 等）及对应的测试电流 id_test_A、测试结温 tj_test_C（如 25°C 或 125°C）与 min/typ/max。
4. rds_temp_curve 请从规格书 "Normalized On-Resistance vs. Junction Temperature" 曲线图中读取 25°C、75/85°C、125°C、150°C、175°C 的归一化倍数 k_norm；若无此图请填空数组 []。
5. dynamic_params.test_cond 必须填写 Qg/Qgd/Qgs 对应的测试条件 Vds、Id、Vgs；body_diode.test_cond 必须填写 If、di/dt、Vr；若规格书给了 Coss 与 Qoss 请分别如实填写（不要混填）。
6. PMOS 规则：若为 P 沟道器件，channel_type 必须填 "P-Channel"；规格书中的负号（如 -40V、-10V、-1.5V）可直接保留或取正幅值，导入器会自动按幅值规范化；若 PMOS 仅用于防反接/常通直通，未给出的动态开关参数可安全填 null。请同时提取额定绝对最大栅源电压 vgs_max_V（如 16 或 20）。
7. 将所有未在规格书中找到而填 null 的字段路径列出在 extraction_audit.missing_fields 中。

8. dynamic_params.switching_curves 仅录入图中可读的典型点。crss_pF、coss_pF、ciss_pF 均为 [[Vds(V),电容(pF)], ...]，按对数坐标实际刻度读取，低压拐点加密，尽量覆盖零压至测试电压及应用电压。qoss_test_V 填 Qoss 的实际测试电压。
9. transfer 按相同 Vds 的转移特性逐温度提取，格式 [{"tj_C":25,"points":[[Id(A),Vgs(V)], ...]}]。包含 25°C、尽量接近零电流的起点及测试电流。pre_miller_nC 为测试条件下米勒平台前的 [[Vgs(V),Qg(nC)], ...]，不含平台水平段。各曲线至少两点，横坐标递增，转移和电荷曲线纵坐标递增。无图或看不清时填 []，请在 notes 记录读图条件，严禁虚构曲线。
10. 读取 Fig.10 的温度阈值曲线或同类图，填入 vth_vs_tj，每行格式为 { "tj_C":25, "min":2.4, "typ":3, "max":3.6 }。各温度按原图提取，注明估读。Fig.13 的各 Vds 曲线分组记录在 gate_charge_sets，包含 tj_C、id_A、vds_V、plateau_V、points、qgd_nC。原图横轴是 Qg，输出点序为 [Vgs_V,Qg_nC]，仅包含至平台起点的上升段。平台横向宽度可估读为 qgd_nC，无法分辨时填 null。Fig.14 仅作定义。读图值与表格值分别保留，在 extraction_audit.notes 记录图号、条件及估读范围。无可靠曲线填 []。

【目标 JSON 模板】
{
  "schema_version": "2.0.0",
  "meta": {
    "part_number": "型号",
    "manufacturer": "厂商",
    "package": "封装",
    "channel_type": "N-Channel",
    "vds_max_V": 40,
    "vgs_max_V": 20,
    "id_max_25C_A": 120,
    "aec_q101": true
  },
  "static_params": {
    "rds_on_table": [
      { "vgs_V": 10.0, "id_test_A": 60, "tj_test_C": 25, "min_mOhm": null, "typ_mOhm": 1.15, "max_mOhm": 1.40 },
      { "vgs_V": 4.5,  "id_test_A": 60, "tj_test_C": 25, "min_mOhm": null, "typ_mOhm": 1.65, "max_mOhm": 2.10 }
    ],
    "rds_temp_curve": [
      { "tj_C": 25, "k_norm": 1.00 },
      { "tj_C": 85, "k_norm": 1.26 },
      { "tj_C": 125, "k_norm": 1.48 },
      { "tj_C": 150, "k_norm": 1.63 },
      { "tj_C": 175, "k_norm": 1.80 }
    ],
    "vgs_th_V": { "min": 1.2, "typ": 1.7, "max": 2.2 },
    "vgs_th_temp_coeff_mV_C": -4.5,
    "vgs_plateau_V": { "min": null, "typ": 2.8, "max": null },
    "rg_int_Ohm": { "min": null, "typ": 1.8, "max": 2.7 }
  },
  "dynamic_params": {
    "test_cond": { "vds_V": 20, "id_A": 60, "vgs_V": 10 },
    "qg_total_nC": { "min": null, "typ": 68, "max": 90 },
    "qgs_nC":      { "min": null, "typ": 18, "max": null },
    "switching_curves": {
      "crss_pF": [], "coss_pF": [], "ciss_pF": [],
      "qoss_test_V": null, "transfer": [], "pre_miller_nC": [],
      "vth_vs_tj": [], "gate_charge_sets": []
    },
    "qgs2_nC":     { "min": null, "typ": 7.5, "max": null },
    "qgd_nC":      { "min": null, "typ": 14, "max": 21 },
    "qoss_nC":     { "min": null, "typ": 52, "max": null },
    "ciss_pF":     { "min": null, "typ": 4800, "max": 6400 },
    "coss_pF":     { "min": null, "typ": 1200, "max": 1600 },
    "crss_pF":     { "min": null, "typ": 95,   "max": 145 },
    "td_on_ns":    { "min": null, "typ": 12,   "max": 20 },
    "td_off_ns":   { "min": null, "typ": 38,   "max": 58 }
  },
  "body_diode": {
    "test_cond": { "if_A": 60, "didt_A_us": 100, "vr_V": 20 },
    "vsd_V": { "min": null, "typ": 0.85, "max": 1.10 },
    "vsd_temp_coeff_mV_C": -1.8,
    "trr_ns": { "min": null, "typ": 42, "max": null },
    "qrr_nC": { "min": null, "typ": 48, "max": null }
  },
  "extraction_audit": {
    "source_pdf_name": "datasheet.pdf",
    "missing_fields": [],
    "notes": "补充说明"
  }
}`;

export const DEFAULT_CONFIG: OperatingConfig = {
  topology: 'THREE_PHASE_SVPWM',
  bridgeSide: 'HIGH_SIDE',
  fswKhz: 20,
  vbus: makeManualParam(9.0, 13.5, 16.0),
  vdsDeratingFactor: 0.8,
  iload: makeTolParam(40, 5, 0),
  dutyPct: makeTolParam(50, 5, 0, 100),
  parallelCount: 1,
  parallelImbalance: 1.1,
  parallelGateDriveMode: 'SHARED_DRIVER',
  singleSwitchLoadType: 'INDUCTIVE',
  loadRMilliohm: 300,
  loadLUh: 50,
  singleSwitchHasQrr: false,
  tdeadNs: makeTolParam(500, 20, 0),
  driveMode: 'CC',
  vgsDriveMode: 'MANUAL',
  vgs: makeTolParam(10, 5, 1),
  vgsClampZener: makeTolParam(10, 5, 1, 30),
  vgsClampDropV: 0.3,
  vgsClampDivider: 1.0,
  iSourceMa: makeTolParam(150, 15, 0),
  iSinkMa: makeTolParam(250, 15, 0),
  rgExtCC: makeTolParam(4.7, 5, 0),
  rPdCC: makeTolParam(1.5, 10, 0),
  rgOn: makeTolParam(10, 5, 0),
  rgOff: makeTolParam(4.7, 5, 0),
  rDrvOn: makeTolParam(5, 15, 0),
  rDrvOff: makeTolParam(2.5, 15, 0),
  tj: makeManualParam(-40, 25, 150),
  maxFallback: 1.3,
  minFallback: 0.7,
  qrrHotFactor: 1.2,
};

/**
 * 兼容旧版单值 localStorage/JSON 配置并自动迁移至三值 BoundedParam 结构
 */
export function normalizeOperatingConfig(raw: unknown): OperatingConfig {
  if (!raw || typeof raw !== 'object') return structuredClone(DEFAULT_CONFIG);
  const r = raw as Record<string, unknown>;

  const isBounded = (v: unknown): v is BoundedParam =>
    !!v &&
    typeof v === 'object' &&
    typeof (v as BoundedParam).min === 'number' &&
    typeof (v as BoundedParam).typ === 'number' &&
    typeof (v as BoundedParam).max === 'number';

  const pickBounded = (
    key: keyof OperatingConfig,
    fallback: BoundedParam,
    legacyTyp?: number,
    legacyTolPct?: number,
    legacyMin?: number,
    legacyMax?: number,
  ): BoundedParam => {
    const val = r[key];
    if (isBounded(val)) {
      return {
        min: Number.isFinite(val.min) ? val.min : fallback.min,
        typ: Number.isFinite(val.typ) ? val.typ : fallback.typ,
        max: Number.isFinite(val.max) ? val.max : fallback.max,
        tolPct: Number.isFinite(val.tolPct) ? val.tolPct : fallback.tolPct,
        autoFromTol: Boolean(val.autoFromTol),
      };
    }
    if (typeof legacyMin === 'number' && typeof legacyTyp === 'number' && typeof legacyMax === 'number') {
      return makeManualParam(legacyMin, legacyTyp, legacyMax);
    }
    if (typeof legacyTyp === 'number') {
      return makeTolParam(legacyTyp, legacyTolPct ?? fallback.tolPct);
    }
    return { ...fallback };
  };

  const num = (v: unknown, fb: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fb);
  const vgsTol = num(r.vgsTolPct, 5);
  const igTol = num(r.igTolPct, 15);
  const rgTol = num(r.rgTolPct, 5);

  return {
    dynoModulation: (() => {
      const m=r.dynoModulation as OperatingConfig['dynoModulation'];
      return m && Number.isFinite(m.normalizedDepth) && Number.isFinite(m.phaseOffsetDeg) &&
        (m.mode==='SVPWM'||m.mode==='DPWM1') ? m : undefined;
    })(),
    topology: (r.topology as OperatingConfig['topology']) || DEFAULT_CONFIG.topology,
    bridgeSide: (r.bridgeSide as OperatingConfig['bridgeSide']) || DEFAULT_CONFIG.bridgeSide,
    fswKhz: num(r.fswKhz, DEFAULT_CONFIG.fswKhz),
    vbus: pickBounded(
      'vbus',
      DEFAULT_CONFIG.vbus,
      typeof r.vbusTyp === 'number' ? r.vbusTyp : undefined,
      undefined,
      typeof r.vbusTyp === 'number' ? Math.min(9.0, r.vbusTyp) : undefined,
      typeof r.vbusMax === 'number' ? r.vbusMax : undefined,
    ),
    vdsDeratingFactor: num(r.vdsDeratingFactor, DEFAULT_CONFIG.vdsDeratingFactor),
    iload: pickBounded(
      'iload',
      DEFAULT_CONFIG.iload,
      typeof r.iload === 'number' ? r.iload : undefined,
      5,
    ),
    dutyPct: pickBounded(
      'dutyPct',
      DEFAULT_CONFIG.dutyPct,
      typeof r.dutyPct === 'number' ? r.dutyPct : undefined,
      5,
    ),
    parallelCount: Math.max(1, Math.min(8, Math.round(num(r.parallelCount, DEFAULT_CONFIG.parallelCount)))),
    parallelImbalance: num(r.parallelImbalance, DEFAULT_CONFIG.parallelImbalance),
    parallelGateDriveMode:
      r.parallelGateDriveMode === 'PER_MOS_INDEPENDENT' ? 'PER_MOS_INDEPENDENT' : 'SHARED_DRIVER',
    singleSwitchLoadType:
      r.singleSwitchLoadType === 'RL' ? 'RL' : r.singleSwitchLoadType === 'RESISTIVE' ? 'RESISTIVE' : 'INDUCTIVE',
    loadRMilliohm: num(r.loadRMilliohm, DEFAULT_CONFIG.loadRMilliohm),
    loadLUh: num(r.loadLUh, DEFAULT_CONFIG.loadLUh),
    singleSwitchHasQrr:
      typeof r.singleSwitchHasQrr === 'boolean'
        ? r.singleSwitchHasQrr
        : DEFAULT_CONFIG.singleSwitchHasQrr,
    tdeadNs: pickBounded(
      'tdeadNs',
      DEFAULT_CONFIG.tdeadNs,
      typeof r.tdeadTypNs === 'number' ? r.tdeadTypNs : undefined,
      undefined,
      typeof r.tdeadMinNs === 'number' ? r.tdeadMinNs : undefined,
      typeof r.tdeadMaxNs === 'number' ? r.tdeadMaxNs : undefined,
    ),
    driveMode: (r.driveMode as OperatingConfig['driveMode']) || DEFAULT_CONFIG.driveMode,
    vgsDriveMode: r.vgsDriveMode === 'VBUS_CLAMP' ? 'VBUS_CLAMP' : 'MANUAL',
    vgs: pickBounded(
      'vgs',
      DEFAULT_CONFIG.vgs,
      typeof r.vgs === 'number' ? r.vgs : undefined,
      vgsTol,
    ),
    vgsClampZener: pickBounded(
      'vgsClampZener',
      DEFAULT_CONFIG.vgsClampZener!,
    ),
    vgsClampDropV: Math.max(0, num(r.vgsClampDropV, DEFAULT_CONFIG.vgsClampDropV ?? 0.3)),
    vgsClampDivider: Math.min(1, Math.max(0.05, num(r.vgsClampDivider, DEFAULT_CONFIG.vgsClampDivider ?? 1.0))),
    iSourceMa: pickBounded(
      'iSourceMa',
      DEFAULT_CONFIG.iSourceMa,
      typeof r.iSourceMa === 'number' ? r.iSourceMa : undefined,
      igTol,
    ),
    iSinkMa: pickBounded(
      'iSinkMa',
      DEFAULT_CONFIG.iSinkMa,
      typeof r.iSinkMa === 'number' ? r.iSinkMa : undefined,
      igTol,
    ),
    rgExtCC: pickBounded(
      'rgExtCC',
      DEFAULT_CONFIG.rgExtCC,
      typeof r.rgExtCC === 'number' ? r.rgExtCC : undefined,
      rgTol,
    ),
    rPdCC: pickBounded(
      'rPdCC',
      DEFAULT_CONFIG.rPdCC,
      typeof r.rPdCC === 'number' ? r.rPdCC : undefined,
      rgTol,
    ),
    rgOn: pickBounded(
      'rgOn',
      DEFAULT_CONFIG.rgOn,
      typeof r.rgOn === 'number' ? r.rgOn : undefined,
      rgTol,
    ),
    rgOff: pickBounded(
      'rgOff',
      DEFAULT_CONFIG.rgOff,
      typeof r.rgOff === 'number' ? r.rgOff : undefined,
      rgTol,
    ),
    rDrvOn: pickBounded(
      'rDrvOn',
      DEFAULT_CONFIG.rDrvOn,
      typeof r.rDrvOn === 'number' ? r.rDrvOn : undefined,
      rgTol,
    ),
    rDrvOff: pickBounded(
      'rDrvOff',
      DEFAULT_CONFIG.rDrvOff,
      typeof r.rDrvOff === 'number' ? r.rDrvOff : undefined,
      rgTol,
    ),
    lowSideGateDrive: (() => {
      const rawLs = r.lowSideGateDrive;
      if (!rawLs || typeof rawLs !== 'object') return undefined;
      const lsObj = rawLs as Record<string, unknown>;
      const pickLs = (k: keyof SideGateDriveParams, hsFb: BoundedParam): BoundedParam => {
        const val = lsObj[k];
        if (isBounded(val)) {
          return {
            min: Number.isFinite(val.min) ? val.min : hsFb.min,
            typ: Number.isFinite(val.typ) ? val.typ : hsFb.typ,
            max: Number.isFinite(val.max) ? val.max : hsFb.max,
            tolPct: Number.isFinite(val.tolPct) ? val.tolPct : hsFb.tolPct,
            autoFromTol: Boolean(val.autoFromTol),
          };
        }
        return { ...hsFb };
      };
      const hsISource = pickBounded('iSourceMa', DEFAULT_CONFIG.iSourceMa, typeof r.iSourceMa === 'number' ? r.iSourceMa : undefined, igTol);
      const hsISink = pickBounded('iSinkMa', DEFAULT_CONFIG.iSinkMa, typeof r.iSinkMa === 'number' ? r.iSinkMa : undefined, igTol);
      const hsRgExt = pickBounded('rgExtCC', DEFAULT_CONFIG.rgExtCC, typeof r.rgExtCC === 'number' ? r.rgExtCC : undefined, rgTol);
      const hsRPd = pickBounded('rPdCC', DEFAULT_CONFIG.rPdCC, typeof r.rPdCC === 'number' ? r.rPdCC : undefined, rgTol);
      const hsRgOn = pickBounded('rgOn', DEFAULT_CONFIG.rgOn, typeof r.rgOn === 'number' ? r.rgOn : undefined, rgTol);
      const hsRgOff = pickBounded('rgOff', DEFAULT_CONFIG.rgOff, typeof r.rgOff === 'number' ? r.rgOff : undefined, rgTol);
      const hsRDrvOn = pickBounded('rDrvOn', DEFAULT_CONFIG.rDrvOn, typeof r.rDrvOn === 'number' ? r.rDrvOn : undefined, rgTol);
      const hsRDrvOff = pickBounded('rDrvOff', DEFAULT_CONFIG.rDrvOff, typeof r.rDrvOff === 'number' ? r.rDrvOff : undefined, rgTol);
      return {
        iSourceMa: pickLs('iSourceMa', hsISource),
        iSinkMa: pickLs('iSinkMa', hsISink),
        rgExtCC: pickLs('rgExtCC', hsRgExt),
        rPdCC: pickLs('rPdCC', hsRPd),
        rgOn: pickLs('rgOn', hsRgOn),
        rgOff: pickLs('rgOff', hsRgOff),
        rDrvOn: pickLs('rDrvOn', hsRDrvOn),
        rDrvOff: pickLs('rDrvOff', hsRDrvOff),
      };
    })(),
    tj: pickBounded(
      'tj',
      DEFAULT_CONFIG.tj,
      typeof r.tjTyp === 'number' ? r.tjTyp : undefined,
      undefined,
      -40,
      typeof r.tjMax === 'number' ? r.tjMax : undefined,
    ),
    maxFallback: num(r.maxFallback, DEFAULT_CONFIG.maxFallback),
    minFallback: num(r.minFallback, DEFAULT_CONFIG.minFallback),
    qrrHotFactor: num(r.qrrHotFactor, DEFAULT_CONFIG.qrrHotFactor),
  };
}

export const AUTOMOTIVE_PRESETS: AutomotivePreset[] = [
  {
    id: 'bldc_12v',
    name: '12V 三相 BLDC 驱动',
    shortDesc: '水泵 / 油泵 / 冷却风扇 / EPS · SVPWM 20kHz · 智能预驱恒流',
    config: {
      topology: 'THREE_PHASE_SVPWM',
      fswKhz: 20,
      vbus: makeManualParam(9.0, 13.5, 16.0),
      vdsDeratingFactor: 0.8,
      iload: makeTolParam(40, 5, 0),
      parallelCount: 1,
      tdeadNs: makeTolParam(500, 20, 0),
      driveMode: 'CC',
      vgs: makeTolParam(10, 5, 1),
      iSourceMa: makeTolParam(150, 15, 0),
      iSinkMa: makeTolParam(250, 15, 0),
      rgExtCC: makeTolParam(4.7, 5, 0),
      rPdCC: makeTolParam(1.5, 10, 0),
      tj: makeManualParam(-40, 25, 150),
    },
    sweep: { start: 5, end: 80, step: 5 },
  },
  {
    id: 'hbridge_12v',
    name: '12V H桥有刷/执行器',
    shortDesc: '尾门 / 座椅 / 电子节气门 / EGR · 同步半桥 20kHz · 电阻驱动',
    config: {
      topology: 'HALF_BRIDGE_SYNC',
      singleSwitchLoadType: 'INDUCTIVE',
      bridgeSide: 'HIGH_SIDE',
      fswKhz: 20,
      vbus: makeManualParam(9.0, 13.5, 16.0),
      vdsDeratingFactor: 0.8,
      iload: makeTolParam(25, 5, 0),
      dutyPct: makeTolParam(65, 5, 0, 100),
      parallelCount: 1,
      tdeadNs: makeTolParam(400, 25, 0),
      driveMode: 'VR',
      vgs: makeTolParam(10, 5, 1),
      rgOn: makeTolParam(10, 5, 0),
      rgOff: makeTolParam(4.7, 5, 0),
      rDrvOn: makeTolParam(5, 15, 0),
      rDrvOff: makeTolParam(2.5, 15, 0),
      tj: makeManualParam(-40, 25, 150),
    },
    sweep: { start: 5, end: 50, step: 5 },
  },
  {
    id: 'solenoid_pwm',
    name: '12V 电磁阀/单管 PWM',
    shortDesc: '比例电磁阀 / 加热膜 / 鼓风机 · 单管硬开关 2kHz · 逻辑电平',
    config: {
      topology: 'SINGLE_SWITCH',
      fswKhz: 2,
      vbus: makeManualParam(9.0, 13.5, 16.0),
      vdsDeratingFactor: 0.8,
      iload: makeTolParam(15, 8, 0),
      dutyPct: makeTolParam(80, 5, 0, 100),
      parallelCount: 1,
      singleSwitchLoadType: 'INDUCTIVE',
      singleSwitchHasQrr: false,
      driveMode: 'VR',
      vgs: makeTolParam(5.0, 5, 1),
      rgOn: makeTolParam(22, 5, 0),
      rgOff: makeTolParam(10, 5, 0),
      rDrvOn: makeTolParam(15, 15, 0),
      rDrvOff: makeTolParam(10, 15, 0),
      tj: makeManualParam(-40, 25, 150),
    },
    sweep: { start: 2, end: 30, step: 2 },
  },
  {
    id: 'ebfuse_12v',
    name: '12V 防反接/常通电子开关',
    shortDesc: '防反接 / eFuse / 电池主开关 · 100%常通 · 冷启动低压核查',
    config: {
      topology: 'STATIC_SWITCH',
      fswKhz: 0,
      vbus: makeManualParam(6.0, 13.5, 16.0),
      vdsDeratingFactor: 0.8,
      iload: makeTolParam(60, 5, 0),
      dutyPct: makeManualParam(100, 100, 100),
      parallelCount: 2,
      parallelImbalance: 1.1,
      driveMode: 'VR',
      vgsDriveMode: 'MANUAL',
      vgs: makeTolParam(10, 10, 1),
      rgOn: makeTolParam(47, 5, 0),
      rgOff: makeTolParam(10, 5, 0),
      rDrvOn: makeTolParam(10, 15, 0),
      rDrvOff: makeTolParam(5, 15, 0),
      tj: makeManualParam(-40, 25, 150),
    },
    sweep: { start: 10, end: 120, step: 10 },
  },
  {
    id: 'pmos_revpol_12v',
    name: '12V 高边 PMOS 防反接常通',
    shortDesc: 'PMOS 高边防反接 / 电源路径开关 · 100%直通 · 随 Vbus 齐纳钳位联动',
    config: {
      topology: 'STATIC_SWITCH',
      fswKhz: 0,
      vbus: makeManualParam(6.0, 13.5, 16.0),
      vdsDeratingFactor: 0.8,
      iload: makeTolParam(30, 5, 0),
      dutyPct: makeManualParam(100, 100, 100),
      parallelCount: 1,
      parallelImbalance: 1.1,
      driveMode: 'VR',
      vgsDriveMode: 'VBUS_CLAMP',
      vgs: makeManualParam(5.7, 10.0, 10.5),
      vgsClampZener: makeTolParam(10, 5, 1, 30),
      vgsClampDropV: 0.3,
      vgsClampDivider: 1.0,
      tj: makeManualParam(-40, 25, 150),
    },
    sweep: { start: 5, end: 60, step: 5 },
  },
];

export const DEFAULT_DEVICES: MosfetDevice[] = [
  {
    schema_version: '2.0.0',
    meta: {
      part_number: 'IAUC120N04S6L014',
      manufacturer: 'Infineon',
      package: 'TDSON-8 (5x6)',
      channel_type: 'N-Channel',
      vds_max_V: 40,
      id_max_25C_A: 120,
      aec_q101: true,
    },
    static_params: {
      rds_on_table: [
        { vgs_V: 10.0, id_test_A: 60, tj_test_C: 25, typ_mOhm: 1.15, max_mOhm: 1.4 },
        { vgs_V: 4.5, id_test_A: 60, tj_test_C: 25, typ_mOhm: 1.65, max_mOhm: 2.1 },
      ],
      rds_temp_curve: [
        { tj_C: 25, k_norm: 1.0 },
        { tj_C: 85, k_norm: 1.26 },
        { tj_C: 125, k_norm: 1.48 },
        { tj_C: 150, k_norm: 1.63 },
        { tj_C: 175, k_norm: 1.8 },
      ],
      vgs_th_V: { min: 1.2, typ: 1.7, max: 2.2 },
      vgs_th_temp_coeff_mV_C: -4.5,
      vgs_plateau_V: { min: null, typ: 2.8, max: null },
      rg_int_Ohm: { min: null, typ: 1.8, max: 2.7 },
    },
    dynamic_params: {
      test_cond: { vds_V: 20, id_A: 60, vgs_V: 10 },
      qg_total_nC: { min: null, typ: 68, max: 90 },
      qgs_nC: { min: null, typ: 18, max: null },
      qgs2_nC: { min: null, typ: 7.5, max: null },
      qgd_nC: { min: null, typ: 14, max: 21 },
      qoss_nC: { min: null, typ: 52, max: null },
      ciss_pF: { min: null, typ: 4800, max: 6400 },
      coss_pF: { min: null, typ: 1200, max: 1600 },
      crss_pF: { min: null, typ: 95, max: 145 },
      td_on_ns: { min: null, typ: 12, max: 20 },
      td_off_ns: { min: null, typ: 38, max: 58 },
    },
    body_diode: {
      test_cond: { if_A: 60, didt_A_us: 100, vr_V: 20 },
      vsd_V: { typ: 0.85, max: 1.1 },
      vsd_temp_coeff_mV_C: -1.8,
      trr_ns: { typ: 42, max: null },
      qrr_nC: { typ: 48, max: null },
    },
    extraction_audit: {
      source_pdf_name: 'IAUC120N04S6L014-Datasheet.pdf',
      missing_fields: ['vgs_plateau_V.max', 'qgs2_nC.max', 'qrr_nC.max'],
      notes: '40V 车规逻辑电平 OptiMOS 6，超低 Qg 与优良 FOM，兼顾 20kHz 开关损耗与低压驱动',
    },
  },
  {
    schema_version: '2.0.0',
    meta: {
      part_number: 'IPB180N04S4-01',
      manufacturer: 'Infineon',
      package: 'TO-263-3 (D2PAK)',
      channel_type: 'N-Channel',
      vds_max_V: 40,
      id_max_25C_A: 180,
      aec_q101: true,
    },
    static_params: {
      rds_on_table: [
        { vgs_V: 10.0, id_test_A: 100, tj_test_C: 25, typ_mOhm: 0.9, max_mOhm: 1.1 },
        { vgs_V: 6.0, id_test_A: 100, tj_test_C: 25, typ_mOhm: 1.25, max_mOhm: 1.6 },
      ],
      rds_temp_curve: [
        { tj_C: 25, k_norm: 1.0 },
        { tj_C: 85, k_norm: 1.28 },
        { tj_C: 125, k_norm: 1.5 },
        { tj_C: 150, k_norm: 1.66 },
        { tj_C: 175, k_norm: 1.85 },
      ],
      vgs_th_V: { min: 2.0, typ: 3.0, max: 4.0 },
      vgs_th_temp_coeff_mV_C: -5.0,
      vgs_plateau_V: { min: null, typ: 4.6, max: null },
      rg_int_Ohm: { min: null, typ: 1.4, max: 2.2 },
    },
    dynamic_params: {
      test_cond: { vds_V: 32, id_A: 100, vgs_V: 10 },
      qg_total_nC: { min: null, typ: 145, max: 190 },
      qgs_nC: { min: null, typ: 44, max: null },
      qgs2_nC: { min: null, typ: null, max: null },
      qgd_nC: { min: null, typ: 34, max: 52 },
      qoss_nC: { min: null, typ: 92, max: null },
      ciss_pF: { min: null, typ: 9600, max: 12500 },
      coss_pF: { min: null, typ: 2100, max: 2800 },
      crss_pF: { min: null, typ: 155, max: 240 },
      td_on_ns: { min: null, typ: 22, max: 35 },
      td_off_ns: { min: null, typ: 64, max: 95 },
    },
    body_diode: {
      test_cond: { if_A: 100, didt_A_us: 100, vr_V: 20 },
      vsd_V: { typ: 0.88, max: 1.15 },
      vsd_temp_coeff_mV_C: -1.8,
      trr_ns: { typ: 58, max: null },
      qrr_nC: { typ: 95, max: null },
    },
    extraction_audit: {
      source_pdf_name: 'IPB180N04S4-01-Datasheet.pdf',
      missing_fields: ['qgs2_nC.typ', 'qgs2_nC.max', 'qrr_nC.max'],
      notes: '40V 车规标准阈值大电流管，Rds(on) 极低但 Qg/Qgd 较大，适合大电流低频/直通，高频开关偏重',
    },
  },
  {
    schema_version: '2.0.0',
    meta: {
      part_number: 'IAUC100N04S6N022',
      manufacturer: 'Infineon',
      package: 'TDSON-8 (5x6)',
      channel_type: 'N-Channel',
      vds_max_V: 40,
      id_max_25C_A: 100,
      aec_q101: true,
    },
    static_params: {
      rds_on_table: [
        { vgs_V: 10.0, id_test_A: 50, tj_test_C: 25, typ_mOhm: 1.85, max_mOhm: 2.2 },
        { vgs_V: 6.0, id_test_A: 50, tj_test_C: 25, typ_mOhm: 2.45, max_mOhm: 3.1 },
      ],
      rds_temp_curve: [
        { tj_C: 25, k_norm: 1.0 },
        { tj_C: 85, k_norm: 1.25 },
        { tj_C: 125, k_norm: 1.46 },
        { tj_C: 150, k_norm: 1.6 },
        { tj_C: 175, k_norm: 1.76 },
      ],
      vgs_th_V: { min: 2.2, typ: 2.8, max: 3.5 },
      vgs_th_temp_coeff_mV_C: -4.8,
      vgs_plateau_V: { min: null, typ: 4.1, max: null },
      rg_int_Ohm: { min: null, typ: 1.9, max: 2.8 },
    },
    dynamic_params: {
      test_cond: { vds_V: 20, id_A: 50, vgs_V: 10 },
      qg_total_nC: { min: null, typ: 38, max: 51 },
      qgs_nC: { min: null, typ: 13, max: null },
      qgs2_nC: { min: null, typ: 5.2, max: null },
      qgd_nC: { min: null, typ: 8.5, max: 13 },
      qoss_nC: { min: null, typ: 34, max: null },
      ciss_pF: { min: null, typ: 2850, max: 3800 },
      coss_pF: { min: null, typ: 820, max: 1100 },
      crss_pF: { min: null, typ: 52, max: 80 },
      td_on_ns: { min: null, typ: 9, max: 15 },
      td_off_ns: { min: null, typ: 25, max: 40 },
    },
    body_diode: {
      test_cond: { if_A: 50, didt_A_us: 100, vr_V: 20 },
      vsd_V: { typ: 0.86, max: 1.1 },
      vsd_temp_coeff_mV_C: -1.8,
      trr_ns: { typ: 35, max: null },
      qrr_nC: { typ: 32, max: null },
    },
    extraction_audit: {
      source_pdf_name: 'IAUC100N04S6N022-Datasheet.pdf',
      missing_fields: ['vgs_plateau_V.max', 'qrr_nC.max'],
      notes: '40V 标准阈值中功率管，高 Vgs(th) 抗米勒直通裕量极佳，Qg 极低适合高频中电流驱动',
    },
  },
  {
    schema_version: '2.0.0',
    meta: {
      part_number: 'NVMFS5C442NL',
      manufacturer: 'onsemi',
      package: 'SO-8FL (5x6)',
      channel_type: 'N-Channel',
      vds_max_V: 40,
      id_max_25C_A: 128,
      aec_q101: true,
    },
    static_params: {
      rds_on_table: [
        { vgs_V: 10.0, id_test_A: 50, tj_test_C: 25, typ_mOhm: 1.5, max_mOhm: 1.9 },
        { vgs_V: 4.5, id_test_A: 50, tj_test_C: 25, typ_mOhm: 2.1, max_mOhm: 2.7 },
      ],
      rds_temp_curve: [
        { tj_C: 25, k_norm: 1.0 },
        { tj_C: 85, k_norm: 1.27 },
        { tj_C: 125, k_norm: 1.49 },
        { tj_C: 150, k_norm: 1.65 },
        { tj_C: 175, k_norm: 1.82 },
      ],
      vgs_th_V: { min: 1.2, typ: 1.7, max: 2.2 },
      vgs_th_temp_coeff_mV_C: -4.2,
      vgs_plateau_V: { min: null, typ: 2.9, max: null },
      rg_int_Ohm: { min: null, typ: 1.1, max: 2.0 },
    },
    dynamic_params: {
      test_cond: { vds_V: 20, id_A: 50, vgs_V: 10 },
      qg_total_nC: { min: null, typ: 52, max: 72 },
      qgs_nC: { min: null, typ: 14, max: null },
      qgs2_nC: { min: null, typ: 6.0, max: null },
      qgd_nC: { min: null, typ: 11, max: 17 },
      qoss_nC: { min: null, typ: 44, max: null },
      ciss_pF: { min: null, typ: 3500, max: 4600 },
      coss_pF: { min: null, typ: 980, max: 1320 },
      crss_pF: { min: null, typ: 75, max: 115 },
      td_on_ns: { min: null, typ: 11, max: 19 },
      td_off_ns: { min: null, typ: 32, max: 50 },
    },
    body_diode: {
      test_cond: { if_A: 50, didt_A_us: 100, vr_V: 20 },
      vsd_V: { typ: 0.84, max: 1.08 },
      vsd_temp_coeff_mV_C: -1.9,
      trr_ns: { typ: 38, max: null },
      qrr_nC: { typ: 38, max: null },
    },
    extraction_audit: {
      source_pdf_name: 'NVMFS5C442NL-D.pdf',
      missing_fields: ['vgs_plateau_V.max', 'qrr_nC.max'],
      notes: 'onsemi 40V 车规逻辑电平管，Rg_int 较低且 4.5V 驱动能力扎实，常作主流二供对比',
    },
  },
  {
    schema_version: '2.0.0',
    meta: {
      part_number: 'BUK7Y3R5-60E',
      manufacturer: 'Nexperia',
      package: 'LFPAK56 (5x6)',
      channel_type: 'N-Channel',
      vds_max_V: 60,
      id_max_25C_A: 100,
      aec_q101: true,
    },
    static_params: {
      rds_on_table: [
        { vgs_V: 10.0, id_test_A: 25, tj_test_C: 25, typ_mOhm: 2.9, max_mOhm: 3.5 },
      ],
      rds_temp_curve: [
        { tj_C: 25, k_norm: 1.0 },
        { tj_C: 85, k_norm: 1.32 },
        { tj_C: 125, k_norm: 1.58 },
        { tj_C: 150, k_norm: 1.78 },
        { tj_C: 175, k_norm: 1.98 },
      ],
      vgs_th_V: { min: 2.4, typ: 3.0, max: 4.0 },
      vgs_th_temp_coeff_mV_C: -5.2,
      vgs_plateau_V: { min: null, typ: 4.5, max: null },
      rg_int_Ohm: { min: null, typ: 1.3, max: 2.1 },
    },
    dynamic_params: {
      test_cond: { vds_V: 48, id_A: 25, vgs_V: 10 },
      qg_total_nC: { min: null, typ: 64, max: 85 },
      qgs_nC: { min: null, typ: 20, max: null },
      qgs2_nC: { min: null, typ: 8.5, max: null },
      qgd_nC: { min: null, typ: 16, max: 24 },
      qoss_nC: { min: null, typ: 58, max: null },
      ciss_pF: { min: null, typ: 4200, max: 5500 },
      coss_pF: { min: null, typ: 720, max: 980 },
      crss_pF: { min: null, typ: 165, max: 240 },
      td_on_ns: { min: null, typ: 16, max: 26 },
      td_off_ns: { min: null, typ: 42, max: 64 },
    },
    body_diode: {
      test_cond: { if_A: 25, didt_A_us: 100, vr_V: 48 },
      vsd_V: { typ: 0.85, max: 1.2 },
      vsd_temp_coeff_mV_C: -1.8,
      trr_ns: { typ: 36, max: null },
      qrr_nC: { typ: 46, max: null },
    },
    extraction_audit: {
      source_pdf_name: 'BUK7Y3R5-60E.pdf',
      missing_fields: ['vgs_plateau_V.max', 'qrr_nC.max'],
      notes: '60V 车规 LFPAK56 铜夹封装，高耐压稳态裕量方案（对比 40V vs 60V 损耗代差）',
    },
  },
  {
    schema_version: '2.0.0',
    meta: {
      part_number: 'IPD90P04P4L-04',
      manufacturer: 'Infineon',
      package: 'TO-252-3 (DPAK)',
      channel_type: 'P-Channel',
      vds_max_V: 40,
      vgs_max_V: 16,
      id_max_25C_A: 90,
      aec_q101: true,
    },
    static_params: {
      rds_on_table: [
        { vgs_V: 10.0, id_test_A: 90, tj_test_C: 25, typ_mOhm: 3.4, max_mOhm: 4.3 },
        { vgs_V: 4.5, id_test_A: 90, tj_test_C: 25, typ_mOhm: 4.5, max_mOhm: 5.9 },
      ],
      rds_temp_curve: [
        { tj_C: 25, k_norm: 1.0 },
        { tj_C: 85, k_norm: 1.24 },
        { tj_C: 125, k_norm: 1.42 },
        { tj_C: 150, k_norm: 1.54 },
        { tj_C: 175, k_norm: 1.66 },
      ],
      vgs_th_V: { min: 1.0, typ: 1.5, max: 2.0 },
      vgs_th_temp_coeff_mV_C: -4.2,
      vgs_plateau_V: { min: null, typ: 2.8, max: null },
      rg_int_Ohm: { min: null, typ: 3.0, max: null },
    },
    dynamic_params: {
      test_cond: { vds_V: 32, id_A: 90, vgs_V: 10 },
      qg_total_nC: { min: null, typ: 138, max: 185 },
      qgs_nC: { min: null, typ: 28, max: null },
      qgs2_nC: { min: null, typ: null, max: null },
      qgd_nC: { min: null, typ: 30, max: null },
      qoss_nC: { min: null, typ: null, max: null },
      ciss_pF: { min: null, typ: 7800, max: 10200 },
      coss_pF: { min: null, typ: 1850, max: 2450 },
      crss_pF: { min: null, typ: 110, max: null },
      td_on_ns: { min: null, typ: null, max: null },
      td_off_ns: { min: null, typ: null, max: null },
    },
    body_diode: {
      test_cond: { if_A: 90, didt_A_us: 100, vr_V: 20 },
      vsd_V: { typ: 0.9, max: 1.3 },
      vsd_temp_coeff_mV_C: -1.8,
      trr_ns: { typ: null, max: null },
      qrr_nC: { typ: null, max: null },
    },
    extraction_audit: {
      source_pdf_name: 'IPD90P04P4L-04-Datasheet.pdf',
      missing_fields: [],
      notes: '车规 -40V 逻辑电平低阻 PMOS，4.5V 即可充分增强导通，适合 12V 冷启动 6V 高边防反接/常通电子开关',
    },
  },
  {
    schema_version: '2.0.0',
    meta: {
      part_number: 'IPB80P04P4-05',
      manufacturer: 'Infineon',
      package: 'TO-263-3 (D2PAK)',
      channel_type: 'P-Channel',
      vds_max_V: 40,
      vgs_max_V: 20,
      id_max_25C_A: 80,
      aec_q101: true,
    },
    static_params: {
      rds_on_table: [
        { vgs_V: 10.0, id_test_A: 80, tj_test_C: 25, typ_mOhm: 3.9, max_mOhm: 4.7 },
        { vgs_V: 6.0, id_test_A: 80, tj_test_C: 25, typ_mOhm: 5.4, max_mOhm: 7.2 },
      ],
      rds_temp_curve: [
        { tj_C: 25, k_norm: 1.0 },
        { tj_C: 85, k_norm: 1.25 },
        { tj_C: 125, k_norm: 1.44 },
        { tj_C: 150, k_norm: 1.56 },
        { tj_C: 175, k_norm: 1.68 },
      ],
      vgs_th_V: { min: 2.0, typ: 3.0, max: 4.0 },
      vgs_th_temp_coeff_mV_C: -4.8,
      vgs_plateau_V: { min: null, typ: 4.5, max: null },
      rg_int_Ohm: { min: null, typ: 2.8, max: null },
    },
    dynamic_params: {
      test_cond: { vds_V: 32, id_A: 80, vgs_V: 10 },
      qg_total_nC: { min: null, typ: 118, max: 155 },
      qgs_nC: { min: null, typ: 32, max: null },
      qgs2_nC: { min: null, typ: null, max: null },
      qgd_nC: { min: null, typ: 26, max: null },
      qoss_nC: { min: null, typ: null, max: null },
      ciss_pF: { min: null, typ: 6400, max: 8400 },
      coss_pF: { min: null, typ: 1620, max: 2150 },
      crss_pF: { min: null, typ: 95, max: null },
      td_on_ns: { min: null, typ: null, max: null },
      td_off_ns: { min: null, typ: null, max: null },
    },
    body_diode: {
      test_cond: { if_A: 80, didt_A_us: 100, vr_V: 20 },
      vsd_V: { typ: 0.9, max: 1.3 },
      vsd_temp_coeff_mV_C: -1.8,
      trr_ns: { typ: null, max: null },
      qrr_nC: { typ: null, max: null },
    },
    extraction_audit: {
      source_pdf_name: 'IPB80P04P4-05-Datasheet.pdf',
      missing_fields: [],
      notes: '车规 -40V 标准阈值大电流 PMOS，|Vgs_max|=20V 裕量高；冷启动 6V 下容易触发欠驱，便于与逻辑电平 PMOS 对比',
    },
  },
  {
    schema_version: '2.0.0',
    meta: {
      part_number: 'SQJ461EP',
      manufacturer: 'Vishay',
      package: 'PowerPAK SO-8 (5x6)',
      channel_type: 'P-Channel',
      vds_max_V: 40,
      vgs_max_V: 20,
      id_max_25C_A: 75,
      aec_q101: true,
    },
    static_params: {
      rds_on_table: [
        { vgs_V: 10.0, id_test_A: 20, tj_test_C: 25, typ_mOhm: 4.6, max_mOhm: 5.8 },
        { vgs_V: 4.5, id_test_A: 20, tj_test_C: 25, typ_mOhm: 6.2, max_mOhm: 8.0 },
      ],
      rds_temp_curve: [
        { tj_C: 25, k_norm: 1.0 },
        { tj_C: 85, k_norm: 1.26 },
        { tj_C: 125, k_norm: 1.45 },
        { tj_C: 150, k_norm: 1.58 },
        { tj_C: 175, k_norm: 1.72 },
      ],
      vgs_th_V: { min: 1.5, typ: 2.0, max: 2.5 },
      vgs_th_temp_coeff_mV_C: -4.5,
      vgs_plateau_V: { min: null, typ: 3.2, max: null },
      rg_int_Ohm: { min: null, typ: 3.2, max: null },
    },
    dynamic_params: {
      test_cond: { vds_V: 20, id_A: 20, vgs_V: 10 },
      qg_total_nC: { min: null, typ: 95, max: 140 },
      qgs_nC: { min: null, typ: 20, max: null },
      qgs2_nC: { min: null, typ: null, max: null },
      qgd_nC: { min: null, typ: 22, max: null },
      qoss_nC: { min: null, typ: null, max: null },
      ciss_pF: { min: null, typ: 5200, max: 6800 },
      coss_pF: { min: null, typ: 1150, max: 1550 },
      crss_pF: { min: null, typ: 90, max: null },
      td_on_ns: { min: null, typ: null, max: null },
      td_off_ns: { min: null, typ: null, max: null },
    },
    body_diode: {
      test_cond: { if_A: 20, didt_A_us: 100, vr_V: 20 },
      vsd_V: { typ: 0.85, max: 1.2 },
      vsd_temp_coeff_mV_C: -1.8,
      trr_ns: { typ: null, max: null },
      qrr_nC: { typ: null, max: null },
    },
    extraction_audit: {
      source_pdf_name: 'SQJ461EP.pdf',
      missing_fields: [],
      notes: '车规 -40V 紧凑 5x6 封装逻辑电平 PMOS，兼具 4.5V 驱动能力与 20V 栅压耐受，适合紧凑型 12V 高边防反接',
    },
  },
];
