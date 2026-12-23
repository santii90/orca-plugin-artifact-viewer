// Runs the generated scripts for real with a local sh; see testkit.ts.
import { test, assert } from 'orca/testing'
import fs from 'node:fs'
import path from 'node:path'
import { remoteCacheFile } from './source.ts'
import { jl, pub, result, ROOT, titles, use, using } from './testkit.ts'

test('remote: truncated, rewritten and deleted files', () =>
  using(async (r) => {
    const f = path.join(r.dir, 'a.jsonl')
    const g = path.join(r.dir, 'b.jsonl')
    fs.writeFileSync(f, jl([use('t1'), result('t1', pub('One'))]))
    fs.writeFileSync(g, jl([use('t2'), result('t2', pub('Two'))]))
    assert.deepEqual(titles(await r.src.scan([ROOT])), ['T One', 'T Two'])
    // Rewritten and larger, with a newline right where the old offset was: only the fingerprint tells.
    const old = fs.statSync(g).size
    const head = jl([use('t3'), result('t3', pub('New'))])
    fs.writeFileSync(g, head + ' '.repeat(Math.max(0, old - head.length - 1)) + '\n' + jl([use('t4'), result('t4', pub('Four'))]))
    fs.writeFileSync(f, jl([use('t5')]))
    assert.deepEqual(titles(await r.src.scan([ROOT])), ['T Four', 'T New'])
    fs.rmSync(g)
    assert.deepEqual(titles(await r.src.scan([ROOT])), [])
    fs.appendFileSync(f, jl([result('t5', pub('Five'))]))
    assert.deepEqual(titles(await r.src.scan([ROOT])), ['T Five'])
    fs.rmSync(r.dir, { recursive: true })
    assert.deepEqual(titles(await r.src.scan([ROOT])), [])
  }))

test('remote: offline returns the cached items and the error, also in a new process', () =>
  using(async (r) => {
    fs.writeFileSync(path.join(r.dir, 'a.jsonl'), jl([use('t1'), result('t1', pub('One'))]))
    const first = await r.src.scan([ROOT])
    r.offline = 'ssh: connect to host 192.0.2.7 port 22: Connection timed out'
    const src = r.reopen()
    assert.deepEqual(titles(await src.query([ROOT])), ['T One'])
    const off = await src.scan([ROOT])
    assert.deepEqual(titles(off), ['T One'])
    assert.equal(off.error!.code, 'unreachable')
    assert.equal(off.status.state, 'error')
    assert.equal(off.status.lastIndexedAt, first.status.lastIndexedAt)
    r.offline = null
    assert.equal((await src.scan([ROOT])).error, undefined)
    await src.clear()
    assert.ok(!fs.existsSync(remoteCacheFile(r.cacheDir, 'me@mac')))
    assert.deepEqual(titles(await src.query([ROOT])), [])
  }))

test('remote: a cut connection keeps finished files, and nothing is counted twice', () =>
  using(async (r) => {
    const many = Array.from({ length: 1500 }, (_, i) => [use(`o${i}`), result(`o${i}`, pub(`Old${i}`))]).flat()
    const recent = path.join(r.dir, 'new.jsonl')
    fs.writeFileSync(path.join(r.dir, 'old.jsonl'), jl(many))
    fs.utimesSync(path.join(r.dir, 'old.jsonl'), 1_700_000_000, 1_700_000_000)
    fs.writeFileSync(recent, jl([use('t1'), result('t1', pub('One'))]))
    r.cutAt = 20_000
    const cut = await r.src.scan([ROOT])
    assert.ok(cut.error)
    assert.deepEqual(titles(cut), ['T One'])
    r.cutAt = null
    const full = await r.src.scan([ROOT])
    assert.equal(full.error, undefined)
    assert.equal(full.items.length, 1501)
    assert.ok(full.items.every((i) => i.publishCount === 1))
  }))
