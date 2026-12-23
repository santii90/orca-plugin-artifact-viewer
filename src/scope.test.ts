import { test, assert } from 'orca/testing'
import { resolveScope, resetScopeLog } from './scope.ts'

const rows = [
  { id: 'r1::C:/dev/app', kind: 'worktree', name: 'main', project: 'app', projectId: 'p1', path: 'C:/dev/app', branch: 'refs/heads/main', hostId: 'local' },
  { id: 'r1::C:/wt/app/feat', kind: 'worktree', name: 'feat', projectId: 'p1', path: 'C:/wt/app/feat', branch: 'refs/heads/feat/x', hostId: 'local' },
  { id: 'r1::/srv/app', kind: 'worktree', name: 'main', projectId: 'p1', path: '/srv/app', branch: 'refs/heads/main', hostId: 'ssh:box' },
  { id: 'r2::C:/dev/other', kind: 'worktree', name: 'main', projectId: 'p2', path: 'C:/dev/other', branch: 'refs/heads/main', hostId: null }
]

function fakeHost(ctx: unknown, opts: { projects?: boolean; rows?: unknown[] } = { projects: true }) {
  return {
    has: (m: string) => (m === 'project.list' ? !!opts.projects : true),
    async call(method: string) {
      if (method === 'workspace.readContext') return ctx
      if (method === 'workspace.list') return { workspaces: opts.rows ?? rows, truncated: false }
      if (method === 'project.list') return { projects: [{ id: 'p1', name: 'My App' }] }
      throw new Error('unexpected ' + method)
    }
  }
}

test('matches by workspaceId; worktree scope returns just that row', async () => {
  const r = await resolveScope(fakeHost({ workspaceId: 'r1::C:/wt/app/feat', branch: 'feat/x', displayName: 'feat', terminals: [] }), 'worktree')
  assert.deepEqual(r.roots, ['C:/wt/app/feat'])
  assert.equal(r.context.worktreePath, 'C:/wt/app/feat')
  assert.equal(r.context.worktrees[0].current, true)
  assert.equal(r.context.worktrees[0].branch, 'feat/x')
})

test('repo scope groups by projectId and ignores remote hosts', async () => {
  const r = await resolveScope(fakeHost({ workspaceId: 'r1::C:/dev/app', branch: 'main', displayName: 'main', terminals: [] }), 'repo')
  assert.deepEqual(r.roots, ['C:/dev/app', 'C:/wt/app/feat'])
  assert.equal(r.context.repoName, 'My App')
  assert.deepEqual(r.context.worktrees.map((w) => w.current), [true, false])
})

test('branch + name never picks one of several candidates', async () => {
  const r = await resolveScope(fakeHost({ workspaceId: 'zzz', branch: 'main', displayName: 'main', terminals: [] }), 'worktree')
  assert.deepEqual(r.roots, [])
  assert.match(r.error ?? '', /match/)
  assert.equal(r.remote, undefined)
})

test('falls back to branch + name when exactly one row matches', async () => {
  const r = await resolveScope(fakeHost({ workspaceId: 'zzz', branch: 'feat/x', displayName: 'feat', terminals: [] }), 'worktree')
  assert.equal(r.context.worktreePath, 'C:/wt/app/feat')
})

test('falls back to unique branch alone', async () => {
  const r = await resolveScope(fakeHost({ branch: 'feat/x', displayName: 'renamed', terminals: [] }), 'worktree')
  assert.equal(r.context.worktreePath, 'C:/wt/app/feat')
})

test('no match yields an error and no roots', async () => {
  const r = await resolveScope(fakeHost({ branch: 'nope', displayName: 'nope', terminals: [] }), 'repo')
  assert.deepEqual(r.roots, [])
  assert.match(r.error ?? '', /match/)
})

test('repo name falls back to the shortest path basename without project.list', async () => {
  const r = await resolveScope(fakeHost({ workspaceId: 'r1::C:/dev/app', branch: 'main', displayName: 'main', terminals: [] }, { projects: false }), 'repo')
  assert.equal(r.context.repoName, 'app')
})

test('no focused workspace rejects', async () => {
  await assert.rejects(resolveScope(fakeHost(null), 'repo'), /No workspace focused/)
})

test('logs once on first resolve', async () => {
  resetScopeLog()
  const logs: string[] = []
  const h = fakeHost({ workspaceId: 'r1::C:/dev/app', branch: 'main', displayName: 'main', terminals: [] })
  await resolveScope(h, 'repo', (m) => logs.push(m))
  await resolveScope(h, 'repo', (m) => logs.push(m))
  assert.equal(logs.length, 1)
})

// Newer Orca: rows have `identity:wt2:<hostId>:<instanceId>` ids, workspaceId stays `<repoId>::<path>`.
const wt = (host: string | null, n: string, projectId: string | null, path: string, name = 'main', branch: string | null = 'main', kind = 'worktree') => ({
  id: `identity:wt2:${host ?? 'local'}:${n}`, kind, name, project: projectId && `proj-${projectId}`, projectId, path, branch, hostId: host
})
const mixed = [
  wt('local', 'i1', 'r1', 'C:/dev/one'),
  wt('local', 'i2', 'r2', 'C:/dev/two'),
  wt(null, 'i3', 'r3', 'C:\\dev\\three'),
  wt('local', 'i4', 'r2', 'C:/wt/two/feat', 'feat', 'feat/x'),
  wt('runtime:mac', 'i5', 'r9', '/Users/u/dev/nine'),
  wt('runtime:mac', 'i6', 'r9', '/Users/u/wt/nine/feat', 'feat', 'feat/x'),
  wt('ssh:box', 'i7', 'r9', '/srv/nine')
]
const focus = (workspaceId: string, displayName = 'main', branch = 'main') => ({ workspaceId, branch, displayName, terminals: [] })
const resolve = (ctx: unknown, scope: 'repo' | 'worktree' = 'repo', list: unknown[] = mixed, platform = 'win32') =>
  resolveScope(fakeHost(ctx, { rows: list }), scope, undefined, platform)

