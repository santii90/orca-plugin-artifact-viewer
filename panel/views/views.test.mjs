import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'

const require = createRequire(import.meta.url)
const fixture = JSON.parse(readFileSync(new URL('../../test/fixtures/list-response.json', import.meta.url), 'utf8'))

// Minimal stub of the contract's AV.model (the real one is written in parallel).
globalThis.AV = {
  model: {
    relTime: (ms, now) => Math.round((now - ms) / 3600000) + 'h',
    fullTime: (ms) => new Date(ms).toISOString(),
    hostOf: (u) => new URL(u).host,
    titleTip: (it) => it.title,
    versionBadge: (it) => (it.publishCount > 1 ? 'v' + it.publishCount : ''),
    dateBucket: (ms, now) => (now - ms < 86400000 ? 'today' : now - ms < 7 * 86400000 ? 'week' : 'older'),
    worktreeLabel: (cwd, wts) => {
      const w = (wts || []).find((x) => cwd.toLowerCase().startsWith(x.path.toLowerCase()))
      return w ? w.name : ''
    },
    groupBySession(items, sessions) {
      const by = new Map()
      for (const it of items) {
        const sid = it.versions[it.versions.length - 1].sessionId
        if (!by.has(sid)) by.set(sid, { sessionId: sid, session: sessions[sid], items: [], lastAt: 0 })
        const g = by.get(sid)
        g.items.push(it)
        g.lastAt = Math.max(g.lastAt, it.updatedAt)
      }
      return [...by.values()].sort((a, b) => b.lastAt - a.lastAt)
    }
  }
}

const cards = require('./cards.js')
const sessions = require('./sessions.js')

const now = 1795000000000
const vm = (over = {}) => ({
  items: fixture.items,
  sessions: fixture.sessions,
  pins: new Set(fixture.pins),
  context: fixture.context,
  scope: 'repo',
  now,
  selectedKey: null,
  query: '',
  kind: 'all',
  groupBy: 'date',
  ...over
})

test('registers views on AV.views', () => {
  assert.equal(globalThis.AV.views.cards.id, 'cards')
  assert.equal(globalThis.AV.views.cards.label, 'Cards')
  assert.equal(globalThis.AV.views.sessions.id, 'sessions')
  assert.equal(typeof globalThis.AV.views.sessions.render, 'function')
})

test('cards: pinned split from grid, every item once', () => {
  const l = cards.layout(vm())
  assert.deepEqual(l.pinned.map((c) => c.key), fixture.pins)
  assert.equal(l.pinned.length + l.cards.length, fixture.items.length)
  assert.ok(l.pinned.every((c) => c.pinned))
})

test('cards: every card has a generated cover; thumbUrl comes from vm.thumbUrl', () => {
  const l = cards.layout(vm())
  const all = [...l.pinned, ...l.cards]
  assert.ok(all.every((c) => c.cover.type === 'generated' && c.thumbUrl === null))
  const claude = all.find((c) => c.kind === 'claude')
  assert.equal(claude.cover.host, 'claude.ai')
  assert.equal(claude.cover.icon, 'artifact')
  assert.equal(all.find((c) => c.key === 'claude:Cnv4sDemoSlug0000000001').cover.tag, '')
  const vis = all.find((c) => c.kind === 'visual')
  assert.equal(vis.cover.icon, 'visual')
  assert.equal(vis.cover.host, 'local file')
  const l2 = cards.layout(vm({ thumbUrl: (k) => (k === vis.key ? 'data:image/jpeg;base64,AAAA' : null) }))
  const all2 = [...l2.pinned, ...l2.cards]
  assert.equal(all2.find((c) => c.key === vis.key).thumbUrl, 'data:image/jpeg;base64,AAAA')
  assert.equal(all2.filter((c) => c.thumbUrl).length, 1)
})

