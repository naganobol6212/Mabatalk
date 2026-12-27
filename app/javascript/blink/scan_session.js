// スキャン画面の状態（scan_controller が持つ）。DOM もタイマーも通信も時計も持たず、
// 「今の状態 + 入力」から「次の状態 + してほしいこと（effects）」を返すだけ。
//
// phase（scanView(state).screen で読める）:
//   idle 開始前・介助者が止めた（届いたか分からない送信があれば pending に残したまま止まる）/ running スキャン中（中身は scan_sequencer: scanning・confirming・paused）/
//   suspended 画面が隠れている（戻ったら先頭から再開する）/ sending 送信中 / done 完了表示 /
//   unknown 届いたか確認できない / halted 介助者を呼ぶ（読み込み直すまで動かない）
//
// 入力:
//   { type: "start", intro? } / { type: "stop" }  介助者の「開始」「停止」。intro: 始めの説明を読んでから光らせる（settings.voice の時だけ効く）
//   { type: "voiceStarted", id, maxMs } / { type: "voiceEnded", id }  声の待ち（scanView の voiceHold）を読み始めた・読み終わった
//                                               （scan_sequencer へそのまま渡す。スキャン中だけ）
//   { type: "announceStarted", now, maxMs } / { type: "announceEnded" }  決まった時の読み上げ（announce）を読み始めた・読み終わった。
//                                               読んでいる間（読み始めから maxMs まで）は、完了表示から先頭へ戻らない
//                                               （先頭の名前の声で「伝えました」を切らない）。どの phase でも受け取る
//   { type: "suspend" } / { type: "resume" }    画面が隠れた / 戻った
//   { type: "switch", now, phase, events, stalled? }  入力源の結果（キー・タップだけの時は key_switch、
//                                               カメラ中は blink_source）。events の select を決定として使い、phase で時計を進める。
//                                               phase と stalled は待ちの表示にも使う（時計の進め方には stalled を使わない）
//   { type: "sendResult", now, attempt, outcome }  送信の返事（outcome は sendOutcome の戻り）
//   { type: "retry" }                           介助者の「もう一度送る」
//   { type: "clearDraft" }                      介助者の「文を消す」（文字盤だけ）。スキャン中は止めずに文を空にして先頭から、
//                                               止まっている・隠れている時は文を空にするだけ。送信中・確認できない時は何もしない
//   { type: "camera", status }                  カメラの状態。off（使っていない＝キー・タップだけ）/
//                                               starting（準備中）/ running（結果が届き始めた）。どの phase でも受け取る。
//                                               starting・running を受け取ると cameraLost を消す
//   { type: "cameraLost" }                      カメラでスキャン中に、カメラ・Worker が途中で止まった（介助者が止めたのではない）。
//                                               キーの時計で黙って進めないよう、スキャン中なら休止にする。送信中・完了表示・
//                                               確認できません・隠れている間なら覚えておき、次にスキャンへ戻る時に休止で始める。
//                                               休止から戻る（タップ・キー、またはカメラを取り直したあとの長いまばたき）か、
//                                               介助者が停止するまで cameraLost（scanView にも出す）を持つ
//
// effects:
//   { type: "announce", flowItemKey, outcome }  決まった定型文を読み上げる。同じ決定で 1 回だけ出す（送り直しでも出し直さない）。
//                                      outcome: saved … 記録できたと分かった（「〇〇を伝えました」）
//                                               unsure … 「はい」から FIXED.announceWaitMs たっても返事が無い・届いたか分からない・
//                                                        介助者を呼ぶ（「〇〇と伝えています。介助者の方は、画面を見てください」。
//                                                        光っただけの名前と、本人が伝えた文を、そばの人が取り違えないように必ず読む）
//                                      停止した時は出さない。送信中に画面が隠れた時は、隠れている間は出さず、
//                                      戻って「確認できません」を出す時に、まだ読んでいなければ unsure を 1 回出す
//   { type: "send", attempt, flowItemKey, submissionId, text? }  記録を送る。返事は同じ attempt を付けて sendResult で返す
//                                      text は文字盤の文（確定の confirmed に text がある時だけ。announce にも同じ text を付ける）
//   { type: "cancelSend" }   送信中の通信を打ち切る
//   { type: "resetInput" }   入力源を最初の状態に戻す（前の押下・閉眼を持ち越さない）
//
// 送信ID は「はい」を決めた時に 1 回だけ作り、送り直しでも同じ値を使う。
// 「止める」（入力を受けない）と「届いたか」（pending）は別に持つ: 記録できた・介助者を呼ぶ、のどちらかの
// 返事が来るまで pending は消さない。送信中・「確認できません」で停止しても残し、次の「開始」は
// スキャンではなく「確認できません」に戻す（消すと、次の「はい」が新しい送信ID になり二重に記録される）。
// attempt は送信のたびに進む通し番号。止めたあと・送り直したあとに届いた古い返事を見分けて捨てる。
//
// 作りかけの文（draft。文字盤 = kana_sequencer の時だけ。ほかの順送りでは null）:
//   順送りの状態の text を写して持ち、やり直し（restart）の時に startScan へ text として渡して持ち越す。
//   休止・画面が隠れた・カメラが止まった・介助者の停止・届いたか分からない時は消さない。
//   消すのは、記録できた（saved）時と、介助者の「文を消す」（clearDraft）と、文字盤の「全部消す」だけ。
//
// 待ちの表示（scanView(state).wait）: カメラ中に、スキャンの時計が止まっている理由。出すのはスキャン中だけ。
//   camera  … カメラの準備中（starting）。すぐ出す
//   stalled … 使える結果が届いていない（入力源の stalled）
//   noface  … 顔が見えない（phase が noface）
//   eyes    … 目が開くのを待っている（phase が arming / rest）。休止中は出さない（目を開けても動き出さないため）
//   stalled・noface・eyes は、時計が止まってから FIXED.waitNoticeMs 続いた時だけ出す。
//   止まっていた時間は、理由が変わっても数え続け、時計が動ける phase に戻るか、カメラの状態が変わったら数え直す。
//   閉眼中・決定待ち・安定待ちでは出さない（本人が自分で閉じている時と、決定の直後）。
//   キー・タップだけの時（camera が off）は出さない。

