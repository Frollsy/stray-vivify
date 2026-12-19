import { Chart } from '@renderer/core/chart/chart'
import { BlurFilter, Graphics, Sprite } from 'pixi.js'
import { Storage } from '@renderer/core/storage'
import { DiffDrawer, DrawerExtension, NoteDrawer } from '@renderer/core/chart/drawer'
import { ChartTypeV2 } from '@preload/chart-types'
import { GlobalStat } from '@renderer/core/globalStat'
import { toRaw } from 'vue'
import { notify } from '@renderer/core/misc/notify'
import { utils } from '@renderer/core/utils'
import { Chart_diff } from '@renderer/core/chart/diff'
import { Skin } from '@renderer/core/misc/skin'
import { NoteClipboard } from '@renderer/core/misc/note-clipboard'
import { RefreshAll } from '@renderer/core/misc/refresh-all'
import { NoteType } from '@renderer/core/misc/note-type'
import { route } from '@renderer/core/misc/route'

const mul = Storage.computes.mul
const pointer_last = {
  x: 0,
  y: 0
}
/**
 * Pending Select shaDow
 * @property p Pending
 * @property s select
 * @property d shadow
 * */
const psd = {
  p: null as null | Pending,
  s: null as null | Select,
  d: null as null | Shadow
}

class Pending {
  diff_drawer: DiffDrawer
  chart: Chart
  diff: Chart_diff
  drawer: {
    note: DrawerExtension<Sprite, ChartTypeV2.note>
    ln: DrawerExtension<Sprite, ChartTypeV2.note>
  }
  hold_fixed = false
  hold_fixed_time = 0
  dragging: boolean
  dragging_base_time = 0
  dragging_base_lane = 0
  dragging_delta = 0
  dragging_notes: ChartTypeV2.note[] = []
  /**
   * a flag check for drag
   *
   * the event triggers follow the order of:
   *    sprite.mousedown -> canvas.mousedown
   * on sprite.mousedown would set this to true, preventing add-note of canvas.mousedown
   * if none sprite is clicked, enables add-note
   */
  pre_drag: ChartTypeV2.note | null = null
  dragging_width = 0
  len: number = 0

  constructor(diff_drawer: DiffDrawer, chart: Chart) {
    this.diff_drawer = diff_drawer
    this.chart = chart
    this.diff = chart.diff
    this.dragging = false
    const pending_note_drawer = new DrawerExtension(
      (note: ChartTypeV2.note) => {
        return NoteDrawer.createNote.apply(this.diff_drawer, [note])
      },
      { label: 'pending_note', zIndex: 11, alpha: 0.7 }
    )
    const pending_ln_drawer = new DrawerExtension(
      (note: ChartTypeV2.note) => {
        return NoteDrawer.createLn.apply(this.diff_drawer, [note])
      },
      { label: 'pending_ln', zIndex: 10, alpha: 0.7 }
    )
    this.drawer = {
      note: pending_note_drawer,
      ln: pending_ln_drawer
    }
    this.bind_clipboard()
    psd.p = this
  }

  get select() {
    return !!NoteClipboard.selected.length
  }

  get snm() {
    return NoteType.snm
  }

  _time: number = 0

  get time() {
    return this._time
  }

  set time(v: number) {
    this._time = v
    this.update_pending()
  }

  _lane: number = 0

  get lane() {
    return this._lane
  }

  set lane(v: number) {
    this._lane = v
    this.recreate()
  }

  _display: boolean = false

  get display() {
    return this._display
  }

  set display(v: boolean) {
    this._display = v
    this.update_display()
  }

  get pending_note(): ChartTypeV2.note[] {
    if (this.dragging) {
      return this.dragging_notes.map((note) => {
        return {
          ...note,
          time: this.time + (note.time - this.dragging_base_time) - this.dragging_delta,
          lane: this.lane + (note.lane - this.dragging_base_lane)
        }
      })
    }
    if (NoteClipboard.clipboard.value.length) {
      return NoteClipboard.clipboard.value.map((x) => {
        return {
          ...x,
          time: this.time + x.time,
          lane: this.lane + x.lane
        }
      })
    }
    if (NoteType.w == 0) return []
    if (NoteType.h) return [{ time: this.time, lane: this.lane, width: NoteType.w, len: this.len }]
    else return [{ time: this.time, lane: this.lane, width: NoteType.w, snm: this.snm }]
  }

