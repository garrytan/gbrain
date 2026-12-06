#!/bin/bash
# pargroup.sh <lane> <log-dir> <plan> <group=member,member,...>...: cap15k ruling, merged-PR parity at its end boundary.
# Cuts the LAST member (tree = cut <end>) and runs the parity tests of EVERY member cut on it (PGLite + Rust arm,
# addon required, from the cache by rust/ tree hash). One line per group in <log-dir>/group-parity.txt.
set -u
export PATH=$HOME/.bun/bin:$HOME/.cargo/bin:$PATH
export CUT_TYPESCRIPT=/var/tmp/trunk2/ms7/node_modules/typescript/lib/typescript.js
R=/var/tmp/trunk2/r5; LN=$1; LOGS=$2; PLAN=$3; shift 3
L=$R/$LN; ADDONS=/var/tmp/trunk-target/r5-addons
mkdir -p "$LOGS"
for spec in "$@"; do
  g=${spec%%=*}; mem=${spec#*=}; end=${mem##*,}; t0=$(date +%s)
  git -C "$L" checkout -q -f --detach e5bdba554e633c1412118a60ae6ca473e8baa35b && git -C "$L" clean -fdq
  ( cd /var/tmp/trunk2/ms8 && bun $R/cutter/cut.ts "$end" --out "$L" --plan "$PLAN" ) > "$LOGS/$g.gcut" 2>&1 || { echo "$g CUTFAIL" >> "$LOGS/group-parity.txt"; continue; }
  ln -sfn /var/tmp/trunk2/ms7/node_modules "$L/node_modules"
  rh=$(cd "$L" && find rust -path rust/target -prune -o -type f \( -name '*.rs' -o -name 'Cargo.*' -o -name '*.toml' \) -print0 | sort -z | xargs -0 sha1sum | sha1sum | cut -c1-16)
  addon=$ADDONS/$rh.node
  [ -f "$addon" ] || { echo "$g NOADDON rust=$rh" >> "$LOGS/group-parity.txt"; continue; }
  # the parity helpers load rust/target/addon/<name>.node at a fixed path (ignored by git, so it survives clean -fdq):
  # install the hash-matched addon there, atomically, and refuse to run on a mismatch.
  mkdir -p "$L/rust/target/addon" && cp "$addon" "$L/rust/target/addon/.tmp.node" && mv -f "$L/rust/target/addon/.tmp.node" "$L/rust/target/addon/gbrain_engine.linux-x64-glibc.node"
  cmp -s "$addon" "$L/rust/target/addon/gbrain_engine.linux-x64-glibc.node" || { echo "$g ADDONMISMATCH rust=$rh" >> "$LOGS/group-parity.txt"; continue; }
  tests=$(python3 -I - "$PLAN" "$mem" "$L" <<'PY'
import json, sys, os
plan = json.load(open(sys.argv[1])); ids = set(sys.argv[2].split(",")); L = sys.argv[3]
fs = {p for p, q in plan["files"].items() if q in ids}
fs |= {p for p, units in plan["hubs"].items() if ids & set(units.values())}
print(" ".join(sorted(p for p in fs if p.startswith("test/engine-parity/") and p.endswith(".test.ts") and os.path.exists(os.path.join(L, p)))))
PY
)
  if [ -z "$tests" ]; then echo "$g end=$end parity=none secs=$(( $(date +%s) - t0 ))" >> "$LOGS/group-parity.txt"; continue; fi
  ( cd "$L" && GBRAIN_TEST_PARITY_TALLY_OUT="$LOGS/$g.gtally.tsv" GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=$addon timeout 2700 bun test --timeout 120000 $tests ) > "$LOGS/$g.gparity" 2>&1
  rc=$?
  echo "$g end=$end parity=$rc($(grep -Eo '^ *[0-9]+ pass' "$LOGS/$g.gparity" | tr -d ' ')/$(grep -Eo '^ *[0-9]+ fail' "$LOGS/$g.gparity" | tr -d ' ')) files=$(wc -w <<< "$tests") rust=$rh secs=$(( $(date +%s) - t0 ))" >> "$LOGS/group-parity.txt"
done
