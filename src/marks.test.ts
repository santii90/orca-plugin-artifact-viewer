import { test, assert } from 'orca/testing'
import { applyTitles, asKeys, asTitles, cleanTitle, MAX_HIDDEN, MAX_TITLE_LEN, MAX_TITLES, MAX_TITLES_BYTES, setHidden, setTitle } from './marks.ts'
import type { Item } from './types.ts'

const it = (key: string, title: string): Item => ({
  key, kind: 'claude', url: `https://claude.ai/artifact/${key}`, title, firstSeenAt: 1, updatedAt: 1, publishCount: 1, versions: [], sessionIds: [], lastCwd: ''
})
const obj = (m: Map<string, string>) => Object.fromEntries(m)

test('stored values of the wrong shape are dropped', () => {
  assert.deepEqual(asKeys(['a', 3, '', null, 'b', 'x'.repeat(501)]), ['a', 'b'])
  assert.deepEqual(asKeys('a'), [])
  assert.deepEqual(obj(asTitles({ a: ' x ', b: 3, c: '   ' })), { a: 'x' })
  for (const bad of [null, 'x', ['x']]) assert.equal(asTitles(bad).size, 0)
})

test('cleanTitle: one trimmed line, capped without splitting a character', () => {
  assert.equal(cleanTitle('  a\tb\n\u0000c  '), 'a b c')
  assert.equal(cleanTitle('x'.repeat(300)).length, MAX_TITLE_LEN)
  assert.equal(cleanTitle('\u{1F600}'.repeat(300)), '\u{1F600}'.repeat(MAX_TITLE_LEN))
})

test('setHidden adds once, removes and drops the oldest beyond the cap', () => {
  assert.deepEqual(setHidden(['a', 'b'], 'a', true), ['b', 'a'])
  assert.deepEqual(setHidden(['a', 'b'], 'a', false), ['b'])
  const next = setHidden(Array.from({ length: MAX_HIDDEN }, (_, i) => `k${i}`), 'new', true)
  assert.deepEqual([next.length, next[0], next[next.length - 1]], [MAX_HIDDEN, 'k1', 'new'])
})

test('setTitle sets, resets on empty or the original, and is capped; applyTitles keeps the original', () => {
  const one = setTitle(new Map(), 'a', 'New', 'Old')
  assert.deepEqual(obj(one), { a: 'New' })
  assert.deepEqual(obj(setTitle(one, 'a', '', 'Old')), {})
  assert.deepEqual(obj(setTitle(one, 'a', 'Old', 'Old')), {})
  const full = new Map(Array.from({ length: MAX_TITLES }, (_, i) => [`k${i}`, 't'] as [string, string]))
  const next = setTitle(full, 'new', 'T')
  assert.deepEqual([next.size, next.has('k0'), next.get('new')], [MAX_TITLES, false, 'T'])
  const out = applyTitles([it('a', 'Old'), it('b', 'B')], one)
  assert.deepEqual(out.map((i) => [i.title, i.originalTitle]), [['New', 'Old'], ['B', undefined]])
})

test('setTitle keeps the stored value under 256 KiB of UTF-8; the oldest go and the newest stays', () => {
  const long = '漢'.repeat(MAX_TITLE_LEN) // 600 bytes
  const full = new Map(Array.from({ length: 1000 }, (_, i) => [`claude:${i}`, long] as [string, string]))
  const next = setTitle(full, 'claude:new', long)
  const size = Buffer.byteLength(JSON.stringify(Object.fromEntries(next)))
  assert.ok(size <= MAX_TITLES_BYTES && MAX_TITLES_BYTES < 256 * 1024, `${size} bytes`)
  assert.ok(size > MAX_TITLES_BYTES - 1024, `${size} bytes`)
  assert.deepEqual([next.get('claude:new'), next.has('claude:0'), next.has('claude:999')], [long, false, true])
})
