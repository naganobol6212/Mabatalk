// カテゴリ → 項目の 2 段の順送り（category_sequencer）。
// 前半は順送りだけ、後半は blink_switch（まばたき判定）と公開されている入口だけでつなぐ
// （blink_scan_integration.test.mjs と同じつなぎ方・同じ順番）。
import { test } from "node:test"
import assert from "node:assert/strict"
import { DEFAULTS } from "../../app/javascript/blink/config.js"
import { createBlinkSwitch, stepBlinkSwitch } from "../../app/javascript/blink/blink_switch.js"
import { CONFIRM_NO, CONFIRM_YES } from "../../app/javascript/blink/scan_sequencer.js"
import {
  highlightedKey,
  pauseScan,
  scanStage,
  startScan,
  stepScan
} from "../../app/javascript/blink/category_sequencer.js"

const SETTINGS = { ...DEFAULTS, closeThreshold: 0.6, openThreshold: 0.25 }
const VOICE = { ...SETTINGS, voice: true }
const CATEGORIES = [
  {
    key: "category:body",
    items: [{ key: "pain" }, { key: "hard" }, { key: "back:body", kind: "back" }, { key: "pause:body", kind: "pause" }]
  },
  {
    key: "category:drink",
    items: [{ key: "water" }, { key: "back:drink", kind: "back" }, { key: "pause:drink", kind: "pause" }]
  },
  { key: "pause", kind: "pause" }
]
const FIRST_MS = SETTINGS.stepMs * SETTINGS.firstStepRatio

// 目を開けたまま、tick だけで進める（eyePhase は open）
function seq(settings = SETTINGS, options = {}) {
  let state = startScan(CATEGORIES, settings, options).state
  const events = []
  let now = 0
  const d = {
    get state() { return state },
    get highlighted() { return highlightedKey(state) },
    get stage() { return scanStage(state).stage },
    get categoryKey() { return scanStage(state).categoryKey },
    events,
    step(input) {
      const stepped = stepScan(state, input, settings)
      state = stepped.state
      events.push(...stepped.events)
      return stepped
    },
    tick(ms = 50) {
      now += ms
      return d.step({ type: "tick", now, eyePhase: "open" })
    },
    select(key = d.highlighted) { return d.step({ type: "select", now, key }) },
    until(condition) {
      for (let i = 0; i < 2000; i++) {
        if (condition()) return
        d.tick()
      }
      throw new Error("条件が成り立たない")
    }
  }
  d.tick(0)
  return d
}

test("始めはカテゴリの段で、カテゴリと「休止」を順に光らせる（カテゴリの中身は光らせない）", () => {
  const d = seq()
  assert.equal(d.stage, "category")
  assert.equal(d.highlighted, "category:body")
  d.until(() => d.highlighted !== "category:body")
  assert.equal(d.highlighted, "category:drink")
  d.until(() => d.highlighted !== "category:drink")
  assert.equal(d.highlighted, "pause")
  d.until(() => d.highlighted !== "pause")
  assert.equal(d.highlighted, "category:body")
})

test("カテゴリを選ぶと、確認なしで、そのカテゴリの項目の段の先頭が光る。世代が進む", () => {
  const d = seq()
  d.until(() => d.highlighted === "category:drink")
  const generation = d.state.generation
  const { events } = d.select()
  assert.equal(d.stage, "item")
  assert.equal(d.categoryKey, "category:drink")
  assert.equal(d.state.mode, "scanning")
  assert.equal(d.highlighted, "water")
  assert.ok(d.state.generation > generation)
  assert.deepEqual(events, [
    { type: "stageChanged", stage: "item", categoryKey: "category:drink" },
    { type: "highlight", key: "water" }
  ])
  assert.equal(d.events.filter((event) => event.type === "confirmStarted").length, 0)
})

test("項目の段では、そのカテゴリの項目・「カテゴリへ戻る」・「休止」だけが順に光る", () => {
  const d = seq()
  d.select("category:body")
  const seen = [d.highlighted]
  for (let i = 0; i < 3; i++) {
    const before = d.highlighted
    d.until(() => d.highlighted !== before)
    seen.push(d.highlighted)
  }
  assert.deepEqual(seen, ["pain", "hard", "back:body", "pause:body"])
})

test("「カテゴリへ戻る」を選ぶと、確認なしで、カテゴリの段の先頭へ戻る。世代が進む", () => {
  const d = seq()
  d.select("category:body")
  d.until(() => d.highlighted === "back:body")
  const generation = d.state.generation
  d.select()
  assert.equal(d.stage, "category")
  assert.equal(d.categoryKey, null)
  assert.equal(d.highlighted, "category:body")
  assert.ok(d.state.generation > generation)
  assert.equal(d.events.filter((event) => event.type === "confirmStarted").length, 0)
})

