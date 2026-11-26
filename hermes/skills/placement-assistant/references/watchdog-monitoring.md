# Watchdog Monitoring — placement-watchdog.py

## What it monitors (every 2 min via placement-watchdog.timer)

1. **hermes-gateway.service** — API gateway
2. **wa-collector.service** — WhatsApp group collector (systemd service)
3. **bridge.js process** — WhatsApp bridge (Node.js, continuous, auto-joins groups from root invite links)
   - PID lookup via `ps aux | grep bridge.js`
   - Auto-restart via `heal("bridge", [node, bridge.js, --port 3000, --session /home/user/.hermes/whatsapp/session, --mode self-chat], state, 120)`
   - Cooldown: 2 min between restart attempts
4. **placement-calls.timer** — Twilio call scheduler
5. **wa-collector.timer** — Collector timer
6. **Cron jobs** — placement-portal-watch (3 min), placement-extract (1 min), placement-reconcile (2 PM/10:30 PM), placement-reconcile-night, placement-digest (7:30 AM, paused), placement-reminders (5 min, paused), placement-watchdog (2 min)
7. **Portal sync freshness** — tracker_kv("portal_sync_at") < 20 min
8. **Extraction queue** — messages not waiting on agent > threshold
9. **Disk space** — free space check
10. **Internet connectivity** — reachability check
11. **Ticker** — heartbeat

## WhatsApp Bridge Process (Auto-Join)
- Runs as Node.js process: `/home/user/.hermes/tools/node-26.12.1-linux-arm64/bin/node /home/user/.hermes/hermes-agent/scripts/whatsapp-bridge/bridge.js --port 3000 --session /home/user/.hermes/whatsapp/session --mode self-chat`
- NOT a systemd service — runs as background process
- Monitors root groups (ROOT-M Placements 2026-27, ROOT-I Placements 2026-27) for group invite links
- Auto-joins when invite link posted in root groups, or sent by the user in their own self-chat
- Does NOT auto-join groups shared in subgroups
- Health: check `ps aux | grep bridge.js | grep -v grep`
- If down: watchdog restarts via heal() with 2-min cooldown

## Collector History Resync
- `request_history_resync` triggers phone to backfill missed messages
- **REQUIRES: Phone must be ONLINE with WhatsApp Web OPEN** — backfill does not complete otherwise
- Many groups show "no_history_anchor" — need a new message in that group OR a chat export import to sync
- `history_is_latest_batch: false` means history is incomplete
- Backfill state visible in `placement_status.collector.backfill.results`
- **Current state (Nov 2026)**: 162 allowed groups, backfill 'requested' for ~140 groups, `history_is_latest_batch: false`. Many 'no_history_anchor' groups need new message or chat export import to sync. Collector connected & healthy (heartbeat ~7s ago).

## Group Watch Keywords (strict)
When user says "watch for important messages only" — use strict keywords:
- venue announced, test link, schedule changed, shortlist, result
- NOT general chatter

## Call usage rules (learned in operation)
- Send a WhatsApp confirmation for every phone call placed.
- `watch_group_call` must use strict keywords; with no keywords every message rings (a keyword-less watch once caused 3 calls in 20 min of chatter).
- Prefer WhatsApp reminders over calls when the telephony quota is small (trial accounts can only call verified numbers).
- A group must be archived before it can be watched.
- When a company's own WhatsApp group announces a test date, it overrules the portal schedule.

(Personal session state, active watches and contact details were removed from this public copy.)
