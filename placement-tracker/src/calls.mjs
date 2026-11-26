// Phone-call exam reminders through Twilio: 2 h, 1 h and 30 min before each of the user's own tests/interviews/GDs.
// Secrets (TWILIO_*, PHONE_NUM) are read from ~/.env at run time, kept in memory only, and never printed or logged.
import { readFileSync, appendFileSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { sameCompany, canonicalCompanyKey } from './store.mjs';
import { clock, shortCompany, changeText } from './jobs.mjs';
import * as OB from './outbox.mjs';   // scheduled WhatsApp messages to others (circular import is safe: used only at call time)

export const CALL_STAGES = [7200, 3600, 1800];           // seconds before start
const EXAM_KINDS = ['test', 'interview', 'gd'];
const MAX_ATTEMPTS = 3;                                    // per stage: first call + 2 redials when not answered
const REDIAL_AFTER = 150;                                  // seconds between attempts
const UNANSWERED = new Set(['busy', 'no-answer', 'failed', 'canceled']);
const LOG = new URL('../data/calls.log', import.meta.url);

const stageName = (s) => `call-${s / 60}m`;
const kindWord = { test: 'test', interview: 'interview', gd: 'group discussion' };

// Mask anything that could be a phone number or an account id before it reaches a log or a message.
export const scrub = (s) => String(s ?? '').replace(/AC[0-9a-f]{32}/gi, 'AC***').replace(/\+?\d[\d\s()-]{6,}\d/g, '***').slice(0, 300);

export function log(line) {
  try { appendFileSync(process.env.PLACEMENT_CALLS_LOG || LOG, `${new Date().toISOString()} ${scrub(line)}\n`, { mode: 0o600 }); } catch { /* logging never blocks a call */ }
}

export function ensureCallTables(tracker) {
  tracker.db.exec(`CREATE TABLE IF NOT EXISTS calls (
    id INTEGER PRIMARY KEY, sid TEXT, event_ids TEXT NOT NULL, stage INTEGER NOT NULL, attempt INTEGER NOT NULL,
    placed_at INTEGER NOT NULL, status TEXT NOT NULL, error TEXT, checked_at INTEGER, superseded INTEGER NOT NULL DEFAULT 0)`);
  tracker.db.exec(`CREATE TABLE IF NOT EXISTS custom_calls (
    id INTEGER PRIMARY KEY, due_at INTEGER NOT NULL, message TEXT NOT NULL, created_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', attempt INTEGER NOT NULL DEFAULT 0, sid TEXT, placed_at INTEGER, error TEXT)`);
  const cols = tracker.all('PRAGMA table_info(custom_calls)').map(c => c.name);
  if (!cols.includes('to_number')) tracker.db.exec('ALTER TABLE custom_calls ADD COLUMN to_number TEXT');
  // channel: 'call' (phone), 'wa' (WhatsApp text reminder), 'both'. wa_sent: the text part went out.
  // Wake-up series: "wake me at 6, call every 5 min until I say I'm up". Rings even during an exam hold.
  tracker.db.exec(`CREATE TABLE IF NOT EXISTS wake_series (
    id INTEGER PRIMARY KEY, start_at INTEGER NOT NULL, every_s INTEGER NOT NULL, until_at INTEGER NOT NULL, message TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, origin TEXT, calls INTEGER NOT NULL DEFAULT 0,
    last_call_at INTEGER NOT NULL DEFAULT 0, stopped_at INTEGER, stop_reason TEXT)`);
  // Why each call exists, so "why did you call me at 7:07?" has an exact answer.
  if (!cols.includes('origin')) { try { tracker.db.exec('ALTER TABLE custom_calls ADD COLUMN origin TEXT'); } catch (e) { if (!/duplicate column/i.test(e.message)) throw e; } }
  if (!cols.includes('wa_mirrored')) { try { tracker.db.exec('ALTER TABLE custom_calls ADD COLUMN wa_mirrored INTEGER NOT NULL DEFAULT 0'); } catch (e) { if (!/duplicate column/i.test(e.message)) throw e; } }
  if (!cols.includes('channel')) { try { tracker.db.exec("ALTER TABLE custom_calls ADD COLUMN channel TEXT NOT NULL DEFAULT 'call'"); tracker.db.exec('ALTER TABLE custom_calls ADD COLUMN wa_sent INTEGER NOT NULL DEFAULT 0'); } catch (e) { if (!/duplicate column/i.test(e.message)) throw e; } }
}

// ---- ad-hoc calls: "call me at <time> and say <message>" (queued by Hermes via `cli.mjs call-me`) ----
const IST = 19800, STALE_AFTER = 6 * 3600, STALE_OTHER = 15 * 60;   // a call to someone else (wake-up) is useless when late   // a call that could not ring within 6 h of its time is reported as missed
export function parseWhen(input, now) {
  const s = String(input || '').trim();
  let m = /^\+?\s*(\d+(?:\.\d+)?)\s*(m|min|mins|minutes?|h|hr|hrs|hours?)$/i.exec(s);
  if (m) return now + Math.round(Number(m[1]) * (/^h/i.test(m[2]) ? 3600 : 60));
  m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/.exec(s);          // IST wall clock
  if (m) { const ts = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 1000 - IST; if (+m[4] < 24 && +m[5] < 60) return ts; }
  const nat = parseTimeExpr(s.replace(/\bIST\b/gi, '').replace(/^(on|at)\s+(?=today|tomorrow|tonight)/i, '').replace(/\s+/g, ' ').trim(), now);   // "tomorrow at 7am", "at 11pm", "in 2 hours", "now"
  if (nat != null) return nat;
  m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2})[:.](\d{2})(?::\d{2})?\s*(am|pm)?(?:\s*IST|\+05:?30)?$/i.exec(s);                                   // sloppy ISO: seconds, am/pm, zone
  if (m) { const h = m[6] ? (+m[4] % 12) + (/pm/i.test(m[6]) ? 12 : 0) : +m[4]; if (h < 24 && +m[5] < 60) return Date.UTC(+m[1], +m[2] - 1, +m[3], h, +m[5]) / 1000 - IST; }
  throw new Error(`could not understand the time "${s.slice(0, 40)}". Use "+30m", "+2h", "now", "tomorrow at 7am", "at 11pm" or "YYYY-MM-DD HH:MM" (IST). It is now ${new Date((now + IST) * 1000).toISOString().slice(0, 16).replace('T', ' ')} IST.`);
}
export function addCustomCall(tracker, when, message, now = tracker.now(), to = null, channel = 'call', origin = 'you asked for it (call_me / remind_me)') {
  if (!['call', 'wa', 'both'].includes(channel)) throw new Error('channel must be call, wa or both');
  if (to && channel !== 'call') throw new Error('WhatsApp reminders only go to your own chat');
  ensureCallTables(tracker);
  const dest = to ? e164(to, '91') : null;
  if (to && !dest) throw new Error('that is not a valid phone number');
  const due = parseWhen(when, now), text = spoken(message).slice(0, 300);
  if (!text) throw new Error('message is empty');
  if (due < now - 60) throw new Error('that time is in the past');
  if (due > now + 90 * 86400) throw new Error('more than 90 days ahead; refusing');
  // Runaway guard (a confused or prompt-injected agent must not be able to mass-dial).
  if (tracker.one("SELECT COUNT(*) n FROM custom_calls WHERE status IN ('pending','ringing')").n >= 20) throw new Error('20 calls are already queued; cancel some first');
  if (dest && tracker.one('SELECT COUNT(*) n FROM custom_calls WHERE to_number IS NOT NULL AND created_at > ?', now - 86400).n >= 6) throw new Error('limit of 6 calls to other numbers per day reached');
  // The same request sent twice (a retry, a repeated message) is one call, not two.
  const same = tracker.one("SELECT id, due_at FROM custom_calls WHERE status='pending' AND message=? AND COALESCE(to_number,'')=? AND channel=? AND ABS(due_at-?)<=90", text, dest || '', channel, due);
  if (same) return { id: same.id, due: same.due_at, message: text, channel, existing: true };
  const r = tracker.run('INSERT INTO custom_calls(due_at, message, created_at, to_number, channel, origin) VALUES (?,?,?,?,?,?)', due, text, now, dest, channel, origin);
  const id = Number(r?.lastInsertRowid ?? tracker.one('SELECT MAX(id) id FROM custom_calls').id);
  log(`custom ${channel === 'wa' ? 'reminder' : 'call'} ${id}${dest ? ' (other number)' : ''} queued for ${new Date((due + IST) * 1000).toISOString().slice(0, 16).replace('T', ' ')} IST`);
  return { id, due, message: text, channel };
}
export function listCustomCalls(tracker) {
  ensureCallTables(tracker);
  return tracker.all("SELECT * FROM custom_calls WHERE status IN ('pending','ringing') OR created_at > ? ORDER BY due_at", tracker.now() - 86400);
}
export function cancelCustomCall(tracker, id) {
  ensureCallTables(tracker);
  const r = tracker.one('SELECT status FROM custom_calls WHERE id=?', id);
  if (!r) throw new Error('unknown call id');
  if (!['pending', 'ringing'].includes(r.status)) throw new Error(`call is already ${r.status}`);
  tracker.run("UPDATE custom_calls SET status='cancelled' WHERE id=?", id);
  log(`custom call ${id} cancelled`);
}
const customScript = (msg) => `<Response><Say>Reminder. ${msg}</Say><Pause length="1"/><Say>Again. ${msg}</Say></Response>`;


