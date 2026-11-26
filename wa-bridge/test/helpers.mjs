import { openDb } from '../src/db.mjs';
import { Engine, OPT, NONE_OPT } from '../src/engine.mjs';

export const SELF = '910000000000@s.whatsapp.net';
export { OPT, NONE_OPT };
export const MIN = 60_000, HOUR = 3600_000;

export function clock(t0 = Date.parse('2026-10-25T13:00:00+05:30')) {
  const c = () => c.t; c.t = t0; c.adv = (ms) => { c.t += ms; }; return c;
}

export function fakeIo() {
  const io = { calls: [], n: 0 };
  const key = (id) => ({ remoteJid: SELF, fromMe: true, id });
  io.sendText = async (text, o = {}) => { if (!text.startsWith('🤖')) text = '🤖 ' + text; const id = `T${++io.n}`; io.calls.push({ op: 'text', text, quoted: o.quoted, id }); return { id, key: key(id) }; };
  io.sendPoll = async (name, values, count, o = {}) => {
    const id = `P${++io.n}`;
    io.calls.push({ op: 'poll', name, values, count, quoted: o.quoted, id });
    return { id, key: key(id), creation: { key: key(id), message: { pollCreationMessageV3: { name, options: values.map((v) => ({ optionName: v })) }, messageContextInfo: { messageSecret: new Uint8Array(32).fill(7) } } } };
  };
  io.react = async (k, emoji) => { io.calls.push({ op: 'react', id: k.id, emoji }); };
  io.edit = async (k, text) => { if (!text.startsWith('🤖')) text = '🤖 ' + text; io.calls.push({ op: 'edit', id: k.id, text }); };
  io.transcribe = async () => ({ text: io.transcript ?? 'on friday 6 pm submit alpha', seconds: 8 });
  io.of = (op) => io.calls.filter((c) => c.op === op);
  io.texts = () => io.of('text').map((c) => c.text);
  return io;
}

export function fakeApi() {
  const api = { calls: [], items: [], nextId: 1 };
  api.guess = (text) => ({ is_task: !/^idea/i.test(text), confidence: 0.6, due: /fri|sat|today|tomorrow/i.test(text) ? '2026-10-30T18:00:00+05:30' : null, due_human: /fri|sat|today|tomorrow/i.test(text) ? 'Fri 18:00' : 'no date', date_only: false });
  const log = (op, ...a) => api.calls.push({ op, a });
  api.classify = async (t) => api.guess(t);
  const mk = (text, kind, o = {}) => { const v = { id: api.nextId++, title: text.replace(/ on fri.*| fri.*| 6 pm.*/i, '').replace(/^./, (c) => c.toUpperCase()), kind, due: o.due && o.due !== 'none' ? '2026-10-31T10:00:00+05:30' : null, due_human: o.due && o.due !== 'none' ? 'Sat 10:00' : 'no date', list: kind === 'note' ? 'Notes' : 'Inbox' }; api.items.push(v); return v; };
  api.createTask = async (t, o = {}) => { log('createTask', t, o); return mk(t, 'task', o); };
  api.createNote = async (t, o = {}) => { log('createNote', t, o); return mk(t, 'note', o); };
  api.list = async (f) => { log('list', f); return api.items.filter((i) => i.kind === 'task'); };
  api.done = async (id) => { log('done', id); const v = api.items.find((i) => i.id === id); if (!v) throw Object.assign(new Error(`no open item #${id}`), { status: 404 }); return { ...v, recurring_next: id === 9 ? 'Mon 02 Nov 09:00' : null }; };
  api.del = async (id) => { log('del', id); const v = api.items.find((i) => i.id === id); if (!v) throw Object.assign(new Error(`no open item #${id}`), { status: 404 }); return v; };
  api.undo = async () => { log('undo'); return { undone: 'done', item: api.items[0] }; };
  api.setKind = async (id, kind) => { log('setKind', id, kind); const v = api.items.find((i) => i.id === id); v.kind = kind; return v; };
  api.get = async (id) => api.items.find((i) => i.id === id);
  api.patchDue = async (id, txt) => { log('patchDue', id, txt); if (/blah/.test(txt)) throw Object.assign(new Error('could not read a date'), { status: 422 }); const v = api.items.find((i) => i.id === id); v.due = '2026-10-31T10:00:00+05:30'; v.due_human = 'Sat 10:00'; return v; };
  api.of = (op) => api.calls.filter((c) => c.op === op);
  return api;
}

let seq = 0;
export function textEv(text, { quotedId = null, id } = {}) {
  id = id || `M${++seq}`;
  const key = { remoteJid: SELF, fromMe: true, id };
  return { type: 'text', id, key, text, quotedId, ts: 0, raw: { key, message: { conversation: text } } };
}

export function env({ cfg } = {}) {
  const db = openDb(':memory:');
  const c = clock(), io = fakeIo(), api = fakeApi(), logs = [];
  const mk = () => new Engine({ db, api, io, now: c, log: (l, m) => logs.push(`${l} ${m}`), cfg });
  const engine = mk();
  return { db, c, io, api, engine, logs, restart: mk };
}

// send text and let the 60 s batch window close so the poll goes out
export async function sendAndPoll(e, text, opts) {
  const ev = textEv(text, opts);
  await e.engine.handle(ev);
  e.c.adv(61_000);
  await e.engine.tick();
  return ev;
}
