/**
 * Session Inbox - one flat list of sessions from every Hermes profile.
 *
 * A Hermes Desktop plugin (writes only pin and new session to Hermes). It lists every profile's sessions as one
 * list. What needs you sits on top ("Ready for you": needs you, done, due,
 * pinned); under it "Inbox" (results of scheduled jobs filed into core's
 * Inbox); Working, Scheduled, Earlier and Archived are pinned to the bottom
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
 *   - host.requestProfile(route, 'inbox.list' / 'inbox.read')
 *                                               core's Inbox: scheduled-job
 *                                               results, and marking one read
 * Local state (ctx.storage): read marks for sessions core does not track,
 * the open bottom group, the agent and folder filters, the agents hidden from
 * the Inbox, the Archived marks, the
 * Scheduled ("Later") dates, and the folders added from the plus button.
 * Archive is a mark in plugin storage only: the session is not changed in
 * Hermes (the SDK has no archive call for stored sessions yet).
 * New session (plus button): host.requestProfile(route, 'session.create', { cwd,
 * cwd_explicit }) then host.openSession; ctx.files.requestFolder() for the picker.
 * Folder pictures: ctx.files.list / readDataUrl inside folders the user granted.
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
const SETTLED_CAP = 500 // remembered archived sessions
// Unarchiving a session an older version archived in Hermes: tries after opening it.
const UNARCHIVE_TRIES = 4
const UNARCHIVE_WAIT_MS = 750
// After archiving in Hermes, a list read that was already on its way may still
// show the session. Only a listing later than this means it was un-archived.
const HERMES_SETTLE_MS = 2 * 60_000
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
// Core's Inbox: the server reads at most its newest 200 items (LIST_MAX).
const INBOX_LIST_LIMIT = 200
// A scheduled run is assumed to take less than this; it keeps a stand-in row
// from hiding an item whose run started before the session list's window.
const STANDIN_RUN_MARGIN_MS = 6 * 3600_000
// A job named "Personal · mail and reminders" shows the area "Personal" as a badge.
const INBOX_AREA_SEP = ' · '

// Sessions the desktop's own gateway hosts. A session from one of these
// sources that is NOT in the live list is not running.
const DESKTOP_SOURCES = new Set(['desktop', 'gui', 'webui', 'tui'])
// Never listed:
//   subagent - children belong to their parent's chat
//   kanban   - worker runs belong to the Kanban board
//   cron     - scheduled-job runs, except those core filed into its Inbox
//              (they show under Inbox, see buildRows)
//   oneshot  - `hermes -z` runs: pings ("say ok"), briefs between agents
const HIDDEN_SOURCES = new Set(['subagent', 'kanban', 'cron', 'oneshot'])

// Top to bottom. 'ready' is the work area; the rest is the bottom block.
const SHELVES = [
  { id: 'ready', label: 'Ready for you' },
  { id: 'inbox', label: 'Inbox' },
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

/**
 * Which agent a route is: the profile name on this device ("hermes", "ops"),
 * "name@connection" on another one. Two machines both run a "default"
 * profile; without the connection they would be one agent in the filters.
 */
export function agentKey(profile, route) {
  const name = agentName(profile)
  const conn = route?.connectionId
  return !route || route.mode === 'local' || !conn ? name : `${name}@${conn}`
}

/** "ops" stays "ops"; "hermes@faro" reads "hermes · faro". */
export function agentLabel(key) {
  const s = String(key || '')
  const at = s.indexOf('@')
  return at < 0 ? s : `${s.slice(0, at)} · ${s.slice(at + 1)}`
}

/**
 * The filter line's words: "All agents and folders", "hermes, ops", "3 agents · Mar".
 * `agents`: labels picked; `folders`: folder names picked.
 */
export function filterSummary(agents = [], folders = []) {
  const part = (list, noun) => (list.length === 0 ? '' : list.length <= 2 ? list.join(', ') : `${list.length} ${noun}`)
  const text = [part(agents, 'agents'), part(folders, 'folders')].filter(Boolean).join(' · ')
  return text || 'All agents and folders'
}

/**
 * Agents in the filter panel, most used first: sessions active in the last
 * 7 days, then all sessions, then name. `agents`: [{ agent, ... }].
 */
