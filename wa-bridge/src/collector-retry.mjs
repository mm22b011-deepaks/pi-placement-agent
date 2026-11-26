// Retry server throttling without discarding the authenticated socket.
export async function scanWithRetry({ scan, isCurrent, onRetry = () => {}, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  let attempts = 0;
  while (isCurrent()) {
    try { await scan(); return isCurrent(); }
    catch (error) {
      const code = error?.output?.statusCode ?? error?.statusCode;
      if (code !== 429 && !/rate.overlimit|rate.limit|too many requests/i.test(error?.message || '')) throw error;
      const delay = Math.min(60_000 * 2 ** Math.min(attempts++, 4), 900_000);
      onRetry(delay);
      await sleep(delay);
    }
  }
  return false;
}
