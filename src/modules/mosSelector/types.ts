import type { RlCycle } from './physics/steadyRl';

export type TopologyType =
  | 'THREE_PHASE_SVPWM'
  | 'HALF_BRIDGE_SYNC'
  | 'SINGLE_SWITCH'
  | 'STATIC_SWITCH';

export type BridgeSide = 'HIGH_SIDE' | 'LOW_SIDE';
export type SingleSwitchLoadType = 'INDUCTIVE' | 'RESISTIVE' | 'RL';
export type DriveMode = 'CC' | 'VR';
export type ParallelGateDriveMode = 'SHARED_DRIVER' | 'PER_MOS_INDEPENDENT';
export type ChannelType = 'N-Channel' | 'P-Channel';
export type VgsDriveMode = 'MANUAL' | 'VBUS_CLAMP';
export type ParamSource = 'orig' | 'derived' | 'missing';
export type VerdictStatus = 'PASS' | 'WARN' | 'FAIL' | 'N/A';
export type EvalChannel = 'min' | 'typ' | 'max';

export interface TripletValue {
  min?: number | null;
  typ?: number | null;
  max?: number | null;
}

/**
 * 手动输入工况参数的三值模型（Min / Typ / Max）
 * 支持输入 ±精度(%) 自动计算 Min/Max，或直接手动录入任意非对称 Min/Typ/Max
 */
export interface BoundedParam {
  min: number;
  typ: number;
  max: number;
  /** 精度百分比 (±%)；在 autoFromTol=true 时自动同步 min = typ*(1-tol/100), max = typ*(1+tol/100) */
  tolPct: number;
  /** true = 精度自动推导模式；false = 手动三值直输模式 */
  autoFromTol: boolean;
}

export interface RdsOnPoint {
  vgs_V: number;
  id_test_A?: number | null;
  tj_test_C?: number | null;
  min_mOhm?: number | null;
  typ_mOhm?: number | null;
  max_mOhm?: number | null;
}

export interface RdsTempPoint {
  tj_C: number;
  k_norm: number;
}

export interface MosfetDevice {
  schema_version?: string;
  meta: {
    part_number: string;
    manufacturer?: string;
    package?: string;
    channel_type?: string;
    vds_max_V: number;
    /** 额定绝对最大栅源电压 |Vgs_max| (V)，用于 12V 高母线/抛负载过驱安全校核 */
    vgs_max_V?: number;
    id_max_25C_A?: number;
    aec_q101?: boolean;
  };
  static_params: {
    rds_on_table: RdsOnPoint[];
    rds_temp_curve?: RdsTempPoint[];
    vgs_th_V?: TripletValue;
    vgs_th_temp_coeff_mV_C?: number | null;
    vgs_plateau_V?: TripletValue;
    rg_int_Ohm?: TripletValue;
  };
  dynamic_params: {
    switching_curves?: import('./physics/switchingCurves').SwitchingCurves;
    test_cond?: {
      vds_V?: number | null;
      id_A?: number | null;
      vgs_V?: number | null;
    };
    qg_total_nC?: TripletValue;
    qgs_nC?: TripletValue;
    qgs2_nC?: TripletValue;
    qgd_nC?: TripletValue;
    qoss_nC?: TripletValue;
    ciss_pF?: TripletValue;
    coss_pF?: TripletValue;
    crss_pF?: TripletValue;
    td_on_ns?: TripletValue;
    td_off_ns?: TripletValue;
  };
  body_diode?: {
    test_cond?: {
      if_A?: number | null;
      didt_A_us?: number | null;
      vr_V?: number | null;
    };
    vsd_V?: { typ?: number | null; max?: number | null; min?: number | null };
    vsd_temp_coeff_mV_C?: number | null;
    trr_ns?: TripletValue;
    qrr_nC?: TripletValue;
  };
  extraction_audit?: {
    source_pdf_name?: string;
    missing_fields?: string[];
    notes?: string;
  };
}

/**
 * 单侧（上管 HS 或下管 LS）栅极驱动电流与电阻参数集（|Vgs| 上下管共用，不在此结构内）
 */
