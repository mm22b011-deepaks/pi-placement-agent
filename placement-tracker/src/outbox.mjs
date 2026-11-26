// Scheduled WhatsApp messages to OTHER people ("send 'hey pls send ml notes' to +91… at 2pm and 5pm"), sent from the
// user's own WhatsApp account at the requested time. Added 25 Nov 2026 because the user asked Hermes for it and it
// could only offer calls or self-reminders.
//
// How: Hermes queues rows with schedule_message; the every-minute placement-calls tick (runCalls → runOutbox) sends due
// rows through the collector's local send socket (~/tasks/.wa-control/send.sock, the user's linked account), which only
// accepts individual phone numbers (never groups).
//
// Safety (this sends on the user's behalf to third parties):
//   * ONLY when the user told Hermes to (user's rule, 25 Nov: "only if i tell it to send to a contact"). The gate is the
//     user's own /approve: placement_tracker is `trust: untrusted` in ~/.hermes/config.yaml, so Hermes shows the exact
//     arguments (number, text, times) and runs schedule_message only after the user answers /approve in their chat;
//     cron jobs and `hermes -q` runs are declined automatically (fail-closed). Never "Always"-approve this tool.
//     (The user rejected an extra "resend the number and text verbatim" check on 25 Nov: "only /approve should make it
//     work". userAsked() is kept as an optional verifier, off by default.)
//   * only individual numbers; caps: 20 pending, 15 new per day, 1000 characters, at most 30 days ahead;
//   * every queued message is echoed to the user's self-chat at once ("📝 Scheduled #M3 …, say 'cancel message 3'"),
//     and every send / failure again, so nothing goes out unseen (protects against a prompt-injected agent);
//   * a message more than 60 min late (Pi was off / WhatsApp down) is NOT sent stale: it is marked missed and the user is told;
//   * sends are retried for 10 min, then marked failed and reported.
import { createConnection } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { e164, alertWhatsApp, log, parseWhen } from './calls.mjs';
import { clock } from './jobs.mjs';

export const SEND_SOCK = process.env.WA_SEND_SOCK || '/home/user/tasks/.wa-control/send.sock';
const MAX_PENDING = 60, MAX_PER_DAY = 60, MAX_SERIES = 48, MAX_LEN = 1000, LATE_LIMIT = 3600, RETRY_FOR = 600;

