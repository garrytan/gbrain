#!/usr/bin/env bash
# usage: vtree.sh <name> <base-rev> <set> [extra cut args...]
# Builds /var/tmp/p6/<name> as a worktree at <base-rev> with the cut applied, then typechecks it.
set -uo pipefail
name=$1; base=$2; set_=$3; shift 3
wt=/var/tmp/p6/$name
cd /code/garrytan/gbrain
if [ ! -d "$wt" ]; then git worktree add --detach "$wt" "$base" >/dev/null 2>&1 || exit 1; ln -s /var/tmp/p6/rmain/node_modules "$wt/node_modules"; fi
cd "$wt" && git checkout -q --detach "$base" && git checkout -q -- . && git clean -fdq -e node_modules
cd /var/tmp/p6 && bun bin/cut.ts --base "$base" --set "$set_" --out "$wt" --report "$name.rpt" "$@" | tail -2
cd "$wt" && echo "changed files: $(git status --short | wc -l)"
node --max-old-space-size=16384 node_modules/typescript/bin/tsc --noEmit -p . > "/var/tmp/p6/$name.tsc" 2>&1
echo "tsc errors: $(grep -c 'error TS' /var/tmp/p6/$name.tsc)  src: $(grep -c '^src/.*error TS' /var/tmp/p6/$name.tsc)"
grep 'error TS' "/var/tmp/p6/$name.tsc" | sed -E 's/\(.*//' | sort | uniq -c | sort -rn | head -15
