#!/bin/bash
set -u
D=/var/tmp/p8/logs/b3clippy; mkdir -p $D
C="env CARGO_TARGET_DIR=/var/tmp/p8/b3-target CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_PROFILE_TEST_DEBUG=line-tables-only CARGO_INCREMENTAL=0"
cd /var/tmp/p8/wt-b3clippy/rust
cargo fmt --check > $D/fmt.log 2>&1; echo "fmt rc=$?"
nice $C cargo clippy --all-targets --all-features --locked -- -D warnings > $D/clippy.log 2>&1; echo "clippy rc=$?"; grep -aE '^(warning|error)' $D/clippy.log | sort | uniq -c
nice $C cargo test -p gbrain-store --locked --test jobs -- --format=pretty --color=never > $D/jobs.log 2>&1; echo "jobs rc=$?"; grep -a 'test result\|lease\|ttl' $D/jobs.log
nice $C cargo test -p gbrain-store --locked --lib jobs:: -- --format=pretty --color=never > $D/lib-jobs.log 2>&1; echo "lib-jobs rc=$?"; grep -a 'test result' $D/lib-jobs.log
nice $C cargo test -p gbrain-store --locked --test key_registry > $D/key-registry.log 2>&1; echo "key_registry-at-batch3+fix rc=$?"; grep -a 'test result\|found no' $D/key-registry.log
echo ALL-DONE
