#!/bin/bash
# Daily knowledge-base refresh, run by cron. Plain scripts only; no AI is started.
# Steps: make sure the database and the collector Chrome are up, collect myauto.ge and
# myparts.ge through that Chrome, load the snapshots. Output goes to data/logs/.
REPO="$(cd "$(dirname "$0")/../../.." && pwd)"
cd "$REPO/apps/scraper" || exit 1
mkdir -p "$REPO/data/logs"
LOG="$REPO/data/logs/collect-$(date +%F).log"
{
  echo "=== $(date -Is) daily collect start"
  docker start autobroker-postgres >/dev/null 2>&1 || echo "could not start the database container"
  sleep 3
  bin/start-chrome.sh && sleep 10
  .venv/bin/python -m scraper.collect all "$@"   # extra options are passed through, e.g. --max-requests 4 --no-load
  echo "=== $(date -Is) daily collect finished, exit code $?"
} >>"$LOG" 2>&1
