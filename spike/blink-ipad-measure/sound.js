// ホームから戻ったあと、タップなしで合図の音を鳴らせる方法を iPad 実機で比べるページ（捨てブランチ・PR にしない）。
//
// 本物（main 474559c）と同じ条件:
//   - navigator.audioSession.type = "playback"
//   - 最初のタップの中で AudioContext を作り、無音を一瞬鳴らして resume、「ピッ」を 1 回、読み上げを 1 回
//   - カメラ（音なし・前面 640x480）を動かし、画面ロックを止める。カメラ開始後にタップの外で読み上げを 1 回
//   - 隠れたらカメラを止め、読み上げを止める。戻ったら本物の wakeSound と同じこと（running でなければ resume。
//     interrupted なら suspend → resume）をしてから、カメラを取り直す
// 戻ったあと、タップなしで方法ごとに「番号と同じ回数」鳴らす。
//   1 回目の往復: 1〜3（作り直さない方法）。2 回目の往復: 4〜6（作り直す方法）。作り直しが 1〜3 に影響しないよう分ける。
//   ?only=N を付けると、N 番だけを 1 回の往復で試す（影響を完全に切りたい時。ページを開き直してから使う）
// 鳴らすたびに、AudioContext の state・currentTime が進んだか・AnalyserNode に音が流れたか・audioSession の type/state を記録する。
// state が running でも無音になる不具合（WebKit 291892・217606）を見分けるため、state だけに頼らない。
// MediaPipe は読み込まない。映像・音声は記録しない。外へは何も送らない。

const $ = (id) => document.getElementById(id);
const only = Number(new URLSearchParams(location.search).get("only")) || null;

const METHODS = [
  { n: 1, round: 1, label: "今のまま（戻った時に resume を試すだけ。本物と同じ）" },
  { n: 2, round: 1, label: "隠れる時に suspend しておき、戻ったら resume（最初のタップで作った別の音）" },
  { n: 3, round: 1, label: "最初のタップで準備した <audio>（短い音のファイル）で鳴らす" },
  { n: 4, round: 2, label: "戻った時（カメラを取り直す前）に AudioContext を作り直す" },
  { n: 5, round: 2, label: "カメラを取り直したあとに AudioContext を作り直す" },
  { n: 6, round: 2, label: "audioSession の type を付け直して（auto → playback）から AudioContext を作り直す" },
];
const active = only ? METHODS.filter((m) => m.n === only) : METHODS;
const uses = (n) => active.some((m) => m.n === n);

const t0 = performance.now();
const now = () => Math.round(performance.now() - t0);
const log = [];
const plays = [];
const heard = new Set();
let prepared = false;
let round = 0; // 次に戻った時に行う往復（1 か 2）。0 は準備前、3 は終わり
let running = false;
let hiddenSeen = false;

let ctxA = null; // 本物と同じ音（1 番）
let ctxB = null; // 2 番
let audioEl = null; // 3 番
let fresh = {}; // 4〜6 番で作り直した音
let stream = null;
let wakeLock = null;
let voice = null;

const ctxStates = () => ({
  A: ctxA?.state ?? null, B: ctxB?.state ?? null,
  ...Object.fromEntries(Object.entries(fresh).map(([k, c]) => [`c${k}`, c.state])),
});
const session = () => ({ type: navigator.audioSession?.type ?? null, state: navigator.audioSession?.state ?? null });

function record(ev, extra = {}) {
  log.push({ t: now(), ev, vis: document.visibilityState, session: session(), ctx: ctxStates(), ...extra });
  if (log.length > 500) log.shift();
  $("log").textContent = log.slice(-40).map((x) => JSON.stringify(x)).join("\n");
  $("state").textContent = `audioSession：${navigator.audioSession ? `${session().type} / ${session().state ?? "-"}` : "なし"}　音：${JSON.stringify(ctxStates())}`;
}

function step(text) {
  $("step").textContent = text;
}

function usePlayback() {
  try {
    if (navigator.audioSession && navigator.audioSession.type !== "playback") navigator.audioSession.type = "playback";
  } catch (e) {
    record("audioSession 失敗", { error: String(e?.message || e) });
  }
}

