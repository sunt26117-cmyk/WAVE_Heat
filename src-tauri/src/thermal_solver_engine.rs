use crate::ipc_codec::{
    decode_ipc_frame, encode_ipc_frame, f32_slice_to_le_bytes, read_f32_vec, read_f64_vec,
};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

const MAX_CAUER_STACK: usize = 16;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CauerStageSpec {
    pub r: f64,
    pub c: f64,
}

/// Zero-allocation stack-resident Thomas tridiagonal solver for Backward-Euler Cauer ladder step.
#[inline]
fn single_cauer_backward_euler(
    cauer: &[CauerStageSpec],
    t_in: &[f64],
    t_out: &mut [f64],
    dt: f64,
    p_w: f64,
    t_amb_c: f64,
) {
    let m = cauer.len();
    if m == 0 {
        return;
    }
    debug_assert!(m <= MAX_CAUER_STACK);

    let mut a_sub = [0.0_f64; MAX_CAUER_STACK];
    let mut b_diag = [0.0_f64; MAX_CAUER_STACK];
    let mut c_sup = [0.0_f64; MAX_CAUER_STACK];
    let mut rhs = [0.0_f64; MAX_CAUER_STACK];
    let mut c_prime = [0.0_f64; MAX_CAUER_STACK];
    let mut d_prime = [0.0_f64; MAX_CAUER_STACK];

    for k in 0..m {
        let ck_over_dt = cauer[k].c / dt;
        let g_left = if k > 0 { 1.0 / cauer[k - 1].r } else { 0.0 };
        let g_right = 1.0 / cauer[k].r;
        a_sub[k] = if k > 0 { -g_left } else { 0.0 };
        b_diag[k] = ck_over_dt + g_left + g_right;
        c_sup[k] = if k + 1 < m { -g_right } else { 0.0 };
        rhs[k] = ck_over_dt * t_in[k];
    }
    rhs[0] += p_w;
    rhs[m - 1] += t_amb_c / cauer[m - 1].r;

    c_prime[0] = if m > 1 { c_sup[0] / b_diag[0] } else { 0.0 };
    d_prime[0] = rhs[0] / b_diag[0];
    for k in 1..m {
        let denom = b_diag[k] - a_sub[k] * c_prime[k - 1];
        c_prime[k] = if k + 1 < m { c_sup[k] / denom } else { 0.0 };
        d_prime[k] = (rhs[k] - a_sub[k] * d_prime[k - 1]) / denom;
    }
    t_out[m - 1] = d_prime[m - 1];
    for k in (0..m.saturating_sub(1)).rev() {
        t_out[k] = d_prime[k] - c_prime[k] * t_out[k + 1];
    }
}

struct AdaptiveStepDiag {
    substeps_used: u32,
    min_step_sec: f64,
    peak_step_error_c: f64,
    hit_step_cap: bool,
}