// Is this event the user's own? Portal "my tests" rows, or any company the user applied/registered/filled a form for.
// Overrides: kv call_force:<event id> / call_mute:<event id>.
// Calls the user never wants (kv muted_companies, JSON list). An entry is a company name (mute everything) or
// {company, fields: ['Test SL'], kinds: ['test']} (mute only those shortlist fields / exam kinds).
// Example: never ring for a company's Test SL or tests, but still call for its interview / GD shortlist →
// [{"company":"Example Co","fields":["Test SL"],"kinds":["test"]}].
export function mutedCompany(tracker, company, { field = null, kind = null } = {}) {
  let list = [];
  try { list = JSON.parse(tracker.kvGet('muted_companies') || '[]'); } catch {}
  const key = canonicalCompanyKey(String(company || ''));
  const norm = (x) => String(x || '').toLowerCase().replace(/[^a-z]/g, '');
  return list.some(m => {
    const name = typeof m === 'string' ? m : m.company;
    const k = canonicalCompanyKey(name || '');
    if (!k || !(sameCompany(k, key) || key.includes(k))) return false;
    if (typeof m === 'string') return true;
    if (field != null) return (m.fields || []).some(f => norm(f) === norm(field));
    if (kind != null) return (m.kinds || []).some(f => norm(f) === norm(kind));
    return false;
  });
}
export function isMine(tracker, e, ctx = mineContext(tracker)) {
  if (tracker.kvGet(`call_mute:${e.id}`)) return false;
  if (mutedCompany(tracker, e.company, { kind: e.kind || '' })) return false;
  if (tracker.kvGet(`call_force:${e.id}`)) return true;
  if (String(e.ext_id || '').startsWith('portal:')) return true;
  return ctx.companies.some(k => sameCompany(k, e.company_key));
}
export function mineContext(tracker) {
  const keys = new Set();
  for (const o of tracker.all("SELECT company_key FROM opportunities WHERE status IN ('applied','filled') OR acked_at IS NOT NULL OR lower(COALESCE(portal_state,'')) IN ('applied','update remove')")) keys.add(o.company_key);
  for (const p of tracker.all('SELECT key FROM portal_applications')) keys.add(String(p.key).split('|')[0]);
  return { companies: [...keys].filter(Boolean) };
}

export function myExams(tracker, from, to) {
  const ctx = mineContext(tracker);
  return tracker.all(`SELECT * FROM events WHERE status='scheduled' AND start_date_only=0 AND kind IN (${EXAM_KINDS.map(() => '?').join(',')})
    AND start_at > ? AND start_at <= ? ORDER BY start_at`, ...EXAM_KINDS, from, to).filter(e => isMine(tracker, e, ctx));
}

// While the user is writing an exam there is strictly no call. Blocked window per own exam: 15 min before the start
// (settling in) until 5 min after the end; unknown end = 3 h. A stage that falls in a window waits until the window ends
// and is dropped if the next stage (or the exam itself) comes first.
export const BLOCK_BEFORE = 900, BLOCK_AFTER = 300, DEFAULT_LEN = 3 * 3600;
export const examWindow = (e) => [e.start_at - BLOCK_BEFORE, (e.end_at > e.start_at ? e.end_at : e.start_at + DEFAULT_LEN) + BLOCK_AFTER];
export function examInProgress(tracker, t, exams = myExams(tracker, t - 12 * 3600, t + BLOCK_BEFORE)) {
  return exams.find(e => { const [a, b] = examWindow(e); return t >= a && t < b; }) || null;
}
// When would the call for stage s of exam e actually ring (null = dropped)?
export function effectiveCallTime(e, s, exams) {
  let at = e.start_at - s;
  const next = Math.min(e.start_at, ...CALL_STAGES.filter(x => x < s).map(x => e.start_at - x));
  for (let moved = true; moved;) {
    moved = false;
    for (const o of exams) { const [a, b] = examWindow(o); if (o.id !== e.id && at >= a && at < b) { at = b; moved = true; } }
  }
  return at < next ? at : null;
}

// Which exams need a call right now, and at which stage (the latest stage already reached; earlier ones are skipped).
export function dueCalls(tracker, t = tracker.now()) {
  const due = [];
  for (const e of myExams(tracker, t, t + CALL_STAGES[0])) {
    const stage = Math.min(...CALL_STAGES.filter(s => t >= e.start_at - s));
    if (!Number.isFinite(stage) || tracker.reminderSent('event', e.id, stageName(stage))) continue;
    // Anti-flap: an exam whose time was edited back and forth (chat vs portal) re-arms its stages; never ring again for
    // the same exam within 15 min of its last reminder call (real stages are ≥ 30 min apart; redials are separate).
    const rang = tracker.all("SELECT event_ids FROM calls WHERE attempt=1 AND sid IS NOT NULL AND status != 'http-error' AND placed_at > ?", t - 900);
    if (rang.some(r => JSON.parse(r.event_ids).includes(e.id))) continue;
    due.push({ event: e, stage });
  }
  return due;
}

// Upcoming calls (for "calls" status / dry runs), with stages moved or dropped because of another exam.
export function callPlan(tracker, t = tracker.now(), horizon = 3 * 86400) {
  const exams = myExams(tracker, t - 12 * 3600, t + horizon + CALL_STAGES[0]);
  return exams.filter(e => e.start_at > t && e.start_at <= t + horizon).map(e => ({
    id: e.id, company: shortCompany(e.company), kind: e.kind, start: e.start_at,
    calls: CALL_STAGES.map(s => ({ at: e.start_at - s, effective: effectiveCallTime(e, s, exams), stage: s / 60, done: !!tracker.reminderSent('event', e.id, stageName(s)) })),
  }));
}