export interface SideGateDriveParams {
  /** 恒流预驱拉电流 I_source (mA) — Min/Typ/Max */
  iSourceMa: BoundedParam;
  /** 恒流预驱灌电流 I_sink (mA) — Min/Typ/Max */
  iSinkMa: BoundedParam;
  /** 恒流模式外置栅极电阻 Rg_ext (Ω) — Min/Typ/Max */
  rgExtCC: BoundedParam;
  /** 恒流模式下拉内阻 R_pd (Ω) — Min/Typ/Max */
  rPdCC: BoundedParam;
  /** 电压源外部开通电阻 Rg_on (Ω) — Min/Typ/Max */
  rgOn: BoundedParam;
  /** 电压源外部关断电阻 Rg_off (Ω) — Min/Typ/Max */
  rgOff: BoundedParam;
  /** 电压源预驱拉电阻 Rdrv_on (Ω) — Min/Typ/Max */
  rDrvOn: BoundedParam;
  /** 电压源预驱灌电阻 Rdrv_off (Ω) — Min/Typ/Max */
  rDrvOff: BoundedParam;
}

export interface OperatingConfig {
  dynoModulation?: import('../../shared/modulation').ModulationPoint;
  topology: TopologyType;
  bridgeSide: BridgeSide;
  /** PWM 开关频率 (kHz) — 唯一保持单值输入的连续工况参数 */
  fswKhz: number;
  /** 稳态供电母线电压 Vbus (V) — Min/Typ/Max */
  vbus: BoundedParam;
  /** 车规稳态耐压降额系数（默认 0.80，即 Vbus_max <= 0.80 * Vds_max） */
  vdsDeratingFactor: number;
  /** 总负载/相电流 (A) — Min/Typ/Max */
  iload: BoundedParam;
  /** 占空比 D (%) — Min/Typ/Max */
  dutyPct: BoundedParam;
  /** 单桥臂/单路并联 MOS 颗数 */
  parallelCount: number;
  /** 并联均流不平衡系数（仅用于 Max WCCA，默认 1.10） */
  parallelImbalance: number;
  /** 并联 MOS 栅极驱动定义：SHARED_DRIVER 共用一路预驱（CC 按 N 均分电流，VR 公共 Rdrv 按 N 折算） | PER_MOS_INDEPENDENT 每颗独立驱动 */
  parallelGateDriveMode?: ParallelGateDriveMode;
  /** 单管 PWM 负载性质：感性续流钳位 (0.5) 或 阻性负载 (1/6) */
  singleSwitchLoadType: SingleSwitchLoadType;
  loadRMilliohm: number;
  loadLUh: number;
  /** 单管 PWM 是否包含续流二极管反向恢复吸收 */
  singleSwitchHasQrr: boolean;
  /** 死区时间 t_dead (ns) — Min(直通校验与最小损耗) / Typ / Max(最劣功耗) */
  tdeadNs: BoundedParam;
  driveMode: DriveMode;
  /** 栅极驱动电压配置模式：MANUAL 手动三值 | VBUS_CLAMP 随 Vbus 稳压管钳位联动 */
  vgsDriveMode?: VgsDriveMode;
  /** 栅极驱动电压 |Vgs| (V) — Min(最劣导通/开关) / Typ / Max(最快开通/最小损耗)，上下管共用 */
  vgs: BoundedParam;
  /** 随 Vbus 钳位联动时的稳压管钳位电压 V_zener (V) — Min/Typ/Max */
  vgsClampZener?: BoundedParam;
  /** 随 Vbus 钳位联动时的下拉通路压降 V_drop (V，如三极管/MOS 饱和压降) */
  vgsClampDropV?: number;
  /** 随 Vbus 钳位联动时的电阻分压系数 k_div (0.05 ~ 1.0，默认 1.0 直拉) */
  vgsClampDivider?: number;
  /** 恒流预驱拉电流 I_source (mA) — Min/Typ/Max（桥式拓扑下作为上管 HS 参数） */
  iSourceMa: BoundedParam;
  /** 恒流预驱灌电流 I_sink (mA) — Min/Typ/Max（桥式拓扑下作为上管 HS 参数） */
  iSinkMa: BoundedParam;
  /** 恒流模式外置栅极电阻 Rg_ext (Ω) — Min/Typ/Max（桥式拓扑下作为上管 HS 参数） */
  rgExtCC: BoundedParam;
  /** 恒流模式下拉内阻 R_pd (Ω) — Min/Typ/Max（桥式拓扑下作为上管 HS 参数） */
  rPdCC: BoundedParam;
  /** 电压源外部开通电阻 Rg_on (Ω) — Min/Typ/Max（桥式拓扑下作为上管 HS 参数） */
  rgOn: BoundedParam;
  /** 电压源外部关断电阻 Rg_off (Ω) — Min/Typ/Max（桥式拓扑下作为上管 HS 参数） */
  rgOff: BoundedParam;
  /** 电压源预驱拉电阻 Rdrv_on (Ω) — Min/Typ/Max（桥式拓扑下作为上管 HS 参数） */
  rDrvOn: BoundedParam;
  /** 电压源预驱灌电阻 Rdrv_off (Ω) — Min/Typ/Max（桥式拓扑下作为上管 HS 参数） */
  rDrvOff: BoundedParam;
  /** 半桥 / 三相桥拓扑下的下管 (LS) 独立栅极驱动参数（缺省时与上管 HS 一致） */
  lowSideGateDrive?: SideGateDriveParams;
  /** 固定结温 Tj (°C) — Min(低温最小损耗) / Typ / Max(高温最劣 WCCA) */
  tj: BoundedParam;
  /** 规格书缺失 Max/Min 时的默认兜底倍率 */
  maxFallback: number;
  minFallback: number;
  /** 高温 Qrr 放大系数（仅作用于 Max 通道） */
  qrrHotFactor: number;
}

