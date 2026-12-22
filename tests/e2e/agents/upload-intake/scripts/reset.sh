#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$(dirname "$SCRIPT_DIR")"
if [[ -f .env ]]; then set -a; source .env; set +a; fi

PORT="${PORT:-4010}"
echo "=> Resetting upload-intake (clears logs, re-seeds the database)..."
curl -sf -X POST "http://localhost:$PORT/reset"
echo ""
