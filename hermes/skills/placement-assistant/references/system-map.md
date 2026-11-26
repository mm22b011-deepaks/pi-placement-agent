# Placement system map (what exists, where, and how it fits)

Read this when a question touches how things work: "why did X happen", "is Y running", "where does Z come from",
"can you do …". Paths are on this machine (Raspberry Pi, user `user`, Asia/Kolkata). Last verified 23 Nov 2026.

## Data flow (one line each)
WhatsApp groups → **collector** (Baileys) → archive DB → **extract** cron (LLM) → tracker DB → answers, reminders,
calls. The portal goes **portal sync** (every 3 min) → tracker DB (applications, schedule, listings, shortlist
changes) → **shortlist alerts** and calls. The gateway plugin answers simple WhatsApp questions without the LLM.
Everything else is you.

## MCP servers (your tools)
| server | code | what it gives you |
|---|---|---|
| `whatsapp_placements` | `~/tasks/wa-placements/server.mjs` (tools in `src/tools.mjs`) | read-only archive: `placement_status`, `list_placement_groups`, `read_placement_messages`, `search_placement_messages`, `placement_timeline`, `get_placement_media`, `list_placement_invites`, `request_history_resync` |
| `placement_tracker` | `~/tasks/placement-tracker/server.mjs` (tools in `src/tools.mjs`) | facts + actions: `situation_overview`, `schedule`, `closing`, `events_at`, `room_schedule`, `company_brief`, `shortlist_outlook`, `resolve_day`, `explain_call`, `my_applications`, `credits`, `search_listings`, `pending_forms`, `list_opportunities`, `portal_changes`, `upsert_*`, `mark_opportunity`, `call_me`, `remind_me`, `schedule_message`, `list_messages`, `cancel_message`, `watch_group_call`, `alert_settings`, `list_calls`, `cancel_call`, `help`, `extract_cursor` (live extract job only) |
| `iitm_placement` | `~/.hermes/placement/placement` (Python, read-only portal) | `status`, `pages`, `search`, `read`, `links`, `table`, `sync`, `coverage` |

Which tools are allowed is set in `~/.hermes/config.yaml` → `mcp_servers.<name>.tools.include`, mirrored in
`~/tasks/bin/hermes_placement_config.py` (`TRACKER_TOOLS`). A new tool must be added to BOTH, then the gateway restarted.

## Processes
| what | how it runs | job |
|---|---|---|
| Hermes gateway (you, WhatsApp bridge on :3000) | systemd user `hermes-gateway.service` | chats; `curl localhost:3000/health` |
| WhatsApp collector | `wa-collector.service` (+ `wa-collector.timer` keeps it up) → `~/tasks/wa-bridge/src/placements.mjs` | joins every group linked from the two roots (and up to 3 hops into sub-groups) as soon as a link is posted, re-clicks all links hourly, stores messages |
| Exam calls / reminders / alerts | `placement-calls.timer` (every minute) → `placement-tracker/src/calls.mjs` | Twilio calls 2h/1h/30m before own exams (held ONLY while the user writes an exam; no quiet hours), user's `call_me`/`remind_me`, wake-up series (`wake_calls`: every N min until the user says "I have woken up"; ring even during an exam hold), group watches, shortlist alerts. Every call is announced on WhatsApp with a "Why:" line |
| Watchdog | `placement-watchdog.timer` (2 min) → `~/tasks/bin/placement-watchdog.py` | heals the collector, bridge, sweep and disk; alerts after 2 consecutive failures. Also probes the portal's public login page: if the portal itself is down (HTTP 5xx / no answer) it says so on WhatsApp, and when it is back (2 good checks) it starts a portal sync, messages the user and phones them (origin "watchdog: the placement portal came back up…") |
| Hermes cron `placement-extract` | every minute, gate `~/.hermes/scripts/placement-extract-gate.py` | new messages → tracker (batched ~5 min, urgent ones at once) |
| Hermes cron `placement-relook` | every 10 min, gate `placement-relook-gate.py` | one-time re-read of ALL old messages (fill-only), capped at 150 LLM requests a day, then stops by itself. Progress: `~/tasks/placement-tracker/data/.relook-state.json` |
| Hermes cron `placement-portal-watch` | every 3 min | portal sync into the tracker |
| Hermes cron `placement-reconcile` / `-night` | 14:00 / 22:30 | LLM cross-check of the tracker against the portal and chats |
| system cron `netaccess.py` | every 30 min | keeps the campus internet login alive |

## Data (never delete; back up before any manual change)
- Archive: `~/tasks/wa-placements/data/placements.db` (groups, messages, invites, status). Read it through the MCP tools.
- Tracker: `~/tasks/placement-tracker/data/tracker.db`. Tables: `opportunities`, `events`, `portal_applications`,
  `portal_changes`, `schedule_all`, `listings`, `calls` (exam reminder calls), `custom_calls` (requested/watch/alert
  calls, with an `origin` column), `call_watches`, `reminders`, `kv`.
- Call log: `~/tasks/placement-tracker/data/calls.log` (UTC timestamps).
- Hermes: sessions in `~/.hermes/state.db`; cron runs in `~/.hermes/cron/output/<job id>/`; jobs in `~/.hermes/cron/jobs.json`.
- Credentials (Twilio, portal login, WhatsApp sessions, `.env`): NEVER open, print or copy. The wrappers load them internally.

## Answering "why …?" questions
- "Why did I get a call (now / at 7:07)?" → `explain_call {when}`. It covers every Twilio call: the exam, the stage
  and why that exam is yours, the redial attempt, the watch, the shortlist alert, or your own request.
- "Why didn't I get a call?" → `list_calls`, then `explain_call`. Calls are held during your own exam (15 min before
  until 5 min after), redials stop after 3 attempts, and only your own exams ring (portal "my tests", or companies
  you applied to).
- "Why is X missing / wrong?" → `company_brief`, then `search_placement_messages` for its group, then
  `placement_status` to check data freshness. Fix it with `upsert_*` if a message states the fact.
- "Is the portal down?" → `~/tasks/placement-tracker/data/watchdog.json` keys `portal-site` / `_portal_http` (read-only; no credentials in it).
- Interview shortlist: EVERY portal change (Yes, WL, No) calls the user AND messages them on WhatsApp, whatever
  `alert_settings` says (user rule, 25 Nov). Other fields follow alert_settings (call mode: a call only for Yes).
- "Never call me about X" → kv `muted_companies` in the tracker (JSON list: a company name mutes everything, or
  `{company, fields, kinds}` mutes only those shortlist fields / exam kinds).
- "Is everything running?" → `placement_status` plus the freshness note in `situation_overview`. Use
  `systemctl --user status <unit>` via terminal if needed.
