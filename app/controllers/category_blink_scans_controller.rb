# カテゴリから選ぶまばたきスキャン画面。カテゴリを順に光らせ、選んだカテゴリの定型文を、同じ画面のまま順に光らせる
# （ページを移ると、iPad では音・声を介助者のタップで準備し直す必要があり、カメラも取り直しになるため）。
# 1 つのカテゴリの画面（BlinkScansController）と同じ決まり（CSP・GA を出さない・Turbo を使わない・no-store）を受け継ぎ、
# 同じ画面（blink_scans/show）で出す。ゲストも使える。ゲストは共有のカテゴリ・共有の定型文だけ。
class CategoryBlinkScansController < BlinkScansController
  def show
    categories = MessageCategory.for_user(current_user).order(:position, :id).to_a
    # スキャンの順番がぶれないよう、同じ position の時は id の順に固定する
    items = FlowItem.for_user(current_user).where(message_category_id: categories.map(&:id))
                    .order(:position, :id).group_by(&:message_category_id)
    # 定型文が 1 つも無いカテゴリは光らせない
    @scan_categories = categories.filter_map { |category| [ category, items[category.id] ] if items[category.id] }
    keep_url_private
    render "blink_scans/show"
  end
end
