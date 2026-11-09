// dsh-wordloop — 发布到 npm（带闸门，避免把坏版本推上去）
//
//   node tools/publish-plugin.mjs            # 自检 + 测试 + 发布
//   node tools/publish-plugin.mjs --dry-run  # 只跑到「检查」为止，不真发
//   node tools/publish-plugin.mjs --otp=123456   # 账号开了 2FA 时用一次性验证码（仍跑完全部闸门）
//   node tools/publish-plugin.mjs --stage        # 暂存发布（需 npm 带 stage 子命令，见下）
//
// 为什么要有闸门：`npm publish` 是**不可逆的公开动作**。发错版本只能换版本号重发，
// 已发布的字节和 license 永远留在 registry 上（也不能改 license 追溯撤回）。
// 所以这里逐项拦住：
//   1. 令牌有效（失效就早点说，别等打包完才 401）
//   2. 版本号在 registry 上还不存在（重复版本 npm 会直接拒绝）
//   3. 包自检通过（tools/pack-plugin.mjs：清单/敏感内容/独立加载）
//   4. 七套回归全绿
//   5. 才调用 npm/pnpm publish；在 CI 里额外带 --provenance
//
// 发布时若账号开了 2FA：Granular 令牌会得到 EOTP，必须换 Classic → Automation 令牌，
// 或用 `npm publish --otp=<验证码>`；staged（--stage）需要 npm 带 stage 子命令，
// 实测 npm 10.9.7 / 11.12.1 与 pnpm 9.5 都没有 —— 脚本会先探测再决定，不再让人白跑。

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const PLUGIN_DIR = join(ROOT, 'dsh-plugin')
const node = process.execPath

/**
 * 找发布器：npm 优先（CI 一定有），pnpm 次之。**不写死本机绝对路径** ——
 * 早先这里硬编码了 DSH 运行时里的 pnpm 路径，换台机器立刻失败。
 */
function resolvePublisher() {
  for (const cmd of ['npm', 'pnpm']) {
    // 单个命令字符串而非 args 数组：shell:true 下传 args 会触发 DEP0190 弃用警告
    const probe = spawnSync(cmd + ' --version', { encoding: 'utf8', shell: true })
    if (probe.status === 0) return { cmd: cmd, version: String(probe.stdout || '').trim() }
  }
  return null
}

const publisher = resolvePublisher()
const REGISTRY = 'https://registry.npmjs.org'
const dryRun = process.argv.includes('--dry-run')
// --otp=<6 位验证码>：账号开了 2FA 而令牌不能绕过时用它（npm 官方支持的一次性码通道）。
// 走这条路**仍然会跑完前面所有闸门** —— 否则为了绕过 2FA 直接 `npm publish`，
// 就把包自检与七套回归一起绕过了，那正是本脚本存在的意义。
// 注意：验证码 30 秒过期，而闸门要跑约一分钟，所以本脚本会在跑完闸门后才用它 ——
// 若期间过期，npm 会返回「验证码无效」，重跑一次即可（不必换令牌）。
const otp = (() => {
  const hit = process.argv.find((a) => a.startsWith('--otp='))
  return hit ? hit.slice('--otp='.length) : ''
})()
// --stage：走 npm 的「暂存发布」流程。适合 stage-only 令牌（只能进待发布队列，
// 需要维护者用 2FA 提升才真正上线）。**前提是包管理器真有 stage 子命令** ——
// 实测 npm 10.9.7 / 11.12.1、pnpm 9.5 都没有，所以脚本会先探测，没有就给出 A/B 两条替代路。
const useStage = process.argv.includes('--stage')

const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8'))
const spec = manifest.name + '@' + manifest.version
console.log('\n准备发布：' + spec)
console.log('许可：' + manifest.license)

