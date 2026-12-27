class MessageLog < ApplicationRecord
  # 送信ID の形: 8-4-4-4-12 桁の 16 進数（ブラウザの crypto.randomUUID() が作る形）
  SUBMISSION_ID_FORMAT = /\A\h{8}-\h{4}-\h{4}-\h{4}-\h{12}\z/
  # 文字盤の記録に入れる、決まったアイコンと色（履歴の画面の見た目。lib/icon_definitions.rb の色の名前）
  KANA_ICON = "edit_note".freeze
  KANA_ICON_COLOR = "amber".freeze

  # 記録の種類。item は今までの記録（定型文を選んだ）、kana は文字盤（あいうえお表）で作った文。
  # 定型文の無い記録は「定型文を消したあとの古い記録」にもあるので、種類の列で見分ける（AI の振り返りから外す・集計で分ける）
  enum :kind, { item: 0, kana: 1 }, prefix: true

  belongs_to :user
  belongs_to :flow_item, optional: true

  validates :flow_item, presence: true, on: :create, unless: :kind_kana?
  # 文字盤の記録は、文を flow_item_name に入れる（履歴の画面は今も flow_item_name を出す）。定型文は付けない
  validates :flow_item, absence: true, if: :kind_kana?
  validate :kana_text_must_be_valid, if: :kind_kana?
  # 送信ID なし（今までのタップ操作）は nil のまま通す。同じ人の中で同じ ID は 1 件だけ
  validates :submission_id,
            format: { with: SUBMISSION_ID_FORMAT },
            uniqueness: { scope: :user_id },
            allow_nil: true

  before_create :capture_snapshot, unless: :kind_kana?
  before_create :capture_kana_snapshot, if: :kind_kana?

  scope :for_viewer, ->(viewer) {
    where(user_id: viewer.id).order(created_at: :desc)
  }

  private

  def capture_snapshot
    self.flow_item_name              = flow_item.name
    self.flow_item_icon              = flow_item.icon
    self.flow_item_icon_color        = flow_item.icon_color
    self.message_category_name       = flow_item.message_category.name
    self.message_category_icon_color = flow_item.message_category.icon_color
  end

  # 文字盤の記録の見出し・アイコン（文そのものは flow_item_name に入っている）
  def capture_kana_snapshot
    self.flow_item_icon              = KANA_ICON
    self.flow_item_icon_color        = KANA_ICON_COLOR
    self.message_category_name       = I18n.t("message_logs.kana.category_name")
    self.message_category_icon_color = KANA_ICON_COLOR
  end

  def kana_text_must_be_valid
    errors.add(:flow_item_name, :invalid) unless KanaText.valid?(flow_item_name)
  end
end
