/**
 * Waveform Viewer Pro - CSV Data Quality Inspection Module
 * Analyzes time column sampling characteristics, jitter, gaps, and data validity.
 */

import { SamplingMetadata, TimeQualityStatus } from '../types/models';

/**
 * Inspects a sequence of timestamps and evaluates sampling uniformity and jitter.
 *
 * @param timeArray Float64Array of timestamps (in seconds)
 * @param invalidCount Number of rows with unparsable or NaN values
 * @returns SamplingMetadata
 */
export function analyzeSamplingQuality(
  timeArray: Float64Array,
  invalidCount: number = 0,
  signalNanCount: number = 0
): SamplingMetadata {
  const N = timeArray.length;

  if (N < 2) {
    return {
      originalSampleCount: N,
      originalTimeStart: N > 0 ? timeArray[0] : 0,
      originalTimeEnd: N > 0 ? timeArray[N - 1] : 0,
      isUniformSampling: false,
      nominalDt: null,
      medianDt: null,
      meanDt: null,
      minDt: null,
      maxDt: null,
      jitterRms: null,
      jitterMax: null,
      droppedSamples: 0,
      invalidSamples: invalidCount,
      signalNanCount,
      duplicateTimeCount: 0,
      nonMonotonicCount: 0,
      sampleRate: null,
      qualityStatus: 'severe-jitter',
      gapCount: 0,
      gapIndices: [],
    };
  }

  const diffCount = N - 1;
  const EXACT_MEDIAN_LIMIT = 65536;
  const SAMPLE_TARGET = 16384;
  const MAX_STORED_GAP_INDICES = 4096;

  let minDt = Infinity;
  let maxDt = -Infinity;
  let sumDt = 0;
  let duplicateTimeCount = 0;
  let nonMonotonicCount = 0;
  let sampleBufLen = 0;

  // Use native Float64Array.sort() (C++ introsort, zero GC) instead of boxed number[].sort()
  const sampleStride = diffCount > EXACT_MEDIAN_LIMIT ? Math.max(1, Math.floor(diffCount / SAMPLE_TARGET)) : 1;
  const sampleCap = sampleStride === 1 ? diffCount : Math.ceil(diffCount / sampleStride) + 1;
  const sampleBuf = new Float64Array(sampleCap);

  for (let i = 1; i < N; i++) {
    const dt = timeArray[i] - timeArray[i - 1];
    if (dt === 0) {
      duplicateTimeCount++;
    } else if (dt < 0 || !isFinite(dt)) {
      nonMonotonicCount++;
    } else if (sampleStride === 1 || (i - 1) % sampleStride === 0) {
      if (sampleBufLen < sampleCap) {
        sampleBuf[sampleBufLen++] = dt;
      }
    }
    if (dt < minDt) minDt = dt;
    if (dt > maxDt) maxDt = dt;
    sumDt += dt;
  }

  const meanDt = sumDt / diffCount;

  // Compute robust median(dt) across positive intervals using native typed-array sort
  let medianDt = 0;
  if (sampleBufLen > 0) {
    const view = sampleBuf.subarray(0, sampleBufLen);
    view.sort();
    const mid = sampleBufLen >> 1;
    medianDt =
      sampleBufLen % 2 === 0 ? (view[mid - 1] + view[mid]) * 0.5 : view[mid];
  }

  // Avoid division by zero
  const safeMedian = medianDt > 0 ? medianDt : (meanDt > 0 ? meanDt : 1e-6);

  // Calculate Jitter and Detect Gaps in a streaming pass (zero full dtArray allocation)
  let sumSqJitter = 0;
  let maxJitter = 0;
  let droppedSamples = 0;
  let gapCount = 0;
  const gapThreshold = safeMedian * 2.5; // Gap identified when dt > 2.5 * medianDt
  const gapIndices: number[] = [];

  for (let i = 1; i < N; i++) {
    const dt = timeArray[i] - timeArray[i - 1];
    const diff = Math.abs(dt - safeMedian);
    sumSqJitter += diff * diff;
    if (diff > maxJitter) {
      maxJitter = diff;
    }

    if (dt > gapThreshold) {
      gapCount++;
      if (gapIndices.length < MAX_STORED_GAP_INDICES) {
        gapIndices.push(i); // Index in timeArray where gap occurs
      }
      // Estimate dropped points in the gap interval
      const estimatedLost = Math.max(0, Math.round(dt / safeMedian) - 1);
      droppedSamples += estimatedLost;
    }
  }

  const rmsJitter = Math.sqrt(sumSqJitter / diffCount);
  const jitterRmsPercent = (rmsJitter / safeMedian) * 100;
  const jitterMaxPercent = (maxJitter / safeMedian) * 100;

  // Classify Quality
  let qualityStatus: TimeQualityStatus = 'uniform';
  let isUniform = true;

  if (gapCount > 0 || jitterMaxPercent >= 25 || invalidCount > 0 || nonMonotonicCount > 0) {
    qualityStatus = 'severe-jitter';
    isUniform = false;
  } else if (jitterMaxPercent >= 1.0 || duplicateTimeCount > 0) {
    qualityStatus = 'non-uniform';
    isUniform = false;
  } else {
    qualityStatus = 'uniform';
    isUniform = true;
  }

  const sampleRate = safeMedian > 0 ? 1 / safeMedian : null;

  return {
    originalSampleCount: N,
    originalTimeStart: timeArray[0],
    originalTimeEnd: timeArray[N - 1],
    isUniformSampling: isUniform,
    nominalDt: safeMedian,
    medianDt: safeMedian,
    meanDt,
    minDt,
    maxDt,
    jitterRms: jitterRmsPercent,
    jitterMax: jitterMaxPercent,
    droppedSamples,
    invalidSamples: invalidCount,
    signalNanCount,
    duplicateTimeCount,
    nonMonotonicCount,
    sampleRate,
    qualityStatus,
    gapCount,
    gapIndices,
  };
}

/**
 * Parses time units to multiplier for converting to seconds.
 */
export function getTimeUnitMultiplier(unit: string): number {
  const clean = unit.trim().toLowerCase();
  switch (clean) {
    case 'ps':
    case 'picosecond':
    case 'picoseconds':
      return 1e-12;
    case 'ns':
      return 1e-9;
    case 'us':
    case 'µs':
    case 'microsecond':
    case 'microseconds':
      return 1e-6;
    case 'ms':
    case 'millisecond':
    case 'milliseconds':
      return 1e-3;
    case 's':
    case 'sec':
    case 'second':
    case 'seconds':
    default:
      return 1.0;
  }
}
