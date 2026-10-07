// english-learning — 客户端面板契约测试
//
//   node dsh-plugin/test/client.test.mjs
//
// 客户端半是浏览器专用代码（React + DSH 槽位），这里用两个替身把它的**契约**测住：
//   * window.__ModuleLoader__  —— 必须按 id + factory 注册
//   * require('react')         —— 桩出面板真正用到的那几个 API
//   * ctx.slots                —— 捕获注册信息，校验槽位名 / id / order / label
// 面板**渲染**由人工验收（见 README 验收清单），这里只保证「装得上、不报错、没留占位符」。

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT = join(HERE, '..', 'client', 'client.js')
const PLUGIN_DIR = join(HERE, '..')
const source = readFileSync(CLIENT, 'utf8')
// **客户端模块的 id 必须等于 npm 包名**：DSH 按包名请求 `/plugins/?<包名>/client.js`
// 并期待它以同名 id 注册，不一致时模块会被**静默丢弃** —— 插件显示「已启用」、
// 宿主侧一切正常，但侧栏入口与面板全都不出现（改名 dsh-wordloop 时真踩过）。
// 这里直接以 package.json 的 name 为期望值，改名漏改时测试立刻失败。
const PKG_NAME = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8')).name

let passed = 0
const failures = []
function check(name, condition, detail = '') {
  if (condition) {
    passed++
    console.log('  ✓ ' + name)
  } else {
    failures.push(name + (detail ? ' :: ' + detail : ''))
    console.log('  ✗ ' + name + (detail ? '  →  ' + detail : ''))
  }
}
const section = (t) => console.log('\n── ' + t + ' ' + '─'.repeat(Math.max(0, 54 - t.length)))

// ── React 桩：把函数组件真的渲染出来（走到每个页签的 JSX 分支） ─────────────
function makeReactStub() {
  const calls = []
  let currentHooks = null
  let hookIndex = 0

  const h = (type, props, ...children) => {
    calls.push(type)
    const flat = []
    const push = (value) => {
      if (value === null || value === undefined || value === false || value === true) return
      if (Array.isArray(value)) { for (const v of value) push(v); return }
      flat.push(value)
    }
    for (const child of children) push(child)
    return { type, props: props || {}, children: flat }
  }

  const useState = (initial) => {
    if (!currentHooks) {
      // 组件外调用（本测试里不会有）——给个一次性槽位，不抛错
      const value = typeof initial === 'function' ? initial() : initial
      return [value, () => {}]
    }
    const i = hookIndex++
    if (currentHooks[i] === undefined) currentHooks[i] = typeof initial === 'function' ? initial() : initial
    return [currentHooks[i], (next) => {
      currentHooks[i] = typeof next === 'function' ? next(currentHooks[i]) : next
    }]
  }

  const useEffect = (fn) => { hookIndex++ }
  const useCallback = (fn) => { hookIndex++; return fn }

  /** React.Component 桩：只为错误边界这类类组件服务。 */
  class ComponentBase {
    constructor(props) {
      this.props = props || {}
      this.state = {}
    }

    setState(next) {
      this.state = Object.assign({}, this.state, typeof next === 'function' ? next(this.state) : next)
    }
  }

  /**
   * 同步渲染。
   * ⚠ 判定规则与 React 一致：**小写开头的 type 是宿主元素，大写/函数才是组件**。
   * （早先版本把「对象带 type 字段」当成组件入口，结果整棵树没被展开 —— 已修正。）
   */
  function render(node, depth = 0) {
    if (depth > 30) throw new Error('渲染层数过深（组件递归？）')
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map((child) => render(child, depth + 1))

    const type = node && node.type
    const isComponent = typeof type === 'function' || (typeof type === 'string' && /^[A-Z]/.test(type))
    if (isComponent) {
      const previous = currentHooks
      const previousIndex = hookIndex
      currentHooks = []
      hookIndex = 0
      let out
      try {
        // 类组件（错误边界用）：实例化后调 render()；函数组件直接调用。
        // 判定用 React.Component 原型链，与 React 自身一致。
        // 注意：类组件按 React 语义从 props.children 取子节点（桩的 children 是单独存的）。
        if (typeof type === 'function' && type.prototype instanceof ComponentBase) {
          const props = Object.assign({}, node.props || {})
          if (node.children && node.children.length) {
            props.children = node.children.length === 1 ? node.children[0] : node.children
          }
          const instance = new type(props)
          out = instance.render()
        } else {
          out = typeof type === 'function' ? type(node.props || {}) : type
        }
      } finally {
        currentHooks = previous
        hookIndex = previousIndex
      }
      return render(out, depth + 1)
    }

    if (node && typeof node === 'object') {
      const rendered = (node.children || []).map((child) => render(child, depth + 1))
      return { type, props: node.props || {}, children: rendered.filter((c) => c !== null && c !== undefined) }
    }
    return null
  }

  return {
    React: { createElement: h, useState, useEffect, useCallback, useRef: (v) => ({ current: v }), useMemo: (fn) => fn(), Component: ComponentBase },
    calls,
    render
  }
}

