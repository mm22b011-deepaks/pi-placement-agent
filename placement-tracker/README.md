# Placement tracker

Structured, deduplicated placement facts for Hermes: opportunities (company · role · CTC · location · exact
registration close · form link), tests/interviews/PPTs with venues, your form acks, and portal shortlist changes.
SQLite at `data/tracker.db` (0600). Times are IST.

## Where data comes from

| Source | How | Cadence |
|---|---|---|
| Placement portal (all companies, applied list, my tests/PPTs) | `~/.hermes/scripts/placement-portal-watch.sh` → `placement snapshot` → `cli.mjs portal-sync` | cron every 3 min, no LLM |
| Portal Full Schedule (every company's tests/PPTs + venues) | same portal-watch job → `schedule_all` table | every 3 min; cancelled bookings drop out |
| WhatsApp archive (2 roots + linked groups) | `~/.hermes/scripts/placement-extract-gate.py` drops only pure chatter; the Hermes agent records them with `upsert_*` | collector is push (real time); gate runs every minute and wakes the LLM only when there are new non-chatter messages |

The same company/role from both sources merges into one item (normalized names, acronyms such as L&T, reworded roles),
so you are never nudged twice.

## What it sends (to your WhatsApp self-chat)

| Job | Message |
|---|---|
| `placement-reminders` (every 5 min) | `📝 E7 …` external form: when first seen, 3 h before and 1 h before close; `⏰` 60 and 15 min before a test/interview/PPT |
| `placement-portal-watch` (every 3 min) | `🔔` shortlist/status changes in Applied Companies, `🗓️` new tests, `🔁` reschedules |
| `placement-digest` (07:30) | today's schedule, soonest first, plus pending forms (also backs up the DB) |
| `placement-reconcile` (14:00) / `placement-reconcile-night` (22:30) | second pass over ALL of today's messages; `🔧` line per fix to a future item, else silent |
| `placement-watchdog` (every 10 min) | `⚠️` per incident (collector, portal, extraction, any job, disk), `✅` on recovery |
| `placement-extract` (every minute) | only genuinely new external forms or tests within 48 h, otherwise silent |

Reply `E7 yes` (or just `yes` quoting the reminder) once you've filled the form: the nudges for it stop. `E7 skip`
stops them without filling, `E7 undo` reopens. Ineligible/closed/yet-to-open portal listings never nudge.

## Rooms

`room_schedule` / "is CRC 101 free today?" lists booked slots (portal Full Schedule + tracked chat events), "maybe" slots
where only the building was given ("CRC"), gaps with no placement booking (8 AM–midnight), and up to 3 recent chat
messages mentioning that room as a cross-check. Venue strings like "CRC 201 to 205, 304" or "RJN FULL" are expanded.
Only placement tests/PPTs are known — class timetables are not.

## Companies

"when are all navi exams" / "navi test venue" / `company_brief {company}` → one card: every test/PPT/interview of that
company (any date; portal Full Schedule + chats; ★ = yours), each role with your status (applied / not registered / not
eligible, shortlist fields, close time, pending external form) and the latest announcements from its WhatsApp group
(questions and other companies' chatter filtered out). Company names come from the tracker, the portal schedule and group
names; acronyms (JPMC, L&T) work. A company question never gets the campus-wide list.

Venues: a vaguer venue never replaces a specific one (portal "CRC" vs chat "CRC 101, 102, 103, 201-205"), both in the
tracker and in room answers.

## Packages, credits, applications

- **Packages:** every All Companies listing's profile popup (`/getprofileinfopopup`, reviewed read-only GET) is fetched
  into `listings`: CTC per program (B.Tech / DD), gross, fixed (monthly when the portal gives monthly), ESOP/bonus notes,
  location, bond, test requirement, eligibility lists. 25 profiles per portal run (new first, 24 h refresh). Values are
  typed by companies; implausible ones show "portal value garbled — check the portal"; foreign offers keep their currency.
- **Credits:** total/used/balance + incentive points from the All Companies header; breakdown by category and company
  (the portal charges once per company, at its highest-credit role — verified against "Used Credits").
- **Applications:** roles/companies applied, shortlists per stage, rejections, offers (`my_applications`).
- Tools: `company_brief`, `search_listings` (rank/filter by CTC, category, open/applied), `credits`, `my_applications`.

## Deadlines from two sources

Portal and chat deadlines (and form links) are stored separately. The effective deadline is the earliest one still
ahead, so you are never nudged late; if it passes, the later one takes over and re-arms the 3 h/1 h nudges. Whenever
they differ by more than an hour, every answer and nudge says so: `closes today 11:59 PM (chat says extended to Sat 7 Nov)`,
plus a second `portal link:` line when the links differ.

## Reliability

- **Fast path is strict:** it answers only when it understood every word of the message (known intent words, dates,
  rooms, company names). Anything else — an unknown name, "check the group", "why", a follow-up — goes to Hermes with
  the conversation history. Asking the same question again within 20 min also goes to Hermes, and Hermes is told which
  quick replies were already sent (they aren't in its transcript).
- **Fast path:** on WhatsApp, short common questions are answered straight from this DB by the `placement-gateway`
  plugin (deterministic, no model formatting): closing today/tomorrow/<date>, my schedule, pending forms, exams/tests
  today (all companies, ★ = yours), exams at <room/building>, is <room> free/full.
- **Context injection:** every other placement-related Hermes turn gets the playbook + a live snapshot (now, today,
  tomorrow, pending forms, recent shortlist changes, freshness) via a `pre_llm_call` hook, so answers start from data.
- **Freshness:** answers and the digest add one `⚠️` line only for a real fault, and name it: portal data >20 min old; the
  WhatsApp collector not syncing (`WhatsApp groups not syncing since …`); the every-minute chat check not running for
  10 min; or new messages waiting on the agent for >15 min. A quiet stretch with no new messages is not stale (the old
  "chat processed 29h ago" line measured the last *cursor move*, and hid the real cause: the collector was dead).
- **Collector can't stay dead:** `wa-bridge/src/placements.mjs` retries a missing network forever (≤60 s apart) instead of
  exiting 78 after 6 tries at boot (campus netaccess not logged in yet → it stayed down from 14 Nov 12:09 to 15 Nov 10:42).
  `systemctl --user` `wa-collector.timer` checks every minute and starts `wa-collector.service` (same code) whenever the
  system `wa-bridge.service` isn't running; an abstract-socket lock keeps it to one instance. Only a real logout stops it
  (marker `~/tasks/.wa-control/relink-needed`, ignored once `auth.db` is newer, i.e. after re-linking).
- **One agent per batch:** the gate remembers what it offered (`data/.extract-offer.json`); the same batch isn't handed to
  a second agent for 6 min while the first is still recording it.
- **Nothing is lost on failure:** the extraction cursor only advances after the agent recorded a batch; a failed or
  rate-limited run re-offers the same messages next time. Reminder stages are time-based, so a missed tick sends at the
  next one.
- **Watchdog** (`~/tasks/bin/placement-watchdog.py`, `systemctl --user` `placement-watchdog.timer`, every 2 min, outside
  Hermes): internet, gateway + its WhatsApp link, Hermes scheduler tick, collector, portal sync, chat check, cron jobs,
  the every-minute timers, disk. Each failing check repairs itself first (netaccess login, restart gateway/collector,
  re-enable a timer, resume a paused extract/portal job); if it still fails on the next run you get one `⚠️` on WhatsApp,
  and one `✅` on recovery. If WhatsApp can't be reached at all for 10 min it queues a phone call (max one per 6 h).
  The old Hermes cron job `placement-watchdog` stays paused (superseded).
- **Cancellations:** `upsert_event` with `status: cancelled` and no exact time cancels that company's scheduled slot(s) of
  that kind on that day (no phantom row next to a still-"scheduled" test); company cards keep the slot for a week,
  marked `❌ CANCELLED / postponed` with the reason.
- **Fallback models:** `fallback_providers` in Hermes config (free OpenRouter models); vision has its own fallbacks.
- **Backups:** `data/backups/tracker-YYYYMMDD.db` daily at 07:30, 14 kept.

## Commands

```bash
cd ~/tasks/placement-tracker
/opt/node/bin/node cli.mjs digest [today|tomorrow|YYYY-MM-DD]
/opt/node/bin/node cli.mjs closing '{"date":"today"}'
/opt/node/bin/node cli.mjs pending_forms '{}'
/opt/node/bin/node cli.mjs mark_opportunity '{"ref":"E7","status":"filled"}'
/opt/node/bin/node cli.mjs reminders          # prints (and marks sent) what is due now — normally cron does this
hermes cron list | hermes cron pause placement-reminders | hermes cron resume …
npm test && python3 test/mcp_smoke.py
```

MCP tools (Hermes `placement_tracker`): `schedule`, `closing`, `events_at`, `room_schedule`, `company_brief`, `pending_forms`, `list_opportunities`,
`portal_changes`, `upsert_opportunity`, `upsert_event`, `mark_opportunity`, `extract_cursor`. Only the four write
tools are in Hermes' `command_allowlist`; the server itself stays `untrusted`.

## Exam reminder calls (Twilio)
- `systemd --user` timer `placement-calls.timer` runs `cli.mjs calls` every minute, independently of Hermes cron and the gateway.
- Calls the user 2 h, 1 h and 30 min before each of **their own** tests, interviews and GDs. "Own" means on the portal's "my tests", or a company that was applied to, registered for or form-filled. PPTs and deadlines get no call; neither do events with a date but no time.
- **Strictly no call while the user is writing an exam.** Each of their exams blocks calls from 15 min before the start to 5 min after the end (3 h if the end isn't known). A blocked call waits until the exam is over, and is dropped if the next call or the exam comes first. Calls mention the exams later that day ("Later: Navi test at 9:30 PM"). The one exception: an exam found within 15 min of its start that never got a call.
- An unanswered stage (busy, no-answer, failed) is redialled twice, 2.5 min apart, never during an exam. An exam discovered late gets only its latest stage. Several exams due at once share one call.
- `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER` and `PHONE_NUM` are read from `~/.env` at run time. They are never printed or logged; logs mask numbers and account ids.
- If Twilio fails, or the user doesn't answer three times, a WhatsApp alert goes out through `hermes send -t whatsapp`.
- Commands:
  - `cli.mjs calls-plan [days]`: upcoming calls.
  - `calls --dry`.
  - `calls-test`: one test call.
  - `calls-mute <event id>` / `calls-force <event id>` / `calls-unset <event id>`.
- Log: `data/calls.log`.

## Calls on request (Hermes)
- **"call me at 11pm to …", "call me in 30 min", "wake me up at 6am", "calls", "cancel call 7", "cancel watch 2"** are handled by the
  `placement-gateway` plugin itself (`cli.mjs call-ask`, no LLM): parsed strictly, queued, confirmed with the exact time. Anything not
  fully understood (no am/pm, "if/when …", two times, another person's number) goes to Hermes.
- Hermes has MCP tools `call_me {when, message, to?}`, `list_calls`, `cancel_call {id | watch_id}`, `watch_group_call {group, keywords?, note?, days?}`
  (all in `command_allowlist`), and every message mentioning call/phone/ring/wake/twilio gets a "you can call, here is how" note injected
  next to it (`pre_llm_call`), so stale chat history cannot talk it out of calling.
- **Group watch:** `watch_group_call` / `cli.mjs watch-add "<group>" "<keywords>" "<note>"` phones you when a new message (optionally
  containing a keyword; all words of a phrase must appear) arrives in an archived group. Checked by the every-minute tick, one call per
  watch per 10 min (later messages are bundled), 7 days by default, max 10 watches. `watch-list`, `watch-cancel <id>`.
- **Reminders:** "remind me tomorrow at 10am to …" (fast path) / `remind_me {when, message, call?}` → a WhatsApp text at that exact minute
  (sent even during an exam; add "by call" / `call: true` to also ring). If WhatsApp is down for 10 min the reminder becomes a call.
- **Shortlist alerts (off by default):** "shortlist alerts on | call | both | off" / `alert_settings`. The every-minute tick reads new
  `portal_changes` rows (never "now in applied list") → 🔔 WhatsApp line per change; a call only when the new value is Yes/selected.
  "digest on | off" resumes/pauses the 07:30 `placement-digest` Hermes cron job. "alerts" shows the current settings. "help" lists commands.
- **Forgiving tools (for weak models):** `when` accepts the user's own words ("at 11pm", "tomorrow at 7am", "in 30 min", sloppy ISO);
  argument aliases are renamed (`time`→`when`, `text`→`message`, `phone`→`to`, …), unknown/empty arguments are dropped, "7"/"true" are
  coerced, and error messages say exactly what to send again.
- **Reply tidy (`transform_llm_output` in the plugin):** every WhatsApp reply has tables turned into bullets and headings, rules,
  "Here's what I found" preambles and "Want me to …?" endings removed; facts are never changed. A short reply-format rule is injected
  with every WhatsApp turn.
- Guards: identical request twice = one call; max 20 queued calls; max 6 calls to other numbers per day.
- **After editing SOUL.md or a skill, run `hermes sessions refresh-prompts`**: the WhatsApp chat is one long-lived session that replays its
  stored system prompt, so edits never reach it otherwise (this is why it kept saying "cannot call" until 13 Nov).
