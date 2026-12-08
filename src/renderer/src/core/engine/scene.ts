/**
 * Scene —— 每帧唯一的门面
 *
 * 取代这几条散落的链路：
 *   Chart.on_update() → audio.update() → ref 写入 → EventHub.dispatch('audio-time-update')
 *     → DiffDrawer.update / Shadow.update / Pending.update_pending / Select.update / playfield.calc_acc
 *
 * 现在只有一个调用点：`scene.tick(perfNow)`。
 * 顺序固定：时钟 → 视口 → （必要时）绑定与网格线 → 布局。
 *
 * 约束：
 *   1. 帧内不读 Vue、不分配（除首次绑定）、不 filter/splice
 *   2. 显示对象的创建/销毁只发生在 pool 里，且只在「绑定」这一步
 *   3. 布局是纯算术，读的是 metrics 快照
 */

import { AudioClock } from './audio-clock'
import { NoteStore, type Note } from './note-store'
import { DisplayPool } from './pool'
import { TimingMap, type BeatLine, type Timing } from './timing-map'
import { BOTTOM_DECORATION, VisibleWindow, solveVisibleTimeRange } from './visible-set'

export interface NoteDisplay {
  visible: boolean
}

export interface SceneMetrics {
  /** 画布总高（px） */
  canvasHeight: number
  /** 视口高度（px） */
  viewportHeight: number
  /** px per ms */
  mul: number
  /** 全局时间偏移（ms） */
  offset1: number
  /** 音符基准高度（px） */
  baseHeight: number
  /** 单轨宽（px） */
  laneWidth: number
  /** 画布底部装饰高度（px），默认 80 */
  bottomDecoration?: number
}

export interface SceneWorld extends SceneMetrics {
  time: number
  bottomDecoration: number
}

export interface SceneBackend<D extends NoteDisplay> {
  /** 每帧读一次（宿主把它做成非响应式快照） */
  metrics(): SceneMetrics
  create(): D
  reset(sprite: D, note: Note): void
  /** 移出可见集时把真实显示对象藏起来（复合显示对象必须实现） */
  release?(sprite: D): void
  layout(sprite: D, note: Note, world: SceneWorld): void
  destroy?(sprite: D): void
}

export interface SceneOptions<D extends NoteDisplay> {
  backend: SceneBackend<D>
  notes?: readonly Note[]
  timing?: readonly Timing[]
  meter?: number
  /** 可见窗口参数，见 VisibleWindow */
  window?: { ahead?: number; behind?: number; step?: number }
  clock?: AudioClock
  /**
   * 外部时间源（ms）。给了就用它，不再问 AudioClock。
   * 宿主已有可靠时钟（例如 1.3.0 的 Chart_audio 就是 AudioContext 锚点模型）时走这条，
   * 避免两套时钟各算一遍。
   */
  time?: () => number
  /** 重建前过滤：返回 false 的 note 不进入可见集（按时间组隐藏用） */
  filter?: (note: Note) => boolean
}

export interface SceneFrameResult {
  /** 本帧是否重新绑定了可见集（含网格线） */
  rebuilt: boolean
  /** 本帧时间（ms） */
  time: number
  /** 当前可见时间范围（含预取） */
  range: [number, number]
  /** 本帧可见集中的音符数 */
  visible: number
  /** 当前绑定的显示对象数（应等于 visible） */
  live: number
  beatLines: readonly BeatLine[]
  barLines: readonly number[]
  pool: { created: number; reused: number; released: number }
}

export class Scene<D extends NoteDisplay = NoteDisplay> {
  readonly clock: AudioClock
  readonly window: VisibleWindow

  #backend: SceneBackend<D>
  #store: NoteStore
  #timing: TimingMap
  #meter: number
  #pool: DisplayPool<D>

  #visibleScratch: Note[] = []
  #filter: ((note: Note) => boolean) | undefined
  #beatScratch: BeatLine[] = []
  #barScratch: number[] = []
  #emptyBeats: BeatLine[] = []
  #emptyBars: number[] = []

  #boundGeneration = -1
  #boundMeter = -1
  #timeSource: (() => number) | null
  #frameCount = 0
  #rebuildCount = 0
  #lastResult: SceneFrameResult | null = null

