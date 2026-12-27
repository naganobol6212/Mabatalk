// 文字盤の文の決まり（kana_table.js の isValidText）と、サーバーの決まり（app/models/kana_text.rb）が同じ文字を使うこと。
// どちらかだけ直す事故を防ぐ（サーバーの文字の並びを読み、表で作れる文字と比べる）
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { GROUPS, MAX_LENGTH, SPACE, appendCell, isValidText } from "../../app/javascript/blink/kana_table.js"

const ruby = readFileSync(new URL("../../app/models/kana_text.rb", import.meta.url), "utf8")

function rubyChars() {
  const match = ruby.match(/CHARS = "([^"]+)" \\\s+"([^"]+)"/)
  assert.ok(match, "kana_text.rb に CHARS が無い")
  return new Set([...(match[1] + match[2]).replace("\\u3000", SPACE)])
}

// 表から作れる文字をすべて集める（文字をそのまま・濁点・半濁点・小さい文字・空白）
function producibleChars() {
  const chars = new Set([SPACE])
  for (const group of GROUPS) {
    for (const cell of group.cells) {
      if (cell.kind !== "char") continue
      chars.add(cell.char)
      for (const mark of ["dakuten", "handakuten", "small"]) {
        const result = appendCell(cell.char, `kana:mark:${mark}`)
        if (result.ok) chars.add(result.change.char)
      }
    }
  }
  return chars
}

test("サーバーが受ける文字は、表で作れる文字と同じ", () => {
  assert.deepEqual([...rubyChars()].sort(), [...producibleChars()].sort())
  for (const char of rubyChars()) assert.equal(isValidText(char === SPACE ? `み${char}` : char), true, char)
})

test("サーバーの長さの上限は、表と同じ", () => {
  const match = ruby.match(/MAX_LENGTH = (\d+)/)
  assert.equal(Number(match?.[1]), MAX_LENGTH)
})
