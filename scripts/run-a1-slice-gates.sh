#!/usr/bin/env bash
# The A1 slice gate (multi-user lane L3): runs every step of a manifest (step<TAB>command), one after another in the
# repo root, each to its own log, whatever an earlier step did. The run is red (exit 1) when any step exits non-zero or
# when the manifest holds no step; the summary names each failed step and its exit code. The Postgres parity files,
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
: > "$summary"
while IFS=$'\t' read -r step cmd || [ -n "$step" ]; do
  case "$step" in ''|'#'*|step) continue ;; esac
  bash -c "$cmd" > "$A1_SLICE_GATES_LOG_DIR/$step.log" 2>&1 < /dev/null
  rc=$?
  printf '%s\t%s\n' "$step" "$rc" >> "$summary"
  echo "$step rc=$rc"
done < "$MANIFEST"
ran=$(wc -l < "$summary" | tr -d ' ')
red=$(awk -F'\t' '$2 != "0"' "$summary" | wc -l | tr -d ' ')
if [ "$ran" -eq 0 ]; then echo "::error::the A1 slice gate ran no step"; exit 1; fi
awk -F'\t' '$2 != "0" { printf "::error::A1 slice gate step %s failed (exit %s)\n", $1, $2 }' "$summary"
echo "A1 slice gate: ran $ran of $ran steps, $red red (logs: $A1_SLICE_GATES_LOG_DIR)"
[ "$red" -eq 0 ]
