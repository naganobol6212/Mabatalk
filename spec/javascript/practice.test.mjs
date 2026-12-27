// 練習（選ぶ練習と「いいえ」で取り消す練習）のテスト。
// 本物と同じまばたき判定（blink_source）とスキャンの順番（scan_sequencer）を通し、記録は送らない。
import { test } from "node:test"
import assert from "node:assert/strict"
import { DEFAULTS } from "../../app/javascript/blink/config.js"
import { PRACTICE_KEY, createPractice } from "../../app/javascript/blink/practice.js"

const SETTINGS = { ...DEFAULTS, closeThreshold: 0.6, openThreshold: 0.25 }
const OPEN = 0.05
const CLOSED = 0.9
const FRAME_MS = 50

// 撮ってすぐ届くカメラ。撮る時に練習の札を付ける
function driver(practice) {
  let seq = 0
  let holds = 0
  const d = {
    shot(now, score, { face = true } = {}) {
      const frame = {
        ...practice.tag(),
        capturedAt: now,
        seq: seq++,
        faceDetected: face,
        leftScore: face ? score : null,
        rightScore: face ? score : null,
        face: face ? { x: 0.5, y: 0.5, size: 0.3 } : null
      }
      const result = practice.frame(now, frame)
      if (result.holdReached) holds += 1
      return result
    },
    run(from, to, score, options) {
      for (let t = from; t <= to; t += FRAME_MS) d.shot(t, score, options)
      return to
    },
    // 目を開けて待ち、key が光っていて開眼を確かめ済みになったら、1 秒閉じて開ける。開けた時刻を返す
    chooseWhenLit(from, key) {
      let t = from
      while (practice.view().highlightedKey !== key || practice.view().eyePhase !== "open") {
        d.shot(t, OPEN)
        t += FRAME_MS
        assert.ok(t < from + 20000, `${key} が光らない`)
      }
      t = d.run(t, t + 1000, CLOSED)
      d.shot(t + FRAME_MS, OPEN)
      return t + FRAME_MS
    },
    get holds() {
      return holds
    }
  }
  return d
}

test("最初は「選ぶ練習」。練習の項目が光っていて、顔が映るまでは目の様子は顔なし", () => {
  const practice = createPractice(SETTINGS)
  assert.deepEqual(practice.view(), { step: "select", note: null, highlightedKey: PRACTICE_KEY, eyePhase: "noface" })
})

test("長いまばたきで練習の項目を選ぶと、保持時間に届いた所で合図（holdReached）が 1 回出て、「いいえで取り消す練習」に進む", () => {
  const practice = createPractice(SETTINGS)
  const cam = driver(practice)
  cam.run(0, 400, OPEN)
  assert.equal(practice.view().eyePhase, "open")
  cam.chooseWhenLit(450, PRACTICE_KEY)
  assert.equal(cam.holds, 1)
  assert.equal(practice.view().step, "cancel")
})

test("ふつうのまばたき（短い閉眼）では選ばれず、合図も出ない", () => {
  const practice = createPractice(SETTINGS)
  const cam = driver(practice)
  cam.run(0, 400, OPEN)
  cam.run(450, 600, CLOSED)
  cam.run(650, 1500, OPEN)
  assert.equal(cam.holds, 0)
  assert.equal(practice.view().step, "select")
})

test("取り消す練習では「いいえ」から光る。「いいえ」を選べたら練習はおしまい（done）", () => {
  const practice = createPractice(SETTINGS)
  const cam = driver(practice)
  cam.run(0, 400, OPEN)
  let t = cam.chooseWhenLit(450, PRACTICE_KEY)
  assert.equal(practice.view().highlightedKey, null)
  t = cam.chooseWhenLit(t + FRAME_MS, "confirm:no")
  assert.deepEqual(practice.view(), { step: "done", note: null, highlightedKey: null, eyePhase: practice.view().eyePhase })
  assert.equal(cam.holds, 2)
})

test("取り消す練習で「はい」を選んだ時は、何も送らず、選ぶ練習からやり直す（note: yes）", () => {
  const practice = createPractice(SETTINGS)
  const cam = driver(practice)
  cam.run(0, 400, OPEN)
  let t = cam.chooseWhenLit(450, PRACTICE_KEY)
  t = cam.chooseWhenLit(t + FRAME_MS, "confirm:yes")
  assert.equal(practice.view().step, "select")
  assert.equal(practice.view().note, "yes")
  // やり直したあとも、そのまま練習を続けられる
  t = cam.chooseWhenLit(t + FRAME_MS, PRACTICE_KEY)
  assert.equal(practice.view().step, "cancel")
  assert.equal(practice.view().note, null)
})

test("取り消す練習で何も選ばずに時間切れになったら、選ぶ練習へ戻る（note: timeout）", () => {
  const practice = createPractice(SETTINGS)
  const cam = driver(practice)
  cam.run(0, 400, OPEN)
  const t = cam.chooseWhenLit(450, PRACTICE_KEY)
  cam.run(t + FRAME_MS, t + 12000, OPEN)
  assert.equal(practice.view().step, "select")
  assert.equal(practice.view().note, "timeout")
})

test("目を開けたまま長く待っても、休止にならず練習の項目が光り続ける", () => {
  const practice = createPractice(SETTINGS)
  const cam = driver(practice)
  cam.run(0, 60000, OPEN)
  assert.equal(practice.view().highlightedKey, PRACTICE_KEY)
  assert.equal(practice.view().step, "select")
})

