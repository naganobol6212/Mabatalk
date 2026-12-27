require 'rails_helper'

# カテゴリから選ぶまばたきスキャン画面（カテゴリ → 項目の 2 段）。入口はカテゴリ一覧の上。
# 1 つのカテゴリの画面（blink_scans_spec.rb）と同じ決まり（CSP・GA を出さない・Turbo を使わない・no-store）で出す。
# 名前は種データ（db/seeds.rb の「体調」など）と重ならない物にする（種データ入りのテスト DB でも、名前の重なりで落ちない）。
RSpec.describe "カテゴリから選ぶまばたきスキャン画面", type: :request do
  let(:user) { create(:user) }
  let(:other_user) { create(:user) }
  let!(:body) { create(:message_category, user: nil, name: "からだ", position: 1) }
  let!(:drink) { create(:message_category, user: nil, name: "のみもの", position: 2) }
  let!(:pain) { create(:flow_item, message_category: body, user: nil, name: "いたい", position: 1) }
  let!(:hard) { create(:flow_item, message_category: body, user: nil, name: "くるしい", position: 2) }
  let!(:tea) { create(:flow_item, message_category: drink, user: nil, name: "おちゃ", position: 1) }

  def page
    Nokogiri::HTML(response.body)
  end

  # カテゴリの段に並ぶ物の [key, 名前, kind]
  def categories
    page.css("[data-scan-target~='category']").map { |element| [ element["data-key"], element["data-name"], element["data-kind"] ] }
  end

  # そのカテゴリの項目の段に並ぶ物の [key, 名前, kind]
  def items_of(category)
    page.css("[data-scan-target~='item'][data-category='category:#{category.key}']")
        .map { |element| [ element["data-key"], element["data-name"], element["data-kind"] ] }
  end

  def scan_t(key)
    I18n.t("blink_scans.show.#{key}")
  end

  def stage_items(category, *items)
    items.map { |item| [ item.key, item.name, nil ] } + [
      [ "scan:back:#{category.key}", scan_t("back_to_categories"), "back" ],
      [ "scan:pause:#{category.key}", scan_t("pause_item"), "pause" ]
    ]
  end

  describe "GET /message_categories/blink_scan" do
    context "ゲスト（未ログイン）の場合" do
      it "共有のカテゴリが並び順に光り、最後に「休止」。各カテゴリの項目の段は、共有の項目・「カテゴリへ戻る」・「休止」" do
        get blink_scan_message_categories_path

        expect(response).to have_http_status(:ok)
        expect(categories).to eq([
          [ "category:#{body.key}", "からだ", nil ],
          [ "category:#{drink.key}", "のみもの", nil ],
          [ "scan:pause", scan_t("pause_item"), "pause" ]
        ])
        expect(items_of(body)).to eq(stage_items(body, pain, hard))
        expect(items_of(drink)).to eq(stage_items(drink, tea))
        expect(page.at_css("button[data-action~='scan#start']")).to be_present
        expect(page.at_css("[data-controller~='scan']")["data-scan-url-value"]).to eq(message_logs_path)
      end

      it "ユーザーのカテゴリ・ユーザーの非公開の項目は出ない" do
        others = create(:message_category, user: other_user, icon_color: "gray", name: "他人のカテゴリ")
        create(:flow_item, message_category: others, user: other_user, icon_color: "gray", name: "他人の項目")
        create(:flow_item, message_category: body, user: other_user, icon_color: "gray", name: "他人の秘密の項目")

        get blink_scan_message_categories_path

        expect(response.body).not_to include("他人のカテゴリ", "他人の項目", "他人の秘密の項目")
        expect(items_of(body)).to eq(stage_items(body, pain, hard))
      end

      it "項目が 1 つも無いカテゴリ（ゲストから見て 0 件の時も）は光らせない" do
        empty = create(:message_category, user: nil, name: "からっぽ", position: 3)
        only_private = create(:message_category, user: nil, name: "非公開だけ", position: 4)
        create(:flow_item, message_category: only_private, user: other_user, icon_color: "gray")

        get blink_scan_message_categories_path

        expect(categories.map(&:first)).to eq([ "category:#{body.key}", "category:#{drink.key}", "scan:pause" ])
        expect(response.body).not_to include(empty.key, only_private.key)
      end

      it "ほかの人のカテゴリは、中に共有の項目があっても出ない（カテゴリの側でも絞る）" do
        others = create(:message_category, user: other_user, icon_color: "gray", name: "他人のカテゴリ")
        shared_in_others = create(:flow_item, message_category: others, user: nil, name: "他人のカテゴリの共有項目")

        get blink_scan_message_categories_path

        expect(response.body).not_to include("他人のカテゴリ", others.key, shared_in_others.key)
      end

      it "どのカテゴリにも項目が無い時は、始められない（その旨を出し、開始ボタンも光らせる物も出さない）" do
        FlowItem.delete_all

        get blink_scan_message_categories_path

        expect(response).to have_http_status(:ok)
        expect(response.body).to include(scan_t("categories_empty"))
        expect(page.at_css("button[data-action~='scan#start']")).to be_nil
        expect(categories).to be_empty
      end
    end

    context "ログイン中のユーザーの場合" do
      before { sign_in user }

      it "共有のカテゴリと自分のカテゴリが並び、共有のカテゴリには自分の項目も入る（他人の物は出ない）" do
        own = create(:message_category, user: user, icon_color: "gray", name: "自分のカテゴリ", position: 5)
        own_item = create(:flow_item, message_category: own, user: user, icon_color: "gray", name: "自分の項目")
        mine_in_shared = create(:flow_item, message_category: body, user: user, icon_color: "gray", name: "自分の追加", position: 3)
        others = create(:message_category, user: other_user, icon_color: "gray", name: "他人のカテゴリ", position: 6)
        create(:flow_item, message_category: others, user: other_user, icon_color: "gray")
        create(:flow_item, message_category: body, user: other_user, icon_color: "gray", name: "他人の秘密の項目", position: 4)

        get blink_scan_message_categories_path

        expect(categories.map(&:first)).to eq([ "category:#{body.key}", "category:#{drink.key}", "category:#{own.key}", "scan:pause" ])
        expect(items_of(body)).to eq(stage_items(body, pain, hard, mine_in_shared))
        expect(items_of(own)).to eq(stage_items(own, own_item))
        expect(response.body).not_to include("他人のカテゴリ", "他人の秘密の項目")
      end

      it "ほかの人のカテゴリは、中に共有の項目があっても出ない（カテゴリの側でも絞る）" do
        others = create(:message_category, user: other_user, icon_color: "gray", name: "他人のカテゴリ")
        shared_in_others = create(:flow_item, message_category: others, user: nil, name: "他人のカテゴリの共有項目")

        get blink_scan_message_categories_path

        expect(response.body).not_to include("他人のカテゴリ", others.key, shared_in_others.key)
      end
    end

    describe "始めの読み上げとカメラ欄の案内（カテゴリの段に合う文）" do
      def speech_value
        JSON.parse(page.at_css("[data-controller~='scan']")["data-scan-speech-value"])
      end

      it "カテゴリから選ぶ画面は、はじめにカテゴリが光ることを伝える文にする" do
        get blink_scan_message_categories_path

        expect(speech_value["intro"]).to eq(scan_t("speech.categories_intro"))
        expect(page.at_css("[data-controller~='camera-switch']").text).to include(scan_t("camera.categories_how_to_select"))
        expect(page.at_css("[data-controller~='camera-switch']").text).not_to include(scan_t("camera.how_to_select"))
      end

      it "1 つのカテゴリの画面の文は変えない" do
        get message_category_blink_scan_path(body)

        expect(speech_value["intro"]).to eq(scan_t("speech.intro"))
        expect(page.at_css("[data-controller~='camera-switch']").text).to include(scan_t("camera.how_to_select"))
        expect(response.body).not_to include(scan_t("speech.categories_intro"))
      end
    end

    it "カテゴリ・項目の名前は文字として出す（HTML として解釈させない）" do
      create(:flow_item, message_category: body, user: nil, name: "<b>太字</b>", position: 3)

      get blink_scan_message_categories_path

      expect(response.body).not_to include("<b>太字</b>")
    end

    it "整数の ID を画面に出さない（カテゴリも項目も UUID の key で見分ける）" do
      get blink_scan_message_categories_path

      keys = page.css("[data-scan-target~='highlightable']").map { |element| element["data-key"] }
      expect(keys).to all(satisfy { |key| key.start_with?("scan:", "confirm:", "category:") || key.match?(/\A\h{8}-/) })
      expect(page.css("[data-category]").map { |element| element["data-category"] }.uniq)
        .to contain_exactly("category:#{body.key}", "category:#{drink.key}")
    end

    describe "1 つのカテゴリの画面と同じ決まり" do
      it "Referrer-Policy: no-referrer・Cache-Control: no-store" do
        get blink_scan_message_categories_path

        expect(response.headers["Referrer-Policy"]).to eq("no-referrer")
        expect(response.headers["Cache-Control"]).to eq("no-store")
      end

      it "CSP は 1 つのカテゴリの画面と同じ report-only で、強制の CSP は付かない" do
        get message_category_blink_scan_path(body)
        single = response.headers["Content-Security-Policy-Report-Only"]

        get blink_scan_message_categories_path

        expect(response.headers["Content-Security-Policy"]).to be_nil
        expect(response.headers["Content-Security-Policy-Report-Only"]).to eq(single)
      end

      it "Turbo を使わない（画面全体に data-turbo=false、turbo-visit-control が reload）。戻る先はカテゴリ一覧" do
        get blink_scan_message_categories_path

        expect(page.at_css("body")["data-turbo"]).to eq("false")
        expect(page.at_css("meta[name='turbo-visit-control']")["content"]).to eq("reload")
        expect(page.at_css("main a[href='#{message_categories_path}']").text.strip).to eq(scan_t("back_to_categories_list"))
      end

      it "GA のタグも計測 ID も出ない" do
        allow(Rails.env).to receive(:production?).and_return(true)
        stub_const("ENV", ENV.to_h.merge("GA_MEASUREMENT_ID" => "G-DUMMY12345"))

        get blink_scan_message_categories_path

        expect(response).to have_http_status(:ok)
        expect(response.body).not_to include("googletagmanager", "G-DUMMY12345")
      end

      it "カメラ（まばたき入力）の欄と「項目の読み上げ」がある" do
        get blink_scan_message_categories_path

        expect(page.at_css("[data-controller~='camera-switch'] button[data-action~='camera-switch#soundCheck']")).to be_present
        expect(page.at_css("button[data-action~='scan#toggleItemSpeech']")).to be_present
      end
    end
  end

  describe "入口（カテゴリ一覧の上の「まばたきで選ぶ」）" do
    def entry_link
      Nokogiri::HTML(response.body).at_css("a[href='#{blink_scan_message_categories_path}']")
    end

    it "ゲスト: 定型文の画面と同じ文言で、Turbo を使わずに入る" do
      get message_categories_path

      expect(I18n.t("message_categories.index.blink_scan")).to eq(I18n.t("flow_items.index.blink_scan"))
      expect(entry_link.text).to include(I18n.t("message_categories.index.blink_scan"))
      expect(entry_link["data-turbo"]).to eq("false")
    end

    it "ログイン中も出る" do
      sign_in user

      get message_categories_path

      expect(entry_link["data-turbo"]).to eq("false")
    end

    it "ゲストから見える項目が 1 つも無い時（ほかの人の項目だけ）は出さない（入口の判定でも項目を絞る）" do
      FlowItem.delete_all
      create(:flow_item, message_category: body, user: other_user, icon_color: "gray")

      get message_categories_path

      expect(response).to have_http_status(:ok)
      expect(entry_link).to be_nil
    end

    it "どのカテゴリにも項目が無い時は出さない" do
      FlowItem.delete_all

      get message_categories_path

      expect(response).to have_http_status(:ok)
      expect(entry_link).to be_nil
    end
  end
end
