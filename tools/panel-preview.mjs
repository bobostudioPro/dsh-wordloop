// english-learning — 面板预览台：在没有 DSH GUI 的情况下把面板四个页签真实渲染出来
//
//   node tools/panel-preview.mjs            # 出图 + 尺寸断言
//
// 为什么需要：面板跑在 DSH 桌面端（Electron，scheme `dsh-app://`），无法直接截图。
// 「点了没反应 / 高度炸了 / 密度失衡」这类问题只能靠用户截图发现。这个工具用
// **从 client.js 里取出的生产 CSS 原文**（`__test.css`）在无头 Chrome 里渲染同样结构的
// DOM，量关键尺寸并出图 —— 把「看不见」变成「看得见、可断言」。已接进回归（第 6 套）。
//
// 产物（tools/.e2e-shots/）：
//   panel-study.png    抽卡页（未翻面 / 已翻面 并排）
//   panel-library.png  词汇库
//   panel-stats.png    统计
//   panel-settings.png 设置与安装
//
// ⚠ 复刻 DOM 必须和 client.js 的 JSX 结构一致。防漂移：所有 el-* 类名会逐一与
//   源码比对，写在这里却不存在的类名会直接报错退出。

import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const CLIENT = join(ROOT, 'dsh-plugin', 'client', 'client.js')
const SHOT_DIR = join(HERE, '.e2e-shots')
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
// 每次运行用**独立的 profile 目录**：Windows 上如果上一轮有 chrome 没退干净，
// 固定目录会被锁住，启动时的 rmSync 直接 EPERM，整条回归变红（真踩过，卡住了发布）。
const PROFILE = join(HERE, '.preview-profile-' + process.pid + '-' + Date.now())
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── 无 Chrome 就优雅跳过，而不是让回归变红 ──────────────────────────────────
// 面板预览依赖本机 Chrome。CI（ubuntu runner）默认没有；若不跳过会把整条流水线拖红，
// 而它本质上只是「本机可视检查」的替代品 —— 与 e2e-extension.mjs 同一套跳过语义。
if (!existsSync(CHROME)) {
  console.log('跳过面板预览：本机没有 Chrome（' + CHROME + '）。')
  process.exit(0)
}

// ── --site：给落地页出宣传图 ────────────────────────────────────────────────
// 与预览模式共用同一套 DOM 复刻 + 生产 CSS，所以宣传图与真实界面**零漂移**；
// 直接让 Chrome 输出 WebP（CDP 支持 format:webp），省掉一次转码。
const SITE_MODE = process.argv.includes('--site')
const SITE_DIR = join(ROOT, 'site', 'assets')
const SITE_SHOTS = [
  { file: 'panel-study.webp', dom: () => header('抽卡') + studyPane({ revealed: true }) },
  { file: 'panel-library.webp', dom: () => header('词汇库') + libraryPane() },
  { file: 'panel-stats.webp', dom: () => header('统计') + statsPane() }
]

// ── 1. 用与线上完全相同的方式载入客户端模块，取出 CSS 与图标路径 ─────────────
function loadClientModule() {
  const source = readFileSync(CLIENT, 'utf8')
  const loaded = []
  const windowStub = {
    __ModuleLoader__: { load: (entry) => loaded.push(entry) },
    speechSynthesis: { speak() {}, cancel() {} },
    SpeechSynthesisUtterance: function () {},
    localStorage: null,
    matchMedia: () => ({ matches: false })
  }
  const documentStub = {
    head: { appendChild() {} },
    body: { appendChild() {} },
    getElementById: () => null,
    createElement: () => ({ style: {}, appendChild() {}, setAttribute() {} }),
    addEventListener() {},
    removeEventListener() {}
  }
  const React = {
    createElement: (t, p, ...c) => ({ type: t, props: p || {}, children: c }),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useCallback: (f) => f,
    useRef: (v) => ({ current: v }),
    useMemo: (f) => f(),
    Component: class { constructor(p) { this.props = p || {}; this.state = {} } }
  }
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', 'navigator', 'location', 'fetch', 'Blob', 'URL', source)(
    windowStub,
    documentStub,
    { clipboard: { writeText: () => Promise.resolve() } },
    { port: '19387' },
    () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    function () {},
    { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} }
  )
  const exports_ = loaded[0].factory((name) => {
    if (name === 'react') return React
    throw new Error('未知依赖：' + name)
  })
  return { exports_, source }
}

