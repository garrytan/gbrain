#!/usr/bin/env bash
cd /var/tmp/r18/base; DB=postgres://ubuntu:local-test-cluster@127.0.0.1:5432/gbrain_test_b
ADDON=/var/tmp/r18/addon/gbrain_engine.linux-x64-glibc.node; O=/var/tmp/r18/s/base-pg; mkdir -p $O; : > $O/sum
for f in "$@"; do log=$O/$(echo $f | tr / _).log
 env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_BACKEND=postgres GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON timeout 900 bun test ./$f >$log 2>&1
 echo "$f pg-base $? $(grep -E '^ *[0-9]+ pass' $log | awk '{print $1}') $(grep -E '^ *[0-9]+ fail' $log | awk '{print $1}')" >> $O/sum; done
