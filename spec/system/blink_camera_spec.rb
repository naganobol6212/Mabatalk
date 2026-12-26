require 'rails_helper'
require 'support/chrome_reset_fallback'

# まばたきスキャン画面のカメラ（camera_switch_controller）を、本物のブラウザで通す。
# 偽物にするのはカメラ（getUserMedia）と推論（Worker の中身）だけ。Worker のやりとり・停止・
# スキャンとのイベントのやりとり・調整・練習・端末に残す調整値は本物を通す。
# 画面の側にテスト用の入口は作らない（Worker の URL の data 属性を、偽の Worker の URL に書き換えるだけ）。
RSpec.describe "まばたきスキャン画面のカメラ", type: :system do
  # 合図の音・読み上げを、テストを動かしている Mac から出さない（Chrome を必ず消音で起動する）
  before do
    driven_by(:selenium, using: :headless_chrome) { |options| options.add_argument("--mute-audio") }
  end

  # 1 項目 1200ms（先頭は 1800ms）、安定待ち 300ms、完了表示 2000ms。保持 800ms・準備 300ms などは初期値
  SETTINGS = { stepMs: 1200, refractoryMs: 300, doneMs: 2000 }.freeze
  OPEN = 0.05
  CLOSED = 0.9
  STORAGE_KEY = "mabatalk.blink.v1".freeze

  let(:category) { create(:message_category, user: nil, name: "のみもの", kana: "のみもの") }
  let!(:tea) { create(:flow_item, message_category: category, user: nil, name: "おちゃ", kana: "おちゃ", position: 1) }
  let!(:water) { create(:flow_item, message_category: category, user: nil, name: "みず", kana: "みず", position: 2) }

  def t(key, **options)
    I18n.t("blink_scans.show.#{key}", **options)
  end

  def camera
    find("[data-controller~='camera-switch']")
  end

  # 画面を開き、時間の設定を短くして、カメラと推論を偽物にする。
  #   カメラ … 色が変わり続けるキャンバスの映像（deny: true なら許可されない）
  #   推論   … 偽の Worker。目の閉じ具合・顔の有無はテストが決め（set_eyes / set_face）、受け取った画像は閉じる。
  #            fail に入れた delegate（"GPU" / "CPU"）では準備に失敗する
  #   読み上げ … 読んだ文を控える（window.spoken）
  # 作った Worker・止めた Worker・カメラの track を控える（window.fakeCam）。
  # 端末に残した調整値は、テストをまたいで残るので消しておく（前回の調整を試すテストは saved: true で残す）
  def open_camera_scan(deny: false, fail: [], saved: false)
    visit message_category_blink_scan_path(category)
    page.execute_script(<<~JS, SETTINGS.to_json, deny, fail, saved, STORAGE_KEY)
      const [settings, deny, fail, saved, storageKey] = arguments
      if (!saved) localStorage.removeItem(storageKey)
      for (const name of ["scan", "camera-switch"]) {
        document.querySelector(`[data-controller~='${name}']`).setAttribute(`data-${name}-settings-value`, settings)
      }
      const fake = { score: #{OPEN}, face: true, fail, workers: [], delegates: [], terminated: 0, tracks: [], results: 0 }
      window.fakeCam = fake
      navigator.mediaDevices.getUserMedia = async () => {
        if (deny) throw new DOMException("denied", "NotAllowedError")
        const canvas = document.createElement("canvas")
        canvas.width = 64
        canvas.height = 48
        const context = canvas.getContext("2d")
        const stream = canvas.captureStream(30)
        let n = 0
        const draw = () => {
          context.fillStyle = `rgb(${n++ % 255}, 0, 0)`
          context.fillRect(0, 0, 64, 48)
          if (stream.active) requestAnimationFrame(draw)
        }
        draw()
        fake.tracks.push(...stream.getTracks())
        return stream
      }
      const code = `
        let state = {}
        self.onmessage = ({ data }) => {
          if (data.type === "fake") state = data.state
          if (data.type === "init") self.postMessage(state.fail.includes(data.delegate) ? { type: "initError", error: "fake" } : { type: "ready" })
          if (data.type === "frame") {
            data.bitmap.close()
            const face = state.face
            self.postMessage({ type: "result", seq: data.seq, faceDetected: face, leftScore: face ? state.score : null,
              rightScore: face ? state.score : null, face: face ? { x: 0.5, y: 0.5, size: 0.3 } : null })
          }
        }`
      const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }))
      document.querySelector("[data-controller~='camera-switch']").setAttribute("data-camera-switch-worker-url-value", url)
      const state = () => ({ score: fake.score, face: fake.face, fail: fake.fail })
      const RealWorker = window.Worker
      window.Worker = function (workerUrl, options) {
        const worker = new RealWorker(workerUrl, options)
        fake.workers.push(worker)
        worker.postMessage({ type: "fake", state: state() })
        const post = worker.postMessage.bind(worker)
        worker.postMessage = (message, transfer) => {
          if (message?.type === "init") fake.delegates.push(message.delegate)
          post(message, transfer)
        }
        worker.addEventListener("message", ({ data }) => { if (data.type === "result") fake.results++ })
        const terminate = worker.terminate.bind(worker)
        worker.terminate = () => {
          worker.stopped = true
          fake.terminated++
          terminate()
        }
        return worker
      }
      window.spoken = []
      window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text } }
      speechSynthesis.getVoices = () => [{ lang: "ja-JP", name: "Kyoko", localService: true }]
      // 読み上げは偽物（Mac で本物の声を出さない）。本物に近く、読んでいる間は speaking が true で、50ms で読み終わる。
      // cancel() は読みかけの声を止め、その声に onerror（interrupted）を届ける。止められた文は interrupted に控える。
      // 声・止めた声・合図の音の順番を timeline に控える
      fake.timeline = []
      window.interrupted = []
      let current = null
      Object.defineProperty(speechSynthesis, "speaking", { configurable: true, get: () => current !== null })
      Object.defineProperty(speechSynthesis, "pending", { configurable: true, get: () => false })
      speechSynthesis.resume = () => {}
      speechSynthesis.cancel = () => {
        if (!current) return
        const { utterance, timer } = current
        clearTimeout(timer)
        current = null
        window.interrupted.push(utterance.text)
        fake.timeline.push(`cancel:${utterance.text}`)
        utterance.onerror?.({ error: "interrupted" })
      }
      speechSynthesis.speak = (utterance) => {
        window.spoken.push(utterance.text)
        fake.timeline.push(`voice:${utterance.text}`)
        const me = { utterance, timer: null }
        current = me
        me.timer = setTimeout(() => {
          if (current !== me) return
          current = null
          utterance.onend?.({})
        }, 50)
      }
      fake.set = (changes) => {
        Object.assign(fake, changes)
        for (const worker of fake.workers) if (!worker.stopped) worker.postMessage({ type: "fake", state: state() })
      }
      // 画面のスリープ止め（Wake Lock）を偽物にして、取った数・放した数を控える
      fake.locks = 0
      fake.released = 0
      Object.defineProperty(navigator, "wakeLock", {
        configurable: true,
        value: { request: async () => { fake.locks++; return { release: async () => { fake.released++ } } } }
      })
      // 鳴らした合図の音（audio 要素。pon・cue・finish・alert）を控える（音そのものは --mute-audio で出ない）。
      // 消して流す準備（最初のタップの中）は数えない。読み込めない・拒まれた時は soundErrors に控える
      fake.sounds = []
      fake.soundErrors = []
      const realPlay = HTMLMediaElement.prototype.play
      HTMLMediaElement.prototype.play = function () {
        const played = realPlay.call(this)
        if (!(this instanceof HTMLAudioElement)) return played
        const name = new URL(this.src).pathname.split("/").pop().replace(/\.wav$/, "")
        if (!this.muted) {
          fake.sounds.push(name)
          fake.timeline.push(`sound:${name}`)
        }
        return played.catch((error) => { fake.soundErrors.push(`${name}:${error.name}`); throw error })
      }
    JS
  end

  def set_eyes(score)
    page.execute_script("window.fakeCam.set({ score: arguments[0] })", score)
  end

  def fake_cam
    page.evaluate_script("({ workers: fakeCam.workers.length, running: fakeCam.workers.filter((w) => !w.stopped).length, delegates: fakeCam.delegates, terminated: fakeCam.terminated, tracks: fakeCam.tracks.map((track) => track.readyState), results: fakeCam.results, locks: fakeCam.locks, released: fakeCam.released })")
  end

  # カメラと Worker の様子が expected になるまで待つ（カメラの許可・Worker の準備は非同期）
  def expect_cam(expected)
    page.document.synchronize(10, errors: [ RSpec::Expectations::ExpectationNotMetError ]) do
      expect(fake_cam).to include(expected)
    end
  end

  # 推論の結果が届き続けているか（少し待って数が増えるか）
  def results_growing?
    before = fake_cam["results"]
    sleep 0.5
    fake_cam["results"] > before
  end

  def hide_page
    page.execute_script(<<~JS)
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true })
      document.dispatchEvent(new Event("visibilitychange"))
    JS
  end

  def show_page
    page.execute_script(<<~JS)
      delete document.hidden
      document.dispatchEvent(new Event("visibilitychange"))
    JS
  end

  def highlighted(key)
    "[data-key='#{key}'][data-highlighted]"
  end

  def practice_lit(key)
    "[data-practice-key='#{key}'][data-highlighted]"
  end

  # カメラの欄のボタンを押す。下の固定メニューに隠れないよう、画面の真ん中まで動かしてから押す
  def tap_camera(label)
    button = camera.find_button(label)
    page.scroll_to(button, align: :center)
    button.click
  end

  def press(key = :space)
    page.driver.browser.action.send_keys(key).perform
  end

  # 光っているのを見てから 1 秒閉じて開ける（長いまばたき 1 回。候補は閉じ始めに光っていた項目）。
  # 光り始めの直後は開眼の確かめ（準備中 300ms）が済んでいないことがあるので、少し待ってから閉じる
  def long_blink_on(selector)
    expect(page).to have_css(selector, wait: 15)
    # 練習中は、開眼を確かめ終わる（「目を開けて、少し待ってください」などの案内が消える）まで待つ。
    # 遅い CI では結果の届く間隔が空き、0.4 秒では開眼の確かめが済まないことがあった
    expect(page).to have_no_css("[data-camera-switch-target='practiceHint']:not([hidden])", wait: 10)
    sleep 0.4
    set_eyes(CLOSED)
    sleep 1.1
    set_eyes(OPEN)
  end

  def sound_check
    tap_camera(t("camera.sound_check"))
    tap_camera(t("camera.sound_yes"))
  end

  # 調整: 「目を開けて」の間は開いた目、「目を閉じて」が出たら閉じた目を返す
  def calibrate_eyes
    tap_camera(t("camera.calibration.start"))
    within(camera) do
      expect(page).to have_content(t("camera.calibration.open"))
      expect(page).to have_content(t("camera.calibration.closed"), wait: 10)
      set_eyes(CLOSED)
      expect(page).to have_content(t("camera.practice.select"), wait: 10)
      set_eyes(OPEN)
    end
  end

  def saved_calibration
    { version: 1, savedAt: nil, method: "open-closed-3s", modelVersion: "face_landmarker-float16-1@tasks-vision-1.2.3",
      eye: "both", open: OPEN, closed: CLOSED, closeThreshold: 0.56, openThreshold: 0.2625 }
  end

  it "音を確かめて開始 → 調整 → 練習（選ぶ・「いいえ」で取り消す）→ スキャン。まばたきで選んで確認に入り、調整値はこの端末に残る" do
    open_camera_scan
    sound_check
    expect(page).to have_content(t("camera.calibration.intro"), wait: 10)
    expect(fake_cam["delegates"]).to eq([ "GPU" ])

    calibrate_eyes
    saved = JSON.parse(page.evaluate_script("localStorage.getItem(arguments[0])", STORAGE_KEY))
    expect(saved).to include("version" => 1, "eye" => "both", "method" => "open-closed-3s")
    expect(saved.keys).to match_array(%w[version savedAt method modelVersion eye open closed closeThreshold openThreshold])

    # 選ぶ練習 → 取り消す練習（「いいえ」から光る）→ できた
    long_blink_on(practice_lit("practice:item"))
    expect(page).to have_content(t("camera.practice.cancel"))
    long_blink_on(practice_lit("confirm:no"))
    expect(page).to have_content(t("camera.practice.done"), wait: 10)
    expect(page).to have_no_content(t("confirm_question_html", name: "おちゃ"), wait: 0)

    tap_camera(t("camera.practice.start_scan"))
    expect(page).to have_content(t("camera.running"))
    long_blink_on(highlighted(water.key))
    expect(page).to have_content(t("confirm_question_html", name: "みず"), wait: 10)
    expect(fake_cam["running"]).to eq(1)

    # 「はい」もまばたきで選ぶと、記録できてから「みずを伝えました」と読む（「音を確かめて開始」で試しに読んだ文が最初）
    long_blink_on(highlighted("confirm:yes"))
    expect(page).to have_content(t("done_html", name: "みず"), wait: 10)
    spoken = page.evaluate_script("window.spoken")
    expect(spoken.first).to eq(t("camera.speech_trial"))
    expect(spoken).to include(speech("saved", name: "みず"))
    # 合図の音は同じサイトの音のファイルで鳴り、読み込めない・拒まれることはない
    expect(page.evaluate_script("fakeCam.sounds")).to include("pon", "cue", "finish")
    expect(page.evaluate_script("fakeCam.soundErrors")).to eq([])
  end

  it "音が聞こえないまま進むと、選んだ文は読まずに大きく出す" do
    open_camera_scan
    tap_camera(t("camera.sound_check"))
    tap_camera(t("camera.sound_no"))
    tap_camera(t("camera.sound_skip"))
    calibrate_eyes
    tap_camera(t("camera.practice.start_scan"))
    long_blink_on(highlighted(water.key))
    long_blink_on(highlighted("confirm:yes"))

    expect(page).to have_content(t("done_html", name: "みず"), wait: 10)
    expect(page).to have_css("[data-scan-target='spokenFallback']", text: "みず")
    expect(page.evaluate_script("window.spoken")).to eq([ t("camera.speech_trial") ])
  end

  it "調整値を残さない選択にすると、端末に保存しない" do
    open_camera_scan
    camera.find_field(t("camera.keep_calibration")).tap { |box| page.scroll_to(box, align: :center) }.uncheck
    sound_check
    calibrate_eyes
    expect(page.evaluate_script("localStorage.getItem(arguments[0])", STORAGE_KEY)).to be_nil
  end

  it "前回の調整があれば使うかを聞く。「この端末の調整値を消す」は、この画面の調整値だけを消して、調整からやり直す" do
    visit message_category_blink_scan_path(category)
    page.execute_script(<<~JS, STORAGE_KEY, saved_calibration.to_json)
      const [key, saved] = arguments
      localStorage.setItem(key, JSON.stringify({ ...JSON.parse(saved), savedAt: Date.now() - 60000 }))
      localStorage.setItem("other-app", "keep")
    JS
    open_camera_scan(saved: true)
    sound_check
    expect(page).to have_button(t("camera.previous_use"), wait: 10)

    tap_camera(t("camera.clear"))
    expect(page).to have_content(t("camera.cleared"))
    expect(page).to have_content(t("camera.calibration.intro"))
    expect(page.evaluate_script("localStorage.getItem(arguments[0])", STORAGE_KEY)).to be_nil
    expect(page.evaluate_script("localStorage.getItem('other-app')")).to eq("keep")
  end

  it "前回の調整を使うと、調整を飛ばして練習へ進む。練習は飛ばしてスキャンを始められる" do
    visit message_category_blink_scan_path(category)
    page.execute_script(<<~JS, STORAGE_KEY, saved_calibration.to_json)
      localStorage.setItem(arguments[0], JSON.stringify({ ...JSON.parse(arguments[1]), savedAt: Date.now() - 60000 }))
    JS
    open_camera_scan(saved: true)
    sound_check
    tap_camera(t("camera.previous_use"))
    expect(page).to have_content(t("camera.practice.select"))

    tap_camera(t("camera.practice.start_scan"))
    expect(page).to have_css(highlighted(tea.key), wait: 10)
    long_blink_on(highlighted(water.key))
    expect(page).to have_content(t("confirm_question_html", name: "みず"), wait: 10)
  end

  it "カメラが許可されなければ理由が出て、タップ・キーで続けられる" do
    open_camera_scan(deny: true)
    sound_check
    expect(page).to have_content(t("camera.off.denied"), wait: 10)

    click_button t("start")
    press
    expect(page).to have_content(t("confirm_question_html", name: "おちゃ"))
  end

  it "GPU で準備できない時は、Worker を作り直して CPU で動かす" do
    open_camera_scan(fail: [ "GPU" ])
    sound_check
    expect(page).to have_content(t("camera.calibration.intro"), wait: 10)
    expect_cam("delegates" => %w[GPU CPU], "workers" => 2, "running" => 1, "terminated" => 1)
    expect(results_growing?).to be true
  end

  it "読み込みに失敗したら（GPU も CPU も）理由が出て、カメラも止まり、タップ・キーで続けられる" do
    open_camera_scan(fail: %w[GPU CPU])
    sound_check
    expect(page).to have_content(t("camera.off.load_failed"), wait: 10)
    expect_cam("running" => 0, "tracks" => [ "ended" ])

    click_button t("start")
    press
    expect(page).to have_content(t("confirm_question_html", name: "おちゃ"))
  end

  it "上のボタンは「タップ・キーで開始」で、「音を確かめて開始」より目立たない。カメラの準備から練習が終わるまでは出さない" do
    open_camera_scan
    start_button = find_button(t("start"))
    expect(start_button[:class]).to include("btn-outline")
    expect(camera.find_button(t("camera.sound_check"))[:class]).to include("bg-amber-700")
    # 紫（DaisyUI の primary）のボタンは残さない
    expect(page).to have_no_css(".btn-primary, .text-primary", visible: :all)
    expect(page).to have_content(t("intro"))

    # 準備〜練習の間は、上のボタンも、そのボタンを押すように書いた説明も出さない（画面に無いボタンを押すように読めるため）
    tap_camera(t("camera.sound_check"))
    expect(page).to have_no_button(t("start"))
    expect(page).to have_no_content(t("intro"))
    tap_camera(t("camera.sound_yes"))
    expect(page).to have_content(t("camera.calibration.intro"), wait: 10)
    expect(page).to have_no_button(t("start"))
    expect(page).to have_no_content(t("intro"))
    calibrate_eyes
    expect(page).to have_no_button(t("start"))
    expect(page).to have_no_content(t("intro"))
    tap_camera(t("camera.practice.start_scan"))
    expect(page).to have_css(highlighted(tea.key), wait: 10)
    expect(page).to have_no_button(t("start"))
  end

  it "準備をやめてカメラを使わなくなったら（許可されない時）、上のボタンと説明が戻る" do
    open_camera_scan(deny: true)
    sound_check
    expect(page).to have_content(t("camera.off.denied"), wait: 10)
    expect(page).to have_button(t("start"))
    expect(page).to have_content(t("intro"))
  end

  it "音の確認の途中で「タップ操作に切り替える」と、タップ・キーのスキャンがそのまま始まる" do
    open_camera_scan
    tap_camera(t("camera.sound_check"))
    tap_camera(t("camera.switch_to_tap"))

    expect(page).to have_content(t("camera.off.tap"))
    expect(page).to have_css(highlighted(tea.key), wait: 5)
    press
    expect(page).to have_content(t("confirm_question_html", name: "おちゃ"))
  end

  it "練習の途中で「タップ操作に切り替える」と、カメラを止め、タップ・キーのスキャンがそのまま始まる" do
    open_camera_scan
    sound_check
    calibrate_eyes
    tap_camera(t("camera.switch_to_tap"))

    expect(page).to have_content(t("camera.off.tap"))
    expect_cam("running" => 0, "tracks" => [ "ended" ])
    expect(page).to have_css(highlighted(tea.key), wait: 5)
    press
    expect(page).to have_content(t("confirm_question_html", name: "おちゃ"))
  end

  # 「見るだけでは進まない。光ったら目を 1 秒閉じる」を、ひと目で分かるように出す（iPad 縦置き 834×1194 で見る）
  describe "選び方の案内" do
    before { page.driver.browser.manage.window.resize_to(834, 1194) }

    # 要素が、上の固定のヘッダーと下のメニューに隠れずに、画面の中に入っているか
    def in_view?(selector)
      page.evaluate_script(<<~JS, selector)
        (() => {
          const rect = document.querySelector(arguments[0]).getBoundingClientRect()
          return rect.top >= 56 && rect.bottom <= window.innerHeight - 64
        })()
      JS
    end

    it "始める前のカメラの説明に、選び方を 1 文で出す（「伝えたい項目が光ったら」の言い方）" do
      open_camera_scan
      expect(camera).to have_content(t("camera.how_to_select"))
      expect(camera).to have_content("伝えたい項目が光ったら、目を 1 秒閉じて選びます")
      expect(page).to have_content("伝えたい項目が光っている時に")
      expect(page).to have_no_content("選びたい文")
      expect(page).to have_no_content("光った文")
    end

    it "練習は、いちばん大きい文字で「光ったら、目を 1 秒閉じてください」。取り消す練習も同じ形。光っている項目は画面の中に見える" do
      open_camera_scan
      sound_check
      calibrate_eyes

      within(camera) do
        expect(page).to have_css(".text-3xl.font-bold", text: t("camera.practice.select"))
        expect(page).to have_content(t("camera.practice.select_sub"))
      end
      expect(page).to have_css(practice_lit("practice:item"))
      expect(in_view?("[data-practice-key='practice:item']")).to be true

      long_blink_on(practice_lit("practice:item"))
      within(camera) do
        expect(page).to have_css(".text-3xl.font-bold", text: t("camera.practice.cancel"), wait: 10)
        expect(page).to have_content(t("camera.practice.cancel_sub"))
        expect(page).to have_no_content(t("camera.practice.select_sub"))
      end
      expect(page).to have_css(practice_lit("confirm:no"), wait: 10)
      expect(in_view?("[data-practice-key='confirm:no']")).to be true
    end

    it "スキャン中は「伝えたい項目が光ったら、目を 1 秒閉じます」。確認の画面でも同じ選び方だと出す。光っている項目は画面の中に見える" do
      open_camera_scan
      sound_check
      calibrate_eyes
      tap_camera(t("camera.practice.start_scan"))
      expect(page).to have_css(highlighted(tea.key), wait: 10)
      expect(camera).to have_content(t("camera.running_hint"))
      expect(camera).to have_content("伝えたい項目が光ったら、目を 1 秒閉じます")
      expect(in_view?("[data-key='#{tea.key}']")).to be true

      long_blink_on(highlighted(water.key))
      expect(page).to have_content(t("confirm_question_html", name: "みず"), wait: 10)
      expect(page).to have_content(t("confirm_blink_hint"))
      expect(page).to have_css(highlighted("confirm:no"), wait: 10)
      expect(in_view?("[data-key='confirm:no']")).to be true
    end

    it "タップ操作に切り替えたら、まばたきの案内は出さない" do
      open_camera_scan
      sound_check
      calibrate_eyes
      tap_camera(t("camera.switch_to_tap"))
      expect(page).to have_css(highlighted(tea.key), wait: 5)
      expect(page).to have_no_content(t("camera.running_hint"))
      press
      expect(page).to have_content(t("confirm_question_html", name: "おちゃ"))
      expect(page).to have_no_content(t("confirm_blink_hint"))
    end
  end

  describe "スキャンにカメラを使っている時" do
    def start_camera
      open_camera_scan
      sound_check
      calibrate_eyes
      tap_camera(t("camera.practice.start_scan"))
      expect(page).to have_css(highlighted(tea.key), wait: 10)
    end

    it "「カメラを止める」で、カメラと Worker が本当に止まり、スキャンも止まる。画面が隠れて戻っても再開しない" do
      start_camera
      tap_camera(t("camera.stop"))

      expect(page).to have_content(t("camera.off.stopped"))
      expect_cam("running" => 0, "tracks" => [ "ended" ])
      expect(results_growing?).to be false
      expect(page).to have_button(t("start"))
      expect(page).to have_no_css("[data-highlighted]")

      hide_page
      show_page
      sleep 1
      expect_cam("workers" => 1, "tracks" => [ "ended" ])
    end

    it "「カメラを再開」で、カメラを取り直してスキャンを始める（結果が届くまでは準備中）" do
      start_camera
      tap_camera(t("camera.stop"))
      tap_camera(t("camera.restart"))

      expect(page).to have_content(t("camera.running"))
      expect(page).to have_css(highlighted(tea.key), wait: 10)
      expect_cam("workers" => 2, "running" => 1, "tracks" => %w[ended live])
      long_blink_on(highlighted(water.key))
      expect(page).to have_content(t("confirm_question_html", name: "みず"), wait: 10)
    end

    it "画面が隠れるとカメラと Worker を止め、戻ると取り直して先頭から。前のカメラの結果は使わない" do
      start_camera
      expect(page).to have_css(highlighted(water.key), wait: 10)

      hide_page
      expect_cam("running" => 0, "tracks" => [ "ended" ])
      expect(results_growing?).to be false

      show_page
      expect(page).to have_css(highlighted(tea.key), wait: 10)
      expect_cam("workers" => 2, "running" => 1, "tracks" => %w[ended live])
      expect(page).to have_css(highlighted(water.key), wait: 10)
    end

    it "「タップ操作に切り替える」で、カメラを止め、スキャンはキーで続く（閉じた目の結果が来ても進む）" do
      start_camera
      set_eyes(CLOSED)
      tap_camera(t("camera.switch_to_tap"))

      expect(page).to have_content(t("camera.off.tap"))
      expect_cam("running" => 0, "tracks" => [ "ended" ])
      expect(page).to have_css(highlighted(water.key), wait: 10)
      press
      expect(page).to have_content(t("confirm_question_html", name: "みず"))
    end

    it "スキャンの「停止」でも、カメラ・Worker・画面のスリープ止めを放し、カメラの欄は止まったことを出す" do
      start_camera
      expect_cam("locks" => 1)
      page.scroll_to(find_button(t("stop")), align: :center)
      click_button t("stop")

      expect(page).to have_button(t("start"))
      expect(page).to have_content(t("camera.off.stopped"))
      expect(page).to have_no_content(t("camera.running"))
      expect_cam("running" => 0, "tracks" => [ "ended" ], "released" => 1)
      expect(results_growing?).to be false
    end

    def expect_paused_after_camera_lost
      expect(page).to have_content(t("camera.off.lost"), wait: 5)
      expect(page).to have_content(t("camera_lost"))
      expect(page).to have_content(t("paused"))
      expect(page).to have_no_css("[data-highlighted]")
      expect(page.evaluate_script("fakeCam.sounds.filter((name) => name === 'alert').length")).to eq(1)
      sleep 2
      expect(page).to have_no_css("[data-highlighted]")
    end

    it "スキャン中にカメラが途中で止まると、キーの時計で進めず休止にし、音と文で介助者に知らせる。タップ・キーで再開できる" do
      start_camera
      set_eyes(CLOSED)
      page.execute_script("for (const track of fakeCam.tracks) { track.stop(); track.dispatchEvent(new Event('ended')) }")

      expect_paused_after_camera_lost
      expect_cam("running" => 0, "released" => 1)
      press
      expect(page).to have_css(highlighted(tea.key), wait: 5)
      expect(page).to have_no_content(t("camera_lost"))
      # 再開の押下のすぐあとは、キーの受け付けを少し止めている（refractoryMs）
      sleep 0.5
      press
      expect(page).to have_content(t("confirm_question_html", name: "おちゃ"))
    end

    it "スキャン中に Worker が落ちても休止にして知らせる。「カメラを再開」で取り直し、長いまばたきで再開できる" do
      start_camera
      page.execute_script("fakeCam.workers.at(-1).dispatchEvent(new Event('error'))")

      expect_paused_after_camera_lost
      expect_cam("running" => 0, "tracks" => [ "ended" ])
      tap_camera(t("camera.restart"))
      expect(page).to have_content(t("camera.running"))
      expect_cam("workers" => 2, "running" => 1)
      expect(page).to have_no_content(t("camera_lost"))
      expect(page).to have_content(t("paused"))
      # 結果が届き始める（「カメラの準備をしています」が消える）のを待ってから閉じる
      expect(page).to have_no_css("[data-scan-target='waitReason'][data-reason='camera']:not([hidden])", wait: 10)
      long_blink_on("[data-screens='paused']:not([hidden])")
      expect(page).to have_css(highlighted(tea.key), wait: 10)
    end
  end

  # iPad の Safari の音の動きを真似る（オーナーの iPad で比べた結果に合わせる）。
  #   ・AudioContext は、ホームから戻るとタップなしでは鳴らない（今の作りでは使わない。作られたら数える）
  #   ・audio 要素は、タップ・キーの処理の中で一度 play() した要素なら、戻ったあともタップの外で鳴る
  #   ・まだ使えるようにしていない要素の、タップの外の play() は NotAllowedError で拒まれる
  #   ・lock は、iPad が audio 要素まで拒むようになった場合（まだ見ていない）を真似る。タップの中で play() し直すまで拒む
  # 鳴った音（消していないもの）を heard に、拒まれた音を refused に数える
  def install_ios_audio
    page.execute_script(<<~JS)
      const audio = { heard: [], refused: [], contexts: 0, elements: new Set(), inGesture: false }
      window.fakeAudio = audio
      for (const type of ["click", "keydown", "touchend"]) {
        window.addEventListener(type, () => { audio.inGesture = true; setTimeout(() => { audio.inGesture = false }, 0) }, true)
      }
      window.AudioContext = class {
        constructor() { audio.contexts++; throw new Error("AudioContext は戻ったあと鳴らない") }
      }
      const realPlay = HTMLMediaElement.prototype.play
      const realPause = HTMLMediaElement.prototype.pause
      HTMLMediaElement.prototype.play = function () {
        if (!(this instanceof HTMLAudioElement)) return realPlay.call(this)
        const name = new URL(this.src).pathname.split("/").pop().replace(/\.wav$/, "")
        audio.elements.add(this)
        if (audio.inGesture) this.unlocked = true
        if (!this.unlocked) {
          audio.refused.push(name)
          return Promise.reject(new DOMException("not allowed", "NotAllowedError"))
        }
        if (!this.muted) audio.heard.push(name)
        return Promise.resolve()
      }
      HTMLMediaElement.prototype.pause = function () {
        if (this instanceof HTMLAudioElement) return
        return realPause.call(this)
      }
      audio.lock = () => { for (const element of audio.elements) element.unlocked = false }
      audio.unlocked = () => [...audio.elements].filter((element) => element.unlocked).length
    JS
  end

  def heard_sounds(name)
    page.evaluate_script("fakeAudio.heard.filter((n) => n === arguments[0]).length", name)
  end

  describe "ホームに出て戻ったあとの音（iPad の Safari を真似る）" do
    def start_camera_with_ios_audio
      open_camera_scan
      install_ios_audio
      sound_check
      calibrate_eyes
      tap_camera(t("camera.practice.start_scan"))
      expect(page).to have_css(highlighted(tea.key), wait: 10)
    end

    def go_home_and_back
      hide_page
      show_page
      expect(page).to have_css(highlighted(tea.key), wait: 10)
    end

    # 画面のロック: pagehide と visibilitychange が届き、戻ると pageshow と visibilitychange が届く
    def lock_and_unlock
      hide_page
      page.execute_script("window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))")
      page.execute_script("window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))")
      show_page
      expect(page).to have_css(highlighted(tea.key), wait: 10)
    end

    def expect_pon_without_tap
      before = heard_sounds("pon")
      long_blink_on(highlighted(water.key))
      expect(page).to have_content(t("confirm_question_html", name: "みず"), wait: 10)
      expect(heard_sounds("pon")).to eq(before + 1)
      expect(page.evaluate_script("fakeAudio.refused")).to eq([])
      expect(page).to have_no_content(t("sound_lost"))
    end

    it "合図の音は、最初のタップで準備した audio 要素で鳴らす（4 つとも準備する）。AudioContext は使わない" do
      start_camera_with_ios_audio

      expect(page.evaluate_script("fakeAudio.unlocked()")).to eq(4)
      expect(page.evaluate_script("fakeAudio.contexts")).to eq(0)
      expect(heard_sounds("cue")).to eq(2)
      expect(heard_sounds("finish")).to eq(1)
    end

    it "ホームから戻ったあと、タップなしで「ポン」が鳴る。「音を戻す」は出さない" do
      start_camera_with_ios_audio
      go_home_and_back
      expect_pon_without_tap
    end

    it "画面のロックから戻ったあとも、タップなしで「ポン」が鳴る" do
      start_camera_with_ios_audio
      lock_and_unlock
      expect_pon_without_tap
    end

    it "戻ったあと「停止」→「カメラを再開」でも鳴る" do
      start_camera_with_ios_audio
      go_home_and_back
      tap_scan_button(t("stop"))
      tap_camera(t("camera.restart"))
      expect(page).to have_css(highlighted(tea.key), wait: 10)
      expect_pon_without_tap
    end

    it "戻ったあと「停止」→「タップ・キーで開始」→ カメラに戻しても鳴る" do
      start_camera_with_ios_audio
      go_home_and_back
      tap_scan_button(t("stop"))
      tap_scan_button(t("start"))
      expect(page).to have_no_content(t("sound_lost"))
      tap_camera(t("camera.restart"))
      expect(page).to have_css(highlighted(tea.key), wait: 10)
      expect_pon_without_tap
    end

    it "選んだ文を読み上げたすぐあとも、タップなしで鳴る" do
      start_camera_with_ios_audio
      long_blink_on(highlighted(water.key))
      long_blink_on(highlighted("confirm:yes"))
      expect(page).to have_content(t("done_html", name: "みず"), wait: 10)
      expect(page.evaluate_script("window.spoken")).to include(speech("saved", name: "みず"))
      expect(page).to have_css(highlighted(tea.key), wait: 15)
      expect_pon_without_tap
    end

    it "audio 要素まで拒まれた時だけ「音を戻す」を出す。押すと 4 つの音がまた鳴らせる" do
      start_camera_with_ios_audio
      page.execute_script("fakeAudio.lock()")
      go_home_and_back
      long_blink_on(highlighted(water.key))

      expect(page).to have_content(t("sound_lost"), wait: 5)
      tap_scan_button(t("sound_restore"))
      expect(page).to have_no_content(t("sound_lost"), wait: 5)
      expect(page.evaluate_script("fakeAudio.unlocked()")).to eq(4)

      before = heard_sounds("pon")
      long_blink_on(highlighted("confirm:no"))
      expect(page).to have_css(highlighted(tea.key), wait: 10)
      expect(heard_sounds("pon")).to eq(before + 1)
    end

    it "音を準備していない時（タップ・キーだけ）は、何も鳴らさず「音を戻す」も出さない" do
      open_camera_scan
      install_ios_audio
      tap_scan_button(t("start"))
      hide_page
      show_page
      sleep 1.2
      expect(page).to have_no_content(t("sound_lost"))
      expect(page.evaluate_script("fakeAudio.refused")).to eq([])
    end
  end

  def speech(key, **options)
    t("speech.#{key}", **options)
  end

  def timeline
    page.evaluate_script("fakeCam.timeline")
  end

  describe "カメラの時の読み上げ（偽の声。50ms で読み終わる）" do
    def start_camera
      open_camera_scan
      sound_check
      calibrate_eyes
      tap_camera(t("camera.practice.start_scan"))
      expect(page).to have_css(highlighted(tea.key), wait: 10)
    end

    it "調整: 「目を開けて…」「目を閉じてください」を読み終わってから合図の音を鳴らし、測り終わったことも読む" do
      open_camera_scan
      sound_check
      calibrate_eyes
      steps = timeline.grep(/\A(voice:(#{Regexp.escape(t("camera.calibration.open"))}|#{Regexp.escape(t("camera.calibration.closed"))}|#{Regexp.escape(t("camera.speech.calibration_done"))})|sound:(cue|finish))\z/)
      expect(steps).to eq([
        "voice:#{t("camera.calibration.open")}", "sound:cue",
        "voice:#{t("camera.calibration.closed")}", "sound:cue",
        "sound:finish", "voice:#{t("camera.speech.calibration_done")}"
      ])
    end

    it "調整: 「測り終わりました。目を開けてください」を読み終わってから練習へ進む（練習の説明で切らない）" do
      open_camera_scan
      sound_check
      calibrate_eyes
      done_text = t("camera.speech.calibration_done")
      select_text = "#{t("camera.practice.select")}。#{t("camera.practice.select_sub")}"
      expect(page.evaluate_script("window.interrupted")).not_to include(done_text)
      expect(timeline.index("voice:#{done_text}")).to be < timeline.index("voice:#{select_text}")
    end

    it "練習: 「項目の読み上げ」が切なら「練習」「いいえ」の名前は読まない。やり方の説明は読む" do
      open_camera_scan
      find_button(t("item_speech.label")).click
      sound_check
      calibrate_eyes
      long_blink_on(practice_lit("practice:item"))
      long_blink_on(practice_lit("confirm:no"))
      expect(page).to have_content(t("camera.practice.done"), wait: 10)
      spoken = page.evaluate_script("window.spoken")
      expect(spoken).to include(t("camera.calibration.open"), t("camera.calibration.closed"),
                                "#{t("camera.practice.select")}。#{t("camera.practice.select_sub")}",
                                "#{t("camera.practice.cancel")}。#{t("camera.practice.cancel_sub")}", t("camera.practice.done"))
      expect(spoken).not_to include(t("camera.practice.item"), t("no"), t("yes"))
    end

    it "練習: 段階が変わった時に説明を 1 回読み、練習の項目・「いいえ」も光るたびに読む" do
      open_camera_scan
      sound_check
      calibrate_eyes
      long_blink_on(practice_lit("practice:item"))
      long_blink_on(practice_lit("confirm:no"))
      expect(page).to have_content(t("camera.practice.done"), wait: 10)
      spoken = page.evaluate_script("window.spoken")
      select_text = "#{t("camera.practice.select")}。#{t("camera.practice.select_sub")}"
      cancel_text = "#{t("camera.practice.cancel")}。#{t("camera.practice.cancel_sub")}"
      expect(spoken).to include(select_text, t("camera.practice.item"), cancel_text, t("no"), t("camera.practice.done"))
      expect(spoken.index(select_text)).to be < spoken.index(t("camera.practice.item"))
      expect(spoken.index(cancel_text)).to be < spoken.index(t("no"))
      expect(spoken.count(select_text)).to eq(1)
    end

    it "スキャンの始めに「伝えたい項目が光ったら…」を 1 回読んでから先頭を光らせる。最初の確認だけ選び方の説明も続けて読む" do
      start_camera
      spoken = page.evaluate_script("window.spoken")
      intro_at = spoken.index(speech("intro"))
      expect(intro_at).not_to be_nil
      expect(spoken[intro_at + 1]).to eq("おちゃ")

      long_blink_on(highlighted(water.key))
      expect(page).to have_css(highlighted("confirm:no"), wait: 10)
      first_question = "#{speech("confirm", name: "みず")} #{t("confirm_blink_hint")}"
      expect(page.evaluate_script("window.spoken")).to include(first_question)

      long_blink_on(highlighted("confirm:no"))
      long_blink_on(highlighted(tea.key))
      expect(page).to have_css(highlighted("confirm:no"), wait: 10)
      spoken = page.evaluate_script("window.spoken")
      expect(spoken).to include(speech("confirm", name: "おちゃ"))
      expect(spoken.count { |text| text.include?(t("confirm_blink_hint")) }).to eq(1)
      expect(spoken.count(speech("intro"))).to eq(1)
    end
  end

  # スキャン側のボタンを押す。下の固定メニューに隠れないよう、画面の真ん中まで動かしてから押す
  def tap_scan_button(label)
    button = find_button(label)
    page.scroll_to(button, align: :center)
    button.click
  end
end
