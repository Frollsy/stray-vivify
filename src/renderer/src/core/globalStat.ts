import { ref } from 'vue'
import { charts_data } from '@preload/types'
import { Invoke } from '@renderer/core/ipc'
import { Chart } from '@renderer/core/chart/chart'
import { get_window_max_state, platform } from '@renderer/core/platform'

export namespace GlobalStat {
  export let all_chart = [] as charts_data
  export const all_chart_ref = ref(all_chart)
  export async function update_all_chart() {
    all_chart = (await Invoke('get-charts-data')).sort((a, b) => b.last_open - a.last_open)
    all_chart_ref.value = all_chart
  }
  export const window_max_state = ref(false)
  export function update_window_max_state() {
    get_window_max_state().then((r) => {
      GlobalStat.window_max_state.value = r
    })
  }
  export const refs = {
    header_display: ref(''),
    window: {
      // 用窗口内容尺寸而不是物理屏幕尺寸：多显示器 / 缩放比下 screen.height 不等于可视高度，
      // 会导致可见时间范围（visible = height / mul）算错，非全屏时尤其明显。
      height: ref(window.innerHeight),
      width: ref(window.innerWidth)
    }
  }

  export async function close_app() {
    const current = Chart.current
    if (current) {
      await current.save()
    }
    platform.send('window-close')
  }

  export const func_keys = ref({ ctrl: false, alt: false })
  document.addEventListener('mousemove', function (e) {
    func_keys.value.ctrl = e.ctrlKey
    func_keys.value.alt = e.altKey
  })

  export const rem = parseFloat(getComputedStyle(document.documentElement).fontSize)

  export const audioContext = new AudioContext()
}
