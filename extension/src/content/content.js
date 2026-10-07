// english-learning — content script：划词探测 + 浮层查词卡 + 页内抽卡
//
// 隔离策略：
//   * 所有 UI 挂在一个 `mode: closed` 的 Shadow DOM 里，宿主页面 CSS / CSP 都影响不到；
//   * 只发消息给 service worker 取数据（缓存、网络、落库都在那边）；
//   * 发音在页内播放（content script 有完整 DOM，不需要 offscreen 文档）。
//
// 防打扰：
//   * 输入框 / contenteditable / 已存在的选区拖拽 不触发；
//   * 域名黑名单、单页开关（Alt+Shift+T）都可整体停用；
//   * 选区变化节流 250ms；Esc 关闭；点击浮层外关闭。

;(function () {
  if (window.__englishLearningLoaded) return
  window.__englishLearningLoaded = true

  const HOST_ATTR = 'data-english-learning-root'
  const SENTENCE_MAX = 400
  const state = {
    enabled: true,
    accent: 'us',
    autoSpeak: true,
    mode: 'flip',
    hostOnline: null,
    shadow: null,
    root: null,
    card: null,
    current: null, // { text, sentence, context, result }
    hideTimer: null,
    study: null,
    blacklist: []
  }

  // ── 与 service worker 通信 ──────────────────────────────────────────────
  //
  // MV3 的 service worker 是按需唤醒、空闲回收的。踩过两个坑，都必须在这层兜住：
  //   1. 后台会话期间发消息，callback 可能**永远不触发**（消息没送达也不会 reject），
  //      于是整个功能静默卡死 —— 所以这里必须加超时，绝不无限等待；
  //   2. sendMessage 同时传 callback 与使用 Promise 形式在不同版本上行为不一致，
  //      所以要两种形态都接受（返回 thenable 就 await 它，否则等 callback）。
  //
  // 超时按操作类型分档：查词要等网络（给 20s，后台自己会在 6s 内交付），
  // 其余操作都该很快（10s 兜底）。早先一律 8s，比宿主的 20s 上限还短，
  // 于是「慢」被直接变成了「超时报错」。
  const TIMEOUT_BY_TYPE = {
    'dict:lookup': 20000,
    'sync:health': 6000,
    'sync:check': 12000,
    'sync:run': 40000,
    'stats:get': 10000,
    'review:queue': 10000,
    'review:grade': 10000,
    'card:list': 12000,
    'glossary:info': 12000,
    'card:import': 60000
  }
  const MESSAGE_TIMEOUT_MS = 10000

  function send(type, payload, timeoutMs) {
    const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : TIMEOUT_BY_TYPE[type] || MESSAGE_TIMEOUT_MS
    return new Promise((resolve) => {
      let settled = false
      // ⚠ 顺序很重要：finish() 里清了 timer，而 timer 在下面才赋值 ——
      // 早先先声明 finish 再声明 timer，一旦回调同步触发就会踩 TDZ
      // （ReferenceError: Cannot access 'timer' before initialization），表现为永远挂住。
      let timer = null
      const finish = (value) => {
        if (settled) return
        settled = true
        if (timer !== null) clearTimeout(timer)
        resolve(value)
      }
      timer = setTimeout(
        () => finish({ ok: false, code: 'E_TIMEOUT', error: '后台无响应（超时 ' + limit + 'ms，service worker 可能未唤醒）' }),
        limit
      )
      try {
        const returned = chrome.runtime.sendMessage({ type, payload }, (response) => {
          if (chrome.runtime.lastError) {
            finish({ ok: false, error: String(chrome.runtime.lastError.message || '') })
            return
          }
          finish(response || { ok: false, error: '空响应' })
        })
        if (returned && typeof returned.then === 'function') {
          returned.then(
            (response) => finish(response || { ok: false, error: '空响应' }),
            (error) => finish({ ok: false, error: String((error && error.message) || error) })
          )
        }
      } catch (e) {
        finish({ ok: false, error: String((e && e.message) || e) })
      }
    })
  }

  // ── 环境判断 ─────────────────────────────────────────────────────────────
  function isEditable(node) {
    if (!node) return false
    const el = node.nodeType === 1 ? node : node.parentElement
    if (!el) return false
    const tag = (el.tagName || '').toLowerCase()
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true
    if (el.isContentEditable) return true
    // 常见富文本编辑器容器
    if (el.closest && el.closest('[contenteditable=""],[contenteditable="true"],[role="textbox"]')) return true
    return false
  }

  function isBlacklistedHost() {
    if (!Array.isArray(state.blacklist) || !state.blacklist.length) return false
    const host = location.hostname.toLowerCase()
    return state.blacklist.some((entry) => {
      const pattern = String(entry || '').trim().toLowerCase()
      if (!pattern) return false
      if (pattern.startsWith('*.')) return host === pattern.slice(2) || host.endsWith(pattern.slice(1))
      return host === pattern || host.endsWith('.' + pattern)
    })
  }

  function normalizeText(text) {
    return String(text || '')
      .replace(/\s+/g, ' ')
      .replace(/^[\s"'“”‘’()（）\[\]【】,.;:!?，。；：！？、]+|[\s"'“”‘’()（）\[\]【】,.;:!?，。；：！？、]+$/g, '')
      .trim()
  }

  /** 取选区所在的整句（供 LLM 提供语境）。 */
  function surroundingSentence(range) {
    try {
      const node = range.startContainer
      const text = node && node.nodeType === 3 ? node.nodeValue : node && node.textContent
      if (!text) return ''
      const offset = range.startContainer === node ? range.startOffset : 0
      const before = text.slice(0, offset)
      const after = text.slice(offset)
      const left = Math.max(
        before.lastIndexOf('. '),
        before.lastIndexOf('? '),
        before.lastIndexOf('! '),
        before.lastIndexOf('。'),
        before.lastIndexOf('\n')
      )
      const rightCandidates = [after.indexOf('. '), after.indexOf('? '), after.indexOf('! '), after.indexOf('。'), after.indexOf('\n')].filter((i) => i >= 0)
      const right = rightCandidates.length ? Math.min(...rightCandidates) : Math.min(after.length, 240)
      return normalizeText(text.slice(left + 1, offset + right + 1)).slice(0, SENTENCE_MAX)
    } catch {
      return ''
    }
  }

  function currentSelection() {
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null
    const range = sel.getRangeAt(0)
    const text = normalizeText(sel.toString())
    if (!text || text.length > SENTENCE_MAX) return null
    if (isEditable(range.startContainer) || isEditable(range.commonAncestorContainer)) return null
    return { text, range, sentence: surroundingSentence(range), rect: range.getBoundingClientRect() }
  }

  // ── Shadow DOM UI ────────────────────────────────────────────────────────
  const CSS = `
:host { all: initial; }
* { box-sizing: border-box; }
.wrap { position: fixed; z-index: 2147483647; font-family: -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Helvetica Neue", sans-serif; color: #1b2233; -webkit-font-smoothing: antialiased; }
.panel { width: 356px; max-width: min(92vw, 356px); background: #fff; border: 1px solid #e4e7ef; border-radius: 14px; box-shadow: 0 10px 30px rgba(27,34,51,.14), 0 2px 8px rgba(27,34,51,.08); overflow: hidden; animation: el-in .14s ease-out; }
@keyframes el-in { from { opacity: 0; transform: translateY(5px) scale(.99); } to { opacity: 1; transform: none; } }
.head { display: flex; align-items: baseline; gap: 8px; padding: 13px 15px 4px; }
.word { font-size: 20px; font-weight: 700; letter-spacing: .01em; word-break: break-word; line-height: 1.25; }
.surface { font-size: 11px; color: #98a1b3; }
.pos { font-size: 11px; color: #4b5568; }
.phon { padding: 2px 15px 9px; color: #5a6478; font-size: 12.5px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.speak { cursor: pointer; border: none; background: #edf0fd; color: #4c63d2; border-radius: 999px; padding: 3px 9px; font-size: 12px; font-weight: 500; transition: background .12s ease; display: inline-flex; align-items: center; gap: 4px; }
.speak svg { display: block; }
.speak:hover { background: #dfe4fb; }
.body { padding: 0 15px 11px; max-height: 46vh; overflow-y: auto; }
.def { font-size: 13.5px; line-height: 1.66; margin-bottom: 5px; }
.def .p { color: #4c63d2; font-weight: 600; margin-right: 5px; font-size: 12px; }
.def .zh { color: #1b2233; }
.def .en { color: #5a6478; font-size: 12.5px; }
.ex { font-size: 12.5px; color: #5a6478; background: #f4f6fb; border-radius: 8px; padding: 7px 10px; margin: 7px 0; line-height: 1.65; }
.ex b { color: #1b2233; font-weight: 550; }
.trans { font-size: 13.5px; line-height: 1.72; color: #1b2233; background: #f4f6fb; border-radius: 9px; padding: 9px 11px; }
.tag { display: inline-flex; align-items: center; font-size: 10.5px; font-weight: 600; color: #4c63d2; background: #edf0fd; border-radius: 999px; padding: 1px 8px; margin-right: 5px; letter-spacing: .02em; }
.foot { display: flex; align-items: center; gap: 6px; padding: 10px 12px; border-top: 1px solid #edf0f6; background: #fafbfd; }
.btn { cursor: pointer; border: 1px solid #d8dde8; background: #fff; color: #3a4356; border-radius: 8px; padding: 5px 10px; font-size: 12px; font-weight: 500; transition: border-color .12s ease, color .12s ease, filter .12s ease; }
.btn:hover { border-color: #4c63d2; color: #4c63d2; }
.btn.primary { background: linear-gradient(135deg, #5d74e0, #4c63d2); border: none; color: #fff; box-shadow: 0 2px 6px rgba(76,99,210,.28); }
.btn.primary:hover { filter: brightness(1.06); color: #fff; }
.btn:disabled { opacity: .5; cursor: default; }
.spacer { flex: 1; }
.status { font-size: 10.5px; color: #98a1b3; display: flex; align-items: center; gap: 5px; }
.dot { width: 6px; height: 6px; border-radius: 50%; background: #c9d1e0; }
.dot.on { background: #1a9c6b; box-shadow: 0 0 0 3px rgba(26,156,107,.18); }
.dot.off { background: #d6453d; box-shadow: 0 0 0 3px rgba(214,69,61,.18); }
.loading { padding: 14px 15px; font-size: 13px; color: #5a6478; display: flex; align-items: center; gap: 8px; }
.spin { width: 12px; height: 12px; border: 2px solid #e2e6f2; border-top-color: #4c63d2; border-radius: 50%; animation: el-spin .7s linear infinite; flex: none; }
@keyframes el-spin { to { transform: rotate(360deg); } }
.err { padding: 12px 15px; font-size: 12.5px; color: #c23b33; background: #fdeeee; line-height: 1.6; }
.hint { font-size: 11.5px; color: #98a1b3; padding: 6px 15px 11px; line-height: 1.6; }
::-webkit-scrollbar { width: 8px; }
::-webkit-scrollbar-thumb { background: #d8dde8; border-radius: 4px; }
::-webkit-scrollbar-track { background: transparent; }
@media (prefers-color-scheme: dark) {
  .wrap { color: #eceef4; }
  .panel { background: #1d2029; border-color: #323746; box-shadow: 0 10px 30px rgba(0,0,0,.5), 0 2px 8px rgba(0,0,0,.4); }
  .word, .def .zh, .ex b, .trans { color: #eceef4; }
  .phon, .def .en, .ex, .surface, .hint { color: #a4adc0; }
  .def .p { color: #8ca2f0; }
  .ex { background: #262a35; }
  .trans { background: #262a35; }
  .tag { background: #2a3350; color: #8ca2f0; }
  .foot { background: #23262f; border-top-color: #323746; }
  .btn { background: #262a35; border-color: #3c4356; color: #cfd6e6; }
  .btn:hover { border-color: #8ca2f0; color: #8ca2f0; }
  .btn.primary { background: linear-gradient(135deg, #8ca2f0, #6c83e6); border: none; color: #14161d; box-shadow: 0 2px 6px rgba(0,0,0,.4); }
  .btn.primary:hover { filter: brightness(1.08); color: #14161d; }
  .speak { background: #2a3350; color: #8ca2f0; }
  .speak:hover { background: #333d5e; }
  .loading { color: #a4adc0; }
  .spin { border-color: #3c4356; border-top-color: #8ca2f0; }
  .err { background: #3d2224; color: #f2716a; }
  .status { color: #737d94; }
  .dot { background: #454c60; }
  ::-webkit-scrollbar-thumb { background: #3c4356; }
}
`

  function ensureShadow() {
    if (state.root && state.root.isConnected) return state.shadow
    const root = document.createElement('div')
    root.setAttribute(HOST_ATTR, '')
    // 宿主页面可能给所有 div 加样式，这里用最高优先级的内联重置兜住
    root.style.cssText = 'all: initial; position: fixed; inset: 0 auto auto 0; width: 0; height: 0; z-index: 2147483647;'
    const shadow = root.attachShadow({ mode: 'closed' })
    const style = document.createElement('style')
    style.textContent = CSS
    shadow.appendChild(style)
    ;(document.body || document.documentElement).appendChild(root)
    state.root = root
    state.shadow = shadow
    // 把宿主与 shadow 挂到自检钩子上：closed shadow 让**本页脚本**读不到浮层 DOM，
    // 但页面上本来就能通过几何命中发现这个宿主节点，所以暴露它不构成额外信息泄露；
    // 换来的是自动化测试与线上排障（console 里 window.__englishLearning.shadow 直接看内容）。
    try {
      if (window.__englishLearning) {
        window.__englishLearning.host = root
        window.__englishLearning.shadow = shadow
      }
    } catch { /* 页面可能冻结 window */ }
    return shadow
  }

  function el(tag, className, text) {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined) node.textContent = text
    return node
  }

  function positionPanel(wrap, rect) {
    const panelWidth = 340
    const margin = 8
    let left = rect.left + rect.width / 2 - panelWidth / 2
    left = Math.max(margin, Math.min(left, window.innerWidth - panelWidth - margin))
    const estimatedHeight = Math.min(420, wrap.getBoundingClientRect().height || 260)
    let top = rect.top - estimatedHeight - 10
    if (top < margin) top = Math.min(window.innerHeight - estimatedHeight - margin, rect.bottom + 10)
    if (top < margin) top = margin
    wrap.style.left = Math.round(left) + 'px'
    wrap.style.top = Math.round(top) + 'px'
  }

  function closeCard() {
    if (state.card && state.card.parentNode) state.card.parentNode.removeChild(state.card)
    state.card = null
    state.current = null
  }

  /** 播放发音：词典音频 → 有道 → chrome.tts。 */
  async function speak(text, kind, audioUrls) {
    const meta = { accent: state.accent }
    const res = await send('tts:candidates', { text, kind, accent: meta.accent, audioUrls })
    const urls = (res && res.urls) || []
    for (const url of urls) {
      try {
        await new Promise((resolve, reject) => {
          const audio = new Audio(url)
          let settled = false
          const done = (ok) => {
            if (settled) return
            settled = true
            ok ? resolve() : reject(new Error('play-failed'))
          }
          audio.addEventListener('ended', () => done(true))
          audio.addEventListener('error', () => done(false))
          audio.play().then(() => {}).catch(() => done(false))
          setTimeout(() => done(false), 6000)
        })
        return true
      } catch {
        // 换下一个来源
      }
    }
    // 兜底：页内 speechSynthesis
    try {
      if (window.speechSynthesis) {
        const utter = new SpeechSynthesisUtterance(String(text))
        utter.lang = state.accent === 'uk' ? 'en-GB' : 'en-US'
        utter.rate = 0.95
        window.speechSynthesis.cancel()
        window.speechSynthesis.speak(utter)
        return true
      }
    } catch { /* 忽略 */ }
    toast('发音不可用', 'error')
    return false
  }

  function renderLoading(rect, text) {
    closeCard()
    const shadow = ensureShadow()
    const wrap = el('div', 'wrap')
    const panel = el('div', 'panel')
    const loading = el('div', 'loading')
    loading.appendChild(el('span', 'spin'))
    loading.appendChild(el('span', '', '查询「' + text + '」…'))
    panel.appendChild(loading)
    wrap.appendChild(panel)
    shadow.appendChild(wrap)
    state.card = wrap
    wrap.style.left = Math.round(Math.max(8, Math.min(rect.left, window.innerWidth - 348))) + 'px'
    wrap.style.top = Math.round(rect.bottom + 8) + 'px'
    return wrap
  }

  function renderResult(rect, result, extra) {
    closeCard()
    const shadow = ensureShadow()
    const wrap = el('div', 'wrap')
    const panel = el('div', 'panel')

    // 头部
    const head = el('div', 'head')
    head.appendChild(el('span', 'word', result.lemma || result.text))
    if (extra && extra.surface && extra.surface.toLowerCase() !== String(result.lemma || '').toLowerCase()) {
      head.appendChild(el('span', 'surface', '（原文 ' + extra.surface + '）'))
    }
    panel.appendChild(head)

    // 音标 + 发音
    const phon = el('div', 'phon')
    const usText = result.phonetic && result.phonetic.us
    if (usText) phon.appendChild(el('span', '', '/' + String(usText).replace(/^\/|\/$/g, '') + '/'))
    const speakBtn = el('button', 'speak')
    speakBtn.appendChild(self.ELICONS ? self.ELICONS.withLabel('speaker', '美', 13) : document.createTextNode('美'))
    speakBtn.addEventListener('click', () => speak(result.text, result.kind, (result.phonetic && result.phonetic.audio) || {}))
    phon.appendChild(speakBtn)
    const speakUk = el('button', 'speak')
    speakUk.appendChild(self.ELICONS ? self.ELICONS.withLabel('speaker', '英', 13) : document.createTextNode('英'))
    speakUk.addEventListener('click', () => {
      const previous = state.accent
      state.accent = 'uk'
      speak(result.text, result.kind, (result.phonetic && result.phonetic.audio) || {}).finally(() => { state.accent = previous })
    })
    phon.appendChild(speakUk)
    if (result.tag) phon.appendChild(el('span', 'tag', result.tag))
    panel.appendChild(phon)

    // 主体
    const body = el('div', 'body')
    if (result.kind === 'sentence' || result.translation) {
      if (result.translation) {
        const trans = el('div', 'trans', result.translation)
        body.appendChild(trans)
      }
    }
    for (const def of result.defs || []) {
      const row = el('div', 'def')
      if (def.pos) row.appendChild(el('span', 'p', def.pos))
      if (def.zh) row.appendChild(el('span', 'zh', def.zh))
      if (def.en) {
        if (def.zh) row.appendChild(document.createElement('br'))
        row.appendChild(el('span', 'en', def.en))
      }
      body.appendChild(row)
    }
    for (const ex of (result.examples || []).slice(0, 3)) {
      const row = el('div', 'ex')
      const en = el('b', '', ex.en || '')
      row.appendChild(en)
      if (ex.zh) {
        row.appendChild(document.createElement('br'))
        row.appendChild(el('span', '', ex.zh))
      }
      body.appendChild(row)
    }
    if (!body.childNodes.length) {
      const err = el('div', 'err', result.hint || '没有查到释义。请在 DeepSeek Harness 里确认模型可用。')
      panel.appendChild(err)
    } else {
      panel.appendChild(body)
    }

    // 底部操作
    const foot = el('div', 'foot')
    const saveBtn = el('button', 'btn primary')
    saveBtn.appendChild(self.ELICONS ? self.ELICONS.withLabel('plus', '收卡', 13) : document.createTextNode('收卡'))
    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true
      saveBtn.textContent = '保存中…'
      const res = await send('card:save', { result, extra: extra || {} })
      if (res && res.ok) {
        saveBtn.textContent = res.created ? '✓ 已收卡' : '✓ 已更新'
        toast(res.created ? '已加入学习卡库' : '卡片已更新', 'ok')
      } else {
        saveBtn.disabled = false
        saveBtn.textContent = '＋ 重试'
        toast('收卡失败：' + ((res && res.error) || '未知错误'), 'error')
      }
    })
    foot.appendChild(saveBtn)

    const sentenceBtn = el('button', 'btn', '译整句')
    sentenceBtn.addEventListener('click', async () => {
      const sentence = (extra && extra.sentence) || result.text
      if (!sentence) return
      sentenceBtn.disabled = true
      sentenceBtn.textContent = '翻译中…'
      const res = await send('dict:lookup', { text: sentence, sentence, context: extra && extra.context })
      sentenceBtn.disabled = false
      sentenceBtn.textContent = '译整句'
      if (res && res.ok && res.result && (res.result.translation || (res.result.defs || []).length)) {
        showTransient(res.result, rect, extra)
      } else {
        toast('整句翻译不可用', 'error')
      }
    })
    foot.appendChild(sentenceBtn)

    const copyBtn = el('button', 'btn', '复制')
    copyBtn.addEventListener('click', async () => {
      const text = [result.lemma || result.text, result.phonetic && result.phonetic.us ? '/' + result.phonetic.us + '/' : '', ...(result.defs || []).map((d) => (d.pos || '') + (d.zh || d.en || ''))]
        .filter(Boolean)
        .join('  ')
      try {
        await navigator.clipboard.writeText(text)
        toast('已复制', 'ok')
      } catch {
        toast('复制失败', 'error')
      }
    })
    foot.appendChild(copyBtn)

    const spacer = el('div', 'spacer')
    foot.appendChild(spacer)
    const status = el('div', 'status')
    const dot = el('span', 'dot ' + (state.hostOnline === true ? 'on' : state.hostOnline === false ? 'off' : ''))
    status.appendChild(dot)
    // 来源与耗时：让用户知道「这是本地词表秒出的，后台还在补全」，
    // 也让排障时一眼看出结果是从哪条链路来的。
    const SOURCE_LABEL = {
      'builtin-glossary': '本地词表',
      'dsh-llm': 'DSH AI',
      'dictionaryapi.dev': '在线词典',
      card: '我的卡',
      memory: '内存缓存',
      cache: '缓存',
      mymemory: '第三方翻译',
      none: ''
    }
    const label = SOURCE_LABEL[result.via] || SOURCE_LABEL[result.source] || result.source || ''
    const enriching = !!(result.via === 'builtin-glossary' || result.source === 'builtin-glossary') && state.hostOnline !== false
    status.appendChild(el('span', '', label + (enriching ? ' · 补全中…' : '') +
      (result.elapsedMs ? ' · ' + result.elapsedMs + 'ms' : '')))
    foot.appendChild(status)
    panel.appendChild(foot)

    wrap.appendChild(panel)
    shadow.appendChild(wrap)
    state.card = wrap
    positionPanel(wrap, rect)

    // 自动发音（默认开）
    if (state.autoSpeak && result.kind !== 'sentence' && result.source !== 'none') {
      speak(result.text, result.kind, (result.phonetic && result.phonetic.audio) || {})
    }
    return wrap
  }

  let toastNode = null
  function toast(text, level = 'ok') {
    const shadow = ensureShadow()
    if (toastNode && toastNode.parentNode) toastNode.parentNode.removeChild(toastNode)
    const node = el('div', 'wrap')
    const panel = el('div', 'panel')
    const body = el('div', level === 'error' ? 'err' : 'loading', text)
    if (level !== 'error') body.textContent = '✓ ' + text
    panel.appendChild(body)
    node.appendChild(panel)
    shadow.appendChild(node)
    node.style.left = Math.round(window.innerWidth / 2 - 170) + 'px'
    node.style.top = '16px'
    toastNode = node
    setTimeout(() => {
      if (node.parentNode) node.parentNode.removeChild(node)
      if (toastNode === node) toastNode = null
    }, 2200)
  }

  /** 整句翻译结果临时替换卡片内容，8 秒后回到原卡。 */
  function showTransient(translated, rect, extra) {
    const keep = state.current
    renderResult(rect, translated, extra)
    setTimeout(() => {
      if (state.current === null && keep) {
        state.current = keep
        renderResult(rect, keep.result, extra)
      }
    }, 8000)
  }

  // ── 交互 ─────────────────────────────────────────────────────────────────
  let pendingTimer = null
  let lastRect = null
  let requestSeq = 0

  async function handleSelection(force, forcedText) {
    const dbg = window.__englishLearning
    if (dbg) dbg.lastTrigger = { at: Date.now(), force: !!force, enabled: state.enabled, blacklisted: isBlacklistedHost() }
    if (!state.enabled || isBlacklistedHost()) return
    const sel = forcedText ? { text: String(forcedText), sentence: '', rect: lastRect || { left: 40, top: 120, bottom: 140, width: 80, height: 20 } } : currentSelection()
    if (dbg) dbg.lastSelection = sel ? { text: sel.text, rect: { left: Math.round(sel.rect.left), top: Math.round(sel.rect.top) } } : null
    if (!sel) return
    if (!force && sel.text === state.current && state.current) return

    const seq = ++requestSeq
    lastRect = sel.rect
    const selectionAt = Date.now()
    renderLoading(sel.rect, sel.text.length > 24 ? sel.text.slice(0, 24) + '…' : sel.text)
    const context = { url: location.href, title: document.title }
    const res = await send('dict:lookup', { text: sel.text, sentence: sel.sentence, context })
    if (seq !== requestSeq) return // 已被更新的选择取代
    if (!res || !res.ok) {
      const shadow = ensureShadow()
      closeCard()
      const wrap = el('div', 'wrap')
      const panel = el('div', 'panel')
      // 区分「超时」与「真失败」：超时通常是 SW 冷启动或网络慢，提示重试而不是让人去翻令牌
      const isTimeout = res && res.code === 'E_TIMEOUT'
      panel.appendChild(el('div', 'err',
        (isTimeout
          ? '查询超时（已等待 ' + Math.round((Date.now() - selectionAt) / 1000) + 's）\n再划一次通常就会命中缓存，会快很多。'
          : '查询失败：' + ((res && res.error) || '未知错误') + '\n（可点右键图标 → 选项，检查 DSH 令牌）')
      ))
      if (isTimeout) {
        const retry = el('button', 'btn', '重试')
        retry.addEventListener('click', () => {
          closeCard()
          handleSelection(true)
        })
        const foot = el('div', 'foot')
        foot.appendChild(retry)
        panel.appendChild(foot)
      }
      wrap.appendChild(panel)
      shadow.appendChild(wrap)
      state.card = wrap
      wrap.style.left = Math.round(Math.max(8, Math.min(sel.rect.left, window.innerWidth - 348))) + 'px'
      wrap.style.top = Math.round(sel.rect.bottom + 8) + 'px'
      return
    }

    state.current = { text: sel.text, result: res.result }
    const extra = { surface: sel.text, sentence: sel.sentence, context }
    renderResult(sel.rect, res.result, extra)

    // 本地词表会「立即出结果 + 后台补全更好的释义」。这里跟一次异步结果：
    // 若后台补全完成，第二次查询会命中内存缓存并返回更完整的内容，就地刷新卡片。
    const localOnly = !!(res.result && (res.result.via === 'builtin-glossary' || res.result.source === 'builtin-glossary'))
    if (localOnly && state.current && state.current.text === sel.text) {
      setTimeout(async () => {
        if (seq !== requestSeq) return
        const again = await send('dict:lookup', { text: sel.text, sentence: sel.sentence, context }, 8000)
        if (seq !== requestSeq) return
        if (!again || !again.ok || !again.result) return
        if (again.result.via === 'builtin-glossary' || again.result.source === 'builtin-glossary') return
        if (!state.current || state.current.text !== sel.text) return
        state.current = { text: sel.text, result: again.result }
        renderResult(sel.rect, again.result, extra)
      }, 1800)
    }
  }

  document.addEventListener(
    'mouseup',
    (event) => {
      if (state.card && state.card.contains && state.card.contains(event.target)) return
      clearTimeout(pendingTimer)
      pendingTimer = setTimeout(() => handleSelection(false), 220)
    },
    true
  )

  document.addEventListener(
    'keyup',
    (event) => {
      if (event.key === 'Shift' || event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        clearTimeout(pendingTimer)
        pendingTimer = setTimeout(() => handleSelection(false), 220)
      }
    },
    true
  )

  document.addEventListener(
    'mousedown',
    (event) => {
      if (state.card && state.card.contains && state.card.contains(event.target)) return
      // 点在浮层外才关
      if (state.card && state.shadow && !state.shadow.host.contains(event.target)) closeCard()
    },
    true
  )

  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape' && state.card) {
        closeCard()
        return
      }
      if (event.altKey && event.shiftKey && (event.key === 'T' || event.key === 't')) {
        event.preventDefault()
        handleSelection(true)
      }
    },
    true
  )

  window.addEventListener('scroll', () => closeCard(), { passive: true, capture: true })

  // ── service worker → 页面消息 ────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((message) => {
    if (!message) return
    if (message.type === 'toast') toast(message.text, message.level)
    if (message.type === 'selection:toggled') {
      state.enabled = message.enabled !== false
      if (!state.enabled) closeCard()
      toast(state.enabled ? '划词已开启' : '划词已关闭', 'ok')
    }
    if (message.type === 'study:overlay') showStudyOverlay()
    if (message.type === 'settings:changed') refreshSettings()
  })

  async function refreshSettings() {
    const res = await send('meta:get')
    if (res && res.ok && res.meta) {
      state.enabled = res.meta.selectionEnabled !== false
      state.accent = res.meta.accent === 'uk' ? 'uk' : 'us'
      state.autoSpeak = res.meta.autoSpeak !== false
      state.mode = res.meta.mode || 'flip'
      state.blacklist = res.meta.blacklist || []
    }
  }

  // ── 页内抽卡（复用 DSH 面板同一套 SRS 快照） ────────────────────────────
  function showStudyOverlay() {
    if (state.study) {
      state.study.remove()
      state.study = null
    }
    const shadow = ensureShadow()
    const wrap = el('div', 'wrap')
    wrap.style.left = '16px'
    wrap.style.top = '16px'
    const panel = el('div', 'panel')
    panel.style.width = '360px'
    const head = el('div', 'head')
    head.appendChild(el('span', 'word', '今日抽卡'))
    const closeBtn = el('button', 'speak', '关闭')
    closeBtn.style.marginLeft = 'auto'
    closeBtn.addEventListener('click', () => {
      wrap.remove()
      state.study = null
    })
    head.appendChild(closeBtn)
    panel.appendChild(head)
    const body = el('div', 'body')
    body.appendChild(el('div', 'loading', '正在取今日队列…'))
    panel.appendChild(body)
    wrap.appendChild(panel)
    shadow.appendChild(wrap)
    state.study = wrap
    loadStudyCard(body, { index: 0 })
  }

  let studyQueue = null
  let studyIndex = 0

  async function loadStudyCard(body, options) {
    body.textContent = ''
    if (!studyQueue) {
      const res = await send('review:queue', {})
      studyQueue = (res && res.queue) || []
      studyIndex = 0
    }
    if (!studyQueue.length) {
      body.appendChild(el('div', 'loading', '今日没有待复习的卡。去网页上划几个词收卡吧！'))
      return
    }
    const row = studyQueue[studyIndex]
    if (!row) {
      body.appendChild(el('div', 'loading', '这一轮抽卡完成，共 ' + studyQueue.length + ' 张。'))
      studyQueue = null
      return
    }
    const card = row.card
    const front = el('div', 'def')
    front.appendChild(el('span', 'zh', card.text))
    body.appendChild(front)
    if (card.phonetic && card.phonetic.us) body.appendChild(el('div', 'phon', '/' + card.phonetic.us + '/'))
    const speakBtn = el('button', 'speak')
    speakBtn.appendChild(self.ELICONS ? self.ELICONS.withLabel('speaker', '发音', 13) : document.createTextNode('发音'))
    speakBtn.addEventListener('click', () => speak(card.text, card.kind, (card.phonetic && card.phonetic.audio) || {}))
    body.appendChild(speakBtn)

    const reveal = el('div', 'trans')
    reveal.textContent = (card.defs || []).map((d) => (d.pos || '') + (d.zh || d.en || '')).join('；') || '（无释义）'
    reveal.style.display = 'none'
    body.appendChild(reveal)

    const foot = el('div', 'foot')
    const flip = el('button', 'btn primary', '显示答案 (空格)')
    flip.addEventListener('click', () => {
      reveal.style.display = 'block'
      foot.textContent = ''
      const labels = ['重来 (1)', '困难 (2)', '良好 (3)', '简单 (4)']
      labels.forEach((label, grade) => {
        const btn = el('button', grade === 2 ? 'btn primary' : 'btn', label)
        btn.addEventListener('click', async () => {
          flip.disabled = true
          btn.disabled = true
          await send('review:grade', { cardId: card.id, grade, mode: 'flip', ms: 0 })
          studyIndex++
          loadStudyCard(body, { index: studyIndex })
        })
        foot.appendChild(btn)
      })
    })
    foot.appendChild(flip)
    body.appendChild(foot)
    if (state.autoSpeak) speak(card.text, card.kind, (card.phonetic && card.phonetic.audio) || {})
  }

  // ── 启动 ─────────────────────────────────────────────────────────────────
  // 自检钩子尽早建立、**且只建一次**：ensureShadow() 只补 host/shadow 字段，
  // 不能整个替换这个对象 —— 否则会把 ready / lookup 等初始化状态覆盖掉
  // （这个坑让「划词事件是否触发」和「设置是否加载成功」都看不见，已修）。
  try {
    window.__englishLearning = {
      version: '1.0.0',
      host: null,
      shadow: null,
      state,
      ready: false,
      initError: '',
      settingsSource: '',
      lastTrigger: null,
      lastSelection: null,
      lookup: (text) => handleSelection(true, text),
      close: closeCard
    }
  } catch { /* 页面可能冻结 window */ }

  refreshSettings()
    .then((res) => {
      if (window.__englishLearning) {
        window.__englishLearning.ready = true
        window.__englishLearning.settingsSource = res && res.ok === false ? 'fallback:' + res.error : 'ok'
      }
    })
    .catch((e) => {
      // 取不到设置就用默认值继续（默认 enabled=true），绝不阻塞划词主功能
      if (window.__englishLearning) {
        window.__englishLearning.ready = true
        window.__englishLearning.initError = String((e && e.message) || e)
      }
    })
    .finally(() => {
      send('sync:health').then((res) => {
        state.hostOnline = !!(res && res.ok && res.health && res.health.ok)
      })
    })
})()
