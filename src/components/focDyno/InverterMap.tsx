import {useState,useSyncExternalStore} from 'react';
import type {MotorParams} from '../../modules/focDyno/motorPhysics';
import {resolveParamsForSolver} from '../../modules/focDyno/demoData';
import {deviceExchange,type SelectedInverter} from '../../integration/deviceExchange';
import {mapPoint} from '../../integration/inverterMap';

interface Props {params:MotorParams; apply:(patch:Partial<MotorParams>)=>void}
export function InverterMap(props:Props) {
  const rev=useSyncExternalStore(deviceExchange.subscribe,deviceExchange.revision);
  const selected=deviceExchange.selected();
  return selected?<Grid key={rev} {...props} sel={selected}/>:null;
}
function Grid({sel,params,apply}:Props&{sel:SelectedInverter}) {
  const [tj,setTj]=useState(String(sel.cfg.tj.typ));
  const [v,setV]=useState(String(sel.cfg.vbus.typ));
  const [rpm,setRpm]=useState('500 1000 1500 2000 2500');
  const [iq,setIq]=useState('-10 -5 5 10 20');
  const [note,setNote]=useState('');
  const [grid,setGrid]=useState<{key:string; rows:{rpm:number;iq:number;point?:ReturnType<typeof mapPoint>;error?:string}[][]}>();
  const key=JSON.stringify([params,v,tj,rpm,iq]);
  function compute(){
    setNote('');setGrid(undefined);
    const p=resolveParamsForSolver(params);
    if (!p) return setNote('先在测功台载入电机参数或示例。');
    const list=(s:string)=>s.trim().split(/[,，\s]+/).map(Number);
    const speeds=list(rpm),currents=list(iq);
    if(!tj.trim()||!Number.isFinite(+tj)||!(+v>0)||speeds.length*currents.length>144||
       [...speeds,...currents].some(x=>!x||!Number.isFinite(x))) return setNote('请填写有效电压、结温与非零转速和电流，最多 144 点。');
    setGrid({key,rows:speeds.map(n=>currents.map(i=>{
      try{return {rpm:n,iq:i,point:mapPoint(sel,p,+v,n,i,+tj)};}
      catch(e){return {rpm:n,iq:i,error:String(e)};}
    }))});
  }
  return <details className="px-4 py-2 bg-panel border-b border-line text-xs">
    <summary className="cursor-pointer text-cyan-300">器件效率 MAP · {sel.device.meta.part_number} · {sel.cfg.fswKhz} kHz · Typ</summary>
    <p className="py-2">三相正弦 SVPWM，Id=0，负 Iq 支持回馈。逐点复算六个开关位损耗，含并联、线损及静态电流。点击有效单元格将该点 ηinv、等效 Rds、Vsd、死区和频率写入测功台。其他页面仍使用单点效率。</p>
    <div className="flex flex-wrap items-end gap-2">
      {[['母线 V',v,setV],['Tj °C',tj,setTj],['转速 rpm',rpm,setRpm],['Iq 峰值 A',iq,setIq]].map(([label,value,set],k)=>
        <label key={k}>{String(label)} <input className={'bg-well border border-line p-1 '+(k<2?'w-16':'w-52')} value={String(value)} onChange={e=>(set as (x:string)=>void)(e.target.value)}/></label>)}
      <button className="bg-elevated border border-line px-3 py-1 cursor-pointer" onClick={compute}>计算效率 MAP</button>
    </div>
    {grid?.key===key && <div className="overflow-x-auto py-2"><table className="text-center"><thead><tr><th>rpm / Iq</th>{grid.rows[0].map((c,i)=><th key={i}>{c.iq} A</th>)}</tr></thead>
      <tbody>{grid.rows.map((row,j)=><tr key={j}><th>{row[0].rpm}</th>{row.map(({point:p,error},k)=>
        <td key={k} title={error??p?.missing.join('、')} className="border border-line">
          {p?<button disabled={p.patch.etaInv<=0} className="px-3 py-1 cursor-pointer" style={{backgroundColor:'rgba(20,170,134,'+p.r.etaEst*.5+')'}}
            onClick={()=>{apply(p.patch);setNote('已应用 '+row[0].rpm+' rpm / '+row[k].iq+' A 的参数，ηinv = '+(100*p.patch.etaInv).toFixed(2)+'%。');}}>
            {(100*p.r.etaEst).toFixed(1)}% · {p.lossW.toFixed(2)} W{p.missing.length?' *':''}</button>:<button onClick={()=>setNote(error??'')}>N/A</button>}
        </td>)}</tr>)}</tbody></table><p>系统效率 · 六桥位总耗散。* 缺参数可能低估，悬停查看。点击 N/A 查看原因。</p></div>}
    <p className="text-amber-300">{note}</p>
  </details>;
}
