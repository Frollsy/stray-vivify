import { TimingMap } from '../engine/timing-map'
import { computed, ComputedRef, onUnmounted, Ref, ref, shallowRef, toRaw } from 'vue'
import { Chart, ms } from './chart'
import { utils } from '../utils'
import { Storage } from '@renderer/core/storage'
import { notify } from '@renderer/core/misc/notify'
import { FrameRate } from '@renderer/core/misc/frame-rates'
import { calc_stats } from '@renderer/core/chart/calc-stat'
import { ChartTypeV2 } from '@preload/chart-types'
import { EventHub, StopClass } from '@renderer/core/misc/eventhub'
import { RefreshAll } from '@renderer/core/misc/refresh-all'
import { aiMod } from '@renderer/core/chart/ai-mod'
import { NoteClipboard } from '@renderer/core/misc/note-clipboard'

function parse_type(v: string) {
  switch (v) {
    case 'n':
      return 0
    case 'b':
      return 1
    case 'h':
      return 2
    case 'm':
      return 6
    case 'mb':
      return 7
    case 's':
      return 8
    case 'p':
      return 3
    default:
      throw new Error('Unknown Type.' + v)
  }
}

/**
 * 一行 .vsc 的类型号。
 * 宽 3 / 4 用 IC 扩展：9/10 普通、11/12 strict（编辑器里就是 S 开关）、13/14 地雷（B 开关）。
 */
function note_type_of(note: ChartTypeV2.normal_note): number {
  if (note.width >= 3) {
    const base = note.width === 3 ? 9 : 10
    if (note.snm === 1) return base + 4
    if (note.snm === 2) return base + 2
    return base
  }
  if (note.width === 1) return note.snm === 2 ? 8 : note.snm === 1 ? 6 : 0
  return note.snm === 2 ? 8 : note.snm === 1 ? 7 : 1
}

/**
 * 宽条只有「靠左 / 靠右」两种，靠右在 .vsc 里固定写 3（写别的值都按靠左读），
 * 4 宽忽略轨道字段、统一写 0（统计会读它）。
 */
function note_lane_of(note: ChartTypeV2.normal_note): number {
  if (note.width >= 4) return 0
  if (note.width === 3) return note.lane >= 1 ? 3 : 0
  return note.lane
}

function note_to_vsc_line(note: ChartTypeV2.note): string {
  if ('len' in note) {
    return `${note.time.toFixed(2)},2,${note.lane},${(note.time + note.len).toFixed(2)}`
  }
  return `${note.time.toFixed(2)},${note_type_of(note)},${note_lane_of(note)}`
}
function is_note(v: ChartTypeV2.note): v is ChartTypeV2.normal_note {
  return 'snm' in v
}
function fix_note(v: ChartTypeV2.note) {
  if ('len' in v) {
    if (v.len == 0) {
      // @ts-expect-error
      delete v.len
      // @ts-expect-error
      v.snm = 0
    }
  } else {
    if (v.width == 1) {
      // fix for note {width1 but S}
      if (v.snm == 2) v.snm = 0
    }
  }
}

/**
 * 二分查找：在按 time 升序排列的 timing 列表中，返回满足 `timing[i].time <= t`
 * 的最大下标；若所有 timing.time 都大于 t，返回 -1。
 * 等价于 `timing.findLastIndex((v) => v.time <= t)`，但复杂度为 O(log n)。
 */
function bsearch_last_le(timing: ChartTypeV2.timing[], t: number): number {
  let lo = 0
  let hi = timing.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (timing[mid].time <= t) {
      ans = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return ans
}

/** 首个 key(x) >= v 的下标（arr 按 key 升序） */
function lower_bound_by<T>(arr: T[], v: number, key: (x: T) => number): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (key(arr[mid]) < v) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** 首个 key(x) > v 的下标（arr 按 key 升序） */
function upper_bound_by<T>(arr: T[], v: number, key: (x: T) => number): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (key(arr[mid]) <= v) lo = mid + 1
    else hi = mid
  }
  return lo
}

function lower_bound_number(arr: number[], v: number): number {
  return lower_bound_by(arr, v, (x) => x)
}

function upper_bound_number(arr: number[], v: number): number {
  return upper_bound_by(arr, v, (x) => x)
}

/** 取 [a, b] 区间内的 [time, value] 对（闭区间，返回新数组、元素复用） */
function slice_pairs<T extends [number, number]>(arr: T[], a: number, b: number): T[] {
  const from = lower_bound_by(arr, a, (x) => x[0])
  const to = upper_bound_by(arr, b, (x) => x[0])
  const out: T[] = []
  for (let i = from; i < to; i++) out.push(arr[i])
  return out
}

export class Chart_diff extends StopClass {
  static all: WeakSet<Chart_diff> = new WeakSet()
  chart: Chart
  counts: Ref<{
    chip: number
    bpm: number
    hold: number
    bomb: number
    hold_bumper: number
    bumper: number
    total: number
    total1: number
    avg_density: number
    s: number
    min_bpm: number
    max_bpm: number
    main_bpm: number
  }>
  diff_index: Ref<number>
  undo: (() => void)[][]
  redo: (() => void)[][]
  /**
   * 可见集的惰性缓存。0009 之后音符渲染由引擎 Scene 负责，这里只为调试/旧调用方保留，
   * 不再每 `pooling.interval` 做一次全表 filter（27 万音符时那是 5 ms 级开销）。
   */
  #shown_cache: ChartTypeV2.note[] | null = null
  #shown_key = ''
  last_update: number
  // 小节线
  bar_list: ms[]
  private beatMap?: TimingMap

