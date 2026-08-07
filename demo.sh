#!/usr/bin/env bash
# Drives traffic at the demo service and shows what the SDK decided to report.
#   docker compose up -d --build   &&   ./demo.sh
set -uo pipefail

cd "$(dirname "$0")"

APP="${APP:-http://localhost:3000}"
RECEIVER="${RECEIVER:-http://localhost:9000}"

bold() { printf '\n\033[1m%s\033[0m\n' "$1"; }

hit() {
  local status
  status=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$APP$1")
  printf '  %-38s -> %s\n' "$1" "$status"
}

# Total occurrenceCount the receiver has recorded. One accepted POST bumps it by exactly one, the
# way the real API's dedup counter does, so this is "how many reports arrived".
received() {
  curl -s "$RECEIVER/errors" | python3 -c "
import json, sys
try:
    print(sum(e['occurrenceCount'] for e in json.load(sys.stdin)))
except Exception:
    print(0)
" 2>/dev/null || echo 0
}

BEFORE=$(received)

bold "1. One defect, twelve different order ids"
echo "   GET /orders/:id has no existence check. Every unknown id throws at the same line."
for id in 9001 9002 9003 9004 9005 9006 9007 9008 9009 9010 9011 9012; do
  hit "/orders/$id"
done

bold "2. A second, genuinely different defect"
echo "   Order 1003 exists but has no lines, so /summary indexes into an empty array."
hit "/orders/1003/summary"
hit "/orders/1003/summary"

bold "3. Caught, logged, and the request still succeeds"
echo "   Nothing throws past a handler here. Only the pino hook sees it."
hit "/orders/1001/receipt"

bold "4. Requests that are not defects at all"
hit "/health"
hit "/orders"

echo
echo "waiting for delivery..."
sleep 3
AFTER=$(received)

bold "What the pod decided to send"
printf '  %s errors happened in the application\n' 15
printf '  %s reports left the pod\n' "$((AFTER - BEFORE))"
echo "  the rest were suppressed in-process — never sent, so the server never sees them"
echo
echo "  Note this means the server's occurrenceCount counts *reports*, not occurrences: the 11"
echo "  suppressed here are invisible to it. That is the trade for not sending 15 requests."
echo "  Lower CRASH_HEAL_DEDUP_COOLDOWN_MS for a finer count, or CRASH_HEAL_DEDUP=false for an"
echo "  exact one at full volume."

bold "5. A still-firing defect is re-reported once the cooldown elapses"
echo "   CRASH_HEAL_DEDUP_COOLDOWN_MS is 10s here; the default is 15 minutes."
sleep 11
hit "/orders/9013"
sleep 2

bold "What the receiver holds"
curl -s "$RECEIVER/errors" | python3 -c "
import json, sys
events = json.load(sys.stdin)
if not events:
    print('  nothing yet — is the receiver running?'); raise SystemExit
print(f\"  {'ERRORHASH':<18} {'N':>3}  {'STAGE':<10} {'EXCEPTION':<14} WHERE\")
print('  ' + '-' * 88)
for e in sorted(events, key=lambda e: -e['occurrenceCount']):
    top = e['stackTrace'][0] if e['stackTrace'] else {}
    where = f\"{top.get('fileName','?')}:{top.get('lineNumber','?')}\"
    print(f\"  {e['errorHash']:<18} {e['occurrenceCount']:>3}  {e['stage']:<10} \"
          f\"{(e['exceptionType'] or '?')[:13]:<14} {where}\")
print()
print(f\"  {sum(e['occurrenceCount'] for e in events)} reports received, \"
      f\"grouped into {len(events)} error events by errorHash\")
print(\"  Grouping is the receiver's, on its own hash — the SDK sends no fingerprint, because\")
print(\"  the ingest API has no field for one.\")
" 2>/dev/null || curl -s "$RECEIVER/errors"

bold "The line the receiver printed as it happened"
echo "  docker compose logs receiver"
echo
echo "  NEW = a new errorHash, stage=INGESTED, the one a fixer agent would pick up"
echo "  DUP = same errorHash, occurrenceCount incremented, no new work"
