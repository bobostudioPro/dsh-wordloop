// dsh-wordloop — 打包并自检 npm 产物
//
//   node tools/pack-plugin.mjs            # 打包 + 自检（不发布）
//   node tools/pack-plugin.mjs --install  # 额外把 tarball 装进临时目录验证能解析
//
// 为什么要有这一步：`npm publish` 是不可逆的公开动作，而包一旦发错版本就只能换版本号。
// 这个脚本在本地把「会被真正上传的字节」列出来并逐项检查：
//   * 不该出现的文件（私钥、data/、dist/、测试数据）必须为零
//   * 该出现的文件（lib/ client/ cordis.patch.yml LICENSE README）必须齐全
//   * 抽取后能独立 import 出 apply()，证明脱离仓库也能跑
// 早先的教训是：构建产物里混进过 4MB 的无用文件、也差点把签名私钥一起打包。

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, dirname, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const PLUGIN_DIR = join(ROOT, 'dsh-plugin')
const OUT_DIR = join(HERE, '.pack')

const node = process.execPath

/**
 * 找打包器：npm 优先（CI 一定有），pnpm 次之。**不写死本机绝对路径** ——
 * 早先这里硬编码了 DSH 运行时里的 pnpm 路径，换台机器立刻失败。
 */
function resolvePackager() {
  for (const cmd of ['npm', 'pnpm']) {
    // 注意：这里传**单个命令字符串**而不是 (cmd, args) 数组 ——
    // shell:true 时再传 args 数组会触发 DEP0190 弃用警告（参数不做转义）。
    const probe = spawnSync(cmd + ' --version', { encoding: 'utf8', shell: true })
    if (probe.status === 0) {
      return { cmd: cmd, version: String(probe.stdout || '').trim() }
    }
  }
  return null
}

const packager = resolvePackager()

let failed = false
const check = (label, ok, detail) => {
  console.log('  ' + (ok ? '✓' : '✗') + ' ' + label + (detail ? '  → ' + detail : ''))
  if (!ok) failed = true
}

const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8'))
console.log('\n包名      : ' + manifest.name)
console.log('版本      : ' + manifest.version)
console.log('许可      : ' + manifest.license)
console.log('入口      : ' + manifest.main)
console.log('files     : ' + (manifest.files || []).join(', '))

console.log('\n── 清单自检 ──')
check('名称以 dsh- 开头', String(manifest.name).startsWith('dsh-'), manifest.name)
check('不是 private', manifest.private !== true)
check('版本是合法 semver', /^\d+\.\d+\.\d+/.test(manifest.version), manifest.version)
check('有 dsh.bundle.patch（宿主侧）', !!(manifest.dsh && manifest.dsh.bundle && manifest.dsh.bundle.patch))
check('有 dsh.client（客户端侧）', !!(manifest.dsh && manifest.dsh.client))
check('有 engines.node', !!(manifest.engines && manifest.engines.node), JSON.stringify(manifest.engines))
check('有关键词（便于搜索/目录分类）', Array.isArray(manifest.keywords) && manifest.keywords.length >= 5, String((manifest.keywords || []).length))
check('license 明确（非默认 MIT 误标）', manifest.license === 'SEE LICENSE IN LICENSE', String(manifest.license))
for (const f of ['LICENSE', 'README.md', 'cordis.patch.yml', 'lib/index.js', 'client/client.js', 'data-format.md']) {
  check('文件存在: ' + f, existsSync(join(PLUGIN_DIR, f)))
}
check('entry 与 dsh.bundle.patch 指向的文件都在 files 白名单内',
  (manifest.files || []).includes('cordis.patch.yml') && (manifest.files || []).includes('lib'))

// 危险内容扫描：整个包目录里不许出现私钥/数据/构建产物
console.log('\n── 危险内容扫描（打包前的最后一道闸） ──')
const forbidden = [
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, why: '私钥内容' },
  { re: /\.pem$|\.key$/, why: '密钥文件名' },
  { re: /(^|[\\/])data[\\/]/, why: '本机数据目录' },
  { re: /(^|[\\/])dist[\\/]/, why: '构建产物' },
  { re: /\.crx3?$/, why: '打包产物' },
  { re: /\.bak-/, why: '备份文件' }
]
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'test') continue
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}
const files = walk(PLUGIN_DIR)
let hits = 0
for (const f of files) {
  const rel = relative(PLUGIN_DIR, f)
  for (const rule of forbidden) {
    if (rule.re.test(rel)) { console.log('  ✗ 命中 [' + rule.why + ']: ' + rel); hits++ }
  }
  // 只对文本文件做内容扫描（限制体积，避免读大二进制）
  if (statSync(f).size < 512 * 1024 && /\.(js|mjs|json|yml|yaml|md|txt|html|css)$/.test(f)) {
    const text = readFileSync(f, 'utf8')
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) { console.log('  ✗ 命中 [私钥内容]: ' + rel); hits++ }
    if (/"key"\s*:\s*"MII[A-Za-z0-9+/=]{200,}/.test(text)) { console.log('  ✗ 命中 [扩展签名密钥]: ' + rel); hits++ }
  }
}
check('包目录内没有敏感内容', hits === 0, hits + ' 处')

