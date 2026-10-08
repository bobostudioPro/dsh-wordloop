// english-learning — 一键回归测试
//
//   node tools/test-all.mjs
//
// 依次跑四套，任一失败即整体失败（退出码 1）。这是每个阶段收尾都要跑的基线。

import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)

const SUITES = [
  { name: '算法：SM-2 调度与抽卡队列', file: join(ROOT, 'extension', 'test', 'srs.test.mjs'), expect: /全部通过/ },
  { name: '查词：管线正确性与延迟上限', file: join(ROOT, 'extension', 'test', 'dict.test.mjs'), expect: /全部通过/ },
  { name: '宿主：HTTP 路由与同步协议', file: join(ROOT, 'dsh-plugin', 'test', 'smoke.mjs'), expect: /全部通过/ },
  // 工作区兼容性：换台机器装插件时的数据目录解析。放在宿主冒烟之后，因为它也要
  // 加载真实插件入口。**这条是回归闸门**：曾把工作区硬编码成作者本机的 F: 盘，
  // 换台机器插件直接激活失败（用户只看到「启动失败」）。
  { name: '宿主：工作区 / 数据目录兼容性', file: join(ROOT, 'dsh-plugin', 'test', 'data-home.test.mjs'), expect: /全部通过/ },
  { name: '扩展：存储与双向同步端到端', file: join(ROOT, 'extension', 'test', 'sync.test.mjs'), expect: /全部通过/ },
  { name: '客户端：面板模块契约与渲染', file: join(ROOT, 'dsh-plugin', 'test', 'client.test.mjs'), expect: /全部通过/ },
  // 面板预览：用生产 CSS 渲染抽卡页并量尺寸、截图。面板跑在 Electron 里我没法直接看，
  // 这个套件就是「能不能看见 UI」的替代品（曾把一个 64px 空盒子当进度条发出去）。
  // 与 E2E 同理：没 Chrome 的环境（CI）跳过并通过。
  { name: '面板：抽卡页布局与尺寸（预览台）', file: join(ROOT, 'tools', 'panel-preview.mjs'), expect: /面板预览：全部通过|跳过面板预览/ },
  // 浏览器 E2E 需要本机有 Chrome；没有时会「跳过并通过」，不会拖垮整体回归
  { name: '浏览器：扩展装载 / 浮层 / 词表（E2E）', file: join(ROOT, 'tools', 'e2e-extension.mjs'), expect: /全部通过|跳过浏览器 E2E/ },
  // 落地页：静态闸门（引用完整性、零外部资源、图片尺寸、SEO、可读性、真实文案）
  { name: '落地页：素材 / 引用 / SEO / 可读性', file: join(ROOT, 'tools', 'site-check.mjs'), expect: /全部通过/ }
]

const results = []
for (const suite of SUITES) {
  console.log('\n' + '═'.repeat(72))
  console.log('▶ ' + suite.name)
  console.log('  ' + suite.file.replace(ROOT + require_sep(), ''))
  console.log('═'.repeat(72))
  const started = Date.now()
  const run = spawnSync(process.execPath, [suite.file], { encoding: 'utf8', cwd: ROOT })
  const output = (run.stdout || '') + (run.stderr || '')
  const tail = output.trim().split('\n').slice(-4).join('\n')
  console.log(tail)
  const ok = run.status === 0 && suite.expect.test(output)
  // 「跳过而不是失败」的套件必须被看见：套件内部用 ⤼ 标记跳过项，这里透传到汇总里，
  // 否则新 clone（没有签名私钥 / 没有 Chrome）会静默变绿，跳过项就再也没人注意。
  const skipped = /⤼|跳过浏览器 E2E|跳过面板预览/.test(output)
  results.push({ name: suite.name, ok, ms: Date.now() - started, code: run.status, skipped })

  // 汇总断言数，便于对比回归
  const counts = output.match(/(\d+)\s*通过\s*\/\s*(\d+)\s*失败/g) || []
  if (counts.length) console.log('  断言：' + counts[counts.length - 1])
}

function require_sep() {
  return process.platform === 'win32' ? '\\' : '/'
}

console.log('\n' + '═'.repeat(72))
console.log('回归汇总')
console.log('═'.repeat(72))
for (const r of results) {
  console.log(
    '  ' + (r.ok ? '✓' : '✗') + ' ' + r.name.padEnd(34, ' ') + (r.ms / 1000).toFixed(1) + 's' +
    (r.ok ? '' : '  (exit ' + r.code + ')') +
    (r.skipped ? '  ⤼ 有跳过项' : '')
  )
}
const failed = results.filter((r) => !r.ok)
const skipped = results.filter((r) => r.skipped)
console.log('')
console.log(failed.length ? failed.length + ' 套失败' : '全部 ' + results.length + ' 套通过 ✓')
if (skipped.length) {
  console.log('⤼ ' + skipped.length + ' 套有跳过项（本机环境不支持，不是失败）：')
  for (const r of skipped) console.log('    ' + r.name)
}
process.exit(failed.length ? 1 : 0)
