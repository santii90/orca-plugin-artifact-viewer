import { test, assert, mockHost, mountWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createWorker, type IndexerLike, type IndexerOpts } from './worker.ts'
import { CliError } from './cli.ts'
import type { PathsEnv } from './paths.ts'
import type { Item } from './types.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { CaptureIo } from './thumbs.ts'

const rows = [
  { id: 'w1', kind: 'worktree', name: 'main', projectId: 'p1', path: 'C:/dev/app', branch: 'refs/heads/main', hostId: 'local' },
  { id: 'w2', kind: 'worktree', name: 'feat', projectId: 'p1', path: 'C:/wt/feat', branch: 'refs/heads/feat', hostId: 'local' }
]

const item = (key: string, url: string): Item => ({
  key, kind: 'claude', url, title: key, firstSeenAt: 1, updatedAt: 2, publishCount: 1, versions: [], sessionIds: [], lastCwd: 'C:/dev/app'
})

type ScanResult = { failed?: number; cacheWriteError?: string }

function fakeIndexer() {
  const state = {
    scans: [] as { roots: string[] | null; finish(changed?: boolean, extra?: ScanResult): void; fail(e: Error): void; signal?: AbortSignal; progress?: () => void }[],
    rev: 1,
    cleared: 0,
    items: [item('claude:a', 'https://claude.ai/code/artifact/a'), item('visual:c/x.html', 'file:///C:/x.html')]
  }
  const indexer: IndexerLike = {
    async load() {},
    scan(roots, signal, progress) {
      return new Promise((resolve, reject) => {
        state.scans.push({
          roots,
          signal,
          progress,
          finish: (changed = true, extra = {}) => {
            if (changed) state.rev++
            resolve({ changed, filesRead: 1, ...extra })
          },
          fail: reject
        })
      })
    },
    query: () => ({ items: state.items, sessions: {} }),
    async clear() {
      state.cleared++
    },
    get rev() {
      return state.rev
    },
    get lastIndexedAt() {
      return null
    }
  }
  return { indexer, state }
}

type SetupOpts = {
  runCli?: (args: string[]) => Promise<unknown>
  ctx?: unknown
  settings?: Record<string, string | boolean>
  /** Projects folders that exist (default: ~/.claude/projects). */
  existing?: string[]
  query?: IndexerLike['query']
  /** Extra host method overrides. */
  results?: Record<string, unknown>
  thumbIo?: { io?: CaptureIo }
  thumbsDir?: string
  chatScratchDir?: string
  /** Text files the worker may read (bot.json). */
  files?: Record<string, string>
  progressMs?: number
}

async function setup(opts: SetupOpts = {}) {
  const fx = fakeIndexer()
  if (opts.query) fx.indexer.query = opts.query
  const cliCalls: { args: string[]; timeout: number; cliPath?: string }[] = []
  const created: IndexerOpts[] = []
  const existing = new Set<string>(opts.existing ?? ['/home/u/.claude/projects'])
  const pathsEnv: PathsEnv = {
    home: '/home/u',
    platform: 'linux',
    env: {},
    exists: (p) => existing.has(p),
    readText: (p) => opts.files?.[p] ?? null
  }
  let killed = 0
  const w = createWorker({
    createIndexer: (o) => {
      created.push(o)
      return fx.indexer
    },
    runCli: async (args, timeout, cliPath) => {
      cliCalls.push({ args, timeout, cliPath })
      return opts.runCli ? opts.runCli(args) : {}
    },
    killCli: () => void killed++,
    config: { throttleMs: 20, debounceMs: 30, staleMs: 60_000, ...(opts.progressMs === undefined ? {} : { progressMs: opts.progressMs }) },
    pathsEnv,
    thumbsDir: opts.thumbsDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'worker-thumbs-')),
    thumbIo: opts.thumbIo,
    chatScratchDir: opts.chatScratchDir ?? path.join(os.tmpdir(), 'no-such-chat-scratch')
  })
  const host = mockHost({
    results: {
      'workspace.readContext': opts.ctx === undefined ? { workspaceId: 'w1', branch: 'main', displayName: 'main', terminals: [] } : opts.ctx,
      'workspace.list': { workspaces: rows, truncated: false },
      ...opts.results
    },
    settings: opts.settings
  })
  let orca!: OrcaWorkerApi
  const worker = await mountWorker(
    {
      default: (o: OrcaWorkerApi) => {
        orca = o
        return w.activate(o)
      },
      deactivate: w.deactivate
    },
    { host }
  )
  return { fx, cliCalls, worker, host, w, orca, created, existing, killed: () => killed }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > end) throw new Error('waitFor timed out')
    await sleep(5)
  }
}

type Post = { event: string; payload?: unknown }
const lastIndexing = (posts: readonly Post[]): boolean | undefined =>
  (posts[posts.length - 1]?.payload as { indexing?: boolean } | undefined)?.indexing
const idle = (posts: readonly Post[]) => () => lastIndexing(posts) === false

test('list answers at once while the scan is pending, then posts changed', async () => {
  const { fx, worker } = await setup()
  const res = await worker.request('artifacts.list', { scope: 'repo' })
  assert.equal(res.indexing, true)
  assert.equal(res.items.length, 2)
  assert.deepEqual(res.context.worktrees.map((w) => w.path), ['C:/dev/app', 'C:/wt/feat'])
  assert.deepEqual(fx.state.scans[0].roots, ['C:/dev/app', 'C:/wt/feat'])
  assert.ok(worker.posts.some((p) => (p.payload as { indexing: boolean }).indexing === true)) // scan-start post
  fx.state.scans[0].finish()
  await waitFor(idle(worker.posts))
  const last = worker.posts[worker.posts.length - 1].payload as { rev: number; indexing: boolean }
  assert.equal(last.indexing, false)
  assert.equal(last.rev, 2)
  await worker.deactivate()
})

