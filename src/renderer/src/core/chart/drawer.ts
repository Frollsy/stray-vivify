import {
  Application,
  ApplicationOptions,
  Container,
  ContainerOptions,
  Graphics,
  Rectangle,
  Sprite,
  Text,
  TextStyle
} from 'pixi.js'
import { ChartTypeV2 } from '@preload/chart-types'
import { Storage } from '@renderer/core/storage'
import { StopClass } from '@renderer/core/misc/eventhub'
import { Chart_diff } from '@renderer/core/chart/diff'
import { Chart } from '@renderer/core/chart/chart'
import { GlobalStat } from '@renderer/core/globalStat'
import { Skin } from '@renderer/core/misc/skin'
import { NoteProps } from '@renderer/core/misc/note-props'
import { WaveformDrawer } from '@renderer/core/bpm-measure/waveform-renderer'
import { Scene } from '@renderer/core/engine'
import { PixiNoteBackend, type NotePair } from './scene-backend'
import getTexture = Skin.getTexture
import { route } from '@renderer/core/misc/route'

const mul = Storage.computes.mul

// 画布高度取窗口内容高度：旧代码用 screen.height，非全屏时画布比窗口高，
// 上半部分被裁掉，且 cullArea 与 get_y 的映射都对不上。
export const SCREEN_HEIGHT = window.innerHeight

export class DrawerExtension<T extends Sprite | Text | Graphics, createFrom> extends StopClass {
  elements: Map<createFrom, T>
  createSprite: (arg: createFrom) => T | null
  container: Container<T>
  visible: boolean
  constructor(
    createSprite: (arg: createFrom) => T | null,
    containOption?: Partial<ContainerOptions>
  ) {
    super()
    this.elements = new Map()
    // @ts-ignore wtf
    this.container = new Container<T>({ cullable: true, ...containOption })
    this.createSprite = createSprite
    this.visible = true
  }
  recreate(...arg: createFrom[]) {
    const oldKeys = new Set(this.elements.keys())
    const newKeys = new Set(arg)

    const toRemove = [...oldKeys].filter((k) => !newKeys.has(k))
    const toAdd = [...newKeys].filter((k) => !oldKeys.has(k))

    toRemove.forEach((key) => {
      const el = this.elements.get(key)
      if (el) {
        this.container.removeChild(el)
        el.destroy()
        this.elements.delete(key)
      }
    })

    toAdd.forEach((key) => {
      const el = this.createSprite(key)
      if (el) {
        this.elements.set(key, el)
        this.container.addChild(el)
      }
    })
  }
  update(fn: (value: T, key: createFrom) => void) {
    if (!this.visible) return
    this.elements.forEach(fn)
  }
  reparent(parent: Container<T>) {
    this.elements.forEach((v) => {
      parent.reparentChild(v)
    })
    this.container = parent
  }
  remove() {
    this.container.removeChild(...this.container.children)
    this.elements.forEach((sprite) => {
      sprite.destroy()
    })
    this.elements.clear()
  }
}

export namespace NoteDrawer {
  export function createNote(this: DiffDrawer, note: ChartTypeV2.note) {
    const texture = getTexture(NoteProps.base_src(note, 4))
    if (!texture) return null
    const sprite = new Sprite({
      texture,
      label: `${note.time}:${note.lane}`
    })
    sprite.x = this.x_of(note.lane)
    sprite.y = 0
    sprite.width = this.sizing.lane_width * note.width
    sprite.zIndex = 4 - note.width
    return sprite
  }
  export function createLn(this: DiffDrawer, note: ChartTypeV2.note) {
    if ('snm' in note) return null
    const border_texture = getTexture(NoteProps.base_border_src(note, 4))
    if (!border_texture) return null
    const border = new Sprite({
      texture: border_texture,
      label: String(note.time)
    })
    border.x = this.x_of(note.lane)
    border.height = note.len * mul.value - 0.5 * Skin.BaseHeight
    border.width = this.sizing.lane_width * note.width
    border.y = this.get_y_ln(note.time, this.chart.audio.current_time, mul.value, note.len)
    return border
  }
}

