#!/bin/bash
O=${O:?};  rm -rf $O; mkdir -p $O
echo "start_tree $(/var/tmp/j14/runners/treehash.sh)" > $O/trees.txt
bash /var/tmp/j14/runners/gate.sh $O/gate $(cat /var/tmp/j14/runners/extras.txt) > $O/gate.out 2>&1; echo "gate rc=$?" >> $O/rc.txt
bash /var/tmp/j14/runners/guards.sh > $O/guards.out 2>&1; echo "guards rc=$?" >> $O/rc.txt
cd /code/garrytan/gbrain && for c in typecheck check:silent-read-catches check:regen-all check:engine-raw-sql-ratchet check:module-size check:function-size check:engine-sql-ratchet; do bun run $c > $O/$c.out 2>&1; echo "$c rc=$?" >> $O/rc.txt; done; bun run verify > $O/verify.out 2>&1; echo "verify rc=$?" >> $O/rc.txt
echo "end_tree $(/var/tmp/j14/runners/treehash.sh)" >> $O/trees.txt
cat $O/rc.txt $O/trees.txt; grep -E "FILES" $O/gate.out; grep -E "^ *[0-9]+ (pass|fail)$" $O/guards.out; grep -E "pass|fail" $O/verify.out | grep -iE "total|summary|files" | head -3
