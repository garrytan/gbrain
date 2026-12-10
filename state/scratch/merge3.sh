#!/bin/bash
cd /code/garrytan/gbrain
L=/var/tmp/w11321/logs/m3; mkdir -p $L
for c in check:module-size check:function-size check:engine-raw-sql-ratchet check:engine-sql-ratchet check:silent-read-catches check:page-body-readers check:tool-reference check:jsonb check:jsonb-params check:getpage-scope check:engine-dynamic-import; do bun run $c > $L/$c.txt 2>&1; echo "$c rc=$?"; done
for i in 1 2 3 4 5; do env -u DATABASE_URL bun test test/capacity-shared-cache-11380.test.ts > $L/cap-$i.txt 2>&1; echo "cap run $i rc=$? $(grep -E '^ *[0-9]+ (pass|fail)' $L/cap-$i.txt | tr '\n' ' ')"; done
/var/tmp/w11321/scratch/run.sh /code/garrytan/gbrain m3-master-tests $(cat /var/tmp/w11321/scratch/m3-tests.txt) 2>&1 | tail -3
for f in hidden-citation-review-m1 access-writes append-revocation-queue write-authority-revocation edit-hidden-citations carbon-fixbatch; do /var/tmp/w11321/scratch/run.sh /code/garrytan/gbrain m3-$f test/$f.test.ts | tail -3; done
