// dsh-wordloop 宣传片 — 逐帧渲染器
//
//   node video/render-frames.mjs                    整片渲染 → video/out/video-silent.mp4
//   node video/render-frames.mjs --only 1.2,7.0,15 只出几个关键帧到 video/out/preview/
//   node video/render-frames.mjs --range 0,5 --fps 30
//
// 思路（就是「AI 写代码 → 画出画面 → 导出视频」这条链路的中间三步）：
//   无头 Chrome 打开舞台 → 逐帧 window.seek(t) → 截图 → **直接管道喂给 ffmpeg**。
// 不落盘的原因很实在：1080p PNG 一帧 1–3MB，1152 帧就是几个 GB，而管道是零成本。
//
// 关键细节：每帧 seek 之后等两次 requestAnimationFrame 再截图 —— 保证样式已经
// 布局+绘制完成。少这一次等待，会偶发拍到上一帧（渲染视频最典型的"鬼影" bug）。

import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, dirname, extname, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const OUT = join(HERE, 'out')
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const FFMPEG = process.env.FFMPEG || 'D:\\ffmpeg\\bin\\ffmpeg.exe'
const PROFILE = join(HERE, '.render-profile-' + process.pid)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const argv = process.argv.slice(2)
const arg = (name, dflt) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt }
const ONLY = arg('only', null)
const EVAL = arg('eval', null)
const RANGE = arg('range', null)
const FPS = Number(arg('fps', 0)) || null
const SCALE = Number(arg('scale', 0)) || 1
const OUT_FILE = arg('out', join(OUT, 'video-silent.mp4'))
const CRF = arg('crf', '16')

if (!existsSync(CHROME)) { console.log('跳过渲染：本机没有 Chrome。'); process.exit(0) }
if (!ONLY && !existsSync(FFMPEG)) { console.error('找不到 ffmpeg：' + FFMPEG + '（可用 FFMPEG 环境变量指定）'); process.exit(2) }

// ── 静态服务：仓库根为根目录，这样 /video/assets 与 /docs/assets 都能取到 ──
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml' }
const server = createServer((req, res) => {
  const rel = decodeURIComponent(String(req.url || '/').split('?')[0])
  const file = normalize(join(ROOT, rel.replace(/^\/+/, '')))
  if (!file.startsWith(ROOT) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404); res.end('404'); return
  }
  res.writeHead(200, { 'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' })
  res.end(readFileSync(file))
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = 'http://127.0.0.1:' + server.address().port

const timeline = JSON.parse(readFileSync(join(HERE, 'timeline.json'), 'utf8'))
const W = timeline.width * SCALE
const H = timeline.height * SCALE
const fps = FPS || timeline.fps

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
      if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m.result !== undefined ? m.result : m); this.pending.delete(m.id) }
    })
  }
  send(method, params = {}) {
    const id = ++this.id
    return new Promise((res) => { this.pending.set(id, res); this.ws.send(JSON.stringify({ id, method, params })) })
  }
  close() { try { this.ws.close() } catch { /* ignore */ } }
}

rmSync(PROFILE, { recursive: true, force: true })
mkdirSync(PROFILE, { recursive: true })
mkdirSync(OUT, { recursive: true })

const child = spawn(CHROME, [
  '--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + PROFILE,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  '--force-device-scale-factor=' + SCALE, '--font-render-hinting=none',
  '--window-size=' + W + ',' + H, 'about:blank'
], { stdio: ['ignore', 'pipe', 'pipe'] })
let stderr = ''
child.stderr.on('data', (c) => { stderr += String(c) })