const { exports_, source } = loadClientModule()
const css = exports_.__test.css
const iconPaths = exports_.__test.iconPaths

/** 线性图标（与客户端 Icon 组件同源）。 */
const icon = (name, size = 13) =>
  '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + iconPaths[name] + '</svg>'

// ── 2. DSH 主题变量（浅色）的近似值 ─────────────────────────────────────────
// Theme Inspect 只给变量名与「需要明暗两套」的要求，不给具体色值。这里按用户截图
// 目测近似（品牌色浅色主题下接近纯黑）。仅用于预览排版，不参与任何运行时逻辑 ——
// 真实颜色始终由 DSH 主题注入。
const THEME_LIGHT = {
  '--dsw-alias-bg-base': '#ffffff',
  '--dsw-alias-bg-layer-1': '#ffffff',
  '--dsw-alias-bg-layer-2': '#f4f4f5',
  '--dsw-alias-bg-overlay': '#ffffff',
  '--dsw-alias-border-l1': '#e6e6e8',
  '--dsw-alias-border-l2': '#d4d4d8',
  '--dsw-alias-brand-primary': '#18181b',
  '--dsw-alias-label-primary': '#18181b',
  '--dsw-alias-label-secondary': '#71717a',
  '--dsw-alias-state-error-primary': '#dc2626',
  '--dsw-alias-state-idle-primary': '#a1a1aa',
  '--dsw-alias-state-success-primary': '#16a34a',
  '--dsw-alias-state-warn-primary': '#d97706'
}

// ── 3. 各页签的 DOM 复刻 ────────────────────────────────────────────────────
const kbd = (t) => '<span class="el-kbd">' + t + '</span>'

function header(activeTab) {
  const tabs = [['抽卡', 'cards'], ['词汇库', 'library'], ['统计', 'chart'], ['设置与安装', 'gear']]
  return `
  <div class="el-head">
    <span class="el-title"><span class="el-logo">${icon('book', 14)}</span> 英语学习</span>
    <span class="el-badge">令牌就绪</span>
    <span class="el-spacer"></span>
    <button class="el-btn el-iconbtn">${icon('arrowLeft', 12)} 返回对话</button>
    <span class="el-tiny"><span class="el-dot on"></span> 宿主 v1.0.0 · 11 张卡</span>
  </div>
  <div class="el-tabs">
    ${tabs.map(([label, ic]) => `<button class="el-tab${label === activeTab ? ' on' : ''}"><span class="el-tabinner">${icon(ic, 13)} ${label}</span></button>`).join('')}
  </div>`
}

// ── 抽卡页 ──────────────────────────────────────────────────────────────────
function statline(index, total, autoSpeak) {
  return `
  <div class="el-row el-statline">
    <span>进度 ${index} / ${total}</span>
    <span class="el-badge">复习</span>
    <span class="el-badge">有完形</span>
    <span class="el-spacer"></span>
    <span>本轮 2 次 · 正确率 50%</span>
    <button class="el-btn el-iconbtn${autoSpeak ? ' on' : ''}" style="padding:3px 9px;font-size:11.5px">${icon('speaker', 12)}${autoSpeak ? '自动发音开' : '自动发音关'}</button>
  </div>`
}

