#!/bin/bash
# fullunit/main.sh [cut ...]: run.sh on each cut, FU_J cuts at once (default 1). Cuts default to FU_CUTS, or the
# plan's end cuts. Each cut writes $FU_OUT/<cut>/; main.out logs the run.
set -u
. "$(cd "$(dirname "$0")" && pwd)/env.sh" || exit 1
cuts=${*:-${FU_CUTS:-5.1c 5.1f 5.3 5.10 6.8 7.6 8.7 9.4}}
echo "start $(date -u +%FT%TZ) cuts: $cuts" >> "$FU_OUT/main.out"
printf '%s\n' $cuts | xargs -P"${FU_J:-1}" -I{} "$FU_DIR/run.sh" {} >> "$FU_OUT/main.out" 2>&1
for c in $cuts; do echo "$c: $(grep -h '^.* suite:' "$FU_OUT/$c/summary.txt" | sed 's/^.* suite: //')"; done >> "$FU_OUT/main.out"
echo "all done $(date -u +%FT%TZ)" >> "$FU_OUT/main.out"