  // which is for note之间的X分音
  // 我想做一个和pjsk.moe那种差不多的谱面导出所以加了一个分音的list
  ticks: [ms, number][]
  section_list: ms[]
  shown_timing_list: {
    // 小节
    bar_list: [ms, number][]
    // 分音线
    beat_list: [ms, number][]
    // reagain要的拍号
    section_list: [ms, number][]
    // 右边的xx分音
    ticks: [ms, number][]
  }
  shown_timing: ChartTypeV2.timing[]
  current_timing: ComputedRef<number>
  density_data: Ref<number[]>
  density_path: Ref<string>
  density_signal: AbortController = new AbortController()
  density_last: Promise<string> | null = null

  on_operating: boolean
  operating_fns: (() => void)[]
  /**
   * 音符集合的变更代数。渲染层（引擎 Scene）靠它判断是否需要重绑可见集：
   * 只有真正改过音符时才 +1，避免每帧做一次 O(n) 的比对。
   */
  notes_version = 0

  sr: Ref<ChartTypeV2.SongStats>
  max_lane: Ref<number>
  ai_mod = shallowRef<[number, string][]>([])

  constructor(chart: Chart, index?: number) {
    super()
    this.chart = chart
    this.diff_index = ref(index ?? 0)
    this.counts = ref({
      chip: 0,
      bpm: 0,
      hold: 0,
      bomb: 0,
      hold_bumper: 0,
      bumper: 0,
      s: 0,
      total: 0,
      total1: 0,
      avg_density: 0,
      min_bpm: 0,
      max_bpm: 0,
      main_bpm: 0
    })
    this.undo = []
    this.redo = []
    this.last_update = 0
    this.bar_list = []
    this.section_list = []
    this.shown_timing_list = {
      bar_list: [],
      beat_list: [],
      ticks: [],
      section_list: []
    }
    this.shown_timing = []
    this.current_timing = computed(
      () => this.timing_of_time(this.chart.audio.refs.current_ms.value).ix
    )
    this.density_data = ref([0])
    this.density_path = ref('')

    this.ticks = []

    this.on_operating = false
    this.operating_fns = []

    this.sr = ref({
      note: 0,
      speed: 0,
      tech: 0,
      fill: 0,
      multi: 0,
      total_v2: 0,
      total_v3: 0,
      sr: 0
    })
    this.max_lane = ref(4)
    this.calc_max_lane()

    if (index == undefined)
      this.watch(this.diff_index, () => {
        this.update_on_diff_index()
      })
    Chart_diff.all.add(this)

    this.add_stop(EventHub.on('audio-time-update', () => this.update()))
  }
  get diff() {
    return this.chart.diffs[this.diff_index.value]
  }

  get notes() {
    return this.diff.notes
  }

  set notes(v: ChartTypeV2.note[]) {
    this.diff.notes = v
    this.notes_version++
    this.update_diff_counts()
  }

  get diff1() {
    return this.diff.meta.diff1
  }

  set diff1(v: string) {
    this.diff.meta.diff1 = v
    this.chart.set_header_name()
    RefreshAll.refresh('diff-choice')
  }

  get diff2() {
    return this.diff.meta.diff2
  }

  set diff2(v: string) {
    this.diff.meta.diff2 = v
    this.chart.set_header_name()
    RefreshAll.refresh('diff-choice')
  }
  get rating() {
    return this.diff.meta.rating
  }
  set rating(v) {
    this.diff.meta.rating = v
  }
  get rating_string() {
    return this.rating.toString()
  }
  set rating_string(v: string) {
    this.rating = parseFloat(v)
  }

  get charter() {
    return this.diff.meta.charter
  }

  set charter(v: string) {
    this.diff.meta.charter = v
  }

  get timing() {
    return this.diff.timing
  }

  set timing(v: ChartTypeV2.timing[]) {
    this.diff.timing = v.toSorted((a, b) => a.time - b.time)
  }

  get visible(): [number, number] {
    return [
      this.chart.audio.current_time - Storage.settings.pooling.ahead,
      this.chart.audio.current_time +
        Storage.computes.visible.value +
        Storage.settings.pooling.ahead
    ]
  }

  get toRaw() {
    return toRaw(this.notes)
  }

  get current_density() {
    const now = this.chart.audio.current_time
    const ahead = Storage.settings.pooling.ahead
    let count = 0
    // 用区间查询代替「全表 filter 出可见集再筛」；长条回看 ahead 这段（与旧窗口左界一致）
    this.for_each_in_range(now - ahead, now + 500, (n) => {
      if ('snm' in n && n.snm == 1) return
      if ('len' in n) {
        if (n.time + n.len > now && n.time < now) count++
      } else if (Math.abs(now - n.time) < 500) {
        count++
      }
    })
    return count
  }

