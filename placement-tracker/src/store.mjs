// Placement tracker: structured opportunities, events, reminders and portal snapshots.
// One SQLite file, written by Hermes (via MCP tools) and by the cron scripts (via cli.mjs).
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_DB = fileURLToPath(new URL('../data/tracker.db', import.meta.url));
export const IST_OFFSET_S = 5.5 * 3600;
export const OPEN_STATUSES = ['open'];
export const STATUSES = ['open', 'applied', 'filled', 'skipped', 'closed', 'not_eligible'];
export const EVENT_KINDS = ['test', 'interview', 'ppt', 'gd', 'deadline', 'other'];

// ---- normalization -------------------------------------------------------------------------------------------
const COMPANY_NOISE = new Set(['pvt', 'private', 'ltd', 'limited', 'llp', 'inc', 'india', 'co', 'company', 'corp', 'corporation',
  'placement', 'placements', 'hiring', 'full', 'time', 'fth', 'fte', 'queries', 'query', 'doubts', 'and', 'group', 'updates', 'update',
  'recruitment', 'iitm', 'iitm26', 'the', 'official', 'drive', '2026', '2027', '26', '27', 'ug', 'pg']);
const words = (s) => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
export function companyKey(name) {
  const w = words(name).filter(x => !COMPANY_NOISE.has(x) && !/^\d{2}(\d{2})?$/.test(x));
  return w.join(' ') || words(name).join(' ');
}
const ROLE_ALIASES = [[/\bsde\b|\bsoftware (development|developer|dev) engineer\b|\bsoftware engineer\b/g, 'software engineer'],
  [/\bpm\b|\bproduct manager\b/g, 'product manager'], [/\bapm\b|\bassociate product manager\b/g, 'associate product manager'],
  [/\bda\b|\bdata analyst\b/g, 'data analyst'], [/\bds\b|\bdata scientist\b/g, 'data scientist'], [/\bmt\b|\bmanagement trainee\b/g, 'management trainee'],
  [/\bget\b|\bgraduate engineer trainee\b/g, 'graduate engineer trainee'], [/\bpget\b/g, 'postgraduate engineer trainee'],
  [/\bbdm\b|\bbusiness development manager\b/g, 'business development manager']];
// "l and t" / "lt" -> "lt"; "larsen and toubro" -> "lt" (initials). Used only to match acronyms to full names.
const acronymOf = (key) => { const w = key.split(' ').filter(x => x && x !== 'and'); return w.length ? w.map(x => x[0]).join('') : ''; };
const isAcronym = (key) => { const w = key.split(' ').filter(x => x && x !== 'and'); return (w.length > 1 && w.every(x => x.length === 1)) || (w.length === 1 && w[0].length <= 4 && /^[a-z]+$/.test(w[0])); };
const acronymLetters = (key) => key.split(' ').filter(x => x && x !== 'and').join('');
const ALIAS_SOURCE = { JPMC: 'JP Morgan Chase', 'JP Morgan': 'JP Morgan Chase', JPMorgan: 'JP Morgan Chase', 'J.P. Morgan': 'JP Morgan Chase',
  MS: 'Morgan Stanley', GS: 'Goldman Sachs', TCS: 'Tata Consultancy Services', 'L&T': 'Larsen and Toubro', LnT: 'Larsen and Toubro', 'L & T': 'Larsen and Toubro',
  BCG: 'Boston Consulting Group', PW: 'Physics Wallah', 'Deloitte USI': 'Deloitte Consulting India', 'Deloitte US India': 'Deloitte Consulting India', 'P&G': 'Procter and Gamble', 'P & G': 'Procter and Gamble', HUL: 'Hindustan Unilever', 'D E Shaw': 'DE Shaw', 'D. E. Shaw': 'DE Shaw' };
let COMPANY_ALIASES;
export function canonicalCompanyKey(name) {
  COMPANY_ALIASES ??= Object.fromEntries(Object.entries(ALIAS_SOURCE).map(([a, full]) => [companyKey(a), companyKey(full)]));
  const k = companyKey(name);
  return COMPANY_ALIASES[k] || k;
}
const PLACEHOLDER = /^(unknown|n\/?a|na|none|null|tbd|tba|company|various|multiple|-+)$/i;
// Words that describe the form, not the job: never a role ("Stripe · External Form" must merge into Stripe's real role).
const NOT_A_ROLE = /^(the\s+)?(external|google|registration|application|apply|resume|cv|submission|gform|g-form|form|link|portal|interest|expression of interest|eoi|jd)(\s+(form|link|submission|registration|deadline))*$/i;
// Not recruiters: the placement office itself, the institute, student bodies.
const NOT_RECRUITER = /\b(placement|internship)s?\s*(&|and)?\s*(internship\s*)?(cell|team|office|committee|coordinators?)\b|^(iit\s*madras|iitm|iit\s*m|cdc|career development cent(re|er))$/i;
// First words too common for a loose company match ("capital one" vs "capital float").
const LOOSE_STOP = new Set(['the', 'capital', 'india', 'indian', 'global', 'first', 'national', 'united', 'american', 'international',
  'general', 'future', 'applied', 'smart', 'digital', 'data', 'tata', 'bank', 'new', 'open', 'next', 'alpha', 'green', 'blue', 'royal']);
