import { usesRl } from '../../modules/mosSelector/physics/steadyRl';
import { DEFAULT_VGS_CLAMP_ZENER, isPmosDevice, resolveEffectiveVgsBounds } from '../../modules/mosSelector/polarity';
import { useState } from 'react';
import { ChevronDown, ChevronRight, Copy, Play, RotateCcw, Save, Trash2 } from 'lucide-react';
import type {
  AutomotivePreset,
  BridgeSide,
  MosfetDevice,
  OperatingConfig,
  SavedConfigPreset,
  SideGateDriveParams,
} from '../../modules/mosSelector/types';
import {
  AUTOMOTIVE_PRESETS,
  extractHighSideGateDrive,
  hasAsymmetricBridgeGateDrive,
  resolveSideGateDrive,
} from '../../modules/mosSelector/presets';
import { BoundedParamRow } from './BoundedParamRow';

interface ConfigSidebarProps {
  cfg: OperatingConfig;
  activeDevice?: MosfetDevice;
  activePresetId: string | null;
  savedConfigs: SavedConfigPreset[];
  activeSavedConfigId: string | null;
  isDirty: boolean;
  onChange: (patch: Partial<OperatingConfig>) => void;
  onApplyPreset: (preset: AutomotivePreset) => void;
  onSaveSidebarConfig: (name: string) => void;
  onSelectSavedConfig: (id: string) => void;
  onDeleteSavedConfig: (id: string) => void;
  onResetConfig: () => void;
  onRunCompute: () => void;
}

const TOPO_SHORT: Record<OperatingConfig['topology'], string> = {
  THREE_PHASE_SVPWM: '三相SVPWM',
  HALF_BRIDGE_SYNC: '半桥同步',
  SINGLE_SWITCH: '单管PWM',
  STATIC_SWITCH: '常通开关',
};

function loadLabel(c: OperatingConfig) {
  return usesRl(c) ? `${c.loadRMilliohm}mΩ/${c.loadLUh}µH` : `${c.iload.typ}A`;
}

function ScalarField({
  id,
  label,
  value,
  step = 1,
  min,
  max,
  unit,
  onChange,
}: {
  id: string;
  label: string;
  value: number;
  step?: number | 'any';
  min?: number;
  max?: number;
  unit?: string;
  onChange: (v: number) => void;
}) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-[11.5px] font-medium text-fg-secondary leading-tight">
        {label}
        {unit ? <span className="text-fg-muted ml-1 font-mono">{unit}</span> : null}
      </label>
      <input
        id={id}
        type="number"
        step={step}
        min={min}
        max={max}
        value={Number.isFinite(value) ? value : 0}
        onChange={(e) => {
          const parsed = parseFloat(e.target.value);
          if (Number.isFinite(parsed)) onChange(parsed);
        }}
        className="w-full rounded-md border border-line-strong bg-elevated px-2.5 py-1.5 font-mono text-xs tabular-nums text-fg focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20"
      />
    </div>
  );
}

