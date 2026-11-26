import { connect, assertSelf, log, AUTH_DB, AUTH_DIR, FATAL_CODES } from './common.mjs';
import { scanWithRetry } from './collector-retry.mjs';
import { authDbExists } from './authstore.mjs';
import { startCliServer } from './cli-server.mjs';
import { openStore } from '../../wa-placements/src/store.mjs';
import { createCollector } from '../../wa-placements/src/collector.mjs';
import { startControl } from '../../wa-placements/src/control.mjs';
import { createServer } from 'node:net';
import { writeFileSync } from 'node:fs';

process.umask(0o077);

// One collector per machine: the system unit (wa-bridge.service) and the user unit (wa-collector.service) run this same
// file. Two sockets on one session make WhatsApp replace one of them, so the second instance leaves quietly.
// The abstract socket disappears with the process; nothing to clean up.
await new Promise((resolve) => {
  const lock = createServer();
  lock.on('error', () => { log('INFO', 'another collector instance is running; exiting'); process.exit(0); });
  lock.listen('\0wa-placements-collector', () => { lock.unref(); resolve(); });
});

if (!authDbExists(AUTH_DB, AUTH_DIR)) {
  log('FATAL', 'WhatsApp session missing; re-link the bridge');
  process.exit(78);
}

// Only a real logout / replaced session ends the process. The marker stops the user-level supervisor from reconnecting
// a dead session every minute; it is ignored once auth.db is newer (i.e. after re-linking).
const RELINK_MARKER = new URL('../../.wa-control/relink-needed', import.meta.url);
const fatal = (e) => {
  const needsRelink = e?.fatal === true && FATAL_CODES.includes(e.code);
  log('FATAL', needsRelink ? `WhatsApp session ended: fatal close ${e.code}` : 'Collector failed; supervisor may retry without re-linking');
  if (needsRelink) {
    try { writeFileSync(RELINK_MARKER, `${new Date().toISOString()} fatal close ${e.code}\n`); } catch {}
  }
  process.exit(needsRelink ? 78 : 1);
};
let currentSock;
const store = openStore();
store.statusSet('export_history_supported', true);
store.statusSet('description_tracking', { enabled: true, refresh_interval_s: 600, mode: 'all_allowed_groups' });
store.statusSet('connected', false);
// When syncing stopped: kept from the previous run's last heartbeat if that run died while connected.
if (!store.status().disconnected_at) store.statusSet('disconnected_at', store.status().heartbeat_at || Date.now());
const collector = createCollector({ store, getSock: () => currentSock, log });
let queue = Promise.resolve();
const enqueue = (fn) => {
  const task = queue.then(fn);
  queue = task.catch((e) => log('ERROR', `Placement operation failed (${e?.output?.statusCode || String(e?.message || 'unknown').slice(0, 80)}); no out-of-scope data saved`));
  return task;
};
const control = startControl(enqueue, collector);
control.on('error', e => log('ERROR', `Placement control unavailable: ${e.code || 'unknown'}`));
const cliServer = startCliServer(() => currentSock);
cliServer.on('error', (e) => log('ERROR', `CLI socket unavailable: ${e.code || 'unknown'}`));
const heartbeat = setInterval(() => {
  store.statusSet('heartbeat_at', Date.now());
  if (currentSock) void enqueue(() => collector.processInvites()).catch(() => {});
}, 30_000);
heartbeat.unref();
let descriptionRefreshPending = false;
const descriptions = setInterval(() => {
  if (!currentSock || descriptionRefreshPending) return;
  descriptionRefreshPending = true;
  void enqueue(() => collector.refreshDescriptions(540_000)) // group list re-fetched at most every ~10 min (throttled otherwise)
    .catch(() => {})
    .finally(() => { descriptionRefreshPending = false; });
}, 60_000);
descriptions.unref();
// Once an hour, retry every invite link from the two root groups that we are not a member of.
let sweepPending = false;
const sweeper = setInterval(() => {
  if (!currentSock || sweepPending) return;
  sweepPending = true;
  void enqueue(async () => {
    const r = await collector.sweep();
    log('INFO', `Invite sweep: ${r.links} links, retried ${r.retried}, newly joined ${r.newly_joined.length}, states ${JSON.stringify(r.states)}`);
  }).catch(() => {}).finally(() => { sweepPending = false; });
}, 3600_000);
sweeper.unref();
const pruner = setInterval(() => { try { collector.pruneMedia(); } catch {} }, 6 * 3600_000);
pruner.unref();
await connect({
  onFatal: fatal,
  // No network at boot (campus netaccess login pending) is not a dead session: keep retrying, at most 60 s apart.
  maxFirstAttempts: Infinity, maxBackoffMs: 60_000,
  // Request history sync, filtering every delivered message before storing its body.
  socketOptions: { syncFullHistory: true, shouldSyncHistoryMessage: () => true },
  onSocket: (sock) => {
    // Install listeners before login/history delivery, then await root resolution.
    let readyResolve;
    const ready = new Promise(resolve => { readyResolve = resolve; });
    sock.placementReady = readyResolve;
    sock.ev.on('connection.update', u => { if (u.connection === 'close') readyResolve(false); });
    sock.ev.on('groups.update', updates => {
      void enqueue(async () => { if (await ready) await collector.groupUpdates(updates); }).catch(() => {});
    });
    sock.ev.on('messages.upsert', ({ messages }) => {
      void enqueue(async () => { if (await ready) await collector.ingest(messages); }).catch(() => {});
    });
    sock.ev.on('messaging-history.set', ({ messages, isLatest }) => {
      void enqueue(async () => {
        if (!await ready) return;
        await collector.ingest(messages);
        store.statusSet('history_last_batch_at', Date.now());
        store.statusSet('history_is_latest_batch', !!isLatest);
      }).catch(() => {});
    });
  },
  onOpen: async (sock) => {
    assertSelf(sock);
    currentSock = sock;
    sock.ev.on('connection.update', (u) => {
      if (u.connection === 'close' && currentSock === sock) { currentSock = null; store.statusSet('connected', false); store.statusSet('disconnected_at', Date.now()); }
    });
    await scanWithRetry({
      scan: () => collector.scan(),
      isCurrent: () => currentSock === sock,
      onRetry: delay => log('WARN', `Placement scan throttled; retry in ${delay / 1000}s`),
    });
    if (currentSock !== sock) { sock.placementReady(false); return; }
    store.statusSet('connected', true);
    store.statusSet('disconnected_at', null);
    store.statusSet('heartbeat_at', Date.now());
    sock.placementReady(true);
    log('INFO', 'connected; collecting only pinned placement groups and groups linked from them (up to 3 hops)');
  },
}).catch(fatal);

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  clearInterval(heartbeat);
  clearInterval(descriptions);
  clearInterval(sweeper);
  store.statusSet('connected', false);
  cliServer.close(); control.close(); store.close(); process.exit(0);
});
