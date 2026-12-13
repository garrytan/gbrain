#!/usr/bin/env bash
# usage: WT=<wt> served.sh <tag>  -> served env and config sets with the addon
mkdir -p /var/tmp/r23/s
cd ${WT:?}; ADDON=${ADDON:-/code/garrytan/gbrain/rust/target/addon/gbrain_engine.linux-x64-glibc.node}
export GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON RUST_SERVED_SET_JOBS=${J:-2}
for r in env config; do RUST_SERVED_SET_LOG_DIR=/var/tmp/r23/s/served-$1-$r bash scripts/run-rust-served-set.sh $r > /var/tmp/r23/s/served-$1-$r.out 2>&1; echo "$r rc=$?"; tail -1 /var/tmp/r23/s/served-$1-$r.out; done
