// 波形渲染器：把波形烘焙到离屏位图，滚动时只平移位图。
// 与 Vue 组件解耦，组件只负责传入 canvas、尺寸和视图状态。

import { Container, Graphics } from 'pixi.js'
import { Storage } from '@renderer/core/storage'
import type { Chart } from '@renderer/core/chart/chart'
import type { Chart_diff } from '@renderer/core/chart/diff'
import type { MeasureView } from './types'
import type { WaveformData, WavePeakLevel } from './waveform'

const BITMAP_MARGIN = 256
const BACKGROUND_COLOR = '#0b1220'
const WAVE_COLOR = '#2dd4bf'
const CENTER_COLOR = '#1a2438'

export class WaveformRenderer {
  private readonly waveform: WaveformData
  private readonly samples: Float32Array
  private readonly sampleRate: number

  private bitmap: HTMLCanvasElement | null = null
  private bitmapOrigin = 0
  private bitmapWidth = 0
  private bitmapHeight = 0
  private bitmapZoom = 0
  private bitmapDpr = 0
  private drawKey = ''

  private top = new Float32Array(0)
  private bottom = new Float32Array(0)

  constructor(waveform: WaveformData) {
    this.waveform = waveform
    this.samples = waveform.samples
    this.sampleRate = waveform.sampleRate
  }

  /** 浏览器可能丢弃 canvas 内容，恢复可见时调用 */
  invalidate(): void {
    this.bitmap = null
    this.drawKey = ''
  }

  destroy(): void {
    this.bitmap = null
    this.drawKey = ''
  }

  render(
    canvas: HTMLCanvasElement,
    cssWidth: number,
    cssHeight: number,
    view: MeasureView,
    dpr: number
  ): void {
    if (cssWidth <= 0 || cssHeight <= 0) return

    const viewWidth = Math.max(1, Math.floor(cssWidth * dpr))
    const viewHeight = Math.max(1, Math.floor(cssHeight * dpr))
    if (canvas.width !== viewWidth || canvas.height !== viewHeight) {
      canvas.width = viewWidth
      canvas.height = viewHeight
      this.drawKey = ''
    }
    const cssWidthStr = `${cssWidth}px`
    const cssHeightStr = `${cssHeight}px`
    if (canvas.style.width !== cssWidthStr) canvas.style.width = cssWidthStr
    if (canvas.style.height !== cssHeightStr) canvas.style.height = cssHeightStr

    const scrollDev = view.scrollLeft * dpr
    this.ensureBitmap(scrollDev, viewWidth, viewHeight, view.zoom, dpr)
    if (!this.bitmap) return

    const offset = scrollDev - this.bitmapOrigin
    const drawKey = `${offset}|${this.bitmapOrigin}|${this.bitmapWidth}|${viewWidth}|${viewHeight}|${view.zoom}|${dpr}`
    if (drawKey === this.drawKey) return

    const ctx = canvas.getContext('2d')
    if (!ctx) return

    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.fillStyle = BACKGROUND_COLOR
    ctx.fillRect(0, 0, viewWidth, viewHeight)

    const centerY = viewHeight / 2
    ctx.beginPath()
    ctx.strokeStyle = CENTER_COLOR
    ctx.lineWidth = Math.max(1, dpr)
    ctx.moveTo(0, centerY)
    ctx.lineTo(viewWidth, centerY)
    ctx.stroke()

    ctx.imageSmoothingEnabled = true
    // 全局列 g 的屏幕位置是 g - scrollDev；位图第 j 列对应 g = origin + j
    ctx.drawImage(this.bitmap, -offset, 0)
    this.drawKey = drawKey
  }

