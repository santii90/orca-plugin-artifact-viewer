import fs from 'node:fs'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Item, ListContext, ListResponse, OpenMode, OpenResult, Scope, SessionRef, ThumbResult } from './types.ts'
import { resolveScope, type ResolvedScope } from './scope.ts'
import { fitAnswer } from './answer.ts'
import { createSourceResolver, NO_TRANSCRIPT, toKnownWorkspaces } from './sources.ts'
import { chatScratchDir, findOrphanVisuals } from './orphans.ts'
import { applyTitles, asKeys, asTitles, MAX_KEY_LEN, setHidden, setTitle } from './marks.ts'
import { CliError, createCliRunner, defaultFinderEnv, extractPageId, resolveCli, tabCreateArgs, tabFocusArgs } from './cli.ts'
import { createThumbManager, type CaptureIo, type ProcDeps, type ThumbManager } from './thumbs.ts'
import { cacheFilePath, defaultPathsEnv, findBrowser, projectsDirsReport, thumbsDir, type PathsEnv, type ProjectsDirsReport } from './paths.ts'

export type IndexerLike = {
  load(): Promise<void>
  /** `roots` null = everything (scope "all"), here and in `query`. */
  scan(
    roots: string[] | null,
    signal?: AbortSignal,
    /** Called after each file that changed the index; `query` already sees it. */
    onProgress?: () => void
  ): Promise<{ changed: boolean; filesRead: number; failed?: number; cacheWriteError?: string }>
  query(roots: string[] | null): { items: Item[]; sessions: Record<string, SessionRef> }
  clear(): Promise<void>
  readonly rev: number
  readonly lastIndexedAt: number | null
}

export type IndexerOpts = { cacheFile: string; projectsDirs: string[]; log: (msg: string) => void }

export type WorkerSettings = { cliPath: string; claudeDirs: string; visualPreviews: boolean; browserPath: string }

export type WorkerDeps = {
  createIndexer(opts: IndexerOpts, settings: WorkerSettings): IndexerLike
  /** Runs `orca <args> --json`; rejects with CliError('cli_not_found') when the CLI is missing. */
  runCli(args: string[], timeoutMs: number, cliPathSetting?: string): Promise<unknown>
  killCli(): void
  config?: Partial<typeof DEFAULTS>
  /** Where Claude's folders and the cache live; defaults to the real machine. */
  pathsEnv?: PathsEnv
  /** Test seams for thumbnail capture (process spawning, file reads, sleeping). */
  thumbIo?: { io?: CaptureIo; proc?: ProcDeps }
  /** Overrides where thumbnails are stored (tests). */
  thumbsDir?: string
  /** Overrides Orca's chat scratch folder (tests). */
  chatScratchDir?: string
}

const snippet = (v: unknown): string => {
  let t: string
  try {
    t = JSON.stringify(v) ?? String(v)
  } catch {
    t = String(v)
  }
  return t.length > 160 ? `${t.slice(0, 160)}...` : t
}

const DEFAULTS = {
  throttleMs: 1000,
  staleMs: 30_000,
  debounceMs: 3000,
  loadWaitMs: 5000,
  openTimeoutMs: 15_000,
  rootsTtlMs: 30 * 60_000,
  /** How often a running scan tells the panel there is more to show. */
  progressMs: 2000
}
const MAX_PINS = 500
const OPEN_URL = /^(https:\/\/claude\.ai\/(code\/)?artifact\/|file:\/\/\/)/
/** `scannedAt` key of a scan of every project folder. */
const ALL_KEY = '*'
const CLI_HINT = 'Orca CLI not found. Set its path in the plugin settings ("Orca CLI path").'

const rootKey = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const invalid = (message: string): Error => Object.assign(new Error(message), { code: 'invalid_params' })

const emptyContext: ListContext = { worktreePath: null, worktreeName: null, repoName: null, worktrees: [] }

