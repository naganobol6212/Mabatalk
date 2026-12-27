// あいうえお表（文字で伝える）の 2 段の順送り。DOM もタイマーも時計も持たない。
// 1 段目（rows）で組（操作・あ〜わ行・記号）を、2 段目（cells）でその組の中の文字・操作を選ぶ。
// 中では scan_sequencer を段ごとに 1 つずつ動かす（practice.js と同じく、外から包むだけで書き換えない）。
//   時計（tick）と声の待ちは、そのまま中の scan_sequencer へ渡す（開いた目の時だけ進む時計・声を読み終わるまで進まない待ち）。
//   選ぶ（select）だけ先に見る:
//     組・文字・記号・「1 文字消す」「読む」「もどる」は、ここで受けて次の段の scan_sequencer を新しく始める。
//     「伝える」「全部消す」「休止」は中へ渡す（今の確認「いいえ／はい」と休止の動きをそのまま使う）。
//   2 段目で何も選ばずに CELL_IDLE_ROUNDS 周した時は、中の「何周かしたら休止」を「1 段目へ戻る」に読み替える。
//   1 段目で何も選ばずに settings.autoPauseRounds 周した時は、今と同じく休止。
//
// 状態（state）で読める物（scan_sequencer の状態と同じ名前の物は、同じ意味）:
//   mode       scanning / confirming / paused / finished（中の scan_sequencer の mode）
//   generation 画面の世代。段が変わるたびに必ず進む（中の世代は 0 から始まり直すので、ここで通し番号にする）。
//              blink_switch の「画面が変わったら開いた目を確かめ直す」決まりがそのまま効き、
//              組に向けて閉じた目が文字の決定になることを防ぐ
//   hold       声の待ち { id, reason, since, maxMs, announce? }。id は段が変わっても重ならない通し番号。
//              reason: item（光った物の名前）/ confirm（問いかけ）/ intro（始めの説明）/
//                      announce（選んだ結果を読む。この間は何も光らせず、読み終わってから 1 段目の先頭を光らせる）
//              announce: { type: insert | modify | delete | clear, char, text, full? } / { type: "read", text } /
//                        { type: "rejected", reason, text }（text は選んだあとの文）
//   pendingKey 確認中の操作の key（OP_SEND / OP_CLEAR）
//   stage      rows / cells、groupKey（cells の時の組の key。rows の時は null）、items（今の段で光る key の並び）
//   text       作っている文。休止・確認の取り消し・pauseKanaScan でも消さない。空にするのは「全部消す」だけ
//   settling   段が変わった直後（true）は、開眼（eyePhase が open）の tick を 1 回見るまで決定（select）を受け付けない。
//              まばたきで段が決まった直後は、まばたき判定の安定待ちのあいだも新しい段の先頭がもう光っているので、
//              そこへ介助者のタップ・キーが届いて、選んでいない先頭が決まるのを防ぐ（category_sequencer と同じ決まり）。
//              始めた時・休止から戻る時は待たない
//
// scan_session に sequencer として渡す時は、scan_sequencer と同じ名前の入口（startScan・highlightedKey・pauseScan・stepScan）を使う。
// startScan(items, settings, { intro, text }) の items は使わない（表は kana_table が持つ）。text は作りかけの文の持ち越し
//
// 入力は scan_sequencer と同じ（tick / select / voiceStarted / voiceEnded）。blink_switch とつなぐ時の呼び出し順も同じ
// （scan_sequencer.js の先頭。spec/javascript/kana_board_integration.test.mjs）。
//
// イベント:
//   { type: "highlight", key }                       光る物が変わった
//   { type: "stageChanged", stage, groupKey, reason } 段が変わった。reason: group（組を選んだ）/ back（もどる）/
//                                                    idle（2 段目で 2 周）/ selected（文字・記号・操作を選んだ）/ cancelled（確認の取り消し）
//   { type: "edited", text, change }                 文が変わった（change は kana_table の change）
//   { type: "rejected", key, reason }                変えられなかった（reason は kana_table の error。低い音と声で知らせる所）
//   { type: "read", text }                           「読む」を選んだ
//   { type: "confirmStarted", key } / { type: "confirmCancelled", reason } / { type: "paused", reason } / { type: "resumed" }
//                                                    scan_sequencer と同じ
//   { type: "confirmed", key: OP_SEND, text }        「伝える」を「はい」で確定した（止まる。送信や読み上げは呼び出し側。text は終わりの空白を落とした文）
// 「全部消す」の「はい」は confirmed にせず、edited（clear）を出して 1 段目へ戻る。

