import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openTracker, companyKey, roleKey, parseTime, ist } from '../src/store.mjs';
import { dueReminders, digest, recordPortalApplications, portalSync, closingText, noteExtractCheck } from '../src/jobs.mjs';
import { callTool } from '../src/tools.mjs';
import { answer, dateFrom } from '../src/ask.mjs';
import { parseVenue, parseRoomQuery, matches } from '../src/rooms.mjs';

process.env.PLACEMENT_ARCHIVE_DB = '/nonexistent/archive.db'; // tests never read the real chat archive

// 2026-11-05 09:00 IST
const T0 = parseTime('2026-11-05 09:00').ts;
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tracker-test-'));
  let clock = T0;
  const path = join(dir, 'tracker.db');
  const tracker = openTracker(path, { now: () => clock });
  t.after(() => { tracker.close(); rmSync(dir, { recursive: true, force: true }); });
  return { tracker, path, set: (s) => { clock = parseTime(s).ts; }, at: () => clock };
}

test('time parsing is IST by default; date-only means 23:59 IST', () => {
  assert.equal(ist(parseTime('2026-11-05 12:00').ts), '2026-11-05 12:00');
  assert.equal(ist(parseTime('2026-11-05T06:30Z').ts), '2026-11-05 12:00');
  assert.deepEqual(parseTime('2026-11-05'), { ts: parseTime('2026-11-05 23:59').ts, dateOnly: true });
  assert.throws(() => parseTime('tomorrow 5pm'), /YYYY-MM-DD/);
});

test('company/role normalization collapses group-name noise and role aliases', () => {
  assert.equal(companyKey('Tesla India Motors (Placements 26-27)'), companyKey('Tesla Motors'));
  assert.equal(companyKey('HSBC Full Time Hiring 2026'), 'hsbc');
  assert.equal(roleKey('SDE role'), roleKey('Software Development Engineer'));
});

test('the same opportunity from WhatsApp and portal merges into one item and one nudge', t => {
  const { tracker } = fixture(t);
  const a = tracker.upsertOpportunity({ company: 'Tesla India Motors (Placements 26-27)', role: 'Data Analyst', form_kind: 'external', form_url: 'https://forms.gle/x', deadline: '2026-11-05 12:00', source: 'wa:1@g.us/m1' });
  const b = tracker.upsertOpportunity({ company: 'Tesla Motors', role: 'Data Analyst', ctc: '₹18 LPA', location: 'Pune', deadline: '2026-11-05', source: 'portal:/students/jobs/9' });
  assert.equal(a.created, true);
  assert.equal(b.created, false);
  assert.equal(b.short_id, a.short_id);
  assert.equal(b.ctc, '₹18 LPA');
  assert.equal(b.deadline_ist, '2026-11-05 12:00', 'a date-only sighting must not erase the exact time');
  assert.equal(b.form_kind, 'external');
  assert.equal(b.sources.length, 2);
  const msg = dueReminders(tracker);
  assert.equal(msg.split('\n').filter(l => l.startsWith('📝')).length, 1);
  assert.match(msg, /closes today 12:00 PM \(in 3h\)/);
});

test('nudges: release, 3h, 1h; each once; "yes" stops them; late discovery sends one message', t => {
  const { tracker, set } = fixture(t);
  const o = tracker.upsertOpportunity({ company: 'Celonis', role: 'Value Engineer', form_kind: 'external', deadline: '2026-11-05 23:59', source: 'wa:x' });
  assert.match(dueReminders(tracker), /new form/);
  assert.equal(dueReminders(tracker), '');
  set('2026-11-05 21:00'); assert.match(dueReminders(tracker), /closes today 11:59 PM \(in 2h 59m\)/);
  set('2026-11-05 21:30'); assert.equal(dueReminders(tracker), '');
  set('2026-11-05 23:00'); assert.match(dueReminders(tracker), /in 59m/);
  assert.equal(dueReminders(tracker), '');
  const late = tracker.upsertOpportunity({ company: 'Navi', role: 'APM', form_kind: 'external', deadline: '2026-11-05 23:30', source: 'wa:y' });
  const m = dueReminders(tracker);
  assert.equal(m.split('\n').filter(l => l.startsWith('📝')).length, 1);
  assert.match(m, new RegExp(`Reply "${late.short_id} yes"`));
  assert.equal(dueReminders(tracker), '');
  set('2026-11-05 09:00');
  const p = tracker.upsertOpportunity({ company: 'Ather', role: 'GET', form_kind: 'external', deadline: '2026-11-06 18:00', source: 'wa:z' });
  tracker.mark({ ref: p.short_id, status: 'filled' });
  assert.equal(dueReminders(tracker), '');
  assert.throws(() => tracker.mark({ ref: 'E999', status: 'filled' }), /No item/);
  assert.equal(tracker.mark({ ref: 'Celonis - Value Engineer', status: 'skipped' }).status, 'skipped');
  assert.equal(tracker.getOpportunity(o.short_id.slice(1) * 1).status, 'skipped');
});

test('extended deadline re-arms the 3h/1h nudges', t => {
  const { tracker, set } = fixture(t);
  tracker.upsertOpportunity({ company: 'Akasa Air', role: 'MT', form_kind: 'external', deadline: '2026-11-05 12:00', source: 'a' });
  set('2026-11-05 11:10'); assert.match(dueReminders(tracker), /in 50m/);
  tracker.upsertOpportunity({ company: 'Akasa Air', role: 'MT', deadline: '2026-11-06 12:00', source: 'b' });
  assert.equal(dueReminders(tracker), '');
  set('2026-11-06 09:30'); assert.match(dueReminders(tracker), /closes today 12:00 PM/);
});

test('events: merge near-duplicate times, remind 60/15 min before, schedule soonest first', t => {
  const { tracker, set, path } = fixture(t);
  tracker.upsertOpportunity({ company: 'HSBC', role: 'Analyst', deadline: '2026-11-05 11:59', source: 'p' });
  tracker.upsertEvent({ company: 'HSBC Full Time Hiring 2026', kind: 'test', start: '2026-11-05 14:00', venue: 'CRC 101', source: 'wa:1' });
  const again = tracker.upsertEvent({ company: 'HSBC', kind: 'test', start: '2026-11-05 14:15', venue: 'CRC 102', source: 'wa:2' });
  assert.equal(again.created, false);
  assert.equal(again.venue, 'CRC 102');
  tracker.upsertEvent({ company: 'Nutanix', kind: 'interview', start: '2026-11-05 10:30', mode: 'online', source: 'wa:3' });
  const d = digest(tracker);
  const lines = d.split('\n');
  assert.equal(lines[0], '📅 Today');
  assert.match(lines[1], /10:30 AM Nutanix interview · online/);
  assert.match(lines[2], /11:59 AM E1 HSBC · Analyst — registration closes/);
  assert.match(lines[3], /2:15 PM HSBC test · CRC 102/);
  set('2026-11-05 13:20'); assert.match(dueReminders(tracker), /⏰ 2:15 PM HSBC test · CRC 102 \(in 55m\)/);
  assert.equal(dueReminders(tracker), '');
  set('2026-11-05 14:05'); assert.match(dueReminders(tracker), /in 10m/);
  set('2026-11-05 09:00');
  const venue = tracker.eventsAt({ venue: 'crc', from: T0 - 9 * 3600, to: T0 + 86400 });
  assert.equal(venue.length, 1);
});

test('portal snapshot: silent baseline, then status/field changes and new rows alert once', t => {
  const { tracker } = fixture(t);
  const first = recordPortalApplications(tracker, [{ company: 'Tesla', role: 'DA', status: 'Applied', fields: { Shortlisted: 'No' } }]);
  assert.equal(first.baseline, true); assert.equal(first.text, '');
  const same = recordPortalApplications(tracker, [{ company: 'Tesla', role: 'DA', status: 'Applied', fields: { Shortlisted: 'No' } }]);
  assert.equal(same.text, '');
  const changed = recordPortalApplications(tracker, [{ company: 'Tesla', role: 'DA', status: 'Applied', fields: { Shortlisted: 'Yes' } }, { company: 'Navi', role: 'APM', status: 'Applied' }]);
  assert.equal(changed.text, '🔔 Tesla · DA: Shortlisted No → Yes\n🔔 Navi · APM: now in applied list (Applied)');
  assert.equal(recordPortalApplications(tracker, [{ company: 'Tesla', role: 'DA', status: 'Applied', fields: { Shortlisted: 'Yes' } }, { company: 'Navi', role: 'APM', status: 'Applied' }]).text, '');
});

test('MCP tools validate arguments and answer closing/schedule queries', t => {
  const { path } = fixture(t);
  const today = ist(Math.floor(Date.now() / 1000)).slice(0, 10);
  callTool('upsert_opportunity', { company: 'Alight', role: 'Analyst', ctc: '₹10 LPA', location: 'Gurugram', deadline: `${today} 23:59`, form_kind: 'portal', source: 'portal:/x' }, path);
  callTool('upsert_opportunity', { company: 'Octolife', role: 'BA', deadline: `${today} 23:58`, source: 'wa:x' }, path);
  const c = callTool('closing', { detail: true }, path);
  assert.deepEqual(c.items.map(i => i.company), ['Octolife', 'Alight']);
  assert.equal(c.items[1].close, '11:59 PM');
  assert.equal(callTool('closing', { sql: 'x', detail: 'true' }, path).count, 2, 'unknown arguments are dropped and "true" is coerced, not bounced');
  assert.equal(callTool('closing', { day: 'TODAY'.toLowerCase(), detail: 1 }, path).count, 2, 'alias day → date');
  assert.throws(() => callTool('upsert_opportunity', { company: 'X' }, path), /source/);
  assert.throws(() => callTool('mark_opportunity', { ref: 'E1', status: 'yes' }, path), /Invalid status/);
  assert.equal(callTool('mark_opportunity', { ref: 'E1', status: 'filled' }, path).status, 'filled');
  assert.equal(callTool('extract_cursor', { set_seq: 42 }, path).seq, 42);
});

test('portal sync: eligibility gates nudges, tests baseline silently, reschedules alert, shortlist diffs alert', t => {
  const { tracker, set } = fixture(t);
  const snap = (over = {}) => ({
    applied: [{ company: 'Squarepoint Capital', role: 'Desk Quant Analyst', status: '-', fields: { 'Test SL': '-', 'GD SL': 'No' } }],
    companies: [
      { company: 'ENTNT', role: 'JUNIOR SOFTWARE ENGINEER', deadline: '2026-11-05 23:59', external_link: 'https://careers.entnt.in/x', action: 'Register' },
      { company: 'Pluswealth Capital Management LLP', role: 'Quantitative Researcher', deadline: '2026-11-05 23:59', external_link: 'https://forms.gle/y', action: 'Ineligible' },
      { company: 'Caterpillar Inc.', role: 'Associate Engineer', deadline: '2026-11-05 18:00', external_link: null, action: 'Register' },
      { company: 'Old Co', role: 'X', deadline: '2026-10-01 12:00', external_link: 'https://forms.gle/z', action: 'Closed' },
    ],
    tests: [{ schedule_id: '17', company: 'Nutanix Technologies India Pvt Ltd', kind: 'test', mode: 'offline', start: '2026-11-13 19:30', end: '2026-11-13 21:30', venue: null }],
    ...over });
  const first = portalSync(tracker, snap());
  assert.equal(first.text, '');
  assert.equal(tracker.opportunities({ query: 'Old Co' }).length, 0);
  const nudges = dueReminders(tracker);
  assert.match(nudges, /ENTNT · JUNIOR SOFTWARE ENGINEER — new form, closes today 11:59 PM/);
  assert.doesNotMatch(nudges, /Pluswealth/);
  assert.match(digest(tracker), /6:00 PM E\d+ Caterpillar · Associate Engineer — registration closes/);
  const second = portalSync(tracker, snap({
    applied: [{ company: 'Squarepoint Capital', role: 'Desk Quant Analyst', status: '-', fields: { 'Test SL': 'Yes', 'GD SL': 'No' } }],
    tests: [{ schedule_id: '17', company: 'Nutanix Technologies India Pvt Ltd', kind: 'test', mode: 'offline', start: '2026-11-14 10:00', venue: 'CRC 101' },
      { schedule_id: '18', company: 'Capital One', kind: 'ppt', mode: 'online', start: '2026-11-09 20:30' }] }));
  assert.equal(second.text, '🔔 Squarepoint Capital · Desk Quant Analyst: Test SL — → Yes\n🔁 Nutanix Technologies test moved → Sat 14 Nov 10:00 AM · CRC 101\n🗓️ New: Capital One PPT · Mon 9 Nov 8:30 PM · online');
  assert.equal(tracker.all('SELECT COUNT(*) n FROM events')[0].n, 2);
  // user filled the ENTNT form; a later portal "Ineligible" must not overwrite the user's decision
  tracker.mark({ ref: 'ENTNT', status: 'filled' });
  portalSync(tracker, snap({ companies: [{ company: 'ENTNT', role: 'JUNIOR SOFTWARE ENGINEER', deadline: '2026-11-05 23:59', external_link: 'https://careers.entnt.in/x', action: 'Ineligible' }] }));
  assert.equal(tracker.opportunities({ query: 'ENTNT' })[0].status, 'filled');
});

test('display: shared forms grouped, long links hidden, legal suffixes trimmed, capped list', t => {
  const { tracker } = fixture(t);
  for (const role of ['Backend', 'Frontend', 'ML'])
    tracker.upsertOpportunity({ company: 'Hakimo AI', role, form_kind: 'external', form_url: 'https://forms.gle/same', deadline: '2026-11-10 21:00', source: 's' });
  tracker.upsertOpportunity({ company: 'Larsen and Toubro Limited', role: 'PGET', form_kind: 'external', form_url: 'https://x.example/' + 'a'.repeat(200), deadline: '2026-11-05 23:59', source: 's' });
  for (let i = 0; i < 9; i++) tracker.upsertOpportunity({ company: `Co${i} Private Limited`, role: 'R', form_kind: 'external', deadline: '2026-11-20 12:00', source: 's' });
  const m = dueReminders(tracker).split('\n');
  assert.match(m[0], /^📝 E4 Larsen and Toubro · PGET — new form, closes today 11:59 PM/);
  assert.doesNotMatch(m.join('\n'), /aaaa/);
  assert.ok(m.some(l => /^📝 E1\/E2\/E3 Hakimo AI \(3 roles\)/.test(l)));
  assert.ok(m.some(l => /^\+\d+ more/.test(l)));
  assert.equal(m.at(-1), 'Reply "E<n> yes" once filled.');
});