// One key is a word-prefix of the other, or they share their first two words.
const leadShare = (a, b) => {
  const x = a.split(' '), y = b.split(' ');
  const n = Math.min(x.length, y.length);
  let i = 0; while (i < n && x[i] === y[i]) i++;
  return i === n || i >= 2;
};
// Same company under two spellings (keys from canonicalCompanyKey): equal, or loose leading-word match.
export function sameCompany(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const f = a.split(' ')[0];
  return f === b.split(' ')[0] && f.length >= 4 && !LOOSE_STOP.has(f) && leadShare(a, b);
}
export function roleKey(role) {
  let s = words(role).join(' ');
  for (const [re, v] of ROLE_ALIASES) s = s.replace(re, v);
  return words(s).filter(x => !['role', 'profile', 'position', 'intern', 'fte', 'full', 'time'].includes(x)).join(' ');
}

// ---- time ----------------------------------------------------------------------------------------------------
// Accepts Unix seconds, 'YYYY-MM-DD HH:MM[:SS]' (IST unless an offset/Z is given), 'YYYY-MM-DDTHH:MM+05:30', or a bare
// 'YYYY-MM-DD' (date only: treated as 23:59 IST and flagged).
export function parseTime(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v)) return { ts: Math.floor(v > 1e12 ? v / 1000 : v), dateOnly: false };
  const s = String(v).trim();
  if (/^\d{9,13}$/.test(s)) return parseTime(Number(s));
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) return { ts: Date.UTC(+m[1], +m[2] - 1, +m[3], 23, 59) / 1000 - IST_OFFSET_S, dateOnly: true };
  m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(s);
  if (!m) throw new Error(`Unrecognized time "${s}"; use YYYY-MM-DD HH:MM (IST)`);
  const [, y, mo, d, h, mi, sec = '0', tz] = m;
  let offset = IST_OFFSET_S;
  if (tz) offset = tz.toUpperCase() === 'Z' ? 0 : (tz[0] === '-' ? -1 : 1) * (Number(tz.slice(1, 3)) * 3600 + Number(tz.slice(-2)) * 60);
  const ts = Date.UTC(+y, +mo - 1, +d, +h, +mi, +sec) / 1000 - offset;
  if (!Number.isFinite(ts)) throw new Error(`Invalid time "${s}"`);
  return { ts, dateOnly: false };
}
export function ist(ts) {
  if (ts === null || ts === undefined) return null;
  return new Date((ts + IST_OFFSET_S) * 1000).toISOString().replace('T', ' ').slice(0, 16);
}
export function dayRange(date, nowS = Math.floor(Date.now() / 1000)) {
  const rel = { yesterday: -1, today: 0, tomorrow: 1 }[date ?? 'today'];
  let y, mo, d;
  if (rel !== undefined) {
    const t = new Date((nowS + IST_OFFSET_S + rel * 86400) * 1000);
    [y, mo, d] = [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()];
  } else {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (!m) throw new Error('date must be today, tomorrow, yesterday or YYYY-MM-DD');
    [y, mo, d] = m.slice(1).map(Number);
  }
  const start = Date.UTC(y, mo - 1, d) / 1000 - IST_OFFSET_S;
  return [start, start + 86399];
}

// ---- store ---------------------------------------------------------------------------------------------------
// true when `next` says less than `prev` about the same place ("CRC" vs "CRC 101, 102"; "offline" vs "RMN 105").
export function vaguerVenue(next, prev) {
  if (!next || !prev) return false;
  const rooms = (v) => (String(v).match(/\d{2,4}/g) || []).length + (/\bfull\b/i.test(v) ? 50 : 0);
  const blds = (v) => new Set((String(v).toUpperCase().match(/[A-Z]{2,6}/g) || []).filter(b => !['TO', 'AND', 'FULL', 'ROOM', 'ROOMS', 'VENUE', 'HALL'].includes(b)));
  if (/^\s*(offline|in[- ]?person|on campus|campus|iitm|iit madras)\s*$/i.test(next)) return true;
  if (rooms(next) > 0 || rooms(prev) === 0) return false;
  const a = blds(next), b = blds(prev);
  return [...a].every(x => b.has(x));
}

