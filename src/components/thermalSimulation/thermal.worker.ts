import {executeTask, type ThermalTask} from '../../modules/thermalSimulation/task';

self.onmessage = ({data}: MessageEvent<ThermalTask>) => {
  try {
    self.postMessage(executeTask(data));
  } catch (error) {
    self.postMessage({error:String(error)});
  }
};
