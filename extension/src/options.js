// english-learning — 选项页：配对 / 偏好 / 词库 / 诊断

const $ = (id) => document.getElementById(id)

function send(type, payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type, payload }, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: String(chrome.runtime.lastError.message || '') })
        return
      }
      resolve(response || { ok: false, error: '空响应' })
    })
  })
}

const FIELDS = {
  host: 'host',
  token: 'token',
  accent: 'accent',
  mode: 'mode',
  dailyGoal: 'dailyGoal',
  newLimit: 'newLimit',
  reviewLimit: 'reviewLimit',
  surpriseRatio: 'surpriseRatio',
  allowMyMemory: 'allowMyMemory',
  selectionEnabled: 'selectionEnabled',
  autoSpeak: 'autoSpeak'
}

function stateDot(node, cls, text) {
  node.className = 'dot ' + cls
  if (text !== undefined) return text
}

/**
 * 把结果写到按钮下方的 #pair-result 区域。
 * 以前这里只写页面底部的「诊断」框，用户点了按钮看不到任何反馈 —— 现在就地显示。
 */
function showResult(level, text) {
  const node = $('pair-result')
  if (!node) return
  node.hidden = false
  node.className = 'result ' + level
  node.innerHTML = text
}

function setConnState(cls, text) {
  $('conn-dot').className = 'dot ' + cls
  $('conn-text').textContent = text
}