test('a second list does not start another scan while fresh', async () => {
  const { fx, worker } = await setup()
  await worker.request('artifacts.list', { scope: 'repo' })
  fx.state.scans[0].finish()
  await waitFor(idle(worker.posts))
  const res = await worker.request('artifacts.list', { scope: 'worktree' })
  assert.equal(res.indexing, false)
  assert.equal(fx.state.scans.length, 1)
  await worker.deactivate()
})

test('list without a focused workspace returns an error response, not a throw', async () => {
  const { worker } = await setup({ ctx: null })
  const res = await worker.request('artifacts.list', { scope: 'repo' })
  assert.equal(res.error, 'No workspace focused')
  assert.deepEqual(res.items, [])
  await worker.deactivate()
})

test('list rejects an invalid scope', async () => {
  const { worker } = await setup()
  await assert.rejects(worker.request('artifacts.list', { scope: 'nope' } as never), /scope/)
  await worker.deactivate()
})

test('open builds the exact CLI args for the focused worktree', async () => {
  const { worker, cliCalls } = await setup()
  const r = await worker.request('artifacts.open', { key: 'claude:a' })
  assert.deepEqual(r, { ok: true })
  assert.deepEqual(cliCalls[0].args, ['tab', 'create', '--url', 'https://claude.ai/code/artifact/a', '--worktree', 'path:C:/dev/app'])
  assert.equal(cliCalls[0].timeout, 15000)
  const v = await worker.request('artifacts.open', { key: 'visual:c/x.html' })
  assert.deepEqual(v, { ok: true })
  assert.equal(cliCalls[1].args[3], 'file:///C:/x.html')
  await worker.deactivate()
})

test('open focuses the created tab; a failed focus still counts as opened', async () => {
  const ok = await setup({ runCli: async (args) => (args[1] === 'create' ? { browserPageId: 'page-3' } : { switched: 1 }) })
  assert.deepEqual(await ok.worker.request('artifacts.open', { key: 'visual:c/x.html' }), { ok: true })
  assert.deepEqual(ok.cliCalls.map((c) => c.args.slice(0, 2).join(' ')), ['tab create', 'tab switch'])
  assert.deepEqual(ok.cliCalls[1].args, ['tab', 'switch', '--page', 'page-3', '--worktree', 'path:C:/dev/app', '--focus'])
  await ok.worker.deactivate()

  const bad = await setup({
    runCli: async (args) => {
      if (args[1] === 'create') return { browserPageId: 'page-4' }
      throw new CliError('cli_failed', 'no such tab')
    }
  })
  assert.deepEqual(await bad.worker.request('artifacts.open', { key: 'visual:c/x.html' }), { ok: true })
  await bad.worker.deactivate()
})

test('open beside splits right; an unknown mode is rejected before the CLI', async () => {
  const s = await setup({ runCli: async (args) => (args[1] === 'create' ? { browserPageId: 'page-5' } : { switched: 1 }) })
  assert.deepEqual(await s.worker.request('artifacts.open', { key: 'visual:c/x.html', mode: 'beside' }), { ok: true })
  assert.deepEqual(s.cliCalls[0].args.slice(-2), ['--split', 'right'])
  assert.equal(s.cliCalls[1].args[1], 'switch')
  const before = s.cliCalls.length
  await assert.rejects(s.worker.request('artifacts.open', { key: 'visual:c/x.html', mode: 'float' } as never), /mode/)
  assert.equal(s.cliCalls.length, before)
  await s.worker.deactivate()
})

test('open passes CLI error messages through as reasons', async () => {
  const hint = 'Orca CLI not found. Set its path in the plugin settings ("Orca CLI path").'
  const missing = await setup({ runCli: async () => { throw new CliError('cli_not_found', hint) } })
  assert.deepEqual(await missing.worker.request('artifacts.open', { key: 'claude:a' }), { ok: false, reason: hint })
  const failed = await setup({ runCli: async () => { throw new CliError('cli_failed', 'worktree not found', true) } })
  assert.deepEqual(await failed.worker.request('artifacts.open', { key: 'claude:a' }), { ok: false, reason: 'worktree not found' })
  const r3 = await failed.worker.request('artifacts.open', { key: 'claude:zzz' })
  assert.equal(r3.ok, false)
  assert.equal(failed.cliCalls.length, 1)
})

test('open reports a configured CLI path that does not exist, and a .cmd shim, by their own messages', async () => {
  const gone = 'Configured Orca CLI path does not exist: D:\\nope\\orca.exe'
  const a = await setup({ runCli: async () => { throw new CliError('cli_not_found', gone) } })
  assert.deepEqual(await a.worker.request('artifacts.open', { key: 'claude:a' }), { ok: false, reason: gone })
  const cmd = 'The CLI path must point to orca.exe, not a .cmd shim'
  const b = await setup({ runCli: async () => { throw new CliError('cli_invalid', cmd) } })
  assert.deepEqual(await b.worker.request('artifacts.open', { key: 'claude:a' }), { ok: false, reason: cmd })
})

