import { normalizeMessageContent, downloadMediaMessage, getDevice, jidNormalizedUser } from '../../wa-bridge/node_modules/baileys/lib/index.js';
import { mkdirSync, writeFileSync, readdirSync, statSync, unlinkSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT_NAMES, groupJid } from './store.mjs';

export const MEDIA_DIR = fileURLToPath(new URL('../data/media', import.meta.url));
const MEDIA_MAX_FILE = 3 * 1024 * 1024, MEDIA_MAX_TOTAL = 300 * 1024 * 1024, MEDIA_MAX_AGE_S = 30 * 86400;
const MEDIA_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };

// Returns the edit target for a protocol edit message, or null.
export function editOf(raw) {
  const m = normalizeMessageContent(raw.message) || {};
  const p = m.protocolMessage;
  if (!p || !p.key?.id || !p.editedMessage) return null;
  const inner = normalizeMessageContent(p.editedMessage) || {};
  const text = inner.conversation ?? inner.extendedTextMessage?.text ?? inner.imageMessage?.caption ?? inner.documentMessage?.caption;
  return typeof text === 'string' ? { id: p.key.id, text } : null;
}
export function quotedId(raw) {
  const m = normalizeMessageContent(raw.message) || {};
  for (const v of Object.values(m)) if (v && typeof v === 'object' && v.contextInfo?.stanzaId) return String(v.contextInfo.stanzaId);
  return null;
}
function mediaInfo(raw) {
  const m = normalizeMessageContent(raw.message) || {};
  const v = m.imageMessage || m.documentMessage;
  if (!v) return null;
  const ext = MEDIA_EXT[(v.mimetype || '').split(';')[0]];
  const size = Number(v.fileLength || 0);
  if (!ext || (size && size > MEDIA_MAX_FILE)) return null;
  return { ext };
}
export function pruneMedia(dir = MEDIA_DIR, nowS = Math.floor(Date.now() / 1000)) {
  let files = [];
  try {
    for (const g of readdirSync(dir)) for (const f of readdirSync(join(dir, g))) {
      const path = join(dir, g, f), st = statSync(path);
      files.push({ path, size: st.size, mtime: st.mtimeMs / 1000 });
    }
  } catch { return; }
  files.sort((a, b) => a.mtime - b.mtime);
  let total = files.reduce((n, f) => n + f.size, 0);
  for (const f of files) {
    if (nowS - f.mtime <= MEDIA_MAX_AGE_S && total <= MEDIA_MAX_TOTAL) break;
    try { unlinkSync(f.path); total -= f.size; } catch {}
  }
  try { for (const g of readdirSync(dir)) { try { rmdirSync(join(dir, g)); } catch {} } } catch {}
}

const INVITE = /(?:^|[^\w./@-])(?:https?:\/\/)?chat\.whatsapp\.com\/([A-Za-z0-9]{20,24})(?![A-Za-z0-9_-])/gi;
export function content(raw) {
  const m = normalizeMessageContent(raw.message) || {};
  // Deliberately exclude quotes, contacts, previews, thumbnails and raw protocol data.
  if (typeof m.conversation === 'string') return { kind: 'text', text: m.conversation };
  if (m.extendedTextMessage) return { kind: 'text', text: m.extendedTextMessage.text || '' };
  if (m.groupInviteMessage) {
    const invite = m.groupInviteMessage;
    const url = /^[A-Za-z0-9]{20,24}$/.test(invite.inviteCode || '') ? `https://chat.whatsapp.com/${invite.inviteCode}` : '';
    return { kind: 'invite', text: [invite.caption, invite.groupName, url].filter(Boolean).join('\n') };
  }
  for (const kind of ['image', 'video', 'document', 'audio', 'sticker']) {
    const v = m[`${kind}Message`];
    if (v) return { kind, text: [v.caption, kind === 'document' ? v.fileName : ''].filter(Boolean).join('\n') };
  }
  const poll = m.pollCreationMessageV3 || m.pollCreationMessageV2 || m.pollCreationMessage;
  if (poll) return { kind: 'poll', text: [poll.name, ...(poll.options || []).map(o => o.optionName)].filter(Boolean).join('\n') };
  return { kind: 'other', text: '' };
}

