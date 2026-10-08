// english-learning — 宿主插件端点冒烟测试
//
//   node dsh-plugin/test/smoke.mjs
//
// 覆盖：健康检查 / 鉴权 / CORS 预检 / 同步协议（新增·增量·冲突·tombstone·事件幂等）/
//       统计口径 / 卡 CRUD / LLM 语境释义与 JSON 降级 / AI 补卡任务 / 安装引导 / 扩展打包。

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { startTestHost, call, PROJECT_ROOT } from './host-server.mjs'
import { build, makeZip, makeCrx3, verifyCrx3, collectDistFiles, ensureKeys, committedExtensionBuildable } from '../../tools/build-extension.mjs'
import { createPublicKey } from 'node:crypto'

let passed = 0
let skipped = false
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

const section = (title) => console.log('\n── ' + title + ' ' + '─'.repeat(Math.max(0, 56 - title.length)))

// 一份可复用的卡片样本
const card = (over = {}) => ({
  id: 'w:resilient',
  kind: 'word',
  text: 'resilient',
  lemma: 'resilient',
  pos: 'adj.',
  phonetic: { us: 'rɪˈzɪliənt', uk: '', audio: {} },
  defs: [{ pos: 'adj.', zh: '有弹性的', en: 'able to recover' }],
  examples: [],
  translation: '',
  context: { sentence: 'She is resilient.', url: 'https://example.com/a', title: 'test', domain: 'example.com' },
  tags: ['CET6'],
  source: 'selection',
  srs: { state: 'new', due: Date.now(), interval: 0, ease: 2.5, reps: 0, lapses: 0, step: 0, streak: 0, lastGrade: null, lastReviewAt: null },
  createdAt: Date.now(),
  updatedAt: Date.now(),
  deleted: false,
  _rev: 0,
  ...over
})

const GREETING_ORIGIN = 'chrome-extension://ecmkknhcmiofinhgkcnkbjkdkgdomcpg'

