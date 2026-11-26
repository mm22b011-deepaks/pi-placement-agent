#!/bin/bash
# ExecCondition for wa-collector.service (user unit): run the collector only when the system unit isn't running it
# and the session hasn't been logged out. Exit 0 = start, 1 = skip quietly.
systemctl is-active --quiet wa-bridge.service && exit 1
marker=/home/user/tasks/.wa-control/relink-needed
[[ -e $marker && ! /var/lib/wa-bridge/auth.db -nt $marker ]] && exit 1
exit 0
