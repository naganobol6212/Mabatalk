import { test } from "node:test"
import assert from "node:assert/strict"
import {
  BACK,
  GROUPS,
  MAX_LENGTH,
  SPACE,
  SPEECH_NAMES,
  appendCell,
  cellOf,
  clearText,
  deleteLast,
  groupOf,
  isValidText,
  textLength
} from "../../app/javascript/blink/kana_table.js"

const KANA = [
  "あいうえお", "かきくけこ", "さしすせそ", "たちつてと", "なにぬねの",
  "はひふへほ", "まみむめも", "やゆよ", "らりるれろ", "わをんー"
]

// 文字を 1 つずつ入れる（入らなければ落とす）
function typed(chars, start = "") {
  let text = start
  for (const char of chars) {
    const result = appendCell(text, `kana:char:${char}`)
    assert.equal(result.ok, true, `${char} が入らない`)
    text = result.text
  }
  return text
}

test("組は 操作 → あ〜わ行 → 記号 の順に 12 個ある", () => {
  assert.deepEqual(GROUPS.map((group) => group.key), [
    "kana:group:ops", "kana:group:a", "kana:group:ka", "kana:group:sa", "kana:group:ta", "kana:group:na",
    "kana:group:ha", "kana:group:ma", "kana:group:ya", "kana:group:ra", "kana:group:wa", "kana:group:symbols"
  ])
})

test("あ〜わ行の文字は、いつもの五十音表の並び（上から）で 1 回ずつある", () => {
  const kanaGroups = GROUPS.slice(1, 11)
  assert.deepEqual(kanaGroups.map((group) => group.cells.map((cell) => cell.char).join("")), KANA)
  const chars = kanaGroups.flatMap((group) => group.cells.map((cell) => cell.char))
  assert.equal(new Set(chars).size, chars.length)
  for (const group of kanaGroups) for (const cell of group.cells) assert.equal(cell.kind, "char")
})

test("記号の組は ゛・゜・小・空白、操作の組は 伝える・1 文字消す・読む・全部消す・休止", () => {
  assert.deepEqual(groupOf("kana:group:symbols").cells.map((cell) => cell.key), [
    "kana:mark:dakuten", "kana:mark:handakuten", "kana:mark:small", "kana:space"
  ])
  assert.deepEqual(groupOf("kana:group:ops").cells.map((cell) => [cell.key, cell.op, cell.kind]), [
    ["kana:op:send", "send", "op"],
    ["kana:op:delete", "delete", "op"],
    ["kana:op:read", "read", "op"],
    ["kana:op:clear", "clear", "op"],
    ["kana:op:pause", "pause", "op"]
  ])
})

test("key は全部ちがい、scan_sequencer の確認の key（confirm:）と重ならない", () => {
  const keys = [BACK.key, ...GROUPS.map((group) => group.key), ...GROUPS.flatMap((group) => group.cells.map((cell) => cell.key))]
  assert.equal(new Set(keys).size, keys.length)
  for (const key of keys) assert.match(key, /^kana:/)
})

test("cellOf・groupOf は key から引ける。知らない key は null", () => {
  assert.equal(cellOf("kana:char:み").char, "み")
  assert.equal(cellOf(BACK.key), BACK)
  assert.equal(cellOf("kana:group:a"), null)
  assert.equal(groupOf("kana:group:ma").cells.length, 5)
  assert.equal(groupOf("kana:char:み"), null)
  assert.equal(groupOf("kana:char:み".replace("char", "nope")), null)
})

test("読みの表に抜けが無い: 光る物すべてに、文字そのもの（text）か文言の名前（name）がある", () => {
  const all = [BACK, ...GROUPS, ...GROUPS.flatMap((group) => group.cells)]
  const names = new Set()
  for (const item of all) {
    for (const field of ["label", "speech"]) {
      const value = item[field]
      assert.ok(value, `${item.key} の ${field} が無い`)
      const hasText = typeof value.text === "string" && value.text !== ""
      const hasName = typeof value.name === "string" && value.name !== ""
      assert.ok(hasText !== hasName, `${item.key} の ${field} は text か name の片方だけ`)
      if (hasName) names.add(value.name)
    }
  }
  assert.deepEqual([...names].sort(), [...SPEECH_NAMES].sort())
})

