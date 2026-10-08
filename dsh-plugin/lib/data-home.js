// english-learning — 数据目录（dataRoot）解析与惰性绑定
//
// 为什么单独一个模块：插件激活（apply）时**可能还没有任何会话**，而「工作区在哪」
// 这个问题只有在有会话时才答得准。旧实现把答案写死成作者本机的
// `F:\deepseek-workspace`，并在 apply() 里无条件 mkdirSync —— 换到没装 F: 盘的机器
// 就直接 ENOENT，整个插件条目激活失败，用户只看到一句「启动失败」。
//
// 现在的契约：
//   1. apply() **绝不碰磁盘**，所以激活永远不会因为路径问题失败；
//   2. 第一次真正要用数据时才解析目录，候选按可靠性排序，逐个试写；
//   3. 绑定之前（目录里还没有真正的学习数据）允许**升级**：一旦出现会话级 cwd，
//      就把数据目录挪到真正的会话工作区（配对令牌与用户偏好会一起带过去）；
//   4. 候选全部失败也有用户级兜底目录，不会写进系统目录，更不会写进别的盘。
//
// 数据子路径**故意保留** `english-learning/data`（不是插件名）：里面是用户已有的
// 卡库、复习记录与配对令牌，改路径等于把用户数据「弄丢」。

import { mkdirSync, existsSync, statSync, readdirSync, readFileSync, writeFileSync, copyFileSync, rmSync } from 'node:fs'
import { join, resolve, isAbsolute } from 'node:path'
import { homedir } from 'node:os'

/** 数据目录相对工作区的固定尾段。 */
export const DATA_LEAF = Object.freeze(['english-learning', 'data'])

/** 引导文件：只有它们存在还不算「用户数据」，换根时会被搬过去。 */
export const BOOTSTRAP_FILES = Object.freeze(['config.json', 'settings.json'])

/**
 * 判断一个路径是否被禁止当作数据目录 / 工作区根。
 *
 * 这些地方要么根本不该写入（系统目录、盘符根），要么写进去等于把卡库藏起来
 * （DSH 自己的 node_modules / profile）。宁可落到用户级兜底目录，也不要猜。
 *
 * @param {string} dir
 * @param {string} [platform] 便于测试注入（默认当前平台）
 * @returns {boolean} true = 禁止
 */
export function isDeniedRoot(dir, platform = process.platform) {
  if (typeof dir !== 'string' || !dir.trim()) return true
  let norm
  try {
    norm = resolve(dir).replace(/[\\/]+$/, '')
  } catch {
    return true
  }
  if (!norm) return true
  const lower = norm.toLowerCase()

  if (platform === 'win32') {
    if (/^[a-z]:$/i.test(norm)) return true // 盘符根：C:\
    if (/^[a-z]:[\\/](windows|program files|program files \(x86\)|programdata|perflogs|recovery|system volume information|\$recycle\.bin)([\\/]|$)/i.test(lower)) return true
    if (/^[a-z]:[\\/]users$/i.test(lower)) return true // C:\Users 本身（每个用户目录**不**禁止）
  } else {
    if (norm === '/' || norm === '') return true
    if (/^\/(proc|sys|dev|boot|bin|sbin|lib|lib64|etc|usr|var|opt|run)([\\/]|$)/.test(norm)) return true
  }

  // 任何层级的 node_modules / asar 内部 / DSH profile 都不该是「工作区」
  if (/[\\/]node_modules([\\/]|$)/i.test(lower)) return true
  if (/(^|[\\/])app\.asar(\.unpacked)?([\\/]|$)/i.test(lower)) return true
  if (/[\\/]\.dsh[\\/]profiles([\\/]|$)/i.test(lower)) return true
  return false
}

/**
 * 这个目录能不能当作工作区根：必须存在、是目录、且不在禁止名单里。
 * @param {string} dir
 * @param {string} [platform]
 */
