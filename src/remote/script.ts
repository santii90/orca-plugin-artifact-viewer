// The POSIX sh scripts that run on the remote computer, and the parser for what they print.
// They only read: no temp files, nothing is written there. Tools used: awk, cksum, find, grep,
// head, stat, tail, tr, wc, in the subset that GNU, BSD/macOS and BusyBox share (`stat` is probed).
//
// Output is framed by lines that start with 0x1E, a byte valid JSON never holds unescaped:
//   list:  P <0|1>        projects folder missing / present
//          D <dir>        a matching project folder, about to be listed
//          X <dir>        a matching folder that cannot be read, or not completely
//          F <size> <mtime s> <path>
//   read:  B <job> <from> <end> <size> <check>   bytes [from, end) of the job's file follow, filtered
//          {...}                                 a reduced transcript line
//          N <job> <status>                      0/1: complete; anything else: ignore this file
//   both:  ! <tool>       a needed tool is missing
//          E              everything was sent
import { encodeProjectDir } from '../indexer/encode.ts'
import { PREFILTER_NEEDLES } from '../indexer/parse.ts'

const SEP = '\x1e'

/** Quotes any string as one sh word. */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

const PRELUDE = `LC_ALL=C; export LC_ALL
S=$(printf '\\036')
T=$(printf '\\t')
need() {
  for c in "$@"; do
    command -v "$c" >/dev/null 2>&1 || { printf '%s!\\t%s\\n' "$S" "$c"; return 1; }
  done
}
`

/** sh pattern for a root's project folder name; case-insensitive, like dirMatchesRoot. */
function dirPattern(root: string): string {
  return encodeProjectDir(root).replace(/[A-Za-z]/g, (c) => `[${c.toUpperCase()}${c.toLowerCase()}]`)
}

/** Lists the transcripts in the project folders of `roots`, as Indexer.listFiles does locally (no symlinks, no subfolders). */
export function listScript(roots: string[]): string {
  const patterns = [...new Set(roots.map(dirPattern).filter(Boolean))].flatMap((p) => [p, `${p}-*`])
  // No roots: a pattern no file name can match.
  const match = patterns.length > 0 ? patterns.join('|') : '/'
  // `main` is parsed whole before it runs, so a script cut off in transit does nothing.
  return `${PRELUDE}main() {
  need find stat || return 0
  base=$HOME/.claude/projects
  if [ ! -d "$base" ]; then printf '%sP\\t0\\n%sE\\n' "$S" "$S"; return 0; fi
  printf '%sP\\t1\\n' "$S"
  if [ ! -r "$base" ] || [ ! -x "$base" ]; then printf '%sX\\t%s\\n%sE\\n' "$S" "$base" "$S"; return 0; fi
  # GNU and BusyBox: -c. BSD and macOS: -f (which means something else to GNU, so -c is tried first).
  if stat -c %s / >/dev/null 2>&1; then so=-c; sf="\${S}F$T%s$T%Y$T%n"
  elif stat -f %z / >/dev/null 2>&1; then so=-f; sf="\${S}F$T%z$T%m$T%N"
  else printf '%s!\\tstat\\n' "$S"; return 0; fi
  for d in "$base"/*; do
    case \${d##*/} in *[[:cntrl:]]*) continue ;; esac
    case \${d##*/} in ${match}) ;; *) continue ;; esac
    if [ ! -d "$d" ] || [ -L "$d" ]; then continue; fi
    if [ ! -r "$d" ] || [ ! -x "$d" ]; then printf '%sX\\t%s\\n' "$S" "$d"; continue; fi
    printf '%sD\\t%s\\n' "$S" "$d"
    find "$d" -maxdepth 1 -type f -name '*.jsonl' ! -name '*[[:cntrl:]]*' -exec stat "$so" "$sf" {} + 2>/dev/null ||
      printf '%sX\\t%s\\n' "$S" "$d"
  done
  printf '%sE\\n' "$S"
}
main </dev/null
exit 0
`
}

const NAME_NEEDLE = /^"name":"([A-Za-z0-9_-]+)"$/
/** Publishing tools, taken from the indexer's needles so both sides always agree. 'm': the result is MCP text. */
const TOOLS = PREFILTER_NEEDLES.flatMap((n) => {
  const name = NAME_NEEDLE.exec(n)?.[1]
  return name ? [`${name.startsWith('mcp__') ? 'm' : 'a'}:${name}`] : []
})
const NAME_NEEDLES = PREFILTER_NEEDLES.filter((n) => NAME_NEEDLE.test(n))
/**
 * Visuals are not read from remote hosts yet: their HTML file is on the other computer. To add them,
 * let '::orca-visual' through here and emit those text blocks in the awk program below.
 */
