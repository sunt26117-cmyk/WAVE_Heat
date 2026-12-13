mod dpt_loss_engine;
mod ipc_codec;
mod patch_loader;
mod rom_engine;
mod thermal_solver_engine;
mod waveform_engine;

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{Manager, Url};
use tauri_plugin_dialog::DialogExt;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePickedFileInfo {
    pub path: String,
    pub file_name: String,
    pub ext: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeFileStat {
    pub exists: bool,
    pub size_bytes: u64,
    pub modified_ms: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WriteLocalFileMeta {
    file_path: String,
    byte_len: usize,
}

struct StartupFilesState(Mutex<Vec<NativePickedFileInfo>>);
struct PatchRuntimeState(Arc<Mutex<patch_loader::PatchRuntime>>);

fn build_picked_file_info(path_buf: PathBuf) -> NativePickedFileInfo {
    let file_name = path_buf
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("unknown")
        .to_string();
    let ext = path_buf
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let size_bytes = std::fs::metadata(&path_buf).map(|m| m.len()).unwrap_or(0);
    NativePickedFileInfo {
        path: path_buf.to_string_lossy().into_owned(),
        file_name,
        ext,
        size_bytes,
    }
}

fn file_path_to_pathbuf(fp: tauri_plugin_dialog::FilePath) -> PathBuf {
    let fallback_str = fp.to_string();
    match fp.into_path() {
        Ok(p) => p,
        Err(_) => {
            let cleaned = fallback_str
                .strip_prefix("file:///")
                .or_else(|| fallback_str.strip_prefix("file://"))
                .unwrap_or(&fallback_str);
            PathBuf::from(cleaned)
        }
    }
}

fn collect_startup_files() -> Vec<NativePickedFileInfo> {
    let mut files = Vec::new();
    for arg in std::env::args().skip(1) {
        let trimmed = arg.trim();
        if trimmed.is_empty() || trimmed.starts_with('-') {
            continue;
        }
        if let Ok(resolved) = waveform_engine::validate_readable_waveform_path(trimmed) {
            files.push(build_picked_file_info(resolved));
        }
    }
    files
}

fn extract_raw_body(request: &Request<'_>) -> Result<Vec<u8>, String> {
    match request.body() {
        InvokeBody::Raw(bytes) => Ok(bytes.clone()),
        InvokeBody::Json(_) => Err("原生高性能计算接口仅接受 WAVEIPC1 原始二进制请求体。".to_string()),
    }
}

/// Returns and clears any valid waveform files passed via OS command-line args (drag onto EXE / file open-with).
#[tauri::command]
fn take_startup_files(state: tauri::State<'_, StartupFilesState>) -> Vec<NativePickedFileInfo> {
    match state.0.lock() {
        Ok(mut guard) => std::mem::take(&mut *guard),
        Err(_) => Vec::new(),
    }
}

/// Opens the native OS multi-file picker anchored to the main window without blocking the WebView UI thread.
#[tauri::command]
async fn pick_waveform_files(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<Vec<NativePickedFileInfo>, String> {
    let picked_opt = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_parent(&window)
            .set_title("打开波形 / 仿真文件 — WAVE-Test Pro")
            .add_filter(
                "波形与仿真文件",
                &[
                    "raw", "csv", "txt", "tsv", "wfm", "xlsx", "xls", "xlsm", "xlsb", "graphx",
                    "log", "dat", "prn",
                ],
            )
            .add_filter("所有文件", &["*"])
            .blocking_pick_files()
    })
    .await
    .map_err(|e| format!("文件选择对话框异常: {}", e))?;

    let mut result = Vec::new();
    if let Some(files) = picked_opt {
        for fp in files {
            result.push(build_picked_file_info(file_path_to_pathbuf(fp)));
        }
    }
    Ok(result)
}

/// Opens a single-file native OS picker for LTspice live file watching.
#[tauri::command]
async fn pick_single_watch_file(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<Option<NativePickedFileInfo>, String> {
    let picked_opt = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_parent(&window)
            .set_title("选择要实时监听的 LTspice / 波形文件 — WAVE-Test Pro")
            .add_filter("LTspice 与波形文件", &["raw", "txt", "csv", "tsv", "dat"])
            .add_filter("所有文件", &["*"])
            .blocking_pick_file()
    })
    .await
    .map_err(|e| format!("文件监听选择框异常: {}", e))?;

    Ok(picked_opt.map(|fp| build_picked_file_info(file_path_to_pathbuf(fp))))
}

