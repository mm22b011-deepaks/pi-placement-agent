// Room occupancy from placement schedules: "is CRC 101 free today?", "exams at RMN tomorrow".
// Venue strings on the portal are free text: "CRC 102, 103, 202", "CRC 201 to 205, 304, 305", "RJN FULLRMN FULLCRC 201 to 205".
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { dayRange, ist, canonicalCompanyKey, vaguerVenue } from './store.mjs';

export const ARCHIVE_DB = '/home/user/tasks/wa-placements/data/placements.db';
// Safety net for extraction misses: recent group messages that mention the room (read-only, scoped archive).
export function chatMentions(q, from, to, path = process.env.PLACEMENT_ARCHIVE_DB || ARCHIVE_DB) {
  if (!existsSync(path)) return [];
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const num = q.room ? q.room.split(' ')[1] : null;
    const re = num ? new RegExp(`\\b${q.building}\\s*-?\\s*${num}\\b`, 'i') : new RegExp(`\\b${q.building}\\b`, 'i');
    const like = `%${q.building.toLowerCase()}%`;
    return db.prepare(`SELECT m.timestamp, m.text, g.name AS group_name FROM messages m JOIN groups g ON g.jid=m.jid
      WHERE m.timestamp BETWEEN ? AND ? AND lower(m.text) LIKE ? ORDER BY m.timestamp DESC LIMIT 200`).all(from - 2 * 86400, to, like)
      .filter(m => re.test(m.text)).slice(0, 3);
  } catch { return []; } finally { try { db?.close(); } catch {} }
}
import { clock, shortCompany } from './jobs.mjs';

const NOT_BUILDING = new Set(['TO', 'AND', 'FULL', 'ALL', 'ROOM', 'ROOMS', 'HALL', 'NO', 'ONLINE', 'LINK', 'ZOOM', 'MEET', 'TEAMS', 'THE', 'OF', 'IN', 'AT', 'FLOOR', 'GROUND', 'BLOCK', 'LAB', 'LABS']);

// -> { rooms: Set('CRC 101'), full: Set('RMN'), unspecified: Set('CRC'), online }
export function parseVenue(venue) {
  const out = { rooms: new Set(), full: new Set(), unspecified: new Set(), online: false };
  if (!venue) return out;
  const s = String(venue).toUpperCase().replace(/FULL(?=[A-Z])/g, 'FULL ').replace(/([A-Z])(\d)/g, '$1 $2');
  if (/\b(ONLINE|ZOOM|MEET|TEAMS|HTTPS?:)/.test(s)) out.online = true;
  const tokens = s.match(/[A-Z]+|\d+|-/g) || [];
  let building = null, hadRoom = false;
  const close = () => { if (building && !hadRoom && !out.full.has(building)) out.unspecified.add(building); };
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (/^[A-Z]+$/.test(tk) && tk.length >= 2 && tk.length <= 6 && !NOT_BUILDING.has(tk)) { close(); building = tk; hadRoom = false; continue; }
    if ((tk === 'FULL' || tk === 'ALL') && building) { out.full.add(building); out.unspecified.delete(building); hadRoom = true; continue; }
    if (/^\d+$/.test(tk) && building) {
      const a = Number(tk);
      const isRange = (tokens[i + 1] === 'TO' || tokens[i + 1] === '-') && /^\d+$/.test(tokens[i + 2] || '');
      if (isRange) {
        const b = Number(tokens[i + 2]);
        if (b >= a && b - a <= 50) for (let n = a; n <= b; n++) out.rooms.add(`${building} ${n}`);
        i += 2;
      } else out.rooms.add(`${building} ${a}`);
      hadRoom = true;
    }
  }
  close();
  return out;
}

// Query "crc 101" | "crc" -> { building, room|null }
export function parseRoomQuery(q) {
  const m = /\b([a-z]{2,6})\s*-?\s*(\d{2,4})?\b/i.exec(String(q || '').trim());
  if (!m) return null;
  return { building: m[1].toUpperCase(), room: m[2] ? `${m[1].toUpperCase()} ${Number(m[2])}` : null };
}

// 'yes' | 'maybe' | null
export function matches(venue, query) {
  const v = parseVenue(venue);
  if (!query.room) return v.rooms.size && [...v.rooms].some(r => r.startsWith(query.building + ' ')) || v.full.has(query.building) || v.unspecified.has(query.building) ? 'yes' : null;
  if (v.rooms.has(query.room) || v.full.has(query.building)) return 'yes';
  if (v.unspecified.has(query.building)) return 'maybe';
  return null;
}

const label = { test: 'test', interview: 'interview', ppt: 'PPT', gd: 'GD', deadline: 'deadline', other: '' };
const title = shortCompany;