const bpm_drawer = function () {
  return {
    text: new Text({
      style: new TextStyle({
        fill: 'black',
        fontFamily: 'Arial',
        fontSize: 16,
        dropShadow: false,
        align: 'center'
      }),
      zIndex: 1000
    }),
    last_str: '',
    update(diff: Chart_diff) {
      const time = diff.timing_of_time(diff.chart.audio.current_time)
      const str = `Timing #${time.ix} ${time.timing.bpm.toFixed(2)}bpm ${time.timing.num}/${time.timing.den}`
      if (str != this.last_str) {
        this.text.text = str
        this.last_str = str
      }
    },
    init(total_width: number, height: number) {
      this.text.x = 0.5 * total_width
      this.text.y = height - 40
      this.text.anchor = 0.5
    },
    on_resize(total_width: number, height: number) {
      this.text.x = 0.5 * total_width
      this.text.y = height - 40
    }
  }
}

export class DiffDrawer extends StopClass {
  diff: Chart_diff
  chart: Chart
  app: Application
  /**
   * 每帧快照：把响应式读从「每帧 × 每个精灵」的循环里提出来。
   * 旧代码在 get_y 里直接读 Storage.settings.offset1（Vue 代理 + 依赖跟踪），
   * 一帧几百个精灵就是几百次代理读，实测比裸字段读慢 5~16 倍。
   */
  frame = { mul: 0, offset1: 0 }
  sizing: {
    lane_width: number
    total_width: number
    x_expand: number
  }
  drawers: {
    waveform: WaveformDrawer
    beat: DrawerExtension<Graphics, [number, number]>
    left_text: DrawerExtension<Text, [number, number]>
    bpm_text: DrawerExtension<Text, ChartTypeV2.timing>
    tick: DrawerExtension<Text, [number, number]>
    bottom_bpm: ReturnType<typeof bpm_drawer>
  }
  max_lane: number
  /** 画布高度（目前等于 SCREEN_HEIGHT；后续接 ResizeObserver 时改成可变） */
  canvas_height: number
  /** 音符与长条身的渲染由引擎的 Scene 驱动 */
  backend: PixiNoteBackend
  /** 被隐藏的时间组（每帧从 diff.groups 刷新） */
  #hidden_groups = new Set<number>()
  scene: Scene<NotePair>
  #scene_notes_version = -1
  #scene_diff_index = -1
  #scene_pooling = { ahead: -1, interval: -1 }

