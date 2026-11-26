// Deterministic jobs run by Hermes no-agent cron scripts. Each returns the exact WhatsApp text ('' = send nothing).
import { IST_OFFSET_S, ist, dayRange, companyKey, roleKey, parseTime } from './store.mjs';
import { recordListings } from './portal_details.mjs';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';

const FORM_STAGES = ['released', 't-3h', 't-1h'];
const EVENT_STAGES = ['t-60m', 't-15m'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function clock(ts) {
  const d = new Date((ts + IST_OFFSET_S) * 1000);
  const h = d.getUTCHours(), m = d.getUTCMinutes();
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}
export function when(ts, nowS) {
  const [todayStart] = dayRange('today', nowS);
  const dayDiff = Math.floor((ts - todayStart) / 86400);
  const d = new Date((ts + IST_OFFSET_S) * 1000);
  const day = dayDiff === 0 ? 'today' : dayDiff === 1 ? 'tomorrow' : dayDiff === -1 ? 'yesterday'
    : `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
  return `${day} ${clock(ts)}`;
}
export function inRel(ts, nowS) {
  const s = ts - nowS;
  if (s <= 0) return 'now';
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  if (h >= 48) return `in ${Math.round(h / 24)}d`;
  return h ? `in ${h}h${m ? ` ${m}m` : ''}` : `in ${m}m`;
}
const join = (...parts) => parts.filter(p => p && String(p).trim()).join(' · ');
// Display-only shortening: legal suffixes, parentheticals, lowercase portal names, very long roles.
export function shortCompany(name) {
  let s = String(name || '').replace(/\([^)]*\)/g, ' ')
    .replace(/\b(private|pvt\.?)\s+(limited|ltd\.?)/gi, ' ')
    .replace(/\b(limited|ltd\.?|llp|inc\.?|corporation|corp\.?)(?=\s|$|,)/gi, ' ')
    .replace(/\s+/g, ' ').replace(/[ ,.-]+$/, '').trim()
    .replace(/\s+india$/i, '').trim();
  if (!s) s = String(name || '').trim();
  // Portal sometimes lowercases names: "ibm india" -> "IBM", "hcl tech" -> "HCL Tech", "astera labs" -> "Astera Labs".
  if (s === s.toLowerCase()) s = s.replace(/\b[a-z]+\b/g, w => (w.length <= 3 && !['and', 'the', 'of', 'for'].includes(w) ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1)));
  return s;
}
const shortRole = (r) => !r ? r : r.length > 42 ? r.slice(0, 40).replace(/\s+\S*$/, '') + '…' : r;
// "₹13 LPA (Fixed: ₹10 LPA, Variable…)" -> "₹13 LPA" in one-line lists.
// Long portal locations ("Mumbai / Gurugram / Chennai / Bangalore") -> first city + count, for one-line lists.
export const shortLoc = (l) => { if (!l) return l; const p = String(l).split(/\s*[\/,;|]\s*|\s+or\s+/).filter(Boolean); const first = p[0].length > 24 ? p[0].slice(0, 22) + '…' : p[0]; return p.length > 1 ? `${first} +${p.length - 1}` : first; };
export const shortCtc = (c) => !c ? c : /garbled/.test(c) && !/₹/.test(c) ? 'CTC: see portal' : c.replace(/\s*[(;·].*$/, '').replace(/^(B\.Tech|DD): /, '').slice(0, 28).trim();
const oppTitle = (o) => join(shortCompany(o.company), shortRole(o.role));
const linkFor = (url, closeTs, t) => url && url.length <= 100 && (!closeTs || closeTs - t <= 86400) ? url : null;
// Link line(s) for a form: the effective link, plus the portal's when it differs.
const linkLines = (o, closeTs, t, indent = '') => {
  const a = linkFor(o.form_url, closeTs, t), b = o.form_url_portal && linkFor(o.form_url_portal, closeTs, t);
  return (a ? `\n${indent}${a}` : '') + (b ? `\n${indent}portal link: ${b}` : '');
};
const MAX_ITEMS = 8;
// " (chat: extended to Sat 7 Nov)" / " (portal: Thu 5 Nov 10:00 AM)" when the two sources disagree.
export function conflictNote(o, t) {
  const c = o.deadline_conflict;
  if (!c) return '';
  const w = c.date_only ? when(c.ts, t).replace(/ \d{1,2}:\d{2} [AP]M$/, '') : when(c.ts, t);
  return c.source === 'chat' ? ` (chat says ${c.ts > o.deadline_ts ? 'extended to ' : ''}${w})` : ` (portal says ${w})`;
}
const eventLabel = { test: 'test', interview: 'interview', ppt: 'PPT', gd: 'GD', deadline: 'deadline', other: '' };

// Nudges for open external forms (when first seen, 3h before and 1h before close) and 60/15-min event reminders.
// Each stage is sent once; sending a later stage also marks earlier ones so a late discovery sends one message.
export function dueReminders(tracker, t = tracker.now()) {
  const groups = new Map(), events = [];
  for (const o of tracker.pendingForms(t)) {
    const d = o.deadline_ts;
    const stage = d && t >= d - 3600 ? 't-1h' : d && t >= d - 3 * 3600 ? 't-3h' : 'released';
    const id = Number(o.short_id.slice(1));
    // 3h/1h stages are per deadline value: an extension (or the earlier of two conflicting deadlines passing) re-arms them.
    const stageKey = (st) => (st === 'released' ? st : `${st}@${d}`);
    if (tracker.reminderSent('opp', id, stageKey(stage))) continue;
    for (const s of FORM_STAGES.slice(0, FORM_STAGES.indexOf(stage) + 1)) tracker.markReminder('opp', id, stageKey(s), t);
    // Several roles behind one form (same URL) -> one line.
    const key = o.form_url || `id:${o.short_id}`;
    const g = groups.get(key) || { ids: [], items: [], stage, d };
    g.ids.push(o.short_id); g.items.push(o);
    if (d && (!g.d || d < g.d)) g.d = d;
    groups.set(key, g);
  }
  const forms = [...groups.values()].map(g => {
    const o = g.items[0], d = g.d;
    const dateOnly = o.deadline_ist?.includes('date only');
    const close = d ? `closes ${dateOnly ? when(d, t).replace(/ \d{1,2}:\d{2} [AP]M$/, '') : when(d, t)} (${inRel(d, t)})${conflictNote(o, t)}` : 'deadline not stated';
    const title = g.items.length > 1 ? `${shortCompany(o.company)} (${g.items.length} roles)` : join(oppTitle(o), o.ctc, o.location);
    return { at: d ?? Infinity, ids: g.ids, line: `📝 ${g.ids.join('/')} ${title} — ${g.stage === 'released' ? 'new form, ' : ''}${close}${linkLines(o, d, t)}` };
  });
  const upcoming = tracker.all(`SELECT * FROM events WHERE status='scheduled' AND start_date_only=0 AND start_at > ? AND start_at <= ? ORDER BY start_at`, t, t + 3600);
  for (const e of upcoming) {
    const stage = t >= e.start_at - 900 ? 't-15m' : 't-60m';
    if (tracker.reminderSent('event', e.id, stage)) continue;
    for (const s of EVENT_STAGES.slice(0, EVENT_STAGES.indexOf(stage) + 1)) tracker.markReminder('event', e.id, s, t);
    events.push({ at: e.start_at, line: `⏰ ${clock(e.start_at)} ${join(`${shortCompany(e.company)} ${eventLabel[e.kind] || ''}`.trim(), e.venue || e.mode)} (${inRel(e.start_at, t)})` });
  }
  const items = [...events, ...forms.sort((a, b) => a.at - b.at)].sort((a, b) => a.at - b.at);
  if (!items.length) return '';
  const shown = items.slice(0, MAX_ITEMS), hidden = items.length - shown.length;
  const lines = shown.map(i => i.line);
  if (hidden > 0) lines.push(`+${hidden} more — ask "pending forms".`);
  if (forms.length) lines.push(`Reply "${forms.length === 1 && forms[0].ids.length === 1 ? forms[0].ids[0] : 'E<n>'} yes" once filled.`);
  return lines.join('\n');
}

// Morning digest / "my schedule": everything still ahead in the day, soonest first, then open external forms.
export function digest(tracker, { date = 'today', t = tracker.now(), header = true } = {}) {
  const [from, to] = dayRange(date, t);
  const items = tracker.schedule({ from: Math.max(from, date === 'today' ? t : from), to });
  const lines = items.map(i => i.type === 'registration_closes'
    ? `• ${i.deadline_ist?.includes('date only') ? 'EOD' : clock(i.at)} ${i.short_id} ${join(oppTitle(i), shortCtc(i.ctc), shortLoc(i.location))} — registration closes${i.form_kind === 'external' ? ' (external form)' : ''}${conflictNote(i, t)}`
    : `• ${i.start_ist?.includes('time unknown') ? 'TBD' : clock(i.at)} ${join(`${shortCompany(i.company)} ${eventLabel[i.kind] || i.kind}`.trim(), i.venue || i.mode)}`);
  const later = tracker.pendingForms(t).filter(o => !o.deadline_ts || o.deadline_ts > to);
  if (later.length) {
    const byCompany = new Map();
    for (const o of later) { const k = shortCompany(o.company); if (!byCompany.has(k)) byCompany.set(k, o); }
    const list = [...byCompany.entries()];
    lines.push(`Pending forms: ${list.slice(0, 5).map(([name, o]) => `${name}${o.deadline_ts ? ` (${when(o.deadline_ts, t).replace(/ 11:59 PM$/, '')})` : ''}`).join(', ')}${list.length > 5 ? ` +${list.length - 5}` : ''}`);
  }
  if (!lines.length) return '';
  return (header ? [`📅 ${date === 'today' ? 'Today' : date === 'tomorrow' ? 'Tomorrow' : date}`] : []).concat(lines).join('\n');
}

// One portal change, crisp: "Navi · SDE: now in applied list", "Capital One · ASE: Test SL - → Yes".
export function changeText(c) {
  const blank = (v) => !v || v === '-' || v === 'listed';
  return c.field === 'applied'
    ? `${join(shortCompany(c.company), c.role)}: now in applied list${blank(c.new) ? '' : ` (${c.new})`}`
    : `${join(shortCompany(c.company), c.role)}: ${c.field === 'status' ? '' : `${c.field} `}${blank(c.old) ? '—' : c.old} → ${blank(c.new) ? '—' : c.new}`;
}
// Portal "applied companies" snapshot -> recorded changes -> alert text. The first snapshot is a silent baseline.
export function recordPortalApplications(tracker, rows, t = tracker.now()) {
  if (!Array.isArray(rows)) throw new Error('rows must be an array');
  return tracker.tx(() => {
    const baseline = !tracker.one('SELECT 1 FROM portal_applications LIMIT 1') && !tracker.kvGet('portal_baseline_at');
    const changes = [];
    const seen = new Set();
    for (const r of rows) {
      if (!r?.company) continue;
      const key = `${companyKey(r.company)}|${roleKey(r.role)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const fields = Object.fromEntries(Object.entries(r.fields || {}).map(([k, v]) => [k, v === null || v === undefined ? '' : String(v).trim()]));
      const status = r.status === undefined || r.status === null ? '' : String(r.status).trim();
      const old = tracker.one('SELECT * FROM portal_applications WHERE key=?', key);
      if (!old) {
        tracker.run('INSERT INTO portal_applications(key,company,role,status,fields,first_seen,updated_at) VALUES (?,?,?,?,?,?,?)',
          key, r.company, r.role || null, status, JSON.stringify(fields), t, t);
        if (!baseline) changes.push({ key, company: r.company, role: r.role, field: 'applied', old: null, new: status || 'listed' });
        continue;
      }
      const oldFields = JSON.parse(old.fields);
      if ((old.status || '') !== status) changes.push({ key, company: r.company, role: r.role, field: 'status', old: old.status, new: status });
      for (const k of new Set([...Object.keys(oldFields), ...Object.keys(fields)])) {
        if ((oldFields[k] ?? '') !== (fields[k] ?? '')) changes.push({ key, company: r.company, role: r.role, field: k, old: oldFields[k] ?? '', new: fields[k] ?? '' });
      }
      tracker.run('UPDATE portal_applications SET status=?,fields=?,updated_at=? WHERE key=?', status, JSON.stringify(fields), t, key);
    }
    if (baseline) tracker.kvSet('portal_baseline_at', t);
    tracker.kvSet('portal_last_snapshot_at', t);
    for (const c of changes) tracker.run('INSERT INTO portal_changes(key,company,role,field,old,new,at,notified_at) VALUES (?,?,?,?,?,?,?,?)',
      c.key, c.company, c.role || null, c.field, c.old, c.new, t, t);
    const text = changes.map(c => `🔔 ${changeText(c)}`).join('\n');
    return { baseline, rows: seen.size, changes, text };
  });
}
export { ist };