test("結果が届かない間は tick が見張りになり、使える結果が 500ms 来なければ準備中に戻る", () => {
  const practice = createPractice(SETTINGS)
  const cam = driver(practice)
  cam.run(0, 400, OPEN)
  assert.equal(practice.view().eyePhase, "open")
  practice.tick(950)
  assert.equal(practice.view().eyePhase, "arming")
})

test("やり直しの前に撮った結果（古い札）は使わない", () => {
  const practice = createPractice(SETTINGS)
  const cam = driver(practice)
  cam.run(0, 400, OPEN)
  let t = cam.chooseWhenLit(450, PRACTICE_KEY)
  // 「はい」に向けて閉じ始めたフレームを撮っておき、選んでやり直したあとに届ける
  while (practice.view().highlightedKey !== "confirm:yes") {
    cam.shot(t, OPEN)
    t += FRAME_MS
  }
  const oldTag = practice.tag()
  t = cam.run(t, t + 1000, CLOSED)
  cam.shot(t + FRAME_MS, OPEN)
  assert.equal(practice.view().note, "yes")
  const before = practice.view()
  const late = { ...oldTag, capturedAt: t + 60, seq: 100000, faceDetected: true, leftScore: CLOSED, rightScore: CLOSED, face: { x: 0.5, y: 0.5, size: 0.3 } }
  practice.frame(t + 70, late)
  assert.deepEqual(practice.view(), before)
})

test("練習がおしまいになったあとは、届いた結果を使わない", () => {
  const practice = createPractice(SETTINGS)
  const cam = driver(practice)
  cam.run(0, 400, OPEN)
  let t = cam.chooseWhenLit(450, PRACTICE_KEY)
  t = cam.chooseWhenLit(t + FRAME_MS, "confirm:no")
  const holds = cam.holds
  cam.run(t + FRAME_MS, t + 3000, CLOSED)
  assert.equal(practice.view().step, "done")
  assert.equal(cam.holds, holds)
})

// ---- 声（settings.voice）。段階の説明（intro・confirm）と、光る項目の名前を読み終わるまで次へ進めない ----
const VOICED = { ...SETTINGS, voice: true }

test("声: 選ぶ練習は、説明（intro）を読み終わってから練習の項目を光らせ、その名前の待ち（item）を作る", () => {
  const practice = createPractice(VOICED)
  assert.equal(practice.view().highlightedKey, null)
  assert.deepEqual({ ...practice.hold(), id: 0 }, { id: 0, reason: "intro", key: null })
  const cam = driver(practice)
  cam.run(0, 3000, OPEN)
  assert.equal(practice.view().highlightedKey, null)
  practice.voiceEnded(practice.hold().id)
  cam.shot(3050, OPEN)
  assert.equal(practice.view().highlightedKey, PRACTICE_KEY)
  assert.equal(practice.hold().reason, "item")
  assert.equal(practice.hold().key, PRACTICE_KEY)
})

test("声: 取り消す練習に入ると説明（confirm）の待ち。読み終わってから「いいえ」を光らせる。おしまい（done）になったら待ちは無い", () => {
  const practice = createPractice(VOICED)
  const cam = driver(practice)
  // 待ちは、読み始めた上限（2 秒）で外れる
  practice.voiceStarted(practice.hold().id, 2000)
  let t = cam.run(0, 2100, OPEN)
  practice.voiceEnded(practice.hold().id)
  t = cam.chooseWhenLit(t + FRAME_MS, PRACTICE_KEY)
  assert.equal(practice.view().step, "cancel")
  assert.equal(practice.hold().reason, "confirm")
  cam.run(t + FRAME_MS, t + 3000, OPEN)
  assert.equal(practice.view().highlightedKey, null)
  practice.voiceEnded(practice.hold().id)
  cam.shot(t + 3050, OPEN)
  assert.equal(practice.view().highlightedKey, "confirm:no")
  practice.voiceEnded(practice.hold().id)
  cam.chooseWhenLit(t + 3100, "confirm:no")
  assert.equal(practice.view().step, "done")
  assert.equal(practice.hold(), null)
})

test("声: 「はい」を選んでやり直す時も、説明（intro）から読む", () => {
  const practice = createPractice(VOICED)
  const cam = driver(practice)
  practice.voiceEnded(practice.hold().id)
  let t = cam.chooseWhenLit(0, PRACTICE_KEY)
  practice.voiceEnded(practice.hold().id)
  cam.shot(t + FRAME_MS, OPEN)
  for (let i = 0; i < 400 && practice.view().highlightedKey !== "confirm:yes"; i++) {
    if (practice.hold()) practice.voiceEnded(practice.hold().id)
    t += FRAME_MS
    cam.shot(t, OPEN)
  }
  t = cam.chooseWhenLit(t + FRAME_MS, "confirm:yes")
  assert.equal(practice.view().note, "yes")
  assert.equal(practice.hold().reason, "intro")
  assert.equal(practice.view().highlightedKey, null)
})

test("声が無い設定（今まで）では、待ちを作らず、すぐ練習の項目を光らせる", () => {
  const practice = createPractice(SETTINGS)
  assert.equal(practice.hold(), null)
  assert.equal(practice.view().highlightedKey, PRACTICE_KEY)
})