const spoken = (s) => String(s || '').replace(/\bCRC\b/g, 'C R C').replace(/\bCLT\b/g, 'C L T').replace(/\bED(?=\s?\d)/g, 'E D ')
  .replace(/\bGD\b/g, 'group discussion').replace(/[&<>"']/g, ' ').replace(/\s+/g, ' ').trim();
function relWords(sec) {
  const m = Math.max(1, Math.round(sec / 60));
  if (m < 60) return `${m} minutes`;
  const h = Math.floor(m / 60), r = m % 60;
  return `${h} hour${h > 1 ? 's' : ''}${r >= 5 ? ` ${r} minutes` : ''}`;
}
// One call can cover several exams (same run). Spoken twice. callText = the same words, written (for WhatsApp).
export function callScript(events, t, later = []) {
  const text = spoken(callText(events, t, later));
  return `<Response><Say>${text}</Say><Pause length="1"/><Say>Again. ${text}</Say><Pause length="1"/><Say>Good luck.</Say></Response>`;
}
export function callText(events, t, later = []) {
  const parts = events.map(e => {
    const venue = e.venue && !/^tbd$/i.test(e.venue) ? `, venue ${e.venue}` : e.mode === 'online' ? ', online' : '';
    return `${shortCompany(e.company)} ${kindWord[e.kind] || 'exam'} at ${clock(e.start_at)}, in ${relWords(e.start_at - t)}${venue}.`;
  });
  const ids = new Set(events.map(e => e.id));
  const after = later.filter(e => !ids.has(e.id)).map(e => `${shortCompany(e.company)} ${kindWord[e.kind] || 'exam'} at ${clock(e.start_at)}`);
  return `Placement exam reminder. ${parts.join(' ')}${after.length ? ` Later: ${after.join(', ')}.` : ''}`.replace(/\s+/g, ' ').trim();
}

// ---- secrets & Twilio ----
// Under `node --test` NOTHING may reach the real phone or WhatsApp. On 24-25 Nov a test with `secrets: null` loaded the
// real Twilio credentials and rang the user's phone every time the suite ran. Hard block:
export const IN_TEST = () => Boolean(process.env.NODE_TEST_CONTEXT) || process.env.PLACEMENT_NO_REAL_SENDS === '1';
export function loadSecrets(path = `${homedir()}/.env`) {
  if (IN_TEST() && path === `${homedir()}/.env`) throw new Error('real Twilio credentials are never loaded inside tests');
  const want = new Set(['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER', 'PHONE_NUM']);
  const out = {};
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(raw);
    if (!m || !want.has(m[1])) continue;
    let v = m[2];
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v.trim();
  }
  const missing = [...want].filter(k => !out[k]);
  if (missing.length) throw new Error(`missing in ~/.env: ${missing.join(', ')}`);
  const to = e164(out.PHONE_NUM, '91'), from = e164(out.TWILIO_FROM_NUMBER, null);
  if (!to) throw new Error('PHONE_NUM in ~/.env is not a valid phone number');
  if (!from) throw new Error('TWILIO_FROM_NUMBER in ~/.env is not a valid E.164 number');
  return { sid: out.TWILIO_ACCOUNT_SID, token: out.TWILIO_AUTH_TOKEN, from, to };
}
export function e164(v, defaultCc) {
  const s = String(v || '').trim();
  const d = s.replace(/\D/g, '');
  if (s.startsWith('+')) return d.length >= 8 && d.length <= 15 ? `+${d}` : null;
  if (s.startsWith('00') && d.length >= 10) return `+${d.slice(2)}`;
  if (defaultCc === '91') {
    if (d.length === 10) return `+91${d}`;
    if (d.length === 11 && d.startsWith('0')) return `+91${d.slice(1)}`;
    if (d.length === 12 && d.startsWith('91')) return `+${d}`;
    return null;
  }
  return d.length >= 10 && d.length <= 15 ? `+${d}` : null;
}

const REAL_FETCH = globalThis.fetch;
async function twilio(sec, method, path, form) {
  if (IN_TEST() && globalThis.fetch === REAL_FETCH) throw new Error('real Twilio requests are blocked inside tests (mock fetch)');
  const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sec.sid)}${path}`;
  const res = await fetch(url, {
    method, signal: AbortSignal.timeout(20000),
    headers: { Authorization: `Basic ${Buffer.from(`${sec.sid}:${sec.token}`).toString('base64')}`, ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
    body: form ? new URLSearchParams(form).toString() : undefined,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) { const err = new Error(`Twilio HTTP ${res.status}${body.code ? ` code ${body.code}` : ''}: ${scrub(body.message || res.statusText)}`); err.permanent = res.status >= 400 && res.status < 500; throw err; }
  return body;
}
// Trial accounts reject inline `Twiml`; Twilio's own echo twimlet serves the same TwiML from a URL (works on any account).
export const twimlUrl = (twiml) => `https://twimlets.com/echo?Twiml=${encodeURIComponent(twiml)}`;
export const placeCall = (sec, twiml) => twilio(sec, 'POST', '/Calls.json', { To: sec.to, From: sec.from, Url: twimlUrl(twiml) });
export const callStatus = (sec, sid) => twilio(sec, 'GET', `/Calls/${encodeURIComponent(sid)}.json`);

// WhatsApp self-chat fallback when calling is broken: Hermes' own sender (home channel, echo-safe). Never includes secrets.
const hermesBin = () => process.env.HERMES_BIN || '/home/user/.local/bin/hermes';
export function alertWhatsApp(_sec, text) {
  if (IN_TEST() && !process.env.HERMES_BIN) return Promise.resolve(false);   // tests: only a fake HERMES_BIN may "send"
  return new Promise(res => {
    execFile(hermesBin(), ['send', '-q', '-t', 'whatsapp', scrub(text)], { timeout: 60000 }, (err) => { if (err) log(`whatsapp alert failed: ${err.message}`); else log('whatsapp alert sent'); res(!err); });
  });
}

// Every call that rings the user's own phone is mirrored on WhatsApp with the same words, once per call (not on
// redials). Sent after the call is placed and never throws, so a WhatsApp problem cannot delay or block a call.
// Every call explains itself: the first ring carries the full text plus "Why:", every redial a one-line "Why:".
// `textSent`: the reminder text already went out on WhatsApp (a 'both' reminder), so only say that the call is for it.
export async function mirrorCallOnWhatsApp(text, why = '', attempt = 1, { textSent = false } = {}) {
  const msg = attempt > 1 ? `📞 Calling again (attempt ${attempt} of ${MAX_ATTEMPTS}, the last one wasn't answered). Why: ${why || text}`
    : textSent ? `📞 Calling you now for this reminder: "${String(text).slice(0, 160)}"${why ? `\nWhy: ${why}` : ''}`
    : `📞 Calling you: ${text}${why ? `\nWhy: ${why}` : ''}`;
  const ok = await alertWhatsApp(null, msg);
  log(ok ? 'call mirrored on WhatsApp' : 'call mirror on WhatsApp failed');
  return ok;
}
const STAGE_WORDS = { 7200: '2 hours', 3600: '1 hour', 1800: '30 minutes' };
// Why an exam reminder rang: which exam, which stage, and why that exam counts as the user's.
export function examWhy(tracker, events, stage) {
  const ctx = mineContext(tracker);
  return `exam reminder, ${STAGE_WORDS[stage] || `${Math.round(stage / 60)} min`} before ` + events.map(e => {
    const reason = tracker.kvGet(`call_force:${e.id}`) ? 'you asked for calls for this one'
      : String(e.ext_id || '').startsWith('portal:') ? 'it is on your portal "my tests" schedule'
      : tracker.all('SELECT company FROM portal_applications').some(p => sameCompany(canonicalCompanyKey(p.company), e.company_key)) ? 'you applied to this company on the portal'
      : isMine(tracker, e, ctx) ? 'you applied / filled the form for this company' : 'it was marked yours';
    return `${shortCompany(e.company)} ${kindWord[e.kind] || 'exam'} at ${clock(e.start_at)} (${reason})`;
  }).join('; ') + '. Reminders ring 2 h, 1 h and 30 min before each of your exams (never during one).';
}
// Why a queued call (custom_calls row) rang. Old rows without `origin` are classified by their wording.
export function customWhy(c) {
  // clock() only: a "11-25 22:57" date looked like a phone number to scrub() and came out as "*:57".
  const at = c.created_at ? ` (set up ${clock(c.created_at)})` : '';
  if (c.origin) return `${c.origin}${at}`;
  if (/^Portal update\./.test(c.message)) return `shortlist alert: a portal shortlist field of an applied role changed${at}`;
  if (/new messages? in the .* group/i.test(c.message)) return `group watch: you asked to be called when that group posts${at}`;
  return `you asked for this call (call_me / remind_me)${at}`;
}