function card(revealed) {
  return `
  <div class="el-flip">
    <div class="el-word">celebrate</div>
    <div class="el-phon">
      <span>/ˈselibreɪt/</span>
      <button class="el-btn el-iconbtn">${icon('speaker', 13)} 发音 (S)</button>
      <span class="el-tiny">下次 已到期 · 已练 1 次</span>
    </div>
    ${revealed
      ? `<div class="el-answer">
          <div class="el-def"><span class="p">v.</span>庆祝，祝贺，举行</div>
          <div class="el-ex">We celebrated her birthday with a quiet dinner. — 我们用一顿安静的晚餐为她庆生。</div>
        </div>`
      : `<div class="el-hint-ask">
          <div class="el-muted">想好意思了吗？</div>
          <div class="el-kbd-row">${kbd('空格')}<span>看答案</span>${kbd('1')}${kbd('4')}<span>评分</span>${kbd('←')}${kbd('→')}<span>翻卡</span>${kbd('U')}<span>撤销</span></div>
        </div>`}
  </div>`
}

function navRow() {
  return `
  <div class="el-row el-navrow">
    <button class="el-btn el-iconbtn">${icon('arrowLeft', 13)} 上一张</button>
    <button class="el-btn primary" style="flex:1">显示答案（空格）</button>
    <button class="el-btn el-iconbtn">跳过 ${icon('arrowRight', 13)}</button>
  </div>`
}

function grades() {
  const labels = [['重来 (1)', '1 分'], ['困难 (2)', '10 分'], ['良好 (3)', '1 天'], ['简单 (4)', '4 天']]
  return `
  <div class="el-grades">
    ${labels.map(([l, v], i) => `<button class="el-btn el-grade g${i}"><span class="el-grade-label">${l}</span><span class="el-tiny">${v}</span></button>`).join('')}
  </div>`
}

function studyPane({ revealed }) {
  return `
  <div class="el-body">
    <div class="el-progress"><i style="width:${revealed ? 30 : 10}%"></i></div>
    ${statline(revealed ? 3 : 1, 10, true)}
    ${revealed ? '<div class="el-row el-undobar"><span class="el-tiny">这张卡已评分：</span><button class="el-btn">' + icon('arrowLeft', 12) + ' 撤销评分 (U)</button></div>' : ''}
    ${card(revealed)}
    ${revealed ? grades() : navRow()}
  </div>`
}

// ── 词汇库 ──────────────────────────────────────────────────────────────────
function libraryItem(word, phon, tag, defPos, defText) {
  return `
  <div class="el-item">
    <div class="el-row">
      <span class="t">${word}</span>
      ${phon ? `<span class="el-tiny">${phon}</span>` : ''}
      ${tag ? `<span class="el-badge">${tag}</span>` : ''}
      <span class="el-spacer"></span>
      <button class="el-btn" title="发音">${icon('speaker', 13)}</button>
      <button class="el-btn" title="编辑标签">${icon('tag', 13)}</button>
      <button class="el-btn" title="删除">${icon('trash', 13)}</button>
    </div>
    <div class="el-defs">
      <div class="el-defrow">${defPos ? `<span class="el-pos">${defPos}</span>` : ''}<span class="el-deftext">${defText}</span></div>
    </div>
    <div class="m"><span>状态 new</span><span>下次 已到期</span><span>已练 0</span><span>来源 selection</span></div>
  </div>`
}