test("項目を選ぶと今と同じ確認に入り、「はい」で確定する（確定する key は項目）", () => {
  const d = seq()
  d.select("category:body")
  d.until(() => d.highlighted === "hard")
  d.select()
  assert.equal(d.state.mode, "confirming")
  assert.equal(d.state.pendingKey, "hard")
  d.until(() => d.highlighted === CONFIRM_YES)
  d.select()
  assert.equal(d.state.mode, "finished")
  assert.deepEqual(d.events.at(-1), { type: "confirmed", key: "hard" })
})

test("確認の「いいえ」・時間切れは、項目の段の先頭へ戻る（カテゴリの段へは戻らない）", () => {
  const d = seq()
  d.select("category:body")
  d.until(() => d.highlighted === "hard")
  d.select()
  d.until(() => d.highlighted === CONFIRM_NO)
  d.select()
  assert.equal(d.stage, "item")
  assert.equal(d.highlighted, "pain")
  d.select()
  d.until(() => d.state.mode === "scanning")
  assert.equal(d.stage, "item")
  assert.equal(d.highlighted, "pain")
})

test("項目の段の「休止」は今と同じ休止になり、戻ると項目の段の先頭から", () => {
  const d = seq()
  d.select("category:body")
  d.until(() => d.highlighted === "pause:body")
  d.select()
  assert.equal(d.state.mode, "paused")
  d.select("anything")
  assert.equal(d.state.mode, "scanning")
  assert.equal(d.stage, "item")
  assert.equal(d.highlighted, "pain")
})

test("カテゴリの段でも、3 周何も選ばなければ休止になる", () => {
  const d = seq()
  d.until(() => d.state.mode === "paused")
  assert.equal(d.stage, "category")
  assert.deepEqual(d.events.at(-1), { type: "paused", reason: "idle" })
})

test("項目の段でも、3 周何も選ばなければ休止になる", () => {
  const d = seq()
  d.select("category:drink")
  d.until(() => d.state.mode === "paused")
  assert.equal(d.stage, "item")
})

test("pauseScan（カメラが止まった時）は、今の段のまま休止にする", () => {
  const d = seq()
  d.select("category:drink")
  const generation = d.state.generation
  const paused = pauseScan(d.state)
  assert.equal(paused.mode, "paused")
  assert.equal(scanStage(paused).stage, "item")
  assert.ok(paused.generation > generation)
  assert.equal(pauseScan(paused), paused)
})

test("段を変えるのは、光らせている時の選択だけ。確認中・休止中に別の段の key が届いても段は変わらない", () => {
  const d = seq()
  d.select("category:body")
  d.tick()
  d.select("pain")
  assert.equal(d.state.mode, "confirming")
  d.select("back:body")
  assert.equal(d.state.mode, "confirming")
  assert.equal(d.stage, "item")
  // 項目の段で、カテゴリの key が届いても何もしない（前の段で撮った結果など）
  d.until(() => d.state.mode === "scanning")
  d.select("category:drink")
  assert.equal(d.stage, "item")
  assert.equal(d.categoryKey, "category:body")
})

test("段が変わった直後は、開眼の tick を 1 回見るまで決定を受け付けない（まばたきの安定待ちの間に届いたタップ・キーで選ばない）", () => {
  const d = seq()
  d.select("category:body")
  // まばたきの安定待ちの間（eyePhase が open でない tick）は、まだ受け付けない
  d.step({ type: "tick", now: 100, eyePhase: "refractory" })
  d.select("pain")
  assert.equal(d.state.mode, "scanning")
  assert.equal(d.highlighted, "pain")
  // 開眼を 1 回見たら受け付ける
  d.step({ type: "tick", now: 150, eyePhase: "open" })
  d.select("pain")
  assert.equal(d.state.mode, "confirming")
  assert.equal(d.state.pendingKey, "pain")
})

test("「カテゴリへ戻る」の直後も、開眼の tick を 1 回見るまで、先頭のカテゴリを選ばない", () => {
  const d = seq()
  d.select("category:body")
  d.until(() => d.highlighted === "back:body")
  d.select()
  assert.equal(d.stage, "category")
  d.select("category:body")
  assert.equal(d.stage, "category")
  d.tick()
  d.select("category:body")
  assert.equal(d.stage, "item")
})

test("始めの説明（intro）のあいだは、カテゴリを選んでも段は変わらない", () => {
  const d = seq(VOICE, { intro: true })
  assert.equal(d.highlighted, null)
  d.select("category:body")
  assert.equal(d.stage, "category")
})

