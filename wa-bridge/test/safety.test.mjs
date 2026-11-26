import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createSelf, isSelfChatKey, RateLimited, SELF_PN } from '../src/self.mjs';
import { createRouter } from '../src/router.mjs';
import { openDb } from '../src/db.mjs';
import { env, textEv, SELF } from './helpers.mjs';

const LID = '100000000000000@lid';
const k = (o) => ({ remoteJid: SELF, fromMe: true, id: 'X1', ...o });

test('SELF_PN is the hard-coded owner number', () => {
  assert.equal(SELF_PN, '910000000000@s.whatsapp.net');
});

test('isSelfChat accepts only my own messages in my own chat (PN or LID form)', () => {
  assert.ok(isSelfChatKey(k({}), LID));
  assert.ok(isSelfChatKey(k({ remoteJid: LID, remoteJidAlt: SELF }), LID));
  assert.ok(isSelfChatKey(k({ remoteJid: '100000000000000:31@lid' }), LID));
  const reject = {
    'someone else, 1:1': k({ remoteJid: '919999999999@s.whatsapp.net', fromMe: false }),
    'me writing to someone else': k({ remoteJid: '919999999999@s.whatsapp.net' }),
    'their message in my chat': k({ fromMe: false }),
    'group': k({ remoteJid: '120363000000000000@g.us' }),
    'group, sent by me': k({ remoteJid: '120363000000000000@g.us', participant: SELF }),
    'status': k({ remoteJid: 'status@broadcast' }),
    'broadcast list': k({ remoteJid: '1234@broadcast' }),
    'newsletter': k({ remoteJid: '1234@newsletter' }),
    'other LID': k({ remoteJid: '111111111111111@lid' }),
    'self remoteJid but foreign Alt': k({ remoteJidAlt: '919999999999@s.whatsapp.net' }),
    'fromMe undefined': k({ fromMe: undefined }),
    'no jid': { fromMe: true, id: 'Z' },
  };
  for (const [name, key] of Object.entries(reject)) assert.equal(isSelfChatKey(key, LID), false, name);
  assert.equal(isSelfChatKey(null, LID), false);
  assert.equal(isSelfChatKey(k({ remoteJid: LID }), null), false);   // LID unknown yet: an @lid chat is NOT trusted
});

function sockSpy() {
  const sock = { user: { id: '910000000000:31@s.whatsapp.net' }, sent: [] };
  sock.sendMessage = async (jid, content, opts) => { sock.sent.push({ jid, content, opts }); return { key: { id: opts.messageId, remoteJid: jid, fromMe: true } }; };
  return sock;
}

test('every outgoing message goes to SELF_PN only, is prefixed 🤖, and its id is recorded before sending', async () => {
  const db = openDb(':memory:'), sock = sockSpy();
  const s = createSelf({ sock, db, selfLid: LID });
  await s.sendText('hello');
  await s.sendPoll('q', ['a', 'b'], 1);
  await s.react({ id: 'M1', fromMe: true, remoteJid: '919999999999@s.whatsapp.net' }, '✅');   // even a foreign key is re-homed
  await s.edit({ id: 'T1', remoteJid: '919999999999@g.us' }, 'edited');
  assert.ok(sock.sent.length === 4);
  for (const m of sock.sent) assert.equal(m.jid, SELF_PN);
  assert.equal(sock.sent[0].content.text, '🤖 hello');
  assert.equal(sock.sent[3].content.text, '🤖 edited');
  assert.equal(sock.sent[2].content.react.key.remoteJid, SELF_PN);
  assert.equal(sock.sent[3].content.edit.remoteJid, SELF_PN);
  for (const m of sock.sent) assert.ok(db.get('SELECT 1 x FROM sent WHERE id=?', m.opts.messageId), 'recorded');
});

test('rate limits: 8 scheduled/hour (digest, evening, reminder share it), 60 replies+polls/hour; replies are not blocked by the scheduled cap', async () => {
  let t = 1_000_000;
  const db = openDb(':memory:'), sock = sockSpy();
  const s = createSelf({ sock, db, selfLid: LID, now: () => t });
  for (let i = 0; i < 8; i++) await s.sendText('r', { kind: 'reminder' });
  await assert.rejects(() => s.sendText('x', { kind: 'digest' }), RateLimited);
  await s.sendText('direct reply still works');
  t += 3600_001;
  await s.sendText('r', { kind: 'reminder' });                        // window rolled over
  for (let i = 0; i < 60; i++) await s.sendText('chat');
  await assert.rejects(() => s.sendText('one too many'), RateLimited);
  await s.react({ id: 'M' }, '✅');                                    // reactions are not text volume
  assert.equal(sock.sent.filter((m) => m.jid !== SELF_PN).length, 0);
});

