import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as w from '../../../integration';
import {DEFAULT_CONFIG, DEFAULT_DEVICES} from '../../mosSelector/presets';
import {captureMos} from '../../mosSelector/mosWaveform';
import {evaluateDevice} from '../../mosSelector/wccaEngine';

const ids=['Q1','Q2','Q3','Q4'] as const;
const stage=(p=1,durationSec=5)=>({id:'a',label:'pulse',durationSec,fixedPowerW:{Q1:p,Q2:0,Q3:0,Q4:0}});
function job(): w.ThermalJob {
  return {jobId:'review',model:w.createReference4MosMatrixModel('step_response'),
    options:{mode:'transient',tAmbC:25,cycles:1,enableElectroThermalFeedback:false},
    stages:[stage()],sourceBindings:Object.fromEntries(ids.map(sourceId=>[sourceId,{sourceId,mode:'fixed'}]))};
}
const curve=(p=1,end=3)=>w.createPowerTempModel({name:'P',source:'test',sourceKind:'mos_selector_wcca',tempDomain:'pad',hasBreakdown:false,
  points:[{tempC:25,pTotalW:p},{tempC:125,pTotalW:end}]});
test('Import stall uses measured current, including after a previous passive RL run',()=>{
  const snapshot=(modDepthM:number)=>w.buildOperatingPointSnapshotFromDyno({vBusV:13.5,iqPeakA:100,isStall:true,rpm:0,feHz:0,modDepthM,phiCmdDeg:0,fswKhz:20,tDeadNs:500,tAmbC:25});
  assert.notEqual(snapshot(.2).fingerprint,snapshot(.4).fingerprint);
  const {nextCfg}=w.previewDynoOperatingPointForMosConfig(snapshot(.2),{...DEFAULT_CONFIG,singleSwitchLoadType:'RL'});
  assert.equal(nextCfg.singleSwitchLoadType,'INDUCTIVE');
  assert.equal(evaluateDevice(DEFAULT_DEVICES[0],nextCfg).typ?.iloadInput,100);
});
test('SVPWM phase shifts reach the waveform as 70% and 30% command pulses', () => {
  for (const phaseOffsetDeg of [0, 180]) {
    const { input } = captureMos(DEFAULT_DEVICES[0], {
      ...DEFAULT_CONFIG, topology: 'THREE_PHASE_SVPWM',
      dynoModulation: { mode: 'SVPWM', phaseOffsetDeg, normalizedDepth: .8 / Math.sqrt(3) },
    });
    assert.ok(Math.abs(input.duty - (phaseOffsetDeg === 0 ? .7 : .3)) < 1e-9);
  }
});
test('No false continuous rating beyond measured or searched time',()=>{
  const j=job();
  j.stages=[stage(8.5)];
  const r=w.lookupAllowablePulseDuration(j,150);
  assert.equal(r.neverReachesLimit,false);
  assert.equal(r.maxDurationSec,30);
  assert.equal(r.converged,false);
  const rc=w.createDefaultCoupledRcModel('full_bridge_4');
  rc.couplingBranches=[];
  for(const id of ids) rc.padToAmbientLadders[id]=[{r:20,c:50}];
  j.model=rc;
  j.stages=[stage(10)];
  const slow=w.lookupAllowablePulseDuration(j,150);
  assert.equal(slow.neverReachesLimit,false);
  assert.equal(slow.converged,false);
  const cross=w.lookupAllowablePulseDuration(j,150,{maxDurationSec:1500,tolC:0.001});
  assert.ok(Math.abs(cross.maxDurationSec-980.829)<0.15);
});
test('Wave windows conserve energy and reject incomplete/ambiguous input',()=>{
  const ch=(name:string,end=2)=>({name,unit:'W',t:[0,.5,end],v:[10,10,10]});
  const extract=(channels:ReturnType<typeof ch>[])=>w.extractMissionStageFromScopeChannels({windowStartSec:0,windowEndSec:2,sourceIds:ids,channels});
  assert.equal(extract([ch('P_total')]).valid,false);
  const split = w.extractMissionStageFromScopeChannels({
    channels: [ch('P_total')], sourceIds: ids, windowStartSec: 0, windowEndSec: 1,
    allocation: 'split',
  });
  assert.equal(split.totalEnergyJ, 10);
  for (const id of ids) assert.equal(split.stage?.fixedPowerW[id], 2.5);
  assert.equal(extract([ch('P_Q1')]).valid,false);
  assert.equal(extract([...ids.map(id=>ch('P_'+id)),ch('P_Q1')]).valid,false);
  const data=ids.map((id,i)=>ch('P_'+id,i===3?1:2));
  for(const channels of [data,[...data].reverse()]){
    const r=extract(channels);
    assert.equal(r.durationSec,1);
    assert.equal(r.totalEnergyJ,40);
  }
});
test('Missing fixed power is not zero. Disabled thermal feedback holds P(Tamb)',()=>{
  const j=job();
  delete j.stages[0].fixedPowerW.Q1;
  assert.equal(w.validateThermalJob(j).valid,false);
  j.sourceBindings.Q1={sourceId:'Q1',mode:'temp_model',powerModel:curve()};
  for(const model of [j.model,w.createDefaultCoupledRcModel('full_bridge_4')]){
    const r=w.solveThermalJob({...j,model});
    assert.ok(r.valid);
    assert.equal(r.summaries[0].pEndW,1);
  }
});
test('Reject missing candidate scales, exclude runaway, compute simultaneous peak',()=>{
  const j=job();
  j.stages.push(stage(0,10));
  const run=(p:number)=>w.runCandidateThermalComparison(j,[{id:'p',label:'p',powerModel:curve(p,p)}]);
  assert.equal(run(1).bestCandidateId,null);
  j.stages.forEach((s,i)=>s.modelScale=Object.fromEntries(ids.map((id,k)=>[id,Number(i===k)])));
  assert.equal(run(1).rows[0].pPeakTotalW,1);
  assert.equal(run(1000).bestCandidateId,null);
});
test('Snapshots cannot mutate the live source',()=>{
  const hub=w.thermalSimHub;
  hub.clearForTests();
  hub.pushPowerModel(curve());
  const snapshot=hub.getSnapshot();
  try {snapshot.powerModels[0].points[0].pTotalW=42;} catch {}
  assert.equal(hub.getSnapshot().powerModels[0].points[0].pTotalW,1);
});

