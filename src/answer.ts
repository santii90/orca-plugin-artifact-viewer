// The `artifacts.list` answer as the panel gets it: without what the panel never reads, and within
// Orca's size limit for a panel answer.
import type { Item, ListItem, ListResponse, ListSession, SessionRef, SessionVersions } from './types.ts'

/** Orca refuses a panel answer over 1 MiB (UTF-8 bytes of its JSON); this leaves room for the envelope. */
export const MAX_ANSWER_BYTES = 900 * 1024
/** As many as the List detail and the Sessions version trail show. */
export const SENT_VERSIONS = 4

export type FullAnswer = Omit<ListResponse, 'items' | 'sessions' | 'omitted'> & {
  items: Item[]
  sessions: Record<string, SessionRef>
}

export function slimItem(item: Item): ListItem {
  const { firstSeenAt, versions, ...rest } = item
  const out: ListItem = { ...rest, versions: versions.slice(-SENT_VERSIONS).map(({ at, sessionId, action }) => ({ at, sessionId, action })) }
  if (versions.length <= SENT_VERSIONS) return out
  // The Sessions view counts each chat's publishes: tell it about the chats that lost some.
  const cut = new Set(versions.slice(0, -SENT_VERSIONS).map((v) => v.sessionId))
  const counts: Record<string, SessionVersions> = {}
  for (const v of versions) {
    if (!cut.has(v.sessionId)) continue
    const c = counts[v.sessionId]
    if (c) c.count++
    else counts[v.sessionId] = { count: 1, action: v.action }
  }
  out.sessionVersions = counts
  return out
}

function slimSession({ transcriptPath, firstAt, ...rest }: SessionRef): ListSession {
  return rest
}

const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v))

/**
 * Slims the answer and, when it is still over `maxBytes`, leaves out the oldest items (`items` come
 * newest first). Pinned items always stay. `omitted` counts the dropped ones that are not hidden.
 */
export function fitAnswer({ items, sessions, ...head }: FullAnswer, maxBytes = MAX_ANSWER_BYTES): ListResponse {
  const slim = items.map(slimItem)
  const all = Object.fromEntries(Object.entries(sessions).map(([id, s]) => [id, slimSession(s)]))
  const whole: ListResponse = { ...head, items: slim, sessions: all }
  if (bytes(whole) <= maxBytes) return whole

  const sent: Record<string, ListSession> = {}
  const keep = new Set<ListItem>()
  let used = bytes({ ...head, items: [], sessions: {}, omitted: items.length })
  /** Bytes the item adds, with the chats no kept item has brought yet (+ separators). */
  const cost = (item: ListItem): number =>
    item.sessionIds.reduce((n, id) => (id in sent || !all[id] ? n : n + bytes(id) + bytes(all[id]) + 2), bytes(item) + 1)
  const take = (item: ListItem): void => {
    used += cost(item)
    keep.add(item)
    for (const id of item.sessionIds) if (all[id]) sent[id] = all[id]
  }
  const pins = new Set(head.pins)
  for (const item of slim) if (pins.has(item.key)) take(item)
  for (const item of slim) {
    if (pins.has(item.key)) continue
    if (used + cost(item) > maxBytes) break
    take(item)
  }
  const hidden = new Set(head.hidden)
  const omitted = slim.filter((i) => !keep.has(i) && !hidden.has(i.key)).length
  return { ...head, items: slim.filter((i) => keep.has(i)), sessions: sent, ...(omitted ? { omitted } : {}) }
}
