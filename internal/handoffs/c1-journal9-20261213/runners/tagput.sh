#!/bin/bash
# Scratch probe (not committed): fresh `gbrain init --rust` brain, 3 CLI puts, then `gbrain tag`. Usage: tagput.sh <outdir>
OUT=$1; mkdir -p "$OUT"; ROOT=/code/wt-c1-journal; CLI=$ROOT/src/cli.ts
H=$(mktemp -d /var/tmp/gbrain-tagput-XXXX); mkdir -p $H/tmp
g() { env -i PATH="$PATH" HOME=$H TMPDIR=$H/tmp LANG=C.UTF-8 TZ=UTC GBRAIN_RUST_ENGINE_ADDON=/var/tmp/addons/gbrain_engine.11542af2.node GBRAIN_INIT_SKIP_FIRST_RUN=1 GBRAIN_NO_ONBOARD_NUDGE=1 PROBE_STACK_LOG=$OUT/stacks-${STEP:-x}.log ${EXTRA_ENV} bun --no-env-file --preload /var/tmp/probe/stack.ts $CLI "$@"; }
echo "home $H" > $OUT/summary.txt
STEP=init g init --rust --no-embedding --non-interactive --json > $OUT/init.out 2> $OUT/init.err; echo "init rc=$?" >> $OUT/summary.txt
i=0
for slug in notes/put-one notes/put-two notes/put-three; do
  i=$((i+1))
  STEP=put$i; printf -- "---\ntype: note\ntitle: Put $i\n---\n\nBody $i mentions [[notes/put-one]].\n\n<!-- timeline -->\n\n## Timeline\n\n- **2025-01-0$i** | probe — Event $i\n" | g put $slug > $OUT/put$i.out 2> $OUT/put$i.err
  echo "put$i rc=$? warn_lines=$(grep -c 'phase=execution' $OUT/put$i.err)" >> $OUT/summary.txt
done
STEP=tag g tag notes/put-two founder > $OUT/tag.out 2> $OUT/tag.err; echo "tag rc=$? warn_lines=$(grep -c 'phase=execution' $OUT/tag.err)" >> $OUT/summary.txt
g tag notes/put-two founder > $OUT/tag2.out 2> $OUT/tag2.err; echo "tag(again) rc=$?" >> $OUT/summary.txt
g get notes/put-two > $OUT/get.out 2> $OUT/get.err; echo "get rc=$?" >> $OUT/summary.txt
cat $OUT/summary.txt
