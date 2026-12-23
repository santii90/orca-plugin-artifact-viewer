#!/usr/bin/env node
// Tries the remote reader against a real SSH host, outside Orca. Read-only on the remote side; the
// cache goes to a temp folder that is deleted at the end. Needs Node 22.18+.
//   node scripts/remote-check.mjs <ssh host> <absolute path of the repo or worktree on that host>
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRemoteSource } from '../src/remote/source.ts'
import { createSshRunner } from '../src/remote/ssh.ts'

const [host, ...roots] = process.argv.slice(2)
if (!host || roots.length === 0) {
  console.error('usage: node scripts/remote-check.mjs <ssh host> <remote folder>...')
  process.exit(2)
}
const cacheDir = mkdtempSync(path.join(os.tmpdir(), 'artifacts-remote-check-'))
const runner = createSshRunner()
try {
  const source = createRemoteSource({ host, cacheDir, runner, log: (m) => console.error(`  ${m}`) })
  for (const name of ['first scan', 'second scan']) {
    const t = Date.now()
    const { items, status, error } = await source.scan(roots)
    console.log(
      `${name}: ${error ? `${error.code}: ${error.message}` : status.state}, ${items.length} artifact(s), ` +
        `${status.filesRead} file(s) read, ${status.failed} failed, ${(status.bytesReceived / 1024).toFixed(1)} KB received, ${Date.now() - t} ms`
    )
    if (error) {
      process.exitCode = 1
      break
    }
    if (status.projectsFound === false) console.log('  no ~/.claude/projects folder on that host')
    if (name === 'first scan') {
      for (const i of items.slice(0, 20)) console.log(`  ${new Date(i.updatedAt).toISOString().slice(0, 10)}  ${i.title}  ${i.url}`)
    }
  }
} finally {
  runner.close()
  rmSync(cacheDir, { recursive: true, force: true })
}
