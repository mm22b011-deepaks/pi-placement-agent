#!/usr/bin/env python3
"""Independent health watchdog for the placement assistant (systemd user timer `placement-watchdog.timer`, every 2 min).

Runs outside Hermes so it still reports when the Hermes gateway or its cron scheduler is down. A failing check first repairs itself (restart the gateway / collector, re-enable a timer, resume a cron job); it must
fail on two consecutive runs before it alerts (restarts don't page you); each incident alerts once and once more on recovery.
Delivery: `hermes send -t whatsapp` (self-chat home channel); if that fails, the wa-bridge send socket with a leading
"-" so Hermes ignores the message instead of replying to it. --dry-run prints alerts and state instead of sending;
--stdout prints only alert lines (for a Hermes no-agent cron job, which delivers stdout).
"""
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path

NODE = "/opt/node/bin/node"
HOME = Path("/home/user")
TRACKER_DB = HOME / "tasks/placement-tracker/data/tracker.db"
STATE = HOME / "tasks/placement-tracker/data/watchdog.json"
JOBS = HOME / ".hermes/cron/jobs.json"
GATEWAY_STATE = HOME / ".hermes/gateway_state.json"
SEND_SOCK = HOME / "tasks/.wa-control/send.sock"
COMMON = HOME / "tasks/wa-bridge/src/common.mjs"
NOW = time.time()


def run(cmd, timeout=60):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL)


def node_json(*args):
    out = run([NODE, "--no-warnings", *args])
    if out.returncode:
        raise RuntimeError(out.stderr.strip()[:200] or "failed")
    return json.loads(out.stdout)


def tracker_kv(key):
    import sqlite3
    try:
        con = sqlite3.connect(f"file:{TRACKER_DB}?mode=ro", uri=True, timeout=5)
        row = con.execute("SELECT value FROM kv WHERE key=?", (key,)).fetchone()
        return json.loads(row[0]) if row else None
    except Exception:
        return None


PLACEMENTS_DB = HOME / "tasks/wa-placements/data/placements.db"


def _placements_db():
    import sqlite3
    return sqlite3.connect(f"file:{PLACEMENTS_DB}?mode=ro", uri=True, timeout=5)


def placements_status():
    try:
        con = _placements_db()
        return {k: json.loads(v) for k, v in con.execute("SELECT key,value FROM status WHERE key IN ('invite_sweep','roots_resolved_at')")}
    except Exception:
        return {}


def unjoined_recent_links():
    """Labels for root links from the last 7 days (older than 2 h) that we are not a member of."""
    try:
        con = _placements_db()
        rows = con.execute("""SELECT i.state, i.target_name, m.text, g.name FROM invites i
            JOIN groups g ON g.jid=i.source_jid AND g.root_name IS NOT NULL
            JOIN messages m ON m.jid=i.source_jid AND m.id=i.source_message_id
            WHERE i.state != 'joined' AND m.timestamp BETWEEN ? AND ?""", (NOW - 7 * 86400, NOW - 2 * 3600)).fetchall()
        # Links you sent in your own chat have no stored message; flag them after 3 failed attempts.
        rows += [(st, target, "link you sent", "self-chat") for st, target in con.execute(
            "SELECT state, target_name FROM invites WHERE state != 'joined' AND source_message_id LIKE 'self:%' AND attempts >= 3")]
    except Exception:
        return []
    out = []
    for st, target, text, root in rows:
        label = target or next((re.sub(r"[*_~]", "", l).strip()[:50] for l in text.splitlines()
                                if l.strip() and "chat.whatsapp.com" not in l and "announced on the portal" not in l.lower()), "?")
        out.append(f"{label} ({st}, {root.split(' Placements')[0]})")
    return out


PORTAL_URL = "https://placement.example.edu/studentlogin"   # public login page: no credentials are sent


