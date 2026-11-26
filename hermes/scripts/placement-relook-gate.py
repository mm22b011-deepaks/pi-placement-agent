"""Pre-run gate for the placement-relook agent job (stdlib only).

Purpose: give Hermes situational awareness of EVERYTHING ever collected. The job re-reads the whole WhatsApp archive from
the first message, in batches, through the same extraction rules, and records facts the tracker is missing. Nothing
is deleted. Every upsert uses fill_only: true, so an old message can never overwrite a newer correction (extended
deadline, moved test, cancellation).

- It has its own cursor (data/.relook-state.json), separate from the live extract cursor. It stops for good once it
  reaches the point the live extraction has already covered (state "done"). Live messages are never its job.
- LLM budget: at most MAX_CALLS_PER_DAY LLM requests per IST day, counted from Hermes's own session stats
  (state.db `api_call_count` of today's placement-relook sessions, read-only), plus MAX_RUNS_PER_DAY runs. The
  OpenRouter free tier allows 1000 requests/day, so this keeps room for chats (~200-400) and live extraction (~300).
- The cursor advances only after Hermes has written a SUCCESS archive for that exact batch (same rule as the extract
  gate), so a failed or rate-limited run loses nothing.
- Restart from scratch: delete data/.relook-state.json (that only resets this job's position; it deletes no data).
"""
import json, os, re, subprocess, sys, time

E = os.environ.get
NODE = E("GATE_NODE", "/opt/node/bin/node")
ARCHIVE = E("GATE_ARCHIVE") or "/home/user/tasks/wa-placements/cli.mjs"
TRACKER = E("GATE_TRACKER") or "/home/user/tasks/placement-tracker/cli.mjs"
STATE = E("GATE_STATE") or "/home/user/tasks/placement-tracker/data/.relook-state.json"
JOBS = E("GATE_JOBS") or "/home/user/.hermes/cron/jobs.json"
OUTPUT = E("GATE_OUTPUT") or "/home/user/.hermes/cron/output"
JOB_NAME = "placement-relook"
MAX_SIGNAL = 40
MAX_RUNS_PER_DAY = int(E("RELOOK_MAX_RUNS", "50"))
MAX_CALLS_PER_DAY = int(E("RELOOK_MAX_CALLS", "150"))
STATE_DB = E("GATE_STATE_DB") or "/home/user/.hermes/state.db"


def calls_today():
    """LLM requests the relook job made since IST midnight (Hermes session stats; read-only)."""
    import sqlite3
    try:
        midnight = time.mktime(time.strptime(time.strftime("%Y-%m-%d", time.localtime()), "%Y-%m-%d"))
        db = sqlite3.connect(f"file:{STATE_DB}?mode=ro", uri=True, timeout=5)
        try:
            n = db.execute("SELECT COALESCE(SUM(api_call_count),0) FROM sessions WHERE title LIKE 'placement-relook%' AND started_at >= ?", (midnight,)).fetchone()[0]
        finally:
            db.close()
        return int(n or 0)
    except Exception:
        return MAX_CALLS_PER_DAY      # unknown → assume the budget is used (fail safe: no extra LLM load)
OFFER_TTL_S = 15 * 60
CHATTER = re.compile(r"^\s*(any updates?\??|\+1|ok(ay)?|thanks?( you)?|ty|same|yes|no|noted|👍+|🙏+|\?+)\s*[.!?]*\s*$", re.I)


def node(*args):
    out = subprocess.run([NODE, "--no-warnings", *args], capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL)
    if out.returncode:
        raise SystemExit(f"gate failed: {out.stderr.strip()[:200]}")
    return json.loads(out.stdout)


def runs_dir():
    if E("GATE_RUNS_DIR"):
        return E("GATE_RUNS_DIR")
    try:
        d = json.load(open(JOBS))
        jobs = d.get("jobs", d) if isinstance(d, dict) else d
        for j in jobs:
            if j.get("name") == JOB_NAME:
                return os.path.join(OUTPUT, j["id"])
    except Exception:
        pass
    return None


