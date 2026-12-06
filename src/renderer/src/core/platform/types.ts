/**
 * 平台桥 —— 渲染层唯一允许碰「宿主」的地方
 *
 * 现状：Electron（ipcRenderer）与 Tauri（invoke/event）两套实现；
 * 迁移期两套并存，按运行时探测选择，业务代码只依赖这个接口。
 *
 * 约定：
 *   - channel 一律用 Electron 时代的 kebab-case（`get-conf`），
 *     Tauri 实现内部映射成 snake_case 命令名，调用点不需要改。
 *   - `invoke` 的第二个参数就是 Electron 的单个 arg 对象，也是 Tauri 的 args。
 */

export type PlatformKind = 'electron' | 'tauri'

export interface PlatformBridge {
  readonly kind: PlatformKind
  invoke(channel: string, arg?: unknown): Promise<unknown>
  /** 单向消息（窗口控制、回执等），不等返回值 */
  send(channel: string, arg?: unknown): void
  /** 订阅宿主 → 渲染层的事件；返回取消订阅函数 */
  on(channel: string, handler: (arg: unknown) => void): () => void
  /**
   * 宿主层的文件拖放（Tauri 会拦截原生拖放，DOM 的 drop 事件拿不到真实路径）。
   * Electron 下不实现——那边继续用 DOM drop + get_path_for_file。
   */
  on_file_drop?(handler: (paths: string[]) => void): () => void
  /** Electron 专有：拿到拖入文件的绝对路径（Tauri 走事件里的 path，不需要它） */
  get_path_for_file?(file: File): string
}
