// dsh-wordloop — 生成落地页的宣传素材（真实扩展渲染，不是示意图）
//
//   node tools/site-assets.mjs
//
// 为什么不用手画的 mock：落地页上最有说服力的是**真实界面**。这个脚本启动真实 Chrome、
// 装载 extension/dist、打开一个排版讲究的文章页，在扩展的隔离世界里触发真实查词管线，
// 然后把「划词浮层压在文章上」的画面截下来。任何 mock 都做不到这种可信度。
//
// 产物：docs/assets/hero-overlay.webp
//
// ⚠ 必须在**扩展的隔离世界**（chrome-extension:// origin）里求值才能拿到
//   window.__englishLearning —— 在主世界读永远是 undefined（踩过）。

import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const DIST = join(ROOT, 'extension', 'dist')
const SITE_DIR = join(ROOT, 'docs', 'assets')
// 生成社交卡时用到的临时 HTML 落在这里（已被 .gitignore 覆盖）
const SHOT_DIR = join(HERE, '.site-shots')
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const PROFILE = join(HERE, '.site-profile-' + process.pid + '-' + Date.now())
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 被划的词必须在**内置 CET4/CET6 词表**里，否则会走到「本地词表没有这个词」分支，
// 截图就变成错误态了（subtle 在表内，且释义/例句都丰富，实测过）。
const TARGET = 'subtle'

