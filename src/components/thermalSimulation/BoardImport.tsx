import {useMemo,useState} from 'react';
import {detectColumns, fitBoard, importBoardTable, paths, splitTable, type BoardInput} from '../../modules/thermalSimulation/core/boardIdentification';
import type {StepResponseThermalModel,CoupledRcThermalModel} from '../../contracts/thermalContracts';
import {useThermalTask} from './useThermalTask';

export function BoardImport({model,load,apply}:{model:StepResponseThermalModel;load:(m:StepResponseThermalModel,w:string[])=>void;apply:(m:CoupledRcThermalModel)=>void}) {
  const [text,setText]=useState('');
  const [columns,setColumns]=useState<number[]>([]);
  const [board,setBoard]=useState('');
  const [timeUnit,setTime]=useState<BoardInput['timeUnit']>('s');
  const [unit,setUnit]=useState<BoardInput['unit']>('K/W');
  const [powers,setPowers]=useState('1 1 1 1');
  const [plateau,setPlateau]=useState(false);
  const [fit,setFit]=useState<ReturnType<typeof fitBoard>>();
  const [message,setMessage]=useState('');
  const {busy,run,cancel}=useThermalTask(setMessage);
  const [mass,setMass]=useState(true);
  const header=useMemo(()=>splitTable(text.split('\n',1)[0])[0]??[],[text]);
  const input='bg-well border border-line rounded-xs p-1 text-fg';
  const button='px-2 py-1 rounded-xs bg-elevated border border-line text-cyan-300 disabled:opacity-40 cursor-pointer';
  function update(s:string) {
    setText(s);setColumns(detectColumns(splitTable(s.split('\n',1)[0])[0]??[]));setMessage('');
  }
  async function identify() {
    setFit(undefined);setMessage('');
    const reply=await run({kind:'fit',model,withMass:mass});
    if (reply?.kind==='fit') setFit(reply.data);
  }
  return <details className="w-full space-y-2 text-xs">
    <summary className="text-cyan-300 cursor-pointer">导入 16 路焊盘实测数据 · 辨识耦合 RC</summary>
    <p>每次只给一颗管施加恒功率阶跃。Z12 = Q1 漏极焊盘温升 / Q2 输入功率。四次测试应共用时间轴、环境及装配条件。仅接收焊盘数据。</p>
    <input type="file" accept=".csv,.txt,.tsv" onChange={async e=>{const f=e.target.files?.[0];if(f)update(await f.text());}}/>
    <textarea className={input+' w-full'} value={text} onChange={e=>update(e.target.value)} rows={3} placeholder={['time',...paths].join(',')}/>
    <div className="flex gap-2 flex-wrap">
      <input className={input} value={board} placeholder="板号 / 版本" onChange={e=>setBoard(e.target.value)}/>
      <select className={input} value={timeUnit} onChange={e=>setTime(e.target.value as typeof timeUnit)}>{['s','ms','us'].map(u=><option key={u}>{u}</option>)}</select>
      <select className={input} value={unit} onChange={e=>setUnit(e.target.value as typeof unit)}><option>K/W</option><option>mK/W</option><option value="K">ΔT (K)</option></select>
      {unit==='K' && <label>Q1–4 阶跃功率 W <input className={input} value={powers} onChange={e=>setPowers(e.target.value)}/></label>}
      <label><input type="checkbox" checked={plateau} onChange={e=>setPlateau(e.target.checked)}/> 已独立确认全部末值达到稳态</label>
    </div>
    {!!header.length && <div className="grid grid-cols-4 gap-1">{['时间',...paths].map((v,i)=><label key={v}>{v} <select className={input+' max-w-24'} value={columns[i]} onChange={e=>setColumns(columns.map((c,k)=>k===i?+e.target.value:c))}>
      <option value={-1}>选列</option>{header.map((h,k)=><option key={k} value={k}>{k+1} {h}</option>)}</select></label>)}</div>}
    <button className={button} disabled={!text || busy} onClick={()=>{
      try {
        const r=importBoardTable(text,{board,timeUnit,unit,powers:powers.trim().split(/[ ,，]+/).map(Number),columns,plateau});
        load(r.model,r.warnings);
      } catch(e){setMessage(String(e));}
    }}>校验并载入数据</button>
    <div className="flex flex-wrap gap-2 items-center">
      当前模型 {model.name} · 至 {model.timeSec.at(-1)} s
      <label><input type="checkbox" disabled={busy} checked={mass} onChange={e=>{setFit(undefined);setMass(e.target.checked);}}/> 拟合互热支路中点热容</label>
      <button className={button} onClick={busy?cancel:identify}>{busy?'取消拟合':'拟合当前 16 路曲线'}</button>
    </div>
    {message && <p className="text-amber-300">{message}</p>}
    {fit && <><p className="text-amber-300">{fit.converged?'迭代收敛':'未收敛，仅供排查'} · 每管一阶对环境 RC，互热支路采用对称模型。误差来自拟合数据，超出实测时长的预测需另行验证。</p>
      <div className="grid grid-cols-2 gap-2">
      <table><thead><tr><th>路径</th><th>RMSE K/W</th><th>峰值归一 %</th><th>最大偏差 K/W</th></tr></thead>
        <tbody>{fit.errors.map(e=><tr key={e.path} className={(e.percent??0)>10?'text-amber-300':''}><td>{e.path}</td><td>{e.rms.toPrecision(3)}</td><td>{e.percent?.toFixed(2)??'—'}</td><td>{e.max.toPrecision(3)}</td></tr>)}</tbody></table>
      <div>R (K/W) · C (J/K)
        {Object.entries(fit.model.padToAmbientLadders).map(([k,[s]])=><p key={k}>{k} → 环境　{s.r.toPrecision(4)} · {s.c.toPrecision(4)}</p>)}
        {fit.model.couplingBranches.map(b=><p key={b.from+b.to}>{b.from} ↔ {b.to}　{b.rKPerW.toPrecision(4)} · {b.midpointCapacity?.toPrecision(4)??'—'}</p>)}
        <button className={button} disabled={!fit.converged} onClick={()=>apply(fit.model)}>使用拟合 RC（保留当前 Zθ 页数据）</button>
      </div></div></>}
  </details>;
}
