#!/bin/bash
R=/var/tmp/ev/i5/mut/run.sh; T=test/engine-parity/c1-writer-status.test.ts; G=test/part5-rule409-reachable-guards.test.ts; B=b0a0bca6ed19df0a459afca3aab27a781aca28ae
cd /var/tmp/wt-mut
$R gcontrol $T $G test/persistence-diagnostics.test.ts test/persistence-mode-fail-closed-6482.test.ts
f=src/core/persistence/administration.ts; cp $f /var/tmp/ev/i5/mut/g.save; git show $B:$f > $f; $R gm5-admin $G; cp /var/tmp/ev/i5/mut/g.save $f
f=src/core/engine-sql/writer-status.ts; cp $f /var/tmp/ev/i5/mut/g.save; sed -i "s/WHERE f.state IN ('draining','fenced','merged','syncing','recovery_required')/WHERE f.state IN ('draining','fenced','merged','syncing')/" $f; grep -c "'syncing')" $f; $R gm10-states $T; cp /var/tmp/ev/i5/mut/g.save $f
f=test/persistence-diagnostics.test.ts; for m in src/core/persistence/diagnostics.ts; do cp $m /var/tmp/ev/i5/mut/g.save; git show $B:$m > $m; $R gm11-diag-doubles $f test/persistence-mode-fail-closed-6482.test.ts; cp /var/tmp/ev/i5/mut/g.save $m; done
for f in $(cat /var/tmp/ev/i5/changed.txt); do cmp -s /code/garrytan/gbrain/$f $f || echo DIFF $f; done; echo restored