// Python reference: TherMOS bdd84f6, sfNet._matrices(cpl=0) and _simModal.
// Two stages per thermal path. Pair conductance linspace(.02,.06), stage 2 uncoupled.
const references = [
[[0.0, 0.0, 0.0, 0.0], [0.09724601261986297, 0.03253362874672649, 0.00022865886146658924, 0.16181326885744887], [0.17708112347145566, 2.8267031734034873, 1.5464287919863144, 1.5475882752788297], [0.2435213762661454, 1.3110980751847912, 0.8283358860060029, 0.8279222563806452]],
[[0.0, 0.0, 0.0, 0.0, 0.0, 0.0], [0.09719444113451081, 0.03252841482861765, 0.00025630716939267203, 0.16168537532293742, 0.06484618785395252, 0.032584699137929364], [0.4370762595708115, 3.0018416449852845, 1.8312978255673682, 1.8572199458087977, 0.753654542230694, 7.357700940310283], [0.5638443012383526, 1.5307491768527706, 1.157396997603226, 1.1784134340242285, 0.865117376600733, 2.726823098552991]],
];
for (const [index,topology] of (['full_bridge_4','foc_6'] as const).entries()) {
  test('TherMOS modal parity: '+topology,()=>{
    const j=job(), m=w.createDefaultCoupledRcModel(topology);
    const nodes=m.sourceIds;
    m.couplingBranches=[];
    const pairs=nodes.length*(nodes.length-1)/2;
    for(const [i,from] of nodes.entries()){
      m.padToAmbientLadders[from]=[{r:.6,c:.09},{r:12,c:5}];
      for(const to of nodes.slice(i+1)) m.couplingBranches.push({
        from,to,rKPerW:1/(.02+.04*m.couplingBranches.length/(pairs-1))
      });
    }
    j.model=m;
    j.sourceBindings={};
    j.options.dtMaxSec=20;
    const times=[0,.003,5,15];
    j.stages=[[3,1,0,5,2,1],[0,2,1,1,0,6],[0,0,0,0,0,0]].map((p,k)=>({
      id:String(k),label:'stage',durationSec:times[k+1]-times[k],
      fixedPowerW:Object.fromEntries(nodes.map((id,i)=>[id,p[i]]))
    }));
    const r=w.solveThermalJob(j);
    assert.deepEqual(r.errors,[]);
    let maxError=0;
    for(const [k,row] of references[index].entries()) for(const [i,expected] of row.entries())
      maxError=Math.max(maxError,Math.abs(r.dTPadSeriesK[nodes[i]][k]-expected));
    console.log(topology,'max |ΔT − TherMOS|',maxError);
    assert.ok(maxError<1e-9);
  });
}
