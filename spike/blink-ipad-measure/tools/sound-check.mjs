// Mac の Chrome（ヘッドレス・消音）で、音の比較ページ（sound.html）が最後まで動くかを確かめる。
//   node tools/sound-check.mjs [only]
// 先に `node server.mjs` を動かしておく。Chrome は --mute-audio で起動し、スピーカーには出さない。
// 読み上げは偽物に差し替える（Mac で本物の声を出さない）。「隠れた・戻った」はヘッドレスで本物にできないので、擬似的に起こす。
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const only = process.argv[2] || "";
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = 9334;
const profile = mkdtempSync(join(tmpdir(), "sound-chrome-"));
const chrome = spawn(CHROME, [
  "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  "--mute-audio", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
  "--no-first-run", "--window-size=1000,1400", "about:blank",
], { stdio: "ignore" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function json(path, method = "GET") {
  for (let i = 0; i < 50; i++) {
    try { return await (await fetch(`http://127.0.0.1:${port}${path}`, { method })).json(); } catch { await sleep(200); }
  }
  throw new Error("Chrome に繋がらない");
}
const target = await json("/json/new?about:blank", "PUT");
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let id = 0;
const waiting = new Map();
const logs = [];
ws.addEventListener("message", (e) => {
  const m = JSON.parse(e.data);
  if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
  if (m.method === "Runtime.exceptionThrown") logs.push(`EXC ${m.params.exceptionDetails.exception?.description}`);
  if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") logs.push(m.params.args.map((a) => a.value ?? a.description).join(" "));
});
const send = (method, params = {}) => new Promise((r) => { const i = ++id; waiting.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value;
async function click(sel) {
  const box = await evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
}

await send("Runtime.enable");
await send("Page.enable");
// 読み上げを偽物にする（声は出さず、すぐ終わったことにする）。日本語の声が 1 つある体にする
await send("Page.addScriptToEvaluateOnNewDocument", { source: `
  window.__spoken = [];
  const fakeVoice = { name: "fake-ja", lang: "ja-JP", localService: true };
  window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
  Object.defineProperty(window, "speechSynthesis", { configurable: true, value: {
    getVoices: () => [fakeVoice], cancel() {}, addEventListener() {},
    speak(u) { window.__spoken.push(u.text); setTimeout(() => u.onend && u.onend(), 50); },
  } });
  let hidden = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
  window.__setHidden = (v) => { hidden = v; document.dispatchEvent(new Event("visibilitychange")); };
` });
await send("Page.navigate", { url: `${process.env.BASE || "http://localhost:8787"}/sound.html${only ? `?only=${only}` : ""}` });
await sleep(1500);

await click("#prepare");
await sleep(6000);
console.log("準備:", await evaluate(`document.getElementById("step").textContent`));

for (let trip = 1; trip <= (only ? 1 : 2); trip++) {
  await evaluate(`window.__setHidden(true)`);
  await sleep(1000);
  await evaluate(`window.__setHidden(false)`);
  for (let i = 0; i < 60; i++) { await sleep(1000); if (!(await evaluate(`window.__soundCompare.running`))) break; }
  console.log(`往復 ${trip}:`, await evaluate(`document.getElementById("step").textContent`));
}
await click("#heard button");
const d = JSON.parse(await evaluate(`JSON.stringify(window.__soundCompare.exportData())`));
console.log("聞こえた:", d.heard, " 読み上げ（偽物）:", await evaluate(`JSON.stringify(window.__spoken)`));
for (const p of d.plays) console.log(`  ${p.method} 番 ${p.kind} state ${p.stateBefore ?? "-"}→${p.stateAfter ?? "-"} 進んだ=${p.currentTimeAdvanced} 信号=${p.signalPeak ?? "-"} play=${p.play ?? "-"} session=${p.session.type}`);
console.log("順番:", d.log.map((x) => x.ev).join(" / "));
if (logs.length) console.log("console:", logs.join("\n  "));
ws.close();
chrome.kill();
