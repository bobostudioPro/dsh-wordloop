// dsh-wordloop 宣传片 — 舞台引擎
//
// 契约（渲染器依赖它，别改）：
//   window.seek(t)   把画面设成第 t 秒的状态；纯函数式，同一 t 永远同一画面
//   window.__ready   素材与时间线就绪后置 true
//
// 为什么不用 CSS 过渡/动画：录制时要能**随机访问任意时刻**（先出关键帧看构图，
// 再整片渲染）。CSS 动画是"播放"语义，做不到跳帧；所以动效一律由 t 现算。

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v)
const lerp = (a, b, t) => a + (b - a) * t
const easeOutCubic = (t) => 1 - Math.pow(1 - clamp01(t), 3)
const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)
const easeOutBack = (t, s = 1.7) => { const c = clamp01(t); return 1 + (s + 1) * Math.pow(c - 1, 3) + s * Math.pow(c - 1, 2) }
const easeOutExpo = (t) => (clamp01(t) === 1 ? 1 : 1 - Math.pow(2, -10 * clamp01(t)))
/** 在 [from, from+dur] 区间内做缓动，返回 0..1 */
const span = (t, from, dur, ease = easeOutCubic) => ease(clamp01((t - from) / dur))
const fade = (t, from, dur) => clamp01((t - from) / dur)

const $ = (id) => document.getElementById(id)

// ── 每帧要写样式的元素先缓存，避免每帧 querySelector ─────────────────────
let els = {}
const cacheEls = () => {
  const ids = ['bgGlow', 'particles', 'hk-kicker', 'hk-title', 'hk-sub', 'hk-frame', 'hk-zoom', 'hk-hl', 'hk-card',
    'cd-title', 'cd-sub', 'cd-card', 'cd-c1', 'cd-c2', 'cd-c3', 'cd-c4', 'cd-bank', 'cd-count',
    'rv-title', 'rv-sub', 'rv-keys', 'rv-wrap', 'rv-mask', 'rv-grades', 'rv-cursor', 'rv-tag',
    'st-title', 'st-sub', 'st-row', 'st-wrap', 'st-mask', 'st-n1', 'st-n2', 'st-n3',
    'lo-title', 'lo-sub', 'lo-flow', 'lo-a', 'lo-b', 'lo-dot', 'lo-chips',
    'in-title', 'in-sub', 'in-term', 'in-code', 'in-caret', 'in-foot', 'in-ok',
    'ot-logo', 'ot-line', 'ot-meta', 'ot-glow', 'cornerBrand']
  els = {}
  for (const id of ids) els[id] = $(id)
  els.grades = [...document.querySelectorAll('.grade')]
  els.loNodes = [$('lo-a'), $('lo-b')]
  els.loChips = [...document.querySelectorAll('#lo-chips span')]
}

// ── 状态 ───────────────────────────────────────────────────────────────────
const S = { timeline: null, meta: null, scale: 1, cardBox: null, wordBox: null, panelNat: null }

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
  const img = document.querySelector('#rv-wrap .panel')
  S.panelNat = { w: img.naturalWidth / 2, h: img.naturalHeight / 2 }
}

// ── 背景粒子：由 t 直接算出位置（无状态，跳帧也一致）──────────────────────
const PARTICLES = Array.from({ length: 46 }, (_, i) => {
  const a = Math.sin(i * 12.9898) * 43758.5453
  const b = Math.sin(i * 78.233) * 12345.6789
  return { x: (a - Math.floor(a)), y: (b - Math.floor(b)), r: 1 + ((i * 7) % 5) * 0.35, sp: 0.004 + ((i * 13) % 9) * 0.0012 }
})
function drawParticles(t, ctx) {
  ctx.clearRect(0, 0, 1920, 1080)
  for (const p of PARTICLES) {
    const y = ((p.y - t * p.sp) % 1 + 1) % 1
    const x = p.x * 1920 + Math.sin((t + p.x * 10) * 0.4) * 16
    const tw = 0.20 + 0.20 * Math.sin((t + p.x * 6) * 1.6)
    ctx.beginPath()
    ctx.arc(x, y * 1080, p.r, 0, Math.PI * 2)
    ctx.fillStyle = `rgba(150,170,255,${tw.toFixed(3)})`
    ctx.fill()
  }
}

