#!/bin/bash
# No-agent cron (every 3 min): portal applied list / companies / my tests -> tracker.
# Prints only shortlist/test changes. Portal failures stay quiet until 3 in a row (then one line).
set -uo pipefail
state=/home/user/tasks/placement-tracker/data/.portal-failures
mkdir -p "$(dirname "$state")"
if snap=$(cd /tmp && /home/user/.hermes/placement/placement snapshot 2>/dev/null); then
  rm -f "$state"
  printf '%s' "$snap" | /opt/node/bin/node --no-warnings /home/user/tasks/placement-tracker/cli.mjs portal-sync
  # Profile popups (CTC, location, eligibility, bond): new listings first, then a rolling 24 h refresh. Silent.
  ids=$(/opt/node/bin/node --no-warnings /home/user/tasks/placement-tracker/cli.mjs profiles-missing 25 2>/dev/null)
  if [[ -n "$ids" ]]; then
    (cd /tmp && /home/user/.hermes/placement/placement profiles "$ids" 2>/dev/null) \
      | /opt/node/bin/node --no-warnings /home/user/tasks/placement-tracker/cli.mjs profiles-record >/dev/null 2>&1 || true
  fi
else
  n=$(( $(cat "$state" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$state"
  [[ $n -eq 3 ]] && echo "⚠️ Portal check failing (3 tries); shortlist alerts paused until it recovers."
  exit 0
fi
