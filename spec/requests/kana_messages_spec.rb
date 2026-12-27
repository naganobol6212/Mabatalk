require 'rails_helper'

# 文字盤（あいうえお表）で作った文の記録。ログイン中だけ保存する（ログインしていない時は、画面がサーバーへ送らない）
RSpec.describe "KanaMessages", type: :request do
  def post_kana(text, submission_id, headers: {})
    post kana_messages_path,
         params: { kana_text: text, submission_id: submission_id }.compact.to_json,
         headers: { "Content-Type" => "application/json", "Accept" => "application/json" }.merge(headers)
  end

  let(:sid) { SecureRandom.uuid }
  let(:user) { create(:user) }
  let(:other_user) { create(:user) }

  context "ログインしていない時" do
    it "401 で、記録は増えない" do
      expect { post_kana("みず", sid) }.not_to change(MessageLog, :count)
      expect(response).to have_http_status(:unauthorized)
    end
  end

  context "ログイン中" do
    before { sign_in user }

    it "201 で文と「履歴に保存した」を返し、文字盤の記録が 1 件増える" do
      expect { post_kana("みずがのみたい", sid) }.to change { user.message_logs.count }.by(1)

      expect(response).to have_http_status(:created)
      expect(response.parsed_body).to eq("name" => "みずがのみたい", "saved_to_history" => true)
      log = user.message_logs.last
      expect(log).to have_attributes(
        kind: "kana", flow_item: nil, flow_item_name: "みずがのみたい", submission_id: sid,
        message_category_name: I18n.t("message_logs.kana.category_name")
      )
    end

    it "応答をキャッシュさせない（Cache-Control: no-store）" do
      post_kana("みず", sid)
      expect(response.headers["Cache-Control"]).to eq("no-store")
    end

    it "全角の空白・長音を含む文も保存できる" do
      post_kana("らーめん　たべたい", sid)
      expect(response).to have_http_status(:created)
    end

    it "同じ送信IDで同じ文を 2 回送っても記録は 1 件。2 回目は 200 で「保存済み」" do
      post_kana("みず", sid)
      expect { post_kana("みず", sid) }.not_to change(MessageLog, :count)
      expect(response).to have_http_status(:ok)
      expect(response.parsed_body).to eq("name" => "みず", "saved_to_history" => true, "already_saved" => true)
    end

    it "同じ送信IDで別の文が来たら 409 で、記録は増えない" do
      post_kana("みず", sid)
      expect { post_kana("おちゃ", sid) }.not_to change(MessageLog, :count)
      expect(response).to have_http_status(:conflict)
    end

    it "同じ送信IDの定型文の記録があれば 409（定型文の記録を文字盤の文として返さない）" do
      flow_item = create(:flow_item, user: nil, name: "みず")
      create(:message_log, user: user, flow_item: flow_item, submission_id: sid)
      expect { post_kana("みず", sid) }.not_to change(MessageLog, :count)
      expect(response).to have_http_status(:conflict)
    end

    it "ほかの人が同じ送信IDを使っていても、それぞれ記録される" do
      MessageLog.create!(user: other_user, kind: :kana, flow_item_name: "みず", submission_id: sid)
      expect { post_kana("みず", sid) }.to change { user.message_logs.count }.by(1)
      expect(response).to have_http_status(:created)
    end

    {
      "空" => "",
      "カタカナ" => "ミズ",
      "漢字" => "水",
      "半角の空白" => "み ず",
      "頭が空白" => "　みず",
      "空白が続く" => "み　　ず",
      "41 文字" => "あ" * 41,
      "表に無い小さい文字" => "ゎ",
      "改行" => "み\nず"
    }.each do |label, text|
      it "#{label}の文は 422 で、記録は増えない" do
        expect { post_kana(text, sid) }.not_to change(MessageLog, :count)
        expect(response).to have_http_status(:unprocessable_entity)
        expect(response.parsed_body).to eq("error" => "invalid_text")
      end
    end

    it "文が無い時も 422" do
      post kana_messages_path, params: { submission_id: sid }.to_json,
                               headers: { "Content-Type" => "application/json", "Accept" => "application/json" }
      expect(response).to have_http_status(:unprocessable_entity)
    end

    it "40 文字ちょうどは保存できる" do
      post_kana("あ" * 40, sid)
      expect(response).to have_http_status(:created)
    end

    [ nil, "", "abc", "#{SecureRandom.uuid}x" ].each do |bad|
      it "送信IDが #{bad.inspect} だと 422 で、記録は増えない" do
        expect { post_kana("みず", bad) }.not_to change(MessageLog, :count)
        expect(response).to have_http_status(:unprocessable_entity)
        expect(response.parsed_body).to eq("error" => "invalid_submission_id")
      end
    end

    it "文の終わりの空白は落として保存する（画面も送る前に落とす。同じ決まり）" do
      post_kana("みず　", sid)
      expect(response).to have_http_status(:created)
      expect(response.parsed_body).to eq("name" => "みず", "saved_to_history" => true)
      expect(user.message_logs.last.flow_item_name).to eq("みず")
    end

    it "終わりの空白だけが違う送り直しは、同じ文として 200（保存済み）" do
      post_kana("みず", sid)
      expect { post_kana("みず　", sid) }.not_to change(MessageLog, :count)
      expect(response).to have_http_status(:ok)
    end

    # 2 つの送信がほぼ同時に届いた時の並びを作る（message_logs_spec.rb と同じ作り）:
    # こちらが「この送信ID の記録はまだ無い」と確かめた直後に、もう一方が先に保存する。
    describe "同じ送信が同時に 2 回届いた時" do
      def other_request_saves_first(text)
        raced = false
        allow_any_instance_of(MessageLog.const_get(:ActiveRecord_Associations_CollectionProxy))
          .to receive(:find_by).and_wrap_original do |original, *args|
            found = original.call(*args)
            unless raced
              MessageLog.insert!({ user_id: user.id, kind: MessageLog.kinds[:kana], flow_item_name: text, submission_id: sid })
            end
            raced = true
            found
          end
      end

      it "モデルの検査が気づいたら、同じ文なら先の記録を 200 で返し、記録は 1 件だけ" do
        other_request_saves_first("みず")
        expect { post_kana("みず", sid) }.to change(MessageLog, :count).by(1)
        expect(response).to have_http_status(:ok)
        expect(response.parsed_body).to eq("name" => "みず", "saved_to_history" => true, "already_saved" => true)
      end

      it "モデルの検査もすり抜けたら DB の一意制約が止め、同じ文なら 200" do
        other_request_saves_first("みず")
        allow_any_instance_of(MessageLog).to receive(:valid?).and_return(true)
        expect { post_kana("みず", sid) }.to change(MessageLog, :count).by(1)
        expect(response).to have_http_status(:ok)
      end

      it "先に保存されたのが別の文なら 409" do
        other_request_saves_first("おちゃ")
        expect { post_kana("みず", sid) }.to change(MessageLog, :count).by(1)
        expect(response).to have_http_status(:conflict)
      end
    end

    it "送った文は、サーバーのログに残らない（パラメーターを伏せる）" do
      filter = ActiveSupport::ParameterFilter.new(Rails.application.config.filter_parameters)
      expect(filter.filter("kana_text" => "みず")).to eq("kana_text" => "[FILTERED]")
    end

    it "履歴の画面に、文と「文字で伝える」が出る。今までの定型文の記録の表示も変わらない" do
      flow_item = create(:flow_item, user: nil, name: "おちゃ")
      create(:message_log, user: user, flow_item: flow_item)
      post_kana("みずがのみたい", sid)

      get message_logs_path
      expect(response.body).to include("みずがのみたい", I18n.t("message_logs.kana.category_name"), "おちゃ")
    end

    it "ほかの人の履歴には出ない" do
      post_kana("みずがのみたい", sid)
      sign_in other_user
      get message_logs_path
      expect(response.body).not_to include("みずがのみたい")
    end
  end
end
