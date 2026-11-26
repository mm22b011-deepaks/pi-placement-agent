// Deterministic answers for the most common placement questions, so WhatsApp gets an instant crisp reply without
// an LLM turn. Returns '' when the message is not one of these (the gateway then hands it to Hermes as usual).
import { dayRange, IST_OFFSET_S } from './store.mjs';
import { digest, closingText, formsText, eventsText, freshnessNote, when, clock, shortCompany, changeText } from './jobs.mjs';
import { roomSchedule, eventsAtVenue, parseRoomQuery, bookings } from './rooms.mjs';
import { findCompanies, companyBrief } from './company.mjs';
import { creditsText, applicationsText } from './portal_details.mjs';

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const ELABORATE = /\b(why|how(?! many| much)|explain|elaborate|detailed|more info|compare|should i|which one|summar|split|breakdown)/i;

// 'today' | 'tomorrow' | 'YYYY-MM-DD' from free text; default today.
export function dateFrom(text, nowS) {
  const s = text.toLowerCase();
  if (/\b(yesterday|yday)\b/.test(s)) return 'yesterday';
  if (/\b(tomorrow|tmrw|tmr|kal)\b/.test(s)) return 'tomorrow';
  if (/\b(today|tonight|aaj)\b/.test(s)) return 'today';
  const local = new Date((nowS + IST_OFFSET_S) * 1000);
  const iso = (d) => d.toISOString().slice(0, 10);
  const dm = /\b(\d{1,2})(?:st|nd|rd|th)?\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/.exec(s)
    || /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s*(\d{1,2})(?:st|nd|rd|th)?\b/.exec(s);
  if (dm) {
    const [day, mon] = /^\d/.test(dm[1]) ? [Number(dm[1]), dm[2]] : [Number(dm[2]), dm[1]];
    let d = new Date(Date.UTC(local.getUTCFullYear(), MONTHS.indexOf(mon), day));
    if (d < new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate())) - 60 * 86400_000) d = new Date(Date.UTC(local.getUTCFullYear() + 1, MONTHS.indexOf(mon), day));
    return iso(d);
  }
  const wd = DAYS.findIndex(d => new RegExp(`\\b${d.slice(0, 3)}(${d.slice(3)})?\\b`).test(s));
  if (wd >= 0) {
    let add = (wd - local.getUTCDay() + 7) % 7;
    if (add === 0 && /\bnext\b/.test(s)) add = 7;
    return iso(new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + add)));
  }
  return null;
}

export function answer(tracker, message, t = tracker.now(), opts = {}) {
  const out = rawAnswer(tracker, message, t, opts);
  if (!out) return '';
  const note = freshnessNote(tracker, t);
  return note ? `${out}\n${note}` : out;
}

const GREETING = /^\s*((hi+|hello|hey+|hii+|yo|hermes|bro|pls|please|ok|okay|so|and|also|tell me|can you( please)? tell me|could you tell me|let me know)\b[\s,!.:-]*)+/i;
// Bare building codes recognised without a room number (2-letter department codes need a number: "ED 207").
const KNOWN_BUILDINGS = 'crc|rmn|rjn|oat|icsr|hsb|clt|nac|bsb|esb|msb|csb|dcf|sac';
const NOT_ROOM_WORD = new Set(['the', 'at', 'in', 'on', 'by', 'to', 'for', 'and', 'or', 'of', 'is', 'jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec', 'top', 'lpa', 'ctc', 'pm', 'am', 'rs', 'inr', 'usd', 'cgpa', 'sl', 'no', 'e', 'my', 'me', 'i', 'next', 'last', 'after', 'before', 'till', 'until', 'by']);
// "CRC 101", "ED207", "rmn-105" (2-4 letters + 3 digits), or a known building code alone ("crc", "rmn").
const ROOM = { exec(text) {
  for (const m of text.matchAll(/\b([a-z]{2,4})\s*-?\s*(\d{3})\b/gi)) if (!NOT_ROOM_WORD.has(m[1].toLowerCase())) return m;
  return new RegExp(`\\b(${KNOWN_BUILDINGS})\\b()`, 'i').exec(text);
} };
const OCCUPANCY = /\b(free|full|busy|booked|occupied|available|availability|vacant|empty|in use|taken)\b/;

