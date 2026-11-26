// bm 的时间轴模型 + 与 stray/vivify 谱面 timing 的互相转换。

import { ChartTypeV2 } from '@preload/chart-types'
import { RawMeasurePoint, MeasurePoint } from './types'

const DEFAULT_NUM = 4
const DEFAULT_DEN = 4
const DEFAULT_BPM = 120

/** 优先用 crypto.randomUUID，老环境/非安全上下文下退回时间戳 + 随机数 */
function make_id(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `bm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

export function create_point(
  beat_index: number,
  bpm: number,
  num = DEFAULT_NUM,
  den = DEFAULT_DEN
): RawMeasurePoint {
  return {
    id: make_id(),
    beatIndex: beat_index,
    bpm,
    num,
    den
  }
}

/**
 * 由全局 offset 和各段的拍索引/ BPM 推出每段的绝对时间（秒）。
 *
 * 第一段永远从 offset 开始，并且拍索引强制为 0；后面每段的时间 = 上一段起点
 * + 两段拍索引差 × 上一段每拍时长。与 bm 的 recalculateTiming 等价。
 */
export function recalculate_timing(offset: number, points: RawMeasurePoint[]): MeasurePoint[] {
  // 输入来自用户编辑，先过滤掉会让时间变成 NaN 的坏数据
  const safe_offset = Number.isFinite(offset) ? offset : 0
  const sorted = points
    .filter(
      (point) =>
        Number.isFinite(point.beatIndex) &&
        point.beatIndex >= 0 &&
        Number.isFinite(point.bpm) &&
        point.bpm > 0
    )
    .map((point) => ({
      ...point,
      beatIndex: Math.max(0, point.beatIndex),
      bpm: Math.max(1, point.bpm)
    }))
    .sort((a, b) => a.beatIndex - b.beatIndex)

  if (sorted.length === 0) {
    return [
      {
        id: 'default',
        beatIndex: 0,
        bpm: DEFAULT_BPM,
        num: DEFAULT_NUM,
        den: DEFAULT_DEN,
        time: safe_offset
      }
    ]
  }

  const result: MeasurePoint[] = [
    {
      ...sorted[0],
      beatIndex: 0,
      time: safe_offset
    }
  ]

  for (let i = 1; i < sorted.length; i++) {
    const prev = result[i - 1]
    const curr = sorted[i]
    const beat_diff = curr.beatIndex - prev.beatIndex
    result.push({
      ...curr,
      time: prev.time + beat_diff * (60 / prev.bpm)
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
        beatIndex: 0,
        bpm: DEFAULT_BPM,
        num: DEFAULT_NUM,
        den: DEFAULT_DEN,
        time: 0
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

/** 谱面 timing（毫秒、绝对时间）→ bm 的 offset + 拍索引模型 */
export function points_from_chart(timing: ChartTypeV2.timing[]): {
  offset: number
  points: RawMeasurePoint[]
} {
  const sorted = timing
    .filter((t) => Number.isFinite(t.time) && Number.isFinite(t.bpm) && t.bpm > 0)
    .toSorted((a, b) => a.time - b.time)

  if (sorted.length === 0) {
    return { offset: 0, points: [create_point(0, DEFAULT_BPM)] }
  }

  const offset = sorted[0].time / 1000
  const points: RawMeasurePoint[] = []
  let beat = 0

  for (let i = 0; i < sorted.length; i++) {
    if (i > 0) {
      const prev = sorted[i - 1]
      beat += ((sorted[i].time - prev.time) / 1000) * (prev.bpm / 60)
    }
    points.push({
      id: make_id(),
      // 保留小数拍；谱面里的 timing 不一定正好落在整拍上
      beatIndex: Math.round(beat * 1e6) / 1e6,
      bpm: sorted[i].bpm,
      num: sorted[i].num || DEFAULT_NUM,
      den: sorted[i].den || DEFAULT_DEN
    })
  }

  return { offset, points }
}

/** bm 的 offset + 拍索引模型 → 谱面 timing。保留每段自己的拍号。 */
export function points_to_chart(
  offset: number,
  points: RawMeasurePoint[]
): ChartTypeV2.timing[] {
  const result: ChartTypeV2.timing[] = []
  let last_time = -Infinity

  for (const point of recalculate_timing(offset, points)) {
    const time = Math.round(point.time * 1000)
    // 拍索引相同/倒退的段会算出同一时间甚至更早，直接丢弃，避免谱面里出现坏 timing
    if (time <= last_time) continue
    result.push({
      time,
      bpm: point.bpm,
      num: point.num || DEFAULT_NUM,
      den: point.den || DEFAULT_DEN
    })
    last_time = time
  }

  if (result.length === 0) {
    result.push({
      time: Math.round((Number.isFinite(offset) ? offset : 0) * 1000),
      bpm: DEFAULT_BPM,
      num: DEFAULT_NUM,
      den: DEFAULT_DEN
    })
  }

  return result
}
