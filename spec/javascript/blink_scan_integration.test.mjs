// blink_switch（まばたき判定）と scan_sequencer（スキャン順）を、公開されている入口だけでつないだテスト。
// 画面側がつなぐ時と同じ順番で呼ぶ（scan_sequencer.js の先頭に書いた決まり）:
//   結果が届いた時: stepBlinkSwitch（frame）→ 出てきた select を stepScan へ → stepScan の tick
//   届かない時:     stepBlinkSwitch（tick）→ その戻りの phase で stepScan の tick
import { test } from "node:test"
import assert from "node:assert/strict"
import { DEFAULTS } from "../../app/javascript/blink/config.js"
import { createBlinkSwitch, stepBlinkSwitch } from "../../app/javascript/blink/blink_switch.js"
import {
  CONFIRM_NO,
  CONFIRM_YES,
  highlightedKey,
  startScan,
  stepScan
} from "../../app/javascript/blink/scan_sequencer.js"

const SETTINGS = { ...DEFAULTS, closeThreshold: 0.6, openThreshold: 0.25 }
const ITEMS = [{ key: "a" }, { key: "b" }, { key: "c" }, { key: "pause", kind: "pause" }]
const OPEN = 0.05
const BETWEEN = 0.4
const CLOSED = 0.9
const FACE = { x: 0.5, y: 0.5, size: 0.3 }
const FRAME_MS = 50

function driver() {
  let blink = createBlinkSwitch()
  let scan = startScan(ITEMS, SETTINGS).state
  let seq = 0
  const events = []
  const inFlight = []
  const d = {
    events,
    get phase() { return blink.phase },
    get mode() { return scan.mode },
    get highlighted() { return highlightedKey(scan) },
    // 撮影: その時に光っている項目と画面の世代を付けたフレームを作るだけ（判定はまだ進めない）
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
    // 到着: 撮っておいたフレームの結果が now に届いた。
    // stepBlinkSwitch → 出てきた select を stepScan へ → stepScan の tick の順。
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
      d.tickScan(now)
    },
    // フレームが届かない時の tick: 先に stepBlinkSwitch の見張り tick → その戻りの phase で stepScan の tick。
    tick(now) {
      const watched = stepBlinkSwitch(blink, { type: "tick", now, currentGeneration: scan.generation }, SETTINGS)
      blink = watched.state
      events.push(...watched.events)
      d.tickScan(now)
    },
    tickScan(now) {
      const ticked = stepScan(scan, { type: "tick", now, eyePhase: blink.phase }, SETTINGS)
      scan = ticked.state
      events.push(...ticked.events)
    },
    // 撮ってすぐ（latency ミリ秒後に）届く。撮影と到着のあいだに別の入力が無い時の近道。
    frame(capturedAt, score, latency = 0) {
      d.deliver(d.capture(capturedAt, score), capturedAt + latency)
    },
    // 結果がおくれて届く時の 1 コマ: now までに届く結果があれば順に到着、無ければ tick。
    // そのあと score の目を撮り、latency ミリ秒後に届くよう預ける（score を渡さなければ撮らない）。
    beat(now, score, latency = 0) {
      const arrived = inFlight.filter((flying) => flying.arriveAt <= now)
      inFlight.splice(0, arrived.length)
      if (arrived.length === 0) d.tick(now)
      for (const flying of arrived) d.deliver(flying.frame, now)
      if (score !== undefined) inFlight.push({ frame: d.capture(now, score), arriveAt: now + latency })
    },
    run(from, to, score) {
      for (let t = from; t <= to; t += FRAME_MS) d.frame(t, score)
    },
    // 目を開けたまま、条件が成り立つまで 50ms ごとに進める。成り立った時刻を返す。
    openUntil(from, condition) {
      for (let t = from; t <= from + 60000; t += FRAME_MS) {
        d.frame(t, OPEN)
        if (condition()) return t
      }
      throw new Error("条件が成り立たないまま 60 秒たった")
    },
    count(type) { return events.filter((e) => e.type === type).length },
    last(type) { return events.filter((e) => e.type === type).at(-1) }
  }
  return d
}

