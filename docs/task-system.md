# Pi task system — what was built, where everything lives

Last updated: 2 Nov 2026. This file is the map; the full manual is `/opt/taskd/README.md`.

The Raspberry Pi is the single source of truth for tasks. Tasks come in from the WhatsApp self-chat (text and
voice), from the laptop (curl), and from Tasks.org on Android (CalDAV). The Pi sends the digest, the evening
review and timed reminders back to WhatsApp.

---

## 1. Status

| Component | State |
|---|---|
| Radicale (CalDAV) | running, enabled, tailnet HTTPS on :8443 |
| taskd (FastAPI) | running, enabled |
| wa-bridge (Baileys) | running, connected, session in `auth.db` |
| whisper.cpp + base.en q5_1 | built, used by the bridge for voice notes |
| 3 systemd timers | enabled (07:30 digest, 22:00 review, every-minute reminders) |
| Tests | 55 Python + 54 Node, all passing |

All services bind `127.0.0.1` and the Tailscale IP only. Nothing listens on `0.0.0.0`.

---

## 2. Paths

### Code

| Path | What |
|---|---|
| `/opt/taskd/` | project root of the task API |
| `/opt/taskd/taskd/` | Python package (`app.py`, `service.py`, `parse.py`, `parse_cases.py`, `parse_table.py`, `ical.py`, `ids.py`, `store.py`, `classify.py`, `config.py`, `bridge.py`, `run.py`) |
| `/opt/taskd/tests/` | `conftest.py`, `test_parse.py`, `test_service.py`, `test_alarms.py`, `test_api.py` |
| `/opt/taskd/venv/` | Python 3.12 venv (caldav 3.6.0, fastapi, dateparser, icalendar 7.3; no pip — `venv/bin/python -m ensurepip` restores it) |
| `/opt/taskd/pytest.ini` | pytest config (`pythonpath=.`, no bytecode cache) |
| `/opt/taskd/README.md` | full manual: commands, API, re-linking, backups, safety |
| `/opt/wa-bridge/` | project root of the WhatsApp bridge |
| `/opt/wa-bridge/src/` | `main.mjs`, `engine.mjs`, `self.mjs`, `router.mjs`, `votes.mjs`, `voice.mjs`, `authstore.mjs`, `db.mjs`, `api.mjs`, `http.mjs`, `common.mjs`, `normalize.mjs`, `link.mjs` |
| `/opt/wa-bridge/test/` | `engine.test.mjs`, `pollcrypto.test.mjs`, `safety.test.mjs`, `storage.test.mjs`, `helpers.mjs` |
| `/opt/wa-bridge/package.json`, `package-lock.json`, `.npmrc` | Baileys pinned `7.0.0-rc14`; npm run with `legacy-peer-deps` |
| `/opt/wa-bridge/node_modules/` | 16 MB (no `sharp`, types or docs) |
| `/opt/whisper.cpp/build/bin/` | `whisper-cli` + `libwhisper*`, `libggml*` (RUNPATH hard-coded here) |
| `/opt/whisper.cpp/models/` | `ggml-base.en-q5_1.bin` (used) and `ggml-base.en.bin` (full-size, kept pending deletion) |
| `/opt/node-v24.22.1/` → `/opt/node` | Node 24.22.1 (system Node 18 untouched) |

### State and config

| Path | What |
|---|---|
| `/var/lib/radicale/collections/` | **the task store** — plain `.ics` files, owner `radicale` |
| `/var/lib/wa-bridge/auth.db` | WhatsApp session, one brotli-compressed SQLite file |
| `/var/lib/wa-bridge/bridge.db` | polls, pending items, echo/seen ledger, mode, vote failures |
| `/var/lib/wa-bridge/tmp/` | scratch for voice transcription (cleared at startup) |
| `/var/lib/wa-bridge/auth/` | **old** multi-file session folder (15,113 files, 61 MB) — left as a fallback, no longer written to |
| `/var/lib/taskd/taskd.db` | short IDs, undo stack, sent-alarm ledger |
| `/etc/taskd.env` | batch/scheduled services' env: `TASKD_TOKEN`, `BRIDGE_TOKEN`, Radicale URL/user/password, ports, DB paths, `WA_DATEONLY_ALARMS=false`, `TZ` (root:user 640) |
| `/etc/radicale/config` | hosts, htpasswd auth, owner_only rights, storage folder |
| `/etc/radicale/users` | bcrypt htpasswd, user `tasks` |
| `/etc/radicale/rights` | stock file from the package |
| `~/.env` | `RADICALE_USER`, `RADICALE_PASSWORD` (mode 600; the file also holds unrelated API keys) |

