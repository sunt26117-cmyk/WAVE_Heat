import type { ThermalJob, ThermalResult, ThermalSourceSummary } from '../../../contracts/thermalContracts';

/** Shared transient post-processor for both Step-Response and RC-Network solvers. */
export function buildTransientSummariesAndResult(params: {
  job: ThermalJob;
  modelKind: ThermalResult['modelKind'];
  topology: ThermalResult['topology'];
  sourceIds: ThermalResult['sourceIds'];
  padLabels: string[];
  hasJunction: boolean[];
  pkgNames: Array<string | undefined>;
  timeSec: Float64Array;
  tPadSeriesC: Record<string, Float64Array>;
  dTPadSeriesK: Record<string, Float64Array>;
  tJSeriesC: Record<string, Float64Array>;
  powerSeriesW: Record<string, Float64Array>;
  stageBoundariesSec: Array<{ timeSec: number; label: string }>;
  runaway: boolean;
  feedbackConverged: boolean;
  maxFeedbackIterUsed: number;
  warnings: string[];
  errors: string[];
}): ThermalResult {
  const { job, sourceIds, padLabels, hasJunction, pkgNames, timeSec, tPadSeriesC, dTPadSeriesK, tJSeriesC, powerSeriesW } = params;
  const n = sourceIds.length;
  const numPts = timeSec.length;
  const summaries: ThermalSourceSummary[] = [];
  let totalInputEnergyJ = 0;
  let hotspotSourceId = sourceIds[0] ?? null;
  let hotspotTempC = -Infinity;
  let hotspotMetric: 'junction' | 'pad' = 'pad';

  for (let i = 0; i < n; i++) {
    const id = sourceIds[i];
    const binding = job.sourceBindings[id];
    const padArr = tPadSeriesC[id];
    const dTArr = dTPadSeriesK[id];
    const pArr = powerSeriesW[id];
    const jArr = hasJunction[i] ? tJSeriesC[id] : null;
    const limitC = binding?.tempLimitC ?? null;

    let tPadPeak = padArr[0];
    let tPadPeakTime = timeSec[0];
    let dTPadPeak = dTArr[0];
    let tJPeak = jArr ? jArr[0] : null;
    let tJPeakTime = jArr ? timeSec[0] : null;
    let pPeak = pArr[0];
    let energyJ = 0;
    let overLimitSec = 0;

    for (let k = 0; k < numPts; k++) {
      if (padArr[k] > tPadPeak) {
        tPadPeak = padArr[k];
        tPadPeakTime = timeSec[k];
      }
      if (dTArr[k] > dTPadPeak) dTPadPeak = dTArr[k];
      if (jArr && tJPeak !== null && jArr[k] > tJPeak) {
        tJPeak = jArr[k];
        tJPeakTime = timeSec[k];
      }
      if (pArr[k] > pPeak) pPeak = pArr[k];
      if (k > 0) {
        const dt = timeSec[k] - timeSec[k - 1];
        // Piecewise constant over (t_{k-1}, t_k] uses powerSeriesW[k]
        energyJ += pArr[k] * dt;
        if (limitC !== null) {
          const tVal = jArr ? jArr[k] : padArr[k];
          if (tVal > limitC) overLimitSec += dt;
        }
      }
    }

    totalInputEnergyJ += energyJ;
    const peakMetricTemp = jArr && tJPeak !== null ? tJPeak : tPadPeak;
    if (peakMetricTemp > hotspotTempC) {
      hotspotTempC = peakMetricTemp;
      hotspotSourceId = id;
      hotspotMetric = jArr ? 'junction' : 'pad';
    }

    summaries.push({
      sourceId: id,
      padLabel: padLabels[i] || `PAD_${id}`,
      hasJunctionModel: hasJunction[i],
      packageModelName: pkgNames[i],
      powerSourceLabel:
        binding?.mode === 'temp_model' && binding.powerModel
          ? binding.powerModel.name
          : `分段固定功率`,
      tPadStartC: padArr[0],
      tPadEndC: padArr[numPts - 1],
      tPadPeakC: tPadPeak,
      tPadPeakTimeSec: tPadPeakTime,
      dTPadPeakK: dTPadPeak,
      tJStartC: jArr ? jArr[0] : null,
      tJEndC: jArr ? jArr[numPts - 1] : null,
      tJPeakC: tJPeak,
      tJPeakTimeSec: tJPeakTime,
      pStartW: pArr[0],
      pPeakW: pPeak,
      pEndW: pArr[numPts - 1],
      totalEnergyJ: energyJ,
      tempLimitC: limitC,
      minMarginC: limitC !== null ? limitC - peakMetricTemp : null,
      overLimitDurationSec: overLimitSec,
    });
  }

  return {
    jobId: job.jobId,
    valid: !params.runaway && params.errors.length === 0,
    mode: 'transient',
    modelKind: params.modelKind,
    topology: params.topology,
    tAmbC: job.options.tAmbC,
    sourceIds: [...sourceIds],
    timeSec,
    tPadSeriesC,
    dTPadSeriesK,
    tJSeriesC,
    powerSeriesW,
    stageBoundariesSec: params.stageBoundariesSec,
    summaries,
    totalInputEnergyJ,
    hotspotSourceId,
    hotspotTempC: Number.isFinite(hotspotTempC) ? hotspotTempC : job.options.tAmbC,
    hotspotMetric,
    thermalRunawayDetected: params.runaway,
    feedbackConverged: params.feedbackConverged,
    maxFeedbackIterUsed: params.maxFeedbackIterUsed,
    warnings: params.warnings,
    errors: params.errors,
  };
}
