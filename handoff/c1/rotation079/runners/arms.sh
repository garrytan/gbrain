#!/usr/bin/env bash
# usage: arms.sh <label> <test files...>; runs each arm, writes /var/tmp/c1r3/arms-<label>-<arm>.txt
label=$1; shift
cd /code/wt/carry
export PATH=$HOME/.bun/bin:$PATH TMPDIR=/var/tmp GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1
for arm in pglite pg17 pg16; do
  case $arm in pglite) url=;; pg17) url=postgresql://postgres@127.0.0.1:55432/gbrain_c1_test;; pg16) url=postgresql://postgres@127.0.0.1:55433/gbrain_c1_test;; esac
  out=/var/tmp/c1r3/arms-$label-$arm.txt
  if [ -n "$url" ]; then DATABASE_URL=$url GBRAIN_TEST_ALLOW_DATABASE_URL=1 timeout 900 bun test "$@" > $out 2>&1; else env -u DATABASE_URL timeout 900 bun test "$@" > $out 2>&1; fi
  rc=$?
  echo "$arm rc=$rc $(grep -E '^ *[0-9]+ (pass|fail|skip)' $out | tr '\n' ' ')"
done