function libraryPane() {
  return `
  <div class="el-body">
    <div class="el-row">
      <input class="el-input" placeholder="搜索单词 / 释义 / 标签…" value="" />
      <select class="el-input" style="flex:none;width:116px"><option>全部状态</option></select>
      <button class="el-btn">刷新</button>
    </div>
    <div class="el-row">
      <span class="el-tiny">共 11 张（显示前 11）</span>
      <span class="el-spacer"></span>
      <button class="el-btn">导出 JSON</button>
      <button class="el-btn">导出 Markdown</button>
    </div>
    <div class="el-list">
      ${libraryItem('celebrate', '/ˈselibreɪt/', 'CET4', 'v.', '庆祝，祝贺，举行')}
      ${libraryItem('wisdom', '/ˈwɪzdəm/', 'CET6', 'n.', '智慧；明智；见识（尤指基于经验与思考的判断力和洞察力）')}
      ${libraryItem('familiar', '/fəˈmɪljə/', '', 'adj.', '熟悉的，常见的，亲密的')}
      ${libraryItem('A place to read, write, and deepen', '', '', '', '（无释义）')}
    </div>
    <div class="el-card">
      <div class="el-muted" style="margin-bottom:6px">批量导入单词（每行一个，或用逗号/空格分隔）</div>
      <textarea class="el-input" rows="2" placeholder="serendipity&#10;resilient"></textarea>
      <div class="el-row" style="margin-top:8px">
        <button class="el-btn primary">导入为卡</button>
        <span class="el-tiny">导入的卡会随下次同步出现在浏览器里</span>
      </div>
    </div>
  </div>`
}

// ── 统计 ────────────────────────────────────────────────────────────────────
const stat = (k, v, u) => `<div class="el-stat"><div class="k">${k}</div><div class="v">${v}${u ? `<span class="u">${u}</span>` : ''}</div></div>`

function statsPane() {
  const bars = Array.from({ length: 30 }, (_, i) => {
    const h = [3, 6, 12, 20, 34, 48, 64, 40, 24, 12, 6, 3, 18, 30, 52, 64, 44, 28, 14, 8, 22, 36, 50, 64, 42, 26, 12, 32, 46, 60][i]
    const op = h > 3 ? 1 : 0.35
    return `<i style="height:${h}px;opacity:${op}"></i>`
  }).join('')
  const heat = Array.from({ length: 70 }, (_, i) => {
    const lv = [0, 1, 2, 3, 4, 0, 2, 4, 3, 1, 0, 0, 3, 4, 2, 1][i % 16]
    const color = lv ? `color-mix(in srgb, var(--dsw-alias-brand-primary) ${[0, 25, 45, 70, 100][lv]}%, transparent)` : 'var(--dsw-alias-bg-layer-2)'
    return `<i style="background:${color}"></i>`
  }).join('')
  return `
  <div class="el-body">
    <div class="el-row">
      <div class="el-grid g4" style="flex:1">
        ${stat('今日复习', 18)}${stat('今日新卡', 4)}${stat('连续天数', 6, '天')}${stat('今日正确率', '86%')}
      </div>
      <select class="el-input" style="flex:none;width:104px"><option>近 30 天</option></select>
    </div>
    <div class="el-grid g4">
      ${stat('待复习', 12, '张')}${stat('总卡数', 128)}${stat('累计复习', 963)}${stat('累计用时', 415, '分钟')}
    </div>
    <div class="el-card">
      <div class="el-row"><strong>近 30 天复习量</strong><span class="el-spacer"></span><span class="el-tiny">区间复习 241 次 · 正确率 82% · 118 分钟</span></div>
      <div class="el-bar" style="margin-top:10px">${bars}</div>
      <div class="el-row" style="margin-top:6px"><span class="el-tiny">05-07</span><span class="el-spacer"></span><span class="el-tiny">今天</span></div>
    </div>
    <div class="el-card">
      <div class="el-row"><strong>学习热力图</strong><span class="el-spacer"></span><span class="el-tiny">活跃 21 天</span></div>
      <div style="margin-top:10px"><div class="el-heat">${heat}</div></div>
    </div>
    <div class="el-card">
      <div class="el-row"><strong>最需要复练的词</strong><span class="el-spacer"></span><span class="el-tiny">按失败次数</span></div>
      <div class="el-list" style="margin-top:8px">
        <div class="el-item"><div class="el-row"><span class="t">ambiguous</span><span class="el-spacer"></span><span class="el-tiny el-warn">失败 4 / 9（44%）</span></div><div class="z">adj. 模棱两可的，含糊的</div></div>
        <div class="el-item"><div class="el-row"><span class="t">meticulous</span><span class="el-spacer"></span><span class="el-tiny el-warn">失败 3 / 8（38%）</span></div><div class="z">adj. 一丝不苟的</div></div>
      </div>
    </div>
    <div class="el-grid g4">
      ${stat('新卡', 7)}${stat('学习中', 3)}${stat('复习中', 112)}${stat('累计新学', 128)}
    </div>
  </div>`
}

