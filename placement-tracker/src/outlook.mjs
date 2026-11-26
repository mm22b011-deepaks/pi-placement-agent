// Shortlist outlook: for every company the user applied to on the portal, what the WhatsApp groups say about when the
// next shortlist/result comes out. Relative words ("by Monday", "tomorrow", "tonight", "next week") are resolved
// in code against the time each message was sent, so the answer never depends on the LLM doing date arithmetic.
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { canonicalCompanyKey, sameCompany } from './store.mjs';
import { ARCHIVE_DB } from './rooms.mjs';

const IST = 19800;
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
export const istDate = (ts) => new Date((ts + IST) * 1000).toISOString().slice(0, 10);
const istHour = (ts) => new Date((ts + IST) * 1000).getUTCHours();
const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const weekday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();
export const dayLabel = (date) => `${DAYS[weekday(date)].slice(0, 3).replace(/^./, c => c.toUpperCase())} ${Number(date.slice(8))} ${MONTHS[Number(date.slice(5, 7)) - 1].replace(/^./, c => c.toUpperCase())}`;

// The user's (or a message's) day words → a date. Between 00:00 and 05:00 people haven't slept yet: "today"/"tonight"
// is the night still going on (the previous date) and "tomorrow" is the coming daytime (the current date).
export function resolveDay(word, ts) {
  const w = String(word || '').trim().toLowerCase();
  if (/^\d{4}-\d{2}-\d{2}$/.test(w)) return w;
  const d = istDate(ts), late = istHour(ts) < 5;
  if (/^(today|tonight|eod|by eod|this evening)$/.test(w)) return late ? addDays(d, -1) : d;
  if (/^(tomorrow|tmrw|tmr|tom)$/.test(w)) return late ? d : addDays(d, 1);
  if (/^(day after( tomorrow)?)$/.test(w)) return late ? addDays(d, 1) : addDays(d, 2);
  const i = DAYS.findIndex(x => w.startsWith(x.slice(0, 3)));
  if (i >= 0) { const base = late ? addDays(d, -1) : d; let n = (i - weekday(base) + 7) % 7; if (n === 0) n = 0; return addDays(base, n); }
  return null;
}

