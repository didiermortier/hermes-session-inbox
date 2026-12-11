// Pure-logic tests for desktop/plugin.js with a stubbed SDK.
// Run: node --import ./test/register-stubs.mjs --test test/
import assert from 'node:assert/strict'
import { test } from 'node:test'

import plugin, { _internals as L } from '../desktop/plugin.js'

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
  assert.equal(L.agentName('work'), 'work')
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
    profile: 'work',
    route: route('work'),
    sessions: [
      sess('o1', { profile: 'work', source: 'acp', is_active: true, last_active: ago(1), ...running(20) }),
      sess('o2', { profile: 'work', source: 'acp', last_active: ago(20) }),
      sess('same', { profile: 'work', last_active: ago(5000) }),
      sess('o-sub', { profile: 'work', source: 'subagent' })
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
      'local|work|o1',
      'local|default|d1',
      'local|work|o2',
      'local|default|d2',
      'local|default|d3',
      'local|default|same',
      'local|work|same'
    ]
  )
  const by = Object.fromEntries(rows.map(r => [r.key, r]))
  assert.equal(by['local|default|d1'].status, 'needs')
  assert.equal(by['local|work|o1'].status, 'working')
  assert.equal(by['local|work|o2'].status, 'unread') // acp (non-desktop), finished after install
  assert.equal(by['local|default|d2'].status, 'idle')
  assert.equal(by['local|default|d1'].agent, 'hermes')
  assert.equal(by['local|work|o2'].route.targetProfile, 'work')
})

test('focused session is never unread; pin overrides win until refetch', () => {
  const read = { since: NOW - 60 * 60_000, ids: {} }
  const rows = L.buildRows(fixture(), { read, nowMs: NOW, focusedKey: 'local|work|o2', pinOverrides: { 'local|default|d3': true } })
  const by = Object.fromEntries(rows.map(r => [r.key, r]))
  assert.equal(by['local|work|o2'].status, 'idle')
  assert.equal(by['local|default|d3'].pinned, true)
})

test('groupShelves: Ready for you, Working, Scheduled, Earlier, Archived; empty groups dropped', () => {
  const read = { since: NOW - 60 * 60_000, ids: {} }
  const shelves = L.groupShelves(L.buildRows(fixture(), { read, nowMs: NOW }))
  assert.deepEqual(
    shelves.map(s => [s.id, s.rows.map(r => r.id)]),
    [
      // pinned first, then needs you, then done
      ['ready', ['d2', 'd1', 'o2']],
      ['working', ['o1']],
      ['earlier', ['d3', 'same', 'same']]
    ]
  )
  const onlyIdle = L.groupShelves(L.buildRows(fixture(), { read, nowMs: NOW }).filter(r => r.status === 'idle' && !r.pinned))
  assert.deepEqual(onlyIdle.map(s => s.id), ['earlier'])
})

test('filterRows by agent chips and search', () => {
  const read = { since: NOW - 60 * 60_000, ids: {} }
  const rows = L.buildRows(fixture(), { read, nowMs: NOW })
  assert.equal(L.filterRows(rows, { agents: ['work'] }).length, 3)
  assert.equal(L.filterRows(rows, { agents: ['hermes'] }).length, 4)
  assert.equal(L.filterRows(rows, { agents: ['hermes', 'work'] }).length, 7)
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
  assert.ok(ids('ready').includes('o2'))
  assert.ok(!ids('earlier').includes('o2'))
  assert.ok(ids('earlier').includes('d3'))
  // older than doneSince: Earlier
  assert.ok(ids('earlier').includes('same'))
  // pinned and live sessions are unaffected
  assert.ok(ids('ready').includes('d2'))
  assert.deepEqual(ids('working'), ['o1'])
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
    a: { key: 'a', id: 'a', profile: 'work', connectionId: 'local', agent: 'work', title: 'Old one', lastActive: 5, settledAt: 10 },
    b: { key: 'b', id: 'b', profile: 'dev', connectionId: 'local', agent: 'dev', title: 'New one', lastActive: 6, settledAt: 20 }
  }
  const rows = L.settledRows(m)
  assert.deepEqual(rows.map(r => r.id), ['b', 'a'])
  assert.equal(rows[0].settled, true)
  assert.equal(rows[0].status, 'settled')
  assert.deepEqual(L.filterRows(rows, { agents: ['work'] }).map(r => r.id), ['a'])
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
  assert.equal(L.folderOf({ git_repo_root: '/p/garden', cwd: '/p/garden/worktrees/t1' }), '/p/garden')
  assert.equal(L.folderOf({ cwd: '/p/x/' }), '/p/x')
  assert.equal(L.folderOf({ cwd: 'nope' }), '')
  assert.equal(L.folderOf({}), '')
  // Kanban task scratch folders are not projects
  assert.equal(L.folderOf({ cwd: '/Users/me/.hermes/kanban/workspaces/t_e4a57149' }), '')
  assert.equal(L.folderOf({ cwd: '/Users/me/.hermes/kanban/workspaces/t_e4a57149/sub' }), '')
  assert.equal(L.isInternalFolder('/Users/me/.hermes/kanban/workspaces/t_1'), true)
  assert.equal(L.isInternalFolder('/Users/me/Hermes/Projects/kanban-board'), false)

  assert.equal(L.folderName('/Users/me/Hermes/Projects/garden'), 'garden')
  assert.equal(L.folderName('/'), '/')
  assert.equal(L.folderDisplay('/Users/me/Hermes/x'), '~/Hermes/x')
  assert.equal(L.folderDisplay('/opt/x'), '/opt/x')
})