test('acronyms merge with full names; placeholder companies are rejected', t => {
  const { tracker } = fixture(t);
  const full = tracker.upsertOpportunity({ company: 'Larsen and Toubro Limited', role: 'PGET', source: 'portal' });
  assert.equal(tracker.upsertOpportunity({ company: 'L&T', role: 'PGET', form_kind: 'external', source: 'wa' }).short_id, full.short_id);
  assert.equal(tracker.upsertOpportunity({ company: 'Larsen & Toubro', role: 'PGET', source: 'wa2' }).short_id, full.short_id);
  assert.notEqual(tracker.upsertOpportunity({ company: 'L&T', role: 'MT', source: 'wa' }).short_id, full.short_id);
  assert.throws(() => tracker.upsertOpportunity({ company: 'Unknown', role: 'Unknown', source: 'x' }), /real name/);
  const jp = tracker.upsertOpportunity({ company: 'JP Morgan Chase', role: 'Analyst', source: 'p' });
  assert.equal(tracker.upsertOpportunity({ company: 'JPMC', role: 'Analyst', source: 'w' }).short_id, jp.short_id);
});

test('differently worded roles merge; merge() folds a duplicate into the survivor', t => {
  const { tracker } = fixture(t);
  const portal = tracker.upsertOpportunity({ company: 'Navi Limited', role: 'Associate Manager I Strategy and Business Operations SBO', source: 'portal' });
  tracker.upsertOpportunity({ company: 'Navi Limited', role: 'Software Engineer I', source: 'portal' });
  assert.equal(tracker.upsertOpportunity({ company: 'Navi', role: 'Associate Manager | Strategy & Business Ops (SBO)', ctc: '₹20 LPA', source: 'wa:1' }).short_id, portal.short_id);
  const dup = tracker.upsertOpportunity({ company: 'Navi', role: 'Data Engineer', form_kind: 'external', form_url: 'https://forms.gle/q', source: 'wa:2' });
  const merged = tracker.merge(dup.short_id, 'E2');
  assert.equal(merged.form_kind, 'external');
  assert.equal(merged.form_url, 'https://forms.gle/q');
  assert.throws(() => tracker.resolveRef(dup.short_id), /No item/);
});

test('long free-text fields are truncated, identifiers are not', t => {
  const { path } = fixture(t);
  const r = callTool('upsert_opportunity', { company: 'Celonis', role: 'VE', eligibility: 'B.Tech '.repeat(400), source: 'wa:x' }, path);
  assert.ok(r.eligibility.length <= 1000 && r.eligibility.endsWith('…'));
  assert.throws(() => callTool('upsert_opportunity', { company: 'Celonis', source: 'x'.repeat(400) }, path), /longer than/);
});

test('ask: deterministic answers for common questions; anything else falls through to Hermes', t => {
  const { tracker, set } = fixture(t);
  tracker.upsertOpportunity({ company: 'Stripe', role: 'SWE', form_kind: 'external', form_url: 'https://forms.gle/s', deadline: '2026-11-05 23:59', source: 'p' });
  tracker.upsertOpportunity({ company: 'Navi', role: 'APM', deadline: '2026-11-06 23:59', source: 'p' });
  tracker.upsertEvent({ company: 'Amazon', kind: 'test', start: '2026-11-06 23:00', venue: 'CRC', source: 'p' });
  tracker.upsertEvent({ company: 'Nutanix', kind: 'interview', start: '2026-11-05 15:00', mode: 'online', source: 'p' });
  tracker.kvSet('portal_sync_at', T0); tracker.kvSet('extract_last_run_at', T0);
  assert.match(answer(tracker, 'which companies are closing registration today? with timings'), /^⏳ Closing today\n• 11:59 PM E1 Stripe · SWE · external form\n  https:\/\/forms\.gle\/s$/);
  assert.match(answer(tracker, 'deadlines tomorrow'), /Closing tomorrow\n• 11:59 PM E2 Navi · APM · portal/);
  assert.match(answer(tracker, 'exams at crc tomorrow'), /📍 CRC · tomorrow\n• tomorrow 11:00 PM Amazon test · CRC/);
  assert.match(answer(tracker, 'which tests are at CRC?'), /Amazon test · CRC/);
  assert.match(answer(tracker, "what's my schedule today"), /📅 Today\n• 3:00 PM Nutanix interview · online\n• 11:59 PM E1 Stripe/);
  assert.match(answer(tracker, 'pending forms'), /📝 Pending forms\n• E1 Stripe · SWE — closes today 11:59 PM/);
  assert.equal(answer(tracker, 'explain why Stripe is better than Navi'), '');
  assert.match(answer(tracker, 'what is the CTC of Stripe'), /^🏢 Stripe\nRoles:\n• E1 SWE · CTC n\/a/); // never guesses a package
  assert.equal(answer(tracker, 'hello'), '');
  assert.equal(dateFrom('schedule on fri', T0), '2026-11-06');
  assert.equal(dateFrom('tests on 9 nov', T0), '2026-11-09');
  assert.equal(dateFrom('tests on nov 9th', T0), '2026-11-09');
  set('2026-11-05 09:00');
});

test('stale data adds one warning line to answers; fresh data adds none', t => {
  const { tracker, set } = fixture(t);
  tracker.upsertOpportunity({ company: 'Stripe', role: 'SWE', form_kind: 'external', deadline: '2026-11-05 23:59', source: 'p' });
  tracker.kvSet('portal_sync_at', T0); tracker.kvSet('extract_last_run_at', T0);
  assert.doesNotMatch(answer(tracker, 'pending forms'), /⚠️/);
  set('2026-11-05 11:30');
  assert.match(answer(tracker, 'pending forms'), /\n⚠️ portal data 2h old; group-chat check stalled for 2h$/);
  // A quiet period is not stale: the gate looked a minute ago and found nothing new.
  tracker.kvSet('portal_sync_at', tracker.now());
  noteExtractCheck(tracker, { pending: 0 });
  assert.doesNotMatch(answer(tracker, 'pending forms'), /⚠️/);
  // Messages waiting on the agent only warn once they have waited 15 min.
  noteExtractCheck(tracker, { pending: 3 });
  assert.doesNotMatch(answer(tracker, 'pending forms'), /⚠️/);
  set('2026-11-05 11:50'); tracker.kvSet('portal_sync_at', tracker.now());
  noteExtractCheck(tracker, { pending: 4 });
  assert.match(answer(tracker, 'pending forms'), /\n⚠️ 4 new group messages from the last 20 min not read yet$/);
  noteExtractCheck(tracker, { set_seq: 9 });
  assert.doesNotMatch(answer(tracker, 'pending forms'), /⚠️/);
});

test('venue parser handles the portal\'s free-text room lists', () => {
  const p = (v) => { const r = parseVenue(v); return { rooms: [...r.rooms].sort(), full: [...r.full], unspecified: [...r.unspecified], online: r.online }; };
  assert.deepEqual(p('CRC 102, 103, 202').rooms, ['CRC 102', 'CRC 103', 'CRC 202']);
  assert.deepEqual(p('CRC 201, 202, 203, 204 & 205').rooms, ['CRC 201', 'CRC 202', 'CRC 203', 'CRC 204', 'CRC 205']);
  const mixed = p('RJN FULLRMN FULLCRC 201 to 205, 304, 305');
  assert.deepEqual(mixed.full.sort(), ['RJN', 'RMN']);
  assert.deepEqual(mixed.rooms, ['CRC 201', 'CRC 202', 'CRC 203', 'CRC 204', 'CRC 205', 'CRC 304', 'CRC 305']);
  assert.deepEqual(p('CRC').unspecified, ['CRC']);
  assert.deepEqual(p('CRC 101 and CRC 102').rooms, ['CRC 101', 'CRC 102']);
  assert.deepEqual(p('CRC101').rooms, ['CRC 101']);
  assert.equal(p('online (Zoom)').online, true);
  assert.equal(matches('CRC 102, 103, 202', parseRoomQuery('crc 101')), null);
  assert.equal(matches('CRC 101 and CRC 102', parseRoomQuery('CRC 101')), 'yes');
  assert.equal(matches('CRC', parseRoomQuery('crc 101')), 'maybe');
  assert.equal(matches('RJN FULLRMN FULLCRC 201 to 205', parseRoomQuery('rmn 105')), 'yes');
  assert.equal(matches('CRC 102, 103', parseRoomQuery('crc')), 'yes');
});

test('room occupancy: booked, maybe, gaps; fast path understands natural phrasing', t => {
  const { tracker } = fixture(t);
  portalSync(tracker, { applied: [], companies: [], tests: [], all_tests: [
    { schedule_id: 'a', company: 'ibm india', kind: 'test', mode: 'offline', start: '2026-11-05 18:00', end: '2026-11-05 20:00', venue: 'CRC 101, 103, 202' },
    { schedule_id: 'b', company: 'amazon', kind: 'test', mode: 'offline', start: '2026-11-05 23:00', end: '2026-11-06 02:00', venue: 'CRC' },
    { schedule_id: 'c', company: 'astera labs', kind: 'ppt', mode: 'offline', start: '2026-11-05 12:00', end: '2026-11-05 13:00', venue: 'RMN 101' },
  ] });
  tracker.upsertEvent({ company: 'Physics Wallah', kind: 'test', start: '2026-11-05 14:00', end: '2026-11-05 16:00', venue: 'CRC 101 and CRC 102', source: 'wa:1' });
  tracker.kvSet('portal_sync_at', T0); tracker.kvSet('extract_last_run_at', T0);
  const text = answer(tracker, 'hi, tell me which timings crc 101 is full and free today');
  assert.equal(text, [
    '🏫 CRC 101 · today',
    'Booked:',
    '• 2:00 PM–4:00 PM Physics Wallah test (CRC 101 and CRC 102)',
    '• 6:00 PM–8:00 PM IBM test (CRC 101, 103, 202)',
    'Maybe (only "CRC" given, room not stated):',
    '• 11:00 PM–2:00 AM Amazon test (CRC)',
    'No placement booking: 9:00 AM–2:00 PM, 4:00 PM–6:00 PM, 8:00 PM–11:00 PM',
    "(Placement tests/PPTs only; classes aren't in these schedules.)",
  ].join('\n'));
  assert.match(answer(tracker, 'is CRC 102 free tomorrow?'), /^🏫 CRC 102 · tomorrow\nBooked: none in placement schedules/);
  assert.match(answer(tracker, 'which exams are there today at crc'), /📍 CRC · today\n• today 2:00 PM Physics Wallah test · CRC 101 and CRC 102\n• today 6:00 PM IBM test · CRC 101, 103, 202\n• today 11:00 PM Amazon test · CRC/);
  assert.match(answer(tracker, 'exams in rmn today'), /Astera Labs PPT · RMN 101/);

  // a snapshot without a booking removes it (cancelled)
  portalSync(tracker, { applied: [], companies: [], tests: [], all_tests: [{ schedule_id: 'c', company: 'astera labs', kind: 'ppt', mode: 'offline', start: '2026-11-05 12:00', end: '2026-11-05 13:00', venue: 'RMN 101' }] });
  assert.doesNotMatch(answer(tracker, 'is crc 101 free today'), /Ibm/);
});

test('a booking from last night that ends after midnight is not shown as today', t => {
  const { tracker } = fixture(t);
  portalSync(tracker, { applied: [], companies: [], tests: [], all_tests: [
    { schedule_id: 'n', company: 'inmobi', kind: 'test', mode: 'offline', start: '2026-11-04 22:30', end: '2026-11-05 00:30', venue: 'CRC' }] });
  assert.match(answer(tracker, 'is crc 101 free today'), /Booked: none in placement schedules\nNo placement booking: 9:00 AM–12:00 AM/);
  assert.match(answer(tracker, 'is crc 101 free yesterday') || answer(tracker, 'crc 101 free on 4 nov'), /Inmobi|INMOBI/i);
});

test('"all exams today" lists every company with places; personal schedule points to it', t => {
  const { tracker, set } = fixture(t);
  portalSync(tracker, { applied: [], companies: [], tests: [], all_tests: [
    { schedule_id: 'x', company: 'ibm india', kind: 'test', mode: 'offline', start: '2026-11-05 18:00', end: '2026-11-05 20:00', venue: 'CRC 102, 103, 202' },
    { schedule_id: 'y', company: 'astera labs', kind: 'ppt', mode: 'offline', start: '2026-11-05 12:00', end: '2026-11-05 13:00', venue: 'RMN 101' }] });
  tracker.kvSet('portal_sync_at', T0); tracker.kvSet('extract_last_run_at', T0);
  portalSync(tracker, { applied: [], companies: [], all_tests: [
    { schedule_id: 'x', company: 'ibm india', kind: 'test', mode: 'offline', start: '2026-11-05 18:00', end: '2026-11-05 20:00', venue: 'CRC 102, 103, 202' },
    { schedule_id: 'y', company: 'astera labs', kind: 'ppt', mode: 'offline', start: '2026-11-05 12:00', end: '2026-11-05 13:00', venue: 'RMN 101' }],
    tests: [{ schedule_id: 'x', company: 'ibm india', kind: 'test', mode: 'offline', start: '2026-11-05 18:00', end: '2026-11-05 20:00', venue: 'CRC 102, 103, 202' }] });
  tracker.upsertEvent({ company: 'Physics Wallah', kind: 'test', start: '2026-11-05 15:00', venue: 'CRC 101', source: 'wa:1' });
  assert.equal(answer(tracker, 'which exams are there today and which place'), [
    '🗓️ Placement tests/PPTs today', '• today 12:00 PM Astera Labs PPT · RMN 101', '• today 3:00 PM Physics Wallah test · CRC 101',
    '• ★ today 6:00 PM IBM test · CRC 102, 103, 202', '★ = on your schedule'].join('\n'));
  assert.match(answer(tracker, 'all exams today with venues'), /Astera Labs PPT · RMN 101/);
  set('2026-11-05 14:00');
  tracker.kvSet('portal_sync_at', tracker.now()); tracker.kvSet('extract_last_run_at', tracker.now());
  assert.match(answer(tracker, 'tests today'), /^🗓️ Placement tests\/PPTs today\n• today 3:00 PM Physics Wallah test · CRC 101\n• ★ today 6:00 PM IBM test[^\n]*\n\(1 earlier today\)\n★ = on your schedule$/);
  assert.match(answer(tracker, 'my schedule today'), /^📅 Today\n• 3:00 PM/);
});

test('room detection: generic codes, known buildings, no false rooms', t => {
  const { tracker } = fixture(t);
  tracker.kvSet('portal_sync_at', T0); tracker.kvSet('extract_last_run_at', T0);
  tracker.upsertEvent({ company: 'HSBC', kind: 'ppt', start: '2026-11-05 17:00', end: '2026-11-05 18:00', venue: 'ED207', source: 'wa:1' });
  assert.match(answer(tracker, 'is ED 207 free today'), /^🏫 ED 207 · today\nBooked:\n• 5:00 PM–6:00 PM HSBC PPT \(ED207\)/);
  assert.match(answer(tracker, 'ed207 free?'), /HSBC PPT/);
  assert.match(answer(tracker, 'exams at oat tomorrow'), /^📍 OAT · tomorrow/);
  assert.equal(answer(tracker, 'is the ctc 100 lpa'), '');
});

