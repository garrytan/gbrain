#!/usr/bin/env bash
# Catch-up enrichment: walks unprocessed digests from oldest to newest, calling
# openclaw once per day to do the "code for data, LLMs for judgment" pass.
# A successful call writes a marker at $PROCESSED_DIR/YYYY-MM-DD.json so the
# steady-state enrich loop doesn't re-do the work.
#
# Terminates when all digest dates have a marker. No timeout — if any single
# day hangs, the outer boot-ingestion.sh logs and continues; worst case the
# 3-hour enrich loop picks up unprocessed days later.

set -uo pipefail

DATA_DIR="${GBRAIN_DATA_DIR:-/data/email-collector}"
DIGESTS_DIR="$DATA_DIR/digests"
PROCESSED_DIR="$DIGESTS_DIR/.processed"
LOG_PREFIX="[catch-up-enrich]"

log()  { echo "$LOG_PREFIX $*"; }
warn() { echo "$LOG_PREFIX WARN: $*" >&2; }

mkdir -p "$PROCESSED_DIR"

if [ ! -d "$DIGESTS_DIR" ]; then
  log "no digests directory — nothing to enrich"
  exit 0
fi

# Oldest first. Skip .processed/ itself.
dates=$(find "$DIGESTS_DIR" -maxdepth 1 -mindepth 1 -type d \
          -not -name ".processed" \
          -exec basename {} \; 2>/dev/null | sort)

if [ -z "$dates" ]; then
  log "no daily digest folders — nothing to enrich"
  exit 0
fi

count_total=0
count_done=0
count_failed=0
count_skipped=0

for date in $dates; do
  count_total=$((count_total + 1))
  marker="$PROCESSED_DIR/$date.json"

  if [ -f "$marker" ]; then
    count_skipped=$((count_skipped + 1))
    continue
  fi

  log "processing digests for $date"

  # Pass the date to the enrichment script. It does the openclaw call +
  # marker write. Keeps catch-up-enrich focused on scheduling.
  if bash /opt/gbrain-runtime/bin/enrich-one-day.sh "$date"; then
    count_done=$((count_done + 1))
  else
    warn "enrichment for $date failed — leaving marker absent for retry"
    count_failed=$((count_failed + 1))
  fi
done

log "catch-up complete: $count_total dates — $count_skipped skipped, $count_done enriched, $count_failed failed"
exit 0
