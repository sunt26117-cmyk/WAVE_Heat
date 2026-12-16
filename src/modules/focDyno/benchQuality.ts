/**
 * FOC DynoLab V3 - Operating Point Quality & Credibility Assessment
 *
 * Separates calibration validity from single-point solve diagnostics.
 * Single-factor bus-current perturbation (±deltaA) reflects local sensitivity
 * and must not be interpreted as a statistical confidence interval.
 */

import type { CalibrationReport } from './dynoCalibrator';
import type { MotorParams, SinglePointResult } from './motorPhysics';
import { reversePoint, usable } from './benchSolve';

export type QualityLabel = '仅诊断' | '需要复核' | '可对照台架';

export interface OperatingPointQuality {
  notes: string[];
  range: number[] | null;
  residual: number | null;
  holdout: number | null;
  blocked: boolean;
  label: QualityLabel;
}

export function quality(
  r: SinglePointResult,
  p: MotorParams,
  report: CalibrationReport | null,
  stale: boolean,
  mapTorque: number | null,
  deltaA: number
): OperatingPointQuality {
  const notes: string[] = [];
  if (stale) notes.push('标定输入已变化，请重新标定');
  if (!report) notes.push('无实测标定');
  else if (report.status !== 'ok') notes.push(report.status === 'failed' ? '标定失败' : '标定有警告');

  if (!usable(r)) notes.push('无解、零漂、多个候选或电压超限');
  if (r.alerts.lowSpeed) notes.push('低速，检查零漂和电阻误差');
  if (r.alerts.lowFreqThermal) notes.push('低电频，请另查相电流及持续时间');

  const cv = report?.validationMetrics;
  const holdout =
    cv &&
    cv.validHoldoutCount === cv.holdoutCount &&
    cv.holdoutCount >= 2 &&
    Number.isFinite(cv.valMapeTorquePct)
      ? cv.valMapeTorquePct
      : null;
  if (holdout === null) notes.push('缺少完整留出验证');

  const matched =
    !!report &&
    !stale &&
    report.status !== 'failed' &&
    mapTorque !== null &&
    Number.isFinite(mapTorque);
  if (!matched) notes.push('没有适用的台架参考');

  const residual = matched && usable(r) ? r.tEstNm - mapTorque! : null;

  let range: number[] | null = null;
  if (usable(r) && Number.isFinite(deltaA) && deltaA > 0) {
    const points = [-deltaA, 0, deltaA].map((d) => {
      const probe = reversePoint(r.vMeasV, r.iBusA + d, r.nRpm, p);
      if (r.iqBranchConfirmed && Number.isFinite(r.iqA) && r.iqA !== 0 && !probe.iqBranchConfirmed) {
        const sign = Math.sign(r.iqA);
        const sameSign = probe.iqCandidatesA.filter((c) => Math.sign(c) === sign);
        if (sameSign.length === 1) {
          return reversePoint(r.vMeasV, r.iBusA + d, r.nRpm, p, sameSign[0]);
        }
      }
      return probe;
    });
    if (points.every((x) => usable(x) && x.mode === r.mode)) {
      const t = points.map((x) => x.tEstNm);
      range = [Math.min(...t), Math.max(...t)];
    } else {
      notes.push('电流扰动跨越分支或边界');
    }
  } else {
    notes.push('未评估电流扰动');
  }

  const blocked = stale || report?.status === 'failed' || !usable(r);
  return {
    notes,
    range,
    residual,
    holdout,
    blocked,
    label: blocked ? '仅诊断' : notes.length ? '需要复核' : '可对照台架',
  };
}
