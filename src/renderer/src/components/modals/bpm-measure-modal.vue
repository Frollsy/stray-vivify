<script lang="ts" setup>
import {
  computed,
  nextTick,
  onMounted,
  onUnmounted,
  ref,
  shallowRef,
  watch
} from 'vue'
import { closeModal } from '@kolirt/vue-modal'
import SimpleModal from '@renderer/components/modals/simple-modal.vue'
import AButton from '@renderer/components/a-elements/a-button.vue'
import { Chart } from '@renderer/core/chart/chart'
import { GlobalStat } from '@renderer/core/globalStat'
import { ShortCuts } from '@renderer/core/misc/shortcut'
import { notify } from '@renderer/core/misc/notify'
import { utils } from '@renderer/core/utils'
import type { MeasureView, RawMeasurePoint, SpectrogramData } from '@renderer/core/bpm-measure/types'
import {
  create_point,
  get_beat_at_time,
  get_point_at_time,
  get_time_at_beat_index,
  points_from_chart,
  points_to_chart,
  recalculate_timing
} from '@renderer/core/bpm-measure/timing'
import {
  run_spectrogram_job,
  type SpectrogramMessage,
  type SpectrogramRequest
} from '@renderer/core/bpm-measure/spectrogram'
import {
  plan_spectrogram_paint,
  render_spectrogram_strip,
  type SpectrogramView
} from '@renderer/core/bpm-measure/spectrogram-bitmap'
import { WaveformRenderer } from '@renderer/core/bpm-measure/waveform-renderer'
import SpectrogramWorker from '@renderer/core/bpm-measure/spectrogram-worker?worker&inline'

const MIN_ZOOM = 10
const MAX_ZOOM = 1500
const DEFAULT_ZOOM = 250
const TIMELINE_HEIGHT = 40

/** 频谱参数：比 bm 的 hop 稍大，主线程兜底时也不会卡太久 */
const FFT_SIZE = 1024
const HOP_SIZE = 256

const ZOOM_PRESETS = [
  { label: '概览', value: 100 },
  { label: '标准', value: 250 },
  { label: '精细', value: 500 }
]

const chart = Chart.$current
const audio = chart.audio
const audio_ctx = GlobalStat.audioContext
const buffer = audio.buffer
const waveform_renderer = new WaveformRenderer(chart.audio.waveform)
const samples = buffer.getChannelData(0)
const sample_rate = buffer.sampleRate
const duration = Math.max(0.001, audio.length / 1000)

const dpr = window.devicePixelRatio || 1

// ---------------------------------------------------------------- timing ----
const initial_timing = points_from_chart(chart.diff.timing)
const offset = ref(initial_timing.offset)
const raw_points = ref<RawMeasurePoint[]>(initial_timing.points)
const dirty = ref(false)

const points = computed(() => recalculate_timing(offset.value, raw_points.value))
const sorted_raw = computed(() =>
  [...raw_points.value].sort((a, b) => a.beatIndex - b.beatIndex)
)
const time_map = computed(() => new Map(points.value.map((p) => [p.id, p.time])))
const current_time = computed(() => audio.refs.current_ms.value / 1000)
const playing = computed(() => !audio.refs.paused.value)
const active_point = computed(() => get_point_at_time(current_time.value, points.value).point)
const active_beat = computed(() => Math.floor(get_beat_at_time(current_time.value, points.value)))

const offset_text = ref(offset.value.toFixed(3))
watch(offset, (v) => {
  if (Math.abs(parseFloat(offset_text.value) - v) > 0.0001) offset_text.value = v.toFixed(3)
})

function mark_dirty() {
  dirty.value = true
  request_paint()
}

function set_offset(value: number) {
  offset.value = Math.round(value * 1000) / 1000
  mark_dirty()
}

function on_offset_input(e: Event) {
  offset_text.value = (e.target as HTMLInputElement).value
}

function commit_offset() {
  const v = parseFloat(offset_text.value)
  if (Number.isFinite(v)) set_offset(v)
  offset_text.value = offset.value.toFixed(3)
}

function update_bpm(id: string, bpm: number) {
  const p = raw_points.value.find((x) => x.id === id)
  if (!p) return
  p.bpm = bpm
  mark_dirty()
}

function on_bpm_change(p: RawMeasurePoint, e: Event) {
  const el = e.target as HTMLInputElement
  const v = parseFloat(el.value)
  if (!Number.isFinite(v) || v <= 0) {
    el.value = String(p.bpm)
    return
  }
  const rounded = Math.round(v * 100) / 100
  p.bpm = rounded
  el.value = String(rounded)
  mark_dirty()
}

function on_beat_change(p: RawMeasurePoint, e: Event) {
  const el = e.target as HTMLInputElement
  const v = parseFloat(el.value)
  if (!Number.isFinite(v) || v < 0) {
    el.value = String(p.beatIndex)
    return
  }
  const rounded = Math.round(v * 1e6) / 1e6
  // 拍索引重复会让两段的起点落在同一时间，直接在输入时拦下来
  if (raw_points.value.some((x) => x.id !== p.id && Math.abs(x.beatIndex - rounded) < 1e-6)) {
    el.value = String(p.beatIndex)
    notify.error('已经有相同拍索引的段落了。')
    return
  }
  p.beatIndex = rounded
  el.value = String(rounded)
  mark_dirty()
}

function on_enter(e: KeyboardEvent) {
  ;(e.target as HTMLInputElement).blur()
}

function add_point() {
  const sorted = sorted_raw.value
  const last = sorted[sorted.length - 1]
  const beat = last ? last.beatIndex + 1 : 0
  if (sorted.some((p) => Math.abs(p.beatIndex - beat) < 1e-6)) return
  raw_points.value.push(
    create_point(beat, last?.bpm ?? 120, last?.num ?? 4, last?.den ?? 4)
  )
  mark_dirty()
}

function remove_point(id: string) {
  if (raw_points.value.length <= 1) return
  raw_points.value = raw_points.value.filter((p) => p.id !== id)
  mark_dirty()
}

function load_from_chart() {
  const init = points_from_chart(chart.diff.timing)
  offset.value = init.offset
  offset_text.value = init.offset.toFixed(3)
  raw_points.value = init.points
  dirty.value = false
  request_paint()
  notify.normal('已从谱面读取 timing')
}

function apply_to_chart() {
  chart.diff.timing = points_to_chart(offset.value, raw_points.value)
  chart.diff.update_timing_list()
  chart.diff.update()
  dirty.value = false
  notify.success('timing 已应用到当前谱面')
}

// ----------------------------------------------------------------- tape ----
const taps = ref<number[]>([])
const tap_bpm = ref<number | null>(null)
const tap_flash = ref(false)
const tap_count = computed(() => taps.value.length)
let tap_timer: ReturnType<typeof setTimeout> | null = null

