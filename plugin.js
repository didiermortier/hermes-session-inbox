/**
 * Session Inbox - one flat list of sessions from every Hermes profile.
 *
 * A Hermes Desktop plugin (writes only pin, archive and new session). It lists every profile's sessions as one
 * list, grouped into shelves: Needs you, Done, Working, Pinned, Earlier,
 * Settled. Two ways in:
 *   - a button on the left rail (a full page: route /session-inbox)
 *   - an "Inbox" tab docked in the left Sessions zone beside Chats (Cmd-Shift-I)
 *
 * Single plain ESM file, loaded uncompiled by the desktop app. Only imports
 * @hermes/plugin-sdk, react and react/jsx-runtime. No JSX, no backend.
 *
 * Data sources (all through the public SDK):
 *   - host.profileRoutes()                      one route per (connection, profile)
 *   - host.listPersistedSessions(route, ...)    that profile's stored sessions
 *   - host.requestProfile(route, 'session.active_list')
 *                                               live status of sessions this
 *                                               desktop's gateway holds
 * Local state (ctx.storage): read marks for sessions core does not track,
 * the Settled fold, the agent and folder filters, settled records, and the
 * folders added from the plus button.
 * New session (plus button): host.requestProfile(route, 'session.create', { cwd,
 * cwd_explicit }) then host.openSession; ctx.files.requestFolder() for the picker.
 *
 * MIT licence. Ideas (not code) from V1rgul/hermes-plugin-t3sidebar.
 */
import {
  Codicon,
  ConfirmDialog,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  KEYBINDS_AREA,
  PALETTE_AREA,
  ROUTES_AREA,
  SIDEBAR_NAV_AREA,
  SearchField,
  atom,
  host,
  profileColor,
  profileColorSoft,
  useQuery,
  useQueryClient,
  useValue
} from '@hermes/plugin-sdk'
import { useEffect, useMemo, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'session-inbox'
const PANE_LOCAL_ID = 'list'
const PANE_ID = `${ID}:${PANE_LOCAL_ID}`
const QUERY_KEY = [ID, 'sessions']

const LIST_LIMIT = 300 // per profile
const FOLDER_CHIPS = 8
const SHELF_BATCH = 25
const SETTLED_CAP = 500 // remembered settled sessions
// A settled session must be gone from the backend list after this long; if it
// is still listed, it was un-archived elsewhere and we forget our record.
const SETTLE_GRACE_MS = 20_000
const ARCHIVE_PARALLEL = 4
const LIST_TIMEOUT_MS = 10_000
const LIVE_TIMEOUT_MS = 6_000
// A turn running in another process (T3 Code / ACP, Kanban worker, CLI) keeps
// `last_activity_description` set and re-stamps `last_activity_at` at least
// once a minute (the agent's durable heartbeat). 3 missed beats = not running.
const RUNNING_STALE_MS = 180_000
const TICK_MS = 15_000
const ROUTE_PATH = '/session-inbox'
const REFETCH_MS = 15_000
const EVENT_DEBOUNCE_MS = 3_000

// Sessions the desktop's own gateway hosts. A session from one of these
// sources that is NOT in the live list is not running.
const DESKTOP_SOURCES = new Set(['desktop', 'gui', 'webui', 'tui'])
// Never listed:
//   subagent - children belong to their parent's chat
//   kanban   - worker runs belong to the Kanban board
//   cron     - scheduled-job runs; core's own Inbox (rail icon) announces them
//   oneshot  - `hermes -z` runs: pings ("say ok"), briefs between agents
const HIDDEN_SOURCES = new Set(['subagent', 'kanban', 'cron', 'oneshot'])

const SHELVES = [
  { id: 'needs', label: 'Needs you' },
  { id: 'done', label: 'Done' },
  { id: 'working', label: 'Working' },
  { id: 'pinned', label: 'Pinned' },
  { id: 'earlier', label: 'Earlier' },
  { id: 'settled', label: 'Archived' }
]

// ---------------------------------------------------------------------------
// Pure logic (exported as `_internals` for the node tests)
// ---------------------------------------------------------------------------

/** A path as an absolute folder path without a trailing slash; '' if it is not one. */
export function normPath(p) {
  const t = String(p || '').trim()
  if (!/^(\/|[A-Za-z]:[\\/])/.test(t)) return ''
  const n = t.replace(/[\\/]+$/, '')
  return n || t.slice(0, 1)
}

/** The folder a stored session belongs to: its git repo root, else its cwd. */
export function folderOf(s) {
  const f = normPath(s?.git_repo_root) || normPath(s?.cwd)
  return isInternalFolder(f) ? '' : f
}

/**
 * Kanban gives every task its own scratch folder (~/.hermes/kanban/workspaces/t_xxxx).
 * Those are not projects: they never become folder chips or folder tags.
 */
export function isInternalFolder(path) {
  return /[\\/]kanban[\\/]workspaces([\\/]|$)/.test(String(path || ''))
}

/** Last path segment: the short name shown on tags and chips. */
export function folderName(path) {
  const parts = String(path || '').split(/[\\/]/).filter(Boolean)
  return parts.length ? parts[parts.length - 1] : String(path || '') || 'Folder'
}

/** /Users/me/x -> ~/x for display. */
export function folderDisplay(path) {
  return String(path || '').replace(/^\/Users\/[^/]+(?=\/|$)/, '~').replace(/^\/home\/[^/]+(?=\/|$)/, '~')
}

/**
 * Every folder known from sessions plus the ones added by hand
 * (`added`: { [path]: { path, addedAt, usedAt?, lastAgent? } }), newest first.
 * Each: { path, name, count, lastActive, agents: [names, newest first], added }.
 */
export function collectFolders(rows, added = {}) {
  const m = new Map()
  const touch = path => {
    if (!m.has(path)) m.set(path, { path, name: folderName(path), count: 0, lastActive: 0, agents: [], added: false, _seen: {} })
    return m.get(path)
  }
  for (const r of rows) {
    if (!r.folder) continue
    const f = touch(r.folder)
    f.count += 1
    f.lastActive = Math.max(f.lastActive, r.lastActive || 0)
    f._seen[r.agent] = Math.max(f._seen[r.agent] || 0, r.lastActive || 0)
  }
  for (const rec of Object.values(added)) {
    const path = normPath(rec?.path)
    if (!path) continue
    const f = touch(path)
    f.added = true
    f.lastActive = Math.max(f.lastActive, rec.usedAt || 0, rec.addedAt || 0)
    if (rec.lastAgent) f._seen[rec.lastAgent] = Math.max(f._seen[rec.lastAgent] || 0, rec.usedAt || 0)
  }
  return [...m.values()]
    .map(({ _seen, ...f }) => ({ ...f, agents: Object.entries(_seen).sort((a, b) => b[1] - a[1]).map(e => e[0]) }))
    .sort((a, b) => b.lastActive - a.lastActive || a.name.localeCompare(b.name))
}

/** Remember a folder the user picked. Returns a new map. */
export function addFolderRecord(map, path, nowMs) {
  const p = normPath(path)
  if (!p) return map
  return { ...map, [p]: { ...(map[p] || {}), path: p, addedAt: map[p]?.addedAt || nowMs } }
}

/** A session was started in this folder with this agent. */
export function markFolderUsed(map, path, agent, nowMs) {
  const p = normPath(path)
  if (!p) return map
  return { ...map, [p]: { ...(map[p] || {}), path: p, addedAt: map[p]?.addedAt || nowMs, usedAt: nowMs, lastAgent: agent } }
}

export function removeFolderRecord(map, path) {
  const next = { ...map }
  delete next[normPath(path)]
  return next
}

/** Display name for a profile: core calls the default profile "hermes". */
export function agentName(profile) {
  const p = String(profile || '').trim()
  return !p || p === 'default' ? 'hermes' : p
}

/** Stable key for a session across connections and profiles. */
export function rowKey(connectionId, profile, id) {
  return `${connectionId || 'local'}|${profile || 'default'}|${id}`
}

/** Backend timestamps are epoch seconds (float). Returns ms or 0. */
export function toMs(seconds) {
  const n = Number(seconds)
  return Number.isFinite(n) && n > 0 ? n * 1000 : 0
}

/** Short age label: now, 5m, 3h, 2d, 4w, 5mo, 2y. */
export function shortAge(fromMs, nowMs) {
  if (!fromMs) return ''
  const s = Math.max(0, (nowMs - fromMs) / 1000)
  if (s < 60) return 'now'
  const m = s / 60
  if (m < 60) return `${Math.floor(m)}m`
  const h = m / 60
  if (h < 24) return `${Math.floor(h)}h`
  const d = h / 24
  if (d < 7) return `${Math.floor(d)}d`
  if (d < 60) return `${Math.floor(d / 7)}w`
  if (d < 365) return `${Math.floor(d / 30)}mo`
  return `${Math.floor(d / 365)}y`
}

/** A fresh read-state: everything older than `now` counts as read. */
export function freshReadState(nowMs) {
  return { since: nowMs, ids: {} }
}

export function parseReadState(raw, nowMs) {
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (v && typeof v.since === 'number' && v.ids && typeof v.ids === 'object') {
      return { since: v.since, ids: { ...v.ids } }
    }
  } catch {
    // fall through
  }
  return freshReadState(nowMs)
}