  constructor(
    diff: Chart_diff,
    sizing: { lane_width: number; total_width: number; x_expand: number }
  ) {
    super()
    this.diff = diff
    this.chart = diff.chart
    this.app = new Application()
    this.sizing = sizing
    this.max_lane = diff.max_lane.value
    this.canvas_height = SCREEN_HEIGHT
    this.refresh_frame_consts()

    /* 音符渲染：引擎 Scene + Pixi backend（替代原来的 notes/ln 两个 DrawerExtension） */
    this.backend = new PixiNoteBackend(this)
    this.scene = new Scene<NotePair>({
      backend: this.backend,
      notes: diff.toRaw,
      timing: diff.timing,
      meter: Storage.settings.meter,
      time: () => this.chart.audio.current_time,
    // 按时间组隐藏：group 未标注的照常显示
    filter: (n) => n.group === undefined || !this.#hidden_groups.has(n.group),
      window: {
        ahead: Storage.settings.pooling.ahead,
        behind: Storage.settings.pooling.ahead,
        step: Storage.settings.pooling.interval
      }
    })
    this.#scene_notes_version = -1
    this.#scene_diff_index = -1

    /* drawer inits */
    {
      const _lix_text_style = new TextStyle({
        fill: 'white',
        fontFamily: 'Arial',
        fontSize: GlobalStat.rem,
        dropShadow: {},
        align: 'center'
      })
      const Lix_drawer = new DrawerExtension(([_ms, ix]: [number, number]) => {
        const _ix = Storage.settings.bar_from_0 ? ix : ix + 1
        const t = new Text({ text: String(_ix), style: _lix_text_style })
        t.anchor = 0.5
        t.x = 25
        return t
      })

      const _color_of_level = (lvl: number): string => {
        return Storage.settings.sprites['bar_color' + lvl] ?? '#ffffff'
      }
      const beat_drawer = new DrawerExtension(
        ([_ms, lvl]: [number, number]) => {
          const g = new Graphics()
            .rect(
              0,
              0,
              sizing.total_width - sizing.x_expand - 100,
              Storage.settings.sprites.bar_length
            )
            .fill(_color_of_level(lvl))
          g.x = 50
          g.width = sizing.total_width - sizing.x_expand - 100
          g.height = Storage.settings.sprites.bar_length
          return g
        },
        { label: 'beat', zIndex: 1, alpha: (Storage.settings.sprites.bar_op) / 100 }
      )
      const _bpm_text_style = new TextStyle({
        fill: 'pink',
        fontFamily: 'Arial',
        fontSize: GlobalStat.rem * 0.8,
        dropShadow: {},
        align: 'center'
      })
      const bpm_text_drawer = new DrawerExtension<Text, ChartTypeV2.timing>(
        (timing) => {
          const t = new Text({ text: String(timing.bpm).slice(0, 6), style: _bpm_text_style })
          t.anchor = 0.5
          t.x = 25
          return t
        },
        { label: 'bpm_text' }
      )
      const _tick_text_style = new TextStyle({
        fontFamily: 'Arial',
        align: 'left',
        fontSize: GlobalStat.rem,
        fill: 'white',
        dropShadow: {}
      })
      const tick_drawer = new DrawerExtension(
        ([_ms, tick]: [number, number]) => {
          if (tick < 2) return null
          const t = new Text({ text: `.${tick}`, alpha: 0.7, style: _tick_text_style })
          t.anchor = { x: 0, y: 0.5 }
          t.x = 50 + this.max_lane * this.sizing.lane_width + 15
          return t
        },
        { label: 'tick' }
      )
      const waveform_drawer = new WaveformDrawer(this)
      this.drawers = {
        waveform: waveform_drawer,
        beat: beat_drawer,
        left_text: Lix_drawer,
        bpm_text: bpm_text_drawer,
        tick: tick_drawer,
        bottom_bpm: bpm_drawer()
      }
      this.drawers.bottom_bpm.init(this.sizing.total_width, this.canvas_height)
    }
    const apply_note_alpha = () => {
      const alpha = Math.max(0, Math.min(100, Storage.settings.note_alpha)) / 100
      this.backend.note_layer.alpha = alpha
      this.backend.ln_layer.alpha = alpha
    }
    apply_note_alpha()
    this.watch(() => Storage.settings.note_alpha, apply_note_alpha)
    this.app.stage.addChild(this.drawers.waveform.container)
    /* decoration line */
    this.create_decoration()
    this.app.stage.addChild(
      this.drawers.beat.container,
      this.backend.ln_layer,
      this.backend.note_layer,
      this.drawers.left_text.container,
      this.drawers.bpm_text.container,
      this.drawers.tick.container,
      this.drawers.bottom_bpm.text
    )

    this.add_on('audio-time-update', () => this.update())
    this.add_on('scale-changed', () => {
      this.update()
    })
    // here as diff_index will trigger shown
    this.add_on('fuck-shown', () => {
      this.try_resize()
      this.recreate()
    })
    this.add_on('meter-changed', () => {
      this.drawers.beat.recreate(...this.diff.shown_timing_list.beat_list)
      this.update()
    })
    this.watch(
      () => Storage.settings.waveform,
      () => {
        this.drawers.waveform?.update(this.chart.audio.current_time)
      },
      { deep: true }
    )
  }

  create_decoration() {
    const decoration = new Container({ label: 'decorations', zIndex: 999 })
    const H = this.canvas_height
    decoration.addChild(
      new Graphics().rect(50, H - 80, this.sizing.total_width - 100, 80).fill('gray')
    )

    decoration.addChild(new Graphics().rect(44, 0, 6, H).fill('white'))
    decoration.addChild(
      new Graphics().rect(this.sizing.total_width - 50, 0, 6, H).fill('white')
    )

    decoration.addChild(
      new Graphics().rect(50, H - 80, this.sizing.total_width - 100, 6).fill('white')
    )
    this.app.stage.addChild(decoration)
  }

