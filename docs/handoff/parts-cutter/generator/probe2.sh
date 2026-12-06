#!/bin/bash
# probe2.sh <lane> <out.tsv> <plan> "<ids>" <test>...: run the given parity tests (Rust arm, addon required, tally regenerate
# mode) on each listed cut in laneX, reusing the proof's cached addon for that cut's rust/ tree (a cut with no
# cached addon is skipped). Appends "id<TAB>file<TAB>pass<TAB>fail" rows. Scratch only: never commits.
set -u
export PATH=$HOME/.bun/bin:$PATH CUT_TYPESCRIPT=/var/tmp/trunk2/ms7/node_modules/typescript/lib/typescript.js
LN=$1; R=/var/tmp/trunk2/r5; L=$R/$1; OUT=$2; PLAN=$3; IDS=$4; shift 4
ADDONS=/var/tmp/trunk-target/r5-addons; M=e5bdba554e633c1412118a60ae6ca473e8baa35b
export TMPDIR=/var/tmp/trunk2/s8tmp; umask 022
for id in $IDS; do
  git -C $L checkout -q -f --detach $M && git -C $L clean -fdq
  ( cd /var/tmp/trunk2/ms8 && bun $R/cutter/cut.ts "$id" --out "$L" --plan "$PLAN" ) > $OUT.$id.cut 2>&1 || { echo -e "$id\tCUTFAIL" >> $OUT; continue; }
  ln -sfn /var/tmp/trunk2/ms7/node_modules "$L/node_modules"
  rh=$(cd "$L" && find rust -path rust/target -prune -o -type f \( -name '*.rs' -o -name 'Cargo.*' -o -name '*.toml' \) -print0 | sort -z | xargs -0 sha1sum | sha1sum | cut -c1-16)
  [ -f $ADDONS/$rh.node ] || { echo -e "$id\tNOADDON\t$rh" >> $OUT; continue; }
  mkdir -p $L/rust/target/addon && cp $ADDONS/$rh.node $L/rust/target/addon/gbrain_engine.linux-x64-glibc.node   # as runproof does: some paths load the in-tree addon
  for t in "$@"; do
    [ -f "$L/$t" ] || { echo -e "$id\t$t\tABSENT" >> $OUT; continue; }
    ( cd $L && GBRAIN_TEST_PARITY_TALLY_OUT=/var/tmp/trunk2/s8tmp/probe-$LN.tally GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=$ADDONS/$rh.node timeout 600 bun test --timeout 120000 "$t" ) > $OUT.$id.$(basename $t).log 2>&1
    echo -e "$id\t$t\t$(grep -Eo '^ *[0-9]+ pass' $OUT.$id.$(basename $t).log | tr -d ' ')\t$(grep -Eo '^ *[0-9]+ fail' $OUT.$id.$(basename $t).log | tr -d ' ')" >> $OUT
  done
done
