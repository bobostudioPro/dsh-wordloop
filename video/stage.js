// dsh-wordloop 宣传片 — 舞台引擎
//
// 契约（渲染器依赖它，别改）：
//   window.seek(t)   把画面设成第 t 秒的状态；纯函数式，同一 t 永远同一画面
//   window.__ready   素材与时间线就绪后置 true
//
// 为什么不用 CSS 过渡/动画：录制要能**随机访问任意时刻**（先出关键帧看构图，
// 再整片渲染）。CSS 动画是"播放"语义，做不到跳帧；所以动效一律由 t 现算。
//
// 动效性格跟着新版落地页走：页面用 .55s ease + 16px 位移的平静淡入，没有回弹。
// 所以这里**不用 easeOutBack**，位移幅度也收小 —— 弹跳感与"阅读期刊"的调性不符。

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v)
const lerp = (a, b, t) => a + (b - a) * t
const easeOutCubic = (t) => 1 - Math.pow(1 - clamp01(t), 3)
const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)
const easeOutExpo = (t) => (clamp01(t) === 1 ? 1 : 1 - Math.pow(2, -10 * clamp01(t)))
/** 在 [from, from+dur] 区间内做缓动，返回 0..1 */
const span = (t, from, dur, ease = easeOutCubic) => ease(clamp01((t - from) / dur))

const $ = (id) => document.getElementById(id)

let els = {}
const cacheEls = () => {
  const ids = ['bgGlow', 'hk-kicker', 'hk-title', 'hk-title-text', 'hk-scribble', 'hk-sub', 'hk-frame', 'hk-zoom', 'hk-hl', 'hk-card',
    'cd-title', 'cd-sub', 'cd-card', 'cd-c1', 'cd-c2', 'cd-c3', 'cd-c4', 'cd-bank', 'cd-count',
    'rv-title', 'rv-sub', 'rv-keys', 'rv-wrap', 'rv-mask', 'rv-grades', 'rv-cursor', 'rv-tag',
    'st-title', 'st-sub', 'st-row', 'st-wrap', 'st-mask', 'st-n1', 'st-n2', 'st-n3',
    'lo-title', 'lo-sub', 'lo-flow', 'lo-a', 'lo-b', 'lo-dot', 'lo-chips',
    'in-title', 'in-sub', 'in-term', 'in-code', 'in-caret', 'in-foot', 'in-ok',
    'ot-kicker', 'ot-logo', 'ot-line', 'ot-meta', 'cornerBrand']
  els = {}
  for (const id of ids) els[id] = $(id)
  els.grades = [...document.querySelectorAll('.grade')]
  els.loChips = [...document.querySelectorAll('#lo-chips span')]
  els.scenes = [...document.querySelectorAll('.scene')]
}

const S = { timeline: null, meta: null, scale: 1, cardBox: null, wordBox: null }

function measure() {
  const body = document.querySelector('.browser-body')
  const bodyW = body.getBoundingClientRect().width
  const m = S.meta
  S.scale = bodyW / m.page.w
  const pad = m.card.pad
  S.cardBox = {
    left: (m.card.x - pad) * S.scale,
    top: (m.card.y - pad) * S.scale,
    width: (m.card.w + pad * 2) * S.scale
  }
  S.wordBox = {
    left: (m.word.x - 3) * S.scale,
    top: (m.word.y - 2) * S.scale,
    width: (m.word.w + 6) * S.scale,
    height: (m.word.h + 5) * S.scale
  }
  els['hk-card'].style.width = S.cardBox.width + 'px'
  els['hk-card'].style.left = S.cardBox.left + 'px'
  els['hk-card'].style.top = S.cardBox.top + 'px'
  const hl = els['hk-hl']
  hl.style.left = S.wordBox.left + 'px'
  hl.style.top = S.wordBox.top + 'px'
  hl.style.width = S.wordBox.width + 'px'
  hl.style.height = S.wordBox.height + 'px'
}