test('identity rows: a local focus among several main worktrees is matched by path', async () => {
  const r = await resolve(focus('r2::C:/dev/two'))
  assert.equal(r.context.worktreePath, 'C:/dev/two')
  assert.deepEqual(r.roots, ['C:/dev/two', 'C:/wt/two/feat'])
  assert.equal(r.error, undefined)
  assert.equal(r.remote, undefined)
})

test('Windows paths match whatever their case, slashes and trailing slash', async () => {
  assert.deepEqual((await resolve(focus('r3::c:/Dev/THREE/'))).roots, ['C:\\dev\\three'])
  assert.deepEqual((await resolve(focus('r2::c:\\dev\\TWO\\'), 'worktree')).roots, ['C:/dev/two'])
})

test('POSIX paths are case sensitive', async () => {
  const list = [wt('local', 'i1', 'r1', '/home/u/App')]
  assert.deepEqual((await resolve(focus('r1::/home/u/App/'), 'repo', list, 'linux')).roots, ['/home/u/App'])
  const r = await resolve(focus('r1::/home/u/app'), 'repo', list, 'linux')
  assert.deepEqual(r.roots, [])
  assert.match(r.error ?? '', /match/)
})

test('remote focus: no local roots, a clear error and the paths of that host only', async () => {
  const r = await resolve(focus('r9::/Users/u/dev/nine'))
  assert.deepEqual(r.roots, [])
  assert.equal(r.context.worktreePath, null)
  assert.equal(r.context.repoName, 'proj-r9')
  assert.match(r.error ?? '', /another computer/)
  assert.deepEqual(r.remote, { hostId: 'runtime:mac', roots: ['/Users/u/dev/nine', '/Users/u/wt/nine/feat'] })
  assert.deepEqual((await resolve(focus('r9::/Users/u/dev/nine'), 'worktree')).remote?.roots, ['/Users/u/dev/nine'])
})

test('an unlisted path of another platform is remote with an unknown host', async () => {
  const mac = await resolve(focus('r8::/Users/u/dev/eight'))
  assert.deepEqual(mac.remote, { hostId: null, roots: ['/Users/u/dev/eight'] })
  assert.match(mac.error ?? '', /another computer/)
  assert.deepEqual(mac.roots, [])
  const win = await resolve(focus('r8::D:\\dev\\eight'), 'repo', mixed, 'darwin')
  assert.deepEqual(win.remote, { hostId: null, roots: ['D:\\dev\\eight'] })
})

test('an unlisted path of this platform is an error, even when branch + name match one row', async () => {
  const r = await resolve(focus('r8::C:/dev/eight', 'feat', 'feat/x'), 'repo', mixed.slice(0, 4))
  assert.deepEqual(r.roots, [])
  assert.match(r.error ?? '', /match/)
  assert.equal(r.remote, undefined)
})

test('same path on two hosts: the repo id decides, then branch + name, else it is an error', async () => {
  const two = (p1: string, p2: string, name2 = 'main') => [wt('local', 'i1', p1, '/srv/app'), wt('ssh:box', 'i2', p2, '/srv/app', name2)]
  const ctx = focus('r2::/srv/app')
  assert.equal((await resolve(ctx, 'repo', two('r1', 'r2'), 'linux')).remote?.hostId, 'ssh:box')
  assert.deepEqual((await resolve(ctx, 'repo', two('r2', 'r1'), 'linux')).roots, ['/srv/app'])
  assert.deepEqual((await resolve(ctx, 'repo', two('r2', 'r2', 'box'), 'linux')).roots, ['/srv/app'])
  const same = await resolve(ctx, 'repo', two('r2', 'r2'), 'linux')
  assert.deepEqual(same.roots, [])
  assert.equal(same.remote, undefined)
  assert.match(same.error ?? '', /match/)
})

test('folder workspaces sharing a path: the workspace suffix picks the row', async () => {
  const folder = (n: string, name: string) => wt('local', n, 'r5', 'C:/dev/notes', name, null, 'folder')
  const list = [folder('i1', 'notes'), folder('u-2', 'second'), folder('u-3', 'second')]
  const ctx = { workspaceId: 'r5::C:/dev/notes::workspace:u-3', branch: null, displayName: 'second', terminals: [] }
  const r = await resolve(ctx, 'worktree', list)
  assert.deepEqual(r.roots, ['C:/dev/notes'])
  assert.equal(r.context.worktreeName, 'second')
  assert.deepEqual((await resolve(ctx, 'repo', list)).context.worktrees.map((w) => w.current), [false, false, true])
  // Without a suffix the rows still agree on host, project and path, so the roots are certain.
  assert.deepEqual((await resolve({ ...ctx, workspaceId: 'r5::C:/dev/notes' }, 'worktree', list)).roots, ['C:/dev/notes'])
})

test('old id format: a remote row with the exact id is recognised as remote', async () => {
  const r = await resolveScope(fakeHost(focus('r1::/srv/app')), 'repo', undefined, 'win32')
  assert.deepEqual(r.remote, { hostId: 'ssh:box', roots: ['/srv/app'] })
  assert.deepEqual(r.roots, [])
})
