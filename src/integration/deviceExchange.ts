import type {MosfetDevice,OperatingConfig} from '../modules/mosSelector/types';
import {DEFAULT_DEVICES} from '../modules/mosSelector/presets';

const key='mosfet_wcca_devices_v2';
const pmosSeedFlag='mosfet_wcca_pmos_seeded_v1';
export interface SelectedInverter {device:MosfetDevice; cfg:OperatingConfig}
export function loadLibrary():MosfetDevice[] {
  try {
    const stored=JSON.parse(localStorage.getItem(key)??'null');
    if (Array.isArray(stored) && stored.length && stored.every(d=>d?.meta?.part_number && d.static_params?.rds_on_table)) {
      if (!localStorage.getItem(pmosSeedFlag)) {
        const existingParts = new Set(stored.map((d: MosfetDevice) => d.meta.part_number.toLowerCase()));
        const pmosDefaults = DEFAULT_DEVICES.filter(
          (d) => d.meta.channel_type === 'P-Channel' && !existingParts.has(d.meta.part_number.toLowerCase()),
        );
        const merged = pmosDefaults.length > 0 ? [...stored, ...structuredClone(pmosDefaults)] : stored;
        localStorage.setItem(pmosSeedFlag, '1');
        if (pmosDefaults.length > 0) {
          localStorage.setItem(key, JSON.stringify(merged));
        }
        return merged;
      }
      return stored;
    }
  } catch { /* storage disabled */ }
  return structuredClone(DEFAULT_DEVICES);
}

// This session owns only explicit transfers. Electrical solver inputs remain local snapshots.
export class DeviceExchange {
  private library=loadLibrary();
  private inverter?:SelectedInverter;
  private version=0;
  private listeners=new Set<()=>void>();
  subscribe=(fn:()=>void)=>{this.listeners.add(fn);return ()=>{this.listeners.delete(fn);};};
  revision=()=>this.version;
  private notify(){this.version++;this.listeners.forEach(fn=>fn());}
  devices(){return structuredClone(this.library);}
  selected(){return structuredClone(this.inverter);}
  publish(devices:MosfetDevice[]){
    this.library=structuredClone(devices);
    try{localStorage.setItem(key,JSON.stringify(devices));}catch{/* session only */}
    if (this.inverter && !devices.some(d=>JSON.stringify(d)===JSON.stringify(this.inverter!.device))) this.inverter=undefined;
    this.notify();
  }
  send(value?:SelectedInverter){this.inverter=structuredClone(value);this.notify();}
}
export const deviceExchange=new DeviceExchange();

export function libraryFields(d:MosfetDevice, index:number) {
  const row=d.static_params.rds_on_table[index];
  if (!row || !row.typ_mOhm || !(row.vgs_V>0)) throw Error('缺少有效的典型 Rds 或测试栅压。');
  const pts=[...(d.static_params.rds_temp_curve??[])].sort((a,b)=>a.tj_C-b.tj_C);
  const ratio=(t:number)=>{
    const b=pts.findIndex(p=>p.tj_C>=t);
    if (b<0 || (b===0 && pts[b].tj_C!==t)) return NaN;
    if (pts[b].tj_C===t) return pts[b].k_norm;
    const a=pts[b-1];
    return a.k_norm+(pts[b].k_norm-a.k_norm)*(t-a.tj_C)/(pts[b].tj_C-a.tj_C);
  };
  const temp=row.tj_test_C??25;
  const scale=temp===25?1:ratio(temp)/ratio(25);
  if (!(scale>0 && Number.isFinite(scale))) throw Error('温度曲线未覆盖 25°C 和阻值测试温度，无法归一。');
  // The receiving module requires three anchors. A marked linear midpoint
  // preserves a two-point line exactly without extending its temperature range.
  const midpoint=pts.length===2 && pts.some(p=>p.tj_C===25);
  const temps=[...pts.map(p=>p.tj_C),25];
  if(midpoint)temps.push((pts[0].tj_C+pts[1].tj_C)/2);
  const curve=pts.length>=2 && ratio(25)>0 ? JSON.stringify({
    schema:'wave-test-rdson-temperature',schemaVersion:1,referenceTemperatureC:25,
    referenceGateVoltageV:row.vgs_V,provenance:'user_import',partNumber:d.meta.part_number,
    sourceNote:midpoint?'两点数据，中点为线性插值。':'选型库导入',
    points:[...new Set(temps)].sort((a,b)=>a-b).map(t=>({tjC:t,ratioTo25C:ratio(t)/ratio(25)})),
  }):'';
  const diode=d.body_diode;
  return {focRdsInput:row.typ_mOhm/scale,focRds25ReferenceVgsInput:row.vgs_V,
    focRdsOperatingVgsInput:row.vgs_V,focRdsTempCurveJsonInput:curve,
    focVsdInput:diode?.vsd_V?.typ,focQrrInput:diode?.qrr_nC?.typ,
    focQrrIrefInput:diode?.test_cond?.if_A,focQrrReferenceVdsInput:diode?.test_cond?.vr_V,
    focQrrReferenceDiDtInput:diode?.test_cond?.didt_A_us,
    focConstCossPfInput:d.dynamic_params.coss_pF?.typ,
    focQrrReferenceTjInput:'',focQrrReferenceVgsInput:'',focRjcOverrideInput:'',focEswInput:'',focEossInput:'',
    focEossCurveInput:'',focEossCurveJsonInput:'',focEossCurveCsvInput:'',focEossCurveModeSelect:'scalar'};
}