// ── 场景渲染器：只依赖 (lt, t) ────────────────────────────────────────────
const SCENES = {

  // 01 划一下：高亮扫过 → 词卡弹出 → 手绘圈收尾
  hook(lt, t) {
    const k = span(lt, 0.15, 0.55)
    els['hk-kicker'].style.opacity = k
    els['hk-kicker'].style.transform = `translateX(${lerp(-18, 0, k)}px)`

    const chars = els['hk-title-text'].children
    for (let i = 0; i < chars.length; i++) {
      const p = span(lt, 0.3 + i * 0.075, 0.6)
      chars[i].style.opacity = p
      chars[i].style.transform = `translateY(${lerp(26, 0, p)}px)`
    }
    const sub = span(lt, 1.35, 0.55)
    els['hk-sub'].style.opacity = sub * 0.95
    els['hk-sub'].style.transform = `translateY(${lerp(16, 0, sub)}px)`

    // 手绘圈：最后逐笔画出（stroke-dashoffset），呼应页面 h1 的橄榄绿圈
    const path = els['hk-scribble'].querySelector('path')
    const len = path.getTotalLength ? path.getTotalLength() : 340
    const draw = span(lt, 2.5, 0.75, easeInOutCubic)
    path.style.strokeDasharray = String(len)
    path.style.strokeDashoffset = String(lerp(len, 0, draw))
    els['hk-scribble'].style.opacity = draw > 0 ? '1' : '0'

    const f = span(lt, 0.05, 0.85, easeOutExpo)
    els['hk-frame'].style.opacity = f
    els['hk-frame'].style.transform = `translateX(${lerp(56, 0, f)}px)`

    // 推镜：以目标词为原点缓慢放大（页面 .hero-shot 也有一个轻微的入场）
    const push = easeInOutCubic(clamp01((lt - 0.15) / 4.3))
    const zoom = els['hk-zoom']
    zoom.style.transformOrigin =
      `${(((S.meta.word.x + S.meta.word.w / 2) / S.meta.page.w) * 100).toFixed(1)}% ` +
      `${((S.meta.word.y / S.meta.page.h) * 100).toFixed(1)}%`
    zoom.style.transform = `scale(${lerp(1.02, 1.24, push).toFixed(4)})`

    const sweep = span(lt, 0.95, 0.5, easeInOutCubic)
    const hl = els['hk-hl']
    hl.style.transform = `scaleX(${sweep})`
    hl.style.transformOrigin = 'left center'
    hl.style.opacity = sweep > 0 ? '1' : '0'

    const pop = span(lt, 1.7, 0.6)
    const card = els['hk-card']
    card.style.opacity = clamp01((lt - 1.68) / 0.3)
    card.style.transform = `translateY(${lerp(18, 0, pop)}px) scale(${lerp(0.94, 1, pop)})`
    card.style.transformOrigin = '50% 100%'
  },

  // 02 词卡与收卡：四点标注 → 按下收卡 → 卡片飞进卡库，计数 +1
  card(lt, t) {
    const ti = span(lt, 0.1, 0.55)
    els['cd-title'].style.opacity = ti
    els['cd-title'].style.transform = `translateY(${lerp(16, 0, ti)}px)`
    els['cd-sub'].style.opacity = span(lt, 0.35, 0.55) * 0.9
    els['cd-sub'].style.transform = `translateY(${lerp(12, 0, span(lt, 0.35, 0.55))}px)`

    const enter = span(lt, 0.0, 0.6, easeOutExpo)
    const card = els['cd-card']
    const fly = span(lt, 3.1, 0.9, easeInOutCubic)
    const bob = Math.sin(lt * 1.2) * 3
    card.style.opacity = String(enter * (1 - fly * 0.94))
    card.style.transform =
      `translate(${lerp(0, 410, fly)}px, ${lerp(bob, 600, fly)}px) ` +
      `scale(${lerp(lerp(1.04, 1, enter), 0.08, fly)}) rotate(${lerp(0, -6, fly)}deg)`

    const spots = [
      ['cd-c1', 0.6, 22, -58], ['cd-c2', 1.1, 66, 62], ['cd-c3', 1.6, 112, 178], ['cd-c4', 2.1, 38, -132]
    ]
    for (const [id, at, dx, dy] of spots) {
      const p = span(lt, at, 0.5)
      const el = els[id]
      el.style.opacity = clamp01((lt - at) / 0.3)
      el.style.transform = `translate(${lerp(dx + 16, dx, p)}px, ${lerp(dy, dy, p)}px)`
      el.style.left = '560px'
      el.style.top = '150px'
      el.style.setProperty('--line', String(span(lt, at + 0.12, 0.4)))
    }

    const n = lt >= 4.0 ? 1 : 0
    els['cd-count'].textContent = String(n)
    els['cd-count'].style.display = 'inline-block'
    const bank = els['cd-bank']
    const bankIn = span(lt, 0.45, 0.5)
    bank.style.opacity = bankIn
    bank.style.transform = `translateY(${lerp(14, 0, bankIn)}px)`
  },

  // 03 抽卡复习：面板揭示 → 四档依次点亮 → 光标点「良好」→ 浮出下次间隔
  review(lt, t) {
    const ti = span(lt, 0.1, 0.55)
    els['rv-title'].style.opacity = ti
    els['rv-title'].style.transform = `translateY(${lerp(16, 0, ti)}px)`
    els['rv-sub'].style.opacity = span(lt, 0.35, 0.55) * 0.9
    els['rv-keys'].style.opacity = span(lt, 2.3, 0.55) * 0.9

    const wipe = span(lt, 0.15, 1.0, easeInOutCubic)
    const wrap = els['rv-wrap']
    const inS = span(lt, 0.0, 0.65, easeOutExpo)
    wrap.style.opacity = inS
    wrap.style.transform = `translateY(${lerp(22, 0, inS)}px) rotate(1.5deg) scale(${lerp(0.99, 1, inS)})`
    els['rv-mask'].style.height = `${lerp(100, 0, wipe)}%`

    const litAt = [2.4, 2.85, 3.3, 3.75]
    els.grades.forEach((g, i) => {
      const p = span(lt, litAt[i], 0.4)
      g.classList.toggle('on', p > 0.5)
      g.style.opacity = String(0.5 + 0.5 * p)
    })

    const dispW = wrap.getBoundingClientRect().width
    const gr = els.grades[2].getBoundingClientRect()
    const wr = wrap.getBoundingClientRect()
    const target = { x: gr.left - wr.left + gr.width / 2, y: gr.top - wr.top + gr.height / 2 }
    const move = span(lt, 4.55, 0.85, easeInOutCubic)
    const press = span(lt, 5.35, 0.3)
    const cur = els['rv-cursor']
    cur.style.opacity = lt > 4.35 ? clamp01((lt - 4.35) / 0.35) : '0'
    cur.style.left = `${lerp(dispW * 0.84, target.x, move)}px`
    cur.style.top = `${lerp(dispW * 0.58, target.y, move)}px`
    cur.style.transform = `translate(-50%, -50%) scale(${lerp(1, 0.78, press)})`

    const tag = span(lt, 5.55, 0.55)
    const tg = els['rv-tag']
    tg.style.opacity = clamp01((lt - 5.55) / 0.35)
    tg.style.transform = `translateY(${lerp(18, 0, tag)}px)`
  },

  // 04 统计：标题 → 三个数字滚动 → 面板揭示 + 一道高光扫过
  stats(lt, t) {
    const ti = span(lt, 0.1, 0.55)
    els['st-title'].style.opacity = ti
    els['st-title'].style.transform = `translateY(${lerp(16, 0, ti)}px)`
    els['st-sub'].style.opacity = span(lt, 0.35, 0.55) * 0.9

    // 数字与截图里的真实值对齐（18 / 6 天 / 86%）
    const nums = [[els['st-n1'], 18, ''], [els['st-n2'], 6, ' 天'], [els['st-n3'], 86, '%']]
    nums.forEach(([el, target, suffix], i) => {
      const p = span(lt, 0.75 + i * 0.35, 1.0, easeOutExpo)
      el.textContent = Math.round(target * p) + (p > 0.02 ? suffix : '')
      el.style.opacity = String(0.3 + 0.7 * p)
    })
    const rp = span(lt, 0.65, 0.6)
    els['st-row'].style.opacity = clamp01((lt - 0.65) / 0.35)
    els['st-row'].style.transform = `translateY(${lerp(14, 0, rp)}px)`

    const wipe = span(lt, 0.15, 1.0, easeInOutCubic)
    const wrap = els['st-wrap']
    const inS = span(lt, 0.0, 0.65, easeOutExpo)
    wrap.style.opacity = inS
    wrap.style.transform = `translateY(${lerp(22, 0, inS)}px)`
    els['st-mask'].style.left = `${lerp(0, 100, wipe)}%`
    els['st-mask'].style.width = '100%'

    const shine = span(lt, 2.0, 1.5, easeInOutCubic)
    els['st-heat'].style.background = shine > 0 && shine < 1
      ? `linear-gradient(104deg, transparent ${(shine * 130 - 30).toFixed(1)}%, rgba(47,97,67,.10) ${(shine * 130).toFixed(1)}%, transparent ${(shine * 130 + 18).toFixed(1)}%)`
      : 'none'
  },

  // 05 数据不出本机：两侧节点入场 → 连线生长 → 脉冲来回跑 → 标签浮现
  local(lt, t) {
    const ti = span(lt, 0.1, 0.55)
    els['lo-title'].style.opacity = ti
    els['lo-title'].style.transform = `translateY(${lerp(16, 0, ti)}px)`
    els['lo-sub'].style.opacity = span(lt, 0.35, 0.55) * 0.92

    const a = span(lt, 0.55, 0.6)
    const b = span(lt, 0.75, 0.6)
    els['lo-a'].style.opacity = clamp01((lt - 0.55) / 0.35)
    els['lo-a'].style.transform = `translateX(${lerp(-22, 0, a)}px)`
    els['lo-b'].style.opacity = clamp01((lt - 0.75) / 0.35)
    els['lo-b'].style.transform = `translateX(${lerp(22, 0, b)}px)`

    const line = span(lt, 1.2, 0.65, easeInOutCubic)
    const link = document.querySelector('.link')
    link.style.opacity = String(line)

    const start = 1.9, period = 1.2
    const phase = lt < start ? 0 : ((lt - start) % period) / period
    const trip = Math.floor(Math.max(0, lt - start) / period)
    const dir = trip % 2 === 0 ? 1 : -1
    const eased = easeInOutCubic(phase)
    const linkW = link.getBoundingClientRect().width
    const dot = els['lo-dot']
    dot.style.opacity = lt < start ? '0' : String(0.45 + 0.55 * Math.sin(phase * Math.PI))
    dot.style.left = `${lerp(0, linkW - 14, dir > 0 ? eased : 1 - eased)}px`

    els.loChips.forEach((c, i) => {
      const at = 2.4 + i * 0.18
      const p = span(lt, at, 0.5)
      c.style.opacity = clamp01((lt - at) / 0.34)
      c.style.transform = `translateY(${lerp(14, 0, p)}px)`
    })
  },

  // 06 安装：终端入场 → 命令逐字打出 → 复制成功 → 提示浮现
  install(lt, t) {
    const ti = span(lt, 0.1, 0.55)
    els['in-title'].style.opacity = ti
    els['in-title'].style.transform = `translateY(${lerp(16, 0, ti)}px)`
    els['in-sub'].style.opacity = span(lt, 0.35, 0.55) * 0.9

    const term = span(lt, 0.35, 0.6, easeOutExpo)
    els['in-term'].style.opacity = clamp01((lt - 0.35) / 0.35)
    els['in-term'].style.transform = `translateX(-50%) translateY(${lerp(18, 0, term)}px)`

    const CMD = 'dsh plugin --profile desktop add dsh-wordloop'
    const typed = Math.round(CMD.length * span(lt, 0.7, 2.05))
    els['in-code'].textContent = CMD.slice(0, typed)
    const blink = Math.floor(lt * 2.2) % 2 === 0
    els['in-caret'].style.opacity = lt > 0.65 ? (typed < CMD.length ? '1' : (blink ? '1' : '0.15')) : '1'

    els['in-ok'].style.opacity = clamp01((lt - 3.3) / 0.3)
    els['in-ok'].style.display = 'inline-block'
    els['in-foot'].style.opacity = clamp01((lt - 2.65) / 0.5)
  },

  // 07 收尾：深绿落版带 + 标志 + 主标逐字 + 网址
  outro(lt, t) {
    els['ot-kicker'].style.opacity = span(lt, 0.05, 0.5) * 0.9
    els['ot-kicker'].style.transform = `translateY(${lerp(12, 0, span(lt, 0.05, 0.5))}px)`

    const logo = span(lt, 0.2, 0.65)
    els['ot-logo'].style.opacity = clamp01((lt - 0.2) / 0.4)
    els['ot-logo'].style.transform = `scale(${lerp(0.96, 1, logo)})`

    const chars = els['ot-line'].children
    for (let i = 0; i < chars.length; i++) {
      const p = span(lt, 0.65 + i * 0.055, 0.6)
      chars[i].style.display = 'inline-block'
      chars[i].style.opacity = p
      chars[i].style.transform = `translateY(${lerp(20, 0, p)}px)`
    }
    const meta = span(lt, 1.7, 0.65)
    els['ot-meta'].style.opacity = meta * 0.95
    els['ot-meta'].style.transform = `translateY(${lerp(12, 0, meta)}px)`
  }
}

