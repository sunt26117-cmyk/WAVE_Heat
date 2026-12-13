import {forwardVerifyPoint,type MotorParams} from '../modules/focDyno/motorPhysics';
import {evaluateDevice} from '../modules/mosSelector/wccaEngine';
import type {SelectedInverter} from './deviceExchange';

// Direct loss replaces scalar etaInv. Winding and cable losses remain in the motor model.
export function mapPoint(sel:SelectedInverter,params:MotorParams,volts:number,rpm:number,iqPeak:number,tj:number) {
  if (![volts,rpm,iqPeak,tj].every(Number.isFinite)||volts<=0||!rpm||!iqPeak||sel.cfg.fswKhz<=0)
    throw Error('需要非零转速、电流及有效电压、开关频率。');
  const cfg=sel.cfg;
  const fixed=(value:number)=>({...cfg.vbus,typ:value,min:value,max:value,autoFromTol:false,tolPct:0});
  let bus=volts;
  for(let iter=0;iter<16;iter++){
    const result=evaluateDevice(sel.device,{...cfg,topology:'THREE_PHASE_SVPWM',singleSwitchLoadType:'INDUCTIVE',
      tj:fixed(tj),vbus:fixed(bus),iload:fixed(Math.abs(iqPeak)/Math.SQRT2)});
    const ch=result.typ;
    if(!ch || result.error || !Number.isFinite(ch.pPwmTotal)||ch.pwmTimingStatus==='FAIL'||ch.gd.vgsTooLow ||
       bus>sel.device.meta.vds_max_V*cfg.vdsDeratingFactor)
      throw Error(result.error||'驱动、耐压降额或脉宽不满足要求。');
    const patch={rdsOnMOhm:ch.rdsOhm*1000/cfg.parallelCount,vSdV:ch.vsdTj,tDeadNs:ch.tdeadUsedNs,fSwKhz:cfg.fswKhz};
    const lossW=6*cfg.parallelCount*ch.pPwmTotal;
    const r=forwardVerifyPoint(iqPeak,rpm,volts,{...params,...patch},lossW);
    if(!Number.isFinite(r.vBusCapV)||r.vBusCapV<=0)throw Error('母线电压不可用。');
    if(Math.abs(bus-r.vBusCapV)<1e-5) {
      if(r.mNormCmd>1 || !Number.isFinite(r.etaEst) || r.etaEst>1) throw Error('超过调制或能量边界。');
      const dc=r.pElecW+lossW;
      const etaInv=r.pElecW>0?r.pElecW/dc:dc<0?dc/r.pElecW:0;
      return {lossW,patch:{...patch,etaInv},r,missing:ch.missingAppliedParams};
    }
    bus=r.vBusCapV;
  }
  throw Error('母线压降迭代未收敛。');
}
