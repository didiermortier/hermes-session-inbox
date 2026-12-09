// Pure-logic tests for plugin.js with a stubbed SDK.
// Run: node --import ./test/register-stubs.mjs --test test/
import assert from 'node:assert/strict'
import { test } from 'node:test'

import plugin, { _internals as L } from '../plugin.js'

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0)
const sec = ms => ms / 1000
const ago = min => sec(NOW - min * 60_000)

const route = profile => ({ connectionId: 'local', mode: 'local', primary: true, profile, targetProfile: profile })
const sess = (id, extra = {}) => ({
  id,
  title: `t-${id}`,
  preview: '',
  source: 'desktop',
  message_count: 4,
  last_active: ago(600),
  started_at: ago(700),
  last_read_at: null,
  unread: false,
  pinned: false,
  hidden: false,
  archived: false,
  is_active: false,
  ended_at: null,
  last_activity_at: null,
  last_activity_description: '',
  ...extra
})

test('plugin contract: id matches folder, register is a function', () => {
  assert.equal(plugin.id, 'session-inbox')
  assert.equal(typeof plugin.register, 'function')
})

test('agentName maps default to hermes', () => {
  assert.equal(L.agentName('default'), 'hermes')
  assert.equal(L.agentName(''), 'hermes')
  assert.equal(L.agentName('ops'), 'ops')
})

test('shortAge buckets', () => {
  assert.equal(L.shortAge(NOW - 10_000, NOW), 'now')
  assert.equal(L.shortAge(NOW - 5 * 60_000, NOW), '5m')
  assert.equal(L.shortAge(NOW - 3 * 3600_000, NOW), '3h')
  assert.equal(L.shortAge(NOW - 2 * 86400_000, NOW), '2d')
  assert.equal(L.shortAge(NOW - 15 * 86400_000, NOW), '2w')
  assert.equal(L.shortAge(NOW - 90 * 86400_000, NOW), '3mo')
  assert.equal(L.shortAge(NOW - 800 * 86400_000, NOW), '2y')
  assert.equal(L.shortAge(0, NOW), '')
})

// A turn in flight: the agent keeps an activity text and re-stamps it.
const running = (secondsAgo, extra = {}) => ({
  last_activity_at: sec(NOW) - secondsAgo,
  last_activity_description: 'receiving stream response',
  ...extra
})

test('deriveStatus uses live status first, never guesses for desktop sessions', () => {
  assert.equal(L.deriveStatus(sess('a'), 'waiting', NOW), 'needs')
  assert.equal(L.deriveStatus(sess('a'), 'working', NOW), 'working')
  assert.equal(L.deriveStatus(sess('a'), 'starting', NOW), 'working')
  assert.equal(L.deriveStatus(sess('a'), 'idle', NOW), 'idle')
  // desktop session, heartbeat fresh, live list does not hold it: idle
  assert.equal(L.deriveStatus(sess('a', running(10)), undefined, NOW), 'idle')
})

test('deriveStatus: a turn in another process is working only while its heartbeat is fresh', () => {
  const t = (src, extra) => L.deriveStatus(sess('a', { source: src, ...extra }), undefined, NOW)
  // running: text present, stamp 30s old
  assert.equal(t('acp', running(30)), 'working')
  assert.equal(t('kanban', running(30)), 'working')
  assert.equal(t('local', running(30)), 'working')
  // finished a minute ago: backend says is_active (5-min window) but the text was cleared
  assert.equal(t('acp', { is_active: true, last_activity_at: sec(NOW) - 60, last_activity_description: '' }), 'idle')
  assert.equal(t('kanban', { is_active: true, last_activity_at: sec(NOW) - 60, last_activity_description: null }), 'idle')
  // process died mid-turn: text left behind, but no heartbeat for over 3 minutes
  assert.equal(t('acp', running(181)), 'idle')
  assert.equal(t('acp', running(179)), 'working')
  // ended sessions are never running
  assert.equal(t('acp', running(5, { ended_at: sec(NOW) - 2 })), 'idle')
  // no stamp at all
  assert.equal(t('acp', { last_activity_description: 'x', last_activity_at: null }), 'idle')
})

