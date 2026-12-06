/**
 * ChunkedSorted —— 分块有序数组（跳跃数组在 JS/V8 下的等价形态）
 *
 * 为什么不是双向链表：
 *   V8 里链表节点是散落对象，每次遍历都是一次指针追踪 + 一次 cache miss；
 *   GPU 批处理、撤销栈、多选拖拽都需要按"稳定引用 + 连续区间"访问。
 *   分块有序数组 = 两级分度：块首时间表做外层尺子，块内定长数组做内层尺子。
 *
 * 复杂度（n = 元素数，B = chunkSize）：
 *   区间遍历 forEachRange : O(log(n/B) + k)   k = 命中元素数
 *   插入 insert           : O(B) 摊还（块满即分裂，无需搬移整表）
 *   按时间定位 lowerBound : O(log(n/B) + log B)
 *   按身份删除 remove     : O(log(n/B) + B)
 *   下标随机访问 at(i)     : O(n/B)  —— 仅用于 UI/导出，不进帧循环
 *
 * 与旧实现的关系：
 *   `notes.filter(isVisible)`（全表 O(n) 分配）→ `forEachRange(t0, t1, cb)`（零分配）
 *   `notes.findIndex(utils.is_equal)`（O(n) 递归深比较）→ NoteStore 的身份 Map（O(1)）
 */

export interface TimedItem {
  time: number
}

export interface Cursor {
  /** 块下标 */
  chunk: number
  /** 块内下标 */
  index: number
}

export const DEFAULT_CHUNK_SIZE = 256

function upperBoundInChunk<T extends TimedItem>(chunk: T[], time: number): number {
  let lo = 0
  let hi = chunk.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (chunk[mid].time <= time) lo = mid + 1
    else hi = mid
  }
  return lo
}

function lowerBoundInChunk<T extends TimedItem>(chunk: T[], time: number): number {
  let lo = 0
  let hi = chunk.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (chunk[mid].time < time) lo = mid + 1
    else hi = mid
  }
  return lo
}

export class ChunkedSorted<T extends TimedItem> {
  readonly chunkSize: number

  #chunks: T[][] = []
  #starts: number[] = []
  #size = 0

  constructor(chunkSize: number = DEFAULT_CHUNK_SIZE) {
    if (chunkSize < 8 || (chunkSize & (chunkSize - 1)) !== 0) {
      throw new RangeError(`chunkSize 必须是 >=8 的 2 的幂，收到 ${chunkSize}`)
    }
    this.chunkSize = chunkSize
  }

  get size(): number {
    return this.#size
  }

  get chunkCount(): number {
    return this.#chunks.length
  }

  isEmpty(): boolean {
    return this.#size === 0
  }

  /** 清空但保留块结构容量（批量替换时用） */
  clear(): void {
    this.#chunks.length = 0
    this.#starts.length = 0
    this.#size = 0
  }