test("行の読みは「あ」「か」と短く、操作・記号は文言の名前", () => {
  assert.deepEqual(groupOf("kana:group:a").speech, { text: "あ" })
  assert.deepEqual(groupOf("kana:group:ka").speech, { text: "か" })
  assert.deepEqual(groupOf("kana:group:wa").speech, { text: "わ" })
  assert.deepEqual(groupOf("kana:group:ops").speech, { name: "ops" })
  assert.deepEqual(groupOf("kana:group:symbols").speech, { name: "symbols" })
  assert.deepEqual(cellOf("kana:char:ー").speech, { name: "longVowel" })
  assert.deepEqual(cellOf("kana:char:み").speech, { text: "み" })
})

test("文字を足す: 後ろに 1 文字つく", () => {
  assert.deepEqual(appendCell("み", "kana:char:す"), { ok: true, text: "みす", change: { type: "insert", char: "す" } })
  assert.deepEqual(appendCell("", "kana:char:ー"), { ok: true, text: "ー", change: { type: "insert", char: "ー" } })
})

test("濁点: 変えられる文字は全部変わる", () => {
  const table = {
    か: "が", き: "ぎ", く: "ぐ", け: "げ", こ: "ご", さ: "ざ", し: "じ", す: "ず", せ: "ぜ", そ: "ぞ",
    た: "だ", ち: "ぢ", つ: "づ", て: "で", と: "ど", は: "ば", ひ: "び", ふ: "ぶ", へ: "べ", ほ: "ぼ"
  }
  for (const [from, to] of Object.entries(table)) {
    assert.deepEqual(appendCell(`み${from}`, "kana:mark:dakuten"), { ok: true, text: `み${to}`, change: { type: "modify", char: to } })
  }
})

test("半濁点: は行だけ変わる", () => {
  const table = { は: "ぱ", ひ: "ぴ", ふ: "ぷ", へ: "ぺ", ほ: "ぽ" }
  for (const [from, to] of Object.entries(table)) {
    assert.deepEqual(appendCell(from, "kana:mark:handakuten"), { ok: true, text: to, change: { type: "modify", char: to } })
  }
})

test("小さい文字: つ・や・ゆ・よ・あ・い・う・え・お だけ変わる", () => {
  const table = { つ: "っ", や: "ゃ", ゆ: "ゅ", よ: "ょ", あ: "ぁ", い: "ぃ", う: "ぅ", え: "ぇ", お: "ぉ" }
  for (const [from, to] of Object.entries(table)) {
    assert.deepEqual(appendCell(`き${from}`, "kana:mark:small"), { ok: true, text: `き${to}`, change: { type: "modify", char: to } })
  }
})

test("変えられない時は何も変えない（文が空・変えられない文字・もう変えた文字・空白・ー）", () => {
  const cases = [
    ["", "kana:mark:dakuten"],
    ["な", "kana:mark:dakuten"],
    ["か", "kana:mark:handakuten"],
    ["か", "kana:mark:small"],
    ["ず", "kana:mark:dakuten"],
    ["ば", "kana:mark:handakuten"],
    ["ぱ", "kana:mark:dakuten"],
    ["っ", "kana:mark:small"],
    ["っ", "kana:mark:dakuten"],
    [`み${SPACE}`, "kana:mark:dakuten"],
    ["ー", "kana:mark:small"],
    ["わ", "kana:mark:small"]
  ]
  for (const [text, key] of cases) {
    assert.deepEqual(appendCell(text, key), { ok: false, text, error: "notModifiable" }, `${text} に ${key}`)
  }
})

