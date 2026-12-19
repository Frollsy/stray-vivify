<script lang="ts" setup>
import { computed, ref, watch } from 'vue'
import { GlobalStat } from '@renderer/core/globalStat'
import { Chart } from '@renderer/core/chart/chart'
import { utils } from '@renderer/core/utils'
import WordHelper from '@renderer/components/miscellaneous/word-helper.vue'
import { Storage } from '@renderer/core/storage'
import AButton2 from '@renderer/components/a-elements/a-button2.vue'

const chart = Chart.$current
const aimod = chart.diff.ai_mod
// 只挂载可见行和少量缓冲，保留完整列表的滚动距离。
const rowHeight = Math.ceil(GlobalStat.rem * 1.5)
const scrollTop = ref(0)
watch(aimod, (issues) => {
  // 空列表会卸载滚动容器，下一次挂载从首行开始。
  if (!issues.length) scrollTop.value = 0
})
const rowCount = computed(() => Math.ceil((GlobalStat.refs.window.height.value * 0.35) / rowHeight))
const start = computed(() =>
  Math.max(
    0,
    Math.min(Math.floor(scrollTop.value / rowHeight) - 4, aimod.value.length - rowCount.value - 4)
  )
)
const rows = computed(() => aimod.value.slice(start.value, start.value + rowCount.value + 8))
function onScroll(event: Event) {
  scrollTop.value = (event.currentTarget as HTMLElement).scrollTop
}
function update() {
  chart.diff.check_aimod(true)
}
function seek(t: number) {
  chart.audio.set_current_time(t - Storage.computes.visible.value / 3)
}
</script>

<template>
  <div class="ai-mod-wrapper">
    <div @click="update()"><word-helper dec="点击以刷新" msg="aiMod" /></div>
    <div v-if="aimod.length" class="ai-mod" @scroll.passive="onScroll">
      <div class="ai-mod-row ai-mod-header">
        <div>时间</div>
        <div>内容（{{ aimod.length }}）</div>
      </div>
      <div :style="{ height: aimod.length * rowHeight + 'px' }">
        <div :style="{ transform: 'translateY(' + start * rowHeight + 'px)' }">
          <div
            v-for="(s, i) in rows"
            :key="start + i"
            class="ai-mod-row"
            :style="{ height: rowHeight + 'px' }"
          >
            <div class="ai-mod-time" @click="seek(s[0])">{{ utils.toTimeStr(s[0] / 1000) }}</div>
            <div>{{ s[1] }}</div>
          </div>
        </div>
      </div>
    </div>
    <div v-else class="ai-mod-ok">No problem</div>
    <div v-if="!Storage.settings.auto_save" class="ai-mod-save">
      自动保存已关闭。
      <a-button2 msg="保存" @click="chart.save(true)" />
    </div>
  </div>
</template>

<style>
.ai-mod-wrapper {
  display: flex;
  flex-direction: column;
  align-items: center;
}
.ai-mod {
  width: 90%;
  max-height: 35vh;
  overflow-y: auto;
  overflow-anchor: none;
}
.ai-mod-row {
  display: grid;
  grid-template-columns: 12ch 1fr;
  align-items: center;
  gap: 0 10px;
  white-space: nowrap;
}
.ai-mod-header {
  border-bottom: 1px solid #b8dcee;
}
.ai-mod-ok {
  color: gray;
  padding: 15px;
}
.ai-mod-time {
  cursor: pointer;
}
.ai-mod-save {
  display: flex;
  flex-direction: row;
}
</style>
