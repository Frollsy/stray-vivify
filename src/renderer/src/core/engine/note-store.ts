/**
 * NoteStore —— 谱面音符的唯一真源
 *
 * 取代旧 `Chart_diff` 的职责中"数据"那一半：
 *   1. 有序容器      → ChunkedSorted（区间遍历 O(log n + k)）
 *   2. 身份/查重索引 → Map<key, Note>（取代 `utils.is_equal` 的 O(n) 递归深比较）
 *   3. 统计缓存      → counts 懒计算 + 变更失效（取代每秒一次的全表 update_diff_counts）
 *   4. 最长长条追踪  → maxHoldLen（用于反向补扫出可视区外仍在画面的长条）
 *
 * 所有"写"操作返回结构化的结果，不抛异常，方便上层做撤销/提示。
 * 引擎层不发事件、不读 Vue、不碰 DOM。
 */

import { ChunkedSorted } from './chunked-notes'

/** 与 @preload/chart-types 对齐的宽松音符类型 */
export interface Note {
  time: number
  lane: number
  width: number
  /** 1 = 炸弹，2 = S 音符（仅普通音符有） */
  snm?: number
  /** 长条时长；有 len 即为 hold */
  len?: number
  /** 时间组 id（1..99）；宿主用它做按组隐藏 */
  group?: number
}

export type NoteKind = 'chip' | 'bumper' | 's' | 'hold' | 'hold_bumper' | 'bomb'

export interface NoteCounts {
  chip: number
  bumper: number
  s: number
  hold: number
  hold_bumper: number
  bomb: number
  /** 旧版语义：total = notes.length + hold（长条头部计两次） */
  total: number
  total1: number
  /** 最长长条的 len，反向补扫用 */
  max_hold_len: number
}

export type AddResult =
  | { ok: true; note: Note }
  | { ok: false; reason: 'duplicate' | 'invalid_time' }

export interface StoreOptions {
  chunkSize?: number
  /** 插入时若与同 time 已有音符的差值 <= 该值，则吸附（旧 add_note 的 nearest 行为）；0 = 关闭 */
  snapWindow?: number
}

const KEY_SEP = '\u0001'

function noteKey(n: Note): string {
  return (
    n.time +
    KEY_SEP +
    n.lane +
    KEY_SEP +
    n.width +
    KEY_SEP +
    (n.snm ?? '') +
    KEY_SEP +
    (n.len ?? '')
  )
}

export function kindOf(n: Note): NoteKind {
  if (n.len !== undefined) return n.width === 1 ? 'hold' : 'hold_bumper'
  if (n.snm === 1) return 'bomb'
  if (n.snm === 2) return 's'
  return n.width === 1 ? 'chip' : 'bumper'
}

export function sameNote(a: Note, b: Note): boolean {
  return noteKey(a) === noteKey(b)
}

export class NoteStore {
  readonly chunkSize: number
  snapWindow: number

  #list: ChunkedSorted<Note>
  #counts: NoteCounts | null = null
  #maxHoldLen = 0
  /** 区间查询结果缓冲：可复用，避免每帧分配 */
  #scratch: Note[] = []

  constructor(notes: readonly Note[] = [], options: StoreOptions = {}) {
    this.chunkSize = options.chunkSize ?? 256
    this.snapWindow = options.snapWindow ?? 0
    this.#list = new ChunkedSorted<Note>(this.chunkSize)
    this.replaceAll(notes)
  }

  get size(): number {
    return this.#list.size
  }

  get maxHoldLen(): number {
    return this.#maxHoldLen
  }

  /** 变更代数：上层据此判断是否需要重建精灵 */
  #generation = 0
  get generation(): number {
    return this.#generation
  }

