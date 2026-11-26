#!/bin/bash
# Restart the Hermes gateway (user service) and wait until WhatsApp reports connected.
set -euo pipefail
# Don't cut a cron run short (it would fail with "fire ownership lost"): wait up to 10 min for in-flight runs.
for i in $(seq 1 60); do
  busy=$(python3 -I -c "import json;d=json.load(open('/home/user/.hermes/cron/jobs.json'));j=d['jobs'] if isinstance(d,dict) else d;print(sum(1 for x in j if x.get('fire_claim')))" 2>/dev/null || echo 0)
  [[ $busy == 0 ]] && break
  [[ $i == 1 ]] && echo "waiting for $busy running cron job(s)..."
  sleep 10
done
systemctl --user restart hermes-gateway.service
for i in $(seq 1 60); do
  sleep 2
  state=$(python3 -c "import json;d=json.load(open('/home/user/.hermes/gateway_state.json'));print(d.get('gateway_state'),d['platforms'].get('whatsapp',{}).get('state'),d.get('updated_at'))" 2>/dev/null || true)
  if systemctl --user is-active --quiet hermes-gateway.service && [[ $state == "running connected"* ]]; then
    echo "gateway: $state"; exit 0
  fi
done
echo "gateway did not report whatsapp connected: $state" >&2
systemctl --user status --no-pager hermes-gateway.service | tail -15 >&2
exit 1
