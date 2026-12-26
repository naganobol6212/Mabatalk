import { test } from "node:test"
import assert from "node:assert/strict"
import { DEFAULTS } from "../../app/javascript/blink/config.js"
import { createBlinkSwitch, stepBlinkSwitch } from "../../app/javascript/blink/blink_switch.js"

const SETTINGS = { ...DEFAULTS, closeThreshold: 0.6, openThreshold: 0.25 }
const OPEN = 0.05
const BETWEEN = 0.4
const CLOSED = 0.9
const FACE = { x: 0.5, y: 0.5, size: 0.3 }
const FRAME_MS = 50

// テスト用の運転席。フレームを時刻つきで流し、出てきたイベントをためる。
function driver(settings = SETTINGS) {
  let state = createBlinkSwitch()
  let seq = 0
  const events = []
  const apply = (input) => {
    const result = stepBlinkSwitch(state, input, settings)
    state = result.state
    events.push(...result.events)
    return result.events
  }
  const d = {
    events,
    get phase() { return state.phase },
    get state() { return state },
    feed(capturedAt, score, options = {}) {
      const { latency = 0, currentGeneration = 0, ...frame } = options
      return apply({
        type: "frame",
        now: capturedAt + latency,
        currentGeneration,
        frame: {
          capturedAt,
          seq: seq++,
          generation: 0,
          highlightedKey: "A",
          faceDetected: true,
          leftScore: score,
          rightScore: score,
          face: FACE,
          ...frame
        }
      })
    },
    run(from, to, score, options = {}) {
      for (let t = from; t <= to; t += FRAME_MS) d.feed(t, score, options)
    },
    tick(now, currentGeneration = 0) {
      return apply({ type: "tick", now, currentGeneration })
    },
    count(type) { return events.filter((e) => e.type === type).length },
    last(type) { return events.filter((e) => e.type === type).at(-1) }
  }
  return d
}

// 0〜300ms 目を開けて「開眼」になったところから始める。目を閉じるのは 350ms から。
function opened(settings = SETTINGS) {
  const d = driver(settings)
  d.run(0, 300, OPEN)
  assert.equal(d.phase, "open")
  return d
}

test("最初は顔なし。顔が映ると準備中になり、開いた目が 300ms 続いて初めて開眼になる", () => {
  const d = driver()
  assert.equal(d.phase, "noface")
  d.feed(0, OPEN)
  assert.equal(d.phase, "arming")
  d.run(50, 250, OPEN)
  assert.equal(d.phase, "arming")
  d.feed(300, OPEN)
  assert.equal(d.phase, "open")
})

test("準備中に目を閉じると、開眼の確認は数え直しになる", () => {
  const d = driver()
  d.run(0, 200, OPEN)
  d.feed(250, CLOSED)
  d.run(300, 550, OPEN)
  assert.equal(d.phase, "arming")
  d.feed(600, OPEN)
  assert.equal(d.phase, "open")
})

test("準備中にフレームが 250ms を超えて途切れたら、開眼の確認は数え直しになる", () => {
  const d = driver()
  d.run(0, 50, OPEN)
  d.feed(350, OPEN)
  assert.equal(d.phase, "arming", "途切れた間も開いていたとはみなさない")
  d.run(400, 600, OPEN)
  assert.equal(d.phase, "arming")
  d.feed(650, OPEN)
  assert.equal(d.phase, "open")
})

test("300ms のまばたきでは決定しない（候補を捨てて開眼に戻る）", () => {
  const d = opened()
  d.run(350, 650, CLOSED)
  assert.equal(d.phase, "closing")
  d.feed(700, OPEN)
  assert.equal(d.phase, "open")
  assert.equal(d.count("holdReached"), 0)
  assert.equal(d.count("select"), 0)
  assert.deepEqual(d.last("cancel"), { type: "cancel", reason: "shortBlink", key: "A" })
})

test("800ms 閉じ続けた時点で holdReached、目を開いた瞬間に select を1回だけ出す", () => {
  const d = opened()
  d.run(350, 1100, CLOSED)
  assert.equal(d.count("holdReached"), 0, "750ms ではまだ")
  d.feed(1150, CLOSED)
  assert.deepEqual(d.last("holdReached"), { type: "holdReached", key: "A" })
  assert.equal(d.phase, "ready")
  d.run(1200, 1500, CLOSED)
  assert.equal(d.count("select"), 0, "閉じている間は決定しない")
  d.feed(1550, OPEN)
  assert.deepEqual(d.last("select"), { type: "select", key: "A" })
  assert.equal(d.phase, "refractory")
  d.run(1600, 3000, OPEN)
  assert.equal(d.count("select"), 1)
  assert.equal(d.count("holdReached"), 1)
})

test("閉じてからちょうど 800ms のフレームで開いていたら、holdReached と select を1回ずつ出す", () => {
  const d = opened()
  d.run(350, 1100, CLOSED)
  assert.equal(d.count("holdReached"), 0, "最後の閉眼フレームは 750ms の時点")
  const events = d.feed(1150, OPEN)
  assert.deepEqual(events, [{ type: "holdReached", key: "A" }, { type: "select", key: "A" }])
  assert.equal(d.phase, "refractory")
  d.run(1200, 2500, OPEN)
  assert.equal(d.count("holdReached"), 1)
  assert.equal(d.count("select"), 1)
  assert.equal(d.count("cancel"), 0)
})

