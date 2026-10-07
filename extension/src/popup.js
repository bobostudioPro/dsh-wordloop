// english-learning — 弹窗：今日进度 / 待复习 / 模式切换 / 手动同步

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

const pct = (v) => (v === null || v === undefined ? '–' : Math.round(v * 100) + '%')
const fmtTime = (ts) => (ts ? new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '—')

async function refresh() {
  const [statsRes, metaRes, healthRes] = await Promise.all([send('stats:get', { days: 30 }), send('meta:get'), send('sync:health')])
  const meta = (metaRes && metaRes.meta) || {}
  const stats = (statsRes && statsRes.stats) || null

  // 宿主连接状态
  const health = (healthRes && healthRes.health) || {}
  const dot = $('host-dot')
  const text = $('host-text')
  if (health.ok) {
    dot.className = 'dot on'
    text.textContent = 'DSH 已连接'
  } else if (!meta.token) {
    dot.className = 'dot warn'
    text.textContent = '未配对'
  } else {
    dot.className = 'dot off'
    text.textContent = health.error || 'DSH 未运行'
  }

  if (stats) {
    $('s-due').textContent = stats.due.count
    $('s-new').textContent = stats.today.newCards
    $('s-streak').innerHTML = stats.streak + '<span class="u">天</span>'
    $('s-acc').textContent = pct(stats.today.accuracy)
    $('s-total').textContent = stats.cards.total

    const target = Number(meta.dailyGoal) > 0 ? Number(meta.dailyGoal) : 30
    const done = stats.today.reviews
    $('today-label').textContent = '今日目标 ' + done + ' / ' + target
    $('today-bar').style.width = Math.min(100, Math.round((done / target) * 100)) + '%'
    $('today-detail').textContent =
      '复习 ' + done + ' 次 · 新卡 ' + stats.today.newCards + ' 张 · 用时 ' + stats.today.minutes + ' 分钟'
  }

  // 模式
  const mode = meta.mode || 'flip'
  for (const btn of document.querySelectorAll('#modes button')) {
    btn.classList.toggle('on', btn.dataset.mode === mode)
  }
  $('mode-hint').textContent = { flip: '看词猜义', listen: '听音辨词', cloze: '补全句子', choice: '四选一' }[mode] || ''

  // 划词开关
  const enabled = meta.selectionEnabled !== false
  $('btn-toggle').textContent = '划词取词：' + (enabled ? '开' : '关')

  // 同步状态
  const note = $('sync-note')
  if (meta.lastSyncCode === 'E_AUTH') {
    note.className = 'tiny err'
    note.textContent = '⚠ DSH 令牌失效，请到「设置」重新配对'
  } else if (meta.lastSyncAt) {
    note.className = 'tiny'
    note.textContent = '上次同步 ' + fmtTime(meta.lastSyncAt) + (meta.lastSyncError ? ' · 失败：' + meta.lastSyncError : ' · 正常')
  } else if (!meta.token) {
    note.className = 'tiny warn'
    note.textContent = '未配对：在「设置」填入 DSH 面板里的令牌即可双向同步'
  } else {
    note.className = 'tiny'
    note.textContent = '尚未同步（点 ⟳ 立即同步）'
  }
}

$('btn-study').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('src/study.html') })
  window.close()
})

$('btn-sync').addEventListener('click', async () => {
  const btn = $('btn-sync')
  btn.disabled = true
  btn.textContent = '同步中…'
  const res = await send('sync:run', { reason: 'popup' })
  btn.disabled = false
  // 恢复图标+文字（不直接覆盖 textContent，会把图标抹掉）
  btn.textContent = ''
  if (self.ELICONS) btn.appendChild(self.ELICONS.el('sync', 13))
  btn.appendChild(document.createTextNode(' 同步'))
  const note = $('sync-note')
  if (res && res.ok) {
    note.className = 'tiny ok'
    note.textContent = '✓ 推送 ' + (res.pushed || 0) + ' 张 / 拉取 ' + (res.pulled || 0) + ' 张' + (res.stale && res.stale.length ? ' · ' + res.stale.length + ' 张以 DSH 为准' : '')
  } else {
    note.className = 'tiny err'
    note.textContent = '✗ ' + ((res && (res.error || res.code)) || '同步失败')
  }
  refresh()
})

$('btn-toggle').addEventListener('click', async () => {
  const metaRes = await send('meta:get')
  const enabled = !(metaRes && metaRes.meta && metaRes.meta.selectionEnabled !== false)
  await send('meta:set', { patch: { selectionEnabled: enabled } })
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
  if (tabs[0] && tabs[0].id) chrome.tabs.sendMessage(tabs[0].id, { type: 'selection:toggled', enabled }).catch(() => {})
  refresh()
})

$('btn-options').addEventListener('click', () => chrome.runtime.openOptionsPage())

$('btn-dsh').addEventListener('click', async () => {
  const metaRes = await send('meta:get')
  const host = (metaRes && metaRes.meta && metaRes.meta.host) || 'http://127.0.0.1:19387'
  chrome.tabs.create({ url: host })
})

// 复习模式切换：立即写回并给出可见反馈（以前只有按钮描边变化，容易以为没生效）
const MODE_NAME = { flip: '翻卡', listen: '听音', cloze: '完形', choice: '选择' }
for (const btn of document.querySelectorAll('#modes button')) {
  btn.addEventListener('click', async () => {
    const mode = btn.dataset.mode
    const res = await send('meta:set', { patch: { mode } })
    const note = $('sync-note')
    if (res && res.ok) {
      note.className = 'tiny ok'
      note.textContent = '✓ 复习模式已切到「' + (MODE_NAME[mode] || mode) + '」'
    } else {
      note.className = 'tiny err'
      note.textContent = '✗ 切换失败：' + ((res && res.error) || '未知错误')
    }
    refresh()
  })
}

refresh()