export interface ResolvedTriplet {
  min: number | null;
  typ: number | null;
  max: number | null;
  srcMin: ParamSource;
  srcTyp: ParamSource;
  srcMax: ParamSource;
}

export interface ResolvedMosParams {
  curves?: MosfetDevice['dynamic_params']['switching_curves'];
  vth: ResolvedTriplet;
  vpl: ResolvedTriplet;
  rgInt: ResolvedTriplet;
  qg: ResolvedTriplet;
  qgs: ResolvedTriplet;
  qgs2: ResolvedTriplet;
  qgd: ResolvedTriplet;
  qoss: ResolvedTriplet;
  ciss: ResolvedTriplet;
  coss: ResolvedTriplet;
  crss: ResolvedTriplet;
  tdOn: ResolvedTriplet;
  tdOff: ResolvedTriplet;
  vsd: ResolvedTriplet;
  qrr: ResolvedTriplet;
  trr: ResolvedTriplet;
  vthTc: number;
  vsdTc: number;
  vthTcSrc: ParamSource;
  vsdTcSrc: ParamSource;
  hasTempCurve: boolean;
  testCondDyn: {
    vds_V: number;
    id_A: number;
    vgs_V: number;
  };
  testCondDiode: {
    if_A: number;
  };
  qgs2SourceDesc?: string;
  missingCritical: string[];
}