  /**
   * 返回"可能包含 time 的块"下标：最后一个块首 <= time 的块；若全部块首都 > time 则 0。
   * 这是外层尺子的读取。
   */
  #chunkFor(time: number): number {
    const starts = this.#starts
    let lo = 0
    let hi = starts.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (starts[mid] <= time) lo = mid + 1
      else hi = mid
    }
    return lo === 0 ? 0 : lo - 1
  }

  /**
   * 第一个「末元素 >= t」的块。区间扫描与 lowerBound 必须从它开始：
   * #chunkFor 只保证块首 <= t，在同 time 音符跨块分布时会偏后（曾用 bug 用例抓到）。
   */
  #firstTouching(t: number): number {
    const chunks = this.#chunks
    let lo = 0
    let hi = chunks.length - 1
    let ans = chunks.length
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      const chunk = chunks[mid]
      if (chunk[chunk.length - 1].time >= t) {
        ans = mid
        hi = mid - 1
      } else {
        lo = mid + 1
      }
    }
    return ans
  }

  /** 插入一个元素（稳定：同 time 追加在既有元素之后）。返回块内位置。 */
  insert(item: T): Cursor {
    if (this.#size === 0) {
      this.#chunks.push([item])
      this.#starts.push(item.time)
      this.#size = 1
      return { chunk: 0, index: 0 }
    }

    const c = this.#chunkFor(item.time)
    const chunk = this.#chunks[c]
    const index = upperBoundInChunk(chunk, item.time)
    chunk.splice(index, 0, item)
    this.#size++
    if (index === 0) this.#starts[c] = item.time
    if (chunk.length > this.chunkSize * 2) this.#split(c)
    return { chunk: c, index }
  }

  #split(c: number): void {
    const chunk = this.#chunks[c]
    const mid = chunk.length >>> 1
    const right = chunk.splice(mid)
    this.#chunks.splice(c + 1, 0, right)
    this.#starts.splice(c + 1, 0, right[0].time)
  }

  /** 按身份删除；找不到返回 null */
  remove(item: T): Cursor | null {
    const hit = this.#locate(item)
    if (!hit) return null
    this.removeAt(hit.chunk, hit.index)
    return hit
  }

  #locate(item: T): Cursor | null {
    if (this.#size === 0) return null
    const c = this.#chunkFor(item.time)
    const from = Math.max(0, c - 1)
    const to = Math.min(this.#chunks.length - 1, c + 1)
    for (let k = from; k <= to; k++) {
      const i = this.#chunks[k].indexOf(item)
      if (i >= 0) return { chunk: k, index: i }
    }
    // 同 time 的元素可能因分裂落在相邻块更远处：线性兜底（极少触发）
    for (let k = 0; k < this.#chunks.length; k++) {
      if (k >= from && k <= to) continue
      const i = this.#chunks[k].indexOf(item)
      if (i >= 0) return { chunk: k, index: i }
    }
    return null
  }

  removeAt(chunkIndex: number, index: number): void {
    const chunk = this.#chunks[chunkIndex]
    if (!chunk || index < 0 || index >= chunk.length) {
      throw new RangeError(`removeAt 越界 (${chunkIndex}, ${index})`)
    }
    chunk.splice(index, 1)
    this.#size--

    if (chunk.length === 0) {
      this.#chunks.splice(chunkIndex, 1)
      this.#starts.splice(chunkIndex, 1)
      return
    }
    if (index === 0) this.#starts[chunkIndex] = chunk[0].time
    if (chunk.length < (this.chunkSize >>> 2) && this.#chunks.length > 1) {
      this.#mergeIntoNeighbor(chunkIndex)
    }
  }

  #mergeIntoNeighbor(c: number): void {
    const left = c > 0 ? c - 1 : c
    const right = left + 1
    if (right >= this.#chunks.length) return
    const a = this.#chunks[left]
    const b = this.#chunks[right]
    if (a.length + b.length > this.chunkSize * 2) return
    for (let i = 0; i < b.length; i++) a.push(b[i])
    this.#chunks.splice(right, 1)
    this.#starts.splice(right, 1)
  }

  /** 首个 item.time >= time 的游标；全部小于则返回末块尾部 */
  lowerBound(time: number): Cursor {
    if (this.#size === 0) return { chunk: 0, index: 0 }
    const c = this.#firstTouching(time)
    if (c >= this.#chunks.length) {
      const last = this.#chunks.length - 1
      return { chunk: last, index: this.#chunks[last].length }
    }
    const chunk = this.#chunks[c]
    return { chunk: c, index: lowerBoundInChunk(chunk, time) }
  }

  /**
   * 区间遍历：命中所有 t0 <= item.time <= t1 的元素，按时间升序，零分配。
   * 这是帧循环里替代 `filter` 的唯一入口。
   */
  forEachRange(t0: number, t1: number, fn: (item: T) => void): number {
    if (t1 < t0) {
      const swap = t0
      t0 = t1
      t1 = swap
    }
    if (this.#size === 0) return 0

    let count = 0
    let c = this.#firstTouching(t0)
    for (; c < this.#chunks.length; c++) {
      const chunk = this.#chunks[c]
      if (chunk[chunk.length - 1].time < t0) continue
      if (chunk[0].time > t1) break
      const from = chunk[0].time >= t0 ? 0 : lowerBoundInChunk(chunk, t0)
      for (let i = from; i < chunk.length; i++) {
        const item = chunk[i]
        if (item.time > t1) return count
        fn(item)
        count++
      }
    }
    return count
  }

  /** 区间收集到调用方提供的数组（数组由调用方复用，避免每次分配） */
  collectRange(t0: number, t1: number, out: T[]): T[] {
    out.length = 0
    this.forEachRange(t0, t1, (item) => {
      out[out.length] = item
    })
    return out
  }

  /**
   * 时间邻域：before = 最后一个 time <= t 的元素，after = 第一个 time >= t 的元素。
   * 同 time 音符跨块分布时两侧分别用 #chunkFor / #firstTouching 定位，都取到正确的那一个。
   * O(log(n/B) + B)，不分配。
   */
  neighbors(t: number): { before: T | null; after: T | null } {
    if (this.#size === 0) return { before: null, after: null }

    // before：最后一个块首 <= t 的块，块内取 upperBound 的前一个
    let before: T | null = null
    const cb = this.#chunkFor(t)
    const chunkB = this.#chunks[cb]
    const ib = upperBoundInChunk(chunkB, t)
    if (ib > 0) before = chunkB[ib - 1]
    else if (cb > 0) before = this.#chunks[cb - 1][this.#chunks[cb - 1].length - 1]

    // after：第一个末元素 >= t 的块，块内取 lowerBound
    let after: T | null = null
    const ca = this.#firstTouching(t)
    if (ca < this.#chunks.length) {
      const chunkA = this.#chunks[ca]
      const ia = lowerBoundInChunk(chunkA, t)
      if (ia < chunkA.length) after = chunkA[ia]
      else if (ca + 1 < this.#chunks.length) after = this.#chunks[ca + 1][0]
    }
    return { before, after }
  }

  /** 游标 → 全局下标（O(n/B)，仅 UI/测试使用） */
  cursorIndex(cur: Cursor): number {
    let acc = 0
    for (let c = 0; c < cur.chunk; c++) acc += this.#chunks[c].length
    return acc + cur.index
  }

  /** 块长度（测试与诊断用） */
  chunkLength(c: number): number {
    return this.#chunks[c]?.length ?? 0
  }

  /** 按下标访问；仅用于 UI/导出，不在帧循环内使用 */
  at(index: number): T {
    if (index < 0 || index >= this.#size) throw new RangeError(`at(${index}) 越界 / ${this.#size}`)
    let rest = index
    for (let c = 0; c < this.#chunks.length; c++) {
      const len = this.#chunks[c].length
      if (rest < len) return this.#chunks[c][rest]
      rest -= len
    }
    throw new RangeError(`at(${index}) 内部不一致`)
  }

  /** 导出为连续数组（保存/导出用） */
  toArray(out: T[] = []): T[] {
    out.length = 0
    for (let c = 0; c < this.#chunks.length; c++) {
      const chunk = this.#chunks[c]
      for (let i = 0; i < chunk.length; i++) out[out.length] = chunk[i]
    }
    return out
  }

  /** 不变量自检：块非空（除空表）、全局有序、块首表一致 */
  assertInvariants(): void {
    let prev = -Infinity
    let total = 0
    if (this.#chunks.length !== this.#starts.length) {
      throw new Error(`块数 ${this.#chunks.length} 与块首表 ${this.#starts.length} 不一致`)
    }
    for (let c = 0; c < this.#chunks.length; c++) {
      const chunk = this.#chunks[c]
      if (chunk.length === 0) throw new Error(`第 ${c} 块为空`)
      if (this.#starts[c] !== chunk[0].time) {
        throw new Error(`第 ${c} 块首表 ${this.#starts[c]} != 实际 ${chunk[0].time}`)
      }
      for (let i = 0; i < chunk.length; i++) {
        if (chunk[i].time < prev) throw new Error(`第 ${c} 块第 ${i} 项乱序`)
        prev = chunk[i].time
      }
      total += chunk.length
    }
    if (total !== this.#size) throw new Error(`size ${this.#size} != 实际 ${total}`)
  }
}
