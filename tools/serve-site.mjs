// dsh-wordloop 落地页 — 本地预览服务
//
//   node tools/serve-site.mjs [port]     # 默认 8899
//
// 用途：GitHub Pages 暂时不可用（旧仓库所属账号的 Actions 被平台禁用）时，先在本地把页面看起来。
// 同时也是我自己验收的手段 —— 用 HTTP 而不是 file:// 打开，才能暴露引用 404 与 MIME 问题，
// 与 Pages 的服务方式一致。
//
// 会同时打印局域网地址：手机上打开就能核对窄屏排版（页面窄屏走卡片特写图）。

import { createServer } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, dirname, extname, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { networkInterfaces } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const SITE_DIR = join(HERE, '..', 'docs')
const port = Number(process.argv[2]) || 8899

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8'
}

const server = createServer((request, response) => {
  const rel = decodeURIComponent(String(request.url || '/').split('?')[0])
  // normalize + 前缀校验：挡住 ../../ 之类的目录穿越
  const target = normalize(join(SITE_DIR, rel === '/' ? 'index.html' : rel.replace(/^\/+/, '')))
  if (!target.startsWith(SITE_DIR) || !existsSync(target) || !statSync(target).isFile()) {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    response.end('404 ' + rel)
    console.log('  404 ' + rel)
    return
  }
  response.writeHead(200, {
    'content-type': MIME[extname(target).toLowerCase()] || 'application/octet-stream',
    'cache-control': 'no-store'
  })
  response.end(readFileSync(target))
  console.log('  200 ' + rel)
})

function lanAddress() {
  for (const list of Object.values(networkInterfaces())) {
    for (const item of list || []) {
      if (item.family === 'IPv4' && !item.internal) return item.address
    }
  }
  return null
}

server.listen(port, '0.0.0.0', () => {
  console.log('落地页预览服务已启动（Ctrl+C 停止）')
  console.log('  本机：  http://127.0.0.1:' + port + '/')
  const lan = lanAddress()
  if (lan) console.log('  局域网：http://' + lan + ':' + port + '/   （手机打开可核对窄屏排版）')
  console.log('  目录：  ' + SITE_DIR)
})
