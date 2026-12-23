// Index of the claude.ai artifacts published on one SSH host. The remote side sends reduced transcript
// lines (see script.ts); they go through the same parser and merge as local transcripts, so the
// result is ordinary Item objects. State is cached per host, so later scans only read what is new.
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { Item, SessionRef } from '../types.ts'
import { emptyCache, readCache, removeCache, writeCacheAtomic, type CacheData } from '../indexer/cache.ts'
import { dirMatchesAnyRoot } from '../indexer/encode.ts'
import { queryFiles } from '../indexer/merge.ts'
import { applyLine, newFileState, type FileState } from '../indexer/parse.ts'
import { sshHostProblem } from './hosts.ts'
import { createFrameReader, listScript, readScript, type ReadJob } from './script.ts'
import { RemoteError, type RemoteErrorCode, type SshRunner } from './ssh.ts'

/** Raise when script.ts starts sending more, so that old caches are rebuilt. */
const REMOTE_CACHE_VERSION = 1

/** `check`: fingerprint of the bytes before `offset`; it tells an appended file from a rewritten one. */
type RemoteFileState = FileState & { check?: string }

export type RemoteStatus = {
  /**
   * ok: everything was read. partial: connected, but some files or folders could not be read.
   * error: the scan did not finish; items are what was known before plus the files read so far.
   */
  state: 'ok' | 'partial' | 'error'
  /** Last scan that finished (kept in the cache), or null. */
  lastIndexedAt: number | null
  /** False when the host has no ~/.claude/projects; null when that was not found out. */
  projectsFound: boolean | null
  filesRead: number
  failed: number
  bytesReceived: number
  changed: boolean
  cacheWriteError?: string
}

export type RemoteScanResult = {
  items: Item[]
  sessions: Record<string, SessionRef>
  status: RemoteStatus
  error?: { code: RemoteErrorCode; message: string }
}

export type RemoteSource = {
  /** Reads what is new and returns the items for `roots`. Never rejects: problems are in `error`. */
  scan(roots: string[], signal?: AbortSignal): Promise<RemoteScanResult>
  /** The items known now, from memory or the cache file, without connecting. */
  query(roots: string[]): Promise<{ items: Item[]; sessions: Record<string, SessionRef> }>
  /** Forgets everything, on disk too (full refresh). */
  clear(): Promise<void>
  /** Increases whenever the index changes. */
  readonly rev: number
  readonly lastIndexedAt: number | null
}

export type RemoteSourceOptions = {
  /** ssh alias or [user@]host, as checked by parseRemoteHosts. */
  host: string
  /** The plugin's cache folder. */
  cacheDir: string
  /** Shared by all sources, so that a host has one connection at a time and shutdown stops them all. */
  runner: SshRunner
  log?: (msg: string) => void
  now?: () => number
}

/** `<cacheDir>/remote-v1-<readable part>-<hash>.json`: safe on every file system, and one per host. */
export function remoteCacheFile(cacheDir: string, host: string): string {
  const readable = host.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)
  const hash = createHash('sha256').update(host).digest('hex').slice(0, 16)
  return path.join(cacheDir, `remote-v${REMOTE_CACHE_VERSION}-${readable}-${hash}.json`)
}

type ListedFile = { path: string; size: number; mtimeMs: number }

const isCount = (n: number): boolean => Number.isSafeInteger(n) && n >= 0
const posixDir = path.posix.dirname
const posixBase = path.posix.basename

