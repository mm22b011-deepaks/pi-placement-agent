#!/usr/bin/env node
// Operator/cron entry point. Commands print exactly what should be sent ('' = nothing).
import { openTracker, DEFAULT_DB } from './src/store.mjs';
import { dueReminders, digest, recordPortalApplications, portalSync, freshnessNote, changeText } from './src/jobs.mjs';
import { callTool, TOOLS } from './src/tools.mjs';
import { answer } from './src/ask.mjs';
import { findCompanies, companyBrief } from './src/company.mjs';
import { missingProfiles, recordProfiles, creditsText } from './src/portal_details.mjs';
import { runCalls, callPlan, loadSecrets, placeCall, callStatus, ensureCallTables, addCustomCall, listCustomCalls, cancelCustomCall, log as callLog, answerCallRequest, runWatches, addWatch, listWatches, cancelWatch } from './src/calls.mjs';
import { when as whenTs } from './src/jobs.mjs';

const [command, ...rest] = process.argv.slice(2);
const db = process.env.PLACEMENT_TRACKER_DB || DEFAULT_DB;
const readStdin = async () => { const c = []; for await (const x of process.stdin) c.push(x); return Buffer.concat(c).toString('utf8'); };
try {
  if (command === 'reminders' || command === 'digest') {
    const tracker = openTracker(db);
    try {
      let text = command === 'reminders' ? dueReminders(tracker) : digest(tracker, { date: rest[0] || 'today' });
      if (command === 'digest') { const note = freshnessNote(tracker); text = [text || 'Nothing scheduled today.', note].filter(Boolean).join('\n'); }
      if (text) process.stdout.write(text + '\n');
    } finally { tracker.close(); }
  } else if (command === 'calls') {
    // Every-minute tick (systemd timer): Twilio calls 2h/1h/30m before the user's own exams. `calls --dry` = no calls.
    // The Pi has no RTC: right after a reboot the clock is wrong until NTP syncs. Never schedule calls on a bad clock.
    const { existsSync } = await import('node:fs');
    if (!existsSync('/run/systemd/timesync/synchronized') && !process.env.PLACEMENT_CALLS_IGNORE_CLOCK) { callLog('clock not NTP-synchronized yet; skipping tick'); process.exit(0); }
    const tracker = openTracker(db);
    try { const dry = rest.includes('--dry'); const out = [...(dry ? [] : runWatches(tracker)), ...await runCalls(tracker, { dry })]; if (out.length) process.stdout.write(out.join('\n') + '\n'); if (out.some(l => l.startsWith('ERROR'))) process.exitCode = 1; }
    finally { tracker.close(); }
  } else if (command === 'calls-plan') {
    const tracker = openTracker(db);
    try {
      const t = tracker.now();
      const plan = callPlan(tracker, t, Number(rest[0] || 3) * 86400);
      process.stdout.write(plan.length ? plan.map(p => `• E#${p.id} ${whenTs(p.start, t)} ${p.company} ${p.kind} — calls ${p.calls.map(c => c.done ? `${c.stage}m✓` : c.effective == null ? `${c.stage}m(no call: other exam)` : c.effective !== c.at ? `${c.stage}m→${whenTs(c.effective, t).replace(/^(today|tomorrow) /, '')}` : `${c.stage}m (${whenTs(c.at, t).replace(/^(today|tomorrow) /, '')})`).join(', ')}`).join('\n') + '\n' : 'No exams of yours with a known time in this window.\n');
    } finally { tracker.close(); }
  } else if (command === 'calls-mute' || command === 'calls-force' || command === 'calls-unset') {
    const tracker = openTracker(db);
    try {
      const id = Number(rest[0]); if (!tracker.one('SELECT 1 FROM events WHERE id=?', id)) throw new Error('unknown event id');
      for (const k of ['call_mute', 'call_force']) tracker.run('DELETE FROM kv WHERE key=?', `${k}:${id}`);
      if (command !== 'calls-unset') tracker.kvSet(`${command === 'calls-mute' ? 'call_mute' : 'call_force'}:${id}`, '1');
      console.log('ok');
    } finally { tracker.close(); }
  } else if (command === 'call-me' || command === 'call-list' || command === 'call-cancel') {
    // Ad-hoc phone reminders. call-me "<+30m | +2h | YYYY-MM-DD HH:MM IST>" "<what to say>"; the every-minute `calls` tick places them.
    const tracker = openTracker(db);
    try {
      if (command === 'call-me') {
        const args = [...rest]; let to = null;
        if (args[0] === '--to') { args.shift(); to = args.shift(); }   // someone else's number (e.g. a wake-up call); omit = the user's own phone
        let origin;                                                       // --origin "<why>" (shown in the WhatsApp "Why:" line and explain_call)
        if (args[0] === '--origin') { args.shift(); origin = args.shift(); }
        const c = addCustomCall(tracker, args[0], args.slice(1).join(' '), tracker.now(), to, 'call', origin);
        console.log(`queued call #${c.id}${to ? ' to the other number' : ''} for ${whenTs(c.due, tracker.now())}: ${c.message}`);
      } else if (command === 'call-cancel') { cancelCustomCall(tracker, Number(rest[0])); console.log('cancelled'); }
      else { const l = listCustomCalls(tracker); console.log(l.length ? l.map(c => `#${c.id} ${whenTs(c.due_at, tracker.now())} [${c.status}]${c.to_number ? ' (other number)' : ''} ${c.message}`).join('\n') : 'No queued calls.'); }
    } finally { tracker.close(); }
  } else if (command === 'call-ask') {
    // Gateway fast path: "call me at 11pm to …", "cancel call 7", "calls" → queued/answered without an LLM. '' = not understood.
    const tracker = openTracker(db);
    try { const text = answerCallRequest(tracker, rest.join(' ')); if (text) process.stdout.write(text + '\n'); } finally { tracker.close(); }
  } else if (command === 'watch-add' || command === 'watch-list' || command === 'watch-cancel') {
    // Group watches: watch-add "<group name>" ["kw1, kw2"] ["note"] → phone call when a new (matching) message arrives.
    const tracker = openTracker(db);
    try {
      if (command === 'watch-add') { const w = addWatch(tracker, { group: rest[0], keywords: rest[1] || '', note: rest[2] || '' }); console.log(`watch W${w.id}${w.existing ? ' (already existed, extended)' : ''}: ${w.group}${w.keywords ? ` [${w.keywords}]` : ' [any message]'}`); }
      else if (command === 'watch-cancel') { cancelWatch(tracker, Number(String(rest[0]).replace(/^w/i, ''))); console.log('cancelled'); }
      else { const l = listWatches(tracker); console.log(l.length ? l.map(w => `W${w.id} ${w.group_name}${w.keywords ? ` [${w.keywords}]` : ' [any message]'} until ${whenTs(w.expires_at, tracker.now())} · ${w.calls} call(s)`).join('\n') : 'No group watches.'); }
    } finally { tracker.close(); }
  } else if (command === 'calls-test') {
    // One test call now (operator check). Prints only the Twilio call status, never numbers or credentials.
    const tracker = openTracker(db);
    try {
      ensureCallTables(tracker);
      const sec = loadSecrets();
      const r = await placeCall(sec, '<Response><Say>This is a test of your placement exam reminder calls. You will get calls two hours, one hour and thirty minutes before each exam. Good luck.</Say></Response>');
      callLog(`test call placed: ${r.status}`);
      console.log(`placed: ${r.status}`);
      for (let i = 0; i < 18; i++) {
        await new Promise(res => setTimeout(res, 5000));
        const st = await callStatus(sec, r.sid);
        if (!['queued', 'ringing', 'in-progress', 'initiated'].includes(st.status)) { console.log(`final: ${st.status}${st.duration ? ` (${st.duration}s)` : ''}`); callLog(`test call final: ${st.status}`); break; }
        if (i === 17) console.log(`still ${st.status}`);
      }
    } finally { tracker.close(); }
  } else if (command === 'context') {
    // Compact live snapshot injected into Hermes placement turns (pre_llm_call hook).
    const tracker = openTracker(db);
    try {
      const t = tracker.now();
      const ist = new Date((t + 19800) * 1000).toISOString().replace('T', ' ').slice(0, 16);
      const today = digest(tracker, { date: 'today', t }) || 'Today: nothing scheduled.';
      const tomorrow = digest(tracker, { date: 'tomorrow', t }) || 'Tomorrow: nothing scheduled.';
      const changes = tracker.all('SELECT company, role, field, old, new FROM portal_changes WHERE at > ? ORDER BY at DESC LIMIT 5', t - 48 * 3600)
        .map(c => `• ${changeText(c)}`);
      const companies = tracker.all("SELECT DISTINCT company FROM opportunities WHERE status IN ('open','applied') ORDER BY reg_deadline LIMIT 60").map(r => r.company);
      const out = [`Now: ${ist} IST. ${freshnessNote(tracker, t) || 'Data live (portal checked every 3 min, group chats every minute).'}`, today, tomorrow,
        changes.length ? `Portal changes (48 h):\n${changes.join('\n')}` : 'Portal changes (48 h): none',
        `Tracked companies: ${companies.join(', ')}`, creditsText(tracker, t).split('\n')[0]];
      process.stdout.write(out.join('\n\n') + '\n');
    } finally { tracker.close(); }
  } else if (command === 'companies') {
    const tracker = openTracker(db);
    try { process.stdout.write(JSON.stringify(tracker.all('SELECT DISTINCT company FROM opportunities UNION SELECT DISTINCT company FROM schedule_all').map(r => r.company)) + '\n'); } finally { tracker.close(); }
  } else if (command === 'profiles-missing') {
    const tracker = openTracker(db);
    try { const ids = missingProfiles(tracker, { limit: Number(rest[0] || 25) }); if (ids.length) process.stdout.write(ids.join(',') + '\n'); } finally { tracker.close(); }
  } else if (command === 'profiles-record') {
    const tracker = openTracker(db);
    try { console.log(JSON.stringify(recordProfiles(tracker, JSON.parse(await readStdin())))); } finally { tracker.close(); }
  } else if (command === 'credits') {
    const tracker = openTracker(db);
    try { process.stdout.write(creditsText(tracker) + '\n'); } finally { tracker.close(); }
  } else if (command === 'company') {
    // Full cards for every company named in the text ('' if none) — injected into Hermes turns.
    const tracker = openTracker(db);
    try {
      const hits = findCompanies(tracker, rest.join(' '), { fuzzy: true }).slice(0, 3);
      if (hits.length) process.stdout.write(hits.map(h => companyBrief(tracker, h, tracker.now(), { full: true })).join('\n\n') + '\n');
    } finally { tracker.close(); }
  } else if (command === 'ask') {
    const tracker = openTracker(db);
    try { const text = answer(tracker, rest.join(' ')); if (text) process.stdout.write(text + '\n'); } finally { tracker.close(); }
  } else if (command === 'portal-record') {
    const tracker = openTracker(db);
    try {
      const result = recordPortalApplications(tracker, JSON.parse(await readStdin()));
      if (rest.includes('--json')) console.log(JSON.stringify(result, null, 2)); else if (result.text) process.stdout.write(result.text + '\n');
    } finally { tracker.close(); }
  } else if (command === 'portal-sync') {
    const tracker = openTracker(db);
    try {
      const result = portalSync(tracker, JSON.parse(await readStdin()));
      if (rest.includes('--json')) console.log(JSON.stringify(result, null, 2)); else if (result.text) process.stdout.write(result.text + '\n');
    } finally { tracker.close(); }
  } else if (TOOLS.some(t => t.name === command)) {
    console.log(JSON.stringify(callTool(command, rest.length ? JSON.parse(rest.join(' ')) : {}, db), null, 2));
  } else {
    throw new Error(`Usage: cli.mjs ask <question> | reminders | digest [date] | portal-record|portal-sync [--json] < json | ${TOOLS.map(t => t.name).join('|')} [JSON]`);
  }
} catch (e) { console.error(e.message); process.exitCode = 1; }