test('open failure paths never call the CLI', async () => {
  // made in a folder Orca does not know, so there is nowhere else to open it
  const query = () => ({ items: [{ ...item('claude:a', 'https://claude.ai/code/artifact/a'), lastCwd: '/tmp/x' }], sessions: {} })
  const none = await setup({ ctx: null, query })
  const r1 = await none.worker.request('artifacts.open', { key: 'claude:a' })
  assert.deepEqual(r1, { ok: false, reason: 'No workspace focused' })
  assert.equal(none.cliCalls.length, 0)

  const unmatched = await setup({ ctx: { workspaceId: 'zzz', branch: 'nope', displayName: 'nope', terminals: [] }, query })
  const r2 = await unmatched.worker.request('artifacts.open', { key: 'claude:a' })
  assert.equal(r2.ok, false)
  assert.match(r2.reason ?? '', /match/)
  assert.equal(unmatched.cliCalls.length, 0)

  // A path of the other platform is never on this machine.
  const foreign = process.platform === 'win32' ? '/Users/u/dev/app' : 'C:/dev/app-remote'
  const ctx = { workspaceId: `r1::${foreign}`, branch: 'main', displayName: 'main', terminals: [] }
  const remote = await setup({ ctx, query })
  const r3 = await remote.worker.request('artifacts.open', { key: 'claude:a' })
  assert.equal(r3.ok, false)
  assert.match(r3.reason ?? '', /another computer/)
  assert.equal(remote.cliCalls.length, 0)
  const listed = await remote.worker.request('artifacts.list', { scope: 'repo' })
  assert.deepEqual(listed.items, [])
  assert.equal(listed.context.worktreePath, null)
  assert.match(listed.error ?? '', /another computer/)

  // Scope "all" still lists local items then: one made in a folder Orca knows opens in that folder.
  assert.equal(listed.remote, true)
  const local = await setup({ ctx })
  assert.deepEqual(await local.worker.request('artifacts.open', { key: 'claude:a' }), { ok: true, openedIn: 'app' })
  assert.deepEqual(local.cliCalls.map((c) => c.args[5]), ['path:C:/dev/app'])

  const bad = await setup()
  bad.fx.state.items.push(item('claude:evil', 'https://evil.example/artifact/x'), item('claude:js', 'javascript:alert(1)'))
  for (const key of ['claude:evil', 'claude:js']) {
    const r = await bad.worker.request('artifacts.open', { key })
    assert.equal(r.ok, false)
    assert.match(r.reason ?? '', /Refusing/)
  }
  assert.equal(bad.cliCalls.length, 0)

  const broken = await setup({ query: () => { throw new Error('index exploded') } })
  const r4 = await broken.worker.request('artifacts.open', { key: 'claude:a' })
  assert.equal(r4.ok, false)
  assert.match(r4.reason ?? '', /index exploded/)
  assert.equal(broken.cliCalls.length, 0)
})

test('pin persists in storage, is capped, and shows in list', async () => {
  const { worker, host } = await setup()
  assert.deepEqual(await worker.request('artifacts.pin', { key: 'claude:a', pinned: true }), { pins: ['claude:a'] })
  assert.deepEqual(await worker.request('artifacts.pin', { key: 'claude:b', pinned: true }), { pins: ['claude:a', 'claude:b'] })
  assert.deepEqual(host.data().storage.pins, ['claude:a', 'claude:b'])
  assert.deepEqual((await worker.request('artifacts.list', { scope: 'repo' })).pins, ['claude:a', 'claude:b'])
  assert.deepEqual(await worker.request('artifacts.pin', { key: 'claude:a', pinned: false }), { pins: ['claude:b'] })
  for (let i = 0; i < 510; i++) await worker.request('artifacts.pin', { key: `k${i}`, pinned: true })
  assert.equal((host.data().storage.pins as string[]).length, 500)
  await worker.deactivate()
})

test('concurrent pins both persist', async () => {
  const { worker, host } = await setup()
  const out = await Promise.all([
    worker.request('artifacts.pin', { key: 'claude:a', pinned: true }),
    worker.request('artifacts.pin', { key: 'claude:b', pinned: true }),
    worker.request('artifacts.pin', { key: 'claude:c', pinned: true })
  ])
  assert.deepEqual(out[2], { pins: ['claude:a', 'claude:b', 'claude:c'] })
  assert.deepEqual(host.data().storage.pins, ['claude:a', 'claude:b', 'claude:c'])
  await worker.deactivate()
})

test('a pin whose storage read fails rejects and keeps the stored pins; list flags the read error', async () => {
  const mem: Record<string, unknown> = { pins: ['claude:a'] }
  let failReads = true
  const { worker } = await setup({
    results: {
      'storage.get': (p: { key: string }) => {
        if (failReads) throw new Error('storage down')
        return { value: mem[p.key] ?? null }
      },
      'storage.set': (p: { key: string; value: unknown }) => {
        mem[p.key] = p.value
        return { ok: true }
      }
    }
  })
  await assert.rejects(worker.request('artifacts.pin', { key: 'claude:b', pinned: true }), /storage down/)
  assert.deepEqual(mem.pins, ['claude:a'])
  const res = await worker.request('artifacts.list', { scope: 'repo' })
  assert.deepEqual(res.pins, [])
  assert.equal(res.error, 'Could not read pins')
  failReads = false
  // the failed pin did not poison the queue
  assert.deepEqual(await worker.request('artifacts.pin', { key: 'claude:b', pinned: true }), { pins: ['claude:a', 'claude:b'] })
  await worker.deactivate()
})

test('refresh full clears the index and starts a scan; second refresh reports not started', async () => {
  const { fx, worker } = await setup()
  await worker.request('artifacts.list', { scope: 'repo' })
  fx.state.scans[0].finish()
  await waitFor(idle(worker.posts))
  assert.deepEqual(await worker.request('artifacts.refresh', { full: true }), { started: true })
  assert.equal(fx.state.cleared, 1)
  assert.equal(fx.state.scans.length, 2)
  assert.deepEqual(await worker.request('artifacts.refresh', {}), { started: false })
  await worker.deactivate()
})

