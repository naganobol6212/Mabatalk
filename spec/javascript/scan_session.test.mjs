// スキャン画面の状態（scan_session）を、入力源とつないで確かめる。
// 前半はキー入力源（key_switch）、後半（「カメラ中」）はカメラ中の入力源（blink_source）とつなぐ。
// 画面側（scan_controller）と同じつなぎ方: 入力源の結果 { now, phase, events } を type: "switch" で渡す。
import { test } from "node:test"
import assert from "node:assert/strict"
import { createBlinkSource } from "../../app/javascript/blink/blink_source.js"
import { settingsFromCalibration } from "../../app/javascript/blink/calibration.js"
import { createKeySource } from "../../app/javascript/blink/key_switch.js"
import * as categorySequencer from "../../app/javascript/blink/category_sequencer.js"
import { CONFIRM_NO, CONFIRM_YES } from "../../app/javascript/blink/scan_sequencer.js"
import {
  createScanSession,
  scanView,
  sendOutcome,
  stepScanSession,
  timingSettings
} from "../../app/javascript/blink/scan_session.js"

const ITEMS = [{ key: "a" }, { key: "b" }, { key: "c" }, { key: "pause", kind: "pause" }]
const TICK_MS = 50
const SAVED = { kind: "saved", name: "おちゃ", savedToHistory: true }

function driver({ items = ITEMS, overrides = {}, voice = false, sequencer } = {}) {
  const settings = { ...timingSettings(overrides), voice }
  let ids = 0
  const created = createScanSession({ items, settings, newSubmissionId: () => `id-${++ids}`, ...(sequencer ? { sequencer } : {}) })
  assert.equal(created.ok, true)
  let state = created.state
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
    get sends() { return effects.filter((effect) => effect.type === "send") },
    get announces() { return effects.filter((effect) => effect.type === "announce") },
    start(options = {}) { return apply({ type: "start", ...options }) },
    voiceStarted(id, maxMs) { return apply({ type: "voiceStarted", id, maxMs }) },
    voiceEnded(id) { return apply({ type: "voiceEnded", id }) },
    announceStarted(now, maxMs) { return apply({ type: "announceStarted", now, maxMs }) },
    announceEnded() { return apply({ type: "announceEnded" }) },
    stop() { return apply({ type: "stop" }) },
    suspend() { return apply({ type: "suspend" }) },
    resume() { return apply({ type: "resume" }) },
    retry() { return apply({ type: "retry" }) },
    camera(status) { return apply({ type: "camera", status }) },
    lost() { return apply({ type: "cameraLost" }) },
    press(now) { return apply({ type: "switch", ...source.press(now, d.highlighted) }) },
    tick(now) { return apply({ type: "switch", ...source.tick(now) }) },
    run(from, to) {
      for (let t = from; t <= to; t += TICK_MS) d.tick(t)
    },
    // 条件が成り立つまで 50ms ごとに進める。成り立った時刻を返す
    runUntil(from, condition) {
      for (let t = from; t <= from + 120000; t += TICK_MS) {
        d.tick(t)
        if (condition()) return t
      }
      throw new Error("条件が成り立たないまま 120 秒たった")
    },
    // いちばん新しい送信への返事（attempt を渡せば、その回の送信への返事）
    result(now, outcome, attempt = d.sends.at(-1).attempt) {
      return apply({ type: "sendResult", now, attempt, outcome })
    }
  }
  return d
}

// 開始して「b」を選び、確認の「はい」が光っている所まで進める。その時刻を返す
function atYes(d, from = 0) {
  d.start()
  const bAt = d.runUntil(from, () => d.highlighted === "b")
  d.press(bAt + 100)
  assert.equal(d.screen, "confirming")
  return d.runUntil(bAt + 150, () => d.highlighted === CONFIRM_YES)
}

// 「b」に「はい」を押して、送信中になった所まで進める。「はい」を押した時刻を返す
function sending(d, from = 0) {
  const yesAt = atYes(d, from) + 100
  d.press(yesAt)
  assert.equal(d.screen, "sending")
  return yesAt
}

test("設定: 何も渡さなければ初期値。まばたきのしきい値・使う目は入れない（キー入力では使わない）", () => {
  assert.deepEqual(timingSettings(), {
    stepMs: 2000,
    firstStepRatio: 1.5,
    autoPauseRounds: 3,
    confirmRounds: 2,
    refractoryMs: 800,
    doneMs: 4000
  })
})

test("設定: 上書き（data 属性から来る値）は、正の数だけ使う。おかしな値と知らない名前は捨てて初期値のまま", () => {
  assert.deepEqual(
    timingSettings({ stepMs: 300, refractoryMs: 100, doneMs: 500, autoPauseRounds: 2, confirmRounds: 1, firstStepRatio: 1 }),
    { stepMs: 300, firstStepRatio: 1, autoPauseRounds: 2, confirmRounds: 1, refractoryMs: 100, doneMs: 500 }
  )
  assert.deepEqual(
    timingSettings({ stepMs: -1, refractoryMs: "100", doneMs: NaN, autoPauseRounds: 1.5, confirmRounds: 0, closeThreshold: 0.6, eye: "left" }),
    timingSettings()
  )
  assert.deepEqual(timingSettings(null), timingSettings())
  assert.deepEqual(timingSettings("x"), timingSettings())
})

test("設定: 先頭の項目の時間は 1 項目の時間より短くしない（firstStepRatio が 1 未満の上書きは捨てる）", () => {
  assert.equal(timingSettings({ firstStepRatio: 0.5 }).firstStepRatio, 1.5)
})

test("項目が空・key が重なっている時は、画面の状態を作らない", () => {
  const settings = timingSettings()
  assert.deepEqual(createScanSession({ items: [], settings, newSubmissionId: () => "x" }), { ok: false, error: "emptyItems" })
  assert.deepEqual(
    createScanSession({ items: [{ key: "a" }, { key: "a" }], settings, newSubmissionId: () => "x" }),
    { ok: false, error: "invalidItems" }
  )
})

test("開始を押すまでは止まっている。何も光らず、押しても何も起きない", () => {
  const d = driver()
  assert.equal(d.screen, "idle")
  assert.equal(d.highlighted, null)
  d.press(100)
  d.run(150, 5000)
  assert.equal(d.screen, "idle")
  assert.deepEqual(d.effects, [])
})

test("開始すると先頭から光る。先頭は 3000ms、そのあとは 2000ms ごとに次へ移る", () => {
  const d = driver()
  d.start()
  assert.equal(d.screen, "scanning")
  assert.equal(d.highlighted, "a")
  d.run(0, 2950)
  assert.equal(d.highlighted, "a")
  d.tick(3000)
  assert.equal(d.highlighted, "b")
  d.run(3050, 4950)
  assert.equal(d.highlighted, "b")
  d.tick(5000)
  assert.equal(d.highlighted, "c")
})

test("光っている項目で押すと確認に入る。安定待ち（800ms）のあと「いいえ」から光り、次に「はい」が光る", () => {
  const d = driver()
  d.start()
  d.run(0, 3000)
  d.press(3100)
  assert.equal(d.screen, "confirming")
  assert.equal(d.view.pendingKey, "b")
  assert.equal(d.highlighted, null)
  d.run(3150, 3850)
  assert.equal(d.highlighted, null, "安定待ちのあいだは、まだ何も光らせない")
  d.tick(3900)
  assert.equal(d.highlighted, CONFIRM_NO)
  d.run(3950, 5850)
  assert.equal(d.highlighted, CONFIRM_NO)
  d.tick(5900)
  assert.equal(d.highlighted, CONFIRM_YES)
  assert.deepEqual(d.sends, [])
})

