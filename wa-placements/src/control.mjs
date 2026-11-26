import { createServer } from 'node:net';
import { mkdirSync, lstatSync, unlinkSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CONTROL_PATH = fileURLToPath(new URL('../../.wa-control/placements.sock', import.meta.url));
export function startControl(enqueue, collector, path = CONTROL_PATH) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    if (!lstatSync(path).isSocket()) throw new Error('Control path is not a socket');
    unlinkSync(path);
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const server = createServer(client => {
    let data = '', handled = false;
    client.setEncoding('utf8');
    client.setTimeout(120_000, () => client.destroy());
    client.on('error', () => {});
    client.on('data', async chunk => {
      if (handled) return;
      data += chunk;
      if (Buffer.byteLength(data) > 4096) { handled = true; client.destroy(); return; }
      if (!data.includes('\n')) return;
      handled = true;
      try {
        const request = JSON.parse(data.split('\n')[0]);
        if (Object.keys(request).length !== 1 || !['rescan','backfill','resync','sweep'].includes(request.command)) throw new Error('Invalid command');
        const result = await enqueue(() => request.command === 'rescan' ? collector.scan() : request.command === 'sweep' ? collector.sweep() : request.command === 'resync' ? collector.resync() : collector.backfill());
        client.end(JSON.stringify({ ok: true, result: result ?? null }) + '\n');
      } catch { client.end(JSON.stringify({ ok: false, error: 'Collector operation failed; check service status.' }) + '\n'); }
    });
  });
  server.listen(path, () => chmodSync(path, 0o600));
  return server;
}
