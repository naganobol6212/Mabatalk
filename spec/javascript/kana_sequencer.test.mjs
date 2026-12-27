import { test } from "node:test"
import assert from "node:assert/strict"
import { DEFAULTS } from "../../app/javascript/blink/config.js"
import { CONFIRM_NO, CONFIRM_YES } from "../../app/javascript/blink/scan_sequencer.js"
import { BACK, GROUPS, SPACE } from "../../app/javascript/blink/kana_table.js"
import {
  CELL_IDLE_ROUNDS,
  OP_CLEAR,
  OP_SEND,
  highlightedKey,
  pauseKanaScan,
  startKanaScan,
  stepKanaScan
} from "../../app/javascript/blink/kana_sequencer.js"

const TICK_MS = 50
const ROW_KEYS = GROUPS.map((group) => group.key)
const OPS = "kana:group:ops"
const SYMBOLS = "kana:group:symbols"
// 1 段目の 1 周 = 先頭 3000ms + 残り 11 組 × 2000ms
const ROWS_ROUND_MS = 25000

function driver({ settings = DEFAULTS, text = "", intro = false } = {}) {
  const started = startKanaScan(settings, { text, intro })
  assert.equal(started.ok, true)
  let state = started.state
  let now = 0
  const events = []
  const generations = [state.generation]
  const apply = (input) => {
    const result = stepKanaScan(state, input, settings)
    state = result.state
    events.push(...result.events)
    if (state.generation !== generations.at(-1)) generations.push(state.generation)
    return result.events
  }
  const d = {
    events,
    generations,
    get state() { return state },
    get now() { return now },
    get mode() { return state.mode },
    get stage() { return state.stage },
    get group() { return state.groupKey },
    get text() { return state.text },
    get items() { return state.items },
    get hold() { return state.hold },
    get highlighted() { return highlightedKey(state) },
    tick(eyePhase = "open") {
      now += TICK_MS
      return apply({ type: "tick", now, eyePhase })
    },
    // ms ぶん、50ms ごとに時計を進める
    run(ms, eyePhase = "open") {
      for (let left = ms; left > 0; left -= TICK_MS) d.tick(eyePhase)
    },
    // 目を開けたまま key が光るまで進める（その時に、光っている key を選べる）
    // 段が変わった直後（settling）は、開眼の tick を 1 回見るまで選べないので、そこまでは進める
    until(key) {
      for (let i = 0; i < 4000; i++) {
        if (d.highlighted === key && !d.state.settling) return
        d.tick()
      }
      throw new Error(`${key} が光らない`)
    },
    select(key) { return apply({ type: "select", now, key }) },
    // key が光るまで待って選ぶ
    pick(key) {
      d.until(key)
      return d.select(key)
    },
    // 行 → 文字の 2 回で 1 文字（記号）を入れる
    type(groupKey, cellKey) {
      d.pick(groupKey)
      return d.pick(cellKey)
    },
    started(id, maxMs) { return apply({ type: "voiceStarted", id, maxMs }) },
    ended(id) { return apply({ type: "voiceEnded", id }) },
    count(type) { return events.filter((e) => e.type === type).length },
    last(type) { return events.filter((e) => e.type === type).at(-1) }
  }
  return d
}

// ---- 始める ----

test("始めた直後は 1 段目（組をえらぶ）で、先頭の「操作」が光る", () => {
  const d = driver()
  assert.equal(d.mode, "scanning")
  assert.equal(d.stage, "rows")
  assert.equal(d.group, null)
  assert.equal(d.highlighted, OPS)
  assert.equal(d.text, "")
})

test("作りかけの文を渡して始められる。送れない文では始めない", () => {
  assert.equal(startKanaScan(DEFAULTS, { text: "みず" }).state.text, "みず")
  assert.deepEqual(startKanaScan(DEFAULTS, { text: "ミズ" }), { ok: false, error: "invalidText" })
  assert.deepEqual(startKanaScan(DEFAULTS, { text: "あ".repeat(41) }), { ok: false, error: "invalidText" })
  assert.deepEqual(startKanaScan(DEFAULTS, { text: null }), { ok: false, error: "invalidText" })
})

// ---- 光る順番 ----

