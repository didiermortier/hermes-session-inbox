// The Inbox shelf: results of scheduled jobs that core filed into its Inbox.
// Run: node --import ./test/register-stubs.mjs --test test/
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { _internals as L } from '../desktop/plugin.js'

const NOW = Date.UTC(2026, 11, 17, 15, 0, 0)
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
  ended_at: null,
  last_activity_at: null,
  last_activity_description: '',
  ...extra
})
// A finished cron run, as the session list returns it.
const run = (id, minAgo, extra = {}) =>
  sess(id, { source: 'cron', title: `Personal · mail and reminders · Dec 17`, message_count: 2, started_at: ago(minAgo + 1), last_active: ago(minAgo), ended_at: ago(minAgo), last_read_at: 0, unread: true, ...extra })
// Its core Inbox item (`inbox.list`), delivered a moment after the run ended.
const item = (id, minAgo, extra = {}) => ({
  session_id: id,
  job_id: `job-${id}`,
  job_name: 'Personal · mail and reminders',
  delivered_at: ago(minAgo) + 0.5,
  preview: '3 new mails, 1 reminder due today',
  unread: true,
  running: false,
  ...extra
})
const read = { since: NOW - 86_400_000, ids: {} }
const key = id => `local|default|${id}`

test('inboxParts: the area before " · " is the badge, the rest the title', () => {
  assert.deepEqual(L.inboxParts('Personal · mail and reminders'), { area: 'Personal', title: 'mail and reminders' })
  assert.deepEqual(L.inboxParts('Atmosphere · feeds · weekly'), { area: 'Atmosphere', title: 'feeds · weekly' })
  assert.deepEqual(L.inboxParts('Nightly backup check'), { area: '', title: 'Nightly backup check' })
  assert.deepEqual(L.inboxParts(' · odd'), { area: '', title: '· odd' })
  assert.deepEqual(L.inboxParts(''), { area: '', title: 'Scheduled job' })
})

test('plainPreview: the second line drops Markdown marks', () => {
  assert.equal(L.plainPreview('**Do** Answer Elena, `cron` job'), 'Do Answer Elena, cron job')
  assert.equal(L.plainPreview('## Summary\n\n__two__  lines'), 'Summary two lines')
  assert.equal(L.plainPreview('snake_case stays'), 'snake_case stays')
  assert.equal(L.plainPreview(null), '')
})

test('isListable: a cron run shows only when core filed it into its Inbox', () => {
  const inbox = L.inboxMap([item('c1', 5)])
  assert.equal(L.isListable(run('c1', 5)), false, 'no inbox: still hidden')
  assert.equal(L.isListable(run('c1', 5), inbox), true)
  assert.equal(L.isListable(run('c2', 5), inbox), false, 'a cron run without the marker stays hidden')
  assert.equal(L.isListable(sess('k', { source: 'kanban' }), new Set(['k'])), false, 'only cron runs')
  assert.equal(L.inboxMap([null, { session_id: '' }, item('a', 1), item('a', 2)]).size, 1)
})

test('buildRows: an Inbox item is a row with area, job title, preview and unread; it sits in the Inbox shelf', () => {
  const res = [{
    ok: true, profile: 'default', route: route('default'),
    sessions: [run('c1', 5), run('c2', 30), sess('d1', { last_active: ago(2), last_read_at: 0, unread: true }), sess('w1'), sess('e1', { last_active: ago(5000) })],
    live: [{ id: 'w1', status: 'working' }],
    listFull: true,
    inbox: [item('c1', 5), item('c3', 1200, { job_name: 'Atmosphere · weekly feeds', unread: false })]
  }]
  const rows = L.buildRows(res, { read, nowMs: NOW })
  const c1 = rows.find(r => r.id === 'c1')
  assert.equal(c1.title, 'Personal · mail and reminders')
  assert.equal(c1.preview, '3 new mails, 1 reminder due today')
  assert.equal(c1.inbox.area, 'Personal')
  assert.equal(c1.inbox.title, 'mail and reminders')
  assert.equal(c1.inbox.unread, true)
  assert.equal(c1.inbox.deliveredAt, (ago(5) + 0.5) * 1000)
  assert.equal(c1.status, 'unread')
  assert.equal(c1.lastActive, c1.inbox.deliveredAt, 'sorted by delivery time')
  assert.equal(rows.some(r => r.id === 'c2'), false, 'a cron run without the marker stays hidden')
  // c3: older than the full session list reaches (newest 300): a stand-in row.
  const c3 = rows.find(r => r.id === 'c3')
  assert.equal(c3.inbox.area, 'Atmosphere')
  assert.equal(c3.inbox.unread, false)
  assert.equal(c3.status, 'idle')
  const shelves = L.groupShelves(rows, { doneSince: NOW - 3600_000 })
  assert.deepEqual(
    shelves.map(s => [s.id, s.rows.map(r => r.id)]),
    [['ready', ['d1']], ['inbox', ['c1', 'c3']], ['working', ['w1']], ['earlier', ['e1']]]
  )
})