export interface GateDriveResult {
  vgsEff: number;
  vthEff: number;
  vplEff: number;
  /** Platform for the Vgs margin check, independent of the discharge corner. */
  vplCheck: number;
  rgIntEff: number;
  iOnEff: number;
  iOffEff: number;
  /** 开通电流上升阶段 (Vth -> Vpl, Qgs2) 有效栅极电流 (A) */
  iOnRiEff: number;
  /** 关断电流下降阶段 (Vpl -> Vth, Qgs2) 有效栅极电流 (A) */
  iOffFiEff: number;
  /** Mean normalized drain current on each Qgs2 edge. */
  riseWeight: number;
  fallWeight: number;
  sinkLimitA?: number;
  /** 开通延时阶段 (0 -> Vth, Qgs1) 有效栅极电流 (A) */
  iOnDelayEff: number;
  /** 关断延时阶段 (Vgs -> Vpl, Qover) 有效栅极电流 (A) */
  iOffDelayEff: number;
  /** 拉电流或灌电流为 0 mA，无法驱动开关 */
  zeroDriveCurrent: boolean;
  clampedOn: boolean;
  clampedOff: boolean;
  rTotOn: number;
  rTotOff: number;
  vgsTooLow: boolean;
  vgsLowOverdrive: boolean;
  /** 实际生效的栅压模式（手动或 Vbus 钳位联动） */
  vgsDriveModeUsed?: VgsDriveMode;
  /** 生效 |Vgs_eff| 的来源说明（如冷启动低母线受限 / Zener 钳位 / 手动输入） */
  vgsSourceNote?: string;
  /** 在 Vbus 钳位联动模式下当前角点是否进入齐纳钳位区 */
  vgsClampedByZener?: boolean;
  /** 并联栅极驱动模式及单管等效分流倍数（1 = 独立驱动或单颗；N = N 颗共用一路预驱） */
  parallelGateDriveMode?: ParallelGateDriveMode;
  gateShareFactor?: number;
  /** 实际使用的阈值角点、来源及是否命中 Vth-Tj 温度曲线 */
  vthCornerUsed?: EvalChannel;
  vthFromCurve?: boolean;
  vthSourceDesc?: string;
  /** 便于校核展示所选用的外部驱动参数值 */
  usedParamsDesc: string;
}

export interface ThreePhaseModulationMetrics {
  mode: 'SVPWM' | 'DPWM1';
  normalizedDepth: number;
  phaseOffsetDeg: number;
  minDutyPct: number;
  maxDutyPct: number;
  /** 单管实际发生 Gate 切换的载波占比（连续 SVPWM 为 1.0，DPWM1 约 2/3） */
  activeSwitchFraction: number;
  /** 单管发生硬开关的载波占比（连续 SVPWM 为 0.5，DPWM1 取决于功率因数角） */
  hardSwitchFraction: number;
  clampedCarrierCount: number;
  swallowedCarrierCount: number;
  totalCarriers: number;
}

export interface ThreePhaseInverterSummary {
  /** 三相逆变器 MOS 总颗数 = 6 × parallelCount */
  mosCountTotal: number;
  /** 单开关位置并联颗数 N */
  parallelCount: number;
  /** 单颗 MOS 功耗（含 Max 偏流系数） */
  pSingleMosW: number;
  /** 单开关位置功耗（N 颗标称均流，不含偏流放大） */
  pPositionW: number;
  /** 单相桥臂功耗（2N 颗标称均流） */
  pPhaseLegW: number;
  /** 三相逆变器 6 位置 MOS 总功耗（6N 颗标称均流） */
  pInverterTotalW: number;
  /** 三相逆变器 6 位置预驱栅极总功耗（6N 颗） */
  pInverterGateTotalW: number;
  /** 三相逆变器 6 位置各分项总损耗（6N 颗标称均流） */
  partsTotal: LossBreakdown;
}

export interface LossBreakdown {
  pCond: number;
  /** 开关交叠总损耗 P_sw = pSwVoltage + pSwCurrent */
  pSw: number;
  /** 米勒电压沿开关损耗 P_sw,V (t_fv + t_rv) */
  pSwVoltage: number;
  /** 电流切换沿开关损耗 P_sw,I (t_ri + t_fi) */
  pSwCurrent: number;
  pDead: number;
  pRr: number;
  pOss: number;
  pGateMos: number;
}

export interface CalculationStep {
  stepNo: string;
  category: 'current' | 'gate' | 'rds' | 'loss' | 'summary' | 'safety';
  title: string;
  formula: string;
  substitution: string;
  resultText: string;
  note?: string;
}

