// Maps the focused Orca workspace to the worktree paths whose Claude sessions we should list.
import type { ListContext, Scope, WorktreeRef } from './types.ts'

export type ScopeHost = {
  call(method: any, params?: any): Promise<any>
  has(method: string): boolean
}

type Row = {
  id: string
  kind?: string
  name: string
  project?: string | null
  projectId?: string | null
  path: string
  branch: string | null
  hostId: string | null
}

export type ResolvedScope = {
  context: ListContext
  roots: string[]
  /** Set when the focused workspace exists but has no local roots: not matched, or on another host. */
  error?: string
  /**
   * Set when the focused workspace is on another host: that host (null when unknown) and its
   * worktree paths for the requested scope. `roots` and `context.worktreePath` stay empty.
   */
  remote?: { hostId: string | null; roots: string[] }
}

const REMOTE_ERROR = 'This workspace is on another computer. Artifacts made there are not listed yet.'

const stripRef = (b: string | null | undefined): string | null => (b ? b.replace(/^refs\/heads\//, '') : null)
const hostOf = (r: Row): string => r.hostId ?? 'local'
const isWinPath = (p: string): boolean => /^([a-z]:([\\/]|$)|\\\\|\/\/)/i.test(p)
/** Comparable form of a path. Only Windows paths ignore case and slash direction. */
const pathKey = (p: string): string =>
  (isWinPath(p) ? p.replace(/\\/g, '/').toLowerCase() : p).replace(/\/+$/, '')

/** Splits `<repoId>::<absolute path>[::workspace:<uuid>]`; null for ids that carry no path. */
function parseWorkspaceId(id: string | undefined): { repoId: string; path: string; instance?: string } | null {
  const m = /^(.*?)::(.+?)(?:::workspace:([^:\\/]+))?$/.exec(id ?? '')
  return m && (isWinPath(m[2]) || m[2].startsWith('/')) ? { repoId: m[1], path: m[2], instance: m[3] } : null
}
const base = (p: string): string => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? p

let logged = false
/** Test hook: lets each test see the "first resolve" log. */
export function resetScopeLog(): void {
  logged = false
}

export async function resolveScope(host: ScopeHost, scope: Scope, log?: (msg: string) => void, platform: string = process.platform): Promise<ResolvedScope> {
  const ctx = (await host.call('workspace.readContext')) as {
    workspaceId?: string
    branch: string
    displayName: string
  } | null
  if (!ctx) throw new Error('No workspace focused')

  const listed = (await host.call('workspace.list')) as { workspaces?: Row[] } | null
  const all = listed?.workspaces ?? []

  // workspaceId is `<repoId>::<path>` while newer Orca lists rows as `identity:...`, so an id that
  // matches no row is looked up by its path.
  const focused = parseWorkspaceId(ctx.workspaceId)
  const branch = stripRef(ctx.branch)
  const sameBranch = all.filter((r) => stripRef(r.branch) === branch)
  const sameName = sameBranch.filter((r) => r.name === ctx.displayName)
  let how = 'id'
  let found = ctx.workspaceId ? all.filter((r) => r.id === ctx.workspaceId) : []
  if (found.length === 0 && focused) {
    how = 'path'
    found = all.filter((r) => pathKey(r.path) === pathKey(focused.path))
  } else if (found.length === 0) {
    how = sameName.length > 0 ? 'branch+name' : 'branch'
    found = sameName.length > 0 ? sameName : branch ? sameBranch : []
    if (found.length > 1) found = []
  }
  // Several rows can share an id or path: folder workspaces, or the same path on two hosts.
  for (const same of [
    (r: Row) => r.projectId === focused?.repoId,
    (r: Row) => !!focused?.instance && r.id.endsWith(`:${focused.instance}`),
    (r: Row) => sameName.includes(r)
  ]) {
    if (found.length > 1 && found.some(same)) found = found.filter(same)
  }
  // What is left may only differ in ways that do not change the roots; otherwise it is ambiguous.
  const first: Row | undefined = found[0]
  const current = found.every((r) => hostOf(r) === hostOf(first) && r.projectId === first.projectId) ? first : undefined
  const rows = current ? all.filter((r) => hostOf(r) === hostOf(current)) : all

  if (!logged && log) {
    logged = true
    const sample = rows.slice(0, 3).map((r) => `${r.id}|${r.branch}|${r.hostId}`).join(' ; ')
    log(
      `scope: ctx.workspaceId=${ctx.workspaceId ?? '-'} branch=${ctx.branch} -> ${current ? `matched by ${how} (${current.id})` : 'no match'}; rows=${rows.length} [${sample}]`
    )
  }

  if (!current) {
    const foreign = found.length === 0 && focused && isWinPath(focused.path) !== (platform === 'win32')
    return {
      context: { worktreePath: null, worktreeName: ctx.displayName ?? null, repoName: null, worktrees: [] },
      roots: [],
      ...(foreign
        ? { error: REMOTE_ERROR, remote: { hostId: null, roots: [focused.path] } }
        : { error: 'Could not match the focused workspace to a local worktree' })
    }
  }

  const group = scope !== 'worktree' && current.projectId ? rows.filter((r) => r.projectId === current!.projectId) : [current]
  if (!group.includes(current)) group.push(current)

  if (hostOf(current) !== 'local') {
    return {
      context: { worktreePath: null, worktreeName: current.name, repoName: current.project ?? null, worktrees: [] },
      roots: [],
      error: REMOTE_ERROR,
      remote: { hostId: current.hostId, roots: [...new Set(group.map((r) => r.path))] }
    }
  }

  let repoName: string | null = null
  if (current.projectId && host.has('project.list')) {
    try {
      const pl = (await host.call('project.list')) as { projects?: { id: string; name: string }[] } | null
      repoName = pl?.projects?.find((p) => p.id === current!.projectId)?.name ?? null
    } catch (e) {
      log?.(`scope: project.list failed (${e instanceof Error ? e.message : String(e)}); using the path-based name`)
    }
  }
  if (!repoName) {
    const shortest = [...group].sort((a, b) => a.path.length - b.path.length)[0]
    repoName = base(shortest.path)
  }

  const worktrees: WorktreeRef[] = group.map((r) => ({
    path: r.path,
    name: r.name,
    branch: stripRef(r.branch),
    current: r === current
  }))
  return {
    context: { worktreePath: current.path, worktreeName: current.name, repoName, worktrees },
    roots: worktrees.map((w) => w.path)
  }
}
