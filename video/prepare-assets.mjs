// dsh-wordloop 宣传片 — 素材准备（把真实界面拆成可编排的图层）
//
//   node video/prepare-assets.mjs
//
// 为什么需要这一步：宣传片里要让词卡「弹」出来、让高亮扫过单词，就必须有
// **分开的图层** —— 一张没有卡片的干净文章页 + 一张**透明背景**的词卡 PNG。
// 直接拿现成的整页截图（docs/assets/hero-overlay.webp）是做不到的：卡片已经焊在图上。
//
// 做法：真 Chrome + 真扩展 + 真文章页 + 真实选区与 mouseup 触发查词管线，然后
//   1) 没有卡片时先截一张干净文章页
//   2) 出卡后把页面背景设为透明、隐藏文章内容，只把 shadow DOM 里的卡片截下来（带 alpha）
//   3) 记录被选单词的位置（供高亮扫过用）
//
// 产物：video/assets/article.png、card.png、asset-meta.json

import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const DIST = join(ROOT, 'extension', 'dist')
const OUT = join(HERE, 'assets')
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const PROFILE = join(HERE, '.prep-profile-' + process.pid + '-' + Date.now())
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const TARGET = 'subtle'          // 必须在扩展内置 CET4/CET6 词表里
const PAGE_W = 1400
const PAGE_H = 880

