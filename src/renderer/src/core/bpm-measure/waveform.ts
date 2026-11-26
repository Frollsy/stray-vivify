// 波形峰值金字塔：按采样步长预计算 min/max，绘制时用 O(1) 查表代替逐帧扫 PCM。
// 对应 wavesurfer 的预计算 peaks 思路，但保留原始 min/max 包络。

export interface WavePeakLevel {
  /** 每个桶覆盖多少个采样 */
  stride: number
  /** 每个桶的最小值 */
  min: Float32Array
  /** 每个桶的最大值 */
  max: Float32Array
}

export interface WaveformData {
  samples: Float32Array
  sampleRate: number
  sampleCount: number
  levels: WavePeakLevel[]
}

/** 4 倍递进，保证相邻 level 可以直接合并，也保证每像素最多查 4 个桶左右 */
const STRIDES = [16, 64, 256, 1024, 4096]

const cache = new WeakMap<AudioBuffer, WaveformData>()

/**
 * 构建/复用某个 AudioBuffer 的峰值金字塔。
 * 同一个 chart 的 buffer 不变，因此关闭再打开 modal 可以直接命中。
 */
export function get_waveform_data(buffer: AudioBuffer): WaveformData {
  const cached = cache.get(buffer)
  if (cached && cached.samples && cached.sampleRate) return cached

  const samples = buffer.getChannelData(0)
  const levels: WavePeakLevel[] = []
  let prev: WavePeakLevel | null = null

  for (const stride of STRIDES) {
    const count = Math.max(1, Math.ceil(samples.length / stride))
    const min = new Float32Array(count)
    const max = new Float32Array(count)

    if (!prev) {
      // 第一层直接扫原始 PCM
      for (let b = 0; b < count; b++) {
        const start = b * stride
        const end = Math.min(start + stride, samples.length)
        let mn = samples[start] ?? 0
        let mx = mn
        for (let i = start + 1; i < end; i++) {
          const v = samples[i]
          if (v < mn) mn = v
          if (v > mx) mx = v
        }
        min[b] = mn
        max[b] = mx
      }
    } else {
      // 后面的层由上一层合并，避免重复扫全部 PCM
      const factor = stride / prev.stride
      for (let b = 0; b < count; b++) {
        const start = b * factor
        const end = Math.min(start + factor, prev.min.length)
        let mn = prev.min[start] ?? 0
        let mx = prev.max[start] ?? 0
        for (let i = start + 1; i < end; i++) {
          const lo = prev.min[i]
          const hi = prev.max[i]
          if (lo < mn) mn = lo
          if (hi > mx) mx = hi
        }
        min[b] = mn
        max[b] = mx
      }
    }

    const level: WavePeakLevel = { stride, min, max }
    levels.push(level)
    prev = level
  }

  const data: WaveformData = {
    samples,
    sampleRate: buffer.sampleRate,
    sampleCount: samples.length,
    levels
  }
  cache.set(buffer, data)
  return data
}