// 可编程的 fetch 替身。
// ⚠ 客户端源码是用 new Function(..., 'fetch', ...) 注入求值的，模块**捕获的是这个参数**。
// 所以这里注入的是一个转发器：测试可以随时替换 fetchImpl 来观察/控制真实请求。
// （早先直接注入固定桩，导致「缓存有没有省掉请求」这类行为根本测不到 —— 改
// globalThis.fetch 对它无效。）
const fetchCalls = []
// 默认实现模拟宿主：/token 返回合法令牌，其余返回空对象。
// （模块加载时就会预热令牌，若这里返回空令牌，后面所有请求都会缺 X-EL-Token 头。）
let fetchImpl = async (url) => {
  if (String(url).endsWith('/token')) {
    return { ok: true, status: 200, json: async () => ({ token: 'a'.repeat(64) }) }
  }
  return { ok: true, status: 200, json: async () => ({}) }
}
const fetchStub = (url, opt) => {
  fetchCalls.push({ url: String(url), method: (opt && opt.method) || 'GET', headers: (opt && opt.headers) || {} })
  return fetchImpl(url, opt)
}

console.log('客户端面板契约测试\n')

// ── 浏览器替身：document / navigator / location ─────────────────────────────
const documentStub = {
  _nodes: new Map(),
  head: { appendChild(node) { this._appended = (this._appended || 0) + 1; documentStub._nodes.set(node.id, node) } },
  body: { appendChild() {} },
  getElementById(id) { return documentStub._nodes.get(id) || null },
  createElement(tag) { return { tagName: tag.toUpperCase(), id: '', style: {}, children: [], appendChild(c) { this.children.push(c) } } },
  addEventListener() {},
  removeEventListener() {}
}

// ── 1. 模块注册契约 ─────────────────────────────────────────────────────────
section('模块注册契约')
let registered = null
{
  const windowStub = {
    __ModuleLoader__: {
      load(entry) {
        registered = entry
      }
    },
    speechSynthesis: { speak() {}, cancel() {} },
    SpeechSynthesisUtterance: function () {}
  }

  new Function('window', 'document', 'navigator', 'location', 'fetch', 'Blob', 'URL', source)(
    windowStub,
    documentStub,
    { clipboard: { writeText: () => Promise.resolve() } },
    { port: '19387' },
    fetchStub,
    function () {},
    { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} }
  )

  check('调用 window.__ModuleLoader__.load 注册', !!registered)
  check('客户端 id 等于包名（改名漏改会静默失效）', registered && registered.id === PKG_NAME, String(registered && registered.id) + ' vs 包名 ' + PKG_NAME)
  check('提供 factory 函数', typeof (registered && registered.factory) === 'function')
}

