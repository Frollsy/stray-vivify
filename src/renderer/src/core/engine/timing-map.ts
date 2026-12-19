/**
 * TimingMap —— BPM / 拍号序列（等价于旧 `Chart_diff.timing` 的查询那半边）
 *
 * 两项改造：
 *   1. `findLast(t => t.time <= time)`（每次 O(t)）→ 二分 + 上次游标（O(log t)，命中邻域 O(1)）
 *   2. 小节线/拍号线/ticks 从"整曲预生成数组 + 每帧 filter"改为"按需生成当前窗口"
 *      （旧 `update_bar_section_list` / `update_beat_line_list` 都是整曲生成）
 */

// 允许自定义高分音，但不能把旧配置中的超大整数传给滑条或网格循环。
export const MAX_METER = 256
export function validMeter(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= MAX_METER
}

export interface Timing {
  time: number
  bpm: number
  /** 每小节拍数 */
  num: number
  /** 拍号分母 */
  den: number
}

export interface BeatLine {
  time: number
  /** 1 = 最粗（整小节），越大越细 */
  level: number
}

/** 与旧 update_beat_line_list 的 to_level 保持一致 */
const SNAP_DIVISORS = [1, 4, 8, 16, 32, 48, 64]

export function beatLevel(beatIndex: number, meter: number): number {
  const mod = SNAP_DIVISORS.filter((snap) => snap <= meter)
  for (let i = 0; i < mod.length; i++) {
    const snap = mod[i]
    if (beatIndex % (meter / snap) === 0) return i + 1
  }
  return mod.length + 1
}

export class TimingMap {
  readonly #items: Timing[]

  constructor(items: readonly Timing[]) {
    if (items.length === 0) throw new RangeError('TimingMap 至少需要一个 timing')
    this.#items = items.slice().sort((a, b) => a.time - b.time)
  }

  get length(): number {
    return this.#items.length
  }

  get items(): readonly Timing[] {
    return this.#items
  }

  /** 最后一个 time <= t 的段下标（与 findLast 语义一致） */
  indexAt(time: number): number {
    const items = this.#items
    if (time <= items[0].time) return 0
    let lo = 0
    let hi = items.length - 1
    let ans = 0
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      if (items[mid].time <= time) {
        ans = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    return ans
  }

  at(time: number): Timing {
    return this.#items[this.indexAt(time)]
  }

  /** 段结束时间；最后一段返回 fallback（通常是音频长度） */
  segmentEnd(index: number, fallback = Infinity): number {
    const next = this.#items[index + 1]
    return next ? next.time : fallback
  }

  /** 每拍毫秒数（旧：240 / (bpm * meter) * 1000） */
  beatMs(index: number, meter: number): number {
    return (240 / (this.#items[index].bpm * meter)) * 1000
  }

  /**
   * 吸附到 1/meter 拍的网格上（逐字复刻旧 `Chart_diff.nearest`，
   * 保留两次 Math.round 的行为，避免谱面时间出现 1ms 漂移）
   */
  snap(time: number, meter: number): number {
    const t = Math.max(0, time)
    const seg = this.at(t)
    const passed = t - seg.time
    const perBeat = (240 / (seg.bpm * meter)) * 1000
    return Math.round(Math.round(passed / perBeat) * perBeat + seg.time)
  }

  /**
   * 只生成 [t0, t1] 内的拍线。
   * 旧实现：整曲 push 进 beat_list，然后每帧 filter 一遍。
   */
  beatLinesInRange(t0: number, t1: number, meter: number, out: BeatLine[] = []): BeatLine[] {
    out.length = 0
    if (!validMeter(meter) || !Number.isFinite(t0) || !Number.isFinite(t1)) return out
    if (t1 < t0) {
      const s = t0
      t0 = t1
      t1 = s
    }
    for (let i = 0; i < this.#items.length; i++) {
      const seg = this.#items[i]
      const segEnd = this.segmentEnd(i)
      if (segEnd < t0) continue
      if (seg.time > t1) break
      const perBeat = this.beatMs(i, meter)
      if (!(perBeat > 0)) continue
      const from = Math.max(t0, seg.time)
      const to = Math.min(t1, segEnd)
      if (to < from) continue
      // 窗口上界是闭的，段末是开的（段末那一根交给下一段以 k=0 提供，避免重复）
      const firstK = Math.ceil((from - seg.time) / perBeat - 1e-9)
      const lastK = Math.floor((to - seg.time) / perBeat + 1e-9)
      // 极端 BPM 或时间戳也不能令 k++ 停滞或耗尽渲染进程内存。
      if (!Number.isSafeInteger(firstK) || !Number.isSafeInteger(lastK)) continue
      if (lastK - firstK + 1 > 8192 - out.length) continue
      for (let k = firstK; k <= lastK; k++) {
        const time = seg.time + k * perBeat
        if (time >= segEnd && segEnd !== Infinity) break
        if (time > t1 + 1e-9) break
        out[out.length] = { time, level: beatLevel(k, meter) }
      }
    }
    return out
  }

  /** 只生成 [t0, t1] 内的小节线（旧 update_bar_section_list 按需版） */
  barLinesInRange(t0: number, t1: number, out: number[] = []): number[] {
    out.length = 0
    for (let i = 0; i < this.#items.length; i++) {
      const seg = this.#items[i]
      const segEnd = this.segmentEnd(i)
      if (segEnd < t0) continue
      if (seg.time > t1) break
      const perBar = (60 / seg.bpm) * seg.num * 1000
      if (!(perBar > 0)) continue
      const from = Math.max(t0, seg.time)
      const to = Math.min(t1, segEnd)
      if (to < from) continue
      const firstK = Math.ceil((from - seg.time) / perBar - 1e-9)
      const lastK = Math.floor((to - seg.time) / perBar + 1e-9)
      for (let k = firstK; k <= lastK; k++) {
        const time = seg.time + k * perBar
        if (time >= segEnd && segEnd !== Infinity) break
        if (time > t1 + 1e-9) break
        out[out.length] = time
      }
    }
    return out
  }
}
