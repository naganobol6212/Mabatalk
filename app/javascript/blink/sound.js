// 合図の音（audio 要素で、短い音のファイルを鳴らす）と、選んだ文の読み上げ（speechSynthesis）。画面のどこからでも同じ準備を使えるよう、1 つだけ持つ。
// ここだけはブラウザの機能を使う（node のテストはしない）。外部のサービスは使わない。音のファイルは同じサイト（public/blink/sounds）から配る。
//
// なぜ audio 要素か: iPad の Safari（iPadOS 26.6.1）で、ホームから戻ったあと Web Audio（AudioContext）は
//   resume しても・作り直しても（タップの外では）鳴らなかった（state は running のまま無音になることもある。WebKit 291892・217606）。
//   比べたページで、タップなしで鳴ったのは「最初のタップで準備した audio 要素」だけだった。そのやり方をそのまま使う。
//
// prepareSound … 必ずタップの処理の中で呼ぶ（iPad の Safari は、タップの中で一度鳴らした audio 要素しか、あとでタップの外で鳴らせない）。
//   audioSession を playback にし（消音スイッチで消えないように）、4 つの音の要素を作って、消したまま一度流して止める。
//   要素は作り直さず、ずっと使い回す
// restoreSound … タップ・キーの処理の中で、鳴らせなくなった音（play() が拒まれた）を使えるようにし直す。それ以外は何もしない
// watchSound   … 「準備した音が鳴らせない（play() が拒まれた）」かどうかを知らせてもらう（画面に「音を戻す」を出すため）。戻り値で止める
// playSound    … 鳴らす。準備していない時は何もしない（音が出なくても画面の合図で進められる）
//   pon    … 保持時間に届いた（長いまばたきを受け付けた）。本人向けの「届いた」の合図はこれ 1 つ
//   cue    … 調整の区切り（「目を開けて」「目を閉じて」の始め）
//   finish … 調整の終わり（短く 2 回）
//   alert  … カメラでスキャン中に、カメラ・読み取りが途中で止まって休止した（介助者を呼ぶ。低い音を長めに 2 回）
//   音ごとに要素を分けるので、違う音は重なっても欠けない。同じ音を続けて鳴らした時は、頭から鳴らし直す
//   音のファイルは bin/rails blink:sounds で作る（高さ・長さ・大きさは前の Web Audio の音と同じ）
//
// ロック画面などに「再生中」が残らないよう、どの音も 1 秒未満で、鳴り終われば止まる。

const SOUND_NAMES = ["pon", "cue", "finish", "alert"]
const SOUND_PATH = "/blink/sounds"

const players = new Map()
let blocked = false
const watchers = new Set()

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

// 「鳴らせない」と決めるのは、ブラウザに拒まれた時（NotAllowedError）だけ。
// 読み込み途中で止めた（AbortError）などは、次に鳴らせば鳴るので知らせない
function refused(error) {
  if (error?.name === "NotAllowedError") setBlocked(true)
}

function createPlayer(name) {
  const element = new Audio(`${SOUND_PATH}/${name}.wav`)
  element.preload = "auto"
  element.setAttribute("playsinline", "")
  element.disableRemotePlayback = true
  return { element, priming: false }
}

// タップの中で、消したまま一度流して止める（これで、あとからタップの外でも鳴らせる）。
// 流している途中で本当に鳴らす（playSound）ことになったら、止めずにそのまま鳴らす
function prime(player) {
  const { element } = player
  player.priming = true
  element.muted = true
  let played
  try {
    played = element.play()
  } catch (error) {
    played = Promise.reject(error)
  }
  Promise.resolve(played).then(
    () => {
      if (!player.priming) return
      player.priming = false
      element.pause()
      element.currentTime = 0
      element.muted = false
      setBlocked(false)
    },
    (error) => {
      if (!player.priming) return
      player.priming = false
      element.muted = false
      refused(error)
    }
  )
}

// 必ずタップ・キーの処理の中で呼ぶ
export function prepareSound() {
  usePlaybackSession()
  for (const name of SOUND_NAMES) {
    if (players.has(name)) continue
    try {
      const player = createPlayer(name)
      players.set(name, player)
      prime(player)
    } catch {
      // audio 要素が使えないブラウザでは、音なしで進める（画面の合図で進められる）
    }
  }
  restoreSound()
}

export function restoreSound() {
  if (!blocked) return
  usePlaybackSession()
  for (const player of players.values()) prime(player)
}

export function watchSound(watcher) {
  watchers.add(watcher)
  watcher(blocked)
  return () => watchers.delete(watcher)
}

export function playSound(kind) {
  const player = players.get(kind)
  if (!player) return
  const { element } = player
  player.priming = false
  try {
    element.muted = false
    element.currentTime = 0
    Promise.resolve(element.play()).then(() => setBlocked(false), refused)
  } catch (error) {
    refused(error)
  }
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
    utterance.onerror = (event) => {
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
