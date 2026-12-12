#!/bin/bash
# Engine-stub sweep. Phase 1: each file in its own bun process on the given tree (PGLite only, no DATABASE_URL).
# usage: sweep.sh <tree> <list> <outdir> <workers>
T=$1; L=$2; O=$3; W=${4:-2}
mkdir -p "$O"; cd "$T" || exit 2
: > "$O/rc.txt"
cat "$L" | xargs -P "$W" -I{} bash -c 'f={}; o='"$O"'/$(echo $f | tr / _).log; env -u DATABASE_URL timeout 300 bun test --timeout=60000 "./$f" > "$o" 2>&1; echo "$? $f"' >> "$O/rc.txt"
awk '$1!=0' "$O/rc.txt" | sort -k2 > "$O/red.txt"
echo "done: $(wc -l < "$O/rc.txt") files, $(wc -l < "$O/red.txt") non-zero"
