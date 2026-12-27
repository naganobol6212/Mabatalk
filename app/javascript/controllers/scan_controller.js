import { Controller } from "@hotwired/stimulus"
import { FIXED, speechLimitMs } from "../blink/config.js"
import { createBlinkSource } from "../blink/blink_source.js"
import { settingsFromCalibration } from "../blink/calibration.js"
import { createKeySource, keyIntent } from "../blink/key_switch.js"
import * as categorySequencer from "../blink/category_sequencer.js"
import * as kanaSequencer from "../blink/kana_sequencer.js"
import { MAX_LENGTH, textLength } from "../blink/kana_table.js"
import { CAMERA_STATUSES, createScanSession, scanView, sendOutcome, stepScanSession, timingSettings } from "../blink/scan_session.js"
import { playSound, prepareSpeech, restoreSound, speak, stopSpeech } from "../blink/sound.js"

// まばたきスキャン画面。状態の進め方は blink/scan_session.js（DOM なし）に任せ、
// ここは「入力を渡す・時計を回す・記録を送る・画面に出す」だけをする。
//
// 入力源（スキャンの時計を進めるのは、同時にどちらか 1 つだけ。入れ替える時は新しく作るか reset してから使う）:
//   キー・タップだけ … blink/key_switch.js の createKeySource。カメラを使っていない時（カメラのコントローラが無い今は、いつもこれ）
//   カメラ中         … blink/blink_source.js の createBlinkSource。時計はまばたき判定が持ち、キー・タップは決定だけを足す
//                      （両方を同じ口に流すと、キーの開眼が続いた区間だけ時計が進み、閉じたままの目でスキャンが進む）
// どちらの結果も deliver() に渡せば、同じ選択処理（scan_session の switch）に入る。
//
// 読み上げ（声は sound.js の speak。端末の中の日本語の声だけ）:
//   声の待ち（scanView の voiceHold）が新しくできたら、その文を読み、読み終わったら voiceEnded を返す（読めない時はすぐ返す）。
//   読み始めたら voiceStarted で上限（speechLimitMs）を伝える。待ちのあいだは次の項目へ進まない（scan_sequencer）。
//     item    … 光った項目の名前（「休止」「いいえ」「はい」も）
//     confirm … 「〇〇を伝えますか？」。カメラの時は、開始してから最初の確認だけ、選び方の説明を続けて読む
//     intro   … カメラで開始した時だけ、「伝えたい項目が光ったら、目を 1 秒閉じてください」（タップ・キーの時は頼まない）
//   「項目の読み上げ」（介助者のボタン。最初は入。端末に残さない）を切にすると、item と confirm の名前・問いかけは読まない。
//   決まった時（scan_session の announce）は、入・切に関係なく 1 回読む: 記録できたら「〇〇を伝えました」、
//   返事が遅い・失敗・届いたか分からない時は「〇〇と伝えています。介助者の方は、画面を見てください」。
//   読めない・「聞こえない」と決めた時は、その名前を大きく出す（spokenFallback）。「もう一度読む」も同じ決まりの文を読む。
//   決まった時の声を読んでいる間（上限つき）は、完了表示から先頭へ戻らない（announceStarted / announceEnded。先頭の名前で切らない）。
//   「項目の読み上げ」の入・切は scan:itemSpeech { on } で知らせ、練習の「練習」「いいえ」「はい」の声にも効かせる。
//   画面が隠れた・停止・休止・カメラが止まった・ページを離れる時は、声をすぐ止める（読み終わりの知らせは、回で見分けて捨てる）。
// 入力源へは、いつも今の画面の世代（scanView の generation）を渡す（キーの入力源は使わない。渡さないと世代の変わり目を知れない）。
// 50ms の tick（syncClock）は 1 本だけ。カメラ中は、その tick がまばたき判定の見張りにもなる（見張りは tick の時だけ働く）。
//
// カテゴリから選ぶ画面（category ターゲットがある時）は、カテゴリ → 項目の 2 段（blink/category_sequencer.js）で動く。
//   category … カテゴリの段に並ぶ物（data-key は category:<UUID>。「休止」は data-kind="pause"）
//   item     … 項目の段に並ぶ物。data-category で、どのカテゴリの物かを持つ（「カテゴリへ戻る」は data-kind="back"）
//   panel の data-stage="category" はカテゴリの段の時（と開始前）だけ、data-category は項目の段でそのカテゴリの時だけ出す。
//   段を変えてもページは移らない（音・声・カメラ・調整を続けたままにする）。光ったカテゴリの名前も、項目と同じ決まりで読む。
//
// 文字盤（あいうえお表）の画面（data-scan-kana-value が true）は、行 → 文字の 2 段（blink/kana_sequencer.js）で文を作る。
//   highlightable の data-name は光った時に読む名前、data-label は「いま光っている所」に大きく出す名前。
//   kanaGroup は行（組）。2 段目では選んだ行に data-current を付け、board に data-kana-stage="cells" を付ける（ほかの行を薄くする）。
//   draft は作っている文（scan_session の draft）。pendingQuestion は確認の問いかけ（data-key が確認中の操作の物だけ出す）。
//   選んだ結果を読む声の待ち（announce）は、「項目の読み上げ」が切でも読む（選んだ文字・消した文字・読む文・知らせ）。
//   「伝える」の確定は文（text）を付けて POST する（kana_text）。ログインしていない時（data-scan-signed-in-value が false）は
//   サーバーへ送らず、その場で「伝えました」（履歴に保存しない）にする（自由な言葉なので、保存しないなら送らない）。
//
// カメラとのやりとり。カメラのコントローラとは直接呼び合わず、document まで届くイベントでやりとりする:
//   受け取る camera-switch:status { status, calibration }
//       カメラの状態（scan_session の CAMERA_STATUSES）。starting（準備中）/ running（結果が届き始めた）/ off（使わない）。
//       starting・running の時、調整結果（calibration）から設定が作れたら（settingsFromCalibration が ok）カメラ中にする。
//       calibration を省いた時は、前に受け取ったものを使う
//   受け取る camera-switch:frame { frame }
//       推論の結果 1 つ（blink_switch の frame。撮る時に、下の札を付けておく）。now は受け取った時の performance.now()（tick と同じ時計）
//   受け取る camera-switch:start / camera-switch:stop
//       練習を終えた時・カメラを再開した時・タップ操作に切り替えた時にスキャンを始める /
//       カメラの準備を始めた時・介助者がカメラを止めた時にスキャンを止める
//   受け取る camera-switch:setup { active }
//       カメラの準備（音の確認〜練習）の間は true。そのあいだは「タップ・キーで開始」と、それを押すように書いた説明
//       （data-hide-during-camera-setup の付いた表示）を出さない（取り違えて押さないように）
//   受け取る camera-switch:lost
//       カメラでスキャン中に、カメラ・Worker が途中で止まった。休止にし（scan_session の cameraLost）、介助者を呼ぶ音を鳴らす。
//       このあとに status off が届き、時計の持ち主はキーに戻る（休止中なので、タップ・キーで再開するまで進まない）
//   知らせる scan:stopped
//       介助者がスキャンの「停止」を押した。カメラも止めてもらう（カメラ・Worker・画面のスリープ止めを残さない）
//   知らせる scan:tag { generation, highlightedKey }
//       撮る時にフレームへ付ける札（blink_source の tag）。カメラ中だけ、変わるたびに、状態を進めた直後に同期で知らせる。
//       reset で入力の回が進むと札が変わるので、知らせ直す（古い札の結果は捨てられる）。カメラの状態を受け取った時も知らせ直す
const TICK_MS = 50
const CONTROLS = "a[href], button, input, select, textarea, summary, [contenteditable]:not([contenteditable='false']), [role='button']"
const SCANNING_SCREENS = ["scanning", "confirming", "paused"]
const IDLE_VIEW = {
  screen: "idle", highlightedKey: null, pendingKey: null, done: null, haltReason: null, failures: 0,
  eyePhase: null, generation: null, wait: null
}

