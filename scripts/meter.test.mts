import assert from 'node:assert/strict'
import test from 'node:test'
import { TimingMap, validMeter, MAX_METER } from '../src/renderer/src/core/engine/timing-map.ts'

const timing = new TimingMap([
  { time: 0, bpm: 120, num: 4, den: 4 },
  { time: 1000, bpm: 240, num: 4, den: 4 }
])

test('旧配置和极端参数不能触发无限分音循环', () => {
  for (const value of [0, -1, 1.5, NaN, Infinity, 9223372036854776000, MAX_METER + 1]) {
    assert.equal(validMeter(value), false)
    assert.deepEqual(timing.beatLinesInRange(0, 4000, value), [])
  }
  assert.deepEqual(timing.beatLinesInRange(0, Infinity, 16), [])
  assert.deepEqual(timing.beatLinesInRange(2000, 1e12, MAX_METER), [])
})

test('变速点不重叠，长曲只计算窗口中的线', () => {
  assert.deepEqual(timing.beatLinesInRange(750, 1250, 8).map(x => x.time), [750, 1000, 1125, 1250])
  for (const meter of [4, 6, 8, 12, 16, 24, 32, 48, 64, MAX_METER]) {
    const lines = timing.beatLinesInRange(3601000, 3602000, meter)
    assert.equal(lines.length, meter + 1)
    assert.equal(lines[0].level, 1)
  }
})
