export interface HalfBridgeTimingResult {
  periodNs: number;
  dutyCmd: number;

  requestedDeadNs: number;
  maxDeadNs: number;
  effectiveDeadNs: number;

  hsCmdNs: number;
  lsCmdNs: number;

  hsOnNs: number;
  lsOnNs: number;
  totalDeadNs: number;

  hsDuty: number;
  lsDuty: number;
  deadDuty: number;

  hsHasPwmEdges: boolean;
  lsHasPwmEdges: boolean;

  deadClamped: boolean;
  hsSwallowed: boolean;
  lsSwallowed: boolean;
  bothSwallowed: boolean;

  isStaticEndpoint: boolean;
}

export const HALF_BRIDGE_EPS_NS = 1e-6;

export function resolveHalfBridgeTiming(
  periodNs: number,
  dutyCmd: number,
  requestedDeadNs: number,
): HalfBridgeTimingResult {
  if (
    !Number.isFinite(periodNs) ||
    !Number.isFinite(dutyCmd) ||
    !Number.isFinite(requestedDeadNs) ||
    periodNs <= 0 ||
    dutyCmd < 0 ||
    dutyCmd > 1 ||
    requestedDeadNs < 0
  ) {
    throw new RangeError('半桥PWM时序参数无效');
  }

  const eps = HALF_BRIDGE_EPS_NS;
  const isStaticEndpoint = dutyCmd === 0 || dutyCmd === 1;

  const hsCmdNs = periodNs * dutyCmd;
  const lsCmdNs = periodNs - hsCmdNs;

  const maxDeadNs = Math.max(0, Math.min(hsCmdNs, lsCmdNs));
  const effectiveDeadNs = isStaticEndpoint ? 0 : Math.min(requestedDeadNs, maxDeadNs);
  const deadClamped = !isStaticEndpoint && requestedDeadNs > maxDeadNs + eps;

  const clean = (value: number): number => (value <= eps ? 0 : value);

  const hsOnNs = isStaticEndpoint ? hsCmdNs : clean(hsCmdNs - effectiveDeadNs);
  const lsOnNs = isStaticEndpoint ? lsCmdNs : clean(lsCmdNs - effectiveDeadNs);
  const totalDeadNs = Math.max(0, periodNs - hsOnNs - lsOnNs);

  const hsDuty = hsOnNs / periodNs;
  const lsDuty = lsOnNs / periodNs;
  const deadDuty = totalDeadNs / periodNs;

  const hsHasPwmEdges = !isStaticEndpoint && hsOnNs > eps;
  const lsHasPwmEdges = !isStaticEndpoint && lsOnNs > eps;

  const hsSwallowed = !isStaticEndpoint && hsOnNs <= eps;
  const lsSwallowed = !isStaticEndpoint && lsOnNs <= eps;
  const bothSwallowed = hsSwallowed && lsSwallowed;

  return {
    periodNs,
    dutyCmd,

    requestedDeadNs,
    maxDeadNs,
    effectiveDeadNs,

    hsCmdNs,
    lsCmdNs,

    hsOnNs,
    lsOnNs,
    totalDeadNs,

    hsDuty,
    lsDuty,
    deadDuty,

    hsHasPwmEdges,
    lsHasPwmEdges,

    deadClamped,
    hsSwallowed,
    lsSwallowed,
    bothSwallowed,

    isStaticEndpoint,
  };
}

export function describeHalfBridgeTiming(timing: HalfBridgeTimingResult): string {
  if (timing.isStaticEndpoint) {
    return '';
  }

  const messages: string[] = [];

  if (timing.deadClamped) {
    messages.push(
      `设置死区 ${(timing.requestedDeadNs / 1000).toFixed(3)}µs，超过当前最大允许死区 ${(timing.maxDeadNs / 1000).toFixed(3)}µs，已自动限幅`,
    );
  }

  if (timing.bothSwallowed) {
    messages.push('高低边PWM脉冲均被吞没，双管关闭');
  } else if (timing.hsSwallowed) {
    messages.push('高边PWM脉冲被吞没，低边保持PWM开关');
  } else if (timing.lsSwallowed) {
    messages.push('低边PWM脉冲被吞没，高边保持PWM开关');
  }

  if (messages.length > 0) {
    messages.push(
      `高边有效占空比 ${(timing.hsDuty * 100).toFixed(2)}%，低边有效占空比 ${(timing.lsDuty * 100).toFixed(2)}%，双管关闭占比 ${(timing.deadDuty * 100).toFixed(2)}%`,
    );
  }

  return messages.join('；');
}
