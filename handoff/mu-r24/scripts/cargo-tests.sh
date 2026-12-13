#!/usr/bin/env bash
# cargo test for gbrain-store and gbrain-napi at the head, in the one shared target dir.
# Debuginfo off: with it, gbrain-store's 289 integration test binaries filled the 98G /code disk (81G of debug/).
# A guard stops the run if /code passes 95%.
cd /code/garrytan/gbrain/rust || exit 2
export CARGO_TARGET_DIR=$PWD/target CARGO_PROFILE_DEV_DEBUG=0
guard() {
  while sleep 30; do
    u=$(df --output=pcent /code | tail -1 | tr -dc 0-9)
    if [ "$u" -ge 95 ]; then echo "DISK $u% - stopping"; pkill -f "cargo test -j 3 -p gbrain"; return; fi
  done
}
guard & G=$!
cargo clippy --all-targets --locked -j 3 -- -D warnings > /var/tmp/r24/logs/clippy.log 2>&1; echo "clippy rc=$?"
cargo test -j 3 -p gbrain-store > /var/tmp/r24/logs/cargo-store-full.log 2>&1; echo "store rc=$?"
grep -E '^test result' /var/tmp/r24/logs/cargo-store-full.log | awk '{p+=$4; f+=$6; n++} END {print "store targets",n,"pass",p,"fail",f}'
cargo test -j 3 -p gbrain-napi > /var/tmp/r24/logs/cargo-napi-full.log 2>&1; echo "napi rc=$?"
grep -E '^test result' /var/tmp/r24/logs/cargo-napi-full.log | awk '{p+=$4; f+=$6; n++} END {print "napi targets",n,"pass",p,"fail",f}'
kill $G 2>/dev/null
df -h /code | tail -1
