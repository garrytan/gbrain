#!/usr/bin/env bash
# First-boot email ingestion: backfill 3 months, then catch up enrichment in a
# tight burst so the user's brain is populated within an hour of provision
# (rather than waiting ~11 days for the 3-hour enrich loop to catch up).
#
# Idempotent via /data/email-collector/.backfilled marker. If the marker exists,
# this script is a no-op — the steady-state loops take over immediately.
#
# Runs in the BACKGROUND (backgrounded by entrypoint.sh) so the container's
# health check doesn't block on it. The user sees "brain is ready" within
# seconds, backfill fills in behind the scenes.
#
# Failure posture:
#   - If marker write fails (disk full, permissions), log loudly AND sleep
#     60 min before retrying. Prevents runaway cost where the enrich loop
#     re-reads the same digests forever because the marker never persists.
#   - If backfill fails, leave marker absent so the next container restart
#     retries. Collector failures are logged and the retry happens on reboot.

set -uo pipefail

DATA_DIR="${GBRAIN_DATA_DIR:-/data/email-collector}"
MARKER_FILE="$DATA_DIR/.backfilled"
PROCESSED_DIR="$DATA_DIR/digests/.processed"
BACKFILL_WINDOW="${GBRAIN_BACKFILL_WINDOW:-3m}"
LOG_PREFIX="[boot-ingestion]"

log()  { echo "$LOG_PREFIX $*"; }
warn() { echo "$LOG_PREFIX WARN: $*" >&2; }
err()  { echo "$LOG_PREFIX ERROR: $*" >&2; }

if [ -f "$MARKER_FILE" ]; then
  log "marker present at $MARKER_FILE — skipping backfill"
  exit 0
fi

log "no marker — running first-boot backfill (window=$BACKFILL_WINDOW)"
mkdir -p "$DATA_DIR" "$PROCESSED_DIR"

# Step 1: collector — pull the window into messages/ + digests/
if ! gbrain-email-collector collect --since "$BACKFILL_WINDOW"; then
  err "backfill collect failed, leaving marker absent so next boot retries"
  exit 1
fi

if ! gbrain-email-collector digest; then
  err "digest generation failed, leaving marker absent so next boot retries"
  exit 1
fi

# Step 2: catch-up enrichment burst — walk digests from oldest to newest,
# roughly one week at a time so the LLM context stays manageable. Each
# successful run writes a per-digest marker in $PROCESSED_DIR.
log "catch-up enrichment starting"
if ! bash /opt/gbrain-runtime/bin/catch-up-enrich.sh; then
  warn "catch-up enrichment hit errors (see logs above) — marker still written"
  warn "the steady-state enrich loop will pick up unprocessed digests later"
fi

# Step 3: write the marker. If this fails, we're in a dangerous place
# (the enrich loop would re-process everything forever) — cool down hard.
if ! touch "$MARKER_FILE"; then
  err "FAILED to write $MARKER_FILE — marker persistence broken"
  err "sleeping 60 min before exiting so the enrich loop doesn't thrash"
  sleep 3600
  exit 1
fi

log "first-boot backfill complete, marker written"
