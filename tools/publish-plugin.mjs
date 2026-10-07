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
  // EOTP：账号开了 2FA，而令牌不是「可绕过 2FA」的类型。这是发布最常见的最后一跳失败，
  // 单独给出可照做的方案，而不是丢一句「发布失败」。
  if (/EOTP|one-time password/i.test(pub.out)) {
    fail('npm 要求一次性密码（EOTP）：当前令牌不能绕过 2FA',
      '两条路，选一条：\n\n' +
      '  A) 换成 Automation 令牌（推荐，CI 也需要它）\n' +
      '     1. https://www.npmjs.com/settings/bobostudio/tokens → Generate New Token\n' +
      '     2. 类型选 **Classic Token → Automation**（Automation 专为 CI/非交互场景，绕开 2FA）\n' +
      '     3. 替换 ' + npmrcPath + ' 里的 //registry.npmjs.org/:_authToken=<新令牌>\n' +
      '     4. 重跑：node tools/publish-plugin.mjs\n\n' +
      '  B) 打开上面输出里的那个认证链接，在浏览器里用 2FA 完成认证\n' +
      '     （一次性，之后仍会再次要求 —— 不适合放进 CI）\n\n' +
      '顺带：GitHub Actions 里也要把这个 Automation 令牌存成仓库 secret `NPM_TOKEN`，\n' +
      'release.yml 才能自动发布。')
  }
  fail('发布失败（见上面的输出）')
}

console.log('\n✓ 已发布：' + spec)
console.log('  安装：dsh plugin --profile <profile> add ' + manifest.name)
console.log('  页面：https://www.npmjs.com/package/' + manifest.name)
console.log('\n别忘了（发布后才发现会浪费一轮）：')
console.log('  · GitHub 仓库打 topic：dsh-plugin')
console.log('  · 提交到 https://dsh-plugin.org/zh/submit')
