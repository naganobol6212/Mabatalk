// まばたき入力の推論を動かす module Worker の入口（new Worker(url, { type: "module" })）。
// MediaPipe はここでだけ読み込む（全画面共通の application.js には混ぜない）。esbuild が app/assets/builds/ に書き出す。
//
// 画面（camera_switch_controller）とのやりとり:
//   受け取る { type: "init", wasmBase, modelUrl, delegate: "GPU" | "CPU" }
//     返す { type: "ready" } / { type: "initError", error }
//   受け取る { type: "frame", seq, timestamp, bitmap }
//     返す { type: "result", seq, ...summarizeFace の形 } / 推論に失敗した時は { type: "result", seq, error }
//     bitmap は使い終わったら必ず閉じる。timestamp は detectForVideo に渡す増え続ける値（画面で撮った時刻）
// 返すのはまとめた数字だけ（blink/face_summary.js）。映像も顔の点も返さない・残さない。
// この Worker からの通信は、同じサイトだけに限る（blink/same_origin_fetch.js）。
// GPU で作れない・動かない時に CPU で作り直すのは、画面の側が Worker ごと作り直して行う（同じ Worker の中では作り直さない）。
import { FaceLandmarker, FilesetResolver } from "@mediapipe/tasks-vision"
import { summarizeFace } from "./blink/face_summary.js"
import { sameOriginFetch } from "./blink/same_origin_fetch.js"

// MediaPipe が使用状況を Google へ送る通信を止める（同じサイトの WASM・モデルだけ読む）。
// MediaPipe が fetch を呼ぶのは init のあとなので、ここで置き換えれば間に合う（呼ぶたびに self.fetch を見る）
self.fetch = sameOriginFetch(self.fetch.bind(self), self.location.href)

let landmarker = null

self.onmessage = ({ data }) => {
  if (data?.type === "init") init(data)
  if (data?.type === "frame") detect(data)
}

async function init({ wasmBase, modelUrl, delegate }) {
  try {
    const fileset = await FilesetResolver.forVisionTasks(wasmBase, true)
    landmarker = await FaceLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: modelUrl, delegate },
      runningMode: "VIDEO",
      numFaces: 1,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: false,
      ...(delegate === "GPU" ? { canvas: new OffscreenCanvas(1, 1) } : {})
    })
    self.postMessage({ type: "ready" })
  } catch (error) {
    self.postMessage({ type: "initError", error: String(error?.message ?? error) })
  }
}

function detect({ seq, timestamp, bitmap }) {
  try {
    if (!landmarker) throw new Error("not ready")
    self.postMessage({ type: "result", seq, ...summarizeFace(landmarker.detectForVideo(bitmap, timestamp)) })
  } catch (error) {
    self.postMessage({ type: "result", seq, error: String(error?.message ?? error) })
  } finally {
    bitmap?.close?.()
  }
}
