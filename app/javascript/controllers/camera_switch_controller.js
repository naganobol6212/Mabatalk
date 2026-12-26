import { Controller } from "@hotwired/stimulus"
import { CALIBRATION, CAMERA, speechLimitMs } from "../blink/config.js"
import { calibrate, checkSavedCalibration, settingsFromCalibration, toSavedCalibration } from "../blink/calibration.js"
import { toBlinkFrame } from "../blink/face_summary.js"
import { createPractice } from "../blink/practice.js"
import { timingSettings } from "../blink/scan_session.js"
import { playSound, prepareSound, prepareSpeech, restoreSound, setSpeechHeard, speak, speakAndWait, stopSpeech } from "../blink/sound.js"

// まばたき入力のカメラ。カメラ・推論（module Worker）・撮る時の札付け・停止と再開・
// 「音を確かめて開始」から調整・練習までの流れを受け持つ。
// まばたきの判定（phase・決定・見張り）はしない。スキャン中は結果をイベントで流すだけで、判定は scan_controller の入力源がする。
// 練習の間だけは、スキャンが動いていないので、練習（blink/practice.js）に結果と 50ms の時計を渡す。
//
// step（画面に出す段階）:
//   ready 「音を確かめて開始」を押す前 / sound 音が聞こえたかを聞く / loading カメラと推論の準備中 /
//   previous 前回の調整を使うかを聞く / calibrate 調整 / practice 練習 / running スキャンにカメラを使っている /
//   off カメラを使っていない（offReason: stopped 介助者が止めた（カメラの「カメラを止める」・スキャンの「停止」）/
//       tap タップ操作に切り替えた / unsupported 端末が対応していない / denied 許可されない / nocamera カメラが無い・使えない /
//       loadFailed 読み込みに失敗した / ended カメラが途中で止まった /
//       lost スキャンにカメラを使っている間に、カメラ・Worker が止まった・取り直せなかった（スキャンは休止にしてもらう））
//
// scan_controller とは直接呼び合わず、document まで届くイベントでやりとりする:
//   知らせる camera-switch:status { status, calibration }  starting / running / off（scan_session の CAMERA_STATUSES）
//   知らせる camera-switch:frame { frame }                 スキャン中の推論の結果 1 つ（撮る時に札を付けたもの）
//   知らせる camera-switch:start / camera-switch:stop       スキャンを始める / 止める
//   知らせる camera-switch:setup { active }                 準備（音の確認〜練習）に入った・出た。その間は「タップ・キーで開始」を出さない
//   知らせる camera-switch:lost                             スキャンに使っている間に止まった（status off の前に知らせる）
//   受け取る scan:tag { generation, highlightedKey }        撮る時にフレームへ付ける札
//   受け取る scan:stopped                                   介助者がスキャンの「停止」を押した。スキャンに使っていればカメラも止める
//
// 停止はすべての段階に当てはめる: 画面が隠れる・ページを離れる・Stimulus の disconnect・カメラが途中で止まる・
// Worker のエラー・介助者の「カメラを止める」「タップ操作に切り替える」。カメラの全 track・Worker・時計・Wake Lock を片付ける。
// 止めるたびに run を進め、止める前に始めた非同期の処理（カメラの許可・Worker の準備・推論の結果）は、戻ってきても使わない
// （遅れて許可されたカメラは、その場で止める）。
// 画面が隠れて戻った時は、介助者が止めていなければ取り直す。介助者が止めたカメラは、画面が戻っても再開しない。
//
// 映像・スコアは外へ送らない・残さない。端末に残すのは調整値（localStorage の CALIBRATION.storageKey）だけ。
//
// 声（sound.js の speak。端末の中の日本語の声だけ。読めない時は待たずに進む）:
//   調整 … 「目を開けて、画面を見てください」「目を閉じてください」を必ず読み、読み終わってから合図の音を鳴らし、
//          そのあとで測り始める（声が測る時間に重ならない。目を閉じている間は画面が見えないため）。測り終わったら「測り終わりました…」
//   練習 … 段階が変わった時に説明を 1 回（練習の声の待ち intro・confirm、おしまいの時）。練習の項目・「いいえ」「はい」も光るたびに読む
//          （practice の声の待ち。読み終わるまで次へ進まない）
//   止める時（shutdown）は声も止める
const ACTIVE_STEPS = ["loading", "previous", "calibrate", "practice", "running"]
const SETUP_STEPS = ["sound", "loading", "previous", "calibrate", "practice"]
const LOST_REASONS = ["ended", "loadFailed"]
const DENIED_ERRORS = ["NotAllowedError", "SecurityError"]
const NO_CAMERA_ERRORS = ["NotFoundError", "OverconstrainedError", "NotReadableError", "AbortError"]
const TICK_MS = 50