  get is_hold() {
    return NoteType.h
  }

  get pending_width() {
    if (this.dragging) return this.dragging_width
    else if (NoteClipboard.clipboard.value.length) return NoteClipboard.clipboard_width
    else return NoteType.w
  }

  get select_raw() {
    return toRaw(NoteClipboard.selected)
  }

  update_pending() {
    this.drawer.note.update((g, note) => {
      g.x = this.diff_drawer.x_of(note.lane)
      g.y = this.diff_drawer.get_y(note.time, this.chart.audio.current_time, mul.value)
    })
    this.drawer.ln.update((g, note) => {
      g.x = this.diff_drawer.x_of(note.lane)
      g.y = this.diff_drawer.get_y_ln(
        note.time,
        this.chart.audio.current_time,
        mul.value,
        utils.get_len(note)
      )
    })
  }
  update_ln() {
    this.drawer.ln.update((g, note) => {
      if ('len' in note) {
        g.height = this.diff_drawer.get_height_ln(note.len, mul.value)
      }
    })
  }

  recreate() {
    this.drawer.note.recreate(...this.pending_note)
    this.drawer.ln.recreate(...this.pending_note)
  }

  update_display(v?: boolean) {
    if (!v) v = this._display
    this.drawer.note.container.visible = v
    this.drawer.ln.container.visible = v
  }

  on_click() {
    if (psd.p?.pre_drag) return
    if (route.tab.value != 1) return
    if (NoteClipboard.clipboard.value.length) {
      this.diff.add_notes_with_undo(this.pending_note)
      NoteClipboard.clear()
      return
    }
    if (NoteType.w == 0) {
      return
    }
    if (this.hold_fixed) {
      if (!this.diff.add_notes_with_undo(this.pending_note)) notify.error('添加note失败。')
      this.len = 0
      this.hold_fixed = false
      this.hold_fixed_time = 0
    } else if (NoteType.hold.value) {
      this.hold_fixed = true
      this.hold_fixed_time = this.time
      this.recreate()
      return
    } else {
      if (!this.diff.add_notes_with_undo(this.pending_note)) notify.error('添加note失败。')
    }
  }
  on_right() {
    this.hold_fixed = false
    this.len = 0
    this.hold_fixed_time = 0
    NoteClipboard.clipboard.value = []
    NoteClipboard.clipboard_width = 0
    this.recreate()
    this.update_pending()
  }

  /** trigger on mousedown */
  pre_drag_start(note: ChartTypeV2.note) {
    this.pre_drag = note
  }

  pre_drag_end() {
    this.pre_drag = null
  }

  /* trigger on mousemove */
  drag_start(note: ChartTypeV2.note) {
    if (!this.pre_drag) return
    if (this.dragging) return

    this.dragging = true
    this.dragging_notes = NoteClipboard.selected.includes(note)
      ? [...NoteClipboard.selected]
      : [note]
    this.dragging_base_lane = Math.min(...this.dragging_notes.map((x) => x.lane))
    this.dragging_base_time = Math.min(...this.dragging_notes.map((x) => x.time))
    this.dragging_delta = note.time - this.dragging_base_time
    this.dragging_width = utils.range(
      this.dragging_notes
        .map((n) => {
          return [n.lane, n.lane + n.width]
        })
        .flat()
    )
    this.hold_fixed = false
    this.len = 0
    this.update_dragging_visible()
    this.recreate()
  }

  cancel_drag() {
    this.dragging = false
    this.pre_drag = null
    this.dragging_base_time = 0
    this.dragging_base_lane = 0
    this.dragging_notes = []
    this.dragging_delta = 0
    this.dragging_width = 0
    this.update_dragging_visible()
    this.recreate()
  }

  drop() {
    if (!this.dragging) return
    if (!this.diff.remove_note_with_undo(...this.dragging_notes)) {
      notify.error('删除note失败。')
      return this.cancel_drag()
    }
    if (!this.diff.add_notes_with_undo(this.pending_note)) {
      notify.error('添加note失败。')
    }
    this.cancel_drag()
  }

