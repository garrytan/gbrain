#!/bin/bash
# proofrun3.sh <round>: section 11 runtime proof over three lanes (path lane first), lanes from rounds/<round>/lanes.txt
R=/var/tmp/trunk2/r5; D=$R/rounds/$1
export PROOF_IDS="5.1g 5.1h 5.1i C1-proof"
i=0; while read -r ids; do
  n=$(echo A B C | cut -d' ' -f$((i+1)))
  bash $R/cutter/runproof3.sh lane$n $D $D/cut-plan.json $ids > $D/lane$n.log 2>&1 &
  i=$((i+1)); sleep 60
done < $D/lanes.txt
wait
