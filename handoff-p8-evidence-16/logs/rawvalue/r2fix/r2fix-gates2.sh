#!/bin/bash
set -u
D=/var/tmp/p8/logs/rawvalue/r2fix
PG=postgresql://postgres:postgres@127.0.0.1:5442
F=/var/tmp/p8/wt-r2fix; R=/var/tmp/p8/wt-r2fix-red
SEG=test/engine-parity/segmented-body.test.ts; EDGE=test/engine-parity/edge-inputs.test.ts
fresh() { docker exec p8-pg-pin psql -U postgres -qc "drop database if exists $1" -qc "create database $1" >/dev/null && docker exec p8-pg-pin psql -U postgres -d $1 -qc 'create extension if not exists vector'; }
# red at 26563e050b with the 8c889ddcd7 test correction applied uncommitted
cd $R && git apply /var/tmp/p8/variant-tagfix.patch && fresh gbrain_test_r2fixred && PGURL=$PG/gbrain_test_r2fixred /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-routing.node $D/parity2-red-26563e.log $SEG; echo "parity2-red-26563e rc=$?"
git checkout -- test/engine-parity/segmented-body.test.ts; git status --short | grep -v node_modules; echo "red restored $(git rev-parse --short HEAD)"
cd $F && fresh gbrain_test_r2fixpre && PGURL=$PG/gbrain_test_r2fixpre /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-floatrt.node $D/parity2-prefix-floatrt.log $SEG $EDGE; echo "parity2-prefix rc=$?"
cd $F && fresh gbrain_test_r2fixg && PGURL=$PG/gbrain_test_r2fixg /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-r2fix.node $D/parity2-green.log $SEG $EDGE; echo "parity2-green rc=$?"
cd $F && fresh gbrain_test_r2fixpce && PGURL=$PG/gbrain_test_r2fixpce /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-r2fix.node $D/pce.log test/persistence-contextual-embedding.test.ts; echo "pce rc=$?"
cd $F && flock /var/tmp/p8/tsc.lock env NODE_OPTIONS=--max-old-space-size=12288 bun run typecheck > $D/tsc2.log 2>&1; echo "tsc2 rc=$?"
bun run check:regen-all > $D/regen2.log 2>&1; echo "regen2 rc=$?"; git status --short
for f in parity2-red-26563e parity2-prefix-floatrt parity2-green pce; do echo "== $f"; grep -a '^(fail)\|=== TOTAL' $D/$f.log | sort -u; done
echo ALL-DONE
