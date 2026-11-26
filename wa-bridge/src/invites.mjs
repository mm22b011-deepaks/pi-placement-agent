import { normalizeMessageContent } from 'baileys';

const WATCHED = new Set(['ROOT-I Placements 2026-27', 'ROOT-M Placements 2026-27']);
const INVITE = /(?:^|[^\w./@-])https?:\/\/chat\.whatsapp\.com\/([A-Za-z0-9]{20,24})(?![A-Za-z0-9_-])/gi;

export function inviteCodes(raw) {
  const m = normalizeMessageContent(raw.message) || {};
  const text = m.conversation ?? m.extendedTextMessage?.text ?? m.imageMessage?.caption ?? m.videoMessage?.caption ?? m.documentMessage?.caption ?? '';
  return typeof text === 'string' ? [...text.matchAll(INVITE)].map((match) => match[1]) : [];
}

export function createInviteWatcher({ getSock, log }) {
  const pending = new Set();
  const joined = new Set();
  const queue = new Map();
  async function attempt(key) {
    if (pending.has(key) || !getSock()) return;
    const { jid, code } = queue.get(key) || {};
    if (!jid) return;
    pending.add(key);
    try {
      const sock = getSock();
      if (!WATCHED.has((await sock.groupMetadata(jid)).subject) || joined.has(code)) {
        queue.delete(key);
        return;
      }
      const group = await sock.groupAcceptInvite(code);
      joined.add(code);
      queue.delete(key);
      log('INFO', group ? 'accepted group invite' : 'invite accepted or join request submitted');
    } catch (e) {
      const status = e?.output?.statusCode;
      if (status >= 400 && status < 500 && status !== 408 && status !== 429) queue.delete(key);
      log('ERROR', `group lookup or invite failed (status ${status || 'unknown'})`);
    } finally { pending.delete(key); }
  }
  setInterval(() => { for (const key of queue.keys()) void attempt(key); }, 30_000).unref();
  return async ({ messages = [], type }) => {
    if (type !== 'notify') return;
    for (const raw of messages) {
      const jid = raw.key?.remoteJid;
      if (!jid?.endsWith('@g.us')) continue;
      const codes = inviteCodes(raw);
      if (!codes.length) continue;
      for (const code of codes) {
        if (joined.has(code)) continue;
        const key = `${jid}:${code}`;
        queue.set(key, { jid, code });
        await attempt(key);
      }
    }
  };
}