const wakeScript = (msg, n) => `<Response><Say>Wake up call number ${n}. ${msg}</Say><Pause length="1"/><Say>${msg}. Message me on WhatsApp that you have woken up to stop these calls.</Say></Response>`;
export function addWakeSeries(tracker, { start, every_min = 5, until, message = 'Time to wake up', origin = 'you asked for wake-up calls' }, now = tracker.now()) {
  ensureCallTables(tracker);
  const s0 = parseWhen(String(start), now);
  if (s0 < now - 60) throw new Error('that start time is in the past');
  const every = Math.max(2, Math.min(60, Number(every_min) || 5)) * 60;
  const end = until ? parseWhen(String(until), now) : s0 + 3 * 3600;        // hard stop (default 3 h) so it can never ring forever
  if (end <= s0) throw new Error('until must be after the start');
  if (end - s0 > 6 * 3600) throw new Error('wake-up calls are capped at 6 hours');
  const text = spoken(message).slice(0, 200) || 'Time to wake up';
  const r = tracker.run('INSERT INTO wake_series(start_at, every_s, until_at, message, created_at, origin) VALUES (?,?,?,?,?,?)', s0, every, end, text, now, origin);
  const id = Number(r?.lastInsertRowid ?? tracker.one('SELECT MAX(id) id FROM wake_series').id);
  log(`wake series ${id}: from ${clock(s0)} every ${every / 60} min until ${clock(end)}`);
  return { id, start: s0, every_min: every / 60, until: end, message: text,
    text: `⏰ Wake-up calls S${id}: from ${clock(s0)}, every ${every / 60} min, until you message "I have woken up" (hard stop ${clock(end)}). They ring even during an exam hold.` };
}
export function stopWakeSeries(tracker, reason = 'you said you are awake', now = tracker.now()) {
  ensureCallTables(tracker);
  const act = tracker.all("SELECT * FROM wake_series WHERE status='active'");
  for (const w of act) tracker.run("UPDATE wake_series SET status='stopped', stopped_at=?, stop_reason=? WHERE id=?", now, reason, w.id);
  if (act.length) log(`wake series ${act.map(w => w.id).join(',')} stopped: ${reason}`);
  return act;
}
async function runWakeSeries(tracker, t, dry, needSecrets, out) {
  for (const w of tracker.all("SELECT * FROM wake_series WHERE status='active' AND start_at <= ?", t)) {
    if (t >= w.until_at) {
      tracker.run("UPDATE wake_series SET status='finished', stopped_at=?, stop_reason='hard stop reached' WHERE id=?", t, w.id);
      if (!dry) await alertWhatsApp(null, `⏰ Wake-up calls S${w.id} stopped at the ${clock(w.until_at)} hard stop (${w.calls} calls).`);
      continue;
    }
    if (w.last_call_at && t - w.last_call_at < w.every_s - 20) continue;
    if (dry) { out.push(`would place wake-up call (S${w.id} #${w.calls + 1})`); continue; }
    try {
      const r = await placeCall(needSecrets(), wakeScript(w.message, w.calls + 1));
      tracker.run('UPDATE wake_series SET calls=calls+1, last_call_at=? WHERE id=?', t, w.id);
      tracker.run("INSERT INTO custom_calls(due_at, message, created_at, status, attempt, sid, placed_at, channel, origin, wa_mirrored) VALUES (?,?,?,'done',1,?,?,'call',?,1)",
        t, `Wake up call number ${w.calls + 1}. ${w.message}`, w.created_at, r.sid, t, `wake-up series S${w.id} (${w.origin}): every ${w.every_s / 60} min until you say you're awake`);
      log(`wake series ${w.id}: call ${w.calls + 1} placed: ${r.status}`); out.push(`wake-up call S${w.id} #${w.calls + 1}`);
      await alertWhatsApp(null, `⏰ Wake-up call ${w.calls + 1} (every ${w.every_s / 60} min). Reply "I have woken up" to stop.`);
    } catch (e) {
      tracker.run('UPDATE wake_series SET last_call_at=? WHERE id=?', t - w.every_s + 120, w.id);   // retry in 2 min
      log(`wake series ${w.id} call failed: ${e.message}`); out.push(`ERROR wake ${e.message}`);
    }
  }
}
// One scheduler tick (every minute): place due calls, redial unanswered ones. Returns a short summary for the log.
export async function runCalls(tracker, { t = tracker.now(), dry = false, secrets = null } = {}) {
  ensureCallTables(tracker);
  const out = [];
  const due = dueCalls(tracker, t);
  let sec = secrets;
  const needSecrets = () => { if (!sec) sec = loadSecrets(); return sec; };
  const trySecrets = () => { try { return needSecrets(); } catch (e) { log(`cannot load secrets: ${e.message}`); return null; } };

  // Calls to someone else (e.g. a wake-up call) are not the user's call: the user's own exam never holds them.
  await runCustomCalls(tracker, t, dry, needSecrets, out, true);
  // Scheduled WhatsApp messages to other people (outbox.mjs): texts, never held by an exam or a call hold.
  if (!dry) { try { const { runOutbox } = await import('./outbox.mjs'); await runOutbox(tracker, t, out); } catch (e) { log(`outbox: ${e.message}`); out.push('ERROR outbox'); } }
  // Wake-up series ring even during an exam hold (the user asked for exactly that). There are no quiet hours: the only
  // time calls are held is while the user writes an exam (user's rule, 23 Nov).
  await runWakeSeries(tracker, t, dry, needSecrets, out);
  // One-time hold the user asked for ("don't call me till 6am today", 23 Nov): kv hold_calls_until. It expires by itself;
  // it is not a standing quiet-hours rule. Texts still go out; anything due rings once when it ends.
  const hold = Number(tracker.kvGet('hold_calls_until') || 0);
  if (hold > t) {
    if (!dry) { await runTextReminders(tracker, t, out); await runPortalAlerts(tracker, t, out); }
    if (due.length) { log(`holding calls until ${clock(hold)} (user asked)`); out.push(`holding until ${clock(hold)}`); }
    return out;
  }
  // WhatsApp text reminders and shortlist alerts are silent texts: they go out on time, exam or not (only calls are held).
  if (!dry) { await runTextReminders(tracker, t, out); await runPortalAlerts(tracker, t, out); }

  // Strictly no call while the user is in an exam (incl. 15 min before / 5 min after).
  let busy = examInProgress(tracker, t);
  // Exception: the 15 min before an exam that was never called for (found late) — the user may not know about it yet.
  if (busy && busy.start_at > t && due.some(d => d.event.id === busy.id) && !CALL_STAGES.some(s => tracker.reminderSent('event', busy.id, stageName(s)))) {
    const others = myExams(tracker, t - 12 * 3600, t + BLOCK_BEFORE).filter(e => e.id !== busy.id);
    busy = examInProgress(tracker, t, others);
  }
  if (busy) {
    if (due.length || tracker.one("SELECT 1 FROM calls WHERE superseded=0 AND status IN ('busy','no-answer','failed','canceled') AND placed_at > ?", t - 3 * 3600)) {
      log(`holding calls: in ${busy.company} ${busy.kind} (${clock(busy.start_at)})`);
      out.push(`holding: in ${shortCompany(busy.company)} ${busy.kind}`);
    }
    return out;
  }

  // 1) Redials: previous attempts that ended unanswered.
  const open = tracker.all("SELECT * FROM calls WHERE superseded=0 AND status NOT IN ('completed','gave-up','http-error') AND placed_at > ?", t - 3 * 3600);
  for (const c of open) {
    const ids = JSON.parse(c.event_ids);
    const events = ids.map(id => tracker.one('SELECT * FROM events WHERE id=?', id)).filter(e => e && e.status === 'scheduled' && e.start_at > t);
    if (!dry && c.sid && !['busy', 'no-answer', 'failed', 'canceled'].includes(c.status)) {
      try { const st = await callStatus(needSecrets(), c.sid); tracker.run('UPDATE calls SET status=?, checked_at=? WHERE id=?', st.status, t, c.id); c.status = st.status; }
      catch (e) { log(`status check failed for call ${c.id}: ${e.message}`); continue; }
    }
    if (!UNANSWERED.has(c.status)) continue;
    // A newer stage for the same exams replaces this redial.
    if (!events.length || due.some(d => ids.includes(d.event.id)) || c.attempt >= MAX_ATTEMPTS) {
      tracker.run("UPDATE calls SET superseded=1 WHERE id=?", c.id);
      if (events.length && c.attempt >= MAX_ATTEMPTS) { log(`gave up after ${c.attempt} unanswered calls: events ${ids}`); if (!dry) await alertWhatsApp(trySecrets(), `📞 Called you ${c.attempt}× — no answer. ${events.map(e => `${shortCompany(e.company)} ${e.kind} ${clock(e.start_at)}`).join(', ')}`); }
      continue;
    }
    if (t - c.placed_at < REDIAL_AFTER) continue;
    if (dry) { out.push(`would redial (attempt ${c.attempt + 1}) for ${ids}`); continue; }
    tracker.run('UPDATE calls SET superseded=1 WHERE id=?', c.id);
    await dial(tracker, needSecrets(), events, c.stage, c.attempt + 1, t, out);
  }

  // 2) New stages.
  if (due.length) {
    const events = due.map(d => d.event), stage = Math.min(...due.map(d => d.stage));
    if (dry) out.push(`would call now (${stage / 60}m stage): ${events.map(e => `${e.company} ${e.kind} ${clock(e.start_at)}`).join('; ')}`);
    else {
      let s;
      try { s = needSecrets(); } catch (e) {
        log(`cannot call: ${e.message}`); out.push(`ERROR ${e.message}`);
        const last = Number(tracker.kvGet('call_config_alert_at') || 0);
        if (t - last >= 1500) { tracker.kvSet('call_config_alert_at', t); await alertWhatsApp(null, `⚠️ Reminder call not possible (${e.message}). ${events.map(e2 => `${shortCompany(e2.company)} ${e2.kind} at ${clock(e2.start_at)}`).join(', ')}`); }
        return out;
      }
      await dial(tracker, s, events, stage, 1, t, out, due);
    }
  }

  // 3) Ad-hoc calls queued by the user through Hermes. Same rules: nothing rings while an exam is on (we returned above).
  await runCustomCalls(tracker, t, dry, needSecrets, out, false);
  return out;
}

