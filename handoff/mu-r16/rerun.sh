#!/usr/bin/env bash
# usage: rerun.sh <tag> <listfile>  -> /var/tmp/mu16/<tag>.summary (file arm rc pass fail)
# pglite runs 4 at a time for non-serial files; serial files, pg and embedded run one at a time.
tag=$1; list=$2; cd ${WT:-/code/garrytan/gbrain}
D=/var/tmp/mu16/rr-$tag; mkdir -p $D; out=/var/tmp/mu16/$tag.summary; : > $out
DB='postgres://ubuntu:local-test-cluster@127.0.0.1:5432/gbrain_test'
ADDON=${ADDON:-/code/garrytan/gbrain/rust/target/addon/gbrain_engine.linux-x64-glibc.node}
one() { # arm file
  local a=$1 f=$2 log=$D/$(echo $2 | tr / _)-$1.log
  case $a in
    pglite) env -u DATABASE_URL -u GBRAIN_TEST_BACKEND bun test ./$f >$log 2>&1;;
    pg) env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_BACKEND=postgres bun test ./$f >$log 2>&1;;
    embedded) env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON bun test ./$f >$log 2>&1;;
  esac
  local rc=$?
  echo "$f $a $rc $(grep -E '^ *[0-9]+ pass' $log | awk '{print $1}') $(grep -E '^ *[0-9]+ fail' $log | awk '{print $1}')" >> $out
}
export -f one; export D out DB ADDON
grep -v serial $list | xargs -P4 -I{} bash -c 'one pglite {}'
for f in $(grep serial $list); do one pglite $f; done
for f in $(grep -xFf $list test/postgres-unit-arms.txt); do one pg $f; done
for f in $(grep engine-parity/ $list); do one embedded $f; done
echo DONE >> $out
