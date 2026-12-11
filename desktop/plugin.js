/**
 * Session Inbox - one flat list of sessions from every Hermes profile.
 *
 * A Hermes Desktop plugin (writes only pin, archive and new session). It lists every profile's sessions as one
 * list. What needs you sits on top ("Ready for you": needs you, done, due,
 * pinned); Working, Scheduled, Earlier and Archived are pinned to the bottom
 * of the panel. Two ways in:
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
 *   - host.requestProfile(route, 'subagent.roster')
 *                                               subagents and background
 *                                               processes still running
 * Local state (ctx.storage): read marks for sessions core does not track,
 * the open bottom group, the agent and folder filters, settled records, the
 * Scheduled ("Later") dates, and the folders added from the plus button.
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
import * as sdk from '@hermes/plugin-sdk'
import { useEffect, useMemo, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'session-inbox'
const PANE_LOCAL_ID = 'list'
const PANE_ID = `${ID}:${PANE_LOCAL_ID}`
const QUERY_KEY = [ID, 'sessions']

const LIST_LIMIT = 300 // per profile
const FOLDER_CHIPS = 8 // folder badges before the row is measured
// Agent pictures and folder badges share one grid: one column per agent (plus
// "All"), spread edge to edge, so each folder sits under an agent and neither
// row leaves a gap on the right. Cells shrink to fit a narrow sidebar.
const FILTER_MIN = 26 // smallest cell before the agents wrap to a second line
const FILTER_MAX = 38 // biggest cell; wider panels spread the cells apart
const FILTER_GAP = 2 // least space between cells
const FILTER_MIN_COLS = 6 // with few agents, still room for a useful folder line
const SCHEDULED_CAP = 300 // remembered Later dates
// Activity this long after a session was parked means you picked it up again:
// its Later date (and the Due tag) goes away. The margin absorbs end-of-turn writes.
const WORKED_GRACE_MS = 60_000
const TOAST_MS = 7_000
const SHELF_BATCH = 25
const SETTLED_CAP = 500 // remembered settled sessions
// A settled session must be gone from the backend list after this long; if it
// is still listed, it was un-archived elsewhere and we forget our record.
const SETTLE_GRACE_MS = 20_000
// Archived sessions read per profile to notice a reply in one archived from here.
const ARCHIVED_PEEK = 40
// A failed auto-unarchive is tried again after this long, not every refetch.
const REVIVE_RETRY_MS = 120_000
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
const REFRESH_MIN_SPIN_MS = 600 // the Refresh icon spins at least this long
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

// Top to bottom. 'ready' is the work area; the rest is the bottom block.
const SHELVES = [
  { id: 'ready', label: 'Ready for you' },
  { id: 'working', label: 'Working' },
  { id: 'scheduled', label: 'Scheduled' },
  { id: 'earlier', label: 'Earlier' },
  { id: 'settled', label: 'Archived' }
]
const DOCK_IDS = ['working', 'scheduled', 'earlier', 'settled']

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

/**
 * Work still running after the turn ended: `subagent.roster` rows
 * ({ session_id, subagents, background }) as a Map of stored id ->
 * { subagents, background }. Only ids with at least one running item.
 */
export function liveWorkMap(roster) {
  const m = new Map()
  for (const w of Array.isArray(roster) ? roster : []) {
    const id = typeof w?.session_id === 'string' ? w.session_id : ''
    if (!id) continue
    const subagents = Math.max(0, Number(w.subagents) || 0)
    const background = Math.max(0, Number(w.background) || 0)
    if (subagents + background === 0) continue
    const prev = m.get(id) || { subagents: 0, background: 0 }
    m.set(id, { subagents: prev.subagents + subagents, background: prev.background + background })
  }
  return m
}

/** A stored session's live work, also when the roster names an older segment of the same conversation. */
export function liveWorkFor(s, workById) {
  const out = { subagents: 0, background: 0 }
  if (!workById || !workById.size) return out
  const ids = new Set([s.id, s._lineage_root_id, ...(Array.isArray(s._lineage_ids) ? s._lineage_ids : [])].filter(Boolean))
  for (const id of ids) {
    const w = workById.get(id)
    if (!w) continue
    out.subagents += w.subagents
    out.background += w.background
  }
  return out
}

