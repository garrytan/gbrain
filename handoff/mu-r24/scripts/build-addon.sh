#!/usr/bin/env bash
# usage: build-addon.sh <worktree> <outdir>  -> release addon of <worktree>'s rust sources, built in the ONE shared target dir,
# copied to <outdir>/gbrain_engine.linux-x64-glibc.node. Debuginfo off.
set -e
WT=${1:?worktree}; OUT=${2:?outdir}; mkdir -p "$OUT"
cd "$WT/rust"
export CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_RELEASE_DEBUG=0
exec 9>/var/tmp/r24/addon.lock; flock 9
cargo build --release -p gbrain-napi --target x86_64-unknown-linux-gnu --target-dir /code/garrytan/gbrain/rust/target
cp /code/garrytan/gbrain/rust/target/x86_64-unknown-linux-gnu/release/libgbrain_napi.so "$OUT/gbrain_engine.linux-x64-glibc.node.tmp"
mv "$OUT/gbrain_engine.linux-x64-glibc.node.tmp" "$OUT/gbrain_engine.linux-x64-glibc.node"
echo "built $OUT/gbrain_engine.linux-x64-glibc.node"; df -h /code | tail -1
