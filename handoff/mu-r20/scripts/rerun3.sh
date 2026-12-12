#!/usr/bin/env bash
# usage: WT=<wt> MODE=pglite|pg|emb SHARD=i N=n DB=... rerun3.sh <tag> <listfile>
tag=$1; list=$2; cd ${WT:?set WT}
D=/var/tmp/r20/s/rr-$tag; mkdir -p $D
out=/var/tmp/r20/s/$tag.summary; [ "$MODE" = pglite ] || out=/var/tmp/r20/s/$tag-$MODE-$SHARD.summary; touch $out
ADDON=${ADDON:-/var/tmp/r20/addon-base/gbrain_engine.linux-x64-glibc.node}
one() {
  grep -q "^$2 $1 " $out && return 0
  local a=$1 f=$2 log=$D/$(echo $2 | tr / _)-$1.log
  case $a in
    pglite) env -u DATABASE_URL -u GBRAIN_TEST_BACKEND timeout 900 bun test ./$f >$log 2>&1;;
    pg) env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_BACKEND=postgres timeout 900 bun test ./$f >$log 2>&1;;
    embedded) env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON timeout 900 bun test ./$f >$log 2>&1;;
  esac
  local rc=$?
  echo "$f $a $rc $(grep -E '^ *[0-9]+ pass' $log | awk '{print $1}') $(grep -E '^ *[0-9]+ fail' $log | awk '{print $1}')" >> $out
}
export -f one; export D out DB ADDON
shard() { awk -v s=$SHARD -v n=$N 'NR%n==s'; }
case $MODE in
  pglite) grep -v serial $list | xargs -P${P:-3} -I{} bash -c 'one pglite {}'; for f in $(grep serial $list); do one pglite $f; done;;
  pg) for f in $(grep -xFf $list test/postgres-unit-arms.txt | shard); do one pg $f; done;;
  emb) for f in $(grep engine-parity/ $list | shard); do one embedded $f; done;;
esac
echo DONE >> $out
