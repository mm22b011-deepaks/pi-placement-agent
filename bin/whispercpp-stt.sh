#!/bin/bash
# Hermes command STT provider: any audio -> 16 kHz WAV -> whisper.cpp (base.en q5_1, ~57 MB, fits a 4 GB Pi).
# Usage: whispercpp-stt.sh INPUT OUTPUT_TXT
set -euo pipefail
in=$1 out=$2
W=${WHISPER_DIR:-/opt/whisper.cpp}
MODEL=${WHISPER_MODEL:-$W/models/ggml-base.en-q5_1.bin}
PROMPT=${WHISPER_PROMPT:-'Placements, IIT Madras, CRC, OAT, shortlist, online test, interview, PPT, GD, registration, Google Form, LPA, CTC, kal subah, parso shaam, tomorrow, Friday six pm.'}
# Bias decoding toward companies currently being tracked (read-only; ~40 names, upcoming deadlines first).
names=$(python3 -I - <<'PY' 2>/dev/null || true
import sqlite3
try:
    c = sqlite3.connect('file:/home/user/tasks/placement-tracker/data/tracker.db?mode=ro', uri=True, timeout=2)
    rows = c.execute("SELECT DISTINCT company FROM opportunities WHERE status IN ('open','applied') ORDER BY reg_deadline IS NULL, reg_deadline LIMIT 40").fetchall()
    import re
    print(', '.join(dict.fromkeys(re.sub(r'\s*\(.*?\)|\b(Private|Pvt\.?|Limited|Ltd\.?|LLP|Inc\.?)\b\.?', '', r[0]).strip() for r in rows)))
except Exception:
    pass
PY
)
[[ -n $names ]] && PROMPT="$PROMPT Companies: $names."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
ffmpeg -nostdin -y -loglevel error -i "$in" -ar 16000 -ac 1 -c:a pcm_s16le "$tmp/in.wav"
LD_LIBRARY_PATH="$W/build/bin:$W/build/src:$W/build/ggml/src" \
  "$W/build/bin/whisper-cli" -m "$MODEL" -f "$tmp/in.wav" -t 4 -nt -l en --prompt "$PROMPT" 2>/dev/null \
  | sed -E 's/\[[^]]*\]/ /g' | tr -s ' \n' ' ' | sed -E 's/^ +| +$//g' > "$out"
[[ -s $out ]] || { echo "empty transcript" >&2; exit 1; }