test('isUnread: core-tracked rows follow core, untracked rows follow local marks', () => {
  const read = { since: NOW - 60 * 60_000, ids: {} }
  // core-tracked and unread
  assert.equal(L.isUnread(sess('a', { last_read_at: ago(900), unread: true }), 'k', read), true)
  // core-tracked, unread, but we marked it after its last activity
  assert.equal(L.isUnread(sess('a', { last_read_at: ago(900), unread: true }), 'k', { since: 0, ids: { k: NOW } }), false)
  // core-tracked and read
  assert.equal(L.isUnread(sess('a', { last_read_at: ago(1), unread: false, last_active: ago(5) }), 'k', read), false)
  // untracked, activity before install watermark: read
  assert.equal(L.isUnread(sess('a', { source: 'kanban', last_active: ago(120) }), 'k', read), false)
  // untracked, activity after install watermark: unread
  assert.equal(L.isUnread(sess('a', { source: 'kanban', last_active: ago(10) }), 'k', read), true)
  // untracked but individually marked after the activity: read
  assert.equal(L.isUnread(sess('a', { source: 'kanban', last_active: ago(10) }), 'k', { ...read, ids: { k: NOW - 60_000 } }), false)
})

test('isListable drops hidden, archived, subagents, kanban, cron, oneshot, internal children, empty sessions', () => {
  assert.equal(L.isListable(sess('a')), true)
  assert.equal(L.isListable(sess('a', { hidden: true })), false)
  assert.equal(L.isListable(sess('a', { archived: true })), false)
  assert.equal(L.isListable(sess('a', { source: 'subagent' })), false)
  assert.equal(L.isListable(sess('a', { source: 'kanban' })), false)
  assert.equal(L.isListable(sess('a', { source: 'cron' })), false)
  assert.equal(L.isListable(sess('a', { source: 'oneshot' })), false)
  assert.equal(L.isListable(sess('a', { source: 'acp' })), true)
  assert.equal(L.isListable(sess('a', { is_internal_child: true })), false)
  assert.equal(L.isListable(sess('a', { message_count: 0 })), false)
  assert.equal(L.isListable(null), false)
})

const fixture = () => [
  {
    ok: true,
    profile: 'default',
    route: route('default'),
    sessions: [
      sess('d1', { profile: 'default', last_active: ago(2) }),
      sess('d2', { profile: 'default', last_active: ago(30), last_read_at: ago(20), pinned: true }),
      sess('d3', { profile: 'default', last_active: ago(3000) }),
      sess('same', { profile: 'default', last_active: ago(4000) })
    ],
    live: [
      { session_key: 'd1', status: 'waiting' },
      { session_key: 'zz', status: 'working' }
    ]
  },
  {
    ok: true,
    profile: 'ops',
    route: route('ops'),
    sessions: [
      sess('o1', { profile: 'ops', source: 'acp', is_active: true, last_active: ago(1), ...running(20) }),
      sess('o2', { profile: 'ops', source: 'acp', last_active: ago(20) }),
      sess('same', { profile: 'ops', last_active: ago(5000) }),
      sess('o-sub', { profile: 'ops', source: 'subagent' })
    ],
    live: null
  },
  { ok: false, profile: 'researcher', route: route('researcher'), error: 'timed out' }
]

test('buildRows merges profiles, keys by profile, sorts by recency', () => {
  const read = { since: NOW - 60 * 60_000, ids: {} }
  const rows = L.buildRows(fixture(), { read, nowMs: NOW })
  assert.deepEqual(
    rows.map(r => r.key),
    [
      'local|ops|o1',
      'local|default|d1',
      'local|ops|o2',
      'local|default|d2',
      'local|default|d3',
      'local|default|same',
      'local|ops|same'
    ]
  )
  const by = Object.fromEntries(rows.map(r => [r.key, r]))
  assert.equal(by['local|default|d1'].status, 'needs')
  assert.equal(by['local|ops|o1'].status, 'working')
  assert.equal(by['local|ops|o2'].status, 'unread') // acp (non-desktop), finished after install
  assert.equal(by['local|default|d2'].status, 'idle')
  assert.equal(by['local|default|d1'].agent, 'hermes')
  assert.equal(by['local|ops|o2'].route.targetProfile, 'ops')
})