test("確認に入った直後（安定待ちのあいだ）に押しても、何も選ばれない", () => {
  const d = driver()
  d.start()
  d.run(0, 3000)
  d.press(3100)
  d.press(3200)
  d.press(3800)
  assert.equal(d.screen, "confirming")
  assert.deepEqual(d.sends, [])
})

test("「はい」で押すと送信中になり、選んだ定型文の key と新しい送信IDで、送信が 1 回だけ出る", () => {
  const d = driver()
  sending(d)
  assert.deepEqual(d.sends, [{ type: "send", attempt: 1, flowItemKey: "b", submissionId: "id-1" }])
  assert.equal(d.view.pendingKey, "b")
  assert.equal(d.highlighted, null)
})

test("「いいえ」で押すとスキャンの先頭に戻り、送信は出ない", () => {
  const d = driver()
  d.start()
  d.run(0, 3000)
  d.press(3100)
  const noAt = d.runUntil(3150, () => d.highlighted === CONFIRM_NO)
  d.press(noAt + 100)
  assert.equal(d.screen, "scanning")
  assert.equal(d.highlighted, "a")
  assert.deepEqual(d.sends, [])
})

test("確認で何も押さないまま「いいえ→はい」を 2 周すると、スキャンの先頭に戻り、送信は出ない", () => {
  const d = driver()
  d.start()
  d.run(0, 3000)
  d.press(3100)
  // 3900ms に「いいえ」が光り、2000ms × 4 = 8000ms 後の 11900ms で戻る
  d.run(3150, 11850)
  assert.equal(d.screen, "confirming")
  d.tick(11900)
  assert.equal(d.screen, "scanning")
  assert.equal(d.highlighted, "a")
  assert.deepEqual(d.sends, [])
})

test("送信中に押しても、もう 1 回は送らない", () => {
  const d = driver()
  const yesAt = sending(d)
  d.run(yesAt + 50, yesAt + 3000)
  d.press(yesAt + 3050)
  assert.equal(d.screen, "sending")
  assert.equal(d.sends.length, 1)
})

test("記録できたら完了表示（名前・履歴に残ったか）を出し、4000ms たつとスキャンの先頭に戻る", () => {
  const d = driver()
  const yesAt = sending(d)
  d.result(yesAt + 200, SAVED)
  assert.equal(d.screen, "done")
  assert.deepEqual(d.view.done, { name: "おちゃ", savedToHistory: true })
  assert.equal(d.highlighted, null)
  d.run(yesAt + 250, yesAt + 4150)
  assert.equal(d.screen, "done", "3950ms ではまだ完了表示")
  d.tick(yesAt + 4200)
  assert.equal(d.screen, "scanning")
  assert.equal(d.highlighted, "a")
  assert.equal(d.view.done, null)
})

test("完了表示のあいだに押しても、何も選ばれない", () => {
  const d = driver()
  const yesAt = sending(d)
  d.result(yesAt + 200, SAVED)
  d.press(yesAt + 2000)
  assert.equal(d.screen, "done")
  assert.equal(d.sends.length, 1)
})

test("ゲストの記録（履歴に残らない）も完了表示になり、「履歴に残らない」と分かる", () => {
  const d = driver()
  const yesAt = sending(d)
  d.result(yesAt + 200, { kind: "saved", name: "おちゃ", savedToHistory: false })
  assert.deepEqual(d.view.done, { name: "おちゃ", savedToHistory: false })
})

test("記録できた返事が 2 秒以内に届いたら、その時に「伝えました」の合図（announce saved）を 1 回だけ出す。決めた時にはまだ出さない", () => {
  const d = driver()
  const yesAt = sending(d)
  assert.deepEqual(d.announces, [])
  d.run(yesAt + 50, yesAt + 1500)
  assert.deepEqual(d.announces, [])
  d.result(yesAt + 1600, SAVED)
  assert.deepEqual(d.announces, [{ type: "announce", flowItemKey: "b", outcome: "saved" }])
  d.run(yesAt + 1650, yesAt + 9000)
  assert.equal(d.announces.length, 1)
})

test("返事が 2 秒たっても届かなければ「伝えています」の合図（announce unsure）を出す。あとで記録できても、もう出さない", () => {
  const d = driver()
  const yesAt = sending(d)
  d.run(yesAt + 50, yesAt + 1950)
  assert.deepEqual(d.announces, [])
  d.tick(yesAt + 2000)
  assert.deepEqual(d.announces, [{ type: "announce", flowItemKey: "b", outcome: "unsure" }])
  d.run(yesAt + 2050, yesAt + 3000)
  d.result(yesAt + 3100, SAVED)
  assert.equal(d.screen, "done")
  assert.equal(d.announces.length, 1)
})

test("2 秒より前に「届いたか分からない」・介助者を呼ぶ返事が来たら、その時に「伝えています」を出す。送り直して記録できても出し直さない", () => {
  const d = driver()
  const yesAt = sending(d)
  d.result(yesAt + 500, { kind: "unknown" })
  assert.deepEqual(d.announces, [{ type: "announce", flowItemKey: "b", outcome: "unsure" }])
  d.retry()
  d.result(yesAt + 20000, SAVED)
  d.run(yesAt + 20050, yesAt + 30000)
  assert.equal(d.announces.length, 1)

  const halted = driver()
  const haltYes = sending(halted)
  halted.result(haltYes + 300, { kind: "halt", reason: "conflict" })
  assert.deepEqual(halted.announces, [{ type: "announce", flowItemKey: "b", outcome: "unsure" }])
})

test("送信中に停止した時は、どちらの合図も出さない（声は止める）", () => {
  const d = driver()
  const yesAt = sending(d)
  d.stop()
  d.run(yesAt + 50, yesAt + 5000)
  assert.deepEqual(d.announces, [])
})

test("送信中に画面が隠れたら、隠れている間は合図を出さず、戻って「確認できません」を出す時に「伝えています」を 1 回だけ出す。送り直して記録できても出し直さない", () => {
  const d = driver()
  const yesAt = sending(d)
  d.suspend()
  d.run(yesAt + 50, yesAt + 5000)
  assert.deepEqual(d.announces, [], "隠れている間はだれも聞いていないので出さない")
  d.resume()
  assert.equal(d.screen, "unknown")
  assert.deepEqual(d.announces, [{ type: "announce", flowItemKey: "b", outcome: "unsure" }])
  d.suspend()
  d.resume()
  d.retry()
  d.result(yesAt + 6000, SAVED)
  assert.equal(d.screen, "done")
  assert.equal(d.announces.length, 1)

  // 2 秒たって「伝えています」を読んだあとに隠れた時は、戻っても読み直さない
  const late = driver()
  const lateYes = sending(late)
  late.run(lateYes + 50, lateYes + 2100)
  assert.equal(late.announces.length, 1)
  late.suspend()
  late.resume()
  assert.equal(late.announces.length, 1)
})

test("「いいえ」で取り消した時・確認の時間切れでは、読み上げの合図を出さない", () => {
  const d = driver()
  d.start()
  d.run(0, 3000)
  d.press(3100)
  const noAt = d.runUntil(3150, () => d.highlighted === CONFIRM_NO)
  d.press(noAt + 100)
  assert.equal(d.screen, "scanning")
  d.press(noAt + 1000)
  d.run(noAt + 1050, noAt + 30000)
  assert.deepEqual(d.announces, [])
})

