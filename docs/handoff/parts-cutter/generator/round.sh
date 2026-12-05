#!/bin/bash
# round.sh <round-name> <id>...: place, plan, then cut + typecheck + attribute each id over two lanes.
set -u
export PATH=$HOME/.bun/bin:$PATH CUT_TYPESCRIPT=/var/tmp/trunk2/ms7/node_modules/typescript/lib/typescript.js
R=/var/tmp/trunk2/r4; RN=$1; shift
D=$R/rounds/$RN; mkdir -p $D
cd $R && PYTHONHASHSEED=0 python3 -I cutter/place.py . ${CAP:-4900} > $D/place.out && python3 -I cutter/makeplan.py . 3547379d0670ff71df8775c9c3dfab4e572453ad 5e789287d62c5bfdacd4acda368f11c59a6c72e6 $D/cut-plan.json > /dev/null || exit 1
cp $R/placement.json $D/placement.json
lane() {
  local L=$1; shift
  for id in "$@"; do
    ( cd /var/tmp/trunk2/ms7 && bun $R/cutter/cut.ts "$id" --out $L --plan $D/cut-plan.json ) > $D/$id.cut 2>&1 || { echo "$id CUTFAIL" >> $D/summary.txt; continue; }
    ln -sfn /var/tmp/trunk2/ms7/node_modules $L/node_modules
    local s=$(date +%s)
    ( cd $L && node --max-old-space-size=12288 node_modules/typescript/bin/tsc --noEmit --incremental --tsBuildInfoFile $L.tsbuildinfo ) > $D/$id.tsc 2>&1
    local rc=$?
    ( cd $R && bun cutter/attrib2.ts . $D/cut-plan.json $id $L $D/$id.tsc $D/$id.edges ) > $D/$id.attr 2>&1
    echo "$id rc=$rc errors=$(grep -c 'error TS' $D/$id.tsc) secs=$(( $(date +%s) - s )) $(cat $D/$id.attr)" >> $D/summary.txt
  done
}
n=$#; half=$(( (n + 1) / 2 ))
lane $R/laneA "${@:1:$half}" & lane $R/laneB "${@:$((half+1))}" & wait
cat $D/*.edges 2>/dev/null | sort -u > $D/new-edges.tsv
cat $D/summary.txt
