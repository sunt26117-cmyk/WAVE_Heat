use crate::ipc_codec::{
    decode_ipc_frame, encode_ipc_frame, f32_slice_to_le_bytes, read_f32_vec, read_f64_vec,
};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

/// Binary search: first index in [lo..=hi] where time[idx] >= target_t
#[inline]
pub fn find_idx_at_or_after(time: &[f64], target_t: f64, lo: usize, hi: usize) -> usize {
    if time.is_empty() {
        return 0;
    }
    let mut l = lo.min(time.len() - 1);
    let mut r = hi.min(time.len() - 1).max(l);
    while l < r {
        let m = (l + r) >> 1;
        if time[m] < target_t {
            l = m + 1;
        } else {
            r = m;
        }
    }
    l
}

/// Binary search: last index in [lo..=hi] where time[idx] <= target_t
#[inline]
pub fn find_idx_at_or_before(time: &[f64], target_t: f64, lo: usize, hi: usize) -> usize {
    if time.is_empty() {
        return 0;
    }
    let mut l = lo.min(time.len() - 1);
    let mut r = hi.min(time.len() - 1).max(l);
    while l < r {
        let m = (l + r + 1) >> 1;
        if time[m] > target_t {
            r = m - 1;
        } else {
            l = m;
        }
    }
    l
}

