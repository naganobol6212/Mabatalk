# 文字盤（あいうえお表）で作った文の決まり。画面の app/javascript/blink/kana_table.js の isValidText と同じ決まりにする
# （文字の並びが同じことは spec/javascript/kana_text_server.test.mjs で確かめている。どちらかを直す時は両方を直す）。
# ひらがな（表で作れる物だけ）・長音「ー」・全角の空白だけで 1〜MAX_LENGTH 文字。頭が空白でなく、空白が続かない
module KanaText
  MAX_LENGTH = 40
  SPACE = "\u3000".freeze
  CHARS = "あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをんー" \
          "がぎぐげござじずぜぞだぢづでどばびぶべぼぱぴぷぺぽっゃゅょぁぃぅぇぉ\u3000".freeze
  ALLOWED = CHARS.chars.to_set.freeze

  # 文の終わりの空白は落とす（画面も送る前に落とす。kana_sequencer.js の trimEnd と同じ）。文字列でなければそのまま返す
  def self.normalize(text)
    text.is_a?(String) ? text.sub(/#{SPACE}+\z/o, "") : text
  end

  def self.valid?(text)
    return false unless text.is_a?(String) && !text.empty?

    chars = text.chars
    return false if chars.size > MAX_LENGTH || chars.first == SPACE

    chars.all? { |char| ALLOWED.include?(char) } && chars.each_cons(2).none? { |pair| pair == [ SPACE, SPACE ] }
  end
end
