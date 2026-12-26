// 合図の音（Web Audio）と、選んだ文の読み上げ（speechSynthesis）。画面のどこからでも同じ準備を使えるよう、1 つだけ持つ。
// ここだけはブラウザの機能を使う（node のテストはしない）。外部のサービスは使わない。
//
// prepareSound … 必ずタップの処理の中で呼ぶ（iPad の Safari は、タップの中で準備しないと音が出ない）。
//   iPad では、何もしないと合図の音が聞こえなかった（消音スイッチ・音の種類の扱い）。audioSession を playback にして直す。
// wakeSound    … 画面に戻った時・読み上げのあとなど、タップの外で止まった音を起こし直す（準備していなければ何もしない）。
//   iPad の Safari は、ホームに出ると音が interrupted になり、タップの外の resume() では戻らないことがある
//   （WebKit の既知の不具合 273511・281955・263627・276016）。戻らない時は watchSound に「鳴らせない」を知らせる
// restoreSound … タップ・キーの処理の中で、止まった音を確かに戻す。準備していない・鳴らせる時は何もしない。
//   止まっている（running でない）音は、resume() に頼らず作り直す（interrupted のまま固まった音は resume() でも戻らない）
// watchSound   … 「準備した音が鳴らせない」かどうかを知らせてもらう（画面に「音を戻す」を出すため）。戻り値で止める
// playSound    … 鳴らす。準備していない・使えない時は何もしない（音が出なくても画面の合図で進められる）
//   pon    … 保持時間に届いた（長いまばたきを受け付けた）。本人向けの「届いた」の合図はこれ 1 つ
//   cue    … 調整の区切り（「目を開けて」「目を閉じて」の始め）
//   finish … 調整の終わり（短く 2 回）
//   alert  … カメラでスキャン中に、カメラ・読み取りが途中で止まって休止した（介助者を呼ぶ。低い音を長めに 2 回）
//
// 読み上げ:
// prepareSpeech … 声の一覧を読み、遅れて届いた時も選び直す（voiceschanged）。何度呼んでもよい
// speak(text)   … 前の読み上げを止めてから、ja-JP で読む。読めない時は false を返す（呼ぶ側が文を大きく出す）。
//   読めない時: speechSynthesis が無い / 端末の中の日本語の声が無い（声の一覧がまだ届いていない時も）/
//             「聞こえない」と決めた（setSpeechHeard(false)）
//   使うのは端末の中の声（localService）だけで、必ずその声を指定する。ネット経由の声（Chrome の「Google 日本語」など）は、
//   読む文が外へ送られるので使わない（声を指定しないと、ブラウザがネット経由の声を選ぶことがある）
//   iPad は、最初の読み上げをタップの中で行わないと話し始めない見込み。「音を確かめて開始」の試しの読み上げがそれを兼ねる
//   読み終わった時（失敗も）に合図の音を起こし直す（読み上げで音が止まったままにならないように）
//   読み始めたあとで拒まれた・失敗した時（utterance の error）は onFailed を呼ぶ（呼ぶ側が文を大きく出す）。
//   前の読み上げを自分で止めた時に届く canceled・interrupted は、失敗と数えない
// stopSpeech    … 読み上げを止める（画面が隠れた・ページを離れる時）

const SOUNDS = {
  pon: [{ frequency: 880, at: 0, ms: 160 }],
  cue: [{ frequency: 660, at: 0, ms: 120 }],
  finish: [{ frequency: 660, at: 0, ms: 100 }, { frequency: 660, at: 0.18, ms: 100 }],
  alert: [{ frequency: 440, at: 0, ms: 300 }, { frequency: 440, at: 0.45, ms: 300 }]
}
const VOLUME = 0.35

let context = null
let blocked = false
let checkTimer = null
const watchers = new Set()
// 戻そうとしてから、まだ鳴らせないと決めるまでの待ち（resume() は非同期で、すぐには running にならない）
const CHECK_MS = 800

function usePlaybackSession() {
  try {
    if (navigator.audioSession && navigator.audioSession.type !== "playback") navigator.audioSession.type = "playback"
  } catch {
    // audioSession が無い・変えられないブラウザでは、そのまま進める
  }
}

function setBlocked(value) {
  if (blocked === value) return
  blocked = value
  for (const watcher of watchers) watcher(blocked)
}

function checkSound() {
  setBlocked(Boolean(context) && context.state !== "running")
}