// ── 网络：优先 IPv4 ────────────────────────────────────────────────────────
// 实测（2026-10 本机）：Node 默认按 DNS 返回顺序先连 IPv6，而这些地址在本网络是黑洞，
// 于是 registry 请求会随机 `UND_ERR_CONNECT_TIMEOUT` —— 直连 10 次约 2 次失败，
// 换成 ipv4first 后 10/10 成功。发布流程跑一分钟，中途一个超时就要重来，
// 所以这里本进程直接设，并通过 NODE_OPTIONS 让被 spawn 的 npm/pnpm 也带上。
import { setDefaultResultOrder } from 'node:dns'
try {
  setDefaultResultOrder('ipv4first')
} catch { /* 老版本 node 不支持就算了，不影响主流程 */ }
process.env.NODE_OPTIONS = ((process.env.NODE_OPTIONS || '') + ' --dns-result-order=ipv4first').trim()

/**
 * 收尾退出（**所有出口都必须走这里，别再直接 process.exit()**）。
 *
 * Windows + undici：进程里刚做过 fetch 时直接 process.exit() 会撞上 libuv 的
 * `UV_HANDLE_CLOSING` 断言，退出码变成 0xC0000409（-1073740791）—— 后果是
 * **发布成功也会看起来像失败**（npm run 会报 ELIFECYCLE），而且我们精心写的
 * 错误指引会在崩溃信息里被淹没。实测：紧跟 fetch 强退 3/3 崩；先让出 200ms
 * 再退则 3/3 干净（80ms 起就稳定）。
 *
 * 用 Atomics.wait 做同步等待，是为了不必把十几处 fail() 调用点都改成 async
 * （fail() 必须能立刻终止后续流程，改成 async 而漏掉一个 await 会继续往下跑）。
 */
function exitNow(code) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
  } catch { /* 环境不支持就照常退出 */ }
  process.exit(code)
}

function fail(msg, hint) {
  console.log('\n✗ ' + msg)
  if (hint) console.log('\n' + hint)
  exitNow(1)
}

/** 带重试的 GET：这一圈网络不稳（见上面的 ipv4 说明），一次抖动不该让人重跑整套闸门。 */
async function fetchWithRetry(url, options = {}, attempts = 3) {
  let last
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fetch(url, options)
    } catch (e) {
      last = e
      if (i < attempts) await new Promise((r) => setTimeout(r, 400 * i))
    }
  }
  throw last
}

/**
 * 现问现用的一次性验证码。
 *
 * 为什么不在命令行预先传（--otp=）：**闸门要跑约一分钟，而验证码 30 秒就过期**，
 * 预先传进来的码到真正发布时基本必然已失效。所以正确的顺序是「先跑完闸门，再问码」。
 */
async function askOtp() {
  const { createInterface } = await import('node:readline/promises')
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await rl.question('\n请输入 6 位一次性验证码（npm authenticator）：')).trim()
  } finally {
    rl.close()
  }
}

/** 跑一步闸门。argv 是数组时用当前 node 跑脚本；是字符串时当 shell 命令跑（npm/pnpm）。
 *  捕获输出再回显：这样能在 npm 报特定错误（如 EOTP）时给出**可直接照做**的指引。 */
function run(label, argv, opts = {}) {
  console.log('\n── ' + label + ' ──')
  const r = typeof argv === 'string'
    ? spawnSync(argv, { encoding: 'utf8', cwd: opts.cwd || ROOT, shell: true })
    : spawnSync(node, argv, { encoding: 'utf8', cwd: opts.cwd || ROOT })
  const out = (r.stdout || '') + (r.stderr || '')
  process.stdout.write(r.stdout || '')
  process.stderr.write(r.stderr || '')
  return { ok: r.status === 0, out }
}

// ① 读 .npmrc 里的令牌并验证（令牌只在本进程内存里用，不打印）
import { readFileSync as read, existsSync } from 'node:fs'
import { homedir } from 'node:os'
const npmrcPath = join(homedir(), '.npmrc')
if (!existsSync(npmrcPath)) {
  fail('找不到 ' + npmrcPath, '先执行：npm login --registry=' + REGISTRY)
}
const npmrc = read(npmrcPath, 'utf8')
const tokenMatch = npmrc.match(/\/\/registry\.npmjs\.org\/:_authToken\s*=\s*(\S+)/)
if (!tokenMatch) {
  fail('.npmrc 里没有 //registry.npmjs.org/:_authToken',
    '创建访问令牌（Automation 或 Granular，权限需 publish）：\n' +
    '  1. 打开 https://www.npmjs.com/settings/~/tokens → Generate New Token\n' +
    '  2. 写进 ' + npmrcPath + '：\n' +
    '     //registry.npmjs.org/:_authToken=<新令牌>\n' +
    '  3. 重跑本脚本')
}
const token = tokenMatch[1]

