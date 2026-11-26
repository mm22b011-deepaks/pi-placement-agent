#!/bin/bash
# No-agent cron (every 10 min): health of collector, portal sync, extraction and the placement cron jobs.
# Prints one line per new incident / recovery; empty = all fine.
cd /tmp && exec /usr/bin/python3 -I /home/user/tasks/bin/placement-watchdog.py --stdout
