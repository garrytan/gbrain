#!/bin/bash
# Scratch probe (not committed): fresh brain, one put whose preparation is delayed past the 10 s claim renewal.
# usage: longput.sh <outdir> <rust|dbonly> <delay_ms> <every 0|1> <timeout_s>
OUT=$1; ARM=$2; D=$3; EV=$4; TO=$5; mkdir -p "$OUT"; CLI=/code/wt-c1-journal/src/cli.ts
H=$(mktemp -d /var/tmp/gbrain-long-XXXX); mkdir -p $H/tmp
g() { env -i PATH="$PATH" HOME=$H TMPDIR=$H/tmp LANG=C.UTF-8 TZ=UTC GBRAIN_RUST_ENGINE_ADDON=/var/tmp/addons/gbrain_engine.11542af2.node GBRAIN_INIT_SKIP_FIRST_RUN=1 GBRAIN_NO_ONBOARD_NUDGE=1 GBRAIN_SWEEP=0 PROBE_STACK_LOG=$OUT/stacks.log $ENVX bun --no-env-file --preload /var/tmp/probe/stack.ts --preload /var/tmp/probe/longput.ts $CLI "$@"; }
if [ $ARM = rust ]; then g init --rust --no-embedding --non-interactive --json > $OUT/init.out 2>&1; else g init --pglite --db-only --no-embedding --non-interactive --json > $OUT/init.out 2>&1; fi
echo "init rc=$?" > $OUT/summary.txt
S=$(date +%s)
printf -- "---\ntype: note\ntitle: Long\n---\n\nBody.\n" | ENVX="PROBE_PREP_DELAY_MS=$D PROBE_PREP_DELAY_EVERY=$EV PROBE_LONG_LOG=$OUT/long.log" timeout $TO bash -c "$(declare -f g); H=$H OUT=$OUT CLI=$CLI; g put notes/long" > $OUT/put.out 2> $OUT/put.err
echo "put rc=$? secs=$(( $(date +%s) - S ))" >> $OUT/summary.txt
g get notes/long > $OUT/get.out 2> $OUT/get.err; echo "get rc=$?" >> $OUT/summary.txt
echo "renew refusals: $(grep -c '^=== executeRawDirect' $OUT/stacks.log 2>/dev/null)" >> $OUT/summary.txt
echo "home $H" >> $OUT/summary.txt
cat $OUT/summary.txt
