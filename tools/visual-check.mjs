// english-learning — 视觉验收：把扩展的三个页面截图保存（含初始态与数据态）
//
//   node tools/visual-check.mjs
//
// 产出 tools/.e2e-shots/ 下：
//   popup-empty.png      弹窗（初始/无数据）
//   popup-data.png       弹窗（注入示例数据后）
//   options.png          设置页
//   study-empty.png      复习页（无待复习）
//   overlay.png          划词浮层（由 e2e-extension.mjs 产出，见那个脚本）

import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
// 可用 --src 参数指定加载源码目录（默认 dist；--src 用来验证「源码目录也能直接加载」）
const DIST = process.argv.includes('--src') ? join(ROOT, 'extension') : join(ROOT, 'extension', 'dist')
const SHOT_DIR = join(ROOT, 'tools', '.e2e-shots')
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const PROFILE = join(ROOT, 'tools', '.visual-profile')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

rmSync(PROFILE, { recursive: true, force: true })
mkdirSync(SHOT_DIR, { recursive: true })

class Cdp {
  constructor(url) { this.id = 0; this.pending = new Map(); this.url = url }
  async connect() {
    this.ws = new WebSocket(this.url)
    await new Promise((r, j) => { this.ws.addEventListener('open', r); this.ws.addEventListener('error', j) })
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(String(ev.data))
      if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m.result !== undefined ? m.result : m); this.pending.delete(m.id) }
    })
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id
    return new Promise((res) => { this.pending.set(id, res); this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params })) })
  }
  close() { try { this.ws.close() } catch {} }
}

