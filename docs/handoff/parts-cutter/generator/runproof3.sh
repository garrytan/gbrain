#!/bin/bash
# runproof3.sh <lane-name> <log-dir> <plan> <id>...: section 11 runtime proof of each cut (trunk lead ruling cuts-runtime-A, item A.3).
# Per cut: cut.ts -> tsc -> cargo check (addon crates) -> addon release build (cached by rust/ tree hash)
#          -> gbrain init --pglite and --rust in a fresh GBRAIN_HOME under /var/tmp -> the PR's own parity tests
#             (PGLite arm always, Rust arm with the addon required).
# One summary line per cut in <log-dir>/summary.txt. Never commits, pushes or deletes.
set -u
export PATH=$HOME/.bun/bin:$HOME/.cargo/bin:$PATH
export CUT_TYPESCRIPT=/var/tmp/trunk2/ms7/node_modules/typescript/lib/typescript.js
export CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0
R=/var/tmp/trunk2/r5; LN=$1; LOGS=$2; PLAN=$3; shift 3
L=$R/$LN; TD=/var/tmp/trunk-target/r5-$LN; ADDONS=/var/tmp/trunk-target/r5-addons
HOST=x86_64-unknown-linux-gnu
mkdir -p "$LOGS" "$ADDONS"
for id in "$@"; do
  t0=$(date +%s); res=""
  # start every cut from clean master: regenerated masterOnly files (goldens, coverage.tsv) must not leak into the next cut
  git -C "$L" checkout -q -f --detach e5bdba554e633c1412118a60ae6ca473e8baa35b && git -C "$L" clean -fdq
  ( cd /var/tmp/trunk2/ms8 && bun $R/cutter/cut.ts "$id" --out "$L" --plan "$PLAN" ) > "$LOGS/$id.cut" 2>&1 || { echo "$id CUTFAIL" >> "$LOGS/summary.txt"; continue; }
  # record the cut tree (temporary index; the lane index is untouched) so merged-PR diffs can be measured
  ( cd "$L" && export GIT_INDEX_FILE="$LOGS/$id.idx" && git read-tree HEAD && git add -A && git write-tree && rm -f "$GIT_INDEX_FILE" ) > "$LOGS/$id.tree" 2>&1
  ln -sfn /var/tmp/trunk2/ms7/node_modules "$L/node_modules"
  # at most two tsc runs at once (12 GB heap each on a 30 GB machine): take a free slot lock, else wait
  tscrun() { cd "$L" && node --max-old-space-size=12288 node_modules/typescript/bin/tsc --noEmit --incremental --tsBuildInfoFile "$L.tsbuildinfo"; }
  export -f tscrun; export L
  while :; do
    flock -n -E 200 /var/tmp/trunk2/tsc.1.lock bash -c tscrun > "$LOGS/$id.tsc" 2>&1; r=$?; [ $r != 200 ] && break
    flock -n -E 200 /var/tmp/trunk2/tsc.2.lock bash -c tscrun > "$LOGS/$id.tsc" 2>&1; r=$?; [ $r != 200 ] && break
    sleep 10
  done
  res="tsc=$(grep -c 'error TS' "$LOGS/$id.tsc")"
  # Rust: hash the rust/ tree (not target/) so unchanged cuts reuse the checked + built addon
  rh=$(cd "$L" && find rust -path rust/target -prune -o -type f \( -name '*.rs' -o -name 'Cargo.*' -o -name '*.toml' \) -print0 | sort -z | xargs -0 sha1sum | sha1sum | cut -c1-16)
  addon=$ADDONS/$rh.node
  if [ -f "$ADDONS/$rh.check-ok" ]; then res="$res check=cached"
  else
    ( cd "$L/rust" && flock /var/tmp/trunk2/cargo.lock cargo check -p gbrain-store -p gbrain-napi --all-targets --target-dir "$TD" ) > "$LOGS/$id.check" 2>&1
    rc=$?; res="$res check=$rc"; [ $rc = 0 ] && touch "$ADDONS/$rh.check-ok"
  fi
  if [ ! -f "$addon" ]; then
    ( cd "$L/rust" && flock /var/tmp/trunk2/cargo.lock cargo build --release -p gbrain-napi --target $HOST --target-dir "$TD" ) > "$LOGS/$id.build" 2>&1
    rc=$?
    if [ $rc = 0 ] && cp "$TD/$HOST/release/libgbrain_napi.so" "$addon.$$" && mv "$addon.$$" "$addon"; then res="$res build=0"; else res="$res build=$rc"; fi
  else res="$res build=cached"; fi
  # tests look for the addon where `bun run rust:build` writes it
  if [ -f "$addon" ]; then mkdir -p "$L/rust/target/addon" && cp "$addon" "$L/rust/target/addon/gbrain_engine.linux-x64-glibc.node"; fi
  export GBRAIN_TEST_RUST_ENGINE_ADDON=$addon
  # gbrain init on both engines, each in its own throwaway home
  for eng in pglite rust; do
    H=$(mktemp -d /var/tmp/trunk2/r5-init.XXXXXX)
    ( cd "$L" && GBRAIN_HOME=$H GBRAIN_RUST_ENGINE_ADDON=$addon timeout 300 bun src/cli.ts init --$eng --no-embedding --non-interactive --json ) > "$LOGS/$id.init-$eng" 2>&1
    rc=$?
    ok=$(grep -c '"memory_check":{"status":"passed"' "$LOGS/$id.init-$eng")
    tdz=$(grep -c 'before initialization' "$LOGS/$id.init-$eng")
    res="$res init-$eng=$rc/$ok${tdz:+/tdz$tdz}"
    rm -rf -- "$H"
  done
  # masterOnly registries, as each PR edits them by hand (ruling D names this for C1-proof): the Postgres lane list
  # gets the merged tree's row for every test file present on this cut, and coverage.tsv is regenerated on the cut.
  # Then the coverage structural test runs on every cut (reported as cov=, apart from parity=).
  python3 -I - "$R/G/test/postgres-unit-arms.txt" "$L" <<'EOF2'
