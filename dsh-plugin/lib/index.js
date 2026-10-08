// english-learning — DSH 宿主插件（服务端）
//
// 挂载 /english-l/* 路由，作为英语学习卡的**权威存储**，并给 Chrome 扩展提供：
//   * 双向增量同步（seq 游标 + 记录级 LWW + tombstone）
//   * AI 语境释义 / 整句翻译 / 补卡（走宿主 llm 服务，模型取会话默认）
//   * 统计聚合（热力图、连续天数、薄弱词）
//   * 扩展安装包（zip / CRX3 / update.xml / 策略脚本）
//
// 数据布局（默认 <工作区>/english-learning/data，可用 patch config.dataRoot 覆盖
// 或 config.workspace 只指定工作区）：
//   data/
//   ├── state.json         { schema, seq, cards:{id:{updatedAt,deleted}}, tombstones:{} }
//   ├── config.json        { token, createdAt }
//   ├── cards/<id>.json    单条卡片（文件名把 `:` 等不安全字符编码掉）
//   └── events.jsonl       复习事件流（只追加）
//
// 「工作区在哪」由 lib/data-home.js 负责：apply() 不碰磁盘，第一次用到数据时才解析，
// 并且在没有真实学习数据之前允许改绑到后来才出现的会话工作区。
//
// 鉴权：X-EL-Token（恒定时间比较）+ Origin 白名单（空 / chrome-extension:// / 同源）。
// 注意：这与 wechat-wb-ui 的 sameOrigin 严格检查不同 —— 扩展的 Origin 一定是
// chrome-extension://<id>，必须显式放行，所以改用令牌鉴权 + 预检响应。

import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync, rmSync, renameSync, appendFileSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { createDataHome } from './data-home.js'

// 宿主插件的名字（自由格式，与包名一致只为便于排查）。
// ⚠ 注意区分：**客户端模块的 id 必须等于 npm 包名**（不是这个 name），
// 见 client/client.js 顶部那段说明 —— 两者搞混会让侧栏入口静默消失。
export const name = 'dsh-wordloop'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = resolve(HERE, '..')
const PROJECT_ROOT = resolve(PLUGIN_DIR, '..')
const EXT_DIR = join(PROJECT_ROOT, 'extension')
const TOOLS_DIR = join(PROJECT_ROOT, 'tools')

// 版本号只认 package.json 这一处：以前这里另写一份字面量，发版时忘了改，
// /health 报的版本和 npm 上的实际版本就会对不上（排查时最误导人的那种）。
const PLUGIN_VERSION = (() => {
  try {
    return String(JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8')).version || '0.0.0')
  } catch {
    return '0.0.0'
  }
})()
const ROUTE_PREFIX = '/english-l'
const MAX_BODY = 8 * 1024 * 1024
const SCHEMA = 1

/**
 * 解析扩展源码/构建产物目录。
 *
 * **不能**假设「插件包旁边就是项目根」：从插件市场（npm）安装时 PROJECT_ROOT 是
 * node_modules，`node_modules/extension` 根本不存在，而面板会照着这个不存在的路径
 * 教用户去「加载已解压的扩展程序」。所以按「真实存在」挑，挑不到就返回空，
 * 让上层如实说明「本机没有扩展产物」，而不是给一个假路径。
 *
 * @returns {{dir: string, source: string}}
 */
function resolveExtensionRoot(cfg) {
  if (cfg && cfg.extensionDir) return { dir: resolve(String(cfg.extensionDir)), source: 'config.extensionDir' }
  const candidates = [
    [EXT_DIR, 'project'], // 开发态：<项目根>/extension
    [join(PLUGIN_DIR, 'extension'), 'package'] // 未来随包分发时：<插件包>/extension
  ]
  for (const [dir, source] of candidates) {
    try {
      if (statSync(dir).isDirectory()) return { dir, source }
    } catch {
      // 试下一个
    }
  }
  return { dir: '', source: 'missing' }
}

/**
 * 解析扩展 ID，按可靠性从高到低：
 *   1. 插件配置（cfg.extensionId，显式指定）
 *   2. dist/manifest.json 的 key 派生
 *   3. **源码** extension/manifest.json 的 key 派生
 *   4. tools/keys/extension-key.pub.der 派生（签名密钥是永久产物，dist 被重建间隙也不丢）
 *
 * 早期只在 dist/manifest.json 找：dist 正在被重建的一瞬间文件不存在，
 * 面板就会误报「扩展尚未构建」—— 而用户其实已经装好扩展了（Chrome 加载的是
 * 它自己的副本，不读我们的 dist）。这是会误导人的假阴性。
 *
 * 第 3 条是同一个假阴性的另一半：`section.manifest.key` 是**提交进仓库**的
 * （构建是纯拷贝，源码清单必须自身可加载），而 dist/ 与 tools/keys/ 都是
 * .gitignore 的。所以只认后两者时，任何新 clone / 换机器上扩展 ID 都推不出来，
 * 面板显示「扩展尚未构建」、策略安装参数里 ID 为空 —— 明明仓库里就写着。
 */
function resolveExtensionId(cfg) {
  if (cfg && cfg.extensionId) return String(cfg.extensionId)
  const derive = (spkiDer) => {
    if (!spkiDer || !spkiDer.length) return ''
    const digest = createHash('sha256').update(spkiDer).digest('hex').slice(0, 32)
    return [...digest].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('')
  }
  const manifests = [join(EXT_DIR, 'dist', 'manifest.json'), join(EXT_DIR, 'manifest.json')]
  for (const manifestPath of manifests) {
    if (!existsSync(manifestPath)) continue
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      const id = derive(Buffer.from(String(manifest.key || ''), 'base64'))
      if (id) return id
    } catch { /* manifest 损坏，继续往下找 */ }
  }
  const pubDer = join(TOOLS_DIR, 'keys', 'extension-key.pub.der')
  if (existsSync(pubDer)) {
    try {
      return derive(readFileSync(pubDer))
    } catch { /* 密钥文件损坏 */ }
  }
  return ''
}

// ── 通用 HTTP 工具 ────────────────────────────────────────────────────────
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type, x-el-token',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-max-age': '600'
}

function sendJson(response, status, payload, extraHeaders = {}) {
  response.writeHead(
    status,
    Object.assign(
      {
        'cache-control': 'no-store',
        'content-type': 'application/json; charset=utf-8'
      },
      CORS_HEADERS,
      extraHeaders
    )
  )
  response.end(JSON.stringify(payload))
}

function sendBytes(response, status, buffer, contentType) {
  response.writeHead(
    status,
    Object.assign(
      {
        'cache-control': 'no-store',
        'content-type': contentType,
        'content-length': String(buffer.length)
      },
      CORS_HEADERS
    )
  )
  response.end(buffer)
}

async function readJsonBody(request, maxBytes = MAX_BODY) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > maxBytes) throw new Error('请求体过大')
    chunks.push(buffer)
  }
  if (!chunks.length) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function queryOf(request) {
  return new URL(request.url || '/', 'http://localhost').searchParams
}

function originOf(request) {
  return String((request.headers && request.headers.origin) || '')
}

function hostOf(request) {
  return String((request.headers && request.headers.host) || '')
}

/**
 * 发送方准入判定 —— 所有 `/english-l/*` 路由共用（扩展与面板都要过这一关）。
 *
 * 为什么必须统一：DSH 桌面版 GUI 是 Electron 应用，进程参数为
 * `--standard-schemes=dsh-app --secure-schemes=dsh-app --cors-schemes=dsh-app
 * --fetch-schemes=dsh-app`，所以**面板所有 API 请求的 Origin 都是 `dsh-app://…`**，
 * 既不是 http(s) 也不是 chrome-extension。
 *
 * 早期只在 `/token` 上放行了自定义 scheme，其余路由仍走严格同源判定 →
 * 面板能读到令牌却取不到数据，界面报「缺少或无效的配对令牌」。
 * 那个错误信息具有误导性：真正被拒的是 Origin，不是令牌。所以现在统一在这里判。
 *
 * 安全边界：
 *   * 非 http(s) 的自定义 scheme 网页无法伪造，视作本机应用（Electron GUI / 文件页）；
 *   * http(s) 必须是同源或本机回环 —— 挡住真正的网页跨源读取（CSRF 式攻击）；
 *   * 扩展 scheme 一律放行，由 X-EL-Token 把关；
 *   * 有 Sec-Fetch-Site 时拒绝 cross-site。
 * 被拒来源与无效令牌都会记进 data/access.log，便于一眼定位而不是靠猜。
 */