  /** 可见集（惰性计算；按时间窗口 + 变更代数缓存） */
  get shown(): ChartTypeV2.note[] {
    const [t0, t1] = this.visible
    const key = t0 + ':' + t1 + ':' + this.notes_version
    if (this.#shown_cache !== null && this.#shown_key === key) return this.#shown_cache
    const out: ChartTypeV2.note[] = []
    this.for_each_in_range(t0, t1, (n) => {
      if (this.isVisible(n, [t0, t1])) out.push(n)
    })
    // 左界之外仍在画面上的长条
    this.for_each_in_range(t0 - Storage.settings.pooling.ahead, t0, (n) => {
      if ('len' in n && n.time + n.len > t0) out.push(n)
    })
    this.#shown_cache = out
    this.#shown_key = key
    return out
  }

  get get_note() {
    const x = this
    return function (ix: number): ChartTypeV2.note {
      return x.notes[ix]
    }
  }

  get to_note() {
    const x = this
    return function (v: number | ChartTypeV2.note) {
      if (typeof v == 'number') return x.notes[v]
      else return v
    }
  }

  static createDiff(): ChartTypeV2.diff {
    return {
      notes: [],
      timing: [{ time: 0, bpm: 120, num: 4, den: 4 }],
      meta: {
        diff_name: '',
        diff1: ['Finale', 'Encore', 'Backstage', 'Terminal'][Math.floor(Math.random() * 4)],
        diff2: Math.floor(Math.random() * 20) + '+',
        charter: Storage.data.value.username ?? '???',
        rating: 1.31
      }
    }
  }

  static validate_notes(notes: ChartTypeV2.note[]) {
    return notes.map((x) => {
      if (x.width == 1 && is_note(x))
        return {
          lane: Math.max(x.lane, 0),
          time: x.time,
          width: 1,
          snm: x.snm == 2 ? 0 : x.snm,
          group: x.group
        }
      if (!is_note(x)) {
        if (x.len == 0) {
          return {
            lane: x.lane,
            time: x.time,
            width: x.width,
            snm: 0,
            group: x.group
          }
        }
      }
      return x
    })
  }

  static validate_timing(timing: ChartTypeV2.timing[]) {
    return timing
      .map((x) => {
        if (x.bpm <= 0) return { ...x, bpm: 120 }
        return x
      })
      .sort((a, b) => a.time - b.time)
  }

  static to_vsc(diff: ChartTypeV2.diff) {
    return this.to_vsc_grouped(diff).map((x) => x.text)
  }

  /**
   * 带时间组的导出：返回「行 + 所属组」的列表，`to_vsc` 与
   * "按组拆分文件"之类的新导出都走这里，避免两套序列化。
   */
  static to_vsc_grouped(diff: ChartTypeV2.diff) {
    const out: { text: string; group?: number }[] = []
    for (const note of diff.notes) {
      out.push({ text: note_to_vsc_line(note), group: note.group })
    }
    // BPM 行不归组：timinggroup 里改 BPM 是另一套语义，这里保持原样
    for (const t of diff.timing) {
      out.push({
        text: `${t.time.toFixed(2)},${parse_type('p')},0,b:${t.bpm}|t:${t.time.toFixed(2)}|v:undefined|s:undefined`
      })
    }
    return out.toSorted((a, b) => parseFloat(a.text) - parseFloat(b.text))
  }

  /** 导出成完整文本（含 timinggroup 块） */
  static to_vsc_text(diff: ChartTypeV2.diff) {
    const lines = this.to_vsc_grouped(diff)
    const groups = new Map<number, string[]>()
    for (const line of lines) {
      if (line.group === undefined) continue
      if (!groups.has(line.group)) groups.set(line.group, [])
      groups.get(line.group)!.push(line.text)
    }
    const meta = new Map<number, ChartTypeV2.note_group>()
    for (const g of diff.groups ?? []) meta.set(g.id, g)

    // 在某个组的第一个音符处开块：整体按时间走，块内只放这一组的行
    const text: string[] = []
    const emitted = new Set<number>()
    for (const line of lines) {
      if (line.group === undefined) {
        text.push(line.text)
        continue
      }
      if (emitted.has(line.group)) continue
      emitted.add(line.group)
      const m = meta.get(line.group)
      text.push(`timinggroup(id=${line.group}${m?.noinput ? ',noinput' : ''}){`)
      text.push(...groups.get(line.group)!)
      text.push('}')
    }
    return text
  }

  static useCreateDiff(ch: Chart, index: number) {
    const diff = new Chart_diff(ch, index)
    onUnmounted(() => {
      diff.stop()
    })
    return diff
  }

  static calc_max_lane(diff: ChartTypeV2.diff) {
    if (diff?.override?.max_lane) {
      return diff.override.max_lane
    }
    let max = Storage.settings.min_lane
    const n = diff.notes
    for (let i = 0; i < n.length; i++) {
      max = Math.max(n[i].lane + n[i].width, max)
    }
    return max
  }

  update_meter() {
    this.update_t(this.visible)
  }

  update_on_diff_index() {
    console.log('update_on_diff_index')
    this.chart.set_header_name()
    this.calc_density()
    this.update_density_path()
    this.update_timing_list()
    this.sort_notes()
    this.calc_max_lane()
    this.update_sr()
    RefreshAll.refresh('svg-lane')
    utils.nextFrame().then(() => this.force_fuck())
  }

  // dontInterrupt: assign to true to not interrupt user's click
  async update_density_path(dontInterrupt: boolean = false) {
    if (this.density_last) {
      if (dontInterrupt) return
      this.density_signal.abort('hahahaha the new one has came')
      console.log(await this.density_last)
    }
    const path = this.density_path
    const data = this.density_data
    path.value = 'M 20 240'
    const max = utils.reduce_max(toRaw(data.value))
    if (data.value.findIndex((v) => v > 0) == -1) return
    const dx = 300 / data.value.length
    const dt = dontInterrupt ? 0 : dx * 5
    const d = utils.deepCopy(toRaw(data.value))

    this.density_signal = new AbortController()
    const signal = this.density_signal.signal
    this.density_last = (async () => {
      for (let i = 0; i < d.length; i++) {
        if (signal.aborted) return '[density path] aborted'
        const y = 240 - Math.floor((d[i] / max) * 230)
        path.value += `L ${(dx * i + 20).toFixed(3)} ${y} `
        await utils.wait(dt)
      }
      return '[density path] fulfilled'
    })()
  }

  calc_max_lane() {
    this.max_lane.value = Chart_diff.calc_max_lane(this.diff)
  }

  /* 小节线，拍号线 */
  update_bar_section_list() {
    this.bar_list = []
    this.section_list = []
    const tolerance = Storage.settings.beat_tolerance
    const v = this.timing
    for (let i = 0; i < v.length; i++) {
      const part = v[i]
      const time_per_bar = (60 / part.bpm) * part.num * 1000
      const time_per_section = (60 / part.bpm) * part.den * 250
      const part_end = this.timing_end_time(part, v, this.chart.audio.length)
      for (let time = part.time; time < part_end - tolerance; time += time_per_bar) {
        this.bar_list.push(time)
      }
      for (let time1 = part.time; time1 < part_end - tolerance; time1 += time_per_section) {
        this.section_list.push(time1)
      }
    }
  }

  // 仅在时轴变化时重建索引。切换分音时只计算当前可见区间。
  update_beat_line_list() {
    this.beatMap = this.timing.length ? new TimingMap(this.timing) : undefined
  }

  private visibleBeats([start, end]: [number, number]): [ms, number][] {
    const length = this.chart.audio.length
    if (!this.beatMap || start >= length) return []
    const lines = this.beatMap.beatLinesInRange(start, Math.min(end, length), Storage.settings.meter)
    // DrawerExtension 按数组引用复用图形，保留相邻窗口中未改变的线。
    const previous = new Map(this.shown_timing_list.beat_list.map((line) => [line[0], line]))
    const beats: [ms, number][] = []
    for (const { time, level } of lines) {
      if (time >= length) break
      const old = previous.get(time)
      beats.push(old && old[1] === level ? old : [time, level])
    }
    return beats
  }

  /**
   * Update bar/beat/ticks
   * should be called when diff.timing changed
   */
  update_timing_list() {
    this.update_bar_section_list()
    this.update_beat_line_list()
    this.update_tick_list()
  }

  sort_notes() {
    this.notes = this.toRaw.toSorted(utils.sort_notes)
  }

  timing_end_time(t: ChartTypeV2.timing, timing: ChartTypeV2.timing[], max = Infinity) {
    const idx = timing.findIndex((v) => t.time == v.time)
    if (idx === -1) throw new Error()
    else if (idx == timing.length - 1) return max
    else return timing[idx + 1].time
  }

  timing_end(t: ChartTypeV2.timing) {
    return this.timing_end_time(t, this.timing, this.chart.audio.length)
  }

  update_diff_counts() {
    const v = this.diff
    const count = {
      chip: 0,
      bumper: 0,
      hold: 0,
      hold_bumper: 0,
      bomb: 0,
      s: 0
    }
    for (const note of v.notes) {
      if ('len' in note) {
        if (note.width == 1) count.hold += 1
        else count.hold_bumper += 1
      } else {
        if (note.snm == 1) {
          count.bomb += 1
          continue
        } else if (note.snm == 2) {
          count.s += 1
          count.bumper += 1
          continue
        }
        if (note.width == 1) count.chip += 1
        else count.bumper += 1
      }
    }
    this.counts.value.chip = count.chip
    this.counts.value.bumper = count.bumper
    this.counts.value.hold = count.hold
    this.counts.value.hold_bumper = count.hold_bumper
    this.counts.value.bomb = count.bomb
    this.counts.value.s = count.s
    this.counts.value.bpm = this.timing.length - 1
    this.counts.value.total = v.notes.length + count.hold
    this.counts.value.total1 = v.notes.length

    this.counts.value.avg_density = this.counts.value.total / (this.chart.audio.length / 1000)

    // 原来：先 map 出 bpms 再 Math.min(...) 展开，再 map 出 [end, timing] 对，
    // 其中 timing_end_time 内部又做了一次 findIndex —— O(t²) 且大数组展开有爆栈风险。
    // 单次遍历即可，语义保持不变（main_bpm 取「结束时间最晚」的那一段）。
    const timing = this.timing
    let min_bpm = Infinity
    let max_bpm = -Infinity
    let main_bpm = 0
    let main_end = -Infinity
    for (let i = 0; i < timing.length; i++) {
      const bpm = timing[i].bpm
      if (bpm < min_bpm) min_bpm = bpm
      if (bpm > max_bpm) max_bpm = bpm
      const end = i + 1 < timing.length ? timing[i + 1].time : this.chart.audio.length
      if (end > main_end) {
        main_end = end
        main_bpm = bpm
      }
    }
    this.counts.value.min_bpm = timing.length ? min_bpm : 0
    this.counts.value.max_bpm = timing.length ? max_bpm : 0
    this.counts.value.main_bpm = timing.length ? main_bpm : 0
  }

  set_diff(v: ChartTypeV2.diff) {
    utils.less_assign(this, v as Partial<Chart_diff>)
    this.calc_max_lane()
  }

  add_note_with_undo(v: ChartTypeV2.note) {
    const r = this.add_note(v)
    if (r)
      this.push_undo(() => {
        this.undo_add(v)
      })
    return r
  }

  add_notes_with_undo(v: ChartTypeV2.note[]) {
    const r: boolean[] = []
    const undo: (() => void)[] = []
    for (let i = 0; i < v.length; i++) {
      const added = this.add_note(v[i])
      r.push(added)
      if (!added) continue
      undo.push(() => {
        this.undo_add(v[i])
      })
    }
    if (!undo.length) return false
    this.push_undo(() => {
      undo.forEach((v) => v())
    })
    this.force_fuck()
    return r.every((v) => v)
  }

  remove_note_with_undo(...v: ChartTypeV2.note[] | number[]) {
    const notes: ChartTypeV2.note[] = []
    v.forEach((ele: ChartTypeV2.note | number) => {
      if (typeof ele == 'number') {
        notes.push(this.notes[ele])
      } else {
        notes.push(ele)
      }
    })
    const removed = notes.filter((ele) => this.remove_note(ele))
    if (!removed.length) return false
    this.push_undo(() => {
      // 1.3.0 这里原本调用 this.undo_add(ele)，而 undo_add 的语义是「删除」，
      // 于是撤销一次删除什么都不会发生（音符凭空消失）。这里恢复成「加回去」，
      // 并把 redo 方向按组登记，避免 20 个音符产生 20 条独立 redo。
      for (const ele of removed) this.insertNote(ele)
      this.push_redo(() => {
        this.remove_note_with_undo(...removed)
      })
    })
    this.fuck_shown(this.chart.audio.current_time, true)
    return removed.length === notes.length
  }

  undo_add(v: ChartTypeV2.note) {
    this.remove_note(v)
    this.push_redo(() => {
      this.redo_add(v)
    })
  }

  undo_remove(v: ChartTypeV2.note) {
    this.insertNote(v)
    this.push_redo(() => {
      this.redo_remove(v)
    })
  }

  redo_add(v: ChartTypeV2.note) {
    this.insertNote(v)
    this.push_undo(() => this.undo_add(v))
  }

  redo_remove(v: ChartTypeV2.note) {
    this.remove_note_with_undo(v)
  }

  // find the nearest beat-line
  // round - whether to round up/down (which could be later)
  //   or only floor down (only find early pos)
  nearest(t: ms, round = true): ms {
    const bpm = this.bpm_of_time(t)
    if (!bpm) throw new Error('No bpm found???')
    const passed = t - bpm.time
    const per_beat = (240 / (bpm.bpm * Storage.settings.meter)) * 1000
    if (round) return Math.round(Math.round(passed / per_beat) * per_beat + bpm.time)
    else return Math.round(Math.floor(passed / per_beat) * per_beat + bpm.time)
  }

  /**
   * @returns t if |nearest - t| less than threshold, and the-nearest if gt threshold
   * */
  nearest_threshold(t: ms, threshold: ms) {
    const nearest = this.nearest(t)
    if (Math.abs(t - nearest) <= threshold) return nearest
    else return t
  }

  bpm_of_time(time: ms) {
    if (time <= 0) time = 0
    const ix = bsearch_last_le(this.timing, time)
    return ix >= 0 ? this.timing[ix] : this.timing[0]
  }
  timing_of_time(time: ms) {
    if (time <= 0) time = 0
    const ix = Math.max(bsearch_last_le(this.timing, time), 0)
    return {
      timing: this.timing[ix],
      ix: ix
    }
  }

  push_undo(fn: () => void) {
    if (this.on_operating) this.operating_fns.push(fn)
    else this.undo.push([fn])
    while (this.undo.length >= 20) this.undo.shift()
  }

  execute_undo() {
    const fns = this.undo.pop()
    if (fns) {
      fns.forEach((fn) => fn())
    }
  }

  push_redo(fn: () => void) {
    if (this.on_operating) this.operating_fns.push(fn)
    else this.redo.push([fn])
    while (this.redo.length >= 20) this.redo.shift()
  }

  execute_redo() {
    const fns = this.redo.pop()
    if (fns) fns.forEach((fn) => fn())
  }

  fuck_shown(t: number, force = false) {
    if (force ? false : Math.abs(t - this.last_update) < Storage.settings.pooling.interval) return
    FrameRate.fuck_shown.start()
    // 不再在这里做全表 filter：可见集由引擎 Scene 维护，diff.shown 改为惰性 getter。
    // 这里只负责「窗口变了」这件事的通知，以及网格线列表的刷新。
    this.last_update = t
    FrameRate.fuck_shown.end()
    this.update_t(this.visible)
    EventHub.dispatch('fuck-shown')
  }

  update_t(visible: [number, number]) {
    const is_circle = Storage.settings.record_field.show_circles
    // 下面四个列表都按时间升序，用二分切片代替「整曲 filter」：
    // 输出逐值不变，但代价从 O(全部线数) 降到 O(log n + 窗口内线数)。
    // 27 万音符的谱面上，ticks 长度可以到几万条，整曲 filter 是每 500ms 一次的重活。
    const tick_visible: [number, number] = is_circle
      ? [visible[0], visible[1] + 3000]
      : visible

    const bar_from = lower_bound_number(this.bar_list, visible[0])
    const bar_to = upper_bound_number(this.bar_list, visible[1])
    const bar_list: [ms, number][] = []
    for (let i = bar_from; i < bar_to; i++) bar_list.push([this.bar_list[i], i])

    const sec_from = lower_bound_number(this.section_list, visible[0])
    const sec_to = upper_bound_number(this.section_list, visible[1])
    const section_list: [ms, number][] = []
    for (let i = sec_from; i < sec_to; i++) section_list.push([this.section_list[i], i])

    this.shown_timing_list = {
      bar_list,
      beat_list: this.visibleBeats(visible),
      ticks: slice_pairs(this.ticks, tick_visible[0], tick_visible[1]),
      section_list
    }
    this.shown_timing = this.timing.filter((x) => utils.between(x.time, visible))
  }

  isVisible(n: ChartTypeV2.note, visible: [number, number]): boolean {
    if (utils.between(n.time, visible)) return true
    if ('len' in n) {
      return n.time < visible[0] && n.time + n.len > visible[0]
    }
    return false
  }

  add_timing(timing: ChartTypeV2.timing) {
    let same = this.timing.findIndex((tp) => Math.abs(tp.time - timing.time) < 50)
    if (same != -1) {
      notify.error('已有相同时间点的timing。')
      return same
    }
    this.timing.push(timing)
    this.timing.sort((a, b) => a.time - b.time)
    return -1
  }

  validate_chart() {
    this.notes = Chart_diff.validate_notes(this.notes)
    if (this.timing.some((x) => x.bpm <= 0)) this.timing = Chart_diff.validate_timing(this.timing)
  }

  calc_density() {
    FrameRate.calc_density.start()
    const max_count = Storage.settings.density_data_count
    const per_length = this.chart.audio.length / max_count
    const d: number[] = Array(max_count).fill(0)
    const notes = toRaw(this.notes)
    for (let i = 0; i < notes.length; i++) {
      d[Math.floor(notes[i].time / per_length)] += 1
    }
    for (let i = 0; i < d.length; i++) {
      d[i] = (d[i] / per_length) * 1000
    }
    this.density_data.value = d.slice(0, max_count)
    FrameRate.calc_density.end()
  }

  update() {
    this.fuck_shown(this.chart.audio.current_time)
  }

  sort_timing() {
    this.timing.sort((a, b) => a.time - b.time)
  }

  push_timing(idx: number, delta: number) {
    const end = this.timing_end(this.timing[idx])
    for (let i = 0; i < this.notes.length; i++) {
      if (utils.between(this.notes[i].time, [this.timing[idx].time, end])) {
        this.notes[i].time += delta
      }
    }
    this.timing[idx].time += delta
  }

  push_timing_all(idx: number, delta: number) {
    for (let i = 0; i < this.notes.length; i++) {
      if (this.notes[i].time > this.timing[idx].time) {
        this.notes[i].time += delta
      }
    }
    for (let i = 0; i < this.timing.length; i++) {
      if (this.timing[i].time > this.timing[idx].time) {
        this.timing[i].time += delta
      }
    }
    this.timing[idx].time += delta
    this.update_bar_section_list()
    this.update_beat_line_list()
  }

  update_sr() {
    if (!Storage.settings.song_stats) return
    this.sr.value = calc_stats(this.diff, this.chart.audio.length)
  }

  get_beat_string(time: number) {
    const { beat_at, den } = this.get_beat_info(time)
    let str = ''
    if (Storage.settings.bar_from_0) str = `${beat_at.toFixed(2)}`
    else str = `${(beat_at + 1).toFixed(2)}`
    if (den != 4) str += `/${den}`
    return str
  }

  get_beat_info(time: number) {
    const t = this.timing[0].time
    time = Math.max(t, time)

    // 2. 获取该小节的 timing 信息（使用小节起始时刻）
    const { bpm, den } = this.bpm_of_time(time)

    // the time of last bar
    const last_bar = Math.max(
      0,
      this.section_list.findLastIndex((x) => x <= time)
    )

    const quarterNoteMs = 60_000 / bpm
    const beatMs = quarterNoteMs * (4 / den) // 一拍（den 分音符）的毫秒数

    const offsetMs = Math.abs(time - this.section_list[last_bar])
    const beatOffset = offsetMs / beatMs

    return {
      beat_at: beatOffset + last_bar,
      den: den
    }
  }

  beat_to_time(beat: number) {
    return this.section_list[beat] ?? 0
  }

  update_tick_list() {
    this.ticks = []
    const v = this.timing
    const all_times = [...new Set(this.notes.map((v) => v.time))]
    for (let i = 0; i < v.length; i++) {
      const part = v[i]
      // ms
      const time_per_4 = 60000 / part.bpm
      const part_end = this.timing_end_time(part, v)
      const part_index_start = all_times.findIndex((v) => v >= part.time)
      const part_index_end = all_times.findIndex((v) => v >= part_end) - 1
      const part_times =
        i == 0
          ? all_times.slice(0, part_index_end)
          : all_times.slice(part_index_start, part_index_end)

      // here got a len-1 'cause i want to make the last independently fucked
      for (let j = 0; j < part_times.length - 1; j++) {
        let tick = 24e4 / (part_times[j + 1] - part_times[j]) / part.bpm
        if (tick > 128) continue
        // if it's a tick longer than 3' then fuck it away i dont need fuck you fuck you
        if (tick < 3) tick = 0
        this.ticks.push([part_times[j], Math.round(tick)])
      }
      const tick = (time_per_4 / (part_end - part_times[part_times.length - 1])) * 4
      if (tick > 2 && tick < 256)
        this.ticks.push([part_times[part_times.length - 1], Math.round(tick)])
    }
  }

  get_beat_length(time: number, len: number) {
    const bpm = this.bpm_of_time(time)
    return len / (60000 / bpm.bpm)
  }

  force_fuck() {
    this.fuck_shown(this.chart.audio.current_time, true)
  }

  // 自动保存会替换音符对象，而镜像等操作会原地修改音符。
  // 按检查实际使用的字段比较，兼顾这两种情况。
  private checkedNotes = new Float64Array(0)
  private checkedNearest = NaN

  check_aimod(force = false) {
    const notes = this.toRaw
    const nearest = Storage.settings.nearest
    if (this.checkedNotes.length !== notes.length * 5) {
      this.checkedNotes = new Float64Array(notes.length * 5)
      force = true
    }
    const prev = this.checkedNotes
    let changed = force || nearest !== this.checkedNearest
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i]
      const j = i * 5
      const len = 'len' in n ? n.len : -1
      const snm = 'snm' in n ? n.snm : -1
      const time = n.time ?? -Infinity
      if (
        prev[j] === time &&
        prev[j + 1] === n.lane &&
        prev[j + 2] === n.width &&
        prev[j + 3] === len &&
        prev[j + 4] === snm
      ) continue
      changed = true
      prev[j] = time
      prev[j + 1] = n.lane
      prev[j + 2] = n.width
      prev[j + 3] = len
      prev[j + 4] = snm
    }
    if (!changed) return
    this.ai_mod.value = aiMod(this.diff, nearest)
    this.checkedNearest = nearest
  }

  // idk why im going to make this stupid thing, but you know that's kind of shitposting
  /**
   * Shuffle the lanes of the given notes using the event / flag mechanism.
   *
   * Only the lane is rolled again: time / width / len / snm are kept, so the
   * rhythm stays exactly the same. The lane range is computed from the notes
   * themselves.
   *
   * LNs reserve their lanes from head to tail (`flags`), while notes that don't
   * keep a lane (chips / 0-length LNs) only reserve the timestamp they belong
   * to (`instant_flag`). Both flags are taken into account when looking for a
   * free lane, and `instant_flag` is reset whenever the timestamp moves by more
   * than `Storage.settings.nearest`, i.e. the same tolerance the editor uses to
   * treat two notes as being at the same time.
   */
  shuffle(notes: ChartTypeV2.note[]): void {
    if (!notes.length) return

    const minLane = Math.min(...notes.map((note) => note.lane))
    const maxLane = Math.max(...notes.map((note) => note.lane + note.width - 1))
    const lane_count = maxLane - minLane + 1

    // here 0 stands for ln-end, which release the lane-pressing flag.
    // 1 stands for all notes to be placed.
    // This runs in order of:
    //   1. release those LNs (tolerance at ln-end/bp/ln-start, you know that chart)
    //   2. do note-add at the time
    type event =
      | { t: 0; note: ChartTypeV2.hold_note; time: number }
      | { t: 1; note: ChartTypeV2.note; time: number }
    const events: event[] = []
    for (const note of notes) {
      if ('len' in note && note.len > 0)
        events.push({ t: 0, note: note, time: note.time + note.len })
      events.push({ t: 1, note: note, time: note.time })
    }
    events.sort((a, b) => {
      // time first
      if (a.time != b.time) return a.time - b.time
      // then release, so an ending LN frees its lane for the notes starting at
      // the very same time
      if (a.t != b.t) return a.t - b.t
      // in the add step, wider notes go first so they can still find a span
      return b.note.width - a.note.width
    })

    // lanes held by LNs, from their head to their tail
    const flags = Array<number>(lane_count).fill(0)
    // lanes occupied by the notes of the timestamp currently being processed
    // (instant notes never touch flags, they only live here)
    const instant_flag = Array<number>(lane_count).fill(0)
    let instant_time = -Infinity

    // original note -> the shuffled note (with its new lane) that replaced it
    const placed = new Map<ChartTypeV2.note, ChartTypeV2.note>()
    const shuffled: ChartTypeV2.note[] = []

    for (const event of events) {
      // times within Storage.settings.nearest are considered the same moment;
      // otherwise the instant occupancy starts from a clean array
      if (!utils.around(event.time, instant_time, Storage.settings.nearest)) {
        instant_time = event.time
        instant_flag.fill(0)
      }
      if (event.t == 0) {
        // release the lane(s) held by that LN
        const note = placed.get(event.note)
        if (!note) continue
        for (let i = note.lane; i < note.lane + note.width; i++) flags[i - minLane] -= 1
        continue
      }

      const width = event.note.width
      // a lane is usable only when neither flag holds it
      const occupied = flags.map((v, i) => v + instant_flag[i])
      // guard that the note wont go out of the panel
      // e.g. lane 2,3 and a 2width at lane 2. the end would be 3-2+1=2,
      // thus only the lane 2 is available
      const starts = utils.indexes_of(
        occupied.slice(0, Math.max(occupied.length - width + 1, 0)),
        (_, start) => occupied.slice(start, start + width).every((v) => v == 0)
      )
      // if there's no completely free span, put it where the flags are smallest
      const offset =
        starts.length > 0
          ? utils.random(starts)
          : Math.min(utils.minValueAt(occupied), Math.max(lane_count - width, 0))

      const note: ChartTypeV2.note = { ...event.note, lane: minLane + offset }
      placed.set(event.note, note)
      shuffled.push(note)

      // LNs keep their lane, instant notes only mark the current timestamp
      const target = 'len' in note && note.len > 0 ? flags : instant_flag
      for (let i = offset; i < offset + width; i++) target[i] += 1
    }

    // keep NoteClipboard pointing at the note objects that are actually in the
    // chart (after add_note they are reactive proxies, not the raw objects)
    const select_notes = (list: ChartTypeV2.note[]) => {
      const raw = new Set(list.map((note) => toRaw(note)))
      NoteClipboard.selected = this.notes.filter((note) => raw.has(toRaw(note)))
      EventHub.dispatch('select-changed')
    }

    // nothing actually moved, don't pollute the undo stack
    if (!notes.some((note) => placed.has(note) && placed.get(note)!.lane != note.lane)) {
      select_notes(notes)
      return
    }

    // and at last first remove the old notes, and add the new notes
    const apply = (remove: ChartTypeV2.note[], add: ChartTypeV2.note[]) => {
      for (const note of remove) this.remove_note(note)
      for (const note of add) this.insertNote(note)
      this.force_fuck()
    }

    // one undo step for the whole shuffle, and redo replays it as a whole too;
    // the selection follows the notes that are currently in the chart
    const do_shuffle = () => {
      apply(notes, shuffled)
      select_notes(shuffled)
      this.push_undo(() => {
        apply(shuffled, notes)
        select_notes(notes)
        this.push_redo(do_shuffle)
      })
    }
    do_shuffle()
  }

  /** @returns if the note is successfully removed */
  private remove_note(v: ChartTypeV2.note) {
    const index = this.findNote(v)
    if (index == -1) {
      console.log('unexist', v)
      return false
    }
    this.notes.splice(index, 1)
    this.notes_version++
    return true
  }

  /**
   * Adding a note to the diff.
   * @param note note literally
   * @returns if the note is successfully added
   */
  private add_note(note: ChartTypeV2.note): boolean {
    note.time = Math.floor(note.time)
    const allowOverlap = Storage.settings.allow_note_overlap
    if (!allowOverlap && this.findNote(note) !== -1) return false

    fix_note(note)

    // 吸附到 ±nearest ms 内已存在的音符（区间查询，不再依赖可见集）
    const snap_range = Storage.settings.nearest
    if (snap_range > 0) {
      let snapped: number | null = null
      this.for_each_in_range(note.time - snap_range, note.time + snap_range, (x) => {
        if (snapped === null) snapped = x.time
      })
      if (snapped !== null) note.time = snapped
    }

    if (!allowOverlap && this.findNote(note) !== -1) return false
    this.insertNote(note)
    return true
  }

  // 撤销和重做恢复原始落点及层数，不受当前吸附和叠放开关影响。
  private insertNote(note: ChartTypeV2.note) {
    // 用 upperBound 而不是 binarySearch：同 time 的新音符稳定追加在既有音符之后
    const pos = this.upperBoundTime(note.time)
    this.notes.splice(pos, 0, note)
    this.notes_version++
  }

  /** 首个 time >= 目标时间的位置 */
  private lowerBoundTime(time: number): number {
    const notes = this.notes
    let lo = 0
    let hi = notes.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (notes[mid].time < time) lo = mid + 1
      else hi = mid
    }
    return lo
  }

  /** 首个 time > 目标时间的位置 */
  private upperBoundTime(time: number): number {
    const notes = this.notes
    let lo = 0
    let hi = notes.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (notes[mid].time <= time) lo = mid + 1
      else hi = mid
    }
    return lo
  }

  /** 遍历 [t0, t1] 内的音符（notes 按 time 有序，二分定位，O(log n + k)） */
  for_each_in_range(t0: number, t1: number, fn: (n: ChartTypeV2.note) => void): void {
    const notes = this.notes
    if (notes.length === 0) return
    let i = this.lowerBoundTime(Math.min(t0, t1))
    const end = Math.max(t0, t1)
    for (; i < notes.length; i++) {
      const n = notes[i]
      if (n.time > end) break
      fn(n)
    }
  }

  /** [t0, t1] 内的音符数 */
  count_in_range(t0: number, t1: number): number {
    let n = 0
    this.for_each_in_range(t0, t1, () => {
      n++
    })
    return n
  }

  /** [t0, t1] 内是否存在满足条件的音符（命中即停） */
  has_in_range(
    t0: number,
    t1: number,
    pred?: (n: ChartTypeV2.note) => boolean
  ): boolean {
    const notes = this.notes
    if (notes.length === 0) return false
    const a = Math.min(t0, t1)
    const b = Math.max(t0, t1)
    for (let i = this.lowerBoundTime(a); i < notes.length; i++) {
      const n = notes[i]
      if (n.time > b) return false
      if (!pred || pred(n)) return true
    }
    return false
  }

  private findNote(n: ChartTypeV2.note): number {
    const notes = this.notes
    let match = -1
    for (let i = this.lowerBoundTime(n.time); i < notes.length; i++) {
      const candidate = notes[i]
      if (candidate.time !== n.time) break
      // 优先命中实际点选的那一层。自动保存后对象可能已替换，此时按属性匹配。
      if (candidate === n) return i
      if (candidate.lane !== n.lane || candidate.width !== n.width || candidate.group !== n.group)
        continue
      if ('len' in n ? 'len' in candidate && candidate.len === n.len
        : 'snm' in candidate && candidate.snm === n.snm) match = i
    }
    return match
  }
}
