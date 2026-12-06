/**
 * AudioClock —— 全应用唯一时间源
 *
 * 旧实现（`Chart_audio.update()`）每帧从 `HTMLAudioElement.currentTime` 取值，
 * 并且在 `current_time <= 0` 时改用 `performance.now()` 外推；两套时钟混用，
 * 变速（`playbackRate`）与负时间起播时会出现漂移和跳变。
 *
 * 这里的模型是「锚点 + 速率」：
 *   time = anchorMedia + (perfNow - anchorPerf) * (rate + trim)
 * 媒体侧（audio 元素 / AudioContext）只负责定期 `syncTo` 校准，不参与每帧求值，
 * 于是帧内求值是纯算术，且与 `performance.now()` 单调一致。
 *
 * 校准分两档：
 *   - 偏差超过 hardSyncThreshold：硬对齐（seek），用于跳转、长时间挂起后恢复
 *   - 否则：立即吃掉一部分 + 用 trim 在 ~200ms 内吃掉剩余，避免可见的时间跳变
 */

export type SyncResult = 'hard' | 'trim' | 'ignore'

export interface AudioClockOptions {
  /** 播放速率，默认 1 */
  rate?: number
  /** 超过该偏差（ms）直接硬对齐，默认 120 */
  hardSyncThresholdMs?: number
  /** trim 的上限（速率比例），默认 0.004（0.4%） */
  maxTrim?: number
  /** 每次同步立即吃掉偏差的比例，默认 0.2 */
  snapRatio?: number
  /** trim 衰减到 0 所需时间（ms），默认 1000 */
  trimDecayMs?: number
  /** 剩余偏差的消化时间（ms），默认 200 */
  trimWindowMs?: number
  /** 偏差小于该值（ms）视为无偏差，默认 2 */
  deadbandMs?: number
}

const DEFAULTS: Required<AudioClockOptions> = {
  rate: 1,
  hardSyncThresholdMs: 120,
  maxTrim: 0.004,
  snapRatio: 0.2,
  trimDecayMs: 1000,
  trimWindowMs: 200,
  deadbandMs: 2
}

export class AudioClock {
  readonly options: Required<AudioClockOptions>

  #anchorMedia = 0
  #anchorPerf = 0
  #rate: number
  #paused = true
  #trim = 0
  #trimAt = 0
  /** 最近一次校准的原始偏差（ms），诊断用 */
  #lastDrift = 0
  #hardSyncs = 0
  #trimSyncs = 0

  constructor(options: AudioClockOptions = {}) {
    this.options = { ...DEFAULTS, ...options }
    this.#rate = this.options.rate
  }

  get paused(): boolean {
    return this.#paused
  }

  get rate(): number {
    return this.#rate
  }

  /** 最近一次同步的偏差（ms）：正值表示媒体比预测快 */
  get drift(): number {
    return this.#lastDrift
  }

  get stats(): { hardSyncs: number; trimSyncs: number; drift: number; trim: number } {
    return {
      hardSyncs: this.#hardSyncs,
      trimSyncs: this.#trimSyncs,
      drift: this.#lastDrift,
      trim: this.#trim
    }
  }

  /** 当前 trim 系数（随距上次同步的时间线性衰减到 0） */
  #effectiveTrim(perfNow: number): number {
    if (this.#trim === 0) return 0
    const age = perfNow - this.#trimAt
    if (age >= this.options.trimDecayMs) {
      this.#trim = 0
      return 0
    }
    return this.#trim * (1 - age / this.options.trimDecayMs)
  }

  /** 帧内求值：纯算术 */
  now(perfNow: number = performance.now()): number {
    if (this.#paused) return this.#anchorMedia
    const trim = this.#effectiveTrim(perfNow)
    return this.#anchorMedia + (perfNow - this.#anchorPerf) * (this.#rate + trim)
  }

  /** 便于直接当 number 用（会取当前 performance.now()） */
  get time(): number {
    return this.now()
  }

  #reanchor(perfNow: number): void {
    this.#anchorMedia = this.now(perfNow)
    this.#anchorPerf = perfNow
  }

  play(perfNow: number = performance.now()): void {
    if (!this.#paused) return
    this.#anchorPerf = perfNow
    this.#paused = false
  }

  pause(perfNow: number = performance.now()): void {
    if (this.#paused) return
    this.#reanchor(perfNow)
    this.#paused = true
    this.#trim = 0
  }

  /** 跳转（拖进度条、点时间轴）：硬对齐，清空 trim */
  seek(mediaMs: number, perfNow: number = performance.now()): void {
    this.#anchorMedia = mediaMs
    this.#anchorPerf = perfNow
    this.#trim = 0
    this.#lastDrift = 0
  }

  /** 变速：保持时间连续 */
  setRate(rate: number, perfNow: number = performance.now()): void {
    if (rate <= 0) throw new RangeError(`rate 必须为正，收到 ${rate}`)
    this.#reanchor(perfNow)
    this.#rate = rate
    this.#trim = 0
  }

  /**
   * 用媒体侧的真实时间校准。返回本帧该走的路径：
   * - 'hard'：偏差过大，已直接 seek
   * - 'trim'：已吸收，剩余偏差在 trimWindowMs 内消化
   * - 'ignore'：偏差在死区内，未处理
   */
  syncTo(mediaMs: number, perfNow: number = performance.now()): SyncResult {
    if (this.#paused) {
      this.#anchorMedia = mediaMs
      this.#anchorPerf = perfNow
      this.#lastDrift = 0
      return 'ignore'
    }
    const predicted = this.now(perfNow)
    const err = mediaMs - predicted
    this.#lastDrift = err

    if (Math.abs(err) <= this.options.deadbandMs) return 'ignore'

    if (Math.abs(err) > this.options.hardSyncThresholdMs) {
      this.#hardSyncs++
      this.seek(mediaMs, perfNow)
      this.#lastDrift = err
      return 'hard'
    }

    this.#trimSyncs++
    const snap = err * this.options.snapRatio
    const rest = err - snap
    this.#anchorMedia = predicted + snap
    this.#anchorPerf = perfNow
    const rawTrim = rest / this.options.trimWindowMs
    const limit = this.options.maxTrim
    this.#trim = Math.max(-limit, Math.min(limit, rawTrim))
    this.#trimAt = perfNow
    return 'trim'
  }

  /** 校准后的「时间到屏幕 Y」用得到的常量快照，避免帧内读响应式 */
  snapshot(perfNow: number = performance.now()): { time: number; rate: number; paused: boolean } {
    return { time: this.now(perfNow), rate: this.#rate, paused: this.#paused }
  }
}
