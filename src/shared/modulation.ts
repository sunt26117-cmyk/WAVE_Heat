export function computeDutySample(
  angRad: number,
  mNorm: number,
  modulation: 'SVPWM' | 'DPWM1'
): { da: number; db: number; dc: number } {
  const vAmp = Math.min(1.0, Math.max(0.0, mNorm)) / Math.sqrt(3);
  const twoPi3 = (2 * Math.PI) / 3;
  const va = vAmp * Math.sin(angRad);
  const vb = vAmp * Math.sin(angRad - twoPi3);
  const vc = -(va + vb);

  let vCm = 0;
  if (modulation === 'DPWM1') {
    if (vAmp > 1e-6) {
      const aA = Math.abs(va);
      const aB = Math.abs(vb);
      const aC = Math.abs(vc);
      let vDom = va;
      if (aB >= aA && aB >= aC) vDom = vb;
      else if (aC >= aA && aC >= aB) vDom = vc;
      vCm = vDom >= 0 ? 0.5 - vDom : -0.5 - vDom;
    }
  } else {
    const vMax = Math.max(va, vb, vc);
    const vMin = Math.min(va, vb, vc);
    vCm = -0.5 * (vMax + vMin);
  }

  const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
  return {
    da: clamp01(0.5 + va + vCm),
    db: clamp01(0.5 + vb + vCm),
    dc: clamp01(0.5 + vc + vCm),
  };
}
export interface ModulationPoint { normalizedDepth:number; phaseOffsetDeg:number; mode:'SVPWM'|'DPWM1'; electricalHz?: number }
export function localDutyPct(point:ModulationPoint,currentAngleDeg:number) {
  return 100*computeDutySample((currentAngleDeg+point.phaseOffsetDeg)*Math.PI/180,point.normalizedDepth,point.mode).da;
}
