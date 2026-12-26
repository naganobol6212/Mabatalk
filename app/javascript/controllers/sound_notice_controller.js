import { Controller } from "@hotwired/stimulus"
import { restoreSound, watchSound } from "../blink/sound.js"

// 合図の音が鳴らせない時の、介助者への知らせ（まばたきスキャン画面）。
// 音は本人にとって「届いた」の唯一の合図なので、鳴らせない間は黙って進めず、この知らせを出す。
// iPad の Safari は、ホームに出て戻ると音が止まり、タップの外では戻せないことがある。
// 「音を戻す」のタップの中で音を作り直す（ボタンなので、押してもスキャンの選択にはならない）。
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