// One portal snapshot (from `placement snapshot`) -> tracker. Returns crisp alert text for shortlist/test changes.
// First run is a silent baseline for tests; external-form nudges come from dueReminders().
export function portalSync(tracker, snap, t = tracker.now()) {
  const lines = [];
  const applied = recordPortalApplications(tracker, snap.applied || [], t);
  if (applied.text) lines.push(applied.text);
  let upserts = 0;
  for (const c of snap.companies || []) {
    if (!c?.company) continue;
    const existing = tracker.findOpportunity(c.company, c.role, { portal: true });
    const deadlineTs = c.deadline ? parseTime(c.deadline).ts : null;
    // Old closed listings are not interesting unless we already track them.
    if (!existing && (c.action === 'Closed' || c.action === 'Ineligible') && (!deadlineTs || deadlineTs < t - 86400)) continue;
    const statusFromPortal = c.action === 'Ineligible' ? 'not_eligible' : c.action === 'Closed' ? 'closed' : undefined;
    tracker.upsertOpportunity({
      company: c.company, role: c.role, deadline: c.deadline || undefined, deadline_source: 'portal', form_url: c.external_link || undefined,
      form_kind: c.external_link ? 'external' : 'portal', portal_state: c.action || undefined,
      status: statusFromPortal && (!existing || existing.status === 'open') ? statusFromPortal : undefined,
      notes: c.category ? `Category: ${c.category}` : undefined, source: 'portal:students-all-companies',
    });
    upserts++;
  }
  const eventsBaseline = !tracker.kvGet('portal_events_baseline_at');
  for (const e of snap.tests || []) {
    if (!e?.company || !e.start) continue;
    const r = tracker.upsertEvent({ company: e.company, kind: e.kind, start: e.start, end: e.end || undefined, venue: e.venue || undefined,
      mode: ['online', 'offline', 'hybrid'].includes(e.mode) ? e.mode : undefined, ext_id: e.schedule_id ? `portal:${e.schedule_id}` : undefined,
      source: `portal:students-my-test-ppt${e.schedule_id ? ':' + e.schedule_id : ''}` });
    if (eventsBaseline || r.start_ts < t) continue;
    const label = `${shortCompany(r.company)} ${eventLabel[r.kind] || r.kind}`.trim();
    if (r.created) lines.push(`🗓️ New: ${join(label, when(r.start_ts, t), r.venue || r.mode)}`);
    else if (r.moved_from_ist) lines.push(`🔁 ${label} moved → ${when(r.start_ts, t)}${r.venue ? ` · ${r.venue}` : ''}`);
  }
  if (eventsBaseline) tracker.kvSet('portal_events_baseline_at', t);
  // Full schedule (all companies): replace future rows with this snapshot so cancelled/moved bookings disappear.
  if (Array.isArray(snap.all_tests) && snap.all_tests.length) {
    for (const e of snap.all_tests) {
      if (!e?.schedule_id || !e.start) continue;
      const start = parseTime(e.start).ts, end = e.end ? parseTime(e.end).ts : null;
      tracker.run(`INSERT INTO schedule_all(ext_id,company,kind,mode,start_at,end_at,venue,seen_at) VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(ext_id) DO UPDATE SET company=excluded.company,kind=excluded.kind,mode=excluded.mode,start_at=excluded.start_at,
        end_at=excluded.end_at,venue=excluded.venue,seen_at=excluded.seen_at`, String(e.schedule_id), e.company, e.kind || 'other', e.mode || null, start, end, e.venue || null, t);
    }
    tracker.run('DELETE FROM schedule_all WHERE seen_at < ? AND start_at > ?', t, t);
  }
  recordListings(tracker, snap, t);
  tracker.kvSet('portal_sync_at', t);
  return { text: lines.join('\n'), applied_rows: applied.rows, changes: applied.changes.length, companies_upserted: upserts, tests: (snap.tests || []).length, baseline: applied.baseline };
}

