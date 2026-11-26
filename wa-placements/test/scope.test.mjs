import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, ROOT_NAMES, MAX_DEPTH } from '../src/store.mjs';
import { createCollector, content } from '../src/collector.mjs';
import { callTool, TOOLS } from '../src/tools.mjs';

const R1 = '100@g.us', R2 = '200@g.us', CHILD = '300@g.us', OTHER = '400@g.us';
const CODE = 'AbCdEfGhIjKlMnOpQrStUv', CODE2 = 'BcDeFgHiJkLmNoPqRsTuVw';
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'placement-test-'));
  const path = join(dir, 'test.db'), store = openStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const roots = { [R1]: { id: R1, subject: ROOT_NAMES[0] }, [R2]: { id: R2, subject: ROOT_NAMES[1] } };
  const calls = [];
  const sock = {
    groupFetchAllParticipating: async () => ({ ...roots, [OTHER]: { id: OTHER, subject: 'Private group' } }),
    groupGetInviteInfo: async c => { calls.push(['lookup',c]); return { id: CHILD, subject: 'Company placement' }; },
    groupAcceptInvite: async c => { calls.push(['join',c]); return CHILD; },
    fetchMessageHistory: async (...args) => { calls.push(['history',...args]); },
  };
  return { path, store, roots, calls, sock, collector: createCollector({ store, getSock: () => sock }) };
}
const message = (jid, id, text) => ({ key: { remoteJid: jid, id }, messageTimestamp: 1700000000, message: { conversation: text } });

test('ingests history and live root links; excludes DMs and unrelated groups before inspecting bodies; follows sub-group links', async t => {
  const { path, store, collector, calls, sock } = fixture(t);
  const GRAND = '310@g.us';
  sock.groupGetInviteInfo = async c => { calls.push(['lookup', c]); return c === CODE2 ? { id: GRAND, subject: 'Company SDE group' } : { id: CHILD, subject: 'Company placement' }; };
  sock.groupAcceptInvite = async c => { calls.push(['join', c]); return c === CODE2 ? GRAND : CHILD; };
  await collector.scan();
  const forbidden = { key: { remoteJid: OTHER, id: 'other' }, get message() { throw new Error('Unrelated body was inspected'); } };
  const dm = { key: { remoteJid: '123@s.whatsapp.net', id: 'dm' }, get message() { throw new Error('DM body was inspected'); } };
  await collector.ingest([message(CHILD, 'company', 'Apply before Friday'), forbidden, dm, message(R1, 'root-link', `Join https://chat.whatsapp.com/${CODE}`)]);
  await collector.ingest([message(CHILD, 'nested', `https://chat.whatsapp.com/${CODE2}`), message(R2, 'root2', 'Interview tomorrow')]);
  // A link posted inside a joined company group is followed too (joined in the same ingest, not an hour later).
  assert.deepEqual(calls.filter(c => c[0] === 'join'), [['join', CODE], ['join', CODE2]]);
  assert.equal(store.groups().length, 4);
  assert.equal(store.depthOf(GRAND), 2);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE jid=?').get(OTHER).n, 0);
  assert.throws(() => callTool('read_placement_messages', { jid: OTHER }, path), /outside/);
  assert.throws(() => callTool('read_placement_messages', { jid: '123@s.whatsapp.net' }, path), /outside/);
  assert.equal(callTool('search_placement_messages', { query: 'apply' }, path).messages[0].id, 'company');
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('pinned root IDs survive renames; same-named impostors never authorize reading', async t => {
  const { collector, roots, store } = fixture(t);
  await collector.scan();
  roots[R1].subject = 'Renamed by administrator';
  roots['999@g.us'] = { id: '999@g.us', subject: ROOT_NAMES[0] };
  await collector.scan();
  await collector.ingest([message('999@g.us', 'impostor', 'secret'), message(R1, 'real', 'allowed')]);
  assert.equal(store.query().length, 1);
  assert.equal(store.root(ROOT_NAMES[0]).jid, R1);
});

test('ambiguous root names fail closed on first setup', async t => {
  const { collector, roots, store } = fixture(t);
  roots['999@g.us'] = { id: '999@g.us', subject: ROOT_NAMES[0] };
  await assert.rejects(collector.scan(), /exactly one/);
  assert.equal(store.groups().length, 0);
});

test('pending approval cannot grant chat access, and operator gets a visible state', async t => {
  const { collector, sock, store, path } = fixture(t);
  sock.groupAcceptInvite = async () => undefined;
  await collector.scan();
  await collector.ingest([message(R1, 'invite', `https://chat.whatsapp.com/${CODE}`)]);
  assert.equal(store.allowed(CHILD), false);
  assert.equal(callTool('list_placement_invites', {}, path).invites[0].state, 'approval_required');
});

test('approval completion grants only the linked target even if the invitation is subsequently revoked', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1795000000000 });
  const { collector, sock, store, roots } = fixture(t);
  sock.groupAcceptInvite = async () => undefined;
  await collector.scan();
  await collector.ingest([message(R1, 'invite', `https://chat.whatsapp.com/${CODE}`)]);
  sock.groupFetchAllParticipating = async () => ({ ...roots, [CHILD]: { id: CHILD, subject: 'Approved company' } });
  sock.groupGetInviteInfo = async () => { throw new Error('revoked'); };
  store.db.exec('UPDATE invites SET attempted_at=0');
  t.mock.timers.tick(601_000); // the cached group list (≤10 min old) is refreshed and shows the approval
  await collector.processInvites();
  assert.equal(store.allowed(CHILD), true);
  assert.equal(store.allowed(OTHER), false);
  assert.equal(store.invites()[0].state, 'joined');
});

