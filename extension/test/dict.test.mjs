// english-learning — 查词管线：正确性 + 性能回归
//
//   node extension/test/dict.test.mjs
//
// 为什么需要这层：查词是**交互式**操作，用户划词后等多久直接决定好不好用。
// 改动前是四级串行（缓存 → 在线词典 ×N 词形 → 宿主 LLM），最坏情况超过消息超时，
// 于是「慢」变成「超时报错」。这层测试把延迟上限钉住，防止以后又退回串行。
//
// 被测代码是浏览器里的普通脚本（`self.ELDICT`），这里用替身把它拉进 Node：
//   * fetch  —— 桩掉在线词典 / 词表种子；
//   * DB     —— 内存版卡库 + 缓存；
//   * chrome —— 只用到 runtime.getURL。

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const LIB = join(HERE, '..', 'src', 'lib')
const SEED = readFileSync(join(LIB, 'glossary.seed.json'), 'utf8')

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── 替身 ────────────────────────────────────────────────────────────────────
function makeDb() {
  const cards = new Map()
  const cache = new Map()
  return {
    wordId: (w) => 'w:' + String(w || '').trim().toLowerCase(),
    sentenceId: async (s) => 's:' + String(s || '').length,
    getCard: async (id) => cards.get(id),
    getCache: async (k) => cache.get(k) || null,
    setCache: async (k, v) => {
      cache.set(k, v)
    },
    putCard: async (c) => cards.set(c.id, c),
    _cache: cache,
    _cards: cards
  }
}

/** fetch 替身：按 URL 分派，并可统计调用次数/模拟故障。 */
function makeFetch(plan = {}) {
  const calls = []
  const impl = async (url, options = {}) => {
    calls.push(String(url))
    if (String(url).includes('glossary')) {
      return { ok: true, json: async () => JSON.parse(SEED) }
    }
    if (String(url).includes('dictionaryapi.dev')) {
      if (plan.dictDelayMs) await sleep(plan.dictDelayMs)
      if (plan.dictFails) throw new TypeError('Failed to fetch')
      if (plan.dictHit) {
        return {
          ok: true,
          json: async () => [
            {
              word: 'subtle',
              phonetic: '/ˈsʌtl/',
              phonetics: [{ text: '/ˈsʌtl/', audio: 'https://example.com/subtle.mp3' }],
              meanings: [{ partOfSpeech: 'adj.', definitions: [{ definition: 'not obvious', example: 'a subtle change' }] }]
            }
          ]
        }
      }
      return { ok: false, status: 404, json: async () => ({}) }
    }
    throw new Error('未预期的 fetch: ' + url)
  }
  impl.calls = calls
  return impl
}

function loadDict({ db, fetchImpl }) {
  const sandbox = {
    fetch: fetchImpl,
    chrome: { runtime: { getURL: (p) => p } },
    console
  }
  const source = readFileSync(join(LIB, 'dict.js'), 'utf8')
  new Function('self', 'fetch', 'chrome', 'console', source)(sandbox, sandbox.fetch, sandbox.chrome, console)
  return { DICT: sandbox.ELDICT, db }
}

/** 宿主 LLM 替身：可控延迟。 */
function hostLookupStub({ delayMs = 0, ok = true } = {}) {
  const calls = []
  const fn = async (body) => {
    calls.push(body)
    if (delayMs) await sleep(delayMs)
    if (!ok) throw new Error('宿主不可用')
    return {
      ok: true,
      kind: 'word',
      data: {
        lemma: body.word,
        pos: 'adj.',
        phonetic: { us: 'ˈsʌtl', uk: '' },
        defs: [{ pos: 'adj.', zh: '【AI】微妙的', en: 'AI english def' }],
        examples: [{ en: 'AI example.', zh: 'AI 例句。' }]
      }
    }
  }
  fn.calls = calls
  return fn
}