import { DEFAULTS, FIXED } from "./config.js"
import * as singleSequencer from "./scan_sequencer.js"

const isPositive = (value) => typeof value === "number" && Number.isFinite(value) && value > 0
const isCount = (value) => Number.isInteger(value) && value > 0

// キー入力で使う設定の名前と、上書きを受け付ける条件。
// まばたきのしきい値・使う目・保持時間はここに無い（キー入力では使わない。PR3b で調整結果から作る）。
// 上書きは system spec が時間を短くするためのもので、調整範囲（RANGES）では確かめない。
const TIMING = {
  stepMs: isPositive,
  // 先頭の項目の時間は、1 項目の時間より短くしない（PR1 の決まり）
  firstStepRatio: (value) => isPositive(value) && value >= 1,
  autoPauseRounds: isCount,
  confirmRounds: isCount,
  refractoryMs: isPositive,
  doneMs: isPositive
}

export function timingSettings(overrides) {
  const given = overrides && typeof overrides === "object" ? overrides : {}
  return Object.fromEntries(
    Object.entries(TIMING).map(([name, accepts]) => [name, accepts(given[name]) ? given[name] : DEFAULTS[name]])
  )
}

export const CAMERA_STATUSES = Object.freeze(["off", "starting", "running"])
// 時計が止まっていて、待ちの理由を出しうる phase（閉眼中・決定待ち・安定待ちは入れない）
const WAITING_PHASES = ["noface", "arming", "rest"]
// 開始・やり直しのたびに戻す、入力源から受け取った目の様子
const NO_EYE = { eyePhase: null, stalled: false, stoppedSince: null, eyeAt: null }

const HALT_REASONS = { 401: "unauthorized", 403: "forbidden", 404: "notFound", 409: "conflict", 422: "reload", 429: "rateLimited" }

// 送信の返事（状態コードと JSON の中身）を、画面の動きに読み替える。
// 通信エラー・時間切れで返事が無い時は null / undefined を渡す。
export function sendOutcome(response) {
  const reason = HALT_REASONS[response?.status]
  if (reason) return { kind: "halt", reason }
  const saved = response?.status === 200 || response?.status === 201
  const name = response?.body?.name
  if (!saved || typeof name !== "string" || name === "") return { kind: "unknown" }
  return { kind: "saved", name, savedToHistory: response.body.saved_to_history === true }
}

