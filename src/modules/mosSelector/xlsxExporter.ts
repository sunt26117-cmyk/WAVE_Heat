import { usesRl } from './physics/steadyRl';
import type {
  BoundedParam,
  DualTempSweepResult,
  MosfetDevice,
  OperatingConfig,
  SweepSeries,
} from './types';
import { evaluateDevice } from './wccaEngine';
import { sanitizeProjectFilename } from './projectFile';
import { saveFileDesktopAware, type SaveFileResult } from '../desktopBridge';

type CellInput = string | number | null | undefined | { v: string | number | null | undefined; s?: number };

export interface SheetDefinition {
  name: string;
  rows: CellInput[][];
}

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function buildZipBytes(files: { name: string; content: string | Uint8Array }[]): Uint8Array {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const dataBytes = typeof f.content === 'string' ? enc.encode(f.content) : f.content;
    const crc = crc32(dataBytes);
    const size = dataBytes.length;

    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);
    locals.push(lh, dataBytes);

    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);
    centrals.push(ch);

    offset += lh.length + dataBytes.length;
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const c of centrals) cdSize += c.length;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);

  const totalLen = offset + cdSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const chunk of locals) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  for (const chunk of centrals) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  out.set(eocd, pos);
  return out;
}

export function xmlEsc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function colName(idx: number): string {
  let s = '';
  let n = idx + 1;
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export function buildSheetXml(rows: CellInput[][]): string {
  const colWidths: number[] = [];
  const rowXmls = rows
    .map((row, rIdx) => {
      const cellsXml = row
        .map((raw, cIdx) => {
          const obj =
            raw !== null && typeof raw === 'object' && 'v' in raw
              ? raw
              : { v: raw, s: 0 };
          const val = obj.v;
          const st = obj.s || 0;
          const ref = `${colName(cIdx)}${rIdx + 1}`;
          const len =
            val === null || val === undefined
              ? 4
              : String(val).replace(/[^\x00-\xff]/g, 'xx').length;
          colWidths[cIdx] = Math.min(56, Math.max(colWidths[cIdx] || 10, len + 3));

          if (typeof val === 'number' && Number.isFinite(val)) {
            return `<c r="${ref}" s="${st}"><v>${val}</v></c>`;
          }
          return `<c r="${ref}" t="inlineStr" s="${st}"><is><t>${xmlEsc(val ?? '')}</t></is></c>`;
        })
        .join('');
      return `<row r="${rIdx + 1}">${cellsXml}</row>`;
    })
    .join('');

  const colsXml = `<cols>${colWidths
    .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
    .join('')}</cols>`;

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
  ${colsXml}
  <sheetData>${rowXmls}</sheetData>
</worksheet>`;
}

export function buildXlsxBytes(sheets: SheetDefinition[]): Uint8Array {
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1"><numFmt numFmtId="164" formatCode="0.000"/></numFmts>
  <fonts count="6">
    <font><sz val="10"/><color rgb="FF0F172A"/><name val="Microsoft YaHei"/></font>
    <font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Microsoft YaHei"/></font>
    <font><b/><sz val="10"/><color rgb="FF0F172A"/><name val="Microsoft YaHei"/></font>
    <font><b/><sz val="10"/><color rgb="FF166534"/><name val="Microsoft YaHei"/></font>
    <font><b/><sz val="10"/><color rgb="FF854D0E"/><name val="Microsoft YaHei"/></font>
    <font><b/><sz val="10"/><color rgb="FF991B1B"/><name val="Microsoft YaHei"/></font>
  </fonts>
  <fills count="7">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1E3A8A"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFDCFCE7"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEF9C3"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEE2E2"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFE2E8F0"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="8">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="3" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center"/></xf>
    <xf numFmtId="0" fontId="4" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center"/></xf>
    <xf numFmtId="0" fontId="5" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="6" borderId="1" xfId="0" applyFont="1" applyFill="1"/>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="2" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1"/>
  </cellXfs>
</styleSheet>`;

  const cleanName = (n: string) => n.replace(/[\[\]:*?\/\\]/g, '_').slice(0, 31);
  const files: { name: string; content: string }[] = [
    {
      name: '[Content_Types].xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  ${sheets
    .map(
      (_, i) =>
        `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    )
    .join('')}
</Types>`,
    },
    {
      name: '_rels/.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
    },
    {
      name: 'xl/workbook.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    ${sheets
      .map((s, i) => `<sheet name="${xmlEsc(cleanName(s.name))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
      .join('')}
  </sheets>
</workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${sheets
    .map(
      (_, i) =>
        `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
    )
    .join('')}
  <Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
    },
    { name: 'xl/styles.xml', content: stylesXml },
  ];

  sheets.forEach((s, i) => {
    files.push({
      name: `xl/worksheets/sheet${i + 1}.xml`,
      content: buildSheetXml(s.rows),
    });
  });

  return buildZipBytes(files);
}

function fmtBounded(p: BoundedParam, unit: string): string {
  const mode = p.autoFromTol ? `±${p.tolPct}% 自动` : '手动三值';
  return `${p.min} / ${p.typ} / ${p.max} ${unit} (${mode})`;
}

export function buildWccaReportSheets(
  devices: MosfetDevice[],
  activeIdx: number,
  cfg: OperatingConfig,
  currents: number[],
  multiSeries: SweepSeries[],
): SheetDefinition[] {
  const activeMos = devices[activeIdx] || devices[0];
  const H = (arr: string[]): CellInput[] => arr.map((v) => ({ v, s: 1 }));
  const N3 = (v: number | null | undefined): CellInput =>
    typeof v === 'number' && Number.isFinite(v) ? { v: Number(v.toFixed(4)), s: 6 } : 'N/A';
  const N2 = (v: number | null | undefined): CellInput =>
    typeof v === 'number' && Number.isFinite(v) ? { v: Number(v.toFixed(2)), s: 7 } : 'N/A';
  const stStyle = (s: string) =>
    s === 'PASS' ? 2 : s === 'WARN' ? 3 : s === 'FAIL' ? 4 : 0;

  // Sheet 1: 多管综合选型对比汇总（当前工作点 Min / Typ / Max）
  const s1: CellInput[][] = [
    H([
      'MOS 型号',
      '厂商',
      '封装',
      'Vds_max(V)',
      '耐压降额校验',
      'Rds_max@Tj(mΩ)',
      'Qg_typ(nC)',
      'FOM(mΩ·nC)',
      '单管PWM_Min(W)',
      '单管PWM_Typ(W)',
      '单管PWM_Max(W)',
      '单管直通_Min(W)',
      '单管直通_Max(W)',
      'P_cond_Max(W)',
      'P_sw_Max(W)',
      'P_sw_V(电压沿W)',
      'P_sw_I(电流沿W)',
      'P_dead_Max(W)',
      '直通WCCA结论',
      '综合结论',
      '时序/数据完整度备注',
    ]),
  ];
  for (const ms of multiSeries) {
    const dev = devices[ms.idx];
    const r = evaluateDevice(dev, cfg);
    if (r.error || !r.min || !r.typ || !r.max || !r.st || !r.derating) {
      s1.push([dev.meta.part_number, dev.meta.manufacturer || '-', dev.meta.package || '-', dev.meta.vds_max_V, 'ERR', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'ERR', { v: 'FAIL', s: 4 }, r.error || '计算拦截']);
      continue;
    }
    const notes: string[] = [];
    if (r.typ.rl) notes.push(`RL Typ 谷/均/峰 ${[r.typ.rl.valleyA, r.typ.rl.averageA, r.typ.rl.peakA].map((v) => v.toFixed(3)).join('/')} A`);
    if (r.derating.pwmTimingStatus !== 'PASS' && r.derating.pwmTimingStatus !== 'N/A') {
      notes.push(`脉宽:${r.derating.pwmTimingStatus}`);
    }
    if (r.max.feasibleMaxPowerW !== null && !Number.isFinite(r.max.pPwmTotal)) {
      notes.push(`可行最大:${r.max.feasibleMaxPowerW.toFixed(3)}W@${r.max.feasibleMaxDutyPct?.toFixed(1)}%`);
    }
    if (r.hasIncompleteLossData) {
      notes.push(`缺${r.missingAppliedParams.join('/')}(未计入)`);
    }
    s1.push([
      dev.meta.part_number,
      dev.meta.manufacturer || '-',
      dev.meta.package || '-',
      dev.meta.vds_max_V,
      { v: r.derating.vdsStatus, s: stStyle(r.derating.vdsStatus) },
      N2(r.max.rdsOhm * 1000),
      N2(r.p.qg.typ),
      N2(r.fomQg),
      N3(r.min.pPwmTotal),
      N3(r.typ.pPwmTotal),
      N3(r.max.pPwmTotal),
      N3(r.min.pBypass),
      N3(r.max.pBypass),
      N3(r.max.parts.pCond),
      N3(r.max.parts.pSw),
      N3(r.max.parts.pSwVoltage),
      N3(r.max.parts.pSwCurrent),
      N3(r.max.parts.pDead),
      { v: r.st.overall, s: stStyle(r.st.overall) },
      { v: r.overallVerdict, s: stStyle(r.overallVerdict) },
      notes.length > 0 ? notes.join('; ') : '完整可行',
    ]);
  }

  // Sheet 2: 工况与 WCCA 三值边界
  const s2: CellInput[][] = [
    H(['参数类别', '参数名称', 'Min / Typ / Max 设定值', '说明']),
    ['主评估器件', '型号 / 厂商', `${activeMos.meta.part_number} / ${activeMos.meta.manufacturer || '-'}`, `封装: ${activeMos.meta.package || '-'}`],
    [
      '主功率拓扑',
      '拓扑类型',
      cfg.topology,
      usesRl(cfg)
        ? `稳态 RL · ${cfg.topology === 'HALF_BRIDGE_SYNC' ? cfg.bridgeSide : '外部续流'}`
        : cfg.topology === 'HALF_BRIDGE_SYNC'
          ? `管位: ${cfg.bridgeSide}（默认上下桥同型号）`
          : cfg.topology === 'SINGLE_SWITCH'
            ? `负载性质: ${cfg.singleSwitchLoadType === 'RESISTIVE' ? '阻性 (1/6)' : '感性续流 (0.5)'}`
            : '',
    ],
    ['开关频率', 'PWM 频率 fsw (单值)', `${cfg.topology === 'STATIC_SWITCH' ? 0 : cfg.fswKhz} kHz`, '100% 直通模式强制 fsw=0'],
    ['车载12V电压', '稳态供电母线 Vbus', fmtBounded(cfg.vbus, 'V'), `稳态耐压降额红线: ${(cfg.vdsDeratingFactor * 100).toFixed(0)}% × Vds_max`],
    usesRl(cfg)
      ? ['负载与并联', '串联 RL', `${cfg.loadRMilliohm} mΩ / ${cfg.loadLUh} µH`, `并联 ${cfg.parallelCount} 颗。额定工况按 D 求流，扫描按平均电流反算 D，直通曲线按扫描电流估算。`]
      : ['负载与并联', '总负载电流 I_load', fmtBounded(cfg.iload, 'A'), `并联 ${cfg.parallelCount} 颗，单管Max含 ×${cfg.parallelImbalance} 偏流，整路按 I_load/N 独立求解再 ×N`],
    ['占空比', 'PWM 指令占空比 D', fmtBounded(cfg.dutyPct, '%'), '半桥按对称死区推导 D_hs=D-t_dead·f_sw, D_ls=1-D-t_dead·f_sw, D_dead=2·t_dead·f_sw (合计100%)'],
    ['死区时间', '死区 t_dead', fmtBounded(cfg.tdeadNs, 'ns'), 'Min 用于时序直通校验，Max 用于死区损耗与有效脉宽预算'],
    ['栅极驱动', '驱动模式 & Vgs', `${cfg.driveMode === 'CC' ? '恒流驱动' : '电压+电阻驱动'} · ${fmtBounded(cfg.vgs, 'V')}`, 'Max 通道取 Vgs_min，Min/快速开通取 Vgs_max'],
    ...(cfg.driveMode === 'CC'
      ? [
          ['栅极驱动', '拉电流 I_source', fmtBounded(cfg.iSourceMa, 'mA'), '假设 VCP 余量足够'],
          ['栅极驱动', '灌电流 I_sink', fmtBounded(cfg.iSinkMa, 'mA'), 'min(I_sink, Vgs(t)/(Rg_int+Rg_ext))'],
          ['栅极驱动', '外置电阻 Rg_ext', fmtBounded(cfg.rgExtCC, 'Ω'), ''],
          ['栅极驱动', '下拉内阻 R_pd', fmtBounded(cfg.rPdCC, 'Ω'), '仅关断保持时的米勒校核'],
        ]
      : [
          ['栅极驱动', '外部开通电阻 Rg_on', fmtBounded(cfg.rgOn, 'Ω'), ''],
          ['栅极驱动', '外部关断电阻 Rg_off', fmtBounded(cfg.rgOff, 'Ω'), ''],
          ['栅极驱动', '预驱拉电阻 Rdrv_on', fmtBounded(cfg.rDrvOn, 'Ω'), ''],
          ['栅极驱动', '预驱灌电阻 Rdrv_off', fmtBounded(cfg.rDrvOff, 'Ω'), ''],
        ]),
    ['WCCA边界', '固定结温 Tj', fmtBounded(cfg.tj, '°C'), '每条 Rds(on) 先按 k(Tj)/k(T_test) 修正至目标结温再按 Vgs 插值'],
    ['WCCA边界', '缺失兜底倍率 Max / Min', `${cfg.maxFallback} / ${cfg.minFallback}`, `高温 Qrr 放大系数: ${cfg.qrrHotFactor}`],
  ];

  // Sheet 3 & 4: 主评估器件电流扫描总表 + PWM 损耗分项
  const s3: CellInput[][] = [
    H([
      '总负载电流 (A)',
      '单管PWM稳态 Min (W)',
      '单管PWM稳态 Typ (W)',
      '单管PWM稳态 Max (W)',
      '单管100%直通 Min (W)',
      '单管100%直通 Typ (W)',
      '单管100%直通 Max (W)',
      '并联标称总PWM Max (W)',
    ]),
  ];
  const s4: CellInput[][] = [
    H([
      '总负载电流 (A)',
      'P_cond Min',
      'P_sw Min',
      'P_cond Typ',
      'P_sw Typ',
      'P_dead Typ',
      'P_cond Max',
      'P_sw Max',
      'P_sw_V Max(电压沿)',
      'P_sw_I Max(电流沿)',
      'P_dead Max',
      'P_rr Max',
      'P_oss Max',
      'P_gate_mos Max',
      'Max导通占比(%)',
      'Max开关占比(%)',
    ]),
  ];
  for (const I of currents) {
    const r = evaluateDevice(activeMos, cfg, I);
    if (r.error || !r.min || !r.typ || !r.max) continue;
    s3.push([
      N2(I),
      N3(r.min.pPwmTotal),
      N3(r.typ.pPwmTotal),
      N3(r.max.pPwmTotal),
      N3(r.min.pBypass),
      N3(r.typ.pBypass),
      N3(r.max.pBypass),
      N3(r.max.pPwmCluster),
    ]);
    const np = r.min.parts;
    const tp = r.typ.parts;
    const mp = r.max.parts;
    const totValid = Number.isFinite(r.max.pPwmTotal) && r.max.pPwmTotal > 1e-9;
    s4.push([
      N2(I),
      N3(np.pCond),
      N3(np.pSw),
      N3(tp.pCond),
      N3(tp.pSw),
      N3(tp.pDead),
      N3(mp.pCond),
      N3(mp.pSw),
      N3(mp.pSwVoltage),
      N3(mp.pSwCurrent),
      N3(mp.pDead),
      N3(mp.pRr),
      N3(mp.pOss),
      N3(mp.pGateMos),
      totValid ? N2((mp.pCond / r.max.pPwmTotal) * 100) : 'N/A',
      totValid ? N2((mp.pSw / r.max.pPwmTotal) * 100) : 'N/A',
    ]);
  }

  // Sheet 5: 桥臂直通 WCCA 校验
  const s5: CellInput[][] = [
    H([
      'MOS 型号',
      '计算td_off(ns)',
      't_off_max(ns)',
      't_on_min(ns)',
      't_dead_min(ns)',
      '时序裕量(ns)',
      '时序结论',
      'dv/dt_max(V/ns)',
      'V_gs_miller(V)',
      'V_th_worst(V)',
      '抗直通裕量(V)',
      '米勒结论',
      '总结论',
    ]),
  ];
  for (const ms of multiSeries) {
    const dev = devices[ms.idx];
    const r = evaluateDevice(dev, cfg);
    if (r.error || !r.st) continue;
    const st = r.st;
    if (!st.applicable) {
      s5.push([dev.meta.part_number, 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A']);
    } else {
      s5.push([
        dev.meta.part_number,
        N2(st.tdOffCalcNs),
        N2(st.tOffMaxNs),
        N2(st.tOnMinNs),
        N2(st.tDeadMinNs),
        N2(st.tMarginNs),
        { v: st.timingStatus, s: stStyle(st.timingStatus) },
        N2(st.dvdtMaxVns),
        N3(st.vMiller),
        N3(st.vThWorst),
        N3(st.vMargin),
        { v: st.millerStatus, s: stStyle(st.millerStatus) },
        { v: st.overall, s: stStyle(st.overall) },
      ]);
    }
  }

  // Sheet 6: 多管电流扫描横向对比
  const s6Header = ['总负载电流 (A)'];
  for (const ms of multiSeries) {
    s6Header.push(`${ms.part}_PWM_Max(W)`);
    s6Header.push(`${ms.part}_直通_Max(W)`);
  }
  const s6: CellInput[][] = [H(s6Header)];
  currents.forEach((I, rowIdx) => {
    const row: CellInput[] = [N2(I)];
    for (const ms of multiSeries) {
      const pt = ms.pts[rowIdx];
      row.push(N3(pt ? pt.pwmMax : NaN));
      row.push(N3(pt ? pt.bypassMax : NaN));
    }
    s6.push(row);
  });

  // Sheet 7: 主器件功耗公式与分步校核（Max / Typ / Min）
  const s7: CellInput[][] = [
    H(['通道', '步骤', '计算项目', '公式', '数值代入过程', '结果']),
  ];
  const activeRes = evaluateDevice(activeMos, cfg);
  if (!activeRes.error && activeRes.max && activeRes.typ && activeRes.min) {
    for (const [label, ch] of [
      ['Max (WCCA最劣)', activeRes.max],
      ['Typ (典型值)', activeRes.typ],
      ['Min (最小功耗)', activeRes.min],
    ] as const) {
      for (const step of ch.steps) {
        s7.push([label, step.stepNo, step.title, step.formula, step.substitution, step.resultText]);
      }
    }
    if (activeRes.st && activeRes.st.applicable) {
      for (const step of activeRes.st.steps) {
        s7.push(['直通WCCA校验', step.stepNo, step.title, step.formula, step.substitution, step.resultText]);
      }
    }
  }

  return [
    { name: '1_多管综合选型对比', rows: s1 },
    { name: '2_工况与WCCA边界', rows: s2 },
    { name: '3_主器件电流扫描', rows: s3 },
    { name: '4_PWM稳态损耗分项', rows: s4 },
    { name: '5_桥臂直通WCCA校验', rows: s5 },
    { name: '6_多管电流扫描对比', rows: s6 },
    { name: '7_功耗公式与分步校核', rows: s7 },
  ];
}

export function exportWccaReportToXlsx(
  devices: MosfetDevice[],
  activeIdx: number,
  cfg: OperatingConfig,
  currents: number[],
  multiSeries: SweepSeries[],
): Promise<SaveFileResult> {
  const sheets = buildWccaReportSheets(devices, activeIdx, cfg, currents, multiSeries);
  const bytes = buildXlsxBytes(sheets);
  const activeMos = devices[activeIdx] || devices[0];
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const safePart = sanitizeProjectFilename(activeMos.meta.part_number || 'MOS');
  const fname = `WCCA_12V_${safePart}_${cfg.topology}_${cfg.fswKhz}kHz_${stamp}.xlsx`;

  return saveFileDesktopAware(bytes, fname, {
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    filterName: 'Excel 工作簿',
    extensions: ['xlsx'],
  });
}

/**
 * 构建多管 25°C & 125°C 电流-稳态功耗对比专用 Excel（4 Sheet）
 */
export function buildMultiMosSweepSheets(
  projectName: string,
  devices: MosfetDevice[],
  cfg: OperatingConfig,
  dualSweep: DualTempSweepResult,
): SheetDefinition[] {
  const { currents, series25, series125 } = dualSweep;
  const H = (arr: string[]): CellInput[] => arr.map((v) => ({ v, s: 1 }));
  const N3 = (v: number | null | undefined): CellInput =>
    typeof v === 'number' && Number.isFinite(v) ? { v: Number(v.toFixed(4)), s: 6 } : 'N/A';
  const N2 = (v: number | null | undefined): CellInput =>
    typeof v === 'number' && Number.isFinite(v) ? { v: Number(v.toFixed(2)), s: 7 } : 'N/A';
  const stStyle = (s: string) =>
    s === 'PASS' ? 2 : s === 'WARN' ? 3 : s === 'FAIL' ? 4 : 0;

  // Sheet 1: 稳态工况与 25°C/125°C 多管对比汇总
  const s1: CellInput[][] = [
    H([
      'MOS 型号',
      '厂商',
      '封装',
      'Vds_max(V)',
      '25°C Rds_max(mΩ)',
      '125°C Rds_max(mΩ)',
      '25°C PWM Min(W)',
      '25°C PWM Typ(W)',
      '25°C PWM Max(W)',
      '125°C PWM Min(W)',
      '125°C PWM Typ(W)',
      '125°C PWM Max(W)',
      '综合 WCCA 结论',
    ]),
  ];

  const cfg25: OperatingConfig = {
    ...cfg,
    tj: { min: 25, typ: 25, max: 25, tolPct: 0, autoFromTol: false },
  };
  const cfg125: OperatingConfig = {
    ...cfg,
    tj: { min: 125, typ: 125, max: 125, tolPct: 0, autoFromTol: false },
  };

  for (const s25 of series25) {
    const dev = devices[s25.idx];
    const r25 = evaluateDevice(dev, cfg25);
    const r125 = evaluateDevice(dev, cfg125);
    const rMain = evaluateDevice(dev, cfg);
    s1.push([
      dev.meta.part_number,
      dev.meta.manufacturer || '-',
      dev.meta.package || '-',
      dev.meta.vds_max_V,
      N2(r25.max ? r25.max.rdsOhm * 1000 : NaN),
      N2(r125.max ? r125.max.rdsOhm * 1000 : NaN),
      N3(r25.min?.pPwmTotal),
      N3(r25.typ?.pPwmTotal),
      N3(r25.max?.pPwmTotal),
      N3(r125.min?.pPwmTotal),
      N3(r125.typ?.pPwmTotal),
      N3(r125.max?.pPwmTotal),
      { v: rMain.overallVerdict, s: stStyle(rMain.overallVerdict) },
    ]);
  }
  s1.push([]);
  s1.push([
    { v: '工程名称', s: 5 },
    projectName,
    { v: '拓扑与频率', s: 5 },
    `${cfg.topology} · ${cfg.topology === 'STATIC_SWITCH' ? 0 : cfg.fswKhz} kHz`,
  ]);
  s1.push([
    { v: '稳态母线 Vbus', s: 5 },
    fmtBounded(cfg.vbus, 'V'),
    { v: '驱动电压 Vgs', s: 5 },
    fmtBounded(cfg.vgs, 'V'),
  ]);
  s1.push([
    { v: usesRl(cfg) ? 'RL 扫描 · 按电流反求 D' : '额定电流 I_load', s: 5 },
    usesRl(cfg) ? `${cfg.loadRMilliohm} mΩ / ${cfg.loadLUh} µH` : fmtBounded(cfg.iload, 'A'),
    { v: '扫描范围', s: 5 },
    `${currents[0] ?? 0}A ~ ${currents[currents.length - 1] ?? 0}A (${currents.length} 点)`,
  ]);

  // Sheet 2: Tj = 25°C 多管 P-I 曲线（Min / Typ / Max）
  const h25 = ['负载电流 I (A)'];
  for (const s of series25) {
    h25.push(`${s.part}_25C_PWM_Min(W)`);
    h25.push(`${s.part}_25C_PWM_Typ(W)`);
    h25.push(`${s.part}_25C_PWM_Max(W)`);
  }
  const s2: CellInput[][] = [H(h25)];
  currents.forEach((I, rowIdx) => {
    const row: CellInput[] = [N2(I)];
    for (const s of series25) {
      const pt = s.pts[rowIdx];
      row.push(N3(pt?.pwmMin), N3(pt?.pwmTyp), N3(pt?.pwmMax));
    }
    s2.push(row);
  });

  // Sheet 3: Tj = 125°C 多管 P-I 曲线（Min / Typ / Max）
  const h125 = ['负载电流 I (A)'];
  for (const s of series125) {
    h125.push(`${s.part}_125C_PWM_Min(W)`);
    h125.push(`${s.part}_125C_PWM_Typ(W)`);
    h125.push(`${s.part}_125C_PWM_Max(W)`);
  }
  const s3: CellInput[][] = [H(h125)];
  currents.forEach((I, rowIdx) => {
    const row: CellInput[] = [N2(I)];
    for (const s of series125) {
      const pt = s.pts[rowIdx];
      row.push(N3(pt?.pwmMin), N3(pt?.pwmTyp), N3(pt?.pwmMax));
    }
    s3.push(row);
  });

  // Sheet 4: 25°C & 125°C 100% 直通导通 P-I 曲线（Min / Typ / Max）
  const hBypass = ['负载电流 I (A)'];
  for (const s of series25) {
    hBypass.push(`${s.part}_25C_直通_Typ(W)`);
    hBypass.push(`${s.part}_25C_直通_Max(W)`);
  }
  for (const s of series125) {
    hBypass.push(`${s.part}_125C_直通_Typ(W)`);
    hBypass.push(`${s.part}_125C_直通_Max(W)`);
  }
  const s4: CellInput[][] = [H(hBypass)];
  currents.forEach((I, rowIdx) => {
    const row: CellInput[] = [N2(I)];
    for (const s of series25) {
      const pt = s.pts[rowIdx];
      row.push(N3(pt?.bypassTyp), N3(pt?.bypassMax));
    }
    for (const s of series125) {
      const pt = s.pts[rowIdx];
      row.push(N3(pt?.bypassTyp), N3(pt?.bypassMax));
    }
    s4.push(row);
  });

  return [
    { name: '1_25C与125C多管汇总', rows: s1 },
    { name: '2_25C多管PI曲线_三值', rows: s2 },
    { name: '3_125C多管PI曲线_三值', rows: s3 },
    { name: '4_25C与125C直通PI曲线', rows: s4 },
  ];
}

export function exportMultiMosSweepToXlsx(
  projectName: string,
  devices: MosfetDevice[],
  cfg: OperatingConfig,
  dualSweep: DualTempSweepResult,
): Promise<SaveFileResult> {
  const sheets = buildMultiMosSweepSheets(projectName, devices, cfg, dualSweep);
  const bytes = buildXlsxBytes(sheets);
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const base = sanitizeProjectFilename(projectName || 'MOS_12V_WCCA');
  const fname = `${base}_多管PI功率电流_25C_125C_${stamp}.xlsx`;

  return saveFileDesktopAware(bytes, fname, {
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    filterName: 'Excel 工作簿',
    extensions: ['xlsx'],
  });
}

