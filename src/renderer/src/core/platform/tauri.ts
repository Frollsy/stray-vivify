/**
 * Tauri 实现
 *
 * 两处语义差异在这里抹平，业务代码不需要知道：
 *   1. 通道名：`get-conf` → `get_conf`（Rust 侧命令是函数名，snake_case）
 *   2. send：Tauri 没有「单向消息」概念，用 invoke 发出去、忽略返回值；
 *      宿主 → 渲染层的事件用 listen（Rust 侧 `window.emit`）
 */

import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import type { PlatformBridge } from './types'

const to_command = (channel: string): string => channel.replace(/-/g, '_')

export const tauri_bridge: PlatformBridge = {
  kind: 'tauri',

  invoke(channel, arg) {
    const cmd = to_command(channel)
    return (arg === undefined ? invoke(cmd) : invoke(cmd, arg as Record<string, unknown>)) as Promise<unknown>
  },

  send(channel, arg) {
    // 没有回执需求，但也不能让异常静默吞掉：只打印，不抛
    const cmd = to_command(channel)
    void (arg === undefined ? invoke(cmd) : invoke(cmd, arg as Record<string, unknown>)).catch((e) => {
      console.warn(`[tauri] send('${channel}') 失败：`, e)
    })
  },

  on(channel, handler) {
    let unlisten: (() => void) | null = null
    let disposed = false

    void listen(channel, (e) => {
      if (!disposed) handler(e.payload)
    }).then((fn) => {
      if (disposed) fn()
      else unlisten = fn
    })

    return () => {
      disposed = true
      unlisten?.()
      unlisten = null
    }
  },

  on_file_drop(handler) {
    let unlisten: (() => void) | null = null
    let disposed = false

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (disposed) return
        if (event.payload.type === 'drop') handler(event.payload.paths)
      })
      .then((fn) => {
        if (disposed) fn()
        else unlisten = fn
      })

    return () => {
      disposed = true
      unlisten?.()
      unlisten = null
    }
  }
}