test('focused session is never unread; pin overrides win until refetch', () => {
  const read = { since: NOW - 60 * 60_000, ids: {} }
  const rows = L.buildRows(fixture(), { read, nowMs: NOW, focusedKey: 'local|ops|o2', pinOverrides: { 'local|default|d3': true } })
  const by = Object.fromEntries(rows.map(r => [r.key, r]))
  assert.equal(by['local|ops|o2'].status, 'idle')
  assert.equal(by['local|default|d3'].pinned, true)
})

test('groupShelves: order Needs, Done, Working, Pinned, Earlier, Settled; empty shelves dropped', () => {
  const read = { since: NOW - 60 * 60_000, ids: {} }
  const shelves = L.groupShelves(L.buildRows(fixture(), { read, nowMs: NOW }))
  assert.deepEqual(
    shelves.map(s => [s.id, s.rows.map(r => r.id)]),
    [
      ['needs', ['d1']],
      ['done', ['o2']],
      ['working', ['o1']],
      ['pinned', ['d2']],
      ['earlier', ['d3', 'same', 'same']]
    ]
  )
  const onlyIdle = L.groupShelves(L.buildRows(fixture(), { read, nowMs: NOW }).filter(r => r.status === 'idle' && !r.pinned))
  assert.deepEqual(onlyIdle.map(s => s.id), ['earlier'])
})

test('filterRows by agent chips and search', () => {
  const read = { since: NOW - 60 * 60_000, ids: {} }
  const rows = L.buildRows(fixture(), { read, nowMs: NOW })
  assert.equal(L.filterRows(rows, { agents: ['ops'] }).length, 3)
  assert.equal(L.filterRows(rows, { agents: ['hermes'] }).length, 4)
  assert.equal(L.filterRows(rows, { agents: ['hermes', 'ops'] }).length, 7)
  assert.deepEqual(L.filterRows(rows, { query: 'T-D2' }).map(r => r.id), ['d2'])
  assert.equal(L.filterRows(rows, { query: '   ' }).length, 7)
})

test('markRowsRead clears Done; mark-all moves the watermark', () => {
  const read = { since: NOW - 60 * 60_000, ids: {} }
  const rows = L.buildRows(fixture(), { read, nowMs: NOW })
  const unread = rows.filter(r => r.status === 'unread')
  const after = L.markRowsRead(read, unread, NOW, { all: true })
  assert.equal(after.since, NOW)
  const rows2 = L.buildRows(fixture(), { read: after, nowMs: NOW })
  assert.equal(rows2.filter(r => r.status === 'unread').length, 0)
  // single mark keeps the watermark
  const one = L.markRowsRead(read, [unread[0]], NOW)
  assert.equal(one.since, read.since)
})

test('read-state parse, fresh default, prune', () => {
  assert.deepEqual(L.parseReadState(null, NOW), { since: NOW, ids: {} })
  assert.deepEqual(L.parseReadState('{bad', NOW), { since: NOW, ids: {} })
  assert.deepEqual(L.parseReadState({ since: 5, ids: { a: 1 } }, NOW), { since: 5, ids: { a: 1 } })
  assert.deepEqual(L.parseReadState('{"since":5,"ids":{"a":1}}', NOW), { since: 5, ids: { a: 1 } })
  const pruned = L.pruneReadState({ since: 1, ids: { a: 1, b: 2, c: 3 } }, new Set(['a', 'c']))
  assert.deepEqual(pruned, { since: 1, ids: { a: 1, c: 3 } })
})