import sys, os
src, L = sys.argv[1], sys.argv[2]
out = [l for l in open(src).read().split("\n") if not (l.strip().startswith("test/") and not os.path.exists(os.path.join(L, l.strip().split()[0])))]
open(os.path.join(L, "test/postgres-unit-arms.txt"), "w").write("\n".join(out))
EOF2
  ( cd "$L" && timeout 600 bun test/engine-parity/coverage.ts --write ) > "$LOGS/$id.registry" 2>&1
  res="$res registry=$?"
  ( cd "$L" && GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=$addon timeout 900 bun test --timeout 120000 test/engine-parity/coverage.test.ts ) > "$LOGS/$id.cov" 2>&1
  rc=$?; res="$res cov=$rc($(grep -Eo '^ *[0-9]+ pass' "$LOGS/$id.cov" | tr -d ' ')/$(grep -Eo '^ *[0-9]+ fail' "$LOGS/$id.cov" | tr -d ' '))"
  # masterOnly goldens (sql-text/*, exports/*): each PR regenerates the rows its change moves, as it does coverage.tsv.
  # Then the surface structural tests (engine-surface-coverage, the goldens, public-exports) run as CI runs them (surface=).
  GOLD=$(cd "$L" && ls test/engine-sql-sql-text.test.ts test/engine-sql-fact-cache-watermark.test.ts test/export-surface-golden.test.ts 2>/dev/null)
  # ruling D (EMBER-parts-cuts-ABCD): only the inventory goldens (SQL text, export surface, fact-cache watermark) may be
  # regenerated. Stage the cut's goldens first, so the unstaged diff afterwards is exactly what the regeneration changed.
  git -C "$L" add -A -- test/fixtures/goldens >/dev/null 2>&1
  # the goldens and surface steps run one lane at a time (three lanes at once were OOM-killed, rc 137, in p6)
  ( cd "$L" && flock /var/tmp/trunk2/surface.lock env GBRAIN_TEST_UPDATE_GOLDENS=1 timeout 900 bun test --timeout 120000 $GOLD ) > "$LOGS/$id.goldens" 2>&1
  res="$res goldens=$?"
  git -C "$L" diff -- test/fixtures/goldens > "$LOGS/$id.golden.diff"
  regen=$(git -C "$L" diff --name-only -- test/fixtures/goldens | sed 's#test/fixtures/goldens/##' | tr '\n' ',' | sed 's/,$//')
  res="$res regen=${regen:-none}"
  ( cd "$L" && flock /var/tmp/trunk2/surface.lock timeout 900 bun test --timeout 120000 test/engine-surface-coverage.test.ts $GOLD $(ls test/public-exports.test.ts 2>/dev/null) ) > "$LOGS/$id.surface" 2>&1
  rc=$?; res="$res surface=$rc($(grep -Eo '^ *[0-9]+ pass' "$LOGS/$id.surface" | tr -d ' ')/$(grep -Eo '^ *[0-9]+ fail' "$LOGS/$id.surface" | tr -d ' '))"
  # the PR's own parity tests (files this PR adds or changes under test/engine-parity/)
  # rust-tally.tsv is master-only (it lands whole at the end), so each cut runs in the tally's regenerate mode:
  # every assertion still runs; the per-file compared/refused counts this cut reaches go to $LOGS/$id.tally.tsv
  tests=$(python3 -I - "$PLAN" "$id" "$L" <<'EOF'
import json, sys, os
plan = json.load(open(sys.argv[1])); pid = sys.argv[2]; L = sys.argv[3]
fs = {p for p, q in plan["files"].items() if q == pid}
fs |= {p for p, units in plan["hubs"].items() if pid in units.values()}
print(" ".join(sorted(p for p in fs if p.startswith("test/engine-parity/") and p.endswith(".test.ts") and os.path.exists(os.path.join(L, p)))))
EOF
)
  if [ -n "$tests" ]; then
    ( cd "$L" && GBRAIN_TEST_PARITY_TALLY_OUT="$LOGS/$id.tally.tsv" GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=$addon timeout 1800 bun test --timeout 120000 $tests ) > "$LOGS/$id.parity" 2>&1
    rc=$?
    res="$res parity=$rc($(grep -Eo '^ *[0-9]+ pass' "$LOGS/$id.parity" | tr -d ' ')/$(grep -Eo '^ *[0-9]+ fail' "$LOGS/$id.parity" | tr -d ' ')) files=$(wc -w <<< "$tests")"
    # tally vs the final branch pins: rows where this cut compares fewer or stops more cases than G's rust-tally.tsv
    res="$res tally_below_final=$(awk -F'\t' 'NR==FNR{if(FNR>1){e[$1]=$2;s[$1]=$3};next} ($1 in e)&&($2<e[$1]||$3>s[$1]){n++} END{print n+0}' $R/G/test/engine-parity/rust-tally.tsv "$LOGS/$id.tally.tsv" 2>/dev/null)"
  else res="$res parity=none"; fi
  # the C1 proof test (fresh-init end to end) on the fresh-init path cuts: copied in from the merged tree when the cut
  # lacks it, then removed again; the Rust arm's verdict is read from its own step lines
  case " ${PROOF_IDS:-} " in *" $id "*)
    PT=test/rust-fresh-init-e2e.serial.test.ts; copied=0
    if [ ! -f "$L/$PT" ]; then git -C /var/tmp/trunk2/ms8 show b1695b53e1:$PT > "$L/$PT" && copied=1; fi
    ( cd "$L" && DATABASE_URL=postgresql://postgres:postgres@localhost:55440/gbrain_test GBRAIN_TEST_ALLOW_DATABASE_URL=1 \
        GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=$addon GBRAIN_TEST_E2E_DUMP=$LOGS/$id.proof-dump \
        timeout 1800 bun test --timeout 900000 $PT ) > "$LOGS/$id.proof" 2>&1
    rc=$?; [ $copied = 1 ] && rm -f -- "$L/$PT"
    res="$res proof=$rc($(grep -Eo '^ *[0-9]+ pass' "$LOGS/$id.proof" | tr -d ' ')/$(grep -Eo '^ *[0-9]+ fail' "$LOGS/$id.proof" | tr -d ' '))";;
  esac
  echo "$id $res rust=$rh secs=$(( $(date +%s) - t0 ))" >> "$LOGS/summary.txt"
done
