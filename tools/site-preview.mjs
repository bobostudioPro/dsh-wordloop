// dsh-wordloop 落地页 — 可视验收：把页面按屏切片截图，便于逐屏审阅
//
//   node tools/site-preview.mjs
//
// 为什么切片而不是整页长图：整页图高度上万像素，看一眼就被压缩到读不出细节。
// 这里按视口高度切，每屏一张，桌面端与移动端各出一组。
//
// 产物：tools/.site-shots/desktop-N.png、mobile-N.png

import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { join, dirname, extname } from 'node:path'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const SITE_DIR = join(ROOT, 'docs')
const SITE = join(SITE_DIR, 'index.html')
const OUT = join(HERE, '.site-shots')
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const PROFILE = join(HERE, '.site-preview-profile-' + process.pid)
// --url <地址>：直接验收一个已部署的地址（生产环境渲染验收），不启本地服务
const LIVE_URL = (() => { const i = process.argv.indexOf('--url'); return i >= 0 ? process.argv[i + 1] : null })()
const OUT_DIR = LIVE_URL ? join(HERE, '.site-shots-live') : OUT
const KEY = LIVE_URL ? 'live-' : ''
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

if (!existsSync(CHROME)) {
  console.log('跳过落地页预览：本机没有 Chrome。')
  process.exit(0)
}

class Cdp {
  constructor(url) { this.id = 0; this.pending = new Map(); this.errors = []; this.url = url }
  async connect() {
    this.ws = new WebSocket(this.url)
    await new Promise((r, j) => { this.ws.addEventListener('open', r); this.ws.addEventListener('error', j) })
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(String(ev.data))
      if (m.method === 'Runtime.exceptionThrown') {
        this.errors.push(String((m.params.exceptionDetails.exception || {}).description || m.params.exceptionDetails.text).split('\n')[0])
      }
      if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') this.errors.push(String(m.params.entry.text).slice(0, 140))
      if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m.result !== undefined ? m.result : m); this.pending.delete(m.id) }
    })
  }
  send(method, params = {}) {
    const id = ++this.id
    return new Promise((res) => { this.pending.set(id, res); this.ws.send(JSON.stringify({ id, method, params })) })
  }
  close() { try { this.ws.close() } catch { /* ignore */ } }
}

rmSync(OUT_DIR, { recursive: true, force: true })
mkdirSync(OUT_DIR, { recursive: true })
rmSync(PROFILE, { recursive: true, force: true })
mkdirSync(PROFILE, { recursive: true })

const child = spawn(CHROME, [
  '--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + PROFILE,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu',
  '--allow-file-access-from-files', 'about:blank'
], { stdio: ['ignore', 'pipe', 'pipe'] })
let stderr = ''
child.stderr.on('data', (c) => { stderr += String(c) })

