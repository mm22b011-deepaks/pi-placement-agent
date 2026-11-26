#!/bin/bash
# No-agent cron (every 5 min): due external-form nudges + 60/15-min test/interview reminders. Empty output = silent.
exec /opt/node/bin/node --no-warnings /home/user/tasks/placement-tracker/cli.mjs reminders