// ── 1. 本地词表秒出 ────────────────────────────────────────────────────────
section('本地词表：立即返回，不等网络')
{
  const db = makeDb()
  // 在线词典故意很慢，用来证明「本地命中的路径不会等它」
  const fetchImpl = makeFetch({ dictDelayMs: 1500, dictHit: true })
  const { DICT } = loadDict({ db, fetchImpl })
  const host = hostLookupStub({ delayMs: 3000 })

  const t0 = Date.now()
  const result = await DICT.lookup({ text: 'subtle', db, hostLookup: host, deadlineMs: 6000 })
  const elapsed = Date.now() - t0

  check('命中内置词表', result.source === 'builtin-glossary', result.source)
  check('有中文释义', (result.defs[0] && /敏锐|微妙/.test(result.defs[0].zh)) === true, JSON.stringify(result.defs))
  check('100ms 内返回（不等待网络）', elapsed < 100, elapsed + 'ms')
  console.log('       实测 ' + elapsed + 'ms，via=' + result.via)

  // 首次调用需要解析 547KB 词表；再做一次验证稳态更快
  const t1 = Date.now()
  await DICT.lookup({ text: 'subtle', db, hostLookup: host, deadlineMs: 6000 })
  const second = Date.now() - t1
  check('第二次走内存缓存，20ms 内', second < 20, second + 'ms')
  console.log('       实测 ' + second + 'ms')
}

// ── 2. 后台补全会写缓存（下次命中更好的结果） ──────────────────────────────
section('后台补全：不阻塞首次，随后回填缓存')
{
  const db = makeDb()
  const fetchImpl = makeFetch({ dictHit: true })
  const { DICT } = loadDict({ db, fetchImpl })
  const host = hostLookupStub({ delayMs: 50 })

  const first = await DICT.lookup({ text: 'subtle', db, hostLookup: host, deadlineMs: 6000 })
  check('首次是本地词表结果', first.source === 'builtin-glossary', first.source)

  // 等后台补全完成
  await sleep(600)
  check('后台确实调用了宿主 LLM', host.calls.length >= 1, '调用 ' + host.calls.length + ' 次')

  // 清掉内存缓存（模拟换一个页面继续用），再查应命中磁盘缓存里的补全结果
  const fresh = loadDict({ db, fetchImpl }).DICT
  const second = await fresh.lookup({ text: 'subtle', db, hostLookup: host, deadlineMs: 6000 })
  check('补全结果已落缓存', second.source !== 'builtin-glossary' || /AI/.test(JSON.stringify(second.defs)), second.source + ' / ' + JSON.stringify(second.defs && second.defs[0]))
  // 关键回归：补全不得用英文释义覆盖本地词表的中文释义
  // （E2E 抓到过这个回归：卡片先是中文，1.8s 后被刷成全英文）
  const hasChinese = (second.defs || []).some((d) => /[一-龥]/.test(d.zh || ''))
  check('补全后中文释义仍在（合并而非替换）', hasChinese, JSON.stringify(second.defs && second.defs.map((d) => d.zh || d.en).slice(0, 4)))
}

// ── 3. 并行而非串行：总耗时 ≈ max(各来源)，不是 sum ─────────────────────────
section('网络阶段并行')
{
  const db = makeDb()
  const fetchImpl = makeFetch({ dictDelayMs: 800, dictHit: true })
  const { DICT } = loadDict({ db, fetchImpl })
  const host = hostLookupStub({ delayMs: 800 })

  const t0 = Date.now()
  // 用一个不在词表里的词，逼它走网络阶段
  const result = await DICT.lookup({ text: 'zzzznotaword', db, hostLookup: host, deadlineMs: 6000 })
  const elapsed = Date.now() - t0

  check('拿到宿主结果', result.source === 'dsh-llm', result.source + ' / ' + JSON.stringify(result))
  check('并行：总耗时 < 两者之和（1600ms）', elapsed < 1500, elapsed + 'ms')
  console.log('       实测 ' + elapsed + 'ms（词典 800ms + 宿主 800ms 并行）')
}

// ── 4. 总时长有上限：慢来源不会把用户挂住 ──────────────────────────────────
section('总时长上限')
{
  const db = makeDb()
  const fetchImpl = makeFetch({ dictDelayMs: 3000, dictHit: true })
  const { DICT } = loadDict({ db, fetchImpl })
  const host = hostLookupStub({ delayMs: 30000 }) // 故意远超上限

  const t0 = Date.now()
  const result = await DICT.lookup({ text: 'zzzznotaword', db, hostLookup: host, deadlineMs: 1500 })
  const elapsed = Date.now() - t0

  check('不会无限等待（<3s 返回）', elapsed < 3000, elapsed + 'ms')
  check('返回了结构化结果（不抛异常、不空白）', !!result && typeof result.kind === 'string', JSON.stringify(result && result.kind))
  console.log('       实测 ' + elapsed + 'ms，source=' + result.source)
}