test("閉じてから 799ms で開いたら、保持時間の前なので決定しない", () => {
  const d = opened()
  d.run(350, 1100, CLOSED)
  d.feed(1149, OPEN)
  assert.equal(d.phase, "open")
  assert.equal(d.count("holdReached"), 0)
  assert.equal(d.count("select"), 0)
  assert.deepEqual(d.last("cancel"), { type: "cancel", reason: "shortBlink", key: "A" })
})

test("しきい値のあいだのスコアでは閉眼を始めない", () => {
  const d = opened()
  d.run(350, 1500, BETWEEN)
  assert.equal(d.phase, "open")
  assert.equal(d.count("holdReached"), 0)
})

// ---- 保持の深さ（閉眼中に、しきい値のあいだにいた時間の合計） ----
// 保持時間に届く前に、しきい値のあいだにいた時間が 保持時間 × holdShallowRatio（800ms なら 240ms）を超えたら、
// 長いまばたきとして数えず、準備中へ戻す（よそ見でスコアが上がっただけのものを決定にしない）。

test("閉じ始めのあと、しきい値のあいだが合計 240ms（保持 800ms の 30%）を超えたら、長いまばたきにしない。準備中へ戻り、理由は shallow", () => {
  const d = opened()
  d.feed(350, CLOSED)
  d.run(400, 550, BETWEEN) // 4 フレーム = 200ms
  assert.equal(d.phase, "closing", "200ms までは閉眼中のまま")
  d.feed(600, BETWEEN) // 250ms
  assert.equal(d.phase, "arming")
  assert.deepEqual(d.last("cancel"), { type: "cancel", reason: "shallow", key: "A" })
  d.run(650, 3000, BETWEEN)
  d.run(3050, 4000, OPEN)
  assert.equal(d.count("holdReached"), 0)
  assert.equal(d.count("select"), 0)
})

test("浅い時間が合計 200ms なら、長いまばたきとして数える（合図 1 回・開けて決定）", () => {
  const d = opened()
  d.run(350, 500, CLOSED)
  d.run(550, 700, BETWEEN) // 200ms
  d.run(750, 1150, CLOSED)
  assert.equal(d.phase, "ready")
  assert.equal(d.count("holdReached"), 1)
  d.feed(1200, OPEN)
  assert.equal(d.count("select"), 1)
})

test("浅い時間は、続いていなくても合計で数える（100ms ずつ 3 回目で取り消し）", () => {
  const d = opened()
  d.feed(350, CLOSED)
  d.run(400, 450, BETWEEN) // 100ms
  d.feed(500, CLOSED)
  d.run(550, 600, BETWEEN) // 200ms
  d.feed(650, CLOSED)
  assert.equal(d.phase, "closing")
  d.feed(700, BETWEEN) // 250ms
  assert.equal(d.phase, "arming")
  assert.equal(d.last("cancel").reason, "shallow")
})

test("浅い時間の上限ちょうど（240ms）は通し、241ms で取り消す", () => {
  const exact = opened()
  exact.feed(350, CLOSED)
  for (const t of [410, 470, 530, 590]) exact.feed(t, BETWEEN) // 60ms × 4 = 240ms
  assert.equal(exact.phase, "closing")
  const over = opened()
  over.feed(350, CLOSED)
  for (const t of [410, 470, 530, 591]) over.feed(t, BETWEEN) // 241ms
  assert.equal(over.phase, "arming")
  assert.equal(over.last("cancel").reason, "shallow")
})

test("浅い保持で取り消したあとは、しきい値のあいだのままでは開眼に戻らない。開眼が 300ms 続いてから戻る", () => {
  const d = opened()
  d.feed(350, CLOSED)
  d.run(400, 2000, BETWEEN)
  assert.equal(d.phase, "arming")
  d.run(2050, 2300, OPEN)
  assert.equal(d.phase, "arming", "開眼 250ms では、まだ準備中")
  d.feed(2350, OPEN)
  assert.equal(d.phase, "open")
})

test("浅い保持で取り消したあと、深く閉じ直しても、開眼を確かめるまでは閉じ始めにならない", () => {
  const d = opened()
  d.feed(350, CLOSED)
  d.run(400, 600, BETWEEN)
  assert.equal(d.phase, "arming")
  d.run(650, 2000, CLOSED)
  assert.equal(d.phase, "arming")
  d.run(2050, 2400, OPEN)
  assert.equal(d.count("holdReached"), 0)
  assert.equal(d.count("select"), 0)
})

test("決定待ち（保持時間に届いたあと）では、しきい値のあいだへ戻っても取り消さない。開きしきい値以下になって決定", () => {
  const d = opened()
  d.run(350, 1150, CLOSED)
  assert.equal(d.phase, "ready")
  d.run(1200, 1700, BETWEEN)
  assert.equal(d.phase, "ready")
  assert.equal(d.count("select"), 0)
  d.feed(1750, SETTINGS.openThreshold)
  assert.equal(d.count("select"), 1)
})

