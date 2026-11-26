#!/usr/bin/env python3
"""Portal snapshot + every current company profile; private worker, no LLM or credentials output."""
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / 'placement-tracker/data'
NODE = '/opt/node/bin/node'
TRACKER = ROOT / 'placement-tracker/cli.mjs'


def profile_batches(snapshot, size=60):
    ids = sorted({str(c['profile_id']) for c in snapshot.get('companies', [])
                  if str(c.get('profile_id', '')).isdigit()})
    return [ids[i:i + size] for i in range(0, len(ids), size)]


def record(command, payload):
    result = subprocess.run([NODE, '--no-warnings', str(TRACKER), command],
                            input=json.dumps(payload), text=True, capture_output=True, timeout=60)
    if result.returncode:
        raise RuntimeError('Tracker update failed')
    return result.stdout.strip()


def run(service, save=record):
    snapshot = service.portal._redact(service.snapshot(max_company_pages=100))
    notices = save('portal-sync', snapshot)
    total = failed = 0
    for batch in profile_batches(snapshot):
        profiles = service.portal._redact(service.profiles(','.join(batch)))
        values = profiles.get('profiles', {})
        failed += sum(1 for pid in batch if not values.get(pid) or values[pid].get('error'))
        total += len(batch)
        save('profiles-record', profiles)
    return notices, total, failed


def status(value):
    DATA.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = DATA / '.minute-sync-status.tmp'
    temporary.write_text(json.dumps(value) + '\n')
    os.chmod(temporary, 0o600)
    temporary.replace(DATA / 'minute-sync-status.json')


def main():
    os.umask(0o077)
    DATA.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (DATA / '.portal-minute-sync.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0  # Never overlap or interrupt the previous sync.
        started = time.time()
        status({'state': 'running', 'started_at': started, 'interval_s': 180})
        sys.path.insert(0, str(Path.home() / '.hermes/placement'))
        portal = None
        try:
            from placement_reader.client import Portal
            from placement_reader.policy import Policy, DEFAULT_POLICY
            from placement_reader.service import Service
            from placement_reader.store import Store
            portal = Portal(Policy(DEFAULT_POLICY), Store())
            notices, count, failed = run(Service(portal))
            status({'state': 'partial' if failed else 'ok', 'started_at': started,
                    'completed_at': time.time(), 'duration_s': round(time.time() - started, 2),
                    'interval_s': 180, 'profiles_attempted': count, 'profiles_failed': failed})
            if notices:
                print(notices)
            if failed:
                print('Portal profile refresh incomplete; check minute-sync-status.json.', file=sys.stderr)
            return int(bool(failed))
        except Exception:
            # Never echo exception strings, HTTP bodies, environments or tracebacks.
            status({'state': 'failed', 'started_at': started, 'failed_at': time.time(), 'interval_s': 180})
            print('Portal sync failed; check authentication or connectivity privately.', file=sys.stderr)
            return 1
        finally:
            if portal:
                portal.close()


if __name__ == '__main__':
    raise SystemExit(main())