test("1 段目は 操作 → あ〜わ → 記号 の順に光る。先頭だけ 3 秒、ほかは 2 秒", () => {
  const d = driver()
  const seen = [[d.highlighted, 0]]
  for (let i = 0; i <= ROWS_ROUND_MS / TICK_MS; i++) {
    d.tick()
    if (d.highlighted !== seen.at(-1)[0]) seen.push([d.highlighted, d.now])
  }
  // 時計は「前の tick も今の tick も開眼」の区間から数えるので、最初の 50ms は数えない
  const expected = ROW_KEYS.map((key, index) => [key, index === 0 ? 0 : 3050 + (index - 1) * 2000])
  assert.deepEqual(seen.slice(0, 12), expected)
  assert.equal(seen[12][0], OPS, "1 周したら先頭へ戻る")
  assert.equal(seen[12][1], ROWS_ROUND_MS + 50)
  assert.equal(d.count("highlight"), 12)
})

test("組を選ぶと 2 段目になり、その組の文字が上から光って、最後に「もどる」が光る", () => {
  const d = driver()
  d.pick("kana:group:ya")
  assert.equal(d.stage, "cells")
  assert.equal(d.group, "kana:group:ya")
  assert.deepEqual(d.items, ["kana:char:や", "kana:char:ゆ", "kana:char:よ", BACK.key])
  assert.equal(d.highlighted, "kana:char:や")
  assert.deepEqual(d.last("stageChanged"), { type: "stageChanged", stage: "cells", groupKey: "kana:group:ya", reason: "group" })
  assert.deepEqual(d.last("highlight"), { type: "highlight", key: "kana:char:や" })
  d.run(3050)
  assert.equal(d.highlighted, "kana:char:ゆ")
  d.run(4000)
  assert.equal(d.highlighted, BACK.key)
})

test("わ行は わ・を・ん・ー、記号は ゛・゜・小・空白 の次に「もどる」", () => {
  const d = driver({ text: "み" })
  d.pick("kana:group:wa")
  assert.deepEqual(d.items, ["kana:char:わ", "kana:char:を", "kana:char:ん", "kana:char:ー", BACK.key])
  d.select(BACK.key)
  d.pick(SYMBOLS)
  assert.deepEqual(d.items, ["kana:mark:dakuten", "kana:mark:handakuten", "kana:mark:small", "kana:space", BACK.key])
})

// ---- 行 → 文字 → 行 ----

test("文字を選ぶと文の後ろに入り、1 段目の先頭へ戻る", () => {
  const d = driver()
  d.type("kana:group:ma", "kana:char:み")
  assert.equal(d.text, "み")
  assert.deepEqual(d.last("edited"), { type: "edited", text: "み", change: { type: "insert", char: "み" } })
  assert.equal(d.stage, "rows")
  assert.equal(d.highlighted, OPS)
  assert.deepEqual(d.last("stageChanged"), { type: "stageChanged", stage: "rows", groupKey: null, reason: "selected" })
  d.type("kana:group:sa", "kana:char:す")
  d.type(SYMBOLS, "kana:mark:dakuten")
  assert.equal(d.text, "みず")
  assert.deepEqual(d.last("edited"), { type: "edited", text: "みず", change: { type: "modify", char: "ず" } })
})

test("変えられない時は文を変えず、rejected を出して 1 段目へ戻る", () => {
  const d = driver({ text: "な" })
  d.type(SYMBOLS, "kana:mark:dakuten")
  assert.equal(d.text, "な")
  assert.deepEqual(d.last("rejected"), { type: "rejected", key: "kana:mark:dakuten", reason: "notModifiable" })
  assert.equal(d.count("edited"), 0)
  assert.equal(d.stage, "rows")
})

test("空白は文の頭に入らない（rejected）", () => {
  const d = driver()
  d.type(SYMBOLS, "kana:space")
  assert.equal(d.text, "")
  assert.deepEqual(d.last("rejected"), { type: "rejected", key: "kana:space", reason: "spaceNotAllowed" })
})

test("2 段目で光っていない物・ほかの組の文字・1 段目の組を選んでも何もしない", () => {
  const d = driver()
  d.pick("kana:group:ka")
  const generation = d.state.generation
  for (const key of ["kana:char:あ", "kana:group:a", "kana:op:send", "nope"]) assert.deepEqual(d.select(key), [])
  assert.equal(d.state.generation, generation)
  assert.equal(d.text, "")
})

