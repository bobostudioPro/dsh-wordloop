// 临时压测：对比宿主元数据路由的延迟（用它自己的测试宿主起真实 HTTP 服务）
//
//   node tools/.bench-routes.mjs
//
// 关注 /health 与 /install-info —— 这两个是面板头部与设置页签的必经之路，
// 早先因为 detectBrowsers() 里为每个浏览器启动一次 PowerShell 而高达 0.9–2.6s。

import { startTestHost, call } from '../dsh-plugin/test/host-server.mjs'

const host = await startTestHost({ noLlm: true })
const token = host.token
const base = host.base
console.log('测试宿主：' + base)

async function bench(path, rounds = 5) {
  const times = []
  let size = 0
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now()
    const res = await call(base + path, { token })
    const dt = performance.now() - t0
    times.push(dt)
    size = JSON.stringify(res.json).length
    if (res.status !== 200) return { path, error: 'HTTP ' + res.status }
  }
  times.sort((a, b) => a - b)
  return { path, min: times[0], median: times[Math.floor(rounds / 2)], max: times[times.length - 1], size }
}

// base 已包含 /english-l 前缀，这里只写路由后缀
const targets = ['/health', '/install-info', '/cards?limit=1000', '/stats?days=30']
const rows = []
for (const path of targets) rows.push(await bench(path))

console.log('')
for (const r of rows) {
  if (r.error) { console.log('  ' + r.path.padEnd(34) + ' ' + r.error); continue }
  console.log(
    '  ' + r.path.padEnd(34) +
    ' 最快 ' + r.min.toFixed(1).padStart(7) + ' ms' +
    '  中位 ' + r.median.toFixed(1).padStart(7) + ' ms' +
    '  ' + String(r.size).padStart(6) + ' bytes'
  )
}

// 顺带把探测结果的形状打出来，确认没退化成空
const info = await call(base + '/install-info', { token })
console.log('\nbrowsers: ' + JSON.stringify((info.json.browsers || []).map((b) => ({ id: b.id, version: b.version }))))

await host.close()
