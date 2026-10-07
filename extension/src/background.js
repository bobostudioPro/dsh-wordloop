// english-learning — MV3 service worker：消息中心 + 同步调度
//
// 设计：所有网络请求与卡库写入都收在这里，content script / 弹窗 / 复习页只发消息，
// 避免每个上下文各自实现一遍缓存与重试。库文件是普通脚本（挂 self.EL* 命名空间），
// 用 importScripts 同步装载。

// ⚠ importScripts 的路径相对**本脚本所在目录**（src/）解析，不是扩展根目录。
//   写成 'src/lib/db.js' 会变成 chrome-extension://<id>/src/src/lib/db.js → 整个
//   service worker 在启动时抛 NetworkError 直接死掉，而 content script 却照常工作，
//   表现就是「页面能划词但永远查不到数据」。这里用 './lib/...' 纠回来。
importScripts(
  './lib/db.js',
  './lib/srs.js',
  './lib/dict.js',
  './lib/audio.js',
  './lib/stats.js',
  './lib/sync.js'
)

const DB = self.ELDB
const SRS = self.ELSRS
const DICT = self.ELDICT
const STATS = self.ELSTATS
const SYNC = self.ELSYNC

const ALARM_SYNC = 'el-sync'
const SYNC_PERIOD_MINUTES = 1
const CONTEXT_MENU_ID = 'el-lookup-selection'

// ── 工具 ─────────────────────────────────────────────────────────────────
const nowIso = () => new Date().toISOString()

async function getMetaAll() {
  return DB.getAllMeta()
}

async function isBlacklisted(url, list) {
  if (!url || !Array.isArray(list) || !list.length) return false
  try {
    const host = new URL(url).hostname
    return list.some((entry) => {
      const pattern = String(entry || '').trim().toLowerCase()
      if (!pattern) return false
      if (pattern.startsWith('*.')) return host === pattern.slice(2) || host.endsWith(pattern.slice(1))
      return host === pattern || host.endsWith('.' + pattern)
    })
  } catch {
    return false
  }
}

async function getWordBundle() {
  const json = await fetch(chrome.runtime.getURL('src/lib/glossary.seed.json')).then((r) => r.json())
  return json.words || {}
}

// ── 查词 / 翻译 ───────────────────────────────────────────────────────────
async function doLookup(payload) {
  const meta = await getMetaAll()
  const hostLookup = async (body) => {
    // 宿主侧给的是 6s 上限（dict.js 的 deadline 是 6s），这里留一点余量。
    // 早先写 20s，比消息超时还长，等于把「慢」直接变成「超时报错」。
    const json = await SYNC.request(meta, '/lookup', { method: 'POST', body, timeoutMs: 6000 })
    return json
  }
  return DICT.lookup({
    text: payload.text,
    sentence: payload.sentence,
    context: payload.context,
    force: payload.force === true,
    allowMyMemory: meta.allowMyMemory === true,
    deadlineMs: Number(payload.deadlineMs) > 0 ? Number(payload.deadlineMs) : 6000,
    db: DB,
    hostLookup: meta.token ? hostLookup : undefined
  })
}

// ── 收卡 ─────────────────────────────────────────────────────────────────
/**
 * 把一次查询结果落库。
 * @param {object} result   DICT.lookup 的返回值
 * @param {object} [extra]  { surface, context, tags, source }
 */
async function saveCard(result, extra = {}) {
  const isSentence = result.kind === 'sentence'
  const id = isSentence ? await DB.sentenceId(result.text) : DB.wordId(result.lemma || result.text)
  const existing = await DB.getCard(id)
  const now = Date.now()

  const context = Object.assign({ url: '', title: '', sentence: '', domain: '' }, extra.context || {})
  if (context.url && !context.domain) {
    try { context.domain = new URL(context.url).hostname } catch { /* 忽略 */ }
  }

  const card = {
    id,
    kind: isSentence ? 'sentence' : 'word',
    text: existing ? existing.text : isSentence ? result.text : result.lemma || result.text,
    surface: extra.surface || result.surface || '',
    lemma: isSentence ? result.text : result.lemma || result.text,
    pos: result.pos || '',
    phonetic: result.phonetic || { us: '', uk: '', audio: {} },
    defs: (result.defs && result.defs.length ? result.defs : existing && existing.defs) || [],
    examples: (result.examples && result.examples.length ? result.examples : existing && existing.examples) || [],
    translation: result.translation || (existing && existing.translation) || '',
    context: Object.assign({}, existing && existing.context, context),
    tags: Array.from(new Set([...(existing && existing.tags) || [], ...(extra.tags || []), result.tag].filter(Boolean))),
    source: extra.source || (existing && existing.source) || 'selection',
    srs: (existing && existing.srs) || SRS.freshSrs(now),
    createdAt: (existing && existing.createdAt) || now,
    updatedAt: now,
    deleted: false,
    _rev: (existing && existing._rev) || 0
  }
  const saved = await DB.putCard(card, { queue: true })

  // 今日新卡计数（离线也要能约束 newLimit）
  if (!existing) {
    const meta = await getMetaAll()
    const key = SRS.dayKey(now)
    const counter = Object.assign({}, meta.newToday || {})
    counter[key] = (counter[key] || 0) + 1
    await DB.setMeta('newToday', counter)
    // 新卡首次学习事件
    await SYNC.recordReviewEvent(DB, {
      cardId: id, at: now, grade: 0, mode: 'add', ms: 0, state: 'new', new: true
    })
  }
  return { card: saved, created: !existing }
}