### System units and helpers

| Path | What |
|---|---|
| `/etc/systemd/system/radicale.service.d/override.conf` | waits for the Tailscale IP, restart policy |
| `/etc/systemd/system/taskd.service` | runs `/opt/taskd/venv/bin/python -m taskd.run` as `user` |
| `/etc/systemd/system/wa-bridge.service` | runs `/opt/node/bin/node /opt/wa-bridge/src/main.mjs`, `RestartPreventExitStatus=78` |
| `/etc/systemd/system/taskd-notify@.service` | oneshot: `curl -X POST http://127.0.0.1:8765/notify/%i` |
| `/etc/systemd/system/taskd-digest.timer` | 07:30 Asia/Kolkata, `Persistent=true` |
| `/etc/systemd/system/taskd-evening.timer` | 22:00 Asia/Kolkata, `Persistent=true` |
| `/etc/systemd/system/taskd-reminders.timer` | minutely, `AccuracySec=5s` |
| `/usr/local/sbin/wait-tailscale-ip` | blocks up to 60 s until the Tailscale IPv4 is on `tailscale0` |
| `~/setup-sudo.sh` | every root-requiring step in one idempotent script (run: `sudo bash ~/setup-sudo.sh`) |
| `~/tasks/task-system.md` | this file |

---

## 3. Ports and URLs

| Service | Bind | Notes |
|---|---|---|
| Radicale | `127.0.0.1:5232`, `<tailscale-ip>:5232` | `<tailscale-ip>` = the Pi's Tailscale IPv4 (`tailscale ip -4`) |
| taskd | `127.0.0.1:8765`, `<tailscale-ip>:8765` | Bearer `TASKD_TOKEN` |
| wa-bridge local API | `127.0.0.1:8766` | `POST /send`, `GET /stats`, `GET /health`; no recipient field exists |
| Radicale over HTTPS | `:8443` via `tailscale serve` | tailnet only, real certificate |
| Existing `:443` → `127.0.0.1:8080` | untouched | not part of this project |

- **CalDAV URL for Tasks.org:** `https://pi.tailnet-example.ts.net:8443/tasks/` — fallback `http://<tailscale-ip>:5232/tasks/`
- **taskd URL:** `http://<tailscale-ip>:8765`
- **API token:** `TASKD_TOKEN` in `/etc/taskd.env` (readable by `user`)

Collections in Radicale: `/tasks/inbox/` (Inbox), `/tasks/placements/` (Placements), `/tasks/end-sems/`
(End-sems) — VTODO; `/tasks/notes/` (Notes) — VJOURNAL.

---

## 4. How it behaves

### WhatsApp (self-chat only)

- Every plain text message gets a one-tap poll about 3 s later: `✅ Task` / `📝 Note` / `✏️ Task, fix date`,
  quoting your message.
- Answering: vote, or react 👍/✅ (task), 📝 (note), ✏️ (fix date), or reply `y`/`t`/`n`/`note`. First answer
  wins; the bot then reacts ✅ or 📝 on your original message and says nothing else.
- `✏️` → `🤖 when?`; your next message is parsed as a date (`sat 10am`, `kal shaam`, or `none`) and the
  `when?` message is edited in place to show the result.
- A quick burst of messages gets one multi-select poll; selection applies 45 s after your last change.
- No answer for 2 h (or 60 min before the guessed due, never sooner than 5 min): the guess is applied, labelled
  `auto` (🕒 reaction), and listed once in the 22:00 review — fix with `task N` / `note N`.
- `t: …` = task now, `n: …` = note now, `// …` = ignored.
- Voice notes are always tasks, no poll: transcribed on the Pi, filed, then one reply
  `🤖 #<id> <title> · <due or 'no date'> · <list>`. React 📝 on that reply to make it a note, ✏️ to fix the date.
- Commands: `list`, `today`, `week`, `done N`, `del N`, `undo`, `task N`, `note N`, `mode ask`, `mode auto`, `help`.

### Dates

