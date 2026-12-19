import { validMeter } from './engine/timing-map'
import { storages } from '@preload/types'
import { computed, ref, toRaw, watch } from 'vue'
import { utils } from '@renderer/core/utils'
import { Invoke } from '@renderer/core/ipc'
import { GlobalStat } from '@renderer/core/globalStat'

export const Version = {
  val: 15,
  str: '1.3.1'
}
const storage = ref<storages.storage_scheme>({
  settings: {
    scale: 10,
    meter: 4,
    max_scale: 20,
    max_meter: 64,
    reverse_scroll: false,
    drag_add: true,
    allow_note_overlap: false,
    lane_width: 130,
    show_bottom_timing: true,
    show_bpm_bottom: true,
    show_ticks: true,
    offset1: 0,
    offset2: 0,
    offset3: 0,
    record_field: {
      show_bar_text: true,
      show_beat_line: true,
      show_bpm_bottom: true,
      show_bpm_left: true,
      detail: 3,
      sprite: true,
      show_ticks: true,
      show_circles: false,
      circle_speed: 0.65
    },
    sprites: {
      bar_color1: '#ffffff',
      bar_color2: '#7afbff',
      bar_color3: '#8bff66',
      bar_color4: '#4a5dff',
      bar_color5: '#f64eff',
      bar_color6: '#fff04e',
      bar_color7: '#4eeaff',
      bar_length: 6,
      bar_op: 100,
      bar_dy: 0
    },
    time_max_length: 50,
    judgement: {
      p1: 25,
      p2: 60,
      p3: 120,
      p4: 200,
      p5: 60
    },
    density_data_count: 100,
    mouse_tracker: false,
    frame_time: true,
    hit_sound: true,
    svg_shown_parts: {
      sprite: true,
      song: true,
      diff: true,
      sv: true,
      timing: true,
      tick: true,
      bar: true
    },
    song_stats: true,
    color_stats: false,
    min_lane: 4,
    bar_or_section: false,
    beat_fn_time: false,
    bar_from_0: true,
    hit_volume: 100,
    music_volume: 100,
    note_alpha: 100,
    // ahead：可见区之外额外渲染的时间(ms)；interval：时间轴前进多少 ms 才重建可见集。
    // 原来 5000/2000 意味着约 10.5 秒的谱面常驻为精灵对象，每 2 秒一次大批量销毁/新建。
    // 改成 1500/500：常驻量降到约 1/3，且每次滑窗只进出 500ms 的分量（抖动更小更均匀）。
    pooling: {
      ahead: 1500,
      interval: 500
    },
    auto_save: true,
    exporter: {
      sv: false,
      crop: false
    },
    nearest: 2,
    always_version: true,
    stray_logo: true,
    err_notify: true,
    diff_reference: {
      main_lw: 130,
      ref_lw: 80,
      reverse: false
    },
    disable_inspect: false,
    fn_tabs: {
      left: [1, 2, 3],
      right: [4, 5, 6, 7, 8, 9]
    },
    beat_tolerance: 0,
    addict: {
      enabled: true,
      minutes: 30,
      popup: true
    },
    restrict_feature: false,
    tap_delay: 0,
    waveform: {
      enabled: true,
      alpha: 0.4,
      width: 75,
      reverse: false,
    }
  },
  version: Version.val,
  shortcut: '',
  username: 'newcomer',
  statistics: {
    used_time: 0,
    first_open: Date.now(),
    last_seen: Date.now(),
  }
})

watch(storage, () => {}, { deep: true })
const computes = {
  mul: computed(() => (storage.value.settings.scale * 200 + 100) / 1000),
  visible: computed(() => Math.round(GlobalStat.refs.window.height.value / computes.mul.value)),
  mul_sec: computed(() => storage.value.settings.scale * 200 + 100)
}
export const Storage = {
  data: storage,
  _ref: storage,
  get settings(): storages.storage_scheme['settings'] {
    return storage.value.settings
  },
  /**
   * @returns undefined|number positive if switching from future versions,
   *          0 -> no change, neg -> updated!
   */
  async set_from_storage() {
    const data = await Invoke('get-conf')
    if (!data) return
    const parsed = JSON.parse(data) as storages.storage_scheme
    utils.less_assign(this.data.value, parsed)
    this.data.value.version = Version.val
    const settings = this.data.value.settings
    if (!validMeter(settings.max_meter)) settings.max_meter = 64
    if (!validMeter(settings.meter)) settings.meter = Math.min(4, settings.max_meter)
    // pooling 的上界会被持久化，改默认值对存量安装无效，所以在加载时收敛一次。
    // 超过这两个量级意味着「约 10 秒谱面常驻为精灵」，不可能是手动调出来的意图；
    // 判定条件单调、幂等，每次加载都安全。
    const pooling = this.data.value.settings.pooling
    if (pooling) {
      if (!(pooling.ahead > 0) || pooling.ahead > 2500) pooling.ahead = 1500
      if (!(pooling.interval > 0) || pooling.interval > 1000) pooling.interval = 500
    }
    this.update_join_time()
    return parsed.version
  },
  async update_join_time() {
    const time = await Invoke('joined-time')
    this.data.value.statistics.first_open = Math.min(time, this.data.value.statistics.first_open)
  },
  save() {
    this.data.value.statistics.last_seen = Date.now()
    Invoke('save-conf', { data: JSON.stringify(toRaw(this.data.value)) })
  },
  get version() {
    return storage.value.version
  },
  init_interval() {
    setInterval(() => {
      Storage.save()
    }, 10000)
  },
  computes: computes,

  __start_time: Date.now(),
  __update_last: Date.now(),
  running_time: ref(0),
  update_used_time() {
    storage.value.statistics.used_time += Date.now() - this.__update_last
    this.__update_last = Date.now()
    this.running_time.value = Date.now() - this.__start_time
  },
  statistics: {
    get last_seen() {
      return storage.value.statistics.last_seen
    },
    get last_seen_date() {
      return new Date(storage.value.statistics.last_seen)
    }
  },
  get username() {
    return storage.value.username
  }
}