test('icons: new results wear a filled mail badge, read ones a hollow one; never the Done check', () => {
  const rows = L.buildRows([{ ok: true, profile: 'default', route: route('default'), sessions: [run('c1', 5), run('c2', 9)], inbox: [item('c1', 5), item('c2', 9, { unread: false })] }], { read, nowMs: NOW })
  const c1 = rows.find(r => r.id === 'c1')
  const c2 = rows.find(r => r.id === 'c2')
  assert.equal(L.rowIconKind(c1, 0), 'new')
  assert.equal(L.rowIconKind(c2, 0), 'read')
  assert.equal(L.isDoneRow(c1, 0), false)
  assert.equal(L.isDoneRow(c2, 0), false, 'a read result stays in Inbox, not Ready')
})

test('opening an item reads it at once (plugin mark), and the open one is never unread', () => {
  const res = [{ ok: true, profile: 'default', route: route('default'), sessions: [run('c1', 5)], inbox: [item('c1', 5)] }]
  const row = L.buildRows(res, { read, nowMs: NOW })[0]
  const opened = L.markRowsRead(read, [row], NOW)
  const after = L.buildRows(res, { read: opened, nowMs: NOW })[0]
  assert.equal(after.inbox.unread, false)
  assert.equal(after.status, 'idle')
  assert.equal(L.groupShelves([after])[0].id, 'inbox', 'read, it stays in Inbox until archived')
  assert.equal(L.buildRows(res, { read, focusedKey: key('c1'), nowMs: NOW })[0].inbox.unread, false)
})

test('a reply makes it your chat: normal rules, Working then Ready for you', () => {
  // You replied 2 minutes ago; the result came 30 minutes ago.
  const replied = run('c1', 2, { title: 'Personal · mail and reminders · Dec 17', last_read_at: ago(1), unread: false })
  const res = live => [{ ok: true, profile: 'default', route: route('default'), sessions: [replied], live, inbox: [item('c1', 30, { unread: false })] }]
  const working = L.buildRows(res([{ id: 'c1', status: 'working' }]), { read, nowMs: NOW })[0]
  assert.equal(working.inbox, null)
  assert.equal(working.status, 'working')
  assert.equal(working.title, 'Personal · mail and reminders · Dec 17', 'the session title, like any chat')
  assert.equal(L.groupShelves([working])[0].id, 'working')
  const done = L.buildRows(res([]), { read, nowMs: NOW })[0]
  assert.equal(done.inbox, null)
  assert.equal(L.groupShelves([done], { doneSince: NOW - 3600_000 })[0].id, 'ready')
  // Within the grace after delivery (end-of-run writes) it is still the result.
  const fresh = L.buildRows([{ ok: true, profile: 'default', route: route('default'), sessions: [run('c1', 5)], inbox: [item('c1', 5)] }], { read, nowMs: NOW })[0]
  assert.ok(fresh.inbox)
})

test('Later, Due, pin and Archive work on an Inbox row like on any other', () => {
  const res = [{ ok: true, profile: 'default', route: route('default'), sessions: [run('c1', 5)], inbox: [item('c1', 5)] }]
  const row = L.buildRows(res, { read, nowMs: NOW })[0]
  assert.equal(L.canLater(row), true)
  assert.equal(L.canSettle(row), true)
  // Later: parked under Scheduled; its date comes: Ready, still showing as a result.
  const scheduled = L.addScheduled({}, row, NOW + 3600_000, NOW)
  const parked = L.buildRows(res, { read, scheduled, nowMs: NOW })[0]
  assert.equal(parked.status, 'scheduled')
  assert.equal(L.groupShelves([parked])[0].id, 'scheduled')
  const due = L.buildRows(res, { read, scheduled, nowMs: NOW + 2 * 3600_000 })[0]
  assert.equal(due.due, true)
  assert.ok(due.inbox)
  assert.equal(L.groupShelves([due])[0].id, 'ready')
  // Pinned: in Ready, on top.
  const pinned = L.buildRows(res, { read, pinOverrides: { [key('c1')]: true }, nowMs: NOW })[0]
  assert.equal(L.groupShelves([pinned])[0].id, 'ready')
  // Archive: a mark here; the row leaves the list and shows under Archived with the job name.
  const settled = L.addSettled({}, [row], NOW)
  assert.deepEqual(L.buildRows(res, { read, settled, nowMs: NOW }), [])
  const arch = L.settledRows(settled)
  assert.equal(arch[0].title, 'Personal · mail and reminders')
  assert.equal(L.rowIconKind(arch[0]), null)
})

test('search finds Inbox items by job and preview, grouped under Inbox', () => {
  const rows = L.buildRows([{ ok: true, profile: 'default', route: route('default'), sessions: [run('c1', 5), sess('a', { title: 'Mail server setup', last_active: ago(5000) })], inbox: [item('c1', 5)] }], { read, nowMs: NOW })
  const hits = q => L.searchSections(L.groupShelves(L.filterRows(rows, { query: q }))).map(s => [s.id, s.rows.map(r => r.id)])
  assert.deepEqual(hits('reminder due'), [['inbox', ['c1']]])
  assert.deepEqual(hits('personal'), [['inbox', ['c1']]])
  assert.deepEqual(hits('mail'), [['inbox', ['c1']], ['earlier', ['a']]])
})

