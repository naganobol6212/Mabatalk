require 'rails_helper'
require 'support/chrome_reset_fallback'

# 文字盤（あいうえお表）の画面の並び。上に残す帯（介助者のボタン・待ちの知らせ・伝えたいこと）が、
# ページが動いても上の帯（ヘッダー）の真下に残り、光った物・確認の問い・休止の知らせを隠さないこと。
# 見える所の大きさは CDP（Emulation.setDeviceMetricsOverride）で決める（窓の大きさより正確。終わったら戻す）。
# 文の長さを変えるテストは、始める前の作りかけの文を差し替える（キーで 40 文字入れるのは長すぎるので）
RSpec.describe "文字盤（あいうえお表）の帯と、光った所の見え方", type: :system do
  # 合図の音・読み上げを、テストを動かしている Mac から出さない（Chrome を必ず消音で起動する）
  before do
    driven_by(:selenium, using: :headless_chrome) { |options| options.add_argument("--mute-audio") }
  end

  after { page.driver.browser.execute_cdp("Emulation.clearDeviceMetricsOverride") }

  # 1 つ 800ms（先頭は 1200ms）、安定待ち 150ms
  LAYOUT_SETTINGS = { stepMs: 800, refractoryMs: 150, doneMs: 1000 }.freeze
  # 光り始めてから、この間に押す（段が変わった直後の待ちが明けてから、次へ移る前）
  LAYOUT_PRESS_WINDOW_MS = [ 250, 450 ].freeze
  LAYOUT_CALIBRATION = { eye: "both", open: 0.05, closed: 0.9, closeThreshold: 0.6, openThreshold: 0.25 }.freeze
  HEADER_HEIGHT = 64

  def scan_t(key, **options)
    I18n.t("blink_scans.show.#{key}", **options)
  end

  def viewport(width, height)
    page.driver.browser.execute_cdp("Emulation.setDeviceMetricsOverride", width: width, height: height, deviceScaleFactor: 1, mobile: false)
  end

  # 画面を開き、時間を短くし、声を偽物にする。camera: true なら、イベントだけの偽物のカメラ（顔の有無を変えられる）も付ける。
  # 光った物が帯・下のメニューに隠れたら、window.hiddenLit に控える（光ってページが動き終わったあとに測る）
  def open_board(camera: false)
    visit kana_board_path
    # まばたきの設定は、決まった範囲を外れると作れない（カメラの時は今のカメラの spec と同じ値）
    settings = camera ? { stepMs: 1000, refractoryMs: 300, doneMs: 2000 } : LAYOUT_SETTINGS
    page.execute_script(<<~JS, settings.to_json, camera, LAYOUT_CALIBRATION)
      const [settings, camera, calibration] = arguments
      document.querySelector("[data-controller~='scan']").setAttribute("data-scan-settings-value", settings)
      window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text } }
      speechSynthesis.getVoices = () => [{ lang: "ja-JP", name: "Kyoko", localService: true }]
      speechSynthesis.resume = () => {}
      speechSynthesis.cancel = () => {}
      Object.defineProperty(speechSynthesis, "speaking", { configurable: true, get: () => false })
      Object.defineProperty(speechSynthesis, "pending", { configurable: true, get: () => false })
      speechSynthesis.speak = (utterance) => { setTimeout(() => utterance.onend?.({}), 10) }

      // 帯の下端と下のメニューの上端のあいだに、すっかり入っているか
      window.layout = {
        band: () => document.querySelector("[data-kana-band]").getBoundingClientRect(),
        menuTop: () => document.querySelector("nav.fixed").getBoundingClientRect().top,
        clear(element) {
          const r = element.getBoundingClientRect()
          return r.top >= this.band().bottom - 0.5 && r.bottom <= this.menuTop() + 0.5
        },
        describe(element) {
          const r = element.getBoundingClientRect()
          return `${element.dataset.key ?? element.dataset.screens ?? element.dataset.scanTarget} top=${Math.round(r.top)} bottom=${Math.round(r.bottom)} band=${Math.round(this.band().bottom)} menu=${Math.round(this.menuTop())}`
        }
      }
      window.litSince = {}
      window.hiddenLit = []
      window.litKeys = []
      new MutationObserver((changes) => {
        for (const { target } of changes) {
          if (!target.hasAttribute("data-highlighted")) continue
          window.litSince[target.dataset.key] = performance.now()
          window.litKeys.push(target.dataset.key)
          setTimeout(() => {
            if (target.hasAttribute("data-highlighted") && !window.layout.clear(target)) window.hiddenLit.push(window.layout.describe(target))
          }, 120)
        }
      }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["data-highlighted"] })

      if (camera) {
        const fake = {
          score: 0.05, face: true, tag: null, seq: 0,
          status(status) { document.dispatchEvent(new CustomEvent("camera-switch:status", { detail: { status, calibration } })) },
          shoot() {
            const frame = { ...fake.tag, capturedAt: performance.now(), seq: fake.seq++, faceDetected: fake.face,
                            leftScore: fake.score, rightScore: fake.score, face: fake.face ? { x: 0.5, y: 0.5, size: 0.3 } : null }
            document.dispatchEvent(new CustomEvent("camera-switch:frame", { detail: { frame } }))
            setTimeout(fake.shoot, 33)
          }
        }
        document.addEventListener("scan:tag", (event) => { fake.tag = event.detail })
        window.fakeCamera = fake
        fake.status("running")
        fake.shoot()
      }
    JS
  end

  # 作りかけの文を差し替える（止めてから入れ、始め直す時に使われる）
  def set_draft(text)
    page.execute_script(<<~JS, text)
      const scan = window.Stimulus.getControllerForElementAndIdentifier(document.querySelector("[data-controller~='scan']"), "scan")
      if (!scan.session) scan.prepare()
      scan.apply({ type: "stop" })
      scan.session = { ...scan.session, draft: arguments[0] }
      scan.rendered = null
      scan.render()
    JS
  end

  def start_board(text = "")
    set_draft(text)
    click_button scan_t("start")
  end

  def press
    page.driver.browser.action.send_keys(:space).perform
  end

  def select_when_highlighted(key)
    page.document.synchronize(40, errors: [ Capybara::ExpectationNotMet ]) do
      ready = page.evaluate_script(<<~JS, key, *LAYOUT_PRESS_WINDOW_MS)
        (() => {
          const [key, from, to] = arguments
          const lit = document.querySelector(`[data-key="${key}"][data-highlighted]`)
          const elapsed = performance.now() - (window.litSince[key] ?? Infinity)
          return Boolean(lit) && elapsed >= from && elapsed <= to
        })()
      JS
      raise Capybara::ExpectationNotMet, "#{key} が光って押せる時を待っている" unless ready
    end
    press
  end

  def highlighted(key)
    "[data-key='#{key}'][data-highlighted]"
  end

  def band_height
    page.evaluate_script("window.layout.band().height")
  end

  def clear?(selector)
    page.evaluate_script("window.layout.clear(document.querySelector(arguments[0]))", selector)
  end

  def describe_element(selector)
    page.evaluate_script("window.layout.describe(document.querySelector(arguments[0]))", selector)
  end

  def expect_clear(selector)
    sleep 0.15
    expect(clear?(selector)).to be(true), "#{selector} が帯か下のメニューに隠れている: #{describe_element(selector)}"
  end

  def expect_no_hidden_lit
    sleep 0.2
    expect(page.evaluate_script("window.hiddenLit")).to eq([])
  end

  # ---- 帯そのもの ----

  it "ページが下まで動いても、帯は上の帯（ヘッダー）の真下に残り、「停止」と伝えたいことの上に何も重ならない" do
    viewport(1194, 770)
    open_board
    start_board
    # 行を選び、文字の段の最後（「もどる」）まで進める（ページがいちばん下の方まで動く。ほかの行は薄くなる）
    select_when_highlighted("kana:group:a")
    expect(page).to have_css(highlighted("kana:back"), wait: 20)
    sleep 0.15
    result = page.evaluate_script(<<~JS)
      (() => {
        const band = window.layout.band()
        const hit = (selector) => {
          const r = document.querySelector(selector).getBoundingClientRect()
          const element = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
          return Boolean(element?.closest(selector))
        }
        // 帯の下の端の近く（伝えたいことの白い枠の下端）。ページが動くと、その裏には薄くした「操作」の行などが来る。
        // 帯が上に重ならない（z-20 が無い）と、そちらが前に出る
        const box = document.querySelector("[data-scan-target='draft']").parentElement.getBoundingClientRect()
        const edge = document.elementFromPoint(box.left + box.width / 2, box.bottom - 3)
        return { scrollY: scrollY, bandTop: band.top, stopTop: document.querySelector("[data-scan-target='stopButton']").getBoundingClientRect().top,
                 stopHit: hit("[data-scan-target='stopButton']"), draftHit: hit("[data-scan-target='draft']"),
                 edgeInBand: Boolean(edge?.closest("[data-kana-band]")), underEdge: document.elementsFromPoint(box.left + box.width / 2, box.bottom - 3).some((element) => element.closest("[data-scan-target~='kanaGroup']")) }
      })()
    JS
    # 帯を上に残さないと、帯の上端はヘッダーより上へ流れる（ページがこれだけ動いていれば分かる）
    expect(result["scrollY"]).to be > 40
    expect(result["bandTop"]).to be_within(1).of(HEADER_HEIGHT)
    expect(result["stopTop"]).to be >= HEADER_HEIGHT
    expect(result["stopHit"]).to be(true)
    expect(result["draftHit"]).to be(true)
    expect(result["underEdge"]).to be(true), "帯の下端の裏に表が来ていない（このテストは重なりを確かめられない）"
    expect(result["edgeInBand"]).to be(true)

    click_button scan_t("stop")
    expect(page).to have_button(scan_t("start"))
  end

  it "ページが動いたあとに出る待ちの理由（顔が見えません）と「音が鳴らせない」知らせは、帯の中に出て、帯の高さは変わらない" do
    viewport(1024, 700)
    open_board(camera: true)
    before_height = band_height
    click_button scan_t("start")
    expect(page).to have_css(highlighted("kana:group:ta"), wait: 30)
    expect(page.evaluate_script("scrollY")).to be > 0

    page.execute_script("window.fakeCamera.face = false")
    expect(page).to have_css("[data-scan-target='waitReason']:not([hidden])", wait: 15)
    sleep 0.3
    inside = <<~JS
      (() => {
        const element = document.querySelector(arguments[0])
        const r = element.getBoundingClientRect()
        const band = window.layout.band()
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
        return r.top >= band.top - 0.5 && r.bottom <= band.bottom + 0.5 && Boolean(hit?.closest(arguments[0]))
      })()
    JS
    expect(page.evaluate_script(inside, "[data-scan-target='waitReason']:not([hidden])")).to be(true)
    expect(band_height).to be_within(0.5).of(before_height)

    page.execute_script("document.querySelector(\"[data-controller~='sound-notice']\").hidden = false")
    expect(page.evaluate_script(inside, "[data-controller~='sound-notice']")).to be(true)
    expect(band_height).to be_within(0.5).of(before_height)
  end

  # ---- 文の長さ ----

  [ [ 1194, 770 ], [ 1024, 700 ] ].each do |width, height|
    it "iPad 横 #{width}×#{height}: 帯の高さは文の長さで変わらず、40 文字まで全部が帯の中で読める（「これ以上は入りません」が出ても同じ）" do
      viewport(width, height)
      open_board
      heights = [ "", "あ" * 20, "あ" * 39, "あ" * 40 ].map do |text|
        start_board(text)
        expect(page).to have_css("[data-scan-target='draft']", exact_text: text)
        band_height
      end
      expect(page).to have_css("[data-scan-target='fullNote']", visible: :visible)
      expect(heights.uniq.size).to eq(1), "帯の高さ: #{heights.inspect}"
      overflow = page.evaluate_script(<<~JS)
        (() => {
          const draft = document.querySelector("[data-scan-target='draft']")
          return { scroll: draft.scrollHeight, client: draft.clientHeight, lines: Math.round(draft.getBoundingClientRect().height / parseFloat(getComputedStyle(draft).lineHeight)) }
        })()
      JS
      expect(overflow["scroll"]).to be <= overflow["client"] + 1
      expect(overflow["lines"]).to be <= 2
    end
  end

  { [ 1194, 770 ] => [ 40 ], [ 1024, 700 ] => [ 20, 40 ] }.each do |(width, height), lengths|
    lengths.each do |length|
      it "iPad 横 #{width}×#{height}・文 #{length} 文字: 光った行・文字・「もどる」・確認の問い・休止の知らせが、帯にも下のメニューにも隠れない" do
        viewport(width, height)
        open_board
        start_board("あ" * length)

        # 行の段をひと回り見る（40 文字では「操作」と「記号」だけが光る）
        expect(page).to have_css(highlighted("kana:group:symbols"), wait: 30)
        # 操作 → 中をひと回り（「もどる」まで）→ 伝える → 確認の問い
        select_when_highlighted("kana:group:ops")
        expect(page).to have_css(highlighted("kana:back"), wait: 30)
        select_when_highlighted("kana:op:send")
        expect(page).to have_css("[data-scan-target='pendingQuestion'][data-key='kana:op:send']", visible: :visible)
        expect_clear("[data-scan-target='pendingQuestion'][data-key='kana:op:send']")
        # 「いいえ」で戻り、全部消す の確認の問い
        select_when_highlighted("confirm:no")
        select_when_highlighted("kana:group:ops")
        select_when_highlighted("kana:op:clear")
        expect(page).to have_css("[data-scan-target='pendingQuestion'][data-key='kana:op:clear']", visible: :visible)
        expect_clear("[data-scan-target='pendingQuestion'][data-key='kana:op:clear']")
        select_when_highlighted("confirm:no")
        # 休止の知らせ
        select_when_highlighted("kana:group:ops")
        select_when_highlighted("kana:op:pause")
        expect(page).to have_css("[data-scan-target='panel'][data-screens='paused']", visible: :visible)
        expect_clear("[data-scan-target='panel'][data-screens='paused']")

        expect(page.evaluate_script("window.litKeys")).to include("kana:group:ops", "kana:back", "confirm:no")
        expect_no_hidden_lit
      end
    end
  end

  it "iPad 横 1024×700・文 20 文字: 五十音の行と、その文字も隠れない" do
    viewport(1024, 700)
    open_board
    start_board("あ" * 20)
    select_when_highlighted("kana:group:wa")
    expect(page).to have_css(highlighted("kana:back"), wait: 30)
    expect(page.evaluate_script("window.litKeys")).to include("kana:group:a", "kana:group:wa", "kana:char:わ", "kana:char:ー")
    expect_no_hidden_lit
  end

  it "iPad 縦 834×1120・文 40 文字: 表の下の「音を確かめて開始」まで下げてから始めても、光った行は帯に隠れない" do
    viewport(834, 1120)
    open_board
    set_draft("あ" * 40)
    page.scroll_to(find_button(scan_t("camera.sound_check")), align: :center)
    expect(page.evaluate_script("scrollY")).to be > 0
    click_button scan_t("start")
    expect(page).to have_css(highlighted("kana:group:symbols"), wait: 30)
    select_when_highlighted("kana:group:ops")
    expect(page).to have_css(highlighted("kana:back"), wait: 30)
    expect(page.evaluate_script("window.litKeys")).to include("kana:group:ops", "kana:op:send")
    expect_no_hidden_lit
  end

  it "スマホの幅（390）では、帯を上に残さない（帯だけで画面の大半を使うので、ページと一緒に流す）" do
    viewport(390, 750)
    open_board
    page.execute_script("window.scrollTo(0, 400)")
    sleep 0.1
    expect(page.evaluate_script("window.layout.band().bottom")).to be < HEADER_HEIGHT
  end
end
