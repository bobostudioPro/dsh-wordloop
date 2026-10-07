// english-learning — 学习统计（纯函数 + 可注入 now/时区）
//
// 统计口径（与 UI 文案一一对应，改动时同步改 README）：
//   今日复习 = 当天 grade>=0 的事件数（不含新卡首次学习）
//   今日新卡 = 当天 new=true 的事件数
//   正确率   = 当天/区间内 grade>=2 的比例
//   连续天数 = 从今天（或昨天）往前连续「有复习事件」的自然日数
//   到期     = srs.state !== 'new' && srs.due <= now （不是「今天要复习」而是「已经到期」）
//
// 纯函数：不碰 DOM / chrome / IDB，便于 node 单测。

;(function () {
  const MIN = 60 * 1000
  const DAY = 86400000

  /** 本地时区 04:00 切分（与 srs.dayKey 完全一致的实现，避免两处漂移）。 */
  function dayKey(now, boundaryHour = 4, tzOffsetMinutes) {
    const offset = tzOffsetMinutes === undefined ? -new Date(now).getTimezoneOffset() : tzOffsetMinutes
    const shifted = new Date(now + (offset - boundaryHour * 60) * MIN)
    const y = shifted.getUTCFullYear()
    const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
    const d = String(shifted.getUTCDate()).padStart(2, '0')
    return y + '-' + m + '-' + d
  }

  /** 从某个 dayKey 往前/后偏移 n 天。 */
  function shiftDay(key, n) {
    const [y, m, d] = key.split('-').map(Number)
    const base = Date.UTC(y, m - 1, d) + n * DAY
    const dt = new Date(base)
    return dt.getUTCFullYear() + '-' + String(dt.getUTCMonth() + 1).padStart(2, '0') + '-' + String(dt.getUTCDate()).padStart(2, '0')
  }

  /**
   * 按天聚合事件。
   * @returns {Map<string, {reviews:number,newCards:number,correct:number,ms:number,grades:number[]}>}
   */
  function aggregateByDay(events, boundaryHour = 4, tzOffsetMinutes) {
    const map = new Map()
    for (const e of events || []) {
      if (!e || !e.at) continue
      const key = dayKey(e.at, boundaryHour, tzOffsetMinutes)
      if (!map.has(key)) map.set(key, { reviews: 0, newCards: 0, correct: 0, ms: 0, grades: [0, 0, 0, 0], total: 0 })
      const row = map.get(key)
      row.total += 1
      if (e.new) row.newCards += 1
      else row.reviews += 1
      row.ms += Number(e.ms) || 0
      const g = Math.max(0, Math.min(3, Number(e.grade) || 0))
      row.grades[g] += 1
      if (g >= 2) row.correct += 1
    }
    return map
  }

  /** 连续学习天数：今天有记录则从今天数，否则从昨天数（今天还没开始不算断）。 */
  function streakFrom(map, todayKey) {
    let cursor = map.has(todayKey) ? todayKey : shiftDay(todayKey, -1)
    if (!map.has(cursor)) return 0
    let n = 0
    while (map.has(cursor)) {
      n++
      cursor = shiftDay(cursor, -1)
    }
    return n
  }

  /**
   * 汇总统计。
   * @param {object} p
   * @param {Array} p.events
   * @param {Array} p.cards
   * @param {number} p.now
   * @param {number} [p.days=30]
   * @param {number} [p.boundaryHour=4]
   * @param {number} [p.tzOffsetMinutes]
   */
  function summarize(p) {
    const now = p.now || Date.now()
    const days = p.days || 30
    const boundaryHour = p.boundaryHour === undefined ? 4 : p.boundaryHour
    const tz = p.tzOffsetMinutes
    const events = p.events || []
    const cards = (p.cards || []).filter((c) => !c.deleted)

    const map = aggregateByDay(events, boundaryHour, tz)
    const todayKey = dayKey(now, boundaryHour, tz)
    const today = map.get(todayKey) || { reviews: 0, newCards: 0, correct: 0, ms: 0, grades: [0, 0, 0, 0], total: 0 }

    // 近 N 天序列（含今天，末尾是今天）
    const series = []
    for (let i = days - 1; i >= 0; i--) {
      const key = shiftDay(todayKey, -i)
      const row = map.get(key) || { reviews: 0, newCards: 0, correct: 0, ms: 0, grades: [0, 0, 0, 0], total: 0 }
      series.push({ key, reviews: row.reviews, newCards: row.newCards, correct: row.correct, total: row.total, ms: row.ms })
    }

    // 区间总计
    const windowSum = series.reduce(
      (acc, s) => {
        acc.reviews += s.reviews
        acc.newCards += s.newCards
        acc.correct += s.correct
        acc.total += s.total
        acc.ms += s.ms
        return acc
      },
      { reviews: 0, newCards: 0, correct: 0, total: 0, ms: 0 }
    )

    // 全部历史总计
    let allReviews = 0
    let allNew = 0
    let allCorrect = 0
    let allMs = 0
    for (const row of map.values()) {
      allReviews += row.reviews
      allNew += row.newCards
      allCorrect += row.correct
      allMs += row.ms
    }

    // 到期 / 状态分布
    const due = cards.filter((c) => c.srs && c.srs.state !== 'new' && c.srs.due <= now)
    const states = { new: 0, learning: 0, review: 0, relearning: 0 }
    for (const c of cards) {
      const st = c.srs && c.srs.state
      if (states[st] !== undefined) states[st]++
    }

    // 薄弱词：失败次数多、且最近还在学
    const byCard = new Map()
    for (const e of events) {
      if (!e.cardId) continue
      if (!byCard.has(e.cardId)) byCard.set(e.cardId, { lapses: 0, total: 0, lastAt: 0 })
      const row = byCard.get(e.cardId)
      row.total++
      if ((Number(e.grade) || 0) < 2) row.lapses++
      row.lastAt = Math.max(row.lastAt, e.at || 0)
    }
    const weak = [...byCard.entries()]
      .filter(([, v]) => v.lapses > 0)
      .map(([id, v]) => {
        const card = cards.find((c) => c.id === id)
        return {
          id,
          text: card ? card.text : id,
          zh: card && card.defs && card.defs[0] ? card.defs[0].zh : '',
          ratio: v.total ? +(v.lapses / v.total).toFixed(2) : 0,
          lapses: v.lapses,
          total: v.total,
          lastAt: v.lastAt
        }
      })
      .sort((a, b) => b.lapses - a.lapses || b.ratio - a.ratio)
      .slice(0, 20)

    return {
      today: {
        key: todayKey,
        reviews: today.reviews,
        newCards: today.newCards,
        total: today.total,
        accuracy: today.reviews + today.newCards > 0 ? +(today.correct / today.total).toFixed(3) : null,
        minutes: Math.round(today.ms / 60000)
      },
      series,
      window: {
        days,
        reviews: windowSum.reviews,
        newCards: windowSum.newCards,
        total: windowSum.total,
        accuracy: windowSum.total ? +(windowSum.correct / windowSum.total).toFixed(3) : null,
        minutes: Math.round(windowSum.ms / 60000)
      },
      all: {
        reviews: allReviews,
        newCards: allNew,
        total: allReviews + allNew,
        accuracy: allReviews + allNew ? +(allCorrect / (allReviews + allNew)).toFixed(3) : null,
        minutes: Math.round(allMs / 60000)
      },
      streak: streakFrom(map, todayKey),
      activeDays: map.size,
      due: { count: due.length, next: due.length ? Math.min(...due.map((c) => c.srs.due)) : null },
      states,
      cards: { total: cards.length },
      weak,
      heat: series.map((s) => ({ key: s.key, count: s.total }))
    }
  }

  self.ELSTATS = { dayKey, shiftDay, aggregateByDay, summarize, streakFrom }
})()
