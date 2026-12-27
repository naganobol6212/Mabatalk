// カテゴリ → 項目の 2 段の順送り。scan_sequencer を書き換えず、外から包む
// （あいうえお表の設計メモ 1.3 と同じ作り。中で scan_sequencer を段ごとに 1 つずつ動かす）。
// DOM もタイマーも時計も持たない。scan_session に sequencer として渡すと、scan_sequencer と同じ入口で使える:
//   startScan(categories, settings, { intro }) / highlightedKey(state) / pauseScan(state) / stepScan(state, input, settings)
// 状態の mode・pendingKey・generation・hold は scan_sequencer と同じ意味で読める（scan_session が読む）。
//
// categories: [{ key, kind?, items? }]
//   items のある物がカテゴリ。items は scan_sequencer の項目と同じ形（[{ key, kind? }]）で、
//   kind が "back" の項目は「カテゴリへ戻る」、"pause" は「休止」。
//   items の無い物は、カテゴリの段にそのまま並ぶ項目（kind が "pause" の「休止」など）。
//
// 段（stage）:
//   category … カテゴリ（と「休止」）を順に光らせる。カテゴリを選ぶと、確認なしで、そのカテゴリの項目の段へ移る
//   item     … 選んだカテゴリの項目を光らせる。「カテゴリへ戻る」を選ぶと、確認なしでカテゴリの段の先頭へ戻る。
//              ほかの項目は scan_sequencer のまま（確認「いいえ → はい」・休止・何周かしたら休止）
// 休止・確認の「いいえ」・確認の時間切れは、今の段の先頭から続ける（段は変えない）。
// 最初・やり直し（scan_session の restart: 完了表示のあと・画面が隠れて戻った時）は、カテゴリの段の先頭から。
//
// 世代（generation）は外で通し番号にする: 中の世代が進んだ時と、段が変わった時に 1 つ進める
// （新しい段の scan_sequencer は世代 0 から始まり直すので、中の世代をそのまま見せると前の段と同じ番号になりうる）。
// これで blink_switch の「画面が変わったら、開いた目を確かめ直す」がそのまま効き、
// 前の段に向けて閉じたままの目が、次の段の決定にならない（spec/javascript/category_sequencer.test.mjs）。
// 段が変わった直後（settling）は、開眼（eyePhase が open）の tick を 1 回見るまで、決定（select）を受け付けない。
// まばたきで段が決まった直後は、まばたき判定が安定待ちのあいだも、新しい段の先頭がもう光っている。
// そこへ介助者のタップ・キーが届くと、選んでいない先頭の項目・カテゴリの決定になるのを防ぐ
// （1 つのカテゴリの画面では、選んだ直後の確認の「いいえ」は安定待ちが明けるまで光らないので、同じことは起きない）。
// キー・タップだけの時は、押した直後の 2 度押しを入力源（key_switch）がもう捨てていて、そのあとの tick は open なので、動きは変わらない。
// 声の待ち（hold）の id も外で通し番号にする（新しい段の待ちは id 1 から振り直されるため。
// 呼び出し側は id が変わった時だけ読むので、同じ id だと新しい段の先頭を読まない）。

import * as single from "./scan_sequencer.js"

export function startScan(categories, settings, { intro = false } = {}) {
  if (!Array.isArray(categories) || categories.length === 0) return { ok: false, error: "emptyItems" }
  for (const entry of categories) {
    if (entry?.items === undefined) continue
    if (!single.startScan(entry.items, settings).ok) return { ok: false, error: "invalidItems" }
  }
  const started = single.startScan(stageItems(categories), settings, { intro })
  if (!started.ok) return started
  return { ok: true, state: expose({ categories, stage: "category", categoryKey: null, inner: started.state, holdBase: 0, generation: 0 }) }
}

export function highlightedKey(state) {
  return single.highlightedKey(state.inner)
}

export function pauseScan(state) {
  return follow(state, single.pauseScan(state.inner))
}

// 今の段（category / item）と、項目の段で選んでいるカテゴリの key
export function scanStage(state) {
  return { stage: state.stage, categoryKey: state.categoryKey }
}

export function stepScan(state, input, settings) {
  if (input.type === "voiceStarted" || input.type === "voiceEnded") {
    const inner = single.stepScan(state.inner, { ...input, id: input.id - state.holdBase }, settings).state
    return { state: follow(state, inner), events: [] }
  }
  if (input.type === "select") {
    // 段が変わった直後は、開眼を 1 回見るまで決定を受け付けない（下の「段が変わった直後」）
    if (state.settling) return { state, events: [] }
    const moved = changeStage(state, input.key, settings)
    if (moved) return moved
  }
  const stepped = single.stepScan(state.inner, input, settings)
  const next = follow(state, stepped.state)
  const settled = state.settling && input.type === "tick" && input.eyePhase === "open"
  return { state: settled ? { ...next, settling: false } : next, events: stepped.events }
}

// カテゴリの段の項目（カテゴリの中身は渡さない）
function stageItems(categories) {
  return categories.map(({ key, kind }) => (kind === undefined ? { key } : { key, kind }))
}

// 段を変える選択なら、次の段を先頭から始める。変えない時は null
function changeStage(state, key, settings) {
  // 段を変えるのは、項目を順に光らせている時だけ（始めの説明のあいだ・確認中・休止中は、ふつうの選択として中へ渡す）
  if (state.inner.mode !== "scanning" || single.highlightedKey(state.inner) === null) return null
  if (state.stage === "category") {
    const category = state.categories.find((entry) => entry.key === key && entry.items !== undefined)
    return category ? enterStage(state, "item", category.key, category.items, settings) : null
  }
  const item = currentCategory(state)?.items.find((entry) => entry.key === key)
  return item?.kind === "back" ? enterStage(state, "category", null, stageItems(state.categories), settings) : null
}

function currentCategory(state) {
  return state.categories.find((entry) => entry.key === state.categoryKey)
}

function enterStage(state, stage, categoryKey, items, settings) {
  const inner = single.startScan(items, settings).state
  const next = expose({
    ...state, stage, categoryKey, inner, holdBase: state.holdBase + state.inner.holdSeq, generation: state.generation + 1, settling: true
  })
  return { state: next, events: [{ type: "stageChanged", stage, categoryKey }, { type: "highlight", key: highlightedKey(next) }] }
}

// 中の状態を新しくする。中の世代が進んだら、外の世代も進める
function follow(state, inner) {
  if (inner === state.inner) return state
  const generation = inner.generation === state.inner.generation ? state.generation : state.generation + 1
  return expose({ ...state, inner, generation })
}

// scan_session が読む所を、中の状態から写す（hold の id は外の通し番号）
function expose(state) {
  const { inner, holdBase } = state
  return {
    ...state,
    mode: inner.mode,
    pendingKey: inner.pendingKey ?? null,
    hold: inner.hold ? { ...inner.hold, id: inner.hold.id + holdBase } : null
  }
}
