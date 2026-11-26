#!/bin/bash
# No-agent cron (07:30 IST): back up the tracker (14 days kept), then today's schedule, soonest first.
d=/home/user/tasks/placement-tracker/data/backups
mkdir -p "$d" && chmod 700 "$d"
/opt/node/bin/node --no-warnings -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/home/user/tasks/placement-tracker/data/tracker.db');
db.exec(\"VACUUM INTO '$d/tracker-$(date +%Y%m%d).db'\"); db.close();" 2>/dev/null && chmod 600 "$d"/*.db
ls -1t "$d"/tracker-*.db 2>/dev/null | tail -n +15 | xargs -r rm -f
exec /opt/node/bin/node --no-warnings /home/user/tasks/placement-tracker/cli.mjs digest today