test("完了のあと、次に選んだ時は新しい送信IDを作る", () => {
  const d = driver()
  const yesAt = sending(d)
  d.result(yesAt + 200, SAVED)
  const backAt = d.runUntil(yesAt + 250, () => d.screen === "scanning")
  d.press(backAt + 100)
  const secondYes = d.runUntil(backAt + 150, () => d.highlighted === CONFIRM_YES)
  d.press(secondYes + 100)
  assert.deepEqual(d.sends.at(-1), { type: "send", attempt: 2, flowItemKey: "a", submissionId: "id-2" })
})

test("届いたか分からない時は「確認できません」になり、「もう一度送る」は同じ送信IDで送り直す", () => {
  const d = driver()
  const yesAt = sending(d)
  d.result(yesAt + 10000, { kind: "unknown" })
  assert.equal(d.screen, "unknown")
  assert.equal(d.view.pendingKey, "b")
  assert.equal(d.view.failures, 1)
  d.retry()
  assert.equal(d.screen, "sending")
  assert.deepEqual(d.sends.at(-1), { type: "send", attempt: 2, flowItemKey: "b", submissionId: "id-1" })
  d.result(yesAt + 20000, { kind: "unknown" })
  assert.equal(d.view.failures, 2)
  d.retry()
  assert.equal(d.sends.at(-1).submissionId, "id-1")
  d.result(yesAt + 21000, SAVED)
  assert.equal(d.screen, "done")
  assert.equal(d.view.failures, 0)
})

test("「確認できません」のあいだに押しても、スキャン入力としては何も起きない（送り直すのは介助者のボタンだけ）", () => {
  const d = driver()
  const yesAt = sending(d)
  d.result(yesAt + 10000, { kind: "unknown" })
  d.press(yesAt + 11000)
  d.run(yesAt + 11050, yesAt + 20000)
  assert.equal(d.screen, "unknown")
  assert.equal(d.sends.length, 1)
})

test("送り直したあとに、前の回の返事が遅れて届いても使わない", () => {
  const d = driver()
  const yesAt = sending(d)
  d.result(yesAt + 10000, { kind: "unknown" })
  d.retry()
  d.result(yesAt + 10500, { kind: "halt", reason: "notFound" }, 1)
  assert.equal(d.screen, "sending")
  d.result(yesAt + 11000, SAVED, 2)
  assert.equal(d.screen, "done")
})

test("404・409・422 などは介助者を呼ぶ表示で止まり、そのあとは押しても・開始しても・送り直しても動かない", () => {
  for (const reason of ["notFound", "conflict", "reload", "unauthorized", "forbidden", "rateLimited"]) {
    const d = driver()
    const yesAt = sending(d)
    d.result(yesAt + 200, { kind: "halt", reason })
    assert.equal(d.screen, "halted")
    assert.equal(d.view.haltReason, reason)
    d.press(yesAt + 2000)
    d.start()
    d.retry()
    d.suspend()
    d.resume()
    d.run(yesAt + 2050, yesAt + 10000)
    assert.equal(d.screen, "halted")
    assert.equal(d.sends.length, 1)
  }
})

test("停止すると止まり、次に開始した時は先頭からやり直す（確認の途中だった候補は持ち越さない）", () => {
  const d = driver()
  const yesAt = atYes(d)
  d.stop()
  assert.equal(d.screen, "idle")
  assert.equal(d.highlighted, null)
  d.press(yesAt + 100)
  assert.deepEqual(d.sends, [])
  d.start()
  assert.equal(d.screen, "scanning")
  assert.equal(d.highlighted, "a")
  assert.equal(d.view.pendingKey, null)
})

test("送信中に停止したら、あとから届いた返事で画面を進めない", () => {
  const d = driver()
  const yesAt = sending(d)
  const effects = d.stop()
  assert.ok(effects.some((effect) => effect.type === "cancelSend"))
  d.result(yesAt + 500, SAVED)
  assert.equal(d.screen, "idle")
  assert.equal(d.view.done, null)
})

// 保存はできたのに返事が届く前に介助者が「停止」を押した、という並び。
// 止めても「届いたか分からない送信」は残す（捨てると、次の「はい」が新しい送信ID になり二重に記録される）
test("送信中に停止 → 開始すると、スキャンには戻らず「確認できません」に戻る。送り直しは同じ送信ID", () => {
  const d = driver()
  const yesAt = sending(d)
  d.stop()
  d.result(yesAt + 500, SAVED)
  assert.equal(d.screen, "idle")
  d.press(yesAt + 600)
  d.run(yesAt + 650, yesAt + 5000)
  assert.equal(d.sends.length, 1, "止まっているあいだは送らない")

  d.start()
  assert.equal(d.screen, "unknown")
  assert.equal(d.highlighted, null)
  assert.equal(d.view.pendingKey, "b")
  d.press(yesAt + 6000)
  assert.equal(d.sends.length, 1, "スキャン入力では送り直さない")

  d.retry()
  assert.equal(d.screen, "sending")
  assert.equal(d.sends.length, 2)
  assert.equal(d.sends[1].flowItemKey, "b")
  assert.equal(d.sends[1].submissionId, d.sends[0].submissionId)
  assert.notEqual(d.sends[1].attempt, d.sends[0].attempt)
})

test("「確認できません」で停止 → 開始しても「確認できません」のまま。送り直しは同じ送信IDで、記録できたら次は新しい送信ID", () => {
  const d = driver()
  const yesAt = sending(d)
  d.result(yesAt + 10000, { kind: "unknown" })
  d.stop()
  assert.equal(d.screen, "idle")
  d.start()
  assert.equal(d.screen, "unknown")
  assert.equal(d.view.pendingKey, "b")

  d.retry()
  assert.equal(d.sends[1].submissionId, "id-1")
  d.result(yesAt + 11000, SAVED)
  assert.equal(d.screen, "done")

  const againAt = sending(d, d.runUntil(yesAt + 11050, () => d.screen === "scanning"))
  assert.ok(againAt > yesAt)
  assert.equal(d.sends.length, 3)
  assert.equal(d.sends[2].submissionId, "id-2")
})

test("送信の失敗が続いたことは、停止 → 開始をはさんでも数え続ける（「何度も続く場合は」を出すため）", () => {
  const d = driver()
  const yesAt = sending(d)
  d.result(yesAt + 10000, { kind: "unknown" })
  assert.equal(d.view.failures, 1)
  d.retry()
  d.stop()
  d.start()
  assert.equal(d.screen, "unknown")
  assert.equal(d.view.failures, 2, "打ち切った送り直しも、届いたか分からない 1 回")
  d.stop()
  d.start()
  assert.equal(d.view.failures, 2, "止めて始めただけでは増えない")
})

test("届いたか分からない送信を残して止めているあいだは、画面が隠れて戻っても自動では再開しない", () => {
  const d = driver()
  sending(d)
  d.stop()
  d.suspend()
  d.resume()
  assert.equal(d.screen, "idle")
  d.start()
  assert.equal(d.screen, "unknown")
})

test("「はい」が光っている時に画面が隠れ、戻ってきたら先頭からやり直す（戻ってすぐ押しても送信にならない）", () => {
  const d = driver()
  const yesAt = atYes(d)
  d.suspend()
  assert.equal(d.highlighted, null)
  d.press(yesAt + 100)
  assert.deepEqual(d.sends, [], "隠れているあいだの入力は使わない")
  d.resume()
  assert.equal(d.screen, "scanning")
  assert.equal(d.highlighted, "a")
  d.press(yesAt + 5000)
  assert.equal(d.screen, "confirming")
  assert.equal(d.view.pendingKey, "a")
  assert.deepEqual(d.sends, [])
})

