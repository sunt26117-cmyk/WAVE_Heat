import {useState} from 'react';
import type {MeasuredLossSnapshot} from '../../contracts/thermalContracts';
import type {OperatingConfig,MosfetDevice} from '../../modules/mosSelector/types';

export function MeasurementReview({snapshot:s,device,cfg,onApply}:{
  snapshot:MeasuredLossSnapshot; device:MosfetDevice; cfg:OperatingConfig;
  onApply:(data?:MeasuredLossSnapshot)=>void;
}) {
  const [draft,set]=useState(s);
  const [confirmed,check]=useState(false);
  function change(delta:Partial<MeasuredLossSnapshot>) {
    set({...draft,...delta});check(false);onApply();
  }
  const matches=draft.devicePartNumber?.trim().toUpperCase()===device.meta.part_number.toUpperCase();
  const sideMatches=cfg.topology!=='HALF_BRIDGE_SYNC'||draft.side===cfg.bridgeSide;
  const ok=matches && sideMatches && Number.isFinite(draft.tempC) && !!draft.origin && !!draft.side &&
    !!draft.board?.trim() && !!draft.corner && !!draft.windowDurationSec && draft.windowDurationSec>0;
  const input='bg-well text-fg p-1 rounded-xs border border-line';
  return <div className="flex flex-wrap gap-2 items-center mb-2 text-[11px]">
    <label>来源 <select disabled={s.origin==='synthetic' || s.origin==='simulation'} className={input} value={draft.origin??''}
      onChange={e=>change({origin:e.target.value as typeof draft.origin})}>
      <option value="">待核实</option><option value="measured">实测</option>
      <option value="simulation">外部仿真</option><option value="synthetic">合成</option>
    </select></label>
    <input className={input} placeholder="测试器件型号" value={draft.devicePartNumber??''} onChange={e=>change({devicePartNumber:e.target.value})}/>
    <input className={input+' w-28'} placeholder="板号 / 模型版本" value={draft.board??''} onChange={e=>change({board:e.target.value})}/>
    <select className={input} value={draft.side??''} onChange={e=>change({side:e.target.value as typeof draft.side})}>
      <option value="">位置</option><option value="HIGH_SIDE">高边</option><option value="LOW_SIDE">低边</option><option value="SINGLE">单管</option>
    </select>
    <select className={input} value={draft.corner??''} onChange={e=>change({corner:e.target.value as typeof draft.corner})}>
      <option value="">角点</option><option>Min</option><option>Typ</option><option>Max</option><option>样机</option>
    </select>
    <label>Tj °C <input type="number" className={input+' w-16'} value={draft.tempC??''} onChange={e=>change({tempC:e.target.value?+e.target.value:undefined})}/></label>
    <label>窗口 s <input type="number" className={input+' w-24'} value={draft.windowDurationSec??''} onChange={e=>change({windowDurationSec:e.target.value?+e.target.value:undefined})}/></label>
    {(['eonIncludesQrr','eonIncludesEoss'] as const).map((k,i)=><label key={k}>Eon / {i?'Eoss':'Qrr'} <select className={input} value={String(draft[k])}
      onChange={e=>change({[k]:e.target.value==='undefined'?undefined:e.target.value==='true'})}>
      <option value="undefined">未知</option><option value="true">已包含</option><option value="false">未包含</option>
    </select></label>)}
    <label><input type="checkbox" disabled={!ok} checked={confirmed} onChange={e=>{
      check(e.target.checked);onApply(e.target.checked?{...draft,devicePartNumber:device.meta.part_number}:undefined);
    }}/> 已核对 {cfg.topology}、母线、驱动、频率与电流口径一致</label>
    {!ok && <span className="text-amber-300">{!matches?'核对型号':!sideMatches?'桥臂不符':'补全来源、位置、板号、温度、角点及时间窗'}</span>}
    {draft.origin && draft.origin!=='measured' && <span className="text-amber-300">仅作模型对比，不能用作实测标定。</span>}
  </div>;
}