test('cards: type tag maps known words', () => {
  assert.equal(cards.typeTag({ kind: 'claude', artifactType: 'https://claude.ai/types/deck' }), 'Deck')
  assert.equal(cards.typeTag({ kind: 'claude', artifactType: 'https://claude.ai/types/opaque' }), '')
  assert.equal(cards.typeTag({ kind: 'visual', artifactType: 'deck' }), '')
})

test('cards: cover seed is deterministic and key-dependent', () => {
  assert.deepEqual(cards.coverSeed('a'), cards.coverSeed('a'))
  assert.notDeepEqual(cards.coverSeed('a'), cards.coverSeed('b'))
  const s = cards.coverSeed('claude:x')
  assert.ok(s.hue >= 0 && s.hue < 360 && s.hue2 >= 0 && s.hue2 < 360)
})

test('cards: meta and selection', () => {
  const l = cards.layout(vm({ selectedKey: fixture.items[0].key }))
  const c = [...l.pinned, ...l.cards].find((x) => x.key === fixture.items[0].key)
  assert.equal(c.selected, true)
  assert.equal(c.meta.version, 'v4')
  assert.equal(c.meta.worktree, 'roleplay-0.16')
})

test('cards: empty items yields empty layout', () => {
  assert.deepEqual(cards.layout(vm({ items: [] })), { pinned: [], cards: [] })
})

test('sessions: groups, headers and compact flag', () => {
  sessions.collapsed.clear()
  const l = sessions.layout(vm())
  const total = l.groups.reduce((n, g) => n + g.rows.length, 0)
  assert.equal(total, fixture.items.length)
  for (const g of l.groups) assert.equal(g.compact, g.rows.length === 1)
  const wt = l.groups.find((g) => g.sessionId === 's-wt-1')
  assert.equal(wt.title, 'Ajustes 0.16 del canvas')
  assert.equal(wt.entrypoint, 'orca')
  assert.equal(wt.branch, 'roleplay-0.16')
  assert.equal(wt.count, wt.rows.length)
})

test('sessions: untitled fallback', () => {
  const v = vm({ sessions: {} })
  const l = sessions.layout(v)
  assert.ok(l.groups.every((g) => g.title === 'Untitled session'))
})

test('sessions: version dots only for this session, latest flagged', () => {
  const l = sessions.layout(vm())
  const wt = l.groups.find((g) => g.sessionId === 's-wt-1')
  const row = wt.rows.find((r) => r.key === 'claude:Cnv4sDemoSlug0000000001')
  assert.equal(row.dots.length, 2) // 2 of 4 versions belong to s-wt-1
  assert.deepEqual(row.dots.map((d) => d.latest), [false, true])
  assert.ok(row.dots[0].label.includes('Updated'))
})

test('sessions: selected row expands history newest first with foreign session titles', () => {
  const key = 'claude:Cnv4sDemoSlug0000000001'
  const l = sessions.layout(vm({ selectedKey: key }))
  const wt = l.groups.find((g) => g.sessionId === 's-wt-1')
  const row = wt.rows.find((r) => r.key === key)
  assert.equal(row.selected, true)
  assert.equal(row.history.length, 4)
  assert.equal(row.history[0].fullTime, new Date(1794950000000).toISOString())
  assert.equal(row.history[0].session, '') // same session as group
  assert.equal(row.history[3].session, fixture.sessions['s-main-1'].title)
  assert.equal(row.history[3].actionLabel, 'Created')
  const other = wt.rows.find((r) => r.key !== key)
  assert.equal(other?.history ?? null, null)
})

test('sessions: collapsed state kept in module map, not applied to compact groups', () => {
  sessions.collapsed.clear()
  const multi = sessions.layout(vm()).groups.find((g) => !g.compact)
  const single = sessions.layout(vm()).groups.find((g) => g.compact)
  if (multi) sessions.collapsed.set(multi.sessionId, true)
  if (single) sessions.collapsed.set(single.sessionId, true)
  const l = sessions.layout(vm())
  if (multi) assert.equal(l.groups.find((g) => g.sessionId === multi.sessionId).collapsed, true)
  if (single) assert.equal(l.groups.find((g) => g.sessionId === single.sessionId).collapsed, false)
  sessions.collapsed.clear()
})