/**
 * Is a turn running right now in a process this desktop does not host?
 * The agent writes a short activity text while a turn runs and re-stamps it
 * about once a minute; when the turn ends the text is cleared. So: not ended,
 * text present, stamp fresh. (The backend's own `is_active` only says "active
 * in the last 5 minutes" and is true for a turn that finished a minute ago.)
 */
export function isRunningElsewhere(s, nowMs) {
  if (s.ended_at != null) return false
  if (!String(s.last_activity_description || '').trim()) return false
  const at = toMs(s.last_activity_at)
  return at > 0 && nowMs - at < RUNNING_STALE_MS
}

/**
 * Status of one session. Only facts, never guesses:
 *   needs   - the live list says a question or approval is waiting
 *   working - the live list says a turn is running, OR (for a session this
 *             desktop's gateway does not host) the agent's own heartbeat says
 *             a turn is running (see isRunningElsewhere)
 *   unread  - new activity after the last read mark (see isUnread)
 *   idle    - everything else, including "unknown"
 */
export function deriveStatus(s, live, nowMs = Date.now()) {
  if (live === 'waiting') return 'needs'
  if (live === 'working' || live === 'starting') return 'working'
  // A desktop-hosted session missing from the live list is not running, so
  // the heartbeat only speaks for sessions run by other processes: T3 Code
  // (ACP), CLI, messaging.
  if (!live && !DESKTOP_SOURCES.has(s.source) && isRunningElsewhere(s, nowMs)) return 'working'
  return 'idle'
}

/**
 * Unread = activity after the newest read mark.
 *   - core tracks it (last_read_at set): trust core's `unread`, minus our own
 *     "mark read" for that row
 *   - core never tracked it (kanban, CLI, messaging...): activity after the
 *     plugin's install/mark-all watermark or the row's own mark
 */
export function isUnread(s, key, read) {
  const last = toMs(s.last_active || s.started_at)
  const mark = read.ids[key] || 0
  if (s.last_read_at != null) return Boolean(s.unread) && last > mark
  return last > Math.max(read.since, mark)
}

/** Whether a stored row belongs in the list at all. */
export function isListable(s) {
  if (!s || !s.id) return false
  if (s.hidden || s.archived) return false
  if (s.is_internal_child) return false
  if (HIDDEN_SOURCES.has(s.source)) return false
  if (!(Number(s.message_count) > 0)) return false
  return true
}

/**
 * Merge every profile's result into rows.
 * results: [{ ok, profile, route, sessions, live }] where live is the
 *          active_list rows or null when that call failed.
 */
export function buildRows(results, { read, focusedKey = null, pinOverrides = {}, nowMs = Date.now() } = {}) {
  const rows = []
  const seen = new Set()
  for (const r of results) {
    if (!r || !r.ok) continue
    const connectionId = r.route?.connectionId || 'local'
    const liveById = new Map()
    for (const l of r.live || []) {
      const key = l.session_key || l.id
      if (key) liveById.set(key, l.status)
    }
    for (const s of r.sessions || []) {
      if (!isListable(s)) continue
      const profile = s.profile || r.profile
      const key = rowKey(connectionId, profile, s.id)
      if (seen.has(key)) continue
      seen.add(key)
      let status = deriveStatus(s, liveById.get(s.id), nowMs)
      if (status === 'idle' && key !== focusedKey && isUnread(s, key, read)) status = 'unread'
      const pinned = key in pinOverrides ? pinOverrides[key] : Boolean(s.pinned)
      rows.push({
        key,
        id: s.id,
        profile,
        connectionId,
        agent: agentName(profile),
        route: r.route,
        folder: folderOf(s),
        title: String(s.title || s.preview || 'Untitled').trim() || 'Untitled',
        preview: String(s.preview || ''),
        lastActive: toMs(s.last_active || s.started_at),
        source: s.source || '',
        status,
        pinned
      })
    }
  }
  rows.sort((a, b) => b.lastActive - a.lastActive)
  return rows
}

/** Agent chips + folder chips + free-text search. Empty `agents` / `folders` = all. */
export function filterRows(rows, { agents = [], folders = [], query = '' } = {}) {
  const want = new Set(agents)
  const wantFolders = new Set(folders)
  const q = query.trim().toLowerCase()
  return rows.filter(r => {
    if (want.size && !want.has(r.agent)) return false
    if (wantFolders.size && !wantFolders.has(r.folder)) return false
    if (q && !`${r.title}\n${r.preview}\n${r.agent}\n${r.folder || ''}`.toLowerCase().includes(q)) return false
    return true
  })
}

/**
 * One shelf per row, in SHELVES order. Empty shelves are dropped.
 *   needs / working - live status
 *   done            - finished and unread, OR finished after `doneSince`
 *                     (it stays here until you settle it: opening it does not
 *                     move it)
 *   pinned          - pinned in Hermes
 *   earlier         - older idle sessions, not yet settled
 *   settled         - sessions you settled (archived in Hermes); `settled`
 *                     rows come from plugin storage, the backend list no
 *                     longer returns archived sessions
 */
export function groupShelves(rows, { doneSince = Infinity, settled = [] } = {}) {
  const by = { needs: [], working: [], done: [], pinned: [], earlier: [], settled }
  for (const r of rows) {
    if (r.status === 'needs') by.needs.push(r)
    else if (r.status === 'working') by.working.push(r)
    else if (r.status === 'unread') by.done.push(r)
    else if (r.pinned) by.pinned.push(r)
    else if (r.lastActive > doneSince) by.done.push(r)
    else by.earlier.push(r)
  }
  return SHELVES.map(sh => ({ ...sh, rows: by[sh.id] })).filter(sh => sh.rows.length > 0)
}

/**
 * Can this row be archived? Never a running, waiting or already archived
 * session. `bulk` (Archive all) is stricter: it also skips pinned sessions and
 * the one open right now, so a mass action never closes your work from under
 * you. A single, deliberate click on a row may archive the open session.
 */
export function canSettle(row, { bulk = false, focusedKey = null } = {}) {
  if (!row || row.settled) return false
  if (row.status === 'needs' || row.status === 'working') return false
  if (bulk && (row.pinned || row.key === focusedKey)) return false
  return true
}

// ---- Settled records (plugin storage) --------------------------------------
// Archived sessions are not in the backend's list, so what we need to show and
// un-settle them is kept here: { [rowKey]: record }.

export function settledRecord(row, nowMs) {
  return {
    key: row.key,
    id: row.id,
    profile: row.profile,
    connectionId: row.connectionId || 'local',
    agent: row.agent,
    folder: row.folder || '',
    title: row.title,
    lastActive: row.lastActive,
    settledAt: nowMs
  }
}

export function addSettled(map, rows, nowMs, cap = SETTLED_CAP) {
  const next = { ...map }
  for (const r of rows) next[r.key] = settledRecord(r, nowMs)
  const all = Object.values(next).sort((a, b) => b.settledAt - a.settledAt)
  if (all.length <= cap) return next
  return Object.fromEntries(all.slice(0, cap).map(r => [r.key, r]))
}

export function removeSettled(map, keys) {
  const drop = new Set(keys)
  const next = {}
  for (const [k, v] of Object.entries(map)) if (!drop.has(k)) next[k] = v
  return next
}

/**
 * Forget records the backend still lists once the archive had time to land
 * (someone un-archived it in Hermes). Returns the same object if unchanged.
 */
export function pruneSettled(map, listedKeys, dataAtMs, graceMs = SETTLE_GRACE_MS) {
  const gone = Object.values(map)
    .filter(r => listedKeys.has(r.key) && dataAtMs - r.settledAt > graceMs)
    .map(r => r.key)
  return gone.length ? removeSettled(map, gone) : map
}