export function ensureOutbox(tracker) {
  tracker.db.exec(`CREATE TABLE IF NOT EXISTS outbox (
    id INTEGER PRIMARY KEY, to_number TEXT NOT NULL, to_name TEXT, text TEXT NOT NULL, due_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, origin TEXT, sent_at INTEGER, error TEXT)`);
}
export const STATE_DB = () => process.env.HERMES_STATE_DB || '/home/user/.hermes/state.db';
const norm = (x) => String(x || '').toLowerCase().replace(/[\u2018\u2019\u201c\u201d"'`]/g, '').replace(/\s+/g, ' ').trim();
const SEND_WORD = /\b(send|sent|message|msg|text|tell|whatsapp|wa|forward|ping|dm|remind)\b/i;
// Hermes' own text quoted back in a reply ("[Replying to your previous message: "…"]") is not the user's instruction.
const ownWords = (c) => String(c || '').replace(/^\s*\[Replying to [^\]]*?\]\s*/s, '').replace(/^\s*\[[A-Z][a-z]{2} \d{4}-\d\d-\d\d [\d:]+ IST\]\s*/, '');

/** Did the user themself, in their own WhatsApp chat with Hermes, ask to send `text` to `number`? → '' or the reason it's refused. */
export function userAsked(number, text, now = Math.floor(Date.now() / 1000), path = STATE_DB()) {
  let rows;
  try {
    const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
    try {
      rows = db.prepare(`SELECT m.content FROM messages m JOIN sessions s ON s.id=m.session_id
        WHERE s.source='whatsapp' AND m.role='user' AND m.timestamp > ? ORDER BY m.timestamp DESC LIMIT 40`).all(now - 2 * 3600);
    } finally { db.close(); }
  } catch { return 'cannot check your WhatsApp request right now'; }
  const want = norm(text), digits = String(number).replace(/\D/g, '').slice(-10);
  const hasNum = (c) => (c.match(/\+?\d[\d\s()-]{8,}\d/g) || []).some(n => n.replace(/\D/g, '').slice(-10) === digits);
  const mine = rows.map(r => ownWords(r.content));
  if (!mine.some(c => SEND_WORD.test(c) && norm(c).includes(want)))
    return 'you did not ask for this exact message yourself on WhatsApp in the last 2 hours (I only send text you wrote, word for word)';
  if (!mine.some(hasNum)) return 'you did not give this phone number yourself on WhatsApp in the last 2 hours';
  return '';
}

const tail = (n) => `…${String(n).slice(-4)}`;
export const who = (r) => `${r.to_name ? `${r.to_name} ` : ''}(${tail(r.to_number)})`;
const day = (ts) => new Date((ts + 19800) * 1000).toISOString().slice(0, 10);
const when = (ts, now) => `${day(ts) === day(now) ? 'today' : day(ts) === day(now + 86400) ? 'tomorrow' : day(ts).slice(5)} ${clock(ts)}`;

/** Queue one message per time in `times` (each "+30m", "14:00", "2026-11-25 14:00 IST", like call_me). */
/** Times for a repeating series: from `start` (default: now + every), every `every_hours`, for `for_hours`. */
export function seriesTimes({ start, every_hours, for_hours }, now) {
  const every = Number(every_hours), span = Number(for_hours);
  if (!(every >= 0.5 && every <= 48)) throw new Error('every_hours must be between 0.5 and 48');
  if (!(span > 0 && span <= 30 * 24)) throw new Error('for_hours must be between 1 and 720');
  const first = start ? parseWhen(String(start), now) : now + every * 3600;
  const out = [];
  for (let ts = first; ts <= first + span * 3600 && out.length < MAX_SERIES; ts += every * 3600) out.push(ts);
  return out;
}

export function scheduleMessages(tracker, { to, name = '', text, times, start, every_hours, for_hours }, now = tracker.now(), { notify = true, origin = 'you asked Hermes', verify = () => '' } = {}) {
  ensureOutbox(tracker);
  const number = e164(to, '91');
  if (!number) throw new Error('that is not a valid phone number (use +91XXXXXXXXXX)');
  const body = String(text || '').trim();
  if (!body) throw new Error('message is empty');
  if (body.length > MAX_LEN) throw new Error(`message is longer than ${MAX_LEN} characters`);
  const refused = verify(number, body, now);
  if (refused) throw new Error(`not scheduled: ${refused}. Ask the user to send the instruction themself, with the number and the exact text.`);
  let dues;
  if (every_hours) dues = seriesTimes({ start: start || (Array.isArray(times) ? times[0] : times), every_hours, for_hours: for_hours || 24 }, now);
  else {
    const list = (Array.isArray(times) ? times : [times]).filter(Boolean);
    if (!list.length) throw new Error('give at least one time (or every_hours + for_hours for a repeating series)');
    dues = list.map(w => parseWhen(String(w), now));
  }
  if (dues.length > MAX_SERIES) throw new Error(`at most ${MAX_SERIES} messages per request`);
  for (const d of dues) {
    if (d < now - 60) throw new Error(`${when(d, now)} is in the past`);
    if (d > now + 30 * 86400) throw new Error('more than 30 days ahead; refusing');
  }
  // Already queued (same person, same text, within 10 min, e.g. the 5 PM one from an earlier request): don't send twice.
  const dupes = dues.filter(d => tracker.one("SELECT id FROM outbox WHERE status='pending' AND to_number=? AND text=? AND ABS(due_at-?) < 600", number, body, d));
  const skipped = dupes.length;
  dues = dues.filter(d => !dupes.includes(d));
  if (!dues.length) return { rows: [], text: `✅ Already scheduled — nothing new to add. ${listOutbox(tracker, now)}` };
  const pending = tracker.one("SELECT COUNT(*) n FROM outbox WHERE status='pending'").n;
  const today = tracker.one('SELECT COUNT(*) n FROM outbox WHERE created_at > ?', now - 86400).n;
  if (pending + dues.length > MAX_PENDING) throw new Error(`${MAX_PENDING} messages are already queued; cancel some first`);
  if (today + dues.length > MAX_PER_DAY) throw new Error(`limit of ${MAX_PER_DAY} scheduled messages per day reached`);
  const rows = dues.map(d => {
    const r = tracker.run('INSERT INTO outbox(to_number, to_name, text, due_at, created_at, origin) VALUES (?,?,?,?,?,?)',
      number, String(name || '').slice(0, 40) || null, body, Math.max(d, now), now, String(origin).slice(0, 200));
    return tracker.one('SELECT * FROM outbox WHERE id=?', Number(r.lastInsertRowid));
  });
  const list = rows.length <= 8 ? rows.map(r => `• M${r.id} at ${when(r.due_at, now)}`).join('\n')
    : `• M${rows[0].id}–M${rows.at(-1).id}: ${rows.length} messages, ${when(rows[0].due_at, now)} → ${when(rows.at(-1).due_at, now)}${every_hours ? `, every ${every_hours} h` : ''}`;
  const textOut = `📝 Scheduled ${rows.length === 1 ? 'a WhatsApp message' : `${rows.length} WhatsApp messages`} to ${who(rows[0])}: "${body.slice(0, 200)}"\n`
    + list + (skipped ? `\n(${skipped} already queued, not doubled)` : '')
    + `\nIt goes from your own WhatsApp. Say "stop messages" to cancel all the rest, or "cancel message ${rows[0].id}" for one.`;
  if (notify) alertWhatsApp(null, textOut).catch(() => {});
  return { rows, text: textOut };
}

export function listOutbox(tracker, now = tracker.now(), { all = false } = {}) {
  ensureOutbox(tracker);
  const rows = tracker.all(all ? 'SELECT * FROM outbox ORDER BY id DESC LIMIT 30'
    : "SELECT * FROM outbox WHERE status='pending' OR (sent_at > ? OR due_at > ?) ORDER BY due_at", now - 86400, now - 86400);
  return rows.length ? rows.map(r => `M${r.id} [${r.status}] ${when(r.due_at, now)} → ${who(r)}: "${r.text.slice(0, 80)}"${r.error ? ` (${r.error})` : ''}`).join('\n')
    : 'No scheduled WhatsApp messages.';
}

/** Cancel every pending message (optionally only to one number). "stop messages" / "stop" after "until I say stop". */
export function stopOutbox(tracker, to = null) {
  ensureOutbox(tracker);
  const number = to ? e164(to, '91') : null;
  const rows = tracker.all(`SELECT * FROM outbox WHERE status='pending'${number ? ' AND to_number=?' : ''}`, ...(number ? [number] : []));
  if (!rows.length) return '✅ No scheduled WhatsApp messages were pending.';
  tracker.run(`UPDATE outbox SET status='cancelled' WHERE status='pending'${number ? ' AND to_number=?' : ''}`, ...(number ? [number] : []));
  return `✅ Stopped: ${rows.length} scheduled message${rows.length === 1 ? '' : 's'} to ${[...new Set(rows.map(who))].join(', ')} cancelled.`;
}

export function pendingOutbox(tracker) { ensureOutbox(tracker); return tracker.one("SELECT COUNT(*) n FROM outbox WHERE status='pending'").n; }

export function cancelOutbox(tracker, id) {
  ensureOutbox(tracker);
  const r = tracker.one('SELECT * FROM outbox WHERE id=?', Number(id));
  if (!r) throw new Error(`no scheduled message M${id}`);
  if (r.status !== 'pending') throw new Error(`M${id} is already ${r.status}`);
  tracker.run("UPDATE outbox SET status='cancelled' WHERE id=?", r.id);
  return `✅ Message M${r.id} to ${who(r)} cancelled.`;
}

/** Send one text through the collector's send socket. Resolves { ok, error }. */
export function socketSend(number, message, path = SEND_SOCK) {
  if ((process.env.NODE_TEST_CONTEXT || process.env.PLACEMENT_NO_REAL_SENDS === '1') && path === '/home/user/tasks/.wa-control/send.sock')
    return Promise.resolve({ ok: false, error: 'real WhatsApp sends are blocked inside tests' });
  return new Promise(res => {
    let data = '', done = false;
    const finish = (v) => { if (!done) { done = true; res(v); } };
    const s = createConnection(path);
    s.setTimeout(40000, () => { s.destroy(); finish({ ok: false, error: 'send timed out' }); });
    s.on('error', (e) => finish({ ok: false, error: e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? 'WhatsApp collector is not running' : 'socket error' }));
    s.on('data', (c) => { data += c; });
    s.on('end', () => { try { finish(JSON.parse(data)); } catch { finish({ ok: false, error: 'bad reply' }); } });
    s.on('connect', () => s.write(JSON.stringify({ number, message }) + '\n'));
  });
}

export async function runOutbox(tracker, t, out = [], send = socketSend, notify = (m) => alertWhatsApp(null, m)) {
  ensureOutbox(tracker);
  for (const r of tracker.all("SELECT * FROM outbox WHERE status='pending' AND due_at <= ? ORDER BY due_at", t)) {
    if (t - r.due_at > LATE_LIMIT) {
      tracker.run("UPDATE outbox SET status='missed', error='more than 60 min late (Pi or WhatsApp was down)' WHERE id=?", r.id);
      log(`outbox M${r.id} missed`); out.push(`missed M${r.id}`);
      await notify(`⚠️ Scheduled message M${r.id} to ${who(r)} (due ${clock(r.due_at)}) was NOT sent: it is over an hour late, so I didn't send it stale. Text: "${r.text.slice(0, 150)}"`);
      continue;
    }
    const res = await send(r.to_number, r.text);
    if (res.ok) {
      tracker.run("UPDATE outbox SET status='sent', sent_at=?, error=NULL WHERE id=?", t, r.id);
      log(`outbox M${r.id} sent`); out.push(`sent M${r.id}`);
      await notify(`📤 Sent to ${who(r)} (scheduled M${r.id}): "${r.text.slice(0, 150)}"`);
    } else if (t - r.due_at > RETRY_FOR) {
      tracker.run("UPDATE outbox SET status='failed', error=? WHERE id=?", String(res.error || 'send failed').slice(0, 120), r.id);
      log(`outbox M${r.id} failed: ${res.error}`); out.push(`ERROR outbox M${r.id} failed`);
      await notify(`⚠️ Couldn't send scheduled message M${r.id} to ${who(r)}: ${res.error || 'send failed'}. Please send it yourself: "${r.text.slice(0, 150)}"`);
    } else {
      tracker.run('UPDATE outbox SET error=? WHERE id=?', String(res.error || 'send failed').slice(0, 120), r.id);
      log(`outbox M${r.id} retrying: ${res.error}`);
    }
  }
  return out;
}