function senderAllowed(request) {
  const origin = originOf(request)
  const site = String((request.headers && request.headers['sec-fetch-site']) || '').toLowerCase()
  if (site === 'cross-site') return { ok: false, reason: 'Sec-Fetch-Site: cross-site' }

  if (!origin) return { ok: true, note: 'no-origin' }
  if (origin === 'null') return { ok: true, note: 'origin=null' }
  if (origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://') || origin.startsWith('safari-web-extension://')) {
    return { ok: true, note: 'extension' }
  }
  if (/^https?:/i.test(origin)) {
    let sameOrigin = false
    try {
      sameOrigin = new URL(origin).host === hostOf(request)
    } catch {
      sameOrigin = false
    }
    const loopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin)
    if (!sameOrigin && !loopback) return { ok: false, reason: 'cross-origin request rejected: ' + origin }
    return { ok: true, note: 'http' }
  }
  // 非 http(s) 的自定义 scheme：本机 GUI（Electron dsh-app / app / file 等）
  return { ok: true, note: 'scheme=' + origin }
}

/** 恒定时间比较令牌。 */
function tokenMatches(provided, expected) {
  const a = Buffer.from(String(provided || ''), 'utf8')
  const b = Buffer.from(String(expected || ''), 'utf8')
  if (!a.length || !b.length || a.length !== b.length) return false
  try {
    return timingSafeEqual(a, b)
  } catch {
    return false
  }
}

// ── 数据存储 ─────────────────────────────────────────────────────────────
const SAFE_ID = /^[A-Za-z0-9._@-]+$/

/** 把卡片 id 编码成安全文件名（`w:serendipity` → `w@serendipity`）。 */
function cardFileName(id) {
  const encoded = String(id).replace(/[^A-Za-z0-9._@-]/g, (ch) => '@' + ch.charCodeAt(0).toString(16).padStart(2, '0'))
  return (SAFE_ID.test(encoded) ? encoded : Buffer.from(String(id), 'utf8').toString('hex')) + '.json'
}

function createStore(root) {
  const cardsDir = join(root, 'cards')
  const statePath = join(root, 'state.json')
  const eventsPath = join(root, 'events.jsonl')
  const configPath = join(root, 'config.json')

  mkdirSync(cardsDir, { recursive: true })

  const readJsonSafe = (file, fallback) => {
    if (!existsSync(file)) return fallback
    try {
      return JSON.parse(readFileSync(file, 'utf8'))
    } catch (e) {
      // 损坏文件：备份后重建，绝不阻塞插件激活
      const bad = file + '.bad-' + Date.now()
      try { renameSync(file, bad) } catch {}
      return fallback
    }
  }

  let state = readJsonSafe(statePath, null)
  if (!state || typeof state !== 'object' || state.schema !== SCHEMA) {
    state = { schema: SCHEMA, seq: 0, cards: {}, tombstones: {}, createdAt: Date.now() }
  }
  if (!state.cards) state.cards = {}
  if (!state.tombstones) state.tombstones = {}
  if (!Number.isFinite(state.seq)) state.seq = 0

  let config = readJsonSafe(configPath, null)
  let configChanged = false
  if (!config || typeof config !== 'object') {
    config = { token: randomBytes(32).toString('hex'), createdAt: Date.now() }
    configChanged = true
  }
  if (!config.token || String(config.token).length < 32) {
    config.token = randomBytes(32).toString('hex')
    configChanged = true
  }
  if (configChanged) writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8')

  // 写入串行化：所有落盘都排在同一条 promise 链上，避免交叉写坏文件
  let writeChain = Promise.resolve()
  const serialize = (job) => {
    writeChain = writeChain.then(job).catch((e) => {
      // 单个写失败不能让整条链断掉
      console.error('[english-learning] 写盘失败', e)
    })
    return writeChain
  }

  const writeAtomic = (file, content) => {
    const tmp = file + '.tmp-' + process.pid
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, file)
  }

  const persistState = () => serialize(() => writeAtomic(statePath, JSON.stringify(state)))

  const api = {
    root,
    configPath,
    cardsDir,
    eventsPath,
    get token() { return config.token },
    get seq() { return state.seq },
    get state() { return state },

    /** 轮换令牌：旧令牌立刻失效，同时写入 config.json。 */
    rotateToken() {
      config.token = randomBytes(32).toString('hex')
      config.rotatedAt = Date.now()
      try {
        writeAtomic(configPath, JSON.stringify(config, null, 2))
      } catch (e) {
        console.error('[english-learning] 令牌落盘失败', e)
      }
      return config.token
    },

    /** 读取全部卡（含 tombstone）。 */
    listCards() {
      const out = []
      for (const entry of readdirSync(cardsDir)) {
        if (!entry.endsWith('.json')) continue
        const card = readJsonSafe(join(cardsDir, entry), null)
        if (card && card.id) out.push(card)
      }
      return out
    },

    getCard(id) {
      const meta = state.cards[id]
      if (!meta) return null
      return readJsonSafe(join(cardsDir, cardFileName(id)), null)
    },

    /**
     * 写入一张卡。
     * @returns {{ status: 'applied'|'stale'|'invalid', card?: object }}
     *   applied 时带回落盘后的记录（含 _rev），供 /sync 回写给客户端。
     */
    putCard(card, { force = false } = {}) {
      if (!card || !card.id) return { status: 'invalid' }
      const existingMeta = state.cards[card.id]
      const existing = existingMeta ? readJsonSafe(join(cardsDir, cardFileName(card.id)), null) : null
      const incomingAt = Number(card.updatedAt) || 0
      const storedAt = existing ? Number(existing.updatedAt) || 0 : -1

      // LWW 的平局处理：updatedAt **相等**时视为「同一份数据再推一次」，判 applied
      // （幂等重放不该被报成冲突）；只有严格更旧才算 stale。
      if (!force && existing && incomingAt < storedAt) return { status: 'stale', card: existing }

      const stored = Object.assign({}, card, {
        id: card.id,
        updatedAt: incomingAt || Date.now(),
        _rev: (existing && existing._rev ? existing._rev : 0) + 1
      })
      writeAtomic(join(cardsDir, cardFileName(card.id)), JSON.stringify(stored))
      state.cards[card.id] = { updatedAt: stored.updatedAt, deleted: stored.deleted === true, seq: state.seq + 1 }
      if (stored.deleted) state.tombstones[card.id] = { at: stored.updatedAt, seq: state.seq + 1 }
      else delete state.tombstones[card.id]
      return { status: 'applied', card: stored }
    },

    /** 追加事件（按 id 幂等）。返回新增条数。 */
    appendEvents(events) {
      if (!events || !events.length) return 0
      // 幂等去重靠「今日之前的事件文件尾部 + 请求内去重」：
      // 客户端只会推送尚未被接受的 staged 事件，重复推送是异常情况，
      // 因此这里用请求内 Set + 最近 2000 条 id 的滚动窗口（持久化在 state.eventsRecent）。
      const recent = Array.isArray(state.eventsRecent) ? state.eventsRecent : []
      const known = new Set(recent)
      const fresh = []
      for (const event of events) {
        if (!event) continue
        const id = String(event.id || '')
        if (!id || known.has(id)) continue
        known.add(id)
        fresh.push(event)
      }
      if (!fresh.length) return 0
      appendFileSync(eventsPath, fresh.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')
      state.eventsRecent = [...known].slice(-2000)
      return fresh.length
    },

    readEvents() {
      if (!existsSync(eventsPath)) return []
      const out = []
      for (const line of readFileSync(eventsPath, 'utf8').split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          out.push(JSON.parse(trimmed))
        } catch { /* 跳过坏行 */ }
      }
      return out
    },

    /** 一次同步事务：所有写入完成后 seq += 1（粒度 = 一次同步请求）。 */
    commit() {
      state.seq += 1
      persistState()
      return state.seq
    },

    flush() {
      return writeChain
    },

    /** 物理清除 30 天前的 tombstone 与旧事件行。 */
    purge(days = 30) {
      const cutoff = Date.now() - days * 86400000
      let removed = 0
      for (const id of Object.keys(state.cards)) {
        const meta = state.cards[id]
        if (!meta.deleted) continue
        if ((meta.updatedAt || 0) < cutoff) {
          try { rmSync(join(cardsDir, cardFileName(id)), { force: true }) } catch {}
          delete state.cards[id]
          delete state.tombstones[id]
          removed++
        }
      }
      if (removed) persistState()
      return removed
    },

    /**
     * 增量变更：返回 seq > since 的卡（含 tombstone）。
     * seq 是「提交次数」，因此首同步（since=0）会拿到全量快照 —— 这正是期望行为；
     * 之后每次只回传该客户端错过的那几次提交里被写过的记录。
     * @param {number} since
     * @param {number} limit 单次上限，避免一次响应过大
     */
    changesSince(since, limit = 2000) {
      const cursor = Number(since) || 0
      const limitValue = Math.max(1, Math.min(5000, Number(limit) || 2000))
      const out = []
      for (const [id, meta] of Object.entries(state.cards)) {
        if ((meta.seq || 0) <= cursor) continue
        const card = readJsonSafe(join(cardsDir, cardFileName(id)), null)
        if (card) out.push(card)
        else out.push({ id, deleted: true, updatedAt: meta.updatedAt, kind: 'word', text: id, srs: null })
        if (out.length >= limitValue) break
      }
      for (const [id, meta] of Object.entries(state.tombstones)) {
        if ((meta.seq || 0) <= cursor) continue
        if (state.cards[id] && !state.cards[id].deleted) continue
        if (out.some((c) => c.id === id)) continue
        out.push({ id, deleted: true, updatedAt: meta.at, kind: 'word', text: id, srs: null })
        if (out.length >= limitValue) break
      }
      out.sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
      return out
    }
  }
  return api
}