import * as single from "./scan_sequencer.js"
import { BACK, GROUPS, MAX_LENGTH, SPACE, appendCell, clearText, deleteLast, groupOf, isValidText, textLength } from "./kana_table.js"

export const OP_SEND = "kana:op:send"

// 送る文の終わりの空白は落とす（画面では見えないため。サーバーの KanaText.normalize と同じ決まり）
const TRAILING_SPACES = new RegExp(`${SPACE}+$`, "u")
function trimEnd(text) {
  return text.replace(TRAILING_SPACES, "")
}
export const OP_CLEAR = "kana:op:clear"
export const CELL_IDLE_ROUNDS = 2

const OPS_GROUP = "kana:group:ops"
const SYMBOLS_GROUP = "kana:group:symbols"
// 文が空の時は光らせない操作
const NEEDS_TEXT = new Set([OP_SEND, "kana:op:delete", "kana:op:read", OP_CLEAR])
// 中の scan_sequencer へ渡す（確認・休止を使う）選択
const INNER_KEYS = new Set([OP_SEND, OP_CLEAR, "kana:op:pause"])

export function startKanaScan(settings, { intro = false, text = "" } = {}) {
  if (text !== "" && !isValidText(text)) return { ok: false, error: "invalidText" }
  const empty = { text, inner: null, generationBase: 0, holdBase: 0, generation: -1 }
  return { ok: true, state: toStage(empty, settings, { stage: "rows", intro }) }
}

export function highlightedKey(state) {
  return single.highlightedKey(state.inner)
}

// 呼び出し側の都合で休止にする（カメラが途中で止まった時など）。段・確認の途中は持ち越さず、文は残す。
// 戻ると 1 段目の先頭から。すでに休止なら、そのまま
export function pauseKanaScan(state, settings = state.settings) {
  return state.mode === "paused" ? state : toStage(state, settings, { stage: "rows", paused: true })
}

export function stepKanaScan(state, input, settings) {
  if (input.type === "voiceStarted" || input.type === "voiceEnded") {
    const inner = single.stepScan(state.inner, { ...input, id: input.id - state.holdBase }, innerSettings(state.stage, settings)).state
    return { state: compose({ ...state, inner }), events: [] }
  }
  // 段が変わった直後は、開眼を 1 回見るまで決定を受け付けない（下の settling）
  if (input.type === "select" && state.settling) return { state, events: [] }
  const before = highlightedKey(state)
  const events = []
  let next = input.type === "select" ? onSelect(state, input, settings, events) : onInner(state, input, settings, events)
  const sameStage = next.generationBase === state.generationBase
  if (next.settling && sameStage && input.type === "tick" && input.eyePhase === "open") next = { ...next, settling: false }
  const after = highlightedKey(next)
  if (after !== before && after !== null) events.push({ type: "highlight", key: after })
  return { state: next, events }
}

function onSelect(state, input, settings, events) {
  const { inner } = state
  const selectable = inner.mode === "scanning" && inner.index >= 0 && state.items.includes(input.key)
  if (!selectable || INNER_KEYS.has(input.key)) return onInner(state, input, settings, events)

  if (state.stage === "rows") return changeStage(state, settings, events, { stage: "cells", groupKey: input.key, reason: "group" })
  if (input.key === BACK.key) return changeStage(state, settings, events, { stage: "rows", reason: "back" })
  if (input.key === "kana:op:read") {
    events.push({ type: "read", text: state.text })
    return changeStage(state, settings, events, { stage: "rows", reason: "selected", announce: { type: "read", text: state.text } })
  }
  const result = input.key === "kana:op:delete" ? deleteLast(state.text) : appendCell(state.text, input.key)
  return applyEdit(state, settings, events, result, input.key)
}