  private ensureBitmap(
    scrollDev: number,
    viewWidth: number,
    viewHeight: number,
    zoom: number,
    dpr: number
  ): void {
    const needsRebuild =
      !this.bitmap ||
      this.bitmapZoom !== zoom ||
      this.bitmapDpr !== dpr ||
      this.bitmapHeight !== viewHeight ||
      this.bitmapWidth < viewWidth + BITMAP_MARGIN * 2 ||
      scrollDev < this.bitmapOrigin ||
      scrollDev + viewWidth > this.bitmapOrigin + this.bitmapWidth

    if (!needsRebuild) return

    const origin = Math.floor(scrollDev - BITMAP_MARGIN)
    const built = this.buildBitmap(origin, viewWidth + BITMAP_MARGIN * 2, viewHeight, zoom, dpr)
    if (!built) this.bitmap = null
  }

  private buildBitmap(
    origin: number,
    bitmapWidth: number,
    height: number,
    zoom: number,
    dpr: number
  ): boolean {
    const bitmap = this.bitmap ?? document.createElement('canvas')
    if (bitmap.width !== bitmapWidth || bitmap.height !== height) {
      bitmap.width = bitmapWidth
      bitmap.height = height
    }
    this.bitmap = bitmap

    const ctx = bitmap.getContext('2d')
    if (!ctx) return false

    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, bitmapWidth, height)

    const waveform = this.waveform
    // 每一列对应固定的全局设备像素列，与 scroll 无关
    const samplesPerDevicePixel = this.sampleRate / (zoom * dpr)
    let level: WavePeakLevel | null = null
    for (const candidate of waveform.levels) {
      if (candidate.stride <= samplesPerDevicePixel) level = candidate
      else break
    }

    if (this.top.length < bitmapWidth) {
      this.top = new Float32Array(bitmapWidth)
      this.bottom = new Float32Array(bitmapWidth)
    }

    const centerY = height / 2
    const amplitude = height / 2

    for (let j = 0; j < bitmapWidth; j++) {
      const global = origin + j
      let start = Math.floor(global * samplesPerDevicePixel)
      let end = Math.floor((global + 1) * samplesPerDevicePixel)

      if (end <= 0 || start >= this.samples.length) {
        this.top[j] = centerY
        this.bottom[j] = centerY
        continue
      }

      if (start < 0) start = 0
      if (end <= start) end = start + 1
      if (end > this.samples.length) end = this.samples.length

      let min = 0
      let max = 0
      if (level) {
        const stride = level.stride
        const first = Math.floor(start / stride)
        const last = Math.floor((end - 1) / stride)
        min = level.min[first]
        max = level.max[first]
        for (let b = first + 1; b <= last; b++) {
          const lo = level.min[b]
          const hi = level.max[b]
          if (lo < min) min = lo
          if (hi > max) max = hi
        }
      } else {
        min = this.samples[start]
        max = min
        for (let i = start + 1; i < end; i++) {
          const value = this.samples[i]
          if (value < min) min = value
          if (value > max) max = value
        }
      }

      const peak = Math.max(Math.abs(min), Math.abs(max))
      const half = peak * amplitude
      this.top[j] = centerY - half
      this.bottom[j] = centerY + half
    }

    // 位图内部只画波形；背景和中心线由可见 canvas 每帧补
    ctx.beginPath()
    ctx.moveTo(0, this.top[0])
    for (let j = 1; j < bitmapWidth; j++) ctx.lineTo(j, this.top[j])
    for (let j = bitmapWidth - 1; j >= 0; j--) ctx.lineTo(j, this.bottom[j])
    ctx.closePath()
    ctx.fillStyle = WAVE_COLOR
    ctx.fill()

    this.bitmapOrigin = origin
    this.bitmapWidth = bitmapWidth
    this.bitmapHeight = height
    this.bitmapZoom = zoom
    this.bitmapDpr = dpr
    return true
  }
}

export interface WaveformDrawerHost {
  chart: Chart
  diff: Chart_diff
  sizing: { total_width: number; lane_width: number }
  get_y(t: number, c: number, m: number): number
}

/**
 * 编辑器里的竖向波形层。
 * 时间轴对应 y，振幅对应 x；只依赖 scale 和 current_time。
 */
export class WaveformDrawer {
  container: Container
  private graphics: Graphics
  private host: WaveformDrawerHost
  private scale = 0
  private visible = 0
  private anchor = 0
  private start = 0
  private centerX = 0
  private halfWidth = 0
  private widthSetting = -1