test("保持時間を 2000ms にすると、浅くてよい時間も同じ割合で 600ms になる", () => {
  const d = opened({ ...SETTINGS, holdMs: 2000 })
  d.feed(350, CLOSED)
  d.run(400, 950, BETWEEN) // 600ms
  assert.equal(d.phase, "closing")
  d.feed(1000, BETWEEN) // 650ms
  assert.equal(d.phase, "arming")
})

test("ふつうのまばたき（閉じ 150ms → あいだ 1 フレーム → 開眼）は、今までどおり shortBlink で開眼に戻る", () => {
  const d = opened()
  d.run(350, 500, CLOSED)
  d.feed(550, BETWEEN)
  d.feed(600, OPEN)
  assert.equal(d.phase, "open")
  assert.equal(d.last("cancel").reason, "shortBlink")
})

test("よそ見の形（閉じ 1 フレーム → しきい値のあいだ 2 秒 → 正面）では、保持の合図も決定も出ない", () => {
  const d = opened()
  d.feed(350, CLOSED)
  d.run(400, 2400, BETWEEN)
  d.run(2450, 3000, OPEN)
  assert.equal(d.count("holdReached"), 0)
  assert.equal(d.count("select"), 0)
  assert.equal(d.phase, "open")
})

test("閉じしきい値ちょうどのスコアは閉眼として扱う", () => {
  const d = opened()
  d.feed(350, SETTINGS.closeThreshold)
  assert.equal(d.phase, "closing")
})

test("安定待ちは 800ms たっただけでは解けず、開眼を確認して初めて開眼に戻る", () => {
  const d = opened()
  d.run(350, 1150, CLOSED)
  d.feed(1200, OPEN)
  assert.equal(d.phase, "refractory")
  d.run(1250, 1950, CLOSED)
  d.run(2000, 2100, CLOSED)
  assert.equal(d.phase, "refractory", "800ms たっても閉じたままなら解けない")
  d.feed(2150, OPEN)
  assert.equal(d.phase, "open")
  assert.equal(d.count("select"), 1, "安定待ちの間のまばたきでは決定しない")
})

test("安定待ちは 800ms たつ前に目を開けていても解けない", () => {
  const d = opened()
  d.run(350, 1150, CLOSED)
  d.feed(1200, OPEN)
  d.run(1250, 1950, OPEN)
  assert.equal(d.phase, "refractory")
  d.feed(2000, OPEN)
  assert.equal(d.phase, "open")
})

test("5000ms ちょうど閉じたままなら休憩になり、決定しない", () => {
  const d = opened()
  d.run(350, 5300, CLOSED)
  assert.equal(d.phase, "ready", "4950ms ではまだ決定待ち")
  d.feed(5350, CLOSED)
  assert.equal(d.phase, "rest")
  assert.deepEqual(d.last("rest"), { type: "rest", key: "A" })
  d.feed(5400, OPEN)
  assert.equal(d.phase, "arming", "休憩は目が開くと準備中へ")
  d.run(5450, 7000, OPEN)
  assert.equal(d.count("select"), 0)
})

test("閉じてから 5000ms ちょうどに開いたフレームが届いても、休憩を優先して決定しない", () => {
  const d = opened()
  d.run(350, 5300, CLOSED)
  d.feed(5350, OPEN)
  assert.equal(d.count("select"), 0)
  assert.equal(d.count("rest"), 1)
})

test("5000ms に届く前に開いたなら決定する（4990ms）", () => {
  const d = opened()
  d.run(350, 5300, CLOSED)
  d.feed(5340, OPEN)
  assert.equal(d.count("select"), 1)
  assert.equal(d.count("rest"), 0)
})

test("閉眼中に顔が1フレームでも消えたら取り消す。そのあと閉じ続けて開いても決定しない", () => {
  const d = opened()
  d.run(350, 600, CLOSED)
  d.feed(650, null, { faceDetected: false, face: null })
  assert.equal(d.phase, "noface")
  assert.deepEqual(d.last("cancel"), { type: "cancel", reason: "faceLost", key: "A" })
  d.run(700, 1600, CLOSED)
  d.run(1650, 1700, OPEN)
  assert.equal(d.count("holdReached"), 0)
  assert.equal(d.count("select"), 0)
})

test("決定待ちで顔が消えたら取り消す（開いても決定しない）", () => {
  const d = opened()
  d.run(350, 1150, CLOSED)
  assert.equal(d.phase, "ready")
  d.feed(1200, null, { faceDetected: false, face: null })
  assert.equal(d.phase, "noface")
  d.run(1250, 1700, OPEN)
  assert.equal(d.count("select"), 0)
})

test("開眼中の顔ロストは 300ms までは待ち、300ms を超えたら顔なしになる", () => {
  const d = opened()
  d.run(350, 650, null, { faceDetected: false, face: null })
  assert.equal(d.phase, "open", "消えてから 300ms ちょうどはまだ開眼")
  d.feed(700, null, { faceDetected: false, face: null })
  assert.equal(d.phase, "noface")
})

