# bpm-measure 模块说明

本文介绍 `src/renderer/src/core/bpm-measure/` 的入口、数据模型、每个模块的职责与主要函数，以及 `bpm-measure-modal.vue` 的整体工作流。

---

## 1. 入口

### 1.1 UI 入口

目前唯一的用户入口在 `chart-timing.vue`：

```ts
function open_bpm_measure() {
  modal.BpmMeasureModal.show({})
  index.value = -1
}
```

对应按钮：

```html
<a-button2 class="timing-add" msg="波形图" @click="open_bpm_measure()" />
```

`BpmMeasureModal` 在 `core/misc/modal.ts` 中注册：

```ts
static BpmMeasureModal = new modal(BpmMeasureModal)
```

因此任何组件都可以这样打开：

```ts
modal.BpmMeasureModal.show({})
```

### 1.2 数据入口

modal 打开时直接使用当前谱面：

```ts
const chart = Chart.$current
const audio = chart.audio
```

- `chart.diff.timing`：当前谱面的 timing，单位毫秒；
- `chart.audio.waveform`：打开谱面时已经预计算好的波形峰值数据；
- `chart.audio.refs.current_ms` / `paused`：播放状态；
- `chart.hit_sounder`：编辑器打击音系统。

### 1.3 模块入口

`bpm-measure/` 没有统一 `index.ts`，按文件直接导入：

```ts
import { WaveformRenderer, WaveformDrawer } from '@renderer/core/bpm-measure/waveform-renderer'
import { get_waveform_data } from '@renderer/core/bpm-measure/waveform'
import { derive_timing, points_from_chart, points_to_chart } from '@renderer/core/bpm-measure/timing'
```

---

## 2. 文件概览

| 文件 | 职责 |
| --- | --- |
| `types.ts` | timing 点、频谱数据、视图状态的类型 |
| `waveform.ts` | 波形峰值金字塔与缓存 |
| `timing.ts` | 绝对时间 timing 模型与 chart timing 互转 |
| `fft.ts` | 汉宁窗、基 2 FFT |
| `spectrogram.ts` | 全分辨率频谱计算任务 |
| `spectrogram-worker.ts` | 频谱 Web Worker 壳 |
| `audio.ts` | 频谱配色 |
| `spectrogram-bitmap.ts` | 频谱位图规划与渲染 |
| `waveform-renderer.ts` | Canvas2D 波形渲染器 + Pixi `WaveformDrawer` |
| `bpm-measure-modal.vue` | 完整交互界面、timing 编辑、节拍器、频谱任务调度 |

---

## 3. 数据模型

### 3.1 Timing 点

`types.ts`：

```ts
interface RawMeasurePoint {
  id: string
  time: number   // 秒
  bpm: number
  num: number    // 拍号分子
  den: number    // 拍号分母
}

interface MeasurePoint extends RawMeasurePoint {
  beatIndex: number // 由时间推导出来的累积拍数
}
```

关键点：

- 编辑使用**绝对时间**，与 `chart.diff.timing` 的行为对齐；
- UI 显示/输入使用 **ms**，内部存秒；
- `beatIndex` 只用于画节拍线和驱动节拍器，不参与用户编辑；
- 第一段的时间可以编辑，不再有全局 `offset`。

### 3.2 波形数据

```ts
interface WavePeakLevel {
  stride: number
  min: Float32Array
  max: Float32Array
}

interface WaveformData {
  samples: Float32Array
  sampleRate: number
  sampleCount: number
  levels: WavePeakLevel[]
}
```

### 3.3 频谱数据

```ts
interface SpectrogramData {
  timeBins: number
  freqBins: number
  timeResolution: number
  data: Uint8Array
  maxMagnitude: number
}
```

`data` 是 `timeBins * freqBins` 的字节数组，按时间 × 频率排列。

---

## 4. 逐模块函数

### 4.1 `types.ts`

只有类型定义，没有运行时代码。

| 类型 | 说明 |
| --- | --- |
| `RawMeasurePoint` | 可编辑 timing 段落 |
| `MeasurePoint` | 带 `beatIndex` 的派生段落 |
| `SpectrogramData` | 频谱结果 |
| `MeasureView` | 波形视图：`zoom`（px/s）与 `scrollLeft`（px） |

### 4.2 `waveform.ts`

#### `get_waveform_data(buffer)`

构建或复用某个 `AudioBuffer` 的峰值金字塔。

- 以 `AudioBuffer` 为 key 使用 `WeakMap` 缓存；
- 第一层 `stride = 16` 直接扫原始 PCM；
- 后续层 `64 / 256 / 1024 / 4096` 由上一层合并得到；
- 返回 `samples`、`sampleRate` 和所有 `levels`。

