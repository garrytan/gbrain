#!/bin/bash
# D1 mutations: each mutates one file, runs, restores with cp from backup.
cd /var/tmp/p8/wt
L=/var/tmp/p8/logs/d1-mut
PG=postgresql://postgres:postgres@127.0.0.1:5442/gbrain_test_p8_pce_clean
A=/var/tmp/p8/addons/p8-d1.node
V=src/core/bootstrap/verify.ts; F=src/core/engine-sql/facts-purge.ts
cp $V /var/tmp/p8/verify.d1.bak; cp $F /var/tmp/p8/facts-purge.d1.bak
NEW='  const removeFacts = (tx: BrainEngine) => tx.deleteProbePageFacts(sourceId, slugs);'
# M1 race: list ids first, then delete them by id
python3 - "$V" "$NEW" <<'PY'
import sys; p,new=sys.argv[1],sys.argv[2]; s=open(p).read(); assert s.count(new)==1
s=s.replace(new,"""  const removeFacts = async (tx: BrainEngine) => {
    const ids: number[] = [];
    for (const slug of slugs) ids.push(...(await tx.listFactsForPage(sourceId, slug)).map(r => Number(r.id)));
    await tx.deletePurgedFacts(ids, sourceId);
  };""")
open(p,'w').write(s)
PY
git diff --stat $V
PGURL=$PG bash /var/tmp/p8/scripts/pt.sh $A $L/m1-race-mut.log test/bootstrap-verify-probe-facts.test.ts
cp /var/tmp/p8/verify.d1.bak $V
PGURL=$PG bash /var/tmp/p8/scripts/pt.sh $A $L/m1-race-restored.log test/bootstrap-verify-probe-facts.test.ts
# M2 parity: drop `source_id = $1 AND`
python3 - "$F" <<'PY'
import sys; p=sys.argv[1]; s=open(p).read(); a="DELETE FROM facts WHERE source_id = $1 AND source_markdown_slug IN"; assert s.count(a)==1
s=s.replace(a,"DELETE FROM facts WHERE source_markdown_slug IN"); open(p,'w').write(s)
PY
git diff --stat $F
PGURL=$PG bash /var/tmp/p8/scripts/pt.sh $A $L/m2-source-mut.log test/engine-parity/probe-page-facts-direct.test.ts
cp /var/tmp/p8/facts-purge.d1.bak $F
PGURL=$PG bash /var/tmp/p8/scripts/pt.sh $A $L/m2-source-restored.log test/engine-parity/probe-page-facts-direct.test.ts
# R revert-red: restore the old deleteFactsForPage loop
python3 - "$V" "$NEW" <<'PY'
import sys; p,new=sys.argv[1],sys.argv[2]; s=open(p).read(); assert s.count(new)==1
s=s.replace(new,"""  const removeFacts = async (tx: BrainEngine) => {
    for (const slug of slugs) await tx.deleteFactsForPage(slug, sourceId);
  };"""); open(p,'w').write(s)
PY
git diff --stat $V
PGURL=$PG bash /var/tmp/p8/scripts/pt.sh $A $L/r-revert-pt.log test/bootstrap-verify-probe-facts.test.ts test/generations-deprecated-fact-writers.test.ts
cp /var/tmp/p8/verify.d1.bak $V
PGURL=$PG bash /var/tmp/p8/scripts/pt.sh $A $L/r-restored-pt.log test/bootstrap-verify-probe-facts.test.ts test/generations-deprecated-fact-writers.test.ts
git status --short src/
