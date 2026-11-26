// "Why did I get a call now / at 7:07?" — finds the call(s) placed around that time and says exactly why each rang:
// which exam and reminder stage, which group watch or shortlist alert, or which request of the user, plus redials.
import { parseTime } from './store.mjs';
import { examWhy, customWhy } from './calls.mjs';

const IST = 19800;
const hm = (ts) => new Date((ts + IST) * 1000).toISOString().slice(11, 16);
const day = (ts) => new Date((ts + IST) * 1000).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const at = (ts) => `${day(ts)} ${hm(ts)}`;

// "now" / "last" / "7:07" / "7:07 am" / "19:07" / "yesterday 7pm" / "YYYY-MM-DD HH:MM" → a target time (latest past match).
export function targetTime(when, now) {
  const w = String(when || 'now').trim().toLowerCase();
  if (!w || /^(now|just now|last|latest|recent|this)$/.test(w)) return { ts: now, latest: true };
  const m = /^(?:(yesterday|today)\s+)?(?:at\s+)?(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?$/.exec(w);
  if (m) {
    let h = Number(m[2]); const min = Number(m[3] || 0);
    if (m[4] === 'pm' && h < 12) h += 12;
    if (m[4] === 'am' && h === 12) h = 0;
    const today = new Date((now + IST) * 1000).toISOString().slice(0, 10);
    let ts = Math.floor(Date.parse(`${today}T${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}:00+05:30`) / 1000);
    // After midnight "yesterday" may be the calendar day before or the day before the user's still-running "today".
    if (m[1] === 'yesterday') { ts -= 86400; if (new Date((now + IST) * 1000).getUTCHours() < 5) return { ts, alt: ts - 86400 }; }
    else if (ts > now + 300) ts -= 86400;                                  // "7:07" asked at 01:00 → yesterday 7:07
    // No am/pm and no match in the morning: the user may mean the evening (and vice versa) — try both.
    return { ts, alt: !m[4] && h < 12 ? ts + 12 * 3600 <= now + 300 ? ts + 12 * 3600 : ts - 12 * 3600 : null };
  }
  const p = parseTime(when);
  if (p?.ts) return { ts: p.ts };
  throw new Error('say "now", a time like 7:07 / 7:07 pm, or YYYY-MM-DD HH:MM');
}

export function explainCalls(tracker, { when } = {}, now = tracker.now()) {
  const target = targetTime(when, now);
  const win = target.latest ? 3 * 3600 : 20 * 60;
  const pick = (ts) => {
    const exam = tracker.all('SELECT * FROM calls WHERE placed_at BETWEEN ? AND ? ORDER BY placed_at', ts - win, ts + (target.latest ? 60 : win));
    const custom = tracker.all("SELECT * FROM custom_calls WHERE COALESCE(placed_at, due_at) BETWEEN ? AND ? AND channel != 'wa' AND status != 'cancelled' ORDER BY COALESCE(placed_at, due_at)", ts - win, ts + (target.latest ? 60 : win));
    return { exam, custom };
  };
  let found = pick(target.ts), shown = target.ts;
  if (!found.exam.length && !found.custom.length && target.alt) { found = pick(target.alt); shown = target.alt; }
  if (!found.exam.length && !found.custom.length) {          // nothing there: show the most recent calls instead
    found = { exam: tracker.all('SELECT * FROM calls WHERE placed_at <= ? ORDER BY placed_at DESC LIMIT 3', now).reverse(),
      custom: tracker.all("SELECT * FROM custom_calls WHERE placed_at IS NOT NULL AND placed_at <= ? AND channel != 'wa' ORDER BY placed_at DESC LIMIT 3", now).reverse() };
    found.none = true;
  }
  const items = [];
  for (const c of found.exam) {
    const events = JSON.parse(c.event_ids || '[]').map(id => tracker.one('SELECT * FROM events WHERE id=?', id)).filter(Boolean);
    const redial = c.attempt > 1 ? `redial ${c.attempt} of 3 (previous attempt not answered)` : 'first attempt';
    // A first attempt for a stage that already rang, or for an earlier stage after a later one: the exam's time was
    // edited in between (each change re-arms the reminders). Say so — that is the real "why" of the extra call.
    const before = tracker.all('SELECT stage, attempt FROM calls WHERE event_ids=? AND placed_at < ? AND sid IS NOT NULL', c.event_ids, c.placed_at);
    const rearmed = c.attempt === 1 && before.some(b => b.stage <= c.stage);
    items.push({ at: c.placed_at, type: 'exam reminder', rearmed,
      text: `📞 ${at(c.placed_at)}${rearmed ? ' · (extra: re-armed after a time change)' : ''} · ${events.length ? examWhy(tracker, events, c.stage) : 'exam reminder (event since removed)'} · ${redial} · ${c.status}` });
  }
  for (const c of found.custom) {
    const t = c.placed_at || c.due_at;
    const redial = c.attempt > 1 ? ` · redialled (${c.attempt} attempts)` : '';
    items.push({ at: t, type: 'requested/alert',
      text: `📞 ${at(t)} · ${customWhy(c)} · said: "${String(c.message).slice(0, 160)}"${c.to_number ? ' · to another number' : ''}${redial} · ${c.status}` });
  }
  items.sort((a, b) => a.at - b.at);
  if (items.some(i => i.rearmed)) items.push({ at: Infinity, text: '⚠️ Some of these were extra calls: the exam\'s start time was changed in between (a chat message said a different time than the portal), which re-armed the reminders. Since 23 Nov a chat time within 30 min of the portal slot no longer moves it, and the same exam never rings twice within 15 min.' });
  const head = found.none ? `No call found around ${target.latest ? 'now' : at(shown)}. Most recent calls:` : `Calls around ${target.latest ? 'now' : at(shown)}:`;
  return { text: [head, ...items.map(i => i.text)].join('\n'), calls: items.length };
}
