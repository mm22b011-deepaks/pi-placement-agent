// Voice note -> text: download (Baileys) -> ffmpeg 16 kHz mono WAV -> whisper.cpp. All temp files are removed.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { downloadMediaMessage } from 'baileys';

const run = promisify(execFile);
const WHISPER_DIR = process.env.WHISPER_DIR || '/opt/whisper.cpp';
const BIN = process.env.WHISPER_BIN || `${WHISPER_DIR}/build/bin/whisper-cli`;
const MODEL = process.env.WHISPER_MODEL || `${WHISPER_DIR}/models/ggml-base.en-q5_1.bin`;
// Biases decoding toward the vocabulary of this user (Indian English, Hinglish date words, placement jargon).
const PROMPT = process.env.WHISPER_PROMPT ||
  'Reminder: submit assignment, placements, end-sems, DSA mock, IIT Madras, kal subah, parso shaam, tomorrow, Friday six pm.';

// whisper encodes in fixed 30 s windows (~50 s each while this Pi is busy), so the timeout scales with the audio length.
export const timeoutFor = (seconds) => (Math.ceil(Math.max(seconds || 30, 1) / 30) * 150 + 60) * 1000;

export async function transcribeFile(wavPath, { threads = 4, timeoutMs = 180_000 } = {}) {
  const { stdout } = await run(BIN, ['-m', MODEL, '-f', wavPath, '-t', String(threads), '-nt', '-l', 'en', '--prompt', PROMPT],
    { timeout: timeoutMs, maxBuffer: 4 << 20, env: { ...process.env, LD_LIBRARY_PATH: `${WHISPER_DIR}/build/bin:${WHISPER_DIR}/build/src:${WHISPER_DIR}/build/ggml/src` } });
  return stdout.replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();   // drop [BLANK_AUDIO], [MUSIC] etc.
}

export async function toWav(inPath, outPath) {
  await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', inPath, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', outPath], { timeout: 60_000 });
}

export function createTranscriber({ sock, logger, tmpRoot = process.env.WA_TMP || '/var/lib/wa-bridge/tmp' }) {
  return async function transcribe(raw) {
    const dir = await mkdtemp(join(tmpRoot, 'voice-'));
    try {
      const buf = await downloadMediaMessage(raw, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
      const src = join(dir, 'in.ogg'), wav = join(dir, 'in.wav');
      await writeFile(src, buf);
      await toWav(src, wav);
      const t0 = Date.now();
      const seconds = Number(raw.message?.audioMessage?.seconds || 0);
      const text = await transcribeFile(wav, { timeoutMs: timeoutFor(seconds) });
      return { text, seconds, took_ms: Date.now() - t0 };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}
export { readFile };
