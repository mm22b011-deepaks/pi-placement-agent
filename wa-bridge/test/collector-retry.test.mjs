import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanWithRetry } from '../src/collector-retry.mjs';

test('throttled startup retries on the same session and eventually succeeds', async () => {
  let calls = 0;
  const delays = [];
  assert.equal(await scanWithRetry({
    scan: async () => { if (++calls < 7) throw new Error('rate-overlimit'); },
    isCurrent: () => true, sleep: async ms => { delays.push(ms); },
  }), true);
  assert.deepEqual(delays, [60000, 120000, 240000, 480000, 900000, 900000]);
});

test('a disconnected socket does not resume scanning', async () => {
  let current = true, calls = 0;
  assert.equal(await scanWithRetry({
    scan: async () => { calls++; throw Object.assign(new Error('throttled'), { output: { statusCode: 429 } }); },
    isCurrent: () => current, sleep: async () => { current = false; },
  }), false);
  assert.equal(calls, 1);
});

test('unrelated failures propagate to the supervisor', async () => {
  await assert.rejects(scanWithRetry({ scan: async () => { throw new Error('invalid roots'); }, isCurrent: () => true }), /invalid roots/);
});