// ---- 戻る ----

test("「もどる」を選ぶと、何も入れずに 1 段目の先頭へ戻る", () => {
  const d = driver({ text: "み" })
  d.pick("kana:group:ka")
  d.pick(BACK.key)
  assert.equal(d.stage, "rows")
  assert.equal(d.highlighted, OPS)
  assert.equal(d.text, "み")
  assert.deepEqual(d.last("stageChanged"), { type: "stageChanged", stage: "rows", groupKey: null, reason: "back" })
})

test("2 段目で何も選ばずに 2 周すると 1 段目へ戻る（休止にはしない）", () => {
  assert.equal(CELL_IDLE_ROUNDS, 2)
  const d = driver()
  d.pick("kana:group:a")
  // あ行は 5 文字 + もどる。1 周 = 3000 + 5 × 2000 = 13000ms
  d.run(2 * 13000)
  assert.equal(d.stage, "cells")
  d.run(100)
  assert.equal(d.stage, "rows")
  assert.equal(d.mode, "scanning")
  assert.equal(d.highlighted, OPS)
  assert.equal(d.count("paused"), 0)
  assert.deepEqual(d.last("stageChanged"), { type: "stageChanged", stage: "rows", groupKey: null, reason: "idle" })
})

test("1 段目で何も選ばずに 3 周すると休止。どの決定でも戻り、1 段目の先頭から。文は残る", () => {
  const d = driver({ text: "み" })
  d.run(3 * ROWS_ROUND_MS + 100)
  assert.equal(d.mode, "paused")
  assert.deepEqual(d.last("paused"), { type: "paused", reason: "idle" })
  assert.equal(d.highlighted, null)
  d.select("anything")
  assert.equal(d.last("resumed").type, "resumed")
  assert.equal(d.mode, "scanning")
  assert.equal(d.stage, "rows")
  assert.equal(d.highlighted, OPS)
  assert.equal(d.text, "み")
})

// ---- 操作 ----

test("文が空の時、操作の組は「休止」と「もどる」だけ。文があれば 伝える・1 文字消す・読む・全部消す も光る", () => {
  const empty = driver()
  empty.pick(OPS)
  assert.deepEqual(empty.items, ["kana:op:pause", BACK.key])
  const typed = driver({ text: "み" })
  typed.pick(OPS)
  assert.deepEqual(typed.items, ["kana:op:send", "kana:op:delete", "kana:op:read", "kana:op:clear", "kana:op:pause", BACK.key])
})

test("1 文字消す: 確認なしで最後の 1 文字を消し、1 段目へ戻る", () => {
  const d = driver({ text: "みず" })
  d.type(OPS, "kana:op:delete")
  assert.equal(d.text, "み")
  assert.deepEqual(d.last("edited"), { type: "edited", text: "み", change: { type: "delete", char: "ず" } })
  assert.equal(d.count("confirmStarted"), 0)
  assert.equal(d.stage, "rows")
})

test("読む: 文は変えず、read を出して 1 段目へ戻る", () => {
  const d = driver({ text: "みず" })
  d.type(OPS, "kana:op:read")
  assert.equal(d.text, "みず")
  assert.deepEqual(d.last("read"), { type: "read", text: "みず" })
  assert.equal(d.stage, "rows")
})

test("休止: 操作の「休止」で休止し、戻ると 1 段目の先頭から。文は残る", () => {
  const d = driver({ text: "み" })
  d.type(OPS, "kana:op:pause")
  assert.equal(d.mode, "paused")
  assert.deepEqual(d.last("paused"), { type: "paused", reason: "selected" })
  assert.equal(d.stage, "rows")
  d.select("anything")
  assert.equal(d.mode, "scanning")
  assert.equal(d.stage, "rows")
  assert.equal(d.highlighted, OPS)
  assert.equal(d.text, "み")
})

test("伝える: 確認に入り、「はい」で文ごと確定して止まる", () => {
  const d = driver({ text: "みず" })
  d.type(OPS, "kana:op:send")
  assert.equal(d.mode, "confirming")
  assert.deepEqual(d.last("confirmStarted"), { type: "confirmStarted", key: OP_SEND })
  assert.equal(d.state.pendingKey, OP_SEND)
  d.pick(CONFIRM_YES)
  assert.deepEqual(d.last("confirmed"), { type: "confirmed", key: OP_SEND, text: "みず" })
  assert.equal(d.mode, "finished")
  assert.equal(d.highlighted, null)
  assert.equal(d.text, "みず", "送り終わるまで文は残す（空にするのは呼び出し側が次を始める時）")
})

