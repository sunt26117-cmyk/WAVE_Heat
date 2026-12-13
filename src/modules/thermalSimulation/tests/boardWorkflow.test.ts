import {test} from 'node:test';
import assert from 'node:assert/strict';
import {boardResponse,fitBoard,importBoardTable,paths,type BoardInput} from '../core/boardIdentification';
import {createDefaultCoupledRcModel,validateThermalJob} from '../core/solver';
import {createPackageRcModel} from '../core/packageRc';
import {ThermalSimSnapshotHub} from '../../../integration/hub';
import {DEFAULT_CONFIG as cfg,DEFAULT_DEVICES} from '../../mosSelector/presets';
import {mapPoint} from '../../../integration/inverterMap';
import {DEMO_MOTOR_PARAMS as params} from '../../focDyno/demoData';
import {libraryFields,DeviceExchange} from '../../../integration/deviceExchange';
import {parseRdsOnTempCurveImportJson} from '../../focThermal/lossModel';
import {buildWavePacket} from '../../mosSelector/wavePush';
import {defaultWaveOptions} from '../../mosSelector/mosWaveform';
import {edgeTime,edgeOverlay} from '../../../integration/edgeOverlay';
import type {TabState, WaveformChannel} from '../../../types/models';
import {buildPowerTempModelFromMosWcca} from '../../../integration/mosWccaBridge';
import {reconcileMeasuredLossWithWcca} from '../../../integration/reconciliation';