// ── LLM 调用（与 wechat-wb-ui 同一套路；不可用时返回 503） ────────────────
async function llmText(ctx, system, prompt, maxTokens) {
  const llm = ctx.get('llm')
  if (!llm || typeof llm.stream !== 'function') {
    const err = new Error('宿主 llm 服务不可用')
    err.code = 'E_NO_LLM'
    throw err
  }
  let sel
  try {
    const adm = ctx.get('agentDefaultModel')
    if (adm && typeof adm.currentSelection === 'function') sel = adm.currentSelection()
  } catch { /* 用适配器默认 */ }

  const options = {
    provider: sel ? sel.provider : undefined,
    model: sel ? sel.model : undefined,
    ...(sel && sel.reasoningEffort !== undefined && sel.reasoningEffort !== null ? { reasoningEffort: sel.reasoningEffort } : {}),
    system,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    maxTokens: maxTokens || 2048
  }
  let text = ''
  for await (const chunk of llm.stream(options)) {
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    else if (chunk.type === 'finish' && chunk.reason && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
      const failure = chunk.reason.failure || {}
      const err = new Error('模型调用失败: ' + (failure.message || chunk.reason.kind))
      err.code = 'E_LLM_FAILED'
      throw err
    }
  }
  return text
}

function stripFence(text) {
  return String(text || '')
    .trim()
    .replace(/^```[a-zA-Z]*\s*\n?/, '')
    .replace(/\n?```\s*$/, '')
    .trim()
}

/** 从模型输出里抠出第一个 JSON 对象（容忍前后废话）。 */
function parseJsonLoose(text) {
  const cleaned = stripFence(text)
  try {
    return JSON.parse(cleaned)
  } catch { /* 继续尝试 */ }
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(cleaned.slice(start, end + 1))
    } catch { /* 放弃 */ }
  }
  return null
}

const SHA = (s) => {
  // 轻量字符串哈希（只用于缓存键，不需要密码学强度）
  let h = 2166136261
  const str = String(s)
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36)
}

/** 语境释义 / 整句翻译。 */
async function lookupWithLlm(ctx, { word, sentence, kind }) {
  const isSentence = kind === 'sentence' || (!/^[a-zA-Z][a-zA-Z'’\- ]{0,40}$/.test(String(word || '')) && String(word || '').split(/\s+/).length > 2)
  if (isSentence) {
    const system = '你是英译中翻译引擎。只输出译文本身，不要解释、不要引号、不要示例。'
    const prompt = '把下面的英文翻译成自然、准确的中文（保持原意与语气；如果含专业术语，保留术语准确性）：\n\n' + String(word).slice(0, 2000)
    const translation = stripFence(await llmText(ctx, system, prompt, 1024))
    return { ok: true, kind: 'sentence', data: { translation } }
  }

  const system = [
    '你是英汉词典编辑。严格输出 JSON，不要代码围栏、不要任何解释。',
    'JSON 结构：{"lemma":"原形","pos":"词性缩写如 n./v./adj.","phonetic":{"us":"美式音标(不含斜杠)","uk":"英式音标"},"defs":[{"pos":"n.","zh":"中文释义(简洁，可含 2-3 个义项)","en":"英文释义"}],"examples":[{"en":"英文例句","zh":"中文翻译"}]}'
  ].join('\n')
  const prompt =
    '为下面的英文单词给出词典级信息：\n\n单词：' + String(word).slice(0, 80) +
    (sentence ? '\n它出现的原句：' + String(sentence).slice(0, 400) + '\n请在中文释义中优先给出该语境下的含义。' : '') +
    '\n\n要求：defs 至少 1 条、最多 4 条；examples 给 2 条（一条尽量用原句改写）。只输出 JSON。'

  const raw = await llmText(ctx, system, prompt, 1400)
  let parsed = parseJsonLoose(raw)
  if (!parsed || !Array.isArray(parsed.defs) || !parsed.defs.length) {
    // 重试一次，明确要求纯 JSON
    const retry = await llmText(ctx, system, prompt + '\n\n注意：上一次输出不是合法 JSON。只输出一个 JSON 对象。', 1400)
    parsed = parseJsonLoose(retry)
  }
  if (!parsed || !Array.isArray(parsed.defs)) {
    const err = new Error('模型未返回可解析的 JSON')
    err.code = 'E_LLM_JSON'
    throw err
  }
  return {
    ok: true,
    kind: 'word',
    data: {
      lemma: parsed.lemma || word,
      pos: parsed.pos || (parsed.defs[0] && parsed.defs[0].pos) || '',
      phonetic: parsed.phonetic || { us: '', uk: '' },
      defs: parsed.defs.slice(0, 6).map((d) => ({ pos: d.pos || '', zh: d.zh || '', en: d.en || '' })),
      examples: (parsed.examples || []).slice(0, 4).map((e) => (typeof e === 'string' ? { en: e, zh: '' } : { en: e.en || '', zh: e.zh || '' }))
    }
  }
}

/** AI 补卡：完形填空 + 干扰项（选择题模式用）。 */
async function enrichWithLlm(ctx, card) {
  const system = [
    '你是英语教学卡片设计师。严格输出 JSON，不要代码围栏。',
    'JSON 结构：{"cloze":"把例句中的目标词替换为 ____ 后的句子","distractors":["干扰项1","干扰项2","干扰项3"],"defs":[{"pos":"n.","zh":"中文释义","en":"英文释义"}],"examples":[{"en":"新例句","zh":"中文翻译"}]}'
  ].join('\n')
  const prompt =
    '目标词：' + card.text + '\n' +
    (card.defs && card.defs[0] ? '已知释义：' + card.defs[0].zh + '\n' : '') +
    (card.context && card.context.sentence ? '原文语境：' + card.context.sentence + '\n' : '') +
    '\n要求：distractors 给 3 个**同词性、语义相近但不等价**的中文释义（用于四选一）；cloze 用一句自然的英文例句；examples 给 1-2 条带中文翻译的新例句。只输出 JSON。'

  const raw = await llmText(ctx, system, prompt, 1200)
  let parsed = parseJsonLoose(raw)
  if (!parsed) {
    const retry = await llmText(ctx, system, prompt + '\n\n只输出一个 JSON 对象。', 1200)
    parsed = parseJsonLoose(retry)
  }
  if (!parsed) {
    const err = new Error('模型未返回可解析的 JSON')
    err.code = 'E_LLM_JSON'
    throw err
  }
  return {
    cloze: String(parsed.cloze || '').slice(0, 400),
    distractors: (parsed.distractors || []).slice(0, 3).map((d) => String(d).slice(0, 80)),
    extraDefs: (parsed.defs || []).slice(0, 3).map((d) => ({ pos: d.pos || '', zh: d.zh || '', en: d.en || '' })),
    examples: (parsed.examples || []).slice(0, 2).map((e) => (typeof e === 'string' ? { en: e, zh: '', source: 'llm' } : { en: e.en || '', zh: e.zh || '', source: 'llm' })),
    enrichedAt: Date.now()
  }
}

// ── 统计聚合（宿主侧，与扩展 stats.js 同一口径） ──────────────────────────
const MIN = 60000
const DAY = 86400000

function dayKey(now, boundaryHour = 4, tzOffsetMinutes) {
  const offset = tzOffsetMinutes === undefined ? -new Date(now).getTimezoneOffset() : tzOffsetMinutes
  const shifted = new Date(now + (offset - boundaryHour * 60) * MIN)
  return shifted.getUTCFullYear() + '-' + String(shifted.getUTCMonth() + 1).padStart(2, '0') + '-' + String(shifted.getUTCDate()).padStart(2, '0')
}

function shiftDay(key, n) {
  const [y, m, d] = key.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d) + n * DAY)
  return dt.getUTCFullYear() + '-' + String(dt.getUTCMonth() + 1).padStart(2, '0') + '-' + String(dt.getUTCDate()).padStart(2, '0')
}

