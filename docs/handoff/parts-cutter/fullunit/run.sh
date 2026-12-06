#!/bin/bash
# fullunit/run.sh <cut>: one arm (FU_ARM: pglite, rust or postgres; env.sh) of CI's test lanes on one cut of the plan,
# then each failing file alone on the cut, on the cut with the merged head's copy of that file, on the merged head and
# on master, on the same arm.
#
# Steps: cut the tree (cut.ts, with its blob check), apply the named additions for this cut, bun install, build the
# napi addon from this cut's rust/ (cached by a hash of the Rust sources, so equal trees share one build), run
# scripts/test-shard.sh 1..$FU_SHARDS with $FU_P at once under a clean environment, list the failing files from bun's
# file headers, then the solo reruns.
#
# Output in $FU_OUT/<cut>/: summary.txt, shards/<i>.log, shards.rc, failing.tsv (file, failing tests),
# verdicts.tsv (file, failing tests, cut=, gcopy=, G=, master=; each "rc/pass/fail", "absent" or "-").
# FU_SHARD_LIST="3 17" runs only those shards (a smoke run; the suite counts are then partial). On FU_ARM=postgres it
# picks E2E shards (of FU_PG_E2E_SHARDS, default 8), and FU_PG_ARMS_SHARD="n m" runs one unit-arms shard (smoke runs).
set -u
. "$(cd "$(dirname "$0")" && pwd)/env.sh" || exit 1
id=$1; D=$FU_OUT/$id; W=$FU_OUT/w-$id
mkdir -p "$D/shards" "$D/solo"; : > "$D/summary.txt"; : > "$D/shards.rc"
say(){ echo "$(date '+%a %H:%M:%S') $*" | tee -a "$D/summary.txt"; }
fail(){ say "FAILED: $*"; exit 1; }
say "start $id arm $FU_ARM plan $(sha1sum < "$FU_PLAN" | cut -c1-10) repo $(git -C "$FU_REPO" rev-parse --short HEAD) bun $(bun --version) git $(git --version | cut -d' ' -f3)"
export CUT_TYPESCRIPT=${CUT_TYPESCRIPT:-$FU_REPO/node_modules/typescript/lib/typescript.js}
[ -f "$CUT_TYPESCRIPT" ] || fail "no typescript at $CUT_TYPESCRIPT (run bun install in $FU_REPO, or set CUT_TYPESCRIPT)"
# override texts (plan p16 on) are blobs the plan names by hash; they are files on rust-engine/parts-manifest
miss=$(python3 -c 'import json,sys; p=json.load(open(sys.argv[1])); print("\n".join(sorted({b for o in (p.get("overrides") or {}).values() for b in o.values() if b})))' "$FU_PLAN" \
  | git -C "$FU_REPO" cat-file --batch-check | grep -c ' missing$')
[ "$miss" = 0 ] || fail "$miss override blobs of the plan are not in $FU_REPO (git fetch origin rust-engine/parts-manifest)"
( cd "$FU_REPO" && bun "$FU_CUT_TS" "$id" --out "$W" --plan "$FU_PLAN" ) > "$D/cut.out" 2>&1 || fail "cut (see $D/cut.out)"
say "cut: $(grep 'blob check' "$D/cut.out")"

