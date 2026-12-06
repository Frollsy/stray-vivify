/**
 * PixiNoteBackend —— 把引擎的 Scene 接到 Pixi 上
 *
 * Scene 只认三件事：create / reset / layout。这里负责把「音符对象」变成一对精灵：
 *   head：音符本体（普通/长条头/S/mine）
 *   tail：长条身（只有 hold 有）
 *
 * 关键约定（池化带来的）：
 *   精灵会被不同音符复用，所以交互回调**不能**闭包捕获 note，
 *   必须在每次 reset 时把当前 note 写到 sprite 上，回调里现取。
 */

import { Container, Sprite } from 'pixi.js'
import { ChartTypeV2 } from '@preload/chart-types'
import { Skin } from '@renderer/core/misc/skin'
import { NoteProps } from '@renderer/core/misc/note-props'
import type {
  Note,
  NoteDisplay,
  SceneBackend,
  SceneMetrics,
  SceneWorld
} from '@renderer/core/engine'
import type { DiffDrawer } from './drawer'

/** 一个音符对应的显示对象组 */
export interface NotePair extends NoteDisplay {
  head: Sprite
  tail: Sprite | null
  /** 当前绑定的音符；池化复用后由 reset 更新 */
  note: ChartTypeV2.note | null
}

type SpriteWithNote = Sprite & { __sv_note?: ChartTypeV2.note | null }

export class PixiNoteBackend implements SceneBackend<NotePair> {
  /** 长条身层（在音符下层） */
  readonly ln_layer: Container
  /** 音符本体层 */
  readonly note_layer: Container

  #host: DiffDrawer
  #hook: ((pair: NotePair) => void) | null = null

  constructor(host: DiffDrawer) {
    this.#host = host
    this.ln_layer = new Container({ label: 'ln', zIndex: 9, cullable: false })
    this.note_layer = new Container({ label: 'note', zIndex: 10 })
  }

  /** 每次 create/reset 之后回调，供交互层挂事件 / 更新状态 */
  set_hook(fn: ((pair: NotePair) => void) | null): void {
    this.#hook = fn
  }

  metrics(): SceneMetrics {
    return {
      canvasHeight: this.#host.canvas_height,
      viewportHeight: this.#host.canvas_height,
      mul: this.#host.frame.mul,
      offset1: this.#host.frame.offset1,
      baseHeight: Skin.BaseHeight,
      laneWidth: this.#host.sizing.lane_width
    }
  }

  create(): NotePair {
    const head = new Sprite({ label: 'note' }) as SpriteWithNote
    head.eventMode = 'static'
    this.note_layer.addChild(head)
    return { visible: true, head, tail: null, note: null }
  }

  reset(pair: NotePair, note: Note): void {
    const n = note as unknown as ChartTypeV2.note
    pair.note = n
    pair.visible = true

    const lane_width = this.#host.sizing.lane_width
    const head_tex = Skin.getTexture(NoteProps.base_src(n, 4))
    if (head_tex) {
      pair.head.texture = head_tex
      pair.head.visible = true
      // 旧实现只设 width（高度按贴图原比例），这里保持同样行为
      pair.head.scale.set((lane_width * n.width) / head_tex.width, 1)
    } else {
      // 缺贴图时隐藏，而不是不创建 —— 池化后对象依然要占位
      pair.head.visible = false
    }
    pair.head.zIndex = 4 - n.width
    ;(pair.head as SpriteWithNote).__sv_note = n

    const is_hold = !('snm' in n)
    if (is_hold) {
      const tail_tex = Skin.getTexture(NoteProps.base_border_src(n, 4))
      if (tail_tex) {
        if (!pair.tail) {
          const tail = new Sprite({ label: 'ln' }) as SpriteWithNote
          tail.eventMode = 'static'
          this.ln_layer.addChild(tail)
          pair.tail = tail
        }
        pair.tail.texture = tail_tex
        pair.tail.visible = true
        this.#size_tail(pair.tail, n, lane_width, this.#host.frame.mul)
        ;(pair.tail as SpriteWithNote).__sv_note = n
      } else if (pair.tail) {
        pair.tail.visible = false
      }
    } else if (pair.tail) {
      // 上一个音符是 hold，这个不是：回收长条身
      pair.tail.removeFromParent()
      pair.tail.destroy()
      pair.tail = null
    }

    if (this.#hook) this.#hook(pair)
  }

  /**
   * 移出可见集：必须把 head/tail 一起藏起来。
   * 只设 pair.visible = false 是没用的——Pixi 精灵不知道自己属于哪个复合体，
   * 不隐藏就会在跳转/大幅拖动后留在画面上（用户报的"note 残留"就是这个）。
   */
  release(pair: NotePair): void {
    pair.head.visible = false
    if (pair.tail) pair.tail.visible = false
    pair.note = null
  }

  #size_tail(tail: Sprite, note: ChartTypeV2.hold_note, lane_width: number, mul: number): void {
    const tex = tail.texture
    const h = note.len * mul - 0.5 * Skin.BaseHeight
    tail.scale.set((lane_width * note.width) / tex.width, h / tex.height)
  }

  layout(pair: NotePair, note: Note, world: SceneWorld): void {
    const n = pair.note ?? (note as unknown as ChartTypeV2.note)
    const y =
      world.canvasHeight -
      (n.time - world.time - world.offset1) * world.mul -
      world.bottomDecoration -
      world.baseHeight

    pair.head.x = n.lane * world.laneWidth + 50
    pair.head.y = y

    if (pair.tail && pair.tail.visible && 'len' in n) {
      const tail = n as ChartTypeV2.hold_note
      const h = tail.len * world.mul - 0.5 * world.baseHeight
      // 只有缩放/换音符时才改 height（改 height 会触发纹理缩放重算）
      if (Math.abs(pair.tail.scale.y * pair.tail.texture.height - h) > 0.5) {
        this.#size_tail(pair.tail, tail, world.laneWidth, world.mul)
      }
      pair.tail.x = pair.head.x
      pair.tail.y = y - pair.tail.height
    }
  }

  destroy(pair: NotePair): void {
    pair.head.removeFromParent()
    pair.head.destroy()
    if (pair.tail) {
      pair.tail.removeFromParent()
      pair.tail.destroy()
      pair.tail = null
    }
  }
}