export function ConfigSidebar({
  cfg,
  activeDevice,
  activePresetId,
  savedConfigs,
  activeSavedConfigId,
  isDirty,
  onChange,
  onApplyPreset,
  onSaveSidebarConfig,
  onSelectSavedConfig,
  onDeleteSavedConfig,
  onResetConfig,
  onRunCompute,
}: ConfigSidebarProps) {
  const [showAdvancedWcca, setShowAdvancedWcca] = useState(false);
  const [saveName, setSaveName] = useState('');
  const [gateDriveTab, setGateDriveTab] = useState<BridgeSide>('HIGH_SIDE');

  const isStatic = cfg.topology === 'STATIC_SWITCH';
  const isThreePhase = cfg.topology === 'THREE_PHASE_SVPWM';
  const isHalfBridge = cfg.topology === 'HALF_BRIDGE_SYNC';
  const isBridge = isHalfBridge || isThreePhase;
  const isSingle = cfg.topology === 'SINGLE_SWITCH';
  const isActivePmos = activeDevice ? isPmosDevice(activeDevice) : false;
  const effVgs = resolveEffectiveVgsBounds(cfg);

  const activeDriveSide: BridgeSide = isBridge ? gateDriveTab : 'HIGH_SIDE';
  const activeDrive = resolveSideGateDrive(cfg, activeDriveSide);
  const isAsymDrive = isBridge && hasAsymmetricBridgeGateDrive(cfg);

  const handleSideGateChange = <K extends keyof SideGateDriveParams>(
    key: K,
    val: SideGateDriveParams[K],
  ) => {
    if (!isBridge) {
      onChange({ [key]: val });
      return;
    }
    if (activeDriveSide === 'HIGH_SIDE') {
      onChange({
        [key]: val,
        lowSideGateDrive: cfg.lowSideGateDrive ?? extractHighSideGateDrive(cfg),
      });
    } else {
      onChange({
        lowSideGateDrive: {
          ...resolveSideGateDrive(cfg, 'LOW_SIDE'),
          [key]: val,
        },
      });
    }
  };

  const handleSyncBridgeDrive = () => {
    if (!isBridge) return;
    if (activeDriveSide === 'HIGH_SIDE') {
      onChange({ lowSideGateDrive: undefined });
    } else {
      const ls = resolveSideGateDrive(cfg, 'LOW_SIDE');
      onChange({ ...ls, lowSideGateDrive: undefined });
    }
  };

  const currentSelectValue = activeSavedConfigId
    ? `saved:${activeSavedConfigId}`
    : activePresetId
      ? `preset:${activePresetId}`
      : '';

  const handleSelectMenuChange = (val: string) => {
    if (!val) return;
    if (val.startsWith('saved:')) {
      const id = val.slice('saved:'.length);
      onSelectSavedConfig(id);
      const found = savedConfigs.find((c) => c.id === id);
      if (found) setSaveName(found.name);
    } else if (val.startsWith('preset:')) {
      const id = val.slice('preset:'.length);
      const found = AUTOMOTIVE_PRESETS.find((p) => p.id === id);
      if (found) onApplyPreset(found);
    }
  };

  const handleSaveCurrentConfig = () => {
    const defaultLabel = `${TOPO_SHORT[cfg.topology]}_${cfg.fswKhz}kHz_${loadLabel(cfg)}`;
    const targetName = saveName.trim() || defaultLabel;
    onSaveSidebarConfig(targetName);
    setSaveName(targetName);
  };

  return (
    <aside
      aria-label="车载 12V 工况与驱动参数配置"
      className="w-full lg:w-[348px] xl:w-[360px] shrink-0 bg-elevated border border-line rounded-lg divide-y divide-line"
    >
      {/* 顶部计算触发栏 */}
      <div className="p-3 bg-elevated rounded-t-lg space-y-1.5 lg:sticky lg:top-12 z-10">
        <button
          id="btn_sidebar_compute"
          type="button"
          onClick={onRunCompute}
          className={`w-full inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
            isDirty
              ? 'bg-accent hover:bg-accent-hover text-accent-fg ring-2 ring-accent/30'
              : 'bg-panel hover:bg-hover text-fg border border-line-strong'
          }`}
        >
          <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
          <span>{isDirty ? '应用参数并开始计算' : '重新计算 WCCA'}</span>
        </button>
        <div className="text-[11px] text-fg-muted text-center">
          {isDirty ? '检测到工况或器件改动，点击按钮刷新图表与结果' : '当前曲线与评估数据已为最新计算结果'}
        </div>
      </div>

      {/* 已保存工况选择菜单 + 车载 12V 预设 */}
      <div className="p-3.5 space-y-2.5">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold text-fg tracking-tight">
            左侧工况菜单与保存
          </h2>
          <button
            type="button"
            onClick={onResetConfig}
            className="inline-flex items-center gap-1 text-[11.5px] text-fg-muted hover:text-fg transition-colors cursor-pointer"
            title="恢复默认 12V 三相工况参数"
          >
            <RotateCcw className="w-3 h-3" aria-hidden="true" />
            <span>重置</span>
          </button>
        </div>

        {/* 下拉选择菜单：一键切换自己保存的左侧工况或内置预设 */}
        <div className="flex items-center gap-1.5">
          <select
            id="sidebar_saved_config_select"
            aria-label="选择已保存的左侧工况或内置预设"
            value={currentSelectValue}
            onChange={(e) => handleSelectMenuChange(e.target.value)}
            className="flex-1 min-w-0 rounded-md border border-line-strong bg-elevated px-2.5 py-1.5 text-xs text-fg focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20"
          >
            <option value="">
              {savedConfigs.length > 0
                ? `— 当前为自定义参数（共 ${savedConfigs.length} 套已存）—`
                : '— 选择已保存工况或内置预设 —'}
            </option>
            {savedConfigs.length > 0 && (
              <optgroup label={`我保存的左侧工况 (${savedConfigs.length})`}>
                {savedConfigs.map((item) => (
                  <option key={item.id} value={`saved:${item.id}`}>
                    {item.name} · {TOPO_SHORT[item.config.topology]} {item.config.fswKhz}kHz/{loadLabel(item.config)}
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label="车载 12V 内置典型电路">
              {AUTOMOTIVE_PRESETS.map((preset) => (
                <option key={preset.id} value={`preset:${preset.id}`}>
                  {preset.name}
                </option>
              ))}
            </optgroup>
          </select>

          {activeSavedConfigId && (
            <button
              id="btn_delete_saved_config"
              type="button"
              onClick={() => {
                onDeleteSavedConfig(activeSavedConfigId);
                setSaveName('');
              }}
              aria-label="删除当前选中的已保存工况"
              title="删除当前选中的已保存工况"
              className="shrink-0 inline-flex items-center justify-center p-1.5 rounded-md border border-line-strong bg-elevated text-fg-muted hover:border-rose-300 dark:border-rose-700/60 hover:bg-rose-50 dark:bg-rose-950/35 hover:text-rose-700 dark:text-rose-400 transition-colors cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          )}
        </div>

        {/* 保存当前左侧填写的所有工况参数 */}
        <div className="flex items-center gap-1.5">
          <input
            id="sidebar_save_config_name"
            aria-label="新保存工况名称"
            type="text"
            value={saveName}
            onChange={(e) => setSaveName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleSaveCurrentConfig();
              }
            }}
            placeholder="输入名称保存当前左侧数据..."
            className="flex-1 min-w-0 rounded-md border border-line-strong bg-well/75 px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-muted focus:bg-elevated focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20"
          />
          <button
            id="btn_save_sidebar_config"
            type="button"
            onClick={handleSaveCurrentConfig}
            className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-blue-600 bg-blue-600 hover:bg-accent text-accent-fg text-xs font-medium transition-colors cursor-pointer whitespace-nowrap"
          >
            <Save className="w-3 h-3" aria-hidden="true" />
            <span>保存工况</span>
          </button>
        </div>

        {/* 快捷预设按钮 */}
        <div className="grid grid-cols-2 gap-1.5 pt-1 border-t border-line">
          {AUTOMOTIVE_PRESETS.map((preset) => {
            const active = activePresetId === preset.id && !activeSavedConfigId;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => onApplyPreset(preset)}
                title={preset.shortDesc}
                className={`text-left px-2.5 py-1.5 rounded-md border text-[11.5px] font-medium transition-colors cursor-pointer leading-snug ${
                  active
                    ? 'border-accent bg-accent/12/70 text-fg'
                    : 'border-line bg-panel text-fg-secondary hover:border-line-strong hover:bg-hover/70'
                }`}
              >
                <div className="truncate">{preset.name}</div>
              </button>
            );
          })}
        </div>
      </div>

      {/* 主功率与 12V 电源边界（除频率外全参数 Min/Typ/Max） */}
      <div className="p-3.5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-xs font-semibold text-fg">主功率拓扑与三值工况边界</h2>
          <span className="text-[10.5px] text-fg-muted">±% 自动或直输</span>
        </div>

        <div className="grid grid-cols-1 gap-2">
          <div className="flex flex-col gap-1">
            <label htmlFor="cfg_topology" className="text-[11.5px] font-medium text-fg-secondary">
              驱动拓扑类型
            </label>
            <select
              id="cfg_topology"
              value={cfg.topology}
              onChange={(e) => onChange({ topology: e.target.value as OperatingConfig['topology'] })}
              className="w-full rounded-md border border-line-strong bg-elevated px-2.5 py-1.5 text-xs text-fg focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20"
            >
              <option value="THREE_PHASE_SVPWM">三相逆变器 (SVPWM / FOC)</option>
              <option value="HALF_BRIDGE_SYNC">半桥 / H桥同步整流</option>
              <option value="SINGLE_SWITCH">单管硬开关 PWM（高边/低边）</option>
              <option value="STATIC_SWITCH">常通电子开关 / 防反接（100%直通）</option>
            </select>
          </div>

          {isBridge && (
            <div className="flex flex-col gap-1">
              <label htmlFor="cfg_bridgeSide" className="text-[11.5px] font-medium text-fg-secondary">
                {isHalfBridge ? '半桥评估管位' : '单管详情评估管位'}
              </label>
              <select
                id="cfg_bridgeSide"
                value={cfg.bridgeSide}
                onChange={(e) => onChange({ bridgeSide: e.target.value as OperatingConfig['bridgeSide'] })}
                className="w-full rounded-md border border-line-strong bg-elevated px-2.5 py-1.5 text-xs text-fg focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20"
              >
                {isHalfBridge ? (
                  <>
                    <option value="HIGH_SIDE">高边管（硬开关 + 吸收对管 Qrr）</option>
                    <option value="LOW_SIDE">低边管（同步整流 + 死区体二极管续流）</option>
                  </>
                ) : (
                  <>
                    <option value="HIGH_SIDE">上管 HS（整机总损耗按 3×HS + 3×LS 合计）</option>
                    <option value="LOW_SIDE">下管 LS（整机总损耗按 3×HS + 3×LS 合计）</option>
                  </>
                )}
              </select>
            </div>
          )}

          {(isSingle || isHalfBridge) && (
            <div className="flex flex-col gap-1">
              <label htmlFor="cfg_singleSwitchLoadType" className="text-[11.5px] font-medium text-fg-secondary">
                负载模型
              </label>
              <select
                id="cfg_singleSwitchLoadType"
                value={isHalfBridge && cfg.singleSwitchLoadType === 'RESISTIVE' ? 'INDUCTIVE' : cfg.singleSwitchLoadType}
                onChange={(e) =>
                  onChange({
                    singleSwitchLoadType: e.target.value as OperatingConfig['singleSwitchLoadType'],
                  })
                }
                className="w-full rounded-md border border-line-strong bg-elevated px-2.5 py-1.5 text-xs text-fg focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20"
              >
                <option value="INDUCTIVE">感性续流（恒流近似）</option>
                {isSingle && <option value="RESISTIVE">阻性负载（加热膜/灯泡/PTC，系数 1/6）</option>}
                <option value="RL">串联 RL（周期稳态）</option>
              </select>
            </div>
          )}
        </div>

        {/* 频率（单值） + 耐压降额 + 并联颗数 */}
        <div className="grid grid-cols-3 gap-2">
          {!isStatic ? (
            <ScalarField
              id="cfg_fswKhz"
              label="开关频率"
              unit="kHz"
              step={1}
              min={0}
              value={cfg.fswKhz}
              onChange={(v) => onChange({ fswKhz: Math.max(0, v) })}
            />
          ) : (
            <div className="flex flex-col gap-1">
              <span className="text-[11.5px] font-medium text-fg-muted">开关频率</span>
              <div className="rounded-md border border-line bg-panel px-2 py-1.5 font-mono text-xs text-fg-muted">
                0 kHz
              </div>
            </div>
          )}
          <ScalarField
            id="cfg_vdsDerating"
            label="耐压降额"
            unit="%"
            step={5}
            min={50}
            max={100}
            value={Math.round(cfg.vdsDeratingFactor * 100)}
            onChange={(v) => onChange({ vdsDeratingFactor: Math.min(1, Math.max(0.5, v / 100)) })}
          />
          <ScalarField
            id="cfg_parallelCount"
            label="并联颗数"
            unit="颗"
            step={1}
            min={1}
            max={8}
            value={cfg.parallelCount}
            onChange={(v) => onChange({ parallelCount: Math.max(1, Math.min(8, Math.round(v))) })}
          />
        </div>

        {cfg.parallelCount > 1 && (
          <div className="space-y-2.5">
            <ScalarField
              id="cfg_parallelImbalance"
              label="并联均流不平衡系数（Max WCCA）"
              unit="×"
              step={0.05}
              min={1}
              max={1.5}
              value={cfg.parallelImbalance}
              onChange={(v) => onChange({ parallelImbalance: Math.max(1, v) })}
            />
            {!isStatic && (
              <div className="space-y-1">
                <div className="text-[11.5px] font-medium text-fg-secondary">
                  并联 Gate 驱动定义（影响全部 PWM 拓扑）
                </div>
                <div
                  role="group"
                  aria-label="并联 Gate 驱动定义"
                  className="grid grid-cols-2 gap-1 p-0.5 bg-well rounded-md border border-line"
                >
                  {(
                    [
                      ['SHARED_DRIVER', '共用驱动总输出'],
                      ['PER_MOS_INDEPENDENT', '每颗独立驱动'],
                    ] as const
                  ).map(([mode, label]) => {
                    const active = (cfg.parallelGateDriveMode ?? 'SHARED_DRIVER') === mode;
                    return (
                      <button
                        key={mode}
                        type="button"
                        id={`btn_parallel_gate_${mode.toLowerCase()}`}
                        aria-pressed={active}
                        onClick={() => onChange({ parallelGateDriveMode: mode })}
                        className={`px-2 py-1 text-[11px] font-medium rounded-sm transition-colors cursor-pointer ${
                          active
                            ? 'bg-elevated text-fg font-semibold border border-line-strong'
                            : 'text-fg-secondary hover:text-fg border border-transparent'
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
                <p className="text-[10.5px] text-fg-muted leading-snug">
                  {(cfg.parallelGateDriveMode ?? 'SHARED_DRIVER') === 'SHARED_DRIVER'
                    ? cfg.driveMode === 'CC'
                      ? `共用 1 路恒流预驱：每颗 MOS 实际分摊 I_source/I_sink ÷ ${cfg.parallelCount}，关断保持 R_pd × ${cfg.parallelCount}。`
                      : `共用 1 路电压预驱：每颗 MOS 实际分摊预驱内阻 Rdrv_on/off × ${cfg.parallelCount}（外置分立 Rg 不倍增）。`
                    : `每颗并联 MOS 各由独立通道驱动，设定电流/预驱内阻按单颗独立生效。`}
                </p>
              </div>
            )}
          </div>
        )}

        <div className="space-y-3 pt-1 border-t border-line">
          <BoundedParamRow
            idPrefix="cfg_vbus"
            label="稳态供电母线 Vbus"
            unit="V"
            step="any"
            minBound={0.1}
            value={cfg.vbus}
            onChange={(vbus) => onChange({ vbus })}
          />

          {usesRl(cfg) ? (
            <div className="rounded-md bg-well/80 border border-accent/35 p-2.5 space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <ScalarField
                  id="cfg_rl_r"
                  label="绕组电阻 R"
                  unit="mΩ"
                  min={0}
                  step="any"
                  value={cfg.loadRMilliohm}
                  onChange={(loadRMilliohm) => onChange({ loadRMilliohm })}
                />
                <ScalarField
                  id="cfg_rl_l"
                  label="绕组电感 L"
                  unit="µH"
                  min={0}
                  step="any"
                  value={cfg.loadLUh}
                  onChange={(loadLUh) => onChange({ loadLUh })}
                />
              </div>
              <p className="text-[11.5px] leading-relaxed text-fg-secondary">
                输入工作温度下的整路 R、L。按母线、占空比和频率求稳态电流，反电动势为零。
                {isHalfBridge ? '按同型号上下管同步续流。' : '外部续流管压降以本管 Vsd 估算。'}
              </p>
              {!(cfg.loadRMilliohm > 0 && cfg.loadLUh > 0 && cfg.fswKhz > 0) && (
                <p className="text-xs text-rose-500 font-medium">R、L 和频率都必须大于零。</p>
              )}
            </div>
          ) : (
            <BoundedParamRow
              idPrefix="cfg_iload"
              label={isThreePhase ? '相电流 Iph_rms' : '总负载电流 Id'}
              unit="A"
              step="any"
              minBound={0}
              value={cfg.iload}
              onChange={(iload) => onChange({ iload })}
            />
          )}

          {(isHalfBridge || isSingle) && (
            <div className="space-y-1">
              <BoundedParamRow
                idPrefix="cfg_duty"
                label={isHalfBridge ? 'PWM 指令占空比 D' : 'PWM 占空比 D'}
                unit="%"
                step="any"
                minBound={0}
                maxBound={100}
                value={cfg.dutyPct}
                onChange={(dutyPct) => onChange({ dutyPct })}
              />
              {isHalfBridge && (
                <p className="text-[10.5px] text-fg-muted leading-snug">
                  指令 D 经对称死区后：单边死区上限为 min(D, 1−D)·T，超限时自动限幅并告警（不改写输入值）；D_hs + D_ls + D_dead 恒等于 100%。
                </p>
              )}
            </div>
          )}

          {(isThreePhase || isHalfBridge) && (
            <BoundedParamRow
              idPrefix="cfg_tdead"
              label="死区时间 t_dead"
              unit="ns"
              step="any"
              minBound={0}
              value={cfg.tdeadNs}
              onChange={(tdeadNs) => onChange({ tdeadNs })}
            />
          )}

          {isThreePhase && (() => {
            const mod = cfg.dynoModulation ?? {
              mode: 'SVPWM' as const,
              normalizedDepth: 0.8,
              phaseOffsetDeg: 0,
            };
            const updateMod = (patch: Partial<typeof mod>) =>
              onChange({
                dynoModulation: {
                  ...mod,
                  ...patch,
                },
              });
            return (
              <div className="rounded-md border border-line bg-well/65 p-2.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11.5px] font-semibold text-fg">三相调制方式与调制度</span>
                  <div
                    role="group"
                    aria-label="三相调制方式"
                    className="grid grid-cols-2 gap-0.5 p-0.5 bg-elevated rounded-sm border border-line"
                  >
                    {(['SVPWM', 'DPWM1'] as const).map((m) => {
                      const active = mod.mode === m;
                      return (
                        <button
                          key={m}
                          type="button"
                          id={`btn_3ph_mod_${m.toLowerCase()}`}
                          aria-pressed={active}
                          onClick={() => updateMod({ mode: m })}
                          className={`px-2 py-0.5 text-[11px] font-mono font-medium rounded-xs transition-colors cursor-pointer ${
                            active
                              ? 'bg-accent text-accent-fg font-semibold'
                              : 'text-fg-secondary hover:text-fg'
                          }`}
                        >
                          {m}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <ScalarField
                    id="cfg_mod_depth"
                    label="归一化调制度 M"
                    step={0.05}
                    min={0}
                    max={1}
                    value={mod.normalizedDepth}
                    onChange={(v) => updateMod({ normalizedDepth: Math.min(1, Math.max(0, v)) })}
                  />
                  <ScalarField
                    id="cfg_mod_phase"
                    label="电压超前相角 φ"
                    unit="°"
                    step={5}
                    min={-180}
                    max={180}
                    value={mod.phaseOffsetDeg}
                    onChange={(v) => updateMod({ phaseOffsetDeg: Math.min(180, Math.max(-180, v)) })}
                  />
                </div>
                <p className="text-[10.5px] text-fg-muted leading-snug">
                  直接驱动 WCCA 144 点全电周期载波积分（含窄脉宽/死区吞没及 DPWM1 60° 钳位），并与六管波形联动。
                </p>
              </div>
            );
          })()}
        </div>

        {isSingle && cfg.singleSwitchLoadType !== 'RESISTIVE' && (
          <label className="flex items-center gap-2 text-xs text-fg-secondary cursor-pointer pt-0.5">
            <input
              type="checkbox"
              checked={cfg.singleSwitchHasQrr}
              onChange={(e) => onChange({ singleSwitchHasQrr: e.target.checked })}
              className="rounded border-line-strong accent-[var(--accent)]"
            />
            <span>感性负载续流管计入反向恢复 Qrr 损耗</span>
          </label>
        )}
      </div>

      {/* 栅极驱动参数（支持手动 |Vgs| 与 Vbus 钳位联动） */}
      <div className="p-3.5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-xs font-semibold text-fg">栅极驱动电路参数</h2>
          {isStatic ? (
            <span className="font-mono text-[11px] text-fg-muted">
              直通模式 · 仅需 |Vgs|
            </span>
          ) : (
            <select
              id="cfg_driveMode"
              aria-label="驱动模式"
              value={cfg.driveMode}
              onChange={(e) => onChange({ driveMode: e.target.value as OperatingConfig['driveMode'] })}
              className="rounded-md border border-line-strong bg-elevated px-2 py-1 text-[11.5px] text-fg focus:border-accent focus:outline-none"
            >
              <option value="CC">恒流预驱 (Idrive)</option>
              <option value="VR">电压源 + 电阻</option>
            </select>
          )}
        </div>

        {/* |Vgs| 来源模式切换：手动输入 vs 随 Vbus 稳压管钳位联动 */}
        <div
          role="group"
          aria-label="栅极驱动电压来源模式"
          className="grid grid-cols-2 gap-1 p-0.5 bg-well rounded-md border border-line"
        >
          {(
            [
              ['MANUAL', '手动输入 |Vgs|'],
              ['VBUS_CLAMP', '随 Vbus 钳位联动'],
            ] as const
          ).map(([mode, label]) => {
            const active = cfg.vgsDriveMode === mode;
            return (
              <button
                key={mode}
                type="button"
                id={`btn_vgs_mode_${mode.toLowerCase()}`}
                aria-pressed={active}
                onClick={() => onChange({ vgsDriveMode: mode })}
                className={`px-2 py-1 text-[11.5px] font-medium rounded-sm transition-colors cursor-pointer ${
                  active
                    ? 'bg-elevated text-fg font-semibold border border-line-strong'
                    : 'text-fg-secondary hover:text-fg border border-transparent'
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>

        {cfg.vgsDriveMode === 'MANUAL' ? (
          <BoundedParamRow
            idPrefix="cfg_vgs"
            label={isActivePmos ? '栅极驱动幅值 |Vgs|' : '驱动电压 |Vgs|'}
            unit="V"
            step="any"
            minBound={0}
            maxBound={30}
            hint={isActivePmos ? '按正幅值输入（如 10V 代表 PMOS Vgs = -10V）' : undefined}
            value={cfg.vgs}
            onChange={(vgs) => onChange({ vgs })}
          />
        ) : (
          <div className="space-y-2.5">
            <BoundedParamRow
              idPrefix="cfg_vgsClampZener"
              label="稳压管钳位 |V_zener|"
              unit="V"
              step="any"
              minBound={1}
              maxBound={30}
              hint="PMOS 栅源间稳压管/齐纳钳位电压（按正幅值）"
              value={cfg.vgsClampZener ?? DEFAULT_VGS_CLAMP_ZENER}
              onChange={(vgsClampZener) => onChange({ vgsClampZener })}
            />
            <div className="grid grid-cols-2 gap-2">
              <ScalarField
                id="cfg_vgsClampDropV"
                label="下拉压降 V_drop"
                unit="V"
                step={0.1}
                min={0}
                max={10}
                value={cfg.vgsClampDropV ?? 0.3}
                onChange={(v) => onChange({ vgsClampDropV: Math.max(0, v) })}
              />
              <ScalarField
                id="cfg_vgsClampDivider"
                label="分压系数 k_div"
                unit="×"
                step={0.05}
                min={0.1}
                max={1}
                value={cfg.vgsClampDivider ?? 1.0}
                onChange={(v) => onChange({ vgsClampDivider: Math.min(1, Math.max(0.05, v)) })}
              />
            </div>
            <div className="rounded-sm border border-line bg-panel px-2.5 py-2 space-y-1 font-mono text-[11px] tabular-nums">
              <div className="text-fg font-medium">
                生效 |Vgs|：Min {effVgs.min.toFixed(2)}V · Typ {effVgs.typ.toFixed(2)}V · Max {effVgs.max.toFixed(2)}V
              </div>
              <div className="text-[10.5px] text-fg-muted leading-snug">
                冷启动 Vbus_min={cfg.vbus.min}V {effVgs.minClamped ? '→ 钳位主导' : '→ 母线欠压限幅'} · 高母线峰值 {effVgs.peakAtVbusMax.toFixed(2)}V
              </div>
            </div>
          </div>
        )}

        {!isStatic && isBridge && (
          <div className="pt-1 border-t border-line space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-fg-secondary">
                上下管独立驱动参数
                <span className="ml-1.5 text-[10.5px] font-normal text-fg-muted">
                  ({isAsymDrive ? '当前独立' : '当前同参'})
                </span>
              </span>
              <button
                type="button"
                id="btn_sync_bridge_gate_drive"
                onClick={handleSyncBridgeDrive}
                title={
                  activeDriveSide === 'HIGH_SIDE'
                    ? '将当前上管驱动参数复制到下管'
                    : '将当前下管驱动参数复制到上管'
                }
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] text-accent hover:bg-hover/70 transition-colors cursor-pointer"
              >
                <Copy className="w-3 h-3" aria-hidden="true" />
                <span>{activeDriveSide === 'HIGH_SIDE' ? '同步到下管' : '同步到上管'}</span>
              </button>
            </div>
            <div
              role="tablist"
              aria-label="上下管独立栅极驱动参数切换"
              className="grid grid-cols-2 gap-1 p-0.5 bg-well rounded-md border border-line"
            >
              {(
                [
                  ['HIGH_SIDE', '上管 HS'],
                  ['LOW_SIDE', '下管 LS'],
                ] as const
              ).map(([side, label]) => {
                const active = activeDriveSide === side;
                return (
                  <button
                    key={side}
                    type="button"
                    role="tab"
                    id={`tab_gate_drive_${side.toLowerCase()}`}
                    aria-selected={active}
                    onClick={() => setGateDriveTab(side)}
                    className={`px-2 py-1 text-[11.5px] font-medium rounded-sm transition-colors cursor-pointer ${
                      active
                        ? 'bg-elevated text-fg font-semibold border border-line-strong'
                        : 'text-fg-secondary hover:text-fg border border-transparent'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {!isStatic && (cfg.driveMode === 'CC' ? (
          <div className="space-y-3">
            <BoundedParamRow
              idPrefix={activeDriveSide === 'LOW_SIDE' ? 'cfg_ls_iSource' : 'cfg_iSource'}
              label="拉电流 I_source"
              unit="mA"
              step="any"
              minBound={0}
              hint="支持任意大于等于 0 的数值（含小数），无步进或下限锁定"
              value={activeDrive.iSourceMa}
              onChange={(v) => handleSideGateChange('iSourceMa', v)}
            />
            <BoundedParamRow
              idPrefix={activeDriveSide === 'LOW_SIDE' ? 'cfg_ls_iSink' : 'cfg_iSink'}
              label="灌电流 I_sink"
              unit="mA"
              step="any"
              minBound={0}
              hint="支持任意大于等于 0 的数值（含小数），无步进或下限锁定"
              value={activeDrive.iSinkMa}
              onChange={(v) => handleSideGateChange('iSinkMa', v)}
            />
            <BoundedParamRow
              idPrefix={activeDriveSide === 'LOW_SIDE' ? 'cfg_ls_rgExtCC' : 'cfg_rgExtCC'}
              label="外置栅极电阻 Rg"
              unit="Ω"
              step="any"
              minBound={0}
              value={activeDrive.rgExtCC}
              onChange={(v) => handleSideGateChange('rgExtCC', v)}
            />
            <BoundedParamRow
              idPrefix={activeDriveSide === 'LOW_SIDE' ? 'cfg_ls_rPdCC' : 'cfg_rPdCC'}
              label="关断保持 R_pd"
              hint="仅用于米勒误导通校核"
              unit="Ω"
              step="any"
              minBound={0}
              value={activeDrive.rPdCC}
              onChange={(v) => handleSideGateChange('rPdCC', v)}
            />
            <p className="text-[11px] leading-relaxed text-fg-muted">
              假设 VCP 余量足够，充电按设定拉电流。放电取 I_sink 与 Vgs(t)/(Rg_ext + Rg_int) 中较小值。R_pd 仅用于关断保持时的米勒校核。
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            <BoundedParamRow
              idPrefix={activeDriveSide === 'LOW_SIDE' ? 'cfg_ls_rgOn' : 'cfg_rgOn'}
              label="外部开通电阻 Rg_on"
              unit="Ω"
              step="any"
              minBound={0}
              value={activeDrive.rgOn}
              onChange={(v) => handleSideGateChange('rgOn', v)}
            />
            <BoundedParamRow
              idPrefix={activeDriveSide === 'LOW_SIDE' ? 'cfg_ls_rgOff' : 'cfg_rgOff'}
              label="外部关断电阻 Rg_off"
              unit="Ω"
              step="any"
              minBound={0}
              value={activeDrive.rgOff}
              onChange={(v) => handleSideGateChange('rgOff', v)}
            />
            <BoundedParamRow
              idPrefix={activeDriveSide === 'LOW_SIDE' ? 'cfg_ls_rDrvOn' : 'cfg_rDrvOn'}
              label="预驱拉电阻 Rdrv_on"
              unit="Ω"
              step="any"
              minBound={0}
              value={activeDrive.rDrvOn}
              onChange={(v) => handleSideGateChange('rDrvOn', v)}
            />
            <BoundedParamRow
              idPrefix={activeDriveSide === 'LOW_SIDE' ? 'cfg_ls_rDrvOff' : 'cfg_rDrvOff'}
              label="预驱灌电阻 Rdrv_off"
              unit="Ω"
              step="any"
              minBound={0}
              value={activeDrive.rDrvOff}
              onChange={(v) => handleSideGateChange('rDrvOff', v)}
            />
          </div>
        ))}
      </div>

      {/* 固定结温 Tj（Min/Typ/Max）与缺失兜底系数 */}
      <div className="p-3.5 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold text-fg">WCCA 固定结温与缺失兜底</h2>
          <button
            type="button"
            onClick={() => setShowAdvancedWcca((s) => !s)}
            aria-expanded={showAdvancedWcca}
            className="inline-flex items-center gap-0.5 text-[11.5px] text-accent hover:text-accent-hover cursor-pointer"
          >
            {showAdvancedWcca ? (
              <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>{showAdvancedWcca ? '收起兜底' : '展开兜底'}</span>
          </button>
        </div>

        <BoundedParamRow
          idPrefix="cfg_tj"
          label="固定结温 Tj"
          unit="°C"
          step="any"
          minBound={-55}
          maxBound={200}
          value={cfg.tj}
          onChange={(tj) => onChange({ tj })}
        />

        {showAdvancedWcca && (
          <div className="grid grid-cols-3 gap-2 pt-1 border-t border-line">
            <ScalarField
              id="cfg_qrrHotFactor"
              label="高温 Qrr"
              unit="×"
              step={0.05}
              min={1}
              max={3}
              value={cfg.qrrHotFactor}
              onChange={(v) => onChange({ qrrHotFactor: Math.max(1, v) })}
            />
            <ScalarField
              id="cfg_maxFallback"
              label="Max 兜底"
              unit="×"
              step={0.05}
              min={1}
              max={2.5}
              value={cfg.maxFallback}
              onChange={(v) => onChange({ maxFallback: Math.max(1, v) })}
            />
            <ScalarField
              id="cfg_minFallback"
              label="Min 兜底"
              unit="×"
              step={0.05}
              min={0.3}
              max={1}
              value={cfg.minFallback}
              onChange={(v) => onChange({ minFallback: Math.min(1, Math.max(0.3, v)) })}
            />
          </div>
        )}
      </div>

    </aside>
  );
}