console.log('\n── 令牌校验 ──')
let whoamiRes
try {
  whoamiRes = await fetchWithRetry(REGISTRY + '/-/whoami', { headers: { authorization: 'Bearer ' + token } })
} catch (err) {
  fail('连不上 npm registry：' + String((err && err.message) || err),
    '已自动重试 3 次。仍未成功时按顺序查：\n' +
    '  1. 直连 registry 是通的吗：Invoke-WebRequest https://registry.npmjs.org -UseBasicParsing\n' +
    '  2. 本机 IPv6 是否黑洞（本脚本已默认 ipv4first；手动跑 npm 时可加：\n' +
    '     $env:NODE_OPTIONS="--dns-result-order=ipv4first"）\n' +
    '  3. 确实需要代理时再设 $env:HTTPS_PROXY（Node 22 的 fetch 不会自动读它，\n' +
    '     要么设 NODE_USE_ENV_PROXY=1，要么让 npm 走 proxy 配置）')
}
if (!whoamiRes.ok) {
  fail('令牌被 npm 拒绝：HTTP ' + whoamiRes.status,
    '令牌已失效或被撤销。重新生成后写回 ' + npmrcPath + ' 再重跑。\n' +
    '（令牌不会因为本脚本而改变；这一步只是提前告诉你，避免打包完才发现发不了。）')
}
const whoami = await whoamiRes.json().catch(() => ({}))
console.log('  ✓ 身份：' + (whoami.username || '(未知)') + '  令牌长度 ' + token.length)

// ② 版本是否已存在
console.log('\n── 版本占用检查 ──')
const verRes = await fetchWithRetry(REGISTRY + '/' + encodeURIComponent(manifest.name).replace('%40', '@') + '/' + manifest.version)
if (verRes.status === 200) {
  fail(manifest.name + '@' + manifest.version + ' 已经发布过了',
    'npm 不允许重复发布同一版本。改 package.json 的 version（例如 1.0.1）后重跑。')
}
console.log('  ✓ ' + manifest.version + ' 尚未发布（' + verRes.status + '）')

if (dryRun) {
  console.log('\n--dry-run：检查通过，未发布。')
  exitNow(0)
}

// ③ 包自检
if (!run('打包自检', [join(HERE, 'pack-plugin.mjs')]).ok) fail('包自检未通过，已中止发布')

// ④ 回归
if (!run('七套回归', [join(HERE, 'test-all.mjs')]).ok) fail('回归未全绿，已中止发布')

// ⑤ 发布
if (!publisher) fail('PATH 上找不到 npm 或 pnpm，无法发布')
console.log('\n使用 ' + publisher.cmd + ' ' + publisher.version + ' 发布')