const LINE_NEEDLES = PREFILTER_NEEDLES.filter((n) => n !== '::orca-visual')

/**
 * Reduces transcript lines to the fields applyLine (src/indexer/parse.ts) reads. A published page
 * can put megabytes of HTML in one line and none of it is needed, so this is a streaming JSON
 * tokenizer and not a line filter: `tr` has turned every double quote into a newline and every
 * newline into 0x1E, so a record is the text between two quotes and awk never holds a whole line.
 * Strings are copied in their escaped form, so they are still valid JSON when printed.
 *
 * Variables: mode ("ids" prints the tool_use ids of publishes, "lines" the reduced lines), job,
 * tools and ids ("a:<x>" Artifact tool, "m:<x>" MCP).
 */
const AWK = String.raw`
function add(o, k, v) { return v == "" ? o : o (o == "" ? "" : ",") Q k Q ":" v }
function odd(x,   n, k) { n = length(x); k = 0; while (n > 0 && substr(x, n, 1) == "\\") { n--; k++ } return k % 2 }
function reset() {
  d = 0; instr = 0; bad = 0; seen = 0; colon = 0; lit = ""; ci = 0; nt = 0; isobj = 0
  split("", TOP); split("", EL); split("", RES); split("", TX); split("", TXI)
}
function vpath() {
  if (d == 0) return ""
  if (path[d] == "-") return "-"
  return kind[d] == "{" ? path[d] "." key[d] : path[d] "[]"
}
# A text block can only hold a publish result when it is a JSON object with a url.
function text(i, v) {
  if (v !~ /^"( |\\[nrt])*[{]/ || index(v, "url") == 0) return
  nt++; TXI[nt] = i; TX[nt] = v
}
function store(p, v) {
  if (p in top) TOP[top[p]] = v
  else if (p in el) EL[ci, el[p]] = v
  else if (p in res) RES[res[p]] = v
  else if (p == ".message.content[].content") text(ci, v)
  else if (p == ".toolUseResult") text(0, v)
  else if (p ~ /\[\][.]type$/) btype = v
  else if (p ~ /\[\][.]text$/) btext = v
}
function flush() { if (lit != "") { vp = vpath(); if (vp in leaf) store(vp, lit); lit = "" } }
function down(c,   p) {
  if (d == 0 && seen) bad = 1
  p = vpath(); seen = 1; d++; kind[d] = c; path[d] = (p in keep) ? p : "-"; colon = 0
  if (c != "{") return
  if (path[d] == ".message.content[]") ci++
  else if (path[d] == ".toolUseResult") isobj = 1
  btype = ""; btext = ""
}
function up(c) {
  if (d < 1 || (kind[d] == "{") != (c == "}")) { bad = 1; return }
  if (c == "}" && btext != "" && btype == Q "text" Q) {
    if (path[d] == ".message.content[].content[]") text(ci, btext)
    else if (path[d] == ".toolUseResult[]") text(0, btext)
    btext = ""
  }
  d--
}
function structure(x,   n, o, y, m, i, c) {
  n = length(x)
  # In pieces: substr() on a long string is slow in some awks.
  for (o = 1; o <= n; o += 512) {
    y = n <= 512 ? x : substr(x, o, 512); m = length(y)
    for (i = 1; i <= m; i++) {
      c = substr(y, i, 1)
      if (c == "," ) { flush(); colon = 0 }
      else if (c == ":") colon = 1
      else if (c == "{" || c == "[") down(c)
      else if (c == "}" || c == "]") { flush(); up(c) }
      else if (c != " " && c != "\t" && c != "\r") lit = lit c
    }
  }
}
function piece(x) {
  if (!instr) { structure(x); return }
  esc = odd(x)
  if (!want) return
  if (length(cap) + length(x) > MAX) { want = 0; cap = ""; return }
  cap = cap x
}
function quote() {
  if (!instr) {
    instr = 1; cap = ""; esc = 0
    iskey = (d > 0 && kind[d] == "{" && !colon)
    if (iskey) { key[d] = "?"; want = (path[d] != "-") }
    else { vp = vpath(); want = (d > 0 && (vp in leaf)) }
  } else if (esc) { if (want) cap = cap Q }
  else {
    instr = 0
    if (want) { if (iskey) key[d] = cap; else store(vp, Q cap Q) }
  }
}
function toolkind(i,   n) {
  if (EL[i, "type"] != Q "tool_use" Q || EL[i, "id"] !~ /^"[A-Za-z0-9_-]+"$/ || length(EL[i, "id"]) > 102) return ""
  n = EL[i, "name"]; return (n in tool) ? tool[n] : ""
}
function envelope(   o) {
  o = add("", "type", TOP["type"]); o = add(o, "sessionId", TOP["sessionId"]); o = add(o, "timestamp", TOP["timestamp"])
  o = add(o, "cwd", TOP["cwd"]); o = add(o, "entrypoint", TOP["entrypoint"]); return add(o, "gitBranch", TOP["gitBranch"])
}
function emit(   t, i, j, k, o, r, c, id, err, dup, hit) {
  t = TOP["type"]
  if (TOP["sessionId"] == "") return
  if (t == Q "ai-title" Q || t == Q "custom-title" Q) {
    if (mode == "ids") return
    o = add("", "type", t); o = add(o, "sessionId", TOP["sessionId"]); o = add(o, "timestamp", TOP["timestamp"])
    o = add(o, "aiTitle", TOP["aiTitle"]); o = add(o, "customTitle", TOP["customTitle"])
    # Claude Code repeats the title over and over.
    if (o != lasttitle) print "{" o "}"
    lasttitle = o
    return
  }
  # Only marks when the session started.
  if (t == Q "attachment" Q) { if (mode != "ids") print "{" envelope() "}"; return }
  if (t == Q "assistant" Q) {
    if (TOP["isSidechain"] != "" && TOP["isSidechain"] != "false") return
    r = ""
    for (i = 1; i <= ci; i++) {
      k = toolkind(i); if (k == "") continue
      id = substr(EL[i, "id"], 2, length(EL[i, "id"]) - 2)
      if (mode == "ids") { print k ":" id; continue }
      pend[id] = k
      o = add("", "title", EL[i, "title"]); o = add(o, "description", EL[i, "description"]); o = add(o, "url", EL[i, "url"])
      o = add(o, "slug", EL[i, "slug"]); o = add(o, "action", EL[i, "action"]); o = add(o, "asset", EL[i, "asset"])
      r = r (r == "" ? "" : ",") "{" Q "type" Q ":" Q "tool_use" Q "," Q "id" Q ":" Q id Q "," Q "name" Q ":" EL[i, "name"] "," Q "input" Q ":{" o "}}"
    }
    if (r != "") print "{" envelope() "," Q "message" Q ":{" Q "content" Q ":[" r "]}}"
    return
  }
  if (t != Q "user" Q || mode == "ids") return
  r = ""; hit = 0
  for (i = 1; i <= ci; i++) {
    if (EL[i, "type"] != Q "tool_result" Q) continue
    id = substr(EL[i, "tool_use_id"], 2, length(EL[i, "tool_use_id"]) - 2)
    if (!(id in pend)) continue
    err = EL[i, "is_error"]; if (err == "false" || err == "null" || err == "0" || err == Q Q) err = ""
    o = Q "type" Q ":" Q "tool_result" Q "," Q "tool_use_id" Q ":" Q id Q
    if (err != "") o = o "," Q "is_error" Q ":true"
    else if (pend[id] == "a") hit = 1
    else {
      # Same order as mcpResult: the block's own texts, then toolUseResult's.
      c = ""
      for (k = 1; k <= 2; k++) for (j = 1; j <= nt; j++) {
        if (TXI[j] != (k == 1 ? i : 0)) continue
        if (k == 2) { dup = 0; for (t = 1; t <= nt; t++) if (TXI[t] == i && TX[t] == TX[j]) dup = 1; if (dup) continue }
        c = c (c == "" ? "" : ",") "{" Q "type" Q ":" Q "text" Q "," Q "text" Q ":" TX[j] "}"
      }
      o = o "," Q "content" Q ":[" c "]"
    }
    r = r (r == "" ? "" : ",") "{" o "}"
  }
  if (r == "") return
  o = envelope() "," Q "message" Q ":{" Q "content" Q ":[" r "]}"
  if (hit && isobj) {
    c = add("", "url", RES["url"]); c = add(c, "title", RES["title"]); c = add(c, "version", RES["version"])
    if (RES["typeurl"] != "") c = add(c, "type", "{" Q "url" Q ":" RES["typeurl"] "}")
    if (RES["fromurl"] != "") c = add(c, "created_from_type", "{" Q "url" Q ":" RES["fromurl"] "}")
    else c = add(c, "created_from_type", RES["from"])
    o = o "," Q "toolUseResult" Q ":{" c "}"
  }
  print "{" o "}"
}
function endline() {
  # The shell appends "!<exit status of grep>" as the last line.
  if (!seen && !instr && lit ~ /^![0-9]+$/) st = substr(lit, 2)
  else if (seen && !bad && !instr && d == 0 && lit == "") emit()
  reset()
}
function names(s, to, pre,   a, n, i) { n = split(s, a, " "); for (i = 1; i <= n; i++) to[pre a[i]] = a[i] }
BEGIN {
  FS = "\001"; SEP = "\036"; Q = "\""; MAX = 65536; st = ""; lasttitle = ""
  n = split(tools, A, " "); for (i = 1; i <= n; i++) tool[Q substr(A[i], 3) Q] = substr(A[i], 1, 1)
  n = split(ids, A, " "); for (i = 1; i <= n; i++) pend[substr(A[i], 3)] = substr(A[i], 1, 1)
  keep[""] = 1
  n = split(".message .message.content .message.content[] .message.content[].input .message.content[].content .message.content[].content[] .toolUseResult .toolUseResult[] .toolUseResult.type .toolUseResult.created_from_type", A, " ")
  for (i = 1; i <= n; i++) keep[A[i]] = 1
  names("type sessionId timestamp cwd entrypoint gitBranch isSidechain aiTitle customTitle", top, ".")
  names("type id name tool_use_id is_error", el, ".message.content[].")
  names("title description url slug action asset", el, ".message.content[].input.")
  names("url title version", res, ".toolUseResult.")
  res[".toolUseResult.type.url"] = "typeurl"; res[".toolUseResult.created_from_type.url"] = "fromurl"; res[".toolUseResult.created_from_type"] = "from"
  for (i in top) leaf[i] = 1
  for (i in el) leaf[i] = 1
  for (i in res) leaf[i] = 1
  n = split(".message.content[].content .message.content[].content[].type .message.content[].content[].text .toolUseResult .toolUseResult[].type .toolUseResult[].text", A, " ")
  for (i = 1; i <= n; i++) leaf[A[i]] = 1
  reset()
}
{
  s = $0
  while ((k = index(s, SEP)) > 0) { piece(substr(s, 1, k - 1)); endline(); s = substr(s, k + 1) }
  piece(s); quote()
}
END { if (mode == "ids") print "!" st; else print SEP "N\t" job "\t" st }
`