def portal_http():
    """HTTP status of the portal's public login page, or None when it does not answer (2 tries)."""
    import urllib.request, urllib.error
    for _ in range(2):
        try:
            req = urllib.request.Request(PORTAL_URL, headers={"User-Agent": "Mozilla/5.0 (placement-watchdog)"})
            with urllib.request.urlopen(req, timeout=20) as r:
                return r.status
        except urllib.error.HTTPError as e:
            if e.code < 500:
                return e.code
            code = e.code
        except Exception:
            code = None
        time.sleep(3)
    return code


def ist(ts):
    return time.strftime("%H:%M", time.localtime(ts))


def user_active(unit):
    return run(["systemctl", "--user", "is-active", unit]).stdout.strip() == "active"


def heal(key, cmd, state, every=600):
    """Run a repair command at most once per `every` seconds; returns True if it ran."""
    h = state.setdefault("_heal", {})
    if NOW - h.get(key, 0) < every or "--dry-run" in sys.argv:
        return False
    h[key] = NOW
    try:
        run(cmd, timeout=90)
    except Exception:
        pass
    return True


def checks(state):
    """Yield (id, ok, message-if-failing). Each failing check first tries to repair itself; the alert goes out only if it
    is still failing on the next run."""
    # 0. Internet. After a reboot the campus network needs a netaccess login (the cron line only runs every 30 min).
    try:
        socket.create_connection(("web.whatsapp.com", 443), timeout=8).close()
        online = True
    except Exception:
        online = False
    if not online and (HOME / "netaccess.py").exists():
        heal("netaccess", ["/bin/sh", "-c", "/usr/bin/python3 /home/user/netaccess.py >> /home/user/netaccess.log 2>&1"], state, 180)
    yield "internet", online, "Pi has no internet (netaccess login failing?) — nothing can sync."

    # 1. Hermes gateway + its WhatsApp connection (answers and cron depend on it). systemd restarts a crashed gateway;
    #    a hung one (running but WhatsApp not connected, or scheduler not ticking) is restarted here.
    active = user_active("hermes-gateway.service")
    try:
        wa = json.loads(GATEWAY_STATE.read_text())["platforms"]["whatsapp"]["state"]
    except Exception:
        wa = "unknown"
    ok = active and wa == "connected"
    if not ok and state.get("gateway", {}).get("fails", 0) >= 2:
        heal("gateway", ["systemctl", "--user", "restart", "hermes-gateway.service"], state)
    yield "gateway", ok, f"Hermes gateway {'running' if active else 'DOWN'}, WhatsApp {wa} — no replies. Restarting it automatically; if this repeats: journalctl --user -u hermes-gateway -n 40"

    try:
        tick = float((HOME / ".hermes/cron/ticker_heartbeat").read_text().split()[0])
    except Exception:
        tick = 0
    ok = NOW - tick < 300
    if not ok and active and state.get("ticker", {}).get("fails", 0) >= 2:
        heal("gateway", ["systemctl", "--user", "restart", "hermes-gateway.service"], state)
    yield "ticker", ok, f"Hermes scheduler has not ticked for {int((NOW - tick) / 60) if tick else '?'} min — portal/chat checks are not running. Restarting the gateway automatically."

    # 2. WhatsApp group collector (system wa-bridge.service, or the user-level wa-collector.service stand-in).
    try:
        status = node_json(str(HOME / "tasks/wa-placements/cli.mjs"), "status")
        healthy = bool(status["collector"]["healthy"])
    except Exception:
        healthy = False
    if not healthy:
        if not user_active("wa-collector.timer"):
            heal("collector-timer", ["systemctl", "--user", "enable", "--now", "wa-collector.timer"], state, 120)
        sys_up = run(["systemctl", "is-active", "wa-bridge.service"]).stdout.strip() == "active"
        if not sys_up:
            # start if stopped; if it has been running but disconnected for 10+ min, restart it
            heal("collector", ["systemctl", "--user", "restart" if state.get("collector", {}).get("fails", 0) >= 5 else "start", "wa-collector.service"], state, 120)
    relink = (HOME / "tasks/.wa-control/relink-needed").exists()
    yield "collector", healthy, ("WhatsApp group collector was LOGGED OUT — group messages are not being saved until you re-link (see ~/tasks/task-system.md, Re-linking)." if relink and not healthy
        else "WhatsApp group collector offline — new group messages aren't being saved. It keeps retrying by itself; details: journalctl --user -u wa-collector -n 30")

    # 2a. Hourly invite sweep: every link posted in the two root groups is re-"clicked" until we are in that group.
    #     The collector runs it once an hour; if it is overdue the watchdog runs one itself.
    if healthy:
        pst = placements_status()
        sweep = pst.get("invite_sweep") or {}
        connected_at = (pst.get("roots_resolved_at") or 0) / 1000
        swept_at = (sweep.get("swept_at") or 0) / 1000
        fresh = NOW - swept_at < 75 * 60 or NOW - connected_at < 75 * 60  # first sweep is due 1 h after (re)connect
        if not fresh:
            heal("invite-sweep", [NODE, "--no-warnings", str(HOME / "tasks/wa-placements/cli.mjs"), "sweep"], state, 1800)
        yield "invite-sweep", fresh, (f"Hourly group-link sweep has not run for {int((NOW - swept_at) / 60) if swept_at else '?'} min — new placement groups may not be joined. "
            "Running one now; details: journalctl --user -u wa-collector | grep -i sweep")

        # 2a'. A link posted in a root in the last 7 days that is still not joined 2 h later (approval, full group, revoked...).
        stuck = unjoined_recent_links()
        yield "invites", not stuck, (f"{len(stuck)} recent placement group link(s) still not joined after 2 h: " + "; ".join(stuck[:6])
            + ". Retried hourly; open the link on your phone if it needs admin approval. List: ~/tasks/wa-placements/wa-placements invites")

    # 2b. WhatsApp bridge process (continuous Node.js bridge.js process for auto-join)
    try:
        bridge_pid = None
        for line in run(["ps", "aux"]).stdout.splitlines():
            if "bridge.js" in line and "grep" not in line:
                parts = line.split()
                if len(parts) > 1:
                    bridge_pid = int(parts[1])
                    break
        bridge_alive = bridge_pid is not None
    except Exception:
        bridge_alive = False
    if not bridge_alive and state.get("bridge", {}).get("fails", 0) >= 2:
        # bridge.js belongs to the gateway (it holds the WhatsApp session); a second copy started outside it would fight
        # over the same session and port, so restart the gateway instead. Shares the "gateway" heal slot (one restart/10 min).
        heal("gateway", ["systemctl", "--user", "restart", "hermes-gateway.service"], state)
    yield "bridge", bridge_alive, "Hermes WhatsApp bridge process is not running — no replies. Restarting the Hermes gateway automatically; if this repeats: journalctl --user -u hermes-gateway -n 40"

    # 3. Is the placement portal website itself up? (public login page, no login.) This separates "the portal is down"
    #    (nothing we can do; the user asked to be told on WhatsApp and CALLED when it is back - see main()) from "the
    #    portal is up but our sync/login is broken".
    code = portal_http()
    site_up = code is not None and code < 500
    state["_portal_http"] = code
    yield "portal-site", site_up, (f"Placement portal is DOWN (placement.example.edu answers HTTP {code})" if code else
        "Placement portal is DOWN (placement.example.edu is not answering)") + \
        f" since about {ist(state.get('portal-site', {}).get('since') or NOW - 120)}. Shortlists, deadlines and the schedule can't refresh until it's back. I'll call you and message you here when it's back."

    # 3b. Portal sync freshness (cron every 3 min).
    last = tracker_kv("portal_sync_at")
    age = (NOW - last) / 60 if last else None
    why = " The portal website itself is down (see above)." if not site_up else " The portal website is up, so the login/sync is failing: hermes cron runs placement-portal-watch"
    yield "portal", age is not None and age < 20, (f"Portal not synced for {int(age)} min — shortlist/deadline/schedule data stale." if age else "Portal has never synced.") + why

    # 4. Extraction: the every-minute gate must be looking, and messages must not wait on the agent for long.
    checked = tracker_kv("extract_checked_at") or tracker_kv("extract_last_run_at")
    pending = tracker_kv("extract_pending") or {}
    looking = checked is not None and NOW - checked < 10 * 60
    stuck = bool(pending.get("n")) and NOW - pending.get("since", NOW) > 20 * 60
    yield "extract", looking and not stuck, (f"{pending.get('n')} group messages have waited {int((NOW - pending.get('since', NOW)) / 60)} min for the LLM (rate limit or model down?) — answers may miss WhatsApp-only info."
        if looking else "The every-minute group-chat check has stopped — new WhatsApp info is not reaching the tracker.")

    # 5. Cron jobs firing and succeeding. Jobs you paused yourself (reminders, digest) are not reported.
    try:
        data = json.loads(JOBS.read_text())
        jobs = {j["name"]: j for j in (data["jobs"] if isinstance(data, dict) else data)}
    except Exception:
        jobs = {}
    limits = {"placement-portal-watch": 15, "placement-extract": 10,
              "placement-reconcile": 26 * 60, "placement-reconcile-night": 26 * 60}
    for name, minutes in limits.items():
        j = jobs.get(name)
        if not j:
            yield f"cron:{name}", False, f"Cron job {name} is missing."
            continue
        last_run = j.get("last_run_at") or j.get("created_at")  # never ran yet: measure from creation
        try:
            from datetime import datetime
            ts = datetime.fromisoformat(last_run).timestamp() if last_run else None
        except Exception:
            ts = None
        fresh = ts is not None and NOW - ts < minutes * 60
        failing = int(j.get("failure_streak") or 0) >= 3
        enabled = j.get("enabled", True) and not j.get("paused_at")
        if not enabled:
            heal(f"resume:{name}", ["/home/user/.local/bin/hermes", "cron", "resume", j.get("id", name)], state, 600)
        msg = f"Cron {name}: " + ("paused (resuming it)" if not enabled else f"failing ({j.get('failure_streak')}×): {str(j.get('last_error') or '')[:90]}" if failing else "not running on schedule")
        yield f"cron:{name}", enabled and fresh and not failing, msg

    # 6. The every-minute timers outside Hermes (exam calls/reminders, collector supervisor).
    for unit in ("placement-calls.timer", "wa-collector.timer"):
        up = user_active(unit)
        if not up:
            heal(unit, ["systemctl", "--user", "enable", "--now", unit], state, 120)
        yield f"timer:{unit}", up, f"{unit} was not running (exam calls / collector supervision) — re-enabling it."

    # 7. Disk space (SQLite + media need room).
    free_gb = shutil.disk_usage("/").free / 1e9
    yield "disk", free_gb > 1.0, f"Disk almost full ({free_gb:.1f} GB free)."


