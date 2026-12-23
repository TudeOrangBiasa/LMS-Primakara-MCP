#!/usr/bin/env bash
# Bench idle RSS for the Go shim on the alt port.
#
# Usage: ./bench.sh go       (starts ./bin/lms-mcp-shim on 127.0.0.1:18768)
#
# What is measured, exactly: after the shim answers /healthz and one warmup
# round trip (initialize, which spawns the shared lms-mcp child, plus one
# tools/list through it), the process idles 2 seconds with no traffic.
# VmRSS is then read from /proc/<pid>/status for the shim process and for
# its directly spawned lms-mcp child, reported separately plus their sum.
# Both processes are killed before the script exits. Run the two modes
# sequentially, never simultaneously, because they share the alt port.
set -u

MODE="${1:-go}"
PORT="${BENCH_PORT:-18768}"
HOST="127.0.0.1"
BASE="http://${HOST}:${PORT}"
cd "$(dirname "$0")"

export LMS_SHIM_HOST="$HOST"
export LMS_SHIM_PORT="$PORT"
export LMS_MCP_BIN="${LMS_MCP_BIN:-/srv/projects/LMS-Primakara-MCP/bin/lms-mcp}"

LOG_FILE="$(mktemp "/tmp/lms-shim-bench-${PORT}.XXXXXX.log")"

case "$MODE" in
  go)
    GO_BIN="${GO_BIN:-./bin/lms-mcp-shim}"
    "$GO_BIN" >"$LOG_FILE" 2>&1 &
    ;;
  *)
    echo "usage: $0 go" >&2
    exit 2
    ;;
esac
SHIM_PID=$!

cleanup() {
  local child_pid=""
  child_pid="$(pgrep -P "$SHIM_PID" 2>/dev/null | head -n1 || true)"
  [ -n "$child_pid" ] && kill "$child_pid" 2>/dev/null
  kill "$SHIM_PID" 2>/dev/null
  wait "$SHIM_PID" 2>/dev/null
  [ -n "$child_pid" ] && wait "$child_pid" 2>/dev/null
}
trap cleanup EXIT

rss_kb() {
  awk '/^VmRSS:/{print $2}' "/proc/$1/status" 2>/dev/null || echo "?"
}

# Wait for healthz (max 5s). Healthz alone does not spawn the child.
healthy=""
for _ in $(seq 1 50); do
  if curl -s -m 2 -o /dev/null "$BASE/healthz" 2>/dev/null; then
    healthy=1
    break
  fi
  sleep 0.1
done
if [ -z "$healthy" ]; then
  echo "bench[$MODE]: shim pid $SHIM_PID never answered /healthz on $BASE" >&2
  cat "$LOG_FILE" >&2
  exit 1
fi

# Warmup: initialize spawns the shared child and runs the stdio handshake;
# tools/list exercises one full forwarded round trip through it.
curl -s -m 5 -X POST "$BASE/mcp" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"bench","version":"1"}}}' \
  >/dev/null || echo "bench[$MODE]: warmup initialize failed" >&2
curl -s -m 5 -X POST "$BASE/mcp" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  >/dev/null || echo "bench[$MODE]: warmup tools/list failed" >&2

# Idle 2s with no traffic, then measure.
sleep 2

CHILD_PID="$(pgrep -P "$SHIM_PID" 2>/dev/null | head -n1 || true)"
SHIM_RSS="$(rss_kb "$SHIM_PID")"
if [ -n "${CHILD_PID:-}" ]; then
  CHILD_RSS="$(rss_kb "$CHILD_PID")"
else
  CHILD_PID="none"
  CHILD_RSS="?"
fi
TOTAL_RSS="?"
if [ "$SHIM_RSS" != "?" ] && [ "$CHILD_RSS" != "?" ]; then
  TOTAL_RSS=$((SHIM_RSS + CHILD_RSS))
fi

echo "bench[$MODE] port=$PORT shim_pid=$SHIM_PID shim_VmRSS_kB=$SHIM_RSS child_pid=$CHILD_PID child_VmRSS_kB=$CHILD_RSS total_VmRSS_kB=$TOTAL_RSS"