test('already joined targets are allowed without sending another join request', async t => {
  const { collector, sock, store, roots, calls } = fixture(t);
  sock.groupFetchAllParticipating = async () => ({ ...roots, [CHILD]: { id: CHILD } });
  await collector.scan();
  await collector.ingest([message(R2, 'invite', `https://chat.whatsapp.com/${CODE}`)]);
  assert.equal(store.allowed(CHILD), true);
  assert.equal(calls.some(c => c[0] === 'join'), false);
});

test('forbidden join responses retain the resolved target without claiming membership or approval submission', async t => {
  const { collector, sock, store } = fixture(t);
  sock.groupAcceptInvite = async () => { const error = new Error('forbidden'); error.output = { statusCode: 403 }; throw error; };
  await collector.scan();
  await collector.ingest([message(R1, 'blocked', `https://chat.whatsapp.com/${CODE}`)]);
  assert.equal(store.allowed(CHILD), false);
  assert.equal(store.invites()[0].state, 'blocked');
  assert.equal(store.invites()[0].target_jid, CHILD);
});

test('read/search validate all arguments and pagination, and SQL-shaped queries are literal', async t => {
  const { collector, path, store } = fixture(t);
  await collector.scan();
  await collector.ingest([message(R1, 'a', 'a'), message(R1, 'b', 'b'), message(R1, 'c', 'c')]);
  const p1 = callTool('read_placement_messages', { jid: R1, limit: 2 }, path);
  const p2 = callTool('read_placement_messages', { jid: R1, limit: 2, before_seq: p1.next_before_seq }, path);
  assert.deepEqual([...p1.messages, ...p2.messages].map(m => m.id), ['c','b','a']);
  assert.equal(callTool('search_placement_messages', { query: "' OR 1=1 --" }, path).messages.length, 0);
  for (const args of [{ jid: R1, limit: -1 }, { jid: R1, limit: 201 }, { jid: R1, limit: '50' }, { jid: R1, before_seq: 5, after_seq: 1 }, { jid: R1, sql: 'SELECT * FROM messages' }]) assert.throws(() => callTool('read_placement_messages', args, path));
  assert.ok(TOOLS.filter(t => t.name !== 'request_history_resync').every(t => t.annotations.readOnlyHint));
  const ro = openStore(path, { readOnly: true });
  assert.throws(() => ro.db.exec("DELETE FROM messages"), /readonly/); ro.close();
  assert.throws(() => store.addLinked(OTHER, 'Private', CHILD, 'fake'), /provenance/);
});

