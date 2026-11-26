// 频谱配色。移植自 bm 库的 utils/audioUtils.ts。

/** 把线性幅度映射到「紫 → 红 → 黄 → 白」的伪彩色 */
export const get_spectrogram_color = (magnitude: number): [number, number, number] => {
  if (!Number.isFinite(magnitude)) return [0, 0, 0]

  // -80dB 作为底噪
  const db = 20 * Math.log10(magnitude + 1e-9)
  const val = Math.max(0, Math.min(1, (db + 80) / 80))

  let r: number
  let g: number
  let b: number

  if (val < 0.25) {
    const t = val / 0.25
    r = t * 128
    g = 0
    b = t * 128
  } else if (val < 0.5) {
    const t = (val - 0.25) / 0.25
    r = 128 + t * 127
    g = 0
    b = 128 * (1 - t)
  } else if (val < 0.75) {
    const t = (val - 0.5) / 0.25
    r = 255
    g = t * 255
    b = 0
  } else {
    const t = (val - 0.75) / 0.25
    r = 255
    g = 255
    b = t * 255
  }

  return [Math.floor(r), Math.floor(g), Math.floor(b)]
}

/** 预计算 256 色 ABGR 调色板，供 Uint32Array 直接写 ImageData */
export const get_spectrogram_palette = (max_magnitude: number): Uint32Array => {
  const palette = new Uint32Array(256)
  if (max_magnitude <= 0) {
    palette.fill(0xff000000)
    return palette
  }
  for (let i = 0; i < 256; i++) {
    const magnitude = (i / 255) * max_magnitude
    const [r, g, b] = get_spectrogram_color(magnitude)
    palette[i] = (255 << 24) | (b << 16) | (g << 8) | r
  }
  return palette
}
