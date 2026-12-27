// あいうえお表（文字で伝える）の表と、文を 1 手ぶん進める決まり。DOM も時計も持たない。
//
// 表（GROUPS）は光る順に並べる: 操作 → あ → か → さ → た → な → は → ま → や → ら → わ → 記号。
// どの組も、中の文字（cells）は上から順に光る。組の中の最後に光る「もどる」は BACK（どの組でも同じ）。
//
// 光る物は、どれも { key, label, speech } を持つ。label は表に出す物、speech は光った時に読む物で、
//   { text: "あ" } … その文字をそのまま出す・読む
//   { name: "dakuten" } … 文言の名前。画面の側で ja.yml の文言に置き換える（View に日本語を直書きしないため）。
//                          使う名前は SPEECH_NAMES にまとめてある
// 行は「あ」「か」と短く読む（「あ行」とは読まない。速さを上げても声が先に限界にならないように）。
//
// 文（text）は、ひらがな・ー・空白（全角）だけ、MAX_LENGTH 文字まで。
//   appendCell(text, key) … 文字・空白を後ろに足す。濁点・半濁点・小さい文字は直前の 1 文字を変える
//   deleteLast(text)      … 最後の 1 文字を消す（濁点・小さい文字は、付けた文字ごと消える）
//   clearText(text)       … 全部消す
// どれも { ok: true, text, change: { type, char } } か { ok: false, text, error } を返す（text は変わらない）。
//   change.type: insert（足した）/ modify（変えた。char は変わったあとの文字）/ delete（消した文字）/ clear
//   error: full（40 文字に届いている）/ notModifiable（直前の文字が変えられない）/ spaceNotAllowed（文の頭・空白の続き）/
//          empty（文が空）/ notInsertable（足す・変える物でない key）
// 変えた文字をもう一度選んでも元には戻さない（分かりにくいので。直すのは「1 文字消す」）。

export const MAX_LENGTH = 40
export const SPACE = "\u3000"

const KANA_ROWS = [
  ["a", "あいうえお"], ["ka", "かきくけこ"], ["sa", "さしすせそ"], ["ta", "たちつてと"], ["na", "なにぬねの"],
  ["ha", "はひふへほ"], ["ma", "まみむめも"], ["ya", "やゆよ"], ["ra", "らりるれろ"], ["wa", "わをんー"]
]

const DAKUTEN = pairs("かきくけこさしすせそたちつてとはひふへほ", "がぎぐげござじずぜぞだぢづでどばびぶべぼ")
const HANDAKUTEN = pairs("はひふへほ", "ぱぴぷぺぽ")
const SMALL = pairs("つやゆよあいうえお", "っゃゅょぁぃぅぇぉ")
const MARKS = Object.freeze({ dakuten: DAKUTEN, handakuten: HANDAKUTEN, small: SMALL })

// 読みが文字そのものでない物（ー は「のばす」と読む）
const CHAR_SPEECH_NAMES = Object.freeze({ ー: "longVowel" })

function pairs(from, to) {
  const fromChars = [...from]
  const toChars = [...to]
  return Object.freeze(Object.fromEntries(fromChars.map((char, index) => [char, toChars[index]])))
}

function named(name) {
  return Object.freeze({ name })
}

function literal(text) {
  return Object.freeze({ text })
}

function item(fields) {
  return Object.freeze(fields)
}

function charCell(char) {
  const speechName = CHAR_SPEECH_NAMES[char]
  return item({ key: `kana:char:${char}`, kind: "char", char, label: literal(char), speech: speechName ? named(speechName) : literal(char) })
}

function opCell(op) {
  return item({ key: `kana:op:${op}`, kind: "op", op, label: named(op), speech: named(op) })
}

function group(key, label, cells) {
  return item({ key: `kana:group:${key}`, label, speech: label, cells: Object.freeze(cells) })
}

export const BACK = item({ key: "kana:back", kind: "back", label: named("back"), speech: named("back") })

export const GROUPS = Object.freeze([
  group("ops", named("ops"), ["send", "delete", "read", "clear", "pause"].map(opCell)),
  ...KANA_ROWS.map(([key, chars]) => group(key, literal([...chars][0]), [...chars].map(charCell))),
  group("symbols", named("symbols"), [
    item({ key: "kana:mark:dakuten", kind: "mark", mark: "dakuten", label: literal("゛"), speech: named("dakuten") }),
    item({ key: "kana:mark:handakuten", kind: "mark", mark: "handakuten", label: literal("゜"), speech: named("handakuten") }),
    item({ key: "kana:mark:small", kind: "mark", mark: "small", label: named("small"), speech: named("small") }),
    item({ key: "kana:space", kind: "space", label: named("space"), speech: named("space") })
  ])
])

export const SPEECH_NAMES = Object.freeze([
  "ops", "symbols", "back", "send", "delete", "read", "clear", "pause",
  "dakuten", "handakuten", "small", "space", "longVowel"
])

const CELLS = new Map([[BACK.key, BACK], ...GROUPS.flatMap((g) => g.cells.map((cell) => [cell.key, cell]))])
const GROUPS_BY_KEY = new Map(GROUPS.map((g) => [g.key, g]))

const ALLOWED_CHARS = new Set([
  ...KANA_ROWS.flatMap(([, chars]) => [...chars]),
  ...Object.values(MARKS).flatMap((table) => Object.values(table)),
  SPACE
])

export function cellOf(key) {
  return CELLS.get(key) ?? null
}

export function groupOf(key) {
  return GROUPS_BY_KEY.get(key) ?? null
}

export function textLength(text) {
  return [...text].length
}

export function appendCell(text, key) {
  const cell = cellOf(key)
  if (cell?.kind === "mark") return modifyLast(text, cell.mark)
  if (cell?.kind !== "char" && cell?.kind !== "space") return refuse(text, "notInsertable")
  if (textLength(text) >= MAX_LENGTH) return refuse(text, "full")
  if (cell.kind === "space" && (text === "" || text.endsWith(SPACE))) return refuse(text, "spaceNotAllowed")
  const char = cell.kind === "space" ? SPACE : cell.char
  return { ok: true, text: text + char, change: { type: "insert", char } }
}

function modifyLast(text, mark) {
  const chars = [...text]
  const changed = MARKS[mark][chars.at(-1)]
  if (!changed) return refuse(text, "notModifiable")
  return { ok: true, text: chars.slice(0, -1).join("") + changed, change: { type: "modify", char: changed } }
}

export function deleteLast(text) {
  if (text === "") return refuse(text, "empty")
  const chars = [...text]
  return { ok: true, text: chars.slice(0, -1).join(""), change: { type: "delete", char: chars.at(-1) } }
}

export function clearText(text) {
  if (text === "") return refuse(text, "empty")
  return { ok: true, text: "", change: { type: "clear", char: null } }
}

// 送ってよい文か（ひらがな・ー・空白だけ、1〜MAX_LENGTH 文字、頭が空白でなく空白が続かない）。
// この表の appendCell だけで作った文は、空でなければ必ず通る
export function isValidText(text) {
  if (typeof text !== "string" || text === "") return false
  const chars = [...text]
  if (chars.length > MAX_LENGTH || chars[0] === SPACE) return false
  return chars.every((char, index) => ALLOWED_CHARS.has(char) && !(char === SPACE && chars[index - 1] === SPACE))
}

function refuse(text, error) {
  return { ok: false, text, error }
}