const board=createDefaultCoupledRcModel('full_bridge_4');
const device=DEFAULT_DEVICES[0];
const opt:BoardInput={timeUnit:'ms',unit:'K',board:'PCB-1',powers:[2,4,6,8],plateau:false};
test('Zij shuffled columns, temperature rise scaled by heating source, strict time and mapping',()=>{
  const header=['time',...paths].reverse();
  const rows=[header,header.map(()=>0),[1000,...paths.map((_,i)=>i+1)].reverse()];
  const {model}=importBoardTable(rows.join('\n'),opt);
  assert.deepEqual(model.timeSec,[0,1]);
  assert.equal(model.zCurvesKPerW[0][1][1],.5);
  assert.equal(model.zCurvesKPerW[1][0][1],2.5);
  assert.throws(()=>importBoardTable(rows.join('\n'),{...opt,columns:paths.map(()=>1)}));
  assert.throws(()=>importBoardTable(rows.join('\n').replace('1000','0'),opt));
  assert.throws(()=>importBoardTable(rows.join('\n'),{...opt,powers:[0,1,2,3]}));
  assert.throws(()=>importBoardTable(rows.join('\n').replace('time','time_s'),opt));
});
for (const mass of [true,false]) test('Coupled network identification, added thermal mass='+mass,()=>{
  const m=structuredClone(board);
  m.sourceIds.forEach((id,i)=>m.padToAmbientLadders[id]=[{r:10+i,c:1+i*.2}]);
  if(mass) m.couplingBranches.forEach(b=>b.midpointCapacity=.13);
  const t=[0,...Array.from({length:42},(_,i)=>.01*1.3**i)];
  const c=boardResponse(m,t);
  const s=[['time',...paths],...t.map((v,i)=>[v,...c.map(x=>x[i])])].join('\n');
  const z=importBoardTable(s,{...opt,unit:'K/W',timeUnit:'s'});
  const fit=fitBoard(z.model,mass);
  assert.ok(fit.converged);
  assert.ok(Math.max(...fit.errors.map(e=>e.max))<1e-5);
  const other=[.125,3.25,7.44,25.33];
  const a=boardResponse(m,other),b=boardResponse(fit.model,other);
  assert.ok(a.every((row,k)=>row.every((v,j)=>Math.abs(v-b[k][j])<1e-5)));
});
test('Package mismatch fails before thermal solve',()=>{
  const powerModel=buildPowerTempModelFromMosWcca({device,cfg}).model!;
  const pkg=createPackageRcModel({name:'x',form:'cauer',source:'test',stages:[{r:1,c:.2}],devicePartNumber:'wrong'});
  const r=validateThermalJob({model:board,jobId:'test',stages:[{id:'1',label:'s',fixedPowerW:{Q2:1,Q3:0,Q4:0},durationSec:1}],
    sourceBindings:{Q1:{sourceId:'Q1',mode:'temp_model',powerModel}},packageModels:{Q1:pkg},
    options:{cycles:1,mode:'steady',tAmbC:25,enableElectroThermalFeedback:false}});
  assert.ok(r.issues.some(i=>i.message.includes('不匹配')));
});
test('Device library normalized at test temperature and copied across workspace boundary',()=>{
  const store=new DeviceExchange();
  store.send({device,cfg});
  const d=store.selected()!.device;
  d.static_params.rds_on_table=[{vgs_V:10,tj_test_C:125,typ_mOhm:6}];
  d.static_params.rds_temp_curve=[{tj_C:25,k_norm:1},{tj_C:125,k_norm:2}];
  const fields=libraryFields(d,0);
  assert.equal(fields.focRdsInput,3);
  assert.equal(parseRdsOnTempCurveImportJson(fields.focRdsTempCurveJsonInput).points[2].ratioTo25C,2);
  assert.deepEqual(store.selected()!.device,device);
  const hub=new ThermalSimSnapshotHub();
  hub.pushPowerModel(buildPowerTempModelFromMosWcca({device,cfg}).model!);
  hub.beginProject();
  assert.equal(hub.getSnapshot().powerModels.length,0);
});
test('Forward drive and regeneration each count inverter losses exactly once',()=>{
  for(const iq of [5,-5]){
    const {r,lossW}=mapPoint({cfg,device},params,13.5,1000,iq,100);
    assert.ok(lossW>0);
    assert.ok(Math.abs((r.iBusEstA-params.iIdleA)*r.vBusCapV-r.pElecW-lossW)<1e-6);
    assert.equal(mapPoint({cfg,device},{...params,etaInv:.8},13.5,1000,iq,100).lossW,lossW);
  }
});
test('Six-switch current polarity, shared carrier, KCL and KVL on reverse leg',()=>{
  for (const angleDeg of [90,270]) {
    const run=buildWavePacket(device,cfg,{...defaultWaveOptions,cycles:2,angleDeg,overlay:false,six:true,phase:180,depth:.5,electricalHz:100}).runs[0];
    const {splitW,overlapW}=run.capture.audit;
    assert.ok(Math.abs(splitW.current+splitW.voltage-overlapW)<.01);
    const channels=Object.fromEntries(run.capture.traces.map(t=>[t.name,t]));
    assert.equal(channels.I_load_A.v[0]>0,angleDeg===90);
    assert.ok(Math.abs(['A','B','C'].reduce((s,p)=>s+channels['I_load_'+p].v[0],0))<1e-4);
    const {t}=channels.P_AH;
    for(let k=0;k<t.length;k++) {
      assert.ok(!k||t[k]>t[k-1]);
      assert.ok(Math.abs(channels.Id_AH.v[k]-channels.Id_AL.v[k]-channels.I_load_A.v[k])<1e-4);
      assert.ok(Math.abs(channels.Vds_AH.v[k]+channels.Vds_AL.v[k]-cfg.vbus.typ)<1e-4);
      assert.ok(!channels.PWM_AH.v[k]||!channels.PWM_AL.v[k]);
    }
  }
});
test('Overlay interpolates crossing, shifts only theory, preserves original tab',()=>{
  const tab=(start:number)=>({id:'ref',fileName:'f',activeChannelId:'v',drawOrder:['v'],view:{},
    channels:{v:{id:'v',unit:'V',t:new Float64Array([start,start+1,start+2]),v:new Float32Array([0,2,0])} as WaveformChannel}} as unknown as TabState);
  const ref=tab(4),sim=tab(0);
  const out=edgeOverlay(ref,sim,'v',true);
  assert.equal(edgeTime(out.channels.theory_v,true),4.5);
  assert.equal(edgeTime(out.channels.theory_v,false),5.5);
  assert.equal(sim.channels.v.t[0],0);
  assert.equal(ref.drawOrder.length,1);
});
test('Separate Qrr and Eoss comparison windows, Vds alert independent of total',()=>{
  const s={id:'s',source:'t',createdAtIso:'',revision:1,schemaVersion:'1',label:'test',sourceKind:'loss_breakdown' as const,pTotalW:1,pSwTotalW:.1,vdsPeakV:100};
  const read=(eonIncludesQrr?:boolean,eonIncludesEoss?:boolean)=>reconcileMeasuredLossWithWcca({...s,eonIncludesQrr,eonIncludesEoss},device,cfg);
  assert.equal(read().rows[2].status,'not_available');
  assert.ok(read(false,true).vdsPeakOverDerating);
  const sw=(a:boolean,b:boolean)=>read(a,b).rows[2].wccaTyp!;
  assert.ok(Math.abs(sw(true,true)+sw(false,false)-sw(true,false)-sw(false,true))<1e-9);
});
