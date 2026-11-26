// Vote handling against WhatsApp's real encryption scheme (independent re-implementation of the ENCRYPT side).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { proto } from 'baileys';
import { decodeVote } from '../src/votes.mjs';
import { toJSON, fromJSON } from '../src/db.mjs';
import { OPT } from '../src/engine.mjs';

const PN = '910000000000@s.whatsapp.net', LID = '100000000000000@lid';
const me = { pn: PN, lid: LID };
const sha = (s) => createHash('sha256').update(Buffer.from(s)).digest();

function creation(secret = randomBytes(32)) {
  const id = '3EB0' + randomBytes(8).toString('hex').toUpperCase();
  return {
    key: { remoteJid: PN, fromMe: true, id },
    message: {
      pollCreationMessageV3: { name: 'q', options: [OPT.TASK, OPT.NOTE, OPT.FIX].map((optionName) => ({ optionName })), selectableOptionsCount: 1 },
      messageContextInfo: { messageSecret: secret },
    },
  };
}

// WhatsApp: key = HMAC(HMAC(secret, 0^32), pollId|creator|voter|"Poll Vote"|0x01); AES-256-GCM, aad = pollId\0voter
function encryptVote(cr, selected, { creator, voter }) {
  const sign = Buffer.concat([cr.key.id, creator, voter, 'Poll Vote'].map((x) => Buffer.from(x)).concat([Buffer.from([1])]));
  const key0 = createHmac('sha256', new Uint8Array(32)).update(cr.message.messageContextInfo.messageSecret).digest();
  const encKey = createHmac('sha256', key0).update(sign).digest();
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', encKey, iv);
  c.setAAD(Buffer.from(`${cr.key.id}\u0000${voter}`));
  const plain = proto.Message.PollVoteMessage.encode({ selectedOptions: selected.map(sha) }).finish();
  const encPayload = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  return { encPayload, encIv: iv };
}

const update = (cr, vote, remoteJid = LID) => ({
  key: { remoteJid, remoteJidAlt: PN, fromMe: true, id: 'U' + randomBytes(4).toString('hex'), participant: '' },
  message: { pollUpdateMessage: { pollCreationMessageKey: { remoteJid: LID, fromMe: true, id: cr.key.id }, vote, senderTimestampMs: Date.now() } },
});

test('decodes a vote signed with the LID form (what WhatsApp did in the live spike)', () => {
  const cr = creation();
  const raw = update(cr, encryptVote(cr, [OPT.TASK], { creator: LID, voter: LID }));
  assert.deepEqual(decodeVote(raw, cr, me), [OPT.TASK]);
});

test('also decodes the phone-number form', () => {
  const cr = creation();
  const raw = update(cr, encryptVote(cr, [OPT.NOTE], { creator: PN, voter: PN }), PN);
  assert.deepEqual(decodeVote(raw, cr, me), [OPT.NOTE]);
});

test('every option round-trips, including emoji + comma in "✏️ Task, fix date"', () => {
  for (const opt of [OPT.TASK, OPT.NOTE, OPT.FIX]) {
    const cr = creation();
    assert.deepEqual(decodeVote(update(cr, encryptVote(cr, [opt], { creator: LID, voter: LID })), cr, me), [opt]);
  }
});

test('multi-select votes decode to all ticked names; empty selection decodes to []', () => {
  const cr = creation();
  assert.deepEqual(decodeVote(update(cr, encryptVote(cr, [OPT.TASK, OPT.FIX], { creator: LID, voter: LID })), cr, me), [OPT.TASK, OPT.FIX]);
  assert.deepEqual(decodeVote(update(cr, encryptVote(cr, [], { creator: LID, voter: LID })), cr, me), []);
});

test('survives the SQLite round trip (BufferJSON keeps the messageSecret bytes)', () => {
  const cr = creation();
  const stored = fromJSON(toJSON(cr));
  assert.ok(stored.message.messageContextInfo.messageSecret.length === 32);
  assert.deepEqual(decodeVote(update(cr, encryptVote(cr, [OPT.TASK], { creator: LID, voter: LID })), stored, me), [OPT.TASK]);
});

