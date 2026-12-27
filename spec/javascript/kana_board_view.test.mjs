// 文字盤の画面に並べる表（app/helpers/kana_boards_helper.rb）が、光る順の表（kana_table.js）と同じであること。
// どちらかだけ直す事故を防ぐ（ヘルパーの並びを読み、表の key と比べる）
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { BACK, GROUPS, SPEECH_NAMES } from "../../app/javascript/blink/kana_table.js"

const ruby = readFileSync(new URL("../../app/helpers/kana_boards_helper.rb", import.meta.url), "utf8")
const locale = readFileSync(new URL("../../config/locales/ja.yml", import.meta.url), "utf8")

test("あ〜わ行の key と文字が、表と同じ順で並ぶ", () => {
  const rows = [...ruby.matchAll(/%w\[(\w+) (\S+)\]/g)].map(([, key, chars]) => [`kana:group:${key}`, chars])
  const expected = GROUPS.filter((group) => group.cells[0].kind === "char").map((group) => [group.key, group.cells.map((cell) => cell.char).join("")])
  assert.deepEqual(rows, expected)
})

test("操作・記号の key が、表と同じ順で並ぶ", () => {
  const ops = ruby.match(/OPS = %w\[([^\]]+)\]/)[1].split(/\s+/).map((op) => `kana:op:${op}`)
  assert.deepEqual(ops, GROUPS.find((group) => group.key === "kana:group:ops").cells.map((cell) => cell.key))
  const symbols = [...ruby.matchAll(/\[ "(kana:[\w:]+)", /g)].map(([, key]) => key)
  assert.deepEqual(symbols, GROUPS.find((group) => group.key === "kana:group:symbols").cells.map((cell) => cell.key))
  assert.equal(BACK.key, "kana:back")
})

test("表が使う文言の名前（SPEECH_NAMES）が、すべて ja.yml の kana_boards.show.names にある（表に出す名前と読む名前）", () => {
  const names = locale.match(/\n      names:\n((?: {8}.*\n)+)/)[1]
  for (const name of SPEECH_NAMES) {
    assert.match(names, new RegExp(`\\n? {8}${name}:\\n {10}label: "[^"]+"\\n {10}speech: "[^"]+"`), name)
  }
})