function do_tap() {
  const now = performance.now()
  if (taps.value.length && now - taps.value[taps.value.length - 1] > 2500) taps.value = []
  taps.value = [...taps.value, now].slice(-9)
  tap_bpm.value =
    taps.value.length > 1
      ? Math.round(((60000 * (taps.value.length - 1)) / (now - taps.value[0])) * 100) / 100
      : null
  tap_flash.value = true
  if (tap_timer) clearTimeout(tap_timer)
  tap_timer = setTimeout(() => {
    tap_flash.value = false
  }, 120)
}

function reset_tap() {
  taps.value = []
  tap_bpm.value = null
}

function apply_tap() {
  const bpm = tap_bpm.value
  if (!bpm) return
  const { point } = get_point_at_time(current_time.value, points.value)
  update_bpm(point.id, bpm)
  notify.success(`当前段落已设为 ${bpm.toFixed(2)} BPM`)
}

// --------------------------------------------------------- spectrogram -----
const spec_full = shallowRef<SpectrogramData | null>(null)
const spec_status = ref<'idle' | 'computing' | 'ready' | 'error'>('idle')
const spec_progress = ref(0)
const spec_error = ref('')
const spec_log_base = ref(50)

let spectrogram_worker: Worker | null = null
let spectrogram_job = 0

function apply_spec_message(message: SpectrogramMessage, job: number) {
  if (job !== spectrogram_job) return
  if (message.type === 'progress') {
    spec_progress.value = message.progress
  } else if (message.type === 'done') {
    spec_full.value = message.spectrogram
    spec_status.value = 'ready'
    spec_progress.value = 1
    request_paint()
  } else {
    spec_status.value = 'error'
    spec_error.value =
      message.message === 'Invalid audio data or spectrogram parameters.'
        ? '音频数据或频谱参数无效。'
        : message.message
  }
}

async function run_spec_on_main(request: SpectrogramRequest, job: number) {
  try {
    await run_spectrogram_job(
      request,
      (message) => apply_spec_message(message, job),
      () =>
        new Promise<void>((resolve, reject) => {
          setTimeout(() => {
            // 关闭 modal 或者有更新的一轮任务时，尽快中止主线程计算
            if (destroyed || job !== spectrogram_job) reject(new Error('spectrogram job cancelled'))
            else resolve()
          }, 0)
        })
    )
  } catch (error) {
    if (job !== spectrogram_job || destroyed) return
    spec_status.value = 'error'
    spec_error.value = error instanceof Error ? error.message : String(error)
  }
}

function start_spectrogram() {
  const job = ++spectrogram_job
  spec_status.value = 'computing'
  spec_progress.value = 0
  spec_full.value = null

  const request: SpectrogramRequest = {
    channelData: new Float32Array(samples),
    sampleRate: sample_rate,
    fftSize: FFT_SIZE,
    hopSize: HOP_SIZE
  }

  /** Worker 不可用时统一退回主线程，并把原因打出来方便排查 */
  let fallback_started = false
  const fallback_to_main = (reason: unknown) => {
    if (fallback_started) return
    fallback_started = true
    console.error('worker 启动失败，频谱计算改为在主线程运行', reason)
    if (job !== spectrogram_job || destroyed) return
    spec_progress.value = 0
    void run_spec_on_main({ ...request, channelData: new Float32Array(samples) }, job)
  }

  let worker: Worker | null = null
  try {
    worker = new SpectrogramWorker()
  } catch (error) {
    worker = null
    fallback_to_main(error)
  }

  if (!worker) return

  spectrogram_worker = worker
  worker.onmessage = (event: MessageEvent<SpectrogramMessage>) => {
    apply_spec_message(event.data, job)
  }
  worker.onerror = (event: ErrorEvent) => {
    worker?.terminate()
    if (spectrogram_worker === worker) spectrogram_worker = null
    fallback_to_main(event)
  }
  try {
    worker.postMessage(request, [request.channelData.buffer])
    console.info('[bpm-measure] 频谱计算运行在 Web Worker 线程')
  } catch (error) {
    worker.terminate()
    spectrogram_worker = null
    fallback_to_main(error)
  }
}

// --------------------------------------------------------------- canvas ----
const stage_el = ref<HTMLDivElement | null>(null)
const wave_el = ref<HTMLCanvasElement | null>(null)
const spec_el = ref<HTMLCanvasElement | null>(null)
const overlay_el = ref<HTMLCanvasElement | null>(null)
const stage_w = ref(0)
const stage_h = ref(0)
const view_zoom = ref(DEFAULT_ZOOM)
const snap_to_time = ref(false)

const view: MeasureView = { zoom: DEFAULT_ZOOM, scrollLeft: 0 }
const wave_h = computed(() => Math.max(1, Math.floor((stage_h.value - TIMELINE_HEIGHT) / 2)))
const spec_h = computed(() =>
  Math.max(1, stage_h.value - TIMELINE_HEIGHT - wave_h.value)
)

let paint_raf = 0
let resize_observer: ResizeObserver | null = null

function request_paint() {
  if (paint_raf) return
  paint_raf = requestAnimationFrame(() => {
    paint_raf = 0
    paint()
  })
}

function snap_scroll() {
  const raw = view.scrollLeft * dpr
  return Number.isFinite(raw) ? Math.round(raw) / dpr : 0
}

function time_to_x(t: number) {
  return t * view.zoom - snap_scroll()
}

function x_to_time(x: number) {
  return (x + snap_scroll()) / view.zoom
}

const SNAP_RATIO = 0.15

/** 固定播放头模式下，让当前音频时间落在 canvas 左侧 15% 处（起点受 0 限制） */
function sync_snap_view() {
  if (!snap_to_time.value) return
  const target = current_time.value * view.zoom - stage_w.value * SNAP_RATIO
  // 到达 15% 之前用 floor 推进；进入固定区后使用精确目标值
  const value = target < 0 ? Math.floor(target) : target
  // 结束位置允许留出右侧空白，保证最后也能停在 15%
  const max = Math.max(0, duration * view.zoom - stage_w.value * SNAP_RATIO)
  view.scrollLeft = utils.clamp(value, 0, max)
}

function toggle_snap_to_time() {
  snap_to_time.value = !snap_to_time.value
  if (snap_to_time.value) {
    sync_snap_view()
  } else {
    view.scrollLeft = utils.clamp(view.scrollLeft, 0, max_scroll())
  }
  request_paint()
}

function max_scroll() {
  return Math.max(0, duration * view.zoom - stage_w.value)
}

function sync_canvas(canvas: HTMLCanvasElement, css_w: number, css_h: number) {
  const w = Math.max(1, Math.floor(css_w * dpr))
  const h = Math.max(1, Math.floor(css_h * dpr))
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w
    canvas.height = h
  }
  const css_width = `${css_w}px`
  const css_height = `${css_h}px`
  if (canvas.style.width !== css_width) canvas.style.width = css_width
  if (canvas.style.height !== css_height) canvas.style.height = css_height
}

function paint() {
  draw_waveform()
  draw_spectrogram()
  draw_overlay()
}

