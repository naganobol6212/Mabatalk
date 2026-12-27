// まばたき入力の初期値と調整範囲を1か所にまとめる。
// 閉じ/開きのしきい値はここに置かない。人によって違うので、調整（calibration.js）して初めて決まる。

export const EYES = Object.freeze(["both", "right", "left"])

export const DEFAULTS = Object.freeze({
  eye: "both",
  holdMs: 800,
  armingMs: 300,
  refractoryMs: 800,
  restMs: 5000,
  faceLostGraceMs: 300,
  stepMs: 2000,
  firstStepRatio: 1.5,
  autoPauseRounds: 3,
  confirmRounds: 2,
  doneMs: 4000,
  calibrationStaleHours: 12
})

export const RANGES = Object.freeze({
  holdMs: Object.freeze({ min: 400, max: 3000, step: 100 }),
  closeThreshold: Object.freeze({ min: 0.2, max: 0.9 }),
  armingMs: Object.freeze({ min: 200, max: 1000 }),
  refractoryMs: Object.freeze({ min: 300, max: 2000 }),
  restMs: Object.freeze({ min: 3000, max: 15000 }),
  faceLostGraceMs: Object.freeze({ min: 100, max: 1000 }),
  stepMs: Object.freeze({ min: 800, max: 5000 }),
  firstStepRatio: Object.freeze({ min: 1, max: 2 }),
  autoPauseRounds: Object.freeze({ min: 1, max: 10, step: 1 }),
  confirmRounds: Object.freeze({ min: 1, max: 5, step: 1 }),
  doneMs: Object.freeze({ min: 2000, max: 10000 }),
  calibrationStaleHours: Object.freeze({ min: 1, max: 48 })
})

// 目の「閉じ具合」のスコアと、そのしきい値が取りうる範囲
export const SCORE_RANGE = Object.freeze({ min: 0, max: 1 })

// 利用者が調整しない値
export const FIXED = Object.freeze({
  maxFrameGapMs: 250,
  maxResultAgeMs: 300,
  watchdogMs: 500,
  // 記録の送信は、これだけ待って返事が無ければ「届いたか確認できません」にする
  sendTimeoutMs: 10000,
  // カメラ中に時計が止まってから、これだけ続いたら待ちの理由を出す（ふつうの準備中は 300ms で終わるので、
  // 毎回出してちらつかないように待つ）。設計書に数値の根拠が無いための仮の値で、実機で決め直す
  waitNoticeMs: 1000,
  // 顔の連続性。設計書に数値が無いための仮の値で、実機の記録を見て決め直す。
  // 直前のフレームから、顔の中心が「顔の大きさ × 0.5」より大きく動くか、
  // 顔の大きさが 1.3 倍（または 1/1.3）を超えて変わったら、別の顔に切り替わった疑いとみなす。
  faceShiftRatio: 0.5,
  faceSizeRatio: 1.3,
  // 声で読むあいだ次へ進めない時の上限（読み終わりの知らせが届かない端末で止まり続けないため）。
  // 文の長さから決める: speechBaseMs + 1 文字あたり speechPerCharMs、ただし speechMaxMs まで（speechLimitMs）。
  // 日本語の読み上げはふつう 1 秒に 6〜8 文字なので、1 文字 250ms は 2 倍近いゆとり。仮の値で、iPad で決め直す
  speechBaseMs: 2000,
  speechPerCharMs: 250,
  speechMaxMs: 12000,
  // 読み上げを止めた（cancel）すぐあとに読むと無視される端末（iPad の Safari）があるので、少し空けてから読む
  speechAfterCancelMs: 100,
  // 「はい」で決めてから、記録できた返事をこれだけ待つ。届かなければ「〇〇と伝えています。…」と読む
  announceWaitMs: 2000
})

// 声で読む文の、待つ上限（FIXED.speech*）
export function speechLimitMs(text) {
  const length = typeof text === "string" ? [...text].length : 0
  return Math.min(FIXED.speechBaseMs + FIXED.speechPerCharMs * length, FIXED.speechMaxMs)
}

export const THRESHOLD_RULES = Object.freeze({
  closeRatio: 0.6,
  openRatio: 0.25,
  // 閉じしきい値 − 開きしきい値 ≧ 0.1（ちょうど 0.1 は通す）
  minGap: 0.1,
  // C − O ≧ 0.29（ちょうど 0.29 は通す。この時しきい値の差がほぼ 0.1 になる）
  minContrast: 0.29,
  holdRestMarginMs: 1000,
  // 閉眼中（保持時間に届く前）に、しきい値のあいだにいてよい時間の合計 = 保持時間 × この割合（800ms なら 240ms）。
  // 超えたら長いまばたきとして数えない（ちょうどは通す）。利用者は調整しない固定値。
  // 0.3 は合成した列で決めた仮の値で、実機（iPad）の計測で決め直す。
  holdShallowRatio: 0.3
})

export const CALIBRATION = Object.freeze({
  storageKey: "mabatalk.blink.v1",
  version: 1,
  // 3 秒の計測のうち、少なくともこれだけ有効なフレームが要る（約 10fps 相当）
  minFrames: 30,
  // ばらつきの重なりを見る時、開いた目は上位 1 割、閉じた目は下位 1 割を外れ値として除く
  // （40 件なら 4 件ずつ。件数 × 0.1 の端数は切り捨て）
  outlierRatio: 0.1,
  // 開いた目・閉じた目をそれぞれ測る長さ（設計書の 3 秒）と、合図の音のあと測り始めるまでの待ち
  // （音を聞いてから目を動かす間。待ちは仮の値で、実機で決め直す）
  measureMs: 3000,
  settleMs: 700,
  // 保存値に入れる、調整のやり方とモデルの版。版が変わった保存値は使わない（checkSavedCalibration）
  method: "open-closed-3s",
  modelVersion: "face_landmarker-float16-1@tasks-vision-1.2.3"
})

// カメラと推論（camera_switch_controller）。利用者が調整しない値
export const CAMERA = Object.freeze({
  // 推論へ画像を送る間隔の下限（毎秒 15 回が目標。前の推論の結果が届くまで次は送らない）
  frameIntervalMs: 66,
  // 送った画像の結果がこれだけ届かなければ、待つのをやめて次を送る。
  // 判定の見張り（結果が 500ms 来なければ準備中へ）は、これとは別に blink_switch が持つ
  resultTimeoutMs: 2000,
  // 最初の読み込み（WASM とモデル）をこれだけ待つ。過ぎたら読み込みに失敗したとみなす（仮の値）
  loadTimeoutMs: 90000
})
