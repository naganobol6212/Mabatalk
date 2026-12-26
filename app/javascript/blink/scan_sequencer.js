// 今どの項目を光らせるかを決める。DOM もタイマーも時計も持たず、
// 「今の状態 + 入力（時刻つき）+ 設定」から「次の状態 + イベント」を返すだけ。
//
// mode（state.mode で読める）:
//   scanning 項目を順に光らせている / confirming 「いいえ/はい」で確認中 /
//   paused 休止中 / finished 「はい」で確定して止まった
//
// 入力:
//   { type: "tick", now, eyePhase }  時計を進める。eyePhase は blink_switch の phase
//   { type: "select", now, key }     blink_switch が出した決定
//   { type: "voiceStarted", id, maxMs }  待ち（hold）の声を読み始めた。maxMs はこの声を待つ上限
//   { type: "voiceEnded", id }           待ちの声を読み終わった（読めなかった・止めた時も）。id が今の待ちと違えば何もしない
//
// イベント:
//   { type: "highlight", key }            光る項目が変わった
//   { type: "confirmStarted", key }       確認に入った
//   { type: "confirmed", key }            「はい」で確定した（送信や読み上げは呼び出し側）
//   { type: "confirmCancelled", reason }  reason: no / timeout
//   { type: "paused", reason }            reason: selected / idle
//   { type: "resumed" }                   休止から戻った
//
// 時計は「開眼（eyePhase が open）を続けて見ていた時間」だけ進む。
// 前の tick と今の tick の両方が開眼だった区間だけを数えるので、
// 閉眼中・顔なし・準備中・安定待ちなどの間と、tick が途切れた間は、残り時間のまま止まる。
// 目を閉じたことを受け取った tick の区間も数えない（閉じた目で固定した候補を、
// 同じ tick の時間切れで取り消さないため）。
// state.generation は画面の状態（mode）が変わるたびに進む。光る項目が移るだけでは進まない。
//
// blink_switch とつなぐ時の呼び出し順（この順を守ること。spec/javascript/blink_scan_integration.test.mjs）:
//   フレームを撮る時:
//     その時点の highlightedKey(state) と state.generation をフレームに付ける
//   結果が届いた時:
//     1. stepBlinkSwitch({ type: "frame", now, currentGeneration, frame })（currentGeneration は今の state.generation）
//     2. 出てきた select イベントを、その場で stepScan の select へ渡す
//     3. 最後に stepScan の tick（eyePhase は 1. のあとの blink_switch の phase）
//   結果が届かないまま時間だけ進める時（定期の tick）:
//     1. 先に stepBlinkSwitch({ type: "tick", now, currentGeneration })（結果が来ているかの見張り）
//     2. その戻りの phase を eyePhase にして stepScan の tick
// どちらの時も、stepScan の tick より先に stepBlinkSwitch を呼ぶ。
// 結果が届いた時に先に tick を呼ぶと、届いたばかりの閉じた目を知らないまま時計が進み、
// 項目の切り替わりや時間切れが先に起きてしまう。
// 届かない時に見張りの tick を飛ばして前の phase のまま stepScan の tick だけ呼ぶと、
// 推論が止まっても phase が open のまま残り、誰も見ていないのにスキャンが進み続ける
// （見張りは最後の結果から 500ms で準備中へ戻し、開眼を確かめ直すまで時計を止める）。
//
// 声で読むあいだの待ち（settings.voice が true の時だけ。無ければ今までどおり待たない）:
//   光る項目が変わるたび（item）・確認に入った時（confirm。問いかけを読む）・始めの説明を頼まれた時（intro）に、
//   state.hold = { id, reason, since, maxMs } を作る。呼び出し側は、その声を読み始めたら voiceStarted、
//   読み終わったら（読めない時はすぐ）voiceEnded を返す。
//   待ちがあるあいだは、残り時間が 0 になっても次へ移らない（残り 0 のまま待つ）。光る時間は
//   「今までの長さ（開眼の時だけ進む時計）」と「読み終わり」の遅い方になる。時計の進め方・世代・決定の受け付けは変えない
//   （読んでいる最中でも選べる）。読み終わりが届かない時のため、最初の tick から maxMs たったら待ちを外す。
//   確認の「いいえ」は、問いかけを読み終わってから（今までどおり開眼を見て）光らせる。
//   始めの説明（startScan の intro）のあいだは何も光らせず、読み終わってから先頭を光らせる（そこから先頭の時間を数える）。
//
// 用語: ここの「休止（paused）」は、スキャンを止めて長いまばたきを待つ画面の状態。
// blink_switch の「休憩（rest）」は、目を長く閉じたままなので決定しないという判定の状態で、別のもの。
// 休憩になってもスキャンは休止にならず、開眼に戻れば残り時間から続く。