test("伝える: 文の終わりの空白は、確定で送る文から落とす（画面の文はそのまま。サーバーも同じ決まり）", () => {
  const d = driver({ text: `みず${SPACE}` })
  d.type(OPS, "kana:op:send")
  d.pick(CONFIRM_YES)
  assert.deepEqual(d.last("confirmed"), { type: "confirmed", key: OP_SEND, text: "みず" })
  assert.equal(d.text, `みず${SPACE}`)
})

test("伝える: 「いいえ」でも時間切れでも、文は残して 1 段目の先頭へ戻る", () => {
  const no = driver({ text: "みず" })
  no.type(OPS, "kana:op:send")
  no.pick(CONFIRM_NO)
  assert.deepEqual(no.last("confirmCancelled"), { type: "confirmCancelled", reason: "no" })
  assert.equal(no.mode, "scanning")
  assert.equal(no.stage, "rows")
  assert.equal(no.highlighted, OPS)
  assert.equal(no.text, "みず")
  assert.deepEqual(no.last("stageChanged"), { type: "stageChanged", stage: "rows", groupKey: null, reason: "cancelled" })

  const timeout = driver({ text: "みず" })
  timeout.type(OPS, "kana:op:send")
  timeout.run(2 * 4000 + 200)
  assert.deepEqual(timeout.last("confirmCancelled"), { type: "confirmCancelled", reason: "timeout" })
  assert.equal(timeout.stage, "rows")
  assert.equal(timeout.text, "みず")
  assert.equal(timeout.count("confirmed"), 0)
})

test("全部消す: 確認に入り、「はい」で文を空にして 1 段目へ戻る（止まらない）。「いいえ」なら残す", () => {
  const d = driver({ text: "みず" })
  d.type(OPS, "kana:op:clear")
  assert.deepEqual(d.last("confirmStarted"), { type: "confirmStarted", key: OP_CLEAR })
  d.pick(CONFIRM_YES)
  assert.equal(d.text, "")
  assert.deepEqual(d.last("edited"), { type: "edited", text: "", change: { type: "clear", char: null } })
  assert.equal(d.count("confirmed"), 0, "全部消すの確定は、送る確定（confirmed）にしない")
  assert.equal(d.mode, "scanning")
  assert.equal(d.stage, "rows")

  const no = driver({ text: "みず" })
  no.type(OPS, "kana:op:clear")
  no.pick(CONFIRM_NO)
  assert.equal(no.text, "みず")
})

// ---- 40 文字 ----

test("40 文字に届いたら、1 段目は 操作 と 記号 だけ光り、記号の組に空白は出ない", () => {
  const d = driver({ text: "か".repeat(39) })
  d.type("kana:group:sa", "kana:char:す")
  assert.equal([...d.text].length, 40)
  assert.deepEqual(d.items, [OPS, SYMBOLS])
  d.type(SYMBOLS, "kana:mark:dakuten")
  assert.equal(d.text.at(-1), "ず")
  d.pick(SYMBOLS)
  assert.deepEqual(d.items, ["kana:mark:dakuten", "kana:mark:handakuten", "kana:mark:small", BACK.key])
  d.select(BACK.key)
  d.type(OPS, "kana:op:delete")
  assert.equal(d.items.length, 12, "39 文字に戻れば全部の組が光る")
})

test("40 文字に届いた 1 文字を入れた時だけ、読む中身に full を付ける（「これ以上は入りません」を知らせる）", () => {
  const d = driver({ text: "か".repeat(38) })
  d.type("kana:group:sa", "kana:char:す")
  assert.equal(d.state.announce.full, undefined, "39 文字では付けない")
  d.type("kana:group:sa", "kana:char:す")
  assert.deepEqual(d.state.announce, { type: "insert", char: "す", text: `${"か".repeat(38)}すす`, full: true })
  d.type(SYMBOLS, "kana:mark:dakuten")
  assert.equal(d.state.announce.full, undefined, "40 文字のまま変えた時は、もう一度は知らせない")
})