export default class extends Controller {
  static targets = [
    "stage", "item", "category", "highlightable", "panel", "startButton", "stopButton",
    "pendingName", "doneName", "guestNote", "repeatedNote", "haltReason", "waitReason", "spokenFallback", "blinkHint",
    "cameraLostNote", "itemSpeechButton", "itemSpeechState", "draft", "currentLabel", "kanaGroup", "board", "pendingQuestion",
    "fullNote"
  ]
  static values = { url: String, settings: Object, speech: Object, kana: Boolean, signedIn: Boolean }
  static classes = ["highlight", "waiting"]

  connect() {
    this.session = null
    this.camera = { status: "off", calibration: null }
    this.cameraSetupActive = false
    this.itemSpeech = true
    this.speechTurn = 0
    this.render()
  }

  // ページを離れる・Turbo が画面を外す時。タイマーと送信を片付け、あとから届く返事も使わない
  disconnect() {
    this.apply({ type: "stop" })
    this.session = null
    this.silence()
  }

  start() {
    // 「開始」のタップで、鳴らせなくなった合図の音も使えるようにし直す（準備していない・鳴らせる時は何もしない）
    restoreSound()
    // 読み上げの声の一覧を読んでおく（キー・タップだけで使う時も、選んだ文を読む）
    prepareSpeech()
    if (!this.session) this.prepare()
    // 選び方の説明は、カメラで開始した時だけ読む（始めの説明と、最初の確認の時）
    this.explainConfirm = this.blinking
    this.apply({ type: "start", intro: this.blinking })
    // 押した「開始」ボタンは隠れる。そのあとのキーがスキャン入力になるよう、スキャン領域へフォーカスを移す
    // （フォーカスでページを動かさない。光っている項目を見える所に置くのは keepInView がする）
    if (this.view.screen !== "idle") this.stageTarget.focus({ preventScroll: true })
  }