class LoadError extends Error {}

export default class extends Controller {
  static targets = [
    "panel", "video", "offReason", "soundHelp", "keepCalibration", "cleared", "previousTime",
    "calibrationStep", "calibrationError", "suggestedEye", "staleNote",
    "practiceStep", "practiceNote", "practiceHint", "practiceItem", "restartButton"
  ]
  static values = { workerUrl: String, wasmBase: String, modelUrl: String, speechTrial: String, settings: Object, speech: Object }
  static classes = ["highlight"]

  connect() {
    this.run = 0
    this.seq = 0
    this.calibration = null
    this.scanTag = null
    this.resumeTo = null
    const supported = Boolean(navigator.mediaDevices?.getUserMedia) && typeof Worker === "function" &&
      typeof createImageBitmap === "function"
    this.show(supported ? "ready" : "off", supported ? null : "unsupported")
  }

  disconnect() {
    this.shutdown()
    this.notifyStatus("off")
  }

  // ---- 介助者の操作 ----

  // 「音を確かめて開始」。このタップの中で音と読み上げを準備して、試しに「ポン」と「これから始めます」を出す
  // （iPad は、タップの中で一度読まないと、あとで読み上げが始まらない見込み）
  soundCheck() {
    this.trySound()
    // 前のスキャン（キー・タップ）が動いていれば止める。カメラの準備中に、ほかの入力でスキャンが進まないように
    this.dispatch("stop")
    this.soundHelpTarget.hidden = true
    this.show("sound")
  }

  soundAgain() {
    this.trySound()
  }

  trySound() {
    prepareSound()
    prepareSpeech()
    setSpeechHeard(true)
    playSound("pon")
    speak(this.speechTrialValue)
  }

  soundNotHeard() {
    this.soundHelpTarget.hidden = false
  }

  // 聞こえた。カメラの準備へ
  soundDone() {
    restoreSound()
    this.acquire({ forScan: false })
  }

  // 聞こえないまま進む（介助者が声で合図する）。選んだ文は読み上げず、画面に大きく出す
  soundSkip() {
    setSpeechHeard(false)
    this.soundDone()
  }

  usePrevious() {
    this.calibration = this.saved
    this.startPractice()
  }

  recalibrate() {
    this.showCalibration("intro")
  }

  startCalibration() {
    restoreSound()
    this.measure(this.run)
  }

  useSuggestedEye(event) {
    const result = calibrate({ ...this.measured, eye: event.params.eye })
    if (result.ok) this.calibrated(result.calibration)
  }

  // 練習を終えた・飛ばした。カメラはもう動いているので、すぐスキャンに使う
  startScan() {
    this.stopPractice()
    this.show("running")
    this.notifyStatus("running")
    this.dispatch("start")
    this.keepAwake()
  }

  stopCamera() {
    this.dispatch("stop")
    this.goOff("stopped")
  }

  // カメラを止めて、スキャンはキー・タップで続ける（時計の持ち主がキーに入れ替わる）。
  // 準備の途中（スキャンが止まっている）なら、タップ・キーのスキャンをそのまま始める（スキャン中なら start は何もしない）
  switchToTap() {
    this.goOff("tap")
    this.dispatch("start")
  }

  // スキャンの「停止」（scan:stopped）。スキャンに使っている時だけ、カメラも止める
  scanStopped() {
    if (this.step === "running") this.goOff("stopped")
  }

  // 「カメラを再開」「もう一度試す」。調整済みならスキャンへ、まだなら準備から
  restart() {
    prepareSound()
    if (this.calibration) {
      this.acquire({ forScan: true })
      this.dispatch("start")
    } else {
      this.acquire({ forScan: false })
    }
  }