/// Exact O(N) adaptive step-doubling Backward-Euler Cauer ODE integrator matching `thermalEngine.ts`.
fn advance_cauer_adaptive(
    cauer: &[CauerStageSpec],
    node_t: &mut [f64],
    dt_total: f64,
    p_w: f64,
    t_amb_c: f64,
    min_tau: f64,
    max_tau: f64,
) -> AdaptiveStepDiag {
    let m = cauer.len();
    if m == 0 || dt_total <= 0.0 {
        return AdaptiveStepDiag {
            substeps_used: 0,
            min_step_sec: dt_total,
            peak_step_error_c: 0.0,
            hit_step_cap: false,
        };
    }

    const MAX_SUBSTEPS: u32 = 32768;
    let h_init_max = (0.05 * min_tau).max(1e-12);
    let h_slow_max = (0.02 * max_tau).max(h_init_max);
    let mut h = dt_total.min(h_init_max);
    let mut elapsed = 0.0_f64;
    let mut substeps_used = 0u32;
    let mut min_step_sec = h;
    let mut peak_step_error_c = 0.0_f64;
    let mut hit_step_cap = false;

    let mut t1 = [0.0_f64; MAX_CAUER_STACK];
    let mut t_mid = [0.0_f64; MAX_CAUER_STACK];
    let mut t2 = [0.0_f64; MAX_CAUER_STACK];

    let eps_end = 1e-15 * dt_total.max(1.0);
    while elapsed < dt_total - eps_end {
        if substeps_used >= MAX_SUBSTEPS {
            hit_step_cap = true;
            break;
        }
        let rem = dt_total - elapsed;
        let h_max_now = if elapsed < 8.0 * min_tau {
            h_init_max
        } else {
            h_slow_max
        };
        let h_try = rem.min(h).min(h_max_now);

        single_cauer_backward_euler(cauer, node_t, &mut t1[..m], h_try, p_w, t_amb_c);
        single_cauer_backward_euler(cauer, node_t, &mut t_mid[..m], 0.5 * h_try, p_w, t_amb_c);
        single_cauer_backward_euler(cauer, &t_mid[..m], &mut t2[..m], 0.5 * h_try, p_w, t_amb_c);

        let mut max_err = 0.0_f64;
        let mut worst_ratio = 0.0_f64;
        for k in 0..m {
            let err_k = (t2[k] - t1[k]).abs();
            let tol_k = 0.001 + 1e-4 * (t2[k] - t_amb_c).abs().max(1.0);
            if err_k > max_err {
                max_err = err_k;
            }
            let ratio = err_k / tol_k;
            if ratio > worst_ratio {
                worst_ratio = ratio;
            }
        }

        if worst_ratio <= 1.0 || h_try <= (dt_total * 1e-11).max(1e-15) {
            node_t[..m].copy_from_slice(&t2[..m]);
            elapsed += h_try;
            substeps_used += 1;
            if h_try < min_step_sec {
                min_step_sec = h_try;
            }
            if max_err > peak_step_error_c {
                peak_step_error_c = max_err;
            }
            if worst_ratio < 0.15 {
                h = (h_try * 1.8).min(h_max_now);
            } else if worst_ratio < 0.5 {
                h = (h_try * 1.25).min(h_max_now);
            } else {
                h = h_try.min(h_max_now);
            }
        } else {
            h = (0.5 * h_try).max(1e-15);
            substeps_used += 1;
        }
    }

    AdaptiveStepDiag {
        substeps_used,
        min_step_sec,
        peak_step_error_c,
        hit_step_cap,
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CauerZohRequest {
    sample_count: usize,
    cauer: Vec<CauerStageSpec>,
    t_amb_c: f64,
    initial_tj_c: Option<f64>,
    initial_node_t: Option<Vec<f64>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CauerZohResponse {
    sample_count: usize,
    max_substeps: u32,
    min_actual_step_sec: f64,
    peak_temp_error_c: f64,
    solver_status: String,
    final_node_t: Vec<f64>,
}

/// Native Rust Cauer ZOH transient solver (`WAVEIPC1` binary in/out).
pub fn solve_cauer_zoh_ipc(frame: &[u8]) -> Result<Vec<u8>, String> {
    let (req, payload): (CauerZohRequest, &[u8]) = decode_ipc_frame(frame)?;
    let mut cursor = 0usize;
    let time = read_f64_vec(payload, &mut cursor, req.sample_count)?;
    let power = read_f32_vec(payload, &mut cursor, req.sample_count)?;

    let n = time.len();
    let m = req.cauer.len();
    if m > MAX_CAUER_STACK {
        return Err(format!("Cauer 阶数 {} 超过原生栈上限 {}", m, MAX_CAUER_STACK));
    }

    let mut tj = vec![req.t_amb_c as f32; n];
    if n == 0 || m == 0 {
        let resp = CauerZohResponse {
            sample_count: n,
            max_substeps: 0,
            min_actual_step_sec: 0.0,
            peak_temp_error_c: 0.0,
            solver_status: "CONVERGED".to_string(),
            final_node_t: vec![req.t_amb_c; m],
        };
        let tj_bytes = f32_slice_to_le_bytes(&tj);
        return encode_ipc_frame(&resp, &[&tj_bytes]);
    }

    let mut min_tau = f64::INFINITY;
    let mut max_tau = 0.0_f64;
    for st in &req.cauer {
        let tau_k = st.r * st.c;
        if tau_k.is_finite() && tau_k > 1e-12 {
            if tau_k < min_tau {
                min_tau = tau_k;
            }
            if tau_k > max_tau {
                max_tau = tau_k;
            }
        }
    }
    if !min_tau.is_finite() {
        min_tau = 1e-4;
    }
    if !(max_tau > 0.0) {
        max_tau = min_tau;
    }

    let mut node_t = vec![req.t_amb_c; m];
    if let Some(ref init_nodes) = req.initial_node_t {
        if init_nodes.len() == m {
            node_t.copy_from_slice(init_nodes);
        }
    } else if let Some(init_tj) = req.initial_tj_c {
        if (init_tj - req.t_amb_c).abs() > 1e-6 {
            let r_total: f64 = req.cauer.iter().map(|s| s.r.max(1e-9)).sum();
            let mut r_rem = r_total;
            for s in 0..m {
                let frac = if r_total > 1e-12 { r_rem / r_total } else { 0.0 };
                node_t[s] = req.t_amb_c + (init_tj - req.t_amb_c) * frac;
                r_rem -= req.cauer[s].r.max(1e-9);
            }
        }
    }

    tj[0] = node_t[0] as f32;
    let mut max_substeps = 1u32;
    let mut min_actual_step_sec = f64::INFINITY;
    let mut peak_temp_error_c = 0.0_f64;
    let mut hit_step_cap = false;

    for i in 1..n {
        let dt = (time[i] - time[i - 1]).max(0.0);
        if dt <= 0.0 {
            tj[i] = node_t[0] as f32;
            continue;
        }
        let p = (power[i - 1] as f64).max(0.0);
        let diag = advance_cauer_adaptive(
            &req.cauer,
            &mut node_t,
            dt,
            p,
            req.t_amb_c,
            min_tau,
            max_tau,
        );
        if diag.substeps_used > max_substeps {
            max_substeps = diag.substeps_used;
        }
        if diag.min_step_sec < min_actual_step_sec {
            min_actual_step_sec = diag.min_step_sec;
        }
        if diag.peak_step_error_c > peak_temp_error_c {
            peak_temp_error_c = diag.peak_step_error_c;
        }
        if diag.hit_step_cap {
            hit_step_cap = true;
        }
        tj[i] = node_t[0] as f32;
    }

    let resp = CauerZohResponse {
        sample_count: n,
        max_substeps,
        min_actual_step_sec: if min_actual_step_sec.is_finite() {
            min_actual_step_sec
        } else {
            0.0
        },
        peak_temp_error_c,
        solver_status: if hit_step_cap {
            "STEP_CAP_REACHED".to_string()
        } else {
            "CONVERGED".to_string()
        },
        final_node_t: node_t,
    };
    let tj_bytes = f32_slice_to_le_bytes(&tj);
    encode_ipc_frame(&resp, &[&tj_bytes])
}

/// Active-Set Lawson-Hanson NNLS solver for M x K systems in f64.
pub fn solve_nnls(a_rows: &[Vec<f64>], b: &[f64], max_iter: usize) -> Vec<f64> {
    let m = b.len();
    let k = if a_rows.is_empty() { 0 } else { a_rows[0].len() };
    let mut x = vec![0.0_f64; k];
    if m == 0 || k == 0 {
        return x;
    }

    let mut g_mat = vec![0.0_f64; k * k];
    let mut g_vec = vec![0.0_f64; k];
    for j in 0..k {
        let mut gb = 0.0_f64;
        for i in 0..m {
            gb += a_rows[i][j] * b[i];
        }
        g_vec[j] = gb;
        for l in j..k {
            let mut sum = 0.0_f64;
            for i in 0..m {
                sum += a_rows[i][j] * a_rows[i][l];
            }
            g_mat[j * k + l] = sum;
            g_mat[l * k + j] = sum;
        }
    }

    let mut passive = vec![false; k];
    let solve_subset = |active: &[usize]| -> Vec<f64> {
        let p = active.len();
        let mut mat = vec![0.0_f64; p * p];
        let mut rhs = vec![0.0_f64; p];
        for r in 0..p {
            let jr = active[r];
            rhs[r] = g_vec[jr];
            for c in 0..p {
                mat[r * p + c] = g_mat[jr * k + active[c]];
            }
            mat[r * p + r] += 1e-14;
        }
        for col in 0..p {
            let mut piv = col;
            let mut max_abs = mat[col * p + col].abs();
            for row in (col + 1)..p {
                let av = mat[row * p + col].abs();
                if av > max_abs {
                    max_abs = av;
                    piv = row;
                }
            }
            if piv != col {
                for c in col..p {
                    mat.swap(col * p + c, piv * p + c);
                }
                rhs.swap(col, piv);
            }
            let diag = mat[col * p + col];
            if diag.abs() < 1e-18 {
                continue;
            }
            for row in (col + 1)..p {
                let factor = mat[row * p + col] / diag;
                rhs[row] -= factor * rhs[col];
                for c in col..p {
                    mat[row * p + c] -= factor * mat[col * p + c];
                }
            }
        }
        let mut sol = vec![0.0_f64; p];
        for row in (0..p).rev() {
            let mut s = rhs[row];
            for c in (row + 1)..p {
                s -= mat[row * p + c] * sol[c];
            }
            let diag = mat[row * p + row];
            sol[row] = if diag.abs() > 1e-18 { s / diag } else { 0.0 };
        }
        sol
    };

    for _outer in 0..max_iter {
        let mut max_w = f64::NEG_INFINITY;
        let mut best_idx: Option<usize> = None;
        for j in 0..k {
            let mut gx = 0.0_f64;
            for l in 0..k {
                gx += g_mat[j * k + l] * x[l];
            }
            let wj = g_vec[j] - gx;
            if !passive[j] && wj > max_w {
                max_w = wj;
                best_idx = Some(j);
            }
        }
        match best_idx {
            Some(bi) if max_w > 1e-11 => passive[bi] = true,
            _ => break,
        }

        for _inner in 0..max_iter {
            let p_idx: Vec<usize> = (0..k).filter(|&j| passive[j]).collect();
            if p_idx.is_empty() {
                break;
            }
            let s_sub = solve_subset(&p_idx);
            let mut s = vec![0.0_f64; k];
            let mut all_pos = true;
            for (r, &idx) in p_idx.iter().enumerate() {
                s[idx] = s_sub[r];
                if s_sub[r] <= 0.0 {
                    all_pos = false;
                }
            }
            if all_pos {
                x.copy_from_slice(&s);
                break;
            }
            let mut alpha = f64::INFINITY;
            for &idx in &p_idx {
                if s[idx] <= 0.0 {
                    let denom = x[idx] - s[idx];
                    let step = if denom > 1e-18 { x[idx] / denom } else { 0.0 };
                    if step < alpha {
                        alpha = step;
                    }
                }
            }
            if !alpha.is_finite() {
                alpha = 0.0;
            }
            for &idx in &p_idx {
                x[idx] += alpha * (s[idx] - x[idx]);
                if x[idx].abs() <= 1e-12 {
                    x[idx] = 0.0;
                    passive[idx] = false;
                }
            }
        }
    }
    x
}

/// Column-normalized Non-Negative Coordinate Descent LASSO solver.
fn solve_nonneg_lasso_cd(
    a_norm_cols: &[Vec<f64>],
    col_norms: &[f64],
    z: &[f64],
    lambda: f64,
    max_iter: usize,
) -> Vec<f64> {
    let p = a_norm_cols.len();
    let m = z.len();
    let mut w = vec![0.0_f64; p];
    let mut r = z.to_vec();

    for _iter in 0..max_iter {
        let mut max_change = 0.0_f64;
        for j in 0..p {
            let col = &a_norm_cols[j];
            let old_w = w[j];
            let mut rho = old_w;
            for i in 0..m {
                rho += col[i] * r[i];
            }
            let next_w = if rho > lambda { rho - lambda } else { 0.0 };
            let dw = next_w - old_w;
            if dw != 0.0 {
                w[j] = next_w;
                for i in 0..m {
                    r[i] -= dw * col[i];
                }
                let adw = dw.abs();
                if adw > max_change {
                    max_change = adw;
                }
            }
        }
        if max_change < 1e-9 {
            break;
        }
    }

    let mut weights = vec![0.0_f64; p];
    for j in 0..p {
        weights[j] = if col_norms[j] > 1e-15 {
            w[j] / col_norms[j]
        } else {
            0.0
        };
    }
    weights
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ThermalDeconvLassoRequest {
    fit_len: usize,
    tau_min_sec: f64,
    tau_max_sec: f64,
    order_hint: usize,
    lambda_override: Option<f64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ThermalDeconvPoleOut {
    r: f64,
    c: f64,
    tau: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ThermalSpectrumBinOut {
    tau: f64,
    r: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ThermalDeconvLassoResponse {
    tau_max_used: f64,
    selected_lambda: f64,
    sparse_spectrum: Vec<ThermalSpectrumBinOut>,
    merged_poles: Vec<ThermalDeconvPoleOut>,
}

/// Parallel multi-core 20-lambda LASSO + Lawson-Hanson NNLS dictionary solver for Tab 1 Thermal Deconvolution.
pub fn solve_thermal_deconv_lasso_ipc(frame: &[u8]) -> Result<Vec<u8>, String> {
    let (req, payload): (ThermalDeconvLassoRequest, &[u8]) = decode_ipc_frame(frame)?;
    let mut cursor = 0usize;
    let fit_dt = read_f64_vec(payload, &mut cursor, req.fit_len)?;
    let fit_zth = read_f64_vec(payload, &mut cursor, req.fit_len)?;
    let m = fit_dt.len();
    if m < 4 {
        return Err("热阻反演拟合点数不足 4 点。".to_string());
    }

    let tau_min = req.tau_min_sec.max(1e-6);
    let effective_tau_max = req.tau_max_sec.max(tau_min * 3.5);
    let decades = (effective_tau_max / tau_min).log10().max(0.8);
    let p = ((decades * 18.0).round() as usize).clamp(24, 120);

    let mut tau_grid = vec![0.0_f64; p];
    let mut a_norm_cols: Vec<Vec<f64>> = Vec::with_capacity(p);
    let mut col_norms = vec![0.0_f64; p];

    for j in 0..p {
        let tau = tau_min * (effective_tau_max / tau_min).powf(j as f64 / (p - 1).max(1) as f64);
        tau_grid[j] = tau;
        let mut col = vec![0.0_f64; m];
        let mut sq = 0.0_f64;
        for i in 0..m {
            let val = 1.0 - (-fit_dt[i] / tau).exp();
            col[i] = val;
            sq += val * val;
        }
        let norm = sq.sqrt();
        col_norms[j] = norm;
        if norm > 1e-15 {
            for v in &mut col {
                *v /= norm;
            }
        }
        a_norm_cols.push(col);
    }

    let mut lambda_max = 0.0_f64;
    for col in &a_norm_cols {
        let mut dot = 0.0_f64;
        for i in 0..m {
            dot += col[i] * fit_zth[i];
        }
        if dot > lambda_max {
            lambda_max = dot;
        }
    }
    lambda_max = lambda_max.max(1e-9);

    let extract_merged_taus = |weights: &[f64]| -> Vec<f64> {
        let total_w: f64 = weights.iter().sum();
        let floor_w = (total_w * 1e-3).max(1e-9);
        let mut taus = Vec::new();
        let mut w_sum = 0.0_f64;
        let mut log_sum = 0.0_f64;
        let mut active = false;
        for j in 0..p {
            if weights[j] > floor_w {
                w_sum += weights[j];
                log_sum += weights[j] * tau_grid[j].ln();
                active = true;
            } else if active {
                if w_sum > 0.0 {
                    taus.push((log_sum / w_sum).exp());
                }
                w_sum = 0.0;
                log_sum = 0.0;
                active = false;
            }
        }
        if active && w_sum > 0.0 {
            taus.push((log_sum / w_sum).exp());
        }
        taus
    };

    let (selected_lambda, lasso_weights) = if let Some(lam) = req.lambda_override.filter(|&v| v >= 0.0) {
        (lam, solve_nonneg_lasso_cd(&a_norm_cols, &col_norms, &fit_zth, lam, 2500))
    } else {
        const NUM_LAMBDAS: usize = 20;
        let lambdas: Vec<f64> = (0..NUM_LAMBDAS)
            .map(|li| {
                let exp = -0.5 - (li as f64 / (NUM_LAMBDAS - 1) as f64) * 5.0;
                lambda_max * 10.0_f64.powf(exp)
            })
            .collect();

        // Evaluate all 20 L-curve lambdas in parallel across CPU cores!
        let candidates: Vec<(f64, f64, usize, Vec<f64>)> = lambdas
            .par_iter()
            .map(|&lam| {
                let weights = solve_nonneg_lasso_cd(&a_norm_cols, &col_norms, &fit_zth, lam, 2500);
                let taus = extract_merged_taus(&weights);
                if taus.is_empty() {
                    return (lam, f64::INFINITY, 0usize, weights);
                }
                if taus.len() > 24 {
                    let mut sse = 0.0_f64;
                    for i in 0..m {
                        let mut pred = 0.0_f64;
                        for j in 0..p {
                            if weights[j] > 0.0 {
                                pred += weights[j] * (1.0 - (-fit_dt[i] / tau_grid[j]).exp());
                            }
                        }
                        let d = fit_zth[i] - pred;
                        sse += d * d;
                    }
                    return (lam, (sse / m as f64).sqrt(), taus.len(), weights);
                }
                let a_cand: Vec<Vec<f64>> = (0..m)
                    .map(|i| taus.iter().map(|&tau| 1.0 - (-fit_dt[i] / tau).exp()).collect())
                    .collect();
                let r_deb = solve_nnls(&a_cand, &fit_zth, 500);
                let active_k = r_deb.iter().filter(|&&v| v > 1e-8).count();
                let mut sse = 0.0_f64;
                for i in 0..m {
                    let mut pred = 0.0_f64;
                    for (k, &rv) in r_deb.iter().enumerate() {
                        pred += rv * a_cand[i][k];
                    }
                    let d = fit_zth[i] - pred;
                    sse += d * d;
                }
                (lam, (sse / m as f64).sqrt(), active_k, weights)
            })
            .collect();

        let z_min = fit_zth.iter().copied().fold(f64::INFINITY, f64::min);
        let z_max = fit_zth.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        let z_span = (z_max - z_min).max(1e-9);
        let order_hint = req.order_hint.max(1);
        let has_enough = candidates
            .iter()
            .any(|c| c.2 >= order_hint && c.1.is_finite());

        let mut best_score = f64::INFINITY;
        let mut best_idx = 0usize;
        for (li, c) in candidates.iter().enumerate() {
            if c.2 == 0 || !c.1.is_finite() {
                continue;
            }
            if has_enough && c.2 < order_hint {
                continue;
            }
            let rel_err = (c.1 / z_span).max(5e-4);
            let score = if has_enough {
                (rel_err * rel_err).ln() + 0.08 * (c.2 as f64 - order_hint as f64)
            } else {
                (rel_err * rel_err).ln() + 0.32 * (c.2 as f64)
            };
            if score < best_score {
                best_score = score;
                best_idx = li;
            }
        }
        (candidates[best_idx].0, candidates[best_idx].3.clone())
    };

    let total_l1: f64 = lasso_weights.iter().sum();
    let r_floor = (total_l1 * 1e-3).max(1e-9);
    let mut sparse_spectrum = Vec::new();
    let mut merged_taus = extract_merged_taus(&lasso_weights);
    for j in 0..p {
        if lasso_weights[j] > r_floor {
            sparse_spectrum.push(ThermalSpectrumBinOut {
                tau: tau_grid[j],
                r: lasso_weights[j],
            });
        }
    }
    if merged_taus.is_empty() {
        merged_taus.push((tau_min * effective_tau_max).sqrt());
    }

    let a_star: Vec<Vec<f64>> = (0..m)
        .map(|i| {
            merged_taus
                .iter()
                .map(|&tau| 1.0 - (-fit_dt[i] / tau).exp())
                .collect()
        })
        .collect();
    let r_deb = solve_nnls(&a_star, &fit_zth, 500);
    let mut merged_poles: Vec<ThermalDeconvPoleOut> = Vec::new();
    for (k, &r_val) in r_deb.iter().enumerate() {
        if r_val > 1e-8 {
            let tau = merged_taus[k];
            merged_poles.push(ThermalDeconvPoleOut {
                r: r_val,
                c: tau / r_val,
                tau,
            });
        }
    }
    merged_poles.sort_by(|a, b| a.tau.total_cmp(&b.tau));

    let resp = ThermalDeconvLassoResponse {
        tau_max_used: effective_tau_max,
        selected_lambda,
        sparse_spectrum,
        merged_poles,
    };
    encode_ipc_frame(&resp, &[])
}

/// Parallel multi-core 360-degree FOC 6-MOS Star-Coupled Locked-Rotor Stall Sweep.
/// Evaluates all rotor electrical angles simultaneously across CPU cores via `rayon`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FocStallSweepRequest {
    angles_deg: Vec<f64>,
    i_peak_a: f64,
    tj_limit_c: f64,
    t_amb_c: f64,
    horizon_sec: f64,
    v_bus_v: f64,
    fsw_hz: f64,
    t_dead_ns: f64,
    mod_depth_m: f64,
    pf_angle_deg: f64,
    modulation: String,
    rds_on_25_mohm: f64,
    temp_coeff_alpha_per_c: f64,
    vsd_v: f64,
    eon_plus_eoff_uj: f64,
    v_ref_v: f64,
    i_ref_a: f64,
    qrr_nc: f64,
    qrr_iref_a: f64,
    jc_stages: Vec<CauerStageSpec>,
    board_stages: Vec<CauerStageSpec>,
    initial_board_t: Vec<f64>,
    initial_jc_t: Vec<Vec<f64>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct FocStallAngleOut {
    angle_deg: f64,
    hottest_switch_idx: usize,
    tj_max_horizon_c: f64,
    t_board_horizon_c: f64,
    t_safe_sec: Option<f64>,
    i2t_limit_a2s: Option<f64>,
    p_inv_final_w: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct FocStallSweepResponse {
    points: Vec<FocStallAngleOut>,
}

fn phase_duty_at_angle(theta_rad: f64, m: f64, modulation: &str) -> [f64; 3] {
    let mut u = [
        m * theta_rad.cos(),
        m * (theta_rad - 2.0 * std::f64::consts::FRAC_PI_3).cos(),
        m * (theta_rad + 2.0 * std::f64::consts::FRAC_PI_3).cos(),
    ];
    let u_max = u[0].max(u[1]).max(u[2]);
    let u_min = u[0].min(u[1]).min(u[2]);
    let v0 = if modulation == "DPWM1" {
        if u_max.abs() >= u_min.abs() {
            1.0 - u_max
        } else {
            -1.0 - u_min
        }
    } else if modulation == "SPWM" {
        0.0
    } else {
        // SVPWM zero-sequence injection
        -0.5 * (u_max + u_min)
    };
    for v in &mut u {
        *v = (0.5 + 0.5 * (*v + v0)).clamp(0.0, 1.0);
    }
    u
}

fn compute_phase_pair_losses(
    i_phase: f64,
    duty_hi: f64,
    tj_hi: f64,
    tj_lo: f64,
    req: &FocStallSweepRequest,
) -> (f64, f64) {
    let r25 = req.rds_on_25_mohm * 1e-3;
    let r_hi = r25 * (1.0 + req.temp_coeff_alpha_per_c * (tj_hi - 25.0)).max(0.2);
    let r_lo = r25 * (1.0 + req.temp_coeff_alpha_per_c * (tj_lo - 25.0)).max(0.2);
    let i_abs = i_phase.abs();
    let i_sq = i_phase * i_phase;
    let d_hi = duty_hi.clamp(0.0, 1.0);
    let d_lo = 1.0 - d_hi;
    let t_dead_s = req.t_dead_ns * 1e-9;
    let dead_duty = (2.0 * t_dead_s * req.fsw_hz).clamp(0.0, 0.25);

    let p_cond_hi = i_sq * r_hi * (d_hi - 0.5 * dead_duty).max(0.0);
    let p_cond_lo = i_sq * r_lo * (d_lo - 0.5 * dead_duty).max(0.0);

    let p_dead_tot = req.vsd_v * i_abs * dead_duty;
    let (p_dead_hi, p_dead_lo) = if i_phase >= 0.0 {
        (0.0, p_dead_tot)
    } else {
        (p_dead_tot, 0.0)
    };

    let e_sw_j = (req.eon_plus_eoff_uj * 1e-6)
        * (req.v_bus_v / req.v_ref_v.max(1e-6))
        * (i_abs / req.i_ref_a.max(1e-6));
    let p_sw = e_sw_j * req.fsw_hz;
    let qrr_c = (req.qrr_nc * 1e-9) * (i_abs / req.qrr_iref_a.max(1e-6)).sqrt();
    let p_qrr = qrr_c * req.v_bus_v * req.fsw_hz;

    if i_phase >= 0.0 {
        (p_cond_hi + p_sw + p_qrr + p_dead_hi, p_cond_lo + p_dead_lo)
    } else {
        (p_cond_hi + p_dead_hi, p_cond_lo + p_sw + p_qrr + p_dead_lo)
    }
}

pub fn run_foc_stall_sweep_ipc(frame: &[u8]) -> Result<Vec<u8>, String> {
    let (req, _payload): (FocStallSweepRequest, &[u8]) = decode_ipc_frame(frame)?;
    let n_jc = req.jc_stages.len();
    let n_bd = req.board_stages.len();
    if n_jc == 0 || n_bd == 0 || n_jc > MAX_CAUER_STACK || n_bd > MAX_CAUER_STACK {
        return Err("FOC 堵转热网络阶数无效。".to_string());
    }

    let min_tau_jc = req
        .jc_stages
        .iter()
        .map(|s| s.r * s.c)
        .fold(f64::INFINITY, f64::min)
        .max(1e-5);
    let max_tau_jc = req
        .jc_stages
        .iter()
        .map(|s| s.r * s.c)
        .fold(min_tau_jc, f64::max);
    let min_tau_bd = req
        .board_stages
        .iter()
        .map(|s| s.r * s.c)
        .fold(f64::INFINITY, f64::min)
        .max(1e-4);
    let max_tau_bd = req
        .board_stages
        .iter()
        .map(|s| s.r * s.c)
        .fold(min_tau_bd, f64::max);

    // Build log-spaced time grid up to horizon_sec for fast, accurate thermal crossing detection
    let mut time_grid = Vec::with_capacity(140);
    let mut t_cur = 0.0_f64;
    let mut dt = 0.002_f64;
    while t_cur < req.horizon_sec {
        let next_t = (t_cur + dt).min(req.horizon_sec);
        time_grid.push(next_t - t_cur);
        t_cur = next_t;
        dt = (dt * 1.12).min(2.0);
    }

    // Parallel evaluation across ALL rotor electrical angles via Rayon!
    let points: Vec<FocStallAngleOut> = req
        .angles_deg
        .par_iter()
        .map(|&angle_deg| {
            let theta_i = angle_deg.to_radians();
            let theta_v = (angle_deg + req.pf_angle_deg).to_radians();
            let i_abc = [
                req.i_peak_a * theta_i.cos(),
                req.i_peak_a * (theta_i - 2.0 * std::f64::consts::FRAC_PI_3).cos(),
                req.i_peak_a * (theta_i + 2.0 * std::f64::consts::FRAC_PI_3).cos(),
            ];
            let duties = phase_duty_at_angle(theta_v, req.mod_depth_m, &req.modulation);

            let mut board_t = if req.initial_board_t.len() == n_bd {
                req.initial_board_t.clone()
            } else {
                vec![req.t_amb_c; n_bd]
            };
            let mut jc_t: Vec<Vec<f64>> = (0..6)
                .map(|sw| {
                    if req.initial_jc_t.len() == 6 && req.initial_jc_t[sw].len() == n_jc {
                        req.initial_jc_t[sw].clone()
                    } else {
                        vec![board_t[0]; n_jc]
                    }
                })
                .collect();

            let mut elapsed = 0.0_f64;
            let mut prev_max_tj = jc_t.iter().map(|v| v[0]).fold(f64::NEG_INFINITY, f64::max);
            let mut t_safe_sec: Option<f64> = if prev_max_tj >= req.tj_limit_c {
                Some(0.0)
            } else {
                None
            };
            let mut p_inv_final = 0.0_f64;

            for &step_dt in &time_grid {
                let mut p_sw = [0.0_f64; 6];
                for ph in 0..3 {
                    let (p_hi, p_lo) = compute_phase_pair_losses(
                        i_abc[ph],
                        duties[ph],
                        jc_t[ph * 2][0],
                        jc_t[ph * 2 + 1][0],
                        &req,
                    );
                    p_sw[ph * 2] = p_hi;
                    p_sw[ph * 2 + 1] = p_lo;
                }
                let p_tot: f64 = p_sw.iter().sum();
                p_inv_final = p_tot;

                // Advance shared board Cauer chain
                let _ = advance_cauer_adaptive(
                    &req.board_stages,
                    &mut board_t,
                    step_dt,
                    p_tot,
                    req.t_amb_c,
                    min_tau_bd,
                    max_tau_bd,
                );
                let t_board_now = board_t[0];

                // Advance all 6 per-MOS J-C chains anchored to shared board node
                let mut max_tj_now = f64::NEG_INFINITY;
                for sw in 0..6 {
                    let _ = advance_cauer_adaptive(
                        &req.jc_stages,
                        &mut jc_t[sw],
                        step_dt,
                        p_sw[sw],
                        t_board_now,
                        min_tau_jc,
                        max_tau_jc,
                    );
                    if jc_t[sw][0] > max_tj_now {
                        max_tj_now = jc_t[sw][0];
                    }
                }

                if t_safe_sec.is_none() && max_tj_now >= req.tj_limit_c {
                    let denom = (max_tj_now - prev_max_tj).max(1e-9);
                    let frac = ((req.tj_limit_c - prev_max_tj) / denom).clamp(0.0, 1.0);
                    t_safe_sec = Some(elapsed + frac * step_dt);
                }
                prev_max_tj = max_tj_now;
                elapsed += step_dt;
            }

            let mut hottest_idx = 0usize;
            let mut tj_max_h = f64::NEG_INFINITY;
            for sw in 0..6 {
                if jc_t[sw][0] > tj_max_h {
                    tj_max_h = jc_t[sw][0];
                    hottest_idx = sw;
                }
            }
            let i2t_limit_a2s = t_safe_sec.map(|ts| req.i_peak_a * req.i_peak_a * ts);

            FocStallAngleOut {
                angle_deg,
                hottest_switch_idx: hottest_idx,
                tj_max_horizon_c: tj_max_h,
                t_board_horizon_c: board_t[0],
                t_safe_sec,
                i2t_limit_a2s,
                p_inv_final_w: p_inv_final,
            }
        })
        .collect();

    encode_ipc_frame(&FocStallSweepResponse { points }, &[])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cauer_adaptive_solver_converges_to_exact_steady_state() {
        // 1-stage RC: R = 2 C/W, C = 0.05 J/C => tau = 0.1s; 10W step => steady Tj = 25 + 20 = 45 C
        let stages = vec![CauerStageSpec { r: 2.0, c: 0.05 }];
        let mut node_t = vec![25.0];
        let diag = advance_cauer_adaptive(&stages, &mut node_t, 2.0, 10.0, 25.0, 0.1, 0.1);
        assert!(!diag.hit_step_cap);
        assert!((node_t[0] - 45.0).abs() < 1e-3);
    }

    #[test]
    fn thermal_deconv_lasso_recovers_two_rc_poles() {
        // Synthetic 2-stage Foster Zth(t) = 0.5*(1-exp(-t/0.01)) + 1.5*(1-exp(-t/0.5))
        let m = 80;
        let fit_dt: Vec<f64> = (0..m)
            .map(|i| 1e-4 * (5.0_f64 / 1e-4).powf(i as f64 / (m - 1) as f64))
            .collect();
        let fit_zth: Vec<f64> = fit_dt
            .iter()
            .map(|&t| 0.5 * (1.0 - (-t / 0.01).exp()) + 1.5 * (1.0 - (-t / 0.5).exp()))
            .collect();
        let req = ThermalDeconvLassoRequest {
            fit_len: m,
            tau_min_sec: 1e-4,
            tau_max_sec: 10.0,
            order_hint: 2,
            lambda_override: None,
        };
        let dt_b = crate::ipc_codec::f64_slice_to_le_bytes(&fit_dt);
        let z_b = crate::ipc_codec::f64_slice_to_le_bytes(&fit_zth);
        let frame = encode_ipc_frame(&req, &[&dt_b, &z_b]).unwrap();
        let resp_bytes = solve_thermal_deconv_lasso_ipc(&frame).unwrap();
        let (resp, _): (serde_json::Value, &[u8]) = decode_ipc_frame(&resp_bytes).unwrap();
        let poles = resp["mergedPoles"].as_array().unwrap();
        assert!(!poles.is_empty());
        let r_sum: f64 = poles.iter().map(|p| p["r"].as_f64().unwrap()).sum();
        assert!((r_sum - 2.0).abs() < 0.05, "expected total Rth ~2.0, got {}", r_sum);
    }
}
