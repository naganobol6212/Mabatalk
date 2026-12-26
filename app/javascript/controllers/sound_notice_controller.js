import { Controller } from "@hotwired/stimulus"
import { restoreSound, watchSound } from "../blink/sound.js"

// 合図の音が鳴らせない時の、介助者への知らせ（まばたきスキャン画面）。
// 音は本人にとって「届いた」の唯一の合図なので、鳴らせない間は黙って進めず、この知らせを出す。
// 出すのは、ブラウザが合図の音の play() を拒んだ時だけ（本当に鳴らせない時の最後の手段）。
// 「音を戻す」のタップの中で、音を使えるようにし直す（ボタンなので、押してもスキャンの選択にはならない）。
export default class extends Controller {
  connect() {
    this.unwatch = watchSound((blocked) => {
      this.element.hidden = !blocked
    })
  }

  disconnect() {
    this.unwatch?.()
  }

  restore() {
    restoreSound()
  }
}
