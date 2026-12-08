#!/usr/bin/env bash
# verify.sh: smoke-test the lockdown of gbrain's telemetry objects after G001
# is applied and both functions are deployed. Its writes are a source=test
# event (left out of the live view and pulse) and one random test-UUID
# withdrawal marker verifying forgotten install ids are refused by ingest.
#
# For the public key (anon) and, when a user JWT is available, a signed-in user
# (authenticated), every gbrain table, the view and every function must refuse
# reads, inserts, updates and calls with a permission denial (Postgres 42501).
# A missing object or any other answer fails, so an unapplied migration or a
# wrong key can't pass. It also checks that the ingest stores a test event
# (accepted 1), refuses an event for a forgotten install id (accepted 0,
# refused_forgotten 1), and that the pulse answers fresh (stale != true,
# refreshed_at <= 2h old, real aggregate fields).
#
#   GBRAIN_TELEMETRY_URL=https://<project>.supabase.co \
#   GBRAIN_TELEMETRY_KEY=<the project's publishable key> \
#   bash supabase/gbrain-telemetry/verify.sh
#
# Signed-in checks: set GBRAIN_VERIFY_AUTH_JWT to a user JWT. Without it they are
# skipped and the verdict is INCOMPLETE, which exits 2. Neither key nor JWT is
# ever printed or put on a command line: curl reads each header set from a
# mode-0600 file.
set -uo pipefail

URL="${GBRAIN_TELEMETRY_URL:-}"
KEY="${GBRAIN_TELEMETRY_KEY:-}"
JWT="${GBRAIN_VERIFY_AUTH_JWT:-}"
if [ -z "$URL" ] || [ -z "$KEY" ]; then
  echo "verify.sh: set GBRAIN_TELEMETRY_URL and GBRAIN_TELEMETRY_KEY (the publishable key)" >&2
  exit 2
fi

HDR_DIR="$(mktemp -d)"
trap 'rm -rf "$HDR_DIR"' EXIT
umask 077
headers() { # <file> <bearer>
  printf 'apikey: %s\nAuthorization: Bearer %s\n' "$KEY" "$2" > "$HDR_DIR/$1"
}
headers anon "$KEY"
printf 'apikey: %s\n' "$KEY" > "$HDR_DIR/key"
if [ -n "$JWT" ]; then headers authenticated "$JWT"; fi

TABLES="gbrain_telemetry_events gbrain_installations gbrain_forgotten_installations gbrain_ingest_daily gbrain_pulse_cache gbrain_telemetry_live"
FUNCS="gbrain_ingest_reserve gbrain_telemetry_ingest gbrain_telemetry_forget gbrain_telemetry_prune gbrain_pulse_summary"
PASS=0; FAIL=0; SKIP=0

denied() { # <label> <curl args...>
  local label="$1"; shift
  local body
  body="$(curl -s --max-time 15 "$@" 2>/dev/null || true)"
  if printf '%s' "$body" | grep -q '"42501"'; then
    echo "PASS $label"; PASS=$((PASS + 1))
  else
    echo "FAIL $label: $(printf '%s' "$body" | head -c 200)"; FAIL=$((FAIL + 1))
  fi
}

# A real column to set and to filter on, so PostgREST runs an UPDATE.
update_body() {
  case "$1" in
    gbrain_installations) echo '{"os":"other"}' ;;
    gbrain_forgotten_installations) echo '{"forgotten_at":"2000-01-01T00:00:00Z"}' ;;
    gbrain_ingest_daily) echo '{"refused":0}' ;;
    gbrain_pulse_cache) echo '{"data":{}}' ;;
    *) echo '{"tier":"anonymous"}' ;;
  esac
}
update_filter() {
  case "$1" in
    gbrain_forgotten_installations) echo 'installation_id=eq.00000000-0000-0000-0000-000000000000' ;;
    gbrain_ingest_daily) echo 'day=eq.2000-01-01' ;;
    gbrain_pulse_cache) echo 'id=eq.0' ;;
    *) echo 'installation_id=is.null' ;;
  esac
}

# Each function's real named arguments with harmless values, so PostgREST finds the
# function and the call reaches the permission check (an unmatched signature answers
# PGRST202 instead of 42501).
rpc_args() {
  case "$1" in
    gbrain_ingest_reserve) echo '{"p_rows":0,"p_max_requests":0,"p_max_rows":0}' ;;
    gbrain_telemetry_ingest) echo '{"p_rows":[]}' ;;
    gbrain_telemetry_forget) echo '{"p_installation_id":"00000000-0000-0000-0000-000000000000"}' ;;
    gbrain_pulse_summary) echo '{"p_max_version":"0.0.0"}' ;;
    *) echo '{}' ;;
  esac
}