// 标题拆字：动效更细腻，也便于错开
function splitChars(el) {
  const text = el.textContent.trim()
  el.textContent = ''
  for (const ch of text) {
    const s = document.createElement('span')
    s.textContent = ch
    s.style.display = 'inline-block'
    el.appendChild(s)
  }
}

// ── 主循环：seek ───────────────────────────────────────────────────────────
function seek(t) {
  if (!S.timeline) return
  const tl = S.timeline

  // 背景：纸面上缓慢漂移的一角柔光
  const g = els.bgGlow
  g.style.left = `${lerp(-420, 380, 0.5 + 0.5 * Math.sin(t * 0.12))}px`
  g.style.top = `${lerp(-520, -220, 0.5 + 0.5 * Math.cos(t * 0.1))}px`

  // 角落水印：第 2 幕起出现，收尾时让位给主标志
  const showCb = t > 4.9 && t < 33.9
  els.cornerBrand.style.opacity = String(showCb ? span(t - 4.9, 0, 0.5) * (1 - span(t, 33.5, 0.4)) : 0)

  for (const sc of tl.scenes) {
    const el = document.getElementById(sc.id)
    const lt = t - sc.start
    const visible = lt > -0.25 && lt < sc.dur + 0.15
    el.classList.toggle('on', visible)
    if (!visible) continue
    const fin = clamp01(lt / 0.4)
    const fout = clamp01((sc.dur - lt) / 0.32)
    el.style.opacity = String(Math.min(fin, fout))

    // 章节小标（mono 编号 + 中文）统一入场：与页面 .section-label 的观感一致
    const ch = el.querySelector('.chapter')
    if (ch) {
      const p = span(lt, 0.0, 0.5)
      ch.style.opacity = String(p)
      ch.style.transform = `translateX(${lerp(-12, 0, p)}px)`
    }

    const fn = SCENES[sc.id]
    if (fn) fn(lt, t)
  }
}