function newContext(name) {
  const ctx = new AudioContext();
  ctx.addEventListener("statechange", () => record(`statechange ${name}`));
  return ctx;
}

function silent(ctx) {
  const src = ctx.createBufferSource();
  src.buffer = ctx.createBuffer(1, 1, 22050);
  src.connect(ctx.destination);
  src.start(0);
}

// 本物の wakeSound と同じ（running でなければ resume。interrupted なら suspend → resume）
function wakeLikeMain(ctx) {
  if (!ctx || ctx.state === "running") return;
  const p = ctx.state === "interrupted" ? ctx.suspend().catch(() => {}).then(() => ctx.resume()) : ctx.resume();
  p?.catch?.(() => {});
}

// 短い音のファイル（WAV）を作る。count 回の「ピッ」
function beepWav(count) {
  const rate = 22050;
  const total = Math.ceil(rate * (0.35 * count + 0.1));
  const buf = new ArrayBuffer(44 + total * 2);
  const v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, "RIFF"); v.setUint32(4, 36 + total * 2, true); w(8, "WAVE"); w(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, "data"); v.setUint32(40, total * 2, true);
  for (let i = 0; i < total; i++) {
    const t = i / rate;
    const k = Math.floor(t / 0.35);
    const local = t - k * 0.35;
    const on = k < count && local < 0.15;
    const env = on ? Math.min(1, local / 0.01, (0.15 - local) / 0.01) : 0;
    v.setInt16(44 + i * 2, Math.round(Math.sin(2 * Math.PI * 880 * t) * env * 0.35 * 32767), true);
  }
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
}

function pickVoice() {
  const voices = window.speechSynthesis?.getVoices?.() ?? [];
  const local = voices.filter((x) => x.localService && /^ja/i.test(x.lang));
  voice = local.find((x) => x.lang === "ja-JP") ?? local[0] ?? null;
}

function speak(text) {
  try {
    if (!("speechSynthesis" in window)) return record("読み上げ なし");
    pickVoice();
    if (!voice) return record("読み上げ 日本語の声なし");
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "ja-JP";
    u.voice = voice;
    u.onend = () => { record("読み上げ 終わり"); wakeLikeMain(ctxA); };
    u.onerror = (e) => { record("読み上げ 失敗", { error: e?.error }); wakeLikeMain(ctxA); };
    window.speechSynthesis.speak(u);
    record("読み上げ 開始", { text });
  } catch (e) {
    record("読み上げ 例外", { error: String(e?.message || e) });
  }
}

async function startCamera() {
  stopCamera();
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30, max: 30 } },
    });
    $("video").srcObject = stream;
    $("video").hidden = false;
    $("video").play().catch(() => {});
    record("カメラ 開始");
    try { wakeLock = await navigator.wakeLock?.request("screen"); } catch { /* 使えない端末 */ }
  } catch (e) {
    record("カメラ 失敗", { error: e?.name || String(e) });
  }
}

