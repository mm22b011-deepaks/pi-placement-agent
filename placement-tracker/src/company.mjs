// Everything known about one company: "when are all navi exams", "navi status", "check the navi group".
// Sources: tracked events + the portal Full Schedule (all dates), tracked roles with portal state / your application,
// and the latest fact-like messages from that company's WhatsApp group(s) (read-only archive).
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { canonicalCompanyKey, companyKey, roleKey, ist, sameCompany } from './store.mjs';
import { clock, when, shortCompany, shortCtc } from './jobs.mjs';
import { listingFor, extraCredits } from './portal_details.mjs';
import { ARCHIVE_DB } from './rooms.mjs';

// First words too common to identify a company on their own ("capital one" needs both words).
export const GENERIC = new Set(['the', 'capital', 'india', 'indian', 'global', 'research', 'solutions', 'services', 'technologies', 'technology',
  'energy', 'labs', 'first', 'power', 'data', 'bank', 'group', 'ventures', 'systems', 'consulting', 'financial', 'partners', 'motors',
  'digital', 'future', 'futures', 'point', 'applied', 'national', 'general', 'united', 'new', 'american', 'international', 'smart', 'green',
  'blue', 'red', 'one', 'art', 'pocket', 'alpha', 'next', 'open', 'all', 'test', 'tests', 'exam', 'exams', 'today', 'tomorrow', 'form', 'forms',
  'free', 'full', 'room', 'schedule', 'deadline', 'placement', 'placements', 'interview', 'ppt', 'status', 'update', 'updates', 'company',
  'when', 'what', 'which', 'where', 'there', 'check', 'any', 'tell', 'show', 'give', 'about', 'details', 'info', 'role', 'roles', 'from', 'with',
  'fire', 'vision', 'monitor', 'solar', 'chennai', 'physics', 'urban', 'texas', 'allen', 'anand', 'swan', 'vantage', 'fulcrum', 'commotion', 'mock',
  'lat', 'sdc', 'its', 'national', 'quant', 'cloud', 'space', 'wealth', 'career', 'institute', 'engineers', 'planners', 'announcements']);

const withArchive = (path, fn, fallback) => {
  if (!path || !existsSync(path)) return fallback;
  let db;
  try { db = new DatabaseSync(path, { readOnly: true, timeout: 5000 }); return fn(db); } catch { return fallback; } finally { try { db?.close(); } catch {} }
};
const archivePath = (opts) => opts.archive || process.env.PLACEMENT_ARCHIVE_DB || ARCHIVE_DB;

