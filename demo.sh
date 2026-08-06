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

# Total occurrences the receiver has been told about, across every claim.
received() {
  curl -s "$RECEIVER/errors" | python3 -c "
import json, sys
try:
    print(sum(c['reports'] for c in json.load(sys.stdin)))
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
echo "  the rest were counted and dropped in-process — no server involved"

bold "5. The volume is counted, not lost"
echo "   The first report is sent when exactly one occurrence has happened, so it says x1."
echo "   The other eleven are counted in the pod and travel on the next report, once the"
echo "   cooldown (CRASH_HEAL_DEDUP_COOLDOWN_MS, 10s here) elapses."
sleep 11
hit "/orders/9013"
sleep 2

bold "What the receiver holds"
curl -s "$RECEIVER/errors" | python3 -c "
import json, sys
claims = json.load(sys.stdin)
if not claims:
    print('  nothing yet — is the receiver running?'); raise SystemExit
print(f\"  {'FINGERPRINT':<18} {'N':>4} {'PODS':>5}  {'ROOT CAUSE':<26} WHERE\")
print('  ' + '-' * 92)
for c in sorted(claims, key=lambda c: -c['occurrences']):
    print(f\"  {c['fingerprint']:<18} {c['occurrences']:>4} {len(c['pods']):>5}  \"
          f\"{c['rootCause'][:25]:<26} {c['where']}\")
print()
print(f\"  {sum(c['occurrences'] for c in claims)} occurrences accounted for, \"
      f\"delivered in {sum(c['reports'] for c in claims)} reports, \"
      f\"grouped into {len(claims)} defects\")
" 2>/dev/null || curl -s "$RECEIVER/errors"

bold "The line the receiver printed as it happened"
echo "  docker compose logs receiver"
echo
echo "  NEW = novel to the whole fleet, this is what reaches the fixer agent"
echo "  DUP = a pod that had not reported it yet, or the same pod after a restart"