def send(text, dry):
    if dry or "--stdout" in sys.argv:  # --stdout: a Hermes no-agent cron job delivers what we print
        print(text)
        return True
    out = run(["/home/user/.local/bin/hermes", "send", "-q", "-t", "whatsapp", text], timeout=60)
    if out.returncode == 0:
        return True
    # Fallback that does not depend on Hermes: the wa-bridge send socket, to the linked account's own number.
    try:
        number = "+" + re.search(r"SELF_PN = '(\d+)@s\.whatsapp\.net'", COMMON.read_text()).group(1)
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(40)
        s.connect(str(SEND_SOCK))
        s.sendall((json.dumps({"number": number, "message": "-" + text}) + "\n").encode())
        reply = s.recv(4096).decode()
        s.close()
        return json.loads(reply).get("ok", False)
    except Exception:
        return False


RECOVER_AFTER = {"portal-site": 2}        # consecutive good runs (2 min apart) before an incident counts as over
CALL_ON_RECOVERY = {"portal-site"}        # the user asked (24 Nov 2026): "call me when the portal is back"


def on_recovery(cid, s, state, dry):
    """Portal back up: start a portal sync now, message the user and phone them (at most one call per hour)."""
    if cid != "portal-site":
        return
    since = s.get("since") or NOW
    down = f"down {ist(since)}–{ist(NOW)}, {int((NOW - since) / 60)} min"
    if dry:
        print(f"[dry-run] would sync the portal, message and call: portal back ({down})")
        return
    try:
        jobs = json.loads(JOBS.read_text())
        jid = next(j["id"] for j in (jobs["jobs"] if isinstance(jobs, dict) else jobs) if j["name"] == "placement-portal-watch")
        run(["/home/user/.local/bin/hermes", "cron", "run", jid], timeout=60)
    except Exception:
        pass
    send(f"✅ The placement portal is back up ({down}). A portal sync is running now; ask me what changed in a few minutes.", dry)
    if NOW - state.get("_portal_call_at", 0) > 3600:
        state["_portal_call_at"] = NOW
        try:
            run([NODE, "--no-warnings", str(HOME / "tasks/placement-tracker/cli.mjs"), "call-me",
                 "--origin", f"watchdog: the placement portal came back up after being down ({down}); you asked to be called when it is back",
                 "+1m", "The placement portal is back up. Check it for new shortlists and deadlines."])
        except Exception:
            pass


