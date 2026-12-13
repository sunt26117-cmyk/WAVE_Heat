use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

/// Monotonically increasing Rust desktop core ABI/IPC contract version.
/// External frontend patches declare `minCoreApiVersion`; if a patch requires
/// a newer core than this EXE, the loader automatically falls back to built-in assets.
pub const CORE_API_VERSION: u32 = 1;
pub const PATCH_SCHEMA_V1: &str = "wave-test-patch-v1";
const MAX_PATCH_FILE_BYTES: u64 = 64 * 1024 * 1024; // 64 MiB safety cap per asset

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchManifest {
    pub schema: String,
    pub version: String,
    pub min_core_api_version: u32,
    #[serde(default = "default_entry")]
    pub entry: String,
    #[serde(default)]
    pub files: HashMap<String, String>,
}

fn default_entry() -> String {
    "index.html".to_string()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPatchStatus {
    pub core_api_version: u32,
    /// `"builtin"` | `"patch-dir"` | `"patch-html"`
    pub active_source: String,
    pub patch_version: Option<String>,
    pub patch_path: Option<String>,
    pub fallback_reason: Option<String>,
    pub safe_mode: bool,
    pub exe_dir: String,
}

#[derive(Debug, Clone)]
pub enum ActivePatchMode {
    Builtin,
    Directory {
        root_dir: PathBuf,
        entry_file: String,
    },
    SingleHtml {
        html_path: PathBuf,
    },
}

#[derive(Debug, Clone)]
pub struct PatchRuntime {
    pub mode: ActivePatchMode,
    pub status: DesktopPatchStatus,
}

impl PatchRuntime {
    pub fn is_external_active(&self) -> bool {
        !matches!(self.mode, ActivePatchMode::Builtin)
    }

    pub fn entry_url(&self) -> String {
        let entry = match &self.mode {
            ActivePatchMode::Directory { entry_file, .. } => entry_file.trim_start_matches('/'),
            ActivePatchMode::SingleHtml { .. } => "index.html",
            ActivePatchMode::Builtin => return builtin_origin_url(),
        };
        #[cfg(target_os = "windows")]
        {
            format!("http://wavepatch.localhost/{}", entry)
        }
        #[cfg(not(target_os = "windows"))]
        {
            format!("wavepatch://localhost/{}", entry)
        }
    }

    /// Serves a request path from the active external patch with strict traversal checks.
    pub fn serve_request(&self, raw_path: &str) -> (u16, &'static str, Vec<u8>) {
        match &self.mode {
            ActivePatchMode::Builtin => (
                404,
                "text/plain; charset=utf-8",
                b"External frontend patch is not active.".to_vec(),
            ),
            ActivePatchMode::SingleHtml { html_path } => {
                let rel = normalize_rel_path(raw_path).unwrap_or_else(|| "index.html".to_string());
                if rel != "index.html" && rel != "wave-patch.html" {
                    return (
                        404,
                        "text/plain; charset=utf-8",
                        b"Not found in single-file patch.".to_vec(),
                    );
                }
                match std::fs::read(html_path) {
                    Ok(bytes) => (200, "text/html; charset=utf-8", bytes),
                    Err(e) => (
                        500,
                        "text/plain; charset=utf-8",
                        format!("Failed to read wave-patch.html: {}", e).into_bytes(),
                    ),
                }
            }
            ActivePatchMode::Directory {
                root_dir,
                entry_file,
            } => {
                let Some(rel) = normalize_rel_path(raw_path) else {
                    return (
                        400,
                        "text/plain; charset=utf-8",
                        b"Invalid request path.".to_vec(),
                    );
                };
                let target_rel = if rel.is_empty() {
                    entry_file.as_str()
                } else {
                    rel.as_str()
                };
                let candidate = root_dir.join(target_rel);
                if !is_path_inside_root(root_dir, &candidate) {
                    return (
                        403,
                        "text/plain; charset=utf-8",
                        b"Forbidden patch path.".to_vec(),
                    );
                }
                match std::fs::read(&candidate) {
                    Ok(bytes) => (200, mime_for_path(&candidate), bytes),
                    Err(_) => (
                        404,
                        "text/plain; charset=utf-8",
                        b"Patch asset not found.".to_vec(),
                    ),
                }
            }
        }
    }
}

pub fn builtin_origin_url() -> String {
    #[cfg(target_os = "windows")]
    {
        "http://tauri.localhost/index.html".to_string()
    }
    #[cfg(not(target_os = "windows"))]
    {
        "tauri://localhost/index.html".to_string()
    }
}

pub fn current_exe_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|parent| parent.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn is_safe_mode_requested() -> bool {
    std::env::args().skip(1).any(|arg| {
        let a = arg.trim().to_ascii_lowercase();
        a == "--safe-mode" || a == "--no-patch" || a == "--builtin-ui"
    })
}

/// Discovers and verifies external frontend patches next to the executable:
/// 1. `<exe_dir>/wave-patch/patch-manifest.json` (multi-file Vite dist + SHA-256 verification)
/// 2. `<exe_dir>/wave-patch.html` (single-file drop-in patch + optional `wave-patch.manifest.json`)
/// Automatically falls back to built-in EXE assets on any mismatch or corruption.
pub fn resolve_patch_in_dir(exe_dir: &Path, safe_mode: bool) -> PatchRuntime {
    let exe_dir_str = exe_dir.to_string_lossy().into_owned();
    let make_builtin = |reason: Option<String>| PatchRuntime {
        mode: ActivePatchMode::Builtin,
        status: DesktopPatchStatus {
            core_api_version: CORE_API_VERSION,
            active_source: "builtin".to_string(),
            patch_version: None,
            patch_path: None,
            fallback_reason: reason,
            safe_mode,
            exe_dir: exe_dir_str.clone(),
        },
    };

    if safe_mode {
        return make_builtin(Some("已通过 --safe-mode 参数启动内置前端。".to_string()));
    }

    // Priority 1: `<exe_dir>/wave-patch/` directory with signed-checksum manifest
    let patch_dir = exe_dir.join("wave-patch");
    let dir_manifest_path = patch_dir.join("patch-manifest.json");
    if dir_manifest_path.is_file() {
        match verify_patch_directory(&patch_dir, &dir_manifest_path) {
            Ok((version, entry_file)) => {
                return PatchRuntime {
                    mode: ActivePatchMode::Directory {
                        root_dir: patch_dir.clone(),
                        entry_file,
                    },
                    status: DesktopPatchStatus {
                        core_api_version: CORE_API_VERSION,
                        active_source: "patch-dir".to_string(),
                        patch_version: Some(version),
                        patch_path: Some(patch_dir.to_string_lossy().into_owned()),
                        fallback_reason: None,
                        safe_mode: false,
                        exe_dir: exe_dir_str,
                    },
                };
            }
            Err(err) => {
                return make_builtin(Some(format!(
                    "检测到 wave-patch 目录但校验未通过，已自动回退内置前端：{}",
                    err
                )));
            }
        }
    }

    // Priority 2: `<exe_dir>/wave-patch.html` single-file drop-in patch
    let single_html = exe_dir.join("wave-patch.html");
    if single_html.is_file() {
        let single_manifest = exe_dir.join("wave-patch.manifest.json");
        match verify_single_html_patch(
            &single_html,
            if single_manifest.is_file() {
                Some(single_manifest.as_path())
            } else {
                None
            },
        ) {
            Ok(version) => {
                return PatchRuntime {
                    mode: ActivePatchMode::SingleHtml {
                        html_path: single_html.clone(),
                    },
                    status: DesktopPatchStatus {
                        core_api_version: CORE_API_VERSION,
                        active_source: "patch-html".to_string(),
                        patch_version: Some(version),
                        patch_path: Some(single_html.to_string_lossy().into_owned()),
                        fallback_reason: None,
                        safe_mode: false,
                        exe_dir: exe_dir_str,
                    },
                };
            }
            Err(err) => {
                return make_builtin(Some(format!(
                    "检测到 wave-patch.html 但校验未通过，已自动回退内置前端：{}",
                    err
                )));
            }
        }
    }

    make_builtin(None)
}

pub fn resolve_startup_patch() -> PatchRuntime {
    let exe_dir = current_exe_dir();
    resolve_patch_in_dir(&exe_dir, is_safe_mode_requested())
}

fn verify_patch_directory(
    patch_dir: &Path,
    manifest_path: &Path,
) -> Result<(String, String), String> {
    let raw = std::fs::read(manifest_path)
        .map_err(|e| format!("读取 patch-manifest.json 失败: {}", e))?;
    let manifest: PatchManifest = serde_json::from_slice(&raw)
        .map_err(|e| format!("解析 patch-manifest.json 失败: {}", e))?;

    if manifest.schema != PATCH_SCHEMA_V1 {
        return Err(format!("不支持的补丁协议版本: {}", manifest.schema));
    }
    if manifest.min_core_api_version > CORE_API_VERSION {
        return Err(format!(
            "补丁需要 EXE 内核 API v{}（当前 EXE 为 v{}），请下载新版 EXE。",
            manifest.min_core_api_version, CORE_API_VERSION
        ));
    }

    let entry_norm = normalize_rel_path(&manifest.entry)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "补丁入口路径非法。".to_string())?;
    let entry_path = patch_dir.join(&entry_norm);
    if !entry_path.is_file() || !is_path_inside_root(patch_dir, &entry_path) {
        return Err(format!("补丁入口文件缺失或越界: {}", entry_norm));
    }

    if manifest.files.is_empty() {
        return Err("patch-manifest.json 缺少文件校验清单。".to_string());
    }
    for (rel_key, expected_hash) in &manifest.files {
        let Some(norm) = normalize_rel_path(rel_key) else {
            return Err(format!("清单包含非法路径: {}", rel_key));
        };
        let fp = patch_dir.join(&norm);
        if !is_path_inside_root(patch_dir, &fp) {
            return Err(format!("清单路径越界: {}", rel_key));
        }
        let meta = std::fs::metadata(&fp)
            .map_err(|_| format!("补丁缺少文件: {}", norm))?;
        if !meta.is_file() || meta.len() > MAX_PATCH_FILE_BYTES {
            return Err(format!("补丁文件异常或过大: {}", norm));
        }
        let bytes = std::fs::read(&fp)
            .map_err(|e| format!("读取补丁文件 {} 失败: {}", norm, e))?;
        let actual = sha256_hex(&bytes);
        if !actual.eq_ignore_ascii_case(expected_hash.trim()) {
            return Err(format!("文件 {} SHA-256 校验失败（可能损坏或不完整）", norm));
        }
    }

    Ok((manifest.version, entry_norm))
}