// ── 文章页：排版讲究、内容与该产品同主题（记忆 / 学习） ─────────────────────
const ARTICLE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8" />
<title>Why Spaced Repetition Works — Memory Notes</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0; background: #fbfaf8; color: #16161a;
    font-family: -apple-system, "Segoe UI", "Iowan Old Style", Georgia, serif;
  }
  header {
    display: flex; align-items: center; gap: 12px; padding: 18px 48px;
    border-bottom: 1px solid #ecebe7; background: #fff;
  }
  .brand { display: flex; align-items: center; gap: 9px; font-weight: 700; font-size: 15px;
           font-family: -apple-system, "Segoe UI", sans-serif; letter-spacing: -.01em; }
  .brand i { width: 22px; height: 22px; border-radius: 6px; background: #16161a; display: inline-block; }
  nav { margin-left: auto; display: flex; gap: 22px; font-size: 13.5px; color: #6b6b76;
        font-family: -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 680px; margin: 0 auto; padding: 64px 24px 90px; }
  .kicker { font-family: -apple-system, "Segoe UI", sans-serif; font-size: 12px; font-weight: 650;
            letter-spacing: .12em; text-transform: uppercase; color: #9a6b3f; }
  h1 { font-size: 42px; line-height: 1.18; margin: 14px 0 12px; letter-spacing: -.02em; }
  .byline { font-family: -apple-system, "Segoe UI", sans-serif; font-size: 13px; color: #8a8a94;
            display: flex; gap: 10px; align-items: center; margin-bottom: 30px; }
  .byline i { width: 26px; height: 26px; border-radius: 50%; background: #ddd8d0; display: inline-block; }
  p { font-size: 19px; line-height: 1.78; margin: 0 0 22px; color: #23232a; }
  p.lead { font-size: 21px; color: #16161a; }
  h2 { font-family: -apple-system, "Segoe UI", sans-serif; font-size: 20px; margin: 34px 0 12px; }
  .note { font-family: -apple-system, "Segoe UI", sans-serif; font-size: 13.5px; color: #6b6b76;
          background: #f3f1ec; border-radius: 10px; padding: 14px 16px; }
  blockquote { margin: 0 0 22px; padding-left: 18px; border-left: 3px solid #e2ded6;
               font-size: 18px; color: #4a4a52; font-style: italic; }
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

    <blockquote>“The best time to review something is right before you would have forgotten it.”</blockquote>

    <p>That is why a queue of cards beats a beautifully organised list of words you meant to learn.
      The list waits for you; the queue finds you — two minutes before the memory would have faded.</p>

    <div class="note">Try it: highlight any word on this page and see what happens.</div>
  </main>
</body></html>`

// ── 1. 起一个只服务这篇文章的本地服务器 ────────────────────────────────────
const server = createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  response.end(ARTICLE)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const pageUrl = 'http://127.0.0.1:' + server.address().port + '/'

if (!existsSync(CHROME)) {
  console.log('跳过宣传素材：本机没有 Chrome。')
  server.close()
  process.exit(0)
}
if (!existsSync(join(DIST, 'manifest.json'))) {
  console.error('extension/dist 不存在，先运行 node tools/build-extension.mjs')
  server.close()
  process.exit(2)
}

// ── 2. CDP 客户端 ──────────────────────────────────────────────────────────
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
  send(method, params = {}, sessionId) {
    const id = ++this.id
    return new Promise((res) => { this.pending.set(id, res); this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params })) })
  }
  close() { try { this.ws.close() } catch { /* ignore */ } }
}

mkdirSync(SITE_DIR, { recursive: true })
mkdirSync(SHOT_DIR, { recursive: true })
rmSync(PROFILE, { recursive: true, force: true })
mkdirSync(PROFILE, { recursive: true })

const child = spawn(CHROME, [
  '--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + PROFILE,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu',
  '--enable-unsafe-extension-debugging', '--window-size=1120,760', 'about:blank'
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
  if (!extId) throw new Error('扩展装载失败：' + JSON.stringify(loaded))
  console.log('扩展 ID：' + extId)

  // ── 3.5 预置一条「已补全」的查词缓存 ──────────────────────────────────────
  // 目的：宣传图上不要出现「补全中…」这种半成品状态。本机直连 dictionaryapi.dev
  // 不通、宿主模型这条路在无头环境也没走通，所以主动把一条**完整的**结果写进
  // 扩展的查词缓存 —— 卡片会直接呈现音标 + 中英释义 + 例句，且不会触发补全。
  //
  // ⚠ 必须从**扩展自己的页面**里写：内容脚本的 IndexedDB 属于页面源（http://…），
  //   而扩展的库是 chrome-extension:// 源。这里开一个后台扩展到页面去写，写完关掉。
  {
    const seeder = await browser.send('Target.createTarget', { url: 'chrome-extension://' + extId + '/src/options.html' })
    await sleep(1200)
    const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
    const extPage = pages.find((t) => t.type === 'page' && String(t.url).includes('chrome-extension://' + extId))
    if (!extPage) throw new Error('打不开扩展页面，无法预置缓存')
    const seedCdp = new Cdp(extPage.webSocketDebuggerUrl)
    await seedCdp.connect()
    await seedCdp.send('Runtime.enable')
    const seedRes = await seedCdp.send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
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
        const db = await new Promise((res, rej) => {
          const r = indexedDB.open('english-learning', 1)
          r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error)
        })
        await new Promise((res, rej) => {
          const tx = db.transaction('meta', 'readwrite')
          tx.objectStore('meta').put({ key: KEY, value: { at: Date.now(), ttl: 30 * 86400000, data } })
          tx.oncomplete = res; tx.onerror = () => rej(tx.error)
        })
        const check = await new Promise((res, rej) => {
          const tx = db.transaction('meta', 'readonly')
          const rq = tx.objectStore('meta').get(KEY)
          rq.onsuccess = () => res(!!(rq.result && rq.result.value)); rq.onerror = () => rej(rq.error)
        })
        return check ? 'seeded' : 'failed'
      })()`
    })
    const seedValue = seedRes && seedRes.result ? seedRes.result.value : null
    console.log('预置完整查词缓存：' + seedValue)
    if (seedValue !== 'seeded') throw new Error('预置缓存失败：' + JSON.stringify(seedRes && seedRes.exceptionDetails))
    seedCdp.close()
    await browser.send('Target.closeTarget', { targetId: seeder.targetId }).catch(() => {})
  }

  await browser.send('Target.createTarget', { url: pageUrl })
  await sleep(2000)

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

  // ── 3. 找扩展的隔离世界（主世界读不到 __englishLearning）────────────────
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
  console.log('隔离世界：contextId=' + worldId)

  // ── 4. 走**真实用户路径**：选区 + mouseup ────────────────────────────────
  // 为什么不用调试钩子 `__englishLearning.lookup(text)`：钩子传了 forcedText，会走
  // `rect: lastRect || {left:40,...}` 那条分支 —— 浮层落在兜底位置（贴左边缘），
  // 画面看起来不像「从词上弹出来」。真实路径（currentSelection）才会用选区矩形定位。
  const ready = await inWorld(`(async () => {
    for (let i = 0; i < 40; i++) {
      if (window.__englishLearning && window.__englishLearning.ready) return 'ready'
      await new Promise((r) => setTimeout(r, 200))
    }
    return 'timeout'
  })()`)
  console.log('扩展就绪：' + ready)

  const selected = await inWorld(`(() => {
    const el = document.getElementById('target');
    if (!el) return 'no-target';
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    // 在同一个世界派发 mouseup：content script 的监听器注册在隔离世界，
    // 主世界派发的事件不会跨世界（E2E 里踩过）；这里在隔离世界求值，所以能触发。
    const rect = range.getBoundingClientRect();
    document.dispatchEvent(new MouseEvent('mouseup', {
      bubbles: true, cancelable: true,
      clientX: Math.round(rect.left + rect.width / 2),
      clientY: Math.round(rect.top + rect.height / 2)
    }));
    return sel.toString();
  })()`)
  console.log('已选中并派发 mouseup：' + JSON.stringify(selected))
  if (selected !== TARGET) throw new Error('选区不是目标词，实际为 ' + JSON.stringify(selected))

  // mouseup 监听器有 220ms 防抖，之后才查词。
  // 再等得久一点：本地词表 ~25ms 就出卡，但「补全中…」会被后台补全（联网词典 / 宿主模型）
  // 替换成英文释义与例句 —— 那张卡信息量更大，宣传图更值钱。等不到也不影响出图。
  for (let i = 0; i < 12; i++) {
    await sleep(1000)
    const state = await inWorld(`(function(){
      const dbg = window.__englishLearning;
      const panel = dbg && dbg.shadow ? dbg.shadow.querySelector('.panel') : null;
      const t = panel ? panel.textContent : '';
      return JSON.stringify({ has: !!panel, enriching: t.includes('补全中'), len: t.length });
    })()`)
    const s = JSON.parse(String(state))
    if (s.has && !s.enriching) { console.log('补全已完成（等了 ' + (i + 1) + 's）'); break }
    if (i === 11) console.log('补全未在 12s 内完成，按当前内容出图')
  }

  const layout = await inWorld(`(function(){
    const dbg = window.__englishLearning;
    const wrap = dbg && dbg.shadow ? dbg.shadow.querySelector('.wrap') : null;
    const panel = dbg && dbg.shadow ? dbg.shadow.querySelector('.panel') : null;
    const word = document.getElementById('target');
    const wr = word ? word.getBoundingClientRect() : null;
    return JSON.stringify({
      hasPanel: !!panel,
      card: wrap ? { left: Math.round(wrap.getBoundingClientRect().left), top: Math.round(wrap.getBoundingClientRect().top) } : null,
      word: wr ? { left: Math.round(wr.left), top: Math.round(wr.top), width: Math.round(wr.width) } : null,
      text: panel ? panel.textContent.replace(/\\s+/g, ' ').slice(0, 90) : 'NO-PANEL'
    });
  })()`)
  const info = JSON.parse(String(layout))
  console.log('浮层：' + JSON.stringify(info.card) + '  目标词：' + JSON.stringify(info.word))
  console.log('内容：' + info.text)
  if (!info.hasPanel) throw new Error('浮层没有渲染出来（真实路径未触发）')
  // 构图校验：浮层应当横向覆盖到目标词附近，而不是贴在视口左边缘
  if (info.card && info.word && info.card.left + 356 < info.word.left) {
    throw new Error('浮层没有跟随目标词定位：card.left=' + info.card.left + ' word.left=' + info.word.left)
  }

  // ── 5. 截图 ─────────────────────────────────────────────────────────────
  // 桌面：按落地页容器宽度出图（页面里 1:1 显示，卡片文字就是可读的）。
  // scale=1.5 让高分屏不发虚，体积也可控。
  const capture = await cdp.send('Page.captureScreenshot', {
    format: 'webp', quality: 92, captureBeyondViewport: true,
    clip: { x: 0, y: 0, width: 1120, height: 760, scale: 1.5 }
  })
  const out = join(SITE_DIR, 'hero-overlay.webp')
  writeFileSync(out, Buffer.from(capture.data, 'base64'))
  const kb = Math.round(statSync(out).size / 1024)
  console.log('\n✓ ' + out + '  (' + kb + ' KB, 1120×760 @1.5x)')
  if (kb < 20) failed = true

  // 窄屏：整张图缩到 390px 宽时词卡会小到读不清，所以另出一张**卡片特写**，
  // 由页面里的 <picture> 在窄屏切过去。裁到卡片四周，390px 下仍可读。
  const cardBox = info.card && info.word
    ? {
        x: Math.max(0, Math.round(info.card.left - 40)),
        y: Math.max(0, Math.round(info.card.top - 24)),
        w: Math.round(356 + 80),
        h: Math.round((info.word.top + info.word.width + 20) - info.card.top + 24)
      }
    : { x: 60, y: 220, w: 436, h: 400 }
  const capture2 = await cdp.send('Page.captureScreenshot', {
    format: 'webp', quality: 92, captureBeyondViewport: true,
    clip: { x: cardBox.x, y: cardBox.y, width: cardBox.w, height: cardBox.h, scale: 2.4 }
  })
  const out2 = join(SITE_DIR, 'hero-card.webp')
  writeFileSync(out2, Buffer.from(capture2.data, 'base64'))
  const kb2 = Math.round(statSync(out2).size / 1024)
  console.log('✓ ' + out2 + '  (' + kb2 + ' KB, ' + cardBox.w + '×' + cardBox.h + ' @2.4x，窄屏用)')
  if (kb2 < 10) failed = true

  // ── 6. 社交分享卡（og:image）────────────────────────────────────────────
  // 必须是**绝对 URL 的 PNG/JPG**：抓取器不解析相对路径，且部分平台不认 WebP。
  // 这里现画一张 1200×630 的品牌卡，用的是与落地页/宣传片同一套设计语言：
  // 温暖纸感底 + 森林墨绿 + 宋体大标题 + 橄榄绿手绘圈 + 印刷式硬偏移投影。
  const ogHtml = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; }
  body { width: 1200px; height: 630px; overflow: hidden; position: relative;
         font-family: 'PingFang SC', 'Microsoft YaHei', sans-serif;
         background: #f5f4ed; color: #202d24; }
  .glow { position: absolute; inset: -30% -10% auto -20%; height: 760px;
          background: radial-gradient(ellipse at 18% 30%, #e6e9d6b0, transparent 62%); }
  .row { position: relative; display: flex; align-items: center; height: 100%; padding: 0 68px; gap: 44px; }
  .copy { flex: 1; min-width: 0; }
  .brand { display: flex; align-items: center; gap: 12px; font: bold 25px Georgia, serif;
           letter-spacing: -.6px; margin-bottom: 26px; }
  .mark { width: 40px; height: 44px; display: grid; place-items: center; color: #2f6143;
          background: #e5eadb; border-radius: 10px 10px 14px 4px; }
  .mark svg { width: 24px; height: 24px; }
  h1 { font: 500 62px/1.24 'STSong', 'Songti SC', 'Noto Serif CJK SC', 'SimSun', serif;
       letter-spacing: -.055em; position: relative; display: inline-block; }
  h1 em { font-style: normal; color: #2f6143; }
  .loop { width: 300px; height: 34px; margin: 6px 0 0 6px; color: #94a84c; display: block; }
  p { margin-top: 22px; font-size: 21px; line-height: 1.7; color: #5d685e; max-width: 22em; }
  .shot { flex: 0 0 420px; width: 420px; min-width: 0; }
  /* 透明词卡 + 硬偏移印刷投影（与页面 .popup-note img 同一手法） */
  .shot img { display: block; width: 100%; height: auto;
              filter: drop-shadow(11px 13px 0 #d5ddc8); transform: rotate(1.5deg); }
  .foot { position: absolute; left: 68px; bottom: 40px; font: 15px 'Cascadia Code', Consolas, monospace;
          color: #697365; letter-spacing: .06em; }
</style></head>
<body>
  <div class="glow"></div>
  <div class="row">
    <div class="copy">
      <div class="brand"><span class="mark"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V2H6.5A2.5 2.5 0 0 0 4 4.5v15z"/><path d="M20 17v5H6.5a2.5 2.5 0 0 1 0-5"/></svg></span> dsh-wordloop</div>
      <h1>划一下，<br /><em>就记住。</em></h1>
      <svg class="loop" viewBox="0 0 300 46" preserveAspectRatio="none" aria-hidden="true"><path d="M8 30 C 58 6, 152 2, 248 13 C 270 16, 286 23, 292 32" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round"/></svg>
      <p>划词即发音翻译、一键收卡；<br />回到 DSH 用抽卡把词背下来。</p>
    </div>
    <div class="shot"><img src="file:///${join(ROOT, 'video', 'assets', 'card.png').replace(/\\/g, '/')}" alt="" /></div>
  </div>
  <div class="foot">dsh-wordloop.pages.dev</div>
</body></html>`
  const ogPath = join(SHOT_DIR, 'og-card.html')
  writeFileSync(ogPath, ogHtml, 'utf8')
  await cdp.send('Page.navigate', { url: 'file:///' + ogPath.replace(/\\/g, '/') })
  await sleep(700)
  const ogShot = await cdp.send('Page.captureScreenshot', {
    format: 'png', captureBeyondViewport: true,
    clip: { x: 0, y: 0, width: 1200, height: 630, scale: 2 }
  })
  const ogOut = join(SITE_DIR, 'og.png')
  writeFileSync(ogOut, Buffer.from(ogShot.data, 'base64'))
  const kbOg = Math.round(statSync(ogOut).size / 1024)
  console.log('✓ ' + ogOut + '  (' + kbOg + ' KB, 1200×630 @2x，社交分享用)')
  if (kbOg < 10) failed = true

  cdp.close()
  browser.close()
} catch (e) {
  console.error('宣传素材生成失败：' + (e && e.stack ? e.stack : e))
  failed = true
} finally {
  spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  await sleep(400)
  try { rmSync(PROFILE, { recursive: true, force: true }) } catch { /* 进程没退干净时会被锁 */ }
  server.close()
}

process.exit(failed ? 1 : 0)