// 「a」を長いまばたきで選び、確認の「いいえ」が光り始めた時刻を返す。
function confirmingA(d) {
  d.run(0, 300, OPEN)
  assert.equal(d.phase, "open")
  assert.equal(d.highlighted, "a")
  d.run(350, 1150, CLOSED)
  d.frame(1200, OPEN)
  assert.deepEqual(d.last("confirmStarted"), { type: "confirmStarted", key: "a" })
  return d.openUntil(1250, () => d.highlighted === CONFIRM_NO)
}

test("つないだ時: 長いまばたきで項目を選び、「はい」も長いまばたきで選ぶと、その項目が確定する", () => {
  const d = driver()
  const t = confirmingA(d)
  const yesAt = d.openUntil(t + FRAME_MS, () => d.highlighted === CONFIRM_YES)
  d.run(yesAt + 50, yesAt + 850, CLOSED)
  d.frame(yesAt + 900, OPEN)
  assert.deepEqual(d.last("confirmed"), { type: "confirmed", key: "a" })
  assert.equal(d.count("confirmed"), 1)
  assert.equal(d.mode, "finished")
})

test("つないだ時: 確認の期限まで残り 50ms で閉じ、その結果が 10ms おくれて期限の時刻に届いても、「はい」を決定できる", () => {
  const d = driver()
  const t = confirmingA(d)
  // 確認は いいえ→はい を 2 周（8000ms）。t+7950 では 2 周目の「はい」で、残り 50ms
  d.run(t + FRAME_MS, t + 7950, OPEN)
  assert.equal(d.highlighted, CONFIRM_YES)
  // t+7990 に閉じたフレームが、期限ちょうどの t+8000 に届く
  d.frame(t + 7990, CLOSED, 10)
  assert.equal(d.phase, "closing")
  assert.equal(d.mode, "confirming", "閉じた目を受け取った時は、確認の期限を進めない")
  d.run(t + 8040, t + 8790, CLOSED)
  d.frame(t + 8840, OPEN)
  assert.equal(d.count("cancel"), 0)
  assert.equal(d.count("confirmCancelled"), 0)
  assert.deepEqual(d.last("confirmed"), { type: "confirmed", key: "a" })
})

test("つないだ時: 自動休止まで残り 50ms で閉じた長いまばたきは、光っていた項目の決定になる", () => {
  const d = driver()
  d.run(0, 300, OPEN)
  const lastAt = d.openUntil(350, () => d.highlighted === "pause" && d.count("highlight") === 11)
  // 3 周目の最後の項目（2000ms）の残り 50ms まで開けておく
  d.run(lastAt + FRAME_MS, lastAt + 1950, OPEN)
  assert.equal(d.mode, "scanning")
  d.frame(lastAt + 1990, CLOSED, 10)
  d.run(lastAt + 2040, lastAt + 2790, CLOSED)
  d.frame(lastAt + 2840, OPEN)
  assert.equal(d.count("cancel"), 0)
  assert.deepEqual(d.last("select"), { type: "select", key: "pause" })
  assert.deepEqual(d.last("paused"), { type: "paused", reason: "selected" })
})

test("つないだ時: ふつうのまばたき（300ms）では何も選ばれず、スキャンは残り時間から続く", () => {
  const d = driver()
  d.run(0, 300, OPEN)
  d.run(350, 650, CLOSED)
  d.frame(700, OPEN)
  assert.equal(d.count("select"), 0)
  assert.equal(d.mode, "scanning")
  assert.equal(d.highlighted, "a")
  // 「a」の 3000ms は、閉じる前には 1 コマも使っていない（開眼と分かった 300ms の次が、もう閉眼）。
  // 開眼に戻った 700ms から残り 3000ms を数えるので、3700ms で「b」へ移る
  d.run(750, 3650, OPEN)
  assert.equal(d.highlighted, "a")
  d.frame(3700, OPEN)
  assert.equal(d.highlighted, "b")
  assert.equal(d.count("select"), 0)
})

