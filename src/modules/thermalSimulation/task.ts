import type { ThermalJob, CandidateThermalComparisonItem, ThermalSourceId } from '../../contracts/thermalContracts';
import { solveThermalJob } from './core/solver';
import {
  runCandidateThermalComparison,
  runMultiMosBatchSimulation,
  lookupAllowablePulseDuration,
  lookupAllowablePowerScale,
  type MultiMosBatchCandidate,
} from './core/advancedAnalysis';

import {fitBoard} from './core/boardIdentification';
export type ThermalTask =
  | { kind:'fit'; model: Parameters<typeof fitBoard>[0]; withMass:boolean }
  | { kind:'simulate'; job:ThermalJob }
  | { kind:'batch_simulate'; job:ThermalJob; candidates:MultiMosBatchCandidate[]; sweptSourceIds:ThermalSourceId[] }
  | { kind:'compare'; job:ThermalJob; items:CandidateThermalComparisonItem[] }
  | { kind:'power'|'duration'; job:ThermalJob; limit:number };

export function executeTask(task:ThermalTask) {
  switch(task.kind) {
    case 'fit': return {kind:task.kind,data:fitBoard(task.model,task.withMass)};
    case 'simulate': return {kind:task.kind, data:solveThermalJob(task.job)};
    case 'batch_simulate': return {kind:task.kind, data:runMultiMosBatchSimulation(task.job, task.candidates, task.sweptSourceIds)};
    case 'compare': return {kind:task.kind, data:runCandidateThermalComparison(task.job,task.items)};
    case 'power': return {kind:task.kind, data:lookupAllowablePowerScale(task.job,task.limit)};
    case 'duration': return {kind:task.kind, data:lookupAllowablePulseDuration(task.job,task.limit)};
  }
}
