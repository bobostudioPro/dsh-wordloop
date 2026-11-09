// dsh-wordloop 落地页 — 静态质量闸门
//
//   node tools/site-check.mjs
//
// 落地页最容易出的问题是「悄悄坏掉」：图片路径写错、引了外部 CDN（违背零依赖承诺）、
// 图片没写 width/height 导致布局跳动、忘了 alt 影响可读性。这些在浏览器里看一眼
// 未必发现，所以固化成断言。已接进回归（第 8 套）。

import { existsSync, readFileSync, statSync, readdirSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SITE = join(dirname(HERE), 'docs')
const html = readFileSync(join(SITE, 'index.html'), 'utf8')

let passed = 0
const failures = []
const check = (name, ok, detail = '') => {
  if (ok) { passed++; console.log('  ✓ ' + name) } else {
    failures.push(name + (detail ? ' :: ' + detail : ''))
    console.log('  ✗ ' + name + (detail ? '  →  ' + detail : ''))
  }
}
const section = (t) => console.log('\n── ' + t + ' ' + '─'.repeat(Math.max(0, 52 - t.length)))

console.log('dsh-wordloop 落地页检查\n')

// ── 1. 文件齐备 ────────────────────────────────────────────────────────────
section('文件齐备')
for (const f of ['index.html', 'style.css', 'main.js', 'favicon.svg']) {
  const p = join(SITE, f)
  check('存在: ' + f, existsSync(p) && statSync(p).size > 0)
}
for (const f of ['hero-overlay.webp', 'hero-card.webp', 'panel-study.webp', 'panel-library.webp', 'panel-stats.webp', 'popup.png']) {
  const p = join(SITE, 'assets', f)
  check('存在: assets/' + f, existsSync(p) && statSync(p).size > 2000, existsSync(p) ? Math.round(statSync(p).size / 1024) + ' KB' : '缺失')
}

// ── 宣传片 ─────────────────────────────────────────────────────────────────
section('宣传片')
{
  const video = join(SITE, 'assets', 'dsh-wordloop-promo.mp4')
  const poster = join(SITE, 'assets', 'promo-poster.webp')
  check('成片存在', existsSync(video), existsSync(video) ? (Math.round(statSync(video).size / 1024 / 1024 * 10) / 10) + ' MB' : '缺失')
  check('成片体积在托管限制内（< 25MB）', existsSync(video) && statSync(video).size < 25 * 1024 * 1024)
  check('封面存在（WebP）', existsSync(poster), existsSync(poster) ? Math.round(statSync(poster).size / 1024) + ' KB' : '缺失')
  const vTag = (html.match(/<video\b[^>]*>[\s\S]*?<\/video>/) || [])[0] || ''
  check('页面内嵌了 video', vTag.length > 0)
  check('video 有 controls（可播放/暂停）', /controls/.test(vTag))
  check('video 有 poster', /poster="assets\/promo-poster\.webp"/.test(vTag))
  check('video preload=none（首屏不为视频付流量）', /preload="none"/.test(vTag))
  check('video 声明了尺寸（防布局跳动）', /width="1920"/.test(vTag) && /height="1080"/.test(vTag))
  check('video 有 mp4 源', /type="video\/mp4"/.test(vTag))
  check('video 有降级下载链接', /<a [^>]*href="assets\/dsh-wordloop-promo\.mp4"/.test(vTag))
}

// ── 2. 引用完整性 ──────────────────────────────────────────────────────────
section('引用完整性')
const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1])
const local = [...new Set(refs.filter((u) => !/^(https?:|#|mailto:|data:)/.test(u)))]
for (const r of local) {
  const target = resolve(SITE, r.split('#')[0])
  check('引用存在: ' + r, existsSync(target))
}

// 大小写必须**逐字符**匹配：GitHub Pages 跑在大小写敏感的 Linux 上，
// 本地 Windows 查不出来的 assets/ 与 Assets/ 差异，上线就是 404。
{
  let mismatch = 0
  for (const r of local) {
    const parts = r.split('#')[0].split('/')
    let dir = SITE
    for (const part of parts) {
      let entries = []
      try { entries = readdirSync(dir) } catch { break }
      if (!entries.includes(part)) {
        mismatch++
        console.log('  ✗ 大小写不符: ' + r + '（实际是 ' + (entries.find((e) => e.toLowerCase() === part.toLowerCase()) || '不存在') + '）')
      }
      dir = join(dir, part)
    }
  }
  check('引用大小写逐字符匹配（Pages 主机大小写敏感）', mismatch === 0, String(mismatch))
}

const remote = refs.filter((u) => /^https?:/.test(u))
const assetRemote = remote.filter((u) => /\.(css|js|woff2?|ttf|png|jpe?g|webp|svg)(\?|$)/i.test(u))
check('没有任何外部资源（零依赖承诺）', assetRemote.length === 0, assetRemote.join(', '))

// ── 3. 图片 ────────────────────────────────────────────────────────────────
section('图片')
const imgs = [...html.matchAll(/<img\b[^>]*>/g)].map((m) => m[0])
check('页面有截图（至少 4 张）', imgs.length >= 4, String(imgs.length))
for (const tag of imgs) {
  const src = (tag.match(/src="([^"]+)"/) || [])[1] || '?'
  check('有 alt: ' + src, /\balt="[^"]+"/.test(tag))
  check('有 width/height（防布局跳动）: ' + src, /\bwidth="\d+"/.test(tag) && /\bheight="\d+"/.test(tag))
  check('非首屏图 lazy 加载: ' + src, /loading="lazy"/.test(tag) || src.includes('hero-overlay'))
}

// ── 4. SEO / 社交 ──────────────────────────────────────────────────────────
section('SEO 与社交预览')
check('lang=zh-CN', /<html lang="zh-CN">/.test(html))
check('有 title', /<title>[^<]{8,}<\/title>/.test(html))
const desc = (html.match(/<meta name="description" content="([^"]+)"/) || [])[1] || ''
check('description 长度合适（40–200）', desc.length >= 40 && desc.length <= 200, String(desc.length))
check('有 canonical', /rel="canonical"/.test(html))
check('canonical 指向真实生产域名', /rel="canonical" href="https:\/\/dsh-wordloop\.pages\.dev\/"/.test(html), (html.match(/rel="canonical" href="([^"]+)"/) || [])[1])
check('没有残留失效域名（GitHub Pages）', !/bobostudio\.github\.io/.test(html))
check('有 og:title / og:image', /property="og:title"/.test(html) && /property="og:image"/.test(html))
check('有 Twitter 卡片', /name="twitter:card"/.test(html))
{
  // og:image 必须是绝对 URL 且真实存在、且不是 WebP —— 抓取器不解析相对路径，
  // 部分平台也不认 WebP。这三条任何一条不满足，分享出去就是没有缩略图。
  const og = (html.match(/property="og:image" content="([^"]+)"/) || [])[1] || ''
  check('og:image 是绝对 URL', /^https:\/\/[^/]+\//.test(og), og)
  const local = og.replace(/^https:\/\/[^/]+\//, '')
  check('og:image 文件存在: ' + local, existsSync(join(SITE, local)))
  check('og:image 用 PNG/JPG（不是 WebP）', /\.(png|jpe?g)$/i.test(og), og)
  check('og:image 声明了尺寸', /property="og:image:width"/.test(html) && /property="og:image:height"/.test(html))
  const ogSize = existsSync(join(SITE, local)) ? statSync(join(SITE, local)).size : 0
  check('og:image 体积合理（< 1.5MB）', ogSize > 10000 && ogSize < 1.5 * 1024 * 1024, Math.round(ogSize / 1024) + ' KB')
}
check('有 JSON-LD 结构化数据', /application\/ld\+json/.test(html))
check('favicon 已声明', /rel="icon"[^>]*favicon\.svg/.test(html))

// ── 5. 结构与可读性 ────────────────────────────────────────────────────────
section('结构与可读性')
const h1s = [...html.matchAll(/<h1\b/g)].length
check('恰好一个 h1', h1s === 1, String(h1s))
check('有语义化 main', /<main\b/.test(html))
check('有页脚 footer', /<footer\b/.test(html))
check('导航链接可达（锚点存在）', ['#how', '#review', '#data', '#install', '#faq'].every((id) => html.includes('id="' + id.slice(1) + '"')))
check('FAQ 用原生 details（无 JS 也能展开）', (html.match(/<details>/g) || []).length >= 5, String((html.match(/<details>/g) || []).length))
check('页签遵循 ARIA（role=tab / aria-controls）', /role="tab"/.test(html) && /aria-controls=/.test(html) && /role="tabpanel"/.test(html))
check('按钮都有可访问文本', [...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].every((m) => m[1].replace(/<[^>]+>/g, '').trim().length > 0))

// ── 6. 文案里不能出现占位符 / 假信息 ───────────────────────────────────────
section('内容真实性')
check('没有 TODO / FIXME / 占位文案', !/TODO|FIXME|Lorem ipsum|xxx/i.test(html))
check('没有伪造的 Chrome 商店链接', !/chromewebstore\.google\.com/.test(html))
check('仓库与 npm 链接正确', html.includes('github.com/bobostudioPro/dsh-wordloop') && html.includes('npmjs.com/package/dsh-wordloop'))
check('安装命令与实际包名一致', html.includes('add dsh-wordloop'))
check('没有把免费功能说成付费', !/免费试用|限时免费|仅需付费/.test(html))

// ── 7. 前端资源卫生 ────────────────────────────────────────────────────────
section('资源卫生')
const js = readFileSync(join(SITE, 'main.js'), 'utf8')
const css = readFileSync(join(SITE, 'style.css'), 'utf8')
check('main.js 无 console.log 残留', !/console\.log\(/.test(js))
check('main.js 没有原生对话框', !/window\.(alert|confirm|prompt)\(/.test(js), 'Electron 里 prompt 未实现')
check('main.js 复制有降级路径', /execCommand/.test(js))
check('CSS 有 prefers-reduced-motion 适配', /prefers-reduced-motion/.test(css))
check('CSS 有响应式断点（≥3 处 media）', (css.match(/@media/g) || []).length >= 3, String((css.match(/@media/g) || []).length))
check('CSS 有 focus-visible 焦点样式', /:focus-visible/.test(css))
check('页面体积合理（HTML ≤ 40KB）', Buffer.byteLength(html) <= 40 * 1024, Math.round(Buffer.byteLength(html) / 1024) + ' KB')

console.log('')
console.log('落地页检查：' + passed + ' 通过 / ' + failures.length + ' 失败')
if (failures.length) {
  console.log('失败项：')
  for (const f of failures) console.log('  ✗ ' + f)
  process.exit(1)
}
console.log('全部通过 ✓')
