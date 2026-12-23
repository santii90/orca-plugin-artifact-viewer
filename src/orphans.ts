// Chat visuals on disk that no Claude transcript points to (made in another agent's chat, or the
// transcript is gone). Only `<chat-scratch>/<chatId>/<file>.html`, never deeper (node_modules etc.).
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Item } from './types.ts'

const CHAT_ID = /^[0-9a-f]{8,64}$/i
const FILE_RE = /^[A-Za-z0-9._-]+\.html$/
const TITLE_BYTES = 8192

/** Orca's chat scratch folder: `<Orca's user data>/chat-scratch`. */
export function chatScratchDir(e: { home: string; platform: string; env: Record<string, string | undefined> }): string {
  if (e.platform === 'win32') {
    return path.win32.join(e.env.APPDATA || path.win32.join(e.home, 'AppData', 'Roaming'), 'orca', 'chat-scratch')
  }
  if (e.platform === 'darwin') return path.posix.join(e.home, 'Library', 'Application Support', 'orca', 'chat-scratch')
  return path.posix.join(e.env.XDG_CONFIG_HOME || path.posix.join(e.home, '.config'), 'orca', 'chat-scratch')
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

/** Decodes the HTML entities a <title> may hold (&amp; &#65; &#x41; ...). */
export function decodeEntities(t: string): string {
  return t.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (all, hex?: string, dec?: string, name?: string) => {
    if (name) return NAMED[name.toLowerCase()] ?? all
    const n = hex ? parseInt(hex, 16) : parseInt(dec!, 10)
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all
  })
}

/** The page's <title>, looked for in the first bytes of the file. */
async function titleOf(file: string): Promise<string> {
  const fh = await fs.promises.open(file, 'r')
  try {
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(TITLE_BYTES), 0, TITLE_BYTES, 0)
    const m = /<title[^>]*>([^<]{1,200})<\/title>/i.exec(buffer.subarray(0, bytesRead).toString('utf8'))
    return m ? decodeEntities(m[1]!).replace(/\s+/g, ' ').trim() : ''
  } finally {
    await fh.close()
  }
}

/** Visual items for the HTML files under `scratchDir` that `isKnown` does not recognise. Never throws. */
export async function findOrphanVisuals(
  scratchDir: string,
  isKnown: (key: string) => boolean,
  log: (msg: string) => void
): Promise<Item[]> {
  const readDir = async (dir: string): Promise<fs.Dirent[]> => {
    try {
      return await fs.promises.readdir(dir, { withFileTypes: true })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log(`orphans: cannot read ${dir}: ${String(e)}`)
      return []
    }
  }
  const out: Item[] = []
  for (const chat of await readDir(scratchDir)) {
    if (!chat.isDirectory() || !CHAT_ID.test(chat.name)) continue
    for (const f of await readDir(path.join(scratchDir, chat.name))) {
      const key = `visual:${chat.name}/${f.name}`
      if (!f.isFile() || !FILE_RE.test(f.name) || isKnown(key)) continue
      const filePath = path.join(scratchDir, chat.name, f.name)
      try {
        const at = Math.round((await fs.promises.stat(filePath)).mtimeMs)
        out.push({
          key,
          kind: 'visual',
          url: pathToFileURL(filePath).href,
          filePath,
          title: (await titleOf(filePath)) || f.name.replace(/\.html$/i, ''),
          firstSeenAt: at,
          updatedAt: at,
          publishCount: 1,
          versions: [],
          sessionIds: [],
          lastCwd: '',
          orphan: true
        })
      } catch (e) {
        log(`orphans: cannot read ${filePath}: ${String(e)}`)
      }
    }
  }
  return out
}