test('root descriptions supply links; backfill only requests allowed groups with real anchors, using milliseconds', async t => {
  const { collector, roots, store, calls } = fixture(t);
  roots[R1].desc = `https://chat.whatsapp.com/${CODE}`;
  await collector.scan();
  await collector.ingest([message(CHILD, 'anchor', 'hello')]);
  await collector.backfill();
  assert.equal(store.allowed(CHILD), true);
  assert.deepEqual(calls.filter(c => c[0] === 'history'), [['history',100,{ remoteJid: CHILD, id: 'anchor', fromMe: false },1700000000000]]);
});

test('transient invite failures persist and retry; duplicates are not rejoined', async t => {
  const { collector, sock, store } = fixture(t);
  let lookups = 0, joins = 0;
  sock.groupGetInviteInfo = async () => { if (++lookups === 1) throw new Error('offline'); return { id: CHILD, subject: 'Company' }; };
  sock.groupAcceptInvite = async () => { joins++; return CHILD; };
  await collector.scan();
  await collector.ingest([message(R1, 'link', `https://chat.whatsapp.com/${CODE}`)]);
  assert.equal(store.pending()[0].state, 'retry');
  store.db.exec('UPDATE invites SET attempted_at=0');
  await collector.processInvites(); await collector.scan();
  assert.equal(joins, 1);
  assert.equal(store.invites()[0].state, 'joined');
});

test('accepts bare/HTTPS links, wrapped captions and invite cards, while rejecting lookalike hosts', async t => {
  const { collector, calls, store } = fixture(t);
  await collector.scan();
  await collector.ingest([message(R1, 'bad', `https://evil.chat.whatsapp.com/${CODE} https://chat.whatsapp.com/${CODE}-bad`)]);
  assert.equal(store.invites().length, 0);
  const wrapped = { key: { remoteJid: R1, id: 'caption' }, message: { ephemeralMessage: { message: { imageMessage: { caption: `chat.whatsapp.com/${CODE}?mode=ems_copy_t` } } } } };
  await collector.ingest([wrapped]);
  assert.deepEqual(calls.filter(c => c[0] === 'join'), [['join', CODE]]);
  assert.equal(content({ message: { groupInviteMessage: { groupName: 'Company', inviteCode: CODE2 } } }).text, `Company\nhttps://chat.whatsapp.com/${CODE2}`);
});

test('backfill waiting for a real message retries that group once when an anchor arrives', async t => {
  const { collector, store, calls } = fixture(t);
  await collector.scan();
  await collector.backfill();
  assert.equal(calls.filter(c => c[0] === 'history').length, 0);
  await collector.ingest([message(R1, 'first-live', 'Update')]);
  await collector.ingest([message(R1, 'second-live', 'More updates')]);
  assert.equal(calls.filter(c => c[0] === 'history').length, 1);
  assert.equal(store.status().backfill.results.find(r => r.jid === R1).state, 'requested');
  assert.equal(store.status().backfill.results.find(r => r.jid === R2).state, 'no_history_anchor');
});

test('timeline orders by time then group, filters by IST day, and skips empty protocol rows', async t => {
  const { collector, path, store } = fixture(t);
  await collector.scan();
  const at = (jid, id, ts, text) => ({ key: { remoteJid: jid, id }, messageTimestamp: ts, message: { conversation: text } });
  // 2026-11-05 00:30 IST = 2026-11-04 19:00 UTC
  const d = Date.UTC(2026, 10, 4, 19, 0) / 1000;
  await collector.ingest([at(R2, 'late', d + 3600, 'b'), at(R1, 'early', d, 'a'), at(R1, 'same-time', d + 3600, 'c'), at(R1, 'prev-day', d - 3600, 'x'),
    { key: { remoteJid: R1, id: 'reaction' }, messageTimestamp: d, message: { reactionMessage: { text: '👍', key: { id: 'early' } } } }]);
  const day = callTool('placement_timeline', { date: '2026-11-05' }, path);
  assert.deepEqual(day.messages.map(m => m.id), ['early', 'late', 'same-time']); // same minute: ROOT-I… sorts before ROOT-M…
  assert.equal(day.messages[0].time_ist, '00:30 IST');
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM messages WHERE id='reaction'").get().n, 0);
  assert.throws(() => callTool('placement_timeline', { date: '5/11' }, path), /date/);
  assert.throws(() => callTool('read_placement_messages', { jid: R1, order: 'random' }, path));
});

