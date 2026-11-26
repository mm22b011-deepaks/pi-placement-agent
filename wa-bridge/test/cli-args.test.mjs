import test from 'node:test';
import assert from 'node:assert/strict';
import { recipientJid } from '../src/cli-args.mjs';

test('phone numbers must include a valid country code and digits only', () => {
  assert.equal(recipientJid('+919876543210'), '919876543210@s.whatsapp.net');
  for (const number of ['', '0987654321', '+91 9876543210', '123', '12345678@g.us', '+1234567890123456']) {
    assert.throws(() => recipientJid(number));
  }
});