/// Returns lightweight local file metadata (existence, size, mtime ms) for native LTspice live watching.
#[tauri::command]
async fn stat_local_file(file_path: String) -> Result<NativeFileStat, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = file_path.trim();
        if trimmed.is_empty() {
            return Ok(NativeFileStat {
                exists: false,
                size_bytes: 0,
                modified_ms: 0,
            });
        }
        match std::fs::metadata(trimmed) {
            Ok(meta) if meta.is_file() => {
                let modified_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                Ok(NativeFileStat {
                    exists: true,
                    size_bytes: meta.len(),
                    modified_ms,
                })
            }
            _ => Ok(NativeFileStat {
                exists: false,
                size_bytes: 0,
                modified_ms: 0,
            }),
        }
    })
    .await
    .map_err(|e| format!("读取文件状态线程异常: {}", e))?
}

/// Opens a native OS Save-As dialog anchored to the main window and returns the chosen path.
#[tauri::command]
async fn pick_save_file_path(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    default_name: String,
    filter_name: String,
    extensions: Vec<String>,
) -> Result<Option<String>, String> {
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let mut builder = app
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("另存为 — WAVE-Test Pro")
            .set_file_name(&default_name);
        let ext_refs: Vec<&str> = extensions.iter().map(|s| s.as_str()).collect();
        if !ext_refs.is_empty() {
            builder = builder.add_filter(&filter_name, &ext_refs);
        }
        builder.add_filter("所有文件", &["*"]).blocking_save_file()
    })
    .await
    .map_err(|e| format!("保存对话框异常: {}", e))?;

    Ok(picked.map(|fp| file_path_to_pathbuf(fp).to_string_lossy().into_owned()))
}

/// Writes raw binary bytes (encoded in a WAVEIPC1 frame) directly to a user-chosen local path.
#[tauri::command]
async fn write_local_file_raw(request: Request<'_>) -> Result<u64, String> {
    let frame = extract_raw_body(&request)?;
    tauri::async_runtime::spawn_blocking(move || {
        let (meta, payload): (WriteLocalFileMeta, &[u8]) = ipc_codec::decode_ipc_frame(&frame)?;
        let target = meta.file_path.trim();
        if target.is_empty() {
            return Err("目标保存路径为空。".to_string());
        }
        if meta.byte_len > payload.len() {
            return Err("待写入文件数据长度越界。".to_string());
        }
        std::fs::write(target, &payload[..meta.byte_len])
            .map_err(|e| format!("写入本地文件失败: {}", e))?;
        Ok(meta.byte_len as u64)
    })
    .await
    .map_err(|e| format!("写入本地文件线程异常: {}", e))?
}

/// Toggles native desktop window fullscreen state and returns the new fullscreen boolean.
#[tauri::command]
fn toggle_window_fullscreen(window: tauri::WebviewWindow) -> Result<bool, String> {
    let current = window
        .is_fullscreen()
        .map_err(|e| format!("读取窗口全屏状态失败: {}", e))?;
    let next = !current;
    window
        .set_fullscreen(next)
        .map_err(|e| format!("切换全屏状态失败: {}", e))?;
    Ok(next)
}

/// Returns whether the native desktop window is currently in fullscreen mode.
#[tauri::command]
fn is_window_fullscreen(window: tauri::WebviewWindow) -> Result<bool, String> {
    window
        .is_fullscreen()
        .map_err(|e| format!("读取窗口全屏状态失败: {}", e))
}