  clearSaved() {
    try {
      localStorage.removeItem(CALIBRATION.storageKey)
    } catch {
      // 消せない端末でも、画面の動きは変えない
    }
    this.saved = null
    for (const element of this.clearedTargets) element.hidden = false
    if (this.step === "previous") this.showCalibration("intro")
  }

  // ---- 画面の出入り ----

  visibilityChanged() {
    if (document.hidden) this.hide()
    else this.reveal()
  }

  pageHidden() {
    this.hide()
  }

  pageShown() {
    if (!document.hidden) this.reveal()
  }

  // 隠れたら止める。スキャン中だったら「準備中」を知らせて、戻った時にキーの時計で進まないようにする
  hide() {
    if (!ACTIVE_STEPS.includes(this.step)) return
    this.resumeTo = this.step === "running" ? "scan" : "setup"
    this.shutdown()
    if (this.resumeTo === "scan") this.notifyStatus("starting")
  }

  // 合図の音は何もしなくてよい（最初のタップで準備した audio 要素は、戻ったあともタップなしで鳴る）
  reveal() {
    const resumeTo = this.resumeTo
    this.resumeTo = null
    if (resumeTo) this.acquire({ forScan: resumeTo === "scan" })
  }

  tagged({ detail }) {
    this.scanTag = detail ?? null
  }

  // ---- カメラと推論 ----

