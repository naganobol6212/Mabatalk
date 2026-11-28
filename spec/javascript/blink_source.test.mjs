// カメラ中の入力源（blink_source: まばたき判定 + 予備のキー・タップ）のテスト。
// 時計を進める phase の合成・呼ぶ順番・reset をまたいだ結果・表示用の stalled を確かめる。
import { test } from "node:test"
import assert from "node:assert/strict"
import { DEFAULTS } from "../../app/javascript/blink/config.js"
import { createBlinkSource } from "../../app/javascript/blink/blink_source.js"

const SETTINGS = { ...DEFAULTS, closeThreshold: 0.6, openThreshold: 0.25 }
const OPEN = 0.05
const CLOSED = 0.9
const FACE = { x: 0.5, y: 0.5, size: 0.3 }
const FRAME_MS = 50

// 撮影と到着を分けて扱う運転席。画面の世代（screen）と光っている項目（key）は撮る時に札として付ける。
function camera(source) {
  let seq = 0
  const c = {
    capture(capturedAt, score, { screen = 0, key = "a", face = true } = {}) {
      return {
        ...source.tag(screen, key),
        capturedAt,
        seq: seq++,
        faceDetected: face,
        leftScore: score,
        rightScore: score,
        face: face ? FACE : null
      }
    },
    // 撮って latency ミリ秒後に届く。届いた時も画面の世代は screen のまま
    shot(capturedAt, score, { latency = 0, ...options } = {}) {
      return source.frame(capturedAt + latency, c.capture(capturedAt, score, options), options.screen ?? 0)
    },
    run(from, to, score, options) {
      let last = null
      for (let t = from; t <= to; t += FRAME_MS) last = c.shot(t, score, options)
      return last
    }
  }
  return c
}

// 0〜300ms 目を開けて、カメラが「開眼」になったところから始める
function opened() {
  const source = createBlinkSource(SETTINGS)
  const cam = camera(source)
  assert.equal(cam.run(0, 300, OPEN).phase, "open")
  return { source, cam }
}

test("結果は画面へ渡す形 { now, phase, events, stalled } で返す。最初は顔なし", () => {
  const source = createBlinkSource(SETTINGS)
  assert.deepEqual(source.tick(0, 0), { now: 0, phase: "noface", events: [], stalled: false })
})

test("カメラが閉眼中の間は、50ms の tick が何度来ても、渡す phase は closing のまま（キーの open で上書きしない）", () => {
  const { source, cam } = opened()
  assert.equal(cam.shot(350, CLOSED).phase, "closing")
  for (let t = 400; t <= 700; t += FRAME_MS) {
    assert.equal(source.tick(t - 25, 0).phase, "closing")
    assert.equal(cam.shot(t, CLOSED).phase, "closing")
  }
})

test("カメラが開眼の時に予備キーを押すと、決定が出て、800ms は安定待ち（refractory）。明けたら open（フレームが届いた時にも明ける）", () => {
  const { source, cam } = opened()
  assert.deepEqual(source.press(400, "b", 0), {
    now: 400,
    phase: "refractory",
    events: [{ type: "select", key: "b" }],
    stalled: false
  })
  assert.equal(cam.run(450, 1150, OPEN).phase, "refractory", "押してから 750ms")
  assert.equal(cam.shot(1200, OPEN).phase, "open", "押してから 800ms")
})

test("結果が 500ms 来ないまま予備キーを押すと、先に見張りが働いて phase は arming。決定は出る", () => {
  const { source } = opened()
  const pressed = source.press(800, "b", 0)
  assert.equal(pressed.phase, "arming", "キーの安定待ちより先に、まばたき判定の見張りで準備中へ戻っている")
  assert.deepEqual(pressed.events, [{ type: "select", key: "b" }])
  assert.equal(pressed.stalled, true)
})

test("閉眼中に結果が 500ms 来ないまま予備キーを押すと、まばたきの候補の取り消しが先、キーの決定があと", () => {
  const { source, cam } = opened()
  cam.shot(350, CLOSED)
  const pressed = source.press(850, "b", 0)
  assert.deepEqual(pressed.events, [
    { type: "cancel", reason: "watchdog", key: "a" },
    { type: "select", key: "b" }
  ])
  assert.equal(pressed.phase, "arming")
})

