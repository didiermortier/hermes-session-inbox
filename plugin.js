/**
 * Session Inbox - one flat list of sessions from every Hermes profile.
 *
 * A read-only Hermes Desktop plugin. It docks an "Inbox" tab into the left
 * Sessions zone (beside Chats) and lists every profile's sessions as one list,
 * grouped into shelves: Needs you, Working, Done (unread), Pinned, Settled.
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
 * the Settled fold, the agent filter.
 *
 * MIT licence. Ideas (not code) from V1rgul/hermes-plugin-t3sidebar.
 */
import {
  Codicon,
  KEYBINDS_AREA,
  PALETTE_AREA,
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
const SETTLED_BATCH = 25
const LIST_TIMEOUT_MS = 10_000
const LIVE_TIMEOUT_MS = 6_000
const REFETCH_MS = 15_000
const EVENT_DEBOUNCE_MS = 3_000

// Sessions the desktop's own gateway hosts. When the live list answered, a
// session from one of these sources that is NOT in it is not running, so the
// backend's 5-minute "is_active" heuristic must not paint it as working.
const DESKTOP_SOURCES = new Set(['desktop', 'gui', 'webui', 'tui'])
// Never listed: subagent children belong to their parent's chat.
const HIDDEN_SOURCES = new Set(['subagent'])
// Scheduled-job runs: listed, but never claimed "unread" from local marks.
// Core's own Inbox (the rail icon) is where job results are announced.
const JOB_SOURCES = new Set(['cron'])

const SHELVES = [
  { id: 'needs', label: 'Needs you' },
  { id: 'working', label: 'Working' },
  { id: 'done', label: 'Done' },
  { id: 'pinned', label: 'Pinned' },
  { id: 'settled', label: 'Settled' }
]

// ---------------------------------------------------------------------------
// Pure logic (exported as `_internals` for the node tests)
// ---------------------------------------------------------------------------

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
 * Status of one session. Only facts, never guesses:
 *   needs   - the live list says a question or approval is waiting
 *   working - the live list says a turn is running, OR (for a session this
 *             desktop's gateway does not host) the backend flags it active:
 *             not ended and activity in the last 5 minutes
 *   unread  - new activity after the last read mark (see isUnread)
 *   idle    - everything else, including "unknown"
 */
export function deriveStatus(s, live) {
  if (live === 'waiting') return 'needs'
  if (live === 'working' || live === 'starting') return 'working'
  // A desktop-hosted session missing from the live list is not running (and
  // if the live list failed we cannot tell), so is_active only speaks for
  // sessions run by other processes: kanban workers, CLI, messaging, cron.
  if (!live && s.is_active && !DESKTOP_SOURCES.has(s.source)) return 'working'
  return 'idle'
}

/**
 * Unread = activity after the newest read mark.
 *   - core tracks it (last_read_at set): trust core's `unread`, minus our own
 *     "mark read" for that row
 *   - core never tracked it (kanban, CLI, messaging...): activity after the
 *     plugin's install/mark-all watermark or the row's own mark
 *   - job runs are never claimed unread by local marks
 */
export function isUnread(s, key, read) {
  const last = toMs(s.last_active || s.started_at)
  const mark = read.ids[key] || 0
  if (s.last_read_at != null) return Boolean(s.unread) && last > mark
  if (JOB_SOURCES.has(s.source)) return false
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
export function buildRows(results, { read, focusedKey = null, pinOverrides = {} } = {}) {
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
      let status = deriveStatus(s, liveById.get(s.id))
      if (status === 'idle' && key !== focusedKey && isUnread(s, key, read)) status = 'unread'
      const pinned = key in pinOverrides ? pinOverrides[key] : Boolean(s.pinned)
      rows.push({
        key,
        id: s.id,
        profile,
        agent: agentName(profile),
        route: r.route,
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

/** Agent chips + free-text search. `agents` empty = all. */
export function filterRows(rows, { agents = [], query = '' } = {}) {
  const want = new Set(agents)
  const q = query.trim().toLowerCase()
  return rows.filter(r => {
    if (want.size && !want.has(r.agent)) return false
    if (q && !`${r.title}\n${r.preview}\n${r.agent}`.toLowerCase().includes(q)) return false
    return true
  })
}

/** One shelf per row, in SHELVES order. Empty shelves are dropped. */
export function groupShelves(rows) {
  const by = { needs: [], working: [], done: [], pinned: [], settled: [] }
  for (const r of rows) {
    if (r.status === 'needs') by.needs.push(r)
    else if (r.status === 'working') by.working.push(r)
    else if (r.status === 'unread') by.done.push(r)
    else if (r.pinned) by.pinned.push(r)
    else by.settled.push(r)
  }
  return SHELVES.map(s => ({ ...s, rows: by[s.id] })).filter(s => s.rows.length > 0)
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
  groupShelves,
  isListable,
  isUnread,
  markRowsRead,
  parseReadState,
  pruneReadState,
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

// ---------------------------------------------------------------------------
// Plugin-scoped state (set in register, cleared on dispose)
// ---------------------------------------------------------------------------

let CTX = null
const $refresh = atom(0) // bumped by gateway events, debounced
const $read = atom(freshReadState(Date.now()))
const $prefs = atom({ settledOpen: true, agents: [] })

function loadState(ctx) {
  const now = Date.now()
  const rawRead = ctx.storage.get('read', null)
  const read = rawRead == null ? freshReadState(now) : parseReadState(rawRead, now)
  if (rawRead == null) ctx.storage.set('read', read)
  $read.set(read)
  const p = ctx.storage.get('prefs', null) || {}
  $prefs.set({ settledOpen: p.settledOpen !== false, agents: Array.isArray(p.agents) ? p.agents.filter(a => typeof a === 'string') : [] })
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

function AgentChip({ profile, agent }) {
  const c = agentColor(profile)
  return jsx('span', {
    'aria-hidden': true,
    style: {
      width: 18,
      height: 18,
      borderRadius: 5,
      display: 'grid',
      placeItems: 'center',
      fontSize: 10,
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

function Row({ row, now, focused, dim, onOpen, onPin }) {
  const [hover, setHover] = useState(false)
  return jsxs('div', {
    role: 'button',
    tabIndex: 0,
    'data-session-inbox-row': row.status,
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
      padding: '6px 12px 7px 14px',
      cursor: 'pointer',
      opacity: dim ? 0.62 : 1,
      background: focused
        ? 'var(--ui-row-active-background, var(--ui-control-active-background))'
        : hover
          ? 'var(--ui-row-hover-background, var(--ui-control-hover-background))'
          : 'transparent'
    },
    children: [
      jsxs('div', {
        style: { display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, color: 'var(--ui-text-secondary)' },
        children: [
          jsx(AgentChip, { profile: row.profile, agent: row.agent }),
          jsx('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, children: row.agent }),
          jsx('span', { style: { marginLeft: 'auto', flex: 'none', color: 'var(--ui-text-tertiary)' }, children: shortAge(row.lastActive, now) }),
          hover || row.pinned
            ? jsx('button', {
                type: 'button',
                title: row.pinned ? 'Unpin' : 'Pin',
                'aria-label': row.pinned ? 'Unpin' : 'Pin',
                onClick: e => {
                  e.stopPropagation()
                  onPin(row)
                },
                style: {
                  border: 'none',
                  background: 'transparent',
                  padding: 0,
                  cursor: 'pointer',
                  display: 'grid',
                  placeItems: 'center',
                  color: row.pinned ? 'var(--ui-text-secondary)' : 'var(--ui-text-tertiary)'
                },
                children: jsx(Codicon, { name: row.pinned ? 'pinned' : 'pin', size: 12 })
              })
            : null
        ]
      }),
      jsxs('div', {
        style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 3, fontSize: dim ? 12.5 : 13, color: 'var(--ui-text-primary)', minWidth: 0 },
        children: [
          jsx(StatusDot, { status: row.status }),
          jsx('span', {
            title: row.title,
            style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            children: row.title
          }),
          jsx(Badge, { status: row.status })
        ]
      })
    ]
  })
}

function ShelfHeader({ label, count, foldable, open, onToggle }) {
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
      padding: '12px 14px 4px',
      fontSize: 11,
      letterSpacing: 0.2,
      color: 'var(--ui-text-tertiary)',
      cursor: foldable ? 'pointer' : 'default',
      userSelect: 'none'
    },
    children: [
      foldable ? jsx(Codicon, { name: open ? 'chevron-down' : 'chevron-right', size: 11 }) : null,
      jsx('span', { children: label }),
      jsx('span', { style: { marginLeft: 'auto' }, children: count })
    ]
  })
}

function Chip({ label, on, onClick, color }) {
  return jsxs('button', {
    type: 'button',
    onClick,
    'aria-pressed': on,
    style: {
      fontSize: 11,
      padding: '2px 8px',
      borderRadius: 10,
      cursor: 'pointer',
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

function InboxPane() {
  const queryClient = useQueryClient()
  const refresh = useValue($refresh)
  const read = useValue($read)
  const prefs = useValue($prefs)
  const focusedId = useValue(host.state.focusedStoredSessionId)
  const [query, setQuery] = useState('')
  const [settledLimit, setSettledLimit] = useState(SETTLED_BATCH)
  const [pinOverrides, setPinOverrides] = useState({})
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

  // Ages tick once a minute.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(t)
  }, [])

  const results = q.data || []
  const focusedKey = focusedId ? focusedKeyNow() : null
  const rows = useMemo(
    () => buildRows(results, { read, focusedKey, pinOverrides }),
    [results, read, focusedKey, pinOverrides]
  )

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

  const visible = filterRows(rows, { agents: prefs.agents, query })
  const shelves = groupShelves(visible)
  const unavailable = results.filter(r => !r.ok)
  const attention = rows.filter(r => r.status === 'needs' || r.status === 'unread')

  const open = row => {
    saveRead(markRowsRead($read.get(), [row], Date.now()))
    host.openSession(row.id, { profile: row.route?.targetProfile || row.profile, route: row.route }).catch(e => {
      host.notifyError?.(e, 'Inbox: could not open that session')
    })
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
          jsx(IconButton, { icon: 'check-all', label: 'Mark all read', onClick: markAll }),
          jsx(IconButton, { icon: 'refresh', label: 'Refresh', onClick: () => q.refetch() })
        ]
      })
    ]
  })

  const search = jsx('div', {
    style: { padding: '4px 12px 4px 14px' },
    children: jsx(SearchField, { placeholder: 'Search sessions', value: query, onChange: setQuery, variant: 'box', 'aria-label': 'Search sessions' })
  })

  const chips = jsxs('div', {
    style: { display: 'flex', flexWrap: 'wrap', gap: 5, padding: '4px 12px 8px 14px' },
    children: [
      jsx(Chip, { label: 'All agents', on: prefs.agents.length === 0, onClick: () => savePrefs({ agents: [] }) }),
      ...agentsPresent.map(a =>
        jsx(Chip, { label: a.agent, on: prefs.agents.includes(a.agent), color: agentColor(a.profile), onClick: () => toggleAgent(a.agent) }, a.agent)
      )
    ]
  })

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
      children: query || prefs.agents.length ? 'No sessions match.' : 'No sessions yet.'
    })
  } else {
    body = shelves.map(shelf => {
      const settled = shelf.id === 'settled'
      const openShelf = !settled || prefs.settledOpen
      const shown = settled ? shelf.rows.slice(0, settledLimit) : shelf.rows
      const more = settled ? shelf.rows.length - shown.length : 0
      return jsxs(
        'div',
        {
          'data-session-inbox-shelf': shelf.id,
          children: [
            jsx(ShelfHeader, {
              label: shelf.label,
              count: shelf.rows.length,
              foldable: settled,
              open: openShelf,
              onToggle: () => savePrefs({ settledOpen: !prefs.settledOpen })
            }),
            ...(openShelf
              ? shown.map(row =>
                  jsx(
                    Row,
                    {
                      row,
                      now,
                      dim: settled,
                      focused: focusedKey === row.key,
                      onOpen: open,
                      onPin: pin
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
                    onClick: () => setSettledLimit(n => n + SETTLED_BATCH),
                    style: {
                      display: 'block',
                      border: 'none',
                      background: 'transparent',
                      cursor: 'pointer',
                      padding: '8px 14px',
                      fontSize: 12,
                      color: 'var(--ui-text-secondary)'
                    },
                    children: `Show ${Math.min(SETTLED_BATCH, more)} more`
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

  return jsxs('div', {
    'data-session-inbox': 'pane',
    className: 'h-full',
    style: { display: 'flex', flexDirection: 'column', minHeight: 0, height: '100%' },
    children: [
      header,
      search,
      chips,
      ...notes,
      jsx('div', { style: { flex: 1, minHeight: 0, overflowY: 'auto', paddingBottom: 10 }, children: body })
    ]
  })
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
  description: 'One flat list of sessions from every profile, as a tab beside Chats.',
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

    // Entry points. In the redesigned shell the Sessions zone hides its tab
    // strip while Chats is in front, so the Inbox tab is only visible once it
    // is the active tab: these open it from anywhere. The keybind toggles.
    const reveal = () => host.revealPane(PANE_ID)
    const toggle = () => {
      if (host.paneVisibility(PANE_ID).get()) host.revealPane('sessions')
      else reveal()
    }

    ctx.registerMany([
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
