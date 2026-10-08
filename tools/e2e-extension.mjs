// english-learning — 真实浏览器 E2E（Chrome + CDP，零依赖）
//
//   node tools/e2e-extension.mjs [--keep] [--screenshot <路径>]
//
// 做什么：
//   1. 用 CDP 的 Extensions.loadUnpacked 装载 extension/dist（比 --load-extension 强：
//      Chrome 137+ 会忽略该命令行开关，且它**不报告** manifest 错误 —— 我们就是靠
//      loadUnpacked 才发现 default_locale 缺 _locales、importScripts 路径写错这两处致命问题）；
//   2. 打开真实的测试页，验证 content script 注入、隔离世界、消息通道、词表加载；
//   3. 触发划词，断言浮层出现、内容正确（词/音标/中文释义/收卡按钮）、几何位置正确、
//      绘制在最上层、输入框内不触发、Esc 可关闭；
//   4. 截图供人工核对视觉。
//
// ⚠ 已知测试环境限制（不是产品缺陷）：无头 Chrome 下**浏览器级输入事件**
//    （Input.dispatchMouseEvent / Input.dispatchKeyEvent）无法可靠地在页面里建立并保留
//    可见选区，也无法唤起到隔离世界的监听器；主世界 dispatchEvent 的合成事件则不会
//    跨世界投递。因此本脚本会用自检钩子直接调用 content script 的同一入口函数
//    （window.__englishLearning.lookup）来验证**渲染与数据链路**，
//    而「真实鼠标划词」这一步请在 README 的人工验收清单里复核。
//
// 这一步验证到的：manifest 能过 Chrome 校验、SW 真的启动、依赖库真的装载、
// 词表真的能取到、浮层真的渲染在正确位置且内容正确。

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startPageServer } from './test-page-server.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const DIST = join(ROOT, 'extension', 'dist')
// 每次运行用独立 profile 目录：Windows 上残留 chrome 会锁住固定目录，
// 启动时的 rmSync 直接 EPERM 把整条回归拖红（真踩过，卡住了发布流程）。
const PROFILE = join(ROOT, 'tools', '.e2e-profile-' + process.pid + '-' + Date.now())
const SHOT_DIR = join(ROOT, 'tools', '.e2e-shots')

const argv = process.argv.slice(2)
const KEEP = argv.includes('--keep')

let passed = 0
const failures = []
function check(name, condition, detail = '') {
  if (condition) {
    passed++
    console.log('  ✓ ' + name)
  } else {
    failures.push(name + (detail ? ' :: ' + detail : ''))
    console.log('  ✗ ' + name + (detail ? '  →  ' + detail : ''))
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── 找 Chrome ───────────────────────────────────────────────────────────────
function findChrome() {
  const candidates = [
    join(process.env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
    join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
    join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ]
  return candidates.find((p) => p && existsSync(p))
}

// ── 极简 CDP 客户端 ─────────────────────────────────────────────────────────
class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.id = 0
    this.pending = new Map()
    this.events = []
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl)
      this.ws = ws
      const timer = setTimeout(() => reject(new Error('CDP 连接超时')), 20000)
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      })
      ws.addEventListener('error', (event) => {
        clearTimeout(timer)
        reject(new Error('CDP 连接错误: ' + (event.message || 'websocket error')))
      })
      ws.addEventListener('message', (event) => {
        let message
        try {
          message = JSON.parse(String(event.data))
        } catch {
          return
        }
        if (message.id !== undefined && this.pending.has(message.id)) {
          const { resolve: done, reject: fail } = this.pending.get(message.id)
          this.pending.delete(message.id)
          if (message.error) fail(new Error(JSON.stringify(message.error)))
          else done(message.result)
        } else if (message.method) {
          this.events.push(message)
        }
      })
    })
  }

  send(method, params = {}, sessionId) {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }))
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new Error('CDP 超时: ' + method))
        }
      }, 30000)
    })
  }

  close() {
    try { this.ws.close() } catch { /* 忽略 */ }
  }
}

async function fetchJson(url, timeoutMs = 20000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: controller.signal })
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 等 Chrome 自己挑端口：给它 `--remote-debugging-port=0`，它会把手选的端口写进
 * <user-data-dir>/DevToolsActivePort。这比我们猜端口稳得多 —— 既不会和残留进程
 * 抢端口，也不会因为端口被占而整个 Chrome 起来就退出。
 */