test("つないだ時: 保持時間（800ms）に届いたフレームがもう開眼でも、合図・決定・確認開始が 1 回ずつ順に出る", () => {
  const d = driver()
  d.run(0, 300, OPEN)
  // 350ms から閉じ、1100ms（750ms 目）まで閉眼。次の 1150ms（800ms 目）のフレームは開眼
  d.run(350, 1100, CLOSED)
  assert.equal(d.count("holdReached"), 0)
  d.frame(1150, OPEN)
  const types = ["holdReached", "select", "confirmStarted"]
  assert.deepEqual(d.events.filter((e) => types.includes(e.type)), [
    { type: "holdReached", key: "a" },
    { type: "select", key: "a" },
    { type: "confirmStarted", key: "a" }
  ])
  assert.equal(d.mode, "confirming")
  // そのあと開眼が続いても、同じまばたきからもう 1 回は出ない
  d.run(1200, 1500, OPEN)
  assert.equal(d.count("holdReached"), 1)
  assert.equal(d.count("select"), 1)
  assert.equal(d.count("confirmStarted"), 1)
})

// 50ms ごとに撮った結果が、150 / 200 / 250 / 200ms … とばらついておくれて届く（届く順は撮った順のまま）
const LATENCIES = [150, 200, 250, 200]
const latencyAt = (t) => LATENCIES[(t / FRAME_MS) % LATENCIES.length]

test("つないだ時: 結果が 150〜250ms おくれて届き、そのあいだに光る項目が移っても、長いまばたきは撮った時に光っていた項目の決定になる", () => {
  const d = driver()
  // 300ms に撮った開眼が 550ms に届いて開眼と分かる。「a」は 550ms から 3000ms 光り、3550ms で「b」へ移る。
  // 3450ms（まだ「a」）に目を閉じたが、その結果が届くのは 3650ms（もう「b」）
  for (let t = 0; t <= 3400; t += FRAME_MS) d.beat(t, OPEN, latencyAt(t))
  assert.equal(d.highlighted, "a")
  for (let t = 3450; t <= 3600; t += FRAME_MS) d.beat(t, CLOSED, latencyAt(t))
  assert.equal(d.phase, "open", "閉じた結果は、まだ届いていない")
  assert.equal(d.highlighted, "b")
  d.beat(3650, CLOSED, latencyAt(3650))
  assert.equal(d.phase, "closing")
  // 4250ms まで閉じ（800ms）、4300ms に開ける。その結果は 4550ms に届く
  for (let t = 3700; t <= 4250; t += FRAME_MS) d.beat(t, CLOSED, latencyAt(t))
  for (let t = 4300; t <= 4500; t += FRAME_MS) d.beat(t, OPEN, latencyAt(t))
  assert.equal(d.count("select"), 0)
  d.beat(4550)
  assert.deepEqual(d.last("select"), { type: "select", key: "a" })
  assert.deepEqual(d.last("confirmStarted"), { type: "confirmStarted", key: "a" })
  assert.equal(d.count("select"), 1)
  assert.equal(d.count("cancel"), 0)
})

test("つないだ時: 結果が届く前の tick で確認が時間切れになったら、前の画面で撮った結果はあとから届いても捨てる", () => {
  const d = driver()
  const t = confirmingA(d)
  d.run(t + FRAME_MS, t + 7950, OPEN)
  assert.equal(d.highlighted, CONFIRM_YES)
  // 「はい」が光っている t+7990 に閉じた目を撮ったが、結果が届く前に t+8000 の tick が来る
  const late = d.capture(t + 7990, CLOSED)
  d.tick(t + 8000)
  assert.deepEqual(d.last("confirmCancelled"), { type: "confirmCancelled", reason: "timeout" })
  assert.equal(d.mode, "scanning")
  assert.equal(d.highlighted, "a")
  d.deliver(late, t + 8010)
  assert.deepEqual(d.events.at(-1), { type: "discard", reason: "generation" })
  assert.equal(d.phase, "arming", "画面が変わったので、新しい画面で開眼を確かめ直すまで準備中")
  assert.equal(d.count("confirmed"), 0)
  assert.equal(d.count("select"), 1, "決定は、最初に「a」を選んだ 1 回だけ")
})