test("顔ロストが 300ms 以内に戻れば開眼のまま", () => {
  const d = opened()
  d.run(350, 550, null, { faceDetected: false, face: null })
  d.feed(600, OPEN)
  d.run(650, 1200, OPEN)
  assert.equal(d.phase, "open")
})

test("安定待ち中の顔ロストも 300ms までは待ち、300ms を超えたら顔なしになる", () => {
  const d = opened()
  d.run(350, 1150, CLOSED)
  d.feed(1200, OPEN)
  assert.equal(d.phase, "refractory")
  d.run(1250, 1550, null, { faceDetected: false, face: null })
  assert.equal(d.phase, "refractory")
  d.feed(1600, null, { faceDetected: false, face: null })
  assert.equal(d.phase, "noface")
})

const NO_FACE = { faceDetected: false, face: null }

test("開眼中の顔ロストが 300ms を超えてから顔が戻ったら、準備中からやり直す（そのまま閉じても決定しない）", () => {
  const d = opened()
  d.run(350, 650, null, NO_FACE)
  assert.equal(d.phase, "open", "消えてから 300ms ちょうどはまだ開眼")
  // 最初に顔が消えた 350ms から 350ms たって、閉じた目で戻ってきた
  d.feed(700, CLOSED)
  assert.equal(d.phase, "arming", "猶予が切れているので、開いた目をもう一度確認する")
  d.run(750, 1500, CLOSED)
  d.feed(1550, OPEN)
  assert.equal(d.count("holdReached"), 0)
  assert.equal(d.count("select"), 0)
})

test("開眼中の顔ロストが 300ms ちょうどで戻ったなら開眼のままで、長いまばたきを決定できる", () => {
  const d = opened()
  d.run(350, 600, null, NO_FACE)
  d.feed(650, CLOSED)
  assert.equal(d.phase, "closing")
  d.run(700, 1450, CLOSED)
  d.feed(1500, OPEN)
  assert.equal(d.count("select"), 1)
})

test("安定待ち中の顔ロストが 300ms を超えてから顔が戻ったら、準備中からやり直す", () => {
  const d = opened()
  d.run(350, 1150, CLOSED)
  d.feed(1200, OPEN)
  assert.equal(d.phase, "refractory")
  d.run(1250, 1550, null, NO_FACE)
  assert.equal(d.phase, "refractory", "消えてから 300ms ちょうどはまだ安定待ち")
  d.feed(1600, OPEN)
  assert.equal(d.phase, "arming")
  // 安定待ちの 800ms（2000ms）を過ぎても、開眼の確認 300ms（1900ms）を通るまでは開眼にしない
  d.run(1650, 1850, OPEN)
  assert.equal(d.phase, "arming")
  d.feed(1900, OPEN)
  assert.equal(d.phase, "open")
})

test("安定待ち中の顔ロストが 300ms ちょうどで戻ったなら安定待ちのまま", () => {
  const d = opened()
  d.run(350, 1150, CLOSED)
  d.feed(1200, OPEN)
  d.run(1250, 1500, null, NO_FACE)
  d.feed(1550, OPEN)
  assert.equal(d.phase, "refractory")
  d.run(1600, 2000, OPEN)
  assert.equal(d.phase, "open")
})

for (const [label, missing] of [["null", null], ["NaN", NaN], ["undefined", undefined]]) {
  test(`欠けたスコア（${label}）を開眼扱いしない: 決定待ちで届いても決定しない`, () => {
    const d = opened()
    d.run(350, 1150, CLOSED)
    d.feed(1200, missing)
    assert.equal(d.count("select"), 0)
    assert.notEqual(d.phase, "refractory")
    d.run(1250, 1400, OPEN)
    assert.equal(d.count("select"), 0, "取り消されたので、あとで開いても決定しない")
  })

  test(`欠けたスコア（${label}）を開眼扱いしない: 準備中の開眼確認に数えない`, () => {
    const d = driver()
    d.feed(0, OPEN)
    d.run(50, 600, missing)
    assert.notEqual(d.phase, "open")
  })
}

test("両目モードでは片方のスコアが欠けたフレームを使わない", () => {
  const d = opened()
  d.run(350, 1150, CLOSED)
  d.feed(1200, OPEN, { leftScore: null })
  assert.equal(d.count("select"), 0)
})

test("右目モードは右のスコアだけで判定する（左が欠けていてもよい）", () => {
  const d = driver({ ...SETTINGS, eye: "right" })
  d.run(0, 300, OPEN, { leftScore: null })
  assert.equal(d.phase, "open")
  d.run(350, 1150, OPEN, { rightScore: CLOSED })
  assert.equal(d.phase, "ready")
  d.feed(1200, CLOSED, { rightScore: OPEN })
  assert.equal(d.count("select"), 1)
})

test("左目モードは左のスコアだけで判定する", () => {
  const d = driver({ ...SETTINGS, eye: "left" })
  d.run(0, 300, CLOSED, { leftScore: OPEN })
  assert.equal(d.phase, "open")
  d.run(350, 1150, OPEN, { leftScore: CLOSED })
  assert.equal(d.phase, "ready")
})

