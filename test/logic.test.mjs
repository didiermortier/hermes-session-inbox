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

test('settled records: add (a local mark), cap, remove', () => {
  const r = (id, extra = {}) => ({ key: `local|dev|${id}`, id, profile: 'dev', connectionId: 'local', agent: 'dev', title: `t-${id}`, lastActive: 1, ...extra })
  let m = L.addSettled({}, [r('a'), r('b')], 1000)
  assert.deepEqual(Object.keys(m).sort(), ['local|dev|a', 'local|dev|b'])
  assert.equal(m['local|dev|a'].settledAt, 1000)
  assert.equal(m['local|dev|a'].local, true, 'a mark made here, Hermes is not changed')
  // cap keeps the most recently settled
  m = L.addSettled(m, [r('c')], 2000, 2)
  assert.equal(Object.keys(m).length, 2)
  assert.ok('local|dev|c' in m)
  // remove
  assert.deepEqual(Object.keys(L.removeSettled(m, ['local|dev|c'])).length, 1)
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

test('archive is local: buildRows hides a session archived here until you work in it again', () => {
  const at = NOW - 60 * 60_000 // archived an hour ago
  const rec = (id, extra = {}) => ({ key: `local|dev|${id}`, id, profile: 'dev', connectionId: 'local', agent: 'dev', title: id, settledAt: at, local: true, ...extra })
  const settled = {
    'local|dev|quiet': rec('quiet'),
    'local|dev|replied': rec('replied'),
    'local|dev|tail': rec('tail'),
    // archived in Hermes by an older version, now listed again (un-archived there)
    'local|dev|legacy': rec('legacy', { local: undefined })
  }
  const results = [
    {
      ok: true,
      profile: 'dev',
      route: route('dev'),
      sessions: [
        sess('quiet', { profile: 'dev', last_active: ago(61) }), // last activity before the archive
        sess('replied', { profile: 'dev', last_active: ago(5) }), // a reply 55 min after the archive
        sess('tail', { profile: 'dev', last_active: sec(at + 30_000) }), // end-of-turn write inside the grace
        sess('legacy', { profile: 'dev', last_active: ago(600) }),
        sess('plain', { profile: 'dev' })
      ],
      live: [],
      work: []
    }
  ]
  const rows = L.buildRows(results, { read: L.freshReadState(NOW), settled, nowMs: NOW })
  assert.deepEqual(rows.map(r => r.id).sort(), ['legacy', 'plain', 'replied'])
  // the spent records: a reply here, an un-archive in Hermes
  assert.deepEqual(L.settledBack(settled, rows), { revived: ['local|dev|replied'], cleared: ['local|dev|legacy'] })
  assert.deepEqual(L.settledBack({}, rows), { revived: [], cleared: [] })
  // the Archived shelf never shows a session that is listed again
  const shelf = L.settledRows(settled, new Set(rows.map(r => r.key)))
  assert.deepEqual(shelf.map(r => r.id).sort(), ['quiet', 'tail'])
  assert.equal(shelf.find(r => r.id === 'quiet').local, true)
  // isArchivedHere: only local marks, only until worked in
  assert.equal(L.isArchivedHere(rec('x'), at - 1000), true)
  assert.equal(L.isArchivedHere(rec('x'), at + 120_000), false)
  assert.equal(L.isArchivedHere(rec('x', { local: undefined }), at - 1000), false)
  assert.equal(L.isArchivedHere(undefined, at), false)
})

test('unarchiveInHermes (records from before 1.0.8): session.archive, opens the session when Desktop needs it', async () => {
  const { host } = await import('@hermes/plugin-sdk')
  host.profileRoutes = async () => [route('dev')]
  const calls = []
  let opened = 0
  host.openSession = async (id, opts) => {
    calls.push(['open', id, opts.profile])
    opened++
  }
  // works only once the session is open in this window
  host.requestProfile = async (_r, method, params) => {
    calls.push([method, params])
    if (!opened) throw new Error('Session revision unavailable; reopen the session before editing metadata')
    return { ok: true }
  }
  const rec = { key: 'local|dev|old', id: 'old', profile: 'dev', connectionId: 'local' }
  assert.equal(await L.unarchiveInHermes(rec, { wait: 0 }), 'done')
  assert.deepEqual(calls[0], ['session.archive', { session_id: 'old', archived: false, profile: 'dev' }])
  assert.deepEqual(calls[1], ['open', 'old', 'dev'])
  assert.equal(calls.filter(c => c[0] === 'session.archive').length, 2)
  // gone from Hermes: 'gone', no open
  calls.length = 0
  opened = 0
  host.requestProfile = async () => {
    throw new Error('Session not found')
  }
  assert.equal(await L.unarchiveInHermes(rec, { wait: 0 }), 'gone')
  assert.equal(calls.length, 0)
  // keeps failing: the last error, tried a bounded number of times
  let n = 0
  host.requestProfile = async () => {
    n++
    throw new Error('Session revision unavailable')
  }
  assert.match(await L.unarchiveInHermes(rec, { wait: 0, tries: 3 }), /revision unavailable/)
  assert.equal(n, 3)
  // no route to that agent
  assert.match(await L.unarchiveInHermes({ ...rec, profile: 'ghost' }, { wait: 0 }), /no route/)
})

test('no raw Desktop bridge: plugin.js never touches window.hermesDesktop or /api/', async () => {
  const { readFile } = await import('node:fs/promises')
  const src = await readFile(new URL('../desktop/plugin.js', import.meta.url), 'utf8')
  assert.ok(!src.includes('hermesDesktop'))
  assert.ok(!/['"`]\/api\//.test(src))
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

test('grantFor: the nearest granted folder that holds a path', () => {
  const grants = [
    { id: 'g1', name: 'Projects', path: '/Users/me/Hermes/Projects' },
    { id: 'g2', name: 'Today', path: '/Users/me/Hermes/Projects/Today/' },
    { id: 'g3', name: 'Proj', path: '/Users/me/Hermes/Proj' }
  ]
  assert.equal(L.grantFor(grants, '/Users/me/Hermes/Projects/Garden').id, 'g1')
  assert.equal(L.grantFor(grants, '/Users/me/Hermes/Projects').id, 'g1')
  assert.equal(L.grantFor(grants, '/Users/me/Hermes/Projects/Today/app').id, 'g2')
  // a sibling with a shared prefix is not inside
  assert.equal(L.grantFor(grants, '/Users/me/Hermes/ProjectsOld/x'), null)
  assert.equal(L.grantFor(grants, '/Users/me/Hermes'), null)
  assert.equal(L.grantFor([], '/Users/me'), null)
  assert.equal(L.grantFor(grants, 'relative'), null)
})

test('resolveFolderIcon: reads the picture through ctx.files inside a granted folder, walks up, falls back to nothing', async () => {
  const PNG = 'data:image/png;base64,iVBORw0KGgo='
  const grants = [{ id: 'g1', name: 'Projects', path: '/Users/me/Hermes/Projects' }]
  const calls = []
  // tree: relative path inside g1 -> file names
  const files = tree => ({
    list: async (folder, path) => {
      calls.push(['list', folder, path])
      return tree[path] ? { ok: true, truncated: false, entries: tree[path].map(name => ({ name, path: path ? `${path}/${name}` : name, isDirectory: false })) } : { ok: false, error: 'not-found', message: 'x' }
    },
    readDataUrl: async (folder, path) => {
      calls.push(['read', folder, path])
      return { ok: true, url: PNG }
    }
  })
  // icon in the folder itself
  assert.equal(await L.resolveFolderIcon('/Users/me/Hermes/Projects/Today', files({ Today: ['a.md', 'folder-icon.png'] }), grants), PNG)
  assert.deepEqual(calls.find(c => c[0] === 'read'), ['read', 'g1', 'Today/folder-icon.png'])
  // icon one level up (a sub-repo)
  assert.equal(await L.resolveFolderIcon('/Users/me/Hermes/Projects/Garden/garden', files({ 'Garden/garden': ['src'], Garden: ['folder-icon.svg'] }), grants), PNG)
  // the granted folder itself holds the icon (relative path '')
  const own = [{ id: 'g9', name: 'Today', path: '/Users/me/Hermes/Projects/Today' }]
  calls.length = 0
  assert.equal(await L.resolveFolderIcon('/Users/me/Hermes/Projects/Today', files({ '': ['folder-icon.png'] }), own), PNG)
  assert.deepEqual(calls.find(c => c[0] === 'read'), ['read', 'g9', 'folder-icon.png'])
  // no icon anywhere: ''
  assert.equal(await L.resolveFolderIcon('/Users/me/Hermes/Projects/Today', files({ Today: ['a.md'] }), grants), '')
  // not inside any grant, or an agent folder: no calls at all
  calls.length = 0
  assert.equal(await L.resolveFolderIcon('/Users/me/Elsewhere/x', files({}), grants), '')
  assert.equal(await L.resolveFolderIcon('/Users/me/Hermes/Agents/coder', files({}), [{ id: 'h', path: '/Users/me/Hermes' }]), '')
  assert.equal(calls.length, 0)
  // no ctx.files (web app), a throwing door, not an image: ''
  assert.equal(await L.resolveFolderIcon('/Users/me/Hermes/Projects/Today', null, grants), '')
  const boom = { list: async () => { throw new Error('down') }, readDataUrl: async () => ({ ok: true, url: PNG }) }
  assert.equal(await L.resolveFolderIcon('/Users/me/Hermes/Projects/Today', boom, grants), '')
  const notImage = { list: async () => ({ ok: true, entries: [{ name: 'folder-icon.png', isDirectory: false }] }), readDataUrl: async () => ({ ok: true, url: 'data:text/plain;base64,AA' }) }
  assert.equal(await L.resolveFolderIcon('/Users/me/Hermes/Projects/Today', notImage, grants), '')
  const refused = { list: async () => ({ ok: true, entries: [{ name: 'folder-icon.png', isDirectory: false }] }), readDataUrl: async () => ({ ok: false, error: 'too-large', message: 'x' }) }
  assert.equal(await L.resolveFolderIcon('/Users/me/Hermes/Projects/Today', refused, grants), '')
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

test('parentFolder', () => {
  assert.equal(L.parentFolder('/a/b/c'), '/a/b')
  assert.equal(L.parentFolder('/a/b/'), '/a')
  assert.equal(L.parentFolder('/a'), '/')
  assert.equal(L.parentFolder('/'), '/')
  assert.equal(L.parentFolder(''), '/')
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

test('rangeKeys: shift-click picks from the anchor to the row, either way', () => {
  const order = ['a', 'b', 'c', 'd', 'e']
  assert.deepEqual(L.rangeKeys(order, 'b', 'd'), ['b', 'c', 'd'])
  assert.deepEqual(L.rangeKeys(order, 'd', 'b'), ['b', 'c', 'd'])
  assert.deepEqual(L.rangeKeys(order, 'c', 'c'), ['c'])
  assert.deepEqual(L.rangeKeys(order, null, 'c'), ['c'], 'no anchor: just the row')
  assert.deepEqual(L.rangeKeys(order, 'gone', 'c'), ['c'], 'anchor no longer shown: just the row')
  assert.deepEqual(L.rangeKeys(order, 'a', 'gone'), [], 'row not shown: nothing')
})

test('canLater: not while working, waiting for you or archived', () => {
  assert.equal(L.canLater({ status: 'idle' }), true)
  assert.equal(L.canLater({ status: 'scheduled' }), true)
  assert.equal(L.canLater({ status: 'working' }), false)
  assert.equal(L.canLater({ status: 'needs' }), false)
  assert.equal(L.canLater({ status: 'settled', settled: true }), false)
  assert.equal(L.canLater(null), false)
})

test('bulkPlan: each button acts on the picked rows it can; Pin pins unless all are pinned', () => {
  const r = (key, status, extra = {}) => ({ key, status, pinned: false, ...extra })
  const idle = r('a', 'idle')
  const pinned = r('b', 'unread', { pinned: true })
  const working = r('c', 'working')
  const needs = r('d', 'needs')
  const old = r('e', 'settled', { settled: true })
  const plan = L.bulkPlan([idle, pinned, working, needs, old])
  assert.deepEqual(plan.archive.map(x => x.key), ['a', 'b'], 'pinned may be archived on purpose; working and needs not')
  assert.deepEqual(plan.later.map(x => x.key), ['a', 'b'])
  assert.equal(plan.pinTo, true)
  assert.deepEqual(plan.pin.map(x => x.key), ['a', 'c', 'd'], 'only rows whose pin changes')
  assert.deepEqual(plan.unarchive.map(x => x.key), ['e'])
  const allPinned = L.bulkPlan([pinned, r('f', 'idle', { pinned: true })])
  assert.equal(allPinned.pinTo, false, 'all pinned: the button unpins')
  assert.deepEqual(allPinned.pin.map(x => x.key), ['b', 'f'])
  const none = L.bulkPlan([])
  assert.deepEqual([none.archive, none.later, none.pin, none.unarchive], [[], [], [], []])
})

test('hidden agents: their rows leave the list; the last agent shown stays', () => {
  const rows = [{ key: 1, agent: 'dev' }, { key: 2, agent: 'ops' }, { key: 3, agent: 'hermes' }]
  assert.deepEqual(L.withoutHidden(rows, ['ops']).map(r => r.key), [1, 3])
  assert.equal(L.withoutHidden(rows, []), rows)
  const present = ['hermes', 'dev', 'ops']
  assert.deepEqual(L.toggleHidden({ hidden: [], agents: ['ops', 'dev'] }, 'ops', present), { hidden: ['ops'], agents: ['dev'] }, 'hiding also drops it from the agent filter')
  assert.deepEqual(L.toggleHidden({ hidden: ['ops'], agents: [] }, 'ops', present), { hidden: [] }, 'show it again')
  assert.equal(L.toggleHidden({ hidden: ['ops', 'dev'], agents: [] }, 'hermes', present), null, 'never hide the last one')
})

test('agentKey: a profile on another connection is its own agent', () => {
  assert.equal(L.agentKey('default', { mode: 'local', connectionId: 'local' }), 'hermes')
  assert.equal(L.agentKey('ops', { mode: 'local', connectionId: 'local' }), 'ops')
  assert.equal(L.agentKey('default', { mode: 'remote', connectionId: 'faro' }), 'hermes@faro')
  assert.equal(L.agentKey('ops', undefined), 'ops')
  assert.equal(L.agentLabel('hermes@faro'), 'hermes · faro')
  assert.equal(L.agentLabel('dev'), 'dev')
})

test('buildRows: same profile name on two connections gives two agents', () => {
  const s = (id, extra = {}) => ({ id, title: id, message_count: 3, source: 'desktop', last_active: 1000, started_at: 900, ...extra })
  const rows = L.buildRows(
    [
      { ok: true, profile: 'default', route: { connectionId: 'local', mode: 'local', profile: 'default' }, sessions: [s('a')], live: [], work: [] },
      { ok: true, profile: 'default', route: { connectionId: 'faro', mode: 'remote', profile: 'default' }, sessions: [s('b')], live: [], work: [] }
    ],
    { read: { since: 0, ids: {} }, settled: {}, scheduled: {} }
  )
  assert.deepEqual(rows.map(r => r.agent).sort(), ['hermes', 'hermes@faro'])
  assert.deepEqual(L.filterRows(rows, { agents: ['hermes'] }).map(r => r.id), ['a'])
  assert.deepEqual(L.filterRows(rows, { query: 'faro' }).map(r => r.id), ['b'], 'search finds the connection name')
})

test('filterSummary: short words for the filter line', () => {
  assert.equal(L.filterSummary([], []), 'All agents and folders')
  assert.equal(L.filterSummary(['ops'], []), 'ops')
  assert.equal(L.filterSummary(['hermes', 'ops'], ['Mar']), 'hermes, ops · Mar')
  assert.equal(L.filterSummary(['a', 'b', 'c'], ['x', 'y', 'z']), '3 agents · 3 folders')
  assert.equal(L.filterSummary([], ['Mar']), 'Mar')
})

test('agentOrder: most used in the last week first', () => {
  const now = 10 * 86_400_000
  const old = now - 20 * 86_400_000
  const rows = [
    { agent: 'ops', lastActive: now }, { agent: 'ops', lastActive: now }, { agent: 'dev', lastActive: now },
    { agent: 'hermes', lastActive: old }, { agent: 'hermes', lastActive: old }, { agent: 'hermes', lastActive: old }
  ]
  const order = L.agentOrder([{ agent: 'hermes' }, { agent: 'dev' }, { agent: 'zed' }, { agent: 'ops' }, { agent: 'amy' }], rows, now).map(a => a.agent)
  assert.deepEqual(order, ['ops', 'dev', 'hermes', 'amy', 'zed'])
})

test('searchSections: every group with a hit, in order, Earlier and Archived capped', () => {
  const mk = (id, n) => Array.from({ length: n }, (_, i) => ({ key: `${id}${i}` }))
  const shelves = [
    { id: 'ready', label: 'Ready for you', rows: mk('r', 2) },
    { id: 'working', label: 'Working', rows: mk('w', 30) },
    { id: 'settled', label: 'Archived', rows: mk('s', 30) }
  ]
  const out = L.searchSections(shelves, { settled: 25 })
  assert.deepEqual(out.map(s => s.id), ['ready', 'working', 'settled'])
  assert.deepEqual(out.map(s => s.label), ['Ready for you', 'Working', 'Archived'])
  assert.equal(out[1].shown.length, 30, 'Working is never capped')
  assert.equal(out[2].shown.length, 25)
  assert.equal(out[2].more, 5)
  assert.equal(out[2].rows.length, 30, 'the header counts every hit')
  assert.equal(L.searchSections(shelves, { settled: 50 })[2].more, 0)
  assert.deepEqual(L.searchSections([]), [])
})

test('search reaches Archived, Scheduled and Working, grouped by where they live', () => {
  const read = L.freshReadState(NOW - 86_400_000)
  const res = [{
    ok: true, profile: 'dev', route: route('dev'),
    sessions: [
      sess('a', { title: 'Coolify deploy plan' }),
      sess('b', { title: 'Coolify on the VPS' }),
      sess('c', { title: 'Mac mini RAM' })
    ],
    live: [{ id: 'b', status: 'working' }]
  }]
  const scheduled = { 'local|dev|a': L.scheduledRecord({ key: 'local|dev|a', id: 'a', profile: 'dev' }, NOW + 86_400_000, NOW) }
  const rows = L.buildRows(res, { read, scheduled, nowMs: NOW })
  const settled = [{ key: 'local|ops|z', id: 'z', agent: 'ops', folder: '', title: 'Evaluate Coolify', status: 'settled', settled: true }]
  const query = 'coolify'
  const shelves = L.groupShelves(L.filterRows(rows, { query }), { settled: L.filterRows(settled, { query }) })
  const out = L.searchSections(shelves)
  assert.deepEqual(out.map(s => [s.id, s.rows.map(r => r.id)]), [['working', ['b']], ['scheduled', ['a']], ['settled', ['z']]])
})

test('matchesOutsideFilter: hits the agent or folder filter hides', () => {
  const rows = [
    { agent: 'dev', folder: '', title: 'Coolify one', preview: '' },
    { agent: 'ops', folder: '', title: 'Coolify two', preview: '' },
    { agent: 'ops', folder: '', title: 'Other', preview: '' }
  ]
  assert.equal(L.matchesOutsideFilter(rows, { agents: ['dev'], query: 'coolify' }), 1)
  assert.equal(L.matchesOutsideFilter(rows, { agents: [], query: 'coolify' }), 0, 'no filter, nothing hidden')
  assert.equal(L.matchesOutsideFilter(rows, { agents: ['dev'], query: '  ' }), 0, 'no search, no count')
})

test('setArchivedInHermes: archive in Hermes, opening the session only when Desktop needs it', async () => {
  const { host } = await import('@hermes/plugin-sdk')
  host.profileRoutes = async () => [route('ops')]
  const calls = []
  let opened = 0
  let told = 0
  host.openSession = async id => {
    calls.push(['open', id])
    opened++
  }
  host.requestProfile = async (_r, method, params) => {
    calls.push([method, params])
    if (!opened) throw new Error('Session revision unavailable; reopen the session before editing metadata')
    return { ok: true }
  }
  const rec = { key: 'local|ops|c', id: 'c', profile: 'ops', connectionId: 'local' }
  assert.equal(await L.setArchivedInHermes(rec, true, { wait: 0, onOpen: () => told++ }), 'done')
  assert.deepEqual(calls[0], ['session.archive', { session_id: 'c', archived: true, profile: 'ops' }])
  assert.deepEqual(calls[1], ['open', 'c'])
  assert.equal(told, 1)
  // already open in this window: one call, no open
  calls.length = 0
  told = 0
  assert.equal(await L.setArchivedInHermes(rec, true, { wait: 0, onOpen: () => told++ }), 'done')
  assert.deepEqual(calls, [['session.archive', { session_id: 'c', archived: true, profile: 'ops' }]])
  assert.equal(told, 0)
  // unarchiveInHermes is the same call with archived: false
  calls.length = 0
  assert.equal(await L.unarchiveInHermes(rec, { wait: 0 }), 'done')
  assert.equal(calls[0][1].archived, false)
})

test('markInHermes: flags kept records only', () => {
  const map = { a: { key: 'a', local: true }, b: { key: 'b', local: true } }
  const next = L.markInHermes(map, ['a', 'gone'], 5)
  assert.deepEqual(next.a, { key: 'a', local: true, hermes: true, hermesAt: 5 })
  assert.equal(next.b.hermes, undefined)
  assert.equal('gone' in next, false)
  assert.equal(map.a.hermes, undefined, 'the old map is not changed')
})

test('archived in Hermes from here: a stale listing keeps it archived, a later one means un-archived elsewhere', () => {
  const at = NOW - 10 * 60_000
  const rec = { key: 'local|ops|c', id: 'c', local: true, settledAt: at, hermes: true, hermesAt: at + 1000 }
  // listed within two minutes of the Hermes archive: a read already on its way
  assert.equal(L.isArchivedHere(rec, at - 1000, 60_000, at + 60_000), true)
  // listed later: un-archived in Chats or on the phone
  assert.equal(L.isArchivedHere(rec, at - 1000, 60_000, NOW), false)
  assert.deepEqual(L.settledBack({ [rec.key]: rec }, [{ key: rec.key }], NOW), { revived: [], cleared: [rec.key] })
  // a mark only here behaves as before
  const plain = { ...rec, hermes: undefined, hermesAt: undefined }
  assert.equal(L.isArchivedHere(plain, at - 1000, 60_000, NOW), true)
  assert.deepEqual(L.settledBack({ [rec.key]: plain }, [{ key: rec.key }], NOW), { revived: [rec.key], cleared: [] })
})

test('queueHermes: one task at a time, in order, a failure does not stop the next', async () => {
  const seen = []
  const slow = L.queueHermes(async () => {
    await new Promise(r => setTimeout(r, 20))
    seen.push('archive')
    throw new Error('boom')
  })
  const undo = L.queueHermes(async () => {
    seen.push('undo')
    return 'ok'
  })
  await assert.rejects(slow, /boom/)
  assert.equal(await undo, 'ok')
  assert.deepEqual(seen, ['archive', 'undo'])
})

test('setArchivedInHermes: a Desktop with setPersistedSessionArchived is used first, nothing opened', async () => {
  const { host } = await import('@hermes/plugin-sdk')
  host.profileRoutes = async () => [route('ops')]
  const calls = []
  host.openSession = async id => calls.push(['open', id])
  host.requestProfile = async () => calls.push(['rpc'])
  host.setPersistedSessionArchived = async (r, opts) => {
    calls.push(['sdk', r.profile, opts])
    return { ok: true }
  }
  const rec = { key: 'local|ops|c', id: 'c', profile: 'ops', connectionId: 'local' }
  try {
    assert.equal(await L.setArchivedInHermes(rec, true, { wait: 0 }), 'done')
    assert.deepEqual(calls, [['sdk', 'ops', { sessionId: 'c', profile: 'ops', archived: true }]])
    host.setPersistedSessionArchived = async () => {
      throw new Error('Session not found')
    }
    assert.equal(await L.setArchivedInHermes(rec, false, { wait: 0 }), 'gone')
    host.setPersistedSessionArchived = async () => {
      throw new Error('HTTP 500')
    }
    assert.match(await L.setArchivedInHermes(rec, true, { wait: 0 }), /500/)
  } finally {
    delete host.setPersistedSessionArchived
  }
})