test("画面が隠れる直前に押して安定待ちだった入力源も、戻ったら受付中からやり直す", () => {
  const d = driver()
  d.start()
  d.run(0, 3000)
  d.press(3100)
  d.suspend()
  d.resume()
  d.press(3200)
  assert.equal(d.screen, "confirming")
  assert.equal(d.view.pendingKey, "a")
})

test("介助者が止めていた時は、画面が隠れて戻っても、自動では再開しない", () => {
  const d = driver()
  d.start()
  d.stop()
  d.suspend()
  d.resume()
  assert.equal(d.screen, "idle")
  const e = driver()
  e.suspend()
  e.resume()
  assert.equal(e.screen, "idle")
})

test("送信中に画面が隠れたら、送信を打ち切って「確認できません」にする。遅れて届いた返事は使わず、送り直しは同じ送信ID", () => {
  const d = driver()
  const yesAt = sending(d)
  const effects = d.suspend()
  assert.ok(effects.some((effect) => effect.type === "cancelSend"))
  d.result(yesAt + 300, SAVED)
  d.resume()
  assert.equal(d.screen, "unknown")
  assert.equal(d.view.pendingKey, "b")
  d.retry()
  assert.deepEqual(d.sends.at(-1), { type: "send", attempt: 3, flowItemKey: "b", submissionId: "id-1" })
})

test("完了表示のあいだに画面が隠れて戻ったら、スキャンの先頭からやり直す", () => {
  const d = driver()
  const yesAt = sending(d)
  d.result(yesAt + 200, SAVED)
  d.suspend()
  d.resume()
  assert.equal(d.screen, "scanning")
  assert.equal(d.highlighted, "a")
  assert.equal(d.view.done, null)
})

test("「確認できません」のあいだに画面が隠れて戻っても、そのまま（送り直しを待つ）", () => {
  const d = driver()
  const yesAt = sending(d)
  d.result(yesAt + 10000, { kind: "unknown" })
  d.suspend()
  d.resume()
  assert.equal(d.screen, "unknown")
  assert.equal(d.view.pendingKey, "b")
})

test("「休止」を選ぶと休止になり、もう一度押すと先頭から再開する", () => {
  const d = driver()
  d.start()
  const pauseAt = d.runUntil(0, () => d.highlighted === "pause")
  d.press(pauseAt + 100)
  assert.equal(d.screen, "paused")
  assert.equal(d.highlighted, null)
  d.run(pauseAt + 150, pauseAt + 20000)
  assert.equal(d.screen, "paused")
  d.press(pauseAt + 20050)
  assert.equal(d.screen, "scanning")
  assert.equal(d.highlighted, "a")
  assert.deepEqual(d.sends, [])
})

test("だれも選ばないまま 3 周すると、自動で休止になる", () => {
  const d = driver()
  d.start()
  // 1 周 = 3000 + 2000 × 3 = 9000ms。3 周で 27000ms
  d.run(0, 26950)
  assert.equal(d.screen, "scanning")
  d.tick(27000)
  assert.equal(d.screen, "paused")
})

test("時間の上書き（system spec 用の短い設定）でも、同じ流れで動く", () => {
  const d = driver({ overrides: { stepMs: 300, refractoryMs: 100, doneMs: 500 } })
  d.start()
  d.run(0, 400)
  assert.equal(d.highlighted, "a")
  d.tick(450)
  assert.equal(d.highlighted, "b")
  d.press(500)
  d.run(550, 600)
  assert.equal(d.highlighted, CONFIRM_NO)
  d.run(650, 900)
  assert.equal(d.highlighted, CONFIRM_YES)
  d.press(950)
  d.result(1000, SAVED)
  d.run(1050, 1450)
  assert.equal(d.screen, "done")
  d.tick(1500)
  assert.equal(d.screen, "scanning")
})

test("返事の読み方: 201 / 200 で名前があれば「記録できた」。履歴に残ったかは saved_to_history が true の時だけ", () => {
  assert.deepEqual(sendOutcome({ status: 201, body: { name: "おちゃ", saved_to_history: true } }), { kind: "saved", name: "おちゃ", savedToHistory: true })
  assert.deepEqual(
    sendOutcome({ status: 200, body: { name: "おちゃ", saved_to_history: true, already_saved: true } }),
    { kind: "saved", name: "おちゃ", savedToHistory: true }
  )
  assert.deepEqual(sendOutcome({ status: 201, body: { name: "おちゃ", saved_to_history: false } }), { kind: "saved", name: "おちゃ", savedToHistory: false })
  assert.deepEqual(sendOutcome({ status: 201, body: { name: "おちゃ" } }), { kind: "saved", name: "おちゃ", savedToHistory: false })
})

test("返事の読み方: 201 / 200 でも中身が読めない（壊れた JSON・HTML が返った・名前が無い）なら「届いたか不明」", () => {
  for (const body of [undefined, null, "<html>", [], {}, { name: "" }, { name: 5 }]) {
    assert.deepEqual(sendOutcome({ status: 200, body }), { kind: "unknown" })
    assert.deepEqual(sendOutcome({ status: 201, body }), { kind: "unknown" })
  }
})

test("返事の読み方: 404・409・422・401・403・429 は、それぞれの理由で止める", () => {
  const reasons = { 404: "notFound", 409: "conflict", 422: "reload", 401: "unauthorized", 403: "forbidden", 429: "rateLimited" }
  for (const [status, reason] of Object.entries(reasons)) {
    assert.deepEqual(sendOutcome({ status: Number(status), body: { error: "x" } }), { kind: "halt", reason })
  }
})

test("返事の読み方: 5xx・そのほかの状態コード・返事なし（通信エラー・時間切れ）は「届いたか不明」", () => {
  for (const status of [500, 502, 503, 504, 400, 406, 302, 204, 0]) {
    assert.deepEqual(sendOutcome({ status, body: { name: "おちゃ" } }), { kind: "unknown" })
  }
  assert.deepEqual(sendOutcome(null), { kind: "unknown" })
  assert.deepEqual(sendOutcome(undefined), { kind: "unknown" })
})

test("キー・タップだけの時: 待ちの表示（wait）は出ない。eyePhase はキーの phase、generation は画面の世代（スキャン中でなければ null）", () => {
  const d = driver()
  assert.equal(d.view.generation, null)
  assert.equal(d.view.eyePhase, null)
  d.start()
  const generations = new Set()
  const check = () => {
    assert.equal(d.view.wait, null)
    generations.add(d.view.generation)
  }
  check()
  const bAt = d.runUntil(0, () => {
    check()
    return d.highlighted === "b"
  })
  assert.equal(d.view.eyePhase, "open")
  d.press(bAt + 100)
  check()
  assert.equal(d.view.eyePhase, "refractory")
  d.runUntil(bAt + 150, () => {
    check()
    return d.highlighted === CONFIRM_YES
  })
  assert.deepEqual([...generations], [0, 1], "スキャンが 0、確認が 1")
  d.press(bAt + 5000)
  assert.equal(d.screen, "sending")
  assert.equal(d.view.generation, null)
  assert.equal(d.view.eyePhase, null)
  assert.equal(d.view.wait, null)
})

// ---- カメラ中（まばたき判定の入力源 blink_source とつなぐ） ----
// 画面側（scan_controller）と同じつなぎ方:
//   入力源へは、今の画面の世代 scanView(state).generation を渡す（frame・tick・press の最後の引数）
//   撮る時の札は、状態を進めた直後の source.tag(generation, highlightedKey)。
//   resetInput で入力の回が進むので、そのあとの札は変わる（前の札で撮った結果は捨てられる）
//   カメラの状態は type: "camera" で渡す（調整結果から設定が作れた時だけ blink_source を使う）

