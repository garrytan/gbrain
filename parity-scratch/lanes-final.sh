#!/bin/bash
cd /var/tmp/ra/wt-parity-edge-inputs
export CARGO_INCREMENTAL=0 CARGO_TARGET_DIR=/var/tmp/ra/target-parity
D=/var/tmp/ra/parity-scratch/final
mkdir -p $D
run(){ n=$1; shift; "$@" > $D/$n.log 2>&1; echo "$n exit $?" >> $D/summary.txt; }
: > $D/summary.txt
run coverage bun test test/engine-parity/coverage.test.ts
run postgres-lanes bun run check:postgres-lanes
run typecheck bun run typecheck
run regen-all bun run check:regen-all
run stress bun run test:stress test/engine-parity/edge-inputs.test.ts --iterations 2
run verify bun run verify
echo done >> $D/summary.txt
