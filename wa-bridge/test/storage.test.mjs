import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BufferJSON, initAuthCreds } from 'baileys';
import { useSqliteAuthState, keep } from '../src/authstore.mjs';
import { openDb, compactCreation, toJSON, fromJSON } from '../src/db.mjs';
import { env, textEv, sendAndPoll, HOUR, MIN } from './helpers.mjs';
import { decodeVote } from '../src/votes.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'wa-'));

test('auth store: one file, round trip, null deletes, big values are compressed', async () => {
  const d = tmp(); const a = useSqliteAuthState(join(d, 'auth.db'));
  const big = { k: 'x'.repeat(5000), buf: Buffer.from('hello') };
  await a.state.keys.set({ 'pre-key': { 1: { public: Buffer.alloc(32, 1), private: Buffer.alloc(32, 2) } }, session: { 'a.0': big } });
  const got = await a.state.keys.get('session', ['a.0', 'missing']);
  assert.equal(got['a.0'].k.length, 5000);
  assert.deepEqual(Buffer.from(got['a.0'].buf), Buffer.from('hello'));
  assert.equal(got.missing, null);
  assert.equal((await a.state.keys.get('pre-key', ['1']))['1'].public.length, 32);
  await a.state.keys.set({ 'pre-key': { 1: null } });
  assert.equal((await a.state.keys.get('pre-key', ['1']))['1'], null);
  a.close();
  assert.ok(statSync(join(d, 'auth.db')).size < 12_000, 'compressed + 1 KB pages');
  assert.deepEqual(readdirSync(d).filter((f) => f !== 'auth.db' && statSync(join(d, f)).size > 0), []);   // only a 0-byte journal may remain
});

test('auth store: creds persist across reopen', async () => {
  const d = tmp(); const p = join(d, 'auth.db');
  const a = useSqliteAuthState(p); assert.equal(a.hasCreds(), false);
  a.state.creds.me = { id: '910000000000:31@s.whatsapp.net', lid: '100000000000000:31@lid' };
  await a.saveCreds(); a.close();
  const b = useSqliteAuthState(p);
  assert.equal(b.hasCreds(), true);
  assert.equal(b.state.creds.me.lid, '100000000000000:31@lid');
  assert.equal(Buffer.from(b.state.creds.noiseKey.private).length, 32);
  b.close();
});

test('auth store: group sender keys and LID mappings persist', async () => {
  assert.equal(keep('sender-key', 'x@g.us--1', ['910000000000']), true);
  assert.equal(keep('sender-key-memory', 'x@g.us', ['910000000000']), true);
  assert.equal(keep('lid-mapping', '919999999999', ['910000000000']), true);
  assert.equal(keep('lid-mapping', '910000000000', ['910000000000']), true);
  assert.equal(keep('lid-mapping', '100000000000000_reverse', ['910000000000', '100000000000000']), true);
  assert.equal(keep('tctoken', '919999999999@s.whatsapp.net', ['910000000000']), false);
  for (const t of ['session', 'pre-key', 'identity-key', 'app-state-sync-key', 'app-state-sync-version']) assert.equal(keep(t, 'any', []), true);
  const d = tmp(); const a = useSqliteAuthState(join(d, 'auth.db'));
  await a.state.keys.set({ 'lid-mapping': { '919999999999': 'x', '910000000000': 'y' }, 'sender-key': { g: 'z' } });
  assert.deepEqual(a.stats().map((r) => `${r.type}:${r.n}`), ['lid-mapping:2', 'sender-key:1']);
  assert.equal((await a.state.keys.get('sender-key', ['g'])).g, 'z');
  a.close();
});