test('wrong secret, tampered payload or another voter identity -> throws (no silent mis-decode)', () => {
  const cr = creation();
  const good = update(cr, encryptVote(cr, [OPT.TASK], { creator: LID, voter: LID }));
  assert.throws(() => decodeVote(good, { ...cr, message: { ...cr.message, messageContextInfo: { messageSecret: randomBytes(32) } } }, me), /no JID combination/);
  const bad = structuredClone(good); bad.message.pollUpdateMessage.vote.encPayload = Buffer.from(good.message.pollUpdateMessage.vote.encPayload.map((b, i) => (i === 3 ? b ^ 1 : b)));
  assert.throws(() => decodeVote(bad, cr, me), /no JID combination/);
  const stranger = update(cr, encryptVote(cr, [OPT.TASK], { creator: LID, voter: '99999999@s.whatsapp.net' }));
  assert.throws(() => decodeVote(stranger, cr, me), /no JID combination/);
  assert.throws(() => decodeVote(good, { key: cr.key, message: { pollCreationMessageV3: {} } }, me), /messageSecret/);
});

// ---- regression: the REAL message object Baileys returns from sendMessage (a protobuf instance), not a hand-built one.
// Its own toJSON() turned messageSecret into a base64 string, and every vote on a stored poll then failed to authenticate.
import { generateWAMessage } from 'baileys';
import { compactCreation } from '../src/db.mjs';

async function realCreation() {
  const quoted = { key: { remoteJid: PN, fromMe: true, id: 'ORIG' }, message: { conversation: 'buy milk' } };
  return generateWAMessage(PN, { poll: { name: '🤖 q', values: [OPT.TASK, OPT.NOTE, OPT.FIX], selectableCount: 1 } },
    { quoted, userJid: '910000000000:31@s.whatsapp.net', messageId: '3EB0' + randomBytes(8).toString('hex').toUpperCase() });
}

test('REGRESSION real Baileys message -> compact record -> SQLite JSON -> decrypts a vote', async () => {
  const real = await realCreation();
  assert.ok(Buffer.isBuffer(real.message.messageContextInfo.messageSecret));
  const stored = toJSON(compactCreation(real));
  const cr = fromJSON(stored);
  assert.ok(Buffer.isBuffer(cr.message.messageContextInfo.messageSecret) && cr.message.messageContextInfo.messageSecret.length === 32);
  assert.ok(stored.length < 400, `stored ${stored.length} bytes`);
  for (const opt of [OPT.TASK, OPT.NOTE, OPT.FIX]) {
    const raw = update(cr, encryptVote(cr, [opt], { creator: LID, voter: LID }));
    assert.deepEqual(decodeVote(raw, cr, me), [opt]);
  }
});

test('REGRESSION naive JSON of the real protobuf message loses the bytes (why compactCreation exists)', async () => {
  const real = await realCreation();
  const naive = JSON.parse(JSON.stringify(real, (await import('baileys')).BufferJSON.replacer));
  assert.equal(typeof naive.message.messageContextInfo.messageSecret, 'string');       // the bug
});

test('polls already stored in the old string form still decrypt (legacy rows)', async () => {
  const real = await realCreation();
  const legacy = JSON.parse(JSON.stringify(real, (await import('baileys')).BufferJSON.replacer));      // secret is a string here
  const bytesForm = fromJSON(toJSON(compactCreation(real)));
  const raw = update(bytesForm, encryptVote(bytesForm, [OPT.NOTE], { creator: LID, voter: LID }));
  raw.message.pollUpdateMessage.pollCreationMessageKey.id = legacy.key.id;
  assert.deepEqual(decodeVote(raw, legacy, me), [OPT.NOTE]);
  assert.throws(() => decodeVote(raw, { ...legacy, message: { ...legacy.message, messageContextInfo: { messageSecret: 'AAAA' } } }, me), /no JID combination/);
});
