import { test, assert } from 'orca/testing'
import { fitAnswer, MAX_ANSWER_BYTES, SENT_VERSIONS, slimItem, type FullAnswer } from './answer.ts'
import type { Item, ItemVersion, SessionRef } from './types.ts'

const version = (n: number, sessionId: string): ItemVersion => ({ at: n, sessionId, action: n === 1 ? 'create' : 'update', version: `v${n}` })
const item = (key: string, extra: Partial<Item> = {}): Item => ({
  key, kind: 'claude', url: `https://claude.ai/artifact/${key}`, title: key, firstSeenAt: 1, updatedAt: 2, publishCount: 1,
  versions: [], sessionIds: [], lastCwd: '/w', ...extra
})
const session = (sessionId: string): SessionRef => ({ sessionId, cwd: '/w', firstAt: 1, lastAt: 2, transcriptPath: '/t/x.jsonl' })
const answer = (items: Item[], extra: Partial<FullAnswer> = {}): FullAnswer => ({
  rev: 1, indexing: false, scope: 'all', context: { worktreePath: null, worktreeName: null, repoName: null, worktrees: [] },
  items, sessions: {}, pins: [], hidden: [], lastIndexedAt: null, ...extra
})

test('the answer leaves out what the panel never reads', () => {
  const res = fitAnswer(answer([item('a', { versions: [version(1, 's')], sessionIds: ['s'] })], { sessions: { s: session('s') } }))
  assert.deepEqual(res.sessions.s, { sessionId: 's', cwd: '/w', lastAt: 2 })
  assert.equal('firstSeenAt' in res.items[0], false)
  assert.deepEqual(res.items[0].versions, [{ at: 1, sessionId: 's', action: 'create' }])
  assert.equal(res.omitted, undefined)
})

test('only the newest versions are sent, with the full counts of the chats that lost some', () => {
  const versions = [version(1, 'a'), version(2, 'b'), version(3, 'b'), ...[4, 5, 6, 7].map((n) => version(n, n < 6 ? 'b' : 'c'))]
  const slim = slimItem(item('x', { versions, publishCount: 7 }))
  assert.deepEqual(slim.versions.map((v) => v.at), [4, 5, 6, 7])
  assert.equal(slim.versions.length, SENT_VERSIONS)
  assert.deepEqual(slim.sessionVersions, { a: { count: 1, action: 'create' }, b: { count: 4, action: 'update' } })
  assert.equal(slimItem(item('y', { versions: versions.slice(0, 4) })).sessionVersions, undefined)
})

test('over the limit the oldest go, pinned ones stay, and the bytes are UTF-8 ones', () => {
  // newest first, as the worker hands them over; 3 bytes per character
  const items = Array.from({ length: 1000 }, (_, i) => item(`k${i}`, { title: '漢'.repeat(400), sessionIds: [`s${i}`] }))
  const sessions = Object.fromEntries(items.map((_, i) => [`s${i}`, session(`s${i}`)]))
  const res = fitAnswer(answer(items, { sessions, pins: ['k999'], hidden: ['k998'] }))
  const size = Buffer.byteLength(JSON.stringify(res))
  assert.ok(size <= MAX_ANSWER_BYTES, `${size} bytes`)
  assert.ok(size > MAX_ANSWER_BYTES - 4096, `${size} bytes`)
  const keys = res.items.map((i) => i.key)
  const n = keys.length - 1
  assert.deepEqual(keys, [...items.slice(0, n).map((i) => i.key), 'k999'])
  assert.equal(Object.keys(res.sessions).length, keys.length)
  assert.equal(res.omitted, 1000 - keys.length - 1) // the hidden one is not counted
})