这个函数在 `Chart_audio` 构造时调用，所以打开曲目就已经完成波形预计算；`Chart_audio.waveform` 还保留了惰性兜底，旧实例缺少数据时会自动补算。

### 4.3 `timing.ts`

#### `create_point(time, bpm, num = 4, den = 4)`

创建一个新的 `RawMeasurePoint`，自动生成 id。

#### `derive_timing(points)`

- 过滤非法时间/BPM；
- 按 `time` 排序；
- 从第一段开始，用上一段的 BPM 累积计算后续 `beatIndex`；
- 返回 `MeasurePoint[]`。

这是“绝对时间 → 节拍索引”的唯一入口。

#### `get_point_at_time(time, points)`

二分查找 `time <= 给定时间` 的最后一段，返回 `{ point, index }`。

#### `get_beat_at_time(time, points)`

先找到所属段落，再计算：

```text
beat = point.beatIndex + (time - point.time) / (60 / bpm)
```

#### `get_time_at_beat_index(beat_index, points)`

`get_beat_at_time` 的逆运算，用于节拍器按拍调度。

#### `points_from_chart(timing)`

把谱面 timing（毫秒、绝对时间）转换成可编辑的 `RawMeasurePoint[]`（秒）。

#### `points_to_chart(points)`

把编辑中的绝对时间段落转换回谱面 timing（毫秒、排序、取整）。

### 4.4 `fft.ts`

#### `get_hann_window(length)`

生成汉宁窗，用于减少频谱泄漏。

#### `compute_fft(input, out?)`

- 基 2 迭代 FFT；
- 输入长度必须是 2 的幂；
- 内部复用 `fft_real_cache` / `fft_imag_cache`，避免每帧分配；
- 返回 `n / 2` 个幅度值，可传入 `out` 复用数组。

### 4.5 `spectrogram.ts`

#### `count_frames(sample_count, fft_size, hop_size)`

计算可分析帧数：

```text
max(1, floor((sample_count - fft_size) / hop_size) + 1)
```

参数非法时返回 0。

#### `run_spectrogram_job(request, emit, yield_control?)`

完整频谱任务：

1. 校验参数；
2. 生成汉宁窗；
3. 逐帧加窗并执行 `compute_fft`；
4. 按帧峰值把时间轴划分成若干归一化区间；
5. 每帧先按当前区间峰值缩放成 `Uint8`；
6. 结束后按全局最大峰值统一重缩放；
7. 通过 `emit` 发送 `progress` / `done` / `error`。

`yield_control` 允许主线程调用方每 64 帧让出一次事件循环；worker 中不需要传。

### 4.6 `spectrogram-worker.ts`

- 监听 `message`，接收 `SpectrogramRequest`；
- 调用 `run_spectrogram_job`；
- 把消息通过 `postMessage` 发回主线程，并转移频谱 `data.buffer`。

### 4.7 `audio.ts`

#### `get_spectrogram_color(magnitude)`

把线性幅度转成 `[r, g, b]`：

- 以 `-80 dB` 为底；
- 依次经过紫 → 红 → 黄 → 白的伪彩色映射。

#### `get_spectrogram_palette(max_magnitude)`

预计算 256 色 ABGR 调色板，供 `Uint32Array` 直接写 `ImageData`。

### 4.8 `spectrogram-bitmap.ts`

#### `build_row_to_bin(height, freq_bins, log_base)`

把画布行映射到频率 bin：

- `log_base <= 1` 时线性映射；
- 否则按对数映射；
- 结果限制在 `0 ~ freq_bins - 1`。

#### `plan_spectrogram_paint(previous, next)`

判断这一帧需要怎么画：

- 布局/缩放/高度/对数比例/数据变化 → `full: true`；
- 时间偏移为 0 → 返回 `null`；
- 纯平移且位移小于一屏 → 只计算新露出的列；
- 位移超过一屏 → 整帧重画。

#### `render_spectrogram_strip(dest, stride, view, first_column, count, dest_column)`

从绝对设备列 `first_column` 开始，渲染 `count` 列到目标缓冲区。

- 使用绝对设备列，因此每一列只取决于歌曲时间轴位置；
- 对相邻分析帧做线性插值；
- 负时间列填黑；
- 写入 `Uint32Array`（ABGR）。

### 4.9 `waveform-renderer.ts`

#### `class WaveformRenderer`

Canvas2D 波形渲染器，供 modal 使用。

| 方法 | 作用 |
| --- | --- |
| `constructor(waveform)` | 保存 `WaveformData`、samples、sampleRate |
| `invalidate()` | 丢弃位图，标签页恢复可见时强制重建 |
| `destroy()` | 释放位图引用 |
| `render(canvas, cssWidth, cssHeight, view, dpr)` | 同步 canvas 尺寸、确保位图、按当前滚动平移绘制 |
| `ensureBitmap(...)` | 判断位图是否需要重建（缩放/DPR/高度/滚动越界） |
| `buildBitmap(...)` | 按绝对设备像素列采样峰值并绘制到离屏 canvas |