const CALIBRATION = { eye: "both", open: 0.05, closed: 0.9, closeThreshold: 0.6, openThreshold: 0.25 }
const OPEN = 0.05
const BETWEEN = 0.4
const CLOSED = 0.9
const FACE = { x: 0.5, y: 0.5, size: 0.3 }
const FRAME_MS = 50

function cameraDriver({ status = "running" } = {}) {
  const timing = timingSettings()
  const blinkSettings = settingsFromCalibration(CALIBRATION, timing)
  assert.equal(blinkSettings.ok, true)
  let ids = 0
  const created = createScanSession({ items: ITEMS, settings: timing, newSubmissionId: () => `id-${++ids}` })
  let state = created.state
  const source = createBlinkSource(blinkSettings.settings)
  let tag = null
  let seq = 0
  const events = []
  const effects = []
  const apply = (input) => {
    const result = stepScanSession(state, input)
    state = result.state
    effects.push(...result.effects)
    if (result.effects.some((effect) => effect.type === "resetInput")) source.reset()
    const view = scanView(state)
    tag = source.tag(view.generation, view.highlightedKey)
  }
  const deliver = (result) => {
    events.push(...result.events)
    apply({ type: "switch", ...result })
  }
  const d = {
    events,
    get view() { return scanView(state) },
    get screen() { return d.view.screen },
    get highlighted() { return d.view.highlightedKey },
    get eyePhase() { return d.view.eyePhase },
    get wait() { return d.view.wait },
    get sends() { return effects.filter((effect) => effect.type === "send") },
    camera(next) { apply({ type: "camera", status: next }) },
    start() { apply({ type: "start" }) },
    suspend() { apply({ type: "suspend" }) },
    resume() { apply({ type: "resume" }) },
    result(now, outcome) { apply({ type: "sendResult", now, attempt: d.sends.at(-1).attempt, outcome }) },
    // 撮影: その時の札を付けたフレームを作るだけ（判定はまだ進めない）
    capture(capturedAt, score, { face = true } = {}) {
      return {
        ...tag,
        capturedAt,
        seq: seq++,
        faceDetected: face,
        leftScore: face ? score : null,
        rightScore: face ? score : null,
        face: face ? FACE : null
      }
    },
    // 到着: 撮っておいたフレームの結果が now に届いた
    deliver(frame, now) { deliver(source.frame(now, frame, d.view.generation)) },
    // 撮ってすぐ届く
    frame(capturedAt, score, options) { d.deliver(d.capture(capturedAt, score, options), capturedAt) },
    // 結果が届かないまま、50ms の tick だけが来る
    tick(now) { deliver(source.tick(now, d.view.generation)) },
    // 予備のキー・タップ
    press(now) { deliver(source.press(now, d.highlighted, d.view.generation)) },
    run(from, to, score, options) {
      for (let t = from; t <= to; t += FRAME_MS) d.frame(t, score, options)
    },
    idle(from, to) {
      for (let t = from; t <= to; t += FRAME_MS) d.tick(t)
    },
    // 目を開けたまま、条件が成り立つまで 50ms ごとに進める。成り立った時刻を返す
    openUntil(from, condition) {
      for (let t = from; t <= from + 60000; t += FRAME_MS) {
        d.frame(t, OPEN)
        if (condition()) return t
      }
      throw new Error("条件が成り立たないまま 60 秒たった")
    },
    count(type) { return events.filter((event) => event.type === type).length }
  }
  d.camera(status)
  return d
}

// 開始して、0〜300ms 目を開けて開眼を確かめたところ（先頭「a」の 3000ms を数え始める）
function cameraOpened(status) {
  const d = cameraDriver({ status })
  d.start()
  d.run(0, 300, OPEN)
  assert.equal(d.eyePhase, "open")
  return d
}

test("カメラ中: 開始した直後、カメラの結果がまだ無い間は、先頭が光ったまま進まない。開眼が 300ms 続いてから、先頭の 3000ms を数える", () => {
  const d = cameraDriver()
  d.start()
  assert.equal(d.highlighted, "a")
  d.idle(0, 5000)
  assert.equal(d.highlighted, "a")
  assert.equal(d.eyePhase, "noface")
  d.run(5050, 5300, OPEN)
  assert.equal(d.eyePhase, "arming", "開眼 250ms では、まだ準備中")
  d.frame(5350, OPEN)
  assert.equal(d.eyePhase, "open")
  d.run(5400, 8300, OPEN)
  assert.equal(d.highlighted, "a")
  d.frame(8350, OPEN)
  assert.equal(d.highlighted, "b", "開眼を確かめてから 3000ms で「b」")
})

test("カメラ中: 画面が隠れて戻ると先頭から。戻る前に撮った結果はあとから届いても使わず、開眼を確かめるまで進まない", () => {
  const d = cameraOpened()
  const bAt = d.openUntil(350, () => d.highlighted === "b")
  // 「b」が光っている時に撮った開眼の結果が、隠れて戻ったあとに届く
  const before = [50, 100, 150, 200, 250, 300].map((dt) => d.capture(bAt + dt, OPEN))
  d.suspend()
  d.resume()
  assert.equal(d.screen, "scanning")
  assert.equal(d.highlighted, "a")
  for (const [i, frame] of before.entries()) d.deliver(frame, bAt + 305 + i * 5)
  assert.equal(d.events.at(-1).reason, "generation")
  assert.equal(d.eyePhase, "noface", "戻る前の開眼は、開眼の確認の数え始めに入れない")
  d.idle(bAt + 350, bAt + 5000)
  assert.equal(d.highlighted, "a")
  const at = bAt + 5050
  d.run(at, at + 250, OPEN)
  assert.equal(d.eyePhase, "arming")
  d.frame(at + 300, OPEN)
  assert.equal(d.eyePhase, "open")
  d.run(at + 350, at + 3250, OPEN)
  assert.equal(d.highlighted, "a")
  d.frame(at + 3300, OPEN)
  assert.equal(d.highlighted, "b")
})

test("カメラ中: 完了表示（4 秒）のあいだ目を閉じていても、次のスキャンで決定にならない。目を開けて 300ms たつまで先頭のまま", () => {
  const d = cameraOpened()
  // 予備のキーで「b」→「はい」を選んで送る
  const bAt = d.openUntil(350, () => d.highlighted === "b")
  d.press(bAt + 10)
  assert.equal(d.screen, "confirming")
  const yesAt = d.openUntil(bAt + 50, () => d.highlighted === CONFIRM_YES)
  d.press(yesAt + 10)
  assert.equal(d.screen, "sending")
  d.result(yesAt + 100, SAVED)
  assert.equal(d.screen, "done")
  const selects = d.count("select")
  // 完了表示の 4 秒をまたいで、8 秒閉じたまま
  const closedFrom = yesAt + 150
  d.run(closedFrom, closedFrom + 8000, CLOSED)
  assert.equal(d.screen, "scanning")
  assert.equal(d.highlighted, "a")
  assert.equal(d.eyePhase, "arming")
  assert.equal(d.count("select"), selects, "閉じたままの目は決定にならない")
  assert.equal(d.count("holdReached"), 0, "合図の音も鳴らない")
  const at = closedFrom + 8050
  d.run(at, at + 250, OPEN)
  assert.equal(d.eyePhase, "arming")
  d.frame(at + 300, OPEN)
  assert.equal(d.eyePhase, "open")
  d.run(at + 350, at + 3250, OPEN)
  assert.equal(d.highlighted, "a")
  d.frame(at + 3300, OPEN)
  assert.equal(d.highlighted, "b")
  assert.equal(d.count("select"), selects)
})

