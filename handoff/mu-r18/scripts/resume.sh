#!/usr/bin/env bash
# resume rerun: remaining pg files and the embedded arm, appended to head.summary
cd /var/tmp/r18/red; list=/var/tmp/r18/r18-rerun-files.txt
D=/var/tmp/r18/s/rr-head; out=/var/tmp/r18/s/head.summary
DB=postgres://ubuntu:local-test-cluster@127.0.0.1:5432/gbrain_test
ADDON=/var/tmp/r18/addon/gbrain_engine.linux-x64-glibc.node
one() {
  local a=$1 f=$2 log=$D/$(echo $2 | tr / _)-$1.log
  case $a in
    pg) env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_BACKEND=postgres timeout 900 bun test ./$f >$log 2>&1;;
    embedded) env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON timeout 900 bun test ./$f >$log 2>&1;;
  esac
  local rc=$?
  echo "$f $a $rc $(grep -E '^ *[0-9]+ pass' $log | awk '{print $1}') $(grep -E '^ *[0-9]+ fail' $log | awk '{print $1}')" >> $out
}
for f in $(grep -xFf $list test/postgres-unit-arms.txt); do grep -q "^$f pg " $out || one pg $f; done
for f in $(grep engine-parity/ $list); do grep -q "^$f embedded " $out || one embedded $f; done
echo DONE >> $out