async function runCustomCalls(tracker, t, dry, needSecrets, out, other) {
  for (const c of tracker.all(`SELECT * FROM custom_calls WHERE status IN ('pending','ringing') AND due_at <= ? AND channel != 'wa' AND to_number IS ${other ? 'NOT NULL' : 'NULL'} ORDER BY due_at`, t)) {
    if (t - c.due_at > (other ? STALE_OTHER : STALE_AFTER)) {
      tracker.run("UPDATE custom_calls SET status='missed' WHERE id=?", c.id); log(`custom call ${c.id} missed (stale)`);
      if (!dry) await alertWhatsApp(null, `📞 Missed your reminder call (could not ring in time): ${c.message}`);
      continue;
    }
    if (c.sid) {   // a call is in flight / finished: look at how it went
      if (dry) continue;
      let st; try { st = await callStatus(needSecrets(), c.sid); } catch (e) { log(`status check failed for custom call ${c.id}: ${e.message}`); continue; }
      if (['queued', 'ringing', 'in-progress', 'initiated'].includes(st.status)) continue;
      if (st.status === 'completed') { tracker.run("UPDATE custom_calls SET status='done' WHERE id=?", c.id); log(`custom call ${c.id} completed`); continue; }
      if (c.attempt >= MAX_ATTEMPTS) { tracker.run("UPDATE custom_calls SET status='gave-up' WHERE id=?", c.id); log(`custom call ${c.id} gave up`); await alertWhatsApp(null, `📞 Called you ${c.attempt}× — no answer. Reminder: ${c.message}`); continue; }
      if (t - c.placed_at < REDIAL_AFTER) continue;
    }
    if (dry) { out.push(`would call now (custom #${c.id}, attempt ${c.attempt + 1})`); continue; }
    try {
      const r = await placeCall(c.to_number ? { ...needSecrets(), to: c.to_number } : needSecrets(), customScript(c.message));
      tracker.run("UPDATE custom_calls SET sid=?, attempt=attempt+1, placed_at=?, status='ringing', error=NULL WHERE id=?", r.sid, t, c.id);
      log(`placed custom call ${c.id} attempt ${c.attempt + 1}: ${r.status}`); out.push(`called (custom #${c.id}, attempt ${c.attempt + 1})`);
      // Calls to other numbers don't ring the user. 'both' reminders already sent their text at the due time, so their
      // call gets the one-line form; redials always do.
      if (!c.to_number) {
        const first = !c.wa_mirrored;
        if (first) tracker.run('UPDATE custom_calls SET wa_mirrored=1 WHERE id=?', c.id);
        if (first) await mirrorCallOnWhatsApp(c.message, customWhy(c), 1, { textSent: c.channel === 'both' });
        else await mirrorCallOnWhatsApp(c.message, `${customWhy(c)} — "${String(c.message).slice(0, 120)}"`, c.attempt + 1);
      }
    } catch (e) {
      const first = !c.error;
      tracker.run('UPDATE custom_calls SET error=?, attempt=attempt+1, placed_at=?, sid=NULL WHERE id=?', scrub(e.message), t, c.id);
      if (c.attempt + 1 >= MAX_ATTEMPTS || (e.permanent && c.attempt >= 1)) tracker.run("UPDATE custom_calls SET status='gave-up' WHERE id=?", c.id);
      log(`custom call ${c.id} failed: ${e.message}`); out.push(`ERROR ${e.message}`);
      if (first) await alertWhatsApp(null, `⚠️ Could not place your reminder call (${scrub(e.message)}). Reminder: ${c.message}`);
    }
  }
}

async function dial(tracker, sec, events, stage, attempt, t, out, due = null) {
  const ids = events.map(e => e.id);
  const later = myExams(tracker, t, Math.max(...events.map(e => e.start_at)) + 8 * 3600).filter(e => e.start_at > Math.max(...events.map(x => x.start_at)));
  const twiml = callScript(events, t, later);
  try {
    const r = await placeCall(sec, twiml);
    tracker.run('INSERT INTO calls(sid, event_ids, stage, attempt, placed_at, status) VALUES (?,?,?,?,?,?)', r.sid, JSON.stringify(ids), stage, attempt, t, r.status || 'queued');
    if (due) markStages(tracker, due, t);
    log(`placed call attempt ${attempt} (${stage / 60}m) for events ${ids}: ${r.status}`);
    out.push(`called (attempt ${attempt}) for ${ids}`);
    await mirrorCallOnWhatsApp(callText(events, t, later), examWhy(tracker, events, stage), attempt);
  } catch (e) {
    const fails = tracker.one("SELECT COUNT(*) n FROM calls WHERE status='http-error' AND event_ids=? AND stage=? AND placed_at > ?", JSON.stringify(ids), stage, t - 1800).n + 1;
    tracker.run("INSERT INTO calls(event_ids, stage, attempt, placed_at, status, error) VALUES (?,?,?,?,'http-error',?)", JSON.stringify(ids), stage, attempt, t, scrub(e.message));
    log(`call failed (${fails}) for events ${ids}: ${e.message}`);
    out.push(`ERROR ${e.message}`);
    // Tell the user on WhatsApp right away (once per stage), and stop retrying a stage after 3 hard failures.
    if (fails === 1) await alertWhatsApp(sec, `⚠️ Could not place the reminder call (${scrub(e.message)}). ${events.map(e2 => `${shortCompany(e2.company)} ${e2.kind} at ${clock(e2.start_at)}`).join(', ')}`);
    if (due && (fails >= 3 || e.permanent && fails >= 2)) markStages(tracker, due, t);
  }
}
function markStages(tracker, due, t) {
  for (const d of due) for (const s of CALL_STAGES.filter(x => x >= d.stage)) tracker.markReminder('event', d.event.id, stageName(s), t);
}

