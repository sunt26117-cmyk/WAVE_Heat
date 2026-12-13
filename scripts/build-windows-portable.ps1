<#
.SYNOPSIS
  一键构建 WAVE-Test Pro Windows 绿色免安装便携版（无需管理员权限，双击即运行）。
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\scripts\build-windows-portable.ps1
#>

$ErrorActionPreference = "Stop"

Write-Host "=== WAVE-Test Pro Windows 绿色便携版一键构建 ===" -ForegroundColor Cyan

# 1. 检查 Node.js 与 Rust/Cargo 环境
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "未检测到 Node.js，请先安装 Node.js 20/22 LTS: https://nodejs.org/"
}
if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
  throw "未检测到 Rust/Cargo，请先安装 Rustup (Windows x64 MSVC): https://rustup.rs/"
}

# 2. 安装前端依赖（若尚未安装）
if (-not (Test-Path "node_modules")) {
  Write-Host "[1/4] 正在安装前端依赖..." -ForegroundColor Yellow
  npm install
}

# 3. 确保应用图标存在
Write-Host "[2/4] 检查并生成 Windows 应用图标..." -ForegroundColor Yellow
node scripts/generate-tauri-icons.mjs

# 4. 使用 Tauri v2 --no-bundle 编译嵌入前端资源的单文件独立 .exe
Write-Host "[3/4] 正在构建前端并编译 Rust 原生多核 Release 可执行程序..." -ForegroundColor Yellow
npx --yes @tauri-apps/cli@^2 build --no-bundle

# 5. 导出到 release-windows-portable 目录并打包 ZIP
Write-Host "[4/4] 正在打包绿色便携目录与 ZIP..." -ForegroundColor Yellow
$outDir = "release-windows-portable"
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

$srcExe = "src-tauri\target\release\wave-test-pro.exe"
if (-not (Test-Path $srcExe)) {
  throw "未找到编译产物: $srcExe"
}

Copy-Item $srcExe "$outDir\WAVE-Test-Pro.exe" -Force

@"
WAVE-Test Pro — Windows 绿色免安装便携版
========================================

1. 无需管理员权限、无需安装，直接双击 WAVE-Test-Pro.exe 即可运行。
2. 使用 Windows 10/11 系统自带的 Edge WebView2 内核（体积小、启动快）。
3. 性能引擎：
   - WebGL2 GPU 硬件加速波形绘制（高密度多通道 60~120 FPS）
   - Rust 原生 memmap2 + rayon 多核并行解析超大 LTspice .raw 文件
   - 后台 Web Worker 多线程计算，缩放与计算不卡顿
"@ | Set-Content -Path "$outDir\使用说明.txt" -Encoding UTF8

$zipPath = "$outDir\WAVE-Test-Pro-Windows-Portable-x64.zip"
Compress-Archive -Path "$outDir\WAVE-Test-Pro.exe", "$outDir\使用说明.txt" -DestinationPath $zipPath -Force

$exeSizeMB = [Math]::Round((Get-Item "$outDir\WAVE-Test-Pro.exe").Length / 1MB, 2)
Write-Host ""
Write-Host "构建完成!" -ForegroundColor Green
Write-Host "  绿色单文件 EXE: $outDir\WAVE-Test-Pro.exe ($exeSizeMB MB)" -ForegroundColor Green
Write-Host "  便携分发压缩包: $zipPath" -ForegroundColor Green
