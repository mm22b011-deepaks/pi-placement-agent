# hermes-lab — code Hermes writes for itself

Hermes (the WhatsApp assistant) may create scripts here to answer new kinds of questions or to automate things,
without waiting for a human to write them. Rules: `~/.hermes/skills/productivity/placement-assistant/references/self-improvement.md`.

- One script per file, `kebab-name.mjs` (Node 24, run with `/opt/node/bin/node --no-warnings <file> [json-args]`).
- Every file starts with the header in `TEMPLATE.mjs` (PURPOSE / MOTIVE / USAGE / DATA / SAFETY / HISTORY).
- `INDEX.md` lists every script with a one-line purpose, so later sessions know they exist. Keep it current.
- `CHANGELOG.md`: one line per change (date, file, what, why).
