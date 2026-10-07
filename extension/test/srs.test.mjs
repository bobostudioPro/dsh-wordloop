// english-learning — SRS 调度与抽卡队列单测（node 直接运行）
//
//   node extension/test/srs.test.mjs
//
// srs.js 是**普通脚本**（暴露 self.ELSRS），因此这里用一个假的 self 装载它，
// 避免为了测试把生产代码改成模块（content script / service worker 都要能直接吃）。

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const sandbox = {}
const source = readFileSync(join(HERE, '..', 'src', 'lib', 'srs.js'), 'utf8')
new Function('self', source)(sandbox)
const S = sandbox.ELSRS

let passed = 0
let failed = 0
const failures = []

function check(name, condition, detail = '') {
  if (condition) {
    passed++
  } else {
    failed++
    failures.push(name + (detail ? ' :: ' + detail : ''))
  }
}

const NOW = Date.UTC(2026, 1, 19, 4, 0, 0) // 固定时间，避免测试随真实时间漂移
const DAY = S.DAY
const MIN = S.MIN

// ── 1. 新卡首评 ────────────────────────────────────────────────────────────
{
  const fresh = S.freshSrs(NOW)
  check('新卡初始状态为 new', fresh.state === 'new')
  check('新卡初始 ease=2.5', fresh.ease === 2.5)
  check('新卡 due 为当前时间', fresh.due === NOW)

  const again = S.review(fresh, 0, NOW)
  check('新卡评「重来」留在 learning', again.srs.state === 'learning', again.srs.state)
  check('新卡评「重来」1 分钟后再来', again.srs.due === NOW + 1 * MIN, String(again.dueInMs))
  check('新卡评「重来」reps 计 1 次', again.srs.reps === 1)
  check('新卡评「重来」wasNew=true', again.wasNew === true)
}

// ── 2. 学习步推进与毕业 ────────────────────────────────────────────────────
{
  let srs = S.freshSrs(NOW)
  const step1 = S.review(srs, 2, NOW)                 // 第 1 步通过 → 进第 2 步（10 分钟）
  check('学习步 1 通过后进入第 2 步', step1.srs.step === 1, String(step1.srs.step))
  check('第 2 步间隔 10 分钟', step1.dueInMs === 10 * MIN, String(step1.dueInMs))
  check('第 2 步仍是 learning', step1.srs.state === 'learning')

  const step2 = S.review(step1.srs, 2, NOW + 10 * MIN) // 第 2 步通过 → 毕业
  check('两步通过后毕业为 review', step2.srs.state === 'review', step2.srs.state)
  check('毕业间隔 1 天', step2.dueInMs === DAY, String(step2.dueInMs))
  check('毕业 step 归零', step2.srs.step === 0)
  check('毕业 streak=1', step2.srs.streak === 1)
}

// ── 3. 学习阶段评「简单」直接给 4 天并加 ease ───────────────────────────────
{
  const srs = S.freshSrs(NOW)
  const easy = S.review(srs, 3, NOW)
  check('学习阶段评「简单」直接毕业', easy.srs.state === 'review', easy.srs.state)
  check('毕业评「简单」间隔 4 天', easy.dueInMs === 4 * DAY, String(easy.dueInMs))
  check('毕业评「简单」ease 提升到 2.65', Math.abs(easy.srs.ease - 2.65) < 1e-9, String(easy.srs.ease))
}

// ── 4. 复习阶段间隔按 ease 增长 ────────────────────────────────────────────
{
  const base = Object.assign(S.freshSrs(NOW), { state: 'review', interval: 10 * DAY, ease: 2.5, reps: 5, streak: 3 })
  const good = S.review(base, 2, NOW)
  check('复习评「良好」间隔 10d×2.5 = 25d', good.dueInMs === Math.round(10 * DAY * 2.5), String(good.dueInMs))
  check('复习评「良好」ease 不变', good.srs.ease === 2.5)
  check('复习评「良好」streak 递增', good.srs.streak === 4)

  const hard = S.review(base, 1, NOW)
  check('复习评「困难」间隔 10d×0.85 = 8.5d', hard.dueInMs === Math.round(10 * DAY * 0.85), String(hard.dueInMs))
  check('复习评「困难」ease 降 0.15', Math.abs(hard.srs.ease - 2.35) < 1e-9, String(hard.srs.ease))

  const easy = S.review(base, 3, NOW)
  check('复习评「简单」间隔 10d×2.5×1.25', easy.dueInMs === Math.round(10 * DAY * 2.5 * 1.25), String(easy.dueInMs))
  check('复习评「简单」ease 升 0.15', Math.abs(easy.srs.ease - 2.65) < 1e-9)
}

