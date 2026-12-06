import { Chart } from '@renderer/core/chart/chart'
import { watch } from 'vue'
import { Storage } from '@renderer/core/storage'
import { utils } from '@renderer/core/utils'
import { notify } from '@renderer/core/misc/notify'
import { GlobalStat } from '@renderer/core/globalStat'
import { sectionTap } from '@renderer/core/misc/section-tap'
import { asset } from '@renderer/core/platform'

const audioContext = GlobalStat.audioContext
export class HitSoundSystem {
  hit_error = false
  /** 为 true 时禁用谱面原有的 note 打击音，但不影响 play_sample() */
  disable = false
  private audioBuffer: AudioBuffer | null = null
  private gainNode: GainNode | null = null
  private maxVoices = 64
  private activeVoices: Array<{ source: AudioBufferSourceNode; endTime: number }> = []
  private chart: Chart
  private last_trigger: number

  constructor(chart: Chart) {
    this.chart = chart
    this.initWebAudio()
    this.last_trigger = -Infinity
  }
  get enabled() {
    return Storage.settings.hit_sound
  }

  on_unpause() {
    this.last_trigger = this.chart.audio.current_time
  }

  public async play_hit() {
    if (
      this.hit_error ||
      !this.audioBuffer ||
      !this.gainNode ||
      !this.enabled ||
      this.disable
    ) {
      return
    }

    const last = this.last_trigger
    const current = this.chart.audio.current_time - Storage.settings.offset3
    if (last == current) return

    // Find note in current time window
    // or if sectionTap is enabled, find section in current time window
    // 区间查询代替「遍历可见集」：可见集不再每帧重建，而且这里只需要判断「有没有」
    const hitNote = sectionTap.enabled
      ? this.chart.diff.section_list.some((x) => {
          return utils.between(x, [last, current])
        })
      : this.chart.diff.has_in_range(last, current, (x) => {
          if ('snm' in x) return x.snm != 1
          return true
        })
    this.last_trigger = this.chart.audio.current_time - Storage.settings.offset3

    if (hitNote) this.play_sample()
  }

  /**
   * 直接播放一次 hit 音效。
   * 不受 hit_sound / disable 开关影响，供 bm 节拍器复用同一份 hit 音频。
   */
  public play_sample(when = audioContext.currentTime, volume = 1) {
    if (this.hit_error || !this.audioBuffer || !this.gainNode) return

    const now = audioContext.currentTime
    const at = Math.max(now, when)
    const scale = Math.max(0, Math.min(1, volume))
    this.activeVoices = this.activeVoices.filter((v) => v.endTime > now)
    if (this.activeVoices.length >= this.maxVoices) {
      const oldest = this.activeVoices.shift()
      try {
        oldest?.source.stop()
      } catch {
        // already stopped
      }
    }

    try {
      const source = audioContext.createBufferSource()
      source.buffer = this.audioBuffer
      let output: AudioNode = this.gainNode
      if (scale !== 1) {
        const gain = audioContext.createGain()
        gain.gain.value = scale
        gain.connect(this.gainNode)
        output = gain
      }
      source.connect(output)
      source.start(at)
      this.activeVoices.push({
        source,
        endTime: at + (this.audioBuffer.duration || 0.5)
      })
      source.onended = () => {
        source.disconnect()
        if (output !== this.gainNode) output.disconnect()
      }
    } catch (e) {
      console.error('Failed to play sound:', e)
    }
  }

  private async initWebAudio() {
    try {
      this.gainNode = audioContext.createGain()
      watch(
        () => Storage.settings.hit_volume,
        (v) => {
          if (this.gainNode) this.gainNode.gain.value = v / 100
          else notify.error('打击音炸了！')
        },
        {
          immediate: true
        }
      )
      this.gainNode.connect(audioContext.destination)

      const response = await fetch(asset('stray:/__hit__/'))
      if (!response.ok) {
        this.hit_error = true
        return console.error('Hitsound unfound')
      }

      const arrayBuffer = await response.arrayBuffer()
      this.audioBuffer = await audioContext.decodeAudioData(arrayBuffer)
    } catch (error) {
      this.hit_error = true
      notify.error('打击音无法加载。请检查打击音文件是否有效。')
    }
  }
}