test('auth store: first start imports an old multi-file folder (junk skipped, folder untouched)', async () => {
  const d = tmp(); const old = join(d, 'auth'); mkdirSync(old);
  const w = (name, v) => writeFileSync(join(old, name), JSON.stringify(v, BufferJSON.replacer));
  const creds = initAuthCreds(); creds.me = { id: '910000000000:31@s.whatsapp.net', lid: '100000000000000:31@lid' };
  w('creds.json', creds);
  w('session-100000000000000_1.31.json', { rec: Buffer.from('s') });
  w('pre-key-7.json', { public: Buffer.alloc(32, 1), private: Buffer.alloc(32, 2) });
  w('app-state-sync-key-AAAAAAma.json', { keyData: Buffer.alloc(32, 3), timestamp: 1 });
  w('app-state-sync-version-regular.json', { version: 3, hash: Buffer.alloc(128), indexValueMap: {} });
  for (let i = 0; i < 50; i++) w(`lid-mapping-91999999${String(i).padStart(4, '0')}.json`, '1234@lid');   // other contacts
  w('lid-mapping-910000000000.json', '100000000000000@lid');
  w('lid-mapping-100000000000000_reverse.json', '910000000000');
  w('sender-key-1234@g.us--5_1--6.json', { x: 1 });
  w('tctoken-919999999999@s.whatsapp.net.json', { token: Buffer.from('t') });
  const logs = [];
  const a = useSqliteAuthState(join(d, 'auth.db'), { legacyFolder: old, log: (...x) => logs.push(x) });
  assert.equal(a.state.creds.me.id, '910000000000:31@s.whatsapp.net');
  assert.deepEqual(a.stats().map((r) => `${r.type}:${r.n}`).sort(), ['app-state-sync-key:1', 'app-state-sync-version:1', 'creds:1', 'lid-mapping:52', 'pre-key:1', 'sender-key:1', 'session:1']);
  assert.equal(logs[0][2].skipped, 1);
  const k = (await a.state.keys.get('app-state-sync-key', ['AAAAAAma']))['AAAAAAma'];
  assert.ok(k && k.keyData);                                            // converted to the protobuf type Baileys expects
  assert.equal(readdirSync(old).length, 59);                                // old folder untouched
  a.close();
  const again = useSqliteAuthState(join(d, 'auth.db'), { legacyFolder: old, log: (...x) => logs.push(x) });
  assert.equal(logs.length, 1, 'second start does not re-import');
  again.close();
});

test('bridge db: lean settings, no sidecars, 1 KB pages', () => {
  const d = tmp(); const db = openDb(join(d, 'b.db'));
  db.run("INSERT INTO settings VALUES('mode','ask')");
  assert.equal(db.get('PRAGMA page_size').page_size, 1024);
  assert.equal(db.get('PRAGMA journal_mode').journal_mode, 'truncate');
  db.close();
  const names = readdirSync(d);
  assert.ok(!names.some((n) => /-(wal|shm)$/.test(n)));
  assert.ok(statSync(join(d, 'b.db')).size < 60_000, `db is ${statSync(join(d, 'b.db')).size} bytes`);
});

test('bridge db: an old WAL database with 4 KB pages is converted in place', () => {
  const d = tmp(); const p = join(d, 'old.db');
  const o = new DatabaseSync(p); o.exec("PRAGMA journal_mode=WAL; CREATE TABLE settings(k TEXT PRIMARY KEY, v TEXT); INSERT INTO settings VALUES('mode','auto');"); o.close();
  const db = openDb(p);
  assert.equal(db.get("SELECT v FROM settings WHERE k='mode'").v, 'auto');
  assert.equal(db.get('PRAGMA page_size').page_size, 1024);
  db.close();
  assert.ok(!readdirSync(d).some((n) => /-(wal|shm)$/.test(n)));
});

