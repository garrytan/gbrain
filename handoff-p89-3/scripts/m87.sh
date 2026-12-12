#!/bin/bash
cd /code/garrytan/gbrain-part8
r() { n=$1; shift; "$@" > /var/tmp/p89/m87-$n.log 2>&1; echo "$n $?"; }
r regen bun run regen:all
r cov bun test/engine-parity/coverage.ts --write
r gold bun run regen:all --goldens
r sqltext bun test ./test/engine-sql-sql-text.test.ts
r plugin bun run check:openclaw-plugin
git status --short | head
printf '%s\n' test/engine-parity/shared-skill-member-grants-direct.test.ts test/engine-parity/shared-skill-members.test.ts test/engine-surface-coverage.test.ts test/part5-rule409-surface-absence.test.ts test/postgres-rls-scope-inventory.test.ts test/postgres-engine-gauge-golden.test.ts test/init-rust.test.ts test/canonical-writer-inventory.test.ts > /var/tmp/p89/m87-tests.txt
/var/tmp/p89/run-sweep.sh /code/garrytan/gbrain-part8 /var/tmp/p89/addon-part8.node postgresql://postgres:postgres@127.0.0.1:5441/gbrain_test /var/tmp/p89/m87-tests.txt /var/tmp/p89/m87-sweep
cat /var/tmp/p89/m87-sweep/summary.tsv
