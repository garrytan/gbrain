#!/usr/bin/env bash
# usage: chain.sh <worktree-name> <start-rev> <pr> [<pr>...]
# Cuts each PR in turn on top of the previous one in one scratch worktree, committing each step on a local
# scratch branch (never pushed). Prints the commit of each step. Typecheck runs only after the last step
# unless TSC_EACH=1.
set -uo pipefail
name=$1; start=$2; shift 2
wt=/var/tmp/p6/$name
cd /code/garrytan/gbrain
if [ ! -d "$wt" ]; then git worktree add --detach "$wt" "$start" >/dev/null 2>&1 || exit 1; ln -s /var/tmp/p6/rmain/node_modules "$wt/node_modules"; fi
cd "$wt" && git checkout -q --detach "$start" && git checkout -q -- . && git clean -fdq -e node_modules
base=$start
for pr in "$@"; do
  cd /var/tmp/p6 && bun bin/cut2.ts --base "$base" --own "$pr" --out "$wt" --report "$name-$pr.rpt" ${MOVES:+--moves $MOVES} || exit 1
  cd "$wt" && git add -A -- . ':!node_modules' >/dev/null 2>&1; git -c user.email=scratch@local -c user.name=scratch commit -q -m "scratch cut $pr (never pushed)" --no-verify || true
  base=$(git rev-parse HEAD); echo "step $pr -> $base ($(git diff --shortstat HEAD~1 HEAD))"
  if [ "${TSC_EACH:-0}" = 1 ]; then node --max-old-space-size=16384 node_modules/typescript/bin/tsc --noEmit -p . > "/var/tmp/p6/$name-$pr.tsc" 2>&1; echo "  tsc errors $(grep -c 'error TS' /var/tmp/p6/$name-$pr.tsc) (src $(grep -c '^src/.*error TS' /var/tmp/p6/$name-$pr.tsc))"; fi
done
if [ "${TSC_EACH:-0}" != 1 ]; then cd "$wt" && node --max-old-space-size=16384 node_modules/typescript/bin/tsc --noEmit -p . > "/var/tmp/p6/$name.tsc" 2>&1; echo "tsc errors $(grep -c 'error TS' /var/tmp/p6/$name.tsc) (src $(grep -c '^src/.*error TS' /var/tmp/p6/$name.tsc))"; fi
