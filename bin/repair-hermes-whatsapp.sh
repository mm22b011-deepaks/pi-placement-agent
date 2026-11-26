#!/bin/bash
# Give the WhatsApp adapter enough time to finish both bridge startup phases.
# No credentials or account configuration are read or changed.
set -euo pipefail
systemctl --user show hermes-gateway.service -p LoadState >/dev/null 2>&1 || {
  echo 'Cannot access the user service manager. Run this script in your normal terminal.' >&2
  exit 1
}
repair_dir=/home/user/.config/systemd/user/hermes-gateway.service.d
mkdir -p "$repair_dir"
repair_file="$repair_dir/whatsapp-startup-timeout.conf"
if [[ -e "$repair_file" ]]; then
  cp -p "$repair_file" "$repair_file.before-repair-$(date +%Y%m%dT%H%M%S)"
fi
cat > "$repair_file" <<'EOF'
[Service]
# The adapter's two health-poll phases can exceed the default 30s deadline.
Environment=HERMES_GATEWAY_PLATFORM_CONNECT_TIMEOUT=120
EOF
systemctl --user daemon-reload
systemctl --user restart hermes-gateway.service
echo 'Gateway restarted with a 120-second adapter startup allowance.'
for repair_attempt in $(seq 1 90); do
  if python3 - <<'PY'
import json, time
from pathlib import Path
p = Path('/home/user/.hermes/gateway_state.json')
try:
    d = json.loads(p.read_text())
    ok = (time.time() - p.stat().st_mtime < 60
          and d.get('gateway_state') == 'running'
          and d.get('platforms', {}).get('whatsapp', {}).get('state') == 'connected')
except (OSError, ValueError):
    ok = False
raise SystemExit(0 if ok else 1)
PY
  then
    echo 'Hermes reports running; WhatsApp reports connected. Send a message to verify replies.'
    exit 0
  fi
  sleep 2
done
echo 'WhatsApp has not reported connected. Repair is not verified; further diagnosis is needed.' >&2
exit 1