// ---- 画面の世代 ----

test("画面の世代は、段が変わるたびに必ず進み、戻らない（中の順送りが 0 から始まり直しても）", () => {
  const d = driver({ text: "み" })
  let generation = d.state.generation
  const expectStep = (label, action) => {
    action()
    assert.ok(d.state.generation > generation, `${label} で世代が進まない`)
    generation = d.state.generation
  }
  expectStep("組を選ぶ", () => d.pick("kana:group:ka"))
  expectStep("文字を選ぶ", () => d.pick("kana:char:か"))
  expectStep("組を選ぶ", () => d.pick(OPS))
  expectStep("伝える", () => d.pick("kana:op:send"))
  expectStep("いいえ", () => d.pick(CONFIRM_NO))
  expectStep("組を選ぶ", () => d.pick("kana:group:a"))
  expectStep("もどる", () => d.pick(BACK.key))
  expectStep("組を選ぶ", () => d.pick("kana:group:a"))
  expectStep("2 周で戻る", () => d.run(2 * 13000 + 100))
  assert.ok(pauseKanaScan(d.state).generation > generation, "休止で世代が進まない")
  // 光る物が移るだけでは進まない
  const before = d.state.generation
  d.run(2100)
  assert.equal(d.state.generation, before)
  assert.deepEqual(d.generations, [...d.generations].sort((a, b) => a - b))
})

// ---- 呼び出し側の休止 ----

test("pauseKanaScan: 2 段目や確認の途中でも、文を残して 1 段目の休止にする。戻ると 1 段目の先頭から", () => {
  const d = driver({ text: "みず" })
  d.type(OPS, "kana:op:send")
  const paused = pauseKanaScan(d.state)
  assert.equal(paused.mode, "paused")
  assert.equal(paused.stage, "rows")
  assert.equal(paused.text, "みず")
  assert.equal(paused.pendingKey, null)
  assert.ok(paused.generation > d.state.generation)
  assert.equal(pauseKanaScan(paused), paused, "すでに休止なら、そのまま")
  const resumed = stepKanaScan(paused, { type: "select", now: 0, key: "x" }, DEFAULTS)
  assert.deepEqual(resumed.events.map((e) => e.type), ["resumed", "highlight"])
  assert.equal(highlightedKey(resumed.state), OPS)
  assert.equal(resumed.state.text, "みず")
})

// ---- 声で読むあいだの待ち ----

const VOICE = { ...DEFAULTS, voice: true }

test("声: 光るたびの待ち（item）は中の順送りと同じ。読み終わるまで次へ進まない", () => {
  const d = driver({ settings: VOICE })
  assert.equal(d.hold.reason, "item")
  d.run(5000)
  assert.equal(d.highlighted, OPS)
  d.ended(d.hold.id)
  d.run(100)
  assert.equal(d.highlighted, "kana:group:a")
  assert.equal(d.hold.reason, "item")
})

test("声: 始めの説明（intro）のあいだは何も光らせず、読み終わってから先頭が光る", () => {
  const d = driver({ settings: VOICE, intro: true })
  assert.equal(d.hold.reason, "intro")
  assert.equal(d.hold.announce, undefined)
  assert.equal(d.highlighted, null)
  d.ended(d.hold.id)
  d.tick()
  assert.equal(d.highlighted, OPS)
})

// 光っている物を、読み終わりを返しながら待って選ぶ
function voicedPick(d, key) {
  for (let i = 0; i < 4000; i++) {
    if (d.hold) d.ended(d.hold.id)
    if (d.highlighted === key && !d.state.settling) return d.select(key)
    d.tick()
  }
  throw new Error(`${key} が光らない`)
}

test("声: 文字を選んだ直後は何も光らせず、選んだ文字を読み終わってから 1 段目の先頭が光る", () => {
  const d = driver({ settings: VOICE })
  voicedPick(d, "kana:group:ma")
  voicedPick(d, "kana:char:み")
  assert.equal(d.highlighted, null)
  assert.equal(d.hold.reason, "announce")
  assert.deepEqual(d.hold.announce, { type: "insert", char: "み", text: "み" })
  d.run(5000)
  assert.equal(d.highlighted, null, "読み終わるまで先頭を光らせない")
  d.ended(d.hold.id)
  d.tick()
  assert.equal(d.highlighted, OPS)
  assert.equal(d.hold.reason, "item")
})