test('prune removes only what is no longer needed', () => {
  const db = openDb(':memory:'); const now = Date.now(), DAY = 86400_000;
  db.run('INSERT INTO sent VALUES(?,?)', 'old', now - 3 * DAY); db.run('INSERT INTO sent VALUES(?,?)', 'new', now - HOUR);
  db.run('INSERT INTO seen VALUES(?,?)', 'old', now - 3 * DAY); db.run('INSERT INTO seen VALUES(?,?)', 'new', now - HOUR);
  db.run('INSERT INTO sends VALUES(?,?)', now - 3 * HOUR, 'reply'); db.run('INSERT INTO sends VALUES(?,?)', now - 10 * MIN, 'reply');
  const pend = (id, status, age) => db.run("INSERT INTO pending(orig_id,status,created_ts,deadline_ts,text) VALUES(?,?,?,?,'t')", id, status, now - age, now);
  pend('resolved-old', 'resolved', 2 * DAY); pend('resolved-new', 'resolved', HOUR); pend('open-old', 'polled', 2 * DAY); pend('awaiting', 'awaiting_date', 2 * DAY);
  db.run("INSERT INTO polls(poll_id,kind,created_ts,resolved_ts) VALUES('p-old','single',?,?)", now - 3 * DAY, now - 2 * DAY);
  db.run("INSERT INTO polls(poll_id,kind,created_ts,resolved_ts) VALUES('p-open','single',?,NULL)", now - HOUR);
  db.run("INSERT INTO whens VALUES('w1','{}','o','{}',NULL,NULL,'done',?)", now - 2 * DAY);
  db.run("INSERT INTO whens VALUES('w2','{}','o','{}',NULL,NULL,'open',?)", now - 2 * DAY);
  db.run("INSERT INTO poll_failures VALUES(?,'p','x')", now - 3 * DAY);
  db.prune(now);
  const ids = (sql) => db.all(sql).map((r) => Object.values(r)[0]).sort();
  assert.deepEqual(ids('SELECT id FROM sent'), ['new']);
  assert.deepEqual(ids('SELECT id FROM seen'), ['new']);
  assert.equal(db.get('SELECT COUNT(*) n FROM sends').n, 1);
  assert.deepEqual(ids('SELECT orig_id FROM pending'), ['awaiting', 'open-old', 'resolved-new']);
  assert.deepEqual(ids('SELECT poll_id FROM polls'), ['p-open']);
  assert.deepEqual(ids('SELECT msg_id FROM whens'), ['w2']);
  assert.equal(db.get('SELECT COUNT(*) n FROM poll_failures').n, 0);
});

test('compact poll record keeps exactly what is needed to decrypt a vote - and nothing more', async () => {
  const full = {
    key: { remoteJid: '910000000000@s.whatsapp.net', fromMe: true, id: 'P1', participant: 'junk' },
    message: { pollCreationMessageV3: { name: 'big question text', options: [{ optionName: 'a', optionHash: 'zz' }, { optionName: 'b' }], selectableOptionsCount: 1, contextInfo: { x: 'y'.repeat(500) } },
      messageContextInfo: { messageSecret: new Uint8Array(32).fill(9), deviceListMetadata: { recipientKeyHash: 'k'.repeat(300) } } },
    messageTimestamp: 1, status: 1, broadcast: false,
  };
  const c = compactCreation(full);
  assert.deepEqual(c.message.pollCreationMessageV3.options, [{ optionName: 'a' }, { optionName: 'b' }]);
  assert.ok(toJSON(c).length < toJSON(full).length / 2);
  const back = fromJSON(toJSON(c));
  assert.equal(back.message.messageContextInfo.messageSecret.length, 32);
  assert.equal(back.key.id, 'P1');
  // the engine stores the compact form
  const e = env();
  e.io.sendPoll = async (name, values) => ({ id: 'PX', key: { id: 'PX' }, creation: { ...full, key: { ...full.key, id: 'PX' }, message: { ...full.message, pollCreationMessageV3: { options: values.map((optionName) => ({ optionName, optionHash: 'h' })), contextInfo: { big: 'z'.repeat(400) } } } } });
  await sendAndPoll(e, 'buy milk');
  const row = e.db.get("SELECT creation, LENGTH(creation) n FROM polls WHERE poll_id='PX'");
  assert.ok(row.n < 400, `stored ${row.n} bytes`);
  const stored = fromJSON(row.creation);
  assert.ok(!('participant' in stored.key) && !stored.message.pollCreationMessageV3.contextInfo && !stored.message.messageContextInfo.deviceListMetadata);
  const pending = e.db.get('SELECT orig_msg, LENGTH(orig_msg) n FROM pending LIMIT 1');
  assert.ok(pending.n < 250 && fromJSON(pending.orig_msg).message.conversation === 'buy milk');
});
