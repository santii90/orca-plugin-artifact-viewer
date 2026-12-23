// Names where an item was made (scope "all"): the Orca Bot whose folder the chat ran in, else the
// workspace or folder. Bots live in `<home>/.orca/bots/<folder>` with their name in `bot.json`.
import path from 'node:path'
import { isInsideRoot, normalizePath } from './indexer/encode.ts'
import type { ItemSource } from './types.ts'

export type SourceEnv = {
  home: string
  platform: string
  /** File contents, or null when it does not exist. May throw on other errors. */
  readText(p: string): string | null
}

/** A local workspace Orca knows (from `workspace.list`). */
export type KnownWorkspace = { path: string; name: string }

export type ResolvedSource = {
  source: ItemSource
  /** Folder to open the item's tab in (`orca tab create --worktree path:<this>`), or null. */
  openPath: string | null
}

/** Source of the chat visuals no transcript points to. */
export const NO_TRANSCRIPT: ItemSource = { id: 'none', kind: 'none', name: 'No transcript' }

const base = (p: string): string => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p

/** Bot folder name for a cwd at or below `<home>/.orca/bots/<folder>`, else null. */
export function botFolderOf(cwd: string, home: string, platform: string): string | null {
  const p = platform === 'win32' ? path.win32 : path.posix
  if (!cwd || !p.isAbsolute(cwd)) return null
  // `relative` follows the platform's rules: Windows ignores case and accepts both separators.
  const rel = p.relative(p.join(home, '.orca', 'bots'), cwd)
  if (!rel || p.isAbsolute(rel)) return null
  const folder = rel.split(p.sep)[0]!
  return folder === '..' ? null : folder
}

/** `workspace.list` rows -> local workspaces. One named after its branch ("main") goes by its folder name. */
export function toKnownWorkspaces(listed: unknown): KnownWorkspace[] {
  const rows = (listed as { workspaces?: unknown } | null)?.workspaces
  if (!Array.isArray(rows)) return []
  const out: KnownWorkspace[] = []
  for (const r of rows as { path?: unknown; name?: unknown; branch?: unknown; hostId?: unknown }[]) {
    if (!r || typeof r.path !== 'string' || !r.path || !(r.hostId == null || r.hostId === 'local')) continue
    const name = typeof r.name === 'string' ? r.name : ''
    const branch = typeof r.branch === 'string' ? r.branch.replace(/^refs\/heads\//, '') : ''
    out.push({ path: r.path, name: name && name !== branch ? name : base(r.path) })
  }
  return out
}

/** Each bot.json is read at most once per resolver: make a new one per request, so a renamed Bot shows up. */
export function createSourceResolver(env: SourceEnv, workspaces: KnownWorkspace[], log?: (msg: string) => void): (cwd: string) => ResolvedSource {
  const p = env.platform === 'win32' ? path.win32 : path.posix
  const botsDir = p.join(env.home, '.orca', 'bots')
  const names = new Map<string, string>()

  function botName(folder: string): string {
    let name = names.get(folder)
    if (name !== undefined) return name
    name = folder
    try {
      const text = env.readText(p.join(botsDir, folder, 'bot.json'))
      const n = text === null ? undefined : (JSON.parse(text) as { name?: unknown } | null)?.name
      if (typeof n === 'string' && n.trim()) name = n.trim()
    } catch (e) {
      log?.(`sources: cannot read bot.json of ${folder}: ${e instanceof Error ? e.message : String(e)}`)
    }
    names.set(folder, name)
    return name
  }

  return (cwd) => {
    const folder = botFolderOf(cwd, env.home, env.platform)
    if (folder) {
      return { source: { id: `bot:${normalizePath(folder)}`, kind: 'bot', name: botName(folder) }, openPath: p.join(botsDir, folder) }
    }
    let best: KnownWorkspace | null = null
    for (const w of workspaces) if (isInsideRoot(cwd, w.path) && (!best || w.path.length > best.path.length)) best = w
    const at = best?.path ?? cwd
    return {
      source: { id: `folder:${normalizePath(at)}`, kind: 'folder', name: best?.name ?? (cwd ? base(cwd) : 'Unknown folder') },
      openPath: best?.path ?? null
    }
  }
}