test('portal vs chat deadlines: earliest future wins, conflict shown, later one re-arms nudges, agreement clears it', t => {
  const { tracker, set } = fixture(t);
  const snap = (deadline) => ({ applied: [], tests: [], companies: [{ company: 'Stripe', role: 'SWE New Grad', deadline, external_link: 'https://forms.gle/old', action: 'Register' }] });
  portalSync(tracker, snap('2026-11-05 23:59'));
  tracker.upsertOpportunity({ company: 'Stripe', role: 'SWE New Grad', deadline: '2026-11-07', form_url: 'https://forms.gle/new', source: 'wa:ext' });
  const o = tracker.opportunities({ query: 'stripe' })[0];
  assert.equal(o.deadline_ist, '2026-11-05 23:59');
  assert.equal(o.deadline_conflict.source, 'chat');
  set('2026-11-05 21:00');
  assert.match(dueReminders(tracker), /closes today 11:59 PM \(in 2h 59m\) \(chat says extended to Sat 7 Nov\)\nhttps:\/\/forms\.gle\/new\nportal link: https:\/\/forms\.gle\/old/);
  portalSync(tracker, snap('2026-11-05 23:59'));            // portal re-sync must not overwrite the chat's newer link
  assert.equal(tracker.opportunities({ query: 'stripe' })[0].form_url, 'https://forms.gle/new');
  portalSync(tracker, snap('2026-11-05 23:59'));            // portal still stale: chat value must survive
  assert.equal(tracker.opportunities({ query: 'stripe' })[0].deadline_conflict.source, 'chat');
  set('2026-11-06 00:05');
  tracker.refreshDeadlines(tracker.now());
  assert.equal(tracker.opportunities({ query: 'stripe' })[0].deadline_ist, '2026-11-07 23:59 (date only)');
  set('2026-11-07 21:00');
  tracker.refreshDeadlines(tracker.now());
  assert.match(dueReminders(tracker), /closes today \(in 2h 59m\) \(portal says Thu 5 Nov 11:59 PM\)/);
  portalSync(tracker, snap('2026-11-07 23:59'));            // portal catches up: no conflict any more
  assert.equal(tracker.opportunities({ query: 'stripe' })[0].deadline_conflict, undefined);
  assert.equal(tracker.opportunities({ query: 'stripe' })[0].deadline_ist, '2026-11-07 23:59');
});

test('a misread chat deadline never hides the portal deadline that is still ahead', t => {
  const { tracker } = fixture(t);
  portalSync(tracker, { applied: [], tests: [], companies: [{ company: 'Alchemy Cleantech', role: 'BDM', deadline: '2026-11-05 10:00', external_link: null, action: 'Register' }] });
  tracker.upsertOpportunity({ company: 'Alchemy Cleantech', role: 'BDM', deadline: '2026-11-06 10:00', source: 'wa:misread' });
  const o = tracker.opportunities({ query: 'alchemy' })[0];
  assert.equal(o.deadline_ist, '2026-11-05 10:00');           // 09:00 now: the portal's 10 AM is still ahead -> it wins
  assert.match(closingText(tracker.schedule({ from: T0, to: T0 + 20 * 3600 }).filter(i => i.type === 'registration_closes'), T0), /10:00 AM E1 Alchemy Cleantech · BDM · portal \(chat says extended to tomorrow 10:00 AM\)/);
});

test('migrations are safe when many processes open an old database at once', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tracker-mig-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'old.db');
  const { DatabaseSync } = await import('node:sqlite');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE opportunities (id INTEGER PRIMARY KEY, company TEXT NOT NULL, company_key TEXT NOT NULL, role TEXT, role_key TEXT NOT NULL DEFAULT '',
    ctc TEXT, location TEXT, eligibility TEXT, reg_deadline INTEGER, deadline_date_only INTEGER NOT NULL DEFAULT 0, form_url TEXT,
    form_kind TEXT NOT NULL DEFAULT 'unknown', status TEXT NOT NULL DEFAULT 'open', notes TEXT, sources TEXT NOT NULL DEFAULT '[]',
    first_seen INTEGER NOT NULL, updated_at INTEGER NOT NULL, acked_at INTEGER, UNIQUE(company_key, role_key));
    INSERT INTO opportunities(company,company_key,role,role_key,reg_deadline,form_url,sources,first_seen,updated_at)
      VALUES ('Stripe','stripe','SWE','swe',1794000000,'https://forms.gle/x','["portal:p"]',1,1);`);
  old.close();
  const { spawn } = await import('node:child_process');
  const cli = new URL('../cli.mjs', import.meta.url).pathname;
  const runs = Array.from({ length: 6 }, () => new Promise(res => {
    const c = spawn('/opt/node/bin/node', ['--no-warnings', cli, 'pending_forms', '{}'], { env: { ...process.env, PLACEMENT_TRACKER_DB: path } });
    let err = ''; c.stderr.on('data', d => { err += d; }); c.on('close', code => res({ code, err }));
  }));
  const results = await Promise.all(runs);
  assert.deepEqual(results.filter(r => r.code !== 0), []);
  const tr = openTracker(path);
  const row = tr.one('SELECT portal_form_url, form_url, portal_deadline FROM opportunities');
  assert.deepEqual({ ...row }, { portal_form_url: 'https://forms.gle/x', form_url: null, portal_deadline: 1794000000 });
  tr.close();
});

test('form words are not roles; role-less sightings merge or are refused, never duplicated', t => {
  const { tracker } = fixture(t);
  const swe = tracker.upsertOpportunity({ company: 'Stripe', role: 'Software Engineer New Grad', source: 'portal' });
  assert.equal(tracker.upsertOpportunity({ company: 'Stripe', role: 'Resume Submission', form_kind: 'external', source: 'wa:1' }).short_id, swe.short_id);
  assert.equal(tracker.upsertOpportunity({ company: 'Stripe', role: 'External Form', source: 'wa:2' }).short_id, swe.short_id);
  tracker.upsertOpportunity({ company: 'Navi', role: 'APM', source: 'p' });
  tracker.upsertOpportunity({ company: 'Navi', role: 'SDE', source: 'p' });
  assert.throws(() => tracker.upsertOpportunity({ company: 'Navi', role: 'External Form', source: 'wa:3' }), /several roles \(E\d+ APM; E\d+ SDE\)/);
  assert.equal(tracker.opportunities({}).length, 3);
});

// --- Company questions, strict fast path, venue specificity (Nov 6 regressions) ---
import { DatabaseSync } from 'node:sqlite';
import { findCompanies, companyBrief } from '../src/company.mjs';
import { bookings } from '../src/rooms.mjs';
import { vaguerVenue } from '../src/store.mjs';

function archiveFixture(t, rows) {
  const dir = mkdtempSync(join(tmpdir(), 'archive-test-'));
  const path = join(dir, 'placements.db');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE groups (jid TEXT PRIMARY KEY, name TEXT NOT NULL, root_name TEXT UNIQUE, source_jid TEXT, source_message_id TEXT, added_at INTEGER NOT NULL);
    CREATE TABLE messages (seq INTEGER PRIMARY KEY, jid TEXT NOT NULL, id TEXT NOT NULL, timestamp INTEGER NOT NULL, sender TEXT, from_me INTEGER NOT NULL,
      kind TEXT NOT NULL, text TEXT NOT NULL, media TEXT, quoted_id TEXT, edited_at INTEGER, UNIQUE(jid,id));
    INSERT INTO groups VALUES ('root@g.us','ROOT-M Placements 2026-27','ROOT-M Placements 2026-27',NULL,NULL,1);
    INSERT INTO groups VALUES ('navi@g.us','Navi Placement Queries 26-27',NULL,'root@g.us','x',1);`);
  rows.forEach(([jid, ts, text], i) => db.prepare("INSERT INTO messages(jid,id,timestamp,from_me,kind,text) VALUES (?,?,?,0,'text',?)").run(jid, `m${i}`, parseTime(ts).ts, text));
  db.close();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path;
}

test('company questions get that company (all dates), never the campus-wide list', t => {
  const { tracker, set } = fixture(t);
  set('2026-11-06 12:17');
  const archive = archiveFixture(t, [
    ['navi@g.us', '2026-11-06 00:04', '*Test* : 07th November, 2026 (9.30 PM - 11.30 PM)  60 mins for ACS/SDE Test 45 mins for APM/SBO'],
    ['navi@g.us', '2026-11-06 00:05', 'Any update on this?'],
    ['navi@g.us', '2026-11-05 23:07', 'half of the class suffered during Capital One Test on 3 Nov'],
    ['root@g.us', '2026-11-05 10:00', 'IBM test today 6 PM in CRC 102'],
  ]);
  const opts = { archive };
  tracker.upsertOpportunity({ company: 'Navi Limited', role: 'Software Engineer I', source: 'portal' });
  tracker.upsertOpportunity({ company: 'Capital One India Private Ltd.', role: 'Associate Software Engineer', source: 'portal' });
  tracker.upsertEvent({ company: 'navi limited', kind: 'test', start: '2026-11-07 21:30', end: '2026-11-07 23:30', mode: 'offline', ext_id: 'portal:1', source: 'portal' });
  tracker.upsertEvent({ company: 'IBM', kind: 'test', start: '2026-11-06 18:00', venue: 'CRC 102', source: 'portal' });
  for (const q of ['when are all navi exams', 'when are all "navi" firm\'s exams, check the navi placement group', 'navi test venue']) {
    const a = answer(tracker, q, tracker.now(), opts);
    assert.match(a, /^🏢 Navi/, q);
    assert.match(a, /tomorrow 9:30 PM–11:30 PM test · offline, venue TBA ★/);
    assert.match(a, /60 mins for ACS\/SDE/);              // the group's announcement
    assert.doesNotMatch(a, /IBM|Any update|Capital One/);  // no campus list, no questions, no other company's chatter
  }
  assert.deepEqual(findCompanies(tracker, 'capital one test', opts).map(h => h.key), ['capital one']);
  assert.deepEqual(findCompanies(tracker, 'is crc 101 free', opts), []);
  assert.deepEqual(findCompanies(tracker, 'applied for anything today?', opts), []); // "applied" alone is not a company
  assert.match(companyBrief(tracker, findCompanies(tracker, 'capital one', opts)[0], tracker.now(), opts), /Associate Software Engineer/);
});

test('fast path answers only fully understood messages; everything else goes to Hermes', t => {
  const { tracker, set } = fixture(t);
  set('2026-11-06 12:17');
  const opts = { archive: '/nonexistent.db' };
  tracker.upsertEvent({ company: 'IBM', kind: 'test', start: '2026-11-06 18:00', venue: 'CRC 102', source: 'portal' });
  for (const q of ['exams today', 'which exams are there today and which place', 'closing today', 'pending forms', 'is crc 101 free tomorrow', 'my schedule tomorrow'])
    assert.notEqual(answer(tracker, q, tracker.now(), opts), '', q);
  for (const q of ['when are all zorblax exams', 'exams today for the dual degree people', 'what about tomorrow', 'why is the test at night',
    'how many companies came today', 'tests today that need a laptop'])
    assert.equal(answer(tracker, q, tracker.now(), opts), '', q);
});

test('a vaguer venue (portal "CRC") never overwrites the rooms announced in chat', t => {
  const { tracker } = fixture(t);
  assert.equal(vaguerVenue('CRC', 'CRC 101 102 103 201 -205'), true);
  assert.equal(vaguerVenue('offline', 'RMN 105'), true);
  assert.equal(vaguerVenue('CRC 101', 'CRC'), false);
  assert.equal(vaguerVenue('ED207', 'CRC 101'), false);
  assert.equal(vaguerVenue('CRC 102', 'CRC 101, 102'), false); // a real change of rooms is kept
  tracker.upsertEvent({ company: 'Amazon', kind: 'test', start: '2026-11-06 23:00', end: '2026-11-07 02:00', venue: 'CRC', ext_id: 'portal:9', source: 'portal' });
  tracker.upsertEvent({ company: 'Amazon', kind: 'test', start: '2026-11-06 23:00', venue: 'CRC 101, 102, 103, 201-205', source: 'wa:1' });
  tracker.upsertEvent({ company: 'Amazon', kind: 'test', start: '2026-11-06 23:00', venue: 'CRC', ext_id: 'portal:9', source: 'portal' }); // next portal sync
  assert.equal(tracker.one('SELECT venue FROM events').venue, 'CRC 101, 102, 103, 201-205');
  tracker.run("INSERT INTO schedule_all(ext_id,company,kind,mode,start_at,end_at,venue,seen_at) VALUES ('9','Amazon','test','offline',?,?,'CRC',1)", parseTime('2026-11-06 23:00').ts, parseTime('2026-11-07 02:00').ts);
  const b = bookings(tracker, parseTime('2026-11-06 00:00').ts, parseTime('2026-11-06 23:59').ts);
  assert.equal(b.length, 1);
  assert.equal(b[0].venue, 'CRC 101, 102, 103, 201-205');
  const room = answer(tracker, 'is crc 101 free today', parseTime('2026-11-06 12:00').ts, { archive: '/nonexistent.db' });
  assert.match(room, /Booked:\n• 11:00 PM–2:00 AM Amazon test/);
});


test('portal details: CTC formatting, garbled values, foreign currency, credits breakdown, distinct portal roles', async t => {
  const { ctcText, recordListings, recordProfiles, creditsText } = await import('../src/portal_details.mjs');
  const row = (ctc, gross, fixed, other) => ({ ctc, gross, fixed, other, esops: null, stipend: null });
  assert.equal(ctcText({ salary: { 'B.TECH': row(4520000, 2800000, 233333, 'INR 45.2 L (Base 28)'), 'DUAL DEGREE': row(4520000, 2800000, 233333, null) } }).text,
    '₹45.2 L CTC (gross ₹28 L, fixed ₹2.33 L/month) · INR 45.2 L (Base 28)');
  assert.equal(ctcText({ salary: { 'B.TECH': row(12500000, 7000000, 583333) } }).text, '₹1.25 Cr CTC (gross ₹70 L, fixed ₹5.83 L/month)');
  assert.match(ctcText({ salary: { 'B.TECH': row(6400000, 23230, 2900000), 'DUAL DEGREE': row(23323, 223233, 2900000323), 'M.B.A.': row(290000023, 1, 1) } }).text,
    /^B\.Tech: ₹64 L CTC \(fixed ₹29 L\) \/ DD: portal value garbled — check the portal$/); // MBA row ignored
  assert.equal(ctcText({ fields: { 'Currency Type': 'JPY' }, salary: { 'B.TECH': row(9222000, 7724000, null) } }).text, 'JPY 9,222,000 CTC (gross JPY 7,724,000)');

  const { tracker } = fixture(t);
  const snap = {
    credits: { total: 150, used: 7, balance: 143, incentive_points: 26 },
    companies: [
      { company: 'CleanMax Enviro', role: 'Business Development Manager', profile_id: '1', credits: 4, category: 'Consulting', deadline: '2026-11-06 23:59', action: 'Register' },
      { company: 'CleanMax Enviro', role: 'Business Development Manager UAE', profile_id: '2', credits: 4, category: 'Consulting', deadline: '2026-11-06 23:59', action: 'Register' },
      { company: 'Veltrix Pvt Ltd', role: 'SDE', profile_id: '3', credits: 3, category: 'Software or IT', deadline: '2026-11-01 23:59', action: 'Applied' },
      { company: 'Veltrix Pvt Ltd', role: 'SDE R and D', profile_id: '4', credits: 3, category: 'Research & development', deadline: '2026-11-01 23:59', action: 'Applied' },
      { company: 'Kestrel Research', role: 'Quant', profile_id: '5', credits: 4, category: 'Finance', deadline: '2026-11-01 23:59', action: 'Applied' }],
    applied: [{ company: 'Veltrix Pvt Ltd', role: 'SDE', credits: 3, status: '-', fields: {} }, { company: 'Veltrix Pvt Ltd', role: 'SDE R and D', credits: 3, status: '-', fields: {} },
      { company: 'Kestrel Research', role: 'Quant', credits: 4, status: '-', fields: {} }],
  };
  portalSync(tracker, snap, T0);
  assert.equal(tracker.all("SELECT * FROM opportunities WHERE company LIKE 'CleanMax%'").length, 2); // UAE role is its own item
  assert.equal(tracker.all("SELECT * FROM opportunities WHERE company LIKE 'Veltrix%'").length, 2);
  recordProfiles(tracker, { profiles: { 1: { fields: { 'Job Location': 'Mumbai' }, salary: { 'B.TECH': row(1703319, 1600000, 1300000) } } } }, T0);
  assert.match(tracker.one("SELECT ctc FROM opportunities WHERE role='Business Development Manager'").ctc, /^₹17.03 L CTC/);
  const c = creditsText(tracker, T0);
  assert.match(c, /^💳 Credits: 143 left of 150 \(7 used\) · incentive points 26/);
  assert.match(c, /Veltrix 3 \(2 roles\)/);   // charged once per company
  assert.doesNotMatch(c, /Breakdown sums/); // 3 + 4 == 7
  assert.match(answer(tracker, 'remaining credits', T0, { archive: '/nonexistent.db' }), /143 left/);
  assert.match(answer(tracker, 'explain the split of credits i spent', T0, { archive: '/nonexistent.db' }), /By company/);
});

