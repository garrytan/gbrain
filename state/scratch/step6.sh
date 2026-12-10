#!/bin/bash
cd /code/garrytan/gbrain
L=/var/tmp/w11321/logs/s6
mkdir -p $L
for c in typecheck check:regen-all check:module-size check:function-size check:engine-raw-sql-ratchet check:engine-sql-ratchet check:engine-dynamic-import check:jsonb check:jsonb-params check:getpage-scope check:test-placeholders check:core-world-reads check:test-names; do
  bun run $c > $L/$c.txt 2>&1; echo "$c rc=$?"
done
checker=/var/tmp/w11321/scratch/master-preserved.ts
git show origin/master:scripts/check-master-preserved.ts > $checker
bun --no-env-file $checker --repo /code/garrytan/gbrain --head HEAD --no-fetch --branch vorflux/master-privacy-writes > $L/master-preserved.txt 2>&1; echo "master-preserved rc=$?"
for f in test/hidden-citation-review-m1.test.ts test/carbon-fixbatch.test.ts test/hidden-citation-segmented-and-caps.test.ts test/edit-hidden-citations.test.ts test/hidden-citation-links-and-floors.test.ts test/write-authority-revocation.test.ts test/access-writes.test.ts test/append-revocation-queue.test.ts test/engine-landing-members.test.ts test/stale-member-rebind-writes.test.ts test/timeline-line-shape.test.ts test/edit-page.test.ts; do
  b=$(basename $f .test.ts)
  /var/tmp/w11321/scratch/run.sh /code/garrytan/gbrain s6-$b $f | head -2
done
