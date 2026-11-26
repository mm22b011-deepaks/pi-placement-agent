import { createConnection } from 'node:net';
import { createInterface } from 'node:readline/promises';
import { recipientJid } from './src/cli-args.mjs';
import { SOCKET_PATH } from './src/cli-server.mjs';

const args = process.argv.slice(2);
if (args.length === 1 && ['-h', '--help'].includes(args[0])) {
  console.log('Usage: ~/tasks/wa-send [--keep-last-five] +COUNTRYCODEPHONE ["message"]\nOmit the message to enter it at the prompt.');
  process.exit(0);
}
const keepLastFive = args[0] === '--keep-last-five';
if (keepLastFive) args.shift();
try {
  if (args.length < 1 || args.length > 2) throw new Error('Usage: ~/tasks/wa-send [--keep-last-five] +COUNTRYCODEPHONE ["message"]');
  recipientJid(args[0]);
} catch (e) { console.error(e.message); process.exit(2); }

let message;
if (args.length === 2) {
  message = args[1];
} else if (process.stdin.isTTY) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  message = await rl.question('Message: ');
  rl.close();
} else {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  message = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}
if (!message.trim() || Buffer.byteLength(message) > 32000) { console.error('Message must be nonempty and at most 32000 bytes.'); process.exit(2); }

const client = createConnection(SOCKET_PATH);
client.setEncoding('utf8');
client.setTimeout(35000, () => { console.error('Timed out. Check WhatsApp before retrying.'); client.destroy(); process.exitCode = 1; });
client.on('connect', () => client.write(JSON.stringify({ number: args[0], message, keepLastFive }) + '\n'));
let reply = '';
client.on('data', (chunk) => { reply += chunk; });
client.on('error', () => { console.error('Cannot reach the bridge. Check WhatsApp before retrying.'); process.exitCode = 1; });
client.on('end', () => {
  try {
    const result = JSON.parse(reply);
    if (!result.ok) throw new Error(result.error || 'Send failed.');
    console.log('Message submitted to WhatsApp.');
    if (result.warning) console.error(result.warning);
  } catch (e) { console.error(e.message || 'Invalid bridge response.'); process.exitCode = 1; }
});
