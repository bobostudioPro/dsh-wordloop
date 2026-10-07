// english-learning — 与 DSH 宿主的增量同步
//
// 协议见 dsh-plugin/data-format.md。要点：
//   * 本地先写（离线可用），同步只是把本地状态推给宿主并把宿主增量拉回来；
//   * 失败进 outbox，指数退避重试，不静默丢数据；
//   * 401/403 → 标记令牌失效，停止自动重试并提示重新配对；
//   * LWW：incoming.updatedAt > 本地才覆盖；输给宿主时回滚为宿主版本并报告 staleIds。

;(function () {
  const BASE_PATH = '/english-l'
  const PUSH_CARDS_MAX = 200
  const PUSH_EVENTS_MAX = 500

  function baseUrl(meta) {
    const host = String((meta && meta.host) || '').replace(/\/+$/, '')
    return host ? host + BASE_PATH : ''
  }

  async function request(meta, path, { method = 'GET', body, timeoutMs = 12000 } = {}) {
    const base = baseUrl(meta)
    if (!base) throw Object.assign(new Error('未配置 DSH 地址'), { code: 'E_NO_HOST' })
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetch(base + path, {
        method,
        signal: controller.signal,
        headers: Object.assign(
          { 'x-el-token': String((meta && meta.token) || '') },
          body === undefined ? {} : { 'content-type': 'application/json' }
        ),
        body: body === undefined ? undefined : JSON.stringify(body)
      })
      if (res.status === 401 || res.status === 403) {
        throw Object.assign(new Error('令牌未配对或已失效'), { code: 'E_AUTH', status: res.status })
      }
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        throw Object.assign(new Error(json.error || 'HTTP ' + res.status), { code: 'E_HTTP', status: res.status, payload: json })
      }
      return json
    } catch (e) {
      if (e.name === 'AbortError') throw Object.assign(new Error('请求超时'), { code: 'E_TIMEOUT' })
      throw e
    } finally {
      clearTimeout(timer)
    }
  }

  async function health(meta) {
    const base = baseUrl(meta)
    if (!base) return { ok: false, error: '未配置 DSH 地址' }
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 4000)
      const res = await fetch(base + '/health', { signal: controller.signal })
      clearTimeout(timer)
      const json = await res.json().catch(() => ({}))
      return Object.assign({ ok: res.ok, status: res.status }, json)
    } catch (e) {
      return { ok: false, error: e.name === 'AbortError' ? '连接超时' : String(e.message || e) }
    }
  }

  /**
   * 一次完整同步。返回可直接展示给用户的汇总。
   * @param {object} DB ELDB
   * @returns {Promise<{ ok:boolean, code?:string, hostSeq?:number, pushed?:number, pulled?:number, stale?:string[], eventsAccepted?:number, error?:string }>}
   */
  async function once(DB) {
    const meta = await DB.getAllMeta()
    const since = Number(meta.since) || 0

    // 1) 收集待推送内容
    const outbox = await DB.outboxCards()
    const pushCards = outbox.cards.slice(0, PUSH_CARDS_MAX)
    const outboxIds = outbox.queue.slice(0, PUSH_CARDS_MAX).map((r) => r.id)

    const stagedEvents = await DB.getMeta('stagedEvents')
    const events = Array.isArray(stagedEvents) ? stagedEvents.slice(0, PUSH_EVENTS_MAX) : []

    // 2) 推送 + 拉取
    let response
    try {
      response = await request(meta, '/sync', {
        method: 'POST',
        body: {
          since,
          push: { cards: pushCards, events },
          client: { id: 'chrome-' + String(meta.extId || '').slice(0, 8), version: '1.0.0' }
        }
      })
    } catch (e) {
      const code = e.code || 'E_NETWORK'
      await DB.patchMeta({ lastSyncError: String(e.message || e), lastSyncCode: code, lastSyncAt: Date.now() })
      if (outboxIds.length && code !== 'E_AUTH') await DB.bumpOutbox(outboxIds, String(e.message || e))
      return { ok: false, code, error: String(e.message || e) }
    }

    // 3) 推送成功 → 清 outbox、清已确认事件
    if (outboxIds.length) await DB.clearOutbox(outboxIds)
    if (events.length && Array.isArray(stagedEvents)) {
      const pushed = new Set(events.map((ev) => ev && ev.id))
      await DB.setMeta('stagedEvents', stagedEvents.filter((ev) => !pushed.has(ev && ev.id)))
    }

    // 4) 应用远端增量（LWW）
    //    规则：remote.updatedAt 必须**严格大于**本地才覆盖；本地没有该卡则新建。
    //    这样既能让服务端权威版本和 _rev 回写下来（首同步 / 被接受的新编辑），
    //    又天然保护两类本地改动：
    //      a) 本轮推送过、且请求期间又被改过的卡（已重新入 outbox）；
    //      b) 比服务端更新的本地编辑。
    const changes = Array.isArray(response.changes) ? response.changes : []
    const stale = Array.isArray(response.staleIds) ? response.staleIds : []

    // 请求期间新进 outbox 的卡：一次也不覆盖
    const stillPending = new Set((await DB.outboxCards()).queue.map((row) => row.id))

    const apply = []
    for (const remote of changes) {
      if (stillPending.has(remote.id)) continue
      const local = await DB.getCard(remote.id)
      if (!local) {
        apply.push(remote)
        continue
      }
      if ((remote.updatedAt || 0) > (local.updatedAt || 0)) apply.push(remote)
      else if ((remote.updatedAt || 0) === (local.updatedAt || 0) && (remote._rev || 0) !== (local._rev || 0)) apply.push(remote)
    }
    if (apply.length) await DB.putRemoteCards(apply)

    // 5) 回滚输给宿主的卡（staleIds）：以宿主版本为准。
    //    优先用响应里的 staleCards（即使本轮 seq 没动，客户端也能拿到权威版本）；
    //    没有时退回到 changes 里找（兼容旧宿主）。
    if (stale.length) {
      const rollback = []
      const staleMap = response.staleCards && typeof response.staleCards === 'object' ? response.staleCards : {}
      for (const id of stale) {
        if (staleMap[id]) rollback.push(staleMap[id])
        else {
          const found = changes.find((c) => c.id === id)
          if (found) rollback.push(found)
        }
      }
      if (rollback.length) await DB.putRemoteCards(rollback)
    }

    await DB.patchMeta({
      since: Number(response.seq) || since,
      lastSyncAt: Date.now(),
      lastSyncError: '',
      lastSyncCode: 'OK',
      lastPull: {
        pulled: apply.length,
        pushed: Number(response.applied) || 0,
        stale: stale.length,
        eventsAccepted: Number(response.eventsAccepted) || 0
      }
    })

    return {
      ok: true,
      hostSeq: Number(response.seq) || since,
      pushed: Number(response.applied) || 0,
      pushedEvents: Number(response.eventsAccepted) || 0,
      pulled: apply.length,
      stale
    }
  }

  /** 记录一次复习事件：本地立即生效，事件进 staging 队列等下次同步。 */
  async function recordReviewEvent(DB, event) {
    const row = await DB.logEvent(event)
    const staged = await DB.getMeta('stagedEvents')
    const list = Array.isArray(staged) ? staged : []
    list.push({
      id: row.id,
      cardId: row.cardId,
      at: row.at,
      grade: row.grade,
      mode: row.mode,
      ms: row.ms,
      state: row.state,
      new: row.new === true
    })
    await DB.setMeta('stagedEvents', list.slice(-2000))
    return row
  }

  self.ELSYNC = { once, health, request, baseUrl, recordReviewEvent }
})()
