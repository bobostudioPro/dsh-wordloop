// english-learning — DSH 客户端面板（会话视图 Tab：📚 英语学习）
//
// 装载契约与 wechat-wb-ui / dshmarket 一致：
//   window.__ModuleLoader__.load({ id, factory: require => ({ name, inject, apply }) })
//
// 面板四页：
//   🎴 抽卡    与浏览器同一套 SRS；键盘 空格 翻面、1-4 评分、S 发音
//   📖 词汇库  搜索 / 筛选 / 改标签 / 删除 / 导出 / 批量导入
//   📊 统计    今日、连续天数、正确率、30 天柱状+热力图、薄弱词
//   ⚙️ 设置    配对令牌、扩展安装引导、AI 补卡、扩展目录、维护

window.__ModuleLoader__.load({
  // ⚠ 这里的 id **必须等于 npm 包名**。DSH 按包名请求客户端模块
  // （/plugins/?<包名>/client.js），并期待它以同名 id 注册；不一致时模块会被
  // **静默丢弃** —— 表现是「插件已启用、宿主侧一切正常，但侧栏入口和面板全都不出现」。
  // 改名 dsh-wordloop 时漏了这一处，真踩过。对照：whale-pet 的包名与客户端 id
  // 都是 dsh-plugin-whale-pet；wechat-wb-ui 两者也都是 wechat-wb-ui。
  id: 'dsh-wordloop',
  factory: (require) => {
    const React = require('react')
    const e = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const API = '/english-l'

    /**
     * 客户端自检信标：把面板端的关键事件写到宿主 data/extension.log。
     *
     * 为什么需要：主面板是「点侧栏图标才渲染」的懒路径。一旦它没出现，从外面
     * 完全分不清是「外壳根本没渲染我的单元格」还是「渲染时抛了异常」——
     * 用户看到的两者都是一片空白。有了信标，宿主上的一个文件就能回答这个问题。
     * 全程 fire-and-forget，绝不因为上报失败影响面板。
     */
    function report(kind, detail) {
      ;(async () => {
        try {
          const token = await currentToken(4000)
          await fetch(API + '/log', {
            method: 'POST',
            cache: 'no-store',
            headers: Object.assign({ 'content-type': 'application/json' }, token ? { 'x-el-token': token } : {}),
            body: JSON.stringify(Object.assign({ source: 'panel-client', kind }, detail || {}))
          })
        } catch { /* 上报失败无所谓 */ }
      })()
    }

    // ── 线性图标（Lucide 风格，currentColor 描边） ────────────────────────
    // 为什么不用 emoji：emoji 在各系统与深色模式下渲染不一致（Windows 上会渲染成
    // 彩色方块图标，与 DSH 的线性图标语言冲突）。统一走 SVG + 主题变量。
    const ICON_PATHS = {
      book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V2H6.5A2.5 2.5 0 0 0 4 4.5v15z"/><path d="M20 17v5H6.5a2.5 2.5 0 0 1 0-5"/>',
      cards: '<rect x="3" y="6" width="14" height="18" rx="2" transform="rotate(-6 10 15)"/><path d="M21 4H9.5A1.5 1.5 0 0 0 8 5.5v.5"/>',
      library: '<path d="M4 4h4v16H4z M10 4h4v16h-4z M15.2 4.8l3.7 14.8-3.8 1-3.7-14.8z"/>',
      chart: '<path d="M3 3v16a2 2 0 0 0 2 2h16"/><rect x="7" y="13" width="3" height="6" rx="1"/><rect x="12" y="9" width="3" height="10" rx="1"/><rect x="17" y="5" width="3" height="14" rx="1"/>',
      gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h0a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h0a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
      speaker: '<path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>',
      tag: '<path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8 8a2 2 0 0 0 2.828 0l7.172-7.172a2 2 0 0 0 0-2.828z"/><circle cx="7.5" cy="7.5" r="1.5"/>',
      trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
      arrowLeft: '<path d="M19 12H5"/><path d="m12 19-7-7 7-7"/>',
      arrowRight: '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
      external: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6"/><path d="M10 14 21 3"/>'
    }

    /** 图标 React 元素：e(Icon, { name: 'speaker', size: 14 }) */
    function Icon({ name, size = 14, style }) {
      return e('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        style: Object.assign({ flex: 'none', display: 'inline-block', verticalAlign: '-2px' }, style || {}),
        dangerouslySetInnerHTML: { __html: ICON_PATHS[name] || '' }
      })
    }

    // ── 令牌：共享加载 + 所有请求自动携带 ─────────────────────────────────
    //
    // 这是最终暴露的那个实现缺陷：早先 api() 完全不带 X-EL-Token，只依赖 Panel 的
    // useState 把令牌「碰巧」读到了。只要 /token 稍慢或失败一次，面板就全线 401，
    // 而界面显示的却是「缺少或无效的配对令牌」。现在改成：
    //   * 模块级共享同一个加载 promise（并发的组件不会重复请求）；
    //   * 每个请求都等它就绪（有超时兜底）；
    //   * 拿到 401 且之前没带令牌时，刷新令牌重试一次（覆盖启动竞态）。
    let tokenPromise = null
    let tokenCache = ''

    function loadToken(force = false) {
      if (force) tokenPromise = null
      if (!tokenPromise) {
        tokenPromise = (async () => {
          const res = await fetch(API + '/token', { cache: 'no-store' })
          const json = await res.json().catch(() => ({}))
          if (!res.ok || !json.token) {
            throw new Error((json && json.error) || '读取令牌失败 HTTP ' + res.status)
          }
          tokenCache = String(json.token)
          return tokenCache
        })().catch((err) => {
          // 失败时清掉缓存，让下一次请求可以重试
          tokenPromise = null
          throw err
        })
      }
      return tokenPromise
    }

    async function currentToken(timeoutMs = 6000) {
      if (tokenCache) return tokenCache
      try {
        return await Promise.race([
          loadToken(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('读取令牌超时')), timeoutMs))
        ])
      } catch {
        return ''
      }
    }

    // ── 用户偏好：宿主优先，浏览器本地兜底 ────────────────────────────────
    //
    // 宿主 /settings 是权威存储（换浏览器、重启都在）。但宿主插件是**冷加载**的：
    // 刚升级完、还没重启 DSH 时该路由并不存在。这时如果只会报错，用户就会看到
    // 「偏好保存失败」而一个开关都点不动 —— 所以本地存一份兜底，宿主可用时自动接管。
    const LOCAL_SETTINGS_KEY = 'english-learning:settings'

    function readLocalSettings() {
      try {
        const raw = window.localStorage ? window.localStorage.getItem(LOCAL_SETTINGS_KEY) : null
        const parsed = raw ? JSON.parse(raw) : {}
        return parsed && typeof parsed === 'object' ? parsed : {}
      } catch {
        return {}
      }
    }

    function writeLocalSettings(patch) {
      try {
        const next = Object.assign({}, readLocalSettings(), patch)
        if (window.localStorage) window.localStorage.setItem(LOCAL_SETTINGS_KEY, JSON.stringify(next))
        return next
      } catch {
        return readLocalSettings()
      }
    }

    /**
     * GET 结果缓存（stale-while-revalidate 的「新窗口」那一半）。
     *
     * 为什么需要：页签切换、面板重进都会重新取数，而视觉上「每次切都要等」最劝退。
     * 命中新鲜窗口就零请求直接出数据；任何写操作（POST）成功后整体失效，
     * 保证不会拿旧数据骗人。
     */
    const GET_TTL_MS = 5000
    const getCache = new Map() // path -> { at, json }

    function invalidateGetCache() {
      getCache.clear()
    }

    async function api(path, body, method) {
      const isGet = body === undefined && (method === undefined || String(method).toUpperCase() === 'GET')
      if (isGet) {
        const hit = getCache.get(path)
        if (hit && Date.now() - hit.at < GET_TTL_MS) return hit.json
      }

      const send = async (token) => {
        const headers = {}
        if (token) headers['x-el-token'] = token
        if (body !== undefined) headers['content-type'] = 'application/json'
        const opt = {
          method: method || (body === undefined ? 'GET' : 'POST'),
          headers,
          cache: 'no-store',
          body: body === undefined ? undefined : JSON.stringify(body)
        }
        const res = await fetch(API + path, opt)
        let json = {}
        try { json = await res.json() } catch { /* 空响应 */ }
        return { res, json, token }
      }

      const token = await currentToken()
      let { res, json } = await send(token)
      // 启动竞态兜底：没带令牌被拒 → 强制刷新令牌重试一次
      if ((res.status === 401 || res.status === 403) && !token) {
        try {
          const fresh = await loadToken(true)
          if (fresh) ({ res, json } = await send(fresh))
        } catch { /* 落到下面抛原始错误 */ }
      }
      if (!res.ok) {
        const err = new Error((json && json.error) || 'HTTP ' + res.status)
        err.status = res.status
        throw err
      }
      if (isGet) getCache.set(path, { at: Date.now(), json })
      // 写操作成功 → 缓存整体失效（下一次读取一定拿新数据）
      else invalidateGetCache()
      return json
    }

    // 令牌预热：模块加载即开始读，省掉「第一次取数还要先等 /token」的那一跳
    void (async () => {
      try { await loadToken() } catch { /* 失败时 api() 里还会再试 */ }
    })()

    // ── 样式（全部走 DSH 主题变量，自动跟随明暗主题） ─────────────────────
    // 设计要点：层次靠间距与字重，品牌色只用在主操作与关键数字上，
    // 卡片用轻阴影代替重边框，页签下划线做过渡动画。
    const CSS = [
      '.el-root{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-family:-apple-system,"PingFang SC","Microsoft YaHei","Helvetica Neue",sans-serif;overflow:hidden;-webkit-font-smoothing:antialiased}',
      // 盒模型兜底：只作用于本插件的子树，不碰 DSH 其它界面。
      // 不写的话就依赖宿主的全局 reset —— 一旦宿主不是 border-box，我这边所有
      // height + border 的组合都会多出几像素（预览台量出来按键胶囊 21px 而不是 18px）。
      '.el-root,.el-root *,.el-root *::before,.el-root *::after{box-sizing:border-box}',
      '.el-root-page{height:100%;min-height:100%;overflow:auto}',
      '.el-head{display:flex;align-items:center;gap:10px;padding:13px 18px;border-bottom:1px solid var(--dsw-alias-border-l1);flex:none}',
      '.el-title{font-size:15px;font-weight:650;letter-spacing:.01em}',
      '.el-tabs{display:flex;border-bottom:1px solid var(--dsw-alias-border-l1);padding:0 18px;flex:none;gap:4px}',
      '.el-tab{padding:10px 14px;font-size:13px;color:var(--dsw-alias-label-secondary);cursor:pointer;border:none;background:none;border-bottom:2px solid transparent;transition:color .15s ease,border-color .15s ease}',
      '.el-tabinner{display:inline-flex;align-items:center;gap:6px}',
      '.el-logo{display:inline-grid;place-items:center;width:22px;height:22px;border-radius:6px;background:var(--dsw-alias-brand-primary);color:#fff;vertical-align:-4px;margin-right:2px}',
      '.el-tab:hover{color:var(--dsw-alias-label-primary)}',
      '.el-tab.on{color:var(--dsw-alias-brand-primary);border-bottom-color:var(--dsw-alias-brand-primary);font-weight:600}',
      '.el-body{flex:1;min-height:0;overflow-y:auto;padding:16px 18px;display:flex;flex-direction:column;gap:12px;width:100%;max-width:960px;margin:0 auto;box-sizing:border-box}',
      '.el-panes{flex:1;min-height:0;display:flex;flex-direction:column}',
      '.el-pane{display:none;flex:1;min-height:0;flex-direction:column}',
      '.el-pane.on{display:flex}',
      '.el-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
      '.el-spacer{flex:1}',
      '.el-grid{display:grid;gap:10px}',
      '.el-grid.g2{grid-template-columns:repeat(2,minmax(0,1fr))}',
      '.el-grid.g4{grid-template-columns:repeat(4,minmax(0,1fr))}',
      '.el-stat{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:12px 13px;box-shadow:0 1px 2px rgba(16,24,40,.04)}',
      '.el-stat .k{font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.el-stat .v{font-size:21px;font-weight:700;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}',
      '.el-stat .u{font-size:11px;color:var(--dsw-alias-label-secondary);font-weight:400;margin-left:3px}',
      '.el-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:13px 15px;box-shadow:0 1px 2px rgba(16,24,40,.04)}',
      '.el-btn{cursor:pointer;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-radius:8px;padding:6px 12px;font-size:12.5px;font-weight:500;font-family:inherit;transition:border-color .12s ease,color .12s ease,filter .12s ease,transform .05s ease}',
      '.el-btn:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}',
      '.el-btn:active:not(:disabled){transform:translateY(.5px)}',
      '.el-btn.primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:#fff;box-shadow:0 1px 3px rgba(16,24,40,.12)}',
      '.el-btn.primary:hover:not(:disabled){filter:brightness(1.1);color:#fff}',
      '.el-btn:disabled{opacity:.45;cursor:default}',
      '.el-input{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary);border-radius:8px;padding:7px 10px;font-size:12.5px;outline:none;min-width:0;flex:1;font-family:inherit;transition:border-color .12s ease,box-shadow .12s ease}',
      '.el-input:focus{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary) 18%, transparent)}',
      '.el-flip{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:16px;padding:26px 26px 24px;min-height:222px;display:flex;flex-direction:column;gap:12px;justify-content:center;box-shadow:0 4px 16px rgba(16,24,40,.06);text-align:center;will-change:transform,opacity}',
      '.el-answer{display:flex;flex-direction:column;gap:9px;border-top:1px dashed var(--dsw-alias-border-l1);padding-top:14px;margin-top:2px}',
      '.el-hint-ask{display:flex;flex-direction:column;gap:9px;align-items:center;padding-top:2px}',
      '.el-undobar{gap:8px;padding:7px 11px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);margin-top:-2px}',
      '.el-navrow{gap:10px;align-items:stretch}',
      '.el-navrow > .el-btn{height:42px;border-radius:12px;padding:0 16px}',
      '.el-navrow > .el-btn.primary{font-size:13.5px;font-weight:600}',
      // 进度：贴着页签下沿的细线（不占布局高度，也不再是那个 64px 空盒子）。
      // 轨道用 border 色而不是 bg-layer-2 —— 后者在白底上几乎看不见，
      // 只剩左边一小截填充，看起来像渲染残渣（预览截图里看出来的）。
      '.el-progress{height:3px;flex:none;margin:-16px -18px 0;background:var(--dsw-alias-border-l1);overflow:hidden}',
      '.el-progress > i{display:block;height:100%;background:var(--dsw-alias-brand-primary);border-radius:0 2px 2px 0;transition:width .32s cubic-bezier(.22,.9,.32,1)}',
      '.el-statline{display:flex;align-items:center;gap:10px;font-size:11.5px;color:var(--dsw-alias-label-secondary);flex-wrap:wrap}',
      '.el-kbd{display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 5px;border-radius:5px;border:1px solid var(--dsw-alias-border-l1);border-bottom-width:2px;background:var(--dsw-alias-bg-layer-1);font-size:10.5px;color:var(--dsw-alias-label-secondary);font-family:Menlo,Consolas,monospace}',
      '.el-kbd-row{display:flex;align-items:center;justify-content:center;gap:6px;flex-wrap:wrap;font-size:11.5px;color:var(--dsw-alias-label-secondary)}',
      /* 图标+文字按钮统一对齐（图标与文字基线不齐会显得很业余） */
      '.el-iconbtn{display:inline-flex;align-items:center;gap:6px}',
      '.el-iconbtn.on{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent)}',
      /* 评分按钮：颜色编码（重来红 / 困难橙 / 良好蓝 / 简单绿）+ 悬停抬升 */
      '.el-grade{display:flex;flex-direction:column;gap:3px;align-items:center;padding:12px 8px;border-radius:12px;transition:transform .14s ease,box-shadow .14s ease,border-color .14s ease,background .14s ease}',
      '.el-grade:hover:not(:disabled){transform:translateY(-2px);box-shadow:0 6px 16px rgba(16,24,40,.12)}',
      '.el-grade:active:not(:disabled){transform:translateY(0) scale(.985)}',
      '.el-grade-label{font-size:12.5px;font-weight:600}',
      '.el-grade.g0{border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--dsw-alias-border-l1));color:var(--dsw-alias-state-error-primary)}',
      '.el-grade.g0:hover:not(:disabled){background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent)}',
      '.el-grade.g1{border-color:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, var(--dsw-alias-border-l1));color:var(--dsw-alias-state-warn-primary)}',
      '.el-grade.g1:hover:not(:disabled){background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent)}',
      '.el-grade.g2{border-color:color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, var(--dsw-alias-border-l1));color:var(--dsw-alias-brand-primary)}',
      '.el-grade.g2:hover:not(:disabled){background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent)}',
      '.el-grade.g3{border-color:color-mix(in srgb, var(--dsw-alias-state-success-primary) 45%, var(--dsw-alias-border-l1));color:var(--dsw-alias-state-success-primary)}',
      '.el-grade.g3:hover:not(:disabled){background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent)}',
      '.el-word{font-size:34px;font-weight:700;letter-spacing:.01em;word-break:break-word;color:var(--dsw-alias-label-primary);line-height:1.25}',
      '.el-word.sentence{font-size:20px;line-height:1.65;text-align:left}',
      '.el-phon{color:var(--dsw-alias-label-secondary);font-size:13.5px;display:flex;gap:10px;align-items:center;justify-content:center;flex-wrap:wrap}',
      '.el-def{font-size:15.5px;line-height:1.75;color:var(--dsw-alias-label-primary);text-align:left}',
      '.el-def .p{color:var(--dsw-alias-brand-primary);font-weight:600;margin-right:6px;font-size:13px}',
      '.el-ex{font-size:13px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border-radius:8px;padding:8px 11px;line-height:1.65;text-align:left}',
      '.el-muted{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.65}',
      '.el-tiny{color:var(--dsw-alias-label-secondary);font-size:11px}',
      '.el-badge{display:inline-flex;align-items:center;font-size:10.5px;font-weight:600;border-radius:999px;padding:2px 8px;background:color-mix(in srgb, var(--dsw-alias-brand-primary) 15%, transparent);color:var(--dsw-alias-brand-primary);margin-right:5px;letter-spacing:.02em}',
      '.el-list{display:flex;flex-direction:column;gap:8px;max-height:52vh;overflow-y:auto}',
      '.el-item{border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:11px 13px;background:var(--dsw-alias-bg-layer-1);display:flex;flex-direction:column;gap:5px;box-shadow:0 1px 2px rgba(16,24,40,.04);transition:border-color .12s ease}',
      '.el-item:hover{border-color:color-mix(in srgb, var(--dsw-alias-brand-primary) 40%, var(--dsw-alias-border-l1))}',
      '.el-item .t{font-weight:600;font-size:14px;letter-spacing:.01em}',
      '.el-item .m{color:var(--dsw-alias-label-secondary);font-size:11px;display:flex;gap:8px;flex-wrap:wrap}',
      '.el-defs{display:flex;flex-direction:column;gap:3px}',
      '.el-tagedit{margin-top:4px}',
      '.el-btn.danger{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}',
      '.el-defrow{display:flex;gap:7px;align-items:baseline;font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-primary)}',
      '.el-pos{flex:none;font-size:10.5px;font-weight:600;color:var(--dsw-alias-brand-primary);background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);border-radius:4px;padding:0 5px}',
      '.el-exrow{font-size:11.5px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border-radius:7px;padding:5px 9px;line-height:1.6}',
      '.el-foot{display:flex;align-items:center;gap:8px;padding:9px 13px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.el-grades{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}',
      '.el-grades button{padding:12px 8px;display:flex;flex-direction:column;gap:3px;align-items:center;border-radius:12px}',
      '.el-heat{display:flex;gap:2px;flex-wrap:wrap}',
      '.el-heat i{width:10px;height:10px;border-radius:3px;background:var(--dsw-alias-bg-layer-2);display:block}',
      '.el-bar{display:flex;align-items:flex-end;gap:2px;height:64px}',
      '.el-bar i{flex:1;background:color-mix(in srgb, var(--dsw-alias-brand-primary) 70%, transparent);border-radius:3px 3px 0 0;min-height:2px}',
      '.el-code{font-family:Menlo,Consolas,monospace;font-size:11.5px;background:var(--dsw-alias-bg-layer-2);border-radius:6px;padding:5px 8px;word-break:break-all;color:var(--dsw-alias-label-primary)}',
      '.el-ok{color:var(--dsw-alias-state-success-primary)}',
      '.el-err{color:var(--dsw-alias-state-error-primary)}',
      '.el-warn{color:var(--dsw-alias-state-warn-primary)}',
      '.el-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-secondary);display:inline-block}',
      '.el-dot.on{background:var(--dsw-alias-state-success-primary);box-shadow:0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-success-primary) 22%, transparent)}',
      '.el-dot.off{background:var(--dsw-alias-state-error-primary);box-shadow:0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-error-primary) 22%, transparent)}',
      '.el-steps{display:flex;flex-direction:column;gap:7px;font-size:12.5px;line-height:1.65}',
      '.el-steps li{margin:0}',
      '.el-pre{font-family:Menlo,Consolas,monospace;font-size:11.5px;background:var(--dsw-alias-bg-layer-2);border-radius:8px;padding:9px 11px;white-space:pre-wrap;word-break:break-all;max-height:180px;overflow-y:auto;color:var(--dsw-alias-label-primary)}'
    ].join('')

    function injectStyles() {
      const id = 'english-learning-style'
      if (document.getElementById(id)) return
      const style = document.createElement('style')
      style.id = id
      style.textContent = CSS
      document.head.appendChild(style)
    }

    // ── 小工具 ───────────────────────────────────────────────────────────
    const pct = (v) => (v === null || v === undefined ? '—' : Math.round(v * 100) + '%')
    const fmtDay = (key) => (typeof key === 'string' ? key.slice(5) : '')
    const fmtDue = (due) => {
      if (!due) return '未安排'
      const diff = due - Date.now()
      if (diff <= 0) return '已到期'
      const mins = diff / 60000
      if (mins < 60) return Math.round(mins) + ' 分钟后'
      if (mins < 1440) return Math.round(mins / 60) + ' 小时后'
      return Math.round(mins / 1440) + ' 天后'
    }

    function Copyable({ label, value, mono }) {
      const [copied, setCopied] = useState(false)
      const [copyFailed, setCopyFailed] = useState(false)
      const codeRef = useRef(null)

      /**
       * 复制：navigator.clipboard → 传统 execCommand → 全选文本让用户手动复制。
       *
       * 早先只有第一条路且 `.catch(() => {})` 静默吞错 —— 一旦剪贴板不可用，
       * 用户看到的就是「点了没反应」（和 window.prompt 那类静默失效一模一样）。
       * 现在失败一定看得见，并且给出可照做的下一步。
       */
      const copy = async () => {
        const text = String(value || '')
        if (!text) return
        try {
          await navigator.clipboard.writeText(text)
          setCopied(true)
          setCopyFailed(false)
          setTimeout(() => setCopied(false), 1500)
          return
        } catch { /* 落到降级路径 */ }
        try {
          const area = document.createElement('textarea')
          area.value = text
          area.setAttribute('readonly', '')
          area.style.cssText = 'position:fixed;top:-1000px;opacity:0'
          document.body.appendChild(area)
          area.select()
          const ok = document.execCommand && document.execCommand('copy')
          document.body.removeChild(area)
          if (ok) {
            setCopied(true)
            setCopyFailed(false)
            setTimeout(() => setCopied(false), 1500)
            return
          }
          throw new Error('execCommand 返回 false')
        } catch { /* 两条路都不行 */ }
        // 都失败：选中文本并明确告知（用户可直接 Ctrl+C）
        setCopyFailed(true)
        try {
          const node = codeRef.current
          if (node && window.getSelection) {
            const range = document.createRange()
            range.selectNodeContents(node)
            const sel = window.getSelection()
            sel.removeAllRanges()
            sel.addRange(range)
          }
        } catch { /* 选中失败也无妨，提示已经给了 */ }
      }

      return e('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        label ? e('div', { className: 'el-tiny' }, label) : null,
        e('div', { className: 'el-row' },
          e('div', {
            className: 'el-code',
            ref: codeRef,
            style: { flex: 1, fontFamily: mono ? 'Menlo,Consolas,monospace' : 'inherit' }
          }, value || '—'),
          e('button', { className: 'el-btn', onClick: copy }, copied ? '✓ 已复制' : '复制')
        ),
        copyFailed
          ? e('div', { className: 'el-warn', style: { fontSize: '11px' } }, '剪贴板不可用 —— 已帮你选中，按 Ctrl+C 复制')
          : null
      )
    }

    // ── 抽卡页 ───────────────────────────────────────────────────────────
    const GRADE_LABEL = ['重来', '困难', '良好', '简单']
    const GRADE_KEY = ['1', '2', '3', '4']

    // ── 动画（Web Animations API，零依赖） ────────────────────────────────
    //
    // 为什么不用 GSAP 之类的动画库：本插件的原则是**零第三方运行时依赖**
    // （客户端连 react 都由宿主提供）。为了几个过渡效果内联一份动画库不划算，
    // 而 WAAPI 是浏览器原生能力：位移/缩放/淡入/交错入场都能做，
    // 还能自动尊重系统的「减少动态效果」设置。
    //
    // ⚠ 动画结束一定要 cancel()：留着 fill:'both' 会把 transform 钉死在终态，
    // 之后再写 CSS :hover 的 transform 就不生效了（按钮会「点着没反馈」）。
    const prefersReducedMotion = () => {
      try {
        return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
      } catch {
        return false
      }
    }

    function animate(el, keyframes, options) {
      if (!el || typeof el.animate !== 'function' || prefersReducedMotion()) return null
      try {
        const anim = el.animate(keyframes, Object.assign({ easing: 'cubic-bezier(.22,.9,.32,1)', fill: 'both' }, options || {}))
        anim.addEventListener('finish', () => { try { anim.cancel() } catch { /* 元素已卸载 */ } })
        return anim
      } catch {
        return null
      }
    }

    /** 卡片切换：按方向从侧面滑入（dir>0 = 向后翻）。 */
    const slideIn = (el, dir) => animate(el, [
      { opacity: 0, transform: 'translateX(' + (dir >= 0 ? 28 : -28) + 'px) scale(.994)' },
      { opacity: 1, transform: 'none' }
    ], { duration: 260 })

    /** 答案区展开：轻微上浮 + 淡入。 */
    const revealIn = (el) => animate(el, [
      { opacity: 0, transform: 'translateY(10px)' },
      { opacity: 1, transform: 'none' }
    ], { duration: 240 })

    /** 翻面手感：卡片做一次极轻的 3D 俯仰。 */
    const flipFeel = (el) => animate(el, [
      { transform: 'perspective(1000px) rotateX(0deg)' },
      { transform: 'perspective(1000px) rotateX(-5deg)' },
      { transform: 'perspective(1000px) rotateX(0deg)' }
    ], { duration: 320 })

    /** 评分按钮逐个小弹入（延迟错开，形成顺序感）。 */
    const popIn = (el, delay) => animate(el, [
      { opacity: 0, transform: 'translateY(10px) scale(.96)' },
      { opacity: 1, transform: 'none' }
    ], { duration: 240, delay: delay || 0 })

    /** 按下反馈（评分按钮在切换卡片前先给一次确认感）。 */
    const pressPulse = (el) => animate(el, [
      { transform: 'scale(1)' },
      { transform: 'scale(.955)' },
      { transform: 'scale(1)' }
    ], { duration: 190 })

    function StudyTab({ onStatsStale, settings, onToggleAutoSpeak }) {
      const [queue, setQueue] = useState(null)
      const autoSpeak = !!(settings && settings.autoSpeak)
      const [index, setIndex] = useState(0)
      const [revealed, setRevealed] = useState(false)
      const [error, setError] = useState('')
      const [session, setSession] = useState({ graded: 0, correct: 0, grades: [0, 0, 0, 0] })
      const [busy, setBusy] = useState(false)
      // 本轮评分历史：用于「上一张」回到已评分的卡 + 「撤销评分」恢复原 SRS
      const [history, setHistory] = useState([])
      const [note, setNote] = useState('')

      const cardRef = useRef(null)
      const answerRef = useRef(null)
      const gradesRef = useRef(null)
      const dirRef = useRef(1)

      const load = useCallback(async () => {
        setError('')
        try {
          const res = await api('/cards?due=1&limit=1000')
          const now = Date.now()
          const due = (res.cards || []).filter((c) => c.srs && c.srs.state !== 'new' && c.srs.due <= now)
          const all = await api('/cards?limit=1000')
          const fresh = (all.cards || []).filter((c) => c.srs && c.srs.state === 'new').sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).slice(0, 30)
          const dueList = due.map((c) => ({ card: c, reason: 'due' })).concat(fresh.map((c) => ({ card: c, reason: 'new' })))
          setQueue(dueList)
          setIndex(0)
          setRevealed(false)
          setHistory([])
          setNote('')
          // 自检信标：队列为空是最常见的「面板好像坏了」投诉，记一笔便于远程判断
          report('study-queue', { total: dueList.length, due: due.length, fresh: fresh.length })
        } catch (err) {
          setError(String(err.message || err))
        }
      }, [])

      useEffect(() => { load() }, [load])

      const current = queue && queue[index]

      const toggleAutoSpeak = useCallback(() => {
        if (onToggleAutoSpeak) onToggleAutoSpeak(!autoSpeak)
      }, [autoSpeak, onToggleAutoSpeak])

      // 换卡动画（方向由导航函数写入 dirRef）
      useEffect(() => {
        slideIn(cardRef.current, dirRef.current)
      }, [index, queue])

      // 翻面动画
      useEffect(() => {
        if (!revealed) return
        flipFeel(cardRef.current)
        revealIn(answerRef.current)
        const row = gradesRef.current
        if (row && row.children) {
          Array.prototype.slice.call(row.children).forEach((btn, i) => popIn(btn, i * 40))
        }
      }, [revealed])

      // 自动发音：换到新卡片时念出来（只在题面，翻面后不重复念）。
      // 依赖用**卡片 id** 而不是 queue 身份：撤销评分会重建 queue，用它当依赖
      // 会导致同一张卡被重复朗读一遍。
      const currentCardId = current && current.card ? current.card.id : ''
      useEffect(() => {
        // settings 为 null 表示偏好还没读回来 —— 此时不发音，避免「明明关了却还是念」
        if (!settings || !autoSpeak || revealed === true || !currentCardId) return
        speak(current && current.card, settings && settings.accent)
      }, [currentCardId, autoSpeak, settings])

      const grade = useCallback(async (value, buttonEl) => {
        if (!current || busy) return
        pressPulse(buttonEl)
        setBusy(true)
        try {
          const prevSrs = current.card.srs
          const next = nextSrs(prevSrs, value)
          await api('/card', { id: current.card.id, action: 'patch', patch: { srs: next } })
          // 队列里的 SRS 也要跟着更新，否则返回上一张时预览与撤销都会用到过期数据
          setQueue((q) => q.map((item, i) => (i === index ? Object.assign({}, item, { card: Object.assign({}, item.card, { srs: next }) }) : item)))
          setHistory((h) => h.concat([{ cardId: current.card.id, prevSrs, grade: value }]))
          setSession((prev) => {
            const grades = prev.grades.slice()
            grades[value] += 1
            return { graded: prev.graded + 1, correct: prev.correct + (value >= 2 ? 1 : 0), grades }
          })
          dirRef.current = 1
          setIndex((i) => i + 1)
          setRevealed(false)
          setNote('')
          if (onStatsStale) onStatsStale()
        } catch (err) {
          setError(String(err.message || err))
        } finally {
          setBusy(false)
        }
      }, [current, busy, index, onStatsStale])

      const canUndo = !!(current && history.length && history[history.length - 1].cardId === current.card.id)

      const undoGrade = useCallback(async () => {
        const last = history[history.length - 1]
        if (!current || !last || last.cardId !== current.card.id || busy) return
        setBusy(true)
        try {
          await api('/card', { id: current.card.id, action: 'patch', patch: { srs: last.prevSrs } })
          setQueue((q) => q.map((item, i) => (i === index ? Object.assign({}, item, { card: Object.assign({}, item.card, { srs: last.prevSrs }) }) : item)))
          setHistory((h) => h.slice(0, -1))
          setSession((prev) => {
            const grades = prev.grades.slice()
            grades[last.grade] = Math.max(0, grades[last.grade] - 1)
            return { graded: Math.max(0, prev.graded - 1), correct: Math.max(0, prev.correct - (last.grade >= 2 ? 1 : 0)), grades }
          })
          setNote('已撤销「' + GRADE_LABEL[last.grade] + '」评分，这张卡回到评分前的状态')
          if (onStatsStale) onStatsStale()
        } catch (err) {
          setError(String(err.message || err))
        } finally {
          setBusy(false)
        }
      }, [current, history, index, busy, onStatsStale])

      const goPrev = useCallback(() => {
        if (index <= 0) return
        dirRef.current = -1
        const target = queue[index - 1]
        setIndex((i) => i - 1)
        setNote('')
        // 回到本轮已评分的卡时直接把答案摊开（那张卡已经看过了）
        setRevealed(!!(target && history.some((h) => h.cardId === target.card.id)))
      }, [index, queue, history])

      const goNext = useCallback(() => {
        if (!queue || index >= queue.length - 1) return
        dirRef.current = 1
        setIndex((i) => i + 1)
        setRevealed(false)
        setNote('')
      }, [index, queue])

      useEffect(() => {
        const handler = (event) => {
          if (event.target && /INPUT|TEXTAREA|SELECT/.test(event.target.tagName || '')) return
          if (event.key === ' ' || event.key === 'Enter') {
            event.preventDefault()
            if (!revealed) setRevealed(true)
            return
          }
          if (event.key === 's' || event.key === 'S') speak(current && current.card, settings && settings.accent)
          if (event.key === 'ArrowLeft') { event.preventDefault(); goPrev(); return }
          if (event.key === 'ArrowRight') { event.preventDefault(); goNext(); return }
          if (event.key === 'Backspace' || event.key === 'u' || event.key === 'U') {
            if (canUndo) { event.preventDefault(); undoGrade() }
            return
          }
          const at = GRADE_KEY.indexOf(event.key)
          if (at >= 0 && revealed) grade(at)
        }
        document.addEventListener('keydown', handler)
        return () => document.removeEventListener('keydown', handler)
      }, [revealed, grade, current, goPrev, goNext, canUndo, undoGrade])

      if (error) return e('div', { className: 'el-body' }, e('div', { className: 'el-card el-err' }, '出错了：' + error))
      if (!queue) return e('div', { className: 'el-body' }, e('div', { className: 'el-muted' }, '正在取今日队列…'))

      if (!current) {
        const total = session.graded
        return e('div', { className: 'el-body' },
          e('div', { className: 'el-card', style: { textAlign: 'center', padding: '26px' } },
            e('div', { className: 'el-word', style: { fontSize: '22px' } }, total ? '本轮完成' : '今日没有待复习的卡'),
            e('div', { className: 'el-muted', style: { marginTop: '8px' } },
              total
                ? '共复习 ' + total + ' 次 · 正确率 ' + pct(session.correct / total) + ' · 评分分布 ' + GRADE_LABEL.map((l, i) => l + ' ' + session.grades[i]).join(' / ')
                : '去浏览器里划几个词收卡，或在「词汇库」页导入词表。'
            ),
            e('div', { className: 'el-row', style: { justifyContent: 'center', marginTop: '14px' } },
              e('button', { className: 'el-btn primary', onClick: () => { setSession({ graded: 0, correct: 0, grades: [0, 0, 0, 0] }); load() } }, '重新取队列'))
          )
        )
      }

      const card = current.card
      const total = queue.length
      const defs = (card.defs || []).map((d, i) => e('div', { className: 'el-def', key: i },
        d.pos ? e('span', { className: 'p' }, d.pos) : null,
        [d.zh, d.en].filter(Boolean).join('  ')
      ))

      return e('div', { className: 'el-body' },
        // 进度：贴页签下沿的细线。曾经复用了统计图表的 .el-bar（height:64px）导致
        // 渲染成一个巨大的空盒子，所以这里用独立的 .el-progress。
        e('div', { className: 'el-progress' },
          e('i', { style: { width: (total ? Math.round((index / total) * 100) : 0) + '%' } })
        ),
        e('div', { className: 'el-row el-statline' },
          e('span', {}, '进度 ' + (index + 1) + ' / ' + total),
          e('span', { className: 'el-badge' }, current.reason === 'new' ? '新卡' : '复习'),
          card.ai && card.ai.cloze ? e('span', { className: 'el-badge' }, '有完形') : null,
          e('span', { className: 'el-spacer' }),
          e('span', {}, '本轮 ' + session.graded + ' 次 · 正确率 ' + (session.graded ? pct(session.correct / session.graded) : '—')),
          // 自动发音开关（偏好存宿主，重启不丢）
          e('button', {
            className: 'el-btn el-iconbtn' + (autoSpeak ? ' on' : ''),
            style: { padding: '3px 9px', fontSize: '11.5px' },
            title: autoSpeak ? '显示卡片时自动发音：已开启（点击关闭）' : '显示卡片时自动发音：已关闭（点击开启）',
            onClick: toggleAutoSpeak
          }, e(Icon, { name: 'speaker', size: 12 }), autoSpeak ? '自动发音开' : '自动发音关')
        ),
        // 撤销提示条：只在当前这张卡刚被评分过时出现
        canUndo
          ? e('div', { className: 'el-row el-undobar' },
              e('span', { className: 'el-tiny' }, '这张卡已评分：'),
              e('button', { className: 'el-btn', disabled: busy, onClick: undoGrade }, e(Icon, { name: 'arrowLeft', size: 12 }), ' 撤销评分 (U)')
            )
          : null,
        e('div', { className: 'el-flip', ref: cardRef },
          e('div', { className: 'el-word' + (card.kind === 'sentence' ? ' sentence' : '') }, card.text),
          e('div', { className: 'el-phon' },
            card.phonetic && card.phonetic.us ? e('span', {}, '/' + String(card.phonetic.us).replace(/^\/|\/$/g, '') + '/') : null,
            e('button', { className: 'el-btn el-iconbtn', onClick: () => speak(card, settings && settings.accent) }, e(Icon, { name: 'speaker', size: 13 }), ' 发音 (S)'),
            e('span', { className: 'el-tiny' }, '下次 ' + fmtDue(card.srs && card.srs.due) + ' · 已练 ' + ((card.srs && card.srs.reps) || 0) + ' 次')
          ),
          revealed
            ? e('div', { className: 'el-answer', ref: answerRef },
                card.kind === 'sentence' && card.translation ? e('div', { className: 'el-def' }, card.translation) : null,
                defs.length ? defs : e('div', { className: 'el-muted' }, '还没有释义 —— 可在「设置与安装」页点「AI 补卡」让模型补全。'),
                (card.examples || []).slice(0, 2).map((ex, i) => e('div', { className: 'el-ex', key: i }, [ex.en, ex.zh].filter(Boolean).join(' — ')))
              )
            : e('div', { className: 'el-hint-ask' },
                e('div', { className: 'el-muted' }, '想好意思了吗？'),
                // 键位做成按键胶囊，比一串「按 空格 看答案，1–4 评分…」好读
                e('div', { className: 'el-kbd-row' },
                  e('span', { className: 'el-kbd' }, '空格'), e('span', {}, '看答案'),
                  e('span', { className: 'el-kbd' }, '1'), e('span', { className: 'el-kbd' }, '4'), e('span', {}, '评分'),
                  e('span', { className: 'el-kbd' }, '←'), e('span', { className: 'el-kbd' }, '→'), e('span', {}, '翻卡'),
                  e('span', { className: 'el-kbd' }, 'U'), e('span', {}, '撤销')
                )
              )
        ),
        revealed
          ? e('div', { className: 'el-grades', ref: gradesRef },
              GRADE_LABEL.map((label, value) => e('button', {
                key: value,
                className: 'el-btn el-grade g' + value,
                disabled: busy,
                onClick: (ev) => grade(value, ev.currentTarget)
              },
                e('span', { className: 'el-grade-label' }, label + ' (' + GRADE_KEY[value] + ')'),
                e('span', { className: 'el-tiny' }, previewOf(card.srs, value))
              ))
            )
          : e('div', { className: 'el-row el-navrow' },
              e('button', {
                className: 'el-btn el-iconbtn',
                disabled: index <= 0,
                title: '上一张（←）',
                onClick: goPrev
              }, e(Icon, { name: 'arrowLeft', size: 13 }), ' 上一张'),
              e('button', { className: 'el-btn primary', style: { flex: 1 }, onClick: () => setRevealed(true) }, '显示答案（空格）'),
              e('button', {
                className: 'el-btn el-iconbtn',
                disabled: index >= total - 1,
                title: '下一张（→，不评分）',
                onClick: goNext
              }, '跳过 ', e(Icon, { name: 'arrowRight', size: 13 }))
            ),
        note ? e('div', { className: 'el-tiny' }, note) : null
      )
    }

    // 与扩展 srs.js 同口径的宿主端简化实现（面板只用于预览文案与写回 srs）
    function nextSrs(srs, grade) {
      const DAY = 86400000
      const MIN = 60000
      const now = Date.now()
      const cur = Object.assign({ state: 'new', due: now, interval: 0, ease: 2.5, reps: 0, lapses: 0, step: 0, streak: 0 }, srs || {})
      const next = Object.assign({}, cur)
      next.reps = (cur.reps || 0) + 1
      next.lastGrade = grade
      next.lastReviewAt = now
      const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

      if (cur.state === 'new' || cur.state === 'learning' || cur.state === 'relearning') {
        const steps = cur.state === 'relearning' ? [10 * MIN] : [1 * MIN, 10 * MIN]
        const relearnInterval = cur.state === 'relearning' && (cur.interval || 0) >= DAY
        if (grade === 0) {
          next.state = cur.state === 'review' ? 'relearning' : 'learning'
          next.step = 0
          next.due = now + steps[0]
          next.interval = 0
        } else if (grade === 1) {
          next.state = cur.state === 'new' ? 'learning' : cur.state
          next.step = clamp(cur.step || 0, 0, steps.length - 1)
          next.due = now + steps[next.step]
          next.interval = relearnInterval ? cur.interval : 0
        } else {
          const skipped = grade === 3 ? steps.length : (cur.step || 0) + 1
          if (skipped >= steps.length) {
            next.state = 'review'
            next.step = 0
            next.streak = (cur.streak || 0) + 1
            if (relearnInterval) next.interval = cur.interval
            else if (grade === 3) { next.interval = 4 * DAY; next.ease = clamp((cur.ease || 2.5) + 0.15, 1.3, 2.8) }
            else next.interval = DAY
            next.due = now + next.interval
          } else {
            next.state = cur.state === 'relearning' ? 'relearning' : 'learning'
            next.step = skipped
            next.due = now + steps[skipped]
            next.interval = relearnInterval ? cur.interval : 0
          }
        }
        return next
      }

      if (grade === 0) {
        next.state = 'relearning'
        next.lapses = (cur.lapses || 0) + 1
        next.ease = clamp((cur.ease || 2.5) - 0.2, 1.3, 2.8)
        next.interval = Math.max(DAY, Math.round((cur.interval || DAY) * 0.5))
        next.due = now + 10 * MIN
        next.streak = 0
        return next
      }
      if (grade === 1) {
        next.ease = clamp((cur.ease || 2.5) - 0.15, 1.3, 2.8)
        next.interval = Math.max(DAY, Math.round((cur.interval || DAY) * 0.85))
        next.streak = 0
      } else if (grade === 2) {
        next.interval = Math.max(DAY, Math.round((cur.interval || DAY) * (cur.ease || 2.5)))
        next.streak = (cur.streak || 0) + 1
      } else {
        next.ease = clamp((cur.ease || 2.5) + 0.15, 1.3, 2.8)
        next.interval = Math.max(DAY, Math.round((cur.interval || DAY) * (cur.ease || 2.5) * 1.25))
        next.streak = (cur.streak || 0) + 1
      }
      next.state = 'review'
      next.step = 0
      next.due = now + next.interval
      return next
    }

    function previewOf(srs, grade) {
      const next = nextSrs(srs, grade)
      const diff = next.due - Date.now()
      if (diff < 60 * 60000) return Math.max(1, Math.round(diff / 60000)) + ' 分'
      if (diff < 86400000) return Math.round(diff / 3600000) + ' 时'
      const days = diff / 86400000
      return days < 30 ? Math.round(days) + ' 天' : (days / 30).toFixed(1) + ' 月'
    }

    /** 朗读。accent 来自用户偏好（'uk' → en-GB，默认 en-US）—— 设置页那个开关必须真的有用。 */
    function speak(card, accent) {
      if (!card) return
      try {
        const utter = new SpeechSynthesisUtterance(String(card.text))
        utter.lang = accent === 'uk' ? 'en-GB' : 'en-US'
        utter.rate = 0.95
        window.speechSynthesis.cancel()
        window.speechSynthesis.speak(utter)
      } catch { /* 浏览器不支持 */ }
    }

    // ── 词汇库页 ─────────────────────────────────────────────────────────
    function LibraryTab({ onChanged, settings }) {
      const [cards, setCards] = useState([])
      const [total, setTotal] = useState(0)
      const [query, setQuery] = useState('')
      const [state, setState] = useState('')
      const [loading, setLoading] = useState(false)
      const [note, setNote] = useState('')
      const [importText, setImportText] = useState('')
      const [tagEdit, setTagEdit] = useState(null) // { id, value } —— 卡片内联标签编辑器
      const [savingTag, setSavingTag] = useState(false)

      const load = useCallback(async () => {
        setLoading(true)
        try {
          const params = new URLSearchParams()
          if (query.trim()) params.set('query', query.trim())
          if (state) params.set('state', state)
          params.set('limit', '500')
          const res = await api('/cards?' + params.toString())
          setCards(res.cards || [])
          setTotal(res.total || 0)
        } catch (err) {
          setNote('加载失败：' + String(err.message || err))
        } finally {
          setLoading(false)
        }
      }, [query, state])

      useEffect(() => { load() }, [load])

      const remove = async (id) => {
        try {
          await api('/card', { id, action: 'delete' })
          setNote('已删除 ' + id + '（其余端下次同步会收到 tombstone）')
          load()
          if (onChanged) onChanged()
        } catch (err) {
          setNote('删除失败：' + String(err.message || err))
        }
      }

      // 标签编辑走**卡片内联编辑器**，不用 window.prompt。
      // Electron 渲染进程没有实现 prompt（点了等于点了空函数，表现为「按钮没反应」），
      // confirm 同样不可靠。所以本插件一律不使用任何原生对话框。
      const startTagEdit = (card) => {
        setTagEdit({ id: card.id, value: (card.tags || []).join(', ') })
        setNote('')
      }

      const saveTagEdit = async (card) => {
        const tags = String((tagEdit && tagEdit.value) || '')
          .split(/[,，;；\s]+/)
          .map((s) => s.trim())
          .filter(Boolean)
        const unique = Array.from(new Set(tags))
        setSavingTag(true)
        try {
          await api('/card', { id: card.id, action: 'patch', patch: { tags: unique } })
          setTagEdit(null)
          setNote(unique.length ? '标签已更新：' + unique.join(', ') : '已清空标签')
          load()
        } catch (err) {
          setNote('改标签失败：' + String(err.message || err))
        } finally {
          setSavingTag(false)
        }
      }

      const doImport = async () => {
        const words = importText.split(/[\s,，;；\n\r]+/).map((s) => s.trim()).filter(Boolean)
        if (!words.length) return
        try {
          const res = await api('/import', { words })
          setNote('导入完成：新建 ' + res.created + ' 张，现有总数 ' + res.total)
          setImportText('')
          load()
          if (onChanged) onChanged()
        } catch (err) {
          setNote('导入失败：' + String(err.message || err))
        }
      }

      const exportJson = async () => {
        const res = await api('/cards?limit=1000')
        const blob = new Blob([JSON.stringify(res.cards, null, 2)], { type: 'application/json' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = 'english-learning-cards-' + new Date().toISOString().slice(0, 10) + '.json'
        a.click()
        setTimeout(() => URL.revokeObjectURL(url), 4000)
      }

      const exportMarkdown = async () => {
        const res = await api('/cards?limit=1000')
        const lines = ['# 英语学习词汇库', '', '导出时间：' + new Date().toLocaleString('zh-CN'), '', '| 词 | 音标 | 释义 | 状态 | 下次 |', '| --- | --- | --- | --- | --- |']
        for (const card of res.cards) {
          lines.push(
            '| ' + card.text + ' | ' + ((card.phonetic && card.phonetic.us) || '') + ' | ' +
            ((card.defs || []).map((d) => (d.pos || '') + (d.zh || d.en || '')).join('；') || '') + ' | ' +
            ((card.srs && card.srs.state) || '') + ' | ' + fmtDue(card.srs && card.srs.due) + ' |'
          )
        }
        const blob = new Blob([lines.join('\n')], { type: 'text/markdown' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = 'english-learning-cards.md'
        a.click()
        setTimeout(() => URL.revokeObjectURL(url), 4000)
      }

      return e('div', { className: 'el-body' },
        e('div', { className: 'el-row' },
          e('input', {
            className: 'el-input',
            placeholder: '搜索单词 / 释义 / 标签…',
            value: query,
            onChange: (ev) => setQuery(ev.target.value)
          }),
          e('select', { className: 'el-input', style: { flex: 'none', width: '116px' }, value: state, onChange: (ev) => setState(ev.target.value) },
            e('option', { value: '' }, '全部状态'),
            e('option', { value: 'new' }, '新卡'),
            e('option', { value: 'learning' }, '学习中'),
            e('option', { value: 'review' }, '复习中'),
            e('option', { value: 'relearning' }, '重学')
          ),
          e('button', { className: 'el-btn', onClick: load, disabled: loading }, loading ? '加载中…' : '刷新')
        ),
        e('div', { className: 'el-row' },
          e('span', { className: 'el-tiny' }, '共 ' + total + ' 张（显示前 ' + cards.length + '）'),
          e('span', { className: 'el-spacer' }),
          e('button', { className: 'el-btn', onClick: exportJson }, '导出 JSON'),
          e('button', { className: 'el-btn', onClick: exportMarkdown }, '导出 Markdown')
        ),
        note ? e('div', { className: 'el-muted' }, note) : null,
        e('div', { className: 'el-list' },
          cards.length
            ? cards.map((card) => e('div', { className: 'el-item', key: card.id },
                e('div', { className: 'el-row' },
                  e('span', { className: 't' }, card.text),
                  card.phonetic && card.phonetic.us ? e('span', { className: 'el-tiny' }, '/' + card.phonetic.us + '/') : null,
                  (card.tags || []).map((tag) => e('span', { className: 'el-badge', key: tag }, tag)),
                  e('span', { className: 'el-spacer' }),
                  e('button', { className: 'el-btn', title: '发音', onClick: () => speak(card, settings && settings.accent) }, e(Icon, { name: 'speaker', size: 13 })),
                  e('button', { className: 'el-btn', title: '编辑标签', onClick: () => (tagEdit && tagEdit.id === card.id ? setTagEdit(null) : startTagEdit(card)) }, e(Icon, { name: 'tag', size: 13 })),
                  e('button', { className: 'el-btn', title: '删除', onClick: () => remove(card.id) }, e(Icon, { name: 'trash', size: 13 }))
                ),
                // 内联标签编辑器（点「标签」就地展开，回车即保存）
                tagEdit && tagEdit.id === card.id
                  ? e('div', { className: 'el-row el-tagedit' },
                      e('input', {
                        className: 'el-input',
                        autoFocus: true,
                        placeholder: '用逗号或空格分隔，例如 CET6 阅读 生词',
                        value: tagEdit.value,
                        onChange: (ev) => setTagEdit({ id: card.id, value: ev.target.value }),
                        onKeyDown: (ev) => {
                          if (ev.key === 'Enter') saveTagEdit(card)
                          if (ev.key === 'Escape') setTagEdit(null)
                        }
                      }),
                      e('button', { className: 'el-btn primary', disabled: savingTag, onClick: () => saveTagEdit(card) }, savingTag ? '保存中…' : '保存'),
                      e('button', { className: 'el-btn', onClick: () => setTagEdit(null) }, '取消')
                    )
                  : null,
                // 释义分开展示：pos 用 chip，中文为主、英文其次。
                // 早先全部 join('；') 平铺成一大段，多条义项挤成一坨没法读（wisdom 那种）。
                e('div', { className: 'el-defs' },
                  (card.defs && card.defs.length)
                    ? card.defs.slice(0, 3).map((d, i) => e('div', { className: 'el-defrow', key: i },
                        d.pos ? e('span', { className: 'el-pos' }, d.pos) : null,
                        e('span', { className: 'el-deftext' }, d.zh || d.en || '')
                      )).concat(
                        card.defs.length > 3
                          ? e('div', { className: 'el-tiny', key: 'more' }, '还有 ' + (card.defs.length - 3) + ' 条义项…')
                          : []
                      )
                    : e('div', { className: 'el-muted' }, '（无释义 —— 可在「设置与安装」点 AI 补卡）'),
                  (card.examples && card.examples.length)
                    ? e('div', { className: 'el-exrow' }, '例：' + (card.examples[0].en || '') + (card.examples[0].zh ? ' — ' + card.examples[0].zh : ''))
                    : null
                ),
                e('div', { className: 'm' },
                  e('span', {}, '状态 ' + ((card.srs && card.srs.state) || '—')),
                  e('span', {}, '下次 ' + fmtDue(card.srs && card.srs.due)),
                  e('span', {}, '已练 ' + ((card.srs && card.srs.reps) || 0)),
                  e('span', {}, '来源 ' + (card.source || '—')),
                  card.ai && card.ai.cloze ? e('span', { className: 'el-ok' }, 'AI 已补') : null
                )
              ))
            : e('div', { className: 'el-muted' }, '没有匹配的卡。')
        ),
        e('div', { className: 'el-card' },
          e('div', { className: 'el-muted', style: { marginBottom: '6px' } }, '批量导入单词（每行一个，或用逗号/空格分隔）'),
          e('textarea', {
            className: 'el-input',
            rows: 3,
            value: importText,
            onChange: (ev) => setImportText(ev.target.value),
            placeholder: 'serendipity\nresilient\nambiguous'
          }),
          e('div', { className: 'el-row', style: { marginTop: '8px' } },
            e('button', { className: 'el-btn primary', onClick: doImport }, '导入为卡'),
            e('span', { className: 'el-tiny' }, '导入的卡会随下次同步出现在浏览器里')
          )
        )
      )
    }

    // ── 统计页 ───────────────────────────────────────────────────────────
    function StatsTab({ version }) {
      const [stats, setStats] = useState(null)
      const [error, setError] = useState('')
      const [days, setDays] = useState(30)

      const load = useCallback(async () => {
        setError('')
        try {
          const res = await api('/stats?days=' + days)
          setStats(res.stats)
        } catch (err) {
          setError(String(err.message || err))
        }
      }, [days])

      useEffect(() => { load() }, [load, version])

      if (error) return e('div', { className: 'el-body' }, e('div', { className: 'el-card el-err' }, error))
      if (!stats) return e('div', { className: 'el-body' }, e('div', { className: 'el-muted' }, '统计加载中…'))

      const maxBar = Math.max(1, ...stats.series.map((s) => s.total))
      const maxHeat = Math.max(1, ...stats.heat.map((h) => h.count))

      const level = (count) => {
        if (!count) return 0
        const ratio = count / maxHeat
        if (ratio > 0.75) return 4
        if (ratio > 0.5) return 3
        if (ratio > 0.25) return 2
        return 1
      }
      const heatColor = (count) => {
        const lv = level(count)
        if (!lv) return 'var(--dsw-alias-bg-layer-2)'
        const alpha = [0, 25, 45, 70, 100][lv]
        return 'color-mix(in srgb, var(--dsw-alias-brand-primary) ' + alpha + '%, transparent)'
      }

      return e('div', { className: 'el-body' },
        e('div', { className: 'el-row' },
          e('div', { className: 'el-grid g4', style: { flex: 1 } },
            e('div', { className: 'el-stat' }, e('div', { className: 'k' }, '今日复习'), e('div', { className: 'v' }, stats.today.reviews)),
            e('div', { className: 'el-stat' }, e('div', { className: 'k' }, '今日新卡'), e('div', { className: 'v' }, stats.today.newCards)),
            e('div', { className: 'el-stat' }, e('div', { className: 'k' }, '连续天数'), e('div', { className: 'v' }, stats.streak, e('span', { className: 'u' }, '天'))),
            e('div', { className: 'el-stat' }, e('div', { className: 'k' }, '今日正确率'), e('div', { className: 'v' }, pct(stats.today.accuracy)))
          ),
          e('select', { className: 'el-input', style: { flex: 'none', width: '104px' }, value: days, onChange: (ev) => setDays(Number(ev.target.value)) },
            e('option', { value: 7 }, '近 7 天'),
            e('option', { value: 30 }, '近 30 天'),
            e('option', { value: 90 }, '近 90 天')
          )
        ),

        e('div', { className: 'el-grid g4' },
          e('div', { className: 'el-stat' }, e('div', { className: 'k' }, '待复习'), e('div', { className: 'v' }, stats.due.count, e('span', { className: 'u' }, '张'))),
          e('div', { className: 'el-stat' }, e('div', { className: 'k' }, '总卡数'), e('div', { className: 'v' }, stats.cards.total)),
          e('div', { className: 'el-stat' }, e('div', { className: 'k' }, '累计复习'), e('div', { className: 'v' }, stats.all.total)),
          e('div', { className: 'el-stat' }, e('div', { className: 'k' }, '累计用时'), e('div', { className: 'v' }, stats.all.minutes, e('span', { className: 'u' }, '分钟')))
        ),

        e('div', { className: 'el-card' },
          e('div', { className: 'el-row' }, e('strong', {}, '近 ' + days + ' 天复习量'), e('span', { className: 'el-spacer' }), e('span', { className: 'el-tiny' }, '区间复习 ' + stats.window.total + ' 次 · 正确率 ' + pct(stats.window.accuracy) + ' · ' + stats.window.minutes + ' 分钟')),
          e('div', { className: 'el-bar', style: { marginTop: '10px' } },
            stats.series.map((s) => e('i', {
              key: s.key,
              title: s.key + '：复习 ' + s.reviews + ' · 新卡 ' + s.newCards,
              style: { height: Math.max(3, Math.round((s.total / maxBar) * 64)) + 'px', opacity: s.total ? 1 : 0.35 }
            }))
          ),
          e('div', { className: 'el-row', style: { marginTop: '6px' } },
            e('span', { className: 'el-tiny' }, fmtDay(stats.series[0] && stats.series[0].key)),
            e('span', { className: 'el-spacer' }),
            e('span', { className: 'el-tiny' }, '今天')
          )
        ),

        e('div', { className: 'el-card' },
          e('div', { className: 'el-row' }, e('strong', {}, '学习热力图'), e('span', { className: 'el-spacer' }), e('span', { className: 'el-tiny' }, '活跃 ' + stats.activeDays + ' 天')),
          e('div', { style: { marginTop: '10px' } },
            e('div', { className: 'el-heat' },
              stats.heat.map((h) => e('i', { key: h.key, title: h.key + '：' + h.count + ' 次', style: { background: heatColor(h.count) } }))
            )
          )
        ),

        e('div', { className: 'el-card' },
          e('div', { className: 'el-row' }, e('strong', {}, '最需要复练的词'), e('span', { className: 'el-spacer' }), e('span', { className: 'el-tiny' }, '按失败次数') ),
          stats.weak.length
            ? e('div', { className: 'el-list', style: { marginTop: '8px' } },
                stats.weak.map((w) => e('div', { className: 'el-item', key: w.id },
                  e('div', { className: 'el-row' },
                    e('span', { className: 't' }, w.text),
                    e('span', { className: 'el-spacer' }),
                    e('span', { className: 'el-tiny el-warn' }, '失败 ' + w.lapses + ' / ' + w.total + '（' + pct(w.ratio) + '）')
                  ),
                  e('div', { className: 'z' }, w.zh || '')
                ))
              )
            : e('div', { className: 'el-muted', style: { marginTop: '6px' } }, '暂无失败记录，保持住')
        ),

        e('div', { className: 'el-grid g4' },
          e('div', { className: 'el-stat' }, e('div', { className: 'k' }, '新卡'), e('div', { className: 'v' }, stats.states.new)),
          e('div', { className: 'el-stat' }, e('div', { className: 'k' }, '学习中'), e('div', { className: 'v' }, stats.states.learning + stats.states.relearning)),
          e('div', { className: 'el-stat' }, e('div', { className: 'k' }, '复习中'), e('div', { className: 'v' }, stats.states.review)),
          e('div', { className: 'el-stat' }, e('div', { className: 'k' }, '累计新学'), e('div', { className: 'v' }, stats.all.newCards))
        )
      )
    }

    // ── 设置 / 安装页 ────────────────────────────────────────────────────
    function SettingsTab({ token, tokenError, onTokenChange, onRetryToken, confirmRotate, rotating, onCancelRotate, settings, onUpdateSettings, settingsNote }) {
      const [info, setInfo] = useState(null)
      const [health, setHealth] = useState(null)
      const [weakIds, setWeakIds] = useState([])
      const [note, setNote] = useState('')
      const [busy, setBusy] = useState('')
      const [enrichJob, setEnrichJob] = useState(null)
      const autoSpeak = !!(settings && settings.autoSpeak)

      const load = useCallback(async () => {
        try {
          const [installInfo, healthRes, statsRes] = await Promise.all([
            api('/install-info'),
            api('/health'),
            api('/stats?days=30')
          ])
          setInfo(installInfo)
          setHealth(healthRes)
          setWeakIds((statsRes.stats && statsRes.stats.weak ? statsRes.stats.weak : []).map((w) => w.id).slice(0, 20))
        } catch (err) {
          setNote('读取安装信息失败：' + String(err.message || err))
        }
      }, [])

      useEffect(() => { load() }, [load])

      const runEnrich = async (ids) => {
        setBusy('enrich')
        setNote('')
        try {
          const res = await api('/enrich', ids ? { ids } : { limit: 20 })
          if (!res.jobId) {
            setNote(res.message || '没有需要补卡的词')
            setBusy('')
            return
          }
          setEnrichJob(res)
          const poll = async () => {
            const status = await api('/enrich?jobId=' + encodeURIComponent(res.jobId))
            setEnrichJob(Object.assign({}, res, status.job))
            if (status.job.status === 'running') setTimeout(poll, 900)
            else {
              setBusy('')
              setNote(status.job.status === 'done' ? '补卡完成 ' + status.job.done + ' 张' : '补卡失败：' + status.job.error)
              load()
            }
          }
          setTimeout(poll, 900)
        } catch (err) {
          setBusy('')
          setNote('补卡启动失败：' + String(err.message || err) + '（通常是模型不可用）')
        }
      }

      const genInstaller = async () => {
        setBusy('installer')
        try {
          const res = await api('/installer.ps1')
          setNote('已生成安装参数：' + res.params + '\n运行脚本：' + res.script)
        } catch (err) {
          setNote('生成失败：' + String(err.message || err))
        } finally {
          setBusy('')
        }
      }

      const maintenance = async () => {
        setBusy('maint')
        try {
          const res = await api('/maintenance')
          setNote('清理完成：移除 ' + res.removed + ' 条过期回收站记录')
        } catch (err) {
          setNote('清理失败：' + String(err.message || err))
        } finally {
          setBusy('')
        }
      }

      return e('div', { className: 'el-body' },
        // 播放偏好：与抽卡页共用同一份状态（Panel 持有），两处切换都会同步
        e('div', { className: 'el-card' },
          e('strong', {}, '⓪ 播放偏好'),
          e('div', { className: 'el-row', style: { marginTop: '8px' } },
            e('button', {
              className: 'el-btn el-iconbtn' + (autoSpeak ? ' on' : ''),
              onClick: () => onUpdateSettings && onUpdateSettings({ autoSpeak: !autoSpeak })
            },
              e(Icon, { name: 'speaker', size: 13 }),
              autoSpeak ? ' 显示卡片时自动发音：开' : ' 显示卡片时自动发音：关'
            ),
            e('button', {
              className: 'el-btn',
              onClick: () => onUpdateSettings && onUpdateSettings({ accent: (settings && settings.accent) === 'uk' ? 'us' : 'uk' })
            }, '口音：' + ((settings && settings.accent) === 'uk' ? '英音' : '美音'))
          ),
          e('div', { className: 'el-tiny', style: { marginTop: '6px' } },
            '偏好保存在宿主（data/settings.json），重启后仍然生效。'),
          settingsNote ? e('div', { className: 'el-tiny', style: { marginTop: '4px' } }, settingsNote) : null
        ),
        e('div', { className: 'el-card' },
          e('strong', {}, '① 配对令牌'),
          e('div', { className: 'el-muted', style: { margin: '6px 0' } },
            '把这个令牌粘贴到扩展的「设置 → 1. 连接 DeepSeek Harness」，然后点「保存并测试」。令牌只用于本机 127.0.0.1，不会外发。'),
          tokenError
            ? e('div', { style: { margin: '6px 0' } },
                e('div', { className: 'el-err', style: { fontSize: '12.5px' } }, '⚠ 面板读不到令牌：' + tokenError),
                e('div', { className: 'el-muted', style: { marginTop: '4px' } },
                  '这通常是宿主插件的 Origin 白名单太严。可直接从文件复制：',
                  e('div', { className: 'el-code', style: { marginTop: '4px' } }, (health && health.dataRoot ? health.dataRoot : '<数据目录>') + '\\config.json'),
                  e('button', { className: 'el-btn', style: { marginTop: '6px' }, onClick: onRetryToken }, '重试读取')
                )
              )
            : e(Copyable, { label: '令牌（X-EL-Token，共 64 位）', value: token, mono: true }),
          e('div', { style: { height: '6px' } }),
          e(Copyable, {
            label: '宿主地址（填进扩展的「DSH 地址」）',
            value: (function () {
              // 用 location.origin 而不是拼端口：GUI 的协议/端口可能不是 http+19387
              try {
                if (location && location.origin && /^https?:/.test(location.origin)) return location.origin
              } catch { /* 忽略 */ }
              return 'http://127.0.0.1:19387'
            })(),
            mono: true
          }),
          e('div', { className: 'el-row', style: { marginTop: '8px' } },
            confirmRotate
              ? e('span', { className: 'el-warn', style: { fontSize: '12.5px' } }, '确认轮换？旧令牌立刻失效，扩展需要重新粘贴')
              : null,
            e('button', {
              className: 'el-btn' + (confirmRotate ? ' danger' : ''),
              disabled: rotating,
              onClick: onTokenChange
            }, rotating ? '轮换中…' : confirmRotate ? '确认轮换' : '令牌轮换（旧令牌立即失效）'),
            confirmRotate
              ? e('button', { className: 'el-btn', disabled: rotating, onClick: onCancelRotate }, '取消')
              : e('span', { className: 'el-tiny' }, '轮换后需要在扩展里重新粘贴')
          )
        ),

        e('div', { className: 'el-card' },
          e('strong', {}, '② 安装 / 更新 Chrome 扩展'),
          e('div', { className: 'el-muted', style: { margin: '6px 0' } },
            info && info.extensionId ? '扩展 ID：' + info.extensionId : '扩展尚未构建（先运行 tools/build-extension.mjs）'),
          info
            ? e('ol', { className: 'el-steps', style: { paddingLeft: '18px', margin: '6px 0' } },
                info.steps.map((step, i) => e('li', { key: i }, step))
              )
            : null,
          info ? e('div', { className: 'el-grid g2', style: { marginTop: '6px' } },
            e(Copyable, { label: 'Chrome 加载目录（加载已解压）', value: info.dirs.dist, mono: true }),
            e(Copyable, { label: '项目根目录', value: info.dirs.tools.replace(/[\\/]tools$/, ''), mono: true })
          ) : null,
          info ? e('div', { className: 'el-grid g2', style: { marginTop: '8px' } },
            e(Copyable, { label: '扩展包 zip（手动分发用）', value: info.dirs.extension + '\\dist\\english-learning.zip', mono: true }),
            e(Copyable, { label: 'CRX3（策略安装用）', value: info.dirs.extension + '\\dist\\english-learning.crx3', mono: true })
          ) : null,
          e('div', { className: 'el-row', style: { marginTop: '10px' } },
            e('button', { className: 'el-btn', disabled: busy === 'installer', onClick: genInstaller }, busy === 'installer' ? '生成中…' : '生成策略安装参数'),
            e('span', { className: 'el-tiny' }, '策略安装受 Chrome 137+ 限制：脚本会先校验，不满足时打印「加载已解压」引导。')
          ),
          info && info.browsers && info.browsers.length
            ? e('div', { style: { marginTop: '8px' } },
                info.browsers.map((b) => e('div', { className: 'el-tiny', key: b.id },
                  '• ' + b.label + (b.version ? ' v' + b.version : '') + ' — ' + b.path
                ))
              )
            : null
        ),

        e('div', { className: 'el-card' },
          e('strong', {}, '③ AI 补卡'),
          e('div', { className: 'el-muted', style: { margin: '6px 0' } },
            '用宿主模型给新词补中文释义、例句、完形填空与选择题干扰项。每张卡会消耗一次模型调用。'),
          e('div', { className: 'el-row' },
            e('button', { className: 'el-btn primary', disabled: busy === 'enrich', onClick: () => runEnrich(null) }, busy === 'enrich' ? '补卡中…' : '补最近 20 张新卡'),
            e('button', {
              className: 'el-btn',
              disabled: busy === 'enrich' || !weakIds.length,
              onClick: () => runEnrich(weakIds)
            }, weakIds.length ? '补最薄弱的 ' + weakIds.length + ' 个词' : '补薄弱词（暂无）')
          ),
          enrichJob
            ? e('div', { className: 'el-muted', style: { marginTop: '6px' } },
                '进度 ' + (enrichJob.done || 0) + ' / ' + (enrichJob.total || 0) + '（' + (enrichJob.status || '') + '）')
            : null
        ),

        e('div', { className: 'el-card' },
          e('strong', {}, '④ 数据与维护'),
          e('div', { className: 'el-muted', style: { margin: '6px 0' } },
            '数据目录：' + ((health && health.dataRoot) || '—')),
          e('div', { className: 'el-row' },
            e('button', { className: 'el-btn', disabled: busy === 'maint', onClick: maintenance }, busy === 'maint' ? '清理中…' : '清理 30 天前回收站'),
            e('span', { className: 'el-tiny' }, '卡库 ' + ((health && health.cards) || 0) + ' 张 · 同步序号 ' + ((health && health.seq) || 0))
          )
        ),

        note ? e('div', { className: 'el-pre' }, note) : null
      )
    }

    // ── 根组件 ───────────────────────────────────────────────────────────
    /**
     * 渲染错误边界：面板渲染失败时把错误画出来，而不是留一片空白。
     *
     * 为什么必须有：主面板是「点侧栏图标才渲染」的懒路径，一旦这里抛异常，
     * 用户看到的就是一片空白 + 应用水印，完全无从判断是没挂载、还是渲染炸了。
     * 早先只有会话页签入口时不容易暴露，做成全局入口后这条路变成主路径了。
     */
    class PanelBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error, info) {
        try {
          console.error('[english-learning] 面板渲染失败', error, info)
        } catch { /* 控制台不可用时忽略 */ }
        report('panel-render-error', {
          message: String((error && error.message) || error),
          stack: String((error && error.stack) || '').slice(0, 1200)
        })
      }

      render() {
        const err = this.state.error
        if (!err) return this.props.children
        return e('div', { className: 'el-root' },
          e('div', { className: 'el-head' },
            e('span', { className: 'el-title' }, '英语学习 · 渲染异常')
          ),
          e('div', { className: 'el-body' },
            e('div', { className: 'el-card' },
              e('div', { className: 'el-err', style: { fontSize: '12.5px', marginBottom: '8px' } }, String((err && err.message) || err)),
              e('pre', { className: 'el-pre' }, String((err && err.stack) || '（没有堆栈）')),
              e('div', { className: 'el-muted', style: { marginTop: '8px' } },
                '这是本插件自身的渲染异常（不是 DSH 的问题）。把上面这段发给我就能定位。')
            )
          )
        )
      }
    }

    /** 侧栏全局入口的图标（sidebar 自己画按钮，这里只给图形 + 选中态配色）。 */
    function PanelIcon({ size = 18, active }) {
      // 图标被渲染 = 侧栏认领了这个入口（与主面板是否渲染是两件事，所以分开上报）
      useEffect(() => {
        report('sidebar-icon-rendered', { size, active: !!active })
      }, [])
      return e('span', {
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: active ? 'var(--dsw-alias-brand-primary)' : 'inherit'
        }
      }, e(Icon, { name: 'book', size, style: { verticalAlign: '0' } }))
    }

    function Panel({ view, ctx }) {
      const [tab, setTab] = useState('study')
      const [token, setToken] = useState(tokenCache)
      const [tokenError, setTokenError] = useState('')
      const [statsVersion, setStatsVersion] = useState(0)
      // 用户偏好（宿主持久化）。⚠ 初值 null 而不是 { autoSpeak: true }：
      // 偏好没读回来之前若假定「开着」，关掉了自动发音的用户每次开面板还是会被念第一张卡。
      const [settings, setSettings] = useState(null)
      const [settingsNote, setSettingsNote] = useState('')

      useEffect(() => {
        let alive = true
        api('/settings')
          .then((res) => { if (alive && res && res.settings) setSettings(res.settings) })
          .catch(() => {
            // 宿主还没有这个路由（插件没重启）→ 用本地兜底，别让开关点不动
            if (alive) setSettings(Object.assign({ autoSpeak: true, accent: 'us' }, readLocalSettings()))
          })
        return () => { alive = false }
      }, [])

      /** 乐观更新 + 失败回滚 + 本地兜底：点下去立刻有反馈，绝不留下假状态。 */
      const updateSettings = useCallback(async (patch) => {
        const before = settings
        setSettings((s) => Object.assign({}, s || {}, patch))
        setSettingsNote('')
        try {
          const res = await api('/settings', { settings: patch })
          if (res && res.settings) {
            setSettings(res.settings)
          } else {
            setSettings((s) => Object.assign({}, s, writeLocalSettings(patch)))
          }
        } catch (err) {
          // 宿主不可用（例如插件未重启）→ 本地生效，并如实说明，而不是报「保存失败」
          const local = writeLocalSettings(patch)
          setSettings((s) => Object.assign({}, s || before || {}, local))
          setSettingsNote('宿主暂存不可用，已存在浏览器本地（重启 DSH 后会写入宿主）')
          void err
          return
        }
        if (patch.autoSpeak !== undefined) {
          setSettingsNote(patch.autoSpeak ? '已开启：显示卡片时自动发音' : '已关闭自动发音')
        }
      }, [settings])
      // 令牌轮换的两步确认（不用 window.confirm —— Electron 里不保证实现）
      const [confirmRotate, setConfirmRotate] = useState(false)
      const [rotating, setRotating] = useState(false)
      const [health, setHealth] = useState(null)

      const refreshToken = useCallback(async (force = false) => {
        try {
          const value = await loadToken(force)
          setToken(value || '')
          setTokenError('')
          return value
        } catch (err) {
          setTokenError(String((err && err.message) || err))
          return ''
        }
      }, [])

      useEffect(() => {
        // 挂载信标：这条出现 = 外壳确实渲染了我的单元格（空白问题就只在样式/高度上）
        report('panel-mounted', { view: view || 'tab' })
        refreshToken()
        fetch(API + '/health', { cache: 'no-store' })
          .then((r) => (r.ok ? r.json() : {}))
          .then(setHealth)
          .catch(() => {})
      }, [refreshToken])

      // 轮换令牌：用**两步确认**代替 window.confirm。
      // 理由同标签编辑 —— Electron 渲染进程不保证实现原生对话框，
      // 而且这个动作不可逆（旧令牌立刻失效），必须有一个一定看得见、一定点得到的确认。
      const rotateToken = async () => {
        if (!confirmRotate) {
          setConfirmRotate(true)
          return
        }
        setConfirmRotate(false)
        setRotating(true)
        try {
          const res = await fetch(API + '/token?rotate=1', { cache: 'no-store' })
          const json = await res.json().catch(() => ({}))
          if (res.ok && json.token) {
            tokenCache = String(json.token)
            tokenPromise = Promise.resolve(tokenCache)
            setToken(tokenCache)
            setTokenError('')
          } else {
            setTokenError((json && json.error) || 'HTTP ' + res.status)
          }
        } catch (err) {
          setTokenError(String((err && err.message) || err))
        } finally {
          setRotating(false)
        }
      }

      const tabs = [
        ['study', e('span', { className: 'el-tabinner' }, e(Icon, { name: 'cards', size: 13 }), ' 抽卡')],
        ['library', e('span', { className: 'el-tabinner' }, e(Icon, { name: 'library', size: 13 }), ' 词汇库')],
        ['stats', e('span', { className: 'el-tabinner' }, e(Icon, { name: 'chart', size: 13 }), ' 统计')],
        ['settings', e('span', { className: 'el-tabinner' }, e(Icon, { name: 'gear', size: 13 }), ' 设置与安装')]
      ]

      // 已挂载的页签（首次访问才加入，之后常驻，切换不再重建/重新取数）
      const [visibleTabs, setVisibleTabs] = useState(['study'])
      const openTab = useCallback((id) => {
        setTab(id)
        setVisibleTabs((prev) => (prev.includes(id) ? prev : prev.concat(id)))
      }, [])

      // 四个页签的元素只在这里构造一次；未访问的页签不会进入渲染树，所以不会取数
      const panes = {
        study: e(StudyTab, {
          onStatsStale: () => setStatsVersion((v) => v + 1),
          settings,
          onToggleAutoSpeak: (next) => updateSettings({ autoSpeak: next })
        }),
        library: e(LibraryTab, { onChanged: () => setStatsVersion((v) => v + 1), settings }),
        stats: e(StatsTab, { version: statsVersion }),
        settings: e(SettingsTab, {
          token,
          tokenError,
          onTokenChange: rotateToken,
          onRetryToken: () => refreshToken(true),
          confirmRotate,
          rotating,
          onCancelRotate: () => setConfirmRotate(false),
          settings,
          onUpdateSettings: updateSettings,
          settingsNote
        })
      }

      return e('div', {
        className: 'el-root' + (view === 'page' ? ' el-root-page' : ''),
        // 不依赖父容器给出确定高度：主面板是独立整页，父级高度不明确时整片不可见
        style: view === 'page' ? { height: '100%', minHeight: '100%' } : undefined
      },
        e('div', { className: 'el-head' },
          e('span', { className: 'el-title' },
            e('span', { className: 'el-logo' }, e(Icon, { name: 'book', size: 14, style: { verticalAlign: '0' } })),
            ' 英语学习'),
          e('span', { className: 'el-badge' }, token ? '令牌就绪' : tokenError ? '令牌异常' : '读取令牌…'),
          e('span', { className: 'el-spacer' }),
          // 上下文切换：在会话页签里给「在侧栏打开」，在独立主面板里给「返回对话」
          (view === 'tab' && ctx && ctx.layout)
            ? e('button', {
                className: 'el-btn',
                title: '在侧栏以独立面板打开',
                style: { display: 'inline-flex', alignItems: 'center', gap: '5px' },
                onClick: () => ctx.layout.selectPanel('dsh-wordloop')
              }, e(Icon, { name: 'external', size: 12 }), ' 独立面板')
            : null,
          (view === 'page' && ctx && ctx.layout)
            ? e('button', {
                className: 'el-btn',
                title: '返回对话',
                style: { display: 'inline-flex', alignItems: 'center', gap: '5px' },
                onClick: () => ctx.layout.selectPanel('conversation')
              }, e(Icon, { name: 'arrowLeft', size: 12 }), ' 返回对话')
            : null,
          e('span', { className: 'el-tiny' },
            e('span', { className: 'el-dot ' + (health && health.ok ? 'on' : 'off') }),
            ' 宿主 ' + (health && health.ok ? 'v' + health.version : '未就绪') +
            (health && health.cards !== undefined ? ' · ' + health.cards + ' 张卡' : '')
          )
        ),
        e('div', { className: 'el-tabs' },
          tabs.map(([id, label]) => e('button', {
            key: id,
            className: 'el-tab' + (tab === id ? ' on' : ''),
            onClick: () => openTab(id)
          }, label))
        ),
        // 页签容器：**首次访问才挂载，之后一直留着**（用 CSS 显隐切换）。
        // 这样切换页签是零请求、零 loading 闪烁；同时首屏只发起当前页签的请求，
        // 不会被另外三个拖慢。早先是「切一次挂一次」，每次都要重新取数再等一遍。
        e('div', { className: 'el-panes' },
          visibleTabs.map((id) => e('div', {
            key: id,
            className: 'el-pane' + (tab === id ? ' on' : ''),
            'data-pane': id
          }, panes[id]))
        )
      )
    }

    // ── 客户端模块契约 ───────────────────────────────────────────────────
    const name = 'dsh-wordloop'
    // layout 必须显式声明：Cordis 的 ctx 是依赖代理，**读取未 inject 的服务属性会抛异常**
    // （不是返回 undefined）。少声明它会让面板一挂载就炸成空白页 ——
    // 错误边界抓到的正是 `cannot get property "layout" without inject`。
    const inject = ['slots', 'layout']
    function apply(ctx) {
      injectStyles()
      // ── 三个入口 ────────────────────────────────────────────────────────
      //
      // 1) sidebar.panellist + main[key]：**全局入口**，新会话（无 Session）也在。
      //    侧栏图标由 sidebar 自己绘制，点击后它把主列切到同名 key —— 这是官方
      //    设计的配对机制（「每个 list id 对应同名 main 面板」），比自己在别的槽位
      //    造按钮、再想办法切主列可靠得多。
      // 2) conversation.view：会话内的页签，聊天时顺手看词卡。
      //
      // 早先只有 2)，而 conversation.view 的页签环在没有 Session 时不渲染，
      // 于是「打开新会话就看不到英语学习」。
      const register = (slot, render) => {
        ctx.slots.inject(slot.name, () => {
          const off = ctx.slots.register(slot, render)
          if (typeof off === 'function') return off
        })
      }
      register(
        { name: 'sidebar.panellist', id: 'dsh-wordloop', order: 30, label: '英语学习' },
        (props) => e(PanelIcon, props)
      )
      register({ name: 'main', key: 'dsh-wordloop' }, () => e(PanelBoundary, null, e(Panel, { view: 'page', ctx })))

      ctx.slots.inject('conversation.view', () => {
        const off = ctx.slots.register(
          { name: 'conversation.view', id: 'dsh-wordloop', order: 30, label: '英语学习' },
          () => e(PanelBoundary, null, e(Panel, { view: 'tab', ctx }))
        )
        if (typeof off === 'function') return off
      })
    }
    // 测试钩子：DSH 客户端加载器只读 name/inject/apply，多带的字段没有副作用，
    // 但让契约测试能直接验证「缓存是否真的省掉了请求」这类行为（纯白盒测不到）。
    const __test = {
      api,
      getCacheSize: () => getCache.size,
      invalidateGetCache,
      getTtlMs: () => GET_TTL_MS,
      // 生产 CSS 原文：tools/panel-preview.mjs 拿它渲染预览，保证「预览 == 线上」零漂移
      css: CSS,
      iconPaths: ICON_PATHS
    }
    return { name, inject, apply, __test }
  }
})