test('an event named after a group ("Alchemy cleanTech GEP") merges into the company, not a duplicate', t => {
  const { tracker } = fixture(t);
  tracker.upsertOpportunity({ company: 'Alchemy Cleantech Private Limited', role: 'Business Development Manager', source: 'portal' });
  tracker.upsertOpportunity({ company: 'Alchemy Cleantech Private Limited', role: 'Graduate Engineer Projects', source: 'portal' });
  tracker.upsertEvent({ company: 'Alchemy Cleantech Private Limited', kind: 'test', start: '2026-11-07 15:30', source: 'wa:1' });
  const r = tracker.upsertEvent({ company: 'Alchemy cleanTech GEP', kind: 'test', start: '2026-11-07 15:30', venue: 'CRC 101, 102, 103', source: 'wa:2' });
  assert.equal(r.created, false);
  assert.equal(tracker.all('SELECT * FROM events').length, 1);
  assert.equal(tracker.one('SELECT venue FROM events').venue, 'CRC 101, 102, 103');
});

test('question battery: right intent for common phrasings; statements and time filters go to Hermes', t => {
  const { tracker, set } = fixture(t);
  set('2026-11-06 12:00');
  const opts = { archive: '/nonexistent.db' };
  tracker.kvSet('portal_sync_at', tracker.now()); tracker.kvSet('extract_last_run_at', tracker.now());
  tracker.upsertEvent({ company: 'IBM', kind: 'test', start: '2026-11-06 18:00', end: '2026-11-06 20:00', venue: 'CRC 102', source: 'portal' });
  tracker.upsertEvent({ company: 'Astera Labs', kind: 'ppt', start: '2026-11-07 12:00', venue: 'RMN 101', source: 'portal' });
  tracker.upsertEvent({ company: 'Saviynt', kind: 'test', start: '2026-11-07 08:00', mode: 'offline', ext_id: 'portal:7', source: 'portal' });
  tracker.upsertOpportunity({ company: 'Stripe', role: 'SWE', form_kind: 'external', deadline: '2026-11-07 23:59', source: 'p' });
  const a = (q) => answer(tracker, q, tracker.now(), opts);
  assert.match(a('am i free today'), /^📅 Today/);                       // not room "AM"
  assert.match(a('ed 207 schedule'), /^🏫 ED 207 · today/);
  assert.match(a('is crc 102 free at 7 pm'), /^At 7:00 PM: booked — IBM test 6:00 PM–8:00 PM/);
  assert.match(a('crc 101 at 11:30 pm'), /^At 11:30 PM: no placement booking/);
  assert.match(a('tests this week'), /^🗓️ Placement tests\/PPTs · next 7 days\n(.*\n)*.*Astera Labs PPT/);
  assert.match(a('ppt tomorrow'), /^🗓️ Placement PPTs tomorrow\n• tomorrow 12:00 PM Astera Labs PPT/);
  assert.doesNotMatch(a('ppt tomorrow'), /Saviynt/);
  assert.match(a('my tests'), /^📅 Your tests\/PPTs · next 7 days/);
  assert.doesNotMatch(a('my tests'), /registration closes/);
  assert.match(a('next test'), /^⏭️ Next on your schedule\n• today 6:00 PM IBM test/);
  assert.match(a('next deadline'), /^⏳ Next deadlines\n• tomorrow/);
  assert.match(a('exams this weekend'), /this weekend/);
  assert.match(a('kal ka test kab hai'), /tomorrow/);
  assert.match(a('2day exms'), /^🗓️ Placement tests\/PPTs today/);
  for (const q of ['i applied to stripe', 'skip stripe', 'remind me at 9 pm', 'tests after 6 pm today', 'why is the test late', 'and tomorrow?', 'thanks'])
    assert.equal(a(q), '', q);
});

test('exam calls: own exams only, 2h/1h/30m stages, one call per stage, redial when unanswered, alert when Twilio fails', async t => {
  const { dueCalls, runCalls, callPlan, e164, scrub, callScript } = await import('../src/calls.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'calls-'));
  process.env.PLACEMENT_CALLS_LOG = join(dir, 'calls.log');
  process.env.HERMES_BIN = '/bin/true';
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { tracker, set } = fixture(t);
  tracker.upsertOpportunity({ company: 'Navi', role: 'SDE', status: 'applied', source: 'portal:x' });
  tracker.upsertOpportunity({ company: 'Celonis', role: 'AVE', source: 'portal:y' });
  tracker.upsertEvent({ company: 'Navi Limited', kind: 'test', start: '2026-11-05 21:30', end: '2026-11-05 22:30', venue: 'CRC 101', source: 'wa:1' });
  tracker.upsertEvent({ company: 'Celonis', kind: 'test', start: '2026-11-05 21:30', source: 'wa:2' });   // not applied
  tracker.upsertEvent({ company: 'Navi', kind: 'ppt', start: '2026-11-05 18:00', source: 'wa:3' });         // not an exam
  assert.deepEqual(callPlan(tracker).map(p => p.company), ['Navi']);

  const calls = [];
  let answer = 'completed', fail = null;
  const secrets = { sid: 'AC' + '0'.repeat(32), token: 'tok', from: '+15550000000', to: '+919999999999' };
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (fail) return new Response(JSON.stringify({ code: 20003, message: fail }), { status: 401 });
    if (opts.method === 'POST') { calls.push(new URLSearchParams(opts.body)); return new Response(JSON.stringify({ sid: `CA${calls.length}`, status: 'queued' }), { status: 201 }); }
    return new Response(JSON.stringify({ status: answer }), { status: 200 });
  });

  set('2026-11-05 19:20'); assert.equal(dueCalls(tracker).length, 0);
  set('2026-11-05 19:30'); await runCalls(tracker, { secrets });
  assert.equal(calls.length, 1);
  assert.match(new URL(calls[0].get('Url')).searchParams.get('Twiml'), /Navi test at 9:30 PM, in 2 hours, venue C R C 101/);
  assert.equal(calls[0].get('To'), '+919999999999');
  set('2026-11-05 19:31'); await runCalls(tracker, { secrets });
  assert.equal(calls.length, 1, 'answered stage is not repeated');

  answer = 'no-answer';
  set('2026-11-05 20:30'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 2);           // 1h stage
  set('2026-11-05 20:31'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 2);           // too soon to redial
  set('2026-11-05 20:33'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 3);           // redial 2
  set('2026-11-05 20:36'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 4);           // redial 3
  set('2026-11-05 20:40'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 4);           // gave up for this stage
  set('2026-11-05 21:00'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 5);           // 30m stage still fires

  // Late discovery: only the latest stage, once. Twilio down -> no crash, retried, then stage closed.
  tracker.upsertEvent({ company: 'Navi', kind: 'interview', start: '2026-11-05 23:00', source: 'wa:4' });
  set('2026-11-05 22:40'); answer = 'completed'; fail = 'account not active';
  const out = await runCalls(tracker, { secrets });
  assert.ok(out.some(l => l.startsWith('ERROR')));
  fail = null; set('2026-11-05 22:41'); await runCalls(tracker, { secrets });
  assert.equal(calls.length, 6);
  assert.match(new URL(calls[5].get('Url')).searchParams.get('Twiml'), /interview at 11:00 PM, in 19 minutes/);

  assert.equal(e164('98765 43210', '91'), '+919876543210');
  assert.equal(e164('+91 98765-43210', '91'), '+919876543210');
  assert.equal(e164('12345', '91'), null);
  assert.doesNotMatch(scrub('The number +91 98765 43210 is unverified for ' + 'AC' + '0123456789abcdef'.repeat(2)), /\d{5}|AC0/);
  assert.match(callScript([{ company: 'Zorvex Corporation', kind: 'gd', start_at: parseTime('2026-11-05 10:00').ts, venue: 'TBD' }], parseTime('2026-11-05 09:30').ts), /Zorvex group discussion at 10:00 AM, in 30 minutes\./);
});

test('a "rescheduled" event recorded without replaces_start retires the old slot', t => {
  const { tracker } = fixture(t);
  tracker.upsertEvent({ company: 'Deloitte USI', kind: 'test', start: '2026-11-08 14:00', source: 'wa:1' });
  const r = tracker.upsertEvent({ company: 'Deloitte USI', kind: 'test', start: '2026-11-15 20:00', details: 'Test rescheduled from Nov 8 to Nov 15', source: 'wa:2' });
  assert.equal(r.replaced_ist, '2026-11-08 14:00');
  assert.deepEqual(tracker.all("SELECT start_at FROM events WHERE status='scheduled'").map(e => ist(e.start_at)), ['2026-11-15 20:00']);
  // Two separate tests (no reschedule wording) stay.
  tracker.upsertEvent({ company: 'Navi', kind: 'test', start: '2026-11-08 10:00', source: 'wa:3' });
  tracker.upsertEvent({ company: 'Navi', kind: 'test', start: '2026-11-09 10:00', source: 'wa:4' });
  assert.equal(tracker.all("SELECT 1 FROM events WHERE company_key='navi' AND status='scheduled'").length, 2);
});

test('exam calls: strictly no call while another own exam is running; its calls move after it or are dropped', async t => {
  const { runCalls, callPlan } = await import('../src/calls.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'calls-'));
  process.env.PLACEMENT_CALLS_LOG = join(dir, 'calls.log'); process.env.HERMES_BIN = '/bin/true';
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { tracker, set } = fixture(t);
  for (const c of ['Alchemy', 'Zorvex', 'Navi']) tracker.upsertOpportunity({ company: c, role: 'SDE', status: 'applied', source: 'portal:x' });
  tracker.upsertEvent({ company: 'Alchemy', kind: 'test', start: '2026-11-05 15:30', end: '2026-11-05 17:30', source: 'wa:1' });
  tracker.upsertEvent({ company: 'Zorvex', kind: 'test', start: '2026-11-05 19:30', end: '2026-11-05 21:30', source: 'wa:2' });
  tracker.upsertEvent({ company: 'Navi', kind: 'test', start: '2026-11-05 21:30', source: 'wa:3' });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (opts.method === 'POST') { calls.push({ at: tracker.now(), twiml: new URL(new URLSearchParams(opts.body).get('Url')).searchParams.get('Twiml') }); return new Response(JSON.stringify({ sid: `CA${calls.length}`, status: 'queued' }), { status: 201 }); }
    return new Response(JSON.stringify({ status: 'completed' }), { status: 200 });
  });
  const secrets = { sid: 'AC' + '0'.repeat(32), token: 'x', from: '+15550000000', to: '+919999999999' };
  set('2026-11-05 12:00');
  const plan = Object.fromEntries(callPlan(tracker).map(p => [p.company, p.calls.map(c => c.effective && ist(c.effective).slice(11))]));
  assert.deepEqual(plan, { Alchemy: ['13:30', '14:30', '15:00'], Zorvex: ['17:35', '18:30', '19:00'], Navi: [null, null, null] });
  for (let m = parseTime('2026-11-05 12:00').ts; m <= parseTime('2026-11-05 23:59').ts; m += 60) { set(ist(m)); await runCalls(tracker, { secrets }); }
  const times = calls.map(c => ist(c.at).slice(11));
  assert.deepEqual(times, ['13:30', '14:30', '15:00', '17:35', '18:30', '19:00']);
  for (const c of calls) {
    const inExam = [['15:15', '17:35'], ['19:15', '21:35'], ['21:15', '23:59']].some(([a, b]) => ist(c.at).slice(11) >= a && ist(c.at).slice(11) < b);
    assert.ok(!inExam, `call at ${ist(c.at)} is during an exam`);
  }
  assert.match(calls[3].twiml, /Zorvex test at 7:30 PM.*Later: Navi test at 9:30 PM/);
});

