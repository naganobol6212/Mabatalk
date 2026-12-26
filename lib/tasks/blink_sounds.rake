# まばたきスキャンの合図の音（public/blink/sounds/*.wav）を作り直す。
#   bin/rails blink:sounds
# 音は audio 要素で鳴らす（app/javascript/blink/sound.js）。iPad の Safari で、ホームから戻ったあとも
# タップなしで鳴ったのが audio 要素だけだったため。高さ・長さ・大きさは、前の Web Audio の音と同じにしてある。
# 作った音はリポジトリに入れる（同じサイトから配る。外部のサービスは使わない）。
namespace :blink do
  desc "まばたきスキャンの合図の音（WAV）を作る"
  task sounds: :environment do
    rate = 44_100
    volume = 0.35
    attack = 0.01
    release = 0.03
    tail = 0.02
    # [高さ(Hz), 始まり(秒), 長さ(秒)]
    sounds = {
      "pon" => [ [ 880, 0, 0.16 ] ],
      "cue" => [ [ 660, 0, 0.12 ] ],
      "finish" => [ [ 660, 0, 0.10 ], [ 660, 0.18, 0.10 ] ],
      "alert" => [ [ 440, 0, 0.30 ], [ 440, 0.45, 0.30 ] ]
    }
    dir = Rails.root.join("public/blink/sounds")
    FileUtils.mkdir_p(dir)

    sounds.each do |name, tones|
      seconds = tones.map { |_, at, length| at + length }.max + tail
      samples = Array.new((seconds * rate).ceil, 0.0)
      tones.each do |frequency, at, length|
        first = (at * rate).round
        (length * rate).round.times do |i|
          t = i.to_f / rate
          envelope = [ 1.0, t / attack, (length - t) / release ].min.clamp(0.0, 1.0)
          samples[first + i] += Math.sin(2 * Math::PI * frequency * t) * envelope * volume
        end
      end
      data = samples.map { |x| (x.clamp(-1.0, 1.0) * 32_767).round }.pack("s<*")
      header = [ "RIFF", 36 + data.bytesize, "WAVE", "fmt ", 16, 1, 1, rate, rate * 2, 2, 16, "data", data.bytesize ]
        .pack("a4Va4a4VvvVVvva4V")
      File.binwrite(dir.join("#{name}.wav"), header + data)
      puts "#{name}.wav #{(seconds * 1000).round}ms"
    end
  end
end