  async acquire({ forScan }) {
    this.shutdown()
    const run = this.run
    this.show(forScan ? "running" : "loading")
    if (forScan) this.notifyStatus("starting")
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30, max: 30 } }
      })
      if (run !== this.run) return stopTracks(stream)
      this.stream = stream
      for (const track of stream.getTracks()) track.addEventListener("ended", () => run === this.run && this.fail("ended"))
      this.videoTarget.srcObject = stream
      this.videoTarget.hidden = false
      // 映像が流れ始めるのは待たない（コマが届けば pump が撮る）。待つと、止めて取り直した時に戻ってこないことがある
      this.videoTarget.play().catch(() => {})
      await this.startWorker(run)
      if (run !== this.run) return
      this.pump(run)
      if (forScan) this.keepAwake()
      else this.afterLoad()
    } catch (error) {
      if (run !== this.run) return
      if (error instanceof LoadError) this.fail("loadFailed")
      else if (DENIED_ERRORS.includes(error?.name)) this.fail("denied")
      else if (NO_CAMERA_ERRORS.includes(error?.name)) this.fail("nocamera")
      else this.fail("loadFailed")
    }
  }

  // GPU を先に試し、だめなら Worker を作り直して CPU にする（iPad の実測でどちらも速さは足りた）
  async startWorker(run) {
    for (const delegate of ["GPU", "CPU"]) {
      try {
        await this.openWorker(run, delegate)
        return
      } catch {
        this.closeWorker()
        if (run !== this.run) return
      }
    }
    throw new LoadError()
  }

  openWorker(run, delegate) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(this.workerUrlValue, { type: "module" })
      this.worker = worker
      this.delegate = delegate
      this.gotResult = false
      const timeout = setTimeout(() => reject(new LoadError()), CAMERA.loadTimeoutMs)
      const settle = (done) => {
        clearTimeout(timeout)
        this.abortOpen = null
        done()
      }
      // 準備の途中で止めた時は、待たずに終える
      this.abortOpen = () => settle(() => reject(new LoadError()))
      worker.onerror = () => {
        if (this.worker !== worker) return
        if (this.ready) this.fail("loadFailed")
        else settle(() => reject(new LoadError()))
      }
      worker.onmessage = ({ data }) => {
        if (this.worker !== worker || run !== this.run) return
        if (data?.type === "ready") {
          this.ready = true
          settle(resolve)
        } else if (data?.type === "initError") {
          settle(() => reject(new LoadError()))
        } else if (data?.type === "result") {
          this.received(run, data)
        }
      }
      this.ready = false
      worker.postMessage({ type: "init", wasmBase: this.wasmBaseValue, modelUrl: this.modelUrlValue, delegate })
    })
  }

  closeWorker() {
    this.abortOpen?.()
    this.worker?.terminate()
    this.worker = null
    this.ready = false
    this.inflight = null
  }

  // 映像の 1 コマごとに、前の結果が届いていて間隔が空いていれば、撮って Worker へ送る
  pump(run) {
    const video = this.videoTarget
    const next = () => {
      if (run !== this.run) return
      if (typeof video.requestVideoFrameCallback === "function") video.requestVideoFrameCallback(next)
      else requestAnimationFrame(next)
      this.capture(run)
    }
    next()
  }

  capture(run) {
    const now = performance.now()
    if (!this.worker || !this.ready) return
    if (this.inflight && now - this.inflight.capturedAt < CAMERA.resultTimeoutMs) return
    if (this.lastCapturedAt !== undefined && now - this.lastCapturedAt < CAMERA.frameIntervalMs) return
    const shot = { seq: ++this.seq, capturedAt: now, tag: this.currentTag() }
    this.inflight = shot
    this.lastCapturedAt = now
    const worker = this.worker
    createImageBitmap(this.videoTarget).then((bitmap) => {
      if (run !== this.run || this.worker !== worker || this.inflight !== shot) return bitmap.close()
      worker.postMessage({ type: "frame", seq: shot.seq, timestamp: shot.capturedAt, bitmap }, [bitmap])
    }).catch(() => {
      if (this.inflight === shot) this.inflight = null
    })
  }

  // 撮る時に付ける札。練習中は練習の札、スキャン中は scan_controller から知らされた札
  currentTag() {
    if (this.step === "practice") return this.practice?.tag() ?? null
    if (this.step === "running") return this.scanTag
    return null
  }

  received(run, data) {
    const shot = this.inflight
    if (!shot || data.seq !== shot.seq) return
    this.inflight = null
    if (data.error) {
      // GPU で作れても動かない端末がある。結果が 1 つも出ないうちの失敗なら CPU で作り直す
      if (this.delegate === "GPU" && !this.gotResult) this.retryOnCpu(run)
      return
    }
    this.gotResult = true
    const { type: _type, seq: _seq, error: _error, ...summary } = data
    const frame = toBlinkFrame(summary, shot)
    const now = performance.now()
    if (this.step === "calibrate") this.collecting?.push(frame)
    else if (this.step === "practice") this.practiced(this.practice.frame(now, frame))
    else if (this.step === "running") {
      if (this.status !== "running") this.notifyStatus("running")
      this.dispatch("frame", { detail: { frame } })
    }
  }

  async retryOnCpu(run) {
    this.closeWorker()
    try {
      await this.openWorker(run, "CPU")
    } catch {
      if (run === this.run) this.fail("loadFailed")
    }
  }

  // ---- 調整と練習 ----

  afterLoad() {
    let raw = null
    try {
      raw = localStorage.getItem(CALIBRATION.storageKey)
    } catch {
      raw = null
    }
    const checked = checkSavedCalibration(raw, { now: Date.now(), modelVersion: CALIBRATION.modelVersion })
    this.saved = checked.status === "ok" ? checked.calibration : null
    if (this.saved) {
      const savedAt = JSON.parse(raw).savedAt
      const format = new Intl.DateTimeFormat(document.documentElement.lang || undefined, { month: "long", day: "numeric", hour: "numeric", minute: "2-digit" })
      for (const element of this.previousTimeTargets) element.textContent = format.format(new Date(savedAt))
      this.show("previous")
    } else {
      this.showCalibration("intro", checked.status === "stale")
    }
  }

  showCalibration(phase, stale = false) {
    this.calibrationPhase = phase
    for (const element of this.staleNoteTargets) element.hidden = !stale
    this.show("calibrate")
  }

  // 開いた目・閉じた目を CALIBRATION.measureMs ずつ測る。始めと終わりは音で知らせる
  async measure(run) {
    const alive = () => run === this.run && this.step === "calibrate"
    const collect = async (phase) => {
      this.showCalibration(phase)
      await speakAndWait(this.speechText(phase))
      if (!alive()) return null
      playSound("cue")
      await sleep(CALIBRATION.settleMs)
      if (!alive()) return null
      this.collecting = []
      await sleep(CALIBRATION.measureMs)
      const frames = this.collecting
      this.collecting = null
      return alive() ? frames : null
    }
    const openFrames = await collect("open")
    if (!openFrames) return
    const closedFrames = await collect("closed")
    if (!closedFrames) return
    playSound("finish")
    this.measured = { openFrames, closedFrames }
    const result = calibrate({ openFrames, closedFrames, eye: "both" })
    // 目を閉じている本人に「目を開けてください」を声で届ける。練習の説明で切らないよう、読み終わってから進む
    await speakAndWait(this.speechText("calibrationDone"))
    if (!alive()) return
    if (result.ok) return this.calibrated(result.calibration)

    this.calibrationError = result.reason === "insufficientFrames" ? "insufficientFrames" : "contrast"
    this.suggestedEye = result.suggestedEye
    this.showCalibration("failed")
  }

  calibrated(calibration) {
    this.calibration = calibration
    if (this.keepCalibrationTarget.checked) {
      const saved = toSavedCalibration(calibration, {
        savedAt: Date.now(), modelVersion: CALIBRATION.modelVersion, method: CALIBRATION.method
      })
      try {
        localStorage.setItem(CALIBRATION.storageKey, JSON.stringify(saved))
      } catch {
        // 保存できない端末でも、この回はメモリの値で使える
      }
    }
    this.startPractice()
  }

  startPractice() {
    const created = settingsFromCalibration(this.calibration, timingSettings(this.readSettings()))
    if (!created.ok) {
      this.calibration = null
      this.calibrationError = "contrast"
      this.suggestedEye = null
      return this.showCalibration("failed")
    }
    this.practice = createPractice({ ...created.settings, voice: true })
    this.practiceVoiced = { hold: null, step: null, note: null }
    this.practiceClock = setInterval(() => this.practiced(this.practice.tick(performance.now())), TICK_MS)
    this.show("practice")
    this.practiceVoice()
  }

  practiced({ holdReached }) {
    if (holdReached) playSound("pon")
    this.render()
    this.practiceVoice()
  }

  // 練習の声。待ちが新しくできたら読み、読み終わり（読めない時はすぐ）を返す。おしまいになったら 1 回だけ読む
  practiceVoice() {
    const practice = this.practice
    if (!practice) return
    const { step, note } = practice.view()
    if (step === "done") {
      if (this.practiceVoiced.step !== "done") this.speakPractice(this.speechText("done"))
      this.practiceVoiced.step = step
      return
    }
    const hold = practice.hold()
    if (!hold || hold.id === this.practiceVoiced.hold) return
    // 時間切れで選ぶ練習へ戻った時は、そのことを名前の前に 1 回だけ読む
    const noteText = note === "timeout" && this.practiceVoiced.note !== "timeout" ? this.speechText("timeoutNote") : ""
    this.practiceVoiced = { hold: hold.id, step, note }
    const text = [noteText, this.practiceHoldText(hold, note)].filter(Boolean).join(" ")
    let turn = 0
    turn = this.speakPractice(text, () => {
      if (turn !== 0 && turn === this.practiceTurn && this.practice === practice) practice.voiceEnded(hold.id)
    })
    if (turn) practice.voiceStarted(hold.id, speechLimitMs(text))
    else practice.voiceEnded(hold.id)
  }

  // やり方の説明（intro・confirm）は「項目の読み上げ」が切でも読む。光った「練習」「いいえ」「はい」の名前は、切なら読まない
  practiceHoldText({ reason, key }, note) {
    if (reason === "intro") return [note === "yes" ? this.speechText("yesNote") : "", this.speechText("select")].filter(Boolean).join(" ")
    if (reason === "confirm") return this.speechText("cancel")
    if (this.itemSpeech === false) return ""
    if (key === "confirm:no") return this.speechText("no")
    if (key === "confirm:yes") return this.speechText("yes")
    return this.speechText("item")
  }

  // 読めたら回の番号、読めなければ 0 を返す
  speakPractice(text, onEnd) {
    const turn = (this.practiceTurn ?? 0) + 1
    this.practiceTurn = turn
    return text && speak(text, { onEnd }) ? turn : 0
  }

  speechText(name) {
    try {
      return this.speechValue[name] ?? ""
    } catch {
      return ""
    }
  }

  // スキャンの「項目の読み上げ」の入・切（scan:itemSpeech）。切にした時に練習の名前を読んでいたら、止めて次へ進める
  itemSpeechChanged({ detail }) {
    this.itemSpeech = detail?.on !== false
    const hold = this.practice?.hold()
    if (this.itemSpeech || !hold || hold.reason !== "item") return
    this.practiceTurn = (this.practiceTurn ?? 0) + 1
    stopSpeech()
    this.practice.voiceEnded(hold.id)
  }

  stopPractice() {
    clearInterval(this.practiceClock)
    this.practiceClock = null
    this.practice = null
    this.practiceTurn = (this.practiceTurn ?? 0) + 1
  }

  readSettings() {
    try {
      return this.settingsValue
    } catch {
      return {}
    }
  }

  // ---- 止める ----

  // スキャンに使っている間に止まったら、先にスキャンを休止にしてもらってから止める（キーの時計で黙って進めない）
  fail(reason) {
    if (this.step === "running" && LOST_REASONS.includes(reason)) {
      this.dispatch("lost")
      return this.goOff("lost")
    }
    this.goOff(reason)
  }

  goOff(reason) {
    this.shutdown()
    this.notifyStatus("off")
    this.show("off", reason)
  }

  shutdown() {
    this.run += 1
    this.stopPractice()
    stopSpeech()
    this.collecting = null
    this.closeWorker()
    this.lastCapturedAt = undefined
    stopTracks(this.stream)
    this.stream = null
    if (this.hasVideoTarget) {
      this.videoTarget.srcObject = null
      this.videoTarget.hidden = true
    }
    this.wakeLock?.release().catch(() => {})
    this.wakeLock = null
  }

  // 画面のスリープを止める（使えなければ何もしない）
  async keepAwake() {
    const run = this.run
    try {
      const lock = await navigator.wakeLock?.request("screen")
      if (run === this.run) this.wakeLock = lock
      else lock?.release()
    } catch {
      // 使えない端末では、介助者に自動ロックを切ってもらう
    }
  }

  notifyStatus(status) {
    this.status = status
    this.dispatch("status", { detail: { status, calibration: this.calibration } })
  }

  // ---- 表示 ----

  show(step, offReason = null) {
    this.step = step
    this.offReason = offReason
    const setup = SETUP_STEPS.includes(step)
    if (setup !== this.setupNotified) {
      this.setupNotified = setup
      this.dispatch("setup", { detail: { active: setup } })
    }
    this.render()
  }

  render() {
    for (const panel of this.panelTargets) panel.hidden = !panel.dataset.steps.split(" ").includes(this.step)
    for (const element of this.offReasonTargets) element.hidden = element.dataset.reason !== this.offReason
    this.restartButtonTarget.hidden = this.offReason === "unsupported"
    for (const element of this.calibrationStepTargets) element.hidden = element.dataset.phase !== this.calibrationPhase
    for (const element of this.calibrationErrorTargets) element.hidden = element.dataset.reason !== this.calibrationError
    for (const element of this.suggestedEyeTargets) element.hidden = element.dataset.cameraSwitchEyeParam !== this.suggestedEye

    const practice = this.practice?.view()
    for (const element of this.practiceStepTargets) element.hidden = element.dataset.step !== practice?.step
    for (const element of this.practiceNoteTargets) element.hidden = element.dataset.note !== practice?.note
    for (const element of this.practiceHintTargets) {
      element.hidden = practice?.step === "done" || !element.dataset.phases.split(" ").includes(practice?.eyePhase)
    }
    for (const element of this.practiceItemTargets) {
      const on = element.dataset.practiceKey === practice?.highlightedKey
      for (const name of this.highlightClasses) element.classList.toggle(name, on)
      element.toggleAttribute("data-highlighted", on)
      element.hidden = element.dataset.steps !== undefined && !element.dataset.steps.split(" ").includes(practice?.step)
    }
  }
}

function stopTracks(stream) {
  for (const track of stream?.getTracks() ?? []) track.stop()
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
