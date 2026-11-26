// Baileys messages.upsert -> Engine. The FIRST thing that happens to any message is the self-chat gate;
// anything else (other chats, groups, status, calls, other senders) is dropped without being inspected or logged.
import { normalize } from './normalize.mjs';
import { fromJSON } from './db.mjs';

const MAX_AGE_MS = 12 * 3600_000;

export function createRouter({ self, db, engine, decode, now = Date.now, startedAt, log = () => {} }) {
  const t0 = startedAt ?? now();

  async function route(raw) {
    if (!self.isSelfChat(raw)) return;                                    // hard gate, before anything else
    const id = raw.key.id;
    if (db.get('SELECT 1 x FROM sent WHERE id=?', id)) return;            // echo of something the bot sent
    if (db.get('SELECT 1 x FROM seen WHERE id=?', id)) return;            // duplicate delivery
    db.run('INSERT OR IGNORE INTO seen(id, ts) VALUES(?,?)', id, now());
    const ev = normalize(raw);
    if (!ev) return;
    if (ev.ts && ev.ts < t0 - MAX_AGE_MS) return;                         // stale backlog after downtime
    if (ev.type === 'text' && ev.text.trimStart().startsWith('🤖')) return; // bot prefix: never act on it
    if (ev.type === 'pollUpdate') {
      const rec = db.get('SELECT * FROM polls WHERE poll_id=?', ev.pollId);
      if (!rec) return log('WARN', `poll update for unknown poll ${ev.pollId}`);
      let selected;
      try { selected = decode(raw, fromJSON(rec.creation)); }
      catch (e) { return engine.pollFailure(ev.pollId, e.message); }
      return engine.handle({ type: 'vote', pollId: ev.pollId, selected });
    }
    return engine.handle(ev);
  }

  return async function onUpsert({ messages = [] } = {}) {
    for (const raw of messages) {
      try { await route(raw); } catch (e) { log('ERROR', `router: ${e.message}`); }
    }
  };
}
