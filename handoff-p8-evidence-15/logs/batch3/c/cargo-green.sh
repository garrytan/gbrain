cd /var/tmp/p8/wt/rust
L=/var/tmp/p8/logs/batch3/c
E="env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0"
flock /var/tmp/p8/cargo.lock $E cargo test -p gbrain-store --lib > $L/cargo-lib.log 2>&1; echo "lib rc=$?" > $L/cargo-green.rc
for t in mention_state page_body page_purge_sweep derivation_purge_record purge_version_bodies; do
  flock /var/tmp/p8/cargo.lock $E cargo test -p gbrain-store --test $t > $L/cargo-$t.log 2>&1; echo "$t rc=$?" >> $L/cargo-green.rc
done
echo finished >> $L/cargo-green.rc