// ── 设置与安装 ──────────────────────────────────────────────────────────────
function settingsPane() {
  return `
  <div class="el-body">
    <div class="el-card">
      <strong>⓪ 播放偏好</strong>
      <div class="el-row" style="margin-top:8px">
        <button class="el-btn el-iconbtn on">${icon('speaker', 13)} 显示卡片时自动发音：开</button>
        <button class="el-btn">口音：美音</button>
      </div>
      <div class="el-tiny" style="margin-top:6px">偏好保存在宿主（data/settings.json），重启后仍然生效。</div>
    </div>
    <div class="el-card">
      <strong>① 配对令牌</strong>
      <div class="el-muted" style="margin-top:6px">把这个令牌粘贴到扩展的「设置 → 1. 连接 DeepSeek Harness」，然后点「保存并测试」。</div>
      <div class="el-tiny" style="margin-top:8px">令牌（X-EL-Token，共 64 位）</div>
      <div class="el-row" style="margin-top:4px">
        <div class="el-code" style="flex:1;font-family:Menlo,Consolas,monospace">733a5083f5ee695200507a5b8ef758f70a75f71537e906dac705ffa058917b71</div>
        <button class="el-btn">复制</button>
      </div>
      <div class="el-row" style="margin-top:8px">
        <button class="el-btn">令牌轮换（旧令牌立即失效）</button>
        <span class="el-tiny">轮换后需要在扩展里重新粘贴</span>
      </div>
    </div>
    <div class="el-card">
      <strong>② 安装 / 更新 Chrome 扩展</strong>
      <div class="el-muted" style="margin:6px 0">扩展 ID：ecmkknhcmiofinhgkcnkbjkdkgdomcpg</div>
      <ol class="el-steps" style="padding-left:18px;margin:6px 0">
        <li>Chrome 打开 chrome://extensions，右上角打开「开发者模式」</li>
        <li>点「加载已解压的扩展程序」，选择 extension\\dist</li>
        <li>回到本页复制令牌 → 扩展右键 → 选项 → 粘贴 → 保存并测试</li>
      </ol>
      <div class="el-row">
        <button class="el-btn">生成策略安装参数</button>
        <span class="el-tiny">策略安装受 Chrome 137+ 限制：脚本会先校验，不满足时打印「加载已解压」引导</span>
      </div>
    </div>
    <div class="el-card">
      <strong>③ AI 补卡</strong>
      <div class="el-muted" style="margin-top:6px">用宿主模型给新词补中文释义、例句、完形填空与选择题干扰项。每张卡会消耗一次模型调用。</div>
      <div class="el-row" style="margin-top:8px">
        <button class="el-btn primary">为 11 张卡补全</button>
      </div>
    </div>
    <div class="el-card">
      <strong>④ 数据与维护</strong>
      <div class="el-row" style="margin-top:8px">
        <button class="el-btn">清理 30 天前回收站与缓存</button>
      </div>
    </div>
  </div>`
}

// ── 防漂移：复刻里用到的每个 el-* 类名都必须真的出现在客户端源码里 ──────────
const ALL_DOM = [
  header('抽卡'), studyPane({ revealed: false }), studyPane({ revealed: true }),
  header('词汇库'), libraryPane(),
  header('统计'), statsPane(),
  header('设置与安装'), settingsPane()
].join('')
const usedClasses = [...new Set([...ALL_DOM.matchAll(/class="([^"]+)"/g)]
  .flatMap((m) => m[1].split(/\s+/))
  .filter((c) => c.startsWith('el-')))].sort()