// ---- "call me at 11pm to …" / "remind me tomorrow at 10am to …" understood without an LLM ----
// Strict: anything not fully understood returns null and goes to Hermes.
const dayStart = (t) => Math.floor((t + IST) / 86400) * 86400 - IST;
const stripPolite = (s) => s.replace(/^(?:(?:hey|hi|ok|okay|hermes|please|pls|plz|kindly)[\s,]+)*/i, '').replace(/^(?:can|could|will|would) you (?:please |pls )?/i, '').replace(/[\s,]*(?:please|pls|plz|thanks|thank you|ok)?[\s.!?]*$/i, '');
// A whole string that is a time: "now", "in 30 min", "at 11pm", "tomorrow at 7:30 am", "10am tomorrow", "at 10" (next 10 o'clock).
export function parseTimeExpr(input, now) {
  const s = String(input || '').trim().toLowerCase();
  let m;
  if (/^(right )?now$/.test(s)) return now;
  if ((m = /^(?:in|after)\s+(\d{1,3}(?:\.\d)?|an?|half an?)\s*(m|min|mins|minutes?|h|hr|hrs|hours?)$/.exec(s))) {
    const n = /^half/.test(m[1]) ? 0.5 : /^an?$/.test(m[1]) ? 1 : Number(m[1]);
    return now + Math.round(n * (/^h/.test(m[2]) ? 3600 : 60));
  }
  const DAY = '(today|tonight|tomorrow morning|tomorrow evening|tomorrow night|tomorrow|tmrw|tmr|tom)';
  m = new RegExp(`^(?:${DAY}\\s+)?(at\\s+|@\\s*)?(\\d{1,2})(?:[:.](\\d{2}))?\\s*(am|pm|a\\.m\\.?|p\\.m\\.?)?(?:\\s+${DAY})?$`).exec(s);
  if (!m) return null;
  if (m[1] && m[6]) return null;
  const day = m[1] || m[6] || '', at = !!m[2], ap = (m[5] || '').replace(/\./g, '');
  let h = Number(m[3]); const min = Number(m[4] || 0);
  if (min > 59) return null;
  if (!ap && !at && m[4] === undefined) return null;                      // a bare number is not a time
  const tomorrow = /^(tomorrow|tmrw|tmr|tom)/.test(day);
  const base = dayStart(now) + (tomorrow ? 86400 : 0);
  let due;
  if (ap) { if (h < 1 || h > 12) return null; due = base + ((h % 12) + (ap === 'pm' ? 12 : 0)) * 3600 + min * 60; }
  else if (h > 12) { if (h > 23) return null; due = base + h * 3600 + min * 60; }
  else {
    // "at 10" with no am/pm: "tomorrow morning/evening" and "tonight" settle it; otherwise the next time the clock shows it.
    if (h < 1) return null;
    const amT = base + (h % 12) * 3600 + min * 60, pmT = amT + 12 * 3600;
    if (/morning/.test(day)) due = amT;
    else if (/evening|night|tonight/.test(day)) due = pmT;
    else if (tomorrow) return null;                                       // "tomorrow at 7": am or pm? → Hermes
    else due = amT > now ? amT : pmT > now ? pmT : amT + 86400;
  }
  if (due <= now) { if (day) return null; due += 86400; }                 // "at 7am" said at 9am = tomorrow; an explicit past day → Hermes
  return due - now > 3 * 86400 ? null : due;
}
// Split "<time> <rest>" or "<rest> <time>" (time = up to 5 words at either end).
function splitTime(text, now) {
  const w = text.split(' ').filter(Boolean);
  for (let n = Math.min(5, w.length); n >= 1; n--) {
    const due = parseTimeExpr(w.slice(0, n).join(' ').replace(/[,;:]$/, ''), now);
    if (due != null) return { due, rest: w.slice(n).join(' ') };
  }
  for (let n = Math.min(5, w.length - 1); n >= 1; n--) {
    const due = parseTimeExpr(w.slice(-n).join(' '), now);
    if (due != null) return { due, rest: w.slice(0, -n).join(' ') };
  }
  return null;
}
const SETTING = /^(?:turn |switch |set )?(shortlist|sl|digest|morning digest)(?: alerts?| calls?| updates?| notifications?)? (on|off|call|calls|both|whatsapp|wa)$/i;
export function parseCallRequest(input, now) {
  let s = stripPolite(String(input || '').replace(/\s+/g, ' ').trim());
  if (!s || s.length > 400) return null;
  let m = /^(?:cancel|delete|remove|stop) (?:the |my )?(?:call|reminder call|reminder) #?(\d{1,6})$/i.exec(s) || /^call[- ]cancel #?(\d{1,6})$/i.exec(s);
  if (m) return { kind: 'cancel', id: Number(m[1]) };
  m = /^(?:cancel|delete|remove|stop) (?:the )?(?:scheduled )?(?:whatsapp )?(?:message|msg|text) #?m?(\d{1,6})$/i.exec(s);
  if (m) return { kind: 'cancel-message', id: Number(m[1]) };
  if (/^(?:ok(?:ay)?[, ]+)?(?:stop|cancel|end)(?: sending)?(?: (?:the|all|my|those|these|scheduled|whatsapp|remaining|rest of the))*(?: (?:messages?|msgs?|texts?))?(?: now)?[.! ]*$/i.test(s)
      && !/\b(?:call|calls|calling)\b/i.test(s)) return { kind: 'stop-messages', bare: !/messages?|msgs?|texts?|sending/i.test(s) };
  m = /^(?:cancel|delete|remove|stop) (?:the )?(?:group )?watch(?:ing)? #?w?(\d{1,6})$/i.exec(s);
  if (m) return { kind: 'cancel-watch', id: Number(m[1]) };
  if (/^(?:(?:list|show)(?: me)? )?(?:my |the |all )?(?:queued |scheduled |pending |upcoming )?(?:reminder )?(?:calls|reminders|watches|calls and reminders)(?: list)?$/i.test(s) || /^call[- ]list$/i.test(s)) return { kind: 'list' };
  if (/^(?:help|commands|menu|what can you do|what all can you do)$/i.test(s)) return { kind: 'help' };
  if (/^(?:alerts?|settings|notifications?|alert settings|alerts? status)$/i.test(s)) return { kind: 'settings' };
  if (/^(?:ok(?:ay)?[, ]+)?(?:i(?:'m| am| have| ve|'ve)? (?:woken|woke|awake|up)(?: up)?|woke up|i(?:'m| am) awake now|awake|stop (?:the )?(?:wake ?up )?(?:calls|calling)|stop wake ?up)\b[.! ]*(?:now|already)?[.! ]*$/i.test(s)) return { kind: 'awake' };
  if ((m = /\bwake (?:me )?(?:up )?(?:at |by )?(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b.*?\bevery (\d{1,2}) ?min/i.exec(s))) return { kind: 'wake', start: m[1], every: Number(m[2]) };
  if ((m = SETTING.exec(s))) return { kind: 'set', what: /digest/i.test(m[1]) ? 'digest' : 'shortlist', value: m[2].toLowerCase().replace(/^calls$/, 'call').replace(/^whatsapp$/, 'wa') };
  // Recurring requests and other people's numbers need judgement → Hermes.
  if (/\b(every|everyday|daily|each|weekly|twice|times)\b/i.test(s) || /\d{8,}/.test(s.replace(/[\s-]/g, ''))) return null;
  m = /^(call|phone|ring|dial) me\b\s*(.*)$/i.exec(s) || /^(give) me a (?:call|ring)\b\s*(.*)$/i.exec(s) || /^(wake) me(?: up)?\b\s*(.*)$/i.exec(s) || /^(remind) me\b\s*(.*)$/i.exec(s) || /^set (?:a |an )?(remind)er\b\s*(.*)$/i.exec(s);
  if (!m) return null;
  const verb = m[1].toLowerCase(), wake = verb === 'wake', remind = verb === 'remind';
  let rest = m[2].trim(), channel = remind ? 'wa' : 'call';
  if (remind) {   // "remind me by call …", "… and call me", "… with a call too"
    const before = rest;
    rest = rest.replace(/[\s,]*\b(?:and |& |along with |plus |also )?(?:(?:by|with|via|on|over)(?: a| twilio)? (?:phone )?call|call me(?: too| also| as well)?|twilio call)(?: too| also| as well)?\b/i, ' ').replace(/\s+/g, ' ').trim();
    if (rest !== before) channel = 'both';
  }
  const sp = splitTime(rest, now);
  if (!sp) return null;
  const msgRaw = sp.rest;
  let msg = msgRaw.replace(/^[\s,:;-]+/, '').replace(/^(?:and )?(?:to say|say(?:ing)?|tell me|remind me|reminding me|about|that|regarding|because|so that i(?: can)?|so i(?: can)?|for me to|for|to)\b[\s,:]*/i, '').replace(/^(?:to|that|about)\b\s*/i, '').replace(/[\s,;:-]+$/, '').trim();
  if (/^(?:me|you|him|her|them|us|if|when|whenever|unless|until|only|once|as soon as|again|or|and|&|\d)\b/i.test(msg)) return null;   // conditional / second time → Hermes
  if (/^(?:today|tomorrow|tonight|tmrw|tmr|morning|evening|night|noon|midnight|later|soon|am|pm|at|on|in|by)\b/i.test(msg)) return null;                         // a leftover piece of the time → Hermes
  if (/\b(?:and|or|&) (?:again )?(?:at )?\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm)?$/i.test(msg)) return null;                              // "… at 8:30 and 8:35"
  if (msgRaw && !msg && !/^[\s,.:;-]*$/.test(msgRaw)) return null;
  if (!msg) { if (remind) return null; msg = wake ? 'Time to wake up.' : 'This is the reminder call you asked for.'; }
  else if (wake) msg = `Time to wake up. ${msg}`;
  return { kind: remind ? 'remind' : 'call', due: sp.due, channel, message: msg.charAt(0).toUpperCase() + msg.slice(1) };
}
const stampIST = (ts) => new Date((ts + IST) * 1000).toISOString().slice(0, 16).replace('T', ' ');
const dayClock = (ts, now) => { const d = Math.round((dayStart(ts) - dayStart(now)) / 86400); return `${d === 0 ? 'today' : d === 1 ? 'tomorrow' : stampIST(ts).slice(0, 10)} ${clock(ts)}`; };
export function describeCall(tracker, c, now = tracker.now()) {
  const ch = c.channel || 'call';
  const exams = ch === 'wa' ? [] : myExams(tracker, c.due - 12 * 3600, c.due + BLOCK_BEFORE);
  const hold = c.to ? null : exams.find(e => { const [a, b] = examWindow(e); return c.due >= a && c.due < b; });
  const head = ch === 'wa' ? `⏰ Reminder #${c.id} set for ${dayClock(c.due, now)} (WhatsApp)` : ch === 'both' ? `⏰📞 Reminder #${c.id} set for ${dayClock(c.due, now)} (WhatsApp + phone call)` : `📞 Call #${c.id} set for ${dayClock(c.due, now)}${c.to ? ' (to the number you gave)' : ''}`;
  return `${head}: "${c.message}"${hold ? `\n⚠️ That is during your ${shortCompany(hold.company)} ${hold.kind} — the call will ring right after, not during.` : ''}\nCancel: "cancel ${ch === 'call' ? 'call' : 'reminder'} ${c.id}"`;
}
const ICON = { call: '📞', wa: '⏰', both: '⏰📞' };
export function callsText(tracker, now = tracker.now()) {
  const calls = listCustomCalls(tracker).filter(c => ['pending', 'ringing'].includes(c.status));
  const watches = listWatches(tracker, now);
  const lines = [...calls.map(c => `${ICON[c.channel] || '📞'} #${c.id} ${dayClock(c.due_at, now)}${c.to_number ? ' (other number)' : ''}: ${c.message}`),
    ...watches.map(w => `👀 W${w.id} call on new ${w.keywords ? `"${w.keywords}" ` : ''}messages in ${w.group_name} (until ${dayClock(w.expires_at, now)})`)];
  return lines.length ? lines.join('\n') : 'No calls or reminders queued.';
}

// ---- settings the user can flip from WhatsApp: shortlist alerts (off | wa | call | both), morning digest (on | off) ----
const SL_MODES = { on: 'wa', wa: 'wa', call: 'call', both: 'both', off: 'off' };
const slLabel = { off: 'off', wa: 'on (WhatsApp)', call: 'on (phone call when shortlisted)', both: 'on (WhatsApp + phone call when shortlisted)' };
function hermesCron(args) {
  try { return execFileSync(hermesBin(), ['cron', ...args], { timeout: 60000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (e) { throw new Error(`hermes cron ${args[0]} failed: ${scrub(String(e.stderr || e.message)).slice(0, 120)}`); }
}
function digestState() {
  try { const jobs = JSON.parse(readFileSync(process.env.HERMES_CRON_JOBS || `${homedir()}/.hermes/cron/jobs.json`, 'utf8')); const j = (jobs.jobs || jobs).find(x => x.name === 'placement-digest'); return !j ? 'not installed' : (j.state === 'paused' || j.enabled === false || j.paused) ? 'off' : 'on (7:30 AM)'; }
  catch { return 'unknown'; }
}
export function settingsText(tracker) {
  return `🔔 Shortlist alerts: ${slLabel[tracker.kvGet('alert_shortlist') || 'off']}\n🗓️ Morning digest: ${digestState()}\n📞 Exam calls 2 h / 1 h / 30 min before your own tests: always on\nChange: "shortlist alerts on | call | both | off", "digest on | off"`;
}
export function applySetting(tracker, what, value, now = tracker.now()) {
  if (what === 'shortlist') {
    const mode = SL_MODES[value]; if (!mode) throw new Error('use on, call, both or off');
    tracker.kvSet('alert_shortlist', mode);
    if (mode !== 'off') tracker.kvSet('alert_shortlist_cursor', String(tracker.one('SELECT COALESCE(MAX(id),0) m FROM portal_changes').m));   // only changes from now on
    log(`shortlist alerts: ${mode}`);
    return `🔔 Shortlist alerts ${slLabel[mode]}.${mode === 'off' ? '' : ' Portal is checked every 5 min; you hear only about shortlist/status changes of roles you applied to.'}`;
  }
  if (!['on', 'off'].includes(value)) throw new Error('use on or off');
  hermesCron([value === 'on' ? 'resume' : 'pause', 'placement-digest']);
  log(`digest: ${value}`);
  return value === 'on' ? '🗓️ Morning digest on: one message at 7:30 AM with the day\'s schedule and pending forms.' : '🗓️ Morning digest off.';
}
export const HELP_TEXT = `*What you can ask*
📅 my schedule / exams today / tomorrow · closing today · pending forms
🏢 <company> — all its tests, your status, group updates
🚪 is CRC 101 free · exams at CRC
💳 credits · my applications
📞 call me at 11pm to … · call me in 30 min · wake me up at 6am
⏰ remind me tomorrow at 10am to … (add "by call" to also ring)
👀 call me when <group> posts the shortlist
🔔 shortlist alerts on | call | off · digest on | off · alerts
📋 calls · cancel call 7 · cancel watch 2
✅ E7 yes | skip | undo
Anything else: just ask. Start a message with - and I ignore it.`;

// Fast path used by the WhatsApp gateway plugin: '' = not understood (normal Hermes turn).
export function answerCallRequest(tracker, text, now = tracker.now()) {
  const r = parseCallRequest(text, now);
  if (!r) return '';
  try {
    if (r.kind === 'help') return HELP_TEXT;
    if (r.kind === 'settings') return settingsText(tracker);
    if (r.kind === 'set') return applySetting(tracker, r.what, r.value, now);
    if (r.kind === 'list') return callsText(tracker, now);
    if (r.kind === 'awake') { const st = stopWakeSeries(tracker, 'you said you are awake', now); return st.length ? `✅ Good morning! Wake-up calls stopped (${st.map(w => `S${w.id}: ${w.calls} call${w.calls === 1 ? '' : 's'}`).join(', ')}).` : '✅ No wake-up calls were running.'; }
    if (r.kind === 'wake') return addWakeSeries(tracker, { start: r.start, every_min: r.every, origin: `you asked on WhatsApp: "${String(text).slice(0, 100)}"` }, now).text;
    if (r.kind === 'cancel-message' || r.kind === 'stop-messages') {
      const ob = OB;
      if (r.kind === 'cancel-message') return ob.cancelOutbox(tracker, r.id);
      if (r.bare && !ob.pendingOutbox(tracker)) return '';            // a bare "stop" with nothing queued → Hermes decides
      return ob.stopOutbox(tracker);
    }
    if (r.kind === 'cancel-watch') { cancelWatch(tracker, r.id); return `✅ Watch W${r.id} cancelled.`; }
    if (r.kind === 'cancel') { cancelCustomCall(tracker, r.id); return `✅ #${r.id} cancelled.`; }
    const c = addCustomCall(tracker, stampIST(Math.max(r.due, now)), r.message, now, null, r.channel, `you asked on WhatsApp: "${String(text).slice(0, 120)}"`);
    return describeCall(tracker, c, now);
  } catch (e) { return `⚠️ ${e.message}`; }
}

// WhatsApp text reminders ("remind me at 10am to …"): sent on time through Hermes' own sender, retried for 10 min.
async function runTextReminders(tracker, t, out) {
  for (const c of tracker.all("SELECT * FROM custom_calls WHERE status='pending' AND channel IN ('wa','both') AND wa_sent=0 AND due_at <= ? ORDER BY due_at", t)) {
    const late = t - c.due_at > 900 ? ` (was due ${clock(c.due_at)})` : '';
    const ok = await alertWhatsApp(null, `⏰ Reminder: ${c.message}${late}${c.channel === 'both' ? '\n📞 Calling you too.' : ''}`);
    if (ok) { tracker.run(`UPDATE custom_calls SET wa_sent=1${c.channel === 'wa' ? ", status='done'" : ''} WHERE id=?`, c.id); log(`reminder ${c.id} sent on WhatsApp`); out.push(`reminded (#${c.id})`); }
    else if (t - c.due_at > 600) {   // WhatsApp is down: a text-only reminder becomes a phone call rather than vanish
      tracker.run("UPDATE custom_calls SET wa_sent=1, channel='both' WHERE id=?", c.id); log(`reminder ${c.id}: WhatsApp failed for 10 min, falling back to a call`); out.push(`ERROR reminder #${c.id} WhatsApp failed; calling instead`);
    }
  }
}
// Shortlist / status changes of applied roles (recorded by the portal sync every 5 min) → WhatsApp and/or a call.
const slWords = (f) => String(f || '').replace(/\bSL\b/g, 'shortlist').replace(/\bGD\b/g, 'group discussion');
async function runPortalAlerts(tracker, t, out) {
  try {
    const mode = tracker.kvGet('alert_shortlist') || 'off';
    if (mode === 'off') return;
    const cursor = Number(tracker.kvGet('alert_shortlist_cursor') || 0);
    const rows = tracker.all("SELECT * FROM portal_changes WHERE id > ? AND field != 'applied' ORDER BY id LIMIT 20", cursor);
    if (!rows.length) return;
    const top = rows[rows.length - 1].id;
    // Never alert a muted company/field, or a change already alerted before (same role, field and value: a portal
    // glitch / re-sync that re-reports an old shortlist must not call again).
    const fresh = (c) => !mutedCompany(tracker, c.company, { field: c.field })
      && !tracker.one('SELECT 1 x FROM portal_changes WHERE key=? AND field=? AND new=? AND id<?', c.key, c.field, c.new, c.id);
    // Interview shortlist: EVERY change (Yes, WL, No, …) → WhatsApp message AND a call, whatever the mode (user, 25 Nov:
    // "any changes in interview sl … even if it is wl or no, i wanna know, call and … message in whatsapp as well").
    const interview = rows.filter(c => /interview/i.test(c.field) && String(c.new ?? '') !== String(c.old ?? '') && fresh(c));
    const waRows = mode === 'call' ? interview : rows;
    if (waRows.length) { const ok = await alertWhatsApp(null, waRows.map(c => `🔔 ${changeText(c)}`).join('\n')); if (!ok && t - rows[0].at < 1800) return; }   // retry next tick (30 min max)
    const good = rows.filter(c => (interview.includes(c) || (/^(yes|selected|shortlisted|offer)/i.test(String(c.new || '').trim()) && fresh(c))));
    const ring = mode === 'wa' ? interview : good;
    if (ring.length) {
      const val = (v) => /^wl$/i.test(String(v).trim()) ? 'W L, waitlisted' : (!v || v === '-') ? 'cleared' : v;
      const msg = spoken(`Portal update. ${ring.slice(0, 3).map(c => `${shortCompany(c.company)}${c.role ? ` ${c.role}` : ''}: ${slWords(c.field)} is ${val(c.new)}.`).join(' ')} Check the placement portal.`).slice(0, 300);
      tracker.run("INSERT INTO custom_calls(due_at, message, created_at, channel, origin) VALUES (?,?,?,'call',?)", t, msg, t,
        `shortlist alert (${ring.some(c => interview.includes(c)) ? 'interview shortlist changes always call + WhatsApp; ' : ''}alert_settings shortlist_alerts=${mode}): portal change #${ring.map(c => c.id).join(', #')}`);
    }
    tracker.kvSet('alert_shortlist_cursor', String(top));
    log(`shortlist alert: ${rows.length} change(s), mode ${mode}`); out.push(`shortlist alert (${rows.length})`);
  } catch (e) { log(`shortlist alert failed: ${e.message}`); }
}

// ---- group watches: "call me as soon as <group> posts (about <keywords>)" ----
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
const ARCHIVE = () => process.env.WA_PLACEMENTS_DB || '/home/user/tasks/wa-placements/data/placements.db';
const WATCH_GAP = 600, WATCH_MAX_DAYS = 30;     // at most one call per watch every 10 min (new messages are bundled)
function openArchive() { const p = ARCHIVE(); if (!existsSync(p)) throw new Error('WhatsApp archive not found'); return new DatabaseSync(p, { readOnly: true, timeout: 5000 }); }
function ensureWatchTable(tracker) {
  ensureCallTables(tracker);
  tracker.db.exec(`CREATE TABLE IF NOT EXISTS call_watches (
    id INTEGER PRIMARY KEY, jid TEXT NOT NULL, group_name TEXT NOT NULL, keywords TEXT, note TEXT, created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, last_seq INTEGER NOT NULL, last_call_at INTEGER NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active')`);
}
const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
export function findGroups(archive, name) {
  const all = archive.prepare('SELECT jid, name FROM groups').all(), q = normName(name);
  if (!q) return [];
  const exact = all.filter(g => normName(g.name) === q);
  if (exact.length) return exact;
  const sub = all.filter(g => normName(g.name).includes(q));
  if (sub.length) return sub;
  const words = q.split(' ').filter(w => w.length > 2 && !['placement', 'placements', 'group', 'queries', 'query', '2026', '27'].includes(w));
  return words.length ? all.filter(g => words.every(w => normName(g.name).includes(w))) : [];
}
export function addWatch(tracker, { group, keywords = '', note = '', days = 7 }, now = tracker.now()) {
  ensureWatchTable(tracker);
  const archive = openArchive();
  try {
    const hits = findGroups(archive, group);
    if (!hits.length) throw new Error(`no archived WhatsApp group matches "${group}". Only groups linked from the two root placement groups are archived; the user has to be in it and it must be linked there. Nothing was set up.`);
    if (hits.length > 1) throw new Error(`"${group}" matches ${hits.length} groups: ${hits.slice(0, 8).map(g => `"${g.name}"`).join(', ')}. Ask which one, then pass the exact name.`);
    const g = hits[0], kw = String(keywords || '').split(/[,;|]/).map(k => k.trim().toLowerCase()).filter(Boolean).slice(0, 12).join(', ');
    const dup = tracker.one("SELECT id FROM call_watches WHERE status='active' AND jid=? AND COALESCE(keywords,'')=?", g.jid, kw);
    const seq = archive.prepare('SELECT COALESCE(MAX(seq),0) s FROM messages').get().s;
    const exp = now + Math.min(Math.max(Number(days) || 7, 1), WATCH_MAX_DAYS) * 86400;
    if (dup) { tracker.run('UPDATE call_watches SET expires_at=?, note=? WHERE id=?', exp, spoken(note).slice(0, 200), dup.id); return { id: dup.id, group: g.name, keywords: kw, expires: exp, existing: true }; }
    if (tracker.one("SELECT COUNT(*) n FROM call_watches WHERE status='active'").n >= 10) throw new Error('10 group watches are already active; cancel one first');
    const r = tracker.run('INSERT INTO call_watches(jid, group_name, keywords, note, created_at, expires_at, last_seq) VALUES (?,?,?,?,?,?,?)', g.jid, g.name, kw || null, spoken(note).slice(0, 200) || null, now, exp, seq);
    const id = Number(r?.lastInsertRowid ?? tracker.one('SELECT MAX(id) id FROM call_watches').id);
    log(`group watch ${id} added (${kw ? 'keywords' : 'any message'})`);
    return { id, group: g.name, keywords: kw, expires: exp };
  } finally { archive.close(); }
}
export function listWatches(tracker, now = tracker.now()) {
  ensureWatchTable(tracker);
  return tracker.all("SELECT * FROM call_watches WHERE status='active' AND expires_at > ? ORDER BY id", now);
}
export function cancelWatch(tracker, id) {
  ensureWatchTable(tracker);
  const w = tracker.one('SELECT status FROM call_watches WHERE id=?', id);
  if (!w) throw new Error('unknown watch id');
  tracker.run("UPDATE call_watches SET status='cancelled' WHERE id=?", id);
  log(`group watch ${id} cancelled`);
}
const sayable = (s) => spoken(String(s || '').replace(/https?:\/\/\S+/gi, ' a link ').replace(/[*_~`#>|\[\]{}\\^]/g, ' ').replace(/[^\x20-\x7E -ɏ]/g, ' '));
// Every-minute tick: new matching messages in a watched group → one queued call (placed by runCustomCalls, so the
// no-call-during-exam rule and redials apply). Never throws: a watch problem must not block exam calls.
export function runWatches(tracker, t = tracker.now()) {
  const out = [];
  try {
    ensureWatchTable(tracker);
    tracker.run("UPDATE call_watches SET status='expired' WHERE status='active' AND expires_at <= ?", t);
    const watches = listWatches(tracker, t);
    if (!watches.length) return out;
    const archive = openArchive();
    try {
      for (const w of watches) {
        const rows = archive.prepare('SELECT seq, kind, text, media FROM messages WHERE jid=? AND seq>? AND from_me=0 ORDER BY seq LIMIT 200').all(w.jid, w.last_seq);
        if (!rows.length) continue;
        const kws = (w.keywords || '').split(',').map(k => k.trim()).filter(Boolean);
        const hits = rows.filter(r => r.kind !== 'sticker' && (!kws.length || kws.some(k => k.split(/\s+/).every(w => String(r.text || '').toLowerCase().includes(w)))));
        const top = rows[rows.length - 1].seq;
        if (!hits.length) { tracker.run('UPDATE call_watches SET last_seq=? WHERE id=?', top, w.id); continue; }
        if (t - w.last_call_at < WATCH_GAP) continue;                  // keep the cursor: these are bundled into the next call
        const last = hits[hits.length - 1];
        const body = sayable(last.text).slice(0, 160) || (last.kind === 'document' ? 'A document was shared.' : last.kind === 'image' ? 'An image was shared.' : `A ${last.kind} was shared.`);
        const msg = spoken(`${hits.length > 1 ? `${hits.length} new messages` : 'New message'} in the ${sayable(w.group_name).slice(0, 60)} group. ${hits.length > 1 ? 'Latest: ' : ''}${body}${w.note ? ` Your note: ${w.note}` : ''} Check WhatsApp.`).slice(0, 300);
        tracker.run('INSERT INTO custom_calls(due_at, message, created_at, origin) VALUES (?,?,?,?)', t, msg, t,
          `group watch W${w.id} (${w.keywords ? `keywords "${w.keywords}"` : 'any message'} in ${w.group_name}): ${hits.length} new message(s), latest seq ${last.seq}`);
        tracker.run('UPDATE call_watches SET last_seq=?, last_call_at=?, calls=calls+1 WHERE id=?', top, t, w.id);
        log(`group watch ${w.id}: ${hits.length} new message(s), call queued`);
        out.push(`watch W${w.id}: call queued`);
      }
    } finally { archive.close(); }
  } catch (e) { log(`group watch tick failed: ${e.message}`); }
  return out;
}