test('Done stays Done after you open it: finished after doneSince, until settled', () => {
  const read = { since: NOW - 60 * 60_000, ids: {} }
  // Mark everything read (opened): nothing may leave Done because of that.
  const rows = L.buildRows(fixture(), { read: { since: NOW, ids: {} }, nowMs: NOW })
  const doneSince = NOW - 3000 * 60_000 // 50h ago
  const shelves = L.groupShelves(rows, { doneSince })
  const ids = id => (shelves.find(s => s.id === id)?.rows || []).map(r => r.id)
  // d3 finished 3000 min ago = exactly doneSince, not after: Earlier. o2 (20 min ago) is Done though read.
  assert.ok(ids('done').includes('o2'))
  assert.ok(!ids('earlier').includes('o2'))
  assert.ok(ids('earlier').includes('d3'))
  // older than doneSince: Earlier
  assert.ok(ids('earlier').includes('same'))
  // pinned and live shelves are unaffected
  assert.deepEqual(ids('pinned'), ['d2'])
})

test('canSettle: single click may archive anything idle (even pinned or open); bulk skips pinned and open', () => {
  const row = (status, extra = {}) => ({ key: 'k', status, pinned: false, ...extra })
  // single, deliberate archive
  assert.equal(L.canSettle(row('idle')), true)
  assert.equal(L.canSettle(row('unread')), true)
  assert.equal(L.canSettle(row('idle', { pinned: true })), true)
  assert.equal(L.canSettle(row('idle')), true, 'the open session can be archived by a click')
  assert.equal(L.canSettle(row('working')), false)
  assert.equal(L.canSettle(row('needs')), false)
  assert.equal(L.canSettle(row('settled', { settled: true })), false)
  assert.equal(L.canSettle(null), false)
  // Archive all
  assert.equal(L.canSettle(row('idle'), { bulk: true }), true)
  assert.equal(L.canSettle(row('idle', { pinned: true }), { bulk: true }), false)
  assert.equal(L.canSettle(row('idle'), { bulk: true, focusedKey: 'k' }), false)
  assert.equal(L.canSettle(row('idle'), { bulk: true, focusedKey: 'other' }), true)
  assert.equal(L.canSettle(row('working'), { bulk: true }), false)
})

test('settled records: add, cap, remove, prune only after the archive had time to land', () => {
  const r = (id, extra = {}) => ({ key: `local|dev|${id}`, id, profile: 'dev', connectionId: 'local', agent: 'dev', title: `t-${id}`, lastActive: 1, ...extra })
  let m = L.addSettled({}, [r('a'), r('b')], 1000)
  assert.deepEqual(Object.keys(m).sort(), ['local|dev|a', 'local|dev|b'])
  assert.equal(m['local|dev|a'].settledAt, 1000)
  // cap keeps the most recently settled
  m = L.addSettled(m, [r('c')], 2000, 2)
  assert.equal(Object.keys(m).length, 2)
  assert.ok('local|dev|c' in m)
  // remove
  assert.deepEqual(Object.keys(L.removeSettled(m, ['local|dev|c'])).length, 1)
  // prune: still listed right after settling = archive not landed yet, keep
  const fresh = L.addSettled({}, [r('a')], 100_000)
  const listed = new Set(['local|dev|a'])
  assert.equal(L.pruneSettled(fresh, listed, 100_000 + 5_000), fresh)
  // still listed long after = un-archived elsewhere, forget it
  assert.deepEqual(L.pruneSettled(fresh, listed, 100_000 + 60_000), {})
  // not listed = correctly archived, keep
  assert.equal(L.pruneSettled(fresh, new Set(), 100_000 + 60_000), fresh)
})

test('settledRows: newest settled first, shaped as rows, and filterable', () => {
  const m = {
    a: { key: 'a', id: 'a', profile: 'ops', connectionId: 'local', agent: 'ops', title: 'Old one', lastActive: 5, settledAt: 10 },
    b: { key: 'b', id: 'b', profile: 'dev', connectionId: 'local', agent: 'dev', title: 'New one', lastActive: 6, settledAt: 20 }
  }
  const rows = L.settledRows(m)
  assert.deepEqual(rows.map(r => r.id), ['b', 'a'])
  assert.equal(rows[0].settled, true)
  assert.equal(rows[0].status, 'settled')
  assert.deepEqual(L.filterRows(rows, { agents: ['ops'] }).map(r => r.id), ['a'])
  assert.deepEqual(L.filterRows(rows, { query: 'new' }).map(r => r.id), ['b'])
  const shelves = L.groupShelves([], { settled: rows })
  assert.deepEqual(shelves.map(s => s.id), ['settled'])
})

