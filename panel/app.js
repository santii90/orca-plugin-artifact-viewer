/* Artifacts panel shell: state, header/controls, data loading, actions, overflow menu. */
;(function () {
  var AV = window.AV
  var M = AV.model
  var api = window.orca
  var $ = function (id) { return document.getElementById(id) }
  var VIEW_ORDER = ['list', 'cards', 'sessions']
  var VIEW_LABELS = { list: 'List', cards: 'Cards', sessions: 'Sessions' }
  var SCOPES = ['repo', 'worktree', 'all']
  var STORE = 'av.prefs'
  // Scope + worktree pairs that already had a settled answer: rescans then keep the empty state.
  var settled = M.createSettled()

  var state = {
    view: 'list',
    scope: 'repo',
    kind: 'all',
    // scope 'all': show only what one Bot, workspace or folder made ({ id, name }), or null
    source: null,
    groupBy: 'date',
    q: '',
    pinsOnly: false,
    // show only the hidden items, each with a way back
    showHidden: false,
    data: null,
    loading: true,
    requestError: '',
    selectedKey: null,
    refreshing: false,
    // last known item count per scope, for the scope toggle; reset when the worktree changes
    scopeCounts: { repo: null, worktree: null, all: null },
    countsFor: null
  }

  try {
    var saved = JSON.parse(localStorage.getItem(STORE) || '{}')
    if (VIEW_ORDER.indexOf(saved.view) >= 0) state.view = saved.view
    if (SCOPES.indexOf(saved.scope) >= 0) state.scope = saved.scope
    if (['all', 'claude', 'visual'].indexOf(saved.kind) >= 0) state.kind = saved.kind
    if (saved.source && typeof saved.source.id === 'string' && typeof saved.source.name === 'string') state.source = { id: saved.source.id, name: saved.source.name }
    if (saved.groupBy === 'date' || saved.groupBy === 'session') state.groupBy = saved.groupBy
  } catch (e) {}

  function persist() {
    try {
      localStorage.setItem(STORE, JSON.stringify({ view: state.view, scope: state.scope, kind: state.kind, source: state.source, groupBy: state.groupBy }))
    } catch (e) {}
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag)
    if (cls) n.className = cls
    if (text != null) n.textContent = text
    return n
  }

  function availableViews() {
    return VIEW_ORDER.filter(function (id) { return AV.views && AV.views[id] && typeof AV.views[id].render === 'function' })
  }

  // ---- toast ----
  var toastTimer
  /** action: optional { label, run }, shown as a button; the toast then stays longer. */
  function toast(text, action) {
    var t = $('av-toast')
    t.textContent = ''
    t.appendChild(el('span', null, text))
    if (action) {
      var b = el('button', 'av-btn', action.label)
      b.type = 'button'
      b.addEventListener('click', function () {
        t.hidden = true
        action.run()
      })
      t.appendChild(b)
    }
    t.hidden = false
    clearTimeout(toastTimer)
    toastTimer = setTimeout(function () { t.hidden = true }, action ? 7000 : 3500)
  }

  // ---- data ----
  var reqSeq = 0
  function itemByKey(key) {
    var items = (state.data && state.data.items) || []
    for (var i = 0; i < items.length; i++) if (items[i].key === key) return items[i]
    return null
  }

  // ---- thumbnails ----
  var THUMB_W = 480
  var THUMB_H = 300
  var thumbRenderTimer

  var thumbQ = M.createThumbQueue({
    request: function (method, params) { return api.plugin.request(method, params) },
    downscale: function (res) { return downscale(res) },
    now: function () { return Date.now() },
    onChange: function () { scheduleThumbRender() },
    max: 3
  })

  function thumbUrl(key) { return thumbQ.url(key) }
  function thumbReason(key) { return thumbQ.reason(key) }

  function scheduleThumbRender() {
    clearTimeout(thumbRenderTimer)
    thumbRenderTimer = setTimeout(function () {
      if (menuEl) return scheduleThumbRender()
      render()
    }, 150)
  }

  function loadImage(src) {
    return new Promise(function (resolve, reject) {
      var img = new Image()
      img.onload = function () { resolve(img) }
      img.onerror = function () { reject(new Error('image decode failed')) }
      img.src = src
    })
  }

  /** Crop + cover/top-anchor a raw capture to 480x300 JPEG (q0.8, retry q0.6 above 200 KB). */
  function downscale(res) {
    return loadImage(res.dataUrl).then(function (img) {
      var t0 = now()
      try { return downscaleImage(img, res) } finally {
        noteWork('downscale ' + img.naturalWidth + 'x' + img.naturalHeight, now() - t0)
      }
    })
  }

  function downscaleImage(img, res) {
    var r = M.coverCropRect(img.naturalWidth, img.naturalHeight, res.crop, THUMB_W, THUMB_H)
    var c = document.createElement('canvas')
    c.width = THUMB_W
    c.height = THUMB_H
    var ctx = c.getContext('2d')
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, THUMB_W, THUMB_H)
    ctx.drawImage(img, r.sx, r.sy, r.sw, r.sh, 0, 0, THUMB_W, THUMB_H)
    var out = c.toDataURL('image/jpeg', 0.8)
    if (M.dataUrlBytes(out) > 200 * 1024) out = c.toDataURL('image/jpeg', 0.6)
    return out
  }

  // ---- responsiveness diagnostics ----
  // Orca pings the panel every 10 s while it is visible and suspends it when a pong takes > 5 s.
  // Log slow work and main-thread stalls (only while visible) so a suspension can be traced.
  function now() { return (window.performance && performance.now) ? performance.now() : Date.now() }
  var lastWork = 'start'
  function noteWork(what, ms) {
    lastWork = what + ' ' + Math.round(ms) + 'ms'
    if (ms > 300) console.warn('[artifacts] slow ' + lastWork + diagContext())
  }
  function diagContext() {
    var d = state.data
    return ' (view=' + state.view + ', items=' + (d && d.items ? d.items.length : 0) +
      ', thumbsInFlight=' + thumbQ.inFlight() + ', visible=' + document.visibilityState + ')'
  }
  ;(function watchStalls() {
    var last = now()
    var wasVisible = !document.hidden
    setInterval(function () {
      var t = now()
      var lag = t - last - 1000
      var visible = !document.hidden
      if (lag > 1500 && visible && wasVisible) {
        console.warn('[artifacts] main thread stalled ~' + Math.round(lag) + 'ms; last work: ' + lastWork + diagContext())
      }
      last = t
      wasVisible = visible
    }, 1000)
    document.addEventListener('visibilitychange', function () {
      lastWork = 'visibility ' + document.visibilityState + ' (after ' + lastWork + ')'
    })
  })()

  function wantThumb(key) {
    if (!api || !api.plugin) return
    thumbQ.want(itemByKey(key))
  }

  function load() {
    var seq = ++reqSeq
    if (!api || !api.plugin) {
      state.loading = false
      state.requestError = 'Orca plugin bridge is not available in this frame.'
      render()
      return Promise.resolve()
    }
    return api.plugin.request('artifacts.list', { scope: state.scope }).then(function (res) {
      if (seq !== reqSeq) return
      state.loading = false
      if (res && Array.isArray(res.items) && Array.isArray(res.pins) && res.context) {
        var prevPath = state.data && state.data.context && state.data.context.worktreePath
        if (res.scope !== 'all' && prevPath && prevPath !== res.context.worktreePath) state.selectedKey = null
        // The worker re-announces the list whenever any transcript grows; skip the full
        // re-render (and its visible blink) when nothing the panel shows has changed.
        settled.note(res)
        var sig = M.viewSignature(res, settled.has(res))
        var same = state.data && !state.requestError && sig === state.dataSig
        state.data = res
        state.dataSig = sig
        updateScopeCounts(res)
        thumbQ.bumpList()
        state.requestError = ''
        if (same) {
          renderHeader()
          renderFooter(lastFootShown)
          return
        }
        // A long scan adds items every few seconds: don't close the open menu under the pointer.
        if (menuEl && res.indexing) return scheduleThumbRender()
      } else {
        state.data = null
        state.requestError = 'Unexpected response from the plugin worker'
      }
      render()
    }).catch(function (err) {
      if (seq !== reqSeq) return
      state.loading = false
      state.data = null // never keep another workspace's items on screen
      state.requestError = 'Could not load artifacts' + (err && (err.message || err.code) ? ': ' + (err.message || err.code) : '.')
      render()
    })
  }

  function updateScopeCounts(res) {
    var wp = res.context.worktreePath
    if (state.countsFor !== wp) {
      state.countsFor = wp
      state.scopeCounts = { repo: null, worktree: null, all: state.scopeCounts.all }
    }
    Object.assign(state.scopeCounts, M.scopeCounts(res))
  }

  var changedTimer
  function scheduleLoad() {
    clearTimeout(changedTimer)
    changedTimer = setTimeout(load, 300)
  }

  function hasPlugin() {
    if (api && api.plugin && typeof api.plugin.request === 'function') return true
    toast('Plugin worker not available')
    return false
  }

  function errMsg(err, fallback) {
    return (err && (err.message || err.code)) || fallback
  }

  function refresh() {
    if (state.refreshing || !hasPlugin()) return
    state.refreshing = true
    renderHeader()
    api.plugin.request('artifacts.refresh', {}).then(function (r) {
      if (r && r.started === false && r.reason) toast(String(r.reason))
    }).catch(function (err) {
      toast('Refresh failed: ' + errMsg(err, 'unknown error'))
    }).then(function () {
      state.refreshing = false
      return load()
    })
  }

  // ---- actions ----
  var copyDlg = null
  function closeCopyDialog() {
    if (copyDlg) copyDlg.remove()
    copyDlg = null
  }

  function showCopyDialog(text, label) {
    closeRename()
    closeCopyDialog()
    var d = el('div', 'av-copydlg')
    d.setAttribute('role', 'dialog')
    d.setAttribute('aria-label', 'Copy ' + label)
    d.appendChild(el('div', 'av-copydlg-h', 'Press Ctrl+C to copy the ' + label))
    var inp = document.createElement('input')
    inp.type = 'text'
    inp.readOnly = true
    inp.value = text
    inp.setAttribute('aria-label', label)
    d.appendChild(inp)
    var b = el('button', 'av-btn', 'Close')
    b.type = 'button'
    b.addEventListener('click', closeCopyDialog)
    d.appendChild(b)
    d.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.preventDefault(); closeCopyDialog() }
    })
    document.body.appendChild(d)
    copyDlg = d
    inp.focus()
    inp.select()
  }

  function copyText(text, label) {
    function fallback() {
      var t = document.createElement('textarea')
      t.value = text
      t.style.position = 'fixed'
      t.style.opacity = '0'
      document.body.appendChild(t)
      t.select()
      var ok = false
      try { ok = document.execCommand('copy') } catch (e) {}
      t.remove()
      if (ok) toast('Copied ' + label)
      else showCopyDialog(text, label)
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast('Copied ' + label) }, fallback)
    } else fallback()
  }

  function copy(key) {
    var it = itemByKey(key)
    if (!it) return toast('Item no longer in the list \u2014 refresh')
    if (it.kind === 'claude') copyText(it.url, 'link')
    else copyText(it.filePath || it.url, 'path')
  }

  /** mode: 'beside' (default: a split pane to the right of the current one) or 'tab' (a new tab). */
  function open(key, mode) {
    if (!hasPlugin()) return
    var it = itemByKey(key)
    if (it && it.missing) return toast('The file of this visual no longer exists')
    var input = { key: key, mode: mode === 'tab' ? 'tab' : 'beside' }
    api.plugin.request('artifacts.open', input).then(function (r) {
      if (!r || !r.ok) toast((r && r.reason) || 'Could not open that item')
      else if (r.openedIn) toast('Opened in ' + r.openedIn)
    }).catch(function (err) { toast('Could not open that item: ' + errMsg(err, 'unknown error')) })
  }

  var canOpenExternal = !!(api && api.shell && typeof api.shell.openExternal === 'function')

  function openExternal(key) {
    var it = itemByKey(key)
    if (!it) return toast('Item no longer in the list \u2014 refresh')
    if (!canOpenExternal) return
    if (it.kind !== 'claude' || !M.isClaudeArtifactUrl(it.url)) return toast('Only claude.ai artifact links can be opened in the browser')
    api.shell.openExternal(it.url).then(function (r) {
      if (!r || r.opened) return
      if (r.reason === 'cancelled') return
      toast('Could not open the browser' + (r.reason ? ': ' + r.reason : ''))
    }).catch(function (err) { toast('Could not open the browser: ' + errMsg(err, 'unknown error')) })
  }

  function pin(key, pinned) {
    if (!state.data || !hasPlugin()) return
    var before = state.data.pins.slice()
    var next = before.filter(function (k) { return k !== key })
    if (pinned) next.unshift(key)
    state.data.pins = next
    render()
    api.plugin.request('artifacts.pin', { key: key, pinned: !!pinned }).then(function (r) {
      if (r && Array.isArray(r.pins) && state.data) {
        state.data.pins = r.pins
        render()
      }
    }).catch(function (err) {
      if (state.data) state.data.pins = before
      render()
      toast('Could not update pin: ' + errMsg(err, 'unknown error'))
    })
  }

  function select(key) {
    state.selectedKey = key
    render()
  }

  // ---- hide / bring back ----
  function isHidden(key) {
    return !!(state.data && (state.data.hidden || []).indexOf(key) >= 0)
  }

  function setHiddenKeys(keys) {
    state.data.hidden = keys
    updateScopeCounts(state.data)
    render()
  }

  var ROWS = '.av-list-row, .av-cards-card, .av-sessions-row'
  function rowNodes() { return Array.prototype.slice.call($('av-root').querySelectorAll(ROWS)) }

  /** Only the plugin's own list of hidden keys changes; no file or artifact is touched. */
  function hide(key, hidden) {
    if (!state.data || !hasPlugin()) return
    var before = state.data.hidden || []
    var next = before.filter(function (k) { return k !== key })
    if (hidden) next.push(key)
    if (state.selectedKey === key) state.selectedKey = null
    // The row goes away: keep the keyboard on the one that takes its place.
    var at = rowNodes().findIndex(function (n) { return n.contains(document.activeElement) })
    setHiddenKeys(next)
    if (at >= 0) {
      var rows = rowNodes()
      if (rows.length) rows[Math.min(at, rows.length - 1)].focus({ preventScroll: true })
    }
    api.plugin.request('artifacts.hide', { key: key, hidden: hidden }).then(function (r) {
      if (r && Array.isArray(r.hidden) && state.data) setHiddenKeys(r.hidden)
      toast(hidden ? 'Hidden from the list' : 'Back in the list', { label: 'Undo', run: function () { hide(key, !hidden) } })
    }).catch(function (err) {
      if (state.data) setHiddenKeys(before)
      toast((hidden ? 'Could not hide that item: ' : 'Could not bring that item back: ') + errMsg(err, 'unknown error'))
    })
  }

  function setShowHidden(on) {
    state.showHidden = on
    state.selectedKey = null
    render()
    $('av-scroll').scrollTop = 0
  }

  // ---- rename ----
  var renameDlg = null
  function closeRename(refocusKey) {
    if (!renameDlg) return
    renameDlg.remove()
    renameDlg = null
    if (!refocusKey) return
    var row = rowNodes().filter(function (n) { return n.getAttribute('data-key') === refocusKey })[0]
    if (row) row.focus({ preventScroll: true })
  }

  /** A small dialog outside the list, so it works the same in every view and survives re-renders. */
  function startRename(key) {
    var it = itemByKey(key)
    if (!it) return
    closeCopyDialog()
    closeRename()
    $('av-toast').hidden = true // it would cover the buttons
    var original = it.originalTitle || it.title
    var d = el('form', 'av-copydlg av-rename')
    d.setAttribute('role', 'dialog')
    d.setAttribute('aria-label', 'Rename item')
    d.appendChild(el('div', 'av-copydlg-h', it.originalTitle ? 'Original title: ' + original : 'New title, in this list only'))
    var inp = document.createElement('input')
    inp.type = 'text'
    inp.maxLength = 200
    inp.value = it.title
    inp.autocomplete = 'off'
    inp.setAttribute('aria-label', 'New title')
    d.appendChild(inp)
    var acts = el('div', 'av-dlg-acts')
    var btn = function (label, cls, run) {
      var b = el('button', 'av-btn' + cls, label)
      b.type = run ? 'button' : 'submit'
      if (run) b.addEventListener('click', run)
      acts.appendChild(b)
    }
    if (it.originalTitle) btn('Use original', '', function () { closeRename(key); rename(key, '') })
    btn('Cancel', '', function () { closeRename(key) })
    btn('Rename', ' av-btn-pri')
    d.appendChild(acts)
    d.addEventListener('submit', function (e) {
      e.preventDefault()
      var title = inp.value
      closeRename(key)
      rename(key, title)
    })
    d.addEventListener('keydown', function (e) {
      // Escape during an IME composition only cancels the composition.
      if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); closeRename(key) }
    })
    document.body.appendChild(d)
    renameDlg = d
    inp.focus()
    inp.select()
  }

  /** Shown at once, then confirmed by the worker. An empty title goes back to the original. */
  function rename(key, title) {
    var it = itemByKey(key)
    if (!it || !hasPlugin()) return
    var original = it.originalTitle || it.title
    var next = title.trim() || original
    if (next === it.title) return
    var show = function (t) {
      var cur = itemByKey(key)
      if (!cur) return
      cur.title = t
      if (t === original) delete cur.originalTitle
      else cur.originalTitle = original
      render()
    }
    var before = it.title
    show(next)
    api.plugin.request('artifacts.rename', { key: key, title: next === original ? '' : next }).then(load, function (err) {
      show(before)
      toast('Could not rename that item: ' + errMsg(err, 'unknown error'))
    })
  }

  // ---- overflow menu ----
  var menuEl = null
  var menuAnchor = null
  var menuKey = null

  function closeMenu(restoreFocus) {
    if (!menuEl) return
    menuEl.remove()
    menuEl = null
    var a = menuAnchor
    menuAnchor = null
    menuKey = null
    document.querySelectorAll('.is-menu').forEach(function (n) { n.classList.remove('is-menu') })
    if (a) {
      a.removeAttribute('aria-expanded')
      if (restoreFocus && a.isConnected) a.focus()
    }
  }

  /** claude.ai/artifact/9c41e7a2…f03d */
  function menuUrl(url) {
    var u = String(url || '').replace(/^https?:\/\//, '')
    return u.length > 34 ? u.slice(0, 26) + '\u2026' + u.slice(-4) : u
  }

  function canExternal(it) {
    return !!(it && it.kind === 'claude' && canOpenExternal && M.isClaudeArtifactUrl(it.url))
  }

  /** Row/card keyboard shortcuts shared by the views (plain Enter is handled by each view). */
  function rowKeydown(e, key, anchor) {
    if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
      e.preventDefault()
      openMenu(key, anchor)
      return true
    }
    if (e.key === 'Enter' && e.altKey && !e.shiftKey) {
      e.preventDefault()
      open(key, 'tab')
      return true
    }
    if (e.key === 'Enter' && e.shiftKey) {
      var it = itemByKey(key)
      if (canExternal(it)) {
        e.preventDefault()
        openExternal(key)
        return true
      }
      return false
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'c' || e.key === 'C')) {
      var sel = window.getSelection && window.getSelection()
      if (sel && String(sel).length) return false
      e.preventDefault()
      copy(key)
      return true
    }
    var run = letterAction(e, key)
    if (!run) return false
    e.preventDefault()
    run()
    return true
  }

  /** P, R and H on a row or in its open menu. */
  function letterAction(e, key) {
    // A held key repeats: H would hide one row after another.
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || !state.data) return null
    switch (String(e.key).toLowerCase()) {
      case 'p': return function () { pin(key, state.data.pins.indexOf(key) < 0) }
      case 'r': return function () { startRename(key) }
      case 'h': return function () { hide(key, !isHidden(key)) }
    }
    return null
  }

  function openMenu(key, anchor) {
    var it = itemByKey(key)
    if (!it) return
    closeMenu(false)
    menuKey = key
    menuAnchor = anchor
    var pinned = state.data.pins.indexOf(key) >= 0
    var m = el('div', 'av-menu')
    m.setAttribute('role', 'menu')
    var head = it.kind === 'claude' ? menuUrl(it.url) : M.fileName(it.filePath)
    var mh = el('div', 'av-menu-head', head)
    mh.title = it.kind === 'claude' ? it.url : (it.filePath || '')
    m.appendChild(mh)
    var defs = it.missing ? [] : [
      { icon: 'split', label: 'Open beside', kbd: '\u21b5', run: function () { open(key, 'beside') } },
      { icon: 'browser', label: 'Open in new tab', kbd: 'Alt \u21b5', run: function () { open(key, 'tab') } }
    ]
    if (canExternal(it)) defs.push({ icon: 'external', label: 'Open in external browser', kbd: 'Shift \u21b5', run: function () { openExternal(key) } })
    defs.push({ icon: 'copy', label: it.kind === 'claude' ? 'Copy link' : 'Copy file path', kbd: 'Ctrl C', run: function () { copy(key) } })
    defs.push('sep')
    defs.push({ icon: 'pin', label: pinned ? 'Unpin' : 'Pin to top', kbd: 'P', run: function () { pin(key, !pinned) } })
    defs.push({ icon: 'pencil', label: 'Rename\u2026', kbd: 'R', run: function () { startRename(key) } })
    var hiddenNow = isHidden(key)
    defs.push({ icon: hiddenNow ? 'eye' : 'eyeoff', label: hiddenNow ? 'Unhide' : 'Hide from list', kbd: 'H', run: function () { hide(key, !hiddenNow) } })
    defs.forEach(function (d) {
      if (d === 'sep') {
        var sp = el('div', 'av-menu-sep')
        sp.setAttribute('role', 'separator')
        m.appendChild(sp)
        return
      }
      var b = el('button', 'av-menu-item')
      b.type = 'button'
      b.setAttribute('role', 'menuitem')
      b.appendChild(AV.icon(d.icon))
      b.appendChild(el('span', null, d.label))
      if (d.kbd) {
        var k = el('kbd', null, d.kbd)
        k.setAttribute('aria-hidden', 'true')
        b.appendChild(k)
      }
      b.addEventListener('click', function () {
        closeMenu(false)
        d.run()
      })
      m.appendChild(b)
    })
    document.body.appendChild(m)
    menuEl = m
    anchor.setAttribute('aria-expanded', 'true')
    var host = anchor.closest('[data-key]')
    if (host) host.classList.add('is-menu')
    // position below the anchor, right-aligned, clamped to the viewport
    var r = anchor.getBoundingClientRect()
    var w = m.offsetWidth
    var h = m.offsetHeight
    var left = Math.max(6, Math.min(window.innerWidth - w - 6, r.right - w))
    var top = r.bottom + 4
    if (top + h > window.innerHeight - 6) top = Math.max(6, r.top - h - 4)
    m.style.left = left + 'px'
    m.style.top = top + 'px'
    m.querySelector('.av-menu-item').focus()
    m.addEventListener('keydown', function (e) {
      // the letters shown in the menu also work while it is open
      var run = letterAction(e, key)
      if (!run) return
      e.preventDefault()
      closeMenu(true)
      run()
    })
  }

  document.addEventListener('pointerdown', function (e) {
    if (menuEl && !menuEl.contains(e.target) && !(menuAnchor && menuAnchor.contains(e.target))) closeMenu(false)
  }, true)
  document.addEventListener('keydown', function (e) {
    if (!menuEl) return
    var items = Array.prototype.slice.call(menuEl.querySelectorAll('.av-menu-item'))
    var i = items.indexOf(document.activeElement)
    if (e.key === 'Escape') {
      e.preventDefault()
      closeMenu(true)
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      items[(i + 1) % items.length].focus()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      items[(i - 1 + items.length) % items.length].focus()
    } else if (e.key === 'Home') {
      e.preventDefault()
      items[0].focus()
    } else if (e.key === 'End') {
      e.preventDefault()
      items[items.length - 1].focus()
    } else if (e.key === 'Tab') {
      closeMenu(false)
    }
  }, true)
  $('av-scroll').addEventListener('scroll', function () { closeMenu(false) })
  window.addEventListener('resize', function () { closeMenu(false) })

  var actions = {
    open: open,
    openExternal: openExternal,
    copy: copy,
    pin: pin,
    select: select,
    menu: openMenu,
    keydown: rowKeydown,
    hide: hide,
    wantThumb: wantThumb
  }

  // ---- controls ----
  function seg(container, opts, current, onPick, iconOnly) {
    container.textContent = ''
    opts.forEach(function (o) {
      var b = el('button')
      b.type = 'button'
      b.setAttribute('role', 'radio')
      b.setAttribute('aria-checked', o.id === current ? 'true' : 'false')
      b.title = o.title || o.label
      if (iconOnly) {
        b.setAttribute('aria-label', o.label)
        b.appendChild(AV.icon(o.id))
      } else {
        b.appendChild(el('span', null, o.label))
        if (o.count != null) b.appendChild(el('span', 'av-n', String(o.count)))
      }
      b.addEventListener('click', function () { if (o.id !== current) onPick(o.id) })
      container.appendChild(b)
    })
  }

  /** The filters now on, for M.filterItems; `over` replaces some. The source filter is for scope 'all' only. */
  function filters(over) {
    var data = state.data || {}
    return Object.assign({
      q: state.q,
      kind: state.kind,
      pinsOnly: state.pinsOnly,
      source: data.scope === 'all' && state.source ? state.source.id : '',
      hidden: data.hidden,
      showHidden: state.showHidden
    }, over)
  }

  function counts() {
    var c = { all: 0, claude: 0, visual: 0 }
    var data = state.data
    if (!data) return c
    M.filterItems(data.items, filters({ kind: 'all' }), data.pins).forEach(function (it) {
      c.all++
      c[it.kind]++
    })
    return c
  }

  function chip(label, on, count, dotClass, onClick, icon) {
    var b = el('button', 'av-chip' + (on ? ' on' : ''))
    b.type = 'button'
    b.setAttribute('aria-pressed', on ? 'true' : 'false')
    if (dotClass) {
      var d = el('span', 'av-dot ' + dotClass)
      b.appendChild(d)
    }
    if (icon) b.appendChild(AV.icon(icon, 'sm'))
    if (label) b.appendChild(el('span', null, label))
    if (count != null) b.appendChild(el('span', 'av-n', String(count)))
    b.addEventListener('click', onClick)
    return b
  }

  var sourceSig = ''
  function renderSourceFilter() {
    var sel = $('av-source')
    var data = state.data
    sel.hidden = state.scope !== 'all' || !data || data.scope !== 'all'
    if (sel.hidden) return
    var list = M.sourceCounts(M.filterItems(data.items, { hidden: data.hidden, showHidden: state.showHidden }))
    var cur = state.source
    // A saved choice with nothing to show right now stays selectable.
    if (cur && !list.some(function (s) { return s.id === cur.id })) list.push({ id: cur.id, kind: 'none', name: cur.name, count: 0 })
    // Rebuilding the options would close an open dropdown: only when they changed.
    var sig = JSON.stringify([list, cur && cur.id])
    if (sig === sourceSig) return
    sourceSig = sig
    sel.textContent = ''
    var option = function (parent, value, label) {
      var o = el('option', null, label)
      o.value = value
      parent.appendChild(o)
    }
    option(sel, '', 'Made anywhere')
    ;[['bot', 'Bots'], ['folder', 'Workspaces and folders'], ['none', 'Other']].forEach(function (g) {
      var of = list.filter(function (s) { return s.kind === g[0] })
      if (!of.length) return
      var og = el('optgroup')
      og.label = g[1]
      of.forEach(function (s) { option(og, s.id, s.name + ' (' + s.count + ')') })
      sel.appendChild(og)
    })
    sel.value = cur ? cur.id : ''
  }

  function renderHeader() {
    var views = availableViews()
    if (views.indexOf(state.view) < 0) state.view = views[0] || 'list'
    var vs = $('av-views')
    vs.hidden = views.length < 2
    seg(vs, views.map(function (id) { return { id: id, label: VIEW_LABELS[id] } }), state.view, function (id) {
      state.view = id
      persist()
      render()
    }, true)

    var rb = $('av-refresh')
    rb.classList.toggle('av-refreshing', state.refreshing || !!(state.data && state.data.indexing))
    rb.disabled = state.refreshing

    var ctx = $('av-ctx')
    ctx.textContent = ''
    var c = state.data && state.data.context
    if (state.scope === 'all') {
      ctx.appendChild(AV.icon('layers', 'sm'))
      ctx.appendChild(el('span', null, 'Every Claude chat on this computer'))
    } else if (c && (c.repoName || c.worktreeName)) {
      ctx.appendChild(AV.icon('branch', 'sm'))
      var s = el('span')
      if (c.repoName) s.appendChild(document.createTextNode(c.repoName + (c.worktreeName ? ' / ' : '')))
      if (c.worktreeName) s.appendChild(el('b', null, c.worktreeName))
      ctx.appendChild(s)
    }

    seg($('av-scope'), [
      { id: 'repo', label: 'This repo', count: state.scopeCounts.repo },
      { id: 'worktree', label: 'This worktree', count: state.scopeCounts.worktree },
      { id: 'all', label: 'All', count: state.scopeCounts.all, title: 'Every Claude chat on this computer, Bots included' }
    ], state.scope, setScope)
    renderSourceFilter()

    var cnt = counts()
    var k = $('av-kinds')
    k.textContent = ''
    var setKind = function (v) { return function () { state.kind = v; persist(); render() } }
    k.appendChild(chip('All', state.kind === 'all', state.data ? cnt.all : null, null, setKind('all')))
    k.appendChild(chip('Artifacts', state.kind === 'claude', state.data ? cnt.claude : null, 'av-kind-claude', setKind('claude')))
    k.appendChild(chip('Visuals', state.kind === 'visual', state.data ? cnt.visual : null, 'av-kind-visual', setKind('visual')))
    var pc = chip('', state.pinsOnly, null, null, function () { state.pinsOnly = !state.pinsOnly; render() }, 'pin')
    pc.classList.add('av-chip-icon')
    pc.title = state.pinsOnly ? 'Showing pinned only' : 'Show pinned only'
    pc.setAttribute('aria-label', 'Pinned only')
    k.appendChild(pc)

    var gb = $('av-groupby')
    gb.hidden = state.view !== 'list'
    if (!gb.hidden) {
      var cur = state.groupBy === 'session' ? 'Session' : 'Date'
      var nxt = state.groupBy === 'session' ? 'date' : 'session'
      gb.textContent = ''
      gb.appendChild(el('span', null, 'Group'))
      gb.appendChild(el('b', null, cur))
      gb.appendChild(AV.icon('chevron', 'sm'))
      gb.title = 'Grouped by ' + cur.toLowerCase() + ' \u2014 click to group by ' + nxt
      gb.setAttribute('aria-label', 'Group by ' + cur.toLowerCase() + '. Activate to group by ' + nxt)
    }
    $('av-q-clear').hidden = !state.q
    $('av-q-kbd').hidden = !!state.q
  }

  var lastFootShown = null
  function renderFooter(shownCount) {
    lastFootShown = shownCount
    var f = $('av-foot')
    var d = state.data
    if (!d || !d.context || (d.scope !== 'all' && !d.context.worktreePath)) { f.hidden = true; return }
    f.hidden = false
    var st = M.syncStatus({ indexing: d.indexing || state.refreshing, lastIndexedAt: d.lastIndexedAt, error: state.requestError, now: Date.now() })
    f.classList.toggle('is-busy', st.tone === 'busy')
    f.classList.toggle('is-err', st.tone === 'err')
    var sync = $('av-foot-sync')
    sync.textContent = st.text
    sync.title = d.lastIndexedAt ? 'Last indexed ' + M.fullTime(d.lastIndexedAt) : ''
    var visible = M.filterItems(d.items, { hidden: d.hidden }).length
    var nHidden = (d.items || []).length - visible
    var total = state.showHidden ? nHidden : visible
    var filtered = shownCount != null && shownCount !== total
    var text = filtered ? shownCount + ' of ' + M.plural(total, 'item') : M.plural(total, 'item')
    if (d.omitted && !state.showHidden) {
      text = filtered ? shownCount + ' of the newest ' + total + ' (' + (total + d.omitted) + ' in all)' : 'Showing the newest ' + total + ' of ' + (total + d.omitted)
    }
    $('av-foot-n').textContent = text
    var hb = $('av-foot-hidden')
    hb.hidden = !nHidden || state.showHidden
    hb.textContent = nHidden + ' hidden'
    hb.title = 'Show the hidden items'
  }

  // ---- main render ----
  /** btns: [{ label, run, primary?, icon? }]. */
  function empty(iconName, title, text, btns) {
    var d = el('div', 'av-empty')
    var ring = el('div', 'av-empty-ring')
    ring.appendChild(AV.icon(iconName, 'lg'))
    d.appendChild(ring)
    d.appendChild(el('h3', null, title))
    d.appendChild(el('p', null, text))
    btns = btns || []
    if (btns.length) {
      var acts = el('div', 'av-empty-acts')
      btns.forEach(function (btn) {
        var b = el('button', 'av-btn' + (btn.primary ? ' av-btn-pri' : ''))
        b.type = 'button'
        if (btn.icon) b.appendChild(AV.icon(btn.icon, 'sm'))
        b.appendChild(document.createTextNode(btn.label))
        b.addEventListener('click', btn.run)
        acts.appendChild(b)
      })
      d.appendChild(acts)
    }
    return d
  }

  function skeleton() {
    var wrap = el('div', 'av-skel-wrap')
    wrap.setAttribute('aria-busy', 'true')
    wrap.setAttribute('aria-label', 'Loading artifacts')
    var rows = [null, 180, 130, 210, null, 150, 190, 120]
    rows.forEach(function (w) {
      var r = el('div', 'av-skel' + (w == null ? ' av-skel-head' : ''))
      if (w == null) {
        r.appendChild(el('i'))
        wrap.appendChild(r)
        return
      }
      r.appendChild(el('i', 'av-sk-kind'))
      var bar = el('i', 'av-sk-text')
      bar.style.maxWidth = w + 'px'
      r.appendChild(bar)
      r.appendChild(el('i', 'av-sk-time'))
      wrap.appendChild(r)
    })
    return wrap
  }

  function setScope(id) {
    if (state.scope === id) return
    state.scope = id
    state.showHidden = false
    state.selectedKey = null
    persist()
    state.loading = !state.data
    load()
    renderHeader()
  }

  var refreshBtn = { label: 'Refresh', icon: 'refresh', run: function () { refresh() } }

  var showAllBtn = { label: 'Show all chats', primary: true, run: function () { setScope('all') } }

  function hiddenNote() {
    var n = el('div', 'av-hidden-note')
    n.appendChild(AV.icon('eyeoff', 'sm'))
    n.appendChild(el('span', null, 'Hidden items'))
    var b = el('button', 'av-btn', 'Back to the list')
    b.type = 'button'
    b.addEventListener('click', function () { setShowHidden(false) })
    n.appendChild(b)
    return n
  }

  function clearFilters() {
    state.q = ''
    state.kind = 'all'
    state.source = null
    state.pinsOnly = false
    $('av-q').value = ''
    persist()
    render()
  }

  function render() {
    var t0 = now()
    try {
      doRender()
      noteWork('render ' + state.view, now() - t0)
    } catch (e) {
      var msg = (e && e.message) || String(e)
      var banner = $('av-banner')
      banner.textContent = ''
      banner.hidden = false
      banner.appendChild(AV.icon('alert', 'sm'))
      banner.appendChild(el('span', null, 'Panel failed to render: ' + msg))
      var r = $('av-root')
      r.textContent = ''
      r.appendChild(empty('alert', 'Panel failed to render', msg))
    }
  }

  function doRender() {
    closeMenu(false)
    var data = state.data
    // Nothing hidden is left in this scope: back to the list.
    if (data && !M.filterItems(data.items, { hidden: data.hidden, showHidden: true }).length) state.showHidden = false
    renderHeader()
    var banner = $('av-banner')
    var message = state.requestError || (data && data.error && data.context && (data.scope === 'all' || data.context.worktreePath) ? data.error : '')
    banner.textContent = ''
    banner.hidden = !message
    if (message) {
      banner.appendChild(AV.icon('alert', 'sm'))
      banner.appendChild(el('span', null, message))
    }

    var scroll = $('av-scroll')
    var top = scroll.scrollTop
    var focusedKey = null
    var focusedCls = null
    var ae = document.activeElement
    if (ae && ae !== document.body && $('av-root').contains(ae)) {
      var host = ae.closest('[data-key]')
      if (host) {
        focusedKey = host.getAttribute('data-key')
        // The same key can appear on several elements (e.g. a pinned pill and its row): remember which.
        focusedCls = host.classList[0] || null
      }
    }
    var root = $('av-root')
    root.textContent = ''

    var ps = M.panelState({ data: data, settled: settled.has(data), requestError: state.requestError, loading: state.loading, query: state.q, kind: state.kind, pinsOnly: state.pinsOnly, source: filters().source, showHidden: state.showHidden })
    renderFooter(null)
    if (ps.state === 'skeleton') { root.appendChild(skeleton()); return }
    if (ps.state === 'error') {
      if (!state.requestError) root.appendChild(empty('alert', 'Nothing to show', ps.message, [refreshBtn]))
      return
    }
    if (ps.state === 'no-workspace') { root.appendChild(empty('branch', ps.title, ps.message, [showAllBtn])); return }
    if (ps.state === 'empty-index') {
      var ctx = data.context || {}
      if (state.scope === 'all') {
        root.appendChild(empty('sparkles', 'Nothing generated yet',
          'claude.ai Artifacts Claude publishes and HTML visuals shown in Orca chats, in any chat on this computer, show up here.',
          [refreshBtn]))
      } else if (state.scope === 'worktree') {
        root.appendChild(empty('sparkles', 'Nothing generated in ' + (ctx.worktreeName || 'this worktree') + ' yet',
          'Artifacts and inline visuals Claude creates in this worktree\u2019s chats show up here.',
          [{ label: 'Show the whole repo', primary: true, run: function () { setScope('repo') } }, refreshBtn]))
      } else {
        root.appendChild(empty('sparkles', 'Nothing generated in ' + (ctx.repoName || 'this repo') + ' yet',
          'claude.ai Artifacts Claude publishes and HTML visuals it shows in Orca chats, in any worktree of this repo, show up here.',
          [refreshBtn]))
      }
      return
    }
    if (ps.state === 'all-hidden') {
      root.appendChild(empty('eyeoff', 'Everything here is hidden', 'You hid every item in this scope. Nothing was deleted.',
        [{ label: 'Show hidden items', primary: true, run: function () { setShowHidden(true) } }]))
      renderFooter(0)
      return
    }
    if (state.showHidden) root.appendChild(hiddenNote())
    if (ps.state === 'no-results') {
      root.appendChild(empty('search', 'No matches', 'Nothing fits the current search and filters.', [{ label: 'Clear filters', primary: true, run: clearFilters }]))
      renderFooter(0)
      return
    }
    var items = M.filterItems(data.items, filters(), data.pins)
    renderFooter(items.length)
    // Views clear the element they render into.
    var viewRoot = root.appendChild(el('div'))
    var view = AV.views[state.view]
    var vm = {
      items: items,
      sessions: data.sessions || {},
      pins: new Set(data.pins || []),
      pinOrder: (data.pins || []).slice(),
      context: data.context,
      scope: state.scope,
      now: Date.now(),
      selectedKey: state.selectedKey,
      query: state.q,
      kind: state.kind,
      groupBy: state.groupBy,
      canOpenExternal: canOpenExternal,
      thumbUrl: thumbUrl,
      thumbReason: thumbReason,
      showHidden: state.showHidden
    }
    try {
      view.render(viewRoot, vm, actions)
    } catch (e) {
      viewRoot.textContent = ''
      viewRoot.appendChild(empty('alert', 'View failed', String((e && e.message) || e)))
    }
    scroll.scrollTop = top
    if (focusedKey) {
      var cand = root.querySelectorAll('[data-key]')
      var firstMatch = null
      var target = null
      for (var i = 0; i < cand.length; i++) {
        var c = cand[i]
        if (c.getAttribute('data-key') !== focusedKey) continue
        if (!(c.tabIndex >= 0 || /^(BUTTON|A)$/.test(c.tagName))) continue
        if (!firstMatch) firstMatch = c
        if (focusedCls && c.classList.contains(focusedCls)) { target = c; break }
      }
      target = target || firstMatch
      if (target) target.focus({ preventScroll: true })
    }
  }

  // ---- wiring ----
  $('av-refresh').appendChild(AV.icon('refresh'))
  $('av-search-icon').appendChild(AV.icon('search'))
  $('av-q-clear').appendChild(AV.icon('x', 'sm'))
  $('av-refresh').addEventListener('click', refresh)
  $('av-source').addEventListener('change', function (e) {
    var o = e.target.selectedOptions[0]
    state.source = o && o.value ? { id: o.value, name: o.textContent.replace(/ \(\d+\)$/, '') } : null
    state.selectedKey = null
    persist()
    render()
  })
  $('av-foot-hidden').addEventListener('click', function () { setShowHidden(true) })
  $('av-groupby').addEventListener('click', function () {
    state.groupBy = state.groupBy === 'session' ? 'date' : 'session'
    persist()
    render()
  })
  var qTimer
  $('av-q').addEventListener('input', function (e) {
    state.q = e.target.value
    clearTimeout(qTimer)
    qTimer = setTimeout(render, 60)
  })
  $('av-q').addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && state.q) {
      e.preventDefault()
      e.target.value = ''
      state.q = ''
      render()
    }
  })
  $('av-q-clear').addEventListener('click', function () {
    $('av-q').value = ''
    state.q = ''
    render()
    $('av-q').focus()
  })
  document.addEventListener('keydown', function (e) {
    if (e.key === '/' && !e.ctrlKey && !e.metaKey && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) {
      e.preventDefault()
      $('av-q').focus()
    }
  })

  if (api && api.plugin && typeof api.plugin.on === 'function') api.plugin.on('artifacts.changed', scheduleLoad)
  else setInterval(function () { if (!document.hidden) load() }, 30000)
  setInterval(function () { if (state.data && !menuEl) render() }, 60000)

  render()
  load()
})()