run_role() { # <role label>
  local who="$1" t f
  local auth="@$HDR_DIR/$who"
  for t in $TABLES; do
    denied "$who select $t" -H "$auth" "$URL/rest/v1/$t?select=*&limit=1"
    denied "$who insert $t" -X POST -H "$auth" -H "Content-Type: application/json" -d '{}' "$URL/rest/v1/$t"
    denied "$who update $t" -X PATCH -H "$auth" -H "Content-Type: application/json" -d "$(update_body "$t")" "$URL/rest/v1/$t?$(update_filter "$t")"
  done
  for f in $FUNCS; do
    denied "$who call $f" -X POST -H "$auth" -H "Content-Type: application/json" -d "$(rpc_args "$f")" "$URL/rest/v1/rpc/$f"
  done
}

run_role anon
if [ -n "$JWT" ]; then
  run_role authenticated
else
  echo "SKIP authenticated checks (set GBRAIN_VERIFY_AUTH_JWT)"; SKIP=1
fi

# One test-source event (the live view and the pulse leave it out) proves the write path.
PROBE='{"v":1,"ts":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'","event_type":"setup","gbrain_version":"0.0.0","tier":"anonymous","source":"test"}'
ING="$(curl -s --max-time 15 -X POST -H "@$HDR_DIR/key" -H "Content-Type: application/json" -d "$PROBE" "$URL/functions/v1/gbrain-telemetry-ingest" 2>/dev/null || true)"
if printf '%s' "$ING" | grep -q '"accepted":1'; then echo "PASS ingest stores a test event"; PASS=$((PASS + 1)); else echo "FAIL ingest: $(printf '%s' "$ING" | head -c 200)"; FAIL=$((FAIL + 1)); fi

new_uuid() {
  if [ -r /proc/sys/kernel/random/uuid ]; then
    cat /proc/sys/kernel/random/uuid
  elif command -v uuidgen >/dev/null 2>&1; then
    uuidgen | tr '[:upper:]' '[:lower:]'
  elif command -v bun >/dev/null 2>&1; then
    bun -e 'console.log(crypto.randomUUID())'
  elif command -v node >/dev/null 2>&1; then
    node -e 'console.log(require("crypto").randomUUID())'
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import uuid; print(uuid.uuid4())'
  else
    return 1
  fi
}

# End-to-end withdrawal check: forget a fresh test UUID, then confirm ingest refuses it.
FORGET_ID="$(new_uuid 2>/dev/null || true)"
if [ -z "$FORGET_ID" ]; then
  echo "FAIL forget check: no uuid generator available (need uuidgen, bun, node or python3)"; FAIL=$((FAIL + 1))
else
  FGT="$(curl -s --max-time 15 -X POST -H "@$HDR_DIR/key" -H "Content-Type: application/json" -d '{"forget":"'"$FORGET_ID"'"}' "$URL/functions/v1/gbrain-telemetry-ingest" 2>/dev/null || true)"
  if printf '%s' "$FGT" | grep -q '"forgotten":true'; then
    echo "PASS forget records withdrawal marker"; PASS=$((PASS + 1))
  else
    echo "FAIL forget: $(printf '%s' "$FGT" | head -c 200)"; FAIL=$((FAIL + 1))
  fi
  FORGOTTEN_PROBE='{"v":1,"ts":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'","event_type":"setup","gbrain_version":"0.0.0","tier":"community","installation_id":"'"$FORGET_ID"'","source":"test"}'
  FING="$(curl -s --max-time 15 -X POST -H "@$HDR_DIR/key" -H "Content-Type: application/json" -d "$FORGOTTEN_PROBE" "$URL/functions/v1/gbrain-telemetry-ingest" 2>/dev/null || true)"
  if printf '%s' "$FING" | grep -q '"accepted":0' && printf '%s' "$FING" | grep -q '"refused_forgotten":1'; then
    echo "PASS ingest refuses forgotten install id"; PASS=$((PASS + 1))
  else
    echo "FAIL ingest did not refuse forgotten install id: $(printf '%s' "$FING" | head -c 200)"; FAIL=$((FAIL + 1))
  fi
fi