/** Settled records as list rows, most recently settled first. */
export function settledRows(map) {
  return Object.values(map)
    // Records saved before Kanban runs were hidden: never show them again.
    .filter(r => !isInternalFolder(r.folder))
    .sort((a, b) => b.settledAt - a.settledAt)
    .map(r => ({
      key: r.key,
      id: r.id,
      profile: r.profile,
      connectionId: r.connectionId,
      agent: r.agent,
      route: null,
      folder: r.folder || '',
      title: r.title,
      preview: '',
      lastActive: r.lastActive,
      settledAt: r.settledAt,
      source: '',
      status: 'settled',
      pinned: false,
      settled: true
    }))
}

/** Mark rows read: each gets its own mark at its last activity. */
export function markRowsRead(read, rows, nowMs, { all = false } = {}) {
  const ids = { ...read.ids }
  for (const r of rows) ids[r.key] = Math.max(ids[r.key] || 0, r.lastActive || nowMs)
  return { since: all ? Math.max(read.since, nowMs) : read.since, ids }
}

/** Drop marks for rows that no longer exist, cap the map size. */
export function pruneReadState(read, liveKeys, cap = 3000) {
  const ids = {}
  let n = 0
  for (const [k, v] of Object.entries(read.ids)) {
    if (liveKeys.has(k) && n < cap) {
      ids[k] = v
      n += 1
    }
  }
  return { since: read.since, ids }
}

export const _internals = {
  agentName,
  buildRows,
  deriveStatus,
  filterRows,
  freshReadState,
  addSettled,
  canSettle,
  groupShelves,
  isListable,
  isRunningElsewhere,
  isUnread,
  markRowsRead,
  parseReadState,
  pruneReadState,
  pruneSettled,
  removeSettled,
  settledRecord,
  settledRows,
  archiveRows,
  patchStoredSession,
  listFolders,
  parentFolder,
  browseStart,
  startSession,
  normPath,
  folderOf,
  isInternalFolder,
  folderName,
  folderDisplay,
  collectFolders,
  addFolderRecord,
  markFolderUsed,
  removeFolderRecord,
  rowKey,
  shortAge,
  toMs
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

function withTimeout(promise, ms, label) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms)
    })
  ]).finally(() => clearTimeout(timer))
}

const errText = e => String((e && e.message) || e || 'error').slice(0, 160)

async function fetchProfile(route) {
  const profile = route.targetProfile || route.profile
  const listP = withTimeout(host.listPersistedSessions(route, { profile, limit: LIST_LIMIT }), LIST_TIMEOUT_MS, 'list')
  const liveP = withTimeout(host.requestProfile(route, 'session.active_list', { profile }, LIVE_TIMEOUT_MS), LIVE_TIMEOUT_MS + 1000, 'live')
    .then(res => (Array.isArray(res?.sessions) ? res.sessions : null))
    .catch(() => null)
  const [list, live] = await Promise.all([listP, liveP])
  return { ok: true, profile: route.profile, route, sessions: list?.sessions || [], live }
}

async function fetchAll() {
  const routes = await host.profileRoutes()
  const settled = await Promise.allSettled(routes.map(fetchProfile))
  return settled.map((s, i) =>
    s.status === 'fulfilled' ? s.value : { ok: false, profile: routes[i].profile, route: routes[i], error: errText(s.reason) }
  )
}

/**
 * Change one stored session's sidebar flags (archived) the way Desktop's own
 * sidebar does: read the session's revision (`mutation-snapshot`), then PATCH
 * it with that fence. The `session.archive` RPC cannot be used from a plugin:
 * Desktop wraps it in a fenced `session.mutate` that only works for sessions
 * this window has opened ("Session revision unavailable").
 */
export async function patchStoredSession(route, id, payload) {
  const api = typeof window !== 'undefined' ? window.hermesDesktop?.api : null
  if (typeof api !== 'function') throw new Error('Desktop REST door unavailable')
  const profile = route.targetProfile || route.profile
  const scope = route.connectionId ? { connectionId: route.connectionId } : {}
  const path = `/api/sessions/${encodeURIComponent(id)}`
  const snap = await api({ ...scope, path: `${path}/mutation-snapshot?profile=${encodeURIComponent(profile)}`, timeoutMs: 15_000 })
  if (snap && snap.exists === false) throw new Error('Session not found')
  const rev = snap?.runtime_revision
  if (!Number.isSafeInteger(rev) || rev < 0) throw new Error('Session revision unavailable; refresh and try again')
  const identity = {
    request_id: makeRequestId(),
    expected_revision: rev,
    ...(Number.isSafeInteger(snap.runtime_generation) ? { expected_generation: snap.runtime_generation } : {})
  }
  return api({ ...scope, path, method: 'PATCH', body: { ...payload, ...identity, profile }, timeoutMs: 20_000 })
}

/** The backend REST door (same one Desktop's own pickers use), or null. */
function restDoor() {
  const api = typeof window !== 'undefined' ? window.hermesDesktop?.api : null
  return typeof api === 'function' ? api : null
}

/**
 * List the sub-folders of `path` on the machine that runs the agent
 * (GET /api/fs/list). Hidden folders are left out. Never throws.
 * Returns { path, dirs: [{ name, path }], error? }.
 */
export async function listFolders(route, path) {
  const api = restDoor()
  if (!api) return { path, dirs: [], error: 'Folder browsing is not available here' }
  const profile = route?.targetProfile || route?.profile
  const scope = route?.connectionId ? { connectionId: route.connectionId } : {}
  try {
    const res = await api({
      ...scope,
      path: `/api/fs/list?path=${encodeURIComponent(path)}${profile ? `&profile=${encodeURIComponent(profile)}` : ''}`,
      timeoutMs: 15_000
    })
    if (res?.error) return { path, dirs: [], error: errText(res.error) }
    const dirs = (res?.entries || [])
      .filter(e => e && e.isDirectory && typeof e.name === 'string' && !e.name.startsWith('.'))
      .map(e => ({ name: e.name, path: String(e.path || '') }))
    return { path, dirs }
  } catch (e) {
    return { path, dirs: [], error: errText(e) }
  }
}

/** The folder one level up ("/" stays "/"). */
export function parentFolder(path) {
  const p = String(path || '').replace(/\/+$/, '')
  if (!p) return '/'
  const i = p.lastIndexOf('/')
  return i <= 0 ? '/' : p.slice(0, i)
}

/** Where the folder browser opens: next to the newest known folder, else the agent's own cwd. */
export async function browseStart(route, knownFolders) {
  const first = (knownFolders || []).find(f => f && f.path)
  if (first) return parentFolder(first.path)
  const api = restDoor()
  const profile = route?.targetProfile || route?.profile
  try {
    const res = await api?.({
      ...(route?.connectionId ? { connectionId: route.connectionId } : {}),
      path: `/api/fs/default-cwd${profile ? `?profile=${encodeURIComponent(profile)}` : ''}`,
      timeoutMs: 10_000
    })
    if (res?.cwd) return String(res.cwd)
  } catch {
    /* fall through */
  }
  return '/'
}