test('ad-hoc calls: queued time parsing, rings when due, redials, holds during an exam, cancel', async t => {
  const { addCustomCall, listCustomCalls, cancelCustomCall, parseWhen, runCalls } = await import('../src/calls.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'ccalls-'));
  process.env.PLACEMENT_CALLS_LOG = join(dir, 'calls.log');
  process.env.HERMES_BIN = '/bin/true';
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { tracker, set } = fixture(t);
  set('2026-11-09 10:00');
  const now = tracker.now();
  assert.equal(parseWhen('+30m', now), now + 1800);
  assert.equal(parseWhen('+2h', now), now + 7200);
  assert.equal(parseWhen('2026-11-09 12:00', now), now + 7200);          // IST wall clock
  assert.throws(() => parseWhen('tomorrow', now));
  assert.throws(() => addCustomCall(tracker, '2026-11-09 09:00', 'x'), /past/);
  assert.throws(() => addCustomCall(tracker, '+5m', '  '), /empty/);

  const a = addCustomCall(tracker, '+30m', 'Take <the> medicine & drink water');
  const b = addCustomCall(tracker, '+60m', 'cancel me');
  cancelCustomCall(tracker, b.id);
  assert.throws(() => cancelCustomCall(tracker, b.id), /already cancelled/);

  const calls = [];
  let status = 'completed';
  const secrets = { sid: 'AC' + '0'.repeat(32), token: 'tok', from: '+15550000000', to: '+919999999999' };
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (opts.method === 'POST') { calls.push(new URLSearchParams(opts.body)); return new Response(JSON.stringify({ sid: `CA${calls.length}`, status: 'queued' }), { status: 201 }); }
    return new Response(JSON.stringify({ status }), { status: 200 });
  });

  set('2026-11-09 10:29'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 0, 'not due yet');
  // An exam of the user's own is on at 10:30: strictly no call, the reminder waits.
  tracker.upsertOpportunity({ company: 'Navi', role: 'SDE', status: 'applied', source: 'portal:x' });
  tracker.upsertEvent({ company: 'Navi', kind: 'test', start: '2026-11-09 10:30', end: '2026-11-09 11:30', source: 'wa:1' });
  set('2026-11-09 10:31'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 0, 'held during exam');
  set('2026-11-09 11:36'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 1, 'rings after the exam window');
  const twiml = new URL(calls[0].get('Url')).searchParams.get('Twiml');
  assert.match(twiml, /Take the medicine drink water/);
  assert.ok(!/[<>&]the/.test(twiml.replace(/<\/?(Response|Say|Pause)[^>]*>/g, '')));
  set('2026-11-09 11:37'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 1, 'answered: no repeat');
  assert.equal(listCustomCalls(tracker).find(c => c.id === a.id).status, 'done');

  const c = addCustomCall(tracker, '+1m', 'again');
  status = 'no-answer';
  set('2026-11-09 11:39'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 2);
  set('2026-11-09 11:40'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 2, 'too soon to redial');
  set('2026-11-09 11:42'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 3);
  set('2026-11-09 11:45'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 4);
  set('2026-11-09 11:48'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 4, 'gave up after 3 attempts');
  assert.equal(listCustomCalls(tracker).find(x => x.id === c.id).status, 'gave-up');
});

test('ad-hoc call to another number: validated, uses that number, not held by the user\'s exam, dropped when late', async t => {
  const { addCustomCall, runCalls } = await import('../src/calls.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'ccalls2-'));
  process.env.PLACEMENT_CALLS_LOG = join(dir, 'calls.log'); process.env.HERMES_BIN = '/bin/true';
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { tracker, set } = fixture(t);
  set('2026-11-10 08:00');
  assert.throws(() => addCustomCall(tracker, '+5m', 'x', tracker.now(), '12345'), /valid phone/);
  addCustomCall(tracker, '2026-11-10 08:30', 'wake up', tracker.now(), '+91 90000 00002');
  addCustomCall(tracker, '2026-11-10 08:35', 'wake up again', tracker.now(), '9000000002');
  tracker.upsertOpportunity({ company: 'Navi', role: 'SDE', status: 'applied', source: 'portal:x' });
  tracker.upsertEvent({ company: 'Navi', kind: 'test', start: '2026-11-10 08:20', end: '2026-11-10 10:00', source: 'wa:1' });   // user is in an exam
  const calls = [];
  const secrets = { sid: 'AC' + '0'.repeat(32), token: 'tok', from: '+15550000000', to: '+919999999999' };
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (opts.method === 'POST') { calls.push(new URLSearchParams(opts.body)); return new Response(JSON.stringify({ sid: `CA${calls.length}`, status: 'queued' }), { status: 201 }); }
    return new Response(JSON.stringify({ status: 'completed' }), { status: 200 });
  });
  set('2026-11-10 08:29'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 0);
  set('2026-11-10 08:30'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 1, 'rings on time despite the user\'s exam');
  assert.equal(calls[0].get('To'), '+919000000002');
  set('2026-11-10 08:51'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 1, 'the 08:35 call is 16 min late: dropped, not rung');
});

