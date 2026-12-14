#!/bin/bash
# Gate runner. 10d: exits non-zero when any step rc is non-zero, the gate receipt lists a NONZERO file,
# the guards report a fail, or the tree moved. Writes "overall rc=N" as the last line of rc.txt.
O=${O:?};  rm -rf $O; mkdir -p $O
echo "start_tree $(/var/tmp/j14/runners/treehash.sh)" > $O/trees.txt
bash /var/tmp/j14/runners/gate.sh $O/gate $(cat ${EXTRAS:-/var/tmp/j14/runners/extras.txt}) > $O/gate.out 2>&1; echo "gate rc=$?" >> $O/rc.txt
bash /var/tmp/j14/runners/guards.sh > $O/guards.out 2>&1; echo "guards rc=$?" >> $O/rc.txt
cd /code/garrytan/gbrain && for c in typecheck check:silent-read-catches check:regen-all check:engine-raw-sql-ratchet check:module-size check:function-size check:engine-sql-ratchet; do bun run $c > $O/$c.out 2>&1; echo "$c rc=$?" >> $O/rc.txt; done; bun run verify > $O/verify.out 2>&1; echo "verify rc=$?" >> $O/rc.txt
echo "end_tree $(/var/tmp/j14/runners/treehash.sh)" >> $O/trees.txt
# Receipt check: never trust a step rc alone.
bash /var/tmp/j14/runners/receipt-check.sh $O > $O/receipt-check.txt 2>&1; bad=$?
echo "overall rc=$bad" >> $O/rc.txt
cat $O/rc.txt $O/trees.txt; cat $O/receipt-check.txt; grep -E "FILES" $O/gate.out; grep -E "^ *[0-9]+ (pass|fail)$" $O/guards.out
exit $bad