test('static check: sends are limited to self.mjs and the explicitly requested CLI', () => {
  const dir = new URL('../src/', import.meta.url);
  const hits = [];
  for (const f of readdirSync(dir)) {
    const src = readFileSync(new URL(f, dir), 'utf8').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    for (const pat of [/\.sendMessage\(/g, /relayMessage\(/g, /\.sendReceipt\(/g, /sendPresenceUpdate\(/g, /readMessages\(/g, /groupParticipantsUpdate\(/g, /\.updateBlockStatus\(/g]) {
      for (const _ of src.matchAll(pat)) hits.push(`${f}:${pat.source}`);
    }
  }
  assert.deepEqual(hits.sort(), ['cli-server.mjs:\\.sendMessage\\(', 'self.mjs:\\.sendMessage\\(']);
});

function routerEnv() {
  const e = env();
  const decoded = [];
  const self = { isSelfChat: (m) => isSelfChatKey(m?.key, LID) };
  const router = createRouter({ self, db: e.db, engine: e.engine, decode: (raw) => { decoded.push(raw); return ['✅ Task']; }, now: e.c, startedAt: e.c.t, log: (l, m) => e.logs.push(`${l} ${m}`) });
  return { ...e, router, decoded, handled: () => e.api.calls.length + e.io.calls.length, up: (...messages) => router({ messages }) };
}
const msg = (text, key = {}) => ({ key: { remoteJid: SELF, fromMe: true, id: 'R' + Math.random().toString(36).slice(2), ...key }, message: { conversation: text }, messageTimestamp: 0 });

test('router: other chats, groups, status, other senders and calls are dropped untouched', async () => {
  const r = routerEnv();
  await r.up(
    msg('t: leak', { remoteJid: '919999999999@s.whatsapp.net', fromMe: false }),
    msg('t: leak', { remoteJid: '919999999999@s.whatsapp.net' }),
    msg('t: leak', { remoteJid: '120363000000000000@g.us', participant: SELF }),
    msg('t: leak', { remoteJid: 'status@broadcast' }),
    msg('t: leak', { fromMe: false }),
  );
  assert.equal(r.api.calls.length, 0);
  assert.equal(r.io.calls.length, 0);
  assert.equal(r.db.get('SELECT COUNT(*) n FROM seen').n, 0, 'not even recorded');
  assert.equal(r.logs.length, 0, 'not logged');
});

test('router: poll updates from anyone but me are never decoded or acted on', async () => {
  const r = routerEnv();
  r.db.run("INSERT INTO polls(poll_id,batch_id,kind,creation,options,created_ts) VALUES('P1','b','single','{}','[]',0)");
  const upd = (key) => ({ key: { id: 'U' + Math.random(), ...key }, message: { pollUpdateMessage: { pollCreationMessageKey: { id: 'P1' }, vote: {} } } });
  await r.up(upd({ remoteJid: SELF, fromMe: false }), upd({ remoteJid: '120363@g.us', fromMe: false, participant: '9199@s.whatsapp.net' }), upd({ remoteJid: '9199@s.whatsapp.net', fromMe: true }));
  assert.equal(r.decoded.length, 0);
});

test('router: bot echoes (recorded ids), 🤖-prefixed text, duplicates and stale backlog are ignored', async () => {
  const r = routerEnv();
  r.db.run('INSERT INTO sent(id, ts) VALUES(?,0)', 'ECHO1');
  await r.up(msg('t: from the bot', { id: 'ECHO1' }), msg('🤖 t: bot text'), msg('  🤖 indented'));
  const stale = msg('t: ancient'); stale.messageTimestamp = Math.floor((r.c.t - 13 * 3600_000) / 1000);
  await r.up(stale);
  assert.equal(r.api.calls.length, 0);
  const dup = msg('t: once', { id: 'D1' });
  await r.up(dup, dup, dup);
  assert.equal(r.api.of('createTask').length, 1);
});

test('router: a vote that cannot be decrypted is logged as POLL_DECRYPT_FAILED and counted, nothing is filed', async () => {
  const e = env();
  const self = { isSelfChat: (m) => isSelfChatKey(m?.key, LID) };
  const router = createRouter({ self, db: e.db, engine: e.engine, decode: () => { throw new Error('bad tag'); }, now: e.c, startedAt: e.c.t, log: () => {} });
  await e.engine.handle(textEv('buy milk')); e.c.adv(61_000); await e.engine.tick();
  const pid = e.io.of('poll')[0].id;
  await router({ messages: [{ key: { remoteJid: SELF, fromMe: true, id: 'UPD1' }, message: { pollUpdateMessage: { pollCreationMessageKey: { id: pid }, vote: {} } } }] });
  assert.equal(e.api.of('createTask').length, 0);
  assert.equal(e.engine.stats().poll_failures_today, 1);
  assert.ok(e.logs.some((l) => /POLL_DECRYPT_FAILED poll=P\d+ reason=bad tag/.test(l)));
});

test('router: a decoded vote reaches the engine and files the task (end to end through the gate)', async () => {
  const e = env();
  const self = { isSelfChat: (m) => isSelfChatKey(m?.key, LID) };
  const router = createRouter({ self, db: e.db, engine: e.engine, decode: () => ['✅ Task'], now: e.c, startedAt: e.c.t, log: () => {} });
  await router({ messages: [msg('buy milk', { id: 'ORIG' })] });
  e.c.adv(61_000); await e.engine.tick();
  await router({ messages: [{ key: { remoteJid: LID, remoteJidAlt: SELF, fromMe: true, id: 'UPD2' }, message: { pollUpdateMessage: { pollCreationMessageKey: { id: e.io.of('poll')[0].id }, vote: {} } } }] });
  assert.equal(e.api.of('createTask').length, 1);
  assert.deepEqual(e.io.of('react').at(-1), { op: 'react', id: 'ORIG', emoji: '✅' });
});
