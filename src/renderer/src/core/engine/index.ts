/**
 * @sv/engine —— stray/vivify 重构的引擎层
 *
 * 设计约束（违反任何一条就把性能还回去了）：
 *   1. 零 Vue、零 DOM、零全局状态、零隐式事件
 *   2. 帧循环里不分配（区间遍历用回调，结果缓冲由调用方复用）
 *   3. 所有查询走索引，不做全表扫描
 *   4. 所有写操作是可撤销的显式调用，返回结构化结果
 */

export { ChunkedSorted, DEFAULT_CHUNK_SIZE } from './chunked-notes'
export type { TimedItem, Cursor } from './chunked-notes'

export { NoteStore, kindOf, sameNote } from './note-store'
export type { Note, NoteCounts, NoteKind, AddResult, StoreOptions } from './note-store'

export {
  VisibleWindow,
  solveVisibleTimeRange,
  BOTTOM_DECORATION
} from './visible-set'
export type { ViewportParams } from './visible-set'

export { TimingMap, beatLevel } from './timing-map'
export type { Timing, BeatLine } from './timing-map'

export { DisplayPool } from './pool'
export type { PoolOptions } from './pool'

export { AudioClock } from './audio-clock'
export type { AudioClockOptions, SyncResult } from './audio-clock'

export { Scene } from './scene'
export type {
  SceneBackend,
  SceneFrameResult,
  SceneMetrics,
  SceneOptions,
  SceneWorld,
  NoteDisplay
} from './scene'
