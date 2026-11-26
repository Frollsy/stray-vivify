<script setup lang="ts">
import { Chart } from '@renderer/core/chart/chart'
import ASelect from '@renderer/components/a-elements/a-select.vue'
import { ref } from 'vue'
import { NoteClipboard } from '@renderer/core/misc/note-clipboard'
import { PatternData, PatternGenerator } from '@renderer/core/misc/pattern-generator'
import { notify } from '@renderer/core/misc/notify'

const chart = Chart.$current
const current = chart.current_bpm

const aOptions = [
  { val: 0.25, display: '0.25x' },
  { val: 1 / 3, display: '0.33x' },
  { val: 0.5, display: '0.5x' },
  { val: 0.75, display: '0.75x' },
  { val: 1, display: '1x' },
  { val: 4 / 3, display: '1.3x' },
  { val: 1.5, display: '1.5x' },
  { val: 2, display: '2x' }
]
const scale = ref(1)
const patterns = PatternGenerator.patterns

function generate(p: PatternData) {
  if (NoteClipboard.clipboard.value) return notify.error('请先清空粘贴板！')
  const base4 = (60000 / current.value) * scale.value
  const notes = PatternGenerator.generate(p.name, base4)
  const max = Math.max(...notes.map((x) => [x.width + x.lane, x.lane]).flat())
  NoteClipboard.clipboard.value = notes
  NoteClipboard.clipboard_width = max
}
</script>

<template>
  <div class="fn-generator">
    <div>印刷厂</div>
    <div class="gnrt-func">
      <div>当前BPM {{ current.toPrecision(5) }}</div>
      <div>
        缩放：
        <a-select :options="aOptions" v-model="scale" />
      </div>
    </div>
    <div class="gnrt-list">
      <div v-for="p in patterns" @click="generate(p)">
        {{ p.name }}
      </div>
    </div>
  </div>
</template>

<style>
.fn-generator {
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
}
.gnrt-func {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 5px;
  justify-items: center;
}
.gnrt-list {
  display: flex;
  flex-direction: row;
  flex-wrap: wrap;
  gap: 5px;
}
.gnrt-list > div {
  background: var(--button-base);
  width: 5rem;
  height: 5rem;
  text-align: center;
  display: flex;
  justify-content: center;
  align-items: center;
  font-size: 3rem;
  font-weight: bold;
  transition: 0.2s linear background-color;
}
.gnrt-list > div:hover {
  background: var(--button-hover);
}
.fn-generator .a-select {
  min-width: min-content;
}
</style>