// 真正打 tarball
console.log('\n── 打包 ──')
if (!packager) {
  check('找到 npm 或 pnpm（用于打包）', false, 'PATH 上都没有，请装其一')
} else {
  console.log('  使用 ' + packager.cmd + ' ' + packager.version)
}
rmSync(OUT_DIR, { recursive: true, force: true })
mkdirSync(OUT_DIR, { recursive: true })
const pack = packager
  ? spawnSync(packager.cmd + ' pack --pack-destination "' + OUT_DIR + '"', { cwd: PLUGIN_DIR, encoding: 'utf8', shell: true })
  : { status: 1, stdout: '', stderr: 'no packager' }
if (pack.status !== 0) {
  console.log(pack.stdout || '')
  console.log(pack.stderr || '')
  check('pnpm pack 成功', false, 'exit ' + pack.status)
} else {
  const tgz = readdirSync(OUT_DIR).find((f) => f.endsWith('.tgz'))
  check('pnpm/npm pack 成功', !!tgz, tgz || '（没找到 .tgz）')
  const size = tgz ? statSync(join(OUT_DIR, tgz)).size : 0
  console.log('  tarball: ' + join(OUT_DIR, tgz) + '  (' + Math.round(size / 1024) + ' KB)')

  // 解开看真实内容
  const extractDir = join(OUT_DIR, 'extract')
  mkdirSync(extractDir, { recursive: true })
  const untar = spawnSync('tar', ['-xzf', join(OUT_DIR, tgz), '-C', extractDir], { encoding: 'utf8' })
  check('tar 解开成功', untar.status === 0, untar.stderr || '')
  const pkgRoot = join(extractDir, 'package')
  const packed = existsSync(pkgRoot) ? walk(pkgRoot) : []
  console.log('\n  包内文件（' + packed.length + ' 个）：')
  for (const f of packed) {
    console.log('    ' + relative(pkgRoot, f).split(sep).join('/') + '  (' + Math.round(statSync(f).size / 1024) + ' KB)')
  }
  const names = packed.map((f) => relative(pkgRoot, f).split(sep).join('/'))
  check('包含 lib/index.js', names.includes('lib/index.js'))
  check('包含 client/client.js', names.includes('client/client.js'))
  check('包含 cordis.patch.yml', names.includes('cordis.patch.yml'))
  check('包含 LICENSE', names.includes('LICENSE'))
  check('包含 README.md', names.includes('README.md'))
  check('不包含任何测试/临时文件', !names.some((n) => /\.test\.|\.tmp|\.bak|node_modules/.test(n)), names.filter((n) => /\.test\.|\.tmp|\.bak|node_modules/.test(n)).join(','))

  // 脱离仓库能否独立加载
  console.log('\n── 独立加载验证（模拟用户安装后） ──')
  const probe = join(OUT_DIR, 'probe.mjs')
  writeFileSync(probe, [
    'const mod = await import(' + JSON.stringify('file:///' + join(pkgRoot, 'lib', 'index.js').replace(/\\/g, '/')) + ')',
    'if (typeof mod.apply !== "function") { console.error("apply 不是函数"); process.exit(1) }',
    'console.log("  apply() 已导出，插件名 =", mod.name)',
    'const clientSrc = (await import("node:fs")).readFileSync(' + JSON.stringify(join(pkgRoot, 'client', 'client.js')) + ', "utf8")',
    'if (!clientSrc.includes("__ModuleLoader__.load")) { console.error("客户端模块缺少装载契约"); process.exit(1) }',
    'console.log("  客户端模块含 __ModuleLoader__ 装载契约")',
    'const yml = (await import("node:fs")).readFileSync(' + JSON.stringify(join(pkgRoot, 'cordis.patch.yml')) + ', "utf8")',
    'if (!/insert:/.test(yml)) { console.error("patch 文件里没有 insert"); process.exit(1) }',
    'console.log("  cordis.patch.yml 含 insert 条目")'
  ].join('\n'), 'utf8')
  const run = spawnSync(node, [probe], { encoding: 'utf8' })
  process.stdout.write(run.stdout || '')
  if (run.stderr) process.stdout.write(run.stderr)
  check('tarball 解包后可独立加载', run.status === 0, 'exit ' + run.status)
}

console.log('')
if (failed) {
  console.log('打包自检：未通过，请修完再发布')
  process.exit(1)
}
console.log('打包自检：全部通过 ✓  产物在 ' + OUT_DIR)
console.log('发布命令：node tools/publish-plugin.mjs')