// ── 5. 端点熔断：连不上就不再每次白等 ──────────────────────────────────────
section('端点熔断')
{
  const db = makeDb()
  const fetchImpl = makeFetch({ dictFails: true })
  const { DICT } = loadDict({ db, fetchImpl })

  // 连续失败 2 次 → 熔断。三个注意点（都踩过，别再改回去）：
  //   * 假词必须**纯字母**：带数字会被 isLikelyWord 判成句子，走翻译分支；
  //   * 两个假词不能是「同一个词 + 数字后缀」—— 词形回退会把数字当后缀锯掉，
  //     结果两次查的是同一个词（'zzzqnotaword2' → 'zzzqnotaword' 候选）；
  //   * deadline 要给足：每个词形有 800ms 最小证据窗口，预算太小来不及累计失败。
  const fake1 = await DICT.lookup({ text: 'zzzqnotaword', db, deadlineMs: 4000 })
  const fake2 = await DICT.lookup({ text: 'qzxvplmnbvc', db, deadlineMs: 4000 })
  check('两次都确实走了网络（不是被缓存挡住）', fake1.notFound === true && fake2.notFound === true, JSON.stringify([fake1.notFound, fake2.notFound]))
  const callsAfterTwo = fetchImpl.calls.filter((u) => u.includes('dictionaryapi')).length
  const state = DICT.circuitState()
  check('连续失败后熔断打开', !!(state.dictionaryapi && state.dictionaryapi.until > Date.now()), JSON.stringify(state))

  const t0 = Date.now()
  await DICT.lookup({ text: 'zzznotaword3', db, deadlineMs: 3000 })
  const elapsed = Date.now() - t0
  const callsAfterThree = fetchImpl.calls.filter((u) => u.includes('dictionaryapi')).length
  check('熔断后不再请求该端点', callsAfterThree === callsAfterTwo, callsAfterTwo + ' → ' + callsAfterThree)
  check('熔断后查词很快返回（没有白等）', elapsed < 300, elapsed + 'ms')
  console.log('       实测 ' + elapsed + 'ms，端点调用次数保持 ' + callsAfterThree)
}

// ── 6. 卡库命中优先于一切 ──────────────────────────────────────────────────
section('优先级：我的卡 > 缓存 > 词表 > 网络')
{
  const db = makeDb()
  const fetchImpl = makeFetch({ dictHit: true })
  const { DICT } = loadDict({ db, fetchImpl })

  await db.putCard({
    id: 'w:subtle',
    kind: 'word',
    text: 'subtle',
    lemma: 'subtle',
    defs: [{ pos: 'adj.', zh: '【我的卡】', en: '' }],
    examples: [],
    tags: [],
    phonetic: { us: 'x', uk: '', audio: {} },
    srs: {},
    deleted: false
  })

  const t0 = Date.now()
  const result = await DICT.lookup({ text: 'subtle', db, deadlineMs: 6000 })
  const elapsed = Date.now() - t0
  check('我从卡库命中', result.source === 'local-card' && result.fromCard === true, result.source)
  check('卡库结果标记为缓存命中', result.cached === true)
  check('50ms 内返回', elapsed < 50, elapsed + 'ms')
  check('没有发起任何网络请求', fetchImpl.calls.filter((u) => !u.includes('glossary')).length === 0, JSON.stringify(fetchImpl.calls))
}

// ── 7. 词形回退 ────────────────────────────────────────────────────────────
section('词形回退')
{
  const db = makeDb()
  const fetchImpl = makeFetch({})
  const { DICT } = loadDict({ db, fetchImpl })
  const cands = DICT.lemmaCandidates('studies')
  check('复数回退到原形', cands.includes('study'), JSON.stringify(cands))
  const cands2 = DICT.lemmaCandidates('running')
  check('进行时回退到原形', cands2.includes('run') || cands2.includes('runn'), JSON.stringify(cands2))
  const cands3 = DICT.lemmaCandidates('happier')
  check('比较级回退', cands3.includes('happy') || cands3.includes('happi'), JSON.stringify(cands3))

  const hit = await DICT.lookup({ text: 'studies', db, deadlineMs: 3000 })
  check('变形词也能查到（回退到 study）', hit.source === 'builtin-glossary' || !!hit.defs.length, hit.source + ' ' + JSON.stringify(hit.defs && hit.defs[0]))
}

console.log('')
console.log('查词管线测试：' + passed + ' 通过 / ' + failures.length + ' 失败')
if (failures.length) {
  console.log('失败项：')
  for (const f of failures) console.log('  ✗ ' + f)
  process.exit(1)
}
console.log('全部通过 ✓')
