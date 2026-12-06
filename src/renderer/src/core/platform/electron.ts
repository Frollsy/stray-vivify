import type { PlatformBridge } from './types'

/** Electron 实现：薄封装 ipcRenderer，行为与 0001 之前的直连完全一致 */
export const electron_bridge: PlatformBridge = {
  kind: 'electron',

  invoke(channel, arg) {
    return window.electron.ipcRenderer.invoke(channel, arg) as Promise<unknown>
  },

  send(channel, arg) {
    window.electron.ipcRenderer.send(channel, arg)
  },

  on(channel, handler) {
    // ipcRenderer 的监听器第一个参数是 IpcRendererEvent，业务只关心 payload
    const listener = (_e: unknown, arg: unknown) => handler(arg)
    // @electron-toolkit/preload 的 on() 直接返回取消函数
    return window.electron.ipcRenderer.on(channel, listener)
  },

  get_path_for_file(file) {
    return window.api.get_path_for_file(file)
  }
}
