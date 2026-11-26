// PURPOSE: <one line: what question or job this answers>
// MOTIVE:  <why it exists: the user's request or a recurring gap, with the date, e.g. "23 Nov: user asked which
//          shortlists come out tomorrow; keyword search kept missing 'SL by Monday'">
// USAGE:   /opt/node/bin/node --no-warnings ~/tasks/hermes-lab/<file>.mjs '{"day":"tomorrow"}'
// DATA:    reads <which DBs/tools>, read-only. Writes: none (or: only via placement-tracker cli.mjs upsert_* / mark_*)
// SAFETY:  never opens credential files; never deletes; prints JSON {text, ...} on stdout, errors on stderr
// HISTORY: 2026-11-23 created by Hermes
import { DatabaseSync } from 'node:sqlite';

const ARCHIVE = '/home/user/tasks/wa-placements/data/placements.db';    // WhatsApp archive (read-only)
const TRACKER = '/home/user/tasks/placement-tracker/data/tracker.db';   // tracker (read-only here)
const args = JSON.parse(process.argv[2] || '{}');

const db = new DatabaseSync(TRACKER, { readOnly: true });
try {
  const rows = db.prepare('SELECT company, role FROM portal_applications LIMIT 5').all();
  console.log(JSON.stringify({ text: rows.map(r => `• ${r.company} · ${r.role}`).join('\n'), args }));
} finally { db.close(); }
