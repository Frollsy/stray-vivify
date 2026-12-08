<script lang="ts" setup>
import { ref } from 'vue'
import { Chart } from '@renderer/core/chart/chart'

const chart = Chart.$current
// groups 是普通对象数组，勾选后手动 bump 一次让模板重算
const tick = ref(0)

function groups() {
  void tick.value
  return chart.diff.diff?.groups ?? []
}
function toggle(g: { id: number; hidden?: boolean }) {
  g.hidden = !g.hidden
  tick.value++
}
</script>

<template>
  <div v-if="groups().length" class="fn-groups">
    <div class="fn-groups-title">时间组</div>
    <label v-for="g in groups()" :key="g.id" class="group-line">
      <input type="checkbox" :checked="!g.hidden" @change="toggle(g)" />
      <span>组 {{ g.id }}<span v-if="g.noinput"> · noinput</span></span>
    </label>
    <div class="fn-groups-hint">取消勾选 = 该组不渲染</div>
  </div>
</template>

<style>
.fn-groups {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  padding: 0.4rem 0.6rem;
  font-size: 0.8rem;
}
.fn-groups-title {
  font-weight: 600;
  margin-bottom: 0.2rem;
}
.group-line {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  cursor: pointer;
}
.fn-groups-hint {
  opacity: 0.6;
  font-size: 0.7rem;
  margin-top: 0.2rem;
}
</style>
