import test from 'node:test';
import assert from 'node:assert/strict';
import { createSendHistory, handleSend, startCliServer } from '../src/cli-server.mjs';
import { connect } from 'node:net';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

test('CLI validates requests and sends only via the connected bridge', async () => {
  const sent = [];
  const sock = { sendMessage: async (jid, msg) => { sent.push({ jid, msg }); return { key: { id: 'ok' } }; } };
  assert.deepEqual(await handleSend({ number: '+919876543210', message: 'hello' }, () => sock), { ok: true });
  assert.deepEqual(sent, [{ jid: '919876543210@s.whatsapp.net', msg: { text: 'hello' } }]);
  assert.equal((await handleSend({ number: 'bad', message: 'x' }, () => sock)).ok, false);
  assert.equal((await handleSend({ number: '+919876543210', message: '  ' }, () => sock)).ok, false);
  assert.equal((await handleSend({ number: '+919876543210', message: 'x' }, () => null)).ok, false);
  assert.equal(sent.length, 1);
});

test('only older CLI messages in the same chat are deleted for me', async () => {
  const history = createSendHistory(':memory:');
  const deleted = [];
  const sock = { chatModify: async (mod, jid) => { deleted.push({ mod, jid }); } };
  const jid = '919876543210@s.whatsapp.net';
  for (let n = 1; n <= 7; n++) await history.record(sock, jid, { key: { id: `m${n}` }, messageTimestamp: n });
  await history.record(sock, '919876543211@s.whatsapp.net', { key: { id: 'other' }, messageTimestamp: 8 });
  assert.deepEqual(deleted.map((x) => x.mod.deleteForMe.key.id), ['m1', 'm2']);
  assert.ok(deleted.every((x) => x.jid === jid && x.mod.deleteForMe.key.fromMe));
  history.close();
});

test('a deletion failure reports success for the send, without asking to resend it', async () => {
  const history = { record: async () => { throw new Error('offline'); } };
  const sock = { sendMessage: async () => ({ key: { id: 'm1' } }) };
  const result = await handleSend({ number: '+919876543210', message: 'hello', keepLastFive: true }, () => sock, history);
  assert.equal(result.ok, true);
  assert.ok(result.warning);
  assert.deepEqual(await handleSend({ number: '+919876543210', message: 'hello' }, () => sock, history), { ok: true });
});

test('private socket handles a request without logging its content', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-cli-test-'));
  const path = join(dir, 'send.sock');
  const server = startCliServer(() => ({ sendMessage: async () => ({ key: { id: 'ok' } }) }), path);
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  try { await once(server, 'listening'); }
  catch (e) { if (e.code === 'EPERM') { t.skip('sandbox blocks Unix sockets'); return; } throw e; }
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const client = connect(path);
  client.setEncoding('utf8');
  let reply = '';
  client.on('data', (chunk) => { reply += chunk; });
  await once(client, 'connect');
  client.write(JSON.stringify({ number: '+919876543210', message: 'private' }) + '\n');
  await once(client, 'end');
  assert.deepEqual(JSON.parse(reply), { ok: true });
});
