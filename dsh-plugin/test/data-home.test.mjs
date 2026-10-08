// english-learning — 工作区 / 数据目录兼容性回归
//
//   node dsh-plugin/test/data-home.test.mjs
//
// 背景（这个套件存在的理由）：插件曾把数据目录硬编码成作者本机的
// `F:\deepseek-workspace`，并在一激活就无条件 mkdirSync。换到没有 F: 盘的机器，
// 插件条目直接 ENOENT 激活失败 —— 用户只看到一句「启动失败」。
//
// 这里覆盖两件事：
//   1. 纯函数层：候选目录的排序、禁止目录、试写探测、绑定与「升级」规则；
//   2. 端到端：真实插件（apply + 真路由）在没有可用工作区线索的机器上也能激活、
//      首次请求才定盘、会话出现后自动落到真实工作区且不丢配对令牌。
//
// 所有用例都写进临时目录（dsh-plugin/test/.data-home*，已被 .gitignore 覆盖），
// 并且不依赖本机盘符。

import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { startTestHost, call } from './host-server.mjs'
import { collectCandidates, createDataHome, isDeniedRoot, isUsableWorkspace, hasUserData, probeWritable, DATA_LEAF } from '../lib/data-home.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const SANDBOX = join(HERE, '.data-home')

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

const section = (title) => console.log('\n── ' + title + ' ' + '─'.repeat(Math.max(0, 56 - title.length)))