function draw_waveform() {
  const canvas = wave_el.value
  if (!canvas || stage_w.value <= 0 || wave_h.value <= 0) return
  waveform_renderer.render(canvas, stage_w.value, wave_h.value, view, dpr)
}

interface SpecMirror {
  canvas: HTMLCanvasElement
  image: ImageData
  buf32: Uint32Array
}

let spec_view: SpectrogramView | null = null
let spec_mirror: SpecMirror | null = null

function draw_spectrogram() {
  const canvas = spec_el.value
  const width = stage_w.value
  const height = spec_h.value
  if (!canvas || width <= 0 || height <= 0) return

  const full_w = Math.floor(width * dpr)
  const full_h = Math.floor(height * dpr)
  if (full_w <= 0 || full_h <= 0) return
  if (canvas.width !== full_w || canvas.height !== full_h) {
    canvas.width = full_w
    canvas.height = full_h
    spec_view = null
    spec_mirror = null
  }
  canvas.style.width = `${width}px`
  canvas.style.height = `${height}px`

  const ctx = canvas.getContext('2d')
  if (!ctx) return

  const spectrogram = spec_full.value
  if (!spectrogram) {
    spec_view = null
    spec_mirror = null
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, full_w, full_h)
    return
  }

  const device_offset = Math.round(snap_scroll() * dpr)
  const next: SpectrogramView = {
    width: full_w,
    height: full_h,
    dpr,
    zoom: view.zoom,
    logBase: spec_log_base.value,
    deviceOffset: device_offset,
    spec: spectrogram
  }
  const plan = plan_spectrogram_paint(spec_view, next)

  let mirror = spec_mirror
  if (
    !mirror ||
    mirror.canvas !== canvas ||
    mirror.image.width !== full_w ||
    mirror.image.height !== full_h
  ) {
    const image = ctx.createImageData(full_w, full_h)
    mirror = { canvas, image, buf32: new Uint32Array(image.data.buffer) }
    spec_mirror = mirror
    mirror.buf32.fill(0xff000000)
    render_spectrogram_strip(mirror.buf32, full_w, next, next.deviceOffset, full_w)
  } else if (plan) {
    if (plan.full) {
      mirror.buf32.fill(0xff000000)
      render_spectrogram_strip(mirror.buf32, full_w, next, next.deviceOffset, full_w)
    } else if (plan.count > 0 && spec_view) {
      const shift = next.deviceOffset - spec_view.deviceOffset
      mirror.buf32.copyWithin(shift > 0 ? 0 : -shift, shift > 0 ? shift : 0)
      render_spectrogram_strip(
        mirror.buf32,
        full_w,
        next,
        plan.firstColumn,
        plan.count,
        plan.firstColumn - next.deviceOffset
      )
    }
  }

  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.putImageData(mirror.image, 0, 0)
  spec_view = next
}

function draw_overlay() {
  const canvas = overlay_el.value
  const width = stage_w.value
  const height = stage_h.value
  if (!canvas || width <= 0 || height <= 0) return
  sync_canvas(canvas, width, height)
  const ctx = canvas.getContext('2d')
  if (!ctx) return

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, width, height)

  const start_time = x_to_time(0)
  const end_time = x_to_time(width)
  const grid_bottom = wave_h.value + spec_h.value

  ctx.textAlign = 'center'
  ctx.font = 'bold 12px Outfit, sans-serif'

  const pts = points.value
  for (let i = 0; i < pts.length; i++) {
    const point = pts[i]
    const next_point = pts[i + 1]
    const section_end = next_point ? next_point.time : duration
    if (section_end < start_time) continue
    if (point.time > end_time) break

    const interval = 60 / point.bpm
    const visible_start = Math.max(start_time, point.time)
    const rel_start = Math.max(0, Math.ceil((visible_start - point.time) / interval))
    let rel = rel_start

    for (;;) {
      const beat_index = point.beatIndex + rel
      const time = point.time + rel * interval
      if (next_point && beat_index >= next_point.beatIndex - 1e-9) break
      if (time > Math.min(end_time, section_end)) break

      const x = time_to_x(time)
      const is_section_start = rel === 0
      ctx.beginPath()
      ctx.strokeStyle = is_section_start ? '#ef4444' : 'rgba(0, 242, 255, 0.6)'
      ctx.lineWidth = is_section_start ? 2 : 1
      ctx.moveTo(x, 0)
      ctx.lineTo(x, grid_bottom)
      ctx.stroke()

      const arrow_y = grid_bottom + 6
      ctx.fillStyle = is_section_start ? '#ef4444' : 'rgba(0, 242, 255, 0.8)'
      ctx.beginPath()
      ctx.moveTo(x, arrow_y)
      ctx.lineTo(x - 5, arrow_y + 8)
      ctx.lineTo(x + 5, arrow_y + 8)
      ctx.fill()

      if (is_section_start || rel % 4 === 0) {
        ctx.fillStyle = is_section_start ? '#ef4444' : '#00f2ff'
        ctx.fillText(beat_index.toFixed(beat_index % 1 === 0 ? 0 : 2), x, arrow_y + 22)
      }
      rel++
    }
  }

  let playhead_x = time_to_x(current_time.value)
  if (snap_to_time.value) {
    const target = current_time.value * view.zoom - width * SNAP_RATIO
    // 15% 之前跟随时间移动，按设备像素 floor；之后固定在 15%
    playhead_x =
      target < 0
        ? Math.floor((current_time.value * view.zoom - snap_scroll()) * dpr) / dpr
        : Math.floor(width * SNAP_RATIO * dpr) / dpr
  }
  if (playhead_x >= -2 && playhead_x <= width + 2) {
    ctx.beginPath()
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = 2
    ctx.moveTo(playhead_x, 0)
    ctx.lineTo(playhead_x, height)
    ctx.stroke()
  }
}

// ------------------------------------------------------------ interaction --
interface DragState {
  type: 'offset' | 'bpm'
  point_id: string
  beat_index: number
}

const dragging = ref(false)
let drag: DragState | null = null

function on_mouse_down(e: MouseEvent) {
  const canvas = overlay_el.value
  if (!canvas || e.button !== 0) return
  const rect = canvas.getBoundingClientRect()
  const x = e.clientX - rect.left
  const y = e.clientY - rect.top

  if (y > wave_h.value + spec_h.value) {
    const mouse_time = x_to_time(x)
    const pts = points.value
    let best_dist = Infinity
    let best: DragState | null = null

    for (let i = 0; i < pts.length; i++) {
      const point = pts[i]
      const next_point = pts[i + 1]
      const section_end = next_point ? next_point.time : duration
      if (point.time > mouse_time + 1) break
      if (section_end < mouse_time - 1) continue

      const interval = 60 / point.bpm
      const beat_offset = Math.round((mouse_time - point.time) / interval)
      const beat_index = point.beatIndex + beat_offset
      const time = point.time + beat_offset * interval
      if (next_point && beat_index >= next_point.beatIndex - 1e-9) continue
      if (beat_index < point.beatIndex - 1e-9) continue

      const dist = Math.abs(time_to_x(time) - x)
      if (dist < 15 && dist < best_dist) {
        best_dist = dist
        if (beat_offset === 0) {
          if (i === 0) {
            best = { type: 'offset', point_id: point.id, beat_index }
          } else {
            best = { type: 'bpm', point_id: pts[i - 1].id, beat_index }
          }
        } else {
          best = { type: 'bpm', point_id: point.id, beat_index }
        }
      }
    }

    if (best) {
      drag = best
      dragging.value = true
      window.addEventListener('mousemove', on_drag_move)
      window.addEventListener('mouseup', on_drag_up)
      e.preventDefault()
      return
    }
  }

  seek(x_to_time(x))
}