// All known placement bookings overlapping [from, to]: the portal's full schedule + tracked events (WhatsApp/my schedule).
export function bookings(tracker, from, to) {
  // Tracked events first (they carry chat venue updates, e.g. "CRC 101 102 103" where the portal says "CRC"),
  // then portal Full Schedule rows for everything not already tracked.
  const rows = [];
  for (const e of tracker.all("SELECT * FROM events WHERE status != 'cancelled' AND start_at <= ? AND COALESCE(end_at, start_at + 3600) >= ?", to, from))
    rows.push({ company: e.company, company_key: e.company_key, kind: e.kind, start: e.start_at, end: e.end_at, venue: e.venue, mode: e.mode, source: 'tracked', ext_id: e.ext_id });
  for (const r of tracker.all('SELECT * FROM schedule_all WHERE start_at <= ? AND COALESCE(end_at, start_at + 3600) >= ?', to, from)) {
    const ext = `portal:${r.ext_id}`;
    const key = canonicalCompanyKey(r.company);
    const dup = rows.find(x => x.ext_id === ext || (x.kind === r.kind && Math.abs(x.start - r.start_at) <= 1800 && x.company_key === key));
    if (dup) { if (!dup.venue || vaguerVenue(dup.venue, r.venue)) dup.venue = r.venue; dup.end ??= r.end_at; dup.mode ??= r.mode; dup.source = 'portal'; continue; }
    rows.push({ company: r.company, company_key: key, kind: r.kind, start: r.start_at, end: r.end_at, venue: r.venue, mode: r.mode, source: 'portal', ext_id: ext });
  }
  return rows.sort((a, b) => a.start - b.start);
}

const span = (b) => `${clock(b.start)}–${b.end ? clock(b.end) : '?'}`;

export function roomSchedule(tracker, venueQuery, date = 'today', t = tracker.now(), opts = {}) {
  const q = parseRoomQuery(venueQuery);
  if (!q) return { text: `Couldn't read a room from "${venueQuery}". Try e.g. "CRC 101".`, busy: [], maybe: [] };
  const [from, to] = dayRange(date, t);
  // Count a booking for this day if it starts today, or spills into the 8 AM-midnight window (not just past midnight).
  const all = bookings(tracker, from, to).filter(b => (b.mode !== 'online' || b.venue) && (b.start >= from || (b.end || b.start + 3600) > from + 8 * 3600));
  const busy = [], maybe = [];
  for (const b of all) {
    const m = matches(b.venue, q);
    if (m === 'yes') busy.push(b); else if (m === 'maybe') maybe.push(b);
  }
  const name = q.room || q.building;
  const dayLabel = ['today', 'tomorrow', 'yesterday'].includes(date) ? date : ist(from).slice(0, 10);
  const line = (b) => `• ${span(b)} ${title(b.company)} ${label[b.kind] || ''}`.trimEnd() + (b.venue && b.venue.toUpperCase() !== name ? ` (${b.venue})` : '');
  const lines = [`🏫 ${name} · ${dayLabel}`];
  if (busy.length) lines.push('Booked:', ...busy.map(line)); else lines.push('Booked: none in placement schedules');
  if (maybe.length && q.room) lines.push(`Maybe (only "${q.building}" given, room not stated):`, ...maybe.map(line));
  if (q.room) {
    // Gaps between 8 AM and midnight with no placement booking (definite or maybe).
    const dayStart = from + 8 * 3600, dayEnd = to + 1;
    const iv = [...busy, ...maybe].map(b => [Math.max(b.start, dayStart), Math.min(b.end || b.start + 3600, dayEnd)]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
    const gaps = [];
    let cur = date === 'today' ? Math.max(dayStart, Math.floor(t / 300) * 300) : dayStart;
    for (const [a, b] of iv) { if (a > cur) gaps.push([cur, a]); cur = Math.max(cur, b); }
    if (cur < dayEnd) gaps.push([cur, dayEnd]);
    const fmt = (x) => (x >= dayEnd ? '12:00 AM' : clock(x));
    lines.push(`No placement booking: ${gaps.map(([a, b]) => `${fmt(a)}–${fmt(b)}`).join(', ') || 'none'}`);
  }
  const mentions = chatMentions(q, from, to, opts.archive || undefined);
  if (mentions.length) {
    lines.push(`Chat mentions of ${name} (check):`);
    for (const m of mentions) {
      const snippet = m.text.replace(/\s+/g, ' ').replace(/[*_~]/g, '');
      const at = snippet.search(new RegExp(q.building, 'i'));
      const cut = snippet.slice(Math.max(0, at - 50), at + 50).trim();
      lines.push(`• ${ist(m.timestamp).slice(5).replace('-', '/')} ${m.group_name.slice(0, 28)}: …${cut}…`);
    }
  }
  lines.push('(Placement tests/PPTs only; classes aren\'t in these schedules.)');
  return { text: lines.join('\n'), busy, maybe };
}

// "exams at CRC tomorrow": list only.
export function eventsAtVenue(tracker, venueQuery, from, to) {
  const q = parseRoomQuery(venueQuery);
  if (!q) return [];
  return bookings(tracker, from, to).filter(b => b.start >= from && matches(b.venue, q));
}