test("カメラ中: 確認の時間切れをまたいで閉じたままの間、scanView の光る項目は先頭の「a」から変わらない。開けて 300ms 後から 3000ms で「b」", () => {
  const d = cameraOpened()
  // 長いまばたきで「a」を選ぶ
  d.run(350, 1150, CLOSED)
  d.frame(1200, OPEN)
  assert.equal(d.screen, "confirming")
  const t = d.openUntil(1250, () => d.highlighted === CONFIRM_NO)
  d.run(t + FRAME_MS, t + 7950, OPEN)
  assert.equal(d.highlighted, CONFIRM_YES)
  // 「はい」が光っている t+7990 に閉じた目を撮ったが、結果が届く前に t+8000 の tick で時間切れ
  const late = d.capture(t + 7990, CLOSED)
  d.tick(t + 8000)
  assert.equal(d.screen, "scanning")
  assert.equal(d.highlighted, "a")
  d.deliver(late, t + 8010)
  for (let at = t + 8040; at <= t + 13040; at += FRAME_MS) {
    d.frame(at, CLOSED)
    assert.equal(d.highlighted, "a", `${at - t - 8000}ms 閉じたまま`)
  }
  assert.equal(d.eyePhase, "arming")
  assert.equal(d.count("select"), 1, "決定は、最初に「a」を選んだ 1 回だけ")
  const openAt = t + 13090
  d.run(openAt, openAt + 3250, OPEN)
  assert.equal(d.highlighted, "a")
  d.frame(openAt + 3300, OPEN)
  assert.equal(d.highlighted, "b")
})

test("待ち: カメラの準備中（starting）は、時計が止まってすぐ「camera」。結果が届き始めても（running）、すぐには出さない", () => {
  const d = cameraDriver({ status: "starting" })
  assert.equal(d.wait, null, "スキャン中でない時は出さない")
  d.start()
  assert.equal(d.wait, "camera")
  d.idle(0, 3000)
  assert.equal(d.wait, "camera", "準備中のあいだは、顔なしより「カメラの準備」を出す")
  // カメラの状態が変わったら、止まっていた時間を数え直す（始まったばかりで「顔が見えません」を出さない）
  d.camera("running")
  assert.equal(d.wait, null)
  d.idle(3050, 4000)
  assert.equal(d.wait, null, "running になってから 950ms")
  d.tick(4050)
  assert.equal(d.wait, "noface", "running になってから 1000ms（最初の tick から数える）")
})

test("待ち: 準備中（目が開くのを待っている）が 1 秒続いたら「eyes」。開眼を確かめたら消える", () => {
  const d = cameraDriver()
  d.start()
  // 顔は映ったが、目を閉じている（準備中のまま、開眼の確認が始まらない）
  d.run(0, 950, CLOSED)
  assert.equal(d.eyePhase, "arming")
  assert.equal(d.wait, null, "止まって 950ms")
  d.frame(1000, CLOSED)
  assert.equal(d.wait, "eyes", "止まって 1000ms")
  d.run(1050, 1300, OPEN)
  assert.equal(d.wait, "eyes", "開眼 250ms では、まだ準備中")
  d.frame(1350, OPEN)
  assert.equal(d.eyePhase, "open")
  assert.equal(d.wait, null)
})

test("待ち: よそ見で浅い保持が取り消されたら（準備中）、取り消しから 1 秒で「eyes」。確認には入らず、開眼を確かめたら消える", () => {
  const d = cameraOpened()
  // 「a」で閉じしきい値を 1 フレームだけ超え、しきい値のあいだが続く（よそ見の形）
  d.frame(350, CLOSED)
  d.run(400, 550, BETWEEN)
  assert.equal(d.eyePhase, "closing")
  d.frame(600, BETWEEN)
  assert.equal(d.eyePhase, "arming", "しきい値のあいだが 250ms で取り消し")
  d.run(650, 1550, BETWEEN)
  assert.equal(d.wait, null, "取り消しから 950ms")
  d.frame(1600, BETWEEN)
  assert.equal(d.wait, "eyes", "取り消しから 1000ms")
  d.run(1650, 2500, BETWEEN)
  d.run(2550, 2800, OPEN)
  assert.equal(d.wait, "eyes", "開眼 250ms では、まだ準備中")
  d.frame(2850, OPEN)
  assert.equal(d.eyePhase, "open")
  assert.equal(d.wait, null)
  assert.equal(d.screen, "scanning")
  assert.equal(d.highlighted, "a")
})

test("待ち: 閉眼中・決定待ち・安定待ちでは、何秒続いても出さない（本人が自分で閉じている時と、決定の直後）", () => {
  const d = cameraOpened()
  const seen = new Set()
  // 「a」で 4 秒閉じる（閉眼中 → 800ms で決定待ち）
  for (let t = 350; t <= 4350; t += FRAME_MS) {
    d.frame(t, CLOSED)
    seen.add(`${d.eyePhase}:${d.wait}`)
  }
  // 開けて決定。すぐまた 3 秒閉じる（安定待ちは、開眼を見るまで明けない）
  d.frame(4400, OPEN)
  assert.equal(d.screen, "confirming")
  for (let t = 4450; t <= 7450; t += FRAME_MS) {
    d.frame(t, CLOSED)
    seen.add(`${d.eyePhase}:${d.wait}`)
  }
  assert.deepEqual([...seen], ["closing:null", "ready:null", "refractory:null"])
})

test("待ち: 顔が見えない（顔なし）が 1 秒続いたら「noface」。顔が戻って開眼を確かめたら消える", () => {
  const d = cameraOpened()
  // 350ms から顔が映らない。300ms の猶予を超えた 700ms で顔なし
  d.run(350, 650, null, { face: false })
  assert.equal(d.eyePhase, "open", "猶予のあいだは開眼のまま")
  d.frame(700, null, { face: false })
  assert.equal(d.eyePhase, "noface")
  d.run(750, 1650, null, { face: false })
  assert.equal(d.wait, null, "止まって 950ms")
  d.frame(1700, null, { face: false })
  assert.equal(d.wait, "noface")
  // 顔が戻る。開眼を確かめるあいだは「目を開けると」に変わり、開眼で消える
  d.run(1750, 2000, OPEN)
  assert.equal(d.wait, "eyes")
  d.frame(2050, OPEN)
  assert.equal(d.eyePhase, "open")
  assert.equal(d.wait, null)
})

test("待ち: 使える結果が届かない（stalled）は、見張りで止まってから 1 秒で「stalled」。顔なしより先に出す。届けば消える", () => {
  const d = cameraOpened()
  // 300ms のあと結果が来ない。800ms（500ms 来ない）で見張りが準備中へ戻す
  d.idle(350, 750)
  assert.equal(d.eyePhase, "open")
  d.tick(800)
  assert.equal(d.eyePhase, "arming")
  d.idle(850, 1750)
  assert.equal(d.wait, null, "止まって 950ms")
  d.tick(1800)
  assert.equal(d.wait, "stalled")
  // 結果が戻る。開眼を確かめるあいだは「目を開けると」、開眼で消える
  d.frame(1850, OPEN)
  assert.equal(d.wait, "eyes")
  d.run(1900, 2150, OPEN)
  assert.equal(d.eyePhase, "open")
  assert.equal(d.wait, null)

  // 顔なしのまま結果が止まった時も「stalled」（顔なしは、結果が届いていて顔が映っていない時だけ）
  const e = cameraOpened()
  e.run(350, 2000, null, { face: false })
  assert.equal(e.wait, "noface")
  e.idle(2050, 2450)
  assert.equal(e.wait, "noface", "最後の結果から 450ms")
  e.tick(2500)
  assert.equal(e.wait, "stalled")
  assert.equal(e.eyePhase, "noface")
})

