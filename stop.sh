#!/usr/bin/env bash
# kiro-proxy-anthropic stop script - Linux / macOS
# Finds the process listening on KIRO_PROXY_PORT (default 11437) and stops it.
# Usage:
#   ./stop.sh
#   ./stop.sh 11500
#   KIRO_PROXY_PORT=11500 ./stop.sh

set -euo pipefail

PORT="${1:-${KIRO_PROXY_PORT:-11437}}"

case "$PORT" in
  ''|*[!0-9]*)
    echo "Invalid port: $PORT" >&2
    exit 2
    ;;
esac

find_pids() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | sort -u || true
    return
  fi

  if command -v ss >/dev/null 2>&1; then
    ss -ltnp 2>/dev/null \
      | awk -v port=":$PORT" '$4 ~ port"$" { print }' \
      | sed -n 's/.*pid=\([0-9][0-9]*\).*/\1/p' \
      | sort -u || true
    return
  fi

  if command -v netstat >/dev/null 2>&1; then
    netstat -ltnp 2>/dev/null \
      | awk -v port=":$PORT" '$4 ~ port"$" { split($7, p, "/"); if (p[1] ~ /^[0-9]+$/) print p[1] }' \
      | sort -u || true
    return
  fi

  return 0
}

echo "Looking for kiro-proxy-anthropic on port $PORT ..."

PIDS="$(find_pids)"
if [ -z "$PIDS" ]; then
  echo "No process is listening on port $PORT. Nothing to stop."
  exit 0
fi

STOPPED=0
for PID in $PIDS; do
  if kill "$PID" 2>/dev/null; then
    echo "Stopping PID $PID on port $PORT ..."
    STOPPED=$((STOPPED + 1))
  else
    echo "Failed to stop PID $PID" >&2
  fi
done

sleep 1

REMAINING="$(find_pids)"
if [ -n "$REMAINING" ]; then
  for PID in $REMAINING; do
    echo "PID $PID still listening on port $PORT; forcing stop ..."
    kill -9 "$PID" 2>/dev/null || true
  done
  sleep 1
fi

REMAINING="$(find_pids)"
if [ -n "$REMAINING" ]; then
  echo "Port $PORT is still in use after stop attempts." >&2
  exit 1
fi

echo "Stopped $STOPPED process(es). Port $PORT is free."
