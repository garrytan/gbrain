#!/bin/bash
# Copied from the Rust trunk session for the handoff. Local paths were replaced by variables.
# Set these before use (none are secrets):
#   SCRIPTS            this directory (docs/handoff/scripts)
#   WORKTREE           the gbrain checkout under test (was the r234b worktree)
#   WORKTREE_NAME      its directory name; CARGO_TARGET_DIR is one subdirectory per worktree
#   CARGO_TARGET_ROOT  parent dir for per-worktree cargo target dirs
#   REPO               a gbrain checkout used for read-only git queries
#   BUN_BIN            directory holding bun >= 1.4.4
#   CARGO_LOCK, BUN_LOCK  flock files that serialize cargo and bun work on one machine
#   LOG_DIR, TOUCH_LIST, OUT, ADAPTER_VERSION_OF_REF  see the script that uses each
# R234 TS lane: master rust-engine.yml addon lanes, touch list, shadow-follow pglite, typecheck, verify (r234-ts.sh)
bash "$SCRIPTS/r234d-ts.sh"
L="$LOG_DIR"
cat $L/touch.log $L/pool/*.log $L/shadow.log | grep -E '^\(fail\)|^ *[0-9]+ (pass|fail|skip)$|^Ran [0-9]+ tests'
cat $L/summary.txt
grep -q '^done$' $L/summary.txt || exit 1
grep -E 'rc=[1-9]|bad=[1-9]|fail=[1-9]' $L/summary.txt && exit 1
exit 0
