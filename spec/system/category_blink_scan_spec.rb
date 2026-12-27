require 'rails_helper'
require 'support/chrome_reset_fallback'

# カテゴリから選ぶまばたきスキャン画面（カテゴリ → 項目の 2 段）を、本物のブラウザ（ヘッドレス Chrome）で通す。
# 段が変わってもページを移らないこと（音・声・カメラを続けたままにする）を、ページに置いた印が残っていることで確かめる。
# 押し方・時間の短くし方は blink_scan_spec.rb と同じ（光り始めてすぐの時だけ押す）。
RSpec.describe "カテゴリから選ぶまばたきスキャン画面", type: :system do
  # 合図の音・読み上げを、テストを動かしている Mac から出さない（Chrome を必ず消音で起動し、声は偽物にする）
  before do
    driven_by(:selenium, using: :headless_chrome) { |options| options.add_argument("--mute-audio") }
  end

  CATEGORY_FAST_SETTINGS = { stepMs: 1200, refractoryMs: 150, doneMs: 1000 }.freeze
  CATEGORY_CAMERA_SETTINGS = { stepMs: 1200, refractoryMs: 300, doneMs: 2000 }.freeze
  CATEGORY_FRESH_MS = 400
  CATEGORY_OPEN_SCORE = 0.05
  CATEGORY_CLOSED_SCORE = 0.9
  CATEGORY_CALIBRATION = { eye: "both", open: 0.05, closed: 0.9, closeThreshold: 0.6, openThreshold: 0.25 }.freeze

  let!(:body) { create(:message_category, user: nil, name: "からだ", kana: "からだ", position: 1) }
  let!(:drink) { create(:message_category, user: nil, name: "のみもの", kana: "のみもの", position: 2) }
  let!(:pain) { create(:flow_item, message_category: body, user: nil, name: "いたい", kana: "いたい", position: 1) }
  let!(:hard) { create(:flow_item, message_category: body, user: nil, name: "くるしい", kana: "くるしい", position: 2) }
  let!(:tea) { create(:flow_item, message_category: drink, user: nil, name: "おちゃ", kana: "おちゃ", position: 1) }

  def t(key, **options)
    I18n.t("blink_scans.show.#{key}", **options)
  end

  def category_key(category)
    "category:#{category.key}"
  end

  def back_key(category)
    "scan:back:#{category.key}"
  end

  def highlighted(key)
    "[data-key='#{key}'][data-highlighted]"
  end

  # 声は偽物（読んだ文を控え、100ms で読み終わる。auto_end: false なら end_speech まで読み終わらない）
  def prepare_page(settings)
    page.execute_script(<<~JS, settings.to_json)
      document.querySelector("[data-controller~='scan']").setAttribute("data-scan-settings-value", arguments[0])
      window.spoken = []
      window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text } }
      let current = null
      speechSynthesis.getVoices = () => [{ lang: "ja-JP", name: "Kyoko", localService: true }]
      speechSynthesis.resume = () => {}
      speechSynthesis.cancel = () => { current = null }
      window.autoEndSpeech = true
      window.endSpeech = () => { const utterance = current; current = null; utterance?.onend?.({}) }
      speechSynthesis.speak = (utterance) => {
        window.spoken.push(utterance.text)
        current = utterance
        if (window.autoEndSpeech) setTimeout(() => { if (current === utterance) window.endSpeech() }, 100)
      }
      // ページを移っていないことの印（ページを読み込み直すと消える）
      window.stayedOnPage = true
    JS
    watch_highlights
  end

  def open_scan(settings = CATEGORY_FAST_SETTINGS)
    visit blink_scan_message_categories_path
    prepare_page(settings)
  end

  def start_scan(settings = CATEGORY_FAST_SETTINGS)
    open_scan(settings)
    click_button t("start")
  end

  def watch_highlights
    page.execute_script(<<~JS)
      const scan = document.querySelector("[data-controller~='scan']")
      window.scanWatch = {
        since: {},
        lit: [],
        fresh(key, limit) {
          const lit = [...scan.querySelectorAll("[data-highlighted]")].some((element) => element.dataset.key === key)
          return lit && performance.now() - this.since[key] < limit
        }
      }
      new MutationObserver((changes) => {
        for (const { target } of changes) {
          if (!target.hasAttribute("data-highlighted")) continue
          window.scanWatch.since[target.dataset.key] = performance.now()
          window.scanWatch.lit.push(target.dataset.key)
        }
      }).observe(scan, { attributes: true, attributeFilter: ["data-highlighted"], subtree: true })
    JS
  end

  def lit_keys
    page.evaluate_script("window.scanWatch.lit")
  end

  def spoken_texts
    page.evaluate_script("window.spoken")
  end

  def stayed_on_page?
    page.evaluate_script("window.stayedOnPage === true")
  end

  def press(key = :space)
    page.driver.browser.action.send_keys(key).perform
  end

  def wait_for_fresh_highlight(key)
    page.document.synchronize(20, errors: [ Capybara::ExpectationNotMet ]) do
      fresh = page.evaluate_script("window.scanWatch.fresh(arguments[0], arguments[1])", key, CATEGORY_FRESH_MS)
      raise Capybara::ExpectationNotMet, "#{key} が光り始めるのを待っている" unless fresh
    end
  end

  def select_when_highlighted(key, with: :space)
    wait_for_fresh_highlight(key)
    press(with)
  end

  # 段が変わった直後の先頭など、決めた直後に光り始めた物を選ぶ時。決めた直後の安定待ち（150ms）が明けてから押す
  def select_after_refractory(key, with: :space)
    wait_for_fresh_highlight(key)
    sleep 0.2
    press(with)
  end

  # 光っている段（パネル）に見えている物の key
  def visible_keys
    page.evaluate_script(<<~JS)
      [...document.querySelectorAll("[data-scan-target~='highlightable']")]
        .filter((element) => element.closest("[hidden]") === null && element.dataset.key.startsWith("confirm:") === false)
        .map((element) => element.dataset.key)
    JS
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

  def log_in(user)
    visit new_user_session_path
    fill_in "user[email]", with: user.email
    fill_in "user[password]", with: "password123"
    click_button "ログイン", exact: true
    expect(page).to have_current_path(message_categories_path)
  end

  it "カテゴリ一覧の「まばたきで選ぶ」から入り、カテゴリ → 項目の順に選んで伝える。段が変わってもページを移らず、伝えたあとはカテゴリの先頭に戻る" do
    visit message_categories_path
    click_link I18n.t("message_categories.index.blink_scan")
    expect(page).to have_current_path(blink_scan_message_categories_path)
    prepare_page(CATEGORY_FAST_SETTINGS)
    click_button t("start")

    # はじめはカテゴリと「休止」だけが見えて光る
    expect(page).to have_css(highlighted(category_key(body)))
    expect(visible_keys).to eq([ category_key(body), category_key(drink), "scan:pause" ])

    select_when_highlighted(category_key(body))
    # 確認なしで、からだの項目の段へ。見えるのはからだの項目・「カテゴリへ戻る」・「休止」だけ
    expect(page).to have_css(highlighted(pain.key), wait: 5)
    expect(page).to have_no_content(t("confirm_question_html", name: "からだ"), wait: 0)
    expect(visible_keys).to eq([ pain.key, hard.key, back_key(body), "scan:pause:#{body.key}" ])

    select_when_highlighted(hard.key)
    expect(page).to have_content(t("confirm_question_html", name: "くるしい"))
    select_when_highlighted("confirm:yes")
    expect(page).to have_content(t("done_html", name: "くるしい"), wait: 10)
    expect(spoken_texts).to include(t("speech.saved", name: "くるしい"))

    # 伝えたあとは、カテゴリの段の先頭へ戻る
    expect(page).to have_css(highlighted(category_key(body)), wait: 10)
    expect(visible_keys).to eq([ category_key(body), category_key(drink), "scan:pause" ])
    expect(stayed_on_page?).to be(true)
    expect(MessageLog.count).to eq(0)
  end

  it "ログイン中: 選んだ項目が 1 件だけ記録される（カテゴリを選んだことは記録しない）" do
    user = create(:user, email: "hanako@example.com", password: "password123")
    log_in(user)
    start_scan

    select_when_highlighted(category_key(drink))
    select_after_refractory(tea.key, with: :enter)
    select_when_highlighted("confirm:yes", with: :enter)
    expect(page).to have_content(t("done_html", name: "おちゃ"), wait: 10)
    expect(user.message_logs.sole).to have_attributes(flow_item_id: tea.id, flow_item_name: "おちゃ", message_category_name: "のみもの")
  end

  it "「カテゴリへ戻る」を選ぶと、確認なしでカテゴリの先頭に戻り、別のカテゴリを選び直せる" do
    start_scan

    select_when_highlighted(category_key(body))
    select_when_highlighted(back_key(body))
    expect(page).to have_css(highlighted(category_key(body)), wait: 5)
    expect(page).to have_no_content(t("confirm_question_html", name: t("back_to_categories")), wait: 0)

    select_when_highlighted(category_key(drink))
    expect(page).to have_css(highlighted(tea.key), wait: 5)
    expect(visible_keys).to eq([ tea.key, back_key(drink), "scan:pause:#{drink.key}" ])
    expect(stayed_on_page?).to be(true)
  end

  it "タップでもカテゴリを選べる" do
    start_scan
    wait_for_fresh_highlight(category_key(body))
    find("[data-key='#{category_key(body)}']").click
    expect(page).to have_css(highlighted(pain.key), wait: 5)
  end

  it "光ったカテゴリの名前も読み、読み終わるまで次のカテゴリへ進まない。「項目の読み上げ」を切にすると読まない" do
    open_scan
    page.execute_script("window.autoEndSpeech = false")
    click_button t("start")
    expect(page).to have_css(highlighted(category_key(body)))
    expect(spoken_texts).to eq([ "からだ" ])
    # 読み終わるまでは「からだ」のまま（今までなら 1.8 秒で次へ移る）
    sleep 2.2
    expect(page).to have_css(highlighted(category_key(body)), wait: 0)
    page.execute_script("window.endSpeech()")
    expect(page).to have_css(highlighted(category_key(drink)), wait: 5)
    expect(spoken_texts).to eq([ "からだ", "のみもの" ])

    page.execute_script("window.endSpeech(); window.autoEndSpeech = true")
    click_button t("item_speech.label")
    expect(page).to have_css(highlighted(category_key(body)), wait: 10)
    expect(spoken_texts).to eq([ "からだ", "のみもの" ])
  end

  it "項目の段で画面が隠れて戻ると、カテゴリの段の先頭からやり直す" do
    start_scan
    select_when_highlighted(category_key(body))
    expect(page).to have_css(highlighted(pain.key), wait: 5)

    hide_page
    expect(page).to have_no_css("[data-highlighted]")
    show_page
    expect(page).to have_css(highlighted(category_key(body)), wait: 5)
    expect(visible_keys).to eq([ category_key(body), category_key(drink), "scan:pause" ])
  end

  it "項目の段で「休止」を選ぶと休止になり、再開すると項目の段の先頭から" do
    start_scan
    select_when_highlighted(category_key(drink))
    select_when_highlighted("scan:pause:#{drink.key}")
    expect(page).to have_content(t("paused"))
    sleep 0.2
    press
    expect(page).to have_css(highlighted(tea.key), wait: 5)
  end

  describe "カメラ中（偽の推論）" do
    # blink_scan_spec.rb の偽のカメラと同じ: 本物と同じイベント（camera-switch:status / frame・scan:tag）だけでやりとりする
    def install_fake_camera
      page.execute_script(<<~JS, CATEGORY_CALIBRATION, CATEGORY_OPEN_SCORE)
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

    def camera_eyes(score)
      page.execute_script("window.fakeCamera.score = arguments[0]", score)
    end

    def start_camera_scan
      open_scan(CATEGORY_CAMERA_SETTINGS)
      install_fake_camera
      page.execute_script("window.fakeCamera.status('running'); window.fakeCamera.shoot()")
      click_button t("start")
    end

    # 光り始めたらすぐ目を閉じ、1 秒閉じて開ける（長いまばたき）
    def long_blink_on(key)
      wait_for_fresh_highlight(key)
      camera_eyes(CATEGORY_CLOSED_SCORE)
      sleep 1.0
      camera_eyes(CATEGORY_OPEN_SCORE)
    end

    # 2 番目の「のみもの」で選ぶ（時計が動いた＝開眼を確かめ済みになってから閉じる。先頭は開始の直後で、まだ準備中のことがある）
    it "長いまばたきでカテゴリ → 項目と選べ、カテゴリを選んだ直後にまた閉じたままの目は、項目の決定にも、項目を進めることにもならない" do
      start_camera_scan

      long_blink_on(category_key(drink))
      expect(page).to have_css(highlighted(tea.key), wait: 5)
      # すぐまた閉じて 3 秒閉じたまま: 「おちゃ」のまま進まず、確認にも入らない
      camera_eyes(CATEGORY_CLOSED_SCORE)
      sleep 3
      expect(page).to have_css(highlighted(tea.key), wait: 0)
      expect(page).to have_no_content(t("confirm_question_html", name: "おちゃ"), wait: 0)
      expect(lit_keys).not_to include(back_key(drink))
      camera_eyes(CATEGORY_OPEN_SCORE)

      # 開けると「おちゃ」の残りから続く。次の周で「おちゃ」を長いまばたきで選んで伝える
      expect(page).to have_css(highlighted(back_key(drink)), wait: 5)
      long_blink_on(tea.key)
      expect(page).to have_content(t("confirm_question_html", name: "おちゃ"), wait: 5)
      long_blink_on("confirm:yes")
      expect(page).to have_content(t("done_html", name: "おちゃ"), wait: 10)
      expect(page).to have_css(highlighted(category_key(body)), wait: 10)
      expect(stayed_on_page?).to be(true)
    end

    it "始めに、はじめにカテゴリが光ることを読む（カメラ欄の案内も同じ）" do
      start_camera_scan
      expect(page).to have_css(highlighted(category_key(body)), wait: 5)
      expect(spoken_texts.first).to eq(t("speech.categories_intro"))
      expect(spoken_texts).not_to include(t("speech.intro"))
    end

    # まばたきでカテゴリが決まった瞬間に、介助者のキー（タップ）が少し遅れて届いても、項目の段の先頭を選ばない
    it "まばたきでカテゴリが決まった直後（安定待ちの間）のキーは、項目の段の決定にならない" do
      start_camera_scan

      wait_for_fresh_highlight(category_key(drink))
      # 項目の段の先頭が光ったら、その場で（まばたき側の安定待ちの間に）キーを 1 回押す
      page.execute_script(<<~JS, highlighted(tea.key))
        const selector = arguments[0]
        const watch = setInterval(() => {
          if (!document.querySelector(selector)) return
          clearInterval(watch)
          window.pressedAt = performance.now()
          document.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }))
        }, 5)
        window.fakeCamera.score = 0.9
        setTimeout(() => { window.fakeCamera.score = 0.05 }, 1000)
      JS
      expect(page).to have_css(highlighted(back_key(drink)), wait: 10)
      expect(page.evaluate_script("window.pressedAt")).to be_a(Numeric)
      # 確認に入っていれば「いいえ」が光っている（確認が時間切れで戻ったあとでも、光った記録は残る）
      expect(lit_keys).not_to include("confirm:no", "confirm:yes")
      expect(MessageLog.count).to eq(0)
    end

    it "長いまばたきで「カテゴリへ戻る」を選べる（確認は出ない）" do
      start_camera_scan

      long_blink_on(category_key(drink))
      expect(page).to have_css(highlighted(tea.key), wait: 5)
      long_blink_on(back_key(drink))
      expect(page).to have_css(highlighted(category_key(body)), wait: 5)
      expect(page).to have_no_content(t("confirm_question_html", name: t("back_to_categories")), wait: 0)
      expect(stayed_on_page?).to be(true)
    end
  end
end