test("フレームの間隔が 250ms を超えたら保持を取り消す", () => {
  const d = opened()
  d.run(350, 600, CLOSED)
  d.feed(851, CLOSED)
  assert.deepEqual(d.last("cancel"), { type: "cancel", reason: "frameGap", key: "A" })
  assert.equal(d.phase, "arming")
  d.run(900, 1700, CLOSED)
  d.run(1750, 1800, OPEN)
  assert.equal(d.count("select"), 0)
})

test("フレームの間隔が 250ms ちょうどなら保持を続ける", () => {
  const d = opened()
  d.run(350, 600, CLOSED)
  d.feed(850, CLOSED)
  d.feed(1100, CLOSED)
  d.feed(1150, CLOSED)
  assert.equal(d.phase, "ready")
})

test("結果が 500ms 来なければ、見張り（tick）で保持を取り消す", () => {
  const d = opened()
  d.run(350, 600, CLOSED)
  d.tick(1099)
  assert.equal(d.phase, "closing", "499ms ではまだ")
  d.tick(1100)
  assert.equal(d.phase, "arming")
  assert.deepEqual(d.last("cancel"), { type: "cancel", reason: "watchdog", key: "A" })
})

test("決定待ちでも、結果が 500ms 来なければ取り消す", () => {
  const d = opened()
  d.run(350, 1150, CLOSED)
  d.tick(1650)
  assert.equal(d.phase, "arming")
  d.feed(1700, OPEN)
  assert.equal(d.count("select"), 0)
})

// 顔の急変: どの状態からでも取り消して準備中へ戻る
// それぞれの状態まで進め、最後に流したフレームの撮影時刻を返す
const reachers = {
  arming: (d) => { d.run(0, 100, OPEN); return 100 },
  open: (d) => { d.run(0, 300, OPEN); return 300 },
  closing: (d) => { d.run(0, 300, OPEN); d.run(350, 600, CLOSED); return 600 },
  ready: (d) => { d.run(0, 300, OPEN); d.run(350, 1150, CLOSED); return 1150 },
  refractory: (d) => { d.run(0, 300, OPEN); d.run(350, 1150, CLOSED); d.feed(1200, OPEN); return 1200 },
  rest: (d) => { d.run(0, 300, OPEN); d.run(350, 5350, CLOSED); return 5350 }
}
const jumps = {
  "位置": { x: 0.9, y: 0.5, size: 0.3 },
  "大きさ": { x: 0.5, y: 0.5, size: 0.45 }
}
for (const [phase, reach] of Object.entries(reachers)) {
  for (const [what, face] of Object.entries(jumps)) {
    test(`顔の${what}が急に変わったら、${phase} から準備中へ戻り決定しない`, () => {
      const d = driver()
      const t = reach(d) + FRAME_MS
      assert.equal(d.phase, phase)
      const selectsBefore = d.count("select")
      d.feed(t, OPEN, { face })
      assert.equal(d.phase, "arming")
      assert.equal(d.count("select"), selectsBefore)
      d.run(t + 50, t + 250, OPEN, { face })
      assert.equal(d.phase, "arming", "開眼は 300ms かけて確認し直す")
      d.feed(t + 300, OPEN, { face })
      assert.equal(d.phase, "open")
    })
  }
}

test("顔の急変で保持が取り消されたことをイベントで知らせる", () => {
  const d = opened()
  d.run(350, 600, CLOSED)
  d.feed(650, CLOSED, { face: jumps["位置"] })
  assert.deepEqual(d.last("cancel"), { type: "cancel", reason: "faceChanged", key: "A" })
})

test("顔が少し動いただけでは取り消さない", () => {
  const d = opened()
  d.run(350, 600, CLOSED)
  d.run(650, 1150, CLOSED, { face: { x: 0.52, y: 0.51, size: 0.31 } })
  assert.equal(d.phase, "ready")
})

test("撮影時刻が逆戻りしたフレームは捨てる（状態は変わらない）", () => {
  const d = opened()
  d.run(350, 1150, CLOSED)
  const before = d.state
  const events = d.feed(1000, OPEN)
  assert.deepEqual(events, [{ type: "discard", reason: "outOfOrder" }])
  assert.deepEqual(d.state, before)
})

// ---- 時計・通し番号がおかしい入力 ----

test("撮影時刻が「今」より先のフレームは捨てる（状態は変わらない）", () => {
  const d = opened()
  d.run(350, 1150, CLOSED)
  const before = d.state
  const events = d.feed(1200, OPEN, { latency: -10 })
  assert.deepEqual(events, [{ type: "discard", reason: "invalidTime" }])
  assert.deepEqual(d.state, before)
})

test("撮影時刻が「今」と同じフレームは使う", () => {
  const d = opened()
  d.run(350, 1150, CLOSED)
  d.feed(1200, OPEN, { latency: 0 })
  assert.equal(d.count("select"), 1)
})