  constructor(options: SceneOptions<D>) {
    this.#filter = options.filter
    this.#backend = options.backend
    this.#store = new NoteStore(options.notes ?? [])
    this.#timing = new TimingMap(options.timing && options.timing.length ? options.timing : [{ time: 0, bpm: 120, num: 4, den: 4 }])
    this.#meter = options.meter ?? 4
    this.clock = options.clock ?? new AudioClock()
    this.#timeSource = options.time ?? null
    this.window = new VisibleWindow(options.window)
    this.#pool = new DisplayPool<D>({
      create: () => this.#backend.create(),
      reset: (sprite, key) => this.#backend.reset(sprite, key as Note),
      release: (sprite) => this.#backend.release?.(sprite)
    })
  }

  get store(): NoteStore {
    return this.#store
  }

  get timing(): TimingMap {
    return this.#timing
  }

  get meter(): number {
    return this.#meter
  }

  get pool(): DisplayPool<D> {
    return this.#pool
  }

  get stats(): { frames: number; rebuilds: number; created: number } {
    return { frames: this.#frameCount, rebuilds: this.#rebuildCount, created: this.#pool.created }
  }

  /** 当前绑定的显示对象（宿主遍历用，例如自定义排序/批量提交） */
  forEachLive(fn: (sprite: D, note: Note) => void): void {
    this.#pool.forEachLive((sprite, key) => fn(sprite, key as Note))
  }

  setNotes(notes: readonly Note[]): void {
    this.#store.replaceAll(notes)
    this.window.invalidate()
  }

  setTiming(timing: readonly Timing[]): void {
    this.#timing = new TimingMap(timing.length ? timing : [{ time: 0, bpm: 120, num: 4, den: 4 }])
    this.#boundMeter = -1
  }

  setMeter(meter: number): void {
    if (meter === this.#meter) return
    this.#meter = meter
    this.#boundMeter = -1
  }

  /** 时间轴跳转（拖动进度条）：下一帧强制重建 */
  seek(mediaMs: number, perfNow: number = performance.now()): void {
    this.clock.seek(mediaMs, perfNow)
    this.window.invalidate()
  }

  /** 谱面被外部改动（导入/撤销）：下一帧重算可见集 */
  invalidate(): void {
    this.window.invalidate()
    this.#boundGeneration = -1
  }

  /**
   * 单帧推进。这是渲染循环里唯一需要调用的方法。
   * @param perfNow performance.now()
   */
  tick(perfNow: number = performance.now()): SceneFrameResult {
    this.#frameCount++
    const time = this.#timeSource ? this.#timeSource() : this.clock.now(perfNow)
    const metrics = this.#backend.metrics()
    const bottomDecoration = metrics.bottomDecoration ?? BOTTOM_DECORATION
    const world: SceneWorld = { ...metrics, bottomDecoration, time }

    const next = this.window.update({
      viewportHeight: metrics.viewportHeight,
      canvasHeight: metrics.canvasHeight,
      mul: metrics.mul,
      offset1: metrics.offset1,
      baseHeight: metrics.baseHeight,
      currentTime: time,
      overscanAhead: 0,
      overscanBehind: 0
    })

    const notesDirty = this.#store.generation !== this.#boundGeneration
    const meterDirty = this.#meter !== this.#boundMeter
    const rebuilt = next !== null || notesDirty || meterDirty

    if (rebuilt) {
      this.#rebuild()
      this.#boundGeneration = this.#store.generation
      this.#boundMeter = this.#meter
      this.#rebuildCount++
    }

    // 布局：纯算术，零分配
    this.#pool.forEachLive((sprite, key) => {
      this.#backend.layout(sprite, key as Note, world)
    })

    const result: SceneFrameResult = {
      rebuilt,
      time,
      range: this.window.range,
      visible: this.#visibleScratch.length,
      live: this.#pool.liveCount,
      beatLines: rebuilt ? this.#beatScratch : this.#lastResult?.beatLines ?? this.#emptyBeats,
      barLines: rebuilt ? this.#barScratch : this.#lastResult?.barLines ?? this.#emptyBars,
      pool: { created: this.#pool.created, reused: this.#pool.reused, released: this.#pool.released }
    }
    this.#lastResult = result
    return result
  }

  #rebuild(): void {
    const [t0, t1] = this.window.range
    this.#store.collectVisible(t0, t1, this.#visibleScratch)
    if (this.#filter) {
      const keep = this.#filter
      let w = 0
      for (const n of this.#visibleScratch) if (keep(n)) this.#visibleScratch[w++] = n
      this.#visibleScratch.length = w
    }
    this.#pool.bind(this.#visibleScratch)
    this.#timing.beatLinesInRange(t0, t1, this.#meter, this.#beatScratch)
    this.#timing.barLinesInRange(t0, t1, this.#barScratch)
  }

  /** 只算不动：用于测试/诊断当前帧的期望布局 */
  layoutOf(note: Note, world: Pick<SceneWorld, 'time' | 'mul' | 'offset1' | 'canvasHeight' | 'baseHeight' | 'bottomDecoration'>): number {
    return (
      world.canvasHeight -
      (note.time - world.time - world.offset1) * world.mul -
      world.bottomDecoration -
      world.baseHeight
    )
  }

  /** 可见时间范围（当前窗口） */
  get visibleRange(): [number, number] {
    return this.window.range
  }

  /** 解算某个参数下的纯可见范围（不含预取），给调试/导出用 */
  solveRange(metrics: SceneMetrics, time: number): [number, number] {
    return solveVisibleTimeRange({
      viewportHeight: metrics.viewportHeight,
      canvasHeight: metrics.canvasHeight,
      mul: metrics.mul,
      offset1: metrics.offset1,
      baseHeight: metrics.baseHeight,
      currentTime: time,
      overscanAhead: 0,
      overscanBehind: 0
    })
  }

  dispose(): void {
    this.#pool.dispose((sprite) => this.#backend.destroy?.(sprite))
  }
}