/// Returns current external frontend patch status, core API version, and any fallback reason.
#[tauri::command]
fn get_desktop_patch_status(
    state: tauri::State<'_, PatchRuntimeState>,
) -> Result<patch_loader::DesktopPatchStatus, String> {
    let guard = state
        .0
        .lock()
        .map_err(|_| "读取补丁状态锁异常。".to_string())?;
    Ok(guard.status.clone())
}

/// Lets the user select a single-file `wave-patch.html` patch, verifies & installs it next to the EXE,
/// and immediately navigates the main window to the patched UI (zero restart required).
#[tauri::command]
async fn install_frontend_patch_dialog(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, PatchRuntimeState>,
) -> Result<Option<patch_loader::DesktopPatchStatus>, String> {
    let dialog_win = window.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_parent(&dialog_win)
            .set_title("选择前端补丁文件 (wave-patch.html) — WAVE-Test Pro")
            .add_filter("WAVE-Test 前端补丁", &["html", "htm"])
            .blocking_pick_file()
    })
    .await
    .map_err(|e| format!("补丁选择对话框异常: {}", e))?;

    let Some(fp) = picked else {
        return Ok(None);
    };
    let src_path = file_path_to_pathbuf(fp);
    let exe_dir = patch_loader::current_exe_dir();
    let new_runtime = tauri::async_runtime::spawn_blocking(move || {
        patch_loader::install_single_html_patch(&src_path, &exe_dir)
    })
    .await
    .map_err(|e| format!("安装前端补丁线程异常: {}", e))??;

    let target_url_str = new_runtime.entry_url();
    let new_status = new_runtime.status.clone();
    {
        let mut guard = state
            .0
            .lock()
            .map_err(|_| "更新补丁状态锁异常。".to_string())?;
        *guard = new_runtime;
    }

    if let Ok(parsed_url) = Url::parse(&target_url_str) {
        let _ = window.navigate(parsed_url);
    }
    Ok(Some(new_status))
}

/// Removes external patch files from the EXE directory and immediately restores the built-in frontend.
#[tauri::command]
async fn remove_frontend_patch(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, PatchRuntimeState>,
) -> Result<patch_loader::DesktopPatchStatus, String> {
    let exe_dir = patch_loader::current_exe_dir();
    let new_runtime =
        tauri::async_runtime::spawn_blocking(move || patch_loader::remove_external_patches(&exe_dir))
            .await
            .map_err(|e| format!("移除前端补丁线程异常: {}", e))??;

    let builtin_url_str = patch_loader::builtin_origin_url();
    let new_status = new_runtime.status.clone();
    {
        let mut guard = state
            .0
            .lock()
            .map_err(|_| "更新补丁状态锁异常。".to_string())?;
        *guard = new_runtime;
    }

    if let Ok(parsed_url) = Url::parse(&builtin_url_str) {
        let _ = window.navigate(parsed_url);
    }
    Ok(new_status)
}

/// Fast zero-allocation header & run-boundary inspection for huge LTspice binary `.raw` files.
#[tauri::command]
async fn inspect_ltspice_raw_native(
    file_path: String,
) -> Result<waveform_engine::NativeRawInspectResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        waveform_engine::inspect_ltspice_raw_file(&file_path)
    })
    .await
    .map_err(|e| format!("读取 .raw 文件头线程异常: {}", e))?
}

/// Parses an LTspice binary `.raw` file directly from disk into a `WAVEBIN2` shared-timebase packet.
#[tauri::command]
async fn parse_ltspice_raw_native(
    file_path: String,
    max_channels: Option<usize>,
    selected_vars: Option<Vec<usize>>,
    selected_runs: Option<Vec<usize>>,
) -> Result<Response, String> {
    let packet = tauri::async_runtime::spawn_blocking(move || {
        waveform_engine::parse_ltspice_raw_file_to_packet_v2(
            &file_path,
            max_channels,
            selected_vars.as_deref(),
            selected_runs.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("原生解析线程异常: {}", e))??;

    Ok(Response::new(packet))
}

/// Reads an allowlisted local waveform file as raw binary bytes.
#[tauri::command]
async fn read_local_file_bytes(file_path: String) -> Result<Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let canonical = waveform_engine::validate_readable_waveform_path(&file_path)?;
        std::fs::read(&canonical).map_err(|e| format!("读取本地文件失败: {}", e))
    })
    .await
    .map_err(|e| format!("读取本地文件线程异常: {}", e))??;

    Ok(Response::new(bytes))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeDecimateOutput {
    t: Vec<f64>,
    v: Vec<f32>,
}

