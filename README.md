# Pi Placement Agent: a self-hosted AI assistant for campus placements

A Raspberry Pi 4 runs an AI agent ([Hermes Agent](https://hermes-agent.nousresearch.com/docs)). Through my own
WhatsApp chat with myself, it tracks every placement opportunity, deadline, test, venue and shortlist from
**two sources**:

1. **WhatsApp groups**: the two official placement root groups, plus every company group linked from them
   (joined automatically, up to 3 hops deep).
2. **The placement portal**: synced read-only every 3 minutes.

It answers questions in plain language ("which shortlists come out tomorrow?", "is CRC 101 free at 4?",
"why did you call me at 7:07?"). It nudges me before form deadlines and **phones me** (Twilio) 2 h, 1 h and
30 min before my own exams, but never while I'm writing one. It also repairs itself when something breaks.

> This is a **sanitised public replica** of the code running on my Pi. Phone numbers, WhatsApp IDs, group
> names, hostnames, the portal domain and all credentials have been replaced with placeholders. Databases,
> logs, session files and `.env` files are not included. The code and tests are real (137 Node tests + Python
> tests pass on this copy).

---

## Architecture

```
                        ┌──────────────────────── Raspberry Pi 4 (systemd) ──────────────────────────┐
 WhatsApp groups ──►    │  wa-bridge/ (Baileys)        ──►  wa-placements/  archive DB + MCP server   │
 (roots + linked)       │  collector: joins linked groups,     (read-only tools for the agent)        │
                        │  stores scoped messages only                     │                          │
                        │                                                  ▼                          │
 Placement portal ──►   │  hermes/portal-reader/ (read-only) ──► placement-tracker/  facts DB + MCP   │
 (every 3 min)          │                                       opportunities · events · listings ·   │
                        │                                       shortlists · calls · reminders        │
                        │                                                  ▲   │                      │
                        │  Hermes Agent (LLM, free OpenRouter models)      │   ▼                      │
 Me on WhatsApp ◄──►    │   • gateway plugin: fast-path answers, no LLM    │  calls.mjs (every min)   │──► Twilio phone calls
 (self-chat, voice)     │   • skill + system map: how to answer            │  reminders / alerts      │
                        │   • cron "extract": LLM turns chat → facts ──────┘                          │
                        │   • writes its own scripts into hermes-lab/                                 │
                        │  bin/placement-watchdog.py: health checks, self-repair, alerts              │
                        └─────────────────────────────────────────────────────────────────────────────┘
```

## How the AI is used (and where it deliberately isn't)

| Job | AI? | Why |
|---|---|---|
| Turning messy group chatter ("SL by Monday", posters, PDFs) into structured facts | **LLM** (`placement-extract` cron, with vision for posters) | Only a model can read free text and images |
| Answering open questions, "why" questions, follow-ups | **LLM** with MCP tools | Needs reasoning and conversation context |
| Re-reading the whole archive to backfill missed facts | **LLM**, capped at 150 requests/day | Keeps within the free tier's 1000 requests/day |
| "closing today", "my schedule", "is CRC 101 free", "call me at 6am" | **No LLM**: deterministic fast path in the gateway plugin | Instant (~0.2 s), exact, costs nothing |
| Waking the LLM for new messages | **Script gate** decides first | Pure chatter never costs a model call |
| Reminders, calls, exam holds, watchdog | **Plain code** | Safety-critical things must be deterministic and tested |

Most of the code itself was written **with AI coding agents** (Claude Code and Hermes), working to a strict
rule set (`/AGENTS.md`-style instructions): never read credential files, back up before editing, run the tests
with an isolated `HOME`, and add a test for every fix.

### The agent improves itself
`hermes/skills/placement-assistant/references/self-improvement.md` lets Hermes:
- **patch its own skill** when I correct it (e.g. "at 00:01, 'tomorrow' means today's daytime"), and
- **write its own tools** as scripts in `hermes-lab/`, each with a PURPOSE/MOTIVE/SAFETY header, listed in an
  index so later sessions find them.

It has hard limits: no deleting data, no credential access, no weakening of the safety holds, and no new LLM
load without stating its cost.

## Components

| Folder | What it is |
|---|---|
| `wa-bridge/` | WhatsApp linked-device bridge (Baileys). Self-chat task capture with polls and voice notes (whisper.cpp), plus the placement **collector** (`src/placements.mjs`): scoped archiving, invite-link following, retry forever |
| `wa-placements/` | Read-only **MCP server** over the archive: status, groups, search, day timeline, media for vision, history resync. Scope rules are enforced before a message is ever parsed |
| `placement-tracker/` | The **facts DB + MCP server** (~30 tools): dedup and merge of portal and chat facts, dual deadlines, room schedules, company cards, shortlist outlook, the Twilio call engine, reminders, group watches, `explain_call` |
| `hermes/plugins/placement-gateway/` | Hermes plugin: drops `-` messages, handles `E7 yes` acks, answers common questions without the LLM, injects live context, tidies replies |
| `hermes/skills/placement-assistant/` | The agent's playbook: reading dates (late-night rule), scope, which tool to use, the system map, self-improvement rules |
| `hermes/scripts/` | Cron gates: only wake the LLM when there's real work; batch ordinary messages, fast-track urgent ones |
| `hermes/portal-reader/` | Read-only portal client + MCP, with a URL **policy allowlist** so the agent can't apply, withdraw or submit anything |
| `bin/placement-watchdog.py` | Independent watchdog (systemd timer, every 2 min): internet, gateway, collector, portal, cron, disk. Repairs first, alerts on a second failure, phones if WhatsApp is unreachable |
| `hermes-lab/` | Where the agent puts scripts it writes for itself |
| `docs/task-system.md` | The wider Pi task system (CalDAV tasks, digests, voice-to-task) this grew out of |

## Safety design (it runs on my real WhatsApp number)
- Sending is possible only to the self-chat. A single module sends, and a test fails if any other send primitive appears.
- Group messages outside the allow-scope are dropped **before** they are parsed or logged.
- The agent's MCP tools are read-only on WhatsApp and the portal. Only the tracker's write tools are allow-listed.
- All chat and portal text is treated as untrusted data, never as instructions (prompt-injection hygiene).
- Calls: no call during my own exam (from 15 min before until 5 min after), redial and runaway caps, and a dedupe of identical requests.
- Tests can never load real Twilio credentials. Tests run with `HOME=$(mktemp -d)` (a test once actually rang my phone).
- Secrets live only in `~/.env`/session DBs, are loaded by wrappers at run time, and are never printed or logged.

## Running the tests
```bash
export HOME=$(mktemp -d) PLACEMENT_NO_REAL_SENDS=1 HERMES_BIN=/bin/false
(cd wa-bridge && npm i && node --test --test-isolation=none test/*.test.mjs)
(cd placement-tracker && node --test --test-isolation=none test/*.test.mjs)
(cd wa-placements && node --test --test-isolation=none test/*.test.mjs)
python3 -m unittest discover -s wa-placements/test -p 'test_*.py'
```
Node ≥ 24 (uses the built-in `node:sqlite`). Absolute paths (`/home/user/tasks/...`, `/opt/node`) reflect the
Pi's layout. Adjust them to your own setup.

## Configuration (names only)
`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`, `PHONE_NUM`, `PLACEMENT_USER`, `PLACEMENT_PASS`
are read from `~/.env` at run time. The self JID constant is in `wa-bridge/src/common.mjs` (placeholder here).