const SL = /\b(shortlists?|shortlisted|shortlisting|sl'?s?|results?|selection list|interview list|final list)\b/i;
const QUESTION = /\?|^\s*((hi|hello|hey|guys|all|sir|bro)[,!. ]+)*(@\S+\s+)*(is|are|any|anyone|can|could|when|what|which|how|does|do|did|will|would|should|has|have|who|where|why|pls|please|plz|kindly)\b/i;
const RELEASED = /\b(sl|shortlists?|results?)\b[^.?!]{0,40}\b(is |are |has been |have been )?(out|released|updated|declared|announced|sent|on (the )?(portal|mail))\b|\b(results?|sl) (are|is) out\b|congratulations on being shortlisted/i;
const FUTURE = /\b(will|would|expect\w*|going to|tentativ\w*|should|might|may|hopefully|by (mon|tue|wed|thu|fri|sat|sun|tomorrow|tonight|eod|end))/i;
// Doubt about the claim itself ("I didn't say SL will be released tomorrow"), not about the coordinator's inbox.
const NEGATED = /\b(didn'?t say|did not say|not (sure|confirmed|necessarily)|can'?t (confirm|say)|no (confirmation|clarity)|nothing (which |that )?indicates)\b/i;
const NOT_YET = /\b((yet to|not|haven'?t|have not) (receive|received|get|got) (the |any )?(sl|shortlists?|list|results?|it)|(sl|shortlist|results?) (is |are )?not (out|received) yet)\b/i;
const VAGUE = /\b(next week|this week|soon|\d+\s*-\s*\d+ days|few days|within \d+ days|shortly|asap|by end of (the )?week|weekend)\b/i;
// Words that make a date about some other event (test/interview/PPT day), not the shortlist.
const EVENT = /\b(test|exam|interviews?|ppt|gd|rounds?|venue|slot|assessment|oa|postponed|rescheduled|reporting)\b/i;
// Dates mentioned close to a shortlist word (or anywhere in a short reply that is about the shortlist).
// The part of a message that talks about the shortlist: ±70 chars around each shortlist word (whole text for replies).
function slWindow(text, reply) {
  if (reply) return text;
  return [...text.matchAll(new RegExp(SL.source, 'gi'))].map(m => text.slice(Math.max(0, m.index - 70), m.index + m[0].length + 70)).join(' … ');
}
// Dates that belong to the shortlist: in a clause that is about the shortlist, where the shortlist word comes before
// any test/interview word ("SL will be out by Tuesday" yes; "the test will be on Tuesday — resume shortlist" no).
function slDates(text, ts, reply) {
  if (reply) return EVENT.test(text) ? [] : dateIn(text, ts);
  const out = [];
  for (const clause of text.split(/[.!;\n•]+|\s-\s|\*\s/)) {
    const sl = clause.search(new RegExp(SL.source, 'i'));
    if (sl < 0) continue;
    const ev = clause.search(new RegExp(EVENT.source, 'i'));
    if (ev >= 0 && ev < sl) continue;
    out.push(...dateIn(clause, ts));
  }
  return [...new Set(out)];
}
const DATE_RE = () => /\b(day after tomorrow|tomorrow|tmrw|tonight|today|by eod|eod|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b|\b(\d{1,2})(?:st|nd|rd|th)?\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b|\b(\d{1,2})[/.](\d{1,2})\b(?![/.]?\d*\s*days)/gi;
function dateIn(text, ts) {
  const s = text.toLowerCase();
  const out = [];
  let m;
  const re = DATE_RE();
  while ((m = re.exec(s))) {
    if (m[1]) out.push(resolveDay(m[1].replace(/^by /, ''), ts));
    else if (m[2]) { const y = istDate(ts).slice(0, 4); out.push(`${y}-${String(MONTHS.indexOf(m[3]) + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}`); }
    else if (Math.abs(Number(m[5]) - Number(istDate(ts).slice(5, 7))) <= 1 && Number(m[4]) >= 1 && Number(m[4]) <= 31) out.push(`${istDate(ts).slice(0, 4)}-${m[5].padStart(2, '0')}-${m[4].padStart(2, '0')}`);
  }
  return out.filter(Boolean);
}

// What the portal says is the next pending stage for a role.
function stage(fields) {
  const f = (k) => String(fields[k] || '-').trim();
  const order = [['Test SL', 'test shortlist'], ['GD SL', 'GD shortlist'], ['Interview SL', 'interview shortlist']];
  if (order.some(([k]) => /^no$/i.test(f(k)))) return { rejected: true, text: 'not shortlisted' };
  const done = order.filter(([k]) => /^(yes|wl)$/i.test(f(k)));
  if (!done.length) return { text: 'first shortlist pending' };
  const last = done.at(-1);
  return { text: `${last[0]}: ${f(last[0])} → next-round result pending`, after: last[1] };
}

const withArchive = (path, fn, fallback) => {
  if (!path || !existsSync(path)) return fallback;
  let db;
  try { db = new DatabaseSync(path, { readOnly: true, timeout: 5000 }); return fn(db); } catch { return fallback; } finally { try { db?.close(); } catch {} }
};

// -> { asked_day, companies: [{ company, roles, verdict, expected, said: [{ at, group, text, resolved }] }] }
export function shortlistOutlook(tracker, { day, company, days = 10 } = {}, t = tracker.now(), opts = {}) {
  const target = day ? resolveDay(day, t) : null;
  if (day && !target) throw new Error('day must be today, tomorrow, a weekday name or YYYY-MM-DD');
  const apps = tracker.all('SELECT company, role, fields, first_seen FROM portal_applications ORDER BY company, role');
  const byCompany = new Map();
  for (const a of apps) {
    let key = canonicalCompanyKey(a.company);
    key = [...byCompany.keys()].find(k => sameCompany(k, key) || k.startsWith(`${key} `) || key.startsWith(`${k} `)) || key;
    if (company && !sameCompany(key, canonicalCompanyKey(company)) && !a.company.toLowerCase().includes(String(company).toLowerCase())) continue;
    const st = stage(JSON.parse(a.fields || '{}'));
    const e = byCompany.get(key) || { company: a.company, key, roles: [] };
    e.roles.push({ role: a.role, stage: st.text, rejected: !!st.rejected });
    byCompany.set(key, e);
  }
  const changes = tracker.all("SELECT company, field, new, at FROM portal_changes WHERE field LIKE '%SL' AND new IN ('Yes','WL','No')");
  const since = t - days * 86400;
  const companies = withArchive(opts.archive || process.env.PLACEMENT_ARCHIVE_DB || ARCHIVE_DB, (db) => {
    const groups = db.prepare('SELECT jid, name FROM groups WHERE root_name IS NULL').all();
    const out = [];
    for (const e of byCompany.values()) {
      if (e.roles.every(r => r.rejected)) continue;
      const own = groups.filter(g => { const k = canonicalCompanyKey(g.name); return sameCompany(k, e.key) || k.split(' ').slice(0, e.key.split(' ').length).join(' ') === e.key; });
      const said = [];
      let lastAsk = 0, asks = 0;
      for (const g of own) {
        const rows = db.prepare("SELECT timestamp, text, sender, quoted_id, id FROM messages WHERE jid=? AND text != '' AND timestamp > ? ORDER BY timestamp").all(g.jid, since);
        let slQuestionAt = 0;
        const slQuestions = new Set();
        for (const m of rows) {
          const text = m.text.replace(/\s+/g, ' ').trim();
          const isQ = QUESTION.test(text);
          // "Any updates?" in a group whose open question is the shortlist asks about the shortlist too.
          const followUp = isQ && slQuestions.size && /^(\S+\s+)?(any|what about)?\s*(updates?|news|info)\b[^a-z]*(on (it|this|that))?\s*\??$/i.test(text.replace(/@\S+/g, '').trim());
          if (isQ && (SL.test(text) || followUp)) { slQuestionAt = m.timestamp; slQuestions.add(m.id); asks++; lastAsk = Math.max(lastAsk, m.timestamp); continue; }
          if (isQ || text.length < 8) continue;
          // A reply to a shortlist question is about the shortlist even if it doesn't say "SL": a quoted reply, or a
          // short message within 2 h of the question that isn't about a test/interview day.
          const reply = !SL.test(text) && ((m.quoted_id && slQuestions.has(m.quoted_id)) || (slQuestionAt && m.timestamp - slQuestionAt < 7200 && text.length < 200 && !EVENT.test(text)));
          if (!SL.test(text) && !reply) continue;
          const w = slWindow(text, reply);
          const future = FUTURE.test(w);
          const released = RELEASED.test(w) && !future && !NEGATED.test(w);
          const negated = NEGATED.test(w) && !released;
          const dates = released ? [] : slDates(text, m.timestamp, reply);
          const resolved = negated ? 'not confirmed (the message itself says it is not certain)'
            : released ? `released ${dayLabel(istDate(m.timestamp))}`
            : dates.length ? `expected ${dates.map(dayLabel).join(' / ')}`
            : VAGUE.test(w) ? `vague (${w.match(VAGUE)[0]})`
            : NOT_YET.test(w) ? 'coordinator has not received it yet, no date' : null;
          if (!resolved) continue;
          said.push({ at: m.timestamp, at_ist: `${dayLabel(istDate(m.timestamp))} ${new Date((m.timestamp + IST) * 1000).toISOString().slice(11, 16)}`, group: g.name, text: text.slice(0, 260), resolved, dates, released, negated });
        }
      }
      said.sort((a, b) => a.at - b.at);
      // A portal shortlist flip after the message means that announcement has happened since.
      const flips = changes.filter(c => sameCompany(canonicalCompanyKey(c.company), e.key));
      const latest = said.at(-1);
      let verdict = 'no word in WhatsApp', expected = null;
      if (latest) {
        const flippedAfter = flips.some(f => f.at > latest.at);
        if (latest.released) verdict = `released ${dayLabel(istDate(latest.at))}`;
        else if (flippedAfter) verdict = 'portal shortlist updated after the last WhatsApp update — check the portal';
        else if (latest.negated) verdict = 'not confirmed';
        else if (latest.dates.length) { expected = latest.dates.at(-1); verdict = expected < istDate(t) ? `was expected ${dayLabel(expected)} (overdue)` : `expected ${dayLabel(expected)}`; }
        else verdict = latest.resolved;
      }
      // "HR said by Monday" said before the role's current shortlist already showed up on the portal: likely that one.
      if (latest && !latest.released) {
        const appFirst = tracker.one('SELECT MIN(first_seen) f FROM portal_applications WHERE company=?', e.company)?.f;
        const yes = e.roles.some(r => /Yes|WL/.test(r.stage));
        if (yes && !flips.length && appFirst && appFirst < latest.at) e.note = 'portal already shows a shortlist and no change was recorded after this message: the date may refer to that shortlist (already out) — confirm with the group';
      }
      out.push({ company: e.company, groups: own.map(g => g.name), roles: e.roles.filter(r => !r.rejected), verdict, expected, note: e.note,
        unanswered_asks: lastAsk && (!latest || lastAsk > latest.at) ? asks : 0, said: said.slice(-3).map(({ at, dates, released, negated, ...s }) => s) });
    }
    return out;
  }, []);
  const rank = (c) => c.expected === target ? 0 : c.expected ? 1 : /released|portal/.test(c.verdict) ? 2 : c.said.length ? 3 : 4;
  companies.sort((a, b) => rank(a) - rank(b) || String(a.expected || '9').localeCompare(String(b.expected || '9')) || a.company.localeCompare(b.company));
  const res = { now_ist: `${dayLabel(istDate(t))} ${new Date((t + IST) * 1000).toISOString().slice(11, 16)}`, companies };
  if (target) {
    res.asked_day = `${dayLabel(target)} (${target})`;
    res.on_asked_day = companies.filter(c => c.expected === target).map(c => c.company);
    res.vague_or_possible = companies.filter(c => !c.expected && /vague|not confirmed/.test(c.verdict)).map(c => `${c.company}: ${c.verdict}`);
  }
  return res;
}

export function outlookText(r) {
  const lines = [];
  if (r.asked_day) lines.push(`📅 ${r.asked_day}${r.on_asked_day.length ? '' : ': no applied company has said its shortlist comes out that day'}`);
  for (const c of r.companies) {
    if (!c.said.length && !c.unanswered_asks) continue;
    const last = c.said.at(-1);
    lines.push(`• ${c.company} — ${c.verdict}${c.unanswered_asks ? ` · ${c.unanswered_asks} unanswered ask(s)` : ''}${last ? `\n  “${last.text.slice(0, 160)}” (${last.group}, ${last.at_ist})` : ''}${c.note ? `\n  ⚠️ ${c.note}` : ''}`);
  }
  const silent = r.companies.filter(c => !c.said.length && !c.unanswered_asks).map(c => c.company);
  if (silent.length) lines.push(`No shortlist talk: ${silent.join(', ')}`);
  return lines.join('\n');
}
