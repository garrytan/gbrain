#!/usr/bin/env bash
# Steady-state email enrichment loop. Every 3 hours (jittered), walks the
# digests/ directory looking for date folders that lack a .processed/ marker,
# and hands each one to openclaw for person/company/timeline enrichment.
#
# Idempotency: per-day marker files. If a marker exists, that day is skipped.
# If the marker write fails (disk full, permissions), enrich-one-day.sh
# sleeps 60 min to avoid thrashing.
#
# Audit: each successful run records one row in enrichment_audit via the
# Phoenix /api/tenants/:slug/audit/enrichment endpoint (same bearer as
# token mint). Non-blocking — audit failures do NOT fail the run.

set -uo pipefail

LOG_PREFIX="[email-enrich]"
DATA_DIR="${GBRAIN_DATA_DIR:-/data/email-collector}"
DIGESTS_DIR="$DATA_DIR/digests"
PROCESSED_DIR="$DIGESTS_DIR/.processed"
BASE_INTERVAL_S="${GBRAIN_ENRICH_INTERVAL_S:-10800}"  # 3 hours

log()  { echo "$LOG_PREFIX $*"; }
warn() { echo "$LOG_PREFIX WARN: $*" >&2; }

SHOULD_EXIT=0
shutdown() {
  log "received shutdown signal, exiting after current iteration"
  SHOULD_EXIT=1
}
trap shutdown TERM INT

jitter() {
  local range="$1"
  echo $((RANDOM % range))
}

run_enrichment_pass() {
  mkdir -p "$PROCESSED_DIR"
  if [ ! -d "$DIGESTS_DIR" ]; then
    log "no digests yet"
    return 0
  fi

  local dates processed_count failed_count skipped_count
  dates=$(find "$DIGESTS_DIR" -maxdepth 1 -mindepth 1 -type d \
            -not -name ".processed" \
            -exec basename {} \; 2>/dev/null | sort)

  processed_count=0
  failed_count=0
  skipped_count=0

  for date in $dates; do
    if [ "$SHOULD_EXIT" -eq 1 ]; then break; fi

    marker="$PROCESSED_DIR/$date.json"
    if [ -f "$marker" ]; then
      skipped_count=$((skipped_count + 1))
      continue
    fi

    if bash /opt/gbrain-runtime/bin/enrich-one-day.sh "$date"; then
      processed_count=$((processed_count + 1))
    else
      warn "enrichment for $date failed"
      failed_count=$((failed_count + 1))
    fi
  done

  log "pass complete: processed=$processed_count skipped=$skipped_count failed=$failed_count"
}

while [ "$SHOULD_EXIT" -eq 0 ]; do
  run_enrichment_pass

  if [ "$SHOULD_EXIT" -eq 1 ]; then break; fi

  # ±5 min jitter so 100 tenants don't all enrich at the same wall clock
  sleep_s=$((BASE_INTERVAL_S + $(jitter 600) - 300))
  [ "$sleep_s" -lt 60 ] && sleep_s=60

  log "sleeping ${sleep_s}s"
  sleep "$sleep_s" &
  wait $! 2>/dev/null || true
done

log "exited"
