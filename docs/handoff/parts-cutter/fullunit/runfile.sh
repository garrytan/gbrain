#!/bin/bash
# fullunit/runfile.sh <tree> <logdir> <file>: run one test file alone (bun test --timeout 120000) and append
# "file rc pass fail skip seconds" to <logdir>/results.tsv. Needs env.sh sourced (run.sh does it).
T=$1; LD=$2; f=$3
b=$(echo "$f" | tr '/' '_')
log=$LD/logs/$b.log; mkdir -p "$LD/logs"
s=$(date +%s)
( cd "$T" && exec $FU_CLEAN timeout -k 30 1500 bun test --timeout 120000 --max-concurrency "$FU_SOLO_CONC" "$f" ) > "$log" 2>&1
rc=$?
e=$(date +%s)
n(){ grep -Eo "^ *[0-9]+ $1" "$log" | tail -1 | tr -dc 0-9; }
p=$(n pass); fl=$(n fail); sk=$(n skip)
printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$f" "$rc" "${p:-0}" "${fl:-0}" "${sk:-0}" "$((e-s))" >> "$LD/results.tsv"