test('cards: pinned follow the pin order; covers pick a kind template', () => {
  const two = [fixture.items[2].key, fixture.items[0].key]
  const l = cards.layout(vm({ pins: new Set(two), pinOrder: two }))
  assert.deepEqual(l.pinned.map((c) => c.key), two)
  const all = [...l.pinned, ...l.cards]
  for (const c of all) {
    const allowed = c.kind === 'visual' ? ['bars', 'area', 'flow'] : ['frames', 'dash', 'timeline', 'doc']
    assert.ok(allowed.includes(c.cover.template), c.cover.template)
  }
  // meta.source prefers the latest session title, falls back to the worktree
  const first = all.find((c) => c.key === fixture.items[0].key)
  const ids = fixture.items[0].sessionIds
  assert.equal(first.meta.source, fixture.sessions[ids[ids.length - 1]].title)
  const noSess = cards.layout(vm({ sessions: {} }))
  assert.equal([...noSess.pinned, ...noSess.cards].find((c) => c.key === fixture.items[0].key).meta.source, 'roleplay-0.16')
})

test('sessions: every group has header data (bucket, current worktree, compact one-liners)', () => {
  sessions.collapsed.clear()
  const l = sessions.layout(vm())
  for (const g of l.groups) {
    assert.ok(['today', 'week', 'older'].includes(g.bucket))
    assert.equal(typeof g.title, 'string')
    assert.equal(typeof g.time, 'string')
  }
  const wt = l.groups.find((g) => g.sessionId === 's-wt-1')
  assert.equal(wt.current, true) // its cwd is the focused worktree
  const main = l.groups.find((g) => g.sessionId === 's-main-1')
  if (main) assert.equal(main.current, false)
})

test('sessions: rows carry pin, file and version count; history is numbered newest first', () => {
  const key = 'claude:Cnv4sDemoSlug0000000001'
  const l = sessions.layout(vm({ selectedKey: key }))
  const wt = l.groups.find((g) => g.sessionId === 's-wt-1')
  const row = wt.rows.find((r) => r.key === key)
  assert.equal(row.pinned, true)
  assert.equal(row.versionCount, 4)
  assert.deepEqual(row.history.map((h) => h.n), [4, 3, 2, 1])
  const vis = wt.rows.find((r) => r.kind === 'visual')
  assert.equal(vis.file, 'latency-by-region-7c1e.html')
  assert.equal(vis.pinned, false)
})

// ---- every view renders the same item states (real model, tiny stand-in for the DOM) ----

function fakeDocument() {
  class Node {
    constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.on = {}; this.dataset = {}; this.className = ''; this.title = ''; this.text = '' }
    appendChild(n) { this.children.push(n); return n }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') this.className = String(v) }
    addEventListener(type, fn) { this.on[type] = fn }
    get classList() { return { add: (c) => { this.className += ' ' + c } } }
    get firstChild() { return this.children[0] ?? null }
    set textContent(t) { this.children = []; this.text = String(t) }
    get textContent() { return this.text + this.children.map((c) => c.textContent).join('') }
    all(cls) { return [...(this.className.split(' ').includes(cls) ? [this] : []), ...this.children.flatMap((c) => c.all(cls))] }
  }
  const make = (tag) => new Node(tag)
  return { createElement: make, createElementNS: (_, tag) => make(tag), createTextNode: (t) => { const n = make('#text'); n.text = t; return n } }
}

