cd /var/tmp/p8/wt; L=/var/tmp/p8/logs/audit/l4
cp rust/crates/gbrain-store/src/jobs.rs $L/jobs.fixed.rs
cp /var/tmp/p8/audit-bak/l4/jobs.rs rust/crates/gbrain-store/src/jobs.rs
cd rust; flock /var/tmp/p8/cargo.lock env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0 cargo test -p gbrain-store --test jobs > $L/rust-revert-red.log 2>&1; echo revert rc=$?; grep -E "test result|panicked" $L/rust-revert-red.log | head -3
cd ..; cp $L/jobs.fixed.rs rust/crates/gbrain-store/src/jobs.rs; cmp $L/jobs.fixed.rs rust/crates/gbrain-store/src/jobs.rs && echo restored
D=gbrain_test_p8_n193_r; docker exec p8-pg-pin psql -U postgres -qc "DROP DATABASE IF EXISTS $D" -c "CREATE DATABASE $D" >/dev/null 2>&1; docker exec p8-pg-pin psql -U postgres -d $D -qc "CREATE EXTENSION IF NOT EXISTS vector"
PGURL=postgresql://postgres:postgres@127.0.0.1:5442/$D bash /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-audit.node /var/tmp/p8/logs/audit/n193/3arm-red.log test/engine-parity/exact-identity-nul.test.ts
grep -E "arm\]|^\(fail|TOTAL" /var/tmp/p8/logs/audit/n193/3arm-red.log
