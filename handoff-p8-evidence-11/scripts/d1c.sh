#!/bin/bash
# Round-12 proofs: canonical-writers rows, TEMPORAL_FIELDS pin, private-reads case, box ledger (master, head).
cd /var/tmp/p8/wt; L=/var/tmp/p8/logs/d1c; A=/var/tmp/p8/addons/p8-d1b.node; PG=postgresql://postgres:postgres@127.0.0.1:5442
T=docs/architecture/canonical-writers.tsv; V=src/core/bootstrap/verify.ts; K=src/core/rust-engine/store-members/links.ts; LV=src/core/link-validity.ts
cw(){ env -u DATABASE_URL bun test test/canonical-writer-inventory.test.ts > $L/cw-$1.log 2>&1; echo "cw $1 rc=$? $(grep -E '^\s*[0-9]+ (pass|fail)' $L/cw-$1.log | awk '{print $1}' | paste -sd/) $(grep -oE '"src/[^"]+"' $L/cw-$1.log | paste -sd' ')"; }
pin(){ env -u DATABASE_URL bun test test/rust-engine-private-reads.test.ts -t "lists exactly the fields" > $L/pin-$1.log 2>&1; echo "pin $1 rc=$? $(grep -E '^\s*[0-9]+ (pass|fail)' $L/pin-$1.log | awk '{print $1}' | paste -sd/)"; }
cp $T /var/tmp/p8/cw.tsv.bak; cp $V /var/tmp/p8/verify.d1c.bak; cp $K /var/tmp/p8/links.d1c.bak; cp $LV /var/tmp/p8/lv.d1c.bak
cw green
git show 8fabe63668:$T > $T; cw red-rows-reverted; cp /var/tmp/p8/cw.tsv.bak $T
git show 26b82fc101:$V > $V; cw red-verify-pre-d1; cp /var/tmp/p8/verify.d1c.bak $V
cw restored
pin green
sed -i "s/'excludePrivate', 'disabled'\]/'excludePrivate']/" $K; git diff --stat $K; pin red-drop-disabled; cp /var/tmp/p8/links.d1c.bak $K
python3 - $LV <<'PY'
import sys;p=sys.argv[1];s=open(p).read();a="  disabled?: boolean;\n}";assert s.count(a)==1;open(p,'w').write(s.replace(a,"  disabled?: boolean;\n  mode?: string;\n}"))
PY
git diff --stat $LV; pin red-new-field; cp /var/tmp/p8/lv.d1c.bak $LV
pin restored
PGURL=$PG/gbrain_test_p8_pr12 bash /var/tmp/p8/scripts/pt.sh $A $L/pr-green.log test/rust-engine-private-reads.test.ts
python3 - $K <<'PY'
import sys;p=sys.argv[1];s=open(p).read();a="  if (opts?.temporal && Object.entries(opts.temporal).some(([k, v]) => v !== undefined && !TEMPORAL_FIELDS.includes(k))) refuseMember(member, 'option temporal');\n";assert s.count(a)==1;open(p,'w').write(s.replace(a,""))
PY
git diff --stat $K
PGURL=$PG/gbrain_test_p8_pr12 bash /var/tmp/p8/scripts/pt.sh $A $L/pr-revert.log test/rust-engine-private-reads.test.ts
cp /var/tmp/p8/links.d1c.bak $K
PGURL=$PG/gbrain_test_p8_pr12 bash /var/tmp/p8/scripts/pt.sh $A $L/pr-restored.log test/rust-engine-private-reads.test.ts
git status --short
for w in master:wt-master:m head:wt:h; do n=${w%%:*}; r=${w#*:}; d=${r#*:}; r=${r%%:*}
  cd /var/tmp/p8/$r; echo "box $n $(git rev-parse --short=10 HEAD)"
  env -u GBRAIN_TEST_ALLOW_DATABASE_URL DATABASE_URL=$PG/gbrain_test_p8_box12$d timeout 1200 bun test --timeout=120000 test/migration-host-work-owed.test.ts > $L/box12-$n-dburl-only.log 2>&1; echo " DATABASE_URL only rc=$? $(grep -E '^\s*[0-9]+ (pass|fail|skip)' $L/box12-$n-dburl-only.log | awk '{print $1$2}' | paste -sd' ')"
  DATABASE_URL=$PG/gbrain_test_p8_box12${d}a GBRAIN_TEST_ALLOW_DATABASE_URL=1 timeout 1200 bun test --timeout=120000 test/migration-host-work-owed.test.ts > $L/box12-$n-allow.log 2>&1; echo " DATABASE_URL+ALLOW rc=$? $(grep -E '^\s*[0-9]+ (pass|fail|skip)' $L/box12-$n-allow.log | awk '{print $1$2}' | paste -sd' ')"
done
