# 文字盤（あいうえお表）の画面。表の上を光が動き、行 → 文字を選んで文を作り、読み上げて伝える。
# まばたきスキャン画面（BlinkScansController）と同じ決まり（CSP・GA を出さない・Turbo を使わない・no-store）を受け継ぐ。
# 入口のリンクはまだ置かない（URL を知っている人だけが開ける）。ゲストも開けるが、ゲストの文はサーバーへ送らない（画面の側）。
# 今はタップ・キーだけで動く。カメラ（まばたき）は次の段でつなぐ
class KanaBoardsController < BlinkScansController
  def show
    keep_url_private
  end
end
