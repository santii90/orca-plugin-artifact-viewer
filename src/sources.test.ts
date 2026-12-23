import { test, assert } from 'orca/testing'
import { botFolderOf, createSourceResolver, toKnownWorkspaces } from './sources.ts'
import { chatScratchDir, decodeEntities } from './orphans.ts'

test('botFolderOf: at or below ~/.orca/bots/<folder>, by the rules of each platform', () => {
  assert.equal(botFolderOf('/home/u/.orca/bots/helper', '/home/u', 'linux'), 'helper')
  assert.equal(botFolderOf('/home/u/.orca/bots/helper/a/b', '/home/u', 'linux'), 'helper')
  assert.equal(botFolderOf('/Users/u/.orca/bots/helper', '/Users/u/', 'darwin'), 'helper')
  assert.equal(botFolderOf('C:\\Users\\u\\.orca\\bots\\Helper\\a', 'C:\\Users\\u', 'win32'), 'Helper')
  assert.equal(botFolderOf('c:/users/u/.orca/bots/helper', 'C:\\Users\\u', 'win32'), 'helper')
  for (const cwd of ['', 'helper', '/home/u/.orca/bots', '/home/u/.orca/botsy/helper', '/home/u/dev', '/home/v/.orca/bots/x']) {
    assert.equal(botFolderOf(cwd, '/home/u', 'linux'), null, cwd)
  }
  assert.equal(botFolderOf('D:\\x', 'C:\\Users\\u', 'win32'), null)
})

test('sources: bot.json name, else the folder; read once; a broken file is logged', () => {
  const reads: string[] = []
  const logs: string[] = []
  const files: Record<string, string> = {
    '/home/u/.orca/bots/one/bot.json': '{"name":"First Bot"}',
    '/home/u/.orca/bots/two/bot.json': '{"name":"  "}',
    '/home/u/.orca/bots/three/bot.json': '{oops'
  }
  const env = { home: '/home/u', platform: 'linux', readText: (p: string) => { reads.push(p); return files[p] ?? null } }
  const of = createSourceResolver(env, [], (m) => logs.push(m))
  const name = (f: string) => of(`/home/u/.orca/bots/${f}`).source.name
  assert.deepEqual(['one', 'one', 'two', 'three', 'four'].map(name), ['First Bot', 'First Bot', 'two', 'three', 'four'])
  assert.equal(reads.length, 4)
  assert.equal(logs.length, 1)
  assert.deepEqual(of('/home/u/.orca/bots/one/sub'), {
    source: { id: 'bot:one', kind: 'bot', name: 'First Bot' }, openPath: '/home/u/.orca/bots/one'
  })
})

test('sources: the innermost local workspace, else the folder; same names keep different ids', () => {
  const known = toKnownWorkspaces({ workspaces: [
    { path: 'C:\\dev\\app', name: 'main', branch: 'refs/heads/main', hostId: 'local' },
    { path: 'C:\\dev\\app\\nested', name: 'Nested', branch: 'x', hostId: null },
    { path: '/srv/app', name: 'remote', branch: 'main', hostId: 'ssh:box' },
    { path: 'D:\\old\\app', name: 'main', branch: 'main' },
    { name: 'no path' }, null
  ] })
  assert.deepEqual(known.map((w) => w.name), ['app', 'Nested', 'app'])
  const of = createSourceResolver({ home: 'C:\\Users\\u', platform: 'win32', readText: () => null }, known)
  assert.equal(of('c:/dev/app/src').openPath, 'C:\\dev\\app')
  assert.equal(of('C:\\dev\\app\\nested\\x').source.name, 'Nested')
  assert.notEqual(of('C:\\dev\\app').source.id, of('D:\\old\\app').source.id)
  assert.deepEqual(of('C:\\dev\\apple'), { source: { id: 'folder:c:/dev/apple', kind: 'folder', name: 'apple' }, openPath: null })
  assert.equal(of('').source.name, 'Unknown folder')
  assert.deepEqual(toKnownWorkspaces(null), [])
})

test('chatScratchDir: Orca\'s user data folder per platform', () => {
  assert.equal(chatScratchDir({ home: 'C:\\Users\\u', platform: 'win32', env: {} }), 'C:\\Users\\u\\AppData\\Roaming\\orca\\chat-scratch')
  assert.equal(chatScratchDir({ home: 'C:\\Users\\u', platform: 'win32', env: { APPDATA: 'D:\\Data' } }), 'D:\\Data\\orca\\chat-scratch')
  assert.equal(chatScratchDir({ home: '/Users/u', platform: 'darwin', env: {} }), '/Users/u/Library/Application Support/orca/chat-scratch')
  assert.equal(chatScratchDir({ home: '/home/u', platform: 'linux', env: {} }), '/home/u/.config/orca/chat-scratch')
  assert.equal(chatScratchDir({ home: '/home/u', platform: 'linux', env: { XDG_CONFIG_HOME: '/cfg' } }), '/cfg/orca/chat-scratch')
})

test('decodeEntities: named, decimal and hex; unknown or invalid ones stay', () => {
  assert.equal(decodeEntities('a &amp; b &lt;c&gt; &#65;&#x42; &nope; &#0; &#x110000;'), 'a & b <c> AB &nope; &#0; &#x110000;')
})