// Crisp one-line-per-item renderings used by the MCP tools' `text` field (Hermes sends them as-is).
export function closingText(items, t) {
  const up = items.filter(i => i.at >= t), past = items.filter(i => i.at < t);
  const done = (i) => i.status === 'applied' || ['Applied', 'Update Remove'].includes(i.portal_state);
  const line = (i) => `• ${i.deadline_ist?.includes('date only') ? 'EOD' : clock(i.at)} ${i.short_id} ${join(oppTitle(i), shortCtc(i.ctc), shortLoc(i.location))}${i.form_kind === 'external' ? ' · external form' : ' · portal'}${done(i) ? ' · applied ✓' : ''}${conflictNote(i, t)}${i.form_kind === 'external' && !done(i) ? linkLines(i, i.at, t, '  ') : ''}`;
  const lines = up.map(line);
  if (past.length) lines.push(`(${past.length} already closed earlier today)`);
  return lines.join('\n') || 'Nothing closes today.';
}
export function formsText(items, t) {
  return items.map(o => `• ${o.short_id} ${join(oppTitle(o), shortCtc(o.ctc), shortLoc(o.location))} — ${o.deadline_ts ? `closes ${when(o.deadline_ts, t)}${conflictNote(o, t)}` : 'no deadline stated'}${linkLines(o, o.deadline_ts, t, '  ')}`).join('\n') || 'No pending external forms.';
}
export function eventsText(items, t) {
  return items.map(e => `• ${when(e.start_ts, t)} ${join(`${shortCompany(e.company)} ${eventLabel[e.kind] || e.kind}`.trim(), e.venue || e.mode)}`).join('\n') || 'Nothing found.';
}