// 上の列の続き。前の画面の「はい」に向けて閉じた目が、時間切れのあとも閉じたままの時。
// 決まり（blink_switch）: 画面の世代が変わったら準備中へ戻り、新しい画面で開眼が 300ms 続くまで
// 閉眼の始まりを受け付けず、スキャンの時計も進めない（phase が open ＝ 今の画面で開眼を確かめ済み）。
// これが無いと、新しい画面で最初に届いた閉眼フレームから数え直され、同じ 1 回のまばたきが先頭の「a」の決定になる。
// また、閉じたままの目でスキャンが進み、開けた時にどこまで進んだか分からなくなる。
test("つないだ時: 時間切れで画面が切り替わる前から閉じていた目は、新しい画面の項目の決定にならない", () => {
  const d = driver()
  const t = confirmingA(d)
  d.run(t + FRAME_MS, t + 7950, OPEN)
  const late = d.capture(t + 7990, CLOSED)
  d.tick(t + 8000)
  d.deliver(late, t + 8010)
  d.run(t + 8040, t + 8790, CLOSED)
  d.frame(t + 8840, OPEN)
  assert.equal(d.count("holdReached"), 1, "合図の音も、最初に「a」を選んだ 1 回だけ")
  assert.equal(d.count("select"), 1)
  assert.equal(d.count("confirmStarted"), 1)
  assert.equal(d.mode, "scanning")
})

// 確認の「はい」が光っている時に閉じた目を撮り、その結果が届く前の tick で時間切れになって先頭の「a」へ戻る。
// 戻った時刻（t+8000）を返す。
function timedOutWhileClosing(d) {
  const t = confirmingA(d)
  d.run(t + FRAME_MS, t + 7950, OPEN)
  const late = d.capture(t + 7990, CLOSED)
  d.tick(t + 8000)
  d.deliver(late, t + 8010)
  assert.equal(d.mode, "scanning")
  assert.equal(d.highlighted, "a")
  return t + 8000
}

test("つないだ時: 画面が切り替わる前から閉じていた目を 150ms だけ開けて閉じ直しても、長いまばたきは受け付けない", () => {
  const d = driver()
  const at = timedOutWhileClosing(d)
  d.run(at + 40, at + 790, CLOSED)
  // 開けて（+840〜+990 の 150ms）、もう一度 800ms 閉じて開ける
  d.run(at + 840, at + 990, OPEN)
  d.run(at + 1040, at + 1840, CLOSED)
  d.frame(at + 1890, OPEN)
  assert.equal(d.phase, "arming")
  assert.equal(d.count("holdReached"), 1, "合図の音も、最初に「a」を選んだ 1 回だけ")
  assert.equal(d.count("select"), 1)
  assert.equal(d.mode, "scanning")
  assert.equal(d.highlighted, "a")
})

test("つないだ時: 画面が切り替わる前から閉じていた目を 300ms 開ければ、そのあとの長いまばたきは新しい画面の項目の決定になる", () => {
  const d = driver()
  const at = timedOutWhileClosing(d)
  d.run(at + 40, at + 790, CLOSED)
  // 開けて（+840〜+1140 の 300ms）開眼を確かめ、もう一度 800ms 閉じて開ける
  d.run(at + 840, at + 1140, OPEN)
  assert.equal(d.phase, "open")
  d.run(at + 1190, at + 1990, CLOSED)
  d.frame(at + 2040, OPEN)
  assert.equal(d.count("select"), 2)
  assert.deepEqual(d.last("select"), { type: "select", key: "a" })
  assert.deepEqual(d.last("confirmStarted"), { type: "confirmStarted", key: "a" })
})

const counts = (d, types) => Object.fromEntries(types.map((type) => [type, d.count(type)]))

test("つないだ時: 確認の時間切れをまたいで 5 秒閉じたままでも、先頭の「a」のまま進まない。開けて 300ms で開眼を確かめてから、「a」の 3000ms をまるごと数える", () => {
  const d = driver()
  const at = timedOutWhileClosing(d)
  const types = ["highlight", "select", "holdReached", "rest"]
  const before = counts(d, types)
  d.run(at + 40, at + 5040, CLOSED)
  assert.equal(d.phase, "arming")
  assert.equal(d.highlighted, "a", "閉じている間はスキャンの時計が止まる")
  assert.deepEqual(counts(d, types), before, "光る項目は変わらず、決定・合図・休憩も出ない")
  // 開ける。300ms 続いて開眼になり、そこから「a」の持ち時間 3000ms をまるごと数える
  const openAt = at + 5090
  d.run(openAt, openAt + 250, OPEN)
  assert.equal(d.phase, "arming")
  d.frame(openAt + 300, OPEN)
  assert.equal(d.phase, "open")
  d.run(openAt + 350, openAt + 3250, OPEN)
  assert.equal(d.highlighted, "a", "開けてから 3250ms はまだ「a」")
  d.frame(openAt + 3300, OPEN)
  assert.equal(d.highlighted, "b", "開けてから 3300ms（開眼を確かめて 3000ms）で「b」")
  assert.equal(d.count("select"), before.select)
})