test('edits update stored text; quoted ids are kept; media saved within caps and readable via tool', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'placement-media-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { store, path, sock } = fixture(t);
  const collector = createCollector({ store, getSock: () => sock, download: async () => Buffer.from('jpegbytes'), mediaDir: dir });
  await collector.scan();
  const now = Math.floor(Date.now() / 1000);
  await collector.ingest([
    { key: { remoteJid: R1, id: 'orig' }, messageTimestamp: now, message: { extendedTextMessage: { text: 'Test at 10am', contextInfo: { stanzaId: 'parent' } } } },
    { key: { remoteJid: R1, id: 'edit1' }, messageTimestamp: now + 5, message: { protocolMessage: { type: 14, key: { id: 'orig' }, editedMessage: { conversation: 'Test at 11am, CRC 101' } } } },
    { key: { remoteJid: R1, id: 'poster' }, messageTimestamp: now, message: { imageMessage: { caption: 'Venue', mimetype: 'image/jpeg', fileLength: 1000 } } },
    { key: { remoteJid: R1, id: 'huge' }, messageTimestamp: now, message: { imageMessage: { caption: 'Big', mimetype: 'image/jpeg', fileLength: 9e6 } } },
  ]);
  const orig = store.db.prepare("SELECT * FROM messages WHERE id='orig'").get();
  assert.equal(orig.text, 'Test at 11am, CRC 101');
  assert.equal(orig.quoted_id, 'parent');
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM messages WHERE id='edit1'").get().n, 0);
  const media = callTool('get_placement_media', { jid: R1, id: 'poster' }, path);
  assert.ok(media.path.startsWith(dir));
  assert.equal(statSync(media.path).mode & 0o777, 0o600);
  assert.equal(callTool('get_placement_media', { jid: R1, id: 'huge' }, path).path, null);
  assert.throws(() => callTool('get_placement_media', { jid: OTHER, id: 'x' }, path), /outside/);
});

test('resync is rate limited and only runs scan + backfill', async t => {
  const { collector } = fixture(t);
  const first = await collector.resync();
  assert.equal(first.state, 'requested');
  assert.equal((await collector.resync()).state, 'rate_limited');
});

test('skipped empty messages are counted by type, never stored', async t => {
  const { collector, store } = fixture(t);
  await collector.scan();
  await collector.ingest([{ key: { remoteJid: R1, id: 'join1' }, messageStubType: 27, messageTimestamp: 1700000000 },
    { key: { remoteJid: R1, id: 'react' }, messageTimestamp: 1700000000, message: { reactionMessage: { text: '👍', key: { id: 'x' } } } }]);
  assert.deepEqual(store.status().skipped_types, { 'stub:27': 1, reactionMessage: 1 });
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM messages').get().n, 0);
});

test('descriptions refresh only allowed groups, survive failures, track clearing, and sub-group descriptions supply links', async t => {
  const { store, collector, sock, path } = fixture(t);
  store.pinRoot(R1, ROOT_NAMES[0]);
  store.pinRoot(R2, ROOT_NAMES[1]);
  store.addLinked(CHILD, 'Company', R1, 'link');
  const fetched = [];
  sock.groupFetchAllParticipating = async () => Object.fromEntries([R1, R2, CHILD, OTHER].map(jid => {
    fetched.push(jid);
    return [jid, { id: jid, desc: jid === CHILD ? `Nested https://chat.whatsapp.com/${CODE2}` : 'Root About' }];
  }));
  await collector.refreshDescriptions();
  assert.deepEqual(new Set(fetched), new Set([R1, R2, CHILD, OTHER]));
  assert.equal(store.invites().length, 1); // the company group's description link
  const groups = callTool('list_placement_groups', {}, path).groups;
  assert.match(groups.find(g => g.jid === CHILD).description, /Nested/);
  const initial = groups.find(g => g.jid === R1);
  assert.ok(initial.description_checked_at);
  await collector.groupUpdates([{ id: OTHER, get desc() { throw new Error('out of scope'); } }]);
  await collector.groupUpdates([{ id: R1, subject: 'Partial event' }]);
  assert.equal(store.groups().find(g => g.jid === R1).description, 'Root About');
  sock.groupFetchAllParticipating = async () => { throw new Error('offline'); };
  await collector.refreshDescriptions();
  assert.equal(store.groups().find(g => g.jid === R1).description_checked_at, initial.description_checked_at);
  await collector.groupUpdates([{ id: R1, desc: '' }]);
  assert.equal(store.groups().find(g => g.jid === R1).description, '');
  assert.equal(store.query().length, 0);
  await collector.groupUpdates([{ id: R1, desc: `Join https://chat.whatsapp.com/${CODE}` }]);
  assert.equal(store.invites().length, 2);
});

