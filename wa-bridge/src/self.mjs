// THE safety module. Everything that reads or sends on the user's main number goes through here.
//   * isSelfChat(): only messages sent by the user, in their own "Message yourself" chat, are ever acted on.
//   * send(): the ONLY call to sock.sendMessage in this code base; the destination is the constant SELF_PN.
//   * every id we send is recorded so echoes are ignored; rate limits keep volume low.
import { generateMessageIDV2, jidNormalizedUser } from 'baileys';
import { SELF_PN } from './common.mjs';

export { SELF_PN };
export class RateLimited extends Error {}

const SCHEDULED = new Set(['digest', 'evening', 'reminder']);

export function isSelfChatKey(key, selfLid) {
  if (!key || key.fromMe !== true) return false;
  const allowed = new Set([SELF_PN, selfLid].filter(Boolean));
  const jids = [key.remoteJid, key.remoteJidAlt].filter(Boolean);
  if (!jids.length) return false;
  return jids.every((j) => allowed.has(j) || allowed.has(safeNorm(j)));
}
const safeNorm = (j) => { try { return jidNormalizedUser(j); } catch { return j; } };

export function createSelf({ sock, db, selfLid, now = Date.now, limits = {} }) {
  const replyCap = limits.reply ?? 60;          // runaway guard for direct replies / polls per hour
  const schedCap = limits.scheduled ?? 8;       // scheduled messages per hour

  const count = (kinds) => db.get(
    `SELECT COUNT(*) n FROM sends WHERE ts > ? AND kind IN (${kinds.map(() => '?').join(',')})`,
    now() - 3600_000, ...kinds).n;

  async function send(content, opts = {}, kind = 'reply') {
    if (SCHEDULED.has(kind)) {
      if (count([...SCHEDULED]) >= schedCap) throw new RateLimited(`scheduled cap ${schedCap}/h`);
    } else if (kind === 'reply' || kind === 'poll') {
      if (count(['reply', 'poll']) >= replyCap) throw new RateLimited(`reply guard ${replyCap}/h`);
    }
    const id = generateMessageIDV2(sock.user?.id);
    db.run('INSERT OR IGNORE INTO sent(id, ts) VALUES(?,?)', id, now());   // before sending: the echo must be ignorable
    const msg = await sock.sendMessage(SELF_PN, content, { ...opts, messageId: id });
    db.run('INSERT INTO sends(ts, kind) VALUES(?,?)', now(), kind);
    return msg;
  }

  const key = (k) => ({ remoteJid: SELF_PN, fromMe: k.fromMe ?? true, id: k.id });
  return {
    isSelfChat: (m) => isSelfChatKey(m?.key, selfLid),
    async sendText(text, { quoted, kind = 'reply' } = {}) {
      if (!String(text).startsWith('🤖')) text = '🤖 ' + text;      // loop prevention: every bot text is prefixed
      const msg = await send({ text }, quoted ? { quoted } : {}, kind);
      return { id: msg.key.id, key: msg.key };
    },
    async sendPoll(name, values, selectableCount, { quoted } = {}) {
      const msg = await send({ poll: { name, values, selectableCount } }, quoted ? { quoted } : {}, 'poll');
      return { id: msg.key.id, key: msg.key, creation: msg };
    },
    async react(targetKey, emoji) { await send({ react: { text: emoji, key: key(targetKey) } }, {}, 'react'); },
    async edit(targetKey, text) {
      if (!String(text).startsWith('🤖')) text = '🤖 ' + text;
      await send({ text, edit: key({ ...targetKey, fromMe: true }) }, {}, 'edit');
    },
  };
}
