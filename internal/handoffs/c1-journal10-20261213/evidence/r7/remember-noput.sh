#!/bin/bash
# Scratch probe: fresh brain, remember --entity on a page that does not exist yet. Usage: remember-noput.sh <outdir> <engine> [root]
OUT=$1; ENGINE=$2; ROOT=${3:-/code/wt-c1-journal}; mkdir -p "$OUT"; CLI=$ROOT/src/cli.ts
H=$(mktemp -d /var/tmp/gbrain-r7n-$ENGINE-XXXX); mkdir -p $H/tmp
g() { env -i PATH="$PATH" HOME=$H TMPDIR=$H/tmp LANG=C.UTF-8 TZ=UTC GBRAIN_RUST_ENGINE_ADDON=/var/tmp/addons/gbrain_engine.11542af2.node GBRAIN_INIT_SKIP_FIRST_RUN=1 GBRAIN_NO_ONBOARD_NUDGE=1 R7_STACK=$OUT/stack.txt bun --no-env-file $CLI "$@"; }
echo "root $ROOT ($(git -C $ROOT rev-parse --short HEAD)) engine $ENGINE home $H" > $OUT/summary.txt
g init --$ENGINE --no-embedding --non-interactive --json > $OUT/init.out 2> $OUT/init.err; echo "init rc=$?" >> $OUT/summary.txt
: > $OUT/stack.txt
g remember "Alice Example prefers tea." --entity people/alice-example --content-origin user_said --provenance "probe" --json > $OUT/remember.out 2> $OUT/remember.err; echo "remember rc=$?" >> $OUT/summary.txt
cat $OUT/summary.txt
