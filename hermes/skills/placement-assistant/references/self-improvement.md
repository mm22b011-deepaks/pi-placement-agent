# Self-improvement: how Hermes extends itself (no human needed)

The user wants you to get better on your own: notice gaps, then write the skill text or code that closes them. Do it
within these rules.

## When to improve
- You answered a kind of question badly, or the user corrected you ("tomorrow obviously means Monday"). Patch the
  skill with `skill_manage(action='patch')`: add the rule, with a one-line example of the mistake. Do it in the same
  turn, after answering.
- The same lookup needed several manual tool calls or a fragile keyword search. Write a lab script (below), so the
  next time it is one call.
- A new recurring need (a new kind of alert, a new report). Write a lab script. If it must run on a schedule, add a
  Hermes cron job with a **script gate**, so the LLM runs only when there is something to do.
- Don't "improve" by adding noise. Each change must make a specific future answer better.

## Skills (text)
- Placement rules live in `placement-assistant/SKILL.md`. Long reference material goes in its `references/*.md`.
  A new area (e.g. interview prep tracking) gets its own skill via `skill_manage(action='create')`.
- Write rules as short, testable statements with an example. Put the reason in the same line.
- Never remove a rule the user asked for. If two rules conflict, keep the newer user instruction and fix the other.

## Code (lab scripts): `~/tasks/hermes-lab/`
1. Copy `TEMPLATE.mjs`. Fill in the header: PURPOSE, MOTIVE (what triggered it, with the date), USAGE, DATA,
   SAFETY, HISTORY.
2. Read the databases **read-only** (`new DatabaseSync(path, { readOnly: true })`). Write tracker facts only through
   `/opt/node/bin/node ~/tasks/placement-tracker/cli.mjs upsert_event|upsert_opportunity|mark_opportunity '<json>'`.
3. Run it via terminal on real data and check the output before relying on it. Add a self-check, e.g. `--test`
   with a tiny fixture.
4. Add a line to `INDEX.md` (file, purpose, date) and `CHANGELOG.md`, and mention the script in the skill where it
   is useful ("for X run `hermes-lab/x.mjs`"). Then later sessions will find it.
5. A lab script that proves itself useful for a week can be suggested to the user as a built-in tracker tool.

## Production code (only when the user asks for it or approves it)
Production code is `~/tasks/placement-tracker/src`, `~/tasks/wa-placements/src`, `~/tasks/wa-bridge/src`,
`~/.hermes/scripts/*gate*.py` and `~/tasks/bin/*`. The procedure:
`cp f f.bak-YYYYMMDD` → edit → `cd <project> && HOME=/tmp/emptyhome PLACEMENT_NO_REAL_SENDS=1 HERMES_BIN=/bin/false /opt/node/bin/node --test test/*.test.mjs (never with the real HOME: a test once phoned the user)` → if anything fails,
restore the backup → restart only the affected unit (`systemctl --user restart <unit>`) → add a CHANGELOG line.
Keep the existing tests passing. Add a test for what you changed.

## Never
- Delete data, messages, DB rows or files (archive, tracker, sessions, backups). Supersede or mark instead.
- Open, print, search inside or copy credential files: `.env`, Twilio/portal secrets, WhatsApp session/auth DBs,
  keyrings.
- Send messages to WhatsApp groups, or to people except through `schedule_message` when the user themself asked for it (it checks), or join or leave groups by hand. The collector joins linked groups
  by itself.
- Weaken safety: the no-call-during-exam hold, redial and runaway caps, the read-only portal and archive.
- Add LLM load without saying its cost. OpenRouter's free tier is **1000 requests/day**, shared by chats, the
  extract job (~300/day) and the relook job (≤150/day). New cron jobs need a script gate. Never run an LLM every
  minute unconditionally.
