#!/bin/bash
# usage: run-sweep.sh <worktree> <addon> <pgurl> <listfile> <outdir>
cd "$1"; mkdir -p "$5"; : > "$5/summary.tsv"
while read -r f; do
  [ -f "$f" ] || continue
  n=$(echo "$f" | tr / _)
  if [[ "$f" == *.serial.test.ts ]]; then par=1; fi
  DATABASE_URL="$3" GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_REQUIRE_RUST_ADDON=1 \
    GBRAIN_TEST_RUST_ENGINE_ADDON="$2" GBRAIN_RUST_ENGINE_ADDON="$2" timeout 900 bun test --timeout=120000 "$f" > "$5/$n.log" 2>&1
  rc=$?
  p=$(grep -E '^\s*[0-9]+ pass' "$5/$n.log" | awk '{print $1}'); fl=$(grep -E '^\s*[0-9]+ fail' "$5/$n.log" | awk '{print $1}')
  printf '%s\t%s\t%s\t%s\n' "$f" "$rc" "${p:-0}" "${fl:-0}" >> "$5/summary.tsv"
done < "$4"
