import { test, assert } from 'orca/testing'
import { EventEmitter } from 'node:events'
import { createSshRunner, explainSsh, findSsh, RemoteError, sshArgs, sshEnv, type SshChild, type SpawnFn } from './ssh.ts'

type Fake = EventEmitter & SshChild & { stdout: EventEmitter; stderr: EventEmitter; killed: string[]; sent: string }
type Call = { file: string; args: string[]; options: Record<string, unknown>; child: Fake }

const finder = { home: 'C:\\Users\\me', platform: 'win32', env: {} as Record<string, string | undefined>, exists: () => true }

function fake(opts: Parameters<typeof createSshRunner>[0] = {}) {
  const calls: Call[] = []
  const spawn = ((file: string, args: string[], options: Record<string, unknown>) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      killed: [] as string[],
      sent: '',
      stdin: { on() {}, end(s: string) { child.sent = s } },
      kill(sig: string) { child.killed.push(sig) }
    }) as unknown as Fake
    calls.push({ file, args, options, child })
    return child
  }) as unknown as SpawnFn
  return { calls, runner: createSshRunner({ spawn, finder, ...opts }) }
}
const tick = () => new Promise((r) => setTimeout(r, 5))
const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e instanceof RemoteError ? e.code : String(e)))
const noop = { onStdout() {} }

test('runner: spawns ssh directly with safe options and the script on stdin', async () => {
  const { calls, runner } = fake()
  const out: string[] = []
  const p = runner.run('me@mac', 'echo hi', { onStdout: (c) => out.push(c.toString()) })
  await tick()
  const { file, args, options, child } = calls[0]!
  assert.equal(file, 'C:\\Windows\\System32\\OpenSSH\\ssh.exe')
  assert.deepEqual(args.slice(-3), ['--', 'me@mac', 'sh -s'])
  assert.ok(args.includes('-T') && args.includes('BatchMode=yes') && args.includes('ConnectTimeout=10'))
  assert.ok(!args.join(' ').match(/StrictHostKeyChecking|UserKnownHostsFile/i))
  assert.equal(options.shell, false)
  assert.equal(child.sent, 'echo hi')
  child.stdout.emit('data', Buffer.from('a'))
  child.emit('close', 0)
  await p
  assert.deepEqual(out, ['a'])
  assert.equal(runner.running(), 0)
})

test('runner: hostile hosts never reach spawn', async () => {
  const { calls, runner } = fake()
  for (const h of ['-oProxyCommand=x', 'a b', 'a;b', '']) assert.equal(await codeOf(runner.run(h, '', noop)), 'invalid_host')
  assert.equal(calls.length, 0)
  assert.throws(() => sshArgs('-v'), /Invalid SSH host/)
})

test('runner: one connection per host, others in parallel', async () => {
  const { calls, runner } = fake()
  const all = [runner.run('a', '1', noop), runner.run('a', '2', noop), runner.run('b', '3', noop)]
  await tick()
  assert.deepEqual(calls.map((c) => c.child.sent), ['1', '3'])
  calls[0]!.child.emit('close', 1) // a failure does not block the queue
  await tick()
  assert.deepEqual(calls.map((c) => c.child.sent), ['1', '3', '2'])
  calls[1]!.child.emit('close', 0)
  calls[2]!.child.emit('close', 0)
  assert.deepEqual((await Promise.allSettled(all)).map((r) => r.status), ['rejected', 'fulfilled', 'fulfilled'])
})

test('runner: idle and total timeouts kill ssh', async () => {
  const idle = fake({ idleTimeoutMs: 20 })
  assert.equal(await codeOf(idle.runner.run('a', '', noop)), 'timeout')
  assert.deepEqual(idle.calls[0]!.child.killed, ['SIGKILL'])
  const total = fake({ totalTimeoutMs: 40, idleTimeoutMs: 1000 })
  const p = codeOf(total.runner.run('a', '', noop))
  const chatty = setInterval(() => total.calls[0]?.child.stdout.emit('data', Buffer.from('.')), 5)
  assert.equal(await p, 'timeout')
  clearInterval(chatty)
  assert.deepEqual(total.calls[0]!.child.killed, ['SIGKILL'])
})

