#!/usr/bin/env bash
# usage: WT= DB= ADDON= rerun-help.sh <tag> <list> pgrev|embedded  -> appends to /var/tmp/r20/s/<tag>.summary, skipping done files
tag=$1; list=$2; mode=$3; cd ${WT:?}
D=/var/tmp/r20/s/rr-$tag; out=/var/tmp/r20/s/$tag.summary
ADDON=${ADDON:-/var/tmp/r20/addon-base/gbrain_engine.linux-x64-glibc.node}
one() {
  grep -q "^$2 $1 " $out && return 0
  local a=$1 f=$2 log=$D/$(echo $2 | tr / _)-$1.log
  case $a in
    pg) env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_BACKEND=postgres timeout 900 bun test ./$f >$log 2>&1;;
    embedded) env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON timeout 900 bun test ./$f >$log 2>&1;;
  esac
  local rc=$?
  grep -q "^$f $a " $out && return 0
  echo "$f $a $rc $(grep -E '^ *[0-9]+ pass' $log | awk '{print $1}') $(grep -E '^ *[0-9]+ fail' $log | awk '{print $1}')" >> $out
}
case $mode in
  pgrev) for f in $(grep -xFf $list test/postgres-unit-arms.txt | tac); do one pg $f; done;;
  embedded) for f in $(grep engine-parity/ $list); do one embedded $f; done;;
  embrev) for f in $(grep engine-parity/ $list | tac); do one embedded $f; done;;
  pgshuf) for f in $(grep -xFf $list test/postgres-unit-arms.txt | shuf --random-source=<(yes)); do one pg $f; done;;
esac
echo "HELPER-DONE $mode" >> /var/tmp/r20/s/$tag.helper
