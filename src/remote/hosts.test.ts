import { test, assert } from 'orca/testing'
import { matchRemoteHost, orcaHosts, parseRemoteHosts, sshHostProblem } from './hosts.ts'

const UUID = '11111111-2222-3333-4444-555555555555'
const hostList = {
  id: 'local',
  ok: true,
  result: {
    hosts: [
      { kind: 'local', name: 'this machine', id: 'local', selector: '--host local', platform: 'win32' },
      { kind: 'ssh', name: 'Build Box', id: 'target-1', selector: '--host ssh:target-1', connected: true, platform: 'linux' },
      { kind: 'environment', name: 'My Mac', id: UUID, platform: 'darwin', selector: "--environment 'My Mac'" }
    ]
  }
}

test('settings: names with spaces and "=", ids, comments and blank lines', () => {
  const r = parseRemoteHosts(`# my hosts\r\n\r\n  My Mac = me@mac.local \nruntime:${UUID}=mac\nssh:target-1 = build_box-1\nA = B = c.example\nv6 = me@fe80::1`)
  assert.deepEqual(r.problems, [])
  assert.deepEqual(r.entries, [
    { line: 3, name: 'My Mac', host: 'me@mac.local' },
    { line: 4, name: `runtime:${UUID}`, host: 'mac' },
    { line: 5, name: 'ssh:target-1', host: 'build_box-1' },
    { line: 6, name: 'A = B', host: 'c.example' },
    { line: 7, name: 'v6', host: 'me@fe80::1' }
  ])
  assert.deepEqual(parseRemoteHosts(undefined), { entries: [], problems: [] })
})

test('settings: every bad line is reported with its number', () => {
  const r = parseRemoteHosts(['no separator', '= host', 'a =', 'b = -oProxyCommand=x', 'c=good', 'C  = other', 'd = me@host:22', 'e=-oX=y'].join('\n'))
  assert.deepEqual(r.entries.map((e) => e.name), ['c'])
  assert.deepEqual(r.problems.map((p) => p.line), [1, 2, 3, 4, 6, 7, 8])
  assert.match(r.problems[4]!.reason, /already set on line 5/)
  assert.match(r.problems[5]!.reason, /~\/\.ssh\/config/)
})

test('settings: hostile SSH hosts are refused', () => {
  const bad = ['', '-v', '-oProxyCommand=calc', 'a b', 'a;b', 'a|b', 'a&b', 'a$(id)', 'a`id`', "a'b", 'a"b', 'a\\b', 'a/b', 'a%h', 'a*', 'a\nb', 'a\0b', 'me@-x', '-l@x', '@x', 'me@', 'a@b@c', 'ssh://me@x', 'x'.repeat(300), 'ñandu']
  for (const h of bad) assert.ok(sshHostProblem(h), JSON.stringify(h))
  for (const h of ['mac', 'me@mac.local', '192.0.2.7', '::1', 'a_b-c.d']) assert.equal(sshHostProblem(h), null, h)
})

test('hosts: read from the CLI envelope, its result, a bare array or JSON text; junk is left out', () => {
  const want = [
    { hostId: 'ssh:target-1', name: 'Build Box' },
    { hostId: `runtime:${UUID}`, name: 'My Mac' }
  ]
  assert.deepEqual(orcaHosts(hostList), want)
  assert.deepEqual(orcaHosts(hostList.result), want)
  assert.deepEqual(orcaHosts(hostList.result.hosts), want)
  assert.deepEqual(orcaHosts(JSON.stringify(hostList)), want)
  assert.deepEqual(orcaHosts(null, { result: { environments: [{ id: UUID, name: 'My Mac' }] } }), [want[1]])
  assert.deepEqual(orcaHosts(hostList, { environments: [{ id: UUID, name: 'My Mac' }] }), want)
  assert.deepEqual(orcaHosts('not json', { environments: [null, 3, { id: 4 }, { id: 'x' }] }), [])
})

test('match: by id, bare id, percent-encoded id and name; an id line wins', () => {
  const hosts = orcaHosts(hostList)
  const find = (hostId: string | null, text: string) => {
    const m = matchRemoteHost(hostId, parseRemoteHosts(text).entries, hosts)
    return m.ok ? m.entry.host : m.code
  }
  assert.equal(find(`runtime:${UUID}`, 'my  mac = a'), 'a')
  assert.equal(find(`runtime:${UUID}`, `My Mac = a\nruntime:${UUID} = b`), 'b')
  assert.equal(find(`runtime:${UUID}`, `${UUID} = c`), 'c')
  assert.equal(find('ssh:target-1', 'Build Box = d'), 'd')
  assert.equal(find('ssh:a%20b', 'ssh:a b = e'), 'e')
  assert.equal(find('ssh:unknown', 'Build Box = d'), 'not_configured')
  assert.equal(find('ssh:%zz', 'Build Box = d'), 'not_configured')
  assert.equal(find(null, 'My Mac = a'), 'local')
  assert.equal(find('local', 'My Mac = a'), 'local')
})

test('match: a name two hosts share is refused unless the id is used', () => {
  const hosts = [...orcaHosts(hostList), { hostId: 'ssh:target-2', name: 'my mac' }]
  const m = matchRemoteHost(`runtime:${UUID}`, parseRemoteHosts('My Mac = a').entries, hosts)
  assert.ok(!m.ok && m.code === 'ambiguous' && m.message.includes(`runtime:${UUID} = a`))
  assert.ok(matchRemoteHost('ssh:target-2', parseRemoteHosts('ssh:target-2 = b').entries, hosts).ok)
})