let ff = null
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
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: SCALE, mobile: false })

  await cdp.send('Page.navigate', { url: base + '/video/index.html' })
  // 等舞台就绪（素材 + 时间线都拿到）
  const ready = await cdp.send('Runtime.evaluate', {
    awaitPromise: true, returnByValue: true,
    expression: `(async () => {
      for (let i = 0; i < 200; i++) {
        if (window.__ready) return 'ready'
        if (window.__error) return 'ERROR: ' + window.__error
        await new Promise(r => setTimeout(r, 100))
      }
      return 'timeout'
    })()`
  })
  const readyVal = ready && ready.result ? ready.result.value : null
  if (readyVal !== 'ready') throw new Error('舞台未就绪：' + readyVal)
  console.log('舞台就绪 ' + W + '×' + H + ' @' + fps + 'fps，总时长 ' + timeline.total + 's')

  // 等所有图片解码 + 字体就绪（否则前几帧会拍到未加载的图）
  await cdp.send('Runtime.evaluate', {
    awaitPromise: true, returnByValue: true,
    expression: `(async () => {
      await Promise.all(Array.from(document.images).map(img => img.complete ? null : new Promise(r => { img.onload = r; img.onerror = r })))
      if (document.fonts && document.fonts.ready) await document.fonts.ready
      return 'assets-ready'
    })()`
  })

  const seekAndPaint = async (t) => {
    await cdp.send('Runtime.evaluate', {
      awaitPromise: true, returnByValue: true,
      expression: `(async () => {
        window.seek(${t.toFixed(4)});
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        return 1;
      })()`
    })
  }
  const shot = async () => {
    const r = await cdp.send('Page.captureScreenshot', { format: 'png' })
    return Buffer.from(r.data, 'base64')
  }

  if (EVAL) {
    await seekAndPaint(Number(arg('at', '2.6')))
    const r = await cdp.send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: EVAL })
    console.log(JSON.stringify(r && r.result ? r.result.value : r, null, 2))
    cdp.close()
  } else

  // ── 关键帧预览模式 ─────────────────────────────────────────────────────
  if (ONLY) {
    const times = ONLY.split(',').map((s) => Number(s.trim())).filter((n) => !Number.isNaN(n))
    const dir = join(OUT, 'preview')
    mkdirSync(dir, { recursive: true })
    for (const t of times) {
      await seekAndPaint(t)
      const buf = await shot()
      const file = join(dir, 't' + String(t).replace('.', '_') + '.png')
      writeFileSync(file, buf)
      console.log('  ✓ ' + file + '  (' + Math.round(buf.length / 1024) + ' KB)')
    }
    if (cdp.errors.length) { console.log('  页面异常：'); cdp.errors.slice(0, 5).forEach((e) => console.log('    ! ' + e)) }
    cdp.close()
  } else {
    // ── 整片渲染：管道给 ffmpeg ──────────────────────────────────────────
    let from = 0, to = timeline.total
    if (RANGE) { const [a, b] = RANGE.split(',').map(Number); from = a; to = b }
    const totalFrames = Math.round((to - from) * fps)
    console.log('渲染 ' + totalFrames + ' 帧 → ' + OUT_FILE)

    ff = spawn(FFMPEG, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'png', '-i', '-',
      '-c:v', 'libx264', '-preset', 'slow', '-crf', CRF,
      '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
      OUT_FILE
    ], { stdio: ['pipe', 'inherit', 'inherit'] })
    const ffDone = once(ff, 'close')

    const t0 = Date.now()
    for (let i = 0; i < totalFrames; i++) {
      const t = from + i / fps
      await seekAndPaint(t)
      const buf = await shot()
      if (!ff.stdin.write(buf)) await once(ff.stdin, 'drain')
      if ((i + 1) % 60 === 0 || i === totalFrames - 1) {
        const el = (Date.now() - t0) / 1000
        const rate = (i + 1) / el
        const left = (totalFrames - i - 1) / rate
        console.log(`  ${String(i + 1).padStart(4)}/${totalFrames}  ${rate.toFixed(1)} 帧/秒  预计剩余 ${Math.round(left)}s`)
      }
    }
    ff.stdin.end()
    const [code] = await ffDone
    if (code !== 0) throw new Error('ffmpeg 退出码 ' + code)
    const size = Math.round(statSync(OUT_FILE).size / 1024 / 1024 * 10) / 10
    console.log('✓ ' + OUT_FILE + '  (' + size + ' MB)')
    if (cdp.errors.length) {
      console.log('页面异常（应为空）：')
      cdp.errors.slice(0, 8).forEach((e) => console.log('  ! ' + e))
      failed = true
    }
    cdp.close()
  }
} catch (e) {
  console.error('渲染失败：' + (e && e.stack ? e.stack : e))
  failed = true
} finally {
  if (ff && !ff.killed) { try { ff.kill() } catch { /* 已退出 */ } }
  spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  await sleep(400)
  try { rmSync(PROFILE, { recursive: true, force: true }) } catch { /* 可能被锁 */ }
  server.close()
}

process.exit(failed ? 1 : 0)
