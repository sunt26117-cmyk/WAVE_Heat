/**
 * Dense Gaussian elimination with partial pivoting for small/medium coupled RC systems (N <= 120).
 * Solves A * x = b in-place on cloned copies; throws on singular matrix.
 */
export function solveDenseLinearSystem(AIn: Float64Array, bIn: Float64Array, n: number): Float64Array {
  const A = new Float64Array(AIn);
  const b = new Float64Array(bIn);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(A[col * n + col]);
    for (let row = col + 1; row < n; row++) {
      const v = Math.abs(A[row * n + col]);
      if (v > maxVal) {
        maxVal = v;
        pivotRow = row;
      }
    }
    if (!Number.isFinite(maxVal) || maxVal < 1e-18) {
      throw new Error('热导矩阵奇异或不可逆（可能存在孤立节点或缺少到环境的散热路径）。');
    }
    if (pivotRow !== col) {
      for (let j = col; j < n; j++) {
        const tmp = A[col * n + j];
        A[col * n + j] = A[pivotRow * n + j];
        A[pivotRow * n + j] = tmp;
      }
      const tmpB = b[col];
      b[col] = b[pivotRow];
      b[pivotRow] = tmpB;
    }

    const pivot = A[col * n + col];
    for (let row = col + 1; row < n; row++) {
      const factor = A[row * n + col] / pivot;
      if (factor === 0) continue;
      for (let j = col + 1; j < n; j++) {
        A[row * n + j] -= factor * A[col * n + j];
      }
      b[row] -= factor * b[col];
    }
  }

  const x = new Float64Array(n);
  for (let row = n - 1; row >= 0; row--) {
    let sum = b[row];
    for (let j = row + 1; j < n; j++) {
      sum -= A[row * n + j] * x[j];
    }
    x[row] = sum / A[row * n + row];
  }
  return x;
}
