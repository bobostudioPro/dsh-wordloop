// english-learning — 查词 / 翻译管线（service worker 内运行）
//
// 降级链（每一层结果都写缓存，TTL 30 天）：
//   1. 本地卡库命中（用户自己收过的卡，信息最全）
//   2. 本地词典缓存
//   3. dictionaryapi.dev（英文释义 + 音标 + 例句 + 音频；免费无 key）
//   4. DSH 宿主 /english-l/lookup（LLM 语境释义 + 整句翻译；国内网络唯一可靠通道）
//   5. 内置 CET4/CET6 词表种子（离线兜底）
//   6. MyMemory 整句翻译（可开关，默认关）
//
// 归一化输出：
//   { text, lemma, kind, phonetic:{us,uk,audio:{us,uk}}, defs:[{pos,en,zh}],
//     examples:[{en,zh,source}], translation, source, confidence }

;(function () {
  const DICT_API = 'https://api.dictionaryapi.dev/api/v2/entries/en/'
  const MYMEMORY = 'https://api.mymemory.translated.net/get'

  let glossaryPromise = null
  let fallbackPromise = null

  /** 后缀回退表（词形还原的廉价近似；顺序重要）。 */
  const SUFFIX_RULES = [
    [/ies$/, 'y'], [/ied$/, 'y'], [/ying$/, 'y'],
    [/sses$/, 'ss'], [/shes$/, 'sh'], [/ches$/, 'ch'], [/xes$/, 'x'],
    [/ves$/, 'f'], [/ses$/, 's'],
    [/ing$/, ''], [/ying$/, ''], [/ed$/, ''], [/ly$/, ''], [/er$/, ''], [/est$/, ''],
    [/s$/, ''], [/'s$/, ''], [/'$/, '']
  ]

  /** 生成词形候选（原形优先，逐个尝试）。 */
  function lemmaCandidates(raw) {
    let word = String(raw || '').trim().toLowerCase().replace(/^[^a-z]+|[^a-z'’\-]+$/g, '')
    word = word.replace(/[’]/g, "'")
    const out = []
    const push = (w) => {
      if (w && w.length >= 2 && !out.includes(w)) out.push(w)
    }
    push(word)
    // 复数 / 过去式 / 进行时
    for (const [re, repl] of SUFFIX_RULES) {
      if (re.test(word)) {
        const base = word.replace(re, repl)
        push(base)
        // 双写结尾：running → run、stopped → stop
        if (/([bdfglmnprt])\1$/.test(base)) push(base.slice(0, -1))
        // 去 e 后加 ing/ed：making → make
        if (/ing$|ed$/.test(word) && !/e$/.test(base)) push(base + 'e')
      }
    }
    return out
  }

  const isLikelyWord = (s) => /^[a-zA-Z][a-zA-Z'’\- ]{0,40}$/.test(String(s || '').trim())

  // ── 词典种子 / 兜底小词表（懒加载） ─────────────────────────────────────
  async function glossary() {
    if (!glossaryPromise) {
      glossaryPromise = fetch(chrome.runtime.getURL('src/lib/glossary.seed.json'))
        .then((r) => (r.ok ? r.json() : null))
        .then((json) => (json && json.words) || {})
        .catch(() => ({}))
    }
    return glossaryPromise
  }

  async function smallGlossary() {
    if (!fallbackPromise) {
      fallbackPromise = fetch(chrome.runtime.getURL('src/lib/glossary.fallback.json'))
        .then((r) => (r.ok ? r.json() : null))
        .then((json) => (json && json.words) || {})
        .catch(() => ({}))
    }
    return fallbackPromise
  }

  // ── 各来源实现 ───────────────────────────────────────────────────────────

  /** 卡库里的现成卡 → 归一化结果（信息最全，优先）。 */
  function fromCard(card) {
    return {
      text: card.text,
      lemma: card.lemma || card.text,
      kind: card.kind,
      phonetic: card.phonetic || { us: '', uk: '', audio: {} },
      defs: card.defs || [],
      examples: card.examples || [],
      translation: card.translation || '',
      pos: card.pos || (card.defs && card.defs[0] && card.defs[0].pos) || '',
      source: 'local-card',
      confidence: 1
    }
  }

  /** dictionaryapi.dev 的响应 → 归一化。 */
  function fromDictionaryApi(json, query) {
    if (!Array.isArray(json) || !json.length) return null
    const entry = json[0]
    const phoneticUs = entry.phonetic || ''
    const phoneticUk = ''
    const audio = {}
    for (const p of entry.phonetics || []) {
      if (p.text) {
        if (/us/i.test(p.audio || '') && !phoneticUs) audio.us = p.audio
        if (/uk|-gb/i.test(p.audio || '')) audio.uk = p.audio
      }
      if (p.audio) {
        if (!audio.us) audio.us = p.audio
        else if (!audio.uk && p.audio !== audio.us) audio.uk = p.audio
      }
    }
    const defs = []
    const examples = []
    for (const meaning of entry.meanings || []) {
      for (const d of meaning.definitions || []) {
        if (defs.length < 6) defs.push({ pos: meaning.partOfSpeech || '', en: d.definition || '', zh: '' })
        if (d.example && examples.length < 4) examples.push({ en: d.example, zh: '', source: 'dict' })
      }
    }
    if (!defs.length) return null
    return {
      text: entry.word || query,
      lemma: entry.word || query,
      kind: 'word',
      phonetic: { us: phoneticUs, uk: phoneticUk, audio },
      defs,
      examples,
      translation: '',
      pos: defs[0].pos,
      source: 'dictionaryapi.dev',
      confidence: 0.9
    }
  }

  /** DSH 宿主 /english-l/lookup 的响应 → 归一化。 */
  function fromHost(json, query) {
    if (!json || !json.ok) return null
    const d = json.data || {}
    const defs = (d.defs || []).map((x) => ({ pos: x.pos || '', en: x.en || '', zh: x.zh || '' }))
    if (!defs.length && d.translation && json.kind === 'word') defs.push({ pos: d.pos || '', en: '', zh: d.translation })
    if (!defs.length && !d.translation) return null
    return {
      text: query,
      lemma: d.lemma || query,
      kind: json.kind || 'word',
      phonetic: { us: (d.phonetic && d.phonetic.us) || d.phonetic || '', uk: (d.phonetic && d.phonetic.uk) || '', audio: {} },
      defs,
      examples: (d.examples || []).map((e) => (typeof e === 'string' ? { en: e, zh: '', source: 'llm' } : { en: e.en || '', zh: e.zh || '', source: 'llm' })),
      translation: d.translation || '',
      pos: d.pos || '',
      source: 'dsh-llm',
      confidence: 0.85,
      cached: json.cached === true
    }
  }

  /** 内置词表 → 归一化（离线兜底）。 */
  function fromGlossary(words, query, tagHint) {
    const hit = words[query]
    if (!hit) return null
    const [phonetic, translation] = hit
    // ECDICT 的译文里带 `词性. 释义` 前缀，拆出词性更利于展示
    const posMatch = String(translation).match(/^([a-z]{1,5})\.\s*/i)
    return {
      text: query,
      lemma: query,
      kind: 'word',
      phonetic: { us: phonetic || '', uk: '', audio: {} },
      defs: [{ pos: posMatch ? posMatch[1] + '.' : '', en: '', zh: String(translation).replace(/^[a-z]{1,5}\.\s*/i, '') }],
      examples: [],
      translation: '',
      pos: posMatch ? posMatch[1] + '.' : '',
      tag: hit[2] || tagHint || '',
      source: 'builtin-glossary',
      confidence: 0.6
    }
  }

  const fetchJson = async (url, options = {}, timeoutMs = 2500) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetch(url, Object.assign({ signal: controller.signal }, options))
      if (!res.ok) {
        const err = new Error('HTTP ' + res.status)
        err.status = res.status
        throw err
      }
      return await res.json()
    } finally {
      clearTimeout(timer)
    }
  }

  // ── 内存缓存 + 端点健康（性能关键） ───────────────────────────────────────
  //
  // 为什么要内存缓存：SW 活着的时候，同一个词反复划（很常见）不该每次都走
  // IndexedDB；划词是交互式操作，几十毫秒的差别就是「跟手」与「卡」的区别。
  const MEM_TTL = 10 * 60 * 1000
  const MEM_MAX = 400
  const memCache = new Map()

  function memGet(key) {
    const hit = memCache.get(key)
    if (!hit) return null
    if (Date.now() - hit.at > MEM_TTL) {
      memCache.delete(key)
      return null
    }
    return hit.data
  }

  function memSet(key, data) {
    if (memCache.size >= MEM_MAX) {
      const oldest = memCache.keys().next().value
      if (oldest !== undefined) memCache.delete(oldest)
    }
    memCache.set(key, { at: Date.now(), data })
  }

  /**
   * 端点熔断：dictionaryapi.dev 在部分网络下必然超时（Cloudflare 被墙），
   * 每次划词都白等 2.5s 纯属浪费。连续失败后冷却一段时间直接跳过。
   */
  const circuit = new Map()
  const CIRCUIT_COOLDOWN = 10 * 60 * 1000

  function circuitOpen(name) {
    const state = circuit.get(name)
    return !!(state && state.until > Date.now())
  }

  function circuitFail(name) {
    const state = circuit.get(name) || { fails: 0 }
    state.fails += 1
    if (state.fails >= 2) state.until = Date.now() + CIRCUIT_COOLDOWN
    circuit.set(name, state)
  }

  function circuitOk(name) {
    circuit.set(name, { fails: 0 })
  }

  // ── 主流程 ───────────────────────────────────────────────────────────────
  /**
   * 查词 / 翻译。
   *
   * 性能设计（这是让划词「跟手」的关键，改动前请先读这段）：
   *   1. **本地优先、立即返回**：卡库 → 内存 → 内置词表。命中就马上出结果，
   *      绝不等网络。内置词表覆盖 CET4/CET6，绝大多数划词走的就是这条路。
   *   2. **网络在后台补全**：本地命中的结果会异步去取更好的释义（词典 + 宿主 LLM），
   *      写进缓存供下次使用；如果用户还停在同一个卡片上（有 refresh 回调）就顺带刷新。
   *   3. **并行而非串行**：词典 API 与宿主 LLM 同时发起，不再一个等一个。
   *      改动前是四级串行，最坏情况 2.5s × N 词形 + 6s，必然超过 8s 的消息超时。
   *   4. **总时长有上限**：DEADLINE=6s 内交付，超时就交付已有内容，绝不给用户空白。
   *   5. **失败端点熔断**：连不上 2 次就冷却 10 分钟不再尝试。
   *
   * @param {object} p
   * @param {string} p.text        划选的词或句子
   * @param {string} [p.sentence]  词所在的原句（给 LLM 提供语境）
   * @param {object} [p.context]   { url, title }
   * @param {boolean} [p.force]    跳过缓存
   * @param {function} [p.hostLookup] (payload) => Promise<json>；由 background 注入
   * @param {object} [p.db]        ELDB 引用
   * @param {boolean} [p.allowMyMemory] 是否允许第三方整句翻译兜底（默认 false）
   * @param {function} [p.onUpdate] 后台补全完成后回调（result）→ 用于刷新已显示的卡片
   * @param {number} [p.deadlineMs] 网络阶段总时长上限，默认 6000
   */
  async function lookup(p) {
    const DB = p.db || self.ELDB
    const raw = String(p.text || '').trim()
    if (!raw) throw new Error('空文本')
    const isSentence = !isLikelyWord(raw) || raw.trim().split(/\s+/).length > 2
    const kind = isSentence ? 'sentence' : 'word'
    const candidates = kind === 'word' ? lemmaCandidates(raw) : []
    const normLemma = candidates[0] || raw.toLowerCase()
    const cacheKey = (kind === 'word' ? 'w:' + normLemma : 's:' + raw.slice(0, 80)) + '|' + kind
    const startedAt = Date.now()
    const deadlineMs = Number(p.deadlineMs) > 0 ? Number(p.deadlineMs) : 6000

    const stamp = (result, via) =>
      Object.assign({}, result, {
        via: via || (result && result.source) || '',
        elapsedMs: Date.now() - startedAt
      })

    // ── 阶段 1：本地（同步，立即交付） ──────────────────────────────────
    if (!p.force) {
      const memHit = memGet(cacheKey)
      if (memHit) return stamp(memHit, 'memory')

      if (kind === 'word') {
        for (const cand of candidates) {
          const card = await DB.getCard(DB.wordId(cand))
          if (card && !card.deleted) {
            const fromCardResult = Object.assign(fromCard(card), { cached: true, fromCard: true })
            memSet(cacheKey, fromCardResult)
            return stamp(fromCardResult, 'card')
          }
        }
      } else {
        const card = await DB.getCard(await DB.sentenceId(raw))
        if (card && !card.deleted) {
          const fromCardResult = Object.assign(fromCard(card), { cached: true, fromCard: true })
          memSet(cacheKey, fromCardResult)
          return stamp(fromCardResult, 'card')
        }
      }

      const diskCached = await DB.getCache(cacheKey)
      if (diskCached) {
        memSet(cacheKey, diskCached)
        return stamp(diskCached, 'cache')
      }
    }

    // 内置词表：**本地就有，立即给结果**，网络补全放后台
    if (kind === 'word') {
      const words = await glossary()
      for (const cand of candidates) {
        const local = fromGlossary(words, cand)
        if (local) {
          local.surface = raw
          if (!local.defs.some((d) => d.zh)) local.hint = '只有英文释义；联网后会更完整'
          memSet(cacheKey, local)
          DB.setCache(cacheKey, local).catch(() => {})
          // 后台补全（不阻塞首次返回）
          enrichInBackground({ ...p, DB, kind, raw, candidates, cacheKey, hostLookup: p.hostLookup, allowMyMemory: p.allowMyMemory })
          return stamp(local, 'builtin-glossary')
        }
      }
    }

    // ── 阶段 2：网络（并行 + **真正**的总时长上限） ────────────────────
    const deadline = startedAt + deadlineMs
    const remaining = () => deadline - Date.now()

    const tasks = []

    // 2a) dictionaryapi.dev（单词；熔断后直接跳过）
    if (kind === 'word' && !circuitOpen('dictionaryapi')) {
      tasks.push(dictApiFirstHit(candidates, deadline).catch(() => null))
    }

    // 2b) 宿主 LLM（语境释义 / 整句翻译）
    if (p.hostLookup) {
      tasks.push(
        (async () => {
          const json = await p.hostLookup({
            word: raw,
            sentence: p.sentence || (kind === 'sentence' ? raw : ''),
            context: p.context,
            kind
          })
          const parsed = fromHost(json, raw)
          if (!parsed) return null
          parsed.kind = kind
          return parsed
        })().catch(() => null)
      )
    }

    // ⚠ 关键：不能用 Promise.all —— 它会等所有分支结束，慢分支会把用户挂住
    //   （实测过一个 30s 的宿主分支让整个查词 30015ms 才返回）。
    //   这里按 deadline 逐个 race，谁超时就把谁丢掉，用已有结果先交付。
    if (tasks.length) {
      const settled = await settleWithDeadline(tasks, deadline)
      const best = pickBest(settled.filter(Boolean), kind)

      if (best) {
        if (kind === 'word') {
          const words = await glossary()
          for (const cand of candidates) {
            const g = fromGlossary(words, cand)
            if (g) {
              best.tag = best.tag || g.tag
              if (!best.phonetic.us) best.phonetic.us = g.phonetic.us
              break
            }
          }
        }
        if (worthCaching(best)) {
          memSet(cacheKey, best)
          DB.setCache(cacheKey, best).catch(() => {})
        }
        return stamp(best, best.source)
      }
    }

    // ── 阶段 3：整句第三方兜底（默认关闭） ─────────────────────────────
    if (kind === 'sentence' && p.allowMyMemory) {
      try {
        const q = new URLSearchParams({ q: raw.slice(0, 480), langpair: 'en|zh-CN' })
        const json = await fetchJson(MYMEMORY + '?' + q.toString(), {}, Math.min(Math.max(remaining(), 500), 4000))
        const zh = json && json.responseData && json.responseData.translatedText
        if (zh) {
          const result = {
            text: raw, lemma: raw, kind: 'sentence', phonetic: { us: '', uk: '', audio: {} },
            defs: [], examples: [], translation: zh, source: 'mymemory', confidence: 0.5
          }
          if (worthCaching(result)) memSet(cacheKey, result)
          return stamp(result, 'mymemory')
        }
      } catch { /* 忽略 */ }
    }

    return stamp({
      text: raw,
      lemma: raw,
      kind,
      phonetic: { us: '', uk: '', audio: {} },
      defs: [],
      examples: [],
      translation: '',
      source: 'none',
      notFound: true,
      hint: kind === 'word'
        ? '本地词表没有这个词；请确认 DeepSeek Harness 正在运行以使用 AI 释义'
        : '翻译不可用；请确认 DeepSeek Harness 正在运行'
    }, 'none')
  }

  /**
   * 按 deadline 收集并行任务的结果：谁先回来算谁，超时的直接丢弃。
   * 不用 Promise.all —— 它会等最慢的那个，把「慢」变成「卡住」。
   */
  async function settleWithDeadline(promises, deadlineMsEpoch) {
    const wrapped = promises.map((promise) =>
      Promise.resolve(promise).catch(() => null)
    )
    const budget = Math.max(0, deadlineMsEpoch - Date.now())
    let timer = null
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve('__deadline__'), budget)
    })
    try {
      const first = await Promise.race([Promise.all(wrapped).then((list) => list), timeout])
      if (first !== '__deadline__') return first
      // 超时：把已经完成的挑出来（不等剩下的）
      const done = await Promise.all(wrapped.map((p) => Promise.race([p, Promise.resolve(null)])))
      return done
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  /** 按顺序试词形，整体受 deadline 约束；超时同样计入熔断（否则慢端点永远不熔断）。 */
  async function dictApiFirstHit(candidates, deadlineEpoch) {
    for (const cand of candidates) {
      const left = deadlineEpoch - Date.now()
      if (left <= 200) break
      // 每个词形至少给 800ms 证据窗口（否则永远拿不到「连不上」的结论，熔断失效），
      // 但又不能超过总剩余时间。
      const timeout = Math.max(800, Math.min(2500, left - 100))
      try {
        const json = await fetchJson(DICT_API + encodeURIComponent(cand), {}, timeout)
        const parsed = fromDictionaryApi(json, cand)
        if (parsed) {
          circuitOk('dictionaryapi')
          return parsed
        }
      } catch (e) {
        if (e && e.status && e.status >= 400 && e.status < 500) {
          circuitOk('dictionaryapi') // 词不存在 ≠ 端点有问题
          continue
        }
        // 网络失败 / 超时：都算端点不健康
        circuitFail('dictionaryapi')
        if (circuitOpen('dictionaryapi')) break
      }
    }
    return null
  }

  /**
   * 是否值得缓存。
   * ⚠ 绝不缓存「没查到」：否则一次网络抖动会被当成长期结论，
   * 再划同一个词就直接返回空结果（实测过这个坑），用户会以为功能坏了。
   */
  function worthCaching(result) {
    if (!result || result.notFound) return false
    if (result.defs && result.defs.length) return true
    if (result.translation) return true
    if (result.examples && result.examples.length) return true
    return false
  }

  /** 在多个来源里挑信息量最大的那个。 */
  function pickBest(list, kind) {
    if (!list.length) return null
    const score = (r) => {
      let s = 0
      if (kind === 'sentence' || r.translation) s += r.translation ? 4 : 0
      if (r.defs && r.defs.length) s += 3
      if (r.defs && r.defs.some((d) => d.zh)) s += 3
      if (r.phonetic && (r.phonetic.us || r.phonetic.uk)) s += 1
      if (r.examples && r.examples.length) s += 1
      s += (r.confidence || 0)
      return s
    }
    const sorted = list.slice().sort((a, b) => score(b) - score(a))
    const best = sorted[0]
    // 合并：宿主的中文释义补到词典的英文释义上，反之亦然
    const withZh = sorted.find((r) => r.defs && r.defs.some((d) => d.zh))
    if (withZh && withZh !== best && best.defs && best.defs.length) {
      best.defs = best.defs.map((d, i) => Object.assign({}, d, { zh: d.zh || (withZh.defs[i] && withZh.defs[i].zh) || '' }))
      if (!best.defs.some((d) => d.zh)) best.defs.push({ pos: '', zh: withZh.defs[0].zh || '', en: '' })
    }
    if (!best.translation) {
      const withTrans = sorted.find((r) => r.translation)
      if (withTrans) best.translation = withTrans.translation
    }
    if (!best.examples || !best.examples.length) {
      const withEx = sorted.find((r) => r.examples && r.examples.length)
      if (withEx) best.examples = withEx.examples
    }
    return best
  }

  /**
   * 后台补全：本地词表命中后，异步去取更完整的释义并写缓存。
   * 不阻塞用户；若用户还停在同一张卡上（p.onUpdate）就顺带刷新显示。
   */
  function enrichInBackground(p) {
    if (p.__enriching) return
    const run = (async () => {
      const tasks = []
      if (!circuitOpen('dictionaryapi')) {
        tasks.push(dictApiFirstHit(p.candidates, Date.now() + 3500).catch(() => null))
      }
      if (p.hostLookup) {
        tasks.push(
          (async () => {
            const json = await p.hostLookup({
              word: p.raw,
              sentence: p.sentence || '',
              context: p.context,
              kind: 'word'
            })
            return fromHost(json, p.raw)
          })().catch(() => null)
        )
      }
      if (!tasks.length) return
      const settled = (await settleWithDeadline(tasks, Date.now() + 8000)).filter(Boolean)
      const best = pickBest(settled, p.kind)
      if (!best) return

      // ⚠ 合并而不是替换：本地词表的中文释义是用户真正要的东西，
      // 网络结果（尤其 dictionaryapi.dev 只有英文释义）只能做补充。
      // 早先把网络结果整个覆盖进缓存，1.8s 后卡片上的中文释义被刷成英文 ——
      // E2E 断言「有中文释义」就是这么抓到这个回归的。
      const words = await (async () => {
        try { return await glossary() } catch { return {} }
      })()
      let local = null
      for (const cand of p.candidates) {
        local = fromGlossary(words, cand)
        if (local) break
      }
      if (local) {
        const localZhDefs = (local.defs || []).filter((d) => d.zh)
        const bestHasZh = (best.defs || []).some((d) => d.zh)
        if (!bestHasZh && localZhDefs.length) {
          // 中文义项在前，英文补充在后（最多留 4 条）
          best.defs = localZhDefs.concat((best.defs || []).slice(0, 3))
        }
        if (!best.phonetic.us && local.phonetic.us) best.phonetic.us = local.phonetic.us
        best.tag = best.tag || local.tag
        if (!best.translation && local.translation) best.translation = local.translation
      }
      best.surface = p.raw
      if (!worthCaching(best)) return
      memSet(p.cacheKey, best)
      await p.DB.setCache(p.cacheKey, best).catch(() => {})
      if (typeof p.onUpdate === 'function') {
        try { p.onUpdate(Object.assign({}, best, { enriched: true })) } catch { /* 忽略 */ }
      }
    })().catch(() => {})
    void run
  }

  /** 预热：SW 启动/首次 ping 时调用，避免首次查词的词表加载延迟。 */
  function warmup() {
    glossary().catch(() => {})
    smallGlossary().catch(() => {})
  }

  self.ELDICT = { lookup, warmup, lemmaCandidates, isLikelyWord, fromCard, fromGlossary, circuitState: () => Object.fromEntries(circuit) }
})()