check_pulse_json() {
  local js='
    const fs = require("fs");
    const raw = fs.readFileSync(0, "utf8");
    let d;
    try { d = JSON.parse(raw); } catch { console.error("invalid JSON"); process.exit(1); }
    if (!d || typeof d !== "object" || Array.isArray(d)) { console.error("not a JSON object"); process.exit(1); }
    if (d.status !== "ok") { console.error("status is not ok"); process.exit(1); }
    if (d.stale === true) { console.error("pulse is stale (stale=true)"); process.exit(1); }
    const vRe = /^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,5})(\.(0|[1-9][0-9]{0,5}))?$/;
    if (typeof d.max_version !== "string" || !vRe.test(d.max_version)) { console.error("missing or invalid max_version"); process.exit(1); }
    for (const k of ["window_days", "events", "community_installs", "ceiling_refusals"]) {
      if (typeof d[k] !== "number" || !Number.isFinite(d[k]) || d[k] < 0 || (k === "window_days" && d[k] <= 0)) {
        console.error("missing or invalid numeric field " + k); process.exit(1);
      }
    }
    for (const k of ["setup", "upgrades", "error_codes", "commands", "doctor_bands", "doctor_by_size"]) {
      if (!Array.isArray(d[k])) { console.error("missing or non-array field " + k); process.exit(1); }
    }
    if (typeof d.refreshed_at !== "string") { console.error("missing refreshed_at"); process.exit(1); }
    const ts = Date.parse(d.refreshed_at);
    const now = Date.now();
    if (!Number.isFinite(ts)) { console.error("unparseable refreshed_at"); process.exit(1); }
    if (ts > now + 300000) { console.error("refreshed_at is in the future"); process.exit(1); }
    if (now - ts > 7200000) { console.error("refreshed_at is older than 2h (" + Math.round((now - ts) / 1000) + "s)"); process.exit(1); }
  '
  if command -v bun >/dev/null 2>&1; then
    bun -e "$js"
  elif command -v node >/dev/null 2>&1; then
    node -e "$js"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, re, sys, time
from datetime import datetime
raw = sys.stdin.read()
try:
    d = json.loads(raw)
except Exception:
    sys.stderr.write("invalid JSON\n"); sys.exit(1)
if not isinstance(d, dict) or d.get("status") != "ok":
    sys.stderr.write("status is not ok\n"); sys.exit(1)
if d.get("stale") is True:
    sys.stderr.write("pulse is stale (stale=true)\n"); sys.exit(1)
vre = re.compile(r"^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,5})(\.(0|[1-9][0-9]{0,5}))?$")
mv = d.get("max_version")
if not isinstance(mv, str) or not vre.match(mv):
    sys.stderr.write("missing or invalid max_version\n"); sys.exit(1)
for k in ("window_days", "events", "community_installs", "ceiling_refusals"):
    v = d.get(k)
    if isinstance(v, bool) or not isinstance(v, (int, float)) or v < 0 or (k == "window_days" and v <= 0):
        sys.stderr.write(f"missing or invalid numeric field {k}\n"); sys.exit(1)
for k in ("setup", "upgrades", "error_codes", "commands", "doctor_bands", "doctor_by_size"):
    if not isinstance(d.get(k), list):
        sys.stderr.write(f"missing or non-array field {k}\n"); sys.exit(1)
ra = d.get("refreshed_at")
if not isinstance(ra, str):
    sys.stderr.write("missing refreshed_at\n"); sys.exit(1)
try:
    dt = datetime.fromisoformat(ra.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        raise ValueError("naive")
    ts = dt.timestamp()
except Exception:
    sys.stderr.write("unparseable refreshed_at\n"); sys.exit(1)
now = time.time()
if ts > now + 300:
    sys.stderr.write("refreshed_at is in the future\n"); sys.exit(1)
if now - ts > 7200:
    sys.stderr.write(f"refreshed_at is older than 2h ({int(now - ts)}s)\n"); sys.exit(1)
'
  else
    echo "no JSON verifier available (need bun, node or python3)" >&2
    return 1
  fi
}

PUL="$(curl -s --max-time 30 -H "@$HDR_DIR/key" "$URL/functions/v1/gbrain-telemetry-pulse" 2>/dev/null || true)"
if PUL_ERR="$(printf '%s' "$PUL" | check_pulse_json 2>&1)"; then
  echo "PASS pulse answers fresh with aggregates"; PASS=$((PASS + 1))
else
  echo "FAIL pulse (${PUL_ERR:-invalid}): $(printf '%s' "$PUL" | head -c 200)"; FAIL=$((FAIL + 1))
fi

if [ "$FAIL" -gt 0 ]; then echo "VERDICT: FAIL pass=$PASS fail=$FAIL"; exit 1; fi
if [ "$SKIP" -gt 0 ]; then echo "VERDICT: INCOMPLETE pass=$PASS (signed-in checks skipped)"; exit 2; fi
echo "VERDICT: PASS pass=$PASS"