test('archiveRows: fenced REST (snapshot, then PATCH) per session, never the session.archive RPC', async () => {
  const { host } = await import('@hermes/plugin-sdk')
  const calls = []
  host.profileRoutes = async () => [
    { connectionId: 'local', mode: 'local', profile: 'dev', targetProfile: 'dev' },
    { connectionId: 'local', mode: 'local', profile: 'default', targetProfile: 'default' }
  ]
  let rpc = 0
  host.requestProfile = async () => {
    rpc++
    return {}
  }
  globalThis.window = {
    hermesDesktop: {
      api: async req => {
        calls.push(req)
        const m = /\/api\/sessions\/([^/?]+)/.exec(req.path)
        const id = decodeURIComponent(m[1])
        if (req.path.includes('/mutation-snapshot')) {
          if (id === 'gone') return { session_id: id, exists: false, runtime_revision: 0, runtime_generation: null }
          if (id === 'norev') return { session_id: id, exists: true, runtime_revision: null }
          return { session_id: id, exists: true, runtime_revision: 7, runtime_generation: 3 }
        }
        if (id === 'bad') throw new Error('revision_conflict')
        return { ok: true }
      }
    }
  }
  const rows = [
    { id: 'a', profile: 'dev', connectionId: 'local' },
    { id: 'bad', profile: 'dev', connectionId: 'local' },
    { id: 'c', profile: 'default', connectionId: 'local' },
    { id: 'gone', profile: 'dev', connectionId: 'local' },
    { id: 'norev', profile: 'dev', connectionId: 'local' },
    { id: 'nowhere', profile: 'ghost', connectionId: 'local' }
  ]
  const res = await L.archiveRows(rows, true)
  assert.equal(rpc, 0, 'must not use the fenced session.archive RPC')
  assert.deepEqual(res.done.map(r => r.id).sort(), ['a', 'c'])
  assert.deepEqual(res.failed.map(f => f.row.id).sort(), ['bad', 'gone', 'norev', 'nowhere'])
  assert.match(res.failed.find(f => f.row.id === 'gone').error, /not found/i)
  assert.match(res.failed.find(f => f.row.id === 'norev').error, /revision unavailable/)
  assert.match(res.failed.find(f => f.row.id === 'bad').error, /revision_conflict/)

  const snap = calls.find(c => c.path.startsWith('/api/sessions/a/mutation-snapshot'))
  assert.equal(snap.connectionId, 'local')
  assert.ok(snap.path.endsWith('?profile=dev'))
  const patch = calls.find(c => c.method === 'PATCH' && c.path === '/api/sessions/a')
  assert.equal(patch.connectionId, 'local')
  assert.equal(patch.body.archived, true)
  assert.equal(patch.body.pinned, false)
  assert.equal(patch.body.profile, 'dev')
  assert.equal(patch.body.expected_revision, 7)
  assert.equal(patch.body.expected_generation, 3)
  assert.ok(typeof patch.body.request_id === 'string' && patch.body.request_id.length > 8)
  // the default profile is addressed by its target profile name
  assert.equal(calls.find(c => c.method === 'PATCH' && c.path === '/api/sessions/c').body.profile, 'default')
  // a failed snapshot or a refused write never sends a second write
  assert.equal(calls.filter(c => c.method === 'PATCH' && c.path === '/api/sessions/gone').length, 0)

  // unarchive: archived:false, no pinned flag
  calls.length = 0
  await L.archiveRows([rows[0]], false)
  const un = calls.find(c => c.method === 'PATCH')
  assert.equal(un.body.archived, false)
  assert.ok(!('pinned' in un.body))

  // routes unavailable: every row fails, nothing throws
  host.profileRoutes = async () => {
    throw new Error('offline')
  }
  const down = await L.archiveRows([rows[0]], true)
  assert.equal(down.done.length, 0)
  assert.equal(down.failed.length, 1)

  // no REST door in this build: a clear error, not a crash
  host.profileRoutes = async () => [{ connectionId: 'local', profile: 'dev', targetProfile: 'dev' }]
  globalThis.window = {}
  const nodoor = await L.archiveRows([rows[0]], true)
  assert.match(nodoor.failed[0].error, /REST door unavailable/)
  delete globalThis.window
})