test('sub-group links are followed at most MAX_DEPTH hops from a root; out-of-scope groups never authorize links', async t => {
  const { store, collector, sock, calls } = fixture(t);
  assert.equal(MAX_DEPTH, 3);
  const chain = ['301@g.us', '302@g.us', '303@g.us', '304@g.us'];
  const codes = ['Aa1Bb2Cc3Dd4Ee5Ff6Gg7H', 'Ii8Jj9Kk0Ll1Mm2Nn3Oo4P', 'Qq5Rr6Ss7Tt8Uu9Vv0Ww1X', 'Yy2Zz3Aa4Bb5Cc6Dd7Ee8F'];
  sock.groupGetInviteInfo = async c => { calls.push(['lookup', c]); const i = codes.indexOf(c); return { id: chain[i], subject: `Level ${i + 1}` }; };
  sock.groupAcceptInvite = async c => { calls.push(['join', c]); return chain[codes.indexOf(c)]; };
  await collector.scan();
  await collector.ingest([message(R1, 'l0', `https://chat.whatsapp.com/${codes[0]}`)]);
  await collector.ingest([message(chain[0], 'l1', `https://chat.whatsapp.com/${codes[1]}`)]);
  await collector.ingest([message(chain[1], 'l2', `https://chat.whatsapp.com/${codes[2]}`)]);
  await collector.ingest([message(chain[2], 'l3', `https://chat.whatsapp.com/${codes[3]}`)]); // depth-3 group: read, links not followed
  assert.deepEqual(calls.filter(c => c[0] === 'join').map(c => c[1]), codes.slice(0, 3));
  assert.deepEqual(chain.map(j => store.depthOf(j)), [1, 2, 3, null]);
  assert.ok(store.allowed(chain[2]) && !store.allowed(chain[3]));
  assert.equal(store.query({ jid: chain[2] }).length, 1);
  assert.throws(() => store.discover(codes[3], chain[2], 'x'), /MAX_DEPTH/);
  assert.throws(() => store.discover(codes[3], OTHER, 'x'), /MAX_DEPTH/);
  assert.throws(() => store.addLinked('305@g.us', 'x', chain[2], 'x'), /provenance/);
});

test('a new link is joined immediately even when the membership list is throttled; 409 means already a member', async t => {
  const { store, collector, sock, calls } = fixture(t);
  await collector.scan();
  sock.groupFetchAllParticipating = async () => { const e = new Error('rate-overlimit'); e.output = { statusCode: 429 }; throw e; };
  await collector.ingest([message(R1, 'n1', `https://chat.whatsapp.com/${CODE}`)]);
  assert.deepEqual(calls.filter(c => c[0] === 'join'), [['join', CODE]]);
  assert.equal(store.rootInvites().find(i => i.code === CODE).state, 'joined');
  sock.groupGetInviteInfo = async () => ({ id: '320@g.us', subject: 'Already in' });
  sock.groupAcceptInvite = async () => { const e = new Error('conflict'); e.output = { statusCode: 409 }; throw e; };
  await collector.ingest([message(R1, 'n2', `https://chat.whatsapp.com/${CODE2}`)]);
  assert.equal(store.rootInvites().find(i => i.code === CODE2).state, 'joined');
  assert.ok(store.allowed('320@g.us'));
});

