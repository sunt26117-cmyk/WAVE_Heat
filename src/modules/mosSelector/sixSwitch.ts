import {computeDutySample} from '../../shared/modulation';
import {captureMos, type WaveOptions} from './mosWaveform';
import {averagePower, type Trace} from './waveform/engine';
import type {MosfetDevice, OperatingConfig} from './types';
import type {WavePacketRun} from './wavePush';

export interface SixOptions extends WaveOptions {
  depth:number; phase:number; electricalHz:number;
}

// Rotate one periodic solution, keeping exact edge samples. The new endpoints
// are interpolated at a single common carrier origin, not at a gate transition.
function rotate(traces:Trace[],period:number,offset:number,reverse:boolean,phase:string) {
  const t=traces[0].t;
  const cut=period*(1-offset);
  let k=1;
  while(k<t.length-1 && t[k]<=cut) k++;
  const order:number[]=[];
  for(let i=k;i<t.length-1;i++)order.push(i);
  for(let i=0;i<k;i++)order.push(i);
  const shifted=(i:number)=>t[i]-cut+(i<k?period:0);
  const indices=order.filter(i=>shifted(i)>1e-16 && shifted(i)<period-1e-16);
  const time=Float64Array.from([0,...indices.map(shifted),period]);
  const out:Trace[]=[];
  for(const tr of traces) {
    const side=tr.name.endsWith('_HS')?'H':tr.name.endsWith('_LS')?'L':'';
    if(!side && !['I_load','DeadTime','P_overlap','I_rr'].includes(tr.name))continue;
    const dest=reverse?(side==='H'?'L':'H'):side;
    const sign=reverse && tr.name==='I_load'?-1:1;
    const name=side?tr.name.slice(0,-2)+phase+dest:tr.name+'_'+phase;
    const v=new Float32Array(time.length);
    const f=(cut-t[k-1])/(t[k]-t[k-1]);
    v[0]=v[v.length-1]=sign*(tr.v[k-1]*(1-f)+tr.v[k]*f);
    indices.forEach((i,j)=>v[j+1]=sign*tr.v[i]);
    out.push({name,unit:tr.unit,t:time,v});
  }
  return out;
}

export function captureSix(device:MosfetDevice,cfg:OperatingConfig,o:SixOptions):WavePacketRun {
  if (cfg.topology!=='THREE_PHASE_SVPWM' || !(cfg.fswKhz>0) ||
      ![o.depth,o.phase,o.angleDeg,o.electricalHz].every(Number.isFinite) ||
      o.depth<0 || o.depth>1 || o.electricalHz<0 || o.electricalHz>cfg.fswKhz*500 ||
      !Number.isInteger(o.cycles)||o.cycles<1||o.cycles>20)
    throw Error('请检查调制度 (0–1)、相角、电频率和载波周期数。');
  const period=1/(cfg.fswKhz*1000);
  const traces:Trace[]=[];
  const warnings=new Set<string>(['三相共用中心对齐载波，每周期保持相电流和占空比；反向电流镜像上下管。各位置按单管显示。']);
  let first:ReturnType<typeof captureMos>|undefined;
  let meanRef=0;
  const splitW={current:0,voltage:0};
  for (let i=0;i<3;i++){
    const phase='ABC'[i];
    const runs:Trace[][]=[];
    let length=1;
    for(let k=0;k<o.cycles;k++){
      const angle=(o.angleDeg+360*k*period*o.electricalHz)*Math.PI/180;
      const duties=computeDutySample(angle+o.phase*Math.PI/180,o.depth,cfg.dynoModulation?.mode??'SVPWM');
      const hs=[duties.da,duties.db,duties.dc][i];
      const sin=Math.sin(angle-i*2*Math.PI/3);
      const scale=Math.abs(sin)<1e-10?0:Math.SQRT2*Math.abs(sin);
      const reverse=scale>0 && sin<0;
      const d=100*(reverse?1-hs:hs);
      const current=cfg.iload;
      const res=captureMos(device,{...cfg,topology:'HALF_BRIDGE_SYNC',bridgeSide:'HIGH_SIDE',
        singleSwitchLoadType:'INDUCTIVE',dutyPct:{...cfg.dutyPct,min:d,typ:d,max:d,autoFromTol:false},
        iload:{...current,min:scale*current.min,typ:scale*current.typ,max:scale*current.max}},
        {...o,cycles:1,rateHz:undefined});
      first??=res;
      res.warnings.forEach(w=>warnings.add(w));
      meanRef+=res.reference.parts.pSw/o.cycles;
      splitW.current+=res.capture.audit.splitW.current/o.cycles;
      splitW.voltage+=res.capture.audit.splitW.voltage/o.cycles;
      const part=rotate(res.capture.traces,period,reverse?(1+hs)/2:(1-hs)/2,reverse,phase);
      length+=part[0].t.length-1;
      if(length>600001)throw Error('每相采样点超过 60 万，请减少周期。');
      runs.push(part);
    }
    const time=new Float64Array(length);
    const dest=runs[0].map(tr=>({...tr,t:time,v:new Float32Array(length)}));
    let start=0;
    runs.forEach((run,k)=>{
      run[0].t.forEach((t,j)=>time[start+j]=t+k*period);
      run.forEach((tr,j)=>dest[j].v.set(tr.v,start));
      start+=run[0].t.length-1;
    });
    traces.push(...dest);
  }
  const power=(re:RegExp)=>traces.filter(tr=>re.test(tr.name)).reduce((s,tr)=>s+averagePower(tr.t,tr.v),0);
  const base=first!.capture;
  return {channel:o.channel,reference:first!.reference,referenceOverlapW:meanRef,warnings:[...warnings],
    capture:{...base,time:traces[0].t as Float64Array<ArrayBuffer>,traces,markers:[],times:undefined,warnings:[...warnings],
      audit:{highW:power(/^P_[ABC]H$/),lowW:power(/^P_[ABC]L$/),overlapW:power(/^P_overlap_/),
        splitW,recoveryNc:period*1e9*power(/^I_rr_/)}}};
}
