// english-learning — 线性图标集（Lucide 风格：24×24 viewBox、stroke=currentColor、圆头）
//
// 用途：替换界面里的 emoji。原因有二：
//   1. emoji 在各系统/深色模式下渲染不一致（用户在 Windows 上看到的就是彩色方块图标，
//      与界面风格冲突）；
//   2. 统一使用 currentColor 描边图标，颜色跟随主题变量，观感可控。
//
// 载入方式：普通脚本（self.ELICONS），与 db.js 等库文件同契约。
//   * content script：manifest 的 content_scripts.js 列表里已包含本文件
//   * 扩展页面（popup/options/study）：<script src="lib/icons.js"></script> 在模块脚本前
//
// 用法：ELICONS.svg('speaker', 14) → SVG 字符串；或 ELICONS.el('speaker', 14) → Element。

;(function () {
  const P = (d, extra = '') => '<path d="' + d + '"' + (extra ? ' ' + extra : '') + '/>'

  // 每条路径都来自手工调整的 24×24 线性图形（stroke 风格）
  const ICONS = {
    // 翻开的书（品牌 logo 同源图形）
    book: P('M4 19.5A2.5 2.5 0 0 1 6.5 17H20V2H6.5A2.5 2.5 0 0 0 4 4.5v15z') + P('M20 17v5H6.5a2.5 2.5 0 0 1 0-5'),
    // 学士帽
    cap: P('M22 10 12 5 2 10l10 5 10-5z') + P('M6 12v5c0 1.7 2.7 3 6 3s6-1.3 6-3v-5') + P('M22 10v6'),
    // 卡片堆（抽卡）
    cards: '<rect x="3" y="6" width="14" height="18" rx="2" transform="rotate(-6 10 15)"/>' + P('M21 4H9.5A1.5 1.5 0 0 0 8 5.5v.5'),
    // 图书馆/书架（词汇库）
    library: P('M4 4h4v16H4z M10 4h4v16h-4z M15.2 4.8l3.7 14.8-3.8 1-3.7-14.8z'),
    // 柱状图（统计）
    chart: P('M3 3v16a2 2 0 0 0 2 2h16') + '<rect x="7" y="13" width="3" height="6" rx="1"/>' + '<rect x="12" y="9" width="3" height="10" rx="1"/>' + '<rect x="17" y="5" width="3" height="14" rx="1"/>',
    // 齿轮（设置）
    gear: '<circle cx="12" cy="12" r="3"/>' + P('M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h0a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h0a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z'),
    // 循环箭头（同步）
    sync: P('M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16') + P('M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8') + P('M3 21v-5h5') + P('M21 3v5h-5'),
    // 喇叭（发音）
    speaker: P('M11 5 6 9H2v6h4l5 4V5z') + P('M15.54 8.46a5 5 0 0 1 0 7.07') + P('M19.07 4.93a10 10 0 0 1 0 14.14'),
    // 加号（收卡/导入）
    plus: P('M12 5v14') + P('M5 12h14'),
    // 复制
    copy: '<rect x="9" y="9" width="13" height="13" rx="2"/>' + P('M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1'),
    // 对勾
    check: P('M20 6 9 17l-5-5'),
    // 叉（关闭）
    x: P('M18 6 6 18') + P('M6 6l12 12'),
    // 垃圾桶（删除）
    trash: P('M3 6h18') + P('M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6') + P('M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2'),
    // 标签
    tag: P('M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8 8a2 2 0 0 0 2.828 0l7.172-7.172a2 2 0 0 0 0-2.828z') + '<circle cx="7.5" cy="7.5" r="1.5"/>',
    // 外链（打开 DSH）
    external: P('M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6') + P('M15 3h6v6') + P('M10 14 21 3'),
    // 搜索
    search: '<circle cx="11" cy="11" r="8"/>' + P('m21 21-4.3-4.3'),
    // 眼睛（显示令牌）
    eye: P('M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z') + '<circle cx="12" cy="12" r="3"/>',
    // 斜杠眼睛（隐藏令牌）
    eyeOff: P('M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-10-8-10-8a18.45 18.45 0 0 1 5.06-5.94') + P('M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 10 8 10 8a18.5 18.5 0 0 1-2.16 3.19') + P('M14.12 14.12A3 3 0 1 1 9.88 9.88') + P('M1 1l22 22'),
    // 耳机（听音模式）
    headphones: P('M3 14v-2a9 9 0 0 1 18 0v2') + P('M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3z') + P('M3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z'),
    // 笔（完形模式）
    pen: P('M12 20h9') + P('M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z'),
    // 列表勾选（选择模式）
    choice: P('M11 6h10') + P('M11 12h10') + P('M11 18h10') + P('m3 6 1.5 1.5L7 4.5') + P('m3 12 1.5 1.5L7 10.5') + P('m3 18 1.5 1.5L7 16.5'),
    // 翻页（翻卡模式）
    flip: P('M17 2l4 4-4 4') + P('M3 11v-1a4 4 0 0 1 4-4h14') + P('M7 22l-4-4 4-4') + P('M21 13v1a4 4 0 0 1-4 4H3'),
    // 闪电（快速）
    zap: P('M13 2 3 14h9l-1 8 10-12h-9l1-8z'),
    // 播放（开始）
    play: P('M6 4l14 8-14 8V4z', 'fill="currentColor" stroke="none"')
  }

  /** 返回 SVG 字符串。size 为像素；color 默认 currentColor（跟随上下文文字颜色）。 */
  function svg(name, size = 16, color) {
    const body = ICONS[name]
    if (!body) throw new Error('未知图标: ' + name)
    const sizeAttr = ' width="' + size + '" height="' + size + '"'
    const style = color ? ' style="color:' + color + '"' : ''
    return '<svg' + sizeAttr + style + ' viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + '</svg>'
  }

  /** 返回 DOM Element（供 content script 这种不能用 innerHTML 之外的场合）。 */
  function el(name, size = 16, color) {
    const wrapper = document.createElement('span')
    wrapper.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;flex:none;'
    wrapper.innerHTML = svg(name, size, color)
    return wrapper.firstChild
  }

  /** 图标 + 文字的组合（用于按钮）。 */
  function withLabel(name, label, size = 13, gap = 5) {
    const wrapper = document.createElement('span')
    wrapper.style.cssText = 'display:inline-flex;align-items:center;gap:' + gap + 'px;'
    wrapper.appendChild(el(name, size))
    wrapper.appendChild(document.createTextNode(label))
    return wrapper
  }

  self.ELICONS = { svg, el, withLabel, names: () => Object.keys(ICONS) }
})()
