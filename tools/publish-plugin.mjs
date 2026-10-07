// dsh-wordloop — 发布到 npm（带闸门，避免把坏版本推上去）
//
//   node tools/publish-plugin.mjs            # 自检 + 测试 + 发布
//   node tools/publish-plugin.mjs --dry-run  # 只跑到「检查」为止，不真发
//
// 为什么要有闸门：`npm publish` 是**不可逆的公开动作**。发错版本只能换版本号重发，
// 已发布的字节和 license 永远留在 registry 上（也不能改 license 追溯撤回）。
// 所以这里逐项拦住：
//   1. 令牌有效（失效就早点说，别等打包完才 401）
//   2. 版本号在 registry 上还不存在（重复版本 npm 会直接拒绝）
//   3. 包自检通过（tools/pack-plugin.mjs：清单/敏感内容/独立加载）
//   4. 七套回归全绿
//   5. 才调用 pnpm publish；在 CI 里额外带 --provenance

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
// --stage：走 npm 的「暂存发布」流程。适合 stage-only 令牌（只能进待发布队列，
// 需要维护者用 2FA 提升才真正上线），也是 npm 现在推荐的自动化发布姿势。
const useStage = process.argv.includes('--stage')

const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8'))
const spec = manifest.name + '@' + manifest.version
console.log('\n准备发布：' + spec)
console.log('许可：' + manifest.license)

function fail(msg, hint) {
  console.log('\n✗ ' + msg)
  if (hint) console.log('\n' + hint)
  process.exit(1)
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
  whoamiRes = await fetch(REGISTRY + '/-/whoami', { headers: { authorization: 'Bearer ' + token } })
} catch (err) {
  fail('无法连接 npm（网络/代理问题）：' + String(err && err.message || err),
    '如果本机需要代理，先设置：$env:HTTPS_PROXY="http://127.0.0.1:7897"')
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
const verRes = await fetch(REGISTRY + '/' + encodeURIComponent(manifest.name).replace('%40', '@') + '/' + manifest.version)
if (verRes.status === 200) {
  fail(manifest.name + '@' + manifest.version + ' 已经发布过了',
    'npm 不允许重复发布同一版本。改 package.json 的 version（例如 1.0.1）后重跑。')
}
console.log('  ✓ ' + manifest.version + ' 尚未发布（' + verRes.status + '）')

if (dryRun) {
  console.log('\n--dry-run：检查通过，未发布。')
  process.exit(0)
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
  console.log('\n（staged 模式：只提交到待发布队列，真正上线需要维护者 approve）')
  const stageCmd = publisher.cmd + ' stage publish --access public'
  const staged = run('npm stage publish', stageCmd, { cwd: PLUGIN_DIR })
  if (!staged.ok) {
    if (/E_STAGE|stage/i.test(staged.out)) {
      fail('staged 发布失败',
        '可尝试的检查：\n' +
        '  · npm 版本需 ≥ 11（本机 ' + publisher.version + '）\n' +
        '  · 令牌需为 granular 或 stage-only 类型\n' +
        '  · 新版 npm 支持用 staged 流程创建**新包**（2026-10 起）；旧版会要求先用直连令牌建包')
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
  process.exit(0)
}

const publishFlags = ['publish', '--access', 'public']
// --no-git-checks 是 pnpm 专有参数；传给 npm 会得到 "Unknown cli config" 警告
if (publisher.cmd === 'pnpm') publishFlags.push('--no-git-checks')
if (process.env.CI) {
  publishFlags.push('--provenance')   // 本地环境不支持 provenance，只在 CI 里带
  console.log('\n（检测到 CI：带 --provenance 发布，会生成签名的供应链证明）')
} else {
  console.log('\n（本地发布：不带 --provenance —— 该参数需要 CI 的 OIDC 环境；' +
    '正式发布建议走 .github/workflows/release.yml 的 tag 触发）')
}
console.log('')
const pub = run('发布 ' + publisher.cmd, [publisher.cmd].concat(publishFlags).join(' '), { cwd: PLUGIN_DIR })

if (!pub.ok) {
  // E_STAGE_REQUIRED：令牌是 stage-only，不能直接发布（npm 2026-09 起的新令牌类型）。
  // 这不是令牌错，而是**发布方式**要换成 staged 流程。
  if (/E_STAGE_REQUIRED|can only publish to a staging area/i.test(pub.out)) {
    fail('这个令牌是 stage-only，不能直接发布',
      '你的令牌被限制为「只能提交到待发布队列」——这是 npm 2026-09 新推出的安全类型，\n' +
      '不是配置错误。改用 staged 流程即可：\n\n' +
      '    node tools/publish-plugin.mjs --stage\n\n' +
      '它会提交到待发布队列，然后你在浏览器/终端用 2FA 批准（npm stage approve <stage-id>），\n' +
      '批准后版本才真正上线。\n\n' +
      '另一条路：换成直连令牌（Classic → Automation），就能一条命令直接发布：\n' +
      '  https://www.npmjs.com/settings/bobostudio/tokens')
  }
  // EOTP：账号开了 2FA，而令牌不是「可绕过 2FA」的类型。
  if (/EOTP|one-time password/i.test(pub.out)) {
    fail('npm 要求一次性密码（EOTP）：当前令牌不能绕过 2FA',
      '三条路，选一条：\n\n' +
      '  A) 走 staged 流程（令牌不用换，2FA 推迟到批准那一步）\n' +
      '     node tools/publish-plugin.mjs --stage\n\n' +
      '  B) 换成 Classic → Automation 令牌（专为 CI/非交互场景，绕开 2FA）\n' +
      '     1. https://www.npmjs.com/settings/bobostudio/tokens → Generate New Token\n' +
      '     2. 类型选 **Classic Token → Automation**\n' +
      '     3. 替换 ' + npmrcPath + ' 里的 //registry.npmjs.org/:_authToken=<新令牌>\n' +
      '     4. 重跑：node tools/publish-plugin.mjs\n\n' +
      '  C) 打开上面输出里的认证链接，在浏览器里完成 2FA（一次性，不适合 CI）\n\n' +
      '顺带：配好 Trusted Publishing（OIDC）后，GitHub Actions 可以完全不用令牌。')
  }
  fail('发布失败（见上面的输出）')
}

console.log('\n✓ 已发布：' + spec)
console.log('  安装：dsh plugin --profile <profile> add ' + manifest.name)
console.log('  页面：https://www.npmjs.com/package/' + manifest.name)
console.log('\n别忘了（发布后才发现会浪费一轮）：')
console.log('  · GitHub 仓库打 topic：dsh-plugin')
console.log('  · 提交到 https://dsh-plugin.org/zh/submit')
