/**
 * TypeScript adaptation of TherMOS sfNet._simModal (MIT, Pascal Schirmer).
 * https://github.com/pascme05/TherMOS/blob/bdd84f6a8229d0006858486e4f5ff6de2efc8ba9/src/py/model/SF/sfNet.py#L166-L191
 * See TherMOS-LICENSE.txt. The original uses numpy.linalg.eigh. For small
 * symmetric PCB networks we use cyclic Jacobi rotations and a residual check.
 * Input/output are rises over ambient. WAVE's injection indices represent E.
 */
export function thermalModes(G: Float64Array, C: Float64Array, inject: Int32Array) {
  const n = C.length;
  if (!n || n > 120 || C.some(c => !(c > 0) || !Number.isFinite(c))) return null;
  const S = C.map(Math.sqrt);
  const A = G.map((g,k) => g / S[Math.floor(k/n)] / S[k%n]);
  const V = new Float64Array(n*n);
  for (let i=0;i<n;i++) V[i*n+i]=1;

  // Diagonally scaled stopping criterion preserves slow thermal modes.
  let converged=false;
  for (let sweep=0;sweep<64;sweep++) {
    let rotations=0;
    for (let p=0;p<n-1;p++) for (let q=p+1;q<n;q++) {
      const a=A[p*n+p], b=A[q*n+q], x=A[p*n+q];
      if (!(a>0 && b>0)) return null;
      if (Math.abs(x)<=2e-15*Math.sqrt(a)*Math.sqrt(b)) continue;
      const tau=(b-a)/(2*x);
      const t=(tau>=0?1:-1)/(Math.abs(tau)+Math.hypot(1,tau));
      const c=1/Math.hypot(1,t), s=c*t;
      A[p*n+p]=a-t*x;
      A[q*n+q]=b+t*x;
      A[p*n+q]=A[q*n+p]=0;
      for(let k=0;k<n;k++) {
        if(k!==p && k!==q) {
          const u=A[k*n+p], v=A[k*n+q];
          A[k*n+p]=A[p*n+k]=c*u-s*v;
          A[k*n+q]=A[q*n+k]=s*u+c*v;
        }
        const vp=V[k*n+p], vq=V[k*n+q];
        V[k*n+p]=c*vp-s*vq;
        V[k*n+q]=s*vp+c*vq;
      }
      rotations++;
    }
    if (!rotations) { converged=true; break; }
  }
  const lambda=C.map((_,i)=>A[i*n+i]);
  if (!converged || lambda.some(x=>!Number.isFinite(x)||x<=0)) return null;

  // Exact zero-order hold for each piecewise-constant input. No hidden
  // mutable state: every feedback trial starts from the same committed rise.
  return (theta: Float64Array, watts: Float64Array, dt: number) => {
    const next=new Float64Array(n);
    for(let k=0;k<n;k++) {
      let z=0, b=0;
      for(let j=0;j<n;j++) z+=V[j*n+k]*S[j]*theta[j];
      for(let j=0;j<inject.length;j++) b+=V[inject[j]*n+k]*watts[j]/S[inject[j]];
      const x=-lambda[k]*dt;
      z=Math.exp(x)*z-Math.expm1(x)*b/lambda[k];
      for(let j=0;j<n;j++) next[j]+=V[j*n+k]*z;
    }
    for(let j=0;j<n;j++) next[j]/=S[j];
    return next;
  };
}
