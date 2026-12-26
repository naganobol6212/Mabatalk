// 合図の音（Web Audio）。画面のどこからでも同じ音の準備を使えるよう、1 つだけ持つ。
// ここだけはブラウザの機能を使う（node のテストはしない）。
//
// prepareSound … 必ずタップの処理の中で呼ぶ（iPad の Safari は、タップの中で準備しないと音が出ない）。
//   iPad では、何もしないと合図の音が聞こえなかった（消音スイッチ・音の種類の扱い）。audioSession を playback にして直す。
//   読み上げ（speechSynthesis）の準備も同じタップの中で行うので、足す時は呼ぶ側（「音を確かめて開始」）に並べる
// wakeSound    … 画面に戻った時・タップの時に、止まった音を起こし直す（準備していなければ何もしない）
// playSound    … 鳴らす。準備していない・使えない時は何もしない（音が出なくても画面の合図で進められる）
//   pon    … 保持時間に届いた（長いまばたきを受け付けた）。本人向けの「届いた」の合図はこれ 1 つ
//   cue    … 調整の区切り（「目を開けて」「目を閉じて」の始め）
//   finish … 調整の終わり（短く 2 回）
//   alert  … カメラでスキャン中に、カメラ・読み取りが途中で止まって休止した（介助者を呼ぶ。低い音を長めに 2 回）

const SOUNDS = {
  pon: [{ frequency: 880, at: 0, ms: 160 }],
  cue: [{ frequency: 660, at: 0, ms: 120 }],
  finish: [{ frequency: 660, at: 0, ms: 100 }, { frequency: 660, at: 0.18, ms: 100 }],
  alert: [{ frequency: 440, at: 0, ms: 300 }, { frequency: 440, at: 0.45, ms: 300 }]
}
const VOLUME = 0.35

let context = null

function usePlaybackSession() {
  try {
    if (navigator.audioSession && navigator.audioSession.type !== "playback") navigator.audioSession.type = "playback"
  } catch {
    // audioSession が無い・変えられないブラウザでは、そのまま進める
  }
}

export function prepareSound() {
  usePlaybackSession()
  try {
    context ??= new AudioContext()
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

export function wakeSound() {
  if (!context) return
  usePlaybackSession()
  if (context.state !== "running") context.resume().catch(() => {})
}

export function playSound(kind) {
  const tones = SOUNDS[kind]
  if (!context || !tones) return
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