test("声の待ち: 段が変わっても待ちの id は前より大きい通し番号で、その id の読み終わりで先へ進む", () => {
  const d = seq(VOICE)
  const first = d.state.hold
  assert.equal(first.reason, "item")
  d.step({ type: "voiceEnded", id: first.id })
  assert.equal(d.state.hold, null)
  d.select("category:body")
  const hold = d.state.hold
  assert.equal(hold.reason, "item")
  assert.ok(hold.id > first.id, "新しい段の先頭の名前も、読み直してもらえる")
  // 前の段の id の読み終わりでは外れない
  d.step({ type: "voiceEnded", id: first.id })
  assert.deepEqual(d.state.hold, hold)
  d.step({ type: "voiceStarted", id: hold.id, maxMs: 1000 })
  assert.equal(d.state.hold.maxMs, 1000)
  d.step({ type: "voiceEnded", id: hold.id })
  assert.equal(d.state.hold, null)
})

test("声の待ち: カテゴリの名前を読み終わるまで、次のカテゴリへ進まない", () => {
  const d = seq(VOICE)
  for (let t = 0; t < FIRST_MS + 1000; t += 50) d.tick()
  assert.equal(d.highlighted, "category:body")
  d.step({ type: "voiceEnded", id: d.state.hold.id })
  d.tick()
  assert.equal(d.highlighted, "category:drink")
})

test("空・中身の無いカテゴリ・key の重なりがあれば始めない", () => {
  assert.deepEqual(startScan([], SETTINGS), { ok: false, error: "emptyItems" })
  assert.deepEqual(startScan([{ key: "category:x", items: [] }], SETTINGS), { ok: false, error: "invalidItems" })
  assert.deepEqual(
    startScan([{ key: "category:x", items: [{ key: "a" }] }, { key: "category:x", items: [{ key: "b" }] }], SETTINGS),
    { ok: false, error: "invalidItems" }
  )
})

// ここから blink_switch とつなぐ
const OPEN = 0.05
const CLOSED = 0.9
const FACE = { x: 0.5, y: 0.5, size: 0.3 }
const FRAME_MS = 50

function driver() {
  let blink = createBlinkSwitch()
  let scan = startScan(CATEGORIES, SETTINGS).state
  let frameSeq = 0
  const events = []
  const d = {
    events,
    get phase() { return blink.phase },
    get mode() { return scan.mode },
    get stage() { return scanStage(scan).stage },
    get highlighted() { return highlightedKey(scan) },
    capture(now, score) {
      return {
        capturedAt: now,
        seq: frameSeq++,
        generation: scan.generation,
        highlightedKey: highlightedKey(scan),
        faceDetected: true,
        leftScore: score,
        rightScore: score,
        face: FACE
      }
    },
    frame(now, score) {
      d.deliver(d.capture(now, score), now)
    },
    // タップ・キーの決定（今光っている所）
    press(now) {
      const selected = stepScan(scan, { type: "select", now, key: highlightedKey(scan) }, SETTINGS)
      scan = selected.state
      events.push(...selected.events)
    },
    deliver(frame, now) {
      const judged = stepBlinkSwitch(blink, { type: "frame", now, currentGeneration: scan.generation, frame }, SETTINGS)
      blink = judged.state
      events.push(...judged.events)
      for (const event of judged.events) {
        if (event.type !== "select") continue
        const selected = stepScan(scan, { type: "select", now, key: event.key }, SETTINGS)
        scan = selected.state
        events.push(...selected.events)
      }
      const ticked = stepScan(scan, { type: "tick", now, eyePhase: blink.phase }, SETTINGS)
      scan = ticked.state
      events.push(...ticked.events)
    },
    run(from, to, score) {
      for (let t = from; t <= to; t += FRAME_MS) d.frame(t, score)
    },
    openUntil(from, condition) {
      for (let t = from; t <= from + 60000; t += FRAME_MS) {
        d.frame(t, OPEN)
        if (condition()) return t
      }
      throw new Error("条件が成り立たないまま 60 秒たった")
    },
    count(type) { return events.filter((e) => e.type === type).length }
  }
  return d
}

// 先頭の「体調」を長いまばたきで選ぶ（閉じて 800ms → 開けた所で決まる）。項目の段に切り替わった時刻を返す
function selectBodyByBlink(d) {
  d.run(0, 300, OPEN)
  assert.equal(d.highlighted, "category:body")
  d.run(350, 1150, CLOSED)
  d.frame(1200, OPEN)
  assert.equal(d.stage, "item")
  assert.equal(d.highlighted, "pain")
  return 1200
}