import { FIXED } from "./config.js"

export const CONFIRM_NO = "confirm:no"
export const CONFIRM_YES = "confirm:yes"
const CONFIRM_KEYS = [CONFIRM_NO, CONFIRM_YES]

// items: [{ key, kind? }]。kind が "pause" の項目は「休止」。空や key の重なりがあれば始めない。
// intro: 始めの説明を読んでから先頭を光らせる（settings.voice が true の時だけ効く）
export function startScan(items, settings, { intro = false } = {}) {
  if (!Array.isArray(items) || items.length === 0) return { ok: false, error: "emptyItems" }
  const keys = items.map((item) => item?.key)
  const valid = keys.every((key) => typeof key === "string" && key !== "" && !CONFIRM_KEYS.includes(key))
  if (!valid || new Set(keys).size !== keys.length) return { ok: false, error: "invalidItems" }

  const state = toScanning({ items, generation: -1, lastTickAt: null, wasOpen: false, hold: null, holdSeq: 0 }, settings, intro)
  return { ok: true, state }
}

export function highlightedKey(state) {
  if (state.mode === "scanning") return state.index >= 0 ? state.items[state.index].key : null
  if (state.mode === "confirming" && state.index >= 0) return CONFIRM_KEYS[state.index]
  return null
}

export function stepScan(state, input, settings) {
  if (input.type === "voiceStarted" || input.type === "voiceEnded") return { state: onVoice(state, input), events: [] }
  const before = highlightedKey(state)
  const events = []
  let next = input.type === "select"
    ? onSelect[state.mode](state, input.key, settings, events)
    : onTick(state, input, settings, events)
  const after = highlightedKey(next)
  if (after !== before && after !== null) {
    events.push({ type: "highlight", key: after })
    next = withHold(next, "item", settings)
  }
  if (events.some((event) => event.type === "confirmStarted")) next = withHold(next, "confirm", settings)
  return { state: next, events }
}

// 声の待ちを作る（voice の時だけ）。since は次の tick で決める（上限はそこから数える）
function withHold(state, reason, settings) {
  if (!settings.voice) return state
  const id = state.holdSeq + 1
  return { ...state, holdSeq: id, hold: { id, reason, since: null, maxMs: FIXED.speechMaxMs } }
}

function onVoice(state, { type, id, maxMs }) {
  if (!state.hold || state.hold.id !== id) return state
  if (type === "voiceEnded") return { ...state, hold: null }
  const valid = typeof maxMs === "number" && Number.isFinite(maxMs) && maxMs > 0
  return valid ? { ...state, hold: { ...state.hold, maxMs: Math.min(maxMs, FIXED.speechMaxMs) } } : state
}

// 上限を過ぎた待ちは外す（読み終わりの知らせが届かない時に、止まり続けないため）
function expireHold(hold, now) {
  if (!hold) return null
  const since = hold.since ?? now
  return now - since >= hold.maxMs ? null : { ...hold, since }
}

function firstStepMs(settings) {
  return settings.stepMs * settings.firstStepRatio
}

// mode を変える時は必ずここを通す（世代を進め、時計を止める。前の声の待ちは持ち越さない）
function enter(state, fields) {
  return { ...state, pendingKey: null, hold: null, ...fields, generation: state.generation + 1, wasOpen: false }
}

// intro（voice の時だけ）: index -1 は「始めの説明を読んでいる。まだ何も光らせていない」
function toScanning(state, settings, intro = false) {
  if (intro && settings.voice) {
    return withHold(enter(state, { mode: "scanning", index: -1, rounds: 0, remainingMs: firstStepMs(settings) }), "intro", settings)
  }
  // 先頭はもう光っているので、その名前の待ちを作る（開始の時は stepScan の highlight を通らないため）
  return withHold(enter(state, { mode: "scanning", index: 0, rounds: 0, remainingMs: firstStepMs(settings) }), "item", settings)
}

