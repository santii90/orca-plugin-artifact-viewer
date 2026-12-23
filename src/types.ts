// Shared data model: the worker builds it, the panel renders it (panel JS mirrors these shapes).
// All timestamps are epoch milliseconds. All paths are absolute, as found on disk (Windows: backslashes).

export type ItemKind = 'claude' | 'visual'

/** One publish (create or update) of an item, newest last. Capped at MAX_VERSIONS per item. */
export type ItemVersion = {
  at: number
  sessionId: string
  /**
   * claude: 'update' when the publish named an existing artifact (Artifact tool: a `url` input;
   * claude-artifacts MCP: a `slug` input), else 'create'. visual: always 'create'.
   */
  action: 'create' | 'update'
  /** claude: the publish result's `version` (opaque string id) when present: toolUseResult for the Artifact tool, the result JSON for MCP. */
  version?: string
}

/** A chat session that produced or updated an item. */
export type SessionRef = {
  sessionId: string
  /** Last `ai-title`/`custom-title` seen in that transcript; may be absent. */
  title?: string
  /** `cwd` of the session's lines (the worktree or a subfolder of it). */
  cwd: string
  /** `entrypoint` of the session's lines: 'orca' | 'cli' | 'claude-desktop' | 'sdk-cli' | ... */
  entrypoint?: string
  gitBranch?: string
  firstAt: number
  lastAt: number
  /** Absolute path of the transcript file. */
  transcriptPath: string
  /** Scope 'all' only: the Bot, workspace or folder the session ran in. */
  source?: ItemSource
}

/** Where an item was made. `id` tells apart two sources that share a name. */
export type ItemSource = {
  id: string
  /** 'bot': cwd under ~/.orca/bots/<folder>. 'folder': a workspace or any other folder. 'none': no transcript says. */
  kind: 'bot' | 'folder' | 'none'
  /** Bot name (from the folder's bot.json), or the workspace / folder name. */
  name: string
}

export type Item = {
  /** claude: 'claude:<slug>' (slug from claude.ai/(code/)artifact/<slug>). visual: 'visual:<chatId>/<file>'. */
  key: string
  kind: ItemKind
  /** claude: canonical URL as published. visual: file:/// URL of filePath. */
  url: string
  /** visual only: absolute path of the HTML file. */
  filePath?: string
  /** The title shown: the user's own when they renamed the item in the panel. */
  title: string
  /** The title as found, when `title` is the user's own. */
  originalTitle?: string
  /** claude: the publish `description` input when given. */
  description?: string
  /** claude: Artifact type URL when created from a type (deck, doc, dashboard...). */
  artifactType?: string
  firstSeenAt: number
  updatedAt: number
  publishCount: number
  versions: ItemVersion[]
  /** Session ids, in first-seen order; details in ListResponse.sessions. */
  sessionIds: string[]
  /** `cwd` of the latest publish. */
  lastCwd: string
  /** Rev token of the stored preview thumbnail (absent = none yet). Changes when a newer one is stored. */
  thumb?: string
  /** visual only: the HTML file is gone (e.g. Orca cleaned up the chat's folder). Listed greyed, never opened. */
  missing?: boolean
  /** visual only, scope 'all' only: found in Orca's chat-scratch folder, but no transcript points to it. */
  orphan?: boolean
  /** Scope 'all' only: where the item was made, from `lastCwd`. */
  source?: ItemSource
}

/** Answer of `artifacts.thumb`. */
export type ThumbResult =
  /** A stored thumbnail (JPEG, ~480×300). */
  | { kind: 'ready'; rev: string; dataUrl: string }
  /** A full-size capture the worker could not downscale itself: the panel crops `crop` (CSS px of
   *  the capture) to 480×300 cover/top, encodes JPEG and sends it back with `artifacts.thumbStore`. */
  | { kind: 'raw'; rev: string; dataUrl: string; crop: { x: number; y: number; w: number; h: number } | null }
  /** A visual's capture was queued; `artifacts.changed` follows when it is stored. */
  | { kind: 'capturing' }
  /** Nothing available (claude item never opened, previews disabled, no browser, capture failed). */
  | { kind: 'none'; reason?: string }

export type WorktreeRef = {
  path: string
  name: string
  branch: string | null
  /** True for the focused worktree. */
  current: boolean
}

/** 'repo' (default) and 'worktree' follow the focused workspace; 'all' is every transcript, no workspace needed. */
export type Scope = 'repo' | 'worktree' | 'all'

export type ListContext = {
  /** Null when no workspace is focused or it could not be resolved to a local path. */
  worktreePath: string | null
  worktreeName: string | null
  repoName: string | null
  /** Worktrees considered for the requested scope (one for 'worktree'; 'all' lists the focused repo's). */
  worktrees: WorktreeRef[]
}

/** A version as sent to the panel. */
export type ListVersion = Pick<ItemVersion, 'at' | 'sessionId' | 'action'>

/** A chat's publishes of one item: how many, and what the first one did. */
export type SessionVersions = { count: number; action: ItemVersion['action'] }

/** An item as sent to the panel: what it reads, with the newest versions only. */
export type ListItem = Omit<Item, 'firstSeenAt' | 'versions'> & {
  versions: ListVersion[]
  /** Set when versions were left out: the full counts of the chats that lost some, by session id. */
  sessionVersions?: Record<string, SessionVersions>
}

export type ListSession = Omit<SessionRef, 'firstAt' | 'transcriptPath'>

export type ListResponse = {
  /** Increases whenever the index changes; panels re-request on `artifacts.changed`. */
  rev: number
  /** True while a background scan is running; items may be incomplete. */
  indexing: boolean
  scope: Scope
  context: ListContext
  /** Sorted by updatedAt desc. Only items whose sessions' cwd lies inside a scoped worktree; every item for 'all'. */
  items: ListItem[]
  /** Referenced by Item.sessionIds. */
  sessions: Record<string, ListSession>
  /** Older items left out to keep the answer within Orca's size limit (hidden ones not counted). */
  omitted?: number
  /** True when the focused workspace is on another computer. */
  remote?: boolean
  pins: string[]
  /** Keys the user hid. Their items stay in `items`; the panel leaves them out, or shows only them. */
  hidden: string[]
  lastIndexedAt: number | null
  /** Human-readable problem to show in the panel (e.g. no workspace, projects dir missing). */
  error?: string
}

export type OpenTarget = 'orca'
export type OpenResult = {
  ok: boolean
  reason?: string
  /** Name of the folder the tab opened in, when it is not the focused one. */
  openedIn?: string
}
/** How `artifacts.open` shows the item: a new tab, or a split pane to the right of the current one. */
export type OpenMode = 'tab' | 'beside'

export const MAX_VERSIONS = 50
