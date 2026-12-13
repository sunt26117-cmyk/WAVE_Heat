import {useCallback,useEffect,useRef,useState} from 'react';
import type {executeTask, ThermalTask} from '../../modules/thermalSimulation/task';
import ThermalWorker from './thermal.worker?worker&inline';

type Reply = ReturnType<typeof executeTask>;
type Active = {worker: Worker; resolve: (reply: Reply | null)=>void};

// A new job supersedes its predecessor. A terminated worker cannot publish
// stale results even when a response is already queued on the main thread.
export function useThermalTask(onError:(message:string)=>void) {
  const current=useRef<Active|null>(null);
  const [busy,setBusy]=useState(false);
  const cancel=useCallback(()=>{
    current.current?.worker.terminate();
    current.current?.resolve(null);
    current.current=null;
    setBusy(false);
  },[]);
  useEffect(()=>cancel,[cancel]);
  function run(task:ThermalTask) {
    cancel();
    return new Promise<Reply|null>(resolve=>{
      try {
        const worker=new ThermalWorker();
        current.current={worker,resolve};
        setBusy(true);
        worker.onmessage=({data}:MessageEvent<Reply|{error:string}>)=>{
          if(current.current?.worker!==worker) return;
          if('error' in data) onError(data.error);
          else resolve(data);
          cancel();
        };
        worker.onerror=e=>{
          if(current.current?.worker!==worker) return;
          onError(e.message||'无法运行本地热仿真线程');
          cancel();
        };
        worker.postMessage(task);
      } catch(e) {
        onError(String(e));
        cancel();
        resolve(null);
      }
    });
  }
  return {run,cancel,busy};
}
