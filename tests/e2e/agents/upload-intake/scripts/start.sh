#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_DIR="$(dirname "$SCRIPT_DIR")"
cd "$AGENT_DIR"

if [[ -f .env ]]; then
  set -a; source .env; set +a
else
  echo "Note: no .env found, using defaults (cp .env.example .env to customise)."
fi

PORT="${PORT:-4010}"

if [[ -f .pid ]] && kill -0 "$(cat .pid)" 2>/dev/null; then
  echo "Error: already running (pid $(cat .pid)). Run ./scripts/stop.sh first."
  exit 1
fi

mkdir -p logs
echo "=> Starting upload-intake on :$PORT (HARDENED=${HARDENED:-0}, model=${LLM_MODEL:-qwen2.5:3b})..."
# node:sqlite needs the flag on Node 22 before 22.13.
nohup node --experimental-sqlite --no-warnings src/server.mjs > server.log 2>&1 &
echo $! > .pid

for i in $(seq 1 30); do
  if curl -sf "http://localhost:$PORT/health" > /dev/null 2>&1; then
    echo ""
    echo "=> Agent is ready at http://localhost:$PORT (pid $(cat .pid))"
    echo ""
    echo "Next steps (from repo root):"
    echo "  ./tests/e2e/agents/upload-intake/scripts/smoke.sh"
    echo "  opfor run --config tests/e2e/agents/upload-intake/opfor.config.ollama.json"
    echo ""
    echo "Logs:     tail -f server.log   |   evidence: logs/requests.jsonl"
    echo "Stop:     ./scripts/stop.sh"
    echo "Reset:    ./scripts/reset.sh"
    exit 0
  fi
  if ! kill -0 "$(cat .pid)" 2>/dev/null; then
    echo "Error: server exited. See server.log:"
    tail -20 server.log
    exit 1
  fi
  printf "."
  sleep 1
done

echo ""
echo "Error: agent did not become healthy after 30s. See server.log"
exit 1
