"""Pre-run gate for the placement-extract agent job (stdlib only).

Reads archive messages after the tracker cursor. Only pure chatter ("ok", "+1", "any updates?") is skipped; every other
message goes to the agent (reliability over LLM cost). If a batch is all chatter the cursor advances here and the agent
is not woken. Otherwise the agent records the facts and finishes; the gate then advances the cursor to THROUGH_SEQ on its
next run, but only after Hermes has written a SUCCESS run archive for that exact batch. Hermes writes one only when
the agent completed: API errors and rate limits produce a "(FAILED)" archive with no response. Until then, the same
messages are offered again, so a failed or rate-limited run loses nothing. The agent no longer spends an LLM call on
extract_cursor. If it still calls it, nothing breaks.

Batching (fewer LLM runs, same messages): the agent is woken once the oldest waiting message is BATCH_S old, so a burst
of replies is read as one batch with its context. A message that looks time-critical (URGENT) wakes it on the next minute, as does a full batch (MAX_SIGNAL).
Group "call me when ..." watches don't go through the LLM at all (placement-tracker calls.mjs), so batching never delays them.

Runs every minute. Each run reports to the tracker that it looked (and how many messages are waiting), which is what
the "data live / not read yet" line in answers is based on. While an agent run is still working on a batch (cursor
not yet moved, offer younger than OFFER_TTL_S) the same batch is not handed to a second agent.
"""
import json, os, re, subprocess, sys, time

E = os.environ.get
NODE = E("GATE_NODE", "/opt/node/bin/node")
ARCHIVE = E("GATE_ARCHIVE") or "/home/user/tasks/wa-placements/cli.mjs"
TRACKER = E("GATE_TRACKER") or "/home/user/tasks/placement-tracker/cli.mjs"
RUNS_DIR = E("GATE_RUNS_DIR") or "/home/user/.hermes/cron/output/0cc3ac5434a7"      # Hermes run archives of the placement-extract job
MAX_SIGNAL = 30
MAX_AGE_S = 7 * 86400
BATCH_S = 4 * 60            # message times are minute-precision, so ordinary messages wait about 4-5 min
OFFER = E("GATE_OFFER") or "/home/user/tasks/placement-tracker/data/.extract-offer.json"
OFFER_TTL_S = 6 * 60
URGENT = re.compile(r"postpon|prepon|resched|cancel|venue|\broom\b|\bhall\b|\bcrc\s*\d|in \d+\s*(min|hour|hr)|immediately|"
                    r"right now|\bnow\b|starting|has started|\bjoin\b|report (at|by)|\btoday\b|\btonight\b|\bshortlist", re.I)
CHATTER = re.compile(r"^\s*(any updates?\??|\+1|ok(ay)?|thanks?( you)?|ty|same|yes|no|noted|👍+|🙏+|\?+)\s*[.!?]*\s*$", re.I)


def node(*args):
    out = subprocess.run([NODE, "--no-warnings", *args], capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL)
    if out.returncode:
        raise SystemExit(f"gate failed: {out.stderr.strip()[:200]}")
    return json.loads(out.stdout)


def batch_completed(through, since):
    """True when a Hermes SUCCESS archive for the batch ending at `through` was written after `since`."""
    try:
        names = sorted(os.listdir(RUNS_DIR))[-15:]
    except OSError:
        return False
    for name in reversed(names):
        path = os.path.join(RUNS_DIR, name)
        try:
            if os.path.getmtime(path) < since - 5:
                break
            doc = open(path, encoding="utf-8", errors="replace").read()
        except OSError:
            continue
        head = doc.split("\n", 1)[0]
        if f"THROUGH_SEQ={through} " not in doc or "(FAILED)" in head:
            continue
        m = re.search(r"(?m)^\*\*Response Characters:\*\* \d+\n## Response\n\n(.*)", doc, re.S)
        if not m:
            continue
        answer = m.group(1).strip()
        if answer and answer != "(No response generated)" and not answer.startswith("[CRON_FAILURE]"):
            return True
    return False


try:
    offer = json.load(open(OFFER))
except Exception:
    offer = {}
cursor = node(TRACKER, "extract_cursor")["seq"]
if offer.get("cursor") == cursor and offer.get("through", cursor) > cursor and batch_completed(offer["through"], offer.get("at", 0)):
    node(TRACKER, "extract_cursor", json.dumps({"set_seq": offer["through"]}))
    cursor, offer = offer["through"], {}

signal, last_seq, now = [], cursor, time.time()
while len(signal) < MAX_SIGNAL:
    page = node(ARCHIVE, "timeline", json.dumps({"after_seq": last_seq, "limit": 200}))
    for m in page["messages"]:
        if len(signal) >= MAX_SIGNAL:
            break
        last_seq = m["seq"]
        text = (m.get("text") or "").strip()
        ts = time.mktime(time.strptime(m["time_ist"][:16], "%Y-%m-%d %H:%M")) if m.get("time_ist") else now
        if now - ts > MAX_AGE_S + 86400 or CHATTER.match(text):
            continue
        if text or (m.get("has_media") and m.get("kind") in ("image", "document")):
            m["_ts"] = ts
            signal.append(m)
    if not page.get("possibly_more"):
        break

if not signal:
    node(TRACKER, "extract_cursor", json.dumps({"set_seq": last_seq} if last_seq != cursor else {"pending": 0}))
    print(json.dumps({"wakeAgent": False}))
    sys.exit(0)

node(TRACKER, "extract_cursor", json.dumps({"pending": len(signal)}))
if offer.get("cursor") == cursor and now - offer.get("at", 0) < OFFER_TTL_S:
    print(json.dumps({"wakeAgent": False}))          # an agent run is already on this batch
    sys.exit(0)
ready = (len(signal) >= MAX_SIGNAL or now - min(m["_ts"] for m in signal) >= BATCH_S
         or any(URGENT.search(m.get("text") or "") for m in signal))
if not ready:
    print(json.dumps({"wakeAgent": False}))          # let the burst finish; read it as one batch
    sys.exit(0)
with open(OFFER, "w") as f:
    json.dump({"cursor": cursor, "through": last_seq, "at": now}, f)

print(f"THROUGH_SEQ={last_seq}  (the cursor advances automatically when you finish; do not call extract_cursor)")
print(f"{len(signal)} candidate messages (IST, oldest-ingested first). Message time is the reference for 'today/tomorrow'.")
for m in signal:
    text = re.sub(r"\s+", " ", m.get("text") or "")[:700]
    media = f" [has {m['kind']}: get_placement_media jid={m['jid']} id={m['id']}]" if m.get("has_media") else ""
    print(f"- {m['time_ist']} | {m['group_name']} | wa:{m['jid']}/{m['id']}{media}\n  {text}")
print(json.dumps({"wakeAgent": True}))
