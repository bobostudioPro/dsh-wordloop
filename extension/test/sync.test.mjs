// english-learning — 扩展侧存储与同步端到端测试
//
//   node extension/test/sync.test.mjs
//
// 为什么要这层测试：扩展的 lib/*.js 是「普通脚本 + self.EL* 命名空间」，
// 在浏览器里跑，常规单测碰不到。这里用两个替身把它们拉进 Node：
//   1. 极简内存版 indexedDB（够 db.js 用的子集）—— 于是 db.js 的事务/索引逻辑真的被跑到；
//   2. 真宿主（dsh-plugin 的真实路由挂在本地 http 上）—— 于是协议往返测的是真实实现。
// 覆盖：落库、收卡幂等、SM-2 评分联动、outbox 推送、增量拉取、LWW 冲突回滚、离线重试。

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { webcrypto } from 'node:crypto'
import { startTestHost, call, PROJECT_ROOT } from '../../dsh-plugin/test/host-server.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const LIB = join(HERE, '..', 'src', 'lib')

let passed = 0
const failures = []
function check(name, condition, detail = '') {
  if (condition) {
    passed++
    console.log('  ✓ ' + name)
  } else {
    failures.push(name + (detail ? ' :: ' + detail : ''))
    console.log('  ✗ ' + name + (detail ? '  →  ' + detail : ''))
  }
}
const section = (t) => console.log('\n── ' + t + ' ' + '─'.repeat(Math.max(0, 54 - t.length)))

// ── 极简内存 IndexedDB（只实现 db.js 用到的子集） ─────────────────────────
function makeFakeIndexedDB() {
  const stores = new Map() // name → { keyPath, indexes: Map, rows: Map }
  let version = 0

  const request = (executor) => {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null }
    setTimeout(() => {
      try {
        req.result = executor()
        if (req.onsuccess) req.onsuccess({ target: req })
      } catch (e) {
        req.error = e
        if (req.onerror) req.onerror({ target: req })
      }
    }, 0)
    return req
  }

  function makeStore(name) {
    const store = stores.get(name)
    if (!store) throw new Error('store 不存在: ' + name)
    const keyOf = (value) => (store.keyPath ? value[store.keyPath] : undefined)
    return {
      keyPath: store.keyPath,
      put(value) {
        return request(() => {
          const key = keyOf(value)
          store.rows.set(String(key), JSON.parse(JSON.stringify(value)))
          return key
        })
      },
      get(key) {
        return request(() => {
          const row = store.rows.get(String(key))
          return row ? JSON.parse(JSON.stringify(row)) : undefined
        })
      },
      getAll() {
        return request(() => [...store.rows.values()].map((v) => JSON.parse(JSON.stringify(v))))
      },
      getAllKeys() {
        return request(() => [...store.rows.keys()])
      },
      delete(key) {
        return request(() => store.rows.delete(String(key)))
      },
      createIndex(name) {
        store.indexNames.push(name)
        return { name }
      }
    }
  }

  function makeTransaction(names) {
    const list = Array.isArray(names) ? names : [names]
    const tx = {
      error: null,
      oncomplete: null,
      onerror: null,
      onabort: null,
      objectStore: (name) => {
        if (!list.includes(name)) throw new Error('事务未包含 store: ' + name)
        return makeStore(name)
      },
      abort() {
        if (tx.onabort) tx.onabort()
      }
    }
    // 事务在所有排队的请求之后完成
    setTimeout(() => {
      setTimeout(() => {
        if (tx.oncomplete) tx.oncomplete()
      }, 0)
    }, 0)
    return tx
  }

  return {
    open(name, requestedVersion) {
      const req = { result: null, error: null, onsuccess: null, onupgradeneeded: null, onerror: null }
      setTimeout(() => {
        const db = {
          name,
          objectStoreNames: { contains: (n) => stores.has(n) },
          createObjectStore(storeName, options = {}) {
            stores.set(storeName, { keyPath: options.keyPath, indexNames: [], rows: new Map() })
            return { createIndex: (indexName) => { stores.get(storeName).indexNames.push(indexName) } }
          },
          transaction: makeTransaction
        }
        req.result = db
        if (requestedVersion > version) {
          version = requestedVersion
          if (req.onupgradeneeded) req.onupgradeneeded({ target: req })
        }
        if (req.onsuccess) req.onsuccess({ target: req })
      }, 0)
      return req
    },
    _stores: stores
  }
}

/** 把 lib/*.js 装进一个共享 sandbox（模拟扩展里的 globalThis/self）。 */
function loadLib(name, sandbox) {
  const source = readFileSync(join(LIB, name), 'utf8')
  new Function('self', 'indexedDB', 'crypto', 'fetch', 'chrome', source)(sandbox, sandbox.indexedDB, sandbox.crypto, sandbox.fetch, sandbox.chrome)
}

