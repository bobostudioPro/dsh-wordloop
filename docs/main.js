// dsh-wordloop 落地页 — 交互脚本（原生 JS，无依赖、无外部请求）
//
// 只做三件事，且都在不支持时安全降级：
//   1. 复制按钮（Clipboard API → execCommand → 明确提示，三级降级）
//   2. 滚动揭示（IntersectionObserver；不支持就直接显示）
//   3. 面板截图页签切换（含键盘方向键，遵循 WAI-ARIA tabs 模式）
// 外加一个滚动时才出现的导航分隔线。

(function () {
  'use strict'

  // ── 1. 复制 ─────────────────────────────────────────────────────────────
  // 三级降级不是洁癖：Electron 里 navigator.clipboard 可能不可用、老浏览器没有
  // Clipboard API，静默失败会让用户以为「点了没反应」。
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text)
    }
    return new Promise(function (resolve, reject) {
      try {
        var area = document.createElement('textarea')
        area.value = text
        area.setAttribute('readonly', '')
        area.style.cssText = 'position:fixed;top:-1000px;opacity:0'
        document.body.appendChild(area)
        area.select()
        var ok = document.execCommand && document.execCommand('copy')
        document.body.removeChild(area)
        ok ? resolve() : reject(new Error('execCommand failed'))
      } catch (err) { reject(err) }
    })
  }

  document.querySelectorAll('.copy').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var target = document.querySelector(btn.dataset.copy)
      var text = target ? target.textContent.trim() : ''
      if (!text) return
      var original = btn.textContent
      copyText(text).then(function () {
        btn.classList.add('done')
        btn.textContent = '已复制'
      }).catch(function () {
        btn.textContent = '请手动复制'
        // 帮用户选中，省得他自己拖
        try {
          var range = document.createRange()
          range.selectNodeContents(target)
          var sel = window.getSelection()
          sel.removeAllRanges()
          sel.addRange(range)
        } catch (e) { /* 选中失败也无妨，提示已经给了 */ }
      }).then(function () {
        setTimeout(function () {
          btn.classList.remove('done')
          btn.textContent = original
        }, 1600)
      })
    })
  })

  // ── 2. 滚动揭示 ─────────────────────────────────────────────────────────
  // 观察器建立成功后才启用 .js 隐藏状态；脚本未加载时内容保持可见。
  var reveals = document.querySelectorAll('.reveal')
  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return
        // 同一容器里的元素依次出现，形成轻微的顺序感
        var siblings = Array.prototype.slice.call(entry.target.parentNode.children)
        var index = siblings.indexOf(entry.target)
        entry.target.style.transitionDelay = Math.min(index, 4) * 60 + 'ms'
        entry.target.classList.add('in')
        io.unobserve(entry.target)
      })
    }, { rootMargin: '0px 0px -40px 0px', threshold: 0.01 })
    document.documentElement.classList.add('js')
    reveals.forEach(function (el) { io.observe(el) })
    // 兜底：极少数情况（打印、预览工具、快速跳转）观察器可能不回报，
    // 2.5 秒后把仍在视口内的元素直接显示出来，避免出现「看不见的内容」。
    setTimeout(function () {
      reveals.forEach(function (el) {
        if (el.classList.contains('in')) return
        var r = el.getBoundingClientRect()
        if (r.top < window.innerHeight && r.bottom > 0) el.classList.add('in')
      })
    }, 2500)
  } else {
    reveals.forEach(function (el) { el.classList.add('in') })
  }

  // ── 3. 页签切换 ─────────────────────────────────────────────────────────
  var tabs = Array.prototype.slice.call(document.querySelectorAll('[role="tab"]'))
  function selectTab(tab) {
    tabs.forEach(function (t) {
      var on = t === tab
      t.classList.toggle('on', on)
      t.setAttribute('aria-selected', on ? 'true' : 'false')
      t.tabIndex = on ? 0 : -1
      var panel = document.getElementById(t.getAttribute('aria-controls'))
      if (panel) {
        panel.classList.toggle('on', on)
        if (on) panel.removeAttribute('hidden')
        else panel.setAttribute('hidden', '')
      }
    })
  }
  if (tabs.length) selectTab(tabs.find(function (tab) { return tab.getAttribute('aria-selected') === 'true' }) || tabs[0])
  tabs.forEach(function (tab, i) {
    tab.addEventListener('click', function () { selectTab(tab) })
    tab.addEventListener('keydown', function (ev) {
      var delta = ev.key === 'ArrowRight' ? 1 : ev.key === 'ArrowLeft' ? -1 : 0
      if (!delta && ev.key !== 'Home' && ev.key !== 'End') return
      ev.preventDefault()
      var next = tabs[ev.key === 'Home' ? 0 : ev.key === 'End' ? tabs.length - 1 : (i + delta + tabs.length) % tabs.length]
      next.focus()
      selectTab(next)
    })
  })

  // ── 4. 导航分隔线 ───────────────────────────────────────────────────────
  var nav = document.getElementById('nav')
  var onScroll = function () {
    if (!nav) return
    nav.classList.toggle('scrolled', window.scrollY > 8)
  }
  onScroll()
  window.addEventListener('scroll', onScroll, { passive: true })
})()