  // スキャン中に介助者がボタン（「文を消す」「項目の読み上げ」）を押したあと、フォーカスをスキャン領域へ戻す。
  // ボタンにフォーカスが残ると、本人の Space・Enter がそのボタンを押し直してしまい、キーで選べなくなる
  refocusStage() {
    if (SCANNING_SCREENS.includes(this.view.screen)) this.stageTarget.focus({ preventScroll: true })
  }

  stop() {
    this.apply({ type: "stop" })
    this.dispatch("stopped")
    this.startButtonTarget.focus()
  }

  // カメラの側から止める時（camera-switch:stop）。介助者はカメラの画面を操作しているので、フォーカスは動かさない
  cameraStopped() {
    this.apply({ type: "stop" })
  }

  // カメラの準備（音の確認〜練習）に入った・出た（camera-switch:setup）
  cameraSetup({ detail }) {
    this.cameraSetupActive = Boolean(detail?.active)
    this.rendered = null
    this.render()
  }

  // カメラでスキャン中に、カメラ・Worker が途中で止まった（camera-switch:lost）
  cameraLost() {
    if (!this.session || ["idle", "halted"].includes(this.view.screen)) return
    this.silence()
    playSound("alert")
    this.apply({ type: "cameraLost" })
  }

  retry() {
    this.apply({ type: "retry" })
  }

  // 介助者の「文を消す」（文字盤だけ）。スキャン中は止めずに、空の文で先頭から
  clearDraft() {
    this.apply({ type: "clearDraft" })
    this.refocusStage()
  }

  reload() {
    window.location.reload()
  }

  suspend() {
    this.silence()
    this.apply({ type: "suspend" })
  }

