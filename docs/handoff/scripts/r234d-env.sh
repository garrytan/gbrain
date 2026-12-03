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
export PATH=$BUN_BIN:$HOME/.cargo/bin:$PATH
export CARGO_TARGET_DIR=$CARGO_TARGET_ROOT/$WORKTREE_NAME DEBUG=0 CARGO_INCREMENTAL=0 CARGO_BUILD_JOBS=3 CARGO_TERM_COLOR=never CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_PROFILE_TEST_DEBUG=line-tables-only
export NODE_OPTIONS=--max-old-space-size=12288