function checkSoon() {
  clearTimeout(checkTimer)
  checkTimer = setTimeout(checkSound, CHECK_MS)
}

function createContext() {
  const created = new AudioContext()
  created.addEventListener?.("statechange", () => {
    if (created !== context) return
    if (created.state === "running") setBlocked(false)
    else checkSoon()
  })
  return created
}

// 必ずタップ・キーの処理の中で呼ぶ。止まっている音は作り直す
export function prepareSound() {
  usePlaybackSession()
  try {
    if (context && context.state !== "running") {
      context.close?.().catch(() => {})
      context = null
    }
    context ??= createContext()
    // 無音を一瞬鳴らして、出力を起こしておく
    const silent = context.createBufferSource()
    silent.buffer = context.createBuffer(1, 1, 22050)
    silent.connect(context.destination)
    silent.start(0)
  } catch {
    context = null
  }
  wakeSound()
}

export function restoreSound() {
  if (context && context.state !== "running") prepareSound()
}

export function wakeSound() {
  if (!context) return
  usePlaybackSession()
  if (context.state === "running") return setBlocked(false)
  // interrupted のままの音は、いったん suspend してから resume すると戻ることがある（WebKit 276016 の回避策）
  const resumed = context.state === "interrupted"
    ? context.suspend().catch(() => {}).then(() => context?.resume())
    : context.resume()
  resumed?.catch?.(() => {})
  checkSoon()
}

export function watchSound(watcher) {
  watchers.add(watcher)
  watcher(blocked)
  return () => watchers.delete(watcher)
}

// 鳴らす時に running でなければ、その場で「鳴らせない」を知らせる（本人の「届いた」の合図を黙って落とさない）
export function playSound(kind) {
  const tones = SOUNDS[kind]
  if (!context || !tones) return
  if (context.state !== "running") setBlocked(true)
  wakeSound()
  try {
    for (const { frequency, at, ms } of tones) tone(frequency, context.currentTime + at, ms / 1000)
  } catch {
    // 鳴らせなくても止めない
  }
}

function tone(frequency, start, seconds) {
  const oscillator = context.createOscillator()
  const gain = context.createGain()
  oscillator.type = "sine"
  oscillator.frequency.value = frequency
  gain.gain.setValueAtTime(0, start)
  gain.gain.linearRampToValueAtTime(VOLUME, start + 0.01)
  gain.gain.setValueAtTime(VOLUME, start + seconds - 0.03)
  gain.gain.linearRampToValueAtTime(0, start + seconds)
  oscillator.connect(gain).connect(context.destination)
  oscillator.start(start)
  oscillator.stop(start + seconds + 0.02)
}

let voice = null
let speechHeard = true
let listening = false

const speechSupported = () => typeof window !== "undefined" && "speechSynthesis" in window && typeof SpeechSynthesisUtterance === "function"

function pickVoice() {
  const voices = window.speechSynthesis.getVoices()
  const local = voices.filter((candidate) => candidate.localService && /^ja/i.test(candidate.lang))
  voice = local.find((candidate) => candidate.lang === "ja-JP") ?? local[0] ?? null
}

export function prepareSpeech() {
  if (!speechSupported()) return
  try {
    pickVoice()
    if (!listening) window.speechSynthesis.addEventListener("voiceschanged", pickVoice)
    listening = true
  } catch {
    // 声の一覧が読めない時は、読まずに文を大きく出す
  }
}

export function setSpeechHeard(heard) {
  speechHeard = heard
}

const NOT_FAILURES = ["canceled", "interrupted"]

export function speak(text, { onFailed } = {}) {
  if (!speechSupported() || !speechHeard || !text) return false
  // 声の一覧は遅れて届くことがあるので、読むたびに選び直す
  prepareSpeech()
  if (!voice) return false
  try {
    window.speechSynthesis.cancel()
    const utterance = new SpeechSynthesisUtterance(text)
    utterance.lang = "ja-JP"
    utterance.voice = voice
    utterance.onend = wakeSound
    utterance.onerror = (event) => {
      wakeSound()
      if (!NOT_FAILURES.includes(event?.error)) onFailed?.()
    }
    window.speechSynthesis.speak(utterance)
    return true
  } catch {
    return false
  }
}

export function stopSpeech() {
  try {
    if (speechSupported()) window.speechSynthesis.cancel()
  } catch {
    // 止められなくても進める
  }
}