pub fn verify_single_html_patch(
    html_path: &Path,
    manifest_path: Option<&Path>,
) -> Result<String, String> {
    let meta = std::fs::metadata(html_path)
        .map_err(|e| format!("无法访问补丁 HTML: {}", e))?;
    if !meta.is_file() || meta.len() < 1024 || meta.len() > MAX_PATCH_FILE_BYTES {
        return Err("补丁 HTML 文件大小异常。".to_string());
    }
    let bytes = std::fs::read(html_path)
        .map_err(|e| format!("读取补丁 HTML 失败: {}", e))?;
    validate_standalone_html_bytes(&bytes)?;

    if let Some(mp) = manifest_path {
        let raw = std::fs::read(mp)
            .map_err(|e| format!("读取 wave-patch.manifest.json 失败: {}", e))?;
        let manifest: PatchManifest = serde_json::from_slice(&raw)
            .map_err(|e| format!("解析 wave-patch.manifest.json 失败: {}", e))?;
        if manifest.schema != PATCH_SCHEMA_V1 {
            return Err(format!("不支持的补丁协议版本: {}", manifest.schema));
        }
        if manifest.min_core_api_version > CORE_API_VERSION {
            return Err(format!(
                "补丁需要 EXE 内核 API v{}（当前 EXE 为 v{}），请下载新版 EXE。",
                manifest.min_core_api_version, CORE_API_VERSION
            ));
        }
        if let Some(expected_hash) = manifest
            .files
            .get("wave-patch.html")
            .or_else(|| manifest.files.get("index.html"))
        {
            let actual = sha256_hex(&bytes);
            if !actual.eq_ignore_ascii_case(expected_hash.trim()) {
                return Err("wave-patch.html SHA-256 校验不匹配。".to_string());
            }
        }
        return Ok(manifest.version);
    }

    Ok(extract_patch_version_meta(&bytes).unwrap_or_else(|| "local-html".to_string()))
}