test('hourly sweep re-clicks every root link we are not in, skips current memberships, and requests recent root history', async t => {
  const { collector, sock, store, roots, calls } = fixture(t);
  const LEFT = '500@g.us';
  const targets = { [CODE]: { id: CHILD, subject: 'Still member' }, [CODE2]: { id: LEFT, subject: 'Left group' } };
  sock.groupGetInviteInfo = async c => { calls.push(['lookup', c]); return targets[c]; };
  sock.groupAcceptInvite = async c => { calls.push(['join', c]); roots[targets[c].id] = { id: targets[c].id, subject: targets[c].subject }; return targets[c].id; };
  await collector.scan();
  await collector.ingest([message(R1, 'a', `https://chat.whatsapp.com/${CODE}`), message(R2, 'b', `https://chat.whatsapp.com/${CODE2}`)]);
  assert.equal(store.rootInvites().filter(i => i.state === 'joined').length, 2);
  delete roots[LEFT]; // user left (or was removed from) one group
  calls.length = 0;
  const r = await collector.sweep();
  assert.deepEqual(calls.filter(c => c[0] === 'join'), [['join', CODE2]]);
  assert.deepEqual(r.newly_joined, ['Left group']);
  assert.equal(r.states.joined, 2);
  assert.equal(calls.filter(c => c[0] === 'history').length, 2);
  // A failing link is retried on the next sweep even inside its backoff window.
  sock.groupGetInviteInfo = async c => { calls.push(['lookup', c]); const e = new Error('server'); e.output = { statusCode: 500 }; throw e; };
  delete roots[LEFT];
  await collector.sweep();
  assert.equal(store.rootInvites().find(i => i.code === CODE2).state, 'retry');
  calls.length = 0;
  await collector.processInvites();
  assert.equal(calls.length, 0, 'normal loop respects backoff');
  await collector.sweep();
  assert.ok(calls.some(c => c[0] === 'lookup' && c[1] === CODE2), 'sweep bypasses backoff');
});

test('links you send in your own self-chat are tracked and joined; bot replies, other DMs and old replays are not', async t => {
  const { collector, sock, store, calls } = fixture(t);
  const SELF = '910000000000@s.whatsapp.net', SELF_LID = '12345@lid';
  sock.user = { id: '910000000000:7@s.whatsapp.net', lid: '12345:7@lid' };
  const CODE3 = 'CdEfGhIjKlMnOpQrStUvWx', CODE4 = 'DeFgHiJkLmNoPqRsTuVwXy', CODE5 = 'EfGhIjKlMnOpQrStUvWxYz';
  const nowS = Math.floor(Date.now() / 1000);
  const msg = (jid, id, text, fromMe = true, ts = nowS) => ({ key: { remoteJid: jid, id, fromMe }, messageTimestamp: ts, message: { conversation: text } });
  await collector.scan();
  const otherDm = { key: { remoteJid: '919999999999@s.whatsapp.net', id: 'AC' + '1'.repeat(30), fromMe: false }, get message() { throw new Error('Other DM body was inspected'); } };
  const botReply = { key: { remoteJid: SELF, id: '3EB0739C64679DC090A4AE', fromMe: true }, messageTimestamp: nowS, get message() { throw new Error('Bot reply body was inspected'); } };
  await collector.ingest([
    otherDm, botReply,
    msg(SELF, 'AC' + 'A'.repeat(30), `https://chat.whatsapp.com/${CODE3}`),
    msg(SELF_LID, 'AC' + 'B'.repeat(30), `track this https://chat.whatsapp.com/${CODE4}?mode=gi_t`),
    msg(SELF, 'AC' + 'C'.repeat(30), `https://chat.whatsapp.com/${CODE5}`, true, nowS - 3 * 86400),
  ]);
  const tracked = store.rootInvites().map(i => [i.code, i.state, i.source_message_id.startsWith('self:')]);
  assert.deepEqual(tracked.sort(), [[CODE3, 'joined', true], [CODE4, 'joined', true]].sort());
  // Both links point at the same fixture group: joined once, the second is recognised as already a member.
  assert.deepEqual(calls.filter(c => c[0] === 'join').map(c => c[1]), [CODE3]);
  assert.equal(store.allowed(CHILD), true);
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM messages WHERE jid NOT LIKE '%@g.us'").get().n, 0, 'self-chat text is never stored');
});
