#!/bin/bash
# D1 (ANY shape) proofs: green, M1 race, M2 drop source filter (literal + semantic), revert-red. Each mutation restores from backup.
cd /var/tmp/p8/wt
L=/var/tmp/p8/logs/d1b-mut
PG=postgresql://postgres:postgres@127.0.0.1:5442/gbrain_test_p8_d1b
A=/var/tmp/p8/addons/p8-d1b.node
V=src/core/bootstrap/verify.ts; F=src/core/engine-sql/facts-purge.ts
cp $V /var/tmp/p8/verify.d1b.bak; cp $F /var/tmp/p8/facts-purge.d1b.bak
NEW='  const removeFacts = (tx: BrainEngine) => tx.deleteProbePageFacts(sourceId, slugs);'
SQL='DELETE FROM facts WHERE source_id = $1 AND source_markdown_slug = ANY($2::text[])'
echo "### green"; PGURL=$PG bash /var/tmp/p8/scripts/pt.sh $A $L/green.log test/engine-parity/probe-page-facts-direct.test.ts test/bootstrap-verify-probe-facts.test.ts test/generations-deprecated-fact-writers.test.ts
echo "### M1 race"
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
cp /var/tmp/p8/verify.d1b.bak $V
PGURL=$PG bash /var/tmp/p8/scripts/pt.sh $A $L/m1-race-restored.log test/bootstrap-verify-probe-facts.test.ts
for M in "m2-literal|DELETE FROM facts WHERE source_markdown_slug = ANY(\$2::text[])" "m2-semantic|DELETE FROM facts WHERE \$1::text IS NOT NULL AND source_markdown_slug = ANY(\$2::text[])"; do
  n=${M%%|*}; rep=${M#*|}; echo "### $n"
  python3 - "$F" "$SQL" "$rep" <<'PY'
import sys; p,a,b=sys.argv[1:]; s=open(p).read(); assert s.count(a)==1; open(p,'w').write(s.replace(a,b))
PY
  git diff $F | grep '^[-+] ' 
  PGURL=$PG bash /var/tmp/p8/scripts/pt.sh $A $L/$n-mut.log test/engine-parity/probe-page-facts-direct.test.ts
  cp /var/tmp/p8/facts-purge.d1b.bak $F
  PGURL=$PG bash /var/tmp/p8/scripts/pt.sh $A $L/$n-restored.log test/engine-parity/probe-page-facts-direct.test.ts
done
echo "### revert-red"
python3 - "$V" "$NEW" <<'PY'
import sys; p,new=sys.argv[1],sys.argv[2]; s=open(p).read(); assert s.count(new)==1
s=s.replace(new,"""  const removeFacts = async (tx: BrainEngine) => {
    for (const slug of slugs) await tx.deleteFactsForPage(slug, sourceId);
  };"""); open(p,'w').write(s)
PY
git diff --stat $V
PGURL=$PG bash /var/tmp/p8/scripts/pt.sh $A $L/r-revert.log test/bootstrap-verify-probe-facts.test.ts test/generations-deprecated-fact-writers.test.ts
cp /var/tmp/p8/verify.d1b.bak $V
PGURL=$PG bash /var/tmp/p8/scripts/pt.sh $A $L/r-restored.log test/bootstrap-verify-probe-facts.test.ts test/generations-deprecated-fact-writers.test.ts
echo "### d1extra on fresh DB gbrain_test_p8_d1bx"
PGURL=postgresql://postgres:postgres@127.0.0.1:5442/gbrain_test_p8_d1bx bash /var/tmp/p8/scripts/pt.sh $A $L/d1extra.log $(cat /var/tmp/p8/list-d1extra.txt)
echo "### pce alone on fresh DB gbrain_test_p8_pce2"
PGURL=postgresql://postgres:postgres@127.0.0.1:5442/gbrain_test_p8_pce2 bash /var/tmp/p8/scripts/pt.sh $A $L/pce2.log $(git ls-files test | grep persistence-contextual-embedding)
git status --short src/ rust/