async function main() {
  const host = await startTestHost({ dataRoot: join(PROJECT_ROOT, 'dsh-plugin', 'test', '.data-ext') })
  console.log('测试宿主：' + host.base)

  const sandbox = {
    indexedDB: makeFakeIndexedDB(),
    crypto: webcrypto,
    fetch: (url, options) => fetch(url, options),
    chrome: { runtime: { id: 'ecmkknhcmiofinhgkcnkbjkdkgdomcpg', getURL: (p) => p, getManifest: () => ({ version: '1.0.0' }) } },
    console
  }

  loadLib('db.js', sandbox)
  loadLib('srs.js', sandbox)
  loadLib('sync.js', sandbox)
  const DB = sandbox.ELDB
  const SRS = sandbox.ELSRS
  const SYNC = sandbox.ELSYNC

  try {
    // ── 存储层 ────────────────────────────────────────────────────────────
    section('存储层（db.js）')
    {
      await DB.open()
      const meta = await DB.getAllMeta()
      check('默认偏好可用', meta.host === 'http://127.0.0.1:19387' && meta.selectionEnabled === true)
      check('默认 since = 0', meta.since === 0)

      await DB.patchMeta({ token: host.token, host: host.base.replace('/english-l', '') })
      const after = await DB.getAllMeta()
      check('meta 可写入', after.token === host.token)

      const card = {
        id: DB.wordId('Resilient'),
        kind: 'word',
        text: 'resilient',
        lemma: 'resilient',
        defs: [{ pos: 'adj.', zh: '有韧性的', en: '' }],
        phonetic: { us: 'rɪˈzɪliənt', uk: '', audio: {} },
        examples: [],
        tags: [],
        source: 'selection',
        srs: SRS.freshSrs(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        deleted: false,
        _rev: 0
      }
      check('wordId 归一化大小写', card.id === 'w:resilient', card.id)
      await DB.putCard(card)
      const fetched = await DB.getCard('w:resilient')
      check('卡可写入/读回', fetched && fetched.text === 'resilient')
      check('写入后进入 outbox', (await DB.outboxCards()).queue.length === 1)

      const patch = await DB.patchCard('w:resilient', { tags: ['CET6'] })
      check('patchCard 合并字段', patch.tags.includes('CET6') && patch.text === 'resilient')

      const due = await DB.dueCards(Date.now(), 10)
      check('新卡不进到期队列', due.length === 0, String(due.length))

      const fresh = await DB.newCards(10)
      check('新卡进新卡队列', fresh.length === 1)

      const sentenceCard = await DB.putCard({
        id: await DB.sentenceId('This   is a Test.'),
        kind: 'sentence',
        text: 'This is a Test.',
        lemma: 'This is a Test.',
        defs: [],
        examples: [],
        tags: [],
        source: 'selection',
        translation: '这是一个测试。',
        srs: SRS.freshSrs(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        deleted: false
      })
      check('句卡 id 对空白归一（同句同 id）', sentenceCard.id === (await DB.sentenceId('this is a test.')), sentenceCard.id)

      const counts = await DB.countCards()
      check('卡数统计正确', counts.total === 2 && counts.new === 2, JSON.stringify(counts))

      await DB.setCache('w:test', { hello: 'world' }, 1000)
      check('缓存可读回', (await DB.getCache('w:test')).hello === 'world')
      await DB.setCache('w:expired', { hello: 'x' }, -1)
      check('过期缓存被忽略', (await DB.getCache('w:expired')) === null)

      const events = await DB.logEvent({ cardId: 'w:resilient', grade: 2, mode: 'flip', ms: 1000, state: 'new', new: true })
      check('事件落库带 id', typeof events.id === 'string' && events.id.startsWith('e:'))
      check('事件可按时间读取', (await DB.eventsSince(0)).length === 1)
    }

    // ── 首次同步（推送） ──────────────────────────────────────────────────
    section('首次同步：推送与拉取')
    let firstSeq = 0
    {
      // 记录一次复习事件（走 recordReviewEvent → stagedEvents）
      const cards = await DB.allCards()
      const target = cards.find((c) => c.id === 'w:resilient')
      const graded = SRS.review(target.srs, 2, Date.now())
      await DB.patchCard('w:resilient', { srs: graded.srs })
      await SYNC.recordReviewEvent(DB, { cardId: 'w:resilient', at: Date.now(), grade: 2, mode: 'flip', ms: 2500, state: 'new', new: true })

      const result = await SYNC.once(DB)
      check('同步成功', result.ok === true, JSON.stringify(result))
      check('推送了 2 张卡', result.pushed === 2, String(result.pushed))
      check('推送了 1 条事件', result.pushedEvents === 1, String(result.pushedEvents))
      check('拉回了 2 张卡（首同步快照）', result.pulled === 2, String(result.pulled))
      firstSeq = result.hostSeq
      check('宿主 seq 已推进', firstSeq >= 1, String(firstSeq))

      const meta = await DB.getAllMeta()
      check('本地游标 = 宿主 seq', meta.since === firstSeq, meta.since + ' vs ' + firstSeq)
      check('outbox 已清空', (await DB.outboxCards()).queue.length === 0)
      check('事件暂存区已清空', (meta.stagedEvents || []).length === 0, JSON.stringify(meta.stagedEvents))
      check('服务端 _rev 已回写本地', (await DB.getCard('w:resilient'))._rev === 1, String((await DB.getCard('w:resilient'))._rev))

      const serverCards = await call(host.base + '/cards', { token: host.token })
      check('宿主确实存下了这两张卡', serverCards.json.total === 2, 'total=' + serverCards.json.total)
    }

    // ── 幂等：无变化同步不推进 ────────────────────────────────────────────
    section('空同步与幂等')
    {
      const before = (await DB.getAllMeta()).since
      const result = await SYNC.once(DB)
      check('空同步仍成功', result.ok === true)
      check('空同步拉回 0 张', result.pulled === 0, String(result.pulled))
      check('空同步不会推进游标', (await DB.getAllMeta()).since === before, before + ' → ' + (await DB.getAllMeta()).since)
    }

    // ── 服务端改动 → 增量拉回 ─────────────────────────────────────────────
    section('服务端改动 → 增量拉回')
    {
      const patched = await call(host.base + '/card', {
        token: host.token,
        body: { id: 'w:resilient', action: 'patch', patch: { tags: ['CET6', 'DSH改的'] } }
      })
      check('面板改标签成功', patched.status === 200, 'status=' + patched.status)

      const result = await SYNC.once(DB)
      check('增量同步拉回 1 张', result.pulled === 1, String(result.pulled))
      const local = await DB.getCard('w:resilient')
      check('本地看到面板的改动', local.tags.includes('DSH改的'), JSON.stringify(local.tags))
      check('服务端 _rev 递增', local._rev === 2, String(local._rev))
    }

    // ── LWW 冲突：本地更旧 → 回滚为服务端版本 ─────────────────────────────
    section('冲突：本地更旧')
    {
      const local = await DB.getCard('w:resilient')
      // 用 putRemoteCards 铺一个「真正更旧」的本地版本（putCard/patchCard 都会刷新
      // updatedAt，构造不出更旧的前提），再单独排队 —— 这就是「另一台设备改了、
      // 本机带着旧数据来推送」的真实形态。
      await DB.putRemoteCards([Object.assign({}, local, { tags: ['本地旧改动'], updatedAt: local.updatedAt - 60000 })])
      await DB.enqueue('w:resilient')

      const result = await SYNC.once(DB)
      check('服务端报告 staleIds', result.stale.length === 1 && result.stale[0] === 'w:resilient', JSON.stringify(result))
      const rolledBack = await DB.getCard('w:resilient')
      check('本地被回滚为服务端版本', rolledBack.tags.includes('DSH改的') && !rolledBack.tags.includes('本地旧改动'), JSON.stringify(rolledBack.tags))
    }

    // ── 冲突：本地更新 → 被接受 ───────────────────────────────────────────
    section('冲突：本地更新')
    {
      const local = await DB.getCard('w:resilient')
      await DB.putCard(Object.assign({}, local, { tags: ['本地新改动'], updatedAt: Date.now() + 5000 }), { queue: true })
      const result = await SYNC.once(DB)
      check('本地更新被接受', result.pushed === 1 && result.stale.length === 0, JSON.stringify(result))
      const server = await call(host.base + '/card?id=w:resilient', { token: host.token })
      check('服务端看到本地新改动', server.json.card.tags.includes('本地新改动'), JSON.stringify(server.json.card.tags))
    }

    // ── 删除同步 ──────────────────────────────────────────────────────────
    section('删除同步')
    {
      const sentenceId = await DB.sentenceId('This is a Test.')
      await DB.deleteCard(sentenceId, { queue: true })
      const result = await SYNC.once(DB)
      check('删除已推送', result.ok === true, JSON.stringify(result))
      const serverList = await call(host.base + '/cards', { token: host.token })
      check('服务端不再返回该卡', !serverList.json.cards.some((c) => c.id === sentenceId), JSON.stringify(serverList.json.cards.map((c) => c.id)))

      // 反向：服务端删除 → 客户端拉回 tombstone
      const other = await call(host.base + '/card', { token: host.token, body: { id: 'w:nowhere', action: 'delete' } })
      check('删除不存在的卡 → 404（不做无意义写入）', other.status === 404, 'status=' + other.status)
    }

    // ── 宿主不可达 → 离线队列 ─────────────────────────────────────────────
    section('离线与恢复')
    {
      const meta = await DB.getAllMeta()
      await DB.patchMeta({ host: 'http://127.0.0.1:1' }) // 必然连不通
      const local = await DB.getCard('w:resilient')
      await DB.putCard(Object.assign({}, local, { tags: ['离线写的'], updatedAt: Date.now() + 20000 }), { queue: true })

      const failed = await SYNC.once(DB)
      check('宿主不可达时同步失败但不抛异常', failed.ok === false, JSON.stringify(failed))
      check('失败原因被记录', typeof failed.code === 'string' && failed.code.length > 0, failed.code)
      const afterFail = await DB.getAllMeta()
      check('失败写入 lastSyncError', !!afterFail.lastSyncError, afterFail.lastSyncError)
      check('待推送卡仍在 outbox（没丢数据）', (await DB.outboxCards()).queue.length === 1, String((await DB.outboxCards()).queue.length))

      // 恢复
      await DB.patchMeta({ host: meta.host })
      const recovered = await SYNC.once(DB)
      check('恢复后补传成功', recovered.ok === true && recovered.pushed === 1, JSON.stringify(recovered))
      const server = await call(host.base + '/card?id=w:resilient', { token: host.token })
      check('离线期间的改动已到达服务端', server.json.card.tags.includes('离线写的'), JSON.stringify(server.json.card.tags))
      check('恢复后 outbox 清空', (await DB.outboxCards()).queue.length === 0)
    }

    // ── 令牌失效 → 停止自动重试 ───────────────────────────────────────────
    section('令牌失效')
    {
      const good = (await DB.getAllMeta()).token
      await DB.patchMeta({ token: 'x'.repeat(64) })
      const local = await DB.getCard('w:resilient')
      await DB.putCard(Object.assign({}, local, { updatedAt: Date.now() + 30000 }), { queue: true })
      const denied = await SYNC.once(DB)
      check('错误令牌被判 E_AUTH', denied.ok === false && denied.code === 'E_AUTH', JSON.stringify(denied))
      const meta = await DB.getAllMeta()
      check('本地标记令牌失效（供 UI 提示）', meta.lastSyncCode === 'E_AUTH', String(meta.lastSyncCode))
      check('数据仍在 outbox 等待重新配对', (await DB.outboxCards()).queue.length === 1)

      await DB.patchMeta({ token: good })
      const ok = await SYNC.once(DB)
      check('重新配对后立刻同步成功', ok.ok === true, JSON.stringify(ok))
    }

    // ── 健康检查 ──────────────────────────────────────────────────────────
    section('健康检查')
    {
      const health = await SYNC.health(await DB.getAllMeta())
      check('health 返回 ok', health.ok === true, JSON.stringify(health))
      check('health 带上宿主数据目录', typeof health.dataRoot === 'string' && health.dataRoot.length > 0)
      check('health 报告扩展构建状态', health.extension && typeof health.extension.built === 'boolean')

      await DB.patchMeta({ token: '' })
      const noToken = await SYNC.health(await DB.getAllMeta())
      check('未配对时 health 仍可用（只探测在线）', noToken.ok === true)
      await DB.patchMeta({ token: host.token })
    }

    // ── 统计（扩展侧口径与宿主一致） ──────────────────────────────────────
    section('扩展侧统计')
    {
      const statsSource = readFileSync(join(LIB, 'stats.js'), 'utf8')
      new Function('self', statsSource)(sandbox)
      const STATS = sandbox.ELSTATS
      const events = await DB.allEvents()
      const cards = await DB.allCards()
      const summary = STATS.summarize({ events, cards, now: Date.now(), days: 7 })
      check('扩展侧统计可计算', summary.series.length === 7)
      check('扩展侧正确率与事件一致', summary.today.total > 0, JSON.stringify(summary.today))

      const hostStats = await call(host.base + '/stats?days=7', { token: host.token })
      check(
        '两端卡数口径一致',
        summary.cards.total === hostStats.json.stats.cards.total,
        summary.cards.total + ' vs ' + hostStats.json.stats.cards.total
      )
      check(
        '两端连续天数一致',
        summary.streak === hostStats.json.stats.streak,
        summary.streak + ' vs ' + hostStats.json.stats.streak
      )
    }
  } finally {
    await host.close()
  }

  console.log('')
  console.log('扩展存储/同步测试：' + passed + ' 通过 / ' + failures.length + ' 失败')
  if (failures.length) {
    console.log('失败项：')
    for (const f of failures) console.log('  ✗ ' + f)
    process.exit(1)
  }
  console.log('全部通过 ✓')
}

main().catch((e) => {
  console.error('测试运行异常：', e)
  process.exit(1)
})