// ── 复习 ─────────────────────────────────────────────────────────────────
async function gradeCard(payload) {
  const { cardId, grade, ms, mode } = payload
  const card = await DB.getCard(cardId)
  if (!card) throw new Error('卡不存在: ' + cardId)
  const now = Date.now()
  const before = card.srs
  const { srs, wasNew, passed } = SRS.review(before, grade, now)
  const updated = await DB.patchCard(cardId, { srs }, { queue: true })
  await SYNC.recordReviewEvent(DB, {
    cardId,
    at: now,
    grade,
    mode: mode || 'flip',
    ms: Math.max(0, Math.round(ms || 0)),
    state: before.state,
    new: wasNew
  })
  return { card: updated, wasNew, passed, dueInMs: srs.due - now, preview: SRS.previewIntervals(srs, now) }
}

async function buildTodayQueue(payload = {}) {
  const meta = await getMetaAll()
  const cards = await DB.allCards()
  const newUsedToday = (meta.newToday || {})[SRS.dayKey(Date.now())] || 0
  return SRS.buildQueue({
    cards,
    now: Date.now(),
    newLimit: Number(meta.newLimit) > 0 ? Number(meta.newLimit) : 30,
    reviewLimit: Number(meta.reviewLimit) > 0 ? Number(meta.reviewLimit) : 200,
    newUsedToday,
    surpriseRatio: Number.isFinite(meta.surpriseRatio) ? Number(meta.surpriseRatio) : 0.15
  }).map((row) => ({
    id: row.card.id,
    reason: row.reason,
    previews: SRS.previewIntervals(row.card.srs, Date.now()),
    card: payload.full === false
      ? { id: row.card.id, text: row.card.text, kind: row.card.kind, srs: row.card.srs }
      : row.card
  }))
}

async function getStats(payload = {}) {
  const [events, cards] = await Promise.all([DB.allEvents(), DB.allCards()])
  return STATS.summarize({ events, cards, now: Date.now(), days: Number(payload.days) || 30 })
}

// ── 同步 ─────────────────────────────────────────────────────────────────
let syncing = false
async function runSync(reason = 'manual') {
  if (syncing) return { ok: false, code: 'E_BUSY', error: '同步进行中' }
  const meta = await getMetaAll()
  if (!meta.token) {
    await DB.patchMeta({ lastSyncError: '尚未配对：请在选项页填入 DSH 令牌', lastSyncCode: 'E_NO_TOKEN' })
    return { ok: false, code: 'E_NO_TOKEN', error: '尚未配对' }
  }
  syncing = true
  try {
    const result = await SYNC.once(DB)
    await DB.patchMeta({ lastSyncReason: reason })
    if (result.ok) {
      await DB.purgeOlderThan(30)
      broadcast({ type: 'sync:done', result })
    } else {
      broadcast({ type: 'sync:failed', result })
    }
    return result
  } finally {
    syncing = false
  }
}

/** 广播给所有扩展页面（弹窗/复习页）。没有接收方是常态，必须吞掉错误。 */
function broadcast(message) {
  try {
    // MV3：同时传回调与走 Promise 的形式在不同版本上行为不同，这里只取 Promise 形态并兜住同步异常。
    const returned = chrome.runtime.sendMessage(message)
    if (returned && typeof returned.catch === 'function') returned.catch(() => {})
  } catch {
    /* 没有接收方 / 版本不支持 Promise 形态 —— 都不是错误 */
  }
}

function scheduleSync() {
  chrome.alarms.create(ALARM_SYNC, { periodInMinutes: SYNC_PERIOD_MINUTES, delayInMinutes: 0.2 })
}