export function createRemoteSource(o: RemoteSourceOptions): RemoteSource {
  const why = sshHostProblem(o.host)
  if (why) throw new RemoteError('invalid_host', `Invalid SSH host: ${why}`)
  const { host, runner } = o
  const log = o.log ?? (() => {})
  const now = o.now ?? Date.now
  const cacheFile = remoteCacheFile(o.cacheDir, host)
  let data: CacheData = emptyCache()
  let rev = 0
  let loading: Promise<void> | null = null
  let chain: Promise<unknown> = Promise.resolve()

  function load(): Promise<void> {
    loading ??= readCache(cacheFile).then(({ data: d, reason, dropped }) => {
      data = d
      rev++
      if (dropped) log(`remote ${host}: dropped ${dropped} invalid cache entries`)
      if (reason && reason !== 'no cache file') log(`remote ${host}: starting empty: ${reason}`)
    })
    return loading
  }

  /** Runs a script and checks that its output is whole. */
  async function exec(
    script: string,
    status: RemoteStatus,
    signal: AbortSignal | undefined,
    on: { frame(tag: string, f: string[]): void; line?(text: string): void }
  ): Promise<void> {
    let missing: string | null = null
    const reader = createFrameReader({
      line: on.line,
      frame(tag, f) {
        if (tag === '!') missing = f[0] ?? 'unknown'
        else on.frame(tag, f)
      }
    })
    await runner.run(host, script, {
      signal,
      onStdout(chunk) {
        status.bytesReceived += chunk.length
        reader.push(chunk)
      }
    })
    if (missing) throw new RemoteError('remote_unsupported', `${host} lacks a tool this plugin needs: ${missing}`)
    if (!reader.complete()) throw new RemoteError('remote_failed', `The connection to ${host} ended before everything was read`)
  }

  async function list(roots: string[], status: RemoteStatus, signal?: AbortSignal): Promise<{ files: ListedFile[]; changed: boolean }> {
    const files = new Map<string, ListedFile>()
    const readable = new Set<string>()
    const unreadable = new Set<string>()
    await exec(listScript(roots), status, signal, {
      frame(tag, f) {
        if (tag === 'P') status.projectsFound = f[0] === '1'
        else if (tag === 'D') readable.add(f.join('\t'))
        else if (tag === 'X') unreadable.add(f.join('\t'))
        else if (tag === 'F') {
          const [size, mtime] = [Number(f[0]), Number(f[1])]
          const p = f.slice(2).join('\t')
          // Only what was asked for, whatever the other side answers.
          if (!isCount(size) || !Number.isFinite(mtime) || !readable.has(posixDir(p)) || !p.endsWith('.jsonl')) return
          if (!p.startsWith('/') || /[\0-\x1f\x7f]/.test(p) || !dirMatchesAnyRoot(posixBase(posixDir(p)), roots)) return
          files.set(p, { path: p, size, mtimeMs: mtime * 1000 })
        }
      }
    })
    for (const d of unreadable) {
      status.failed++
      log(`remote ${host}: cannot read ${d}`)
    }
    // Forget cached files that are gone, but not the ones in folders that could not be looked at.
    let changed = false
    for (const p of Object.keys(data.files)) {
      const dir = posixDir(p)
      if (files.has(p) || unreadable.has(dir) || unreadable.has(posixDir(dir))) continue
      if (!readable.has(dir) && !dirMatchesAnyRoot(posixBase(dir), roots)) continue
      delete data.files[p]
      changed = true
    }
    // Newest first: if the read is interrupted, the recent sessions are already in.
    return { files: [...files.values()].sort((a, b) => b.mtimeMs - a.mtimeMs), changed }
  }

  async function read(files: ListedFile[], status: RemoteStatus, signal?: AbortSignal): Promise<void> {
    const jobs: Array<ReadJob & { file: ListedFile }> = files.map((file) => {
      const st = data.files[file.path] as RemoteFileState | undefined
      // Same rule as scanFile: a file that shrank or moved back in time is read from the start.
      const tail = st && st.check && file.size >= st.size && file.mtimeMs >= st.mtimeMs
      return {
        file,
        path: file.path,
        offset: tail ? st.offset : 0,
        check: tail ? st.check! : '-',
        pending: tail ? Object.entries(st.pending).map(([id, p]) => `${p.mcp ? 'm' : 'a'}:${id}`) : []
      }
    })
    // Lines go to a copy that replaces the stored state only when the whole file arrived.
    let cur: { index: number; state: RemoteFileState } | null = null
    const finished = new Set<number>()
    let bad = 0
    try {
      await exec(readScript(jobs), status, signal, {
        frame(tag, f) {
          const index = Number(f[0])
          const job = jobs[index]
          if (!job) return
          if (tag === 'B') {
            const [from, end, size] = [Number(f[1]), Number(f[2]), Number(f[3])]
            cur = null
            if (![from, end, size].every(isCount) || (from !== 0 && from !== job.offset) || end < from || size < end) return
            const old = from > 0 ? data.files[job.path] : undefined
            const state: RemoteFileState = old ? structuredClone(old) : newFileState()
            state.offset = end
            state.size = size
            state.mtimeMs = job.file.mtimeMs
            state.check = f[4]
            cur = { index, state }
          } else if (tag === 'N') {
            if (cur?.index === index && (f[1] === '0' || f[1] === '1')) {
              data.files[job.path] = cur.state
              finished.add(index)
              status.filesRead++
              status.changed = true
            }
            cur = null
          }
        },
        line(text) {
          if (!cur) return
          try {
            applyLine(cur.state, JSON.parse(text), 0)
          } catch {
            bad++
          }
        }
      })
    } finally {
      if (bad > 0) log(`remote ${host}: skipped ${bad} unreadable line(s)`)
    }
    const lost = jobs.length - finished.size
    if (lost > 0) {
      status.failed += lost
      log(`remote ${host}: ${lost} transcript(s) could not be read`)
    }
  }

  async function doScan(roots: string[], signal?: AbortSignal): Promise<RemoteScanResult> {
    await load()
    const status: RemoteStatus = {
      state: 'ok',
      lastIndexedAt: data.lastIndexedAt,
      projectsFound: null,
      filesRead: 0,
      failed: 0,
      bytesReceived: 0,
      changed: false
    }
    let error: RemoteScanResult['error']
    try {
      if (!roots.some((r) => r.startsWith('/'))) {
        throw new RemoteError('invalid_roots', 'This workspace has no macOS or Linux folder to look for')
      }
      const listed = await list(roots.filter((r) => r.startsWith('/')), status, signal)
      status.changed = listed.changed
      const stale = listed.files.filter((f) => {
        const st = data.files[f.path]
        return !st || st.size !== f.size || st.mtimeMs !== f.mtimeMs
      })
      if (stale.length > 0) await read(stale, status, signal)
      data.lastIndexedAt = status.lastIndexedAt = now()
      if (status.failed > 0) status.state = 'partial'
    } catch (e) {
      status.state = 'error'
      const known = e instanceof RemoteError
      error = known ? { code: e.code, message: e.message } : { code: 'remote_failed', message: `Could not read ${host}` }
      log(`remote ${host}: ${known ? `${e.code}: ${e.detail ?? e.message}` : String(e)}`)
    }
    if (status.changed) rev++
    if (status.changed || !error) {
      try {
        await writeCacheAtomic(cacheFile, data)
      } catch (e) {
        status.cacheWriteError = String(e)
        log(`remote ${host}: cannot write cache: ${status.cacheWriteError}`)
      }
    }
    return { ...query(roots), status, ...(error ? { error } : {}) }
  }

  // Remote visuals are never listed: their file is on the other computer (see LINE_NEEDLES in script.ts).
  const query = (roots: string[]): { items: Item[]; sessions: Record<string, SessionRef> } =>
    queryFiles(data.files, roots, () => false)

  /** Scans and clears change shared state: one at a time. */
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const r = chain.then(fn)
    chain = r.catch(() => {})
    return r
  }

  return {
    get rev() {
      return rev
    },
    get lastIndexedAt() {
      return data.lastIndexedAt
    },
    scan: (roots, signal) => serial(() => doScan(roots, signal)),
    async query(roots) {
      await load()
      return query(roots)
    },
    clear: () =>
      serial(async () => {
        await load()
        data = emptyCache()
        rev++
        await removeCache(cacheFile)
      })
  }
}
