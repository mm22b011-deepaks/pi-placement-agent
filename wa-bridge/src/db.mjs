import { DatabaseSync } from 'node:sqlite';
import { BufferJSON } from 'baileys';

export const toJSON = (o) => JSON.stringify(o, BufferJSON.replacer);
export const fromJSON = (s) => (s == null ? null : JSON.parse(s, BufferJSON.reviver));

export function openDb(path) {
  const d = new DatabaseSync(path);
  // lean on disk: rollback journal (no -wal/-shm sidecars), 1 KB pages, auto-vacuum. Converts an older DB in place.
  d.exec('PRAGMA journal_mode=TRUNCATE');
  if (d.prepare('PRAGMA page_size').get().page_size !== 1024 || d.prepare('PRAGMA auto_vacuum').get().auto_vacuum !== 1) {
    d.exec('PRAGMA page_size=1024; PRAGMA auto_vacuum=FULL; VACUUM;');
  }
  d.exec(`
  CREATE TABLE IF NOT EXISTS sent(id TEXT PRIMARY KEY, ts INTEGER);
  CREATE TABLE IF NOT EXISTS sends(ts INTEGER, kind TEXT);
  CREATE TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY, ts INTEGER);
  CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT);
  CREATE TABLE IF NOT EXISTS batches(batch_id TEXT PRIMARY KEY, state TEXT, first_ts INTEGER, close_ts INTEGER);
  CREATE TABLE IF NOT EXISTS pending(orig_id TEXT PRIMARY KEY, orig_key TEXT, orig_msg TEXT, text TEXT, guess TEXT,
    batch_id TEXT, status TEXT, decision TEXT, via TEXT, short_id INTEGER, created_ts INTEGER, deadline_ts INTEGER);
  CREATE TABLE IF NOT EXISTS polls(poll_id TEXT PRIMARY KEY, batch_id TEXT, kind TEXT, creation TEXT, options TEXT,
    last_selection TEXT, last_vote_ts INTEGER, resolved_ts INTEGER, created_ts INTEGER);
  CREATE TABLE IF NOT EXISTS voice_replies(reply_id TEXT PRIMARY KEY, reply_key TEXT, short_id INTEGER, voice_key TEXT, ts INTEGER);
  CREATE TABLE IF NOT EXISTS whens(msg_id TEXT PRIMARY KEY, msg_key TEXT, orig_id TEXT, orig_key TEXT, short_id INTEGER,
    reply_id TEXT, state TEXT, created_ts INTEGER);
  CREATE TABLE IF NOT EXISTS poll_failures(ts INTEGER, poll_id TEXT, reason TEXT);
  `);
  const DAY = 86400_000;
  /** Drop everything that is no longer needed. Safe to call any time. */
  const prune = (now = Date.now()) => {
    const run = (sql, ...a) => d.prepare(sql).run(...a);
    run('DELETE FROM sent WHERE ts < ?', now - 2 * DAY);               // echo ledger: echoes arrive within seconds
    run('DELETE FROM seen WHERE ts < ?', now - 2 * DAY);
    run('DELETE FROM sends WHERE ts < ?', now - 2 * 3600_000);          // rate-limit window is 1 h
    run("DELETE FROM pending WHERE status='resolved' AND created_ts < ?", now - DAY);
    run('DELETE FROM polls WHERE (resolved_ts IS NOT NULL AND resolved_ts < ?) OR created_ts < ?', now - DAY, now - 2 * DAY);
    run('DELETE FROM batches WHERE first_ts < ?', now - DAY);
    run("DELETE FROM whens WHERE state != 'open' AND created_ts < ?", now - DAY);
    run('DELETE FROM voice_replies WHERE ts < ?', now - 3 * DAY);
    run('DELETE FROM poll_failures WHERE ts < ?', now - 2 * DAY);
  };
  prune();
  const clean = (args) => args.map((a) => (a === undefined ? null : a));
  return {
    raw: d,
    run: (sql, ...a) => d.prepare(sql).run(...clean(a)),
    get: (sql, ...a) => { const r = d.prepare(sql).get(...clean(a)); return r ? { ...r } : undefined; },
    all: (sql, ...a) => d.prepare(sql).all(...clean(a)).map((r) => ({ ...r })),
    prune,
    close: () => d.close(),
  };
}

// What a poll needs later to decrypt votes: its id, option names and messageSecret. Nothing else is stored.
export function compactCreation(m) {
  const c = m.message || {};
  const pc = c.pollCreationMessageV3 || c.pollCreationMessageV2 || c.pollCreationMessage || {};
  let secret = c.messageContextInfo?.messageSecret;
  if (typeof secret === 'string') secret = Buffer.from(secret, 'base64');
  else if (secret) secret = Buffer.from(secret);          // always real bytes, so BufferJSON round-trips them
  return {
    key: { remoteJid: m.key.remoteJid, fromMe: true, id: m.key.id },
    message: { pollCreationMessageV3: { options: (pc.options || []).map((o) => ({ optionName: o.optionName })) },
      messageContextInfo: { messageSecret: secret } },
  };
}

// What quoting a text message needs: its key and text.
export const compactMsg = (key, text) => ({ key: { remoteJid: key.remoteJid, fromMe: key.fromMe, id: key.id }, message: { conversation: text } });