test("つないだ時: カテゴリを長いまばたきで選んだ直後にまた閉じて 5 秒閉じたままでも、項目の段の決定にならず、項目の段も進まない。開けてから選べる", () => {
  const d = driver()
  const at = selectBodyByBlink(d)
  d.run(at + FRAME_MS, at + 5000, CLOSED)
  d.frame(at + 5050, OPEN)
  assert.equal(d.count("select"), 1, "カテゴリを選んだ 1 回だけ")
  assert.equal(d.count("holdReached"), 1, "合図の音も 1 回だけ")
  assert.equal(d.count("confirmStarted"), 0)
  assert.equal(d.highlighted, "pain", "閉じたままでは進まない")
  // 決めた直後の安定待ちが明け、開眼を見てから項目の段の時計が動く。そのあとの長いまばたきは項目の段の決定になる
  assert.equal(d.phase, "open")
  d.run(at + 5100, at + 5400, OPEN)
  d.run(at + 5450, at + 6250, CLOSED)
  d.frame(at + 6300, OPEN)
  assert.equal(d.count("select"), 2)
  assert.deepEqual(events(d, "confirmStarted").at(-1), { type: "confirmStarted", key: "pain" })
})

test("つないだ時: カテゴリの段で閉じていた目は、そのあいだにタップ・キーでカテゴリが決まっても、項目の段の決定にならない", () => {
  const d = driver()
  d.run(0, 300, OPEN)
  d.run(350, 700, CLOSED)
  // 閉じているあいだに、介助者のタップ（今光っているカテゴリの決定）で項目の段へ
  d.press(720)
  assert.equal(d.stage, "item")
  d.run(750, 3000, CLOSED)
  d.frame(3050, OPEN)
  assert.equal(d.count("select"), 0, "目の決定は 1 回も出ない")
  assert.equal(d.count("confirmStarted"), 0)
  assert.equal(d.highlighted, "pain")
})

test("つないだ時: まばたきでカテゴリが決まった直後（安定待ちの間）のタップ・キーは、項目の段の決定にならない。目を開けて安定待ちが明けたあとは選べる", () => {
  const d = driver()
  const at = selectBodyByBlink(d)
  assert.equal(d.phase, "refractory")
  d.press(at + 50)
  assert.equal(d.mode, "scanning")
  assert.equal(d.count("confirmStarted"), 0)
  d.run(at + 50, at + 900, OPEN)
  assert.equal(d.phase, "open")
  assert.equal(d.highlighted, "pain")
  d.press(at + 950)
  assert.equal(d.mode, "confirming")
})

test("つないだ時: まばたきで「カテゴリへ戻る」が決まった直後のタップ・キーは、先頭のカテゴリの決定にならない", () => {
  const d = driver()
  const at = selectBodyByBlink(d)
  const lit = d.openUntil(at + FRAME_MS, () => d.highlighted === "back:body")
  d.run(lit + FRAME_MS, lit + 850, CLOSED)
  d.frame(lit + 900, OPEN)
  assert.equal(d.stage, "category")
  d.press(lit + 950)
  assert.equal(d.stage, "category")
  assert.equal(d.highlighted, "category:body")
})

test("つないだ時: カテゴリの段で撮った閉じた目の結果が、項目の段に移ったあとに届いても捨てる", () => {
  const d = driver()
  d.run(0, 300, OPEN)
  const late = d.capture(320, CLOSED)
  d.press(330)
  assert.equal(d.stage, "item")
  d.deliver(late, 400)
  assert.ok(d.events.some((event) => event.type === "discard" && event.reason === "generation"))
  assert.equal(d.phase, "arming")
})

test("つないだ時: 「カテゴリへ戻る」を長いまばたきで選んだ直後にまた閉じたままでも、カテゴリの決定にならない", () => {
  const d = driver()
  const at = selectBodyByBlink(d)
  const lit = d.openUntil(at + FRAME_MS, () => d.highlighted === "back:body")
  d.run(lit + FRAME_MS, lit + 850, CLOSED)
  d.frame(lit + 900, OPEN)
  assert.equal(d.stage, "category")
  assert.equal(d.highlighted, "category:body")
  d.run(lit + 950, lit + 6000, CLOSED)
  d.frame(lit + 6050, OPEN)
  assert.equal(d.count("select"), 2, "カテゴリと「カテゴリへ戻る」の 2 回だけ")
  assert.equal(d.stage, "category")
  assert.equal(d.highlighted, "category:body", "閉じたままでは進まない")
})

function events(d, type) {
  return d.events.filter((event) => event.type === type)
}