if (useStage) {
  // ── staged 发布：入口进「待发布队列」，之后由维护者用 2FA 提升 ──────────────
  // 先探一下这个包管理器**到底有没有** stage 子命令。实测 npm 10.9.7 / 11.12.1 与
  // pnpm 9.5 都没有（`npm stage list` → Unknown command: "stage"），直接跑只会得到
  // 一句难懂的报错，然后人被引到一条走不通的路上。所以这里先问、再决定。
  console.log('\n（staged 模式：只提交到待发布队列，真正上线需要维护者 approve）')
  const stageProbe = run('stage 子命令探测', publisher.cmd + ' stage list')
  if (!stageProbe.ok) {
    fail('这个 ' + publisher.cmd + ' 没有 stage 子命令，staged 发布在本机走不通',
      '本机 ' + publisher.cmd + ' ' + publisher.version + '；staged 需要**带 stage 子命令**的 npm 版本，\n' +
      'pnpm 至今没有这个命令。改用下面任一条：\n\n' +
      '  A) 换成 Classic → Automation 令牌，然后直接发布（最可靠，专为非交互场景设计）\n' +
      '     1. https://www.npmjs.com/settings/bobostudio/tokens → Generate New Token\n' +
      '     2. 类型选 **Classic Token → Automation**\n' +
      '     3. 替换 ' + npmrcPath + ' 里的 //registry.npmjs.org/:_authToken=<新令牌>\n' +
      '     4. node tools/publish-plugin.mjs\n\n' +
      '  B) 用一次性验证码发布（不用换令牌，且仍然跑完所有闸门）\n' +
      '     node tools/publish-plugin.mjs --otp=<6 位验证码>\n' +
      '     （闸门约一分钟，验证码 30 秒过期 ⇒ 大概率重跑一次；重跑不用换令牌）\n' +
      '     不想等闸门就自己跑：cd dsh-plugin && npm publish --access public --otp=<验证码>')
  }
  const stageCmd = publisher.cmd + ' stage publish --access public'
  const staged = run('npm stage publish', stageCmd, { cwd: PLUGIN_DIR })
  if (!staged.ok) {
    if (/E_STAGE|stage/i.test(staged.out)) {
      fail('staged 发布失败',
        '可尝试的检查：\n' +
        '  · npm 版本需带 stage 子命令（本机 ' + publisher.version + '）\n' +
        '  · 令牌需为 granular 或 stage-only 类型\n' +
        '  · 新版 npm 支持用 staged 流程创建**新包**（2026-10 起）；旧版会要求先用直连令牌建包\n' +
        '  · 都走不通就换 Classic → Automation 令牌直接发布（见 --stage 的提示）')
    }
    fail('staged 发布失败（见上面的输出）')
  }
  console.log('\n✓ 已进入待发布队列：' + spec)
  console.log('\n接下来由**维护者本人**完成（需要 2FA，无法代跑）：')
  console.log('  1. 查看队列：  npm stage list')
  console.log('  2. 提升上线：  npm stage approve <stage-id>')
  console.log('     （也可在 https://www.npmjs.com 的包页面里批准）')
  console.log('  3. 验证：      npm view ' + manifest.name + ' version')
  console.log('\n批准后任何人都能安装：')
  console.log('  dsh plugin --profile desktop add ' + manifest.name)
  exitNow(0)
}

const publishFlags = ['publish', '--access', 'public']
// --no-git-checks 是 pnpm 专有参数；传给 npm 会得到 "Unknown cli config" 警告
if (publisher.cmd === 'pnpm') publishFlags.push('--no-git-checks')
if (otp) {
  publishFlags.push('--otp=' + otp)
  console.log('\n（使用命令行提供的一次性验证码；跑闸门用了约一分钟，若已过期重跑一次即可）')
}
if (process.env.CI) {
  publishFlags.push('--provenance')   // 本地环境不支持 provenance，只在 CI 里带
  console.log('\n（检测到 CI：带 --provenance 发布，会生成签名的供应链证明）')
} else {
  console.log('\n（本地发布：不带 --provenance —— 该参数需要 CI 的 OIDC 环境；' +
    '正式发布建议走 .github/workflows/release.yml 的 tag 触发）')
}
console.log('')
let pub = run('发布 ' + publisher.cmd, [publisher.cmd].concat(publishFlags).join(' '), { cwd: PLUGIN_DIR })

// EOTP + 交互终端 ⇒ 现问现用（命令行预传的码到这一步早过期了，见 askOtp 注释）
if (!pub.ok && !otp && /EOTP|one-time password/i.test(pub.out) && (process.stdin.isTTY || process.argv.includes('--ask-otp'))) {
  const code = await askOtp()
  if (/^\d{6}$/.test(code)) {
    console.log('\n（闸门已全部通过 —— 只重发这一步，不再重跑闸门）')
    pub = run('发布 ' + publisher.cmd + '（带一次性验证码）',
      [publisher.cmd].concat(publishFlags).join(' ') + ' --otp=' + code, { cwd: PLUGIN_DIR })
  } else {
    console.log('\n（没读到 6 位数字，跳过重试）')
  }
}

