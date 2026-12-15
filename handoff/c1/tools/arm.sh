#!/bin/bash
# usage: arm.sh <pglite|pg17|pg16|rust> <outfile> <test files...>
arm=$1; out=$2; shift 2
cd /code/garrytan/gbrain
ADDON=${C1_ADDON:-/var/tmp/c1/addon-v1a.node}
case $arm in
  pglite) cmd=(env -u DATABASE_URL -u GBRAIN_DATABASE_URL -u GBRAIN_TEST_RUST_ARM) ;;
  pg17) cmd=(env -u GBRAIN_DATABASE_URL -u GBRAIN_TEST_RUST_ARM DATABASE_URL=postgresql://postgres@localhost:55432/gbrain_test GBRAIN_TEST_ALLOW_DATABASE_URL=1) ;;
  pg16) cmd=(env -u GBRAIN_DATABASE_URL -u GBRAIN_TEST_RUST_ARM DATABASE_URL=postgresql://postgres@localhost:55433/gbrain_test GBRAIN_TEST_ALLOW_DATABASE_URL=1) ;;
  rust) cmd=(env -u DATABASE_URL -u GBRAIN_DATABASE_URL GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON) ;;
  *) echo "bad arm"; exit 2 ;;
esac
rc=0
: > "$out"
for f in "$@"; do
  echo "=== $arm $f" >> "$out"
  timeout 1200 "${cmd[@]}" bun test --timeout=120000 "$f" >> "$out" 2>&1 || rc=1
done
grep -E "^ *[0-9]+ (pass|fail)|^\(fail\)|^=== " "$out"
exit $rc