test('settledRows drops old records from Kanban task folders', () => {
  const now = NOW
  const map = {
    a: { key: 'a', id: 'a', profile: 'dev', agent: 'dev', folder: '/p/x', title: 'keep', lastActive: 1, settledAt: now },
    b: { key: 'b', id: 'b', profile: 'work', agent: 'work', folder: '/Users/me/.hermes/kanban/workspaces/t_1', title: 'drop', lastActive: 1, settledAt: now }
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
        { id: 'a', message_count: 2, last_active: 100, title: 'one', cwd: '/p/garden/worktrees/t', git_repo_root: '/p/garden', source: 'acp' },
        { id: 'b', message_count: 2, last_active: 90, title: 'two', cwd: '/p/site', source: 'acp' },
        { id: 'c', message_count: 2, last_active: 80, title: 'three', source: 'acp' }
      ]
    }
  ]
  const rows = L.buildRows(results, { read: L.freshReadState(0), nowMs: 1e6 })
  assert.deepEqual(rows.map(r => r.folder), ['/p/garden', '/p/site', ''])
  assert.deepEqual(L.filterRows(rows, { folders: ['/p/site'] }).map(r => r.id), ['b'])
  assert.deepEqual(L.filterRows(rows, { folders: ['/p/site', '/p/garden'] }).map(r => r.id), ['a', 'b'])
  assert.deepEqual(L.filterRows(rows, { query: 'garden' }).map(r => r.id), ['a'])
  assert.equal(L.filterRows(rows, { folders: [] }).length, 3)
  // settled records keep the folder
  const rec = L.addSettled({}, [rows[0]], 5)
  assert.equal(L.settledRows(rec)[0].folder, '/p/garden')
})