for (const [label, bad] of [["NaN", NaN], ["Infinity", Infinity], ["undefined", undefined], ["文字列", "1200"]]) {
  test(`撮影時刻が数値でない（${label}）フレームは捨てる`, () => {
    const d = opened()
    d.run(350, 1150, CLOSED)
    const before = d.state
    const frame = { capturedAt: bad, seq: 999, generation: 0, highlightedKey: "A", faceDetected: true, leftScore: OPEN, rightScore: OPEN, face: FACE }
    const result = stepBlinkSwitch(before, { type: "frame", now: 1200, currentGeneration: 0, frame }, SETTINGS)
    assert.deepEqual(result.events, [{ type: "discard", reason: "invalidTime" }])
    assert.deepEqual(result.state, before)
  })

  test(`「今」の時刻が数値でない（${label}）フレームは捨てる`, () => {
    const d = opened()
    d.run(350, 1150, CLOSED)
    const before = d.state
    const frame = { capturedAt: 1200, seq: 999, generation: 0, highlightedKey: "A", faceDetected: true, leftScore: OPEN, rightScore: OPEN, face: FACE }
    const result = stepBlinkSwitch(before, { type: "frame", now: bad, currentGeneration: 0, frame }, SETTINGS)
    assert.deepEqual(result.events, [{ type: "discard", reason: "invalidTime" }])
    assert.deepEqual(result.state, before)
  })

  test(`時刻が数値でない（${label}）tick は無視する（保持を取り消さない）`, () => {
    const d = opened()
    d.run(350, 1150, CLOSED)
    const before = d.state
    const events = d.tick(bad)
    assert.deepEqual(events, [{ type: "discard", reason: "invalidTime" }])
    assert.deepEqual(d.state, before)
    d.feed(1200, OPEN)
    assert.equal(d.count("select"), 1)
  })
}

for (const [label, bad] of [["小数", 20.5], ["NaN", NaN], ["undefined", undefined], ["文字列", "999"]]) {
  test(`通し番号が整数でない（${label}）フレームは捨てる`, () => {
    const d = opened()
    d.run(350, 1150, CLOSED)
    const before = d.state
    const events = d.feed(1200, OPEN, { seq: bad })
    assert.deepEqual(events, [{ type: "discard", reason: "invalidSeq" }])
    assert.deepEqual(d.state, before)
  })
}

test("通し番号が戻ったフレームは捨てる", () => {
  const d = opened()
  d.run(350, 1150, CLOSED)
  const before = d.state
  const events = d.feed(1200, OPEN, { seq: 3 })
  assert.deepEqual(events, [{ type: "discard", reason: "outOfOrder" }])
  assert.deepEqual(d.state, before)
})

test("候補は閉眼を初めて認めたフレームの項目に固定する（切り替わる直前に閉じた場合）", () => {
  const d = opened()
  d.feed(350, CLOSED, { highlightedKey: "A" })
  d.run(400, 1150, CLOSED, { highlightedKey: "B" })
  assert.deepEqual(d.last("holdReached"), { type: "holdReached", key: "A" })
  d.feed(1200, OPEN, { highlightedKey: "B" })
  assert.deepEqual(d.last("select"), { type: "select", key: "A" })
})

for (const latency of [150, 250]) {
  test(`結果が ${latency}ms 遅れて届いても、撮影時に光っていた項目で決定する`, () => {
    const d = driver()
    d.run(0, 300, OPEN, { latency })
    assert.equal(d.phase, "open")
    d.run(350, 1150, CLOSED, { latency, highlightedKey: "A" })
    assert.equal(d.phase, "ready")
    d.feed(1200, OPEN, { latency, highlightedKey: "B" })
    assert.deepEqual(d.last("select"), { type: "select", key: "A" })
  })
}

test("撮影から 300ms ちょうどたった結果は使わない（299ms は使う）", () => {
  const d = opened()
  const before = d.state
  const events = d.feed(350, CLOSED, { latency: 300 })
  assert.deepEqual(events, [{ type: "discard", reason: "stale" }])
  assert.deepEqual(d.state, before)
  d.feed(400, CLOSED, { latency: 299 })
  assert.equal(d.phase, "closing")
})

test("世代番号が今と違う結果は捨てる", () => {
  const d = opened()
  const before = d.state
  const events = d.feed(350, CLOSED, { generation: 1 })
  assert.deepEqual(events, [{ type: "discard", reason: "generation" }])
  assert.deepEqual(d.state, before)
})

test("確認に移る前に撮った結果が後から届いても、確認画面の判定に使わない", () => {
  const d = opened()
  d.run(350, 1150, CLOSED)
  d.feed(1200, OPEN)
  assert.equal(d.count("select"), 1)
  // ここで画面が確認に移り、世代が 0 → 1 になった
  d.run(1250, 2050, OPEN, { generation: 1, currentGeneration: 1, highlightedKey: "no" })
  assert.equal(d.phase, "open")
  const events = d.feed(2100, CLOSED, { generation: 0, currentGeneration: 1, highlightedKey: "A" })
  assert.deepEqual(events, [{ type: "discard", reason: "generation" }])
  assert.equal(d.phase, "open")
})

