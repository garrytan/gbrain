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
# R234b Rust lane: fmt, clippy -D warnings, cargo test, cargo deny (output on stdout)
. "$SCRIPTS/r234d-env.sh"; cd "$WORKTREE"/rust || exit 9
cargo fmt --check || exit 1
nice -n 15 flock "$CARGO_LOCK" cargo clippy --all-targets --locked -- -D warnings 2>&1 | tail -3; [ ${PIPESTATUS[0]} -eq 0 ] || exit 1
nice -n 15 flock "$CARGO_LOCK" cargo test --locked 2>&1 | grep -E '^(test result|running|error|failures:|---- )'; rc=${PIPESTATUS[0]}; [ $rc -eq 0 ] || exit $rc
cargo-deny deny check licenses bans sources advisories 2>&1 | tail -3; exit ${PIPESTATUS[0]}