test('"call me …" fast path: strict parsing, queues, lists, cancels; anything unclear goes to Hermes', async t => {
  const { parseCallRequest, answerCallRequest, listCustomCalls } = await import('../src/calls.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'cask-'));
  process.env.PLACEMENT_CALLS_LOG = join(dir, 'calls.log');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { tracker, set } = fixture(t);
  set('2026-11-13 18:10');
  const now = tracker.now();
  const at = (s) => { const r = parseCallRequest(s, now); return r && r.kind === 'call' ? `${ist(r.due)} | ${r.message}` : r; };
  assert.equal(at('Call me at 11pm for me to create a new resume for google'), '2026-11-13 23:00 | Create a new resume for google');
  assert.equal(at('please call me in 2 hours to submit the Navi form'), '2026-11-13 20:10 | Submit the Navi form');
  assert.equal(at('call me at 7:30 am tomorrow to revise DSA'), '2026-11-14 07:30 | Revise DSA');
  assert.equal(at('call me at 5pm to eat'), '2026-11-14 17:00 | Eat');                       // already past today → tomorrow
  assert.equal(at('wake me up at 6am'), '2026-11-14 06:00 | Time to wake up.');
  assert.equal(at('call me at 23:15 about laundry'), '2026-11-13 23:15 | Laundry');
  assert.equal(at('call me now'), '2026-11-13 18:10 | This is the reminder call you asked for.');
  assert.equal(at('call me at 7'), '2026-11-13 19:00 | This is the reminder call you asked for.');   // no am/pm → the next 7 o'clock
  assert.equal(at('call me to submit the Navi form at 9pm'), '2026-11-13 21:00 | Submit the Navi form');
  for (const s of ['call me tomorrow at 7', 'call me if harrow posts', 'call me when the shortlist is out', 'call me every day at 7am', 'call me today at 5pm',
    'call me at 9pm if the shortlist is out', 'call me at 8:30am and 8:35am', 'call her at 5pm', 'call me', 'call me tomorrow', '+91 9000000002 call at 8:30am',
    'call me at 8am to wake 9000000002', 'is there any call today', 'call me maybe', 'what is closing today'])
    assert.equal(parseCallRequest(s, now), null, s);
  assert.deepEqual(parseCallRequest('cancel call 7', now), { kind: 'cancel', id: 7 });
  assert.deepEqual(parseCallRequest('stop watch W2', now), { kind: 'cancel-watch', id: 2 });
  assert.deepEqual(parseCallRequest('list my calls', now), { kind: 'list' });

  assert.equal(answerCallRequest(tracker, 'what is closing today'), '');
  const reply = answerCallRequest(tracker, 'call me at 11pm to create a new resume');
  assert.match(reply, /^📞 Call #1 set for today 11:00 PM: "Create a new resume"\nCancel: "cancel call 1"$/);
  assert.match(answerCallRequest(tracker, 'calls'), /#1 today 11:00 PM: Create a new resume/);
  assert.equal(answerCallRequest(tracker, 'cancel call 1'), '✅ #1 cancelled.');
  assert.match(answerCallRequest(tracker, 'cancel call 1'), /already cancelled/);
  assert.equal(answerCallRequest(tracker, 'calls'), 'No calls or reminders queued.');
  // A time inside the user's own exam: queued, and the reply says it rings afterwards.
  tracker.upsertOpportunity({ company: 'Navi', role: 'SDE', status: 'applied', source: 'portal:x' });
  tracker.upsertEvent({ company: 'Navi', kind: 'test', start: '2026-11-13 21:00', end: '2026-11-13 22:00', source: 'wa:1' });
  assert.match(answerCallRequest(tracker, 'call me at 9:30pm to drink water'), /during your Navi test — the call will ring right after/);
  assert.equal(listCustomCalls(tracker).filter(c => c.status === 'pending').length, 1);
});

test('group watch: a new matching message in a watched group queues one call; throttled; tools', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { addWatch, runWatches, listWatches, listCustomCalls, cancelWatch } = await import('../src/calls.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'cwatch-'));
  process.env.PLACEMENT_CALLS_LOG = join(dir, 'calls.log');
  process.env.WA_PLACEMENTS_DB = join(dir, 'archive.db');
  t.after(() => { delete process.env.WA_PLACEMENTS_DB; rmSync(dir, { recursive: true, force: true }); });
  const archive = new DatabaseSync(process.env.WA_PLACEMENTS_DB);
  archive.exec(`CREATE TABLE groups (jid TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE messages (seq INTEGER PRIMARY KEY, jid TEXT NOT NULL, id TEXT, timestamp INTEGER, sender TEXT, from_me INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, media TEXT);
    INSERT INTO groups VALUES ('a@g.us','Arclight Ai and Data PG'),('b@g.us','Arclight - Query Group'),('c@g.us','Harrow Capital Queries (Placement 2026-27)');
    INSERT INTO messages(jid,from_me,kind,text) VALUES ('a@g.us',0,'text','old message with link');`);
  const post = (jid, text, kind = 'text', fromMe = 0) => archive.prepare('INSERT INTO messages(jid,from_me,kind,text) VALUES (?,?,?,?)').run(jid, fromMe, kind, text);
  const { tracker, set } = fixture(t);
  set('2026-11-13 10:00');
  assert.throws(() => addWatch(tracker, { group: 'Zomato' }), /no archived WhatsApp group/);
  assert.throws(() => addWatch(tracker, { group: 'arclight' }), /matches 2 groups/);
  const w = addWatch(tracker, { group: 'arclight ai and data pg', keywords: 'shortlist, test link', note: 'waiting for the test link' });
  const any = addWatch(tracker, { group: 'Harrow Capital Queries' });
  assert.equal(addWatch(tracker, { group: 'Harrow Capital Queries' }).id, any.id, 'same watch is not duplicated');
  const pending = () => listCustomCalls(tracker).filter(c => c.status === 'pending');
  runWatches(tracker); assert.equal(pending().length, 0, 'messages from before the watch do not ring');
  post('a@g.us', 'thanks everyone'); post('a@g.us', 'my own note about the link', 'text', 1); post('b@g.us', 'test link here'); post('a@g.us', 'the test is tomorrow');
  set('2026-11-13 10:01'); runWatches(tracker); assert.equal(pending().length, 0, 'no keyword / own message / other group');
  post('a@g.us', 'LINK for the test: https://x.example/abc <b>&'); post('c@g.us', '', 'document');
  set('2026-11-13 10:02'); runWatches(tracker);
  assert.equal(pending().length, 2);
  assert.match(pending()[0].message, /New message in the Arclight Ai and Data PG group\. LINK for the test: a link b Your note: waiting for the test link Check WhatsApp\./);
  assert.match(pending()[1].message, /Harrow Capital Queries.*A document was shared\./);
  post('c@g.us', 'shortlist is out'); post('c@g.us', 'see pdf');
  set('2026-11-13 10:05'); runWatches(tracker); assert.equal(pending().length, 2, 'within 10 min: bundled, not a second call');
  set('2026-11-13 10:13'); runWatches(tracker); assert.equal(pending().length, 3);
  assert.match(pending()[2].message, /2 new messages in the Harrow.*Latest: see pdf/);
  set('2026-11-13 10:30'); runWatches(tracker); assert.equal(pending().length, 3, 'nothing new');
  cancelWatch(tracker, w.id); assert.equal(listWatches(tracker).length, 1);
  set('2026-11-21 10:30'); post('c@g.us', 'late'); runWatches(tracker); assert.equal(listWatches(tracker).length, 0, 'expired after 7 days'); assert.equal(pending().length, 3);
  archive.close();
});

test('reminders: "remind me …" parsing, WhatsApp text on time (even during an exam), optional call, call fallback when WhatsApp is down', async t => {
  const { parseCallRequest, answerCallRequest, runCalls, listCustomCalls } = await import('../src/calls.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'crem-'));
  process.env.PLACEMENT_CALLS_LOG = join(dir, 'calls.log');
  const sent = join(dir, 'sent.txt'), bin = join(dir, 'hermes');
  const { writeFileSync, readFileSync, existsSync, chmodSync } = await import('node:fs');
  writeFileSync(bin, `#!/bin/sh\n[ -f ${dir}/down ] && exit 1\nfor a in "$@"; do last="$a"; done\nprintf '%s\\n---\\n' "$last" >> ${sent}\n`); chmodSync(bin, 0o755);
  process.env.HERMES_BIN = bin;
  t.after(() => { process.env.HERMES_BIN = '/bin/true'; rmSync(dir, { recursive: true, force: true }); });
  const { tracker, set } = fixture(t);
  set('2026-11-09 01:52');
  const now = tracker.now();
  const p = (s) => { const r = parseCallRequest(s, now); return r && r.due ? `${r.kind} ${r.channel} ${ist(r.due)} | ${r.message}` : r; };
  assert.equal(p('Remind me tomorrow at 10am to look at capital one questions'), 'remind wa 2026-11-10 10:00 | Look at capital one questions');
  assert.equal(p('Remind me at 10am to figure out if win10 captures the detached keyboard or not'), 'remind wa 2026-11-09 10:00 | Figure out if win10 captures the detached keyboard or not');
  assert.equal(p('Remind me at 10 to add prompt to avoid nc2 issue'), 'remind wa 2026-11-09 10:00 | Add prompt to avoid nc2 issue');
  assert.equal(p('remind me to submit the HSBC form in 2 hours'), 'remind wa 2026-11-09 03:52 | Submit the HSBC form');
  assert.equal(p('remind me by call at 6pm to leave for CRC'), 'remind both 2026-11-09 18:00 | Leave for CRC');
  assert.equal(p('remind me at 6pm to leave for CRC and call me too'), 'remind both 2026-11-09 18:00 | Leave for CRC');
  assert.equal(p('remind me tomorrow morning at 7 to revise'), 'remind wa 2026-11-10 07:00 | Revise');
  for (const s of ['remind me at 10am', 'remind me to look at capital one questions', 'remind me every day at 9am to apply', 'remind me tomorrow at 7 to run', 'remind me'])
    assert.equal(parseCallRequest(s, now), null, s);

  assert.match(answerCallRequest(tracker, 'remind me at 10am to check the keyboard'), /^⏰ Reminder #1 set for today 10:00 AM \(WhatsApp\): "Check the keyboard"\nCancel: "cancel reminder 1"$/);
  assert.match(answerCallRequest(tracker, 'remind me by call at 10:05am to leave'), /^⏰📞 Reminder #2 set for today 10:05 AM \(WhatsApp \+ phone call\)/);
  assert.match(answerCallRequest(tracker, 'reminders'), /⏰ #1 today 10:00 AM: Check the keyboard\n⏰📞 #2 today 10:05 AM: Leave/);
  // The user is in an exam at 10:00: the text still goes out, the call waits.
  tracker.upsertOpportunity({ company: 'Navi', role: 'SDE', status: 'applied', source: 'portal:x' });
  tracker.upsertEvent({ company: 'Navi', kind: 'test', start: '2026-11-09 09:30', end: '2026-11-09 10:30', source: 'wa:1' });
  const calls = [];
  const secrets = { sid: 'AC' + '0'.repeat(32), token: 'tok', from: '+15550000000', to: '+919999999999' };
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (opts.method === 'POST') { calls.push(new URLSearchParams(opts.body)); return new Response(JSON.stringify({ sid: `CA${calls.length}`, status: 'queued' }), { status: 201 }); }
    return new Response(JSON.stringify({ status: 'completed' }), { status: 200 });
  });
  set('2026-11-09 09:59'); await runCalls(tracker, { secrets }); assert.ok(!existsSync(sent), 'nothing before the time');
  set('2026-11-09 10:00'); await runCalls(tracker, { secrets });
  assert.match(readFileSync(sent, 'utf8'), /^⏰ Reminder: Check the keyboard\n---\n$/);
  set('2026-11-09 10:01'); await runCalls(tracker, { secrets }); assert.match(readFileSync(sent, 'utf8'), /^⏰ Reminder: Check the keyboard\n---\n$/, 'sent once');
  set('2026-11-09 10:05'); await runCalls(tracker, { secrets });
  assert.match(readFileSync(sent, 'utf8'), /⏰ Reminder: Leave\n📞 Calling you too\.\n---\n$/); assert.equal(calls.length, 0, 'call held during the exam');
  set('2026-11-09 10:36'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 1, 'call rings after the exam');
  set('2026-11-09 10:37'); await runCalls(tracker, { secrets });
  assert.deepEqual(listCustomCalls(tracker).map(c => c.status), ['done', 'done']);
  // WhatsApp down for 10 min: a text reminder turns into a phone call instead of vanishing.
  writeFileSync(join(dir, 'down'), '');
  answerCallRequest(tracker, 'remind me in 5 min to drink water');
  set('2026-11-09 10:42'); await runCalls(tracker, { secrets }); set('2026-11-09 10:48'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 1);
  set('2026-11-09 10:53'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 2, 'fell back to a call');
  assert.match(new URL(calls[1].get('Url')).searchParams.get('Twiml'), /Drink water/);
});

test('settings, shortlist alerts, help; tools accept sloppy arguments and natural times', async t => {
  const { answerCallRequest, runCalls, listCustomCalls } = await import('../src/calls.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'cset-'));
  process.env.PLACEMENT_CALLS_LOG = join(dir, 'calls.log');
  const sent = join(dir, 'sent.txt'), bin = join(dir, 'hermes');
  const { writeFileSync, readFileSync, existsSync, chmodSync } = await import('node:fs');
  writeFileSync(bin, `#!/bin/sh\nfor a in "$@"; do last="$a"; done\nprintf '%s\\n---\\n' "$*" >> ${sent}\n`); chmodSync(bin, 0o755);
  process.env.HERMES_BIN = bin; process.env.HERMES_CRON_JOBS = join(dir, 'jobs.json');
  writeFileSync(process.env.HERMES_CRON_JOBS, JSON.stringify({ jobs: [{ name: 'placement-digest', state: 'paused', enabled: false }] }));
  t.after(() => { process.env.HERMES_BIN = '/bin/true'; delete process.env.HERMES_CRON_JOBS; rmSync(dir, { recursive: true, force: true }); });
  const { tracker, set, path } = fixture(t);
  set('2026-11-13 10:00');
  assert.match(answerCallRequest(tracker, 'help'), /call me at 11pm/);
  assert.match(answerCallRequest(tracker, 'alerts'), /Shortlist alerts: off\n🗓️ Morning digest: off/);
  const change = (company, field, old, val) => tracker.run('INSERT INTO portal_changes(key, company, role, field, old, new, at) VALUES (?,?,?,?,?,?,?)', `${company}|sde`, company, 'SDE', field, old, val, tracker.now());
  change('Old Co', 'Test SL', '-', 'Yes');
  await runCalls(tracker, {}); assert.ok(!existsSync(sent), 'alerts are off by default');
  assert.match(answerCallRequest(tracker, 'shortlist alerts both'), /Shortlist alerts on \(WhatsApp \+ phone call when shortlisted\)/);
  await runCalls(tracker, {}); assert.ok(!existsSync(sent), 'changes from before switching on are not replayed');
  change('Navi', 'applied', '', '-'); change('Zorvex Corporation', 'Test SL', '-', 'Yes'); change('Whiteoak Capital', 'GD SL', '-', 'No');
  set('2026-11-13 10:05'); await runCalls(tracker, { dry: false, secrets: null }).catch(() => {});
  const text = readFileSync(sent, 'utf8');
  assert.match(text, /🔔 Zorvex · SDE: Test SL — → Yes\n🔔 Whiteoak Capital · SDE: GD SL — → No/); assert.ok(!/Navi/.test(text), '"now in applied list" is not an alert');
  const queued = listCustomCalls(tracker).filter(c => c.channel === 'call');
  assert.equal(queued.length, 1); assert.match(queued[0].message, /Portal update\. Zorvex SDE: Test shortlist is Yes\./);
  assert.match(answerCallRequest(tracker, 'digest on'), /Morning digest on/); assert.match(readFileSync(sent, 'utf8'), /cron resume placement-digest/);
  assert.match(answerCallRequest(tracker, 'shortlist alerts off'), /Shortlist alerts off/);

  // Tools: natural-language times, aliases, wrong types.
  // (callTool uses the real clock, so these only assert clock-independent parts)
  const future = ist(Math.floor(Date.now() / 1000) + 2 * 86400).slice(0, 10);
  assert.match(callTool('call_me', { time: 'tomorrow at 7am', text: 'wake up', extra: 1 }, path).text, /Call #\d+ set for tomorrow 7:00 AM: "wake up"/);
  assert.match(callTool('remind_me', { when: 'at 11:58pm', message: 'sleep', call: 'true' }, path).text, /Reminder #\d+ set for \w+ 11:58 PM \(WhatsApp \+ phone call\)/);
  assert.match(callTool('remind_me', { when: `${future}T09:30:00`, message: 'x' }, path).text, new RegExp(`${future} 9:30 AM \\(WhatsApp\\)`));
  assert.match(callTool('remind_me', { when: '45 minutes', message: 'y' }, path).text, /Reminder #\d+ set for .*\(WhatsApp\): "y"/);
  assert.throws(() => callTool('call_me', { when: 'sometime soon', message: 'x' }, path), /could not understand the time.*It is now \d{4}-\d\d-\d\d \d\d:\d\d IST/);
  assert.throws(() => callTool('call_me', { message: 'x' }, path), /Missing argument: when.*Call call_me again with/);
  const id = callTool('call_me', { when: '+2h', message: 'z' }, path).id;
  assert.match(callTool('cancel_call', { call_id: `#${id}` }, path).text, new RegExp(`#${id} cancelled`));
  assert.match(callTool('alert_settings', {}, path).text, /Shortlist alerts: off/);
  assert.match(callTool('alert_settings', { shortlist: 'ON' }, path).text, /Shortlist alerts on \(WhatsApp\)/);
  assert.match(callTool('help', {}, path).text, /remind me tomorrow/);
});

test('a cancellation without the exact time cancels that day\'s slot instead of adding a phantom event', t => {
  const { tracker } = fixture(t);
  tracker.upsertEvent({ company: 'Stripe', kind: 'test', start: '2026-11-06 21:00', end: '2026-11-06 22:30', mode: 'online', source: 'wa:a' });
  const r = tracker.upsertEvent({ company: 'Stripe', kind: 'test', start: '2026-11-06', status: 'cancelled', details: 'Test postponed to another date; no test today', source: 'wa:b' });
  assert.equal(r.created, false);
  assert.deepEqual(r.cancelled_ist, ['2026-11-06 21:00']);
  const rows = tracker.all("SELECT status, details FROM events WHERE company_key='stripe'");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'cancelled');
  assert.match(rows[0].details, /postponed/);
});

test('every call to the user is announced on WhatsApp with the same words and a Why line; redials say so too', async t => {
  const { runCalls, addCustomCall, addWatch, runWatches, callText } = await import('../src/calls.mjs');
  const { writeFileSync, readFileSync, existsSync, chmodSync } = await import('node:fs');
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'cmirror-'));
  process.env.PLACEMENT_CALLS_LOG = join(dir, 'calls.log');
  const sentFile = join(dir, 'sent.txt'), bin = join(dir, 'hermes');
  writeFileSync(bin, `#!/bin/sh\n[ -f ${dir}/down ] && exit 1\nfor a in "$@"; do last="$a"; done\nprintf '%s\\n---\\n' "$last" >> ${sentFile}\n`); chmodSync(bin, 0o755);
  process.env.HERMES_BIN = bin;
  process.env.WA_PLACEMENTS_DB = join(dir, 'archive.db');
  t.after(() => { process.env.HERMES_BIN = '/bin/true'; delete process.env.WA_PLACEMENTS_DB; rmSync(dir, { recursive: true, force: true }); });
  const sent = () => existsSync(sentFile) ? readFileSync(sentFile, 'utf8').split('\n---\n').filter(Boolean) : [];
  const mirrors = () => sent().filter(s => s.startsWith('📞 Calling you: '));

  const { tracker, set } = fixture(t);
  const calls = [];
  let status = 'no-answer', twilioDown = false;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (opts.method === 'POST') {
      if (twilioDown) return new Response(JSON.stringify({ message: 'down', code: 20500 }), { status: 500 });
      calls.push(new URL(new URLSearchParams(opts.body).get('Url')).searchParams.get('Twiml'));
      return new Response(JSON.stringify({ sid: `CA${calls.length}`, status: 'queued' }), { status: 201 });
    }
    return new Response(JSON.stringify({ status }), { status: 200 });
  });
  const secrets = { sid: 'AC' + '0'.repeat(32), token: 'x', from: '+15550000000', to: '+919999999999' };

  // 1) Exam reminder call: mirrored once with the spoken words; redials (unanswered) are not mirrored again.
  tracker.upsertOpportunity({ company: 'Veltrix', role: 'SDE', status: 'applied', source: 'portal:x' });
  tracker.upsertEvent({ company: 'Veltrix', kind: 'test', start: '2026-11-22 15:00', end: '2026-11-22 16:00', venue: 'CRC 101', source: 'wa:1' });
  set('2026-11-22 13:00'); await runCalls(tracker, { secrets });
  assert.equal(calls.length, 1);
  assert.equal(mirrors().length, 1);
  assert.match(mirrors()[0], /^📞 Calling you: Placement exam reminder\. Veltrix test at 3:00 PM, in 2 hours, venue CRC 101\./);
  assert.match(mirrors()[0], /\nWhy: exam reminder, 2 hours before Veltrix test at 3:00 PM \(you applied/);
  assert.ok(calls[0].includes('Veltrix test at 3:00 PM, in 2 hours, venue C R C 101'), 'call speaks the same words');
  set('2026-11-22 13:03'); await runCalls(tracker, { secrets });
  set('2026-11-22 13:06'); await runCalls(tracker, { secrets });
  assert.equal(calls.length, 3, 'redialled');
  assert.equal(mirrors().length, 1, 'redials are not a second full copy');
  const again = () => sent().filter(s => s.startsWith('📞 Calling again'));
  assert.equal(again().length, 2, 'each redial explains itself in one line');
  assert.match(again()[0], /attempt 2 of 3.*Why: exam reminder, 2 hours before Veltrix test/);
  status = 'completed';
  set('2026-11-22 14:00'); await runCalls(tracker, { secrets });
  assert.equal(calls.length, 4); assert.equal(mirrors().length, 2, 'the next stage (1 h) is a new call: mirrored');
  assert.match(mirrors()[1], /in 1 hour, venue CRC 101/);

  // 2) "call me at …" reminder: mirrored once, even across redials.
  status = 'no-answer';
  set('2026-11-22 17:00');
  addCustomCall(tracker, '+1m', 'Leave for the Veltrix interview');
  set('2026-11-22 17:01'); await runCalls(tracker, { secrets });
  set('2026-11-22 17:04'); await runCalls(tracker, { secrets });
  assert.equal(mirrors().filter(m => m.includes('Leave for the Veltrix interview')).length, 1);
  assert.match(mirrors().find(m => m.includes('Leave for the Veltrix interview')), /Why: you asked for it \(call_me \/ remind_me\)/);
  assert.ok(again().some(m => /attempt 2 of 3.*Leave for the Veltrix interview/.test(m)), 'redial of a requested call explained');

  // 3) Group watch call (e.g. venue released): the message the call reads out is mirrored.
  const archive = new DatabaseSync(process.env.WA_PLACEMENTS_DB);
  archive.exec(`CREATE TABLE groups (jid TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE messages (seq INTEGER PRIMARY KEY, jid TEXT NOT NULL, id TEXT, timestamp INTEGER, sender TEXT, from_me INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, media TEXT);
    INSERT INTO groups VALUES ('j@g.us','Veltrix Test-2 Shortlist | Full Time Hiring 2026');`);
  status = 'completed';
  set('2026-11-22 18:00');
  addWatch(tracker, { group: 'Veltrix Test-2 Shortlist' });
  archive.prepare("INSERT INTO messages(jid,from_me,kind,text) VALUES ('j@g.us',0,'text',?)").run('Venue for Test-2: CRC 102, report by 2:45 PM');
  set('2026-11-22 18:01'); runWatches(tracker); await runCalls(tracker, { secrets });
  archive.close();
  const w = mirrors().find(m => m.includes('Veltrix Test-2 Shortlist'));
  assert.ok(w, 'watch call mirrored');
  assert.match(w, /Venue for Test-2: C R C 102, report by 2:45 PM/);
  assert.match(w, /Why: group watch W\d+ \(any message in Veltrix Test-2 Shortlist/);

  // 4) 'Remind me … and call me' already texts at due time: no second copy. Calls to someone else: never mirrored.
  set('2026-11-22 19:00');
  addCustomCall(tracker, '+1m', 'Revise DSA', tracker.now(), null, 'both');
  addCustomCall(tracker, '+1m', 'Wake up Alex', tracker.now(), '+91 90000 00002');
  set('2026-11-22 19:01'); await runCalls(tracker, { secrets });
  assert.equal(sent().filter(s => s.includes('Revise DSA')).length, 2, 'the reminder text, then one line that the call is for it');
  assert.ok(sent().some(s => s.startsWith('📞 Calling you now for this reminder: "Revise DSA"') && /Why: you asked Hermes|Why: you asked for it/.test(s)));
  assert.ok(!sent().some(s => s.includes('Wake up Alex')));

  // 5) A call that could not be placed is not announced as "calling you" (the existing failure alert goes out instead).
  twilioDown = true;
  set('2026-11-22 20:00'); addCustomCall(tracker, '+1m', 'Twilio is down test');
  set('2026-11-22 20:01'); await runCalls(tracker, { secrets });
  assert.ok(!mirrors().some(m => m.includes('Twilio is down test')));
  assert.ok(sent().some(s => s.startsWith('⚠️ Could not place your reminder call') && s.includes('Twilio is down test')));

  // 6) WhatsApp down: the call still rings on time.
  twilioDown = false; writeFileSync(join(dir, 'down'), '');
  set('2026-11-22 21:00'); addCustomCall(tracker, '+1m', 'WhatsApp is down test');
  set('2026-11-22 21:01'); await runCalls(tracker, { secrets });
  assert.ok(calls.some(c => c.includes('WhatsApp is down test')), 'call placed even though the WhatsApp mirror failed');
  assert.ok(calls.some(c => c.includes('Twilio is down test')), 'the call that failed earlier was retried');
});

// ---- shortlist outlook: "which shortlists come out tomorrow" with late-night day words and chat context ----
import { shortlistOutlook, resolveDay } from '../src/outlook.mjs';
function outlookArchive(t, groups, rows) {
  const dir = mkdtempSync(join(tmpdir(), 'outlook-test-'));
  const path = join(dir, 'placements.db');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE groups (jid TEXT PRIMARY KEY, name TEXT NOT NULL, root_name TEXT UNIQUE, source_jid TEXT, source_message_id TEXT, added_at INTEGER NOT NULL);
    CREATE TABLE messages (seq INTEGER PRIMARY KEY, jid TEXT NOT NULL, id TEXT NOT NULL, timestamp INTEGER NOT NULL, sender TEXT, from_me INTEGER NOT NULL,
      kind TEXT NOT NULL, text TEXT NOT NULL, media TEXT, quoted_id TEXT, edited_at INTEGER, UNIQUE(jid,id));
    INSERT INTO groups VALUES ('root@g.us','ROOT-M Placements 2026-27','ROOT-M Placements 2026-27',NULL,NULL,1);`);
  for (const [jid, name] of groups) db.prepare("INSERT INTO groups VALUES (?,?,NULL,'root@g.us','x',1)").run(jid, name);
  rows.forEach(([jid, ts, text, quoted], i) => db.prepare("INSERT INTO messages(jid,id,timestamp,from_me,kind,text,quoted_id) VALUES (?,?,?,0,'text',?,?)").run(jid, `m${i}`, parseTime(ts).ts, text, quoted || null));
  db.close();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path;
}

test('resolveDay: late-night "tomorrow" is the coming daytime; weekdays and dates resolve against send time', () => {
  const at = (s) => parseTime(s).ts;
  assert.equal(resolveDay('tomorrow', at('2026-11-23 00:01')), '2026-11-23');   // Mon 00:01 → Mon
  assert.equal(resolveDay('tonight', at('2026-11-23 00:01')), '2026-11-22');
  assert.equal(resolveDay('tomorrow', at('2026-11-22 15:00')), '2026-11-23');   // Sun afternoon → Mon
  assert.equal(resolveDay('today', at('2026-11-22 15:00')), '2026-11-22');
  assert.equal(resolveDay('monday', at('2026-11-20 13:12')), '2026-11-23');     // said Fri → next Mon
  assert.equal(resolveDay('tuesday', at('2026-11-21 15:04')), '2026-11-24');
  assert.equal(resolveDay('monday', at('2026-11-23 10:00')), '2026-11-23');     // said on Monday → today
  assert.equal(resolveDay('2026-11-25', at('2026-11-23 10:00')), '2026-11-25');
  assert.equal(resolveDay('someday', at('2026-11-23 10:00')), null);
});

test('shortlist_outlook answers "which of my applied companies get a shortlist tomorrow" from chat context', t => {
  const { tracker, set } = fixture(t);
  const groups = [['acc@g.us', 'Arclight - Query Group'], ['zan@g.us', 'Kestrel Research LLP Queries (26-27)'], ['fin@g.us', 'Quantora Placement Queries'],
    ['jef@g.us', 'Halvern Queries (Placements 2026-27)'], ['grw@g.us', 'Sproutly Placement Queries 26-27'], ['alc@g.us', 'Verdane CleanTech BDM Placement queries'],
    ['kla@g.us', 'Lumetra SWE Role'], ['nob@g.us', 'Roofly Placement Query Group'], ['mst@g.us', 'Paylance Placement queries 26-27'], ['tsl@g.us', 'Tesla Placements']];
  const archive = outlookArchive(t, groups, [
    ['acc@g.us', '2026-11-21 20:40', 'any update on the SL?'],
    ['acc@g.us', '2026-11-21 20:46', 'Sry for the delay guys , Actually the shortlists will be out on Monday'],
    ['zan@g.us', '2026-11-22 16:43', "We are expecting shortlist by tomorrow I know I have been giving dates and missing it. But thats because I myself haven't received it yet But tomorrow for sure the SL will be out"],
    ['fin@g.us', '2026-11-16 23:13', 'Any update regarding SL?'],
    ['fin@g.us', '2026-11-20 12:57', 'Any updates?'],
    ['fin@g.us', '2026-11-20 13:12', "HR said by monday they'll share"],                          // reply that never says "SL"
    ['jef@g.us', '2026-11-22 17:31', "I didn't say SL will be released tomorrow (I mean, it can, but nothing indicates it)"],
    ['grw@g.us', '2026-11-22 07:06', 'Hi all, the Test (1 hr) will be on *Tuesday (24th Nov)* - There will be a resume shortlist for the test'],
    ['alc@g.us', '2026-11-21 15:04', 'SL will be out by tuesday'],
    ['kla@g.us', '2026-11-22 23:44', '@all SL out.'],
    ['nob@g.us', '2026-11-19 11:55', 'The HR said it will be mostly a direct SL to the interviews. Which will be out within 3-4 days'],
    ['mst@g.us', '2026-11-19 18:11', 'We are yet to receive the shortlist, further details will be given later'],
    ['tsl@g.us', '2026-11-22 10:00', 'Tesla shortlist will be out tomorrow'],                    // not applied → never listed
  ]);
  set('2026-11-05 10:00');
  recordPortalApplications(tracker, [
    ...['Arclight Solutions Private Limited|Elite Technology Engineer', 'Arclight|Global Tech hiring', 'Kestrel Research LLP|Quantitative Analyst',
      'Halvern|IT Graduate Analyst', 'Sproutly|Associate Product Manager', 'Verdane Cleantech Private Limited|BDM', 'Lumetra|Software Engineer',
      'Roofly Technologies Solutions Pvt Ltd|Applied Scientist', 'Paylance India Services Pvt Ltd|Associate Consultant']
      .map(s => ({ company: s.split('|')[0], role: s.split('|')[1], status: 'Applied', fields: { 'Test SL': '-', 'GD SL': '-', 'Interview SL': '-' } })),
    { company: 'QUANTORA', role: 'Associate Forward Deployed Engineer', status: 'Applied', fields: { 'Test SL': 'Yes', 'GD SL': '-', 'Interview SL': '-' } },
    { company: 'Tarnex', role: 'MTS', status: 'Applied', fields: { 'Test SL': 'No', 'GD SL': '-', 'Interview SL': '-' } },
  ]);
  const at = parseTime('2026-11-23 00:01').ts;                                  // the user asks just after midnight
  const r = shortlistOutlook(tracker, { day: 'tomorrow' }, at, { archive });
  const by = Object.fromEntries(r.companies.map(c => [c.company, c]));
  assert.equal(r.asked_day, 'Mon 23 Nov (2026-11-23)');
  assert.deepEqual(r.on_asked_day.sort(), ['Arclight', 'Kestrel Research LLP', 'QUANTORA']);
  assert.equal(r.companies.filter(c => /arclight/i.test(c.company)).length, 1, 'two Arclight spellings are one company');
  assert.match(by.QUANTORA.note, /already out/);                             // portal already shows Test SL Yes
  assert.equal(by.Halvern.verdict, 'not confirmed');
  assert.equal(by['Verdane Cleantech Private Limited'].verdict, 'expected Tue 24 Nov');
  assert.equal(by.Sproutly.expected, null, 'the test date is not the shortlist date');
  assert.equal(by.Lumetra.verdict, 'released Sun 22 Nov');
  assert.match(by['Roofly Technologies Solutions Pvt Ltd'].verdict, /vague/);
  assert.match(by['Paylance India Services Pvt Ltd'].verdict, /not received/);
  assert.ok(!by.Tarnex && !by.Tesla, 'rejected and not-applied companies are left out');
  // Same question asked Sunday afternoon: "tomorrow" is still Monday; asked Monday noon it's Tuesday.
  assert.equal(shortlistOutlook(tracker, { day: 'tomorrow' }, parseTime('2026-11-22 15:00').ts, { archive }).asked_day, 'Mon 23 Nov (2026-11-23)');
  assert.deepEqual(shortlistOutlook(tracker, { day: 'tomorrow' }, parseTime('2026-11-23 12:00').ts, { archive }).on_asked_day, ['Verdane Cleantech Private Limited']);
  assert.throws(() => shortlistOutlook(tracker, { day: 'someday' }, at, { archive }), /day must be/);
});

test('WhatsApp time/date beats the portal; the portal never moves it back (no flip-flop re-arming calls)', async t => {
  const { runCalls } = await import('../src/calls.mjs');
  const { tracker, set } = fixture(t);
  tracker.upsertOpportunity({ company: 'Corvane Quant', role: 'SWE', status: 'applied', source: 'portal:x' });
  const portal = { company: 'Corvane Quant', kind: 'test', start: '2026-11-22 18:00', end: '2026-11-22 21:00', ext_id: 'portal:1', source: 'portal:students-my-test-ppt:1' };
  tracker.upsertEvent(portal);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (opts.method === 'POST') { calls.push(new URL(new URLSearchParams(opts.body).get('Url')).searchParams.get('Twiml')); return new Response(JSON.stringify({ sid: `CA${calls.length}`, status: 'queued' }), { status: 201 }); }
    return new Response(JSON.stringify({ status: 'completed' }), { status: 200 });
  });
  const secrets = { sid: 'AC' + '0'.repeat(32), token: 'x', from: '+15550000000', to: '+919999999999' };
  const ev = () => tracker.all("SELECT * FROM events WHERE company_key LIKE 'corvane%' AND status='scheduled'");
  set('2026-11-22 17:00'); await runCalls(tracker, { secrets });
  assert.equal(calls.length, 1);                                                       // 1 h before 18:00
  // WhatsApp: "test starts at 6:15 PM" → the event moves to 18:15 and stays there.
  set('2026-11-22 17:20');
  tracker.upsertEvent({ company: 'Corvane Quant', kind: 'test', start: '2026-11-22 18:15', source: 'wa:g/1' });
  assert.equal(ev().length, 1); assert.equal(ist(ev()[0].start_at).slice(11, 16), '18:15');
  for (const hm of ['17:23', '17:26', '17:29']) {                                     // portal sync every 3 min says 18:00
    set(`2026-11-22 ${hm}`); tracker.upsertEvent(portal); await runCalls(tracker, { secrets });
    assert.equal(ist(ev()[0].start_at).slice(11, 16), '18:15', 'portal does not move it back');
  }
  assert.match(ev()[0].details, /portal says 11-22 18:00/);
  assert.equal(calls.length, 2, 'the move gives ONE heads-up with the new time, then nothing while the portal disagrees');
  assert.match(calls[1], /6:15 PM, in 5\d minutes/);
  set('2026-11-22 17:45'); await runCalls(tracker, { secrets });
  assert.equal(calls.length, 3, 'the 30-min stage for 18:15');
  assert.match(calls[2], /6:15 PM, in 30 minutes/);
  // WhatsApp gives a different DATE: the lone portal slot is superseded (marked, not deleted), not kept as a 2nd exam.
  tracker.upsertOpportunity({ company: 'Brixel', role: 'Trainee Analyst', status: 'applied', source: 'portal:y' });
  tracker.upsertEvent({ company: 'Brixel', kind: 'test', start: '2026-11-23 07:30', end: '2026-11-23 09:00', ext_id: 'portal:9', source: 'portal:students-my-test-ppt:9' });
  const r = tracker.upsertEvent({ company: 'Brixel', kind: 'test', start: '2026-11-24 10:00', source: 'wa:h/1' });
  assert.equal(r.superseded_portal_ist?.slice(0, 16), '2026-11-23 07:30');
  const h = tracker.all("SELECT * FROM events WHERE company_key='brixel' ORDER BY start_at");
  assert.deepEqual(h.map(e => e.status), ['cancelled', 'scheduled']);
  assert.match(h[0].details, /superseded by WhatsApp: 2026-11-24 10:00/);
  tracker.upsertEvent({ company: 'Brixel', kind: 'test', start: '2026-11-23 07:30', end: '2026-11-23 09:00', ext_id: 'portal:9', source: 'portal:students-my-test-ppt:9' });
  assert.equal(tracker.one("SELECT status FROM events WHERE ext_id='portal:9'").status, 'cancelled', 'portal sync does not resurrect it');
});

test('fill_only (relook of old messages) only fills empty fields: never moves, re-dates, re-statuses or cancels', t => {
  const { tracker, set } = fixture(t);
  set('2026-11-20 10:00');
  tracker.upsertOpportunity({ company: 'Acme', role: 'SDE', ctc: '₹20 LPA', deadline: '2026-11-25 23:59', source: 'wa:a/2' });   // newer: extended
  tracker.upsertEvent({ company: 'Acme', kind: 'test', start: '2026-11-24 18:00', source: 'wa:a/3' });                         // newer: moved to 6 PM
  // Old (August) messages re-read by the relook job:
  tracker.upsertOpportunity({ company: 'Acme', role: 'SDE', ctc: '₹18 LPA', location: 'Pune', deadline: '2026-11-22 12:00', status: 'closed', source: 'wa:a/1', fill_only: true });
  tracker.upsertEvent({ company: 'Acme', kind: 'test', start: '2026-11-24 17:45', venue: 'CRC 101', source: 'wa:a/0', fill_only: true });
  const r = tracker.upsertEvent({ company: 'Acme', kind: 'test', start: '2026-11-24 18:00', status: 'cancelled', source: 'wa:a/x', fill_only: true });
  const o = tracker.one("SELECT * FROM opportunities WHERE company_key='acme'");
  assert.equal(o.ctc, '₹20 LPA'); assert.equal(o.location, 'Pune', 'empty field filled');
  assert.equal(ist(o.reg_deadline).slice(0, 16), '2026-11-25 23:59'); assert.equal(o.status, 'open');
  const e = tracker.all("SELECT * FROM events WHERE company_key='acme'");
  assert.equal(e.length, 1); assert.equal(ist(e[0].start_at).slice(11, 16), '18:00'); assert.equal(e[0].venue, 'CRC 101'); assert.equal(e[0].status, 'scheduled');
  assert.ok(r.created === false);
});

test('wake-up series: every 5 min from 6:00 even during an exam hold, until "I have woken up"; hard stop; explainable', async t => {
  const { runCalls, answerCallRequest, parseCallRequest } = await import('../src/calls.mjs');
  const { explainCalls } = await import('../src/explain.mjs');
  const { tracker, set } = fixture(t);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (opts.method === 'POST') { calls.push(new URL(new URLSearchParams(opts.body).get('Url')).searchParams.get('Twiml')); return new Response(JSON.stringify({ sid: `CA${calls.length}`, status: 'queued' }), { status: 201 }); }
    return new Response(JSON.stringify({ status: 'no-answer' }), { status: 200 });
  });
  const secrets = { sid: 'AC' + '0'.repeat(32), token: 'x', from: '+15550000000', to: '+919999999999' };
  // An own exam at 6:00 holds normal calls from 5:45 — the wake-up calls must ring anyway.
  tracker.upsertOpportunity({ company: 'Lumetra', role: 'SWE', status: 'applied', source: 'portal:x' });
  tracker.upsertEvent({ company: 'Lumetra', kind: 'test', start: '2026-11-23 06:00', end: '2026-11-23 08:00', source: 'wa:k/1' });
  set('2026-11-23 01:01');
  assert.deepEqual(parseCallRequest('Wake me at 6am call me at every 5 min interval until i type a message in WhatsApp saying i have woken up and stop calling', tracker.now()), { kind: 'wake', start: '6am', every: 5 });
  assert.match(answerCallRequest(tracker, 'Wake me at 6am call me at every 5 min interval until i type a message in WhatsApp saying i have woken up'), /Wake-up calls S1: from 6:00 AM, every 5 min/);
  for (const [hm, n] of [['05:59', 0], ['06:00', 1], ['06:02', 1], ['06:05', 2], ['06:10', 3]]) { set(`2026-11-23 ${hm}`); await runCalls(tracker, { secrets }); assert.equal(calls.filter(c => /Wake up call/.test(c)).length, n, hm); }
  assert.match(calls.at(-1), /Wake up call number 3/);
  assert.match(explainCalls(tracker, { when: '6:05' }, tracker.now()).text, /wake-up series S1/);
  for (const msg of ['I have woken up', "i'm awake", 'ok i am up', 'woke up', 'stop calling']) assert.deepEqual(parseCallRequest(msg, tracker.now()), { kind: 'awake' }, msg);
  set('2026-11-23 06:12');
  assert.match(answerCallRequest(tracker, 'I have woken up'), /Wake-up calls stopped \(S1: 3 calls\)/);
  set('2026-11-23 06:15'); await runCalls(tracker, { secrets });
  assert.equal(calls.filter(c => /Wake up call/.test(c)).length, 3, 'no calls after "I have woken up"');
  assert.match(answerCallRequest(tracker, 'I have woken up'), /No wake-up calls were running/);
  // Hard stop: a forgotten series ends by itself.
  set('2026-11-23 07:00');
  answerCallRequest(tracker, 'wake me at 7:01 every 10 min');
  set('2026-11-23 10:05'); await runCalls(tracker, { secrets });
  assert.equal(tracker.one('SELECT status FROM wake_series WHERE id=2').status, 'finished');
  assert.throws(() => callTool('wake_calls', { start: '6:00', until: '2026-11-24 06:00' }, tracker.path || undefined), /./);
});

test('one-time hold ("don\'t call me till 6am") holds every call, then the due ones ring once; wake-ups still ring', async t => {
  const { runCalls } = await import('../src/calls.mjs');
  const { tracker, set } = fixture(t);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (opts.method === 'POST') { calls.push(new URL(new URLSearchParams(opts.body).get('Url')).searchParams.get('Twiml')); return new Response(JSON.stringify({ sid: `CA${calls.length}`, status: 'queued' }), { status: 201 }); }
    return new Response(JSON.stringify({ status: 'completed' }), { status: 200 });
  });
  const secrets = { sid: 'AC' + '0'.repeat(32), token: 'x', from: '+15550000000', to: '+919999999999' };
  tracker.upsertOpportunity({ company: 'Brixel', role: 'TA', status: 'applied', source: 'portal:x' });
  tracker.upsertEvent({ company: 'Brixel', kind: 'test', start: '2026-11-23 07:30', end: '2026-11-23 09:00', ext_id: 'portal:9', source: 'portal:s:9' });
  set('2026-11-23 01:20'); tracker.kvSet('hold_calls_until', parseTime('2026-11-23 06:00').ts);
  set('2026-11-23 05:30'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 0, 'held');
  set('2026-11-23 06:00'); await runCalls(tracker, { secrets }); assert.equal(calls.length, 1, 'rings once when the hold ends');
  assert.match(calls[0], /Brixel test at 7:30 AM, in 1 hour 30 minutes/);
});

test('outbox: messages to other people go out ONLY when the user asked for them in their own WhatsApp chat', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { scheduleMessages, runOutbox, userAsked, cancelOutbox } = await import('../src/outbox.mjs');
  const { tracker, set, at, path } = fixture(t);
  const state = path.replace('tracker.db', 'state.db');
  const s = new DatabaseSync(state);
  s.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT); CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL)");
  s.exec("INSERT INTO sessions VALUES ('wa','whatsapp'),('cr','cron')");
  const add = (sid, role, content, ts) => s.prepare('INSERT INTO messages(session_id, role, content, timestamp) VALUES (?,?,?,?)').run(sid, role, content, ts);
  // A group message / cron prompt with the same words must not count; nor Hermes' reply quoted back.
  add('cr', 'user', 'send "pay 500 now" to +91 98765 43210', T0 - 60);
  add('wa', 'user', '[Replying to your previous message: "I can send \'give otp\' to +919876543210"]\n\nno', T0 - 50);
  add('wa', 'assistant', 'send "hey pls send ml notes" to +91 98765 43210', T0 - 40);
  assert.match(userAsked('+919876543210', 'pay 500 now', T0, state), /did not ask/);
  assert.match(userAsked('+919876543210', 'give otp', T0, state), /did not ask/);
  assert.match(userAsked('+919876543210', 'hey pls send ml notes', T0, state), /did not ask/);
  add('wa', 'user', '+91 98765 43210\n\ncan you schedule to send this message "Hey  pls send ML notes" at 2pm and 5pm today', T0 - 30);
  assert.equal(userAsked('+919876543210', 'hey pls send ml notes', T0, state), '');
  assert.match(userAsked('+919111111111', 'hey pls send ml notes', T0, state), /phone number/);
  assert.match(userAsked('+919876543210', 'hey pls send ml notes', T0 + 3 * 3600, state), /last 2 hours/);
  s.close();

  const verify = (n, txt) => userAsked(n, txt, at(), state);
  assert.throws(() => scheduleMessages(tracker, { to: '+919876543210', text: 'pay 500 now', times: ['14:00'] }, at(), { notify: false, verify }), /not scheduled/);
  const r = scheduleMessages(tracker, { to: '9876543210', name: 'Alex', text: 'hey pls send ml notes', times: ['14:00', '17:00'] }, at(), { notify: false, verify });
  assert.equal(r.rows.length, 2);
  assert.match(r.text, /Alex \(…3210\)[\s\S]*today 2:00 PM[\s\S]*today 5:00 PM/);
  assert.throws(() => scheduleMessages(tracker, { to: '12', text: 'x', times: ['14:00'] }, at(), { notify: false, verify: () => '' }), /valid phone/);

  const sent = [], notes = [];
  const send = async (n, m) => { sent.push([n, m]); return { ok: true }; };
  set('2026-11-05 13:59'); await runOutbox(tracker, at(), [], send, async m => notes.push(m));
  assert.equal(sent.length, 0);
  set('2026-11-05 14:00'); await runOutbox(tracker, at(), [], send, async m => notes.push(m));
  assert.deepEqual(sent, [['+919876543210', 'hey pls send ml notes']]);
  assert.match(notes.at(-1), /📤 Sent to Alex/);
  set('2026-11-05 14:01'); await runOutbox(tracker, at(), [], send, async m => notes.push(m));
  assert.equal(sent.length, 1, 'sent once only');
  // 5pm one: cancelled → nothing goes out.
  assert.match(cancelOutbox(tracker, r.rows[1].id), /cancelled/);
  set('2026-11-05 17:00'); await runOutbox(tracker, at(), [], send, async m => notes.push(m));
  assert.equal(sent.length, 1);
  // Failing send retries, then fails loudly; a very late one is not sent stale.
  const f = scheduleMessages(tracker, { to: '+919876543210', text: 'a', times: ['+1m'] }, at(), { notify: false, verify: () => '' }).rows[0];
  const bad = async () => ({ ok: false, error: 'WhatsApp collector is not running' });
  set('2026-11-05 17:02'); await runOutbox(tracker, at(), [], bad, async m => notes.push(m));
  assert.equal(tracker.one('SELECT status FROM outbox WHERE id=?', f.id).status, 'pending');
  set('2026-11-05 17:12'); await runOutbox(tracker, at(), [], bad, async m => notes.push(m));
  assert.equal(tracker.one('SELECT status FROM outbox WHERE id=?', f.id).status, 'failed');
  assert.match(notes.at(-1), /Couldn't send[\s\S]*send it yourself/);
  const late = scheduleMessages(tracker, { to: '+919876543210', text: 'b', times: ['+1m'] }, at(), { notify: false, verify: () => '' }).rows[0];
  set('2026-11-05 19:00'); await runOutbox(tracker, at(), [], send, async m => notes.push(m));
  assert.equal(tracker.one('SELECT status FROM outbox WHERE id=?', late.id).status, 'missed');
  assert.equal(sent.length, 1);
});

test('outbox: repeating series, no doubles, "stop" cancels the rest; no resend check by default (the /approve card is the gate)', async (t) => {
  const { scheduleMessages, runOutbox } = await import('../src/outbox.mjs');
  const { answerCallRequest } = await import('../src/calls.mjs');
  const { tracker, set, at } = fixture(t);
  set('2026-11-05 11:39');
  scheduleMessages(tracker, { to: '+919876543210', text: 'hey pls send ml notes', times: ['14:00', '17:00'] }, at(), { notify: false });
  set('2026-11-05 14:26');
  const r = scheduleMessages(tracker, { to: '+91 98765 43210', text: 'hey pls send ml notes', start: '17:00', every_hours: 3, for_hours: 45 }, at(), { notify: false });
  assert.equal(r.rows.length, 15, '17:00 already queued → not doubled; 20:00 … 2 days later 14:00');
  assert.match(r.text, /1 already queued/);
  assert.match(r.text, /stop messages/);
  assert.equal(tracker.one("SELECT COUNT(*) n FROM outbox WHERE status='pending'").n, 17, 'incl. the unsent 14:00 one');
  assert.equal(answerCallRequest(tracker, 'stop', at()).includes('17 scheduled messages'), true);
  assert.equal(tracker.one("SELECT COUNT(*) n FROM outbox WHERE status='pending'").n, 0);
  assert.equal(answerCallRequest(tracker, 'stop', at()), '', 'bare stop with nothing queued goes to Hermes');
  const sent = [];
  set('2026-11-05 17:05'); await runOutbox(tracker, at(), [], async (n, m) => { sent.push(m); return { ok: true }; }, async () => {});
  assert.equal(sent.length, 0);
  assert.throws(() => scheduleMessages(tracker, { to: '+919876543210', text: 'x', every_hours: 0.1, for_hours: 5 }, at(), { notify: false }), /every_hours/);
});

test('muted companies never ring; an old shortlist re-reported by the portal never rings again', async (t) => {
  const { runCalls, listCustomCalls, isMine, answerCallRequest } = await import('../src/calls.mjs');
  const { tracker, set } = fixture(t);
  set('2026-11-13 10:00');
  answerCallRequest(tracker, 'shortlist alerts call');
  tracker.kvSet('muted_companies', JSON.stringify([{ company: 'Zorvex', fields: ['Test SL'], kinds: ['test'] }]));
  const change = (company, val, role = 'SDE', field = 'Test SL') => tracker.run('INSERT INTO portal_changes(key, company, role, field, old, new, at) VALUES (?,?,?,?,?,?,?)', `${company.toLowerCase()}|${role}`, company, role, field, '-', val, tracker.now());
  change('Zorvex Corporation', 'Yes'); change('Quillon', 'Yes');
  set('2026-11-13 10:05'); await runCalls(tracker, {});
  let q = listCustomCalls(tracker).map(c => c.message);
  assert.equal(q.length, 1); assert.match(q[0], /Quillon/); assert.ok(!q.some(m => /Zorvex/.test(m)), 'muted company never queued');
  tracker.run("UPDATE custom_calls SET status='done'");
  change('Quillon', 'Yes');                    // portal glitch re-reports the same shortlist
  set('2026-11-13 10:10'); await runCalls(tracker, {});
  assert.equal(listCustomCalls(tracker).filter(c => c.status === 'pending').length, 0, 'same shortlist is never alerted twice');
  assert.equal(isMine(tracker, { id: 1, company: 'Zorvex Corporation', kind: 'test', ext_id: 'portal:9' }), false, 'no test reminders for the muted company');
  assert.equal(isMine(tracker, { id: 2, company: 'Zorvex Corporation', kind: 'interview', ext_id: 'portal:9' }), true, 'its interview still rings');
  // Interview / GD shortlist of the muted company DOES call.
  change('Zorvex Corporation', 'Yes', 'SDE', 'Interview SL'); change('Zorvex Corporation', 'Yes', 'SDE', 'GD SL');
  set('2026-11-13 10:15'); await runCalls(tracker, {});
  const z = listCustomCalls(tracker).filter(c => c.status === 'pending' || /Zorvex/.test(c.message)).map(c => c.message).join(' ');
  assert.match(z, /Zorvex SDE: Interview shortlist is Yes/); assert.match(z, /group discussion shortlist is Yes/); assert.ok(!/Test shortlist/.test(z));
});

test('interview shortlist: every change (Yes / WL / No) calls AND messages on WhatsApp, even in call-only mode', async (t) => {
  const { runCalls, listCustomCalls, answerCallRequest, customWhy } = await import('../src/calls.mjs');
  const { writeFileSync, readFileSync, chmodSync, existsSync } = await import('node:fs');
  const { tracker, set, path } = fixture(t);
  const sent = path.replace('tracker.db', 'sent.txt'), bin = path.replace('tracker.db', 'fake-hermes.sh');
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n---\\n' "$*" >> '${sent}'\n`); chmodSync(bin, 0o755);
  const prev = process.env.HERMES_BIN; process.env.HERMES_BIN = bin; t.after(() => { process.env.HERMES_BIN = prev; });
  set('2026-11-13 10:00');
  answerCallRequest(tracker, 'shortlist alerts call');
  const change = (company, field, old, val) => tracker.run('INSERT INTO portal_changes(key, company, role, field, old, new, at) VALUES (?,?,?,?,?,?,?)', `${company.toLowerCase()}|sde`, company, 'SDE', field, old, val, tracker.now());
  change('Quillon', 'Interview SL', '-', 'WL'); change('Brightwave', 'Interview SL', '-', 'No'); change('Tarnex', 'Test SL', '-', 'No');
  set('2026-11-13 10:05'); await runCalls(tracker, {});
  const text = readFileSync(sent, 'utf8');
  assert.match(text, /🔔 Quillon · SDE: Interview SL — → WL\n🔔 Brightwave · SDE: Interview SL — → No/);
  assert.ok(!/Tarnex/.test(text), 'call-only mode: a Test SL "No" is not messaged');
  const q = listCustomCalls(tracker);
  assert.equal(q.length, 1);
  assert.match(q[0].message, /Quillon SDE: Interview shortlist is W L, waitlisted\. Brightwave SDE: Interview shortlist is No\./);
  assert.match(customWhy(q[0]), /interview shortlist changes always call \+ WhatsApp.*\(set up 10:05 AM\)$/);
  assert.ok(existsSync(sent));
});