test("声: 選んだ結果ごとに読む物（announce）が付く", () => {
  const d = driver({ settings: VOICE, text: "なす" })
  voicedPick(d, SYMBOLS)
  voicedPick(d, "kana:mark:dakuten")
  assert.deepEqual(d.hold.announce, { type: "modify", char: "ず", text: "なず" })
  voicedPick(d, SYMBOLS)
  voicedPick(d, "kana:mark:handakuten")
  assert.deepEqual(d.hold.announce, { type: "rejected", reason: "notModifiable", text: "なず" })
  voicedPick(d, OPS)
  voicedPick(d, "kana:op:delete")
  assert.deepEqual(d.hold.announce, { type: "delete", char: "ず", text: "な" })
  voicedPick(d, OPS)
  voicedPick(d, "kana:op:read")
  assert.deepEqual(d.hold.announce, { type: "read", text: "な" })
  voicedPick(d, OPS)
  voicedPick(d, "kana:op:clear")
  assert.equal(d.hold.reason, "confirm")
  voicedPick(d, CONFIRM_YES)
  assert.deepEqual(d.hold.announce, { type: "clear", char: null, text: "" })
})

test("声: 組を選んだ時・もどる時は読む物を足さず、すぐ先頭が光る（item の待ち）", () => {
  const d = driver({ settings: VOICE })
  voicedPick(d, "kana:group:ka")
  assert.equal(d.highlighted, "kana:char:か")
  assert.equal(d.hold.reason, "item")
  voicedPick(d, BACK.key)
  assert.equal(d.highlighted, OPS)
  assert.equal(d.hold.reason, "item")
})

test("声: 待ちの id は段が変わっても重ならない。前の段の id を返しても今の待ちは外れない", () => {
  const d = driver({ settings: VOICE })
  const ids = [d.hold.id]
  voicedPick(d, "kana:group:ka")
  ids.push(d.hold.id)
  voicedPick(d, "kana:char:か")
  ids.push(d.hold.id)
  assert.equal(new Set(ids).size, ids.length)
  assert.ok(ids[2] > ids[1] && ids[1] > ids[0])
  d.ended(ids[0])
  d.ended(ids[1])
  assert.equal(d.hold.id, ids[2])
  d.started(ids[2], 3000)
  assert.equal(d.hold.maxMs, 3000)
})

test("声: 2 段目で選んでいる最中に読み終わりが遅れても、選べる（中の順送りと同じ）", () => {
  const d = driver({ settings: VOICE })
  voicedPick(d, "kana:group:ka")
  d.tick()
  assert.ok(d.hold)
  d.select("kana:char:か")
  assert.equal(d.text, "か")
})

// ---- 段が変わった直後 ----

test("段が変わった直後は、開眼の tick を 1 回見るまで選ばない（タップ・キーで、選んでいない先頭が決まらないように）", () => {
  const d = driver()
  d.pick("kana:group:a")
  assert.equal(d.highlighted, "kana:char:あ")
  assert.equal(d.state.settling, true)
  assert.deepEqual(d.select("kana:char:あ"), [])
  assert.equal(d.text, "")
  d.tick("refractory")
  assert.equal(d.state.settling, true, "開眼でない tick では明けない")
  d.tick()
  assert.equal(d.state.settling, false)
  d.select("kana:char:あ")
  assert.equal(d.text, "あ")
})

test("始めた直後と、休止から戻る時は待たない", () => {
  const d = driver({ text: "み" })
  assert.equal(d.state.settling, false)
  d.type(OPS, "kana:op:pause")
  d.select("anything")
  assert.equal(d.mode, "scanning")
})

test("開眼の tick で段が変わった時（2 段目で何も選ばず 1 段目へ戻った時）は、その tick では明けない", () => {
  const d = driver()
  d.pick("kana:group:a")
  d.tick()
  assert.equal(d.state.settling, false)
  for (let i = 0; i < 4000 && d.stage === "cells"; i++) d.tick()
  assert.equal(d.stage, "rows")
  assert.equal(d.state.settling, true, "戻った tick が開眼でも、次の開眼を見るまでは選ばない")
  assert.deepEqual(d.select(d.highlighted), [])
  d.tick()
  assert.equal(d.state.settling, false)
})
