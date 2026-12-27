// あいうえお表（sequencer に kana_sequencer を渡す）の時の scan_session。
// 送信・確認・完了・届いたか分からない時の決まりは今と同じで、作りかけの文（draft）を持ち越すことだけが増える。
import { test } from "node:test"
import assert from "node:assert/strict"
import { createKeySource } from "../../app/javascript/blink/key_switch.js"
import * as kanaSequencer from "../../app/javascript/blink/kana_sequencer.js"
import { CONFIRM_YES } from "../../app/javascript/blink/scan_sequencer.js"
import { createScanSession, scanView, stepScanSession, timingSettings } from "../../app/javascript/blink/scan_session.js"

const TICK_MS = 50
const OPS = "kana:group:ops"
const SEND = "kana:op:send"

function driver({ voice = false } = {}) {
  const settings = { ...timingSettings(), voice }
  let ids = 0
  const created = createScanSession({ items: [], settings, newSubmissionId: () => `id-${++ids}`, sequencer: kanaSequencer })
  assert.equal(created.ok, true)
  let state = created.state
  let now = 0
  const source = createKeySource(settings)
  const effects = []
  const apply = (input) => {
    const result = stepScanSession(state, input)
    state = result.state
    effects.push(...result.effects)
    if (result.effects.some((effect) => effect.type === "resetInput")) source.reset()
    return result.effects
  }
  const d = {
    effects,
    get view() { return scanView(state) },
    get screen() { return d.view.screen },
    get highlighted() { return d.view.highlightedKey },
    get draft() { return d.view.draft },
    get sends() { return effects.filter((effect) => effect.type === "send") },
    get announces() { return effects.filter((effect) => effect.type === "announce") },
    start(options = {}) { return apply({ type: "start", ...options }) },
    stop() { return apply({ type: "stop" }) },
    suspend() { return apply({ type: "suspend" }) },
    resume() { return apply({ type: "resume" }) },
    retry() { return apply({ type: "retry" }) },
    clearDraft() { return apply({ type: "clearDraft" }) },
    camera(status) { return apply({ type: "camera", status }) },
    lost() { return apply({ type: "cameraLost" }) },
    voiceEnded(id) { return apply({ type: "voiceEnded", id }) },
    tick() {
      now += TICK_MS
      return apply({ type: "switch", ...source.tick(now) })
    },
    press() {
      now += TICK_MS
      return apply({ type: "switch", ...source.press(now, d.highlighted) })
    },
    // key が光り、入力源が受付中（安定待ちが明けた）になるまで進めて押す
    pick(key) {
      for (let i = 0; i < 4000; i++) {
        d.tick()
        if (d.highlighted === key && d.view.eyePhase === "open") return d.press()
      }
      throw new Error(`${key} が光らない`)
    },
    type(groupKey, cellKey) {
      d.pick(groupKey)
      d.pick(cellKey)
    },
    // 「伝える」→「はい」まで進める
    send() {
      d.type(OPS, SEND)
      d.pick(CONFIRM_YES)
    },
    result(outcome, attempt = d.sends.at(-1).attempt) {
      return apply({ type: "sendResult", now, attempt, outcome })
    },
    advance(ms) {
      for (let left = ms; left > 0; left -= TICK_MS) d.tick()
    }
  }
  return d
}

// 「みず」を入れる
function typeMizu(d) {
  d.type("kana:group:ma", "kana:char:み")
  d.type("kana:group:sa", "kana:char:す")
  d.type("kana:group:symbols", "kana:mark:dakuten")
  assert.equal(d.draft, "みず")
}

test("文字盤: 始める前の draft は空。文字を入れると view.draft に出る", () => {
  const d = driver()
  assert.equal(d.draft, "")
  d.start()
  assert.equal(d.highlighted, OPS)
  typeMizu(d)
})

test("文字盤: 「伝える」→「はい」で、文を付けて送る。完了で文が空になり、先頭から始まり直す", () => {
  const d = driver()
  d.start()
  typeMizu(d)
  d.send()
  assert.equal(d.screen, "sending")
  assert.deepEqual(d.sends, [{ type: "send", attempt: d.sends[0].attempt, flowItemKey: SEND, submissionId: "id-1", text: "みず" }])
  assert.equal(d.draft, "みず", "送っている間も文は画面に残す")
  d.result({ kind: "saved", name: "みず", savedToHistory: true })
  assert.equal(d.screen, "done")
  assert.deepEqual(d.announces, [{ type: "announce", flowItemKey: SEND, outcome: "saved", text: "みず" }])
  assert.equal(d.draft, "")
  d.advance(4100)
  assert.equal(d.screen, "scanning")
  assert.equal(d.highlighted, OPS)
  assert.equal(d.draft, "")
})

test("文字盤: 返事が遅い時の「伝えています」の読み上げにも文が付く", () => {
  const d = driver()
  d.start()
  typeMizu(d)
  d.send()
  d.advance(2100)
  assert.deepEqual(d.announces, [{ type: "announce", flowItemKey: SEND, outcome: "unsure", text: "みず" }])
})

test("文字盤: 休止しても文は残る", () => {
  const d = driver()
  d.start()
  typeMizu(d)
  d.type(OPS, "kana:op:pause")
  assert.equal(d.screen, "paused")
  assert.equal(d.draft, "みず")
  d.advance(900)
  d.press()
  assert.equal(d.screen, "scanning")
  assert.equal(d.draft, "みず")
})

