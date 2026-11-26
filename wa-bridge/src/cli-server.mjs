import { createServer } from 'node:net';
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { recipientJid } from './cli-args.mjs';

export const SOCKET_PATH = '/home/user/tasks/.wa-control/send.sock';

export function createSendHistory(path) {
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE IF NOT EXISTS sent (seq INTEGER PRIMARY KEY, jid TEXT NOT NULL, id TEXT NOT NULL, ts INTEGER NOT NULL)');
  const add = db.prepare('INSERT INTO sent(jid, id, ts) VALUES (?, ?, ?)');
  const old = db.prepare('SELECT seq, id, ts FROM sent WHERE jid = ? ORDER BY seq DESC LIMIT -1 OFFSET 5');
  const remove = db.prepare('DELETE FROM sent WHERE seq = ?');
  return {
    async record(sock, jid, result) {
      const timestamp = Number(result.messageTimestamp) || Math.floor(Date.now() / 1000);
      add.run(jid, result.key.id, timestamp);
      for (const row of old.all(jid)) {
        await sock.chatModify({ deleteForMe: { key: { remoteJid: jid, id: row.id, fromMe: true }, timestamp: row.ts, deleteMedia: false } }, jid);
        remove.run(row.seq);
      }
    },
    close: () => db.close(),
  };
}

export async function handleSend(request, getSock, history) {
  try {
    const { number, message } = request;
    const jid = recipientJid(number);
    if (typeof message !== 'string' || !message.trim() || Buffer.byteLength(message) > 32000) throw new Error('Invalid message');
    const sock = getSock();
    if (!sock) return { ok: false, error: 'WhatsApp is not connected; try again later.' };
    const result = await sock.sendMessage(jid, { text: message });
    if (!result?.key?.id) throw new Error('No message ID');
    try { if (request.keepLastFive === true) await history?.record(sock, jid, result); }
    catch { return { ok: true, warning: 'Sent, but tracking or deleting older messages failed; check your chat.' }; }
    return { ok: true };
  } catch {
    return { ok: false, error: 'Send failed. Check WhatsApp before retrying.' };
  }
}

export function startCliServer(getSock, path = SOCKET_PATH) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  try {
    if (!lstatSync(path).isSocket()) throw new Error('CLI socket path is not a socket');
    unlinkSync(path);
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const history = createSendHistory(`${dirname(path)}/sent.db`);
  let queue = Promise.resolve();
  const server = createServer((client) => {
    let data = '', handled = false;
    client.setEncoding('utf8');
    client.setTimeout(30_000, () => client.destroy());
    client.on('error', () => {});
    client.on('data', async (chunk) => {
      if (handled) return;
      data += chunk;
      if (Buffer.byteLength(data) > 200000) { handled = true; client.end('{"ok":false}\n'); return; }
      const end = data.indexOf('\n');
      if (end < 0) return;
      handled = true;
      let result;
      try {
        const request = JSON.parse(data.slice(0, end));
        queue = queue.then(() => handleSend(request, getSock, history));
        result = await queue;
      }
      catch { result = { ok: false, error: 'Invalid request.' }; }
      client.end(JSON.stringify(result) + '\n');
    });
  });
  server.on('close', () => history.close());
  server.listen(path);
  return server;
}
