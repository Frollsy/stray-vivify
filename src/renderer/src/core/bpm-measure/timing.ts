// 绝对时间（秒）模型：与 chart.diff.timing 的「时间 + BPM」行为对齐。
// beatIndex 只是派生值，用于画节拍线和节拍器，不参与编辑。

import { ChartTypeV2 } from '@preload/chart-types'
import { RawMeasurePoint, MeasurePoint } from './types'

const DEFAULT_BPM = 120
const DEFAULT_NUM = 4
const DEFAULT_DEN = 4

/** 优先用 crypto.randomUUID，老环境/非安全上下文下退回时间戳 + 随机数 */
function make_id(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `bm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

export function create_point(
  time: number,
  bpm: number,
  num = DEFAULT_NUM,
  den = DEFAULT_DEN
): RawMeasurePoint {
  return {
    id: make_id(),
    time,
    bpm,
    num,
    den
  }
}

/**
 * 按绝对时间排序，并推导每段的累积拍索引。
 * 时间完全由用户编辑，不再由 beatIndex 反推。
 */
export function derive_timing(points: RawMeasurePoint[]): MeasurePoint[] {
  const sorted = points
    .filter(
      (point) =>
        Number.isFinite(point.time) &&
        Number.isFinite(point.bpm) &&
        point.bpm > 0
    )
    .map((point) => ({
      ...point,
      bpm: Math.max(1, point.bpm)
    }))
    .sort((a, b) => a.time - b.time)

  if (sorted.length === 0) {
    return [
      {
        id: 'default',
        time: 0,
        bpm: DEFAULT_BPM,
        num: DEFAULT_NUM,
        den: DEFAULT_DEN,
        beatIndex: 0
      }
    ]
  }

  const result: MeasurePoint[] = []
  let beat = 0
  for (let i = 0; i < sorted.length; i++) {
    if (i > 0) {
      const prev = sorted[i - 1]
      beat += ((sorted[i].time - prev.time) * prev.bpm) / 60
    }
    result.push({
      ...sorted[i],
      beatIndex: beat
    })
  }
  return result
}

/** 二分查找 time <= 给定时间的最后一段 */
export function get_point_at_time(
  time: number,
  points: MeasurePoint[]
): { point: MeasurePoint; index: number } {
  if (points.length === 0) {
    return {
      point: {
        id: 'default',
        time: 0,
        bpm: DEFAULT_BPM,
        num: DEFAULT_NUM,
        den: DEFAULT_DEN,
        beatIndex: 0
      },
      index: 0
    }
  }
  const query = Number.isFinite(time) ? time : points[0].time
  let low = 0
  let high = points.length - 1
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (points[mid].time <= query) low = mid
    else high = mid - 1
  }
  return { point: points[low], index: low }
}

export function get_beat_at_time(time: number, points: MeasurePoint[]): number {
  const { point } = get_point_at_time(time, points)
  const seconds_per_beat = 60 / point.bpm
  return point.beatIndex + (time - point.time) / seconds_per_beat
}

export function get_time_at_beat_index(beat_index: number, points: MeasurePoint[]): number {
  if (points.length === 0) return 0
  const query = Number.isFinite(beat_index) ? beat_index : 0
  let point = points[0]
  for (let i = points.length - 1; i >= 0; i--) {
    if (query >= points[i].beatIndex) {
      point = points[i]
      break
    }
  }
  const beat_diff = query - point.beatIndex
  return point.time + beat_diff * (60 / point.bpm)
}

/** 谱面 timing（毫秒、绝对时间）→ 可编辑段落（秒） */
export function points_from_chart(timing: ChartTypeV2.timing[]): RawMeasurePoint[] {
  return timing
    .filter((t) => Number.isFinite(t.time) && Number.isFinite(t.bpm) && t.bpm > 0)
    .toSorted((a, b) => a.time - b.time)
    .map((t) => ({
      id: make_id(),
      time: t.time / 1000,
      bpm: t.bpm,
      num: t.num || DEFAULT_NUM,
      den: t.den || DEFAULT_DEN
    }))
}

/** 可编辑段落（秒）→ 谱面 timing（毫秒、绝对时间） */
export function points_to_chart(points: RawMeasurePoint[]): ChartTypeV2.timing[] {
  const result = points
    .filter(
      (point) =>
        Number.isFinite(point.time) &&
        Number.isFinite(point.bpm) &&
        point.bpm > 0
    )
    .toSorted((a, b) => a.time - b.time)
    .map((point) => ({
      time: Math.round(point.time * 1000),
      bpm: Math.max(1, point.bpm),
      num: point.num || DEFAULT_NUM,
      den: point.den || DEFAULT_DEN
    }))

  if (result.length === 0) {
    return [{ time: 0, bpm: DEFAULT_BPM, num: DEFAULT_NUM, den: DEFAULT_DEN }]
  }
  return result
}
