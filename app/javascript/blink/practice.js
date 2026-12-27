// 練習。「選ぶ練習」と「『いいえ』で取り消す練習」を、本物と同じまばたき判定（blink_source）と
// スキャンの順番（scan_sequencer）で行う。記録は送らない。DOM もタイマーも時計もカメラも持たない。
//
// step（view().step で読める）:
//   select … 練習の項目が 1 つだけ光っている。長いまばたきで選ぶと確認に進む
//   cancel … 「いいえ／はい」が交互に光る（本物の確認と同じく、安定待ちが明けて開眼を見てから「いいえ」から）
//   done   … 「いいえ」を選べた。これ以降に届いた結果は使わない
// note: 直前に select へ戻った理由。yes（「はい」を選んだ）/ timeout（確認の時間切れ）/ null
// 1 回できたことを、使えることの保証とはしない（設計書）。やめる・飛ばすのは画面の側で選べる。
//
// 入力（camera_switch_controller が呼ぶ。スキャン中は呼ばない＝時計を進める入力源は同時に 1 つだけ）:
//   tag()            … 撮る時にフレームへ付ける札
//   frame(now, frame) … 推論の結果が届いた。now は受け取った時の performance.now()
//   tick(now)        … 50ms ごと。結果が届かない時の見張りにもなる
// frame・tick は { holdReached }（保持時間に届いた＝合図の音を鳴らす所）を返す。
// 休止にはしない（練習の項目は 1 つだけなので、ふつうの決まりだとすぐ休止になる）。
//
// 声（settings.voice の時。scan_sequencer の「声で読むあいだの待ち」と同じ）:
//   hold()            … 今の待ち { id, reason, key } か null。reason: intro（選ぶ練習の説明）/ confirm（取り消す練習の説明）/
//                       item（光った項目の名前。key は練習の項目・「いいえ」・「はい」）。おしまい（done）のあとは null
//   voiceStarted(id, maxMs) / voiceEnded(id) … その待ちの声を読み始めた・読み終わった（読めない時はすぐ voiceEnded）
//   選ぶ練習（最初・「はい」を選んでやり直す時）は、説明を読み終わってから練習の項目を光らせる

import { createBlinkSource } from "./blink_source.js"
import { highlightedKey, startScan, stepScan } from "./scan_sequencer.js"

export const PRACTICE_KEY = "practice:item"
const ITEMS = Object.freeze([Object.freeze({ key: PRACTICE_KEY })])

export function createPractice(settings) {
  const scanSettings = { ...settings, autoPauseRounds: Infinity }
  const source = createBlinkSource(settings)
  const begin = () => startScan(ITEMS, scanSettings, { intro: true }).state
  let scan = begin()
  let step = "select"
  let note = null
  let eyePhase = "noface"

  const apply = (result) => {
    eyePhase = result.phase
    const outputs = []
    const run = (input) => {
      const stepped = stepScan(scan, input, scanSettings)
      scan = stepped.state
      outputs.push(...stepped.events)
    }
    // 順番は scan_sequencer.js の先頭の決まりどおり: 決定を渡してから、最後に時計
    for (const event of result.events) if (event.type === "select") run({ type: "select", now: result.now, key: event.key })
    run({ type: "tick", now: result.now, eyePhase: result.phase })

    for (const output of outputs) {
      if (output.type === "confirmStarted") {
        step = "cancel"
        note = null
      } else if (output.type === "confirmCancelled") {
        step = output.reason === "no" ? "done" : "select"
        note = output.reason === "no" ? null : "timeout"
      } else if (output.type === "confirmed") {
        // 「はい」を選んだ。選ぶ練習からやり直す（前の閉眼を持ち越さない）
        scan = begin()
        source.reset()
        eyePhase = "noface"
        step = "select"
        note = "yes"
      }
    }
    return { holdReached: result.events.some((event) => event.type === "holdReached") }
  }

  const idle = { holdReached: false }
  return {
    tag: () => source.tag(scan.generation, highlightedKey(scan)),
    frame: (now, frame) => (step === "done" ? idle : apply(source.frame(now, frame, scan.generation))),
    tick: (now) => (step === "done" ? idle : apply(source.tick(now, scan.generation))),
    view: () => ({ step, note, highlightedKey: step === "done" ? null : highlightedKey(scan), eyePhase }),
    hold: () => {
      if (step === "done" || !scan.hold) return null
      const key = scan.hold.reason === "item" ? highlightedKey(scan) : scan.hold.reason === "confirm" ? scan.pendingKey : null
      return { id: scan.hold.id, reason: scan.hold.reason, key }
    },
    voiceStarted: (id, maxMs) => {
      scan = stepScan(scan, { type: "voiceStarted", id, maxMs }, scanSettings).state
    },
    voiceEnded: (id) => {
      scan = stepScan(scan, { type: "voiceEnded", id }, scanSettings).state
    }
  }
}
