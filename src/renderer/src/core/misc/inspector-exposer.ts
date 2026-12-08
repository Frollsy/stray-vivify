import { Chart } from '@renderer/core/chart/chart'
import { modal } from '@renderer/core/misc/modal'
import { Intervals } from '@renderer/core/misc/intervals'
import { notify } from '@renderer/core/misc/notify'
import { RefreshAll } from '@renderer/core/misc/refresh-all'
import { ShortCuts } from '@renderer/core/misc/shortcut'
import { Invoke } from '@renderer/core/ipc'
import { Storage } from '@renderer/core/storage'
import { FrameRate } from '@renderer/core/misc/frame-rates'
import { Skin } from '@renderer/core/misc/skin'
import { utils } from '@renderer/core/utils'
import { WordHelper } from '@renderer/core/word-helper'
import { toRaw, toValue, unref } from 'vue'
import { EventHub, StopClass } from '@renderer/core/misc/eventhub'
import { GlobalStat } from '@renderer/core/globalStat'
import { AntiAddiction } from '@renderer/core/misc/anti-addiction'
import { Chart_diff } from '@renderer/core/chart/diff'

// @ts-expect-error
window.sv = {
  get chart() {
    return Chart.current
  },
  modal: modal,
  interval: Intervals,
  notify: notify,
  refresh: RefreshAll,
  shortcuts: ShortCuts,
  invoke: Invoke,
  store: Storage,
  Chart_diff: Chart_diff,
  frame: FrameRate,
  skin: Skin,
  eventhub: EventHub,
  utils: utils,
  wordhelper: WordHelper,
  wh: WordHelper,
  fns: {
    toRaw: toRaw,
    toValue: toValue,
    unref: unref
  },
  gs: GlobalStat,
  stop: StopClass,
  aa: AntiAddiction
}

export function expose_variables() {}