  #bump(): void {
    this.#counts = null
    this.#generation++
  }

  /** 全量替换（读取谱面 / 导入）。输入无需有序。 */
  replaceAll(notes: readonly Note[]): void {
    this.#list.clear()
    this.#maxHoldLen = 0
    const sorted = notes.slice().sort((a, b) => a.time - b.time)
    // 输入已按 time 排序，结构相同的重复项必然相邻 —— 只跟上一个比即可，O(n)
    let prev: Note | null = null
    for (let i = 0; i < sorted.length; i++) {
      const n = sorted[i]
      if (prev !== null && sameNote(prev, n)) continue
      this.#list.insert(n)
      prev = n
      if (n.len !== undefined && n.len > this.#maxHoldLen) this.#maxHoldLen = n.len
    }
    this.#bump()
  }

  /**
   * 按结构在「同 time 邻域」里找元素；找不到返回 null。
   * 用二分定位 + 局部扫描替代全表扫描，也不需要额外维护一张 key→note 的哈希表
   * （27 万音符的谱面里，那张表本身就是几十 MB 的额外内存）。
   */
  #find(note: Note): Note | null {
    const time = Math.floor(note.time)
    let hit: Note | null = null
    this.#list.forEachRange(time, time, (other) => {
      if (hit) return
      if (sameNote(other, note)) hit = other
    })
    return hit
  }

  /**
   * 添加音符。返回吸附/规范化后的音符对象（可能会建新对象）。
   * - time 向下取整（与旧 `add_note` 一致）
   * - 同 time 吸附（snapWindow > 0 时，对齐到已存在的最近 time，与旧行为一致）
   * - key 重复则拒绝
   */
  add(input: Note): AddResult {
    const time = Math.floor(input.time)
    if (!Number.isFinite(time)) return { ok: false, reason: 'invalid_time' }

    let note: Note = input.time === time ? input : { ...input, time }

    if (this.snapWindow > 0 && this.#list.size > 0) {
      let nearestTime: number | null = null
      let best = Infinity
      this.#list.forEachRange(time - this.snapWindow, time + this.snapWindow, (other) => {
        const d = Math.abs(other.time - time)
        if (d <= this.snapWindow && d < best) {
          best = d
          nearestTime = other.time
        }
      })
      if (nearestTime !== null && nearestTime !== time) note = { ...note, time: nearestTime }
    }

    if (this.#find(note) !== null) return { ok: false, reason: 'duplicate' }

    this.#list.insert(note)
    if (note.len !== undefined && note.len > this.#maxHoldLen) this.#maxHoldLen = note.len
    this.#bump()
    return { ok: true, note }
  }

  addMany(notes: readonly Note[]): { added: Note[]; rejected: number } {
    const added: Note[] = []
    let rejected = 0
    for (let i = 0; i < notes.length; i++) {
      const r = this.add(notes[i])
      if (r.ok) added.push(r.note)
      else rejected++
    }
    return { added, rejected }
  }

  has(note: Note): boolean {
    return this.#find(note) !== null
  }

  /** 按身份或结构删除；成功返回被删对象 */
  remove(note: Note): Note | null {
    const stored = this.#find(note)
    if (!stored) return null
    this.#list.remove(stored)
    this.#bump()
    return stored
  }

  removeMany(notes: readonly Note[]): Note[] {
    const removed: Note[] = []
    for (let i = 0; i < notes.length; i++) {
      const r = this.remove(notes[i])
      if (r) removed.push(r)
    }
    return removed
  }

  /**
   * 移动（拖拽）。旧实现是 remove + add 两趟 O(n) 深比较；
   * 这里是一次 Map 操作 + 一次块内插入。
   */
  move(note: Note, patch: { time?: number; lane?: number }): AddResult {
    const stored = this.#find(note)
    if (!stored) return { ok: false, reason: 'invalid_time' }
    const next: Note = {
      ...stored,
      time: Math.floor(patch.time ?? stored.time),
      lane: patch.lane ?? stored.lane
    }
    this.#list.remove(stored)
    this.#bump()
    const r = this.add(next)
    if (!r.ok) {
      // 回滚到原位，保证不变式
      this.#list.insert(stored)
      this.#bump()
      return r
    }
    return r
  }

  /**
   * 视口可见集：命中 [t0, t1] 内的音符，并额外补上在区间左侧仍未结束的长条。
   * 补扫范围为 [t0 - maxHoldLen, t0)，因此代价与"最长长条"相关，而不是与全表相关。
   * out 由调用方复用；返回 out。
   */
  collectVisible(t0: number, t1: number, out: Note[] = this.#scratch): Note[] {
    out.length = 0
    const holdFrom = t0 - this.#maxHoldLen
    if (this.#maxHoldLen > 0 && holdFrom < t0) {
      this.#list.forEachRange(holdFrom, t0, (n) => {
        if (n.len !== undefined && n.time < t0 && n.time + n.len > t0) out[out.length] = n
      })
    }
    this.#list.forEachRange(t0, t1, (n) => {
      out[out.length] = n
    })
    return out
  }

  /** 区间内的普通音符计数（不含长条补扫），用于密度等即时统计 */
  countRange(t0: number, t1: number): number {
    let n = 0
    this.#list.forEachRange(t0, t1, () => {
      n++
    })
    return n
  }

  /** 时间轴上最近的音符（吸附/查询用），带方向偏好 */
  nearest(time: number, options: { bias?: 'before' | 'after' | 'any' } = {}): Note | null {
    const bias = options.bias ?? 'any'
    const { before, after } = this.#list.neighbors(time)
    if (after && after.time === time) return after
    if (bias === 'before') return before ?? after
    if (bias === 'after') return after ?? before
    if (!before) return after
    if (!after) return before
    return time - before.time <= after.time - time ? before : after
  }

  /** 区间内的原始容器遍历（给需要自行过滤的调用方，如命中判定） */
  forEachRange(t0: number, t1: number, fn: (note: Note) => void): number {
    return this.#list.forEachRange(t0, t1, fn)
  }

  /** 结构统计（懒计算，变更后失效） */
  counts(): NoteCounts {
    if (this.#counts) return this.#counts
    const c: NoteCounts = {
      chip: 0,
      bumper: 0,
      s: 0,
      hold: 0,
      hold_bumper: 0,
      bomb: 0,
      total: 0,
      total1: 0,
      max_hold_len: this.#maxHoldLen
    }
    this.#list.forEachRange(-Infinity, Infinity, (n) => {
      switch (kindOf(n)) {
        case 'bomb':
          c.bomb++
          break
        case 's':
          c.s++
          c.bumper++
          break
        case 'hold':
          c.hold++
          break
        case 'hold_bumper':
          c.hold_bumper++
          break
        case 'chip':
          c.chip++
          break
        case 'bumper':
          c.bumper++
          break
      }
    })
    c.total1 = this.#list.size
    c.total = this.#list.size + c.hold
    this.#counts = c
    return c
  }

  /** 导出为数组（保存/导出/单测对拍） */
  toArray(out: Note[] = []): Note[] {
    return this.#list.toArray(out)
  }

  assertInvariants(): void {
    this.#list.assertInvariants()
    const arr = this.#list.toArray()
    for (let i = 0; i < arr.length; i++) {
      if (this.#find(arr[i]) !== arr[i]) throw new Error(`第 ${i} 项查不回来`)
    }
  }
}
