// Poll vote decryption. Baileys 7.0.0-rc14 no longer does this for us (its handler is commented out), so we call
// decryptPollVote ourselves. Self-chat votes are signed with the LID form of our JID (verified by the spike),
// so we try [lid, pn] x [lid, pn] and use whichever authenticates (AES-GCM tag makes a wrong guess fail loudly).
import { decryptPollVote, getAggregateVotesInPollMessage, jidNormalizedUser } from 'baileys';

const unwrap = (m) => m?.ephemeralMessage?.message || m;

export function decodeVote(raw, creation, me) {
  const pu = unwrap(raw.message)?.pollUpdateMessage;
  if (!pu?.vote) throw new Error('not a poll update with a vote payload');
  let secret = creation?.message?.messageContextInfo?.messageSecret;
  // Baileys' protobuf message objects serialize bytes as base64 STRINGS (their own toJSON runs before BufferJSON), so a
  // poll stored in that form comes back as a string. Those 44 characters are not the key: decode them to the 32 bytes.
  if (typeof secret === 'string') secret = Buffer.from(secret, 'base64');
  if (!secret || !secret.length) throw new Error('stored poll has no messageSecret');
  const norm = (j) => (j ? jidNormalizedUser(j) : null);
  const ids = [...new Set([norm(me.lid), norm(me.pn), norm(raw.key.participant || null), norm(raw.key.remoteJid)].filter(Boolean))];
  const creators = [...new Set([norm(me.lid), norm(me.pn), norm(pu.pollCreationMessageKey?.remoteJid)].filter(Boolean))];
  const pollMsgId = creation.key.id;
  let lastErr;
  for (const pollCreatorJid of creators) for (const voterJid of ids) {
    try {
      const vote = decryptPollVote(pu.vote, { pollEncKey: secret, pollCreatorJid, pollMsgId, voterJid });
      const agg = getAggregateVotesInPollMessage({ message: creation.message, pollUpdates: [{ pollUpdateMessageKey: raw.key, vote }] }, me.pn);
      return agg.filter((o) => o.voters.length).map((o) => o.name);
    } catch (e) { lastErr = e; }
  }
  throw new Error(`no JID combination decrypted the vote (${lastErr?.message || 'unknown'})`);
}