  /** 帧首刷新一次，帧内直接读 this.frame */
  refresh_frame_consts() {
    this.frame.mul = Storage.computes.mul.value
    this.frame.offset1 = Storage.settings.offset1
  }

  get_y(t: number, c: number, m: number) {
    return this.canvas_height - (t - c - this.frame.offset1) * m - 80 - Skin.BaseHeight
  }

  get_height_ln(len: number, m: number) {
    return len * m - 0.5 * Skin.BaseHeight
  }

  get_y_ln(t: number, c: number, m: number, len: number) {
    return this.get_y(t, c, m) - this.get_height_ln(len, m)
  }

  get_y_line(t: number, c: number, m: number) {
    return (
      this.canvas_height -
      (t - c - this.frame.offset1) * m +
      (Skin.BaseWidth / 130) * (Skin.BaseHeight / 2) -
      80 -
      Skin.BaseHeight
    )
  }

  update() {
    if (route.tab.value != 1) return
    this.refresh_frame_consts()
    const time = this.chart.audio.current_time
    const m = this.frame.mul
    this.drawers.waveform?.update(time)

    // 音符/长条：引擎 Scene 一帧一次（内部自己判断是否需要重建可见集）
    this.#refresh_hidden_groups()
    this.#sync_scene()
    this.scene.tick()

    const beat_dy = Storage.settings.sprites.bar_dy
    this.drawers.beat.update((g, [ms, _]) => {
      g.y = this.get_y_line(ms, time, m) + beat_dy
    })
    this.drawers.left_text.update((t, [ms, _]) => {
      t.y = this.get_y_line(ms, time, m)
    })
    this.drawers.bpm_text.update((t, timing) => {
      t.y = this.get_y_line(timing.time, time, m) + GlobalStat.rem
    })
    this.drawers.tick.update((t, [ms, _]) => {
      t.y = this.get_y_line(ms, time, m)
    })
    this.drawers.bottom_bpm.update(this.diff)
  }

  recreate() {
    // 音符不再由这里重建：Scene 会在下一帧根据窗口/版本/拍号自行重绑，
    // 这里只需要让可见集失效（外加重建网格线，网格线仍走旧的 DrawerExtension）
    this.scene.invalidate()
    this.drawers.beat.recreate(...this.diff.shown_timing_list.beat_list)
    if (Storage.settings.bar_or_section)
      this.drawers.left_text.recreate(...this.diff.shown_timing_list.section_list)
    else this.drawers.left_text.recreate(...this.diff.shown_timing_list.bar_list)

    this.drawers.bpm_text.recreate(...this.diff.shown_timing)
    this.drawers.tick.recreate(...this.diff.shown_timing_list.ticks)
    this.drawers.waveform?.update(this.chart.audio.current_time)
    this.drawers.bottom_bpm.update(this.diff)
  }

  /** 把 Chart_diff 的当前状态同步给 Scene：换 diff / 增删改 / 拍号 / 窗口参数 */
  /** 每帧把 diff.groups 里的 hidden 摊平成集合，供 filter 用（组很少，开销可忽略） */
  #refresh_hidden_groups() {
    const groups = this.chart.diff.diff?.groups
    if (!groups || groups.length == 0) {
      if (this.#hidden_groups.size) this.#hidden_groups.clear()
      return
    }
    this.#hidden_groups.clear()
    for (const g of groups) if (g.hidden) this.#hidden_groups.add(g.id)
  }

  #sync_scene() {
    const pooling = Storage.settings.pooling
    const diff_index = this.diff.diff_index.value

    if (diff_index !== this.#scene_diff_index) {
      this.#scene_diff_index = diff_index
      this.#scene_notes_version = -1
      this.#scene_pooling.ahead = -1
    }

    if (pooling.ahead !== this.#scene_pooling.ahead || pooling.interval !== this.#scene_pooling.interval) {
      this.#scene_pooling.ahead = pooling.ahead
      this.#scene_pooling.interval = pooling.interval
      this.scene.window.ahead = pooling.ahead
      this.scene.window.behind = pooling.ahead
      this.scene.window.step = pooling.interval
      this.scene.window.invalidate()
    }