test("つないだ時: 同じ画面で「b」の残り 500ms から 6 秒閉じても「b」のまま（合図 1 回・休憩 1 回・決定 0 回）。開けて 300ms 後から残りの 500ms を数えて「c」へ移る", () => {
  const d = driver()
  d.run(0, 300, OPEN)
  const bAt = d.openUntil(350, () => d.highlighted === "b")
  // 「b」は 2000ms。1500ms 開けて、残り 500ms で閉じる（5 秒で休憩になる）
  d.run(bAt + FRAME_MS, bAt + 1500, OPEN)
  d.run(bAt + 1550, bAt + 7550, CLOSED)
  assert.equal(d.phase, "rest")
  assert.equal(d.highlighted, "b")
  assert.deepEqual(counts(d, ["holdReached", "rest", "select"]), { holdReached: 1, rest: 1, select: 0 })
  const openAt = bAt + 7600
  d.run(openAt, openAt + 250, OPEN)
  assert.equal(d.phase, "arming")
  d.frame(openAt + 300, OPEN)
  assert.equal(d.phase, "open")
  d.run(openAt + 350, openAt + 750, OPEN)
  assert.equal(d.highlighted, "b", "残り時間は保ったまま（数え直さない・減らさない）")
  d.frame(openAt + 800, OPEN)
  assert.equal(d.highlighted, "c")
  assert.equal(d.count("select"), 0)
})

test("つないだ時: 「b」が光っている時のよそ見（閉じしきい値を 1 フレームだけ超え、しきい値のあいだが 2 秒続いて正面へ）では、確認に入らない。「b」のまま止まり、開眼 300ms のあと残り時間から続く", () => {
  const d = driver()
  d.run(0, 300, OPEN)
  const bAt = d.openUntil(350, () => d.highlighted === "b")
  // 「b」は 2000ms。450ms 開けて、残り 1550ms のところでよそ見を始める
  d.run(bAt + FRAME_MS, bAt + 450, OPEN)
  d.frame(bAt + 500, CLOSED)
  assert.equal(d.phase, "closing")
  // しきい値のあいだが 250ms（> 240ms）になった bAt+750 で取り消し、準備中へ
  d.run(bAt + 550, bAt + 700, BETWEEN)
  assert.equal(d.phase, "closing")
  d.frame(bAt + 750, BETWEEN)
  assert.equal(d.phase, "arming")
  assert.deepEqual(d.last("cancel"), { type: "cancel", reason: "shallow", key: "b" })
  d.run(bAt + 800, bAt + 2500, BETWEEN)
  assert.equal(d.highlighted, "b", "よそ見のあいだは時計が止まる")
  // 正面に戻る。開眼 300ms（bAt+2850）で開眼に戻り、そこから残りの 1550ms を数える
  d.run(bAt + 2550, bAt + 2800, OPEN)
  assert.equal(d.phase, "arming")
  d.frame(bAt + 2850, OPEN)
  assert.equal(d.phase, "open")
  d.run(bAt + 2900, bAt + 4350, OPEN)
  assert.equal(d.highlighted, "b", "残り時間は保ったまま（数え直さない・減らさない）")
  d.frame(bAt + 4400, OPEN)
  assert.equal(d.highlighted, "c")
  assert.equal(d.mode, "scanning")
  assert.deepEqual(counts(d, ["holdReached", "select", "confirmStarted"]), { holdReached: 0, select: 0, confirmStarted: 0 })
})

