import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_NAMES = Object.freeze(['ROOT-M Placements 2026-27', 'ROOT-I Placements 2026-27']);
export const MAX_DEPTH = 3; // root → linked group → its linked group → one more
export const DEFAULT_DB = fileURLToPath(new URL('../data/placements.db', import.meta.url));
export const groupJid = (jid) => typeof jid === 'string' && /^\d+(?:-\d+)?@g\.us$/.test(jid);

export function openStore(path = DEFAULT_DB, { readOnly = false } = {}) {
  if (!readOnly) mkdirSync(dirname(resolve(path)), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path, { readOnly });
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
  if (readOnly) db.exec('PRAGMA query_only=ON;');
  else {
    chmodSync(path, 0o600);
    db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS groups (
        jid TEXT PRIMARY KEY, name TEXT NOT NULL, root_name TEXT UNIQUE,
        source_jid TEXT REFERENCES groups(jid), source_message_id TEXT,
        added_at INTEGER NOT NULL,
        CHECK ((root_name IS NOT NULL AND source_jid IS NULL) OR
               (root_name IS NULL AND source_jid IS NOT NULL))
      );
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY, jid TEXT NOT NULL REFERENCES groups(jid),
        id TEXT NOT NULL, timestamp INTEGER NOT NULL, sender TEXT, from_me INTEGER NOT NULL,
        kind TEXT NOT NULL, text TEXT NOT NULL, UNIQUE(jid,id)
      );
      CREATE INDEX IF NOT EXISTS message_time ON messages(jid,timestamp,seq);
      CREATE TABLE IF NOT EXISTS invites (
        code TEXT PRIMARY KEY, source_jid TEXT NOT NULL REFERENCES groups(jid),
        source_message_id TEXT NOT NULL, target_jid TEXT, target_name TEXT,
        state TEXT NOT NULL DEFAULT 'discovered', attempts INTEGER NOT NULL DEFAULT 0,
        attempted_at INTEGER NOT NULL DEFAULT 0, error_status INTEGER
      );
      CREATE TABLE IF NOT EXISTS status (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    const groupCols = new Set(db.prepare('PRAGMA table_info(groups)').all().map(c => c.name));
    for (const [name, type] of [['description','TEXT'], ['description_checked_at','INTEGER'], ['description_changed_at','INTEGER']]) {
      if (!groupCols.has(name)) db.exec(`ALTER TABLE groups ADD COLUMN ${name} ${type}`);
    }
    const cols = new Set(db.prepare('PRAGMA table_info(messages)').all().map(c => c.name));
    if (!cols.has('media')) db.exec('ALTER TABLE messages ADD COLUMN media TEXT');
    if (!cols.has('quoted_id')) db.exec('ALTER TABLE messages ADD COLUMN quoted_id TEXT');
    if (!cols.has('edited_at')) db.exec('ALTER TABLE messages ADD COLUMN edited_at INTEGER');
    db.exec('CREATE INDEX IF NOT EXISTS message_ts ON messages(timestamp)');
    // Empty protocol/reaction rows carry no information; drop them once.
    db.exec("DELETE FROM messages WHERE kind='other' AND text=''");
  }
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  // Both reads and writes derive scope from pinned roots and link provenance: a group is in scope when a chain of
  // invite links leads to it from a root (root → company group → its sub-groups ...), at most MAX_DEPTH hops away.
  const scope = `WITH RECURSIVE tree(jid, depth) AS (
      SELECT jid, 0 FROM groups WHERE root_name IN (?,?)
      UNION SELECT g.jid, t.depth + 1 FROM groups g JOIN tree t ON g.source_jid = t.jid
        WHERE g.root_name IS NULL AND t.depth < ${MAX_DEPTH})
    SELECT jid FROM tree`;
  const roots = [...ROOT_NAMES];
  // Hops from the nearest root (0 = root); null when out of scope.
  const depthOf = (jid) => one(`WITH RECURSIVE tree(jid, depth) AS (
      SELECT jid, 0 FROM groups WHERE root_name IN (?,?)
      UNION SELECT g.jid, t.depth + 1 FROM groups g JOIN tree t ON g.source_jid = t.jid
        WHERE g.root_name IS NULL AND t.depth < ${MAX_DEPTH})
    SELECT MIN(depth) d FROM tree WHERE jid=?`, ...ROOT_NAMES, jid)?.d ?? null;
  // Links found in a group are followed when that group is in scope and the new group would still be within MAX_DEPTH.
  const canLink = (jid) => { const d = groupJid(jid) ? depthOf(jid) : null; return d !== null && d < MAX_DEPTH; };
  const allowed = (jid) => groupJid(jid) && !!one(`SELECT jid FROM groups WHERE jid=? AND jid IN (${scope})`, jid, ...roots);
  const isRoot = (jid) => !!one('SELECT jid FROM groups WHERE jid=? AND root_name IN (?,?)', jid, ...ROOT_NAMES);
  function pinRoot(jid, name) {
    if (!groupJid(jid) || !ROOT_NAMES.includes(name)) throw new Error('Invalid root');
    const pinned = one('SELECT jid FROM groups WHERE root_name=?', name);
    if (pinned && pinned.jid !== jid) throw new Error('Root identity already pinned; operator review required');
    const existing = one('SELECT * FROM groups WHERE jid=?', jid);
    if (existing?.root_name && existing.root_name !== name) throw new Error('Root identity conflict');
    run(`INSERT INTO groups(jid,name,root_name,added_at) VALUES (?,?,?,?)
      ON CONFLICT(jid) DO UPDATE SET root_name=excluded.root_name,source_jid=NULL,source_message_id=NULL`, jid, name, name, Date.now());
  }
  function addLinked(jid, name, source, messageId) {
    if (!groupJid(jid) || !canLink(source)) throw new Error('Invalid linked-group provenance');
    run(`INSERT INTO groups(jid,name,source_jid,source_message_id,added_at) VALUES (?,?,?,?,?)
      ON CONFLICT(jid) DO UPDATE SET name=excluded.name`, jid, String(name || jid), source, messageId, Date.now());
  }
  function saveMessage(m) {
    if (!allowed(m.jid)) return false;
    run(`INSERT INTO messages(jid,id,timestamp,sender,from_me,kind,text,quoted_id) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(jid,id) DO UPDATE SET kind=excluded.kind,text=CASE WHEN messages.edited_at IS NULL THEN excluded.text ELSE messages.text END,
      quoted_id=COALESCE(excluded.quoted_id,messages.quoted_id)`,
    m.jid, m.id, m.timestamp, m.sender || null, m.from_me ? 1 : 0, m.kind, m.text, m.quoted_id || null);
    return true;
  }
  function editMessage(jid, id, text, at) {
    if (!allowed(jid)) return false;
    return run('UPDATE messages SET text=?,edited_at=? WHERE jid=? AND id=?', text, at, jid, id).changes > 0;
  }
  function setMedia(jid, id, path) {
    if (!allowed(jid)) return false;
    run('UPDATE messages SET media=? WHERE jid=? AND id=?', path, jid, id);
    return true;
  }
  return {
    db, allowed, isRoot, canLink, depthOf, pinRoot, addLinked, saveMessage, editMessage, setMedia,
    saveDescription(jid, description, checkedAt) {
      if (!allowed(jid) || typeof description !== 'string') return false;
      run(`UPDATE groups SET description_changed_at=CASE WHEN description IS NOT ? THEN ? ELSE description_changed_at END,
        description=?,description_checked_at=? WHERE jid=?`, description, checkedAt, description, checkedAt, jid);
      return true;
    },
    groups: () => all(`SELECT g.*,
      (SELECT COUNT(*) FROM messages m WHERE m.jid=g.jid) AS message_count,
      (SELECT MIN(timestamp) FROM messages m WHERE m.jid=g.jid) AS oldest_message,
      (SELECT MAX(timestamp) FROM messages m WHERE m.jid=g.jid) AS newest_message
      FROM groups g WHERE jid IN (${scope}) ORDER BY root_name IS NULL,name`, ...roots),
    root: (name) => one('SELECT * FROM groups WHERE root_name=?', name),
    discover(code, source, messageId) {
      if (!canLink(source)) throw new Error('Only in-scope groups (within MAX_DEPTH of a root) may authorize invite links');
      run('INSERT OR IGNORE INTO invites(code,source_jid,source_message_id) VALUES (?,?,?)', code, source, messageId);
    },
    // Links you send yourself in your own WhatsApp chat. Stored under the first root (schema: every linked group has a
    // root source) with a 'self:' message id as provenance, so scope, joining and hourly sweeps work unchanged.
    discoverManual(code, messageId) {
      const root = one('SELECT jid FROM groups WHERE root_name=?', ROOT_NAMES[0]);
      if (!root) throw new Error('Roots not resolved yet');
      return run('INSERT OR IGNORE INTO invites(code,source_jid,source_message_id) VALUES (?,?,?)', code, root.jid, `self:${messageId}`).changes > 0;
    },
    pending: () => all(`SELECT i.* FROM invites i WHERE i.source_jid IN (${scope})
      AND i.state NOT IN ('joined','invalid') ORDER BY attempted_at`, ...roots).filter(i => canLink(i.source_jid)),
    inviteUpdate(code, { state, jid = null, name = null, status = null }) {
      run(`UPDATE invites SET state=?,target_jid=COALESCE(?,target_jid),target_name=COALESCE(?,target_name),
        attempts=attempts+1,attempted_at=?,error_status=? WHERE code=?`, state, jid, name, Date.now(), status, code);
    },
    // Hourly sweep: every in-scope link (roots and sub-groups) not currently joined is tried again now, ignoring backoff.
    rootInvites: () => all(`SELECT i.* FROM invites i WHERE i.source_jid IN (${scope})`, ...roots).filter(i => canLink(i.source_jid)),
    inviteRetryNow(code) {
      run(`UPDATE invites SET state='discovered',attempted_at=0 WHERE code=?`, code);
    },
    invites: () => all(`SELECT source_jid,source_message_id,target_jid,target_name,state,attempts,attempted_at,error_status
      FROM invites WHERE source_jid IN (${scope})`, ...roots),
    statusSet: (key, value) => run('INSERT OR REPLACE INTO status(key,value) VALUES (?,?)', key, JSON.stringify(value)),
    status: () => Object.fromEntries(all('SELECT key,value FROM status').map(r => [r.key, JSON.parse(r.value)])),
    query({ jid, query, since, until, before_seq, after_seq, limit = 50, offset = 0, order = 'seq' } = {}) {
      if (jid !== undefined && !allowed(jid)) throw new Error('Chat is outside the placement allowlist');
      const where = [`m.jid IN (${scope})`], args = [...roots];
      if (jid) { where.push('m.jid=?'); args.push(jid); }
      if (query !== undefined) { where.push('instr(lower(m.text),lower(?))>0'); args.push(query); }
      for (const [name, value, op] of [['timestamp', since, '>='], ['timestamp', until, '<='], ['seq', before_seq, '<'], ['seq', after_seq, '>']]) {
        if (value !== undefined) { where.push(`m.${name}${op}?`); args.push(value); }
      }
      // 'time' = chronological by message date, then by group name (what humans expect for a day view).
      const orderBy = order === 'time' ? 'm.timestamp ASC, g.name ASC, m.seq ASC'
        : order === 'time_desc' ? 'm.timestamp DESC, g.name ASC, m.seq DESC'
        : `m.seq ${after_seq === undefined ? 'DESC' : 'ASC'}`;
      return all(`SELECT m.*,g.name AS group_name FROM messages m JOIN groups g ON g.jid=m.jid
        WHERE ${where.join(' AND ')} ORDER BY ${orderBy} LIMIT ? OFFSET ?`, ...args, limit, offset);
    },
    oldest(jid) { if (!allowed(jid)) throw new Error('Chat is outside the placement allowlist'); return one("SELECT * FROM messages WHERE jid=? AND id != 'group-description' AND id NOT LIKE 'export:%' ORDER BY timestamp,seq LIMIT 1", jid); },
    newest(jid) { if (!allowed(jid)) throw new Error('Chat is outside the placement allowlist'); return one("SELECT * FROM messages WHERE jid=? AND id != 'group-description' AND id NOT LIKE 'export:%' ORDER BY timestamp DESC,seq DESC LIMIT 1", jid); },
    mediaFor(jid, id) { if (!allowed(jid)) throw new Error('Chat is outside the placement allowlist'); return one('SELECT m.jid,m.id,m.kind,m.text,m.media,m.timestamp,g.name AS group_name FROM messages m JOIN groups g ON g.jid=m.jid WHERE m.jid=? AND m.id=?', jid, id); },
    close: () => db.close(),
  };
}
