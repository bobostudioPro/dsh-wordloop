// english-learning — 测试用宿主（把真实插件路由挂到本地 http 服务器）
//
// 复用真实 `dsh-plugin/lib/index.js`，只用 mock ctx 提供 webServer / llm / agents，
// 所以测的是**真的路由与存储逻辑**，而不是另一套实现。
//
// 两个测试会用它：
//   dsh-plugin/test/smoke.mjs        宿主端点逐项断言
//   extension/test/sync.test.mjs     扩展侧 sync.js 的协议往返

import http from 'node:http'
import { mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const PROJECT_ROOT = resolve(HERE, '..', '..')
const PLUGIN_ENTRY = join(PROJECT_ROOT, 'dsh-plugin', 'lib', 'index.js')

/** mock 的 llm 服务：按 prompt 关键字返回可预测的假结果。 */
function makeLlm({ failJsonOnce = false } = {}) {
  let jsonAttempts = 0
  return {
    stream(options) {
      const userText = String(
        (options.messages && options.messages[0] && options.messages[0].content && options.messages[0].content[0] && options.messages[0].content[0].text) || ''
      )
      // 注意：分支标记可能落在 system 里（补卡）也可能落在 user 里（查词），两处都要看
      const prompt = String(options.system || '') + '\n' + userText
      return (async function* () {
        if (/翻译成自然、准确的中文/.test(prompt)) {
          yield { type: 'text-delta', text: '这是一个测试译文。' }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (failJsonOnce && jsonAttempts === 0) {
          jsonAttempts++
          yield { type: 'text-delta', text: '抱歉，我无法按要求输出。' }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (/词典级信息/.test(prompt)) {
          yield { type: 'text-delta', text: '```json\n{"lemma":"resilient","pos":"adj.","phonetic":{"us":"rɪˈzɪliənt","uk":""},"defs":[{"pos":"adj.","zh":"有弹性的；能恢复的","en":"able to recover quickly"}],"examples":[{"en":"She is resilient.","zh":"她很有韧性。"}]}\n```' }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (/教学卡片设计师/.test(prompt)) {
          yield { type: 'text-delta', text: '{"cloze":"She is ____ in the face of failure.","distractors":["脆弱的","固执的","慷慨的"],"defs":[{"pos":"adj.","zh":"有韧性的","en":"resilient"}],"examples":[{"en":"A resilient system recovers fast.","zh":"有韧性的系统恢复得快。"}]}' }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        yield { type: 'text-delta', text: '{}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    }
  }
}

/**
 * 启动测试宿主。
 * @param {object} [options]
 * @param {object} [options.llm]   自定义 llm stub
 * @param {boolean} [options.noLlm] 不注册 llm（测 503 分支）
 * @param {string} [options.dataRoot] 显式数据目录；传 null 则让插件自己解析（测工作区兼容）
 * @param {object} [options.agents] 覆盖 agents 服务（如注入会话 cwd）
 * @param {object} [options.sandboxPolicy] 覆盖 sandboxPolicy 服务（workspaceRoot）
 */
export async function startTestHost(options = {}) {
  const explicitDataRoot = options.dataRoot === undefined ? join(PROJECT_ROOT, 'dsh-plugin', 'test', '.data') : options.dataRoot
  if (explicitDataRoot) {
    rmSync(explicitDataRoot, { recursive: true, force: true })
    mkdirSync(explicitDataRoot, { recursive: true })
  }

  const routes = new Map() // key: path → handler
  const disposers = []

  const webServer = {
    register(route) {
      if (routes.has(route.path)) throw new Error('重复路由: ' + route.path)
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    }
  }

  const services = { webServer, agents: options.agents || { roots: () => [] } }
  if (options.sandboxPolicy) services.sandboxPolicy = options.sandboxPolicy
  if (!options.noLlm) services.llm = options.llm || makeLlm(options)

  const ctx = {
    _services: services,
    get(key) {
      return this._services[key]
    },
    inject(names, fn) {
      // 真实 Cordis 的 inject 回调收到的是「选中了这些服务的子作用域」，
      // 因此除了服务本身，还要带上 effect / logger 等上下文成员。
      const picked = {
        effect(fn2) {
          const disposer = fn2()
          if (typeof disposer === 'function') disposers.push(disposer)
        },
        logger: ctx.logger,
        get: (key) => ctx.get(key)
      }
      for (const key of names) picked[key] = this._services[key]
      return fn(picked)
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} }
  }

  const mod = await import(pathToFileURL(PLUGIN_ENTRY).href + '?t=' + Date.now())
  // 插件的数据目录是**惰性绑定**的（apply 不碰磁盘），所以这里要么给显式 dataRoot，
  // 要么完全交给插件解析 —— 两者都由 pluginConfig 决定。
  mod.apply(ctx, options.pluginConfig || { dataRoot: explicitDataRoot, extensionDir: join(PROJECT_ROOT, 'extension') })

  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url || '/', 'http://localhost').pathname
    const route = routes.get(pathname)
    if (!route) {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 'no route: ' + pathname }))
      return
    }
    Promise.resolve(route.handler(request, response)).catch((e) => {
      if (!response.headersSent) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: String((e && e.message) || e) }))
      }
    })
  })

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const port = server.address().port
  const base = 'http://127.0.0.1:' + port + '/english-l'

  // 第一次请求 = 触发惰性绑定。绑定后数据目录才是确定的，令牌也才存在，
  // 所以这里先探一次 /health 再把它读出来（令牌由插件自己生成并落在 config.json）。
  let health = null
  try {
    const res = await fetch(base + '/health')
    health = await res.json()
  } catch { /* 探不到就让 token 为空，测试自己会失败在更有意义的地方 */ }
  const resolvedDataRoot = (health && health.dataRoot) || explicitDataRoot || ''
  const configPath = resolvedDataRoot ? join(resolvedDataRoot, 'config.json') : ''
  const token = configPath && existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')).token : ''

  return {
    base,
    port,
    token,
    dataRoot: resolvedDataRoot,
    health,
    routes,
    ctx,
    async close() {
      for (const dispose of disposers.splice(0)) {
        try { dispose() } catch { /* 忽略 */ }
      }
      await new Promise((r) => server.close(r))
    }
  }
}

/**
 * 简单请求助手。
 * @param {string} url
 * @param {object} [options] { method, body, token, origin, raw }
 */
export async function call(url, options = {}) {
  const headers = {}
  if (options.token !== undefined) headers['x-el-token'] = options.token
  if (options.origin !== undefined) headers.origin = options.origin
  if (options.body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(url, {
    method: options.method || (options.body === undefined ? 'GET' : 'POST'),
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  })
  const text = await res.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { /* 非 JSON */ }
  return { status: res.status, headers: res.headers, json, text, bytes: Buffer.from(text, 'binary') }
}