test("カメラに顔が映っていない時に予備キーを押すと、決定は出るが、時計は進まない（phase は noface のまま）", () => {
  const source = createBlinkSource(SETTINGS)
  const cam = camera(source)
  assert.deepEqual(source.press(0, "a", 0).events, [{ type: "select", key: "a" }])
  assert.equal(source.tick(50, 0).phase, "noface", "最初の結果が届く前も顔なし")
  assert.equal(cam.run(100, 500, null, { face: false }).phase, "noface")
  const pressed = source.press(1000, "b", 0)
  assert.deepEqual(pressed.events, [{ type: "select", key: "b" }])
  assert.equal(pressed.phase, "noface")
  assert.equal(source.tick(1900, 0).phase, "noface", "安定待ちが明けても、顔が映るまで時計は進まない")
})

test("reset の前に撮った結果が reset のあとに届いたら、画面の世代が同じ 0 でも捨てる。開眼の確認の数え始めにも入れない", () => {
  const source = createBlinkSource(SETTINGS)
  const cam = camera(source)
  const before = [0, 50, 100, 150, 200, 250].map((t) => cam.capture(t, OPEN))
  source.reset()
  for (const [i, frame] of before.entries()) {
    const result = source.frame(255 + i * 5, frame, 0)
    assert.deepEqual(result.events, [{ type: "discard", reason: "generation" }])
    assert.equal(result.phase, "noface")
  }
  // reset のあとに撮った開眼は 300ms から。前の回の 0〜250ms を数えに入れると、300ms で開眼になってしまう
  assert.equal(cam.run(300, 550, OPEN).phase, "arming")
  assert.equal(cam.shot(600, OPEN).phase, "open")
})

test("札の世代は reset のたびに変わる（画面の世代が同じでも）。スキャン中でない時（画面の世代なし）の札も別のもの", () => {
  const source = createBlinkSource(SETTINGS)
  const first = source.tag(0, "a")
  assert.deepEqual(source.tag(0, "a"), first)
  assert.equal(first.highlightedKey, "a")
  assert.notEqual(source.tag(1, "a").generation, first.generation)
  assert.notEqual(source.tag(null, null).generation, first.generation)
  source.reset()
  assert.notEqual(source.tag(0, "a").generation, first.generation)
})

test("reset で、まばたき判定は顔なしへ、キーは受付中へ戻る（前の閉眼・押下を持ち越さない）", () => {
  const { source, cam } = opened()
  cam.shot(350, CLOSED)
  source.press(400, "a", 0)
  source.reset()
  assert.deepEqual(source.tick(450, 0), { now: 450, phase: "noface", events: [], stalled: false })
  assert.deepEqual(source.press(500, "b", 0).events, [{ type: "select", key: "b" }], "キーの安定待ちも持ち越さない")
})

test("画面の世代が変わったことを tick で知らせると、カメラが開眼でも arming を渡す（開眼を確かめ直すまで時計を止める）", () => {
  const { source, cam } = opened()
  assert.equal(source.tick(320, 1).phase, "arming")
  assert.equal(cam.run(350, 600, OPEN, { screen: 1 }).phase, "arming")
  assert.equal(cam.shot(650, OPEN, { screen: 1 }).phase, "open")
})

test("stalled: 使える結果が 500ms 届いていない時だけ真。古い結果だけが届いても真のまま。使える結果が届けば偽", () => {
  const { source, cam } = opened()
  assert.equal(source.tick(799, 0).stalled, false, "最後の結果から 499ms")
  const watched = source.tick(800, 0)
  assert.equal(watched.stalled, true, "500ms ちょうど")
  assert.equal(watched.phase, "arming")
  // 撮ってから 300ms たって届いた結果（古い）は使わない
  const stale = cam.shot(550, OPEN, { latency: 300 })
  assert.deepEqual(stale.events, [{ type: "discard", reason: "stale" }])
  assert.equal(stale.stalled, true)
  assert.equal(cam.shot(900, OPEN).stalled, false)
})

test("stalled: 最初の結果が届く前と reset の直後は偽（カメラの準備中は、カメラの状態のほうで知らせる）", () => {
  const source = createBlinkSource(SETTINGS)
  assert.equal(source.tick(5000, 0).stalled, false)
  const cam = camera(source)
  cam.run(5050, 5100, OPEN)
  assert.equal(source.tick(6000, 0).stalled, true)
  source.reset()
  assert.equal(source.tick(6050, 0).stalled, false)
})

test("stalled: 顔が映っていない結果も届いていれば偽（顔なしと、読み取りが止まったのは別の理由）", () => {
  const { source, cam } = opened()
  const faceless = cam.run(350, 1500, null, { face: false })
  assert.equal(faceless.phase, "noface")
  assert.equal(faceless.stalled, false)
  assert.equal(source.tick(1525, 0).stalled, false)
})
