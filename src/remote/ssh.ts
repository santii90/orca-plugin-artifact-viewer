// Runs one script on an SSH host with the user's own `ssh`: spawned directly (no shell), key or
// agent login only, the script on stdin. Host key checking is left exactly as the user configured it.
import { spawn as nodeSpawn } from 'node:child_process'
import path from 'node:path'
import { defaultFinderEnv, type CliFinderEnv } from '../cli.ts'
import { sshHostProblem } from './hosts.ts'

export type RemoteErrorCode =
  | 'invalid_host'
  | 'invalid_roots'
  | 'ssh_not_found'
  | 'unreachable'
  | 'auth_refused'
  | 'host_key_unknown'
  | 'host_key_changed'
  | 'timeout'
  | 'output_limit'
  | 'remote_unsupported'
  | 'remote_failed'
  | 'aborted'

export class RemoteError extends Error {
  code: RemoteErrorCode
  /** ssh's own words, for the plugin log. May hold an address: not for the panel. */
  detail?: string
  constructor(code: RemoteErrorCode, message: string, detail?: string) {
    super(message)
    this.code = code
    if (detail) this.detail = detail
  }
}

/** Absolute path of the ssh executable, or null. Windows' own OpenSSH first, then the one in Git. */
export function findSsh(e: CliFinderEnv = defaultFinderEnv()): string | null {
  const win = e.platform === 'win32'
  const p = win ? path.win32 : path.posix
  const known = win
    ? [
        p.join(e.env.SystemRoot ?? e.env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe'),
        'C:\\Program Files\\Git\\usr\\bin\\ssh.exe',
        'C:\\Program Files (x86)\\Git\\usr\\bin\\ssh.exe',
        p.join(e.home, 'AppData', 'Local', 'Programs', 'Git', 'usr', 'bin', 'ssh.exe')
      ]
    : ['/usr/bin/ssh', '/usr/local/bin/ssh', '/opt/homebrew/bin/ssh']
  const dirs = String(e.env.PATH ?? e.env.Path ?? '')
    .split(win ? ';' : ':')
    .filter((d) => p.isAbsolute(d))
  return [...known, ...dirs.map((d) => p.join(d, win ? 'ssh.exe' : 'ssh'))].find((c) => e.exists(c)) ?? null
}

export function sshArgs(host: string, connectTimeoutS = 10): string[] {
  const why = sshHostProblem(host)
  if (why) throw new RemoteError('invalid_host', `Invalid SSH host: ${why}`)
  return [
    '-T',
    '-x',
    '-a',
    ...[
      'BatchMode=yes',
      `ConnectTimeout=${connectTimeoutS}`,
      'ServerAliveInterval=15',
      'ServerAliveCountMax=3',
      // Settings the user may have for interactive use of this alias, which would break or widen this one.
      'ClearAllForwardings=yes',
      'PermitLocalCommand=no',
      'RemoteCommand=none',
      // A ControlPersist master started here would outlive us and hold our pipes open.
      'ControlMaster=no',
      // Drops login banners; every message classified below is an error.
      'LogLevel=ERROR'
    ].flatMap((o) => ['-o', o]),
    '--',
    host,
    'sh -s'
  ]
}

/** The worker's environment is minimal on Windows: add what ssh needs to find keys, sockets and proxies. */
export function sshEnv(e: Pick<CliFinderEnv, 'home' | 'platform' | 'env'>): NodeJS.ProcessEnv {
  const env = { ...e.env } as NodeJS.ProcessEnv
  env.HOME ??= e.home
  if (e.platform === 'win32') {
    const root = (env.SystemRoot ??= env.SYSTEMROOT ?? 'C:\\Windows')
    env.USERPROFILE ??= e.home
    env.APPDATA ??= path.win32.join(e.home, 'AppData', 'Roaming')
    env.LOCALAPPDATA ??= path.win32.join(e.home, 'AppData', 'Local')
    env.ProgramData ??= env.PROGRAMDATA ?? 'C:\\ProgramData'
    env.ComSpec ??= env.COMSPEC ?? path.win32.join(root, 'System32', 'cmd.exe')
    if (!env.PATH && !env.Path) env.PATH = `${path.win32.join(root, 'System32')};${root}`
  }
  // Never pop up a password window.
  env.SSH_ASKPASS_REQUIRE = 'never'
  return env
}

/** Turns a failed ssh run into one line a person can act on. */
export function explainSsh(host: string, exitCode: number | null, stderr: string): RemoteError {
  const detail = stderr.trim().slice(0, 2000) || `exit code ${exitCode}`
  const err = (code: RemoteErrorCode, message: string): RemoteError => new RemoteError(code, message, detail)
  // 255 is ssh itself; anything else is the exit code of the remote command.
  if (exitCode !== 255) {
    if (exitCode === 127 || exitCode === 126 || /not (found|recognized)/i.test(stderr)) {
      return err('remote_unsupported', `${host} has no POSIX shell (sh). Only macOS and Linux hosts are supported.`)
    }
    return err('remote_failed', `The reader script failed on ${host} (exit code ${exitCode ?? 'unknown'})`)
  }
  if (/IDENTIFICATION HAS CHANGED/i.test(stderr)) {
    return err('host_key_changed', `The host key of ${host} has changed. Check that it is the right computer, then fix its known_hosts entry from a terminal.`)
  }
  if (/host key verification failed|host key is known|authenticity of host/i.test(stderr)) {
    return err('host_key_unknown', `The host key of ${host} is not trusted yet. Connect once from a terminal (ssh ${host}) and accept it.`)
  }
  if (/permission denied|too many authentication failures|no (more|supported) authentication methods/i.test(stderr)) {
    return err('auth_refused', `${host} refused the SSH key. Log in with a key or ssh-agent; passwords are not supported.`)
  }
  if (/could not resolve hostname|name or service not known|nodename nor servname/i.test(stderr)) {
    return err('unreachable', `SSH does not know the host ${host}. Check the name or add it to ~/.ssh/config.`)
  }
  if (/timed out|refused|no route to host|unreachable|connection (closed|reset|aborted)|not responding|broken pipe/i.test(stderr)) {
    return err('unreachable', `Could not reach ${host} over SSH. Is it on, awake and accepting SSH connections?`)
  }
  return err('remote_failed', `SSH to ${host} failed. Try \`ssh ${host}\` from a terminal.`)
}

type ChildStream = { on(ev: 'data', cb: (chunk: Buffer) => void): unknown }
export type SshChild = {
  stdin: { on(ev: 'error', cb: (e: Error) => void): unknown; end(data: string): unknown }
  stdout: ChildStream
  stderr: ChildStream
  on(ev: 'error', cb: (e: NodeJS.ErrnoException) => void): unknown
  on(ev: 'exit' | 'close', cb: (code: number | null) => void): unknown
  kill(signal?: NodeJS.Signals): unknown
}
export type SpawnFn = (file: string, args: string[], options: Record<string, unknown>) => SshChild

export type SshRunOptions = {
  /** Receives stdout as it arrives. Throwing ends the run with that error. */
  onStdout(chunk: Buffer): void
  signal?: AbortSignal
}

export type SshRunner = {
  /** Runs `script` on `host`. Runs for the same host wait for each other. Rejects with RemoteError. */
  run(host: string, script: string, opts: SshRunOptions): Promise<void>
  /** Kills every connection and refuses new ones (plugin shutdown). */
  close(): void
  running(): number
}

export type SshRunnerOptions = {
  spawn?: SpawnFn
  finder?: CliFinderEnv
  connectTimeoutS?: number
  /** Longest silence allowed; the remote side can go quiet while it searches a large file. */
  idleTimeoutMs?: number
  totalTimeoutMs?: number
  maxStdoutBytes?: number
}

const MAX_STDERR = 16 * 1024
/** How long to wait for the pipes to drain once ssh has exited. */
const DRAIN_MS = 2000

export function createSshRunner(o: SshRunnerOptions = {}): SshRunner {
  const spawn = o.spawn ?? (nodeSpawn as unknown as SpawnFn)
  const finder = o.finder ?? defaultFinderEnv()
  const idleMs = o.idleTimeoutMs ?? 90_000
  const totalMs = o.totalTimeoutMs ?? 10 * 60_000
  const maxBytes = o.maxStdoutBytes ?? 64 * 1024 * 1024
  const active = new Set<(e: RemoteError) => void>()
  const queues = new Map<string, Promise<void>>()
  let closed = false
  const stopped = (): RemoteError => new RemoteError('aborted', 'The SSH read was stopped')

  function start(host: string, script: string, opts: SshRunOptions): Promise<void> {
    if (closed || opts.signal?.aborted) return Promise.reject(stopped())
    const file = findSsh(finder)
    if (!file) return Promise.reject(new RemoteError('ssh_not_found', 'ssh was not found on this computer. Install the OpenSSH client.'))
    return new Promise((resolve, reject) => {
      let child: SshChild
      try {
        child = spawn(file, sshArgs(host, o.connectTimeoutS), {
          env: sshEnv(finder),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          shell: false
        })
      } catch (e) {
        reject(e instanceof RemoteError ? e : new RemoteError('ssh_not_found', 'ssh could not be started', String(e)))
        return
      }
      let settled = false
      let stderr = ''
      let bytes = 0
      let idle: ReturnType<typeof setTimeout> | undefined
      let drain: ReturnType<typeof setTimeout> | undefined
      const settle = (e?: unknown): void => {
        if (settled) return
        settled = true
        clearTimeout(idle)
        clearTimeout(drain)
        clearTimeout(total)
        active.delete(abort)
        opts.signal?.removeEventListener('abort', onAbort)
        if (e) reject(e)
        else resolve()
      }
      /** Settles first: nothing the dying process still prints is used. */
      const abort = (e: unknown): void => {
        settle(e)
        try {
          child.kill('SIGKILL')
        } catch {
          // already gone
        }
      }
      const onAbort = (): void => abort(stopped())
      const late = (ms: number): RemoteError =>
        new RemoteError('timeout', `${host} did not answer in time (${Math.round(ms / 1000)} s)`)
      const arm = (): void => {
        clearTimeout(idle)
        idle = setTimeout(() => abort(late(idleMs)), idleMs)
      }
      const total = setTimeout(() => abort(late(totalMs)), totalMs)
      active.add(abort)
      opts.signal?.addEventListener('abort', onAbort)
      arm()

      child.stdout.on('data', (chunk) => {
        if (settled) return
        arm()
        bytes += chunk.length
        if (bytes > maxBytes) return abort(new RemoteError('output_limit', `${host} sent more data than expected`))
        try {
          opts.onStdout(chunk)
        } catch (e) {
          abort(e)
        }
      })
      child.stderr.on('data', (chunk) => {
        if (stderr.length < MAX_STDERR) stderr += chunk.toString('utf8').slice(0, MAX_STDERR - stderr.length)
      })
      child.on('error', (e) =>
        settle(
          e.code === 'ENOENT'
            ? new RemoteError('ssh_not_found', 'ssh was not found on this computer. Install the OpenSSH client.', String(e))
            : new RemoteError('remote_failed', 'ssh could not be started', String(e))
        )
      )
      const finish = (code: number | null): void => settle(code === 0 ? undefined : explainSsh(host, code, stderr))
      child.on('exit', (code) => {
        if (!settled) drain = setTimeout(() => finish(code), DRAIN_MS)
      })
      child.on('close', finish)
      // ssh may exit before it reads the script; its exit code tells why.
      child.stdin.on('error', () => {})
      child.stdin.end(script)
    })
  }

  return {
    running: () => active.size,
    close() {
      closed = true
      for (const abort of [...active]) abort(stopped())
    },
    run(host, script, opts) {
      const why = sshHostProblem(host)
      if (why) return Promise.reject(new RemoteError('invalid_host', `Invalid SSH host: ${why}`))
      const result = (queues.get(host) ?? Promise.resolve()).then(() => start(host, script, opts))
      const tail = result.catch(() => {})
      queues.set(host, tail)
      void tail.then(() => {
        if (queues.get(host) === tail) queues.delete(host)
      })
      return result
    }
  }
}