function applyEdit(state, settings, events, result, key) {
  if (!result.ok) {
    events.push({ type: "rejected", key, reason: result.error })
    return changeStage(state, settings, events, { stage: "rows", reason: "selected", announce: { type: "rejected", reason: result.error, text: state.text } })
  }
  events.push({ type: "edited", text: result.text, change: result.change })
  const edited = { ...state, text: result.text }
  // 40 文字に届いた 1 文字なら full を付ける（呼び出し側が「これ以上は入りません」も読む・出す）
  const full = result.change.type === "insert" && textLength(result.text) >= MAX_LENGTH ? { full: true } : {}
  return changeStage(edited, settings, events, { stage: "rows", reason: "selected", announce: { ...result.change, text: result.text, ...full } })
}

// 中の scan_sequencer を 1 手進め、出てきたイベントを 2 段の動きに読み替える
function onInner(state, input, settings, events) {
  const stepped = single.stepScan(state.inner, input, innerSettings(state.stage, settings))
  let next = compose({ ...state, inner: stepped.state })
  for (const event of stepped.events) {
    if (event.type === "highlight") continue
    if (event.type === "paused" && state.stage === "cells") {
      if (event.reason === "idle") return changeStage(next, settings, events, { stage: "rows", reason: "idle" })
      events.push(event)
      return toStage(next, settings, { stage: "rows", paused: true })
    }
    if (event.type === "confirmed") {
      if (event.key === OP_CLEAR) return applyEdit(next, settings, events, clearText(next.text), OP_CLEAR)
      events.push({ type: "confirmed", key: event.key, text: trimEnd(next.text) })
      continue
    }
    events.push(event)
    if (event.type === "confirmCancelled") next = changeStage(next, settings, events, { stage: "rows", reason: "cancelled" })
  }
  return next
}

function changeStage(state, settings, events, { stage, groupKey = null, reason, announce = null }) {
  events.push({ type: "stageChanged", stage, groupKey, reason })
  return { ...toStage(state, settings, { stage, groupKey, intro: announce !== null, announce }), settling: true }
}

// 新しい段の scan_sequencer を始める。世代と声の待ちの id は、前の段の続きの番号にする
function toStage(state, settings, { stage, groupKey = null, intro = false, announce = null, paused = false }) {
  const items = stage === "rows" ? rowItems(state.text) : cellItems(groupKey, state.text)
  const started = single.startScan(items, innerSettings(stage, settings), { intro }).state
  const inner = paused ? single.pauseScan(started) : started
  const holdBase = state.inner ? state.holdBase + state.inner.holdSeq : 0
  const generationBase = state.generation + 1 - inner.generation
  return compose({
    ...state, settings, stage, groupKey: stage === "rows" ? null : groupKey, announce, inner, holdBase, generationBase, settling: false
  })
}

function compose(state) {
  const { inner } = state
  return {
    ...state,
    mode: inner.mode,
    generation: state.generationBase + inner.generation,
    pendingKey: inner.pendingKey ?? null,
    items: inner.items.map((item) => item.key),
    hold: outerHold(state)
  }
}

function outerHold({ inner, holdBase, announce }) {
  if (!inner.hold) return null
  const hold = { ...inner.hold, id: holdBase + inner.hold.id }
  return inner.hold.reason === "intro" && announce ? { ...hold, reason: "announce", announce } : hold
}

function innerSettings(stage, settings) {
  return stage === "cells" ? { ...settings, autoPauseRounds: CELL_IDLE_ROUNDS } : settings
}

// 40 文字に届いたら、文字の組は光らせない（記号の組は、最後の文字を濁点などで変えられるので残す）
function rowItems(text) {
  const full = textLength(text) >= MAX_LENGTH
  return GROUPS.filter((group) => !full || group.key === OPS_GROUP || group.key === SYMBOLS_GROUP).map((group) => ({ key: group.key }))
}

function cellItems(groupKey, text) {
  const full = textLength(text) >= MAX_LENGTH
  const cells = groupOf(groupKey).cells.filter((cell) => {
    if (text === "" && NEEDS_TEXT.has(cell.key)) return false
    return !(full && cell.kind === "space")
  })
  const items = cells.map((cell) => (cell.op === "pause" ? { key: cell.key, kind: "pause" } : { key: cell.key }))
  return [...items, { key: BACK.key }]
}

// scan_session の sequencer として使う入口（scan_sequencer・category_sequencer と同じ形）
export function startScan(_items, settings, options = {}) {
  return startKanaScan(settings, options)
}

export function pauseScan(state) {
  return pauseKanaScan(state)
}

export function stepScan(state, input, settings) {
  return stepKanaScan(state, input, settings)
}
