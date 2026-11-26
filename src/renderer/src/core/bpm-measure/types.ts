/** 一帧频谱图的时间/频率量化数据。移植自 bm 库的 types.ts。 */
export interface SpectrogramData {
  timeBins: number
  freqBins: number
  timeResolution: number
  data: Uint8Array
  maxMagnitude: number
}

/** bm 的变速段落：以「拍」为锚点，时间由 offset 与前面各段推出来。 */
export interface MeasurePoint {
  id: string
  /** 该段从第几拍开始（四分音符为一拍） */
  beatIndex: number
  bpm: number
  /** 拍号，保留谱面原有的 num/den */
  num: number
  den: number
  /** 由 recalculateTiming 算出来的绝对时间（秒） */
  time: number
}

export type RawMeasurePoint = Omit<MeasurePoint, 'time'>

export interface MeasureView {
  /** 每秒多少像素 */
  zoom: number
  /** 已经滚过的像素 */
  scrollLeft: number
}