// server 在 try 外声明：否则 finally 里关不到它（而且**它会让 Node 事件循环一直活着**，
// 少一个 process.exit 脚本就永不退出 —— 真踩过，工具卡在后台）。
let server = null
let failed = false
try {
  let port = 0
  for (let i = 0; i < 160; i++) {
    if (existsSync(join(PROFILE, 'DevToolsActivePort'))) {
      port = Number(readFileSync(join(PROFILE, 'DevToolsActivePort'), 'utf8').split('\n')[0]); break
    }
    await sleep(250)
  }
  if (!port) throw new Error('Chrome 没起来：' + stderr.split('\n').slice(0, 2).join(' | '))
  const list = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
  const page = list.find((t) => t.type === 'page')
  const cdp = new Cdp(page.webSocketDebuggerUrl)
  await cdp.connect()
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')
  await cdp.send('Log.enable')

  // 用本地 HTTP 服务（而不是 file://）——Pages 就是这么服务的，
  // 这样才能真正抓到「引用 404 / MIME 不对」这类上线才会暴露的问题。
  const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png', '.ico': 'image/x-icon' }
  server = createServer((req, res) => {
    const rel = decodeURIComponent(String(req.url || '/').split('?')[0])
    const file = join(SITE_DIR, rel === '/' ? 'index.html' : rel.replace(/^\/+/, ''))
    if (!file.startsWith(SITE_DIR) || !existsSync(file) || !statSync(file).isFile()) {
      console.log('  ! 404 ' + rel)   // 页面上有引错路径会在这里现形
      res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return
    }
    res.writeHead(200, { 'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream' })
    res.end(readFileSync(file))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const url = LIVE_URL || ('http://127.0.0.1:' + server.address().port + '/')

  async function captureSet(label, width, height, scale) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: label === 'mobile' })
    await cdp.send('Page.navigate', { url })
    await sleep(900)
    // 触发所有滚动揭示动画（否则截图里下半页全是透明的）
    await cdp.send('Runtime.evaluate', {
      expression: `(async () => {
        const step = Math.round(window.innerHeight * 0.8);
        for (let y = 0; y < document.body.scrollHeight; y += step) { window.scrollTo(0, y); await new Promise(r => setTimeout(r, 90)) }
        window.scrollTo(0, 0);
        // 截图专用处理（都是取样问题，不是页面问题）：
        //  · 揭示动画直接落地，否则拍到 opacity:0 的空白屏
        //  · 所有图片改成立即加载并等它们完成，否则离屏截图里 lazy 图是空的
        //  · 冻结过渡动画，否则每次 captureScreenshot 重绘会拍到动画中间帧
        document.querySelectorAll('.reveal').forEach(el => { el.classList.add('in'); el.style.transitionDelay = '0ms' });
        document.querySelectorAll('img[loading="lazy"]').forEach(img => { img.loading = 'eager' });
        await Promise.all(Array.from(document.images).map(img => img.complete ? null : new Promise(r => { img.onload = r; img.onerror = r })));
        const freeze = document.createElement('style');
        freeze.textContent = '*,*::before,*::after{transition:none !important;animation:none !important}';
        document.head.appendChild(freeze);
        await new Promise(r => setTimeout(r, 500));
        return document.body.scrollHeight;
      })()`,
      awaitPromise: true, returnByValue: true
    })
    await sleep(400)
    const heightRes = await cdp.send('Runtime.evaluate', { expression: 'document.documentElement.scrollHeight', returnByValue: true })
    const total = (heightRes && heightRes.result && heightRes.result.value) || height
    const slices = Math.ceil(total / height)
    console.log('  ' + label + '：' + width + '×' + height + ' @' + scale + 'x，内容高 ' + total + 'px → ' + slices + ' 屏')
    for (let i = 0; i < slices; i++) {
      const y = i * height
      const h = Math.min(height, total - y)
      const shot = await cdp.send('Page.captureScreenshot', {
        format: 'png', captureBeyondViewport: true,
        clip: { x: 0, y, width, height: h, scale }
      })
      const file = join(OUT_DIR, KEY + label + '-' + (i + 1) + '.png')
      writeFileSync(file, Buffer.from(shot.data, 'base64'))
      console.log('    ' + KEY + label + '-' + (i + 1) + '.png')
    }
    return slices
  }

  console.log('\n截图：')
  const desktopSlices = await captureSet('desktop', 1280, 900, 1)
  const mobileSlices = await captureSet('mobile', 390, 844, 2)

  // 控制台不该有报错（外部资源 404、脚本异常都会在这里冒出来）
  const errors = cdp.errors.filter((e) => !/favicon/i.test(e))
  console.log('\n控制台错误：' + (errors.length ? '' : '无'))
  for (const e of errors.slice(0, 8)) console.log('  ! ' + e)
  if (errors.length) failed = true

  console.log('\n' + (LIVE_URL ? '线上地址：' + LIVE_URL : '本地') + '　桌面 ' + desktopSlices + ' 屏 + 移动 ' + mobileSlices + ' 屏 → ' + OUT_DIR)
  cdp.close()
} catch (e) {
  console.error('预览失败：' + (e && e.stack ? e.stack : e))
  failed = true
} finally {
  spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  await sleep(400)
  try { rmSync(PROFILE, { recursive: true, force: true }) } catch { /* 可能被占用 */ }
  try { if (server) server.close() } catch { /* 已关 */ }
}

console.log('')
if (failed) { console.log('落地页预览：有问题需修'); process.exit(1) }
console.log('落地页预览：完成 ✓')
process.exit(0)
