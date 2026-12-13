#!/usr/bin/env bash
set -u
cd /code/garrytan/gbrain
for arm in pglite pg17 pg16; do
 for file in c1-doctor-crasher-evidence c1-doctor-falseok-evidence c1-doctor-git-evidence c1-doctor-shared-evidence engine-parity/c1-doctor-served-routes; do
  out="/var/tmp/c1/056/final-${arm}-${file//\//-}.log"
  if [[ "$arm" = pglite ]]; then
   env -u DATABASE_URL -u GBRAIN_DATABASE_URL TMPDIR=/var/tmp GBRAIN_PARITY_BACKENDS=rust GBRAIN_RUST_ENGINE_ADDON=/var/tmp/addons/c1-merge-dfa5.node bun test "./test/$file.test.ts" -t 'doctor|checkout|rules|memory_writeback|unattended' > "$out" 2>&1
  else
   port=55432; [[ "$arm" = pg16 ]] && port=55433
   env TMPDIR=/var/tmp DATABASE_URL="postgres://postgres@127.0.0.1:$port/gbrain_c1_test" GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_PARITY_BACKENDS=rust GBRAIN_RUST_ENGINE_ADDON=/var/tmp/addons/c1-merge-dfa5.node bun test "./test/$file.test.ts" -t 'doctor|checkout|rules|memory_writeback|unattended' > "$out" 2>&1
  fi
  rc=$?; echo "$arm $file rc=$rc"; tail -n 5 "$out"
 done
done
