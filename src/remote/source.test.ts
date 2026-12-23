// Runs the generated scripts for real with a local sh; see testkit.ts.
import { test, assert } from 'orca/testing'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Indexer } from '../indexer/index.ts'
import { base, DIR, jl, mcp, pub, result, ROOT, titles, use, using } from './testkit.ts'

test('remote: gives the same claude items as the local indexer for the same transcripts', () =>
  using(async (r) => {
    const fixtures = fileURLToPath(new URL('../../test/fixtures/transcripts/', import.meta.url))
    const local = path.join(r.tmp, 'local', 'projects', DIR)
    fs.mkdirSync(local, { recursive: true })
    for (const f of ['sample.jsonl', 'mcp-publish.jsonl']) {
      const text = fs.readFileSync(path.join(fixtures, f), 'utf8').replace(/"cwd":"[^"]*"/g, `"cwd":"${ROOT}"`)
      fs.writeFileSync(path.join(r.dir, f), text)
      fs.writeFileSync(path.join(local, f), text)
    }
    const ix = new Indexer({ cacheFile: path.join(r.tmp, 'local.json'), projectsDirs: [path.dirname(local)], log() {} })
    await ix.scan([ROOT])
    const want = ix.query([ROOT])
    const got = await r.src.scan([ROOT])
    assert.equal(got.error, undefined)
    assert.equal(got.status.state, 'ok')
    const claude = want.items.filter((i) => i.kind === 'claude')
    assert.ok(claude.length > 0)
    assert.deepEqual(got.items, claude)
    for (const [sid, s] of Object.entries(got.sessions)) {
      const w = want.sessions[sid]!
      assert.deepEqual([s.title, s.cwd, s.entrypoint, s.gitBranch], [w.title, w.cwd, w.entrypoint, w.gitBranch])
      assert.ok(s.transcriptPath.startsWith('/') && s.transcriptPath.includes(`/.claude/projects/${DIR}/`))
    }
  }))

test('remote: conversation, page content and visuals never cross the connection', () =>
  using(async (r) => {
    const html = `<p class="x">PRIVATE \\ "page"</p>\n`.repeat(60_000) // about 2 MB in one line
    const slugged = { url: 'x', files: ['PRIVATE'] }
    fs.writeFileSync(path.join(r.dir, 'a.jsonl'), jl([
      { type: 'ai-title', aiTitle: 'Session "one" é', sessionId: 's1' },
      { type: 'ai-title', aiTitle: 'Session "one" é', sessionId: 's1' },
      base('user', { message: { content: 'PRIVATE prompt about additionalWorkingDirectories and "ai-title"' } }),
      base('attachment', { attachment: { type: 'environment', snapshot: { additionalWorkingDirectories: ['/PRIVATE/dir'] } } }),
      use('toolu_1', { content: html, title: 'Big "page"', base: slugged }, 'mcp__claude-artifacts__publish_version'),
      result('toolu_1', mcp('Big1', 'Big "page"'), mcp('Big1', 'Big "page"')),
      base('assistant', { message: { content: [{ type: 'text', text: 'PRIVATE ::orca-visual{file="x.html"}' }] } }),
      use('toolu_2', { command: 'cat PRIVATE' }, 'Bash'),
      result('toolu_2', { stdout: 'PRIVATE' }),
      use('toolu_3', { file_path: '/PRIVATE.html', description: 'Desc' }),
      result('toolu_3', { ...pub('Art3'), path: '/PRIVATE.html' }),
      use('toolu_4'),
      base('user', { message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_4', is_error: true, content: 'PRIVATE error' }] }, toolUseResult: 'PRIVATE error' })
    ]))
    const got = await r.src.scan([ROOT])
    assert.equal(got.error, undefined)
    assert.deepEqual(titles(got), ['Big "page"', 'T Art3'])
    assert.equal(got.items.find((i) => i.key === 'claude:Art3')!.description, 'Desc')
    assert.equal(got.sessions.s1!.title, 'Session "one" é')
    assert.ok(!r.out.includes('PRIVATE'), r.out)
    assert.ok(r.out.length < 4000, String(r.out.length))
    // The script holds the encoded folder name, not the path.
    assert.ok(!r.scripts[0]!.includes(ROOT))
  }))

test('remote: reads only what was appended; pending publishes and partial lines wait', () =>
  using(async (r) => {
    const f = path.join(r.dir, 'a.jsonl')
    const last = JSON.stringify(result('t1', pub('One')))
    fs.writeFileSync(f, jl([use('t0'), result('t0', pub('Zero')), use('t1')]) + last.slice(0, 60))
    assert.deepEqual(titles(await r.src.scan([ROOT])), ['T Zero'])

    // Nothing new: only the listing runs.
    r.scripts = []
    const idle = await r.src.scan([ROOT])
    assert.equal(idle.status.filesRead, 0)
    assert.equal(r.scripts.length, 1)

    // A new source starts from the cache file, and the pending id travels to the remote side.
    fs.appendFileSync(f, last.slice(60) + '\n')
    r.reopen()
    r.out = ''
    const next = await r.src.scan([ROOT])
    assert.deepEqual(titles(next), ['T One', 'T Zero'])
    assert.ok(!r.out.includes('Zero'))
    assert.ok(r.scripts.at(-1)!.includes("'a:t1'"))
    assert.equal(next.status.filesRead, 1)
  }))
