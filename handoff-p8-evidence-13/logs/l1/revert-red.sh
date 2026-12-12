set -u
cd /var/tmp/p8/wt; L=/var/tmp/p8/logs/audit/l1; B=/var/tmp/p8/audit-bak/l1
# R1: Rust check removed -> Rust test red
git show HEAD:rust/crates/gbrain-store/src/link_queries.rs > rust/crates/gbrain-store/src/link_queries.rs
(cd rust && flock /var/tmp/p8/cargo.lock env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0 cargo test -p gbrain-store --test link_queries > $L/revert-red-rust.log 2>&1; echo "R1 rust rc=$? $(grep 'test result' $L/revert-red-rust.log)")
cp $B/link_queries.rs rust/crates/gbrain-store/src/link_queries.rs
# R2: adapter check removed, addon without the Rust check -> 3-arm red
git show HEAD:src/core/rust-engine/store-members/link-queries.ts > src/core/rust-engine/store-members/link-queries.ts
for A in p8-11466 p8-audit; do D=gbrain_test_p8_l1_rr_${A#p8-}; D=${D//-/_}
docker exec p8-pg-pin psql -U postgres -qc "DROP DATABASE IF EXISTS $D" -c "CREATE DATABASE $D" >/dev/null 2>&1; docker exec p8-pg-pin psql -U postgres -d $D -qc "CREATE EXTENSION IF NOT EXISTS vector"
PGURL=postgresql://postgres:postgres@127.0.0.1:5442/$D bash /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/$A.node $L/revert-red-adapter-$A.log test/engine-parity/derived-link-options.test.ts | head -8; echo "R2 adapter-reverted addon=$A done"
docker exec p8-pg-pin psql -U postgres -qc "DROP DATABASE IF EXISTS $D" ; done
cp $B/link-queries.ts src/core/rust-engine/store-members/link-queries.ts
git diff | cmp - $B/fix.patch && echo restored-ok