export interface ChannelResult {
  channel: EvalChannel;
  tj: number;
  vbus: number;
  iloadInput: number;
  /** 指令占空比 D (%) */
  dutyUsedPct: number;
  /** 经死区扣除后的本管有效导通占空比 (%) */
  dutyEffPct: number;
  /** 本周期内有效死区占比 (%) */
  deadDutyPct: number;
  tdeadUsedNs: number;
  rds25mOhm: number;
  rdsOhm: number;
  kTemp: number;
  rdsWarn: string | null;
  kTempDerived: boolean;
  /** 规格书 Rds(on) 表是否覆盖当前 Vgs_eff（无须低于最低档位外推） */
  rdsHasVgsCoverage: boolean;
  gd: GateDriveResult;
  /** 单管等效负载电流（已折算并联颗数与均流系数） */
  iPerMosLoad: number;
  rl?: RlCycle;
  rlShare?: number;
  /** 当前工况的分段电荷 (nC)，三相为等效值 */
  chargeNc: { oss?: number; offCurrent?: number; onOver?: number; pre: number; current: number; miller: number; over: number; recovery: number };
  /** 四段开关时间与栅极延时 (ns) */
  tDelayOnNs: number;
  tDelayOffNs: number;
  tRiNs: number;
  tFvNs: number;
  tRvNs: number;
  tFiNs: number;
  tOnNs: number;
  tOffNs: number;
  /** 含栅极延时的总开通/关断时间预算 (ns) */
  tOnBudgetNs: number;
  tOffBudgetNs: number;
  /** 当前 PWM 周期下本管可用有效导通/关断窗口 (ns) */
  onWindowNs: number;
  offWindowNs: number;
  /** PWM 脉宽与开关时序可行性结论 */
  pwmTimingStatus: VerdictStatus;
  pwmTimingMessage: string;
  /** 死区吞脉冲状态 */
  pulseSwallowed: 'NONE' | 'HS' | 'LS' | 'BOTH';
  /** 当前通道是否存在有效 PWM 开关沿 */
  hasPwmEdges: boolean;
  /** 半桥死区限幅与双侧有效时序明细（仅 HALF_BRIDGE_SYNC 有效） */
  requestedDeadNs?: number;
  effectiveDeadNs?: number;
  maxDeadNs?: number;
  deadClamped?: boolean;
  hsDutyEffPct?: number;
  lsDutyEffPct?: number;
  hsOnNs?: number;
  lsOnNs?: number;
  hsHasPwmEdges?: boolean;
  lsHasPwmEdges?: boolean;
  /** 当 Max 占空比容差区间包含不可行窄脉冲时，另列可行工况（静态端点与临界可行 PWM）中的最大功耗 */
  feasibleMaxPowerW: number | null;
  feasibleMaxDutyPct: number | null;
  feasibleMaxNote: string | null;
  /** 当前工况适用但器件缺失未计入的参数（区分缺失与已知为 0） */
  missingAppliedParams: ('Qrr' | 'Qoss')[];
  /** 是否为 P 沟道器件（内部按正幅值求解） */
  isPmos?: boolean;
  /** 单管导通压降幅值 |Vds_on| = |I_mos| × Rds(on) (V) */
  vdsOnDropV?: number;
  vsdTj: number;
  /** 单管 100% 直通功耗 (W) */
  pBypass: number;
  /** 并联总计 100% 直通功耗 (W) */
  pBypassCluster: number;
  /** 单管 PWM 稳态总功耗 (W) */
  pPwmTotal: number;
  /** 并联总计 PWM 稳态总功耗 (W) */
  pPwmCluster: number;
  /** 单管预驱总栅极功耗 (W) */
  pGateTotal: number;
  /** 并联总计预驱总栅极功耗 (W) */
  pGateCluster: number;
  parts: LossBreakdown;
  /** 三相调制与窄脉宽统计（仅 THREE_PHASE_SVPWM 有效） */
  threePhaseModulation?: ThreePhaseModulationMetrics;
  /** 三相逆变器分层总功耗汇总（单管 / 单开关位 / 单相桥臂 / 6位置整桥，仅 THREE_PHASE_SVPWM 有效） */
  inverterSummary?: ThreePhaseInverterSummary;
  /** 完整公式与代入校核步骤（与计算结果严格同源） */
  steps: CalculationStep[];
}

