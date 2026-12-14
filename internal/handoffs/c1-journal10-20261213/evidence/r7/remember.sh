#!/bin/bash
# Scratch probe (not committed): fresh brain (engine $2), one put, then remember. Usage: remember.sh <outdir> <engine> [root]
OUT=$1; ENGINE=$2; ROOT=${3:-/code/wt-c1-journal}; mkdir -p "$OUT"; CLI=$ROOT/src/cli.ts
H=$(mktemp -d /var/tmp/gbrain-r7-$ENGINE-XXXX); mkdir -p $H/tmp
g() { env -i PATH="$PATH" HOME=$H TMPDIR=$H/tmp LANG=C.UTF-8 TZ=UTC GBRAIN_RUST_ENGINE_ADDON=/var/tmp/addons/gbrain_engine.11542af2.node GBRAIN_INIT_SKIP_FIRST_RUN=1 GBRAIN_NO_ONBOARD_NUDGE=1 R7_STACK=$OUT/stack.txt R7_STUB_DATES=${R7_STUB_DATES:-} bun --no-env-file $CLI "$@"; }
echo "root $ROOT ($(git -C $ROOT rev-parse --short HEAD)) engine $ENGINE home $H" > $OUT/summary.txt
g init --$ENGINE --no-embedding --non-interactive --json > $OUT/init.out 2> $OUT/init.err; echo "init rc=$?" >> $OUT/summary.txt
printf -- "---\ntype: company\ntitle: Acme Example\n---\n\nAcme Example makes widgets.\n" | g put companies/acme-example > $OUT/put.out 2> $OUT/put.err; echo "put rc=$?" >> $OUT/summary.txt
g remember "Acme Example ships on Fridays." --entity companies/acme-example --content-origin user_said --provenance "probe" --json > $OUT/remember.out 2> $OUT/remember.err; echo "remember rc=$?" >> $OUT/summary.txt
g remember "Acme Example hired a new lead." --provenance "probe" --content-origin user_said --json > $OUT/remember2.out 2> $OUT/remember2.err; echo "remember-noentity rc=$?" >> $OUT/summary.txt
cat $OUT/summary.txt
