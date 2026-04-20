#!/usr/bin/env bash
# Steady-state email ingestion loop. Runs under supervisord. Pulls new mail
# every ~30 minutes with exponential backoff + jitter on failure.
#
# Design notes:
#   - Jitter prevents 100 tenants thundering-herd Phoenix/Gmail at the same
#     wall clock every 30 min. Each tenant jitters ±5 min.
#   - Backoff on failure doubles up to 1 hour, then stays there. A tenant
#     whose Gmail token is permanently revoked won't spam us.
#   - SIGTERM trap makes supervisord's clean shutdown actually clean;
#     otherwise bash-in-sleep can leave orphan collector processes.

set -uo pipefail

LOG_PREFIX="[email-ingest]"
BASE_INTERVAL_S="${GBRAIN_INGEST_INTERVAL_S:-1800}"  # 30 min
MAX_BACKOFF_S=3600                                   # 1 hour

log()  { echo "$LOG_PREFIX $*"; }
warn() { echo "$LOG_PREFIX WARN: $*" >&2; }

# Signal handling: propagate SIGTERM/INT to the sleep below so supervisord
# can shut us down cleanly.
SHOULD_EXIT=0
shutdown() {
  log "received shutdown signal, exiting after current iteration"
  SHOULD_EXIT=1
}
trap shutdown TERM INT

# Jitter helper — random seconds in [0, range)
jitter() {
  local range="$1"
  echo $((RANDOM % range))
}

backoff_s=0

while [ "$SHOULD_EXIT" -eq 0 ]; do
  log "running collect + digest"

  if gbrain-email-collector collect --since 3d && gbrain-email-collector digest; then
    backoff_s=0
    log "success"
  else
    # Exponential backoff, capped at 1 hour
    if [ "$backoff_s" -eq 0 ]; then
      backoff_s=60
    else
      backoff_s=$((backoff_s * 2))
      [ "$backoff_s" -gt "$MAX_BACKOFF_S" ] && backoff_s=$MAX_BACKOFF_S
    fi
    warn "collect or digest failed, backing off ${backoff_s}s before next try"
  fi

  # Next sleep: base interval (or backoff) + jitter
  if [ "$backoff_s" -gt 0 ]; then
    sleep_s=$((backoff_s + $(jitter 30)))
  else
    sleep_s=$((BASE_INTERVAL_S + $(jitter 300) - 150))  # ±2.5 min jitter
    [ "$sleep_s" -lt 60 ] && sleep_s=60
  fi

  log "sleeping ${sleep_s}s"

  # Sleep in a signal-interruptible way so SIGTERM wakes us up immediately
  sleep "$sleep_s" &
  wait $! 2>/dev/null || true
done

log "exited"