test("保持の途中で画面の世代が変わったら、古い画面の候補は取り消す", () => {
  const d = opened()
  d.run(350, 1150, CLOSED)
  assert.equal(d.phase, "ready")
  d.feed(1200, OPEN, { generation: 1, currentGeneration: 1, highlightedKey: "no" })
  assert.equal(d.count("select"), 0)
  assert.deepEqual(d.last("cancel"), { type: "cancel", reason: "generationChanged", key: "A" })
  assert.equal(d.phase, "arming")
})

test("世代が変わった直後に届いたのが古い世代の結果でも、古い画面の候補は取り消す", () => {
  const d = opened()
  d.run(350, 1150, CLOSED)
  const events = d.feed(1200, OPEN, { generation: 0, currentGeneration: 1 })
  assert.deepEqual(events, [
    { type: "cancel", reason: "generationChanged", key: "A" },
    { type: "discard", reason: "generation" }
  ])
  assert.equal(d.phase, "arming")
  d.feed(1250, OPEN, { generation: 1, currentGeneration: 1 })
  assert.equal(d.count("select"), 0)
})

test("何も光っていない時（項目 null）の長いまばたきも、key が null の決定として出す", () => {
  const d = driver()
  d.run(0, 300, OPEN, { highlightedKey: null })
  d.run(350, 1150, CLOSED, { highlightedKey: null })
  d.feed(1200, OPEN, { highlightedKey: null })
  assert.deepEqual(d.last("select"), { type: "select", key: null })
})

test("入力の状態オブジェクトを書き換えない", () => {
  const state = createBlinkSwitch()
  const frozen = Object.freeze({ ...state })
  const input = {
    type: "frame",
    now: 0,
    currentGeneration: 0,
    frame: { capturedAt: 0, seq: 0, generation: 0, highlightedKey: "A", faceDetected: true, leftScore: OPEN, rightScore: OPEN, face: FACE }
  }
  const result = stepBlinkSwitch(frozen, input, SETTINGS)
  assert.equal(frozen.phase, "noface")
  assert.equal(result.state.phase, "arming")
})

test("画面の世代が変わったあとは、新しい世代で開眼を確かめるまで（準備中）、閉じた目を閉じ始めとして受け付けない", () => {
  const d = opened()
  // 開眼のまま画面が切り替わり（世代 0 → 1）、新しい画面の最初のフレームからもう閉じている
  d.run(350, 1150, CLOSED, { generation: 1, currentGeneration: 1, highlightedKey: "B" })
  assert.equal(d.phase, "arming", "開眼だったが、新しい画面ではまだ開眼を確かめていない")
  d.feed(1200, OPEN, { generation: 1, currentGeneration: 1, highlightedKey: "B" })
  assert.deepEqual(d.events, [])
})

test("画面の世代が変わったあと、しきい値のあいだの目は開眼の確認にならない", () => {
  const d = opened()
  d.feed(350, BETWEEN, { generation: 1, currentGeneration: 1, highlightedKey: "B" })
  d.run(400, 1200, CLOSED, { generation: 1, currentGeneration: 1, highlightedKey: "B" })
  d.feed(1250, OPEN, { generation: 1, currentGeneration: 1, highlightedKey: "B" })
  assert.deepEqual(d.events, [])
})

test("画面の世代が変わったあと、新しい世代で開眼が 300ms 続けば、次の長いまばたきはその画面の項目の決定になる（1 フレームでは足りない）", () => {
  const d = opened()
  d.feed(350, OPEN, { generation: 1, currentGeneration: 1, highlightedKey: "B" })
  d.run(400, 1200, CLOSED, { generation: 1, currentGeneration: 1, highlightedKey: "B" })
  d.feed(1250, OPEN, { generation: 1, currentGeneration: 1, highlightedKey: "B" })
  assert.equal(d.count("holdReached"), 0, "開眼 1 フレームのあとの閉眼は、閉じ始めとして受け付けない")
  assert.equal(d.count("select"), 0)
  // 1250ms から開眼が 300ms 続いて（1550ms）開眼になる。そのあとの長いまばたきは決定になる
  d.run(1300, 1550, OPEN, { generation: 1, currentGeneration: 1, highlightedKey: "B" })
  assert.equal(d.phase, "open")
  d.run(1600, 2400, CLOSED, { generation: 1, currentGeneration: 1, highlightedKey: "B" })
  d.feed(2450, OPEN, { generation: 1, currentGeneration: 1, highlightedKey: "B" })
  assert.deepEqual(d.last("select"), { type: "select", key: "B" })
  assert.equal(d.count("select"), 1)
})

test("見張りの tick で世代の変わり目を知った時も、新しい世代で開眼を見るまで閉じ始めを受け付けない", () => {
  const d = opened()
  d.tick(320, 1)
  d.run(350, 1150, CLOSED, { generation: 1, currentGeneration: 1, highlightedKey: "B" })
  d.feed(1200, OPEN, { generation: 1, currentGeneration: 1, highlightedKey: "B" })
  assert.equal(d.count("select"), 0)
  assert.equal(d.count("holdReached"), 0)
})

// 世代の決まり（phase が open ＝ 今の画面で開眼を確かめ済み）を、世代が変わった時の phase ごとに確かめる。
// 開眼・準備中なら準備中へ戻して数え直す。安定待ち・休憩・顔なしはそのまま（それぞれの道で開眼を確かめる）。
const NEXT_SCREEN = { generation: 1, currentGeneration: 1, highlightedKey: "B" }

