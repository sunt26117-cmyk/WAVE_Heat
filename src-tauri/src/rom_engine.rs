use crate::dpt_loss_engine::sample_linear_f32;
use crate::ipc_codec::{
    decode_ipc_frame, encode_ipc_frame, f64_slice_to_le_bytes, read_f32_vec, read_f64_vec,
};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

/// Exact trapezoidal integral of piecewise-linear `(t, p)` series.
#[inline]
pub fn compute_trapezoidal_energy_f64(t: &[f64], p: &[f64]) -> f64 {
    let n = t.len().min(p.len());
    let mut energy = 0.0_f64;
    for i in 1..n {
        let dt = t[i] - t[i - 1];
        if !(dt > 0.0) {
            continue;
        }
        let p0 = p[i - 1];
        let p1 = p[i];
        if p0.is_finite() && p1.is_finite() {
            energy += 0.5 * (p0 + p1) * dt;
        }
    }
    energy
}

/// Iterative stack-based Ramer-Douglas-Peucker index selector (zero recursion stack overflow).
fn rdp_select_indices(t: &[f64], p: &[f64], eps: f64, t_span: f64, p_span: f64) -> Vec<usize> {
    let n = t.len();
    if n <= 2 {
        return (0..n).collect();
    }
    let mut keep = vec![false; n];
    keep[0] = true;
    keep[n - 1] = true;

    let inv_t = if t_span > 1e-18 { 1.0 / t_span } else { 1.0 };
    let inv_p = if p_span > 1e-15 { 1.0 / p_span } else { 1.0 };

    let mut stack: Vec<(usize, usize)> = Vec::with_capacity(128);
    stack.push((0, n - 1));

    while let Some((i0, i1)) = stack.pop() {
        if i1 <= i0 + 1 {
            continue;
        }
        let x0 = t[i0] * inv_t;
        let y0 = p[i0] * inv_p;
        let dx = t[i1] * inv_t - x0;
        let dy = p[i1] * inv_p - y0;
        let seg_len = dx.hypot(dy);

        let mut max_dist = -1.0_f64;
        let mut best_idx = i0;
        for i in (i0 + 1)..i1 {
            let xi = t[i] * inv_t;
            let yi = p[i] * inv_p;
            let dist = if seg_len > 1e-15 {
                ((dy * (xi - x0) - dx * (yi - y0)).abs()) / seg_len
            } else {
                (xi - x0).hypot(yi - y0)
            };
            if dist > max_dist {
                max_dist = dist;
                best_idx = i;
            }
        }
        if max_dist > eps && best_idx > i0 && best_idx < i1 {
            keep[best_idx] = true;
            stack.push((i0, best_idx));
            stack.push((best_idx, i1));
        }
    }

    let mut out = Vec::new();
    for i in 0..n {
        if keep[i] {
            out.push(i);
        }
    }
    out
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompressedPwlResult {
    pub out_len: usize,
    pub original_point_count: usize,
    pub energy_orig_j: f64,
    pub energy_pwl_j: f64,
    pub energy_error_pct: f64,
    pub mean_power_w: f64,
    pub peak_power_w: f64,
}

/// Energy-conserving Ramer-Douglas-Peucker compression matching `tempPowerRomEngine.ts`:
/// Stage 1: 24-iter binary search RDP targeting ~85% of vertex budget.
/// Stage 2: Area-error-guided vertex insertion until |E_pwl / E_orig - 1| <= energy_tol_pct.
pub fn compress_envelope_energy_conserving(
    t: &[f64],
    p: &[f64],
    max_points: usize,
    energy_tol_pct: f64,
) -> (Vec<f64>, Vec<f64>, CompressedPwlResult) {
    let n = t.len().min(p.len());
    if n == 0 {
        return (
            vec![0.0, 1e-3],
            vec![0.0, 0.0],
            CompressedPwlResult {
                out_len: 2,
                original_point_count: 0,
                energy_orig_j: 0.0,
                energy_pwl_j: 0.0,
                energy_error_pct: 0.0,
                mean_power_w: 0.0,
                peak_power_w: 0.0,
            },
        );
    }

    let clamped_max = max_points.clamp(4, 1000);
    let energy_orig_j = compute_trapezoidal_energy_f64(t, p);
    let t_span = (t[n - 1] - t[0]).max(1e-15);
    let mut p_min = f64::INFINITY;
    let mut p_max = f64::NEG_INFINITY;
    for &pv in p.iter().take(n) {
        if pv < p_min {
            p_min = pv;
        }
        if pv > p_max {
            p_max = pv;
        }
    }
    let p_span = (p_max - p_min).max(1e-9);

    if n <= clamped_max {
        return (
            t[..n].to_vec(),
            p[..n].to_vec(),
            CompressedPwlResult {
                out_len: n,
                original_point_count: n,
                energy_orig_j,
                energy_pwl_j: energy_orig_j,
                energy_error_pct: 0.0,
                mean_power_w: energy_orig_j / t_span,
                peak_power_w: p_max,
            },
        );
    }

    // Prefix cumulative trapezoidal energy for O(1) span area queries
    let mut cum_e = vec![0.0_f64; n];
    for i in 1..n {
        let dt = t[i] - t[i - 1];
        cum_e[i] = cum_e[i - 1] + if dt > 0.0 { 0.5 * (p[i - 1] + p[i]) * dt } else { 0.0 };
    }

    // Stage 1: Binary search RDP tolerance targeting ~85% of vertex budget
    let rdp_budget = ((clamped_max as f64 * 0.85).floor() as usize).clamp(4, clamped_max);
    let mut lo_eps = 0.0_f64;
    let mut hi_eps = 1.0_f64;
    let mut indices = rdp_select_indices(t, p, 0.002, t_span, p_span);
    if indices.len() > rdp_budget {
        for _ in 0..24 {
            let mid = 0.5 * (lo_eps + hi_eps);
            let cand = rdp_select_indices(t, p, mid, t_span, p_span);
            if cand.len() > rdp_budget {
                lo_eps = mid;
            } else {
                hi_eps = mid;
                indices = cand;
            }
        }
        if indices.len() > rdp_budget {
            indices = rdp_select_indices(t, p, hi_eps, t_span, p_span);
        }
    }

    // Stage 2: Area-error-guided vertex insertion
    let eval_rel_err = |idx_list: &[usize]| -> (f64, f64) {
        let mut e_pwl = 0.0_f64;
        for k in 1..idx_list.len() {
            let a = idx_list[k - 1];
            let b = idx_list[k];
            e_pwl += 0.5 * (p[a] + p[b]) * (t[b] - t[a]);
        }
        let denom = energy_orig_j.abs();
        let rel_pct = if denom > 1e-15 {
            ((e_pwl - energy_orig_j).abs() / denom) * 100.0
        } else {
            0.0
        };
        (e_pwl, rel_pct)
    };

    let (mut e_pwl, mut rel_pct) = eval_rel_err(&indices);
    while rel_pct > energy_tol_pct && indices.len() < clamped_max {
        let mut worst_span_pos: Option<usize> = None;
        let mut worst_area_err = -1.0_f64;
        for k in 0..indices.len().saturating_sub(1) {
            let i_a = indices[k];
            let i_b = indices[k + 1];
            if i_b <= i_a + 1 {
                continue;
            }
            let e_span_orig = cum_e[i_b] - cum_e[i_a];
            let e_span_chord = 0.5 * (p[i_a] + p[i_b]) * (t[i_b] - t[i_a]);
            let err = (e_span_orig - e_span_chord).abs();
            if err > worst_area_err {
                worst_area_err = err;
                worst_span_pos = Some(k);
            }
        }
        let Some(pos) = worst_span_pos else { break };
        if worst_area_err <= 1e-18 {
            break;
        }
        let i_a = indices[pos];
        let i_b = indices[pos + 1];
        let t_a = t[i_a];
        let p_a = p[i_a];
        let dt_span = t[i_b] - t_a;
        let dp_span = p[i_b] - p_a;

        let mut best_interior: Option<usize> = None;
        let mut max_dev = -1.0_f64;
        for i in (i_a + 1)..i_b {
            let frac = if dt_span > 1e-18 {
                (t[i] - t_a) / dt_span
            } else {
                0.5
            };
            let p_chord = p_a + frac * dp_span;
            let dev = (p[i] - p_chord).abs();
            if dev > max_dev {
                max_dev = dev;
                best_interior = Some(i);
            }
        }
        let Some(ins) = best_interior else { break };
        indices.insert(pos + 1, ins);
        let (ne, nr) = eval_rel_err(&indices);
        e_pwl = ne;
        rel_pct = nr;
    }

    let out_t: Vec<f64> = indices.iter().map(|&i| t[i]).collect();
    let out_p: Vec<f64> = indices.iter().map(|&i| p[i]).collect();
    let peak = out_p.iter().copied().fold(f64::NEG_INFINITY, f64::max);

    let meta = CompressedPwlResult {
        out_len: out_t.len(),
        original_point_count: n,
        energy_orig_j,
        energy_pwl_j: e_pwl,
        energy_error_pct: rel_pct,
        mean_power_w: e_pwl / t_span,
        peak_power_w: if peak.is_finite() { peak } else { 0.0 },
    };
    (out_t, out_p, meta)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompressPwlRequest {
    sample_count: usize,
    max_points: usize,
    energy_tol_pct: f64,
}

/// Standalone Rust IPC command for energy-conserving RDP PWL compression (`WAVEIPC1`).
pub fn compress_pwl_rdp_ipc(frame: &[u8]) -> Result<Vec<u8>, String> {
    let (req, payload): (CompressPwlRequest, &[u8]) = decode_ipc_frame(frame)?;
    let mut cursor = 0usize;
    let t = read_f64_vec(payload, &mut cursor, req.sample_count)?;
    let p = read_f64_vec(payload, &mut cursor, req.sample_count)?;

    let (out_t, out_p, meta) =
        compress_envelope_energy_conserving(&t, &p, req.max_points, req.energy_tol_pct);
    let tb = f64_slice_to_le_bytes(&out_t);
    let pb = f64_slice_to_le_bytes(&out_p);
    encode_ipc_frame(&meta, &[&tb, &pb])
}

/// Parallel multi-step Temp-Power ROM step extractor + period-window averager + RDP compressor.
/// Processes ALL temperature step waveforms in parallel across CPU cores via `rayon`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RomStepSpec {
    tj_c: f64,
    is_port_vds_ids: bool,
    v_len: usize,
    i_len: usize,
    g_len: usize,
    v_scale: f64,
    i_scale: f64,
    g_scale: f64,
    v_ac_mean: f64,
    i_ac_mean: f64,
    g_ac_mean: f64,
    v_inv: bool,
    i_inv: bool,
    g_inv: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RomParallelExtractRequest {
    t_start: Option<f64>,
    t_end: Option<f64>,
    deskew_ns: f64,
    eoss_uj: f64,
    envelope_window_sec: Option<f64>,
    max_pwl_points: usize,
    energy_tol_pct: f64,
    steps: Vec<RomStepSpec>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RomStepExtractOut {
    tj_c: f64,
    duration_sec: f64,
    mean_power_tot_w: f64,
    mean_power_cond_w: f64,
    mean_power_sw_w: f64,
    mean_power_dt_w: f64,
    has_three_state: bool,
    pwl_len: usize,
    energy_orig_j: f64,
    energy_pwl_j: f64,
    energy_error_pct: f64,
    peak_power_w: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RomParallelExtractResponse {
    steps: Vec<RomStepExtractOut>,
}

struct OwnedStepData {
    spec: RomStepSpec,
    vt: Vec<f64>,
    vv: Vec<f32>,
    it: Vec<f64>,
    iv: Vec<f32>,
    gt: Vec<f64>,
    gv: Vec<f32>,
}

fn period_window_average(t: &[f64], p: &[f64], win_sec: f64) -> (Vec<f64>, Vec<f64>) {
    let n = t.len().min(p.len());
    if n < 4 || !(win_sec > 0.0) {
        return (t[..n].to_vec(), p[..n].to_vec());
    }
    let t0 = t[0];
    let t_end = t[n - 1];
    let span = t_end - t0;
    if span <= win_sec * 1.5 {
        return (t[..n].to_vec(), p[..n].to_vec());
    }

    let num_bins = ((span / win_sec).ceil() as usize).clamp(2, 50_000);
    let mut out_t = Vec::with_capacity(num_bins);
    let mut out_p = Vec::with_capacity(num_bins);

    let mut idx = 0usize;
    for b in 0..num_bins {
        let b_start = t0 + (b as f64) * win_sec;
        let b_end = (b_start + win_sec).min(t_end);
        if b_end <= b_start {
            break;
        }
        while idx + 1 < n && t[idx + 1] < b_start {
            idx += 1;
        }
        let mut e_bin = 0.0_f64;
        let mut j = idx;
        while j + 1 < n && t[j] < b_end {
            let seg_a = t[j].max(b_start);
            let seg_b = t[j + 1].min(b_end);
            if seg_b > seg_a {
                let dt_full = (t[j + 1] - t[j]).max(1e-18);
                let fa = (seg_a - t[j]) / dt_full;
                let fb = (seg_b - t[j]) / dt_full;
                let pa = p[j] + fa * (p[j + 1] - p[j]);
                let pb = p[j] + fb * (p[j + 1] - p[j]);
                e_bin += 0.5 * (pa + pb) * (seg_b - seg_a);
            }
            if t[j + 1] <= b_end {
                j += 1;
            } else {
                break;
            }
        }
        idx = j;
        out_t.push(0.5 * (b_start + b_end) - t0);
        out_p.push(e_bin / (b_end - b_start));
    }
    (out_t, out_p)
}

pub fn extract_rom_steps_parallel_ipc(frame: &[u8]) -> Result<Vec<u8>, String> {
    let (req, payload): (RomParallelExtractRequest, &[u8]) = decode_ipc_frame(frame)?;
    let mut cursor = 0usize;
    let mut owned_steps: Vec<OwnedStepData> = Vec::with_capacity(req.steps.len());
    for spec in req.steps {
        let vt = read_f64_vec(payload, &mut cursor, spec.v_len)?;
        let vv = read_f32_vec(payload, &mut cursor, spec.v_len)?;
        let (it, iv) = if spec.i_len > 0 {
            (
                read_f64_vec(payload, &mut cursor, spec.i_len)?,
                read_f32_vec(payload, &mut cursor, spec.i_len)?,
            )
        } else {
            (Vec::new(), Vec::new())
        };
        let (gt, gv) = if spec.g_len > 0 {
            (
                read_f64_vec(payload, &mut cursor, spec.g_len)?,
                read_f32_vec(payload, &mut cursor, spec.g_len)?,
            )
        } else {
            (Vec::new(), Vec::new())
        };
        owned_steps.push(OwnedStepData {
            spec,
            vt,
            vv,
            it,
            iv,
            gt,
            gv,
        });
    }

    let deskew_sec = req.deskew_ns * 1e-9;
    let eoss_j = req.eoss_uj.max(0.0) * 1e-6;
    let t_start_opt = req.t_start;
    let t_end_opt = req.t_end;
    let env_win_opt = req.envelope_window_sec;
    let max_pwl = req.max_pwl_points;
    let tol_pct = req.energy_tol_pct;

    // Parallel extraction + Deskew + Eoss + 3-state segmentation + RDP compression across CPU cores!
    let processed: Result<Vec<(RomStepExtractOut, Vec<f64>, Vec<f64>)>, String> = owned_steps
        .par_iter()
        .map(|st| {
            let s = &st.spec;
            let n_raw = st.vt.len();
            if n_raw < 4 {
                return Err(format!("温度点 {}°C 样本不足 4 点。", s.tj_c));
            }
            let mut i0 = 0usize;
            let mut i1 = n_raw - 1;
            if let Some(ts) = t_start_opt {
                while i0 < n_raw && st.vt[i0] < ts {
                    i0 += 1;
                }
            }
            if let Some(te) = t_end_opt {
                while i1 > i0 && st.vt[i1] > te {
                    i1 -= 1;
                }
            }
            if i1 < i0 + 3 {
                return Err(format!("温度点 {}°C 窗内样本不足 4 点。", s.tj_c));
            }
            let len = i1 - i0 + 1;
            let v_sign = if s.v_inv { -1.0 } else { 1.0 };
            let i_sign = if s.i_inv { -1.0 } else { 1.0 };
            let g_sign = if s.g_inv { -1.0 } else { 1.0 };

            let mut base_t = Vec::with_capacity(len);
            let mut p_tot = Vec::with_capacity(len);
            let mut vds_arr = Vec::with_capacity(if s.is_port_vds_ids { len } else { 0 });
            let mut ids_arr = Vec::with_capacity(if s.is_port_vds_ids { len } else { 0 });
            let mut vgs_arr = Vec::with_capacity(if !st.gt.is_empty() { len } else { 0 });

            for k in 0..len {
                let tk = st.vt[i0 + k];
                base_t.push(tk);
                let v_scaled = ((st.vv[i0 + k] as f64) - s.v_ac_mean) * v_sign * s.v_scale;
                if s.is_port_vds_ids {
                    let i_raw = sample_linear_f32(&st.it, &st.iv, tk - deskew_sec);
                    let i_scaled = (i_raw - s.i_ac_mean) * i_sign * s.i_scale;
                    let vf = if v_scaled.is_finite() { v_scaled } else { 0.0 };
                    let idf = if i_scaled.is_finite() { i_scaled } else { 0.0 };
                    vds_arr.push(vf);
                    ids_arr.push(idf);
                    p_tot.push(vf * idf);
                } else {
                    p_tot.push(if v_scaled.is_finite() { v_scaled } else { 0.0 });
                }
                if !st.gt.is_empty() {
                    let g_raw = sample_linear_f32(&st.gt, &st.gv, tk);
                    let g_scaled = (g_raw - s.g_ac_mean) * g_sign * s.g_scale;
                    vgs_arr.push(if g_scaled.is_finite() { g_scaled } else { 0.0 });
                }
            }

            // Half-bridge Eoss energy transfer in port_vds_ids mode
            if s.is_port_vds_ids && eoss_j > 0.0 {
                let v_min = vds_arr.iter().copied().fold(f64::INFINITY, f64::min);
                let v_max = vds_arr.iter().copied().fold(f64::NEG_INFINITY, f64::max);
                let v_span = v_max - v_min;
                if v_span > 1.0 {
                    let v_lo = v_min + 0.2 * v_span;
                    let v_hi = v_min + 0.8 * v_span;
                    let mut state: u8 = if vds_arr[0] <= v_lo { 0 } else { 2 }; // 0=low,1=rising,2=high,3=falling
                    let mut edge_start = 0usize;
                    let apply_delta = |p_buf: &mut [f64], s_idx: usize, e_idx: usize, delta_j: f64| {
                        if delta_j == 0.0 || e_idx < s_idx {
                            return;
                        }
                        let mut tw = 0.0_f64;
                        for j in s_idx..=e_idx {
                            let dp = if j > 0 { (base_t[j] - base_t[j - 1]).max(0.0) } else { 0.0 };
                            let dn = if j + 1 < len { (base_t[j + 1] - base_t[j]).max(0.0) } else { 0.0 };
                            tw += 0.5 * (dp + dn);
                        }
                        if tw > 1e-15 {
                            let p_adj = delta_j / tw;
                            for j in s_idx..=e_idx {
                                p_buf[j] += p_adj;
                            }
                        }
                    };
                    for k in 1..len {
                        let vk = vds_arr[k];
                        if state == 0 && vk > v_lo {
                            state = 1;
                            edge_start = k.saturating_sub(1);
                        } else if state == 1 && vk >= v_hi {
                            let edge_end = (k + 1).min(len - 1);
                            let e_port = compute_trapezoidal_energy_f64(
                                &base_t[edge_start..=edge_end],
                                &p_tot[edge_start..=edge_end],
                            );
                            let strip = eoss_j.min(e_port.max(0.0));
                            apply_delta(&mut p_tot, edge_start, edge_end, -strip);
                            state = 2;
                        } else if state == 2 && vk < v_hi {
                            state = 3;
                            edge_start = k.saturating_sub(1);
                        } else if state == 3 && vk <= v_lo {
                            let edge_end = (k + 1).min(len - 1);
                            let mut has_pos_i = false;
                            for j in edge_start..=edge_end {
                                if ids_arr[j] > 0.1 {
                                    has_pos_i = true;
                                    break;
                                }
                            }
                            if has_pos_i {
                                apply_delta(&mut p_tot, edge_start, edge_end, eoss_j);
                            }
                            state = 0;
                        }
                    }
                }
            }

            let duration = (base_t[len - 1] - base_t[0]).max(1e-15);
            let e_tot = compute_trapezoidal_energy_f64(&base_t, &p_tot);
            let mean_tot = e_tot / duration;

            // Optional 3-state rail split when Vgs is available
            let mut mean_cond = 0.0_f64;
            let mut mean_sw = 0.0_f64;
            let mut mean_dt = 0.0_f64;
            let mut has_three_state = false;
            if !vgs_arr.is_empty() {
                let g_min = vgs_arr.iter().copied().fold(f64::INFINITY, f64::min);
                let g_max = vgs_arr.iter().copied().fold(f64::NEG_INFINITY, f64::max);
                if g_max - g_min >= 1.5 {
                    has_three_state = true;
                    let g_lo = g_min + 0.15 * (g_max - g_min);
                    let g_hi = g_min + 0.85 * (g_max - g_min);
                    let mut e_c = 0.0_f64;
                    let mut e_s = 0.0_f64;
                    let mut e_d = 0.0_f64;
                    for k in 1..len {
                        let dt = (base_t[k] - base_t[k - 1]).max(0.0);
                        let p_avg = 0.5 * (p_tot[k - 1] + p_tot[k]);
                        let gm = 0.5 * (vgs_arr[k - 1] + vgs_arr[k]);
                        let e_seg = p_avg * dt;
                        if gm >= g_hi {
                            e_c += e_seg;
                        } else if gm <= g_lo {
                            e_d += e_seg;
                        } else {
                            e_s += e_seg;
                        }
                    }
                    mean_cond = e_c / duration;
                    mean_sw = e_s / duration;
                    mean_dt = e_d / duration;
                }
            }

            let t0 = base_t[0];
            let (env_t, env_p) = if let Some(w_sec) = env_win_opt {
                period_window_average(&base_t, &p_tot, w_sec)
            } else {
                (base_t.iter().map(|&x| x - t0).collect(), p_tot.clone())
            };
            let (pwl_t, pwl_p, comp) =
                compress_envelope_energy_conserving(&env_t, &env_p, max_pwl, tol_pct);

            let out = RomStepExtractOut {
                tj_c: s.tj_c,
                duration_sec: duration,
                mean_power_tot_w: mean_tot,
                mean_power_cond_w: mean_cond,
                mean_power_sw_w: mean_sw,
                mean_power_dt_w: mean_dt,
                has_three_state,
                pwl_len: comp.out_len,
                energy_orig_j: comp.energy_orig_j,
                energy_pwl_j: comp.energy_pwl_j,
                energy_error_pct: comp.energy_error_pct,
                peak_power_w: comp.peak_power_w,
            };
            Ok((out, pwl_t, pwl_p))
        })
        .collect();

    let processed = processed?;
    let mut step_outs = Vec::with_capacity(processed.len());
    let mut bin_sections: Vec<Vec<u8>> = Vec::with_capacity(processed.len() * 2);
    for (meta, pwl_t, pwl_p) in processed {
        step_outs.push(meta);
        bin_sections.push(f64_slice_to_le_bytes(&pwl_t));
        bin_sections.push(f64_slice_to_le_bytes(&pwl_p));
    }
    let section_refs: Vec<&[u8]> = bin_sections.iter().map(|v| v.as_slice()).collect();
    encode_ipc_frame(&RomParallelExtractResponse { steps: step_outs }, &section_refs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rdp_compression_preserves_trapezoidal_energy_within_tolerance() {
        let n = 5000;
        let t: Vec<f64> = (0..n).map(|i| i as f64 * 1e-6).collect();
        let p: Vec<f64> = (0..n)
            .map(|i| {
                let x = i as f64 / n as f64;
                10.0 + 40.0 * (x * std::f64::consts::PI * 6.0).sin().powi(2)
            })
            .collect();
        let (out_t, out_p, meta) = compress_envelope_energy_conserving(&t, &p, 120, 0.5);
        assert!(out_t.len() <= 120);
        assert_eq!(out_t.len(), out_p.len());
        assert!(
            meta.energy_error_pct <= 0.5,
            "energy error {}% exceeded 0.5%",
            meta.energy_error_pct
        );
    }
}
