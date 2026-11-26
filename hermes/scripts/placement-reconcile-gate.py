"""Pre-run script for the placement-reconcile agent job (2 PM and 10:30 PM): today's full chat (minus chatter) plus the
tracker's current view of today/tomorrow, so the agent can fix anything the incremental extraction missed."""
import json, re, subprocess

NODE = "/opt/node/bin/node"
CHATTER = re.compile(r"^\s*(any updates?\??|\+1|ok(ay)?|thanks?( you)?|ty|same|yes|no|noted|👍+|🙏+|\?+)\s*[.!?]*\s*$", re.I)


def node(*args, raw=False):
    out = subprocess.run([NODE, "--no-warnings", *args], capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL)
    if out.returncode:
        raise SystemExit(f"gate failed: {out.stderr.strip()[:200]}")
    return out.stdout if raw else json.loads(out.stdout)


msgs, offset = [], 0
while True:
    page = node("/home/user/tasks/wa-placements/cli.mjs", "timeline", json.dumps({"date": "today", "limit": 500, "offset": offset}))
    msgs += [m for m in page["messages"] if (m.get("text") or "").strip() and not CHATTER.match(m["text"])]
    if not page.get("next_offset"):
        break
    offset = page["next_offset"]
if not msgs:
    print(json.dumps({"wakeAgent": False}))
    raise SystemExit(0)
print("TRACKER VIEW NOW:\n" + node("/home/user/tasks/placement-tracker/cli.mjs", "context", raw=True))
print(f"TODAY'S GROUP MESSAGES ({len(msgs)}, by time then group):")
for m in msgs[-250:]:
    media = f" [has {m['kind']}: jid={m['jid']} id={m['id']}]" if m.get("has_media") else ""
    print(f"- {m['time_ist']} | {m['group_name']} | wa:{m['jid']}/{m['id']}{media}\n  {re.sub(r'\s+', ' ', m['text'])[:600]}")
print(json.dumps({"wakeAgent": True}))