async function main() {
  if (!existsSync(join(DIST, 'manifest.json'))) {
    console.error('extension/dist 不存在，先运行 node tools/build-extension.mjs')
    process.exit(2)
  }

  const child = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + PROFILE, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--enable-unsafe-extension-debugging', '--window-size=1200,900', 'about:blank'], { stdio: ['ignore', 'pipe', 'pipe'] })
  let chromeStderr = ''
  child.stderr.on('data', (c) => { chromeStderr += String(c) })

  try {
    let port = 0
    for (let i = 0; i < 160; i++) {
      if (existsSync(join(PROFILE, 'DevToolsActivePort'))) { port = Number(readFileSync(join(PROFILE, 'DevToolsActivePort'), 'utf8').split('\n')[0]); break }
      await sleep(250)
    }
    if (!port) throw new Error('Chrome 没有写出 DevToolsActivePort（进程没起来？stderr：' + chromeStderr.split('\n').slice(0, 3).join(' | ') + '）')
    const version = await (await fetch('http://127.0.0.1:' + port + '/json/version')).json()
    if (!version || !version.webSocketDebuggerUrl) throw new Error('/json/version 响应异常：' + JSON.stringify(version))
    const browser = new Cdp(version.webSocketDebuggerUrl)
    await browser.connect()
    const loaded = await browser.send('Extensions.loadUnpacked', { path: DIST })
    const extId = loaded && loaded.id
    if (!extId) throw new Error('扩展装载失败（' + (process.argv.includes('--src') ? '源码目录' : 'dist 目录') + '）：' + JSON.stringify(loaded))
    console.log('扩展 ID：' + extId + '（加载自 ' + (process.argv.includes('--src') ? '源码目录' : 'dist') + '）')

    async function openPage(url, name, { width = 1200, height = 900, waitMs = 2500, setupJs = '' } = {}) {
      await browser.send('Target.createTarget', { url })
      await sleep(waitMs)
      const list = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
      const page = list.find((t) => t.type === 'page' && t.url === url)
      const c = new Cdp(page.webSocketDebuggerUrl)
      await c.connect()
      await c.send('Runtime.enable')
      await c.send('Page.enable')
      await c.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1.5, mobile: false })
      if (setupJs) {
        await c.send('Runtime.evaluate', { expression: setupJs, awaitPromise: true, returnByValue: true })
        await sleep(1400)
      }
      const shot = await c.send('Page.captureScreenshot', { format: 'png' })
      const file = join(SHOT_DIR, name + '.png')
      writeFileSync(file, Buffer.from(shot.data, 'base64'))
      console.log('  ' + name + '.png  ' + width + 'x' + height)
      await browser.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {})
      c.close()
    }

    // 1. 弹窗（初始态）
    await openPage('chrome-extension://' + extId + '/src/popup.html', 'popup-empty', { width: 400, height: 760 })

    // 2. 设置页
    await openPage('chrome-extension://' + extId + '/src/options.html', 'options', { width: 900, height: 1250 })

    // 3. 复习页（空队列）
    await openPage('chrome-extension://' + extId + '/src/study.html', 'study-empty', { width: 1000, height: 820 })

    // 4. 弹窗（注入数据态）：先往扩展自己的 IndexedDB 写数据再开弹窗
    //    在扩展上下文里直接调 background 的 IDB 不行（页面与 SW 不共享 IDB 连接），
    //    所以直接对弹窗页所在 origin 的 indexedDB 写入 —— 扩展页面与 SW 同 origin，共享存储。
    const seedUrl = 'chrome-extension://' + extId + '/src/popup.html'
    await browser.send('Target.createTarget', { url: seedUrl })
    await sleep(2200)
    const list2 = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
    const seedPage = list2.filter((t) => t.type === 'page' && t.url === seedUrl).pop()
    const seedC = new Cdp(seedPage.webSocketDebuggerUrl)
    await seedC.connect()
    await seedC.send('Runtime.enable')
    const now = Date.now()
    const seedScript = `
      (async () => {
        const now = ${now}  // Node 侧时间戳插值进来（页面里没有这个变量）
        try {
          const db = await new Promise((res, rej) => { const r = indexedDB.open('english-learning', 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
          if (!db.objectStoreNames.contains('cards')) return 'NO_STORES:' + [...db.objectStoreNames].join(',')
          const put = (store, value) => new Promise((res, rej) => { const tx = db.transaction(store, 'readwrite'); tx.objectStore(store).put(value); tx.oncomplete = res; tx.onerror = () => rej(tx.error) })
          const mk = (word, zh, state, due, reps) => ({ id: 'w:' + word, kind: 'word', text: word, lemma: word, pos: 'adj.', phonetic: { us: '', uk: '', audio: {} }, defs: [{ pos: 'adj.', zh, en: '' }], examples: [], translation: '', context: {}, tags: ['CET6'], source: 'selection', ai: {}, srs: { state, due, interval: 2, ease: 2.5, reps, lapses: 0, step: 0, streak: reps, lastGrade: 2, lastReviewAt: now - 86400000 }, createdAt: now - 86400000 * 3, updatedAt: now, deleted: false, _rev: 1 })
          await put('cards', mk('resilient', '有韧性的', 'review', now - 1000, 3))
          await put('cards', mk('subtle', '微妙的', 'review', now - 2000, 5))
          await put('cards', mk('ambiguous', '模棱两可的', 'learning', now + 600000, 1))
          await put('cards', mk('meticulous', '一丝不苟的', 'new', now, 0))
          const day = new Date(); day.setHours(6, 0, 0, 0)
          const events = []
          for (let i = 0; i < 18; i++) events.push({ id: 'e:' + (now - i * 3600000).toString(36), cardId: 'w:subtle', at: day.getTime() + i * 1000, grade: i % 5 === 4 ? 1 : 2, mode: 'flip', ms: 2600, state: 'review', new: false })
          events.push({ id: 'e:new-' + now.toString(36), cardId: 'w:resilient', at: day.getTime() + 5000, grade: 0, mode: 'add', ms: 0, state: 'new', new: true })
          for (const ev of events) await put('events', ev)
          const count = await new Promise((res, rej) => { const tx = db.transaction('cards', 'readonly'); const rq = tx.objectStore('cards').count(); rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error) })
          return 'seeded-' + count
        } catch (e) {
          return 'THREW: ' + String((e && (e.message || e)) || e)
        }
      })()
    `
    const seeded = await seedC.send('Runtime.evaluate', { expression: seedScript, awaitPromise: true, returnByValue: true })
    const seedValue = seeded && seeded.result && seeded.result.value
    const seedError = seeded && seeded.exceptionDetails && (seeded.exceptionDetails.text + ' ' + (seeded.exceptionDetails.exception && seeded.exceptionDetails.exception.description || ''))
    console.log('  注入数据：' + JSON.stringify(seedValue !== undefined ? seedValue : ('EXC: ' + seedError)))
    seedC.close()
    await browser.send('Target.closeTarget', { targetId: seedPage.targetId }).catch(() => {})

    // 4. 弹窗（有数据）
    await openPage(seedUrl, 'popup-data', { width: 400, height: 760 })

    // 5. 复习页（有队列）
    await openPage('chrome-extension://' + extId + '/src/study.html', 'study-data', { width: 1000, height: 820 })

    browser.close()
    console.log('\n截图目录：' + SHOT_DIR)
  } finally {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    await sleep(600)
    rmSync(PROFILE, { recursive: true, force: true })
  }
}

main().catch((e) => {
  console.error('视觉验收异常：' + (e && e.stack ? e.stack : e))
  process.exit(1)
})