test('refresh explains why it cannot start', async () => {
  const none = await setup({ ctx: null })
  assert.deepEqual(await none.worker.request('artifacts.refresh', {}), { started: false, reason: 'No workspace focused' })
  const unmatched = await setup({ ctx: { workspaceId: 'zzz', branch: 'nope', displayName: 'nope', terminals: [] } })
  const r = await unmatched.worker.request('artifacts.refresh', {})
  assert.equal(r.started, false)
  assert.match(r.reason ?? '', /match/)
  assert.equal(unmatched.fx.state.scans.length, 0)
})

test('refresh full during an in-flight scan: the late old scan neither clobbers state nor posts idle', async () => {
  const { fx, worker } = await setup()
  await worker.request('artifacts.list', { scope: 'repo' })
  const old = fx.state.scans[0]
  assert.deepEqual(await worker.request('artifacts.refresh', { full: true }), { started: true })
  assert.equal(old.signal?.aborted, true)
  assert.equal(fx.state.scans.length, 2)
  // the old scan settles late, with an error and with a "failed" count: both must be ignored
  old.finish(true, { failed: 3 })
  await sleep(60) // negative assertion: give the late settle time to misbehave
  assert.equal(lastIndexing(worker.posts), true)
  let res = await worker.request('artifacts.list', { scope: 'repo' })
  assert.equal(res.indexing, true)
  assert.equal(res.error, undefined)
  // the new scan completes normally
  fx.state.scans[1].finish(true)
  await waitFor(idle(worker.posts))
  res = await worker.request('artifacts.list', { scope: 'repo' })
  assert.equal(res.indexing, false)
  assert.equal(res.error, undefined)
  await worker.deactivate()
})

test('a late old scan failure after refresh full is not surfaced', async () => {
  const { fx, worker } = await setup()
  await worker.request('artifacts.list', { scope: 'repo' })
  const old = fx.state.scans[0]
  await worker.request('artifacts.refresh', { full: true })
  old.fail(new Error('old boom'))
  await sleep(40) // negative assertion
  const res = await worker.request('artifacts.list', { scope: 'repo' })
  assert.equal(res.error, undefined)
  assert.equal(res.indexing, true)
  await worker.deactivate()
})

test('a root that arrives while a scan runs is scanned next', async () => {
  const { fx, worker } = await setup()
  await worker.request('artifacts.list', { scope: 'worktree' })
  assert.deepEqual(fx.state.scans[0].roots, ['C:/dev/app'])
  await worker.request('artifacts.list', { scope: 'repo' }) // adds C:/wt/feat while scan 0 runs
  assert.equal(fx.state.scans.length, 1)
  fx.state.scans[0].finish()
  await waitFor(() => fx.state.scans.length === 2)
  assert.deepEqual(fx.state.scans[1].roots, ['C:/dev/app', 'C:/wt/feat'])
  fx.state.scans[1].finish(false)
  await waitFor(idle(worker.posts))
  assert.equal(fx.state.scans.length, 2)
  await worker.deactivate()
})

test('agent done is debounced into one scan; working is ignored; workspace.changed posts', async () => {
  const { fx, worker } = await setup()
  await worker.request('artifacts.list', { scope: 'repo' })
  fx.state.scans[0].finish()
  await waitFor(idle(worker.posts))
  const base = { workspaceId: 'w1', paneKey: 'p', receivedAt: 1 }
  await worker.emit('agent.status.changed', { ...base, state: 'working' })
  await sleep(60) // negative assertion: nothing may start
  assert.equal(fx.state.scans.length, 1)
  await worker.emit('agent.status.changed', { ...base, state: 'done' })
  await worker.emit('agent.status.changed', { ...base, state: 'waiting' })
  await waitFor(() => fx.state.scans.length === 2)
  await sleep(60) // negative assertion: the two events coalesced into one scan
  assert.equal(fx.state.scans.length, 2)
  fx.state.scans[1].finish(false)
  await waitFor(idle(worker.posts))
  const before = worker.posts.length
  await worker.emit('workspace.changed', { context: null })
  await waitFor(() => worker.posts.length > before)
  await worker.deactivate()
})

test('deactivate aborts the scan and kills CLI children', async () => {
  const { fx, worker, killed } = await setup()
  await worker.request('artifacts.list', { scope: 'repo' })
  await worker.deactivate()
  assert.equal(fx.state.scans[0].signal?.aborted, true)
  assert.equal(killed(), 1)
})

test('a failed scan surfaces as an error on the next list, and a clean scan clears it', async () => {
  const { fx, worker } = await setup()
  await worker.request('artifacts.list', { scope: 'repo' })
  fx.state.scans[0].fail(new Error('disk full'))
  await waitFor(idle(worker.posts))
  const res = await worker.request('artifacts.list', { scope: 'repo' })
  assert.match(res.error ?? '', /disk full/)
  await worker.request('artifacts.refresh', {})
  fx.state.scans[1].finish()
  await waitFor(idle(worker.posts))
  assert.equal((await worker.request('artifacts.list', { scope: 'repo' })).error, undefined)
  await worker.deactivate()
})

