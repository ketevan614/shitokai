#!/bin/bash
# Adds the daily collection to this user's crontab (once a day at 10:00). Safe to run again.
JOB="$(cd "$(dirname "$0")" && pwd)/daily.sh"
LINE="0 10 * * * $JOB"
if crontab -l 2>/dev/null | grep -qF "$JOB"; then
  echo "already installed:"; crontab -l | grep -F "$JOB"; exit 0
fi
{ crontab -l 2>/dev/null; echo "# AutoBroker: daily knowledge-base refresh"; echo "$LINE"; } | crontab -
echo "installed: $LINE"