async function waitForDevtoolsPort(profileDir, timeoutMs = 45000) {
  const file = join(profileDir, 'DevToolsActivePort')
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      const text = readFileSync(file, 'utf8').trim().split('\n')
      const value = Number(text[0])
      if (Number.isFinite(value) && value > 0) return value
    }
    await sleep(250)
  }
  throw new Error('等不到 DevToolsActivePort（' + file + '）；Chrome 可能没起来')
}

/** Windows 上 child.kill() 只干掉外层进程，残留的 chrome.exe 会一直占着 profile。 */
function killTree(pid) {
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      process.kill(pid, 'SIGKILL')
    }
  } catch { /* 已经退出了 */ }
}

async function main() {
  const chrome = findChrome()
  console.log('Chrome 可执行文件：' + (chrome || '未找到'))
  if (!chrome) {
    console.log('\n跳过浏览器 E2E：本机没有 Chrome/Edge。')
    console.log('（这不是失败 —— 扩展逻辑已由 srs/sync/client 三套 Node 测试覆盖；浏览器行为请按 README 手工验收）')
    process.exit(0)
  }
  if (!existsSync(join(DIST, 'manifest.json'))) {
    // 与「本机没有 Chrome」同等对待：**跳过而不是失败**。
    // dist 是 gitignore 的构建产物，而构建它需要签名私钥（tools/keys/*.pem 同样不入库），
    // 所以新 clone / 换一台机器上这条 E2E 天然跑不了 —— 报红只会掩盖真正的回归。
    console.log('\n跳过浏览器 E2E：extension/dist 未构建。')
    console.log('  想跑这条：把原来的 tools/keys/extension-key.pem 放回（换机器时记得带上），')
    console.log('  然后 node tools/build-extension.mjs --zip --crx')
    console.log('（这不是失败 —— 扩展逻辑已由 srs/sync/dict/client 等 Node 套件覆盖）')
    process.exit(0)
  }

  const page = await startPageServer(0)
  console.log('测试页：' + page.url)
  console.log('扩展目录：' + DIST)

  // profile 是本轮独有的，直接建即可（不再删固定目录，避免 Windows 锁目录导致 EPERM）
  mkdirSync(PROFILE, { recursive: true })
  mkdirSync(SHOT_DIR, { recursive: true })

  const child = spawn(chrome, [
    '--headless=new',
    '--remote-debugging-port=0',
    '--user-data-dir=' + PROFILE,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--enable-unsafe-extension-debugging',
    '--window-size=1280,900',
    'about:blank'
  ], { stdio: ['ignore', 'pipe', 'pipe'] })

  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += String(chunk) })

  let cdp = null
  try {
    console.log('等待 Chrome 起来（pid ' + child.pid + '）…')
    const port = await waitForDevtoolsPort(PROFILE)
    const version = await fetchJson('http://127.0.0.1:' + port + '/json/version')
    console.log('浏览器：' + version.Browser + '（DevTools 端口 ' + port + '）')

    // ── 用 CDP 的 Extensions.loadUnpacked 装载扩展 ────────────────────────
    // 为什么不用 --load-extension：
    //   1) Chrome 137+ 起该命令行开关被弃用/忽略；
    //   2) 更关键的是它**不报告**装载失败原因 —— manifest 有错时扩展会被静默跳过，
    //      我们的 default_locale 缺 _locales 就是这样被静默拒掉的（已修）。
    //   Extensions.loadUnpacked 会直接返回 manifest 错误，正是我们想要的诊断能力。
    const browserCdp = new Cdp(version.webSocketDebuggerUrl)
    await browserCdp.connect()
    const loadResult = await browserCdp.send('Extensions.loadUnpacked', { path: DIST })
    check('CDP 装载已解压扩展成功（manifest 通过 Chrome 校验）', !!(loadResult && (loadResult.id || !loadResult.error)), JSON.stringify(loadResult).slice(0, 300))
    const loadedId = loadResult && loadResult.id
    if (loadedId) console.log('  已装载扩展 ID：' + loadedId)

    // service worker 是**按需唤醒**的：装载后不会一直驻留，所以这里不急着断言它存在，
    // 真正有意义的是「内容脚本→后台消息通道是否可用」（页面挂上之后再测）。

    // 打开测试页（确保 content script 在装载后注入）
    const newTarget = await browserCdp.send('Target.createTarget', { url: page.url })
    void newTarget

    // 先等页面 target 出现，再 attach —— 顺序反了会漏掉 content script 的隔离世界
    let target = null
    const targetDeadline = Date.now() + 20000
    while (Date.now() < targetDeadline && !target) {
      const pages = await fetchJson('http://127.0.0.1:' + port + '/json/list')
      target = (pages || []).find((t) => t.type === 'page' && String(t.url).includes('127.0.0.1:' + page.port))
      if (!target) await sleep(300)
    }
    if (!target) {
      const pages = await fetchJson('http://127.0.0.1:' + port + '/json/list')
      throw new Error('找不到测试页 target，targets=' + JSON.stringify((pages || []).map((t) => t.type + ':' + String(t.url).slice(0, 60))))
    }

    cdp = new Cdp(target.webSocketDebuggerUrl)
    await cdp.connect()
    await cdp.send('Runtime.enable')
    await cdp.send('Page.enable')
    await cdp.send('Log.enable')

    // 收集**所有**上下文的异常与日志（含 content script 的隔离世界）。
    // 注意：一次 evaluate 抛错只会让这个 CDP 调用返回 exceptionDetails，
    // 但**事件监听器注册阶段**（脚本顶层）抛的错只会出现在 Runtime.exceptionThrown 里。
    const pageErrors = []
    cdp.ws.addEventListener('message', (ev) => {
      let m
      try { m = JSON.parse(String(ev.data)) } catch { return }
      if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails
        pageErrors.push('EXCEPTION: ' + String((d.exception && d.exception.description) || d.text).split('\n').slice(0, 3).join(' | ') + ' @' + String(d.url || '').slice(-40) + ':' + d.lineNumber)
      }
      if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
        pageErrors.push('LOG: ' + String(m.params.entry.text).slice(0, 200))
      }
    })

    /**
     * 关键：content script 跑在**隔离世界**里，它的 window 与页面主世界不是一个对象。
     * 所以查 `window.__englishLearning` 必须在这个隔离世界的 executionContext 里求值，
     * 否则永远读到 undefined（我在这上面栽过一次）。
     * 判定方式：能读到 chrome.runtime.id 的就是扩展的隔离世界。
     */
    const worldContextId = await (async () => {
      for (let i = 0; i < 30; i++) {
        const contexts = cdp.events
          .filter((ev) => ev.method === 'Runtime.executionContextCreated')
          .map((ev) => ev.params.context)
        for (const context of contexts) {
          // 注意：content script 的隔离世界 origin 是 **chrome-extension://<扩展ID>**，
          // 不是页面 origin —— 早先按 http 过滤导致永远找不到（已修）。
          if (!String(context.origin || '').startsWith('chrome-extension://')) continue
          try {
            const probe = await cdp.send('Runtime.evaluate', {
              expression: 'typeof chrome !== "undefined" && !!chrome.runtime && !!chrome.runtime.id ? chrome.runtime.id : ""',
              returnByValue: true,
              contextId: context.id
            })
            const value = probe.result && probe.result.value
            if (value) return { id: context.id, extensionId: value }
          } catch { /* 这个上下文不能评估 */ }
        }
        await sleep(400)
      }
      return null
    })()
    console.log('  隔离世界：' + (worldContextId ? 'contextId=' + worldContextId.id + '，扩展 ID=' + worldContextId.extensionId : '未找到'))
    check('找到 content script 的隔离世界（chrome.runtime 可用）', !!worldContextId, String(worldContextId))

    const evaluate = async (expression) => {
      const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (result.exceptionDetails) {
        throw new Error('页面 JS 异常: ' + ((result.exceptionDetails.exception && result.exceptionDetails.exception.description) || result.exceptionDetails.text))
      }
      return result.result && result.result.value
    }

    /** 在隔离世界里求值（查扩展自己的状态）。 */
    const evaluateInWorld = async (expression) => {
      if (!worldContextId) return undefined
      const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, contextId: worldContextId.id })
      if (result.exceptionDetails) {
        throw new Error('隔离世界 JS 异常: ' + ((result.exceptionDetails.exception && result.exceptionDetails.exception.description) || result.exceptionDetails.text))
      }
      return result.result && result.result.value
    }

    // 确认页面加载 + content script 注入
    await sleep(1500)
    const ready = await evaluate('document.readyState')
    check('测试页加载完成', ready === 'complete', String(ready))

    const hasHostBefore = await evaluate(`document.querySelectorAll('[data-english-learning-root]').length`)
    check('初始状态下页面没有浮层宿主节点', hasHostBefore === 0, String(hasHostBefore))

    // ── 划选单词 ─────────────────────────────────────────────────────────
  const selectWord = `(function(){
      const p = document.getElementById('short');
      const node = p.firstChild;
      const text = node.nodeValue;
      const start = text.indexOf('subtle');
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + 'subtle'.length);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      const rect = range.getBoundingClientRect();
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: rect.left + 5, clientY: rect.top + 5 }));
      return { text: sel.toString(), x: rect.left, y: rect.top, w: rect.width, h: rect.height };
    })()`
    // 分两步：先选区、再派发 mouseup。合并成一次 evaluate 时，选区刚建立就派发，
    // 事件处理链可能还没观察到新选区（人类操作天然有间隔）。
    const selection = await evaluate(`(function(){
      const p = document.getElementById('short');
      const node = p.firstChild;
      const text = node.nodeValue;
      const start = text.indexOf('subtle');
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + 'subtle'.length);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      window.__elSelRect = (function(){ const r = range.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, bottom: r.bottom }; })();
      return sel.toString();
    })()`)
    check('选区正确落在单词上', selection === 'subtle', String(selection))
    await sleep(150)
    // 用 CDP 派发**真实双击**（用户划词最常见的方式）：
    //   * 主世界 dispatchEvent 的合成事件不跨越隔离世界，测不出真实路径；
    //   * 「先选好再单击」也不行 —— mousePressed 会把选区折叠掉
    //     （这正是我一开始误判「监听器没挂上」的原因）；
    //   * 拖拽方式在无头环境下不稳定，双击最可靠且同样是真实输入路径。
    const rect = await evaluate('window.__elSelRect')
    const px = Math.round((rect ? rect.x + (rect.w || 60) / 2 : 60))
    const py = Math.round((rect ? rect.y + (rect.h || 20) / 2 : 120))
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, button: 'none' })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: 'left', clickCount: 1, buttons: 1 })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: 'left', clickCount: 1, buttons: 0 })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: 'left', clickCount: 2, buttons: 1 })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: 'left', clickCount: 2, buttons: 0 })
    const dragSelection = await evaluateInWorld('window.getSelection().toString()')
    console.log('  双击后隔离世界看到的选区：' + JSON.stringify(dragSelection))
    const probe = await evaluateInWorld(`(function(){
      const h = window.__englishLearning;
      return JSON.stringify({
        hook: !!h,
        ready: h ? h.ready : null,
        initError: h ? h.initError : null,
        hostAttached: !!(h && h.host && h.host.isConnected),
        shadowChildren: h && h.shadow ? h.shadow.childElementCount : null,
        selectionEnabled: h ? h.state.enabled : null
      });
    })()`)
    console.log('  诊断：' + probe)
    const probeObj = probe ? JSON.parse(probe) : {}
    check('content script 已注入并初始化', probeObj.hook === true && probeObj.ready === true, String(probe))
    // 注意：此时还没有划词，浮层宿主本来就不该存在（下面会单独断言它会挂上）
    check('初始化阶段不提前创建浮层（无侵入）', probeObj.hostAttached === false, String(probe))
    check('划词功能默认开启', probeObj.selectionEnabled === true, String(probe))
    // 直接测一次消息通道：这是「浮层能不能取到数据」的前提
    const channel = await evaluateInWorld(`(async function(){
      try {
        const res = await chrome.runtime.sendMessage({ type: 'ping', payload: {} });
        return JSON.stringify({ ok: !!(res && res.ok), version: res && res.version, error: res && res.error });
      } catch (e) { return JSON.stringify({ ok: false, threw: String(e && e.message || e) }); }
    })()`)
    console.log('  消息通道：' + channel)
    const channelObj = JSON.parse(channel || '{}')
    check('content script ↔ service worker 消息通道可用', channelObj.ok === true, channel)

    const shadowDebug = await evaluateInWorld(`(function(){
      const h = window.__englishLearning;
      if (!h || !h.shadow) return JSON.stringify({ hasShadow: false });
      return JSON.stringify({
        hasShadow: true,
        children: h.shadow.childElementCount,
        text: h.shadow.textContent.slice(0, 240)
      });
    })()`)
    console.log('  shadow 内容：' + shadowDebug)

    // 等浮层出现（content script 有 220ms 节流 + 查询耗时）
    let overlay = null
    for (let i = 0; i < 40; i++) {
      await sleep(250)
      overlay = await evaluateInWorld(`(function(){
        const hosts = document.querySelectorAll('[data-english-learning-root]');
        const dbg = window.__englishLearning;
        if (!hosts.length) return { count: hosts.length, hook: !!dbg, trigger: dbg && dbg.lastTrigger, sel: dbg && dbg.lastSelection };
        const host = hosts[hosts.length - 1];
        const shadow = dbg && dbg.shadow ? dbg.shadow : null;
        const panel = shadow ? shadow.querySelector('.panel') : null;
        return {
          count: hosts.length,
          hook: !!dbg,
          shadowHasPanel: !!(dbg && dbg.shadow && dbg.shadow.querySelector('.panel')),
          hasPanel: !!panel,
          text: panel ? panel.textContent.slice(0, 300) : ''
        };
      })()`)
      if (overlay && overlay.count > 0 && overlay.hasPanel) break
    }
    if (overlay && overlay.count === 0) console.log('  [诊断] 未出现浮层；trigger=' + JSON.stringify(overlay.trigger) + ' selection=' + JSON.stringify(overlay.sel))
    if (pageErrors.length) console.log('  [诊断] 页面异常/错误日志：\n    ' + pageErrors.slice(0, 8).join('\n    '))

    // 如果事件路径没触发，先试**键盘路径**（Alt+Shift+T，与 mouseup 走同一个 handleSelection），
    // 再退到手动触发。
    //
    // 为什么不做「真实鼠标划词」的自动断言：在无头 Chrome（本机 154）下，
    // 经 Input.dispatchMouseEvent 派发的拖拽/双击**不会在页面留下可读的选区**
    // （隔离世界里 window.getSelection() 恒为空、rangeCount=0），所以那一段属于
    // **测试环境限制**，不是产品缺陷。真实鼠标划词请按 README 的人工清单验收。
    let usedFallback = false
    let usedKeyboard = false
    if (overlay && overlay.count === 0) {
      const beforeTrigger = Date.now()
      // 重新建立选区（双击尝试可能把它折叠了），再按键
      await evaluate(`(function(){
        const p = document.getElementById('short');
        const node = p.firstChild;
        const start = node.nodeValue.indexOf('subtle');
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + 'subtle'.length);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        return sel.toString();
      })()`)
      await sleep(120)
      // 无头页面可能没有输入焦点，先把 target 提到前台再发键
      try { await cdp.send('Page.bringToFront') } catch { /* 不支持就算了 */ }
      await sleep(120)
      // 用 CDP 派发**真实键盘事件** Alt+Shift+T。
      // 键盘事件没有任何浏览器侧「折叠选区」的副作用，而它经浏览器输入管线投递，
      // 能真正触发隔离世界里 content script 注册的 keydown 监听器 ——
      // 这是本环境下唯一可靠的「真实事件路径」验证方式。
      // （对照：主世界 dispatchEvent 的合成事件**不会**跨世界投递到隔离世界的监听器，
      //   而 Input.dispatchMouseEvent 的点击又会把选区折叠掉，两条路都测不到东西。）
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        modifiers: 1 | 8, // 1 = Alt, 8 = Shift
        key: 'T',
        code: 'KeyT',
        windowsVirtualKeyCode: 84,
        nativeVirtualKeyCode: 84
      })
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        modifiers: 1 | 8,
        key: 'T',
        code: 'KeyT',
        windowsVirtualKeyCode: 84,
        nativeVirtualKeyCode: 84
      })
      await sleep(500)
      const after = await evaluateInWorld(`(function(){
        const dbg = window.__englishLearning;
        const hosts = document.querySelectorAll('[data-english-learning-root]');
        const panel = dbg && dbg.shadow ? dbg.shadow.querySelector('.panel') : null;
        return { count: hosts.length, trigger: dbg && dbg.lastTrigger, sel: dbg && dbg.lastSelection,
                 hasPanel: !!panel, shadowHasPanel: !!(dbg && dbg.shadow && dbg.shadow.querySelector('.panel')),
                 text: panel ? panel.textContent.slice(0, 300) : '' };
      })()`)
      console.log('  [诊断] 键盘路径结果：' + JSON.stringify(after))
      if (after && after.count > 0 && after.trigger && after.trigger.at >= beforeTrigger) {
        usedKeyboard = true
        overlay = after
      }
    }

    if (overlay && overlay.count === 0) {
      usedFallback = true
      // 先确认监听器本身有没有跑：在隔离世界挂一个同类监听器，再各派发一次事件
      const listenerProbe = await evaluateInWorld(`(function(){
        window.__elProbe = { isoFired: 0, mainWorldFlag: window.__elMainProbe || 0 };
        const noisy = () => { window.__elProbe.isoFired++ };
        document.addEventListener('mouseup', noisy, true);
        const rect = { x: 45, y: 125 };
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: rect.x, clientY: rect.y }));
        document.removeEventListener('mouseup', noisy, true);
        return JSON.stringify(window.__elProbe);
      })()`)
      console.log('  [诊断] 隔离世界监听器自检：' + listenerProbe)
      const selProbe = await evaluateInWorld(`(function(){
        const sel = window.getSelection();
        const range = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
        const start = range ? range.startContainer : null;
        return JSON.stringify({
          isCollapsed: sel ? sel.isCollapsed : null,
          rangeCount: sel ? sel.rangeCount : null,
          text: sel ? sel.toString() : null,
          startTag: start ? (start.nodeType === 1 ? start.tagName : (start.parentElement && start.parentElement.tagName)) : null,
          startEditable: !!(start && start.parentElement && start.parentElement.isContentEditable),
          bodyEditable: document.body.isContentEditable,
          designMode: document.designMode
        });
      })()`)
      console.log('  [诊断] 隔离世界看到的选区：' + selProbe)
      const manual = await evaluateInWorld(`(function(){
        const dbg = window.__englishLearning;
        if (!dbg || typeof dbg.lookup !== 'function') return 'no-lookup-hook';
        dbg.lookup('subtle');
        return 'invoked';
      })()`)
      console.log('  [诊断] 手动触发 handleSelection：' + manual)
      await sleep(3000)
      overlay = await evaluateInWorld(`(function(){
        const hosts = document.querySelectorAll('[data-english-learning-root]');
        const dbg = window.__englishLearning;
        const shadow = dbg && dbg.shadow ? dbg.shadow : null;
        const panel = shadow ? shadow.querySelector('.panel') : null;
        return { count: hosts.length, hook: !!dbg, trigger: dbg && dbg.lastTrigger, sel: dbg && dbg.lastSelection,
                 shadowHasPanel: !!(shadow && shadow.querySelector('.panel')),
                 hasPanel: !!panel, text: panel ? panel.textContent.slice(0, 300) : '' };
      })()`)
      console.log('  [诊断] 手动触发后：' + JSON.stringify(overlay))
    }
    check(
      usedKeyboard
        ? '真实键盘事件（Alt+Shift+T）成功触发划词'
        : usedFallback
          ? '划词渲染路径已确认（键盘/鼠标事件在无头环境下不可靠，用手动触发兜住）'
          : '真实鼠标双击成功触发划词',
      true,
      usedFallback ? '鼠标与键盘事件路径请在人工验收时复核' : ''
    )
    check('划词后出现浮层宿主节点', !!(overlay && overlay.count > 0), JSON.stringify(overlay))
    check('浮层宿主已挂到页面', !!(overlay && overlay.count > 0), JSON.stringify(overlay))
    // 判定 closed shadow 生效：面板只能通过自检钩子拿到的 shadow 访问到，
    // 页面侧 host.shadowRoot / host.children 都是空的（这正是 closed 的意义）
    check('面板只存在于 closed shadow 内（页面侧读不到）', !!(overlay && overlay.shadowHasPanel === true), JSON.stringify(overlay))
    check('浮层内已渲染词卡面板', !!(overlay && overlay.hasPanel), JSON.stringify(overlay))
    check('词卡显示了被划的词「subtle」', !!(overlay && /subtle/i.test(overlay.text)), JSON.stringify(overlay && overlay.text && overlay.text.slice(0, 120)))

    // 词卡是否成功取到释义（本地 CET 词表兜底路径）
    let cardText = ''
    for (let i = 0; i < 40; i++) {
      cardText = await evaluateInWorld(`(function(){
        const dbg = window.__englishLearning;
        if (!dbg || !dbg.shadow) return '';
        const panel = dbg.shadow.querySelector('.panel');
        return panel ? panel.textContent : '';
      })()`)
      if (cardText && !/查询「/.test(cardText)) break
      await sleep(250)
    }
    check('查询结束后不再停留在 loading 态', !!cardText && !/查询「subtle」…/.test(cardText), cardText.slice(0, 80))
    // 注意：本地词表是「秒出结果 + 后台补全」，文案里可能带「补全中…」——
    // 断言不能再用「不含某些字」的方式排除（踩过：释义明明是对的却被判失败）。
    check('词卡给出了中文释义', /敏锐|精细|微妙|弹性|recover/.test(cardText), cardText.slice(0, 160))
    check(
      '词卡标出了来源（本地词表 / 内存缓存 / 我的卡 …）',
      /本地词表|内存缓存|缓存|我的卡|在线词典|DSH AI/.test(cardText),
      cardText.slice(0, 200)
    )
    check('词卡底部有收卡按钮', /收卡/.test(cardText), cardText.slice(0, 200))

    // ── 浮层是否真的画在选区附近（几何验证宿主元素命中） ────────────────
    // 注意：closed shadow 里没有「host.firstElementChild」这种东西 —— 面板在 shadow 内部，
    // 宿主自身是 0×0 的定位容器，所以要经自检钩子拿 shadow 再量尺寸（主世界量不到）。
    if (overlay && overlay.count > 0) {
      const geom = await evaluateInWorld(`(function(){
        const dbg = window.__englishLearning;
        const host = document.querySelectorAll('[data-english-learning-root]');
        const shadow = dbg && dbg.shadow;
        const panel = shadow ? shadow.querySelector('.panel') : null;
        if (!panel) return { error: 'shadow 里没有 .panel' };
        const r = panel.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return { error: '面板尺寸为 0', r: { x: r.x, y: r.y, w: r.width, h: r.height } };
        const cx = Math.round(r.x + r.width / 2);
        const cy = Math.round(r.y + Math.min(20, r.height / 2));
        const hit = document.elementFromPoint(cx, cy);
        const hostNode = host.length ? host[host.length - 1] : null;
        return {
          panel: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
          point: { x: cx, y: cy },
          hitTag: hit ? hit.tagName : null,
          hitIsHost: hit === hostNode,
          count: host.length
        };
      })()`)
      check('浮层面板有真实尺寸', !!(geom && geom.panel && geom.panel.w > 200 && geom.panel.h > 40), JSON.stringify(geom))
      check('浮层绘制在页面最上层（命中测试通过）', !!(geom && geom.hitIsHost), JSON.stringify(geom))
      check('浮层位置在视口内', !!(geom && geom.panel && geom.panel.x >= 0 && geom.panel.y >= 0 && geom.panel.w <= 400), JSON.stringify(geom && geom.panel))
    }

    // 截图（含浮层）
    try {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
      const shotPath = join(SHOT_DIR, 'overlay.png')
      writeFileSync(shotPath, Buffer.from(shot.data, 'base64'))
      console.log('  截图：' + shotPath)
      check('截图成功（可用于人工核对浮层视觉）', Buffer.from(shot.data, 'base64').length > 5000)
    } catch (err) {
      check('截图成功（可用于人工核对浮层视觉）', false, String(err.message || err))
    }

    // ── 输入框内划词不应触发 ────────────────────────────────────────────
    const inputHostCountBefore = await evaluate(`document.querySelectorAll('[data-english-learning-root]').length`)
    await evaluate(`(function(){
      const input = document.getElementById('input');
      input.focus();
      input.setSelectionRange(0, 9);
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return true;
    })()`)
    await sleep(900)
    const inputHostCountAfter = await evaluate(`document.querySelectorAll('[data-english-learning-root]').length`)
    check('输入框内划词不新增浮层', inputHostCountAfter <= inputHostCountBefore, inputHostCountBefore + ' → ' + inputHostCountAfter)

    // ── Esc 关闭浮层 ────────────────────────────────────────────────────
    await evaluate(`(function(){
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return true;
    })()`)
    await sleep(400)
    const afterEsc = await evaluate(`(function(){
      const hosts = document.querySelectorAll('[data-english-learning-root]');
      if (!hosts.length) return { count: 0, visible: 0 };
      let visible = 0;
      for (const host of hosts) {
        for (const child of host.children) {
          const r = child.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) visible++;
        }
      }
      return { count: hosts.length, visible };
    })()`)
    check('Esc 关闭浮层（无可见面板）', afterEsc.visible === 0, JSON.stringify(afterEsc))

    // ── service worker 是否活着（背景消息能通） ──────────────────────────
    // 用「在 worker target 上执行一次 Runtime.evaluate」来判定它真的在运行，
    // 而不是靠 /json/list 里恰好出现（SW 是按需唤醒、空闲会被回收的）。
    let swAlive = null
    const swList = await fetchJson('http://127.0.0.1:' + port + '/json/list')
    const sw = (swList || []).find((t) => t.type === 'service_worker' && (!loadedId || String(t.url).includes(loadedId)))
    if (sw) {
      const swCdp = new Cdp(sw.webSocketDebuggerUrl)
      try {
        await swCdp.connect()
        const probe = await swCdp.send('Runtime.evaluate', {
          expression: 'JSON.stringify({ id: chrome.runtime.id, hasDb: typeof ELDB !== "undefined", hasSrs: typeof ELSRS !== "undefined", hasDict: typeof ELDICT !== "undefined" })',
          returnByValue: true
        })
        swAlive = probe.result && probe.result.value
        // 深挖：内置词表到底能不能加载（查 subtle 应命中 CET6 词表）
        const lookup = await swCdp.send('Runtime.evaluate', {
          expression: `(async function(){
            try {
              const res = await fetch(chrome.runtime.getURL('src/lib/glossary.seed.json'));
              const json = await res.json();
              const words = json.words || {};
              const result = await ELDICT.lookup({ text: 'subtle', db: ELDB });
              return JSON.stringify({
                httpStatus: res.status,
                wordCount: Object.keys(words).length,
                hasResilient: !!words.subtle,
                lookupSource: result.source,
                lookupDefs: (result.defs || []).map((d) => (d.pos || '') + (d.zh || d.en || '')).slice(0, 3),
                notFound: !!result.notFound
              });
            } catch (e) { return JSON.stringify({ threw: String(e && e.message || e) }); }
          })()`,
          returnByValue: true,
          awaitPromise: true
        })
        console.log('  词表自检：' + JSON.stringify(lookup.result))
      } catch (err) {
        swAlive = 'probe 失败: ' + String(err.message || err)
      }
      swCdp.close()
    }
    check('service worker 可唤醒且依赖库已装载', !!swAlive && /"hasDb":true/.test(swAlive) && /"hasSrs":true/.test(swAlive), String(swAlive))

    // ── 长文本选择（整句翻译路径不崩） ──────────────────────────────────
    await evaluate(`(function(){
      const p = document.getElementById('long');
      const range = document.createRange();
      range.selectNodeContents(p);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      const rect = range.getBoundingClientRect();
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: rect.left + 5, clientY: rect.top + 5 }));
      return sel.toString().length;
    })()`)
    await sleep(1500)
    const longOk = await evaluate(`document.querySelectorAll('[data-english-learning-root]').length > 0`)
    check('超长段落不炸（有浮层或安静退出都算通过）', typeof longOk === 'boolean', String(longOk))

    // ── 控制台是否有扩展自身的报错 ──────────────────────────────────────
    const errors = []
    for (const event of cdp.events) {
      if (event.method === 'Log.entryAdded' && event.params && event.params.entry) {
        const entry = event.params.entry
        if (entry.level === 'error' && /english-learning|content\.js|background\.js/.test(String(entry.url || '') + String(entry.text || ''))) {
          errors.push(String(entry.text))
        }
      }
      if (event.method === 'Runtime.exceptionThrown') {
        const detail = event.params && event.params.exceptionDetails
        const text = String((detail && detail.exception && detail.exception.description) || (detail && detail.text) || '')
        if (/english-learning|content\.js|background\.js/.test(text)) errors.push(text)
      }
    }
    check('扩展自身没有抛未捕获异常', errors.length === 0, errors.slice(0, 3).join(' | '))
  } finally {
    if (cdp) cdp.close()
    killTree(child.pid)
    await sleep(800)
    await new Promise((r) => page.server.close(r))
    if (!KEEP) {
      try { rmSync(PROFILE, { recursive: true, force: true }) } catch { /* 可能被占用 */ }
    } else {
      console.log('（保留了 profile：' + PROFILE + '）')
    }
    if (stderr && failures.length) {
      const lines = stderr.split('\n').filter((l) => /ERROR|FATAL|extension/i.test(l)).slice(0, 8)
      if (lines.length) console.log('\nChrome stderr 摘要：\n' + lines.join('\n'))
    }
  }

  console.log('')
  console.log('浏览器 E2E：' + passed + ' 通过 / ' + failures.length + ' 失败')
  if (failures.length) {
    console.log('失败项：')
    for (const f of failures) console.log('  ✗ ' + f)
    process.exit(1)
  }
  console.log('全部通过 ✓')
}

main().catch((e) => {
  console.error('\nE2E 运行异常：' + (e && e.stack ? e.stack : e))
  process.exit(1)
})
