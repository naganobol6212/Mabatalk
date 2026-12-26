// 推論の結果（MediaPipe の FaceLandmarker の戻り）を、まばたき判定（blink_switch）に渡す形にまとめる。DOM なし。
//
// summarizeFace … Worker（face_worker.js）の中で呼ぶ。画面へ返すのはこの小さな形だけ（映像・顔の点は返さない）:
//   { faceDetected, leftScore, rightScore, face: { x, y, size } | null }
//   leftScore / rightScore … MediaPipe の eyeBlinkLeft / eyeBlinkRight（閉じ具合 0〜1）。使えなければ null（0 = 開眼にしない）
//   face … 顔の点を囲む四角の中心（x, y）と、縦横の長いほう（size）。画像の幅・高さを 1 とした値
// toBlinkFrame … 画面で受け取った時に、撮った時刻・通し番号・撮った時の札（世代と光っていた項目）を付けて、
//   blink_switch の frame にする。Worker があとから項目を足しても（視線・顔の向きなど）、そのまま残す。
//   時刻・通し番号・札は画面の側の値で上書きする（Worker 側の時計や番号は使わない。blink_switch.js の時計の決まり）

const isNumber = (value) => typeof value === "number" && Number.isFinite(value)
const NO_FACE = Object.freeze({ faceDetected: false, leftScore: null, rightScore: null, face: null })

export function summarizeFace(result) {
  const points = result?.faceLandmarks?.[0]
  if (!Array.isArray(points) || points.length === 0) return { ...NO_FACE }

  const scores = {}
  for (const category of result.faceBlendshapes?.[0]?.categories ?? []) scores[category.categoryName] = category.score
  return {
    faceDetected: true,
    leftScore: isNumber(scores.eyeBlinkLeft) ? scores.eyeBlinkLeft : null,
    rightScore: isNumber(scores.eyeBlinkRight) ? scores.eyeBlinkRight : null,
    face: boxOf(points)
  }
}

function boxOf(points) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const { x, y } of points) {
    minX = Math.min(minX, x)
    maxX = Math.max(maxX, x)
    minY = Math.min(minY, y)
    maxY = Math.max(maxY, y)
  }
  return { x: (minX + maxX) / 2, y: (minY + maxY) / 2, size: Math.max(maxX - minX, maxY - minY) }
}

export function toBlinkFrame(summary, { capturedAt, seq, tag }) {
  return {
    ...summary,
    capturedAt,
    seq,
    generation: tag?.generation ?? null,
    highlightedKey: tag?.highlightedKey ?? null
  }
}
