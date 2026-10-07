// english-learning — 整页复习（四种模式 + 键盘操作 + 结束统计）
//
// 键盘：空格/回车 显示答案 · 1-4 评分 · S 发音 · R 再来一轮 · Esc 结束
// 数据：队列与评分都走 service worker，保证与浮层/DSH 面板同一套 SRS 状态。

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

const state = {
  mode: 'flip',
  queue: [],
  index: 0,
  revealed: false,
  cardStartedAt: 0,
  session: { graded: 0, correct: 0, ms: 0, grades: [0, 0, 0, 0], byMode: {} },
  answered: false
}

const MODE_LABEL = { flip: '翻卡', listen: '听音', cloze: '完形', choice: '选择' }
const GRADE_LABEL = ['重来', '困难', '良好', '简单']
const GRADE_KEY = ['1', '2', '3', '4']

// ── 发音 ─────────────────────────────────────────────────────────────────
async function speak(text, kind, audio) {
  const res = await send('tts:candidates', { text, kind, accent: 'us', audioUrls: audio || {} })
  const urls = (res && res.urls) || []
  for (const url of urls) {
    try {
      await new Promise((resolve, reject) => {
        const audioEl = new Audio(url)
        let settled = false
        const done = (ok) => {
          if (settled) return
          settled = true
          ok ? resolve() : reject(new Error('fail'))
        }
        audioEl.addEventListener('ended', () => done(true))
        audioEl.addEventListener('error', () => done(false))
        audioEl.play().then(() => {}).catch(() => done(false))
        setTimeout(() => done(false), 6000)
      })
      return
    } catch { /* 下一个来源 */ }
  }
  if (window.speechSynthesis) {
    const u = new SpeechSynthesisUtterance(String(text))
    u.lang = 'en-US'
    u.rate = 0.95
    speechSynthesis.cancel()
    speechSynthesis.speak(u)
  }
}

// ── 渲染 ─────────────────────────────────────────────────────────────────
function renderProgress() {
  const total = state.queue.length
  const done = state.index
  $('p-label').textContent = done + ' / ' + total
  $('p-bar').style.width = total ? Math.round((done / total) * 100) + '%' : '0%'
  const acc = state.session.graded ? Math.round((state.session.correct / state.session.graded) * 100) + '%' : '—'
  $('p-meta').textContent = '本轮 ' + state.session.graded + ' 次 · 正确率 ' + acc
}

function renderCard() {
  const cardEl = $('card')
  cardEl.innerHTML = ''
  $('actions').innerHTML = ''
  state.revealed = false
  state.answered = false

  const row = state.queue[state.index]
  if (!row) return renderFinished()

  const card = row.card
  state.cardStartedAt = Date.now()

  // 题目面（按模式变化）
  if (state.mode === 'listen') {
    const word = document.createElement('div')
    word.className = 'word'
    word.style.cssText = 'display:flex;align-items:center;justify-content:center;gap:10px'
    if (self.ELICONS) word.appendChild(self.ELICONS.el('headphones', 30))
    word.appendChild(document.createTextNode('听音辨词'))
    cardEl.appendChild(word)
    const hint = document.createElement('div')
    hint.className = 'hint'
    hint.textContent = '点「重播」再听一次；想不起来直接点「显示答案」。'
    cardEl.appendChild(hint)
  } else if (state.mode === 'cloze' && card.ai && card.ai.cloze) {
    const word = document.createElement('div')
    word.className = 'word sentence'
    word.textContent = card.ai.cloze
    cardEl.appendChild(word)
  } else {
    const word = document.createElement('div')
    word.className = 'word' + (card.kind === 'sentence' ? ' sentence' : '')
    word.textContent = card.text
    cardEl.appendChild(word)
  }

  const phon = document.createElement('div')
  phon.className = 'phon'
  if (card.phonetic && card.phonetic.us && state.mode !== 'listen') {
    phon.appendChild(document.createTextNode('/' + String(card.phonetic.us).replace(/^\/|\/$/g, '') + '/'))
  }
  const speakBtn = document.createElement('button')
  speakBtn.style.cssText = 'display:inline-flex;align-items:center;gap:6px'
  if (self.ELICONS) speakBtn.appendChild(self.ELICONS.el('speaker', 14))
  speakBtn.appendChild(document.createTextNode(state.mode === 'listen' ? '重播 (S)' : '发音 (S)'))
  speakBtn.addEventListener('click', () => speak(card.text, card.kind, card.phonetic && card.phonetic.audio))
  phon.appendChild(speakBtn)
  if (row.reason === 'new') {
    const b = document.createElement('span')
    b.className = 'badge'
    b.textContent = '新卡'
    phon.appendChild(b)
  } else if (row.reason === 'surprise') {
    const b = document.createElement('span')
    b.className = 'badge'
    b.textContent = '抽卡'
    phon.appendChild(b)
  }
  cardEl.appendChild(phon)

  // 选择题模式：先出选项
  if (state.mode === 'choice' && Array.isArray(card.ai && card.ai.distractors) && card.ai.distractors.length >= 3) {
    renderChoices(cardEl, card, row)
  } else {
    const revealBtn = document.createElement('button')
    revealBtn.className = 'primary'
    revealBtn.id = 'btn-reveal'
    revealBtn.textContent = '显示答案（空格）'
    revealBtn.addEventListener('click', reveal)
    $('actions').appendChild(revealBtn)
  }

  if (state.mode === 'listen') speak(card.text, card.kind, card.phonetic && card.phonetic.audio)
  renderProgress()
}

