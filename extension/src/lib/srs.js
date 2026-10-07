// english-learning — 间隔重复调度（SM-2 简化版）+ 抽卡队列
//
// 纯函数：不碰 DOM / chrome / IndexedDB，因此可以直接用 node 单测
// （见 extension/test/srs.test.mjs）。time 一律由调用方注入，便于测试跨天行为。
//
// 评分语义（与 UI 的 4 个按钮一一对应）：
//   0 = 重来 (again)   1 = 困难 (hard)   2 = 良好 (good)   3 = 简单 (easy)

;(function () {
  const MIN = 60 * 1000
  const DAY = 86400000

  const LEARNING_STEPS = [1 * MIN, 10 * MIN] // 新卡学习步（分钟）
  const RELEARNING_STEPS = [10 * MIN]        // 遗忘后重学步
  const GRADUATING_INTERVAL = 1 * DAY
  const EASY_INTERVAL = 4 * DAY
  const MIN_EASE = 1.3
  const MAX_EASE = 2.8
  const DEFAULT_EASE = 2.5
  const HARD_MULTIPLIER = 0.85
  const EASY_BONUS = 1.25
  const LAPSE_INTERVAL_MULTIPLIER = 0.5
  const MAX_INTERVAL = 365 * DAY

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value))
  }

  function freshSrs(now = Date.now()) {
    return {
      state: 'new',
      due: now,
      interval: 0,
      ease: DEFAULT_EASE,
      reps: 0,
      lapses: 0,
      step: 0,
      streak: 0,
      lastGrade: null,
      lastReviewAt: null
    }
  }

  /**
   * 计算评分后的新调度状态。
   * @param {object} srs 当前 srs 字段（缺省视为新卡）
   * @param {number} grade 0..3
   * @param {number} now epoch ms
   * @returns {{ srs: object, dueInMs: number, wasNew: boolean, passed: boolean }}
   */
  function review(srs, grade, now = Date.now()) {
    const current = Object.assign(freshSrs(now), srs || {})
    const g = clamp(Math.round(Number(grade) || 0), 0, 3)
    const next = Object.assign({}, current)
    const wasNew = current.state === 'new'
    next.reps = (current.reps || 0) + 1
    next.lastGrade = g
    next.lastReviewAt = now

    if (current.state === 'new' || current.state === 'learning' || current.state === 'relearning') {
      const steps = current.state === 'relearning' ? RELEARNING_STEPS : LEARNING_STEPS
      // 重学通过时要沿用「遗忘时打折后的间隔」，不能重新按毕业间隔算
      const relearnInterval = current.state === 'relearning' && (current.interval || 0) >= DAY

      if (g === 0) {
        next.state = current.state === 'review' ? 'relearning' : 'learning'
        next.step = 0
        next.due = now + steps[0]
        next.interval = 0
        next.streak = 0
      } else if (g === 1) {
        // 困难：留在当前步，稍后再来
        next.state = current.state === 'new' ? 'learning' : current.state
        next.step = clamp(current.step || 0, 0, steps.length - 1)
        next.due = now + steps[next.step]
        next.interval = relearnInterval ? current.interval : 0
      } else {
        // 「简单」跳级：学习阶段一步毕业（跳过剩余学习步）
        const skipped = g === 3 ? steps.length : (current.step || 0) + 1
        if (skipped >= steps.length) {
          next.state = 'review'
          next.step = 0
          next.streak = (current.streak || 0) + 1
          if (relearnInterval) {
            next.interval = clamp(current.interval || GRADUATING_INTERVAL, DAY, MAX_INTERVAL)
          } else if (g === 3) {
            next.interval = EASY_INTERVAL
            next.ease = clamp((current.ease || DEFAULT_EASE) + 0.15, MIN_EASE, MAX_EASE)
          } else {
            next.interval = GRADUATING_INTERVAL
          }
          next.due = now + next.interval
        } else {
          next.state = current.state === 'relearning' ? 'relearning' : 'learning'
          next.step = skipped
          next.due = now + steps[skipped]
          next.interval = relearnInterval ? current.interval : 0
        }
      }
      return { srs: next, dueInMs: next.due - now, wasNew, passed: g > 0 }
    }

    // state === 'review'
    const ease = current.ease || DEFAULT_EASE

    if (g === 0) {
      next.state = 'relearning'
      next.step = 0
      next.lapses = (current.lapses || 0) + 1
      next.ease = clamp(ease - 0.2, MIN_EASE, MAX_EASE)
      next.interval = clamp(Math.max(DAY, Math.round((current.interval || DAY) * LAPSE_INTERVAL_MULTIPLIER)), DAY, MAX_INTERVAL)
      next.due = now + RELEARNING_STEPS[0]
      next.streak = 0
      // interval 记录「重学完成后将使用的间隔」，重学期间以 due 为准
      return { srs: next, dueInMs: next.due - now, wasNew, passed: false }
    }

    if (g === 1) {
      next.ease = clamp(ease - 0.15, MIN_EASE, MAX_EASE)
      next.interval = clamp(Math.round((current.interval || DAY) * HARD_MULTIPLIER), DAY, MAX_INTERVAL)
      next.streak = 0
    } else if (g === 2) {
      next.interval = clamp(Math.round((current.interval || DAY) * ease), DAY, MAX_INTERVAL)
      next.streak = (current.streak || 0) + 1
    } else {
      next.ease = clamp(ease + 0.15, MIN_EASE, MAX_EASE)
      next.interval = clamp(Math.round((current.interval || DAY) * ease * EASY_BONUS), DAY, MAX_INTERVAL)
      next.streak = (current.streak || 0) + 1
    }
    next.state = 'review'
    next.step = 0
    next.due = now + next.interval
    return { srs: next, dueInMs: next.due - now, wasNew, passed: true }
  }

  /** 人类可读的下次间隔（用于按钮上的预览文案）。 */
  function describeInterval(dueInMs) {
    if (dueInMs < 60 * MIN) return Math.max(1, Math.round(dueInMs / MIN)) + ' 分钟'
    if (dueInMs < DAY) return Math.round(dueInMs / (60 * MIN)) + ' 小时'
    const days = dueInMs / DAY
    if (days < 30) return Math.round(days) + ' 天'
    if (days < 365) return (days / 30).toFixed(1) + ' 个月'
    return (days / 365).toFixed(1) + ' 年'
  }

  /** 四个按钮上的预测文案。 */
  function previewIntervals(srs, now = Date.now()) {
    return [0, 1, 2, 3].map((g) => describeInterval(review(srs, g, now).dueInMs))
  }

  /**
   * 构建今日抽卡队列。
   * @param {object} p
   * @param {Array}  p.cards         全部卡（含 srs）
   * @param {number} p.now
   * @param {number} p.newLimit      今日新卡上限（默认 30）
   * @param {number} p.reviewLimit   本次复习上限（默认 200）
   * @param {number} p.newUsedToday  今日已学新卡数（跨会话累计）
   * @param {number} p.surpriseRatio 惊喜位比例：混入已学但未到期的卡（默认 0.15）
   * @param {function} p.rand        随机源（测试注入）
   * @returns {Array<{ card: object, reason: 'due'|'new'|'surprise' }>}
   */
  function buildQueue(p) {
    const {
      cards = [],
      now = Date.now(),
      newLimit = 30,
      reviewLimit = 200,
      newUsedToday = 0,
      surpriseRatio = 0.15,
      rand = Math.random
    } = p || {}

    const live = cards.filter((c) => c && !c.deleted && c.srs)
    const due = live
      .filter((c) => c.srs.state !== 'new' && c.srs.due <= now)
      .sort((a, b) => a.srs.due - b.srs.due)

    const matured = live
      .filter((c) => c.srs.state === 'review' && c.srs.reps >= 2)
      .sort((a, b) => (a.srs.lastReviewAt || 0) - (b.srs.lastReviewAt || 0))

    const fresh = live
      .filter((c) => c.srs.state === 'new')
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
      .slice(0, Math.max(0, newLimit - newUsedToday))

    const queue = due.slice(0, reviewLimit).map((card) => ({ card, reason: 'due', mode: 'review' }))

    const dueIds = new Set(queue.map((q) => q.card.id))
    const surprisePool = matured.filter((c) => !dueIds.has(c.id))
    const surpriseCount = Math.min(surprisePool.length, Math.round(queue.length * surpriseRatio))
    for (let i = 0; i < surpriseCount; i++) {
      const pick = Math.floor(rand() * surprisePool.length)
      const card = surprisePool.splice(pick, 1)[0]
      if (card) queue.push({ card, reason: 'surprise' })
    }

    for (const card of fresh) {
      queue.push({ card, reason: 'new', mode: 'learn' })
    }
    return queue
  }

  /**
   * 今日边界（默认按**本地时区** 04:00 切分，避免熬夜学习把「今天」算到明天）。
   * @param {number} now epoch ms
   * @param {number} boundaryHour 切分小时（本地时区，默认 4）
   * @param {number} tzOffsetMinutes 时区偏移（分钟，东八区 = 480）；缺省用运行环境本地时区。
   *        显式传入是为了让单测在任何机器上确定性通过。
   */
  function dayKey(now = Date.now(), boundaryHour = 4, tzOffsetMinutes = undefined) {
    const offset = tzOffsetMinutes === undefined ? -new Date(now).getTimezoneOffset() : tzOffsetMinutes
    const shifted = new Date(now + (offset - boundaryHour * 60) * MIN)
    const y = shifted.getUTCFullYear()
    const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
    const day = String(shifted.getUTCDate()).padStart(2, '0')
    return y + '-' + m + '-' + day
  }

  self.ELSRS = {
    MIN,
    DAY,
    LEARNING_STEPS,
    RELEARNING_STEPS,
    DEFAULT_EASE,
    freshSrs,
    review,
    previewIntervals,
    describeInterval,
    buildQueue,
    dayKey
  }
})()