export function createWorker(deps: WorkerDeps): {
  activate(orca: OrcaWorkerApi): Promise<void>
  deactivate(): Promise<void>
} {
  const cfg = { ...DEFAULTS, ...deps.config }
  let orca: OrcaWorkerApi
  let settings: WorkerSettings = { cliPath: '', claudeDirs: '', visualPreviews: true, browserPath: '' }
  let thumbs: ThumbManager | null = null
  let indexer: IndexerLike
  let loadPromise: Promise<void> = Promise.resolve()
  let scan: AbortController | null = null
  let scanError: string | null = null
  let thumbClearFailed = false
  let builtDirsKey = ''
  /** Storage writes (pins, hidden, titles) run one at a time. */
  let writeChain: Promise<unknown> = Promise.resolve()
  /** The panel's last list was for scope "all": scans then cover every project folder. */
  let wantsAll = false
  /** Chat visuals no transcript points to, as of the last scan of everything. */
  let orphans: Item[] = []
  let lastPostAt = 0
  let trailing: ReturnType<typeof setTimeout> | null = null
  let debounce: ReturnType<typeof setTimeout> | null = null
  let disposed = false
  const scannedAt = new Map<string, number>()
  /** Roots requested recently, key -> {path, at}. */
  const known = new Map<string, { path: string; at: number }>()
  const disposables: { dispose(): void }[] = []

  const host = () => orca.host as unknown as Parameters<typeof resolveScope>[0]

  const isOff = (v: unknown): boolean => v === false || (typeof v === 'string' && /^(false|off|no|0)$/i.test(v.trim()))
  function readSettings(raw: Record<string, unknown> | undefined): WorkerSettings {
    return {
      cliPath: String(raw?.cliPath ?? ''),
      claudeDirs: String(raw?.claudeDirs ?? ''),
      visualPreviews: !isOff(raw?.visualPreviews),
      browserPath: String(raw?.browserPath ?? '')
    }
  }

  const pathsEnv = (): PathsEnv => deps.pathsEnv ?? defaultPathsEnv()
  const dirsReport = (): ProjectsDirsReport => projectsDirsReport(settings.claudeDirs, pathsEnv(), (m) => orca.log(m))

  function buildIndexer(report: ProjectsDirsReport = dirsReport()): void {
    scanError = null
    builtDirsKey = report.dirs.join('\n')
    orphans = []
    orca.log(`indexer: ${report.dirs.length} projects dir(s)`)
    indexer = deps.createIndexer(
      { cacheFile: cacheFilePath(pathsEnv()), projectsDirs: report.dirs, log: (m) => orca.log(m) },
      settings
    )
    loadPromise = indexer.load().catch((e) => orca.log(`indexer load failed: ${errMsg(e)}`))
  }

  function doPost(): void {
    lastPostAt = Date.now()
    try {
      orca.panels.post('artifacts.changed', { rev: indexer.rev, indexing: scan !== null })
    } catch (e) {
      orca.log(`panels.post failed: ${errMsg(e)}`)
    }
  }

  /** At most one post per throttle window; a late one is coalesced into a trailing post. */
  function postChanged(): void {
    if (disposed) return
    const wait = lastPostAt + cfg.throttleMs - Date.now()
    if (wait <= 0) doPost()
    else if (!trailing) {
      trailing = setTimeout(() => {
        trailing = null
        if (!disposed) doPost()
      }, wait)
    }
  }

  function remember(roots: string[]): void {
    const now = Date.now()
    for (const r of roots) known.set(rootKey(r), { path: r, at: now })
    for (const [k, v] of known) if (now - v.at > cfg.rootsTtlMs) known.delete(k)
    while (known.size > 50) known.delete(known.keys().next().value as string)
  }

  const scanRoots = (): string[] => [...known.values()].map((v) => v.path)
  /** What the next scan covers; null = every project folder. */
  const scanTarget = (): string[] | null => (wantsAll ? null : scanRoots())

  function needsScan(roots: string[]): boolean {
    const now = Date.now()
    return roots.some((r) => {
      const at = scannedAt.get(rootKey(r))
      return at === undefined || now - at > cfg.staleMs
    })
  }

  /** Starts a background scan unless one is running. Never awaited by request handlers. */
  function startScan(): boolean {
    if (scan || disposed) return false
    const roots = scanTarget()
    if (roots?.length === 0) return false
    const report = dirsReport()
    if (report.dirs.join('\n') !== builtDirsKey) buildIndexer(report)
    const mine = new AbortController()
    scan = mine
    doPost()
    void (async () => {
      try {
        await loadPromise
        let told = Date.now()
        const r = await indexer.scan(roots, mine.signal, () => {
          if (mine.signal.aborted || Date.now() - told < cfg.progressMs) return
          told = Date.now()
          postChanged()
        })
        if (mine.signal.aborted) return
        if (!roots) {
          const found = await refreshOrphans()
          if (mine.signal.aborted) return
          orphans = found
        }
        const parts: string[] = []
        if (r.failed && r.failed > 0) parts.push(`Could not read ${r.failed} transcript file(s) (see \`orca plugin logs\`)`)
        if (r.cacheWriteError) {
          orca.log(`index cache write failed: ${r.cacheWriteError}`)
          parts.push('index cache could not be saved')
        }
        if (thumbClearFailed) parts.push('thumbnail cache could not be cleared')
        scanError = parts.length > 0 ? parts.join('; ').replace(/^./, (c) => c.toUpperCase()) : null
        orca.log(`scan done: ${roots ? `${roots.length} root(s)` : 'everything'}, ${r.filesRead} file(s) read, changed=${r.changed}, failed=${r.failed ?? 0}`)
      } catch (e) {
        if (!mine.signal.aborted) {
          scanError = `Indexing failed: ${errMsg(e)}`
          orca.log(scanError)
        }
      } finally {
        if (scan === mine) {
          scan = null
          const now = Date.now()
          // A scan of everything covers the known roots too.
          for (const r of roots ?? [ALL_KEY, ...scanRoots()]) scannedAt.set(rootKey(r), now)
          if (!mine.signal.aborted && !disposed) {
            postChanged()
            // A root (or scope "all") that arrived while this scan ran has not been scanned yet.
            if ((scanTarget() ?? [ALL_KEY]).some((r) => !scannedAt.has(rootKey(r)))) startScan()
          }
        }
      }
    })()
    return true
  }

  /** Reads pins; rethrows so a write based on it can never clobber stored pins. */
  async function readPinsStrict(): Promise<string[]> {
    const v = await orca.storage.get('pins')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  }

  async function readPinsLenient(): Promise<{ pins: string[]; failed: boolean }> {
    try {
      return { pins: await readPinsStrict(), failed: false }
    } catch (e) {
      orca.log(`pins read failed: ${errMsg(e)}`)
      return { pins: [], failed: true }
    }
  }

  async function readTitles(): Promise<Map<string, string>> {
    return asTitles(await orca.storage.get('titles'))
  }

  async function readMarksLenient(): Promise<{ hidden: string[]; titles: Map<string, string>; failed: boolean }> {
    try {
      const [hidden, titles] = await Promise.all([orca.storage.get('hidden'), readTitles()])
      return { hidden: asKeys(hidden), titles, failed: false }
    } catch (e) {
      orca.log(`hidden/titles read failed: ${errMsg(e)}`)
      return { hidden: [], titles: new Map(), failed: true }
    }
  }

  async function refreshOrphans(): Promise<Item[]> {
    // Windows and macOS ignore case in file names, so a transcript may spell one differently.
    const fold = (k: string): string => (pathsEnv().platform === 'linux' ? k : k.toLowerCase())
    const known = new Set(indexer.query(null).items.map((i) => fold(i.key)))
    return findOrphanVisuals(deps.chatScratchDir ?? chatScratchDir(pathsEnv()), (k) => known.has(fold(k)), (m) => orca.log(m))
  }

  /** Every indexed item plus the orphan visuals still on disk, newest first. */
  function queryAll(): { items: Item[]; sessions: Record<string, SessionRef> } {
    const q = indexer.query(null)
    const keys = new Set(q.items.map((i) => i.key))
    const extra = orphans.filter((o) => !keys.has(o.key) && fs.existsSync(o.filePath!))
    if (extra.length === 0) return q
    return { items: [...q.items, ...extra].sort((a, b) => b.updatedAt - a.updatedAt), sessions: q.sessions }
  }

  /** Names the source of a cwd, with the workspaces and Bots as they are now. */
  async function sourceResolver(): Promise<ReturnType<typeof createSourceResolver>> {
    let listed: unknown = null
    try {
      listed = await host().call('workspace.list')
    } catch (e) {
      orca.log(`sources: workspace.list failed: ${errMsg(e)}`)
    }
    return createSourceResolver(pathsEnv(), toKnownWorkspaces(listed), (m) => orca.log(m))
  }

  async function withSources(q: { items: Item[]; sessions: Record<string, SessionRef> }): Promise<typeof q> {
    const sourceOf = await sourceResolver()
    return {
      items: q.items.map((i) => ({ ...i, source: i.orphan ? NO_TRANSCRIPT : sourceOf(i.lastCwd).source })),
      sessions: Object.fromEntries(Object.entries(q.sessions).map(([id, s]) => [id, { ...s, source: sourceOf(s.cwd).source }]))
    }
  }

  async function waitLoaded(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([loadPromise, new Promise<void>((res) => (timer = setTimeout(res, cfg.loadWaitMs)))])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async function list(scope: Scope): Promise<ListResponse> {
    if (scope !== 'repo' && scope !== 'worktree' && scope !== 'all') throw invalid('scope must be "repo", "worktree" or "all"')
    const all = scope === 'all'
    wantsAll = all
    const { pins, failed: pinsFailed } = await readPinsLenient()
    const marks = await readMarksLenient()
    let context = emptyContext
    let roots: string[] = []
    let error: string | undefined
    let remote = false
    try {
      const r = await resolveScope(host(), scope, (m) => orca.log(m))
      context = r.context
      roots = r.roots
      if (!all) error = r.error
      remote = !all && !!r.remote
    } catch (e) {
      // "all" needs no workspace: a Bot's chat has none.
      if (!all) error = errMsg(e)
    }
    await waitLoaded()
    const report = dirsReport()
    const dirsError =
      report.dirs.length === 0
        ? `No Claude projects folder found (looked in: ${report.looked.join(', ') || 'nowhere'}).${
            report.missingConfigured.length > 0 ? ` Configured folder(s) not found: ${report.missingConfigured.join(', ')}.` : ''
          } Check the 'Claude config folders' setting.`
        : undefined
    if (roots.length > 0) remember(roots)
    if (!scan && needsScan(all ? [ALL_KEY] : roots)) startScan()
    let items: Item[] = []
    let sessions: Record<string, SessionRef> = {}
    if (all || roots.length > 0) {
      try {
        ;({ items, sessions } = all ? await withSources(queryAll()) : indexer.query(roots))
        items = applyTitles(items, marks.titles)
      } catch (e) {
        error = `Index query failed: ${errMsg(e)}`
        orca.log(error)
      }
    }
    if (items.length > 0 && thumbs) {
      try {
        items = await thumbs.fill(items.map((i) => ({ ...i })))
      } catch (e) {
        orca.log(`thumbs fill failed: ${errMsg(e)}`)
      }
    }
    return fitAnswer({
      rev: indexer.rev,
      indexing: scan !== null,
      scope,
      context,
      items,
      sessions,
      pins,
      hidden: marks.hidden,
      lastIndexedAt: indexer.lastIndexedAt,
      ...(remote ? { remote } : {}),
      ...(((e) => (e ? { error: e } : {}))(error ?? dirsError ?? scanError ?? (pinsFailed ? 'Could not read pins' : marks.failed ? 'Could not read hidden items and new names' : undefined)))
    })
  }

  async function refresh(full: boolean): Promise<{ started: boolean; reason?: string }> {
    if (disposed) return { started: false, reason: 'Worker is stopping' }
    if (!wantsAll && known.size === 0) {
      try {
        const r = await resolveScope(host(), 'repo')
        if (r.roots.length === 0) return { started: false, reason: r.error ?? 'No worktrees to scan' }
        remember(r.roots)
      } catch (e) {
        orca.log(`refresh: no roots (${errMsg(e)})`)
        return { started: false, reason: errMsg(e) }
      }
    }
    if (full) {
      scan?.abort()
      // Hold the slot while clearing so a list/pin in the gap neither posts "not indexing" nor starts a scan.
      const gate = new AbortController()
      scan = gate
      scanError = null
      thumbClearFailed = false
      scannedAt.clear()
      try {
        await indexer.clear()
        try {
          await thumbs?.clearAll()
        } catch (e) {
          thumbClearFailed = true
          scanError = 'Thumbnail cache could not be cleared'
          orca.log(`thumbnail cache clear failed: ${errMsg(e)}`)
        }
      } catch (e) {
        if (scan === gate) scan = null
        throw e
      }
      if (scan !== gate) return { started: false, reason: 'Refresh was superseded' }
      scan = null
    }
    return { started: startScan() }
  }

  async function open(key: string, mode: OpenMode = 'tab'): Promise<OpenResult> {
    if (typeof key !== 'string' || !key) throw invalid('key is required')
    if (mode !== 'tab' && mode !== 'beside') throw invalid('mode must be "tab" or "beside"')
    let item: Item | null
    try {
      item = await findItem(key)
    } catch (e) {
      orca.log(`open: index query failed: ${errMsg(e)}`)
      return { ok: false, reason: `Index query failed: ${errMsg(e)}` }
    }
    if (!item) return { ok: false, reason: 'Item not found in the index; try refreshing' }
    if (typeof item.url !== 'string' || !OPEN_URL.test(item.url)) {
      return { ok: false, reason: 'Refusing to open a URL that is not https://claude.ai/... or file:///...' }
    }
    if (item.missing) return { ok: false, reason: 'The file of this visual no longer exists' }
    let resolved: Pick<ResolvedScope, 'context' | 'error'>
    try {
      resolved = await resolveScope(host(), 'repo', (m) => orca.log(m))
    } catch (e) {
      resolved = { context: emptyContext, error: errMsg(e) }
    }
    const focused = resolved.context.worktreePath
    // Without a focused worktree (a Bot's chat), or when Orca refuses it: where the item was made.
    const made = item.orphan ? null : (await sourceResolver())(item.lastCwd)
    const own = made?.openPath
    if (focused) {
      const r = await openIn(item, focused, mode)
      if (r.ok || !r.refused || !own || rootKey(own) === rootKey(focused)) return r.ok ? { ok: true } : { ok: false, reason: r.reason }
      orca.log(`open ${item.key}: trying the folder it was made in`)
    }
    if (!own) return { ok: false, reason: resolved.error ?? 'No workspace focused' }
    const r = await openIn(item, own, mode)
    // The tab opens without switching worktrees: say where it is.
    return r.ok ? { ok: true, openedIn: made!.source.name } : { ok: false, reason: r.reason }
  }

  /** Opens the item's tab in one Orca folder. `refused`: Orca answered with an error, so no tab was made. */
  async function openIn(item: Item, worktreePath: string, mode: OpenMode): Promise<OpenResult & { refused?: boolean }> {
    try {
      const split = mode === 'beside' ? 'right' : undefined
      const created = await deps.runCli(tabCreateArgs(item.url, worktreePath, split), cfg.openTimeoutMs, settings.cliPath)
      const pageId = extractPageId(created)
      if (pageId) {
        // `tab create` opens the tab without showing it; bring it to the front. The tab is already
        // open, so a failed focus is logged, not reported as a failed open.
        try {
          await deps.runCli(tabFocusArgs(pageId, worktreePath), cfg.openTimeoutMs, settings.cliPath)
        } catch (e) {
          orca.log(`open: could not focus tab ${pageId}: ${errMsg(e)}`)
        }
      } else {
        orca.log(`open ${item.key}: tab create returned no page id (output: ${snippet(created)})`)
      }
      if (item.kind === 'claude' && thumbs && pageId) thumbs.captureOpened(pageId, { ...item })
      return { ok: true }
    } catch (e) {
      orca.log(`open failed: ${errMsg(e)}`)
      return { ok: false, reason: errMsg(e), refused: e instanceof CliError && e.refused }
    }
  }

  function checkKey(key: unknown): void {
    if (typeof key !== 'string' || !key || key.length > MAX_KEY_LEN) throw invalid('invalid key')
  }

  /** The item in any scope: the panel may show "all". */
  async function findItem(key: string): Promise<Item | null> {
    checkKey(key)
    await waitLoaded()
    return queryAll().items.find((i) => i.key === key) ?? null
  }

  async function thumb(key: string): Promise<ThumbResult> {
    if (!thumbs) return { kind: 'none', reason: 'Previews unavailable' }
    const item = await findItem(key)
    if (!item) return { kind: 'none', reason: 'Item not found in the index' }
    return thumbs.get(item)
  }

  async function thumbStore(key: string, rev: string, dataUrl: string): Promise<{ ok: boolean; reason?: string }> {
    if (!thumbs) return { ok: false, reason: 'Previews unavailable' }
    const item = await findItem(key)
    if (!item) return { ok: false, reason: 'Item not found in the index' }
    return thumbs.store(item, rev, dataUrl)
  }

  /** Serialised: two quick changes must not read the same stored value and lose one. */
  function serial<T>(run: () => Promise<T>): Promise<T> {
    const result = writeChain.then(run)
    writeChain = result.catch(() => {})
    return result
  }

  function pin(key: string, pinned: boolean): Promise<{ pins: string[] }> {
    checkKey(key)
    return serial(async () => {
      const rest = (await readPinsStrict()).filter((k) => k !== key)
      const pins = pinned ? [...rest, key].slice(-MAX_PINS) : rest
      await orca.storage.set('pins', pins)
      postChanged()
      return { pins }
    })
  }

  function hide(key: string, hide: boolean): Promise<{ hidden: string[] }> {
    checkKey(key)
    return serial(async () => {
      const hidden = setHidden(asKeys(await orca.storage.get('hidden')), key, hide)
      await orca.storage.set('hidden', hidden)
      postChanged()
      return { hidden }
    })
  }

  function rename(key: string, title: string): Promise<{ ok: boolean }> {
    checkKey(key)
    if (typeof title !== 'string') throw invalid('title must be a string')
    return serial(async () => {
      const original = (await findItem(key))?.title
      const before = await readTitles()
      const next = setTitle(before, key, title, original)
      const dropped = [...before.keys()].filter((k) => k !== key && !next.has(k)).length
      if (dropped > 0) orca.log(`titles: ${dropped} oldest new name(s) dropped to stay within the storage limit`)
      await orca.storage.set('titles', Object.fromEntries(next))
      postChanged()
      return { ok: true }
    })
  }

  async function activate(o: OrcaWorkerApi): Promise<void> {
    orca = o
    disposed = false
    try {
      settings = readSettings(await orca.settings.get())
    } catch (e) {
      orca.log(`settings read failed: ${errMsg(e)}`)
    }
    buildIndexer()
    thumbs = createThumbManager({
      dir: deps.thumbsDir ?? thumbsDir(pathsEnv()),
      log: (m) => orca.log(m),
      enabled: () => settings.visualPreviews && !disposed,
      browser: () => findBrowser(settings.browserPath, pathsEnv()),
      runCli: (args, timeoutMs) => deps.runCli(args, timeoutMs, settings.cliPath),
      onStored: () => {
        if (!disposed) postChanged()
      },
      io: deps.thumbIo?.io,
      proc: deps.thumbIo?.proc
    })

    disposables.push(
      orca.panels.handle('artifacts.list', (input) => list((input as { scope: Scope } | undefined)?.scope as Scope)),
      orca.panels.handle('artifacts.refresh', (input) => refresh(Boolean((input as { full?: boolean } | undefined)?.full))),
      orca.panels.handle('artifacts.open', (input) => {
        const i = (input ?? {}) as { key?: string; mode?: OpenMode }
        return open(i.key as string, i.mode ?? 'tab')
      }),
      orca.panels.handle('artifacts.thumb', (input) => thumb((input as { key: string } | undefined)?.key as string)),
      orca.panels.handle('artifacts.thumbStore', (input) => {
        const i = input as { key: string; rev: string; dataUrl: string } | undefined
        return thumbStore(i?.key as string, i?.rev as string, i?.dataUrl as string)
      }),
      orca.panels.handle('artifacts.pin', async (input) =>
        pin((input as { key: string })?.key, Boolean((input as { pinned: boolean })?.pinned))
      ),
      orca.panels.handle('artifacts.hide', (input) => {
        const i = input as { key: string; hidden: boolean } | undefined
        return hide(i?.key as string, Boolean(i?.hidden))
      }),
      orca.panels.handle('artifacts.rename', (input) => {
        const i = input as { key: string; title: string } | undefined
        return rename(i?.key as string, i?.title as string)
      }),
      orca.events.on('workspace.changed', () => {
        postChanged()
      }),
      orca.events.on('agent.status.changed', (p) => {
        if (p.state !== 'done' && p.state !== 'waiting') return
        if (debounce) clearTimeout(debounce)
        debounce = setTimeout(() => {
          debounce = null
          startScan()
        }, cfg.debounceMs)
      }),
      orca.settings.onDidChange(() => {
        void (async () => {
          try {
            const next = readSettings(await orca.settings.get())
            const dirsChanged = next.claudeDirs !== settings.claudeDirs
            if (!next.visualPreviews) thumbs?.abortAll()
            settings = next
            if (!dirsChanged) return
            scan?.abort()
            scan = null
            scannedAt.clear()
            buildIndexer()
            postChanged()
          } catch (e) {
            orca.log(`settings change failed: ${errMsg(e)}`)
          }
        })()
      })
    )
    orca.log('artifacts worker ready')
  }

  async function deactivate(): Promise<void> {
    disposed = true
    scan?.abort()
    scan = null
    thumbs?.abortAll()
    if (trailing) clearTimeout(trailing)
    if (debounce) clearTimeout(debounce)
    trailing = debounce = null
    for (const d of disposables.splice(0)) {
      try {
        d.dispose()
      } catch (e) {
        orca.log(`dispose failed: ${errMsg(e)}`)
      }
    }
    deps.killCli()
  }

  return { activate, deactivate }
}

// Real wiring. The indexer is imported lazily so this module loads even where it is not needed.
let instance: ReturnType<typeof createWorker> | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const { Indexer } = await import('./indexer/index.ts')
  const runner = createCliRunner(undefined, undefined, (m) => orca.log(m))
  instance = createWorker({
    createIndexer: (opts) => new Indexer(opts) as unknown as IndexerLike,
    async runCli(args, timeoutMs, cliPathSetting) {
      const cli = resolveCli(cliPathSetting, defaultFinderEnv())
      if (!cli) throw new CliError('cli_not_found', CLI_HINT)
      return runner.run(cli, args, timeoutMs)
    },
    killCli: () => runner.killAll()
  })
  await instance.activate(orca)
}

export async function deactivate(): Promise<void> {
  await instance?.deactivate()
  instance = null
}