关键细节：

- 位图带有 `BITMAP_MARGIN = 256` 的左右余量；
- 每列对应固定的全局设备像素列，滚动时只 `drawImage` 平移；
- 波形使用对称包络：`peak = max(abs(min), abs(max))`；
- 背景和中心线由可见 canvas 每次补画，位图只保存波形本身。

#### `class WaveformDrawer`

Pixi 编辑器中的竖向波形层。

| 方法 | 作用 |
| --- | --- |
| `constructor(host)` | 创建 `Container` + `Graphics`，读取 `Storage.settings.waveform` |
| `resize()` | 根据 `max_lane * lane_width` 计算中心与半宽 |
| `update(current)` | 应用设置，按需重建几何，并让容器跟随音频时间 |
| `rebuild(current, scale, visible)` | 采样峰值并生成竖向 `Graphics` 多边形 |
| `destroy()` | 销毁容器 |

依赖：

- `host.chart.audio.waveform`；
- `host.get_y(t, c, m)` 与 note 使用同一时间映射；
- `Storage.computes.mul`（px/ms）；
- `Storage.computes.visible`（当前可见时间窗口）；
- `Storage.settings.waveform.enabled / alpha / width`。

`width` 是相对轨道板 `max_lane * lane_width` 的百分比，中心保持在轨道板中央。

---

## 5. `bpm-measure-modal.vue` 工作流

### 5.1 打开时

```ts
onMounted(() => {
  ShortCuts.stop_listening()
  previous_play_rate = audio.play_rate
  audio.pause()
  audio.play_rate = 1
  ...
  nextTick(() => {
    // 读取 stage 尺寸、挂 ResizeObserver、先绘制
    // 30ms 后启动频谱
  })
})
```

- 暂停音频，保存并临时重置播放速率；
- 禁用全局快捷键；
- 监听 Space、visibilitychange；
- 先绘制波形工作台，再延迟启动频谱，避免白屏；
- 路由变化时自动关闭，不应用未保存 timing。

### 5.2 Timing 状态

| 名称 | 作用 |
| --- | --- |
| `raw_points` | 可编辑绝对时间段落（秒） |
| `points` | `derive_timing(raw_points)` 的派生结果 |
| `sorted_raw` | 按时间排序的 raw 段落 |
| `dirty` | 是否有未应用修改；控制“应用到谱面”的 rainbow 样式 |
| `active_point` | 当前播放时间所在段落 |
| `active_beat` | 当前播放时间所在拍 |

#### `mark_dirty()`

设置 `dirty = true` 并请求重绘。

#### `update_bpm(id, bpm)`

按 id 修改 raw 段落 BPM。

#### `on_bpm_change(p, e)` / `on_time_change(p, e)`

处理输入框：校验、取整、写回 raw 点、标记 dirty。

#### `add_point()`

在当前播放时间添加一个段落，继承当前段落 BPM 与拍号；50ms 内已有 timing 时拒绝。

#### `remove_point(id)`

至少保留一个段落。

#### `load_from_chart()`

从 `chart.diff.timing` 重新读取并覆盖编辑状态。

#### `apply_to_chart()`

1. `points_to_chart(raw_points)` 写回 `chart.diff.timing`；
2. `update_timing_list()` / `update()`；
3. `RefreshAll.refresh('timing')` 通知 chart-timing 刷新；
4. 清除 dirty。

### 5.3 Tap Tempo

| 函数 | 作用 |
| --- | --- |
| `do_tap()` | 记录最近 9 次点击，超过 2.5s 自动重置，计算平均 BPM |
| `reset_tap()` | 清空点击 |
| `apply_tap()` | 把当前 BPM 写到播放位置所属段落 |

### 5.4 频谱

| 函数 | 作用 |
| --- | --- |
| `start_spectrogram()` | 复制 PCM，优先创建 Worker；失败回退主线程 |
| `apply_spec_message()` | 处理 progress/done/error，并校验任务 id |
| `run_spec_on_main()` | 主线程分块执行 `run_spectrogram_job` |
| `on_log_input()` | 限制频谱对数比例在 1~200 |

### 5.5 Canvas 绘制

| 函数 | 作用 |
| --- | --- |
| `request_paint()` | 合并到下一次 `requestAnimationFrame` |
| `paint()` | 依次绘制波形、频谱、overlay |
| `draw_waveform()` | 调用 `WaveformRenderer.render` |
| `draw_spectrogram()` | 管理 `ImageData` 镜像、增量平移、调用位图渲染 |
| `draw_overlay()` | 画 beat 线、段落线、拍号、播放头 |
| `sync_canvas()` | 按 DPR 同步 canvas 尺寸 |
| `snap_scroll()` | 把 scrollLeft 对齐到设备像素 |
| `time_to_x()` / `x_to_time()` | 时间与画布 x 互转 |
| `sync_snap_view()` | 固定播放头模式下让当前时间停在左侧 15% |
| `toggle_snap_to_time()` | 切换固定播放头 |
| `max_scroll()` | 最大可滚动像素 |

