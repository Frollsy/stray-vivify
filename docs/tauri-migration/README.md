# Tauri 迁移分支

这个 fork 把外壳从 Electron 换成了 **Tauri v2**（Rust + 系统 WebView），渲染层仍是原来的
Pixi，同时把绘制链路接到了一个新的、按帧驱动的引擎上。

> 构建步骤见 [`BUILD.md`](./BUILD.md)（Windows / macOS / Linux 同一套源码，只有原生依赖不同）。

## 为什么要换

原来的渲染链路每帧都要做全表扫描、每次重建都 `destroy()`/`new Sprite()`，
在 27 万音符的谱面上稳态要 5–6 ms/帧、拖时间轴时能到 30 ms+。这个分支做了三件事：

1. **可见集**：引擎维护一个单调窗口（`VisibleWindow`），只在越界时重建，重建时二分取区间；
   `update_t` 的网格线也改成二分切片，不再 filter 整曲。
2. **显示对象池化**：音符的 sprite 复用，不再每帧销毁新建。
3. **壳层**：Tauri 的进程模型比 Electron 轻，且不需要随包分发一份 Chromium。

## 关键改动

| 位置 | 内容 |
|---|---|
| `src/renderer/src/core/engine/` | 引擎：`NoteStore`（分块 + 二分）、`VisibleWindow`、`DisplayPool`、`AudioClock`、`Scene` |
| `src/renderer/src/core/platform/` | 宿主抽象：Electron / Tauri 两套实现，运行时探测；渲染层不再直接碰 `ipcRenderer` |
| `src-tauri/` | 壳：单实例、关闭握手（先存盘再退）、窗口命令、保存/读取谱面 |
| `src-tauri/src/protocol.rs` | 资源服务：`127.0.0.1:37653` 提供 skin / 音频 / 封面，支持 Range |

## 资源为什么要走回环

`stray://` 这样的自定义协议在各平台 WebView 上拦截都不可靠（Windows 的 WebView2 实测
handler 根本不会被调用），而且项目的 CSP 里没有 `connect-src`，`fetch` 会被拦。
所以 Rust 侧起了一个只读的本地文件服务，前端把 `stray:` 前缀统一改写成
`http://127.0.0.1:37653/`。代价是占一个端口；换来的是 Range 和 CORS 完全可控。

## 目前还没有的

曲目列表支持导入音频、OSZ 和 SVC，编辑器支持导入 VSB。
VSP / MCZ 导入、导出、备份恢复、皮肤切换、外部 mod、无边框窗口、试玩全屏仍待迁移。

## 已知小问题

* 应用自绘的窗口按钮用 `Webdings` 字体，macOS / Linux 上没有，会显示成方块（纯外观）。
  这一版用的是系统标题栏，用系统按钮即可。
* 前端产物是在 `cargo build` 时嵌进二进制的：改完前端不重新 `cargo build` 看到的是旧界面。