test("開眼中に画面の世代が変わったら準備中へ戻る。閉じた目が 5 秒を超えて続いても、閉眼中・休憩にならず、合図も出ない", () => {
  const d = opened()
  d.run(350, 6400, CLOSED, NEXT_SCREEN)
  assert.equal(d.phase, "arming")
  assert.equal(d.count("holdReached"), 0)
  assert.equal(d.count("rest"), 0)
  assert.deepEqual(d.events, [])
})

test("見張りの tick で世代の変わり目を知った時も、開眼なら準備中へ戻る（取り消すものが無いのでイベントは出ない）", () => {
  const d = opened()
  assert.deepEqual(d.tick(320, 1), [])
  assert.equal(d.phase, "arming")
})

test("世代が変わって準備中へ戻ったあと、開いた目が 300ms 続いて初めて開眼になる（250ms ではまだ準備中）", () => {
  const d = opened()
  d.run(350, 1150, CLOSED, NEXT_SCREEN)
  d.run(1200, 1450, OPEN, NEXT_SCREEN)
  assert.equal(d.phase, "arming", "開いてから 250ms")
  d.feed(1500, OPEN, NEXT_SCREEN)
  assert.equal(d.phase, "open", "開いてから 300ms")
})

test("世代が変わって準備中へ戻ったあと、開眼の途中で閉じる・しきい値のあいだになると、開眼の確認は数え直しになる", () => {
  const d = opened()
  d.run(350, 750, CLOSED, NEXT_SCREEN)
  d.run(800, 1000, OPEN, NEXT_SCREEN)
  d.feed(1050, CLOSED, NEXT_SCREEN)
  d.run(1100, 1350, OPEN, NEXT_SCREEN)
  assert.equal(d.phase, "arming", "閉じたので 1100ms から数え直し（250ms）")
  d.feed(1400, BETWEEN, NEXT_SCREEN)
  d.run(1450, 1700, OPEN, NEXT_SCREEN)
  assert.equal(d.phase, "arming", "しきい値のあいだも開いた証拠にしないので 1450ms から数え直し（250ms）")
  d.feed(1750, OPEN, NEXT_SCREEN)
  assert.equal(d.phase, "open")
})

test("安定待ちの時に画面の世代が変わっても安定待ちのまま。決定から 800ms たって開眼を見るまで開眼にならない（300ms に縮まない）", () => {
  const d = opened()
  d.run(350, 1150, CLOSED)
  d.feed(1200, OPEN)
  assert.equal(d.phase, "refractory")
  // 決定で画面が確認に移り、世代が 0 → 1 になった。開眼が 300ms 続いても（1250〜1550ms）まだ安定待ち
  d.run(1250, 1950, OPEN, NEXT_SCREEN)
  assert.equal(d.phase, "refractory")
  d.feed(2000, OPEN, NEXT_SCREEN)
  assert.equal(d.phase, "open")
  assert.equal(d.count("cancel"), 0)
})

test("準備中に画面の世代が変わったら、前の世代で数えた開眼を使わず数え直す", () => {
  const d = driver()
  d.run(0, 250, OPEN)
  assert.equal(d.phase, "arming")
  // 前の世代の 0〜250ms を数えに入れると、300ms のフレームで開眼になってしまう
  d.run(300, 550, OPEN, NEXT_SCREEN)
  assert.equal(d.phase, "arming", "新しい世代の 300ms から数えて 250ms")
  d.feed(600, OPEN, NEXT_SCREEN)
  assert.equal(d.phase, "open")
  assert.deepEqual(d.events, [])
})

test("顔なしの時に画面の世代が変わっても顔なしのまま。顔が映ると準備中から始める", () => {
  const d = opened()
  d.run(350, 700, null, { faceDetected: false, face: null })
  assert.equal(d.phase, "noface")
  assert.deepEqual(d.tick(750, 1), [])
  assert.equal(d.phase, "noface")
  d.feed(800, OPEN, NEXT_SCREEN)
  assert.equal(d.phase, "arming")
})

test("休憩の時に画面の世代が変わっても休憩のまま。目が開くと準備中から始める", () => {
  const d = opened()
  d.run(350, 5350, CLOSED)
  assert.equal(d.phase, "rest")
  assert.deepEqual(d.feed(5400, CLOSED, NEXT_SCREEN), [])
  assert.equal(d.phase, "rest")
  d.feed(5450, OPEN, NEXT_SCREEN)
  assert.equal(d.phase, "arming")
  assert.equal(d.count("select"), 0)
})

test("最初の入力（まだ世代を知らない）は世代の変わり目として扱わない（取り消しを出さず、顔なしから始める）", () => {
  const first = driver()
  assert.deepEqual(first.tick(0, 5), [])
  assert.equal(first.phase, "noface")
  const framed = driver()
  assert.deepEqual(framed.feed(0, OPEN, { generation: 5, currentGeneration: 5 }), [])
  assert.equal(framed.phase, "arming")
})
