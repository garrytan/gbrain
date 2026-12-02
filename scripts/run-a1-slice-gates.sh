#!/usr/bin/env bash
# The A1 slice gate (multi-user lane L3): runs every step of a manifest (step<TAB>command), one after another in the
# repo root, each to its own log, whatever an earlier step did. The run is red (exit 1) when any step exits non-zero or
# when the manifest holds no step, when a step has no command, or when the summary cannot be written or does not match what
# this run did; the summary names each failed step and its exit code. The Postgres parity files,
# CLI parity and the served parity set (scripts/run-rust-served-set.sh) are separate gates.
#
# Usage: scripts/run-a1-slice-gates.sh [manifest]   (default: scripts/a1-slice-gates.tsv)
#   GBRAIN_TEST_RUST_ENGINE_ADDON  the Rust addon the guard and serial steps load (the steps need it)
#   A1_SLICE_GATES_LOG_DIR         per-step logs and summary.tsv (default: a new directory under ${TMPDIR:-/tmp})
set -uo pipefail
MANIFEST="${1:-scripts/a1-slice-gates.tsv}"
if [ ! -f "$MANIFEST" ]; then echo "::error::manifest $MANIFEST does not exist"; exit 2; fi
A1_SLICE_GATES_LOG_DIR="${A1_SLICE_GATES_LOG_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/gbrain-a1-gates.XXXXXX")}"
export A1_SLICE_GATES_LOG_DIR
mkdir -p "$A1_SLICE_GATES_LOG_DIR"
summary="$A1_SLICE_GATES_LOG_DIR/summary.tsv"
# The verdict is kept in shell state, not read back from the summary alone: a summary that cannot be written (or one
# an earlier run left behind) must not turn a failed step green. A summary error is red.
ran=0
red=0
bad=0
if ! : > "$summary"; then echo "::error::the A1 slice gate cannot write $summary"; bad=1; fi
while IFS=$'\t' read -r step cmd || [ -n "$step" ]; do
  case "$step" in ''|'#'*|step) continue ;; esac
  ran=$((ran + 1))
  if [ -z "$cmd" ]; then
    echo "::error::A1 slice gate step $step has no command"
    rc=1
    : > "$A1_SLICE_GATES_LOG_DIR/$step.log" 2>/dev/null || true
  else
    bash -c "$cmd" > "$A1_SLICE_GATES_LOG_DIR/$step.log" 2>&1 < /dev/null
    rc=$?
  fi
  if [ "$rc" -ne 0 ]; then
    red=$((red + 1))
    echo "::error::A1 slice gate step $step failed (exit $rc)"
  fi
  if ! printf '%s\t%s\n' "$step" "$rc" >> "$summary"; then echo "::error::the A1 slice gate cannot append to $summary"; bad=1; fi
  echo "$step rc=$rc"
done < "$MANIFEST"
if [ "$ran" -eq 0 ]; then echo "::error::the A1 slice gate ran no step"; exit 1; fi
# The summary must hold exactly the rows this run wrote, with the failures this run counted.
rows=$(wc -l < "$summary" 2>/dev/null | tr -d ' ') || rows=""
written=$(awk -F'\t' '$2 != "0"' "$summary" 2>/dev/null | wc -l | tr -d ' ') || written=""
if [ "$rows" != "$ran" ] || [ "$written" != "$red" ]; then echo "::error::the A1 slice gate summary $summary does not match the steps this run made"; bad=1; fi
echo "A1 slice gate: ran $ran of $ran steps, $red red (logs: $A1_SLICE_GATES_LOG_DIR)"
[ "$red" -eq 0 ] && [ "$bad" -eq 0 ]