const missing = usedClasses.filter((c) => !source.includes(c))
if (missing.length) {
  console.error('预览 DOM 用了源码里不存在的类名（预览已与实现漂移）：\n  - ' + missing.join('\n  - '))
  process.exit(2)
}

// ── 4. 组装页面 ─────────────────────────────────────────────────────────────
const SHARED_HEAD = `
<style>
  :root { ${Object.entries(THEME_LIGHT).map(([k, v]) => k + ': ' + v + ';').join(' ')} }
  html, body { margin: 0; background: var(--dsw-alias-bg-base); }
  .frame { width: 720px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; overflow: hidden; }
  /* 生产 CSS 原文（从 client.js 取出，零漂移） */
  ${css}
  .el-root { height: auto; }
</style>`

mkdirSync(SHOT_DIR, { recursive: true })

// 抽卡页：两种状态并排
const studyHtml = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8" /><title>panel-study</title>
${SHARED_HEAD}
<style>.stage { display: flex; gap: 18px; padding: 16px; align-items: flex-start; }
.frame-label { font: 11px/1.6 Menlo, Consolas, monospace; color: var(--dsw-alias-label-secondary); padding: 4px 8px; }</style></head>
<body><div class="stage">
  <div class="frame"><div class="frame-label">未翻面（提问态）</div><div class="el-root el-root-page">${header('抽卡')}${studyPane({ revealed: false })}</div></div>
  <div class="frame"><div class="frame-label">已翻面（答案态）</div><div class="el-root el-root-page">${header('抽卡')}${studyPane({ revealed: true })}</div></div>
</div></body></html>`
writeFileSync(join(SHOT_DIR, 'panel-study.html'), studyHtml, 'utf8')

const singlePages = [
  { file: 'panel-library.html', dom: header('词汇库') + libraryPane() },
  { file: 'panel-stats.html', dom: header('统计') + statsPane() },
  { file: 'panel-settings.html', dom: header('设置与安装') + settingsPane() }
]
for (const p of singlePages) {
  writeFileSync(join(SHOT_DIR, p.file), `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8" /><title>${p.file}</title>${SHARED_HEAD}</head><body><div class="frame"><div class="el-root el-root-page">${p.dom}</div></div></body></html>`, 'utf8')
}

// ── 5. 无头 Chrome：量关键尺寸 + 每个页签各出一张图 ─────────────────────────
// profile 目录是本轮独有的，不需要（也不该）预先删除。

const child = spawn(CHROME, [
  '--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + PROFILE,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1500,1000',
  'about:blank'
], { stdio: ['ignore', 'pipe', 'pipe'] })
let stderr = ''
child.stderr.on('data', (c) => { stderr += String(c) })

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
  send(method, params = {}) {
    const id = ++this.id
    return new Promise((res) => { this.pending.set(id, res); this.ws.send(JSON.stringify({ id, method, params })) })
  }
  close() { try { this.ws.close() } catch { /* ignore */ } }
}

let failed = false
const check = (label, ok, detail) => {
  console.log('  ' + (ok ? '✓' : '✗') + ' ' + label + (detail ? '  → ' + detail : ''))
  if (!ok) failed = true
}

async function shotAndMeasure(cdp, file, measures) {
  await cdp.send('Page.navigate', { url: 'file:///' + join(SHOT_DIR, file).replace(/\\/g, '/') })
  await sleep(700)
  const px = async (sel) => {
    const r = await cdp.send('Runtime.evaluate', {
      expression: `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) } })()`,
      returnByValue: true
    })
    return r && r.result ? r.result.value : null
  }
  const metrics = {}
  for (const [key, sel] of Object.entries(measures)) metrics[key] = await px(sel)
  return metrics
}