export function isUsableWorkspace(dir, platform = process.platform) {
  if (typeof dir !== 'string' || !dir.trim()) return false
  if (!isAbsolute(dir) && !/^[a-zA-Z]:[\\/]/.test(dir)) return false
  if (isDeniedRoot(dir, platform)) return false
  try {
    return statSync(resolve(dir)).isDirectory()
  } catch {
    return false
  }
}

/**
 * 试写探测：能建目录、能写能删才算可用。
 * 只靠 existsSync 会漏掉「目录在但只读 / 没权限」这种情况，而那正是换机失败的另一半原因。
 * @param {string} dir
 * @returns {boolean}
 */
export function probeWritable(dir) {
  if (typeof dir !== 'string' || !dir) return false
  try {
    mkdirSync(dir, { recursive: true })
    const probe = join(dir, '.wordloop-write-probe-' + process.pid)
    writeFileSync(probe, String(process.pid), 'utf8')
    rmSync(probe, { force: true })
    return true
  } catch {
    return false
  }
}

/** 从实时 agent 取会话工作区（DSH 自身的规范写法：agent.session.header.cwd）。 */
function sessionCwds(ctx) {
  const out = []
  try {
    const agents = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : null
    if (!agents) return out
    const lists = []
    if (typeof agents.roots === 'function') lists.push(agents.roots())
    if (typeof agents.list === 'function') lists.push(agents.list())
    for (const list of lists) {
      if (!Array.isArray(list)) continue
      for (const agent of list) {
        const cwd = agent && agent.session && agent.session.header && agent.session.header.cwd
        if (typeof cwd === 'string' && cwd.trim()) out.push(cwd)
      }
    }
  } catch {
    // 服务缺失 / API 变更都不该让插件崩，退回其它候选
  }
  return out
}

/** 宿主侧的工作区兜底根（sandbox-policy 的 workspaceRoot，默认 process.cwd()）。 */
function sandboxWorkspaceRoot(ctx) {
  try {
    const policy = ctx && typeof ctx.get === 'function' ? ctx.get('sandboxPolicy') : null
    const root = policy && policy.workspaceRoot
    return typeof root === 'string' && root.trim() ? root : ''
  } catch {
    return ''
  }
}

/** 已登记的 workspace 记录路径（最后才用：只是「用户曾登记过的项目」）。 */
function registryPaths(ctx) {
  try {
    const registry = ctx && typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : null
    if (!registry || typeof registry.list !== 'function') return []
    const records = registry.list()
    if (!Array.isArray(records)) return []
    return records.map((r) => r && r.path).filter((p) => typeof p === 'string' && p.trim())
  } catch {
    return []
  }
}

/**
 * 收集候选数据目录，按可靠性从高到低。
 *
 * provisional=true 表示「这只是当下的最好猜测」：目录里还没写过学习数据时，
 * 后续出现会话级 cwd 就可以改绑。显式配置（dataRoot / workspace / 环境变量）
 * 与会话 cwd 都是权威答案，绑定后不再变。
 *
 * @param {object} ctx 宿主上下文（用于探测 agents / sandboxPolicy / workspaceRegistry）
 * @param {object} [config] 插件配置
 * @param {object} [deps] { env, cwd, platform }
 * @returns {Array<{dir: string, source: string, provisional: boolean}>}
 */
