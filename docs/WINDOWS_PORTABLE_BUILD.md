# WAVE-Test Pro — Windows 绿色免安装便携版（无需管理员权限）构建指南

本项目已完整集成 **Tauri v2 原生桌面外壳 + Rust 多核计算引擎 + WebGL2 GPU 波形渲染 + Web Worker 后台计算池**，可直接打包为**单文件绿色便携版 `WAVE-Test-Pro.exe`**（仅约 10~15 MB，无需管理员权限，拷到任何 Windows 10/11 电脑双击即运行）。

---

## 核心性能加速架构

1. **WebGL2 GPU 波形绘制（`src/engine/webglTraceRenderer.ts`）**
   - 在 Windows ANGLE/DirectX 11/12 硬件后端上通过 Instanced SDF Quad 批量绘制高密度示波器轨迹，支持抗锯齿与任意线宽，双精度时间戳先映射到屏幕像素再上传 GPU，消除缩放抖动；若环境不支持 WebGL2 会自动无缝回退到 Canvas 2D。
2. **Rust 原生多核磁盘解析（`src-tauri/src/waveform_engine.rs`）**
   - 桌面端打开超大 LTspice `.raw` 文件时直接通过 `memmap2` 内存映射 + `rayon` 全核心并行解交织通道，并以 8 字节对齐的紧凑二进制协议 `WAVEBIN1` 零 JSON 开销直传前端。
3. **Rust 原生多核电热仿真与 ROM 计算引擎（`WAVEIPC1` 二进制 IPC）**
   - **DPT 与开关损耗（`src-tauri/src/dpt_loss_engine.rs`）**：多核 `rayon` 子采样 Deskew 对齐 + 批量开关窗口功率/能量/过零分割/dv/dt/di/dt 并行积分。
   - **热阻反演、Cauer ODE 与 360° FOC 堵转扫描（`src-tauri/src/thermal_solver_engine.rs`）**：20-lambda Coordinate Descent LASSO + Lawson-Hanson NNLS 并行热阻反演、栈上零分配 Thomas 三对角自适应步长 Cauer ODE，以及 72 角度 6-MOS 星形耦合堵转热瞬态多核并行扫描。
   - **温变功耗 ROM 提取与保能量 RDP 压缩（`src-tauri/src/rom_engine.rs`）**：多温度步进并行提取 + 能量守恒两阶段 Ramer-Douglas-Peucker PWL 压缩。
4. **内联 Web Worker 多线程计算池（`src/modules/computeWorkerPool.ts`）**
   - 在浏览器与离线单 HTML 文件模式下自动将大文件 `.raw` 解析、Min-Max 抽稀和功率积分放到后台线程执行，零额外 JS chunk，完全兼容离线单 HTML 打包。

---

## 方式一：GitHub Actions 云端一键打包（推荐，本机免装任何工具）

1. 将代码推送到 GitHub 仓库。
2. 打开仓库页面顶部 **Actions** -> 左侧选择 **`Build Windows Portable EXE (No Admin)`** -> 点击右侧 **`Run workflow`**。 普通 **CI** 的 Windows 任务负责测试和网页构建。便携 EXE 由这个专用工作流打包上传。
3. 等待约 3~5 分钟构建完成，在结果页面底部 **Artifacts** 下载 **`WAVE-Test-Pro-Windows-Portable-x64`**，解压后直接双击 `WAVE-Test-Pro.exe` 即可运行。
4. 也可以通过推送 `v*` 标签（如 `git tag v1.0.0 && git push --tags`）自动触发构建。

---

## 方式二：Windows 本机一键打包

前提（均支持普通用户安装，无需管理员）：
- **Node.js 20/22 LTS**
- **Rust (`rustup`)** + Visual Studio Build Tools（C++ 桌面开发工作负载）

在项目根目录打开 PowerShell 运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\build-windows-portable.ps1
```

构建完成后产出：
- `release-windows-portable\WAVE-Test-Pro.exe`（单文件免安装，直接拷贝双击运行）
- `release-windows-portable\WAVE-Test-Pro-Windows-Portable-x64.zip`（便携分发包）

---

## 本地桌面调试命令

```bash
npm run tauri:dev       # 启动 Vite + Tauri 桌面热调试窗口
npm run tauri:portable  # 直接编译嵌入 dist/ 的便携单文件 .exe
npm run tauri:icons     # 重新生成 Windows PNG / ICO 图标
```