const grepArgs = (needles: string[]): string => needles.map((n) => `-e ${shQuote(n)}`).join(' ')

const READ_FUNCTIONS = `AWKP=${shQuote(AWK)}
TOOLS=${shQuote(TOOLS.join(' '))}
# range <file> <from> <to>: never called with an empty range (BSD head rejects -c 0).
range() { tail -c +"$(($2 + 1))" "$1" 2>/dev/null | head -c "$(($3 - $2))"; }
# check <file> <offset>: fingerprint of the bytes just before the offset.
check() {
  if [ "$2" -gt 256 ]; then cf=$(($2 - 256)); else cf=0; fi
  range "$1" "$cf" "$2" | cksum | { read -r ca cb cc; printf '%s-%s' "$ca" "$cb"; }
}
# lastline <file> <from> <size>: sets end, just after the last newline in the range. Looks backwards
# from the end, so a big file is not read for this.
lastline() {
  end=$2; lk=65536
  while [ "$3" -gt "$2" ]; do
    lf=$(($3 - lk)); if [ "$lf" -lt "$2" ]; then lf=$2; fi
    ln=$(range "$1" "$lf" "$3" | wc -l | tr -d ' \\t')
    if [ "$ln" -gt 0 ]; then
      lr=$(range "$1" "$lf" "$3" | tail -n +"$((ln + 1))" | wc -c | tr -d ' \\t')
      end=$(($3 - lr)); return 0
    fi
    if [ "$lf" -le "$2" ]; then return 0; fi
    lk=$((lk * 16))
  done
}
# reduce <mode> <job> <ids>: grep output with its status as last line in, reduced lines out.
reduce() { tr '\\n"' '\\036\\n' | awk -v mode="$1" -v job="$2" -v ids="$3" -v tools="$TOOLS" "$AWKP"; }
failed() { printf '%sN\\t%s\\tfailed\\n' "$S" "$1"; }
# one <job> <file> <offset> <check> <pending ids>
one() {
  j=$1; p=$2; off=$3; ids=$5
  if [ ! -f "$p" ] || [ -L "$p" ] || [ ! -r "$p" ]; then failed "$j"; return 0; fi
  size=$(wc -c 2>/dev/null <"$p" | tr -d ' \\t')
  case $size in ''|*[!0-9]*) failed "$j"; return 0 ;; esac
  if [ "$off" -gt 0 ]; then
    # Truncated or rewritten since the last read: start over.
    if [ "$size" -lt "$off" ] || [ "$(check "$p" "$off")" != "$4" ]; then off=0; ids=; fi
  fi
  lastline "$p" "$off" "$size"
  if [ "$end" -gt 0 ]; then ck=$(check "$p" "$end"); else ck=-; fi
  printf '%sB\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$S" "$j" "$off" "$end" "$size" "$ck"
  if [ "$end" -le "$off" ]; then printf '%sN\\t%s\\t0\\n' "$S" "$j"; return 0; fi
  # First the ids of new publishes, then every needed line: tool results are only searched for
  # those ids and the ones still pending, never sent for being tool results.
  new=$({ range "$p" "$off" "$end" | grep -aF ${grepArgs(NAME_NEEDLES)}; printf '\\n!%s\\n' "$?"; } | reduce ids "$j" '')
  case $new in *'!0'|*'!1') ;; *) failed "$j"; return 0 ;; esac
  # One -e with a pattern per line: adding arguments one by one is quadratic.
  pats=$(for i in $ids \${new%!*}; do printf '%s\\n' "\${i#*:}"; done)
  if [ -n "$pats" ]; then set -- -e "$pats"; else set --; fi
  { range "$p" "$off" "$end" | grep -aF ${grepArgs(LINE_NEEDLES)} "$@"; printf '\\n!%s\\n' "$?"; } | reduce lines "$j" "$ids"
}
`