async function screenshot(cdp, file) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true })
  writeFileSync(join(SHOT_DIR, file), Buffer.from(shot.data, 'base64'))
}

try {
  let port = 0
  for (let i = 0; i < 160; i++) {
    if (existsSync(join(PROFILE, 'DevToolsActivePort'))) {
      port = Number(readFileSync(join(PROFILE, 'DevToolsActivePort'), 'utf8').split('\n')[0])
      break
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

  console.log('\n── 抽卡页 ──')
  const m = await shotAndMeasure(cdp, 'panel-study.html', {
    progress: '.el-progress',
    statline: '.el-statline',
    flipAsk: '.frame:first-child .el-flip',
    flipAnswer: '.frame:last-child .el-flip',
    navButton: '.el-navrow .el-btn',
    gradeButton: '.el-grade',
    kbd: '.el-kbd'
  })
  for (const [k, v] of Object.entries(m)) console.log('  ' + k.padEnd(12) + ' ' + (v ? v.w + '×' + v.h : '未找到'))
  check('进度条是细线（≤6px）', m.progress && m.progress.h <= 6, m.progress ? m.progress.h + 'px' : 'null')
  check('进度条铺满内容宽', m.progress && m.progress.w > 600, m.progress ? m.progress.w + 'px' : 'null')
  check('问答态卡片高度收敛（≤340px）', m.flipAsk && m.flipAsk.h <= 340, m.flipAsk ? m.flipAsk.h + 'px' : 'null')
  check('导航按钮高度一致（42px）', m.navButton && m.navButton.h === 42, m.navButton ? m.navButton.h + 'px' : 'null')
  check('评分按钮高度合理（60–110px）', m.gradeButton && m.gradeButton.h >= 60 && m.gradeButton.h <= 110, m.gradeButton ? m.gradeButton.h + 'px' : 'null')
  check('按键胶囊不超高（≤20px）', m.kbd && m.kbd.h <= 20, m.kbd ? m.kbd.h + 'px' : 'null')
  check('翻面时卡片高度稳定（≤45px 变化）', m.flipAsk && m.flipAnswer && Math.abs(m.flipAsk.h - m.flipAnswer.h) <= 45, m.flipAsk && m.flipAnswer ? m.flipAsk.h + ' → ' + m.flipAnswer.h + 'px' : 'null')
  await screenshot(cdp, 'panel-study.png')

  console.log('\n── 词汇库 ──')
  const lib = await shotAndMeasure(cdp, 'panel-library.html', {
    searchInput: '.el-input',
    firstItem: '.el-item',
    importCard: '.el-card'
  })
  for (const [k, v] of Object.entries(lib)) console.log('  ' + k.padEnd(12) + ' ' + (v ? v.w + '×' + v.h : '未找到'))
  check('搜索框高度正常（28–44px）', lib.searchInput && lib.searchInput.h >= 28 && lib.searchInput.h <= 44, lib.searchInput ? lib.searchInput.h + 'px' : 'null')
  check('卡片宽度铺满内容区', lib.firstItem && lib.firstItem.w > 600, lib.firstItem ? lib.firstItem.w + 'px' : 'null')
  await screenshot(cdp, 'panel-library.png')

  console.log('\n── 统计 ──')
  const stats = await shotAndMeasure(cdp, 'panel-stats.html', {
    statCard: '.el-stat',
    statValue: '.el-stat .v',
    barChart: '.el-bar',
    heatCell: '.el-heat i'
  })
  for (const [k, v] of Object.entries(stats)) console.log('  ' + k.padEnd(12) + ' ' + (v ? v.w + '×' + v.h : '未找到'))
  check('统计卡高度一致（60–90px）', stats.statCard && stats.statCard.h >= 60 && stats.statCard.h <= 90, stats.statCard ? stats.statCard.h + 'px' : 'null')
  check('柱状图高度正确（64px 容器）', stats.barChart && stats.barChart.h === 64, stats.barChart ? stats.barChart.h + 'px' : 'null')
  check('热力格子 10px', stats.heatCell && stats.heatCell.h === 10, stats.heatCell ? stats.heatCell.h + 'px' : 'null')
  await screenshot(cdp, 'panel-stats.png')

  console.log('\n── 设置与安装 ──')
  const set = await shotAndMeasure(cdp, 'panel-settings.html', {
    tokenCode: '.el-code',
    card: '.el-card'
  })
  for (const [k, v] of Object.entries(set)) console.log('  ' + k.padEnd(12) + ' ' + (v ? v.w + '×' + v.h : '未找到'))
  check('令牌字段等宽且不溢出', set.tokenCode && set.tokenCode.w > 400, set.tokenCode ? set.tokenCode.w + 'px' : 'null')
  await screenshot(cdp, 'panel-settings.png')

  // ── 落地页宣传图（--site）────────────────────────────────────────────────
  // 用同一套 DOM 复刻 + 生产 CSS 出图，所以宣传图与真实界面零漂移。
  // 直接让 Chrome 输出 WebP（CDP format:webp），避免再引一次转码步骤。
  if (SITE_MODE) {
    console.log('\n── 生成落地页宣传图（WebP） ──')
    mkdirSync(SITE_DIR, { recursive: true })
    const SITE_HEAD = SHARED_HEAD + `
<style>
  /* 宣传图不需要预览台那圈虚线框，宽度给足一点，留白更像真实界面 */
  .site-frame { width: 780px; background: var(--dsw-alias-bg-base); }
  .el-root { height: auto; }
</style>`
    for (const shot of SITE_SHOTS) {
      const htmlName = shot.file.replace('.webp', '.html')
      writeFileSync(join(SHOT_DIR, htmlName),
        `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8" /><title>${shot.file}</title>${SITE_HEAD}</head>` +
        `<body><div class="site-frame"><div class="el-root el-root-page">${shot.dom()}</div></div></body></html>`, 'utf8')
      await cdp.send('Page.navigate', { url: 'file:///' + join(SHOT_DIR, htmlName).replace(/\\/g, '/') })
      await sleep(500)
      // 按**内容实际高度**裁剪：早先固定 900px 视口，结果图底部一大片空白
      const sizeRes = await cdp.send('Runtime.evaluate', {
        expression: `(() => { const r = document.querySelector('.site-frame').getBoundingClientRect(); return { w: Math.ceil(r.width), h: Math.ceil(r.height) } })()`,
        returnByValue: true
      })
      const size = (sizeRes && sizeRes.result && sizeRes.result.value) || { w: 780, h: 600 }
      // clip.scale=2 等价于 2 倍像素密度：宣传图在高分屏上不发虚
      const capture = await cdp.send('Page.captureScreenshot', {
        format: 'webp',
        quality: 92,
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: size.w, height: size.h, scale: 2 }
      })
      const out = join(SITE_DIR, shot.file)
      writeFileSync(out, Buffer.from(capture.data, 'base64'))
      const kb = Math.round(statSync(out).size / 1024)
      console.log('  ' + shot.file.padEnd(22) + kb + ' KB  (' + size.w + '×' + size.h + ' @2x)')
      check('宣传图已生成: ' + shot.file, kb > 5, kb + ' KB')
    }
  }

  console.log('\n截图目录：' + SHOT_DIR)
  cdp.close()
} catch (e) {
  console.error('预览失败：' + (e && e.stack ? e.stack : e))
  failed = true
} finally {
  spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  await sleep(400)
  // 尽力清理：进程没退干净时 Windows 会锁住目录，这里失败不能影响结论
  try { rmSync(PROFILE, { recursive: true, force: true }) } catch { /* 留给系统/下次清理 */ }
}

console.log('')
if (failed) {
  console.log('面板预览：有断言未通过')
  process.exit(1)
}
console.log('面板预览：全部通过 ✓')
