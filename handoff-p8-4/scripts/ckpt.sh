#!/bin/bash
# ckpt.sh <worktree> <tag> <addon> <pgdb> <testlist>: install, postmerge, gates+verify, targeted rust-arm tests
WT=$1; T=$2; A=$3; DB=$4; TL=$5
cd "$WT" || exit 2
bun install --frozen-lockfile > /var/tmp/p8/logs/$T-install.log 2>&1; echo "install $?"
bash /var/tmp/p8/scripts/postmerge.sh "$WT" "$T-pm" > /var/tmp/p8/logs/$T-pm.out 2>&1; echo "postmerge done"; cat /var/tmp/p8/logs/$T-pm/summary.tsv
git status --short > /var/tmp/p8/logs/$T-status.txt; echo "dirty $(wc -l < /var/tmp/p8/logs/$T-status.txt)"
PGURL=postgresql://postgres:postgres@127.0.0.1:5441/$DB bash /var/tmp/p8/scripts/pt.sh "$A" /var/tmp/p8/logs/$T-targeted.log $(cat "$TL")
bash /var/tmp/p8/scripts/gates.sh "$WT" "$T-gates"