  constructor(host: WaveformDrawerHost) {
    this.host = host
    this.container = new Container({ label: 'waveform', zIndex: 0 })
    this.container.alpha = Math.max(0, Math.min(1, Storage.settings.waveform.alpha))
    this.container.visible = Storage.settings.waveform.enabled
    this.graphics = new Graphics()
    this.container.addChild(this.graphics)
    this.resize()
  }

  resize() {
    const boardWidth = this.host.diff.max_lane.value * this.host.sizing.lane_width
    this.centerX = 50 + boardWidth / 2
    const percent = Math.max(0, Math.min(100, Storage.settings.waveform.width))
    this.halfWidth = (boardWidth * percent) / 200
    this.widthSetting = Storage.settings.waveform.width
    // 下一次 update 强制重建
    this.scale = 0
  }

  update(current: number) {
    const settings = Storage.settings.waveform
    this.container.visible = settings.enabled
    this.container.alpha = Math.max(0, Math.min(1, settings.alpha))
    if (!settings.enabled) return

    if (settings.width !== this.widthSetting) this.resize()

    const scale = Storage.computes.mul.value
    const visible = Math.max(500, Storage.computes.visible.value)
    if (
      !this.scale ||
      scale !== this.scale ||
      visible !== this.visible ||
      current < this.anchor - visible / 2 ||
      current > this.anchor + visible / 2
    ) {
      this.rebuild(current, scale, visible)
    }
    this.container.y = this.host.get_y(this.start, current, scale)
  }

  destroy() {
    this.container.destroy({ children: true })
  }

  private rebuild(current: number, scale: number, visible: number) {
    const waveform = this.host.chart.audio.waveform
    const start = current - visible
    const end = current + visible * 2
    const rows = Math.max(1, Math.ceil((end - start) * scale))
    const samplesPerRow = waveform.sampleRate / (scale * 1000)

    let level: WavePeakLevel | null = null
    for (const candidate of waveform.levels) {
      if (candidate.stride <= samplesPerRow) level = candidate
      else break
    }

    const peaks = new Float32Array(rows)
    for (let row = 0; row < rows; row++) {
      const time = start + row / scale
      let sampleStart = Math.floor((time / 1000) * waveform.sampleRate)
      let sampleEnd = Math.floor(((time + 1 / scale) / 1000) * waveform.sampleRate)

      if (sampleEnd <= 0 || sampleStart >= waveform.samples.length) continue
      if (sampleStart < 0) sampleStart = 0
      if (sampleEnd <= sampleStart) sampleEnd = sampleStart + 1
      if (sampleEnd > waveform.samples.length) sampleEnd = waveform.samples.length

      let min = 0
      let max = 0
      if (level) {
        const stride = level.stride
        const first = Math.floor(sampleStart / stride)
        const last = Math.floor((sampleEnd - 1) / stride)
        min = level.min[first]
        max = level.max[first]
        for (let b = first + 1; b <= last; b++) {
          const lo = level.min[b]
          const hi = level.max[b]
          if (lo < min) min = lo
          if (hi > max) max = hi
        }
      } else {
        min = waveform.samples[sampleStart]
        max = min
        for (let i = sampleStart + 1; i < sampleEnd; i++) {
          const value = waveform.samples[i]
          if (value < min) min = value
          if (value > max) max = value
        }
      }

      peaks[row] = Math.max(Math.abs(min), Math.abs(max))
    }

    this.graphics.clear()
    this.graphics.moveTo(this.centerX, 0)
    for (let row = 0; row < rows; row++) {
      this.graphics.lineTo(this.centerX + peaks[row] * this.halfWidth, -row)
    }
    for (let row = rows - 1; row >= 0; row--) {
      this.graphics.lineTo(this.centerX - peaks[row] * this.halfWidth, -row)
    }
    this.graphics.closePath()
    this.graphics.fill('#2dd4bf')

    this.scale = scale
    this.visible = visible
    this.anchor = current
    this.start = start
  }
}