// items: [{ key, kind? }]（scan_sequencer と同じ）。newSubmissionId: 送信ID を作る関数（crypto.randomUUID）
// sequencer: 順送りの部品（startScan・highlightedKey・pauseScan・stepScan を持つ物）。渡さなければ scan_sequencer。
//   カテゴリ → 項目の 2 段は category_sequencer を渡す（items はその形のカテゴリ）。送信・確認・完了の決まりは同じ
export function createScanSession({ items, settings, newSubmissionId, sequencer }) {
  const started = (sequencer ?? singleSequencer).startScan(items, settings)
  if (!started.ok) return started
  return {
    ok: true,
    state: {
      ...(sequencer ? { sequencer } : {}),
      items,
      settings,
      newSubmissionId,
      phase: "idle",
      scan: null,
      pending: null,
      attempt: 0,
      failures: 0,
      done: null,
      doneUntil: null,
      haltReason: null,
      camera: "off",
      cameraLost: false,
      announcement: null,
      announceUntil: null,
      draft: draftOf(started.state, null),
      ...NO_EYE
    }
  }
}

// 画面に出すもの。
// eyePhase: 入力源から最後に受け取った phase / generation: 画面の世代（入力源へ渡し、撮る時の札にも使う）。
// どちらもスキャン中でなければ null
export function scanView(state) {
  const { highlightedKey } = sequencerOf(state)
  const running = state.phase === "running"
  return {
    screen: running ? state.scan.mode : state.phase === "suspended" ? "idle" : state.phase,
    highlightedKey: running ? highlightedKey(state.scan) : null,
    pendingKey: running ? state.scan.pendingKey : state.pending?.flowItemKey ?? null,
    done: state.done,
    haltReason: state.haltReason,
    failures: state.failures,
    eyePhase: running ? state.eyePhase : null,
    generation: running ? state.scan.generation : null,
    wait: running ? waitReason(state) : null,
    cameraLost: state.cameraLost,
    voiceHold: running ? voiceHold(state.scan, highlightedKey) : null,
    draft: state.draft
  }
}

// 順送りの状態が文（text）を持っていれば、その文。持っていなければ（文字盤でなければ）fallback
function draftOf(scan, fallback) {
  return typeof scan?.text === "string" ? scan.text : fallback
}

function sequencerOf(state) {
  return state.sequencer ?? singleSequencer
}

// 声の待ち。key は読む名前の持ち主（item は光っている項目・confirm は選んだ定型文・intro はなし）。
// 文字盤の announce（選んだ結果を読む）は、読む中身（announce）も付ける
function voiceHold(scan, highlightedKey) {
  if (!scan.hold) return null
  const key = scan.hold.reason === "item" ? highlightedKey(scan) : scan.hold.reason === "confirm" ? scan.pendingKey : null
  const hold = { id: scan.hold.id, reason: scan.hold.reason, key }
  return scan.hold.announce ? { ...hold, announce: scan.hold.announce } : hold
}

function waitReason(state) {
  if (state.camera === "off") return null
  if (state.camera === "starting") return "camera"
  if (state.stoppedSince === null || state.eyeAt - state.stoppedSince < FIXED.waitNoticeMs) return null
  if (state.stalled) return "stalled"
  if (state.eyePhase === "noface") return "noface"
  return state.scan.mode === "paused" ? null : "eyes"
}

export function stepScanSession(state, input) {
  if (input.type === "camera") return onCamera(state, input)
  if (input.type === "announceStarted") return { state: { ...state, announceUntil: input.now + input.maxMs }, effects: [] }
  if (input.type === "announceEnded") return { state: { ...state, announceUntil: null }, effects: [] }
  if (input.type === "cameraLost") return onCameraLost(state)
  const handler = handlers[input.type]?.[state.phase]
  return handler ? handler(state, input) : { state, effects: [] }
}

// カメラの状態が変わったら、止まっていた時間を数え直す（始まったばかりのカメラで「顔が見えません」を出さない）
function onCamera(state, { status }) {
  if (!CAMERA_STATUSES.includes(status)) return { state, effects: [] }
  const cameraLost = status === "off" ? state.cameraLost : false
  return { state: { ...state, camera: status, cameraLost, stoppedSince: null }, effects: [] }
}

