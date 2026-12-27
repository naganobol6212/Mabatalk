# 文字盤（あいうえお表）の画面に並べる表。光る順・key は app/javascript/blink/kana_table.js と同じにする
# （同じことは spec/javascript/kana_board_view.test.mjs で確かめている。どちらかを直す時は両方を直す）。
# 文言（操作の名前・読み）は ja.yml の kana_boards.show.names
module KanaBoardsHelper
  KANA_ROWS = [
    %w[a あいうえお], %w[ka かきくけこ], %w[sa さしすせそ], %w[ta たちつてと], %w[na なにぬねの],
    %w[ha はひふへほ], %w[ma まみむめも], %w[ya やゆよ], %w[ra らりるれろ], %w[wa わをんー]
  ].freeze
  OPS = %w[send delete read clear pause].freeze
  # 記号の組。[key, 表に出す文字（nil は ja.yml の名前）, 読みの名前]
  SYMBOLS = [
    [ "kana:mark:dakuten", "゛", "dakuten" ],
    [ "kana:mark:handakuten", "゜", "handakuten" ],
    [ "kana:mark:small", nil, "small" ],
    [ "kana:space", nil, "space" ]
  ].freeze
  # 文字の読みが文字そのものでない物
  CHAR_SPEECH_NAMES = { "ー" => "longVowel" }.freeze
  # や行は、いつもの五十音表と同じく や・(空き)・ゆ・(空き)・よ の位置に置く（光る順は や → ゆ → よ のまま）
  ROW_SLOTS = { "ya" => [ 0, 2, 4 ] }.freeze
  # ます目の位置のクラス（Tailwind が見つけられるよう、クラス名をそのまま書いておく）
  ROW_START_CLASSES = %w[row-start-1 row-start-2 row-start-3 row-start-4 row-start-5].freeze

  # 表の 1 列ぶん: [[位置のクラス, 文字], ...]（空きのますは並べない）
  def kana_row_cells(key, chars)
    slots = ROW_SLOTS.fetch(key) { (0...chars.length).to_a }
    chars.chars.zip(slots).map { |char, slot| [ ROW_START_CLASSES.fetch(slot), char ] }
  end

  def kana_name(name, part)
    t("kana_boards.show.names.#{name}.#{part}")
  end

  def kana_char_speech(char)
    name = CHAR_SPEECH_NAMES[char]
    name ? kana_name(name, :speech) : char
  end
end