const esc = (s) => String(s === null || s === undefined ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

function readForm() {
  const patch = {}
  patch.host = $('host').value.trim() || 'http://127.0.0.1:19387'
  patch.token = $('token').value.trim()
  patch.accent = $('accent').value
  patch.mode = $('mode').value
  patch.dailyGoal = Math.max(1, Math.min(999, Number($('dailyGoal').value) || 30))
  patch.newLimit = Math.max(0, Math.min(500, Number($('newLimit').value) || 30))
  patch.reviewLimit = Math.max(10, Math.min(999, Number($('reviewLimit').value) || 200))
  patch.surpriseRatio = Math.max(0, Math.min(0.5, Number($('surpriseRatio').value) || 0.15))
  patch.allowMyMemory = $('allowMyMemory').checked
  patch.selectionEnabled = $('selectionEnabled').checked
  patch.autoSpeak = $('autoSpeak').checked
  patch.blacklist = $('blacklist')
    .value.split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
  return patch
}

async function load() {
  $('ver').textContent = 'v' + chrome.runtime.getManifest().version
  const res = await send('meta:get')
  const meta = (res && res.meta) || {}
  $('host').value = meta.host || 'http://127.0.0.1:19387'
  $('token').value = meta.token || ''
  $('accent').value = meta.accent === 'uk' ? 'uk' : 'us'
  $('mode').value = meta.mode || 'flip'
  $('dailyGoal').value = meta.dailyGoal || 30
  $('newLimit').value = meta.newLimit || 30
  $('reviewLimit').value = meta.reviewLimit || 200
  $('surpriseRatio').value = meta.surpriseRatio === undefined ? 0.15 : meta.surpriseRatio
  $('allowMyMemory').checked = meta.allowMyMemory === true
  $('selectionEnabled').checked = meta.selectionEnabled !== false
  $('autoSpeak').checked = meta.autoSpeak !== false
  $('blacklist').value = (meta.blacklist || []).join('\n')
  $('ext-id').textContent = chrome.runtime.id
  await testConnection(false)
  loadGlossaryInfo()
}

async function testConnection(showDetail = true, tokenOverride) {
  // ⚠ 这里必须打**带鉴权**的 /selfcheck，不能打免鉴权的 /health。
  //   早期版本用 /health，结果令牌填错也显示「已连接」——典型的假阳性，
  //   用户会以为配好了，实际所有同步都是 401。
  const host = ($('host').value || '').trim() || 'http://127.0.0.1:19387'
  const token = (tokenOverride !== undefined ? tokenOverride : $('token').value || '').trim()
  const meta = { host, token }

  if (showDetail) showResult('work', '正在测试 <code>' + esc(host) + '</code> …')
  $('btn-check').disabled = true

  const health = await send('sync:health')
  const online = health && health.health && health.health.ok
  if (!online) {
    $('btn-check').disabled = false
    setConnState('off', '宿主不可达')
    if (showDetail) {
      const detail = (health && health.health && (health.health.error || 'HTTP ' + health.health.status)) || '未知错误'
      showResult(
        'err',
        '<b>连不上 DSH 宿主</b>\n地址：<code>' + esc(host) + '</code>\n原因：' + esc(detail) + '\n\n' +
        '请确认：\n' +
        '1) DeepSeek Harness 桌面端正在运行；\n' +
        '2) 端口是 19387（面板地址栏里的端口）；\n' +
        '3) 插件已在 DSH 里加载 —— 打开 <code>' + esc(host) + '/english-l/health</code> 应返回 JSON。'
      )
    }
    return false
  }

  if (!token) {
    $('btn-check').disabled = false
    setConnState('warn', '未填令牌')
    if (showDetail) {
      showResult(
        'err',
        '<b>宿主在线，但没有配对令牌</b>\n' +
        '现在只能本地使用（查词/收卡/复习都正常），不会与 DSH 同步。\n\n' +
        '取令牌：DSH 面板 →「英语学习」→「设置与安装」→ 第 ① 项 → 复制 → 粘到上面的输入框 → 再点「保存并测试」。'
      )
    }
    return false
  }

  const result = await send('sync:check', { host, token })
  $('btn-check').disabled = false
  const check = result && result.check
  if (result && result.ok && check && check.ok) {
    setConnState('on', '已连接 · 令牌有效')
    if (showDetail) {
      const llm = check.llm || {}
      const stores = check.stores || {}
      showResult(
        'ok',
        '<b>✓ 配对成功</b>\n' +
        '宿主插件：v' + esc(check.version) + '（' + esc(check.plugin) + '）\n' +
        '卡库：' + esc(stores.cards) + ' 张卡 · ' + esc(stores.events) + ' 条复习记录 · seq ' + esc(stores.seq) + '\n' +
        'AI 能力：' + (llm.available ? '可用（' + esc(llm.provider || '默认') + ' / ' + esc(llm.model || '默认模型') + '）' : '不可用 —— ' + esc(llm.reason || '')) + '\n' +
        '数据目录：<code>' + esc(check.dataRoot) + '</code>'
      )
    }
    return true
  }

  // 令牌不对或其它失败
  const status = (result && (result.status || (result.check && result.check.status))) || ''
  const errText = (result && result.error) || '校验失败'
  setConnState('off', status === 401 ? '令牌无效' : '校验失败')
  if (showDetail) {
    if (status === 401) {
      showResult(
        'err',
        '<b>令牌无效或不完整</b>\n' +
        '你在输入框里的令牌长度是 <b>' + token.length + '</b> 位' + (token.length === 64 ? '' : '（<b>应该是 64 位</b>，说明没复制全或混入了其它字符）') + '。\n\n' +
        '请回到 DSH 面板重新复制一次完整令牌，或点面板里的「令牌轮换」后粘贴新值。\n' +
        '粘贴前可以先点上面的「显示令牌」核对一下首尾字符。'
      )
    } else {
      showResult('err', '<b>校验失败</b>\n' + esc(errText) + (status ? '\nHTTP ' + esc(status) : ''))
    }
  }
  return false
}

async function saveConnection() {
  const patch = readForm()
  const res = await send('meta:set', { patch })
  if (!res || !res.ok) {
    showResult('err', '<b>保存失败</b>\n' + esc((res && res.error) || '未知错误'))
    return
  }
  const ok = await testConnection(true, patch.token)
  if (ok) {
    showResult('ok', '正在做首次同步…')
    const sync = await send('sync:run', { reason: 'options' })
    if (sync && sync.ok) {
      showResult(
        'ok',
        '<b>✓ 配对成功，已完成首次同步</b>\n' +
        '推送 ' + (sync.pushed || 0) + ' 张卡 / 拉取 ' + (sync.pulled || 0) + ' 张卡' +
        (sync.stale && sync.stale.length ? '（' + sync.stale.length + ' 张以 DSH 版本为准）' : '') + '\n' +
        '现在可以关掉这个页面，去网页上划词了。'
      )
    } else {
      showResult(
        'err',
        '<b>配对成功，但首次同步失败</b>\n' + esc((sync && (sync.error || sync.code)) || '未知错误') + '\n' +
        '数据没有丢，会在下次同步时自动重试。'
      )
    }
  }
}

async function savePrefs() {
  const patch = readForm()
  delete patch.host
  delete patch.token
  const res = await send('meta:set', { patch })
  $('prefs-state').textContent = res && res.ok ? '✓ 已保存 ' + new Date().toLocaleTimeString('zh-CN') : '✗ ' + ((res && res.error) || '失败')
}

async function loadGlossaryInfo() {
  const res = await send('glossary:info')
  if (res && res.ok) {
    $('glossary-info').textContent = '内置词表：' + res.count + ' 个 CET4/CET6 词条（离线可查）。示例：' + res.sample.slice(0, 4).map((s) => s.word + ' ' + (s.zh || '').slice(0, 12)).join('；')
  } else {
    $('glossary-info').textContent = '内置词表读取失败：' + ((res && res.error) || '未知')
  }
}

function log(text) {
  $('diag').textContent = '[' + new Date().toLocaleTimeString('zh-CN') + '] ' + text
}

async function runDiagnostics() {
  const lines = []
  const push = (k, v) => lines.push(k.padEnd(18, ' ') + v)
  try {
    const meta = await send('meta:get')
    push('扩展 ID', chrome.runtime.id)
    push('DSH 地址', (meta.meta && meta.meta.host) || '(空)')
    push('令牌', meta.meta && meta.meta.token ? '已配置（' + meta.meta.token.length + ' 位）' : '未配置')
    push('上次同步', meta.meta && meta.meta.lastSyncAt ? new Date(meta.meta.lastSyncAt).toLocaleString('zh-CN') + ' / ' + (meta.meta.lastSyncCode || '') : '从未')
    if (meta.meta && meta.meta.lastSyncError) push('同步错误', meta.meta.lastSyncError)

    const health = await send('sync:health')
    push('宿主连接', health.health && health.health.ok ? '正常' + JSON.stringify(health.health.chrome || {}) : '失败：' + JSON.stringify(health.health || {}))

    const stats = await send('stats:get', { days: 30 })
    if (stats.ok) {
      push('卡库', '共 ' + stats.stats.cards.total + ' 张（新 ' + stats.stats.states.new + ' / 学 ' + stats.stats.states.learning + ' / 复习 ' + stats.stats.states.review + '）')
      push('待复习', stats.stats.due.count + ' 张')
      push('今日', '复习 ' + stats.stats.today.reviews + ' 次 · 新卡 ' + stats.stats.today.newCards + ' · 连续 ' + stats.stats.streak + ' 天')
    } else {
      push('卡库', '读取失败：' + stats.error)
    }
    const info = await send('glossary:info')
    push('内置词表', info.ok ? info.count + ' 词' : '读取失败')
    const lookup = await send('dict:lookup', { text: 'resilient' })
    push('抽样查词', lookup.ok ? (lookup.result.source + ' / ' + ((lookup.result.defs[0] && (lookup.result.defs[0].zh || lookup.result.defs[0].en)) || '无释义')) : '失败：' + lookup.error)
  } catch (e) {
    push('异常', String((e && e.message) || e))
  }
  $('diag').textContent = lines.join('\n')
}

// ── 事件绑定 ─────────────────────────────────────────────────────────────
$('btn-save').addEventListener('click', saveConnection)
$('btn-check').addEventListener('click', () => testConnection(true))

$('btn-reveal-token').addEventListener('click', () => {
  const input = $('token')
  const button = $('btn-reveal-token')
  const revealed = input.type === 'text'
  input.type = revealed ? 'password' : 'text'
  button.textContent = revealed ? '显示令牌' : '隐藏令牌'
})

$('btn-sync').addEventListener('click', async () => {
  const button = $('btn-sync')
  button.disabled = true
  showResult('work', '正在同步…')
  const res = await send('sync:run', { reason: 'options-manual' })
  button.disabled = false
  // 同步结果同样就地显示（以前只写底部诊断框，等于没反馈）
  if (res && res.ok) {
    showResult(
      'ok',
      '<b>✓ 同步完成</b>\n' +
      '推送 ' + (res.pushed || 0) + ' 张卡 / 拉取 ' + (res.pulled || 0) + ' 张卡 · 事件 ' + (res.pushedEvents || 0) + ' 条\n' +
      (res.stale && res.stale.length ? '有 ' + res.stale.length + ' 张卡以 DSH 版本为准（两端都改过）' : '两端已一致')
    )
  } else {
    const hint =
      res && res.code === 'E_NO_TOKEN'
        ? '\n\n还没配对：先填令牌再点「保存并测试」。'
        : res && res.code === 'E_AUTH'
          ? '\n\n令牌无效：回 DSH 面板重新复制。'
          : ''
    showResult('err', '<b>同步失败</b>\n' + esc((res && (res.error || res.code)) || '未知错误') + hint)
  }
  testConnection(false)
})

$('btn-save-prefs').addEventListener('click', savePrefs)

$('btn-import').addEventListener('click', async () => {
  const words = $('import-words')
    .value.split(/[\s,，;；\n\r]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (!words.length) {
    $('data-state').textContent = '请输入单词'
    return
  }
  const res = await send('card:import', { words })
  $('data-state').textContent = res.ok ? '✓ 新建 ' + res.created + ' 张卡（已存在 ' + res.skipped + ' 张已跳过）' : '✗ ' + res.error
  if (res.ok) $('import-words').value = ''
})

$('btn-export').addEventListener('click', async () => {
  const res = await send('card:list', { limit: 100000 })
  if (!res.ok) {
    $('data-state').textContent = '✗ ' + res.error
    return
  }
  const payload = { exportedAt: new Date().toISOString(), extensionId: chrome.runtime.id, total: res.total, cards: res.cards }
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = 'english-learning-cards-' + new Date().toISOString().slice(0, 10) + '.json'
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 4000)
  $('data-state').textContent = '✓ 已导出 ' + res.total + ' 张卡'
})

$('btn-purge').addEventListener('click', async () => {
  const res = await send('purge', { days: 30 })
  $('data-state').textContent = res.ok ? '✓ 清理回收站 ' + res.removed + " 张，词典缓存 " + res.cache + ' 条' : '✗ ' + res.error
})

$('btn-diag').addEventListener('click', () => {
  $('diag').textContent = '自检中…'
  runDiagnostics()
})

for (const id of ['selectionEnabled', 'autoSpeak', 'accent', 'mode']) {
  $(id).addEventListener('change', savePrefs)
}

load()
