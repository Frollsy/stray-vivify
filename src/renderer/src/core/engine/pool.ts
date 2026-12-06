/**
 * DisplayPool —— 显示对象池
 *
 * 旧 `DrawerExtension.recreate()` 在窗口滑动时对进入窗口的音符 `new Sprite()`，
 * 离开窗口的 `destroy()`。这与 Viewport 数据无关，纯资源抖动。
 *
 * 这里做两件事：
 *   1. 键 → 显示对象 的绑定表，按帧 diff（键为音符对象身份，与旧实现一致）
 *   2. 离开的显示对象进 free list，下次进入时复用（只 reset，不重建）
 *
 * `created` 只统计真正的工厂调用次数，测试直接断言它在预热后不再增长。
 */

export interface PoolOptions<T extends { visible: boolean }> {
  create: () => T
  /** 复用时重置：纹理、尺寸、zIndex 等在这里改，不要 destroy */
  reset?: (item: T, key: object) => void
  /**
   * 移出绑定表时调用：宿主在这里把**真实的显示对象**藏起来。
   * 只依赖 item.visible 是不够的——显示对象往往是复合体（一个音符 = 头 + 长条身），
   * 池只知道这个复合体，藏不住里面的 sprite，跳转后就会出现"残留在画面上"。
   */
  release?: (item: T) => void
}

export class DisplayPool<T extends { visible: boolean }> {
  #create: () => T
  #reset: ((item: T, key: object) => void) | undefined
  #release: ((item: T) => void) | undefined
  #free: T[] = []
  #live = new Map<object, T>()
  #scratchKeys: object[] = []

  /** 工厂真实调用次数（性能断言的观测点） */
  created = 0
  /** 出池复用次数 */
  reused = 0
  /** 入池次数 */
  released = 0

  constructor(options: PoolOptions<T>) {
    this.#create = options.create
    this.#reset = options.reset
    this.#release = options.release
  }

  get liveCount(): number {
    return this.#live.size
  }

  get freeCount(): number {
    return this.#free.length
  }

  /** 总持有对象数 = live + free（不销毁则不会增长超过历史峰值） */
  get allocated(): number {
    return this.created
  }

  get(key: object): T | undefined {
    return this.#live.get(key)
  }

  /** 按当前帧的键集合绑定；返回本次真正新建的数量 */
  bind(keys: readonly object[], onBind?: (item: T, key: object) => void): number {
    const live = this.#live

    // 1) 回收：live 中有、本次 keys 中没有的
    if (live.size > 0) {
      this.#scratchKeys.length = 0
      for (const k of keys) this.#scratchKeys.push(k)
      const wanted = new Set<object>(this.#scratchKeys)
      for (const [key, item] of live) {
        if (!wanted.has(key)) {
          item.visible = false
          this.#release?.(item)
          live.delete(key)
          this.#free.push(item)
          this.released++
        }
      }
    }

    // 2) 绑定：本次 keys 中尚无显示对象的
    let fresh = 0
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]
      if (live.has(key)) continue
      let item = this.#free.pop()
      if (item) {
        this.reused++
      } else {
        item = this.#create()
        this.created++
        fresh++
      }
      item.visible = true
      this.#reset?.(item, key)
      live.set(key, item)
      onBind?.(item, key)
    }
    return fresh
  }

  /** 遍历当前存活的显示对象（帧内布局循环的唯一入口） */
  forEachLive(fn: (item: T, key: object) => void): void {
    this.#live.forEach((item, key) => fn(item, key))
  }

  /** 清空（切换谱面/销毁画布） */
  releaseAll(): void {
    this.#live.forEach((item) => {
      item.visible = false
      this.#release?.(item)
      this.#free.push(item)
      this.released++
    })
    this.#live.clear()
  }

  /** 彻底丢弃（真正 destroy 时调用，由宿主提供销毁回调） */
  dispose(destroy: (item: T) => void): void {
    this.releaseAll()
    for (const item of this.#free) destroy(item)
    this.#free.length = 0
    this.created = 0
    this.reused = 0
    this.released = 0
  }
}