export type ReadJob = {
  path: string
  /** Bytes already read; always just after a newline. */
  offset: number
  /** Fingerprint the remote returned for that offset. */
  check: string
  /** tool_use ids still waiting for their result: `a:<id>` (Artifact tool) or `m:<id>` (MCP). */
  pending: string[]
}

const PENDING_RE = /^[am]:[A-Za-z0-9_-]{1,100}$/
const CHECK_RE = /^\d+-\d+$/

/** Reads what is new in each job's file. A job whose state is unusable is read from the start. */
export function readScript(jobs: ReadJob[]): string {
  const calls = jobs.map((job, i) => {
    if (!job.path.startsWith('/') || /[\0-\x1f\x7f]/.test(job.path)) throw new Error('invalid transcript path')
    const tail = Number.isSafeInteger(job.offset) && job.offset > 0 && CHECK_RE.test(job.check)
    const pending = tail ? job.pending.filter((p) => PENDING_RE.test(p)).join(' ') : ''
    return `  one ${i} ${shQuote(job.path)} ${tail ? job.offset : 0} ${tail ? job.check : '-'} '${pending}'`
  })
  return `${PRELUDE}${READ_FUNCTIONS}main() {
  need awk cksum grep head tail tr wc || return 0
${calls.join('\n')}
  printf '%sE\\n' "$S"
}
main </dev/null
exit 0
`
}