// ── 场景渲染器：只依赖 (lt, t)，不读任何外部状态 ──────────────────────────
const SCENES = {

  // 01 划一下：光标移向单词 → 高亮扫过 → 词卡弹出
  hook(lt, t) {
    const k = span(lt, 0.15, 0.5)
    els['hk-kicker'].style.opacity = k
    els['hk-kicker'].style.transform = `translateX(${lerp(-26, 0, k)}px)`

    const chars = els['hk-title'].children
    for (let i = 0; i < chars.length; i++) {
      const p = span(lt, 0.28 + i * 0.07, 0.55)
      chars[i].style.opacity = p
      chars[i].style.transform = `translateY(${lerp(52, 0, p)}px) scale(${lerp(0.94, 1, p)})`
    }
    const sub = span(lt, 1.15, 0.5)
    els['hk-sub'].style.opacity = sub * 0.95
    els['hk-sub'].style.transform = `translateY(${lerp(18, 0, sub)}px)`

    const f = span(lt, 0.05, 0.8, easeOutExpo)
    els['hk-frame'].style.opacity = f
    els['hk-frame'].style.transform = `translateX(${lerp(90, 0, f)}px) scale(${lerp(1.02, 1, f)})`

    // 推镜：以目标词为原点缓慢放大 —— 既让词卡在画面上更醒目，也带来持续的镜头运动
    const push = easeInOutCubic(clamp01((lt - 0.15) / 4.3))
    const zoom = els['hk-zoom']
    zoom.style.transformOrigin =
      `${(((S.meta.word.x + S.meta.word.w / 2) / S.meta.page.w) * 100).toFixed(1)}% ` +
      `${((S.meta.word.y / S.meta.page.h) * 100).toFixed(1)}%`
    zoom.style.transform = `scale(${lerp(1.02, 1.26, push).toFixed(4)})`

    // 高亮：从左向右扫过单词（transform-origin 在左）
    const sweep = span(lt, 0.92, 0.42, easeInOutCubic)
    const hl = els['hk-hl']
    hl.style.transform = `scaleX(${sweep})`
    hl.style.transformOrigin = 'left center'
    hl.style.opacity = sweep > 0 ? 1 : 0

    // 词卡：弹出（带回弹）
    const pop = span(lt, 1.62, 0.5, (v) => easeOutBack(v, 1.35))
    const card = els['hk-card']
    card.style.opacity = clamp01((lt - 1.6) / 0.22)
    card.style.transform = `translateY(${lerp(26, 0, pop)}px) scale(${lerp(0.86, 1, pop)})`
    card.style.transformOrigin = '50% 100%'
    // 落定后极轻微的呼吸，避免画面"死"住
    if (lt > 2.1) card.style.transform += ` translateY(${(Math.sin((lt - 2.1) * 3.1) * 1.6).toFixed(2)}px)`
  },

  // 02 词卡与收卡：四点标注 → 按下收卡 → 卡片飞进卡库，计数 +1
  card(lt, t) {
    const ti = span(lt, 0.05, 0.5)
    els['cd-title'].style.opacity = ti
    els['cd-title'].style.transform = `translateY(${lerp(22, 0, ti)}px)`
    els['cd-sub'].style.opacity = span(lt, 0.3, 0.5) * 0.9

    // 卡片：入场 → 悬浮微动
    const enter = span(lt, 0.0, 0.55, easeOutExpo)
    const card = els['cd-card']
    const fly = span(lt, 3.05, 0.85, easeInOutCubic)
    const bob = Math.sin(lt * 1.5) * 4
    const bankX = 470, bankY = 620 + 20  // 目标：卡库胶囊所在位置（相对 .card-stage）
    card.style.opacity = String(enter * (1 - fly * 0.92))
    card.style.transform =
      `translate(${lerp(0, bankX - 60, fly)}px, ${lerp(bob, bankY - 40, fly)}px) ` +
      `scale(${lerp(lerp(1.06, 1, enter), 0.06, fly)}) rotate(${lerp(0, -14, fly)}deg)`

    // 四条标注：依次出现
    const spots = [
      ['cd-c1', 0.55, 30, -58], ['cd-c2', 1.05, 74, 62], ['cd-c3', 1.55, 120, 178], ['cd-c4', 2.05, 46, -132]
    ]
    for (const [id, at, dx, dy] of spots) {
      const p = span(lt, at, 0.42, easeOutBack)
      const el = els[id]
      el.style.opacity = clamp01((lt - at) / 0.25)
      el.style.transform = `translate(${lerp(dx + 24, dx, p)}px, ${lerp(dy + 10, dy, p)}px)`
      el.style.left = '560px'
      el.style.top = '150px'
      const line = el.querySelector('::before')
      void line
      el.style.setProperty('--line', String(span(lt, at + 0.1, 0.35)))
    }

    // 卡库计数：飞入后 +1 并弹一下
    const n = lt >= 3.95 ? 1 : 0
    const bump = span(lt, 3.95, 0.32, easeOutBack)
    els['cd-count'].textContent = String(n)
    els['cd-count'].style.transform = `scale(${lerp(1, 1.5, bump)} )`
    els['cd-count'].style.display = 'inline-block'
    const bank = els['cd-bank']
    bank.style.opacity = span(lt, 0.4, 0.4)
    bank.style.transform = `translateY(${lerp(16, 0, span(lt, 0.4, 0.5))}px) scale(${n ? lerp(1, 1.06, Math.max(0, 1 - Math.abs(lt - 4.0) * 3)) : 1})`
  },

  // 03 抽卡复习：面板揭示 → 四档依次点亮 → 光标点「良好」→ 浮出下次间隔
  review(lt, t) {
    const ti = span(lt, 0.05, 0.5)
    els['rv-title'].style.opacity = ti
    els['rv-title'].style.transform = `translateY(${lerp(22, 0, ti)}px)`
    els['rv-sub'].style.opacity = span(lt, 0.3, 0.5) * 0.9
    els['rv-keys'].style.opacity = span(lt, 2.2, 0.5) * 0.85

    // 面板：自上而下揭示（用遮罩高度做"擦除"），入场带一点透视
    const wipe = span(lt, 0.15, 0.9, easeInOutCubic)
    const wrap = els['rv-wrap']
    const inS = span(lt, 0.0, 0.6, easeOutExpo)
    wrap.style.opacity = inS
    wrap.style.transform = `translateY(${lerp(30, 0, inS)}px) rotateY(${lerp(6, 0, inS)}deg)`
    els['rv-mask'].style.height = `${lerp(100, 0, wipe)}%`

    // 四档评分：依次点亮
    const litAt = [2.35, 2.8, 3.25, 3.7]
    els.grades.forEach((g, i) => {
      const p = span(lt, litAt[i], 0.3)
      g.classList.toggle('on', p > 0.5)
      g.style.transform = `translateY(${lerp(14, 0, p)}px) scale(${lerp(0.96, 1, p)})`
      g.style.opacity = 0.55 + 0.45 * p
    })

    // 光标：从右下移到「良好」图例上，按下时脉冲。
    // 目标是**我自己的图例**而不是截图里的那排按钮 —— 截图那排已被 .panel-crop 裁掉。
    const dispW = wrap.getBoundingClientRect().width
    const gr = els.grades[2].getBoundingClientRect()
    const wr = wrap.getBoundingClientRect()
    const target = { x: gr.left - wr.left + gr.width / 2, y: gr.top - wr.top + gr.height / 2 }
    const move = span(lt, 4.5, 0.75, easeInOutCubic)
    const press = span(lt, 5.3, 0.28, easeOutBack)
    const cur = els['rv-cursor']
    cur.style.opacity = lt > 4.3 ? clamp01((lt - 4.3) / 0.3) : 0
    cur.style.left = `${lerp(dispW * 0.86, target.x, move)}px`
    cur.style.top = `${lerp(dispW * 0.98, target.y, move)}px`
    cur.style.transform = `translate(-50%, -50%) scale(${lerp(1, 0.72, press)})`
    cur.style.boxShadow = `0 0 0 ${lerp(8, 22, press).toFixed(1)}px rgba(109,132,240,${(0.3 + 0.35 * press).toFixed(2)}), 0 6px 18px rgba(0,0,0,.5)`

    // 浮出的「下次：1 天后」
    const tag = span(lt, 5.5, 0.5, easeOutBack)
    const tg = els['rv-tag']
    tg.style.opacity = clamp01((lt - 5.5) / 0.3)
    tg.style.transform = `translateY(${lerp(26, 0, tag)}px)`
  },

  // 04 统计：标题 → 三个数字滚动 → 面板揭示 + 一道高光扫过
  stats(lt, t) {
    const ti = span(lt, 0.05, 0.5)
    els['st-title'].style.opacity = ti
    els['st-title'].style.transform = `translateY(${lerp(22, 0, ti)}px)`
    els['st-sub'].style.opacity = span(lt, 0.3, 0.5) * 0.9

    // 数字与截图里的真实值对齐（18 / 6 天 / 86%）—— 否则细心的观众会发现左右对不上
    const nums = [[els['st-n1'], 18, ''], [els['st-n2'], 6, ' 天'], [els['st-n3'], 86, '%']]
    nums.forEach(([el, target, suffix], i) => {
      const p = span(lt, 0.7 + i * 0.35, 1.0, easeOutExpo)
      el.textContent = Math.round(target * p) + (p > 0.02 ? suffix : '')
      el.style.opacity = String(0.35 + 0.65 * p)
    })
    const row = els['st-row']
    const rp = span(lt, 0.6, 0.6, easeOutBack)
    row.style.opacity = clamp01((lt - 0.6) / 0.3)
    row.style.transform = `translateY(${lerp(20, 0, rp)}px)`

    // 面板：从左揭示；随后一道斜向高光扫过（暗示数据在流动）
    const wipe = span(lt, 0.15, 0.9, easeInOutCubic)
    const wrap = els['st-wrap']
    const inS = span(lt, 0.0, 0.6, easeOutExpo)
    wrap.style.opacity = inS
    wrap.style.transform = `translateY(${lerp(30, 0, inS)}px)`
    els['st-mask'].style.left = `${lerp(0, 100, wipe)}%`
    els['st-mask'].style.width = '100%'

    const shine = span(lt, 1.9, 1.5, easeInOutCubic)
    const heat = els['st-heat']
    heat.style.background = shine > 0 && shine < 1
      ? `linear-gradient(104deg, transparent ${(shine * 130 - 30).toFixed(1)}%, rgba(255,255,255,.14) ${(shine * 130).toFixed(1)}%, transparent ${(shine * 130 + 18).toFixed(1)}%)`
      : 'none'
  },

  // 05 数据不出本机：两侧节点入场 → 连线生长 → 脉冲来回跑 → 标签浮现
  local(lt, t) {
    const ti = span(lt, 0.05, 0.5)
    els['lo-title'].style.opacity = ti
    els['lo-title'].style.transform = `translateY(${lerp(24, 0, ti)}px)`
    els['lo-sub'].style.opacity = span(lt, 0.3, 0.5) * 0.9

    const a = span(lt, 0.5, 0.55, easeOutBack)
    const b = span(lt, 0.7, 0.55, easeOutBack)
    els['lo-a'].style.opacity = clamp01((lt - 0.5) / 0.3)
    els['lo-a'].style.transform = `translateX(${lerp(-40, 0, a)}px)`
    els['lo-b'].style.opacity = clamp01((lt - 0.7) / 0.3)
    els['lo-b'].style.transform = `translateX(${lerp(40, 0, b)}px)`

    const line = span(lt, 1.1, 0.6, easeInOutCubic)
    const link = document.querySelector('.link')
    link.style.opacity = String(line)
    link.querySelector('i').style.transform = `scaleX(${line})`

    // 脉冲点：来回跑三趟（由 t 直接算，跳帧一致）
    const start = 1.75, period = 1.15
    const phase = lt < start ? 0 : ((lt - start) % period) / period
    const trip = Math.floor(Math.max(0, lt - start) / period)
    const dir = trip % 2 === 0 ? 1 : -1
    const eased = easeInOutCubic(phase)
    const linkW = link.getBoundingClientRect().width
    const dot = els['lo-dot']
    dot.style.opacity = lt < start ? '0' : String(0.5 + 0.5 * Math.sin(phase * Math.PI))
    dot.style.left = `${lerp(0, linkW - 20, dir > 0 ? eased : 1 - eased)}px`

    els.loChips.forEach((c, i) => {
      const p = span(lt, 2.3 + i * 0.16, 0.45, easeOutBack)
      c.style.opacity = clamp01((lt - (2.3 + i * 0.16)) / 0.3)
      c.style.transform = `translateY(${lerp(22, 0, p)}px) scale(${lerp(0.96, 1, p)})`
    })
  },

  // 06 安装：终端入场 → 命令逐字打出 → 复制成功 → 提示浮现
  install(lt, t) {
    const ti = span(lt, 0.05, 0.5)
    els['in-title'].style.opacity = ti
    els['in-title'].style.transform = `translateY(${lerp(22, 0, ti)}px)`
    els['in-sub'].style.opacity = span(lt, 0.3, 0.5) * 0.9

    const term = span(lt, 0.3, 0.55, easeOutExpo)
    els['in-term'].style.opacity = clamp01((lt - 0.3) / 0.3)
    els['in-term'].style.transform = `translateX(-50%) translateY(${lerp(26, 0, term)}px) scale(${lerp(0.97, 1, term)})`

    const CMD = 'dsh plugin --profile desktop add dsh-wordloop'
    const typed = Math.round(CMD.length * span(lt, 0.65, 2.0, (v) => v))
    els['in-code'].textContent = CMD.slice(0, typed)
    // 光标：确定性闪烁（按时间算，不用 CSS 动画）
    const blink = Math.floor(lt * 2.2) % 2 === 0
    els['in-caret'].style.opacity = lt > 0.6 ? (typed < CMD.length ? '1' : (blink ? '1' : '0.15')) : '1'

    const ok = span(lt, 3.25, 0.35, easeOutBack)
    const okEl = els['in-ok']
    okEl.style.opacity = clamp01((lt - 3.25) / 0.25)
    okEl.style.transform = `scale(${lerp(0.8, 1, ok)})`
    okEl.style.display = 'inline-block'
    els['in-foot'].style.opacity = clamp01((lt - 2.6) / 0.5)
  },

  // 07 收尾：标志 → 主标逐字 → 网址/包名 → 光晕呼吸
  outro(lt, t) {
    const logo = span(lt, 0.15, 0.6, easeOutBack)
    els['ot-logo'].style.opacity = clamp01((lt - 0.15) / 0.35)
    els['ot-logo'].style.transform = `scale(${lerp(0.9, 1, logo)})`

    const chars = els['ot-line'].children
    for (let i = 0; i < chars.length; i++) {
      const p = span(lt, 0.6 + i * 0.05, 0.55)
      chars[i].style.display = 'inline-block'
      chars[i].style.opacity = p
      chars[i].style.transform = `translateY(${lerp(34, 0, p)}px)`
    }
    els['ot-meta'].style.opacity = span(lt, 1.6, 0.6) * 0.95
    els['ot-meta'].style.transform = `translateY(${lerp(14, 0, span(lt, 1.6, 0.6))}px)`

    const g = els['ot-glow']
    const breathe = 0.85 + 0.15 * Math.sin(t * 1.1)
    g.style.opacity = String(span(lt, 0.2, 0.8) * breathe)
    g.style.transform = `translate(-50%, -50%) scale(${(1 + 0.05 * Math.sin(t * 0.9)).toFixed(3)})`
  }
}