// When did the WhatsApp group collector stop syncing? null = it is connected (or there is no archive to ask).
// Read-only look at the archive's status table (written by wa-bridge/src/placements.mjs every 30 s).
export function collectorDownSince(t, path = process.env.PLACEMENT_ARCHIVE_DB || '/home/user/tasks/wa-placements/data/placements.db') {
  if (!existsSync(path)) return null;
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const s = Object.fromEntries(db.prepare("SELECT key, value FROM status WHERE key IN ('connected','heartbeat_at','disconnected_at')").all().map(r => [r.key, JSON.parse(r.value)]));
    const beat = s.heartbeat_at ? Math.floor(s.heartbeat_at / 1000) : null;
    if (beat === null) return null;
    if (t - beat > 180) return beat;                                            // process is not running
    if (s.connected !== true && s.disconnected_at && t - s.disconnected_at / 1000 > 300) return Math.floor(s.disconnected_at / 1000);   // running, no WhatsApp link for 5+ min
    return null;
  } catch { return null; } finally { try { db?.close(); } catch {} }
}

// Bookkeeping behind the chat part of freshnessNote. `set_seq`: the agent (or the gate, for pure chatter) finished
// everything up to that archive seq. `pending`: the every-minute gate looked and that many messages await the agent.
export function noteExtractCheck(tracker, { set_seq, pending } = {}, t = tracker.now()) {
  if (set_seq !== undefined) { tracker.kvSet('extract_cursor', set_seq); tracker.kvSet('extract_checked_at', t); tracker.kvSet('extract_pending', null); }
  if (pending !== undefined) {
    tracker.kvSet('extract_checked_at', t);
    const was = tracker.kvGet('extract_pending');
    tracker.kvSet('extract_pending', pending > 0 ? { n: pending, since: was?.since ?? t } : null);
  }
}

