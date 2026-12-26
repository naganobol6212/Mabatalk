// 推論の Worker の中の通信を、同じサイトだけに限る部分（same_origin_fetch）のテスト。
// MediaPipe が使用状況を Google へ送る通信（odml.pa.googleapis.com）を止め、WASM・モデルの読み込みは通す。
import { test } from "node:test"
import assert from "node:assert/strict"
import { sameOriginFetch } from "../../app/javascript/blink/same_origin_fetch.js"

const WORKER_URL = "https://mabatalk.example/assets/face_worker-abc.js"

function recorder() {
  const calls = []
  const fetchFn = async (input, init) => {
    calls.push({ input, init })
    return "response"
  }
  return { calls, fetch: sameOriginFetch(fetchFn, WORKER_URL) }
}

test("同じサイトの WASM・モデルは、そのまま読む（相対パスも、引数もそのまま渡す）", async () => {
  const { calls, fetch } = recorder()
  assert.equal(await fetch("/mediapipe/models/face_landmarker-float16-1.task"), "response")
  assert.equal(await fetch("https://mabatalk.example/mediapipe/tasks-vision/1.2.3/wasm/vision_wasm_module_internal.wasm", { credentials: "same-origin" }), "response")
  assert.equal(await fetch(new URL("https://mabatalk.example/x")), "response")
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[1].init, { credentials: "same-origin" })
})

test("MediaPipe が使用状況を送る先（odml.pa.googleapis.com）へは送らず、失敗として返す", async () => {
  const { calls, fetch } = recorder()
  await assert.rejects(fetch("https://odml.pa.googleapis.com/v1/log", { method: "POST", body: "x" }), TypeError)
  await assert.rejects(fetch(new Request("https://odml.pa.googleapis.com/v1/log", { method: "POST", body: "x" })), TypeError)
  assert.equal(calls.length, 0)
})

test("ほかのサイト・同じ名前でも違うポートや http は、別のサイトとして止める", async () => {
  const { calls, fetch } = recorder()
  for (const url of ["https://example.com/", "http://mabatalk.example/x", "https://mabatalk.example:8443/x", "https://cdn.mabatalk.example/x"]) {
    await assert.rejects(fetch(url), TypeError)
  }
  assert.equal(calls.length, 0)
})

test("URL として読めないものは送らない", async () => {
  const { calls, fetch } = recorder()
  await assert.rejects(fetch("http://["), TypeError)
  assert.equal(calls.length, 0)
})