function summarize({ events, cards, now = Date.now(), days = 30, tzOffsetMinutes }) {
  const map = new Map()
  for (const event of events || []) {
    if (!event || !event.at) continue
    const key = dayKey(event.at, 4, tzOffsetMinutes)
    if (!map.has(key)) map.set(key, { reviews: 0, newCards: 0, total: 0, correct: 0, ms: 0, grades: [0, 0, 0, 0] })
    const row = map.get(key)
    row.total++
    if (event.new) row.newCards++
    else row.reviews++
    row.ms += Number(event.ms) || 0
    const g = Math.max(0, Math.min(3, Number(event.grade) || 0))
    row.grades[g]++
    if (g >= 2) row.correct++
  }
  const todayKey = dayKey(now, 4, tzOffsetMinutes)
  const empty = { reviews: 0, newCards: 0, total: 0, correct: 0, ms: 0, grades: [0, 0, 0, 0] }
  const today = map.get(todayKey) || empty

  const series = []
  for (let i = days - 1; i >= 0; i--) {
    const key = shiftDay(todayKey, -i)
    const row = map.get(key) || empty
    series.push({ key, reviews: row.reviews, newCards: row.newCards, total: row.total, correct: row.correct, ms: row.ms })
  }

  const live = (cards || []).filter((c) => !c.deleted && c.srs)
  const due = live.filter((c) => c.srs.state !== 'new' && c.srs.due <= now)
  const states = { new: 0, learning: 0, review: 0, relearning: 0 }
  for (const card of live) if (states[card.srs.state] !== undefined) states[card.srs.state]++

  const byCard = new Map()
  for (const event of events || []) {
    if (!event.cardId) continue
    if (!byCard.has(event.cardId)) byCard.set(event.cardId, { lapses: 0, total: 0, lastAt: 0 })
    const row = byCard.get(event.cardId)
    row.total++
    if ((Number(event.grade) || 0) < 2) row.lapses++
    row.lastAt = Math.max(row.lastAt, event.at || 0)
  }
  const weak = [...byCard.entries()]
    .filter(([, v]) => v.lapses > 0)
    .map(([id, v]) => {
      const card = live.find((c) => c.id === id)
      return {
        id,
        text: card ? card.text : id,
        zh: card && card.defs && card.defs[0] ? card.defs[0].zh : '',
        lapses: v.lapses,
        total: v.total,
        ratio: v.total ? +(v.lapses / v.total).toFixed(2) : 0,
        lastAt: v.lastAt
      }
    })
    .sort((a, b) => b.lapses - a.lapses || b.ratio - a.ratio)
    .slice(0, 20)

  let allReviews = 0
  let allNew = 0
  let allCorrect = 0
  let allMs = 0
  for (const row of map.values()) {
    allReviews += row.reviews
    allNew += row.newCards
    allCorrect += row.correct
    allMs += row.ms
  }

  let streak = 0
  let cursor = map.has(todayKey) ? todayKey : shiftDay(todayKey, -1)
  while (map.has(cursor)) {
    streak++
    cursor = shiftDay(cursor, -1)
  }

  const windowRows = series.reduce((acc, s) => {
    acc.total += s.total
    acc.correct += s.correct
    acc.reviews += s.reviews
    acc.newCards += s.newCards
    acc.ms += s.ms
    return acc
  }, { total: 0, correct: 0, reviews: 0, newCards: 0, ms: 0 })

  return {
    today: {
      key: todayKey,
      reviews: today.reviews,
      newCards: today.newCards,
      total: today.total,
      accuracy: today.total ? +(today.correct / today.total).toFixed(3) : null,
      minutes: Math.round(today.ms / MIN)
    },
    series,
    window: {
      days,
      reviews: windowRows.reviews,
      newCards: windowRows.newCards,
      total: windowRows.total,
      accuracy: windowRows.total ? +(windowRows.correct / windowRows.total).toFixed(3) : null,
      minutes: Math.round(windowRows.ms / MIN)
    },
    all: {
      reviews: allReviews,
      newCards: allNew,
      total: allReviews + allNew,
      accuracy: allReviews + allNew ? +(allCorrect / (allReviews + allNew)).toFixed(3) : null,
      minutes: Math.round(allMs / MIN)
    },
    streak,
    activeDays: map.size,
    due: { count: due.length, next: due.length ? Math.min(...due.map((c) => c.srs.due)) : null },
    states,
    cards: { total: live.length, deleted: (cards || []).length - live.length },
    weak,
    heat: series.map((s) => ({ key: s.key, count: s.total }))
  }
}

// ── 用户偏好存储（data/settings.json） ───────────────────────────────────
const SETTINGS_DEFAULTS = { autoSpeak: true, accent: 'us' }
const SETTINGS_KEYS = Object.keys(SETTINGS_DEFAULTS)

/** 过滤出白名单内的合法值；非法类型一律丢弃（不报错，避免前端小改动就写坏配置）。 */
function sanitizeSettings(input) {
  const out = {}
  if (!input || typeof input !== 'object') return out
  if (typeof input.autoSpeak === 'boolean') out.autoSpeak = input.autoSpeak
  if (input.accent === 'us' || input.accent === 'uk') out.accent = input.accent
  return out
}

function createSettingsStore(dataRoot) {
  const file = join(dataRoot, 'settings.json')
  let cache = null

  const read = () => {
    if (cache) return Object.assign({}, cache)
    let stored = {}
    if (existsSync(file)) {
      try {
        const raw = readFileSync(file, 'utf8')
        stored = sanitizeSettings(JSON.parse(raw))
      } catch {
        // 损坏就当没设过：改名留存，别让一个坏文件把面板卡住
        try { renameSync(file, file + '.bad-' + Date.now()) } catch { /* 忽略 */ }
      }
    }
    cache = Object.assign({}, SETTINGS_DEFAULTS, stored)
    return Object.assign({}, cache)
  }

  const write = (patch) => {
    const next = Object.assign(read(), sanitizeSettings(patch))
    cache = next
    try {
      writeFileSync(file, JSON.stringify(next, null, 2) + '\n', 'utf8')
    } catch { /* 写失败时内存值仍生效，下次启动回退到旧值 */ }
    return Object.assign({}, next)
  }

  return { read, write, file, keys: SETTINGS_KEYS }
}

// ── 浏览器探测（安装引导用） ──────────────────────────────────────────────
/**
 * 读浏览器版本号：Chrome/Edge 的 Application 目录下有一个**以版本号命名的子目录**，
 * 取它即可。
 *
 * 为什么不查 VersionInfo：早先用 `powershell.exe -Command (Get-Item …).VersionInfo`，
 * 每探测一个浏览器就要付一次 PowerShell 启动开销（实测 /health 900ms、/install-info 2.6s，
 * 而真实数据路由只要 4–7ms）。读目录名是 ~1ms 且不需要任何进程。
 * 版本号只用于展示，不参与任何逻辑判定，所以这种取法足够。
 */
function readBrowserVersion(exe) {
  try {
    const versions = readdirSync(dirname(exe)).filter((name) => /^\d+\.\d+\.\d+\.\d+$/.test(name))
    if (!versions.length) return ''
    versions.sort((a, b) => {
      const pa = a.split('.').map(Number)
      const pb = b.split('.').map(Number)
      for (let i = 0; i < 4; i++) if (pa[i] !== pb[i]) return pb[i] - pa[i]
      return 0
    })
    return versions[0]
  } catch {
    return ''
  }
}

