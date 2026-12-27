require 'rails_helper'

# まばたきスキャン画面（1 つのカテゴリの定型文を順に光らせて選ぶ画面）。
# PR2 の時点では入口のリンクが無く、URL を知っている人だけが開ける。カメラは使わず、キー操作で選ぶ。
RSpec.describe "まばたきスキャン画面", type: :request do
  let(:user) { create(:user) }
  let(:other_user) { create(:user) }
  let(:shared_category) { create(:message_category, user: nil, name: "のみもの") }
  let!(:shared_item) { create(:flow_item, message_category: shared_category, user: nil, name: "おちゃ", position: 1) }

  def page
    Nokogiri::HTML(response.body)
  end

  # 画面に並ぶスキャン項目（定型文＋最後の「休止」）の [key, 名前]
  def scan_items
    page.css("[data-scan-target~='item']").map { |item| [ item["data-key"], item["data-name"] ] }
  end

  def start_button
    page.at_css("button[data-action~='scan#start']")
  end

  describe "GET /message_categories/:message_category_id/blink_scan" do
    context "ゲスト（未ログイン）の場合" do
      it "共有カテゴリは 200 で開け、共有の定型文と最後に「休止」が並び、開始ボタンがある" do
        get message_category_blink_scan_path(shared_category)

        expect(response).to have_http_status(:ok)
        # 「休止」にも読み上げる名前を付ける
        expect(scan_items).to eq([ [ shared_item.key, "おちゃ" ], [ "scan:pause", I18n.t("blink_scans.show.pause_item") ] ])
        expect(page.at_css("[data-key='scan:pause']")["data-kind"]).to eq("pause")
        expect(start_button).to be_present
      end

      it "共有カテゴリの中にあるユーザーの非公開の定型文は出ない" do
        create(:flow_item, message_category: shared_category, user: other_user, icon_color: "gray", name: "他人の秘密の定型文")

        get message_category_blink_scan_path(shared_category)

        expect(response.body).not_to include("他人の秘密の定型文")
        expect(scan_items.map(&:first)).to eq([ shared_item.key, "scan:pause" ])
      end

      it "ユーザーが作ったカテゴリは 404" do
        category = create(:message_category, user: other_user, icon_color: "gray")

        get message_category_blink_scan_path(category)

        expect(response).to have_http_status(:not_found)
      end

      it "存在しないカテゴリは 404" do
        get message_category_blink_scan_path(message_category_id: 0)
        expect(response).to have_http_status(:not_found)
      end
    end

    context "ログイン中のユーザーの場合" do
      before { sign_in user }

      it "共有カテゴリでは、共有の定型文と自分の定型文だけが並ぶ（他人の非公開は出ない）" do
        own = create(:flow_item, message_category: shared_category, user: user, icon_color: "gray", name: "自分の定型文", position: 2)
        create(:flow_item, message_category: shared_category, user: other_user, icon_color: "gray", name: "他人の秘密の定型文", position: 3)

        get message_category_blink_scan_path(shared_category)

        expect(response).to have_http_status(:ok)
        expect(scan_items.map(&:first)).to eq([ shared_item.key, own.key, "scan:pause" ])
        expect(response.body).not_to include("他人の秘密の定型文")
      end

      it "自分のカテゴリは開ける" do
        category = create(:message_category, user: user, icon_color: "gray")
        item = create(:flow_item, message_category: category, user: user, icon_color: "gray")

        get message_category_blink_scan_path(category)

        expect(response).to have_http_status(:ok)
        expect(scan_items.map(&:first)).to eq([ item.key, "scan:pause" ])
      end

      it "他人のカテゴリは 404" do
        category = create(:message_category, user: other_user, icon_color: "gray")
        create(:flow_item, message_category: category, user: other_user, icon_color: "gray")

        get message_category_blink_scan_path(category)

        expect(response).to have_http_status(:not_found)
      end
    end

    describe "並び順" do
      it "position の順、同じ position なら作った順（id の順）に固定する" do
        third = create(:flow_item, message_category: shared_category, user: nil, position: 5)
        fourth = create(:flow_item, message_category: shared_category, user: nil, position: 5)
        first = create(:flow_item, message_category: shared_category, user: nil, position: 0)

        get message_category_blink_scan_path(shared_category)

        expect(scan_items.map(&:first)).to eq([ first.key, shared_item.key, third.key, fourth.key, "scan:pause" ])
      end
    end

    describe "定型文が 0 件のカテゴリ" do
      it "始められない（その旨を出し、開始ボタンもスキャン項目も出さない）" do
        empty_category = create(:message_category, user: nil)

        get message_category_blink_scan_path(empty_category)

        expect(response).to have_http_status(:ok)
        expect(response.body).to include(I18n.t("blink_scans.show.empty"))
        expect(start_button).to be_nil
        expect(scan_items).to be_empty
        expect(page.at_css("[data-controller~='scan']")).to be_nil
        expect(page.at_css("[data-controller~='camera-switch']")).to be_nil
      end

      it "ゲストから見て 0 件（ユーザーの非公開の定型文しか無い共有カテゴリ）でも、始められない" do
        category = create(:message_category, user: nil)
        create(:flow_item, message_category: category, user: other_user, icon_color: "gray")

        get message_category_blink_scan_path(category)

        expect(response.body).to include(I18n.t("blink_scans.show.empty"))
        expect(start_button).to be_nil
      end
    end

    describe "定型文が多い時（介助者向けのお知らせ）" do
      def notice
        I18n.t("blink_scans.show.too_many", count: 11)
      end

      it "10 個までは何も出さない" do
        create_list(:flow_item, 9, message_category: shared_category, user: nil)

        get message_category_blink_scan_path(shared_category)

        expect(scan_items.size).to eq(11)
        expect(response.body).not_to include(I18n.t("blink_scans.show.too_many", count: 10))
      end

      it "10 個を超えたら、絞るか分けることをすすめる" do
        create_list(:flow_item, 10, message_category: shared_category, user: nil)

        get message_category_blink_scan_path(shared_category)

        expect(response.body).to include(notice)
        expect(start_button).to be_present
      end
    end

    describe "定型文の名前の出し方" do
      it "名前は文字として出す（HTML として解釈させない）" do
        shared_item.update!(name: "<script>alert(1)</script>")

        get message_category_blink_scan_path(shared_category)

        expect(response.body).not_to include("<script>alert(1)</script>")
        expect(scan_items.first).to eq([ shared_item.key, "<script>alert(1)</script>" ])
      end

      it "長い名前は一覧では 2 行までで切り、確認で出す全文は別に持つ" do
        long_name = "とてもながいていけいぶん" * 10
        shared_item.update!(name: long_name)

        get message_category_blink_scan_path(shared_category)

        item = page.at_css("[data-key='#{shared_item.key}']")
        expect(item["data-name"]).to eq(long_name)
        expect(item.at_css(".line-clamp-2").text.strip).to eq(long_name)
      end
    end

    describe "記録の送り先" do
      it "画面は POST /message_logs へ送る" do
        get message_category_blink_scan_path(shared_category)

        expect(page.at_css("[data-controller~='scan']")["data-scan-url-value"]).to eq(message_logs_path)
      end
    end

    describe "カメラ（まばたき入力）の欄" do
      def camera
        page.at_css("[data-controller~='camera-switch']")
      end

      it "「音を確かめて開始」があり、キー・タップの「開始」も今までどおりある" do
        get message_category_blink_scan_path(shared_category)

        expect(camera.at_css("button[data-action~='camera-switch#soundCheck']").text.strip).to eq(I18n.t("blink_scans.show.camera.sound_check"))
        expect(start_button).to be_present
      end

      it "推論の Worker はハッシュ付きの assets から、WASM とモデルは版付きの /mediapipe/ から読む（同じサイトの中だけ）" do
        get message_category_blink_scan_path(shared_category)

        expect(camera["data-camera-switch-worker-url-value"]).to match(%r{\A/assets/face_worker-\h+\.js\z})
        expect(camera["data-camera-switch-wasm-base-value"]).to eq("/mediapipe/tasks-vision/1.2.3/wasm")
        expect(camera["data-camera-switch-model-url-value"]).to eq("/mediapipe/models/face_landmarker-float16-1.task")
      end

      it "映像は端末の中だけで使い、保存も送信もしないことを、カメラを使う前に出す" do
        get message_category_blink_scan_path(shared_category)

        expect(camera.text).to include(I18n.t("blink_scans.show.camera.privacy"))
        expect(camera.at_css("video")["playsinline"]).not_to be_nil
        expect(camera.at_css("video")["muted"]).not_to be_nil
      end
    end

    describe "この画面の URL を外に渡さない・残さない" do
      before { get message_category_blink_scan_path(shared_category) }

      it "Referrer-Policy: no-referrer（出た先に、前にいたページとしてこの URL を渡さない）" do
        expect(response.headers["Referrer-Policy"]).to eq("no-referrer")
      end

      it "Cache-Control: no-store" do
        expect(response.headers["Cache-Control"]).to eq("no-store")
      end
    end

    # CSP はこの画面だけ。今は report-only（止めずに違反を知らせるだけ）。強制に切り替えるのは PR3c の公開判定
    describe "CSP（report-only）" do
      def csp_directives(header)
        header.split(";").to_h do |directive|
          name, *values = directive.split
          [ name, values ]
        end
      end

      it "report-only の CSP が付き、強制の CSP は付かない" do
        get message_category_blink_scan_path(shared_category)

        expect(response.headers["Content-Security-Policy"]).to be_nil
        expect(csp_directives(response.headers["Content-Security-Policy-Report-Only"])).to eq(
          "default-src" => [ "'self'" ],
          "script-src" => [ "'self'", "'wasm-unsafe-eval'" ],
          "worker-src" => [ "'self'" ],
          "connect-src" => [ "'self'" ],
          "media-src" => [ "'self'" ],
          "img-src" => [ "'self'", "data:" ],
          "style-src" => [ "'self'", "https://fonts.googleapis.com" ],
          "font-src" => [ "'self'", "https://fonts.gstatic.com" ],
          "object-src" => [ "'none'" ],
          "base-uri" => [ "'self'" ],
          "frame-ancestors" => [ "'none'" ]
        )
      end

      it "合図の音（audio 要素で鳴らす 4 つ）は、同じサイトから 1 秒未満の WAV で配る" do
        %w[pon cue finish alert].each do |name|
          get "/blink/sounds/#{name}.wav"

          expect(response).to have_http_status(:ok)
          expect(response.body.byteslice(0, 4)).to eq("RIFF")
          expect(response.body.byteslice(8, 4)).to eq("WAVE")
          rate, bytes = response.body.unpack("x24V x12V")
          expect(bytes.to_f / (rate * 2)).to be < 1.0
        end
      end

      it "ふつうの画面（定型文一覧）には CSP が付かない" do
        get message_category_flow_items_path(shared_category)

        expect(response.headers["Content-Security-Policy-Report-Only"]).to be_nil
        expect(response.headers["Content-Security-Policy"]).to be_nil
      end
    end

    describe "Permissions-Policy" do
      it "カメラはこのサイトだけ、マイクと位置情報は使わない" do
        get message_category_blink_scan_path(shared_category)

        expect(response.headers["Permissions-Policy"]).to eq("camera=(self), microphone=(), geolocation=()")
        expect(response.headers["Feature-Policy"]).to be_nil
      end
    end

    describe "Turbo を使わない（出る時は必ずページを読み込み直す）" do
      it "画面全体に data-turbo=false が付き、turbo-visit-control が reload になっている" do
        get message_category_blink_scan_path(shared_category)

        expect(page.at_css("body")["data-turbo"]).to eq("false")
        expect(page.at_css("meta[name='turbo-visit-control']")["content"]).to eq("reload")
        expect(page.css("body a[href]")).not_to be_empty
        expect(page.css("body a[href]")).to all(satisfy { |link| link.ancestors("[data-turbo='false']").any? })
      end

      it "ふつうの画面（定型文一覧）には付かない" do
        get message_category_flow_items_path(shared_category)

        expect(page.at_css("body")["data-turbo"]).to be_nil
        expect(page.at_css("meta[name='turbo-visit-control']")).to be_nil
      end
    end

    # GA のタグは「本番で、計測 ID がある時」だけ出る。テスト環境のままでは、どの画面にも出ないので比べられない。
    # ここだけ本番のふりをしてダミーの ID を入れ、「ふつうの画面には出て、スキャン画面には出ない」を比べる。
    describe "GA（アクセス解析）を出さない" do
      before do
        allow(Rails.env).to receive(:production?).and_return(true)
        stub_const("ENV", ENV.to_h.merge("GA_MEASUREMENT_ID" => "G-DUMMY12345"))
      end

      it "ふつうの画面（定型文一覧）には GA のタグが出る" do
        get message_category_flow_items_path(shared_category)

        expect(response.body).to include("googletagmanager.com/gtag/js?id=G-DUMMY12345")
      end

      it "スキャン画面には GA のタグも計測 ID も出ない" do
        get message_category_blink_scan_path(shared_category)

        expect(response).to have_http_status(:ok)
        expect(response.body).not_to include("googletagmanager")
        expect(response.body).not_to include("gtag")
        expect(response.body).not_to include("G-DUMMY12345")
      end
    end
  end

  # 入口のリンクは、各カテゴリの定型文一覧の上だけに置く（ページを読み込み直して入る）
  describe "入口のリンク" do
    let(:blink_scan_url) { message_category_blink_scan_path(shared_category) }

    def entry_link
      Nokogiri::HTML(response.body).at_css("a[href='#{blink_scan_url}']")
    end

    def expect_no_entry_link(path)
      get path
      expect(response).to have_http_status(:ok)
      expect(response.body).not_to include("blink_scan")
    end

    it "ゲスト: 定型文一覧の上に「まばたきで選ぶ」があり、Turbo を使わずにスキャン画面へ移る" do
      get message_category_flow_items_path(shared_category)

      expect(entry_link.text.strip).to include(I18n.t("flow_items.index.blink_scan"))
      expect(entry_link["data-turbo"]).to eq("false")
    end

    it "ログイン中: 自分のカテゴリの定型文一覧にも出る" do
      sign_in user
      category = create(:message_category, user: user, icon_color: "gray")
      create(:flow_item, message_category: category, user: user, icon_color: "gray")

      get message_category_flow_items_path(category)

      link = Nokogiri::HTML(response.body).at_css("a[href='#{message_category_blink_scan_path(category)}']")
      expect(link["data-turbo"]).to eq("false")
    end

    it "定型文が 0 件のカテゴリには出さない（ゲストから見て 0 件の時も）" do
      empty_category = create(:message_category, user: nil)
      only_private = create(:message_category, user: nil)
      create(:flow_item, message_category: only_private, user: other_user, icon_color: "gray")

      [ empty_category, only_private ].each do |category|
        get message_category_flow_items_path(category)
        expect(response).to have_http_status(:ok)
        expect(response.body).not_to include("blink_scan")
      end
    end

    it "スキャン画面が 404 になるカテゴリ（他人のカテゴリ）は、定型文一覧も 404 で、入口は出ない" do
      category = create(:message_category, user: other_user, icon_color: "gray")
      create(:flow_item, message_category: category, user: other_user, icon_color: "gray")

      get message_category_flow_items_path(category)
      expect(response).to have_http_status(:not_found)
      get message_category_blink_scan_path(category)
      expect(response).to have_http_status(:not_found)
    end

    it "ゲストが見るほかの画面（トップ・カテゴリ一覧・確認・完了・使い方）には無い" do
      [
        root_path,
        message_categories_path,
        confirm_message_category_flow_item_path(shared_category, shared_item),
        message_completion_path,
        guide_path
      ].each { |path| expect_no_entry_link(path) }
    end

    it "ログイン中に見るほかの画面（カテゴリ一覧・確認・完了・記録一覧・設定）には無い" do
      sign_in user
      create(:flow_item, message_category: shared_category, user: user, icon_color: "gray")

      [
        message_categories_path,
        confirm_message_category_flow_item_path(shared_category, shared_item),
        message_completion_path,
        message_logs_path,
        settings_path
      ].each { |path| expect_no_entry_link(path) }
    end
  end
end