// One short warning line when the data behind an answer can't be trusted ('' when everything is live). It names the
// actual fault: a quiet night with no new messages is NOT stale, a dead collector or a stuck extraction is.
export function freshnessNote(tracker, t = tracker.now()) {
  const notes = [];
  const age = (x) => { const m = Math.round((t - x) / 60); return m >= 120 ? `${Math.floor(m / 60)}h` : `${m} min`; };
  const portal = tracker.kvGet('portal_sync_at');
  if (!portal) notes.push('portal never synced'); else if (t - portal > 20 * 60) notes.push(`portal data ${age(portal)} old`);
  const down = collectorDownSince(t);
  if (down) notes.push(`WhatsApp groups not syncing since ${when(down, t)} — anything posted after that is missing`);
  const checked = tracker.kvGet('extract_checked_at') ?? tracker.kvGet('extract_last_run_at');
  const pending = tracker.kvGet('extract_pending');
  if (!checked) notes.push('group chats not read yet');
  else if (t - checked > 10 * 60) notes.push(`group-chat check stalled for ${age(checked)}`);
  else if (pending?.n && t - pending.since > 15 * 60) notes.push(`${pending.n} new group message${pending.n > 1 ? 's' : ''} from the last ${age(pending.since)} not read yet`);
  return notes.length ? `⚠️ ${notes.join('; ')}` : '';
}
