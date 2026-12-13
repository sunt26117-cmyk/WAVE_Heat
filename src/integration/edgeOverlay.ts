import type {TabState,WaveformChannel} from '../types/models';

export function edgeTime(c:WaveformChannel,rising:boolean,start=-Infinity) {
  const {t,v}=c;
  let lo=Infinity,hi=-Infinity;
  if(t.length!==v.length || t.length<2)throw Error('没有有效波形。');
  for(let i=0;i<v.length;i++){
    if(!Number.isFinite(t[i]) || !Number.isFinite(v[i]) || (i && t[i]<=t[i-1]))throw Error('无效采样或时间轴。');
    lo=Math.min(lo,v[i]);hi=Math.max(hi,v[i]);
  }
  const level=(lo+hi)/2,arm=(hi-lo)*.15;
  let armed=false;
  for(let i=1;i<t.length;i++){
    if(rising?v[i-1]<level-arm:v[i-1]>level+arm)armed=true;
    if(armed && (rising?v[i-1]<level&&v[i]>=level:v[i-1]>level&&v[i]<=level)){
      const cross=t[i-1]+(t[i]-t[i-1])*(level-v[i-1])/(v[i]-v[i-1]);
      if(cross>=start)return cross;
      armed=false;
    }
  }
  throw Error(c.name+' 未找到指定方向的 50% 边沿。');
}

// Work on a separate tab. Preserve measured timestamps and raw sample buffers.
export function edgeOverlay(source:TabState,theory:TabState,anchor:string,rising:boolean) {
  const active=source.channels[source.activeChannelId??''];
  if (!active || !theory.channels[anchor]) throw Error('请先在示波器中选中参考电压通道。');
  if (!/^v$/i.test(active.unit.trim())) throw Error('请选择 V 单位的 Vgs 或 Vds 波形作为对齐参考。');
  const dt=edgeTime(active,rising,source.view.timeRangeSec?.start)-edgeTime(theory.channels[anchor],rising);
  const tab=structuredClone(source);
  tab.id='overlay_'+theory.id;
  tab.fileName='对齐 · '+source.fileName+' · '+(dt*1e6).toFixed(4)+' µs';
  delete tab.fileFingerprint;
  tab.layoutMode='unit-group';tab.separateView=false;tab.isOverlap=true;
  tab.channels[active.id].visible=true;
  const grids=new Map<Float64Array,Float64Array>();
  for(const id of theory.drawOrder) {
    const c=theory.channels[id];
    let newId='theory_'+id;
    while(tab.channels[newId])newId='ref_'+newId;
    if(!grids.has(c.t))grids.set(c.t,Float64Array.from(c.t,t=>t+dt));
    tab.channels[newId]={...c,id:newId,name:'理论 · '+c.name,t:grids.get(c.t)!,visible:c.visible||id===anchor,
      ltspiceRunIndex:active.ltspiceRunIndex,ltspiceStepLabel:active.ltspiceStepLabel,stepParams:active.stepParams};
    tab.drawOrder.push(newId);
  }
  return tab;
}