export function agentOrder(agents, rows, nowMs = Date.now()) {
  const week = nowMs - 7 * 86_400_000
  const recent = {}
  const total = {}
  for (const r of rows) {
    total[r.agent] = (total[r.agent] || 0) + 1
    if ((r.lastActive || 0) >= week) recent[r.agent] = (recent[r.agent] || 0) + 1
  }
  return [...agents].sort(
    (a, b) => (recent[b.agent] || 0) - (recent[a.agent] || 0) || (total[b.agent] || 0) - (total[a.agent] || 0) || a.agent.localeCompare(b.agent)
  )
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

/**
 * Whether a stored row belongs in the list at all. `inbox`: ids of core Inbox
 * items (a Map or Set); a cron run filed there is listed, any other is not.
 */
export function isListable(s, inbox = null) {
  if (!s || !s.id) return false
  if (s.hidden || s.archived) return false
  if (s.is_internal_child) return false
  if (HIDDEN_SOURCES.has(s.source) && !(s.source === 'cron' && inbox?.has(s.id))) return false
  if (!(Number(s.message_count) > 0)) return false
  return true
}

// ---- Core Inbox (scheduled-job results) -------------------------------------

/** "Personal · mail and reminders" -> { area: 'Personal', title: 'mail and reminders' }. No separator: no area. */
export function inboxParts(jobName) {
  const name = String(jobName || '').trim()
  const at = name.indexOf(INBOX_AREA_SEP)
  if (at <= 0 || at + INBOX_AREA_SEP.length >= name.length) return { area: '', title: name || 'Scheduled job' }
  return { area: name.slice(0, at).trim(), title: name.slice(at + INBOX_AREA_SEP.length).trim() }
}

/** A result's first line without Markdown marks ("**Do** answer" -> "Do answer"). */
export function plainPreview(text) {
  return String(text || '').replace(/\*\*|__|`/g, '').replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim()
}

/** `inbox.list` items as a Map of session id -> item; junk dropped. */
export function inboxMap(items) {
  const m = new Map()
  for (const it of Array.isArray(items) ? items : []) {
    const id = typeof it?.session_id === 'string' ? it.session_id : ''
    if (id && !m.has(id)) m.set(id, it)
  }
  return m
}

/**
 * A session row for an Inbox item the session list did not return (it only
 * reads a profile's newest LIST_LIMIT sessions).
 */
export function inboxStandIn(item) {
  return {
    id: item.session_id,
    source: 'cron',
    title: String(item.job_name || ''),
    preview: String(item.preview || ''),
    message_count: 1,
    started_at: item.delivered_at,
    last_active: item.delivered_at,
    last_read_at: null,
    ended_at: item.running ? null : item.delivered_at
  }
}

/**
 * Stand-in rows for Inbox items the session list did not return. `inbox.list`
 * also returns runs archived in Hermes (from here, Chats or the phone), and
 * the session list leaves those out. So a missing item gets a stand-in only
 * when it is older than the list reaches: the list was full (`listFull`) and
 * the item came in before its oldest session started (with a margin for a long
 * run). Any other missing item was archived or hidden in Hermes.
 */
export function inboxStandIns(inboxById, sessions, listFull) {
  if (!listFull) return []
  const list = Array.isArray(sessions) ? sessions : []
  const listed = new Set(list.map(s => s?.id))
  const starts = list.map(s => toMs(s?.started_at || s?.last_active)).filter(Boolean)
  const oldest = starts.length ? Math.min(...starts) : 0
  return [...inboxById.values()]
    .filter(it => !listed.has(it.session_id) && toMs(it.delivered_at) - STANDIN_RUN_MARGIN_MS < oldest)
    .map(inboxStandIn)
}

/** When a result came in: "15:39" today, "Yesterday", "Tue", else "14 Dec" (year added when not this year). */
export function deliveredLabel(ms, nowMs) {
  if (!ms) return ''
  const d = new Date(ms)
  const n = new Date(nowMs)
  const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const diff = Math.round((day(n) - day(d)) / 86_400_000)
  if (diff <= 0) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  if (diff === 1) return 'Yesterday'
  if (diff < 7) return d.toLocaleDateString([], { weekday: 'short' })
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', ...(d.getFullYear() !== n.getFullYear() ? { year: 'numeric' } : {}) })
}

/**
 * Merge every profile's result into rows.
 * results: [{ ok, profile, route, sessions, live, work }] where live is the
 *          active_list rows and work the subagent.roster rows (either null
 *          when that call failed).
 * A session whose turn ended while its subagents or background processes
 * still run is "working", not done: the result is not in yet.
 */
export function buildRows(results, { read, focusedKey = null, pinOverrides = {}, scheduled = {}, settled = {}, nowMs = Date.now() } = {}) {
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
    // Core Inbox items: results of scheduled jobs. One the session list missed gets a stand-in row.
    const inboxById = inboxMap(r.inbox)
    const standIns = inboxStandIns(inboxById, r.sessions, r.listFull)
    for (const s of [...(r.sessions || []), ...standIns]) {
      if (!isListable(s, inboxById)) continue
      const profile = s.profile || r.profile
      const key = rowKey(connectionId, profile, s.id)
      if (seen.has(key)) continue
      seen.add(key)
      let lastActive = toMs(s.last_active || s.started_at)
      // An Inbox item stays one until you reply in it; then it is your chat and
      // follows the normal rules (Working, then Ready for you).
      const item = inboxById.get(s.id)
      const deliveredAt = item ? toMs(item.delivered_at) : 0
      const inbox = item && !workedSince({ setAt: deliveredAt }, lastActive) ? inboxParts(item.job_name) : null
      if (inbox) lastActive = Math.max(lastActive, deliveredAt)
      // Archived here: it sits under Archived until you work in it again.
      if (isArchivedHere(settled[key], lastActive, WORKED_GRACE_MS, nowMs)) continue
      let status = deriveStatus(s, liveById.get(s.id), nowMs)
      const work = liveWorkFor(s, workById)
      // The turn ended but its subagents or background jobs still run: not done yet.
      if (status === 'idle' && work.subagents + work.background > 0) status = 'working'
      if (inbox) {
        // Core's read state, plus this plugin's own mark from opening the row (so it clears at once).
        inbox.unread = Boolean(item.unread) && key !== focusedKey && !((read?.ids?.[key] || 0) >= lastActive)
        inbox.deliveredAt = deliveredAt
        if (status === 'idle' && inbox.unread) status = 'unread'
      } else if (status === 'idle' && key !== focusedKey && isUnread(s, key, read)) status = 'unread'
      // A Later date parks a quiet session. A running or waiting one always
      // shows as it is; a date that has passed makes the row "due". Work done
      // in the session after it was parked cancels the date.
      const rec = scheduled[key]
      const dueAt = rec && !workedSince(rec, lastActive) ? Number(rec.dueAt) || 0 : 0
      if (dueAt > nowMs && status !== 'needs' && status !== 'working') status = 'scheduled'
      const pinned = key in pinOverrides ? pinOverrides[key] : Boolean(s.pinned)
      rows.push({
        key,
        id: s.id,
        profile,
        connectionId,
        agent: agentKey(profile, r.route),
        route: r.route,
        folder: folderOf(s),
        title: inbox ? String(item.job_name || '').trim() || 'Scheduled job' : String(s.title || s.preview || 'Untitled').trim() || 'Untitled',
        preview: inbox ? plainPreview(item.preview) : String(s.preview || ''),
        inbox,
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
      const hay = [r.title, r.preview, agentLabel(r.agent), r.folder || ''].join('\n').toLowerCase()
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
  // An Inbox item is a result to read, not a session you finished.
  if (!r || r.settled || r.inbox) return false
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
  if (r.inbox) return r.inbox.unread ? 'new' : 'read'
  if (isDoneRow(r, doneSince)) return r.status === 'unread' ? 'done' : 'opened'
  return null
}

/**
 * One shelf per group, in SHELVES order. Empty shelves are dropped.
 *   ready     - what needs you: waiting for an answer, due (its Later date
 *               came), done (see isDoneRow), pinned. Pinned first, then due,
 *               then needs you, then the rest by recency.
 *   inbox     - results of scheduled jobs (core's Inbox) you have not replied
 *               to, newest first; pinned or due ones sit in Ready
 *   working   - a turn is running (live status)
 *   scheduled - parked until a Later date in the future, soonest first
 *   earlier   - older idle sessions, not yet archived
 *   settled   - sessions you archived from here (`settled` rows come from
 *               plugin storage; Hermes itself is not changed)
 */
export function groupShelves(rows, { doneSince = Infinity, settled = [] } = {}) {
  const by = { ready: [], inbox: [], working: [], scheduled: [], earlier: [], settled }
  for (const r of rows) {
    if (r.status === 'working') by.working.push(r)
    else if (r.status === 'scheduled') by.scheduled.push(r)
    else if (r.status === 'needs' || r.due || r.pinned || isDoneRow(r, doneSince)) by.ready.push(r)
    else if (r.inbox) by.inbox.push(r)
    else by.earlier.push(r)
  }
  const rank = r => (r.pinned ? 0 : r.due ? 1 : r.status === 'needs' ? 2 : 3)
  by.ready = by.ready.map((r, i) => [r, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(e => e[0])
  by.scheduled = [...by.scheduled].sort((a, b) => a.dueAt - b.dueAt)
  return SHELVES.map(sh => ({ ...sh, rows: by[sh.id] })).filter(sh => sh.rows.length > 0)
}

/**
 * Search results: every group with a match, in SHELVES order, all open, so
 * each hit shows under the place it lives in. Earlier and Archived show
 * `limits[id]` rows at a time ("Show more" raises it).
 */
export function searchSections(shelves, limits = {}) {
  return (shelves || []).map(sh => {
    const capped = sh.id === 'earlier' || sh.id === 'settled'
    const shown = capped ? sh.rows.slice(0, limits[sh.id] ?? SHELF_BATCH) : sh.rows
    return { id: sh.id, label: sh.label, rows: sh.rows, shown, more: sh.rows.length - shown.length }
  })
}

/** Search hits the agent or folder filter keeps off screen. */
export function matchesOutsideFilter(rows, { agents = [], folders = [], query = '' } = {}) {
  if (!query.trim() || (!agents.length && !folders.length)) return 0
  return filterRows(rows, { query }).length - filterRows(rows, { agents, folders, query }).length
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

/** Can this row get a Later date? Not while it runs, waits for you, or is archived. */
export function canLater(row) {
  return Boolean(row) && !row.settled && row.status !== 'needs' && row.status !== 'working'
}

// ---- Select (several rows at once) ------------------------------------------

/**
 * Shift-click: the keys from `anchor` to `key` in `order`, both included.
 * No known anchor: just `key`. A key not in `order`: nothing.
 */
export function rangeKeys(order, anchor, key) {
  const b = order.indexOf(key)
  if (b < 0) return []
  const a = anchor == null ? -1 : order.indexOf(anchor)
  if (a < 0) return [key]
  return order.slice(Math.min(a, b), Math.max(a, b) + 1)
}

/**
 * What each button of the select bar acts on. A row that cannot take an
 * action is skipped for that action, never an error.
 *   archive   - live rows that may be archived (a deliberate pick: pinned too)
 *   later     - live rows that may get a Later date
 *   pinTo     - true = Pin (some picked row is not pinned), false = Unpin all
 *   pin       - live rows whose pin changes
 *   unarchive - picked rows under Archived
 */
export function bulkPlan(rows) {
  const live = (rows || []).filter(r => r && !r.settled)
  const pinTo = live.some(r => !r.pinned)
  return {
    archive: live.filter(r => canSettle(r)),
    later: live.filter(canLater),
    pinTo,
    pin: live.filter(r => Boolean(r.pinned) !== pinTo),
    unarchive: (rows || []).filter(r => r && r.settled)
  }
}

// ---- Hidden agents ------------------------------------------------------------

/** Leave out the rows of agents hidden from the Inbox (names as agentName gives them). */
export function withoutHidden(rows, hidden = []) {
  if (!hidden || !hidden.length) return rows
  const drop = new Set(hidden)
  return rows.filter(r => !drop.has(r.agent))
}

/**
 * Hide or show one agent. Never hides the last agent still shown (`present`:
 * every agent name); a hidden agent also leaves the agent filter.
 * Returns the prefs patch, or null when nothing changes.
 */
export function toggleHidden(prefs, agent, present) {
  const hidden = new Set(prefs.hidden || [])
  if (hidden.has(agent)) {
    hidden.delete(agent)
    return { hidden: [...hidden] }
  }
  const stillShown = present.filter(a => a !== agent && !hidden.has(a))
  if (!stillShown.length) return null
  hidden.add(agent)
  return { hidden: [...hidden], agents: (prefs.agents || []).filter(a => a !== agent) }
}

// ---- Settled records (plugin storage) --------------------------------------
// Archive is a mark kept here: { [rowKey]: record }. The session is not changed
// in Hermes. Records without `local` come from versions before 1.0.8, which
// archived the session in Hermes too; those are not in the backend list.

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
    settledAt: nowMs,
    local: true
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
 * Does this record keep a listed session under Archived? Only a mark made
 * here (`local`), and only until the session is worked in again: activity
 * more than `graceMs` after the archive brings it back. A record also
 * archived in Hermes (`hermes`) whose session is listed again some time
 * after (`HERMES_SETTLE_MS`, so a list read before the archive landed does
 * not count) was un-archived in Hermes, in Chats or on the phone.
 */
export function isArchivedHere(rec, lastActiveMs, graceMs = WORKED_GRACE_MS, nowMs = Date.now()) {
  if (!rec || !rec.local) return false
  if (unarchivedElsewhere(rec, nowMs)) return false
  return !workedSince({ setAt: rec.settledAt }, lastActiveMs, graceMs)
}

function unarchivedElsewhere(rec, nowMs) {
  return Boolean(rec.hermes) && nowMs - (rec.hermesAt || 0) > HERMES_SETTLE_MS
}

/**
 * Records whose session is back in the live list: you worked in it after
 * archiving it here (`revived`), or it was un-archived in Hermes: a session
 * an older version archived there, or one archived in Hermes from here and
 * un-archived in Chats or on the phone (`cleared`). Both records are spent.
 */
export function settledBack(map, rows, nowMs = Date.now()) {
  const revived = []
  const cleared = []
  for (const r of rows || []) {
    const rec = map[r.key]
    if (!rec) continue
    if (rec.local && !unarchivedElsewhere(rec, nowMs)) revived.push(r.key)
    else cleared.push(r.key)
  }
  return { revived, cleared }
}

/** Settled records as list rows, most recently settled first. */
export function settledRows(map, skip = null) {
  return Object.values(map)
    // Records saved before Kanban runs were hidden: never show them again.
    .filter(r => !isInternalFolder(r.folder) && !(skip && skip.has(r.key)))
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
      settled: true,
      local: Boolean(r.local)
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
  agentKey,
  agentLabel,
  filterSummary,
  agentOrder,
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
  grantFor,
  resolveFolderIcon,
  isDoneRow,
  rowIconKind,
  canSettle,
  canLater,
  rangeKeys,
  bulkPlan,
  withoutHidden,
  toggleHidden,
  groupShelves,
  searchSections,
  matchesOutsideFilter,
  isListable,
  inboxParts,
  inboxMap,
  inboxStandIn,
  inboxStandIns,
  plainPreview,
  deliveredLabel,
  markInboxRead,
  isRunningElsewhere,
  liveWorkMap,
  liveWorkFor,
  liveWorkText,
  fetchAll,
  isUnread,
  markRowsRead,
  parseReadState,
  pruneReadState,
  isArchivedHere,
  settledBack,
  removeSettled,
  settledRecord,
  settledRows,
  unarchiveInHermes,
  setArchivedInHermes,
  markInHermes,
  queueHermes,
  parentFolder,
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
  // Core's Inbox (older backends lack the method: no items, cron runs stay hidden).
  const inboxP = withTimeout(host.requestProfile(route, 'inbox.list', { limit: INBOX_LIST_LIMIT, profile }, LIVE_TIMEOUT_MS), LIVE_TIMEOUT_MS + 1000, 'inbox')
    .then(res => (Array.isArray(res?.items) ? res.items : null))
    .catch(() => null)
  const [list, live, work, inbox] = await Promise.all([listP, liveP, workP, inboxP])
  const sessions = list?.sessions || []
  return { ok: true, profile: route.profile, route, sessions, listFull: sessions.length >= LIST_LIMIT, live, work, inbox }
}

async function fetchAll() {
  const routes = await host.profileRoutes()
  const settled = await Promise.allSettled(routes.map(fetchProfile))
  return settled.map((s, i) =>
    s.status === 'fulfilled' ? s.value : { ok: false, profile: routes[i].profile, route: routes[i], error: errText(s.reason) }
  )
}

/** The folder one level up ("/" stays "/"). */
export function parentFolder(path) {
  const p = String(path || '').replace(/\/+$/, '')
  if (!p) return '/'
  const i = p.lastIndexOf('/')
  return i <= 0 ? '/' : p.slice(0, i)
}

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
 * The granted folder that holds `path` (the nearest one), or null.
 * grants: ctx.files.folders() rows, [{ id, path }].
 */
export function grantFor(grants, path) {
  const p = normPath(path)
  if (!p) return null
  let best = null
  for (const g of grants || []) {
    const root = normPath(g && g.path)
    if (!root || !g.id) continue
    const inside = p === root || p.startsWith(root === '/' ? '/' : `${root}/`)
    if (inside && (!best || root.length > normPath(best.path).length)) best = g
  }
  return best
}

/**
 * Find the picture for a project folder through ctx.files, inside the folders
 * the user granted. Returns a data URL, or '' when there is none (or anything
 * fails). Never throws. `files` is ctx.files; `grants` its folders().
 */
export async function resolveFolderIcon(path, files, grants) {
  if (!files?.list || !files?.readDataUrl) return ''
  for (const dir of iconSearchPaths(path)) {
    const grant = grantFor(grants, dir)
    if (!grant) continue
    const root = normPath(grant.path)
    const rel = dir === root ? '' : dir.slice(root === '/' ? 1 : root.length + 1)
    try {
      const listing = await files.list(grant.id, rel)
      if (!listing?.ok) continue
      const name = pickIconFile(listing.entries)
      if (!name) continue
      const file = await files.readDataUrl(grant.id, rel ? `${rel}/${name}` : name)
      const url = file?.ok && typeof file.url === 'string' ? file.url : ''
      if (!/^data:image\//i.test(url)) continue
      const small = await shrinkImage(url)
      if (small.length <= ICON_MAX_CHARS) return small
    } catch {
      /* try the next folder up */
    }
  }
  return ''
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Archive or un-archive a session in Hermes itself, so Chats and the phone
 * agree with the Inbox. Uses Hermes' own `session.archive` call. Desktop only
 * accepts it for a session this window has open, so when the first try fails
 * the session is opened (`onOpen` is told) and the call tried again. Returns
 * 'done', 'gone' (no such session) or an error text. Never throws. `wait` is
 * for tests.
 */
export async function setArchivedInHermes(rec, archived, { tries = UNARCHIVE_TRIES, wait = UNARCHIVE_WAIT_MS, onOpen } = {}) {
  let route = null
  try {
    route = await routeFor(rec)
  } catch (e) {
    return errText(e)
  }
  if (!route) return 'no route to that agent'
  const profile = route.targetProfile || rec.profile
  // Newer Desktop: archive a stored session without opening it (one fenced write).
  if (typeof host.setPersistedSessionArchived === 'function') {
    try {
      await host.setPersistedSessionArchived(route, { sessionId: rec.id, profile, archived: Boolean(archived) })
      return 'done'
    } catch (e) {
      const text = errText(e)
      if (/not found/i.test(text)) return 'gone'
      return text
    }
  }
  const call = () => host.requestProfile(route, 'session.archive', { session_id: rec.id, archived: Boolean(archived), profile }, 15_000)
  let last = ''
  for (let i = 0; i < tries; i += 1) {
    try {
      await call()
      return 'done'
    } catch (e) {
      last = errText(e)
      if (/not found/i.test(last)) return 'gone'
    }
    if (i === 0) {
      try {
        onOpen?.()
        await host.openSession(rec.id, { profile, route })
      } catch (e) {
        return errText(e)
      }
    }
    await sleep(wait)
  }
  return last || (archived ? 'could not archive' : 'could not unarchive')
}

/** Un-archive in Hermes (see setArchivedInHermes). */
export function unarchiveInHermes(rec, opts) {
  return setArchivedInHermes(rec, false, opts)
}

/** Records now archived in Hermes too: `hermes: true`, `hermesAt`. Keys no longer kept are skipped. */
export function markInHermes(map, keys, nowMs = Date.now()) {
  const next = { ...map }
  for (const k of keys) if (next[k]) next[k] = { ...next[k], hermes: true, hermesAt: nowMs }
  return next
}

// Hermes archive calls run one at a time, in the order they were asked, so an
// Undo always lands after the archive it undoes.
let hermesChain = Promise.resolve()
export function queueHermes(task) {
  const p = hermesChain.then(task, task)
  hermesChain = p.catch(() => {})
  return p
}

/** The backend route for a row (stored settled records have none). */
async function routeFor(row) {
  if (row.route) return row.route
  const routes = await host.profileRoutes()
  return routes.find(r => (r.connectionId || 'local') === (row.connectionId || 'local') && r.profile === row.profile) || null
}

/** Mark an Inbox item read in core (`inbox.read`), so every client sees it read. Never throws. */
export async function markInboxRead(row) {
  try {
    const route = await routeFor(row)
    if (!route) return false
    await host.requestProfile(route, 'inbox.read', { session_id: row.id, read: true, profile: route.targetProfile || row.profile }, LIVE_TIMEOUT_MS)
    return true
  } catch {
    // The plugin's own read mark already cleared the row; core catches up when the session is opened.
    return false
  }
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
const $prefs = atom({ dockOpen: null, agents: [], folders: [], hidden: [] }) // hidden: agents left out of the Inbox
const $folders = atom({}) // { [path]: { path, addedAt, usedAt?, lastAgent? } } folders added or used from here
const $settled = atom({}) // { [rowKey]: record } sessions archived from here
const $scheduled = atom({}) // { [rowKey]: record } sessions parked with a Later date
const $icons = atom({}) // { [folderPath]: { url, at } } folder pictures; url '' = none found
const $grants = atom([]) // ctx.files.folders(): folders the user lets the plugin read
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
    folders: Array.isArray(p.folders) ? p.folders.filter(f => typeof f === 'string') : [],
    hidden: Array.isArray(p.hidden) ? p.hidden.filter(a => typeof a === 'string') : []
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

/** Read the folder grants again (after a pick, or at start). */
async function loadGrants() {
  try {
    const raw = (await CTX?.files?.folders?.()) || []
    const list = Array.isArray(raw) ? raw.filter(g => g && g.id && g.path) : []
    const same = list.length === $grants.get().length && list.every((g, i) => g.id === $grants.get()[i].id && g.path === $grants.get()[i].path)
    if (!same) $grants.set(list)
  } catch {
    if ($grants.get().length) $grants.set([])
  }
  return $grants.get()
}

/**
 * Look up the picture of each folder that has no fresh answer. `paths`:
 * folder paths. Only folders inside a granted folder can have one.
 * One pass at a time; a few folders in parallel.
 */
async function ensureIcons(paths, nowMs = Date.now()) {
  if (iconsBusy) return
  const files = CTX?.files
  const grants = $grants.get()
  if (!files || !grants.length) return
  const have = $icons.get()
  const todo = paths.filter(p => iconSearchPaths(p).some(d => grantFor(grants, d)) && !iconFresh(have[p], nowMs))
  if (!todo.length) return
  iconsBusy = true
  try {
    const found = {}
    const queue = [...todo]
    const worker = async () => {
      while (queue.length) {
        const p = queue.shift()
        found[p] = { url: await resolveFolderIcon(p, files, grants), at: Date.now() }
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
  pinned: { icon: 'pinned', label: 'Pinned' },
  new: { icon: 'mail', label: 'New result' },
  read: { icon: 'mail', label: 'Result, read' }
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
  if (kind === 'opened' || kind === 'read') {
    // Same icon, hollow: a ring and the mark on no fill.
    const tone = kind === 'read' ? 'var(--ui-text-tertiary, #8b8b8b)' : TONE.done
    return jsx('span', {
      role: 'img',
      'aria-label': d.label,
      title: d.label,
      style: { ...box, boxSizing: 'border-box', borderRadius: 9, color: tone, border: `1.5px solid ${tone}` },
      children: jsx(Codicon, { name: d.icon, size: 11 })
    })
  }
  return jsx('span', {
    role: 'img',
    'aria-label': d.label,
    title: d.label,
    style: { ...box, borderRadius: 9, color: '#fff', background: kind === 'new' ? TONE.working : TONE[kind] },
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
    'aria-label': agentLabel(agent),
    title: agentLabel(agent),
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

/** An Inbox item's area ("Personal", "Atmosphere"): a small tag in a stable colour. */
function AreaBadge({ area }) {
  const h = folderHue(area)
  return jsx('span', {
    'data-session-inbox-area': area,
    style: {
      flex: 'none',
      maxWidth: '45%',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
      padding: '1px 6px',
      borderRadius: 5,
      fontSize: 11,
      fontWeight: 600,
      color: `hsl(${h} 70% 60%)`,
      background: `hsl(${h} 70% 60% / 0.18)`
    },
    children: area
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
function Pill({ icon, label, text, onClick, active, size = 'sm', span = false, disabled = false }) {
  const [hover, setHover] = useState(false)
  const z = PILL[size] || PILL.sm
  return jsxs('button', {
    type: 'button',
    title: label,
    'aria-label': label,
    disabled,
    onClick: e => {
      e.stopPropagation()
      if (!disabled) onClick()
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
      cursor: disabled ? 'default' : 'pointer',
      opacity: disabled ? 0.4 : 1,
      touchAction: 'manipulation',
      color: active ? 'var(--ui-text-primary)' : 'var(--ui-text-secondary)',
      background: (active || hover) && !disabled ? 'var(--ui-control-active-background)' : 'transparent',
      border: `1px solid ${active ? 'var(--ui-stroke-primary)' : 'var(--ui-stroke-tertiary)'}`
    },
    children: [jsx(Codicon, { name: icon, size: z.icon }), text ?? label]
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

function Row({ row, now, doneSince, focused, selected, dim, canSettleRow, picking = false, picked = false, onOpen, onPin, onSettle, onUnsettle, onLater, onWake, onClearDate, onStartPick }) {
  const [hover, setHover] = useState(false)
  const settledRow = row.settled === true
  const parked = row.status === 'scheduled'
  const dated = !settledRow && (parked || row.due) // carries a Later date you can clear
  const age = settledRow ? row.settledAt : row.lastActive
  const rowCanLater = canLater(row)
  // In select mode a click picks the row: no buttons of its own.
  const open = selected && !picking
  const showHover = hover && !open && !picking && !settledRow && (rowCanLater || canSettleRow)
  const dateText = row.dueAt && (parked || row.due) ? formatWhen(row.dueAt, now) : ''
  const workText = !settledRow && row.status === 'working' ? liveWorkText(row) : ''
  // A scheduled job's result: area badge + job as the title, delivery time, the preview as line 2.
  const inbox = !settledRow ? row.inbox : null
  const titleText = inbox ? inboxParts(row.title).title : row.title
  const sub = { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }
  const body = jsxs('div', {
    role: 'button',
    tabIndex: 0,
    'data-session-inbox-row': row.status,
    'data-session-inbox-picked': picking ? String(picked) : undefined,
    'aria-expanded': open,
    'aria-pressed': picking ? picked : undefined,
    onClick: e => onOpen(row, e),
    // Shift-click picks a range: keep the browser from selecting text too.
    onMouseDown: e => {
      if (e.shiftKey) e.preventDefault()
    },
    onKeyDown: e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        onOpen(row, e)
      }
    },
    onMouseEnter: () => setHover(true),
    onMouseLeave: () => setHover(false),
    style: {
      padding: '7px 12px 8px',
      cursor: 'pointer',
      userSelect: picking ? 'none' : undefined,
      opacity: dim && !open && !picked ? 0.66 : 1,
      background:
        focused || open || picked
          ? 'var(--ui-row-active-background, var(--ui-control-active-background))'
          : hover
            ? 'var(--ui-row-hover-background, var(--ui-control-hover-background))'
            : 'transparent'
    },
    children: [
      // Line 1: status icon (a round check in select mode), then the whole
      // width for the title. The age gives way to two small buttons on hover;
      // nothing floats over the title.
      jsxs('div', {
        style: { ...sub, gap: 8, minHeight: 26, fontSize: 14, color: 'var(--ui-text-primary)' },
        children: [
          picking
            ? jsx('span', {
                'data-session-inbox-check': picked,
                style: { width: 18, height: 18, flex: 'none', display: 'grid', placeItems: 'center', color: picked ? 'var(--ui-text-primary)' : 'var(--ui-text-tertiary)' },
                children: jsx(Codicon, { name: picked ? 'pass-filled' : 'circle-large-outline', size: 16 })
              })
            : jsx(StatusIcon, { kind: rowIconKind(row, doneSince) }),
          inbox?.area ? jsx(AreaBadge, { area: inbox.area }) : null,
          jsx('span', {
            title: row.title,
            style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: inbox?.unread ? 600 : 500 },
            children: titleText
          }),
          showHover
            ? jsxs('span', {
                'data-session-inbox-hover': true,
                style: { display: 'inline-flex', gap: 4, flex: 'none' },
                children: [
                  rowCanLater ? jsx(HoverButton, { icon: 'clock', label: 'Later', onClick: () => onLater(row) }, 'later') : null,
                  canSettleRow ? jsx(HoverButton, { icon: 'archive', label: 'Archive', onClick: () => onSettle([row]) }, 'archive') : null
                ]
              })
            : parked
              ? null
              : inbox
                ? jsx('span', {
                    title: formatWhen(inbox.deliveredAt, now),
                    style: { flex: 'none', fontSize: 12, color: inbox.unread ? 'var(--ui-text-secondary)' : 'var(--ui-text-tertiary)' },
                    children: deliveredLabel(inbox.deliveredAt, now)
                  })
                : jsx('span', { style: { flex: 'none', fontSize: 12, color: 'var(--ui-text-tertiary)' }, children: shortAge(age, now) })
        ]
      }),
      // Line 2: when (scheduled or due), the folder (an Inbox item: its preview), and the agent's picture on the right.
      jsxs('div', {
        style: { ...sub, gap: 8, marginTop: 4, fontSize: 12, color: 'var(--ui-text-tertiary)' },
        children: [
          dateText
            ? jsxs('span', {
                style: { display: 'inline-flex', alignItems: 'center', gap: 4, flex: 'none', color: row.due ? TONE.due : 'var(--ui-text-secondary)' },
                children: [jsx(Codicon, { name: row.due ? 'bell' : 'clock', size: 12 }), row.due ? `Due ${dateText}` : dateText]
              })
            : null,
          inbox
            ? jsx('span', {
                'data-session-inbox-preview': true,
                title: row.preview,
                style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--ui-text-secondary)' },
                children: row.preview || 'No text in this result'
              })
            : row.folder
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
      open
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
                        rowCanLater ? jsx(Pill, { size: 'tile', icon: 'clock', label: parked ? 'Move' : 'Later', onClick: () => onLater(row) }, 'later') : null,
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
              jsx(ContextMenuItem, { onSelect: () => onUnsettle(row), children: 'Unarchive' }, 'unsettle'),
              !picking && onStartPick ? jsx(ContextMenuItem, { onSelect: () => onStartPick(row), children: 'Select…' }, 'pick') : null
            ]
          : [
              jsx(ContextMenuItem, { onSelect: () => onOpen(row), children: 'Open' }, 'open'),
              jsx(ContextMenuSeparator, {}, 'sep'),
              canSettleRow ? jsx(ContextMenuItem, { onSelect: () => onSettle([row]), children: 'Archive' }, 'settle') : null,
              parked ? jsx(ContextMenuItem, { onSelect: () => onWake(row), children: 'Back to me now' }, 'wake') : null,
              dated ? jsx(ContextMenuItem, { onSelect: () => onClearDate(row), children: 'Clear reminder' }, 'clear') : null,
              rowCanLater ? jsx(ContextMenuItem, { onSelect: () => onLater(row), children: parked ? 'Move…' : 'Later…' }, 'later') : null,
              jsx(ContextMenuItem, { onSelect: () => onPin(row), children: row.pinned ? 'Unpin' : 'Pin' }, 'pin'),
              !picking && onStartPick ? jsx(ContextMenuSeparator, {}, 'sep2') : null,
              !picking && onStartPick ? jsx(ContextMenuItem, { onSelect: () => onStartPick(row), children: 'Select…' }, 'pick') : null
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

// Search results: each place gets its own icon, so a hit says where it lives.
const SECTION_ICON = { ready: 'inbox', inbox: 'mail', working: 'sync', scheduled: 'clock', earlier: 'history', settled: 'archive' }

/** A search result group's header: where these sessions are, and how many. Not foldable. */
function SectionHeader({ id, label, count }) {
  return jsxs('div', {
    'data-session-inbox-result-group': id,
    style: {
      display: 'flex',
      alignItems: 'center',
      gap: 8,
      minHeight: 34,
      padding: '0 12px',
      fontSize: 12,
      fontWeight: 600,
      color: 'var(--ui-text-secondary)',
      borderTop: '1px solid var(--ui-stroke-tertiary)'
    },
    children: [
      jsx('span', { style: { width: 18, flex: 'none', display: 'grid', placeItems: 'center' }, children: jsx(Codicon, { name: SECTION_ICON[id] || 'list-flat', size: 13 }) }),
      jsx('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, children: label }),
      jsx('span', { style: { fontWeight: 400, color: 'var(--ui-text-tertiary)' }, children: count })
    ]
  })
}

/** An agent filter: its round picture, with a small number for what waits on you. */
function AgentFilter({ agent, profile, connectionId, on, count, onClick, size = FILTER_MAX }) {
  return jsxs('button', {
    type: 'button',
    title: agentLabel(agent),
    'aria-label': agentLabel(agent),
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
      jsx(AgentPic, { profile, agent, connectionId, size: size - 6 }),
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
function LaterSheet({ count = 1, now, onPick, onClose }) {
  const [custom, setCustom] = useState(false)
  const [value, setValue] = useState(() => toLocalInput(scheduleOptions(now).find(o => o.id === 'tomorrow')?.at || now + 86_400_000))
  const when = parseWhen(value, now)
  const heading = count > 1 ? `Come back to these ${count}` : 'Come back to this'
  return jsxs('div', {
    'data-session-inbox-sheet': true,
    style: { position: 'absolute', inset: 0, zIndex: 30, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' },
    children: [
      jsx('div', { onClick: onClose, style: { position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.45)' } }),
      jsxs('div', {
        role: 'dialog',
        'aria-label': heading,
        style: {
          position: 'relative',
          padding: '14px 10px 12px',
          borderRadius: '14px 14px 0 0',
          background: 'var(--ui-surface-background, var(--ui-surface-secondary, Canvas))',
          borderTop: '1px solid var(--ui-stroke-secondary)',
          boxShadow: '0 -8px 24px rgba(0,0,0,0.25)'
        },
        children: [
          jsx('div', { style: { padding: '0 10px', fontSize: 16, fontWeight: 600, color: 'var(--ui-text-primary)' }, children: heading }),
          jsx('div', {
            style: { padding: '2px 10px 8px', fontSize: 12.5, color: 'var(--ui-text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            children: count > 1 ? 'Same sessions, same chats. They return to Ready for you on the day.' : 'Same session, same chat. It returns to Ready for you on the day.'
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

/**
 * Plus button panel: 1) choose a folder (or add one), 2) choose the agent.
 * `agents`: [{ agent, profile, route }]. onStart(folderPath, agentEntry) does the work.
 * `grants`: folders the plugin may read (for pictures); onPictures asks for one.
 * Without the system picker (the web app) a folder is added by typing its path.
 */
function NewSessionPanel({ folders, agents, canPick, grants = [], onClose, onAdd, onRemove, onStart, onPictures }) {
  const [folder, setFolder] = useState(null)
  const [typing, setTyping] = useState(!canPick)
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

  if (!folder) {
    const addRow = !typing
      ? jsx(PickRow, {
          left: jsx(Codicon, { name: 'new-folder', size: 14 }),
          title: 'Add a folder…',
          hint: 'Choose one from your computer',
          onClick: async () => {
            const res = await onAdd()
            if (res === 'type') setTyping(true)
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
              onClick: () => {
                if (!normPath(typed)) return
                onAdd(normPath(typed))
                setTyped('')
              },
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
            : null,
          canPick && onPictures
            ? jsx(
                PickRow,
                {
                  left: jsx(Codicon, { name: 'file-media', size: 14 }),
                  title: 'Project pictures…',
                  hint: grants.length
                    ? `Read from ${grants.map(g => g.name || folderName(g.path)).join(', ')}. Add a folder`
                    : 'Let the Inbox read folder-icon.png in a folder of projects',
                  onClick: onPictures
                },
                '__pictures'
              )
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
            title: agentLabel(a.agent),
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

/**
 * Which agents the Inbox lists. `agents`: [{ agent, profile, connectionId }],
 * every profile there is; `hidden`: agent names left out. The last agent
 * still shown cannot be hidden. Hermes itself is not changed.
 */
function AgentsPanel({ agents, hidden, onToggle, onClose }) {
  const shown = agents.filter(a => !hidden.includes(a.agent)).length
  return jsxs('div', {
    'data-session-inbox-agents': true,
    style: {
      margin: '4px 12px 6px 14px',
      border: '1px solid var(--ui-stroke-tertiary)',
      borderRadius: 10,
      background: 'var(--ui-surface-secondary, transparent)',
      overflow: 'hidden'
    },
    children: [
      jsxs('div', {
        style: { display: 'flex', alignItems: 'center', gap: 6, padding: '7px 10px 5px', fontSize: 11, color: 'var(--ui-text-tertiary)' },
        children: [
          jsx('span', { style: { flex: 1, minWidth: 0 }, children: 'Agents in this Inbox' }),
          jsx(RowButton, { icon: 'close', label: 'Close', onClick: onClose })
        ]
      }),
      jsx('div', {
        style: { maxHeight: 280, overflowY: 'auto' },
        children: agents.map(a => {
          const on = !hidden.includes(a.agent)
          const last = on && shown <= 1
          return jsx(
            PickRow,
            {
              disabled: last,
              left: jsx(AgentPic, { profile: a.profile, agent: a.agent, connectionId: a.connectionId, size: 20 }),
              title: agentLabel(a.agent),
              hint: last ? 'At least one agent stays' : on ? undefined : 'Hidden',
              onClick: () => onToggle(a.agent),
              right: jsx('span', {
                'data-session-inbox-agent-on': on,
                role: 'img',
                'aria-label': on ? 'Shown' : 'Hidden',
                style: { display: 'grid', placeItems: 'center', color: on ? 'var(--ui-text-primary)' : 'var(--ui-text-tertiary)' },
                children: jsx(Codicon, { name: on ? 'pass-filled' : 'circle-large-outline', size: 16 })
              })
            },
            a.agent
          )
        })
      }),
      jsx('div', {
        style: { padding: '4px 10px 9px', fontSize: 11, color: 'var(--ui-text-tertiary)' },
        children: 'A hidden agent keeps its sessions in Hermes. They only leave this list.'
      })
    ]
  })
}

/**
 * Select mode: replaces the search line at the top. How many are picked,
 * All / None, Done; then one line of buttons for the picked rows. A button
 * with nothing to act on is greyed out.
 */
function SelectBar({ count, total, plan, onAll, onNone, onDone, onArchive, onLater, onPin, onUnarchive }) {
  return jsxs('div', {
    'data-session-inbox-select': true,
    style: { display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 10px 8px 12px', borderBottom: '1px solid var(--ui-stroke-tertiary)' },
    children: [
      jsxs('div', {
        style: { display: 'flex', alignItems: 'center', gap: 6, minHeight: 34 },
        children: [
          jsx('span', {
            'data-session-inbox-select-count': count,
            style: { flex: 1, minWidth: 0, fontSize: 13.5, fontWeight: 600, color: 'var(--ui-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            children: count ? `${count} selected` : 'Select sessions'
          }),
          total > 0 ? jsx(TextButton, { label: count >= total ? 'None' : 'All', title: count >= total ? 'Select none' : 'Select all shown', onClick: count >= total ? onNone : onAll }) : null,
          jsx(TextButton, { label: 'Done', title: 'Leave select mode (Esc)', on: true, onClick: onDone })
        ]
      }),
      count === 0
        ? jsx('div', { style: { fontSize: 12, color: 'var(--ui-text-tertiary)' }, children: 'Click sessions to pick them. Shift-click picks a range.' })
        : count === plan.unarchive.length
          ? // Only archived rows picked: Unarchive is the one thing to do.
            jsx(Pill, { size: 'lg', span: true, icon: 'discard', label: 'Unarchive', active: true, onClick: onUnarchive })
          : jsxs('div', {
            style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(56px, 1fr))', gap: 6 },
            children: [
              jsx(Pill, { size: 'tile', icon: 'archive', label: 'Archive', active: plan.archive.length > 0, disabled: !plan.archive.length, onClick: onArchive }, 'archive'),
              jsx(Pill, { size: 'tile', icon: 'clock', label: 'Later', disabled: !plan.later.length, onClick: onLater }, 'later'),
              jsx(Pill, { size: 'tile', icon: plan.pinTo ? 'pin' : 'pinned', label: plan.pinTo ? 'Pin' : 'Unpin', disabled: !plan.pin.length, onClick: onPin }, 'pin'),
              plan.unarchive.length ? jsx(Pill, { size: 'tile', icon: 'discard', label: 'Unarchive', onClick: onUnarchive }, 'unarchive') : null
            ]
          })
    ]
  })
}

/**
 * D: agents and folders fold into one line under the search. It shows who
 * and what is picked; a click opens the filter panel. `hiddenWaiting`: rows
 * waiting for you that the filter hides, so they are never missed.
 */
function FilterLine({ agents, summary, filtered, hiddenWaiting, open, onToggle, onClear }) {
  const [hover, setHover] = useState(false)
  const stack = agents.slice(0, 3)
  return jsxs('div', {
    style: { display: 'flex', alignItems: 'center', gap: 4, padding: '0 10px 6px 12px' },
    children: [
      jsxs('button', {
        type: 'button',
        'data-session-inbox-filter': filtered ? 'on' : 'off',
        'aria-expanded': open,
        title: open ? 'Close the filter' : 'Filter by agent or folder',
        onClick: onToggle,
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => setHover(false),
        style: {
          flex: 1,
          minWidth: 0,
          height: 30,
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: stack.length ? '0 10px 0 4px' : '0 10px',
          borderRadius: 15,
          border: 'none',
          cursor: 'pointer',
          fontSize: 12.5,
          color: filtered ? 'var(--ui-text-primary)' : 'var(--ui-text-secondary)',
          background: open || hover || filtered ? 'var(--ui-control-active-background)' : 'var(--ui-control-hover-background)'
        },
        children: [
          stack.length
            ? jsx('span', {
                style: { display: 'flex', flex: 'none' },
                children: stack.map((a, i) =>
                  jsx(
                    'span',
                    {
                      style: { display: 'inline-grid', marginLeft: i ? -6 : 0, borderRadius: '50%', boxShadow: '0 0 0 2px var(--ui-control-active-background)' },
                      children: jsx(AgentPic, { profile: a.profile, agent: a.agent, connectionId: a.connectionId, size: 22 })
                    },
                    a.agent
                  )
                )
              })
            : jsx(Codicon, { name: 'filter', size: 14 }),
          jsx('span', {
            'data-session-inbox-filter-text': true,
            style: { flex: 1, minWidth: 0, textAlign: 'left', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            children: summary
          }),
          hiddenWaiting > 0
            ? jsx('span', {
                'data-session-inbox-filter-waiting': hiddenWaiting,
                title: `${hiddenWaiting} waiting for you outside this filter`,
                style: {
                  minWidth: 16,
                  height: 16,
                  padding: '0 4px',
                  boxSizing: 'border-box',
                  borderRadius: 8,
                  fontSize: 10,
                  fontWeight: 700,
                  display: 'grid',
                  placeItems: 'center',
                  flex: 'none',
                  color: '#111',
                  background: TONE.needs
                },
                children: hiddenWaiting
              })
            : null,
          jsx(Codicon, { name: open ? 'chevron-up' : 'chevron-down', size: 14 })
        ]
      }),
      filtered ? jsx(RowButton, { icon: 'close', label: 'Clear the filter', onClick: onClear }) : null
    ]
  })
}

/**
 * The filter panel under the filter line: every agent (most used first, with
 * what waits on you) and every folder. Click to pick, click again to drop;
 * "All" clears that half. "Show or hide agents..." opens the agents list.
 */
function FilterPanel({ agents, folders, pickedAgents, pickedFolders, waitingFor, measureRef, grid, onAgent, onAllAgents, onFolder, onAllFolders, onManage, onClose }) {
  const cell = grid.size
  const caption = text => jsx('div', { style: { padding: '8px 12px 6px', fontSize: 11, color: 'var(--ui-text-tertiary)' }, children: text })
  return jsxs('div', {
    'data-session-inbox-filter-panel': true,
    style: { borderTop: '1px solid var(--ui-stroke-tertiary)', borderBottom: '1px solid var(--ui-stroke-tertiary)', marginBottom: 4, maxHeight: 380, overflowY: 'auto' },
    children: [
      caption('Agents'),
      jsxs('div', {
        'data-session-inbox-chips': 'agents',
        ref: measureRef,
        style: { ...filterGrid(grid), padding: '0 12px' },
        children: [
          jsx(TextButton, { label: 'All', title: 'All agents', cells: 1, size: cell, on: pickedAgents.length === 0, onClick: onAllAgents }, '__all'),
          ...agents.map(a =>
            jsx(
              AgentFilter,
              { agent: a.agent, profile: a.profile, connectionId: a.connectionId, size: cell, on: pickedAgents.includes(a.agent), count: waitingFor(a.agent), onClick: () => onAgent(a.agent) },
              a.agent
            )
          )
        ]
      }),
      folders.length ? caption('Folders') : null,
      folders.length
        ? jsxs('div', {
            'data-session-inbox-chips': 'folders',
            style: { ...filterGrid(grid), padding: '0 12px' },
            children: [
              jsx(TextButton, { label: 'All', title: 'All folders', cells: 1, size: cell, on: pickedFolders.length === 0, onClick: onAllFolders }, '__all'),
              ...folders.map(f => jsx(FolderFilter, { folder: f, size: cell, on: pickedFolders.includes(f.path), onClick: () => onFolder(f.path) }, f.path))
            ]
          })
        : null,
      jsxs('div', {
        style: { display: 'flex', alignItems: 'center', gap: 6, padding: '10px 12px 8px' },
        children: [
          jsx('span', { style: { flex: 1 } }),
          jsx(TextButton, { label: 'Show or hide agents…', title: 'Choose which agents this Inbox lists', onClick: onManage }),
          jsx(TextButton, { label: 'Done', on: true, onClick: onClose })
        ]
      })
    ]
  })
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
  const grants = useValue($grants)
  const focusedId = useValue(host.state.focusedStoredSessionId)
  const [query, setQuery] = useState('')
  const [limits, setLimits] = useState({ earlier: SHELF_BATCH, settled: SHELF_BATCH })
  const [confirm, setConfirm] = useState(null) // { label, rows } waiting for a yes
  const [pinOverrides, setPinOverrides] = useState({})
  const [newOpen, setNewOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false) // the Refresh button's spin
  const [filterEl, setFilterEl] = useState(null) // the agents grid of the filter panel, measured for its cells
  const [filterWidth, setFilterWidth] = useState(0)
  useEffect(() => {
    if (!filterEl || typeof ResizeObserver === 'undefined') return undefined
    const measure = () => setFilterWidth(Math.floor(filterEl.getBoundingClientRect().width) - 24) // minus 12px padding each side
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(filterEl)
    return () => ro.disconnect()
  }, [filterEl])
  const [selectedKey, setSelectedKey] = useState(null) // the clicked row: its big buttons show
  const [laterRows, setLaterRows] = useState(null) // the rows whose Later sheet is open
  const [picking, setPicking] = useState(false) // select mode: a click picks a row
  const [picked, setPicked] = useState([]) // keys picked in select mode
  const [anchor, setAnchor] = useState(null) // the last picked key: a shift-click range starts here
  const [filterView, setFilterView] = useState(null) // under the filter line: null, 'filter' (the panel) or 'agents' (show/hide list)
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
    () => buildRows(results, { read, focusedKey, pinOverrides, scheduled: scheduledMap, settled: settledMap, nowMs: now }),
    [results, read, focusedKey, pinOverrides, scheduledMap, settledMap, now]
  )
  // buildRows already leaves out what is archived here. Agents hidden from
  // the Inbox are left out of every list (Hermes keeps their sessions).
  const hidden = prefs.hidden || []
  const rows = useMemo(() => withoutHidden(listed, hidden), [listed, hidden])
  // A record whose session is listed again is spent (see settledBack): never twice.
  const settledAll = useMemo(() => settledRows(settledMap, new Set(listed.map(r => r.key))), [settledMap, listed])
  const settled = useMemo(() => withoutHidden(settledAll, hidden), [settledAll, hidden])

  // You worked in a session archived here: it is back in the list as it is.
  // A session an older version archived in Hermes and that was un-archived
  // there is listed again too. Either way the Archived record is spent.
  useEffect(() => {
    if (!q.data) return
    const map = $settled.get()
    const { revived, cleared } = settledBack(map, listed)
    if (!revived.length && !cleared.length) return
    saveSettled(removeSettled(map, [...revived, ...cleared]))
    if (revived.length) showToast(revived.length === 1 ? 'You replied: back from Archived' : `You replied: ${revived.length} back from Archived`)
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
    const keys = new Set(listed.map(r => r.key))
    const pruned = pruneReadState($read.get(), keys)
    if (Object.keys(pruned.ids).length !== Object.keys($read.get().ids).length) saveRead(pruned)
  }, [q.dataUpdatedAt]) // eslint-disable-line react-hooks/exhaustive-deps

  const agentsPresent = useMemo(() => {
    const names = []
    for (const r of results) {
      const a = agentKey(r.profile, r.route)
      if (!names.some(n => n.agent === a)) names.push({ agent: a, profile: r.profile, connectionId: r.route?.connectionId || 'local' })
    }
    return names
  }, [results])
  const agentsShown = useMemo(
    () => agentOrder(agentsPresent.filter(a => !hidden.includes(a.agent)), listed, Date.now()),
    [agentsPresent, hidden, listed]
  )

  const folderList = useMemo(() => collectFolders([...rows, ...settled], addedFolders), [rows, settled, addedFolders])
  // Folder pictures: read through ctx.files, only inside folders the user
  // granted. The grant list is read again with each refresh (it can be
  // revoked in Settings).
  const iconKey = folderList.map(f => f.path).join('\n')
  const grantKey = grants.map(g => g.id).join('\n')
  useEffect(() => {
    let live = true
    loadGrants().then(() => live && ensureIcons(folderList.map(f => f.path)))
    return () => {
      live = false
    }
  }, [iconKey, grantKey, q.dataUpdatedAt]) // eslint-disable-line react-hooks/exhaustive-deps
  // Agents the plus button can start a session for: every reachable route.
  const startAgents = useMemo(
    () =>
      results
        .filter(r => r.route)
        .map(r => ({ agent: agentKey(r.profile, r.route), profile: r.profile, route: r.route }))
        .filter((a, i, all) => all.findIndex(b => b.agent === a.agent) === i),
    [results]
  )

  const visible = filterRows(rows, { agents: prefs.agents, folders: prefs.folders, query })
  const visibleSettled = filterRows(settled, { agents: prefs.agents, folders: prefs.folders, query })
  const shelves = groupShelves(visible, { doneSince, settled: visibleSettled })
  const shelf = id => shelves.find(sh => sh.id === id)?.rows || []
  // Typing in search: one list of every match, grouped by where it lives
  // (Ready, Working, Scheduled, Earlier, Archived), all open. The bottom
  // block steps aside until the search is cleared.
  const searching = query.trim().length > 0
  const sections = searching ? searchSections(shelves, limits) : []
  const outsideFilter = searching ? matchesOutsideFilter([...rows, ...settled], { agents: prefs.agents, folders: prefs.folders, query }) : 0
  const unavailable = results.filter(r => !r.ok && !hidden.includes(agentKey(r.profile, r.route)))
  const waitingFor = agent => rows.filter(r => r.agent === agent && (r.status === 'needs' || r.due)).length

  // ---- select mode ----------------------------------------------------------
  // Rows on screen, top to bottom: Ready, then the open bottom group as far
  // as it is shown (or, while searching, every result shown). Shift-click
  // ranges and "All" work on these.
  const openShelf = DOCK_IDS.find(id => prefs.dockOpen === id) || null
  const shownIn = id => {
    const list = shelf(id)
    return id === 'earlier' || id === 'settled' ? list.slice(0, limits[id]) : list
  }
  const shownRows = q.isLoading
    ? []
    : searching
      ? sections.flatMap(s => s.shown)
      : [...shelf('ready'), ...shelf('inbox'), ...(openShelf ? shownIn(openShelf) : [])]
  const pickedSet = new Set(picked)
  const pickedRows = shownRows.filter(r => pickedSet.has(r.key))
  const plan = bulkPlan(pickedRows)

  const endPick = () => {
    setPicking(false)
    setPicked([])
    setAnchor(null)
  }

  const beginPick = () => {
    setPicking(true)
    setSelectedKey(null)
    setNewOpen(false)
    setFilterView(null)
  }

  // Click toggles one row; shift-click adds the range from the last pick (or
  // from the clicked row, outside select mode). Shift, Cmd or Ctrl on a row
  // starts select mode.
  const pickRow = (row, e) => {
    if (e?.shiftKey) {
      const from = anchor ?? (picking ? null : selectedKey)
      const keys = rangeKeys(shownRows.map(r => r.key), from, row.key)
      setPicked(p => [...new Set([...(picking ? p : []), ...keys])])
    } else {
      setPicked(p => {
        const cur = picking ? p : []
        return cur.includes(row.key) ? cur.filter(k => k !== row.key) : [...cur, row.key]
      })
    }
    setAnchor(row.key)
    if (!picking) beginPick()
  }

  const startPick = row => {
    beginPick()
    setPicked(row ? [row.key] : [])
    setAnchor(row ? row.key : null)
  }

  // Esc leaves select mode, or closes the filter panel.
  useEffect(() => {
    if ((!picking && !filterView) || typeof window === 'undefined') return undefined
    const onKey = e => {
      if (e.key !== 'Escape') return
      if (picking) endPick()
      else setFilterView(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [picking, filterView]) // eslint-disable-line react-hooks/exhaustive-deps

  const open = async (row, e) => {
    if (picking || e?.shiftKey || e?.metaKey || e?.ctrlKey) {
      pickRow(row, e)
      return
    }
    setSelectedKey(row.key)
    saveRead(markRowsRead($read.get(), [row], Date.now()))
    // A scheduled job's result: opening it reads it, in core's Inbox too.
    if (row.inbox?.unread) void markInboxRead(row)
    try {
      const route = await routeFor(row)
      await host.openSession(row.id, { profile: route?.targetProfile || row.profile, route: route || undefined })
    } catch (e) {
      host.notifyError?.(e, 'Inbox: could not open that session')
    }
  }

  // Archive = a mark kept here at once, then the same archive in Hermes, so
  // Chats and the phone hide it too. Opening a row never archives it.
  const settle = async list => {
    const targets = list.filter(r => canSettle(r))
    if (!targets.length) return
    saveSettled(addSettled($settled.get(), targets, Date.now()))
    // An archived session has no Later date any more.
    const parked = targets.filter(r => r.key in $scheduled.get())
    if (parked.length) saveScheduled(removeScheduled($scheduled.get(), parked.map(r => r.key)))
    void syncHermes(targets, true)
  }

  // Archive or un-archive rows in Hermes, one queued task. Desktop may need
  // to open a session first; the chat you had open is opened again after.
  // Returns the keys that worked.
  const syncHermes = (list, archived) =>
    queueHermes(async () => {
      const before = { id: host.state.focusedStoredSessionId?.get?.() || null, profile: host.state.focusedSessionProfile?.get?.() || null }
      let opened = false
      const ok = []
      const failed = []
      for (const r of list) {
        const res = await setArchivedInHermes(r, archived, { onOpen: () => { opened = true } })
        if (res === 'done' || res === 'gone') ok.push(r.key)
        else failed.push(res)
      }
      if (archived && ok.length) saveSettled(markInHermes($settled.get(), ok, Date.now()))
      if (opened && before.id && !list.some(r => r.id === before.id)) {
        try {
          const back = rows.find(r => r.id === before.id)
          const route = back ? await routeFor(back) : null
          await host.openSession(before.id, { profile: route?.targetProfile || before.profile || undefined, route: route || undefined })
        } catch {
          /* the archive worked; only the way back failed */
        }
      }
      if (failed.length) {
        host.notifyError?.(
          new Error(failed[0]),
          archived
            ? `Inbox: ${failed.length === 1 ? 'one session stays' : `${failed.length} sessions stay`} archived here only; Chats still shows ${failed.length === 1 ? 'it' : 'them'}.`
            : 'Inbox: could not unarchive that session in Hermes. Unarchive it from the Hermes sidebar and it comes back here.'
        )
      }
      queryClient.invalidateQueries({ queryKey: QUERY_KEY })
      return ok
    })

  // Unarchive: in Hermes first, then the mark here. A row Hermes refused keeps its mark.
  const unsettleMany = async keys => {
    const map = $settled.get()
    const recs = keys.map(k => map[k]).filter(Boolean)
    if (!recs.length) return
    const ok = await syncHermes(recs, false)
    saveSettled(removeSettled($settled.get(), ok))
  }

  const unsettle = rec => unsettleMany([rec.key])

  // One row gets an Undo; many do not (they ask first).
  const settleRows = async list => {
    await settle(list)
    if (list.length === 1 && list[0].key in $settled.get()) showToast('Archived', () => unsettle(list[0]))
  }

  // Later: park sessions until a date. Same sessions in Hermes; only the date is kept here.
  const later = (list, at) => {
    const before = $scheduled.get()
    const t = Date.now()
    let next = before
    for (const r of list) next = addScheduled(next, r, at, t)
    saveScheduled(next)
    setLaterRows(null)
    setSelectedKey(k => (list.some(r => r.key === k) ? null : k))
    if (picking) endPick()
    const when = formatWhen(at, t)
    showToast(list.length === 1 ? `Back to you ${when}` : `${list.length} back to you ${when}`, () => {
      const cur = { ...$scheduled.get() }
      for (const r of list) {
        if (before[r.key]) cur[r.key] = before[r.key]
        else delete cur[r.key]
      }
      saveScheduled(cur)
    })
  }

  // The select bar's buttons. Rows that cannot take the action are skipped.
  const bulkArchive = async () => {
    const list = plan.archive
    if (!list.length) return
    const prevSched = $scheduled.get()
    const parkedKeys = list.map(r => r.key).filter(k => k in prevSched)
    const skipped = pickedRows.length - list.length
    await settle(list)
    endPick()
    showToast(`Archived ${list.length}${skipped ? ` · ${skipped} skipped` : ''}`, () => {
      void unsettleMany(list.map(r => r.key))
      if (parkedKeys.length) saveScheduled({ ...$scheduled.get(), ...Object.fromEntries(parkedKeys.map(k => [k, prevSched[k]])) })
    })
  }

  const bulkLater = () => {
    if (plan.later.length) setLaterRows(plan.later)
  }

  const setPins = (list, to) => {
    for (const r of list) host.sessions.pin(r.id, to)
    setPinOverrides(p => ({ ...p, ...Object.fromEntries(list.map(r => [r.key, to])) }))
  }

  const bulkPin = () => {
    const { pin: list, pinTo } = plan
    if (!list.length) return
    setPins(list, pinTo)
    endPick()
    showToast(`${pinTo ? 'Pinned' : 'Unpinned'} ${list.length}`, () => setPins(list, !pinTo))
  }

  const bulkUnarchive = async () => {
    const list = plan.unarchive
    if (!list.length) return
    endPick()
    await unsettleMany(list.map(r => r.key))
    showToast(list.length === 1 ? 'Unarchived' : `Unarchived ${list.length}`)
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

  const askSettleAll = (label, list) => {
    const targets = list.filter(r => canSettle(r, { bulk: true, focusedKey }))
    if (targets.length) setConfirm({ label, rows: targets })
  }

  const addFolder = async typedPath => {
    let path = typeof typedPath === 'string' ? typedPath : ''
    if (!path) {
      const files = CTX?.files
      if (!files?.requestFolder) return 'type'
      const picked = await files.requestFolder()
      // No system picker in this build (the web app): type the path instead.
      if (picked && !picked.ok && picked.error === 'unavailable') return 'type'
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

  // Project pictures: the user grants a folder (say the one that holds the
  // projects); the Inbox reads folder-icon.* inside it. The grant stays until
  // it is revoked in Settings.
  const grantPictures = async () => {
    const files = CTX?.files
    if (!files?.requestFolder) return
    const picked = await files.requestFolder()
    if (!picked?.ok || !picked.folder) {
      if (picked && !picked.ok && picked.message && !/cancel|unavailable/i.test(`${picked.error} ${picked.message}`)) {
        host.notifyError?.(new Error(picked.message), 'Inbox: could not use that folder for pictures')
      }
      return
    }
    // Folders with no picture so far are looked at again.
    saveIcons(Object.fromEntries(Object.entries($icons.get()).filter(([, v]) => v.url)))
    await loadGrants()
  }

  // Plan A: create the session with the folder, then open it. Plan B (when that
  // fails): open a plain new chat for the agent and say so.
  const startNew = async (folderPath, agent) => {
    try {
      await startSession(folderPath, agent.route)
      saveFolders(markFolderUsed($folders.get(), folderPath, agent.agent, Date.now()))
      setNewOpen(false)
    } catch (e) {
      host.notifyError?.(e, `Inbox: could not start ${agentLabel(agent.agent)} in ${folderName(folderPath)}. Opened a plain new chat instead; pick the folder there.`)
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

  const toggleHiddenAgent = agent => {
    const patch = toggleHidden($prefs.get(), agent, agentsPresent.map(a => a.agent))
    if (patch) savePrefs(patch)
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
      jsx(IconButton, {
        icon: 'add',
        label: 'New session',
        onClick: () => {
          setNewOpen(o => !o)
          setFilterView(null)
        },
        active: newOpen
      }),
      jsx(IconButton, { icon: 'refresh', label: refreshing ? 'Refreshing' : 'Refresh', busy: refreshing, onClick: refreshNow })
    ]
  })

  // D: agents and folders fold into one filter line; a click opens the
  // panel with every agent and folder (one grid, sized to the panel).
  const grid = filterLayout(filterWidth, agentsShown.length + 1)
  const pickedAgentList = agentsShown.filter(a => prefs.agents.includes(a.agent))
  const chipFolders = folderList.filter(f => f.count > 0)
  const pickedFolderNames = prefs.folders.map(folderName)
  const filtered = prefs.agents.length > 0 || prefs.folders.length > 0
  // Waiting for you (a question, an approval or a due date) but hidden by
  // the filter: counted on the line, so it is never missed.
  const isWaiting = r => r.status === 'needs' || r.due
  const hiddenWaiting = filtered ? rows.filter(isWaiting).length - filterRows(rows, { agents: prefs.agents, folders: prefs.folders }).filter(isWaiting).length : 0
  const filterLine = jsx(FilterLine, {
    agents: pickedAgentList,
    summary: filterSummary(pickedAgentList.map(a => agentLabel(a.agent)), pickedFolderNames),
    filtered,
    hiddenWaiting,
    open: filterView !== null,
    onToggle: () => {
      setFilterView(v => (v ? null : 'filter'))
      setNewOpen(false)
    },
    onClear: () => savePrefs({ agents: [], folders: [] })
  })
  const filterPanel =
    filterView === 'filter'
      ? jsx(FilterPanel, {
          agents: agentsShown,
          folders: chipFolders,
          pickedAgents: prefs.agents,
          pickedFolders: prefs.folders,
          waitingFor,
          measureRef: setFilterEl,
          grid,
          onAgent: toggleAgent,
          onAllAgents: () => savePrefs({ agents: [] }),
          onFolder: toggleFolder,
          onAllFolders: () => savePrefs({ folders: [] }),
          onManage: () => setFilterView('agents'),
          onClose: () => setFilterView(null)
        })
      : null

  const newPanel = newOpen
    ? jsx(NewSessionPanel, {
        folders: folderList,
        agents: startAgents,
        canPick: Boolean(CTX?.files?.requestFolder),
        grants,
        onPictures: grantPictures,
        onClose: () => setNewOpen(false),
        onAdd: addFolder,
        onRemove: path => saveFolders(removeFolderRecord($folders.get(), path)),
        onStart: startNew
      })
    : null

  const agentsPanel =
    filterView === 'agents'
      ? jsx(AgentsPanel, { agents: agentsPresent, hidden, onToggle: toggleHiddenAgent, onClose: () => setFilterView('filter') })
      : null

  const selectBar = picking
    ? jsx(SelectBar, {
        count: pickedRows.length,
        total: shownRows.length,
        plan,
        onAll: () => setPicked(shownRows.map(r => r.key)),
        onNone: () => setPicked([]),
        onDone: endPick,
        onArchive: bulkArchive,
        onLater: bulkLater,
        onPin: bulkPin,
        onUnarchive: bulkUnarchive
      })
    : null

  const notes = []
  if (unavailable.length) {
    notes.push(
      jsx(
        'div',
        {
          title: unavailable.map(u => `${agentLabel(agentKey(u.profile, u.route))}: ${u.error}`).join('\n'),
          style: { padding: '2px 14px 6px', fontSize: 11, color: 'var(--ui-text-tertiary)' },
          children: unavailable.map(u => `${agentLabel(agentKey(u.profile, u.route))}: unavailable`).join(' · ')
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
        picking,
        picked: pickedSet.has(row.key),
        onOpen: open,
        onPin: pin,
        onSettle: settleRows,
        onUnsettle: unsettle,
        onLater: r => setLaterRows([r]),
        onWake: wake,
        onClearDate: unschedule,
        onStartPick: startPick
      },
      row.key
    )

  const note = text => jsx('div', { style: { padding: 14, fontSize: 12, color: 'var(--ui-text-tertiary)' }, children: text })

  // "Show N more" under Earlier and Archived (folded groups and search results).
  const moreButton = (id, more) =>
    jsx(
      'button',
      {
        type: 'button',
        onClick: () => setLimits(l => ({ ...l, [id]: l[id] + SHELF_BATCH })),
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
      `more-${id}`
    )

  const outsideNote = outsideFilter > 0 ? `${outsideFilter} more outside the filter` : ''

  // ---- Inbox: results of scheduled jobs, under Ready for you ----------------
  const inboxRows = shelf('inbox')
  const inboxNew = inboxRows.filter(r => r.inbox?.unread).length
  const inboxReadTargets = inboxRows.filter(r => !r.inbox?.unread && canSettle(r, { bulk: true, focusedKey }))
  const inboxBlock = inboxRows.length
    ? [
        jsxs(
          'div',
          {
            'data-session-inbox-shelf': 'inbox',
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              minHeight: 40,
              marginTop: 6,
              padding: '0 12px 0 8px',
              fontSize: 13,
              color: 'var(--ui-text-secondary)',
              borderTop: '1px solid var(--ui-stroke-tertiary)'
            },
            children: [
              jsx('span', { style: { width: 24, flex: 'none', display: 'grid', placeItems: 'center' }, children: jsx(Codicon, { name: 'mail', size: 14 }) }),
              jsx('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, children: 'Inbox' }),
              jsx('span', { style: { color: 'var(--ui-text-tertiary)' }, children: inboxRows.length }),
              inboxNew > 0 ? jsx('span', { style: { flex: 'none', fontSize: 12, color: TONE.working }, children: `${inboxNew} new` }) : null,
              !picking && inboxReadTargets.length > 0
                ? jsx('span', {
                    style: { marginLeft: 'auto', display: 'inline-flex', flex: 'none' },
                    children: jsx(Pill, {
                      size: 'md',
                      icon: 'archive',
                      label: `Archive ${inboxReadTargets.length} read`,
                      text: `${inboxReadTargets.length} read`,
                      onClick: () => askSettleAll('Inbox', inboxReadTargets)
                    })
                  })
                : null
            ]
          },
          'inbox-head'
        ),
        ...inboxRows.map(row => renderRow(row, false))
      ]
    : []

  // ---- top block: Ready for you --------------------------------------------
  const ready = shelf('ready')
  const doneTargets = ready.filter(r => isDoneRow(r, doneSince) && !r.due && canSettle(r, { bulk: true, focusedKey }))
  let readyBody
  if (q.isLoading) {
    readyBody = note('Loading sessions…')
  } else if (q.error && !q.data) {
    readyBody = note(`Could not load sessions: ${errText(q.error)}`)
  } else if (!shelves.length) {
    readyBody = note(
      query || prefs.agents.length || prefs.folders.length ? `No sessions match.${outsideNote ? ` ${outsideNote}.` : ''}` : 'No sessions yet.'
    )
  } else if (searching) {
    // Search results: how many, then each place with its hits.
    const found = sections.reduce((n, s) => n + s.rows.length, 0)
    readyBody = [
      jsxs(
        'div',
        {
          'data-session-inbox-results': found,
          style: { display: 'flex', alignItems: 'center', gap: 8, minHeight: 40, padding: '0 12px 0 8px', fontSize: 13, color: 'var(--ui-text-secondary)' },
          children: [
            jsx(IconButton, { icon: 'checklist', label: picking ? 'Done selecting' : 'Select', size: 24, active: picking, onClick: () => (picking ? endPick() : startPick(null)) }),
            jsx('span', { style: { flex: 'none' }, children: found === 1 ? '1 found' : `${found} found` }),
            outsideNote
              ? jsx('span', {
                  'data-session-inbox-outside-filter': outsideFilter,
                  title: 'These match too, but the agent or folder filter hides them. Clear the filter to see them.',
                  style: { marginLeft: 'auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12, color: 'var(--ui-text-tertiary)' },
                  children: outsideNote
                })
              : null
          ]
        },
        'results-head'
      ),
      ...sections.map(sec =>
        jsxs(
          'div',
          {
            'data-session-inbox-shelf': sec.id,
            children: [
              jsx(SectionHeader, { id: sec.id, label: sec.label, count: sec.rows.length }),
              ...sec.shown.map(row => renderRow(row, sec.id === 'earlier' || sec.id === 'settled')),
              sec.more > 0 ? moreButton(sec.id, sec.more) : null
            ]
          },
          `results-${sec.id}`
        )
      )
    ]
  } else {
    readyBody = [
      jsxs(
        'div',
        {
          'data-session-inbox-shelf': 'ready',
          style: { display: 'flex', alignItems: 'center', gap: 8, minHeight: 40, padding: '0 12px 0 8px', fontSize: 13, color: 'var(--ui-text-secondary)' },
          children: [
            // Select sits in the rows' icon column, right above the checks it
            // turns on, so you can go straight down the list picking.
            jsx(IconButton, { icon: 'checklist', label: picking ? 'Done selecting' : 'Select', size: 24, active: picking, onClick: () => (picking ? endPick() : startPick(null)) }),
            jsx('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, children: 'Ready for you' }),
            jsx('span', { style: { color: 'var(--ui-text-tertiary)' }, children: ready.length }),
            !picking && doneTargets.length > 0
              ? jsx('span', {
                  style: { marginLeft: 'auto', display: 'inline-flex', flex: 'none' },
                  // Short text so it fits next to Select in a narrow sidebar;
                  // the tooltip and screen readers get the whole label.
                  children: jsx(Pill, {
                    size: 'md',
                    icon: 'archive',
                    label: `Archive ${doneTargets.length} done`,
                    text: `${doneTargets.length} done`,
                    onClick: () => askSettleAll('Done', doneTargets)
                  })
                })
              : null
          ]
        },
        'ready-head'
      ),
      ...(ready.length ? ready.map(row => renderRow(row, false)) : [jsx('div', { children: note('Nothing waiting for you.') }, 'empty')]),
      ...inboxBlock
    ]
  }

  // ---- bottom block: Working, Scheduled, Earlier, Archived -------------------
  const dockGroups = DOCK_IDS.map(id => shelves.find(sh => sh.id === id)).filter(Boolean)
  const dockOpen = id => prefs.dockOpen === id
  const dock = !q.isLoading && !searching && dockGroups.length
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
                isOpen && more > 0 ? moreButton(sh.id, more) : null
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
    title: confirm
      ? confirm.label === 'Inbox'
        ? `Archive ${confirm.rows.length} read results?`
        : `Archive ${confirm.rows.length} ${confirm.label === 'Done' ? 'done' : 'earlier'} sessions?`
      : '',
    description:
      'They move to Archived, here and in Hermes Chats. Unarchive brings them back. Nothing is deleted.',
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
      // Select mode: the select bar takes the search line's place at the top.
      selectBar || topBar,
      picking ? null : filterLine,
      newPanel,
      filterPanel,
      agentsPanel,
      ...notes,
      // The work area takes all the room that is left, so the bottom block
      // stays at the bottom however few sessions are waiting.
      jsx('div', { style: { flex: 1, minHeight: 0, overflowY: 'auto', paddingBottom: 8 }, children: readyBody }),
      dock,
      confirmDialog,
      toast ? jsx(Toast, { text: toast.text, onUndo: toast.undo, onClose: () => setToast(null) }) : null,
      laterRows ? jsx(LaterSheet, { count: laterRows.length, now, onPick: at => later(laterRows, at), onClose: () => setLaterRows(null) }) : null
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
    void loadGrants()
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
