#!/usr/bin/env bash
set -u
cd /code/garrytan/gbrain
save=/var/tmp/c1/056/crashers-final-green
mkdir -p "$save"
files=(legacy-job-authority legacy-token-grants unscoped-multi-user-token memory-proposals auto-chronicle wakeshift write-gate-hold-ambiguous)
for f in "${files[@]}"; do cp "src/commands/doctor/checks/$f.ts" "$save/$f.ts"; done
restore() { for f in "${files[@]}"; do cp "$save/$f.ts" "src/commands/doctor/checks/$f.ts"; done; }
trap restore EXIT
for stage in baseline-red green plain-revert-red; do
 if [[ "$stage" = green ]]; then restore; else for f in "${files[@]}"; do git show "14e042b9becc2805645b8d56735c2d6373374c23:src/commands/doctor/checks/$f.ts" > "src/commands/doctor/checks/$f.ts"; done; fi
 for arm in pglite pg17 pg16; do
  out="/var/tmp/c1/056/crashers-final-$stage-$arm.log"
  if [[ "$arm" = pglite ]]; then
   env -u DATABASE_URL -u GBRAIN_DATABASE_URL TMPDIR=/var/tmp GBRAIN_PARITY_BACKENDS=rust GBRAIN_RUST_ENGINE_ADDON=/var/tmp/addons/c1-merge-dfa5.node bun test ./test/c1-doctor-crasher-evidence.test.ts -t 'doctor Route B capability evidence' > "$out" 2>&1
  else
   port=55432; [[ "$arm" = pg16 ]] && port=55433
   env TMPDIR=/var/tmp DATABASE_URL="postgres://postgres@127.0.0.1:$port/gbrain_c1_test" GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_PARITY_BACKENDS=rust GBRAIN_RUST_ENGINE_ADDON=/var/tmp/addons/c1-merge-dfa5.node bun test ./test/c1-doctor-crasher-evidence.test.ts -t 'doctor Route B capability evidence' > "$out" 2>&1
  fi
  rc=$?; echo "$stage $arm rc=$rc"; tail -n 5 "$out"
 done
done
restore