test('deliveredLabel: time today, Yesterday, weekday this week, else the date', () => {
  const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime()
  const now = at(17, 15)
  assert.equal(L.deliveredLabel(at(17, 9, 5), now), new Date(at(17, 9, 5)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))
  assert.equal(L.deliveredLabel(at(16, 23), now), 'Yesterday')
  assert.equal(L.deliveredLabel(at(14, 8), now), new Date(at(14, 8)).toLocaleDateString([], { weekday: 'short' }))
  assert.equal(L.deliveredLabel(at(1, 8), now), new Date(at(1, 8)).toLocaleDateString([], { day: 'numeric', month: 'short' }))
  assert.equal(L.deliveredLabel(0, now), '')
})

test('fetchAll asks inbox.list per profile and survives a backend without it', async () => {
  const { host } = await import('@hermes/plugin-sdk')
  const calls = []
  host.profileRoutes = async () => [route('ops'), route('default')]
  host.listPersistedSessions = async () => ({ sessions: [] })
  host.requestProfile = async (r, method, params) => {
    calls.push([r.profile, method, params])
    if (method === 'inbox.list' && r.profile === 'ops') throw new Error('method not found')
    if (method === 'inbox.list') return { items: [item('c1', 5)], unread_count: 1 }
    return { sessions: [] }
  }
  const out = await L.fetchAll()
  assert.deepEqual(
    calls.filter(c => c[1] === 'inbox.list').map(c => [c[0], c[2]]).sort(),
    [['default', { limit: 200, profile: 'default' }], ['ops', { limit: 200, profile: 'ops' }]]
  )
  assert.equal(out.find(r => r.profile === 'default').inbox.length, 1)
  assert.equal(out.find(r => r.profile === 'ops').inbox, null)
  assert.equal(out.find(r => r.profile === 'ops').ok, true)
})

test('markInboxRead: inbox.read on the row\'s own profile; a refusal never throws', async () => {
  const { host } = await import('@hermes/plugin-sdk')
  const calls = []
  host.profileRoutes = async () => [route('ops')]
  host.requestProfile = async (r, method, params) => {
    calls.push([r.profile, method, params])
    return { session_id: params.session_id, unread: false }
  }
  assert.equal(await L.markInboxRead({ id: 'c1', profile: 'ops', connectionId: 'local', route: null }), true)
  assert.deepEqual(calls, [['ops', 'inbox.read', { session_id: 'c1', read: true, profile: 'ops' }]])
  host.requestProfile = async () => {
    throw new Error('not_found')
  }
  assert.equal(await L.markInboxRead({ id: 'c1', profile: 'ops', connectionId: 'local', route: route('ops') }), false)
  assert.equal(await L.markInboxRead({ id: 'c1', profile: 'nobody', connectionId: 'local', route: null }), false)
})

test('an Inbox item archived in Hermes (Chats, the phone or here) is not brought back as a stand-in', () => {
  const sessions = [run('c1', 5), sess('d1', { started_at: ago(700) })]
  const inbox = [item('c1', 5), item('gone', 60), item('old', 1200)]
  const ids = listFull => L.buildRows([{ ok: true, profile: 'default', route: route('default'), sessions, listFull, inbox }], { read, nowMs: NOW }).map(r => r.id).sort()
  // A short list is the whole profile: missing means archived or hidden.
  assert.deepEqual(ids(false), ['c1', 'd1'])
  // A full list: only items older than its oldest session (minus a long run) are stand-ins.
  assert.deepEqual(ids(true), ['c1', 'd1', 'old'])
  assert.deepEqual(L.inboxStandIns(L.inboxMap([item('x', 200)]), sessions, true), [], 'inside the six-hour margin: no stand-in')
  assert.deepEqual(L.inboxStandIns(L.inboxMap([item('x', 1200)]), [], true).map(r => r.id), [], 'an empty list says nothing')
})

test('archived here and in Hermes: the item stays under Archived, not back in Inbox after two minutes', () => {
  const at = NOW - 10 * 60_000
  const settled = { [key('c1')]: { key: key('c1'), id: 'c1', local: true, settledAt: at, hermes: true, hermesAt: at } }
  // Hermes leaves it out of the session list; inbox.list still has it.
  const res = [{ ok: true, profile: 'default', route: route('default'), sessions: [sess('d1')], listFull: false, inbox: [item('c1', 30)] }]
  const rows = L.buildRows(res, { read, settled, nowMs: NOW })
  assert.equal(rows.some(r => r.id === 'c1'), false)
  assert.deepEqual(L.settledBack(settled, rows, NOW), { revived: [], cleared: [] }, 'the Archived record is kept')
})