test('folder helpers: normPath, folderOf, folderName, folderDisplay', () => {
  assert.equal(L.normPath('/a/b/'), '/a/b')
  assert.equal(L.normPath('/'), '/')
  assert.equal(L.normPath('relative/path'), '')
  assert.equal(L.normPath(''), '')
  assert.equal(L.normPath(null), '')
  assert.equal(L.normPath('C:\\work\\x\\'), 'C:\\work\\x')
  // repo root wins over cwd (a worktree session belongs to its project)
  assert.equal(L.folderOf({ git_repo_root: '/p/placita', cwd: '/p/placita/worktrees/t1' }), '/p/placita')
  assert.equal(L.folderOf({ cwd: '/p/x/' }), '/p/x')
  assert.equal(L.folderOf({ cwd: 'nope' }), '')
  assert.equal(L.folderOf({}), '')
  // Kanban task scratch folders are not projects
  assert.equal(L.folderOf({ cwd: '/Users/me/.hermes/kanban/workspaces/t_e4a57149' }), '')
  assert.equal(L.folderOf({ cwd: '/Users/me/.hermes/kanban/workspaces/t_e4a57149/sub' }), '')
  assert.equal(L.isInternalFolder('/Users/me/.hermes/kanban/workspaces/t_1'), true)
  assert.equal(L.isInternalFolder('/Users/me/Hermes/Projects/kanban-board'), false)

  assert.equal(L.folderName('/Users/d/Hermes/Projects/placita'), 'placita')
  assert.equal(L.folderName('/'), '/')
  assert.equal(L.folderDisplay('/Users/didier/Hermes/x'), '~/Hermes/x')
  assert.equal(L.folderDisplay('/opt/x'), '/opt/x')
})

test('settledRows drops old records from Kanban task folders', () => {
  const now = NOW
  const map = {
    a: { key: 'a', id: 'a', profile: 'dev', agent: 'dev', folder: '/p/x', title: 'keep', lastActive: 1, settledAt: now },
    b: { key: 'b', id: 'b', profile: 'ops', agent: 'ops', folder: '/Users/me/.hermes/kanban/workspaces/t_1', title: 'drop', lastActive: 1, settledAt: now }
  }
  assert.deepEqual(L.settledRows(map).map(r => r.id), ['a'])
})

test('buildRows carries the folder; filterRows filters by it; search matches the path', () => {
  const results = [
    {
      ok: true,
      profile: 'dev',
      route: { connectionId: 'local', profile: 'dev' },
      live: [],
      sessions: [
        { id: 'a', message_count: 2, last_active: 100, title: 'one', cwd: '/p/placita/worktrees/t', git_repo_root: '/p/placita', source: 'acp' },
        { id: 'b', message_count: 2, last_active: 90, title: 'two', cwd: '/p/site', source: 'acp' },
        { id: 'c', message_count: 2, last_active: 80, title: 'three', source: 'acp' }
      ]
    }
  ]
  const rows = L.buildRows(results, { read: L.freshReadState(0), nowMs: 1e6 })
  assert.deepEqual(rows.map(r => r.folder), ['/p/placita', '/p/site', ''])
  assert.deepEqual(L.filterRows(rows, { folders: ['/p/site'] }).map(r => r.id), ['b'])
  assert.deepEqual(L.filterRows(rows, { folders: ['/p/site', '/p/placita'] }).map(r => r.id), ['a', 'b'])
  assert.deepEqual(L.filterRows(rows, { query: 'placita' }).map(r => r.id), ['a'])
  assert.equal(L.filterRows(rows, { folders: [] }).length, 3)
  // settled records keep the folder
  const rec = L.addSettled({}, [rows[0]], 5)
  assert.equal(L.settledRows(rec)[0].folder, '/p/placita')
})