test("空白: 文の頭と、空白の続きには入らない", () => {
  assert.deepEqual(appendCell("", "kana:space"), { ok: false, text: "", error: "spaceNotAllowed" })
  assert.deepEqual(appendCell(`み${SPACE}`, "kana:space"), { ok: false, text: `み${SPACE}`, error: "spaceNotAllowed" })
  assert.deepEqual(appendCell("み", "kana:space"), { ok: true, text: `み${SPACE}`, change: { type: "insert", char: SPACE } })
  assert.equal(SPACE, "\u3000")
})

test("40 文字まで入る。41 文字目は入らないが、濁点などで変えることはできる", () => {
  assert.equal(MAX_LENGTH, 40)
  const full = "か".repeat(40)
  assert.equal(appendCell("か".repeat(39), "kana:char:す").ok, true)
  assert.deepEqual(appendCell(full, "kana:char:す"), { ok: false, text: full, error: "full" })
  assert.deepEqual(appendCell(full, "kana:space"), { ok: false, text: full, error: "full" })
  assert.deepEqual(appendCell(full, "kana:mark:dakuten"), {
    ok: true, text: `${"か".repeat(39)}が`, change: { type: "modify", char: "が" }
  })
  assert.equal(textLength(full), 40)
})

test("足す・変える物でない key（操作・もどる・組・知らない key）は受けない", () => {
  for (const key of ["kana:op:send", BACK.key, "kana:group:a", "kana:char:ア", "nope"]) {
    assert.deepEqual(appendCell("み", key), { ok: false, text: "み", error: "notInsertable" })
  }
})

test("1 文字消す: 最後の 1 文字を消す。濁点・小さい文字は付けた文字ごと消える", () => {
  const text = typed("みす")
  const voiced = appendCell(text, "kana:mark:dakuten").text
  assert.deepEqual(deleteLast(voiced), { ok: true, text: "み", change: { type: "delete", char: "ず" } })
  assert.deepEqual(deleteLast("きゃ"), { ok: true, text: "き", change: { type: "delete", char: "ゃ" } })
  assert.deepEqual(deleteLast(""), { ok: false, text: "", error: "empty" })
})

test("全部消す: 空にする。空なら何もしない", () => {
  assert.deepEqual(clearText("みず"), { ok: true, text: "", change: { type: "clear", char: null } })
  assert.deepEqual(clearText(""), { ok: false, text: "", error: "empty" })
})

test("isValidText: ひらがな・ー・空白だけで 1〜40 文字、頭が空白でなく空白が続かない", () => {
  assert.equal(isValidText("みずがのみたい"), true)
  assert.equal(isValidText(`きょうは${SPACE}さむい`), true)
  assert.equal(isValidText("らーめん"), true)
  assert.equal(isValidText("ぱっ"), true)
  assert.equal(isValidText("あ".repeat(40)), true)
  assert.equal(isValidText(""), false)
  assert.equal(isValidText("あ".repeat(41)), false)
  assert.equal(isValidText(`${SPACE}み`), false)
  assert.equal(isValidText(`み${SPACE}${SPACE}ず`), false)
  assert.equal(isValidText("ミズ"), false)
  assert.equal(isValidText("水"), false)
  assert.equal(isValidText("み ず"), false)
  assert.equal(isValidText("ゎ"), false)
  assert.equal(isValidText(null), false)
})

test("この表で作れる文は、必ず isValidText を通る", () => {
  let text = typed("きよ")
  text = appendCell(text, "kana:mark:small").text
  text = typed("うは", text)
  text = appendCell(text, "kana:space").text
  text = typed("さむい", text)
  assert.equal(text, `きょうは${SPACE}さむい`)
  assert.equal(isValidText(text), true)
})

test("表は凍らせてあり、外から書き換えられない", () => {
  assert.equal(Object.isFrozen(GROUPS), true)
  assert.equal(Object.isFrozen(GROUPS[1]), true)
  assert.equal(Object.isFrozen(GROUPS[1].cells), true)
  assert.equal(Object.isFrozen(GROUPS[1].cells[0]), true)
  assert.equal(Object.isFrozen(BACK), true)
})