// Known companies: tracker opportunities, events, the portal Full Schedule, and archive group names.
export function knownCompanies(tracker, opts = {}) {
  const names = new Map(); // key -> display name
  const add = (name, key = canonicalCompanyKey(name)) => { if (key && key.length >= 2 && !names.has(key)) names.set(key, name); };
  for (const r of tracker.all('SELECT company FROM opportunities UNION SELECT company FROM events UNION SELECT company FROM schedule_all')) add(r.company);
  withArchive(archivePath(opts), (db) => {
    for (const g of db.prepare('SELECT name FROM groups WHERE root_name IS NULL').all()) {
      const k = canonicalCompanyKey(g.name);
      if (k && k.split(' ').length <= 4) add(g.name.replace(/\s*\(.*$/, '').replace(/\b(placements?|queries|query|hiring|doubts|updates|group|official|drive|recruitment|iitm)\b.*$/i, '').trim() || g.name, k);
    }
  }, null);
  return names;
}

const words = (s) => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[’']s\b/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
// Terms that identify a company in free text: its full key ("applied materials") and, if distinctive, its first word ("navi").
const termsFor = (key) => {
  const w = key.split(' ');
  if (w.length === 1 && GENERIC.has(w[0])) return []; // "point", "fire": too common alone
  const t = new Set([key]);
  if (w[0].length >= 4 && !GENERIC.has(w[0])) t.add(w[0]);
  if (w.length > 1 && GENERIC.has(w[0])) t.add(w.slice(0, 2).join(' '));
  return [...t];
};

const lev = (a, b) => {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
};
// -> [{ key, name, term }] for companies named in the message, longest match first.
export function findCompanies(tracker, text, opts = {}) {
  const msg = ` ${words(text).join(' ')} `;
  const tokens = words(text);
  const hits = new Map();
  for (const [key, name] of knownCompanies(tracker, opts)) {
    for (const term of termsFor(key)) if (msg.includes(` ${term} `) && (!hits.has(key) || hits.get(key).term.length < term.length)) hits.set(key, { key, name, term });
  }
  // Typos ("amzon", "capitol one"), only when asked (context injection), never for the fast path.
  if (opts.fuzzy && !hits.size) {
    for (const [key, name] of knownCompanies(tracker, opts)) for (const term of termsFor(key)) {
      const n = term.split(' ').length, max = term.length >= 8 ? 2 : term.length >= 5 ? 1 : 0;
      if (!max) continue;
      for (let i = 0; i + n <= tokens.length; i++) {
        const gram = tokens.slice(i, i + n).join(' ');
        if (Math.abs(gram.length - term.length) <= max && !GENERIC.has(gram) && lev(gram, term) <= max && !hits.has(key)) hits.set(key, { key, name, term: gram });
      }
    }
  }
  // Aliases / acronyms typed by the user: "jpmc", "l&t", "gs".
  const known = knownCompanies(tracker, opts);
  for (let n = 1; n <= 3; n++) for (let i = 0; i + n <= tokens.length; i++) {
    const gram = tokens.slice(i, i + n).join(' ');
    const k = canonicalCompanyKey(gram);
    if (k !== companyKey(gram) && known.has(k) && !hits.has(k)) hits.set(k, { key: k, name: known.get(k), term: gram });
  }
  // Drop a hit whose term is part of a longer hit ("applied" inside "applied materials").
  const list = [...hits.values()].sort((a, b) => b.term.length - a.term.length);
  return list.filter((h, i) => !list.slice(0, i).some(o => o.term.includes(h.term) || sameCompany(o.key, h.key)))
    .sort((a, b) => msg.indexOf(` ${a.term} `) - msg.indexOf(` ${b.term} `)); // in the order the user named them
}

const KIND = { test: 'test', interview: 'interview', ppt: 'PPT', gd: 'GD', deadline: 'deadline', other: 'event' };
// Announcement-like: a date/time, or a word that carries a fact (venue/rooms alone are mostly chatter about rooms).
const FACT = /\b(venue|deadline|extended|extension|postponed|prepone[d]?|rescheduled|cancel(led)?|shortlist(ed)?|results? (are |is )?(out|declared|announced)|forms?\.gle|external (form|link)|registration|resume|ctc|lpa|stipend|duration|scheduled|reporting time|\d{1,2}([:.]\d{2})?\s*(am|pm)|\d{1,2}(st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}\b|tomorrow|today|tonight)\b/i;

const QUESTION = /\?|^\s*(@\S+\s+)?(is|are|any|anyone|can|could|when|what|which|how|does|do|did|will|would|should|has|have|who|where|why|pls|please|plz|kindly)\b/i;
// Latest informative messages about the company: its own group(s) first, then mentions in the root groups.
export function groupFacts(tracker, key, t, opts = {}) {
  const limit = opts.messages ?? 4;
  return withArchive(archivePath(opts), (db) => {
    const groups = db.prepare('SELECT jid, name, root_name FROM groups').all();
    const own = groups.filter(g => !g.root_name && (sameCompany(canonicalCompanyKey(g.name), key) || canonicalCompanyKey(g.name).split(' ').slice(0, key.split(' ').length).join(' ') === key));
    const term = termsFor(key).sort((a, b) => a.length - b.length)[0] || key;
    const re = new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+')}\\b`, 'i');
    const rows = [];
    for (const g of own) rows.push(...db.prepare("SELECT timestamp, text, jid FROM messages WHERE jid=? AND text != '' AND timestamp > ? ORDER BY timestamp DESC LIMIT 300").all(g.jid, t - 30 * 86400).map(m => ({ ...m, group: g.name, own: true })));
    for (const g of groups.filter(x => x.root_name)) rows.push(...db.prepare("SELECT timestamp, text, jid FROM messages WHERE jid=? AND text != '' AND timestamp > ? AND lower(text) LIKE ? ORDER BY timestamp DESC LIMIT 100").all(g.jid, t - 30 * 86400, `%${term.split(' ')[0]}%`).filter(m => re.test(m.text)).map(m => ({ ...m, group: g.name, own: false })));
    // Facts only: skip questions/requests, and messages in this group that are about a different company.
    const others = opts.otherTerms || [];
    const facts = rows.filter(m => {
      const s = m.text.trim();
      if (s.length < 20 || !FACT.test(s) || QUESTION.test(s)) return false;
      if (m.own && !re.test(s) && others.some(o => o.test(s))) return false;
      return true;
    });
    const seen = new Set();
    const out = facts.sort((a, b) => b.timestamp - a.timestamp).filter(m => { const k = m.text.slice(0, 80); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, limit);
    return { groups: own.map(g => g.name), messages: out, total_own: rows.filter(r => r.own).length };
  }, { groups: [], messages: [], total_own: 0 });
}

const span = (s, e) => e ? `${clock(s)}–${clock(e)}` : clock(s);
const roleState = (o, applied) => {
  if (o.status === 'filled') return 'form filled';
  if (o.status === 'skipped') return 'skipped';
  if (o.status === 'not_eligible' || o.portal_state === 'Ineligible') return 'not eligible';
  if (applied || o.portal_state === 'Applied' || o.portal_state === 'Update Remove' || o.status === 'applied') return 'applied';
  if (o.portal_state === 'Closed' || o.status === 'closed') return o.form_kind === 'external' ? 'closed (no record of you filling the form)' : 'closed (you did not register)';
  if (o.portal_state === 'Yet To Open') return 'yet to open';
  if (o.portal_state === 'Register') return 'not registered';
  return o.status;
};

// Crisp company card. `full` adds more chat messages (for the LLM context).
export function companyBrief(tracker, hit, t = tracker.now(), opts = {}) {
  const { key } = hit;
  const sameCo = (name) => sameCompany(canonicalCompanyKey(name), key);
  const oppRows = tracker.all('SELECT * FROM opportunities ORDER BY id').filter(o => sameCompany(o.company_key, key));
  const name = shortCompany(oppRows.find(o => o.company_key === key)?.company || oppRows[0]?.company || hit.name);
  // Events: tracked (chat + my schedule) and the portal Full Schedule, merged by ext_id / same start.
  const ev = [];
  // Cancelled/postponed slots of the last week (and any still ahead) stay on the card, marked, so "what about X" says
  // the test was called off instead of silently dropping it.
  for (const e of tracker.all("SELECT * FROM events WHERE status != 'cancelled' OR start_at > ?", t - 7 * 86400)) if (sameCompany(e.company_key, key) || sameCo(e.company))
    ev.push({ cancelled: e.status === 'cancelled', kind: e.kind, start: e.start_at, end: e.end_at, dateOnly: !!e.start_date_only, venue: e.venue, mode: e.mode, details: e.details, mine: String(e.ext_id || '').startsWith('portal:'), ext: e.ext_id });
  for (const r of tracker.all('SELECT * FROM schedule_all')) if (sameCo(r.company)) {
    const dup = ev.find(e => e.ext === `portal:${r.ext_id}` || (e.kind === r.kind && Math.abs(e.start - r.start_at) <= 1800));
    if (dup?.cancelled) continue;
    if (dup) { dup.venue ||= r.venue; dup.end ||= r.end_at; dup.mode ||= r.mode; continue; }
    ev.push({ kind: r.kind, start: r.start_at, end: r.end_at, venue: r.venue, mode: r.mode, mine: false });
  }
  const upcoming = ev.filter(e => !e.cancelled && (e.end || e.start + 3600) > t).sort((a, b) => a.start - b.start);
  const past = ev.filter(e => (e.cancelled || (e.end || e.start + 3600) <= t) && e.start > t - 14 * 86400).sort((a, b) => b.start - a.start).slice(0, 3);
  const evLine = (e, done) => `• ${e.dateOnly ? when(e.start, t).replace(/ \d{1,2}:\d{2} [AP]M$/, '') + ' (time TBA)' : `${when(e.start, t).replace(/ \d{1,2}:\d{2} [AP]M$/, '')} ${span(e.start, e.end)}`} ${KIND[e.kind] || e.kind}`
    + ` · ${e.venue ? e.venue : e.mode && e.mode !== 'online' ? `${e.mode}, venue TBA` : e.mode || 'venue TBA'}${e.mine ? ' ★' : ''}${e.cancelled ? ' ❌ CANCELLED / postponed' : done ? ' (done)' : ''}${e.details && e.details.length <= (e.cancelled ? 200 : 90) ? ` — ${e.details}` : ''}`;
  const lines = [`🏢 ${name}`];
  const evLines = [];
  if (upcoming.length) evLines.push(...upcoming.map(e => evLine(e)));
  else if (opts.focus !== 'roles') evLines.push('• No upcoming test/PPT/interview in the portal schedule or tracked chats');
  if (past.length) evLines.push(...past.map(e => evLine(e, true)));
  if (opts.focus !== 'roles') lines.push(...evLines);
  // Roles: your status per role, package, location, credits, close time. Portal-only listings (closed/ineligible ones
  // the tracker doesn't follow) are included so "what's X's package" works for any company on the portal.
  const applied = new Map(tracker.all('SELECT company, role, status, fields, credits FROM portal_applications').filter(a => sameCo(a.company)).map(a => [roleKey(a.role), a]));
  const listings = tracker.all('SELECT * FROM listings').filter(l => sameCompany(l.company_key, key) || sameCo(l.company));
  const used = new Set();
  const roles = oppRows.map(o => { const l = listingFor(tracker, o); if (l) used.add(l.profile_id); return { o, p: tracker.present(o), l }; });
  for (const l of listings) if (!used.has(l.profile_id)) roles.push({ o: null, p: null, l });
  const ACTION_STATE = { Register: 'not registered', 'Update Remove': 'applied', Applied: 'applied', Ineligible: 'not eligible', Closed: 'closed', 'Yet To Open': 'yet to open' };
  const detail = !!opts.full; // full = Hermes context (everything); otherwise a crisp WhatsApp card
  if (roles.length) {
    lines.push('Roles:');
    for (const { o, p, l } of roles.slice(0, 10)) {
      const a = applied.get(roleKey(o?.role ?? l?.role));
      const sl = a ? Object.entries(JSON.parse(a.fields || '{}')).filter(([, v]) => v && v !== '-').map(([k, v]) => `${k} ${v}`).join(', ') : '';
      const state = o ? roleState(o, !!a) : (a ? 'applied' : ACTION_STATE[l.action] || l.action || 'listed');
      const deadline = p?.deadline_ts ?? l?.deadline;
      const close = deadline && deadline > t && ['not registered', 'open', 'applied'].includes(state) ? ` · closes ${when(deadline, t)}` : '';
      const form = o && o.form_kind === 'external' && o.status === 'open' && p.deadline_ts > t ? ' · external form pending' : '';
      const ctc = l?.ctc_text || o?.ctc;
      const ctcShown = ctc ? (detail ? ctc : opts.focus === 'roles' ? ctc.split(' · ')[0] : shortCtc(ctc)) : 'CTC n/a';
      const loc = l?.location || o?.location;
      let credits = '';
      if (l?.credits != null && state !== 'not eligible' && !state.startsWith('closed')) {
        const extra = state === 'applied' ? null : extraCredits(tracker, o || { company_key: key }, l);
        credits = ` · ${l.credits} credits${extra != null && extra !== l.credits ? ` (${extra} extra now)` : ''}`;
      }
      const ref = p ? `${p.short_id} ` : '';
      lines.push(`• ${ref}${o?.role || l?.role || 'role n/a'} · ${ctcShown}${loc && (detail || loc.length <= 30) ? ` · ${loc}` : ''}${credits} — ${state}${sl ? ` (${sl})` : ''}${close}${form}`);
      if ((detail || opts.extras) && l?.details) {
        const f = JSON.parse(l.details).fields || {};
        const bits = [f['Are students required to sign a bond?'] ? `bond: ${f['Are students required to sign a bond?']}` : 'bond: not stated',
          f['Are the students required to undergo any medical tests?'] && !/^no$/i.test(f['Are the students required to undergo any medical tests?']) ? `medical test: ${f['Are the students required to undergo any medical tests?']}` : null,
          f['Test Requirements'] && !/^no test$/i.test(f['Test Requirements']) ? `test: ${f['Test Requirements']}` : null,
          f['Mode Of Interview'] ? `interview ${f['Mode Of Interview'].toLowerCase()}` : null,
          f['Type of Offer'] && f['Type of Offer'] !== 'Domestic' ? f['Type of Offer'] : null].filter(Boolean);
        if (bits.length) lines.push(`  ${bits.join(' · ').replace(/\s+/g, ' ').slice(0, 200)}`);
      }
    }
    if (roles.length > 10) lines.push(`(+${roles.length - 10} more roles)`);
  }
  const otherTerms = [...knownCompanies(tracker, opts).keys()].filter(k => k !== key).flatMap(termsFor).filter(x => x.length >= 4)
    .map(x => new RegExp(`\\b${x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+')}\\b`, 'i'));
  if (opts.focus === 'roles' && evLines.length) lines.push(upcoming.length ? 'Tests/PPTs:' : 'Past:', ...evLines);
  const g = groupFacts(tracker, key, t, { ...opts, messages: opts.full ? 8 : 3, otherTerms });
  if (g.messages.length) {
    lines.push(`From chat${g.groups.length ? ` (${g.groups[0].slice(0, 30)})` : ''}:`);
    for (const m of g.messages) {
      const txt = m.text.replace(/\s+/g, ' ').replace(/[*_~]/g, '').trim();
      lines.push(`• ${ist(m.timestamp).slice(5, 16).replace('-', '/')}${m.own ? '' : ` [${m.group.slice(0, 14)}]`} ${txt.length > (opts.full ? 300 : 140) ? txt.slice(0, opts.full ? 298 : 138) + '…' : txt}`);
    }
  } else if (!g.groups.length) lines.push('(No WhatsApp group for this company in the archive.)');
  if (upcoming.some(e => e.mine)) lines.push('★ = on your portal schedule');
  return lines.join('\n');
}