  // 「項目の読み上げ」の入・切（介助者）。切にした時に名前・問いかけを読んでいたら、止めて次へ進める
  toggleItemSpeech() {
    this.itemSpeech = !this.itemSpeech
    // 練習（camera_switch_controller）の「練習」「いいえ」「はい」の声にも効かせる
    this.dispatch("itemSpeech", { detail: { on: this.itemSpeech } })
    const hold = this.view.voiceHold
    if (!this.itemSpeech && hold && ["item", "confirm"].includes(hold.reason)) {
      this.silence()
      this.apply({ type: "voiceEnded", id: hold.id })
    }
    this.rendered = null
    this.render()
    this.refocusStage()
  }

  // 「もう一度読む」。決まった定型文を、同じ決まりの文で読み直す（記録できたと分かっていれば「伝えました」）
  announceAgain() {
    if (!this.announced) return
    const outcome = this.view.screen === "done" ? "saved" : this.announced.outcome
    this.announced = { ...this.announced, outcome, spoken: this.speakAnnounced(this.announcement(this.announced.name, outcome)) }
    this.render()
  }

  // 文字盤の文は text で届く（光る物の名前ではない）
  announce({ flowItemKey, outcome, text }) {
    const name = text ?? this.nameOf(flowItemKey)
    this.announced = { name, outcome, spoken: this.speakAnnounced(this.announcement(name, outcome)) }
  }

  announcement(name, outcome) {
    return fill(this.speechText(outcome === "saved" ? "saved" : "unsure"), name)
  }

  // 読み始めたあとに拒まれた・失敗した時は、大きく出す。前の読み上げの失敗が、あとの読み上げの表示を変えないよう、回で見分ける。
  // 読んでいる間（上限つき）は、完了表示から先頭へ戻らないよう状態へ伝える（先頭の名前の声で切らない）
  speakAnnounced(text) {
    const turn = ++this.speechTurn
    const spoken = speak(text, {
      onEnd: () => {
        if (turn === this.speechTurn) this.apply({ type: "announceEnded" })
      },
      onFailed: () => {
        if (turn !== this.speechTurn || !this.announced) return
        this.announced = { ...this.announced, spoken: false }
        this.render()
      }
    })
    if (spoken && this.session) {
      this.session = stepScanSession(this.session, { type: "announceStarted", now: performance.now(), maxMs: speechLimitMs(text) }).state
    }
    return spoken
  }

  // 声の待ちが新しくできたら読む。読み終わり（読めない時はすぐ）を返して、次へ進めてもらう
  voice() {
    const hold = this.view.voiceHold
    if (!hold || hold.id === this.voicedHold) return
    this.voicedHold = hold.id
    const text = this.holdText(hold)
    const turn = ++this.speechTurn
    const ended = () => {
      if (turn === this.speechTurn) this.apply({ type: "voiceEnded", id: hold.id })
    }
    if (text && speak(text, { onEnd: ended })) this.apply({ type: "voiceStarted", id: hold.id, maxMs: speechLimitMs(text) })
    else this.apply({ type: "voiceEnded", id: hold.id })
  }

  holdText({ reason, key, announce }) {
    if (reason === "intro") return this.speechText("intro")
    if (reason === "announce") return this.announceText(announce)
    if (reason === "item") return this.itemSpeech ? this.nameOf(key) : ""
    const question = this.itemSpeech ? this.question(key) : ""
    const explain = this.explainConfirm ? this.speechText("explain") : ""
    this.explainConfirm = false
    return [question, explain].filter(Boolean).join(" ")
  }

  // 確認の問いかけ。文字盤の「伝える」は作った文、「全部消す」は決まった問いかけ
  question(key) {
    if (this.kanaValue && key === kanaSequencer.OP_CLEAR) return this.speechText("clearConfirm")
    const name = this.kanaValue && key === kanaSequencer.OP_SEND ? this.view.draft : this.nameOf(key)
    return fill(this.speechText("confirm"), name)
  }