### 5.6 鼠标/滚轮

| 函数 | 作用 |
| --- | --- |
| `on_mouse_down()` | 命中段落线或 beat 线时开始拖拽，否则 seek |
| `on_drag_move()` | 拖段落线改绝对时间（限制在相邻段落之间）；拖 beat 线改 BPM |
| `on_drag_up()` | 结束拖拽 |
| `on_wheel()` | Shift 缩放；固定播放头时调时间；否则平移；方向受 `Storage.settings.waveform.reverse` 控制 |
| `zoom_to()` / `zoom_by()` / `set_zoom()` | 缩放并尽量保持锚点时间不变 |

### 5.7 播放与节拍器

| 函数 | 作用 |
| --- | --- |
| `seek(sec)` | 限制到 `0 ~ duration` 后设置音频时间 |
| `toggle_play()` | 播放/暂停；播放到结尾时从头开始 |
| `rewind()` | 暂停并回到 0 |
| `format_time()` | 格式化 `mm:ss.mmm` |
| `play_click()` | 使用 `chart.hit_sounder.play_sample()` 播放 hit 音频 |
| `tick_metronome()` | 提前 120ms 调度最多 32 拍 |
| `toggle_metronome()` | 开关节拍器；开启时启用 `sectionTap` 并设置 `hit_sounder.disable = true` |
| `is_beat_lit()` | 计算 4 拍指示灯 |

节拍器音频直接复用 hit 音效；开启期间原谱面 note 打击音通过 `HitSoundSystem.disable` 禁用，关闭/卸载时恢复。

### 5.8 生命周期

`onUnmounted`：

- 移除事件监听、断开 ResizeObserver；
- 取消绘制帧、清理 tap 定时器；
- 终止频谱 Worker、使任务 id 失效；
- 销毁 `WaveformRenderer`；
- 如果节拍器还开着，恢复 `sectionTap` 和 `hit_sounder.disable`；
- 恢复播放速率并恢复全局快捷键。

---

## 6. 与 Pixi 编辑器的集成

`DiffDrawer` 中：

```ts
drawers: {
  waveform: WaveformDrawer
  notes: DrawerExtension<Sprite, ChartTypeV2.note>
  ln: DrawerExtension<Sprite, ChartTypeV2.note>
  ...
}
```

- `waveform` 容器在 stage 中位于 note 之前，作为背景层；
- `update()` 每帧调用 `waveform.update(current_time)`；
- `resize()` 重新计算轨道板宽度并触发重建；
- `scale-changed` 会通过 `update()` 自动重建几何。

波形 drawer 的设置来自：

```ts
Storage.settings.waveform.enabled
Storage.settings.waveform.alpha
Storage.settings.waveform.width
```

其中 `width` 是轨道板宽度的百分比，波形始终以轨道板中心对称。

---

## 7. 数据流总结

```text
Chart_audio 构造
  └─ get_waveform_data(buffer)
       └─ chart.audio.waveform

打开 BpmMeasureModal
  ├─ points_from_chart(chart.diff.timing)
  │    └─ raw_points / derive_timing → 编辑 UI / overlay / 节拍器
  ├─ WaveformRenderer(chart.audio.waveform) → Canvas2D 波形
  └─ start_spectrogram()
       ├─ Worker: run_spectrogram_job
       └─ done: SpectrogramData → draw_spectrogram()

点击“应用到谱面”
  ├─ points_to_chart(raw_points) → chart.diff.timing
  ├─ chart.diff.update_timing_list() / update()
  └─ RefreshAll.refresh('timing') → chart-timing.vue 刷新列表
```

Pixi 编辑器侧：

```text
chart.audio.waveform
  └─ WaveformDrawer.rebuild()
       └─ Graphics 竖向波形
```

---

## 8. 调试提示

- 频谱只在打开 modal 后异步计算；状态通过 `spec_status` 查看。
- worker 成功时只保留一条 `console.info`；worker 失败会回退主线程并输出 `console.error`。
- 如果波形不显示，先确认谱面是否重新打开过：`chart.audio.waveform` 和 `DiffDrawer.drawers.waveform` 都是打开谱面时创建的，HMR 不会给旧实例补属性。
- 如果 timing 列表没有刷新，确认 `RefreshAll.refresh('timing')` 已执行，并且 `chart-timing.vue` 已挂载（`generate_key('timing')` 的 watch 在那里）。