/** 一个干净的空目录（每次用例独立，避免互相干扰）。 */
function freshDir(name) {
  const dir = join(SANDBOX, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
}

/** 只有 get() 的极简 ctx（模拟「什么服务都拿不到」的最坏情况）。 */
const bareCtx = { get: () => undefined }

/**
 * 模拟插件的一次「绑定 + createStore」：解析器只建目录，config.json 由 store 生成。
 * 升级时能否保住令牌，全靠这一步真的写过 config.json。
 */
function ensureWithStore(resolver) {
  const binding = resolver.ensure()
  if (binding) {
    const configPath = join(binding.dir, 'config.json')
    if (!existsSync(configPath)) {
      writeFileSync(configPath, JSON.stringify({ token: 'tok-' + Math.random().toString(16).slice(2).padEnd(64, '0'), createdAt: Date.now() }, null, 2), 'utf8')
    }
  }
  return binding
}

/** 模拟带会话的宿主。 */
const ctxWithSession = (getCwd) => ({ get: (key) => (key === 'agents' ? { roots: () => [{ session: { header: { cwd: getCwd() } } }] } : undefined) })

async function main() {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })

  // ── 硬编码路径的回归 ──────────────────────────────────────────────────
  section('不再依赖本机盘符')
  {
    const ws = freshDir('ws-plain')
    const list = collectCandidates(bareCtx, {}, { env: {}, cwd: ws, platform: 'win32' })
    const dirs = list.map((c) => c.dir)
    check('候选里没有 F:\\deepseek-workspace 这种硬编码工作区', !dirs.some((d) => /^f:[\\/]deepseek-workspace/i.test(d)), JSON.stringify(dirs))
    check('首个候选来自当前工作区', dirs[0] === join(ws, ...DATA_LEAF), dirs[0])
    check('末个候选是用户级兜底（保证任何机器都能激活）', list[list.length - 1].source === 'dsh-home', list[list.length - 1].source)
    check('兜底候选一定可写', probeWritable(list[list.length - 1].dir))
  }

  // ── 候选排序 ──────────────────────────────────────────────────────────
  section('候选排序与优先级')
  {
    const wsConfig = freshDir('ws-config')
    const wsEnv = freshDir('ws-env')
    const wsSession = freshDir('ws-session')
    const dataExplicit = join(freshDir('data-explicit'), 'data')

    const list = collectCandidates(ctxWithSession(() => wsSession), { dataRoot: dataExplicit, workspace: wsConfig }, { env: { DSH_WORKSPACE: wsEnv }, cwd: wsEnv, platform: 'win32' })
    const bySource = Object.fromEntries(list.map((c, i) => [c.source, i]))
    check('config.dataRoot 优先级最高', list[0].source === 'config.dataRoot', list[0].source)
    check('config.dataRoot 直接就是数据目录（不再拼 english-learning/data）', list[0].dir === resolve(dataExplicit), list[0].dir)
    check('config.dataRoot 是权威绑定（不标 provisional）', list[0].provisional === false)
    check('config.workspace 排在会话 cwd 之前', bySource['config.workspace'] < bySource['session.cwd'], JSON.stringify(list.map((c) => c.source)))
    check('env.DSH_WORKSPACE 排在会话 cwd 之前', bySource['env.DSH_WORKSPACE'] < bySource['session.cwd'])
    check('会话 cwd 是权威绑定', list.find((c) => c.source === 'session.cwd').provisional === false)
    check('会话 cwd 派生出 <工作区>/english-learning/data', list.find((c) => c.source === 'session.cwd').dir === join(wsSession, ...DATA_LEAF))
    check('去重：同一目录只出现一次', new Set(list.map((c) => c.dir.toLowerCase())).size === list.length)
  }

  // ── 禁止目录 ──────────────────────────────────────────────────────────
  section('禁止把数据写进系统 / 安装目录')
  {
    for (const bad of ['C:\\', 'C:\\Windows\\System32', 'C:\\Program Files\\DeepSeek', 'C:\\ProgramData', 'C:\\Users', 'D:\\x\\node_modules\\pkg', 'C:\\app\\app.asar\\dsh', 'C:\\Users\\me\\.dsh\\profiles\\desktop']) {
      check('拒绝 ' + bad, isDeniedRoot(bad, 'win32') === true, String(isDeniedRoot(bad, 'win32')))
    }
    check('允许普通用户目录 C:\\Users\\me\\work', isDeniedRoot('C:\\Users\\me\\work', 'win32') === false)
    check('允许 D:\\data\\wordloop', isDeniedRoot('D:\\data\\wordloop', 'win32') === false)

    const real = freshDir('ws-real')
    check('真实存在的目录可用作工作区', isUsableWorkspace(real, 'win32') === true)
    check('不存在的目录不能当工作区', isUsableWorkspace(join(SANDBOX, 'nope-does-not-exist'), 'win32') === false)
    const filePath = join(real, 'a-file.txt')
    writeFileSync(filePath, 'x', 'utf8')
    check('文件不能当工作区', isUsableWorkspace(filePath, 'win32') === false)
    check('盘符根不能当工作区', isUsableWorkspace('C:\\', 'win32') === false)
  }

  // ── 复现原始故障：没有 F: 盘的机器 ────────────────────────────────────
  section('复现公司机器：宿主工作区是 F: 盘、但本机没有 F:')
  {
    const home = freshDir('dsh-home')
    const resolver = createDataHome({
      ctx: bareCtx,
      config: {},
      env: { DSH_HOME: home },
      cwd: 'F:\\deepseek-workspace',
      platform: 'win32'
    })
    let binding = null
    let threw = ''
    try {
      binding = resolver.ensure()
    } catch (e) {
      threw = String((e && e.message) || e)
    }
    check('解析不再抛异常（旧实现在这里 ENOENT）', threw === '', threw)
    check('拿到可用数据目录', !!binding && !!binding.dir, JSON.stringify(binding))
    check('没有落到 F: 盘', !!binding && !/^f:/i.test(binding.dir), binding && binding.dir)
    check('落到用户级兜底目录', !!binding && binding.dir.startsWith(home), binding && binding.dir)
    check('兜底来源标记为 dsh-home', !!binding && binding.source === 'dsh-home', binding && binding.source)
    check('目录真的建出来了', !!binding && existsSync(binding.dir))
  }

  // ── 升级：会话出现后挪到真实工作区 ────────────────────────────────────
  section('暂定绑定 → 会话出现后升级（并保住配对令牌）')
  {
    const home = freshDir('dsh-home-upgrade')
    const wsGuess = freshDir('ws-guess')
    const wsReal = freshDir('ws-real-session')
    let sessionCwd = ''
    const ctx = {
      get(key) {
        if (key === 'agents') return { roots: () => (sessionCwd ? [{ session: { header: { cwd: sessionCwd } } }] : []) }
        if (key === 'sandboxPolicy') return { workspaceRoot: wsGuess }
        return undefined
      }
    }
    const resolver = createDataHome({ ctx, config: {}, env: { DSH_HOME: home }, cwd: wsGuess, platform: 'win32' })

    const first = ensureWithStore(resolver)
    check('无会话时先用宿主兜底根（标为暂定）', !!first && first.dir === join(wsGuess, ...DATA_LEAF), first && first.dir)
    check('暂定绑定被标记', !!first && first.provisional === true)
    const tokenBefore = JSON.parse(readFileSync(join(first.dir, 'config.json'), 'utf8')).token
    check('令牌已生成（模拟插件 createStore）', typeof tokenBefore === 'string' && tokenBefore.length >= 32)

    sessionCwd = wsReal
    const second = ensureWithStore(resolver)
    check('会话出现后升级到真实工作区', !!second && second.dir === join(wsReal, ...DATA_LEAF), second && second.dir)
    check('升级后不再是暂定', !!second && second.provisional === false)
    const carried = JSON.parse(readFileSync(join(second.dir, 'config.json'), 'utf8'))
    check('配对令牌被带到新目录（用户不必重新配对）', carried.token === tokenBefore)
    check('旧目录里没有留下学习数据', hasUserData(first.dir) === false)
    check('迁移被记进诊断快照', resolver.describe().rebinds.length === 1, JSON.stringify(resolver.describe().rebinds))

    // 一旦写过学习数据，就不再搬 —— 否则会把卡库拆成两份
    mkdirSync(join(second.dir, 'cards'), { recursive: true })
    writeFileSync(join(second.dir, 'cards', 'w@test.json'), JSON.stringify({ id: 'w:test', deleted: false }), 'utf8')
    check('识别出已存在学习数据', hasUserData(second.dir) === true)
    sessionCwd = freshDir('ws-third')
    const third = resolver.ensure()
    check('有数据后不再迁移', third.dir === second.dir, third.dir)
    check('有数据后连暂定标记也清掉', third.provisional === false)
  }

  // ── 权威绑定不会被抢走 ────────────────────────────────────────────────
  section('显式配置优先，永不被会话 cwd 抢走')
  {
    const pinned = join(freshDir('pinned'), 'data')
    const wsSession = freshDir('ws-session-2')
    const resolver = createDataHome({
      ctx: ctxWithSession(() => wsSession),
      config: { dataRoot: pinned },
      env: {},
      cwd: wsSession,
      platform: 'win32'
    })
    const binding = resolver.ensure()
    check('绑定到显式 dataRoot', binding.dir === resolve(pinned), binding.dir)
    check('权威绑定不可再变', binding.provisional === false)
    check('会话 cwd 不参与（配置优先）', resolver.describe().candidates.length === 1, JSON.stringify(resolver.describe().candidates))
  }

  // ── 端到端：真实插件激活 + 首次请求定盘 ──────────────────────────────
  section('端到端：插件激活不再碰磁盘')
  {
    const ws = freshDir('ws-e2e')
    const previous = process.env.DSH_WORKSPACE
    process.env.DSH_WORKSPACE = ws
    let host = null
    try {
      host = await startTestHost({ pluginConfig: {} }) // 不传 dataRoot：完全交给插件解析
      check('apply() 没有抛异常（旧实现在这里激活失败）', !!host)
      check('/health 可用', !!host.health && host.health.ok === true, JSON.stringify(host.health && host.health.ok))
      check('数据目录落在 DSH_WORKSPACE 工作区里', host.dataRoot === join(ws, ...DATA_LEAF), host.dataRoot)
      check('数据目录不是硬编码的 F: 盘', !/^f:/i.test(host.dataRoot))
      check('health 报告存储可用', !!host.health.storage && host.health.storage.available === true)
      check('health 报告数据目录来源', !!host.health.storage && host.health.storage.source === 'env.DSH_WORKSPACE', host.health.storage && host.health.storage.source)
      check('health 带上候选诊断', Array.isArray(host.health.storage.candidates) && host.health.storage.candidates.length > 0)
      check('config.json 已落盘（首次请求触发绑定）', existsSync(join(host.dataRoot, 'config.json')))

      const selfcheck = await call(host.base + '/selfcheck', { token: host.token })
      check('/selfcheck 带令牌可用（令牌在首次请求后才存在）', selfcheck.status === 200, 'status=' + selfcheck.status)
      check('/selfcheck 报出同一个数据目录', !!selfcheck.json && selfcheck.json.dataRoot === host.dataRoot, selfcheck.json && selfcheck.json.dataRoot)

      const install = await call(host.base + '/install-info', { token: host.token })
      check('/install-info 的数据目录与 health 一致', install.status === 200 && install.json.dirs.data === host.dataRoot, install.status + ' ' + JSON.stringify(install.json && install.json.dirs))
      check('/install-info 声明扩展产物来源', !!install.json && typeof install.json.extensionSource === 'string', install.json && install.json.extensionSource)
      check('/install-info 的步骤数量完整', !!install.json && install.json.steps.length === 5)
    } finally {
      if (host) await host.close()
      if (previous === undefined) delete process.env.DSH_WORKSPACE
      else process.env.DSH_WORKSPACE = previous
    }
  }

  // ── 端到端：会话出现后自动升级 ────────────────────────────────────────
  section('端到端：会话出现后自动落到真实工作区')
  {
    const wsGuess = freshDir('ws-e2e-guess')
    const wsReal = freshDir('ws-e2e-real')
    let sessionCwd = ''
    const host = await startTestHost({
      pluginConfig: {},
      agents: { roots: () => (sessionCwd ? [{ session: { header: { cwd: sessionCwd } } }] : []) },
      sandboxPolicy: { workspaceRoot: wsGuess }
    })
    try {
      check('先落在宿主兜底根', host.dataRoot === join(wsGuess, ...DATA_LEAF), host.dataRoot)
      check('宿主兜底根标记为暂定', host.health.storage.provisional === true)
      const tokenBefore = host.token

      sessionCwd = wsReal // 用户打开会话 → 真实工作区出现
      const after = await call(host.base + '/health')
      check('下一次请求升级到真实工作区', after.json.dataRoot === join(wsReal, ...DATA_LEAF), after.json.dataRoot)
      check('升级后不再暂定', after.json.storage.provisional === false)
      check('升级后令牌不变（配对不失效）', JSON.parse(readFileSync(join(after.json.dataRoot, 'config.json'), 'utf8')).token === tokenBefore)
      check('旧目录没有留下学习数据', hasUserData(host.dataRoot) === false)
    } finally {
      await host.close()
    }
  }

  // ── 激活期绝不因为路径/服务问题失败 ──────────────────────────────────
  section('激活期（apply）本身绝不抛异常')
  {
    const mod = await import(pathToFileURL(join(HERE, '..', 'lib', 'index.js')).href + '?t=' + Date.now())

    // ① 服务全无：真实 DSH 里 bundle 加载早于任何会话，这正是原 bug 的场景
    let threw = ''
    try {
      mod.apply({ get: () => undefined, inject: () => {}, logger: { info() {}, warn() {}, error() {} } }, {})
    } catch (e) {
      threw = String((e && e.message) || e)
    }
    check('没有 agents / sandboxPolicy 服务时激活不报错', threw === '', threw)

    // ② 服务存在但 API 抛异常（版本不兼容）：也必须只是退回其它候选
    threw = ''
    try {
      mod.apply(
        {
          get(key) {
            if (key === 'agents') return { roots() { throw new Error('API 变了') } }
            if (key === 'sandboxPolicy') return { get workspaceRoot() { throw new Error('API 变了') } }
            if (key === 'workspaceRegistry') return { list() { throw new Error('API 变了') } }
            return undefined
          },
          inject: () => {},
          logger: { info() {}, warn() {}, error() {} }
        },
        {}
      )
    } catch (e) {
      threw = String((e && e.message) || e)
    }
    check('宿主服务 API 抛异常时激活仍不报错', threw === '', threw)
  }

  rmSync(SANDBOX, { recursive: true, force: true })

  console.log('')
  console.log('工作区兼容性测试：' + passed + ' 通过 / ' + failures.length + ' 失败')
  if (failures.length) {
    console.log('失败项：')
    for (const f of failures) console.log('  ✗ ' + f)
    process.exit(1)
  }
  console.log('全部通过 ✓')
}

main().catch((e) => {
  console.error('测试运行异常：', e)
  try { console.log('临时目录：' + SANDBOX + '（已保留，便于排查）') } catch { /* 忽略 */ }
  process.exit(1)
})
