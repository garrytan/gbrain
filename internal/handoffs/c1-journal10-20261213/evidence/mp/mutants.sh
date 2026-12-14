#!/bin/bash
# memory-proposals mutants in /var/tmp/wt-item3 (base d1c32ccd73 + the working change). Each mutant reverts one piece to
# d1c32ccd73 (or removes one guard), runs the tests, and restores the head copy.
cd /var/tmp/wt-item3
B=d1c32ccd73c4ad5fe3a8900028961a1953f6207d
O=/var/tmp/ev/mp/mut
MP=src/core/persistence/memory-proposals.ts; WM=src/core/rust-engine/store-members/write-misc.ts; MB=src/core/rust-engine/members.ts; MA=src/core/rust-engine/member-access.ts; DG=src/shadow/adapter-digests.generated.ts
mkdir -p $O/head; for f in $MP $WM $MB $MA $DG; do cp $f $O/head/$(basename $f); done
restore() { for f in $MP $WM $MB $MA $DG; do cp $O/head/$(basename $f) $f; done; }
ENVS="DATABASE_URL=postgres://postgres@127.0.0.1:55432/gbrain_test_mut2 GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_BACKENDS=pglite,postgres GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ENGINE_ADDON=/var/tmp/addons/gbrain_engine.11542af2.node TMPDIR=/var/tmp"
run() { # name
  for t in test/engine-parity/c1-memory-proposal-upkeep.test.ts test/rust-engine-member-access.test.ts; do
    env $ENVS timeout 600 bun test $t > $O/$1.$(basename $t .test.ts).out 2>&1; echo "RC $t $? $(grep -E '^ *[0-9]+ (pass|fail)$' $O/$1.$(basename $t .test.ts).out | tr '\n' ' ')"
    grep -E "^\(fail\)" $O/$1.$(basename $t .test.ts).out | cut -c1-180 | head -6
  done
  bun scripts/build-adapter-digests.ts --check > $O/$1.digests.out 2>&1; echo "RC digests-check $?"
}
sub() { # file old new
  python3 - "$1" "$2" "$3" <<'PY'
import sys; p,a,b=sys.argv[1:]; s=open(p).read(); assert s.count(a)==1, a; open(p,'w').write(s.replace(a,b))
PY
}
echo "== control"; run control
echo "== Mall memory-proposals.ts at d1c32ccd73"; git show $B:$MP > $MP; run Mall; restore
echo "== Mexpire expiry raw"; sub $MP "expired = await engine.expireMemoryProposals(expiryReason(limits));" "expired = (await engine.executeRaw(\`UPDATE memory_proposals SET state='expired', reason=\$1, decided_by='gbrain:expiry', decided_at=now(), updated_at=now()
      WHERE state='awaiting_owner' AND expires_at<=now() RETURNING 1\`, [expiryReason(limits)])).length;"; run Mexpire; restore
echo "== Mlist waiting list raw"; sub $MP "const pending = (await engine.listAwaitingMemoryProposals(opts.scanLimit ?? 200)).map(normalize);" "const pending = (await engine.executeRaw<Record<string, unknown>>(\`SELECT * FROM memory_proposals WHERE state='awaiting_owner'
    ORDER BY created_at LIMIT \$1\`, [opts.scanLimit ?? 200])).map(normalize);"; run Mlist; restore
echo "== Mpurge purge raw"; sub $MP "const purged = await engine.purgeMemoryProposals(limits.retentionDays);" "const purged = (await engine.executeRaw(\`DELETE FROM memory_proposals WHERE state<>'awaiting_owner'
    AND COALESCE(decided_at, updated_at) <= now() - (\$1::integer * interval '1 day') RETURNING 1\`, [limits.retentionDays])).length;"; run Mpurge; restore
echo "== Mmap members.ts at d1c32ccd73"; git show $B:$MB > $MB; run Mmap; restore
echo "== Madapters write-misc.ts at d1c32ccd73"; git show $B:$WM > $WM; run Madapters; restore
echo "== Mseeded seeded-copy refusal removed"; sub $WM "  if (!(await storeNativeCached(brain))) refuseMember(member, 'the memory proposals of a seeded copy: the seed copies no memory proposals');
" ""; run Mseeded; restore
echo "== Maccess member-access.ts at d1c32ccd73"; git show $B:$MA > $MA; run Maccess; restore
echo "== Mdigest adapter-digests at d1c32ccd73"; git show $B:$DG > $DG; run Mdigest; restore
git diff --stat | tail -1
echo "== end"
