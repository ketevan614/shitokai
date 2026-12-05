#!/bin/bash
# Starts the collector's Chrome: a normal visible Chrome with its own profile folder and the
# local control port, so scraper/collect.py can open tabs in it.
#
# First time: log in to myauto.ge in this window and pass any site check by hand. The login is
# kept in the profile folder, so later starts are already signed in.
#
# The control port listens on localhost only. Never forward or expose it: whoever reaches it
# controls this browser.
PORT=9222
PROFILE="${AUTOBROKER_CHROME_PROFILE:-$HOME/.autobroker-chrome}"

if curl -s -m 3 "http://127.0.0.1:$PORT/json/version" >/dev/null; then
  echo "collector Chrome already running on port $PORT"
  exit 0
fi

export DISPLAY="${DISPLAY:-:0}"
export XAUTHORITY="${XAUTHORITY:-$HOME/.Xauthority}"
nohup google-chrome --user-data-dir="$PROFILE" --remote-debugging-port="$PORT" --no-first-run \
  "https://www.myauto.ge/ka/" >/dev/null 2>&1 &

for _ in $(seq 1 20); do
  sleep 1
  if curl -s -m 2 "http://127.0.0.1:$PORT/json/version" >/dev/null; then
    echo "collector Chrome started (profile: $PROFILE)"
    exit 0
  fi
done
echo "Chrome did not open its control port" >&2
exit 1