// ── 5. 遗忘（重来）进入 relearning 且间隔打折 ──────────────────────────────
{
  const base = Object.assign(S.freshSrs(NOW), { state: 'review', interval: 20 * DAY, ease: 2.5, reps: 9, lapses: 1 })
  const again = S.review(base, 0, NOW)
  check('复习评「重来」进入 relearning', again.srs.state === 'relearning', again.srs.state)
  check('relearning 10 分钟后再来', again.dueInMs === 10 * MIN, String(again.dueInMs))
  check('relearning lapses +1', again.srs.lapses === 2)
  check('relearning ease −0.2', Math.abs(again.srs.ease - 2.3) < 1e-9)
  check('relearning 间隔减半（>=1 天）', again.srs.interval === 10 * DAY, String(again.srs.interval / DAY))
  check('relearning 失败 passed=false', again.passed === false)

  const recover = S.review(again.srs, 2, NOW + 10 * MIN)
  check('relearning 通过后回到 review', recover.srs.state === 'review', recover.srs.state)
  check('relearning 通过后用打折后的间隔', recover.srs.interval === 10 * DAY, String(recover.srs.interval / DAY))
}

// ── 6. 边界夹紧 ────────────────────────────────────────────────────────────
{
  let srs = Object.assign(S.freshSrs(NOW), { state: 'review', interval: 30 * DAY, ease: 1.35, reps: 20 })
  for (let i = 0; i < 10; i++) srs = S.review(srs, 1, NOW).srs
  check('ease 下界夹紧 1.3', srs.ease >= 1.3 - 1e-9 && srs.ease <= 1.3000001, String(srs.ease))

  let easy = Object.assign(S.freshSrs(NOW), { state: 'review', interval: 30 * DAY, ease: 2.75, reps: 20 })
  for (let i = 0; i < 10; i++) easy = S.review(easy, 3, NOW).srs
  check('ease 上界夹紧 2.8', easy.ease <= 2.8 + 1e-9, String(easy.ease))
  check('间隔不超过 365 天', easy.interval <= 365 * DAY, String(easy.interval / DAY))

  const grade9 = S.review(S.freshSrs(NOW), 9, NOW)
  check('越界评分被夹到 3', grade9.srs.lastGrade === 3)
  const gradeNeg = S.review(S.freshSrs(NOW), -5, NOW)
  check('负评分被夹到 0', gradeNeg.srs.lastGrade === 0)
  const noSrs = S.review(undefined, 2, NOW)
  check('缺省 srs 也能安全评分', noSrs.srs.state === 'learning' && noSrs.wasNew === true)
}

// ── 7. 预测文案 ────────────────────────────────────────────────────────────
{
  const previews = S.previewIntervals(S.freshSrs(NOW), NOW)
  check('四个按钮都有预测文案', previews.length === 4 && previews.every((p) => typeof p === 'string' && p.length > 0), JSON.stringify(previews))
  check('按钮 2 与按钮 1 预测不同', previews[2] !== previews[1], JSON.stringify(previews))
  check('describeInterval 分钟/小时/天', S.describeInterval(30 * MIN).includes('分钟') && S.describeInterval(5 * 60 * MIN).includes('小时') && S.describeInterval(3 * DAY).includes('天'))
}

