// カメラ中の入力源。まばたき判定（blink_switch）と予備のキー・タップ（key_switch）を 1 つにまとめる。
// DOM もタイマーも時計もカメラも持たない。key_switch の createKeySource と同じ形で結果を返すので、
// 画面側（scan_controller）は入力源を入れ替えるだけで、同じ deliver() の口に流せる:
//   { now, phase, events, stalled }
//   phase   … scan_sequencer の eyePhase に渡す。まばたき判定の phase が open でなければそれを、
//             open の時だけキーの phase（open / refractory）を渡す。キーは時計を止める方向にしか効かず、
//             キーの open がカメラの closing などを上書きすることはない
//   events  … まばたき判定のイベント（holdReached / select / rest / cancel / discard）のあとに、キーの select
//   stalled … 使える結果（顔なしの結果も含む）が FIXED.watchdogMs 届いていない。表示のためだけで、時計には使わない。
//             最初の結果が届く前と reset の直後は false（カメラの準備中は、カメラの状態のほうで知らせる）
//
// 時計を進める入力源は、同時に 1 つだけにする（カメラ中はこれ、タップ操作だけの時は createKeySource）。
// 両方を同じ口に流すと、キーの open が続いた区間だけ時計が進み、閉じたままの目でスキャンが進んでしまう。
//
// 呼ぶ順番（どれも、まばたき判定を先に呼ぶ。scan_sequencer.js の先頭の決まり）:
//   frame（カメラの結果が届いた）… まばたき判定に frame → キーに tick → 合成
//   tick（50ms ごとの時計）      … まばたき判定に tick（見張り）→ キーに tick → 合成
//   press（予備のキー・タップ）  … まばたき判定に tick（見張り）→ キーに press → 合成
//
// フレームの札と世代: 撮る時に tag(画面の世代, 光っている項目) をフレームに付け、
// 届いた時に frame(now, frame, 画面の世代) を呼ぶ。札の世代は「入力の回:画面の世代」で、入力の回は reset のたびに進む。
// 画面の世代はスキャンをやり直すたびに 0 から始まるので、入力の回を付けないと、やり直す前（停止→開始・画面の復帰）に
// 撮った結果が今の画面の結果として通り、前の回の開眼が開眼の確認の数え始めに入ってしまう。
// スキャン中でない時（送信中・完了表示など）の画面の世代は null を渡す（世代の無い札になる）。
// press・tick の最後の引数（画面の世代）は createKeySource では使わないので、どちらの入力源にも同じ形で渡せる。

import { FIXED } from "./config.js"
import { createBlinkSwitch, stepBlinkSwitch } from "./blink_switch.js"
import { createKeySwitch, stepKeySwitch } from "./key_switch.js"

export function createBlinkSource(settings) {
  let blink = createBlinkSwitch()
  let key = createKeySwitch()
  let round = 0

  const generationOf = (screenGeneration) => `${round}:${screenGeneration ?? "-"}`

  const step = (now, blinkInput, keyInput) => {
    const judged = stepBlinkSwitch(blink, blinkInput, settings)
    blink = judged.state
    const pressed = stepKeySwitch(key, keyInput, settings)
    key = pressed.state
    return {
      now,
      phase: blink.phase === "open" ? key.phase : blink.phase,
      events: [...judged.events, ...pressed.events],
      stalled: blink.lastReceivedAt !== null && now - blink.lastReceivedAt >= FIXED.watchdogMs
    }
  }

  const watch = (now, screenGeneration) => ({ type: "tick", now, currentGeneration: generationOf(screenGeneration) })

  return {
    tag: (screenGeneration, highlightedKey) => ({ generation: generationOf(screenGeneration), highlightedKey }),
    frame: (now, frame, screenGeneration) =>
      step(now, { type: "frame", now, currentGeneration: generationOf(screenGeneration), frame }, { type: "tick", now }),
    tick: (now, screenGeneration) => step(now, watch(now, screenGeneration), { type: "tick", now }),
    press: (now, highlightedKey, screenGeneration) =>
      step(now, watch(now, screenGeneration), { type: "press", now, highlightedKey }),
    reset() {
      blink = createBlinkSwitch()
      key = createKeySwitch()
      round += 1
    }
  }
}
