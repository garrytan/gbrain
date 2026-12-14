#!/bin/bash
R=/var/tmp/ev/i5/mut/run.sh; T=test/engine-parity/c1-writer-status.test.ts; B=b0a0bca6ed19df0a459afca3aab27a781aca28ae
cd /var/tmp/wt-mut
$R fcontrol $T test/part5-rule409-reachable-guards.test.ts test/persistence-diagnostics.test.ts test/persistence-mode-fail-closed-6482.test.ts
for p in src/core/persistence/diagnostics.ts:fm1 src/core/persistence/administration.ts:fm5 src/core/engine-sql/writer-status.ts:fm9; do f=${p%%:*}; n=${p##*:}; cp $f /var/tmp/ev/i5/mut/$n.save; git show $B:$f > $f; $R $n $T test/part5-rule409-reachable-guards.test.ts; cp /var/tmp/ev/i5/mut/$n.save $f; done
for f in $(cat /var/tmp/ev/i5/changed.txt); do cmp -s /code/garrytan/gbrain/$f $f || echo DIFF $f; done; echo restored
