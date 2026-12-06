/**
 * 平台选择：运行时探测，默认回落到 Electron（当前主发布形态）。
 *
 * 探测依据：
 *   - Tauri v2 会注入 `window.__TAURI_INTERNALS__`
 *   - Electron 由 preload 注入 `window.electron`
 */

import { electron_bridge } from './electron'
import { tauri_bridge } from './tauri'
import type { PlatformBridge, PlatformKind } from './types'

function detect(): PlatformKind {
  const g = globalThis as unknown as Record<string, unknown>
  if (g.__TAURI_INTERNALS__ || g.__TAURI__) return 'tauri'
  return 'electron'
}

export const platform: PlatformBridge = detect() === 'tauri' ? tauri_bridge : electron_bridge

/**
 * `window-max-state` 在 Electron 侧由 main/index.ts 直接 handle（不在 ipc.ts 的类型表里），
 * 所以这里给它一个显式签名，避免调用点用裸字符串绕过类型。
 */
export function get_window_max_state(): Promise<boolean> {
  return platform.invoke('window-max-state') as Promise<boolean>
}

/**
 * `stray:` 资源 URL 的平台改写。
 *
 * Electron 自定义协议能直接吃 `stray:/x`；WebView2 不拦截自定义 scheme，
 * Tauri 把同名协议挂在 `http://stray.localhost/` 上，所以这里统一改写。
 * 注意源串里斜杠数量并不统一（`stray:/x`、`stray://x`、`stray:///x` 都有），
 * 这里全部归一化成同一条路径。
 */
export function asset(url: string): string {
  if (platform.kind !== 'tauri') return url
  // 用回环资源服务：WebView2 不拦截自定义 scheme（实测 handler 零调用），
  // Rust 侧在 127.0.0.1:37653 起了静态服务（支持 Range/CORS）
  return `http://127.0.0.1:37653/${url.replace(/^stray:\/*/i, '')}`
}

export type { PlatformBridge, PlatformKind }
