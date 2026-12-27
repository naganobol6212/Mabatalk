require 'rails_helper'

# 文字盤（あいうえお表）の画面。入口のリンクはまだ置かず、URL を知っている人だけが開ける。
# まばたきスキャン画面と同じ決まり（CSP・GA を出さない・Turbo を使わない・no-store）を受け継ぐ
RSpec.describe "文字盤（あいうえお表）の画面", type: :request do
  def page
    Nokogiri::HTML(response.body)
  end

  def keys
    page.css("[data-scan-target~='highlightable']").map { |element| element["data-key"] }
  end

  it "ゲストでも開け、表（操作 → あ〜わ行 → 記号の組と、その文字）・「もどる」・開始ボタンがある" do
    get kana_board_path

    expect(response).to have_http_status(:ok)
    groups = page.css("[data-scan-target~='kanaGroup']").map { |element| element["data-key"] }
    expect(groups).to eq(%w[ops a ka sa ta na ha ma ya ra wa symbols].map { |key| "kana:group:#{key}" })
    expect(keys).to include("kana:char:あ", "kana:char:ん", "kana:char:ー", "kana:mark:dakuten", "kana:space", "kana:op:send", "kana:back")
    expect(page.at_css("button[data-action~='scan#start']")).to be_present
  end

  it "始める前の説明は、タップ・キーとまばたき（下の「音を確かめて開始」）の両方の始め方を書く。カメラの準備中は出さない" do
    get kana_board_path

    intro = page.at_css("[data-scan-target~='panel'][data-screens='idle']")
    expect(intro.text).to include("「#{I18n.t('blink_scans.show.start')}」", "「#{I18n.t('blink_scans.show.camera.sound_check')}」")
    expect(intro).to have_attribute("data-hide-during-camera-setup")
  end

  it "40 文字に届いた時の知らせ（画面）を置き、ふだんは隠しておく" do
    get kana_board_path

    note = page.at_css("[data-scan-target~='fullNote']")
    expect(note).to be_present
    expect(note["hidden"]).not_to be_nil
    expect(note.text.strip).to eq(I18n.t("kana_boards.show.speech.rejected.full"))
  end

  it "光る物には、読む名前（data-name）と、大きく出す名前（data-label）がある。行は「あ」「か」と短く読む" do
    get kana_board_path

    named = page.css("[data-scan-target~='highlightable']").reject { |element| element["data-key"].start_with?("confirm:") }
    expect(named).to all(satisfy { |element| element["data-name"].present? && element["data-label"].present? })
    expect(page.at_css("[data-key='kana:group:a']")["data-name"]).to eq("あ")
    expect(page.at_css("[data-key='kana:group:ops']")["data-name"]).to eq(I18n.t("kana_boards.show.names.ops.speech"))
    expect(page.at_css("[data-key='kana:char:ー']")["data-name"]).to eq(I18n.t("kana_boards.show.names.longVowel.speech"))
  end

  it "記録の送り先は POST /kana_messages。ログインしていない時は送らない印（signed-in が false）を付ける" do
    get kana_board_path
    scan = page.at_css("[data-controller~='scan']")
    expect(scan["data-scan-url-value"]).to eq(kana_messages_path)
    expect(scan["data-scan-kana-value"]).to eq("true")
    expect(scan["data-scan-signed-in-value"]).to eq("false")

    sign_in create(:user)
    get kana_board_path
    expect(page.at_css("[data-controller~='scan']")["data-scan-signed-in-value"]).to eq("true")
  end

  describe "カメラの欄（まばたき入力）" do
    def camera
      page.at_css("[data-controller~='camera-switch']")
    end

    it "まばたきスキャン画面と同じカメラの欄を、表の下に置く。選び方・スキャン中の案内・映像と文の扱いは文字盤の文" do
      get kana_board_path

      expect(camera).to be_present
      expect(camera["data-camera-switch-worker-url-value"]).to include("face_worker")
      expect(camera.text).to include(I18n.t("kana_boards.show.camera.how_to_select"), I18n.t("kana_boards.show.camera.running_hint"),
                                     I18n.t("kana_boards.show.camera.privacy"), I18n.t("blink_scans.show.camera.sound_check"),
                                     I18n.t("blink_scans.show.camera.practice.start_scan"), I18n.t("blink_scans.show.camera.switch_to_tap"))
      expect(camera.text).not_to include(I18n.t("blink_scans.show.camera.how_to_select"))
      order = page.css("[data-scan-target~='board'], [data-controller~='camera-switch']").map { |element| element["data-controller"] || "board" }
      expect(order).to eq([ "board", "camera-switch" ])
    end

    it "カメラの準備（音の確認〜練習）の間は、表を隠してカメラの欄を上に寄せる" do
      get kana_board_path
      expect(page.at_css("[data-scan-target~='board']")).to have_attribute("data-hide-during-camera-setup")
    end

    it "スキャンはカメラのイベントを受け、カメラはスキャンの札（scan:tag）を受ける" do
      get kana_board_path
      actions = page.at_css("[data-controller~='scan']")["data-action"]
      %w[status frame start stop setup lost].each { |name| expect(actions).to include("camera-switch:#{name}@document->scan#") }
      expect(camera["data-action"]).to include("scan:tag@document->camera-switch#tagged", "scan:stopped@document->camera-switch#scanStopped")
    end

    it "カメラで始めた時の読み上げ・確認の案内・待ちの理由を置く" do
      get kana_board_path
      speech = JSON.parse(page.at_css("[data-controller~='scan']")["data-scan-speech-value"])
      expect(speech["intro"]).to eq(I18n.t("kana_boards.show.speech.intro"))
      expect(page.at_css("[data-scan-target~='blinkHint']")).to be_present
      reasons = page.css("[data-scan-target~='waitReason']").map { |element| element["data-reason"] }
      expect(reasons).to eq(%w[camera noface eyes stalled])
    end
  end

  it "URL を外に渡さない・残さない（Referrer-Policy: no-referrer・Cache-Control: no-store）・report-only の CSP" do
    get kana_board_path
    expect(response.headers["Referrer-Policy"]).to eq("no-referrer")
    expect(response.headers["Cache-Control"]).to eq("no-store")
    expect(response.headers["Content-Security-Policy-Report-Only"]).to include("default-src 'self'")
    expect(response.headers["Content-Security-Policy"]).to be_nil
  end

  it "Turbo を使わない" do
    get kana_board_path
    expect(page.at_css("body")["data-turbo"]).to eq("false")
    expect(page.at_css("meta[name='turbo-visit-control']")["content"]).to eq("reload")
  end

  it "GA のタグを出さない" do
    allow(Rails.env).to receive(:production?).and_return(true)
    stub_const("ENV", ENV.to_h.merge("GA_MEASUREMENT_ID" => "G-DUMMY12345"))
    get kana_board_path
    expect(response.body).not_to include("googletagmanager", "G-DUMMY12345")
  end

  it "入口のリンクは、どの画面にも置かない" do
    sign_in create(:user)
    [ root_path, message_categories_path, guide_path, settings_path ].each do |path|
      get path
      expect(response.body).not_to include(kana_board_path)
    end
  end
end