export function collectCandidates(ctx, config = {}, deps = {}) {
  const env = deps.env || process.env
  const cwd = deps.cwd || process.cwd()
  const platform = deps.platform || process.platform
  const out = []
  const seen = new Set()

  const pushDir = (dir, source, provisional) => {
    let abs
    try {
      abs = resolve(String(dir))
    } catch {
      return
    }
    if (isDeniedRoot(abs, platform)) return
    const key = platform === 'win32' ? abs.toLowerCase() : abs
    if (seen.has(key)) return
    seen.add(key)
    out.push({ dir: abs, source, provisional: !!provisional })
  }

  const pushWorkspace = (workspace, source, { provisional = false, allowCreate = false } = {}) => {
    if (typeof workspace !== 'string' || !workspace.trim()) return
    let ws
    try {
      ws = resolve(workspace)
    } catch {
      return
    }
    if (isDeniedRoot(ws, platform)) return
    // 会话/宿主给出的工作区必须真实存在；显式配置允许就地创建
    if (!allowCreate && !isUsableWorkspace(ws, platform)) return
    pushDir(join(ws, ...DATA_LEAF), source, provisional)
  }

  // ① 显式配置：用户说了算
  if (config && config.dataRoot) pushDir(config.dataRoot, 'config.dataRoot', false)
  if (config && config.workspace) pushWorkspace(String(config.workspace), 'config.workspace', { allowCreate: true })

  // ② 环境变量（脚本 / CI / 多工作区手动指定）
  if (env && env.DSH_WORKSPACE) pushWorkspace(String(env.DSH_WORKSPACE), 'env.DSH_WORKSPACE', { allowCreate: true })

  // ③ 实时会话的工作区：最准的答案
  for (const sessionCwd of sessionCwds(ctx)) pushWorkspace(sessionCwd, 'session.cwd')

  // ④ 宿主工作区兜底根 / 已登记项目 / 进程 cwd：只是猜测，允许之后升级
  const policyRoot = sandboxWorkspaceRoot(ctx)
  if (policyRoot) pushWorkspace(policyRoot, 'sandboxPolicy.workspaceRoot', { provisional: true })
  for (const registryPath of registryPaths(ctx)) pushWorkspace(registryPath, 'workspaceRegistry', { provisional: true })
  if (cwd) pushWorkspace(cwd, 'process.cwd', { provisional: true })

  // ⑤ 最后一道网：用户级目录，任何机器都可写，保证插件永远能激活
  const home = (env && env.DSH_HOME) || join(homedir(), '.dsh')
  pushDir(join(home, 'wordloop', ...DATA_LEAF), 'dsh-home', true)

  return out
}

/**
 * 目录里是否已经存在**用户的学习数据**。
 * config.json（配对令牌）/ settings.json（偏好）只是引导文件，不算数据 ——
 * 否则第一次绑定就永久锁死位置，升级逻辑就永远不会触发。
 *
 * @param {string} root
 * @returns {boolean}
 */
export function hasUserData(root) {
  if (!root) return false
  try {
    const cardsDir = join(root, 'cards')
    if (existsSync(cardsDir) && readdirSync(cardsDir).some((n) => n.endsWith('.json'))) return true

    const statePath = join(root, 'state.json')
    if (existsSync(statePath)) {
      const state = JSON.parse(readFileSync(statePath, 'utf8'))
      if (state && ((Number(state.seq) || 0) > 0 || Object.keys(state.cards || {}).length > 0 || Object.keys(state.tombstones || {}).length > 0)) return true
    }

    const eventsPath = join(root, 'events.jsonl')
    if (existsSync(eventsPath) && statSync(eventsPath).size > 0) return true
  } catch {
    // 读不出来时保守地当作「没有」，绑定后由 store 自己处理损坏文件
  }
  return false
}

/** 换根时把引导文件带过去：数据没动，但用户不该被迫重新配对一次。 */
function carryBootstrap(from, to) {
  const carried = []
  for (const fileName of BOOTSTRAP_FILES) {
    const src = join(from, fileName)
    const dst = join(to, fileName)
    try {
      if (existsSync(src) && !existsSync(dst)) {
        copyFileSync(src, dst)
        carried.push(fileName)
      }
    } catch {
      // 搬不过去也不算致命：新目录会自己生成一份
    }
  }
  return carried
}

/**
 * 创建数据目录解析器（惰性绑定）。
 *
 * @param {object} options
 * @param {object} options.ctx
 * @param {object} [options.config]
 * @param {object} [options.env]
 * @param {string} [options.cwd]
 * @param {string} [options.platform]
 * @param {(level: string, message: string) => void} [options.log]
 */
