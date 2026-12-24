import { readCurves, type SwitchingCurves } from '../../modules/mosSelector/physics/switchingCurves';
import { useMemo, useState } from 'react';
import { Copy, Check, Download, Plus, Trash2, Upload, CopyPlus, RotateCcw } from 'lucide-react';
import type { MosfetDevice, OperatingConfig, RdsOnPoint, RdsTempPoint } from '../../modules/mosSelector/types';
import { AI_EXTRACTION_PROMPT, DEFAULT_DEVICES } from '../../modules/mosSelector/presets';
import { isNum, resolveMosParams } from '../../modules/mosSelector/wccaEngine';
import { collectMissingDeviceFields, parseImportedMosJson } from '../../modules/mosSelector/jsonImport';
import { formatSignedRating, isPmosDevice, normalizeChannelType } from '../../modules/mosSelector/polarity';
import { SourceText } from './StatusText';
import { saveFileDesktopAware } from '../../modules/desktopBridge';

interface LibraryTabProps {
  devices: MosfetDevice[];
  activeIdx: number;
  cfg: OperatingConfig;
  onSelectActive: (idx: number) => void;
  onUpdateDevice: (idx: number, updated: MosfetDevice) => void;
  onImportDevices: (imported: MosfetDevice[]) => void;
  onAddDevice: (device: MosfetDevice) => void;
  onDeleteDevice: (idx: number) => void;
  onResetLibrary: () => void;
  onNotify?: (msg: string, tone?: 'info' | 'warn') => void;
}

type TripletPath =
  | { sec: 'static_params'; key: 'vgs_th_V' | 'vgs_plateau_V' | 'rg_int_Ohm' }
  | {
      sec: 'dynamic_params';
      key:
        | 'qg_total_nC'
        | 'qgs_nC'
        | 'qgs2_nC'
        | 'qgd_nC'
        | 'qoss_nC'
        | 'ciss_pF'
        | 'coss_pF'
        | 'crss_pF'
        | 'td_on_ns'
        | 'td_off_ns';
    }
  | { sec: 'body_diode'; key: 'vsd_V' | 'trr_ns' | 'qrr_nC' };

