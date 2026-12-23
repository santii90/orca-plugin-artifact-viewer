// Runs the generated scripts for real with a local sh; see testkit.ts.
import { test, assert } from 'orca/testing'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createFrameReader, listScript, readScript } from './script.ts'
import { remoteCacheFile } from './source.ts'
import { DIR, jl, pub, result, ROOT, titles, use, using, win } from './testkit.ts'

test('remote: hostile names are data, other folders and links are not read', () =>
  using(async (r) => {
    const projects = path.dirname(r.dir)
    const evil = path.join(projects, `${DIR}-a'b $(touch pwned) ; x`)
    fs.mkdirSync(evil)
    const lines = (slug: string) => jl([use(slug), result(slug, pub(slug))])
    fs.writeFileSync(path.join(evil, "-e '$HOME' `id` é.jsonl"), lines('Evil'))
    fs.mkdirSync(path.join(projects, '-work-demolition'))
    fs.writeFileSync(path.join(projects, '-work-demolition', 'x.jsonl'), lines('Other'))
    fs.mkdirSync(path.join(r.dir, 'sub.jsonl'))
    fs.writeFileSync(path.join(r.dir, 'sub.jsonl', 'y.jsonl'), lines('Sub'))
    fs.writeFileSync(path.join(r.tmp, 'secret.jsonl'), lines('Secret'))
    if (!win) {
      fs.symlinkSync(path.join(r.tmp, 'secret.jsonl'), path.join(r.dir, 'link.jsonl'))
      fs.writeFileSync(path.join(r.dir, 'nl\nx.jsonl'), lines('Newline'))
    }
    const before = fs.readdirSync(r.tmp, { recursive: true }).filter((f) => !String(f).startsWith('cache')).length
    const got = await r.src.scan([ROOT.toUpperCase(), "/x'; touch pwned; '"]) // case-insensitive, like the local indexer
    assert.equal(got.status.state, 'ok')
    assert.deepEqual(titles(got), ['T Evil'])
    assert.ok(!r.scripts.join('').includes('demolition'))
    assert.equal(fs.readdirSync(r.tmp, { recursive: true }).filter((f) => !String(f).startsWith('cache')).length, before)
    assert.throws(() => readScript([{ path: '/a\nb', offset: 0, check: '-', pending: [] }]), /invalid transcript path/)
    assert.ok(!readScript([{ path: '/a', offset: 1, check: "1-1'x", pending: ["a:'; pwn"] }]).includes('pwn'))
  }))

test('remote: works with BSD-style tools', async () => {
  if (process.platform === 'darwin') return // every other test already runs on the real ones
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), 'bsdshim-'))
  const real = win ? '/usr/bin' : ''
  const cmd = (c: string) => (win ? `${real}/${c}` : `$(PATH=/usr/bin:/bin command -v ${c})`)
  const put = (name: string, body: string) => fs.writeFileSync(path.join(shim, name), `#!/bin/sh\n${body}`, { mode: 0o755 })
  // BSD stat has no -c; its -f takes %z %m %N. BSD wc pads its counts; BSD head refuses -c 0.
  put('stat', `if [ "$1" != -f ]; then echo "stat: illegal option -- c" >&2; exit 1; fi\nf=$(printf '%s' "$2" | sed 's/%z/%s/;s/%m/%Y/;s/%N/%n/')\nshift 2\nexec ${cmd('stat')} -c "$f" "$@"\n`)
  put('wc', `${cmd('wc')} "$@" | sed 's/^/       /'\n`)
  put('head', `case "$*" in "-c 0") echo "head: illegal byte count -- 0" >&2; exit 1 ;; esac\nexec ${cmd('head')} "$@"\n`)
  try {
    await using(async (r) => {
      const f = path.join(r.dir, 'a.jsonl')
      fs.writeFileSync(f, jl([use('t1')]))
      assert.equal((await r.src.scan([ROOT])).error, undefined)
      fs.appendFileSync(f, jl([result('t1', pub('One'))]))
      const got = await r.src.scan([ROOT])
      assert.equal(got.status.state, 'ok')
      assert.deepEqual(titles(got), ['T One'])
    }, { shim })
  } finally {
    fs.rmSync(shim, { recursive: true, force: true })
  }
})

test('remote: no projects folder, no usable root, and shell greetings', () =>
  using(async (r) => {
    fs.rmSync(path.join(r.tmp, 'home', '.claude'), { recursive: true })
    const none = await r.src.scan([ROOT])
    assert.equal(none.error, undefined)
    assert.equal(none.status.projectsFound, false)
    assert.equal((await r.src.scan(['C:\\work'])).error!.code, 'invalid_roots')
    const seen: string[] = []
    const fr = createFrameReader({ frame: (t, f) => seen.push(`${t}:${f.join(',')}`), line: (l) => seen.push(l) })
    fr.push(Buffer.from('Welcome!\n\x1eB\t0\n{"a":"\xc3'.slice(0, -1)))
    fr.push(Buffer.concat([Buffer.from([0xc3]), Buffer.from([0xa9]), Buffer.from('"}\n\x1eN\t0\t0\n')]))
    assert.equal(fr.complete(), false)
    fr.push(Buffer.from('\x1eE\nbye\n'))
    assert.deepEqual(seen, ['B:0', '{"a":"é"}', 'N:0,0'])
    assert.equal(fr.complete(), true)
  }))

test('remote: cache files have safe, distinct names; scripts have no carriage returns', () => {
  const a = path.basename(remoteCacheFile('/c', 'Me@Mac.local'))
  assert.match(a, /^remote-v1-me-mac-local-[0-9a-f]{16}\.json$/)
  assert.notEqual(a, path.basename(remoteCacheFile('/c', 'me@mac.local')))
  assert.ok(!(listScript([ROOT]) + readScript([])).includes('\r'))
})
