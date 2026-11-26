// 频谱位图渲染。移植自 bm 库的 utils/spectrogramBitmap.ts。

import type { SpectrogramData } from './types'
import { get_spectrogram_palette } from './audio'

/**
 * 决定频谱 canvas 显示内容的所有参数。`deviceOffset` 是落在 x = 0 的
 * 设备像素列，以设备像素为单位——这样平移是精确的，不会积累舍入误差。
 */
export interface SpectrogramView {
  width: number
  height: number
  dpr: number
  zoom: number
  logBase: number
  deviceOffset: number
  spec: SpectrogramData
}

export interface SpectrogramPaintPlan {
  /** 第一个要画的像素的绝对设备列 */
  firstColumn: number
  count: number
  /** 整个视图变了，需要从头重画 */
  full: boolean
}

export const build_row_to_bin = (
  height: number,
  freq_bins: number,
  log_base: number
): Uint16Array => {
  const row_to_bin = new Uint16Array(height)
  for (let y = 0; y < height; y++) {
    const y_norm = y / height
    const bin_idx =
      log_base <= 1
        ? y_norm * (freq_bins - 1)
        : ((Math.pow(log_base, y_norm) - 1) / (log_base - 1)) * (freq_bins - 1)
    row_to_bin[y] = Math.max(0, Math.min(freq_bins - 1, Math.floor(bin_idx)))
  }
  return row_to_bin
}

/**
 * 判断新视图需要画什么。
 *
 * 纯平移只会在某一侧露出新列，所以只需要计算那些像素；调用方负责把上一帧
 * 整体移位。其它变化（缩放、高度、对数比例、新数据）都需要整帧重画。
 */
export const plan_spectrogram_paint = (
  previous: SpectrogramView | null,
  next: SpectrogramView
): SpectrogramPaintPlan | null => {
  const same_layout =
    previous !== null &&
    previous.width === next.width &&
    previous.height === next.height &&
    previous.zoom === next.zoom &&
    previous.dpr === next.dpr &&
    previous.logBase === next.logBase &&
    previous.spec === next.spec

  if (!same_layout) {
    return { firstColumn: next.deviceOffset, count: next.width, full: true }
  }

  const shift = next.deviceOffset - previous!.deviceOffset
  if (shift === 0) return null // 同一设备像素：上一帧仍然有效

  if (shift >= next.width || shift <= -next.width) {
    // 平移超过一屏：移位也会碰到全部像素，不如整帧重画
    return { firstColumn: next.deviceOffset, count: next.width, full: true }
  }

  const count = Math.abs(shift)
  const first_column =
    shift > 0 ? next.deviceOffset + next.width - count : next.deviceOffset
  return { firstColumn: first_column, count, full: false }
}

/**
 * 从绝对设备列 `first_column` 开始渲染 `count` 列到缓冲区（行跨度 `stride`），
 * 写到 `dest_column`。把位图本身传进来并令 `dest_column = firstColumn - deviceOffset`
 * 可以原地更新整帧；条带缓冲区则用 `dest_column = 0`。
 *
 * 分析帧之间大约相隔 6ms，放大后会比一个设备像素还粗，所以这里对相邻帧做
 * 线性插值，避免出现台阶。
 */
export const render_spectrogram_strip = (
  dest: Uint32Array,
  stride: number,
  view: SpectrogramView,
  first_column: number,
  count: number,
  dest_column = 0
): void => {
  const { height, zoom, dpr, logBase, spec } = view
  const { timeBins, freqBins, timeResolution, data } = spec
  const row_to_bin = build_row_to_bin(height, freqBins, logBase)
  const palette = get_spectrogram_palette(spec.maxMagnitude)
  const frames_per_device_pixel = 1 / (zoom * dpr * timeResolution)
  // 非有限步长会让所有查表落空并把整条画黑；保持原像素是更安全的失败方式。
  if (!Number.isFinite(frames_per_device_pixel) || !Number.isFinite(first_column)) return
  const max_frame = timeBins - 1
  const bottom_row = (height - 1) * stride

  for (let column = 0; column < count; column++) {
    // 绝对设备列，所以一帧只取决于它在歌曲时间轴上的位置，
    // 与这次重画从哪里开始无关。
    const frame_pos = (first_column + column) * frames_per_device_pixel
    if (frame_pos < 0) {
      // 负时间（固定播放头时左侧会出现）没有音频数据，填黑，避免平移到左边时留下旧像素
      const column_bottom_blank = bottom_row + dest_column + column
      for (let y = 0; y < height; y++) {
        dest[column_bottom_blank - y * stride] = 0xff000000
      }
      continue
    }

    let i0 = Math.floor(frame_pos)
    let i1 = i0 + 1
    let frac = frame_pos - i0
    if (i0 >= max_frame) {
      i0 = max_frame
      i1 = max_frame
      frac = 0
    }

    const offset0 = i0 * freqBins
    // 如果频谱缓冲区已经不在（例如被 detach），读取会得到 undefined。
    // 直接跳过这一列，而不是画成「无能量」色把整张图刷黑。
    if (data[offset0] === undefined) continue

    const offset1 = i1 * freqBins
    const column_bottom = bottom_row + dest_column + column

    for (let y = 0; y < height; y++) {
      const bin = row_to_bin[y]
      const a = data[offset0 + bin]
      const b = data[offset1 + bin]
      dest[column_bottom - y * stride] = palette[(a + (b - a) * frac) | 0]
    }
  }
}
