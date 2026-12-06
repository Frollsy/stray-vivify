/**
 * VisibleWindow —— 由"画布像素"反解"谱面时间范围"
 *
 * 对应奇谱发生器「Note 渲染范围计算」的**思想**（先反解渲染时间范围，再只遍历范围内），
 * 但不需要它的**实现**（判定线法向量切圆 / Y 偏移桶 / FloorPosition 反查）——
 * vivid/stasis 的谱面没有事件层级和判定线变换，时间是屏幕 Y 的线性函数：
 *
 *   y = H - (t - current - offset1) * mul - 80 - baseHeight
 *   ⇒ t = current + offset1 + (H - 80 - baseHeight - y) / mul
 *
 * 取 y = viewportHeight（底）与 y = 0（顶）就得到可视时间范围，
 * 再加 overscan 取代旧代码里 `pooling.ahead: 5000` 的粗暴预取。
 */

export interface ViewportParams {
  /** 画布可见高度（px），通常 = 窗口内容高度 */
  viewportHeight: number
  /** 画布总高度（px），旧实现是 screen.height */
  canvasHeight: number
  /** px per ms */
  mul: number
  /** 全局时间偏移（ms） */
  offset1: number
  /** 音符基准高度（px） */
  baseHeight: number
  /** 当前播放/编辑时间（ms） */
  currentTime: number
  /** 视口上方额外保留（ms），用于"提前出现"的预取 */
  overscanAhead?: number
  /** 视口下方额外保留（ms），用于长条尾巴 */
  overscanBehind?: number
}

/** 底部装饰条高度，与 drawer.ts 的 80 保持一致 */
export const BOTTOM_DECORATION = 80

const DEFAULTS = { overscanAhead: 200, overscanBehind: 200 }

/** 返回 [最早, 最晚]，升序 */
export function solveVisibleTimeRange(p: ViewportParams): [number, number] {
  const ahead = p.overscanAhead ?? DEFAULTS.overscanAhead
  const behind = p.overscanBehind ?? DEFAULTS.overscanBehind
  const base = p.currentTime + p.offset1 + (p.canvasHeight - BOTTOM_DECORATION - p.baseHeight) / p.mul
  const tTop = base
  const tBottom = base - p.viewportHeight / p.mul
  if (tBottom > tTop) throw new RangeError(`视口反解异常: ${tBottom} > ${tTop}`)
  return [tBottom - behind, tTop + ahead]
}

/**
 * 滑窗守卫：只在时间轴"走出去"一定距离后才重建可见集。
 *
 * 旧实现两张极端牌：`ahead: 5000` + `interval: 2000` → 常驻元素多、每次抖动大。
 * 这里把两件事拆成两个参数：
 *   ahead  —— 重建时在上界之上额外保留多少 ms（决定"常驻元素数"）
 *   behind —— 下界之下保留多少（长条尾巴/回看）
 * 重建步长固定为 ahead / 2，因此：
 *   重建频率 = 1 / (ahead/2)
 *   常驻跨度 ≈ 视口跨度 + ahead + behind
 * 想让画面更平滑就调小 ahead（换更多次重建），想省重建次数就调大它——两者不再互相绑架。
 */
export class VisibleWindow {
  /** 上界之上保留的余量（ms） */
  ahead: number
  /** 下界之下保留的余量（ms） */
  behind: number
  /** 重建步长（ms）：可视上界距离窗口上界不足该值时重建。默认 ahead/2 */
  step: number

  #t0 = 0
  #t1 = 0
  #valid = false

  constructor(options: { ahead?: number; behind?: number; step?: number } = {}) {
    this.ahead = options.ahead ?? 1200
    this.behind = options.behind ?? 400
    this.step = options.step ?? this.ahead / 2
  }

  get range(): [number, number] {
    return [this.#t0, this.#t1]
  }

  get valid(): boolean {
    return this.#valid
  }

  invalidate(): void {
    this.#valid = false
  }

  /** 当前窗口跨度（ms）；供密度/统计使用 */
  get span(): number {
    return this.#valid ? this.#t1 - this.#t0 : 0
  }

  /** 重建阈值（ms）：可视上界距离窗口上界不足该值时重建 */
  get hysteresis(): number {
    return this.step
  }

  /**
   * 返回 null 表示"无需重建"；否则返回新窗口并记为当前窗口。
   * 判定基于"纯可视范围"，因此窗口上界里的预取量不会自己触发下一轮重建。
   */
  update(p: ViewportParams): [number, number] | null {
    const [v0, v1] = solveVisibleTimeRange({
      ...p,
      overscanAhead: 0,
      overscanBehind: 0
    })
    if (this.#valid) {
      // 窗口上界 = 建窗时的可视上界 + ahead；因此在可视上界推进 step 之后重建
      const hasRoom = v1 <= this.#t1 - this.ahead + this.step
      const notBehind = v0 >= this.#t0
      if (hasRoom && notBehind) return null
    }
    const next: [number, number] = [v0 - this.behind, v1 + this.ahead]
    this.#store(next)
    return next
  }

  #store(r: [number, number]): void {
    this.#t0 = r[0]
    this.#t1 = r[1]
    this.#valid = true
  }

  /** 强制替换（跳转、拖动进度条） */
  resetTo(range: [number, number]): void {
    this.#store(range)
  }
}
