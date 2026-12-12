#!/bin/bash
# pgl.sh <outdir> <files...>: PGLite-only, one bun process per file
O=$1; shift; mkdir -p "$O"
for f in "$@"; do n=$(basename "$f" .ts); env -u DATABASE_URL PART5_RULE409_REACHABLE_PRODUCT=1 timeout 400 bun test --timeout=120000 "./$f" > "$O/$n.log" 2>&1; echo "$f rc=$? $(grep -E '^\s*[0-9]+ pass' "$O/$n.log"|tail -1|xargs) / $(grep -E '^\s*[0-9]+ fail' "$O/$n.log"|tail -1|xargs)"; done