test('runner: output limit, consumer errors, abort and close', async () => {
  const lim = fake({ maxStdoutBytes: 4 })
  const p1 = codeOf(lim.runner.run('a', '', noop))
  await tick()
  lim.calls[0]!.child.stdout.emit('data', Buffer.from('12345'))
  assert.equal(await p1, 'output_limit')

  const { calls, runner } = fake()
  const p2 = codeOf(runner.run('a', '', { onStdout() { throw new Error('boom') } }))
  await tick()
  calls[0]!.child.stdout.emit('data', Buffer.from('x'))
  assert.equal(await p2, 'Error: boom')

  const ac = new AbortController()
  const p3 = codeOf(runner.run('a', '', { ...noop, signal: ac.signal }))
  await tick()
  ac.abort()
  assert.equal(await p3, 'aborted')

  const p4 = codeOf(runner.run('a', '', noop))
  const queued = codeOf(runner.run('a', '', noop))
  await tick()
  runner.close()
  assert.deepEqual([await p4, await queued, await codeOf(runner.run('b', '', noop))], ['aborted', 'aborted', 'aborted'])
  assert.equal(calls.length, 3)
  for (const c of calls) assert.deepEqual(c.child.killed, ['SIGKILL'])
})

test('runner: a missing ssh and a failed spawn are clear errors', async () => {
  const none = fake({ finder: { ...finder, exists: () => false } })
  assert.equal(await codeOf(none.runner.run('a', '', noop)), 'ssh_not_found')
  const { calls, runner } = fake()
  const p = codeOf(runner.run('a', '', noop))
  await tick()
  calls[0]!.child.emit('error', Object.assign(new Error('x'), { code: 'ENOENT' }))
  assert.equal(await p, 'ssh_not_found')
})

test('explainSsh: each failure has its own code and never repeats an address', () => {
  const cases: [string, number, string][] = [
    ['ssh: connect to host 192.0.2.7 port 22: Connection timed out', 255, 'unreachable'],
    ['ssh: connect to host 192.0.2.7 port 22: Connection refused', 255, 'unreachable'],
    ['Connection closed by 192.0.2.7 port 22', 255, 'unreachable'],
    ['ssh: Could not resolve hostname mac: No such host is known.', 255, 'unreachable'],
    ['me@192.0.2.7: Permission denied (publickey,password).', 255, 'auth_refused'],
    ['No ED25519 host key is known for 192.0.2.7 and you have requested strict checking.\nHost key verification failed.', 255, 'host_key_unknown'],
    ['@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\nHost key verification failed.', 255, 'host_key_changed'],
    ['something else', 255, 'remote_failed'],
    ["'sh' is not recognized as an internal or external command", 1, 'remote_unsupported'],
    ['', 127, 'remote_unsupported'],
    ['', 2, 'remote_failed']
  ]
  for (const [stderr, exit, code] of cases) {
    const e = explainSsh('mac', exit, stderr)
    assert.equal(e.code, code, stderr)
    assert.ok(e.message.includes('mac') && !e.message.includes('192.0.2.7'))
  }
  assert.match(explainSsh('mac', 255, 'Host key verification failed.').message, /Connect once from a terminal/)
})

test('findSsh: Windows OpenSSH, then Git, then PATH; env gets what ssh needs', () => {
  const at = (...have: string[]) => findSsh({ ...finder, env: { Path: 'relative;D:\\tools' }, exists: (p) => have.includes(p) })
  const git = 'C:\\Program Files\\Git\\usr\\bin\\ssh.exe'
  assert.equal(at('C:\\Windows\\System32\\OpenSSH\\ssh.exe', git), 'C:\\Windows\\System32\\OpenSSH\\ssh.exe')
  assert.equal(at(git, 'D:\\tools\\ssh.exe'), git)
  assert.equal(at('D:\\tools\\ssh.exe'), 'D:\\tools\\ssh.exe')
  assert.equal(at('relative\\ssh.exe'), null)
  assert.equal(findSsh({ home: '/home/me', platform: 'linux', env: {}, exists: (p) => p === '/usr/bin/ssh' }), '/usr/bin/ssh')
  const env = sshEnv(finder)
  assert.equal(env.USERPROFILE, 'C:\\Users\\me')
  assert.equal(env.SystemRoot, 'C:\\Windows')
  assert.equal(env.ProgramData, 'C:\\ProgramData')
  assert.equal(env.SSH_ASKPASS_REQUIRE, 'never')
})
