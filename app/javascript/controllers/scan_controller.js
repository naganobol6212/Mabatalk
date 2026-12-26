import { Controller } from "@hotwired/stimulus"
import { FIXED } from "../blink/config.js"
import { createBlinkSource } from "../blink/blink_source.js"
import { settingsFromCalibration } from "../blink/calibration.js"
import { createKeySource, keyIntent } from "../blink/key_switch.js"
import { CAMERA_STATUSES, createScanSession, scanView, sendOutcome, stepScanSession, timingSettings } from "../blink/scan_session.js"
import { playSound, prepareSpeech, restoreSound, speak, stopSpeech, watchSound } from "../blink/sound.js"

// まばたきスキャン画面。状態の進め方は blink/scan_session.js（DOM なし）に任せ、
// ここは「入力を渡す・時計を回す・記録を送る・画面に出す」だけをする。
//
// 入力源（スキャンの時計を進めるのは、同時にどちらか 1 つだけ。入れ替える時は新しく作るか reset してから使う）:
//   キー・タップだけ … blink/key_switch.js の createKeySource。カメラを使っていない時（カメラのコントローラが無い今は、いつもこれ）
//   カメラ中         … blink/blink_source.js の createBlinkSource。時計はまばたき判定が持ち、キー・タップは決定だけを足す
//                      （両方を同じ口に流すと、キーの開眼が続いた区間だけ時計が進み、閉じたままの目でスキャンが進む）
// どちらの結果も deliver() に渡せば、同じ選択処理（scan_session の switch）に入る。
//
// 読み上げ: 「はい」で決まった時（scan_session の announce）に、選んだ定型文の名前を 1 回読む（記録の成否とは別）。
// 読めない・「聞こえない」と決めた時は、その名前を大きく出す（spokenFallback）。介助者は「もう一度読む」で読み直せる。
// 入力源へは、いつも今の画面の世代（scanView の generation）を渡す（キーの入力源は使わない。渡さないと世代の変わり目を知れない）。
// 50ms の tick（syncClock）は 1 本だけ。カメラ中は、その tick がまばたき判定の見張りにもなる（見張りは tick の時だけ働く）。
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
    "stage", "item", "highlightable", "panel", "startButton", "stopButton",
    "pendingName", "doneName", "guestNote", "repeatedNote", "haltReason", "waitReason", "spokenFallback",
    "cameraLostNote", "soundLostNote"
  ]
  static values = { url: String, settings: Object }
  static classes = ["highlight", "waiting"]

  connect() {
    this.session = null
    this.camera = { status: "off", calibration: null }
    this.cameraSetupActive = false
    // 準備した合図の音が鳴らせない（iPad でホームに出て戻った時など）間は、介助者に「音を戻す」を出す
    this.soundBlocked = false
    this.unwatchSound = watchSound((blocked) => {
      this.soundBlocked = blocked
      this.rendered = null
      this.render()
    })
    this.render()
  }

  // ページを離れる・Turbo が画面を外す時。タイマーと送信を片付け、あとから届く返事も使わない
  disconnect() {
    this.unwatchSound?.()
    this.apply({ type: "stop" })
    this.session = null
    stopSpeech()
  }

  // 「音を戻す」。タップの中で、止まった音を作り直す
  restoreSound() {
    restoreSound()
  }

  start() {
    // 「開始」のタップで、止まっていた合図の音も起こし直す（準備していなければ何もしない）
    restoreSound()
    // 読み上げの声の一覧を読んでおく（キー・タップだけで使う時も、選んだ文を読む）
    prepareSpeech()
    if (!this.session) this.prepare()
    this.apply({ type: "start" })
    // 押した「開始」ボタンは隠れる。そのあとのキーがスキャン入力になるよう、スキャン領域へフォーカスを移す
    // （フォーカスでページを動かさない。光っている項目を見える所に置くのは keepInView がする）
    if (this.view.screen !== "idle") this.stageTarget.focus({ preventScroll: true })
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
    playSound("alert")
    this.apply({ type: "cameraLost" })
  }

  retry() {
    this.apply({ type: "retry" })
  }

  reload() {
    window.location.reload()
  }

  suspend() {
    stopSpeech()
    this.apply({ type: "suspend" })
  }

  // 「もう一度読む」。最後に「はい」で決まった定型文を読み直す
  announceAgain() {
    if (!this.announced) return
    this.announced = { ...this.announced, spoken: this.speakAnnounced(this.announced.name) }
    this.render()
  }

  announce(flowItemKey) {
    const name = this.itemTargets.find((item) => item.dataset.key === flowItemKey)?.dataset.name ?? ""
    this.announced = { name, spoken: this.speakAnnounced(name) }
  }

  // 読み始めたあとに拒まれた・失敗した時は、大きく出す。前の読み上げの失敗が、あとの読み上げの表示を変えないよう、回で見分ける
  speakAnnounced(name) {
    const turn = (this.speechTurn ?? 0) + 1
    this.speechTurn = turn
    return speak(name, {
      onFailed: () => {
        if (turn !== this.speechTurn || !this.announced) return
        this.announced = { ...this.announced, spoken: false }
        this.render()
      }
    })
  }

  visibilityChanged() {
    if (document.hidden) stopSpeech()
    this.apply({ type: document.hidden ? "suspend" : "resume" })
  }

  // 履歴で戻ってきた時など。前の閉眼・押下・「はい」の候補を持ち越さないよう、いったん止めてからやり直す
  pageShown() {
    this.apply({ type: "suspend" })
    if (!document.hidden) this.apply({ type: "resume" })
  }

  keydown(event) {
    // キーも操作に数えられるので、鳴らせない間はキーで音を戻す
    if (this.soundBlocked) restoreSound()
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

  prepare() {
    // 時間の設定。まばたき入力の設定（調整結果から作る）にも、同じ値を上書きとして使う
    this.timing = timingSettings(this.readSettings())
    const items = this.itemTargets.map(({ dataset }) => ({ key: dataset.key, kind: dataset.kind }))
    const created = createScanSession({ items, settings: this.timing, newSubmissionId: () => crypto.randomUUID() })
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
    const stepped = stepScanSession(this.session, input)
    this.session = stepped.state
    for (const effect of stepped.effects) {
      if (effect.type === "announce") this.announce(effect.flowItemKey)
      if (effect.type === "send") this.send(effect)
      if (effect.type === "cancelSend") this.cancelSend?.()
      if (effect.type === "resetInput") this.source.reset()
    }
    this.syncClock()
    this.render()
    this.notifyTag()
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

  // 時計（50ms ごとの tick）は、スキャン中と完了表示のあいだだけ回す
  syncClock() {
    const needed = SCANNING_SCREENS.includes(this.view.screen) || this.view.screen === "done"
    if (needed && !this.clock) this.clock = setInterval(() => this.tick(), TICK_MS)
    if (!needed && this.clock) {
      clearInterval(this.clock)
      this.clock = null
    }
  }

  // 返事が来ない時は sendTimeoutMs（10 秒）で打ち切る。通信エラー・時間切れ・読めない返事は「届いたか不明」
  async send({ attempt, flowItemKey, submissionId }) {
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
        body: JSON.stringify({ flow_item_key: flowItemKey, submission_id: submissionId }),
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

  render() {
    const view = this.view
    const signature = JSON.stringify({ view, announced: this.announced })
    if (signature === this.rendered) return
    this.rendered = signature

    for (const panel of this.panelTargets) {
      const setupHidden = this.cameraSetupActive && panel.hasAttribute("data-hide-during-camera-setup")
      panel.hidden = setupHidden || !panel.dataset.screens.split(" ").includes(view.screen)
    }
    this.startButtonTarget.hidden = view.screen !== "idle" || this.cameraSetupActive
    this.cameraLostNoteTarget.hidden = !(view.cameraLost && view.screen === "paused")
    this.soundLostNoteTarget.hidden = !this.soundBlocked
    this.stopButtonTarget.hidden = view.screen === "idle" || view.screen === "halted"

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

    // 名前は文字として入れる（HTML として解釈させない）
    const pendingName = this.itemTargets.find((item) => item.dataset.key === view.pendingKey)?.dataset.name ?? ""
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

  // いま見てほしい所が画面の外にあれば、見える所までページを動かす（本人はスクロールできない）。
  // 確認・完了などはその表示全体を先に、光っている項目をあとに合わせる（入りきらない時は光っている方を優先）。
  // 固定表示のヘッダー・下のメニューに隠れない余白は、view 側の scroll-mt / scroll-mb で取っている
  keepInView(view) {
    if (view.screen === "idle") return
    const panel = this.panelTargets.find((element) => element.dataset.screens === view.screen)
    const highlighted = this.highlightableTargets.find((element) => element.dataset.key === view.highlightedKey)
    for (const element of [panel, highlighted]) element?.scrollIntoView({ block: "nearest" })
  }
}
