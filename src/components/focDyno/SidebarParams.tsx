import React, { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Trash2 } from 'lucide-react';
import { MotorParams, calcLqH, calcRsAnchorOhm } from '../../modules/focDyno/motorPhysics';
import { ScopeReadTargetKind } from '../../modules/scopeReadoutHelper';
import { SmoothNumberInput } from './SmoothNumberInput';
import { ScopeBoundNumberField } from './ScopeBoundNumberField';

import { AuxiliaryDriverEstimates } from '../../modules/focDyno/dynoCalibrator';

export type FocDynoActiveTab = 'tab1' | 'tab2' | 'tab3' | 'protection';

interface SidebarParamsProps {
  params: MotorParams;
  activeTab?: FocDynoActiveTab;
  isParamsDemo?: boolean;
  auxEstimates?: AuxiliaryDriverEstimates;
  onChange: (next: MotorParams) => void;
  onClearParams: () => void;
}

type SectionKey = 'motor' | 'calib' | 'inv' | 'drop';

const TAB_DEFAULT_SECTIONS: Record<FocDynoActiveTab, Record<SectionKey, boolean>> = {
  tab1: { motor: true, calib: true, inv: false, drop: false },
  tab2: { motor: true, calib: false, inv: true, drop: false },
  tab3: { motor: true, calib: false, inv: true, drop: true },
  protection: { motor: false, calib: false, inv: false, drop: true },
};

const SectionHeader: React.FC<{
  title: string;
  open: boolean;
  filled?: boolean;
  badgeText?: string;
  onToggle: () => void;
}> = ({ title, open, filled, badgeText, onToggle }) => (
  <button
    type="button"
    onClick={onToggle}
    aria-expanded={open}
    className="flex w-full items-center justify-between gap-2 py-2 text-left text-xs font-semibold tracking-wide dyno-text-secondary hover:dyno-accent-text transition-colors cursor-pointer"
  >
    <span className="flex items-center gap-1.5 min-w-0">
      <span className="truncate">{title}</span>
      {filled && (
        <span className="rounded-xs px-1.5 py-0.5 font-mono text-[9.5px] font-medium dyno-alert-info shrink-0">
          {badgeText || '已填写'}
        </span>
      )}
    </span>
    {open ? <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-70" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-70" />}
  </button>
);

const NumberField: React.FC<{
  label: string;
  unit?: string;
  tag?: { text: string; tone?: 'required' | 'auto' | 'optional' };
  hint?: string;
  value: number;
  step?: number;
  min?: number;
  max?: number;
  precision?: number;
  onChange: (v: number) => void;
  scopeField?: {
    fieldId: string;
    kind: ScopeReadTargetKind;
    targetUnit?: string;
  };
}> = ({ label, unit, tag, hint, value, step = 0.01, min, max, precision, onChange, scopeField }) => (
  <label className="flex items-center justify-between gap-2 py-1 text-xs">
    <span className="min-w-0 flex-1 flex flex-col justify-center leading-snug" title={hint || label}>
      <span className="flex items-center gap-1 flex-wrap dyno-text-secondary">
        <span>{label}</span>
        {tag && (
          <span
            className={`rounded-xs px-1 py-0 text-[9px] font-medium leading-tight shrink-0 ${
              tag.tone === 'required'
                ? 'dyno-alert-warn border'
                : tag.tone === 'auto'
                ? 'dyno-alert-ok border'
                : 'dyno-well dyno-text-muted'
            }`}
          >
            {tag.text}
          </span>
        )}
        {hint && (
          <span
            className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full border dyno-border font-mono text-[9.5px] leading-none dyno-text-muted hover:dyno-accent-text cursor-help shrink-0"
            title={hint}
            data-tooltip={hint}
            aria-label={hint}
          >
            ?
          </span>
        )}
      </span>
      {unit && <span className="font-mono text-[10px] leading-tight dyno-text-muted">{unit}</span>}
    </span>
    {scopeField ? (
      <ScopeBoundNumberField
        fieldId={scopeField.fieldId}
        label={label}
        kind={scopeField.kind}
        targetUnit={scopeField.targetUnit}
        value={value}
        step={step}
        min={min}
        max={max}
        precision={precision}
        placeholder="--"
        onChange={onChange}
        ariaLabel={label}
        wrapClassName="wvp-scope-field-leading shrink-0"
        className="dyno-input w-24 shrink-0 rounded-sm border px-2 py-1 text-right font-mono text-xs tabular-nums focus:outline-none"
      />
    ) : (
      <SmoothNumberInput
        value={value}
        step={step}
        min={min}
        max={max}
        precision={precision}
        placeholder="--"
        onChange={onChange}
        ariaLabel={label}
        className="dyno-input w-24 shrink-0 rounded-sm border px-2 py-1 text-right font-mono text-xs tabular-nums focus:outline-none"
      />
    )}
  </label>
);