/// Native Rust Min-Max envelope decimation endpoint.
#[tauri::command]
async fn native_minmax_decimate(
    t: Vec<f64>,
    v: Vec<f32>,
    start_idx: usize,
    end_idx: usize,
    bucket_count: usize,
) -> Result<NativeDecimateOutput, String> {
    let (out_t, out_v) = tauri::async_runtime::spawn_blocking(move || {
        waveform_engine::minmax_decimate(&t, &v, start_idx, end_idx, bucket_count)
    })
    .await
    .map_err(|e| format!("原生抽稀线程异常: {}", e))?;
    Ok(NativeDecimateOutput { t: out_t, v: out_v })
}

/// Native Rust f64 trapezoidal power integration endpoint.
#[tauri::command]
async fn native_integrate_power(
    t: Vec<f64>,
    v: Vec<f32>,
    i_sig: Vec<f32>,
    t_start: f64,
    t_end: f64,
) -> Result<waveform_engine::NativePowerIntegralResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        waveform_engine::integrate_power_trapezoidal(&t, &v, &i_sig, t_start, t_end)
    })
    .await
    .map_err(|e| format!("原生功率积分线程异常: {}", e))
}

/// Native Rust multi-core Deskew linear interpolation (`WAVEIPC1` binary IPC).
#[tauri::command]
async fn native_parallel_deskew(request: Request<'_>) -> Result<Response, String> {
    let frame = extract_raw_body(&request)?;
    let out = tauri::async_runtime::spawn_blocking(move || {
        dpt_loss_engine::parallel_deskew_resample_ipc(&frame)
    })
    .await
    .map_err(|e| format!("原生并行 Deskew 线程异常: {}", e))??;
    Ok(Response::new(out))
}

/// Native Rust multi-core DPT / Switching-Loss batch window energy & slew-rate evaluator (`WAVEIPC1`).
#[tauri::command]
async fn native_batch_switching_windows(request: Request<'_>) -> Result<Response, String> {
    let frame = extract_raw_body(&request)?;
    let out = tauri::async_runtime::spawn_blocking(move || {
        dpt_loss_engine::batch_evaluate_switching_windows_ipc(&frame)
    })
    .await
    .map_err(|e| format!("原生批量开关窗口计算线程异常: {}", e))??;
    Ok(Response::new(out))
}

/// Native Rust zero-allocation adaptive Backward-Euler Cauer ODE transient solver (`WAVEIPC1`).
#[tauri::command]
async fn native_cauer_zoh_solve(request: Request<'_>) -> Result<Response, String> {
    let frame = extract_raw_body(&request)?;
    let out = tauri::async_runtime::spawn_blocking(move || {
        thermal_solver_engine::solve_cauer_zoh_ipc(&frame)
    })
    .await
    .map_err(|e| format!("原生 Cauer 热仿真线程异常: {}", e))??;
    Ok(Response::new(out))
}

/// Native Rust parallel 20-lambda LASSO + Active-Set NNLS thermal deconvolution (`WAVEIPC1`).
#[tauri::command]
async fn native_thermal_deconv_lasso(request: Request<'_>) -> Result<Response, String> {
    let frame = extract_raw_body(&request)?;
    let out = tauri::async_runtime::spawn_blocking(move || {
        thermal_solver_engine::solve_thermal_deconv_lasso_ipc(&frame)
    })
    .await
    .map_err(|e| format!("原生热阻反演 LASSO 线程异常: {}", e))??;
    Ok(Response::new(out))
}