// index -1 は「まだ何も光らせていない」。安定待ちが明けて開眼を見てから「いいえ」を光らせる。
function toConfirming(state, key, settings) {
  return enter(state, { mode: "confirming", pendingKey: key, index: -1, rounds: 0, remainingMs: settings.stepMs })
}

function toPaused(state) {
  return enter(state, { mode: "paused", index: 0, rounds: 0, remainingMs: 0 })
}

// 呼び出し側の都合で休止にする（カメラが途中で止まった時など）。確認の途中の候補は持ち越さない。すでに休止なら、そのまま
export function pauseScan(state) {
  return state.mode === "paused" ? state : toPaused(state)
}

const onSelect = {
  scanning(state, key, settings, events) {
    // 始めの説明のあいだは何も光っていないので、選ばない
    if (state.index < 0) return state
    const item = state.items.find((candidate) => candidate.key === key)
    if (!item) return state
    if (item.kind === "pause") {
      events.push({ type: "paused", reason: "selected" })
      return toPaused(state)
    }
    events.push({ type: "confirmStarted", key })
    return toConfirming(state, key, settings)
  },

  confirming(state, key, settings, events) {
    if (key === CONFIRM_YES) {
      events.push({ type: "confirmed", key: state.pendingKey })
      return enter(state, { mode: "finished" })
    }
    if (key === CONFIRM_NO) {
      events.push({ type: "confirmCancelled", reason: "no" })
      return toScanning(state, settings)
    }
    return state
  },

  // 休止中は何も光っていないので、どの key の決定でも「戻る」合図として扱う
  paused(state, _key, settings, events) {
    events.push({ type: "resumed" })
    return toScanning(state, settings)
  },

  finished(state) {
    return state
  }
}

function onTick(state, { now, eyePhase }, settings, events) {
  // 有限の数値でない時刻は無視する（覚えてしまうと、そのあとの間隔が計算できず時計が止まったままになる）
  if (typeof now !== "number" || !Number.isFinite(now)) return state
  if (state.lastTickAt !== null && now < state.lastTickAt) return state
  const isOpen = eyePhase === "open"
  const gap = state.lastTickAt === null ? 0 : now - state.lastTickAt
  const elapsed = state.wasOpen && isOpen && gap <= FIXED.maxFrameGapMs ? gap : 0
  const ticked = { ...state, lastTickAt: now, wasOpen: isOpen, hold: expireHold(state.hold, now) }

  if (state.mode === "scanning") return advanceScan(ticked, elapsed, settings, events)
  if (state.mode === "confirming") return advanceConfirm(ticked, elapsed, isOpen, settings, events)
  return ticked
}

function advanceScan(state, elapsed, settings, events) {
  if (state.index < 0) return state.hold ? state : { ...state, index: 0, remainingMs: firstStepMs(settings) }
  const remainingMs = state.remainingMs - elapsed
  if (remainingMs > 0) return { ...state, remainingMs }
  if (state.hold) return { ...state, remainingMs: 0 }

  const index = (state.index + 1) % state.items.length
  const rounds = index === 0 ? state.rounds + 1 : state.rounds
  if (index === 0 && rounds >= settings.autoPauseRounds) {
    events.push({ type: "paused", reason: "idle" })
    return toPaused(state)
  }
  const duration = index === 0 ? firstStepMs(settings) : settings.stepMs
  return { ...state, index, rounds, remainingMs: remainingMs + duration }
}

function advanceConfirm(state, elapsed, isOpen, settings, events) {
  if (state.index < 0) return isOpen && !state.hold ? { ...state, index: 0 } : state

  const remainingMs = state.remainingMs - elapsed
  if (remainingMs > 0) return { ...state, remainingMs }
  if (state.hold) return { ...state, remainingMs: 0 }

  const index = (state.index + 1) % CONFIRM_KEYS.length
  const rounds = index === 0 ? state.rounds + 1 : state.rounds
  if (index === 0 && rounds >= settings.confirmRounds) {
    events.push({ type: "confirmCancelled", reason: "timeout" })
    return toScanning(state, settings)
  }
  return { ...state, index, rounds, remainingMs: remainingMs + settings.stepMs }
}