// ── 消息路由 ─────────────────────────────────────────────────────────────
const HANDLERS = {
  async ping() {
    // 预热词表：SW 每次唤醒都会走到这里（content script 启动时会 ping/health），
    // 提前把 547KB 词表读进内存，避免「第一次划词特别慢」。
    DICT.warmup()
    const meta = await getMetaAll()
    return { ok: true, version: chrome.runtime.getManifest().version, extId: chrome.runtime.id, meta }
  },

  async 'meta:get'() {
    return { ok: true, meta: await getMetaAll() }
  },

  async 'meta:set'(payload) {
    const patch = Object.assign({}, payload.patch || {})
    delete patch.since
    await DB.patchMeta(patch)
    if (payload.patch && Object.entries(payload.patch).some(([k]) => ['token', 'host'].includes(k))) {
      await DB.patchMeta({ lastSyncError: '', lastSyncCode: 'RESET' })
      runSync('credentials-changed').catch(() => {})
    }
    return { ok: true, meta: await getMetaAll() }
  },

  async 'dict:lookup'(payload) {
    return { ok: true, result: await doLookup(payload) }
  },

  async 'card:save'(payload) {
    const saved = await saveCard(payload.result, payload.extra || {})
    broadcast({ type: 'card:saved', id: saved.card.id, created: saved.created })
    runSync('card-save').catch(() => {})
    return Object.assign({ ok: true }, saved)
  },

  async 'card:get'(payload) {
    return { ok: true, card: await DB.getCard(payload.id) }
  },

  async 'card:list'(payload = {}) {
    let cards = await DB.allCards()
    const q = String(payload.query || '').trim().toLowerCase()
    if (q) {
      cards = cards.filter(
        (c) =>
          String(c.text || '').toLowerCase().includes(q) ||
          (c.defs || []).some((d) => String(d.zh || '').toLowerCase().includes(q) || String(d.en || '').toLowerCase().includes(q)) ||
          (c.tags || []).some((t) => String(t).toLowerCase().includes(q))
      )
    }
    if (payload.tag) cards = cards.filter((c) => (c.tags || []).includes(payload.tag))
    if (payload.state) cards = cards.filter((c) => c.srs && c.srs.state === payload.state)
    if (payload.kind) cards = cards.filter((c) => c.kind === payload.kind)
    cards.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    return { ok: true, total: cards.length, cards: cards.slice(0, Number(payload.limit) || 200) }
  },

  async 'card:patch'(payload) {
    const card = await DB.patchCard(payload.id, payload.patch, { queue: true })
    runSync('card-patch').catch(() => {})
    return { ok: true, card }
  },

  async 'card:delete'(payload) {
    await DB.deleteCard(payload.id, { queue: true })
    runSync('card-delete').catch(() => {})
    return { ok: true }
  },

  async 'card:import'(payload) {
    const words = Array.isArray(payload.words) ? payload.words : []
    if (!words.length) return { ok: false, error: '没有可导入的词' }
    const glossary = await getWordBundle()
    let created = 0
    const now = Date.now()
    for (const raw of words) {
      const word = DB.normalizeWord(raw)
      if (!word) continue
      const id = DB.wordId(word)
      const existing = await DB.getCard(id)
      if (existing) continue
      const g = DICT.fromGlossary(glossary, word)
      await DB.putCard(
        {
          id,
          kind: 'word',
          text: word,
          lemma: word,
          pos: g ? g.pos : '',
          phonetic: g ? g.phonetic : { us: '', uk: '', audio: {} },
          defs: g ? g.defs : [],
          examples: [],
          translation: '',
          context: {},
          tags: (g && g.tag ? [g.tag] : []).concat(payload.tags || []),
          source: 'seed',
          srs: SRS.freshSrs(now),
          createdAt: now,
          updatedAt: now,
          deleted: false,
          _rev: 0
        },
        { queue: true }
      )
      created++
    }
    runSync('card-import').catch(() => {})
    return { ok: true, created, skipped: words.length - created }
  },

  async 'review:queue'(payload) {
    return { ok: true, queue: await buildTodayQueue(payload) }
  },

  async 'review:grade'(payload) {
    const result = await gradeCard(payload)
    runSync('review').catch(() => {})
    return Object.assign({ ok: true }, result)
  },

  async 'stats:get'(payload) {
    return { ok: true, stats: await getStats(payload) }
  },

  async 'sync:run'(payload) {
    return Object.assign({ ok: true }, await runSync(payload && payload.reason ? payload.reason : 'manual'))
  },

  async 'sync:health'() {
    const meta = await getMetaAll()
    return { ok: true, health: await SYNC.health(meta) }
  },

  /**
   * 校验一组（可能尚未保存的）地址 + 令牌。
   * 打的是带鉴权的 /selfcheck，而不是免鉴权的 /health ——
   * 后者会把「令牌错」显示成「已连接」，是必须避免的假阳性。
   */
  async 'sync:check'(payload = {}) {
    const current = await getMetaAll()
    const meta = { host: payload.host || current.host, token: payload.token || current.token }
    try {
      const check = await SYNC.request(meta, '/selfcheck', { method: 'GET', timeoutMs: 8000 })
      return { ok: true, check: Object.assign({ ok: true }, check) }
    } catch (e) {
      return {
        ok: false,
        status: e.status || 0,
        code: e.code || 'E_UNKNOWN',
        error: String((e && e.message) || e),
        check: { ok: false, status: e.status || 0 }
      }
    }
  },

  /** 词表种子查询（options 页做词表预览/导入用）。 */
  async 'glossary:info'() {
    const words = await getWordBundle()
    const keys = Object.keys(words)
    return { ok: true, count: keys.length, sample: keys.slice(0, 30).map((w) => ({ word: w, phonetic: words[w][0], zh: words[w][1], tag: words[w][2] })) }
  },

  async 'tts:candidates'(payload) {
    return { ok: true, urls: self.ELTTS.candidateUrls(payload) }
  },

  async 'log'(payload) {
    const meta = await getMetaAll()
    if (meta.token) {
      SYNC.request(meta, '/log', {
        method: 'POST',
        body: Object.assign({ at: nowIso() }, payload),
        timeoutMs: 4000
      }).catch(() => {})
    }
    return { ok: true }
  },

  async 'purge'(payload) {
    const removed = await DB.purgeOlderThan(Number(payload && payload.days) || 30)
    const cache = await DB.clearCache()
    return { ok: true, removed, cache }
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const type = message && message.type
  const handler = HANDLERS[type]
  if (!handler) {
    sendResponse({ ok: false, error: '未知消息类型: ' + type })
    return false
  }
  Promise.resolve()
    .then(() => handler(message.payload || {}, sender))
    .then((result) => sendResponse(result))
    .catch((e) => {
      sendResponse({ ok: false, error: String((e && e.message) || e), code: (e && e.code) || 'E_UNKNOWN' })
    })
  return true // 异步响应
})

