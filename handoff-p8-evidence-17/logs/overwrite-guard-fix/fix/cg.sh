#!/bin/bash
# usage: cg.sh <worktree> <shell command run from <worktree>>  -- holds the cargo lock, touches this
# worktree's Rust sources first so the shared target dir rebuilds THIS tree.
W=$1; shift
cd "$W" || exit 99
flock /var/tmp/p8/cargo.lock bash -c "find rust/crates -name '*.rs' -exec touch {} + && $*"