function renderAll(over) {
  globalThis.window = globalThis
  globalThis.document = fakeDocument()
  require('../model.js') // from here on AV.model is the real one
  require('./list.js')
  const calls = []
  const actions = { hide: (...a) => calls.push(['hide', ...a]), open() {}, select() {}, copy() {}, menu() {} }
  return ['list', 'cards', 'sessions'].map((id) => {
    const root = document.createElement('div')
    globalThis.AV.views[id].render(root, vm(over), actions)
    return { id, root, calls }
  })
}
const bot = { id: 'bot:helper', kind: 'bot', name: 'Demo Bot' }
const orphan = {
  ...fixture.items[1], key: 'visual:abcdef0123456789/lone.html', title: 'Lone chart', versions: [], sessionIds: [], lastCwd: '',
  orphan: true, source: { id: 'none', kind: 'none', name: 'No transcript' }
}

test('all views: a missing visual is greyed and says so; the others are not', () => {
  const items = fixture.items.map((i) => (i.kind === 'visual' ? { ...i, missing: true } : i))
  for (const { id, root } of renderAll({ items, pins: new Set() })) {
    assert.equal(root.all('is-missing').length, 1, id)
    assert.deepEqual(root.all('av-gone').map((n) => n.textContent), ['File missing'], id)
  }
  for (const { id, root } of renderAll({})) assert.equal(root.all('is-missing').length + root.all('av-gone').length, 0, id)
})

test('all views: scope "all" shows where items were made; other scopes do not', () => {
  const sessionsOf = (source) => Object.fromEntries(Object.entries(fixture.sessions).map(([k, s]) => [k, { ...s, source }]))
  const items = [...fixture.items.map((i) => ({ ...i, source: bot })), orphan]
  for (const { id, root } of renderAll({ items, sessions: sessionsOf(bot), scope: 'all' })) {
    const names = new Set(root.all('av-src').map((n) => n.textContent))
    assert.ok(names.has('Demo Bot'), id)
    assert.match(root.textContent, /Lone chart/, id)
    assert.match(root.textContent, /No transcript/, id)
  }
  for (const { id, root } of renderAll({})) assert.equal(root.all('av-src').length, 0, id)
})

test('all views: the hidden view gives every item a way back', () => {
  for (const { id, root, calls } of renderAll({ items: [fixture.items[2]], showHidden: true })) {
    const buttons = root.all('av-unhide')
    assert.equal(buttons.length, 1, id)
    buttons[0].on.click({ stopPropagation() {} })
    assert.deepEqual(calls.splice(0), [['hide', fixture.items[2].key, false]], id)
  }
  for (const { id, root } of renderAll({})) assert.equal(root.all('av-unhide').length, 0, id)
})

test('all views: a renamed item keeps its original title in the tooltip', () => {
  const items = [{ ...fixture.items[2], title: 'My name', originalTitle: 'Found name' }]
  const tips = (n) => [n.title, ...n.children.flatMap(tips)]
  for (const { id, root } of renderAll({ items })) {
    assert.match(root.textContent, /My name/, id)
    assert.ok(tips(root).some((t) => /Original title: Found name/.test(t)), id)
  }
})

test('sessions: versions left out by the worker still count, in the row and in the trail', () => {
  globalThis.window = globalThis
  globalThis.document = fakeDocument()
  sessions.collapsed.clear()
  const key = 'claude:Cnv4sDemoSlug0000000001'
  const item = {
    ...fixture.items[0], publishCount: 9, versions: fixture.items[0].versions.slice(-4),
    sessionVersions: { 's-wt-1': { count: 6, action: 'update' }, 's-main-1': { count: 3, action: 'create' } }
  }
  const v = vm({ items: [item], selectedKey: key })
  const rows = Object.fromEntries(sessions.layout(v).groups.map((g) => [g.sessionId, g.rows[0]]))
  assert.deepEqual([rows['s-wt-1'].updates, rows['s-main-1'].updates, rows['s-main-1'].firstAction], [6, 3, 'create'])
  assert.equal(rows['s-wt-1'].versionCount, 9)
  const root = document.createElement('div')
  sessions.view.render(root, v, { select() {}, open() {}, copy() {}, menu() {}, hide() {} })
  assert.match(root.textContent, /6 updates/)
  assert.match(root.textContent, /\+ 5 earlier versions/)
})