test("待ち: 休止中は「eyes」を出さない（目を開けても動き出さないため）。顔なし・結果が届かない時は出す", () => {
  const d = cameraOpened()
  // 予備のキーで「休止」を選ぶ
  const pauseAt = d.openUntil(350, () => d.highlighted === "pause")
  d.press(pauseAt + 10)
  assert.equal(d.screen, "paused")
  // 閉じたまま 2 秒（画面が変わったので、開眼を確かめるまで準備中）。1 秒以上続いても出さない
  d.run(pauseAt + 50, pauseAt + 2050, CLOSED)
  assert.equal(d.eyePhase, "arming")
  assert.equal(d.wait, null)
  // 開けて開眼を確かめ、6 秒閉じる（5 秒で休憩）。休憩が 1 秒以上続いても出さない
  d.run(pauseAt + 2100, pauseAt + 2400, OPEN)
  assert.equal(d.eyePhase, "open")
  d.run(pauseAt + 2450, pauseAt + 8450, CLOSED)
  assert.equal(d.eyePhase, "rest")
  assert.equal(d.wait, null)
  d.run(pauseAt + 8500, pauseAt + 9500, null, { face: false })
  assert.equal(d.eyePhase, "noface")
  assert.equal(d.wait, "noface")
  assert.equal(d.screen, "paused")
})

test("カメラの状態: off・starting・running 以外は捨てる。どの画面の状態でも受け取り、送信中などは wait を出さない", () => {
  const d = cameraDriver({ status: "starting" })
  d.camera("broken")
  d.camera(undefined)
  d.start()
  assert.equal(d.wait, "camera")
  d.camera("off")
  assert.equal(d.wait, null, "off（キー・タップだけ）では出さない")
  d.camera("starting")
  d.run(0, 300, OPEN)
  d.camera("running")
  const bAt = d.openUntil(350, () => d.highlighted === "b")
  d.press(bAt + 10)
  const yesAt = d.openUntil(bAt + 50, () => d.highlighted === CONFIRM_YES)
  d.press(yesAt + 10)
  assert.equal(d.screen, "sending")
  d.camera("starting")
  assert.equal(d.wait, null, "送信中は出さない")
  d.result(yesAt + 100, SAVED)
  assert.equal(d.screen, "done")
  assert.equal(d.wait, null, "完了表示でも出さない")
})

// ---- カメラが途中で止まった（cameraLost） ----
// カメラでスキャン中に、カメラ・Worker が途中で止まった時。キーの時計で黙って進めず、休止にする。
// 再開は、休止中の決定（タップ・キー、またはカメラを取り直したあとの長いまばたき）。
// 画面側は cameraLost を受け取ったあとに camera: off を渡す（時計の持ち主がキーに戻る）。ここではキーの入力源でつなぐ

test("カメラが止まった: スキャン中なら休止にし、cameraLost を出す。キーの時計では進まない", () => {
  const d = driver()
  d.start()
  const bAt = d.runUntil(0, () => d.highlighted === "b")
  d.lost()
  d.camera("off")
  assert.equal(d.screen, "paused")
  assert.equal(d.view.cameraLost, true)
  assert.equal(d.highlighted, null)
  d.run(bAt + 50, bAt + 30000)
  assert.equal(d.screen, "paused", "30 秒たっても休止のまま")
  assert.equal(d.sends.length, 0)
})

test("カメラが止まった: 確認の途中でも休止にし、候補は持ち越さない（送らない）", () => {
  const d = driver()
  const yesAt = atYes(d)
  d.lost()
  assert.equal(d.screen, "paused")
  assert.equal(d.view.pendingKey, null)
  d.run(yesAt + 50, yesAt + 10000)
  assert.equal(d.sends.length, 0)
})

test("カメラが止まった: 休止中のタップ・キーで先頭から再開し、cameraLost は消える", () => {
  const d = driver()
  d.start()
  d.runUntil(0, () => d.highlighted === "b")
  d.lost()
  d.camera("off")
  d.press(10000)
  assert.equal(d.screen, "scanning")
  assert.equal(d.highlighted, "a")
  assert.equal(d.view.cameraLost, false)
})

test("カメラが止まった: カメラを取り直す（starting）と cameraLost は消えるが、休止のまま（長いまばたきか、タップ・キーで再開する）", () => {
  const d = driver()
  d.start()
  d.lost()
  d.camera("off")
  d.camera("starting")
  assert.equal(d.view.cameraLost, false)
  assert.equal(d.screen, "paused")
})

test("カメラが止まった: 送信中に止まっても送信はそのまま。完了表示のあとはスキャンに戻らず休止にする", () => {
  const d = driver()
  const yesAt = sending(d)
  d.lost()
  d.camera("off")
  assert.equal(d.screen, "sending")
  d.result(yesAt + 100, SAVED)
  assert.equal(d.screen, "done")
  d.run(yesAt + 150, yesAt + 4500)
  assert.equal(d.screen, "paused")
  assert.equal(d.view.cameraLost, true)
  assert.equal(d.sends.length, 1)
})

test("カメラが止まった: 介助者が「停止」してから開始し直すと、ふつうにスキャンする", () => {
  const d = driver()
  d.start()
  d.lost()
  d.stop()
  assert.equal(d.screen, "idle")
  assert.equal(d.view.cameraLost, false)
  d.start()
  assert.equal(d.screen, "scanning")
})

test("カメラが止まった: 止まっている時（idle）に届いても何もしない", () => {
  const d = driver()
  d.lost()
  assert.equal(d.screen, "idle")
  d.start()
  assert.equal(d.screen, "scanning")
  assert.equal(d.view.cameraLost, false)
})

// ---- 声（settings.voice）。待ち（voiceHold）を画面側へ見せ、読み始め・読み終わりを受け取る ----
test("声: スキャン中は今の待ち（voiceHold）を見せる。項目なら光っている key、確認なら選んだ key、始めの説明なら key なし", () => {
  const d = driver({ voice: true })
  assert.equal(d.view.voiceHold, null)
  d.start({ intro: true })
  assert.equal(d.highlighted, null)
  assert.deepEqual({ ...d.view.voiceHold, id: 0 }, { id: 0, reason: "intro", key: null })
  d.voiceEnded(d.view.voiceHold.id)
  d.tick(0)
  assert.equal(d.highlighted, "a")
  assert.equal(d.view.voiceHold.reason, "item")
  assert.equal(d.view.voiceHold.key, "a")
  d.voiceEnded(d.view.voiceHold.id)
  d.run(50, 3000)
  d.press(3100)
  assert.equal(d.screen, "confirming")
  assert.equal(d.view.voiceHold.reason, "confirm")
  assert.equal(d.view.voiceHold.key, "b")
})

test("声: 読み終わるまで次の項目へ進まず、上限（maxMs）を過ぎたら進む。読み終わりを返せば、すぐ次へ進める", () => {
  const d = driver({ voice: true })
  d.start()
  d.voiceStarted(d.view.voiceHold.id, 5000)
  d.run(0, 4950)
  assert.equal(d.highlighted, "a")
  d.run(5000, 5050)
  assert.equal(d.highlighted, "b")
  d.voiceStarted(d.view.voiceHold.id, 8000)
  d.run(5100, 7500)
  assert.equal(d.highlighted, "b")
  d.voiceEnded(d.view.voiceHold.id)
  d.tick(7550)
  assert.equal(d.highlighted, "c")
})

test("声: 開始（start）に intro を付けた時だけ、始めの説明を読んでから光らせる。画面が隠れて戻った時・完了のあとは付けない", () => {
  const d = driver({ voice: true })
  d.start({ intro: true })
  assert.equal(d.view.voiceHold.reason, "intro")
  d.suspend()
  d.resume()
  assert.equal(d.highlighted, "a")
  assert.equal(d.view.voiceHold.reason, "item")
})

