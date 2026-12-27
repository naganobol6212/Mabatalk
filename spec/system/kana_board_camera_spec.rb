require 'rails_helper'
require 'support/chrome_reset_fallback'

# 文字盤（あいうえお表）の画面を、まばたき（偽物のカメラ）で通す。
# 2 通りの偽物を使う:
#   イベントだけの偽物 … 本物と同じイベント（camera-switch:status / frame・scan:tag）だけを流す（category_blink_scan_spec と同じ）。
#                        まばたきの時間を細かく決めて、行と文字の 2 段の決まりを確かめる
#   カメラと推論の偽物 … getUserMedia と Worker の中身だけを偽物にし、カメラの欄（camera_switch_controller）は本物を通す
#                        （blink_camera_spec と同じ）。音の確認 → 調整 → 練習 → 開始の流れを確かめる
# 文字盤は段が変わるたびに画面の世代が進み、撮る時の札（scan:tag）も変わる。古い札の結果は捨てられるので、
# 行を決めた時に閉じていた目が、そのまま文字の決定になることはない（開いた目を確かめ直してから受け付ける）
RSpec.describe "文字盤（あいうえお表）をまばたきで使う", type: :system do
  # 合図の音・読み上げを、テストを動かしている Mac から出さない（Chrome を必ず消音で起動する）
  before do
    driven_by(:selenium, using: :headless_chrome) { |options| options.add_argument("--mute-audio") }
  end

  # 1 つ 1200ms（先頭は 1800ms）、安定待ち 300ms、完了表示 2000ms
  KANA_CAMERA_SETTINGS = { stepMs: 1200, refractoryMs: 300, doneMs: 2000 }.freeze
  KANA_CAMERA_FRESH_MS = 400
  KANA_OPEN = 0.05
  KANA_CLOSED = 0.9
  KANA_CALIBRATION = { eye: "both", open: 0.05, closed: 0.9, closeThreshold: 0.6, openThreshold: 0.25 }.freeze
  KANA_STORAGE_KEY = "mabatalk.blink.v1".freeze

  def t(key, **options)
    I18n.t("kana_boards.show.#{key}", **options)
  end

  def scan_t(key, **options)
    I18n.t("blink_scans.show.#{key}", **options)
  end

  def highlighted(key)
    "[data-key='#{key}'][data-highlighted]"
  end

  def draft
    find("[data-scan-target='draft']").text
  end

  def spoken
    page.evaluate_script("window.spoken")
  end

  # 声を偽物にし（100ms で読み終わる）、光り始めた時刻を控える
  def prepare_page
    page.execute_script(<<~JS, KANA_CAMERA_SETTINGS.to_json)
      for (const name of ["scan", "camera-switch"]) {
        document.querySelector(`[data-controller~='${name}']`).setAttribute(`data-${name}-settings-value`, arguments[0])
      }
      window.spoken = []
      window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text } }
      let current = null
      Object.defineProperty(speechSynthesis, "speaking", { configurable: true, get: () => current !== null })
      Object.defineProperty(speechSynthesis, "pending", { configurable: true, get: () => false })
      speechSynthesis.getVoices = () => [{ lang: "ja-JP", name: "Kyoko", localService: true }]
      speechSynthesis.resume = () => {}
      speechSynthesis.cancel = () => {
        const utterance = current
        current = null
        utterance?.onerror?.({ error: "interrupted" })
      }
      speechSynthesis.speak = (utterance) => {
        window.spoken.push(utterance.text)
        current = utterance
        setTimeout(() => { if (current === utterance) { current = null; utterance.onend?.({}) } }, 100)
      }
      window.litSince = {}
      window.lit = []
      new MutationObserver((changes) => {
        for (const { target } of changes) {
          if (!target.hasAttribute("data-highlighted")) continue
          window.litSince[target.dataset.key] = performance.now()
          window.lit.push(target.dataset.key)
        }
      }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["data-highlighted"] })
      // 撮る時の札（scan:tag）の変わり方を控える
      window.tags = []
      document.addEventListener("scan:tag", (event) => window.tags.push(event.detail))
    JS
  end

  def wait_for_fresh_highlight(key)
    page.document.synchronize(30, errors: [ Capybara::ExpectationNotMet ]) do
      fresh = page.evaluate_script(<<~JS, key, KANA_CAMERA_FRESH_MS)
        (() => {
          const [key, limit] = arguments
          const lit = document.querySelector(`[data-key="${key}"][data-highlighted]`)
          return Boolean(lit) && performance.now() - (window.litSince[key] ?? -Infinity) < limit
        })()
      JS
      raise Capybara::ExpectationNotMet, "#{key} が光り始めるのを待っている" unless fresh
    end
  end

  describe "イベントだけの偽物のカメラ" do
    def install_fake_camera
      page.execute_script(<<~JS, KANA_CALIBRATION, KANA_OPEN)
        const [calibration, score] = arguments
        const fake = {
          score, tag: null, seq: 0, timer: null,
          status(status) { document.dispatchEvent(new CustomEvent("camera-switch:status", { detail: { status, calibration } })) },
          shoot() {
            const frame = { ...fake.tag, capturedAt: performance.now(), seq: fake.seq++, faceDetected: true,
                            leftScore: fake.score, rightScore: fake.score, face: { x: 0.5, y: 0.5, size: 0.3 } }
            document.dispatchEvent(new CustomEvent("camera-switch:frame", { detail: { frame } }))
            fake.timer = setTimeout(fake.shoot, 33)
          }
        }
        document.addEventListener("scan:tag", (event) => { fake.tag = event.detail })
        window.fakeCamera = fake
      JS
    end

    def eyes(score)
      page.execute_script("window.fakeCamera.score = arguments[0]", score)
    end

    def start_camera_scan
      visit kana_board_path
      prepare_page
      install_fake_camera
      page.execute_script("window.fakeCamera.status('running'); window.fakeCamera.shoot()")
      click_button scan_t("start")
    end

    # 光り始めたらすぐ目を閉じ、1 秒閉じて開ける（長いまばたき）
    def long_blink_on(key)
      wait_for_fresh_highlight(key)
      eyes(KANA_CLOSED)
      sleep 1.0
      eyes(KANA_OPEN)
    end

    it "長いまばたきで行 → 文字と選ぶと 1 文字入る。行を決めた直後に閉じたままの目は、文字の決定にも、文字を進めることにもならない" do
      start_camera_scan

      long_blink_on("kana:group:a")
      expect(page).to have_css("[data-key='kana:group:a'][data-current]", wait: 5)
      expect(page).to have_css(highlighted("kana:char:あ"), wait: 5)
      # すぐまた閉じて 3 秒閉じたまま: 「あ」のまま進まず、「あ」も入らない
      eyes(KANA_CLOSED)
      sleep 3
      expect(page).to have_css(highlighted("kana:char:あ"), wait: 0)
      expect(draft).to eq("")
      expect(page.evaluate_script("window.lit")).not_to include("kana:char:い")
      eyes(KANA_OPEN)

      # 開けると「あ」の残りから続く。「い」を長いまばたきで選ぶと入り、1 段目の先頭へ戻る
      long_blink_on("kana:char:い")
      expect(page).to have_css("[data-scan-target='draft']", exact_text: "い", wait: 5)
      expect(page).to have_css(highlighted("kana:group:ops"), wait: 10)
      expect(page).to have_no_css("[data-current]")
    end

    it "段が変わるたびに、撮る時の札（scan:tag）の世代が進み、戻らない" do
      start_camera_scan
      long_blink_on("kana:group:a")
      expect(page).to have_css(highlighted("kana:char:あ"), wait: 5)
      long_blink_on("kana:char:い")
      expect(page).to have_css("[data-scan-target='draft']", exact_text: "い", wait: 5)
      expect(page).to have_css(highlighted("kana:group:ops"), wait: 10)

      tags = page.evaluate_script("window.tags")
      generations = tags.map { |tag| tag["generation"] }
      expect(generations).to eq(generations.sort), "札の世代が戻った: #{generations.inspect}"
      # 行の段 → 文字の段 → 行の段で、少なくとも 2 回は世代が変わる
      expect(generations.uniq.size).to be >= 3
      # 文字の段の札は、文字の段の物だけを指す（行の札のまま文字を決めない）
      cells = tags.select { |tag| tag["highlightedKey"].to_s.start_with?("kana:char:") }
      rows = tags.select { |tag| tag["highlightedKey"].to_s.start_with?("kana:group:") }
      expect(cells.map { |tag| tag["generation"] } & rows.map { |tag| tag["generation"] }).to eq([])
    end

    it "カメラで始めた時は、はじめに文字盤の選び方を読んでから先頭を光らせる" do
      start_camera_scan
      expect(page).to have_css(highlighted("kana:group:ops"), wait: 10)
      expect(spoken.first).to eq(t("speech.intro"))
      expect(spoken).not_to include(scan_t("speech.intro"))
    end
  end

  describe "カメラの欄（カメラと推論を偽物にする）" do
    def camera
      find("[data-controller~='camera-switch']")
    end

    # blink_camera_spec の open_camera_scan を短くした物。カメラは色が変わり続けるキャンバス、推論は偽の Worker
    def open_board_with_camera(saved: false)
      visit kana_board_path
      prepare_page
      page.execute_script(<<~JS, KANA_OPEN, saved, KANA_STORAGE_KEY)
        const [score, saved, storageKey] = arguments
        if (!saved) localStorage.removeItem(storageKey)
        const fake = { score, workers: [] }
        window.fakeCam = fake
        navigator.mediaDevices.getUserMedia = async () => {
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
          return stream
        }
        const code = `
          let score = 0
          self.onmessage = ({ data }) => {
            if (data.type === "fake") score = data.score
            if (data.type === "init") self.postMessage({ type: "ready" })
            if (data.type === "frame") {
              data.bitmap.close()
              self.postMessage({ type: "result", seq: data.seq, faceDetected: true, leftScore: score, rightScore: score, face: { x: 0.5, y: 0.5, size: 0.3 } })
            }
          }`
        const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }))
        document.querySelector("[data-controller~='camera-switch']").setAttribute("data-camera-switch-worker-url-value", url)
        const RealWorker = window.Worker
        window.Worker = function (workerUrl, options) {
          const worker = new RealWorker(workerUrl, options)
          fake.workers.push(worker)
          worker.postMessage({ type: "fake", score: fake.score })
          return worker
        }
        fake.set = (value) => {
          fake.score = value
          for (const worker of fake.workers) worker.postMessage({ type: "fake", score: value })
        }
        Object.defineProperty(navigator, "wakeLock", {
          configurable: true, value: { request: async () => ({ release: async () => {} }) }
        })
      JS
    end

    def set_eyes(score)
      page.execute_script("window.fakeCam.set(arguments[0])", score)
    end

    # カメラの欄のボタンを押す。下の固定メニューに隠れないよう、画面の真ん中まで動かしてから押す
    def tap_camera(label)
      button = camera.find_button(label)
      page.scroll_to(button, align: :center)
      button.click
    end

    def sound_check
      tap_camera(scan_t("camera.sound_check"))
      tap_camera(scan_t("camera.sound_yes"))
    end

    def calibrate_eyes
      tap_camera(scan_t("camera.calibration.start"))
      within(camera) do
        expect(page).to have_content(scan_t("camera.calibration.closed"), wait: 10)
        set_eyes(KANA_CLOSED)
        expect(page).to have_content(scan_t("camera.practice.select"), wait: 10)
        set_eyes(KANA_OPEN)
      end
    end

    # 光っているのを見てから 1 秒閉じて開ける（blink_camera_spec と同じ）
    def long_blink_on(selector)
      expect(page).to have_css(selector, wait: 15)
      expect(page).to have_no_css("[data-camera-switch-target='practiceHint']:not([hidden])", wait: 10)
      sleep 0.4
      set_eyes(KANA_CLOSED)
      sleep 1.1
      set_eyes(KANA_OPEN)
    end

    def board_visible?
      page.evaluate_script("!document.querySelector(\"[data-scan-target~='board']\").hidden")
    end

    it "音を確かめて開始 → 調整 → 練習 → スキャン。準備の間は表を隠し、スキャンが始まると表を出して、まばたきで 1 文字入る" do
      open_board_with_camera
      expect(board_visible?).to be(true)
      sound_check
      expect(page).to have_content(scan_t("camera.calibration.intro"), wait: 10)
      # 準備の間は表と「タップ・キーで開始」・その説明を出さない（カメラの欄が表の上に来る）
      expect(board_visible?).to be(false)
      expect(page).to have_no_button(scan_t("start"))

      calibrate_eyes
      long_blink_on("[data-practice-key='practice:item'][data-highlighted]")
      expect(page).to have_content(scan_t("camera.practice.cancel"), wait: 10)
      long_blink_on("[data-practice-key='confirm:no'][data-highlighted]")
      expect(page).to have_content(scan_t("camera.practice.done"), wait: 10)

      tap_camera(scan_t("camera.practice.start_scan"))
      expect(board_visible?).to be(true)
      within(camera) { expect(page).to have_content(t("camera.running_hint")) }
      long_blink_on(highlighted("kana:group:a"))
      expect(page).to have_css(highlighted("kana:char:あ"), wait: 10)
      long_blink_on(highlighted("kana:char:い"))
      expect(page).to have_css("[data-scan-target='draft']", exact_text: "い", wait: 10)
      expect(spoken).to include(t("speech.intro"), "い")
    end

    it "前回の調整（まばたきスキャン画面と同じ物）を使うと、調整を飛ばして練習へ進む。練習は飛ばして始められる" do
      visit kana_board_path
      page.execute_script(<<~JS, KANA_STORAGE_KEY, KANA_CALIBRATION.merge(version: 1, method: "open-closed-3s", modelVersion: "face_landmarker-float16-1@tasks-vision-1.2.3").to_json)
        localStorage.setItem(arguments[0], JSON.stringify({ ...JSON.parse(arguments[1]), savedAt: Date.now() - 60000 }))
      JS
      open_board_with_camera(saved: true)
      sound_check
      tap_camera(scan_t("camera.previous_use"))
      expect(page).to have_content(scan_t("camera.practice.select"), wait: 10)
      tap_camera(scan_t("camera.practice.start_scan"))
      expect(page).to have_css(highlighted("kana:group:ops"), wait: 10)
      expect(board_visible?).to be(true)
    end
  end

  describe "iPad 横（1194×834）" do
    # 同じブラウザを使い回すので、driven_by の screen_size では大きさが変わらない。窓の大きさを変え、終わったら戻す
    def with_window_size(width, height)
      window = page.current_window
      size = window.size
      window.resize_to(width, height)
      yield
    ensure
      window&.resize_to(*size) if size
    end

    # 光った所が見えるようにページが動いても、介助者の帯（開始・停止・項目の読み上げ・文を消す）は上に残り、
    # 上の帯（ヘッダー）の下に入らない。光った所も帯の下に隠れない
    it "スキャン中にページが動いても、「停止」は押せる所にあり、光った行は帯の下に隠れない" do
      with_window_size(1194, 834) { check_stop_button }
    end

    def check_stop_button
      visit kana_board_path
      prepare_page
      click_button scan_t("start")
      expect(page).to have_css(highlighted("kana:group:sa"), wait: 15)
      # 光った行が見えるよう、ページが下へ動いている（動かない大きさでは、このテストは何も確かめない）
      page.document.synchronize(5, errors: [ Capybara::ExpectationNotMet ]) do
        raise Capybara::ExpectationNotMet, "ページが動くのを待っている" unless page.evaluate_script("window.scrollY") > 0
      end

      covered = page.evaluate_script(<<~JS)
        (() => {
          const stop = document.querySelector("[data-scan-target='stopButton']").getBoundingClientRect()
          const hit = document.elementFromPoint(stop.left + stop.width / 2, stop.top + stop.height / 2)
          const lit = document.querySelector("[data-highlighted]").getBoundingClientRect()
          const band = document.querySelector("[data-kana-band]").getBoundingClientRect()
          return { stopHit: Boolean(hit?.closest("[data-scan-target='stopButton']")), litTop: lit.top, bandBottom: band.bottom }
        })()
      JS
      expect(covered["stopHit"]).to be(true)
      expect(covered["litTop"]).to be >= covered["bandBottom"]

      click_button scan_t("stop")
      expect(page).to have_button(scan_t("start"))
    end
  end
end