def batch_completed(through, since):
    """True when a Hermes SUCCESS archive for the batch ending at `through` was written after `since`."""
    d = runs_dir()
    try:
        names = sorted(os.listdir(d))[-15:] if d else []
    except OSError:
        return False
    for name in reversed(names):
        path = os.path.join(d, name)
        try:
            if os.path.getmtime(path) < since - 5:
                break
            doc = open(path, encoding="utf-8", errors="replace").read()
        except OSError:
            continue
        if f"RELOOK_THROUGH_SEQ={through} " not in doc or "(FAILED)" in doc.split("\n", 1)[0]:
            continue
        m = re.search(r"(?m)^\*\*Response Characters:\*\* \d+\n## Response\n\n(.*)", doc, re.S)
        answer = m.group(1).strip() if m else ""
        if answer and answer != "(No response generated)" and not answer.startswith("[CRON_FAILURE]"):
            return True
    return False


def save(st):
    tmp = STATE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(st, f)
    os.replace(tmp, STATE)


def quiet():
    print(json.dumps({"wakeAgent": False}))
    sys.exit(0)


try:
    st = json.load(open(STATE))
except Exception:
    st = {"cursor": 0, "started_at": time.time(), "runs": 0, "batches_done": 0}
now = time.time()
today = time.strftime("%Y-%m-%d", time.localtime(now))
if st.get("day") != today:
    st["day"], st["runs_today"] = today, 0

offer = st.get("offer") or {}
if offer and offer.get("cursor") == st["cursor"] and batch_completed(offer["through"], offer.get("at", 0)):
    st["cursor"], st["offer"] = offer["through"], None
    st["batches_done"] = st.get("batches_done", 0) + 1
    offer = {}
if st.get("done"):
    save(st); quiet()

live = node(TRACKER, "extract_cursor")["seq"]          # the live extraction covers everything after this
if st["cursor"] >= live:
    st["done"], st["finished_at"] = True, now
    save(st); quiet()
if offer and offer.get("cursor") == st["cursor"] and now - offer.get("at", 0) < OFFER_TTL_S:
    save(st); quiet()                                   # a run is still working on this batch
if st["runs_today"] >= MAX_RUNS_PER_DAY or calls_today() >= MAX_CALLS_PER_DAY - 10:
    save(st); quiet()                                   # daily LLM budget for the relook is used up

signal, last_seq = [], st["cursor"]
while len(signal) < MAX_SIGNAL and last_seq < live:
    page = node(ARCHIVE, "timeline", json.dumps({"after_seq": last_seq, "limit": 200}))
    if not page["messages"]:
        break
    for m in page["messages"]:
        if len(signal) >= MAX_SIGNAL or m["seq"] > live:
            break
        last_seq = m["seq"]
        text = (m.get("text") or "").strip()
        if CHATTER.match(text):
            continue
        if text or (m.get("has_media") and m.get("kind") in ("image", "document")):
            signal.append(m)
    if not page.get("possibly_more"):
        break

if not signal:
    st["cursor"] = last_seq if last_seq > st["cursor"] else live
    save(st); quiet()

st["offer"] = {"cursor": st["cursor"], "through": last_seq, "at": now}
st["runs_today"] += 1
st["runs"] = st.get("runs", 0) + 1
save(st)
print(f"RELOOK_THROUGH_SEQ={last_seq}  (progress: seq {st['cursor']} → {last_seq} of {live}; the cursor advances automatically when you finish)")
print(f"{len(signal)} OLD candidate messages (IST, oldest first). Their send time is the reference for 'today/tomorrow'.")
for m in signal:
    text = re.sub(r"\s+", " ", m.get("text") or "")[:700]
    media = f" [has {m['kind']}]" if m.get("has_media") else ""
    print(f"- {m['time_ist']} | {m['group_name']} | wa:{m['jid']}/{m['id']}{media}\n  {text}")
print(json.dumps({"wakeAgent": True}))