if (!pub.ok) {
  // E_STAGE_REQUIRED：令牌是 stage-only，不能直接发布（npm 2026-09 起的新令牌类型）。
  // 这不是令牌错，而是**发布方式**要换成 staged 流程。
  if (/E_STAGE_REQUIRED|can only publish to a staging area/i.test(pub.out)) {
    fail('这个令牌是 stage-only，不能直接发布',
      '你的令牌被限制为「只能提交到待发布队列」——这是 npm 2026-09 新推出的安全类型，\n' +
      '不是配置错误。两条路：\n\n' +
      '  A) 走 staged 流程（**先确认本机 npm 真的支持 stage 子命令**：npm stage list）\n' +
      '     node tools/publish-plugin.mjs --stage\n' +
      '     实测 npm 10.9.7 / 11.12.1、pnpm 9.5 都没有 stage 子命令；没有的话走 B。\n\n' +
      '  B) 换成直连令牌（Classic → Automation），一条命令直接发布：\n' +
      '     https://www.npmjs.com/settings/bobostudio/tokens\n' +
      '     替换 ' + npmrcPath + ' 里的 //registry.npmjs.org/:_authToken=<新令牌>，再重跑本脚本')
  }
  // EOTP：账号开了 2FA，而令牌不是「可绕过 2FA」的类型。
  if (/EOTP|one-time password/i.test(pub.out)) {
    fail('npm 要求一次性密码（EOTP）：当前令牌不能绕过 2FA',
      '账号开了 2FA，而 ~/.npmrc 里这把令牌（40 字符 = npm_ 开头的 **Granular** 令牌）\n' +
      '没有「绕开 2FA」的授权。按可靠性排序：\n\n' +
      '  A) 换成 Classic → Automation 令牌（最可靠，一劳永逸：非交互场景专用）\n' +
      '     1. https://www.npmjs.com/settings/bobostudio/tokens → Generate New Token\n' +
      '     2. 类型选 **Classic Token → Automation**\n' +
      '     3. 替换 ' + npmrcPath + ' 里的 //registry.npmjs.org/:_authToken=<新令牌>\n' +
      '     4. 重跑：node tools/publish-plugin.mjs\n\n' +
      '  B) 用一次性验证码发布（不用换令牌；在**交互终端**直接重跑本脚本即可）\n' +
      '     node tools/publish-plugin.mjs\n' +
      '     闸门跑完后脚本会提示输入验证码 —— 现问现用，不会因为「闸门跑了 1 分钟」而过期。\n' +
      '     不要在命令行预传 --otp=（那时输入的码到发布时基本必然已失效，实测就是这么失败的）。\n\n' +
      '  C) staged 流程（令牌不用换，2FA 推迟到批准那一步）\n' +
      '     node tools/publish-plugin.mjs --stage\n' +
      '     ⚠ 需要 npm 带 stage 子命令：实测 npm 10.9.7 / 11.12.1、pnpm 9.5 都没有，\n' +
      '       先 `npm stage list` 确认；脚本也会在跑之前帮你探一次。\n\n' +
      '顺带：配好 Trusted Publishing（OIDC）后 GitHub Actions 可以完全不用令牌，但旧仓库所属账号的\n' +
      'Actions 曾被平台禁用（见 .github/workflows/release.yml 顶部注释）；仓库迁到\n' +
      'github.com/bobostudioPro/dsh-wordloop 后，先确认 Actions 状态再决定走 CI 还是本地发布。')
  }
  fail('发布失败（见上面的输出）')
}

console.log('\n✓ 已发布：' + spec)
console.log('  安装：dsh plugin --profile <profile> add ' + manifest.name)
console.log('  页面：https://www.npmjs.com/package/' + manifest.name)
console.log('\n别忘了（发布后才发现会浪费一轮）：')
console.log('  · GitHub 仓库打 topic：dsh-plugin')
console.log('  · 提交到 https://dsh-plugin.org/zh/submit')