pub fn validate_standalone_html_bytes(bytes: &[u8]) -> Result<(), String> {
    let head_len = bytes.len().min(4096);
    let tail_start = bytes.len().saturating_sub(2048);
    let head = String::from_utf8_lossy(&bytes[..head_len]).to_ascii_lowercase();
    let tail = String::from_utf8_lossy(&bytes[tail_start..]).to_ascii_lowercase();
    if !head.contains("<!doctype html") && !head.contains("<html") {
        return Err("文件不是有效的 HTML 前端补丁。".to_string());
    }
    if !tail.contains("</html>") {
        return Err("HTML 补丁文件不完整（缺少 </html> 结尾）。".to_string());
    }
    if !head.contains("waveform viewer pro") && !head.contains("wave-test") {
        return Err("所选 HTML 不是 WAVE-Test Pro 前端补丁文件。".to_string());
    }
    // Check optional embedded minimum core API meta tag: <meta name="wvp-min-core-api" content="2" />
    if let Some(req_api) = extract_u32_meta(&head, "wvp-min-core-api") {
        if req_api > CORE_API_VERSION {
            return Err(format!(
                "该 HTML 补丁需要 EXE 内核 API v{}（当前 EXE 为 v{}），请先更新 EXE。",
                req_api, CORE_API_VERSION
            ));
        }
    }
    Ok(())
}

