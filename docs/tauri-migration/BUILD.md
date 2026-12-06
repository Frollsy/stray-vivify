# 构建 stray/vivify 1.3.0（Tauri 迁移版）

外壳是 Tauri（Rust + 系统 WebView），渲染层是原来的 Pixi。
**Windows / macOS / Linux 用的是同一份源码**，只有第 0 步的原生依赖不同。

所有命令都在**仓库根目录**执行。

---

## 0. 通用准备

| 需要 | 版本 | 说明 |
|---|---|---|
| Node.js | ≥ 20 | `node -v` |
| pnpm | ≥ 9 | `corepack enable` 即可，版本由 `package.json` 的 `packageManager` 决定 |
| Rust | stable | `rustup` 安装；本仓库用 2021 edition |
| 系统 WebView | — | 见下面各自的"原生依赖" |

```bash
corepack enable
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y   # Windows 用 winget install Rustlang.Rustup
source "$HOME/.cargo/env"
```

### 原生依赖

**Windows**
```powershell
winget install --id Rustlang.Rustup -e --accept-package-agreements --accept-source-agreements
# 需要 MSVC 链接器 + Windows SDK（VS Build Tools 勾"使用 C++ 的桌面开发"）
# WebView2 运行时：Win10/11 自带；LTSC 需要单独装 Microsoft Edge WebView2 Runtime
```
目标三元组默认 `x86_64-pc-windows-msvc`。

**macOS**
```bash
xcode-select --install
```
`tauri.conf.json` 里 `bundle.active` 是 `false`，因此**不需要** `.icns` 图标、也不需要签名/公证，能编出可执行文件就能跑。

**Linux（Debian / Ubuntu 22.04+）**
```bash
sudo apt update
sudo apt install -y build-essential pkg-config libssl-dev \
  libgtk-3-dev libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev
```
> 必须是 **webkit2gtk-4.1**。Ubuntu 20.04 只有 4.0，Tauri v2 编不过，需要升级系统或换 22.04+。
> Fedora：`sudo dnf install gtk3-devel webkit2gtk4.1-devel librsvg2-devel openssl-devel`
> Arch：`sudo pacman -S base-devel gtk3 webkit2gtk-4.1 librsvg`

---

## 1. 装依赖

```bash
pnpm install
```

想少下 100 多 MB（Electron 运行时不参与构建）：

```bash
pnpm install --ignore-scripts
```

## 2. 构建前端

```bash
pnpm run build
```

产物在 `out/renderer/`。

> **这一步和下一步必须连在一起做。** Tauri 会把 `out/renderer` 在编译期嵌进二进制，
> 只跑 `pnpm run build` 而不重新 `cargo build`，程序里看到的还是旧前端。

## 3. 构建外壳

```bash
cd src-tauri
cargo build --release
```

第一次编译 400+ crate，10 分钟左右；之后增量几秒。
产物：

| 平台 | 路径 |
|---|---|
| Windows | `src-tauri/target/release/stray-vivify.exe` |
| macOS | `src-tauri/target/release/stray-vivify` |
| Linux | `src-tauri/target/release/stray-vivify` |

## 4. 放数据并运行

程序按**可执行文件同级目录**找 `charts/`、`skin/`、`external/`：

```bash
# macOS / Linux
cp -R ../charts ../skin ../external src-tauri/target/release/
cd src-tauri/target/release && ./stray-vivify
```

```powershell
# Windows
Copy-Item ..\charts,..\skin,..\external src-tauri\target\release\ -Recurse
cd ..\.. ; .\src-tauri\target\release\stray-vivify.exe
```

第一次启动稍慢（初始化 WebView）。

---

## 5. 三平台共同的注意事项

* **资源走本机回环 `127.0.0.1:37653`**。自定义 `stray:` 协议在 WebView2/WKWebView 上的拦截都不可靠，
  所以 Rust 侧起了一个只读本地文件服务（支持 Range/CORS）。**端口被占 → 贴图和音频会加载失败。**
* **窗口按钮字体**：应用自绘的窗口按钮用 `Webdings`。macOS / Linux 没有该字体，会显示成方块——
  纯外观问题，这一版还带着系统标题栏，用系统按钮即可。
* **自动保存是开的**，拿唯一的谱面副本测试前先备份。
* 没有签名/公证/打包安装器（`bundle.active=false`）。

## 6. 这一版还没做的功能

导入导出（vsb / vsp / osz / mcz）、备份恢复、皮肤切换、外部 mod、无边框窗口、试玩全屏。
所以 `charts/` 里带的是几张可直接打开的谱面（作者不公开的那张已剔除）。

## 7. 想核对改动

`patches-1.3.0/` 是完整改动集，按文件名顺序应用即可复现：

```
0000-stage0-all.patch        阶段 0 全量（Electron 侧性能重构）
0001…0011                    逐文件拆分版（按序应用）
0013-tauri-r1.patch          Tauri 骨架 + 平台适配层
0014-stray-protocol.patch    资源协议（回环服务）
0015-pool-release.patch      修复拖动时间轴后音符残留
0016-save-and-meta.patch     保存谱面 / 列表元数据
```

`docs/` 里有每一步的设计与实测数据。
