#!/bin/bash
cd /code/garrytan/gbrain
O=/var/tmp/r23/gates/out; mkdir -p $O
run(){ n=$1; shift; "$@" > $O/$n.txt 2>&1; echo "$n rc=$?" >> $O/SUMMARY; }
: > $O/SUMMARY
run regen-check bun run check:regen-all
run build-llms bun run build:llms
run remote-flag bun run check:remote-flag-reads
run openclaw bun run check:openclaw-plugin
run page-body bun run check:page-body-readers
run remote-privacy bun run check:remote-privacy-reads
run chunk-vis bun run check:chunk-visibility
run engine-sql bun run check:engine-sql-ratchet
run engine-sql-dyn bun run check:engine-sql-dynamic
run engine-sql-brands bun run check:engine-sql-brands
run jsonb bun run check:jsonb
run jsonb-params bun run check:jsonb-params
run lanes bun run check:postgres-lanes
run getpage bun run check:getpage-scope
run module-size bun run check:module-size
run function-size bun run check:function-size
run engine-dyn-import bash scripts/check-engine-dynamic-import.sh
run test-isolation bun run check:test-isolation
run serial-files bun test test/scripts/serial-files.test.ts
run iso-c1 bash scripts/check-test-isolation.sh --as-parallel test/as-preview-pack-core-sources.test.ts
run iso-c3 bash scripts/check-test-isolation.sh --as-parallel test/engine-parity/transaction-settings-order.test.ts
run iso-k4 bash scripts/check-test-isolation.sh --as-parallel test/rust-nested-callback.test.ts
run iso-a4a bash scripts/check-test-isolation.sh --as-parallel test/engine-parity/transaction-failed-setting.test.ts
run iso-a4b bash scripts/check-test-isolation.sh --as-parallel test/rust-transaction-rollback-failure.test.ts
run iso-a4c bash scripts/check-test-isolation.sh --as-parallel test/as-preview-helper-clusters.test.ts
run guard-self-test bash scripts/guard-self-test.sh
run ratchet-test bun test test/check-remote-flag-reads.test.ts
run classify bun scripts/classify-tests.ts
run typecheck bun run typecheck
run sources-fmt bun scripts/format-rust-served-set.ts --check
git status --short | grep -v '^??' > $O/dirty.txt
echo DONE >> $O/SUMMARY
