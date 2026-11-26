// Link this Pi as a WhatsApp companion device. QR in the terminal; `--code` uses a pairing code instead.
import qrcode from 'qrcode-terminal';
import { connect, assertSelf, log, SELF_PN } from './common.mjs';

const useCode = process.argv.includes('--code');
try {
  const sock = await connect({
    onQR: (qr) => { if (!useCode) { log('INFO', 'Scan this in WhatsApp > Linked devices > Link a device'); qrcode.generate(qr, { small: true }); } },
    pairingPhone: useCode ? SELF_PN.split('@')[0] : undefined,
  });
  const who = assertSelf(sock);
  log('INFO', 'LINKED OK', who);
  await new Promise((r) => setTimeout(r, 3000)); // let creds flush
  process.exit(0);
} catch (e) {
  log('FATAL', 'link failed: ' + e.message);
  process.exit(1);
}