test('unreadable transcripts and cache write failures surface as errors; refresh full clears them', async () => {
  const { fx, worker } = await setup()
  await worker.request('artifacts.list', { scope: 'repo' })
  fx.state.scans[0].finish(true, { failed: 2 })
  await waitFor(idle(worker.posts))
  let res = await worker.request('artifacts.list', { scope: 'repo' })
  assert.match(res.error ?? '', /Could not read 2 transcript file\(s\)/)
  assert.match(res.error ?? '', /orca plugin logs/)

  await worker.request('artifacts.refresh', { full: true })
  res = await worker.request('artifacts.list', { scope: 'repo' })
  assert.equal(res.error, undefined) // cleared by refresh(full) before the new scan reports
  fx.state.scans[1].finish(true, { failed: 1, cacheWriteError: 'EACCES' })
  await waitFor(idle(worker.posts))
  res = await worker.request('artifacts.list', { scope: 'repo' })
  assert.match(res.error ?? '', /Could not read 1 transcript file\(s\).*index cache could not be saved/)
  await worker.deactivate()
})

test('a cache write failure alone is reported', async () => {
  const { fx, worker } = await setup()
  await worker.request('artifacts.list', { scope: 'repo' })
  fx.state.scans[0].finish(false, { cacheWriteError: 'EACCES' })
  await waitFor(idle(worker.posts))
  const res = await worker.request('artifacts.list', { scope: 'repo' })
  assert.equal(res.error, 'Index cache could not be saved')
  await worker.deactivate()
})

test('no projects folder yields an actionable error naming the configured folders', async () => {
  const auto = await setup({ existing: [] })
  const r1 = await auto.worker.request('artifacts.list', { scope: 'repo' })
  assert.match(r1.error ?? '', /No Claude projects folder found \(looked in: \/home\/u\/\.claude\/projects\)/)
  assert.match(r1.error ?? '', /Claude config folders/)
  const configured = await setup({ existing: [], settings: { claudeDirs: '/nope\n/also-missing' } })
  const r2 = await configured.worker.request('artifacts.list', { scope: 'repo' })
  assert.match(r2.error ?? '', /\/nope\/projects/)
  assert.match(r2.error ?? '', /not found: .*\/also-missing\/projects/)
})

test('projects dirs are recomputed at scan time; the indexer is rebuilt only when the set changed', async () => {
  const { fx, worker, created, existing } = await setup({
    settings: { claudeDirs: '/a\n/b' },
    existing: ['/a/projects']
  })
  assert.equal(created.length, 1)
  assert.deepEqual(created[0].projectsDirs, ['/a/projects'])
  await worker.request('artifacts.list', { scope: 'repo' })
  assert.equal(created.length, 1) // same dir set: no rebuild
  fx.state.scans[0].finish()
  await waitFor(idle(worker.posts))
  existing.add('/b/projects')
  await worker.request('artifacts.refresh', { full: true })
  assert.equal(created.length, 2)
  assert.deepEqual(created[1].projectsDirs, ['/a/projects', '/b/projects'])
  await worker.deactivate()
})

test('changing claudeDirs rebuilds the indexer and aborts the scan; changing cliPath does not', async () => {
  const { fx, worker, created, orca, cliCalls } = await setup()
  await worker.request('artifacts.list', { scope: 'repo' })
  await orca.settings.set('cliPath', 'D:\\x\\orca.exe')
  await sleep(40) // negative assertion: settle time for the change handler
  assert.equal(created.length, 1)
  assert.equal(fx.state.scans[0].signal?.aborted, false)
  await worker.request('artifacts.open', { key: 'claude:a' })
  assert.equal(cliCalls[0].cliPath, 'D:\\x\\orca.exe')

  await orca.settings.set('claudeDirs', '/home/u/.claude')
  await waitFor(() => created.length === 2)
  assert.equal(fx.state.scans[0].signal?.aborted, true)
  await worker.deactivate()
})

// ---- thumbnails

const SHOT = 'C:\\Temp\\orca-browser-screenshots\\u-screenshot.jpg'
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(800, 3)])
const dataUrlOf = (b: Buffer): string => `data:image/jpeg;base64,${b.toString('base64')}`

/** A CLI that behaves like Orca's for the capture pipeline: tab create gives a page id, the tab sits on `/code/artifact/a`. */
function captureCli(over: { path?: string } = {}) {
  return async (args: string[]): Promise<unknown> => {
    if (args[0] === 'tab') return { browserPageId: 'page-9' }
    if (args[0] === 'eval') {
      const withRect = args[4].includes('getBoundingClientRect')
      const p = over.path ?? '/code/artifact/a'
      return { result: JSON.stringify(withRect ? { path: p, r: { x: 0, y: 45, width: 800, height: 600 } } : { path: p }) }
    }
    if (args[0] === 'screenshot') return { path: SHOT }
    return {}
  }
}
const fakeThumbIo = (unlinked: string[] = []): { io: CaptureIo } => ({
  io: { readFile: async () => JPEG, unlink: async (p) => void unlinked.push(p), sleep: async () => {} }
})

test('open captures the opened claude tab in the background; list then fills Item.thumb; thumb answers raw', async () => {
  const unlinked: string[] = []
  const { worker } = await setup({ runCli: captureCli(), thumbIo: fakeThumbIo(unlinked) })
  const before = worker.posts.length
  assert.deepEqual(await worker.request('artifacts.open', { key: 'claude:a' }), { ok: true })
  await waitFor(() => unlinked.length > 0 && worker.posts.length > before)
  const list = await worker.request('artifacts.list', { scope: 'repo' })
  assert.equal(list.items.find((i) => i.key === 'claude:a')?.thumb, '2')
  assert.equal(list.items.find((i) => i.key === 'visual:c/x.html')?.thumb, undefined)
  const t = await worker.request('artifacts.thumb', { key: 'claude:a' })
  assert.equal(t.kind, 'raw')
  if (t.kind === 'raw') assert.deepEqual(t.crop, { x: 0, y: 45, w: 800, h: 600 })
  await worker.deactivate()
})