test('collectFolders: merges sessions and added folders, newest first, agents by recency', () => {
  const rows = [
    { folder: '/p/a', agent: 'dev', lastActive: 300 },
    { folder: '/p/a', agent: 'work', lastActive: 500 },
    { folder: '/p/a', agent: 'dev', lastActive: 100 },
    { folder: '/p/b', agent: 'work', lastActive: 400 },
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
  assert.deepEqual(a.agents, ['work', 'dev'])
  assert.equal(a.name, 'a')
  const b = f.find(x => x.path === '/p/b')
  assert.deepEqual(b.agents, ['dev', 'work']) // the agent you started there last comes first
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
  m = L.markFolderUsed(m, '/p/y', 'work', 30) // a folder first seen from sessions gets a record too
  assert.equal(m['/p/y'].lastAgent, 'work')
  assert.deepEqual(Object.keys(L.removeFolderRecord(m, '/p/x')), ['/p/y'])
})

test('startSession: session.create with the folder as explicit cwd, then opens it', async () => {
  const { host } = await import('@hermes/plugin-sdk')
  const calls = []
  const opened = []
  host.requestProfile = async (route, method, params, timeout, opts) => {
    calls.push({ route, method, params, timeout, opts })
    return { session_id: 'live-1', stored_session_id: 'stored-1', info: { cwd: '/p/garden' } }
  }
  host.openSession = async (id, o) => opened.push([id, o])
  const route = { connectionId: 'local', profile: 'dev', targetProfile: 'dev', mode: 'local' }
  const out = await L.startSession('/p/garden/', route)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'session.create')
  assert.deepEqual(calls[0].params, { cols: 96, source: 'desktop', cwd: '/p/garden', cwd_explicit: true, profile: 'dev' })
  assert.deepEqual(calls[0].opts, { spawnPriority: 'foreground' })
  assert.deepEqual(opened, [['stored-1', { profile: 'dev', route }]])
  assert.deepEqual(out, { id: 'stored-1', cwd: '/p/garden' })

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

const at = (y, mo, d, h = 9, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime()

test('isDoneRow and rowIconKind: one icon per state, needs you first', () => {
  const r = (o = {}) => ({ status: 'idle', lastActive: 100, pinned: false, due: false, ...o })
  assert.equal(L.isDoneRow(r({ status: 'unread' })), true)
  assert.equal(L.isDoneRow(r(), 50), true) // finished after doneSince
  assert.equal(L.isDoneRow(r(), 100), false) // exactly doneSince is not after
  assert.equal(L.isDoneRow(r({ settled: true, status: 'unread' })), false)
  assert.equal(L.rowIconKind(r({ status: 'needs', pinned: true })), 'needs')
  assert.equal(L.rowIconKind(r({ status: 'working' })), 'working')
  assert.equal(L.rowIconKind(r({ status: 'scheduled' })), 'scheduled')
  assert.equal(L.rowIconKind(r({ due: true, status: 'unread' })), 'due')
  assert.equal(L.rowIconKind(r({ status: 'unread' })), 'done')
  // done and already opened: the hollow check
  assert.equal(L.rowIconKind(r(), 50), 'opened')
  assert.equal(L.rowIconKind(r({ status: 'unread' }), 50), 'done') // new activity after opening: new again
  assert.equal(L.rowIconKind(r({ pinned: true })), 'pinned')
  // a pinned finished session shows the pin, not the check (new or opened)
  assert.equal(L.rowIconKind(r({ status: 'unread', pinned: true })), 'pinned')
  assert.equal(L.rowIconKind(r({ pinned: true }), 50), 'pinned')
  // what still needs action keeps its own icon over the pin
  assert.equal(L.rowIconKind(r({ due: true, pinned: true })), 'due')
  assert.equal(L.rowIconKind(r({ status: 'working', pinned: true })), 'working')
  assert.equal(L.rowIconKind(r()), null)
  assert.equal(L.rowIconKind(r({ settled: true })), null)
})

test('Later: a future date parks a quiet session; running or waiting ones show as they are', () => {
  const read = { since: NOW - 60 * 60_000, ids: {} }
  const later = NOW + 3 * 86_400_000
  const scheduled = {
    'local|default|d3': { dueAt: later }, // idle -> scheduled
    'local|work|o2': { dueAt: later }, // unread -> scheduled
    'local|default|d1': { dueAt: later }, // waiting for you: stays needs
    'local|work|o1': { dueAt: later } // working: stays working
  }
  const by = Object.fromEntries(L.buildRows(fixture(), { read, nowMs: NOW, scheduled }).map(r => [r.key, r]))
  assert.equal(by['local|default|d3'].status, 'scheduled')
  assert.equal(by['local|default|d3'].dueAt, later)
  assert.equal(by['local|default|d3'].due, false)
  assert.equal(by['local|work|o2'].status, 'scheduled')
  assert.equal(by['local|default|d1'].status, 'needs')
  assert.equal(by['local|work|o1'].status, 'working')
  assert.equal(by['local|default|same'].dueAt, 0)
})

test('Later: a date that has passed makes the row due and sends it to Ready for you', () => {
  const read = { since: NOW - 60 * 60_000, ids: {} }
  const scheduled = { 'local|default|d3': { dueAt: NOW - 60_000 } }
  const rows = L.buildRows(fixture(), { read, nowMs: NOW, scheduled })
  const d3 = rows.find(r => r.key === 'local|default|d3')
  assert.equal(d3.due, true)
  assert.equal(d3.status, 'idle')
  const shelves = L.groupShelves(rows)
  const ready = shelves.find(s => s.id === 'ready').rows.map(r => r.id)
  // pinned, then due, then needs you, then done
  assert.deepEqual(ready, ['d2', 'd3', 'd1', 'o2'])
  assert.ok(!shelves.find(s => s.id === 'earlier').rows.some(r => r.id === 'd3'))
})

test('Later: working in a session after it was parked clears its date and the Due tag', () => {
  const read = { since: NOW - 60 * 60_000, ids: {} }
  const min = 60_000
  const scheduled = {
    // parked 10 min before its last activity, date passed: due is spent
    'local|default|d3': { dueAt: NOW - min, setAt: NOW - 3010 * min },
    // running now, parked yesterday with a date this morning: no Due on the Working row
    'local|work|o1': { dueAt: NOW - 3 * 60 * min, setAt: NOW - 24 * 60 * min },
    // future date, but you picked it up again: no longer parked
    'local|work|o2': { dueAt: NOW + 86_400_000, setAt: NOW - 30 * min },
    // last activity within the grace after parking (end-of-turn write): still due
    'local|default|same': { dueAt: NOW - min, setAt: NOW - 4000 * min - 30_000 }
  }
  const rows = L.buildRows(fixture(), { read, nowMs: NOW, scheduled })
  const by = Object.fromEntries(rows.map(r => [r.key, r]))
  assert.equal(by['local|default|d3'].due, false)
  assert.equal(by['local|default|d3'].dueAt, 0)
  assert.equal(by['local|work|o1'].status, 'working')
  assert.equal(by['local|work|o1'].due, false)
  assert.equal(by['local|work|o2'].status, 'unread')
  assert.equal(by['local|default|same'].due, true)
  const shelves = L.groupShelves(rows)
  assert.ok(shelves.find(s => s.id === 'earlier').rows.some(r => r.id === 'd3'))
  assert.deepEqual(L.spentScheduled(scheduled, rows).sort(), ['local|default|d3', 'local|work|o1', 'local|work|o2'])
})

test('workedSince: needs a setAt; activity must pass the grace', () => {
  assert.equal(L.workedSince({ dueAt: 5 }, NOW), false) // no setAt: leave it alone
  assert.equal(L.workedSince(null, NOW), false)
  assert.equal(L.workedSince({ setAt: NOW - 120_000 }, NOW), true)
  assert.equal(L.workedSince({ setAt: NOW - 30_000 }, NOW), false)
  assert.equal(L.workedSince({ setAt: NOW - 30_000 }, NOW, 10_000), true)
  assert.deepEqual(L.spentScheduled({}, [{ key: 'a', lastActive: NOW }]), [])
})

test('Scheduled shelf: soonest date first, and it sits between Working and Earlier', () => {
  const read = { since: NOW - 60 * 60_000, ids: {} }
  const scheduled = {
    'local|default|d3': { dueAt: NOW + 5 * 86_400_000 },
    'local|default|same': { dueAt: NOW + 1 * 86_400_000 }
  }
  const shelves = L.groupShelves(L.buildRows(fixture(), { read, nowMs: NOW, scheduled }))
  assert.deepEqual(shelves.map(s => s.id), ['ready', 'working', 'scheduled', 'earlier'])
  const sch = shelves.find(s => s.id === 'scheduled').rows
  assert.deepEqual(sch.map(r => [r.key, r.status]), [
    ['local|default|same', 'scheduled'],
    ['local|default|d3', 'scheduled']
  ])
})

test('scheduled records: add, replace, remove, cap, parse junk', () => {
  const row = { key: 'local|work|x', id: 'x', profile: 'work', connectionId: 'local', agent: 'work', folder: '/p', title: 'T' }
  let m = L.addScheduled({}, row, NOW + 1000, NOW)
  assert.equal(m['local|work|x'].dueAt, NOW + 1000)
  assert.equal(m['local|work|x'].setAt, NOW)
  m = L.addScheduled(m, row, NOW + 2000, NOW + 5)
  assert.equal(Object.keys(m).length, 1)
  assert.equal(m['local|work|x'].dueAt, NOW + 2000)
  assert.equal(L.addScheduled(m, row, 0, NOW), m) // no date: nothing changes
  assert.deepEqual(L.removeScheduled(m, ['local|work|x']), {})
  // cap keeps the newest
  let big = {}
  for (let i = 0; i < 5; i += 1) big = L.addScheduled(big, { ...row, key: `k${i}`, id: `k${i}` }, NOW + 1000, NOW + i, 3)
  assert.deepEqual(Object.keys(big).sort(), ['k2', 'k3', 'k4'])
  // junk from storage is dropped
  assert.deepEqual(L.parseScheduled(null), {})
  assert.deepEqual(L.parseScheduled([1]), {})
  assert.deepEqual(Object.keys(L.parseScheduled({ a: { dueAt: 5 }, b: { dueAt: 'x' }, c: 7 })), ['a'])
})

test('scheduleOptions: quick choices in local time', () => {
  // Wednesday 9 Dec 2026, 10:00
  const wed = L.scheduleOptions(at(2026, 12, 9, 10))
  assert.deepEqual(wed.map(o => o.id), ['later', 'tomorrow', 'weekend', 'week', 'month'])
  assert.equal(wed[0].at, at(2026, 12, 9, 18))
  assert.equal(wed[1].at, at(2026, 12, 10))
  assert.equal(wed[2].at, at(2026, 12, 12)) // Saturday
  assert.equal(wed[3].at, at(2026, 12, 14)) // Monday
  assert.equal(wed[4].at, at(2027, 1, 9))
  // Friday evening: no "Later today"
  const fri = L.scheduleOptions(at(2026, 12, 11, 17, 30))
  assert.ok(!fri.some(o => o.id === 'later'))
  // Saturday is tomorrow: "This weekend" would be the same moment, so it is listed once
  assert.deepEqual(fri.map(o => o.id), ['tomorrow', 'week', 'month'])
  assert.equal(fri[0].at, at(2026, 12, 12))
  // Saturday: it is the weekend already; next week is Monday
  const sat = L.scheduleOptions(at(2026, 12, 12, 10))
  assert.ok(!sat.some(o => o.id === 'weekend'))
  assert.equal(sat.find(o => o.id === 'week').at, at(2026, 12, 14))
  // Sunday: Monday is tomorrow, listed once
  const sun = L.scheduleOptions(at(2026, 12, 13, 10))
  assert.deepEqual(sun.map(o => o.id), ['later', 'tomorrow', 'month'])
  // 31 Jan + one month = 28 Feb (not 3 Mar)
  assert.equal(L.scheduleOptions(at(2027, 1, 31, 10)).find(o => o.id === 'month').at, at(2027, 2, 28))
  // every choice is in the future
  for (const o of wed) assert.ok(o.at > at(2026, 12, 9, 10))
})

test('parseWhen, toLocalInput and formatWhen', () => {
  const now = at(2026, 12, 9, 10)
  assert.equal(L.parseWhen('2026-12-14T09:00', now), at(2026, 12, 14))
  assert.equal(L.parseWhen('2026-12-09T09:00', now), 0) // in the past
  assert.equal(L.parseWhen('', now), 0)
  assert.equal(L.parseWhen('not a date', now), 0)
  assert.equal(L.toLocalInput(at(2026, 12, 14, 9, 5)), '2026-12-14T09:05')
  assert.equal(L.parseWhen(L.toLocalInput(at(2026, 12, 14, 9, 5)), now), at(2026, 12, 14, 9, 5))
  assert.match(L.formatWhen(at(2026, 12, 9, 18), now), /^Today, /)
  assert.match(L.formatWhen(at(2026, 12, 10, 9), now), /^Tomorrow, /)
  const later = L.formatWhen(at(2026, 12, 14, 9), now)
  assert.ok(!/^(Today|Tomorrow)/.test(later))
  assert.ok(!later.includes('2026'))
  assert.ok(L.formatWhen(at(2027, 1, 14, 9), now).includes('2027'))
})

test('folder badges: two letters, stable colour', () => {
  assert.equal(L.folderInitials('hermes-session-inbox'), 'HS')
  assert.equal(L.folderInitials('Garden'), 'GA')
  assert.equal(L.folderInitials('work'), 'WO')
  assert.equal(L.folderInitials('x'), 'X')
  assert.equal(L.folderInitials(''), '?')
  assert.equal(L.folderHue('Garden'), L.folderHue('Garden'))
  assert.ok(L.folderHue('Garden') >= 0 && L.folderHue('Garden') < 360)
  assert.notEqual(L.folderHue('Garden'), L.folderHue('work'))
})

test('isAgentFolder and iconSearchPaths: project folders, their parents, never agent folders', () => {
  assert.equal(L.isAgentFolder('/Users/me/Hermes/Agents/coder'), true)
  assert.equal(L.isAgentFolder('/Users/me/Hermes/Agents'), true)
  assert.equal(L.isAgentFolder('/Users/me/Hermes/Projects/Garden'), false)
  assert.equal(L.isAgentFolder('/Users/me/Hermes/AgentsFoo'), false)
  assert.deepEqual(L.iconSearchPaths('/Users/me/Hermes/Agents/coder'), [])
  assert.deepEqual(L.iconSearchPaths('/Users/me/.hermes/kanban/workspaces/t_1'), [])
  assert.deepEqual(L.iconSearchPaths(''), [])
  // a project folder: itself only (the parent is the Projects container)
  assert.deepEqual(L.iconSearchPaths('/Users/me/Hermes/Projects/Today'), ['/Users/me/Hermes/Projects/Today'])
  // a sub-repo or worktree also looks in its project folder
  assert.deepEqual(L.iconSearchPaths('/Users/me/Hermes/Projects/Garden/garden'), [
    '/Users/me/Hermes/Projects/Garden/garden',
    '/Users/me/Hermes/Projects/Garden'
  ])
  assert.deepEqual(L.iconSearchPaths('/Users/me/Hermes/Projects/Garden/worktrees/feature-x'), [
    '/Users/me/Hermes/Projects/Garden/worktrees/feature-x',
    '/Users/me/Hermes/Projects/Garden/worktrees',
    '/Users/me/Hermes/Projects/Garden'
  ])
  // never up to the home folder or the root
  assert.deepEqual(L.iconSearchPaths('/Users/me/code'), ['/Users/me/code'])
  assert.deepEqual(L.iconSearchPaths('/srv'), ['/srv'])
})

test('pickIconFile: folder-icon in any spelling, png first, files only', () => {
  const f = name => ({ name, isDirectory: false })
  assert.equal(L.pickIconFile([f('README.md'), f('folder-icon.png')]), 'folder-icon.png')
  assert.equal(L.pickIconFile([f('Folder_Icon.PNG')]), 'Folder_Icon.PNG')
  assert.equal(L.pickIconFile([f('foldericon.svg')]), 'foldericon.svg')
  assert.equal(L.pickIconFile([f('folder icon.webp')]), 'folder icon.webp')
  assert.equal(L.pickIconFile([f('folder-icon.svg'), f('folder-icon.png'), f('folder-icon.jpg')]), 'folder-icon.png')
  assert.equal(L.pickIconFile([f('folder-icon.jpg'), f('folder-icon.svg')]), 'folder-icon.svg')
  // not an icon: other names, other types, folders, no extension
  assert.equal(L.pickIconFile([f('icon.png'), f('logo.png'), f('folder-icon.txt'), f('folder-icon.png.bak'), f('folder-icon')]), '')
  assert.equal(L.pickIconFile([{ name: 'folder-icon.png', isDirectory: true }]), '')
  assert.equal(L.pickIconFile([]), '')
  assert.equal(L.pickIconFile(null), '')
})

test('icon cache: fresh, trim, parse junk', () => {
  assert.equal(L.iconFresh({ url: '', at: NOW - 1000 }, NOW), true)
  assert.equal(L.iconFresh({ url: '', at: NOW - 3_600_000 }, NOW), false)
  assert.equal(L.iconFresh(undefined, NOW), false)
  const m = { a: { url: 'x', at: 1 }, b: { url: 'y', at: 3 }, c: { url: 'z', at: 2 } }
  assert.deepEqual(Object.keys(L.trimIcons(m, 2)).sort(), ['b', 'c'])
  assert.deepEqual(L.parseIcons(null), {})
  assert.deepEqual(L.parseIcons([1]), {})
  assert.deepEqual(L.parseIcons({ a: { url: 'data:image/png;base64,AA', at: 5 }, b: { url: 5 }, c: 'x', d: { url: 'q'.repeat(200_000), at: 1 } }), {
    a: { url: 'data:image/png;base64,AA', at: 5 }
  })
})

test('resolveFolderIcon: reads the picture through the REST door, walks up, falls back to nothing', async () => {
  const PNG = 'data:image/png;base64,iVBORw0KGgo='
  const calls = []
  const fake = tree => async ({ path, connectionId }) => {
    calls.push({ path, connectionId })
    const u = new URL(path, 'http://x')
    const p = u.searchParams.get('path')
    if (u.pathname === '/api/fs/list') return tree[p] ? { entries: tree[p].map(name => ({ name, isDirectory: false })) } : { entries: [], error: 'ENOENT' }
    if (u.pathname === '/api/fs/read-data-url') return { dataUrl: PNG }
    throw new Error('unexpected ' + path)
  }
  const route = { connectionId: 'c1', profile: 'work', targetProfile: 'work' }
  // icon in the folder itself
  assert.equal(await L.resolveFolderIcon(route, '/Users/me/Hermes/Projects/Today', fake({ '/Users/me/Hermes/Projects/Today': ['a.md', 'folder-icon.png'] })), PNG)
  const read = calls.find(c => c.path.startsWith('/api/fs/read-data-url'))
  assert.ok(read.path.includes(encodeURIComponent('/Users/me/Hermes/Projects/Today/folder-icon.png')))
  assert.ok(read.path.includes('profile=work'))
  assert.equal(read.connectionId, 'c1')
  // icon one level up (a sub-repo)
  assert.equal(
    await L.resolveFolderIcon(route, '/Users/me/Hermes/Projects/Garden/garden', fake({ '/Users/me/Hermes/Projects/Garden/garden': ['src'], '/Users/me/Hermes/Projects/Garden': ['folder-icon.svg'] })),
    PNG
  )
  // no icon anywhere: ''
  assert.equal(await L.resolveFolderIcon(route, '/Users/me/Hermes/Projects/Today', fake({ '/Users/me/Hermes/Projects/Today': ['a.md'] })), '')
  // agent folder: no calls at all
  calls.length = 0
  assert.equal(await L.resolveFolderIcon(route, '/Users/me/Hermes/Agents/coder', fake({ '/Users/me/Hermes/Agents/coder': ['folder-icon.png'] })), '')
  assert.equal(calls.length, 0)
  // door missing, door throwing, not an image: ''
  assert.equal(await L.resolveFolderIcon(route, '/Users/me/Hermes/Projects/Today', null), '')
  assert.equal(await L.resolveFolderIcon(route, '/Users/me/Hermes/Projects/Today', async () => { throw new Error('down') }), '')
  const notImage = async ({ path }) => (path.includes('/list') ? { entries: [{ name: 'folder-icon.png', isDirectory: false }] } : { dataUrl: 'data:text/plain;base64,AA' })
  assert.equal(await L.resolveFolderIcon(route, '/Users/me/Hermes/Projects/Today', notImage), '')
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

  assert.equal(await L.browseStart(route, [{ path: '/Users/me/Hermes/Projects/garden' }]), '/Users/me/Hermes/Projects')
  assert.equal(await L.browseStart(route, []), '/home/me/work')
  globalThis.window = {}
  const none = await L.listFolders(route, '/p')
  assert.match(none.error, /not available/)
  assert.equal(await L.browseStart(route, []), '/')
  delete globalThis.window
})

test('filterLayout: one column per agent cell, sized to fit, never wider than 38', () => {
  // the smallest sidebar Didier uses: 262px wide, 238px inside the 12px padding
  assert.deepEqual(L.filterLayout(238, 7), { cols: 7, size: 32 })
  // wider: same 7 columns, cells stop at 38 and spread apart
  assert.deepEqual(L.filterLayout(436, 7), { cols: 7, size: 38 })
  // very narrow: cells stop at 26, then the columns drop and agents wrap
  assert.deepEqual(L.filterLayout(176, 7), { cols: 6, size: 27 })
  assert.equal(L.filterLayout(100, 7).size >= 26, true)
  // few agents still leave room for a folder line
  assert.equal(L.filterLayout(238, 3).cols, 6)
  // not measured yet
  assert.deepEqual(L.filterLayout(0, 7), { cols: 7, size: 32 })
  // 7 cells always fit the row they are given
  for (let w = 196; w <= 700; w += 1) {
    const { cols, size } = L.filterLayout(w, 7)
    assert.ok(cols * size + (cols - 1) * 2 <= w, `width ${w}`)
  }
})

test('folderSlots keeps the folders on one line with "+N" in the last cell', () => {
  const f = n => Array.from({ length: n }, (_, i) => ({ path: `/p/${i}` }))
  // all fit: no toggle
  assert.deepEqual(L.folderSlots(f(7), 7), { shown: f(7), hidden: 0, toggle: null })
  // one too many: 6 badges + "+2" fill the 7 cells exactly
  const s = L.folderSlots(f(8), 7)
  assert.equal(s.shown.length, 6)
  assert.equal(s.hidden, 2)
  assert.equal(s.toggle, 'more')
  assert.equal(s.shown.length + 1, 7)
  // opened: everything, with "Fewer"
  assert.deepEqual(L.folderSlots(f(15), 7, true), { shown: f(15), hidden: 0, toggle: 'fewer' })
  // not measured yet: falls back to 8 badges + "+N"
  assert.equal(L.folderSlots(f(15), 0).shown.length, 8)
})

test('liveWork helpers: roster rows to counts, lineage ids, row text', () => {
  const m = L.liveWorkMap([
    { session_id: 'a', subagents: 3, background: 0 },
    { session_id: 'a', subagents: 1, background: 1 }, // a second segment of the same read
    { session_id: 'b', subagents: 0, background: 0 }, // nothing running: left out
    { session_id: '', subagents: 2 },
    null
  ])
  assert.deepEqual([...m.keys()], ['a'])
  assert.deepEqual(m.get('a'), { subagents: 4, background: 1 })
  assert.equal(L.liveWorkMap(null).size, 0)
  // the roster names the conversation's older segment
  assert.deepEqual(L.liveWorkFor({ id: 'tip', _lineage_ids: ['a', 'tip'] }, m), { subagents: 4, background: 1 })
  assert.deepEqual(L.liveWorkFor({ id: 'tip', _lineage_root_id: 'a' }, m), { subagents: 4, background: 1 })
  assert.deepEqual(L.liveWorkFor({ id: 'x' }, m), { subagents: 0, background: 0 })
  assert.equal(L.liveWorkText({ subagents: 3, background: 1 }), '3 subagents, 1 background')
  assert.equal(L.liveWorkText({ subagents: 1 }), '1 subagent')
  assert.equal(L.liveWorkText({ background: 2 }), '2 background')
  assert.equal(L.liveWorkText({}), '')
})

test('buildRows: a finished turn with subagents or background jobs still running stays Working', () => {
  const read = { since: NOW - 60 * 60_000, ids: {} }
  const results = [
    {
      ok: true,
      profile: 'default',
      route: route('default'),
      sessions: [
        // turn ended, unread (would be "done"), 3 subagents still running
        sess('sub', { profile: 'default', source: 'local', last_active: ago(1), last_read_at: ago(5), unread: true }),
        // turn ended, only a background process left
        sess('bg', { profile: 'default', last_active: ago(2) }),
        // waiting on you beats working
        sess('ask', { profile: 'default', last_active: ago(3) }),
        // nothing left running: done as before
        sess('done', { profile: 'default', last_active: ago(4) }),
        // parked with a Later date, but its subagents still run
        sess('later', { profile: 'default', last_active: ago(500) })
      ],
      live: [{ session_key: 'ask', status: 'waiting' }],
      work: [
        { session_id: 'sub', subagents: 3, background: 0, tasks: [] },
        { session_id: 'bg', subagents: 0, background: 1 },
        { session_id: 'ask', subagents: 1, background: 0 },
        { session_id: 'later', subagents: 1, background: 0 }
      ]
    }
  ]
  const scheduled = { 'local|default|later': { dueAt: NOW + 86400_000, setAt: NOW - 600 * 60_000 } }
  const by = Object.fromEntries(L.buildRows(results, { read, nowMs: NOW, scheduled }).map(r => [r.id, r]))
  assert.equal(by.sub.status, 'working')
  assert.deepEqual([by.sub.subagents, by.sub.background], [3, 0])
  assert.equal(by.bg.status, 'working')
  assert.equal(by.ask.status, 'needs')
  assert.equal(by.done.status, 'unread')
  assert.equal(by.later.status, 'working')
  const shelves = L.groupShelves(Object.values(by), { doneSince: NOW - 60 * 60_000 })
  const ids = id => (shelves.find(s => s.id === id)?.rows || []).map(r => r.id).sort()
  assert.deepEqual(ids('working'), ['bg', 'later', 'sub'])
  assert.deepEqual(ids('ready'), ['ask', 'done'])
  // no roster (older backend or failed call): unchanged behaviour
  const plain = L.buildRows([{ ...results[0], work: null }], { read, nowMs: NOW })
  assert.equal(plain.find(r => r.id === 'sub').status, 'unread')
})

test('fetchAll asks subagent.roster per profile and survives a backend without it', async () => {
  const { host } = await import('@hermes/plugin-sdk')
  const calls = []
  host.profileRoutes = async () => [route('dev'), route('default')]
  host.listPersistedSessions = async (_r, { profile }) => ({ sessions: [sess(`${profile}-1`, { profile })] })
  host.requestProfile = async (r, method, params) => {
    calls.push([r.profile, method, params])
    if (method === 'subagent.roster' && r.profile === 'default') throw new Error('method not found')
    if (method === 'subagent.roster') return { sessions: [{ session_id: 'dev-1', subagents: 2, background: 0 }] }
    return { sessions: [] }
  }
  const out = await L.fetchAll()
  assert.deepEqual(
    calls.filter(c => c[1] === 'subagent.roster').map(c => [c[0], c[2]]).sort(),
    [['default', { profile: 'default' }], ['dev', { profile: 'dev' }]]
  )
  const dev = out.find(r => r.profile === 'dev')
  const def = out.find(r => r.profile === 'default')
  assert.equal(dev.ok, true)
  assert.deepEqual(dev.work, [{ session_id: 'dev-1', subagents: 2, background: 0 }])
  assert.equal(def.ok, true)
  assert.equal(def.work, null)
})

test('revivedSettled: a reply after you archived from here brings the session back', () => {
  const at = NOW - 60 * 60_000 // archived an hour ago
  const map = {
    'local|dev|replied': { key: 'local|dev|replied', id: 'replied', profile: 'dev', connectionId: 'local', settledAt: at },
    'local|dev|quiet': { key: 'local|dev|quiet', id: 'quiet', profile: 'dev', connectionId: 'local', settledAt: at },
    'local|dev|tail': { key: 'local|dev|tail', id: 'tail', profile: 'dev', connectionId: 'local', settledAt: at },
    'local|ops|replied': { key: 'local|ops|replied', id: 'replied', profile: 'ops', connectionId: 'local', settledAt: at }
  }
  const results = [
    {
      ok: true,
      profile: 'dev',
      route: route('dev'),
      archived: [
        sess('replied', { profile: 'dev', archived: true, last_active: ago(5) }), // reply 55 min after the archive
        sess('quiet', { profile: 'dev', archived: true, last_active: ago(61) }), // last activity before the archive
        sess('tail', { profile: 'dev', archived: true, last_active: sec(at + 30_000) }), // end-of-turn write inside the grace
        sess('elsewhere', { profile: 'dev', archived: true, last_active: ago(1) }) // archived in Hermes, not from here
      ]
    },
    { ok: true, profile: 'ops', route: route('ops'), archived: null },
    { ok: false, profile: 'researcher', route: route('researcher') }
  ]
  assert.deepEqual(L.revivedSettled(map, results).map(r => r.key), ['local|dev|replied'])
  assert.deepEqual(L.revivedSettled({}, results), [])
  assert.deepEqual(L.revivedSettled(map, null), [])
})

test('fetchAll peeks at recently active archived sessions through the REST door', async () => {
  const { host } = await import('@hermes/plugin-sdk')
  const paths = []
  host.profileRoutes = async () => [route('dev')]
  host.listPersistedSessions = async () => ({ sessions: [] })
  host.requestProfile = async () => ({ sessions: [] })
  globalThis.window = {
    hermesDesktop: {
      api: async req => {
        paths.push(req.path)
        return { sessions: [sess('a1', { profile: 'dev', archived: true }), sess('pinned-live', { profile: 'dev', pinned: true })] }
      }
    }
  }
  const [dev] = await L.fetchAll()
  assert.equal(paths.length, 1)
  const u = new URL(paths[0], 'http://x')
  assert.equal(u.pathname, '/api/profiles/sessions')
  assert.equal(u.searchParams.get('archived'), 'only')
  assert.equal(u.searchParams.get('order'), 'recent')
  assert.equal(u.searchParams.get('profile'), 'dev')
  // pinned live rows the backend back-fills are not archived: left out
  assert.deepEqual(dev.archived.map(s => s.id), ['a1'])
  // no REST door (or it fails): null, the rest still loads
  globalThis.window = {}
  const [dev2] = await L.fetchAll()
  assert.equal(dev2.ok, true)
  assert.equal(dev2.archived, null)
  delete globalThis.window
})
