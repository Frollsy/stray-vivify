// 频谱图 Web Worker。移植自 bm 库的 utils/spectrogramWorker.ts。

import { run_spectrogram_job } from './spectrogram'
import type { SpectrogramEmit, SpectrogramRequest } from './spectrogram'

const post: SpectrogramEmit = (message, transfer) => {
  ;(self as unknown as Worker).postMessage(message, transfer ?? [])
}

self.onmessage = (event: MessageEvent<SpectrogramRequest>) => {
  void run_spectrogram_job(event.data, post)
}