export function openTracker(path = DEFAULT_DB, { now = () => Math.floor(Date.now() / 1000) } = {}) {
  mkdirSync(dirname(resolve(path)), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path, { timeout: 15000 }); // wait for other writers (cron, MCP, CLI) instead of failing
  chmodSync(path, 0o600);
  db.exec(`
    PRAGMA busy_timeout=15000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS opportunities (
      id INTEGER PRIMARY KEY, company TEXT NOT NULL, company_key TEXT NOT NULL, role TEXT, role_key TEXT NOT NULL DEFAULT '',
      ctc TEXT, location TEXT, eligibility TEXT, reg_deadline INTEGER, deadline_date_only INTEGER NOT NULL DEFAULT 0,
      form_url TEXT, form_kind TEXT NOT NULL DEFAULT 'unknown', status TEXT NOT NULL DEFAULT 'open', notes TEXT,
      sources TEXT NOT NULL DEFAULT '[]', first_seen INTEGER NOT NULL, updated_at INTEGER NOT NULL, acked_at INTEGER,
      UNIQUE(company_key, role_key)
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY, opportunity_id INTEGER REFERENCES opportunities(id) ON DELETE SET NULL,
      company TEXT NOT NULL, company_key TEXT NOT NULL, role TEXT, kind TEXT NOT NULL, start_at INTEGER NOT NULL, end_at INTEGER,
      start_date_only INTEGER NOT NULL DEFAULT 0, venue TEXT, mode TEXT, details TEXT, status TEXT NOT NULL DEFAULT 'scheduled',
      sources TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL, UNIQUE(company_key, kind, start_at)
    );
    CREATE INDEX IF NOT EXISTS events_start ON events(start_at);
    CREATE TABLE IF NOT EXISTS reminders (
      target_type TEXT NOT NULL, target_id INTEGER NOT NULL, kind TEXT NOT NULL, sent_at INTEGER NOT NULL,
      PRIMARY KEY(target_type, target_id, kind)
    );
    CREATE TABLE IF NOT EXISTS portal_applications (
      key TEXT PRIMARY KEY, company TEXT NOT NULL, role TEXT, status TEXT, fields TEXT NOT NULL DEFAULT '{}',
      first_seen INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS portal_changes (
      id INTEGER PRIMARY KEY, key TEXT NOT NULL, company TEXT NOT NULL, role TEXT, field TEXT NOT NULL,
      old TEXT, new TEXT, at INTEGER NOT NULL, notified_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    -- Every company's tests/PPTs from the portal's Full Schedule (room occupancy; not the user's own events).
    CREATE TABLE IF NOT EXISTS schedule_all (
      ext_id TEXT PRIMARY KEY, company TEXT NOT NULL, kind TEXT NOT NULL, mode TEXT, start_at INTEGER NOT NULL,
      end_at INTEGER, venue TEXT, seen_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS schedule_all_start ON schedule_all(start_at);
    -- Every All Companies listing (one row per profile), incl. closed/ineligible ones, with the profile popup details
    -- (CTC per program, location, eligibility, bond, test info) once fetched.
    CREATE TABLE IF NOT EXISTS listings (
      profile_id TEXT PRIMARY KEY, company TEXT NOT NULL, company_key TEXT NOT NULL, role TEXT, credits INTEGER, category TEXT,
      deadline INTEGER, action TEXT, registered_count INTEGER, external_link TEXT, details TEXT, ctc_lpa REAL, ctc_text TEXT,
      location TEXT, seen_at INTEGER NOT NULL, details_at INTEGER
    );
  `);
  // Schema migrations: one process at a time (cron jobs, MCP server and CLI can open the DB simultaneously), each step
  // re-checked inside the write lock so a concurrent opener never applies it twice.
  const cols = (t) => new Set(db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name));
  const MIGRATIONS = [
    ['opportunities', 'portal_state', 'ALTER TABLE opportunities ADD COLUMN portal_state TEXT'],
    ['opportunities', 'portal_form_url', `ALTER TABLE opportunities ADD COLUMN portal_form_url TEXT;
      UPDATE opportunities SET portal_form_url=form_url, form_url=NULL WHERE sources NOT LIKE '%"wa:%' AND form_url IS NOT NULL;`],
    // Deadlines are kept per source; reg_deadline becomes the derived effective value (see refreshDeadlines).
    ['opportunities', 'portal_deadline', `ALTER TABLE opportunities ADD COLUMN portal_deadline INTEGER;
      ALTER TABLE opportunities ADD COLUMN chat_deadline INTEGER;
      ALTER TABLE opportunities ADD COLUMN chat_deadline_date_only INTEGER NOT NULL DEFAULT 0;
      UPDATE opportunities SET chat_deadline=reg_deadline, chat_deadline_date_only=deadline_date_only WHERE sources LIKE '%"wa:%';
      UPDATE opportunities SET portal_deadline=reg_deadline WHERE sources LIKE '%"portal:%' AND sources NOT LIKE '%"wa:%';`],
    ['events', 'ext_id', 'ALTER TABLE events ADD COLUMN ext_id TEXT'],
    ['portal_applications', 'credits', 'ALTER TABLE portal_applications ADD COLUMN credits INTEGER'],
    ['opportunities', 'profile_id', 'ALTER TABLE opportunities ADD COLUMN profile_id TEXT'],
    // Who set an event's time: 'chat' (WhatsApp, wins) or 'portal'. Chat-only events count as chat-timed.
    ['events', 'time_source', `ALTER TABLE events ADD COLUMN time_source TEXT;
      UPDATE events SET time_source='chat' WHERE (ext_id IS NULL OR ext_id NOT LIKE 'portal:%') AND start_date_only=0;`],
  ];
  if (MIGRATIONS.some(([t, c]) => !cols(t).has(c))) {
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const [t, c, sql] of MIGRATIONS) if (!cols(t).has(c)) db.exec(sql);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS events_ext ON events(ext_id) WHERE ext_id IS NOT NULL');
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const run = (sql, ...a) => db.prepare(sql).run(...a);
  const tx = (fn) => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
  const mergeSources = (old, add) => JSON.stringify([...new Set([...JSON.parse(old || '[]'), ...[add].flat().filter(Boolean)])].slice(-20));

  // Finds the opportunity a (company, role) refers to, tolerating role spelling and a missing role on either side.
  // portal=true (a portal listing): portal roles are canonical and distinct ("BDM" vs "BDM UAE", "SDE" vs "SDE R and D"),
  // so loose role matching only considers rows not already backed by a different portal listing.
  function findOpportunity(company, role, { portal = false } = {}) {
    if (portal) {
      const rk0 = roleKey(role);
      const cands = all('SELECT * FROM opportunities').filter(r => sameCompany(r.company_key, canonicalCompanyKey(company)));
      const exact = cands.find(r => r.role_key === rk0);
      if (exact) return exact;
      const loose = findOpportunity(company, role);
      return loose && !String(loose.sources).includes('"portal:') ? loose : null;
    }
    const ck = canonicalCompanyKey(company), rk = roleKey(role);
    let rows = all('SELECT * FROM opportunities WHERE company_key=?', ck);
    if (!rows.length) {
      // Acronym <-> full name ("L&T" vs "Larsen and Toubro"), only when it identifies a single company.
      const keys = all('SELECT DISTINCT company_key FROM opportunities').map(r => r.company_key);
      const hits = keys.filter(k => (isAcronym(ck) && !isAcronym(k) && acronymOf(k) === acronymLetters(ck)) || (isAcronym(k) && !isAcronym(ck) && acronymOf(ck) === acronymLetters(k)));
      if (hits.length === 1) rows = all('SELECT * FROM opportunities WHERE company_key=?', hits[0]);
    }
    if (!rows.length) {
      // Same company written differently: "NoBroker" vs "NoBroker Technologies Solutions", "Accordion" vs "Accordion
      // (formerly Merilytics)", "Baring Private Equity Partners" vs "Baring Private Equity India Investment Managers".
      // Candidates share the leading word(s) (first word distinctive). One candidate company -> use its roles below;
      // several (Deloitte Consulting / Deloitte Touche…) -> only an exact role match decides.
      const first = ck.split(' ')[0];
      if (!first || first.length < 4 || LOOSE_STOP.has(first)) return null;
      const keys = all("SELECT DISTINCT company_key FROM opportunities WHERE company_key = ? OR company_key LIKE ?", first, first + ' %').map(r => r.company_key)
        .filter(k => leadShare(k, ck));
      if (keys.length === 1) rows = all('SELECT * FROM opportunities WHERE company_key=?', keys[0]);
      else if (keys.length > 1 && rk) {
        const exact = all(`SELECT * FROM opportunities WHERE role_key=? AND company_key IN (${keys.map(() => '?').join(',')})`, rk, ...keys);
        return exact.length === 1 ? exact[0] : null;
      } else return null;
      if (!rk) return rows.length === 1 ? rows[0] : null;
    }
    const exact = rows.find(r => r.role_key === rk);
    if (exact) return exact;
    if (rk) {
      const contains = rows.filter(r => r.role_key && (r.role_key.includes(rk) || rk.includes(r.role_key)));
      if (contains.length === 1) return contains[0];
      // Same role worded differently ("Strategy & Business Ops" vs "Strategy and Business Operations"): token overlap.
      const tok = (k) => new Set(k.split(' ').map(w => w.replace(/(ations|ation|ops)$/, 'op')).filter(w => w.length > 1));
      const a = tok(rk);
      const scored = rows.filter(r => r.role_key).map(r => { const b = tok(r.role_key); const inter = [...a].filter(x => b.has(x)).length; return { r, j: inter / (a.size + b.size - inter || 1) }; })
        .sort((x, y) => y.j - x.j);
      if (scored[0] && scored[0].j >= 0.6 && (!scored[1] || scored[1].j < scored[0].j - 0.15)) return scored[0].r;
      const blank = rows.filter(r => !r.role_key);
      if (blank.length === 1 && !contains.length) return blank[0];
      return null;
    }
    return rows.length === 1 ? rows[0] : rows.find(r => !r.role_key) || null;
  }

  function upsertOpportunity(o) {
    if (!o.company || !String(o.company).trim() || PLACEHOLDER.test(String(o.company).trim())) throw new Error('company is required (a real name; skip the item if unknown)');
    if (NOT_RECRUITER.test(String(o.company).trim())) throw new Error('Not a recruiting company (placement cell / institute); skip it');
    if (o.role && (PLACEHOLDER.test(String(o.role).trim()) || NOT_A_ROLE.test(String(o.role).trim()))) o = { ...o, role: undefined };
    if (o.status && !STATUSES.includes(o.status)) throw new Error('Invalid status');
    if (o.form_kind && !['portal', 'external', 'unknown'].includes(o.form_kind)) throw new Error('Invalid form_kind');
    let deadline = parseTime(o.deadline);
    const fromPortal = o.deadline_source === 'portal';
    return tx(() => {
      const t = now(), existing = findOpportunity(o.company, o.role, { portal: o.deadline_source === 'portal' && String(o.source || '').startsWith('portal:') });
      if (!existing && !o.role) {
        // No role given and the company already has several: refuse rather than create a role-less duplicate.
        const roles = all('SELECT id, role FROM opportunities WHERE company_key=? AND role IS NOT NULL', canonicalCompanyKey(o.company));
        if (roles.length > 1) throw new Error(`${o.company} has several roles (${roles.map(r => `E${r.id} ${r.role}`).join('; ')}): pass role, or call once per role the message applies to`);
      }
      if (!existing) {
        const r = run(`INSERT INTO opportunities(company,company_key,role,role_key,ctc,location,eligibility,reg_deadline,deadline_date_only,
          form_url,form_kind,status,notes,sources,first_seen,updated_at,portal_state,portal_deadline,chat_deadline,chat_deadline_date_only,portal_form_url)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        String(o.company).trim(), canonicalCompanyKey(o.company), o.role || null, roleKey(o.role), o.ctc || null, o.location || null, o.eligibility || null,
        deadline?.ts ?? null, deadline?.dateOnly ? 1 : 0, fromPortal ? null : o.form_url || null, o.form_kind || 'unknown', o.status || 'open', o.notes || null,
        mergeSources('[]', o.source), t, t, o.portal_state || null,
        fromPortal ? deadline?.ts ?? null : null, fromPortal ? null : deadline?.ts ?? null, !fromPortal && deadline?.dateOnly ? 1 : 0,
        fromPortal ? o.form_url || null : null);
        const id = Number(r.lastInsertRowid);
        refreshDeadlines(t, id);
        return { created: true, ...getOpportunity(id) };
      }
      const e = existing;
      // fill_only (relook of OLD messages): only fill what is empty — never change a stated value, status or deadline,
      // because an old message may be outdated (extended deadline, corrected CTC).
      if (o.fill_only) {
        o = { ...o };
        for (const k of ['ctc', 'location', 'eligibility', 'form_url']) if (e[k]) delete o[k];
        delete o.status; delete o.portal_state;
        if (e.chat_deadline || e.portal_deadline || e.reg_deadline) deadline = null;
      }
      // A precise time beats a date-only one for the same day (either source); otherwise a newly stated deadline replaces
      // that source's previous one (extension). The other source's value is kept, and conflicts are shown.
      const sameDayExact = (ts) => ts && deadline && deadline.dateOnly && ist(deadline.ts).slice(0, 10) === ist(ts).slice(0, 10);
      const keepDeadline = deadline && (sameDayExact(fromPortal ? null : e.chat_deadline && !e.chat_deadline_date_only ? e.chat_deadline : null) || sameDayExact(e.portal_deadline));
      const formKind = e.form_kind === 'external' || o.form_kind === 'external' ? 'external' : (o.form_kind && o.form_kind !== 'unknown' ? o.form_kind : e.form_kind);
      // Only explicit user decisions (via mark) or the portal saying "applied" may change a closed-out status.
      const status = o.status && (e.status === 'open' || o.status !== 'open') ? o.status : e.status;
      run(`UPDATE opportunities SET role=COALESCE(role,?), role_key=CASE WHEN role_key='' THEN ? ELSE role_key END, ctc=COALESCE(?,ctc),
        location=COALESCE(?,location), eligibility=COALESCE(?,eligibility), form_url=COALESCE(?,form_url),
        form_kind=?, status=?, notes=CASE WHEN ? IS NULL THEN notes WHEN notes IS NULL THEN ? WHEN instr(notes, ?)>0 THEN notes ELSE notes || char(10) || ? END,
        sources=?, updated_at=?, portal_state=COALESCE(?,portal_state) WHERE id=?`,
      o.role || null, roleKey(o.role), o.ctc || null, o.location || null, o.eligibility || null,
      fromPortal ? null : o.form_url || null, formKind, status, o.notes || null, o.notes || null, o.notes || null, o.notes || null, mergeSources(e.sources, o.source), t, o.portal_state || null, e.id);
      if (fromPortal && o.form_url) run('UPDATE opportunities SET portal_form_url=? WHERE id=?', o.form_url, e.id);
      if (deadline && !keepDeadline) {
        if (fromPortal) run('UPDATE opportunities SET portal_deadline=? WHERE id=?', deadline.ts, e.id);
        else run('UPDATE opportunities SET chat_deadline=?, chat_deadline_date_only=? WHERE id=?', deadline.ts, deadline.dateOnly ? 1 : 0, e.id);
      }
      refreshDeadlines(t, e.id);
      return { created: false, merged_into: shortId(e.id), ...getOpportunity(e.id) };
    });
  }

  // Effective deadline = the earliest one still in the future (never remind late); if both passed, the latest.
  function refreshDeadlines(t = now(), id = null) {
    const where = id === null ? '' : ' AND id=' + Number(id);
    run(`UPDATE opportunities SET reg_deadline = CASE
        WHEN portal_deadline IS NULL THEN chat_deadline
        WHEN chat_deadline IS NULL THEN portal_deadline
        WHEN portal_deadline > ? AND chat_deadline > ? THEN MIN(portal_deadline, chat_deadline)
        WHEN portal_deadline > ? THEN portal_deadline
        WHEN chat_deadline > ? THEN chat_deadline
        ELSE MAX(portal_deadline, chat_deadline) END
      WHERE (portal_deadline IS NOT NULL OR chat_deadline IS NOT NULL)${where}`, t, t, t, t);
    run(`UPDATE opportunities SET deadline_date_only = CASE WHEN chat_deadline IS NOT NULL AND reg_deadline = chat_deadline
        AND (portal_deadline IS NULL OR portal_deadline != chat_deadline) THEN chat_deadline_date_only ELSE 0 END
      WHERE (portal_deadline IS NOT NULL OR chat_deadline IS NOT NULL)${where}`);
  }
  refreshDeadlines();

  const shortId = (id) => `E${id}`;
  function present(o) {
    if (!o) return null;
    return { short_id: shortId(o.id), company: o.company, role: o.role, ctc: o.ctc, location: o.location, eligibility: o.eligibility,
      deadline_ist: o.reg_deadline ? ist(o.reg_deadline) + (o.deadline_date_only ? ' (date only)' : '') : null, deadline_ts: o.reg_deadline,
      // The other source disagrees by more than an hour: shown to the user, never silently dropped.
      deadline_conflict: (() => {
        if (o.portal_deadline == null || o.chat_deadline == null || Math.abs(o.portal_deadline - o.chat_deadline) <= 3600) return undefined;
        const other = o.reg_deadline === o.portal_deadline ? { source: 'chat', ts: o.chat_deadline, date_only: !!o.chat_deadline_date_only } : { source: 'portal', ts: o.portal_deadline, date_only: false };
        return { ...other, ist: ist(other.ts) };
      })(),
      // Chat-announced link first (usually the newer one); the portal's link too when it differs.
      form_url: o.form_url || o.portal_form_url, form_url_portal: o.form_url && o.portal_form_url && o.form_url !== o.portal_form_url ? o.portal_form_url : undefined,
      form_kind: o.form_kind, status: o.status, portal_state: o.portal_state, notes: o.notes, sources: JSON.parse(o.sources), acked_at: o.acked_at };
  }
  const getOpportunity = (id) => present(one('SELECT * FROM opportunities WHERE id=?', id));

  function resolveRef(ref) {
    const s = String(ref || '').trim();
    const m = /^E(\d+)$/i.exec(s);
    if (m) { const r = one('SELECT * FROM opportunities WHERE id=?', Number(m[1])); if (r) return r; throw new Error(`No item ${s}`); }
    const [company, role] = s.split(/\s+[-–·|]\s+/);
    const r = findOpportunity(company, role);
    if (!r) {
      const rows = all('SELECT * FROM opportunities WHERE company_key=?', canonicalCompanyKey(company));
      if (rows.length > 1) throw new Error(`Ambiguous: ${rows.map(x => `${shortId(x.id)} ${x.company} ${x.role || ''}`.trim()).join('; ')}`);
      throw new Error(`No opportunity matches "${s}"`);
    }
    return r;
  }
  function mark({ ref, status, note }) {
    if (!STATUSES.includes(status)) throw new Error(`status must be one of ${STATUSES.join(', ')}`);
    const o = resolveRef(ref);
    run(`UPDATE opportunities SET status=?, acked_at=?, updated_at=?, notes=CASE WHEN ? IS NULL THEN notes WHEN notes IS NULL THEN ? ELSE notes || char(10) || ? END WHERE id=?`,
      status, status === 'open' ? null : now(), now(), note || null, note || null, note || null, o.id);
    return getOpportunity(o.id);
  }

  function upsertEvent(ev) {
    if (!ev.company || PLACEHOLDER.test(String(ev.company).trim())) throw new Error('company is required (a real name; skip the item if unknown)');
    if (NOT_RECRUITER.test(String(ev.company).trim())) throw new Error('Not a recruiting company (placement cell / institute); skip it');
    const kind = EVENT_KINDS.includes(ev.kind) ? ev.kind : 'other';
    let start = parseTime(ev.start);
    if (!start) throw new Error('start is required');
    let end = parseTime(ev.end);
    const opp = findOpportunity(ev.company, ev.role);
    let ck = opp?.company_key || canonicalCompanyKey(ev.company);
    if (!opp) {
      // "Alchemy cleanTech GEP" (a group name) -> the existing "alchemy cleantech" so duplicates are caught below.
      const keys = [...new Set(all('SELECT company_key FROM opportunities UNION SELECT company_key FROM events').map(r => r.company_key))]
        .filter(k => k !== ck && sameCompany(k, ck));
      if (keys.length === 1) ck = keys[0];
    }
    return tx(() => {
      const t = now();
      // Same company+kind within 30 min of an existing event is the same event (time corrections, duplicate posts).
      const byExt = ev.ext_id ? one('SELECT * FROM events WHERE ext_id=?', String(ev.ext_id)) : null;
      const near = byExt || one('SELECT * FROM events WHERE company_key=? AND kind=? AND ABS(start_at-?)<=1800 ORDER BY ABS(start_at-?) LIMIT 1', ck, kind, start.ts, start.ts)
        || (ev.replaces_start ? one('SELECT * FROM events WHERE company_key=? AND kind=? AND start_at=?', ck, kind, parseTime(ev.replaces_start)?.ts) : null);
      if (near && ev.fill_only) {
        // Relook of OLD messages: the existing record is newer knowledge. Keep its time and status; only fill empty fields.
        ev = { ...ev, status: null, venue: near.venue ? null : ev.venue, mode: near.mode ? null : ev.mode, details: near.details ? null : ev.details };
        start = { ts: near.start_at, dateOnly: !!near.start_date_only };
        end = near.end_at ? { ts: near.end_at } : null;
      }
      if (!near && ev.fill_only && ev.status === 'cancelled') return { created: false, skipped: 'fill_only never cancels (old message)' };
      if (near) {
        // WhatsApp beats the portal (user's rule, 23 Nov: "ignore placement portal timings and date if a date is present
        // on WhatsApp"). Once a chat message set the time, portal syncs never move it back (that also stops chat/portal
        // flip-flops re-arming reminder calls); the portal's time is kept as a note.
        const fromChat = String(ev.source || '').startsWith('wa:');
        if (!fromChat && String(ev.source || '').startsWith('portal') && near.time_source === 'chat' && !ev.fill_only) {
          const note = `portal says ${ist(start.ts).slice(5, 16)}`;
          if (near.start_at !== start.ts) ev = { ...ev, details: (near.details || '').includes(note) ? null : `${near.details ? `${near.details} ` : ''}(${note})` };
          start = { ts: near.start_at, dateOnly: !!near.start_date_only };
          end = near.end_at ? { ts: near.end_at } : end;
        }
        if (fromChat && !ev.fill_only && !start.dateOnly) run("UPDATE events SET time_source='chat' WHERE id=?", near.id);
        // Never replace a specific venue with a vaguer one of the same building(s): the portal often says just "CRC"
        // while the chat names the rooms ("CRC 101 102 103 201-205").
        const venue = vaguerVenue(ev.venue, near.venue) ? null : ev.venue;
        run(`UPDATE events SET start_at=?, end_at=COALESCE(?,end_at), start_date_only=?, venue=COALESCE(?,venue), mode=COALESCE(?,mode),
          details=COALESCE(?,details), status=COALESCE(?,status), role=COALESCE(role,?), opportunity_id=COALESCE(opportunity_id,?), sources=?, updated_at=? WHERE id=?`,
        start.ts, end?.ts ?? null, start.dateOnly ? 1 : 0, venue || null, ev.mode || null, ev.details || null, ev.status || null, ev.role || null,
        opp?.id ?? null, mergeSources(near.sources, ev.source), t, near.id);
        if (ev.ext_id && !near.ext_id) run('UPDATE events SET ext_id=? WHERE id=?', String(ev.ext_id), near.id);
        const moved = near.start_at !== start.ts;
        if (moved) run("DELETE FROM reminders WHERE target_type='event' AND target_id=?", near.id);
        return { created: false, moved_from_ist: moved ? ist(near.start_at) : undefined, ...presentEvent(one('SELECT * FROM events WHERE id=?', near.id)) };
      }
      // "No test today, postponed" recorded with a different (or no) time than the slot it cancels: cancel the scheduled
      // slot(s) of this company+kind on that IST day instead of adding a phantom row beside a still-"scheduled" test.
      if (ev.status === 'cancelled') {
        const day0 = Math.floor((start.ts + IST_OFFSET_S) / 86400) * 86400 - IST_OFFSET_S;
        const hit = all("SELECT * FROM events WHERE company_key=? AND kind=? AND status='scheduled' AND start_at >= ? AND start_at < ? AND (role IS NULL OR ? IS NULL OR role=?)",
          ck, kind, day0, day0 + 86400, ev.role || null, ev.role || null);
        if (hit.length) {
          for (const h of hit) {
            run("UPDATE events SET status='cancelled', details=TRIM(COALESCE(details,'') || ' [' || ? || ']'), sources=?, updated_at=? WHERE id=?",
              ev.details || 'cancelled', mergeSources(h.sources, ev.source), t, h.id);
            run("DELETE FROM reminders WHERE target_type='event' AND target_id=?", h.id);
          }
          return { created: false, cancelled_ist: hit.map(h => ist(h.start_at)), ...presentEvent(one('SELECT * FROM events WHERE id=?', hit[0].id)) };
        }
      }
      const r = run(`INSERT INTO events(opportunity_id,company,company_key,role,kind,start_at,end_at,start_date_only,venue,mode,details,status,sources,updated_at,ext_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, opp?.id ?? null, opp?.company || String(ev.company).trim(), ck, ev.role || opp?.role || null, kind,
      start.ts, end?.ts ?? null, start.dateOnly ? 1 : 0, ev.venue || null, ev.mode || null, ev.details || null, ev.status || 'scheduled', mergeSources('[]', ev.source), t, ev.ext_id ? String(ev.ext_id) : null);
      const id = Number(r.lastInsertRowid);
      const fromChatNew = String(ev.source || '').startsWith('wa:');
      run('UPDATE events SET time_source=? WHERE id=?', fromChatNew && !start.dateOnly ? 'chat' : 'portal', id);
      // WhatsApp gives a different date/time than the portal for this company's test: the portal slot is superseded,
      // not kept as a second exam (it would ring and hold calls). Only when exactly ONE portal-only slot of the same
      // company+kind is within 3 days and nothing on WhatsApp ever confirmed it. Marked, never deleted.
      let superseded;
      if (fromChatNew && !ev.fill_only && !start.dateOnly && (ev.status || 'scheduled') === 'scheduled') {
        const cands = all(`SELECT * FROM events WHERE company_key=? AND kind=? AND status='scheduled' AND id != ? AND ABS(start_at-?) <= 3*86400
          AND ext_id LIKE 'portal:%' AND COALESCE(time_source,'portal') != 'chat' AND sources NOT LIKE '%"wa:%'`, ck, kind, id, start.ts);
        if (cands.length === 1) {
          superseded = cands[0];
          run("UPDATE events SET status='cancelled', details=TRIM(COALESCE(details,'') || ' [superseded by WhatsApp: ' || ? || ']'), updated_at=? WHERE id=?", ist(start.ts), t, superseded.id);
          run("DELETE FROM reminders WHERE target_type='event' AND target_id=?", superseded.id);
        }
      }
      // "Test rescheduled from Nov 8 to Nov 15" recorded as a new event without replaces_start: retire the old slot so it is
      // not shown (or called for) any more. Only when exactly one other scheduled slot of this company+kind exists.
      let replaced;
      if (/\b(re-?schedul|postpon|prepon|moved|shifted|changed to|new (date|time|slot))/i.test(`${ev.details || ''} ${ev.note || ''}`) && (ev.status || 'scheduled') === 'scheduled') {
        const others = all("SELECT * FROM events WHERE company_key=? AND kind=? AND status='scheduled' AND id != ? AND ABS(start_at-?) <= 21*86400 AND (role IS NULL OR ? IS NULL OR role=?)",
          ck, kind, id, start.ts, ev.role || null, ev.role || null);
        if (others.length === 1) {
          replaced = others[0];
          run("UPDATE events SET status='cancelled', details=TRIM(COALESCE(details,'') || ' [moved to ' || ? || ']'), updated_at=? WHERE id=?", ist(start.ts), t, replaced.id);
          run("DELETE FROM reminders WHERE target_type='event' AND target_id=?", replaced.id);
        }
      }
      return { created: true, replaced_ist: replaced ? ist(replaced.start_at) : undefined, superseded_portal_ist: superseded ? ist(superseded.start_at) : undefined, ...presentEvent(one('SELECT * FROM events WHERE id=?', id)) };
    });
  }
  const presentEvent = (e) => e && ({ event_id: `T${e.id}`, company: e.company, role: e.role, kind: e.kind,
    start_ist: ist(e.start_at) + (e.start_date_only ? ' (time unknown)' : ''), end_ist: ist(e.end_at), start_ts: e.start_at,
    venue: e.venue, mode: e.mode, details: e.details, status: e.status, sources: JSON.parse(e.sources) });

  // Everything on the user's plate in [from, to]: events and registration deadlines, soonest first.
  function schedule({ from, to, includeClosed = false }) {
    const events = all(`SELECT * FROM events WHERE start_at BETWEEN ? AND ? AND status != 'cancelled' ORDER BY start_at`, from, to)
      .map(e => ({ at: e.start_at, type: e.kind, ...presentEvent(e) }));
    const deadlines = all(`SELECT * FROM opportunities WHERE reg_deadline BETWEEN ? AND ? ${includeClosed ? '' : "AND status IN ('open','applied') AND COALESCE(portal_state,'') NOT IN ('Ineligible','Closed')"} ORDER BY reg_deadline`, from, to)
      .map(o => ({ at: o.reg_deadline, type: 'registration_closes', ...present(o) }));
    return [...events, ...deadlines].sort((a, b) => a.at - b.at || String(a.company).localeCompare(b.company));
  }

  // Folds a duplicate into the surviving row (sources, missing fields, events, reminders), then deletes it.
  function merge(fromRef, intoRef) {
    const from = resolveRef(fromRef), into = resolveRef(intoRef);
    if (from.id === into.id) throw new Error('Same item');
    return tx(() => {
      run(`UPDATE opportunities SET sources=?, ctc=COALESCE(ctc,?), location=COALESCE(location,?), eligibility=COALESCE(eligibility,?),
        form_url=COALESCE(form_url,?), portal_form_url=COALESCE(portal_form_url,?), portal_deadline=COALESCE(portal_deadline,?), chat_deadline=COALESCE(chat_deadline,?), form_kind=CASE WHEN form_kind='external' OR ?='external' THEN 'external' ELSE form_kind END,
        status=CASE WHEN status='open' THEN ? ELSE status END, updated_at=? WHERE id=?`,
      mergeSources(into.sources, JSON.parse(from.sources)), from.ctc, from.location, from.eligibility, from.form_url, from.portal_form_url, from.portal_deadline, from.chat_deadline, from.form_kind, from.status, now(), into.id);
      refreshDeadlines(now(), into.id);
      run('UPDATE events SET opportunity_id=? WHERE opportunity_id=?', into.id, from.id);
      run("INSERT OR IGNORE INTO reminders(target_type,target_id,kind,sent_at) SELECT 'opp',?,kind,sent_at FROM reminders WHERE target_type='opp' AND target_id=?", into.id, from.id);
      run("DELETE FROM reminders WHERE target_type='opp' AND target_id=?", from.id);
      run('DELETE FROM opportunities WHERE id=?', from.id);
      return getOpportunity(into.id);
    });
  }

  return {
    db, tx, now, upsertOpportunity, merge, refreshDeadlines, upsertEvent, mark, findOpportunity, resolveRef, getOpportunity, present, presentEvent, schedule, shortId,
    opportunities({ query, status, limit = 50 } = {}) {
      const where = [], args = [];
      if (status) { where.push('status=?'); args.push(status); }
      if (query) { where.push("(instr(lower(company),lower(?))>0 OR instr(lower(COALESCE(role,'')),lower(?))>0 OR instr(lower(COALESCE(location,'')),lower(?))>0)"); args.push(query, query, query); }
      return all(`SELECT * FROM opportunities ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY reg_deadline IS NULL, reg_deadline, updated_at DESC LIMIT ?`, ...args, limit).map(present);
    },
    eventsAt({ venue, from, to }) {
      return all(`SELECT * FROM events WHERE instr(lower(COALESCE(venue,'')),lower(?))>0 AND start_at BETWEEN ? AND ? AND status!='cancelled' ORDER BY start_at`, venue, from, to).map(presentEvent);
    },
    pendingForms(t = now()) {
      return all(`SELECT * FROM opportunities WHERE form_kind='external' AND status='open' AND (reg_deadline IS NULL OR reg_deadline > ?)
        AND COALESCE(portal_state,'') NOT IN ('Ineligible','Closed','Yet To Open')
        ORDER BY reg_deadline IS NULL, reg_deadline`, t).map(present);
    },
    reminderSent: (type, id, kind) => !!one('SELECT 1 FROM reminders WHERE target_type=? AND target_id=? AND kind=?', type, id, kind),
    markReminder: (type, id, kind, t = now()) => run('INSERT OR IGNORE INTO reminders(target_type,target_id,kind,sent_at) VALUES (?,?,?,?)', type, id, kind, t),
    kvGet: (k) => { const r = one('SELECT value FROM kv WHERE key=?', k); return r ? JSON.parse(r.value) : null; },
    kvSet: (k, v) => run('INSERT OR REPLACE INTO kv(key,value) VALUES (?,?)', k, JSON.stringify(v)),
    all, one, run,
    close: () => db.close(),
  };
}
