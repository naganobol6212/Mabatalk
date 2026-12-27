require 'rails_helper'
require 'support/chrome_reset_fallback'

# 文字盤（あいうえお表）の画面を、本物のブラウザ（ヘッドレス Chrome）で通す。入力はキー（光っている時に Space を押すと
# 「長いまばたき 1 回」と同じ）。時間は data-scan-settings-value で短くし、表示の切り替わりは待つ（sleep に頼らない）。
# 押すのは「光り始めて少したってから、まだ十分残っている時」だけにする（段が変わった直後は、受付中を 1 回見るまで選ばないため）
RSpec.describe "文字盤（あいうえお表）で文を作って伝える", type: :system do
  # 合図の音・読み上げを、テストを動かしている Mac から出さない（Chrome を必ず消音で起動する）
  before do
    driven_by(:selenium, using: :headless_chrome) { |options| options.add_argument("--mute-audio") }
  end

  # 1 つ 800ms（先頭は 1.5 倍の 1200ms）、安定待ち 150ms、完了表示 1000ms
  KANA_FAST_SETTINGS = { stepMs: 800, refractoryMs: 150, doneMs: 1000 }.freeze
  # 光り始めてから、この間に押す（前は安定待ち・段が変わった直後の待ちが明けるまで、後ろは次へ移るまでのゆとり）
  PRESS_WINDOW_MS = [ 250, 450 ].freeze

  def t(key, **options)
    I18n.t("kana_boards.show.#{key}", **options)
  end

  def log_in(user)
    visit new_user_session_path
    fill_in "user[email]", with: user.email
    fill_in "user[password]", with: "password123"
    click_button "ログイン", exact: true
    expect(page).to have_current_path(message_categories_path)
  end

  # 画面を開き、時間を短くし、声を偽物にする（本物の声を Mac から出さない）。読んだ文は window.spoken に控える
  def open_board
    visit kana_board_path
    page.execute_script(<<~JS, KANA_FAST_SETTINGS.to_json)
      document.querySelector("[data-controller~='scan']").setAttribute("data-scan-settings-value", arguments[0])
      window.spoken = []
      window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text } }
      let current = null
      Object.defineProperty(speechSynthesis, "speaking", { configurable: true, get: () => current !== null })
      Object.defineProperty(speechSynthesis, "pending", { configurable: true, get: () => false })
      speechSynthesis.resume = () => {}
      speechSynthesis.getVoices = () => [{ lang: "ja-JP", name: "Kyoko", localService: true }]
      speechSynthesis.cancel = () => {
        const utterance = current
        current = null
        utterance?.onerror?.({ error: "interrupted" })
      }
      speechSynthesis.speak = (utterance) => {
        window.spoken.push(utterance.text)
        current = utterance
        setTimeout(() => { if (current === utterance) { current = null; utterance.onend?.({}) } }, 50)
      }
      // 光り始めた時刻を控える
      window.litSince = {}
      new MutationObserver((changes) => {
        for (const { target } of changes) {
          if (target.hasAttribute("data-highlighted")) window.litSince[target.dataset.key] = performance.now()
        }
      }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["data-highlighted"] })
      // サーバーへ送った文字盤の記録を控える
      window.kanaRequests = 0
      const realFetch = window.fetch
      window.fetch = (url, options) => {
        if (String(url).includes("/kana_messages")) window.kanaRequests++
        return realFetch(url, options)
      }
    JS
  end

  def start_board
    open_board
    click_button I18n.t("blink_scans.show.start")
  end

  def press
    page.driver.browser.action.send_keys(:space).perform
  end

  # その物が光っていて、光り始めてから押してよい間（PRESS_WINDOW_MS）になるまで待って押す
  def select_when_highlighted(key)
    page.document.synchronize(40, errors: [ Capybara::ExpectationNotMet ]) do
      ready = page.evaluate_script(<<~JS, key, *PRESS_WINDOW_MS)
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

  def type(group, cell)
    select_when_highlighted("kana:group:#{group}")
    select_when_highlighted(cell)
  end

  def draft
    find("[data-scan-target='draft']").text
  end

  def spoken
    page.evaluate_script("window.spoken")
  end

  def type_mizu
    type("ma", "kana:char:み")
    expect(page).to have_css("[data-scan-target='draft']", text: "み")
    type("sa", "kana:char:す")
    type("symbols", "kana:mark:dakuten")
    expect(page).to have_css("[data-scan-target='draft']", exact_text: "みず")
  end

  let(:user) { create(:user, password: "password123") }

  it "キーだけで「みず」を入れて伝えると、履歴に文字盤の記録として残る" do
    log_in(user)
    start_board
    type_mizu
    type("ops", "kana:op:send")
    expect(page).to have_content(I18n.t("blink_scans.show.confirm_question_html", name: "みず"))
    select_when_highlighted("confirm:yes")

    expect(page).to have_content(I18n.t("blink_scans.show.done_html", name: "みず"), wait: 10)
    expect(user.message_logs.sole).to have_attributes(kind: "kana", flow_item_name: "みず")
    # 完了表示のあとは、空の文で 1 段目の先頭から
    expect(page).to have_css("[data-key='kana:group:ops'][data-highlighted]", wait: 10)
    expect(draft).to eq("")
    expect(spoken).to include(I18n.t("blink_scans.show.speech.saved", name: "みず"))
  end

  it "1 文字消すで最後の文字が消え、「〇 を消しました」と読む" do
    start_board
    type_mizu
    type("ops", "kana:op:delete")
    expect(page).to have_css("[data-scan-target='draft']", exact_text: "み")
    expect(spoken).to include(t("speech.deleted", char: "ず"))
  end

  it "行を選んだあと「もどる」で、何も入れずに行の選び直しに戻る" do
    start_board
    select_when_highlighted("kana:group:ka")
    expect(page).to have_css("[data-key='kana:group:ka'][data-current]")
    select_when_highlighted("kana:back")
    expect(page).to have_css("[data-key='kana:group:ops'][data-highlighted]")
    expect(page).to have_no_css("[data-current]")
    expect(draft).to eq("")
  end

  it "光った行・文字を短く読み、選んだ文字を読む。「項目の読み上げ」を切にしても、選んだ文字は読む" do
    start_board
    type("a", "kana:char:い")
    expect(page).to have_css("[data-scan-target='draft']", exact_text: "い")
    expect(spoken).to include(t("names.ops.speech"), "あ", "い")

    click_button I18n.t("blink_scans.show.item_speech.label")
    page.execute_script("window.spoken = []")
    type("a", "kana:char:う")
    expect(page).to have_css("[data-scan-target='draft']", exact_text: "いう")
    expect(spoken).to eq([ "う" ])
  end

  it "画面が隠れて戻っても、作りかけの文は残り、1 段目の先頭から始まる" do
    start_board
    type("a", "kana:char:あ")
    expect(page).to have_css("[data-scan-target='draft']", exact_text: "あ")
    page.execute_script(<<~JS)
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true })
      document.dispatchEvent(new Event("visibilitychange"))
    JS
    page.execute_script(<<~JS)
      delete document.hidden
      document.dispatchEvent(new Event("visibilitychange"))
    JS
    expect(page).to have_css("[data-key='kana:group:ops'][data-highlighted]")
    expect(draft).to eq("あ")
  end

  it "介助者の「文を消す」で、スキャンを止めずに文を空にする" do
    start_board
    type("a", "kana:char:あ")
    expect(page).to have_css("[data-scan-target='draft']", exact_text: "あ")
    click_button t("clear_draft")
    expect(draft).to eq("")
    expect(page).to have_css("[data-key='kana:group:ops'][data-highlighted]")
    # クリックのあとも、Space はスキャンの入力になる（「文を消す」を押し直して文を消さない）
    type("a", "kana:char:い")
    expect(page).to have_css("[data-scan-target='draft']", exact_text: "い")
  end

  it "40 文字に届いたら、入れた文字と「これ以上は入りません」を読み、画面にも出す。「項目の読み上げ」が切でも読む" do
    open_board
    # 39 文字の文から始める（キーで 39 文字入れるのは長すぎるので、始める前の作りかけの文を差し替える）
    page.execute_script(<<~JS)
      const element = document.querySelector("[data-controller~='scan']")
      const scan = window.Stimulus.getControllerForElementAndIdentifier(element, "scan")
      scan.prepare()
      scan.session = { ...scan.session, draft: "か".repeat(39) }
    JS
    click_button I18n.t("blink_scans.show.item_speech.label")
    click_button I18n.t("blink_scans.show.start")
    expect(page).to have_css("[data-scan-target='fullNote']", visible: :hidden)
    page.execute_script("window.spoken = []")
    type("a", "kana:char:あ")
    expect(page).to have_css("[data-scan-target='draft']", exact_text: "#{'か' * 39}あ")
    expect(page).to have_css("[data-scan-target='fullNote']", text: t("speech.rejected.full"))
    expect(spoken).to eq([ "あ #{t('speech.rejected.full')}" ])
  end

  it "ログインしていない時は、伝えてもサーバーへ送らず、履歴に保存しないことを出す" do
    start_board
    type("a", "kana:char:あ")
    type("ops", "kana:op:send")
    select_when_highlighted("confirm:yes")

    expect(page).to have_content(I18n.t("blink_scans.show.done_html", name: "あ"), wait: 10)
    expect(page).to have_content(I18n.t("blink_scans.show.guest_note"))
    expect(page.evaluate_script("window.kanaRequests")).to eq(0)
    expect(MessageLog.count).to eq(0)
  end
end