function on_drag_move(e: MouseEvent) {
  const canvas = overlay_el.value
  if (!drag || !canvas) return
  const rect = canvas.getBoundingClientRect()
  const x = e.clientX - rect.left
  const mouse_time = x_to_time(x)

  if (drag.type === 'offset') {
    set_offset(mouse_time)
    return
  }

  const point = points.value.find((p) => p.id === drag?.point_id)
  if (!point) return
  const beats = drag.beat_index - point.beatIndex
  if (beats <= 0) return
  const time_diff = mouse_time - point.time
  if (time_diff <= 0.001) return
  const bpm = Math.round(((beats * 60) / time_diff) * 100) / 100
  if (bpm > 10 && bpm < 1000) update_bpm(point.id, bpm)
}

function on_drag_up() {
  drag = null
  dragging.value = false
  dirty.value = true
  window.removeEventListener('mousemove', on_drag_move)
  window.removeEventListener('mouseup', on_drag_up)
}

function on_wheel(e: WheelEvent) {
  const stage = stage_el.value
  if (!stage) return

  const delta_x = Number.isFinite(e.deltaX) ? e.deltaX : 0
  const delta_y = Number.isFinite(e.deltaY) ? e.deltaY : 0

  if (e.shiftKey) {
    const rect = stage.getBoundingClientRect()
    const mouse_x = e.clientX - rect.left
    const time_at_mouse = (mouse_x + view.scrollLeft) / view.zoom
    const factor = e.deltaY < 0 ? 1.1 : 0.9
    const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, view.zoom * factor))
    if (next !== view.zoom) {
      view.zoom = next
      view_zoom.value = next
      if (snap_to_time.value) {
        sync_snap_view()
      } else {
        view.scrollLeft = Math.max(
          0,
          Math.min(
            time_at_mouse * next - mouse_x,
            Math.max(0, duration * next - stage_w.value)
          )
        )
      }
      request_paint()
    }
    return
  }

  if (snap_to_time.value) {
    if (delta_x === 0 && delta_y === 0) return
    // 固定播放头模式下，滚轮改为调节音频时间
    seek(current_time.value + (delta_x + delta_y) / view.zoom)
    return
  }

  view.scrollLeft = Math.max(0, Math.min(view.scrollLeft + delta_y + delta_x, max_scroll()))
  request_paint()
}

function zoom_to(next: number, anchor_x = stage_w.value / 2) {
  const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next))
  if (clamped === view.zoom) return
  const time_at_anchor = (anchor_x + view.scrollLeft) / view.zoom
  view.zoom = clamped
  view_zoom.value = clamped
  if (snap_to_time.value) {
    sync_snap_view()
  } else {
    view.scrollLeft = Math.max(
      0,
      Math.min(
        time_at_anchor * clamped - anchor_x,
        Math.max(0, duration * clamped - stage_w.value)
      )
    )
  }
  request_paint()
}

function zoom_by(factor: number) {
  zoom_to(view.zoom * factor)
}

function set_zoom(value: number) {
  zoom_to(value)
}

function fit_audio() {
  if (stage_w.value <= 0) return
  const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, stage_w.value / duration))
  view.zoom = next
  view_zoom.value = next
  if (snap_to_time.value) sync_snap_view()
  else view.scrollLeft = 0
  request_paint()
}

// -------------------------------------------------------------- playback ---
function seek(sec: number) {
  audio.set_current_time(Math.round(Math.max(0, Math.min(duration, sec)) * 1000))
  sync_snap_view()
  last_metronome_beat = -Infinity
  request_paint()
}

function on_seek_input(e: Event) {
  seek(parseFloat((e.target as HTMLInputElement).value))
}

function rewind() {
  if (!audio.paused) audio.pause()
  seek(0)
}

function toggle_play() {
  if (audio.paused) {
    if (current_time.value >= duration - 0.01) audio.set_current_time(0)
    audio.ended = false
    audio.set_and_play()
    last_metronome_beat = -Infinity
  } else {
    audio.pause()
  }
  request_paint()
}

