#!/bin/bash
# usage: receipt-check.sh <gate outdir>. Exits 1 and names each problem when the receipt shows any failure,
# even if a step wrote rc=0 (10d: read the receipt, not rc.txt alone).
O=${1:?}; bad=0
say() { echo "receipt: $*"; bad=1; }
grep -E ' rc=' $O/rc.txt | grep -v '^overall ' | grep -vqE ' rc=0$' && say "a step rc is non-zero: $(grep -v '^overall ' $O/rc.txt | grep -vE ' rc=0$' | tr '\n' ' ')"
f=$(grep -E '^FILES ' $O/gate.out)
[ -n "$f" ] || say "gate printed no FILES line"
[ -n "$f" ] && { echo "$f" | grep -qE "NONZERO \[\]$" || say "gate NONZERO list is not empty: ${f#*NONZERO }"; }
[ -n "$f" ] && { echo "$f" | grep -qE "'fail': 0," || say "gate fail total is not 0"; }
gp=$(grep -cE '^ *[0-9]+ pass$' $O/guards.out); [ "$gp" -ge 1 ] || say "guards printed no pass line"
gf=$(grep -E '^ *[0-9]+ fail$' $O/guards.out | awk '{s+=$1} END {print s+0}'); [ "$gf" = 0 ] || say "guards fail=$gf"
s=$(awk '/^start_tree/{print $2}' $O/trees.txt); e=$(awk '/^end_tree/{print $2}' $O/trees.txt)
[ -n "$s" ] && [ "$s" = "$e" ] || say "tree moved or missing: $s -> $e"
[ $bad = 0 ] && echo "receipt: clean"
exit $bad