English and Hinglish (`kal`, `parso`, `aaj`, `subah`, `shaam`, `raat`), `by/before X`, `next friday`, `eom`,
`in 2 hours`, `every monday`, `daily`, `every 3 days`, `monthly`, speech-to-text mess (`six pm`, `uh`).
Date-only tasks are due 23:59 and get no WhatsApp reminder (digest + review cover them); timed tasks get
reminders 60 min before and at the due time, once each. VALARMs are written into every VTODO so Tasks.org
alarms work offline. Recurring tasks keep the same `#N` and advance on done.

### Scheduled

07:30 digest (overdue, today, next 3) · 22:00 review (tomorrow's list + auto-filed items + a warning if any
poll vote failed to decrypt that day) · every minute reminders. Scheduled sends are capped at 8/hour; direct
replies have a 60/hour runaway guard.

---

## 5. Safety (WhatsApp runs on the main number)

- The self-chat JID is a hard-coded constant in `/opt/wa-bridge/src/common.mjs`; `src/self.mjs` is the only
  module that sends, and a test fails if any other send primitive appears.
- Messages are accepted only if `fromMe` and the chat is your own JID; groups, broadcasts, status, newsletters
  and other senders are dropped before being inspected or logged.
- Loop prevention: every id the bot sends is recorded before sending and ignored when it echoes; every bot text
  starts with `🤖` and `🤖…` is never acted on.
- On logout/replacement the bridge logs `FATAL … re-link` and exits 78; `RestartPreventExitStatus=78` stops any
  retry loop.

---

## 6. Tests, benchmark, size

```bash
cd /opt/taskd && PYTHONDONTWRITEBYTECODE=1 venv/bin/pytest -q          # 55 passed
cd /opt/taskd && venv/bin/python -m taskd.parse_table                  # the 30-phrase parse table
cd /opt/wa-bridge && PATH=/opt/node/bin:$PATH npm test                 # 54 passed
```

Whisper, 10 s clip, `-t 4`, measured while the Pi was busy (load ~9 on 4 cores): **base.en 48–55 s**,
small.en 182–194 s (dropped). Default is base.en quantized to q5_1: 57 MB instead of 141 MB, same transcript on
the test clip, ~25 % faster.

Space work: session store 61 MB / 15,113 files → 0.3 MB / 1 file; whisper tree 676 MB → 202 MB (61 MB once the
full-size model is deleted); `node_modules` 50 → 16 MB; venv 110 → 75 MB; Node 205 → 137 MB; apt cache cleared.
Both SQLite files use 1 KB pages, TRUNCATE journal (no `-wal`/`-shm`) and auto-vacuum, and prune old rows
(undo > 24 h, alarms > 3 d, closed IDs after the 7-day quarantine, echo/seen > 2 d, resolved polls > 1 d).

---

## 7. Deviations from the original plan

- The 22:00 review lists each auto-filed item **once** (then marks it reviewed) rather than every night.
- Services run as user `user`, not dedicated service users, so linking and debugging need no extra sudo.
- Batching window is 3 s (was planned at 60 s); `BATCH_WINDOW_MS` in `/etc/taskd.env` overrides it.
- `tailscale serve --https=8443` was added for a real TLS certificate (Android dislikes cleartext CalDAV).
- The temporary NOPASSWD sudoers drop-in from the plan was not created; all root work lives in `~/setup-sudo.sh`.

---

## 8. Open items

1. **Delete `/opt/whisper.cpp/models/ggml-base.en.bin`** (141 MB, the unquantized model) — waiting for your OK.
2. **Delete `/var/lib/wa-bridge/auth/`** (61 MB, the superseded multi-file session) — waiting for your OK.
   The live session is `auth.db`; the folder is only a fallback.
