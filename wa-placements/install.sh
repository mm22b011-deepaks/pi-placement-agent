#!/bin/bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
if [[ $EUID -eq 0 ]]; then
  echo 'Run this script as user; it uses sudo only to restart the WhatsApp service.' >&2
  exit 1
fi
/opt/node/bin/node --no-warnings --test --test-isolation=none test/*.test.mjs
python3 -m unittest discover -s test -p 'test_*.py' -v
python3 install.py
sudo systemctl restart wa-bridge.service
systemctl is-active --quiet wa-bridge.service
echo 'Bridge restarted. After WhatsApp connects, check: bash /home/user/tasks/wa-placements/wa-placements status'
echo 'Restart Hermes or run /reload-mcp in Hermes. Read README.md for the scoped launcher.'
