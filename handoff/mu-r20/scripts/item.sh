#!/usr/bin/env bash
# usage: WT=<wt> item.sh <tag> <fix-commit> "<test files>" [arms...]
# red: at fix^ (test present, fix absent); green: at fix; revert: fix reversed at fix. Tally/lane files from HEADREF.
cd ${WT:?}; tag=$1; fix=$2; files=$3; shift 3; arms="$*"
HEADREF=${HEADREF:-9feab09a97}
over(){ git checkout -q $HEADREF -- test/engine-parity/rust-tally.tsv test/engine-parity/rust-managed-tally.tsv test/engine-parity/rust-served-set.tsv 2>/dev/null; }
run(){ st=$1; for f in $files; do for a in $arms; do
  case $f in test/engine-parity/*) ;; *) case $a in pglite|pg) ;; *) continue;; esac;; esac
  WT=$PWD LOGDIR=/var/tmp/r20/logs/items /var/tmp/r20/scripts/arms.sh "$tag-$st-$(basename $f .test.ts)" $f $a; done; done; }
reset(){ git checkout -q -- . ; git clean -fq -- test src scripts >/dev/null 2>&1; }
reset; git checkout -q --detach $fix^ || exit 9; over; run red
reset; git checkout -q --detach $fix || exit 9; over; run green
git show $fix -- src scripts | git apply -R || { echo "$tag revert apply failed"; exit 8; }; run revert
reset; echo "$tag ITEMDONE"