function stopCamera() {
  if (stream) {
    for (const track of stream.getTracks()) track.stop();
    record("カメラ 停止");
  }
  stream = null;
  $("video").srcObject = null;
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// count 回の「ピッ」を鳴らし、鳴ったかの手がかりを記録する（state だけに頼らない）
async function playContext(ctx, count, method) {
  const rec = { method, kind: "AudioContext", t: now(), stateBefore: ctx.state, session: session() };
  const timeBefore = ctx.currentTime;
  if (ctx.state !== "running") ctx.resume().catch(() => {});
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 2048;
  analyser.connect(ctx.destination);
  const start = ctx.currentTime + 0.05;
  for (let i = 0; i < count; i++) {
    const at = start + i * 0.35;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(0.35, at + 0.01);
    gain.gain.setValueAtTime(0.35, at + 0.12);
    gain.gain.linearRampToValueAtTime(0, at + 0.15);
    osc.connect(gain).connect(analyser);
    osc.start(at);
    osc.stop(at + 0.17);
  }
  // 1 回目の「ピッ」の途中で、音が実際に流れているか（グラフが動いているか）を見る
  let peak = 0;
  const data = new Float32Array(analyser.fftSize);
  for (let i = 0; i < 6; i++) {
    await sleep(25);
    analyser.getFloatTimeDomainData(data);
    for (const x of data) peak = Math.max(peak, Math.abs(x));
  }
  await sleep(0.35 * count * 1000 + 200);
  rec.stateAfter = ctx.state;
  rec.currentTimeAdvanced = Number((ctx.currentTime - timeBefore).toFixed(3));
  rec.signalPeak = Number(peak.toFixed(3));
  rec.outputLatency = ctx.outputLatency ?? null;
  rec.sessionAfter = session();
  plays.push(rec);
  record(`鳴らした ${method} 番`, { result: rec });
}

async function playElement(count, method) {
  const rec = { method, kind: "HTMLAudioElement", t: now(), session: session() };
  try {
    audioEl.currentTime = 0;
    const before = audioEl.currentTime;
    await audioEl.play().then(() => { rec.play = "ok"; }, (e) => { rec.play = e?.name || String(e); });
    await sleep(0.35 * count * 1000 + 300);
    rec.currentTimeAdvanced = Number((audioEl.currentTime - before).toFixed(3));
    rec.paused = audioEl.paused;
    rec.ended = audioEl.ended;
  } catch (e) {
    rec.play = String(e?.message || e);
  }
  rec.sessionAfter = session();
  plays.push(rec);
  record(`鳴らした ${method} 番`, { result: rec });
}

function showNumber(m) {
  $("now-num").textContent = m ? String(m.n) : "";
  $("now-label").textContent = m ? `${m.n} 番：${m.label}` : "";
  $("now").hidden = !m;
}

async function playMethod(m) {
  showNumber(m);
  await sleep(600);
  if (m.n === 1) await playContext(ctxA, 1, 1);
  if (m.n === 2) await playContext(ctxB, 2, 2);
  if (m.n === 3) await playElement(3, 3);
  if (m.n === 4) await playContext(fresh[4], 4, 4);
  if (m.n === 5) await playContext(fresh[5], 5, 5);
  if (m.n === 6) {
    try {
      if (navigator.audioSession) {
        navigator.audioSession.type = "auto";
        record("audioSession=auto");
        navigator.audioSession.type = "playback";
        record("audioSession=playback");
      }
    } catch (e) {
      record("audioSession 付け直し 失敗", { error: String(e?.message || e) });
    }
    fresh[6] = newContext("c6");
    record("作り直し 6");
    await playContext(fresh[6], 6, 6);
  }
  if (fresh[m.n]) {
    fresh[m.n].close().catch(() => {});
  }
  await sleep(1500);
}

// ---- 最初のタップ ----
$("prepare").addEventListener("click", async () => {
  usePlayback();
  try {
    ctxA ??= newContext("A");
    silent(ctxA);
    ctxA.resume().catch(() => {});
    if (uses(2)) {
      ctxB ??= newContext("B");
      silent(ctxB);
      ctxB.resume().catch(() => {});
    }
    if (uses(3) && !audioEl) {
      audioEl = new Audio(beepWav(3));
      audioEl.preload = "auto";
      audioEl.setAttribute("playsinline", "");
      // タップの中で一度だけ流して、あとでタップの外でも鳴らせるようにしておく（消して流す）
      audioEl.muted = true;
      audioEl.play().then(() => { audioEl.pause(); audioEl.currentTime = 0; audioEl.muted = false; record("audio 準備 ok"); },
        (e) => { audioEl.muted = false; record("audio 準備 失敗", { error: e?.name }); });
    }
  } catch (e) {
    record("準備 失敗", { error: String(e?.message || e) });
  }
  record("準備（タップ）");
  speak("音のテストです");
  playContext(ctxA, 1, 0);
  $("prepare").disabled = true;
  step("カメラを準備しています…");
  await startCamera();
  await sleep(1500);
  speak("カメラが動きました");
  await sleep(2000);
  prepared = true;
  round = only ? (active[0].round) : 1;
  const first = active.filter((m) => m.round === round).map((m) => m.n).join("・");
  step(`ホームに出て 10 秒待ち、戻ってください。戻ると ${first} 番を順に鳴らします（タップしないでください）。`);
});

// ---- 隠れた・戻った ----
function hide(ev) {
  record(ev);
  if (!prepared || hiddenSeen) return;
  hiddenSeen = true;
  stopCamera();
  try { window.speechSynthesis?.cancel(); } catch { /* 無い */ }
  if (ctxB && uses(2) && round === 1) {
    ctxB.suspend().then(() => record("B suspend 済み"), () => record("B suspend 失敗"));
  }
}

async function reveal(ev) {
  record(ev);
  if (!prepared || !hiddenSeen || running || document.hidden || round > 2) return;
  hiddenSeen = false;
  running = true;
  const current = round;
  const list = active.filter((m) => m.round === current);
  wakeLikeMain(ctxA);
  if (list.some((m) => m.n === 2)) ctxB.resume().catch(() => {});
  if (list.some((m) => m.n === 4)) { fresh[4] = newContext("c4"); record("作り直し 4"); }
  step("戻りました。カメラを取り直しています…（タップしないでください）");
  await startCamera();
  if (list.some((m) => m.n === 5)) { fresh[5] = newContext("c5"); record("作り直し 5"); }
  await sleep(1500);
  for (const m of list) await playMethod(m);
  showNumber(null);
  round = only || current === 2 ? 3 : 2;
  running = false;
  if (round === 2) step("1 回目が終わりました。聞こえた番号を押してから、もう一度ホームに出て 10 秒待ち、戻ってください（4〜6 番を鳴らします）。");
  else step("終わりました。聞こえた番号を押してから、「共有」で結果を渡してください。");
}

document.addEventListener("visibilitychange", () => (document.hidden ? hide("visibilitychange hidden") : reveal("visibilitychange visible")));
window.addEventListener("pagehide", () => hide("pagehide"));
window.addEventListener("pageshow", () => reveal("pageshow"));
window.addEventListener("blur", () => record("blur"));
window.addEventListener("focus", () => record("focus"));
navigator.audioSession?.addEventListener?.("statechange", () => record("audioSession statechange"));

// ---- 聞こえた番号 ----
for (const m of active) {
  const b = document.createElement("button");
  b.textContent = `${m.n} 番`;
  b.setAttribute("aria-pressed", "false");
  b.addEventListener("click", () => {
    if (heard.has(m.n)) heard.delete(m.n); else heard.add(m.n);
    b.setAttribute("aria-pressed", String(heard.has(m.n)));
    record(`聞こえた ${m.n} 番 = ${heard.has(m.n)}`);
  });
  $("heard").append(b);
  const li = document.createElement("li");
  li.value = m.n;
  li.textContent = m.label;
  $("methods").append(li);
}

// ---- 結果を渡す ----
function exportData() {
  return {
    schema: "mabatalk-sound-after-return/v1",
    at: new Date().toISOString(),
    ua: navigator.userAgent,
    only,
    heard: [...heard].sort(),
    methods: active,
    plays,
    log,
  };
}
const fileName = () => `sound-after-return-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}.json`;
$("copy").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(JSON.stringify(exportData())); $("exported").textContent = "コピーしました"; } catch { $("exported").textContent = "コピーできませんでした。「JSON を保存」を使ってください"; }
});
$("download").addEventListener("click", () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(exportData(), null, 1)], { type: "application/json" }));
  a.download = fileName();
  a.click();
});
$("share").addEventListener("click", async () => {
  const file = new File([JSON.stringify(exportData(), null, 1)], fileName(), { type: "application/json" });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: "戻ったあとの音の比較" }); } catch { /* 取り消し */ }
  } else {
    $("exported").textContent = "共有が使えません。「JSON を保存」か「JSON をコピー」を使ってください";
  }
});

record("開く", { only });
window.__soundCompare = { exportData, get round() { return round; }, get running() { return running; } }; // Mac の自動確認用