export const SidebarParams: React.FC<SidebarParamsProps> = ({
  params,
  activeTab = 'tab1',
  isParamsDemo = false,
  auxEstimates,
  onChange,
  onClearParams,
}) => {
  const [openSec, setOpenSec] = useState<Record<SectionKey, boolean>>(
    () => TAB_DEFAULT_SECTIONS[activeTab]
  );

  useEffect(() => {
    setOpenSec(TAB_DEFAULT_SECTIONS[activeTab]);
  }, [activeTab]);

  const filledMap = useMemo(
    () => ({
      motor:
        Number.isFinite(params.polePairs) ||
        Number.isFinite(params.kePrime) ||
        Number.isFinite(params.rLL25Ohm) ||
        Number.isFinite(params.tCoilC) ||
        Number.isFinite(params.lLLmH),
      calib:
        Number.isFinite(params.n0Rpm) ||
        Number.isFinite(params.betaSat) ||
        Number.isFinite(params.p0A) ||
        Number.isFinite(params.p0B) ||
        params.rsEffOverrideOhm !== null,
      inv:
        Number.isFinite(params.iIdleA) ||
        Number.isFinite(params.etaInv) ||
        Number.isFinite(params.iDeadbandA) ||
        Number.isFinite(params.rLineOhm),
      drop:
        Number.isFinite(params.rdsOnMOhm) ||
        Number.isFinite(params.tDeadNs) ||
        Number.isFinite(params.fSwKhz) ||
        Number.isFinite(params.vSdV),
    }),
    [params]
  );

  const rsAnchor =
    Number.isFinite(params.rLL25Ohm) && params.rLL25Ohm > 0
      ? calcRsAnchorOhm(params.rLL25Ohm, Number.isFinite(params.tCoilC) ? params.tCoilC : 25)
      : Number.NaN;
  const rsEff =
    params.rsEffOverrideOhm !== null &&
    Number.isFinite(params.rsEffOverrideOhm) &&
    params.rsEffOverrideOhm > 0
      ? params.rsEffOverrideOhm
      : rsAnchor;
  const lqMh = Number.isFinite(params.lLLmH) && params.lLLmH >= 0 ? calcLqH(params.lLLmH) * 1e3 : Number.NaN;

  const update = (patch: Partial<MotorParams>) => onChange({ ...params, ...patch });
  const badgeLabel = isParamsDemo ? '演示基准' : '已填写';

  return (
    <aside className="dyno-panel w-full shrink-0 border-b lg:w-80 lg:border-b-0 lg:border-r lg:overflow-y-auto">
      <div className="border-b dyno-border px-3 py-2.5 space-y-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <h2 className="text-xs font-semibold tracking-wide dyno-text-primary">电机与驱动物理基准</h2>
            <span
              className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full border dyno-border font-mono text-[9.5px] leading-none dyno-text-muted hover:dyno-accent-text cursor-help shrink-0"
              title="必要基准：极对数 p、空载反电势 Ke'、25°C 线电阻 R_LL 来自目标电机铭牌或实测；其余选填项留空按中性无损处理（0 或 η_inv=1，T_coil=25°C）。"
            >
              ?
            </span>
          </div>
          <p className="text-[11px] dyno-text-muted">等幅值变换 · 国际单位制 (SI)</p>
        </div>
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={() => update({
              iIdleA: 0,
              etaInv: 1,
              iDeadbandA: 0,
              rLineOhm: 0,
              rdsOnMOhm: 0,
              tDeadNs: 0,
              vSdV: 0,
            })}
            title="理想驱动基线：将驱动器选填项设为中性值（0 或 η_inv=1），用于隔离电机本体模型。"
            className="dyno-btn-ghost rounded-sm border px-2 py-1 text-[11px] font-medium whitespace-nowrap cursor-pointer text-center"
          >
            理想基线
          </button>
          <button
            type="button"
            onClick={onClearParams}
            title="清空左侧全部电机与驱动参数"
            className="dyno-btn-ghost inline-flex items-center justify-center gap-1 rounded-sm border px-2 py-1 text-[11px] font-medium whitespace-nowrap cursor-pointer"
          >
            <Trash2 className="h-3 w-3 shrink-0" />
            清空参数
          </button>
        </div>
      </div>

      <div className="divide-y dyno-divide px-4 py-1.5">
        {/* 1. Motor Nameplate & Winding */}
        <div className="py-1.5">
          <SectionHeader
            title="电机铭牌与绕组基准"
            open={openSec.motor}
            filled={filledMap.motor}
            badgeText={badgeLabel}
            onToggle={() => setOpenSec((s) => ({ ...s, motor: !s.motor }))}
          />
          {openSec.motor && (
            <div className="space-y-0.5 pb-2">
              <NumberField
                label="极对数 p"
                tag={{ text: '必填', tone: 'required' }}
                hint="必填基准：极对数无法由稳态测功表直接反推，请按电机铭牌填写。"
                value={params.polePairs}
                step={1}
                min={1}
                max={40}
                precision={0}
                onChange={(v) => update({ polePairs: Number.isFinite(v) ? Math.max(1, Math.round(v)) : Number.NaN })}
              />
              <NumberField
                label="25°C 线电阻 R_LL"
                unit="Ω"
                tag={{ text: '必填', tone: 'required' }}
                hint="必填基准：LCR/电桥冷态实测线间电阻，用于锁定铜损基准防过拟合。"
                value={params.rLL25Ohm}
                step={0.01}
                min={0.001}
                precision={3}
                onChange={(v) => update({ rLL25Ohm: Number.isFinite(v) ? Math.max(1e-4, v) : Number.NaN })}
              />
              <NumberField
                label="空载反电势 Ke'"
                unit="Vp/(rad/s)"
                tag={{ text: '可反推', tone: 'auto' }}
                hint="导入开环空载表后可自动反推，亦可手动填 KV 或空载点。"
                value={params.kePrime}
                step={0.0005}
                min={0.0001}
                precision={5}
                onChange={(v) => update({ kePrime: Number.isFinite(v) ? Math.max(1e-5, v) : Number.NaN })}
              />
              <NumberField
                label="绕组温度 T_coil"
                unit="°C"
                value={params.tCoilC}
                step={1}
                min={-40}
                max={200}
                precision={1}
                onChange={(v) => update({ tCoilC: Number.isFinite(v) ? v : Number.NaN })}
                scopeField={{ fieldId: 'sidebar.tCoilC', kind: 'temperature', targetUnit: '°C' }}
              />
              <NumberField
                label="线电感 L_LL"
                unit="mH"
                hint="电机专属参数；留空或设为 0 会使高速电压裕量评估偏乐观"
                value={params.lLLmH}
                step={0.01}
                min={0}
                precision={3}
                onChange={(v) => update({ lLLmH: Number.isFinite(v) ? Math.max(0, v) : Number.NaN })}
              />
              <div
                className="dyno-well mt-2 flex items-center justify-between rounded-sm px-2.5 py-1.5 font-mono text-[10px] tabular-nums dyno-text-muted"
                title="Rs 温度修正按铜绕组 0.00393/°C 计算（T_coil 为绕组温度）；Lq≈L_LL/2 为非凸极简化换算。"
              >
                <span>Rs_anchor: {Number.isFinite(rsAnchor) ? `${rsAnchor.toFixed(4)} Ω` : '--'}</span>
                <span>Lq≈L_LL/2: {Number.isFinite(lqMh) ? `${lqMh.toFixed(3)} mH` : '--'}</span>
              </div>
            </div>
          )}
        </div>

        {/* 2. Calibrated Saturation & Speed-Dependent Loss */}
        <div className="py-1.5">
          <SectionHeader
            title="标定参数（随速空载损 / 饱和）"
            open={openSec.calib}
            filled={filledMap.calib}
            badgeText={badgeLabel}
            onToggle={() => setOpenSec((s) => ({ ...s, calib: !s.calib }))}
          />
          {openSec.calib && (
            <div className="space-y-0.5 pb-2">
              <NumberField
                label="参考空载转速 n0"
                unit="RPM"
                value={params.n0Rpm}
                step={50}
                min={50}
                precision={0}
                onChange={(v) => update({ n0Rpm: Number.isFinite(v) ? Math.max(10, v) : Number.NaN })}
                scopeField={{ fieldId: 'sidebar.n0Rpm', kind: 'speed', targetUnit: 'RPM' }}
              />
              <NumberField
                label="磁饱和系数 β"
                unit="1/A²"
                hint="留空或设为 0 表示不计磁饱和修正"
                value={params.betaSat}
                step={0.0005}
                min={0}
                precision={5}
                onChange={(v) => update({ betaSat: Number.isFinite(v) ? Math.max(0, v) : Number.NaN })}
              />
              <NumberField
                label="随速损一次项 a"
                unit="W/RPM"
                hint="随速铁损与粘滞摩擦一次项；留空或设为 0 表示不计该损耗项"
                value={params.p0A}
                step={0.00005}
                min={0}
                precision={6}
                onChange={(v) => update({ p0A: Number.isFinite(v) ? Math.max(0, v) : Number.NaN })}
              />
              <NumberField
                label="随速损二次项 b"
                unit="W/RPM²"
                hint="随速涡流与风摩二次项；留空或设为 0 表示不计该损耗项"
                value={params.p0B}
                step={1e-7}
                min={0}
                precision={8}
                onChange={(v) => update({ p0B: Number.isFinite(v) ? Math.max(0, v) : Number.NaN })}
              />
              <div className="dyno-well mt-2 flex items-center justify-between rounded-sm px-2.5 py-1.5 font-mono text-[10px] tabular-nums">
                <span className="dyno-text-muted">当前 Rs_eff</span>
                <span className="font-semibold dyno-accent-text">
                  {Number.isFinite(rsEff)
                    ? `${rsEff.toFixed(4)} Ω ${params.rsEffOverrideOhm ? '(±15% 微调)' : '(锁定基准)'}`
                    : '--'}
                </span>
              </div>
            </div>
          )}
        </div>

        {/* 3. Inverter & Harness */}
        <div className="py-1.5">
          <SectionHeader
            title="驱动器与母线线损"
            open={openSec.inv}
            filled={filledMap.inv}
            badgeText={badgeLabel}
            onToggle={() => setOpenSec((s) => ({ ...s, inv: !s.inv }))}
          />
          {openSec.inv && (
            <div className="space-y-0.5 pb-2">
              <NumberField
                label="静态偏置 I_idle"
                unit="A"
                hint="选填；控制板与驱动芯片静态母线电流偏置"
                value={params.iIdleA}
                step={0.005}
                min={0}
                precision={3}
                onChange={(v) => update({ iIdleA: Number.isFinite(v) ? Math.max(0, v) : Number.NaN })}
                scopeField={{ fieldId: 'sidebar.iIdleA', kind: 'current', targetUnit: 'A' }}
              />
              <NumberField
                label="逆变器级效率 η_inv"
                hint="选填，范围 0 < η ≤ 1；留空或设为 1 表示不计逆变器损耗修正"
                value={params.etaInv}
                step={0.005}
                min={0.001}
                max={1}
                precision={3}
                onChange={(v) => update({ etaInv: Number.isFinite(v) ? Math.min(1, Math.max(0.001, v)) : Number.NaN })}
              />
              <NumberField
                label="零漂死区 I_deadband"
                unit="A"
                hint="选填；母线电流采样零漂死区阈值"
                value={params.iDeadbandA}
                step={0.005}
                min={0}
                precision={3}
                onChange={(v) => update({ iDeadbandA: Number.isFinite(v) ? Math.max(0, v) : Number.NaN })}
              />
              <NumberField
                label="线束内阻 R_line"
                unit="Ω"
                hint="选填；电源至控制器母线线束等效内阻"
                value={params.rLineOhm}
                step={0.005}
                min={0}
                precision={3}
                onChange={(v) => update({ rLineOhm: Number.isFinite(v) ? Math.max(0, v) : Number.NaN })}
              />
              {(auxEstimates?.iIdleEstA !== null || auxEstimates?.rLineEstOhm !== null) && auxEstimates && (
                <div className="dyno-well mt-2 rounded-sm border dyno-border px-2.5 py-2 space-y-1.5 text-[10.5px]">
                  <div className="font-medium dyno-text-secondary">测功表辅助反推建议（选填参考）</div>
                  {auxEstimates.iIdleEstA !== null && (
                    <div className="flex items-center justify-between gap-2 font-mono">
                      <span className="dyno-text-muted" title={auxEstimates.iIdleNote}>
                        I_idle ≈ <strong className="dyno-accent-text">{auxEstimates.iIdleEstA.toFixed(3)} A</strong>
                      </span>
                      <button
                        type="button"
                        onClick={() => update({ iIdleA: auxEstimates.iIdleEstA! })}
                        className="dyno-btn-ghost rounded-xs border px-1.5 py-0.5 text-[10px] cursor-pointer"
                      >
                        采用
                      </button>
                    </div>
                  )}
                  {auxEstimates.rLineEstOhm !== null && (
                    <div className="flex items-center justify-between gap-2 font-mono">
                      <span className="dyno-text-muted" title={auxEstimates.rLineNote}>
                        R_line ≈ <strong className="dyno-accent-text">{auxEstimates.rLineEstOhm.toFixed(4)} Ω</strong>
                      </span>
                      <button
                        type="button"
                        onClick={() => update({ rLineOhm: auxEstimates.rLineEstOhm! })}
                        className="dyno-btn-ghost rounded-xs border px-1.5 py-0.5 text-[10px] cursor-pointer"
                      >
                        采用
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 4. Vq_cmd Dead-time & MOSFET Drop */}
        <div className="py-1.5">
          <SectionHeader
            title="Vq_cmd 管压降与死区（选填）"
            open={openSec.drop}
            filled={filledMap.drop}
            badgeText={badgeLabel}
            onToggle={() => setOpenSec((s) => ({ ...s, drop: !s.drop }))}
          />
          {openSec.drop && (
            <div className="space-y-0.5 pb-2">
              <div className="dyno-well mb-1.5 rounded-sm px-2 py-1.5 text-[10px] leading-relaxed dyno-text-muted">
                仅在评估高速电压饱和裕量、MOS 热交接或 PWM 死区补偿时需要填写；留空按 0 处理，不影响常规扭矩与效率标定。
              </div>
              <NumberField
                label="MOSFET Rds(on)"
                unit="mΩ"
                hint="选填；单管导通电阻，用于估算 MOSFET 导通压降"
                value={params.rdsOnMOhm}
                step={0.5}
                min={0}
                precision={1}
                onChange={(v) => update({ rdsOnMOhm: Number.isFinite(v) ? Math.max(0, v) : Number.NaN })}
              />
              <NumberField
                label="死区时间 t_dead"
                unit="ns"
                hint="选填；上下桥臂换流死区时间"
                value={params.tDeadNs}
                step={10}
                min={0}
                precision={0}
                onChange={(v) => update({ tDeadNs: Number.isFinite(v) ? Math.max(0, v) : Number.NaN })}
              />
              <NumberField
                label="PWM 载波 f_sw"
                unit="kHz"
                hint="当死区时间 t_dead > 0 时必需，用于计算死区电压损失"
                value={params.fSwKhz}
                step={1}
                min={0}
                precision={1}
                onChange={(v) => update({ fSwKhz: Number.isFinite(v) ? Math.max(0, v) : Number.NaN })}
                scopeField={{ fieldId: 'sidebar.fSwKhz', kind: 'frequency', targetUnit: 'kHz' }}
              />
              <NumberField
                label="体二极管压降 V_sd"
                unit="V"
                hint="选填；死区续流期间 MOSFET 体二极管正向压降"
                value={params.vSdV}
                step={0.05}
                min={0}
                precision={2}
                onChange={(v) => update({ vSdV: Number.isFinite(v) ? Math.max(0, v) : Number.NaN })}
              />
            </div>
          )}
        </div>
      </div>
    </aside>
  );
};