export function createDataHome(options = {}) {
  const ctx = options.ctx
  const config = options.config || {}
  const deps = {
    env: options.env || process.env,
    cwd: options.cwd || process.cwd(),
    platform: options.platform || process.platform
  }
  const log = typeof options.log === 'function' ? options.log : () => {}

  /** @type {{dir: string, source: string, provisional: boolean}|null} */
  let binding = null
  /** @type {Array<{dir: string, source: string, ok: boolean}>} */
  let attempts = []
  const rebinds = []

  const candidates = () => collectCandidates(ctx, config, deps)

  /** 逐个候选试写，返回第一个可用的。 */
  function tryResolve() {
    const log_ = []
    for (const candidate of candidates()) {
      const ok = probeWritable(candidate.dir)
      log_.push({ dir: candidate.dir, source: candidate.source, ok })
      if (ok) return { chosen: candidate, attempts: log_ }
    }
    return { chosen: null, attempts: log_ }
  }

  function bind(chosen, previousDir) {
    binding = { dir: chosen.dir, source: chosen.source, provisional: !!chosen.provisional }
    if (previousDir && previousDir !== binding.dir) {
      const carried = carryBootstrap(previousDir, binding.dir)
      rebinds.push({ at: Date.now(), from: previousDir, to: binding.dir, source: binding.source, carried })
      log('info', '[english-learning] 数据目录迁移到 ' + binding.dir + '（来源 ' + binding.source + (carried.length ? '，已带上 ' + carried.join('、') : '') + '）')
    } else {
      log('info', '[english-learning] 数据目录 ' + binding.dir + '（来源 ' + binding.source + (binding.provisional ? '，暂定' : '') + '）')
    }
    return binding
  }

  /**
   * 确保已绑定并返回当前绑定。仍处于「暂定」且目录里还没有学习数据时，
   * 每次调用都会重新评估候选 —— 会话一出现就自动落到真实工作区。
   * @returns {{dir: string, source: string, provisional: boolean}|null} 全部候选都不可写时为 null
   */
  function ensure() {
    if (binding && !binding.provisional) return binding

    const list = candidates()
    const best = list.length ? list[0] : null

    if (binding) {
      if (!best || best.dir === binding.dir) {
        // 首选没变（常态）：只刷新来源标签，不做任何写探测
        if (best) {
          binding.source = best.source
          binding.provisional = !!best.provisional
        }
        return binding
      }
      // 出现更靠前的候选（例如会话 cwd）。已经写过学习数据就不再搬，避免把卡库拆成两份。
      if (hasUserData(binding.dir)) {
        binding.provisional = false
        return binding
      }
    }

    const result = tryResolve()
    attempts = result.attempts
    if (!result.chosen) {
      if (!binding) log('warn', '[english-learning] 没有找到可写的数据目录；候选：' + result.attempts.map((a) => a.dir).join(' | '))
      return binding
    }
    return bind(result.chosen, binding ? binding.dir : '')
  }

  /** 诊断快照：解析前也能安全调用（不会碰磁盘）。 */
  function describe() {
    return {
      dir: binding ? binding.dir : '',
      source: binding ? binding.source : '',
      provisional: binding ? binding.provisional : true,
      userData: binding ? hasUserData(binding.dir) : false,
      candidates: binding
        ? attempts
        : candidates().map((c) => ({ dir: c.dir, source: c.source, ok: null })),
      rebinds: rebinds.slice()
    }
  }

  /** 不定盘的计划视图，用于激活时打日志。 */
  function preview() {
    const list = candidates()
    return list.length ? list[0] : null
  }

  return {
    ensure,
    describe,
    preview,
    get dir() {
      return binding ? binding.dir : ''
    },
    get source() {
      return binding ? binding.source : ''
    },
    get bound() {
      return !!binding
    }
  }
}