// ── 启动 ───────────────────────────────────────────────────────────────────
Promise.all([
  fetch('timeline.json').then((r) => r.json()),
  fetch('assets/asset-meta.json').then((r) => r.json())
]).then(([tl, meta]) => {
  S.timeline = tl
  S.meta = meta
  cacheEls()
  splitChars(els['hk-title-text'])
  // 标题后半句转品牌绿（对应页面 h1 里 <span> 的绿色）
  const chars = els['hk-title-text'].children
  for (let i = 4; i < chars.length; i++) chars[i].style.color = 'var(--brand)'
  splitChars(els['ot-line'])
  // ⚠ 必须先让第一幕可见再量尺寸：所有场景默认 display:none，
  //   而 display:none 子树的 getBoundingClientRect() 全是 0，
  //   于是 scale 算成 0、卡片与高亮全变成 0 宽 —— 画面上就是"没出现"。
  document.getElementById('hook').classList.add('on')
  measure()
  window.TIMELINE = tl
  seek(0)
  requestAnimationFrame(() => { measure(); seek(0); window.__ready = true })
  window.__error = null
}).catch((e) => {
  window.__error = String(e && e.stack ? e.stack : e)
  window.__ready = false
})

window.__S = S
window.__els = els
window.seek = seek
window.__seek = seek