export interface ShootThroughResult {
  applicable: boolean;
  overall: VerdictStatus;
  note?: string;
  timingStatus: VerdictStatus;
  tdOffCalcNs: number;
  tdOffUsedNs: number;
  tOffMaxNs: number;
  tdOnCalcNs: number;
  tOnMinNs: number;
  tDeadMinNs: number;
  tMarginNs: number;
  millerStatus: VerdictStatus;
  tVfMinNs: number;
  dvdtMaxVns: number;
  rPullMax: number;
  vMiller: number;
  vThWorst: number;
  vMargin: number;
  millerCapRatio: number | null;
  millerNote: string;
  steps: CalculationStep[];
}

export interface AutomotiveDeratingCheck {
  vdsMaxV: number;
  vdsAllowedV: number;
  vbusMaxV: number;
  vbusMaxRatioPct: number;
  vdsStatus: VerdictStatus;
  vdsMessage: string;
  vgsStatus: VerdictStatus;
  vgsMessage: string;
  /** 器件额定 |Vgs_max| (V) 与高母线实际施加峰值 |Vgs_peak| (V) 的过驱安全校核 */
  vgsMaxRatingV?: number;
  vgsPeakAppliedV?: number;
  vgsOverdriveStatus?: VerdictStatus;
  vgsOverdriveMessage?: string;
  pwmTimingStatus: VerdictStatus;
  pwmTimingMessage: string;
  overallStatus: VerdictStatus;
}

export interface EvaluationResult {
  error: string | null;
  /** 是否为 P 沟道器件 */
  isPmos?: boolean;
  /** PMOS 仅支持常通/防反接直通工况；处于 PWM 拓扑时为 true（拦截 PWM 开关功耗，保留直通参考） */
  pmosStaticOnlyBlocked?: boolean;
  p: ResolvedMosParams;
  min?: ChannelResult;
  typ?: ChannelResult;
  max?: ChannelResult;
  st?: ShootThroughResult;
  derating?: AutomotiveDeratingCheck;
  /** 当前工况适用的关键动态参数（如 Qrr / Qoss）是否缺失未计入 */
  missingAppliedParams: ('Qrr' | 'Qoss')[];
  hasIncompleteLossData: boolean;
  /** FOM1 = Rds(on)@25C_max(mΩ) * Qg_typ(nC) */
  fomQg: number | null;
  /** FOM2 = Rds(on)@25C_max(mΩ) * Qgd_typ(nC) */
  fomQgd: number | null;
  overallVerdict: VerdictStatus;
}

export interface SweepSeriesPoint {
  I: number;
  pwmMin: number;
  pwmTyp: number;
  pwmMax: number;
  bypassMin: number;
  bypassTyp: number;
  bypassMax: number;
  pwmClusterMax: number;
  bypassClusterMax: number;
}

export interface SweepSeries {
  idx: number;
  part: string;
  pts: SweepSeriesPoint[];
}

export interface DualTempSweepResult {
  currents: number[];
  series25: SweepSeries[];
  series125: SweepSeries[];
}

export interface AutomotivePreset {
  id: string;
  name: string;
  shortDesc: string;
  config: Partial<OperatingConfig>;
  sweep: { start: number; end: number; step: number };
}

export interface ProjectMeta {
  name: string;
  notes?: string;
  updatedAt: string;
}

export interface SavedConfigPreset {
  id: string;
  name: string;
  updatedAt: string;
  config: OperatingConfig;
}

export interface MosfetWccaProject {
  format: 'mosfet-12v-wcca-project';
  version: '1.0.0';
  projectMeta: ProjectMeta;
  config: OperatingConfig;
  devices: MosfetDevice[];
  activeIdx: number;
  compareIndices: number[];
  sweepRange: { start: number; end: number; step: number };
  /** 用户在左侧工况栏保存的自定义工况配置列表（随工程与离线 HTML 一并保存） */
  savedConfigs?: SavedConfigPreset[];
}

export interface SavedLocalProjectEntry {
  id: string;
  project: MosfetWccaProject;
}

