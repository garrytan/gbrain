#!/bin/bash
# Mutant runner: applies one mutant to the worktree, runs the oracle tests, restores the file(s) exactly.
set -u
cd /code/wt-c1-journal
OUT=/var/tmp/ev/a3/mut
export DATABASE_URL=postgres://postgres@127.0.0.1:55432/gbrain_test GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_BACKENDS=pglite,postgres GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ENGINE_ADDON=/var/tmp/addons/gbrain_engine.11542af2.node TMPDIR=/var/tmp
sha256sum test/engine-parity/c1-claim-renewal.test.ts test/engine-parity/shadow-follower-effect.ts test/e2e/shadow-journal-bookkeeping-delegates.test.ts > $OUT/oracle-hashes.txt
for f in src/core/persistence/consumer.ts src/shadow/follow.ts src/shadow/write-capture.ts; do cp $f $OUT/$(basename $f).keep; done
restore() { for f in src/core/persistence/consumer.ts src/shadow/follow.ts src/shadow/write-capture.ts; do cp $OUT/$(basename $f).keep $f; done; }
runit() { name=$1; shift
  sha256sum src/core/persistence/consumer.ts src/shadow/follow.ts src/shadow/write-capture.ts > $OUT/$name.src-hashes.txt
  timeout 400 bun test "$@" > $OUT/$name.txt 2>&1; echo "$name rc=$? $(grep -E '^ [0-9]+ (pass|fail)$' $OUT/$name.txt | tr '\n' ' ')" >> $OUT/summary.txt
  grep -E '^\(fail\)' $OUT/$name.txt | sed "s/^/  $name: /" >> $OUT/summary.txt
  restore; }
: > $OUT/summary.txt
T=test/engine-parity/c1-claim-renewal.test.ts; E=test/e2e/shadow-journal-bookkeeping-delegates.test.ts
# M1: consumer.ts as at 02e7acf5c5
git show 02e7acf5c5:src/core/persistence/consumer.ts > src/core/persistence/consumer.ts; runit M1-consumer-reverted $T
# M2: only the publication stamp (:1260) reverted to the raw executeRawDirect renewal
python3 - <<'PY'
p='src/core/persistence/consumer.ts'; s=open(p).read()
new="""      await holdClaimForPublication(lease, () => this.engine.renewWriteClaim({ id: row.id, token: row.execution_token!,
        leaseMs: publicationLeaseMs(ceilingMs), phaseJson: claimPhaseStamp(clock, row.execution_token) }));"""
old="""      await holdClaimForPublication(lease, () => renewWriteClaim({ executeRaw: this.engine.executeRawDirect.bind(this.engine) }, row.id, row.execution_token!,
        publicationLeaseMs(ceilingMs), undefined, claimPhaseStamp(clock, row.execution_token)));"""
assert new in s; s=s.replace(new,old)
s=s.replace("getWriteRequestById, releaseUnpublishedClaim, vacuumPersistenceQueues","getWriteRequestById, releaseUnpublishedClaim, renewWriteClaim, vacuumPersistenceQueues",1)
open(p,'w').write(s)
PY
runit M2-stamp-reverted $T
# M3a: census entry removed from the follower's member list
sed -i "s/'lockEffectClaimRow', 'renewWriteClaim',/'lockEffectClaimRow',/" src/shadow/follow.ts; runit M3a-follow-census-removed $T $E
# M3b: census statements entry removed from write-capture
python3 - <<'PY'
p='src/shadow/write-capture.ts'; s=open(p).read(); line="  ['renewWriteClaim', [RENEW_CLAIM_SQL]],\n"; assert line in s; open(p,'w').write(s.replace(line,''))
PY
runit M3b-statements-census-removed $T $E
restore
git diff --stat > $OUT/after-restore-diffstat.txt
cat $OUT/summary.txt
