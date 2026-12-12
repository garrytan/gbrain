cd /var/tmp/p8/wt/rust; L=/var/tmp/p8/logs/audit/l4
flock /var/tmp/p8/cargo.lock env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0 cargo test -p gbrain-store --test jobs > $L/rust-red.log 2>&1; echo rust rc=$?; grep -E "^error|test result|panicked" $L/rust-red.log | head -5
cd ..; D=gbrain_test_p8_l4_r2; docker exec p8-pg-pin psql -U postgres -qc "DROP DATABASE IF EXISTS $D" -c "CREATE DATABASE $D" >/dev/null 2>&1; docker exec p8-pg-pin psql -U postgres -d $D -qc "CREATE EXTENSION IF NOT EXISTS vector"
PGURL=postgresql://postgres:postgres@127.0.0.1:5442/$D bash /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-audit.node $L/3arm-red.log test/engine-parity/cycle-locks.test.ts
