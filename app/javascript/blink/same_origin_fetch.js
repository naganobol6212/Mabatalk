// 推論の Worker（face_worker.js）の中の通信を、同じサイトだけに限る。DOM なし。
//
// MediaPipe（@mediapipe/tasks-vision 1.2.3）は、使用状況（処理の回数・時間など）を 60 秒ごとに
// Google（https://odml.pa.googleapis.com/v1/log）へ送る処理を持っている（Chrome で通信の記録を取って確かめた）。
// 映像やスコアは含まないが、この画面は「映像と数値はこの端末の中だけで使い、サーバーへ送るのは選んだ文だけ」と
// 説明しているので、ほかのサイトへの通信は止める。WASM とモデルは同じサイトから読むので、動きは変わらない。
// 止めた通信は、ネットワークの失敗と同じ TypeError で返す（MediaPipe はそれ以降、送ろうとしなくなる）。
//
// sameOriginFetch(fetchFn, baseUrl) … fetchFn（ふつうは Worker の fetch）を包み、baseUrl と同じサイトの時だけ呼ぶ。
// 相対パスは baseUrl から読む。

export function sameOriginFetch(fetchFn, baseUrl) {
  const origin = new URL(baseUrl).origin
  return (input, init) => {
    let url
    try {
      url = new URL(input instanceof Request ? input.url : String(input), baseUrl)
    } catch {
      return Promise.reject(new TypeError("unreadable url"))
    }
    if (url.origin !== origin) return Promise.reject(new TypeError(`blocked: ${url.origin}`))
    return fetchFn(input, init)
  }
}