// Shorthand / typos / Hinglish -> canonical words (whole tokens only).
const SHORTHAND = { '2day': 'today', tdy: 'today', tday: 'today', '2moro': 'tomorrow', '2mrw': 'tomorrow', '2mro': 'tomorrow', tmrw: 'tomorrow', tmr: 'tomorrow',
  tmrow: 'tomorrow', tomo: 'tomorrow', tommorow: 'tomorrow', tomorow: 'tomorrow', tommorrow: 'tomorrow', exm: 'exam', exms: 'exams', examz: 'exams', tst: 'test', tsts: 'tests',
  whts: 'whats', wht: 'what', wat: 'what', wats: 'whats', sched: 'schedule', schdule: 'schedule', shedule: 'schedule', schedul: 'schedule', frm: 'form', frms: 'forms',
  dedline: 'deadline', deadlin: 'deadline', regs: 'registrations', reg: 'registration', intrview: 'interview', interveiw: 'interview', ppts: 'ppts',
  aaj: 'today', kal: 'tomorrow', mera: 'my', meri: 'my', mere: 'my', mujhe: 'me', kab: 'when', kahan: 'where', kaha: 'where', kya: 'what', kaun: 'which', konsa: 'which', konse: 'which' };
const HINGLISH_FILLER = 'hai hain ka ki ke ko se me mein bhi aur kitne kitni wala wali wale abhi'.split(' ');
const normalize = (s) => s.replace(/[a-z0-9]+/g, w => SHORTHAND[w] || w);

