#!/usr/bin/env bash
# stray/vivify 1.3.0 (Tauri) —— Linux 一键构建
# 用法： bash build-linux.sh
set -euo pipefail
cd "$(dirname "$0")"

say() { printf '\033[1;36m[build]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[错误]\033[0m %s\n' "$*" >&2; exit 1; }

say "检查工具链"
command -v node  >/dev/null 2>&1 || die "缺少 node（需要 ≥ 22.13）"
command -v pnpm  >/dev/null 2>&1 || die "缺少 pnpm（npm install -g pnpm@11）"
command -v cargo >/dev/null 2>&1 || die "缺少 cargo（https://rustup.rs）"

node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 13) ? 0 : 1)' \
  || die "Node 版本过低：$(node -v)（需要 ≥ 22.13）"

say "检查系统库"
if command -v pkg-config >/dev/null 2>&1; then
  pkg-config --exists webkit2gtk-4.1 || die "缺少 webkit2gtk-4.1 开发包：
  Debian/Ubuntu: sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev
  Fedora:        sudo dnf install webkit2gtk4.1-devel gtk3-devel librsvg2-devel
  Arch:          sudo pacman -S webkit2gtk-4.1 gtk3 librsvg"
  pkg-config --exists gtk+-3.0 || die "缺少 gtk+-3.0 开发包"
else
  die "缺少 pkg-config（build-essential / gcc-c++ / base-devel 里）"
fi

say "安装 JS 依赖（跳过 Electron 运行时下载，构建用不到）"
pnpm install --frozen-lockfile --ignore-scripts

say "构建前端 → out/renderer"
pnpm run build

say "编译 Rust 外壳（首次约 10 分钟）"
cargo build --release --locked --manifest-path src-tauri/Cargo.toml

OUT=src-tauri/target/release
say "复制资源到产物目录"
mkdir -p "$OUT"
for d in charts skin external; do
  [ -d "$d" ] && cp -R "$d" "$OUT/" || true
done
[ -f src-tauri/icons/icon.png ] && cp src-tauri/icons/icon.png "$OUT/" || true

printf '\n\033[1;32m构建完成\033[0m\n'
printf '  可执行文件: %s/stray-vivify\n' "$OUT"
printf '  运行:       cd %s && ./stray-vivify\n\n' "$OUT"
printf '提示: 资源服务占用 127.0.0.1:37653，被占用会导致贴图/音频加载失败。\n'