test('collectFolders: merges sessions and added folders, newest first, agents by recency', () => {
  const rows = [
    { folder: '/p/a', agent: 'dev', lastActive: 300 },
    { folder: '/p/a', agent: 'ops', lastActive: 500 },
    { folder: '/p/a', agent: 'dev', lastActive: 100 },
    { folder: '/p/b', agent: 'ops', lastActive: 400 },
    { folder: '', agent: 'dev', lastActive: 999 }
  ]
  const added = {
    '/p/new': { path: '/p/new', addedAt: 450 },
    '/p/b': { path: '/p/b', addedAt: 10, usedAt: 600, lastAgent: 'dev' }
  }
  const f = L.collectFolders(rows, added)
  assert.deepEqual(f.map(x => x.path), ['/p/b', '/p/a', '/p/new'].sort((p, q) => ({ '/p/b': 600, '/p/a': 500, '/p/new': 450 })[q] - ({ '/p/b': 600, '/p/a': 500, '/p/new': 450 })[p]))
  const a = f.find(x => x.path === '/p/a')
  assert.equal(a.count, 3)
  assert.deepEqual(a.agents, ['ops', 'dev'])
  assert.equal(a.name, 'a')
  const b = f.find(x => x.path === '/p/b')
  assert.deepEqual(b.agents, ['dev', 'ops']) // the agent you started there last comes first
  assert.equal(b.added, true)
  const n = f.find(x => x.path === '/p/new')
  assert.equal(n.count, 0)
  assert.equal(n.added, true)
})

test('folder records: add (idempotent), mark used, remove, ignore junk paths', () => {
  let m = L.addFolderRecord({}, '/p/x/', 10)
  assert.deepEqual(Object.keys(m), ['/p/x'])
  assert.equal(L.addFolderRecord(m, '/p/x', 99)['/p/x'].addedAt, 10)
  assert.equal(L.addFolderRecord(m, 'not-absolute', 5), m)
  m = L.markFolderUsed(m, '/p/x', 'dev', 20)
  assert.equal(m['/p/x'].lastAgent, 'dev')
  assert.equal(m['/p/x'].usedAt, 20)
  m = L.markFolderUsed(m, '/p/y', 'ops', 30) // a folder first seen from sessions gets a record too
  assert.equal(m['/p/y'].lastAgent, 'ops')
  assert.deepEqual(Object.keys(L.removeFolderRecord(m, '/p/x')), ['/p/y'])
})

test('startSession: session.create with the folder as explicit cwd, then opens it', async () => {
  const { host } = await import('@hermes/plugin-sdk')
  const calls = []
  const opened = []
  host.requestProfile = async (route, method, params, timeout, opts) => {
    calls.push({ route, method, params, timeout, opts })
    return { session_id: 'live-1', stored_session_id: 'stored-1', info: { cwd: '/p/placita' } }
  }
  host.openSession = async (id, o) => opened.push([id, o])
  const route = { connectionId: 'local', profile: 'dev', targetProfile: 'dev', mode: 'local' }
  const out = await L.startSession('/p/placita/', route)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'session.create')
  assert.deepEqual(calls[0].params, { cols: 96, source: 'desktop', cwd: '/p/placita', cwd_explicit: true, profile: 'dev' })
  assert.deepEqual(calls[0].opts, { spawnPriority: 'foreground' })
  assert.deepEqual(opened, [['stored-1', { profile: 'dev', route }]])
  assert.deepEqual(out, { id: 'stored-1', cwd: '/p/placita' })

  // no stored id: falls back to the live id
  host.requestProfile = async () => ({ session_id: 'live-2' })
  assert.equal((await L.startSession('/p/z', route)).id, 'live-2')

  // errors reach the caller and nothing is opened
  opened.length = 0
  host.requestProfile = async () => ({})
  await assert.rejects(() => L.startSession('/p/z', route), /session id/)
  host.requestProfile = async () => {
    throw new Error('gateway down')
  }
  await assert.rejects(() => L.startSession('/p/z', route), /gateway down/)
  await assert.rejects(() => L.startSession('relative', route), /not a folder/)
  await assert.rejects(() => L.startSession('/p/z', null), /no route/)
  assert.equal(opened.length, 0)
})