# named additions (additions.tsv, or FU_ADDITIONS_FILE): part 5's hand fixes that the plan cannot make from the merged
# head's text. mode apply: apply the commit's diff (only the listed paths) when <cut> is in the range; skip it when it
# is already there. mode covered: the cut must already carry the change in its own form; the markers prove it.
prs=$(python3 -c 'import json,sys; print(" ".join(json.load(open(sys.argv[1]))["prs"]))' "$FU_PLAN")
pos(){ local i=0; for p in $prs; do [ "$p" = "$1" ] && { echo $i; return; }; i=$((i+1)); done; echo -1; }
me=$(pos "$id")
while IFS=$'\t' read -r range c paths mode markers; do
  case $range in ''|'#'*) continue ;; esac
  lo=$(pos "${range%%..*}"); hi=$(pos "${range##*..}")
  [ "$lo" -ge 0 ] && [ "$me" -ge "$lo" ] && [ "$me" -le "$hi" ] || continue
  if [ "$mode" = covered ]; then
    IFS=';' read -ra ms <<< "$markers"
    for mk in "${ms[@]}"; do grep -qE "${mk#*~}" "$W/${mk%%~*}" || fail "addition $c is not covered on $id: ${mk%%~*} lacks /${mk#*~}/"; done
    say "addition $c covered by the cut (${#ms[@]} markers)"; continue
  fi
  git -C "$FU_REPO" cat-file -e "$c^{commit}" 2>/dev/null || fail "addition $c is not in $FU_REPO (git fetch origin vorflux/part5-1-review-fixes)"
  [ "$paths" = - ] && paths=
  git -C "$FU_REPO" diff "$c^" "$c" -- ${paths//,/ } > "$D/add-$c.patch"
  if git -C "$W" apply --reverse --check "$D/add-$c.patch" 2> /dev/null; then say "addition $c already in the cut"; continue; fi
  git -C "$W" apply --check "$D/add-$c.patch" 2> "$D/add-$c.err" || fail "addition $c does not apply on $id (see $D/add-$c.err)"
  git -C "$W" apply "$D/add-$c.patch"; say "addition $c ${paths:+($paths) }applied"
done < "${FU_ADDITIONS_FILE:-$FU_DIR/additions.tsv}"

# commit the finished cut inside its own detached worktree (no branch, never pushed), so HEAD equals the tree: the
# doctor goldens count files changed since HEAD. FU_COMMIT_CUT=0 leaves the tree uncommitted.
if [ "${FU_COMMIT_CUT:-1}" = 1 ]; then
  ( cd "$W" && git add -A && git -c user.name=fullunit -c user.email=fullunit@localhost -c commit.gpgsign=false commit -q --no-verify -m "cut $id" ) > "$D/commit.out" 2>&1 \
    && say "cut committed in its worktree: $(git -C "$W" rev-parse --short HEAD)" || fail "commit of the cut in $W (see $D/commit.out)"
fi

nm(){ # tree: node_modules from FU_NODE_MODULES, else bun install --frozen-lockfile
  if [ -n "${FU_NODE_MODULES:-}" ]; then ln -sfn "$FU_NODE_MODULES" "$1/node_modules"
  elif [ ! -d "$1/node_modules" ]; then ( cd "$1" && bun install --frozen-lockfile ) > "$D/install-$(basename "$1").out" 2>&1 || fail "bun install in $1"; fi; }
nm "$W"

addon(){ # tree tag: build or reuse the napi addon for this tree's Rust sources and attach it where the tests look
  local T=$1 tag=$2 rh TD HOST
  rh=$(cd "$T" && find rust -path rust/target -prune -o -type f \( -name '*.rs' -o -name 'Cargo.*' -o -name '*.toml' \) -print0 | sort -z | xargs -0 sha1sum | sha1sum | cut -c1-16)
  local A=$FU_TARGET/fullunit-addons/$rh.node; mkdir -p "$FU_TARGET/fullunit-addons"
  # the cache is checked inside this hash's lock, so two cuts with the same Rust build it once
  ( flock 8
    if [ ! -f "$A" ]; then
      TD=$FU_TARGET/fullunit-$tag; HOST=$(rustc -vV | sed -n 's/host: //p')
      ( cd "$T/rust" && CARGO_INCREMENTAL=0 CARGO_TARGET_DIR=$TD flock "$FU_TARGET/cargo.lock" cargo build --release -p gbrain-napi --target "$HOST" ) > "$D/build-$tag.out" 2>&1 \
        && cp "$TD/$HOST/release/libgbrain_napi.so" "$A.$$" && mv "$A.$$" "$A" || exit 1
      rm -rf "$TD"; say "addon $tag built $rh"
    fi ) 8> "$A.lock" || fail "addon build for $tag (see $D/build-$tag.out)"
  mkdir -p "$T/rust/target/addon" && cp "$A" "$T/rust/target/addon/gbrain_engine.linux-x64-glibc.node"; say "addon $tag $rh"
}
addon "$W" "$id"

export W D
T0=$(date +%s)
pgreset(){ # url: drop and create its database (FORCE closes leftover sessions), so every lane and rerun starts empty
  ( cd "$W" && FU_RESET_URL=$1 timeout 120 bun "$FU_DIR/pgreset.ts" ) >> "$D/pgreset.out" 2>&1 || fail "reset of database ${1##*/} (see $D/pgreset.out)"; }
export -f pgreset fail say
if [ "$FU_ARM" = postgres ]; then
  read -ra PGU <<< "$FU_PG_URLS"; NE=${FU_PG_E2E_SHARDS:-8}
  # lane 1, E2E: SHARD=i/NE, one server per shard at a time (each run-e2e.sh is sequential inside its shard)
  for u in "${PGU[@]}"; do pgreset "$u"; done
  printf '%s\n' ${FU_SHARD_LIST:-$(seq 1 "$NE")} | xargs -P"${#PGU[@]}" -I{} bash -c '
    k=$(( ({} - 1) % '"${#PGU[@]}"' )); read -ra PGU <<< "$FU_PG_URLS"; u=${PGU[$k]}
    ( flock 7; cd "$W" && timeout -k 30 5400 $FU_CLEAN $FU_ARMENV DATABASE_URL=$u SHARD={}/'"$NE"' bash scripts/run-e2e.sh ) 7> "$D/.pg$k.lock" > "$D/shards/e2e-{}.log" 2>&1
    echo -e "e2e-{}\t$?" >> "$D/shards.rc"'
  # lane 2, unit-lane PostgreSQL arms: one run over every server (one worker each), FU_PG_ARMS_SHARD="n m" for a part
  for u in "${PGU[@]}"; do pgreset "$u"; done
  ( cd "$W" && timeout -k 30 7200 $FU_CLEAN $FU_ARMENV GBRAIN_ARM_DATABASE_URLS="$FU_PG_URLS" bun scripts/postgres-unit-arms.ts run ${FU_PG_ARMS_SHARD:-1 1} ) > "$D/shards/arms.log" 2>&1
  echo -e "arms\t$?" >> "$D/shards.rc"
  say "postgres lanes done in $(( $(date +%s)-T0 ))s; rc!=0: $(awk '$2!=0' "$D/shards.rc" | wc -l)"
else
printf '%s\n' ${FU_SHARD_LIST:-$(seq 1 "$FU_SHARDS")} | xargs -P"$FU_P" -I{} bash -c 'cd "$W" && timeout -k 30 3600 $FU_CLEAN $FU_ARMENV bash scripts/test-shard.sh {} '"$FU_SHARDS"' > "$D/shards/{}.log" 2>&1; echo -e "{}\t$?" >> "$D/shards.rc"'
say "shards done in $(( $(date +%s)-T0 ))s; rc!=0: $(awk '$2!=0' "$D/shards.rc" | wc -l)"
# a shard whose bun was killed (out of memory: "xargs: bun: terminated by signal 9", rc 125) ran only part of its files:
# run each such shard again, one at a time, and keep the second log. FU_RERUN_KILLED=0 turns this off.
killed=$(grep -l 'terminated by signal' "$D"/shards/*.log 2>/dev/null | sed 's#.*/##; s#\.log$##' | sort -n | tr '\n' ' ')
if [ -n "$killed" ] && [ "${FU_RERUN_KILLED:-1}" = 1 ]; then
  say "shards killed (out of memory?): $killed- running each again alone"
  for i in $killed; do mv "$D/shards/$i.log" "$D/shards/$i.killed"; ( cd "$W" && timeout -k 30 3600 $FU_CLEAN $FU_ARMENV bash scripts/test-shard.sh "$i" "$FU_SHARDS" ) > "$D/shards/$i.log" 2>&1; echo -e "$i\t$?\trerun" >> "$D/shards.rc"; done
  still=$(grep -l 'terminated by signal' "$D"/shards/*.log 2>/dev/null | wc -l); say "killed-shard reruns done; still killed: $still"
fi
fi
# failing files: bun prints the file path line before its tests. A file that fails to load prints "# Unhandled error between
# tests" and no (fail) line; bun counts each such error as one fail, so it counts as one here too.
# A log can hold many bun runs (the postgres lanes run one per file): bun's failure recap ("N tests failed:") repeats the
# (fail) lines, so they are skipped until the next file header (a bun header or a unit-arms ::group:: line).
for l in "$D"/shards/*.log; do awk '/^[0-9]+ tests? failed:$/{skip=1} /^(\.\/)?(test|evals)\/.*\.test\.ts:$/{f=substr($0,1,length($0)-1); sub(/^\.\//,"",f); skip=0} /^::group::(test|evals)\//{f=$0; sub(/^::group::/,"",f); sub(/ .*/,"",f); skip=0} /^\(fail\)/{if(f!="" && !skip)print f} /^# Unhandled error between tests$/{if(f!="" && !skip)print f}' "$l"; done | sort | uniq -c | awk '{print $2"\t"$1}' > "$D/failing.tsv"
# postgres lanes: a file can fail with no (fail) line (run-e2e.sh "FAILED: <name>", unit arms "::error file=<f>::"). Such a
# file is listed with 0 fails, so it is rerun alone and the parse check still compares the (fail) counts.
for l in "$D"/shards/e2e-*.log "$D"/shards/arms.log; do [ -f "$l" ] || continue
  sed -nE 's#^FAILED: ([A-Za-z0-9._-]+\.test\.ts)$#test/e2e/\1#p; s#^::error file=((test|evals)/[^:]+\.test\.ts)::.*#\1#p' "$l"; done | sort -u |
  while read -r f; do grep -q "^$f"$'\t' "$D/failing.tsv" || printf '%s\t0\n' "$f" >> "$D/failing.tsv"; done
tot(){ grep -hE '^ *[0-9]+ (pass|fail|skip|errors?)$' "$D"/shards/*.log | awk '{if($2=="errors")$2="error"; a[$2]+=$1}END{print a["pass"]+0" pass / "a["fail"]+0" fail / "a["skip"]+0" skip / "a["error"]+0" errors"}'; }
say "suite: $(tot); failing files $(wc -l < "$D/failing.tsv")"
pf=$(awk -F'\t' '{s+=$2}END{print s+0}' "$D/failing.tsv"); sf=$(grep -hE '^ *[0-9]+ fail$' "$D"/shards/*.log | awk '{s+=$1}END{print s+0}')
se=$(grep -hE '^ *[0-9]+ errors?$' "$D"/shards/*.log | awk '{s+=$1}END{print s+0}')
# bun counts a load error under "errors", and on some files also as one fail: failing.tsv must hold between fail and fail+errors
if [ "$pf" -ge "$sf" ] && [ "$pf" -le $((sf+se)) ]; then say "parse check: failing.tsv holds $pf (shards: $sf fail, $se errors)"
else say "parse check MISMATCH: failing.tsv holds $pf, the shard totals say $sf fail and $se errors"; fi

# compare trees: the merged head (G) and master, each a detached worktree with node_modules and its own addon
G=; M=
if [ "$FU_COMPARE" = 1 ]; then
  read -r gm mm < <(python3 -c 'import json,sys; p=json.load(open(sys.argv[1])); print(p.get("mergeOf",[p["merged"]])[0], p["master"])' "$FU_PLAN")
  for x in "G:$gm" "master:$mm"; do
    t=${x%%:*}; c=${x#*:}; T=$FU_OUT/w-$t
    ( flock 9; [ -d "$T" ] || git -C "$FU_REPO" worktree add --detach "$T" "$c" > /dev/null 2>&1 ) 9> "$FU_OUT/.wt-$t.lock"
    ( flock 9; nm "$T"; [ -f "$T/rust/target/addon/gbrain_engine.linux-x64-glibc.node" ] || addon "$T" "$t" ) 9> "$FU_OUT/.wt-$t.lock"
  done
  G=$FU_OUT/w-G; M=$FU_OUT/w-master
fi
solo(){ # tree tag file -> rc/pass/fail (on postgres: against slot k's server, $SOLO_URL, emptied first)
  local T=$1 tag=$2 f=$3; [ -f "$T/$f" ] || { echo absent; return; }
  [ -n "${SOLO_URL:-}" ] && pgreset "$SOLO_URL"
  local L=$D/solo/$tag; mkdir -p "$L"; FU_RUN_URL=${SOLO_URL:-} "$FU_DIR/runfile.sh" "$T" "$L" "$f"; awk -F'\t' -v f="$f" '$1==f{r=$2"/"$3"/"$4}END{print r}' "$L/results.tsv"; }
# FU_SOLO_P slots run the failing files at once (default FU_P), each slot one file at a time. The gcopy run swaps the merged
# head's test file into the slot's own copy of the cut tree ($FU_OUT/w-<cut>-gc<k>, made fresh each run), never into the
# cut tree itself, so a killed run cannot leave G's copy in the cut. The slot's trap still puts the original back on exit.
SP=${FU_SOLO_P:-$FU_P}
if [ "$FU_ARM" = postgres ]; then read -ra PGU <<< "$FU_PG_URLS"; [ "$SP" -gt "${#PGU[@]}" ] && SP=${#PGU[@]}; fi
rm -rf "$D"/solo/v.*
slot(){ # k: rows k, k+SP, ... of failing.tsv
  local k=$1 Ws=$FU_OUT/w-$id-gc$1 i=0 f n c g m gc cur=
  if [ "$FU_ARM" = postgres ]; then read -ra PGU <<< "$FU_PG_URLS"; SOLO_URL=${PGU[$((k-1))]}; else SOLO_URL=; fi
  restore(){ [ -n "$cur" ] || return 0; if [ -f "$W/$cur" ]; then cp -p "$W/$cur" "$Ws/$cur"; else rm -f "$Ws/$cur"; fi; cur=; }
  trap 'restore' EXIT; trap 'restore; exit 130' INT TERM
  while IFS=$'\t' read -r f n; do
    i=$((i+1)); [ $(( (i-1) % SP )) = $((k-1)) ] || continue
    c=$(solo "$W" cut "$f"); g=-; m=-; gc=-
    if [ -n "$G" ]; then
      g=$(solo "$G" G "$f"); m=$(solo "$M" master "$f")
      if [ "${c%%/*}" != 0 ] && [ -f "$G/$f" ] && ! cmp -s "$G/$f" "$W/$f"; then
        if [ ! -d "$Ws" ]; then
          rsync -a --exclude /node_modules "$W/" "$Ws/"; ln -sfn "$(readlink -f "$W/node_modules")" "$Ws/node_modules"
        fi
        cur=$f; mkdir -p "$(dirname "$Ws/$f")"; cp "$G/$f" "$Ws/$f"; gc=$(solo "$Ws" gcopy-$k "$f"); restore
      fi
    fi
    echo -e "$i\t$f\t$n\tcut=$c\tgcopy=$gc\tG=$g\tmaster=$m" >> "$D/solo/v.$k"
  done < "$D/failing.tsv"
}
export -f solo slot; export id G M SP
rm -rf "$FU_OUT/w-$id-gc"*
T1=$(date +%s)
for k in $(seq 1 "$SP"); do bash -c 'slot "$1"' _ "$k" & done; wait
cat "$D"/solo/v.* 2>/dev/null | sort -n | cut -f2- > "$D/verdicts.tsv"
rm -rf "$FU_OUT/w-$id-gc"*
say "solo: $(wc -l < "$D/verdicts.tsv") files, $SP at once, $(( $(date +%s)-T1 ))s"
say "solo done"
say "done $id"