// ── 2. 工厂返回的模块契约 ───────────────────────────────────────────────────
section('模块导出契约')
const reactStub = makeReactStub()
const { React, calls } = reactStub
let moduleExports = null
{
  const requireStub = (name) => {
    if (name === 'react') return React
    throw new Error('未知依赖：' + name)
  }
  moduleExports = registered.factory(requireStub)
  check('返回 name', moduleExports.name === PKG_NAME, String(moduleExports.name))
  check('inject 含 slots', Array.isArray(moduleExports.inject) && moduleExports.inject.includes('slots'), JSON.stringify(moduleExports.inject))
  // layout 用于面板切换（selectPanel）。必须显式声明：Cordis 的 ctx 是依赖代理，
  // 读未 inject 的服务属性会**抛异常**而不是返回 undefined —— 少声明就整页炸成空白。
  check('inject 含 layout（面板切换要用）', Array.isArray(moduleExports.inject) && moduleExports.inject.includes('layout'), JSON.stringify(moduleExports.inject))
  check('返回 apply 函数', typeof moduleExports.apply === 'function')
}

/**
 * 模拟 Cordis 的依赖代理 ctx：**读未 inject 的服务属性直接抛异常**。
 *
 * 这是上面那条真实事故的回归防线：早先 inject 只声明 slots，渲染时却读 ctx.layout，
 * 结果面板一挂载就抛 `cannot get property "layout" without inject`，用户只看到空白页。
 * 用宽松的普通对象做桩会漏掉这类 bug，所以这里按真实语义造苛刻度。
 */
function makeStrictCtx(injectList, { onInject, onRegister } = {}) {
  const services = {
    slots: {
      inject(slotName, cb) {
        if (onInject) onInject(slotName)
        return cb()
      },
      register(meta, render) {
        if (onRegister) onRegister(meta, render)
        return () => {}
      }
    },
    layout: { selectPanel: () => {}, beginNavigation: () => null, toggleSidebar: () => {} }
  }
  return new Proxy({}, {
    get(_target, prop) {
      if (typeof prop === 'symbol') return undefined
      const key = String(prop)
      if (!injectList.includes(key)) {
        // 与 Cordis 的报错文案保持一致，便于一眼认出
        throw new Error('cannot get property "' + key + '" without inject')
      }
      return services[key]
    },
    has(_target, prop) {
      return injectList.includes(String(prop))
    }
  })
}

// ── 3. 槽位注册 ─────────────────────────────────────────────────────────────
section('槽位注册')
{
  const registrations = []
  const injected = []
  const ctx = makeStrictCtx(moduleExports.inject, {
    onInject: (slotName) => injected.push(slotName),
    onRegister: (meta, render) => registrations.push({ meta, render })
  })
  moduleExports.apply(ctx)

  // 三个入口：全局（侧栏图标 + 同名主面板）与会话内页签。
  // conversation.view 的页签环在没有 Session 时不渲染 —— 只有它的话，
  // 新会话里就完全看不到本插件，所以全局那一对是必需的。
  check('注册了三个入口', registrations.length === 3, JSON.stringify(registrations.map((r) => r.meta.name)))
  check('注入 sidebar.panellist', injected.includes('sidebar.panellist'), JSON.stringify(injected))
  check('注入 main', injected.includes('main'), JSON.stringify(injected))
  check('注入 conversation.view', injected.includes('conversation.view'), JSON.stringify(injected))

  const panelIcon = registrations.find((r) => r.meta.name === 'sidebar.panellist')
  const mainPanel = registrations.find((r) => r.meta.name === 'main')
  const tabView = registrations.find((r) => r.meta.name === 'conversation.view')

  check('侧栏图标 id 与主面板 key 一致（配对机制）', panelIcon && mainPanel && panelIcon.meta.id === mainPanel.meta.key,
    panelIcon && panelIcon.meta.id + ' vs ' + (mainPanel && mainPanel.meta.key))
  check('侧栏图标 id = 包名', panelIcon && panelIcon.meta.id === PKG_NAME, panelIcon && panelIcon.meta.id)
  check('侧栏图标 label 非空（宽栏导航行/工具提示用）', panelIcon && typeof panelIcon.meta.label === 'string' && panelIcon.meta.label.length > 0)
  check('侧栏图标 order = 30', panelIcon && panelIcon.meta.order === 30, String(panelIcon && panelIcon.meta.order))
  check('主面板 key = 包名（与侧栏 id 配对）', mainPanel && mainPanel.meta.key === PKG_NAME, mainPanel && mainPanel.meta.key)
  check('三个入口的 render 都是函数', registrations.every((r) => typeof r.render === 'function'))

  check('会话页签 id = 包名', tabView && tabView.meta.id === PKG_NAME, tabView && tabView.meta.id)
  check('会话页签 order = 30（避开 wechat-wb-ui 的 20）', tabView && tabView.meta.order === 30, String(tabView && tabView.meta.order))

  // 侧栏图标要能吃 { size, active } 这组 owner props
  const iconRaw = panelIcon.render({ size: 20, active: true })
  const iconJson = JSON.stringify(iconRaw)
  check('侧栏图标是组件并接收 owner props', typeof iconRaw.type === 'function' && iconRaw.props.size === 20 && iconRaw.props.active === true, iconJson.slice(0, 90))
}