/** Splits script output into frames and reduced lines. Anything before the first frame (shell greetings) is dropped. */
export function createFrameReader(on: {
  frame(tag: string, fields: string[]): void
  line?(text: string): void
}): { push(chunk: Buffer): void; complete(): boolean } {
  const MAX_LINE = 8 * 1024 * 1024
  let parts: Buffer[] = []
  let held = 0
  let started = false
  let done = false
  const handle = (text: string): void => {
    if (done) return
    if (!text.startsWith(SEP)) {
      if (started && text) on.line?.(text)
      return
    }
    started = true
    const [tag = '', ...fields] = text.slice(1).split('\t')
    if (tag === 'E') done = true
    else on.frame(tag, fields)
  }
  return {
    push(chunk) {
      let start = 0
      let nl: number
      while ((nl = chunk.indexOf(0x0a, start)) >= 0) {
        parts.push(chunk.subarray(start, nl))
        const text = Buffer.concat(parts).toString('utf8')
        parts = []
        held = 0
        start = nl + 1
        handle(text)
      }
      if (start < chunk.length) {
        parts.push(chunk.subarray(start))
        held += chunk.length - start
        if (held > MAX_LINE) throw new Error('the remote computer sent a line that is too long')
      }
    },
    complete: () => done
  }
}
