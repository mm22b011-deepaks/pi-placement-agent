// Situation overview: one deterministic briefing of everything going on — the user's portal status, their next 48 h,
// pending forms, shortlist outlook, calls (with why), watches, and what every WhatsApp group said in the last N hours.
// No LLM involved, so Hermes can call it for any broad question ("what's going on", "anything I should know",
// "catch me up") at no cost, and use it as context before answering anything vague.
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { ARCHIVE_DB } from './rooms.mjs';
import { applicationsText } from './portal_details.mjs';
import { myExams, listWatches } from './calls.mjs';
import { shortlistOutlook } from './outlook.mjs';
import { explainCalls } from './explain.mjs';
import { clock, shortCompany, freshnessNote } from './jobs.mjs';

const IST = 19800;
const at = (ts) => new Date((ts + IST) * 1000).toISOString().slice(5, 16).replace('T', ' ');
const FACT = /\b(venue|deadline|extended|postponed|prepone|rescheduled|cancel|shortlist|\bsl\b|results?|link|form|registration|ctc|lpa|test|interview|ppt|gd|room|crc|report|tomorrow|today|tonight|\d{1,2}([:.]\d{2})?\s*(am|pm))\b/i;
const QUESTION = /\?\s*$|^\s*((hi|hello|hey)[,!. ]+)?(@\S+\s+)*(is|are|any|anyone|can|could|when|what|which|how|does|do|did|will|would|should|pls|please|plz)\b/i;

function groupActivity(hours, opts) {
  const path = opts.archive || process.env.PLACEMENT_ARCHIVE_DB || ARCHIVE_DB;
  if (!existsSync(path)) return { lines: ['(WhatsApp archive not available)'], status: {} };
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try {
    const since = Math.floor(Date.now() / 1000) - hours * 3600;
    const rows = db.prepare(`SELECT g.name, g.root_name, COUNT(*) n, MAX(m.timestamp) last FROM messages m JOIN groups g ON g.jid=m.jid
      WHERE m.timestamp > ? GROUP BY g.jid ORDER BY n DESC`).all(since);
    const lines = [];
    for (const r of rows.slice(0, opts.groups ?? 30)) {
      const facts = db.prepare(`SELECT m.timestamp, m.text FROM messages m JOIN groups g ON g.jid=m.jid WHERE g.name=? AND m.timestamp > ? AND length(m.text) >= 25 ORDER BY m.timestamp DESC LIMIT 60`)
        .all(r.name, since).filter(m => FACT.test(m.text) && !QUESTION.test(m.text.trim())).slice(0, 2);
      lines.push(`• ${r.name}${r.root_name ? ' (root)' : ''} — ${r.n} msg, last ${at(r.last)}${facts.map(f => `\n  ↳ ${at(f.timestamp)} ${f.text.replace(/\s+/g, ' ').slice(0, 170)}`).join('')}`);
    }
    if (rows.length > lines.length) lines.push(`… ${rows.length - lines.length} more groups active`);
    const total = db.prepare('SELECT COUNT(*) n, MIN(timestamp) first FROM messages').get();
    const groups = db.prepare('SELECT COUNT(*) n FROM groups').get().n;
    const st = Object.fromEntries(db.prepare('SELECT key, value FROM status').all().map(x => [x.key, x.value]));
    return { lines, total, groups, active: rows.length, lastIngest: Number(st.last_ingest_at || 0) };
  } finally { db.close(); }
}

export function situationOverview(tracker, { hours = 24, company } = {}, t = tracker.now(), opts = {}) {
  const out = [];
  const g = groupActivity(hours, opts);
  out.push(`🧭 Situation at ${at(t)} IST · archive: ${g.total?.n ?? '?'} messages in ${g.groups ?? '?'} groups since ${g.total?.first ? at(g.total.first).slice(0, 5) : '?'} · last ingest ${g.lastIngest ? at(Math.floor(g.lastIngest / 1000)) : '?'}`);
  const fresh = freshnessNote(tracker, t); if (fresh) out.push(fresh);
  out.push('', '## You (portal)', applicationsText(tracker, t));
  const exams = myExams(tracker, t, t + 48 * 3600);
  out.push('', `## Your next 48 h (${exams.length} exam${exams.length === 1 ? '' : 's'}, reminder calls 2h/1h/30m before)`);
  for (const e of exams) out.push(`• ${at(e.start_at)} ${shortCompany(e.company)} ${e.kind}${e.venue ? ` · ${e.venue}` : ''}${e.mode ? ` · ${e.mode}` : ''}`);
  const forms = tracker.all("SELECT id, company, role, reg_deadline FROM opportunities WHERE form_kind='external' AND status='open' AND reg_deadline > ? AND reg_deadline < ? ORDER BY reg_deadline LIMIT 10", t, t + 72 * 3600);
  if (forms.length) { out.push('', '## External forms closing in 72 h (not marked filled)'); for (const f of forms) out.push(`• E${f.id} ${shortCompany(f.company)} · ${f.role || ''} — closes ${at(f.reg_deadline)}`); }
  const o = shortlistOutlook(tracker, { company }, t, opts);
  const notable = o.companies.filter(c => c.expected || /overdue|released/.test(c.verdict)).slice(0, 12);
  if (notable.length) { out.push('', '## Shortlist outlook (applied companies)'); for (const c of notable) out.push(`• ${c.company} — ${c.verdict}`); }
  const watches = listWatches(tracker, t);
  const queued = tracker.all("SELECT id, due_at, message, channel FROM custom_calls WHERE status IN ('pending','ringing') ORDER BY due_at LIMIT 10");
  if (watches.length || queued.length) {
    out.push('', '## Calls & watches');
    for (const w of watches) out.push(`• 👀 W${w.id} ${w.group_name}${w.keywords ? ` ("${w.keywords}")` : ''} until ${at(w.expires_at)}`);
    for (const q of queued) out.push(`• ⏰ #${q.id} ${at(q.due_at)} ${q.channel}: ${q.message.slice(0, 80)}`);
  }
  const recent = explainCalls(tracker, { when: 'now' }, t);
  out.push('', '## Recent calls (and why)', recent.text);
  out.push('', `## WhatsApp, last ${hours} h (${g.active ?? 0} active groups; fact-like lines only)`, ...g.lines);
  return { text: out.join('\n') };
}