// ── 8. 抽卡队列 ────────────────────────────────────────────────────────────
{
  const mk = (id, state, dueOffset, extra = {}) =>
    Object.assign({ id, createdAt: NOW, srs: Object.assign(S.freshSrs(NOW), { state, due: NOW + dueOffset }, extra) }, extra)

  const cards = [
    mk('overdue-1', 'review', -3 * DAY, { srs: { state: 'review', due: NOW - 3 * DAY, interval: DAY, ease: 2.5, reps: 3, lapses: 0, step: 0, streak: 1, lastReviewAt: NOW - 10 * DAY } }),
    mk('overdue-2', 'review', -1 * DAY, { srs: { state: 'review', due: NOW - 1 * DAY, interval: DAY, ease: 2.5, reps: 4, lapses: 0, step: 0, streak: 2, lastReviewAt: NOW - 5 * DAY } }),
    mk('future', 'review', +5 * DAY, { srs: { state: 'review', due: NOW + 5 * DAY, interval: DAY, ease: 2.5, reps: 3, lapses: 0, step: 0, streak: 1, lastReviewAt: NOW - DAY } }),
    mk('new-1', 'new', 0, { srs: S.freshSrs(NOW), createdAt: NOW - 1000 }),
    mk('new-2', 'new', 0, { srs: S.freshSrs(NOW), createdAt: NOW - 2000 }),
    mk('new-3', 'new', 0, { srs: S.freshSrs(NOW), createdAt: NOW - 3000 }),
    mk('gone', 'review', -2 * DAY, { deleted: true })
  ]

  const queue = S.buildQueue({ cards, now: NOW, newLimit: 2, reviewLimit: 200, newUsedToday: 0, rand: () => 0 })
  const ids = queue.map((q) => q.card.id)
  check('队列先排到期的复习卡', ids.indexOf('overdue-1') < ids.indexOf('overdue-2'), ids.join(','))
  check('未到期卡不入列', !ids.includes('future'))
  check('已删除卡不入列', !ids.includes('gone'))
  check('新卡受 newLimit 限制', ids.filter((id) => id.startsWith('new-')).length === 2, ids.join(','))
  check('新卡按 createdAt 升序优先', ids.includes('new-2') && ids.includes('new-3') && !ids.includes('new-1'), ids.join(','))
  check('due 卡 reason=due', queue.find((q) => q.card.id === 'overdue-1').reason === 'due')
  check('新卡 reason=new', queue.find((q) => q.card.id === 'new-2').reason === 'new')

  const capped = S.buildQueue({ cards, now: NOW, newLimit: 3, newUsedToday: 2, rand: () => 0 })
  check('今日已用额度会扣减新卡', capped.filter((q) => q.reason === 'new').length === 1, String(capped.filter((q) => q.reason === 'new').length))

  const reviewCap = S.buildQueue({ cards, now: NOW, newLimit: 0, reviewLimit: 1, rand: () => 0 })
  check('reviewLimit 生效', reviewCap.filter((q) => q.reason === 'due').length === 1, JSON.stringify(reviewCap.map((q) => q.reason)))

  // 惊喜位：due 有 2 张、matured 有 1 张（overdue-1/2 也是 matured，但已在 due 中排除）
  const surprise = S.buildQueue({ cards, now: NOW, newLimit: 0, surpriseRatio: 1, rand: () => 0 })
  check('惊喜位不重复已入列的卡', new Set(surprise.map((q) => q.card.id)).size === surprise.length, JSON.stringify(surprise.map((q) => q.card.id)))

  const TZ = 480 // 固定按东八区测，避免测试机时区影响结果
  const dayKeyOf = (ms) => S.dayKey(ms, 4, TZ)
  check('本地 00:00 算前一天', dayKeyOf(Date.UTC(2026, 1, 18, 16, 0, 0)) === '2026-02-18', dayKeyOf(Date.UTC(2026, 1, 18, 16, 0, 0)))
  check('本地 03:59 仍算前一天', dayKeyOf(Date.UTC(2026, 1, 18, 19, 59, 0)) === '2026-02-18', dayKeyOf(Date.UTC(2026, 1, 18, 19, 59, 0)))
  check('本地 04:00 翻到新的一天', dayKeyOf(Date.UTC(2026, 1, 18, 20, 0, 0)) === '2026-02-19', dayKeyOf(Date.UTC(2026, 1, 18, 20, 0, 0)))
  check('本地 23:00 仍是当天', dayKeyOf(Date.UTC(2026, 1, 19, 15, 0, 0)) === '2026-02-19', dayKeyOf(Date.UTC(2026, 1, 19, 15, 0, 0)))
  check('缺省时区参数也能返回 YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(S.dayKey(NOW)))
}

// ── 输出 ───────────────────────────────────────────────────────────────────
console.log('')
console.log('SRS 单测：' + passed + ' 通过 / ' + failed + ' 失败')
if (failed) {
  console.log('失败项：')
  for (const f of failures) console.log('  ✗ ' + f)
  process.exit(1)
}
console.log('全部通过 ✓')