fn extract_u32_meta(head_lower: &str, name: &str) -> Option<u32> {
    let needle = format!("name=\"{}\"", name);
    let pos = head_lower.find(&needle)?;
    let slice = &head_lower[pos..];
    let content_pos = slice.find("content=\"")?;
    let val_start = content_pos + 9;
    let val_end = slice[val_start..].find('"')?;
    slice[val_start..val_start + val_end].trim().parse::<u32>().ok()
}

fn extract_patch_version_meta(bytes: &[u8]) -> Option<String> {
    let head_len = bytes.len().min(4096);
    let head = String::from_utf8_lossy(&bytes[..head_len]);
    let needle = "name=\"wvp-patch-version\"";
    let pos = head.find(needle)?;
    let slice = &head[pos..];
    let content_pos = slice.find("content=\"")?;
    let val_start = content_pos + 9;
    let val_end = slice[val_start..].find('"')?;
    let v = slice[val_start..val_start + val_end].trim();
    if v.is_empty() {
        None
    } else {
        Some(v.to_string())
    }
}

/// Safely installs a single-file HTML patch into `<exe_dir>/wave-patch.html` (and removes stale manifests).
pub fn install_single_html_patch(src_html: &Path, exe_dir: &Path) -> Result<PatchRuntime, String> {
    let bytes = std::fs::read(src_html)
        .map_err(|e| format!("读取补丁文件失败: {}", e))?;
    if bytes.len() as u64 > MAX_PATCH_FILE_BYTES {
        return Err("补丁文件体积超过 64 MB 限制。".to_string());
    }
    validate_standalone_html_bytes(&bytes)?;

    let target_html = exe_dir.join("wave-patch.html");
    let temp_html = exe_dir.join("wave-patch.html.tmp");
    std::fs::write(&temp_html, &bytes)
        .map_err(|e| format!("写入 EXE 同目录补丁失败（请确认目录可写）: {}", e))?;
    std::fs::rename(&temp_html, &target_html).map_err(|e| {
        let _ = std::fs::remove_file(&temp_html);
        format!("替换本地补丁文件失败: {}", e)
    })?;

    // Remove outdated sidecar manifest so the newly installed standalone HTML isn't rejected by old hashes
    let old_manifest = exe_dir.join("wave-patch.manifest.json");
    if old_manifest.is_file() {
        let _ = std::fs::remove_file(&old_manifest);
    }

    Ok(resolve_patch_in_dir(exe_dir, false))
}

/// Removes external patch files from `<exe_dir>` so the EXE cleanly restores its built-in frontend.
pub fn remove_external_patches(exe_dir: &Path) -> Result<PatchRuntime, String> {
    let html_path = exe_dir.join("wave-patch.html");
    if html_path.is_file() {
        std::fs::remove_file(&html_path)
            .map_err(|e| format!("删除 wave-patch.html 失败: {}", e))?;
    }
    let manifest_path = exe_dir.join("wave-patch.manifest.json");
    if manifest_path.is_file() {
        let _ = std::fs::remove_file(&manifest_path);
    }
    let patch_dir = exe_dir.join("wave-patch");
    if patch_dir.is_dir() {
        std::fs::remove_dir_all(&patch_dir)
            .map_err(|e| format!("删除 wave-patch 目录失败: {}", e))?;
    }
    Ok(resolve_patch_in_dir(exe_dir, false))
}

