// The user's own marks on items, kept in the plugin's storage: hidden from the list, and renamed.
// Pure helpers; the worker reads and writes the storage.
import type { Item } from './types.ts'

export const MAX_HIDDEN = 2000
export const MAX_TITLES = 2000
export const MAX_TITLE_LEN = 200
/** UTF-8 bytes of the stored titles; Orca refuses a stored value over 256 KiB. */
export const MAX_TITLES_BYTES = 240 * 1024
export const MAX_KEY_LEN = 500

const validKey = (k: unknown): k is string => typeof k === 'string' && k.length > 0 && k.length <= MAX_KEY_LEN

/** Storage value -> hidden keys (anything else is dropped). */
export function asKeys(v: unknown): string[] {
  return Array.isArray(v) ? v.filter(validKey) : []
}

/** Storage value -> item key -> the user's title (anything else is dropped). */
export function asTitles(v: unknown): Map<string, string> {
  const out = new Map<string, string>()
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out
  for (const [k, t] of Object.entries(v)) {
    const title = typeof t === 'string' ? cleanTitle(t) : ''
    if (validKey(k) && title) out.set(k, title)
  }
  return out
}

/** One trimmed line without control characters, capped. '' means "back to the original". */
export function cleanTitle(t: string): string {
  const line = t.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim()
  // By code point, so an emoji at the cap is never cut in half.
  return line.length <= MAX_TITLE_LEN ? line : [...line].slice(0, MAX_TITLE_LEN).join('').trim()
}

/** Adds `key` (newest last, the oldest dropped beyond the cap) or removes it. */
export function setHidden(list: string[], key: string, hidden: boolean): string[] {
  const rest = list.filter((k) => k !== key)
  return hidden ? [...rest, key].slice(-MAX_HIDDEN) : rest
}

/** Sets the user's title for `key`, or clears it when empty or the same as the original. */
export function setTitle(titles: Map<string, string>, key: string, title: string, original?: string): Map<string, string> {
  const next = new Map(titles)
  next.delete(key)
  const t = cleanTitle(title)
  if (t && t !== original) next.set(key, t)
  // Bytes of each `"key":"title",` in the stored JSON.
  const cost = (k: string, v: string): number => Buffer.byteLength(JSON.stringify(k)) + Buffer.byteLength(JSON.stringify(v)) + 2
  let size = 1
  for (const [k, v] of next) size += cost(k, v)
  // Insertion order: the oldest renames go first, so the newest one is always kept.
  for (const [k, v] of next) {
    if (next.size <= MAX_TITLES && size <= MAX_TITLES_BYTES) break
    next.delete(k)
    size -= cost(k, v)
  }
  return next
}

/** Items with the user's titles applied; the found title moves to `originalTitle`. */
export function applyTitles(items: Item[], titles: Map<string, string>): Item[] {
  if (titles.size === 0) return items
  return items.map((i) => {
    const t = titles.get(i.key)
    return t && t !== i.title ? { ...i, title: t, originalTitle: i.title } : i
  })
}
