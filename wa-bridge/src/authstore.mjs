// WhatsApp session in ONE small SQLite file instead of ~15,000 tiny files (each costs a 4 KB block on disk).
//   * values are BufferJSON + brotli
//   * tctoken of other contacts is not persisted.
//   * first start on an old multi-file folder imports it automatically (the old folder is left untouched).
import { DatabaseSync } from 'node:sqlite';
import { brotliCompressSync, brotliDecompressSync, constants as Z } from 'node:zlib';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { BufferJSON, initAuthCreds, proto } from 'baileys';

const TYPES = ['app-state-sync-version', 'app-state-sync-key', 'sender-key-memory', 'sender-key', 'identity-key',
  'lid-mapping', 'device-list', 'pre-key', 'session', 'tctoken'];
const SELF_DIGITS = ['910000000000'];

const pack = (value) => {
  const raw = Buffer.from(JSON.stringify(value, BufferJSON.replacer));
  if (raw.length < 64) return Buffer.concat([Buffer.from([0]), raw]);
  const c = brotliCompressSync(raw, { params: { [Z.BROTLI_PARAM_QUALITY]: 11, [Z.BROTLI_PARAM_SIZE_HINT]: raw.length } });
  return c.length < raw.length ? Buffer.concat([Buffer.from([1]), c]) : Buffer.concat([Buffer.from([0]), raw]);
};
const unpack = (buf) => {
  const b = Buffer.from(buf);
  const body = b[0] === 1 ? brotliDecompressSync(b.subarray(1)) : b.subarray(1);
  return JSON.parse(body.toString('utf8'), BufferJSON.reviver);
};

/** Should this key be persisted? `selfIds` = digits of our own PN / LID. */
export function keep(type, id, selfIds) {
  if (type === 'tctoken') return selfIds.some((d) => String(id).includes(d));
  return true;
}

function open(path) {
  const fresh = !existsSync(path);
  const db = new DatabaseSync(path);
  if (fresh) db.exec('PRAGMA page_size=1024;');                       // must precede the first table
  db.exec(`PRAGMA journal_mode=TRUNCATE; PRAGMA synchronous=FULL; PRAGMA auto_vacuum=FULL;
           CREATE TABLE IF NOT EXISTS kv(type TEXT NOT NULL, id TEXT NOT NULL, v BLOB NOT NULL, PRIMARY KEY(type,id)) WITHOUT ROWID;`);
  return db;
}

/** Import an old useMultiFileAuthState folder. Returns {imported, skipped}. */
export function migrateFolder(folder, db, selfIds) {
  let imported = 0, skipped = 0;
  const put = db.prepare('INSERT OR REPLACE INTO kv(type,id,v) VALUES(?,?,?)');
  db.exec('BEGIN');
  try {
    for (const f of readdirSync(folder)) {
      if (!f.endsWith('.json')) continue;
      const base = f.slice(0, -5);
      let type, id;
      if (base === 'creds') { type = 'creds'; id = ''; }
      else {
        type = TYPES.find((t) => base.startsWith(t + '-'));
        if (!type) { skipped++; continue; }
        id = base.slice(type.length + 1).replace(/__/g, '/');
      }
      if (type !== 'creds' && !keep(type, id, selfIds)) { skipped++; continue; }
      const value = JSON.parse(readFileSync(join(folder, f), 'utf8'), BufferJSON.reviver);
      put.run(type, id, pack(value));
      imported++;
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { imported, skipped };
}

export function useSqliteAuthState(path, { legacyFolder, log = () => {} } = {}) {
  const needMigrate = !existsSync(path) && legacyFolder && existsSync(join(legacyFolder, 'creds.json'));
  const db = open(path);
  const get1 = db.prepare('SELECT v FROM kv WHERE type=? AND id=?');
  const put = db.prepare('INSERT OR REPLACE INTO kv(type,id,v) VALUES(?,?,?)');
  const del = db.prepare('DELETE FROM kv WHERE type=? AND id=?');

  const selfIds = [...SELF_DIGITS];
  const credsRow = () => get1.get('creds', '');
  if (needMigrate) {
    const legacyCreds = JSON.parse(readFileSync(join(legacyFolder, 'creds.json'), 'utf8'), BufferJSON.reviver);
    const lid = legacyCreds?.me?.lid?.split(/[:@]/)[0];
    if (lid) selfIds.push(lid);
    const r = migrateFolder(legacyFolder, db, selfIds);
    log('INFO', `migrated WhatsApp session from ${legacyFolder}`, r);
  }
  const row = credsRow();
  const creds = row ? unpack(row.v) : initAuthCreds();
  const lid = creds?.me?.lid?.split(/[:@]/)[0];
  if (lid && !selfIds.includes(lid)) selfIds.push(lid);

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          for (const id of ids) {
            const r = get1.get(type, id);
            let value = r ? unpack(r.v) : null;
            if (type === 'app-state-sync-key' && value) value = proto.Message.AppStateSyncKeyData.fromObject(value);
            data[id] = value;
          }
          return data;
        },
        set: async (data) => {
          db.exec('BEGIN');
          try {
            for (const type in data) for (const id in data[type]) {
              const value = data[type][id];
              if (!value) del.run(type, id);
              else if (keep(type, id, selfIds)) put.run(type, id, pack(value));
            }
            db.exec('COMMIT');
          } catch (e) { db.exec('ROLLBACK'); throw e; }
        },
      },
    },
    saveCreds: async () => { put.run('creds', '', pack(creds)); },
    hasCreds: () => !!credsRow(),
    stats: () => db.prepare('SELECT type, COUNT(*) n FROM kv GROUP BY type').all().map((r) => ({ ...r })),
    close: () => db.close(),
  };
}

export const authDbExists = (path, legacyFolder) =>
  existsSync(path) || (legacyFolder && existsSync(join(legacyFolder, 'creds.json')));
export { statSync };