function renderChoices(cardEl, card, row) {
  const options = [...card.ai.distractors]
  const answer = (card.defs && card.defs[0] && (card.defs[0].zh || card.defs[0].en)) || card.text
  // 正确答案随机插入
  const at = Math.floor(Math.random() * (options.length + 1))
  options.splice(at, 0, answer)
  const box = document.createElement('div')
  box.className = 'choices'
  options.forEach((text, i) => {
    const btn = document.createElement('button')
    btn.textContent = String.fromCharCode(65 + i) + '. ' + text
    btn.addEventListener('click', () => {
      if (state.answered) return
      state.answered = true
      const right = text === answer
      btn.classList.add(right ? 'right' : 'wrong')
      for (const other of box.querySelectorAll('button')) {
        if (other.textContent.endsWith(answer)) other.classList.add('right')
        other.disabled = true
      }
      state.autoGrade = right ? 2 : 0
      setTimeout(reveal, 420)
    })
    box.appendChild(btn)
  })
  cardEl.appendChild(box)
  const hint = document.createElement('div')
  hint.className = 'hint'
  hint.textContent = '选出正确释义'
  cardEl.appendChild(hint)
}

function reveal() {
  if (state.revealed) return
  state.revealed = true
  const card = state.queue[state.index].card
  const cardEl = $('card')

  const box = document.createElement('div')
  box.className = 'answer'
  for (const def of card.defs || []) {
    const row = document.createElement('div')
    row.className = 'def'
    if (def.pos) {
      const p = document.createElement('span')
      p.className = 'p'
      p.textContent = def.pos
      row.appendChild(p)
    }
    row.appendChild(document.createTextNode([def.zh, def.en].filter(Boolean).join('  ')))
    box.appendChild(row)
  }
  if (card.translation && card.kind === 'sentence') {
    const t = document.createElement('div')
    t.className = 'def'
    t.textContent = card.translation
    box.appendChild(t)
  }
  for (const ex of (card.examples || []).slice(0, 2)) {
    const row = document.createElement('div')
    row.className = 'ex'
    row.textContent = [ex.en, ex.zh].filter(Boolean).join(' — ')
    box.appendChild(row)
  }
  if (!box.childNodes.length) {
    const row = document.createElement('div')
    row.className = 'hint'
    row.textContent = '这张卡还没有释义（可在 DSH 面板里点「AI 补卡」）。'
    box.appendChild(row)
  }
  cardEl.appendChild(box)

  // 评分按钮（带间隔预测与颜色编码：重来红 / 困难橙 / 良好蓝 / 简单绿）
  const grades = document.createElement('div')
  grades.className = 'grades'
  const previews = (state.queue[state.index].previews || ['1 分钟', '10 分钟', '1 天', '4 天'])
  GRADE_LABEL.forEach((label, grade) => {
    const btn = document.createElement('button')
    btn.className = 'g' + grade
    const k = document.createElement('span')
    k.className = 'k'
    k.textContent = label + ' (' + GRADE_KEY[grade] + ')'
    const v = document.createElement('span')
    v.className = 'v'
    v.textContent = previews[grade] || ''
    btn.appendChild(k)
    btn.appendChild(v)
    btn.addEventListener('click', () => gradeCard(grade))
    grades.appendChild(btn)
  })
  $('actions').innerHTML = ''
  $('actions').appendChild(grades)
}

async function gradeCard(grade) {
  if (!state.revealed) return
  const row = state.queue[state.index]
  if (!row) return
  const ms = Date.now() - state.cardStartedAt
  const res = await send('review:grade', { cardId: row.card.id, grade, ms, mode: state.mode })

  state.session.graded++
  state.session.ms += ms
  state.session.grades[grade]++
  state.session.byMode[state.mode] = (state.session.byMode[state.mode] || 0) + 1
  if (grade >= 2) state.session.correct++

  // 学习阶段卡片（未毕业）插回队尾，模拟 Anki 的学习步
  if (res && res.ok && res.card && (res.card.srs.state === 'learning' || res.card.srs.state === 'relearning')) {
    state.queue.push({ card: res.card, reason: 'learning', previews: res.preview })
  }
  state.index++
  renderCard()
}

