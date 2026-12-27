# 文字盤（あいうえお表）で作った文の記録。JSON だけ。ログイン中だけ保存する
# （ログインしていない時は、画面がサーバーへ送らない。自由な言葉なので、保存しないなら送らない）。
# 送り直しでも同じ送信ID が来るので、二重に記録しない（MessageLogsController#create_json と同じ決まり）。
# 送られた文（kana_text）は、サーバーのログに残さない（config/initializers/filter_parameter_logging.rb）
class KanaMessagesController < ApplicationController
  before_action :authenticate_user!

  def create
    response.headers["Cache-Control"] = "no-store"

    submission_id = params[:submission_id].to_s.strip.downcase
    unless submission_id.match?(MessageLog::SUBMISSION_ID_FORMAT)
      return render json: { error: "invalid_submission_id" }, status: :unprocessable_entity
    end

    text = KanaText.normalize(params[:kana_text])
    return render json: { error: "invalid_text" }, status: :unprocessable_entity unless KanaText.valid?(text)

    existing = current_user.message_logs.find_by(submission_id: submission_id)
    return render_existing(existing, text) if existing

    log = current_user.message_logs.create!(kind: :kana, flow_item_name: text, submission_id: submission_id)
    render json: { name: log.flow_item_name, saved_to_history: true }, status: :created
  rescue ActiveRecord::RecordNotUnique, ActiveRecord::RecordInvalid => e
    # 同じ送信がほぼ同時に 2 つ届き、もう一方が先に保存した時だけここで受ける。ほかの検査エラーは隠さない
    raise if e.is_a?(ActiveRecord::RecordInvalid) && !e.record.errors.of_kind?(:submission_id, :taken)

    render_existing(current_user.message_logs.find_by!(submission_id: submission_id), text)
  end

  private

  def render_existing(log, text)
    if log.kind_kana? && log.flow_item_name == text
      render json: { name: log.flow_item_name, saved_to_history: true, already_saved: true }, status: :ok
    else
      render json: { error: "submission_id_conflict" }, status: :conflict
    end
  end
end