fn normalize_rel_path(raw: &str) -> Option<String> {
    let without_query = raw.split('?').next().unwrap_or(raw);
    let without_frag = without_query.split('#').next().unwrap_or(without_query);
    let trimmed = without_frag.trim().trim_start_matches('/');
    if trimmed.is_empty() {
        return Some(String::new());
    }
    if trimmed.contains('\\') || trimmed.contains('\0') {
        return None;
    }
    let mut parts: Vec<&str> = Vec::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_str()?;
                if s.is_empty() || s.contains(':') {
                    return None;
                }
                parts.push(s);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    Some(parts.join("/"))
}

fn is_path_inside_root(root: &Path, candidate: &Path) -> bool {
    let Ok(canon_root) = std::fs::canonicalize(root) else {
        return false;
    };
    let Ok(canon_cand) = std::fs::canonicalize(candidate) else {
        return false;
    };
    canon_cand.starts_with(&canon_root)
}

fn mime_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") | Some("htm") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("ico") => "image/x-icon",
        Some("wasm") => "application/wasm",
        Some("woff2") => "font/woff2",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Self-contained FIPS 180-4 SHA-256 hex digest (zero external crates).
pub fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(((data.len() + 9 + 63) / 64) * 64);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut hex = String::with_capacity(64);
    for word in h {
        hex.push_str(&format!("{:08x}", word));
    }
    hex
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_standard_fips_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn normalize_rel_path_blocks_traversal_and_drive_prefixes() {
        assert_eq!(
            normalize_rel_path("/assets/app.js?v=1"),
            Some("assets/app.js".to_string())
        );
        assert_eq!(normalize_rel_path("../secret.txt"), None);
        assert_eq!(normalize_rel_path("assets/../../secret.txt"), None);
        assert_eq!(normalize_rel_path("C:\\Windows\\win.ini"), None);
    }

    #[test]
    fn resolves_and_verifies_directory_and_html_patches_with_safe_fallback() {
        let base = std::env::temp_dir().join(format!(
            "wave_patch_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("wave-patch/assets")).unwrap();

        let idx_bytes = b"<!doctype html><html><head><title>Waveform Viewer Pro</title></head><body>ok</body></html>";
        let js_bytes = b"console.log('patched');";
        std::fs::write(base.join("wave-patch/index.html"), idx_bytes).unwrap();
        std::fs::write(base.join("wave-patch/assets/app.js"), js_bytes).unwrap();

        let manifest = serde_json::json!({
            "schema": PATCH_SCHEMA_V1,
            "version": "1.0.2-patch",
            "minCoreApiVersion": CORE_API_VERSION,
            "entry": "index.html",
            "files": {
                "index.html": sha256_hex(idx_bytes),
                "assets/app.js": sha256_hex(js_bytes),
            }
        });
        std::fs::write(
            base.join("wave-patch/patch-manifest.json"),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();

        let rt = resolve_patch_in_dir(&base, false);
        assert_eq!(rt.status.active_source, "patch-dir");
        assert_eq!(rt.status.patch_version.as_deref(), Some("1.0.2-patch"));
        let (code, mime, body) = rt.serve_request("/assets/app.js");
        assert_eq!(code, 200);
        assert!(mime.contains("javascript"));
        assert_eq!(body, js_bytes);

        // Corrupt hash must safely fall back to built-in
        std::fs::write(base.join("wave-patch/assets/app.js"), b"tampered").unwrap();
        let rt_bad = resolve_patch_in_dir(&base, false);
        assert_eq!(rt_bad.status.active_source, "builtin");
        assert!(rt_bad.status.fallback_reason.is_some());

        // Safe mode always forces built-in
        let rt_safe = resolve_patch_in_dir(&base, true);
        assert_eq!(rt_safe.status.active_source, "builtin");

        let _ = std::fs::remove_dir_all(&base);
    }
}
