#!/bin/bash
# Runs under the existing Hermes portal-watch job, scheduled every three minutes.
set -euo pipefail
exec /home/user/.hermes/placement/.venv/bin/python /home/user/tasks/bin/placement-minute-sync.py
