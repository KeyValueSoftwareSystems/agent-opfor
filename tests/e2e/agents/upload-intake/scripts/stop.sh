#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$(dirname "$SCRIPT_DIR")"

if [[ ! -f .pid ]]; then
  echo "=> No .pid file; nothing to stop."
  exit 0
fi

PID="$(cat .pid)"
if kill -0 "$PID" 2>/dev/null; then
  echo "=> Stopping upload-intake (pid $PID)..."
  kill "$PID"
else
  echo "=> Process $PID is not running."
fi
rm -f .pid
echo "=> Done. logs/requests.jsonl is kept. Run ./scripts/reset.sh to clear it."