test('open does not wait for the capture and never stores when the tab path changed', async () => {
  const unlinked: string[] = []
  const { worker } = await setup({ runCli: captureCli({ path: '/chats/elsewhere' }), thumbIo: fakeThumbIo(unlinked) })
  assert.deepEqual(await worker.request('artifacts.open', { key: 'claude:a' }), { ok: true })
  await sleep(60) // negative assertion: settle time for the background capture
  const list = await worker.request('artifacts.list', { scope: 'repo' })
  assert.equal(list.items.find((i) => i.key === 'claude:a')?.thumb, undefined)
  const t = await worker.request('artifacts.thumb', { key: 'claude:a' }) // the failure reason is surfaced for an opened item
  assert.equal(t.kind === 'none' && /probe: tab is on \/chats\/elsewhere/.test(t.reason ?? ''), true)
  await worker.deactivate()
})

test('thumbStore validates the key, a pending raw for the rev, and the JPEG data URL', async () => {
  const unlinked: string[] = []
  const { worker } = await setup({ runCli: captureCli(), thumbIo: fakeThumbIo(unlinked) })
  const good = dataUrlOf(JPEG)
  assert.equal((await worker.request('artifacts.thumbStore', { key: 'claude:nope', rev: '2', dataUrl: good })).ok, false)
  assert.deepEqual(await worker.request('artifacts.thumbStore', { key: 'claude:a', rev: '2', dataUrl: good }), { ok: false, reason: 'No pending capture for that rev' })
  await worker.request('artifacts.open', { key: 'claude:a' })
  await waitFor(() => unlinked.length > 0)
  assert.equal((await worker.request('artifacts.thumbStore', { key: 'claude:a', rev: '3', dataUrl: good })).ok, false)
  assert.equal((await worker.request('artifacts.thumbStore', { key: 'claude:a', rev: '2', dataUrl: 'data:image/png;base64,AAAA' })).ok, false)
  const big = dataUrlOf(Buffer.concat([JPEG, Buffer.alloc(201 * 1024)]))
  assert.equal((await worker.request('artifacts.thumbStore', { key: 'claude:a', rev: '2', dataUrl: big })).ok, false)
  assert.deepEqual(await worker.request('artifacts.thumbStore', { key: 'claude:a', rev: '2', dataUrl: good }), { ok: true })
  assert.equal((await worker.request('artifacts.thumb', { key: 'claude:a' })).kind, 'ready')
  await worker.deactivate()
})

test('refresh full clears stored thumbs; visualPreviews=false disables thumbs and capture-on-open', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-thumbs-'))
  const unlinked: string[] = []
  const on = await setup({ runCli: captureCli(), thumbIo: fakeThumbIo(unlinked), thumbsDir: dir })
  await on.worker.request('artifacts.open', { key: 'claude:a' })
  await waitFor(() => unlinked.length > 0)
  assert.ok(fs.readdirSync(dir).length > 0)
  await on.worker.request('artifacts.refresh', { full: true })
  assert.equal(fs.existsSync(dir), false)
  await on.worker.deactivate()

  const cliCalls: string[][] = []
  const off = await setup({ settings: { visualPreviews: 'false' }, runCli: async (a) => (cliCalls.push(a), captureCli()(a)) })
  await off.worker.request('artifacts.open', { key: 'claude:a' })
  await sleep(40) // negative assertion: settle time for a capture that must not start
  assert.deepEqual(cliCalls.map((c) => `${c[0]} ${c[1]}`), ['tab create', 'tab switch'])
  assert.equal((await off.worker.request('artifacts.thumb', { key: 'visual:c/x.html' })).kind, 'none')
  await off.worker.deactivate()
})

test('visualPreviews setting parsing: false-ish values turn previews off, everything else leaves them on', async () => {
  const reasonFor = async (value: string | boolean | undefined): Promise<string | undefined> => {
    const { worker } = await setup({ settings: value === undefined ? {} : { visualPreviews: value } })
    const t = await worker.request('artifacts.thumb', { key: 'visual:c/x.html' })
    await worker.deactivate()
    return t.kind === 'none' ? t.reason : undefined
  }
  for (const off of [false, 'false', 'FALSE', 'off', ' No ', '0']) assert.match((await reasonFor(off)) ?? '', /turned off/, String(off))
  for (const on of [undefined, true, 'true', 'on', '', 'yes']) assert.equal(/turned off/.test((await reasonFor(on)) ?? ""), false, String(on))
})

test('deactivate during a claude capture: nothing is stored and nothing is posted afterwards', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-thumbs-'))
  const base = captureCli()
  let release!: () => void
  const gate = new Promise<void>((res) => (release = res))
  let atShot = false
  const unlinked: string[] = []
  const { worker } = await setup({
    thumbsDir: dir,
    thumbIo: fakeThumbIo(unlinked),
    runCli: async (args) => {
      if (args[0] === 'screenshot') {
        atShot = true
        await gate
      }
      return base(args)
    }
  })
  await worker.request('artifacts.open', { key: 'claude:a' })
  await waitFor(() => atShot)
  const before = worker.posts.length
  await worker.deactivate()
  release()
  await sleep(60) // negative assertion: settle time for the aborted capture to unwind
  assert.equal(worker.posts.length, before)
  assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], [])
})

const BOT = '/home/u/.orca/bots/helper'
const at = (key: string, lastCwd: string, extra: Partial<Item> = {}): Item => ({
  ...item(`claude:${key}`, `https://claude.ai/artifact/${key}`), lastCwd, ...extra
})