/// Linearly interpolates an `f32` channel array at continuous timestamp `target_t`.
#[inline]
pub fn sample_linear_f32(time: &[f64], vals: &[f32], target_t: f64) -> f64 {
    let n = time.len().min(vals.len());
    if n == 0 {
        return f64::NAN;
    }
    if target_t <= time[0] {
        return vals[0] as f64;
    }
    if target_t >= time[n - 1] {
        return vals[n - 1] as f64;
    }
    let mut lo = 0usize;
    let mut hi = n - 1;
    while hi - lo > 1 {
        let mid = (lo + hi) >> 1;
        if time[mid] <= target_t {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    let dt = time[hi] - time[lo];
    let frac = if dt > 1e-18 {
        (target_t - time[lo]) / dt
    } else {
        0.0
    };
    let v0 = vals[lo] as f64;
    let v1 = vals[hi] as f64;
    v0 + frac * (v1 - v0)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PowerAreaBreakdown {
    pub energy_signed_j: f64,
    pub energy_positive_j: f64,
    pub energy_negative_j: f64,
    pub p_peak_w: f64,
    pub t_power_centroid: f64,
    pub vds_start_v: f64,
    pub vds_end_v: f64,
    pub has_nan: bool,
}

/// Exact linearly-interpolated signed / positive / negative trapezoidal power integration
/// over continuous [t_start, t_end], matching `switchingEventCore.ts` bit-for-bit.
pub fn integrate_power_breakdown_exact(
    time: &[f64],
    vds: &[f32],
    ids: &[f32],
    t_start: f64,
    t_end: f64,
) -> PowerAreaBreakdown {
    let n = time.len().min(vds.len()).min(ids.len());
    if n < 2 || !t_start.is_finite() || !t_end.is_finite() || t_end <= t_start {
        return PowerAreaBreakdown {
            energy_signed_j: 0.0,
            energy_positive_j: 0.0,
            energy_negative_j: 0.0,
            p_peak_w: 0.0,
            t_power_centroid: 0.5 * (t_start + t_end),
            vds_start_v: f64::NAN,
            vds_end_v: f64::NAN,
            has_nan: false,
        };
    }

    let c_start = t_start.max(time[0]);
    let c_end = t_end.min(time[n - 1]);
    if c_end <= c_start {
        return PowerAreaBreakdown {
            energy_signed_j: 0.0,
            energy_positive_j: 0.0,
            energy_negative_j: 0.0,
            p_peak_w: 0.0,
            t_power_centroid: 0.5 * (t_start + t_end),
            vds_start_v: sample_linear_f32(time, vds, c_start),
            vds_end_v: sample_linear_f32(time, vds, c_end),
            has_nan: false,
        };
    }

    let v_start = sample_linear_f32(time, vds, c_start);
    let i_start = sample_linear_f32(time, ids, c_start);
    let v_end = sample_linear_f32(time, vds, c_end);
    let i_end = sample_linear_f32(time, ids, c_end);
    if !v_start.is_finite() || !i_start.is_finite() || !v_end.is_finite() || !i_end.is_finite() {
        return PowerAreaBreakdown {
            energy_signed_j: f64::NAN,
            energy_positive_j: f64::NAN,
            energy_negative_j: f64::NAN,
            p_peak_w: 0.0,
            t_power_centroid: 0.5 * (c_start + c_end),
            vds_start_v: v_start,
            vds_end_v: v_end,
            has_nan: true,
        };
    }

    let i_first = find_idx_at_or_after(time, c_start, 0, n - 1);
    let i_last = find_idx_at_or_before(time, c_end, i_first.saturating_sub(1), n - 1);

    let mut e_signed = 0.0_f64;
    let mut e_pos = 0.0_f64;
    let mut e_neg = 0.0_f64;
    let mut p_peak = 0.0_f64;
    let mut pos_moment = 0.0_f64;
    let mut has_nan = false;

    let mut accumulate_seg = |t0: f64, p0: f64, t1: f64, p1: f64| {
        let dt = t1 - t0;
        if !(dt > 0.0) {
            return;
        }
        if !p0.is_finite() || !p1.is_finite() {
            has_nan = true;
            return;
        }
        if p0.abs() > p_peak {
            p_peak = p0.abs();
        }
        if p1.abs() > p_peak {
            p_peak = p1.abs();
        }
        e_signed += 0.5 * (p0 + p1) * dt;

        // Exact zero-crossing split for positive vs negative energy (no sign-crossing bias)
        if p0 >= 0.0 && p1 >= 0.0 {
            let a = 0.5 * (p0 + p1) * dt;
            e_pos += a;
            pos_moment += a * 0.5 * (t0 + t1);
        } else if p0 <= 0.0 && p1 <= 0.0 {
            e_neg += 0.5 * (p0 + p1) * dt;
        } else {
            let frac = p0 / (p0 - p1);
            let t_zero = t0 + frac * dt;
            if p0 > 0.0 {
                let a_pos = 0.5 * p0 * (t_zero - t0);
                e_pos += a_pos;
                pos_moment += a_pos * (t0 + (t_zero - t0) / 3.0);
                e_neg += 0.5 * p1 * (t1 - t_zero);
            } else {
                e_neg += 0.5 * p0 * (t_zero - t0);
                let a_pos = 0.5 * p1 * (t1 - t_zero);
                e_pos += a_pos;
                pos_moment += a_pos * (t_zero + 2.0 * (t1 - t_zero) / 3.0);
            }
        }
    };

    let mut prev_t = c_start;
    let mut prev_p = v_start * i_start;

    for idx in i_first..=i_last {
        let tk = time[idx];
        if tk <= prev_t {
            continue;
        }
        let pk = (vds[idx] as f64) * (ids[idx] as f64);
        accumulate_seg(prev_t, prev_p, tk, pk);
        prev_t = tk;
        prev_p = pk;
    }

    if c_end > prev_t {
        accumulate_seg(prev_t, prev_p, c_end, v_end * i_end);
    }

    let t_centroid = if e_pos > 1e-18 {
        pos_moment / e_pos
    } else {
        0.5 * (c_start + c_end)
    };

    PowerAreaBreakdown {
        energy_signed_j: if has_nan { f64::NAN } else { e_signed },
        energy_positive_j: if has_nan { f64::NAN } else { e_pos },
        energy_negative_j: if has_nan { f64::NAN } else { e_neg },
        p_peak_w: p_peak,
        t_power_centroid: t_centroid,
        vds_start_v: v_start,
        vds_end_v: v_end,
        has_nan,
    }
}

/// Parallel multi-core Deskew + timebase resampling of `src(t - shift_sec)` onto `target_time`.
/// Used by DPT, Loss, Single-Leg, and Temp-Power ROM whenever channels are multi-hundred-thousand samples.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ParallelDeskewRequest {
    target_len: usize,
    src_len: usize,
    shift_sec: f64,
    scale: f64,
    ac_mean: f64,
    inverted: bool,
    strict_bounds: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ParallelDeskewResponse {
    out_len: usize,
    out_of_coverage_count: usize,
    non_finite_count: usize,
}

pub fn parallel_deskew_resample_ipc(frame: &[u8]) -> Result<Vec<u8>, String> {
    let (req, payload): (ParallelDeskewRequest, &[u8]) = decode_ipc_frame(frame)?;
    let mut cursor = 0usize;
    let target_t = read_f64_vec(payload, &mut cursor, req.target_len)?;
    let src_t = read_f64_vec(payload, &mut cursor, req.src_len)?;
    let src_v = read_f32_vec(payload, &mut cursor, req.src_len)?;

    if src_t.is_empty() {
        return Err("源通道时间轴为空。".to_string());
    }
    let t_first = src_t[0];
    let t_last = src_t[src_t.len() - 1];
    let eps = ((t_last - t_first).abs() * 1e-12).max(1e-15);
    let sign = if req.inverted { -1.0 } else { 1.0 };

    // Parallel chunked evaluation across all CPU cores
    let results: Vec<(f32, u8)> = target_t
        .par_iter()
        .map(|&tk| {
            let tq = tk - req.shift_sec;
            if !tq.is_finite() {
                return (f32::NAN, 2u8);
            }
            if req.strict_bounds && (tq < t_first - eps || tq > t_last + eps) {
                return (f32::NAN, 1u8);
            }
            let raw = sample_linear_f32(&src_t, &src_v, tq);
            if !raw.is_finite() {
                return (f32::NAN, 2u8);
            }
            let scaled = (raw - req.ac_mean) * sign * req.scale;
            if !scaled.is_finite() {
                (f32::NAN, 2u8)
            } else {
                (scaled as f32, 0u8)
            }
        })
        .collect();

    let mut out_v = Vec::with_capacity(results.len());
    let mut out_of_cov = 0usize;
    let mut non_finite = 0usize;
    for (val, flag) in results {
        out_v.push(val);
        if flag == 1 {
            out_of_cov += 1;
        } else if flag == 2 {
            non_finite += 1;
        }
    }

    let resp = ParallelDeskewResponse {
        out_len: out_v.len(),
        out_of_coverage_count: out_of_cov,
        non_finite_count: non_finite,
    };
    let out_bytes = f32_slice_to_le_bytes(&out_v);
    encode_ipc_frame(&resp, &[&out_bytes])
}

/// Parallel multi-core batch window energy & switching slew-rate evaluator.
/// Evaluates hundreds or thousands of DPT / PWM cycle windows simultaneously via `rayon`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BatchWindowSpec {
    t_start: f64,
    t_end: f64,
    v_bus_v: f64,
    i_load_a: f64,
    is_turn_off: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BatchSwitchingWindowsRequest {
    sample_count: usize,
    has_p_loss_direct: bool,
    windows: Vec<BatchWindowSpec>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchWindowEvalResult {
    pub energy_signed_j: f64,
    pub energy_positive_j: f64,
    pub energy_negative_j: f64,
    pub energy_model_ploss_j: Option<f64>,
    pub p_peak_w: f64,
    pub t_power_centroid: f64,
    pub vds_start_v: f64,
    pub vds_end_v: f64,
    pub vds_peak_v: f64,
    pub dv_dt_v_per_us: f64,
    pub di_dt_a_per_us: f64,
    pub has_nan: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchSwitchingWindowsResponse {
    results: Vec<BatchWindowEvalResult>,
}

fn integrate_scalar_exact(time: &[f64], sig: &[f32], t_start: f64, t_end: f64) -> Option<f64> {
    let n = time.len().min(sig.len());
    if n < 2 || !t_start.is_finite() || !t_end.is_finite() || t_end <= t_start {
        return Some(0.0);
    }
    let c0 = t_start.max(time[0]);
    let c1 = t_end.min(time[n - 1]);
    if c1 <= c0 {
        return Some(0.0);
    }
    let y0 = sample_linear_f32(time, sig, c0);
    let y1 = sample_linear_f32(time, sig, c1);
    if !y0.is_finite() || !y1.is_finite() {
        return None;
    }
    let i_first = find_idx_at_or_after(time, c0, 0, n - 1);
    let i_last = find_idx_at_or_before(time, c1, i_first.saturating_sub(1), n - 1);

    let mut acc = 0.0_f64;
    let mut pt = c0;
    let mut py = y0;
    for idx in i_first..=i_last {
        let tk = time[idx];
        if tk <= pt {
            continue;
        }
        let yk = sig[idx] as f64;
        if !yk.is_finite() {
            return None;
        }
        acc += 0.5 * (py + yk) * (tk - pt);
        pt = tk;
        py = yk;
    }
    if c1 > pt {
        acc += 0.5 * (py + y1) * (c1 - pt);
    }
    Some(acc)
}

/// Computes 10%-90% dv/dt (V/us) and di/dt (A/us) inside [t_start, t_end] for a switching edge.
fn compute_edge_slew_rates(
    time: &[f64],
    vds: &[f32],
    ids: &[f32],
    t_start: f64,
    t_end: f64,
    v_bus: f64,
    i_load: f64,
    is_turn_off: bool,
) -> (f64, f64, f64) {
    let n = time.len().min(vds.len()).min(ids.len());
    if n < 2 || !t_start.is_finite() || !t_end.is_finite() || t_end <= t_start {
        return (0.0, 0.0, 0.0);
    }
    let time = &time[..n];
    let start = t_start.max(time[0]);
    let end = t_end.min(time[n - 1]);
    if end < start {
        return (0.0, 0.0, 0.0);
    }

    // A continuous window includes its interpolated endpoints, as well as any samples inside it.
    let first_inside = find_idx_at_or_after(time, start, 0, n - 1);
    let last_inside = find_idx_at_or_before(time, end, 0, n - 1);
    let mut vds_peak = f64::NEG_INFINITY;
    for value in [sample_linear_f32(time, vds, start), sample_linear_f32(time, vds, end)] {
        if value.is_finite() {
            vds_peak = vds_peak.max(value);
        }
    }
    for idx in first_inside..=last_inside {
        let value = vds[idx] as f64;
        if value.is_finite() {
            vds_peak = vds_peak.max(value);
        }
    }
    if !vds_peak.is_finite() {
        vds_peak = 0.0;
    }

    let v10 = 0.10 * v_bus;
    let v90 = 0.90 * v_bus;
    let i10 = 0.10 * i_load;
    let i90 = 0.90 * i_load;

    let first_segment_end = first_inside.max(1);
    let last_segment_end = find_idx_at_or_after(time, end, 0, n - 1);
    let find_cross = |arr: &[f32], thresh: f64, rising: bool| -> Option<f64> {
        for k in first_segment_end..=last_segment_end {
            let a = arr[k - 1] as f64;
            let b = arr[k] as f64;
            if !a.is_finite() || !b.is_finite() {
                continue;
            }
            let hit = if rising {
                a <= thresh && b >= thresh && b > a
            } else {
                a >= thresh && b <= thresh && b < a
            };
            if hit {
                let frac = ((thresh - a) / (b - a)).clamp(0.0, 1.0);
                let crossing = time[k - 1] + frac * (time[k] - time[k - 1]);
                if crossing >= start && crossing <= end {
                    return Some(crossing);
                }
            }
        }
        None
    };

    let dv_dt = if v_bus > 0.5 {
        let tv1 = find_cross(vds, if is_turn_off { v10 } else { v90 }, is_turn_off);
        let tv2 = find_cross(vds, if is_turn_off { v90 } else { v10 }, is_turn_off);
        match (tv1, tv2) {
            (Some(a), Some(b)) if (b - a).abs() > 1e-13 => (0.8 * v_bus) / ((b - a).abs() * 1e6),
            _ => 0.0,
        }
    } else {
        0.0
    };

    let di_dt = if i_load > 0.05 {
        let ti1 = find_cross(ids, if is_turn_off { i90 } else { i10 }, !is_turn_off);
        let ti2 = find_cross(ids, if is_turn_off { i10 } else { i90 }, !is_turn_off);
        match (ti1, ti2) {
            (Some(a), Some(b)) if (b - a).abs() > 1e-13 => (0.8 * i_load) / ((b - a).abs() * 1e6),
            _ => 0.0,
        }
    } else {
        0.0
    };

    (vds_peak, dv_dt, di_dt)
}

pub fn batch_evaluate_switching_windows_ipc(frame: &[u8]) -> Result<Vec<u8>, String> {
    let (req, payload): (BatchSwitchingWindowsRequest, &[u8]) = decode_ipc_frame(frame)?;
    let mut cursor = 0usize;
    let time = read_f64_vec(payload, &mut cursor, req.sample_count)?;
    let vds = read_f32_vec(payload, &mut cursor, req.sample_count)?;
    let ids = read_f32_vec(payload, &mut cursor, req.sample_count)?;
    let p_direct = if req.has_p_loss_direct {
        Some(read_f32_vec(payload, &mut cursor, req.sample_count)?)
    } else {
        None
    };

    let results: Vec<BatchWindowEvalResult> = req
        .windows
        .par_iter()
        .map(|win| {
            let bd = integrate_power_breakdown_exact(&time, &vds, &ids, win.t_start, win.t_end);
            let model_p = p_direct
                .as_ref()
                .and_then(|pd| integrate_scalar_exact(&time, pd, win.t_start, win.t_end));
            let (vds_peak_v, dv_dt_v_per_us, di_dt_a_per_us) = compute_edge_slew_rates(
                &time,
                &vds,
                &ids,
                win.t_start,
                win.t_end,
                win.v_bus_v,
                win.i_load_a,
                win.is_turn_off,
            );
            BatchWindowEvalResult {
                energy_signed_j: bd.energy_signed_j,
                energy_positive_j: bd.energy_positive_j,
                energy_negative_j: bd.energy_negative_j,
                energy_model_ploss_j: model_p,
                p_peak_w: bd.p_peak_w,
                t_power_centroid: bd.t_power_centroid,
                vds_start_v: bd.vds_start_v,
                vds_end_v: bd.vds_end_v,
                vds_peak_v,
                dv_dt_v_per_us,
                di_dt_a_per_us,
                has_nan: bd.has_nan,
            }
        })
        .collect();

    encode_ipc_frame(&BatchSwitchingWindowsResponse { results }, &[])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn integrates_signed_and_pos_neg_switching_power_with_zero_crossing() {
        // Vds = 100V constant, Ids ramps linearly from -10A to +10A over 2us
        // P(t) goes from -1000W to +1000W -> signed energy = 0, pos = +0.5mJ, neg = -0.5mJ
        let t = [0.0, 1e-6, 2e-6];
        let vds = [100.0_f32, 100.0, 100.0];
        let ids = [-10.0_f32, 0.0, 10.0];
        let bd = integrate_power_breakdown_exact(&t, &vds, &ids, 0.0, 2e-6);
        assert!(!bd.has_nan);
        assert!(bd.energy_signed_j.abs() < 1e-12);
        assert!((bd.energy_positive_j - 0.5e-3).abs() < 1e-9);
        assert!((bd.energy_negative_j + 0.5e-3).abs() < 1e-9);
    }

    #[test]
    fn computes_turn_off_dvdt_and_didt_accurately() {
        // 100V ramp over 100ns => dv/dt = 1000 V/us
        let t: Vec<f64> = (0..=100).map(|i| i as f64 * 1e-9).collect();
        let vds: Vec<f32> = (0..=100).map(|i| i as f32).collect();
        let ids: Vec<f32> = (0..=100).map(|i| (100 - i) as f32 * 0.5).collect();
        let (peak, dvdt, didt) = compute_edge_slew_rates(&t, &vds, &ids, 0.0, 100e-9, 100.0, 50.0, true);
        assert!((peak - 100.0).abs() < 1e-3);
        assert!((dvdt - 1000.0).abs() < 1.0);
        assert!((didt - 500.0).abs() < 1.0);
    }

    #[test]
    fn measures_switching_window_between_samples() {
        let t = [0.0, 100e-9];
        let vds = [0.0_f32, 100.0];
        let ids = [50.0_f32, 0.0];
        let (peak, dvdt, didt) =
            compute_edge_slew_rates(&t, &vds, &ids, 5e-9, 95e-9, 100.0, 50.0, true);
        assert!((peak - 95.0).abs() < 1e-9);
        assert!((dvdt - 1000.0).abs() < 1e-9);
        assert!((didt - 500.0).abs() < 1e-9);

        // The 90% voltage and 10% current crossings lie outside this shorter window.
        let (peak, dvdt, didt) =
            compute_edge_slew_rates(&t, &vds, &ids, 5e-9, 85e-9, 100.0, 50.0, true);
        assert!((peak - 85.0).abs() < 1e-9);
        assert_eq!((dvdt, didt), (0.0, 0.0));
    }
}