test("つないだ時: 自動休止に切り替わる前から閉じていた目は、閉じたままでも休止を解かない。開けて 300ms たってからの長いまばたきで戻る", () => {
  const d = driver()
  d.run(0, 300, OPEN)
  const lastAt = d.openUntil(350, () => d.highlighted === "pause" && d.count("highlight") === 11)
  d.run(lastAt + FRAME_MS, lastAt + 1950, OPEN)
  // 3 周目の最後の項目の残り 50ms で閉じた目を撮ったが、結果が届く前の tick で自動休止になる
  const late = d.capture(lastAt + 1990, CLOSED)
  d.tick(lastAt + 2000)
  assert.deepEqual(d.last("paused"), { type: "paused", reason: "idle" })
  d.deliver(late, lastAt + 2010)
  d.run(lastAt + 2040, lastAt + 8040, CLOSED)
  assert.equal(d.phase, "arming")
  assert.equal(d.mode, "paused")
  assert.equal(d.count("holdReached"), 0)
  assert.equal(d.count("resumed"), 0)
  // 開けて 300ms で開眼を確かめ、長いまばたきで戻る
  const openAt = lastAt + 8090
  d.run(openAt, openAt + 300, OPEN)
  assert.equal(d.phase, "open")
  d.run(openAt + 350, openAt + 1150, CLOSED)
  d.frame(openAt + 1200, OPEN)
  assert.equal(d.count("resumed"), 1)
  assert.equal(d.mode, "scanning")
  assert.equal(d.highlighted, "a")
})

test("つないだ時: 結果が 150〜250ms おくれて届く時、目を開けたままの確認の時間切れのあと、先頭の「a」は開眼 300ms を確かめてから 3000ms 光る", () => {
  const d = driver()
  const t = confirmingA(d)
  let timeoutAt = null
  let openAt = null
  let bAt = null
  for (let now = t + FRAME_MS; bAt === null && now <= t + 20000; now += FRAME_MS) {
    d.beat(now, OPEN, latencyAt(now))
    if (timeoutAt === null && d.count("confirmCancelled") === 1) timeoutAt = now
    // 時間切れの tick の時点では、まだ前の画面の開眼のまま。次の入力で世代の変わり目を知って準備中へ移る
    if (timeoutAt !== null && now > timeoutAt && openAt === null && d.phase === "open") openAt = now
    if (timeoutAt !== null && d.highlighted === "b") bAt = now
  }
  assert.deepEqual(d.last("confirmCancelled"), { type: "confirmCancelled", reason: "timeout" })
  // 時間切れのあと、新しい画面で撮った開眼が届き、300ms 続いて開眼になる（届くまでの遅れ 150〜250ms ぶん後ろへずれる）
  assert.ok(openAt - timeoutAt >= 150 + 300, `時間切れから開眼まで ${openAt - timeoutAt}ms`)
  assert.equal(bAt - openAt, 3000, "開眼を確かめてから「a」の 3000ms をまるごと数える")
  // 上限: 遅れ 250 + 開眼の確認 300 + 「a」3000 + 1 コマ 50 = 3600ms
  assert.ok(bAt - timeoutAt <= 3600, `時間切れから「b」まで ${bAt - timeoutAt}ms`)
  assert.equal(d.count("select"), 1, "決定は、最初に「a」を選んだ 1 回だけ")
})

test("つないだ時: フレームが届かなくなって 500ms たつと準備中へ戻ってスキャンが止まり、開眼を確かめ直すと残り時間から再開する", () => {
  const d = driver()
  d.run(0, 300, OPEN)
  assert.equal(d.phase, "open")
  // 300ms を最後にフレームが届かない。見張りの tick だけが 50ms ごとに来る
  for (let t = 350; t <= 750; t += FRAME_MS) d.tick(t)
  d.tick(799)
  assert.equal(d.phase, "open", "最後に届いてから 499ms は、まだ開眼のまま")
  d.tick(800)
  assert.equal(d.phase, "arming", "500ms ちょうどで準備中へ戻る")
  // 「a」は 300ms から 3000ms 光る予定だった。止まっていなければ 3300ms で「b」へ移る
  for (let t = 850; t <= 4000; t += FRAME_MS) d.tick(t)
  assert.equal(d.phase, "arming")
  assert.equal(d.highlighted, "a", "準備中はスキャンの時計が止まる")
  assert.equal(d.count("highlight"), 0)
  // フレームが戻る。開眼を 300ms 続けて見て（4350ms）から、時計がまた進む
  d.run(4050, 4350, OPEN)
  assert.equal(d.phase, "open")
  // 止まるまでに 499ms 使ったので、残りは 2501ms。4350 + 2501 = 6851ms で「b」へ移る
  d.run(4400, 6850, OPEN)
  assert.equal(d.highlighted, "a")
  d.frame(6900, OPEN)
  assert.equal(d.highlighted, "b")
})
