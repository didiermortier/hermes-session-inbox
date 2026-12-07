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

test('deriveStatus uses live status first, never guesses for desktop sessions', () => {
  assert.equal(L.deriveStatus(sess('a'), 'waiting'), 'needs')
  assert.equal(L.deriveStatus(sess('a'), 'working'), 'working')
  assert.equal(L.deriveStatus(sess('a'), 'starting'), 'working')
  assert.equal(L.deriveStatus(sess('a'), 'idle'), 'idle')
  // desktop session, backend says recently active, live list does not hold it: idle
  assert.equal(L.deriveStatus(sess('a', { is_active: true }), undefined), 'idle')
  // kanban worker runs in another process: backend is_active is the only signal
  assert.equal(L.deriveStatus(sess('a', { is_active: true, source: 'kanban' }), undefined), 'working')
  assert.equal(L.deriveStatus(sess('a', { is_active: false, source: 'kanban' }), undefined), 'idle')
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
  // cron runs are never claimed unread by local marks
  assert.equal(L.isUnread(sess('a', { source: 'cron', last_active: ago(10) }), 'k', read), false)
})

test('isListable drops hidden, archived, subagents, internal children, empty sessions', () => {
  assert.equal(L.isListable(sess('a')), true)
  assert.equal(L.isListable(sess('a', { hidden: true })), false)
  assert.equal(L.isListable(sess('a', { archived: true })), false)
  assert.equal(L.isListable(sess('a', { source: 'subagent' })), false)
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
      sess('o1', { profile: 'ops', source: 'kanban', is_active: true, last_active: ago(1) }),
      sess('o2', { profile: 'ops', source: 'kanban', last_active: ago(20) }),
      sess('same', { profile: 'ops', last_active: ago(5000) }),
      sess('o-sub', { profile: 'ops', source: 'subagent' })
    ],
    live: null
  },
  { ok: false, profile: 'researcher', route: route('researcher'), error: 'timed out' }
]

test('buildRows merges profiles, keys by profile, sorts by recency', () => {
  const read = { since: NOW - 60 * 60_000, ids: {} }
  const rows = L.buildRows(fixture(), { read })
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
  assert.equal(by['local|ops|o2'].status, 'unread') // kanban, finished after install
  assert.equal(by['local|default|d2'].status, 'idle')
  assert.equal(by['local|default|d1'].agent, 'hermes')
  assert.equal(by['local|ops|o2'].route.targetProfile, 'ops')
})

test('focused session is never unread; pin overrides win until refetch', () => {
  const read = { since: NOW - 60 * 60_000, ids: {} }
  const rows = L.buildRows(fixture(), { read, focusedKey: 'local|ops|o2', pinOverrides: { 'local|default|d3': true } })
  const by = Object.fromEntries(rows.map(r => [r.key, r]))
  assert.equal(by['local|ops|o2'].status, 'idle')
  assert.equal(by['local|default|d3'].pinned, true)
})

test('groupShelves: order Needs, Working, Done, Pinned, Settled; empty shelves dropped', () => {
  const read = { since: NOW - 60 * 60_000, ids: {} }
  const shelves = L.groupShelves(L.buildRows(fixture(), { read }))
  assert.deepEqual(
    shelves.map(s => [s.id, s.rows.map(r => r.id)]),
    [
      ['needs', ['d1']],
      ['working', ['o1']],
      ['done', ['o2']],
      ['pinned', ['d2']],
      ['settled', ['d3', 'same', 'same']]
    ]
  )
  const onlyIdle = L.groupShelves(L.buildRows(fixture(), { read }).filter(r => r.status === 'idle' && !r.pinned))
  assert.deepEqual(onlyIdle.map(s => s.id), ['settled'])
})

test('filterRows by agent chips and search', () => {
  const read = { since: NOW - 60 * 60_000, ids: {} }
  const rows = L.buildRows(fixture(), { read })
  assert.equal(L.filterRows(rows, { agents: ['ops'] }).length, 3)
  assert.equal(L.filterRows(rows, { agents: ['hermes'] }).length, 4)
  assert.equal(L.filterRows(rows, { agents: ['hermes', 'ops'] }).length, 7)
  assert.deepEqual(L.filterRows(rows, { query: 'T-D2' }).map(r => r.id), ['d2'])
  assert.equal(L.filterRows(rows, { query: '   ' }).length, 7)
})

test('markRowsRead clears Done; mark-all moves the watermark', () => {
  const read = { since: NOW - 60 * 60_000, ids: {} }
  const rows = L.buildRows(fixture(), { read })
  const unread = rows.filter(r => r.status === 'unread')
  const after = L.markRowsRead(read, unread, NOW, { all: true })
  assert.equal(after.since, NOW)
  const rows2 = L.buildRows(fixture(), { read: after })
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

test('register() wires a docked pane, a palette command and a keybind', () => {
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
  // first run stores an install watermark
  assert.equal(typeof store.get('read').since, 'number')
})