function format_time(sec: number) {
  const t = Math.max(0, sec)
  const m = Math.floor(t / 60)
  const s = Math.floor(t % 60)
  const ms = Math.floor((t % 1) * 1000)
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`
}

// ------------------------------------------------------------- metronome ---
const metronome_on = ref(false)
let last_metronome_beat = -Infinity

function play_click(start_at: number, downbeat: boolean) {
  if (audio_ctx.state === 'suspended') void audio_ctx.resume()
  const osc = audio_ctx.createOscillator()
  const gain = audio_ctx.createGain()
  osc.connect(gain)
  gain.connect(audio_ctx.destination)
  osc.type = 'square'
  osc.frequency.value = downbeat ? 1500 : 1000
  const at = Math.max(audio_ctx.currentTime, start_at)
  gain.gain.setValueAtTime(downbeat ? 0.25 : 0.15, at)
  gain.gain.exponentialRampToValueAtTime(0.001, at + 0.08)
  osc.start(at)
  osc.stop(at + 0.09)
  osc.onended = () => {
    osc.disconnect()
    gain.disconnect()
  }
}

function tick_metronome() {
  if (!metronome_on.value || audio.paused) return
  const now = current_time.value
  const horizon = now + 0.12
  const pts = points.value
  let beat = Math.max(Math.floor(get_beat_at_time(now, pts)), last_metronome_beat + 1)

  for (let i = 0; i < 32; i++) {
    const beat_time = get_time_at_beat_index(beat, pts)
    if (beat_time > horizon) break
    if (beat_time >= now - 0.05) {
      const is_section = pts.some((p) => Math.abs(p.beatIndex - beat) < 1e-6)
      play_click(audio_ctx.currentTime + Math.max(0, beat_time - now), is_section)
    }
    last_metronome_beat = beat
    beat++
  }
}

function toggle_metronome() {
  metronome_on.value = !metronome_on.value
  last_metronome_beat = -Infinity
}

function is_beat_lit(offset: number) {
  const beat = ((active_beat.value % 4) + 4) % 4
  return beat === offset
}

// ------------------------------------------------------------------ json ---
const import_input = ref<HTMLInputElement | null>(null)

function export_json() {
  const config = {
    version: '1.0',
    offset: Math.round(offset.value * 1000) / 1000,
    points: sorted_raw.value.map((p) => ({
      beatIndex: p.beatIndex,
      bpm: p.bpm,
      num: p.num,
      den: p.den
    }))
  }
  const blob = new Blob([JSON.stringify(config, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `timing_config_${Date.now()}.json`
  a.click()
  URL.revokeObjectURL(url)
  notify.success('timing 配置已导出')
}

function on_import(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  const reader = new FileReader()
  reader.onload = () => {
    try {
      const config = JSON.parse(String(reader.result)) as {
        offset?: number
        points?: { beatIndex: number; bpm: number; num?: number; den?: number }[]
      }
      if (typeof config.offset !== 'number' || !Array.isArray(config.points)) {
        notify.error('无效的 timing 配置文件。')
        return
      }
      offset.value = config.offset
      offset_text.value = config.offset.toFixed(3)
      raw_points.value = config.points.map((p) =>
        create_point(p.beatIndex, p.bpm, p.num ?? 4, p.den ?? 4)
      )
      if (!raw_points.value.length) raw_points.value = [create_point(0, 120)]
      dirty.value = true
      request_paint()
      notify.success('timing 配置已导入')
    } catch {
      notify.error('解析 timing 配置文件失败。')
    }
  }
  reader.readAsText(file)
}

function on_log_input(e: Event) {
  const v = parseInt((e.target as HTMLInputElement).value)
  spec_log_base.value = Number.isFinite(v) ? Math.max(1, Math.min(200, v)) : 50
}

// ------------------------------------------------------------- lifecycle ---
function on_keydown(e: KeyboardEvent) {
  if (e.code !== 'Space' || e.repeat) return
  const target = e.target as HTMLElement | null
  if (target?.closest('input, textarea, select, button, [contenteditable="true"]')) return
  e.preventDefault()
  e.stopPropagation()
  toggle_play()
}

let previous_play_rate = 1
let destroyed = false

function on_visibility_change() {
  if (document.visibilityState !== 'visible') return
  // 浏览器可能丢弃 canvas 内容，恢复时强制重画波形
  waveform_renderer.invalidate()
  request_paint()
}

watch(current_time, () => {
  sync_snap_view()
  tick_metronome()
  request_paint()
})

watch([spec_full, spec_log_base, points], request_paint)

function close_modal() {
  closeModal()
}

onMounted(() => {
  ShortCuts.stop_listening()
  previous_play_rate = audio.play_rate
  audio.pause()
  audio.play_rate = 1

  document.addEventListener('keydown', on_keydown, true)
  document.addEventListener('visibilitychange', on_visibility_change)

  nextTick(() => {
    const stage = stage_el.value
    if (!stage) return
    stage_w.value = stage.clientWidth
    stage_h.value = stage.clientHeight
    resize_observer = new ResizeObserver(() => {
      if (!stage_el.value) return
      stage_w.value = stage_el.value.clientWidth
      stage_h.value = stage_el.value.clientHeight
      sync_snap_view()
      request_paint()
    })
    resize_observer.observe(stage)
    request_paint()
    // 先把工作台画出来，再开始算频谱，避免打开瞬间白屏
    setTimeout(() => {
      if (!destroyed) start_spectrogram()
    }, 30)
  })
})

onUnmounted(() => {
  destroyed = true
  document.removeEventListener('keydown', on_keydown, true)
  document.removeEventListener('visibilitychange', on_visibility_change)
  window.removeEventListener('mousemove', on_drag_move)
  window.removeEventListener('mouseup', on_drag_up)
  resize_observer?.disconnect()
  resize_observer = null
  if (paint_raf) cancelAnimationFrame(paint_raf)
  if (tap_timer) clearTimeout(tap_timer)
  spectrogram_job++
  spectrogram_worker?.terminate()
  spectrogram_worker = null
  waveform_renderer.destroy()
  audio.pause()
  audio.play_rate = previous_play_rate
  ShortCuts.resume_listening()
})
</script>

<template>
  <SimpleModal size="5" title="波形图 · BPM 测速">
    <div class="bm-studio">
      <div class="bm-toolbar">
        <div class="bm-workspace">
          <span class="bm-live-dot" :class="{ 'is-computing': spec_status === 'computing' }" />
          <template v-if="spec_status === 'computing'">
            <span class="bm-workspace-computing">计算中</span>
          </template>
          <template v-else>
            <span>波形 / 频谱工作台</span>
            <small>WAVEFORM / SPECTRUM</small>
          </template>
        </div>
        <div class="bm-presets">
          <button class="bm-preset" title="显示完整音频" @click="fit_audio">适配</button>
          <button
            v-for="preset in ZOOM_PRESETS"
            :key="preset.value"
            class="bm-preset"
            :class="{ 'is-active': Math.abs(view_zoom - preset.value) < 1 }"
            @click="set_zoom(preset.value)"
          >
            {{ preset.label }}
          </button>
          <span class="bm-zoom-label">{{ Math.round(view_zoom) }} px/s</span>
        </div>
      </div>

      <div class="bm-main">
        <div ref="stage_el" class="bm-stage" @wheel.prevent="on_wheel">
          <canvas ref="wave_el" class="bm-canvas" />
          <canvas ref="spec_el" class="bm-canvas" :style="{ top: `${wave_h}px` }" />
          <div
            class="bm-timeline"
            :style="{ top: `${wave_h + spec_h}px` }"
          />
          <canvas
            ref="overlay_el"
            class="bm-canvas bm-overlay"
            :class="{ 'is-dragging': dragging }"
            @mousedown="on_mouse_down"
          />
        </div>

        <aside class="bm-sidebar">
          <div class="bm-side-head">
            <div>
              <h2>节奏配置</h2>
              <small>TIMING INSPECTOR</small>
            </div>
            <div class="bm-side-actions">
              <button class="bm-mini" title="从谱面重新读取 timing" @click="load_from_chart">
                读取
              </button>
              <button class="bm-mini" title="导入 JSON" @click="import_input?.click()">导入</button>
              <button class="bm-mini" title="导出 JSON" @click="export_json">导出</button>
              <input
                ref="import_input"
                class="bm-file"
                type="file"
                accept=".json,application/json"
                @change="on_import"
              />
            </div>
          </div>

          <div class="bm-side-scroll">
            <section class="bm-tempo">
              <div class="bm-caption"><span>当前节奏</span><small>BEATS PER MINUTE</small></div>
              <div class="bm-tempo-value">
                <strong>{{ active_point.bpm.toFixed(2) }}</strong><span>BPM</span>
              </div>
              <div class="bm-beats">
                <i
                  v-for="b in 4"
                  :key="b"
                  :class="{ 'is-on': playing && is_beat_lit(b - 1) }"
                />
              </div>
              <div class="bm-tempo-meta">
                <span>{{ (60000 / active_point.bpm).toFixed(1) }} ms / 拍</span>
                <span>{{ points.length }} 个节奏段落</span>
              </div>
            </section>

            <div class="bm-field">
              <label>全局起始偏移 (Offset)</label>
              <input
                class="bm-input bm-input-offset"
                type="number"
                step="0.001"
                :value="offset_text"
                @input="on_offset_input"
                @change="commit_offset"
                @blur="commit_offset"
                @keydown.enter="on_enter"
              />
            </div>

            <div class="bm-field">
              <div class="bm-field-row">
                <label>频谱对数比例</label>
                <b>{{ spec_log_base }}</b>
              </div>
              <input
                class="bm-range"
                type="range"
                min="1"
                max="200"
                step="1"
                :value="spec_log_base"
                @input="on_log_input"
              />
            </div>

            <div class="bm-spec-status">
              <template v-if="spec_status === 'computing'">
                <span class="bm-spin" /> 频谱计算中 {{ Math.round(spec_progress * 100) }}%
              </template>
              <template v-else-if="spec_status === 'ready'">
                <span class="bm-ok">●</span> 频谱图已就绪
              </template>
              <template v-else-if="spec_status === 'error'">
                <span class="bm-warn">●</span> 频谱图计算失败：{{ spec_error }}
              </template>
              <template v-else><span class="bm-idle">●</span> 等待频谱分析</template>
            </div>

            <div class="bm-points-head">
              <span>变速段落</span>
              <button class="bm-add" @click="add_point">＋ 添加</button>
            </div>

            <div v-if="sorted_raw.length === 1" class="bm-hint">
              BPM 恒定只需调起点与首段 BPM；有变速时点击「添加」分段。
            </div>

            <div class="bm-points">
              <div
                v-for="(p, ix) in sorted_raw"
                :key="p.id"
                class="bm-point"
                :class="{ 'is-anchor': p.beatIndex === 0 }"
              >
                <div class="bm-point-head">
                  <span>{{ p.beatIndex === 0 ? '起点锚点 (Offset)' : `变速段落 ${ix}` }}</span>
                  <button
                    v-if="p.beatIndex !== 0"
                    class="bm-del"
                    title="删除段落"
                    @click="remove_point(p.id)"
                  >
                    ✕
                  </button>
                </div>
                <div class="bm-point-grid">
                  <label>
                    <span>拍索引</span>
                    <input
                      class="bm-input"
                      type="number"
                      :disabled="p.beatIndex === 0"
                      :value="p.beatIndex"
                      @change="on_beat_change(p, $event)"
                      @keydown.enter="on_enter"
                    />
                  </label>
                  <label>
                    <span>BPM</span>
                    <input
                      class="bm-input bm-input-bpm"
                      type="number"
                      step="0.01"
                      :value="p.bpm"
                      @change="on_bpm_change(p, $event)"
                      @keydown.enter="on_enter"
                    />
                  </label>
                </div>
                <div class="bm-point-time">
                  <span>起始时间</span>
                  <b>{{ (time_map.get(p.id) ?? 0).toFixed(3) }}s</b>
                </div>
              </div>
            </div>

            <section class="bm-tap">
              <div class="bm-caption">
                <span>点击测速</span>
                <button class="bm-mini" title="重置点击测速" @click="reset_tap">重置</button>
              </div>
              <div class="bm-tap-row">
                <button
                  class="bm-tap-button"
                  :class="{ 'is-tapped': tap_flash }"
                  @click="do_tap"
                >
                  TAP
                </button>
                <div class="bm-tap-read">
                  <strong>{{ tap_bpm?.toFixed(1) ?? '— —' }}</strong>
                  <span>
                    BPM ·
                    {{ tap_count < 2 ? '跟随节拍连续点击' : `${tap_count} 次采样` }}
                  </span>
                </div>
              </div>
              <button class="bm-apply-tap" :disabled="!tap_bpm" @click="apply_tap">
                应用到当前段落
              </button>
            </section>
          </div>

          <div class="bm-side-foot">
            <span><i class="bm-live-dot" /> LOCAL AUDIO ENGINE</span>
            <span>精确到每一拍</span>
          </div>
        </aside>
      </div>

      <div class="bm-transport">
        <div class="bm-seek">
          <span>{{ format_time(current_time) }}</span>
          <input
            class="bm-seek-range"
            type="range"
            min="0"
            :max="duration"
            step="0.01"
            :value="Math.min(Math.max(current_time, 0), duration)"
            @input="on_seek_input"
          />
          <span>{{ format_time(duration) }}</span>
        </div>
        <div class="bm-transport-row">
          <div class="bm-transport-left">
            <button class="bm-icon" title="回到开头" @click="rewind">⏮</button>
            <button class="bm-play" :title="playing ? '暂停' : '播放'" @click="toggle_play">
              <svg v-if="playing" viewBox="0 0 24 24" width="22" height="22">
                <rect x="6" y="4" width="4" height="16" fill="currentColor" />
                <rect x="14" y="4" width="4" height="16" fill="currentColor" />
              </svg>
              <svg v-else viewBox="0 0 24 24" width="22" height="22">
                <path d="M8 5v14l11-7z" fill="currentColor" />
              </svg>
            </button>
            <div
              class="bm-icon bm-metronome"
              :class="{ 'is-on': metronome_on }"
              title="节拍器"
              @click="toggle_metronome"
            >
              节拍器
            </div>
            <div
              class="bm-icon bm-snap"
              :class="{ 'is-on': snap_to_time }"
              title="吸附到时间：滚轮调节音频时间（播放头尽量固定在画布 15% 处）"
              @click="toggle_snap_to_time"
            >
              吸附到时间
            </div>
            <span class="bm-state">{{ playing ? '正在播放' : '已暂停' }}</span>
          </div>
          <div class="bm-zoom-controls">
            <button class="bm-icon" title="缩小" @click="zoom_by(0.8)">－</button>
            <span>{{ Math.round(view_zoom) }} px/s</span>
            <button class="bm-icon" title="放大" @click="zoom_by(1.2)">＋</button>
          </div>
        </div>
      </div>
    </div>

    <template #footer>
      <div class="bm-footer">
        <span v-if="dirty" class="bm-dirty">timing 有改动</span>
        <span v-else class="bm-clean">与谱面 timing 一致</span>
        <a-button msg="读取谱面" @click="load_from_chart" />
        <a-button msg="应用到谱面" @click="apply_to_chart" />
        <a-button msg="关闭" @click="close_modal" />
      </div>
    </template>
  </SimpleModal>
</template>

<style>
.bm-studio {
  --bm-bg: #0b1220;
  --bm-panel: #151c27;
  --bm-panel-2: #0c1118;
  --bm-line: #243041;
  --bm-ink: #e8edf4;
  --bm-ink-soft: #9aa6b5;
  --bm-ink-faint: #6b7787;
  --bm-teal: #2dd4bf;
  --bm-teal-dark: #14b8a6;
  --bm-sky: #38bdf8;
  --bm-rose: #fb7185;
  height: min(74vh, 820px);
  min-height: 460px;
  display: flex;
  flex-direction: column;
  background: var(--bm-bg);
  color: var(--bm-ink);
  border-radius: 6px;
  overflow: hidden;
  font-family: inherit;
  box-sizing: border-box;
}

.bm-studio *,
.bm-studio *::before,
.bm-studio *::after {
  box-sizing: border-box;
}

.bm-studio input {
  user-select: text;
}

.bm-studio button {
  font-family: inherit;
}

.bm-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 12px;
  background: #101826;
  border-bottom: 1px solid var(--bm-line);
  flex-shrink: 0;
}

.bm-workspace {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 0.82rem;
  color: var(--bm-ink-soft);
  min-width: 0;
}

.bm-workspace small {
  color: var(--bm-ink-faint);
  font-size: 0.62rem;
  letter-spacing: 0.08em;
  white-space: nowrap;
}

.bm-live-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--bm-teal);
  box-shadow: 0 0 8px var(--bm-teal);
  flex-shrink: 0;
  display: inline-block;
}

.bm-workspace .bm-workspace-computing {
  color: var(--bm-teal);
  font-weight: 600;
  letter-spacing: 0.04em;
}

.bm-live-dot.is-computing {
  animation: bm-pulse 1s ease-in-out infinite;
}

@keyframes bm-pulse {
  0%,
  100% {
    opacity: 0.35;
  }
  50% {
    opacity: 1;
  }
}

.bm-presets {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.bm-preset {
  border: 1px solid var(--bm-line);
  background: transparent;
  color: var(--bm-ink-soft);
  font-size: 0.72rem;
  line-height: 1.5rem;
  height: 1.6rem;
  padding: 0 10px;
  border-radius: 5px;
  cursor: pointer;
  transition: all 0.12s ease;
}

.bm-preset:hover {
  color: var(--bm-ink);
  border-color: #3b4a5e;
}

.bm-preset.is-active {
  background: rgba(45, 212, 191, 0.14);
  border-color: rgba(45, 212, 191, 0.5);
  color: var(--bm-teal);
}

.bm-zoom-label {
  font-size: 0.72rem;
  color: var(--bm-ink-faint);
  min-width: 5.4rem;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.bm-main {
  flex: 1;
  min-height: 0;
  display: flex;
}

.bm-stage {
  position: relative;
  flex: 1;
  min-width: 0;
  overflow: hidden;
  background: var(--bm-bg);
  cursor: crosshair;
}

.bm-canvas {
  position: absolute;
  left: 0;
  top: 0;
  display: block;
  pointer-events: none;
}

.bm-overlay {
  pointer-events: auto;
  cursor: crosshair;
}

.bm-overlay.is-dragging {
  cursor: ew-resize;
}

.bm-timeline {
  position: absolute;
  left: 0;
  right: 0;
  height: 40px;
  background: #101826;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
  pointer-events: none;
}

.bm-sidebar {
  width: 300px;
  flex-shrink: 0;
  background: var(--bm-panel);
  border-left: 1px solid var(--bm-line);
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.bm-side-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--bm-line);
  background: rgba(12, 17, 24, 0.45);
  flex-shrink: 0;
}

.bm-side-head h2 {
  font-size: 0.9rem;
  margin: 0;
  font-weight: 600;
  color: var(--bm-ink);
}

.bm-side-head small {
  font-size: 0.58rem;
  letter-spacing: 0.1em;
  color: var(--bm-ink-faint);
}

.bm-side-actions {
  display: flex;
  gap: 3px;
}

.bm-mini {
  border: 1px solid var(--bm-line);
  background: transparent;
  color: var(--bm-ink-soft);
  font-size: 0.68rem;
  line-height: 1.4rem;
  height: 1.5rem;
  padding: 0 6px;
  border-radius: 4px;
  cursor: pointer;
  transition: all 0.12s ease;
}

.bm-mini:hover {
  color: var(--bm-teal);
  border-color: rgba(45, 212, 191, 0.4);
}

.bm-file {
  display: none;
}

.bm-side-scroll {
  flex: 1;
  overflow-y: auto;
  min-height: 0;
}

.bm-tempo {
  padding: 10px 12px;
  border-bottom: 1px solid var(--bm-line);
  background: rgba(12, 17, 24, 0.3);
}

.bm-caption {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 0.7rem;
  color: var(--bm-ink-soft);
}

.bm-caption small {
  color: var(--bm-ink-faint);
  font-size: 0.55rem;
  letter-spacing: 0.08em;
}

.bm-tempo-value {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin-top: 2px;
}

.bm-tempo-value strong {
  font-size: 1.9rem;
  line-height: 1.15;
  font-weight: 600;
  color: var(--bm-ink);
  font-variant-numeric: tabular-nums;
}

.bm-tempo-value span {
  font-size: 0.7rem;
  color: var(--bm-teal);
  font-weight: 600;
}

.bm-beats {
  display: flex;
  gap: 5px;
  margin: 5px 0;
}

.bm-beats i {
  width: 100%;
  height: 4px;
  border-radius: 999px;
  background: #243041;
  transition: background 0.08s linear;
}

.bm-beats i.is-on {
  background: var(--bm-teal);
  box-shadow: 0 0 6px rgba(45, 212, 191, 0.6);
}

.bm-tempo-meta {
  display: flex;
  justify-content: space-between;
  font-size: 0.66rem;
  color: var(--bm-ink-faint);
  font-variant-numeric: tabular-nums;
}

.bm-field {
  padding: 8px 12px;
  border-bottom: 1px solid rgba(36, 48, 65, 0.65);
}

.bm-field label {
  display: block;
  font-size: 0.7rem;
  color: var(--bm-ink-soft);
  margin-bottom: 4px;
}

.bm-field-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 2px;
}

.bm-field-row b {
  color: var(--bm-teal);
  font-size: 0.72rem;
  font-variant-numeric: tabular-nums;
}

.bm-input {
  width: 100%;
  background: var(--bm-panel-2);
  border: 1px solid var(--bm-line);
  border-radius: 5px;
  color: var(--bm-ink);
  font-size: 0.82rem;
  font-family: inherit;
  padding: 5px 7px;
  outline: none;
  transition: border-color 0.12s ease;
  font-variant-numeric: tabular-nums;
}

.bm-input:focus {
  border-color: var(--bm-teal);
}

.bm-input:disabled {
  color: var(--bm-ink-faint);
  cursor: not-allowed;
  opacity: 0.8;
}

.bm-input-offset {
  color: var(--bm-rose);
  font-weight: 600;
}

.bm-input-bpm {
  color: var(--bm-sky);
  font-weight: 600;
}

.bm-range {
  width: 100%;
  accent-color: var(--bm-teal);
  height: 16px;
  cursor: pointer;
}

.bm-spec-status {
  padding: 6px 12px;
  font-size: 0.66rem;
  color: var(--bm-ink-faint);
  border-bottom: 1px solid rgba(36, 48, 65, 0.65);
  display: flex;
  align-items: center;
  gap: 5px;
}

.bm-ok {
  color: var(--bm-teal);
}

.bm-warn {
  color: #f59e0b;
}

.bm-idle {
  color: var(--bm-ink-faint);
}

.bm-spin {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  border: 1px solid var(--bm-teal);
  border-top-color: transparent;
  animation: bm-spin 0.8s linear infinite;
  display: inline-block;
}

@keyframes bm-spin {
  to {
    transform: rotate(360deg);
  }
}

.bm-points-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px 4px;
  font-size: 0.7rem;
  color: var(--bm-ink-soft);
}

.bm-add {
  border: 1px solid rgba(45, 212, 191, 0.25);
  background: rgba(45, 212, 191, 0.1);
  color: var(--bm-teal);
  font-size: 0.68rem;
  border-radius: 5px;
  padding: 2px 8px;
  cursor: pointer;
}

.bm-hint {
  margin: 2px 12px 6px;
  padding: 6px 8px;
  border-radius: 6px;
  background: rgba(45, 212, 191, 0.07);
  border: 1px solid rgba(45, 212, 191, 0.12);
  color: var(--bm-ink-soft);
  font-size: 0.65rem;
  line-height: 1.5;
}

.bm-points {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 0 12px 8px;
}

.bm-point {
  border: 1px solid var(--bm-line);
  border-left: 3px solid var(--bm-sky);
  border-radius: 6px;
  padding: 6px 8px;
  background: rgba(12, 17, 24, 0.45);
}

.bm-point.is-anchor {
  border-left-color: var(--bm-rose);
}

.bm-point-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 0.66rem;
  color: var(--bm-ink-soft);
  margin-bottom: 4px;
}

.bm-del {
  border: none;
  background: transparent;
  color: var(--bm-ink-faint);
  cursor: pointer;
  font-size: 0.72rem;
  padding: 0 3px;
  line-height: 1;
}

.bm-del:hover {
  color: var(--bm-rose);
}

.bm-point-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}

.bm-point-grid label > span {
  display: block;
  font-size: 0.6rem;
  color: var(--bm-ink-faint);
  margin-bottom: 2px;
}

.bm-point-time {
  display: flex;
  align-items: center;
  justify-content: space-between;
  border-top: 1px solid rgba(36, 48, 65, 0.6);
  margin-top: 5px;
  padding-top: 4px;
  font-size: 0.64rem;
  color: var(--bm-ink-faint);
  font-variant-numeric: tabular-nums;
}

.bm-point-time b {
  color: var(--bm-teal);
}

.bm-tap {
  padding: 8px 12px 12px;
  border-top: 1px solid var(--bm-line);
  background: rgba(12, 17, 24, 0.3);
}

.bm-tap-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 6px 0;
}

.bm-tap-button {
  width: 58px;
  height: 58px;
  border-radius: 50%;
  border: 1px solid rgba(45, 212, 191, 0.35);
  background: rgba(45, 212, 191, 0.1);
  color: var(--bm-teal);
  font-size: 0.78rem;
  font-weight: 700;
  letter-spacing: 0.06em;
  cursor: pointer;
  flex-shrink: 0;
  transition: transform 0.08s ease, background 0.08s ease;
}

.bm-tap-button:hover {
  background: rgba(45, 212, 191, 0.18);
}

.bm-tap-button.is-tapped {
  transform: scale(0.93);
  background: rgba(45, 212, 191, 0.3);
}

.bm-tap-read {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.bm-tap-read strong {
  font-size: 1.1rem;
  color: var(--bm-ink);
  font-variant-numeric: tabular-nums;
}

.bm-tap-read span {
  font-size: 0.62rem;
  color: var(--bm-ink-faint);
}

.bm-apply-tap {
  width: 100%;
  border: 1px solid rgba(45, 212, 191, 0.25);
  background: rgba(45, 212, 191, 0.12);
  color: var(--bm-teal);
  font-size: 0.7rem;
  border-radius: 5px;
  line-height: 1.7rem;
  cursor: pointer;
}

.bm-apply-tap:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.bm-side-foot {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 5px 12px;
  border-top: 1px solid var(--bm-line);
  font-size: 0.58rem;
  letter-spacing: 0.04em;
  color: var(--bm-ink-faint);
  flex-shrink: 0;
}

.bm-side-foot span {
  display: flex;
  align-items: center;
  gap: 4px;
}

.bm-transport {
  flex-shrink: 0;
  background: #101826;
  border-top: 1px solid var(--bm-line);
  padding: 5px 14px 7px;
}

.bm-seek {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 0.66rem;
  color: var(--bm-ink-faint);
  font-variant-numeric: tabular-nums;
}

.bm-seek span {
  flex-shrink: 0;
  width: 4.6rem;
  text-align: center;
}

.bm-seek-range {
  flex: 1;
  accent-color: var(--bm-teal);
  height: 14px;
  cursor: pointer;
}

.bm-transport-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 1px;
}

.bm-transport-left {
  display: flex;
  align-items: center;
  gap: 8px;
}

.bm-icon {
  border: 1px solid transparent;
  background: transparent;
  color: var(--bm-ink-soft);
  font-size: 0.72rem;
  border-radius: 5px;
  padding: 3px 7px;
  cursor: pointer;
  transition: all 0.12s ease;
  font-family: inherit;
}

.bm-icon:hover {
  color: var(--bm-ink);
  border-color: var(--bm-line);
}

.bm-play {
  width: 38px;
  height: 38px;
  border-radius: 50%;
  border: none;
  background: var(--bm-teal);
  color: #06131a;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: transform 0.1s ease, filter 0.1s ease;
}

.bm-play:hover {
  filter: brightness(1.1);
}

.bm-play:active {
  transform: scale(0.94);
}

.bm-metronome {
  border: 1px solid var(--bm-line);
}

.bm-metronome.is-on {
  color: var(--bm-teal);
  border-color: rgba(45, 212, 191, 0.4);
  background: rgba(45, 212, 191, 0.1);
}

.bm-snap {
  border: 1px solid var(--bm-line);
}

.bm-snap.is-on {
  color: var(--bm-teal);
  border-color: rgba(45, 212, 191, 0.4);
  background: rgba(45, 212, 191, 0.1);
}

.bm-state {
  font-size: 0.66rem;
  color: var(--bm-ink-faint);
}

.bm-zoom-controls {
  display: flex;
  align-items: center;
  gap: 2px;
  border: 1px solid var(--bm-line);
  border-radius: 6px;
  padding: 1px 3px;
}

.bm-zoom-controls span {
  min-width: 4.4rem;
  text-align: center;
  font-size: 0.66rem;
  color: var(--bm-ink-soft);
  font-variant-numeric: tabular-nums;
}

.bm-footer {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
}

.bm-footer .a-button {
  z-index: 0;
  font-size: 0.85rem;
  padding: 2px 12px;
}

.bm-dirty,
.bm-clean {
  margin-right: auto;
  font-size: 0.72rem;
}

.bm-dirty {
  color: #fbbf24;
}

.bm-clean {
  color: #6b7787;
}
</style>
