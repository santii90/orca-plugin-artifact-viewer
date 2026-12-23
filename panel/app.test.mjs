// The panel shell (app.js) with the real model, a stub view and a tiny stand-in for the DOM.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8')
const fixture = JSON.parse(read('../test/fixtures/list-response.json'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const tick = () => sleep(0)

class Node {
  constructor(tag) {
    this.tag = tag; this.tagName = tag.toUpperCase(); this.children = []; this.attrs = {}; this.on = {}; this.style = {}; this.dataset = {}
    this.className = ''; this.text = ''; this.hidden = false; this.parent = null
  }
  appendChild(n) { n.parent = this; this.children.push(n); return n }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') this.className = String(v) }
  removeAttribute(k) { delete this.attrs[k] }
  getAttribute(k) { return this.attrs[k] ?? null }
  addEventListener(type, fn) { this.on[type] = fn }
  get classList() {
    const has = (c) => this.className.split(' ').includes(c)
    return { add: (c) => { this.className += ' ' + c }, remove: () => {}, contains: has, toggle: () => {} }
  }
  all(cls) { return [...(this.className.split(' ').includes(cls) ? [this] : []), ...this.children.flatMap((c) => c.all(cls))] }
  querySelector(sel) { return this.all(sel.slice(1))[0] ?? null }
  querySelectorAll() { return [] }
  contains(n) { return n === this || this.children.some((c) => c.contains(n)) }
  closest() { return null }
  getBoundingClientRect() { return { top: 0, bottom: 0, right: 0 } }
  focus() {}
  set textContent(t) { this.children = []; this.text = String(t) }
  get textContent() { return this.text + this.children.map((c) => c.textContent).join('') }
}

/** Loads the panel; `answers` maps a request method to what the worker answers. */
async function panel(answers = {}) {
  const byId = new Map()
  const $ = (id) => byId.get(id) ?? byId.set(id, new Node('div')).get(id)
  const requests = []
  const events = {}
  const list = { ...fixture }
  const env = {
    list, requests, events, $,
    actions: null,
    renders: 0
  }
  const document = {
    body: new Node('body'), activeElement: null, hidden: false, visibilityState: 'visible',
    getElementById: $,
    createElement: (tag) => new Node(tag),
    createElementNS: (_, tag) => new Node(tag),
    createTextNode: (t) => Object.assign(new Node('#text'), { text: t }),
    addEventListener() {},
    querySelectorAll: () => []
  }
  const window = {
    document, innerWidth: 300, innerHeight: 600, addEventListener() {},
    orca: {
      plugin: {
        on: (name, fn) => { events[name] = fn },
        request: async (method, params) => {
          requests.push([method, params])
          if (method === 'artifacts.list') return structuredClone(env.list)
          return answers[method] ?? { ok: true }
        }
      }
    }
  }
  const context = vm.createContext({
    window, document, console, navigator: {},
    localStorage: { getItem: () => null, setItem() {} },
    // unref: the panel's toasts and rechecks must not keep the test alive
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref(); return t },
    clearTimeout,
    setInterval: () => 0
  })
  vm.runInContext(read('./model.js'), context)
  window.AV.views = { list: { render: (root, _vm, actions) => { env.actions = actions; env.renders++ } } }
  vm.runInContext(read('./app.js'), context)
  await tick()
  env.sent = (method) => requests.filter(([m]) => m === method)
  env.changed = async () => { events['artifacts.changed'](); await sleep(450) }
  env.body = document.body
  return env
}

const key = fixture.items[2].key
const press = (p, letter, extra = {}) =>
  p.actions.keydown({ key: letter, repeat: false, preventDefault() {}, ...extra }, key, new Node('button'))

test('a held letter changes one thing only', async () => {
  const p = await panel({ 'artifacts.hide': { hidden: [] }, 'artifacts.pin': { pins: [] } })
  for (const letter of ['h', 'p']) for (let i = 0; i < 5; i++) press(p, letter, { repeat: true })
  await tick()
  assert.equal(p.sent('artifacts.hide').length + p.sent('artifacts.pin').length, 0)
  press(p, 'h')
  press(p, 'p')
  assert.equal(p.sent('artifacts.hide').length, 1)
  assert.equal(p.sent('artifacts.pin').length, 1)
})

test('opening away from the focused worktree says where the tab is', async () => {
  const away = await panel({ 'artifacts.open': { ok: true, openedIn: 'Demo Bot' } })
  away.actions.open(key)
  await tick()
  assert.equal(away.$('av-toast').textContent, 'Opened in Demo Bot')
  const here = await panel({ 'artifacts.open': { ok: true } })
  here.actions.open(key)
  await tick()
  assert.equal(here.$('av-toast').textContent, '')
})

test('the footer says when older items were left out', async () => {
  const p = await panel()
  const n = p.list.items.length
  assert.equal(p.$('av-foot-n').textContent, n + ' items')
  p.list.omitted = 6
  await p.changed()
  assert.equal(p.$('av-foot-n').textContent, 'Showing the newest ' + n + ' of ' + (n + 6))
})

test('a workspace on another computer is titled as such', async () => {
  const p = await panel()
  Object.assign(p.list, { items: [], context: { worktreePath: null, worktrees: [] }, error: 'Elsewhere.', remote: true })
  await p.changed()
  assert.match(p.$('av-root').textContent, /Workspace on another computer/)
})

test('items found by a running scan do not close the open menu', async () => {
  const p = await panel()
  p.actions.menu(key, new Node('button'))
  const menu = () => p.body.all('av-menu').length
  assert.equal(menu(), 1)
  const before = p.renders
  Object.assign(p.list, { indexing: true, items: p.list.items.slice(1) })
  await p.changed()
  assert.equal(menu(), 1)
  assert.equal(p.renders, before)
})
