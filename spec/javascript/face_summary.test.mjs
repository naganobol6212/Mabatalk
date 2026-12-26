// 推論の結果を、まばたき判定へ渡す形にまとめる部分（face_summary）のテスト。
// Worker の中で MediaPipe の戻りを小さくし、画面で撮った時の札を付けてフレームにする。
import { test } from "node:test"
import assert from "node:assert/strict"
import { summarizeFace, toBlinkFrame } from "../../app/javascript/blink/face_summary.js"

// MediaPipe の FaceLandmarker（outputFaceBlendshapes: true）が返す形の一部
function landmarkerResult({ points = [{ x: 0.4, y: 0.3 }, { x: 0.6, y: 0.5 }, { x: 0.5, y: 0.6 }], left = 0.1, right = 0.2 } = {}) {
  return {
    faceLandmarks: [points.map((point) => ({ ...point, z: 0 }))],
    faceBlendshapes: [{
      categories: [
        { categoryName: "browDownLeft", score: 0.5 },
        { categoryName: "eyeBlinkLeft", score: left },
        { categoryName: "eyeBlinkRight", score: right }
      ]
    }]
  }
}

test("顔が映っていれば、左右の閉じ具合と、顔の中心・大きさ（縦横の長いほう）を返す", () => {
  const summary = summarizeFace(landmarkerResult())
  assert.equal(summary.faceDetected, true)
  assert.equal(summary.leftScore, 0.1)
  assert.equal(summary.rightScore, 0.2)
  assert.ok(Math.abs(summary.face.x - 0.5) < 1e-9)
  assert.ok(Math.abs(summary.face.y - 0.45) < 1e-9)
  assert.ok(Math.abs(summary.face.size - 0.3) < 1e-9)
})

test("顔の点や画像そのものは返さない（まとめた数字だけ）", () => {
  assert.deepEqual(Object.keys(summarizeFace(landmarkerResult())).sort(), ["face", "faceDetected", "leftScore", "rightScore"])
})

test("顔が映っていなければ、顔なし。スコアは 0（開眼）ではなく null", () => {
  for (const result of [{ faceLandmarks: [], faceBlendshapes: [] }, {}, null, undefined]) {
    assert.deepEqual(summarizeFace(result), { faceDetected: false, leftScore: null, rightScore: null, face: null })
  }
})

test("顔はあるのに目のスコアが無い・数でない時は、そのスコアを null にする", () => {
  const noBlendshapes = { ...landmarkerResult(), faceBlendshapes: [] }
  assert.equal(summarizeFace(noBlendshapes).leftScore, null)
  assert.equal(summarizeFace(noBlendshapes).rightScore, null)
  assert.equal(summarizeFace(noBlendshapes).faceDetected, true)
  assert.equal(summarizeFace(landmarkerResult({ left: Number.NaN })).leftScore, null)
})

test("フレームにするときは、撮った時刻・通し番号・撮った時の札（世代と光っていた項目）を付ける", () => {
  const summary = summarizeFace(landmarkerResult())
  const frame = toBlinkFrame(summary, { capturedAt: 120.5, seq: 7, tag: { generation: "2:1", highlightedKey: "a" } })
  assert.deepEqual(frame, { ...summary, capturedAt: 120.5, seq: 7, generation: "2:1", highlightedKey: "a" })
})

test("札がまだ無い時（スキャン前）は、世代も項目も null", () => {
  const frame = toBlinkFrame(summarizeFace(null), { capturedAt: 1, seq: 0, tag: null })
  assert.equal(frame.generation, null)
  assert.equal(frame.highlightedKey, null)
})

test("あとから Worker が返す項目を足しても（視線・顔の向きなど）、そのままフレームに残る。札と時刻は上書きされない", () => {
  const summary = { ...summarizeFace(landmarkerResult()), gaze: { x: 0.1, y: -0.2 }, capturedAt: -1, seq: -1 }
  const frame = toBlinkFrame(summary, { capturedAt: 10, seq: 3, tag: { generation: "0:0", highlightedKey: "b" } })
  assert.deepEqual(frame.gaze, { x: 0.1, y: -0.2 })
  assert.equal(frame.capturedAt, 10)
  assert.equal(frame.seq, 3)
})