export function LibraryTab({
  devices,
  activeIdx,
  cfg,
  onSelectActive,
  onUpdateDevice,
  onImportDevices,
  onAddDevice,
  onDeleteDevice,
  onResetLibrary,
  onNotify,
}: LibraryTabProps) {
  const [jsonInput, setJsonInput] = useState('');
  const [importFeedback, setImportFeedback] = useState<{
    type: 'ok' | 'err';
    text: string;
    warnings?: string[];
  } | null>(null);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [copiedDeviceJson, setCopiedDeviceJson] = useState(false);
  const [channelFilter, setChannelFilter] = useState<'ALL' | 'N' | 'P'>('ALL');

  const mos = devices[activeIdx] || devices[0];
  const isActivePmos = isPmosDevice(mos);
  const resolved = useMemo(() => resolveMosParams(mos, cfg), [mos, cfg]);
  const liveMissingFields = useMemo(() => collectMissingDeviceFields(mos), [mos]);
  const nCount = useMemo(() => devices.filter((d) => !isPmosDevice(d)).length, [devices]);
  const pCount = devices.length - nCount;
  const filteredDevices = useMemo(
    () =>
      devices
        .map((d, idx) => ({ d, idx, isPmos: isPmosDevice(d) }))
        .filter((item) =>
          channelFilter === 'ALL' ? true : channelFilter === 'P' ? item.isPmos : !item.isPmos,
        ),
    [devices, channelFilter],
  );

  const copyTextToClipboard = async (text: string) => {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        throw new Error('Clipboard API unavailable');
      }
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
  };

  const handleCopyPrompt = async () => {
    await copyTextToClipboard(AI_EXTRACTION_PROMPT);
    setCopiedPrompt(true);
    setTimeout(() => setCopiedPrompt(false), 2200);
  };

  const handleCopyDeviceJson = async () => {
    await copyTextToClipboard(JSON.stringify(mos, null, 2));
    setCopiedDeviceJson(true);
    setTimeout(() => setCopiedDeviceJson(false), 2200);
  };

  const handleImportSubmit = () => {
    const res = parseImportedMosJson(jsonInput);
    if (res.error) {
      setImportFeedback({ type: 'err', text: res.error });
      return;
    }
    onImportDevices(res.devices);
    setImportFeedback({
      type: 'ok',
      text: `成功导入/更新 ${res.devices.length} 颗器件（${res.devices.map((d) => d.meta.part_number).join(', ')}），已在右侧展示全部参数与置信状态。`,
      warnings: res.warnings,
    });
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    try {
      const texts = await Promise.all(files.map((f) => f.text()));
      const combined = texts.join('\n\n');
      setJsonInput(combined);
      const parsed = parseImportedMosJson(combined);
      if (parsed.error) {
        setImportFeedback({ type: 'err', text: parsed.error });
      } else {
        onImportDevices(parsed.devices);
        setImportFeedback({
          type: 'ok',
          text: `已从 ${files.length} 个文件识别并导入/更新 ${parsed.devices.length} 颗器件（${parsed.devices.map((d) => d.meta.part_number).join(', ')}）。`,
          warnings: parsed.warnings,
        });
      }
    } catch (err) {
      setImportFeedback({
        type: 'err',
        text: `读取文件失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      e.target.value = '';
    }
  };

  const handleExportLibrary = async () => {
    const d = new Date();
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    const fname = `MOSFET_12V_Library_${stamp}.json`;
    try {
      const res = await saveFileDesktopAware(JSON.stringify(devices, null, 2), fname, {
        mimeType: 'application/json;charset=utf-8',
        filterName: 'MOSFET 器件库 JSON',
        extensions: ['json'],
      });
      if (res.canceled) return;
      if (res.saved) {
        onNotify?.(`已导出器件库 JSON：${res.path || res.fileName}`, 'info');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onNotify?.(`导出器件库失败：${msg}`, 'warn');
    }
  };

  const handleCloneActive = () => {
    const cloned = structuredClone(mos);
    cloned.meta.part_number = `${mos.meta.part_number}_Copy`;
    onAddDevice(cloned);
  };

  const handleAddBlank = () => {
    const blank: MosfetDevice = {
      schema_version: '2.0.0',
      meta: {
        part_number: `NEW_MOS_${devices.length + 1}`,
        manufacturer: 'Custom',
        package: 'TDSON-8',
        channel_type: 'N-Channel',
        vds_max_V: 40,
        vgs_max_V: 20,
        id_max_25C_A: 100,
        aec_q101: true,
      },
      static_params: {
        rds_on_table: [
          { vgs_V: 10, id_test_A: 50, tj_test_C: 25, min_mOhm: null, typ_mOhm: 2.0, max_mOhm: 2.5 },
          { vgs_V: 4.5, id_test_A: 50, tj_test_C: 25, min_mOhm: null, typ_mOhm: 2.8, max_mOhm: 3.5 },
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
        vgs_plateau_V: { min: null, typ: 3.0, max: null },
        rg_int_Ohm: { min: null, typ: 1.5, max: 2.3 },
      },
      dynamic_params: {
        test_cond: { vds_V: 20, id_A: 50, vgs_V: 10 },
        qg_total_nC: { min: null, typ: 50, max: 68 },
        qgs_nC: { min: null, typ: 14, max: null },
        qgs2_nC: { min: null, typ: 6, max: null },
        qgd_nC: { min: null, typ: 10, max: 16 },
        qoss_nC: { min: null, typ: 40, max: null },
        ciss_pF: { min: null, typ: 3500, max: 4600 },
        coss_pF: { min: null, typ: 950, max: 1300 },
        crss_pF: { min: null, typ: 70, max: 110 },
        td_on_ns: { min: null, typ: 12, max: 20 },
        td_off_ns: { min: null, typ: 32, max: 50 },
      },
      body_diode: {
        test_cond: { if_A: 50, didt_A_us: 100, vr_V: 20 },
        vsd_V: { min: null, typ: 0.85, max: 1.1 },
        vsd_temp_coeff_mV_C: -1.8,
        trr_ns: { min: null, typ: 40, max: null },
        qrr_nC: { min: null, typ: 42, max: null },
      },
      extraction_audit: {
        source_pdf_name: '',
        missing_fields: [],
        notes: '手动新建器件，请在右侧表格对照规格书逐项核对参数',
      },
    };
    onAddDevice(blank);
  };

  const updateMeta = (patch: Partial<MosfetDevice['meta']>) => {
    const next = structuredClone(mos);
    next.meta = { ...next.meta, ...patch };
    onUpdateDevice(activeIdx, next);
  };

  const updateTriplet = (path: TripletPath, field: 'min' | 'typ' | 'max', rawVal: string) => {
    const next = structuredClone(mos);
    const parsed = rawVal.trim() === '' ? null : parseFloat(rawVal);
    const val = parsed !== null && Number.isFinite(parsed) ? parsed : null;

    if (path.sec === 'static_params') {
      if (!next.static_params[path.key]) next.static_params[path.key] = {};
      next.static_params[path.key]![field] = val;
    } else if (path.sec === 'dynamic_params') {
      if (!next.dynamic_params[path.key]) next.dynamic_params[path.key] = {};
      next.dynamic_params[path.key]![field] = val;
    } else {
      if (!next.body_diode) next.body_diode = {};
      if (!next.body_diode[path.key]) next.body_diode[path.key] = {};
      next.body_diode[path.key]![field] = val;
    }
    onUpdateDevice(activeIdx, next);
  };

  const updateRdsRow = (rowIdx: number, field: keyof RdsOnPoint, rawVal: string) => {
    const next = structuredClone(mos);
    const parsed = rawVal.trim() === '' ? null : parseFloat(rawVal);
    const val = parsed !== null && Number.isFinite(parsed) ? parsed : null;
    if (field === 'vgs_V') {
      if (val !== null) next.static_params.rds_on_table[rowIdx].vgs_V = val;
    } else {
      next.static_params.rds_on_table[rowIdx][field] = val;
    }
    onUpdateDevice(activeIdx, next);
  };

  const addRdsRow = () => {
    const next = structuredClone(mos);
    next.static_params.rds_on_table.push({
      vgs_V: 4.5,
      id_test_A: 50,
      tj_test_C: 25,
      min_mOhm: null,
      typ_mOhm: 2.0,
      max_mOhm: 2.6,
    });
    onUpdateDevice(activeIdx, next);
  };

  const removeRdsRow = (rowIdx: number) => {
    const next = structuredClone(mos);
    if (next.static_params.rds_on_table.length <= 1) return;
    next.static_params.rds_on_table.splice(rowIdx, 1);
    onUpdateDevice(activeIdx, next);
  };

  const updateTempRow = (rowIdx: number, field: keyof RdsTempPoint, rawVal: string) => {
    const next = structuredClone(mos);
    const parsed = parseFloat(rawVal);
    if (!Number.isFinite(parsed)) return;
    if (!next.static_params.rds_temp_curve) next.static_params.rds_temp_curve = [];
    next.static_params.rds_temp_curve[rowIdx][field] = parsed;
    onUpdateDevice(activeIdx, next);
  };

  const addTempRow = () => {
    const next = structuredClone(mos);
    if (!next.static_params.rds_temp_curve) next.static_params.rds_temp_curve = [];
    next.static_params.rds_temp_curve.push({ tj_C: 150, k_norm: 1.65 });
    onUpdateDevice(activeIdx, next);
  };

  const removeTempRow = (rowIdx: number) => {
    const next = structuredClone(mos);
    if (!next.static_params.rds_temp_curve) return;
    next.static_params.rds_temp_curve.splice(rowIdx, 1);
    onUpdateDevice(activeIdx, next);
  };

  const parseNullableNumber = (rawVal: string): number | null => {
    if (rawVal.trim() === '') return null;
    const n = parseFloat(rawVal);
    return Number.isFinite(n) ? n : null;
  };

  const updateDynTestCond = (field: 'vds_V' | 'id_A' | 'vgs_V', rawVal: string) => {
    const next = structuredClone(mos);
    if (!next.dynamic_params.test_cond) next.dynamic_params.test_cond = {};
    next.dynamic_params.test_cond[field] = parseNullableNumber(rawVal);
    onUpdateDevice(activeIdx, next);
  };

  const updateDiodeTestCond = (field: 'if_A' | 'didt_A_us' | 'vr_V', rawVal: string) => {
    const next = structuredClone(mos);
    if (!next.body_diode) next.body_diode = {};
    if (!next.body_diode.test_cond) next.body_diode.test_cond = {};
    next.body_diode.test_cond[field] = parseNullableNumber(rawVal);
    onUpdateDevice(activeIdx, next);
  };

  const updateTempCoeff = (kind: 'vth' | 'vsd', rawVal: string) => {
    const next = structuredClone(mos);
    const val = parseNullableNumber(rawVal);
    if (kind === 'vth') {
      next.static_params.vgs_th_temp_coeff_mV_C = val;
    } else {
      if (!next.body_diode) next.body_diode = {};
      next.body_diode.vsd_temp_coeff_mV_C = val;
    }
    onUpdateDevice(activeIdx, next);
  };

  const updateAudit = (patch: Partial<NonNullable<MosfetDevice['extraction_audit']>>) => {
    const next = structuredClone(mos);
    next.extraction_audit = { ...(next.extraction_audit || {}), ...patch };
    onUpdateDevice(activeIdx, next);
  };

  const tripletRows: { label: string; obj: typeof resolved.vth; path: TripletPath }[] = [
    { label: 'Vgs(th) 阈值电压 (V)', obj: resolved.vth, path: { sec: 'static_params', key: 'vgs_th_V' } },
    { label: 'Vgs_plateau 米勒平台 (V)', obj: resolved.vpl, path: { sec: 'static_params', key: 'vgs_plateau_V' } },
    { label: 'Rg_int 内部栅极电阻 (Ω)', obj: resolved.rgInt, path: { sec: 'static_params', key: 'rg_int_Ohm' } },
    { label: 'Qg_total 总栅极电荷 (nC)', obj: resolved.qg, path: { sec: 'dynamic_params', key: 'qg_total_nC' } },
    { label: 'Qgs 栅源电荷 (nC)', obj: resolved.qgs, path: { sec: 'dynamic_params', key: 'qgs_nC' } },
    { label: 'Qgs2 阈值到平台电荷 (nC)', obj: resolved.qgs2, path: { sec: 'dynamic_params', key: 'qgs2_nC' } },
    { label: 'Qgd 米勒电荷 (nC)', obj: resolved.qgd, path: { sec: 'dynamic_params', key: 'qgd_nC' } },
    { label: 'Qoss 输出电容电荷 (nC)', obj: resolved.qoss, path: { sec: 'dynamic_params', key: 'qoss_nC' } },
    { label: 'Ciss 输入电容 (pF)', obj: resolved.ciss, path: { sec: 'dynamic_params', key: 'ciss_pF' } },
    { label: 'Coss 输出电容 (pF)', obj: resolved.coss, path: { sec: 'dynamic_params', key: 'coss_pF' } },
    { label: 'Crss 反向传输电容 (pF)', obj: resolved.crss, path: { sec: 'dynamic_params', key: 'crss_pF' } },
    { label: 'td(on) 开通延迟 (ns)', obj: resolved.tdOn, path: { sec: 'dynamic_params', key: 'td_on_ns' } },
    { label: 'td(off) 关断延迟 (ns)', obj: resolved.tdOff, path: { sec: 'dynamic_params', key: 'td_off_ns' } },
    { label: 'Vsd 体二极管压降 (V)', obj: resolved.vsd, path: { sec: 'body_diode', key: 'vsd_V' } },
    { label: 'trr 反向恢复时间 (ns)', obj: resolved.trr, path: { sec: 'body_diode', key: 'trr_ns' } },
    { label: 'Qrr 反向恢复电荷 (nC)', obj: resolved.qrr, path: { sec: 'body_diode', key: 'qrr_nC' } },
  ];

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[400px_1fr] gap-4 items-start">
      {/* 左列：器件库列表 + AI 规格书 Prompt + JSON 导入 */}
      <div className="space-y-4">
        <section className="bg-elevated border border-line rounded-lg p-4 space-y-3">
          <div className="flex items-center justify-between border-b border-line pb-2">
            <h2 className="text-sm font-semibold text-fg">
              本地 MOS 器件库 ({devices.length})
            </h2>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleAddBlank}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-line-strong bg-elevated hover:bg-hover text-xs font-medium text-fg-secondary cursor-pointer"
                title="新建空白 40V MOS"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                <span>新建</span>
              </button>
              <button
                type="button"
                onClick={handleCloneActive}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-line-strong bg-elevated hover:bg-hover text-xs font-medium text-fg-secondary cursor-pointer"
                title="复制当前选中器件"
              >
                <CopyPlus className="w-3.5 h-3.5" aria-hidden="true" />
                <span>复制</span>
              </button>
              <button
                type="button"
                onClick={handleExportLibrary}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-line-strong bg-elevated hover:bg-hover text-xs font-medium text-fg-secondary cursor-pointer"
                title="导出整库 JSON 备份"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                <span>导出</span>
              </button>
            </div>
          </div>

          {/* 沟道类型筛选 */}
          <div
            role="group"
            aria-label="按沟道类型筛选本地器件库"
            className="grid grid-cols-3 gap-1 p-0.5 bg-well rounded-md border border-line"
          >
            {(
              [
                ['ALL', `全部 (${devices.length})`],
                ['N', `N-MOS (${nCount})`],
                ['P', `P-MOS (${pCount})`],
              ] as const
            ).map(([k, label]) => {
              const active = channelFilter === k;
              return (
                <button
                  key={k}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setChannelFilter(k)}
                  className={`px-2 py-1 text-[11px] font-medium rounded-sm transition-colors cursor-pointer whitespace-nowrap ${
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

          <div className="space-y-1.5 max-h-[290px] overflow-y-auto pr-0.5">
            {filteredDevices.map(({ d, idx: i, isPmos }) => {
              const selected = i === activeIdx;
              const vdsLabel = formatSignedRating(d.meta.vds_max_V, isPmos, 'V');
              const idLabel =
                d.meta.id_max_25C_A != null
                  ? formatSignedRating(d.meta.id_max_25C_A, isPmos, 'A')
                  : '?A';
              return (
                <div
                  key={d.meta.part_number + i}
                  className={`flex items-center justify-between gap-2 px-3 py-2 rounded-md border transition-colors ${
                    selected
                      ? 'border-accent bg-accent/12/60'
                      : 'border-line bg-elevated hover:border-line-strong'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelectActive(i)}
                    className="text-left flex-1 min-w-0 cursor-pointer"
                  >
                    <div className="font-mono text-xs font-semibold text-fg truncate">
                      {d.meta.part_number}
                    </div>
                    <div className="text-[11px] text-fg-muted font-mono truncate">
                      <span className={isPmos ? 'text-accent font-semibold' : ''}>
                        {isPmos ? 'P-Ch' : 'N-Ch'}
                      </span>
                      {' · '}
                      {d.meta.manufacturer || '—'} · {d.meta.package || '—'} · {vdsLabel} / {idLabel}
                    </div>
                  </button>
                  {devices.length > 1 && (
                    <button
                      type="button"
                      onClick={() => onDeleteDevice(i)}
                      aria-label={`删除器件 ${d.meta.part_number}`}
                      className="p-1.5 text-fg-muted hover:text-rose-700 dark:text-rose-400 rounded-md hover:bg-rose-50 dark:bg-rose-950/35 transition-colors cursor-pointer shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          <div className="pt-1 flex justify-end">
            <button
              type="button"
              onClick={onResetLibrary}
              className="inline-flex items-center gap-1 text-[11.5px] text-fg-muted hover:text-fg cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" aria-hidden="true" />
              <span>恢复默认车规示例管 (5N+3P)</span>
            </button>
          </div>
        </section>

        {/* AI 规格书防幻觉 Prompt */}
        <section className="bg-elevated border border-line rounded-lg p-4 space-y-2.5">
          <h2 className="text-sm font-semibold text-fg border-b border-line pb-2">
            第一步：复制 AI 规格书提取 Prompt
          </h2>
          <p className="text-xs text-fg-muted leading-relaxed">
            将 MOSFET PDF 规格书与下方防幻觉 Prompt 发给任意 AI，即可输出完全兼容本工具 v2.0.0 Schema 的 JSON（含可选开关曲线，缺失曲线填 []）。
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleCopyPrompt}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-accent hover:bg-accent-hover text-accent-fg text-xs font-medium cursor-pointer"
            >
              {copiedPrompt ? (
                <>
                  <Check className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>已复制 Prompt</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>一键复制 Prompt</span>
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => setJsonInput(JSON.stringify(DEFAULT_DEVICES[0], null, 2))}
              className="px-3 py-1.5 rounded-md border border-line-strong bg-elevated hover:bg-hover text-xs font-medium text-fg-secondary cursor-pointer"
            >
              填入示例 JSON
            </button>
          </div>
          <textarea
            aria-label="AI 规格书提取 Prompt 预览"
            readOnly
            rows={5}
            value={AI_EXTRACTION_PROMPT}
            className="w-full rounded-md border border-line bg-panel p-2 font-mono text-[11px] text-fg-secondary resize-y"
          />
        </section>

        {/* JSON 粘贴 / 文件导入 */}
        <section className="bg-elevated border border-line rounded-lg p-4 space-y-2.5">
          <div className="flex items-center justify-between gap-2 border-b border-line pb-2">
            <h2 className="text-sm font-semibold text-fg whitespace-nowrap">
              第二步：导入 JSON
            </h2>
            <label className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:text-fg cursor-pointer whitespace-nowrap shrink-0">
              <Upload className="w-3.5 h-3.5" aria-hidden="true" />
              <span>选择 JSON 文件（可多选）</span>
              <input
                type="file"
                multiple
                accept=".json,.txt,.jsonl,.ndjson,application/json,text/plain"
                onChange={handleFileUpload}
                className="sr-only"
              />
            </label>
          </div>

          <textarea
            id="json_import_textarea"
            aria-label="粘贴 AI 提取的 MOSFET JSON"
            rows={7}
            value={jsonInput}
            onChange={(e) => setJsonInput(e.target.value)}
            placeholder="支持一次粘贴多颗元件 JSON：JSON 数组 [...]、多段连续 {...} {...}、多个 ```json 代码块、或 { devices: [...] } 器件库文件..."
            className="w-full rounded-md border border-line-strong bg-elevated p-2.5 font-mono text-[11.5px] text-fg focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20 resize-y"
          />

          {importFeedback && (
            <div
              role="status"
              className={`rounded-md border px-3 py-2 text-xs space-y-1 ${
                importFeedback.type === 'ok'
                  ? 'border-emerald-300 dark:border-emerald-700/60 bg-emerald-50 dark:bg-emerald-950/35 text-emerald-900 dark:text-emerald-200'
                  : 'border-rose-300 dark:border-rose-700/60 bg-rose-50 dark:bg-rose-950/35 text-rose-900 dark:text-rose-200'
              }`}
            >
              <div>{importFeedback.text}</div>
              {importFeedback.warnings && importFeedback.warnings.length > 0 && (
                <div className="pt-1 border-t border-emerald-200 dark:border-emerald-800/60 text-[11px] text-amber-800 dark:text-amber-300 space-y-0.5">
                  {importFeedback.warnings.map((w, idx) => (
                    <div key={idx}>⚠ {w}</div>
                  ))}
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            onClick={handleImportSubmit}
            className="w-full py-2 rounded-md bg-accent hover:bg-accent-hover text-accent-fg text-xs font-medium transition-colors cursor-pointer"
          >
            校验并导入到器件库
          </button>
        </section>
      </div>

      {/* 右列：完整参数审查与全量在线编辑 */}
      <section className="bg-elevated border border-line rounded-lg p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2.5">
          <div>
            <h2 className="text-sm font-semibold text-fg">
              器件参数审查与在线微调 · <span className="font-mono text-accent">{mos.meta.part_number}</span>
            </h2>
            <div className="text-[11.5px] text-fg-muted mt-0.5">
              绿色 = 规格书原值 · 浅黄底 = 缺失自动推算（修改后即变为原值，清空恢复兜底） · 浅红底 = 关键缺失
            </div>
          </div>
          <button
            type="button"
            onClick={handleCopyDeviceJson}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-line-strong bg-elevated hover:bg-hover text-xs font-medium text-fg-secondary cursor-pointer shrink-0"
          >
            {copiedDeviceJson ? (
              <>
                <Check className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
                <span>已复制当前 JSON</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                <span>复制当前 JSON</span>
              </>
            )}
          </button>
        </div>

        {/* 基础 Meta 编辑（全量字段，含沟道类型与 |Vgs_max|） */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5 items-end">
          <div className="flex flex-col gap-1">
            <label htmlFor="edit_part_number" className="text-[11px] font-medium text-fg-secondary">
              型号 Part Number
            </label>
            <input
              id="edit_part_number"
              type="text"
              value={mos.meta.part_number}
              onChange={(e) => updateMeta({ part_number: e.target.value })}
              className="rounded-md border border-line-strong px-2.5 py-1.5 font-mono text-xs text-fg focus:border-accent focus:outline-none"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="edit_manufacturer" className="text-[11px] font-medium text-fg-secondary">
              厂商
            </label>
            <input
              id="edit_manufacturer"
              type="text"
              value={mos.meta.manufacturer || ''}
              onChange={(e) => updateMeta({ manufacturer: e.target.value })}
              className="rounded-md border border-line-strong px-2.5 py-1.5 text-xs text-fg focus:border-accent focus:outline-none"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="edit_package" className="text-[11px] font-medium text-fg-secondary">
              封装 Package
            </label>
            <input
              id="edit_package"
              type="text"
              value={mos.meta.package || ''}
              onChange={(e) => updateMeta({ package: e.target.value })}
              placeholder="如 TDSON-8"
              className="rounded-md border border-line-strong px-2.5 py-1.5 font-mono text-xs text-fg focus:border-accent focus:outline-none"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="edit_channel_type" className="text-[11px] font-medium text-fg-secondary">
              沟道类型
            </label>
            <select
              id="edit_channel_type"
              value={normalizeChannelType(mos.meta.channel_type, mos.meta.vds_max_V)}
              onChange={(e) => {
                const nextType = e.target.value as 'N-Channel' | 'P-Channel';
                const absVds = Math.abs(mos.meta.vds_max_V || 40);
                const absId = mos.meta.id_max_25C_A != null ? Math.abs(mos.meta.id_max_25C_A) : undefined;
                updateMeta({
                  channel_type: nextType,
                  vds_max_V: nextType === 'P-Channel' ? -absVds : absVds,
                  id_max_25C_A: absId !== undefined ? (nextType === 'P-Channel' ? -absId : absId) : undefined,
                });
              }}
              className="rounded-md border border-line-strong bg-elevated px-2.5 py-1.5 font-mono text-xs text-fg focus:border-accent focus:outline-none"
            >
              <option value="N-Channel">N-Channel (NMOS)</option>
              <option value="P-Channel">P-Channel (PMOS · 仅直通)</option>
            </select>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="edit_vds_max" className="text-[11px] font-medium text-fg-secondary">
              Vds_max (V){isActivePmos ? ' · 负值' : ''}
            </label>
            <input
              id="edit_vds_max"
              type="number"
              value={mos.meta.vds_max_V}
              onChange={(e) => {
                const v = parseFloat(e.target.value);
                if (Number.isFinite(v)) updateMeta({ vds_max_V: v });
              }}
              className="rounded-md border border-line-strong px-2.5 py-1.5 font-mono text-xs tabular-nums text-fg focus:border-accent focus:outline-none"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="edit_vgs_max" className="text-[11px] font-medium text-fg-secondary">
              |Vgs_max| 栅压上限 (V)
            </label>
            <input
              id="edit_vgs_max"
              type="number"
              min={1}
              step={1}
              value={mos.meta.vgs_max_V ?? ''}
              placeholder="20"
              onChange={(e) => {
                const v = parseNullableNumber(e.target.value);
                updateMeta({ vgs_max_V: v !== null ? Math.abs(v) : undefined });
              }}
              className="rounded-md border border-line-strong px-2.5 py-1.5 font-mono text-xs tabular-nums text-fg focus:border-accent focus:outline-none"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="edit_id_max" className="text-[11px] font-medium text-fg-secondary">
              Id_25°C (A){isActivePmos ? ' · 负值' : ''}
            </label>
            <input
              id="edit_id_max"
              type="number"
              value={mos.meta.id_max_25C_A ?? ''}
              placeholder="null"
              onChange={(e) => {
                const v = parseNullableNumber(e.target.value);
                updateMeta({ id_max_25C_A: v ?? undefined });
              }}
              className="rounded-md border border-line-strong px-2.5 py-1.5 font-mono text-xs tabular-nums text-fg focus:border-accent focus:outline-none"
            />
          </div>
          <div className="flex items-center pb-1.5">
            <label className="inline-flex items-center gap-1.5 text-xs text-fg-secondary cursor-pointer select-none">
              <input
                id="edit_aec_q101"
                type="checkbox"
                checked={Boolean(mos.meta.aec_q101)}
                onChange={(e) => updateMeta({ aec_q101: e.target.checked })}
                className="rounded border-line-strong text-accent focus:ring-blue-600"
              />
              <span>AEC-Q101 车规</span>
            </label>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          {isActivePmos ? (
            <div className="text-[11.5px] text-fg-secondary font-mono">
              PMOS 仅做 100% 直通评估 · 规格书负值自动按幅值归算 · 动态开关/反向恢复项留空不告警
            </div>
          ) : (
            <div className="text-[11.5px] text-fg-muted">
              NMOS 支持全拓扑 PWM 开关损耗与直通导通评估
            </div>
          )}
          {liveMissingFields.length > 0 ? (
            <div className="text-[11.5px] text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/35 border border-amber-200 dark:border-amber-800/60 rounded px-2.5 py-1">
              当前器件尚缺 <span className="font-mono font-semibold">{liveMissingFields.length}</span> 项参数（已在下方高亮并列于审计区）
            </div>
          ) : (
            <div className="text-[11.5px] text-emerald-800 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/35 border border-emerald-200 dark:border-emerald-800/60 rounded px-2.5 py-1">
              {isActivePmos ? 'PMOS 直通核心参数均已录齐' : '全部核心与扩展 JSON 参数均已录齐'}
            </div>
          )}
        </div>

        {/* 电性三元组表 */}
        <div className="overflow-x-auto border border-line rounded-md">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="bg-panel border-b border-line text-fg-secondary">
                <th className="py-2 px-3 text-left font-semibold">电性参数项{isActivePmos ? '（按幅值展示）' : ''}</th>
                <th className="py-2 px-2 text-right font-semibold">Min</th>
                <th className="py-2 px-2 text-right font-semibold">Typ</th>
                <th className="py-2 px-2 text-right font-semibold">Max</th>
                <th className="py-2 px-3 text-center font-semibold">置信状态</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {tripletRows.map((row) => {
                const isPmosExemptRow =
                  isActivePmos &&
                  (row.path.sec === 'dynamic_params' ||
                    row.path.key === 'trr_ns' ||
                    row.path.key === 'qrr_nC' ||
                    row.path.key === 'rg_int_Ohm');
                const worstSrc =
                  row.obj.srcTyp === 'missing' || row.obj.srcMax === 'missing'
                    ? 'missing'
                    : row.obj.srcTyp === 'derived' || row.obj.srcMax === 'derived'
                      ? 'derived'
                      : 'orig';

                return (
                  <tr key={row.label} className={`hover:bg-hover/70 ${isPmosExemptRow ? 'opacity-70' : ''}`}>
                    <td className="py-1.5 px-3 text-fg">{row.label}</td>
                    {(['min', 'typ', 'max'] as const).map((k) => {
                      const val = row.obj[k];
                      const src =
                        k === 'min' ? row.obj.srcMin : k === 'typ' ? row.obj.srcTyp : row.obj.srcMax;
                      const cellBg =
                        isPmosExemptRow && src !== 'orig'
                          ? 'bg-elevated'
                          : src === 'orig'
                            ? 'bg-elevated'
                            : src === 'derived'
                              ? 'bg-amber-50 dark:bg-amber-950/35/80'
                              : 'bg-rose-50 dark:bg-rose-950/35';
                      return (
                        <td key={k} className={`py-1 px-2 text-right ${cellBg}`}>
                          <input
                            aria-label={`${row.label} ${k}`}
                            type="number"
                            step="any"
                            value={isNum(val) ? Number(val.toFixed(3)) : ''}
                            placeholder={isPmosExemptRow ? '—' : 'null'}
                            onChange={(e) => updateTriplet(row.path, k, e.target.value)}
                            className="w-20 rounded-sm border border-line-strong bg-elevated/95 px-1.5 py-0.5 text-right font-mono text-xs tabular-nums focus:border-accent focus:outline-none"
                          />
                        </td>
                      );
                    })}
                    <td className="py-1.5 px-3 text-center">
                      {isPmosExemptRow && worstSrc !== 'orig' ? (
                        <span className="font-mono text-[11px] text-fg-muted">直通无需</span>
                      ) : (
                        <SourceText src={worstSrc} />
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* 测试条件与温漂系数（直接参与 Qgd/Qgs2/Qg/Qrr 折算与高温 Vth/Vsd 计算） */}
        <div className="grid grid-cols-1 xl:grid-cols-3 gap-3">
          <div className="rounded-md border border-line bg-well/60 p-3 space-y-2">
            <div className="text-xs font-semibold text-fg">
              动态参数测试条件 (dynamic_params.test_cond)
            </div>
            <div className="grid grid-cols-3 gap-2">
              <div className="flex flex-col gap-1">
                <label htmlFor="edit_dyn_vds" className="text-[11px] text-fg-secondary">
                  Vds_test (V)
                </label>
                <input
                  id="edit_dyn_vds"
                  type="number"
                  step="any"
                  value={mos.dynamic_params?.test_cond?.vds_V ?? ''}
                  placeholder="20"
                  onChange={(e) => updateDynTestCond('vds_V', e.target.value)}
                  className={`rounded-sm border border-line-strong px-2 py-1 text-right font-mono text-xs tabular-nums focus:border-accent focus:outline-none ${
                    isNum(mos.dynamic_params?.test_cond?.vds_V) ? 'bg-elevated' : 'bg-amber-50 dark:bg-amber-950/35'
                  }`}
                />
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor="edit_dyn_id" className="text-[11px] text-fg-secondary">
                  Id_test (A)
                </label>
                <input
                  id="edit_dyn_id"
                  type="number"
                  step="any"
                  value={mos.dynamic_params?.test_cond?.id_A ?? ''}
                  placeholder="50"
                  onChange={(e) => updateDynTestCond('id_A', e.target.value)}
                  className={`rounded-sm border border-line-strong px-2 py-1 text-right font-mono text-xs tabular-nums focus:border-accent focus:outline-none ${
                    isNum(mos.dynamic_params?.test_cond?.id_A) ? 'bg-elevated' : 'bg-amber-50 dark:bg-amber-950/35'
                  }`}
                />
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor="edit_dyn_vgs" className="text-[11px] text-fg-secondary">
                  Vgs_test (V)
                </label>
                <input
                  id="edit_dyn_vgs"
                  type="number"
                  step="any"
                  value={mos.dynamic_params?.test_cond?.vgs_V ?? ''}
                  placeholder="10"
                  onChange={(e) => updateDynTestCond('vgs_V', e.target.value)}
                  className={`rounded-sm border border-line-strong px-2 py-1 text-right font-mono text-xs tabular-nums focus:border-accent focus:outline-none ${
                    isNum(mos.dynamic_params?.test_cond?.vgs_V) ? 'bg-elevated' : 'bg-amber-50 dark:bg-amber-950/35'
                  }`}
                />
              </div>
            </div>
          </div>

          <div className="rounded-md border border-line bg-well/60 p-3 space-y-2">
            <div className="text-xs font-semibold text-fg">
              体二极管测试条件 (body_diode.test_cond)
            </div>
            <div className="grid grid-cols-3 gap-2">
              <div className="flex flex-col gap-1">
                <label htmlFor="edit_diode_if" className="text-[11px] text-fg-secondary">
                  If_test (A)
                </label>
                <input
                  id="edit_diode_if"
                  type="number"
                  step="any"
                  value={mos.body_diode?.test_cond?.if_A ?? ''}
                  placeholder="50"
                  onChange={(e) => updateDiodeTestCond('if_A', e.target.value)}
                  className={`rounded-sm border border-line-strong px-2 py-1 text-right font-mono text-xs tabular-nums focus:border-accent focus:outline-none ${
                    isNum(mos.body_diode?.test_cond?.if_A) ? 'bg-elevated' : 'bg-amber-50 dark:bg-amber-950/35'
                  }`}
                />
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor="edit_diode_didt" className="text-[11px] text-fg-secondary">
                  di/dt (A/µs)
                </label>
                <input
                  id="edit_diode_didt"
                  type="number"
                  step="any"
                  value={mos.body_diode?.test_cond?.didt_A_us ?? ''}
                  placeholder="100"
                  onChange={(e) => updateDiodeTestCond('didt_A_us', e.target.value)}
                  className={`rounded-sm border border-line-strong px-2 py-1 text-right font-mono text-xs tabular-nums focus:border-accent focus:outline-none ${
                    isNum(mos.body_diode?.test_cond?.didt_A_us) ? 'bg-elevated' : 'bg-amber-50 dark:bg-amber-950/35'
                  }`}
                />
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor="edit_diode_vr" className="text-[11px] text-fg-secondary">
                  Vr_test (V)
                </label>
                <input
                  id="edit_diode_vr"
                  type="number"
                  step="any"
                  value={mos.body_diode?.test_cond?.vr_V ?? ''}
                  placeholder="20"
                  onChange={(e) => updateDiodeTestCond('vr_V', e.target.value)}
                  className={`rounded-sm border border-line-strong px-2 py-1 text-right font-mono text-xs tabular-nums focus:border-accent focus:outline-none ${
                    isNum(mos.body_diode?.test_cond?.vr_V) ? 'bg-elevated' : 'bg-amber-50 dark:bg-amber-950/35'
                  }`}
                />
              </div>
            </div>
          </div>

          <div className="rounded-md border border-line bg-well/60 p-3 space-y-2">
            <div className="text-xs font-semibold text-fg">
              结温漂移系数 (mV/°C)
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <label htmlFor="edit_vth_tc" className="text-[11px] text-fg-secondary flex items-center justify-between gap-1">
                  <span>Vgs(th) 温漂</span>
                  <SourceText src={resolved.vthTcSrc} />
                </label>
                <input
                  id="edit_vth_tc"
                  type="number"
                  step="0.1"
                  value={mos.static_params.vgs_th_temp_coeff_mV_C ?? ''}
                  placeholder="-4.5"
                  onChange={(e) => updateTempCoeff('vth', e.target.value)}
                  className={`rounded-sm border border-line-strong px-2 py-1 text-right font-mono text-xs tabular-nums focus:border-accent focus:outline-none ${
                    resolved.vthTcSrc === 'orig' ? 'bg-elevated' : 'bg-amber-50 dark:bg-amber-950/35'
                  }`}
                />
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor="edit_vsd_tc" className="text-[11px] text-fg-secondary flex items-center justify-between gap-1">
                  <span>Vsd 温漂</span>
                  <SourceText src={resolved.vsdTcSrc} />
                </label>
                <input
                  id="edit_vsd_tc"
                  type="number"
                  step="0.1"
                  value={mos.body_diode?.vsd_temp_coeff_mV_C ?? ''}
                  placeholder="-1.8"
                  onChange={(e) => updateTempCoeff('vsd', e.target.value)}
                  className={`rounded-sm border border-line-strong px-2 py-1 text-right font-mono text-xs tabular-nums focus:border-accent focus:outline-none ${
                    resolved.vsdTcSrc === 'orig' ? 'bg-elevated' : 'bg-amber-50 dark:bg-amber-950/35'
                  }`}
                />
              </div>
            </div>
          </div>
        </div>

        {!isActivePmos && (
          <CurveEditor
            key={activeIdx + JSON.stringify(resolved.curves)}
            partNumber={mos.meta.part_number}
            curves={resolved.curves}
            save={(switching_curves) =>
              onUpdateDevice(activeIdx, {
                ...mos,
                dynamic_params: { ...mos.dynamic_params, switching_curves },
              })
            }
          />
        )}

        {/* Rds(on) 离散表与温度曲线（可增删改） */}
        <div className="grid grid-cols-1 xl:grid-cols-[1.55fr_1fr] gap-4">
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-fg">
                Rds(on) 离散点位表（支持任意 Tj_test 自动归算）
              </h3>
              <button
                type="button"
                onClick={addRdsRow}
                className="inline-flex items-center gap-1 text-xs text-accent hover:text-fg font-medium cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                <span>添加档位</span>
              </button>
            </div>
            <div className="border border-line rounded-md overflow-x-auto">
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="bg-panel border-b border-line text-fg-secondary">
                    <th className="py-1.5 px-2 text-left font-semibold whitespace-nowrap">Vgs (V)</th>
                    <th className="py-1.5 px-2 text-right font-semibold whitespace-nowrap">Id_test (A)</th>
                    <th className="py-1.5 px-2 text-right font-semibold whitespace-nowrap">Tj_test (°C)</th>
                    <th className="py-1.5 px-2 text-right font-semibold whitespace-nowrap">Min (mΩ)</th>
                    <th className="py-1.5 px-2 text-right font-semibold whitespace-nowrap">Typ (mΩ)</th>
                    <th className="py-1.5 px-2 text-right font-semibold whitespace-nowrap">Max (mΩ)</th>
                    <th className="py-1.5 px-2 text-center font-semibold whitespace-nowrap">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line font-mono tabular-nums">
                  {(mos.static_params.rds_on_table || []).map((r, i) => (
                    <tr key={i}>
                      <td className="py-1 px-1.5">
                        <input
                          aria-label={`Rds点${i + 1} Vgs`}
                          type="number"
                          step="0.5"
                          value={r.vgs_V}
                          onChange={(e) => updateRdsRow(i, 'vgs_V', e.target.value)}
                          className="w-14 rounded-sm border border-line-strong px-1.5 py-0.5 text-xs"
                        />
                      </td>
                      <td className="py-1 px-1.5 text-right">
                        <input
                          aria-label={`Rds点${i + 1} Id_test`}
                          type="number"
                          step="1"
                          value={r.id_test_A ?? ''}
                          placeholder="—"
                          onChange={(e) => updateRdsRow(i, 'id_test_A', e.target.value)}
                          className="w-14 rounded-sm border border-line-strong px-1.5 py-0.5 text-right text-xs"
                        />
                      </td>
                      <td className="py-1 px-1.5 text-right">
                        <input
                          aria-label={`Rds点${i + 1} Tj_test`}
                          type="number"
                          step="5"
                          value={r.tj_test_C ?? 25}
                          onChange={(e) => updateRdsRow(i, 'tj_test_C', e.target.value)}
                          className="w-14 rounded-sm border border-line-strong px-1.5 py-0.5 text-right text-xs"
                        />
                      </td>
                      <td className="py-1 px-1.5 text-right">
                        <input
                          aria-label={`Rds点${i + 1} Min`}
                          type="number"
                          step="0.05"
                          value={r.min_mOhm ?? ''}
                          placeholder="null"
                          onChange={(e) => updateRdsRow(i, 'min_mOhm', e.target.value)}
                          className="w-14 rounded-sm border border-line-strong px-1.5 py-0.5 text-right text-xs"
                        />
                      </td>
                      <td className="py-1 px-1.5 text-right">
                        <input
                          aria-label={`Rds点${i + 1} Typ`}
                          type="number"
                          step="0.05"
                          value={r.typ_mOhm ?? ''}
                          placeholder="null"
                          onChange={(e) => updateRdsRow(i, 'typ_mOhm', e.target.value)}
                          className="w-14 rounded-sm border border-line-strong px-1.5 py-0.5 text-right text-xs"
                        />
                      </td>
                      <td className="py-1 px-1.5 text-right">
                        <input
                          aria-label={`Rds点${i + 1} Max`}
                          type="number"
                          step="0.05"
                          value={r.max_mOhm ?? ''}
                          placeholder="null"
                          onChange={(e) => updateRdsRow(i, 'max_mOhm', e.target.value)}
                          className="w-14 rounded-sm border border-line-strong px-1.5 py-0.5 text-right text-xs"
                        />
                      </td>
                      <td className="py-1 px-1.5 text-center">
                        {mos.static_params.rds_on_table.length > 1 && (
                          <button
                            type="button"
                            onClick={() => removeRdsRow(i)}
                            aria-label={`删除 Rds 档位 ${r.vgs_V}V`}
                            className="text-fg-muted hover:text-rose-700 dark:text-rose-400 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-fg">Rds(on) 温度归一化曲线 k(Tj)</h3>
              <button
                type="button"
                onClick={addTempRow}
                className="inline-flex items-center gap-1 text-xs text-accent hover:text-fg font-medium cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                <span>添加温点</span>
              </button>
            </div>
            <div className="border border-line rounded-md overflow-hidden">
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="bg-panel border-b border-line text-fg-secondary">
                    <th className="py-1.5 px-2 text-left font-semibold">Tj (°C)</th>
                    <th className="py-1.5 px-2 text-right font-semibold">归一化系数 k_norm</th>
                    <th className="py-1.5 px-2 text-center font-semibold">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line font-mono tabular-nums">
                  {(mos.static_params.rds_temp_curve || []).length === 0 ? (
                    <tr>
                      <td colSpan={3} className="py-3 px-2 text-center font-sans text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/35 dark:bg-amber-950/35">
                        暂无曲线，当前按经验公式 1.0045^(Tj-25) 兜底
                      </td>
                    </tr>
                  ) : (
                    (mos.static_params.rds_temp_curve || []).map((c, i) => (
                      <tr key={i}>
                        <td className="py-1 px-2">
                          <input
                            aria-label={`温点${i + 1} Tj`}
                            type="number"
                            step="5"
                            value={c.tj_C}
                            onChange={(e) => updateTempRow(i, 'tj_C', e.target.value)}
                            className="w-16 rounded-sm border border-line-strong px-1.5 py-0.5 text-xs"
                          />
                        </td>
                        <td className="py-1 px-2 text-right">
                          <input
                            aria-label={`温点${i + 1} k_norm`}
                            type="number"
                            step="0.01"
                            value={c.k_norm}
                            onChange={(e) => updateTempRow(i, 'k_norm', e.target.value)}
                            className="w-20 rounded-sm border border-line-strong px-1.5 py-0.5 text-right text-xs"
                          />
                        </td>
                        <td className="py-1 px-2 text-center">
                          <button
                            type="button"
                            onClick={() => removeTempRow(i)}
                            aria-label={`删除温点 ${c.tj_C}°C`}
                            className="text-fg-muted hover:text-rose-700 dark:text-rose-400 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* 提取审计与缺失字段详情 */}
        <div className="rounded-md border border-line bg-well/75 p-3 space-y-2.5">
          <div className="text-xs font-semibold text-fg">
            规格书审计信息 (extraction_audit)
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            <div className="flex flex-col gap-1">
              <label htmlFor="edit_source_pdf" className="text-[11px] font-medium text-fg-secondary">
                来源规格书 PDF
              </label>
              <input
                id="edit_source_pdf"
                type="text"
                value={mos.extraction_audit?.source_pdf_name || ''}
                onChange={(e) => updateAudit({ source_pdf_name: e.target.value })}
                placeholder="如 IAUC120N04S6L014-Datasheet.pdf"
                className="rounded-sm border border-line-strong bg-elevated px-2 py-1 font-mono text-xs text-fg focus:border-accent focus:outline-none"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="edit_audit_notes" className="text-[11px] font-medium text-fg-secondary">
                器件备注 (notes)
              </label>
              <input
                id="edit_audit_notes"
                type="text"
                value={mos.extraction_audit?.notes || ''}
                onChange={(e) => updateAudit({ notes: e.target.value })}
                placeholder="规格书核对备注..."
                className="rounded-sm border border-line-strong bg-elevated px-2 py-1 text-xs text-fg focus:border-accent focus:outline-none"
              />
            </div>
          </div>
          {liveMissingFields.length > 0 && (
            <div className="text-[11px] text-amber-900 dark:text-amber-200">
              <span className="font-semibold">实时检出空缺参数：</span>
              <span className="font-mono">{liveMissingFields.join(', ')}</span>
            </div>
          )}
          {mos.extraction_audit?.missing_fields && mos.extraction_audit.missing_fields.length > 0 && (
            <div className="text-[11px] text-fg-secondary">
              <span className="font-semibold">JSON 声明缺失项 (missing_fields)：</span>
              <span className="font-mono">{mos.extraction_audit.missing_fields.join(', ')}</span>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}


function CurveEditor({
  partNumber,
  curves,
  save,
}: {
  partNumber: string;
  curves?: SwitchingCurves;
  save: (value?: SwitchingCurves) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState('');
  const rows = [
    ['Crss', 'Vds (V)', 'pF', curves?.crss_pF],
    ['Coss', 'Vds (V)', 'pF', curves?.coss_pF],
    ['Ciss', 'Vds (V)', 'pF', curves?.ciss_pF],
    ['平台前 Qg (单曲线)', 'Vgs (V)', 'nC', curves?.pre_miller_nC],
    ...(curves?.transfer ?? []).map((row) => [
      `转移特性 · ${row.tj_C} °C`,
      'Id (A)',
      'Vgs (V)',
      row.points,
    ]),
  ] as [string, string, string, [number, number][] | undefined][];

  const vthRows = curves?.vth_vs_tj ?? [];
  const gateSets = curves?.gate_charge_sets ?? [];

  const start = () => {
    setError('');
    setDraft(
      JSON.stringify(
        {
          crss_pF: [],
          coss_pF: [],
          ciss_pF: [],
          qoss_test_V: null,
          transfer: [],
          pre_miller_nC: [],
          vth_vs_tj: [],
          gate_charge_sets: [],
          ...curves,
        },
        null,
        2,
      ),
    );
  };
  const apply = () => {
    try {
      const parsed = JSON.parse(draft ?? '');
      const validated = readCurves(parsed, { partNumber });
      save(validated);
      setError('');
      setDraft(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <section className="space-y-2.5 rounded border border-line p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold text-fg">开关特性曲线 · 典型值与温度阈值</h3>
        {draft === null && (
          <button type="button" className="text-accent hover:underline cursor-pointer" onClick={start}>
            编辑曲线 JSON
          </button>
        )}
      </div>
      <p className="text-fg-secondary">
        WCCA 自动采用覆盖工况的曲线，缺项沿用参数估算。Qoss 测试电压为{' '}
        {curves?.qoss_test_V ? curves.qoss_test_V + ' V' : '动态测试 Vds（默认）'}。
      </p>

      <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {rows.map(([name, x, y, data]) => {
          const spanText =
            data && data.length >= 2
              ? ` · ${data[0][0]}–${data[data.length - 1][0]} ${x.split(' ')[0]}`
              : '';
          return (
            <details key={name} className="rounded border border-line px-2 py-1.5">
              <summary className="cursor-pointer">
                {name} · {data ? `${data.length} 点${spanText}` : '未提供'}
              </summary>
              <div className="max-h-44 overflow-auto mt-1">
                <table className="w-full text-right tabular-nums">
                  <thead>
                    <tr className="text-fg-secondary border-b border-line">
                      <th className="py-0.5 pr-2">{x}</th>
                      <th className="py-0.5">{y}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data?.map(([a, b]) => (
                      <tr key={a}>
                        <td className="py-0.5 pr-2">{a}</td>
                        <td className="py-0.5">{b}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          );
        })}

        {/* Vth(Tj) 温度阈值表 */}
        <details className="rounded border border-line px-2 py-1.5">
          <summary className="cursor-pointer">
            Vth–Tj 阈值温度曲线 ·{' '}
            {vthRows.length
              ? `${vthRows.length} 温点 (${vthRows[0].tj_C}–${vthRows[vthRows.length - 1].tj_C} °C)`
              : '未提供'}
          </summary>
          {vthRows.length > 0 && (
            <div className="max-h-44 overflow-auto mt-1">
              <table className="w-full text-right tabular-nums">
                <thead>
                  <tr className="text-fg-secondary border-b border-line">
                    <th className="py-0.5 pr-2">Tj (°C)</th>
                    <th className="py-0.5 pr-2">Min (V)</th>
                    <th className="py-0.5 pr-2">Typ (V)</th>
                    <th className="py-0.5">Max (V)</th>
                  </tr>
                </thead>
                <tbody>
                  {vthRows.map((row) => (
                    <tr key={row.tj_C}>
                      <td className="py-0.5 pr-2">{row.tj_C}</td>
                      <td className="py-0.5 pr-2">{row.min ?? '—'}</td>
                      <td className="py-0.5 pr-2">{row.typ ?? '—'}</td>
                      <td className="py-0.5">{row.max ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </details>

        {!curves?.transfer && <span className="p-2 text-fg-secondary">Id–Vgs 转移特性 · 未提供</span>}
      </div>

      {/* 分组栅电荷曲线 gate_charge_sets */}
      <div className="space-y-1.5 pt-1 border-t border-line/70">
        <div className="text-[11.5px] font-medium text-fg-secondary">
          分组栅电荷曲线 (gate_charge_sets · 单位: Vgs [V], Qg / Qgd [nC]) ·{' '}
          {gateSets.length > 0 ? `共 ${gateSets.length} 组` : '未提供'}
        </div>
        {gateSets.length > 0 && (
          <div className="grid gap-2 sm:grid-cols-2">
            {gateSets.map((set) => {
              const firstV = set.points[0]?.[0];
              const lastV = set.points[set.points.length - 1]?.[0];
              const key = `${set.tj_C}_${set.id_A}_${set.vds_V}`;
              return (
                <details key={key} className="rounded border border-line px-2 py-1.5">
                  <summary className="cursor-pointer font-mono text-[11px]">
                    Tj={set.tj_C}°C · Vds={set.vds_V}V · Id={set.id_A}A · Vpl={set.plateau_V}V ·
                    Qgd={set.qgd_nC != null ? `${set.qgd_nC} nC` : 'null'} · {set.points.length} 点
                    ({firstV}–{lastV} V)
                  </summary>
                  <div className="max-h-44 overflow-auto mt-1">
                    <table className="w-full text-right tabular-nums">
                      <thead>
                        <tr className="text-fg-secondary border-b border-line">
                          <th className="py-0.5 pr-2">Vgs (V)</th>
                          <th className="py-0.5">Qg (nC)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {set.points.map(([v, q]) => (
                          <tr key={v}>
                            <td className="py-0.5 pr-2">{v}</td>
                            <td className="py-0.5">{q}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              );
            })}
          </div>
        )}
      </div>

      {draft !== null && (
        <div className="space-y-2 pt-1">
          <p className="text-fg-secondary leading-relaxed">
            仅编辑 switching_curves 对象：电容填 [Vds, pF]，平台前电荷填 [Vgs, nC]，转移特性填{' '}
            {'{"tj_C":25,"points":[[Id,Vgs],…]}'}，温度阈值填{' '}
            {'{"tj_C":25,"min":2.4,"typ":3,"max":3.6}'}，分组栅电荷填{' '}
            {'{"tj_C":25,"id_A":20,"vds_V":20,"plateau_V":4.35,"points":[[Vgs,Qg],…],"qgd_nC":3}'}
            （末点须与 plateau_V 相符）。各曲线用 [] 清空。
          </p>
          <textarea
            aria-label="开关特性曲线 JSON"
            className="w-full rounded border border-line bg-elevated p-2 font-mono text-[11px]"
            rows={14}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          {error && (
            <p role="alert" className="text-rose-600 dark:text-rose-400 font-mono text-[11px]">
              {error}
            </p>
          )}
          <div className="flex gap-4">
            <button
              type="button"
              className="text-accent font-medium hover:underline cursor-pointer"
              onClick={apply}
            >
              应用曲线
            </button>
            <button
              type="button"
              className="text-fg-secondary hover:text-fg cursor-pointer"
              onClick={() => {
                setError('');
                setDraft(null);
              }}
            >
              取消
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
