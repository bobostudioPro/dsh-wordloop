// english-learning — IndexedDB 卡库（扩展侧本地权威副本）
//
// 该文件是**普通脚本**（无 import/export），可同时被：
//   * service worker  → 由 background.js 用 importScripts 装载
//   * content script / 扩展页面 → 动态 import() 后取 self.ELDB
// 载入后暴露 `self.ELDB`。字段定义见 dsh-plugin/data-format.md。

;(function () {
  const DB_NAME = 'english-learning'
  const DB_VERSION = 1
  const STORE = { CARDS: 'cards', EVENTS: 'events', OUTBOX: 'outbox', META: 'meta' }

  let dbPromise = null

  function open() {
    if (dbPromise) return dbPromise
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(STORE.CARDS)) {
          const cards = db.createObjectStore(STORE.CARDS, { keyPath: 'id' })
          cards.createIndex('due', 'srs.due')
          cards.createIndex('updatedAt', 'updatedAt')
          cards.createIndex('kind', 'kind')
          cards.createIndex('deleted', 'deleted')
        }
        if (!db.objectStoreNames.contains(STORE.EVENTS)) {
          const events = db.createObjectStore(STORE.EVENTS, { keyPath: 'id' })
          events.createIndex('at', 'at')
          events.createIndex('cardId', 'cardId')
        }
        if (!db.objectStoreNames.contains(STORE.OUTBOX)) {
          // 待推送的卡 id 队列：{ id, queuedAt, attempts, lastError }
          db.createObjectStore(STORE.OUTBOX, { keyPath: 'id' })
        }
        if (!db.objectStoreNames.contains(STORE.META)) {
          db.createObjectStore(STORE.META, { keyPath: 'key' })
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    return dbPromise
  }

  function tx(storeNames, mode, fn) {
    return open().then(
      (db) =>
        new Promise((resolve, reject) => {
          const transaction = db.transaction(storeNames, mode)
          Promise.resolve()
            .then(() => fn(transaction))
            .then((value) => {
              // 关键：把 await 续体挂到事务完成之后再 resolve，
              // 这样回调内部可以安全地 await 多个 IDB 请求（事务未提交）。
              transaction.oncomplete = () => resolve(value)
              transaction.onerror = () => reject(transaction.error)
              transaction.onabort = () => reject(transaction.error || new Error('transaction aborted'))
            })
            .catch((e) => {
              try { transaction.abort() } catch {}
              reject(e)
            })
        })
    )
  }

  function reqAsPromise(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  }

  // ── id 生成 ─────────────────────────────────────────────────────────────
  const normalizeWord = (s) => String(s || '').trim().toLowerCase().replace(/^[^a-z]+|[^a-z'’-]+$/g, '')

  async function sha1Hex(text) {
    const bytes = new TextEncoder().encode(text)
    const digest = await crypto.subtle.digest('SHA-1', bytes)
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
  }

  /** 词卡 id。 */
  function wordId(lemma) {
    const norm = normalizeWord(lemma)
    return 'w:' + (norm || String(lemma || '').trim())
  }

  /** 句卡 id（规范化空白后取 sha1 前 16 位）。 */
  async function sentenceId(sentence) {
    const norm = String(sentence || '').replace(/\s+/g, ' ').trim().toLowerCase()
    return 's:' + (await sha1Hex(norm)).slice(0, 16)
  }

  function eventId(at = Date.now()) {
    const rand = Math.random().toString(36).slice(2, 6)
    return 'e:' + at.toString(36) + '-' + rand
  }

  // ── meta ───────────────────────────────────────────────────────────────
  const DEFAULT_META = {
    token: '',
    host: 'http://127.0.0.1:19387',
    since: 0,
    lastSyncAt: 0,
    lastSyncError: '',
    pullSeq: 0,
    newToday: {},          // { 'YYYY-MM-DD': count } 本地新卡计数（离线也能约束上限）
    accent: 'us',
    autoSpeak: true,
    selectionEnabled: true,
    blacklist: [],
    mode: 'flip',
    extId: '',
    schema: 1
  }

  async function getMeta(key) {
    const row = await tx([STORE.META], 'readonly', (t) => reqAsPromise(t.objectStore(STORE.META).get(key)))
    if (row && row.value !== undefined) return row.value
    return DEFAULT_META[key]
  }

  async function getAllMeta() {
    const rows = await tx([STORE.META], 'readonly', (t) => reqAsPromise(t.objectStore(STORE.META).getAll()))
    const out = Object.assign({}, DEFAULT_META)
    for (const row of rows || []) out[row.key] = row.value
    return out
  }

  async function setMeta(key, value) {
    return tx([STORE.META], 'readwrite', (t) => t.objectStore(STORE.META).put({ key, value }))
  }

  async function patchMeta(patch) {
    return tx([STORE.META], 'readwrite', (t) => {
      const store = t.objectStore(STORE.META)
      for (const [key, value] of Object.entries(patch)) store.put({ key, value })
    })
  }

  // ── 缓存（词典/翻译结果，复用 meta 表；带 TTL） ─────────────────────────
  async function getCache(key) {
    const row = await tx([STORE.META], 'readonly', (t) => reqAsPromise(t.objectStore(STORE.META).get('cache:' + key)))
    if (!row || !row.value) return null
    const ttl = row.value.ttl || 30 * 86400000
    if (Date.now() - (row.value.at || 0) > ttl) return null
    return row.value.data
  }

  async function setCache(key, data, ttl) {
    return tx([STORE.META], 'readwrite', (t) =>
      t.objectStore(STORE.META).put({ key: 'cache:' + key, value: { at: Date.now(), ttl, data } })
    )
  }

  async function clearCache() {
    const rows = await tx([STORE.META], 'readonly', (t) => reqAsPromise(t.objectStore(STORE.META).getAllKeys()))
    const keys = (rows || []).filter((k) => String(k).startsWith('cache:'))
    if (keys.length) {
      await tx([STORE.META], 'readwrite', (t) => {
        const store = t.objectStore(STORE.META)
        for (const k of keys) store.delete(k)
      })
    }
    return keys.length
  }

  // ── cards ──────────────────────────────────────────────────────────────
  async function getCard(id) {
    return tx([STORE.CARDS], 'readonly', (t) => reqAsPromise(t.objectStore(STORE.CARDS).get(id)))
  }

  async function allCards({ includeDeleted = false } = {}) {
    const rows = await tx([STORE.CARDS], 'readonly', (t) => reqAsPromise(t.objectStore(STORE.CARDS).getAll()))
    return (rows || []).filter((c) => includeDeleted || !c.deleted)
  }

  async function putCard(card, { queue = true } = {}) {
    const now = Date.now()
    const next = Object.assign({}, card)
    next.updatedAt = now
    if (!next.createdAt) next.createdAt = now
    if (!next._rev) next._rev = 0
    await tx([STORE.CARDS, STORE.OUTBOX], 'readwrite', (t) => {
      t.objectStore(STORE.CARDS).put(next)
      if (queue) {
        t.objectStore(STORE.OUTBOX).put({ id: next.id, queuedAt: now, attempts: 0, lastError: '' })
      }
    })
    return next
  }

  /** 批量写入（不排队，用于应用远端 changes）。 */
  async function putRemoteCards(cards) {
    if (!cards || !cards.length) return 0
    let n = 0
    await tx([STORE.CARDS], 'readwrite', (t) => {
      const store = t.objectStore(STORE.CARDS)
      for (const card of cards) {
        store.put(card)
        n++
      }
    })
    return n
  }

  async function patchCard(id, patch, { queue = true } = {}) {
    const current = await getCard(id)
    if (!current) throw new Error('卡不存在: ' + id)
    const next = Object.assign({}, current, patch, { updatedAt: Date.now() })
    await tx([STORE.CARDS, STORE.OUTBOX], 'readwrite', (t) => {
      t.objectStore(STORE.CARDS).put(next)
      if (queue) t.objectStore(STORE.OUTBOX).put({ id, queuedAt: Date.now(), attempts: 0, lastError: '' })
    })
    return next
  }

  /** 软删除（tombstone），保留 30 天供同步收敛。 */
  async function deleteCard(id, { queue = true } = {}) {
    return patchCard(id, { deleted: true }, { queue })
  }

  async function dueCards(now = Date.now(), limit = 200) {
    const all = await allCards()
    return all
      .filter((c) => c.srs && c.srs.due <= now && c.srs.state !== 'new')
      .sort((a, b) => a.srs.due - b.srs.due)
      .slice(0, limit)
  }

  async function newCards(limit = 30) {
    const all = await allCards()
    return all
      .filter((c) => !c.deleted && c.srs && c.srs.state === 'new')
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
      .slice(0, limit)
  }

  async function countCards() {
    const all = await allCards({ includeDeleted: true })
    const live = all.filter((c) => !c.deleted)
    return {
      total: live.length,
      new: live.filter((c) => c.srs && c.srs.state === 'new').length,
      learning: live.filter((c) => c.srs && (c.srs.state === 'learning' || c.srs.state === 'relearning')).length,
      review: live.filter((c) => c.srs && c.srs.state === 'review').length,
      deleted: all.length - live.length
    }
  }

  // ── events ─────────────────────────────────────────────────────────────
  async function logEvent(event) {
    const row = Object.assign({ id: eventId(), at: Date.now() }, event)
    await tx([STORE.EVENTS], 'readwrite', (t) => t.objectStore(STORE.EVENTS).put(row))
    return row
  }

  async function eventsSince(at = 0) {
    const rows = await tx([STORE.EVENTS], 'readonly', (t) => reqAsPromise(t.objectStore(STORE.EVENTS).getAll()))
    return (rows || []).filter((e) => e.at >= at).sort((a, b) => a.at - b.at)
  }

  async function allEvents() {
    const rows = await tx([STORE.EVENTS], 'readonly', (t) => reqAsPromise(t.objectStore(STORE.EVENTS).getAll()))
    return rows || []
  }

  // ── outbox（离线队列） ──────────────────────────────────────────────────
  async function outboxCards() {
    const rows = await tx([STORE.OUTBOX], 'readonly', (t) => reqAsPromise(t.objectStore(STORE.OUTBOX).getAll()))
    if (!rows || !rows.length) return { queue: [], cards: [] }
    const cards = await tx([STORE.CARDS], 'readonly', (t) => {
      const store = t.objectStore(STORE.CARDS)
      return Promise.all(rows.map((r) => reqAsPromise(store.get(r.id))))
    })
    return { queue: rows, cards: (cards || []).filter(Boolean) }
  }

  async function clearOutbox(ids) {
    if (!ids || !ids.length) return
    await tx([STORE.OUTBOX], 'readwrite', (t) => {
      const store = t.objectStore(STORE.OUTBOX)
      for (const id of ids) store.delete(id)
    })
  }

  /** 把一个卡 id 加入待推送队列（不修改卡本身）。 */
  async function enqueue(id) {
    return tx([STORE.OUTBOX], 'readwrite', (t) =>
      t.objectStore(STORE.OUTBOX).put({ id, queuedAt: Date.now(), attempts: 0, lastError: '' })
    )
  }

  async function bumpOutbox(ids, lastError) {
    if (!ids || !ids.length) return
    await tx([STORE.OUTBOX], 'readwrite', async (t) => {
      const store = t.objectStore(STORE.OUTBOX)
      for (const id of ids) {
        const row = (await reqAsPromise(store.get(id))) || { id, queuedAt: Date.now(), attempts: 0 }
        row.attempts = (row.attempts || 0) + 1
        row.lastError = String(lastError || '').slice(0, 300)
        store.put(row)
      }
    })
  }

  /** 物理清除 30 天前的 tombstone 与旧事件（两端各自执行）。 */
  async function purgeOlderThan(days = 30) {
    const cutoff = Date.now() - days * 86400000
    const all = await allCards({ includeDeleted: true })
    const doomed = all.filter((c) => c.deleted && (c.updatedAt || 0) < cutoff).map((c) => c.id)
    if (doomed.length) {
      await tx([STORE.CARDS], 'readwrite', (t) => {
        const store = t.objectStore(STORE.CARDS)
        for (const id of doomed) store.delete(id)
      })
    }
    return doomed.length
  }

  self.ELDB = {
    DB_NAME,
    STORE,
    open,
    getMeta,
    getAllMeta,
    setMeta,
    patchMeta,
    getCache,
    setCache,
    clearCache,
    DEFAULT_META,
    wordId,
    sentenceId,
    normalizeWord,
    eventId,
    getCard,
    allCards,
    putCard,
    putRemoteCards,
    patchCard,
    deleteCard,
    dueCards,
    newCards,
    countCards,
    logEvent,
    eventsSince,
    allEvents,
    outboxCards,
    enqueue,
    clearOutbox,
    bumpOutbox,
    purgeOlderThan
  }
})()