function renderFinished() {
  const cardEl = $('card')
  cardEl.innerHTML = ''
  const total = state.session.graded
  const acc = total ? Math.round((state.session.correct / total) * 100) : 0

  const title = document.createElement('div')
  title.className = 'done-title'
  title.style.textAlign = 'center'
  title.textContent = total ? '本轮完成' : '今日没有待复习的卡'
  cardEl.appendChild(title)

  if (total) {
    const grid = document.createElement('div')
    grid.className = 'done-stats'
    const items = [
      ['复习次数', String(total), ''],
      ['正确率', acc + '%', acc >= 80 ? 'ok' : acc >= 60 ? 'warn' : 'err'],
      ['用时', (Math.round(state.session.ms / 60000 * 10) / 10) + '', '分钟']
    ]
    for (const [k, v, tone] of items) {
      const cell = document.createElement('div')
      cell.className = 'stat' + (tone === 'ok' ? ' accent' : '')
      const kEl = document.createElement('div')
      kEl.className = 'k'
      kEl.textContent = k
      const vEl = document.createElement('div')
      vEl.className = 'v'
      vEl.textContent = v
      cell.appendChild(kEl)
      cell.appendChild(vEl)
      grid.appendChild(cell)
    }
    cardEl.appendChild(grid)

    const dist = document.createElement('div')
    dist.className = 'hint'
    dist.style.textAlign = 'center'
    dist.textContent = '重来 ' + state.session.grades[0] + ' · 困难 ' + state.session.grades[1] + ' · 良好 ' + state.session.grades[2] + ' · 简单 ' + state.session.grades[3]
    cardEl.appendChild(dist)
  } else {
    const detail = document.createElement('div')
    detail.className = 'hint'
    detail.style.textAlign = 'center'
    detail.textContent = '去网页上划几个词收卡，或到 DSH 面板导入词表。'
    cardEl.appendChild(detail)
  }

  const statsRes = document.createElement('div')
  statsRes.className = 'hint'
  statsRes.style.textAlign = 'center'
  cardEl.appendChild(statsRes)

  const actions = $('actions')
  actions.innerHTML = ''
  const again = document.createElement('button')
  again.textContent = '再来一轮 (R)'
  again.addEventListener('click', () => start(true))
  actions.appendChild(again)
  const panel = document.createElement('button')
  panel.textContent = '打开 DSH 面板'
  panel.addEventListener('click', async () => {
    const meta = await send('meta:get')
    chrome.tabs.create({ url: (meta && meta.meta && meta.meta.host) || 'http://127.0.0.1:19387' })
  })
  actions.appendChild(panel)

  renderProgress()
  send('stats:get', { days: 1 }).then((res) => {
    const s = res && res.stats
    if (s) statsRes.textContent = '今天已复习 ' + s.today.reviews + ' 次 · 连续 ' + s.streak + ' 天 · 待复习 ' + s.due.count + ' 张'
  })
}

// ── 局生命周期 ───────────────────────────────────────────────────────────
async function start(fresh) {
  const meta = await send('meta:get')
  state.mode = (meta && meta.meta && meta.meta.mode) || 'flip'
  $('mode-badge').textContent = MODE_LABEL[state.mode] || state.mode
  const res = await send('review:queue', {})
  state.queue = (res && res.queue) || []
  state.index = 0
  state.session = { graded: 0, correct: 0, ms: 0, grades: [0, 0, 0, 0], byMode: {} }
  if (fresh) {
    // 再来一轮：把已评分的卡剔除（服务端已更新 due，队列会自然变化）
    const again = await send('review:queue', {})
    state.queue = (again && again.queue) || []
  }
  renderCard()
}

document.addEventListener('keydown', (event) => {
  if (event.target && /INPUT|TEXTAREA/.test(event.target.tagName)) return
  const key = event.key
  if (key === ' ' || key === 'Enter') {
    event.preventDefault()
    if (!state.revealed) reveal()
    return
  }
  if (key === 'Escape') {
    window.close()
    return
  }
  if (key === 's' || key === 'S') {
    const row = state.queue[state.index]
    if (row) speak(row.card.text, row.card.kind, row.card.phonetic && row.card.phonetic.audio)
    return
  }
  if (key === 'r' || key === 'R') {
    start(true)
    return
  }
  const idx = GRADE_KEY.indexOf(key)
  if (idx >= 0 && state.revealed) {
    event.preventDefault()
    gradeCard(state.autoGrade !== undefined && state.mode === 'choice' ? state.autoGrade : idx)
    state.autoGrade = undefined
  }
})

// 听音模式自动发音（进入页面即播一次）
send('sync:health').then((res) => {
  const ok = !!(res && res.ok && res.health && res.health.ok)
  $('host-dot').className = 'dot ' + (ok ? 'on' : 'off')
  $('host-text').textContent = ok ? 'DSH 已连接' : 'DSH 未连接（仅本地复习）'
})

$('btn-done').addEventListener('click', () => window.close())

start(false)