// 需要逐字处理的标题：把文字拆成一个字一个 span（动效更好看，也便于错开）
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
let ctx = null

function seek(t) {
  if (!S.timeline) return
  const tl = S.timeline

  // 背景：缓慢漂移的光斑 + 粒子
  const g = els.bgGlow
  g.style.left = `${lerp(-260, 620, 0.5 + 0.5 * Math.sin(t * 0.16))}px`
  g.style.top = `${lerp(-420, -140, 0.5 + 0.5 * Math.cos(t * 0.13))}px`
  if (!ctx) ctx = els.particles.getContext('2d')
  drawParticles(t, ctx)

  // 水印：第 2 幕起出现，收尾时让位给主标志
  const cb = els.cornerBrand
  const showCb = t > 4.9 && t < 33.9
  cb.style.opacity = String(showCb ? span(t - 4.9, 0, 0.5) * (1 - span(t, 33.5, 0.4)) : 0)

  for (const sc of tl.scenes) {
    const el = document.getElementById(sc.id)
    const lt = t - sc.start
    const visible = lt > -0.25 && lt < sc.dur + 0.15
    el.classList.toggle('on', visible)
    if (!visible) continue
    // 场景边界做交叉淡入淡出，避免硬切
    const fin = clamp01(lt / 0.34)
    const fout = clamp01((sc.dur - lt) / 0.3)
    el.style.opacity = String(Math.min(fin, fout))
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
  splitChars(els['hk-title'])
  splitChars(els['ot-line'])
  // ⚠ 必须先让第一幕可见再量尺寸：所有场景默认 display:none，
  //   而 display:none 子树的 getBoundingClientRect() 全是 0，
  //   于是 scale = 0 / bodyW、卡片与高亮全被算成 0 宽 —— 画面上就是"没出现"。
  document.getElementById('hook').classList.add('on')
  measure()
  window.TIMELINE = tl
  seek(0)
  // 布局稳定后再量一次，避免字体/图片回流造成的偏差
  requestAnimationFrame(() => { measure(); seek(0); window.__ready = true })
  window.__error = null
}).catch((e) => {
  window.__error = String(e && e.stack ? e.stack : e)
  window.__ready = false
})

// 渲染器用的接口（含调试用内部状态：--eval 会读它）
window.__S = S
window.__els = els
window.seek = seek
window.__seek = seek