test('register() wires a docked pane, a rail button + page, a palette command and a keybind', () => {
  const registered = []
  const store = new Map()
  const ctx = {
    register: c => registered.push(c),
    registerMany: cs => registered.push(...cs),
    onDispose: () => {},
    onEvent: () => () => {},
    setTimeout: () => () => {},
    storage: { get: (k, f) => (store.has(k) ? store.get(k) : f), set: (k, v) => store.set(k, v), remove: k => store.delete(k) }
  }
  plugin.register(ctx)
  const pane = registered.find(c => c.area === 'panes')
  assert.equal(pane.id, 'list')
  assert.deepEqual(pane.data.dock, { pane: 'sessions', pos: 'center', enforce: true })
  assert.equal(pane.data.placement, 'left')
  assert.ok(registered.find(c => c.area === 'palette'))
  assert.equal(registered.find(c => c.area === 'keybinds').data.defaults[0], 'mod+shift+i')
  assert.equal(registered.filter(c => String(c.area).startsWith('titleBar')).length, 0)
  // rail button + page: the nav row points at the registered route
  const page = registered.find(c => c.area === 'routes')
  const nav = registered.find(c => c.area === 'sidebar.nav')
  assert.equal(page.data.path, '/session-inbox')
  assert.equal(typeof page.render, 'function')
  assert.equal(nav.data.path, page.data.path)
  assert.equal(nav.data.codicon, 'inbox')
  assert.ok(nav.data.label)
  // first run stores an install watermark
  assert.equal(typeof store.get('read').since, 'number')
})

test('folder browser helpers: listFolders, parentFolder, browseStart', async () => {
  assert.equal(L.parentFolder('/a/b/c'), '/a/b')
  assert.equal(L.parentFolder('/a/b/'), '/a')
  assert.equal(L.parentFolder('/a'), '/')
  assert.equal(L.parentFolder('/'), '/')
  assert.equal(L.parentFolder(''), '/')

  const calls = []
  globalThis.window = {
    hermesDesktop: {
      api: async req => {
        calls.push(req)
        if (req.path.startsWith('/api/fs/default-cwd')) return { cwd: '/home/me/work', branch: null }
        if (req.path.includes('boom')) throw new Error('403 outside boundary')
        if (req.path.includes('denied')) return { entries: [], error: 'EACCES' }
        return {
          entries: [
            { name: 'zeta', path: '/p/zeta', isDirectory: true },
            { name: '.git', path: '/p/.git', isDirectory: true },
            { name: 'readme.md', path: '/p/readme.md', isDirectory: false },
            { name: 'alpha', path: '/p/alpha', isDirectory: true }
          ]
        }
      }
    }
  }
  const route = { connectionId: 'local', profile: 'dev', targetProfile: 'dev' }
  const ok = await L.listFolders(route, '/p dir')
  assert.deepEqual(ok.dirs.map(d => d.name), ['zeta', 'alpha'], 'folders only, no hidden, backend order kept')
  assert.equal(calls[0].path, '/api/fs/list?path=%2Fp%20dir&profile=dev')
  assert.equal(calls[0].connectionId, 'local')
  const denied = await L.listFolders(route, '/denied')
  assert.equal(denied.dirs.length, 0)
  assert.match(denied.error, /EACCES/)
  const boom = await L.listFolders(route, '/boom')
  assert.match(boom.error, /403/)

  assert.equal(await L.browseStart(route, [{ path: '/Users/d/Hermes/Projects/placita' }]), '/Users/d/Hermes/Projects')
  assert.equal(await L.browseStart(route, []), '/home/me/work')
  globalThis.window = {}
  const none = await L.listFolders(route, '/p')
  assert.match(none.error, /not available/)
  assert.equal(await L.browseStart(route, []), '/')
  delete globalThis.window
})
