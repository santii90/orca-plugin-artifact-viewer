// Test helpers. Runs the generated scripts for real with a local POSIX sh (Git Bash on Windows) in place of ssh,
// against temp folders. Nothing here connects anywhere.
import { assert } from 'orca/testing'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRemoteSource, type RemoteSource } from './source.ts'
import { createSshRunner, type SpawnFn } from './ssh.ts'

export const win = process.platform === 'win32'
const BIN = win
  ? ['C:\\Program Files\\Git\\usr\\bin', path.join(os.homedir(), 'AppData\\Local\\Programs\\Git\\usr\\bin')].find((d) => fs.existsSync(path.join(d, 'sh.exe')))
  : '/bin'
if (!BIN) throw new Error('These tests need a POSIX sh: install Git for Windows')
const SH = path.join(BIN, win ? 'sh.exe' : 'sh')
const PATH = win ? BIN : (process.env.PATH ?? '/usr/bin:/bin')

export const ROOT = '/work/demo'
export const DIR = '-work-demo'

export type Remote = {
  tmp: string
  dir: string
  cacheDir: string
  logs: string[]
  scripts: string[]
  /** Everything the "remote" printed. */
  out: string
  src: RemoteSource
  /** Set to make the next connections fail like ssh does. */
  offline: string | null
  /** Kills the connection after this many output bytes. */
  cutAt: number | null
  reopen(): RemoteSource
}

function mk(o: { shim?: string } = {}): Remote {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rmtest-'))
  const dir = path.join(tmp, 'home', '.claude', 'projects', DIR)
  fs.mkdirSync(dir, { recursive: true })
  const r = { tmp, dir, cacheDir: path.join(tmp, 'cache'), logs: [], scripts: [], out: '', offline: null, cutAt: null } as unknown as Remote
  const fakeSsh = ((_file: string, args: string[]) => {
    assert.deepEqual(args.slice(-3), ['--', 'me@mac', 'sh -s'])
    if (r.offline) return spawn(SH, ['-c', `printf '%s\\n' "$1" >&2; exit 255`, 'ssh', r.offline], { stdio: 'pipe', env: { PATH } })
    const child = spawn(SH, ['-s'], {
      stdio: 'pipe',
      windowsHide: true,
      env: { PATH: o.shim ? `${o.shim}${path.delimiter}${PATH}` : PATH, HOME: path.join(tmp, 'home') }
    })
    const end = child.stdin.end.bind(child.stdin)
    child.stdin.end = ((s: string) => {
      r.scripts.push(s)
      return end(s)
    }) as typeof child.stdin.end
    let sent = 0
    child.stdout.on('data', (c: Buffer) => {
      r.out += c.toString('utf8')
      sent += c.length
      if (r.cutAt === null || sent < r.cutAt) return
      // What the shell's children still print is lost, as when ssh dies.
      child.stdout.removeAllListeners('data').resume()
      child.kill('SIGKILL')
    })
    return child
  }) as unknown as SpawnFn
  r.reopen = () => {
    const runner = createSshRunner({ spawn: fakeSsh, finder: { home: tmp, platform: 'linux', env: {}, exists: () => true } })
    return (r.src = createRemoteSource({ host: 'me@mac', cacheDir: r.cacheDir, runner, log: (m) => r.logs.push(m) }))
  }
  r.reopen()
  return r
}
const cleanup = (r: Remote) => fs.rmSync(r.tmp, { recursive: true, force: true })
export async function using(fn: (r: Remote) => Promise<void>, o?: { shim?: string }) {
  const r = mk(o)
  try {
    await fn(r)
  } finally {
    cleanup(r)
  }
}

let n = 0
export const base = (type: string, extra: object, o: object = {}) => ({
  type, uuid: `u-${++n}`, isSidechain: false, timestamp: '2026-01-02T10:00:00.000Z', entrypoint: 'cli', cwd: ROOT, sessionId: 's1', gitBranch: 'main', ...extra, ...o
})
export const use = (id: string, input: object = {}, name = 'Artifact', o: object = {}) =>
  base('assistant', { message: { content: [{ type: 'text', text: 'PRIVATE words' }, { type: 'tool_use', id, name, input }] } }, o)
export const result = (id: string, tur: unknown, content: unknown = 'PRIVATE result', o: object = {}) =>
  base('user', { message: { content: [{ type: 'tool_result', tool_use_id: id, content }] }, toolUseResult: tur }, o)
export const pub = (slug: string, title = `T ${slug}`) => ({ url: `https://claude.ai/artifact/${slug}`, title, version: `v-${slug}` })
export const mcp = (slug: string, title = `T ${slug}`) => [{ type: 'text', text: JSON.stringify({ ...pub(slug, title), note: 'a "quoted" \\ word' }) }]
export const jl = (lines: unknown[]) => lines.map((l) => JSON.stringify(l) + '\n').join('')
export const titles = (x: { items: { title: string }[] }) => x.items.map((i) => i.title).sort()