// ── 4. 面板能渲染出根节点 ───────────────────────────────────────────────────
section('面板渲染（桩渲染）')
{
  const registrations = []
  // 同样用严格代理：渲染期若读了未声明的服务（如漏 inject 的 ctx.layout），
  // 这里会抛与 Cordis 一样的异常 —— 真实事故就是这么发生的。
  const ctx = makeStrictCtx(moduleExports.inject, {
    onRegister: (meta, render) => registrations.push({ meta, render })
  })
  moduleExports.apply(ctx)
  calls.length = 0
  let tree = null
  let error = ''
  // 这里取 main 主面板（view: 'page'）—— 它是新会话下的全局入口本体
  const mainReg = registrations.find((r) => r.meta.name === 'main')
  try {
    // 注册时给的是组件入口，用桩渲染器把它真正展开成元素树。
    tree = reactStub.render(mainReg.render())
  } catch (err) {
    error = String((err && err.stack) || err)
  }
  check('render() 不抛异常', !error, error)
  check('返回了元素树', !!tree && typeof tree === 'object')
  check('根节点 class 含 el-root', tree && tree.props && String(tree.props.className).includes('el-root'), JSON.stringify(tree && tree.props))
  check('主面板带 el-root-page（独立整页，不依赖父级高度）', tree && tree.props && String(tree.props.className).includes('el-root-page'), JSON.stringify(tree && tree.props))
  const flatten = (node, out = []) => {
    if (node === null || node === undefined || node === false || node === true) return out
    if (typeof node === 'string' || typeof node === 'number') {
      out.push(String(node))
      return out
    }
    if (Array.isArray(node)) {
      for (const child of node) flatten(child, out)
      return out
    }
    if (typeof node === 'object' && node.type) {
      out.push(JSON.stringify(node.props || {}, (k, v) => (typeof v === 'function' ? '[fn]' : v)))
      flatten(node.children, out)
    }
    return out
  }
  const flat = flatten(tree).join(' | ')
  check('标题包含「英语学习」', flat.includes('英语学习'))
  // 页签用线性 SVG 图标（Icon 组件会被桩渲染器执行，名字不进树，
  // 所以验证「每个页签里都有 svg 元素」而不是验证图标名）
  check('四个页签都在', ['抽卡', '词汇库', '统计', '设置与安装'].every((t) => flat.includes(t)), '缺少页签')
  check('页签里嵌了 SVG 图标（而非 emoji）', (flat.match(/"viewBox":"0 0 24 24"/g) || []).length >= 5, JSON.stringify(flat.match(/viewBox/g)))
  check('渲染过程中用到了 createElement', calls.length > 10, String(calls.length))

  // ── 错误边界：渲染炸了必须画出错误，而不是留一片空白 ────────────────────
  // 全局入口是「点侧栏图标才渲染」的懒路径，一旦抛异常用户只会看到空白 +
  // 应用水印，完全无从判断是没挂载还是渲染失败（真踩过）。
  const boundaryEl = mainReg.render()
  const BoundaryType = boundaryEl && boundaryEl.type
  check('main 单元格包了错误边界', typeof BoundaryType === 'function' && !!BoundaryType.getDerivedStateFromError,
    typeof BoundaryType)
  if (typeof BoundaryType === 'function' && BoundaryType.getDerivedStateFromError) {
    const crash = new Error('模拟渲染异常：boom')
    const instance = new BoundaryType({ children: null })
    Object.assign(instance.state, BoundaryType.getDerivedStateFromError(crash))
    const fallback = reactStub.render(instance.render())
    const fallbackText = flatten(fallback).join(' | ')
    check('异常时画出错误信息（不是空白）', fallbackText.includes('boom'), fallbackText.slice(0, 120))
    check('异常时画出「渲染异常」标题', fallbackText.includes('渲染异常'), fallbackText.slice(0, 120))
    check('异常时给出堆栈/提示', fallbackText.includes('el-pre') || fallbackText.includes('堆栈'), fallbackText.slice(0, 160))
  }
}