/** "3 subagents, 1 background" for the row; '' when nothing runs. */
export function liveWorkText({ subagents = 0, background = 0 } = {}) {
  const parts = []
  if (subagents > 0) parts.push(`${subagents} ${subagents === 1 ? 'subagent' : 'subagents'}`)
  if (background > 0) parts.push(`${background} background`)
  return parts.join(', ')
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
 * results: [{ ok, profile, route, sessions, live, work }] where live is the
 *          active_list rows and work the subagent.roster rows (either null
 *          when that call failed).
 * A session whose turn ended while its subagents or background processes
 * still run is "working", not done: the result is not in yet.
 */
export function buildRows(results, { read, focusedKey = null, pinOverrides = {}, scheduled = {}, nowMs = Date.now() } = {}) {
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
    const workById = liveWorkMap(r.work)
    for (const s of r.sessions || []) {
      if (!isListable(s)) continue
      const profile = s.profile || r.profile
      const key = rowKey(connectionId, profile, s.id)
      if (seen.has(key)) continue
      seen.add(key)
      let status = deriveStatus(s, liveById.get(s.id), nowMs)
      const work = liveWorkFor(s, workById)
      // The turn ended but its subagents or background jobs still run: not done yet.
      if (status === 'idle' && work.subagents + work.background > 0) status = 'working'
      if (status === 'idle' && key !== focusedKey && isUnread(s, key, read)) status = 'unread'
      // A Later date parks a quiet session. A running or waiting one always
      // shows as it is; a date that has passed makes the row "due". Work done
      // in the session after it was parked cancels the date.
      const lastActive = toMs(s.last_active || s.started_at)
      const rec = scheduled[key]
      const dueAt = rec && !workedSince(rec, lastActive) ? Number(rec.dueAt) || 0 : 0
      if (dueAt > nowMs && status !== 'needs' && status !== 'working') status = 'scheduled'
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
        lastActive,
        source: s.source || '',
        status,
        subagents: work.subagents,
        background: work.background,
        pinned,
        dueAt,
        due: dueAt > 0 && dueAt <= nowMs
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
    if (q) {
      const hay = [r.title, r.preview, r.agent, r.folder || ''].join('\n').toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
}

/**
 * Finished and waiting to be archived: unread, or finished after `doneSince`.
 * It stays "done" until you archive it; opening it does not move it.
 */
export function isDoneRow(r, doneSince = Infinity) {
  if (!r || r.settled) return false
  return r.status === 'unread' || (r.status === 'idle' && r.lastActive > doneSince)
}

/**
 * Which small icon a row wears in front of its title; null = none.
 * Done is 'done' (filled check) while new, 'opened' (hollow check) once read.
 * A pinned row shows the orange pin instead of either check.
 */
export function rowIconKind(r, doneSince = Infinity) {
  if (!r || r.settled) return null
  if (r.status === 'needs') return 'needs'
  if (r.status === 'working') return 'working'
  if (r.status === 'scheduled') return 'scheduled'
  if (r.due) return 'due'
  // Pinned beats the done check: you pinned it to keep working on it.
  if (r.pinned) return 'pinned'
  if (isDoneRow(r, doneSince)) return r.status === 'unread' ? 'done' : 'opened'
  return null
}

/**
 * One shelf per group, in SHELVES order. Empty shelves are dropped.
 *   ready     - what needs you: waiting for an answer, due (its Later date
 *               came), done (see isDoneRow), pinned. Pinned first, then due,
 *               then needs you, then the rest by recency.
 *   working   - a turn is running (live status)
 *   scheduled - parked until a Later date in the future, soonest first
 *   earlier   - older idle sessions, not yet archived
 *   settled   - sessions you archived from here (`settled` rows come from
 *               plugin storage, the backend list no longer returns them)
 */
export function groupShelves(rows, { doneSince = Infinity, settled = [] } = {}) {
  const by = { ready: [], working: [], scheduled: [], earlier: [], settled }
  for (const r of rows) {
    if (r.status === 'working') by.working.push(r)
    else if (r.status === 'scheduled') by.scheduled.push(r)
    else if (r.status === 'needs' || r.due || r.pinned || isDoneRow(r, doneSince)) by.ready.push(r)
    else by.earlier.push(r)
  }
  const rank = r => (r.pinned ? 0 : r.due ? 1 : r.status === 'needs' ? 2 : 3)
  by.ready = by.ready.map((r, i) => [r, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(e => e[0])
  by.scheduled = [...by.scheduled].sort((a, b) => a.dueAt - b.dueAt)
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

/**
 * Sessions archived from here that you worked in again: activity more than
 * `graceMs` after the archive. Hermes keeps a manual archive archived even
 * when you reply, so the plugin brings these back itself.
 * results: fetchAll() output; each `archived` is that profile's recently
 * active archived rows (or null). Returns the matching settled records.
 */
export function revivedSettled(map, results, graceMs = WORKED_GRACE_MS) {
  const out = []
  for (const r of results || []) {
    if (!r || !r.ok || !Array.isArray(r.archived)) continue
    const connectionId = r.route?.connectionId || 'local'
    for (const s of r.archived) {
      if (!s || !s.id) continue
      const rec = map[rowKey(connectionId, s.profile || r.profile, s.id)]
      if (!rec || !Number.isFinite(rec.settledAt)) continue
      if (toMs(s.last_active || s.started_at) > rec.settledAt + graceMs) out.push(rec)
    }
  }
  return out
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

// ---- Scheduled records (plugin storage) ------------------------------------
// "Later" parks a session until a date. The session itself is untouched in
// Hermes (same chat); only this plugin remembers the date: { [rowKey]: record }.

export function scheduledRecord(row, dueAt, nowMs) {
  return {
    key: row.key,
    id: row.id,
    profile: row.profile,
    connectionId: row.connectionId || 'local',
    agent: row.agent,
    folder: row.folder || '',
    title: row.title,
    dueAt,
    setAt: nowMs
  }
}

export function addScheduled(map, row, dueAt, nowMs, cap = SCHEDULED_CAP) {
  if (!row || !Number.isFinite(dueAt) || dueAt <= 0) return map
  const next = { ...map, [row.key]: scheduledRecord(row, dueAt, nowMs) }
  const all = Object.values(next).sort((a, b) => b.setAt - a.setAt)
  if (all.length <= cap) return next
  return Object.fromEntries(all.slice(0, cap).map(r => [r.key, r]))
}

export function removeScheduled(map, keys) {
  const drop = new Set(keys)
  const next = {}
  for (const [k, v] of Object.entries(map)) if (!drop.has(k)) next[k] = v
  return next
}

/**
 * Was the session worked on after it was parked? Then its Later date is spent.
 * A record without `setAt` (never written by this plugin) is left alone.
 */
export function workedSince(rec, lastActiveMs, graceMs = WORKED_GRACE_MS) {
  const setAt = Number(rec?.setAt) || 0
  return setAt > 0 && Number(lastActiveMs) > setAt + graceMs
}

/** Keys of Later dates that work in the session has used up. */
export function spentScheduled(map, rows, graceMs = WORKED_GRACE_MS) {
  const out = []
  for (const r of rows || []) {
    const rec = map[r.key]
    if (rec && workedSince(rec, r.lastActive, graceMs)) out.push(r.key)
  }
  return out
}

/** Parse stored records; drops junk. Returns a plain map. */
export function parseScheduled(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw)) {
    if (v && typeof v === 'object' && Number(v.dueAt) > 0) out[k] = { ...v, dueAt: Number(v.dueAt) }
  }
  return out
}

/**
 * The quick choices of the Later sheet, in local time: [{ id, label, at }].
 * "Later today" is 18:00 and only offered before 17:00; "This weekend" is
 * Saturday 09:00 (not offered on a weekend); "Next week" is Monday 09:00;
 * "In a month" keeps the day number (clamped to the shorter month).
 * Two choices that land on the same moment are listed once.
 */
export function scheduleOptions(nowMs) {
  const n = new Date(nowMs)
  const at = (days, hour = 9) => new Date(n.getFullYear(), n.getMonth(), n.getDate() + days, hour, 0, 0, 0).getTime()
  const dow = n.getDay() // 0 = Sunday
  const opts = []
  if (n.getHours() < 17) opts.push({ id: 'later', label: 'Later today', at: at(0, 18) })
  opts.push({ id: 'tomorrow', label: 'Tomorrow', at: at(1) })
  if (dow !== 0 && dow !== 6) opts.push({ id: 'weekend', label: 'This weekend', at: at(6 - dow) })
  opts.push({ id: 'week', label: 'Next week', at: at(((8 - dow) % 7) || 7) })
  const y = n.getFullYear()
  const m = n.getMonth() + 1
  const last = new Date(y, m + 1, 0).getDate()
  opts.push({ id: 'month', label: 'In a month', at: new Date(y, m, Math.min(n.getDate(), last), 9, 0, 0, 0).getTime() })
  const seen = new Set()
  return opts.filter(o => (seen.has(o.at) ? false : (seen.add(o.at), true)))
}

/** "2026-12-14T09:00" (a datetime-local value, local time) -> ms; 0 when empty, invalid or not in the future. */
export function parseWhen(value, nowMs) {
  const t = new Date(String(value || '')).getTime()
  return Number.isFinite(t) && t > nowMs ? t : 0
}

/** ms -> "2026-12-14T09:00" for a datetime-local input (local time). */
export function toLocalInput(ms) {
  const d = new Date(ms)
  const z = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}T${z(d.getHours())}:${z(d.getMinutes())}`
}

/** "Today, 18:00", "Tomorrow, 09:00", "Mon 14 Dec, 09:00" (year added when it is not this year). */
export function formatWhen(ms, nowMs) {
  const d = new Date(ms)
  const n = new Date(nowMs)
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const diff = Math.round((day(d) - day(n)) / 86_400_000)
  if (diff === 0) return `Today, ${time}`
  if (diff === 1) return `Tomorrow, ${time}`
  const date = d.toLocaleDateString([], {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    ...(d.getFullYear() !== n.getFullYear() ? { year: 'numeric' } : {})
  })
  return `${date}, ${time}`
}

// ---- Folder badges -----------------------------------------------------------

/** Two letters for a folder badge: "hermes-session-inbox" -> "HS", "Recipes" -> "RE". */
export function folderInitials(name) {
  const words = String(name || '').split(/[^A-Za-z0-9]+/).filter(Boolean)
  if (!words.length) return '?'
  if (words.length > 1) return (words[0][0] + words[1][0]).toUpperCase()
  return words[0].slice(0, 2).toUpperCase()
}

/** A stable hue (0-359) per folder name, so a folder keeps its colour. */
export function folderHue(name) {
  let h = 5381
  for (const ch of String(name || '')) h = (Math.imul(h, 33) + ch.codePointAt(0)) >>> 0
  return h % 360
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

/**
 * The filter grid for a row this wide holding `items` agent cells ("All" +
 * agents): one column each (at least FILTER_MIN_COLS), cells as big as fit up
 * to FILTER_MAX. Only when even FILTER_MIN cells do not fit do columns drop.
 */
export function filterLayout(width, items, { min = FILTER_MIN, max = FILTER_MAX, gap = FILTER_GAP, minCols = FILTER_MIN_COLS } = {}) {
  const want = Math.max(items, minCols)
  if (!(width > 0)) return { cols: want, size: 32 }
  const fit = Math.max(1, Math.floor((width + gap) / (min + gap)))
  const cols = Math.min(want, fit)
  const size = Math.max(min, Math.min(max, Math.floor((width - (cols - 1) * gap) / cols)))
  return { cols, size }
}

/**
 * The folder badges for one line: as many as fit, and the last cell becomes
 * "+N" when some are left. Open (expanded) shows them all with "Fewer".
 */
export function folderSlots(ordered, cols, expanded = false) {
  const fit = cols > 0 ? cols : FOLDER_CHIPS + 1
  if (ordered.length <= fit) return { shown: ordered, hidden: 0, toggle: null }
  if (expanded) return { shown: ordered, hidden: 0, toggle: 'fewer' }
  const keep = Math.max(0, fit - 1)
  return { shown: ordered.slice(0, keep), hidden: ordered.length - keep, toggle: 'more' }
}

export const _internals = {
  filterLayout,
  folderSlots,
  agentName,
  buildRows,
  deriveStatus,
  filterRows,
  freshReadState,
  addSettled,
  addScheduled,
  removeScheduled,
  parseScheduled,
  scheduledRecord,
  scheduleOptions,
  workedSince,
  spentScheduled,
  parseWhen,
  toLocalInput,
  formatWhen,
  folderInitials,
  folderHue,
  isAgentFolder,
  iconSearchPaths,
  pickIconFile,
  iconFresh,
  trimIcons,
  parseIcons,
  resolveFolderIcon,
  isDoneRow,
  rowIconKind,
  canSettle,
  groupShelves,
  isListable,
  isRunningElsewhere,
  liveWorkMap,
  liveWorkFor,
  liveWorkText,
  fetchAll,
  isUnread,
  markRowsRead,
  parseReadState,
  pruneReadState,
  pruneSettled,
  revivedSettled,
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
  // Subagents and background processes that outlive the turn (older backends
  // lack the method: no rows, same as before).
  const workP = withTimeout(host.requestProfile(route, 'subagent.roster', { profile }, LIVE_TIMEOUT_MS), LIVE_TIMEOUT_MS + 1000, 'roster')
    .then(res => (Array.isArray(res?.sessions) ? res.sessions : null))
    .catch(() => null)
  const [list, live, work, archived] = await Promise.all([listP, liveP, workP, recentArchived(route)])
  return { ok: true, profile: route.profile, route, sessions: list?.sessions || [], live, work, archived }
}

/**
 * The most recently active archived sessions of one profile, or null. Only
 * used to notice a reply in a session archived from here (see revivedSettled).
 * The SDK list leaves archived rows out, so this goes through the REST door.
 */
async function recentArchived(route) {
  const api = restDoor()
  if (!api) return null
  const profile = route.targetProfile || route.profile
  const query = new URLSearchParams({ limit: String(ARCHIVED_PEEK), offset: '0', min_messages: '1', archived: 'only', order: 'recent', profile })
  try {
    const res = await withTimeout(
      api({
        ...(route.connectionId ? { connectionId: route.connectionId } : {}),
        ...(route.mode === 'remote' ? { passive: true } : {}),
        path: `/api/profiles/sessions?${query.toString()}`,
        timeoutMs: LIST_TIMEOUT_MS
      }),
      LIST_TIMEOUT_MS + 1000,
      'archived'
    )
    return Array.isArray(res?.sessions) ? res.sessions.filter(s => s && s.archived) : null
  } catch {
    return null
  }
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

// ---- Folder icons -------------------------------------------------------------
// A project can carry its own picture: a file named folder-icon.png (or .svg,
// .webp, .jpg, .jpeg, .gif) in the project folder. The plugin reads it through
// the same REST door as the folder browser and shows it instead of the
// coloured letters. No file: the letters stay. Agent folders never get one.

const ICON_EXT = ['png', 'svg', 'webp', 'jpg', 'jpeg', 'gif']
const ICON_LEVELS_UP = 2 // also look in the parent folders: a worktree or a sub-repo shows its project's icon
const ICON_PX = 96 // pictures are shrunk to this before they are kept
const ICON_MAX_CHARS = 160_000 // an SVG or an unshrinkable picture bigger than this is not used
const ICON_TTL_MS = 10 * 60_000 // look again for a change after this long
const ICON_CACHE_CAP = 120

/** Agent folders (<anything>/Hermes/Agents/<name>) never show a picture, only the coloured letters. */
export function isAgentFolder(path) {
  return /[\\/]Hermes[\\/]Agents([\\/]|$)/.test(String(path || ''))
}

/** Folders that may hold the icon, nearest first: the folder, then up to ICON_LEVELS_UP parents. */
export function iconSearchPaths(path) {
  const p = normPath(path)
  if (!p || isAgentFolder(p) || isInternalFolder(p)) return []
  const out = [p]
  let cur = p
  for (let i = 0; i < ICON_LEVELS_UP; i += 1) {
    const up = parentFolder(cur)
    // stop at the Projects container, the home folder and the root
    if (!up || up === cur || up === '/' || /^\/(Users|home)\/[^/]+$/.test(up) || /^[A-Za-z]:[\\/]?$/.test(up)) break
    if (/^projects$/i.test(folderName(up))) break
    out.push(up)
    cur = up
  }
  return out
}

/**
 * The icon file among a folder listing ([{ name, isDirectory }]): "folder-icon",
 * "Folder_Icon", "foldericon" and "folder icon" all count; png first, then
 * svg, webp, jpg, jpeg, gif. Returns the file name or ''.
 */
export function pickIconFile(entries) {
  const found = {}
  for (const e of entries || []) {
    if (!e || e.isDirectory || typeof e.name !== 'string') continue
    const dot = e.name.lastIndexOf('.')
    if (dot <= 0) continue
    const base = e.name.slice(0, dot).toLowerCase().replace(/[-_.\s]+/g, '')
    const ext = e.name.slice(dot + 1).toLowerCase()
    if (base === 'foldericon' && ICON_EXT.includes(ext) && !found[ext]) found[ext] = e.name
  }
  const ext = ICON_EXT.find(x => found[x])
  return ext ? found[ext] : ''
}

/** Is a cached icon answer still fresh? entry: { url, at } */
export function iconFresh(entry, nowMs) {
  return Boolean(entry) && nowMs - (entry.at || 0) < ICON_TTL_MS
}

/** Keep the newest ICON_CACHE_CAP entries. Returns a plain map. */
export function trimIcons(map, cap = ICON_CACHE_CAP) {
  const all = Object.entries(map || {})
  if (all.length <= cap) return { ...map }
  return Object.fromEntries(all.sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, cap))
}

/** Stored cache -> a clean map: only { url: string, at: number } entries. */
export function parseIcons(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw)) {
    if (v && typeof v === 'object' && typeof v.url === 'string' && v.url.length <= ICON_MAX_CHARS) out[k] = { url: v.url, at: Number(v.at) || 0 }
  }
  return out
}

/** Shrink a raster data URL to ICON_PX with a canvas; SVG and failures return the input. */
async function shrinkImage(dataUrl) {
  if (typeof document === 'undefined' || typeof Image === 'undefined' || /^data:image\/svg/i.test(dataUrl)) return dataUrl
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('image'))
      el.src = dataUrl
    })
    const w = img.naturalWidth || img.width
    const h = img.naturalHeight || img.height
    if (!w || !h) return dataUrl
    const k = Math.min(1, ICON_PX / Math.max(w, h))
    const c = document.createElement('canvas')
    c.width = Math.max(1, Math.round(w * k))
    c.height = Math.max(1, Math.round(h * k))
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height)
    return c.toDataURL('image/png')
  } catch {
    return dataUrl
  }
}

/**
 * Find the picture for a project folder through the REST door.
 * Returns a data URL, or '' when there is none (or anything fails). Never throws.
 * `api` is the door (tests pass a fake one).
 */
export async function resolveFolderIcon(route, path, api = restDoor()) {
  if (!api) return ''
  const profile = route?.targetProfile || route?.profile
  const scope = route?.connectionId ? { connectionId: route.connectionId } : {}
  const q = p => `path=${encodeURIComponent(p)}${profile ? `&profile=${encodeURIComponent(profile)}` : ''}`
  for (const dir of iconSearchPaths(path)) {
    try {
      const listing = await api({ ...scope, path: `/api/fs/list?${q(dir)}`, timeoutMs: 15_000 })
      if (listing?.error) continue
      const name = pickIconFile(listing?.entries)
      if (!name) continue
      const file = await api({ ...scope, path: `/api/fs/read-data-url?${q(`${dir.replace(/[\\/]+$/, '')}/${name}`)}`, timeoutMs: 20_000 })
      const url = typeof file?.dataUrl === 'string' ? file.dataUrl : ''
      if (!/^data:image\//i.test(url)) continue
      const small = await shrinkImage(url)
      if (small.length <= ICON_MAX_CHARS) return small
    } catch {
      /* try the next folder up */
    }
  }
  return ''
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
const $prefs = atom({ dockOpen: null, agents: [], folders: [] })
const $folders = atom({}) // { [path]: { path, addedAt, usedAt?, lastAgent? } } folders added or used from here
const $settled = atom({}) // { [rowKey]: record } sessions settled (archived) from here
// rowKey -> when an auto-unarchive (you replied in an archived session) was last tried
const REVIVE_TRIED = new Map()
const $scheduled = atom({}) // { [rowKey]: record } sessions parked with a Later date
const $icons = atom({}) // { [folderPath]: { url, at } } folder pictures; url '' = none found
const $doneSince = atom(0) // finished after this moment = Done until settled

function loadState(ctx) {
  const now = Date.now()
  const rawRead = ctx.storage.get('read', null)
  const read = rawRead == null ? freshReadState(now) : parseReadState(rawRead, now)
  if (rawRead == null) ctx.storage.set('read', read)
  $read.set(read)
  const p = ctx.storage.get('prefs', null) || {}
  $prefs.set({
    dockOpen: DOCK_IDS.includes(p.dockOpen) ? p.dockOpen : null,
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
  $scheduled.set(parseScheduled(ctx.storage.get('scheduled', null)))
  $icons.set(parseIcons(ctx.storage.get('icons', null)))
}

function saveIcons(next) {
  const kept = trimIcons(next)
  $icons.set(kept)
  CTX?.storage.set('icons', kept)
}

let iconsBusy = false

/**
 * Look up the picture of each folder that has no fresh answer. `jobs`:
 * [{ path, route }]. One pass at a time; a few folders in parallel.
 */
async function ensureIcons(jobs, nowMs = Date.now()) {
  if (iconsBusy) return
  const have = $icons.get()
  const todo = jobs.filter(j => iconSearchPaths(j.path).length && !iconFresh(have[j.path], nowMs))
  if (!todo.length) return
  iconsBusy = true
  try {
    const found = {}
    const queue = [...todo]
    const worker = async () => {
      while (queue.length) {
        const j = queue.shift()
        found[j.path] = { url: await resolveFolderIcon(j.route, j.path), at: Date.now() }
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker))
    saveIcons({ ...$icons.get(), ...found })
  } finally {
    iconsBusy = false
  }
}

function saveScheduled(next) {
  $scheduled.set(next)
  CTX?.storage.set('scheduled', next)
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
  const next = { ...$prefs.get(), ...patch }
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

// The agent's own picture (the circular artwork Hermes draws everywhere).
// Older desktops without it get a coloured initial instead.
const AgentOrb = typeof sdk !== 'undefined' && 'AgentOrb' in sdk ? sdk.AgentOrb : null

const TONE = {
  needs: 'var(--ui-orange, var(--ui-warning, #f59e0b))',
  done: 'var(--ui-success, #22c55e)',
  due: 'var(--ui-danger, #f87171)',
  working: 'var(--ui-accent, #60a5fa)',
  scheduled: 'var(--ui-text-tertiary, #8b8b8b)'
}

const STATUS_ICON = {
  needs: { icon: 'question', label: 'Needs you' },
  working: { icon: 'sync', label: 'Working', spin: true },
  scheduled: { icon: 'clock', label: 'Scheduled' },
  due: { icon: 'bell', label: 'Due' },
  done: { icon: 'check', label: 'Done, new' },
  opened: { icon: 'check', label: 'Done, opened' },
  pinned: { icon: 'pinned', label: 'Pinned' }
}

/** The small status icon in front of a title: a round badge, or a bare pin. */
function StatusIcon({ kind }) {
  const d = STATUS_ICON[kind]
  if (!d) return null
  const box = { width: 18, height: 18, display: 'grid', placeItems: 'center', flex: 'none' }
  if (kind === 'pinned') {
    return jsx('span', {
      role: 'img',
      'aria-label': d.label,
      title: d.label,
      style: { ...box, color: TONE.needs },
      children: jsx(Codicon, { name: d.icon, size: 14 })
    })
  }
  if (kind === 'opened') {
    // Same check, hollow: green ring and green tick on no fill.
    return jsx('span', {
      role: 'img',
      'aria-label': d.label,
      title: d.label,
      style: { ...box, boxSizing: 'border-box', borderRadius: 9, color: TONE.done, border: `1.5px solid ${TONE.done}` },
      children: jsx(Codicon, { name: d.icon, size: 11 })
    })
  }
  return jsx('span', {
    role: 'img',
    'aria-label': d.label,
    title: d.label,
    style: { ...box, borderRadius: 9, color: '#fff', background: TONE[kind] },
    children: jsx(Codicon, { name: d.icon, size: 11, spinning: d.spin === true })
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
      borderRadius: '50%',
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

/** An agent as a round picture. The name is the tooltip, not text. */
function AgentPic({ profile, agent, connectionId, size = 18 }) {
  return jsx('span', {
    role: 'img',
    'aria-label': agent,
    title: agent,
    style: { display: 'inline-grid', width: size, height: size, flex: 'none' },
    children: AgentOrb
      ? jsx(AgentOrb, { profile, connectionId, size })
      : jsx(AgentChip, { profile, agent, size })
  })
}

/** A folder: its own picture when the project has folder-icon.png, else a two-letter coloured square. */
function FolderMark({ name, path, size = 18 }) {
  const icons = useValue($icons)
  const url = path ? icons[path]?.url : ''
  const radius = size > 24 ? 8 : 5
  if (url) {
    return jsx('img', {
      src: url,
      alt: '',
      'aria-hidden': true,
      draggable: false,
      'data-session-inbox-folder-icon': true,
      style: { width: size, height: size, borderRadius: radius, flex: 'none', objectFit: 'cover', background: 'var(--ui-control-hover-background)' }
    })
  }
  const h = folderHue(name)
  return jsx('span', {
    'aria-hidden': true,
    style: {
      width: size,
      height: size,
      borderRadius: radius,
      display: 'grid',
      placeItems: 'center',
      fontSize: size > 24 ? 11 : 9,
      fontWeight: 700,
      flex: 'none',
      color: `hsl(${h} 70% 60%)`,
      background: `hsl(${h} 70% 60% / 0.2)`
    },
    children: folderInitials(name)
  })
}

function IconButton({ icon, label, onClick, active, busy = false, size = 34 }) {
  const [hover, setHover] = useState(false)
  return jsx('button', {
    type: 'button',
    'aria-label': label,
    'aria-busy': busy || undefined,
    title: label,
    onClick,
    onMouseEnter: () => setHover(true),
    onMouseLeave: () => setHover(false),
    style: {
      width: size,
      height: size,
      flex: 'none',
      borderRadius: 9,
      display: 'grid',
      placeItems: 'center',
      border: 'none',
      cursor: 'pointer',
      color: active || hover || busy ? 'var(--ui-text-primary)' : 'var(--ui-text-secondary)',
      background: active || busy ? 'var(--ui-control-active-background)' : hover ? 'var(--ui-control-hover-background)' : 'transparent'
    },
    children: jsx(Codicon, { name: icon, size: 16, spinning: busy })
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

const PILL = {
  sm: { minHeight: 28, padding: '0 11px', fontSize: 12, radius: 14, icon: 13 },
  md: { minHeight: 32, padding: '0 12px', fontSize: 12.5, radius: 16, icon: 14 },
  lg: { minHeight: 38, padding: '0 14px', fontSize: 13, radius: 19, icon: 15 },
  // a clicked row's buttons: icon over label, they share the row's width
  tile: { minHeight: 46, padding: '5px 4px', fontSize: 12, radius: 12, icon: 15 }
}

/**
 * A labelled action button. `size` lg is finger-sized; tile stacks the icon
 * over the label and fills its grid cell. `span` centres it on a line of its own.
 */
function Pill({ icon, label, onClick, active, size = 'sm', span = false }) {
  const [hover, setHover] = useState(false)
  const z = PILL[size] || PILL.sm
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
      gap: size === 'tile' ? 3 : 6,
      ...(size === 'tile' ? { flexDirection: 'column', justifyContent: 'center', minWidth: 0, whiteSpace: 'nowrap' } : {}),
      ...(span ? { justifyContent: 'center' } : {}),
      minHeight: z.minHeight,
      padding: z.padding,
      borderRadius: z.radius,
      fontSize: z.fontSize,
      cursor: 'pointer',
      touchAction: 'manipulation',
      color: active ? 'var(--ui-text-primary)' : 'var(--ui-text-secondary)',
      background: active || hover ? 'var(--ui-control-active-background)' : 'transparent',
      border: `1px solid ${active ? 'var(--ui-stroke-primary)' : 'var(--ui-stroke-tertiary)'}`
    },
    children: [jsx(Codicon, { name: icon, size: z.icon }), label]
  })
}

/** A small square button on a hovered row. It replaces the age; it never overlaps the title. */
function HoverButton({ icon, label, onClick }) {
  const [hover, setHover] = useState(false)
  return jsx('button', {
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
      width: 26,
      height: 26,
      flex: 'none',
      borderRadius: 7,
      display: 'grid',
      placeItems: 'center',
      border: 'none',
      cursor: 'pointer',
      color: 'var(--ui-text-primary)',
      background: hover ? 'var(--ui-control-active-background)' : 'var(--ui-control-hover-background)'
    },
    children: jsx(Codicon, { name: icon, size: 14 })
  })
}

function Row({ row, now, doneSince, focused, selected, dim, canSettleRow, onOpen, onPin, onSettle, onUnsettle, onLater, onWake, onClearDate }) {
  const [hover, setHover] = useState(false)
  const settledRow = row.settled === true
  const parked = row.status === 'scheduled'
  const dated = !settledRow && (parked || row.due) // carries a Later date you can clear
  const age = settledRow ? row.settledAt : row.lastActive
  const canLater = !settledRow && row.status !== 'needs' && row.status !== 'working'
  const showHover = hover && !selected && !settledRow && (canLater || canSettleRow)
  const dateText = row.dueAt && (parked || row.due) ? formatWhen(row.dueAt, now) : ''
  const workText = !settledRow && row.status === 'working' ? liveWorkText(row) : ''
  const sub = { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }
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
      padding: '7px 12px 8px',
      cursor: 'pointer',
      opacity: dim && !selected ? 0.66 : 1,
      background:
        focused || selected
          ? 'var(--ui-row-active-background, var(--ui-control-active-background))'
          : hover
            ? 'var(--ui-row-hover-background, var(--ui-control-hover-background))'
            : 'transparent'
    },
    children: [
      // Line 1: status icon, then the whole width for the title. The age
      // gives way to two small buttons on hover; nothing floats over the title.
      jsxs('div', {
        style: { ...sub, gap: 8, minHeight: 26, fontSize: 14, color: 'var(--ui-text-primary)' },
        children: [
          jsx(StatusIcon, { kind: rowIconKind(row, doneSince) }),
          jsx('span', {
            title: row.title,
            style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 500 },
            children: row.title
          }),
          showHover
            ? jsxs('span', {
                'data-session-inbox-hover': true,
                style: { display: 'inline-flex', gap: 4, flex: 'none' },
                children: [
                  canLater ? jsx(HoverButton, { icon: 'clock', label: 'Later', onClick: () => onLater(row) }, 'later') : null,
                  canSettleRow ? jsx(HoverButton, { icon: 'archive', label: 'Archive', onClick: () => onSettle([row]) }, 'archive') : null
                ]
              })
            : parked
              ? null
              : jsx('span', { style: { flex: 'none', fontSize: 12, color: 'var(--ui-text-tertiary)' }, children: shortAge(age, now) })
        ]
      }),
      // Line 2: when (scheduled or due), the folder, and the agent's picture on the right.
      jsxs('div', {
        style: { ...sub, gap: 8, marginTop: 4, fontSize: 12, color: 'var(--ui-text-tertiary)' },
        children: [
          dateText
            ? jsxs('span', {
                style: { display: 'inline-flex', alignItems: 'center', gap: 4, flex: 'none', color: row.due ? TONE.due : 'var(--ui-text-secondary)' },
                children: [jsx(Codicon, { name: row.due ? 'bell' : 'clock', size: 12 }), row.due ? `Due ${dateText}` : dateText]
              })
            : null,
          row.folder
            ? jsxs('span', {
                title: folderDisplay(row.folder),
                style: { ...sub, flex: '0 1 auto', whiteSpace: 'nowrap' },
                children: [
                  jsx(FolderMark, { name: folderName(row.folder), path: row.folder }),
                  jsx('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' }, children: folderName(row.folder) })
                ]
              })
            : null,
          // Why a row whose turn ended is still Working.
          workText
            ? jsx('span', {
                'data-session-inbox-live-work': true,
                title: workText,
                style: { flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: TONE.working },
                children: workText
              })
            : null,
          jsx('span', {
            style: { marginLeft: 'auto', flex: 'none', display: 'inline-flex' },
            children: jsx(AgentPic, { profile: row.profile, agent: row.agent, connectionId: row.connectionId, size: 18 })
          })
        ]
      }),
      // The clicked row shows finger-sized, labelled buttons (works without hover).
      selected
        ? jsxs('div', {
            'data-session-inbox-actions': true,
            // The buttons share the row's width: one line, no gap at the end,
            // even in the narrowest sidebar. "Back to me now" gets its own line.
            style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 9 },
            children: settledRow
              ? [jsx(Pill, { size: 'lg', span: true, icon: 'discard', label: 'Unarchive', onClick: () => onUnsettle(row) }, 'unarchive')]
              : [
                  parked ? jsx(Pill, { size: 'lg', span: true, icon: 'bell', label: 'Back to me now', active: true, onClick: () => onWake(row) }, 'wake') : null,
                  row.due ? jsx(Pill, { size: 'lg', span: true, icon: 'bell-slash', label: 'Clear reminder', active: true, onClick: () => onClearDate(row) }, 'clear') : null,
                  jsxs(
                    'div',
                    {
                      style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(56px, 1fr))', gap: 6 },
                      children: [
                        canSettleRow ? jsx(Pill, { size: 'tile', icon: 'archive', label: 'Archive', active: true, onClick: () => onSettle([row]) }, 'archive') : null,
                        canLater ? jsx(Pill, { size: 'tile', icon: 'clock', label: parked ? 'Move' : 'Later', onClick: () => onLater(row) }, 'later') : null,
                        jsx(
                          Pill,
                          { size: 'tile', icon: row.pinned ? 'pinned' : 'pin', label: row.pinned ? 'Unpin' : 'Pin', active: row.pinned, onClick: () => onPin(row) },
                          'pin'
                        )
                      ]
                    },
                    'tiles'
                  )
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
              parked ? jsx(ContextMenuItem, { onSelect: () => onWake(row), children: 'Back to me now' }, 'wake') : null,
              dated ? jsx(ContextMenuItem, { onSelect: () => onClearDate(row), children: 'Clear reminder' }, 'clear') : null,
              canLater ? jsx(ContextMenuItem, { onSelect: () => onLater(row), children: parked ? 'Move…' : 'Later…' }, 'later') : null,
              jsx(ContextMenuItem, { onSelect: () => onPin(row), children: row.pinned ? 'Unpin' : 'Pin' }, 'pin')
            ]
      })
    ]
  })
}

/** One line of the bottom block: a folding header with a count and, when useful, a hint or a button. */
function DockHeader({ label, count, open, onToggle, hint, action, first }) {
  return jsxs('div', {
    role: 'button',
    tabIndex: 0,
    'aria-expanded': open,
    onClick: onToggle,
    onKeyDown: e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        onToggle()
      }
    },
    style: {
      display: 'flex',
      alignItems: 'center',
      gap: 8,
      minHeight: 40,
      padding: '0 12px 0 12px',
      fontSize: 13,
      color: 'var(--ui-text-secondary)',
      cursor: 'pointer',
      userSelect: 'none',
      borderTop: first ? 'none' : '1px solid var(--ui-stroke-tertiary)'
    },
    children: [
      jsx(Codicon, { name: open ? 'chevron-down' : 'chevron-right', size: 13 }),
      jsx('span', { children: label }),
      jsx('span', { style: { color: 'var(--ui-text-tertiary)' }, children: count }),
      action
        ? jsx('span', {
            style: { marginLeft: 'auto', display: 'inline-flex' },
            children: jsx(Pill, { size: 'md', icon: 'archive', label: action.label, onClick: action.onClick })
          })
        : hint
          ? jsx('span', { style: { marginLeft: 'auto', fontSize: 12, color: 'var(--ui-text-tertiary)' }, children: hint })
          : null
    ]
  })
}

/** An agent filter: its round picture, with a small number for what waits on you. */
function AgentFilter({ agent, profile, on, count, onClick, size = FILTER_MAX }) {
  return jsxs('button', {
    type: 'button',
    title: agent,
    'aria-label': agent,
    'aria-pressed': on,
    onClick,
    style: {
      position: 'relative',
      width: size,
      height: size,
      flex: 'none',
      padding: 0,
      borderRadius: '50%',
      display: 'grid',
      placeItems: 'center',
      cursor: 'pointer',
      background: 'transparent',
      border: `2px solid ${on ? 'var(--ui-text-primary)' : 'transparent'}`,
      opacity: on ? 1 : 0.88
    },
    children: [
      jsx(AgentPic, { profile, agent, size: size - 6 }),
      count > 0
        ? jsx('span', {
            'aria-label': `${count} waiting`,
            style: {
              position: 'absolute',
              top: -3,
              right: -3,
              minWidth: 15,
              height: 15,
              padding: '0 3px',
              boxSizing: 'border-box',
              borderRadius: 8,
              fontSize: 10,
              fontWeight: 700,
              display: 'grid',
              placeItems: 'center',
              color: '#111',
              background: TONE.needs
            },
            children: count
          })
        : null
    ]
  })
}

/** A folder filter: a coloured two-letter square. */
function FolderFilter({ folder, on, onClick, size = FILTER_MAX }) {
  return jsx('button', {
    type: 'button',
    title: folderDisplay(folder.path),
    'aria-label': folder.name,
    'aria-pressed': on,
    onClick,
    style: {
      width: size,
      height: size,
      flex: 'none',
      padding: 0,
      borderRadius: size > 30 ? 10 : 8,
      cursor: 'pointer',
      background: 'transparent',
      display: 'grid',
      placeItems: 'center',
      border: `2px solid ${on ? 'var(--ui-text-primary)' : 'transparent'}`
    },
    children: jsx(FolderMark, { name: folder.name, path: folder.path, size: size - 6 })
  })
}

/** The shared grid of the agent and folder rows (see filterLayout): first cell flush left, last flush right. */
const filterGrid = ({ cols, size }) => ({
  display: 'grid',
  gridTemplateColumns: `repeat(${cols}, ${size}px)`,
  justifyContent: 'space-between',
  justifyItems: 'center',
  alignItems: 'center',
  columnGap: FILTER_GAP,
  rowGap: 6
})

/**
 * A plain text button in the filter rows ("All", "+3", "Fewer", "Clear").
 * `cells` fits it to the filter grid: 1 = one round cell of `size`, 2 = two cells wide.
 */
function TextButton({ label, onClick, on, title, cells, size = FILTER_MAX }) {
  return jsx('button', {
    type: 'button',
    title,
    onClick,
    'aria-pressed': on === undefined ? undefined : on,
    style: {
      minHeight: cells ? size : 34,
      ...(cells === 1 ? { width: size, padding: 0 } : { padding: cells ? '0 6px' : '0 12px' }),
      ...(cells === 2 ? { gridColumn: 'span 2', justifySelf: 'stretch' } : {}),
      flex: 'none',
      borderRadius: cells ? size / 2 : 17,
      fontSize: cells && size < 32 ? 11.5 : 12.5,
      whiteSpace: 'nowrap',
      cursor: 'pointer',
      color: on ? 'var(--ui-text-primary)' : 'var(--ui-text-secondary)',
      background: on ? 'var(--ui-control-active-background)' : 'var(--ui-control-hover-background)',
      border: 'none'
    },
    children: label
  })
}

/** A big, tappable line in the Later sheet. */
function SheetOption({ label, hint, icon, onClick }) {
  const [hover, setHover] = useState(false)
  return jsxs('button', {
    type: 'button',
    onClick,
    onMouseEnter: () => setHover(true),
    onMouseLeave: () => setHover(false),
    style: {
      display: 'flex',
      alignItems: 'center',
      gap: 10,
      width: '100%',
      minHeight: 46,
      padding: '0 10px',
      border: 'none',
      borderRadius: 10,
      cursor: 'pointer',
      textAlign: 'left',
      fontSize: 14,
      color: 'var(--ui-text-primary)',
      background: hover ? 'var(--ui-control-hover-background)' : 'transparent'
    },
    children: [
      icon ? jsx(Codicon, { name: icon, size: 15 }) : null,
      jsx('span', { style: { flex: 1 }, children: label }),
      hint ? jsx('span', { style: { fontSize: 12.5, color: 'var(--ui-text-tertiary)' }, children: hint }) : null
    ]
  })
}

/**
 * "Come back to this": pick when a session returns to Ready for you. A sheet
 * over the bottom of the panel. onPick(ms) does the work, onClose dismisses.
 */
function LaterSheet({ row, now, onPick, onClose }) {
  const [custom, setCustom] = useState(false)
  const [value, setValue] = useState(() => toLocalInput(scheduleOptions(now).find(o => o.id === 'tomorrow')?.at || now + 86_400_000))
  const when = parseWhen(value, now)
  return jsxs('div', {
    'data-session-inbox-sheet': true,
    style: { position: 'absolute', inset: 0, zIndex: 30, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' },
    children: [
      jsx('div', { onClick: onClose, style: { position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.45)' } }),
      jsxs('div', {
        role: 'dialog',
        'aria-label': 'Come back to this',
        style: {
          position: 'relative',
          padding: '14px 10px 12px',
          borderRadius: '14px 14px 0 0',
          background: 'var(--ui-surface-background, var(--ui-surface-secondary, Canvas))',
          borderTop: '1px solid var(--ui-stroke-secondary)',
          boxShadow: '0 -8px 24px rgba(0,0,0,0.25)'
        },
        children: [
          jsx('div', { style: { padding: '0 10px', fontSize: 16, fontWeight: 600, color: 'var(--ui-text-primary)' }, children: 'Come back to this' }),
          jsx('div', {
            title: row.title,
            style: { padding: '2px 10px 8px', fontSize: 12.5, color: 'var(--ui-text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            children: 'Same session, same chat. It returns to Ready for you on the day.'
          }),
          ...scheduleOptions(now).map(o => jsx(SheetOption, { label: o.label, hint: formatWhen(o.at, now), onClick: () => onPick(o.at) }, o.id)),
          custom
            ? jsxs('div', {
                style: { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px' },
                children: [
                  jsx('input', {
                    type: 'datetime-local',
                    value,
                    min: toLocalInput(now),
                    onChange: e => setValue(e.target.value),
                    style: { flex: 1, minWidth: 0, minHeight: 38, fontSize: 13, padding: '0 8px', borderRadius: 9, border: '1px solid var(--ui-stroke-tertiary)', background: 'transparent', color: 'var(--ui-text-primary)' }
                  }),
                  when ? jsx(Pill, { size: 'lg', icon: 'check', label: 'Set', active: true, onClick: () => onPick(when) }) : null
                ]
              })
            : jsx(SheetOption, { label: 'Pick date and time…', icon: 'calendar', hint: '›', onClick: () => setCustom(true) }),
          jsx('div', {
            style: { display: 'flex', padding: '8px 10px 0' },
            children: jsx('button', {
              type: 'button',
              onClick: onClose,
              style: { flex: 1, minHeight: 42, borderRadius: 10, border: 'none', cursor: 'pointer', fontSize: 14, color: 'var(--ui-text-primary)', background: 'var(--ui-control-hover-background)' },
              children: 'Cancel'
            })
          })
        ]
      })
    ]
  })
}

/** A short message at the bottom of the panel with one Undo. */
function Toast({ text, onUndo, onClose }) {
  return jsxs('div', {
    role: 'status',
    'data-session-inbox-toast': true,
    style: {
      position: 'absolute',
      left: 12,
      right: 12,
      bottom: 12,
      zIndex: 20,
      display: 'flex',
      alignItems: 'center',
      gap: 8,
      minHeight: 46,
      padding: '0 8px 0 14px',
      borderRadius: 12,
      fontSize: 13.5,
      color: 'var(--ui-text-primary)',
      background: 'var(--ui-surface-background, var(--ui-surface-secondary, Canvas))',
      border: '1px solid var(--ui-stroke-secondary)',
      boxShadow: '0 8px 24px rgba(0,0,0,0.3)'
    },
    children: [
      jsx('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, children: text }),
      onUndo ? jsx(Pill, { size: 'md', icon: 'discard', label: 'Undo', onClick: () => { onUndo(); onClose() } }) : null,
      jsx(IconButton, { icon: 'close', label: 'Dismiss', onClick: onClose, size: 30 })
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
  const scheduledMap = useValue($scheduled)
  const doneSince = useValue($doneSince)
  const addedFolders = useValue($folders)
  const focusedId = useValue(host.state.focusedStoredSessionId)
  const [query, setQuery] = useState('')
  const [limits, setLimits] = useState({ earlier: SHELF_BATCH, settled: SHELF_BATCH })
  const [confirm, setConfirm] = useState(null) // { label, rows } waiting for a yes
  const [pinOverrides, setPinOverrides] = useState({})
  const [newOpen, setNewOpen] = useState(false)
  const [allFolders, setAllFolders] = useState(false)
  const [refreshing, setRefreshing] = useState(false) // the Refresh button's spin
  const [filterEl, setFilterEl] = useState(null) // the agent row, measured for the folder line
  const [filterWidth, setFilterWidth] = useState(0)
  useEffect(() => {
    if (!filterEl || typeof ResizeObserver === 'undefined') return undefined
    const measure = () => setFilterWidth(Math.floor(filterEl.getBoundingClientRect().width) - 24) // minus 12px padding each side
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(filterEl)
    return () => ro.disconnect()
  }, [filterEl])
  const [browseStartPath, setBrowseStartPath] = useState('/')
  const [selectedKey, setSelectedKey] = useState(null) // the clicked row: its big buttons show
  const [laterRow, setLaterRow] = useState(null) // the row whose Later sheet is open
  const [toast, setToast] = useState(null) // { id, text, undo }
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
  // The same tick brings a Later session back when its date comes.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), TICK_MS)
    return () => clearInterval(t)
  }, [])

  useEffect(() => {
    if (!toast) return undefined
    const t = setTimeout(() => setToast(cur => (cur && cur.id === toast.id ? null : cur)), TOAST_MS)
    return () => clearTimeout(t)
  }, [toast?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const showToast = (text, undo) => setToast({ id: Date.now(), text, undo })

  const results = q.data || []
  const focusedKey = focusedId ? focusedKeyNow() : null
  const listed = useMemo(
    () => buildRows(results, { read, focusedKey, pinOverrides, scheduled: scheduledMap, nowMs: now }),
    [results, read, focusedKey, pinOverrides, scheduledMap, now]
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

  // You replied in a session archived from here: Hermes keeps it archived, so
  // un-archive it (same call as the Unarchive button) and it shows as it is.
  useEffect(() => {
    if (!q.data) return
    const t = Date.now()
    const due = revivedSettled($settled.get(), q.data).filter(rec => !(t - (REVIVE_TRIED.get(rec.key) || 0) < REVIVE_RETRY_MS))
    if (!due.length) return
    for (const rec of due) REVIVE_TRIED.set(rec.key, t)
    void archiveRows(due, false).then(({ done, failed }) => {
      const vanished = failed.filter(f => /not found/i.test(f.error)).map(f => f.row.key)
      const back = done.map(r => r.key)
      if (back.length || vanished.length) saveSettled(removeSettled($settled.get(), [...back, ...vanished]))
      for (const k of [...back, ...vanished]) REVIVE_TRIED.delete(k)
      if (back.length) {
        showToast(back.length === 1 ? 'You replied: back from Archived' : `You replied: ${back.length} back from Archived`)
        q.refetch()
      }
    })
  }, [q.dataUpdatedAt]) // eslint-disable-line react-hooks/exhaustive-deps

  // Server state caught up with a local pin toggle: drop the override.
  useEffect(() => {
    const keys = Object.keys(pinOverrides)
    if (!keys.length || !q.data) return
    setPinOverrides({})
  }, [q.dataUpdatedAt]) // eslint-disable-line react-hooks/exhaustive-deps

  // You worked in a parked or due session again: its Later date is spent.
  useEffect(() => {
    if (!q.data) return
    const spent = spentScheduled($scheduled.get(), listed)
    if (spent.length) saveScheduled(removeScheduled($scheduled.get(), spent))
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
      if (!names.some(n => n.agent === a)) names.push({ agent: a, profile: r.profile, connectionId: r.route?.connectionId || 'local' })
    }
    return names
  }, [results])

  const folderList = useMemo(() => collectFolders([...rows, ...settled], addedFolders), [rows, settled, addedFolders])
  // Folder pictures: each folder is looked up on the machine its sessions run on.
  const iconKey = folderList.map(f => f.path).join('\n')
  useEffect(() => {
    const routes = results.map(r => r.route).filter(Boolean)
    if (!routes.length) return
    const conn = new Map()
    for (const r of [...rows, ...settled]) if (r.folder && !conn.has(r.folder)) conn.set(r.folder, r.connectionId || 'local')
    const jobs = folderList.map(f => ({
      path: f.path,
      route: routes.find(r => (r.connectionId || 'local') === conn.get(f.path)) || routes[0]
    }))
    ensureIcons(jobs)
  }, [iconKey, q.dataUpdatedAt]) // eslint-disable-line react-hooks/exhaustive-deps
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
  const shelf = id => shelves.find(sh => sh.id === id)?.rows || []
  const unavailable = results.filter(r => !r.ok)
  const waitingFor = agent => rows.filter(r => r.agent === agent && (r.status === 'needs' || r.due)).length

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
    if (done.length) {
      saveSettled(addSettled($settled.get(), done, Date.now()))
      // An archived session has no Later date any more.
      const parked = done.filter(r => r.key in $scheduled.get())
      if (parked.length) saveScheduled(removeScheduled($scheduled.get(), parked.map(r => r.key)))
    }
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

  // One row gets an Undo; many do not (they ask first).
  const settleRows = async list => {
    await settle(list)
    if (list.length === 1 && list[0].key in $settled.get()) showToast('Archived', () => unsettle(list[0]))
  }

  // Later: park the session until a date. Same session in Hermes; only the date is kept here.
  const later = (row, at) => {
    const before = $scheduled.get()
    const prev = before[row.key]
    saveScheduled(addScheduled(before, row, at, Date.now()))
    setLaterRow(null)
    setSelectedKey(k => (k === row.key ? null : k))
    showToast(`Back to you ${formatWhen(at, Date.now())}`, () =>
      saveScheduled(prev ? { ...$scheduled.get(), [row.key]: prev } : removeScheduled($scheduled.get(), [row.key]))
    )
  }

  // "Back to me now": the date is today, so it is due at once.
  const wake = row => {
    const t = Date.now()
    saveScheduled(addScheduled($scheduled.get(), row, t, t))
    setNow(t)
  }

  // Clear reminder: drop the date; the session is a normal one again.
  const unschedule = row => {
    const prev = $scheduled.get()[row.key]
    if (!prev) return
    saveScheduled(removeScheduled($scheduled.get(), [row.key]))
    showToast('Reminder cleared', () => saveScheduled({ ...$scheduled.get(), [row.key]: prev }))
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

  // Refresh by hand: the icon spins until the list is back (at least a moment,
  // so a fast reload still shows that something happened).
  const refreshNow = async () => {
    if (refreshing) return
    setRefreshing(true)
    const started = Date.now()
    try {
      await q.refetch()
    } finally {
      setTimeout(() => setRefreshing(false), Math.max(0, REFRESH_MIN_SPIN_MS - (Date.now() - started)))
    }
  }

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

  // ---- top: search + buttons, agent pictures, folder badges -----------------
  const topBar = jsxs('div', {
    style: { display: 'flex', alignItems: 'center', gap: 4, padding: '10px 10px 6px 12px' },
    children: [
      jsx('div', {
        style: { flex: 1, minWidth: 0 },
        children: jsx(SearchField, { placeholder: 'Search sessions', value: query, onChange: setQuery, variant: 'box', 'aria-label': 'Search sessions' })
      }),
      jsx(IconButton, { icon: 'add', label: 'New session', onClick: () => setNewOpen(o => !o), active: newOpen }),
      jsx(IconButton, { icon: 'refresh', label: refreshing ? 'Refreshing' : 'Refresh', busy: refreshing, onClick: refreshNow })
    ]
  })

  // One grid for both rows: a column per agent (plus "All"), sized to the panel.
  const grid = filterLayout(filterWidth, agentsPresent.length + 1)
  const cell = grid.size
  const agentRow = jsxs('div', {
    'data-session-inbox-chips': 'agents',
    ref: setFilterEl,
    style: { ...filterGrid(grid), padding: '2px 12px 6px' },
    children: [
      jsx(TextButton, { label: 'All', title: 'All agents', cells: 1, size: cell, on: prefs.agents.length === 0, onClick: () => savePrefs({ agents: [] }) }, '__all'),
      ...agentsPresent.map(a =>
        jsx(AgentFilter, { agent: a.agent, profile: a.profile, size: cell, on: prefs.agents.includes(a.agent), count: waitingFor(a.agent), onClick: () => toggleAgent(a.agent) }, a.agent)
      )
    ]
  })

  // Folder badges: picked ones first, then the newest; the rest behind "+N".
  const chipFolders = folderList.filter(f => f.count > 0)
  const ordered = [
    ...chipFolders.filter(f => prefs.folders.includes(f.path)),
    ...chipFolders.filter(f => !prefs.folders.includes(f.path))
  ]
  // One line under the agents, the last cell is "+N".
  const slots = folderSlots(ordered, grid.cols, allFolders)
  const foldersRow = chipFolders.length
    ? jsxs('div', {
        'data-session-inbox-chips': 'folders',
        style: { ...filterGrid(grid), padding: '0 12px 6px' },
        children: [
          ...slots.shown.map(f => jsx(FolderFilter, { folder: f, size: cell, on: prefs.folders.includes(f.path), onClick: () => toggleFolder(f.path) }, f.path)),
          slots.toggle === 'more'
            ? jsx(TextButton, { label: `+${slots.hidden}`, title: `${slots.hidden} more folders`, cells: 1, size: cell, onClick: () => setAllFolders(true) }, '__more')
            : slots.toggle === 'fewer'
              ? jsx(TextButton, { label: 'Fewer', cells: 2, size: cell, onClick: () => setAllFolders(false) }, '__more')
              : null
        ]
      })
    : null
  const folderCaption = prefs.folders.length
    ? jsxs('div', {
        'data-session-inbox-caption': true,
        style: { display: 'flex', alignItems: 'center', gap: 8, padding: '0 12px 6px', fontSize: 12.5, color: 'var(--ui-text-secondary)', minWidth: 0 },
        children: [
          jsx('span', {
            title: prefs.folders.map(folderDisplay).join('\n'),
            style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            children: prefs.folders.map(folderName).join(', ')
          }),
          jsx(TextButton, { label: 'Clear', onClick: () => savePrefs({ folders: [] }) })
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

  const renderRow = (row, dim) =>
    jsx(
      Row,
      {
        row,
        now,
        doneSince,
        dim,
        focused: focusedKey === row.key,
        canSettleRow: canSettle(row),
        selected: selectedKey === row.key,
        onOpen: open,
        onPin: pin,
        onSettle: settleRows,
        onUnsettle: unsettle,
        onLater: setLaterRow,
        onWake: wake,
        onClearDate: unschedule
      },
      row.key
    )

  const note = text => jsx('div', { style: { padding: 14, fontSize: 12, color: 'var(--ui-text-tertiary)' }, children: text })

  // ---- top block: Ready for you --------------------------------------------
  const ready = shelf('ready')
  const doneTargets = ready.filter(r => isDoneRow(r, doneSince) && !r.due && canSettle(r, { bulk: true, focusedKey }))
  let readyBody
  if (q.isLoading) {
    readyBody = note('Loading sessions…')
  } else if (q.error && !q.data) {
    readyBody = note(`Could not load sessions: ${errText(q.error)}`)
  } else if (!shelves.length) {
    readyBody = note(query || prefs.agents.length || prefs.folders.length ? 'No sessions match.' : 'No sessions yet.')
  } else {
    readyBody = [
      jsxs(
        'div',
        {
          'data-session-inbox-shelf': 'ready',
          style: { display: 'flex', alignItems: 'center', gap: 8, minHeight: 40, padding: '0 12px', fontSize: 13, color: 'var(--ui-text-secondary)' },
          children: [
            jsx('span', { children: 'Ready for you' }),
            jsx('span', { style: { color: 'var(--ui-text-tertiary)' }, children: ready.length }),
            doneTargets.length > 0
              ? jsx('span', {
                  style: { marginLeft: 'auto', display: 'inline-flex' },
                  children: jsx(Pill, {
                    size: 'md',
                    icon: 'archive',
                    label: `Archive ${doneTargets.length} done`,
                    onClick: () => askSettleAll('Done', doneTargets)
                  })
                })
              : null
          ]
        },
        'ready-head'
      ),
      ...(ready.length ? ready.map(row => renderRow(row, false)) : [jsx('div', { children: note('Nothing waiting for you.') }, 'empty')])
    ]
  }

  // ---- bottom block: Working, Scheduled, Earlier, Archived -------------------
  const dockGroups = DOCK_IDS.map(id => shelves.find(sh => sh.id === id)).filter(Boolean)
  const dockOpen = id => prefs.dockOpen === id
  const dock = !q.isLoading && dockGroups.length
    ? jsx('div', {
        'data-session-inbox-dock': true,
        style: { flex: 'none', maxHeight: '56%', overflowY: 'auto', borderTop: '1px solid var(--ui-stroke-secondary)' },
        children: dockGroups.map((sh, i) => {
          const isOpen = dockOpen(sh.id)
          const folds = sh.id === 'earlier' || sh.id === 'settled'
          const shown = folds ? sh.rows.slice(0, limits[sh.id]) : sh.rows
          const more = folds ? sh.rows.length - shown.length : 0
          const settlable = sh.id === 'earlier' ? sh.rows.filter(r => canSettle(r, { bulk: true, focusedKey })) : []
          return jsxs(
            'div',
            {
              'data-session-inbox-shelf': sh.id,
              children: [
                jsx(DockHeader, {
                  first: i === 0,
                  label: sh.label,
                  count: sh.rows.length,
                  open: isOpen,
                  onToggle: () => savePrefs({ dockOpen: isOpen ? null : sh.id }),
                  hint: sh.id === 'scheduled' && !isOpen && sh.rows[0] ? `next ${formatWhen(sh.rows[0].dueAt, now)}` : undefined,
                  action:
                    isOpen && settlable.length > 0
                      ? { label: 'Archive all', onClick: () => askSettleAll('Earlier', settlable) }
                      : undefined
                }),
                ...(isOpen ? shown.map(row => renderRow(row, sh.id === 'earlier' || sh.id === 'settled')) : []),
                isOpen && more > 0
                  ? jsx(
                      'button',
                      {
                        type: 'button',
                        onClick: () => setLimits(l => ({ ...l, [sh.id]: l[sh.id] + SHELF_BATCH })),
                        style: {
                          display: 'block',
                          width: '100%',
                          textAlign: 'left',
                          minHeight: 40,
                          border: 'none',
                          background: 'transparent',
                          cursor: 'pointer',
                          padding: '0 14px',
                          fontSize: 13,
                          color: 'var(--ui-text-secondary)'
                        },
                        children: `Show ${Math.min(SHELF_BATCH, more)} more`
                      },
                      'more'
                    )
                  : null
              ]
            },
            sh.id
          )
        })
      })
    : null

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
      position: 'relative',
      display: 'flex',
      flexDirection: 'column',
      minHeight: 0,
      height: '100%',
      width: '100%',
      ...(page ? { maxWidth: 720 } : {})
    },
    children: [
      topBar,
      newPanel,
      agentRow,
      foldersRow,
      folderCaption,
      ...notes,
      // The work area takes all the room that is left, so the bottom block
      // stays at the bottom however few sessions are waiting.
      jsx('div', { style: { flex: 1, minHeight: 0, overflowY: 'auto', paddingBottom: 8 }, children: readyBody }),
      dock,
      confirmDialog,
      toast ? jsx(Toast, { text: toast.text, onUndo: toast.undo, onClose: () => setToast(null) }) : null,
      laterRow ? jsx(LaterSheet, { row: laterRow, now, onPick: at => later(laterRow, at), onClose: () => setLaterRow(null) }) : null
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
  'session.reclaimed',
  // Subagents and background jobs that finish after the turn.
  'subagent.start',
  'subagent.complete',
  'background.complete'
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