// 止まっている時（idle）・介助者を呼ぶ時（halted）は何もしない（次の「開始」はふつうにスキャンする）
function onCameraLost(state) {
  if (state.phase === "idle" || state.phase === "halted") return { state, effects: [] }
  if (state.phase !== "running") return { state: { ...state, cameraLost: true }, effects: [] }
  return { state: { ...state, ...NO_EYE, cameraLost: true, scan: sequencerOf(state).pauseScan(state.scan) }, effects: [RESET_INPUT] }
}

// 入力源から受け取った目の様子を覚える。時計が止まった時刻は、止まっているあいだ持ち続ける
function watchEye(state, { now, phase, stalled = false }) {
  const stopped = stalled || WAITING_PHASES.includes(phase)
  return { eyePhase: phase, stalled, stoppedSince: stopped ? state.stoppedSince ?? now : null, eyeAt: now }
}

const RESET_INPUT = { type: "resetInput" }
const CANCEL_SEND = { type: "cancelSend" }

// スキャンを先頭からやり直す（前の候補・確認の途中・入力源の状態を持ち越さない）。
// カメラが途中で止まったあとなら、休止で始める（キーの時計で黙って進めない）
function restart(state, intro = false) {
  const { startScan, pauseScan } = sequencerOf(state)
  const started = startScan(state.items, state.settings, state.draft === null ? { intro } : { intro, text: state.draft }).state
  const scan = state.cameraLost ? pauseScan(started) : started
  return {
    state: { ...state, ...NO_EYE, phase: "running", scan, pending: null, done: null, doneUntil: null, announcement: null,
      announceUntil: null },
    effects: [RESET_INPUT]
  }
}

function toIdle(state) {
  return {
    state: {
      ...state, phase: "idle", scan: null, pending: null, done: null, doneUntil: null, failures: 0, attempt: state.attempt + 1,
      cameraLost: false, announcement: null, announceUntil: null
    },
    effects: [CANCEL_SEND, RESET_INPUT]
  }
}

// 届いたか分からない送信を残したまま止める。failures: これまでに「届いたか分からない」で終わった回数
function toIdleKeepingPending(state, failures) {
  return {
    state: { ...state, phase: "idle", scan: null, failures, attempt: state.attempt + 1, cameraLost: false, announcement: null,
      announceUntil: null },
    effects: [CANCEL_SEND, RESET_INPUT]
  }
}

function send(state, pending) {
  const attempt = state.attempt + 1
  return {
    state: { ...state, phase: "sending", scan: null, pending, attempt },
    effects: [{ type: "send", attempt, ...pending }]
  }
}

function onSwitchWhileRunning(state, input) {
  const { now, phase, events } = input
  let scan = state.scan
  const outputs = []
  const apply = (stepInput) => {
    const stepped = sequencerOf(state).stepScan(scan, stepInput, state.settings)
    scan = stepped.state
    outputs.push(...stepped.events)
  }
  // 順番は scan_sequencer.js の先頭の決まりどおり: 決定を渡してから、最後に時計
  for (const event of events) if (event.type === "select") apply({ type: "select", now, key: event.key })
  apply({ type: "tick", now, eyePhase: phase })

  const confirmed = outputs.find((output) => output.type === "confirmed")
  // 休止から戻ったら、カメラが止まったことの知らせは消す
  const cameraLost = state.cameraLost && scan.mode === "paused"
  const draft = draftOf(scan, state.draft)
  if (!confirmed) return { state: { ...state, ...watchEye(state, input), scan, cameraLost, draft }, effects: [] }
  const text = typeof confirmed.text === "string" ? { text: confirmed.text } : {}
  const sent = send({ ...state, draft }, { flowItemKey: confirmed.key, submissionId: state.newSubmissionId(), ...text })
  const announcement = { flowItemKey: confirmed.key, dueAt: now + FIXED.announceWaitMs, spoken: false, ...text }
  return { state: { ...sent.state, announcement }, effects: sent.effects }
}

// 決まった定型文の読み上げを、まだなら 1 回だけ出す
function announce(state, outcome) {
  const announcement = state.announcement
  if (!announcement || announcement.spoken) return { state, effects: [] }
  return {
    state: { ...state, announcement: { ...announcement, spoken: true } },
    effects: [{ type: "announce", flowItemKey: announcement.flowItemKey, outcome, ...textOf(announcement) }]
  }
}