  // 文字盤で選んだ結果を読む文（kana_sequencer の announce）
  announceText(announce) {
    if (!announce) return ""
    const charName = (char) => this.speechText("chars")?.[char] ?? char ?? ""
    switch (announce.type) {
      case "insert":
        // 40 文字に届いた 1 文字なら、続けて「これ以上は入りません」
        return [charName(announce.char), announce.full ? this.speechText("rejected")?.full : ""].filter(Boolean).join(" ")
      case "modify":
        return charName(announce.char)
      case "delete":
        return this.speechText("deleted").replaceAll("%{char}", charName(announce.char))
      case "read":
        return announce.text
      case "clear":
        return this.speechText("cleared")
      case "rejected":
        return this.speechText("rejected")?.[announce.reason] ?? ""
      default:
        return ""
    }
  }

  nameOf(key) {
    return this.highlightableTargets.find((element) => element.dataset.key === key)?.dataset.name ?? ""
  }

  speechText(name) {
    try {
      return this.speechValue[name] ?? ""
    } catch {
      return ""
    }
  }

  // 声を止める。止めた声の読み終わりの知らせは使わない（回を進める）
  silence() {
    this.speechTurn += 1
    stopSpeech()
    // 止めた読み上げの読み終わりは届かないので、待ちも外す
    if (this.session) this.session = stepScanSession(this.session, { type: "announceEnded" }).state
  }

  visibilityChanged() {
    if (document.hidden) this.silence()
    this.apply({ type: document.hidden ? "suspend" : "resume" })
  }

  // 履歴で戻ってきた時など。前の閉眼・押下・「はい」の候補を持ち越さないよう、いったん止めてからやり直す
  pageShown() {
    this.apply({ type: "suspend" })
    if (!document.hidden) this.apply({ type: "resume" })
  }

  keydown(event) {
    // キーも操作に数えられるので、合図の音が鳴らせなくなっていればキーでも戻す
    restoreSound()
    const onControl = event.target instanceof Element && event.target.closest(CONTROLS) !== null
    const intent = keyIntent({
      key: event.key,
      repeat: event.repeat,
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      shiftKey: event.shiftKey,
      onControl
    })
    if (intent === "ignore" || !SCANNING_SCREENS.includes(this.view.screen)) return
    event.preventDefault()
    if (intent === "press") this.press()
  }

  tap(event) {
    if (event.target instanceof Element && event.target.closest(CONTROLS)) return
    this.press()
  }

  // カメラの状態が変わった（camera-switch:status）。スキャン画面の状態ができる前に届いた分は、開始した時に使う
  cameraChanged({ detail }) {
    if (!CAMERA_STATUSES.includes(detail?.status)) return
    this.camera = { status: detail.status, calibration: detail.calibration ?? this.camera.calibration }
    this.tagged = null
    this.useSource()
  }

  // 推論の結果が届いた（camera-switch:frame）。カメラ中でなければ使わない
  frame({ detail }) {
    if (!this.session || this.source !== this.blinkSource) return
    this.deliver(this.source.frame(performance.now(), detail?.frame, this.view.generation))
  }

  // 入力源の結果を、選択処理へ渡す口。
  // 保持時間に届いた（holdReached）ら「ポン」を鳴らす。鳴らすのはスキャン中・確認中・休止中だけ
  // （送信中・完了表示の間の長いまばたきでは鳴らさない）。音を準備していなければ鳴らない（キー・タップだけの時）
  deliver(result) {
    const held = result.events?.some((event) => event.type === "holdReached")
    if (held && SCANNING_SCREENS.includes(this.view.screen)) playSound("pon")
    this.apply({ type: "switch", ...result })
  }

  press() {
    if (this.session) this.deliver(this.source.press(performance.now(), this.view.highlightedKey, this.view.generation))
  }

  tick() {
    this.deliver(this.source.tick(performance.now(), this.view.generation))
  }