/// Native Rust parallel 360-deg FOC 6-MOS locked-rotor thermal stall sweep (`WAVEIPC1`).
#[tauri::command]
async fn native_foc_stall_sweep(request: Request<'_>) -> Result<Response, String> {
    let frame = extract_raw_body(&request)?;
    let out = tauri::async_runtime::spawn_blocking(move || {
        thermal_solver_engine::run_foc_stall_sweep_ipc(&frame)
    })
    .await
    .map_err(|e| format!("原生 FOC 堵转多核扫描线程异常: {}", e))??;
    Ok(Response::new(out))
}

/// Native Rust energy-conserving RDP PWL compressor for Temp-Power ROM (`WAVEIPC1`).
#[tauri::command]
async fn native_compress_pwl_rdp(request: Request<'_>) -> Result<Response, String> {
    let frame = extract_raw_body(&request)?;
    let out = tauri::async_runtime::spawn_blocking(move || {
        rom_engine::compress_pwl_rdp_ipc(&frame)
    })
    .await
    .map_err(|e| format!("原生 ROM RDP 压缩线程异常: {}", e))??;
    Ok(Response::new(out))
}

/// Native Rust parallel multi-step Temp-Power ROM extractor (`WAVEIPC1`).
#[tauri::command]
async fn native_rom_extract_steps_parallel(request: Request<'_>) -> Result<Response, String> {
    let frame = extract_raw_body(&request)?;
    let out = tauri::async_runtime::spawn_blocking(move || {
        rom_engine::extract_rom_steps_parallel_ipc(&frame)
    })
    .await
    .map_err(|e| format!("原生多温 ROM 并行提取线程异常: {}", e))??;
    Ok(Response::new(out))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let startup_files = collect_startup_files();
    let patch_runtime = Arc::new(Mutex::new(patch_loader::resolve_startup_patch()));
    let protocol_patch_ref = Arc::clone(&patch_runtime);
    let setup_patch_ref = Arc::clone(&patch_runtime);

    tauri::Builder::default()
        .manage(StartupFilesState(Mutex::new(startup_files)))
        .manage(PatchRuntimeState(patch_runtime))
        .plugin(tauri_plugin_dialog::init())
        .register_uri_scheme_protocol("wavepatch", move |_ctx, request| {
            let req_path = request.uri().path();
            let (status, mime, body) = match protocol_patch_ref.lock() {
                Ok(guard) => guard.serve_request(req_path),
                Err(_) => (
                    500,
                    "text/plain; charset=utf-8",
                    b"Patch runtime lock poisoned.".to_vec(),
                ),
            };
            tauri::http::Response::builder()
                .status(status)
                .header("Content-Type", mime)
                .header("Cache-Control", "no-store")
                .header("Access-Control-Allow-Origin", "*")
                .body(body)
                .unwrap_or_else(|_| {
                    tauri::http::Response::builder()
                        .status(500)
                        .body(Vec::new())
                        .expect("empty fallback response")
                })
        })
        .setup(move |app| {
            let maybe_target = setup_patch_ref.lock().ok().and_then(|guard| {
                if guard.is_external_active() {
                    Some(guard.entry_url())
                } else {
                    None
                }
            });
            if let Some(url_str) = maybe_target {
                if let (Some(win), Ok(parsed_url)) =
                    (app.get_webview_window("main"), Url::parse(&url_str))
                {
                    let _ = win.navigate(parsed_url);
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            take_startup_files,
            pick_waveform_files,
            pick_single_watch_file,
            stat_local_file,
            pick_save_file_path,
            write_local_file_raw,
            toggle_window_fullscreen,
            is_window_fullscreen,
            get_desktop_patch_status,
            install_frontend_patch_dialog,
            remove_frontend_patch,
            inspect_ltspice_raw_native,
            parse_ltspice_raw_native,
            read_local_file_bytes,
            native_minmax_decimate,
            native_integrate_power,
            native_parallel_deskew,
            native_batch_switching_windows,
            native_cauer_zoh_solve,
            native_thermal_deconv_lasso,
            native_foc_stall_sweep,
            native_compress_pwl_rdp,
            native_rom_extract_steps_parallel,
        ])
        .run(tauri::generate_context!())
        .expect("error while running WAVE-Test Pro desktop application");
}
