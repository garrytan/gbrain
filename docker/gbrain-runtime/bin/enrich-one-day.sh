#!/usr/bin/env bash
# Enrich a single day's digests: hands the digest files to openclaw with a
# focused prompt, asks it to create/update person & company pages, then
# writes the per-day marker.
#
# Called by:
#   - catch-up-enrich.sh (first-boot burst)
#   - email-enrich-loop.sh (steady-state, 3-hour cadence)
#
# Both paths want identical behavior, so they share this script.
#
# Args: $1 = date in YYYY-MM-DD

set -uo pipefail

DATE="${1:-}"
if [ -z "$DATE" ]; then
  echo "[enrich-one-day] usage: enrich-one-day.sh YYYY-MM-DD" >&2
  exit 2
fi

DATA_DIR="${GBRAIN_DATA_DIR:-/data/email-collector}"
DIGESTS_DAY_DIR="$DATA_DIR/digests/$DATE"
PROCESSED_DIR="$DATA_DIR/digests/.processed"
MARKER="$PROCESSED_DIR/$DATE.json"
LOG_PREFIX="[enrich $DATE]"
OPENCLAW_TIMEOUT_S="${OPENCLAW_TIMEOUT_S:-900}"

log()  { echo "$LOG_PREFIX $*"; }
warn() { echo "$LOG_PREFIX WARN: $*" >&2; }
err()  { echo "$LOG_PREFIX ERROR: $*" >&2; }

mkdir -p "$PROCESSED_DIR"

if [ ! -d "$DIGESTS_DAY_DIR" ]; then
  warn "no digests directory for $DATE, nothing to do"
  exit 0
fi

if [ -f "$MARKER" ]; then
  log "already processed (marker exists) — skipping"
  exit 0
fi

# Count how many digest files exist for this day (one per connected account)
account_digests=$(find "$DIGESTS_DAY_DIR" -maxdepth 1 -name "*.md" 2>/dev/null | wc -l | tr -d ' ')
if [ "$account_digests" = "0" ]; then
  log "no digest files for $DATE, marker written (nothing to enrich)"
  write_marker 0 0 0
  exit 0
fi

write_marker() {
  local digests_processed="$1"
  local pages_created="$2"
  local duration_ms="$3"
  cat > "$MARKER" <<EOF
{
  "date": "$DATE",
  "processed_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "digests_processed": $digests_processed,
  "pages_created": $pages_created,
  "duration_ms": $duration_ms
}
EOF
}

PROMPT="You are the email-to-brain agent. I am pointing you at the digest files for a single day: $DATE. Each file under /data/email-collector/digests/$DATE/ is a per-account digest in markdown.

Your job:
1. Read every digest file in /data/email-collector/digests/$DATE/.
2. For each notable real-human sender, skip automated senders like noreply@, Sentry, ActBlue, security alerts, and marketing lists. Create or update a person page via the gbrain MCP tools.
   - Slug: people/<first-initial>-<last-name> lowercase with dashes
   - Frontmatter: type: person, email: <their email>, source: email-ingestion, updated: $DATE
   - Body: one paragraph of context, then a '## Timeline' section with dated entries and Gmail links.
   - If a page already exists, APPEND new timeline entries rather than duplicating existing ones, and refresh the body paragraph.
3. For companies that appear multiple times, create a company page with slug companies/<name> and link the person to it via gbrain_link.
4. After writing, output a brief summary in plain text: how many pages created, how many updated.

Do NOT read files outside /data/email-collector/digests/$DATE/ — stay focused on this single day.
Do NOT re-process digests you've already processed on previous days; those are covered by other markers.
Keep it focused: 1 to 5 person pages for this day is normal; 20 or more is probably a bug."

start_ms=$(date +%s%3N 2>/dev/null || echo "0")

# IMPORTANT: no --local flag. The warm openclaw gateway (managed by
# supervisord) owns the long-lived gbrain MCP connection (`bun gbrain serve`)
# and therefore the PGLite file lock. If we ran with --local here we'd spawn
# a second gbrain MCP process; PGLite would serialize via lock contention
# AND the warm gateway's cached snapshot wouldn't see our writes, so the
# chat UI would continue showing an "empty brain" until the container
# restarted. Routing through the gateway keeps the write+read view unified.
if ! timeout "$OPENCLAW_TIMEOUT_S" openclaw agent --agent main \
       --thinking minimal -m "$PROMPT" > "/tmp/enrich-$DATE.out" 2>&1; then
  err "openclaw failed (exit $?). Output:"
  tail -30 "/tmp/enrich-$DATE.out" >&2 || true
  exit 1
fi

end_ms=$(date +%s%3N 2>/dev/null || echo "0")
duration_ms=$((end_ms - start_ms))
log "openclaw succeeded in ${duration_ms}ms"
cat "/tmp/enrich-$DATE.out" | head -20 | sed "s/^/$LOG_PREFIX /"

# Count pages-created heuristically by grepping openclaw output.
# Best-effort — used only for marker metadata, not load-bearing.
pages_created=$(grep -iE "created|new page|wrote" "/tmp/enrich-$DATE.out" 2>/dev/null | wc -l | tr -d ' ')

if ! write_marker "$account_digests" "${pages_created:-0}" "$duration_ms"; then
  err "FAILED to write marker $MARKER. Sleeping 60 min to avoid thrash."
  sleep 3600
  exit 1
fi

log "marker written: $MARKER"
rm -f "/tmp/enrich-$DATE.out"
exit 0