def main():
    dry = "--dry-run" in sys.argv
    try:
        state = json.loads(STATE.read_text())
    except Exception:
        state = {}
    alerts, recovered, new_ids = [], [], []
    for cid, ok, msg in checks(state):
        s = state.get(cid, {"fails": 0, "alerted": False})
        if ok:
            if s.get("alerted") and s.get("ups", 0) + 1 < RECOVER_AFTER.get(cid, 1):
                s["ups"] = s.get("ups", 0) + 1          # flaky site: wait for another good run before saying it's back
                state[cid] = s
                continue
            if s.get("alerted"):
                recovered.append(cid.replace("cron:", ""))
                if cid in CALL_ON_RECOVERY:
                    on_recovery(cid, s, state, dry)
            s = {"fails": 0, "alerted": False}
        else:
            s["fails"] = s.get("fails", 0) + 1
            s.pop("ups", None)
            if s["fails"] >= 2 and not s.get("alerted"):
                alerts.append(msg)
                new_ids.append(cid)
                s["alerted"] = True
                s["since"] = s.get("since") or NOW
        state[cid] = s
    lines = [f"⚠️ {m}" for m in alerts] + ([f"✅ Recovered: {', '.join(recovered)}"] if recovered else [])
    if lines and not send("\n".join(lines), dry):
        for cid in new_ids:  # delivery failed: alert again next run
            state[cid]["alerted"] = False
        # WhatsApp itself is unreachable (gateway and collector both down). After 10 min of that, phone instead - once per 6 h.
        state.setdefault("_undelivered_since", NOW)
        if NOW - state["_undelivered_since"] > 600 and NOW - state.get("_called_at", 0) > 6 * 3600 and not dry:
            state["_called_at"] = NOW
            try:
                run([NODE, "--no-warnings", str(HOME / "tasks/placement-tracker/cli.mjs"), "call-me", "+1m",
                     "Placement assistant on the Pi is down and WhatsApp alerts cannot be delivered. Please check the Raspberry Pi."])
            except Exception:
                pass
    else:
        state.pop("_undelivered_since", None)
    if dry:
        print(json.dumps({k: v for k, v in state.items()}, indent=1))
        return
    STATE.parent.mkdir(parents=True, exist_ok=True)
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state))
    os.replace(tmp, STATE)


if __name__ == "__main__":
    main()
