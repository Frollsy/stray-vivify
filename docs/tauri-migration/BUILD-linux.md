# 在 Linux 上构建 / 运行 stray/vivify 1.3.0（Tauri 迁移版）

这份是给 Linux 的打包版：源码 + 一键脚本 + 桌面项。**没有预编译二进制**——
生成它需要在 Linux 上编译（Tauri 的 GTK/WebKitGTK 依赖没法从 Windows 交叉过来），
所以这里给的是「克隆下来就能编」的那套东西。

---

## 1. 装系统依赖

**Debian / Ubuntu 22.04 或更新**
```bash
sudo apt update
sudo apt install -y build-essential pkg-config libssl-dev \
  libgtk-3-dev libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev
```

> ⚠️ 必须是 **webkit2gtk-4.1**。Ubuntu 20.04 只有 4.0，Tauri v2 编不过，请升到 22.04+。
> 检查：`pkg-config --exists webkit2gtk-4.1 && echo ok`

**Fedora**
```bash
sudo dnf install gtk3-devel webkit2gtk4.1-devel librsvg2-devel openssl-devel \
  gcc gcc-c++ make pkgconf-pkg-config
```

**Arch**
```bash
sudo pacman -S base-devel gtk3 webkit2gtk-4.1 librsvg openssl
```

**openSUSE**
```bash
sudo zypper install gcc gcc-c++ make pkg-config libopenssl-devel gtk3-devel \
  webkit2gtk4.1-devel librsvg-devel
```

## 2. 装工具链

```bash
# Node ≥ 20
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
nvm install 20 && nvm use 20

# Rust
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
source "$HOME/.cargo/env"

# pnpm
corepack enable
```

## 3. 一键构建

```bash
bash build-linux.sh
```

脚本做的事：检查依赖 → `pnpm install --ignore-scripts` → `pnpm run build` → `cargo build --release`
→ 把 `charts/ skin/ external/` 复制到产物旁边。

如果不想用脚本，手动三步等价：

```bash
pnpm install --ignore-scripts
pnpm run build                              # 前端产物进 out/renderer
cargo build --release --manifest-path src-tauri/Cargo.toml
cp -R charts skin external src-tauri/target/release/
```

> **关键点**：前端产物是在 `cargo build` 时嵌进二进制的。改了前端只跑 `pnpm run build`
> 不重新 `cargo build`，程序里看到的还是旧界面。

## 4. 运行

```bash
cd src-tauri/target/release
./stray-vivify
```

程序按 **可执行文件同级目录** 找 `charts/`、`skin/`、`external/`。

想要桌面项（可选）：把整个 `target/release/` 拷到 `/opt/stray-vivify/`，
再把 `stray-vivify.desktop` 改好路径丢到 `~/.local/share/applications/`。

---

## 5. Linux 上要留意的

* **资源走本机回环 `127.0.0.1:37653`**（自定义 `stray:` 协议在各平台 WebView 上拦截不可靠）。
  端口被占 → 贴图和音频加载失败。`ss -ltnp | grep 37653` 可查。
* **Wayland**：Tauri 用 tao，原生支持 Wayland，但无边框/拖拽行为与 X11 有差异；
  这一版用的是系统标题栏，一般没问题。遇到诡异问题可以试 `GDK_BACKEND=x11 ./stray-vivify`。
* **窗口按钮字体**：应用自绘的按钮用 `Webdings`，Linux 上没有该字体会显示成方块——纯外观。
  想修可以在 `~/.config/fontconfig/` 里把 Webdings 映射到 `Wingdings` 或 `Symbola`。
* **沙箱/Flatpak**：如果在 Flatpak 里跑，需要允许网络命名空间访问（回环服务要用）。
* **音频**：走浏览器路径（WebAudio），没声音先检查 PipeWire/PulseAudio。

## 6. 这一版没做的功能

导入导出（vsb / vsp / osz / mcz）、备份恢复、皮肤切换、外部 mod、无边框窗口、试玩全屏。
所以 `charts/` 里带的是几张能直接打开的谱面（作者不公开的那张已剔除），
**暂时没法导入新谱**。

## 7. 想核对改动

`patches-1.3.0/` 是完整改动集，按文件名顺序 `git apply --binary` 即可复现；
`docs/` 里有每一步的设计与实测数据（含平台相关的坑）。