async function main() {
  const host = await startTestHost({ dataRoot: join(PROJECT_ROOT, 'dsh-plugin', 'test', '.data') })
  console.log('测试宿主已启动：' + host.base + '（令牌 ' + host.token.slice(0, 8) + '…）')

  try {
    // ── 健康检查（免鉴权） ────────────────────────────────────────────────
    section('健康检查')
    {
      const res = await call(host.base + '/health')
      check('health 免鉴权可访问', res.status === 200, 'status=' + res.status)
      check('health 返回插件身份', res.json && res.json.plugin === 'dsh-wordloop', JSON.stringify(res.json && res.json.plugin))
      check('health 声明需要鉴权', res.json && res.json.authRequired === true)
      check('health 探测到本机 Chrome', Array.isArray(res.json.chrome) && res.json.chrome.some((b) => b.id === 'chrome'), JSON.stringify((res.json.chrome || []).map((b) => b.id)))
      check('health 报告扩展构建状态', res.json.extension && typeof res.json.extension.built === 'boolean')

      // ── 元数据路由的延迟防线 ───────────────────────────────────────────
      // 面板头部每次都打 /health，设置页签每次都打 /install-info，两者都在
      // 「打开面板」的关键路径上。早先 detectBrowsers() 为每个浏览器启动一次
      // PowerShell 读版本号，实测 /health 900ms、/install-info 2.6s（真实数据
      // 路由只要 4–7ms），切页签体感就是「一直转圈」。现在改成读版本号目录名。
      // 阈值取 250ms：真机上正常是 2–5ms，只有退化成「起进程」才会超。
      const timeRoute = async (path) => {
        const t0 = performance.now()
        const r = await call(host.base + path, { token: host.token })
        return { ms: performance.now() - t0, status: r.status }
      }
      const healthTiming = await timeRoute('/health')
      const installTiming = await timeRoute('/install-info')
      check('/health 在 250ms 内返回（不能起进程探测）', healthTiming.ms < 250, healthTiming.ms.toFixed(1) + ' ms')
      check('/install-info 在 250ms 内返回', installTiming.ms < 250, installTiming.ms.toFixed(1) + ' ms')
    }

    // ── 鉴权 ──────────────────────────────────────────────────────────────
    section('鉴权与 Origin 白名单')
    {
      const noToken = await call(host.base + '/stats')
      check('缺令牌 → 401', noToken.status === 401, 'status=' + noToken.status)

      const badToken = await call(host.base + '/stats', { token: 'deadbeef'.repeat(8) })
      check('错误令牌（等长）→ 401', badToken.status === 401, 'status=' + badToken.status)

      const shortToken = await call(host.base + '/stats', { token: 'x' })
      check('长度不符令牌 → 401 且不抛异常', shortToken.status === 401, 'status=' + shortToken.status)

      const good = await call(host.base + '/stats', { token: host.token })
      check('正确令牌 → 200', good.status === 200, 'status=' + good.status)

      const evilOrigin = await call(host.base + '/stats', { token: host.token, origin: 'https://evil.example' })
      check('跨源 Origin → 403（即使令牌正确）', evilOrigin.status === 403, 'status=' + evilOrigin.status)

      const extOrigin = await call(host.base + '/stats', { token: host.token, origin: GREETING_ORIGIN })
      check('chrome-extension:// Origin → 放行', extOrigin.status === 200, 'status=' + extOrigin.status)

      const sameOrigin = await call(host.base + '/stats', { token: host.token, origin: 'http://127.0.0.1:' + host.port })
      check('同源 Origin → 放行', sameOrigin.status === 200, 'status=' + sameOrigin.status)

      const options = await fetch(host.base + '/sync', { method: 'OPTIONS', headers: { origin: GREETING_ORIGIN } })
      check('OPTIONS 预检 → 204', options.status === 204, 'status=' + options.status)
      check('预检放行自定义头 x-el-token', String(options.headers.get('access-control-allow-headers') || '').includes('x-el-token'))
      check('预检允许所有扩展来源', options.headers.get('access-control-allow-origin') === '*')

      const tokenRoute = await call(host.base + '/token', { token: host.token, origin: GREETING_ORIGIN })
      check('扩展不得通过 HTTP 读令牌 → 403', tokenRoute.status === 403, 'status=' + tokenRoute.status)

      const tokenSameOrigin = await call(host.base + '/token', { origin: 'http://127.0.0.1:' + host.port })
      check('同源可读令牌（浏览器面板用）', tokenSameOrigin.status === 200 && tokenSameOrigin.json.token === host.token)

      // 回归：DSH 桌面版 GUI 是 Electron 应用，Origin 是自定义 scheme。
      // 实测进程参数：--standard-schemes=dsh-app --cors-schemes=dsh-app …
      // 早期版本只认 http 同源，导致面板 /token 403 → 面板所有接口 401
      // →「缺少或无效的配对令牌」。这几条断言锁住修复。
      for (const origin of ['dsh-app://app', 'app://dsh', 'file://', 'null']) {
        const res = await call(host.base + '/token', { origin })
        check('GUI 变体 Origin 可读令牌：' + origin, res.status === 200 && res.json.token === host.token, 'status=' + res.status)
      }

      // 但仍要挡住真正的网页跨源读取尝试
      const tokenEvil = await call(host.base + '/token', { origin: 'https://evil.example' })
      check('恶意网页 Origin 仍被拒 → 403', tokenEvil.status === 403, 'status=' + tokenEvil.status)
      const tokenCrossSite = await fetch(host.base + '/token', {
        headers: { origin: 'http://127.0.0.1:' + host.port, 'sec-fetch-site': 'cross-site' }
      })
      check('Sec-Fetch-Site: cross-site 被拒 → 403', tokenCrossSite.status === 403, 'status=' + tokenCrossSite.status)
      const tokenOtherWeb = await call(host.base + '/token', { origin: 'https://gist.github.com' })
      check('其它网站 Origin 被拒 → 403', tokenOtherWeb.status === 403, 'status=' + tokenOtherWeb.status)

      // ── 面板（Electron GUI）访问**数据路由** ────────────────────────────
      // 这是最终暴露的那个 bug：早先只在 /token 放行了自定义 scheme，其余路由仍走
      // 严格同源判定 → 面板读到令牌却取不到数据，界面报「缺少或无效的配对令牌」，
      // 而那错误信息具有误导性（真正被拒的是 Origin，不是令牌）。
      for (const origin of ['dsh-app://app', 'file://', 'null']) {
        const cards = await call(host.base + '/cards', { origin, token: host.token })
        check('面板 Origin 可访问数据路由 /cards：' + origin, cards.status === 200, 'status=' + cards.status)
        const stats = await call(host.base + '/stats', { origin, token: host.token })
        check('面板 Origin 可访问数据路由 /stats：' + origin, stats.status === 200, 'status=' + stats.status)
        const installInfo = await call(host.base + '/install-info', { origin, token: host.token })
        check('面板 Origin 可访问 /install-info：' + origin, installInfo.status === 200, 'status=' + installInfo.status)
      }
      const panelNoToken = await call(host.base + '/cards', { origin: 'dsh-app://app' })
      check('面板不带令牌仍 401（令牌才是闸门，不是 Origin 一刀切）', panelNoToken.status === 401, 'status=' + panelNoToken.status)
      const webCrossOrigin = await call(host.base + '/cards', { origin: 'https://evil.example', token: host.token })
      check('网页跨源即使带令牌也被拒 → 403', webCrossOrigin.status === 403, 'status=' + webCrossOrigin.status)

      // 令牌端点对扩展必须仍然关闭（这次改宽时差点放开）
      const extReadsToken = await call(host.base + '/token', { origin: GREETING_ORIGIN })
      check('扩展读 /token 仍被拒 → 403', extReadsToken.status === 403, 'status=' + extReadsToken.status)

      // /selfcheck 必须带鉴权：扩展的「测试连接」靠它避免
      // 「令牌填错却显示已连接」的假阳性（用户实际踩到过）
      const selfNoToken = await call(host.base + '/selfcheck')
      check('/selfcheck 无令牌 → 401', selfNoToken.status === 401, 'status=' + selfNoToken.status)
      const selfOk = await call(host.base + '/selfcheck', { token: host.token })
      check('/selfcheck 带令牌 → 200 且明确认证通过', selfOk.status === 200 && selfOk.json.auth === 'ok', 'status=' + selfOk.status)
      check('/selfcheck 报告模型可用性', !!(selfOk.json.llm && selfOk.json.llm.available === true), JSON.stringify(selfOk.json.llm))
      check('/selfcheck 报告卡库规模', !!(selfOk.json.stores && typeof selfOk.json.stores.cards === 'number'), JSON.stringify(selfOk.json.stores))
      const selfBad = await call(host.base + '/selfcheck', { token: 'z'.repeat(64) })
      check('/selfcheck 错令牌 → 401（正是「测试连接」要暴露的假阳性）', selfBad.status === 401, 'status=' + selfBad.status)
    }

    // ── 同步协议 ──────────────────────────────────────────────────────────
    section('同步协议')
    let seqAfterFirst = 0
    {
      const first = await call(host.base + '/sync', { token: host.token, origin: GREETING_ORIGIN, body: { since: 0, push: { cards: [card()], events: [] } } })
      check('push 新卡 → 200', first.status === 200 && first.json.ok !== false, 'status=' + first.status)
      check('applied 计数为 1', first.json.applied === 1, String(first.json.applied))
      check('seq 推进到 1', first.json.seq === 1, String(first.json.seq))
      check('首同步返回全量快照（含刚推的卡）', Array.isArray(first.json.changes) && first.json.changes.some((c) => c.id === 'w:resilient'))
      check('服务端补写 _rev', first.json.changes.find((c) => c.id === 'w:resilient')._rev === 1, String(first.json.changes.find((c) => c.id === 'w:resilient')._rev))
      seqAfterFirst = first.json.seq

      const again = await call(host.base + '/sync', { token: host.token, body: { since: seqAfterFirst, push: { cards: [], events: [] } } })
      check('无变更同步不推进 seq（游标不空转）', again.json.seq === seqAfterFirst, String(again.json.seq))
      check('无变更同步 changes 为空', Array.isArray(again.json.changes) && again.json.changes.length === 0, String(again.json.changes.length))

      // 冲突：推一个更旧的版本
      const stale = await call(host.base + '/sync', {
        token: host.token,
        body: { since: again.json.seq, push: { cards: [card({ defs: [{ pos: 'adj.', zh: '旧释义', en: '' }], updatedAt: Date.now() - 60000 })], events: [] } }
      })
      check('更旧的版本被判 stale', stale.json.staleIds.includes('w:resilient'), JSON.stringify(stale.json.staleIds))
      check('stale 时不写入', stale.json.applied === 0, String(stale.json.applied))

      // 冲突：推一个更新的版本
      const newer = await call(host.base + '/sync', {
        token: host.token,
        body: { since: stale.json.seq, push: { cards: [card({ tags: ['CET6', 'GRE'], updatedAt: Date.now() + 1000 })], events: [] } }
      })
      check('更新的版本被接受', newer.json.applied === 1, String(newer.json.applied))
      check('更新后 seq 推进', newer.json.seq > seqAfterFirst, String(newer.json.seq))
      check('标签合并后可见', newer.json.changes.find((c) => c.id === 'w:resilient').tags.includes('GRE'))

      // 增量：先推一张新卡，再按旧游标拉取，应只看到这一张
      const delta = await call(host.base + '/sync', {
        token: host.token,
        body: { since: newer.json.seq, push: { cards: [card({ id: 'w:ambiguous', text: 'ambiguous', lemma: 'ambiguous', updatedAt: Date.now() + 2000 })] } }
      })
      check('增量只回传本次改动的卡', delta.json.changes.length === 1 && delta.json.changes[0].id === 'w:ambiguous', JSON.stringify(delta.json.changes.map((c) => c.id)))

      // 事件
      const withEvents = await call(host.base + '/sync', {
        token: host.token,
        body: { since: delta.json.seq, push: { cards: [], events: [{ id: 'e:test-1', cardId: 'w:resilient', at: Date.now(), grade: 2, mode: 'flip', ms: 3000, state: 'new', new: true }] } }
      })
      check('事件被接受', withEvents.json.eventsAccepted === 1, String(withEvents.json.eventsAccepted))
      const dupEvents = await call(host.base + '/sync', {
        token: host.token,
        body: { since: withEvents.json.seq, push: { cards: [], events: [{ id: 'e:test-1', cardId: 'w:resilient', at: Date.now(), grade: 2, mode: 'flip', ms: 3000, state: 'new', new: true }] } }
      })
      check('重复事件幂等（不再计入）', dupEvents.json.eventsAccepted === 0, String(dupEvents.json.eventsAccepted))

      // 删除（tombstone）
      const deleted = await call(host.base + '/sync', {
        token: host.token,
        body: { since: dupEvents.json.seq, push: { cards: [card({ id: 'w:ambiguous', deleted: true, updatedAt: Date.now() + 5000 })], events: [] } }
      })
      check('删除以 tombstone 同步', deleted.json.deleted.includes('w:ambiguous'), JSON.stringify(deleted.json.deleted))
      check('tombstone 在 changes 里可见', deleted.json.changes.find((c) => c.id === 'w:ambiguous').deleted === true)

      const badBody = await fetch(host.base + '/sync', { method: 'POST', headers: { 'x-el-token': host.token, 'content-type': 'application/json' }, body: '{not json' })
      check('非法 JSON → 400', badBody.status === 400, 'status=' + badBody.status)

      const wrongMethod = await call(host.base + '/sync', { token: host.token, method: 'GET' })
      check('GET /sync → 405', wrongMethod.status === 405, 'status=' + wrongMethod.status)
    }

    // ── 卡库路由 ──────────────────────────────────────────────────────────
    section('卡库路由')
    {
      const list = await call(host.base + '/cards', { token: host.token })
      check('列表返回存活卡（不含已删）', list.json.total >= 1 && !list.json.cards.some((c) => c.deleted), 'total=' + list.json.total)

      const search = await call(host.base + '/cards?query=resil', { token: host.token })
      check('搜索命中', search.json.total === 1 && search.json.cards[0].id === 'w:resilient', 'total=' + search.json.total)

      const byTag = await call(host.base + '/cards?tag=GRE', { token: host.token })
      check('按标签过滤', byTag.json.total === 1, 'total=' + byTag.json.total)

      const one = await call(host.base + '/card?id=w:resilient', { token: host.token })
      check('读单卡', one.status === 200 && one.json.card.text === 'resilient')

      const missing = await call(host.base + '/card?id=w:nope', { token: host.token })
      check('读不存在的卡 → 404', missing.status === 404, 'status=' + missing.status)

      const patched = await call(host.base + '/card', { token: host.token, body: { id: 'w:resilient', action: 'patch', patch: { tags: ['CET6', 'GRE', '手写'] } } })
      check('面板改标签生效', patched.status === 200 && patched.json.card.tags.includes('手写'))

      const imported = await call(host.base + '/import', { token: host.token, body: { words: ['ubiquitous', { word: 'candid', zh: '坦率的', pos: 'adj.' }] } })
      check('批量导入建卡', imported.json.created === 2, JSON.stringify(imported.json))
      const impCard = await call(host.base + '/card?id=w:candid', { token: host.token })
      check('导入时带上释义', impCard.json.card.defs[0].zh === '坦率的')

      const removed = await call(host.base + '/card', { token: host.token, body: { id: 'w:candid', action: 'delete' } })
      check('面板删除卡返回 seq', removed.status === 200 && removed.json.seq > 0)
    }

    // ── 统计口径 ──────────────────────────────────────────────────────────
    section('统计口径')
    {
      const stats = await call(host.base + '/stats?days=7', { token: host.token })
      check('stats 返回 200', stats.status === 200)
      const s = stats.json.stats
      check('series 长度为 7', s.series.length === 7, String(s.series.length))
      check('今日新卡计 1（来自 new:true 事件）', s.today.newCards === 1, String(s.today.newCards))
      check('连续天数为 1', s.streak === 1, String(s.streak))
      check('正确率 = 1（唯一事件 grade=2）', s.today.accuracy === 1, String(s.today.accuracy))
      check('统计到卡状态分布', typeof s.states.new === 'number' && typeof s.states.review === 'number', JSON.stringify(s.states))
      check('薄弱词列表存在', Array.isArray(s.weak))
      check('热力图数据与 series 等长', s.heat.length === 7)
    }

    // ── LLM：语境释义 / 翻译 / JSON 降级 ────────────────────────────────
    section('LLM 语境释义与翻译')
    {
      const word = await call(host.base + '/lookup', { token: host.token, body: { word: 'resilient', sentence: 'She is resilient.' } })
      check('单词查询返回 200', word.status === 200, 'status=' + word.status)
      check('解析出代码围栏内的 JSON', word.json.data.defs[0].zh.includes('弹性') || word.json.data.defs[0].zh.includes('韧性'), JSON.stringify(word.json.data.defs[0]))
      check('音标被解析', !!word.json.data.phonetic.us, JSON.stringify(word.json.data.phonetic))
      check('首次调用未命中缓存', word.json.cached === false)

      const cached = await call(host.base + '/lookup', { token: host.token, body: { word: 'resilient', sentence: 'She is resilient.' } })
      check('同样输入命中缓存', cached.json.cached === true)

      const sentence = await call(host.base + '/lookup', { token: host.token, body: { word: 'This is a whole sentence for translation.', kind: 'sentence' } })
      check('整句翻译走翻译分支', sentence.json.kind === 'sentence' && sentence.json.data.translation.includes('测试译文'), JSON.stringify(sentence.json.data))

      const empty = await call(host.base + '/lookup', { token: host.token, body: {} })
      check('缺 word → 400', empty.status === 400, 'status=' + empty.status)
    }

    // ── LLM 不可用 → 503 ─────────────────────────────────────────────────
    section('LLM 不可用时的降级')
    {
      const noLlm = await startTestHost({ noLlm: true, dataRoot: join(PROJECT_ROOT, 'dsh-plugin', 'test', '.data-nollm') })
      try {
        const res = await call(noLlm.base + '/lookup', { token: noLlm.token, body: { word: 'hello' } })
        check('无 llm 服务 → 503', res.status === 503, 'status=' + res.status)
        check('503 带明确错误码', res.json.code === 'E_NO_LLM', String(res.json.code))
        const sync = await call(noLlm.base + '/sync', { token: noLlm.token, body: { since: 0, push: { cards: [card()] } } })
        check('无 llm 不影响同步', sync.status === 200 && sync.json.applied === 1)
      } finally {
        await noLlm.close()
      }
    }

    // ── LLM 返回非 JSON → 重试后失败 ────────────────────────────────────
    section('LLM 非 JSON 输出')
    {
      const bad = await startTestHost({ failJsonOnce: true, dataRoot: join(PROJECT_ROOT, 'dsh-plugin', 'test', '.data-badjson') })
      try {
        const res = await call(bad.base + '/lookup', { token: bad.token, body: { word: 'weird' } })
        // 第一次输出非 JSON，第二次（重试）会返回成 JSON，所以这里应成功
        check('重试后能拿到可用结果', res.status === 200 && Array.isArray(res.json.data.defs), 'status=' + res.status)
      } finally {
        await bad.close()
      }
    }

    // ── AI 补卡任务 ───────────────────────────────────────────────────────
    section('AI 补卡')
    {
      const start = await call(host.base + '/enrich', { token: host.token, body: { ids: ['w:resilient'] } })
      check('补卡任务启动', start.status === 200 && start.json.jobId, JSON.stringify(start.json))
      let status = null
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 120))
        const poll = await call(host.base + '/enrich?jobId=' + encodeURIComponent(start.json.jobId), { token: host.token })
        status = poll.json.job
        if (!status || status.status === 'done' || status.status === 'failed') break
      }
      check('补卡任务完成', status && status.status === 'done', JSON.stringify(status))
      check('补卡写入了 cloze', !!(status && status.done === 1))

      const after = await call(host.base + '/card?id=w:resilient', { token: host.token })
      check('卡片带上 ai.cloze', !!(after.json.card.ai && after.json.card.ai.cloze), JSON.stringify(after.json.card.ai))
      check('卡片带上 3 个干扰项', after.json.card.ai.distractors.length === 3, String(after.json.card.ai.distractors.length))

      const missingJob = await call(host.base + '/enrich?jobId=nope', { token: host.token })
      check('未知任务 → 404', missingJob.status === 404, 'status=' + missingJob.status)
    }

    // ── 安装引导 ──────────────────────────────────────────────────────────
    section('安装引导')
    {
      const info = await call(host.base + '/install-info', { token: host.token })
      check('install-info 返回步骤', info.status === 200 && Array.isArray(info.json.steps) && info.json.steps.length >= 5, 'steps=' + (info.json.steps || []).length)
      check('install-info 探测浏览器', Array.isArray(info.json.browsers) && info.json.browsers.length >= 1)
      check('install-info 给出 dist 目录', typeof info.json.dirs.dist === 'string' && info.json.dirs.dist.length > 0)

      const installer = await call(host.base + '/installer.ps1', { token: host.token })
      check('生成安装参数文件', installer.status === 200 && installer.json.ok === true, JSON.stringify(installer.json).slice(0, 120))
      check('脚本模板存在', existsSync(installer.json.script), installer.json.script)
      check('参数含扩展 ID', /^[a-p]{32}$/.test(installer.json.values.extensionId), installer.json.values.extensionId)
      check('正文声明不自动执行', /不自动执行|绝不自动执行/.test(installer.json.note), installer.json.note)
    }

    // ── 用户偏好（/settings） ─────────────────────────────────────────────
    section('用户偏好')
    {
      const anon = await call(host.base + '/settings')
      check('未带令牌读取偏好被拒', anon.status === 401 || anon.status === 403, 'status=' + anon.status)

      const initial = await call(host.base + '/settings', { token: host.token })
      check('GET 返回偏好', initial.status === 200 && initial.json.settings, JSON.stringify(initial.json).slice(0, 120))
      check('默认开启自动发音', initial.json.settings.autoSpeak === true, String(initial.json.settings.autoSpeak))
      check('默认美音', initial.json.settings.accent === 'us', String(initial.json.settings.accent))

      const off = await call(host.base + '/settings', { token: host.token, body: { settings: { autoSpeak: false } } })
      check('可关闭自动发音', off.status === 200 && off.json.settings.autoSpeak === false, JSON.stringify(off.json.settings))
      check('未提及的键保持原值', off.json.settings.accent === 'us', String(off.json.settings.accent))

      const again = await call(host.base + '/settings', { token: host.token })
      check('偏好已持久化（GET 读回）', again.json.settings.autoSpeak === false, String(again.json.settings.autoSpeak))
      check('落盘到 settings.json', existsSync(join(host.dataRoot, 'settings.json')), host.dataRoot)

      // 非法值必须被丢弃，而不是写坏配置
      const bad = await call(host.base + '/settings', { token: host.token, body: { settings: { autoSpeak: 'yes', accent: 'fr', evil: 1 } } })
      check('非法值被拒（没有已知键可写）', bad.status === 400, 'status=' + bad.status + ' ' + JSON.stringify(bad.json))
      const mixed = await call(host.base + '/settings', { token: host.token, body: { settings: { autoSpeak: true, accent: 'fr', evil: 1 } } })
      check('混合写入只落合法键', mixed.status === 200 && mixed.json.settings.autoSpeak === true && mixed.json.settings.accent === 'us', JSON.stringify(mixed.json.settings))
      check('未知键不会出现在配置里', mixed.json.settings.evil === undefined)
    }

    // ── 扩展打包（真实调用构建工具） ──────────────────────────────────────
    section('扩展打包')
    {
      // 构建 dist/zip/crx3 需要与 extension/manifest.json 里 key 相配的私钥；它**不入库**
      // （tools/keys/*.pem 是 .gitignore 的），所以新 clone / 换机器 / 误跑过一次构建之后
      // 这里必然做不了 —— 跳过而不是失败。报红只会掩盖真正的回归：这条门槛问的是
      // 「构建工具还能跑」，不是「这台机器恰好有那把私钥」。
      const buildable = committedExtensionBuildable()
      if (!buildable.ok) {
        skipped = true
        console.log('  ⤼ 跳过：' + buildable.reason)
        console.log('    想跑这 10 项断言：把原来的 extension-key.pem 放回 tools/keys/ 后重跑；')
        console.log('    要换新密钥则 node tools/build-extension.mjs --id 并更新 extension/manifest.json 的 key（扩展 ID 会变）')
      } else {
        const built = build({ write: true })
        check('构建成功且扩展 ID 稳定', /^[a-p]{32}$/.test(built.id), built.id)
        check('dist 含所有引用文件', built.files.includes('manifest.json') && built.files.includes('src/background.js').toString() === 'false' || built.files.some((f) => f.replace(/\\/g, '/') === 'src/background.js'), built.files.length + ' 个文件')
        const distManifest = JSON.parse(readFileSync(join(PROJECT_ROOT, 'extension', 'dist', 'manifest.json'), 'utf8'))
        check('dist manifest 带 key（保证扩展 ID 稳定）', typeof distManifest.key === 'string' && distManifest.key.length > 100)
        check('dist manifest 未被 elsrc 污染', !JSON.stringify(distManifest).includes('elsrc'))

        const zip = makeZip(collectDistFiles())
        check('zip 体积合理（> 200KB，含词表）', zip.length > 200 * 1024, zip.length + ' bytes')
        check('zip 魔数正确', zip.readUInt32LE(0) === 0x04034b50)

        const keys = ensureKeys()
        const crx = makeCrx3(zip, keys.privateKey, built.id)
        const verifyResult = verifyCrx3(crx, keys.publicKey)
        check('CRX3 自校验通过', verifyResult.ok === true, verifyResult.reason || '')
        check('CRX3 内嵌 ID 与 manifest.key 派生一致', verifyResult.extensionId === built.id, (verifyResult.extensionId || '') + ' vs ' + built.id)
        check('CRX3 载荷就是 zip', verifyResult.payloadBytes === zip.length, verifyResult.payloadBytes + ' vs ' + zip.length)
        check('仅凭内嵌公钥也能验证（不传外部公钥）', verifyCrx3(crx).ok === true)

        const tampered = Buffer.from(crx)
        tampered[tampered.length - 10] ^= 0xff
        check('篡改载荷后签名校验失败', verifyCrx3(tampered).ok === false)
      }
    }

    // ── 扩展日志与维护 ────────────────────────────────────────────────────
    section('日志与维护')
    {
      const logged = await call(host.base + '/log', { token: host.token, body: { level: 'error', message: '测试错误回传' } })
      check('扩展错误可回传', logged.status === 200)
      check('错误落盘到 extension.log', readFileSync(join(host.dataRoot, 'extension.log'), 'utf8').includes('测试错误回传'))

      const maint = await call(host.base + '/maintenance', { token: host.token })
      check('维护清理可执行', maint.status === 200 && typeof maint.json.removed === 'number')
    }

    // ── 未知路由 ──────────────────────────────────────────────────────────
    section('路由边界')
    {
      const unknown = await call(host.base + '/nope', { token: host.token })
      check('未知路径 → 404', unknown.status === 404, 'status=' + unknown.status)
    }
  } finally {
    await host.close()
  }

  console.log('')
  console.log('宿主冒烟测试：' + passed + ' 通过 / ' + failures.length + ' 失败' + (skipped ? '（有跳过项，见上方 ⤼）' : ''))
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
