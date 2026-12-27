# 記録の種類。0 は今までの記録（定型文を選んだ）、1 は文字盤（あいうえお表）で作った文。
# 足すだけの変更で、今までの記録は既定値 0 のまま変わらない。
# PostgreSQL 11 以降は、既定値つきの列を足しても表を書き直さない（列の情報を変えるだけ）ので、記録が多くても長く止まらない。
# 戻す（rollback）と列を消す。文字盤の記録があるあとで戻すと、その記録は「定型文を消したあとの古い記録」と見分けられなくなる
class AddKindToMessageLogs < ActiveRecord::Migration[8.1]
  def change
    add_column :message_logs, :kind, :integer, default: 0, null: false
  end
end
