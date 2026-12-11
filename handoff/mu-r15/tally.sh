#!/usr/bin/env bash
# usage: tally.sh <out-file> [managed]   runs each new parity file on the embedded Rust arm with the tally writer on
cd ${WT:-/var/tmp/wt-mu15}
out=$1; : > $out
DB='postgres://ubuntu:local-test-cluster@127.0.0.1:5432/gbrain_test'
ADDON=/var/tmp/mu15/base-addon/gbrain_engine.linux-x64-glibc.node
M=""; [ "$2" = managed ] && M="GBRAIN_TEST_RUST_MANAGED=1"
for f in hidden-citation-as-preview-reads hidden-citation-bullet-forms hidden-citation-entity-link-count hidden-citation-explain-crag hidden-citation-referrer-cut hidden-citation-saved-facts-withheld hidden-citation-saved-facts hidden-citation-search-meta hidden-citation-trimmed-rows; do
  env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON $M GBRAIN_TEST_PARITY_TALLY_OUT=$out bun test ./test/engine-parity/$f.test.ts > /var/tmp/mu15/tally-$2-$f.log 2>&1
  echo "$f rc=$? $(grep -E '^ *[0-9]+ (pass|fail)' /var/tmp/mu15/tally-$2-$f.log | tr -s ' \n' ' ')"
done
cat $out
