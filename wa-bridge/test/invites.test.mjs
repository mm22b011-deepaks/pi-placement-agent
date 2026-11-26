import test from 'node:test';
import assert from 'node:assert/strict';
import { createInviteWatcher, inviteCodes } from '../src/invites.mjs';

const code = 'AbCdEfGhIjKlMnOpQrStUv';
const message = (jid, text) => ({ key: { remoteJid: jid }, message: { conversation: text } });

test('only real invite URLs in message text and captions are extracted', () => {
  assert.deepEqual(inviteCodes(message('x@g.us', `Join https://chat.whatsapp.com/${code}.`)), [code]);
  assert.deepEqual(inviteCodes(message('x@g.us', `https://evil.chat.whatsapp.com/${code} https://chat.whatsapp.com/${code}-bad`)), []);
  assert.deepEqual(inviteCodes({ message: { ephemeralMessage: { message: { imageMessage: { caption: `https://chat.whatsapp.com/${code}` } } } } }), [code]);
});

test('joins once only for a live message in a named group', async () => {
  const accepted = [], logs = [];
  const sock = { groupMetadata: async (jid) => ({ subject: jid === 'yes@g.us' ? 'ROOT-I Placements 2026-27' : 'Other' }), groupAcceptInvite: async (c) => { accepted.push(c); return 'new@g.us'; } };
  const watch = createInviteWatcher({ getSock: () => sock, log: (...args) => logs.push(args) });
  const link = `https://chat.whatsapp.com/${code}`;
  await watch({ type: 'append', messages: [message('yes@g.us', link)] });
  await watch({ type: 'notify', messages: [message('no@g.us', link), message('a@s.whatsapp.net', link), message('yes@g.us', link), message('yes@g.us', link)] });
  assert.deepEqual(accepted, [code]);
  assert.ok(!JSON.stringify(logs).includes(code));
});

test('a transient lookup failure does not discard the invite', async () => {
  let calls = 0, accepted = 0;
  const sock = {
    groupMetadata: async () => { if (++calls === 1) throw new Error('offline'); return { subject: 'ROOT-M Placements 2026-27' }; },
    groupAcceptInvite: async () => { accepted++; return 'new@g.us'; },
  };
  const watch = createInviteWatcher({ getSock: () => sock, log: () => {} });
  const event = { type: 'notify', messages: [message('yes@g.us', `https://chat.whatsapp.com/${code}`)] };
  await watch(event);
  await watch(event);
  assert.equal(accepted, 1);
});