// ── 生命周期 ─────────────────────────────────────────────────────────────
chrome.runtime.onInstalled.addListener(async (details) => {
  try {
    await DB.patchMeta({ extId: chrome.runtime.id, installedAt: Date.now(), installReason: details.reason })
  } catch (e) {
    console.warn('[english-learning] 初始化失败', e)
  }
  if (chrome.contextMenus) {
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create({
        id: CONTEXT_MENU_ID,
        title: '查「%s」并收进英语学习卡',
        contexts: ['selection']
      })
    })
  }
  scheduleSync()
  runSync('installed').catch(() => {})
})

chrome.runtime.onStartup.addListener(() => {
  scheduleSync()
  runSync('startup').catch(() => {})
})

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_SYNC) runSync('alarm').catch(() => {})
})

if (chrome.contextMenus) {
  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId !== CONTEXT_MENU_ID || !info.selectionText) return
    try {
      const result = await doLookup({ text: info.selectionText.trim(), context: { url: info.pageUrl, title: tab && tab.title } })
      await saveCard(result, { source: 'selection', context: { url: info.pageUrl || '', title: (tab && tab.title) || '', sentence: '' } })
      if (tab && tab.id) {
        chrome.tabs.sendMessage(tab.id, { type: 'toast', text: '已收卡：' + result.text, level: 'ok' }).catch(() => {})
      }
    } catch (e) {
      if (tab && tab.id) {
        chrome.tabs.sendMessage(tab.id, { type: 'toast', text: '收卡失败：' + String(e.message || e), level: 'error' }).catch(() => {})
      }
    }
  })
}

chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'toggle-selection') {
    const meta = await getMetaAll()
    const next = !meta.selectionEnabled
    await DB.patchMeta({ selectionEnabled: next })
    broadcast({ type: 'selection:toggled', enabled: next })
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
    if (tabs[0] && tabs[0].id) {
      chrome.tabs.sendMessage(tabs[0].id, { type: 'selection:toggled', enabled: next }).catch(() => {})
    }
  } else if (command === 'start-review') {
    chrome.tabs.create({ url: chrome.runtime.getURL('study.html') })
  }
})

// 首次唤醒时兜底建 alarm（SW 被回收后重启也要有）
scheduleSync()