export function createCollector({ store, getSock, log = () => {}, now = Date.now, download = downloadMediaMessage, mediaDir = MEDIA_DIR }) {
  let participating = new Map();
  let processingInvites = false;
  // WhatsApp throttles the "all my groups" request (500/429 when asked every minute). Share one cached copy:
  // callers say how old a copy they accept; after a failure, back off and reuse the last good copy if there is one.
  let participatingAt = 0, fetchFails = 0, fetchFailedAt = 0;
  async function fetchParticipating(maxAgeMs) {
    if (participatingAt && now() - participatingAt < maxAgeMs) return participating;
    const backoff = Math.min(900_000, 60_000 * 2 ** Math.max(0, fetchFails - 1));
    if (fetchFails && now() - fetchFailedAt < backoff) {
      if (participatingAt) return participating;
      const e = new Error('group list throttled; backing off'); e.output = { statusCode: 429 }; throw e;
    }
    try {
      const groups = Object.values(await getSock().groupFetchAllParticipating());
      participating = new Map(groups.map(g => [g.id, g]));
      participatingAt = now(); fetchFails = 0;
      return participating;
    } catch (e) {
      fetchFails++; fetchFailedAt = now();
      if (participatingAt && maxAgeMs > 0) return participating; // callers that need a fresh list (roots) get the error
      throw e;
    }
  }
  async function resolveRoots() {
    const groups = [...(await fetchParticipating(0)).values()];
    for (const name of ROOT_NAMES) {
      if (store.root(name)) continue; // Names never grant access again after the first pin.
      const matches = groups.filter(g => g.subject === name && groupJid(g.id));
      if (matches.length !== 1) throw new Error(`Expected exactly one group named ${name}; found ${matches.length}`);
      store.pinRoot(matches[0].id, name);
    }
    await groupUpdates([...participating.values()].filter(g => store.allowed(g.id) && Object.hasOwn(g, 'desc')));
    store.statusSet('roots_resolved_at', now());
  }
  async function groupUpdates(updates, full = false) {
    for (const metadata of updates || []) {
      // Gate before inspecting any description or subject.
      if (!store.allowed(metadata.id)) continue;
      if (!full && !Object.hasOwn(metadata, 'desc')) continue;
      const description = metadata.desc ?? '';
      if (!store.saveDescription(metadata.id, description, now())) continue;
      if (store.canLink(metadata.id)) {
        for (const match of description.matchAll(INVITE)) store.discover(match[1], metadata.id, 'group-description');
      }
    }
  }
  async function refreshDescriptions(maxAgeMs = 0) {
    const sock = getSock();
    if (!sock) return;
    const results = [];
    // One metadata request covers every joined group, including empty descriptions.
    // Filter by pinned scope before inspecting or saving metadata fields.
    let metadata;
    try { metadata = await fetchParticipating(maxAgeMs); }
    catch {
      store.statusSet('descriptions', { refreshed_at: now(), state: 'unavailable' });
      return [];
    }
    for (const group of store.groups()) {
      const entry = metadata.get(group.jid);
      if (!entry || entry.id !== group.jid) {
        results.push({ jid: group.jid, state: 'unavailable' });
        continue;
      }
      await groupUpdates([entry], true);
      results.push({ jid: group.jid, state: 'updated' });
    }
    store.statusSet('descriptions', { refreshed_at: now(), results });
    return results;
  }
  async function processInvites() {
    if (processingInvites || !getSock()) return;
    processingInvites = true;
    try {
      let mine = null; // one membership fetch per run, not per invite (repeated fetches get throttled)
      for (const invite of store.pending()) {
        const delay = invite.state === 'approval_required' ? 300_000 : Math.min(3600_000, 30_000 * 2 ** Math.min(invite.attempts, 7));
        if (invite.attempted_at && now() - invite.attempted_at < delay) continue;
        let target, stage = 'membership';
        try {
          const sock = getSock();
          if (!sock) break;
          // Membership list is only a shortcut; when WhatsApp throttles it, go straight to the invite (join ASAP).
          if (!mine) mine = await fetchParticipating(600_000).catch(() => new Map());
          const existing = invite.target_jid && mine.get(invite.target_jid);
          if (existing) {
            store.addLinked(existing.id, existing.subject || invite.target_name, invite.source_jid, invite.source_message_id);
            store.inviteUpdate(invite.code, { state: 'joined', jid: existing.id, name: existing.subject || invite.target_name });
            continue;
          }
          stage = 'invite-info';
          const info = await sock.groupGetInviteInfo(invite.code);
          if (!groupJid(info?.id)) throw new Error('Invalid invite target');
          target = info;
          // No approval or membership assumption: only actual membership enables reading.
          let joined = mine.has(info.id);
          if (!joined && invite.state !== 'approval_required') {
            stage = 'accept';
            const result = await sock.groupAcceptInvite(invite.code).catch(e => {
              if (Number(e?.output?.statusCode) === 409) return info.id; // already a member
              throw e;
            });
            joined = result === info.id;
            if (joined) mine.set(info.id, { id: info.id, subject: info.subject });
          }
          if (joined) {
            store.addLinked(info.id, info.subject, invite.source_jid, invite.source_message_id);
            store.inviteUpdate(invite.code, { state: 'joined', jid: info.id, name: info.subject });
          } else store.inviteUpdate(invite.code, { state: 'approval_required', jid: info.id, name: info.subject });
        } catch (e) {
          const status = Number(e?.output?.statusCode) || null;
          // A forbidden response alone does not prove a join request was submitted.
          const state = status === 403 ? 'blocked' : [400,404,410].includes(status) ? 'invalid' : 'retry';
          store.inviteUpdate(invite.code, { state, status, jid: target?.id, name: target?.subject });
          log('WARN', `Placement invite ${state} at ${stage} (status ${status || 'unknown'})`);
          if (stage === 'membership') mine = null;
        }
      }
    } finally { processingInvites = false; }
  }
  // Evidence for what is not stored: counts by message type (e.g. stub:27 = participant joined), persisted hourly-ish.
  const skipped = store.status().skipped_types || {};
  let skippedDirty = 0;
  function countSkipped(raw) {
    const m = normalizeMessageContent(raw.message) || {};
    const type = raw.messageStubType ? `stub:${raw.messageStubType}` : Object.keys(m).filter(k => k !== 'messageContextInfo').sort().join('+') || 'empty';
    skipped[type] = (skipped[type] || 0) + 1;
    if (++skippedDirty >= 50) { store.statusSet('skipped_types', skipped); skippedDirty = 0; }
  }
  async function saveMedia(raw, jid, timestamp) {
    const info = mediaInfo(raw);
    if (!info || Math.floor(now()/1000) - timestamp > MEDIA_MAX_AGE_S) return;
    const existing = store.mediaFor(jid, raw.key.id);
    if (existing?.media) return;
    try {
      const sock = getSock();
      const buf = await download(raw, 'buffer', {}, { reuploadRequest: sock?.updateMediaMessage });
      if (!buf?.length || buf.length > MEDIA_MAX_FILE) return;
      const dir = join(mediaDir, jid.replace(/[^0-9@.a-z-]/gi, '_'));
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const path = join(dir, `${raw.key.id.replace(/[^A-Za-z0-9_-]/g, '_')}.${info.ext}`);
      writeFileSync(path, buf, { mode: 0o600 });
      store.setMedia(jid, raw.key.id, path);
    } catch (e) { log('WARN', `Placement media download failed (${e?.message?.slice(0, 60) || 'unknown'})`); }
  }
  // Your own chat with yourself ("Message yourself"): only messages you typed on your phone/desktop count — not ones sent
  // by linked bots (Hermes, this bridge), which use web-style IDs and may quote links from untrusted group messages.
  function isSelfChat(jid) {
    const user = getSock()?.user;
    if (!user || typeof jid !== 'string') return false;
    const mine = [user.id, user.lid].filter(Boolean).map(j => jidNormalizedUser(j));
    return mine.includes(jidNormalizedUser(jid));
  }
  function selfLinks(messages) {
    let found = 0;
    for (const raw of messages || []) {
      const jid = raw.key?.remoteJid;
      // Gate on chat identity, sender and device BEFORE reading the body; nothing from this chat is stored but the code.
      if (!raw.key?.fromMe || !raw.key.id || !isSelfChat(jid) || getDevice(raw.key.id) === 'web') continue;
      const timestamp = Number(raw.messageTimestamp) || Math.floor(now() / 1000);
      if (Math.floor(now() / 1000) - timestamp > 86400) continue; // history replays of old self-chat links don't re-add them
      for (const match of content(raw).text.matchAll(INVITE)) if (store.discoverManual(match[1], raw.key.id)) found++;
    }
    if (found) log('INFO', `Tracking ${found} group link(s) you sent in your own chat`);
    return found;
  }
  async function ingest(messages, followLinks = true) {
    const manual = followLinks ? selfLinks(messages) : 0;
    // Process roots before linked groups in a history batch, regardless of delivery order.
    for (const rootPass of [true, false]) {
      for (const raw of messages || []) {
        const jid = raw.key?.remoteJid;
        // This gate runs BEFORE normalizing or reading message bodies.
        if (!store.allowed(jid) || store.isRoot(jid) !== rootPass || !raw.key?.id) continue;
        const timestamp = Number(raw.messageTimestamp) || Math.floor(now()/1000);
        const edit = editOf(raw);
        if (edit) { store.editMessage(jid, edit.id, edit.text, timestamp); continue; }
        const parsed = content(raw);
        if (parsed.kind === 'other' && !parsed.text) { // reactions, join/leave notices, key distribution: no content
          countSkipped(raw);
          continue;
        }
        store.saveMessage({ jid, id: raw.key.id, timestamp, sender: raw.key.participant || null, from_me: !!raw.key.fromMe, quoted_id: quotedId(raw), ...parsed });
        await saveMedia(raw, jid, timestamp);
        if (store.canLink(jid)) for (const match of parsed.text.matchAll(INVITE)) store.discover(match[1], jid, raw.key.id);
      }
      // Join new links right away, roots first so their groups are in scope for the second pass.
      if (followLinks || manual) await processInvites();
    }
    store.statusSet('last_ingest_at', now());
    if (skippedDirty) { store.statusSet('skipped_types', skipped); skippedDirty = 0; }
    if (followLinks) {
      const waiting = (store.status().backfill?.results || []).filter(r => r.state === 'no_history_anchor' && store.oldest(r.jid)).map(r => r.jid);
      if (waiting.length) await backfill(waiting);
    }
  }
  function rediscover() {
    // Re-scan persisted messages of every group that may authorize links (roots and sub-groups within MAX_DEPTH) so
    // earlier links survive restarts and transient failures. Newly joined groups are scanned on the next sweep.
    for (const root of store.groups().filter(g => store.canLink(g.jid))) {
      let before_seq;
      while (true) {
        const rows = store.query({ jid: root.jid, before_seq, limit: 500 });
        for (const m of rows) for (const match of m.text.matchAll(INVITE)) store.discover(match[1], root.jid, m.id);
        if (rows.length < 500) break;
        before_seq = rows.at(-1).seq;
      }
    }
  }
  async function scan() {
    await resolveRoots();
    rediscover();
    await processInvites();
    await refreshDescriptions(60_000);
    await processInvites();
  }
  // Hourly: "click" every link ever posted in the two roots (messages + descriptions) again.
  // Links to groups we are still in are only marked joined; all others (left, blocked, approval pending,
  // failing, revoked) are retried immediately, bypassing backoff. Also asks the phone for recent root
  // history so links posted while the collector was offline get discovered.
  async function sweep() {
    try { await resolveRoots(); }
    catch (e) { log('WARN', `Invite sweep: membership list unavailable (${e?.output?.statusCode || 'unknown'}); retrying links anyway`); }
    rediscover();
    await refreshDescriptions(60_000);
    const wasMember = new Set();
    for (const invite of store.rootInvites()) {
      const member = invite.target_jid && participating.has(invite.target_jid);
      if (member) wasMember.add(invite.code);
      if (member && invite.state === 'joined') continue;
      store.inviteRetryNow(invite.code); // processInvites marks members joined without calling accept
    }
    await processInvites();
    const history = [];
    for (const root of ROOT_NAMES.map(name => store.root(name))) {
      const newest = store.newest(root.jid);
      if (!newest) { history.push({ jid: root.jid, state: 'no_history_anchor' }); continue; }
      try {
        await getSock().fetchMessageHistory(50, { remoteJid: root.jid, id: newest.id, fromMe: !!newest.from_me, ...(newest.sender ? { participant: newest.sender } : {}) }, newest.timestamp * 1000);
        history.push({ jid: root.jid, state: 'requested' });
      } catch { history.push({ jid: root.jid, state: 'unavailable' }); }
    }
    const after = store.rootInvites();
    const counts = {};
    for (const i of after) counts[i.state] = (counts[i.state] || 0) + 1;
    const result = { swept_at: now(), links: after.length, states: counts, retried: after.length - wasMember.size,
      newly_joined: after.filter(i => i.state === 'joined' && !wasMember.has(i.code)).map(i => i.target_name || i.target_jid), history };
    store.statusSet('invite_sweep', result);
    return result;
  }
  async function backfill(onlyJids) {
    const results = onlyJids ? (store.status().backfill?.results || []).filter(r => !onlyJids.includes(r.jid)) : [];
    for (const group of store.groups()) {
      if (onlyJids && !onlyJids.includes(group.jid)) continue;
      const oldest = store.oldest(group.jid);
      if (!oldest || oldest.id === 'group-description') { results.push({ jid: group.jid, state: 'no_history_anchor' }); continue; }
      try {
        await getSock().fetchMessageHistory(100, { remoteJid: group.jid, id: oldest.id, fromMe: !!oldest.from_me, ...(oldest.sender ? { participant: oldest.sender } : {}) }, oldest.timestamp * 1000);
        results.push({ jid: group.jid, state: 'requested' });
      } catch { results.push({ jid: group.jid, state: 'unavailable' }); }
    }
    store.statusSet('backfill', { requested_at: now(), results });
    return results;
  }
  async function resync() {
    const last = store.status().resync_requested_at || 0;
    if (now() - last < 600_000) return { state: 'rate_limited', retry_after_s: Math.ceil((600_000 - (now() - last)) / 1000) };
    store.statusSet('resync_requested_at', now());
    await scan();
    return { state: 'requested', results: await backfill() };
  }
  return { groupUpdates, refreshDescriptions, resolveRoots, processInvites, ingest, scan, sweep, backfill, resync, pruneMedia: () => pruneMedia(mediaDir, Math.floor(now()/1000)) };
}