test('scope "all" needs no workspace, scans everything and names where items were made', async () => {
  const items = [at('bot', BOT), at('wt', 'C:/wt/feat/sub'), at('main', 'C:/dev/app'), at('else', '/srv/notes')]
  const session = { sessionId: 's', cwd: BOT, firstAt: 1, lastAt: 2, transcriptPath: '/t.jsonl' }
  const { fx, worker } = await setup({
    ctx: null,
    query: () => ({ items, sessions: { s: session } }),
    files: { [`${BOT}/bot.json`]: '{"name":" Demo Bot "}' }
  })
  const res = await worker.request('artifacts.list', { scope: 'all' })
  assert.equal(res.error, undefined)
  assert.equal(res.scope, 'all')
  assert.deepEqual(res.items.map((i) => [i.source?.kind, i.source?.name]), [
    ['bot', 'Demo Bot'],
    ['folder', 'feat'],
    ['folder', 'app'], // its workspace is named after the branch ("main"): the folder name says more
    ['folder', 'notes']
  ])
  assert.equal(res.sessions.s.source?.name, 'Demo Bot')
  assert.equal(fx.state.scans[0].roots, null)
  fx.state.scans[0].finish()
  await waitFor(idle(worker.posts))
  await worker.request('artifacts.list', { scope: 'all' })
  assert.equal(fx.state.scans.length, 1)
  await worker.deactivate()
})

test('scope "all" asked while a repo scan runs is scanned next, and covers the repo too', async () => {
  const { fx, worker } = await setup()
  const repo = await worker.request('artifacts.list', { scope: 'repo' })
  assert.equal(repo.items[0].source, undefined)
  await worker.request('artifacts.list', { scope: 'all' })
  fx.state.scans[0].finish()
  await waitFor(() => fx.state.scans.length === 2)
  assert.equal(fx.state.scans[1].roots, null)
  fx.state.scans[1].finish()
  await waitFor(idle(worker.posts))
  await worker.request('artifacts.list', { scope: 'repo' })
  assert.equal(fx.state.scans.length, 2)
  // back on the repo, a refresh reads only the repo again
  await worker.request('artifacts.refresh', {})
  assert.deepEqual(fx.state.scans[2].roots, ['C:/dev/app', 'C:/wt/feat'])
  await worker.deactivate()
})

test('open: the focused worktree first; the folder the item was made in without one, or when Orca refuses it', async () => {
  const items = [at('bot', `${BOT}/sub`), at('wt', 'C:/wt/feat/sub')]
  const query = () => ({ items, sessions: {} })
  const targets = (calls: { args: string[] }[]) => calls.map((c) => c.args[5])

  const focused = await setup({ query })
  assert.deepEqual(await focused.worker.request('artifacts.open', { key: 'claude:bot' }), { ok: true })
  assert.deepEqual(targets(focused.cliCalls), ['path:C:/dev/app'])

  const none = await setup({ ctx: null, query })
  // away from the focused worktree the answer names where the tab is
  assert.deepEqual(await none.worker.request('artifacts.open', { key: 'claude:bot' }), { ok: true, openedIn: 'helper' })
  assert.deepEqual(await none.worker.request('artifacts.open', { key: 'claude:wt' }), { ok: true, openedIn: 'feat' })
  assert.deepEqual(targets(none.cliCalls), [`path:${BOT}`, 'path:C:/wt/feat'])

  const refused = await setup({ query, runCli: async (args) => {
    if (args[5] === 'path:C:/dev/app') throw new CliError('cli_failed', 'no window', true)
    return {}
  } })
  assert.deepEqual(await refused.worker.request('artifacts.open', { key: 'claude:bot' }), { ok: true, openedIn: 'helper' })
  assert.deepEqual(targets(refused.cliCalls), ['path:C:/dev/app', `path:${BOT}`])

  // after a timeout the tab may be there already: never open a second one
  const slow = await setup({ query, runCli: async () => { throw new CliError('cli_timeout', 'timed out') } })
  assert.deepEqual(await slow.worker.request('artifacts.open', { key: 'claude:bot' }), { ok: false, reason: 'timed out' })
  assert.equal(slow.cliCalls.length, 1)

  // an unreadable answer says nothing about the tab either
  const garbled = await setup({ query, runCli: async () => { throw new CliError('cli_failed', 'Orca CLI returned no JSON') } })
  assert.deepEqual(await garbled.worker.request('artifacts.open', { key: 'claude:bot' }), { ok: false, reason: 'Orca CLI returned no JSON' })
  assert.equal(garbled.cliCalls.length, 1)
})

test('a visual whose file is gone is listed but never opened', async () => {
  const gone = at('x', 'C:/dev/app', { key: 'visual:c/x.html', kind: 'visual', url: 'file:///C:/x.html', missing: true })
  const { worker, cliCalls } = await setup({ query: () => ({ items: [gone], sessions: {} }) })
  assert.equal((await worker.request('artifacts.list', { scope: 'repo' })).items[0].missing, true)
  const r = await worker.request('artifacts.open', { key: gone.key })
  assert.equal(r.ok, false)
  assert.match(r.reason ?? '', /no longer exists/)
  assert.equal(cliCalls.length, 0)
})