// The fast path only answers when it understood EVERY word: anything else (a company it doesn't know, "check the group",
// "why", a follow-up) goes to Hermes, which has the conversation history and all tools. Better slow than wrong.
const VOCAB = new Set(`is are am was were be been the a an any all there which what whats when where who at in on for of to from me my mine
i im have has had do does did company companies firm firms today tomorrow tonight yesterday and or place places venue venues room rooms timing timings time times
slot slots list show give tell pls please plz now upcoming next this week weekend weekends day days how nearest soonest closest scheduled happening going campus every it its with by
them those these u you can could will would get kindly ok okay so also about anything info status latest new up coming few
free full busy booked occupied available availability vacant empty use taken exam exams test tests ppt ppts interview interviews gd gds
oa oas assessment assessments event events schedule plan agenda pending unfilled filled left forms form fill closing close closes closed
deadline deadlines last date dates registration registrations register apply due open st nd rd th yday am pm noon midnight currently external update updates applied applications application offer offers credit credits remaining balance spent used much many shortlist shortlists shortlisted anywhere result results got ${HINGLISH_FILLER.join(' ')}
jan feb mar apr may jun jul aug sep oct nov dec january february march april june july august september october november december
mon tue wed thu fri sat sun monday tuesday wednesday thursday friday saturday sunday`.split(/\s+/));
// Extra words that are fine when a company is named ("check the navi placement group", "navi firm's exams").
const COMPANY_VOCAB = new Set('firm firms company companies check group groups placement placements chat chats whatsapp related regarding round rounds shortlist shortlisted shortlists result results update updates link links online offline mode duration long extended extension extend ctc package packages salary pay stipend location locations eligibility eligible details detail credits credit bond medical requirement requirements cgpa cutoff criteria job jd role roles profile profiles offer'.split(' '));
const tokensOf = (s) => s.toLowerCase().replace(/[’']s\b/g, '').replace(/([a-z])(\d)/g, '$1 $2').replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
const understood = (s, extra = []) => {
  const ok = new Set(extra.flatMap(tokensOf));
  return tokensOf(s).every(w => VOCAB.has(w) || ok.has(w) || /^\d{1,4}$/.test(w) || /^\d{1,2}(st|nd|rd|th)$/.test(w));
};
// A clock time in the question ("at 7 pm", "7:30pm", "noon", "now") -> seconds since IST midnight; null if none.
const CLOCK = /\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)\b|\b(noon|midnight)\b|\b(now|right now|currently)\b/;
function clockFrom(s, t) {
  const m = CLOCK.exec(s);
  if (!m) return null;
  if (m[5]) return { now: true };
  if (m[4]) return { sec: m[4] === 'noon' ? 12 * 3600 : 0 };
  const h = Number(m[1]) % 12 + (m[3] === 'pm' ? 12 : 0);
  return { sec: h * 3600 + Number(m[2] || 0) * 60 };
}
// "this week", "upcoming", "next 3 days", "coming days" -> number of days (incl. today); 0 = single day.
function spanDays(s) {
  const n = /\bnext\s+(\d{1,2})\s+days?\b/.exec(s);
  if (n) return Math.min(14, Number(n[1]) + 1);
  if (/\b(this week|week|upcoming|coming days|next few days|few days|coming up)\b/.test(s)) return 7;
  return 0;
}
const KINDS = [['ppt', /\bppts?\b|pre[- ]?placement/], ['interview', /\binterviews?\b/], ['gd', /\bgds?\b|group discussion/], ['test', /\b(exams?|tests?|oas?|assessments?)\b/]];
// Explicit kinds asked for; null = all ("events", "what's happening", "exams" also covers 'other').
function kindsFrom(s) {
  const k = KINDS.filter(([, re]) => re.test(s)).map(([k]) => k);
  if (!k.length) return null;
  if (k.includes('test')) return new Set(['test', 'other', 'ppt', 'interview', 'gd']); // "exams" casually covers everything
  return new Set(k);
}
const KIND_LABEL = { ppt: 'PPTs', interview: 'interviews', gd: 'GDs' };
const kindLabel = (kinds) => !kinds || kinds.has('test') ? 'tests/PPTs' : [...kinds].map(k => KIND_LABEL[k] || k).join('/');

function rawAnswer(tracker, message, t, opts = {}) {
  const original = String(message || '').trim();
  if (!original || original.length > 160) return '';
  // Credits are one fixed fact set (balance + where they went): answer even "explain the split of my credits".
  if (/\bcredits?\b/i.test(original) && !/\b(why|should|if i|what if|will i)\b/i.test(original) && !findCompanies(tracker, original.toLowerCase(), opts).length) return creditsText(tracker, t);
  if (ELABORATE.test(original)) return '';
  const s = normalize(original.toLowerCase().replace(GREETING, '').replace(/[?!.]+$/, '').trim());
  if (!s) return '';
  // Statements and instructions ("i applied to stripe", "skip navi", "remind me…") are for Hermes to act on, not questions.
  if (/^(i\s+(have\s+|just\s+|already\s+)?(applied|filled|registered|submitted|attended|gave|wrote|got|am not|'m not|dont|don't|do not|won't|will not)|i'm not|skip|stop|mark|remind|cancel|set|add|remove|delete|undo|don't|dont|please (mark|skip|remind))\b/.test(s)) return '';
  // "this weekend" / "weekend": the coming Saturday+Sunday (today if it is already the weekend).
  const weekend = /\bweekend\b/.test(s);
  const date = weekend ? (() => { const d = new Date((t + IST_OFFSET_S) * 1000); const add = d.getUTCDay() === 0 ? -1 : (6 - d.getUTCDay()); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + add)).toISOString().slice(0, 10); })() : dateFrom(s, t);
  const days = weekend ? 2 : date ? 0 : spanDays(s);
  const label = (d) => d === 'today' || !d ? 'today' : d === 'tomorrow' ? 'tomorrow' : d;
  const clockQ = clockFrom(s, t);
  const kinds = kindsFrom(s);
  const mine = /\b(my|mine|i have|am i|do i|for me|i got)\b/.test(s);
  // A named company: its own card (all dates), never the campus-wide list.
  const companies = findCompanies(tracker, s, opts);
  if (companies.length) {
    if (companies.length > 2 || !understood(s, [...companies.map(c => c.term), ...COMPANY_VOCAB])) return '';
    const focus = /\b(deadline|clos|last date|regist|apply|form|link|shortlist|result|status|applied|extend|ctc|package|salary|pay|stipend|location|eligib|detail|credit|bond|job|role|profile|offer)/.test(s) && !kinds ? 'roles' : 'events';
    const extras = /\b(bond|medical|eligib\w*|requirements?|cgpa|cutoff|criteria)\b/.test(s);
    return companies.map(c => companyBrief(tracker, c, t, { ...opts, focus, extras })).join('\n\n');
  }
  const room = ROOM.exec(s);
  if (!understood(s, room ? [room[1], room[2] || ''] : [])) return '';
  // Day window for list answers: one day, or `days` days from today.
  const [from0, to0] = dayRange(date || 'today', t);
  const from = from0, to = days ? from0 + days * 86400 - 1 : to0;
  const rangeLabel = weekend ? 'this weekend' : days ? (days === 7 ? 'next 7 days' : `next ${days} days`) : label(date);

  // Rooms: "is CRC 101 free today", "crc 101 at 7 pm", "ed 207 schedule", "rmn tomorrow".
  if (room) {
    const rest = tokensOf(s).filter(w => !VOCAB.has(w) || ['free', 'full', 'busy', 'booked', 'schedule', 'timings', 'timing', 'slots', 'available', 'availability', 'happening'].includes(w))
      .filter(w => w !== room[1].toLowerCase() && w !== room[2] && !/^\d+$/.test(w));
    const asksRoom = OCCUPANCY.test(s) || /\b(schedule|timings?|slots?|bookings?|happening|what'?s? (on|in|at))\b/.test(s) || !rest.length && !kinds;
    if (asksRoom) {
      const venue = `${room[1]} ${room[2] || ''}`.trim();
      const r = roomSchedule(tracker, venue, date || 'today', t);
      if (!clockQ) return r.text;
      const [dayStart] = dayRange(date || 'today', t);
      const at = clockQ.now ? t : dayStart + clockQ.sec;
      const hit = [...r.busy, ...r.maybe].filter(b => b.start <= at && (b.end || b.start + 3600) > at);
      const head = hit.length
        ? `At ${clock(at)}: ${r.busy.some(b => hit.includes(b)) ? 'booked' : 'maybe booked'} — ${hit.map(b => `${shortCompany(b.company)} ${b.kind === 'ppt' ? 'PPT' : b.kind} ${clock(b.start)}–${b.end ? clock(b.end) : '?'}${r.busy.includes(b) ? '' : ` (venue "${b.venue}")`}`).join('; ')}`
        : `At ${clock(at)}: no placement booking`;
      return `${head}\n${r.text}`;
    }
  }
  // Any other time-of-day filter ("tests after 6 pm") -> Hermes.
  if (clockQ) return '';

  // Credits: "how many credits do i have", "remaining credits", "credits left".
  if (/\bcredits?\b/.test(s)) return creditsText(tracker, t);
  // Open registrations: "companies open for registration", "which companies can i apply to", "not registered yet".
  if (/\b(open|can i (apply|register)|not (yet )?registered|available)\b/.test(s) && /\b(regist|apply|compan)/.test(s)) {
    const rows = tracker.all(`SELECT * FROM opportunities WHERE status='open' AND portal_state='Register' AND reg_deadline > ? ORDER BY reg_deadline, company`, t).map(o => tracker.present(o));
    if (!rows.length) return '📝 No open portal registrations you haven\'t done.';
    const lines = rows.slice(0, 12).map(o => `• ${when(o.deadline_ts, t)} ${o.short_id} ${shortCompany(o.company)} · ${o.role || 'role n/a'}${o.ctc ? ` · ${o.ctc.slice(0, 30)}` : ''}${o.form_kind === 'external' ? ' · +external form' : ''}`);
    if (rows.length > 12) lines.push(`(+${rows.length - 12} more)`);
    return `📝 Open for registration (not registered yet), closing soonest first\n${lines.join('\n')}`;
  }
  // Applications: "how many companies have i applied to", "companies i applied to", "where am i shortlisted", "any offers".
  if ((/\b(applied|applications?|offers?)\b/.test(s) || /\b(did|have) i apply\b/.test(s)) && !/\bupdates?\b|\btoday\b|\bnew\b/.test(s) || /\b(where|which).*\bshortlisted\b/.test(s)) return applicationsText(tracker, t);
  // Shortlists: "any shortlist updates", "did i get shortlisted anywhere", "shortlists today".
  if (/\bshortlist|\bresults?\b/.test(s)) {
    const since = date === 'today' || !date ? t - 72 * 3600 : from;
    const ch = tracker.all('SELECT * FROM portal_changes WHERE at >= ? ORDER BY at DESC LIMIT 12', since)
      .map(c => `• ${when(c.at, t)} ${changeText(c)}`);
    const yes = tracker.all('SELECT company, role, fields FROM portal_applications ORDER BY company').map(a => {
      const f = Object.entries(JSON.parse(a.fields || '{}')).filter(([k, v]) => /SL$/.test(k) && /^(yes|y|shortlisted)$/i.test(String(v).trim())).map(([k]) => k.replace(' SL', ''));
      return f.length ? `• ${shortCompany(a.company)}${a.role ? ' · ' + a.role : ''} — ${f.join(', ')} shortlist` : null;
    }).filter(Boolean);
    const snap = tracker.kvGet('portal_last_snapshot_at') || tracker.kvGet('portal_sync_at');
    return [`🔔 Portal changes (${date && date !== 'today' ? label(date) : 'last 72 h'})`, ...(ch.length ? ch : ['• none']),
      `Shortlisted (portal applied list):`, ...(yes.length ? yes : ['• none yet']), snap ? `(portal checked ${when(snap, t)})` : ''].filter(Boolean).join('\n');
  }
  if (/\b(pending|unfilled|not filled|left|to fill|have to fill|need to fill)\b.*\bforms?\b|\bforms?\b.*\b(pending|left|to fill|unfilled)\b|^(any )?(external )?forms?( pending| today| left)?$/.test(s)) {
    return `📝 Pending forms\n${formsText(tracker.pendingForms(t), t)}`;
  }
  // "next deadline", "nearest deadline": the next few closes from now, any day.
  if (/\b(next|nearest|soonest|upcoming|closest)\b.*\b(deadlines?|clos\w*)\b/.test(s) && !date && !kinds) {
    const items = tracker.schedule({ from: t, to: t + 14 * 86400 }).filter(i => i.type === 'registration_closes').slice(0, 5);
    return `⏳ Next deadlines\n${items.map(i => closingText([i], t).replace(/^• /, `• ${when(i.at, t).replace(/ \d{1,2}:\d{2} [AP]M$/, '')} `)).join('\n') || 'Nothing closes in the next 14 days.'}`;
  }
  if (/\b(clos|deadline|last date|registration|register|apply by|due)/.test(s) && !kinds) {
    const items = tracker.schedule({ from: days ? Math.max(from, t) : from, to }).filter(i => i.type === 'registration_closes');
    if (!days) return `⏳ Closing ${label(date || 'today')}\n${closingText(items, (date || 'today') === 'today' ? t : from)}`;
    const byDay = new Map();
    for (const i of items) { const d = when(i.at, t).replace(/ \d{1,2}:\d{2} [AP]M$/, ''); if (!byDay.has(d)) byDay.set(d, []); byDay.get(d).push(i); }
    const lines = [];
    for (const [d, list] of byDay) lines.push(`${d}:`, ...closingText(list, t).split('\n'));
    const cut = lines.length > 30 ? [...lines.slice(0, 28), `(+${items.length - lines.slice(0, 28).filter(l => l.startsWith('• ')).length} more — ask "closing <day>")`] : lines;
    return `⏳ Closing ${weekend ? rangeLabel : `in the ${rangeLabel}`}\n${cut.join('\n') || 'Nothing closes.'}`;
  }
  // Room/building + exam words: "which exams are there today at CRC", "tests in RMN tomorrow".
  if (room && (kinds || /\b(events?|happening|what)\b/.test(s))) {
    const venue = `${room[1]} ${room[2] || ''}`.trim();
    const winTo = date ? to : days ? to : from + 7 * 86400;
    const ev = eventsAtVenue(tracker, venue, date ? from : Math.max(from, t - 3600), winTo)
      .filter(b => !kinds || kinds.has(b.kind))
      .map(b => ({ company: b.company, kind: b.kind, start_ts: b.start, venue: b.venue, mode: b.mode }));
    return `📍 ${venue.toUpperCase()}${weekend ? ` · ${rangeLabel}` : date ? ` · ${label(date)}` : ` · ${days ? rangeLabel : 'next 7 days'}`}\n${eventsText(ev, t)}`;
  }
  const own = new Set(tracker.all("SELECT ext_id FROM events WHERE ext_id LIKE 'portal:%'").map(r => r.ext_id));
  const star = (b) => own.has(b.ext_id) ? '★ ' : '';
  // "next test", "when is my next exam": the next few of the user's events.
  if (/\bnext\b/.test(s) && !/\bnext\s+(\d+\s+)?(days?|week)\b/.test(s) && (kinds || /\b(event|thing|up)\b/.test(s))) {
    const ev = tracker.all("SELECT * FROM events WHERE status != 'cancelled' AND COALESCE(end_at, start_at + 3600) > ? ORDER BY start_at LIMIT 40", t)
      .filter(e => !kinds || kinds.has(e.kind)).slice(0, 3);
    if (!ev.length) return `Nothing upcoming on your schedule.`;
    const lines = ev.map(e => `• ${star(e)}${when(e.start_at, t)} ${shortCompany(e.company)} ${e.kind === 'ppt' ? 'PPT' : e.kind} · ${e.venue || e.mode || 'venue TBA'}`);
    return `⏭️ Next on your schedule\n${lines.join('\n')}${ev.some(e => own.has(e.ext_id)) ? '\n★ = on your portal schedule' : ''}`;
  }
  // The user's own tests: "my tests", "my exams tomorrow", "do i have any test today", "my tests this week".
  if (mine && kinds) {
    const winFrom = !date || date === 'today' ? Math.max(from, t - 1800) : from;
    const winTo = date ? to : days ? to : from + 7 * 86400 - 1;
    const ev = tracker.all("SELECT * FROM events WHERE status != 'cancelled' AND start_at BETWEEN ? AND ? ORDER BY start_at", winFrom, winTo).filter(e => kinds.has(e.kind));
    const lbl = weekend ? rangeLabel : date ? label(date) : days ? rangeLabel : 'next 7 days';
    if (!ev.length) return `No ${kindLabel(kinds)} on your schedule ${date && !weekend ? lbl : weekend ? lbl : `in the ${lbl}`}.`;
    const lines = ev.map(e => `• ${star(e)}${e.start_date_only ? when(e.start_at, t).replace(/ \d{1,2}:\d{2} [AP]M$/, '') + ' (time TBA)' : when(e.start_at, t)} ${shortCompany(e.company)} ${e.kind === 'ppt' ? 'PPT' : e.kind === 'other' ? '' : e.kind} · ${e.venue || e.mode || 'venue TBA'}`.replace(/  +/g, ' '));
    return `📅 Your ${kindLabel(kinds)} · ${lbl}\n${lines.join('\n')}${ev.some(e => own.has(e.ext_id)) ? '\n★ = on your portal schedule (others are from chats)' : ''}`;
  }
  // Campus-wide: "which exams are there today and which place", "all tests tomorrow", "ppt today", "tests this week".
  if (kinds || /\b(all|every|campus)\b.*\bevents?\b/.test(s)) {
    const d = date || 'today';
    const isToday = d === 'today' && !days;
    const all = bookings(tracker, from, to).filter(b => b.start >= from && (!kinds || kinds.has(b.kind)));
    const upcoming = all.filter(b => (days ? true : !isToday) || (b.end || b.start + 3600) > t).filter(b => !days || (b.end || b.start + 3600) > t);
    const earlier = all.length - upcoming.length;
    const items = upcoming.slice(0, 25).map(b => ({ company: b.company, kind: b.kind, start_ts: b.start, venue: b.venue, mode: b.mode }));
    const lines = eventsText(items, t).split('\n').map((l, i) => upcoming[i] && own.has(upcoming[i].ext_id) ? l.replace(/^• /, '• ★ ') : l);
    if (!items.length) lines.splice(0, lines.length, `No ${days ? '' : 'more '}placement ${kindLabel(kinds)} ${weekend ? rangeLabel : days ? `in the ${rangeLabel}` : label(d)}.`);
    if (upcoming.length > 25) lines.push(`(+${upcoming.length - 25} more)`);
    if (earlier && isToday) lines.push(`(${earlier} earlier today)`);
    if (upcoming.some(b => own.has(b.ext_id))) lines.push('★ = on your schedule');
    return `🗓️ Placement ${kindLabel(kinds)} ${days ? `· ${rangeLabel}` : label(d)}\n${lines.join('\n')}`;
  }
  // The user's day: "my schedule tomorrow", "am i free today", "do i have anything today", "what's on today".
  if (/\b(schedule|my day|plan|agenda|what('?s| is)? (on|up)|anything|am i (free|busy)|do i have|what do i have|busy)\b|^(today|tomorrow|yesterday) what\b|^what (today|tomorrow)\b/.test(s) && s.split(/\s+/).length <= 10) {
    if (days) return '';
    const d = date || 'today';
    const others = bookings(tracker, from, to).filter(b => b.start >= from && b.source === 'portal').length;
    const mineText = digest(tracker, { date: d, t }) || `Nothing scheduled for you ${label(d)}.`;
    return others ? `${mineText}\n(${others} placement tests/PPTs on campus ${label(d)} — ask "all exams ${label(d)}")` : mineText;
  }
  return '';
}
