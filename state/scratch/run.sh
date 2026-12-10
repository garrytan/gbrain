#!/bin/bash
# usage: run.sh <dir> <label> <testfile> [extra bun test args]  -> runs pglite and pg arms, logs to /var/tmp/w11321/logs
dir=$1; label=$2; f=$3; shift 3
mkdir -p /var/tmp/w11321/logs
cd "$dir"
env -u DATABASE_URL bun test "$f" "$@" > /var/tmp/w11321/logs/$label-pglite.txt 2>&1; a=$?
DATABASE_URL="postgres://postgres:x@127.0.0.1:5550/gbrain_test" GBRAIN_TEST_ALLOW_DATABASE_URL=1 bun test "$f" "$@" > /var/tmp/w11321/logs/$label-pg.txt 2>&1; b=$?
for e in pglite pg; do echo "== $label-$e: $(grep -E '^ *[0-9]+ (pass|fail|skip)' /var/tmp/w11321/logs/$label-$e.txt | tr '\n' ' ')"; done
echo "rc pglite=$a pg=$b"
