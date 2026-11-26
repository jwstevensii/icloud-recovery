#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
port="${PORT:-3000}"
pid=$(lsof -nP -t -iTCP:"$port" -sTCP:LISTEN | sort -u)
if [ -z "$pid" ] || ! lsof -a -p "$pid" -d cwd -Fn | grep -Fxq "n$(pwd -P)" || ! lsof -a -p "$pid" -d cwd -Fc | grep -Eq '^c(node|next-server.*)$'; then
  echo "Start the recovery server in this workspace before attaching." >&2
  exit 1
fi

inspector_pid() {
  lsof -nP -t -iTCP:9229 -sTCP:LISTEN | sort -u
}
owner=$(inspector_pid)
if [ -n "$owner" ] && [ "$owner" != "$pid" ]; then
  echo "Another process is using debugger port 9229." >&2
  exit 1
fi
if [ -z "$owner" ]; then
  kill -USR1 "$pid"
fi
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  if [ "$(inspector_pid)" = "$pid" ] && curl -fsS --max-time 1 http://127.0.0.1:9229/json/list | grep -q '"webSocketDebuggerUrl"'; then
    echo "Recovery server debugger is ready (PID $pid)."
    exit 0
  fi
  sleep 0.2
done
echo "The recovery server did not open its debugger on port 9229." >&2
exit 1
