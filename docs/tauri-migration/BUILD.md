# 构建 stray/vivify 1.3.1（Tauri 迁移版）

外壳是 Tauri（Rust + 系统 WebView），渲染层是原来的 Pixi。
**Windows / macOS / Linux 用的是同一份源码**，只有第 0 步的原生依赖不同。

所有命令都在**仓库根目录**执行。

---

## 0. 通用准备

| 需要 | 版本 | 说明 |
|---|---|---|
| Node.js | ≥ 22.13 | `node -v` |
| pnpm | 11 | `npm install -g pnpm@11` |
| Rust | stable | `rustup` 安装；本仓库用 2021 edition |
| 系统 WebView | — | 见下面各自的"原生依赖" |

```bash
npm install -g pnpm@11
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
pnpm install --frozen-lockfile
```

想少下 100 多 MB（Electron 运行时不参与构建）：

```bash
pnpm install --frozen-lockfile --ignore-scripts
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
cargo build --release --locked --manifest-path src-tauri/Cargo.toml
```

第一次编译 400+ crate，10 分钟左右；之后增量几秒。
产物：

| 平台 | 路径 |
|---|---|
| Windows | `src-tauri/target/release/stray-vivify.exe` |
| macOS | `src-tauri/target/release/stray-vivify` |
| Linux | `src-tauri/target/release/stray-vivify` |

## 4. 放数据并运行

程序按**可执行文件同级目录**找 `charts/`、`skin/`、`external/`。从 Git 克隆或使用 GitHub 自动生成的源码包时，请先从同版本发布包取出 `skin/`，并新建空的 `charts/` 目录。

```bash
# macOS / Linux
cp -R charts skin external src-tauri/target/release/
cd src-tauri/target/release && ./stray-vivify
```

```powershell
# Windows
Copy-Item charts,skin,external src-tauri\target\release\ -Recurse
.\src-tauri\target\release\stray-vivify.exe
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

## 6. 导入和已知限制

在曲目列表导入音频、OSZ 和 SVC。在编辑器里导入 VSB 会给当前曲目新增一个难度。
1.3.1 发布包的谱面列表初始为空。升级时先备份旧目录，解压到新目录后再复制原有的整个 `charts/` 目录。

支持导出 VSC 和打包 SVC / ZIP。VSP / MCZ 导入、备份恢复、皮肤切换、外部 mod、无边框窗口、试玩全屏仍待迁移。

## 7. 想核对改动

源码包已经包含全部改动。`patches-1.3.0/` 供从 1.3.0 基线重建时使用：

```
0000-stage0-all.patch        阶段 0 合并补丁（也可改用 0001–0010 拆分补丁）
0013-tauri-r1.patch          Tauri 骨架 + 平台适配层
0014-stray-protocol.patch    资源协议（回环服务）
0015-pool-release.patch      修复拖动时间轴后音符残留
0016-save-and-meta.patch     保存谱面 / 列表元数据
0017-import.patch           音频导入 / 原生拖放
0018-osz-svc.patch           OSZ / SVC 导入
0019-vsb-and-file-dialog.patch  VSB 导入 / 文件选择器
```

`docs/` 里有每一步的设计与实测数据。