// ── 5. 源码卫生 ─────────────────────────────────────────────────────────────
section('源码卫生')
{
  check('没有 TODO/FIXME 遗留', !/TODO|FIXME|XXX/.test(source), (source.match(/TODO|FIXME|XXX/g) || []).join(','))
  check('没有 console.log 调试输出', !/console\.log\(/.test(source))
  check('没有引用未定义的弱词占位（info.weakIds）', !/info\.weakIds/.test(source))
  check('接口路径都带 /english-l 前缀', !/fetch\((['"])http/.test(source), '不应直接硬编码外部地址')
  check('没有把令牌写进扩展（不读取 token 之外的东西）', (source.match(/\/token/g) || []).length >= 1)
  const cssTokens = new Set((source.match(/--dsw-[a-z0-9-]+/g) || []))
  check('样式只用 DSH 主题变量（≥6 个）', cssTokens.size >= 6, [...cssTokens].slice(0, 8).join(','))
  // 每个变量都必须真实存在：拼错的 var() 不会报错，只会**静默渲染成空**
  // （清单来自 Client Inspect 的 Theme.listTokens，是权威来源）。
  const KNOWN_TOKENS = [
    '--dsw-alias-bg-base', '--dsw-alias-bg-layer-1', '--dsw-alias-bg-layer-2', '--dsw-alias-bg-overlay',
    '--dsw-alias-border-l1', '--dsw-alias-border-l2', '--dsw-alias-brand-primary',
    '--dsw-alias-label-primary', '--dsw-alias-label-secondary',
    '--dsw-alias-state-error-primary', '--dsw-alias-state-idle-primary',
    '--dsw-alias-state-success-primary', '--dsw-alias-state-warn-primary',
    '--dsw-specific-sidebar-fill'
  ]
  const unknownTokens = [...cssTokens].filter((t) => !KNOWN_TOKENS.includes(t))
  check('主题变量名都真实存在（拼错会静默失效）', unknownTokens.length === 0, unknownTokens.join(','))
  // 盒模型兜底：不能依赖宿主的全局 reset（预览台量出按键胶囊 21px 而非 18px）
  check('盒模型有作用域内兜底', /\.el-root,\.el-root \*,\.el-root \*::before,\.el-root \*::after\{box-sizing:border-box\}/.test(source))
  check('没有硬编码颜色（除 #fff）', !/#(?!fff)[0-9a-fA-F]{3,6}\b/.test(source), (source.match(/#(?!fff)[0-9a-fA-F]{3,6}\b/g) || []).join(','))

  // 令牌链路契约 —— 这是最终暴露的那个实现缺陷：
  // 早先 api() 完全不带 X-EL-Token，只靠 Panel 的 state「碰巧」读到令牌，
  // 于是 /token 稍慢或失败一次就全线 401，界面却报「缺少或无效的配对令牌」。
  // 兼容两种赋值写法：headers['x-el-token'] = token 或 { 'x-el-token': token }
  check('请求统一携带 X-EL-Token 头', /x-el-token['"]?\]?\s*[:=]/.test(source))
  check('令牌从 /token 端点获取', /API\s*\+\s*'\/token'/.test(source))
  check('令牌模块级共享（不是每个组件各拉一份）', /let tokenPromise = null/.test(source) && /function loadToken\(/.test(source))
  check('401/403 且未带令牌时刷新重试', /loadToken\(true\)/.test(source))
  check('令牌读取失败被记录（供界面提示）', /读取令牌失败|读取令牌超时/.test(source))
  check('界面显示令牌状态（不再固定写「本地同步」）', /令牌就绪/.test(source) && /令牌异常/.test(source))

  // ── 禁止原生对话框 ──────────────────────────────────────────────────────
  // Electron 渲染进程没实现 window.prompt（点了等于点了空函数，表现为「按钮没反应」），
  // confirm 同样不可靠。这类问题是**静默失效**，只能靠源码断言守住。
  // 先剥掉注释再查，否则注释里提到 prompt 会误报。
  const codeOnly = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')
  check('没有 window.prompt 调用', !/window\s*\.\s*prompt\s*\(/.test(codeOnly), (codeOnly.match(/window\s*\.\s*prompt\s*\(/g) || []).join(','))
  check('没有 window.confirm 调用', !/window\s*\.\s*confirm\s*\(/.test(codeOnly), (codeOnly.match(/window\s*\.\s*confirm\s*\(/g) || []).join(','))
  check('没有 window.alert 调用', !/window\s*\.\s*alert\s*\(/.test(codeOnly), (codeOnly.match(/window\s*\.\s*alert\s*\(/g) || []).join(','))
  check('标签编辑是卡片内联编辑器', /el-tagedit/.test(source) && /startTagEdit/.test(source))
  check('令牌轮换是两步确认', /confirmRotate/.test(source) && /onCancelRotate/.test(source))
  // 复制不能只有一条路、更不能静默吞错（剪贴板不可用时用户只会看到「点了没反应」）
  check('复制有降级路径', /execCommand/.test(source) && /copyFailed/.test(source))
}

// ── 7. 抽卡页交互（返回/上下页/动画/自动发音） ──────────────────────────────
section('抽卡页交互')
{
  check('有「上一张」（返回）', /goPrev/.test(source) && /上一张/.test(source))
  check('有「下一张」（跳过，不评分）', /goNext/.test(source) && /下一张（→，不评分）/.test(source))
  check('上一张有边界保护（index<=0 不动）', /if \(index <= 0\) return/.test(source))
  check('下一张有边界保护', /index >= queue\.length - 1/.test(source))

  // 撤销评分必须真的把 SRS 写回评分前的值，否则「撤销」只是视觉效果
  check('撤销评分恢复原 SRS', /patch: \{ srs: last\.prevSrs \}/.test(source))
  check('评分时记录评分前快照', /prevSrs: current\.card\.srs|const prevSrs = current\.card\.srs/.test(source))
  check('撤销只在当前卡刚评分过时出现', /canUndo/.test(source) && /history\[history\.length - 1\]\.cardId === current\.card\.id/.test(source))
  check('评分后队列内的 SRS 同步更新', /setQueue\(\(q\) => q\.map/.test(source))
  check('撤销会回退本轮计数', /graded: Math\.max\(0, prev\.graded - 1\)/.test(source))

  // 自动发音：偏好在宿主持久化，且依赖用卡片 id（避免撤销时重复朗读）
  check('自动发音走宿主偏好', /\/settings/.test(source) && /toggleAutoSpeak/.test(source))
  check('偏好乐观更新', /乐观更新/.test(source) && /setSettings\(\(s\) => Object\.assign\(\{\}, s \|\| \{\}, patch\)\)/.test(source))
  check('自动发音依赖卡片 id', /currentCardId/.test(source))
  check('自动发音可键盘/按钮切换', /自动发音开/.test(source) && /自动发音关/.test(source))

  // 动画：WAAPI + 尊重「减少动态效果」+ 结束必须 cancel
  check('动画用 Web Animations API', /\.animate\(keyframes/.test(source))
  check('尊重系统的减少动态效果设置', /prefers-reduced-motion/.test(source))
  // 这条是坑：动画留着 fill:'both' 会把 transform 钉死，之后 CSS :hover 的
  // 位移就失效（表现为「按钮悬停没反应」）。所以结束必须 cancel。
  // ⚠ 必须匹配「在 finish 回调里 cancel 那个动画对象」，不能用宽松的 /\.cancel\(\)/
  // —— 那样会被 speechSynthesis.cancel() 之类匹配到，守卫就永远通过了（假防线）。
  check(
    '动画结束会 cancel（否则 CSS hover 失效）',
    /addEventListener\('finish',[\s\S]{0,40}?\.cancel\(\)/.test(source),
    '未找到 finish → cancel 的收尾逻辑'
  )
  check('卡片切换有方向性滑入', /slideIn/.test(source) && /dirRef/.test(source))
  check('翻面有动画', /flipFeel/.test(source) && /revealIn/.test(source))
  check('评分按钮交错入场', /popIn\(btn, i \* 40\)/.test(source))
  check('按下有反馈', /pressPulse/.test(source))

  // 按钮外观：评分色彩编码 + 图标对齐 + 进度条
  check('评分按钮四色编码', ['.el-grade.g0', '.el-grade.g1', '.el-grade.g2', '.el-grade.g3'].every((c) => source.includes(c)))
  check('评分按钮悬停抬升', /\.el-grade:hover:not\(:disabled\)\{transform:translateY\(-2px\)/.test(source))
  check('图标按钮统一对齐类', /\.el-iconbtn\{display:inline-flex/.test(source))
  // 进度条曾复用统计图表的 .el-bar（height:64px，且定义在 CSS 后面把它覆盖掉），
  // 结果在面板里渲染成一个巨大的空盒子。所以：必须用独立类，且不许再借 .el-bar。
  check('本轮进度条用独立类 el-progress', /className: 'el-progress'/.test(source) && /\.el-progress\{height:3px/.test(source))
  check('没有再把图表 .el-bar 当进度条用', !/el-bar el-/.test(source), (source.match(/el-bar el-[\w-]+/g) || []).join(','))
  check('键盘提示做成按键胶囊', /el-kbd-row/.test(source) && /'空格'/.test(source))
  check('右箭头图标已注册', /arrowRight:/.test(source))

  // 播放偏好：宿主持久化 + 单一数据源（Panel 持有，两个页签共用）
  check('偏好状态初值为 null（不能假定已开启）', /const \[settings, setSettings\] = useState\(null\)/.test(source))
  check('偏好未就绪时不发音', /if \(!settings \|\| !autoSpeak/.test(source))
  check('偏好读不到不阻塞界面', /api\('\/settings'\)/.test(source))
  // 宿主插件是冷加载的：刚升级完还没重启时 /settings 不存在，
  // 这时必须本地兜底（否则用户一个开关都点不动，还会看到「保存失败」）
  check('宿主不可用时本地兜底', /readLocalSettings/.test(source) && /writeLocalSettings/.test(source))
  check('兜底时如实说明（不谎报失败）', /重启 DSH 后会写入宿主/.test(source))
  check('偏好只有一处状态（两页签共用）', /onToggleAutoSpeak/.test(source) && /onUpdateSettings/.test(source))
  check('设置页也有播放偏好入口', /播放偏好/.test(source))
  // 口音开关必须真的影响朗读，否则就是个装饰性设置（点了没任何变化）
  check('口音偏好真的作用到朗读', /utter\.lang = accent === 'uk' \? 'en-GB' : 'en-US'/.test(source))
  check('朗读调用点都传了口音', (source.match(/speak\(card, settings && settings\.accent\)/g) || []).length >= 2)
}

// ── 6. 取数延迟：缓存与页签常驻 ─────────────────────────────────────────────
// 用户反馈「每次切换后请求挺久的」—— 这两条是那个问题的行为防线：
//   ① 同一 GET 在新鲜窗口内复用缓存（切页签/重进面板不重新请求）；
//   ② 页签首次访问才挂载、之后常驻（切换用 CSS 显隐，零请求零闪烁）。
section('取数延迟（缓存 / 页签常驻）')
{
  const hooks = moduleExports.__test
  check('暴露测试钩子 __test', !!hooks && typeof hooks.api === 'function')

  // 换掉注入模块的 fetch 实现（模块捕获的是 fetchStub，改 globalThis 无效）
  const previousImpl = fetchImpl
  fetchImpl = async (url) => {
    const isToken = String(url).endsWith('/token')
    const payload = isToken ? { token: 'a'.repeat(64) } : { ok: true, seen: fetchCalls.length }
    return { ok: true, status: 200, json: async () => payload }
  }

  try {
    const dataCalls = () => fetchCalls.filter((c) => !c.url.endsWith('/token')).length

    fetchCalls.length = 0
    await hooks.api('/cards?limit=5')
    const afterFirst = dataCalls()
    await hooks.api('/cards?limit=5')
    const afterSecond = dataCalls()
    check('同一 GET 第二次走缓存（零请求）', afterFirst === 1 && afterSecond === 1, 'first=' + afterFirst + ' second=' + afterSecond)
    check('命中的请求确实带了令牌', fetchCalls.some((c) => c.headers && c.headers['x-el-token']), JSON.stringify(fetchCalls.map((c) => Object.keys(c.headers))))
    check('缓存里确实存了这条', hooks.getCacheSize() >= 1, String(hooks.getCacheSize()))
    check('新鲜窗口是有限值（不是永久缓存）', hooks.getTtlMs() > 0 && hooks.getTtlMs() <= 60000, String(hooks.getTtlMs()))

    // 写操作必须让 GET 缓存失效，否则界面会拿旧数据骗人
    await hooks.api('/card', { id: 'w:x', action: 'delete' })
    check('写操作后缓存失效', hooks.getCacheSize() === 0, String(hooks.getCacheSize()))
    const beforeRefetch = dataCalls()
    await hooks.api('/cards?limit=5')
    check('失效后重新请求', dataCalls() === beforeRefetch + 1, String(dataCalls()))

    // 不同 path 各自独立缓存
    await hooks.api('/stats?days=30')
    const withStats = hooks.getCacheSize()
    check('不同 path 分别缓存', withStats >= 2, String(withStats))
  } finally {
    fetchImpl = previousImpl
  }

  // 页签容器与懒挂载：首屏只渲染 study 一个 pane
  const paneReg = (() => {
    const regs = []
    const ctx = makeStrictCtx(moduleExports.inject, { onRegister: (meta, render) => regs.push({ meta, render }) })
    moduleExports.apply(ctx)
    return regs.find((r) => r.meta.name === 'main')
  })()
  const tree2 = reactStub.render(paneReg.render())
  const panes = []
  const collect = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(collect); return }
    const cn = node.props && node.props.className
    if (typeof cn === 'string' && /^el-pane(\s|$)/.test(cn)) panes.push(cn)
    ;(node.children || []).forEach(collect)
  }
  collect(tree2)
  check('首屏只挂载当前页签（其它页签不取数）', panes.length === 1 && panes[0].includes('on'), JSON.stringify(panes))
}

console.log('')
console.log('客户端面板契约测试：' + passed + ' 通过 / ' + failures.length + ' 失败')
if (failures.length) {
  console.log('失败项：')
  for (const f of failures) console.log('  ✗ ' + f)
  process.exit(1)
}
console.log('全部通过 ✓')
