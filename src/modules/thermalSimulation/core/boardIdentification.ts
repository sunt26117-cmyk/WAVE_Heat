import { THERMAL_CONTRACTS_SCHEMA_VERSION, TOPOLOGY_SOURCE_IDS, type StepResponseThermalModel, type CoupledRcThermalModel } from '../../../contracts/thermalContracts';
import { assembleUnifiedRcSystem } from './rcNetworkSolver';
import { solveDenseLinearSystem } from './numerics/linearSolve';
import { thermalModes } from './numerics/thermalModes';

const ids = TOPOLOGY_SOURCE_IDS.full_bridge_4;
export const paths = ids.flatMap((_,i) => ids.map((_,j) => 'Z'+(i+1)+(j+1)));
export type BoardInput = {
  board: string; timeUnit: 's'|'ms'|'us'; unit: 'K/W'|'mK/W'|'K';
  powers: number[]; plateau: boolean; columns?: number[];
};
export function splitTable(text: string) {
  const rows = text.trim().split(/\r?\n/).filter(line => line.trim());
  return rows.map(line => line.trim().split(/\s*[,;\t]\s*| +/).map(v=>v.replace(/^"|"$/g,'')));
}
export function detectColumns(header: string[]) {
  return ['time',...paths].map(path => header.findIndex(s => {
    const token = s.toUpperCase().replace(/[\[(].*$/,'').replace(/[_θQ→-]/gi,'');
    return path==='time' ? /^(TIME|T)(MS|US|S)?$/.test(token) : token===path;
  }));
}
export function importBoardTable(text: string, opt: BoardInput) {
  const [header,...rows] = splitTable(text);
  if (rows.length>100000) throw Error('请按时间抽取不超过 10 万行的阶跃曲线。');
  if (!opt.board.trim() || !header || rows.length<2) throw Error('请填写板号并提供表头及至少两行数据。');
  const cols=opt.columns ?? detectColumns(header);
  if (cols.length!==17 || new Set(cols).size!==17 || cols.some(c=>!Number.isInteger(c)||c<0||c>=header.length))
    throw Error('时间和 16 路自热、互热曲线必须逐列唯一映射。');
  const hint=header[cols[0]].toLowerCase().replace(/[μµ]/g,'u').match(/^(?:time|t)[ _[(]*(ms|us|s)[)\]]?$/);
  if (hint && hint[1]!==opt.timeUnit) throw Error('所选时间单位与表头 '+header[cols[0]]+' 不符。');
  const unit = {s:1,ms:1e-3,us:1e-6}[opt.timeUnit];
  if (opt.unit==='K' && (opt.powers.length!==4 || opt.powers.some(w=>!(w>0 && Number.isFinite(w)))))
    throw Error('ΔT 转 Zθ 需要各管独立阶跃加热的有效功率。');
  const timeSec:number[]=[];
  const curves=paths.map(()=>[] as number[]);
  const warnings:string[]=[];
  rows.forEach((row,k)=>{
    const values=cols.map(c=>row[c]?.trim() ? Number(row[c]) : NaN);
    if (row.length!==header.length || values.some(x=>!Number.isFinite(x)||x<0))
      throw Error('第 '+(k+2)+' 行缺列、负值或数值无效。请输入温升而非绝对温度。');
    const t=values[0]*unit;
    if (!Number.isFinite(t) || (k && t<=timeSec[k-1])) throw Error('时间必须严格递增，行 '+(k+2));
    timeSec.push(t);
    curves.forEach((curve,p)=>{
      const value=values[p+1] / (opt.unit==='K' ? opt.powers[p%4] : opt.unit==='mK/W' ? 1000 : 1);
      if (!Number.isFinite(value) || (t===0 && value!==0)) throw Error(paths[p]+' 在零时刻应为零，检查基线与单位。');
      curve.push(value);
    });
  });
  if (timeSec[0]>0) warnings.push('首个采样点前按原点线性插值。');
  curves.forEach((curve,p)=>{
    if (p%5===0 && !curve.some(x=>x>0)) throw Error(paths[p]+' 自热曲线不能全零。');
    if (curve.some((v,k)=>k && v<curve[k-1])) warnings.push(paths[p]+' 非单调，检查噪声和阶跃功率。');
    const q=(p%4)*4+Math.floor(p/4);
    if (q>p && curve.some((v,k)=>Math.abs(v-curves[q][k])>.1*Math.max(curve.at(-1)!,curves[q].at(-1)!,1e-9)))
      warnings.push(paths[p]+' 与 '+paths[q]+' 互易性偏差超过末值的 10%。');
  });
  const model:StepResponseThermalModel={
    id:'board_'+Date.now(), source:'BoardStepTest', createdAtIso:new Date().toISOString(),revision:1,
    schemaVersion:THERMAL_CONTRACTS_SCHEMA_VERSION,name:opt.board.trim()+' · 实测焊盘',
    kind:'step_response',topology:'full_bridge_4',referencePlane:'pad',sourceIds:[...ids],
    padLabels:ids.map(id=>id+' 漏极焊盘'), timeSec,
    zCurvesKPerW:ids.map((_,i)=>curves.slice(i*4,i*4+4)),plateauVerified:opt.plateau,
    pcbMeta:{boardCode:opt.board.trim(),measuredRangeNote:timeSec[0]+' – '+timeSec.at(-1)+' s'},
    notes:JSON.stringify({...opt,columns:cols.map(c=>header[c])}),
  };
  return {model,warnings};
}

// Unit steps at each pad. Use exactly the same G, C and injection indices as the runtime.
export function boardResponse(model:CoupledRcThermalModel, time:number[]) {
  const sys=assembleUnifiedRcSystem({},model);
  const next=thermalModes(sys.G,sys.C,sys.injectNodeIdx);
  if (!next) throw Error('拟合网络无法进行模态分解。');
  const zeros=new Float64Array(sys.nodeCount);
  const curves=paths.map(()=>new Float64Array(time.length));
  ids.forEach((_,j)=>{
    const watts=new Float64Array(4);
    watts[j]=1;
    time.forEach((t,k)=>{
      const step=next(zeros,watts,t);
      ids.forEach((_,i)=>curves[i*4+j][k]=step[sys.padNodeIdx[i]]);
    });
  });
  return curves;
}

// Independent damped least-squares identification in log(R),log(C). A finite
// measurement window does not identify a unique physical network or DC limit.
export function fitBoard(z:StepResponseThermalModel, withMass:boolean) {
  if (z.topology!=='full_bridge_4'||z.referencePlane!=='pad'||z.sourceIds.join()!==ids.join()||
      z.timeSec.filter(t=>t>0).length<6) throw Error('拟合需 Q1–Q4 焊盘数据及至少 6 个正时间点。');
  const curves=z.zCurvesKPerW.flat();
  const peak=curves.map(row=>row.reduce((a,b)=>Math.max(a,b),0));
  const weights=peak.map((v,p)=>1/Math.max(v,.02*peak[(p%4)*5],1e-8));
  const pairs=ids.flatMap((from,i)=>ids.slice(i+1).map(to=>({from,to})));
  const seed:number[]=[];
  ids.forEach((_,i)=>{
    const row=curves[5*i], r=z.zCurvesKPerW[i].reduce((s,v)=>s+v.at(-1)!,0);
    const k=row.findIndex(v=>v>=.63*peak[5*i]);
    if (!(r>0 && k>=0)) throw Error('无法估计自热时间常数。');
    seed.push(r,Math.max(z.timeSec[k],1e-6)/r);
  });
  for (const {from,to} of pairs) {
    const i=ids.indexOf(from),j=ids.indexOf(to);
    const resistance=peak[5*i]*peak[5*j]/Math.max(peak[4*i+j],peak[4*j+i],1e-7);
    seed.push(resistance);
    if (withMass) seed.push(.1*Math.min(seed[2*i+1],seed[2*j+1]));
  }
  const pcount=seed.length;
  function unpack(log:number[]): CoupledRcThermalModel {
    const x=log.map(Math.exp);
    let p=8;
    return {kind:'rc_network',topology:z.topology,sourceIds:[...ids],referencePlane:'pad',
      name:z.name+' · RC 拟合',source:'WAVE-BoardFit',id:z.id+'_fit',parentIds:[z.id],
      revision:1,createdAtIso:new Date().toISOString(),schemaVersion:z.schemaVersion,
      pcbMeta:z.pcbMeta,padLabels:z.padLabels,
      padToAmbientLadders:Object.fromEntries(ids.map((id,i)=>[id,[{r:x[2*i],c:x[2*i+1]}]])),
      couplingBranches:pairs.map(pair=>({...pair,rKPerW:x[p++],midpointCapacity:withMass?x[p++]:undefined}))};
  }
  const n=z.timeSec.length;
  const sample=Array.from({length:Math.min(72,n)},(_,k)=>Math.round(k*(n-1)/(Math.min(72,n)-1)));
  const times=sample.map(i=>z.timeSec[i]);
  const residual=(x:number[])=>boardResponse(unpack(x),times).flatMap((row,p)=>
    sample.map((k,i)=>(row[i]-curves[p][k])*weights[p]));
  const norm=(v:number[])=>v.reduce((a,b)=>a+b*b,0);
  const clamp=(x:number)=>Math.max(-16,Math.min(20,x));
  let x=seed.map(v=>clamp(Math.log(v))), e=residual(x), cost=norm(e), damping=.001;
  let converged=false;
  for (let iter=0;iter<60;iter++) {
    if (cost<1e-15) {converged=true;break;}
    const jac=x.map((_,j)=>residual(x.map((v,i)=>v+(i===j?1e-5:0))).map((r,k)=>(r-e[k])/1e-5));
    const a=new Float64Array(pcount*pcount),b=new Float64Array(pcount);
    jac.forEach((col,i)=>{
      col.forEach((v,k)=>b[i]-=v*e[k]);
      jac.forEach((other,j)=>a[i*pcount+j]=col.reduce((s,v,k)=>s+v*other[k],0));
      a[i*pcount+i]+=damping;
    });
    const delta=solveDenseLinearSystem(a,b,pcount);
    const y=x.map((v,i)=>clamp(v+Math.max(-1.5,Math.min(1.5,delta[i]))));
    const trial=residual(y), newCost=norm(trial);
    if (newCost<cost) {
      converged=cost-newCost<1e-8*cost;
      x=y; e=trial;cost=newCost;damping=Math.max(1e-9,damping/3);
      if (converged) break;
    } else {
      damping*=8;
      if (damping>1e9) break;
    }
  }
  const model=unpack(x);
  const errors=boardResponse(model,z.timeSec).map((row,p)=>{
    let sum=0,max=0;
    row.forEach((v,k)=>{const d=Math.abs(v-curves[p][k]);sum+=d*d;max=Math.max(max,d);});
    const rms=Math.sqrt(sum/n);
    return {path:paths[p],max,rms,percent:peak[p]>1e-9?100*rms/peak[p]:null};
  });
  model.notes=JSON.stringify({converged,errors,range:z.pcbMeta?.measuredRangeNote});
  return {model,errors,converged};
}
