// Baileys WAMessage -> small engine events. Pure; called only for messages that passed isSelfChat().
import { jidNormalizedUser } from 'baileys';

const unwrap = (m) => m?.ephemeralMessage?.message || m?.viewOnceMessage?.message || m?.documentWithCaptionMessage?.message || m;

export function normalize(raw) {
  const m = unwrap(raw.message);
  if (!m) return null;
  const ts = Number(raw.messageTimestamp?.low ?? raw.messageTimestamp ?? 0) * 1000;
  const base = { id: raw.key.id, key: raw.key, raw, ts };
  if (m.reactionMessage) {
    return { ...base, type: 'reaction', targetId: m.reactionMessage.key?.id, emoji: m.reactionMessage.text || '' };
  }
  if (m.pollUpdateMessage) {
    return { ...base, type: 'pollUpdate', pollId: m.pollUpdateMessage.pollCreationMessageKey?.id, update: m.pollUpdateMessage };
  }
  if (m.audioMessage) {
    return { ...base, type: 'voice', seconds: Number(m.audioMessage.seconds || 0), ptt: !!m.audioMessage.ptt };
  }
  const text = m.conversation ?? m.extendedTextMessage?.text;
  if (typeof text === 'string') {
    return { ...base, type: 'text', text, quotedId: m.extendedTextMessage?.contextInfo?.stanzaId || null };
  }
  return null;
}

export { jidNormalizedUser };