  get view() {
    return this.session ? scanView(this.session) : IDLE_VIEW
  }

  // カメラで選んでいる（時計の持ち主がまばたき判定）
  get blinking() {
    return Boolean(this.blinkSource) && this.source === this.blinkSource
  }

  prepare() {
    // 時間の設定。まばたき入力の設定（調整結果から作る）にも、同じ値を上書きとして使う
    // voice: 光った項目などを読み終わるまで次へ進めない（声が無い・読めない時は、すぐ読み終わりを返すので今までどおり）
    this.timing = { ...timingSettings(this.readSettings()), voice: true }
    const entry = ({ dataset }) => ({ key: dataset.key, kind: dataset.kind })
    // カテゴリから選ぶ画面は、カテゴリごとに、その項目（「カテゴリへ戻る」「休止」を含む）を持たせる
    const byCategory = this.hasCategoryTarget
    const items = byCategory
      ? this.categoryTargets.map((category) => (category.dataset.kind
        ? entry(category)
        : { key: category.dataset.key, items: this.itemTargets.filter((item) => item.dataset.category === category.dataset.key).map(entry) }))
      : this.itemTargets.map(entry)
    const sequencer = this.kanaValue ? { sequencer: kanaSequencer } : byCategory ? { sequencer: categorySequencer } : {}
    const created = createScanSession({
      items: this.kanaValue ? [] : items, settings: this.timing, newSubmissionId: () => crypto.randomUUID(), ...sequencer
    })
    if (!created.ok) return
    this.session = created.state
    this.keySource = createKeySource(this.timing)
    this.blinkSource = null
    this.source = this.keySource
    this.useSource()
  }

  // カメラの状態に合わせて、時計を進める入力源を選ぶ。キー・タップだけからカメラ中に入る時は、
  // 調整結果から作った設定で新しく作る。カメラ中から戻る時は、キーの入力源を reset して使う
  useSource() {
    if (!this.session) return
    const blink = this.camera.status === "off" ? { ok: false } : settingsFromCalibration(this.camera.calibration, this.timing)
    if (blink.ok && this.source !== this.blinkSource) {
      this.blinkSource = createBlinkSource(blink.settings)
      this.source = this.blinkSource
    } else if (!blink.ok && this.source !== this.keySource) {
      this.keySource.reset()
      this.source = this.keySource
    }
    this.apply({ type: "camera", status: blink.ok ? this.camera.status : "off" })
  }

  readSettings() {
    try {
      return this.settingsValue
    } catch {
      return {}
    }
  }

  apply(input) {
    if (!this.session) return
    const before = this.view.screen
    const stepped = stepScanSession(this.session, input)
    this.session = stepped.state
    // 休止・止めた時は、読んでいた声をすぐ止める
    const screen = this.view.screen
    if (screen !== before && ["paused", "idle"].includes(screen)) this.silence()
    for (const effect of stepped.effects) {
      if (effect.type === "announce") this.announce(effect)
      if (effect.type === "send") this.send(effect)
      if (effect.type === "cancelSend") this.cancelSend?.()
      if (effect.type === "resetInput") {
        this.source.reset()
        // やり直すと待ちの番号は 1 から振り直されるので、読んだ待ちの覚えも消す
        this.voicedHold = null
      }
    }
    this.syncClock()
    this.render()
    this.notifyTag()
    this.voice()
  }

  // 撮る時の札が変わったら、カメラへ知らせる（カメラ中だけ）。状態を進めた直後に、同期で知らせる
  notifyTag() {
    if (this.source !== this.blinkSource) return
    const view = this.view
    const tag = this.source.tag(view.generation, view.highlightedKey)
    if (tag.generation === this.tagged?.generation && tag.highlightedKey === this.tagged?.highlightedKey) return
    this.tagged = tag
    this.dispatch("tag", { detail: tag })
  }

