// Connection helper shared by link.mjs, the spike and the bridge.
import makeWASocket, {
  DisconnectReason, jidNormalizedUser, Browsers, fetchLatestBaileysVersion,
  isJidBroadcast, isJidNewsletter, isJidStatusBroadcast,
} from 'baileys';
import pino from 'pino';
import { useSqliteAuthState } from './authstore.mjs';

// libsignal prints whole session objects (including key material) via console.info/warn. Never let that reach the journal.
console.info = () => {};
console.warn = () => {};

// HARD-CODED: the linked account identity. Individual consumers enforce chat scope.
export const SELF_PN = '910000000000@s.whatsapp.net';
export const AUTH_DIR = process.env.WA_AUTH_DIR || '/var/lib/wa-bridge/auth';          // legacy multi-file folder (import only)
export const AUTH_DB = process.env.WA_AUTH_DB || '/var/lib/wa-bridge/auth.db';
export const FATAL_CODES = [DisconnectReason.loggedOut, DisconnectReason.forbidden, DisconnectReason.badSession,
  DisconnectReason.connectionReplaced];
export const log = (lvl, msg, extra) =>
  console.log(`${new Date().toISOString()} ${lvl} ${msg}${extra ? ' ' + JSON.stringify(extra) : ''}`);

export { DisconnectReason, jidNormalizedUser };

const ignoreJid = (jid) => !!jid && (isJidBroadcast(jid) || isJidNewsletter(jid) || isJidStatusBroadcast(jid));

/**
 * Opens a socket and keeps it open. `onOpen(sock)` runs on every (re)connect. On logged-out / replaced / bad
 * session `onFatal(err)` runs and NO reconnect is attempted. Resolves with the first open socket.
 */
export async function connect({ onQR, onOpen, onSocket, onFatal, pairingPhone, getMessage, socketOptions = {}, maxFirstAttempts = 6, maxBackoffMs = 300000 } = {}) {
  const { state, saveCreds } = useSqliteAuthState(AUTH_DB, { legacyFolder: AUTH_DIR, log });
  let version;
  try { ({ version } = await fetchLatestBaileysVersion()); } catch { /* library default */ }
  let attempts = 0, first = true;
  return new Promise((resolve, reject) => {
    const fatal = (err) => { if (onFatal) onFatal(err); if (first) reject(err); };
    const start = async () => {
      const sock = makeWASocket({
        version, auth: state, browser: Browsers.ubuntu('Pi Tasks'),
        logger: pino({ level: process.env.WA_LOG || 'warn' }),
        markOnlineOnConnect: false, syncFullHistory: false, emitOwnEvents: false,
        shouldIgnoreJid: ignoreJid,
        getMessage: getMessage || (async () => undefined),
        ...socketOptions,
      });
      onSocket?.(sock);
      sock.ev.on('creds.update', saveCreds);
      if (pairingPhone && !state.creds.registered) {
        setTimeout(async () => {
          try { log('INFO', `PAIRING CODE: ${await sock.requestPairingCode(pairingPhone)}  (WhatsApp > Linked devices > Link with phone number)`); }
          catch (e) { log('ERROR', 'pairing code failed', { err: String(e) }); }
        }, 3000);
      }
      sock.ev.on('connection.update', async (u) => {
        if (u.qr && onQR) onQR(u.qr);
        if (u.connection === 'open') {
          attempts = 0;
          try { if (onOpen) await onOpen(sock); }
          catch (err) { fatal(err); return; }
          if (first) { first = false; resolve(sock); }
        }
        if (u.connection === 'close') {
          const code = u.lastDisconnect?.error?.output?.statusCode;
          log('WARN', 'connection closed', { code });
          if (FATAL_CODES.includes(code)) return fatal(Object.assign(new Error(`fatal close ${code}`), { fatal: true, code }));
          if (++attempts > (first ? maxFirstAttempts : 1e9)) return fatal(new Error('too many reconnect attempts'));
          setTimeout(start, code === DisconnectReason.restartRequired ? 500 : Math.min(3000 * attempts, maxBackoffMs));
        }
      });
    };
    start();
  });
}

export function selfIds(sock) {
  return { pn: jidNormalizedUser(sock.user.id), lid: sock.user.lid ? jidNormalizedUser(sock.user.lid) : null };
}

export function assertSelf(sock) {
  const me = selfIds(sock);
  if (me.pn !== SELF_PN) {
    log('FATAL', `linked account ${me.pn} != expected ${SELF_PN}; refusing to run`);
    process.exit(78);
  }
  return me;
}