  update_dragging_visible() {
    // 拖拽中的音符由 Pending 自己的抽屉绘制，这里把原精灵临时隐藏
    this.diff_drawer.for_each_note((pair, note) => {
      const hide = this.dragging && this.dragging_notes.includes(note)
      pair.head.visible = !hide
      if (pair.tail) pair.tail.visible = !hide
    })
  }

  bind_clipboard() {
    NoteClipboard.copy = () => this.copy()
    NoteClipboard.cut = () => this.cut()
    NoteClipboard.paste = () => this.paste()
  }

  copy() {
    if (!this.select) return
    const minTime = Math.min(...NoteClipboard.selected.map((x) => x.time))
    const minLane = Math.min(...NoteClipboard.selected.map((x) => x.lane))
    NoteClipboard.clipboard.value = NoteClipboard.selected.map((x) => {
      return {
        ...x,
        time: x.time - minTime,
        lane: x.lane - minLane
      }
    })
    NoteClipboard.clipboard_width = utils.range(
      NoteClipboard.selected.map((x) => [x.lane, x.lane + x.width]).flat()
    )
    NoteClipboard.selected = []
    RefreshAll.refresh('select')
    psd.d?.recreate()
    this.recreate()
  }
  cut() {
    if (!this.select) return
    const min = Math.min(...this.select_raw.map((x) => x.time))
    NoteClipboard.clipboard.value = this.select_raw.map((x) => {
      return {
        ...x,
        time: x.time - min
      }
    })
    this.diff.remove_note_with_undo(...NoteClipboard.selected)
    NoteClipboard.selected = []
    this.recreate()
  }
  paste() {
    this.diff.add_notes_with_undo(this.pending_note)
    NoteClipboard.clipboard.value = []
    this.recreate()
  }
}
class Shadow {
  drawer: DrawerExtension<Graphics, ChartTypeV2.note>
  diff_drawer: DiffDrawer
  diff: Chart_diff
  chart: Chart
  width: number
  constructor(diff_drawer: DiffDrawer, width = 2) {
    this.width = width
    this.chart = diff_drawer.diff.chart
    this.diff = diff_drawer.diff
    this.diff_drawer = diff_drawer
    const lane_width = diff_drawer.sizing.lane_width
    this.drawer = new DrawerExtension(
      (note: ChartTypeV2.note) => {
        const gh = this.shadow_height(note)
        const gw = lane_width * note.width + 2 * width
        const g = new Graphics().rect(0, 0, gw, gh).fill('gold')
        g.x = this.diff_drawer.x_of(note.lane) - 10
        return g
      },
      {
        label: 'shadow',
        zIndex: 5,
        filters: [new BlurFilter({ strength: 5 })]
      }
    )
    psd.d = this
  }
  shadow_height(note: ChartTypeV2.note) {
    if ('len' in note) return note.len * mul.value + 0.5 * Skin.BaseHeight + 2 * this.width
    else return Skin.BaseHeight + 2 * this.width
  }
  update() {
    const c = this.chart.audio.current_time
    const m = mul.value
    this.drawer.update((g, i) => {
      const note = this.diff_drawer.diff.to_note(i)
      g.x = this.diff_drawer.x_of(note.lane) - this.width
      if ('len' in note) g.y = this.diff_drawer.get_y_ln(note.time, c, m, note.len) - this.width
      else g.y = this.diff_drawer.get_y(note.time, c, m) - this.width
    })
  }
  recreate() {
    this.drawer.recreate(...NoteClipboard.selected)
    this.update()
  }
  update_scale() {
    this.drawer.update((g, i) => {
      const note = this.diff_drawer.diff.to_note(i)
      g.height = this.shadow_height(note)
      if ('len' in note)
        g.y =
          this.diff_drawer.get_y_ln(note.time, this.chart.audio.current_time, mul.value, note.len) -
          this.width
      else
        g.y =
          this.diff_drawer.get_y(note.time, this.chart.audio.current_time, mul.value) - this.width
    })
  }
  hide() {
    this.drawer.container.visible = false
  }
  show() {
    this.drawer.container.visible = true
  }
}
class Select {
  rect: Graphics
  selecting = false
  start_time = 0
  base_x = 0
  drawer: DiffDrawer
  constructor(drawer: DiffDrawer) {
    this.rect = new Graphics({ label: 'select-rect' }).fill('#b8dcee')
    this.drawer = drawer
    this.rect.alpha = 0.6
    this.rect.visible = false
    this.rect.zIndex = 15
    drawer.app.stage.addChild(this.rect)
    this.rect.x = 0
    this.rect.y = 0
    this.drawer.add_on('audio-time-update', () => {
      this.update(pointer_last.x, this.drawer.mouse_time(pointer_last.y))
    })
    psd.s = this
  }
  on_mousedown(e: MouseEvent) {
    if (this.selecting) return
    if (NoteType.w != 0) return
    this.selecting = true
    this.rect.visible = true
    this.base_x = e.offsetX
    this.start_time = this.drawer.mouse_time(e.offsetY)
    document.addEventListener('mouseup', () => this.on_mouseup(pointer_last.x), {
      once: true
    })
  }
  update(mouseX: number, mousetime: number) {
    if (!this.selecting) return
    const height = Math.abs(mousetime - this.start_time) * mul.value
    const width = Math.abs(mouseX - this.base_x)
    const x = Math.min(mouseX, this.base_x)
    const y =
      this.drawer.get_y(
        Math.max(mousetime, this.start_time),
        this.drawer.chart.audio.current_time,
        mul.value
      ) +
      0.5 * Skin.height(this.drawer.sizing.lane_width)
    this.rect.clear()
    this.rect.rect(x, y, width, height).fill('#b8dcee')
  }
  on_mouseup(eX: number) {
    if (!this.selecting) return
    const diff = this.drawer.diff
    const mouse_time = this.drawer.event_time(pointer_last.y)

    // main select
    const bar_width = this.drawer.sizing.total_width - 100 - this.drawer.sizing.x_expand
    const max_lane = this.drawer.diff.max_lane.value
    const lane0 = ((eX - 50) / bar_width) * max_lane
    const lane1 = ((this.base_x - 50) / bar_width) * max_lane
    const lane_min = Math.min(lane0, lane1)
    const lane_max = Math.max(lane0, lane1)

    const time0 = Math.min(mouse_time, this.start_time) - 50
    const time1 = Math.max(mouse_time, this.start_time) + 50
    if (GlobalStat.func_keys.value.ctrl)
      NoteClipboard.selected.push(
        ...diff.notes.filter((n) => {
          if (n.time >= time0 && n.time <= time1) {
            if (NoteClipboard.selected.includes(n)) return false
            if (n.lane + 0.25 >= lane_min && n.lane + n.width - 0.25 <= lane_max) return true
          }
          return false
        })
      )
    else
      NoteClipboard.selected = diff.notes.filter((n) => {
        if (n.time >= time0 && n.time <= time1)
          if (n.lane + 0.25 >= lane_min && n.lane + n.width - 0.25 <= lane_max) return true
        return false
      })

    psd.d?.recreate()
    this.cleanup()
    RefreshAll.refresh('select')
  }
  cleanup() {
    this.selecting = false
    this.rect.visible = false
    this.base_x = 0
    this.start_time = 0
    this.rect.clear()
  }
}
export function editable_note_drawer(this: DiffDrawer, chart: Chart) {
  const diff = chart.diff
  const { lane_width } = this.sizing

  function change_select(n: ChartTypeV2.note) {
    if (NoteClipboard.selected.includes(n)) {
      utils.remove(NoteClipboard.selected, n)
    } else {
      NoteClipboard.selected.push(n)
    }
    shadow.recreate()
  }
  const editable = () => route.tab.value == 1 && chart.audio.paused
  let lastPlacement: string | null = null
  // 点击已有音符时等到松键再放置，以便区分叠放和移动。
  let stackClick: { x: number; y: number } | null = null
  let deleting: Set<ChartTypeV2.note> | null = null

  function canPaint() {
    return (
      editable() &&
      Storage.settings.drag_add &&
      NoteType.w > 0 &&
      !NoteType.h &&
      !pending.hold_fixed &&
      !pending.pre_drag &&
      !pending.dragging &&
      !select.selecting &&
      !NoteClipboard.clipboard.value.length
    )
  }

  function placementKey() {
    return [Math.floor(pending.time), pending.lane, NoteType.w, NoteType.snm].join('/')
  }

  function markForDeletion(sprite: Sprite) {
    const note = note_of(sprite)
    if (!note || !deleting || deleting.has(note)) return
    if (NoteClipboard.selected.includes(note)) {
      for (const selected of NoteClipboard.selected) deleting.add(selected)
    } else deleting.add(note)
  }

  function finishDeletion() {
    const notes = deleting
    deleting = null
    if (!notes || !editable()) return
    if (notes.size && !diff.remove_note_with_undo(...notes)) notify.error('删除note失败。')
    NoteClipboard.selected = NoteClipboard.selected.filter((note) => !notes.has(note))
    shadow.recreate()
    RefreshAll.refresh('select')
  }

  type SpriteWithNote = Sprite & { __sv_note?: ChartTypeV2.note | null; __sv_bound?: boolean }
  const note_of = (sprite: Sprite): ChartTypeV2.note | null =>
    (sprite as SpriteWithNote).__sv_note ?? null

  function _handle(sprite: Sprite) {
    sprite.on('click', (ev) => {
      const note = note_of(sprite)
      if (!note) return
      if (ev.ctrlKey) {
        change_select(note)
        ev.stopPropagation()
      }
    })
    sprite.on('mousedown', (ev) => {
      const note = note_of(sprite)
      if (!note || !editable() || pending.hold_fixed || ev.button != 0) return
      // 短音符工具允许在长条上直接落点。
      if (!ev.ctrlKey && !ev.altKey && (!('len' in note) || NoteType.h || NoteType.w == 0)) {
        pending.pre_drag_start(note)
      }
      ev.stopPropagation()
    })
    // Pixi 的 rightdown 先于原生 mousedown，单击也要记录按下时的音符。
    sprite.on('rightdown', (ev) => {
      if (!editable() || ev.ctrlKey) return
      deleting = new Set()
      markForDeletion(sprite)
    })
    sprite.on('mousemove', (ev) => {
      if (deleting && ev.buttons & 2 && editable()) markForDeletion(sprite)
    })
    sprite.eventMode = 'static'
  }

  /** 精灵被池化复用，事件只绑一次；音符对象每次 reset 时写到 sprite.__sv_note 上 */
  const bind_sprite = (sprite: Sprite) => {
    const s = sprite as SpriteWithNote
    if (s.__sv_bound) return
    s.__sv_bound = true
    _handle(sprite)
  }
  this.set_note_hook((pair) => {
    bind_sprite(pair.head)
    if (pair.tail) bind_sprite(pair.tail)
  })
  const shadow = new Shadow(this)
  const pending = new Pending(this, chart)
  const select = new Select(this)

  const listen_handle = () => {
    this.add_on('audio-time-update', () => {
      shadow.update()
    })
    this.add_on('fuck-shown', () => {
      shadow.update()
      this.update()
    })
    this.add_on('select-changed', () => {
      shadow.recreate()
      RefreshAll.refresh('select')
    })
    this.add_on('scale-changed', () => {
      shadow.update_scale()
    })
  }
  const __drawer = this
  function update_pending(e: { offsetX: number; offsetY: number; altKey: boolean }) {
    if (route.tab.value != 1) return
    if (!chart.audio.paused) return
    const mouse_time = __drawer.event_time(e.offsetY)
    if (!pending.dragging) {
      if (select.selecting) {
        return select.update(e.offsetX, __drawer.mouse_time(e.offsetY))
      }
    }
    if (pending.hold_fixed) {
      pending.len = Math.abs(mouse_time - pending.hold_fixed_time)
      if (mouse_time <= pending.hold_fixed_time) {
        // so the user is 倒着拉条
        pending.time = pending.hold_fixed_time - pending.len
      }
      pending.recreate()
      pending.update_pending()
      return
    }
    // this is initial value referring the % of the mouse
    const max_lane = diff.max_lane.value
    let lane: number = utils.clamp((e.offsetX - 50) / (max_lane * lane_width), 0, 1)
    const width = pending.pending_width
    lane = utils.clamp(Math.floor(lane * (diff.max_lane.value - width + 1)), 0, max_lane - width)

    if (e.altKey) pending.time = mouse_time
    else pending.time = diff.nearest(mouse_time)
    pending.lane = lane

    pending.display = pending.time >= 0
    pending.update_pending()
  }
  // 滚动和缩放只更新预览，连续放置仅在鼠标移动时触发。
  function reanchor() {
    if (
      !editable() ||
      !pending.display ||
      pending.dragging ||
      pending.hold_fixed ||
      select.selecting
    ) {
      pending.update_pending()
      return
    }
    update_pending({
      offsetX: pointer_last.x,
      offsetY: pointer_last.y,
      altKey: GlobalStat.func_keys.value.alt
    })
  }
  this.add_on('scale-changed', reanchor)
  this.add_on('audio-time-update', reanchor)

  function mousein() {
    pending.display = chart.audio.paused
  }
  function mouseout() {
    pending.display = false
  }
  utils.stopWatch(chart.audio.refs.paused, (v) => (pending.display = v))
  utils.stopWatch(NoteType.width, () => {
    pending.recreate()
    pending.update_pending()
    update_pending({ offsetX: pointer_last.x, offsetY: pointer_last.y, altKey: true })
  })

  const event_handle = () => {
    const canvas = this.app.canvas
    function cancelGesture() {
      window.removeEventListener('mouseup', releaseOutside)
      window.removeEventListener('blur', cancelGesture)
      lastPlacement = null
      stackClick = null
      deleting = null
      pending.pre_drag_end()
      if (pending.dragging) pending.cancel_drag()
      if (select.selecting) select.cleanup()
      shadow.show()
    }
    function releaseOutside(e: MouseEvent) {
      if (e.button == 2) finishDeletion()
      cancelGesture()
    }
    canvas.addEventListener(
      'mousemove',
      (e) => {
        if (!(e.buttons & 1)) {
          lastPlacement = null
          stackClick = null
          pending.pre_drag_end()
          if (pending.dragging) pending.cancel_drag()
        }
        if (pending.pre_drag && !pending.dragging && editable()) {
          if (stackClick && Math.hypot(e.offsetX - stackClick.x, e.offsetY - stackClick.y) < 3)
            return
          stackClick = null
          shadow.drawer.remove()
          pending.drag_start(pending.pre_drag)
        }
        if (!(e.buttons & 2)) deleting = null
        pointer_last.x = e.offsetX
        pointer_last.y = e.offsetY
        update_pending(e)
        if (lastPlacement === null || !canPaint() || !pending.display) return
        const key = placementKey()
        if (lastPlacement === key) return
        lastPlacement = key
        diff.add_notes_with_undo(pending.pending_note)
      },
      true
    )
    canvas.addEventListener('mouseenter', mousein)
    canvas.addEventListener('mouseleave', mouseout)
    canvas.addEventListener('contextmenu', (e) => e.preventDefault())
    canvas.addEventListener('mousedown', (e) => {
      if (!editable() || (e.button != 0 && e.button != 2)) return
      window.addEventListener('mouseup', releaseOutside)
      window.addEventListener('blur', cancelGesture)
      if (e.button == 2) {
        if (e.ctrlKey) return
        deleting ??= new Set()
        pending.on_right()
        return
      }
      pointer_last.x = e.offsetX
      pointer_last.y = e.offsetY
      update_pending(e)
      if (!e.ctrlKey && pending.display) {
        if (
          pending.pre_drag &&
          Storage.settings.allow_note_overlap &&
          (NoteType.w > 0 || NoteClipboard.clipboard.value.length)
        ) {
          stackClick = { x: e.offsetX, y: e.offsetY }
        } else {
          lastPlacement = canPaint() ? placementKey() : null
          pending.on_click()
        }
      }
      if (!pending.pre_drag) select.on_mousedown(e)
    })
    canvas.addEventListener('mouseup', (e) => {
      if (e.button == 2) finishDeletion()
      if (e.button == 0) {
        if (editable() && stackClick && pending.pre_drag && !e.ctrlKey) {
          pending.pre_drag_end()
          pending.on_click()
        } else if (editable()) pending.drop()
        select.on_mouseup(e.offsetX)
      }
      cancelGesture()
    })
  }
  return {
    shadow,
    pending: pending,
    listen_handle,
    event_handle
  }
}
