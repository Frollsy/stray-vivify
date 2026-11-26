/** 一帧频谱图的时间/频率量化数据。移植自 bm 库的 types.ts。 */
export interface SpectrogramData {
  timeBins: number
  freqBins: number
  timeResolution: number
  data: Uint8Array
  maxMagnitude: number
}

/** 可编辑的变速段落：绝对时间（秒）+ BPM + 拍号 */
export interface RawMeasurePoint {
  id: string
  /** 绝对时间，单位秒 */
  time: number
  bpm: number
  /** 拍号，保留谱面原有的 num/den */
  num: number
  den: number
}

/** 由绝对时间推导出来的段落：额外带累积拍索引，供节拍线和节拍器使用 */
export interface MeasurePoint extends RawMeasurePoint {
  /** 从歌曲开头累计的拍数（四分音符为一拍） */
  beatIndex: number
}

export interface MeasureView {
  /** 每秒多少像素 */
  zoom: number
  /** 已经滚过的像素 */
  scrollLeft: number
}
