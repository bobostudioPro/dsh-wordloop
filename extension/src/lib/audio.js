// english-learning — 发音播放
//
// 三层降级（都在 service worker 里执行，避免页面 CSP / 混源限制）：
//   1. 有道词典发音（美/英，单词最自然）
//   2. Google 翻译 TTS（句子）
//   3. chrome.tts / speechSynthesis（离线兜底）
//
// 注入点：调用方传 `play` 回调（扩展页面用 Audio，content script 用页内 Audio）。

;(function () {
  const YOUDAO = 'https://dict.youdao.com/dictvoice'
  const GTTS = 'https://translate.googleapis.com/translate_a/single'

  function youdaoUrl(text, accent = 'us') {
    const type = accent === 'uk' ? 1 : 2
    return YOUDAO + '?audio=' + encodeURIComponent(text) + '&type=' + type
  }

  function googleTtsUrl(text, lang = 'en') {
    const q = new URLSearchParams({ client: 'gtx', sl: 'en', tl: lang, dt: 't', q: text })
    return GTTS + '?' + q.toString()
  }

  /** 取得可播放的音频 URL 列表（按优先级）。不校验可用性，播放失败由调用方降级。 */
  function candidateUrls({ text, kind = 'word', accent = 'us', audioUrls = {} } = {}) {
    const out = []
    if (kind === 'word') {
      const fromDict = accent === 'uk' ? audioUrls.uk : audioUrls.us
      if (fromDict) out.push(fromDict)
      out.push(youdaoUrl(text, accent))
      return out
    }
    out.push(googleTtsUrl(text))
    return out
  }

  /** 用 chrome.tts 朗读（离网兜底）。返回 Promise：朗读开始即 resolve。 */
  function speakWithChromeTts(text, { lang = 'en-US', rate = 0.95 } = {}) {
    return new Promise((resolve, reject) => {
      if (typeof chrome === 'undefined' || !chrome.tts) {
        reject(new Error('chrome.tts 不可用'))
        return
      }
      try {
        chrome.tts.speak(String(text), {
          lang,
          rate,
          enqueue: false,
          onEvent: (event) => {
            if (event.type === 'start') resolve({ engine: 'chrome.tts' })
            if (event.type === 'error') reject(new Error(event.errorMessage || 'tts error'))
          }
        })
        setTimeout(() => resolve({ engine: 'chrome.tts(timeout-assumed-ok)' }), 1500)
      } catch (e) {
        reject(e)
      }
    })
  }

  self.ELTTS = { candidateUrls, youdaoUrl, googleTtsUrl, speakWithChromeTts }
})()
