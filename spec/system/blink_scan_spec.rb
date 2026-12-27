require 'rails_helper'
require 'support/chrome_reset_fallback'

# まばたきスキャン画面を、本物のブラウザ（ヘッドレス Chrome）で通す。
# PR2 の入力はキー操作: 光っている時に Space / Enter を押すと「長いまばたき 1 回」と同じ扱いになる。
# 時間は画面の data 属性（data-scan-settings-value）で短くするが、表示の切り替わりは待つ（sleep に頼らない）。
# 押すのは「光り始めてすぐ」の時だけにして、光っているのを見てから押すまでのあいだに次へ移る競合をなくす。
RSpec.describe "まばたきスキャン画面で選んで伝える", type: :system do
  # 合図の音・読み上げを、テストを動かしている Mac から出さない（Chrome を必ず消音で起動する）
  before do
    driven_by(:selenium, using: :headless_chrome) { |options| options.add_argument("--mute-audio") }
  end

  # 1 項目 1200ms（先頭は 1.5 倍の 1800ms）、安定待ち 150ms、完了表示 1000ms
  FAST_SETTINGS = { stepMs: 1200, refractoryMs: 150, doneMs: 1000 }.freeze
  # 光り始めてからこの時間までなら押す（残りは 800ms 以上ある）。過ぎていたら、次に光り始めるまで待つ
  FRESH_MS = 400

  let(:category) { create(:message_category, user: nil, name: "のみもの", kana: "のみもの") }
  let!(:tea) { create(:flow_item, message_category: category, user: nil, name: "おちゃ", kana: "おちゃ", position: 1) }
  let!(:water) { create(:flow_item, message_category: category, user: nil, name: "みず", kana: "みず", position: 2) }

  def t(key, **options)
    I18n.t("blink_scans.show.#{key}", **options)
  end

  def log_in(user)
    visit new_user_session_path
    fill_in "user[email]", with: user.email
    fill_in "user[password]", with: "password123"
    click_button "ログイン", exact: true
    expect(page).to have_current_path(message_categories_path)
  end

  def open_scan(settings = FAST_SETTINGS)
    visit message_category_blink_scan_path(category)
    page.execute_script(<<~JS, settings.to_json)
      document.querySelector("[data-controller~='scan']").setAttribute("data-scan-settings-value", arguments[0])
      // 本物の声を Mac から出さない（--mute-audio でも消えないことがある）。声が無い端末と同じにする。
      // 読み上げを確かめるテストは install_speech で差し替える
      speechSynthesis.getVoices = () => []
      speechSynthesis.cancel = () => {}
      speechSynthesis.speak = () => {}
    JS
    watch_highlights
    watch_waits
    watch_timers
  end

  def start_scan(settings = FAST_SETTINGS)
    open_scan(settings)
    click_button t("start")
  end

  # 光り始めるたびに、その項目（確認の時は質問の文も）が画面の中に見えていたかを控える。
  # 見えている = 表示領域からはみ出さず、上のヘッダー・下のメニュー（固定表示）にも隠れていない
  def watch_highlights
    page.execute_script(<<~JS)
      const visible = (element) => {
        const box = element.getBoundingClientRect()
        if (box.top < 0 || box.left < 0 || box.bottom > window.innerHeight || box.right > window.innerWidth) return false
        // 中央と、上下左右の辺の少し内側（角は丸いので使わない）で、いちばん手前にあるのがその項目であること
        const [x, y] = [(box.left + box.right) / 2, (box.top + box.bottom) / 2]
        const points = [[x, y], [x, box.top + 4], [x, box.bottom - 4], [box.left + 4, y], [box.right - 4, y]]
        return points.every(([px, py]) => element.contains(document.elementFromPoint(px, py)))
      }
      const scan = document.querySelector("[data-controller~='scan']")
      window.scanWatch = {
        seen: {},
        questionSeen: [],
        since: {},
        // その項目がいま光っていて、光り始めてから limit ミリ秒たっていない
        fresh(key, limit) {
          const lit = [...scan.querySelectorAll("[data-highlighted]")].some((element) => element.dataset.key === key)
          return lit && performance.now() - this.since[key] < limit
        }
      }
      new MutationObserver((changes) => {
        for (const { target } of changes) {
          if (!target.hasAttribute("data-highlighted")) continue
          const key = target.dataset.key
          window.scanWatch.since[key] = performance.now()
          window.scanWatch.seen[key] = (window.scanWatch.seen[key] || []).concat(visible(target))
          if (key.startsWith("confirm:")) {
            const question = scan.querySelector("[data-screens='confirming'] [data-scan-target='pendingName']").parentElement
            window.scanWatch.questionSeen.push(visible(question))
          }
        }
      }).observe(scan, { attributes: true, attributeFilter: ["data-highlighted"], subtree: true })
    JS
  end

  # 光った項目ごとの「見えていたか」。{ key => [true, ...] }
  def seen_highlights
    page.evaluate_script("window.scanWatch.seen")
  end

  # 項目ごとの、光り始めた回数。{ key => 回数 }
  def lightings
    seen_highlights.transform_values(&:size)
  end

  # 待ちの理由が出た時刻と理由、待ちの見た目になった項目を控える
  def watch_waits
    page.execute_script(<<~JS)
      const scan = document.querySelector("[data-controller~='scan']")
      window.scanWaits = { shown: [], waitingKeys: [] }
      new MutationObserver((changes) => {
        for (const { target, attributeName } of changes) {
          if (attributeName === "hidden" && target.dataset.scanTarget === "waitReason" && !target.hidden) {
            window.scanWaits.shown.push({ reason: target.dataset.reason, at: performance.now() })
          }
          if (attributeName === "data-waiting" && target.hasAttribute("data-waiting")) window.scanWaits.waitingKeys.push(target.dataset.key)
        }
      }).observe(scan, { attributes: true, attributeFilter: ["hidden", "data-waiting"], subtree: true })
    JS
  end

  def shown_waits
    page.evaluate_script("window.scanWaits")
  end

  # keys がすべて 1 回は光るまで待つ（Capybara の待ち方: 条件が成り立つまで確かめ直す）
  def wait_until_highlighted_once(keys)
    page.document.synchronize(20, errors: [ Capybara::ExpectationNotMet ]) do
      missing = keys - seen_highlights.keys
      raise Capybara::ExpectationNotMet, "まだ光っていない: #{missing.join(', ')}" if missing.any?
    end
  end

  # 動いている時計（setInterval）と、長い待ち（1 秒以上の setTimeout。送信の時間切れの見張り）を数えられるようにする
  def watch_timers
    page.execute_script(<<~JS)
      const intervals = new Set()
      const longWaits = new Set()
      const { setInterval: realSetInterval, clearInterval: realClearInterval, setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = window
      window.setInterval = (...args) => {
        const id = realSetInterval(...args)
        intervals.add(id)
        return id
      }
      window.clearInterval = (id) => {
        intervals.delete(id)
        realClearInterval(id)
      }
      window.setTimeout = (callback, delay, ...args) => {
        const id = realSetTimeout((...given) => {
          longWaits.delete(id)
          callback(...given)
        }, delay, ...args)
        if (delay >= 1000) longWaits.add(id)
        return id
      }
      window.clearTimeout = (id) => {
        longWaits.delete(id)
        realClearTimeout(id)
      }
      window.runningTimers = () => ({ clocks: intervals.size, longWaits: longWaits.size })
    JS
  end

  def running_timers
    page.evaluate_script("window.runningTimers()").symbolize_keys
  end

  # タブを切り替えた・アプリを切り替えた時と同じ: document.hidden が変わり、visibilitychange が届く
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

  def highlighted_key_now
    page.evaluate_script("document.querySelector('[data-highlighted]')?.dataset.key ?? null")
  end

  # スマホを縦に持った大きさ（375×667）で見る
  def on_phone_screen
    page.driver.browser.execute_cdp("Emulation.setDeviceMetricsOverride", width: 375, height: 667, deviceScaleFactor: 2, mobile: false)
    yield
  ensure
    page.driver.browser.execute_cdp("Emulation.clearDeviceMetricsOverride")
  end

  def highlighted(key)
    "[data-key='#{key}'][data-highlighted]"
  end

  # いまフォーカスがある所へキーを送る（利用者がキーボードを押すのと同じ）
  def press(key = :space)
    page.driver.browser.action.send_keys(key).perform
  end

  # その項目が光り始めてすぐ（FRESH_MS 以内）になるまで待つ。戻った時、その項目はあと 800ms 以上光っている
  def wait_for_fresh_highlight(key)
    page.document.synchronize(20, errors: [ Capybara::ExpectationNotMet ]) do
      fresh = page.evaluate_script("window.scanWatch.fresh(arguments[0], arguments[1])", key, FRESH_MS)
      raise Capybara::ExpectationNotMet, "#{key} が光り始めるのを待っている" unless fresh
    end
  end

  # その項目が光り始めたら押す
  def select_when_highlighted(key, with: :space)
    wait_for_fresh_highlight(key)
    press(with)
  end

  # 「おちゃ」を選んで、確認に入る
  def choose_tea
    select_when_highlighted(tea.key)
    expect(page).to have_content(t("confirm_question_html", name: "おちゃ"))
  end

  # 「おちゃ」を選び、確認の「はい」で押して、送信する
  def send_tea
    choose_tea
    select_when_highlighted("confirm:yes")
  end

  # 1 回目の送信だけ「サーバーには届いて保存されたが、返事はまだ届いていない」ことにする。
  # 返事は deliver_held_response を呼ぶまで渡さない（打ち切られても渡す = 遅れて届いた返事）。送った送信ID は控える
  def hold_first_response
    page.execute_script(<<~JS)
      const realFetch = window.fetch.bind(window)
      window.sentSubmissionIds = []
      window.fetch = (url, options) => {
        window.sentSubmissionIds.push(JSON.parse(options.body).submission_id)
        const { signal, ...withoutSignal } = options
        if (window.sentSubmissionIds.length === 1) window.firstSendSignal = signal
        if (window.sentSubmissionIds.length > 1) return realFetch(url, options)
        const answered = realFetch(url, withoutSignal).then(async (res) => {
          const body = await res.json()
          return { status: res.status, json: async () => body }
        })
        window.firstRequestAnswered = answered
        return new Promise((resolve) => {
          window.deliverHeldResponse = () => answered.then(resolve)
        })
      }
    JS
  end

  # サーバーが 1 回目の送信に答え終わる（= 保存が終わる）まで待つ
  def wait_until_first_request_is_answered
    page.evaluate_async_script("window.firstRequestAnswered.then(() => arguments[0]())")
  end

  # 止めておいた返事を画面に渡し、画面がそれを受け取り終わるまで待つ
  def deliver_held_response
    page.evaluate_async_script("window.deliverHeldResponse().then(() => setTimeout(arguments[0], 0))")
  end

  # ---- カメラ中（偽の推論） ----
  # カメラ中の時間の設定。まばたき入力の設定は調整範囲（config.js の RANGES）を守った時だけ作られる（範囲の外ならカメラ中にならない）ので、
  # FAST_SETTINGS（安定待ち 150ms・完了表示 1000ms は範囲の外）とは別にする。
  # 1 項目 1200ms（先頭は 1800ms）、安定待ち 300ms、完了表示 2000ms。保持 800ms・準備 300ms・休憩 5000ms などは初期値
  CAMERA_SETTINGS = { stepMs: 1200, refractoryMs: 300, doneMs: 2000 }.freeze
  # 偽の推論が返す目の閉じ具合と、それに合わせた調整結果（しきい値は O + 0.6×(C−O) と O + 0.25×(C−O) の近く）
  OPEN_SCORE = 0.05
  CLOSED_SCORE = 0.9
  CALIBRATION = { eye: "both", open: OPEN_SCORE, closed: CLOSED_SCORE, closeThreshold: 0.6, openThreshold: 0.25 }.freeze

  # カメラのコントローラの代わり。本物と同じイベントだけで画面とやりとりする（画面の側に、テスト用の入口は作らない）:
  #   scan:tag で知らされた札を覚え、撮るたびにフレームへ付ける
  #   camera-switch:status（カメラの状態と調整結果）と camera-switch:frame（推論の結果）を document へ出す
  # 結果は 33ms ごと（約 30 回/秒）に、撮ってすぐ届く。目の閉じ具合・顔の有無・止める／再開はテストが決める
  def install_fake_camera(score: OPEN_SCORE, calibration: CALIBRATION)
    page.execute_script(<<~JS, calibration, score)
      const [calibration, score] = arguments
      const fake = {
        score,
        face: true,
        tag: null,
        seq: 0,
        timer: null,
        status(status) {
          document.dispatchEvent(new CustomEvent("camera-switch:status", { detail: { status, calibration } }))
        },
        shoot() {
          const face = fake.face
          const frame = {
            ...fake.tag,
            capturedAt: performance.now(),
            seq: fake.seq++,
            faceDetected: face,
            leftScore: face ? fake.score : null,
            rightScore: face ? fake.score : null,
            face: face ? { x: 0.5, y: 0.5, size: 0.3 } : null
          }
          document.dispatchEvent(new CustomEvent("camera-switch:frame", { detail: { frame } }))
          fake.timer = setTimeout(fake.shoot, 33)
        },
        start() {
          fake.stop()
          fake.shoot()
        },
        stop() {
          clearTimeout(fake.timer)
        }
      }
      document.addEventListener("scan:tag", (event) => { fake.tag = event.detail })
      window.fakeCamera = fake
    JS
  end

  def camera_status(status)
    page.execute_script("window.fakeCamera.status(arguments[0])", status)
  end

  # 目の閉じ具合を変える。変えた時刻（画面の performance.now()）を返す
  def camera_eyes(score)
    page.evaluate_script("(window.fakeCamera.score = arguments[0], performance.now())", score)
  end

  def camera_face(visible)
    page.execute_script("window.fakeCamera.face = arguments[0]", visible)
  end

  def camera_frames(running)
    page.execute_script(running ? "window.fakeCamera.start()" : "window.fakeCamera.stop()")
  end

  # カメラ中で開始する。偽の推論は、開始の前から目を開けた結果を出し続ける
  def start_camera_scan
    open_scan(CAMERA_SETTINGS)
    install_fake_camera
    camera_status("running")
    camera_frames(true)
    click_button t("start")
  end

  it "ゲスト: Space で選ぶ → 確認 → 「はい」→ 完了 → スキャンに戻る。記録は増えず、履歴に残らないと出る" do
    start_scan

    select_when_highlighted(tea.key)
    expect(page).to have_content(t("confirm_question_html", name: "おちゃ"))
    # 確認は「いいえ」から光り、そのあと「はい」が光る
    expect(page).to have_css(highlighted("confirm:no"), wait: 10)
    select_when_highlighted("confirm:yes")

    expect(page).to have_content(t("done_html", name: "おちゃ"), wait: 10)
    expect(page).to have_content(t("guest_note"))
    # 完了表示のあと、自動でスキャンの先頭に戻る
    expect(page).to have_css(highlighted(tea.key), wait: 10)
    expect(page).to have_no_content(t("done_html", name: "おちゃ"))
    expect(MessageLog.count).to eq(0)
  end

  it "ログイン中: Enter でも選べる。「はい」で記録が 1 件でき、履歴に残らないという注意は出ない" do
    user = create(:user, email: "taro@example.com", password: "password123")
    log_in(user)
    start_scan

    # 2 番目の「みず」が光るまで待って選ぶ
    select_when_highlighted(water.key, with: :enter)
    expect(page).to have_content(t("confirm_question_html", name: "みず"))
    select_when_highlighted("confirm:yes", with: :enter)

    expect(page).to have_content(t("done_html", name: "みず"), wait: 10)
    expect(page).to have_no_content(t("guest_note"))
    expect(page).to have_css(highlighted(tea.key), wait: 10)

    log = user.message_logs.sole
    expect(log.flow_item_name).to eq("みず")
    expect(log.submission_id).to match(MessageLog::SUBMISSION_ID_FORMAT)
  end

  it "「いいえ」で押すと、送らずにスキャンへ戻る" do
    user = create(:user, email: "taro@example.com", password: "password123")
    log_in(user)
    start_scan

    select_when_highlighted(tea.key)
    select_when_highlighted("confirm:no")

    expect(page).to have_css(highlighted(tea.key), wait: 10)
    expect(page).to have_no_content(t("confirm_question_html", name: "おちゃ"))
    expect(page).to have_no_content(t("done_html", name: "おちゃ"))
    expect(user.message_logs.count).to eq(0)
  end

  it "タップでも選べる（キーと同じ選択処理に入る）" do
    start_scan

    wait_for_fresh_highlight(tea.key)
    find(highlighted(tea.key)).click
    expect(page).to have_content(t("confirm_question_html", name: "おちゃ"))
    wait_for_fresh_highlight("confirm:yes")
    find(highlighted("confirm:yes")).click

    expect(page).to have_content(t("done_html", name: "おちゃ"), wait: 10)
  end

  it "押しっぱなし（キーのくり返し）は 1 回として扱う。確認の「いいえ」が光っても、くり返しでは選ばれない" do
    start_scan

    select_when_highlighted(tea.key)
    wait_for_fresh_highlight("confirm:no")
    # 押したままの時にブラウザが出し続ける keydown（repeat: true）を、フォーカスのある所へ流す
    page.execute_script(<<~JS)
      for (let i = 0; i < 5; i++) {
        document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", repeat: true, bubbles: true, cancelable: true }))
      }
    JS

    # 「いいえ」が選ばれていれば確認が消えてスキャンに戻る。選ばれていないので、そのまま「はい」が光る
    expect(page).to have_css(highlighted("confirm:yes"), wait: 10)
    expect(page).to have_content(t("confirm_question_html", name: "おちゃ"))
  end

  it "「停止」ボタンにフォーカスがある時の Space は、スキャン入力にならず、ボタンがふつうに押される" do
    start_scan

    expect(page).to have_css(highlighted(tea.key), wait: 10)
    find_button(t("stop")).send_keys(:space)

    expect(page).to have_button(t("start"))
    expect(page).to have_no_button(t("stop"))
    expect(page).to have_no_content(t("confirm_question_html", name: "おちゃ"))
    expect(page).to have_no_css("[data-highlighted]")
  end

  it "Shift を押しながらの Space は、スキャン入力にならない（何も選ばれない）" do
    start_scan

    wait_for_fresh_highlight(tea.key)
    page.driver.browser.action.key_down(:shift).send_keys(:space).key_up(:shift).perform

    # 選ばれていれば、押した時点で確認に入っている。選ばれていないので確認は出ず、そのまま次の定型文が光る
    expect(page).to have_no_content(t("confirm_question_html", name: "おちゃ"), wait: 0)
    expect(page).to have_css(highlighted(water.key), wait: 10)
  end

  it "「開始」を押す前は、Space を押しても何も選ばれない" do
    open_scan

    press
    expect(page).to have_button(t("start"))
    expect(page).to have_no_css("[data-highlighted]")
    expect(page).to have_no_content(t("confirm_question_html", name: "おちゃ"))
  end

  it "入口（定型文一覧の上の「まばたきで選ぶ」）は、Turbo を使わずページを読み込み直して入る" do
    visit message_category_flow_items_path(category)
    # 読み込み直されれば消える目印を window に付けておく（Turbo の画面切り替えでは window が残る）。
    # スキャン画面は turbo-visit-control=reload も持つので、data-turbo="false" が付いていることは request spec で確かめる
    page.execute_script("window.listPageMarker = true")

    click_link I18n.t("flow_items.index.blink_scan")

    expect(page).to have_current_path(message_category_blink_scan_path(category))
    expect(page).to have_button(t("start"))
    expect(page.evaluate_script("window.listPageMarker")).to be_nil
  end

  it "出口（定型文一覧へ戻る）は、Turbo を使わずページを読み込み直す" do
    start_scan
    expect(page).to have_css(highlighted(tea.key), wait: 10)
    # 読み込み直されれば消える目印を window に付けておく（Turbo の画面切り替えでは window が残る）
    page.execute_script("window.scanPageMarker = true")

    click_link t("back_to_list")

    expect(page).to have_current_path(message_category_flow_items_path(category))
    expect(page).to have_link("おちゃ")
    expect(page.evaluate_script("window.scanPageMarker")).to be_nil
  end

  it "ヘッダーの戻るリンクから出る時も、ページを読み込み直す" do
    start_scan
    page.execute_script("window.scanPageMarker = true")

    find("header a[href='#{message_category_flow_items_path(category)}']").click

    expect(page).to have_current_path(message_category_flow_items_path(category))
    expect(page).to have_link("おちゃ")
    expect(page.evaluate_script("window.scanPageMarker")).to be_nil
  end

  it "「はい」が光っている時に画面を離れて戻ると、先頭からやり直し、前の「はい」の候補で送らない" do
    user = create(:user, email: "taro@example.com", password: "password123")
    log_in(user)
    start_scan
    choose_tea
    wait_for_fresh_highlight("confirm:yes")

    page.execute_script('window.dispatchEvent(new PageTransitionEvent("pagehide"))')
    expect(page).to have_no_css("[data-highlighted]")
    press
    page.execute_script('window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))')

    expect(page).to have_css(highlighted(tea.key), wait: 10)
    expect(page).to have_no_content(t("done_html", name: "おちゃ"))
    expect(user.message_logs.count).to eq(0)
  end

  describe "スマホの縦の画面（375×667）で、定型文が 10 個ある時" do
    let!(:more_items) do
      (3..10).map { |n| create(:flow_item, message_category: category, user: nil, name: "ことば#{n}", kana: "ことば#{n}", position: n) }
    end
    let(:all_keys) { [ tea.key, water.key, *more_items.map(&:key), "scan:pause" ] }

    it "下の段の定型文・「休止」が光る時も、光っている項目は画面の中に見えている" do
      on_phone_screen do
        # 押さずに 1 周見るだけなので、1 項目の時間は短くする
        start_scan(FAST_SETTINGS.merge(stepMs: 250))
        expect(page.evaluate_script("[window.innerWidth, window.innerHeight]")).to eq([ 375, 667 ])

        wait_until_highlighted_once(all_keys)

        hidden = seen_highlights.reject { |_key, seen| seen.all? }.keys
        expect(hidden).to eq([])
      end
    end

    it "いちばん下の定型文を選んだあとの確認でも、質問の文（何を伝えるか）と光っている「いいえ」「はい」が見えている" do
      on_phone_screen do
        start_scan

        select_when_highlighted(more_items.last.key)
        expect(page).to have_content(t("confirm_question_html", name: "ことば10"))
        wait_until_highlighted_once([ "confirm:no", "confirm:yes" ])

        expect(seen_highlights.slice("confirm:no", "confirm:yes").values.flatten).to all(be(true))
        expect(page.evaluate_script("window.scanWatch.questionSeen")).to all(be(true)).and(be_present)
      end
    end
  end

  # 画面の実体（scan_controller）が、止まるべき時に時計・送信・時間切れの見張りを本当に片付けることを確かめる
  describe "画面が隠れた時・画面から外された時の片付け" do
    it "スキャン中に画面が隠れる（visibilitychange）と止まって時計も止まり、そのあいだのキーは使わず、戻ると先頭からやり直す" do
      start_scan
      expect(running_timers).to eq(clocks: 1, longWaits: 0)
      # 先頭ではない所（2 番目）まで進めておく
      wait_for_fresh_highlight(water.key)

      hide_page
      expect(highlighted_key_now).to be_nil
      expect(running_timers).to eq(clocks: 0, longWaits: 0)
      press

      show_page
      expect(highlighted_key_now).to eq(tea.key)
      expect(running_timers).to eq(clocks: 1, longWaits: 0)
      expect(page).to have_no_content(t("confirm_question_html", name: "みず"), wait: 0)
    end

    it "送信中に画面が隠れたら、送信を打ち切って時間切れの見張りも外す。あとから返事が届いても完了にせず、戻ると「届いたか確認できません」。送り直しは同じ送信IDで、記録は 1 件だけ" do
      user = create(:user, email: "taro@example.com", password: "password123")
      log_in(user)
      start_scan
      hold_first_response
      send_tea
      expect(page).to have_content(t("sending_html", name: "おちゃ"))
      wait_until_first_request_is_answered
      # 送信中も時計は 1 本回る（返事が 2 秒来ない時に「伝えています」を読むため）
      expect(running_timers).to eq(clocks: 1, longWaits: 1)

      hide_page
      expect(page.evaluate_script("window.firstSendSignal.aborted")).to be(true)
      expect(running_timers).to eq(clocks: 0, longWaits: 0)
      deliver_held_response
      show_page

      expect(page).to have_content(t("unknown.title"), wait: 0)
      expect(page).to have_no_content(t("done_html", name: "おちゃ"), wait: 0)
      # 「届いたか分からない」は 1 回だけ数える（遅れて届いた返事で、もう 1 回と数えない）
      expect(page).to have_no_content(t("unknown.repeated"), wait: 0)

      click_button t("unknown.retry")
      expect(page).to have_content(t("done_html", name: "おちゃ"), wait: 10)
      sent = page.evaluate_script("window.sentSubmissionIds")
      expect(sent.size).to eq(2)
      expect(sent.uniq.size).to eq(1)
      expect(user.message_logs.sole.submission_id).to eq(sent.first)
    end

    it "スキャン中に画面から外される（disconnect）と、時計が止まる" do
      start_scan
      wait_for_fresh_highlight(tea.key)
      expect(running_timers).to eq(clocks: 1, longWaits: 0)

      page.execute_script("document.querySelector(\"[data-controller~='scan']\").remove()")

      expect(running_timers).to eq(clocks: 0, longWaits: 0)
    end

    it "送信中に画面から外される（disconnect）と、送信を打ち切って時間切れの見張りも外す。あとから返事が届いても、エラーにならない" do
      start_scan
      hold_first_response
      send_tea
      expect(page).to have_content(t("sending_html", name: "おちゃ"))
      wait_until_first_request_is_answered
      # 送信中も時計は 1 本回る（返事が 2 秒来ない時に「伝えています」を読むため）
      expect(running_timers).to eq(clocks: 1, longWaits: 1)
      page.execute_script(<<~JS)
        window.scanErrors = []
        window.addEventListener("error", (event) => window.scanErrors.push(String(event.message)))
        window.addEventListener("unhandledrejection", (event) => window.scanErrors.push(String(event.reason)))
      JS

      page.execute_script("document.querySelector(\"[data-controller~='scan']\").remove()")
      expect(page.evaluate_script("window.firstSendSignal.aborted")).to be(true)
      expect(running_timers).to eq(clocks: 0, longWaits: 0)

      deliver_held_response
      expect(page.evaluate_script("window.scanErrors")).to eq([])
      expect(running_timers).to eq(clocks: 0, longWaits: 0)
    end
  end

  describe "送信がうまくいかなかった時" do
    it "定型文が消されていた（404）: 介助者を呼ぶ表示で止まり、そのあと押しても動かない" do
      start_scan
      choose_tea
      # 「はい」が光る前に消しておく（光ってから押すまでのあいだに、ほかの処理をはさまない）
      tea.destroy!
      select_when_highlighted("confirm:yes")

      expect(page).to have_content(t("halted.title"), wait: 10)
      expect(page).to have_content(t("halted.not_found"))
      expect(page).to have_button(t("halted.reload_button"))
      press
      expect(page).to have_no_css("[data-highlighted]")
      expect(page).to have_no_content(t("done_html", name: "おちゃ"))
    end

    it "保存はできたのに返事が届かなかった: 「届いたか確認できません」→「もう一度送る」は同じ送信IDで、記録は 1 件だけ" do
      user = create(:user, email: "taro@example.com", password: "password123")
      log_in(user)
      start_scan
      # 1 回目だけ「サーバーには届いて保存されたが、返事が途中で失われた」ことにする。送った送信ID は控えておく
      page.execute_script(<<~JS)
        const realFetch = window.fetch.bind(window)
        window.sentSubmissionIds = []
        window.fetch = async (url, options) => {
          window.sentSubmissionIds.push(JSON.parse(options.body).submission_id)
          const response = await realFetch(url, options)
          if (window.sentSubmissionIds.length === 1) throw new TypeError("返事が届かなかった（テスト）")
          return response
        }
      JS
      send_tea

      expect(page).to have_content(t("unknown.title"), wait: 10)
      expect(page).to have_no_content(t("done_html", name: "おちゃ"))
      expect(user.message_logs.count).to eq(1)

      click_button t("unknown.retry")

      expect(page).to have_content(t("done_html", name: "おちゃ"), wait: 10)
      sent = page.evaluate_script("window.sentSubmissionIds")
      expect(sent.size).to eq(2)
      expect(sent.uniq.size).to eq(1)
      expect(user.message_logs.sole.submission_id).to eq(sent.first)
    end

    it "保存はできたが返事が届く前に「停止」→「開始」: スキャンには戻らず「届いたか確認できません」に戻り、「もう一度送る」は同じ送信IDで、記録は 1 件だけ" do
      user = create(:user, email: "taro@example.com", password: "password123")
      log_in(user)
      start_scan
      hold_first_response
      send_tea
      expect(page).to have_content(t("sending_html", name: "おちゃ"))
      wait_until_first_request_is_answered
      expect(user.message_logs.count).to eq(1)

      click_button t("stop")
      expect(page).to have_button(t("start"))
      # 止めたあとで返事が届いても、完了表示にはしない
      deliver_held_response
      expect(page).to have_button(t("start"))
      expect(page).to have_no_content(t("done_html", name: "おちゃ"))

      click_button t("start")
      expect(page).to have_content(t("unknown.title"))
      expect(page).to have_content(t("unknown.target_html", name: "おちゃ"))
      expect(page).to have_no_css("[data-highlighted]")

      click_button t("unknown.retry")
      expect(page).to have_content(t("done_html", name: "おちゃ"), wait: 10)
      sent = page.evaluate_script("window.sentSubmissionIds")
      expect(sent.size).to eq(2)
      expect(sent.uniq.size).to eq(1)
      expect(user.message_logs.sole.submission_id).to eq(sent.first)
    end
  end

  # 読み上げ（speechSynthesis）は偽物にして、読んだ文・声・止めた回数を控える。voices は声の一覧
  # （ふだんは端末の中の日本語の声が 1 つある。偽の声を指定できるよう、SpeechSynthesisUtterance も偽物にする）
  LOCAL_JA_VOICE = { lang: "ja-JP", name: "Kyoko", localService: true }.freeze

  # 本物に近い偽の声: 読んでいる間は speechSynthesis.speaking が true。cancel() は読みかけの声を止め、その声に
  # onerror（interrupted）を届ける（止めた回数は speechCancels、止められた文は interrupted に控える）。
  # error を渡すと、読み始めたあとに読み上げが失敗した（utterance.onerror に { error } が届いた）ことにする。
  # ふだんは 100ms で読み終わる（onend）。ms_per_char を渡すと 1 文字その時間で読み終わる。
  # auto_end: false なら、end_speech を呼ぶまで読み終わらない
  def install_speech(voices: [ LOCAL_JA_VOICE ], error: nil, auto_end: true, ms_per_char: nil)
    page.execute_script(<<~JS, voices, error, auto_end, ms_per_char)
      const [voices, error, autoEnd, msPerChar] = arguments
      window.spoken = []
      window.speechCancels = 0
      window.interrupted = []
      let current = null
      window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text } }
      Object.defineProperty(speechSynthesis, "speaking", { configurable: true, get: () => current !== null })
      Object.defineProperty(speechSynthesis, "pending", { configurable: true, get: () => false })
      speechSynthesis.resume = () => {}
      speechSynthesis.getVoices = () => voices
      // 読んでいる声を終わらせ、その声に知らせる（もう別の声に替わっていたら何もしない）
      const finish = (utterance, notify) => {
        if (current?.utterance !== utterance) return
        clearTimeout(current.timer)
        current = null
        notify()
      }
      window.endSpeech = () => { const utterance = current?.utterance; if (utterance) finish(utterance, () => utterance.onend?.({})) }
      speechSynthesis.cancel = () => {
        window.speechCancels++
        const utterance = current?.utterance
        if (!utterance) return
        window.interrupted.push(utterance.text)
        finish(utterance, () => utterance.onerror?.({ error: "interrupted" }))
      }
      speechSynthesis.speak = (utterance) => {
        window.spoken.push({ text: utterance.text, lang: utterance.lang, voice: utterance.voice?.name ?? null, cancelsBefore: window.speechCancels })
        current = { utterance, timer: null }
        const duration = msPerChar ? [...utterance.text].length * msPerChar : 100
        if (error) current.timer = setTimeout(() => finish(utterance, () => utterance.onerror?.({ error })), 50)
        else if (autoEnd) current.timer = setTimeout(() => finish(utterance, () => utterance.onend?.({})), duration)
      }
    JS
  end

  def spoken
    page.evaluate_script("window.spoken")
  end

  def spoken_texts
    spoken.map { |utterance| utterance["text"] }
  end

  def end_speech
    page.execute_script("window.endSpeech()")
  end

  def interrupted
    page.evaluate_script("window.interrupted")
  end

  # 読み上げが届くまで待つ（前の声を止めた時は FIXED.speechAfterCancelMs 空けてから読むので、少し遅れる）
  # （RSpec の期待外れは StandardError ではないので、Capybara の synchronize では繰り返されない。自分で 5 秒まで繰り返す）
  def eventually_spoken
    deadline = Time.now + 5
    begin
      yield
    rescue RSpec::Expectations::ExpectationNotMetError
      raise if Time.now > deadline
      sleep 0.05
      retry
    end
  end

  def speech(key, **options)
    t("speech.#{key}", **options)
  end

  describe "スキャン中の読み上げ（キー・タップの時）" do
    it "光るたびに項目の名前を読む（「休止」も）。確認では「〇〇を伝えますか？」「いいえ」「はい」を読む。目を閉じる説明は読まない" do
      open_scan
      install_speech
      click_button t("start")
      expect(page).to have_css(highlighted("scan:pause"), wait: 15)
      expect(spoken_texts.first(3)).to eq([ "おちゃ", "みず", t("pause_item") ])
      expect(spoken.first).to include("lang" => "ja-JP", "voice" => "Kyoko")

      choose_tea
      expect(page).to have_css(highlighted("confirm:yes"), wait: 10)
      expect(spoken_texts).to include(speech("confirm", name: "おちゃ"), t("no"), t("yes"))
      expect(spoken_texts).not_to include(speech("intro"), t("confirm_blink_hint"))
    end

    it "名前を読み終わるまで、次の項目へ進まない。読み終われば進む" do
      open_scan
      install_speech(auto_end: false)
      click_button t("start")
      expect(page).to have_css(highlighted(tea.key))
      # 今までなら 1.8 秒で「みず」へ移る。読み終わるまでは「おちゃ」のまま（1 周して戻ったのと取り違えないよう、待たずに見る）。
      # 読み終わりが届かない時の上限（「おちゃ」は 2.75 秒）より前に見る
      4.times do
        sleep 0.6
        expect(page).to have_css(highlighted(tea.key), wait: 0)
      end
      end_speech
      expect(page).to have_css(highlighted(water.key), wait: 5)
    end

    it "記録できたと分かってから「〇〇を伝えました」と読む。「もう一度読む」も同じ文" do
      start_scan
      install_speech
      send_tea
      expect(page).to have_content(t("done_html", name: "おちゃ"), wait: 10)
      eventually_spoken { expect(spoken_texts).to include(speech("saved", name: "おちゃ")) }
      expect(spoken_texts).not_to include(speech("unsure", name: "おちゃ"))
      click_button t("announce_again")
      eventually_spoken { expect(spoken_texts.count(speech("saved", name: "おちゃ"))).to eq(2) }
    end

    it "返事が届かない時は「伝えました」とは言わず、「〇〇と伝えています。介助者の方は…」を 1 回だけ読む。送り直して記録できても読み直さない" do
      start_scan
      install_speech
      page.execute_script(<<~JS)
        const realFetch = window.fetch.bind(window)
        let sent = 0
        window.fetch = async (url, options) => {
          sent += 1
          if (sent === 1) throw new TypeError("返事が届かなかった（テスト）")
          return realFetch(url, options)
        }
      JS
      send_tea

      expect(page).to have_content(t("unknown.title"), wait: 10)
      unsure = speech("unsure", name: "おちゃ")
      eventually_spoken { expect(spoken_texts.count(unsure)).to eq(1) }
      expect(spoken.find { |utterance| utterance["text"] == unsure }).to include("lang" => "ja-JP", "voice" => "Kyoko")
      expect(page).to have_no_css("[data-scan-target='spokenFallback']", visible: true)

      click_button t("announce_again")
      eventually_spoken { expect(spoken_texts.count(unsure)).to eq(2) }

      click_button t("unknown.retry")
      expect(page).to have_content(t("done_html", name: "おちゃ"), wait: 10)
      expect(spoken_texts).not_to include(speech("saved", name: "おちゃ"))
      expect(spoken_texts.count(unsure)).to eq(2)
    end

    it "返事が 2 秒たっても来ない時は「伝えています」を読み、あとで記録できても「伝えました」は読まない" do
      start_scan
      install_speech
      page.execute_script(<<~JS)
        const realFetch = window.fetch.bind(window)
        window.fetch = (url, options) => new Promise((resolve) => setTimeout(() => resolve(realFetch(url, options)), 3000))
      JS
      send_tea
      expect(page).to have_content(t("done_html", name: "おちゃ"), wait: 10)
      expect(spoken_texts.count(speech("unsure", name: "おちゃ"))).to eq(1)
      expect(spoken_texts).not_to include(speech("saved", name: "おちゃ"))
    end

    it "「はい」で決まった直後（送信中）に画面が隠れたら、戻って「確認できません」を出す時に「〇〇と伝えています…」を 1 回読む" do
      start_scan
      install_speech
      page.execute_script(<<~JS)
        const realFetch = window.fetch.bind(window)
        window.fetch = (url, options) => new Promise((resolve) => setTimeout(() => resolve(realFetch(url, options)), 1500))
      JS
      send_tea
      expect(page).to have_css("[data-scan-target='panel'][data-screens~='sending']:not([hidden])", wait: 5)
      hide_page
      sleep 0.3
      show_page

      expect(page).to have_content(t("unknown.title"), wait: 10)
      unsure = speech("unsure", name: "おちゃ")
      expect(page).to have_no_css("[data-scan-target='spokenFallback']", visible: true)
      eventually_spoken { expect(spoken_texts.count(unsure)).to eq(1) }
      sleep 2.5
      expect(spoken_texts.count(unsure)).to eq(1)
      expect(spoken_texts).not_to include(speech("saved", name: "おちゃ"))
    end

    it "完了表示から先頭へ戻る時、読んでいる「〇〇を伝えました」を先頭の名前で切らない。読み終わってから先頭を光らせて読む" do
      start_scan
      # 1 文字 200ms。「おちゃを伝えました」は 1.8 秒で、完了表示（1 秒）より長い
      install_speech(ms_per_char: 200)
      send_tea
      expect(page).to have_content(t("done_html", name: "おちゃ"), wait: 10)
      saved = speech("saved", name: "おちゃ")
      expect(page).to have_css(highlighted(tea.key), wait: 10)
      expect(interrupted).not_to include(saved)
      texts = spoken_texts
      expect(texts.last(2)).to eq([ saved, "おちゃ" ])
    end

    it "「項目の読み上げ」を切にすると、名前と問いかけは読まないが、「伝えました」は読む。設定は端末に残さない" do
      open_scan
      install_speech
      storage_before = page.evaluate_script("JSON.stringify([Object.keys(localStorage), Object.keys(sessionStorage), document.cookie])")
      button = find_button(t("item_speech.label"))
      expect(button["aria-pressed"]).to eq("true")
      button.click
      expect(find_button(t("item_speech.label"))["aria-pressed"]).to eq("false")
      click_button t("start")
      send_tea

      expect(page).to have_content(t("done_html", name: "おちゃ"), wait: 10)
      expect(spoken_texts).to eq([ speech("saved", name: "おちゃ") ])
      storage_after = page.evaluate_script("JSON.stringify([Object.keys(localStorage), Object.keys(sessionStorage), document.cookie])")
      expect(storage_after).to eq(storage_before)
    end

    it "スキャン中にも切にできる。切にすると、読んでいた声を止めて次へ進む" do
      open_scan
      install_speech(auto_end: false)
      click_button t("start")
      expect(page).to have_css(highlighted(tea.key))
      cancels = page.evaluate_script("window.speechCancels")
      find_button(t("item_speech.label")).click
      expect(page.evaluate_script("window.speechCancels")).to be > cancels
      expect(page).to have_css(highlighted(water.key), wait: 5)
      expect(spoken_texts).to eq([ "おちゃ" ])
    end

    it "スキャン中に「項目の読み上げ」をクリックしたあとも、Space はスキャンの入力になる（ボタンを押し直さない）" do
      open_scan
      install_speech
      click_button t("start")
      expect(page).to have_css(highlighted(tea.key))
      find_button(t("item_speech.label")).click
      expect(find_button(t("item_speech.label"))["aria-pressed"]).to eq("false")
      send_tea
      expect(page).to have_content(t("done_html", name: "おちゃ"), wait: 10)
      expect(find_button(t("item_speech.label"))["aria-pressed"]).to eq("false")
    end

    it "画面が隠れた・停止した時は、声をすぐ止める" do
      open_scan
      install_speech(auto_end: false)
      click_button t("start")
      expect(page).to have_css(highlighted(tea.key))
      cancels = page.evaluate_script("window.speechCancels")
      hide_page
      expect(page.evaluate_script("window.speechCancels")).to be > cancels
      show_page
      expect(page).to have_css(highlighted(tea.key), wait: 5)

      cancels = page.evaluate_script("window.speechCancels")
      click_button t("stop")
      expect(page.evaluate_script("window.speechCancels")).to be > cancels
    end
  end

  describe "選んだ文の読み上げ（声が無い・失敗した時）" do
    it "日本語の声が無い時は読まず、選んだ文を大きく出す。今までどおり進み、スキャンに戻ると消える" do
      start_scan(FAST_SETTINGS.merge(doneMs: 3000))
      install_speech(voices: [ { lang: "en-US", name: "English", localService: true } ])
      send_tea

      expect(page).to have_content(t("done_html", name: "おちゃ"), wait: 10)
      expect(page).to have_css("[data-scan-target='spokenFallback']", text: "おちゃ")
      expect(spoken).to eq([])
      expect(page).to have_css(highlighted(tea.key), wait: 10)
      expect(page).to have_no_css("[data-scan-target='spokenFallback']", visible: true)
    end

    it "日本語の声がネット経由のもの（端末の外で読む声）しか無い時も、読まずに大きく出す（選んだ文を外へ送らない）" do
      start_scan(FAST_SETTINGS.merge(doneMs: 3000))
      install_speech(voices: [ { lang: "ja-JP", name: "Google 日本語", localService: false } ])
      send_tea

      expect(page).to have_css("[data-scan-target='spokenFallback']", text: "おちゃ", wait: 10)
      expect(spoken).to eq([])
    end

    it "声の一覧がまだ届いていない時も、ブラウザ任せの声では読まず、大きく出す" do
      start_scan(FAST_SETTINGS.merge(doneMs: 3000))
      install_speech(voices: [])
      send_tea

      expect(page).to have_css("[data-scan-target='spokenFallback']", text: "おちゃ", wait: 10)
      expect(spoken).to eq([])
    end

    it "読み上げが拒まれた・失敗した時（utterance の error）は、選んだ文を大きく出す。スキャンは止まらない" do
      start_scan(FAST_SETTINGS.merge(doneMs: 3000))
      install_speech(error: "not-allowed")
      send_tea

      expect(page).to have_css("[data-scan-target='spokenFallback']", text: "おちゃ", wait: 10)
      expect(spoken_texts).to include(speech("saved", name: "おちゃ"))
    end

    it "前の読み上げを止めた時の canceled・interrupted は失敗と数えず、大きく出さない" do
      %w[canceled interrupted].each do |error|
        start_scan(FAST_SETTINGS.merge(doneMs: 3000))
        install_speech(error: error)
        send_tea

        expect(page).to have_content(t("done_html", name: "おちゃ"), wait: 10)
        sleep 0.3
        expect(page).to have_no_css("[data-scan-target='spokenFallback']", visible: true)
      end
    end

    it "「いいえ」で取り消した時は、「伝えました」も「伝えています」も読まない" do
      start_scan
      install_speech
      choose_tea
      select_when_highlighted("confirm:no")
      expect(page).to have_css(highlighted(tea.key), wait: 10)
      expect(spoken_texts).not_to include(speech("saved", name: "おちゃ"), speech("unsure", name: "おちゃ"))
    end
  end

  # カメラが無い今の本番と同じ: キー操作だけで動き、待ちの表示は出ない
  describe "キー操作だけ（カメラなし）の時" do
    it "確認の画面に、まばたきの選び方の案内は出さない" do
      start_scan
      choose_tea
      expect(page).to have_content(t("confirm_question_html", name: "おちゃ"))
      expect(page).to have_no_content(t("confirm_blink_hint"))
    end

    it "待ちの理由も、待ちの見た目も出ない" do
      start_scan
      wait_until_highlighted_once([ tea.key, water.key, "scan:pause" ])
      choose_tea
      wait_until_highlighted_once([ "confirm:no", "confirm:yes" ])

      expect(shown_waits).to eq("shown" => [], "waitingKeys" => [])
      expect(page).to have_no_css("[data-waiting]", wait: 0)
    end

    it "カメラの状態が届かないまま推論の結果（閉じた目）だけが届いても、使わずにキー操作だけで動く" do
      open_scan
      install_fake_camera(score: CLOSED_SCORE)
      camera_frames(true)
      click_button t("start")

      wait_until_highlighted_once([ tea.key, water.key, "scan:pause" ])
      choose_tea
      expect(shown_waits).to eq("shown" => [], "waitingKeys" => [])
    end

    it "時間の上書きが調整範囲の外（FAST_SETTINGS）でまばたき入力の設定が作れない時は、カメラの状態が届いてもキー操作だけで動く" do
      open_scan(FAST_SETTINGS)
      install_fake_camera(score: CLOSED_SCORE)
      camera_status("running")
      camera_frames(true)
      click_button t("start")

      wait_until_highlighted_once([ tea.key, water.key, "scan:pause" ])
      choose_tea
      expect(shown_waits).to eq("shown" => [], "waitingKeys" => [])
    end
  end

  # 偽の推論は、カメラのコントローラの代わりに、本物と同じイベントで結果を流す（install_fake_camera。カメラのコントローラ自体は blink_camera_spec.rb で通す）
  describe "カメラ中（偽の推論）" do
    it "目を閉じたままの間は、光っている項目が変わらない（閉眼中・決定待ちのあいだは待ちを出さない）。開けると同じ項目の残りから続く" do
      start_camera_scan
      wait_for_fresh_highlight(water.key)
      lit = lightings

      closed_at = camera_eyes(CLOSED_SCORE)
      # 5 秒で休憩になり、その 1 秒後に「目を開けると動き出します」が出る。光っている項目は待ちの見た目になる
      expect(page).to have_content(t("wait.eyes"), wait: 10)
      expect(page).to have_css("[data-key='#{water.key}'][data-highlighted][data-waiting]")
      expect(lightings).to eq(lit)
      expect(shown_waits["shown"].first["at"] - closed_at).to be >= 5000

      camera_eyes(OPEN_SCORE)
      expect(page).to have_no_content(t("wait.eyes"))
      expect(page).to have_no_css("[data-waiting]")
      # 開けたあと次に光るのは、「みず」の次の「休止」（閉じている間に進んでいれば、ほかの項目も光っている）
      expect(page).to have_css(highlighted("scan:pause"), wait: 10)
      expect(lightings).to eq(lit.merge("scan:pause" => 1))
      expect(page).to have_no_content(t("confirm_question_html", name: "みず"), wait: 0)
    end

    it "顔が映らない結果が続くと「顔が見えません」が出て、項目は進まない。顔が戻ると消えて、同じ項目の残りから続く" do
      start_camera_scan
      wait_for_fresh_highlight(water.key)
      lit = lightings

      camera_face(false)
      expect(page).to have_content(t("wait.noface"), wait: 10)
      expect(page).to have_css("[data-key='#{water.key}'][data-highlighted][data-waiting]")
      expect(lightings).to eq(lit)

      camera_face(true)
      expect(page).to have_no_content(t("wait.noface"))
      expect(page).to have_css(highlighted("scan:pause"), wait: 10)
      expect(lightings).to eq(lit.merge("scan:pause" => 1))
    end

    it "推論が止まると「まばたきの読み取りが止まっています」が出て、項目は進まない。再開すると消えて、同じ項目の残りから続く" do
      start_camera_scan
      wait_for_fresh_highlight(water.key)
      lit = lightings

      camera_frames(false)
      expect(page).to have_content(t("wait.stalled"), wait: 10)
      expect(page).to have_css("[data-key='#{water.key}'][data-highlighted][data-waiting]")
      expect(lightings).to eq(lit)

      camera_frames(true)
      expect(page).to have_no_content(t("wait.stalled"))
      expect(page).to have_css(highlighted("scan:pause"), wait: 10)
      expect(lightings).to eq(lit.merge("scan:pause" => 1))
    end

    it "画面が隠れて戻ると先頭からやり直し、「カメラの準備をしています」が出る。結果が届くまで進まない" do
      start_camera_scan
      wait_for_fresh_highlight(water.key)

      # 本物のカメラのコントローラは、隠れたらカメラを止め、戻ったら取り直す（そのあいだは準備中を知らせる）
      camera_frames(false)
      hide_page
      expect(highlighted_key_now).to be_nil
      show_page
      camera_status("starting")

      expect(page).to have_content(t("wait.camera"))
      expect(page).to have_css("[data-key='#{tea.key}'][data-highlighted][data-waiting]")
      lit = lightings
      # 進まないことは、時間がたつのを待たないと確かめられない。先頭の持ち時間（1800ms）より長く待つ
      sleep 2.5
      expect(lightings).to eq(lit)
      expect(highlighted_key_now).to eq(tea.key)

      camera_status("running")
      camera_frames(true)
      expect(page).to have_no_content(t("wait.camera"))
      expect(page).to have_css(highlighted(water.key), wait: 10)
    end

    it "Space でも選べる（予備のキー）。確認の「はい」も Space で選んで送れ、完了のあとスキャンに戻る" do
      start_camera_scan

      select_when_highlighted(tea.key)
      expect(page).to have_content(t("confirm_question_html", name: "おちゃ"))
      select_when_highlighted("confirm:yes")

      expect(page).to have_content(t("done_html", name: "おちゃ"), wait: 10)
      expect(page).to have_css(highlighted(tea.key), wait: 10)
      expect(page).to have_css(highlighted(water.key), wait: 10)
    end

    it "目を閉じたまま Space で選ぶと確認には入るが、目を開けるまで「いいえ」は光り始めない（キーの安定待ちが明けても時計は進まない）" do
      start_camera_scan
      # 2 番目の「みず」まで進んだ（時計が動いた＝開眼を確かめ済み）ところで閉じて押す
      wait_for_fresh_highlight(water.key)

      camera_eyes(CLOSED_SCORE)
      press
      pressed_at = page.evaluate_script("performance.now()")
      expect(page).to have_content(t("confirm_question_html", name: "みず"))
      # 開眼を確かめるまで時計が止まり、1 秒で「目を開けると動き出します」が出る。
      # キーの安定待ち（300ms）が明けた時に時計が進んでいれば、それより前に「いいえ」が光っている
      expect(page).to have_content(t("wait.eyes"), wait: 10)
      expect(page).to have_no_css("[data-key^='confirm:'][data-highlighted]", wait: 0)
      expect(lightings.keys).not_to include("confirm:no", "confirm:yes")
      # 1 秒ほどで出るのは、画面の世代が変わったことを入力源が知り、準備中へ戻ったから。
      # 世代を入力源へ渡していなければ、閉眼中・決定待ちのまま、5 秒の休憩に入ってから出る
      expect(shown_waits["shown"].first["at"] - pressed_at).to be < 4000

      camera_eyes(OPEN_SCORE)
      expect(page).to have_css(highlighted("confirm:no"), wait: 10)
      expect(page).to have_no_content(t("wait.eyes"))
    end
  end
end
