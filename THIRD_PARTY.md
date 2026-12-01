# 第三方组件与许可证义务

MouseCam 自身以 **GPL-3.0** 发布（见 LICENSE）。随包分发或链接的第三方组件如下，各自仍受其原始许可证约束。

## 1. ffmpeg（随包附带 `ffmpeg.exe`）

Windows x64 随包使用 FFmpeg `n9.0.2-62-gac1c6e003f-20261123`，包含动画 WebP 编码器 `libwebp_anim`，支持读回多帧 WebP。该静态 GPL 构建还包含 GPL v2+ 的 `libx264` 和 `libx265`。

- [固定版本的 Windows x64 GPL 压缩包](https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-11-23-12-43/ffmpeg-n9.0.2-62-gac1c6e003f-win64-gpl-9.0.zip)
- ZIP SHA-256：`c33e49c5d1e5d5b7c138de9470a414aeb75a9bcba0670622fd111d10946c7b37`
- `bin/ffmpeg.exe` SHA-256：`203a2092eb11e32241a32038e8385258bc4ab4f6271047c5529efbb5e042624e`（约 160.5 MiB）
- [FFmpeg 源码修订](https://github.com/FFmpeg/FFmpeg/commit/ac1c6e003f)和[构建发布记录](https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/tag/autobuild-2026-11-23-12-43)

本程序同样以 GPL-3.0 发布，两者兼容，不存在授权冲突。剩下的义务只有一条：**分发二进制时提供 ffmpeg 对应的源码，或给出有效期内的书面获取承诺**（GPL v2 §3 / GPL v3 §6）。最简单的做法是在 Release 页面附上 ffmpeg 的版本与源码地址。

如果将来想放宽本程序的许可证（例如改为 MIT），这一节就会变成真正的约束，届时的处理方式：

| 方案 | 说明 | 影响 |
|---|---|---|
| 随包附上 ffmpeg 源码 / 提供下载链接 | 最简单，满足 GPL v2 §3 | 安装包或下载页要多一个源码包 |
| 换 **LGPL** 构建的 ffmpeg（`--disable-gpl`，去掉 x264/x265） | 只需提供 ffmpeg 自身的源码与构建说明，不传染主程序 | 失去 `libx264` / `libx265` 软件编码，H.264/H.265 只能走 NVENC 或系统编码器 |
| 改用进程内 Media Foundation 编码 | 无 GPL 组件，可省掉随包的 ffmpeg.exe | 需要自己补齐 VP9 / ProRes / GIF / WebP 等格式矩阵 |

此外 H.264 / H.265 还涉及 **MPEG-LA 专利池**，商业分发通常需要评估（多数桌面录屏产品通过操作系统自带的编解码器规避）。

## 2. WebView2 Runtime（微软）

- 由 Microsoft Edge WebView2 提供，按微软的 **WebView2 Runtime 许可条款**分发。
- 安装包目前使用 Tauri 默认的 `downloadBootstrapper`（联网安装）。如果要在离线环境安装，应在 `tauri.conf.json` 里改为 `offlineInstaller`，并确认随包分发的体积与条款。

## 3. Rust / Tauri 依赖

均为宽松许可证（MIT / Apache-2.0 / BSD）。发布前建议生成一份完整的依赖声明：

```bat
cargo install cargo-about
cargo about generate about.hbs > THIRD_PARTY_RUST.md
```

## 4. 图标与字体

`rust/mc-app/icons/` 下的图标为本项目自有资源。若界面中使用了第三方字体或图标集，需在此处补登其许可证。

---

## 发布前检查清单

- [ ] 在 Release 页面注明 ffmpeg 版本与源码获取方式（GPL 义务）
- [ ] 若使用 LGPL 构建，确认导出格式矩阵仍然满足用户需求（H.264 是否只保留 NVENC）
- [ ] 生成 Rust 依赖的第三方声明
- [ ] 在安装包的 `licenseFile` 中引用本文件或 EULA
- [ ] 代码签名证书（EV）——未签名的可执行文件会被 SmartScreen 与部分安全软件拦截
