#!/usr/bin/env bash
# usage: base-cmp.sh <redlist "file arm"> -> appends "file arm rc pass fail" to /var/tmp/r22/s/base-cmp.summary, run at wt-base with the base addon
cd /var/tmp/r22/wt-base || exit 1
D=/var/tmp/r22/s/rr-base; mkdir -p $D; out=/var/tmp/r22/s/base-cmp.summary; touch $out
ADDON=/var/tmp/r22/addon-base/gbrain_engine.linux-x64-glibc.node
DB=postgres://ubuntu:local-test-cluster@127.0.0.1:5432/gbrain_rr_test_base
while read f a; do
  grep -q "^$f $a " $out && continue
  [ -f "$f" ] || { echo "$f $a absent-at-base" >> $out; continue; }
  log=$D/$(echo $f | tr / _)-$a.log
  case $a in
    pglite) env -u DATABASE_URL -u GBRAIN_TEST_BACKEND timeout 900 bun test ./$f >$log 2>&1;;
    pg) env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_BACKEND=postgres timeout 900 bun test ./$f >$log 2>&1;;
    embedded) env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON timeout 900 bun test ./$f >$log 2>&1;;
  esac
  echo "$f $a $? $(grep -E '^ *[0-9]+ pass' $log | awk '{print $1}') $(grep -E '^ *[0-9]+ fail' $log | awk '{print $1}')" >> $out
done < $1