// 文章页：与落地页同一套排版（品牌一致），但刻意留出卡片出现的空间
const ARTICLE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8" />
<title>Why Spaced Repetition Works — Memory Notes</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #fbfaf8; color: #16161a;
         font-family: -apple-system, "Segoe UI", "Iowan Old Style", Georgia, serif; }
  header { display: flex; align-items: center; gap: 12px; padding: 20px 56px;
           border-bottom: 1px solid #ecebe7; background: #fff; }
  .brand { display: flex; align-items: center; gap: 9px; font-weight: 700; font-size: 16px;
           font-family: -apple-system, "Segoe UI", sans-serif; letter-spacing: -.01em; }
  .brand i { width: 24px; height: 24px; border-radius: 7px; background: #16161a; display: inline-block; }
  nav { margin-left: auto; display: flex; gap: 24px; font-size: 14px; color: #6b6b76;
        font-family: -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 760px; margin: 0 auto; padding: 66px 24px 120px; }
  .kicker { font-family: -apple-system, "Segoe UI", sans-serif; font-size: 12.5px; font-weight: 650;
            letter-spacing: .12em; text-transform: uppercase; color: #9a6b3f; }
  h1 { font-size: 46px; line-height: 1.16; margin: 14px 0 12px; letter-spacing: -.02em; }
  .byline { font-family: -apple-system, "Segoe UI", sans-serif; font-size: 13.5px; color: #8a8a94;
            display: flex; gap: 10px; align-items: center; margin-bottom: 32px; }
  .byline i { width: 28px; height: 28px; border-radius: 50%; background: #ddd8d0; display: inline-block; }
  p { font-size: 20px; line-height: 1.78; margin: 0 0 24px; color: #23232a; }
  p.lead { font-size: 22px; color: #16161a; }
  h2 { font-family: -apple-system, "Segoe UI", sans-serif; font-size: 21px; margin: 36px 0 14px; }
  .note { font-family: -apple-system, "Segoe UI", sans-serif; font-size: 14px; color: #6b6b76;
          background: #f3f1ec; border-radius: 10px; padding: 15px 17px; }
</style></head>
<body>
  <header>
    <span class="brand"><i></i> Memory Notes</span>
    <nav><span>Essays</span><span>Research</span><span>About</span></nav>
  </header>
  <main>
    <div class="kicker">Learning Science</div>
    <h1>Why spaced repetition beats re-reading</h1>
    <div class="byline"><i></i><span>By A. Reader</span><span>·</span><span>8 min read</span></div>

    <p class="lead">Most people study by reading the same page again and again. It feels productive,
      and it is almost worthless — the familiarity you build is not the same thing as recall.</p>

    <p>If you have ever highlighted a page in three colours and still forgotten everything on it,
      you already know the feeling. The fix is not more effort — it is better timing.</p>

    <p>The <span id="target">subtle</span> problem with re-reading is that recognition is easy. When the
      answer is sitting in front of you, your brain never has to retrieve it, and retrieval is the
      only thing that actually strengthens a memory.</p>

    <h2>Make it slightly hard</h2>
    <p>Spaced repetition works because it schedules the moment you are about to forget. Each time you
      pull a word back from the edge of forgetting, the trace gets a little more durable.</p>

    <div class="note">Try it: highlight any word on this page and see what happens.</div>
  </main>
</body></html>`

class Cdp {
  constructor(url) { this.id = 0; this.pending = new Map(); this.events = []; this.url = url }
  async connect() {
    this.ws = new WebSocket(this.url)
    await new Promise((r, j) => { this.ws.addEventListener('open', r); this.ws.addEventListener('error', j) })
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(String(ev.data))
      if (m.method) this.events.push(m)
      if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m.result !== undefined ? m.result : m); this.pending.delete(m.id) }
    })
  }
  send(method, params = {}) {
    const id = ++this.id
    return new Promise((res) => { this.pending.set(id, res); this.ws.send(JSON.stringify({ id, method, params })) })
  }
  close() { try { this.ws.close() } catch { /* ignore */ } }
}

const server = createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  response.end(ARTICLE)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const pageUrl = 'http://127.0.0.1:' + server.address().port + '/'

if (!existsSync(CHROME)) { console.log('跳过素材准备：本机没有 Chrome。'); server.close(); process.exit(0) }
if (!existsSync(join(DIST, 'manifest.json'))) { console.error('先运行 node tools/build-extension.mjs'); server.close(); process.exit(2) }

mkdirSync(OUT, { recursive: true })
rmSync(PROFILE, { recursive: true, force: true })
mkdirSync(PROFILE, { recursive: true })

const child = spawn(CHROME, [
  '--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + PROFILE,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu',
  '--enable-unsafe-extension-debugging', '--force-device-scale-factor=2',
  '--window-size=' + PAGE_W + ',' + PAGE_H, 'about:blank'
], { stdio: ['ignore', 'pipe', 'pipe'] })
let stderr = ''
child.stderr.on('data', (c) => { stderr += String(c) })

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

  const version = await (await fetch('http://127.0.0.1:' + port + '/json/version')).json()
  const browser = new Cdp(version.webSocketDebuggerUrl)
  await browser.connect()
  const loaded = await browser.send('Extensions.loadUnpacked', { path: DIST })
  const extId = loaded && loaded.id
  if (!extId) throw new Error('扩展装载失败')
  console.log('扩展 ID：' + extId)

  // 预置一条完整查词缓存：本机直连 dictionaryapi.dev 不通，否则卡片会停在「补全中…」
  {
    const seeder = await browser.send('Target.createTarget', { url: 'chrome-extension://' + extId + '/src/options.html' })
    await sleep(1200)
    const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
    const extPage = pages.find((t) => t.type === 'page' && String(t.url).includes('chrome-extension://' + extId))
    if (!extPage) throw new Error('打不开扩展页面，无法预置缓存')
    const seedCdp = new Cdp(extPage.webSocketDebuggerUrl)
    await seedCdp.connect()
    await seedCdp.send('Runtime.enable')
    const seeded = await seedCdp.send('Runtime.evaluate', {
      awaitPromise: true, returnByValue: true,
      expression: `(async () => {
        const KEY = 'cache:w:${TARGET}|word'
        const data = {
          text: '${TARGET}', kind: 'word', lemma: '${TARGET}', pos: 'a.',
          phonetic: { us: 'ˈsʌtl', uk: 'ˈsʌtl', audio: {} },
          defs: [
            { pos: 'a.', zh: '敏锐的，精细的，微妙的', en: 'Hard to grasp; not obvious or easily understood' },
            { pos: 'a.', zh: '巧妙的，不易察觉的', en: 'Cleverly contrived; working in a hidden way' }
          ],
          examples: [{ en: 'The difference is subtle, but you can hear it if you listen carefully.', zh: '差别很细微，但仔细听还是能听出来。' }],
          translation: '', tag: 'CET6', tags: ['CET6'], source: 'dict-api', via: 'cache', elapsedMs: 0
        }
        const db = await new Promise((res, rej) => { const r = indexedDB.open('english-learning', 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
        await new Promise((res, rej) => {
          const tx = db.transaction('meta', 'readwrite')
          tx.objectStore('meta').put({ key: KEY, value: { at: Date.now(), ttl: 30 * 86400000, data } })
          tx.oncomplete = res; tx.onerror = () => rej(tx.error)
        })
        return 'seeded'
      })()`
    })
    console.log('预置查词缓存：' + (seeded && seeded.result ? seeded.result.value : '失败'))
    seedCdp.close()
    await browser.send('Target.closeTarget', { targetId: seeder.targetId }).catch(() => {})
  }

  await browser.send('Target.createTarget', { url: pageUrl })
  await sleep(2200)

  let target = null
  for (let i = 0; i < 40 && !target; i++) {
    const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
    target = pages.find((t) => t.type === 'page' && String(t.url).startsWith('http://127.0.0.1:'))
    if (!target) await sleep(300)
  }
  if (!target) throw new Error('找不到文章页 target')

  const cdp = new Cdp(target.webSocketDebuggerUrl)
  await cdp.connect()
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')

  let worldId = null
  for (let i = 0; i < 30 && !worldId; i++) {
    for (const ev of cdp.events.filter((e) => e.method === 'Runtime.executionContextCreated')) {
      const ctx = ev.params.context
      if (!String(ctx.origin || '').startsWith('chrome-extension://')) continue
      try {
        const probe = await cdp.send('Runtime.evaluate', {
          expression: 'typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id ? chrome.runtime.id : ""',
          returnByValue: true, contextId: ctx.id
        })
        if (probe && probe.result && probe.result.value) { worldId = ctx.id; break }
      } catch { /* 该上下文不可求值 */ }
    }
    if (!worldId) await sleep(400)
  }
  if (!worldId) throw new Error('找不到 content script 的隔离世界')
  const inWorld = async (expression) => {
    const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, contextId: worldId })
    if (r && r.exceptionDetails) throw new Error('隔离世界求值失败：' + String(r.exceptionDetails.text))
    return r && r.result ? r.result.value : null
  }

  await inWorld(`(async () => {
    for (let i = 0; i < 40; i++) { if (window.__englishLearning && window.__englishLearning.ready) return 'ready'; await new Promise(r => setTimeout(r, 200)) }
    return 'timeout'
  })()`)

  // ── 1) 干净文章页（无卡片、无选区）─────────────────────────────────────
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: PAGE_W, height: PAGE_H, deviceScaleFactor: 2, mobile: false })
  await sleep(400)
  const clean = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: PAGE_W, height: PAGE_H, scale: 2 } })
  writeFileSync(join(OUT, 'article.png'), Buffer.from(clean.data, 'base64'))
  console.log('✓ article.png  ' + Math.round(statSync(join(OUT, 'article.png')).size / 1024) + ' KB  (' + PAGE_W + '×' + PAGE_H + ' @2x)')

  // 记录目标词位置（供高亮扫过用），单位是页面 CSS 像素
  const wordRect = await cdp.send('Runtime.evaluate', {
    returnByValue: true,
    expression: `(() => { const el = document.getElementById('target'); const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height,
               page: { w: ${PAGE_W}, h: ${PAGE_H} } } })()`
  })
  const word = wordRect.result.value

  // ── 2) 真实选区 + mouseup 触发查词，然后截**透明背景**的词卡 ───────────
  await inWorld(`(() => {
    const el = document.getElementById('target');
    const range = document.createRange(); range.selectNodeContents(el);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    const rect = range.getBoundingClientRect();
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true,
      clientX: Math.round(rect.left + rect.width / 2), clientY: Math.round(rect.top + rect.height / 2) }));
    return sel.toString();
  })()`)
  // 等卡片渲染 + 预置缓存命中（不再是「补全中…」）
  for (let i = 0; i < 12; i++) {
    await sleep(700)
    const s = await inWorld(`(function(){
      const dbg = window.__englishLearning;
      const panel = dbg && dbg.shadow ? dbg.shadow.querySelector('.panel') : null;
      return panel ? (panel.textContent.includes('补全中') ? 'enriching' : 'ready') : 'none';
    })()`)
    if (s === 'ready') { console.log('卡片已就绪（等了 ' + ((i + 1) * 0.7).toFixed(1) + 's）'); break }
  }

  const cardRect = await inWorld(`(function(){
    const dbg = window.__englishLearning;
    const wrap = dbg && dbg.shadow ? dbg.shadow.querySelector('.wrap') : null;
    if (!wrap) return null;
    const r = wrap.getBoundingClientRect();
    return JSON.stringify({ x: r.left, y: r.top, w: r.width, h: r.height });
  })()`)
  const card = JSON.parse(String(cardRect))
  console.log('卡片位置：' + JSON.stringify(card))

  // 截**带 alpha** 的词卡：Chrome 的 setDefaultBackgroundColorOverride 在
  // captureBeyondViewport 下不保证输出透明通道（实测得到 colorType=2）。
  // 改用可靠得多的**双背景抠图**：同一张卡片在黑底、白底各截一次，逐像素解出
  //   A = C·a            （黑底）
  //   B = C·a + 255(1-a) （白底）
  //   ⇒ a = 1 - (B-A)/255，C = A/a
  // 这样连 box-shadow 的半透明投影都能正确还原，而不是被烧成灰色。
  const pad = 22
  const clip = {
    x: Math.max(0, card.x - pad),
    y: Math.max(0, card.y - pad),
    width: card.w + pad * 2,
    height: card.h + pad * 2,
    scale: 2
  }
  const setPageBg = async (hex) => {
    await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        let s = document.getElementById('__matte__');
        if (!s) { s = document.createElement('style'); s.id = '__matte__'; document.documentElement.appendChild(s) }
        s.textContent = 'html,body{background:${hex} !important;visibility:hidden} ' +
                        'html{visibility:visible}';
        return getComputedStyle(document.documentElement).backgroundColor;
      })()`
    })
    await sleep(260)
  }
  const captureTo = async (file) => {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip })
    writeFileSync(join(OUT, file), Buffer.from(shot.data, 'base64'))
    return Math.round(statSync(join(OUT, file)).size / 1024)
  }

  await setPageBg('#000000')
  console.log('  黑底 ' + await captureTo('card-black.png') + ' KB')
  await setPageBg('#ffffff')
  console.log('  白底 ' + await captureTo('card-white.png') + ' KB')

  // 用 numpy + Pillow 解 alpha（脚本路径可按需用 PYTHON 环境变量覆盖）
  const py = process.env.PYTHON || [
    'C:\\Users\\bobostudio\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\python\\python.exe',
    'python', 'python3'
  ].find((p) => p === 'python' || p === 'python3' || existsSync(p))
  const matte = spawnSync(py, [join(HERE, 'matte.py'), join(OUT, 'card-black.png'), join(OUT, 'card-white.png'), join(OUT, 'card.png')], { encoding: 'utf8' })
  if (matte.status !== 0) throw new Error('抠图失败：' + (matte.stderr || matte.stdout || 'no output'))
  console.log('✓ card.png     ' + Math.round(statSync(join(OUT, 'card.png')).size / 1024) + ' KB  (双背景抠图，含 alpha)')
  console.log('  ' + String(matte.stdout || '').trim().split('\n').join('\n  '))

  // 拍完不看等于没测：确认真的带 alpha 通道
  const png = readFileSync(join(OUT, 'card.png'))
  const colorType = png[25]
  console.log('  PNG colorType=' + colorType + (colorType === 6 ? ' (RGBA ✓)' : ' (不含 alpha ✗)'))
  if (colorType !== 6) failed = true

  writeFileSync(join(OUT, 'asset-meta.json'), JSON.stringify({
    target: TARGET,
    page: { w: PAGE_W, h: PAGE_H, scale: 2 },
    word: { x: word.x, y: word.y, w: word.w, h: word.h },
    card: { x: card.x, y: card.y, w: card.w, h: card.h, pad },
    generatedAt: new Date().toISOString()
  }, null, 2) + '\n', 'utf8')
  console.log('✓ asset-meta.json')

  cdp.close()
  browser.close()
} catch (e) {
  console.error('素材准备失败：' + (e && e.stack ? e.stack : e))
  failed = true
} finally {
  spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  await sleep(400)
  try { rmSync(PROFILE, { recursive: true, force: true }) } catch { /* 进程没退干净时会被锁 */ }
  server.close()
}

process.exit(failed ? 1 : 0)
