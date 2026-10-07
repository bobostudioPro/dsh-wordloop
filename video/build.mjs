// dsh-wordloop 宣传片 — 一键出片
//
//   node video/build.mjs                 完整流程：素材 → 音频 → 渲染 → 混流 → 校验
//   node video/build.mjs --skip-assets   跳过素材准备（素材没改时省 30 秒）
//   node video/build.mjs --only-audio    只重做音频
//
// 这就是流程图的第 6 步「导出视频」：逐帧渲染 → ffmpeg 编码 → 与音频混流 → ffprobe 校验。

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const OUT = join(HERE, 'out')
const NODE = process.execPath
const FFMPEG = process.env.FFMPEG || 'D:\\ffmpeg\\bin\\ffmpeg.exe'
const FFPROBE = process.env.FFPROBE || 'D:\\ffmpeg\\bin\\ffprobe.exe'
const PYTHON = process.env.PYTHON || [
  'C:\\Users\\bobostudio\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\python\\python.exe',
  'python', 'python3'
].find((p) => p === 'python' || p === 'python3' || existsSync(p))

const argv = process.argv.slice(2)
const SKIP_ASSETS = argv.includes('--skip-assets')
const ONLY_AUDIO = argv.includes('--only-audio')
const FINAL = join(OUT, 'dsh-wordloop-promo.mp4')
const SILENT = join(OUT, 'video-silent.mp4')
const AUDIO = join(OUT, 'audio.wav')

mkdirSync(OUT, { recursive: true })
const t0 = Date.now()
const step = (n, msg) => console.log(`\n[${n}] ${msg}`)

function run(label, cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: ROOT, ...opts })
  if (r.status !== 0) { console.error(`\n✗ ${label} 失败（退出码 ${r.status}）`); process.exit(r.status || 1) }
}

// ── 1. 素材（真实界面拆出的图层）──────────────────────────────────────────
if (!SKIP_ASSETS && !ONLY_AUDIO) {
  step(1, '准备素材：真 Chrome + 真扩展 → 干净文章页 + 透明词卡')
  run('素材准备', NODE, [join(HERE, 'prepare-assets.mjs')])
} else {
  step(1, '素材：跳过（--skip-assets）')
  for (const f of ['article.png', 'card.png', 'asset-meta.json']) {
    if (!existsSync(join(HERE, 'assets', f))) { console.error('缺少素材 ' + f + '，不能跳过'); process.exit(2) }
  }
}

// ── 2. 音频（公式合成配乐 + 音效）─────────────────────────────────────────
step(2, '合成音频：96 BPM 铺底 + ' + JSON.parse(readFileSync(join(HERE, 'timeline.json'), 'utf8')).cues.length + ' 处音效')
run('音频合成', PYTHON, [join(HERE, 'audio.py')])

if (ONLY_AUDIO) { console.log('\n只做音频，结束。'); process.exit(0) }

// ── 3. 逐帧渲染（管道直喂 ffmpeg，不落盘）─────────────────────────────────
step(3, '渲染画面：逐帧 seek → 截图 → 管道给 ffmpeg')
run('逐帧渲染', NODE, [join(HERE, 'render-frames.mjs'), '--out', SILENT])

// ── 4. 混流 ───────────────────────────────────────────────────────────────
step(4, '混流：视频 + 音频 → ' + FINAL)
run('混流', FFMPEG, [
  '-y', '-hide_banner', '-loglevel', 'error',
  '-i', SILENT, '-i', AUDIO,
  '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
  '-movflags', '+faststart', '-shortest', FINAL
])

// ── 5. 校验（不校验等于没做）──────────────────────────────────────────────
step(5, '校验成片')
const probe = spawnSync(FFPROBE, [
  '-v', 'error', '-show_entries',
  'format=duration,size,bit_rate:stream=index,codec_type,codec_name,width,height,r_frame_rate,channels,sample_rate',
  '-of', 'json', FINAL
], { encoding: 'utf8' })
if (probe.status !== 0) { console.error('ffprobe 失败：' + probe.stderr); process.exit(1) }
const info = JSON.parse(probe.stdout)
const video = info.streams.find((s) => s.codec_type === 'video')
const audio = info.streams.find((s) => s.codec_type === 'audio')
const dur = Number(info.format.duration)
const timeline = JSON.parse(readFileSync(join(HERE, 'timeline.json'), 'utf8'))

const checks = [
  ['有视频流', !!video],
  ['分辨率 1920×1080', video && video.width === 1920 && video.height === 1080],
  ['30 fps', video && video.r_frame_rate === '30/1'],
  ['H.264', video && video.codec_name === 'h264'],
  ['有音频流（立体声）', audio && audio.channels === 2],
  ['时长与时间线一致（±0.2s）', Math.abs(dur - timeline.total) < 0.2],
  ['体积合理（< 80MB）', Number(info.format.size) < 80 * 1024 * 1024]
]
let bad = 0
for (const [name, ok] of checks) {
  console.log('  ' + (ok ? '✓' : '✗') + ' ' + name)
  if (!ok) bad++
}
console.log(`  ${video.width}×${video.height} ${video.codec_name} ${dur.toFixed(2)}s ` +
  `${(Number(info.format.size) / 1024 / 1024).toFixed(1)}MB ${Math.round(Number(info.format.bit_rate) / 1000)}kbps`)
if (bad) { console.error(`\n✗ ${bad} 项校验未通过`); process.exit(1) }

// ── 6. 抽几帧做海报/缩略图（也给人工看一眼）──────────────────────────────
const posters = [[2.6, 'poster-hook'], [15.4, 'poster-review'], [19.6, 'poster-stats'], [36.0, 'poster-outro']]
for (const [t, name] of posters) {
  spawnSync(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(t), '-i', FINAL, '-frames:v', '1', join(OUT, name + '.png')])
}
console.log('  海报帧：' + posters.map(([, n]) => n + '.png').join('、'))

// ── 7. 同步到落地页 ───────────────────────────────────────────────────────
// 宣传片不放到引流页上就白做了。成片直接复制进 docs/assets（Pages 会一并发布），
// 并用 Pillow 从海报帧生成 WebP 封面（<video poster> 用它，省一次首屏下载）。
const SITE_ASSETS = join(ROOT, 'docs', 'assets')
mkdirSync(SITE_ASSETS, { recursive: true })
const siteVideo = join(SITE_ASSETS, 'dsh-wordloop-promo.mp4')
writeFileSync(siteVideo, readFileSync(FINAL))
const posterSrc = join(OUT, 'poster-hook.png')
const posterDst = join(SITE_ASSETS, 'promo-poster.webp')
const py = spawnSync(PYTHON, ['-c', [
  'from PIL import Image',
  `im = Image.open(r"${posterSrc}").convert("RGB")`,
  'im.thumbnail((1280, 1280), Image.LANCZOS)',
  `im.save(r"${posterDst}", "WEBP", quality=86, method=6)`,
  'print(im.size)'
].join('\n')], { encoding: 'utf8' })
if (py.status !== 0) console.error('  海报转换失败（不影响成片）：' + (py.stderr || '').slice(0, 200))
console.log(`  已同步到落地页：docs/assets/dsh-wordloop-promo.mp4（${(statSync(siteVideo).size / 1024 / 1024).toFixed(1)} MB）`
  + (py.status === 0 ? ' + promo-poster.webp' : ''))

console.log(`\n✓ 成片 ${FINAL}  （${(statSync(FINAL).size / 1024 / 1024).toFixed(1)} MB，`
  + `总耗时 ${Math.round((Date.now() - t0) / 1000)}s）`)