  // 時計（50ms ごとの tick）は、スキャン中・送信中（返事が遅い時の読み上げのため）・完了表示のあいだだけ回す
  syncClock() {
    const needed = SCANNING_SCREENS.includes(this.view.screen) || ["sending", "done"].includes(this.view.screen)
    if (needed && !this.clock) this.clock = setInterval(() => this.tick(), TICK_MS)
    if (!needed && this.clock) {
      clearInterval(this.clock)
      this.clock = null
    }
  }

  // 返事が来ない時は sendTimeoutMs（10 秒）で打ち切る。通信エラー・時間切れ・読めない返事は「届いたか不明」
  async send({ attempt, flowItemKey, submissionId, text }) {
    if (this.kanaValue && !this.signedInValue) {
      // ログインしていない時の文字盤の文は送らない。状態を進めている途中なので、ひと呼吸おいてから結果を返す
      await null
      this.apply({ type: "sendResult", now: performance.now(), attempt, outcome: { kind: "saved", name: text, savedToHistory: false } })
      return
    }
    const abort = new AbortController()
    const timeout = setTimeout(() => abort.abort(), FIXED.sendTimeoutMs)
    // 打ち切る時は、時間切れの見張りもその場で外す（fetch が打ち切りに気づいて終わるのを待たない）
    this.cancelSend = () => {
      clearTimeout(timeout)
      abort.abort()
    }
    let response = null
    try {
      const res = await fetch(this.urlValue, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-CSRF-Token": document.querySelector("meta[name='csrf-token']")?.content ?? ""
        },
        body: JSON.stringify(text === undefined
          ? { flow_item_key: flowItemKey, submission_id: submissionId }
          : { kana_text: text, submission_id: submissionId }),
        signal: abort.signal
      })
      response = { status: res.status, body: await res.json().catch(() => null) }
    } catch {
      response = null
    } finally {
      clearTimeout(timeout)
    }
    this.apply({ type: "sendResult", now: performance.now(), attempt, outcome: sendOutcome(response) })
  }

  // カテゴリから選ぶ画面の今の段（{ stage, categoryKey }）。開始前・スキャン中でない時と、1 つのカテゴリの画面では null
  // 文字盤では { stage: rows | cells, groupKey }
  get stage() {
    const scan = this.session?.scan
    if (scan && this.kanaValue) return { stage: scan.stage, groupKey: scan.groupKey }
    return scan?.stage ? categorySequencer.scanStage(scan) : null
  }

  render() {
    const view = this.view
    // カメラで選んでいる時（時計の持ち主がまばたき判定）だけ、まばたきの選び方を出す
    const blink = this.blinking
    const stage = this.stage
    const signature = JSON.stringify({ view, announced: this.announced, blink, itemSpeech: this.itemSpeech, stage })
    if (signature === this.rendered) return
    this.rendered = signature

    for (const panel of this.panelTargets) {
      const setupHidden = this.cameraSetupActive && panel.hasAttribute("data-hide-during-camera-setup")
      panel.hidden = setupHidden || !panel.dataset.screens.split(" ").includes(view.screen) || !this.onStage(panel, stage)
    }
    this.startButtonTarget.hidden = view.screen !== "idle" || this.cameraSetupActive
    this.cameraLostNoteTarget.hidden = !(view.cameraLost && view.screen === "paused")
    for (const element of this.blinkHintTargets) element.hidden = !blink
    this.stopButtonTarget.hidden = view.screen === "idle" || view.screen === "halted"
    if (this.hasItemSpeechButtonTarget) this.itemSpeechButtonTarget.setAttribute("aria-pressed", String(this.itemSpeech))
    for (const element of this.itemSpeechStateTargets) element.hidden = element.dataset.on !== String(this.itemSpeech)

    // 待ちの時は、光っている項目を「待ち」の見た目にする（光らせたままにして、どこにいるかは消さない）
    for (const element of this.highlightableTargets) {
      const on = element.dataset.key === view.highlightedKey
      const waiting = on && view.wait !== null
      const wanted = new Set(waiting ? this.waitingClasses : on ? this.highlightClasses : [])
      for (const name of [...this.highlightClasses, ...this.waitingClasses]) element.classList.toggle(name, wanted.has(name))
      element.toggleAttribute("data-highlighted", on)
      element.toggleAttribute("data-waiting", waiting)
    }
    for (const element of this.waitReasonTargets) element.hidden = element.dataset.reason !== view.wait

    if (this.kanaValue) this.renderKana(view, stage)

    // 名前は文字として入れる（HTML として解釈させない）。文字盤では作った文
    const pendingName = this.kanaValue
      ? view.draft ?? ""
      : this.itemTargets.find((item) => item.dataset.key === view.pendingKey)?.dataset.name ?? ""
    for (const element of this.pendingNameTargets) element.textContent = pendingName
    this.doneNameTarget.textContent = view.done?.name ?? ""
    this.guestNoteTarget.hidden = !view.done || view.done.savedToHistory
    this.repeatedNoteTarget.hidden = view.failures < 2
    for (const element of this.haltReasonTargets) element.hidden = element.dataset.reason !== view.haltReason
    // 読めなかった時の代わり。決めたあとの表示（送信中・完了・確認できません・介助者を呼ぶ）のあいだ、名前を大きく出す
    const afterChoice = ["sending", "done", "unknown", "halted"].includes(view.screen)
    for (const element of this.spokenFallbackTargets) {
      element.hidden = !afterChoice || !this.announced || this.announced.spoken
      element.textContent = this.announced?.name ?? ""
    }

    // 中身（名前など）を入れ終えて、大きさが決まってから合わせる
    this.keepInView(view)
  }

  // 文字盤だけの表示: 作っている文・いま光っている所・選んだ行・確認の問いかけ
  renderKana(view, stage) {
    for (const element of this.draftTargets) element.textContent = view.draft ?? ""
    for (const element of this.fullNoteTargets) element.hidden = textLength(view.draft ?? "") < MAX_LENGTH
    const lit = this.highlightableTargets.find((element) => element.dataset.key === view.highlightedKey)
    for (const element of this.currentLabelTargets) element.textContent = lit?.dataset.label ?? ""
    const groupKey = stage?.stage === "cells" ? stage.groupKey : null
    for (const element of this.kanaGroupTargets) element.toggleAttribute("data-current", element.dataset.key === groupKey)
    for (const element of this.boardTargets) element.dataset.kanaStage = groupKey ? "cells" : "rows"
    for (const element of this.pendingQuestionTargets) element.hidden = element.dataset.key !== view.pendingKey
  }

  // いま見てほしい所が画面の外にあれば、見える所までページを動かす（本人はスクロールできない）。
  // 確認・完了などはその表示全体を先に、光っている項目をあとに合わせる（入りきらない時は光っている方を優先）。
  // 固定表示のヘッダー・下のメニューに隠れない余白は、view 側の scroll-mt / scroll-mb で取っている
  keepInView(view) {
    if (view.screen === "idle") return
    const panel = this.panelTargets.find((element) => element.dataset.screens === view.screen && !element.hidden)
    const highlighted = this.highlightableTargets.find((element) => element.dataset.key === view.highlightedKey)
    for (const element of [panel, highlighted]) element?.scrollIntoView({ block: "nearest" })
  }

  // カテゴリから選ぶ画面で、その panel を今の段で出すか（段の印の無い panel は、いつも出してよい）
  onStage(panel, stage) {
    if (panel.dataset.stage === "category") return !stage || stage.stage === "category"
    if (panel.dataset.category) return stage?.stage === "item" && stage.categoryKey === panel.dataset.category
    return true
  }
}

// 読む文の型に名前を入れる（%{name}）
function fill(template, name) {
  return template.replaceAll("%{name}", name)
}