3. Re-vote on any poll that failed to decrypt before the fix; the 22:00 review names them.
4. The system journal is 48 MB (not this project's data) — `sudo journalctl --vacuum-size=20M` if you want it back.
5. Optional: create `~/backup-tasks.sh` + the 03:10 cron line described in the README's Backups section.

## 9. Useful commands

```bash
systemctl status radicale taskd wa-bridge
systemctl list-timers 'taskd-*'
journalctl -u wa-bridge -f          # WhatsApp bridge
journalctl -u taskd -f
sudo systemctl restart wa-bridge
ss -tlnp | grep -E ':(5232|8765|8766|8443)'     # expect no 0.0.0.0
tailscale serve status
```

Re-linking (after a logout): stop `wa-bridge`, `rm -f /var/lib/wa-bridge/auth.db*`, run
`cd /opt/wa-bridge && /opt/node/bin/node src/link.mjs`, scan the QR in WhatsApp → Linked devices, start the
service. `link.mjs --code` prints an 8-character pairing code instead. Details in `/opt/taskd/README.md`.

---

## 10. Placement assistant (added 5 Nov 2026)

Hermes (WhatsApp self-chat) answers placement questions and pushes reminders. Pieces:

| Path | What |
|---|---|
| `~/tasks/wa-placements/` | WhatsApp archive MCP (`whatsapp_placements`): roots + linked groups, timeline by day, media, resync |
| `~/tasks/placement-tracker/` | tracker MCP (`placement_tracker`) + `cli.mjs` used by cron; see its README |
| `~/.hermes/placement/` | portal MCP (`iitm_placement`); `placement snapshot` reads applied list, all companies, my tests |
| `~/.hermes/scripts/placement-*.{sh,py}` | cron scripts (portal watch 3 min, extract gate every minute — batches ordinary messages ~5 min, time-critical ones go within a minute, and advances the cursor itself after a successful agent run (saves one LLM call per run); reminders, watchdog and digest exist but are paused since 7 Nov) |
| `~/.hermes/plugins/placement-gateway/` | drops WhatsApp messages starting with `-`; handles `E7 yes` acks without an LLM turn |
| `~/.hermes/skills/productivity/placement-assistant/` | how Hermes answers and extracts |
| `~/tasks/bin/hermes_placement_config.py` | idempotent config edits (MCPs, toolsets, no reply banner, STT, vision, allowlist) |
| `~/tasks/bin/whispercpp-stt.sh` | Hermes voice notes → whisper.cpp base.en q5_1 |
| `~/tasks/bin/restart-hermes-gateway.sh` | restart the gateway and wait for WhatsApp `connected` |

Vision: `auxiliary.vision` = `nvidia/nemotron-3.5-super-vl:free` with Gemma free fallbacks (OpenRouter).

Collector (15 Nov 2026): group messages are saved by `~/tasks/wa-bridge/src/placements.mjs`. It runs under the system
`wa-bridge.service` when that is up, otherwise under the user unit `wa-collector.service`, started every minute by
`wa-collector.timer` (no sudo needed: `systemctl --user status wa-collector`, `journalctl --user -u wa-collector -f`).


Invite sweep (20 Nov 2026): once an hour the collector re-tries every `chat.whatsapp.com` link ever posted in the two
root groups (messages + descriptions) that we are not a member of — left, blocked, approval-pending or failing links,
ignoring backoff — and asks the phone for the latest root history so links missed while offline get found. Run one by
hand with `~/tasks/wa-placements/wa-placements sweep`; the result is in `status.invite_sweep`. `placement-watchdog`
alerts if the sweep is overdue (it then runs one itself) and when a link posted in the last 7 days is still not joined
after 2 h.
Sub-groups (23 Nov 2026): links are followed through the group tree, not just from the roots. A link posted in any
in-scope group (message or About text) is joined straight away, up to `MAX_DEPTH` = 3 hops from a root (root → company
group → its SDE/queries group → one more). A group 3 hops away is read, but links inside it are not followed. If the
membership list is throttled, the join still goes ahead, and a 409 response means "already a member".

Hermes awareness (23 Nov 2026): new tracker tools `situation_overview` (deterministic briefing of portal + all groups),
`shortlist_outlook` (chat-stated SL dates resolved against send time), `resolve_day` (late-night "tomorrow" rule),
`explain_call` (why any Twilio call rang; calls now carry an `origin`, and every call and redial posts a "Why:" line
on WhatsApp), `wake_calls`/`stop_wake_calls` (wake-up series every N min until "I have woken up"; rings during exam
holds; 3 h default hard stop). No quiet hours: calls are held only while the user writes an exam. The Hermes cron
`placement-relook` re-reads the whole archive once with `fill_only` upserts, capped at 150 LLM requests/day
(progress in `placement-tracker/data/.relook-state.json`). Hermes self-improvement rules:
`~/.hermes/skills/productivity/placement-assistant/references/self-improvement.md`. Its own scripts go in
`~/tasks/hermes-lab/`. The system map is in `references/system-map.md`. User messages carry `[Day YYYY-MM-DD HH:MM:SS
IST]` timestamps (gateway.message_timestamps).