function makeRequestId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}-${Math.random().toString(16).slice(2)}`
}

/**
 * Archive (or un-archive) sessions in Hermes, a few at a time. Rows need
 * { id, profile, connectionId } and may carry their `route`.
 * Returns { done: rows, failed: [{ row, error }] }; never throws.
 */
export async function archiveRows(rows, archived) {
  const done = []
  const failed = []
  let routes = []
  try {
    routes = await host.profileRoutes()
  } catch (e) {
    return { done, failed: rows.map(row => ({ row, error: errText(e) })) }
  }
  const queue = [...rows]
  const worker = async () => {
    while (queue.length) {
      const row = queue.shift()
      const route =
        row.route ||
        routes.find(r => (r.connectionId || 'local') === (row.connectionId || 'local') && r.profile === row.profile)
      try {
        if (!route) throw new Error('no route to that agent')
        await patchStoredSession(route, row.id, archived ? { archived: true, pinned: false } : { archived: false })
        done.push(row)
      } catch (e) {
        failed.push({ row, error: errText(e) })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(ARCHIVE_PARALLEL, queue.length) }, worker))
  return { done, failed }
}

/** The backend route for a row (stored settled records have none). */
async function routeFor(row) {
  if (row.route) return row.route
  const routes = await host.profileRoutes()
  return routes.find(r => (r.connectionId || 'local') === (row.connectionId || 'local') && r.profile === row.profile) || null
}

/**
 * Start a new session for `route` (an agent) in `folder`, then open it.
 * Uses Hermes' own `session.create` with the folder as the explicit working
 * directory (the same call Desktop's composer makes), then opens it like any
 * stored session. The session row appears once the first message is sent.
 * Throws on failure; the caller decides the fallback.
 */
export async function startSession(folder, route) {
  const cwd = normPath(folder)
  if (!cwd) throw new Error('That is not a folder path')
  if (!route) throw new Error('no route to that agent')
  const profile = route.targetProfile || route.profile
  const res = await host.requestProfile(
    route,
    'session.create',
    { cols: 96, source: 'desktop', cwd, cwd_explicit: true, profile },
    30_000,
    { spawnPriority: 'foreground' }
  )
  const id = res?.stored_session_id || res?.session_id
  if (!id) throw new Error('Hermes did not return a session id')
  await host.openSession(id, { profile, route })
  return { id, cwd: res?.info?.cwd || cwd }
}

// ---------------------------------------------------------------------------
// Plugin-scoped state (set in register, cleared on dispose)
// ---------------------------------------------------------------------------

let CTX = null
const $refresh = atom(0) // bumped by gateway events, debounced
const $read = atom(freshReadState(Date.now()))
const $prefs = atom({ earlierOpen: true, settledOpen: false, agents: [], folders: [] })
const $folders = atom({}) // { [path]: { path, addedAt, usedAt?, lastAgent? } } folders added or used from here
const $settled = atom({}) // { [rowKey]: record } sessions settled (archived) from here
const $doneSince = atom(0) // finished after this moment = Done until settled

function loadState(ctx) {
  const now = Date.now()
  const rawRead = ctx.storage.get('read', null)
  const read = rawRead == null ? freshReadState(now) : parseReadState(rawRead, now)
  if (rawRead == null) ctx.storage.set('read', read)
  $read.set(read)
  const p = ctx.storage.get('prefs', null) || {}
  $prefs.set({
    earlierOpen: p.earlierOpen !== false,
    settledOpen: p.settledOpen === true && p.settledOpenV === 2,
    agents: Array.isArray(p.agents) ? p.agents.filter(a => typeof a === 'string') : [],
    folders: Array.isArray(p.folders) ? p.folders.filter(f => typeof f === 'string') : []
  })
  const fo = ctx.storage.get('folders', null)
  $folders.set(fo && typeof fo === 'object' && !Array.isArray(fo) ? { ...fo } : {})
  // Done = finished after this. First run of this version: the plugin's own
  // install watermark, so today's finished sessions stay in Done and older
  // ones go to Earlier.
  const ds = ctx.storage.get('doneSince', null)
  const doneSince = typeof ds === 'number' ? ds : read.since
  if (typeof ds !== 'number') ctx.storage.set('doneSince', doneSince)
  $doneSince.set(doneSince)
  const st = ctx.storage.get('settled', null)
  $settled.set(st && typeof st === 'object' && !Array.isArray(st) ? { ...st } : {})
}

function saveSettled(next) {
  $settled.set(next)
  CTX?.storage.set('settled', next)
}

function saveFolders(next) {
  $folders.set(next)
  CTX?.storage.set('folders', next)
}

function saveRead(next) {
  $read.set(next)
  CTX?.storage.set('read', next)
}

function savePrefs(patch) {
  const next = { ...$prefs.get(), ...patch, settledOpenV: 2 }
  $prefs.set(next)
  CTX?.storage.set('prefs', next)
}

function focusedKeyNow() {
  const id = host.state.focusedStoredSessionId.get()
  if (!id) return null
  const profile = host.state.focusedSessionProfile?.get?.() || host.state.profile.get() || 'default'
  const conn = host.state.connectionId.get() || 'local'
  return rowKey(conn, profile, id)
}

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------

// The same classes core's SessionStatusDot paints, so the session-dots
// plugin and every theme style these exactly like the core dots. Core's
// component cannot be used here: it reads state from core's own stores,
// which do not hold other profiles' background sessions.
const DOT = {
  needs: { cls: 'size-1.5 rounded-full bg-amber-500', label: 'Needs you' },
  working: { cls: 'size-1.5 rounded-full bg-(--ui-accent)', label: 'Working' },
  unread: { cls: 'size-1.5 rounded-full bg-(--ui-success)', label: 'Finished, unread' },
  idle: { cls: 'size-1 rounded-full bg-(--ui-text-quaternary)', label: 'Idle' }
}

function StatusDot({ status }) {
  const d = DOT[status] || DOT.idle
  return jsx('span', {
    className: 'flex items-center gap-0.5',
    style: { width: 14, height: 14, justifyContent: 'center', flex: 'none' },
    children: jsx('span', { className: d.cls, role: status === 'idle' ? undefined : 'status', 'aria-label': d.label, title: d.label })
  })
}

function agentColor(profile) {
  return profileColor(profile) || 'var(--ui-accent)'
}

function AgentChip({ profile, agent, size = 18 }) {
  const c = agentColor(profile)
  return jsx('span', {
    'aria-hidden': true,
    style: {
      width: size,
      height: size,
      borderRadius: 5,
      display: 'grid',
      placeItems: 'center',
      fontSize: size < 18 ? 9 : 10,
      fontWeight: 700,
      flex: 'none',
      color: c,
      background: profileColorSoft(c, 22),
      textTransform: 'uppercase'
    },
    children: agent.slice(0, 1)
  })
}

const BADGE = {
  needs: { text: 'Input', tone: 'var(--ui-orange, var(--ui-warning))' },
  unread: { text: 'Done', tone: 'var(--ui-success)' }
}

function Badge({ status }) {
  const b = BADGE[status]
  if (!b) return null
  return jsx('span', {
    style: {
      fontSize: 10,
      padding: '0 6px',
      borderRadius: 8,
      flex: 'none',
      color: b.tone,
      background: profileColorSoft(b.tone, 16)
    },
    children: b.text
  })
}

function IconButton({ icon, label, onClick, active }) {
  return jsx('button', {
    type: 'button',
    'aria-label': label,
    title: label,
    onClick,
    style: {
      width: 26,
      height: 26,
      borderRadius: 7,
      display: 'grid',
      placeItems: 'center',
      border: 'none',
      cursor: 'pointer',
      color: active ? 'var(--ui-text-primary)' : 'var(--ui-text-secondary)',
      background: active ? 'var(--ui-control-active-background)' : 'transparent'
    },
    children: jsx(Codicon, { name: icon, size: 14 })
  })
}

function RowButton({ icon, label, onClick }) {
  return jsx('button', {
    type: 'button',
    title: label,
    'aria-label': label,
    onClick: e => {
      e.stopPropagation()
      onClick()
    },
    style: {
      border: 'none',
      background: 'transparent',
      padding: 0,
      cursor: 'pointer',
      display: 'grid',
      placeItems: 'center',
      color: 'var(--ui-text-tertiary)'
    },
    children: jsx(Codicon, { name: icon, size: 12 })
  })
}

/** A labelled action button, big enough for a finger. */
function Pill({ icon, label, onClick, active }) {
  const [hover, setHover] = useState(false)
  return jsxs('button', {
    type: 'button',
    title: label,
    'aria-label': label,
    onClick: e => {
      e.stopPropagation()
      onClick()
    },
    onKeyDown: e => e.stopPropagation(),
    onMouseEnter: () => setHover(true),
    onMouseLeave: () => setHover(false),
    style: {
      display: 'inline-flex',
      alignItems: 'center',
      gap: 6,
      minHeight: 28,
      padding: '0 11px',
      borderRadius: 14,
      fontSize: 12,
      cursor: 'pointer',
      touchAction: 'manipulation',
      color: active ? 'var(--ui-text-primary)' : 'var(--ui-text-secondary)',
      background: active || hover ? 'var(--ui-control-active-background)' : 'transparent',
      border: `1px solid ${active ? 'var(--ui-stroke-primary)' : 'var(--ui-stroke-tertiary)'}`
    },
    children: [jsx(Codicon, { name: icon, size: 13 }), label]
  })
}

function Row({ row, now, focused, selected, dim, canSettleRow, onOpen, onPin, onSettle, onUnsettle }) {
  const [hover, setHover] = useState(false)
  const settledRow = row.settled === true
  const age = settledRow ? row.settledAt : row.lastActive
  const body = jsxs('div', {
    role: 'button',
    tabIndex: 0,
    'data-session-inbox-row': row.status,
    'aria-expanded': selected,
    onClick: () => onOpen(row),
    onKeyDown: e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        onOpen(row)
      }
    },
    onMouseEnter: () => setHover(true),
    onMouseLeave: () => setHover(false),
    style: {
      padding: '5px 12px 6px 12px',
      cursor: 'pointer',
      opacity: dim && !selected ? 0.62 : 1,
      background:
        focused || selected
          ? 'var(--ui-row-active-background, var(--ui-control-active-background))'
          : hover
            ? 'var(--ui-row-hover-background, var(--ui-control-hover-background))'
            : 'transparent'
    },
    children: [
      // Line 1: status dot, title, badge, age.
      jsxs('div', {
        style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--ui-text-primary)', minWidth: 0 },
        children: [
          jsx(StatusDot, { status: settledRow ? 'idle' : row.status }),
          jsx('span', {
            title: row.title,
            style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            children: row.title
          }),
          jsx(Badge, { status: row.status }),
          jsx('span', { style: { flex: 'none', fontSize: 11, color: 'var(--ui-text-tertiary)' }, children: shortAge(age, now) })
        ]
      }),
      // Line 2: who and where, small and quiet, under the title.
      jsxs('div', {
        style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 2, paddingLeft: 20, fontSize: 11, color: 'var(--ui-text-tertiary)', minWidth: 0 },
        children: [
          jsx(AgentChip, { profile: row.profile, agent: row.agent, size: 14 }),
          jsx('span', { style: { flex: 'none', whiteSpace: 'nowrap', color: 'var(--ui-text-secondary)' }, children: row.agent }),
          row.folder
            ? jsxs('span', {
                title: folderDisplay(row.folder),
                style: { display: 'inline-flex', alignItems: 'center', gap: 3, minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap' },
                children: [
                  jsx(Codicon, { name: 'folder', size: 11 }),
                  jsx('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' }, children: folderName(row.folder) })
                ]
              })
            : null
        ]
      }),
      // Actions appear only on the row you clicked; finger-sized, labelled.
      selected
        ? jsxs('div', {
            'data-session-inbox-actions': true,
            style: { display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 7, paddingLeft: 20 },
            children: settledRow
              ? [jsx(Pill, { icon: 'discard', label: 'Unarchive', onClick: () => onUnsettle(row) }, 'unarchive')]
              : [
                  jsx(
                    Pill,
                    { icon: row.pinned ? 'pinned' : 'pin', label: row.pinned ? 'Unpin' : 'Pin', active: row.pinned, onClick: () => onPin(row) },
                    'pin'
                  ),
                  canSettleRow ? jsx(Pill, { icon: 'archive', label: 'Archive', onClick: () => onSettle([row]) }, 'archive') : null
                ]
          })
        : null
    ]
  })

  return jsxs(ContextMenu, {
    children: [
      jsx(ContextMenuTrigger, { asChild: true, children: body }),
      jsx(ContextMenuContent, {
        children: settledRow
          ? [
              jsx(ContextMenuItem, { onSelect: () => onOpen(row), children: 'Open' }, 'open'),
              jsx(ContextMenuItem, { onSelect: () => onUnsettle(row), children: 'Unarchive' }, 'unsettle')
            ]
          : [
              jsx(ContextMenuItem, { onSelect: () => onOpen(row), children: 'Open' }, 'open'),
              jsx(ContextMenuSeparator, {}, 'sep'),
              canSettleRow ? jsx(ContextMenuItem, { onSelect: () => onSettle([row]), children: 'Archive' }, 'settle') : null,
              jsx(ContextMenuItem, { onSelect: () => onPin(row), children: row.pinned ? 'Unpin' : 'Pin' }, 'pin')
            ]
      })
    ]
  })
}

function ShelfHeader({ label, count, foldable, open, onToggle, action }) {
  return jsxs('div', {
    role: foldable ? 'button' : undefined,
    tabIndex: foldable ? 0 : undefined,
    onClick: foldable ? onToggle : undefined,
    onKeyDown: foldable
      ? e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onToggle()
          }
        }
      : undefined,
    style: {
      display: 'flex',
      alignItems: 'center',
      gap: 4,
      padding: '9px 14px 3px',
      fontSize: 11,
      letterSpacing: 0.2,
      color: 'var(--ui-text-tertiary)',
      cursor: foldable ? 'pointer' : 'default',
      userSelect: 'none'
    },
    children: [
      foldable ? jsx(Codicon, { name: open ? 'chevron-down' : 'chevron-right', size: 11 }) : null,
      jsx('span', { children: label }),
      action
        ? jsx('button', {
            type: 'button',
            title: action.title,
            onClick: e => {
              e.stopPropagation()
              action.onClick()
            },
            style: {
              marginLeft: 'auto',
              border: 'none',
              background: 'transparent',
              cursor: 'pointer',
              padding: '0 6px',
              fontSize: 11,
              color: 'var(--ui-text-secondary)',
              textDecoration: 'underline'
            },
            children: action.label
          })
        : null,
      jsx('span', { style: action ? undefined : { marginLeft: 'auto' }, children: count })
    ]
  })
}

function Chip({ label, on, onClick, color, title }) {
  return jsxs('button', {
    type: 'button',
    title,
    onClick,
    'aria-pressed': on,
    style: {
      fontSize: 11,
      padding: '2px 8px',
      borderRadius: 10,
      cursor: 'pointer',
      maxWidth: '100%',
      whiteSpace: 'nowrap',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      display: 'inline-flex',
      alignItems: 'center',
      gap: 5,
      color: on ? 'var(--ui-text-primary)' : 'var(--ui-text-secondary)',
      background: on ? 'var(--ui-control-active-background)' : 'transparent',
      border: `1px solid ${on ? 'var(--ui-stroke-primary)' : 'var(--ui-stroke-tertiary)'}`
    },
    children: [
      color ? jsx('span', { style: { width: 6, height: 6, borderRadius: 3, background: color, flex: 'none' } }) : null,
      label
    ]
  })
}

function PickRow({ left, title, hint, onClick, right, disabled }) {
  const [hover, setHover] = useState(false)
  return jsxs('div', {
    role: 'button',
    tabIndex: disabled ? -1 : 0,
    onClick: disabled ? undefined : onClick,
    onKeyDown: e => {
      if (!disabled && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault()
        onClick()
      }
    },
    onMouseEnter: () => setHover(true),
    onMouseLeave: () => setHover(false),
    style: {
      display: 'flex',
      alignItems: 'center',
      gap: 8,
      padding: '6px 10px',
      cursor: disabled ? 'default' : 'pointer',
      opacity: disabled ? 0.5 : 1,
      background: hover && !disabled ? 'var(--ui-row-hover-background, var(--ui-control-hover-background))' : 'transparent'
    },
    children: [
      left,
      jsxs('div', {
        style: { flex: 1, minWidth: 0 },
        children: [
          jsx('div', { style: { fontSize: 12.5, color: 'var(--ui-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, children: title }),
          hint ? jsx('div', { style: { fontSize: 11, color: 'var(--ui-text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, children: hint }) : null
        ]
      }),
      right || null
    ]
  })
}

/** In-panel folder browser, for builds without the system folder picker (the web app). */
function FolderBrowser({ route, startPath, onPick, onCancel }) {
  const [path, setPath] = useState(startPath)
  const [state, setState] = useState({ loading: true, dirs: [], error: null })
  useEffect(() => {
    let live = true
    setState(s => ({ ...s, loading: true, error: null }))
    listFolders(route, path).then(r => {
      if (live) setState({ loading: false, dirs: r.dirs, error: r.error || null })
    })
    return () => {
      live = false
    }
  }, [path, route])
  const link = (label, icon, onClick, key) =>
    jsx(PickRow, { left: jsx(Codicon, { name: icon, size: 14 }), title: label, onClick }, key)
  return jsxs('div', {
    'data-session-inbox-browser': true,
    children: [
      jsx('div', {
        title: path,
        style: { padding: '0 10px 4px', fontSize: 11, color: 'var(--ui-text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        children: folderDisplay(path)
      }),
      jsxs('div', {
        style: { display: 'flex', gap: 6, padding: '0 10px 6px' },
        children: [
          jsx(Pill, { icon: 'check', label: 'Use this folder', active: true, onClick: () => onPick(path) }, 'use'),
          jsx(Pill, { icon: 'arrow-up', label: 'Up', onClick: () => setPath(parentFolder(path)) }, 'up')
        ]
      }),
      jsxs('div', {
        style: { maxHeight: 220, overflowY: 'auto' },
        children: [
          state.error ? jsx('div', { style: { padding: '4px 10px', fontSize: 11, color: 'var(--ui-text-tertiary)' }, children: state.error }) : null,
          state.loading ? jsx('div', { style: { padding: '4px 10px', fontSize: 11, color: 'var(--ui-text-tertiary)' }, children: 'Loading…' }) : null,
          ...state.dirs.map(d => link(d.name, 'folder', () => setPath(d.path), d.path)),
          !state.loading && !state.error && !state.dirs.length
            ? jsx('div', { style: { padding: '4px 10px 8px', fontSize: 11, color: 'var(--ui-text-tertiary)' }, children: 'No sub-folders here.' })
            : null
        ]
      })
    ]
  })
}

/**
 * Plus button panel: 1) choose a folder (or add one), 2) choose the agent.
 * `agents`: [{ agent, profile, route }]. onStart(folderPath, agentEntry) does the work.
 */
function NewSessionPanel({ folders, agents, canPick, browseRoute, browseStartPath, onClose, onAdd, onRemove, onStart }) {
  const [folder, setFolder] = useState(null)
  const [browsing, setBrowsing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [typed, setTyped] = useState('')

  const box = children =>
    jsxs('div', {
      'data-session-inbox-new': folder ? 'agent' : 'folder',
      style: {
        margin: '4px 12px 6px 14px',
        border: '1px solid var(--ui-stroke-tertiary)',
        borderRadius: 10,
        background: 'var(--ui-surface-secondary, transparent)',
        overflow: 'hidden'
      },
      children
    })

  const bar = (label, onBack) =>
    jsxs('div', {
      style: { display: 'flex', alignItems: 'center', gap: 6, padding: '7px 10px 5px', fontSize: 11, color: 'var(--ui-text-tertiary)' },
      children: [
        onBack ? jsx(RowButton, { icon: 'arrow-left', label: 'Back to folders', onClick: onBack }) : null,
        jsx('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, children: label }),
        jsx(RowButton, { icon: 'close', label: 'Close', onClick: onClose })
      ]
    })

  if (!folder && browsing) {
    return box([
      bar('Add a folder: browse to it', () => setBrowsing(false)),
      jsx(FolderBrowser, {
        route: browseRoute,
        startPath: browseStartPath || '/',
        onCancel: () => setBrowsing(false),
        onPick: async path => {
          await onAdd(path)
          setBrowsing(false)
        }
      })
    ])
  }

  if (!folder) {
    const addRow = canPick || browseRoute
      ? jsx(PickRow, {
          left: jsx(Codicon, { name: 'new-folder', size: 14 }),
          title: 'Add a folder…',
          hint: 'Choose one from your computer',
          onClick: async () => {
            const res = await onAdd()
            if (res === 'browse') setBrowsing(true)
          }
        })
      : jsxs('div', {
          style: { display: 'flex', gap: 6, padding: '6px 10px' },
          children: [
            jsx('input', {
              value: typed,
              placeholder: '/path/to/folder',
              onChange: e => setTyped(e.target.value),
              style: { flex: 1, minWidth: 0, fontSize: 12, padding: '3px 6px', borderRadius: 6, border: '1px solid var(--ui-stroke-tertiary)', background: 'transparent', color: 'var(--ui-text-primary)' }
            }),
            jsx('button', {
              type: 'button',
              onClick: () => normPath(typed) && onAdd(normPath(typed)),
              style: { fontSize: 11, border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--ui-text-secondary)' },
              children: 'Add'
            })
          ]
        })
    return box([
      bar('New session: choose a folder'),
      jsxs('div', {
        style: { maxHeight: 240, overflowY: 'auto' },
        children: [
          addRow,
          ...folders.map(f =>
            jsx(
              PickRow,
              {
                left: jsx(Codicon, { name: 'folder', size: 14 }),
                title: f.name,
                hint: `${folderDisplay(f.path)}${f.count ? ` · ${f.count} session${f.count === 1 ? '' : 's'}` : ''}`,
                onClick: () => setFolder(f),
                right: f.added && !f.count ? jsx(RowButton, { icon: 'trash', label: 'Remove from this list', onClick: () => onRemove(f.path) }) : null
              },
              f.path
            )
          ),
          !folders.length
            ? jsx('div', { style: { padding: '6px 10px 10px', fontSize: 11, color: 'var(--ui-text-tertiary)' }, children: 'No folders yet. Add one above.' })
            : null
        ]
      })
    ])
  }

  const ordered = [...agents].sort((a, b) => {
    const ia = folder.agents.indexOf(a.agent)
    const ib = folder.agents.indexOf(b.agent)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.agent.localeCompare(b.agent)
  })
  return box([
    bar(`${folder.name} · ${folderDisplay(folder.path)}`, busy ? null : () => setFolder(null)),
    jsx('div', { style: { padding: '0 10px 4px', fontSize: 11, color: 'var(--ui-text-tertiary)' }, children: busy ? 'Starting…' : 'Which agent?' }, 'cap'),
    jsx('div', {
      style: { maxHeight: 240, overflowY: 'auto' },
      children: ordered.map(a =>
        jsx(
          PickRow,
          {
            disabled: busy,
            left: jsx(AgentChip, { profile: a.profile, agent: a.agent }),
            title: a.agent,
            hint: folder.agents[0] === a.agent ? 'last used here' : folder.agents.includes(a.agent) ? 'has worked here' : undefined,
            onClick: async () => {
              setBusy(true)
              try {
                await onStart(folder.path, a)
              } finally {
                setBusy(false)
              }
            }
          },
          a.agent
        )
      )
    })
  ])
}

function InboxPane({ page = false }) {
  const queryClient = useQueryClient()
  const refresh = useValue($refresh)
  const read = useValue($read)
  const prefs = useValue($prefs)
  const settledMap = useValue($settled)
  const doneSince = useValue($doneSince)
  const addedFolders = useValue($folders)
  const focusedId = useValue(host.state.focusedStoredSessionId)
  const [query, setQuery] = useState('')
  const [limits, setLimits] = useState({ earlier: SHELF_BATCH, settled: SHELF_BATCH })
  const [confirm, setConfirm] = useState(null) // { label, rows } waiting for a yes
  const [pinOverrides, setPinOverrides] = useState({})
  const [newOpen, setNewOpen] = useState(false)
  const [allFolders, setAllFolders] = useState(false)
  const [browseStartPath, setBrowseStartPath] = useState('/')
  const [selectedKey, setSelectedKey] = useState(null) // the clicked row: its Pin/Archive buttons show
  const [now, setNow] = useState(Date.now())

  const q = useQuery({
    queryKey: QUERY_KEY,
    queryFn: fetchAll,
    refetchInterval: REFETCH_MS,
    staleTime: 2_000
  })

  // Gateway events (debounced in register) ask for a fresh read.
  useEffect(() => {
    if (refresh > 0) queryClient.invalidateQueries({ queryKey: QUERY_KEY })
  }, [refresh, queryClient])

  // Ages tick, and a heartbeat that stopped is noticed even when no new data
  // arrives (a session that died while "working" must fall back to idle).
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), TICK_MS)
    return () => clearInterval(t)
  }, [])

  const results = q.data || []
  const focusedKey = focusedId ? focusedKeyNow() : null
  const listed = useMemo(
    () => buildRows(results, { read, focusedKey, pinOverrides, nowMs: now }),
    [results, read, focusedKey, pinOverrides, now]
  )
  // Sessions we just settled can still be in a list fetched before the archive
  // landed: keep them out of the live shelves.
  const rows = useMemo(() => listed.filter(r => !(r.key in settledMap)), [listed, settledMap])
  const settled = useMemo(() => settledRows(settledMap), [settledMap])

  // The backend still lists a "settled" session well after the archive: it was
  // un-archived in Hermes, so forget our record.
  useEffect(() => {
    if (!q.data) return
    const next = pruneSettled($settled.get(), new Set(listed.map(r => r.key)), q.dataUpdatedAt)
    if (next !== $settled.get()) saveSettled(next)
  }, [q.dataUpdatedAt]) // eslint-disable-line react-hooks/exhaustive-deps

  // Server state caught up with a local pin toggle: drop the override.
  useEffect(() => {
    const keys = Object.keys(pinOverrides)
    if (!keys.length || !q.data) return
    setPinOverrides({})
  }, [q.dataUpdatedAt]) // eslint-disable-line react-hooks/exhaustive-deps

  // Keep the read map small once real data is in.
  useEffect(() => {
    if (!q.data || !q.data.every(r => r.ok)) return
    const keys = new Set(rows.map(r => r.key))
    const pruned = pruneReadState($read.get(), keys)
    if (Object.keys(pruned.ids).length !== Object.keys($read.get().ids).length) saveRead(pruned)
  }, [q.dataUpdatedAt]) // eslint-disable-line react-hooks/exhaustive-deps

  const agentsPresent = useMemo(() => {
    const names = []
    for (const r of results) {
      const a = agentName(r.profile)
      if (!names.some(n => n.agent === a)) names.push({ agent: a, profile: r.profile })
    }
    return names
  }, [results])

  const folderList = useMemo(() => collectFolders([...rows, ...settled], addedFolders), [rows, settled, addedFolders])
  // Agents the plus button can start a session for: every reachable route.
  const startAgents = useMemo(
    () =>
      results
        .filter(r => r.route)
        .map(r => ({ agent: agentName(r.profile), profile: r.profile, route: r.route }))
        .filter((a, i, all) => all.findIndex(b => b.agent === a.agent) === i),
    [results]
  )

  const visible = filterRows(rows, { agents: prefs.agents, folders: prefs.folders, query })
  const visibleSettled = filterRows(settled, { agents: prefs.agents, folders: prefs.folders, query })
  const shelves = groupShelves(visible, { doneSince, settled: visibleSettled })
  const unavailable = results.filter(r => !r.ok)
  const attention = rows.filter(r => r.status === 'needs' || r.status === 'unread')

  const open = async row => {
    setSelectedKey(row.key)
    saveRead(markRowsRead($read.get(), [row], Date.now()))
    try {
      const route = await routeFor(row)
      await host.openSession(row.id, { profile: route?.targetProfile || row.profile, route: route || undefined })
    } catch (e) {
      host.notifyError?.(e, 'Inbox: could not open that session')
    }
  }

  // Settle = archive in Hermes + remember it here. Opening a row never settles it.
  const settle = async list => {
    const targets = list.filter(r => canSettle(r))
    if (!targets.length) return
    const { done, failed } = await archiveRows(targets, true)
    if (done.length) saveSettled(addSettled($settled.get(), done, Date.now()))
    if (failed.length) {
      host.notifyError?.(new Error(failed[0].error), `Inbox: could not archive ${failed.length} of ${targets.length} sessions`)
    }
    q.refetch()
  }

  const unsettle = async rec => {
    const { done, failed } = await archiveRows([rec], false)
    // Gone from Hermes altogether: nothing to restore, drop the record too.
    const vanished = failed.some(f => /not found/i.test(f.error))
    if (done.length || vanished) saveSettled(removeSettled($settled.get(), [rec.key]))
    if (failed.length && !vanished) host.notifyError?.(new Error(failed[0].error), 'Inbox: could not unarchive that session')
    q.refetch()
  }

  // Where the in-panel folder browser opens (only used when there is no system picker).
  useEffect(() => {
    if (!newOpen || !startAgents[0]) return
    let live = true
    browseStart(startAgents[0].route, folderList).then(p => live && setBrowseStartPath(p))
    return () => {
      live = false
    }
  }, [newOpen]) // eslint-disable-line react-hooks/exhaustive-deps

  const askSettleAll = (label, list) => {
    const targets = list.filter(r => canSettle(r, { bulk: true, focusedKey }))
    if (targets.length) setConfirm({ label, rows: targets })
  }

  const addFolder = async typedPath => {
    let path = typeof typedPath === 'string' ? typedPath : ''
    if (!path) {
      const files = CTX?.files
      if (!files?.requestFolder) return 'browse'
      const picked = await files.requestFolder()
      // No system picker in this build (the web app): browse inside the panel.
      if (picked && !picked.ok && picked.error === 'unavailable') return 'browse'
      if (!picked?.ok || !picked.folder?.path) {
        if (picked && !picked.ok && picked.message && !/cancel/i.test(`${picked.error} ${picked.message}`)) {
          host.notifyError?.(new Error(picked.message), 'Inbox: could not add that folder')
        }
        return
      }
      path = picked.folder.path
      // Only the path is needed; do not keep read access to the folder.
      try {
        await files.release?.(picked.folder.id)
      } catch {
        /* ignore */
      }
    }
    saveFolders(addFolderRecord($folders.get(), path, Date.now()))
  }

  // Plan A: create the session with the folder, then open it. Plan B (when that
  // fails): open a plain new chat for the agent and say so.
  const startNew = async (folderPath, agent) => {
    try {
      await startSession(folderPath, agent.route)
      saveFolders(markFolderUsed($folders.get(), folderPath, agent.agent, Date.now()))
      setNewOpen(false)
    } catch (e) {
      host.notifyError?.(e, `Inbox: could not start ${agent.agent} in ${folderName(folderPath)}. Opened a plain new chat instead; pick the folder there.`)
      try {
        await host.newChat?.(agent.route.targetProfile || agent.route.profile)
      } catch {
        /* the error above already told the user */
      }
      setNewOpen(false)
    }
  }

  const pin = row => {
    const next = !row.pinned
    host.sessions.pin(row.id, next)
    setPinOverrides(p => ({ ...p, [row.key]: next }))
  }

  const markAll = () => saveRead(markRowsRead($read.get(), rows.filter(r => r.status === 'unread'), Date.now(), { all: true }))

  const toggleAgent = agent => {
    const cur = new Set($prefs.get().agents)
    cur.has(agent) ? cur.delete(agent) : cur.add(agent)
    savePrefs({ agents: [...cur] })
  }

  const toggleFolder = path => {
    const cur = new Set($prefs.get().folders)
    cur.has(path) ? cur.delete(path) : cur.add(path)
    savePrefs({ folders: [...cur] })
  }

  const header = jsxs('div', {
    style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 12px 4px 14px' },
    children: [
      jsxs('div', {
        style: { display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0 },
        children: [
          jsx('span', { style: { fontSize: 18, fontWeight: 700, color: 'var(--ui-text-primary)' }, children: 'Inbox' }),
          attention.length
            ? jsx('span', { style: { fontSize: 11, color: 'var(--ui-text-tertiary)' }, children: `${attention.length} new` })
            : null
        ]
      }),
      jsxs('div', {
        style: { display: 'flex', gap: 2 },
        children: [
          jsx(IconButton, { icon: 'add', label: 'New session', onClick: () => setNewOpen(o => !o), active: newOpen }),
          jsx(IconButton, { icon: 'check-all', label: 'Mark all read', onClick: markAll }),
          jsx(IconButton, { icon: 'refresh', label: 'Refresh', onClick: () => q.refetch() })
        ]
      })
    ]
  })

  const search = jsx('div', {
    style: { padding: '2px 12px 3px 14px' },
    children: jsx(SearchField, { placeholder: 'Search sessions', value: query, onChange: setQuery, variant: 'box', 'aria-label': 'Search sessions' })
  })

  const chips = jsxs('div', {
    'data-session-inbox-chips': 'agents',
    style: { display: 'flex', flexWrap: 'wrap', gap: 5, padding: '3px 12px 3px 14px' },
    children: [
      jsx(Chip, { label: 'All agents', on: prefs.agents.length === 0, onClick: () => savePrefs({ agents: [] }) }),
      ...agentsPresent.map(a =>
        jsx(Chip, { label: a.agent, on: prefs.agents.includes(a.agent), color: agentColor(a.profile), onClick: () => toggleAgent(a.agent) }, a.agent)
      )
    ]
  })

  // Folder chips wrap onto new lines. Picked folders first, then the newest;
  // the rest sit behind "+N more" so 30 folders do not fill the pane.
  const chipFolders = folderList.filter(f => f.count > 0)
  const ordered = [
    ...chipFolders.filter(f => prefs.folders.includes(f.path)),
    ...chipFolders.filter(f => !prefs.folders.includes(f.path))
  ]
  const shownFolders = allFolders ? ordered : ordered.slice(0, FOLDER_CHIPS)
  const foldersRow = chipFolders.length
    ? jsxs('div', {
        'data-session-inbox-chips': 'folders',
        style: { display: 'flex', flexWrap: 'wrap', gap: 5, padding: '3px 12px 3px 14px' },
        children: [
          jsx(Chip, { label: 'All folders', on: prefs.folders.length === 0, onClick: () => savePrefs({ folders: [] }) }),
          ...shownFolders.map(f => jsx(Chip, { label: f.name, title: folderDisplay(f.path), on: prefs.folders.includes(f.path), onClick: () => toggleFolder(f.path) }, f.path)),
          ordered.length > FOLDER_CHIPS
            ? jsx(Chip, { label: allFolders ? 'Fewer' : `+${ordered.length - FOLDER_CHIPS} more`, on: false, onClick: () => setAllFolders(v => !v) }, '__more')
            : null
        ]
      })
    : null

  const newPanel = newOpen
    ? jsx(NewSessionPanel, {
        folders: folderList,
        agents: startAgents,
        canPick: Boolean(CTX?.files?.requestFolder),
        browseRoute: startAgents[0]?.route || null,
        browseStartPath,
        onClose: () => setNewOpen(false),
        onAdd: addFolder,
        onRemove: path => saveFolders(removeFolderRecord($folders.get(), path)),
        onStart: startNew
      })
    : null

  const notes = []
  if (unavailable.length) {
    notes.push(
      jsx(
        'div',
        {
          title: unavailable.map(u => `${agentName(u.profile)}: ${u.error}`).join('\n'),
          style: { padding: '2px 14px 6px', fontSize: 11, color: 'var(--ui-text-tertiary)' },
          children: unavailable.map(u => `${agentName(u.profile)}: unavailable`).join(' · ')
        },
        'unavail'
      )
    )
  }

  let body
  if (q.isLoading) {
    body = jsx('div', { style: { padding: 14, fontSize: 12, color: 'var(--ui-text-tertiary)' }, children: 'Loading sessions…' })
  } else if (q.error && !q.data) {
    body = jsx('div', { style: { padding: 14, fontSize: 12, color: 'var(--ui-text-tertiary)' }, children: `Could not load sessions: ${errText(q.error)}` })
  } else if (!shelves.length) {
    body = jsx('div', {
      style: { padding: 14, fontSize: 12, color: 'var(--ui-text-tertiary)' },
      children: query || prefs.agents.length || prefs.folders.length ? 'No sessions match.' : 'No sessions yet.'
    })
  } else {
    body = shelves.map(shelf => {
      const folds = shelf.id === 'earlier' || shelf.id === 'settled'
      const openShelf = !folds || (shelf.id === 'earlier' ? prefs.earlierOpen : prefs.settledOpen)
      const limit = folds ? limits[shelf.id] : Infinity
      const shown = folds ? shelf.rows.slice(0, limit) : shelf.rows
      const more = folds ? shelf.rows.length - shown.length : 0
      const settlable = shelf.id === 'done' || shelf.id === 'earlier' ? shelf.rows.filter(r => canSettle(r, { bulk: true, focusedKey })) : []
      return jsxs(
        'div',
        {
          'data-session-inbox-shelf': shelf.id,
          children: [
            jsx(ShelfHeader, {
              label: shelf.label,
              count: shelf.rows.length,
              foldable: folds,
              open: openShelf,
              onToggle: () => savePrefs(shelf.id === 'earlier' ? { earlierOpen: !prefs.earlierOpen } : { settledOpen: !prefs.settledOpen }),
              action:
                settlable.length > 0
                  ? { label: 'Archive all', title: `Archive these ${settlable.length} sessions`, onClick: () => askSettleAll(shelf.label, settlable) }
                  : undefined
            }),
            ...(openShelf
              ? shown.map(row =>
                  jsx(
                    Row,
                    {
                      row,
                      now,
                      dim: shelf.id === 'earlier' || shelf.id === 'settled',
                      focused: focusedKey === row.key,
                      canSettleRow: canSettle(row),
                      selected: selectedKey === row.key,
                      onOpen: open,
                      onPin: pin,
                      onSettle: settle,
                      onUnsettle: unsettle
                    },
                    row.key
                  )
                )
              : []),
            openShelf && more > 0
              ? jsx(
                  'button',
                  {
                    type: 'button',
                    onClick: () => setLimits(l => ({ ...l, [shelf.id]: l[shelf.id] + SHELF_BATCH })),
                    style: {
                      display: 'block',
                      border: 'none',
                      background: 'transparent',
                      cursor: 'pointer',
                      padding: '8px 14px',
                      fontSize: 12,
                      color: 'var(--ui-text-secondary)'
                    },
                    children: `Show ${Math.min(SHELF_BATCH, more)} more`
                  },
                  'more'
                )
              : null
          ]
        },
        shelf.id
      )
    })
  }

  const confirmDialog = jsx(ConfirmDialog, {
    open: Boolean(confirm),
    onClose: () => setConfirm(null),
    onConfirm: async () => {
      const list = confirm?.rows || []
      setConfirm(null)
      await settle(list)
    },
    title: confirm ? `Archive ${confirm.rows.length} ${confirm.label === 'Done' ? 'done' : 'earlier'} sessions?` : '',
    description:
      'They are archived in Hermes and leave your Chats list. They stay under Archived here, and Unarchive brings them back. Nothing is deleted.',
    confirmLabel: 'Archive',
    dismissOnConfirm: true
  })

  const column = jsxs('div', {
    'data-session-inbox': page ? 'page' : 'pane',
    className: 'h-full',
    style: {
      display: 'flex',
      flexDirection: 'column',
      minHeight: 0,
      height: '100%',
      width: '100%',
      ...(page ? { maxWidth: 720 } : {})
    },
    children: [
      header,
      newPanel,
      search,
      chips,
      foldersRow,
      ...notes,
      jsx('div', { style: { flex: 1, minHeight: 0, overflowY: 'auto', paddingBottom: 10 }, children: body }),
      confirmDialog
    ]
  })

  // As a page (the rail button) the list sits in a centred reading column.
  return page ? jsx('div', { className: 'h-full', style: { display: 'flex', justifyContent: 'center', height: '100%' }, children: column }) : column
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

const REFRESH_EVENTS = [
  'message.start',
  'message.complete',
  'approval.request',
  'approval.settled',
  'approval.cancelled',
  'clarify.request',
  'session.started',
  'session.closed',
  'session.updated',
  'session.reclaimed'
]

export default {
  id: ID,
  name: 'Session Inbox',
  description: 'One flat list of sessions from every profile: a rail button, plus a tab beside Chats.',
  register(ctx) {
    CTX = ctx
    loadState(ctx)
    ctx.onDispose(() => {
      if (CTX === ctx) CTX = null
    })

    // Leaving or entering a session counts as reading it, for sessions core
    // does not track itself (core-tracked ones follow core's own unread).
    let prevFocus = focusedKeyNow()
    ctx.onDispose(
      host.state.focusedStoredSessionId.subscribe(() => {
        const next = focusedKeyNow()
        if (next === prevFocus) return
        const t = Date.now()
        const marks = [prevFocus, next].filter(Boolean).map(key => ({ key, lastActive: t }))
        if (marks.length) saveRead(markRowsRead($read.get(), marks, t))
        prevFocus = next
      })
    )

    ctx.register({
      id: PANE_LOCAL_ID,
      area: 'panes',
      title: 'Inbox',
      data: {
        placement: 'left',
        width: '300px',
        collapsible: true,
        hideOnly: true,
        // A tab in the Sessions zone, beside Chats. `enforce` re-homes it
        // there once per boot if the layout lost it.
        dock: { pane: 'sessions', pos: 'center', enforce: true }
      },
      render: () => jsx(InboxPane, {})
    })

    // Entry points.
    //   - Rail button (both shells): opens the Inbox as a full page. The redesign
    //     has no slot inside the Chats list itself, so the rail is the visible,
    //     always-there door.
    //   - Sessions-zone tab: in the redesigned shell the zone hides its tab
    //     strip while Chats is in front, so the tab is only visible once it is
    //     the active tab. The palette command and the keybind reveal it from
    //     anywhere; the keybind toggles.
    const reveal = () => host.revealPane(PANE_ID)
    const toggle = () => {
      if (host.paneVisibility(PANE_ID).get()) host.revealPane('sessions')
      else reveal()
    }

    ctx.registerMany([
      {
        id: 'page',
        area: ROUTES_AREA,
        title: 'Inbox',
        data: { path: ROUTE_PATH },
        render: () => jsx(InboxPane, { page: true })
      },
      {
        id: 'nav',
        area: SIDEBAR_NAV_AREA,
        // After the core destinations; a plugin button sits below the rail divider.
        order: 40,
        data: { path: ROUTE_PATH, label: 'Inbox (all agents)', codicon: 'inbox' }
      },
      {
        id: 'open',
        area: PALETTE_AREA,
        data: { id: `${ID}.open`, label: 'Open Inbox (all agents)', keywords: ['inbox', 'sessions', 'agents', 'all'], run: reveal }
      },
      {
        id: 'toggle',
        area: KEYBINDS_AREA,
        data: { id: `${ID}.toggle`, label: 'Toggle Inbox (all agents)', category: 'navigation', defaults: ['mod+shift+i'], run: toggle }
      }
    ])

    // Debounced refresh on gateway activity. Polling is the backstop.
    let timer = null
    let last = 0
    const bump = () => {
      if (timer) return
      const wait = Math.max(0, EVENT_DEBOUNCE_MS - (Date.now() - last))
      timer = ctx.setTimeout(() => {
        timer = null
        last = Date.now()
        $refresh.set($refresh.get() + 1)
      }, wait)
    }
    for (const type of REFRESH_EVENTS) ctx.onEvent(type, bump)
  }
}