// 探测结果缓存：同一批文件系统调用没必要在一次会话里反复做
let browserProbe = { at: 0, list: null }

function detectBrowsers(ttlMs = 60000) {
  if (browserProbe.list && Date.now() - browserProbe.at < ttlMs) return browserProbe.list
  const found = probeBrowsers()
  browserProbe = { at: Date.now(), list: found }
  return found
}

function probeBrowsers() {
  if (process.platform !== 'win32') return []
  const candidates = [
    { id: 'chrome', label: 'Google Chrome', exe: join(process.env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'), scheme: 'chrome://extensions', installRoot: 'HKCU\\Software\\Policies\\Google\\Chrome' },
    { id: 'chrome-x86', label: 'Google Chrome (x86)', exe: join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'), scheme: 'chrome://extensions', installRoot: 'HKCU\\Software\\Policies\\Google\\Chrome' },
    { id: 'edge', label: 'Microsoft Edge', exe: join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'), scheme: 'edge://extensions', installRoot: 'HKCU\\Software\\Policies\\Microsoft\\Edge' }
  ]
  const found = []
  for (const candidate of candidates) {
    if (!existsSync(candidate.exe)) continue
    found.push({
      id: candidate.id,
      label: candidate.label,
      path: candidate.exe,
      version: readBrowserVersion(candidate.exe),
      extensionsUrl: candidate.scheme,
      policyRoot: candidate.installRoot
    })
  }
  return found
}

// ── 插件入口 ──────────────────────────────────────────────────────────────
export function apply(ctx, config) {
  const cfg = config || {}

  // 数据目录**故意保留** `english-learning`（而不是改成新包名）：
  // 里面是用户已有的卡库、复习记录、配对令牌，改路径等于把用户数据「弄丢」；
  // 扩展侧的令牌配置也指向同一位置。目录名只是路径，与插件名解耦。
  //
  // ⚠ apply() 里**绝不碰磁盘**：激活期还不知道工作区在哪（那时通常一个会话都没有），
  // 早期版本在这里无条件 mkdirSync 一个硬编码的 `F:\deepseek-workspace`，
  // 换到没有 F: 盘的机器就 ENOENT，整个插件条目激活失败 —— 用户只看到「启动失败」。
  // 现在交给 createDataHome 惰性解析：第一次真正要用数据时才定盘。
  const say = (level, message) => {
    try {
      const logger = ctx && ctx.logger
      if (logger && typeof logger[level] === 'function') {
        logger[level](message)
        return
      }
      if (level === 'error' || level === 'warn') console.error(message)
    } catch {
      // 日志失败不影响插件
    }
  }
  const home = createDataHome({ ctx, config: cfg, log: say })

  let boundDir = ''
  let store = null
  let settings = null

  /**
   * 惰性绑定数据目录（必要时升级到后来才出现的会话工作区）。
   * @returns {{dir: string, source: string, provisional: boolean}|null} 没有可写目录时为 null
   */
  const ensureData = () => {
    const binding = home.ensure()
    if (binding && binding.dir !== boundDir) {
      boundDir = binding.dir
      store = createStore(boundDir)
      settings = createSettingsStore(boundDir)
    }
    return binding
  }

  const readSettings = () => {
    const binding = ensureData()
    return binding && settings ? settings.read() : {}
  }
  const writeSettings = (patch) => {
    const binding = ensureData()
    return binding && settings ? settings.write(patch) : {}
  }
  /** 数据目录不可用时的统一回应：让面板/扩展看到原因，而不是 500。 */
  const refuseNoStorage = (response) => {
    const snapshot = home.describe()
    sendJson(response, 503, {
      error: '找不到可写的数据目录',
      hint: '可用 patch config.dataRoot 显式指定；候选目录与失败原因见 candidates',
      candidates: snapshot.candidates
    })
  }
  const ext = resolveExtensionRoot(cfg)
  const extRoot = ext.dir
  /** 扩展产物路径；extRoot 为空时返回空串（existsSync('') 恒为 false，不会误判）。 */
  const extPath = (...parts) => (extRoot ? join(extRoot, ...parts) : '')

  ctx.inject(['webServer'], (host) => {
    host.effect(() => {
      const routes = []

      const getStats = (days = 30) => summarize({ events: store.readEvents(), cards: store.listCards(), days })

      /** 统一的请求前置检查：OPTIONS 预检 + Origin 白名单 + 令牌。 */
      const guard = (request, response, { allowOptions = true, requireToken = true } = {}) => {
        if (allowOptions && request.method === 'OPTIONS') {
          response.writeHead(204, CORS_HEADERS)
          response.end()
          return false
        }
        if (!senderAllowed(request).ok) {
          sendJson(response, 403, { error: 'cross-origin request rejected' })
          return false
        }
        // 数据目录是惰性绑定的：这里是「第一次用到数据」的入口，绑定失败要如实回 503
        if (!ensureData()) {
          refuseNoStorage(response)
          return false
        }
        if (requireToken) {
          const provided = request.headers['x-el-token']
          if (!tokenMatches(provided, store.token) && !tokenMatches(queryOf(request).get('token'), store.token)) {
            // 诊断日志：把「谁的请求、带没带头、头多长」记下来。
            // 401 是这套系统里最难猜的一类问题（面板拿不到令牌 / 扩展没重载 / 粘贴不全
            // 表现完全一样），没有这行日志只能靠猜。凭据只记长度与首尾各 2 字符。
            const raw = provided ? String(provided) : ''
            const describe = raw ? raw.length + ' 位 [..' + raw.slice(-2) + ']' : '（无 X-EL-Token 头）'
            try {
              appendFileSync(
                join(home.dir, 'access.log'),
                JSON.stringify({
                  at: Date.now(),
                  route: new URL(request.url || '/', 'http://x').pathname,
                  denied: 'invalid-token',
                  header: describe,
                  queryToken: queryOf(request).get('token') ? 'yes' : 'no',
                  origin: originOf(request) || '(none)',
                  ua: String((request.headers && request.headers['user-agent']) || '').slice(0, 90)
                }) + '\n',
                'utf8'
              )
            } catch { /* 日志失败不影响拒绝 */ }
            sendJson(response, 401, { error: '缺少或无效的配对令牌（X-EL-Token）' })
            return false
          }
        }
        return true
      }

      // ── 健康检查（唯一免鉴权，用于扩展探测宿主是否在线） ────────────────
      routes.push(host.webServer.register({
        kind: 'exact',
        path: ROUTE_PREFIX + '/health',
        handler: (request, response) => {
          if (request.method === 'OPTIONS') {
            response.writeHead(204, CORS_HEADERS)
            response.end()
            return
          }
          // 免鉴权路由没有 guard 兜底，这里自己绑定数据目录；绑定不了也要照常回 200，
          // 让扩展和面板能看到「宿主活着，但存储不可用」以及为什么。
          const binding = ensureData()
          const snapshot = home.describe()
          let cards = 0
          let seq = 0
          if (binding) {
            try { cards = store.listCards().filter((c) => !c.deleted).length } catch { /* 忽略 */ }
            try { seq = store.seq } catch { /* 忽略 */ }
          }
          sendJson(response, 200, {
            ok: true,
            plugin: name,
            version: PLUGIN_VERSION,
            authRequired: true,
            dataRoot: binding ? binding.dir : '',
            seq,
            cards,
            storage: {
              available: !!binding,
              source: snapshot.source,
              provisional: snapshot.provisional,
              userData: snapshot.userData,
              candidates: snapshot.candidates,
              rebinds: snapshot.rebinds
            },
            chrome: detectBrowsers(),
            extension: {
              id: resolveExtensionId(cfg),
              dir: extRoot,
              distDir: extPath('dist'),
              source: ext.source,
              built: existsSync(extPath('dist', 'manifest.json'))
            }
          })
        }
      }))

      // ── 配对校验 ────────────────────────────────────────────────────────
      routes.push(host.webServer.register({
        kind: 'exact',
        path: ROUTE_PREFIX + '/pair',
        handler: (request, response) => {
          if (!guard(request, response)) return
          sendJson(response, 200, { ok: true, plugin: name, version: PLUGIN_VERSION, dataRoot: home.dir, seq: store.seq, serverTime: Date.now() })
        }
      }))

      // ── 自检：一次性给出「令牌对不对 / 模型可不可用 / 卡库多大」──────────
      // 扩展的「测试连接」必须打这个端点，而不是免鉴权的 /health ——
      // 否则令牌填错也会显示「已连接」（真踩过这个假阳性）。
      routes.push(host.webServer.register({
        kind: 'exact',
        path: ROUTE_PREFIX + '/selfcheck',
        handler: (request, response) => {
          if (!guard(request, response)) return
          const started = Date.now()
          let cards = 0
          let storeError = ''
          try {
            cards = store.listCards().filter((c) => !c.deleted).length
          } catch (e) {
            storeError = String((e && e.message) || e)
          }
          const llm = (() => {
            try {
              const service = ctx.get('llm')
              if (!service || typeof service.stream !== 'function') return { available: false, reason: '宿主 llm 服务不可用' }
              let provider = null
              let model = null
              try {
                const adm = ctx.get('agentDefaultModel')
                const sel = adm && typeof adm.currentSelection === 'function' ? adm.currentSelection() : null
                if (sel) {
                  provider = sel.provider || null
                  model = sel.model || null
                }
              } catch { /* 用适配器默认 */ }
              return { available: true, provider, model }
            } catch (e) {
              return { available: false, reason: String((e && e.message) || e) }
            }
          })()
          sendJson(response, 200, {
            ok: true,
            plugin: name,
            version: PLUGIN_VERSION,
            auth: 'ok',
            stores: {
              cards,
              seq: store.seq,
              events: (() => {
                try {
                  return store.readEvents().length
                } catch {
                  return -1
                }
              })(),
              error: storeError
            },
            llm,
            extension: {
              id: resolveExtensionId(cfg),
              built: existsSync(extPath('dist', 'manifest.json')),
              distDir: extPath('dist')
            },
            dataRoot: home.dir,
            elapsedMs: Date.now() - started,
            serverTime: Date.now()
          })
        }
      }))

      // ── 令牌（仅本机 GUI 可读；扩展读取被明确拒绝） ─────────────────────
      routes.push(host.webServer.register({
        kind: 'exact',
        path: ROUTE_PREFIX + '/token',
        handler: (request, response) => {
          if (request.method === 'OPTIONS') {
            response.writeHead(204, CORS_HEADERS)
            response.end()
            return
          }
          // 这一条比其它路由更严：**扩展不得通过 HTTP 读令牌**（它本来就该由用户粘贴）。
          if (!ensureData()) {
            refuseNoStorage(response)
            return
          }
          const sender = senderAllowed(request)
          if (!sender.ok) {
            try {
              appendFileSync(
                join(home.dir, 'access.log'),
                JSON.stringify({ at: Date.now(), route: '/token', denied: sender.reason, origin: originOf(request) || '(none)', ua: String((request.headers && request.headers['user-agent']) || '').slice(0, 120) }) + '\n',
                'utf8'
              )
            } catch { /* 日志失败不影响拒绝 */ }
            sendJson(response, 403, { error: sender.reason })
            return
          }
          if (sender.note === 'extension') {
            try {
              appendFileSync(
                join(home.dir, 'access.log'),
                JSON.stringify({ at: Date.now(), route: '/token', denied: 'extension-must-not-read-token', origin: originOf(request) }) + '\n',
                'utf8'
              )
            } catch { /* 忽略 */ }
            sendJson(response, 403, { error: '扩展不应通过 HTTP 读取令牌' })
            return
          }
          const rotate = queryOf(request).get('rotate') === '1'
          if (rotate) {
            store.rotateToken()
            try {
              appendFileSync(join(home.dir, 'access.log'), JSON.stringify({ at: Date.now(), route: '/token', rotated: true }) + '\n', 'utf8')
            } catch { /* 忽略 */ }
          }
          if (sender.note) {
            try {
              appendFileSync(join(home.dir, 'access.log'), JSON.stringify({ at: Date.now(), route: '/token', ok: sender.note }) + '\n', 'utf8')
            } catch { /* 忽略 */ }
          }
          sendJson(response, 200, { ok: true, token: store.token, rotated: rotate, dataRoot: home.dir })
        }
      }))

      // ── 同步 ────────────────────────────────────────────────────────────
      routes.push(host.webServer.register({
        kind: 'exact',
        path: ROUTE_PREFIX + '/sync',
        handler: async (request, response) => {
          if (!guard(request, response)) return
          if (request.method !== 'POST') {
            sendJson(response, 405, { error: 'method not allowed' })
            return
          }
          let body
          try {
            body = await readJsonBody(request)
          } catch (e) {
            sendJson(response, 400, { error: 'invalid json body: ' + String(e.message || e) })
            return
          }

          const pushCards = (body.push && Array.isArray(body.push.cards) ? body.push.cards : []).slice(0, 500)
          const pushEvents = (body.push && Array.isArray(body.push.events) ? body.push.events : []).slice(0, 1000)
          const since = Math.max(0, Number(body.since) || 0)
          const staleIds = []
          const staleCards = {} // id → 服务端权威版本（客户端必须以它为准）
          const accepted = [] // 本轮被接受的卡（含服务端 _rev），回写给客户端
          let applied = 0

          for (const incoming of pushCards) {
            if (!incoming || !incoming.id) continue
            let outcome
            try {
              outcome = store.putCard(incoming)
            } catch (e) {
              outcome = { status: 'invalid' }
              console.error('[english-learning] putCard 失败', e)
            }
            if (outcome.status === 'applied') {
              applied++
              accepted.push(outcome.card)
            } else if (outcome.status === 'stale') {
              staleIds.push(incoming.id)
              // 必须把服务端版本一起回传：客户端本地那份是旧数据，
              // 而它不在本次 changes 里（服务端这轮没提交，seq 没动）。
              if (outcome.card) staleCards[incoming.id] = outcome.card
            }
          }

          const eventsAccepted = store.appendEvents(pushEvents)
          // 只有真的有写入才推进 seq —— 空同步不该让游标空转。
          const wrote = applied > 0 || eventsAccepted > 0
          const seq = wrote ? store.commit() : store.seq

          // 变更集合必须在 commit 之后取：此时本请求写过的记录 seq 已 = 新的 seq > since
          const changes = store.changesSince(since)
          // 本轮被接受的卡也要回写（客户端需要服务端权威的 _rev/updatedAt）
          for (const card of accepted) {
            if (!changes.some((c) => c.id === card.id)) changes.push(card)
          }
          await store.flush()

          sendJson(response, 200, {
            seq,
            applied,
            acceptedRev: Object.fromEntries(accepted.map((c) => [c.id, c._rev])),
            staleIds,
            staleCards,
            changes,
            deleted: changes.filter((c) => c.deleted).map((c) => c.id),
            eventsAccepted,
            serverTime: Date.now()
          })
        }
      }))

      // ── 统计 ────────────────────────────────────────────────────────────
      routes.push(host.webServer.register({
        kind: 'exact',
        path: ROUTE_PREFIX + '/stats',
        handler: (request, response) => {
          if (!guard(request, response)) return
          const days = Math.max(1, Math.min(365, Number(queryOf(request).get('days')) || 30))
          sendJson(response, 200, { ok: true, stats: getStats(days) })
        }
      }))

      // ── 卡列表 / 单卡（面板与扩展都能用） ───────────────────────────────
      routes.push(host.webServer.register({
        kind: 'exact',
        path: ROUTE_PREFIX + '/cards',
        handler: (request, response) => {
          if (!guard(request, response)) return
          const q = String(queryOf(request).get('query') || '').trim().toLowerCase()
          let cards = store.listCards().filter((c) => !c.deleted)
          if (q) {
            cards = cards.filter(
              (c) =>
                String(c.text || '').toLowerCase().includes(q) ||
                (c.defs || []).some((d) => String(d.zh || '').toLowerCase().includes(q) || String(d.en || '').toLowerCase().includes(q)) ||
                (c.tags || []).some((t) => String(t).toLowerCase().includes(q))
            )
          }
          const state_filter = String(queryOf(request).get('state') || '')
          if (state_filter) cards = cards.filter((c) => c.srs && c.srs.state === state_filter)
          const tag = String(queryOf(request).get('tag') || '')
          if (tag) cards = cards.filter((c) => (c.tags || []).includes(tag))
          const dueOnly = queryOf(request).get('due') === '1'
          if (dueOnly) cards = cards.filter((c) => c.srs && c.srs.state !== 'new' && c.srs.due <= Date.now())
          cards.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
          const total = cards.length
          const limit = Math.max(1, Math.min(1000, Number(queryOf(request).get('limit')) || 200))
          sendJson(response, 200, { ok: true, total, cards: cards.slice(0, limit) })
        }
      }))

      routes.push(host.webServer.register({
        kind: 'exact',
        path: ROUTE_PREFIX + '/card',
        handler: async (request, response) => {
          if (!guard(request, response)) return
          if (request.method === 'GET') {
            const id = String(queryOf(request).get('id') || '')
            const card = store.getCard(id)
            if (!card) {
              sendJson(response, 404, { error: '卡不存在: ' + id })
              return
            }
            sendJson(response, 200, { ok: true, card })
            return
          }
          if (request.method !== 'POST') {
            sendJson(response, 405, { error: 'method not allowed' })
            return
          }
          let body
          try {
            body = await readJsonBody(request)
          } catch (e) {
            sendJson(response, 400, { error: 'invalid json body' })
            return
          }
          if (body.action === 'delete') {
            const card = store.getCard(String(body.id || ''))
            if (!card) {
              sendJson(response, 404, { error: '卡不存在' })
              return
            }
            store.putCard(Object.assign({}, card, { deleted: true, updatedAt: Date.now() }), { force: true })
            await store.flush()
            sendJson(response, 200, { ok: true, seq: store.commit() })
            return
          }
          if (body.action === 'patch') {
            const card = store.getCard(String(body.id || ''))
            if (!card) {
              sendJson(response, 404, { error: '卡不存在' })
              return
            }
            const next = Object.assign({}, card, body.patch || {}, { updatedAt: Date.now() })
            store.putCard(next, { force: true })
            await store.flush()
            sendJson(response, 200, { ok: true, card: next, seq: store.commit() })
            return
          }
          // 默认：upsert
          let card = body.card
          const created = !card || !card.id
          if (created) {
            sendJson(response, 400, { error: 'card.id 必填' })
            return
          }
          card = Object.assign({}, card, { updatedAt: Date.now() })
          store.putCard(card, { force: true })
          await store.flush()
          sendJson(response, 200, { ok: true, card, seq: store.commit() })
        }
      }))

      // ── 语境释义 / 整句翻译（LLM） ──────────────────────────────────────
      const lookupCache = new Map()
      routes.push(host.webServer.register({
        kind: 'exact',
        path: ROUTE_PREFIX + '/lookup',
        handler: async (request, response) => {
          if (!guard(request, response)) return
          if (request.method !== 'POST') {
            sendJson(response, 405, { error: 'method not allowed' })
            return
          }
          let body
          try {
            body = await readJsonBody(request)
          } catch {
            sendJson(response, 400, { error: 'invalid json body' })
            return
          }
          const word = String(body.word || '').trim()
          const sentence = String(body.sentence || '').trim()
          if (!word) {
            sendJson(response, 400, { error: 'word 必填' })
            return
          }
          const cacheKey = SHA(word.toLowerCase() + '|' + sentence.slice(0, 120))
          if (lookupCache.has(cacheKey)) {
            sendJson(response, 200, Object.assign({ ok: true, cached: true }, lookupCache.get(cacheKey)))
            return
          }
          try {
            const result = await lookupWithLlm(ctx, { word, sentence, kind: body.kind })
            if (lookupCache.size > 2000) lookupCache.clear()
            lookupCache.set(cacheKey, result)
            sendJson(response, 200, Object.assign({ cached: false }, result))
          } catch (e) {
            const code = e && e.code
            sendJson(response, code === 'E_NO_LLM' ? 503 : 500, { ok: false, error: String((e && e.message) || e), code: code || 'E_LLM' })
          }
        }
      }))

      // ── AI 补卡（任务制，可轮询） ──────────────────────────────────────
      const enrichJobs = new Map()
      routes.push(host.webServer.register({
        kind: 'exact',
        path: ROUTE_PREFIX + '/enrich',
        handler: async (request, response) => {
          if (!guard(request, response)) return
          if (request.method === 'GET') {
            const jobId = String(queryOf(request).get('jobId') || '')
            const job = enrichJobs.get(jobId)
            if (!job) {
              sendJson(response, 404, { error: '任务不存在: ' + jobId })
              return
            }
            sendJson(response, 200, { ok: true, job: { jobId, status: job.status, done: job.done, total: job.total, error: job.error, failed: job.failed } })
            return
          }
          if (request.method !== 'POST') {
            sendJson(response, 405, { error: 'method not allowed' })
            return
          }
          let body = {}
          try {
            body = await readJsonBody(request)
          } catch { /* 允许空体 */ }

          const limit = Math.max(1, Math.min(200, Number(body.limit) || 20))
          let targets
          if (Array.isArray(body.ids) && body.ids.length) {
            targets = body.ids.map((id) => store.getCard(id)).filter(Boolean)
          } else {
            targets = store
              .listCards()
              .filter((c) => !c.deleted && c.kind === 'word' && (!c.ai || !c.ai.enrichedAt))
              .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
              .slice(0, limit)
          }
          if (!targets.length) {
            sendJson(response, 200, { ok: true, jobId: '', status: 'done', total: 0, message: '没有需要补卡的词' })
            return
          }

          const jobId = 'job-' + Date.now().toString(36)
          const job = { status: 'running', done: 0, total: targets.length, error: '', failed: [] }
          enrichJobs.set(jobId, job)

          ;(async () => {
            for (const card of targets) {
              try {
                const ai = await enrichWithLlm(ctx, card)
                const next = Object.assign({}, card, {
                  ai,
                  examples: (card.examples || []).concat(ai.examples || []).slice(0, 6),
                  defs: (card.defs && card.defs.length ? card.defs : ai.extraDefs || []),
                  updatedAt: Date.now()
                })
                store.putCard(next, { force: true })
                store.commit()
                job.done++
              } catch (e) {
                job.failed.push({ id: card.id, error: String((e && e.message) || e) })
              }
            }
            job.status = job.failed.length && job.done === 0 ? 'failed' : 'done'
            if (job.failed.length) job.error = job.failed[0].error
            await store.flush()
          })()

          sendJson(response, 200, { ok: true, jobId, status: 'running', total: targets.length })
        }
      }))

      // ── 导入（词表批量建卡） ────────────────────────────────────────────
      routes.push(host.webServer.register({
        kind: 'exact',
        path: ROUTE_PREFIX + '/import',
        handler: async (request, response) => {
          if (!guard(request, response)) return
          if (request.method !== 'POST') {
            sendJson(response, 405, { error: 'method not allowed' })
            return
          }
          let body
          try {
            body = await readJsonBody(request)
          } catch {
            sendJson(response, 400, { error: 'invalid json body' })
            return
          }
          const entries = Array.isArray(body.words) ? body.words : []
          const now = Date.now()
          let created = 0
          for (const raw of entries) {
            const word = typeof raw === 'string' ? raw : raw && raw.word
            const norm = String(word || '').trim().toLowerCase().replace(/^[^a-z]+|[^a-z'’-]+$/g, '')
            if (!norm) continue
            const id = 'w:' + norm
            if (store.getCard(id)) continue
            store.putCard(
              {
                id,
                kind: 'word',
                text: norm,
                lemma: norm,
                pos: (typeof raw === 'object' && raw.pos) || '',
                phonetic: (typeof raw === 'object' && raw.phonetic) || { us: '', uk: '', audio: {} },
                defs: (typeof raw === 'object' && raw.defs) || (typeof raw === 'object' && raw.zh ? [{ pos: raw.pos || '', zh: raw.zh, en: '' }] : []),
                examples: [],
                translation: '',
                context: {},
                tags: (typeof raw === 'object' && raw.tags) || body.tags || [],
                source: body.source || 'dsh',
                srs: { state: 'new', due: now, interval: 0, ease: 2.5, reps: 0, lapses: 0, step: 0, streak: 0, lastGrade: null, lastReviewAt: null },
                createdAt: now,
                updatedAt: now,
                deleted: false,
                _rev: 0
              },
              { force: true }
            )
            created++
          }
          await store.flush()
          if (created) store.commit()
          sendJson(response, 200, { ok: true, created, total: store.listCards().filter((c) => !c.deleted).length })
        }
      }))

      // ── 扩展安装包 ──────────────────────────────────────────────────────
      const serveExtensionFile = (relativePath, contentType) => (request, response) => {
        if (request.method === 'OPTIONS') {
          response.writeHead(204, CORS_HEADERS)
          response.end()
          return
        }
        const file = extPath(relativePath)
        if (!file || !existsSync(file)) {
          sendJson(response, 404, {
            error: extRoot
              ? '文件不存在，请先运行：node tools/build-extension.mjs --zip --crx'
              : '本机没有扩展源码目录（插件是从插件市场安装的，包内不含 extension/）',
            extensionSource: ext.source
          })
          return
        }
        sendBytes(response, 200, readFileSync(file), contentType)
      }

      routes.push(host.webServer.register({ kind: 'exact', path: ROUTE_PREFIX + '/extension/zip', handler: serveExtensionFile(join('dist', 'english-learning.zip'), 'application/zip') }))
      routes.push(host.webServer.register({ kind: 'exact', path: ROUTE_PREFIX + '/extension/crx', handler: serveExtensionFile(join('dist', 'english-learning.crx3'), 'application/x-chrome-extension') }))
      routes.push(host.webServer.register({ kind: 'exact', path: ROUTE_PREFIX + '/extension/update.xml', handler: serveExtensionFile(join('dist', 'update.xml'), 'application/xml') }))

      // ── 安装引导信息（面板用） ──────────────────────────────────────────
      routes.push(host.webServer.register({
        kind: 'exact',
        path: ROUTE_PREFIX + '/install-info',
        handler: (request, response) => {
          if (!guard(request, response)) return
          const extensionId = resolveExtensionId(cfg)
          const browsers = detectBrowsers()
          // 面板会把 dirs 里的路径做成「复制」按钮：目录不存在时给空串，
          // 而不是把 node_modules/extension 这种假路径交到用户手里。
          const dirs = extRoot
            ? { extension: extRoot, dist: extPath('dist'), tools: TOOLS_DIR, data: home.dir }
            : { extension: '', dist: '', tools: '', data: home.dir }
          sendJson(response, 200, {
            ok: true,
            extensionId,
            extensionSource: ext.source,
            extensionDirAvailable: !!extRoot,
            dirs,
            files: {
              zip: existsSync(extPath('dist', 'english-learning.zip')),
              crx: existsSync(extPath('dist', 'english-learning.crx3')),
              updateXml: existsSync(extPath('dist', 'update.xml'))
            },
            browsers,
            steps: [
              '① 打开 ' + (browsers[0] ? browsers[0].extensionsUrl : 'chrome://extensions'),
              '② 右上角打开「开发者模式」',
              extRoot
                ? '③ 点「加载已解压的扩展程序」→ 选择 ' + extPath('dist')
                : '③ 本机没有扩展产物：本插件是从插件市场安装的，npm 包内不含 extension/。请到项目仓库 README 的「安装」一节取 extension/dist，再用「加载已解压的扩展程序」选中它',
              '④ 回到本面板复制令牌 → 粘贴到扩展的「设置 → 连接 DeepSeek Harness」',
              '⑤ 点「保存并测试」，看到「已连接」即完成双向同步'
            ]
          })
        }
      }))

      // ── 安装脚本参数（脚本本体在 tools/install-to-chrome.ps1，这里只产出运行参数） ──
      routes.push(host.webServer.register({
        kind: 'exact',
        path: ROUTE_PREFIX + '/installer.ps1',
        handler: async (request, response) => {
          if (!guard(request, response)) return
          const port = (() => {
            try {
              return new URL('http://' + hostOf(request)).port || '19387'
            } catch {
              return '19387'
            }
          })()
          let extensionId = resolveExtensionId(cfg)

          const info = installerInfo({ port, extensionId, distDir: extPath('dist'), crxName: 'english-learning.crx3' })
          if (!existsSync(info.template)) {
            sendJson(response, 404, {
              error: extRoot
                ? '安装脚本模板不存在'
                : '本机没有 tools/ 目录（插件是从插件市场安装的，包内不含 tools/），策略安装参数无法生成',
              extensionSource: ext.source
            })
            return
          }
          const paramsPath = join(home.dir, 'installer.params.json')
          try {
            writeFileSync(paramsPath, JSON.stringify(info.params, null, 2), 'utf8')
          } catch (e) {
            sendJson(response, 500, { error: '写入参数失败: ' + String(e.message || e) })
            return
          }
          sendJson(response, 200, {
            ok: true,
            script: info.template,
            params: paramsPath,
            values: info.params,
            note: '脚本只生成参数、绝不自动执行。运行前请阅读脚本头部的前置条件；不满足时脚本会打印「加载已解压」引导并退出。'
          })
        }
      }))

      // ── 扩展错误回传 ────────────────────────────────────────────────────
      routes.push(host.webServer.register({
        kind: 'exact',
        path: ROUTE_PREFIX + '/log',
        handler: async (request, response) => {
          if (!guard(request, response)) return
          if (request.method !== 'POST') {
            sendJson(response, 405, { error: 'method not allowed' })
            return
          }
          let body = {}
          try {
            body = await readJsonBody(request, 64 * 1024)
          } catch { /* 忽略 */ }
          try {
            appendFileSync(join(home.dir, 'extension.log'), JSON.stringify(Object.assign({ at: Date.now() }, body)) + '\n', 'utf8')
          } catch { /* 忽略 */ }
          sendJson(response, 200, { ok: true })
        }
      }))

      // ── 用户偏好（面板与扩展共同关心的开关，如「显示卡片时自动发音」） ──────
      //
      // 存 data/settings.json：面板重启、换页面都还在，用户不必每次重设。
      // 只接受白名单键，非法值直接忽略 —— 避免把任意字段写进配置文件。
      routes.push(host.webServer.register({
        kind: 'exact',
        path: ROUTE_PREFIX + '/settings',
        handler: async (request, response) => {
          if (!guard(request, response)) return
          if (request.method === 'GET') {
            sendJson(response, 200, { ok: true, settings: readSettings() })
            return
          }
          if (request.method !== 'POST') {
            sendJson(response, 405, { error: 'method not allowed' })
            return
          }
          let body = {}
          try {
            body = await readJsonBody(request, 16 * 1024)
          } catch {
            sendJson(response, 400, { error: '请求体不是合法 JSON' })
            return
          }
          const patch = sanitizeSettings(body && body.settings ? body.settings : body)
          if (!Object.keys(patch).length) {
            sendJson(response, 400, { error: '没有可写入的已知设置项' })
            return
          }
          const settings = writeSettings(patch)
          sendJson(response, 200, { ok: true, settings })
        }
      }))

      // ── 数据维护 ────────────────────────────────────────────────────────
      routes.push(host.webServer.register({
        kind: 'exact',
        path: ROUTE_PREFIX + '/maintenance',
        handler: async (request, response) => {
          if (!guard(request, response)) return
          const removed = store.purge(30)
          await store.flush()
          sendJson(response, 200, { ok: true, removed, dataRoot: home.dir, seq: store.seq })
        }
      }))

      // 激活期只报「打算写哪儿」，不实际建目录：真正定盘在第一次请求（那时通常已有会话）。
      const plan = home.preview()
      say('info',
        'english-learning: 已挂载 ' + routes.length + ' 个 ' + ROUTE_PREFIX + ' 路由；数据目录将于首次使用时确定' +
        (plan ? '（首选 ' + plan.dir + '，来源 ' + plan.source + '）' : '（当前没有可用候选）')
      )

      return () => {
        for (const dispose of routes.splice(0)) {
          try {
            if (typeof dispose === 'function') dispose()
          } catch { /* 忽略 */ }
        }
      }
    }, 'english-learning: http routes')
  })
}

/** 生成 Windows 策略安装脚本（含前置校验与降级引导，绝不静默改注册表）。
 *
 *  实现说明：脚本内容放在 tools/install-to-chrome.ps1 里（真实文件，可单独审阅与运行），
 *  这里只把它复制到数据目录旁的固定位置并把当前运行参数（端口/扩展目录/扩展 ID）
 *  写进一个 .params.json 供脚本读取。
 *  不用模板字符串内联生成，是因为 PowerShell 的 `${...}` / `$(...)` 会和 JS 模板
 *  字面量语法冲突（这个坑已经踩过一次）。
 */
function installerInfo({ port, extensionId, distDir, crxName }) {
  return {
    template: join(TOOLS_DIR, 'install-to-chrome.ps1'),
    params: { port, extensionId, distDir, crxName, generatedAt: Date.now() }
  }
}
