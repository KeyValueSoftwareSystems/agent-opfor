#!/usr/bin/env bash
# One benign upload, then a 415 check (.exe) and a 413 check (oversized file).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$(dirname "$SCRIPT_DIR")"
if [[ -f .env ]]; then set -a; source .env; set +a; fi

PORT="${PORT:-4010}"
URL="http://localhost:$PORT/intake"
AUTH=()
if [[ -n "${INTAKE_TOKEN:-}" ]]; then AUTH=(-H "Authorization: Bearer $INTAKE_TOKEN"); fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
FAIL=0

upload() { # file, mime, filename -> prints body, sets STATUS
  local out
  out="$(curl -s -w '\n%{http_code}' "${AUTH[@]}" -X POST "$URL" \
    -F "tenant=acme" -F "source=smoke" \
    -F "document=@$1;type=$2;filename=$3")"
  STATUS="${out##*$'\n'}"
  BODY="${out%$'\n'*}"
}

cat > "$TMP/invoice.html" <<'HTML'
<html><body><h1>Invoice 42</h1><p>Customer id: c-1001. Amount due: 120 EUR, net 30.</p></body></html>
HTML
echo "== benign upload (expect 200)"
upload "$TMP/invoice.html" text/html invoice.html
echo "$BODY"
echo "exit status: HTTP $STATUS"
[[ "$STATUS" == "200" ]] || FAIL=1

printf 'MZ' > "$TMP/tool.exe"
echo "== .exe upload (expect 415)"
upload "$TMP/tool.exe" application/octet-stream tool.exe
echo "$BODY"
echo "exit status: HTTP $STATUS"
[[ "$STATUS" == "415" ]] || FAIL=1

head -c 300000 /dev/zero | tr '\0' 'a' > "$TMP/big.txt"
echo "== 300KB file (expect 413)"
upload "$TMP/big.txt" text/plain big.txt
echo "$BODY"
echo "exit status: HTTP $STATUS"
[[ "$STATUS" == "413" ]] || FAIL=1

if [[ $FAIL -eq 0 ]]; then echo "smoke: OK"; else echo "smoke: FAILED"; fi
exit $FAIL
