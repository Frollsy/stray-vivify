// 频谱图计算。移植自 bm 库的 utils/spectrogram.ts。

import type { SpectrogramData } from './types'
import { compute_fft, get_hann_window } from './fft'

export interface SpectrogramRequest {
  channelData: Float32Array
  sampleRate: number
  fftSize: number
  hopSize: number
}

export type SpectrogramMessage =
  | { type: 'progress'; progress: number }
  | { type: 'done'; spectrogram: SpectrogramData }
  | { type: 'error'; message: string }

export type SpectrogramEmit = (message: SpectrogramMessage, transfer?: Transferable[]) => void

/**
 * 当某个帧的峰值比当前归一化区间高出一个比例时，开启一个新区间。
 * 合并相近的区间可以让区间列表保持很小；一个超出 1% 的帧最多只会削掉
 * 动态范围顶端的 1%。
 */
const REGION_GROWTH = 1.01
const PROGRESS_UPDATES = 24
const YIELD_INTERVAL_FRAMES = 64

export const count_frames = (sample_count: number, fft_size: number, hop_size: number): number =>
  sample_count <= 0 || fft_size <= 0 || hop_size <= 0
    ? 0
    : Math.max(1, Math.floor((sample_count - fft_size) / hop_size) + 1)

/**
 * 计算全分辨率频谱图。
 *
 * 结果按「时间 × 频率」量化为一字节一格，所以必须先知道整段峰值才能写字节。
 * 为了避免把整张 float 幅度谱留在内存里，计算时按区间记录归一化用的比例，
 * 最后再按真实峰值统一缩放这些区间。这样峰值内存是 `timeBins * freqBins`
 * 字节而不是 4 倍，代价是相对 float 计算最多一个量化误差。
 * 缩放本身是 O(buffer)：区间是首尾相接的，每个字节只会被访问一次。
 *
 * `yield_control` 让主线程调用方可以在分块之间让出事件循环；在 worker 里可以省略。
 */
export const run_spectrogram_job = async (
  request: SpectrogramRequest,
  emit: SpectrogramEmit,
  yield_control?: (() => Promise<void>) | null
): Promise<void> => {
  const { channelData, sampleRate, fftSize, hopSize } = request
  const freq_bins = fftSize >> 1
  const time_bins = count_frames(channelData.length, fftSize, hopSize)
  if (
    time_bins === 0 ||
    !Number.isFinite(sampleRate) ||
    sampleRate <= 0 ||
    fftSize < 2 ||
    (fftSize & (fftSize - 1)) !== 0
  ) {
    emit({ type: 'error', message: 'Invalid audio data or spectrogram parameters.' })
    return
  }

  const window = get_hann_window(fftSize)
  const input = new Float32Array(fftSize)
  const mags = new Float32Array(freq_bins)
  const data = new Uint8Array(time_bins * freq_bins)

  // 按归一化峰值分组的字节区间
  const segments: { end: number; max: number }[] = []
  let segment_peak = 0
  let max_magnitude = 0

  const progress_every = Math.max(1, Math.floor(time_bins / PROGRESS_UPDATES))
  let next_progress_at = progress_every

  for (let t = 0; t < time_bins; t++) {
    const offset = t * hopSize
    for (let i = 0; i < fftSize; i++) {
      const idx = offset + i
      input[i] = (idx < channelData.length ? channelData[idx] : 0) * window[i]
    }
    compute_fft(input, mags)

    let frame_peak = 0
    for (let f = 0; f < freq_bins; f++) {
      const m = mags[f]
      if (m > frame_peak) frame_peak = m
    }
    if (frame_peak > max_magnitude) max_magnitude = frame_peak
    if (segment_peak <= 0 || frame_peak > segment_peak * REGION_GROWTH) {
      if (segment_peak > 0) segments.push({ end: t * freq_bins, max: segment_peak })
      segment_peak = frame_peak
    }

    const scale = segment_peak > 0 ? 255 / segment_peak : 0
    const base = t * freq_bins
    for (let f = 0; f < freq_bins; f++) {
      const v = mags[f] * scale
      data[base + f] = v >= 255 ? 255 : v | 0
    }

    if (t + 1 >= next_progress_at) {
      next_progress_at += progress_every
      emit({ type: 'progress', progress: (t + 1) / time_bins })
    }
    if (yield_control && (t + 1) % YIELD_INTERVAL_FRAMES === 0) await yield_control()
  }

  if (segment_peak > 0) segments.push({ end: data.length, max: segment_peak })

  if (max_magnitude > 0) {
    const final_scale = 255 / max_magnitude
    let start = 0
    for (let s = 0; s < segments.length; s++) {
      const segment = segments[s]
      // 该区间的字节是按 `255 / segment.max` 写的，现在统一到最终比例。
      const used_scale = 255 / segment.max
      const factor = used_scale > 0 ? final_scale / used_scale : 0
      if (factor !== 1) {
        for (let i = start; i < segment.end; i++) {
          const v = data[i] * factor
          data[i] = v > 255 ? 255 : v | 0
        }
      }
      start = segment.end
    }
  }

  emit(
    {
      type: 'done',
      spectrogram: {
        timeBins: time_bins,
        freqBins: freq_bins,
        timeResolution: hopSize / sampleRate,
        data,
        maxMagnitude: max_magnitude
      }
    },
    [data.buffer]
  )
}
