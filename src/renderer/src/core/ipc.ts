import { IpcHandlers } from '@preload/types'
import { notify } from '@renderer/core/misc/notify'
import { modal } from '@renderer/core/misc/modal'
import { Chart } from '@renderer/core/chart/chart'
import { platform } from '@renderer/core/platform'

/**
 * 渲染层的 IPC 入口。迁移到 Tauri 后仍然只有这一处出口：
 * 具体走 ipcRenderer 还是 tauri invoke，由 `@renderer/core/platform` 在启动时决定。
 */
export const Invoke = ((channel: string, arg?: unknown) =>
  platform.invoke(channel, arg)) as unknown as IpcHandlers.invoke.invoke

/** 单向消息：不需要返回值，也拿不到（Tauri 下是 fire-and-forget 的 invoke） */
export const Send = ((channel: string, arg?: unknown) => {
  platform.send(channel, arg)
  return Promise.resolve(undefined)
}) as unknown as IpcHandlers.send.send

const Handler: IpcHandlers.send.handler = {
  'notify-normal': function (_, arg) {
    notify.normal(arg.msg, arg.dur)
  },
  'ask-id': async function (_, { ids, def }) {
    const id = (await modal.AskIdModal.show({ all: ids, def: def })) as undefined | string
    platform.send('return-id', id)
    if (id) return id
    else return 0
  },
  'notify-error': function (_, { msg, dur }) {
    notify.error(msg, dur)
  },
  'im-closing': async () => {
    if (Chart.current) await Chart.current.save()
    platform.send('can-close')
  }
}

export function load_ipc_handlers() {
  const keys = Object.keys(Handler) as (keyof IpcHandlers.send.handler)[]
  for (const key of keys) {
    platform.on(key, (arg) => {
      // 宿主事件对象在两种平台下形状不同，业务 handler 只用 payload
      ;(Handler[key] as (e: unknown, a: unknown) => unknown)(null, arg)
    })
  }
}
