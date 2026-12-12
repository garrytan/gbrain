cd /var/tmp/p8/wt/rust; L=/var/tmp/p8/logs/audit/l4
flock /var/tmp/p8/cargo.lock env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0 cargo test -p gbrain-store --test jobs > $L/rust-green.log 2>&1; echo rust rc=$?; grep -E "^error|test result|panicked" $L/rust-green.log | head -5
flock /var/tmp/p8/cargo.lock env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0 cargo test -p gbrain-store --lib > $L/rust-lib.log 2>&1; echo lib rc=$?; grep -E "test result" $L/rust-lib.log | tail -2
cd ..; flock /var/tmp/p8/cargo.lock bun run rust:build > $L/build.log 2>&1; echo build rc=$?; cp rust/target/addon/gbrain_engine.linux-x64-glibc.node /var/tmp/p8/addons/p8-audit.node
D=gbrain_test_p8_l4_g; docker exec p8-pg-pin psql -U postgres -qc "DROP DATABASE IF EXISTS $D" -c "CREATE DATABASE $D" >/dev/null 2>&1; docker exec p8-pg-pin psql -U postgres -d $D -qc "CREATE EXTENSION IF NOT EXISTS vector"
PGURL=postgresql://postgres:postgres@127.0.0.1:5442/$D bash /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-audit.node $L/3arm-green.log test/engine-parity/cycle-locks.test.ts
grep "arm\]" $L/3arm-green.log