    if (this.diff.notes_version !== this.#scene_notes_version) {
      this.#scene_notes_version = this.diff.notes_version
      this.scene.setNotes(this.diff.toRaw)
      this.scene.setTiming(this.diff.timing)
    }

    this.scene.setMeter(Storage.settings.meter)
  }

  /** 交互层挂在每个（新建/复用的）音符精灵上 */
  set_note_hook(fn: ((pair: NotePair) => void) | null) {
    this.backend.set_hook(fn)
  }

  /** 遍历当前绑定的音符精灵（拖拽时要临时隐藏被拖的那些） */
  for_each_note(fn: (pair: NotePair, note: ChartTypeV2.note) => void) {
    this.scene.forEachLive((pair, note) => fn(pair, note as unknown as ChartTypeV2.note))
  }

  x_of(lane: number) {
    return lane * this.sizing.lane_width + 50
  }

  init(options: Partial<ApplicationOptions>) {
    this.setculling()
    return this.app.init({ ...options, height: this.canvas_height })
  }

  setculling() {
    this.app.stage.cullable = true
    this.app.stage.cullArea = new Rectangle(0, 0, this.sizing.total_width, this.canvas_height)
  }

  mouse_time(eY) {
    return (
      (this.canvas_height - eY - 0.5 * Skin.height(this.sizing.lane_width) - 80) / mul.value +
      this.chart.audio.current_time
    )
  }

  event_time(eY: number) {
    const t = this.mouse_time(eY)
    if (GlobalStat.func_keys.value.alt) return t
    else return this.diff.nearest(t, true)
  }

  resize() {
    const ml = this.diff.max_lane.value
    this.sizing.total_width = this.sizing.x_expand + ml * this.sizing.lane_width + 100
    this.app.renderer.resize(this.sizing.total_width, this.canvas_height)
    const old = this.app.stage.getChildByLabel('decorations')
    if (old) this.app.stage.removeChild(old)
    if (this.app.canvas)
      if (this.app.canvas.parentElement)
        this.app.canvas.parentElement.style.width = `${this.sizing.total_width}px`
    this.create_decoration()
    this.setculling()
    this.drawers.waveform?.resize()
    this.drawers.waveform?.update(this.chart.audio.current_time)
    this.drawers.bottom_bpm.on_resize(this.sizing.total_width, this.canvas_height)
  }

  /**
   * 画布高度改为跟随容器：旧实现用 `window.innerHeight` 当画布高度，
   * 而画布实际只占编辑区那一块（比窗口矮），于是画布顶部被容器裁掉、
   * `visible = height / mul` 也算得偏大（预取了一批永远看不见的音符）。
   */
  set_height(height: number): boolean {
    const next = Math.max(200, Math.round(height))
    if (next === this.canvas_height) return false
    this.canvas_height = next

    this.app.renderer.resize(this.sizing.total_width, next)
    const old = this.app.stage.getChildByLabel('decorations')
    if (old) this.app.stage.removeChild(old)
    this.create_decoration()
    this.setculling()
    this.drawers.bottom_bpm.on_resize(this.sizing.total_width, next)

    // 让旧链路（diff.visible / update_t / 预取）和引擎用同一套高度
    GlobalStat.refs.window.height.value = next

    this.scene.invalidate()
    this.update()
    return true
  }

  /** 跟随容器尺寸；返回停止函数（组件卸载时调用） */
  observe(container: HTMLElement): () => void {
    const stop = () => {}
    if (typeof ResizeObserver === 'undefined') return stop

    // 画布底部有 CSS 偏移（bottom: 2rem），可用高度要减掉它
    const canvas = this.app.canvas
    let bottom_gap = 0
    if (canvas) {
      const cs = getComputedStyle(canvas)
      bottom_gap = parseFloat(cs.bottom) || 0
    }

    const apply = () => {
      const h = container.clientHeight - bottom_gap
      if (h > 0) this.set_height(h)
    }

    const ro = new ResizeObserver(apply)
    ro.observe(container)
    this.add_stop(() => ro.disconnect())
    apply()
    return () => ro.disconnect()
  }

  try_resize() {
    if (this.diff.max_lane.value != this.max_lane) {
      this.max_lane = this.diff.max_lane.value
      this.resize()
    }
  }
}
