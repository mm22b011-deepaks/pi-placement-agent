#!/usr/bin/env node
import { createConnection } from 'node:net';
import { callTool } from './src/tools.mjs';
import { fileURLToPath } from 'node:url';

const [command = 'status', ...rest] = process.argv.slice(2);
const toolNames = { status: 'placement_status', groups: 'list_placement_groups', invites: 'list_placement_invites', messages: 'read_placement_messages', search: 'search_placement_messages', timeline: 'placement_timeline', media: 'get_placement_media', resync: 'request_history_resync' };
try {
  if (['rescan', 'backfill', 'sweep'].includes(command)) {
    const socket = createConnection(fileURLToPath(new URL('../.wa-control/placements.sock', import.meta.url)));
    socket.setEncoding('utf8');
    socket.setTimeout(120_000, () => socket.destroy(new Error('Collector request timed out')));
    let result = '';
    await new Promise((resolve, reject) => {
      socket.on('connect', () => socket.write(JSON.stringify({ command }) + '\n'));
      socket.on('data', chunk => { result += chunk; });
      socket.on('end', resolve); socket.on('error', reject);
    });
    const value = JSON.parse(result);
    if (!value.ok) throw new Error(value.error);
    if (command === 'backfill' && Array.isArray(value.result)) {
      value.history_requests_sent = value.result.filter(r => r.state === 'requested').length;
      if (value.result.some(r => r.state === 'no_history_anchor')) value.guidance = 'Groups with no_history_anchor sent no history request. Repeating does not bootstrap them. Import their WhatsApp .txt exports using import-export (see README), or wait for a real group message; on-demand delivery remains best-effort.';
    }
    console.log(JSON.stringify(value, null, 2));
  } else if (Object.hasOwn(toolNames, command)) {
    const args = rest.length ? JSON.parse(rest.join(' ')) : {};
    console.log(JSON.stringify(await callTool(toolNames[command], args), null, 2));
  } else {
    throw new Error('Usage: wa-placements status|groups|invites|messages|search|timeline|media|resync [JSON arguments], rescan|backfill|sweep, or import-export JID FILE [--date-order dmy|mdy]');
  }
} catch (e) { console.error(e.message); process.exitCode = 1; }
