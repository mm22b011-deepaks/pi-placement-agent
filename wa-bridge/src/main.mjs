// The bridge: Baileys <-> Engine. Runs as a systemd service. Exit code 78 = needs re-link (the unit does NOT restart on 78).
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { connect, assertSelf, log, AUTH_DIR, AUTH_DB } from './common.mjs';
import { authDbExists } from './authstore.mjs';
import { openDb, fromJSON } from './db.mjs';
import { createApi } from './api.mjs';
import { Engine } from './engine.mjs';
import { createSelf } from './self.mjs';
import { createRouter } from './router.mjs';
import { decodeVote } from './votes.mjs';
import { createTranscriber } from './voice.mjs';
import { createHttp } from './http.mjs';
import pino from 'pino';

const env = process.env;
const DB_PATH = env.BRIDGE_DB || '/var/lib/wa-bridge/bridge.db';
const TMP = env.WA_TMP || '/var/lib/wa-bridge/tmp';
mkdirSync(TMP, { recursive: true });
for (const d of readdirSync(TMP)) if (d.startsWith('voice-')) rmSync(`${TMP}/${d}`, { recursive: true, force: true });   // left by an interrupted transcription

if (!authDbExists(AUTH_DB, AUTH_DIR)) {
  log('FATAL', `no WhatsApp session in ${AUTH_DB}. Link first:  cd /opt/wa-bridge && /opt/node/bin/node src/link.mjs   (see /opt/taskd/README.md)`);
  process.exit(78);
}

const db = openDb(DB_PATH);
const api = createApi({ url: env.TASKD_URL || 'http://127.0.0.1:8765', token: env.TASKD_TOKEN });
let self = null, me = null, transcribe = null;

const io = {
  sendText: (...a) => need().sendText(...a),
  sendPoll: (...a) => need().sendPoll(...a),
  react: (...a) => need().react(...a),
  edit: (...a) => need().edit(...a),
  transcribe: (raw) => { if (!transcribe) throw new Error('not connected'); return transcribe(raw); },
};
const need = () => { if (!self) throw new Error('whatsapp not connected'); return self; };
const engine = new Engine({ db, api, io, log, cfg: env.BATCH_WINDOW_MS ? { batchWindowMs: Number(env.BATCH_WINDOW_MS) } : {} });
const router = createRouter({ self: { isSelfChat: (m) => !!self && self.isSelfChat(m) }, db, engine, decode: (raw, creation) => decodeVote(raw, creation, me), log });

const server = createHttp({ token: env.BRIDGE_TOKEN, getSelf: () => self, engine, log });
server.listen(Number(env.BRIDGE_PORT || 8766), '127.0.0.1', () => log('INFO', 'local API on 127.0.0.1:8766'));

let ticking = false;
setInterval(async () => {
  if (ticking || !self) return;
  ticking = true;
  try { await engine.tick(); } catch (e) { log('ERROR', `tick: ${e.message}`); } finally { ticking = false; }
}, 1_000);
setInterval(() => db.prune(), 6 * 3600_000);          // housekeeping: keep only what is still needed

const fatal = (err) => {
  log('FATAL', `WhatsApp session ended (${err.message}). NOT retrying. Re-link: sudo systemctl stop wa-bridge; ` +
    `rm -rf ${AUTH_DB} ${AUTH_DIR}; cd /opt/wa-bridge && /opt/node/bin/node src/link.mjs; sudo systemctl start wa-bridge`);
  process.exit(78);
};

await connect({
  getMessage: async (key) => { const r = db.get('SELECT creation FROM polls WHERE poll_id=?', key.id); return r ? fromJSON(r.creation).message : undefined; },
  onFatal: fatal,
  onOpen: async (sock) => {
    me = assertSelf(sock);
    self = createSelf({ sock, db, selfLid: me.lid });
    transcribe = createTranscriber({ sock, logger: pino({ level: 'silent' }) });
    sock.ev.on('messages.upsert', ({ messages, type }) => { if (type === 'notify' || type === 'append') router({ messages }); });
    log('INFO', 'connected', { pn: me.pn, lid: !!me.lid, mode: engine.mode() });
  },
}).catch(fatal);

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { log('INFO', `${sig}, shutting down`); server.close(); db.close(); process.exit(0); });
process.on('unhandledRejection', (e) => log('ERROR', `unhandledRejection: ${e?.message || e}`));
