<script lang="ts" setup>
import { Chart } from '@renderer/core/chart/chart'
import { onMounted, onUnmounted, useTemplateRef } from 'vue'
import { DiffDrawer } from '@renderer/core/chart/drawer'
import { Storage } from '@renderer/core/storage'
import { EventHub } from '@renderer/core/misc/eventhub'
import { editable_note_drawer } from '@renderer/core/chart/edit-drawer'
import { route } from '@renderer/core/misc/route'

const { lane_width = Storage.settings.lane_width, x_expand = 0 } = defineProps<{
  lane_width?: number
  x_expand?: number
  diff_index?: number
}>()

const chart = Chart.$current
const diff = chart.diff

const container = useTemplateRef<HTMLDivElement>('pixi-container')
const width = diff.max_lane.value * lane_width + x_expand + 2 * 50
const drawer = new DiffDrawer(diff, { lane_width, total_width: width, x_expand })
let stop_observe: (() => void) | null = null
onMounted(() => {
  const editor = editable_note_drawer.call(drawer, chart)
  // 音符/长条现在由 DiffDrawer 内部的引擎 Scene 负责，交互通过 set_note_hook 挂在池化精灵上，
  // 这里只需要把编辑态专用的叠加层（选择框阴影、待放置音符、橡皮筋）加进来。
  drawer.app.stage.addChild(
    editor.shadow.drawer.container,
    editor.pending.drawer.note.container,
    editor.pending.drawer.ln.container
  )
  editor.listen_handle()

  drawer
    .init({ width: width })
    .then(() => {
      container.value?.appendChild(drawer.app.canvas)
      // 画布高度跟随容器（旧实现用 window.innerHeight，画布顶部会被裁）
      if (container.value) stop_observe = drawer.observe(container.value)
      editor.event_handle()
      diff.force_fuck()
      EventHub.dispatch('audio-time-update')
      container.value?.focus()
    })
    .catch(() => {})
})
onUnmounted(() => {
  stop_observe?.()
  stop_observe = null
})
function fuck_wheel(e: WheelEvent) {
  if (route.tab.value != 1) return
  if (e.ctrlKey || e.altKey) return
  chart.audio.pause()
  if (!e.target) return

  chart.scr_time(e.deltaY)
}
defineExpose({ drawer: drawer })
</script>

<template>
  <div
    ref="pixi-container"
    :style="{ width: width + 'px' }"
    class="pixi-container"
    @wheel.capture="fuck_wheel"
  />
</template>
