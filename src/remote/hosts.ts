// The "remote hosts" setting (one `<Orca host name or id> = <ssh host>` per line) and how a
// workspace's `hostId` finds its line. Pure functions: no process is started here.

export type RemoteHostEntry = {
  /** 1-based line in the setting. */
  line: number
  /** Left side: an Orca display name, or an id such as `runtime:<uuid>` or `ssh:<target-id>`. */
  name: string
  /** Right side: an alias from ~/.ssh/config or [user@]host. */
  host: string
}

export type RemoteHostProblem = { line: number; text: string; reason: string }

export type RemoteHostSettings = { entries: RemoteHostEntry[]; problems: RemoteHostProblem[] }

const USER_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/
const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,252}$/
const IPV6_RE = /^[0-9A-Fa-f:]*:[0-9A-Fa-f:]*:[0-9A-Fa-f:.]*$/

/** Why `host` cannot be handed to ssh, or null when it is safe. */
export function sshHostProblem(host: unknown): string | null {
  if (typeof host !== 'string' || host === '') return 'the SSH host is missing'
  if (/\s/.test(host)) return 'the SSH host must not contain spaces'
  if (host.startsWith('-')) return 'the SSH host must not start with "-"'
  if (host.includes('://')) return 'write the SSH host without ssh://'
  const at = host.lastIndexOf('@')
  const user = at < 0 ? null : host.slice(0, at)
  const name = host.slice(at + 1)
  if (user !== null && !USER_RE.test(user)) return 'the SSH user contains characters that are not allowed'
  if (/^[^:]+:\d+$/.test(name)) return 'a port is not supported here: add the host to ~/.ssh/config and use its alias'
  if (!NAME_RE.test(name) && !(name.length <= 45 && IPV6_RE.test(name))) {
    return 'the SSH host may only contain letters, digits, ".", "_" and "-"'
  }
  return null
}

const nameKey = (s: string): string => s.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase()

/** Parses the setting. Blank lines and lines starting with `#` are ignored; every other bad line is reported. */
export function parseRemoteHosts(text: string | undefined | null): RemoteHostSettings {
  const entries: RemoteHostEntry[] = []
  const problems: RemoteHostProblem[] = []
  const seen = new Map<string, number>()
  String(text ?? '')
    .split(/\r\n|\n|\r/)
    .forEach((raw, i) => {
      const line = i + 1
      const t = raw.trim()
      if (!t || t.startsWith('#')) return
      const bad = (reason: string): void => {
        problems.push({ line, text: t.slice(0, 200), reason })
      }
      // A display name may contain "=": then the separator is the last one with a space before it.
      const spaced = Math.max(t.lastIndexOf(' ='), t.lastIndexOf('\t='))
      const eq = spaced >= 0 ? spaced + 1 : t.indexOf('=')
      if (eq < 0) return bad('expected "<Orca host> = <ssh host>"')
      const name = t.slice(0, eq).trim()
      const host = t.slice(eq + 1).trim()
      if (!name) return bad('the Orca host name is missing')
      const why = sshHostProblem(host)
      if (why) return bad(why)
      const first = seen.get(nameKey(name))
      if (first !== undefined) return bad(`"${name}" is already set on line ${first}`)
      seen.set(nameKey(name), line)
      entries.push({ line, name, host })
    })
  return { entries, problems }
}

export type OrcaHost = { hostId: string; name: string }

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The array under `key`, wherever the CLI envelope puts it: JSON text, `{result:{key}}`, `{key}` or the array itself. */
function rows(v: unknown, key: string, depth = 0): Obj[] {
  if (depth > 3) return []
  if (typeof v === 'string') {
    try {
      return rows(JSON.parse(v), key, depth + 1)
    } catch {
      return []
    }
  }
  if (Array.isArray(v)) return v.filter(isObj)
  if (!isObj(v)) return []
  return key in v ? rows(v[key], key, depth + 1) : rows(v.result, key, depth + 1)
}

function toHost(prefix: 'ssh:' | 'runtime:', r: Obj): OrcaHost | null {
  const name = [r.name, r.label, r.displayName].find((x): x is string => typeof x === 'string' && x.trim() !== '')
  if (typeof r.id !== 'string' || !r.id || !name) return null
  return { hostId: r.id.startsWith(prefix) ? r.id : prefix + r.id, name }
}

/**
 * Remote hosts Orca knows, from `orca host list --json` and `orca environment list --json`. Either
 * may be missing or in an unexpected shape; what cannot be read is left out.
 */
export function orcaHosts(hostList: unknown, environmentList?: unknown): OrcaHost[] {
  const out: OrcaHost[] = []
  const add = (h: OrcaHost | null): void => {
    if (h && !out.some((o) => o.hostId === h.hostId && o.name === h.name)) out.push(h)
  }
  for (const r of rows(hostList, 'hosts')) {
    if (r.kind === 'ssh') add(toHost('ssh:', r))
    else if (r.kind === 'environment') add(toHost('runtime:', r))
  }
  for (const r of rows(environmentList, 'environments')) add(toHost('runtime:', r))
  return out
}

export type HostMatch =
  | { ok: true; entry: RemoteHostEntry; name: string | null }
  /** `not_configured`: no line for this host. `ambiguous`: its name is shared, so only an id line is safe. */
  | { ok: false; code: 'local' | 'not_configured' | 'ambiguous'; name: string | null; message: string }

/** Ids may be percent-encoded in `workspace.list` rows. */
function idForms(id: string): string[] {
  try {
    return [...new Set([id, decodeURIComponent(id)])]
  } catch {
    return [id]
  }
}

/** Finds the configured line for a `workspace.list` row's `hostId`. An id line wins over a name line. */
export function matchRemoteHost(hostId: string | null | undefined, entries: RemoteHostEntry[], hosts: OrcaHost[]): HostMatch {
  if (!hostId || hostId === 'local') {
    return { ok: false, code: 'local', name: null, message: 'This workspace is on this computer' }
  }
  const ids = idForms(hostId)
  const known = hosts.find((h) => idForms(h.hostId).some((x) => ids.includes(x)))
  const name = known?.name ?? null
  // The bare id (as `orca host list` prints it) works too.
  const accepted = new Set(ids.flatMap((x) => [x, x.replace(/^(ssh|runtime):/, '')]))
  const byId = entries.find((e) => accepted.has(e.name))
  if (byId) return { ok: true, entry: byId, name }
  if (name !== null) {
    const byName = entries.find((e) => nameKey(e.name) === nameKey(name))
    if (byName) {
      // Two hosts with one name: guessing could read another computer.
      if (hosts.some((h) => h.hostId !== known!.hostId && nameKey(h.name) === nameKey(name))) {
        return {
          ok: false,
          code: 'ambiguous',
          name,
          message: `More than one Orca host is called "${name}". Use its id in the setting: ${hostId} = ${byName.host}`
        }
      }
      return { ok: true, entry: byName, name }
    }
  }
  return {
    ok: false,
    code: 'not_configured',
    name,
    message: `No SSH host is set for ${name ? `"${name}"` : hostId}. Add a line to the plugin settings: ${name ?? hostId} = <ssh host>`
  }
}