function textOf(entry) {
  return typeof entry.text === "string" ? { text: entry.text } : {}
}

// 送信中の時計。返事を待ちすぎたら「伝えています」を読む（送信はそのまま待つ）
function onSwitchWhileSending(state, { now }) {
  if (!state.announcement || now < state.announcement.dueAt) return { state, effects: [] }
  return announce(state, "unsure")
}

function onSendResult(state, { now, attempt, outcome }) {
  if (attempt !== state.attempt) return { state, effects: [] }
  if (outcome.kind === "saved") {
    const done = { name: outcome.name, savedToHistory: outcome.savedToHistory }
    // 記録できたら作りかけの文を空にする（文字盤の時だけ。ほかは null のまま）
    const draft = state.draft === null ? null : ""
    return announce({ ...state, phase: "done", pending: null, failures: 0, done, doneUntil: now + state.settings.doneMs, draft }, "saved")
  }
  if (outcome.kind === "halt") {
    return announce({ ...state, phase: "halted", pending: null, haltReason: outcome.reason }, "unsure")
  }
  return announce({ ...state, phase: "unknown", failures: state.failures + 1 }, "unsure")
}

// 介助者の「文を消す」（文字盤だけ）。スキャン中は止めずに、空の文で先頭からやり直す。
// 休止中は休止のまま（再開の操作なしに動き出さない。カメラが止まった知らせも残す）
function clearDraft(state) {
  if (state.draft === null || state.pending) return { state, effects: [] }
  const cleared = { ...state, draft: "" }
  if (state.phase !== "running") return { state: cleared, effects: [] }
  const { startScan, pauseScan } = sequencerOf(state)
  const started = startScan(state.items, state.settings, { text: "" }).state
  const scan = state.scan.mode === "paused" ? pauseScan(started) : started
  return { state: { ...cleared, ...NO_EYE, scan }, effects: [RESET_INPUT] }
}

// 声の読み始め・読み終わりは、スキャン中だけ scan_sequencer へ渡す
function onVoice(state, input) {
  return { state: { ...state, scan: sequencerOf(state).stepScan(state.scan, input, state.settings).state }, effects: [] }
}

// 入力ごとの「どの phase の時に、どうするか」。ここに無い組み合わせは何もしない。
const handlers = {
  start: { idle: (state, input) => (state.pending ? { state: { ...state, phase: "unknown" }, effects: [] } : restart(state, input.intro === true)) },

  voiceStarted: { running: onVoice },
  voiceEnded: { running: onVoice },

  stop: {
    running: toIdle,
    suspended: toIdle,
    done: toIdle,
    // 返事を待たずに打ち切る（サーバーが保存を終えているかもしれない）
    sending: (state) => toIdleKeepingPending(state, state.failures + 1),
    unknown: (state) => toIdleKeepingPending(state, state.failures)
  },

  suspend: {
    running: (state) => ({ state: { ...state, phase: "suspended", scan: null }, effects: [RESET_INPUT] }),
    done: (state) => ({ state: { ...state, phase: "suspended", done: null, doneUntil: null }, effects: [RESET_INPUT] }),
    // 返事を待たずに打ち切る。届いたかは分からないので、戻った時に「確認できません」で介助者に任せる。
    // 決まった文をまだ読んでいなければ覚えておき、戻った時に読む（隠れている間に読んでも、だれにも届かない）
    sending: (state) => ({
      state: { ...state, phase: "unknown", failures: state.failures + 1, attempt: state.attempt + 1 },
      effects: [CANCEL_SEND]
    })
  },

  resume: {
    suspended: (state) => restart(state),
    // 送信中に隠れて「確認できません」になった時、まだ読んでいない決まった文を、戻った時に 1 回読む
    unknown: (state) => announce(state, "unsure")
  },

  switch: {
    running: onSwitchWhileRunning,
    sending: onSwitchWhileSending,
    // 決まった時の読み上げが続いている間（上限つき）は、先頭へ戻らない
    done: (state, { now }) => (now >= state.doneUntil && !(state.announceUntil !== null && now < state.announceUntil)
      ? restart(state)
      : { state, effects: [] })
  },

  sendResult: { sending: onSendResult },

  retry: { unknown: (state) => send(state, state.pending) },

  clearDraft: { idle: clearDraft, suspended: clearDraft, running: clearDraft }
}
