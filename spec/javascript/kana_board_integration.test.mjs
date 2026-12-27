// blink_switch（まばたき判定）と kana_sequencer（あいうえお表の 2 段の順送り）を、公開されている入口だけでつないだテスト。
// 画面側がつなぐ時と同じ順番で呼ぶ（scan_sequencer.js の先頭に書いた決まり。blink_scan_integration.test.mjs と同じ形）:
//   結果が届いた時: stepBlinkSwitch（frame）→ 出てきた select を stepKanaScan へ → stepKanaScan の tick
//   届かない時:     stepBlinkSwitch（tick）→ その戻りの phase で stepKanaScan の tick
import { test } from "node:test"
import assert from "node:assert/strict"
import { DEFAULTS } from "../../app/javascript/blink/config.js"
import { createBlinkSwitch, stepBlinkSwitch } from "../../app/javascript/blink/blink_switch.js"
import { highlightedKey, startKanaScan, stepKanaScan } from "../../app/javascript/blink/kana_sequencer.js"

const SETTINGS = { ...DEFAULTS, closeThreshold: 0.6, openThreshold: 0.25 }
const OPEN = 0.05
const CLOSED = 0.9
const FACE = { x: 0.5, y: 0.5, size: 0.3 }
const FRAME_MS = 50

function driver() {
  let blink = createBlinkSwitch()
  let scan = startKanaScan(SETTINGS).state
  let seq = 0
  const events = []
  const d = {
    events,
    get phase() { return blink.phase },
    get stage() { return scan.stage },
    get text() { return scan.text },
    get highlighted() { return highlightedKey(scan) },
    capture(capturedAt, score) {
      return {
        capturedAt,
        seq: seq++,
        generation: scan.generation,
        highlightedKey: highlightedKey(scan),
        faceDetected: true,
        leftScore: score,
        rightScore: score,
        face: FACE
      }
    },
    deliver(frame, now) {
      const judged = stepBlinkSwitch(blink, { type: "frame", now, currentGeneration: scan.generation, frame }, SETTINGS)
      blink = judged.state
      events.push(...judged.events)
      for (const event of judged.events) {
        if (event.type !== "select") continue
        const selected = stepKanaScan(scan, { type: "select", now, key: event.key }, SETTINGS)
        scan = selected.state
        events.push(...selected.events)
      }
      const ticked = stepKanaScan(scan, { type: "tick", now, eyePhase: blink.phase }, SETTINGS)
      scan = ticked.state
      events.push(...ticked.events)
    },
    frame(capturedAt, score, latency = 0) {
      d.deliver(d.capture(capturedAt, score), capturedAt + latency)
    },
    run(from, to, score) {
      for (let t = from; t <= to; t += FRAME_MS) d.frame(t, score)
      return to
    },
    openUntil(from, condition) {
      for (let t = from; t <= from + 120000; t += FRAME_MS) {
        d.frame(t, OPEN)
        if (condition()) return t
      }
      throw new Error("条件が成り立たないまま 120 秒たった")
    },
    // key が光り、開眼と確かめられる（安定待ちが明ける）まで目を開けて待ち、850ms 閉じてから開ける（長いまばたき 1 回）。
    // 開けた時刻を返す
    blinkOn(from, key) {
      const t = d.openUntil(from, () => d.highlighted === key && d.phase === "open")
      d.run(t + FRAME_MS, t + 900, CLOSED)
      d.frame(t + 950, OPEN)
      return t + 950
    },
    count(type) { return events.filter((e) => e.type === type).length },
    selects() { return events.filter((e) => e.type === "select").map((e) => e.key) }
  }
  return d
}

test("つないだ時: 長いまばたきで行（あ）→ 文字（い）を選ぶと、1 文字入って 1 段目へ戻る", () => {
  const d = driver()
  let t = d.blinkOn(0, "kana:group:a")
  assert.equal(d.stage, "cells")
  t = d.blinkOn(t + FRAME_MS, "kana:char:い")
  assert.equal(d.text, "い")
  assert.equal(d.stage, "rows")
  assert.deepEqual(d.selects(), ["kana:group:a", "kana:char:い"])
})

test("つないだ時: 行を選んですぐ目を閉じ直しても、閉じている間は進まず、その閉じた目で文字は決まらない", () => {
  const d = driver()
  const t = d.blinkOn(0, "kana:group:a")
  assert.equal(d.highlighted, "kana:char:あ")
  // 開けた直後から 3 秒閉じたまま（安定待ちのあいだに閉じ直した）
  const closedUntil = d.run(t + FRAME_MS, t + 3000, CLOSED)
  assert.equal(d.highlighted, "kana:char:あ", "閉じている間は、光る文字が進まない")
  d.frame(closedUntil + FRAME_MS, OPEN)
  d.run(closedUntil + 2 * FRAME_MS, closedUntil + 500, OPEN)
  assert.equal(d.text, "", "行に向けた閉眼・閉じ直した目では、文字は決まらない")
  assert.deepEqual(d.selects(), ["kana:group:a"])
  assert.equal(d.stage, "cells")
})

test("つないだ時: 行の段で撮った閉じた目の結果が、文字の段に変わってから届いても捨てる（世代がちがう）", () => {
  const d = driver()
  const t = d.openUntil(0, () => d.highlighted === "kana:group:a")
  d.run(t + FRAME_MS, t + 900, CLOSED)
  // 開けたフレーム（これで行が決まる）と、そのすぐあとに撮った閉じたフレームを、撮った順に遅れて届ける
  const reopen = d.capture(t + 950, OPEN)
  const closedAgain = d.capture(t + 1000, CLOSED)
  d.deliver(reopen, t + 1010)
  assert.equal(d.stage, "cells")
  d.deliver(closedAgain, t + 1020)
  assert.ok(d.events.some((e) => e.type === "discard" && e.reason === "generation"))
  assert.equal(d.phase, "refractory")
  // 開けたまま待っても、文字は勝手に決まらない
  d.run(t + 1050, t + 4000, OPEN)
  assert.equal(d.text, "")
  assert.deepEqual(d.selects(), ["kana:group:a"])
})

test("つないだ時: 「みず」を入れて「伝える」→「はい」で、文ごと確定する（長いまばたき 9 回）", () => {
  const d = driver()
  let t = 0
  for (const key of ["kana:group:ma", "kana:char:み", "kana:group:sa", "kana:char:す", "kana:group:symbols", "kana:mark:dakuten",
    "kana:group:ops", "kana:op:send"]) {
    t = d.blinkOn(t + FRAME_MS, key)
  }
  assert.equal(d.text, "みず")
  t = d.blinkOn(t + FRAME_MS, "confirm:yes")
  const confirmed = d.events.filter((e) => e.type === "confirmed")
  assert.deepEqual(confirmed, [{ type: "confirmed", key: "kana:op:send", text: "みず" }])
})