test('orphan visuals: only in scope "all", after a scan of everything, while their file exists', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-scratch-'))
  const chat = path.join(dir, 'abcdef0123456789')
  fs.mkdirSync(path.join(chat, 'node_modules'), { recursive: true })
  fs.writeFileSync(path.join(chat, 'lone.html'), '<head><title> Lone\n chart &amp; Q&#65;&#x41; </title></head>')
  fs.writeFileSync(path.join(chat, 'plain.html'), '<p>no title</p>')
  fs.writeFileSync(path.join(chat, 'known.html'), '<p>a transcript has it</p>')
  fs.writeFileSync(path.join(chat, 'notes.txt'), 'x')
  fs.writeFileSync(path.join(chat, 'node_modules', 'deep.html'), '<p/>')
  const known = at('k', 'C:/dev/app', { key: 'visual:abcdef0123456789/known.html', kind: 'visual' })
  const { fx, worker, cliCalls } = await setup({ chatScratchDir: dir, query: () => ({ items: [known], sessions: {} }) })
  try {
    assert.equal((await worker.request('artifacts.list', { scope: 'all' })).items.length, 1) // not known yet
    fx.state.scans[0].finish()
    await waitFor(idle(worker.posts))
    const orphans = (await worker.request('artifacts.list', { scope: 'all' })).items.filter((i) => i.orphan)
    assert.deepEqual(orphans.map((i) => i.title).sort(), ['Lone chart & QAA', 'plain'])
    assert.ok(orphans.every((i) => i.source?.kind === 'none' && i.url.startsWith('file:///')))
    for (const scope of ['repo', 'worktree'] as const) {
      assert.deepEqual((await worker.request('artifacts.list', { scope })).items.map((i) => i.key), [known.key])
    }
    assert.deepEqual(await worker.request('artifacts.open', { key: orphans[0].key }), { ok: true })
    assert.equal(cliCalls[0].args[5], 'path:C:/dev/app')
    fs.rmSync(path.join(chat, 'lone.html'))
    fs.rmSync(path.join(chat, 'plain.html'))
    assert.equal((await worker.request('artifacts.list', { scope: 'all' })).items.length, 1)
  } finally {
    await worker.deactivate()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('hide keeps a reversible list in storage; the items stay in the answer', async () => {
  const { worker, host } = await setup()
  assert.deepEqual(await worker.request('artifacts.hide', { key: 'claude:a', hidden: true }), { hidden: ['claude:a'] })
  assert.deepEqual(host.data().storage.hidden, ['claude:a'])
  const res = await worker.request('artifacts.list', { scope: 'repo' })
  assert.deepEqual(res.hidden, ['claude:a'])
  assert.equal(res.items.length, 2)
  assert.deepEqual(await worker.request('artifacts.hide', { key: 'claude:a', hidden: false }), { hidden: [] })
  await assert.rejects(worker.request('artifacts.hide', { key: '', hidden: true }), /key/)
  await worker.deactivate()
})

test('rename shows the new title with the original kept; empty or the original resets', async () => {
  const { worker, host } = await setup()
  const first = async () => (await worker.request('artifacts.list', { scope: 'repo' })).items[0]
  await worker.request('artifacts.rename', { key: 'claude:a', title: '  My\n title ' })
  assert.deepEqual(host.data().storage.titles, { 'claude:a': 'My title' })
  assert.deepEqual([(await first()).title, (await first()).originalTitle], ['My title', 'claude:a'])
  for (const reset of ['', 'claude:a']) {
    await worker.request('artifacts.rename', { key: 'claude:a', title: 'Again' })
    await worker.request('artifacts.rename', { key: 'claude:a', title: reset })
    assert.deepEqual([(await first()).title, (await first()).originalTitle], ['claude:a', undefined])
  }
  await assert.rejects(worker.request('artifacts.rename', { key: 'claude:a' } as never), /title/)
  await worker.deactivate()
})

test('concurrent hides, renames and pins all persist', async () => {
  const { worker, host } = await setup()
  await Promise.all([
    worker.request('artifacts.hide', { key: 'a', hidden: true }),
    worker.request('artifacts.rename', { key: 'a', title: 'A' }),
    worker.request('artifacts.pin', { key: 'a', pinned: true }),
    worker.request('artifacts.hide', { key: 'b', hidden: true }),
    worker.request('artifacts.rename', { key: 'b', title: 'B' })
  ])
  const { hidden, titles, pins } = host.data().storage
  assert.deepEqual({ hidden, titles, pins }, { hidden: ['a', 'b'], titles: { a: 'A', b: 'B' }, pins: ['a'] })
  await worker.deactivate()
})

test('a list too big for a panel answer is cut to under 1 MiB; a pinned old item stays', async () => {
  const items = Array.from({ length: 4000 }, (_, i) => ({ ...item(`claude:${i}`, `https://claude.ai/artifact/${i}`), description: 'd'.repeat(300) }))
  const { worker } = await setup({ query: () => ({ items, sessions: {} }) })
  await worker.request('artifacts.pin', { key: 'claude:3999', pinned: true })
  const res = await worker.request('artifacts.list', { scope: 'repo' })
  assert.ok(Buffer.byteLength(JSON.stringify(res)) < 1024 * 1024)
  assert.equal(res.items[0].key, 'claude:0')
  assert.equal(res.items[res.items.length - 1].key, 'claude:3999')
  assert.equal(res.omitted, 4000 - res.items.length)
  await worker.deactivate()
})

test('a long scan tells the panel about new items now and then, never once per file', async () => {
  const { fx, worker } = await setup({ progressMs: 100 })
  await worker.request('artifacts.list', { scope: 'all' })
  const scan = fx.state.scans[0]
  const before = worker.posts.length
  for (let i = 0; i < 50; i++) scan.progress!()
  await sleep(40) // negative assertion: not before the interval
  assert.equal(worker.posts.length, before)
  await sleep(80)
  for (let i = 0; i < 50; i++) scan.progress!()
  await waitFor(() => worker.posts.length > before)
  await sleep(40) // negative assertion: one post for the whole burst
  assert.equal(worker.posts.length, before + 1)
  assert.equal(lastIndexing(worker.posts), true)
  await worker.deactivate()
})