test("文字盤: 画面が隠れて戻っても文は残り、1 段目の先頭から始まる（選びかけの行は捨てる）", () => {
  const d = driver()
  d.start()
  typeMizu(d)
  d.pick("kana:group:ka")
  d.suspend()
  assert.equal(d.draft, "みず")
  d.resume()
  assert.equal(d.screen, "scanning")
  assert.equal(d.highlighted, OPS)
  assert.equal(d.draft, "みず")
})

test("文字盤: カメラが途中で止まっても文は残る（休止で始まる）", () => {
  const d = driver()
  d.camera("running")
  d.start()
  typeMizu(d)
  d.lost()
  assert.equal(d.screen, "paused")
  assert.equal(d.draft, "みず")
  d.suspend()
  d.resume()
  assert.equal(d.screen, "paused")
  assert.equal(d.draft, "みず")
})

test("文字盤: 介助者が停止しても文は残り、次の開始で続きから入れられる", () => {
  const d = driver()
  d.start()
  typeMizu(d)
  d.stop()
  assert.equal(d.screen, "idle")
  assert.equal(d.draft, "みず")
  d.start()
  assert.equal(d.draft, "みず")
  d.type("kana:group:ta", "kana:char:た")
  assert.equal(d.draft, "みずた")
})

test("文字盤: 届いたか分からない時も文は残り、送り直しは同じ送信ID・同じ文", () => {
  const d = driver()
  d.start()
  typeMizu(d)
  d.send()
  d.result({ kind: "unknown" })
  assert.equal(d.screen, "unknown")
  assert.equal(d.draft, "みず")
  d.retry()
  assert.equal(d.sends.length, 2)
  assert.equal(d.sends[1].submissionId, d.sends[0].submissionId)
  assert.equal(d.sends[1].text, "みず")
  d.result({ kind: "saved", name: "みず", savedToHistory: true })
  assert.equal(d.draft, "")
})

test("文字盤: 停止のあと「確認できません」に戻っても文は残る", () => {
  const d = driver()
  d.start()
  typeMizu(d)
  d.send()
  d.stop()
  assert.equal(d.draft, "みず")
  d.start()
  assert.equal(d.screen, "unknown")
  assert.equal(d.draft, "みず")
})

test("文字盤: 介助者の「文を消す」は、スキャン中ならスキャンを止めずに文を空にし、1 段目の先頭から", () => {
  const d = driver()
  d.start()
  typeMizu(d)
  d.pick("kana:group:ka")
  const effects = d.clearDraft()
  assert.deepEqual(effects, [{ type: "resetInput" }])
  assert.equal(d.draft, "")
  assert.equal(d.screen, "scanning")
  assert.equal(d.highlighted, OPS)
})

test("文字盤: 「文を消す」は止まっている時も効き、送信中・確認できない時は効かない", () => {
  const idle = driver()
  idle.start()
  typeMizu(idle)
  idle.stop()
  idle.clearDraft()
  assert.equal(idle.draft, "")

  const sending = driver()
  sending.start()
  typeMizu(sending)
  sending.send()
  assert.deepEqual(sending.clearDraft(), [])
  assert.equal(sending.draft, "みず")
  sending.result({ kind: "unknown" })
  assert.deepEqual(sending.clearDraft(), [])
  assert.equal(sending.draft, "みず")
})

test("文字盤: 声の待ちが announce の時は、読む中身（announce）も voiceHold に出す", () => {
  const d = driver({ voice: true })
  d.start()
  for (let i = 0; i < 4000 && d.highlighted !== "kana:group:ma"; i++) {
    if (d.view.voiceHold) d.voiceEnded(d.view.voiceHold.id)
    d.tick()
  }
  d.press()
  for (let i = 0; i < 4000 && d.highlighted !== "kana:char:み"; i++) {
    if (d.view.voiceHold) d.voiceEnded(d.view.voiceHold.id)
    d.tick()
  }
  d.press()
  const hold = d.view.voiceHold
  assert.equal(hold.reason, "announce")
  assert.deepEqual(hold.announce, { type: "insert", char: "み", text: "み" })
  assert.equal(hold.key, null)
})

test("1 つのカテゴリの画面（sequencer なし）では draft は null のまま、send・announce に text は付かない", () => {
  const settings = timingSettings()
  const created = createScanSession({ items: [{ key: "a" }], settings, newSubmissionId: () => "id" })
  assert.equal(scanView(created.state).draft, null)
})

test("文字盤: 休止中の「文を消す」は休止のまま（再開の操作なしに動き出さない。カメラが止まった知らせも残す）", () => {
  const d = driver()
  d.camera("running")
  d.start()
  typeMizu(d)
  d.lost()
  d.camera("off")
  d.clearDraft()
  assert.equal(d.draft, "")
  assert.equal(d.screen, "paused")
  d.advance(1000)
  assert.equal(d.screen, "paused")
  assert.equal(d.view.cameraLost, true)

  const selected = driver()
  selected.start()
  typeMizu(selected)
  selected.type(OPS, "kana:op:pause")
  selected.clearDraft()
  selected.advance(1000)
  assert.equal(selected.screen, "paused")
  assert.equal(selected.draft, "")
})

test("文字盤: 届いたか分からない送信を残して止めた時も、「文を消す」は効かない（送り直す文が変わらないように）", () => {
  const d = driver()
  d.start()
  typeMizu(d)
  d.send()
  d.result({ kind: "unknown" })
  d.stop()
  assert.equal(d.screen, "idle")
  assert.deepEqual(d.clearDraft(), [])
  assert.equal(d.draft, "みず")
  d.start()
  assert.equal(d.screen, "unknown")
  assert.equal(d.draft, "みず")
})