test("声: 止めている・送信中・完了表示のあいだは、待ちを見せない", () => {
  const d = driver({ voice: true })
  const yesAt = (() => {
    d.start()
    for (let t = 0; d.highlighted !== "b"; t += TICK_MS) {
      if (d.view.voiceHold) d.voiceEnded(d.view.voiceHold.id)
      d.tick(t)
      if (t > 20000) throw new Error("b が光らない")
    }
    return 0
  })()
  assert.equal(yesAt, 0)
  d.stop()
  assert.equal(d.view.voiceHold, null)
})

// ---- 完了表示から先頭へ戻る時、決まった時の読み上げ（announce）を先頭の声で切らない ----
test("完了表示: 決まった時の読み上げが続いている間は、完了の時間（4000ms）を過ぎても先頭へ戻らない。読み終わったら戻る", () => {
  const d = driver({ voice: true })
  const yesAt = sending(d)
  d.result(yesAt + 200, SAVED)
  d.announceStarted(yesAt + 200, 9000)
  d.run(yesAt + 250, yesAt + 6000)
  assert.equal(d.screen, "done", "読んでいる間は先頭を光らせない（先頭の名前の声も出さない）")
  assert.equal(d.view.voiceHold, null)
  d.announceEnded()
  d.tick(yesAt + 6050)
  assert.equal(d.screen, "scanning")
  assert.equal(d.highlighted, "a")
})

test("完了表示: 読み終わりが届かなくても、上限（読み始めから maxMs）で先頭へ戻る", () => {
  const d = driver({ voice: true })
  const yesAt = sending(d)
  d.result(yesAt + 200, SAVED)
  d.announceStarted(yesAt + 200, 6000)
  d.run(yesAt + 250, yesAt + 6150)
  assert.equal(d.screen, "done")
  d.tick(yesAt + 6200)
  assert.equal(d.screen, "scanning")
})

test("完了表示: 読み上げが早く終わった時は、今までどおり 4000ms で戻る。次の完了表示に前の読み上げの待ちを持ち越さない", () => {
  const d = driver({ voice: true })
  const yesAt = sending(d)
  d.result(yesAt + 200, SAVED)
  d.announceStarted(yesAt + 200, 3000)
  d.announceEnded()
  d.run(yesAt + 250, yesAt + 4150)
  assert.equal(d.screen, "done")
  d.tick(yesAt + 4200)
  assert.equal(d.screen, "scanning")

  // 読み終わりが届かないまま止めた・戻った読み上げの待ちは、次へ持ち越さない
  const e = driver()
  const eYes = sending(e)
  e.result(eYes + 200, SAVED)
  e.announceStarted(eYes + 200, 60000)
  e.stop()
  const again = sending(e, eYes + 1000)
  e.result(again + 200, SAVED)
  e.run(again + 250, again + 4200)
  assert.equal(e.screen, "scanning")
})

// カテゴリ → 項目の 2 段（sequencer に category_sequencer を渡す）。送信・確認・完了の決まりは今と同じ
const CATEGORIES = [
  { key: "category:body", items: [{ key: "a" }, { key: "b" }, { key: "back:body", kind: "back" }, { key: "pause:body", kind: "pause" }] },
  { key: "category:drink", items: [{ key: "c" }, { key: "back:drink", kind: "back" }, { key: "pause:drink", kind: "pause" }] },
  { key: "pause", kind: "pause" }
]

function categoryDriver(options = {}) {
  return driver({ items: CATEGORIES, sequencer: categorySequencer, ...options })
}

test("2 段: 開始するとカテゴリの段の先頭が光り、カテゴリを押すと確認なしでそのカテゴリの項目が光る", () => {
  const d = categoryDriver()
  d.start()
  d.tick(0)
  assert.equal(d.highlighted, "category:body")
  const generation = d.view.generation
  d.press(100)
  assert.equal(d.screen, "scanning")
  assert.equal(d.highlighted, "a")
  assert.ok(d.view.generation > generation, "段が変わると画面の世代が進む")
  assert.equal(d.sends.length, 0)
})

test("2 段: 項目を選ぶと今と同じ確認・送信になり、送るのは項目の key と送信ID だけ", () => {
  const d = categoryDriver()
  d.start()
  d.tick(0)
  d.press(100)
  const bAt = d.runUntil(150, () => d.highlighted === "b")
  d.press(bAt + 100)
  assert.equal(d.screen, "confirming")
  assert.equal(d.view.pendingKey, "b")
  const yesAt = d.runUntil(bAt + 150, () => d.highlighted === CONFIRM_YES)
  d.press(yesAt + 100)
  assert.equal(d.screen, "sending")
  assert.deepEqual(d.sends, [{ type: "send", attempt: 1, flowItemKey: "b", submissionId: "id-1" }])
  d.press(yesAt + 200)
  assert.equal(d.sends.length, 1, "送信中に押しても、もう 1 回は送らない")
})

test("2 段: 「伝えました」の完了表示のあとは、カテゴリの段の先頭へ戻る", () => {
  const d = categoryDriver()
  d.start()
  d.tick(0)
  d.press(100)
  d.run(150, 1000)
  assert.equal(d.highlighted, "a")
  d.press(1000)
  assert.equal(d.screen, "confirming")
  const yesAt = d.runUntil(1050, () => d.highlighted === CONFIRM_YES)
  d.press(yesAt + 100)
  d.result(yesAt + 200, SAVED)
  assert.equal(d.screen, "done")
  d.runUntil(yesAt + 250, () => d.screen === "scanning")
  assert.equal(d.highlighted, "category:body")
})

test("2 段: 項目の段で画面が隠れて戻ると、カテゴリの段の先頭から", () => {
  const d = categoryDriver()
  d.start()
  d.tick(0)
  d.press(100)
  assert.equal(d.highlighted, "a")
  d.suspend()
  d.resume()
  d.tick(200)
  assert.equal(d.highlighted, "category:body")
})

test("2 段: 項目の段でカメラが止まると、その段のまま休止になる。戻ると項目の段の先頭から", () => {
  const d = categoryDriver()
  d.start()
  d.tick(0)
  d.press(100)
  d.runUntil(150, () => d.highlighted === "b")
  d.lost()
  assert.equal(d.screen, "paused")
  assert.equal(d.view.cameraLost, true)
  d.press(5000)
  assert.equal(d.screen, "scanning")
  assert.equal(d.highlighted, "a")
})

test("2 段: カテゴリの名前の読み終わりを返したら、上限まで待たずに、光る時間（3000ms）のあと次のカテゴリへ進む", () => {
  const d = categoryDriver({ voice: true })
  d.start()
  d.voiceEnded(d.view.voiceHold.id)
  assert.equal(d.view.voiceHold, null)
  d.run(0, 3050)
  assert.equal(d.highlighted, "category:drink")
})

test("2 段: 声の待ちは、カテゴリの段ではカテゴリの key、項目の段の先頭では項目の key を読む（待ちの id は変わる）", () => {
  const d = categoryDriver({ voice: true })
  d.start()
  const first = d.view.voiceHold
  assert.deepEqual({ reason: first.reason, key: first.key }, { reason: "item", key: "category:body" })
  d.voiceEnded(first.id)
  d.tick(0)
  d.press(100)
  const next = d.view.voiceHold
  assert.deepEqual({ reason: next.reason, key: next.key }, { reason: "item", key: "a" })
  assert.notEqual(next.id, first.id)
})
